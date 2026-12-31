import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BSON } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseOrder } from '../../src/domain/release-order.js';
import {
  KEEP_RELEASE_ORDER_DAYS, MAX_RELEASE_ENV_BYTES, MAX_RELEASE_ORDER_BYTES, MAX_RELEASE_ORDERS_PER_PROJECT,
  openLocalReleaseOrderStore, ReleaseOrderCapacityError, ReleaseOrderStore, type ReleaseOrderBackend,
} from '../../src/services/release-order-store.js';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 86_400_000;
const order = (number: number, extra: Partial<ReleaseOrder> = {}): ReleaseOrder => ({
  id: `ord_${number}`, number, projectId: 'p1', commitSha: 'a'.repeat(40), branchId: 'b1', branchName: 'main', trigger: 'manual', createdBy: 'user:1:lin',
  createdAt: new Date(T0 + number * 1000).toISOString(), finishedAt: new Date(T0 + number * 1000).toISOString(), note: '', status: 'success',
  waves: [{ name: '发布', observeMin: 0, items: [{ targetId: 'prod', targetName: '生产', state: 'success', runId: `run-${number}` }] }], events: [], ...extra });

describe('发布单存储', () => {
  let root: string; let file: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-order-store-')); file = path.join(root, 'orders.json'); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

  it('重新打开后发布单、单号和环境信息都接得上；读出来的是副本', async () => {
    const store = openLocalReleaseOrderStore(file, () => T0);
    store.save(order(store.nextNumber('p1')));
    store.patchEnvironment({ id: 'prod', projectId: 'p1' }, { shortName: '生产', audience: 'internal' });
    store.patchEnvironment({ id: 'prod', projectId: 'p1' }, { audience: 'customer' });
    store.get('ord_1')!.waves[0].items[0].state = 'failed';
    await store.close();
    const again = openLocalReleaseOrderStore(file, () => T0);
    expect(again.get('ord_1')?.waves[0].items[0].state).toBe('success');
    expect(again.orderIdOfRun('run-1')).toBe('ord_1');
    expect(again.environment('prod')).toMatchObject({ shortName: '生产', audience: 'customer' });
    expect(again.nextNumber('p1')).toBe(2);
    expect(again.nextNumber('p2')).toBe(1);
  });

  it('只淘汰已经结束的：超出条数或天数的清掉，进行中的和最新一张一直留着', () => {
    let now = T0 + DAY;
    const store = openLocalReleaseOrderStore(undefined, () => now);
    store.save(order(1, { status: 'scheduled', finishedAt: undefined }));
    for (let number = 2; number <= MAX_RELEASE_ORDERS_PER_PROJECT + 10; number += 1) store.save(order(number));
    const kept = store.list('p1');
    expect(kept.filter(row => row.status === 'success')).toHaveLength(MAX_RELEASE_ORDERS_PER_PROJECT);
    expect(kept.at(-1)?.id).toBe('ord_1');
    now += (KEEP_RELEASE_ORDER_DAYS + 1) * DAY;
    store.save(order(500, { projectId: 'p1', createdAt: new Date(now).toISOString(), finishedAt: new Date(now).toISOString() }));
    expect(store.list('p1').map(row => row.id)).toEqual(['ord_500', 'ord_1']);
    expect(store.nextNumber('p1')).toBe(501);
  });

  it('过期后只剩最新一张时，单号不会从头开始', async () => {
    const store = openLocalReleaseOrderStore(file, () => T0);
    for (const number of [1, 2, 3]) store.save(order(number));
    await store.close();
    const later = openLocalReleaseOrderStore(file, () => T0 + 400 * DAY);
    expect(later.list('p1').map(row => row.number)).toEqual([3]);
    expect(later.nextNumber('p1')).toBe(4);
  });

  it('超过单份上限时拒绝这次改动并保留上一版；按入口限制能写出的最大单子放得下', () => {
    const store = openLocalReleaseOrderStore();
    store.save(order(1));
    expect(() => store.save(order(1, { note: '长'.repeat(MAX_RELEASE_ORDER_BYTES) }))).toThrow(ReleaseOrderCapacityError);
    expect(store.get('ord_1')?.note).toBe('');
    const word = (size: number) => '长'.repeat(size);
    const biggest = order(2, { note: word(200), haltedReason: word(200), idempotencyKey: 'k'.repeat(128), idempotencyFingerprint: word(1000),
      waves: Array.from({ length: 10 }, (_, wave) => ({ name: word(40), observeMin: 1440, startedAt: new Date(T0).toISOString(), observeUntil: new Date(T0).toISOString(),
        items: Array.from({ length: 3 }, (_unused, item) => ({ targetId: `rt_${wave}_${item}`, targetName: word(100), state: 'failed' as const, runId: `rr_${'0'.repeat(24)}`, startedAt: new Date(T0).toISOString(),
          finishedAt: new Date(T0).toISOString(), error: word(1000), authorizationId: `ra_${'0'.repeat(24)}` })) })),
      events: Array.from({ length: 80 }, () => ({ at: new Date(T0).toISOString(), text: word(300), tone: 'bad' as const })) });
    store.save(biggest);
    expect(BSON.calculateObjectSize({ _id: biggest.id, order: biggest })).toBeLessThan(MAX_RELEASE_ORDER_BYTES);
  });

  it('环境显示信息同样有上限', () => {
    const store = openLocalReleaseOrderStore();
    const target = { id: 'prod', projectId: 'p1' };
    store.patchEnvironment(target, { recheck: { runId: 'r1', at: '', by: 'user:1:lin', ok: true, message: '长'.repeat(300) } });
    expect(() => store.patchEnvironment(target, { shortName: 'x'.repeat(MAX_RELEASE_ENV_BYTES) })).toThrow(ReleaseOrderCapacityError);
    expect(store.environment('prod')?.recheck?.ok).toBe(true);
  });

  it('写不下去时 flush 报错、改动不丢；恢复后补写最新一版', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true; const written: string[] = [];
    const backend: ReleaseOrderBackend = {
      write: async changes => { if (broken) throw new Error('库断了'); for (const [id, row] of changes.orders) written.push(`${id}:${row?.note}`); },
      close: async () => {} };
    const store = new ReleaseOrderStore(backend);
    store.save(order(1, { note: '旧' }));
    await expect(store.flush()).rejects.toThrow('库断了');
    store.save(order(1, { note: '新' }));
    broken = false;
    await store.flush();
    expect(written).toEqual(['ord_1:新']);
  });

  it('关闭时先写完手头的改动，之后拒绝再写', async () => {
    const store = openLocalReleaseOrderStore(file, () => T0);
    store.save(order(1));
    await store.close();
    expect(() => store.save(order(2))).toThrow('已关闭');
    expect(openLocalReleaseOrderStore(file, () => T0).list().map(row => row.id)).toEqual(['ord_1']);
  });

  it('文件坏了要报错，不当成没有发布单', () => {
    fs.writeFileSync(file, '{"orders": [');
    expect(() => openLocalReleaseOrderStore(file)).toThrow();
  });
});
