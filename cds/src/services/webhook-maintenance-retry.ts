import type { BranchEntry, DeploymentRun } from '../types.js';
import { branchEvents, nowIso } from './branch-events.js';

/** 只补发服务端明确拒绝的自更新请求；超时/断线等结果不明的请求绝不自动重试。 */
export class SelfUpdateDeferredError extends Error {}
export const MAINTENANCE_RETRY_MAX_AGE_MS = 30 * 60_000;
export const MAINTENANCE_RETRY_MAX_ATTEMPTS = 3;

type DeferredDeploy = NonNullable<BranchEntry['maintenanceDeferredDeploy']>;

/** 排空期间旧版本仍会写成功时间，不能拿它抵销后来排队的新提交。 */
function coveredBySuccess(branch: BranchEntry, pending: DeferredDeploy, latest?: DeploymentRun): boolean {
  if (!(Date.parse(branch.lastDeployAt ?? '') >= Date.parse(pending.createdAt))) return false;
  if (!latest || latest.branchId !== branch.id || latest.projectId !== branch.projectId) return true;
  if (latest.profileId || latest.status === 'failed' || latest.status === 'cancelled') return false;
  // 后发的整分支操作（包括显式版本回退）优先。旧记录缺少版本证据时沿用防重保护。
  return !latest.commitSha || latest.commitSha === pending.commitSha
    || Date.parse(latest.startedAt) >= Date.parse(pending.createdAt);
}

/** 兼容更新前写成 failed 的队列。只认本分支当前提交的持久化记录，不解析提示文案。 */
export function maintenanceDispatchView(branch: BranchEntry, latest?: DeploymentRun) {
  const pending = branch.maintenanceDeferredDeploy;
  if (!pending && branch.lastDeployDispatchStatus !== 'queued') return {};
  if (pending && pending.commitSha !== branch.lastDeployDispatchCommitSha) return {};
  const current = pending && pending.commitSha === branch.githubCommitSha && !coveredBySuccess(branch, pending, latest);
  return { lastDeployDispatchStatus: current ? 'queued' as const : undefined, lastDeployDispatchError: undefined };
}

export function notifyDispatch(branch: BranchEntry): void {
  const { lastDeployDispatchStatus, lastDeployDispatchCommitSha, lastDeployDispatchAt } = branch;
  branchEvents.emitEvent({ type: 'branch.updated', payload: {
    branchId: branch.id, projectId: branch.projectId, ts: nowIso(),
    patch: { lastDeployDispatchStatus, lastDeployDispatchCommitSha, lastDeployDispatchAt },
  } });
}

export function unresolvedWebhookDispatches(branches: readonly BranchEntry[]): number {
  return branches.filter((b) => {
    // 归档保留历史记录，只有活跃分支的派发需要继续处置。
    if (b.archive) return false;
    if (b.maintenanceDeferredDeploy) return Date.now() - Date.parse(b.maintenanceDeferredDeploy.createdAt) >= MAINTENANCE_RETRY_MAX_AGE_MS;
    if (b.lastDeployDispatchSource !== 'webhook' || b.lastDeployDispatchStatus !== 'failed') return false;
    if (b.githubCommitSha && b.lastDeployDispatchCommitSha && b.githubCommitSha !== b.lastDeployDispatchCommitSha) return false;
    const dispatchedAt = Date.parse(b.lastDeployDispatchAt ?? '');
    if (Date.parse(b.lastDeployAt ?? '') >= dispatchedAt) return false;
    return true;
  }).length;
}

type RetryState = {
  getAllBranches(): BranchEntry[];
  getBranch(id: string): BranchEntry | undefined;
  getDeploymentRuns?(filter: { projectId: string; branchId: string }): DeploymentRun[];
  getProject(id: string): { paused?: boolean } | undefined;
  save(hints: Array<{ kind: 'branches'; id: string }>): void;
  flush(projectId?: string): Promise<void>;
};
const running = new WeakMap<RetryState, Set<string>>();

/** 新的整分支部署记录已经接管同一提交，包括已落盘但未写成功时间的在途任务。 */
function acceptedRun(runs: DeploymentRun[], branch: BranchEntry, pending: DeferredDeploy) {
  return runs.find(run =>
    run.branchId === branch.id && run.projectId === branch.projectId && !run.profileId
    && run.status !== 'failed' && run.status !== 'cancelled'
    && run.commitSha === pending.commitSha && Date.parse(run.startedAt) >= Date.parse(pending.createdAt));
}

// 两条补发路径只修改当前分支的派发字段。领取和结果仍分别落盘，
// 不能让一次补发把其他项目的构建日志和部署历史一起复制到主线程。
export function saveDispatchBranch(state: Pick<RetryState, 'save'>, id: string): void {
  state.save([{ kind: 'branches', id }]);
}

export async function resumeMaintenanceDeploys(state: RetryState, deps: {
  draining(): boolean;
  dispatch(branchId: string, commitSha: string): Promise<void>;
  now?: () => number;
  record?(branchId: string, result: string): void;
}): Promise<void> {
  if (deps.draining()) return;
  const active = running.get(state) ?? new Set<string>();
  running.set(state, active);
  const projects = new Map<string, BranchEntry[]>();
  for (const branch of state.getAllBranches()) {
    if (!branch.maintenanceDeferredDeploy || active.has(branch.projectId)) continue;
    const group = projects.get(branch.projectId) ?? [];
    group.push(branch);
    projects.set(branch.projectId, group);
  }
  const results = await Promise.allSettled([...projects].map(async ([id, branches]) => {
    active.add(id);
    try { await retryProject(branches); }
    finally { active.delete(id); }
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;

  async function retryProject(branches: BranchEntry[]) {
    for (const branch of branches) {
      const pending = branch.maintenanceDeferredDeploy;
      if (!pending || branch.archive || deps.draining() || state.getBranch(branch.id) !== branch) continue;
      const now = (deps.now ?? Date.now)();
      const current = () => state.getBranch(branch.id) === branch && branch.maintenanceDeferredDeploy === pending;
      const persist = async () => {
        saveDispatchBranch(state, branch.id);
        await state.flush(branch.projectId);
        if (state.getBranch(branch.id) === branch) notifyDispatch(branch);
      };
      const retireIfCovered = () => {
        const ownsDispatch = branch.lastDeployDispatchCommitSha === pending.commitSha;
        const superseded = !ownsDispatch || branch.githubCommitSha !== pending.commitSha;
        const runs = superseded ? [] : state.getDeploymentRuns?.({ projectId: branch.projectId, branchId: branch.id }) ?? [];
        const run = acceptedRun(runs, branch, pending);
        const latest = runs.find(item => item.id === branch.lastDeploymentRunId);
        if (!superseded && !run && !coveredBySuccess(branch, pending, latest)) return false;
        branch.maintenanceDeferredDeploy = undefined;
        if (ownsDispatch) {
          branch.lastDeployDispatchStatus = superseded ? undefined : 'accepted';
          branch.lastDeployDispatchError = undefined;
          if (run) branch.lastDeployDispatchAt = run.startedAt;
        }
        return true;
      };
      const finishCovered = async () => {
        await persist();
        deps.record?.(branch.id, '已被更新的部署取代');
      };
      if (retireIfCovered()) { await finishCovered(); continue; }
      let failure: string | undefined;
      if (pending.claimed) failure = '自更新补发中断，接收结果未确认。请先检查部署记录，避免重复部署';
      else if (now - Date.parse(pending.createdAt) >= MAINTENANCE_RETRY_MAX_AGE_MS || pending.attempts >= MAINTENANCE_RETRY_MAX_ATTEMPTS) failure = '自更新补发超过 30 分钟或 3 次上限，请手动重试';
      if (failure) {
        branch.maintenanceDeferredDeploy = undefined;
        branch.lastDeployDispatchStatus = 'failed';
        branch.lastDeployDispatchError = failure;
        await persist();
        deps.record?.(branch.id, failure);
        continue;
      }
      const blocked = () => {
        const project = state.getProject(branch.projectId);
        // 领取落盘期间也可能归档。沿用未发出请求的归还路径，不消耗补发次数。
        return deps.draining() || !!branch.archive || !project || project.paused;
      };
      if (blocked()) continue;
      branch.lastDeployDispatchStatus = 'queued';
      branch.lastDeployDispatchError = undefined;
      pending.claimed = true;
      pending.attempts += 1;
      try {
        saveDispatchBranch(state, branch.id);
        await state.flush(branch.projectId);
      } catch (error) {
        // No network request was issued. Undo only this claim, never a successor.
        if (state.getBranch(branch.id)?.maintenanceDeferredDeploy === pending) {
          pending.claimed = false;
          pending.attempts--;
          saveDispatchBranch(state, branch.id);
        }
        throw error;
      }
      if (!current()) continue;
      if (retireIfCovered()) { await finishCovered(); continue; }
      if (blocked()) {
        pending.claimed = false;
        pending.attempts--;
        await persist();
        continue;
      }
      const sentAt = new Date((deps.now ?? Date.now)()).toISOString();
      let result: string;
      try {
        await deps.dispatch(branch.id, pending.commitSha);
        if (!current()) continue;
        branch.maintenanceDeferredDeploy = undefined;
        // 超时巡检只计算受理后的等待，不把自更新期间的排队计为在途部署时间。
        branch.lastDeployDispatchAt = sentAt;
        branch.lastDeployDispatchStatus = 'accepted';
        branch.lastDeployDispatchError = undefined;
        result = '自更新结束，部署端点已接收补发';
      } catch (error) {
        if (!current()) continue;
        if (error instanceof SelfUpdateDeferredError) {
          pending.claimed = false;
          result = '仍在自更新，部署继续排队';
        } else {
          branch.maintenanceDeferredDeploy = undefined;
          branch.lastDeployDispatchStatus = 'failed';
          result = branch.lastDeployDispatchError = '补发失败或接收结果未确认，需要检查部署记录后手动重试';
        }
      }
      await persist();
      deps.record?.(branch.id, result);
    }
  }
}
