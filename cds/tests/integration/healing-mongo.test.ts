import { randomUUID } from 'node:crypto';
import { BSON, MongoClient } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealingService } from '../../src/services/healing.js';
import { HealingQueue, LEASE_MS, type HealingSignal } from '../../src/services/healing-queue.js';
import { MongoHealingStore } from '../../src/services/healing-store.js';
import { localDiagnosticAgent } from '../../src/services/healing-agent.js';
import { investigationDatabase, openInvestigations } from '../../src/services/healing-investigations.js';
import type { HealingLiveIssue } from '../../src/shared/healing.js';
import policy from '../lint/storage/policy.json';

const uri = process.env.CDS_TEST_MONGO_URI;
describe.skipIf(!uri)('自愈中心 · 真实 MongoDB', () => {
  let database: string;
  let client: MongoClient;
  let clock: number;
  const now = () => clock;
  const services: HealingService[] = [];
  function open() {
    const store = new MongoHealingStore(uri!, database);
    const service = new HealingService(store, { now });
    services.push(service);
    return { store, service, queue: new HealingQueue(store, now) };
  }
  const sample = (index = 0): HealingSignal => ({
    source: 'http', projectId: 'p' + (index % 2), operation: 'GET /branches/:id/resources/:resourceId/backups',
    code: 'backup_storage_unavailable', priority: 2, branchId: 'b' + index,
    evidence: { at: clock, requestId: '7111bafc', status: 503 },
  });

  beforeEach(async () => {
    database = 'cds_healing_test_' + randomUUID().slice(0, 8);
    clock = Date.now();
    client = await new MongoClient(uri!).connect();
  });
  afterEach(async () => {
    await Promise.all(services.splice(0).map(s => s.close()));
    await client.db(database).dropDatabase();
    await client.close();
  });

  it('隔离调查跨连接持久化，两个并发领取方只有一个能处理，回执可回读', async () => {
    const producer = openInvestigations(uri!, database);
    const a = openInvestigations(uri!, database), b = openInvestigations(uri!, database);
    const row: HealingLiveIssue = {
      id: 'historical', projectId: database, branchId: 'old', code: 'runtime.network.unconfirmed',
      source: 'deployment', operation: '分支部署', state: 'watching', attempts: 0, count: 3,
      firstSeenAt: clock, lastSeenAt: clock, activity: [], priority: 1, dayActivity: [[clock, 3]],
    };
    try {
      await producer.observe([row], clock);
      await producer.close();
      const claimed = (await Promise.all([a.claim(database), b.claim(database)])).filter(Boolean);
      expect(claimed).toHaveLength(1);
      const lease = claimed[0]!;
      expect(lease.work).toMatchObject({ occurrences: 3, deployments: 3, branches: 1 });
      for (const step of ['reproduced', 'verifying', 'verified'] as const) expect(await lease.advance(step)).toBe(true);
      const pr = { number: 101, sha: 'e'.repeat(40) };
      const proof = { reproduction: 'a'.repeat(40), fix: pr.sha, assertions: 3 };
      expect(await lease.prepare(pr.sha, proof)).toBe(true);
      expect(await lease.submit(pr)).toBe(true);
      await b.observe([row], clock);
      expect(await a.claim(database)).toBeUndefined();
      expect(await b.status(row)).toEqual({ stage: 'submitted', pr: { ...pr, proof } });
      expect((await open().service.list({})).matching).toBe(0);
      const saved = await client.db(investigationDatabase(database)).collection('cds_healing_issues').findOne({});
      expect(saved?.history[0].submission).toEqual({ sha: pr.sha, proof });
      expect(saved?.purgeAt.getTime() - saved?.history[0].endedAt).toBe(30 * 86_400_000);
      // Exercise the full document budget, including the atomic submission and the remote receipt.
      const bins = (count: number, ms: number) => Array.from({ length: count }, (_, i) => [clock - i * ms, 1]);
      const full = { ...saved, activity: bins(720, 5000), dayActivity: bins(1440, 60_000),
        evidence: Array(100).fill(saved!.evidence[0]), history: Array(10).fill(saved!.history[0]),
        recentBatches: Array(64).fill(randomUUID()) };
      expect(BSON.serialize(full).byteLength).toBeLessThan(policy['Mongo.src/services/healing-store.ts#connect.1'].maxBytes);
    } finally {
      await Promise.all([producer.close(), a.close(), b.close()]);
      await client.db(investigationDatabase(database)).dropDatabase();
    }
  });

  it('完整 BSON 达到预算仍可写入，新增或替换超出一字节即拒绝且保留上一版', async () => {
    const { store, service } = open();
    const id = service.capture(sample())!;
    await service.flush();
    const row = (await store.read(id))!;
    const { maxBytes } = policy['Mongo.src/services/healing-store.ts#connect.1'];
    const size = () => BSON.serialize({ ...row, _id: id }).byteLength;
    row.revision++;
    row.operation += 'x'.repeat(maxBytes - size());
    expect(size()).toBe(maxBytes);
    expect(await store.save(row)).toBe(true);
    row.operation += 'x';
    row.revision++;
    await expect(store.save(row)).rejects.toThrow('healing_document_too_large');
    expect((await store.read(id))?.revision).toBe(2);
    const other = 'b'.repeat(id.length);
    await expect(store.save({ ...row, id: other, revision: 1 })).rejects.toThrow('healing_document_too_large');
    expect(await store.read(other)).toBeUndefined();
  });

  it('首次连库失败会关闭半开连接，再次写入仍保留原有观测', async () => {
    const { service } = open();
    const connect = vi.spyOn(MongoClient.prototype, 'connect').mockRejectedValueOnce(new Error('暂不可用'));
    const close = vi.spyOn(MongoClient.prototype, 'close');
    try {
      service.capture(sample());
      await expect(service.flush()).rejects.toThrow('暂不可用');
      expect(close).toHaveBeenCalledTimes(1);
      await service.flush();
      expect(await service.list({})).toMatchObject({
        matching: 1, totals: { events: 1 }, collector: { pending: 0, dropped: 0, degraded: false },
      });
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
      connect.mockRestore();
    }
  });

  it.each([32, 63, 64, 96])('写入确认丢失，另一采集端追加 %i 批后重试不重复累计', async batches => {
    const a = open(), b = open();
    const save = a.store.save.bind(a.store);
    vi.spyOn(a.store, 'save').mockImplementationOnce(async row => {
      expect(await save(row)).toBe(true);
      // Keep the first call in flight so the background retry cannot win the race.
      for (let n = 0; n < batches; n++) {
        b.service.capture(sample());
        await b.service.flush();
      }
      throw new Error('lost ack');
    });
    const id = a.service.capture(sample())!;
    await expect(a.service.flush()).rejects.toThrow('lost ack');
    a.service.capture(sample(1));
    await a.service.flush();
    const row = (await a.store.read(id))!;
    expect(row.count).toBe(batches + 1);
    expect(row.evidence).toHaveLength(batches + 1);
    expect(row.activity).toEqual([[Math.floor(clock / 5000) * 5000, batches + 1]]);
    expect(await a.service.list({})).toMatchObject({
      matching: 2, totals: { events: batches + 2 }, collector: { pending: 0, dropped: 0 },
    });
    expect(a.service.health().unconfirmed).toBe(batches < 64 ? 0 : 1);
  });

  it('两个采集端并发归集 100 次，两个消费者只有一个拿到租约，重复完成仅一份结果', async () => {
    const a = open(), b = open();
    for (let i = 0; i < 100; i++) (i % 2 ? a : b).service.capture(sample());
    await Promise.all([a.service.flush(), b.service.flush()]);
    const page = await a.service.list({ requestId: '7111bafc' });
    expect(page).toMatchObject({ matching: 1, totals: { events: 100, byState: { queued: 1 } } });
    const leases = (await Promise.all([a.queue.claim('one'), b.queue.claim('two')])).filter(Boolean);
    expect(leases).toHaveLength(1);
    const lease = leases[0]!;
    const result = await localDiagnosticAgent.diagnose(lease.task, new AbortController().signal);
    a.service.capture(sample());
    const outcomes = await Promise.all([a.queue.complete(lease, result), b.queue.complete(lease, result), a.service.flush()]);
    expect(outcomes.filter(value => value === true)).toHaveLength(1);
    const issue = (await b.service.detail(lease.task.id))!;
    expect(issue).toMatchObject({ count: 101, state: 'diagnosed', attempts: 1 });
    expect(issue.history).toHaveLength(1);
    expect(issue.history[0].observedCount).toBe(100);
    expect(issue.evidence).toHaveLength(100);
    expect(JSON.stringify(issue)).not.toMatch(/leaseHash|recentBatches|purgeAt|revision/);
    const persisted = await client.db(database).collection('cds_healing_issues').findOne({});
    expect(persisted?.purgeAt).toBeInstanceOf(Date);
    expect(persisted?.leaseHash).toBeUndefined();
  });

  it('重启后按原截止时间恢复，失效回写不能覆盖后继任务，按项目查询不会串数据', async () => {
    const a = open();
    a.service.capture(sample(0)); a.service.capture(sample(1));
    await a.service.flush();
    const scoped = new HealingQueue(a.store, now, 'p0');
    const lease = (await scoped.claim('old'))!;
    clock += 60_000;
    expect(await scoped.heartbeat(lease)).toBe(true);
    await a.service.close();
    const b = open(), after = new HealingQueue(b.store, now, 'p0');
    expect(await after.claim('early')).toBeUndefined();
    expect(await new HealingQueue(b.store, now, 'p1').detail(lease.task.id)).toBeUndefined();
    clock += LEASE_MS;
    const result = await localDiagnosticAgent.diagnose(lease.task, new AbortController().signal);
    expect(await after.complete(lease, result)).toBe(false);
    const replacement = (await after.claim('new'))!;
    expect(await after.complete(replacement, result)).toBe(true);
    expect(await after.complete(lease, result)).toBe(false);
    expect((await b.service.list({ projectId: 'p1' })).totals.byState.queued).toBe(1);
    expect((await b.service.list({ projectId: 'p0' })).totals.byState.diagnosed).toBe(1);
    const history = (await after.detail(lease.task.id))!.history;
    expect(history.map(attempt => attempt.status)).toEqual(['expired', 'completed']);
  });

  it('高频计数与问题原子落库，跨进程只读投影保留起止时间和完整分桶', async () => {
    const { service: first } = open();
    const { service: second } = open();
    const at = Math.floor(clock / 5_000) * 5_000;
    for (let i = 0; i < 500; i++) {
      const row = sample();
      row.evidence.at = at - (i % 2) * 5_000;
      (i % 2 ? first : second).capture(row);
    }
    await Promise.all([first.flush(), second.flush()]);
    const before = await first.live();
    expect(before.issues).toMatchObject([{ count: 500, state: 'queued', activity: [[at - 5_000, 250], [at, 250]] }]);
    expect((await first.detail(before.issues[0].id))!.evidence).toHaveLength(100);
    expect(await second.runAvailable()).toBe(1);
    const after = await open().service.live();
    expect(after.issues).toMatchObject([{ count: 500, state: 'diagnosed', startedAt: clock, endedAt: clock,
      activity: before.issues[0].activity }]);
    expect(JSON.stringify(after)).not.toMatch(/evidence|leaseHash|recentBatches|history|diagnosis|rankAt/);
  });

  it('一整天每五秒一次写入仍符合容量约束，重新打开按分钟过期且看板只传 60 段', async () => {
    const { queue, store, service } = open();
    clock = Math.floor(clock / 60_000) * 60_000 + 55_000;
    const events = Array.from({ length: 24 * 720 }, (_, index) => ({
      ...sample(), evidence: { ...sample().evidence, at: clock - index * 5_000 },
    })).reverse();
    for (let i = 0; i < events.length; i += 270) {
      const batch = { id: randomUUID(), events: events.slice(i, i + 270) };
      await queue.append(batch);
      await queue.append(batch);
    }
    expect(await service.runAvailable()).toBe(1);
    const day = (await open().service.live()).issues[0];
    const stored = (await store.read(day.id))!;
    expect(stored.dayActivity).toHaveLength(1440);
    expect(stored.activity).toHaveLength(720);
    expect(stored.recentBatches).toHaveLength(64);
    expect(stored.evidence).toHaveLength(100);
    expect(BSON.calculateObjectSize({ ...stored, _id: day.id }, { ignoreUndefined: true }))
      .toBeLessThan(policy['Mongo.src/services/healing-store.ts#connect.1'].maxBytes);
    expect(day.dayActivity).toHaveLength(60);
    expect(day.dayActivity!.every(([, count]) => count === 288)).toBe(true);
    expect(day.diagnosedAt).toBe(clock);
    clock += 60_000;
    const next = (await open().service.live()).issues[0];
    expect(next.dayActivity!.reduce((sum, [, n]) => sum + n, 0)).toBe(events.length - 12);
    expect(next.count).toBe(events.length);
  }, 30_000);

  it('只读 Agent 连续处理 30 条问题，重启后无重复，列表分页可读', async () => {
    const { service } = open();
    for (let i = 0; i < 30; i++) service.capture(sample(i));
    await service.flush();
    expect(await service.runAvailable()).toBe(30);
    await service.close();
    const restored = open();
    expect(await restored.service.runAvailable()).toBe(0);
    const page = await restored.service.list({ state: 'diagnosed' });
    expect(page).toMatchObject({ matching: 30, totals: { events: 30, byState: { diagnosed: 30 } } });
    const next = await restored.service.list({ page: 2 });
    const ids = new Set([...page.issues, ...next.issues].map(item => item.id));
    expect(ids.size).toBe(30);
    for (const id of ids) {
      const detail = await restored.service.detail(id);
      expect(detail?.history).toHaveLength(1);
      expect(detail?.history[0].diagnosis?.area).toBe('storage');
    }
  });

  it('领取方的时间仍在有效期内，但写入到达数据库时已经过期', async () => {
    clock = Date.now() - LEASE_MS - 1000;
    const { service, queue } = open();
    service.capture(sample());
    await service.flush();
    const old = (await queue.claim('old'))!;
    expect(old.expiresAt).toBeGreaterThan(clock);
    expect(old.expiresAt).toBeLessThan(Date.now());
    const result = await localDiagnosticAgent.diagnose(old.task, new AbortController().signal);
    expect(await queue.complete(old, result)).toBe(false);
    clock = Date.now();
    expect(await service.runAvailable()).toBe(1);
    const history = (await service.detail(old.task.id))!.history;
    expect(history.map(item => item.status)).toEqual(['expired', 'completed']);
  });
});
