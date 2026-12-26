/**
 * 持续优化 · 计时。CDS 转发的每一条请求都在这里归到接口、并进直方图，不抽样、不落原始请求。
 * 内存里攒 30 秒合并写一次，所以访问再多，写库次数也只跟接口数有关。
 */
import { NOW_SAMPLES, bucketOf, emptyStat, parsePageReport, requestTarget, type Sample, type SpeedKind, type SpeedStat } from '../shared/speed.js';
import type { HttpLogRecord } from './http-log-store.js';

export interface SpeedRow extends SpeedStat {
  /** 小时起点（毫秒）。 */
  hour: number;
  branchId: string;
  key: string;
  kind?: SpeedKind;
  /** 最近几次访问，由旧到新，用来看「现在」。 */
  last: Sample[];
}
export interface SpeedSink { write(rows: SpeedRow[]): Promise<void> }

const FLUSH_MS = 30_000;
const MAX_ROWS = 6000;
/** 一个分支最多记这么多个接口，防止扫描器用随机路径撑爆。 */
const MAX_KEYS_PER_BRANCH = 400;
const MAX_REPORTS_PER_MINUTE = 120;
const HOUR = 3_600_000;

const header = (headers: Record<string, unknown> | undefined, name: string): string => {
  const v = headers?.[name];
  return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
};

export class SpeedRecorder {
  private rows = new Map<string, SpeedRow>();
  private keys = new Map<string, Set<string>>();
  private reports = new Map<string, { minute: number; n: number }>();
  private timer: NodeJS.Timeout;
  private flushing: Promise<void> = Promise.resolve();
  private warnedAt = 0;
  private keysHour = 0;

  constructor(private readonly sink: SpeedSink, private readonly now = Date.now) {
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  observe(r: Pick<HttpLogRecord, 'layer' | 'method' | 'path' | 'status' | 'durationMs' | 'branchId'> & Partial<Pick<HttpLogRecord, 'requestKind' | 'request' | 'response'>>): void {
    if (!r.branchId || (r.layer !== 'forwarder' && r.layer !== 'master-proxy') || !(r.durationMs >= 0)) return;
    const agent = header(r.request?.headers, 'user-agent');
    const probe = /^(?:cds-uptime-monitor|CDS-Preview-Canary)/i.test(agent);
    const target = requestTarget({ method: r.method, path: r.path, status: r.status, type: header(r.response?.headers, 'content-type'),
      sent: header(r.request?.headers, 'content-type'), probe, streaming: r.requestKind === 'sse' || (r.requestKind === 'polling' && !probe) });
    if (!target) return;
    const row = this.row(r.branchId, target.key);
    if (!row) return;
    if (!target.ok) { row.err++; return; }
    row.kind = target.kind;
    this.time(row, r.durationMs);
    row.bytes += r.response?.bodyBytes ?? 0;
  }

  /** 浏览器上报的一次页面打开。返回是否收下。 */
  page(branchId: string, raw: unknown): boolean {
    const report = parsePageReport(raw);
    if (!report) return false;
    const minute = Math.floor(this.now() / 60_000);
    const quota = this.reports.get(branchId);
    if (quota?.minute === minute && quota.n >= MAX_REPORTS_PER_MINUTE) return false;
    this.reports.set(branchId, { minute, n: quota?.minute === minute ? quota.n + 1 : 1 });
    const row = this.row(branchId, report.key);
    if (!row) return false;
    row.kind = 'page';
    this.time(row, report.ms);
    row.ttfb += report.ttfb; row.kb += report.kb; row.reqs += report.reqs;
    return true;
  }

  private time(row: SpeedRow, ms: number): void {
    row.n++;
    const b = bucketOf(ms);
    row.h[b] = (row.h[b] ?? 0) + 1;
    row.last.push([this.now(), Math.round(ms)]);
    if (row.last.length > NOW_SAMPLES) row.last.shift();
  }

  private row(branchId: string, key: string): SpeedRow | null {
    const hour = Math.floor(this.now() / HOUR) * HOUR;
    const id = `${hour}|${branchId}|${key}`;
    const found = this.rows.get(id);
    if (found) return found;
    if (hour - this.keysHour >= 24 * HOUR) { this.keys.clear(); this.keysHour = hour; }
    let known = this.keys.get(branchId);
    if (!known) { known = new Set(); this.keys.set(branchId, known); }
    if (!known.has(key) && known.size >= MAX_KEYS_PER_BRANCH) return null;
    if (this.rows.size >= MAX_ROWS) return null;
    known.add(key);
    const row: SpeedRow = { hour, branchId, key, ...emptyStat(), last: [] };
    this.rows.set(id, row);
    return row;
  }

  /** 写失败时把这批并回内存，下次再写；内存有上限，长时间写不进去只丢新接口。 */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (!this.rows.size) return;
      const batch = this.rows;
      this.rows = new Map();
      try { await this.sink.write([...batch.values()]); } catch (error) {
        for (const [id, old] of batch) {
          const cur = this.rows.get(id);
          if (!cur) { this.rows.set(id, old); continue; }
          for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) cur[k] += old[k];
          for (const [b, c] of Object.entries(old.h)) cur.h[b] = (cur.h[b] ?? 0) + c;
          cur.last = [...old.last, ...cur.last].slice(-NOW_SAMPLES);
          cur.kind ??= old.kind;
        }
        if (this.now() - this.warnedAt > 600_000) {
          this.warnedAt = this.now();
          console.warn(`[speed] 接口耗时暂时写不进数据库，已留在内存等下次重试：${error instanceof Error ? error.name : 'error'}`);
        }
      }
    });
    return this.flushing;
  }

  async close(write = true): Promise<void> {
    clearInterval(this.timer);
    if (write) await this.flush();
  }
}
