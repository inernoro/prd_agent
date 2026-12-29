import { memoryClaims, summarizeHostMemory, type OwnershipHint } from './host-memory-inventory.js';
import { deploymentPreviewMemoryCapacity, deploymentHostMemoryBudgetMB, deploymentHostPidBudget, setDeploymentPhaseHostUsage } from './deployment-phase-budget.js';
import type { StateService } from './state.js';
import os from 'node:os';
import type { BranchEntry, InfraService } from '../types.js';
import { summarizeBuildActivity, type BuildActivitySummary } from './build-activity-tracker.js';
import { recordContainerSample } from './container-metrics-history.js';
import { serviceRuntimeRefs, servingRuntime } from './service-runtime.js';
import { isLocallyOwned } from './executor-ownership.js';
import type { LoadContext, ServiceLoad } from '../shared/ops-history.js';
import { maskSecrets } from './secret-masker.js';

/**
 * 项目级资源占用采样（2026-06-23）。
 *
 * 用户痛点：「如果一个项目占用 CPU 过多，我能通过一个东西知道——目前就是一个
 * 不怎么用的项目在作死地反复构建」。本采样器周期性跑一次 `docker stats`，把每个
 * 运行容器的 CPU/内存按**项目**汇总，再叠加 build-activity-tracker 的构建频次，
 * 让资源面板一眼揪出 CPU 大户 / 频繁构建大户，并一键暂停。
 *
 * 单实例多项目共享一台机器（见 cross-project-isolation 规则）——谁在作死直接
 * 影响所有人，所以这是运维必备的可观测性。
 */

export interface ProjectResourceUsage {
  projectId: string;
  /** 该项目所有运行容器 CPU% 之和（单核 100%，多核可超 100）。 */
  cpuPercent: number;
  /** 该项目所有运行容器内存占用之和（MB）。 */
  memUsedMB: number;
  /** 分支内存合计实际覆盖的容器数。 */
  measuredMemoryContainers?: number;
  /** 正在运行的容器数。 */
  runningContainers: number;
  /** 近 1 小时构建次数（抖动型 CPU 杀手的核心信号）。 */
  recentBuilds1h: number;
  /** 近 24 小时构建次数。 */
  recentBuilds24h: number;
  /** 最近一次构建的 ISO 时间戳。 */
  lastBuildAt: string | null;
}

export interface ResourceUsageSnapshot {
  sampledAt: number;
  intervalMs: number;
  /** Private freshness evidence used by the controller's self-monitor, never a project total. */
  lastIncompleteAt?: number;
  projects: ProjectResourceUsage[];
  totals: { cpuPercent: number; memUsedMB: number; runningContainers: number };
}

/**
 * 采样器自己只用 CPU% 与内存字节做项目汇总，但它拿到的是完整 stats——
 * 顺手把整帧喂给 container-metrics-history（2026-09-01）。
 * 以前这里把 net / limit 直接丢掉，导致「采了却没有历史」。
 */
interface ContainerStatLite {
  /** 容器短 ID：同名重建时会变，用来切断跨生命周期的速率差分。 */
  id?: string;
  cpuPercent: number;
  memUsedBytes: number;
  memLimitBytes?: number;
  netRxBytes?: number;
  netTxBytes?: number;
  blockReadBytes?: number;
  blockWriteBytes?: number;
  pids?: number;
  pidsKnown?: boolean;
}
interface StatsProvider {
  getServiceStats(names: string[]): Promise<Map<string, ContainerStatLite>>;
  getRunningContainerNames?(): Promise<Set<string>>;
  getRunningContainerNamesSnapshot?(): Promise<Set<string> | null>;
  getRunningOwnershipHints?(): Promise<Map<string, OwnershipHint> | null>;
}

const DEFAULT_INTERVAL_MS = Math.max(
  15_000,
  Number.parseInt(process.env.CDS_RESOURCE_SAMPLE_INTERVAL_MS || '', 10) || 30_000,
);

let latest: ResourceUsageSnapshot | null = null;
let inventoryUntil = 0;
let samplingIncomplete = false;
let inventory: ReturnType<typeof summarizeHostMemory> | null = null;

/** Owner-only. Reuse the next scheduled sample, never run Docker on an HTTP request. */
export function requestHostMemoryInventory(now = Date.now()) {
  const interval = latest?.intervalMs ?? DEFAULT_INTERVAL_MS;
  inventoryUntil = now + Math.max(90_000, interval * 2);
  if (!inventory || now < inventory.sampledAt || now - inventory.sampledAt > 2 * inventory.intervalMs) return null;
  return inventory;
}
// A single frame, not another metrics history. Names stay private for stop invalidation.
type ServiceSample = { branch: string; service: string; cpuPercent: number; memUsedMB: number };
type ServiceFrame = Map<string, Map<string, ServiceSample & { branchId:string }>>;
const HOTSPOTS_PER_METRIC = 5;
let serviceFrame: ServiceFrame = new Map();
type InfraRef = { projectId: string; label: string; system: boolean };
type InfraMemory = InfraRef & { memMiB: number; cpuPercent: number };
let infraFrame = new Map<string, InfraMemory>();
let infraHostMiB: number | null = null;
let missingInfra = new Map<string, InfraRef>();
let observedRunningNames: ReadonlySet<string> | null = null;
// 分支额度只信任已知分支身份；完整宿主盘点仍供真实内存与驻留查询使用。
let observedBranchRunningNames = new Set<string>();

// Only one verified sample, never an operation log. The top five in the
// hotspots panel are insufficient for a complete branch estimate.
type SleepFrame = Map<string, { projectId: string; branchId: string; service: string; id: string; mib: number }>;
let sleepFrame: SleepFrame = new Map();

export function observedBranchMiB(branch: BranchEntry, now: number): number | null {
  if (!latest || now < latest.sampledAt || now - latest.sampledAt >= 2 * latest.intervalMs
    || !observedRunningNames || !isLocallyOwned(branch.executorId) || branch.remoteDeployment || branch.mirror) return null;
  const seen = new Set<string>();
  let mib = 0;
  for (const [service, svc] of Object.entries(branch.services || {})) {
    if (svc.staticWeb || svc.runtimeKind === 'static') continue;
    const running = servingRuntime(svc);
    if (!running || svc.pendingRuntime || svc.status !== 'running' || svc.profileId !== service
      || serviceRuntimeRefs(svc).length !== 1 || seen.has(running.containerName)) return null;
    const id = running.containerId ?? svc.containerId;
    const sample = sleepFrame.get(running.containerName);
    if (!id || !sample || !observedRunningNames.has(running.containerName)
      || sample.projectId !== branch.projectId || sample.branchId !== branch.id || sample.service !== service
      || !(sample.id === id || sample.id.length === 12 && id.startsWith(sample.id))) return null;
    seen.add(running.containerName);
    mib += sample.mib;
  }
  // Replicas are not part of the primary service sampler.
  if (Object.values(branch.replicaSets || {}).some(set => set.members.some(m => m.containerName && observedRunningNames?.has(m.containerName)))) return null;
  return mib > 0 && Number.isFinite(mib) ? mib : null;
}

export function getObservedRunningContainerNames(): ReadonlySet<string> | null { return observedRunningNames; }

/** 只由真实停止确认调用；未知或失败停止必须保留盘点。 */
export function forgetConfirmedStoppedContainers(names: readonly string[]): void {
  if (names.length) inventory = null;
  for (const name of names) {
    observedBranchRunningNames.delete(name);
    sleepFrame.delete(name);
    infraFrame.delete(name);
    missingInfra.delete(name);
    for (const project of serviceFrame.values()) if (project.delete(name)) break;
  }
  if (observedRunningNames) observedRunningNames = new Set([...observedRunningNames].filter(name => !names.includes(name)));
}

/** 被动容量读取复用最后一次真实盘点；读取失败不能把既知活容器释放为零。 */
export function countReservedContainers(branches: ReadonlyArray<BranchEntry>): number {
  const names = new Set<string>(observedBranchRunningNames);
  for (const branch of branches) {
    for (const [id, svc] of Object.entries(branch.services || {})) {
      if (!svc.staticWeb && svc.runtimeKind !== 'static' && (['running', 'building', 'starting', 'restarting'].includes(svc.status)
        || (svc.containerName && observedRunningNames?.has(svc.containerName)))) {
        names.add(svc.containerName || `${branch.id}::${id}`);
      }
      for (const runtime of serviceRuntimeRefs(svc).filter(runtime => runtime !== svc)) {
        if (runtime.staticWeb || runtime.runtimeKind === 'static') continue;
        if (!['idle', 'stopped', 'stopping'].includes(svc.status) || observedRunningNames?.has(runtime.containerName)) names.add(runtime.containerName);
      }
    }
  }
  return names.size;
}

/** 路由 / 项目摘要读取最近一次采样快照（首个 tick 前为 null）。 */
export function getLatestResourceUsage(): ResourceUsageSnapshot | null {
  return latest;
}

/** 测试隔离用。 */
export function __setLatestResourceUsageForTests(snapshot: ResourceUsageSnapshot | null): void {
  latest = snapshot;
  inventoryUntil = 0;
  samplingIncomplete = false;
  inventory = null;
  serviceFrame.clear();
  sleepFrame.clear();
  infraFrame.clear();
  missingInfra.clear();
  infraHostMiB = null;
  if (!snapshot) { observedRunningNames = null; observedBranchRunningNames = new Set(); }
}

/** Only owner-scoped callers should expose these labels. Missing evidence is not a zero measurement. */
export function getServiceHotspots(projectId: string): {
  sampledAt: number; intervalMs: number; services: ServiceSample[];
} | null {
  if (!latest || !projectId) return null;
  const { sampledAt, intervalMs } = latest;
  const age = Date.now() - sampledAt;
  if (age < 0 || age >= 2 * intervalMs) return null;
  const project = serviceFrame.get(projectId);
  if (!project?.size) return null;
  const services = [...project.values()].sort(byCpu).map(({ branch, service, cpuPercent, memUsedMB }) =>
    ({ branch, service, cpuPercent: round1(cpuPercent), memUsedMB: Math.round(memUsedMB) }));
  return { sampledAt, intervalMs, services };
}

// Keep infrastructure out of branch quotas, service totals and project history.
// A registry row alone is not proof of a running container or exclusive ownership.
function infrastructureRefs(services: InfraService[], inventory: ReadonlySet<string> | null | undefined) {
  const refs = new Map<string, InfraRef>();
  if (!inventory) return refs;
  const seen = new Set<string>();
  // exec_cds.sh init owns this fixed name without an infrastructure registry entry.
  // Never use an arbitrary environment value as a container name or a user label.
  const primary = 'cds-state-mongo';
  const initialized = process.env.CDS_MONGO_CONTAINER === primary;
  for (const s of services) {
    const name = s.containerName;
    if (!inventory.has(name) || observedBranchRunningNames.has(name)) continue;
    if (seen.has(name)) { refs.delete(name); continue; }
    seen.add(name);
    if (s.status !== 'running') continue;
    if (s.scope === 'system' && s.projectId === '__system__' && s.id === primary
        && name === (initialized ? primary : 'cds-infra-cds-state-mongo')) {
      refs.set(name, { projectId: s.projectId, label: 'CDS 状态库', system: true });
    } else if (s.scope === 'project' && s.projectId && s.projectId !== '__system__' && s.id !== 'cds-state-mongo'
        && /^cds-infra-[a-zA-Z0-9_.-]{1,118}$/.test(name)
        && name !== 'cds-infra-cds-state-mongo' && safeSampleLabel(s.id) && name.endsWith('-' + s.id)) {
      refs.set(name, { projectId: s.projectId, label: s.id, system: false });
    }
  }
  if (initialized && inventory.has(primary) && !seen.has(primary) && !observedBranchRunningNames.has(primary)) {
    refs.set(primary, { projectId: '__system__', label: 'CDS 状态库', system: true });
  }
  return refs;
}

/** Project resource identifiers and the one fixed system database only. No raw container names. */
export function getInfrastructureMemory(projectId: string) {
  if (!latest || !projectId || projectId === '__system__') return null;
  const age = Date.now() - latest.sampledAt;
  if (age < 0 || age >= 2 * latest.intervalMs) return null;
  const rows = [...infraFrame.values()].filter(row => row.projectId === projectId || row.system)
    .sort((a,b) => b.memMiB - a.memMiB)
    .map(({ label, system, memMiB, cpuPercent }) => ({ label, system, memMiB, cpuPercent }));
  const degraded = [...missingInfra.values()].some(row => row.projectId === projectId || row.system);
  return rows.length || degraded ? { sampledAt: latest.sampledAt, hostMiB: infraHostMiB, rows, degraded } : null;
}

const byCpu = (a: ServiceSample, b: ServiceSample) => b.cpuPercent - a.cpuPercent || b.memUsedMB - a.memUsedMB;
const byMemory = (a: ServiceSample, b: ServiceSample) => b.memUsedMB - a.memUsedMB || b.cpuPercent - a.cpuPercent;

// Reuse the existing verified frame. Never archive Docker names or branch labels.
export function collectServiceLoad(now: number): LoadContext['containers'] {
  if (!latest || now < latest.sampledAt || now-latest.sampledAt >= Math.min(60_000, 2*latest.intervalMs)) return;
  let cpu: ServiceLoad | undefined, memory: ServiceLoad | undefined;
  const id = /^[a-zA-Z0-9_-]{1,128}$/;
  for (const [project, group] of serviceFrame) {
    if (!id.test(project)) continue;
    for (const {branchId,service,cpuPercent,memUsedMB} of group.values()) {
      if (!branchId || !id.test(branchId)) continue;
      const row={project,branchId,service,cpuPercent,memUsedMB};
      if (!cpu || cpuPercent > cpu.cpuPercent) cpu=row;
      if (!memory || memUsedMB > memory.memUsedMB) memory=row;
    }
  }
  if (!cpu || !memory) return;
  const clean=(s:ServiceLoad)=>({...s,cpuPercent:round1(s.cpuPercent),memUsedMB:Math.round(s.memUsedMB)});
  return {at:latest.sampledAt,cpu:clean(cpu),memory:clean(memory)};
}

function safeSampleLabel(label: string): boolean {
  return typeof label === 'string' && /^[\p{L}\p{N}_.+/-]{1,160}$/u.test(label) && maskSecrets(label) === label;
}

/** Reuse the sampler's exact frame. A Docker name is not an ownership proof:
 * reject ambiguous owners and a prior lifecycle with the same name. */
function collectServiceFrame(branches: BranchEntry[], stats: Map<string, ContainerStatLite>,
  running: ReadonlySet<string>, sleeping: SleepFrame, inventory?: ReadonlySet<string> | null): ServiceFrame {
  const frame: ServiceFrame = new Map();
  if (!stats.size) return frame;
  const candidates = new Map<string, { projectId: string; sample: ServiceSample & { branchId:string } } | null>();
  for (const branch of branches) {
    if (!isLocallyOwned(branch.executorId) || branch.remoteDeployment || branch.mirror) continue;
    for (const [id, svc] of Object.entries(branch.services || {})) {
      const active = servingRuntime(svc);
      for (const runtime of serviceRuntimeRefs(svc)) {
        const name = runtime.containerName;
        const stat = stats.get(name);
        if (!stat || !running.has(name) || (inventory && !inventory.has(name))) continue;
        if (candidates.has(name)) { candidates.set(name, null); continue; }
        candidates.set(name, null);
        if (runtime.staticWeb || runtime.runtimeKind === 'static' || !branch.projectId || svc.profileId !== id
          || !safeSampleLabel(branch.branch) || !safeSampleLabel(id)
          || !Number.isFinite(stat.cpuPercent) || stat.cpuPercent < 0
          || !Number.isFinite(stat.memUsedBytes) || stat.memUsedBytes < 0) continue;
        const serving = active?.containerName === name;
        const expected = serving ? active.containerId ?? runtime.containerId : runtime.containerId;
        if (expected && stat.id !== expected && !(stat.id && /^[a-f0-9]{12}$/.test(stat.id) && expected.startsWith(stat.id))) continue;
        // During replacement the service object itself can already describe the
        // candidate while servingRuntime still pins traffic to the old container.
        const role = serving ? '' : svc.pendingRuntime?.containerName === name ? ' · 候选'
          : runtime !== svc ? ' · 保留'
          : active || ['building', 'starting', 'restarting'].includes(svc.status) ? ' · 候选'
          : svc.status === 'running' ? '' : ' · 驻留';
        candidates.set(name, { projectId: branch.projectId, sample: { branchId: branch.id, branch: branch.branch, service: id + role,
          cpuPercent: stat.cpuPercent, memUsedMB: stat.memUsedBytes / 1048576 } });
      }
    }
  }
  // Rank before rounding. Keep only the union of both top fives per project,
  // so CPU-heavy services cannot crowd out a memory hotspot (or another project).
  const groups = new Map<string, [string, ServiceSample & { branchId:string }][]>();
  for (const [name, owner] of candidates) {
    if (!owner) continue;
    const stat = stats.get(name);
    // Track exact identities before the top-five cut, only for the latest
    // confirmed inventory. Unknown identities remain unmeasured.
    if (inventory?.has(name) && stat?.id && /^[0-9a-f]{12}(?:[0-9a-f]{52})?$/.test(stat.id)
      && owner.sample.memUsedMB > 0) {
      sleeping.set(name, { projectId: owner.projectId, branchId: owner.sample.branchId,
        service: owner.sample.service, id: stat.id, mib: owner.sample.memUsedMB });
    }
    const rows = groups.get(owner.projectId) ?? [];
    rows.push([name, owner.sample]);
    groups.set(owner.projectId, rows);
  }
  for (const [projectId, rows] of groups) {
    const cpu = rows.sort((a, b) => byCpu(a[1], b[1])).slice(0, HOTSPOTS_PER_METRIC);
    const memory = rows.sort((a, b) => byMemory(a[1], b[1])).slice(0, HOTSPOTS_PER_METRIC);
    frame.set(projectId, new Map([...cpu, ...memory]));
  }
  return frame;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * 纯函数：把分支列表 + docker stats 结果 + 构建频次聚合成项目级快照。
 * 抽出来便于单测（不依赖 docker / 定时器）。
 */
export function computeResourceSnapshot(
  branches: BranchEntry[],
  statsByContainer: Map<string, ContainerStatLite>,
  buildSummary: Map<string, BuildActivitySummary>,
  nowMs: number,
  intervalMs: number,
  actualRunningNames?: ReadonlySet<string>,
): ResourceUsageSnapshot {
  const byProject = new Map<string, ProjectResourceUsage>();
  const ensure = (projectId: string): ProjectResourceUsage => {
    let entry = byProject.get(projectId);
    if (!entry) {
      entry = {
        projectId,
        cpuPercent: 0,
        memUsedMB: 0,
        runningContainers: 0,
        recentBuilds1h: 0,
        recentBuilds24h: 0,
        lastBuildAt: null,
      };
      byProject.set(projectId, entry);
    }
    return entry;
  };

  for (const branch of branches) {
    const projectId = branch.projectId || 'default';
    for (const svc of Object.values(branch.services || {})) {
      for (const runtime of serviceRuntimeRefs(svc)) {
        if (runtime.staticWeb || runtime.runtimeKind === 'static') continue;
        if (actualRunningNames ? !actualRunningNames.has(runtime.containerName) : runtime !== svc || svc.status !== 'running') continue;
        const stat = runtime.containerName ? statsByContainer.get(runtime.containerName) : undefined;
        const entry = ensure(projectId);
        entry.runningContainers++;
        if (stat) {
          entry.cpuPercent += stat.cpuPercent;
          if (Number.isFinite(stat.memUsedBytes) && stat.memUsedBytes > 0) {
            entry.memUsedMB += stat.memUsedBytes / (1024 * 1024);
            entry.measuredMemoryContainers = (entry.measuredMemoryContainers ?? 0) + 1;
          }
        }
      }
    }
  }

  // 合并构建频次（含当前没有运行容器、但在反复构建的项目）。
  for (const [projectId, summary] of buildSummary.entries()) {
    const entry = ensure(projectId);
    entry.recentBuilds1h = summary.recentBuilds1h;
    entry.recentBuilds24h = summary.recentBuilds24h;
    entry.lastBuildAt = summary.lastBuildAt ? new Date(summary.lastBuildAt).toISOString() : null;
  }

  const projects = [...byProject.values()].map((p) => ({
    ...p,
    cpuPercent: round1(p.cpuPercent),
    memUsedMB: Math.round(p.memUsedMB),
  }));

  const totals = projects.reduce(
    (acc, p) => {
      acc.cpuPercent += p.cpuPercent;
      acc.memUsedMB += p.memUsedMB;
      acc.runningContainers += p.runningContainers;
      return acc;
    },
    { cpuPercent: 0, memUsedMB: 0, runningContainers: 0 },
  );
  totals.cpuPercent = round1(totals.cpuPercent);

  return { sampledAt: nowMs, intervalMs, projects, totals };
}

export class ResourceUsageSampler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly stateService: StateService,
    private readonly containerService: StatsProvider,
    private readonly intervalMs: number = DEFAULT_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    // 立刻跑一次，避免首屏 null；之后周期采样。
    void this.sampleOnce();
    this.timer = setInterval(() => void this.sampleOnce(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sampleOnce(): Promise<ResourceUsageSnapshot | null> {
    if (this.running) return latest;
    this.running = true;
    try {
      const branches = this.stateService.getAllBranches();
      // Replace the ordinary names-only scan during an owner request. If the
      // daemon lacks the formatted view, preserve the original budget observation.
      const ownershipRequested = Date.now() < inventoryUntil && !!this.containerService.getRunningOwnershipHints;
      const ownership = ownershipRequested
        ? await this.containerService.getRunningOwnershipHints?.().catch(() => null) : null;
      const actualRunningNames = ownership ? new Set(ownership.keys()) : this.containerService.getRunningContainerNamesSnapshot
        ? await this.containerService.getRunningContainerNamesSnapshot() : await this.containerService.getRunningContainerNames?.();
      if (actualRunningNames === null) throw new Error('实际容器盘点未确认，保留已有资源占用');
      if (actualRunningNames) {
        observedRunningNames = actualRunningNames;
        const knownBranchNames = new Set(observedBranchRunningNames);
        for (const branch of branches) {
          for (const service of Object.values(branch.services || {})) {
            for (const runtime of serviceRuntimeRefs(service)) knownBranchNames.add(runtime.containerName);
          }
          for (const set of Object.values(branch.replicaSets || {})) {
            for (const member of set.members) if (member.containerName) knownBranchNames.add(member.containerName);
          }
        }
        observedBranchRunningNames = new Set([...knownBranchNames].filter(name => actualRunningNames.has(name)));
      }
      const runningNames = new Set<string>();
      for (const branch of branches) {
        for (const svc of Object.values(branch.services || {})) {
          for (const runtime of serviceRuntimeRefs(svc)) {
            if (runtime.containerName && (actualRunningNames ? actualRunningNames.has(runtime.containerName) : runtime === svc && svc.status === 'running')) runningNames.add(runtime.containerName);
          }
        }
      }
      const registered = this.stateService.getInfraServices?.() ?? [];
      const refs = infrastructureRefs(registered, actualRunningNames);
      const audit = actualRunningNames && Date.now() < inventoryUntil
        ? memoryClaims(branches, registered, actualRunningNames) : null;
      const daemonBudget = deploymentHostMemoryBudgetMB();
      const sampleNames = (daemonBudget !== null || deploymentHostPidBudget() !== null) && actualRunningNames
        ? actualRunningNames : new Set([...runningNames, ...refs.keys()]);
      // Never expand the background history. The owner sees aggregates only, even for unregistered names.
      const inventoryOnly = new Set<string>();
      if (audit && actualRunningNames && sampleNames !== actualRunningNames) {
        for (const name of actualRunningNames) {
          if (!sampleNames.has(name) && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
            inventoryOnly.add(name);
            sampleNames.add(name);
            if (inventoryOnly.size >= 64) break;
          }
        }
      }
      // A disappearing infra target can make Docker discard the entire response.
      // Recover the original branch-only sample once. Never submit a partial daemon budget.
      const mixed = sampleNames !== actualRunningNames && refs.size > 0 && runningNames.size > 0;
      const baseline = inventoryOnly.size ? [...sampleNames].filter(name => !inventoryOnly.has(name)) : [];
      let fallback = false;
      let baselineFallback = false;
      let statsByContainer = new Map<string, ContainerStatLite>();
      if (sampleNames.size) {
        try { statsByContainer = await this.containerService.getServiceStats([...sampleNames]); }
        catch (error) { if (!mixed && !baseline.length) throw error; }
        if (baseline.length && !statsByContainer.size) {
          baselineFallback = true;
          // A vanishing external container must not blank the registered infrastructure sample.
          try { statsByContainer = await this.containerService.getServiceStats(baseline); }
          catch (error) { if (!mixed) throw error; }
        }
        if (mixed && !statsByContainer.size) {
          fallback = true;
          statsByContainer = await this.containerService.getServiceStats([...runningNames]);
        }
      }
      const capacity = audit && daemonBudget === null ? await deploymentPreviewMemoryCapacity() : null;
      const nowMs = Date.now();
      if (actualRunningNames && sampleNames === actualRunningNames && sampleNames.size === statsByContainer.size) {
        const all = [...statsByContainer.values()];
        if (all.every(stat => Number.isFinite(stat.memUsedBytes) && stat.memUsedBytes >= 0)) {
          const pids = all.every(stat => stat.pidsKnown !== false && Number.isInteger(stat.pids) && stat.pids! >= 0)
            ? all.reduce((sum, stat) => sum + stat.pids!, 0) : undefined;
          setDeploymentPhaseHostUsage(all.reduce((sum, stat) => sum + stat.memUsedBytes / 1048576, 0), nowMs, this.intervalMs * 2, pids);
        }
      }
      // 同一帧同时供两处用：项目汇总（下面）与按容器的历史序列。
      // 这是全宿主唯一的常驻采集点，抽屉不开也在攒，所以「关掉抽屉丢历史」不再成立。
      for (const [containerName, stat] of statsByContainer) {
        if (inventoryOnly.has(containerName)) continue;
        recordContainerSample(containerName, {
          containerId: stat.id,
          cpuPercent: stat.cpuPercent,
          memUsedBytes: stat.memUsedBytes,
          memLimitBytes: stat.memLimitBytes ?? 0,
          netRxBytes: stat.netRxBytes ?? 0,
          netTxBytes: stat.netTxBytes ?? 0,
          blockReadBytes: stat.blockReadBytes ?? 0,
          blockWriteBytes: stat.blockWriteBytes ?? 0,
        }, nowMs);
      }
      const snapshot = computeResourceSnapshot(
        branches,
        statsByContainer,
        summarizeBuildActivity(nowMs),
        nowMs,
        this.intervalMs,
        actualRunningNames,
      );
      // A stop can be confirmed while docker stats is in flight. Consult the
      // post-await inventory, not the stale names passed to the provider.
      const sleeping: SleepFrame = new Map();
      const nextFrame = collectServiceFrame(branches, statsByContainer, runningNames, sleeping, actualRunningNames && observedRunningNames);
      // A stop, project move or registry edit may have landed during docker stats.
      const current = infrastructureRefs(this.stateService.getInfraServices?.() ?? [], actualRunningNames && observedRunningNames);
      const infra = new Map<string, InfraMemory>();
      const missing = new Map<string, InfraRef>();
      for (const [name, ref] of refs) {
        const fresh = current.get(name);
        const stat = statsByContainer.get(name);
        if (!fresh || ref.projectId !== fresh.projectId || ref.label !== fresh.label || ref.system !== fresh.system) continue;
        if (!stat || !Number.isFinite(stat.memUsedBytes) || stat.memUsedBytes <= 0
            || !Number.isFinite(stat.cpuPercent) || stat.cpuPercent < 0) {
          missing.set(name, ref);
          continue;
        }
        infra.set(name, { ...ref, memMiB: round1(stat.memUsedBytes / 1048576), cpuPercent: round1(stat.cpuPercent) });
      }
      const local = actualRunningNames && observedRunningNames;
      inventory = audit && local && nowMs < inventoryUntil
        ? summarizeHostMemory(local, audit,
          memoryClaims(this.stateService.getAllBranches(), this.stateService.getInfraServices?.() ?? [], local),
          statsByContainer, nowMs, this.intervalMs, capacity?.scope === 'host' ? capacity.usedMB : null, ownership ?? undefined)
        : null;
      // An expanded sample can fail or return a subset while all project stats still look healthy.
      const unsampled = inventory ? inventory.running - inventory.measured : 0;
      // A names-only fallback preserves the budget but cannot prove label coverage.
      // Keep it visible to the permanent resource-sample check even after the panel closes.
      const ownershipFallback = ownershipRequested && !ownership;
      const incomplete = ownershipFallback || baselineFallback || fallback || missing.size > 0 || unsampled > 0;
      if (incomplete) {
        snapshot.lastIncompleteAt = nowMs;
        if (!samplingIncomplete || (missing.size && !missingInfra.size)) console.warn('[resource-usage] ' + JSON.stringify({
          code: 'infrastructure_sample_incomplete', branchFallback: fallback, baselineFallback, ownershipFallback, unsampled,
          missing: missing.size, at: nowMs,
        }));
      } else if (latest?.lastIncompleteAt !== undefined) {
        snapshot.lastIncompleteAt = latest.lastIncompleteAt;
      }
      samplingIncomplete = incomplete;
      missingInfra = missing;
      infraFrame = infra;
      infraHostMiB = daemonBudget === null ? os.totalmem() / 1048576 : null;
      serviceFrame = nextFrame;
      sleepFrame = sleeping;
      latest = snapshot;
      return snapshot;
    } catch (err) {
      // 采样失败保留上一次快照，避免面板闪空；docker 不可用时静默降级。
      // eslint-disable-next-line no-console
      console.warn(`[resource-usage] sample failed: ${(err as Error).message}`);
      return latest;
    } finally {
      this.running = false;
    }
  }
}
