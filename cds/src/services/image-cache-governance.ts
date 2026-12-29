import type { IShellExecutor } from '../types.js';
import { shellQuoteArg } from './secure-database-cli.js';
import { IMAGE_CACHE_PROGRAM, IMAGE_CACHE_PULL_RECEIPT_WINDOW_MS } from './image-cache-program.js';
import { reclaimLock } from './reclaim-lock.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveBranchProtection } from './branch-protection.js';
import { readDeploymentIntent } from './deployment-intent.js';
import { deploymentInputBranch } from './deployment-input.js';
import { selectDefaultRollbackVersion } from './deployment-version-selection.js';
import { releaseBatchProtectsInputs } from '../domain/release-batch.js';
import { createExternalResponseAudit } from './standby-response-audit.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import type { RegistryAuth } from './registry-credentials.js';
import { resumedReclaimExecution, recordReclaimExecution, type ReclaimExecutionJournal } from './reclaim-execution-journal.js';

export class ImageAdoptionChangedError extends Error {}
export class ImageCacheBudgetError extends Error {}
export class ImageCachePullSlotLimitError extends Error {}
export const IMAGE_CACHE_DISK_RESERVE_BYTES = 50 * 1024 ** 3;
const IMAGE_CACHE_REQUEST_TIMEOUT_MS = 30_000;
const IMAGE_CACHE_LOCK_RETRY_MS = 150;
const NATIVE_PULL_LIMIT_MS = 90_000;
const NATIVE_PULL_STARTUP_WINDOW_MS = 9_000;

type NativePullOutcome = 'success' | 'missing' | 'access-denied' | 'verification-unavailable';
export interface ObservedImageMetadata {
  Id: string;
  RepoDigests: string[];
  Os: string;
  Architecture: string;
  Config: { Labels: Record<string, string> };
}
interface PullSettlement {
  identity: string;
  outcome: NativePullOutcome | 'never-started' | 'host-reboot-ended-write' | 'host-idle-ended-write' | 'completed-without-artifact';
  source: 'caller' | 'scheduled';
  diagnostic?: { signals?: { code: string }[] };
  reservedBytesEstimate: number;
  /** Only the caller settling its own successful pull may receive this current Docker observation. */
  freshImage?: ObservedImageMetadata;
}
interface PullBudget {
  reservedBytes: number;
  overdueCount: number;
  overdueReservedBytes: number;
  availableBytes: number | null;
  peakBytes: number;
  headroom: 'normal' | 'low' | 'blocked' | null;
  activeSlotCount?: number;
  slotLimit?: number;
  reconciliationCount?: number;
  diskReserveBytes?: number;
  filesystemAvailableBytes?: number;
}

const missingBranchAlias = Symbol('missing-branch-alias');

export class ImageCacheGovernance {
  private execution: { id: string; status: string; startedAt: string; report?: any; error?: string } | null = null;
  private overdue = false;
  private slotsFull = false;
  private headroom: 'normal' | 'low' | 'blocked' = 'normal';
  private localBootProof?: boolean;
  private lastIdleEvidence?: string;
  constructor(readonly options: { shell: IShellExecutor; catalog: string; instanceId: string; budgetBytes: number; diskReserveBytes?: number; protectedReferences: () => string[]; peakBytes?: number; audit?: ServerEventLogSink | null; journal?: ReclaimExecutionJournal }) { this.execution = resumedReclaimExecution(options.journal); }
  private persist() { recordReclaimExecution(this.options.journal, this.execution); }
  private async registryManifest(reference: string, audit: ReturnType<typeof createExternalResponseAudit>,
    lookup?: { assertCurrent: () => void; timeout: number; optionalAlias?: boolean }) {
    audit.assertAvailable();const started = Date.now();let result: Awaited<ReturnType<IShellExecutor['exec']>> | undefined;
    const timeout = lookup?.timeout ?? 8000;
    const method = lookup ? 'docker manifest inspect --verbose' : 'docker manifest inspect';
    try { result = await this.options.shell.exec(`${method} ${shellQuoteArg(reference)}`, {
      executionLane: 'observation', timeout, beforeStart: lookup?.assertCurrent,
    }); } catch { /* No response remains distinct from native CLI diagnostics. */ }
    let parsed: any;try { parsed = result?.exitCode === 0 ? JSON.parse(result.stdout) : undefined; } catch { /* Audit preserves malformed response evidence. */ }
    // Only this exact native diagnostic has been observed for an absent GHCR tag.
    // Mixed diagnostics, no response and exit codes from timeouts are inconclusive.
    const absent = lookup?.optionalAlias && result?.exitCode === 1
      && !result.stdout.trim() && result.stderr.trim() === 'manifest unknown';
    const target = reference.split('@')[0], slash=target.indexOf('/'), registry=slash<0?'registry-1.docker.io':target.slice(0,slash);
    await audit.record({ peerId: registry, url: lookup ? `oci://${reference}` : `oci://${registry}/${target.slice(slash+1)}@${reference.split('@')[1]}`,
      method, startedAt: new Date(started).toISOString(), durationMs: Date.now()-started, timeoutMs: timeout,
      responseReceived: Boolean(parsed), httpStatus: null, contentType: parsed ? 'application/json' : null, upstreamRequestId: null,
      text: result?.exitCode === 0 ? result.stdout : result?.stderr || '', json: parsed,
      parseState: parsed ? 'json' : absent ? 'native-manifest-unknown' : result ? 'native-cli-diagnostic' : 'no-cli-response',
      localDecision: parsed || absent ? 'success' : 'registry-proof-unconfirmed',
      error: parsed ? undefined : 'Native CLI does not expose HTTP status/headers; no HTTP response fact is inferred.', secrets: [] });
    if (absent) return missingBranchAlias;
    if (!parsed) throw new Error('registry 返回未确认，相关镜像已保留；可在系统事件查询脱敏响应证据。');
    return parsed;
  }
  /** A negative hint for an intermediate GHCR branch alias only. It cannot
   * prove a deployment image, release a reservation or pin any content. */
  async optionalAliasMissing(reference: string, projectId: string, assertCurrent: () => void): Promise<boolean> {
    if (!projectId || !/^ghcr\.io\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+:branch-[a-zA-Z0-9_.-]{1,121}$/.test(reference)) return false;
    const audit = createExternalResponseAudit(this.options.audit, { projectId, remoteProjectId: 'registry',
      policy: 'host-image-cache', dryRun: false },
      { source: 'image-cache-registry-audit', action: 'image-cache.registry.response', message: '核对可选分支镜像标签是否缺失' });
    assertCurrent();
    const data = await this.registryManifest(reference, audit, { assertCurrent, timeout: 1500, optionalAlias: true });
    return data === missingBranchAlias;
  }
  /** An unresolved tag writer keeps its reservation. Only an independently
   * addressable manifest from this same GHCR alias can be checked in parallel.
   * A manifest is a lookup hint, never a receipt, a pin, or a revision proof. */
  async pendingFallbackDigest(reference: string, platform: string, projectId: string, assertCurrent: () => void, remainingMs?: number) {
    if (!/^ghcr\.io\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(reference)
      || !projectId || remainingMs !== undefined && remainingMs < 1000) return;
    const audit = createExternalResponseAudit(this.options.audit, { projectId, remoteProjectId: 'registry',
      policy: 'host-image-cache', dryRun: false },
      { source: 'image-cache-registry-audit', action: 'image-cache.registry.response', message: '核对待结清回退标签的当前镜像摘要' });
    assertCurrent();
    const data = await this.registryManifest(reference, audit, { assertCurrent, timeout: Math.min(remainingMs ?? 8000, 8000) });
    assertCurrent();
    const matches = (Array.isArray(data) ? data : [data]).map(row => row?.Descriptor)
      .filter(d => d?.platform && d.platform.os + '/' + d.platform.architecture === platform);
    const digest = matches[0]?.digest;
    if (matches.length !== 1 || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) return;
    return reference.slice(0, reference.lastIndexOf(':')) + '@' + digest;
  }
  private async recoveryProofs(reference: string, platform: { os: string; architecture: string }, audit: ReturnType<typeof createExternalResponseAudit>) {
    const manifest = await this.registryManifest(reference, audit);
    const proofs: Record<string, unknown> = { [reference]: { manifest, verifiedAt: Date.now() } };
    if (Array.isArray(manifest.manifests)) {
      const matches = manifest.manifests.filter((item: any) => item.platform?.os === platform.os && item.platform?.architecture === platform.architecture);
      if (!matches.length || matches.length > 4) throw new Error('镜像平台清单未完整确认。');
      for (const item of matches) {
        const child = reference.split('@')[0] + '@' + item.digest;
        proofs[child] = { manifest: await this.registryManifest(child, audit), verifiedAt: Date.now() };
      }
    }
    return proofs;
  }
  /** Read only the requested IDs or exact project digests. This is never a capacity or deletion plan. */
  async previewAdoption(targets: string[], bySource = false) {
    const result = await this.request('preview', () => ({
      ...(bySource ? { adoptionSources: targets } : { adoptionIdentities: targets }),
      references: this.options.protectedReferences(),
    }));
    const items: Array<{ identity: string; reason: string; created?: string; aliases?: string[];
      digests?: string[]; sizeBytesEstimate?: number }> = result?.items;
    const lookups: Array<{ source: string; reason: string; identity?: string }> = result?.lookups;
    if (result?.catalogError || !Array.isArray(items) || items.length > targets.length
      || items.some(row => !row?.reason || !/^sha256:[0-9a-f]{64}$/.test(row.identity))
      || new Set(items.map(row => row.identity)).size !== items.length
      || (bySource ? !Array.isArray(lookups) || lookups.length !== targets.length
        || targets.some((source, i) => lookups[i]?.source !== source || !lookups[i]?.reason)
        || items.some(row => !lookups.some(item => item.identity === row.identity && row.digests?.includes(item.source)))
        : targets.some((identity, i) => items[i]?.identity !== identity))) {
      throw new Error('无法确认容器引用或镜像身份，未更改归属。');
    }
    return { platform: result.platform, items, lookups };
  }
  async adopt(input: { identity: string; created: string; aliases: string[]; digests: string[]; projectId: string; ownershipEvidence: string; attestedBy: string; dataDisposition: 'reproducible-artifact' }) {
    const preview = await this.previewAdoption([input.identity]);
    const row = preview.items[0];
    // The former full Docker summary contains only whole seconds.
    const sameCreation = row?.created === input.created || (row?.created
      && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(input.created)
      && Math.floor(Date.parse(row.created) / 1000) === Date.parse(input.created) / 1000);
    if (!row || row.reason !== 'legacy-image-ownership-needs-review' || !row.digests?.length || !row.aliases
      || !sameCreation || JSON.stringify([...row.aliases].sort()) !== JSON.stringify([...input.aliases].sort())
      || JSON.stringify([...row.digests].sort()) !== JSON.stringify([...input.digests].sort())) throw new ImageAdoptionChangedError('镜像身份、别名、归属或引用已变化，请重新预检。');
    const audit = createExternalResponseAudit(this.options.audit, { projectId: '__system', remoteProjectId: 'registry', policy: 'host-image-cache-adoption', dryRun: false },
      { source: 'image-cache-registry-audit', action: 'image-cache.registry.response', message: '历史镜像归属与 registry 内容核对' });
    const registryProofs = await this.recoveryProofs(row.digests[0], preview.platform, audit);
    const result = await this.request('adopt', () => ({
      ...input, registryProofs, registryAuditId: audit.operationId, references: this.options.protectedReferences(),
    }));
    if (result?.registered !== true || result.identity !== input.identity || result.deletionAuthorized !== false) {
      throw new Error('镜像归属回执未确认。');
    }
    return { ...result, registryAuditId: audit.operationId };
  }
  async request(action: string, input: Record<string, unknown> | ((remainingMs: number) => Record<string, unknown>) = {}, assertCurrent: () => void = () => {}, limitMs = IMAGE_CACHE_REQUEST_TIMEOUT_MS) {
    const loader = `import base64;exec(base64.b64decode("${Buffer.from(IMAGE_CACHE_PROGRAM).toString('base64')}"))`;
    const command = `python3 -c ${shellQuoteArg(loader)}`;
    const deadline = performance.now() + limitMs;
    let result: Awaited<ReturnType<IShellExecutor['exec']>> | undefined;
    while (performance.now() < deadline) {
      assertCurrent();
      const timeout = Math.floor(deadline - performance.now());
      if (timeout <= 0) break;
      const payload = typeof input === 'function' ? input(timeout) : input;
      result = await this.options.shell.exec(command, {
        stdin: JSON.stringify({ ...payload, action, catalog: this.options.catalog, instanceId: this.options.instanceId, budgetBytes: this.options.budgetBytes, diskReserveBytes: this.options.diskReserveBytes, peakBytes: this.options.peakBytes }),
        executionLane: action === 'preview' ? 'observation' : 'operation',
        timeout,
        beforeStart: assertCurrent,
      });
      // Native exit 3 means the catalog lock rejected the request before any write.
      // An expired native caller still needs the token to fence a reservation that never started.
      const reservedNativePull = action === 'prepare' && payload.nativePull === true && result.exitCode === 0;
      if (!reservedNativePull && (action !== 'execute-pull' || result.exitCode === 3)) assertCurrent();
      if (result.exitCode !== 3) break;
      const wait = Math.min(IMAGE_CACHE_LOCK_RETRY_MS, deadline - performance.now());
      if (wait > 0) await delay(wait);
    }
    if (result && result.exitCode !== 0 && result.stderr.includes('ValueError: host-image-cache-budget-exceeded')) throw new ImageCacheBudgetError('宿主镜像总量预算不足，等待回收或容量调整。');
    if (result && result.exitCode !== 0 && result.stderr.includes('ValueError: unsettled-image-pull-budget-reached')) {
      throw new ImageCachePullSlotLimitError('宿主活动镜像拉取名额已满。');
    }
    if (result?.exitCode !== 0 || result.stdout.length > 4 * 1024 * 1024) throw new Error('镜像总量预算、对象身份或引用未确认，未允许新的大批量拉取或删除。');
    try { return JSON.parse(result.stdout); } catch { throw new Error('镜像盘点不完整，不能判断零占用。'); }
  }
  async publish(assertCurrent?: () => void) { return this.request('publish', () => ({ references: this.options.protectedReferences() }), assertCurrent); }
  /** Host must recheck the current tag, daemon, settled receipt and pin under the same catalog lock. */
  async reuseBatch(imageDigests: Record<string, string>, assertCurrent: () => void, remainingMs?: number): Promise<Record<string, ObservedImageMetadata>> {
    const result = await this.request('reuse-batch', () => ({ imageDigests, references: this.options.protectedReferences() }),
      assertCurrent, Math.min(remainingMs ?? Infinity, 8_000));
    return result?.images ?? {};
  }
  /** Only the caller can establish that these digests are the branch's running deployment version. */
  async reuseDeploymentDigests(images: string[], assertCurrent: () => void, remainingMs?: number): Promise<Record<string, ObservedImageMetadata>> {
    const result = await this.request('reuse-deployment-digests', () => ({ images, references: this.options.protectedReferences() }),
      assertCurrent, Math.min(remainingMs ?? Infinity, 8_000));
    return result?.images ?? {};
  }
  async prepare(image: string, assertCurrent: () => void, requirePresent = false, forceNew = false, nativePull = false,
    reuseVerifiedRevision?: string, allowPendingFallback = false) {
    return this.request('prepare', () => ({ image, requirePresent, forceNew, nativePull, reuseVerifiedRevision, allowPendingFallback,
      references: this.options.protectedReferences() }), assertCurrent);
  }
  confirm(token: string, assertCurrent: () => void) { return this.request('confirm', { token }, assertCurrent); }
  abort(token: string, assertCurrent: () => void, completedNativeOperation = false) { return this.request('abort', { token, completedNativeOperation }, assertCurrent); }
  /** Explicit null requests isolated anonymous CNB access. Omission keeps the established Docker context. */
  async executePull(token: string, image: string, assertCurrent: () => void, remainingMs?: () => number,
    auth?: RegistryAuth | null): Promise<{ outcome: NativePullOutcome; recorded: boolean; signal?: 'registry-no-credentials' }> {
    const limit = Math.min(remainingMs?.() ?? Infinity, NATIVE_PULL_LIMIT_MS + NATIVE_PULL_STARTUP_WINDOW_MS + IMAGE_CACHE_PULL_RECEIPT_WINDOW_MS);
    const input = (remaining: number) => ({
      token, image, pullTimeoutMs: NATIVE_PULL_LIMIT_MS,
      pullDeadlineMs: Date.now() + remaining,
      registryAuth: auth,
    });
    if (auth === undefined) return this.request('execute-pull', input, assertCurrent, limit);
    // An executor exception can contain its stdin. Preserve the caller's lease
    // errors and budget gates, but expose only the native worker's fixed fields.
    let leaseError: unknown;
    try {
      const result = await this.request('execute-pull', input, () => {
        try { assertCurrent(); } catch (error) { leaseError = error; throw error; }
      }, limit);
      if (typeof result?.recorded === 'boolean' && ['success', 'missing', 'access-denied', 'verification-unavailable'].includes(result.outcome)) {
        return { outcome: result.outcome, recorded: result.recorded,
          ...(result.signal === 'registry-no-credentials' ? { signal: 'registry-no-credentials' as const } : {}) };
      }
    } catch (error) {
      if (error === leaseError || error instanceof ImageCacheBudgetError || error instanceof ImageCachePullSlotLimitError) throw error;
    }
    throw new Error('镜像拉取结果未确认，请稍后重试。');
  }
  async settlePulls(token?: string, releaseUnstarted = false): Promise<PullSettlement[]> {
    const result: { settled: PullSettlement[]; clientStops?: string[]; localBootProof?: boolean | null; idleEvidence?: string | null } = await this.request('settle-pulls',
      token ? { token, releaseUnstarted } : {}, undefined, releaseUnstarted ? 3_000 : IMAGE_CACHE_REQUEST_TIMEOUT_MS);
    if (!token && result.settled.length) {
      this.options.audit?.record({
        category: 'system', severity: 'info', source: 'image-cache-retention', action: 'image.cache.pulls.settled',
        message: '宿主已自动结清有证据的拉取预留。', status: 'success', details: { settlements: result.settled },
      });
    }
    if (!token && result.clientStops?.length) {
      this.options.audit?.record({
        category: 'system', severity: 'warn', source: 'image-cache-retention', action: 'image.cache.pulls.client-stopped',
        message: '已终止身份匹配的超时拉取进程，等待 Docker 侧结果对账。', details: { reservations: result.clientStops },
      });
    }
    if (!token && result.idleEvidence !== this.lastIdleEvidence) {
      this.lastIdleEvidence = result.idleEvidence ?? undefined;
      if (result.idleEvidence) this.options.audit?.record({
        category: 'system', severity: 'info', source: 'image-cache-retention',
        action: 'image.cache.pulls.host-observation',
        message: result.idleEvidence === 'observed' ? '宿主未见拉取写入，按同一执行器的两次独立观察复核旧预留。'
          : '宿主仍在拉取或停写证据不全，继续保留原额度。',
        details: { stage: result.idleEvidence },
      });
    }
    if (typeof result.localBootProof === 'boolean' && result.localBootProof !== this.localBootProof) {
      this.localBootProof = result.localBootProof;
      this.options.audit?.record({
        category: 'system', severity: result.localBootProof ? 'info' : 'warn', source: 'image-cache-retention',
        action: result.localBootProof ? 'image.cache.pulls.local-boot-confirmed' : 'image.cache.pulls.local-boot-unconfirmed',
        message: result.localBootProof ? 'Docker 宿主启动证据已核对。' : 'Docker 宿主启动证据待确认，相关历史预留保留。',
      });
    }
    return result.settled;
  }
  observePullBudget(budget?: PullBudget): void {
    if (!budget) return;
    const overdue = budget.overdueCount > 0;
    if (overdue !== this.overdue) {
      this.recordPullAlert('overdue', overdue ? 'warn' : 'info', overdue
        ? `有 ${budget.overdueCount} 笔镜像拉取预留超时未确认。请在宿主镜像总量与引用中核对回执。`
        : '镜像拉取预留超时告警已恢复。', { ...budget });
      this.overdue = overdue;
    }
    if (budget.activeSlotCount !== undefined && budget.slotLimit !== undefined) {
      const slotsFull = budget.activeSlotCount >= budget.slotLimit;
      if (slotsFull !== this.slotsFull) {
        this.recordPullAlert('slots', slotsFull ? 'warn' : 'info', slotsFull
          ? `活动镜像拉取名额已满（${budget.activeSlotCount}/${budget.slotLimit}）。`
          : '活动镜像拉取名额恢复。', { ...budget });
        this.slotsFull = slotsFull;
      }
    }
    const { headroom } = budget;
    if (headroom && headroom !== this.headroom) {
      this.recordPullAlert('headroom', headroom === 'blocked' ? 'error' : headroom === 'low' ? 'warn' : 'info',
        headroom === 'blocked' ? '镜像预算不足以接纳一次新拉取。请核对未结清预留和可回收镜像。'
          : headroom === 'low' ? '镜像拉取余量低于两次峰值预留，请核对宿主镜像预算。' : '镜像拉取余量告警已恢复。',
        { ...budget });
      this.headroom = headroom;
    }
  }
  private recordPullAlert(kind: string, severity: 'info' | 'warn' | 'error', message: string, details: Record<string, unknown>) {
    this.options.audit?.record({ category: 'system', severity, source: 'image-cache-retention',
      action: `image.cache.pull.${kind}.${severity === 'info' ? 'recovered' : 'alert'}`, message, details });
  }
  // Back off only the expensive full Docker list. Each fallback reads
  // current IDs, containers, references and receipts afresh. Registry proofs
  // and the mandatory final check under the catalog lock are never cached.
  private inventoryTimeout?: { at: number; reason: string };

  private async previewInventory() {
    const references = this.options.protectedReferences();
    const previous = this.inventoryTimeout;
    const age = previous ? Date.now() - previous.at : -1;
    let reason: string;
    if (previous && age >= 0 && age < 3 * 60_000) {
      reason = previous.reason;
    } else {
      const full = await this.request('preview', { references });
      if (!this.options.diskReserveBytes ||
          !['docker-query-timeout', 'inspection-budget-exceeded'].includes(full.catalogError)) {
        this.inventoryTimeout = undefined;
        return full;
      }
      reason = full.catalogError;
      this.inventoryTimeout = { at: Date.now(), reason };
    }
    const partial = await this.request('preview', { references: this.options.protectedReferences(), knownBatch: true });
    return { ...partial, inventoryError: reason, canExecute: false };
  }

  async inspect(dryRun = true, alreadyLocked = false, executionId?: string) {
    if (!dryRun && !this.options.budgetBytes) throw new Error('宿主总量策略尚未启用。');
    const run = async () => {
      if (dryRun) {
        const preview = await this.previewInventory();
        // Older dashboards gate manual reconciliation on catalogError alone.
        return preview.inventoryError
          ? { ...preview, catalogError: preview.catalogError ?? preview.inventoryError, canExecute: false }
          : preview;
      }
      await this.publish();
      let preview = await this.previewInventory();
      if (preview.catalogError && !preview.inventoryError && this.options.diskReserveBytes) {
        const inventoryError = preview.catalogError;
        preview = { ...await this.request('preview', {
          references: this.options.protectedReferences(), knownBatch: true,
        }), inventoryError };
      }
      if (preview.catalogError) return preview;
      const batch: any[] = preview.nextBatch || [];
      const audit = createExternalResponseAudit(this.options.audit, { projectId: '__system', remoteProjectId: 'registry', policy: 'host-image-cache', dryRun: false },
        { source: 'image-cache-registry-audit', action: 'image-cache.registry.response', message: '镜像回收 registry 清单一致性证据' });
      const proofs: Record<string,unknown> = {}, failed: Array<{identity:string;reason:string}> = [];
      for (const item of batch) {
        try {
          Object.assign(proofs, await this.recoveryProofs(item.recoveryDigests[0], preview.platform, audit));
        } catch { failed.push({ identity:item.identity, reason:'registry 清单或持久审计未确认，已保留' }); }
      }
      const report = await this.request('reconcile', () => ({ maxRemovals:2, targetIdentities:batch.filter(item=>!failed.some(f=>f.identity===item.identity)).map(item=>item.identity), attemptedIdentities:batch.map(item=>item.identity), registryProofs:proofs,
        ...(preview.knownBatch ? { knownBatch: true, scanCursor: preview.scanCursor } : {}),
        registryAuditId:audit.operationId, references:this.options.protectedReferences(),...(executionId?{executionId}:{}) }));
      if (preview.knownBatch) {
        // Reconcile sees only the offered IDs. Preserve inspection progress
        // separately so an empty deletion batch cannot look like an empty host.
        report.inventoryError = preview.inventoryError;
        report.batchCoverage = preview.batchCoverage;
        report.scanCursor = preview.scanCursor;
        const held: Record<string, number> = Object.create(null);
        for (const row of preview.held || []) held[row.reason] = (held[row.reason] ?? 0) + 1;
        report.batchHeld = held;
      }
      // A second inventory can fail after preview (for instance during
      // container churn). Return its reason instead of dereferencing absent lists.
      if (report.catalogError) return report;
      const retainedFailures=failed.filter(f=>!report.held.some((row:any)=>row.identity===f.identity));
      report.pending=report.pending.filter((id:string)=>!retainedFailures.some(f=>f.identity===id));report.counts.pending=report.pending.length;
      report.failed.push(...retainedFailures);report.counts.failed=report.failed.length;if(retainedFailures.length)report.scanStatus='partial';report.registryAuditId=audit.operationId;return report;
    };
    return dryRun || alreadyLocked ? run() : reclaimLock.run('host-image-cache', run);
  }
  getSnapshot() { return structuredClone(this.execution); }
  startReconcile() {
    if (this.execution?.status === 'running' || reclaimLock.getState().holder) throw new Error('回收正在执行。');
    const id = randomBytes(16).toString('hex');this.execution = { id, status: 'running', startedAt: new Date().toISOString() };
    this.persist();
    void this.inspect(false, false, id).then(report => { if(this.execution?.id===id)Object.assign(this.execution,{status:'completed',report}); this.persist(); },()=>{if(this.execution?.id===id)Object.assign(this.execution,{status:'failed',error:'镜像回收未完成，未知对象已保留。'}); this.persist(); });
    return this.getSnapshot();
  }
  async cancel(id: string) {
    if (this.execution?.id !== id || this.execution.status !== 'running') throw new Error('回收任务已结束或身份已变化。');
    return this.request('cancel', { executionId: id });
  }
}
let configured: ImageCacheGovernance | undefined;
export function configureImageCacheGovernance(service: ImageCacheGovernance | undefined) { configured = service; }
export function configuredImageCacheGovernance() { return configured; }

/** Local cache residency is separate from the immutable version ledger used to re-pull rollbacks. */
export function collectImageCacheReferences(state: import('./state.js').StateService, pinned: readonly string[] = [], keepGenerations = 5, idleDays = 7, nowMs = Date.now(), resolveImage: (profile: import('../types.js').BuildProfile, branch: import('../types.js').BranchEntry) => string = profile => profile.dockerImage): string[] {
  const references: string[] = [];
  const groups = new Map<string, string[]>();
  const versions = [...state.getDeploymentVersions()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const versionById = new Map(versions.map(version => [version.id, version]));
  const batchVersions = new Set(state.getReleaseBatches().filter(releaseBatchProtectsInputs).map(batch => batch.versionId));
  if ([...batchVersions].some(id => !versionById.has(id))) throw new Error('固定批次的版本或镜像引用未确认，保持镜像保护。');
  const byBranch = new Map<string, typeof versions>();
  for (const version of versions) { const entries = byBranch.get(version.branchId) || [];entries.push(version);byBranch.set(version.branchId, entries); }
  for (const [branchId, entries] of byBranch) {
    const branch = state.getBranch(branchId);
    const rollback = branch && selectDefaultRollbackVersion(entries, branch.currentVersionId);
    const last = branch?.lastAccessedAt ? Date.parse(branch.lastAccessedAt) : NaN;
    const idle = branch && ['idle','error'].includes(branch.status) && Number.isFinite(last)
      && nowMs-last>idleDays*86_400_000 && !resolveBranchProtection(branch, state, pinned).protected;
    const limit = idle ? Math.min(2, keepGenerations) : keepGenerations;
    for (const version of entries) {
      for (const profile of Object.values(version.profiles || {})) {
        if (!profile.artifactImage) continue;
        if (branch?.currentVersionId === version.id || rollback?.id === version.id || batchVersions.has(version.id)) references.push(profile.artifactImage);
        const key = JSON.stringify([version.projectId,version.branchId,profile.profileId]);
        const kept = groups.get(key) || [];
        if (kept.length < limit && !kept.includes(profile.artifactImage)) {
          kept.push(profile.artifactImage);
          references.push(profile.artifactImage);
          groups.set(key, kept);
        }
      }
    }
  }
  for(const intent of state.getDeploymentIntents()) {
    const run=state.getDeploymentRun(intent.runId);
    if(!run)throw new Error('恢复记录的镜像引用未确认。');
    // 源码回退或单角色部署可能在执行时挂接不同配置的完整版本。
    // 先核对版本，再用原受理身份验证封存输入。排队重放不使用此投影。
    let admission = run;
    if (run.admissionConfigHash !== undefined) {
      const version = run.versionId && versionById.get(run.versionId);
      if (!version || intent.request.versionId || !['preparing', 'building', 'starting', 'verifying'].includes(run.status)
        || version.projectId !== run.projectId || version.branchId !== run.branchId
        || !run.commitSha || version.commitSha.toLowerCase() !== run.commitSha.toLowerCase()
        || !run.configHash || version.configHash !== run.configHash) {
        throw new Error('在途部署版本归属或配置未确认，保持镜像保护。');
      }
      admission = { ...run, configHash: run.admissionConfigHash };
      for (const profile of version.profiles) if (profile.artifactImage) references.push(profile.artifactImage);
    }
    const input=readDeploymentIntent(admission,intent,'image-protection',intent.keyScope === 'node' ? state.getDeploymentIntentKeyDirectory() : undefined);
    const branch=state.getBranch(intent.request.branchId);
    if(!branch)throw new Error('在途部署归属未确认。');
    const captured=deploymentInputBranch(input,branch);
    references.push(...input.profiles.map(profile=>resolveImage(profile,captured)).filter(Boolean));
    references.push(...(input.artifactAdmission?.artifacts||[]).flatMap(artifact=>[artifact.selectedImage||artifact.requestedImage,artifact.image]));
  }
  return [...new Set(references)];
}
