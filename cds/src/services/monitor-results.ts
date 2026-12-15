import { readFinalWindow, type WindowCursor } from './monitor-window.js';
import { createHash } from 'node:crypto';
import { discoverMonitors, flattenChecks, plainLabel } from './monitor-discovery.js';
import { recordImpact, failedRequest, type ImpactCursor } from './result-impact.js';
import { resultTitle, resultReasons, type ResultReason, type ResultIncident, type ResultBlock, type ResultReading } from '../shared/monitor-result.js';

/** 仅测试接收端。业务钩子无法决定探测地址、租户、环境、优先级或投递通道。 */
export interface ResultSource {
  id: string;
  projectId: string;
  environment: ResultReading['environment'];
  name: string;
  url: string;
  intervalSeconds: number;
  kind: 'results' | 'heartbeat';
  keyTasks: string[];
}

export interface FinalResult {
  seq: number;
  id: string;
  at: number; // Unix 秒
  final: true;
  outcome: 'delivered' | 'failed';
  route: 'primary' | 'backup' | 'business';
  code?: number;
  block?: ResultBlock;
  reason?: ResultReason;
  userKey?: string; // 业务侧提供的匿名、稳定标识，不能使用真实姓名或联系方式。
}

interface Cursor extends ImpactCursor {
  row: ResultReading;
  seq: number;
  recent: [string, number][];
  failures: number[];
  open: boolean;
  successes: number;
  window?: WindowCursor;
}
export type SourceState = { tasks: Cursor[]; incidents?: ResultIncident[]; samples: number; lastPollAt: number };
export type Receipt = NonNullable<ResultReading['event']> & Pick<ResultReading, 'projectId' | 'environment' | 'priority'>;

const windowMs = 300_000;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
export const sourceKey = (source: ResultSource) => hash(JSON.stringify([source.projectId, source.environment, source.id, source.url, source.kind]));
const taskKey = (source: ResultSource, component: string) => hash(JSON.stringify([sourceKey(source), component]));

function isFinal(r: FinalResult, now: number): boolean {
  return !!r && Number.isSafeInteger(r.seq) && r.seq > 0 && r.final === true
    && typeof r.id === 'string' && !!r.id.trim() && r.id.length <= 200
    && Number.isFinite(r.at) && r.at > 0 && r.at * 1000 <= now + 5000
    && ['delivered', 'failed'].includes(r.outcome) && ['primary', 'backup', 'business'].includes(r.route)
    && (r.code === undefined || (Number.isInteger(r.code) && r.code >= 100 && r.code <= 599))
    && (r.block === undefined || (r.outcome === 'failed' && ['billing', 'quota', 'rate_block', 'payment', 'overdue'].includes(r.block)));
}

function resetStreak(c: Cursor): void {
  c.failures = [];
  c.pending = [];
  c.successes = 0;
}

/** 仅最终交付参与计数。重读、重试、序号缺口和旧记录都不能凑出连续失败。 */
function consume(c: Cursor, batch: FinalResult[], now: number, receipts: Receipt[], incidents: ResultIncident[]): void {
  const row = c.row;
  if (batch.length > 2000 || !batch.every(r => isFinal(r, now))) {
    row.gap = '本次结果缺少有效序号、时间或最终交付状态';
    return;
  }
  const ordered = [...batch].sort((a, b) => a.seq - b.seq);
  if (ordered.some((r, i) => i && r.seq === ordered[i - 1].seq)) {
    row.gap = '本次结果有重复序号，等待来源修正';
    return;
  }
  c.recent = c.recent.filter(([, at]) => at >= now - windowMs);
  const seen = new Set(c.recent.map(([id]) => id));
  const priorFailures = new Set(c.affected?.map(f => f.id));
  for (const r of ordered) {
    if (r.seq <= c.seq) continue;
    if (c.seq && r.seq !== c.seq + 1) {
      resetStreak(c);
      row.gap = '部分结果缺失，已重新计算连续次数';
    }
    c.seq = r.seq;
    const at = r.at * 1000;
    if (at < now - windowMs || (row.lastAt && at < row.lastAt)) {
      row.gap = '收到过期或乱序记录，等待新的业务结果';
      resetStreak(c);
      continue;
    }
    const id = hash(r.id);
    if (seen.has(id) || (c.incidentId && priorFailures.has(id))) continue;
    if (seen.size >= 5000) {
      row.gap = '结果超过当前处理上限，暂缓判定';
      resetStreak(c);
      break;
    }
    seen.add(id);
    c.recent.push([id, at]);
    if (row.lastAt && at - row.lastAt > windowMs) resetStreak(c);
    row.lastAt = at;
    row.businessOnly = r.route === 'business';
    row.code = r.code;
    row.reason = r.outcome === 'failed' && r.reason && resultReasons.includes(r.reason) ? r.reason : undefined;
    row.recent = [...(row.recent ?? []), { at, outcome: r.outcome, route: r.route, code: r.code }].slice(-4);
    let change: 'failed' | 'recovered' | undefined;
    if (r.outcome === 'failed') {
      c.successes = 0;
      c.failures = c.failures.filter(t => t >= at - windowMs);
      c.failures.push(at);
      row.consecutive = c.failures.length;
      if (!c.open && (r.block || row.consecutive >= 3)) {
        c.open = true;
        change = 'failed';
      }
      row.block = r.block;
      row.state = c.open ? 'failed' : 'watch';
    } else {
      c.failures = [];
      row.consecutive = 0;
      row.block = undefined;
      row.lastSuccessAt = at;
      if (r.route === 'backup') {
        c.successes = 0;
        row.state = 'backup';
      } else if (c.open) {
        if (++c.successes >= 2) {
          c.open = false;
          row.state = change = 'recovered';
        } else row.state = 'verifying';
      } else row.state = 'delivered';
    }
    if (change) {
      row.event = { id: hash([row.id, r.seq, at, id].join('/')), at: now, state: change, title: resultTitle(row) };
    }
    recordImpact(c, row, incidents, r.outcome === 'failed' ? failedRequest(row.id, id, at, r.userKey) : undefined, change);
    if (change === 'recovered') priorFailures.clear();
    if (change && row.event) {
      receipts.push({ ...row.event, projectId: row.projectId, environment: row.environment, priority: row.priority });
    }
  }
}

/** 在同一轮一次性提交所有游标和隔离回执。没有声明、读取失败均保留上一次业务结论。 */
export function observe(source: ResultSource, previous: SourceState | undefined, doc: unknown, now: number, error?: string) {
  const receipts: Receipt[] = [];
  const incidents = previous?.incidents ?? [];
  const tasks = new Map((previous?.tasks ?? []).map(c => [c.row.id, c]));
  const touched = new Set<string>();
  function touch(component: string, name: string) {
    const id = taskKey(source, component);
    const c = tasks.get(id) ?? {
      seq: 0, recent: [], failures: [], open: false, successes: 0,
      row: { id, projectId: source.projectId, environment: source.environment, state: 'waiting', consecutive: 0 } as ResultReading,
    };
    Object.assign(c.row, {
      name, checkedAt: now, nextAt: now + source.intervalSeconds * 1000,
      priority: source.keyTasks.includes(component) ? 'key' : 'routine', gap: undefined,
    });
    tasks.set(id, c);
    touched.add(id);
    return c;
  }
  if (source.kind === 'heartbeat') {
    const c = touch('heartbeat', source.name);
    if (!error && (doc as { ok?: unknown } | null)?.ok === true) {
      c.row.lastSuccessAt = c.row.lastAt = now;
      c.row.state = 'delivered';
    } else c.row.gap = error || '入口没有返回预期的健康确认';
  } else if (!error) {
    const checks = flattenChecks(doc);
    const byId = new Map(checks);
    const { monitors, rejected } = discoverMonitors(doc, source.url);
    const invalid = new Set(rejected.map(r => r.componentId));
    const components = new Set<string>();
    for (const [id] of checks) {
      if (components.has(id)) invalid.add(id);
      components.add(id);
    }
    for (const item of monitors) {
      const check = byId.get(item.componentId);
      const results = check?.finalResults;
      const window = check?.finalWindow;
      if ((results === undefined && window === undefined) || invalid.has(item.componentId) || item.environment === 'production') continue;
      if (!plainLabel(item.name) || (tasks.size >= 100 && !tasks.has(taskKey(source, item.componentId)))) continue;
      const c = touch(item.componentId, item.name);
      c.row.guidance = item.guidance;
      if (window !== undefined) {
        const next = results === undefined && (!c.seq || c.window) && readFinalWindow(window, c.window, c.seq, now, isFinal);
        if (!next) {
          c.row.gap = '任务记录重复、过期或不完整，等待重新读取';
          continue;
        }
        c.window = next.cursor;
        if (next.reset) resetStreak(c);
        if (next.changed) c.row.gap = '历史交付记录有变化，已重新计算连续次数';
        consume(c, next.batch, now, receipts, incidents);
      } else if (Array.isArray(results) && !c.window) consume(c, results, now, receipts, incidents);
      else c.row.gap = '没有读到逐笔结果列表';
    }
  }
  if (touched.size) tasks.delete(taskKey(source, ''));
  if (!tasks.size || tasks.has(taskKey(source, ''))) {
    touch('', source.name).row.gap = error || '尚未发现有效的逐笔结果声明';
  }
  for (const c of tasks.values()) {
    if (!touched.has(c.row.id)) {
      c.row.gap = error || '本轮没有读到这项业务声明';
      c.row.checkedAt = now;
      c.row.nextAt = now + source.intervalSeconds * 1000;
    }
  }
  // 活跃故障始终保留。旧链接过期后明确报缺失，不借用同一任务最近的事件。
  const retained = incidents.filter(item => !item.recovery)
    .concat(incidents.filter(item => item.recovery).sort((a, b) => a.recovery!.at - b.recovery!.at).slice(-50));
  return { state: { incidents: retained, samples: (previous?.samples ?? 0) + 1, lastPollAt: now, tasks: [...tasks.values()] }, receipts };
}
