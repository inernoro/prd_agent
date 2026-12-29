import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BSON, MongoClient, type Collection, type Filter } from 'mongodb';
import type { HealingIssue, HealingIssueSummary, HealingOverview, HealingSource, HealingState } from '../shared/healing.js';
import { DAY_SLOT_MS, dayCutoff, HEALING_SLOT_MS, HEALING_LIVE_LIMIT, healingCutoff, type HealingLiveIssue, type HealingSlot } from '../shared/healing.js';
import { mongoReadMeter } from './mongo-read-meter.js';

// A problem, its pending task, the current lease and its outcomes have ONE atomic
// update boundary. There is no second queue record to lose between two writes.
export interface HealingRow extends HealingIssue {
  activity?: HealingSlot[];
  incompleteBefore?: number;
  dayActivity?: HealingSlot[];
  dayIncompleteBefore?: number;
  revision: number;
  rankAt?: number;
  leaseHash?: string;
  recentBatches: string[];
  purgeAt?: Date;
}
export interface HealingQuery {
  projectId?: string;
  source?: HealingSource;
  state?: HealingState;
  requestId?: string;
  page?: number;
}
export type HealingPage = Omit<HealingOverview, 'collector'>;
/** Internal join keys for reconciling retained runs. Never spread these into the live API. */
export type RecentIssue = HealingLiveIssue & { references?: string[] };
type LiveLease = { at: number; hash: string };
export interface HealingStore {
  read(id: string): Promise<HealingRow | undefined>;
  /** Insert at revision 1, otherwise compare with the previous revision. */
  save(row: HealingRow, lease?: LiveLease): Promise<boolean>;
  next(now: number, projectId?: string): Promise<HealingRow | undefined>;
  list(filter: HealingQuery): Promise<HealingPage>;
  recent(): Promise<RecentIssue[]>;
  close(): Promise<void>;
}

const PAGE_SIZE = 25;
const COLLECTION = 'cds_healing_issues';
type Bucket = { _id: { source: HealingSource; state: HealingState }; count: number; events: number };
function totals(buckets: Bucket[]): HealingOverview['totals'] {
  const out: HealingOverview['totals'] = {
    events: 0, bySource: { http: 0, browser: 0, job: 0, deployment: 0, platform: 0 },
    byState: { watching: 0, queued: 0, diagnosing: 0, diagnosed: 0, 'needs-human': 0 },
  };
  for (const bucket of buckets) {
    out.bySource[bucket._id.source] += bucket.events;
    out.byState[bucket._id.state] += bucket.count;
    out.events += bucket.events;
  }
  return out;
}

export function issueSummary(row: HealingRow): HealingIssueSummary {
  const { id, source, projectId, branchId, operation, code, priority, state, count,
    firstSeenAt, lastSeenAt, lastSuccessAt, nextAt, queuedAt, attempts, lastRequestId } = row;
  return { id, source, projectId, branchId, operation, code, priority, state, count,
    firstSeenAt, lastSeenAt, lastSuccessAt, nextAt, queuedAt, attempts, lastRequestId };
}

const minute = (at: number) => Math.floor(at / DAY_SLOT_MS) * DAY_SLOT_MS;

function daily(row: HealingRow, events: { at: number }[], last: number) {
  const cutoff = dayCutoff(last);
  const bins = new Map(row.dayActivity);
  let missing = row.dayIncompleteBefore;
  const add = (at: number, n = 1) => {
    const key = minute(at);
    bins.set(key, (bins.get(key) ?? 0) + n);
  };
  if (!row.dayActivity) {
    // Older rows have authoritative short counters and up to 100 pieces of evidence.
    // Only use evidence outside those counters. Never add a total with no timestamp.
    const short = new Map(row.activity);
    for (const [at, n] of short) add(at, n);
    for (const { at } of row.evidence) {
      if (!short.has(Math.floor(at / HEALING_SLOT_MS) * HEALING_SLOT_MS)) add(at);
    }
    if (row.count > [...bins.values()].reduce((sum, n) => sum + n, 0)) {
      missing = bins.size ? Math.min(...bins.keys()) : row.lastSeenAt;
    }
  }
  for (const event of events) add(event.at);
  return {
    dayActivity: [...bins].filter(([at]) => at >= cutoff).sort(([a], [b]) => a - b),
    dayIncompleteBefore: missing !== undefined && missing >= cutoff ? missing : undefined,
  };
}

/** A sparse counter per five seconds, persisted by the same CAS as the batch.
 * Rebuild old installations from retained evidence without inventing missing timestamps. */
export function countActivity(row: HealingRow, events: { at: number }[]) {
  const bins = new Map(row.activity);
  let incompleteBefore = row.incompleteBefore;
  const add = ({ at }: { at: number }) => {
    const slot = Math.floor(at / HEALING_SLOT_MS) * HEALING_SLOT_MS;
    bins.set(slot, (bins.get(slot) ?? 0) + 1);
  };
  if (!row.activity) {
    row.evidence.forEach(add);
    if (row.count > row.evidence.length) incompleteBefore = row.evidence[0]?.at ?? row.lastSeenAt;
  }
  let last = row.lastSeenAt;
  for (const event of events) { add(event); last = Math.max(last, event.at); }
  const cutoff = healingCutoff(last);
  return {
    ...daily(row, events, last),
    activity: [...bins].filter(([at]) => at >= cutoff).sort(([a], [b]) => a - b),
    incompleteBefore: incompleteBefore && incompleteBefore >= cutoff ? incompleteBefore : undefined,
  };
}

function liveIssue(row: HealingRow): RecentIssue {
  const last = row.history.at(-1);
  const counters = row.activity
    ? { activity: row.activity, incompleteBefore: row.incompleteBefore, ...(row.dayActivity
      ? { dayActivity: row.dayActivity, dayIncompleteBefore: row.dayIncompleteBefore }
      : daily(row, [], row.lastSeenAt)) }
    : countActivity(row, []);
  return { ...issueSummary(row), ...counters, startedAt: last?.startedAt, endedAt: last?.endedAt,
    diagnosedAt: row.history.slice().reverse().find(item => item.status === 'completed')?.endedAt,
    references: row.evidence.flatMap(e => e.runId ? [e.runId] : e.requestId ? [e.requestId + '/' + e.at] : []) };
}

type Doc = HealingRow & { _id: string };
const MAX_DOCUMENT_BYTES = 128 * 1024;
export class HealingCapacityError extends RangeError {}

/** Apply the same per-issue budget in both modes, including Mongo's document key. */
function checkedDocument(row: HealingRow): Doc {
  const doc = { ...row, _id: row.id };
  if (BSON.calculateObjectSize(doc, { ignoreUndefined: true }) > MAX_DOCUMENT_BYTES) {
    throw new HealingCapacityError('healing_document_too_large');
  }
  return doc;
}

export class MongoHealingStore implements HealingStore {
  private ready?: Promise<{ client: MongoClient; collection: Collection<Doc> }>;
  private closed = false;

  constructor(private readonly uri: string, private readonly database: string) {}

  private async connect() {
    const client = new MongoClient(this.uri, { maxPoolSize: 4, serverSelectionTimeoutMS: 3000, ignoreUndefined: true });
    try {
      await client.connect();
      const collection = client.db(this.database).collection<Doc>(COLLECTION);
      await collection.createIndexes([
        { key: { state: 1, nextAt: 1, rankAt: 1 } },
        { key: { state: 1, rankAt: 1, _id: 1 } },
        { key: { projectId: 1, lastSeenAt: -1, _id: 1 } },
        { key: { lastSeenAt: -1, _id: 1 } },
        { key: { 'evidence.requestId': 1 } },
        { key: { purgeAt: 1 }, expireAfterSeconds: 0 },
      ]);
      return { client, collection };
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  private init() {
    if (this.closed) throw new Error('自愈问题存储已关闭');
    return this.ready ??= this.connect().catch(error => { this.ready = undefined; throw error; });
  }

  private async first(filter: Filter<Doc>, sort?: Record<string, 1 | -1>): Promise<HealingRow | undefined> {
    const { collection } = await this.init();
    const [doc] = await mongoReadMeter.read(COLLECTION, collection.find(filter, { sort, limit: 1 }));
    if (!doc) return undefined;
    const { _id, ...row } = doc;
    return row;
  }

  read(id: string) { return this.first({ _id: id }); }

  async save(row: HealingRow, lease?: LiveLease) {
    const doc = checkedDocument(row);
    const { collection } = await this.init();
    if (row.revision === 1) {
      try { await collection.insertOne(doc); return true; }
      catch (error) {
        if ((error as { code?: number }).code === 11000) return false;
        throw error;
      }
    }
    const result = await collection.replaceOne({
      _id: row.id, revision: row.revision - 1,
      // A delayed write that crosses the deadline while waiting for the database is stale too.
      ...(lease && { leaseHash: lease.hash, state: 'diagnosing', nextAt: { $gt: lease.at },
        $expr: { $gt: ['$nextAt', { $toLong: '$$NOW' }] } }),
    }, doc);
    return result.matchedCount === 1;
  }

  next(now: number, projectId?: string) {
    return this.first({
      state: { $in: ['queued', 'diagnosing'] }, nextAt: { $lte: now },
      ...(projectId === undefined ? {} : { projectId }),
    }, { rankAt: 1, _id: 1 });
  }

  async list(query: HealingQuery): Promise<HealingPage> {
    const { collection } = await this.init();
    const { page = 1, source, state, requestId, projectId } = query;
    const scope = projectId === undefined ? {} : { projectId };
    const match = { ...scope, ...(source && { source }), ...(state && { state }),
      ...(requestId && { 'evidence.requestId': requestId }) };
    const [rows, matching, buckets] = await Promise.all([
      mongoReadMeter.read(COLLECTION, collection.find(match, {
        projection: { evidence: 0, history: 0, recentBatches: 0, leaseHash: 0, activity: 0, dayActivity: 0 },
        sort: state === 'queued' ? { rankAt: 1, _id: 1 } : { lastSeenAt: -1, _id: 1 },
        skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE,
      })),
      collection.countDocuments(match),
      mongoReadMeter.read(COLLECTION, collection.aggregate<Bucket>([
        { $match: scope }, { $group: { _id: { source: '$source', state: '$state' }, count: { $sum: 1 }, events: { $sum: '$count' } } },
      ])),
    ]);
    return { page, pageSize: PAGE_SIZE, matching, issues: rows.map(issueSummary), totals: totals(buckets) };
  }

  async recent() {
    const { collection } = await this.init();
    const rows = await mongoReadMeter.read(COLLECTION, collection.find({}, {
      projection: { id: 1, source: 1, projectId: 1, branchId: 1, operation: 1, code: 1, priority: 1, state: 1,
        count: 1, firstSeenAt: 1, lastSeenAt: 1, lastSuccessAt: 1, nextAt: 1, queuedAt: 1, attempts: 1,
        lastRequestId: 1, 'history.startedAt': 1, 'history.endedAt': 1, 'history.status': 1,
        'evidence.at': 1, 'evidence.runId': 1, 'evidence.requestId': 1, activity: 1, incompleteBefore: 1,
        dayActivity: 1, dayIncompleteBefore: 1 },
      sort: { lastSeenAt: -1, _id: 1 }, limit: HEALING_LIVE_LIMIT + 1,
    }));
    return rows.map(liveIssue);
  }

  async close() {
    this.closed = true;
    const connection = await this.ready?.catch(() => undefined);
    this.ready = undefined;
    await connection?.client.close();
  }
}

/** Single-process JSON store. A null path is reserved for the isolated synthetic preview. */
export class LocalHealingStore implements HealingStore {
  private rows?: Map<string, HealingRow>;
  private writing = Promise.resolve();
  private loading?: Promise<Map<string, HealingRow>>;
  private nextExpiry = 0;

  constructor(private readonly filename: string | null) {}

  private async load() {
    if (this.rows) return this.rows;
    if (this.filename === null) return this.rows = new Map<string, HealingRow>();
    return this.loading ??= readFile(this.filename, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '[]';
    }).then(data => {
      const rows = JSON.parse(data, (key, value) => key === 'purgeAt' ? new Date(value) : value) as HealingRow[];
      return this.rows = new Map(rows.map(row => [row.id, row]));
    }).finally(() => { this.loading = undefined; });
  }

  private async current() {
    // An idle installation may have no new failures for months. Sweep on the
    // first read after expiry, through the same serialized writer as a claim.
    if (Date.now() >= this.nextExpiry) await this.write();
    return this.load();
  }

  async read(id: string) { return structuredClone((await this.current()).get(id)); }

  save(row: HealingRow, lease?: LiveLease) {
    return this.write(row, lease);
  }

  private write(row?: HealingRow, lease?: LiveLease) {
    const work = this.writing.then(async () => {
      const rows = await this.load();
      const now = Date.now();
      if (!row && now < this.nextExpiry) return true;
      const snapshot = new Map<string, HealingRow>();
      let nextExpiry = Infinity;
      for (const [id, item] of rows) {
        const expiry = item.purgeAt?.getTime() ?? Infinity;
        if (expiry <= now) continue;
        snapshot.set(id, item);
        if (id !== row?.id) nextExpiry = Math.min(nextExpiry, expiry);
      }
      const previous = row && snapshot.get(row.id);
      if (row) {
        if ((previous?.revision ?? 0) !== row.revision - 1) return false;
        if (lease && (previous?.state !== 'diagnosing' || previous.leaseHash !== lease.hash
          || (previous.nextAt ?? 0) <= Math.max(lease.at, now))) return false;
        checkedDocument(row);
        snapshot.set(row.id, structuredClone(row));
        nextExpiry = Math.min(nextExpiry, row.purgeAt?.getTime() ?? Infinity);
      } else if (snapshot.size === rows.size) {
        this.nextExpiry = nextExpiry;
        return true;
      }
      if (this.filename !== null) {
        await mkdir(path.dirname(this.filename), { recursive: true, mode: 0o700 });
        const temp = this.filename + '.' + randomUUID();
        try {
          await writeFile(temp, JSON.stringify([...snapshot.values()]), { flag: 'wx', mode: 0o600, flush: true });
          if (lease && previous!.nextAt! <= Date.now()) return false;
          await rename(temp, this.filename);
        } finally { await unlink(temp).catch(() => undefined); }
      }
      this.nextExpiry = nextExpiry;
      this.rows = snapshot;
      return true;
    });
    this.writing = work.then(() => undefined, () => undefined);
    return work;
  }

  async next(now: number, projectId?: string) {
    const rows = [...(await this.current()).values()].filter(row =>
      (projectId === undefined || row.projectId === projectId) &&
      (row.state === 'queued' || row.state === 'diagnosing') && row.nextAt! <= now);
    rows.sort((a, b) => a.rankAt! - b.rankAt! || a.id.localeCompare(b.id));
    return structuredClone(rows[0]);
  }

  async list({ page = 1, source, state, requestId, projectId }: HealingQuery): Promise<HealingPage> {
    const rows = [...(await this.current()).values()].filter(row => projectId === undefined || row.projectId === projectId);
    const matching = rows.filter(row => (!source || row.source === source) && (!state || row.state === state)
      && (!requestId || row.evidence.some(event => event.requestId === requestId)));
    matching.sort((a, b) => (state === 'queued' ? a.rankAt! - b.rankAt! : b.lastSeenAt - a.lastSeenAt) || a.id.localeCompare(b.id));
    return { page, pageSize: PAGE_SIZE, matching: matching.length,
      issues: matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(issueSummary),
      totals: totals(rows.map(row => ({ _id: { source: row.source, state: row.state }, count: 1, events: row.count }))) };
  }

  async recent() {
    return [...(await this.current()).values()]
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id))
      .slice(0, HEALING_LIVE_LIMIT + 1).map(liveIssue);
  }

  async close() { await this.writing; }
}
