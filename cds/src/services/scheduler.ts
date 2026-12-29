import type { BranchEntry, BranchPin, PreviewReclaimRecord, SchedulerConfig } from '../types.js';
import { createBranchPin, pinExpired, pinNeedsReview, reviewedConfigPin } from './branch-pin.js';
import type { StateService } from './state.js';
import { resolveBranchProtection } from './branch-protection.js';
import { resolvePreviewActivity, type PreviewActivityUnknownReason } from '../forwarder/preview-activity.js';
import { serviceRuntimeRefs } from './service-runtime.js';
import type { SleepEstimate } from '../shared/memory-progress.js';
import type { PreviewMemoryCapacity } from './deployment-phase-budget.js';
import { isRemoteExecutorOwned } from './executor-ownership.js';
import { isAutoWakeEligible } from './branch-wake-eligibility.js';

/**
 * SchedulerService — branch warm-pool manager for small servers.
 *
 * The warm pool follows live memory pressure. A new wake waits for capacity.
 * During pressure, only branches with confirmed idle time become eligible for cooling.
 *
 * See `doc/design.cds.resilience.md` for the full design.
 *
 * Pinning rules (a branch is "pinned" and cannot be evicted if ANY apply):
 *   1. `branch.pinnedByUser === true`
 *   2. `branch.isColorMarked === true` (user is actively debugging)
 *   3. per-project defaultBranch === branch.id
 *   4. `config.pinnedBranches.includes(branch.id)`
 *   5. 主干分支（按 git 分支名判定，见 branch-protection.ts）
 * 判定实现是 `branch-protection.ts` 的 SSOT，janitor 消费同一份。
 *
 * Wake/cool is delegated via callbacks so the scheduler stays pure and testable:
 *   - `wakeFn(slug)` — bring a branch from COLD to HOT (returns when HOT)
 *   - `coolFn(slug)` — bring a branch from HOT to COLD (returns when stopped)
 *
 * The scheduler is a no-op when `config.enabled === false`, preserving pre-v3.1
 * behavior bit-for-bit.
 */

export interface PreviewActivityStatus {
  status: 'ready' | 'unknown';
  reason?: PreviewActivityUnknownReason;
  observedAt?: string;
  lastUnknownAt?: string;
  recoveryGraceRemainingMs: number;
}

export interface PreviewActivityTransition {
  status: 'ready' | 'unknown';
  reason?: PreviewActivityUnknownReason;
  observedAt: string;
  lastUnknownAt?: string;
}

/** Bounded operational evidence. No branch names, people or deployment IDs. */
export interface CoolingReport {
  observedAt: number;
  scope: PreviewMemoryCapacity['scope'];
  availableMB: number;
  idleSeconds: number;
  configuredIdleSeconds?: number;
  blockedSeconds?: number;
  trigger: 'startup' | 'memory';
  outcome: 'no-candidate' | 'cooled' | 'failed' | 'clear';
  candidates?: CoolingCandidates;
}

function emptyCandidates() {
  return { eligible: 0, busy: 0, unknown: 0, protected: 0, unobserved: 0, recent: 0 };
}
type CoolingCandidates = ReturnType<typeof emptyCandidates>;

export interface SchedulerSnapshot {
  lastCooling?: CoolingReport;
  enabled: boolean;
  config: SchedulerConfig;
  hot: Array<{ slug: string; lastAccessedAt: string | undefined; pinned: boolean }>;
  cold: Array<{ slug: string; lastAccessedAt: string | undefined }>;
  capacityUsage: { current: number; max: number | null };
  memoryCapacity?: PreviewMemoryCapacity | null;
  previewActivity?: PreviewActivityStatus;
  resourcePressure: 'ample' | 'pressure' | 'unknown';
  occupancy: Array<{ slug: string; state: 'resident' | 'reserved' | 'unknown' | 'nonresident'; reason: string }>;
  protections: Array<{ slug: string; source: string; active: boolean; reviewRequired: boolean; pin?: BranchPin }>;
}

export type WakeFn = (slug: string) => Promise<void>;
export type CoolingCause = Exclude<PreviewReclaimRecord['cause'], 'disk'>;
export type CoolFn = (slug: string, cause: CoolingCause, policy?: CoolingPolicy) => Promise<void>;
type CoolingPolicy = { idleSeconds: number; configuredIdleSeconds: number; blockedSeconds: number };

// Only continuous, measured demand may borrow a shorter idle window. A single
// normal wake or a high utilization gauge never qualifies. Keep shorter settings.
const STARTUP_IDLE_TIERS = [
  { wait: 600, idle: 2 * 3600 },
  { wait: 300, idle: 4 * 3600 },
  { wait: 120, idle: 12 * 3600 },
];
const RELAXED_COOLING_INTERVAL_MS = 60_000;

/**
 * Minimal clock interface so tests can inject deterministic time.
 */
export interface Clock {
  now(): number;
  monotonicNow?(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

/**
 * Minimum interval (ms) between persistent writes of lastAccessedAt from
 * touch(). High-traffic branches can get dozens of requests per second; we
 * don't need each one to hit disk. In-memory timestamps are always fresh.
 */
const TOUCH_PERSIST_THROTTLE_MS = 15_000;
const ACTIVITY_RECOVERY_GRACE_MS = 60_000;
export const MAX_HOT_BRANCHES = 25;

export class SchedulerService {
  private lastCooling?: CoolingReport;
  private coolingReporter?: (report: CoolingReport) => void;
  private reportedAt?: number;

  setCoolingReporter(reporter: (report: CoolingReport) => void): void { this.coolingReporter = reporter; }

  private recordCooling(report: CoolingReport): void {
    const last = this.lastCooling;
    this.lastCooling = report;
    if (report.outcome === 'no-candidate' && last?.outcome === report.outcome && last.trigger === report.trigger
      && last.idleSeconds === report.idleSeconds && this.reportedAt !== undefined && report.observedAt >= this.reportedAt && report.observedAt - this.reportedAt < 300_000) return;
    try {
      this.coolingReporter?.(report);
      this.reportedAt = report.observedAt;
    } catch { console.warn('[scheduler] 无法记录内存调度决策'); }
  }

  private tickHandle: NodeJS.Timeout | null = null;
  private wakeFn: WakeFn | null = null;
  private coolFn: CoolFn | null = null;
  private runtimePresence?: () => ReadonlySet<string> | null;
  private operationProtection?: (slug: string) => boolean;
  private readonly cooling = new Set<string>();
  // One failed stop must not block every other idle preview. This is only
  // a per-pressure-pass preference, never a cached eligibility decision.
  private readonly failedCooling = new Set<string>();
  private readonly coolingTasks = new Map<string, Promise<void>>();
  private readonly waking = new Map<string, Promise<void>>();
  private readonly reservations = new Set<string>();
  private admission: Promise<unknown> = Promise.resolve();
  private tickInFlight?: Promise<void>;
  private pressure?: () => SchedulerSnapshot['resourcePressure'] | Promise<SchedulerSnapshot['resourcePressure']>;
  private observedPressure: SchedulerSnapshot['resourcePressure'] = 'unknown';
  private memoryCapacityProvider?: () => Promise<PreviewMemoryCapacity | null>;
  private hasStartupMemoryPressure?: (limitMB: number, requestedWakeMB?: number) => boolean;
  private blockedStartupWait?: (limitMB: number) => string | undefined;
  private waitingSince?: { id: string; first: number; last: number };
  private lastRelaxedAttempt?: number;
  private deferredWake?: { slug: string; memoryMB: number; expiresAt: number };
  private memoryCapacity: PreviewMemoryCapacity | null = null;
  private displayRead?: Promise<PreviewMemoryCapacity | null>;
  /** slug → epoch ms of last persisted touch, used to throttle save() */
  private lastPersistedTouch = new Map<string, number>();
  private activitySource?: { read: () => Promise<unknown>; isProbe: (fingerprint: string) => boolean; masterStartedAt: number };
  private activityRefresh?: Promise<boolean>;
  private activityUnknown = false;
  private activityGraceDeadline?: number;
  private activityUnknownReported = false;
  private activityReason?: PreviewActivityUnknownReason;
  private activityObservedAt?: string;
  private activityLastUnknownAt?: string;
  private activityLastObservedStatus?: PreviewActivityStatus['status'];
  private activityTransition?: (event: PreviewActivityTransition) => void;

  constructor(
    private readonly stateService: StateService,
    private readonly config: SchedulerConfig,
    private readonly clock: Clock = systemClock,
  ) {}

  setPreviewActivitySource(read: () => Promise<unknown>, isProbe: (fingerprint: string) => boolean,
    masterStartedAt = Date.now() - process.uptime() * 1000): void {
    this.activitySource = { read, isProbe, masterStartedAt };
    this.activityUnknown = true;
  }

  private activityMonotonicNow(): number { return this.clock.monotonicNow?.() ?? performance.now(); }

  setPreviewActivityTransitionListener(listener: (event: PreviewActivityTransition) => void): void {
    this.activityTransition = listener;
  }

  async readPreviewActivityStatus(): Promise<PreviewActivityStatus | undefined> {
    await this.refreshPreviewActivity();
    return this.previewActivityStatus();
  }

  private previewActivityStatus(): PreviewActivityStatus | undefined {
    if (!this.activitySource) return;
    return { status:this.activityUnknown ? 'unknown' : 'ready', reason:this.activityReason,
      observedAt:this.activityObservedAt, lastUnknownAt:this.activityLastUnknownAt,
      recoveryGraceRemainingMs:this.activityUnknown && this.activityGraceDeadline !== undefined
        ? Math.max(0, this.activityGraceDeadline - this.activityMonotonicNow()) : 0 };
  }

  private async refreshPreviewActivity(): Promise<boolean> {
    const source = this.activitySource;
    if (!source) return true;
    if (this.activityRefresh) return this.activityRefresh;
    this.activityRefresh = (async () => {
      const previousReason = this.activityReason;
      try {
        const value = await source.read();
        const historicalBoundarySettled = this.activityGraceDeadline !== undefined
          && this.activityMonotonicNow() >= this.activityGraceDeadline;
        const result = resolvePreviewActivity(value, this.clock.now(), source.masterStartedAt, source.isProbe, historicalBoundarySettled);
        for (const observation of result.observations) this.touchAt(observation.branchId, observation.at);
        this.activityUnknown = result.unknown;
        this.activityReason = result.reason;
      } catch { this.activityUnknown = true; this.activityReason = 'read-failed'; }
      const status = this.activityUnknown ? 'unknown' : 'ready';
      this.activityObservedAt = new Date(this.clock.now()).toISOString();
      if (this.activityUnknown && this.activityReason !== 'historical-marker') this.activityLastUnknownAt = this.activityObservedAt;
      const previousStatus = this.activityLastObservedStatus;
      this.activityLastObservedStatus = status;
      if ((status !== previousStatus || this.activityReason !== previousReason) && (previousStatus !== undefined || status === 'unknown')) {
        try { this.activityTransition?.({ status, reason: this.activityReason, observedAt: this.activityObservedAt, lastUnknownAt: this.activityLastUnknownAt }); }
        catch { console.warn('[scheduler] 预览活动状态事件未写入，请检查诊断存储'); }
      }
      if (!this.activityUnknown) return true;
      // 每进程只有一次恢复宽限。重复旧收据、持续读取失败及墙钟回拨都不能续期。
      this.activityGraceDeadline ??= this.activityMonotonicNow() + ACTIVITY_RECOVERY_GRACE_MS;
      if (this.activityMonotonicNow() >= this.activityGraceDeadline && !this.activityUnknownReported) {
        this.activityUnknownReported = true;
        console.warn('[scheduler] 预览访问状态仍不可确认，暂停自动降温和需要腾位的新唤醒');
      }
      return false; // 当前未知永远不是闲置证明；宽限只结算启动前的历史标记。
    })();
    try { return await this.activityRefresh; }
    finally { this.activityRefresh = undefined; }
  }

  setRuntimePresenceProvider(provider: () => ReadonlySet<string> | null): void { this.runtimePresence = provider; }
  setOperationProtection(provider: (slug: string) => boolean): void { this.operationProtection = provider; }
  setResourcePressureProvider(provider: NonNullable<SchedulerService['pressure']>): void { this.pressure = provider; }
  setMemoryCapacityProvider(provider: NonNullable<SchedulerService['memoryCapacityProvider']>,
    hasStartupMemoryPressure?: NonNullable<SchedulerService['hasStartupMemoryPressure']>,
    blockedStartupWait?: NonNullable<SchedulerService['blockedStartupWait']>): void {
    this.waitingSince = undefined;
    this.blockedStartupWait = blockedStartupWait;
    this.displayRead = undefined;
    this.memoryCapacityProvider = provider;
    this.hasStartupMemoryPressure = hasStartupMemoryPressure;
  }

  noteDeferredWakeMemory(slug: string, memoryMB: number): void {
    // Remember recent demand for cooling decisions. Only a later user visit can restart it.
    const tickMs = Math.max(1000, (this.config.tickIntervalSeconds || 60) * 1000);
    this.deferredWake = { slug, memoryMB, expiresAt: this.activityMonotonicNow() + 2 * tickMs };
  }

  private requestedWakeMemory(): number | undefined {
    const demand = this.deferredWake;
    if (!demand) return undefined;
    const branch = this.stateService.getBranch(demand.slug);
    if (this.activityMonotonicNow() < demand.expiresAt && branch && isAutoWakeEligible(branch,
      { projectPaused: this.stateService.getProject(branch.projectId || 'default')?.paused })) return demand.memoryMB;
    this.deferredWake = undefined;
    return undefined;
  }

  /**
   * Both dashboards share a single pending observation. Return unknown on timeout and
   * keep that answer until the underlying read settles, without accumulating waiters.
   * Actual admission and cooling always obtain their own unmodified reading below.
   */
  readDisplayCapacity(): Promise<PreviewMemoryCapacity | null> {
    const provider = this.memoryCapacityProvider;
    if (!provider) return Promise.resolve(null);
    if (this.displayRead) return this.displayRead;
    const shared = new Promise<PreviewMemoryCapacity | null>(resolve => {
      const timer = setTimeout(() => resolve(null), 200);
      const finish = (value: PreviewMemoryCapacity | null) => {
        clearTimeout(timer);
        if (this.displayRead === shared) this.displayRead = undefined;
        resolve(value);
      };
      Promise.resolve().then(() => provider()).then(finish, () => finish(null));
    });
    this.displayRead = shared;
    return shared;
  }

  async refreshMemoryCapacity(): Promise<PreviewMemoryCapacity | null> {
    try { this.memoryCapacity = await this.memoryCapacityProvider?.() ?? null; }
    catch { this.memoryCapacity = null; }
    return this.memoryCapacity;
  }
  private async refreshResourcePressure(): Promise<void> {
    try { this.observedPressure = await this.pressure?.() ?? 'unknown'; } catch { this.observedPressure = 'unknown'; }
  }
  private maxHot(): number { return Math.min(MAX_HOT_BRANCHES, this.config.maxHotBranches > 0 ? this.config.maxHotBranches : MAX_HOT_BRANCHES); }

  private occupancy(branch: BranchEntry): SchedulerSnapshot['occupancy'][number] {
    const row = (state: SchedulerSnapshot['occupancy'][number]['state'], reason: string) => ({ slug: branch.id, state, reason });
    if (this.reservations.has(branch.id) || this.operationProtection?.(branch.id)) return row('reserved', '在途操作');
    if (this.hasResidentRuntime(branch) || Object.values(branch.services || {}).some(s => s.status === 'running' && (s.staticWeb || s.runtimeKind === 'static'))) return row('resident', '已确认运行资源');
    const hinted = branch.heatState === 'hot' || branch.heatState === 'warming' || (branch.heatState === undefined && branch.status === 'running');
    if (!this.runtimePresence) return row(hinted ? 'resident' : 'nonresident', '兼容未接入运行盘点的实例');
    const services = Object.values(branch.services || {});
    const members = Object.values(branch.replicaSets || {}).flatMap(set => set.members);
    if (!this.readRunningNames()) return row(hinted || services.length > 0 || members.length > 0 ? 'unknown' : 'nonresident', '运行盘点未知，保留既有预约');
    // Absence alone is insufficient: require explicit idle/stop intent as well.
    const idle = branch.status === 'idle' && services.every(s => ['idle', 'stopped'].includes(s.status))
      && members.every(m => ['idle', 'stopped'].includes(m.status));
    if (idle && branch.heatState !== 'warming') return row('nonresident', services.length || members.length ? '已确认停止且无驻留资源' : '空闲登记，无服务或副本预约');
    return row(hinted || services.length > 0 || members.length > 0 ? 'unknown' : 'nonresident', '用途或运行状态待核对，保留预约');
  }

  private hasResidentRuntime(branch: BranchEntry): boolean {
    const names = this.readRunningNames();
    return Boolean(names && (Object.values(branch.services || {}).some(service =>
      serviceRuntimeRefs(service).some(runtime => names.has(runtime.containerName)))
      || Object.values(branch.replicaSets || {}).some(set => set.members.some(member =>
        member.containerName && names.has(member.containerName)))));
  }

  private readRunningNames(): ReadonlySet<string> | null {
    try { return this.runtimePresence?.() ?? null; } catch { return null; }
  }

  setWakeFn(fn: WakeFn): void {
    this.wakeFn = fn;
  }

  setCoolFn(fn: CoolFn): void {
    this.coolFn = fn;
  }

  /** Is the scheduler actively managing branches? */
  isEnabled(): boolean {
    return this.config.enabled === true;
  }

  /**
   * Flip the enabled flag at runtime. Mirrors the UI toggle exposed via
   * `PUT /api/scheduler/enabled`. Idempotent: enabling an already-enabled
   * scheduler or disabling an already-disabled one is a no-op. When flipping
   * from enabled→disabled we stop the tick loop; when flipping from
   * disabled→enabled we start it. The persistent storage side of the
   * override is the caller's responsibility (StateService.setSchedulerEnabledOverride).
   */
  setEnabled(enabled: boolean): void {
    if (this.config.enabled === enabled) return;
    this.waitingSince = undefined;
    this.config.enabled = enabled;
    if (enabled) {
      this.start();
      console.log('[scheduler] enabled at runtime (via UI toggle)');
    } else {
      this.stop();
      console.log('[scheduler] disabled at runtime (via UI toggle)');
    }
  }

  /**
   * Update the idle timeout at runtime. No start/stop needed: tick() reads
   * `this.config.idleTTLSeconds` fresh on every pass, so a running tick loop
   * picks up the new value automatically. Persistence is the caller's job
   * (StateService.setSchedulerIdleTTLOverride).
   */
  setIdleTTLSeconds(seconds: number): void {
    if (this.config.idleTTLSeconds === seconds) return;
    this.waitingSince = undefined;
    this.config.idleTTLSeconds = seconds;
    console.log(`[scheduler] idleTTLSeconds set to ${seconds} at runtime (via UI)`);
  }

  /**
   * Update the hot-pool cap at runtime. Capacity-based cooling in tick()
   * reads `this.config.maxHotBranches` fresh, so no restart is required.
   */
  setMaxHotBranches(max: number): void {
    if (this.config.maxHotBranches === max) return;
    this.config.maxHotBranches = max;
    console.log(`[scheduler] maxHotBranches set to ${max} at runtime (via UI)`);
  }

  /** Upgrade legacy running rows once at boot, preserving access times and explicit heat states. */
  restoreRunningHeat(): void {
    if (!this.isEnabled()) return;
    const changed: string[] = [];
    for (const [id, branch] of Object.entries(this.stateService.getState().branches)) {
      if (branch.heatState !== undefined || branch.status !== 'running') continue;
      branch.heatState = 'hot';
      changed.push(id);
    }
    if (changed.length) this.stateService.save(changed.map(id => ({ kind: 'branches', id })));
  }

  /**
   * Start the periodic tick. Safe to call multiple times.
   * Does nothing when scheduler is disabled.
   */
  start(): void {
    if (!this.isEnabled()) return;
    if (this.tickHandle) return;
    const intervalMs = Math.max(1000, (this.config.tickIntervalSeconds || 60) * 1000);
    this.tickHandle = setInterval(() => {
      this.tick().catch((err) => {
        console.error('[scheduler] tick error:', (err as Error).message);
      });
    }, intervalMs);
    // Don't keep the event loop alive just for ticking.
    if (typeof this.tickHandle.unref === 'function') {
      this.tickHandle.unref();
    }
    const capacity = this.memoryCapacityProvider ? 'dynamic-memory' : `maxHot=${this.maxHot()}`;
    console.log(`[scheduler] started (${capacity}, idleTTL=${this.config.idleTTLSeconds}s, tick=${this.config.tickIntervalSeconds}s)`);
  }

  /**
   * Stop the periodic tick. Used on process shutdown and in tests.
   */
  stop(): void {
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  /**
   * Called by the proxy after a successful route to a branch.
   * Updates `lastAccessedAt` (the LRU key) in memory immediately and persists
   * to disk at most once per TOUCH_PERSIST_THROTTLE_MS per branch.
   *
   * Throttling is safe because:
   *   - Eviction reads the in-memory timestamp, which is always fresh
   *   - The persisted value only matters on process restart, and
   *     15s staleness is acceptable for a restart window
   *
   * No-op when scheduler is disabled.
   */
  touch(slug: string): void {
    this.touchAt(slug, this.clock.now());
  }

  private touchAt(slug: string, observedAt: number): void {
    if (!this.isEnabled()) return;
    const branch = this.stateService.getBranch(slug);
    if (!branch) return;
    const now = this.clock.now();
    if (!Number.isFinite(observedAt) || observedAt > now || observedAt < Date.parse(branch.createdAt)
      || observedAt <= (Date.parse(branch.lastAccessedAt ?? '') || 0)) return;
    branch.lastAccessedAt = new Date(observedAt).toISOString();

    const lastPersist = this.lastPersistedTouch.get(slug) || 0;
    if (now - lastPersist >= TOUCH_PERSIST_THROTTLE_MS) {
      this.lastPersistedTouch.set(slug, now);
      this.stateService.save([{ kind: 'branches', id: slug }]);
    }
  }

  /**
   * Mark a branch as HOT in the scheduler's view.
   * Called after a successful wake (deploy/redeploy) completes.
   * Does NOT perform any wake action itself — that is the caller's job.
   */
  markHot(slug: string): void {
    if (!this.isEnabled()) return;
    const branch = this.stateService.getBranch(slug);
    if (!branch) return;
    branch.heatState = 'hot';
    if (!branch.lastAccessedAt) {
      branch.lastAccessedAt = new Date(this.clock.now()).toISOString();
    }
    this.stateService.save([{ kind: 'branches', id: slug }]);
  }

  /**
   * Cool a branch: invoke the registered coolFn and mark heatState=cold.
   * The coolFn is responsible for stopping containers and updating service statuses.
   * Pinned branches are never cooled — the call is a silent no-op.
   */
  async markCold(slug: string, cause: CoolingCause = 'capacity', policy?: CoolingPolicy): Promise<void> {
    if (this.coolingTasks.has(slug)) return;
    const task = this.performCold(slug, cause, policy);
    this.coolingTasks.set(slug, task);
    try { await task; } finally { this.coolingTasks.delete(slug); }
  }

  private async performCold(slug: string, cause: CoolingCause, policy?: CoolingPolicy): Promise<void> {
    if (!this.isEnabled()) return;
    const branch = this.stateService.getBranch(slug);
    if (!branch) return;
    if (this.isPinned(branch)) return;
    if ((branch.heatState === 'cold' && !this.hasResidentRuntime(branch)) || this.cooling.has(slug)) return;
    if (!this.coolFn) throw new Error('降温执行器未接入，保留现有占用');

    this.cooling.add(slug);
    branch.heatState = 'cooling';
    this.stateService.save([{ kind: 'branches', id: slug }]);

    try {
      if (this.coolFn) {
        if (policy) await this.coolFn(slug, cause, policy);
        else await this.coolFn(slug, cause);
      }
      branch.heatState = 'cold';
      this.stateService.save([{ kind: 'branches', id: slug }]);
      console.log(`[scheduler] cooled branch "${slug}"`);
    } catch (err) {
      console.error(`[scheduler] cool failed for "${slug}":`, (err as Error).message);
      // Revert on failure so we retry next tick.
      branch.heatState = 'hot';
      this.stateService.save([{ kind: 'branches', id: slug }]);
      throw err;
    } finally {
      this.cooling.delete(slug);
    }
  }

  /**
   * Wake a branch: invoke the registered wakeFn and mark heatState=hot.
   * Enforces capacity: if the hot pool would exceed maxHotBranches, evicts
   * the LRU non-pinned branch first.
   */
  async wake(slug: string): Promise<void> {
    if (this.stateService.getBranch(slug)?.archive) throw new Error('分支已归档，请先恢复后再启动');
    if (!this.isEnabled()) {
      if (this.wakeFn) await this.wakeFn(slug);
      return;
    }
    const branch = this.stateService.getBranch(slug);
    // Note: branch may not yet exist if this is a first-time request. In that
    // case we still call wakeFn (it will create the branch), and mark hot after.
    if (this.waking.has(slug)) return this.waking.get(slug);
    if (branch && branch.heatState === 'hot' && this.occupancy(branch).state === 'resident') {
      // Already hot — just refresh access time.
      this.touch(slug);
      return;
    }

    const operation = this.performWake(slug, branch);
    this.waking.set(slug, operation);
    try { await operation; } finally { this.waking.delete(slug); this.reservations.delete(slug); }
  }

  private async performWake(slug: string, branch: BranchEntry | undefined): Promise<void> {
    // Do not start a runtime while an already dispatched stop is still pending.
    await this.coolingTasks.get(slug);
    const admitted = this.admission.then(async () => {
      await this.evictLruIfOverCapacity(slug);
      this.reservations.add(slug);
    });
    this.admission = admitted.catch(() => {});
    await admitted;

    if (branch) {
      branch.heatState = 'warming';
      this.stateService.save([{ kind: 'branches', id: slug }]);
    }

    try {
      if (this.wakeFn) {
        await this.wakeFn(slug);
      }
      const fresh = this.stateService.getBranch(slug);
      if (fresh) {
        fresh.heatState = 'hot';
        fresh.lastAccessedAt = new Date(this.clock.now()).toISOString();
        this.stateService.save([{ kind: 'branches', id: slug }]);
      }
    } catch (err) {
      const fresh = this.stateService.getBranch(slug);
      if (fresh) {
        fresh.heatState = 'cold';
        this.stateService.save([{ kind: 'branches', id: slug }]);
      }
      throw err;
    }
  }

  /**
   * Mark a branch as pinned-by-user.
   */
  pin(slug: string, pin: BranchPin = createBranchPin({}, {}, 'internal', this.clock.now())): void {
    const branch = this.stateService.getBranch(slug);
    if (!branch) throw new Error(`分支 "${slug}" 不存在`);
    branch.pinnedByUser = true;
    branch.userPin = pin;
    this.stateService.save([{ kind: 'branches', id: slug }]);
  }

  /**
   * Remove pinned-by-user flag. Note: the branch may still be implicitly
   * pinned via defaultBranch / colorMarked / config.pinnedBranches.
   */
  unpin(slug: string): void {
    const branch = this.stateService.getBranch(slug);
    if (!branch) throw new Error(`分支 "${slug}" 不存在`);
    branch.pinnedByUser = false;
    this.stateService.save([{ kind: 'branches', id: slug }]);
  }

  reviewConfigPin(slug: string, pin: BranchPin): void {
    const branch = this.stateService.getBranch(slug);
    if (!branch || !this.config.pinnedBranches.includes(slug) || !pin.authorizationRef) throw new Error('仅可复核已登记的配置保护，且必须保留授权依据');
    branch.configPinReview = { ...pin, configuredBranches: [...this.config.pinnedBranches] };
    this.stateService.save([{ kind: 'branches', id: slug }]);
  }

  /**
   * Is this branch protected from eviction?
   *
   * 判定本身**不在这里**：统一走 `branch-protection.ts` 的 SSOT
   * （pinnedByUser / isColorMarked / per-project defaultBranch /
   *   config.pinnedBranches / 主干分支按 git 分支名判定）。
   *
   * 2026-07-27 P0：janitor 曾各写一份保护判定且漏了主干那条，导致 main 被整条删除。
   * 收敛到同一个函数后，两处漂移在结构上不再可能发生。行为与此前逐条判定完全一致。
   */
  isPinned(branch: BranchEntry): boolean {
    return resolveBranchProtection(branch, this.stateService, this.config.pinnedBranches ?? [], this.clock.now()).protected
      || Boolean(this.operationProtection?.(branch.id));
  }

  /**
   * Find the LRU (least-recently-accessed) non-pinned HOT branch.
   * Returns null if there's nothing to evict.
   */
  selectLruVictim(excludeSlug?: string, idleThrough?: number, counts = emptyCandidates(),
    relaxed = false): BranchEntry | null {
    const hotBranches = this.stateService.getAllBranches().filter(b => {
      const { state } = this.occupancy(b);
      if (state === 'nonresident') return false;
      if (state === 'reserved' || b.id === excludeSlug || this.cooling.has(b.id)) { counts.busy++; return false; }
      if (state === 'unknown') { counts.unknown++; return false; }
      if (this.isPinned(b)) { counts.protected++; return false; }
      if (idleThrough !== undefined) {
        const accessedAt = Date.parse(b.lastAccessedAt || '');
        if (!(accessedAt > 0)) { counts.unobserved++; return false; }
        if (accessedAt > idleThrough) { counts.recent++; return false; }
        if (relaxed && !this.canRelaxIdle(b, idleThrough)) { counts.busy++; return false; }
      }
      counts.eligible++;
      return true;
    });
    if (hotBranches.length === 0) return null;

    const untried = idleThrough === undefined || !this.failedCooling.size
      ? hotBranches : hotBranches.filter(branch => !this.failedCooling.has(branch.id));
    return (untried.length ? untried : hotBranches).reduce<BranchEntry | null>((oldest, b) => {
      if (!oldest) return b;
      const oldestTs = oldest.lastAccessedAt ? Date.parse(oldest.lastAccessedAt) : 0;
      const bTs = b.lastAccessedAt ? Date.parse(b.lastAccessedAt) : 0;
      return bTs < oldestTs ? b : oldest;
    }, null);
  }

  /**
   * Dynamic hosts defer wake at their memory limit without stopping another
   * branch. The count-based path remains for callers without a host sampler.
   */
  async evictLruIfOverCapacity(excludeSlug?: string): Promise<number> {
    if (this.memoryCapacityProvider) {
      const capacity = await this.refreshMemoryCapacity();
      if (!capacity) throw new Error('暂时无法确认预览内存容量，请稍后重试。');
      if (capacity.usedMB >= capacity.limitMB) throw new Error('预览内存已达容量上限，请等资源释放后重试。');
      return 0;
    }
    if (!this.isEnabled()) return 0;
    const max = this.maxHot();

    const hotCount = this.hotIds(excludeSlug).size;
    // +1 for the branch we're about to wake (if it's not already hot).
    if (hotCount + 1 <= max) return 0;
    if (!await this.refreshPreviewActivity()) throw new Error('预览访问状态暂不可确认，请稍后重试');

    let cooled = 0;
    while (this.hotIds(excludeSlug).size + 1 > max) {
      const victim = this.selectLruVictim(excludeSlug);
      const before = this.hotIds(excludeSlug).size;
      if (!victim) throw new Error(`热池已满（${before}/${max}），现有保护或用途待确认，暂不新增唤醒`);
      await this.markCold(victim.id, 'capacity');
      if (this.hotIds(excludeSlug).size >= before) throw new Error('降温未确认释放容量，暂不新增唤醒');
      cooled++;
    }
    return cooled;
  }

  /**
   * Background tick: cool branches idle for more than idleTTLSeconds,
   * and ensure capacity is within budget.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = this.runTick();
    try { await this.tickInFlight; } finally { this.tickInFlight = undefined; }
  }

  private canRelaxIdle(branch: BranchEntry, through: number): boolean {
    // Never evict a static-only placeholder, remote host, failed deploy, or
    // config-only row. Require a local running container and an open project.
    const project = this.stateService.getProject(branch.projectId);
    if (!project || project.paused || branch.archive || branch.status !== 'running'
      || isRemoteExecutorOwned(branch.executorId) || branch.remoteDeployment || branch.mirror
      || !(Date.parse(branch.lastAccessedAt || '') > 0)
      || this.waking.has(branch.id) || !this.hasResidentRuntime(branch)) return false;
    const services = Object.values(branch.services || {});
    if (!services.length || services.some(s => s.status !== 'running' || s.pendingRuntime)) return false;
    return [branch.createdAt, branch.lastAccessedAt, branch.lastPushAt, branch.lastDeployDispatchAt,
      branch.lastDeployAt, branch.lastDeployStartedAt, branch.lastReadyAt, branch.restoredFromArchiveAt,
      branch.lastAiOccupantAt, branch.lastPullAt].every(t => t == null || Date.parse(t) <= through);
  }

  /** 供已展开的内存报告使用。与实际调度共用压力分档和保护判断，不触发采样、策略推进或休眠。 */
  sleepEstimate(projects: ReadonlySet<string>, memory: (branch: BranchEntry) => number | null): SleepEstimate | undefined {
    if (!this.memoryCapacityProvider) return;
    const now = this.clock.now();
    const ttl = this.config.idleTTLSeconds || 900;
    const tickSeconds = Math.max(1, this.config.tickIntervalSeconds || 60);
    const activity = this.previewActivityStatus();
    const age = now - Date.parse(activity?.observedAt ?? '');
    const known = activity?.status === 'ready' && age >= 0 && age <= tickSeconds * 2000;
    const status = !this.isEnabled() ? 'disabled' : known && this.readRunningNames() ? 'enabled' : 'unknown';
    const tiers = [{ wait: 0, idle: ttl }, ...STARTUP_IDLE_TIERS.filter(t => t.idle < ttl).reverse()]
      .map(({ wait, idle }) => ({
        waitSeconds: wait, idleSeconds: idle, candidates: status === 'enabled' ? 0 : null,
        measured: 0, observedMiB: null as number | null,
      }));
    if (status !== 'enabled') return { status, tickSeconds, tiers };
    // 即使常规门槛也采用严格初筛。真正执行时须重新检查活动、部署和可用预算。
    for (const branch of this.stateService.getAllBranches()) {
      if (!projects.has(branch.projectId || 'default') || this.cooling.has(branch.id)
        || this.occupancy(branch).state !== 'resident' || this.isPinned(branch)) continue;
      const first = tiers.findIndex(t => this.canRelaxIdle(branch, now - t.idleSeconds * 1000));
      if (first < 0) continue;
      const mib = memory(branch);
      for (let i = first; i < tiers.length; i++) {
        const tier = tiers[i];
        tier.candidates = (tier.candidates ?? 0) + 1;
        if (mib != null && Number.isFinite(mib) && mib > 0) {
          tier.measured++;
          tier.observedMiB = (tier.observedMiB ?? 0) + mib;
        }
      }
    }
    for (const tier of tiers) {
      if (tier.candidates !== tier.measured) tier.observedMiB = null;
      else if (tier.observedMiB !== null) tier.observedMiB = Math.ceil(tier.observedMiB);
    }
    return { status, tickSeconds, tiers };
  }

  private startupPolicy(id: string | undefined, configured: number): CoolingPolicy | undefined {
    if (!id) { this.waitingSince = undefined; return; }
    const now = this.activityMonotonicNow();
    const previous = this.waitingSince;
    const maxGap = Math.max(90_000, 2 * (this.config.tickIntervalSeconds || 60) * 1000);
    if (!previous || previous.id !== id || now < previous.last || now - previous.last > maxGap) {
      this.waitingSince = { id, first: now, last: now };
      return;
    }
    previous.last = now;
    const blockedSeconds = Math.floor((now - previous.first) / 1000);
    const tier = STARTUP_IDLE_TIERS.find(t => blockedSeconds >= t.wait);
    if (!tier || configured <= tier.idle || (this.lastRelaxedAttempt !== undefined
      && now - this.lastRelaxedAttempt < RELAXED_COOLING_INTERVAL_MS)) return;
    return { idleSeconds: tier.idle, configuredIdleSeconds: configured, blockedSeconds };
  }

  private async runTick(): Promise<void> {
    if (!this.isEnabled()) return;
    if (!await this.refreshPreviewActivity()) { this.waitingSince = undefined; return; }
    await this.refreshResourcePressure();

    const now = this.clock.now();
    const idleTTLMs = (this.config.idleTTLSeconds || 900) * 1000;
    if (this.memoryCapacityProvider) {
      const capacity = await this.refreshMemoryCapacity();
      if (!capacity || !this.isEnabled()) { this.waitingSince = undefined; return; }
      const requestedWakeMB = this.requestedWakeMemory();
      const startupPressure = this.hasStartupMemoryPressure?.(capacity.limitMB, requestedWakeMB);
      if (!startupPressure) this.deferredWake = undefined;
      const wait = startupPressure ? this.blockedStartupWait?.(capacity.limitMB) : undefined;
      const relaxed = this.startupPolicy(wait, idleTTLMs / 1000);
      const sample = {
        observedAt: now, scope: capacity.scope, idleSeconds: idleTTLMs / 1000,
        availableMB: Math.max(0, Math.floor(capacity.limitMB - capacity.usedMB)),
      };
      if (capacity.usedMB < capacity.limitMB && !startupPressure) {
        this.failedCooling.clear();
        if (this.lastCooling && this.lastCooling.outcome !== 'clear') {
          this.recordCooling({ ...sample, trigger: this.lastCooling.trigger, outcome: 'clear' });
        }
        return;
      }
      this.observedPressure = 'pressure';
      const trigger = startupPressure ? 'startup' : 'memory';
      let candidates = emptyCandidates();
      let victim = this.selectLruVictim(undefined, now - idleTTLMs, candidates);
      let policy: CoolingPolicy | undefined;
      if (!victim && relaxed) {
        candidates = emptyCandidates();
        policy = relaxed;
        victim = this.selectLruVictim(undefined, now - 1000 * relaxed.idleSeconds, candidates, true);
        if (victim) {
          // Re-read activity and budget after selection. Dispatch synchronously
          // after checking the current object, operation leases and wake queue.
          if (!await this.refreshPreviewActivity()) { this.waitingSince = undefined; return; }
          const fresh = await this.refreshMemoryCapacity();
          if (!fresh || !this.isEnabled() || !this.waitingSince || this.waitingSince.id !== wait
            || this.blockedStartupWait?.(fresh.limitMB) !== wait) { this.waitingSince = undefined; return; }
          if (this.stateService.getBranch(victim.id) !== victim || this.isPinned(victim)
            || this.occupancy(victim).state !== 'resident' || this.cooling.has(victim.id)
            || !this.canRelaxIdle(victim, this.clock.now() - 1000 * relaxed.idleSeconds)) return;
          this.lastRelaxedAttempt = this.activityMonotonicNow();
        }
      }
      const decision = { ...sample, ...policy };
      if (!victim || this.failedCooling.has(victim.id)) this.failedCooling.clear();
      if (!victim) {
        this.recordCooling({ ...decision, trigger, candidates, outcome: 'no-candidate' });
        return;
      }
      try {
        await this.markCold(victim.id, trigger, policy);
        this.recordCooling({ ...decision, trigger, candidates, outcome: victim.heatState === 'cold' ? 'cooled' : 'failed' });
      } catch (error) {
        this.failedCooling.add(victim.id);
        this.recordCooling({ ...decision, trigger, candidates, outcome: 'failed' });
        throw error;
      }
      return;
    }

    // 1. Idle-based cooling
    const hotBranches = this.getHotBranches();
    for (const branch of this.observedPressure === 'ample' ? [] : hotBranches) {
      if (this.isPinned(branch)) continue;
      if (this.occupancy(branch).state !== 'resident') continue;
      const lastAccess = branch.lastAccessedAt ? Date.parse(branch.lastAccessedAt) : 0;
      if (lastAccess <= 0) continue; // never accessed; don't cool yet
      if (now - lastAccess > idleTTLMs) {
        try {
          await this.markCold(branch.id, 'idle');
        } catch (err) {
          console.error(`[scheduler] idle cool failed for "${branch.id}":`, (err as Error).message);
        }
      }
    }

    // 2. Capacity-based cooling (in case external deploys bypassed wake())
    const max = this.maxHot();
    if (max > 0) {
      const attempted = new Set<string>();
      while (this.hotIds().size > max) {
        const victim = this.selectLruVictim();
        if (!victim || attempted.has(victim.id)) break;
        attempted.add(victim.id);
        try {
          await this.markCold(victim.id, 'capacity');
        } catch {
          break;
        }
      }
    }
  }

  /**
   * Return the current hot pool as BranchEntry[].
   * A branch is considered "hot" when heatState=hot OR heatState is undefined
   * but the branch is actually running (legacy branches pre-scheduler).
   */
  private getHotBranches(): BranchEntry[] {
    return this.stateService.getAllBranches().filter(b => this.occupancy(b).state !== 'nonresident');
  }

  private hotIds(exclude?: string): Set<string> {
    return new Set([...this.getHotBranches().map(b => b.id), ...this.reservations].filter(id => id !== exclude));
  }

  /** A health read needs one occupancy pass, no pins, protection details or cold inventory. */
  getHealthSummary(capacity = this.memoryCapacity) {
    return { enabled:this.isEnabled(), maxHotBranches:this.maxHot(), idleTTLSeconds:this.config.idleTTLSeconds,
      hotCount:this.getHotBranches().length, lastCooling:this.lastCooling, previewActivity:this.previewActivityStatus(),
      memoryCapacity:this.memoryCapacityProvider ? capacity : undefined };
  }

  /**
   * Return a serializable snapshot for the Dashboard / API.
   */
  getSnapshot(capacity = this.memoryCapacity): SchedulerSnapshot {
    const all = this.stateService.getAllBranches();
    const hot = this.getHotBranches()
      .map(b => ({
        slug: b.id,
        lastAccessedAt: b.lastAccessedAt,
        pinned: this.isPinned(b),
      }));
    const cold = all
      .filter(b => (b.heatState === 'cold' || b.heatState === 'cooling') && !this.hasResidentRuntime(b))
      .map(b => ({
        slug: b.id,
        lastAccessedAt: b.lastAccessedAt,
      }));

    return {
      enabled: this.isEnabled(),
      config: { ...this.config, maxHotBranches: this.maxHot() },
      hot,
      cold,
      lastCooling: this.lastCooling,
      capacityUsage: {
        current: this.hotIds().size,
        max: this.memoryCapacityProvider ? null : this.maxHot(),
      },
      memoryCapacity: this.memoryCapacityProvider ? capacity : undefined,
      resourcePressure: this.observedPressure,
      occupancy: all.map(b => this.occupancy(b)),
      protections: all.flatMap(branch => {
        const rows: SchedulerSnapshot['protections'] = [];
        for (const [source, enabled, pin] of [['user', branch.pinnedByUser, branch.userPin], ['debug', branch.isColorMarked, branch.colorMarkPin]] as const) {
          if (enabled) rows.push({ slug: branch.id, source, active: !pinExpired(pin, this.clock.now()), reviewRequired: pinNeedsReview(pin), pin });
        }
        if (this.config.pinnedBranches.includes(branch.id)) {
          const pin = reviewedConfigPin(branch.configPinReview, this.config.pinnedBranches);
          rows.push({ slug: branch.id, source: 'config-pinned', active: !pinExpired(pin, this.clock.now()), reviewRequired: pinNeedsReview(pin), pin });
        }
        const implicit = resolveBranchProtection({ ...branch, pinnedByUser: false, isColorMarked: false }, this.stateService, [], this.clock.now());
        if (implicit.protected) rows.push({ slug: branch.id, source: implicit.reason!, active: true, reviewRequired: implicit.reason === 'config-pinned' });
        return rows;
      }),
      ...(this.activitySource ? { previewActivity:this.previewActivityStatus() } : {}),
    };
  }
}
