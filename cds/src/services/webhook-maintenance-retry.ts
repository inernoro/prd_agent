import type { BranchEntry } from '../types.js';

/** 只补发服务端明确拒绝的自更新请求；超时/断线等结果不明的请求绝不自动重试。 */
export class SelfUpdateDeferredError extends Error {}
export const MAINTENANCE_RETRY_MAX_AGE_MS = 30 * 60_000;
export const MAINTENANCE_RETRY_MAX_ATTEMPTS = 3;

export function unresolvedWebhookDispatches(branches: readonly BranchEntry[]): number {
  return branches.filter((b) => {
    // 归档分支不再接收推送。保留失败历史，恢复到活跃列表后重新按原证据核对。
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
  getProject(id: string): { paused?: boolean } | undefined;
  save(hints: Array<{ kind: 'branches'; id: string }>): void;
  flush(projectId?: string): Promise<void>;
};
const running = new WeakMap<RetryState, Set<string>>();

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
      if (!pending || branch.archive || deps.draining()) continue;
      const now = (deps.now ?? Date.now)();
      const obsolete = branch.githubCommitSha !== pending.commitSha || branch.lastDeployDispatchCommitSha !== pending.commitSha
        || Date.parse(branch.lastDeployAt ?? '') >= Date.parse(pending.createdAt);
      let failure: string | undefined;
      if (!obsolete && pending.claimed) failure = '自更新补发中断，接收结果未确认；为避免重复部署，需要检查部署记录后手动重试';
      else if (!obsolete && (now - Date.parse(pending.createdAt) >= MAINTENANCE_RETRY_MAX_AGE_MS || pending.attempts >= MAINTENANCE_RETRY_MAX_ATTEMPTS)) failure = '自更新补发超过 30 分钟或 3 次上限，请手动重试';
      if (obsolete || failure) {
        branch.maintenanceDeferredDeploy = undefined;
        if (failure) { branch.lastDeployDispatchStatus = 'failed'; branch.lastDeployDispatchError = failure; }
        saveDispatchBranch(state, branch.id); await state.flush(branch.projectId); deps.record?.(branch.id, failure ?? '已被更新的部署取代');
        continue;
      }
      if (state.getProject(branch.projectId)?.paused) continue;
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
      const current = state.getBranch(branch.id);
      if (current?.maintenanceDeferredDeploy !== pending || current.archive || current.githubCommitSha !== pending.commitSha) continue;
      try {
        await deps.dispatch(branch.id, pending.commitSha);
        if (state.getBranch(branch.id)?.maintenanceDeferredDeploy !== pending) continue;
        branch.maintenanceDeferredDeploy = undefined;
        branch.lastDeployDispatchStatus = 'accepted';
        branch.lastDeployDispatchError = undefined;
        saveDispatchBranch(state, branch.id); await state.flush(branch.projectId); deps.record?.(branch.id, '自更新结束，部署端点已接收补发');
      } catch (error) {
        if (state.getBranch(branch.id)?.maintenanceDeferredDeploy !== pending) continue;
        if (error instanceof SelfUpdateDeferredError) pending.claimed = false;
        else {
          branch.maintenanceDeferredDeploy = undefined;
          branch.lastDeployDispatchStatus = 'failed';
          branch.lastDeployDispatchError = '补发失败或接收结果未确认，需要检查部署记录后手动重试';
        }
        saveDispatchBranch(state, branch.id); await state.flush(branch.projectId); deps.record?.(branch.id, branch.lastDeployDispatchError ?? '仍在自更新，等待下轮有界补发');
      }
    }
  }
}
