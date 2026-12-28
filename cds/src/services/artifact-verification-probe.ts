import {
  ARTIFACT_VERIFICATION_SIGNALS, ARTIFACT_VERIFICATION_SOURCE, ARTIFACT_VERIFICATION_STEPS, ARTIFACT_WAIT_REASONS, readArtifactConflict,
  type ArtifactVerificationEventDetails, type ArtifactVerificationProbe, type ArtifactVerificationSignal, type ArtifactVerificationStep,
} from '../shared/artifact-verification-metrics.js';
import type { DeploymentRun } from '../types.js';
import type { ArtifactAdmission } from './artifact-admission.js';
import type { BranchOperationRequest } from './branch-operation-coordinator.js';
import type { ServerEventLogSink } from './server-event-log-store.js';

export function artifactVerificationMonitorEnabled(): boolean {
  return process.env.CDS_ARTIFACT_VERIFICATION_MONITOR !== '0';
}

function boundedCounter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 3_600_000 ? value : undefined;
}

/** Remote timings are advisory. Only numeric fields and fixed diagnostic codes enter the event log. */
export function readArtifactVerificationProbe(value: unknown): ArtifactVerificationProbe | undefined {
  if (!value || typeof value !== 'object') return;
  const probe = value as Partial<ArtifactVerificationProbe>;
  const pullRequests = boundedCounter(probe.pullRequests);
  const pullsSucceeded = boundedCounter(probe.pullsSucceeded);
  const reusedImages = boundedCounter(probe.reusedImages);
  if (pullRequests === undefined || pullsSucceeded === undefined || reusedImages === undefined || pullsSucceeded > pullRequests
    || !probe.stepsMs || typeof probe.stepsMs !== 'object') return;

  const stepsMs: ArtifactVerificationProbe['stepsMs'] = {};
  for (const step of ARTIFACT_VERIFICATION_STEPS) {
    const value = boundedCounter(probe.stepsMs[step]);
    if (value !== undefined) stepsMs[step] = value;
  }
  return {
    stepsMs, pullRequests, pullsSucceeded, reusedImages,
    lastStep: probe.lastStep && ARTIFACT_VERIFICATION_STEPS.includes(probe.lastStep) ? probe.lastStep : undefined,
    signals: Array.isArray(probe.signals) ? ARTIFACT_VERIFICATION_SIGNALS.filter(signal => probe.signals!.includes(signal)) : undefined,
  };
}

// 清单失败只能解释当前轮的最后一步。兼容没有授权阶段的旧执行器。
export function manifestReadFailed(probe?: ArtifactVerificationProbe): boolean {
  return probe?.lastStep === 'authorize' && probe.stepsMs.authorize !== undefined
    && probe.pullRequests === probe.pullsSucceeded
    && probe.signals?.includes('registry-manifest-unavailable') === true
    && !probe.signals.some(value => ['image-budget', 'pull-result-unknown', 'receipt-unconfirmed', 'registry-no-credentials'].includes(value));
}

export class ArtifactVerificationAttempt {
  private readonly startedAt = performance.now();
  private finishedAt?: number;
  /** 同步核验发生在受理之前，单号落盘耗时不能算进镜像核验。 */
  finish(): void { this.finishedAt ??= performance.now(); }
  private readonly local: ArtifactVerificationProbe = { stepsMs: {}, pullRequests: 0, pullsSucceeded: 0, reusedImages: 0 };
  private executorId = 'unknown';
  private requiredProfiles = 0;
  private executorProbe?: ArtifactVerificationProbe;

  constructor(readonly retry: boolean = false) {}

  onExecutor(id: string, requiredProfiles: number): void {
    this.executorId = id;
    this.requiredProfiles = requiredProfiles;
  }
  useRemoteProbe(value: unknown): void { this.executorProbe = readArtifactVerificationProbe(value); }
  signal(signal: ArtifactVerificationSignal): void {
    this.local.signals = [...new Set([...this.local.signals ?? [], signal])];
  }
  hasSignal(signal: ArtifactVerificationSignal): boolean {
    return this.local.signals?.includes(signal) === true || this.executorProbe?.signals?.includes(signal) === true;
  }
  manifestReadFailed(): boolean { return manifestReadFailed(this.executorProbe ?? this.local); }
  requestPull(): void { this.local.pullRequests++; }
  succeedPull(): void { this.local.pullsSucceeded++; }
  reuseImage(): void { this.local.reusedImages++; }
  snapshot(): ArtifactVerificationProbe { return this.local; }

  async time<T>(step: ArtifactVerificationStep, work: () => Promise<T>): Promise<T> {
    const start = performance.now();
    this.local.lastStep = step;
    try { return await work(); }
    finally { this.local.stepsMs[step] = (this.local.stepsMs[step] ?? 0) + Math.round(performance.now() - start); }
  }

  record(sink: ServerEventLogSink | null | undefined, run: DeploymentRun,
    request: Pick<BranchOperationRequest, 'actor' | 'kind' | 'source' | 'requestId'>, result?: ArtifactAdmission) {
    const probe = this.executorId === 'local' ? this.snapshot() : this.executorProbe;
    const outcome = result?.state || 'interrupted';
    const executionMs = Math.round((this.finishedAt ?? performance.now()) - this.startedAt);
    const checkpointedProfiles = result ? new Set(result.artifacts.flatMap(artifact => artifact.profileIds)).size : undefined;
    const details: ArtifactVerificationEventDetails = {
      ...probe, runId: run.id, executorId: this.executorId, retry: this.retry, requiredProfiles: this.requiredProfiles,
      checkpointedProfiles,
      signals: [...new Set([...(probe?.signals ?? []), ...(this.local.signals ?? [])])],
      outcome, executionMs, elapsedSinceAcceptedMs: Math.max(0, Date.now() - Date.parse(run.startedAt)),
      reason: result?.reason && ARTIFACT_WAIT_REASONS.includes(result.reason) ? result.reason : undefined,
      conflict: readArtifactConflict(result?.conflict),
    };
    const level = result?.reason === 'verification-unavailable' || result?.reason === 'access-denied' ? 'warn' : 'info';
    const profileId = result?.profileIds?.[0];
    const counts = probe ? ` · 拉取请求 ${probe.pullRequests} · 复用 ${probe.reusedImages}` : '';
    const progress = checkpointedProfiles === undefined ? '' : ` · 累计已核验 ${checkpointedProfiles}/${this.requiredProfiles}`;
    const status = outcome === 'waiting' && result?.reason === 'verification-unavailable' && this.manifestReadFailed()
      ? '等待重试，未能读取镜像清单'
      : outcome === 'waiting' && result?.reason === 'access-denied' ? '：镜像仓库拒绝拉取'
      : { ready: '通过', waiting: '等待重试', interrupted: '中断' }[outcome];
    const message = `镜像核验${status} · ${executionMs} 毫秒 · 执行器 ${this.executorId}${profileId ? ` · 服务 ${profileId}` : ''}${progress}${counts}`;
    try {
      sink?.record({
        category: 'system', severity: level,
        source: ARTIFACT_VERIFICATION_SOURCE, action: 'artifact-verification.attempt',
        message,
        projectId: run.projectId, branchId: run.branchId, profileId, commitSha: run.commitSha,
        requestId: request.requestId, operationId: run.operationId, operationTrigger: run.trigger,
        operationKind: request.kind, operationActor: request.actor, operationSource: request.source, status: outcome,
        details: { ...details },
      });
    } catch { /* The diagnostic sink must not change deployment admission. */ }
    return { level, message, details } as const;
  }
}
