import { ExpiringReadCache } from './expiring-read-cache.js';
import { randomUUID } from 'node:crypto';
import { MongoClient, type Collection } from 'mongodb';
import type { DesignAuthor } from '../shared/design-workspace.js';
import { ensureIndexWithReconcile } from './mongo-index-reconcile.js';

/**
 * 按 Agent Key 记录读写，回答「它做过什么、最近有没有动静」。
 * 只收下面这些字段：调用方拿不到地方塞请求正文、查询参数或密钥。
 */
export type AgentActivityKind = 'read' | 'write' | 'beat';
export type AgentActivityInput = {
  projectId: string; keyId: string; actor: DesignAuthor; kind: AgentActivityKind;
  /** 人话，例如「回复了反馈」。 */
  text: string;
  /** 稿件、反馈、分支等编号，例如 DSN-0E5D8912 V38。 */
  object?: string;
  /** 归到哪份稿件，用来在稿件里列最近读写。 */
  designId?: string;
  ok: boolean;
};
export type AgentActivity = AgentActivityInput & { id: string; at: string; firstAt: string; count: number };
type Stored = Omit<AgentActivity, 'id' | 'at' | 'firstAt'> & { _id: string; at: Date; firstAt: Date; bucket?: string; reading?: boolean };

export interface AgentActivityStore {
  record(input: AgentActivityInput): void;
  /** 某把 Key 最近的读写，新的在前。 */
  recent(projectId: string, keyId: string, limit: number): Promise<AgentActivity[]>;
  /** 某份稿件最近的读写，新的在前。 */
  forDesign(projectId: string, designId: string, limit: number): Promise<AgentActivity[]>;
  /** 每个身份最近一次动静（报到或写入），以及最近做了什么：有写入就说写入，轮询不会盖住它。 */
  latest(projectId: string): Promise<Map<string, { activeAt?: string; last: AgentActivity }>>;
  close(): Promise<void>;
}

export const agentActivityLimits = { mergeMs: 30 * 60_000, retentionDays: 14, maxDocuments: 50_000, maxPending: 500, page: 200 } as const;

const clip = (input: AgentActivityInput): AgentActivityInput => ({
  projectId: input.projectId, keyId: input.keyId, kind: input.kind, ok: input.ok, text: input.text.slice(0, 120),
  actor: { id: input.actor.id, label: input.actor.label, ...(input.actor.kind ? { kind: input.actor.kind } : {}) },
  ...(input.object ? { object: input.object.slice(0, 160) } : {}), ...(input.designId ? { designId: input.designId.slice(0, 120) } : {}),
});
/** 同一把 Key 对同一对象做同一件事，短时间内算一条。 */
const mergeKey = (input: AgentActivityInput) => JSON.stringify([input.projectId, input.keyId, input.kind, input.text, input.object ?? '', input.ok]);

/** 没有 MongoDB 的实例（分支预览、本地）用内存，重启后清空。 */
export class MemoryAgentActivityStore implements AgentActivityStore {
  private rows: AgentActivity[] = [];
  constructor(private readonly now: () => Date = () => new Date(), private readonly max = 5_000) {}

  record(value: AgentActivityInput): void {
    const input = clip(value), at = this.now(), key = mergeKey(input);
    const index = input.kind === 'write' ? -1 : this.rows.map(row => mergeKey(row) === key && at.getTime() - Date.parse(row.firstAt) < agentActivityLimits.mergeMs).lastIndexOf(true);
    const previous = index < 0 ? undefined : this.rows.splice(index, 1)[0];
    this.rows.push(previous ? { ...previous, at: at.toISOString(), count: previous.count + 1 }
      : { ...input, id: randomUUID(), at: at.toISOString(), firstAt: at.toISOString(), count: 1 });
    if (this.rows.length > this.max) this.rows.splice(0, this.rows.length - this.max);
  }

  async recent(projectId: string, keyId: string, limit: number) {
    return this.rows.filter(row => row.projectId === projectId && row.keyId === keyId).slice(-limit).reverse();
  }

  async forDesign(projectId: string, designId: string, limit: number) {
    return this.rows.filter(row => row.projectId === projectId && row.designId === designId).slice(-limit).reverse();
  }

  async latest(projectId: string) {
    const result = new Map<string, { activeAt?: string; last: AgentActivity }>();
    for (const row of this.rows) {
      if (row.projectId !== projectId) continue;
      const previous = result.get(row.actor.id);
      const activeAt = row.kind === 'read' || !row.ok ? previous?.activeAt : row.at;
      const last = row.kind === 'read' && previous && previous.last.kind !== 'read' ? previous.last : row;
      result.set(row.actor.id, { last, ...(activeAt ? { activeAt } : {}) });
    }
    return result;
  }

  async close() { this.rows = []; }
}

export class MongoAgentActivityStore implements AgentActivityStore {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private dropped = 0;
  private writes = 0;
  private lastAt = 0;
  private readonly latestCache = new ExpiringReadCache<Awaited<ReturnType<AgentActivityStore['latest']>>>(5_000, 64);
  private constructor(private readonly client: MongoClient, private readonly collection: Collection<Stored>) {}

  static async connect(uri: string, databaseName: string): Promise<MongoAgentActivityStore> {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000, connectTimeoutMS: 5_000 });
    try { await client.connect(); }
    catch (error) { await client.close().catch(() => undefined); throw error; }
    const collection = client.db(databaseName).collection<Stored>('cds_agent_activity');
    const store = new MongoAgentActivityStore(client, collection);
    // 索引失败只告警：库还能写，数量上限也会兜底，下次启动再建。
    await store.ensureIndexes().catch(error => console.warn('[agent-activity] 索引建立失败，下次启动重试：', (error as Error).message));
    return store;
  }

  private async ensureIndexes() {
    await ensureIndexWithReconcile(this.collection, { at: 1 }, { name: 'ttl_at', expireAfterSeconds: agentActivityLimits.retentionDays * 86_400 });
    await ensureIndexWithReconcile(this.collection, { projectId: 1, keyId: 1, at: -1 }, { name: 'key_recent' });
    await ensureIndexWithReconcile(this.collection, { projectId: 1, 'actor.id': 1, at: -1 }, { name: 'actor_recent' });
    await ensureIndexWithReconcile(this.collection, { projectId: 1, designId: 1, at: -1 }, { name: 'design_recent', partialFilterExpression: { designId: { $type: 'string' } } });
    await ensureIndexWithReconcile(this.collection, { bucket: 1 }, { name: 'merge_bucket', unique: true, partialFilterExpression: { bucket: { $type: 'string' } } });
  }

  record(value: AgentActivityInput): void {
    // 记录是旁路：积压时丢弃并告警，绝不拖慢或影响原请求。
    if (this.pending >= agentActivityLimits.maxPending) {
      if (++this.dropped % 100 === 1) console.warn(`[agent-activity] 写入积压，已丢弃 ${this.dropped} 条读写记录`);
      return;
    }
    // 同一毫秒里的几次写入也要分得出先后，否则「最近一次」会随机。
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    const input = clip(value), at = new Date(this.lastAt);
    this.latestCache.delete(input.projectId);
    this.pending++;
    this.chain = this.chain.then(() => this.write(input, at))
      .catch(error => console.warn('[agent-activity] 读写记录写入失败：', (error as Error).message))
      .finally(() => { this.pending--; });
  }

  private async write(input: AgentActivityInput, at: Date) {
    if (input.kind === 'write') await this.collection.insertOne({ ...input, _id: randomUUID(), at, firstAt: at, count: 1 });
    else {
      const bucket = mergeKey(input) + Math.floor(at.getTime() / agentActivityLimits.mergeMs);
      await this.collection.updateOne({ bucket }, { $set: { at }, $inc: { count: 1 },
        $setOnInsert: { ...input, _id: randomUUID(), firstAt: at } }, { upsert: true });
    }
    if (++this.writes % 500 === 0) await this.prune();
  }

  private async prune() {
    const extra = await this.collection.estimatedDocumentCount() - agentActivityLimits.maxDocuments;
    if (extra <= 0) return;
    const edge = await this.collection.find().sort({ at: 1 }).skip(extra).limit(1).project<{ at: Date }>({ at: 1 }).next();
    if (edge) await this.collection.deleteMany({ at: { $lt: edge.at } });
  }

  private static view({ _id, at, firstAt, bucket: _bucket, reading: _reading, ...row }: Stored): AgentActivity {
    return { ...row, id: _id, at: at.toISOString(), firstAt: firstAt.toISOString() };
  }

  async recent(projectId: string, keyId: string, limit: number) {
    return (await this.collection.find({ projectId, keyId }).sort({ at: -1 }).limit(limit).toArray()).map(MongoAgentActivityStore.view);
  }

  async forDesign(projectId: string, designId: string, limit: number) {
    return (await this.collection.find({ projectId, designId }).sort({ at: -1 }).limit(limit).toArray()).map(MongoAgentActivityStore.view);
  }

  async latest(projectId: string) {
    const cached = this.latestCache.get(projectId);
    if (cached) return cached;
    await this.chain;
    const rows = await this.collection.aggregate<{ _id: string; last: Stored; activeAt: Date | null }>([
      { $match: { projectId } }, { $addFields: { reading: { $eq: ['$kind', 'read'] } } }, { $sort: { reading: 1, at: -1 } },
      { $group: { _id: '$actor.id', last: { $first: '$$ROOT' },
        activeAt: { $max: { $cond: [{ $and: [{ $ne: ['$kind', 'read'] }, '$ok'] }, '$at', null] } } } },
    ]).toArray();
    const value = new Map(rows.map(row => [row._id, { last: MongoAgentActivityStore.view(row.last),
      ...(row.activeAt ? { activeAt: row.activeAt.toISOString() } : {}) }]));
    this.latestCache.set(projectId, value);
    return value;
  }

  async close() { this.latestCache.clear(); await this.chain; await this.client.close(); }
}

/** 连不上 MongoDB 时退到内存并告警：读写记录是辅助，不能挡住 CDS 启动。 */
export async function agentActivityStoreFromEnv(): Promise<AgentActivityStore> {
  const uri = process.env.CDS_MONGO_URI;
  if (!uri) return new MemoryAgentActivityStore();
  try { return await MongoAgentActivityStore.connect(uri, process.env.CDS_MONGO_DB || 'cds_state_db'); }
  catch (error) {
    console.warn('[agent-activity] 连不上 MongoDB，读写记录只留在内存，重启后清空：', (error as Error).message);
    return new MemoryAgentActivityStore();
  }
}
