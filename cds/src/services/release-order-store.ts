/**
 * 发布单与环境显示信息的独立存储。
 *
 * 发布单会一直增加，不能嵌进全局状态文档：一张单一份文档，单份有字节上限，结束后按条数和天数淘汰。
 * CDS 主控是单写者（旧进程退出后新进程才恢复状态），所以读走内存副本，写按顺序落盘；
 * 真正派发之前必须 await flush()，没落稳就不许开始执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { BSON, MongoClient, type Collection } from 'mongodb';
import { isReleaseOrderEnded, releaseOrderItems, type ReleaseOrder } from '../domain/release-order.js';
import { mongoReadMeter } from './mongo-read-meter.js';

/** 每个项目保留最近多少张已结束的发布单。进行中和计划中的不计入，也绝不淘汰。 */
export const MAX_RELEASE_ORDERS_PER_PROJECT = 120;
export const KEEP_RELEASE_ORDER_DAYS = 180;
export const MAX_RELEASE_ORDER_BYTES = 256 * 1024;
export const MAX_RELEASE_ENV_BYTES = 4 * 1024;
const ORDERS = 'cds_release_orders';
const ENVIRONMENTS = 'cds_release_environments';
const RETRY_MS = 2_000;

/** 只影响显示的环境信息，加上「处理完重新检查过」的结论。每个环境一份。 */
export interface ReleaseEnvironmentNote {
  targetId: string;
  projectId: string;
  /** 矩阵列头用的短名。 */
  shortName?: string;
  /** 自己用还是给客户用。只影响分组和默认分波，缺省按自己用。 */
  audience?: 'internal' | 'customer';
  /** 最近一次失败处理完、重新跑过发布前检查的结论。只说明「可以再发」，不改写失败本身。 */
  recheck?: { runId: string; at: string; by: string; ok: boolean; message: string };
}

type OrderDoc = { _id: string; order: ReleaseOrder };
type EnvironmentDoc = ReleaseEnvironmentNote & { _id: string };
type Snapshot = { orders: ReleaseOrder[]; environments: ReleaseEnvironmentNote[] };
/** 一批改动：值为 undefined 表示删除。 */
type Changes = { orders: Map<string, ReleaseOrder | undefined>; environments: Map<string, ReleaseEnvironmentNote | undefined> };

export interface ReleaseOrderBackend {
  write(changes: Changes, all: () => Snapshot): Promise<void>;
  close(): Promise<void>;
}

export class ReleaseOrderCapacityError extends RangeError {}

export class ReleaseOrderStore {
  private readonly orders = new Map<string, ReleaseOrder>();
  private readonly environments = new Map<string, ReleaseEnvironmentNote>();
  private readonly numbers = new Map<string, number>();
  private pending: Changes = { orders: new Map(), environments: new Map() };
  private writing: Promise<void> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly backend: ReleaseOrderBackend, loaded: Snapshot = { orders: [], environments: [] }, private readonly now: () => number = Date.now) {
    for (const order of loaded.orders) {
      this.orders.set(order.id, order);
      this.numbers.set(order.projectId, Math.max(this.numbers.get(order.projectId) || 0, order.number));
    }
    for (const row of loaded.environments) this.environments.set(row.targetId, row);
    for (const projectId of this.numbers.keys()) this.prune(projectId);
  }

  list(projectId?: string): ReleaseOrder[] {
    return [...this.orders.values()].filter(order => !projectId || order.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number).map(order => structuredClone(order));
  }
  get(id: string): ReleaseOrder | undefined { return structuredClone(this.orders.get(id)); }

  /** 单号按项目递增。每个项目最新的一张单永不淘汰，重启后也接得上。 */
  nextNumber(projectId: string): number {
    const next = (this.numbers.get(projectId) || 0) + 1;
    this.numbers.set(projectId, next);
    return next;
  }

  save(order: ReleaseOrder): void {
    this.assertOpen();
    const row = structuredClone(order);
    if (BSON.calculateObjectSize({ _id: row.id, order: row }, { ignoreUndefined: true }) > MAX_RELEASE_ORDER_BYTES) throw new ReleaseOrderCapacityError('发布单内容太多，没有保存这次改动');
    this.orders.set(row.id, row);
    this.pending.orders.set(row.id, row);
    this.numbers.set(row.projectId, Math.max(this.numbers.get(row.projectId) || 0, row.number));
    this.prune(row.projectId);
    this.schedule();
  }

  /** 执行记录 → 发布单。关系只存在发布单这一侧。 */
  orderIdOfRun(runId: string): string | undefined {
    for (const order of this.orders.values()) if (releaseOrderItems(order).some(item => item.runId === runId)) return order.id;
    return undefined;
  }

  environment(targetId: string): ReleaseEnvironmentNote | undefined { return structuredClone(this.environments.get(targetId)); }
  patchEnvironment(target: { id: string; projectId: string }, patch: Omit<Partial<ReleaseEnvironmentNote>, 'targetId' | 'projectId'>): void {
    this.assertOpen();
    const row: ReleaseEnvironmentNote = { ...this.environments.get(target.id), ...structuredClone(patch), targetId: target.id, projectId: target.projectId };
    if (BSON.calculateObjectSize({ ...row, _id: row.targetId }, { ignoreUndefined: true }) > MAX_RELEASE_ENV_BYTES) throw new ReleaseOrderCapacityError('环境显示信息过长，没有保存');
    this.environments.set(target.id, row);
    this.pending.environments.set(target.id, row);
    this.schedule();
  }

  /** 等到目前为止的改动全部落稳；落不稳就抛错，由调用方决定不往下走。 */
  async flush(): Promise<void> {
    while (this.writing || this.pending.orders.size || this.pending.environments.size) await (this.writing ??= this.pump());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    try { await this.flush(); } finally { await this.backend.close(); }
  }

  private assertOpen(): void { if (this.closed) throw new Error('发布单存储已关闭，没有保存'); }

  /** 只淘汰已经结束的旧单；执行记录本身按 release-retention 单独保留。 */
  private prune(projectId: string): void {
    const mine = this.list(projectId);
    const newest = mine.reduce<ReleaseOrder | undefined>((top, order) => !top || order.number > top.number ? order : top, undefined);
    const cutoff = this.now() - KEEP_RELEASE_ORDER_DAYS * 86_400_000;
    mine.filter(isReleaseOrderEnded).forEach((order, index) => {
      if (order.id === newest?.id || (index < MAX_RELEASE_ORDERS_PER_PROJECT && Date.parse(order.finishedAt || order.createdAt) >= cutoff)) return;
      this.orders.delete(order.id);
      this.pending.orders.set(order.id, undefined);
    });
  }

  private schedule(): void {
    if (this.writing || this.retry || this.closed) return;
    this.writing = this.pump();
    // 没有人在等这一次写：告警并稍后重试，改动仍留在待写里。
    this.writing.catch(error => {
      console.error(`[release-order] 发布单没有落盘，稍后重试: ${error instanceof Error ? error.message : String(error)}`);
      this.retry ??= setTimeout(() => { this.retry = undefined; this.schedule(); }, RETRY_MS);
      this.retry.unref?.();
    });
  }

  private async pump(): Promise<void> {
    await Promise.resolve();
    const batch = this.pending;
    this.pending = { orders: new Map(), environments: new Map() };
    try {
      await this.backend.write(batch, () => ({ orders: [...this.orders.values()], environments: [...this.environments.values()] }));
    } catch (error) {
      // 写失败期间又改过的以新的为准。
      this.pending = { orders: new Map([...batch.orders, ...this.pending.orders]), environments: new Map([...batch.environments, ...this.pending.environments]) };
      throw error;
    } finally { this.writing = undefined; }
    if (this.pending.orders.size || this.pending.environments.size) this.schedule();
  }
}

/** 单机 JSON 模式。filename 为空时只留在内存里，供测试和隔离预览。 */
export function openLocalReleaseOrderStore(filename?: string, now?: () => number): ReleaseOrderStore {
  let loaded: Snapshot | undefined;
  // 文件坏了要停在这里报出来：当成没有发布单，会让排好的计划悄悄消失。
  if (filename && fs.existsSync(filename)) loaded = JSON.parse(fs.readFileSync(filename, 'utf8')) as Snapshot;
  return new ReleaseOrderStore({
    async write(_changes, all) {
      if (!filename) return;
      await fs.promises.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
      const next = `${filename}.next`;
      await fs.promises.writeFile(next, JSON.stringify(all()), { mode: 0o600, flush: true });
      await fs.promises.rename(next, filename);
    },
    async close() { /* 没有连接要关 */ },
  }, loaded, now);
}

export async function openMongoReleaseOrderStore(uri: string, database: string): Promise<ReleaseOrderStore> {
  const client = new MongoClient(uri, { maxPoolSize: 2, serverSelectionTimeoutMS: 5_000, ignoreUndefined: true });
  try {
    await client.connect();
    const orders: Collection<OrderDoc> = client.db(database).collection<OrderDoc>(ORDERS);
    const environments: Collection<EnvironmentDoc> = client.db(database).collection<EnvironmentDoc>(ENVIRONMENTS);
    const [orderDocs, environmentDocs] = await Promise.all([
      mongoReadMeter.read(ORDERS, orders.find({})), mongoReadMeter.read(ENVIRONMENTS, environments.find({}))]);
    return new ReleaseOrderStore({
      async write(changes) {
        const writes: Promise<unknown>[] = [];
        if (changes.orders.size) writes.push(orders.bulkWrite([...changes.orders].map(([_id, order]) => order
          ? { replaceOne: { filter: { _id }, replacement: { order }, upsert: true } } : { deleteOne: { filter: { _id } } })));
        if (changes.environments.size) writes.push(environments.bulkWrite([...changes.environments].map(([_id, row]) => row
          ? { replaceOne: { filter: { _id }, replacement: row, upsert: true } } : { deleteOne: { filter: { _id } } })));
        await Promise.all(writes);
      },
      close: () => client.close(),
    }, { orders: orderDocs.map(doc => doc.order), environments: environmentDocs.map(({ _id, ...row }) => row) });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}
