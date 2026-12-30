import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseOrder } from '../../src/domain/release-order.js';
import { MAX_RELEASE_ORDERS_PER_PROJECT, openMongoReleaseOrderStore } from '../../src/services/release-order-store.js';

const uri = process.env.CDS_TEST_MONGO_URI;
const at = (minute: number) => new Date(Date.now() - 3_600_000 + minute * 1000).toISOString();
const order = (number: number, extra: Partial<ReleaseOrder> = {}): ReleaseOrder => ({
  id: `ord_${number}`, number, projectId: 'p1', commitSha: 'a'.repeat(40), branchId: 'b1', branchName: 'main', trigger: 'manual', createdBy: 'user:1:lin',
  createdAt: at(number), finishedAt: at(number), note: '', status: 'success',
  waves: [{ name: '发布', observeMin: 0, items: [{ targetId: 'prod', targetName: '生产', state: 'success', runId: `run-${number}` }] }], events: [], ...extra });

describe.skipIf(!uri)('发布单存储 · 真实 MongoDB', () => {
  let database: string; let client: MongoClient;
  beforeEach(async () => { database = `cds_orders_test_${randomUUID().slice(0, 8)}`; client = await new MongoClient(uri!).connect(); });
  afterEach(async () => { await client.db(database).dropDatabase(); await client.close(); });

  it('每张单一份文档，重连后原样读回，单号接得上，淘汰的真从库里删掉', async () => {
    const store = await openMongoReleaseOrderStore(uri!, database);
    store.save(order(1, { status: 'scheduled', finishedAt: undefined, scheduledAt: at(9000) }));
    for (let number = 2; number <= MAX_RELEASE_ORDERS_PER_PROJECT + 6; number += 1) store.save(order(number));
    store.patchEnvironment({ id: 'prod', projectId: 'p1' }, { shortName: '生产', audience: 'customer' });
    await store.flush();
    expect(await client.db(database).collection('cds_release_orders').countDocuments()).toBe(MAX_RELEASE_ORDERS_PER_PROJECT + 1);
    const before = store.list('p1');
    await store.close();

    const again = await openMongoReleaseOrderStore(uri!, database);
    expect(JSON.parse(JSON.stringify(again.list('p1')))).toEqual(JSON.parse(JSON.stringify(before)));
    expect(again.get('ord_1')?.status).toBe('scheduled');
    expect(again.nextNumber('p1')).toBe(MAX_RELEASE_ORDERS_PER_PROJECT + 7);
    expect(again.environment('prod')).toEqual({ targetId: 'prod', projectId: 'p1', shortName: '生产', audience: 'customer' });
    await again.close();
  });

  it('库连不上时打开就报错，不给一份空列表', async () => {
    await expect(openMongoReleaseOrderStore('mongodb://127.0.0.1:1/?directConnection=true&serverSelectionTimeoutMS=300', database)).rejects.toThrow();
  }, 15_000);
});
