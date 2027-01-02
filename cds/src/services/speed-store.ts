/**
 * 持续优化 · 存储。每个分支、每个接口、每天一行：耗时直方图加最近 20 次访问，留 40 天。
 * 一行最多几 KB，不随访问次数变大；行数只跟接口数有关。
 */
import type { Collection, Db, Document } from 'mongodb';
import { mongoReadMeter } from './mongo-read-meter.js';
import { NOW_SAMPLES, dayStart, emptyStat, isSpeedKind, type Sample, type SpeedKind, type SpeedStat } from '../shared/speed.js';
import type { SpeedRow, SpeedSink } from './speed-recorder.js';

const DAY = 86_400_000;
/** 页面只看近 30 天，多留几天余量。 */
const KEEP_DAYS = 40;

export interface SpeedDoc extends SpeedStat {
  _id: string;
  /** 哪一天。 */
  at: Date;
  /** 分支。 */
  b: string;
  /** 分支名与项目，分支删掉以后靠它们保留历史。转发进程不认识项目，由主进程补。 */
  bn?: string;
  p?: string;
  /** 接口；声明了独立入口的网站在前面带上入口名，见 siteKey。 */
  k: string;
  kind?: SpeedKind;
  /** 当天最近几次访问，由旧到新。 */
  last?: Sample[];
  /** 那天最后一次访问时运行的提交。 */
  c?: string;
}
/** 读出来的一行：当天一次都没成功过的接口，写入时不产生直方图，读回来就没有 h。 */
export type SpeedReadDoc = Omit<SpeedDoc, 'h'> & Partial<Pick<SpeedDoc, 'h'>>;
export interface BranchInfo { projectId: string; branch: string; commit?: string; /** 当前版本部署完成的时间。 */ deployedAt?: number }
export interface SpeedConfig { standards?: Partial<Record<SpeedKind, number>>; kinds?: Record<string, SpeedKind> }
/** hist 只要直方图，last 只要最近几次访问；给了 keys 就只读这些接口。 */
export interface SpeedQuery { from: number; to: number; keys?: readonly string[]; only?: 'hist' | 'last' }

export interface SpeedStore extends SpeedSink {
  ready(): boolean;
  read(q: SpeedQuery): Promise<SpeedReadDoc[]>;
  configs(ids: readonly string[]): Promise<Map<string, SpeedConfig>>;
  saveConfig(id: string, patch: SpeedConfig): Promise<void>;
  /** 主进程告诉存储：分支属于哪个项目、跑的是哪个提交。 */
  branchInfo?: (branchId: string) => BranchInfo | undefined;
  /** 给转发进程写下的行补上项目，只看 since 之后的。 */
  adopt(branches: ({ id: string } & BranchInfo)[], since: number): Promise<void>;
}

const idOf = (r: SpeedRow): string => `${r.day}:${r.branchId}:${r.key}`;
const owner = (b: BranchInfo) => ({ p: b.projectId, bn: b.branch, ...(b.commit ? { c: b.commit } : {}) });
const FIELDS: Record<'hist' | 'last', Document> = {
  hist: { at: 1, b: 1, p: 1, k: 1, kind: 1, n: 1, err: 1, h: 1 },
  last: { at: 1, b: 1, p: 1, k: 1, kind: 1, last: 1 },
};

export class MongoSpeedStore implements SpeedStore {
  branchInfo?: (branchId: string) => BranchInfo | undefined;
  private indexed: Promise<unknown> | undefined;
  constructor(private readonly db: () => Db | undefined) {}

  ready(): boolean { return !!this.db(); }

  private col(): Collection<SpeedDoc> {
    const db = this.db();
    if (!db) throw new Error('speed_store_unavailable');
    const col = db.collection<SpeedDoc>('cds_speed');
    // 建不成只影响速度和清理，不影响记录；下次写入再试。
    this.indexed ??= Promise.all([
      col.createIndex({ at: 1 }, { name: 'at_ttl', expireAfterSeconds: KEEP_DAYS * DAY / 1000 }),
      col.createIndex({ k: 1, at: 1 }, { name: 'k_at' }),
    ]).catch(() => { this.indexed = undefined; });
    return col;
  }

  async write(rows: SpeedRow[]): Promise<void> {
    const ops = rows.map(r => {
      const b = this.branchInfo?.(r.branchId);
      const inc: Record<string, number> = {};
      for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) inc[k] = r[k];
      for (const [i, c] of Object.entries(r.h)) inc[`h.${i}`] = c;
      const set = { ...(r.kind ? { kind: r.kind } : {}), ...(b ? owner(b) : {}) };
      return { updateOne: { filter: { _id: idOf(r) }, upsert: true, update: { $inc: inc, $setOnInsert: { at: new Date(r.day), b: r.branchId, k: r.key },
        ...(r.last.length ? { $push: { last: { $each: r.last, $sort: 1, $slice: -NOW_SAMPLES } } } : {}),
        ...(Object.keys(set).length ? { $set: set } : {}) } } };
    });
    // 同一批内每行只出现一次，乱序执行即可。
    if (!ops.length) return;
    try { await this.col().bulkWrite(ops as never, { ordered: false }); } catch (error) {
      // 两个进程同时新建同一行会撞唯一键，其余行已经写进去了：只补撞上的，不能整批重来，否则次数翻倍。
      const failed = [(error as { writeErrors?: { index: number }[] | { index: number } }).writeErrors ?? []].flat();
      if (!failed.length) throw error;
      await this.col().bulkWrite(failed.map(f => ops[f.index]) as never, { ordered: false }).catch(() => undefined);
    }
  }

  async read({ from, to, keys, only }: SpeedQuery): Promise<SpeedReadDoc[]> {
    const at = { $gte: new Date(from), $lt: new Date(to) };
    return mongoReadMeter.read('speed', this.col().find(keys ? { k: { $in: [...keys] }, at } : { at }, only ? { projection: FIELDS[only] } : {}));
  }

  async configs(ids: readonly string[]): Promise<Map<string, SpeedConfig>> {
    const db = this.db();
    if (!db || !ids.length) return new Map();
    const docs = await db.collection<{ _id: string } & SpeedConfig & { list?: [string, SpeedKind][] }>('cds_speed_config').find({ _id: { $in: [...ids] } }).toArray();
    return new Map(docs.map(d => [d._id, { standards: d.standards, kinds: Object.fromEntries((d.list ?? []).filter(([, k]) => isSpeedKind(k))) }]));
  }

  async saveConfig(id: string, patch: SpeedConfig): Promise<void> {
    const db = this.db();
    if (!db) throw new Error('speed_store_unavailable');
    // 接口路径含点号，不能当字段名，存成列表。
    await db.collection<{ _id: string }>('cds_speed_config').updateOne({ _id: id }, { $set: {
      ...(patch.standards ? { standards: patch.standards } : {}), ...(patch.kinds ? { list: Object.entries(patch.kinds) } : {}) } }, { upsert: true });
  }

  async adopt(branches: ({ id: string } & BranchInfo)[], since: number): Promise<void> {
    if (!this.db()) return;
    const missing = { at: { $gte: new Date(since) }, p: { $exists: false } };
    // 先看哪些分支有没补的行，通常只有几个；不对每个分支各扫一遍。
    const waiting = new Set(await this.col().distinct('b', missing));
    const ops = branches.filter(b => waiting.has(b.id)).map(b => ({ updateMany: { filter: { ...missing, b: b.id }, update: { $set: owner(b) } } }));
    if (ops.length) await this.col().bulkWrite(ops as never, { ordered: false });
  }
}

/** 没有 Mongo 时和测试里用，进程重启即清空。 */
export class MemorySpeedStore implements SpeedStore {
  branchInfo?: (branchId: string) => BranchInfo | undefined;
  readonly docs = new Map<string, SpeedDoc>();
  readonly reads: SpeedQuery[] = [];
  private saved = new Map<string, SpeedConfig>();
  constructor(private readonly recording = true) {}
  ready(): boolean { return this.recording; }
  async write(rows: SpeedRow[]): Promise<void> {
    for (const r of rows) {
      const doc: SpeedDoc = this.docs.get(idOf(r)) ?? { _id: idOf(r), at: new Date(r.day), b: r.branchId, k: r.key, ...emptyStat() };
      for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) doc[k] += r[k];
      for (const [i, c] of Object.entries(r.h)) doc.h[i] = (doc.h[i] ?? 0) + c;
      doc.last = [...doc.last ?? [], ...r.last].sort((a, b) => a[0] - b[0]).slice(-NOW_SAMPLES);
      if (r.kind) doc.kind = r.kind;
      const b = this.branchInfo?.(r.branchId);
      if (b) Object.assign(doc, owner(b));
      this.docs.set(doc._id, doc);
    }
  }
  async read(q: SpeedQuery): Promise<SpeedReadDoc[]> {
    this.reads.push(q);
    // 和 Mongo 一致：没有成功访问的行不带 h。
    return structuredClone([...this.docs.values()].filter(d => +d.at >= q.from && +d.at < q.to && (!q.keys || q.keys.includes(d.k))))
      .map(({ h, ...d }): SpeedReadDoc => Object.keys(h).length ? { ...d, h } : d);
  }
  async configs(ids: readonly string[]): Promise<Map<string, SpeedConfig>> {
    return structuredClone(new Map([...this.saved].filter(([id]) => ids.includes(id))));
  }
  async saveConfig(id: string, patch: SpeedConfig): Promise<void> { this.saved.set(id, { ...this.saved.get(id), ...structuredClone(patch) }); }
  async adopt(branches: ({ id: string } & BranchInfo)[], since: number): Promise<void> {
    for (const b of branches) for (const d of this.docs.values()) if (d.b === b.id && !d.p && +d.at >= since) Object.assign(d, owner(b));
  }
}
