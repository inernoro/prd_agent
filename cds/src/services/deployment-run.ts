import crypto from 'node:crypto';
import { freezeEnvironmentAudit } from './environment-audit.js';
import type {
  DeploymentFailure,
  DeploymentRun,
  DeploymentRunEvent,
  DeploymentRunStatus,
  DeploymentRunTrigger,
  PersistedDeploymentIntent,
} from '../types.js';
import type { StateService } from './state.js';
import type { BranchOperationCoordinator, BranchOperationLease, PendingWebhookDeploy } from './branch-operation-coordinator.js';
import { cancelsBranchDeployments } from './branch-operation-coordinator.js';
import { captureArtifactCheckpoint, captureDeploymentIntent, readDeploymentIntent, type DeploymentExecutionInput } from './deployment-intent.js';
import { isLocallyOwned } from './executor-ownership.js';
import { isSealedSecret } from '../infra/secret-seal.js';
import { remoteIdentity, RemoteExecutionWaits, sameRemoteOwner, type RemoteDeploymentIdentity } from './remote-deployment-owner.js';
import type { ArtifactAdmission } from './artifact-admission.js';
import { branchEvents } from './branch-events.js';

/**
 * 部署 run 的终态。导出是为了让「这条 run 还在跑吗」只有一个判据——
 * 2026-09-08 并入在途部署时要在路由层问同一个问题，抄第二份必然漂移。
 */
export const DEPLOYMENT_RUN_TERMINAL_STATUSES: ReadonlySet<DeploymentRunStatus> = new Set<DeploymentRunStatus>(['running', 'failed', 'cancelled']);
const TERMINAL_STATUSES = DEPLOYMENT_RUN_TERMINAL_STATUSES;

const ALLOWED_TRANSITIONS: Record<DeploymentRunStatus, ReadonlySet<DeploymentRunStatus>> = {
  pending: new Set(['queued', 'preparing', 'failed', 'cancelled']),
  queued: new Set(['preparing', 'failed', 'cancelled']),
  preparing: new Set(['building', 'starting', 'failed', 'cancelled']),
  building: new Set(['starting', 'failed', 'cancelled']),
  starting: new Set(['verifying', 'failed', 'cancelled']),
  verifying: new Set(['running', 'failed', 'cancelled']),
  running: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

export interface BeginDeploymentRunInput {
  projectId: string;
  branchId: string;
  trigger: DeploymentRunTrigger;
  commitSha?: string;
  operationId?: string;
  operationGeneration?: number;
  operationAdmissionGeneration?: number;
  executionInput?: DeploymentExecutionInput;
  profileId?: string;
  initialStatus?: 'pending' | 'queued';
  executorId?: string;
  versionId?: string;
  configHash?: string;
  phase?: string;
  message?: string;
}

export interface DeploymentRunServiceOptions {
  onFailure?: (run: DeploymentRun) => void;
  now?: () => Date;
  idFactory?: () => string;
  maxEvents?: number;
  intentKeyDirectory?: string;
  /** 仅认可持有原代次资格、未超过截止时间的实际阶段待办，不续写假心跳。 */
  isExecutionWaiting?: (run: DeploymentRun, now: Date) => boolean;
}

export interface DeploymentRunEventsAfter {
  run: DeploymentRun;
  events: DeploymentRunEvent[];
  truncated: boolean;
}

export class DeploymentRunService {
  private readonly onFailure?: (run: DeploymentRun) => void;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly maxEvents: number;
  private readonly intentKeyDirectory?: string;
  private readonly isExecutionWaiting: NonNullable<DeploymentRunServiceOptions['isExecutionWaiting']>;
  private readonly acceptanceWrites = new Map<string, Promise<void>>();
  private readonly acceptedQueuedIntents = new Map<string, string>();
  private readonly boundCoordinators = new Set<BranchOperationCoordinator>();
  private readonly remoteWaits = new RemoteExecutionWaits();

  constructor(
    private readonly stateService: StateService,
    options: DeploymentRunServiceOptions = {},
  ) {
    this.now = options.now || (() => new Date());
    this.onFailure = options.onFailure;
    this.idFactory = options.idFactory || (() => `dr_${crypto.randomBytes(12).toString('hex')}`);
    this.maxEvents = Math.max(1, options.maxEvents || 500);
    this.intentKeyDirectory = options.intentKeyDirectory;
    this.isExecutionWaiting = options.isExecutionWaiting || (() => false);
  }

  async begin(input: BeginDeploymentRunInput): Promise<DeploymentRun> {
    const at = this.nowIso();
    const phase = input.phase || 'accepted';
    const run: DeploymentRun = {
      id: this.idFactory(),
      projectId: input.projectId,
      branchId: input.branchId,
      trigger: input.trigger,
      status: input.initialStatus || 'pending',
      phase,
      seq: 1,
      firstEventSeq: 1,
      commitSha: input.commitSha,
      operationId: input.operationId,
      operationGeneration: input.operationGeneration,
      operationAdmissionGeneration: input.operationAdmissionGeneration ?? input.operationGeneration,
      profileId: input.profileId,
      environmentAuditIds: input.versionId ? undefined : (input.executionInput
        ? input.executionInput.input.environmentAuditIds
        : freezeEnvironmentAudit(this.stateService, input.projectId, input.branchId, undefined, undefined, input.profileId)),
      executorId: input.executorId,
      versionId: input.versionId,
      configHash: input.configHash,
      startedAt: at,
      updatedAt: at,
      heartbeatAt: at,
      events: [{
        seq: 1,
        at,
        phase,
        level: 'info',
        status: input.initialStatus || 'pending',
        message: this.normalizeMessage(input.message || '部署请求已受理'),
      }],
    };
    const intent = input.executionInput ? captureDeploymentIntent(run, input.executionInput, this.intentKeyDirectory) : undefined;
    const persisted = this.stateService.addDeploymentRun(run, intent);
    await this.confirmAcceptance(persisted, intent);
    this.emitBranchUpdate(persisted);
    return persisted;
  }

  private emitBranchUpdate(run: DeploymentRun): void {
    const branch = this.stateService.getBranch(run.branchId);
    if (!run.commitSha || branch?.lastDeploymentRunId !== run.id) return;
    branchEvents.emitEvent({
      type: 'branch.updated',
      payload: { branchId: run.branchId, projectId: run.projectId, patch: {}, ts: run.updatedAt },
    });
  }

  private async confirmAcceptance(run: DeploymentRun, intent?: PersistedDeploymentIntent): Promise<void> {
    const fingerprint = intent && isSealedSecret(intent.inputPayload) ? this.intentFingerprint(intent) : undefined;
    this.acceptedQueuedIntents.delete(run.id);
    const write = this.stateService.flushDeploymentRun(run.id);
    this.acceptanceWrites.set(run.id, write);
    try {
      await write;
      const currentIntent = this.stateService.getDeploymentIntents().find(item => item.runId === run.id);
      if (fingerprint && this.get(run.id) === run && run.status === 'queued'
        && currentIntent && this.intentFingerprint(currentIntent) === fingerprint) {
        this.acceptedQueuedIntents.set(run.id, fingerprint);
      }
    }
    finally { if (this.acceptanceWrites.get(run.id) === write) this.acceptanceWrites.delete(run.id); }
  }

  getForOperation(operationId: string, generation: number): DeploymentRun | undefined {
    return this.stateService.getDeploymentRunForOperation(operationId, generation);
  }

  private hasLocalOwner(run: DeploymentRun): boolean {
    const branch = this.stateService.getBranch(run.branchId);
    return !!branch && (branch.projectId || 'default') === run.projectId
      && isLocallyOwned(run.executorId) && isLocallyOwned(branch.executorId);
  }

  /** 只有本节点归属和原操作作用域均明确时，才可豁免等待或撤销实际执行资格。 */
  private hasLocalExecution(run: DeploymentRun): boolean {
    return this.hasLocalOwner(run) && !!run.operationId && run.operationGeneration !== undefined && [...this.boundCoordinators].some(coordinator =>
      coordinator.getActiveOperations(run.branchId).some(active => active.operationId === run.operationId
        && active.generation === run.operationGeneration && !active.cancelled
        && active.request.branchId === run.branchId && (active.request.projectId || 'default') === run.projectId
        && (active.request.profileId || undefined) === run.profileId));
  }

  private remoteOwner(run: DeploymentRun): RemoteDeploymentIdentity | undefined {
    const branch = this.stateService.getBranch(run.branchId), owner = branch?.remoteDeployment;
    if (!owner || owner.revoked || owner.deploymentRunId !== run.id || owner.executorId !== run.executorId
      || branch?.executorId !== run.executorId || owner.projectId !== run.projectId || owner.branchId !== run.branchId
      || owner.operationId !== run.operationId || owner.operationGeneration !== run.operationGeneration
      || (branch.projectId || 'default') !== run.projectId || ![...this.boundCoordinators].some(coordinator =>
        coordinator.getActiveOperations(run.branchId).some(active => active.operationId === owner.operationId && active.generation === owner.operationGeneration
          && !active.cancelled && (active.request.projectId || 'default') === run.projectId && (active.request.profileId || undefined) === run.profileId))) return;
    return owner;
  }

  observeRemoteExecutionWait(owner: RemoteDeploymentIdentity, input: unknown): boolean {
    const run = this.get(owner.deploymentRunId);
    if (!run || TERMINAL_STATUSES.has(run.status) || !sameRemoteOwner(this.remoteOwner(run), owner)) return false;
    return this.remoteWaits.observe(owner, input, this.now().getTime());
  }

  clearRemoteExecutionWait(id: string): void { this.remoteWaits.clear(id); }

  /** 排空和收割共用当前账本、原节点/作用域租约及有界阶段等待，不续写心跳。 */
  hasQualifiedExecutionWait(id: string, now = this.now()): boolean {
    const run = this.get(id);
    if (!run || TERMINAL_STATUSES.has(run.status)) return false;
    const remote = this.remoteOwner(run);
    if (remote) return this.remoteWaits.waiting(remote, now.getTime());
    if (!this.hasLocalExecution(run)) return false;
    try { return this.isExecutionWaiting(run, now); } catch { return false; }
  }

  async waitForAcceptance(id: string): Promise<void> {
    await this.acceptanceWrites.get(id);
  }

  async flush(projectId?: string): Promise<void> {
    await this.stateService.flush(projectId);
  }

  /** Persist only changed waiting progress. A restarted worker must still verify every pinned digest. */
  async checkpointArtifactWait(run: DeploymentRun, admission: ArtifactAdmission): Promise<void> {
    if (this.get(run.id) !== run || run.status !== 'queued' || admission.state !== 'waiting' || !admission.executorId
      || (admission.executorId !== 'local' && admission.artifacts.length > 0)
      || !this.hasLocalOwner(run) || run.commitSha?.toLowerCase() !== admission.targetCommitSha) return;
    const intent = this.stateService.getDeploymentIntents().find(item => item.runId === run.id);
    if (!intent) return;
    const input = readDeploymentIntent(run, intent, 'image-protection', this.intentKeyDirectory);
    const previous = input.artifactAdmission;
    if (previous?.state !== 'waiting' || previous.targetCommitSha !== admission.targetCommitSha) return;
    const clockChanged = JSON.stringify(previous.conflictWait) !== JSON.stringify(admission.conflictWait)
      || !!admission.conflictWait && previous.executorId !== admission.executorId;
    if (!clockChanged && (previous.executorId === admission.executorId && JSON.stringify(previous.artifacts) === JSON.stringify(admission.artifacts)
      || !previous.artifacts.length && !admission.artifacts.length)) return;
    const next = captureArtifactCheckpoint(intent, admission, this.intentKeyDirectory);
    this.stateService.replaceQueuedDeploymentIntent(intent, next);
    await this.stateService.flushDeploymentRun(run.id);
  }

  /** 终止操作先确认覆盖范围内的取消记录，成功后才可停止或删除实际实例。 */
  async persistBranchCancellation(projectId: string, branchId: string, lease?: BranchOperationLease | null): Promise<void> {
    if (lease && (!cancelsBranchDeployments(lease.request.kind) || lease.branchId !== branchId || (lease.request.projectId || 'default') !== projectId)) {
      throw new Error('Durable cancellation requires the current terminating owner');
    }
    lease?.assertCurrent('before durable deployment cancellation');
    const profileId = lease?.request.profileId;
    const covered = this.list({ projectId, branchId }).filter((run) =>
      (!profileId || !run.profileId || run.profileId === profileId)
      && (!lease || run.operationGeneration === undefined || run.operationGeneration < lease.generation));
    for (const run of covered) {
      if (!TERMINAL_STATUSES.has(run.status)) this.cancel(run.id, '终止操作取消原部署，旧待办不再恢复', 'operation-stop');
    }
    await Promise.all(covered.map((run) => this.stateService.flushDeploymentRun(run.id)));
    lease?.assertCurrent('after durable deployment cancellation');
  }

  /** 领取必须先可靠迁移到 preparing，避免已执行任务仍以 queued 落盘而重复恢复。 */
  async claimQueued(id: string): Promise<void> {
    const run = this.get(id);
    if (!run || run.status !== 'queued') return;
    this.transition(id, 'preparing', { phase: 'admission-replay', message: '排队目标已领取，正在保存执行身份' });
    const write = this.stateService.flushDeploymentRun(id);
    this.acceptanceWrites.set(id, write);
    try { await write; } finally { if (this.acceptanceWrites.get(id) === write) this.acceptanceWrites.delete(id); }
  }

  restoreQueued(coordinator: BranchOperationCoordinator): DeploymentRun[] {
    this.bindOperationCoordinator(coordinator);
    const runs = this.list();
    for (const run of runs) if (run.operationGeneration !== undefined) coordinator.seedGeneration(run.branchId, run.operationGeneration);
    for (const branch of this.stateService.getAllBranches()) {
      const owner = remoteIdentity(branch.remoteDeployment);
      if (owner && owner.branchId === branch.id && owner.projectId === (branch.projectId || 'default')
        && owner.executorId === branch.executorId) coordinator.seedGeneration(branch.id, owner.operationGeneration);
    }
    const restored: DeploymentRun[] = [];
    const intents = this.stateService.getDeploymentIntents().sort((a, b) => a.admissionGeneration - b.admissionGeneration);
    for (let intent of intents) {
      const run = this.get(intent.runId);
      if (!run || run.status !== 'queued') continue;
      try {
        const branch = this.stateService.getBranch(run.branchId);
        if (!branch || (branch.projectId || 'default') !== run.projectId || !this.stateService.getProject(run.projectId)) throw new Error('Deployment intent owner missing');
        const input = readDeploymentIntent(run, intent, 'replay', this.intentKeyDirectory);
        // 最新覆盖范围的已受理结果压住旧排队；重建续接使用原受理顺序，不能取消其后意图。
        const newer = runs.some((candidate) => candidate.branchId === run.branchId && candidate.projectId === run.projectId
          && candidate.operationAdmissionGeneration !== undefined && candidate.operationAdmissionGeneration > intent.admissionGeneration
          && (!candidate.profileId || candidate.profileId === run.profileId));
        if (newer) { this.cancel(run.id, '已有较新的覆盖范围部署，旧待办不再恢复', 'superseded'); continue; }
        if (typeof intent.inputPayload === 'string' && this.intentKeyDirectory && this.hasLocalOwner(run)) {
          const sealed = captureDeploymentIntent(run, { request: intent.request, input }, this.intentKeyDirectory);
          this.stateService.replaceQueuedDeploymentIntent(intent, sealed);
          intent = sealed;
        }
        coordinator.restorePendingDeployment({ operationId: intent.operationId, generation: intent.generation, branchId: run.branchId,
          request: intent.request, mergedCount: 1, updatedAt: run.startedAt }, input);
        // 同实例已确认的原sealed意图不重复保存或撤销回执；冷启动仍须等待实际保存。
        if (!this.acceptanceWrites.has(run.id) && this.acceptedQueuedIntents.get(run.id) !== this.intentFingerprint(intent)) {
          void this.confirmAcceptance(run, intent).catch(() => {});
        }
        restored.push(run);
      } catch {
        this.fail(run.id, { code: 'cds.intent.unrecoverable', owner: 'cds', retryable: true,
          summary: '原排队部署的配置或身份无法可靠恢复，请重新部署', phase: 'recovery', evidenceRefs: [], suggestedAction: '重新部署当前目标' });
      }
    }
    return restored;
  }

  bindOperationCoordinator(coordinator: BranchOperationCoordinator): void {
    if (this.boundCoordinators.has(coordinator)) return;
    this.boundCoordinators.add(coordinator);
    coordinator.onNormalShutdownPending(pending => this.canPreservePending(pending));
    coordinator.onOperationEnded((operationId, generation, status) => {
      const run = this.getForOperation(operationId, generation);
      if (!run || TERMINAL_STATUSES.has(run.status)) return;
      if (status === 'cancelled') this.cancel(run.id, '部署操作被更新的请求或终止操作取代', 'superseded');
      else this.fail(run.id, { code: `cds.operation.${status}`, owner: 'cds', retryable: true,
        summary: '部署操作未能继续执行，请查看最新部署结果', phase: 'operation-ended', evidenceRefs: [] });
    });
  }

  /** 与正常交接共用原保存回执，未领取的可靠待办不要求在关闸期间开始执行。 */
  canPreserveQueuedRun(id: string, coordinator: BranchOperationCoordinator): boolean {
    const run = this.get(id);
    if (!run?.operationId || run.operationGeneration === undefined) return false;
    const pending = coordinator.getUnclaimedPending(run.operationId, run.operationGeneration);
    return Boolean(pending && this.canPreservePending(pending));
  }

  /** 只承认 begin 或恢复后已实际确认保存的原 sealed 意图；未确认或失败均拒绝。 */
  private canPreservePending(pending: PendingWebhookDeploy): boolean {
    const run = this.getForOperation(pending.operationId, pending.generation);
    if (!run || run.status !== 'queued' || pending.branchId !== run.branchId || !this.hasLocalOwner(run)
      || !this.stateService.getProject(run.projectId) || this.acceptanceWrites.has(run.id)) return false;
    const intent = this.stateService.getDeploymentIntents().find(item => item.runId === run.id);
    if (!intent || !isSealedSecret(intent.inputPayload)
      || this.acceptedQueuedIntents.get(run.id) !== this.intentFingerprint(intent)) return false;
    try {
      readDeploymentIntent(run, intent, 'replay', this.intentKeyDirectory);
      if (JSON.stringify({ ...pending.request, pendingReplay: null }) !== JSON.stringify(intent.request)) return false;
      return !this.list({ projectId: run.projectId, branchId: run.branchId }).some(candidate =>
        candidate.operationAdmissionGeneration !== undefined && candidate.operationAdmissionGeneration > intent.admissionGeneration
        && (!candidate.profileId || candidate.profileId === run.profileId));
    } catch { return false; }
  }

  private intentFingerprint({ artifactCheckpoint, ...original }: PersistedDeploymentIntent): string {
    return crypto.createHash('sha256').update(JSON.stringify(original)).digest('hex');
  }

  get(id: string): DeploymentRun | undefined {
    return this.stateService.getDeploymentRun(id);
  }

  list(filters: { projectId?: string; branchId?: string; status?: DeploymentRunStatus } = {}): DeploymentRun[] {
    return this.stateService.getDeploymentRuns(filters);
  }

  append(
    id: string,
    event: Omit<DeploymentRunEvent, 'seq' | 'at'> & { at?: string },
  ): DeploymentRun {
    return this.stateService.updateDeploymentRun(id, (run) => {
      this.assertActive(run);
      this.appendEvent(run, event);
    });
  }

  transition(
    id: string,
    nextStatus: DeploymentRunStatus,
    input: {
      phase: string;
      message: string;
      level?: DeploymentRunEvent['level'];
      detail?: Record<string, unknown>;
      evidenceRefs?: string[];
      versionId?: string;
      commitSha?: string;
      configHash?: string;
      operationId?: string;
      executorId?: string;
      failure?: DeploymentFailure;
    },
  ): DeploymentRun {
    const updated = this.stateService.updateDeploymentRun(id, (run) => {
      this.assertTransition(run, nextStatus);
      if (nextStatus !== 'queued') this.acceptedQueuedIntents.delete(run.id);
      const at = this.nowIso();
      run.status = nextStatus;
      run.phase = input.phase;
      run.updatedAt = at;
      run.heartbeatAt = at;
      if (input.versionId !== undefined) run.versionId = input.versionId;
      if (input.commitSha !== undefined) run.commitSha = input.commitSha;
      if (input.configHash !== undefined) run.configHash = input.configHash;
      if (input.operationId !== undefined) run.operationId = input.operationId;
      if (input.executorId !== undefined) run.executorId = input.executorId;
      if (input.failure !== undefined) run.failure = input.failure;
      if (TERMINAL_STATUSES.has(nextStatus)) run.finishedAt = at;
      this.appendEvent(run, {
        at,
        phase: input.phase,
        level: input.level || (nextStatus === 'failed' ? 'error' : 'info'),
        status: nextStatus,
        message: input.message,
        detail: input.detail,
        evidenceRefs: input.evidenceRefs,
      });
    });
    if (nextStatus === 'running') this.stateService.recordEnvironmentAuditEffect(updated);
    if (nextStatus === 'failed') {
      try { this.onFailure?.(updated); } catch { /* keep the original deployment outcome */ }
    }
    this.emitBranchUpdate(updated);
    return updated;
  }

  heartbeat(id: string, phase?: string): DeploymentRun {
    return this.stateService.updateDeploymentRun(id, (run) => {
      this.assertActive(run);
      const at = this.nowIso();
      run.heartbeatAt = at;
      run.updatedAt = at;
      if (phase) run.phase = phase;
    });
  }

  attachVersion(id: string, versionId: string, configHash: string): DeploymentRun {
    return this.stateService.updateDeploymentRun(id, (run) => {
      this.assertActive(run);
      if (run.configHash !== configHash) run.admissionConfigHash ??= run.configHash;
      run.versionId = versionId;
      run.configHash = configHash;
      run.updatedAt = this.nowIso();
    });
  }

  fail(id: string, failure: DeploymentFailure): DeploymentRun {
    return this.transition(id, 'failed', {
      phase: failure.phase || 'failed',
      message: failure.summary,
      failure,
      evidenceRefs: failure.evidenceRefs,
      level: 'error',
    });
  }

  cancel(id: string, message: string, phase = 'cancelled'): DeploymentRun {
    return this.transition(id, 'cancelled', { phase, message, level: 'warn' });
  }

  getEventsAfter(id: string, afterSeq: number): DeploymentRunEventsAfter {
    const run = this.stateService.getDeploymentRun(id);
    if (!run) throw new Error(`DeploymentRun not found: ${id}`);
    const normalizedAfter = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    return {
      run,
      events: run.events.filter((event) => event.seq > normalizedAfter),
      truncated: normalizedAfter < run.firstEventSeq - 1,
    };
  }

  /**
   * 启动收尸：心跳早于本进程启动时刻的非终态 run，一定是被上一个进程带走的——
   * 心跳只由本进程写（分支侧部署循环），进程一换，没有任何人会再推它往前走。
   * 周期收割按「心跳停跳 15 分钟」判，重启后前 15 分钟这些 run 会一直挂着 building；
   * 2026-09-16 自检第一轮就抓到七个。这里不看停了多久，只看「是不是上一个进程的」。
   */
  reconcileOrphanedByRestart(processStartedAt: Date): DeploymentRun[] {
    const boundary = processStartedAt.getTime();
    if (!Number.isFinite(boundary)) return [];
    const reconciled: DeploymentRun[] = [];
    for (const run of this.stateService.getDeploymentRuns()) {
      if (TERMINAL_STATUSES.has(run.status)) continue;
      if (run.status === 'queued' && run.operationId && run.operationGeneration !== undefined
        && [...this.boundCoordinators].some((coordinator) => coordinator.hasWaitingOperation(run.operationId!, run.operationGeneration!))) continue;
      const heartbeat = Date.parse(run.heartbeatAt || run.updatedAt || run.startedAt);
      if (!Number.isFinite(heartbeat) || heartbeat >= boundary) continue;
      reconciled.push(this.fail(run.id, {
        code: 'cds.run.interrupted-by-restart',
        owner: 'cds',
        retryable: true,
        summary: 'CDS 进程重启把这次部署打断了，已收敛为失败；重新部署即可',
        phase: run.phase,
        evidenceRefs: [],
        suggestedAction: '重新部署（push 一次或在分支面板点部署）',
      }));
    }
    return reconciled;
  }

  reconcileInterrupted(now = this.now(), staleAfterMs = 15 * 60 * 1000): DeploymentRun[] {
    const reconciled: DeploymentRun[] = [];
    for (const run of this.stateService.getDeploymentRuns()) {
      if (TERMINAL_STATUSES.has(run.status)) continue;
      // 排队尚未进入执行，不以执行心跳判超时；必须仍有协调器中的实际待办。
      if (run.status === 'queued' && run.operationId && run.operationGeneration !== undefined
        && [...this.boundCoordinators].some((coordinator) => coordinator.hasWaitingOperation(run.operationId!, run.operationGeneration!))) continue;
      // 等待查询可收敛过期重放凭据，观察器已更新终态时不得再次迁移。
      if (TERMINAL_STATUSES.has(run.status)) continue;
      const heartbeat = Date.parse(run.heartbeatAt || run.updatedAt || run.startedAt);
      if (!Number.isFinite(heartbeat) || now.getTime() - heartbeat < staleAfterMs) continue;
      const localExecution = this.hasLocalExecution(run) || !!this.remoteOwner(run);
      if (this.hasQualifiedExecutionWait(run.id, now)) continue;
      reconciled.push(this.fail(run.id, {
        code: 'cds.run.interrupted',
        owner: 'cds',
        retryable: true,
        summary: '部署执行心跳已过期，CDS 已将本次运行收敛为失败',
        phase: run.phase,
        evidenceRefs: [],
        suggestedAction: '确认执行器与容器状态后重新部署',
      }));
      if (localExecution && run.operationId && run.operationGeneration !== undefined) {
        for (const coordinator of this.boundCoordinators) coordinator.revokeInterrupted({
          operationId: run.operationId, generation: run.operationGeneration,
          branchId: run.branchId, projectId: run.projectId, profileId: run.profileId,
        });
      }
    }
    return reconciled;
  }

  private appendEvent(
    run: DeploymentRun,
    event: Omit<DeploymentRunEvent, 'seq' | 'at'> & { at?: string },
  ): void {
    const at = event.at || this.nowIso();
    const seq = run.seq + 1;
    run.seq = seq;
    run.updatedAt = at;
    run.heartbeatAt = at;
    run.events.push({
      ...event,
      seq,
      at,
      message: this.normalizeMessage(event.message),
      evidenceRefs: event.evidenceRefs?.slice(0, 20),
    });
    if (run.events.length > this.maxEvents) {
      run.events = run.events.slice(-this.maxEvents);
    }
    run.firstEventSeq = run.events[0]?.seq || run.seq;
  }

  private assertActive(run: DeploymentRun): void {
    if (TERMINAL_STATUSES.has(run.status)) {
      throw new Error(`DeploymentRun ${run.id} is terminal: ${run.status}`);
    }
  }

  private assertTransition(run: DeploymentRun, nextStatus: DeploymentRunStatus): void {
    this.assertActive(run);
    if (!ALLOWED_TRANSITIONS[run.status].has(nextStatus)) {
      throw new Error(`Invalid DeploymentRun transition: ${run.status} -> ${nextStatus}`);
    }
  }

  private normalizeMessage(message: string): string {
    return String(message || '').slice(0, 4 * 1024);
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}
