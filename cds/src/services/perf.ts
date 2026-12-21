import { randomUUID } from 'node:crypto';
import {
  buildPerfOverview, endpointKey, isPerfCategory, isSafePerfPath, perfCategory, readPerfSnapshotInput, summarizeSamples, toMeasurement,
  type PerfEvent, type PerfLevel, type PerfMeasurement, type PerfOverview, type PerfRuling, type PerfSnapshot,
} from '../shared/perf.js';
import type { ProjectRevisionStore } from './project-revision-store.js';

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
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ENDPOINTS = 80;
const JOB_KEEP_MS = 30 * 60_000;

export class PerfService {
  private readonly cache = new Map<string, PerfCommit[]>();
  private readonly loading = new Map<string, Promise<PerfCommit[]>>();
  private readonly jobs = new Map<string, PerfJob>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly store: ProjectRevisionStore<PerfCommit>,
    private readonly fetcher: PerfFetch = defaultFetch,
    private readonly now: () => number = Date.now,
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

  job(projectId: string): PerfJob | undefined {
    const job = this.jobs.get(projectId);
    if (job && job.state !== 'running' && this.now() - (job.finishedAt ?? 0) > JOB_KEEP_MS) {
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
  async remeasure(projectId: string, target: PerfTarget, actor: PerfActor): Promise<PerfJob> {
    const running = this.jobs.get(projectId);
    if (running?.state === 'running') throw new PerfInputError(409, 'busy', `已有一次复测在进行（${running.branch}，${running.done}/${running.total}）`);
    const view = await this.overview(projectId);
    const skipped: PerfJob['skipped'] = [];
    const plan: { key: string; method: 'GET'; path: string; url: string }[] = [];
    for (const e of view.endpoints) {
      if (e.method === 'PAGE') { skipped.push({ key: e.key, reason: '页面需浏览器实测' }); continue; }
      if (e.method !== 'GET') { skipped.push({ key: e.key, reason: '有副作用的请求不自动复测' }); continue; }
      const path = e.samplePath ?? e.path;
      if (/[{}:]/.test(path.split('?')[0].replace(/^\//, '')) && !e.samplePath) { skipped.push({ key: e.key, reason: '缺少带真实参数的 samplePath' }); continue; }
      if (!isSafePerfPath(path)) { skipped.push({ key: e.key, reason: '路径格式不符' }); continue; }
      if (plan.length >= MAX_ENDPOINTS) { skipped.push({ key: e.key, reason: `单次最多复测 ${MAX_ENDPOINTS} 个` }); continue; }
      plan.push({ key: e.key, method: 'GET', path: e.path, url: new URL(path, target.baseUrl).toString() });
    }
    if (!plan.length) throw new PerfInputError(400, 'nothing', '没有可由 CDS 直接请求的 GET 接口。请在快照里补 samplePath，或先上传接口清单');
    const job: PerfJob = { id: randomUUID().replace(/-/g, '').slice(0, 12), projectId, branch: target.branch, startedAt: this.now(),
      state: 'running', total: plan.length, done: 0, skipped, actor };
    const controller = new AbortController();
    this.jobs.set(projectId, job);
    this.controllers.set(projectId, controller);
    void this.runJob(job, plan, target, controller.signal).finally(() => this.controllers.delete(projectId));
    return structuredClone(job);
  }

  private async runJob(job: PerfJob, plan: { key: string; method: 'GET'; path: string; url: string }[], target: PerfTarget, signal: AbortSignal) {
    const measurements: PerfMeasurement[] = [];
    try {
      for (const item of plan) {
        if (signal.aborted) break;
        job.current = item.key;
        const durations: number[] = [];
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
        const failed = SAMPLE_COUNT - durations.length;
        if (durations.length >= MIN_OK_SAMPLES) {
          measurements.push({ key: item.key, method: 'GET', path: item.path, traits: [], ...summarizeSamples(durations), ...(failed ? { failed } : {}) });
        } else {
          const top = [...statuses.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
          const reason = top === 401 || top === 403 ? `需要登录（HTTP ${top}），请在项目环境变量配置 CDS_PERF_PROBE_HEADER`
            : top === 0 ? '请求超时或无法连接' : `多数请求返回 HTTP ${top}`;
          job.skipped.push({ key: item.key, reason });
          measurements.push({ key: item.key, method: 'GET', path: item.path, traits: [], p50: 0, p75: 0, p95: 0, n: 0, failed: SAMPLE_COUNT, note: reason });
        }
        job.done++;
      }
      if (signal.aborted) { job.state = 'cancelled'; job.message = '已停止，本次结果未写入'; return; }
      const level: PerfLevel = target.isDefault ? 3 : 2;
      const snapshot: PerfSnapshot = {
        id: randomUUID().replace(/-/g, '').slice(0, 12), at: this.now(),
        label: target.isDefault ? `发布后验证 · ${target.branch}` : `CDS 复测 · ${target.branch}`,
        level, source: 'cds', actor: { kind: 'cds', id: 'cds', label: `CDS（${job.actor.label} 发起）` },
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
      job.current = undefined;
      job.finishedAt = this.now();
    }
  }
}

async function defaultFetch(url: string, init: { headers: Record<string, string>; signal: AbortSignal }) {
  const res = await fetch(url, { method: 'GET', headers: { 'user-agent': 'cds-perf/1', ...init.headers }, redirect: 'manual', signal: init.signal, cache: 'no-store' });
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

export const perfKey = endpointKey;
export const perfThreshold = (key: Parameters<typeof perfCategory>[0]) => perfCategory(key).thresholdMs;
