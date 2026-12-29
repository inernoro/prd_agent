import { ExpiringReadCache } from './expiring-read-cache.js';
import * as os from 'node:os';
import { MongoClient, type Db } from 'mongodb';
import type { CdsState } from '../types.js';
import { selfUpdateCompletionAt } from './state.js';
import { collectOperationLoad } from './operation-hotspots.js';
import { collectServiceLoad } from './resource-usage-sampler.js';
import { getEventLoopLag } from './event-loop-lag.js';
import { buildGateStatus } from './build-gate.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { collectMemoryStarts, type MemoryFrame, type MemoryHistory, type MemoryPeriod } from './memory-progress.js';
import { deploymentPhaseBudget } from './deployment-phase-budget.js';
import type { SignalSampler } from './ops-signals.js';
import { signalKeys, minSignals, type OpsSignals, opsPeriods, pageLabels, type OpsBucket, type OpsEvent, type OpsEvents,
  type OpsPeriod, type OpsPoint, type OpsTrend, type OpsVisit, type OpsVisits } from '../shared/ops-history.js';

const minute = 60_000;
const day = 1440 * minute;
const maxEvents = 2500;
const maxVisits = 4000;
const hex = (value?: string) => value && /^[a-f0-9]{7,40}$/i.test(value) ? value.toLowerCase() : undefined;
const ms = (time?: string) => Date.parse(time || '');
const rounded = (n: number) => Math.round(n * 10) / 10;

export function operationEvents(state: Readonly<CdsState>, now: number): OpsEvent[] {
  const rows: OpsEvent[] = [];
  const inRange = (at: number) => at <= now && at >= now - 30 * day;
  const project = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined;
  for (const run of Object.values(state.deploymentRuns || {})) {
    const at = ms(run.startedAt);
    if (!inRange(at)) continue;
    const end = ms(run.finishedAt);
    const id = 'deploy-' + run.id;
    const meta = { sha: hex(run.commitSha), project: project(run.projectId) };
    rows.push({ ...meta, kind: 'deploy', id, at, end: end >= at ? end : undefined,
      status: run.status === 'failed' ? 'failed' : run.status === 'cancelled' ? 'cancelled'
        : run.status === 'running' && end >= at ? 'ok' : end >= at ? 'unknown' : 'active' });
    // A build phase is a marker only. It can reuse an image and is not an independent build duration.
    const phase = run.events?.find(e => e.phase === 'build' && ms(e.at) >= at);
    if (phase && inRange(ms(phase.at))) rows.push({ ...meta, kind: 'build', id: 'build-' + run.id,
      at: ms(phase.at), status: phase.level === 'error' ? 'failed' : 'unknown' });
  }
  for (const run of Object.values(state.releaseRuns || {})) {
    const at = ms(run.startedAt);
    if (!inRange(at)) continue;
    const end = ms(run.finishedAt);
    rows.push({ kind: 'release', id: 'release-' + run.releaseId, at, end: end >= at ? end : undefined,
      project: project(run.projectId), sha: hex(run.commitSha),
      status: run.status === 'success' ? 'ok' : run.status === 'rollback_success' ? 'rollback'
        : run.status.endsWith('failed') ? 'failed' : 'active' });
  }
  for (const change of state.selfUpdateHistory || []) {
    if (change.updateMode === 'noOp' || change.updateMode === 'doc-only') continue;
    const stamp = ms(change.ts);
    if (!inRange(stamp)) continue;
    const ready = ms(selfUpdateCompletionAt(change));
    const start = ms(change.startedAt);
    const at = change.timingVersion === 2 && start <= stamp && stamp-start===change.durationMs ? start : stamp;
    const sha = hex(change.toSha), from = hex(change.fromSha);
    const effective = ready >= stamp && ready <= now && sha && from &&
      !sha.startsWith(from) && !from.startsWith(sha) ? ready : undefined;
    rows.push({ id: 'update-' + stamp + '-' + (sha || 'unknown'), kind: 'update', at, sha, from, effective,
      note: change.branch === 'codex/cds-ops-history-release-1215' ? '运维时间轴、版本对比与审批提醒' : undefined,
      end: change.timingVersion === 2 && ready >= at && start === at ? ready : undefined,
      status: change.status === 'success' ? 'ok' : change.status === 'failed' ? 'failed' : 'cancelled' });
  }
  return rows;
}

type Ticks = { total: number; idle: number };
function ticks(): Ticks {
  return os.cpus().reduce((acc, { times }) => ({
    total: acc.total + times.user + times.nice + times.sys + times.irq + times.idle,
    idle: acc.idle + times.idle,
  }), { total: 0, idle: 0 });
}

export function utilization(previous: Ticks | undefined, current: Ticks): number | null {
  if (!previous) return null;
  const total = current.total - previous.total, idle = current.idle - previous.idle;
  return total <= 0 || idle < 0 || idle > total ? null : rounded(100 * (1 - idle / total));
}

function point(at: number, cpu: number | null): OpsPoint {
  const gate = buildGateStatus();
  const lag = getEventLoopLag().current;
  const cores = os.availableParallelism?.() || os.cpus().length || 1;
  return { at, cpu, load: rounded(os.loadavg()[0] * 100 / cores), memory: rounded(100 * (1 - os.freemem() / os.totalmem())),
    lag: lag.samples ? rounded(lag.p99Ms) : null, running: gate.active, queued: gate.queued };
}

export function summarizePoints(points: OpsPoint[], bucket: number): OpsBucket[] {
  const groups = new Map<number, OpsPoint[]>();
  for (const p of points) {
    const at = Math.floor(p.at / bucket) * bucket;
    const items = groups.get(at) || [];
    items.push(p);
    groups.set(at, items);
  }
  return [...groups].map(([at, items]) => {
    const mean = (values: number[]) => rounded(values.reduce((a, b) => a + b, 0) / values.length);
    const cpu = items.flatMap(i => i.cpu ?? []), lag = items.flatMap(i => i.lag ?? []);
    const signals: OpsSignals = {};
    for (const key of signalKeys) {
      const values = items.flatMap(i => i[key] ?? []);
      if (values.length) signals[key] = minSignals.has(key) ? Math.min(...values) : Math.max(...values);
    }
    const peakPoint=items.reduce((a,b)=>b.load>a.load || (b.load===a.load && b.at>a.at) ? b : a);
    return { ...signals, context:peakPoint.context, at, count: items.length, load: mean(items.map(i => i.load)), peak: Math.max(...items.map(i => i.load)),
      cpu: cpu.length ? mean(cpu) : null, lag: lag.length ? Math.max(...lag) : null,
      memory: mean(items.map(i => i.memory)), running: Math.max(...items.map(i => i.running)),
      queued: Math.max(...items.map(i => i.queued)) };
  }).sort((a,b) => a.at - b.at);
}

export function visitSummary(input: Array<OpsVisit & { received: string; clientTime: number }>, from: number, to: number): OpsVisits {
  const rows: OpsVisit[] = [];
  for (const row of input.slice(0, maxVisits)) {
    if (row.sha !== row.received || !/^[a-f0-9]{40}$/.test(row.sha) || !Object.hasOwn(pageLabels, row.route)
      || !['navigation','route','action'].includes(row.origin) || !['ready','error','abandoned'].includes(row.phase)
      || !Number.isFinite(row.ms) || row.ms < 0 || !(row.at >= from && row.at <= to)
      || !(Math.abs(row.clientTime - row.at) <= 300_000)) continue;
    const { at, sha, ms, origin, route, phase } = row;
    rows.push({ at, sha, ms, origin, route, phase });
  }
  return { from, to, truncated: input.length > maxVisits, excluded: Math.min(maxVisits,input.length) - rows.length, rows };
}

export class OpsHistory {
  private client?: MongoClient;
  private opening?: Promise<Db>;
  private timer?: NodeJS.Timeout;
  private boot?: NodeJS.Timeout;
  private last?: Ticks;
  private measuring?: Promise<void>;
  private recent: (OpsPoint & MemoryFrame)[] = [];
  private pending: OpsPoint[] = [];
  private pendingEvents = new Map<string, OpsEvent>();
  private saved = new Map<string, string>();
  private writing?: Promise<void>;
  private readonly cache = new ExpiringReadCache<Promise<unknown>>(14_000, 64);

  constructor(private readonly state: () => Readonly<CdsState>, private readonly uri?: string,
    private readonly database = 'cds_state_db', private readonly browserArchive = true,
    private readonly sampler?: Pick<SignalSampler,'sample'>,
    private readonly eventSink?: ServerEventLogSink | null) {}

  start(): void {
    if (this.timer) return;

    // Stagger startup, independent of any open browser, deployment, or HTTP handler.
    this.timer = setInterval(() => this.safeCapture(), 30_000);
    this.timer.unref();
    this.boot = setTimeout(() => this.safeCapture(), 2500);
    this.boot.unref();
  }

  private connection(): Promise<Db> {
    if (this.opening) return this.opening;
    if (!this.uri) throw new Error('History unavailable');
    // Separate, strictly limited pool so long chart ranges cannot queue in front of user writes.
    const client = new MongoClient(this.uri, { maxPoolSize: 2,
      serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000, waitQueueTimeoutMS: 2500,
      socketTimeoutMS: 5000, writeConcern: { w: 'majority', journal: true, wtimeoutMS: 3000 } });
    this.opening = client.connect().then(async () => {
      const db = client.db(this.database);
      await db.collection('cds_ops_events').createIndex({at: -1});
      this.client = client;
      return db;
    }).catch(async err => {
      this.opening = undefined;
      await client.close().catch(() => undefined);
      throw err;
    });
    return this.opening;
  }

  private safeCapture(): void {
    if (this.measuring) return;
    this.measuring = this.capture().catch(() => undefined).finally(() => { this.measuring = undefined; });
  }

  private async capture(): Promise<void> {
    const signals = await this.sampler?.sample().catch(() => undefined);
    const now = Date.now();
    const current = ticks();
    const p = { ...signals, ...point(now, utilization(this.last,current)),
      memoryStarts:collectMemoryStarts(deploymentPhaseBudget.startQueueSnapshot()),
      context:{at:now,...collectOperationLoad(),containers:collectServiceLoad(now)} };
    this.last = current;
    this.recent.push(p);
    if (this.recent.length > 2880) this.recent.shift();
    if (!this.uri) return;
    this.pending.push(p);
    if (this.pending.length > 2880) this.pending.shift();
    if (this.writing) return;
    this.writing = this.flush(now).then(() => {
      this.historyResult('write', this.pending.some(p => now - p.at > minute));
    }).catch(() => {
      this.historyResult('write', true);
      // Buffer an outage, retry idempotently on the next sample. No raw driver errors in logs.
    }).finally(() => { this.writing = undefined; });
  }

  private async flush(now: number): Promise<void> {
    const events = operationEvents(this.state(),now);
    for (const e of events) {
      if (e.status !== 'active' && this.saved.get(e.id) !== JSON.stringify(e)) this.pendingEvents.set(e.id,e);
    }
    if (this.saved.size > 10000) {
      const retained = new Set(events.map(e=>e.id));
      for (const id of this.saved.keys()) if (!retained.has(id)) this.saved.delete(id);
    }
    for (const [id, e] of this.pendingEvents) if (now - e.at > 30 * day) this.pendingEvents.delete(id);
    const db = await this.connection();
    const points = this.pending.slice(0,240);
    if (points.length) {
      await db.collection<{_id:number} & OpsPoint>('cds_ops_points').bulkWrite(points.map(p =>
        ({ updateOne: { filter: { _id: p.at }, update: { $setOnInsert: p }, upsert: true } })));
      this.pending = this.pending.filter(p => p.at > points[points.length - 1].at);
    }
    const batch = Array.from(this.pendingEvents.values()).slice(0,250);
    if (batch.length) {
      await db.collection<{_id:string} & OpsEvent>('cds_ops_events').bulkWrite(batch.map(e =>
        ({ replaceOne: { filter: { _id: e.id }, replacement: { ...e, _id: e.id }, upsert: true } })));
      for (const e of batch) { this.saved.set(e.id,JSON.stringify(e)); this.pendingEvents.delete(e.id); }
    }
  }

  private once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit) return hit as Promise<T>;
    const work = fn();
    this.cache.set(key, work);
    return work;
  }

  // One marker per fixed operation and period. Never keep errors, state or request objects.
  private readonly historyFailures = new Map<string, { lastEvent: number; retry?: () => Promise<unknown> }>();
  private readonly historyStartedAt = Date.now();
  private lastHistoryFailure?: number;
  private lastHistoryProbe?: { at: number; work: Promise<unknown> };

  private historyResult(lane: string, failed: boolean, retry?: () => Promise<unknown>): void {
    const now = Date.now();
    const prior = this.historyFailures.get(lane);
    if (failed) {
      this.lastHistoryFailure = now;
      if (prior && now - prior.lastEvent < 5 * minute) return;
      this.historyFailures.set(lane, { lastEvent: now, retry });
    } else if (!this.historyFailures.delete(lane)) return;
    try {
      this.eventSink?.record({ category: 'system', source: 'ops-history-storage',
        severity: failed ? 'warn' : 'info', action: failed ? 'degraded' : 'recovered',
        message: failed ? '运维历史读写降级' : '运维历史读写已恢复', details: { lane } });
    } catch { /* The permanent self-check still has the in-process marker. */ }
  }

  // A real read independent of dashboard visits. Retry a failed operation in
  // its original range, with at most one probe per minute across all callers.
  async opsHistoryDegraded(since: number): Promise<boolean> {
    const now = Date.now();
    if (!this.lastHistoryProbe || now - this.lastHistoryProbe.at >= minute || now < this.lastHistoryProbe.at) {
      const broken = [...this.historyFailures].find(([,entry]) => entry.retry);
      if (broken) {
        // Rotate, so an unavailable range does not block recovery of others.
        this.historyFailures.delete(broken[0]);
        this.historyFailures.set(...broken);
      }
      const work = (broken?.[1].retry?.() ?? Promise.all([this.trend('1h'), this.memoryFrames('1h')])).then(() => undefined);
      this.lastHistoryProbe = { at: now, work };
    }
    await this.lastHistoryProbe.work;
    if (this.historyFailures.size || (this.lastHistoryFailure !== undefined && this.lastHistoryFailure >= since)) return true;
    if (since < this.historyStartedAt && this.eventSink?.findRecent) {
      const rows = await this.eventSink.findRecent({ source: 'ops-history-storage', action: 'degraded',
        since: new Date(since), limit: 1 });
      return rows.length > 0;
    }
    return false;
  }

  memoryFrames(period: MemoryPeriod): Promise<MemoryHistory> {
    // One projection shared across readers. No names, URLs or context payloads.
    return this.once('memory-' + period, async (): Promise<MemoryHistory> => {
      const to = Date.now(), from = to - opsPeriods[period].minutes * minute;
      const limit = opsPeriods[period].minutes * 2 + 16;
      const local = () => this.recent.filter(p => p.at >= from && p.at < to)
        .map(({at,memoryStarts,freeRam,rss}) => ({at,memoryStarts,freeRam,rss}));
      if (!this.uri) return { from,to,frames:local(),persistence:'local',truncated:period === '7d' };
      try {
        const db = await this.connection();
        const frames = await db.collection<{_id:number} & MemoryFrame>('cds_ops_points')
          .find<MemoryFrame>({ _id:{$gte:from,$lt:to} },
            { projection:{_id:0,at:1,memoryStarts:1,freeRam:1,rss:1},maxTimeMS:3000 })
          .sort({_id:-1}).limit(limit+1).toArray();
        const truncated=frames.length>limit;
        if (truncated) frames.pop();
        // Upserts use the sample timestamp. Dedupe in the reducer during a delayed flush.
        this.historyResult('memory:' + period, false);
        const pending = this.pending.some(p=>p.at < to);
        const delayed = pending && (this.historyFailures.has('write') || this.pending.some(p => to - p.at > minute));
        if (delayed) this.historyResult('write', true);
        return { from,to,frames:pending ? [...local(), ...frames] : frames, truncated,
          persistence: delayed ? 'unavailable' : pending ? 'buffering' : 'stored' };
      } catch {
        this.historyResult('memory:' + period, true, () => this.memoryFrames(period));
        return {from,to,frames:local(),persistence:'unavailable',truncated:period === '7d'};
      }
    });
  }

  trend(period: OpsPeriod): Promise<OpsTrend> {
    return this.once('chart-' + period, async (): Promise<OpsTrend> => {
      const to = Date.now(), from = to - opsPeriods[period].minutes * minute, bucketMs = opsPeriods[period].bucket * minute;
      const recent = this.recent.at(-1);
      // Project queue counts are private to the permission-filtered progress report.
      const latest = recent && (({ memoryStarts: _private, ...rest }) => rest)(recent);
      const local = () => summarizePoints(this.recent.filter(p => p.at >= from && p.at <= to),bucketMs);
      if (!this.uri) return {from,to,bucketMs,latest,points:local(),persistence:'local'};
      try {
        const db = await this.connection();
        const points = await db.collection('cds_ops_points').aggregate<OpsBucket>([
          { $match: { _id: { $gte: from, $lte: to } } },
          { $group: { _id: { $subtract: ['$_id', { $mod: ['$_id', bucketMs] }] }, load: { $avg: '$load' },
            // BSON object comparison is ordered by fields. Keep the exact peak frame,
            // latest timestamp wins ties. Works without $top on pre-5.2 Mongo.
            peakFrame: { $max: { load:'$load', at:'$_id', context:{ $ifNull:['$context',null] } } },
            peak: { $max: '$load' }, cpu: { $avg: '$cpu' }, memory: { $avg: '$memory' }, lag: { $max: '$lag' },
            ...Object.fromEntries(signalKeys.map(key => [key, { [minSignals.has(key) ? '$min' : '$max']: '$' + key }])),
            running: { $max: '$running' }, queued: { $max: '$queued' }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
          { $project: { ...Object.fromEntries(signalKeys.map(key => [key, { $ifNull: ['$' + key, '$$REMOVE'] }])),
            context: { $ifNull: ['$peakFrame.context', '$$REMOVE'] },
            _id: 0, at: '$_id', load: 1, peak: 1, cpu: 1, memory: 1, lag: 1, running: 1, queued: 1, count: 1 } },
        ],{maxTimeMS:3000}).toArray();
        this.historyResult('trend:' + period, false);
        if (this.pending.some(p=>p.at<=to)) {
          if (this.pending.some(p => to - p.at > minute)) this.historyResult('write', true);
          const first = this.pending[0];
          const boundary = Math.floor(first.at / bucketMs) * bucketMs;
          return {from,to,bucketMs,latest,persistence:'unavailable',
            points:[...points.filter(p=>p.at<boundary),...local().filter(p=>p.at>=boundary)]};
        }
        return {from,to,bucketMs,latest,points,persistence:'stored'};
      } catch {
        this.historyResult('trend:' + period, true, () => this.trend(period));
        return {from,to,bucketMs,latest,points:local(),persistence:'unavailable'};
      }
    });
  }

  events(period: OpsPeriod): Promise<OpsEvents> {
    return this.once('events-' + period, async () => {
      const to = Date.now(), from = to - opsPeriods[period].minutes * minute;
      const current = operationEvents(this.state(),to).filter(e => e.at >= from);
      const unique = new Map(current.map(e => [e.id,e]));
      let persisted = false;
      if (this.uri) try {
        const db = await this.connection();
        const stored = await db.collection<OpsEvent>('cds_ops_events').find({at:{$gte:from,$lte:to}},
          {maxTimeMS:2000,projection:{_id:0,id:1,kind:1,at:1,end:1,status:1,project:1,sha:1,from:1,effective:1,note:1}}).sort({at:-1}).limit(maxEvents+1).toArray();
        for (const e of stored) if (!unique.has(e.id)) unique.set(e.id,e);
        persisted = !this.pendingEvents.size;
        this.historyResult('events:' + period, false);
      } catch { this.historyResult('events:' + period, true, () => this.events(period)); }
      const events = Array.from(unique.values()).sort((a,b) => b.at-a.at);
      return {from,to,persisted,truncated:events.length > maxEvents,events:events.slice(0,maxEvents)};
    });
  }

  visits(period: OpsPeriod, source: 'browser' | 'automation'): Promise<OpsVisits> {
    return this.once('visits-' + source + period, async () => {
      if (!this.browserArchive || !this.uri) throw new Error('Archive unavailable');
      const to = Date.now(), from = to - opsPeriods[period].minutes * minute;
      const db = await this.connection();
      // Existing unique receipt index, no scan of earlier history. Project only fixed dimensions.
      const rows = await db.collection('cds_browser_experience').aggregate<OpsVisit & {received:string;clientTime:number}>([
        { $match: { cursor: { $gte: from+'-', $lt: (to+1)+'-' }, source,
          'sample.kind':'page', 'sample.phase': { $in: ['ready','abandoned','error'] } } },
        { $sort: {cursor:-1} }, { $limit: maxVisits+1 },
        { $project: { _id:0, at:'$receivedAt', sha:'$clientBuild', received:'$receivedBuild', clientTime:'$sample.browserAt',
          origin:'$sample.from', phase:'$sample.phase', route:'$sample.route', ms:'$sample.elapsedMs' } },
      ], {maxTimeMS:3000}).toArray();
      return visitSummary(rows,from,to);
    });
  }

  async close(): Promise<void> {
    this.cache.clear();
    if (this.timer) clearInterval(this.timer);
    if (this.boot) clearTimeout(this.boot);
    this.timer = undefined;
    await this.measuring;
    await this.writing;
    await this.opening?.catch(() => undefined);
    await this.client?.close();
    this.client = undefined;
    this.opening = undefined;
  }
}
