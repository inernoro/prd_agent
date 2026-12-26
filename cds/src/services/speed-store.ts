/**
 * 持续优化 · 存储。每个分支、每个接口，按小时和按天各一行直方图。
 * 小时行留 3 天，用来看「现在」；天行留 400 天，用来画曲线。
 */
import type { Collection, Db } from 'mongodb';
import { mongoReadMeter } from './mongo-read-meter.js';
import { NOW_SAMPLES, emptyStat, isSpeedKind, type Sample, type SpeedKind, type SpeedStat } from '../shared/speed.js';
import type { SpeedRow, SpeedSink } from './speed-recorder.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 一天按北京时间切。 */
const OFFSET = 8 * HOUR;
export const dayStart = (at: number): number => Math.floor((at + OFFSET) / DAY) * DAY - OFFSET;
export const dayName = (at: number): string => new Date(at + OFFSET).toISOString().slice(0, 10);

export interface SpeedDoc extends SpeedStat {
  _id: string;
  g: 'h' | 'd';
  at: Date;
  exp: Date;
  /** 分支。 */
  b: string;
  /** 分支名与项目，分支删掉以后靠它们保留历史。转发进程不认识项目，由主进程补。 */
  bn?: string;
  p?: string;
  k: string;
  kind?: SpeedKind;
  /** 小时行：最近几次访问。多个进程交错写入，读的时候按时间排。 */
  last?: Sample[];
  /** 那天最后一次访问时运行的提交。 */
  c?: string;
}
export interface BranchInfo { projectId: string; branch: string; commit?: string; /** 当前版本部署完成的时间。 */ deployedAt?: number }
export interface SpeedConfig { standards?: Partial<Record<SpeedKind, number>>; kinds?: Record<string, SpeedKind> }

export interface SpeedStore extends SpeedSink {
  ready(): boolean;
  read(g: 'h' | 'd', from: number, to: number): Promise<SpeedDoc[]>;
  config(id: string): Promise<SpeedConfig>;
  saveConfig(id: string, patch: SpeedConfig): Promise<void>;
  /** 主进程告诉存储：分支属于哪个项目、跑的是哪个提交。 */
  branchInfo?: (branchId: string) => BranchInfo | undefined;
  /** 给转发进程写下的行补上项目。 */
  adopt(branches: ({ id: string } & BranchInfo)[]): Promise<void>;
}

const rowsToDocs = (rows: SpeedRow[], info?: (id: string) => BranchInfo | undefined) => rows.flatMap(r => {
  const b = info?.(r.branchId);
  return (['h', 'd'] as const).map(g => {
    const at = g === 'h' ? r.hour : dayStart(r.hour);
    return { row: r, b, g, id: `${g}:${at}:${r.branchId}:${r.key}`, at: new Date(at), exp: new Date(at + (g === 'h' ? 3 : 400) * DAY) };
  });
});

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
      col.createIndex({ g: 1, at: 1 }, { name: 'g_at' }),
      col.createIndex({ exp: 1 }, { name: 'ttl_exp', expireAfterSeconds: 0 }),
    ]).catch(() => { this.indexed = undefined; });
    return col;
  }

  async write(rows: SpeedRow[]): Promise<void> {
    const ops = rowsToDocs(rows, this.branchInfo).map(({ row: r, b, g, id, at, exp }) => {
      const inc: Record<string, number> = {};
      for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) inc[k] = r[k];
      for (const [i, c] of Object.entries(r.h)) inc[`h.${i}`] = c;
      const set = { ...(r.kind ? { kind: r.kind } : {}), ...(b ? { p: b.projectId, bn: b.branch, ...(b.commit ? { c: b.commit } : {}) } : {}) };
      return { updateOne: { filter: { _id: id }, upsert: true, update: { $inc: inc, ...(g === 'h' && r.last.length ? { $push: { last: { $each: r.last, $sort: 1, $slice: -NOW_SAMPLES } } } : {}), $setOnInsert: { g, at, exp, b: r.branchId, k: r.key },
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

  async read(g: 'h' | 'd', from: number, to: number): Promise<SpeedDoc[]> {
    return mongoReadMeter.read('speed', this.col().find({ g, at: { $gte: new Date(from), $lt: new Date(to) } }));
  }

  async config(id: string): Promise<SpeedConfig> {
    const db = this.db();
    if (!db) return {};
    const doc = await db.collection<{ _id: string } & SpeedConfig & { list?: [string, SpeedKind][] }>('cds_speed_config').findOne({ _id: id });
    return { standards: doc?.standards, kinds: Object.fromEntries((doc?.list ?? []).filter(([, k]) => isSpeedKind(k))) };
  }

  async saveConfig(id: string, patch: SpeedConfig): Promise<void> {
    const db = this.db();
    if (!db) throw new Error('speed_store_unavailable');
    // 接口路径含点号，不能当字段名，存成列表。
    await db.collection<{ _id: string }>('cds_speed_config').updateOne({ _id: id }, { $set: {
      ...(patch.standards ? { standards: patch.standards } : {}), ...(patch.kinds ? { list: Object.entries(patch.kinds) } : {}) } }, { upsert: true });
  }

  async adopt(branches: ({ id: string } & BranchInfo)[]): Promise<void> {
    if (!branches.length || !this.db()) return;
    await this.col().bulkWrite(branches.map(b => ({ updateMany: { filter: { b: b.id, p: { $exists: false } },
      update: { $set: { p: b.projectId, bn: b.branch, ...(b.commit ? { c: b.commit } : {}) } } } })) as never, { ordered: false });
  }
}

/** 没有 Mongo 时和测试里用，进程重启即清空。 */
export class MemorySpeedStore implements SpeedStore {
  branchInfo?: (branchId: string) => BranchInfo | undefined;
  readonly docs = new Map<string, SpeedDoc>();
  private configs = new Map<string, SpeedConfig>();
  constructor(private readonly recording = true) {}
  ready(): boolean { return this.recording; }
  async write(rows: SpeedRow[]): Promise<void> {
    for (const { row: r, b, g, id, at, exp } of rowsToDocs(rows, this.branchInfo)) {
      const doc = this.docs.get(id) ?? { _id: id, g, at, exp, b: r.branchId, k: r.key, ...emptyStat() };
      for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) doc[k] += r[k];
      for (const [i, c] of Object.entries(r.h)) doc.h[i] = (doc.h[i] ?? 0) + c;
      if (g === 'h') doc.last = [...doc.last ?? [], ...r.last].sort((a, b) => a[0] - b[0]).slice(-NOW_SAMPLES);
      if (r.kind) doc.kind = r.kind;
      if (b) Object.assign(doc, { p: b.projectId, bn: b.branch, ...(b.commit ? { c: b.commit } : {}) });
      this.docs.set(id, doc);
    }
  }
  async read(g: 'h' | 'd', from: number, to: number): Promise<SpeedDoc[]> {
    return structuredClone([...this.docs.values()].filter(d => d.g === g && +d.at >= from && +d.at < to));
  }
  async config(id: string): Promise<SpeedConfig> { return structuredClone(this.configs.get(id) ?? {}); }
  async saveConfig(id: string, patch: SpeedConfig): Promise<void> { this.configs.set(id, { ...this.configs.get(id), ...structuredClone(patch) }); }
  async adopt(branches: ({ id: string } & BranchInfo)[]): Promise<void> {
    for (const b of branches) for (const d of this.docs.values()) if (d.b === b.id && !d.p) Object.assign(d, { p: b.projectId, bn: b.branch, ...(b.commit ? { c: b.commit } : {}) });
  }
}
