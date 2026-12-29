import os from 'node:os';
import { DeploymentPhaseTimeout, type QueuedPhase } from './deployment-admission.js';
import { readFile } from 'node:fs/promises';
import type { BranchEntry, BuildProfile, IShellExecutor, ServiceRuntimeRef } from '../types.js';
import { serviceRuntimeRefs } from './service-runtime.js';
import { ProjectAdmissionOrder } from './project-admission-order.js';
import { buildLoadPressure, buildGateStatus, registerJointBuildSlot, pumpWaiters as pumpBuildWaiters,
  type BuildLoadPressure, type BuildSlot, type AcquireOptions } from './build-gate.js';
import { HOST_LOAD_SATURATED_RATIO } from './control-plane-pressure.js';

let memorySample: { mb: number; at: number } | undefined;
let memoryRead: Promise<void> | undefined;
let daemonMemory: { usedMB: number; pids?: number; at: number; maxAgeMs: number } | undefined;
export function setDeploymentPhaseHostUsage(usedMB: number, at: number, maxAgeMs: number, pids?: number): void {
  if (Number.isFinite(usedMB) && usedMB >= 0) daemonMemory = { usedMB, at, maxAgeMs, pids };
}
export function deploymentHostPidBudget(): number | null {
  const raw = process.env.CDS_HOST_PID_BUDGET;
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 128 ? value : 0;
}
function sampleHostAvailablePids(): number {
  const budget = deploymentHostPidBudget();
  if (budget === null) return Infinity;
  if (!budget || !daemonMemory || daemonMemory.pids === undefined || Date.now() - daemonMemory.at > daemonMemory.maxAgeMs) return 0;
  return Math.max(0, budget - daemonMemory.pids - 256);
}
export function deploymentHostMemoryBudgetMB(): number | null {
  const raw = process.env.CDS_HOST_MEMORY_BUDGET_MB;
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1024 ? value : 0;
}
function samplePhysicalHostMemoryMB(): number | undefined {
  if (process.platform !== 'linux') return os.freemem() / 1048576;
  if (!memoryRead && (!memorySample || Date.now() - memorySample.at >= 500)) {
    memoryRead = readFile('/proc/meminfo', 'utf8').then(text => {
      const value = /(?:^|\n)MemAvailable:\s+(\d+) kB/.exec(text);
      if (!value) throw new Error('memory sample unavailable');
      memorySample = { mb: Number(value[1]) / 1024, at: Date.now() };
    }).catch(() => { memorySample = undefined; })
      .finally(() => { memoryRead = undefined; });
  }
  return memorySample && Date.now() - memorySample.at <= 5000 ? memorySample.mb : undefined;
}

function sampleHostMemoryMB(): number {
  const physical = samplePhysicalHostMemoryMB() ?? 0;
  const budget = deploymentHostMemoryBudgetMB();
  if (budget === null) return physical;
  if (!budget || !daemonMemory || Date.now() - daemonMemory.at > daemonMemory.maxAgeMs) return 0;
  return Math.max(0, Math.min(physical, budget - daemonMemory.usedMB));
}

export const PREVIEW_MEMORY_LIMIT_PERCENT = 85;
export interface PreviewMemoryCapacity {
  scope: 'host' | 'docker';
  totalMB: number;
  usedMB: number;
  limitMB: number;
}

export function calculatePreviewMemoryCapacity(physicalTotalMB: number, physicalAvailableMB: number | undefined,
  docker?: { totalMB: number; usedMB: number }): PreviewMemoryCapacity | null {
  if (physicalAvailableMB === undefined || !Number.isFinite(physicalAvailableMB)
    || !Number.isFinite(physicalTotalMB) || physicalTotalMB <= 0
    || physicalAvailableMB < 0 || physicalAvailableMB > physicalTotalMB) return null;
  const host = { scope: 'host' as const, totalMB: physicalTotalMB, usedMB: physicalTotalMB - physicalAvailableMB,
    limitMB: physicalTotalMB * PREVIEW_MEMORY_LIMIT_PERCENT / 100 };
  if (!docker) return host;
  if (!Number.isFinite(docker.totalMB) || docker.totalMB <= 0 || !Number.isFinite(docker.usedMB) || docker.usedMB < 0) return null;
  const daemon = { scope: 'docker' as const, ...docker, limitMB: docker.totalMB * PREVIEW_MEMORY_LIMIT_PERCENT / 100 };
  return daemon.limitMB - daemon.usedMB < host.limitMB - host.usedMB ? daemon : host;
}

function samplePreviewMemoryCapacity(): PreviewMemoryCapacity | null {
  const physical = samplePhysicalHostMemoryMB();
  const dockerBudget = deploymentHostMemoryBudgetMB();
  if (dockerBudget === null) return calculatePreviewMemoryCapacity(os.totalmem() / 1048576, physical);
  if (!dockerBudget || !daemonMemory || Date.now() - daemonMemory.at > daemonMemory.maxAgeMs) return null;
  return calculatePreviewMemoryCapacity(os.totalmem() / 1048576, physical, { totalMB: dockerBudget, usedMB: daemonMemory.usedMB });
}

export async function deploymentPreviewMemoryCapacity(): Promise<PreviewMemoryCapacity | null> {
  samplePhysicalHostMemoryMB();
  if (memoryRead) await memoryRead;
  return samplePreviewMemoryCapacity();
}

function samplePreviewStartupMemoryMB(): number {
  const capacity = samplePreviewMemoryCapacity();
  return capacity ? Math.max(0, capacity.limitMB - capacity.usedMB) : Number.NaN;
}

let memoryProvider = samplePreviewStartupMemoryMB;
export function setDeploymentPhaseMemoryProvider(provider: (() => number) | null): void {
  memoryProvider = provider || samplePreviewStartupMemoryMB;
}
/** Reports available memory before the preview-specific reserve. */
export async function deploymentHostAvailableMemoryMB(): Promise<number> {
  sampleHostMemoryMB();
  if (memoryRead) await memoryRead;
  return sampleHostMemoryMB();
}

export type DeploymentPhase = 'pull' | 'start' | 'ready' | 'cleanup' | 'terminal';
export const DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS = 20 * 60_000;
export interface DeploymentPhaseOwner { projectId?: string; branchId?: string; profileId?: string; operationId?: string | null; operationGeneration?: number }
export interface SourceStartAdmission {
  readonly buildSlot: BuildSlot;
  readonly consumed: boolean;
  take(key: string, owner: DeploymentPhaseOwner, memoryMB: number | undefined, check: () => void): () => void;
  dispose(): void;
}
interface Request {
  owner: DeploymentPhaseOwner; check?: () => void; signal?: AbortSignal;
  resolve: (release: () => void) => void; reject: (error: Error) => void;
  abort?: () => void; memoryMB: number; enqueuedAt: number; waitId: string;
  reservationKey?: string;
  pids: number;
  tryAcquireBuild?: () => boolean;
}

/** 阶段互不占槽；旧服务的物理占用已在可用内存内，新启动额外预留控制面余量。 */
export class DeploymentPhaseBudget {
  private nextWaitId = 0;
  private readonly active = new Map<DeploymentPhase, Set<Request>>();
  private readonly waiting = new Map<DeploymentPhase, Request[]>();
  private readonly projectOrders = new Map<DeploymentPhase, ProjectAdmissionOrder>();
  private readonly memoryReservations = new Map<string, { memoryMB: number; pids: number; owner: DeploymentPhaseOwner;
    startup?: { check?: () => void }; recovered?: boolean; containerId?: string }>();
  private timer?: NodeJS.Timeout;
  private onRecoveredMemoryPressure?: () => void;
  private readonly limits: Record<DeploymentPhase, number>;
  constructor(private readonly availableMemoryMB: () => number = () => memoryProvider(),
    limits: Partial<Record<DeploymentPhase, number>> = {},
    private readonly headroomMB = 1024, private readonly availablePids = sampleHostAvailablePids,
    private readonly hostLoad: () => BuildLoadPressure = buildLoadPressure) { this.limits = { pull: 3, start: 3, ready: 3, cleanup: 1, terminal: 1, ...limits }; }

  private describeWait(phase: DeploymentPhase, request: Request): QueuedPhase {
    const memory = phase === 'start' ? this.startupMemory(request.memoryMB, request.reservationKey) : undefined;
    const blocked = memory && (memory.availableMB === null || memory.availableMB < memory.requiredMB);
    return { ...request.owner, enqueuedAt: request.enqueuedAt,
      ...(blocked ? { memory: { ...memory,
        deficitMB: memory.availableMB === null ? null : memory.requiredMB - memory.availableMB } } : {}),
      reason: blocked ? 'memory-headroom'
        : phase === 'start' && !this.pidsAllow(request) ? 'pid-headroom'
        : phase === 'start' && !this.cpuAllows(request) ? 'cpu-startup-capacity'
        : phase === 'start' && request.tryAcquireBuild && (this.active.get(phase)?.size || 0) < this.limits[phase] ? 'build-capacity' : 'phase-capacity' };
  }

  startQueueSnapshot(): QueuedPhase[] {
    return (this.waiting.get('start') || []).map(request => this.describeWait('start', request));
  }

  snapshot() {
    return Object.fromEntries((['pull', 'start', 'ready', 'cleanup', 'terminal'] as const).map(phase => [phase, {
      limit: this.limits[phase], active: [...(this.active.get(phase) || [])].map(request => ({ ...request.owner, memoryMB: request.memoryMB })),
      queued: (this.waiting.get(phase) || []).map(request => this.describeWait(phase, request)),
    }]));
  }

  /** 只观测真实、有界且资格仍有效的排队，不把执行中或已过期任务伪装成等待。 */
  waitingOperation(operationId: string, generation: number): { phase: DeploymentPhase; enqueuedAt: number; deadlineAt: number; waitId: string } | undefined {
    if (!operationId || !Number.isSafeInteger(generation) || generation < 1) return undefined;
    for (const [phase, queue] of this.waiting) for (const request of queue) {
      if (request.owner.operationId !== operationId || request.owner.operationGeneration !== generation
        || !request.check || request.signal?.aborted || Date.now() - request.enqueuedAt > DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS) continue;
      try { request.check?.(); } catch { continue; }
      return { phase, enqueuedAt: request.enqueuedAt, deadlineAt: request.enqueuedAt + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS, waitId: request.waitId };
    }
    return undefined;
  }

  releaseMemory(key: string): void { this.memoryReservations.delete(key); this.pump(); }
  reserveKnownMemory(key: string, memoryMB: number, owner: DeploymentPhaseOwner, pids = 64, recovered = false, containerId?: string): void {
    this.memoryReservations.set(key, { memoryMB: Math.max(1, memoryMB || 512), pids: Math.max(1, pids || 64), owner, recovered,
      containerId: containerId && /^[a-f0-9]{64}$/.test(containerId) ? containerId : undefined });
  }
  memorySnapshot() { return [...this.memoryReservations].map(([key, { memoryMB, pids, owner }]) => ({ key, memoryMB, pids, owner })); }
  hasStartupMemoryHeadroom(memoryMB: number): boolean { return this.memoryAllows(memoryMB); }

  hasKnownStartupShortage(memoryMB: number): boolean {
    const { availableMB, requiredMB } = this.startupMemory(memoryMB);
    return availableMB !== null && availableMB < requiredMB;
  }

  /** One live, satisfiable request. A retry has a new identity. Neither an
   * unavailable counter nor a stale queue snapshot can relax the idle policy. */
  blockedStartupWait(limitMB: number): string | undefined {
    for (const request of this.waiting.get('start') || []) {
      if (request.signal?.aborted || Date.now() - request.enqueuedAt > DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS
        || request.memoryMB + this.headroomMB > limitMB) continue;
      try { request.check?.(); } catch { continue; }
      const {availableMB, requiredMB} = this.startupMemory(request.memoryMB, request.reservationKey);
      if (availableMB !== null && availableMB < requiredMB) return request.waitId;
    }
    return undefined;
  }

  hasStartupMemoryPressure(limitMB: number, requestedWakeMB?: number): boolean {
    const blocked = (memoryMB: number, key?: string) =>
      memoryMB + this.headroomMB <= limitMB && !this.memoryAllows(memoryMB, key);
    if (requestedWakeMB !== undefined && blocked(requestedWakeMB)) return true;
    return (this.waiting.get('start') || []).some(request => {
      if (request.signal?.aborted || Date.now() - request.enqueuedAt > DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS) return false;
      try { request.check?.(); } catch { return false; }
      return blocked(request.memoryMB, request.reservationKey);
    });
  }
  /** 在异步停止/失败收尾之前捕获预约身份，确认后也不能清掉同名称的新预约。 */
  captureMemoryRelease(key: string, owner?: DeploymentPhaseOwner): () => boolean {
    const reservation = this.memoryReservations.get(key);
    const owned = !owner || reservation && (['projectId', 'branchId', 'profileId', 'operationId', 'operationGeneration'] as const)
      .every(field => reservation.owner[field] === owner[field]);
    return () => {
      if (!owned || !reservation || this.memoryReservations.get(key) !== reservation) return false;
      this.releaseMemory(key); return true;
    };
  }

  /** 真实盘点只释放同一份已终结预约；读取期间的新预约或在途创建不能被旧回执清掉。 */
  async reconcileMemoryReservations(unused: (key: string, owner: DeploymentPhaseOwner, containerId?: string) => Promise<boolean>,
    options: { recoveredOnly?: boolean; afterKey?: string } = {}): Promise<{ released: string[]; retained: string[] }> {
    const released: string[] = [], retained: string[] = [];
    const activeStart = (key: string) => [...(this.active.get('start') || [])].some(request => request.reservationKey === key);
    const candidates = [...this.memoryReservations].filter(([, reservation]) => !options.recoveredOnly || reservation.recovered);
    const after = candidates.findIndex(([key]) => key === options.afterKey);
    const ordered = after < 0 ? candidates : [...candidates.slice(after + 1), ...candidates.slice(0, after + 1)];
    for (const [key, reservation] of ordered) {
      let confirmed = false;
      if (!activeStart(key)) {
        try { confirmed = await unused(key, { ...reservation.owner }, reservation.containerId); } catch { /* 未确认仍保留 */ }
      }
      if (confirmed && this.memoryReservations.get(key) === reservation && !activeStart(key)) {
        this.releaseMemory(key); released.push(key);
      } else retained.push(key);
    }
    return { released, retained };
  }
  setRecoveredMemoryPressureHandler(handler?: () => void): void { this.onRecoveredMemoryPressure = handler; }

  private startupMemory(requestedMB: number, key?: string) {
    const available = this.availableMemoryMB();
    const reservedMB = [...this.memoryReservations].reduce((sum, [name, reservation]) => sum + (name === key ? 0 : reservation.memoryMB), 0)
      + [...(this.active.get('start') || [])].filter(request => !request.reservationKey).reduce((sum, request) => sum + request.memoryMB, 0);
    return { availableMB: Number.isFinite(available) ? available : null, reservedMB,
      requestedMB, headroomMB: this.headroomMB, requiredMB: this.headroomMB + reservedMB + requestedMB };
  }

  private memoryAllows(memoryMB: number, key?: string): boolean {
    const { availableMB, requiredMB } = this.startupMemory(memoryMB, key);
    return availableMB !== null && availableMB >= requiredMB;
  }
  private pidsAllow(request: Request): boolean {
    const reserved = [...this.memoryReservations].reduce((sum, [key, value]) => sum + (key === request.reservationKey ? 0 : value.pids), 0)
      + [...(this.active.get('start') || [])].filter(item => !item.reservationKey).reduce((sum, item) => sum + item.pids, 0);
    return this.availablePids() >= reserved + request.pids;
  }

  private cpuAllows(request: Request): boolean {
    // 历史物理责任不是本进程的启动体；资格失效只归还CPU占位，内存和PID仍须真实回收证明。
    const current = (check?: () => void) => { try { check?.(); return true; } catch { return false; } };
    const warming = [...this.memoryReservations].filter(([key, value]) => key !== request.reservationKey
      && value.startup && current(value.startup.check)).length
      + [...(this.active.get('start') || [])].filter(item => !item.reservationKey && current(item.check)).length;
    const pressure = this.hostLoad();
    const limit = pressure.ratio >= HOST_LOAD_SATURATED_RATIO ? 1 : this.limits.start;
    return warming < limit;
  }
  private startAllows(request: Request): boolean {
    return this.memoryAllows(request.memoryMB, request.reservationKey) && this.pidsAllow(request) && this.cpuAllows(request);
  }

  acquire(phase: DeploymentPhase, owner: DeploymentPhaseOwner, options: {
    check?: () => void; signal?: AbortSignal; memoryMB?: number; reservationKey?: string; pids?: number;
    /** 仅在启动资源均可授予时同步取得配套构建槽，失败仍留队且不占启动资源。 */
    tryAcquireBuild?: () => boolean;
  } = {}): Promise<() => void> {
    try { options.check?.(); } catch (error) { return Promise.reject(error); }
    if (options.signal?.aborted) return Promise.reject(new Error('部署阶段等待已取消'));
    const waiting = this.waiting.get(phase) || [];
    if (waiting.length >= 64) return Promise.reject(new Error('部署阶段等待已满，请稍后重试；旧服务保持可用'));
    this.waiting.set(phase, waiting);
    return new Promise((resolve, reject) => {
      const request: Request = { owner, check: options.check, signal: options.signal, resolve, reject,
        memoryMB: phase === 'start' ? Math.max(1, options.memoryMB || 512) : 0, pids: phase === 'start' ? Math.max(1, options.pids || 64) : 0,
        enqueuedAt: Date.now(), reservationKey: options.reservationKey, waitId: String(++this.nextWaitId),
        tryAcquireBuild: phase === 'start' ? options.tryAcquireBuild : undefined };
      request.abort = () => {
        const index = waiting.indexOf(request);
        if (index >= 0) { waiting.splice(index, 1); request.signal?.removeEventListener('abort', request.abort!);
          reject(new Error('部署阶段等待已取消')); this.pump(); }
      };
      options.signal?.addEventListener('abort', request.abort, { once: true });
      waiting.push(request); this.pump();
      if (phase === 'start' && this.onRecoveredMemoryPressure && waiting.includes(request)
        && !this.memoryAllows(request.memoryMB, request.reservationKey)
        && [...this.memoryReservations].some(([key, reservation]) => key !== request.reservationKey && reservation.recovered && reservation.containerId)) {
        // Start the same bounded read-only reconciliation as the periodic sweep without waiting for the next tick.
        queueMicrotask(() => { if (waiting.includes(request)) this.onRecoveredMemoryPressure?.(); });
      }
      if (!this.timer && [...this.waiting.values()].some(queue => queue.length)) {
        this.timer = setInterval(() => this.pump(), 500); this.timer.unref();
      }
    });
  }

  /** 只供首次源码启动；编译与启动一起授予，已有服务仍沿原编译排队保护。 */
  async acquireSourceStart(owner: DeploymentPhaseOwner, key: string,
    buildOptions: AcquireOptions,
    options: { check?: () => void; signal?: AbortSignal; memoryMB?: number } = {}): Promise<SourceStartAdmission> {
    const capturedOwner = { ...owner };
    let buildSlot: BuildSlot | undefined, queueError: unknown;
    let currentCheck = () => {
      if (queueError !== undefined) throw queueError;
      options.check?.();
      if (options.signal?.aborted || buildOptions.signal?.aborted || buildOptions.isCancelled?.()) throw new Error('部署阶段等待已取消');
    };
    let tryBuild!: () => boolean;
    const registration = registerJointBuildSlot({ ...buildOptions, holder: buildOptions.holder
      ?? { ...capturedOwner, operationId: capturedOwner.operationId ?? undefined } }, () => {
      if (!tryBuild) return false;
      try { currentCheck(); } catch { return false; }
      const queue = this.waiting.get('start') || [], index = queue.findIndex(request => request.tryAcquireBuild === tryBuild);
      if (index < 0 || (this.active.get('start')?.size || 0) >= this.limits.start || !this.startAllows(queue[index])) return false;
      return !queue.slice(0, index).some(prior => (prior.owner.projectId || '_unknown') === (capturedOwner.projectId || '_unknown')
        && (!prior.tryAcquireBuild || this.startAllows(prior)));
    });
    tryBuild = () => {
      if (this.memoryReservations.has(key)) throw new Error('首次启动身份已有物理预约，请先核对原运行状态');
      buildSlot = registration.tryAcquire(); return !!buildSlot;
    };
    const enqueuedAt = Date.now(), pending = this.acquire('start', capturedOwner,
      { ...options, reservationKey: key, check: () => currentCheck(), tryAcquireBuild: tryBuild });
    let queued = false, queueEnded = false, releaseStart: (() => void) | undefined, memoryCleanup: (() => boolean) | undefined;
    const finishQueue = () => { if (queued && !queueEnded) { queueEnded = true; buildOptions.onStart?.({ waitedMs: Date.now() - enqueuedAt }); } };
    try {
      if (!buildSlot) { queued = true; const status = buildGateStatus();
        buildOptions.onQueued?.({ ahead: Math.max(0, status.queued - 1), active: status.active, max: status.max }); }
      const release = await pending; releaseStart = release;
      const reservation = this.memoryReservations.get(key), releaseMemory = this.captureMemoryRelease(key, capturedOwner);
      memoryCleanup = releaseMemory; finishQueue(); currentCheck();
      let consumed = false, disposed = false;
      const dispose = () => { if (disposed) return; disposed = true; release(); if (!consumed) releaseMemory(); buildSlot!.release(); };
      return { buildSlot: buildSlot!, get consumed() { return consumed; }, dispose,
        take: (actualKey, actualOwner, memoryMB, check) => {
          if (disposed || consumed || actualKey !== key || this.memoryReservations.get(key) !== reservation
            || Math.max(1, memoryMB || 512) !== reservation?.memoryMB
            || (['projectId', 'branchId', 'profileId', 'operationId', 'operationGeneration'] as const)
              .some(field => actualOwner[field] !== capturedOwner[field])) throw new Error('首次启动准入身份或资源已变化');
          const priorCheck = currentCheck; currentCheck = () => { priorCheck(); check(); };
          currentCheck(); consumed = true; return release;
        } };
    } catch (error) {
      queueError = error; this.pump();
      releaseStart ??= await pending.catch(() => undefined);
      if (releaseStart && !memoryCleanup) memoryCleanup = this.captureMemoryRelease(key, capturedOwner);
      releaseStart?.(); memoryCleanup?.(); buildSlot?.release();
      // 未获准入不得触发成功 onStart；原路由异常收尾负责结清队列显示。
      throw error;
    } finally { registration.dispose(); }
  }

  pump(): void {
    for (const [phase, queue] of this.waiting) {
      const active = this.active.get(phase) || new Set<Request>(); this.active.set(phase, active);
      for (let index = queue.length - 1; index >= 0; index--) {
        const request = queue[index];
        try { request.check?.(); if (request.signal?.aborted) throw new Error('部署阶段等待已取消');
          const now = Date.now();
          if (now - request.enqueuedAt > DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS) {
            throw new DeploymentPhaseTimeout(phase, this.describeWait(phase, request), now);
          }
        } catch (error) { queue.splice(index, 1); request.signal?.removeEventListener('abort', request.abort!); request.reject(error as Error); }
      }
      const unavailable = new Set<Request>();
      while (active.size < this.limits[phase] && queue.length) {
        const order = this.projectOrders.get(phase) || new ProjectAdmissionOrder();
        this.projectOrders.set(phase, order);
        // 联合准入尚缺物理资源或本轮确认缺编译槽时，不挡同项目已持编译槽的更新。
        // 普通请求和其余合格请求仍沿原项目轮转与项目内部顺序，避免半份资源相互等待。
        const eligible = (request: Request) => phase !== 'start' || this.startAllows(request);
        const available = queue.filter(request => !unavailable.has(request) && (!request.tryAcquireBuild || eligible(request)));
        const eligibleIndex = order.next(available, request => request.owner.projectId, eligible);
        if (eligibleIndex < 0) break;
        const candidate = available[eligibleIndex], index = queue.indexOf(candidate);
        try {
          if (candidate.tryAcquireBuild && !candidate.tryAcquireBuild()) { unavailable.add(candidate); continue; }
        } catch (error) {
          queue.splice(index, 1); candidate.signal?.removeEventListener('abort', candidate.abort!); candidate.reject(error as Error); continue;
        }
        const [request] = queue.splice(index, 1);
        request.signal?.removeEventListener('abort', request.abort!);
        active.add(request); order.grant(request.owner.projectId);
        if (phase === 'start' && request.reservationKey) {
          this.reserveKnownMemory(request.reservationKey, request.memoryMB, request.owner, request.pids);
          this.memoryReservations.get(request.reservationKey)!.startup = { check: request.check };
        }
        let released = false;
        request.resolve(() => { if (released) return; released = true; active.delete(request); this.pump(); });
      }
    }
    if (this.timer && ![...this.waiting.values()].some(queue => queue.length)) { clearInterval(this.timer); this.timer = undefined; }
    pumpBuildWaiters();
  }

  async run<T>(phase: DeploymentPhase, owner: DeploymentPhaseOwner, task: () => Promise<T>,
    options: Parameters<DeploymentPhaseBudget['acquire']>[2] = {}): Promise<T> {
    const release = await this.acquire(phase, owner, options);
    try { options.check?.(); const result = await task(); options.check?.(); return result; } finally { release(); }
  }
}

export const deploymentPhaseBudget = new DeploymentPhaseBudget();

const RECOVERY_INSPECT_BATCH_SIZE = 64;
const RECOVERY_INSPECT_MAX_BATCHES = 16;
const RECOVERY_INSPECT_BUDGET_MS = 15_000;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const MISSING_CONTAINER = /^(?:error(?::| response from daemon:)\s*)?no such (?:container|object):\s*([a-f0-9]{64})$/i;
const RECOVERY_INSPECT_FORMAT = '{"id":{{json .Id}},"status":{{json .State.Status}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"project":{{json (index .Config.Labels "cds.project.id")}},"branch":{{json (index .Config.Labels "cds.branch.id")}},"profile":{{json (index .Config.Labels "cds.profile.id")}}}';

interface RecoveryContainerReceipt {
  id: string;
  status: string;
  running: boolean;
  restarting: boolean;
  project: string;
  branch: string;
  profile: string;
}

type RecoveryContainers = Map<string, RecoveryContainerReceipt | 'missing'>;

async function inspectRecoveryContainers(shell: IShellExecutor, ids: readonly string[]): Promise<RecoveryContainers> {
  const deadline = performance.now() + RECOVERY_INSPECT_BUDGET_MS;
  const verified: RecoveryContainers = new Map();
  const inspect = async (batch: readonly string[]): Promise<boolean> => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return false;
    const expected = new Set(batch);
    try {
      const result = await shell.exec(`docker inspect --type container --format '${RECOVERY_INSPECT_FORMAT}' ${batch.join(' ')}`,
        { timeout: Math.min(5000, remaining), executionLane: 'observation' });
      if (performance.now() >= deadline) return false;
      const errors = result.stderr.split('\n').map(line => line.trim()).filter(Boolean);
      const missing = errors.map(line => MISSING_CONTAINER.exec(line)?.[1]);
      // Docker can return JSON for containers it found together with one exact error per missing ID.
      // Any other failure leaves the batch unconfirmed and the background reconciler can retry.
      if (result.exitCode !== 0 && (result.exitCode !== 1 || !missing.length || missing.some(id => !id || !expected.has(id)))) return false;
      if (result.exitCode === 0 && errors.length) return false;
      const receipts: RecoveryContainers = new Map();
      const conflicts = new Set<string>();
      for (const line of result.stdout.split('\n')) {
        try {
          const receipt = JSON.parse(line) as RecoveryContainerReceipt | null;
          if (!receipt || !expected.has(receipt.id)) continue;
          if (receipts.has(receipt.id)) conflicts.add(receipt.id);
          receipts.set(receipt.id, receipt);
        } catch { /* Missing or malformed receipts retain their reservation. */ }
      }
      if (result.exitCode === 1) for (const id of missing) {
        if (id && receipts.has(id)) conflicts.add(id);
        else if (id) receipts.set(id, 'missing');
      }
      for (const [id, receipt] of receipts) if (!conflicts.has(id)) verified.set(id, receipt);
      return true;
    } catch { return false; }
  };

  // 启动时最多占用两个普通观测槽。每轮等两批都结束，不提前放行，也不占用部署核对槽。
  // 两批使用互不相交的完整 ID。故障只影响未证实的预约，且不再派发后续批次。
  const limit = Math.min(ids.length, RECOVERY_INSPECT_BATCH_SIZE * RECOVERY_INSPECT_MAX_BATCHES);
  for (let offset = 0; offset < limit; offset += RECOVERY_INSPECT_BATCH_SIZE * 2) {
    const mid = Math.min(offset + RECOVERY_INSPECT_BATCH_SIZE, limit);
    const pair = [inspect(ids.slice(offset, mid))];
    if (mid < limit) pair.push(inspect(ids.slice(mid, Math.min(mid + RECOVERY_INSPECT_BATCH_SIZE, limit))));
    if (!(await Promise.all(pair)).every(Boolean)) break;
  }
  return verified;
}

function pendingMemoryReservations(branches: readonly BranchEntry[]) {
  const candidates: Array<{ branch: BranchEntry; profileId: string; runtime: ServiceRuntimeRef }> = [];
  for (const branch of branches) {
    for (const service of Object.values(branch.services)) for (const runtime of serviceRuntimeRefs(service)) {
      if (runtime.staticWeb || runtime.runtimeKind === 'static') continue;
      const serving = service.servingRuntime;
      if (serving?.containerId && /^[a-f0-9]{64}$/.test(serving.containerId)
        && serving.containerName === runtime.containerName && serving.containerId === runtime.containerId) continue;
      const incomplete = runtime.creationIssued && (runtime === service ? service.status !== 'running'
        : runtime === service.pendingRuntime || !runtime.containerId);
      if (!incomplete) continue;
      candidates.push({ branch, profileId: service.profileId, runtime });
    }
  }
  return candidates;
}

type RecoveryCandidate = ReturnType<typeof pendingMemoryReservations>[number];

function confirmedFinishedContainer({ branch, profileId, runtime }: RecoveryCandidate, receipts: RecoveryContainers) {
  const receipt = runtime.containerId && receipts.get(runtime.containerId);
  return receipt === 'missing' || Boolean(receipt && ['exited', 'dead'].includes(receipt.status)
    && receipt.running === false && receipt.restarting === false
    && receipt.project === (branch.projectId || '_unknown') && receipt.branch === branch.id && receipt.profile === profileId);
}

/** 同名有多份责任时不能用其中一份回执释放另一份。 */
function uniquePending(candidates: RecoveryCandidate[]) {
  const byName = new Map<string, RecoveryCandidate | undefined>();
  for (const candidate of candidates) {
    const key = candidate.runtime.containerName;
    byName.set(key, byName.has(key) ? undefined : candidate);
  }
  return byName;
}

export async function restoreDeploymentMemoryReservations(
  branches: readonly BranchEntry[], profiles: (branch: BranchEntry) => BuildProfile[],
  options: { shell?: IShellExecutor; budget?: DeploymentPhaseBudget; restoreStatic?: () => Promise<void>;
    /** 仅主控启动提供。先恢复全部未决责任，盘点慢时从当前本机分支复核归属。 */
    currentLocalBranches?: () => readonly BranchEntry[] } = {},
): Promise<{ confirmedFinished: number; retained: number; inspection?: Promise<number> }> {
  const budget = options.budget || deploymentPhaseBudget;
  const initial = pendingMemoryReservations(branches);
  const ids = [...new Set(initial.map(item => item.runtime.containerId).filter((id): id is string => !!id && CONTAINER_ID.test(id)))];
  const started = performance.now();
  const fresh = () => performance.now() - started < RECOVERY_INSPECT_BUDGET_MS;
  const currentLocalBranches = options.currentLocalBranches;
  let observed: RecoveryContainers | undefined;
  const read = options.shell && ids.length
    ? inspectRecoveryContainers(options.shell, ids).then(result => { observed = result; }, () => { observed = new Map(); })
    : undefined;
  // 静态恢复可能改变服务状态。它未完成或抛错时既不记账也不注册异步释放。
  await options.restoreStatic?.();
  if (!currentLocalBranches) await read;
  const receipts = observed && fresh() ? observed : new Map();
  const candidates = options.restoreStatic ? pendingMemoryReservations(branches) : initial;
  const hints = new Map<BranchEntry, Map<string, number>>();
  const deferred = currentLocalBranches && read && !observed ? uniquePending(candidates) : undefined;
  const holds: Array<(live: ReturnType<typeof uniquePending>, results: RecoveryContainers) => boolean> = [];
  let confirmedFinished = 0;
  for (const candidate of candidates) {
    const { branch, profileId, runtime } = candidate;
    if (confirmedFinishedContainer(candidate, receipts)) {
      confirmedFinished += 1;
      continue;
    }
    // New or replaced IDs have no matching receipt. Resolve their final memory
    // limits once per branch and retain them until reconciliation.
    let limits = hints.get(branch);
    if (!limits) {
      limits = new Map(profiles(branch).map(profile => [profile.id, profile.resources?.memoryMB || 512]));
      hints.set(branch, limits);
    }
    const memoryMB = limits.get(profileId) || 512;
    const { containerName: key, containerId } = runtime;
    const owner = { projectId: branch.projectId, branchId: branch.id, profileId };
    budget.reserveKnownMemory(key, memoryMB, owner, 64, true, containerId);
    if (deferred?.get(key) === candidate && containerId && CONTAINER_ID.test(containerId)) {
      // 捕获这一份预约。核验期间即使同项目同名、同 ID 的新预约也不能被清掉。
      const release = budget.captureMemoryRelease(key, owner);
      holds.push((live, results) => {
        const now = live.get(key);
        return now?.branch === branch && now.runtime === runtime && now.profileId === profileId
          && branch.id === owner.branchId && branch.projectId === owner.projectId && runtime.containerId === containerId
          && confirmedFinishedContainer(now, results) && fresh() && release();
      });
    }
  }
  const result = { confirmedFinished, retained: candidates.length - confirmedFinished };
  if (!read || !currentLocalBranches || !deferred) return result;
  const inspection = read.then(() => {
    if (!observed?.size || !fresh() || !holds.length) return 0;
    const live = uniquePending(pendingMemoryReservations(currentLocalBranches()));
    let released = 0;
    for (const settle of holds) if (settle(live, observed)) released++;
    return released;
  });
  return { ...result, inspection };
}
