/*
 * CDS 自检端点 —— CDS 用同一套协议监控自己。
 *
 * 用户 2026-09-16：「先加上自己的吧，以代码初始化的方式来驱动，方便 CDS 迁移部署在
 * 其他服务器上。比如自己的部署、构建、页面打开时间什么的，找几个用户最在意的分类。」
 *
 * 做法与 MAP / llmgw 完全一样：CDS 暴露一个 health+json 端点，每条 check 自带
 * `cds:monitor` 声明，启动时把这个端点插进一个内置项目——于是 CDS 搬到哪台机器，
 * 这一整套监控都跟着起来，不用任何人手配。这也是「监控自发现协议」第一次被协议的
 * 作者自己吃：判据写在被监控方自己身上，CDS 只是恰好也是被监控方。
 *
 * 分类按「用户最在意什么」而不是按内部模块：
 *
 *   部署    卡住的部署（在途太久）、失败率
 *   构建    排队积压、最久等待
 *   页面    首屏最重那个接口的 P95、5xx 比例
 *   探测器  上一轮距今（它停了下面全是旧闻）
 *   接入    GitHub webhook 签名失败 / 派发错误——迁移后最常坏的就是这两条
 *   宿主    磁盘、Docker
 *   通知    还有没有一条通道通着——迁移后通道一条都不在
 *   自身    前端产物有没有落后于代码（2026-09-15 当天踩过）
 *
 * 三条纪律：
 *   - **量不到就说量不到**，不补 0。读不到磁盘就 fail 并写明原因，不许写成「0%」——
 *     那会被读成一块全空的盘。
 *   - **零流量不算绿**。P95 与 5xx 比例是被动观测，样本量来自同一份文档里的请求数；
 *     半夜没人访问时它们显示「没人用过」，不显示「一切正常」。
 *   - **阈值是常量，写在最上面**，一处改全局动；不散在各条 check 里。
 */
import type { selfStatusCache } from './self-status-cache.js';
import type { HealingService } from './healing.js';
import type { UptimeMonitorConfig } from './uptime-monitor.js';
import { SELF_CHECK_PATH } from './self-check-path.js';
import { DEFAULT_DISK_TIERS, diskUsedPercent, type DiskUsageProbe } from './disk-guard.js';
import type { SchedulerService, PreviewActivityStatus } from './scheduler.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import type { HttpLogSink } from './http-log-store.js';
import type { DeploymentRun } from '../types.js';
import { ARTIFACT_STALL_ALARM_MS, ARTIFACT_STALL_COMPONENT_ID, ARTIFACT_STALL_FAILURE, ARTIFACT_STALL_STOP_MS, artifactVerificationStalledSince } from './artifact-verification-stall.js';

export { SELF_CHECK_PATH };

/** 自检端点每条监控的探测间隔。5 分钟：够密到脉搏墙连成线，又不至于把日志刷满。 */
export const SELF_MONITOR_INTERVAL_SECONDS = 300;
// Hold a short-lived fallback across two discovery cycles, even after the next good frame.
const RESOURCE_SAMPLE_WINDOW_MS = SELF_MONITOR_INTERVAL_SECONDS * 2 * 1000;
const HEALING_MONITOR_SECONDS = 60;
const RESOURCE_SAMPLE_STARTUP_MS = 90_000;

/** 一次部署在途多久算「卡住」。CDS 自己的硬超时是 45 分钟，超过它还没终态就是卡了。 */
export const DEPLOY_STUCK_AFTER_MS = 45 * 60 * 1000;
/**
 * 在途部署的心跳停了多久算「死了」。2026-09-16 线上实测：CDS 重启把七个 building 的部署
 * 打断，它们的心跳全停在重启那一刻，状态却一直是 building——按年龄要等 45 分钟才报，
 * 按心跳 10 分钟就该报。
 */
export const DEPLOY_HEARTBEAT_STALE_MS = 10 * 60 * 1000;
/** 24 小时内失败率超过这个百分比，说明坏的不是某个提交，是 CDS 自己。 */
export const DEPLOY_FAILURE_RATE_MAX_PERCENT = 50;
/** 构建队列积压上限。2026-07-16 事故：queued=54，agent 排队 50 分钟以上。 */
export const BUILD_QUEUE_MAX = 5;
/** 构建最久等待上限（分钟）。 */
export const BUILD_WAIT_MAX_MINUTES = 15;
/** 首屏最重的接口（分支列表）的 P95 上限（毫秒）。 */
export const API_P95_MAX_MS = 1500;
/** 30 分钟内 5xx 占比上限（百分比）。 */
export const API_ERROR_RATE_MAX_PERCENT = 5;
/** 探测器上一轮距今上限（秒）。轮次 60 秒，3 轮没完成就是停摆。 */
export const PROBER_STALE_AFTER_SECONDS = 180;
/** 磁盘占用上限（百分比）。与 disk-guard 的 freeze 档一致：到这里部署会被冻结。 */
export const DISK_USED_MAX_PERCENT = DEFAULT_DISK_TIERS.freeze;
/** Docker daemon 响应上限（毫秒）。 */
export const DOCKER_PING_MAX_MS = 3000;
/** 读不到 Docker 时写进 observedValue 的哨兵值——它必须落在阈值之外，而不是缺省成 0。 */
export const DOCKER_UNREACHABLE_MS = 99_999;
/** 探测器停摆时写进 observedValue 的哨兵值，同上。 */
export const PROBER_STALLED_SECONDS = 9_999;
/**
 * 进程刚起来的宽限期：自身状态缓存还没算完之前，不把「还不知道」当成「前端产物落后」。
 * 没有这个宽限，每次自更新重启都会先响一次铃再自己恢复——铃响多了就没人听了。
 * 过了宽限还不知道，仍保留未知，由统一采集通道报告读数缺失。
 */
export const SELF_STATUS_GRACE_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_HOUR_MS = 30 * 60 * 1000;
const PREVIEW_ACTIVITY_WINDOW_MS = 6 * 60 * 60 * 1000;

/** 部署的非终态：还在往前走的那几档。 */
const DEPLOY_IN_FLIGHT = new Set(['pending', 'queued', 'preparing', 'building', 'starting', 'verifying']);

export interface SelfCheckRuntimeStatus {
  ready: boolean;
  bundleStale: boolean;
  headSha: string;
  currentBranch: string;
  updateStartedAt?: string;
}

/** 监控自己刷新本机只读快照，不能依赖有人打开页面触发缓存。 */
export async function readSelfCheckRuntimeStatus(
  cache: Pick<typeof selfStatusCache, 'readSnapshotWithFallback'>,
): Promise<SelfCheckRuntimeStatus> {
  const snap = await cache.readSnapshotWithFallback({ maxAgeMs: 60_000 });
  const active = snap.activeSelfUpdate as { startedAt?: string } | null;
  return {
    ready: snap.lastRefreshAt !== null && !snap.degraded?.degraded,
    bundleStale: snap.bundleStale,
    headSha: snap.headSha,
    currentBranch: snap.currentBranch,
    updateStartedAt: active?.startedAt,
  };
}

export interface SelfCheckDeps {
  now: () => number;
  deploymentRuns: () => ReadonlyArray<{ status: string; startedAt: string; finishedAt?: string; heartbeatAt?: string; updatedAt?: string }
    & Partial<Pick<DeploymentRun, 'phase' | 'events' | 'failure'>>>;
  unresolvedWebhookDispatches: () => number;
  changeJournal?: () => Promise<boolean>;
  webhookDeliveries: (limit: number) => ReadonlyArray<{ receivedAt: string; signatureValid: boolean; dispatchAction: string }>;
  buildGate: () => { active: number; queued: number; max: number; waiters: ReadonlyArray<{ enqueuedAt: string }> };
  /**
   * 探测器活性。拿不到传 null——那是「不知道」，不是「健康」。
   * `stale` 是探测器自己的停摆判定（从未完成过一轮时它以进程启动时刻为基准），
   * 这里直接复用，不另写一份「多久算停」。
   */
  cycleHealth: () => { sinceLastCycleMs: number | null; stale: boolean; running: boolean; watchdogResets: number } | null;
  /** 进程启动时刻（毫秒）。拿不到传 null。 */
  processStartedAt: () => number | null;
  /** Present on controllers running the background sampler only. Never probe Docker from here. */
  resourceSample?: () => { sampledAt: number; intervalMs: number; lastIncompleteAt?: number } | null;
  /** Only the real collector registers this synchronous, storage-independent snapshot. */
  healingHealth?: { read: HealingService['health']; config: Pick<UptimeMonitorConfig, 'intervalMs' | 'failureThreshold'> };
  diskUsage: () => { totalBytes: number; freeBytes: number } | null;
  deploymentDiskUsage?: DiskUsageProbe;
  dockerPing: () => Promise<{ ok: boolean; ms: number; detail?: string }>;
  /** 最近一段时间主进程的请求统计。没有日志存储时返回 null。 */
  httpStats: (sinceMs: number) => Promise<{ requests: number; serverErrors: number; branchesP95Ms: number | null; branchesRequests: number; widgetStreamFailures?: number } | null>;
  /** 真的会响的通知通道数（与面板同一份判定）。 */
  liveAlarmChannels: () => number;
  /** `ready=false` 表示自身状态缓存还没算过一次——刚起来的进程会有几十秒这样。 */
  selfStatus: () => SelfCheckRuntimeStatus | null | Promise<SelfCheckRuntimeStatus | null>;
  storeBackend: () => string;
  opsHistory?: (sinceMs: number) => Promise<boolean>;
  memoryReport?: () => Promise<boolean>;
  previewActivity?: (sinceMs: number) => Promise<{ current: PreviewActivityStatus | undefined;
    schedulerEnabled: boolean; recentUnknownCount: number | null }>;
}

/** 初始化未成功时真实日志类会返回空数组；必须保留未知，不能把不可读解释为零故障。 */
export async function readHttpSelfCheckStats(store: HttpLogSink | null, initialized: boolean, sinceMs: number,
  nowMs = Date.now()): Promise<Awaited<ReturnType<SelfCheckDeps['httpStats']>>> {
  if (!initialized || !store) return null;
  const read = store.findRecentForSelfCheck?.bind(store) ?? store.findRecent?.bind(store);
  if (!read) return null;
  // 上限 5000 条：30 分钟里超过这个量的实例，统计会截到最近 5000 条，
  // 比例仍然成立，只是样本量少报——宁可少报也不拉整个集合。
  const since = new Date(sinceMs);
  const summary = await store.masterSelfCheckSummary?.(since, 5000);
  const rows = summary ? [] : await read({ layer: 'master', since, limit: 5000, sort: 'recent' });
  // 恢复流可能给浏览器200，但原上游失败必须被常设监控读到；有限查询不扫描整个集合。
  const streamErrors = await read({ layer: 'forwarder', minStatus: 500,
    pathContains: '/_cds/api/', since: new Date(nowMs - 6 * 60 * 60_000), limit: 5000, sort: 'recent' });
  const branches = (summary?.durations ?? rows
    .filter((r) => r.method === 'GET' && (r.path === '/api/branches' || r.path.startsWith('/api/branches?')))
    .map((r) => r.durationMs))
    .filter((ms) => Number.isFinite(ms));
  const sorted = [...branches].sort((a, b) => a - b);
  const p95 = sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))];
  return {
    requests: summary?.requests ?? rows.length,
    serverErrors: summary?.serverErrors ?? rows.filter((r) => r.status >= 500).length,
    branchesP95Ms: p95,
    branchesRequests: branches.length,
    widgetStreamFailures: streamErrors.filter(r => /^\/_cds\/api\/(?:branches\/stream|activity-stream)(?:\?|$)/.test(r.path)).length,
  };
}

/** index 与回归共用原事件sink接线，不另建持久库、通知通道或探测目标。 */
export function wireSchedulerPreviewActivitySelfCheck(scheduler: SchedulerService, events: ServerEventLogSink | null,
  isEventStoreReadable: () => boolean): NonNullable<SelfCheckDeps['previewActivity']> {
  scheduler.setPreviewActivityTransitionListener(event => events?.record({
    ts: event.observedAt, category: 'system', severity: event.status === 'unknown' && event.reason !== 'historical-marker' ? 'warn' : 'info',
    source: 'scheduler-preview-activity', action: event.reason === 'historical-marker' ? 'historical-marker' : event.status === 'unknown' ? 'unknown' : 'recovered',
    message: event.reason === 'historical-marker' ? '重启后正在结算历史探针观察，恢复期间暂停自动停机' : event.status === 'unknown' ? '预览活跃状态无法确认，请检查转发器连接' : '预览活跃状态观察已恢复',
    details: { status: event.status, reason: event.reason, observedAt: event.observedAt, lastUnknownAt: event.lastUnknownAt },
  }));
  return async sinceMs => {
    const current = await scheduler.readPreviewActivityStatus();
    let recentUnknownCount: number | null = null;
    if (isEventStoreReadable() && events?.findRecent) {
      const rows = await events.findRecent({ source: 'scheduler-preview-activity', action: 'unknown', since: new Date(sinceMs), limit: 1 });
      if (Array.isArray(rows)) {
        recentUnknownCount = rows.length;
        if (recentUnknownCount === 0) {
          const recovered = await events.findRecent({ source: 'scheduler-preview-activity', action: 'recovered', since: new Date(sinceMs), limit: 1000 });
          recentUnknownCount = Array.isArray(recovered)
            ? Number(recovered.some(row => Date.parse(String(row.details?.lastUnknownAt ?? '')) >= sinceMs)) : null;
        }
      }
    }
    return { current, schedulerEnabled: scheduler.isEnabled(), recentUnknownCount };
  };
}

export type HealthStatus = 'pass' | 'warn' | 'fail';

/** IETF health+json 的一条 check，外加 `cds:monitor` 自描述段。 */
export interface SelfCheckItem {
  componentId: string;
  componentType: string;
  observedValue: number | string | null;
  observedUnit?: string;
  status: HealthStatus;
  time: string;
  output?: string;
  /** 面向通知接收者的简短说明，不含内部地址、提交或凭据。 */
  publicMessage?: string;
  'cds:monitor'?: {
    name: string;
    publicName?: string;
    guidance?: import('../shared/monitor-result.js').MonitorGuidance;
    op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
    value: number | string;
    intervalSeconds: number;
    failuresToAlarm: number;
    severity: 'P0' | 'P1' | 'P2';
    environment: 'production';
    observeMode?: 'passive';
    sampleComponentId?: string;
  };
}

export interface SelfCheckDoc {
  status: HealthStatus;
  serviceId: 'cds';
  description: string;
  releaseId?: string;
  checks: Record<string, SelfCheckItem>;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export { percentile as selfCheckPercentile };

function monitored(
  base: Omit<SelfCheckItem, 'cds:monitor' | 'time'>,
  spec: Omit<NonNullable<SelfCheckItem['cds:monitor']>, 'intervalSeconds' | 'environment'> & { intervalSeconds?: number },
  time: string,
): SelfCheckItem {
  return {
    ...base,
    time,
    'cds:monitor': {
      intervalSeconds: SELF_MONITOR_INTERVAL_SECONDS,
      environment: 'production',
      ...spec,
    },
  };
}

/** 把一批 check 合成整份文档，总状态取最差。 */
export function assembleDoc(checks: SelfCheckItem[], releaseId?: string): SelfCheckDoc {
  const rank: Record<HealthStatus, number> = { pass: 0, warn: 1, fail: 2 };
  const worst = checks.reduce<HealthStatus>((acc, c) => (rank[c.status] > rank[acc] ? c.status : acc), 'pass');
  const map: Record<string, SelfCheckItem> = {};
  for (const c of checks) map[c.componentId] = c;
  return {
    status: worst,
    serviceId: 'cds',
    description: 'CDS 自检：部署 / 构建 / 页面 / 探测器 / 接入 / 宿主 / 通知 / 自身',
    ...(releaseId ? { releaseId } : {}),
    checks: map,
  };
}

/** 慢依赖不能拖垮整份自检；无法读取的统计使用 null，不能冒充零或通过。 */
async function boundedSelfRead<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(read).catch(() => fallback),
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), 3000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

export async function buildSelfCheck(deps: SelfCheckDeps): Promise<SelfCheckDoc> {
  // One synchronous observation. A frame arriving during async checks belongs to the next read.
  const resourceFrame = deps.resourceSample?.();
  const healing = deps.healingHealth?.read();
  const now = deps.now();
  const time = new Date(now).toISOString();
  const checks: SelfCheckItem[] = [];
  const httpRead = boundedSelfRead(() => deps.httpStats(now - HALF_HOUR_MS), null);
  const dockerRead = boundedSelfRead(() => deps.dockerPing(), { ok: false, ms: 3000, detail: 'Docker 检查超时或读取失败' });
  const selfRead = boundedSelfRead(() => deps.selfStatus(), null);
  const journalRead = deps.changeJournal ? boundedSelfRead(deps.changeJournal, false) : null;
  // Overlap the existing probes. A missing read is never a healthy zero.
  const historyRead = deps.opsHistory
    ? boundedSelfRead(() => deps.opsHistory!(now - 10 * 60_000), null) : null;
  const reportRead = deps.memoryReport ? boundedSelfRead(deps.memoryReport, false) : null;
  const activityRead = deps.previewActivity
    ? boundedSelfRead(() => deps.previewActivity!(now - PREVIEW_ACTIVITY_WINDOW_MS), null) : null;

  if (healing && deps.healingHealth) {
    // The uptime loop debounces using its actual configured threshold. A custom
    // check can be due just after a global tick, so budget one extra tick per sample.
    const { failureThreshold, intervalMs } = deps.healingHealth.config;
    const windowMs = (HEALING_MONITOR_SECONDS * 1000 + intervalMs) * failureThreshold;
    const failed = healing.degraded || (healing.lastDegradedAt !== undefined
      && now - healing.lastDegradedAt < windowMs);
    checks.push(monitored({
      componentId: 'healing.collector', componentType: 'self', observedValue: failed ? 1 : 0,
      observedUnit: 'flag', status: failed ? 'fail' : 'pass',
      output: failed
        ? `异常采集、历史读取或诊断近期降级，待写入 ${healing.pending} 次，本次启动后丢弃 ${healing.dropped} 次，写入未确认 ${healing.unconfirmed} 次。请检查运行记录、问题存储、缓冲区和诊断任务。`
        : '近期未发现采集或诊断故障',
      publicMessage: failed ? '异常记录可能不完整，请检查采集存储与诊断队列。' : '异常采集与诊断监控已恢复。',
    }, { name: 'CDS · 自愈采集与诊断', publicName: '异常采集与诊断', op: 'eq', value: 0,
      intervalSeconds: HEALING_MONITOR_SECONDS, failuresToAlarm: Math.min(failureThreshold, 10), severity: 'P1' }, time));
  }

  if (reportRead) {
    const valid = await reportRead;
    const message = valid ? '内存报告读数格式正常' : '内存报告缺失或格式异常，请检查主控、采样与历史读取';
    checks.push(monitored({
      componentId:'ops.memory-report', componentType:'self', observedUnit:'flag',
      observedValue:valid ? 0 : 1, status:valid ? 'pass' : 'fail', output:message, publicMessage:message,
    }, {name:'CDS · 内存报告可用性', publicName:'内存报告可用性', op:'eq', value:0,
      intervalSeconds:300, failuresToAlarm:1, severity:'P1'}, time));
  }

  if (historyRead) {
    const degraded = await historyRead;
    const message = degraded === null ? '无法确认运维历史，请检查主控与存储连接'
      : degraded ? '近十分钟运维历史读写曾降级，历史可能不完整，请检查主控存储'
        : '运维历史读写正常';
    checks.push(monitored({
      componentId: 'ops.history-storage', componentType: 'self', observedUnit: 'flag',
      observedValue: degraded === false ? 0 : 1, status: degraded === false ? 'pass' : 'fail',
      output: message, publicMessage: message,
    }, { name: 'CDS · 运维历史', publicName: '运维历史', op: 'eq', value: 0,
      intervalSeconds: 300, failuresToAlarm: 1, severity: 'P1' }, time));
  }

  if (activityRead) {
    const activity = await activityRead;
    const currentUnknown = activity?.current?.status === 'unknown';
    const recovering = currentUnknown && activity?.current?.reason === 'historical-marker' && activity.current.recoveryGraceRemainingMs > 0 && activity.recentUnknownCount === 0;
    const lastUnknownAt = Date.parse(activity?.current?.lastUnknownAt ?? '');
    const recentInProcessUnknown = lastUnknownAt >= now - PREVIEW_ACTIVITY_WINDOW_MS && lastUnknownAt <= now;
    const historicalUnknown = recentInProcessUnknown || (typeof activity?.recentUnknownCount === 'number' && activity.recentUnknownCount > 0);
    const known = activity?.current?.status === 'ready' && typeof activity.recentUnknownCount === 'number' && activity.recentUnknownCount >= 0;
    const observed = historicalUnknown ? 1 : recovering ? null : currentUnknown ? 1 : known ? 0 : null;
    const publicMessage = recovering && !historicalUnknown ? '重启后正在结算历史探针观察，恢复期间暂停自动停机' : currentUnknown
      ? (activity?.schedulerEnabled ? '预览活跃状态无法确认，已暂停自动停机，请检查转发器连接'
        : '预览活跃状态无法确认，自动停机当前未启用，请检查转发器连接')
      : historicalUnknown ? '预览活跃状态曾无法确认，请检查转发器连接并确认恢复，异常记录保留六小时'
        : observed === null ? '预览活跃状态或异常历史无法确认，请检查转发器连接与诊断存储'
          : '预览活跃状态可确认，近六小时未发现异常记录';
    checks.push({ componentId: 'scheduler.preview-activity-samples', componentType: 'self', time,
      observedValue: recovering && !historicalUnknown ? 0 : 1, observedUnit: 'count', status: recovering && !historicalUnknown ? 'warn' : 'pass' });
    const check = monitored({ componentId: 'scheduler.preview-activity', componentType: 'self',
      observedValue: observed, observedUnit: 'flag', status: recovering && !historicalUnknown ? 'warn' : observed === 0 ? 'pass' : 'fail',
      output: publicMessage, publicMessage,
    }, { name: 'CDS · 预览活跃状态', publicName: '预览自动停机保护', op: 'eq', value: 0,
      intervalSeconds: 21600, failuresToAlarm: 1, severity: 'P1', observeMode: 'passive', sampleComponentId: 'scheduler.preview-activity-samples' }, time);
    checks.push(check);
  }

  // ── 部署 ───────────────────────────────────────────────────────────
  const runs = deps.deploymentRuns();
  const inFlight = runs.filter((r) => DEPLOY_IN_FLIGHT.has(r.status));
  const tooOld = inFlight.filter((r) => now - Date.parse(r.startedAt) > DEPLOY_STUCK_AFTER_MS);
  // 心跳以 heartbeatAt 为准，没有就退回 updatedAt；两个都没有的老记录不按心跳判（不假定）。
  const heartbeatDead = inFlight.filter((r) => {
    const beat = r.heartbeatAt || r.updatedAt;
    return Boolean(beat) && now - Date.parse(beat as string) > DEPLOY_HEARTBEAT_STALE_MS;
  });
  const stuck = new Set([...tooOld, ...heartbeatDead]);
  checks.push(monitored(
    {
      componentId: 'deploy.stuck', componentType: 'deploy',
      observedValue: stuck.size, observedUnit: 'count',
      status: stuck.size === 0 ? 'pass' : 'fail',
      output: stuck.size === 0
        ? `没有卡住的部署（在途 ${inFlight.length} 个，心跳都在）`
        : `${stuck.size} 个部署卡住：${tooOld.length} 个在途超过 45 分钟，${heartbeatDead.length} 个心跳停了超过 10 分钟（多半是 CDS 重启把它们打断了，状态没收尸）`,
    },
    { name: 'CDS · 部署卡住', publicName: '部署任务进度', op: 'eq', value: 0, failuresToAlarm: 1, severity: 'P0' },
    time,
  ));
  let artifactStalls = 0, recentArtifactStallStops = 0;
  for (const run of runs) {
    const since = artifactVerificationStalledSince(run);
    if (since !== undefined && now - since >= ARTIFACT_STALL_ALARM_MS) artifactStalls++;
    if (run.failure?.code === ARTIFACT_STALL_FAILURE && run.finishedAt && now - Date.parse(run.finishedAt) < ARTIFACT_STALL_STOP_MS) {
      recentArtifactStallStops++;
    }
  }
  const affectedArtifacts = artifactStalls + recentArtifactStallStops;
  checks.push(monitored(
    { componentId: ARTIFACT_STALL_COMPONENT_ID, componentType: 'deploy', observedValue: affectedArtifacts, observedUnit: 'count',
      status: affectedArtifacts ? 'fail' : 'pass',
      output: `${artifactStalls} 个部署的镜像核验持续无进展，最近已结束 ${recentArtifactStallStops} 个超时等待`,
      publicMessage: affectedArtifacts ? '镜像核验持续无进展，请在 CDS 系统事件查看卡住的服务与耗时。' : undefined },
    { name: 'CDS · 镜像核验停滞', publicName: '镜像核验进度', op: 'eq', value: 0, failuresToAlarm: 1, severity: 'P1', intervalSeconds: 60 },
    time,
  ));

  const finished = runs.filter((r) => r.finishedAt && now - Date.parse(r.finishedAt) <= DAY_MS && (r.status === 'failed' || r.status === 'running' || r.status === 'cancelled'));
  const failed = finished.filter((r) => r.status === 'failed').length;
  const failureRate = finished.length === 0 ? 0 : Math.round((failed / finished.length) * 100);
  checks.push({
    componentId: 'deploy.finished-24h', componentType: 'deploy',
    observedValue: finished.length, observedUnit: 'count', status: 'pass', time,
    output: '近 24 小时结束的部署数（失败率的样本量）',
  });
  checks.push(monitored(
    {
      componentId: 'deploy.failure-rate-24h', componentType: 'deploy',
      observedValue: failureRate, observedUnit: 'percent',
      status: failureRate <= DEPLOY_FAILURE_RATE_MAX_PERCENT ? 'pass' : 'fail',
      output: finished.length === 0 ? '近 24 小时没有部署结束 —— 无从判断' : `近 24 小时 ${finished.length} 次部署，${failed} 次失败`,
    },
    // 被动：没有部署的夜里不该显示成「失败率 0%，一切正常」，而是「没样本」。
    { name: 'CDS · 部署失败率', publicName: '部署成功情况', op: 'lte', value: DEPLOY_FAILURE_RATE_MAX_PERCENT, failuresToAlarm: 2, severity: 'P1', observeMode: 'passive', sampleComponentId: 'deploy.finished-24h' },
    time,
  ));

  // ── 构建 ───────────────────────────────────────────────────────────
  const gate = deps.buildGate();
  checks.push(monitored(
    {
      componentId: 'build.queue-waiting', componentType: 'build',
      observedValue: gate.queued, observedUnit: 'count',
      status: gate.queued <= BUILD_QUEUE_MAX ? 'pass' : 'fail',
      output: `${gate.active}/${gate.max} 在构建，${gate.queued} 个排队`,
    },
    { name: 'CDS · 构建排队', publicName: '构建排队数量', op: 'lte', value: BUILD_QUEUE_MAX, failuresToAlarm: 2, severity: 'P1' },
    time,
  ));
  const oldestWaitMin = gate.waiters.length === 0
    ? 0
    : Math.round(Math.max(...gate.waiters.map((w) => now - Date.parse(w.enqueuedAt))) / 60_000);
  checks.push(monitored(
    {
      componentId: 'build.oldest-wait-minutes', componentType: 'build',
      observedValue: oldestWaitMin, observedUnit: 'minute',
      status: oldestWaitMin <= BUILD_WAIT_MAX_MINUTES ? 'pass' : 'fail',
      output: gate.waiters.length === 0 ? '没有人在等构建槽' : `最久的一个已等 ${oldestWaitMin} 分钟`,
    },
    { name: 'CDS · 构建最久等待', publicName: '构建等待时间', op: 'lte', value: BUILD_WAIT_MAX_MINUTES, failuresToAlarm: 2, severity: 'P1' },
    time,
  ));

  // ── 页面（首屏）─────────────────────────────────────────────────────
  const http = await httpRead;
  const requests = http?.requests ?? 0;
  checks.push({
    componentId: 'api.requests-30m', componentType: 'http',
    observedValue: http ? requests : null, observedUnit: 'count', status: http ? 'pass' : 'warn', time,
    output: http ? '近 30 分钟主进程收到的请求数（接口错误率的样本量）' : '这个实例没接 HTTP 日志存储，读不到请求统计',
  });
  checks.push({
    componentId: 'api.branches-requests-30m', componentType: 'http',
    observedValue: http?.branchesRequests ?? null, observedUnit: 'count', status: http ? 'pass' : 'warn', time,
    output: http ? '近 30 分钟分支列表接口的有效耗时样本数' : '读不到分支接口采样，不能按零流量处理',
  });
  const p95 = http?.branchesP95Ms ?? null;
  checks.push(monitored(
    {
      componentId: 'api.branches-p95-ms', componentType: 'http',
      observedValue: p95, observedUnit: 'ms',
      status: p95 === null ? 'warn' : p95 <= API_P95_MAX_MS ? 'pass' : 'fail',
      output: p95 === null ? (http ? '近 30 分钟没有分支列表耗时样本' : 'HTTP 日志不可用，无法判断接口耗时') : `分支列表接口 P95 ${p95}ms —— 它是首屏最重的一次请求`,
    },
    { name: 'CDS · 首屏接口 P95', publicName: '项目列表响应时间', op: 'lte', value: API_P95_MAX_MS, failuresToAlarm: 2, severity: 'P1', observeMode: 'passive', sampleComponentId: 'api.branches-requests-30m' },
    time,
  ));
  const errorRate = !http || requests === 0 ? 0 : Math.round((http.serverErrors / requests) * 100);
  const streamFailures = http?.widgetStreamFailures ?? null;
  checks.push(monitored(
    {
      componentId: 'api.widget-stream-failures-6h', componentType: 'http',
      observedValue: streamFailures, observedUnit: 'failure',
      status: streamFailures === null ? 'warn' : streamFailures === 0 ? 'pass' : 'fail',
      output: streamFailures === null ? '挂件上游失败日志不可用，不能判断切换连续性'
        : streamFailures > 0 ? `近 6 小时采样发现 ${streamFailures} 次挂件上游失败；检查控制面切换、恢复和鉴权，重连成功不能抹去失败`
          : '近 6 小时采样未发现挂件上游失败',
    },
    {
      name: 'CDS · 挂件流上游失败', publicName: '预览状态连接连续性',
      op: 'lte', value: 0, failuresToAlarm: 1, severity: 'P1', intervalSeconds: 21600,
      guidance: {
        target: '预览页的分支状态与活动更新', windowSeconds: 21600, readingLabel: '连接失败次数',
        issue: '预览页曾连不上状态服务',
        impact: '当时页面上的进度可能没及时更新。单凭这份记录无法判断部署成败。',
        action: '先到部署记录确认进度。若页面仍未更新，请核对状态服务的连接日志。',
      },
    },
    time,
  ));
  checks.push(monitored(
    {
      componentId: 'api.error-rate-30m', componentType: 'http',
      observedValue: http ? errorRate : null, observedUnit: 'percent',
      status: !http ? 'warn' : errorRate <= API_ERROR_RATE_MAX_PERCENT ? 'pass' : 'fail',
      output: !http ? '读不到请求统计' : `近 30 分钟 ${requests} 个请求里 ${http.serverErrors} 个 5xx`,
    },
    { name: 'CDS · 接口 5xx 比例', publicName: '平台请求成功情况', op: 'lte', value: API_ERROR_RATE_MAX_PERCENT, failuresToAlarm: 2, severity: 'P0', observeMode: 'passive', sampleComponentId: 'api.requests-30m' },
    time,
  ));

  // ── 探测器 ─────────────────────────────────────────────────────────
  const cycle = deps.cycleHealth();
  const startedAt = deps.processStartedAt();
  if (deps.resourceSample) {
    const frame = resourceFrame;
    const warming = !frame && startedAt !== null && now >= startedAt && now - startedAt < RESOURCE_SAMPLE_STARTUP_MS;
    const fresh = frame && Number.isFinite(frame.intervalMs) && frame.intervalMs > 0
      && now >= frame.sampledAt && now - frame.sampledAt < 2 * frame.intervalMs;
    const last = frame?.lastIncompleteAt;
    const historyValid = last === undefined || (Number.isFinite(last) && last > 0 && last <= now);
    const recent = last !== undefined && now - last < RESOURCE_SAMPLE_WINDOW_MS;
    const observed = warming ? null : Number(!fresh || !historyValid || recent);
    const message = warming ? '资源采样启动中，等待首轮读数'
      : !fresh || !historyValid ? '资源采样过期或时间无效，请检查容器盘点与采集任务'
      : recent ? '本次启动后近 10 分钟内有资源采样不完整，请检查资源热点和采集告警'
      : '资源采样正常';
    checks.push({ componentId: 'host.resource-sample-ready', componentType: 'host', time,
      observedValue: warming ? 0 : 1, observedUnit: 'count', status: warming ? 'warn' : 'pass' });
    checks.push(monitored({ componentId: 'host.resource-sample', componentType: 'host',
      observedValue: observed, observedUnit: 'flag', status: warming ? 'warn' : observed === 0 ? 'pass' : 'fail',
      output: message, publicMessage: message,
    }, { name: 'CDS · 资源采样完整性', publicName: '资源采样完整性', op: 'eq', value: 0, failuresToAlarm: 1,
      severity: 'P1', observeMode: 'passive', sampleComponentId: 'host.resource-sample-ready' }, time));
  }
  const processAgeSec = startedAt === null ? null : Math.max(0, Math.round((now - startedAt) / 1000));
  const sinceSec = cycle?.sinceLastCycleMs === null || cycle?.sinceLastCycleMs === undefined
    ? null : Math.round(cycle.sinceLastCycleMs / 1000);
  // 停摆与否听探测器自己的（它从未完成一轮时以启动时刻为基准）；这里只决定写什么数：
  //   完成过 → 上一轮距今；没完成但没停摆 → 进程起来多久（刚重启的诚实答案）；
  //   停摆 / 拿不到 → 哨兵值，它必须落在阈值外，缺省成 0 会被读成「刚跑过」。
  const proberStalled = !cycle || cycle.stale;
  const proberObserved = sinceSec !== null ? sinceSec : proberStalled ? PROBER_STALLED_SECONDS : (processAgeSec ?? PROBER_STALLED_SECONDS);
  checks.push(monitored(
    {
      componentId: 'prober.since-last-cycle-seconds', componentType: 'prober',
      observedValue: proberObserved, observedUnit: 'second',
      status: !proberStalled && proberObserved <= PROBER_STALE_AFTER_SECONDS ? 'pass' : 'fail',
      output: !cycle
        ? '拿不到探测器状态'
        : sinceSec === null
          ? (cycle.stale ? '探测器起来之后一轮都没跑完 —— 停摆' : `进程刚起 ${processAgeSec ?? '?'} 秒，首轮还在跑`)
          : `上一轮 ${sinceSec} 秒前${cycle.watchdogResets > 0 ? `，看门狗复位过 ${cycle.watchdogResets} 次` : ''}`,
    },
    { name: 'CDS · 探测器上一轮', publicName: '监控检查更新', op: 'lte', value: PROBER_STALE_AFTER_SECONDS, failuresToAlarm: 1, severity: 'P0' },
    time,
  ));

  // ── 接入（push 即部署）───────────────────────────────────────────────
  const WEBHOOK_SAMPLE = 500;
  const recentDeliveries = deps.webhookDeliveries(WEBHOOK_SAMPLE);
  const deliveries = recentDeliveries.filter((d) => now - Date.parse(d.receivedAt) <= DAY_MS);
  // 取到的条数顶到上限，说明 24 小时内不止这些——文案里如实说「最近 N 条」，不冒充全量。
  const deliveryScope = recentDeliveries.length >= WEBHOOK_SAMPLE ? `最近 ${deliveries.length} 条` : `近 24 小时 ${deliveries.length} 条`;
  const badSig = deliveries.filter((d) => !d.signatureValid).length;
  const dispatchErrors = deliveries.filter((d) => d.dispatchAction === 'error').length;
  checks.push(monitored(
    {
      componentId: 'webhook.signature-failures-24h', componentType: 'github',
      observedValue: badSig, observedUnit: 'count',
      status: badSig === 0 ? 'pass' : 'fail',
      output: badSig === 0 ? `${deliveryScope} webhook 签名都对` : `${badSig} 条 webhook 签名不对 —— 多半是 webhook secret 和 GitHub 那边不一致（迁移后最常坏的一条）`,
    },
    { name: 'CDS · Webhook 签名', publicName: '代码推送校验', op: 'eq', value: 0, failuresToAlarm: 1, severity: 'P0' },
    time,
  ));
  checks.push({
      componentId: 'webhook.dispatch-errors-24h', componentType: 'github',
      observedValue: dispatchErrors, observedUnit: 'count',
      status: 'pass',
      output: `近 24 小时有 ${dispatchErrors} 条历史派发失败；是否仍需处理见当前未解决项`, time,
  });
  if (journalRead) {
    const healthy = await journalRead;
    checks.push(monitored({
      componentId: 'release.change-journal', componentType: 'self', observedUnit: 'flag',
      observedValue: healthy ? 0 : 1, status: healthy ? 'pass' : 'fail',
      output: healthy ? '正式变更记录目录可写，未发现积压或丢失'
        : '正式变更日志不可写、记录不完整、写入积压或队列溢出。请核对挂载、发布单和启动记录，不能据此认定已通知。',
    }, { name: 'CDS · 正式变更记录', op: 'eq', value: 0, intervalSeconds: 60,
      failuresToAlarm: 1, severity: 'P1' }, time));
  }
  const unresolvedDispatches = deps.unresolvedWebhookDispatches();
  checks.push(monitored({
    componentId: 'webhook.dispatch-unresolved', componentType: 'github',
    publicMessage: `${unresolvedDispatches} 项代码推送尚未触发部署，请查看部署记录后重试。`,
    observedValue: unresolvedDispatches, observedUnit: 'count', status: unresolvedDispatches ? 'fail' : 'pass',
    output: unresolvedDispatches ? `${unresolvedDispatches} 条分支部署派发尚未解决，请检查部署记录后重试` : '当前没有尚未解决的派发失败（历史失败保留供复盘）',
    },
    { name: 'CDS · Webhook 派发', publicName: '代码推送部署', op: 'eq', value: 0, failuresToAlarm: 1, severity: 'P1' },
    time,
  ));

  // ── 宿主 ───────────────────────────────────────────────────────────
  // 保留仓库盘，另外纳入部署闸门实际读取的工作盘和 Docker 数据盘。
  // 自检不触碰闸门状态或有效期，缺盘时仍保留已经观察到的高占用。
  const readDisks = (probe: DiskUsageProbe) => {
    try {
      const sample = probe();
      return Array.isArray(sample) ? (sample.length ? sample : [null]) : [sample];
    } catch { return [null]; }
  };
  const readings = [...readDisks(deps.diskUsage), ...(deps.deploymentDiskUsage ? readDisks(deps.deploymentDiskUsage) : [])];
  const values = readings.map(diskUsedPercent).filter((n): n is number => n !== null);
  const usedPercent = values.length ? Math.max(...values) : null;
  const partial = values.length !== readings.length;
  // 常设监控实际判定 observedValue。读到的最高值只代表已知的盘，不能代替完整性判定。
  checks.push(monitored({
    componentId: 'host.disk-sample', componentType: 'host',
    observedValue: readings.length - values.length, observedUnit: 'count',
    status: partial ? 'fail' : 'pass',
    output: partial ? `仅取得 ${values.length}/${readings.length} 个磁盘读数，请检查仓库、工作目录与 Docker 数据目录的挂载和读取权限。`
      : `${values.length} 个磁盘读数均有效`,
    publicMessage: '部分磁盘读数缺失，暂时无法确认部署空间是否充足。',
  }, { name: 'CDS · 磁盘采样完整性', publicName: '部署空间检查', op: 'eq', value: 0,
    failuresToAlarm: 1, severity: 'P1' }, time));
  checks.push(monitored(
    {
      componentId: 'host.disk-used-percent', componentType: 'host',
      publicMessage: `磁盘已使用 ${usedPercent ?? '未知'}%，请检查并清理无用构建产物。`,
      // 读不到就是 null + fail，不写 0：0% 会被读成一块全空的盘。
      observedValue: usedPercent, observedUnit: 'percent',
      status: usedPercent === null || usedPercent >= DISK_USED_MAX_PERCENT ? 'fail' : partial ? 'warn' : 'pass',
      output: usedPercent === null ? '读不到磁盘占用'
        : `最高磁盘占用 ${usedPercent}%${partial ? '，部分挂载点缺少读数' : ''}${usedPercent >= DISK_USED_MAX_PERCENT ? '，达到部署冻结线，请核对受影响的挂载点' : ''}`,
    },
    { name: 'CDS · 磁盘占用', publicName: '部署平台磁盘空间', op: 'lt', value: DISK_USED_MAX_PERCENT, failuresToAlarm: 1, severity: 'P0' },
    time,
  ));
  const docker = await dockerRead;
  checks.push(monitored(
    {
      componentId: 'host.docker-ping-ms', componentType: 'host',
      observedValue: docker.ok ? docker.ms : DOCKER_UNREACHABLE_MS, observedUnit: 'ms',
      status: docker.ok && docker.ms <= DOCKER_PING_MAX_MS ? 'pass' : 'fail',
      output: docker.ok ? `Docker ${docker.detail ?? ''} 响应 ${docker.ms}ms`.trim() : `Docker 打不通：${docker.detail ?? '未知原因'}`,
    },
    {
      name: 'CDS · Docker 响应', publicName: '容器管理响应', op: 'lte', value: DOCKER_PING_MAX_MS, failuresToAlarm: 1, severity: 'P0',
      guidance: {
        target: '容器管理服务', issue: '容器管理服务未能及时响应',
        impact: '新部署、重启和日志查询可能受阻。现有业务是否可用要看入口检查。',
        action: '核对 Docker 服务状态、主机负载和连接权限，再复查响应时间。',
      },
    },
    time,
  ));

  // ── 通知 ───────────────────────────────────────────────────────────
  const live = deps.liveAlarmChannels();
  checks.push(monitored(
    {
      componentId: 'alarm.live-channels', componentType: 'alarm',
      publicMessage: '尚未确认手机通知能正常送达，请在通知设置中执行一次演练。',
      observedValue: live, observedUnit: 'count',
      status: live >= 1 ? 'pass' : 'fail',
      output: live >= 1
        ? `${live} 条通知通道有成功投递的记录`
        : '没有一条通知通道有成功投递的记录 —— 配了但从没发成功过的也不算；现在出问题不确定有没有人会被通知（去演练一次，成功一次就算通）',
    },
    {
      name: 'CDS · 通知通道', publicName: '手机通知连接', op: 'gte', value: 1, failuresToAlarm: 1, severity: 'P1',
      guidance: {
        target: '通知通道', issue: '还没有通知通道成功送达过提醒',
        impact: '发生故障时，值班人可能收不到提醒。',
        action: '打开通知设置，核对接收人和通道，再发送一条测试提醒确认送达。',
        readingLabel: '有成功记录的通道',
      },
    },
    time,
  ));

  // ── 自身 ───────────────────────────────────────────────────────────
  const self = await selfRead;
  // 缓存还没算过一次时保留未知；启动宽限仅影响解释文案，不能把未知伪造成版本落后。
  const selfWarming = Boolean(self && !self.ready && processAgeSec !== null && processAgeSec * 1000 < SELF_STATUS_GRACE_MS);
  const selfKnown = Boolean(self && self.ready);
  const updateAge = now - Date.parse(self?.updateStartedAt ?? '');
  const selfUpdating = updateAge >= 0 && updateAge < 10 * 60_000;
  const bundleObservable = !selfWarming && !selfUpdating;
  checks.push({ componentId: 'self.bundle-samples', componentType: 'self',
    observedValue: bundleObservable ? 1 : 0, observedUnit: 'count', status: bundleObservable ? 'pass' : 'warn', time,
    output: bundleObservable ? '已过启动或自更新宽限期' : '启动或自更新中，暂不判定产物版本',
  });
  checks.push(monitored(
    {
      componentId: 'self.bundle-stale', componentType: 'self',
      publicMessage: '管理页面仍在运行旧版本，请检查最近的平台更新结果。',
      // 布尔写成 0/1：协议里期望值是字符串比较，数字最不容易被两边解读成不同的东西。
      observedValue: !bundleObservable || !selfKnown ? null : (self!.bundleStale ? 1 : 0), observedUnit: 'flag',
      status: !bundleObservable || !selfKnown ? 'warn' : (self!.bundleStale ? 'fail' : 'pass'),
      output: selfUpdating ? '自更新中，最多等待 10 分钟再检查前端产物' : selfKnown
        ? (self!.bundleStale ? `前端产物落后于代码 ${self!.headSha}（${self!.currentBranch}）—— 页面跑的是旧版` : `前端产物与 ${self!.headSha} 一致`)
        : selfWarming ? `进程刚起 ${processAgeSec} 秒，自身状态还没算完` : '拿不到自身状态',
    },
    { name: 'CDS · 前端产物落后', publicName: '管理页面版本', op: 'eq', value: 0, failuresToAlarm: 1, severity: 'P1', observeMode: 'passive', sampleComponentId: 'self.bundle-samples' },
    time,
  ));
  checks.push({
    componentId: 'store.backend', componentType: 'store',
    observedValue: deps.storeBackend(), status: 'pass', time,
    output: '状态存储后端（迁移后核对是不是还在 Mongo 上）',
  });

  return assembleDoc(checks, selfKnown ? self!.headSha || undefined : undefined);
}
