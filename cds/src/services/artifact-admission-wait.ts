import type { BranchEntry } from '../types.js';
import type { BranchOperationCoordinator, PendingWebhookDeploy } from './branch-operation-coordinator.js';
import { BranchOperationSupersededError } from './branch-operation-coordinator.js';
import type { DeploymentInputSnapshot } from './deployment-input.js';
import { deploymentInputBranch } from './deployment-input.js';
import { resolveEffectiveProfile, type ContainerService } from './container.js';
import type { ArtifactAdmission } from './artifact-admission.js';
import { isSelfUpdateDraining } from './deploy-drain.js';
import type { CiDiagnosisPatch } from './ci-image-diagnosis.js';
import type { GitHubWorkflowRunEvent } from './github-webhook-dispatcher.js';
import type { StateService } from './state.js';

const MAX_BATCH = 16;
const MAX_RECEIPTS_PER_WAIT = 4;
const EARLY_RECHECK_MS = 10_000;
const keyOf = (pending: PendingWebhookDeploy) => JSON.stringify([pending.operationId, pending.generation]);
type Refresh = (targetKeys?: ReadonlySet<string>) => Promise<void>;
interface WaitRefreshState {
  refresh?: Refresh;
  active?: { promise: Promise<void>; targeted: boolean; snapshot?: Set<string> };
  wakes: Map<string, { receipts: Set<string>; timer?: NodeJS.Timeout }>;
  running?: Promise<PendingWebhookDeploy[]>;
  lastChecks: Map<string, number>;
  cursor: number;
}
const refreshStates = new WeakMap<BranchOperationCoordinator, WaitRefreshState>();

function stateFor(coordinator: BranchOperationCoordinator): WaitRefreshState {
  let state = refreshStates.get(coordinator);
  if (!state) {
    state = { lastChecks: new Map(), cursor: 0, wakes: new Map() };
    refreshStates.set(coordinator, state);
  }
  return state;
}

/** 只做有界复核；等待期间没有分支执行租约，不能依靠旧lease授权命令。 */
export function refreshArtifactWaiters(options: {
  coordinator: BranchOperationCoordinator;
  containerService: Pick<ContainerService, 'inspectDeploymentArtifacts'>;
  getBranch: (id: string) => BranchEntry | undefined;
  inspect?: (pending: PendingWebhookDeploy, input: DeploymentInputSnapshot, branch: BranchEntry, assertCurrent: () => void) => Promise<ArtifactAdmission>;
  onChecked?: (pending: PendingWebhookDeploy, previous: ArtifactAdmission, result: ArtifactAdmission) => void;
  now?: () => number;
  targetKeys?: ReadonlySet<string>;
  recheckMs?: number;
  limit?: number;
}): Promise<PendingWebhookDeploy[]> {
  const { coordinator, targetKeys } = options;
  const round = stateFor(coordinator);
  if (round.running) return round.running;
  const now = options.now || (() => performance.now());
  const promise = (async () => {
    const keys = coordinator.getArtifactWaiterKeys();
    const live = new Set(keys);
    if (round.active) round.active.snapshot = live;
    for (const key of round.lastChecks.keys()) if (!live.has(key)) round.lastChecks.delete(key);
    for (const [key, wake] of round.wakes) if (!live.has(key)) {
      clearTimeout(wake.timer);
      round.wakes.delete(key);
    }
    const limit = Math.max(1, Math.min(MAX_BATCH, options.limit || MAX_BATCH));
    const start = !targetKeys && keys.length ? round.cursor % keys.length : 0;
    const waiters = coordinator.getArtifactWaiters(limit, start, { keys: targetKeys });
    if (!targetKeys) round.cursor = start + waiters.length;
    let verified = false;
    for (let offset = 0; offset < waiters.length; offset++) {
      const item = waiters[offset];
      const key = keyOf(item.pending);
      if (isSelfUpdateDraining(Date.now())) return [];
      if (!targetKeys && round.lastChecks.has(key) && now() - round.lastChecks.get(key)! < (options.recheckMs ?? 30_000)) continue;
      // 旧控制面每次都完整核验，定向复核不顺延常规巡检的冷却时间。
      if (!targetKeys) round.lastChecks.set(key, now());
      const assertCurrent = () => {
        const branch = options.getBranch(item.pending.branchId);
        if (!coordinator.isArtifactWaiterCurrent(item.pending) || !branch
          || (branch.projectId || 'default') !== (item.pending.request.projectId || 'default')) {
          throw new BranchOperationSupersededError(item.pending.operationId, item.pending.branchId, 'artifact-admission');
        }
      };
      try {
        assertCurrent();
        const branch = options.getBranch(item.pending.branchId)!;
        const profiles = item.input.profiles.filter(profile => !item.pending.request.profileId || profile.id === item.pending.request.profileId)
          .map(profile => resolveEffectiveProfile(profile, deploymentInputBranch(item.input, branch)));
        const previous = item.input.artifactAdmission!;
        const result = options.inspect
          ? await options.inspect(item.pending, item.input, branch, assertCurrent)
          : await options.containerService.inspectDeploymentArtifacts(profiles, previous.targetCommitSha, assertCurrent);
        assertCurrent();
        if (isSelfUpdateDraining(Date.now())) return [];
        if (coordinator.updateArtifactWaiter(item.pending, result)) {
          if (result.state === 'ready') verified = true;
          options.onChecked?.(item.pending, previous, result);
          // 无回执也只补查一次；缺权限、预算不足、核验失败仍由原巡检退避。
          if (!previous.checkedAt && result.state === 'waiting' && result.reason === 'missing'
            && /^[a-f0-9]{40}$/.test(result.targetCommitSha)
            && profiles.some(p => p.prebuiltImage && p.dockerImage?.endsWith(`:sha-${result.targetCommitSha}`))) {
            scheduleArtifactRecheck(coordinator, item.pending);
          }
        }
      } catch {
        // 资格变化不恢复旧任务；读取错误保留原等待，不能猜成ready或启动源码编译。
      }
    }
    if (isSelfUpdateDraining(Date.now()) || (targetKeys && !verified)) return [];
    return coordinator.drainReady(undefined, undefined, limit);
  })();
  round.running = promise;
  const clear = () => { if (round.running === promise) round.running = undefined; };
  void promise.then(clear, clear);
  return promise;
}

export function registerArtifactWaitRefresher(coordinator: BranchOperationCoordinator, refresh: Refresh): void {
  stateFor(coordinator).refresh = refresh;
}

/** 初次受理与周期巡检共享一轮。核验途中到的发布回执必须在旧轮结束后重读，反之亦然。 */
export function requestArtifactWaitRefresh(coordinator: BranchOperationCoordinator, targetKeys?: ReadonlySet<string>): Promise<void> {
  const state = stateFor(coordinator);
  const { active, refresh } = state;
  if (!refresh || isSelfUpdateDraining(Date.now())) return Promise.resolve();
  if (active) {
    // 已取快照后才受理的操作不在旧轮中；即使构建回执早于受理也应随即初查。
    const snapshot = active.snapshot;
    if (!targetKeys && !active.targeted && (!snapshot || coordinator.getArtifactWaiterKeys().every(key => snapshot.has(key)))) {
      return active.promise;
    }
    return active.promise.then(() => requestArtifactWaitRefresh(coordinator, targetKeys));
  }
  const promise = Promise.resolve().then(() => refresh(targetKeys)).catch(() => {});
  state.active = { promise, targeted: !!targetKeys };
  void promise.finally(() => { if (state.active?.promise === promise) state.active = undefined; });
  return promise;
}

/** 每个操作代次至多一个补查定时器；完成回执可以提前唤醒，不延长旧任务寿命。 */
export function scheduleArtifactRecheck(coordinator: BranchOperationCoordinator, pending: PendingWebhookDeploy, receipt?: string): void {
  const { refresh, wakes } = stateFor(coordinator);
  const key = keyOf(pending);
  const prior = wakes.get(key);
  if (!refresh || isSelfUpdateDraining(Date.now()) || !coordinator.isArtifactWaiterCurrent(pending)
    || (!prior && wakes.size >= MAX_BATCH)
    || (prior && (!receipt || prior.receipts.has(receipt) || prior.receipts.size >= MAX_RECEIPTS_PER_WAIT))) return;
  clearTimeout(prior?.timer);
  const receipts = prior?.receipts || new Set<string>();
  if (receipt) receipts.add(receipt);
  const wake = { receipts, timer: setTimeout(() => {
    if (wakes.get(key) !== wake) return;
    if (!coordinator.isArtifactWaiterCurrent(pending)) { wakes.delete(key); return; }
    void requestArtifactWaitRefresh(coordinator, new Set([key]));
  }, receipt ? 0 : EARLY_RECHECK_MS) };
  wake.timer.unref();
  wakes.set(key, wake);
}

/** 已验签、过 owner 白名单的完成事件只提示重验，不创建部署，也不能证明镜像可用。 */
export function wakeArtifactWaitersAfterWorkflow(coordinator: BranchOperationCoordinator,
  state: Pick<StateService, 'getBranch' | 'getProject'>, event: GitHubWorkflowRunEvent): void {
  const run = event.workflow_run;
  const repo = event.repository?.full_name;
  if (event.action !== 'completed' || run?.status !== 'completed' || run.conclusion !== 'success'
    || !Number.isSafeInteger(run.id) || run.id <= 0 || typeof repo !== 'string' || !repo
    || (run.run_attempt !== undefined && (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1))
    || typeof run.head_branch !== 'string' || !run.head_branch
    || typeof run.head_sha !== 'string' || !/^[a-f0-9]{40}$/i.test(run.head_sha)
    || typeof run.path !== 'string' || isSelfUpdateDraining(Date.now())) return;
  const path = run.path.split('@', 1)[0];
  if (path !== '.github/workflows/branch-image.yml' && path !== '.github/workflows/cds-prebuilt.yml') return;
  const repository = repo.toLowerCase();
  const head = run.head_repository;
  if (head !== undefined && (typeof head?.full_name !== 'string' || head.full_name.toLowerCase() !== repository)) return;
  const sha = run.head_sha.toLowerCase();
  const attempt = run.run_attempt && run.run_attempt > 1 ? `/attempts/${run.run_attempt}` : '';
  const receipt = `https://github.com/${repository}/actions/runs/${run.id}${attempt}`;
  wakeMatchingWaiters(coordinator, state, { repository, sha, path, receipt, branchName: run.head_branch,
    installationId: event.installation?.id });
}

/** 旧控制面的 CI 对账只核验 branch-image.yml，不能据此唤醒 CDS 专用工作流。 */
export function wakeArtifactWaitersAfterDiagnosis(coordinator: BranchOperationCoordinator,
  state: Pick<StateService, 'getBranch' | 'getProject'>, branch: BranchEntry, repository: string,
  installationId: number, patch: CiDiagnosisPatch): void {
  const sha = patch.ciDiagnosis?.targetSha;
  const receipt = patch.ciWorkflowRunUrl;
  const prefix = `https://github.com/${repository}/actions/runs/`;
  if (patch.ciDiagnosis?.code !== 'result_unsynced' || patch.ciWorkflowConclusion !== 'success'
    || !receipt?.startsWith(prefix) || !/^[1-9][0-9]*$/.test(receipt.slice(prefix.length))
    || !sha || !/^[a-f0-9]{40}$/i.test(sha) || sha !== branch.ciTargetSha || isSelfUpdateDraining(Date.now())) return;
  wakeMatchingWaiters(coordinator, state, { repository: repository.toLowerCase(), sha: sha.toLowerCase(),
    path: '.github/workflows/branch-image.yml', receipt: receipt.toLowerCase(), branchName: branch.branch,
    installationId, branchId: branch.id });
}

function wakeMatchingWaiters(coordinator: BranchOperationCoordinator, state: Pick<StateService, 'getBranch' | 'getProject'>,
  match: { repository: string; sha: string; path: string; receipt: string; branchName: string; installationId?: number; branchId?: string }): void {
  const { repository, sha, path, receipt } = match;
  for (const { pending, input } of coordinator.getArtifactWaiters(MAX_BATCH, 0, { targetCommitSha: sha })) {
    if (match.branchId && pending.branchId !== match.branchId) continue;
    const branch = state.getBranch(pending.branchId);
    const projectId = pending.request.projectId || 'default';
    const project = state.getProject(projectId);
    const admission = input.artifactAdmission!;
    if (admission.checkedAt && admission.reason !== 'missing') continue;
    if (!branch || (branch.projectId || 'default') !== projectId || branch.branch !== match.branchName
      || project?.githubRepoFullName?.toLowerCase() !== repository
      || (branch.githubRepoFullName && branch.githubRepoFullName.toLowerCase() !== repository)
      || (branch.githubInstallationId && branch.githubInstallationId !== match.installationId)
      || (project.githubInstallationId && project.githubInstallationId !== match.installationId)) continue;
    const target = deploymentInputBranch(input, branch);
    const relevant = input.profiles.some(raw => {
      if (pending.request.profileId && pending.request.profileId !== raw.id) return false;
      if (admission.profileIds?.length && !admission.profileIds.includes(raw.id)) return false;
      const profile = resolveEffectiveProfile(raw, target);
      const image = profile.dockerImage?.trim();
      if (!profile.prebuiltImage || profile.localArtifact || profile.managedBuild || !image?.endsWith(`:sha-${sha}`)) return false;
      const cdsImage = repository === 'inernoro/prd_agent' && ['cds-preview', 'cds-dist', 'cds-runtime']
        .some(component => image === `ghcr.io/${repository}/${component}:sha-${sha}`);
      const workflow = cdsImage ? 'cds-prebuilt.yml' : 'branch-image.yml';
      return path === `.github/workflows/${workflow}`;
    });
    if (relevant) scheduleArtifactRecheck(coordinator, pending, receipt);
  }
}
