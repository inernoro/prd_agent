import { randomUUID } from 'node:crypto';
import {
  buildPerfOverview, endpointKey, isPerfCategory, isSafePerfPath, perfCategory, perfMonitorIntervals, readPerfRoundInput, readPerfSnapshotInput,
  summarizeSamples, toMeasurement,
  type PerfEvent, type PerfLevel, type PerfMeasurement, type PerfMonitorConfig, type PerfOverview, type PerfRound, type PerfRuling, type PerfSnapshot,
} from '../shared/perf.js';
import type { ProjectRevisionStore } from './project-revision-store.js';
import { PERF_MARKER_HEADER, summarizeTraffic, type TrafficRecord } from './perf-traffic.js';

export interface PerfCommit {
  projectId: string;
  revision: number;
  at: number;
  event: PerfEvent;
}

export type PerfActor = { kind: 'human' | 'agent' | 'cds'; id: string; label: string };

export class PerfInputError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

/** 复测目标只能由 CDS 自己解析：分支的公开预览入口。调用方不能传任意主机。 */
export interface PerfTarget {
  baseUrl: string;
  branch: string;
  commitSha?: string;
  /** 默认分支上的复测记为发布后验证（L3）。 */
  isDefault: boolean;
  headers: Record<string, string>;
}

export type PerfFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number }>;

/**
 * 页面实测：打开一次页面，返回主内容可见的毫秒数（最大内容绘制，取不到时退回 DOMContentLoaded）。
 * 拿不到时用 reason 说清楚为什么，复测把它原样写给用户。
 */
export type PerfPageProbe = {
  open(init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{
    measure(url: string): Promise<{ ms?: number; reason?: string }>;
    close(): Promise<void>;
  }>;
};

/** 真实访问的来源：默认分支在转发日志里的记录。由 CDS 解析，调用方不能指定别的分支或日志。 */
export interface PerfTrafficSource {
  branch: string;
  read(since: Date): Promise<TrafficRecord[]>;
}

/** 真实访问汇总的状态，只在内存里供页面展示。 */
export interface PerfTrafficStatus {
  lastAt?: number;
  nextAt: number;
  /** 最近一次没能写出快照的原因（没有默认分支、访问太少等）。 */
  skipped?: { at: number; reason: string };
}

/** 持续监控每轮的结果，只在内存里供页面展示；真正的测量写进事件流。 */
export interface PerfMonitorStatus {
  lastRunAt?: number;
  nextAt?: number;
  skipped?: { at: number; reason: string };
}

export interface PerfJob {
  id: string;
  projectId: string;
  branch: string;
  startedAt: number;
  finishedAt?: number;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  total: number;
  done: number;
  current?: string;
  skipped: { key: string; reason: string }[];
  actor: PerfActor;
  snapshotId?: string;
  message?: string;
}

const SAMPLE_COUNT = 12;
const MIN_OK_SAMPLES = 5;
/** 页面比接口重得多：预热 1 次、采样 5 次，至少 3 次成功才计入。 */
const PAGE_SAMPLE_COUNT = 5;
const PAGE_MIN_OK = 3;
const MONITOR_TICK_MS = 5 * 60_000;
const MONITOR_RETRY_MS = 60 * 60_000;
const HOUR = 3_600_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ENDPOINTS = 80;
const JOB_KEEP_MS = 30 * 60_000;
/** 真实访问每 24 小时汇总一次，窗口首尾相接、不重叠。 */
export const TRAFFIC_WINDOW_HOURS = 24;
const TRAFFIC_TICK_MS = HOUR;
const TRAFFIC_FIRST_TICK_MS = 2 * 60_000;

export class PerfService {
  private readonly cache = new Map<string, PerfCommit[]>();
  private readonly loading = new Map<string, Promise<PerfCommit[]>>();
  private readonly jobs = new Map<string, PerfJob>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly monitorAttempts = new Map<string, PerfMonitorStatus['skipped']>();
  private readonly trafficAttempts = new Map<string, NonNullable<PerfTrafficStatus['skipped']>>();

  constructor(
    private readonly store: ProjectRevisionStore<PerfCommit>,
    private readonly fetcher: PerfFetch = defaultFetch,
    private readonly now: () => number = Date.now,
    private readonly pageProbe?: PerfPageProbe,
  ) {}

  private async commits(projectId: string): Promise<PerfCommit[]> {
    const cached = this.cache.get(projectId);
    if (cached) {
      // 另一个进程可能追加过；只读新增部分。
      const more = await this.store.read(projectId, cached.length);
      if (more.length) cached.push(...more.filter((c, i) => c.revision === cached.length + i + 1));
      return cached;
    }
    let pending = this.loading.get(projectId);
    if (!pending) {
      pending = this.store.read(projectId, 0).then(rows => { this.cache.set(projectId, rows); return rows; })
        .finally(() => this.loading.delete(projectId));
      this.loading.set(projectId, pending);
    }
    return pending;
  }

  async overview(projectId: string): Promise<PerfOverview> {
    const rows = await this.commits(projectId);
    return buildPerfOverview(projectId, rows.map(r => r.event), rows.length);
  }

  private async append(projectId: string, event: PerfEvent): Promise<number> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const rows = await this.commits(projectId);
      const commit: PerfCommit = { projectId, revision: rows.length + 1, at: this.now(), event };
      if (await this.store.append(commit)) {
        if (rows.length === commit.revision - 1) rows.push(commit);
        return commit.revision;
      }
      this.cache.delete(projectId);
    }
    throw new PerfInputError(409, 'conflict', '同时有其他写入，请稍后重试');
  }

  async upload(projectId: string, raw: unknown, actor: PerfActor): Promise<{ snapshotId: string; revision: number; count: number }> {
    const read = readPerfSnapshotInput(raw);
    if ('error' in read) throw new PerfInputError(400, 'invalid', read.error);
    const snapshot: PerfSnapshot = {
      id: randomUUID().replace(/-/g, '').slice(0, 12), at: this.now(),
      label: read.input.label ?? '智能体采集', level: 1, source: 'agent', actor,
      ...(read.input.commitSha ? { commitSha: read.input.commitSha } : {}),
      ...(read.input.branch ? { branch: read.input.branch } : {}),
      measurements: read.input.measurements.map(toMeasurement),
    };
    const revision = await this.append(projectId, { type: 'snapshot', snapshot });
    return { snapshotId: snapshot.id, revision, count: snapshot.measurements.length };
  }

  async rule(projectId: string, raw: unknown, actor: PerfActor): Promise<PerfRuling> {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const key = typeof body.key === 'string' ? body.key : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    if (!isPerfCategory(body.category)) throw new PerfInputError(400, 'invalid', '请选择九类标准之一');
    if (reason.length < 2) throw new PerfInputError(400, 'invalid', '请写明裁决理由，它会写入标准变更记录');
    const view = await this.overview(projectId);
    if (!view.endpoints.some(e => e.key === key)) throw new PerfInputError(404, 'not_found', '没有找到这个接口');
    const ruling: PerfRuling = { id: randomUUID().replace(/-/g, '').slice(0, 12), at: this.now(), key, category: body.category, reason, actor };
    await this.append(projectId, { type: 'ruling', ruling });
    return ruling;
  }

  /** 登记一次优化。效果不由登记人填写，由之后第一次计入的测量自动判定。 */
  async addRound(projectId: string, raw: unknown, actor: PerfActor): Promise<PerfRound> {
    const view = await this.overview(projectId);
    const read = readPerfRoundInput(raw, new Set(view.endpoints.map(e => e.key)));
    if ('error' in read) throw new PerfInputError(400, 'invalid', read.error);
    const round: PerfRound = { id: randomUUID().replace(/-/g, '').slice(0, 12), at: this.now(), ...read.input, actor };
    await this.append(projectId, { type: 'round', round });
    return round;
  }

  async setMonitor(projectId: string, raw: unknown, actor: PerfActor): Promise<PerfMonitorConfig> {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    if (typeof body.enabled !== 'boolean') throw new PerfInputError(400, 'invalid', '请说明开启还是关闭持续监控');
    const interval = Number(body.intervalHours ?? 24);
    if (!(perfMonitorIntervals as readonly number[]).includes(interval)) {
      throw new PerfInputError(400, 'invalid', `监控间隔可选 ${perfMonitorIntervals.join(' / ')} 小时`);
    }
    const monitor: PerfMonitorConfig = { at: this.now(), enabled: body.enabled, intervalHours: interval, actor };
    await this.append(projectId, { type: 'monitor', monitor });
    this.monitorAttempts.delete(projectId);
    return monitor;
  }

  /** 页面展示用：上次监控、下次预计、最近一次跳过的原因。 */
  async monitorStatus(projectId: string, view?: PerfOverview): Promise<PerfMonitorStatus | undefined> {
    const overview = view ?? await this.overview(projectId);
    const config = overview.monitor;
    if (!config?.enabled) return undefined;
    // 上次监控按最近一次 L4 算，不因改了间隔就当作没跑过；从没跑过时开启即到期。
    const lastRunAt = overview.snapshots.filter(s => s.level === 4 && s.source === 'cds').at(-1)?.at;
    const skipped = this.monitorAttempts.get(projectId);
    // 到期时间：首次开启立即测、之后按间隔；最近一次没能启动时，至少等一小时再试。
    const due = lastRunAt ? lastRunAt + config.intervalHours * HOUR : config.at;
    const nextAt = Math.max(due, skipped ? skipped.at + MONITOR_RETRY_MS : 0);
    return { ...(lastRunAt ? { lastRunAt } : {}), nextAt, ...(skipped ? { skipped } : {}) };
  }

  /**
   * 持续监控的定时器。每轮最多发起一个项目的复测，避免同时压多个预览；
   * 默认分支没有可用预览时记下原因，一小时后再试，不在每轮反复撞同一个错误。
   */
  startMonitor(deps: { projects: () => string[]; target: (projectId: string) => PerfTarget | { error: string } }, tickMs = MONITOR_TICK_MS): () => void {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try { await this.monitorTick(deps); } catch (error) { console.error('[perf] 持续监控轮次失败', error instanceof Error ? error.message : error); }
      finally { busy = false; }
    };
    const timer = setInterval(() => { void tick(); }, tickMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async monitorTick(deps: { projects: () => string[]; target: (projectId: string) => PerfTarget | { error: string } }): Promise<string | undefined> {
    for (const projectId of deps.projects()) {
      const view = await this.overview(projectId);
      if (!view.monitor?.enabled || this.jobs.get(projectId)?.state === 'running') continue;
      const status = await this.monitorStatus(projectId, view);
      if (!status?.nextAt || status.nextAt > this.now()) continue;
      const target = deps.target(projectId);
      const actor: PerfActor = { kind: 'cds', id: 'monitor', label: '定时监控' };
      try {
        if ('error' in target) throw new PerfInputError(400, 'no_target', target.error);
        await this.remeasure(projectId, { ...target, isDefault: true }, actor, { level: 4 });
        this.monitorAttempts.delete(projectId);
      } catch (error) {
        this.monitorAttempts.set(projectId, { at: this.now(), reason: error instanceof Error ? error.message : '复测没有启动' });
      }
      return projectId;
    }
    return undefined;
  }

  /** 页面展示用：上次汇总真实访问的时间、下次预计、最近一次没写出快照的原因。 */
  async trafficStatus(projectId: string, view?: PerfOverview): Promise<PerfTrafficStatus> {
    const overview = view ?? await this.overview(projectId);
    const lastAt = overview.snapshots.filter(s => s.source === 'traffic').at(-1)?.at;
    const skipped = this.trafficAttempts.get(projectId);
    const due = lastAt ? lastAt + TRAFFIC_WINDOW_HOURS * HOUR : this.now();
    const nextAt = Math.max(due, skipped ? skipped.at + TRAFFIC_TICK_MS : 0);
    return { ...(lastAt ? { lastAt } : {}), nextAt, ...(skipped ? { skipped } : {}) };
  }

  /**
   * 把默认分支上一段时间的真实访问汇成一份快照（L4，来源 traffic）。不发任何请求、不需要配置，
   * 每个项目默认就有。访问不够时不写快照，记下原因，一小时后再看。
   */
  async observeTraffic(projectId: string, source: PerfTrafficSource | { error: string }): Promise<{ snapshotId?: string; reason?: string }> {
    const skip = (reason: string) => { this.trafficAttempts.set(projectId, { at: this.now(), reason }); return { reason }; };
    if ('error' in source) return skip(source.error);
    const view = await this.overview(projectId);
    const lastAt = view.snapshots.filter(s => s.source === 'traffic').at(-1)?.at;
    const to = this.now();
    const from = Math.max(to - TRAFFIC_WINDOW_HOURS * HOUR, lastAt ?? 0);
    let records: TrafficRecord[];
    try { records = await source.read(new Date(from)); } catch (error) {
      return skip(`读取访问日志失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}`);
    }
    const hours = Math.max(1, Math.round((to - from) / HOUR));
    const summary = summarizeTraffic(records, hours, view.endpoints.map(e => ({ method: e.method, path: e.path })));
    if (!summary.measurements.length) {
      return skip(summary.requests
        ? `近 ${hours} 小时 ${source.branch} 上的接口访问太少（记录到 ${summary.requests} 次），每个接口至少要抽样到 5 次成功请求才计入`
        : `近 ${hours} 小时 ${source.branch} 上没有记录到接口访问`);
    }
    const snapshot: PerfSnapshot = {
      id: randomUUID().replace(/-/g, '').slice(0, 12), at: to,
      label: `真实访问 · ${source.branch} · 近 ${hours} 小时`, level: 4, source: 'traffic',
      actor: { kind: 'cds', id: 'traffic', label: 'CDS 真实访问' },
      branch: source.branch, window: { from, to }, measurements: summary.measurements,
    };
    await this.append(projectId, { type: 'snapshot', snapshot });
    this.trafficAttempts.delete(projectId);
    return { snapshotId: snapshot.id };
  }

  /** 真实访问汇总的定时器：启动两分钟后先看一轮，之后每小时看一次，到期的项目才汇总。 */
  startTrafficObserver(deps: { projects: () => string[]; source: (projectId: string) => PerfTrafficSource | { error: string } }, tickMs = TRAFFIC_TICK_MS): () => void {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try { await this.trafficTick(deps); } catch (error) { console.error('[perf] 真实访问汇总失败', error instanceof Error ? error.message : error); }
      finally { busy = false; }
    };
    const first = setTimeout(() => { void tick(); }, Math.min(tickMs, TRAFFIC_FIRST_TICK_MS));
    const timer = setInterval(() => { void tick(); }, tickMs);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  async trafficTick(deps: { projects: () => string[]; source: (projectId: string) => PerfTrafficSource | { error: string } }): Promise<string[]> {
    const done: string[] = [];
    for (const projectId of deps.projects()) {
      const status = await this.trafficStatus(projectId);
      if (status.nextAt > this.now()) continue;
      const result = await this.observeTraffic(projectId, deps.source(projectId));
      if (result.snapshotId) done.push(projectId);
    }
    return done;
  }

  job(projectId: string): PerfJob | undefined {
    const job = this.jobs.get(projectId);
    if (job && job.state !== 'running' && job.finishedAt !== undefined && this.now() - job.finishedAt > JOB_KEEP_MS) {
      this.jobs.delete(projectId);
      return undefined;
    }
    return job ? structuredClone(job) : undefined;
  }

  cancel(projectId: string): PerfJob | undefined {
    this.controllers.get(projectId)?.abort();
    return this.job(projectId);
  }

  /** 由 CDS 自己向分支预览请求可直接访问的 GET 接口，得到独立复测（L2）或发布后验证（L3）。 */
  async remeasure(projectId: string, target: PerfTarget, actor: PerfActor, options: { level?: PerfLevel } = {}): Promise<PerfJob> {
    const running = this.jobs.get(projectId);
    if (running?.state === 'running') throw new PerfInputError(409, 'busy', `已有一次复测在进行（${running.branch}，${running.done}/${running.total}）`);
    const view = await this.overview(projectId);
    const skipped: PerfJob['skipped'] = [];
    const plan: PlanItem[] = [];
    for (const e of view.endpoints) {
      if (e.method === 'PAGE' && !this.pageProbe) { skipped.push({ key: e.key, reason: '页面需浏览器实测，这台 CDS 没有可用的浏览器' }); continue; }
      if (e.method !== 'GET' && e.method !== 'PAGE') { skipped.push({ key: e.key, reason: '有副作用的请求不自动复测' }); continue; }
      const path = e.samplePath ?? e.path;
      if (/[{}:]/.test(path.split('?')[0].replace(/^\//, '')) && !e.samplePath) { skipped.push({ key: e.key, reason: '缺少带真实参数的 samplePath' }); continue; }
      if (!isSafePerfPath(path)) { skipped.push({ key: e.key, reason: '路径格式不符' }); continue; }
      if (plan.length >= MAX_ENDPOINTS) { skipped.push({ key: e.key, reason: `单次最多复测 ${MAX_ENDPOINTS} 个` }); continue; }
      plan.push({ key: e.key, method: e.method, path: e.path, url: new URL(path, target.baseUrl).toString() });
    }
    if (!plan.length) throw new PerfInputError(400, 'nothing', '没有可由 CDS 直接请求的接口。请在快照里补 samplePath，或先上传接口清单');
    const level: PerfLevel = options.level ?? (target.isDefault ? 3 : 2);
    const job: PerfJob = { id: randomUUID().replace(/-/g, '').slice(0, 12), projectId, branch: target.branch, startedAt: this.now(),
      state: 'running', total: plan.length, done: 0, skipped, actor };
    const controller = new AbortController();
    this.jobs.set(projectId, job);
    this.controllers.set(projectId, controller);
    void this.runJob(job, plan, target, level, controller.signal).finally(() => this.controllers.delete(projectId));
    return structuredClone(job);
  }

  private async runJob(job: PerfJob, plan: PlanItem[], target: PerfTarget, level: PerfLevel, signal: AbortSignal) {
    const measurements: PerfMeasurement[] = [];
    // 接口先测、页面后测，页面共用一个浏览器上下文（缓存已热，接近站内路由切换）。
    const ordered = [...plan.filter(p => p.method === 'GET'), ...plan.filter(p => p.method === 'PAGE')];
    let browser: Awaited<ReturnType<PerfPageProbe['open']>> | undefined;
    try {
      for (const item of ordered) {
        if (signal.aborted) break;
        job.current = item.key;
        const durations: number[] = [];
        let reason: string | undefined;
        if (item.method === 'PAGE') {
          try {
            browser ??= await this.pageProbe!.open({ headers: target.headers, signal });
            for (let i = 0; i <= PAGE_SAMPLE_COUNT && !signal.aborted; i++) {
              const result = await browser.measure(item.url);
              if (i === 0) continue;
              if (result.ms !== undefined) durations.push(Math.round(result.ms));
              else reason = result.reason ?? '页面没有完成加载';
            }
          } catch (error) {
            reason = error instanceof Error && error.message ? `浏览器未能打开页面：${error.message.slice(0, 120)}` : '浏览器未能打开页面';
          }
        } else {
          const statuses = new Map<number, number>();
          // 第一次请求预热连接与缓存，不计入。
          for (let i = 0; i <= SAMPLE_COUNT && !signal.aborted; i++) {
            const timeout = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
            const started = performance.now();
            let status = 0;
            try { status = (await this.fetcher(item.url, { headers: target.headers, signal: timeout })).status; } catch { status = 0; }
            const elapsed = performance.now() - started;
            if (i === 0) continue;
            statuses.set(status, (statuses.get(status) ?? 0) + 1);
            if (status >= 200 && status < 400) durations.push(Math.round(elapsed));
          }
          const top = [...statuses.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
          reason = probeFailureReason(top, Object.keys(target.headers).length > 0);
        }
        const total = item.method === 'PAGE' ? PAGE_SAMPLE_COUNT : SAMPLE_COUNT;
        const failed = total - durations.length;
        if (durations.length >= (item.method === 'PAGE' ? PAGE_MIN_OK : MIN_OK_SAMPLES)) {
          measurements.push({ key: item.key, method: item.method, path: item.path, traits: [], ...summarizeSamples(durations), ...(failed ? { failed } : {}) });
        } else {
          const note = reason ?? '有效样本不足';
          job.skipped.push({ key: item.key, reason: note });
          measurements.push({ key: item.key, method: item.method, path: item.path, traits: [], p50: 0, p75: 0, p95: 0, n: 0, failed: total, note });
        }
        job.done++;
      }
      if (signal.aborted) { job.state = 'cancelled'; job.message = '已停止，本次结果未写入'; return; }
      const snapshot: PerfSnapshot = {
        id: randomUUID().replace(/-/g, '').slice(0, 12), at: this.now(),
        label: level === 4 ? `持续监控 · ${target.branch}` : level === 3 ? `发布后验证 · ${target.branch}` : `CDS 复测 · ${target.branch}`,
        level, source: 'cds', actor: { kind: 'cds', id: 'cds', label: job.actor.kind === 'cds' ? `CDS ${job.actor.label}` : `CDS（${job.actor.label} 发起）` },
        branch: target.branch, ...(target.commitSha ? { commitSha: target.commitSha } : {}), measurements,
      };
      await this.append(job.projectId, { type: 'snapshot', snapshot });
      job.snapshotId = snapshot.id;
      job.state = 'done';
      const ok = measurements.filter(m => m.n > 0).length;
      job.message = `已复测 ${ok} 个接口${job.skipped.length ? `，${job.skipped.length} 个未能复测` : ''}`;
    } catch (error) {
      job.state = 'failed';
      job.message = error instanceof Error ? `复测结果未能保存：${error.message}` : '复测结果未能保存';
    } finally {
      // 先把结束时间记上再关浏览器：关浏览器要等，这期间来的轮询必须看到完整的终态，
      // 否则没有 finishedAt 的结束任务会被 job() 当成过期清掉，页面就丢了这次结果。
      job.current = undefined;
      job.finishedAt = this.now();
      await browser?.close().catch(() => {});
    }
  }
}

type PlanItem = { key: string; method: 'GET' | 'PAGE'; path: string; url: string };

async function defaultFetch(url: string, init: { headers: Record<string, string>; signal: AbortSignal }) {
  const res = await fetch(url, { method: 'GET', headers: { 'user-agent': 'cds-perf/1', [PERF_MARKER_HEADER]: '1', ...init.headers }, redirect: 'manual', signal: init.signal, cache: 'no-store' });
  // 读完正文，计时覆盖完整响应。
  await res.arrayBuffer().catch(() => undefined);
  return { status: res.status };
}

/** 解析 `Name: value` 形式的复测请求头，只接受单个合法头。 */
export function parsePerfProbeHeader(value: string | undefined): Record<string, string> {
  if (!value) return {};
  const idx = value.indexOf(':');
  if (idx < 1) return {};
  const name = value.slice(0, idx).trim();
  const val = value.slice(idx + 1).trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || !val || /[\r\n]/.test(val) || /^(host|cookie2?|content-length|transfer-encoding|connection)$/i.test(name)) return {};
  return { [name]: val };
}

/**
 * 接口复测没测到时写给人看的原因。已经带了 CDS_PERF_PROBE_HEADER 还被拒，是登录信息过期或复测账号权限不够，
 * 不能再叫人「去配置」——那会让人以为没配上，反复改同一个变量。
 */
export function probeFailureReason(status: number, hasProbeHeader: boolean): string {
  if (status === 401) return hasProbeHeader
    ? '登录信息被拒绝（HTTP 401），项目环境变量 CDS_PERF_PROBE_HEADER 里的登录凭据可能已过期，请更新'
    : '需要登录（HTTP 401），请在项目环境变量配置 CDS_PERF_PROBE_HEADER';
  if (status === 403) return hasProbeHeader
    ? '复测账号没有这个接口的权限（HTTP 403），需要的话给 CDS_PERF_PROBE_HEADER 对应的账号补上读权限'
    : '需要登录（HTTP 403），请在项目环境变量配置 CDS_PERF_PROBE_HEADER';
  return status === 0 ? '请求超时或无法连接' : `多数请求返回 HTTP ${status}`;
}

export const perfKey = endpointKey;
export const perfThreshold = (key: Parameters<typeof perfCategory>[0]) => perfCategory(key).thresholdMs;

/**
 * 项目默认分支的分支名。项目上存的是分支 ID（set-default 写入），早期数据可能存的是分支名，两种都认；
 * 只认属于本项目的分支，找不到返回 undefined。
 */
export function perfDefaultBranchName(state: {
  getDefaultBranchFor(projectId: string): string | null;
  getBranch(id: string): { branch: string; projectId?: string } | undefined;
  findBranchByProjectAndName(projectId: string, name: string): { branch: string } | undefined;
}, projectId: string): string | undefined {
  const value = state.getDefaultBranchFor(projectId);
  if (value) {
    const byId = state.getBranch(value);
    if (byId && (byId.projectId || 'default') === projectId) return byId.branch;
    const byName = state.findBranchByProjectAndName(projectId, value)?.branch;
    if (byName) return byName;
    // 设置的值在本项目里找不到（典型是项目没有自己的设置、读到的是早期全局默认分支，指向别的项目），
    // 按没设置处理，不让它把本项目的 main 挤出默认分支。
  }
  // 项目没有可用的默认分支设置时，按 Git 惯例认 main，其次 master；两者都没有就如实返回空，
  // 由调用方提示「请选择要复测的分支」，不拿按名字排第一的分支冒充默认分支。
  for (const name of PERF_CONVENTIONAL_DEFAULT_BRANCHES) {
    const found = state.findBranchByProjectAndName(projectId, name)?.branch;
    if (found) return found;
  }
  return undefined;
}

/** 项目未设置默认分支时，按顺序认作默认分支的名字。 */
export const PERF_CONVENTIONAL_DEFAULT_BRANCHES = ['main', 'master'] as const;
