/**
 * 持续优化 · 计时。CDS 转发的每一条请求都在这里归到接口、并进直方图，不抽样、不落原始请求。
 * 内存里攒 30 秒合并写一次，所以访问再多，写库次数也只跟接口数有关。
 */
import { NOW_SAMPLES, dayStart, bucketOf, emptyStat, parsePageReport, requestTarget, siteKey, type Sample, type SpeedKind, type SpeedStat } from '../shared/speed.js';
import type { HttpLogRecord } from './http-log-store.js';
import { SELF_PROJECT_ID } from './self-monitoring-bootstrap.js';

export interface SpeedRow extends SpeedStat {
  /** 哪一天（北京时间零点，毫秒）。 */
  day: number;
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
/** 所有分支合计每天最多记这么多个接口。读写量由它封顶，和访问量无关。 */
const MAX_KEYS = 10_000;
const MAX_REPORTS_PER_MINUTE = 120;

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
  private keysDay = 0;
  private keyCount = 0;

  constructor(private readonly sink: SpeedSink, private readonly now = Date.now) {
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  observe(r: Pick<HttpLogRecord, 'layer' | 'method' | 'path' | 'status' | 'durationMs' | 'branchId'> & Partial<Pick<HttpLogRecord, 'requestKind' | 'request' | 'response'>> & { site?: string }): void {
    // CDS 自己的页面和接口也记，归到「CDS 自身」这个项目。
    const branchId = r.layer === 'master' ? SELF_PROJECT_ID : r.layer === 'forwarder' || r.layer === 'master-proxy' ? r.branchId : null;
    // 部署和容器操作按分钟计，有自己的进度页，不当接口比快慢。
    if (!branchId || !(r.durationMs >= 0) || r.requestKind === 'deploy' || r.requestKind === 'container-op') return;
    const agent = header(r.request?.headers, 'user-agent');
    const probe = /^(?:cds-uptime-monitor|CDS-Preview-Canary)/i.test(agent);
    const target = requestTarget({ method: r.method, path: r.path, status: r.status, type: header(r.response?.headers, 'content-type'),
      sent: header(r.request?.headers, 'content-type'), probe, streaming: r.requestKind === 'sse' || (r.requestKind === 'polling' && !probe) });
    if (!target) return;
    const row = this.row(branchId, siteKey(r.site, target.key));
    if (!row) return;
    if (!target.ok) { row.err++; return; }
    row.kind = target.kind;
    this.time(row, r.durationMs);
    row.bytes += r.response?.bodyBytes ?? 0;
  }

  /** 浏览器上报的一次页面打开。返回是否收下。 */
  page(branchId: string, raw: unknown, site?: string): boolean {
    const report = parsePageReport(raw);
    if (!report) return false;
    const minute = Math.floor(this.now() / 60_000);
    if (this.reports.size > 500) {
      for (const [id, q] of this.reports) if (q.minute !== minute) this.reports.delete(id);
    }
    const quota = this.reports.get(branchId);
    if (quota?.minute === minute && quota.n >= MAX_REPORTS_PER_MINUTE) return false;
    this.reports.set(branchId, { minute, n: quota?.minute === minute ? quota.n + 1 : 1 });
    const row = this.row(branchId, siteKey(site, report.key));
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
    const day = dayStart(this.now());
    const id = `${day}|${branchId}|${key}`;
    const found = this.rows.get(id);
    if (found) return found;
    if (day !== this.keysDay) { this.keys.clear(); this.keyCount = 0; this.keysDay = day; }
    let known = this.keys.get(branchId);
    if (!known) { known = new Set(); this.keys.set(branchId, known); }
    if (this.rows.size >= MAX_ROWS) return null;
    if (!known.has(key)) {
      if (known.size >= MAX_KEYS_PER_BRANCH || this.keyCount >= MAX_KEYS) return null;
      known.add(key); this.keyCount++;
    }
    const row: SpeedRow = { day, branchId, key, ...emptyStat(), last: [] };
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
          if (!cur) { if (this.rows.size < MAX_ROWS) this.rows.set(id, old); continue; }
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
