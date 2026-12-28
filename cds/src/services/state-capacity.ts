import type { ServerEventLogSink } from './server-event-log-store.js';
import type { UptimeAlertEventData, UptimeAlertEventType } from './uptime-monitor.js';

const MiB = 1024 ** 2;
const DAY = 86_400_000;
const INTERVAL = 15 * 60_000;
const SCOPES = ['global', 'projects', 'branches', 'deploymentRuns', 'deploymentVersions', 'acceptanceTasks'] as const;
export type CapacityScope = typeof SCOPES[number];
export interface CapacityRow { _id: string; bytes: number }
export type CapacityReader = (scope: CapacityScope, after: string | undefined, limit: number) => Promise<CapacityRow[]>;
type Sample = { bytes: number; at: number; daily?: number };
type Status = 'unknown' | 'warning' | 'critical' | 'ok';
export type CapacityAlert = Omit<UptimeAlertEventData, 'probeKind'> & { storage?: Status };
type Send = (type: UptimeAlertEventType, data: CapacityAlert) => Promise<void>;

/** Independent periodic observation. Never called by load(), save() or flush(). */
export class StateCapacity {
  private readonly samples = new Map<string, Sample>();
  // A large sequential scan can evict every normal sample before the next
  // sweep. Keep first high readings separately until a second observation.
  private readonly highReadings = new Set<string>();
  private readonly alerts = new Map<string, Status>();
  private readonly cursors = new Map<CapacityScope, string>();
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(private readonly read: CapacityReader, private readonly events: ServerEventLogSink | null,
    private readonly send: Send, private readonly now = Date.now) {}

  start() {
    this.timer = setInterval(() => void this.poll(), INTERVAL);
    this.timer.unref();
    void this.poll();
  }

  stop() { clearInterval(this.timer); this.stopped = true; }

  private report(key: string, status: Status, message: string) {
    if (this.stopped || status === (this.alerts.get(key) ?? 'ok')) return;
    if (status === 'ok') this.alerts.delete(key);
    else {
      this.alerts.set(key, status);
      if (this.alerts.size > 8192) this.alerts.delete(this.alerts.keys().next().value!);
    }
    const targetId = 'cds-storage/' + key;
    const recovered = status === 'ok';
    const detectedAt = new Date(this.now()).toISOString();
    const severity = recovered ? 'info' : status === 'critical' ? 'error' : 'warn';
    try {
      this.events?.record({ category: 'system', source: 'state-capacity', action: 'storage.' + status,
        severity, message, details: { targetId, detectedAt } });
    } catch { console.warn('[state] storage event log unavailable'); }
    // The normal monitor dispatcher applies configured delivery and reporting rules.
    void Promise.resolve().then(() => this.send(recovered ? 'uptime.target.recovered' : 'uptime.target.down', {
      storage: status, targetId, detectedAt, targetName: 'CDS 存储 ' + key, projectId: '__self__', branchId: '',
      message, source: 'custom', urgency: severity === 'error' ? 'urgent' : 'normal',
      assessment: key.startsWith('sample/') ? 'observation-unavailable' : 'check-failed',
      consecutiveFailures: recovered ? 0 : 1,
    })).catch(() => console.warn('[state] storage alert delivery unavailable'));
  }

  // A successful sample of the last *stored* value cannot clear an uncommitted write.
  cleanupResult(owner: string, failed: boolean) {
    this.report('retired/' + owner.slice(0, 128), failed ? 'warning' : 'ok', failed
      ? '旧数据分块清理未完成。下次保存时将重试，请检查存储可用性。' : '旧数据分块已清理。');
  }

  historyUnavailable(id: string) {
    this.report('history/' + id.slice(0, 128), 'critical', '项目历史不完整，已暂停该项目写入。请核对历史集合与备份。');
  }

  writeResult(owner: string, rejected: boolean) {
    const key = 'write/' + owner.slice(0, 128);
    this.report(key, rejected ? 'critical' : 'ok', rejected
      ? 'MongoDB 拒绝超限文档，请核对该范围尚未保存的变更。' : '超限范围已重新保存。');
  }

  private observe(scope: CapacityScope, row: CapacityRow, at: number) {
    const key = scope + '/' + row._id;
    const last = this.samples.get(key);
    const bytes = row.bytes;
    const daily = last && at > last.at && at - last.at <= DAY
      ? (bytes - last.bytes) * DAY / (at - last.at) : undefined;
    // Require two rising intervals before extrapolating a single document.
    const speed = Math.min(daily ?? 0, last?.daily ?? 0);
    const days = speed > 0 ? (16 * MiB - bytes) / speed : Infinity;
    const repeat = this.highReadings.delete(key);
    // Under widespread pressure prefer an early warning over losing evidence.
    const high = bytes >= 12 * MiB && (repeat || this.alerts.has(key) || this.highReadings.size >= 2048);
    if (bytes >= 12 * MiB && bytes < 14 * MiB && !high) this.highReadings.add(key);
    const status = bytes >= 14 * MiB ? 'critical' : high || days <= 7 ? 'warning' : 'ok';
    const forecast = days <= 7 ? '，按近期增速预计 ' + days.toFixed(1) + ' 天达到 16 MiB' : '';
    this.report(key, status, '文档占用 ' + (bytes / MiB).toFixed(2) + ' MiB' + forecast
      + (status === 'ok' ? '，已恢复到预警线内。' : '，请检查增长来源及保留策略。'));
    this.samples.delete(key);
    this.samples.set(key, { bytes, at, daily });
    if (this.samples.size > 8192) this.samples.delete(this.samples.keys().next().value!);
  }

  async poll() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const at = this.now();
      for (const [key, sample] of this.samples) {
        if (at - sample.at > DAY) this.samples.delete(key);
      }
      for (const scope of SCOPES) {
        const key = 'sample/' + scope;
        const sizes: number[] = [];
        try {
          let after = this.cursors.get(scope);
          for (let page = 0; page < 8; page++) {
            if (this.stopped) return;
            const batch = await this.read(scope, after, 32);
            if (this.stopped) return;
            if (!batch.length && scope === 'global') throw new Error('missing global sample');
            for (const row of batch) {
              if (typeof row._id !== 'string' || !Number.isSafeInteger(row.bytes) || row.bytes < 1) throw new Error('invalid sample');
              sizes.push(row.bytes);
              this.observe(scope, row, at);
            }
            if (batch.length < 32) { this.cursors.delete(scope); break; }
            after = batch.at(-1)!._id;
            this.cursors.set(scope, after);
          }
          sizes.sort((a, b) => a - b);
          this.events?.record({ category: 'system', severity: 'info', source: 'state-capacity', action: 'storage.sample',
            details: { scope, count: sizes.length, maxBytes: sizes.at(-1), p95Bytes: sizes[Math.ceil(sizes.length * .95) - 1],
              complete: !this.cursors.has(scope) } });
          this.report(key, 'ok', '已重新获得存储容量样本。');
        } catch {
          this.report(key, 'unknown', '文档容量采样未完成，当前风险未知。请检查数据库连接与采样耗时。');
        }
      }
    } finally { this.running = false; }
  }
}
