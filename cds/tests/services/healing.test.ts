import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiIncidentRecorder } from '../../src/services/api-incidents.js';
import { HealingService } from '../../src/services/healing.js';
import { fingerprint, HealingQueue, LEASE_MS, type HealingSignal } from '../../src/services/healing-queue.js';
import { healingSources } from '../../src/services/healing-sources.js';
import { LocalHealingStore } from '../../src/services/healing-store.js';
import { createHealingPreview } from '../../src/services/healing-preview.js';
import { HEALING_LIVE_LIMIT, HEALING_SLOT_MS } from '../../src/shared/healing.js';
import { localDiagnosticAgent } from '../../src/services/healing-agent.js';
import { PlatformTaskRegistry } from '../../src/services/platform-tasks.js';
import type { DeploymentRun, ScheduledJobRun } from '../../src/types.js';

describe('自愈问题池与只读任务', () => {
  let root: string, filename: string, clock: number;
  let store: LocalHealingStore, service: HealingService, queue: HealingQueue;
  const now = () => clock;
  const signal = (patch: Partial<HealingSignal> = {}): HealingSignal => ({
    projectId: 'p1', branchId: 'b1', source: 'http', operation: 'GET /tasks/:id',
    priority: 2, code: 'http_500', evidence: { at: clock, requestId: '7111bafc', status: 500 }, ...patch,
  });

  beforeEach(async () => {
    clock = Date.now();
    root = await mkdtemp(path.join(tmpdir(), 'cds-healing-'));
    filename = path.join(root, 'store.json');
    store = new LocalHealingStore(filename);
    queue = new HealingQueue(store, now);
    service = new HealingService(store, { now });
  });
  afterEach(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  it('同一批次重放不增加分桶，迟到的旧数据不会冲掉最近一小时的计数', async () => {
    const at = Math.floor(clock / HEALING_SLOT_MS) * HEALING_SLOT_MS;
    const rows = [at, at - 3_600_000, at - 3_595_000, at, at - 5_000].map(at => signal({ evidence: { at } }));
    await queue.append({ id: 'events', events: rows });
    await queue.append({ id: 'events', events: rows });
    const page = await service.live();
    expect(page.issues).toMatchObject([{ count: 5, activity: [[at - 3_595_000, 1], [at - 5_000, 1], [at, 2]] }]);
    const previous = await store.read(page.issues[0].id);
    delete previous!.activity;
    previous!.count = 130;
    previous!.evidence = previous!.evidence.slice(-3);
    previous!.revision++;
    expect(await store.save(previous!)).toBe(true);
    clock += 2_000;
    expect((await service.live()).issues[0].incompleteBefore).toBe(at - 5_000);
    clock += 3_600_000;
    expect((await service.live()).issues[0]).toMatchObject({ count: 130, activity: [] });
    expect((await service.detail(page.issues[0].id))?.evidence).toHaveLength(3);
  });

  it('慢读取超过缓存窗口仍复用在途请求，读取成功后再开始计时', async () => {
    const recent = vi.spyOn(store, 'recent');
    const first = service.live();
    clock += 2_000;
    expect(service.live()).toBe(first);
    expect((await first).asOf).toBe(clock);
    clock += 999;
    expect(service.live()).toBe(first);
    clock += 1;
    await service.live();
    expect(recent).toHaveBeenCalledTimes(2);
  });

  it('多个看板合并短时间内的读取，失败可重试，截断明确且不影响问题池分页', async () => {
    const memory = new LocalHealingStore(null);
    const live = new HealingService(memory, { now });
    try {
      for (let i = 0; i <= HEALING_LIVE_LIMIT; i++) live.capture(signal({ target: String(i), evidence: { at: clock - i } }));
      await live.flush();
      const recent = vi.spyOn(memory, 'recent').mockRejectedValueOnce(new Error('offline'));
      await expect(live.live()).rejects.toThrow('offline');
      const pages = await Promise.all([live.live(), live.live(), live.live()]);
      expect(recent).toHaveBeenCalledTimes(2);
      expect(pages[0].truncated).toBe(true);
      expect(pages[0].issues).toHaveLength(HEALING_LIVE_LIMIT);
      expect(pages[0].issues[0].lastSeenAt).toBe(clock);
      expect((await live.list({})).matching).toBe(HEALING_LIVE_LIMIT + 1);
    } finally { await live.close(); }
  });

  it('预览按访问推进隔离队列，相同 ID 确实经历领取、完成和结果回读', async () => {
    const preview = createHealingPreview(now);
    try {
      const first = await (await preview.read(true)).live();
      const steps = new Map(first.issues.map(row => [row.id, row.state]));
      clock += 2_000;
      const next = await (await preview.read(true)).live();
      expect(next.issues.some(row => steps.get(row.id) === 'queued' && row.state === 'diagnosing')).toBe(true);
      const done = next.issues.find(row => steps.get(row.id) === 'diagnosing' && row.state === 'diagnosed')!;
      expect((await (await preview.read()).detail(done.id))?.history.at(-1)?.diagnosis).toBeDefined();
      expect((await service.live()).issues).toEqual([]);
    } finally { await preview.close(); }
  });

  it('同类备份页错误 100 次只生成一条问题，日志照常限流，恢复信号不等于修复', async () => {
    const sources = healingSources(service, { getBranch: () => undefined, getProject: () => undefined }, now);
    const log = { record: vi.fn() };
    const observe = createApiIncidentRecorder(log, now, sources.http);
    const hit = (status: number, id: string, query: string, suppressed = false) => {
      const req = {
        method: 'GET', originalUrl: '/_cds/api/branches/b1/resources/infra%3Amysql-private/backups?token=' + query,
        headers: { authorization: 'private-token' }, body: { private: 'password' },
        route: { path: '/branches/:id/resources/:resourceId/backups' },
      } as unknown as Request;
      const res = { statusCode: status, locals: {
        cdsSuppressRequestDetails: suppressed, cdsIncidentTarget: { projectId: 'p1', branchId: 'b1' },
        cdsRequestId: id, cdsIncidentCode: 'mkdir: /data/cds/prd-agent/backups: Read-only file system',
      } } as Response;
      observe(req, res);
    };
    for (let i = 0; i < 100; i++) hit(500, i === 0 ? '7111bafc' : 'private-header', 'private-' + i);
    hit(500, '00000000', 'private-other', true);
    clock++;
    hit(200, '67891234', 'private-99');
    await service.flush();
    // The legacy sink keys by full URL in memory and caps writes at 30/minute.
    expect(log.record).toHaveBeenCalledTimes(30);
    const page = await service.list({ requestId: '7111bafc' });
    expect(page).toMatchObject({ matching: 1, totals: { events: 100, byState: { queued: 1 } } });
    const id = page.issues[0].id;
    expect(await service.detail(id)).toMatchObject({ count: 100, state: 'queued', lastSuccessAt: clock, priority: 1 });
    expect(await service.runAvailable()).toBe(1);
    const detail = (await service.detail(id))!;
    expect(detail.state).toBe('diagnosed');
    expect(detail.history[0].diagnosis?.area).toBe('storage');
    expect(detail.history[0].diagnosis?.evidence).toContain('最近 10 次发生在同一秒');
    expect(detail.history[0].diagnosis?.nextStep).toContain('分别验证');
    expect(detail.history[0].diagnosis?.finding).not.toContain('已修复');
    expect(detail.evidence).toHaveLength(100);
    expect(await readFile(filename, 'utf8')).not.toMatch(/private|mkdir|password|token=|\/data\/cds/);
    expect(JSON.stringify(detail)).not.toMatch(/leaseHash|recentBatches|revision/);
    hit(500, 'abcdef12', 'private');
    await service.flush();
    expect(await service.runAvailable()).toBe(0);
    expect((await service.detail(id))?.count).toBe(101);
  });

  it('轮询在五分钟内三次才入队，普通 4xx 被过滤，白名单 409 例外', async () => {
    const sources = healingSources(service, { getBranch: () => undefined, getProject: () => undefined }, now);
    const observe = createApiIncidentRecorder(null, now, sources.http);
    const hit = (statusCode: number, code?: string, route = '/health') => observe({
      method: 'GET', originalUrl: '/api' + route, route: { path: route }, headers: { 'x-cds-poll': 'true' },
    } as unknown as Request, { statusCode, locals: { cdsIncidentCode: code } } as Response);
    hit(401); hit(404); hit(409); hit(500, undefined, '/healing/issues');
    hit(503); hit(503);
    clock += 301_000;
    hit(503);
    await service.flush();
    expect((await service.list({})).totals).toMatchObject({ events: 3, byState: { watching: 1 } });
    hit(503); hit(503); hit(409, 'backup_name_conflict');
    await service.flush();
    expect((await service.list({})).totals).toMatchObject({ events: 6, byState: { queued: 2 } });
  });

  it('项目、分支、资源和错误种类隔离，租约只能在原范围内回写一次', async () => {
    const a = new HealingQueue(store, now, 'p1'), b = new HealingQueue(store, now, 'p2');
    for (const item of [signal(), signal({ projectId: 'p2' }), signal({ branchId: 'b2' }),
      signal({ code: 'http_503' }), signal({ target: 'db2' })]) service.capture(item);
    await service.flush();
    expect((await service.list({ projectId: 'p1' })).matching).toBe(4);
    expect((await service.list({ projectId: 'p2' })).totals.events).toBe(1);
    const lease = (await b.claim('test'))!;
    expect(lease.task.mode).toBe('diagnose-only');
    expect(Object.isFrozen(lease.task.evidence[0])).toBe(true);
    expect(await a.detail(lease.task.id)).toBeUndefined();
    expect(await a.heartbeat(lease)).toBe(false);
    expect(await a.fail(lease)).toBe(false);
    expect(await b.heartbeat({ ...lease, token: 'wrong' })).toBe(false);
    expect(JSON.stringify(await b.detail(lease.task.id))).not.toContain(lease.token);
    const diagnosis = await localDiagnosticAgent.diagnose(lease.task, new AbortController().signal);
    expect(await a.complete(lease, diagnosis)).toBe(false);
    expect(await b.complete(lease, diagnosis)).toBe(true);
    expect(await b.complete(lease, diagnosis)).toBe(false);
    expect(await b.claim('test')).toBeUndefined();
  });

  it('按优先级和等待时间领取，心跳续租，重启后接手且拒绝旧回写', async () => {
    await queue.append({ id: 'a', events: [signal({ priority: 3 })] });
    clock += 1000;
    await queue.append({ id: 'b', events: [signal({ priority: 0, code: 'critical' })] });
    expect((await service.list({ state: 'queued' })).issues.map(item => item.priority)).toEqual([0, 3]);
    const lease = (await queue.claim('one'))!;
    expect(lease.task.code).toBe('critical');
    clock += LEASE_MS - 1000;
    expect(await queue.heartbeat(lease)).toBe(true);
    expect(lease.expiresAt).toBe(clock + LEASE_MS);
    await service.close();
    store = new LocalHealingStore(filename);
    service = new HealingService(store, { now });
    queue = new HealingQueue(store, now);
    clock += 1000;
    const ordinary = (await queue.claim('two'))!;
    expect(ordinary.task.priority).toBe(3);
    expect(await queue.claim('three')).toBeUndefined();
    clock += LEASE_MS - 1000;
    expect(await queue.heartbeat(lease)).toBe(false);
    const next = (await queue.claim('two'))!;
    expect(next.task.id).toBe(lease.task.id);
    expect(next.task.attemptId).not.toBe(lease.task.attemptId);
    const result = await localDiagnosticAgent.diagnose(next.task, new AbortController().signal);
    expect(await queue.complete(lease, result)).toBe(false);
    expect(await queue.complete(next, result)).toBe(true);
    expect((await queue.detail(next.task.id))?.history.map(attempt => attempt.status)).toEqual(['expired', 'completed']);
  });

  it('等待足够久的低优先级任务不会被新问题一直挤掉', async () => {
    await queue.append({ id: 'old', events: [signal({ priority: 3 })] });
    clock += 91 * 60_000;
    await queue.append({ id: 'new', events: [signal({ code: 'critical', priority: 0 })] });
    expect((await queue.claim('test'))?.task.priority).toBe(3);
  });

  it('两次退避后停止自动尝试，不重放原操作，也不保存 Agent 抛出的异常', async () => {
    const diagnose = vi.fn(async () => { throw new Error('private agent exception'); });
    service = new HealingService(store, { now, agent: { name: 'test', diagnose } });
    const id = service.capture(signal())!;
    await service.flush();
    for (const delay of [30_000, 60_000]) {
      expect(await service.runAvailable()).toBe(1);
      expect(await service.runAvailable()).toBe(0);
      clock += delay;
    }
    expect(await service.runAvailable()).toBe(1);
    expect(await service.runAvailable()).toBe(0);
    expect(await service.detail(id)).toMatchObject({ state: 'needs-human', attempts: 3 });
    expect(diagnose).toHaveBeenCalledTimes(3);
    expect(await readFile(filename, 'utf8')).not.toContain('private');
  });

  it('连续三次中断后不再领取，后面的任务仍可执行', async () => {
    await queue.append({ id: 'a', events: [signal()] });
    for (let n = 0; n < 3; n++) {
      expect(await queue.claim('test')).toBeDefined();
      clock += LEASE_MS;
    }
    await queue.append({ id: 'b', events: [signal({ code: 'next' })] });
    expect((await queue.claim('test'))?.task.code).toBe('next');
    expect((await service.detail(fingerprint(signal())))?.state).toBe('needs-human');
  });

  it('超出单条容量的批次记为丢弃，保留原始记录且不阻塞后续问题', async () => {
    const id = service.capture(signal())!;
    await service.flush();
    service.capture(signal({ evidence: { at: clock, runId: '界'.repeat(50_000) } }));
    service.capture(signal({ code: 'next' }));
    await service.flush();
    expect((await service.detail(id))?.count).toBe(1);
    expect(await service.list({})).toMatchObject({
      matching: 2, totals: { events: 2 }, collector: { pending: 0, dropped: 1, degraded: false },
    });
    expect(await service.runAvailable()).toBe(2);
  });

  it('确认写入前断开时原批次重试不重计，暂停不影响收集', async () => {
    service = new HealingService(store, { now, paused: true });
    const realSave = store.save.bind(store);
    vi.spyOn(store, 'save').mockImplementationOnce(async row => {
      await realSave(row);
      throw new Error('lost ack');
    });
    service.capture(signal());
    await expect(service.flush()).rejects.toThrow('lost ack');
    expect((await service.list({})).collector).toMatchObject({ pending: 1, degraded: true, paused: true });
    service.capture(signal());
    await service.flush();
    expect((await service.list({})).totals.events).toBe(2);
    expect(await service.runAvailable()).toBe(0);
  });

  it('真正未写入的批次可以重试，随后成功标记写入失败不会重放已确认的异常', async () => {
    const original = store.save.bind(store);
    const save = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('offline'));
    const key = service.capture(signal())!;
    service.success(key, clock + 1000);
    await expect(service.flush()).rejects.toThrow('offline');
    expect(await store.read(key)).toBeUndefined();
    save.mockImplementationOnce(original).mockRejectedValueOnce(new Error('success marker'));
    await expect(service.flush()).rejects.toThrow('success marker');
    expect((await store.read(key))?.count).toBe(1);
    const reads = vi.spyOn(store, 'read');
    await service.flush();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await service.detail(key)).toMatchObject({ count: 1, lastSuccessAt: clock + 1000 });
    expect(service.health()).toMatchObject({ unconfirmed: 0, pending: 0, dropped: 0, degraded: false });
  });

  it('无人打开看板时领取故障也进入健康快照，下一轮可恢复并保留故障时间', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(store, 'next').mockRejectedValueOnce(new Error('private')).mockResolvedValue(undefined);
      service.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(service.health()).toMatchObject({ degraded: true, lastDegradedAt: clock });
      clock += 15_000;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(service.health()).toMatchObject({ degraded: false, lastDegradedAt: clock - 15_000 });
    } finally { vi.useRealTimers(); }
  });

  it('自动收集并持续领取新问题，关闭时保留执行中的租约供重启接手', async () => {
    const diagnostic = vi.fn(localDiagnosticAgent.diagnose);
    service = new HealingService(store, { now, agent: { name: 'test', diagnose: diagnostic } });
    service.start();
    const first = service.capture(signal())!;
    await vi.waitFor(async () => expect((await service.detail(first))?.state).toBe('diagnosed'), { timeout: 5000 });
    diagnostic.mockImplementationOnce(() => new Promise(() => {}));
    const second = service.capture(signal({ code: 'next' }))!;
    await vi.waitFor(async () => expect((await service.detail(second))?.state).toBe('diagnosing'), { timeout: 9000 });
    await service.close();
    expect(diagnostic).toHaveBeenCalledTimes(2);
    clock += LEASE_MS;
    service = new HealingService(new LocalHealingStore(filename), { now });
    expect(await service.runAvailable()).toBe(1);
    expect((await service.detail(second))?.history.map(item => item.status)).toEqual(['expired', 'completed']);
  }, 16_000);

  it('JSON 存储即使没有新错误也会清理满 30 天的证据，保留未完成任务', async () => {
    const finished = service.capture(signal())!;
    const watching = service.capture(signal({ target: 'watch', noisy: true }))!;
    await service.flush();
    expect(await service.runAvailable()).toBe(1);
    const held = service.capture(signal({ target: 'held', priority: 0 }))!;
    const queued = service.capture(signal({ target: 'waiting' }))!;
    await service.flush();
    expect((await queue.claim('one'))?.task.id).toBe(held);
    const date = vi.spyOn(Date, 'now').mockImplementation(now);
    try {
      clock += 30 * 24 * 3600_000 - 1;
      expect((await service.list({})).matching).toBe(4);
      clock++;
      const [listing, old, idle] = await Promise.all([service.list({}), service.detail(finished), service.detail(watching)]);
      expect([old, idle]).toEqual([undefined, undefined]);
      expect(listing.totals.byState).toMatchObject({ queued: 1, diagnosing: 1 });
      const rows = JSON.parse(await readFile(filename, 'utf8'));
      expect(rows.map((item: { id: string }) => item.id).sort()).toEqual([held, queued].sort());
      expect((await queue.claim('successor'))?.task.id).toBe(held);
      service.capture(signal({ evidence: { at: clock, requestId: '12345678', status: 500 } }));
      await service.flush();
      expect(await service.detail(finished)).toMatchObject({ count: 1, state: 'queued', history: [] });
    } finally {
      date.mockRestore();
    }
  });

  it('缓冲区满时隔离业务请求，能看到待写入和丢弃次数', async () => {
    for (let index = 0; index < 4100; index++) service.capture(signal());
    expect((await service.list({})).collector).toMatchObject({ pending: 4096, dropped: 4 });
    expect(service.health().lastDegradedAt).toBe(clock);
    await service.flush();
    expect((await service.list({})).totals.events).toBe(4096);
  });

  it('同一分支的启动容量、制品冲突与未识别问题分别排队并给出针对性建议', async () => {
    const sources = healingSources(service, { getBranch: () => undefined, getProject: () => undefined }, now);
    for (const code of ['cds.start.memory_timeout', 'deployment.artifact_conflict', 'private-unknown', 'cds.start.memory_timeout']) {
      sources.deployment({ projectId: 'p1', branchId: 'b1', failure: { code, serviceId: 'api' } } as DeploymentRun);
    }
    await service.flush();
    expect(await service.runAvailable()).toBe(3);
    const issues = (await service.live()).issues;
    const memory = issues.find(row => row.code === 'cds.start.memory_timeout')!;
    const artifact = issues.find(row => row.code === 'deployment.artifact_conflict')!;
    expect(memory).toMatchObject({ count: 2, state: 'diagnosed' });
    expect((await service.detail(memory.id))!.history[0].diagnosis?.nextStep).toContain('内存');
    expect((await service.detail(artifact.id))!.history[0].diagnosis?.nextStep).toContain('镜像');
    expect(issues.some(row => row.code === 'deploy.unknown')).toBe(true);
  });

  it('仅收集后台任务的固定分类和运行引用，忽略日志、参数与异常文本', async () => {
    const sources = healingSources(service, { getBranch: () => undefined, getProject: () => undefined }, now);
    const registry = new PlatformTaskRegistry(now);
    const remove = registry.onFailure(sources.platform);
    const run = registry.track({ id: 'infra-backup', group: '备份', name: '备份', intervalMs: 1200 },
      () => registry.report('infra-backup', 'failed', 'private-error'));
    await run(); remove(); await run();
    sources.job({ projectId: 'p1', id: 'sjr_' + 'a'.repeat(16), jobId: 'private-job',
      failureKind: 'timeout', log: 'private logs' } as ScheduledJobRun);
    sources.deployment({ projectId: 'p1', branchId: 'b1', id: 'dr_' + 'b'.repeat(24),
      failure: { code: 'private-code', summary: 'private summary' } } as DeploymentRun);
    await service.flush();
    expect((await service.list({})).totals).toMatchObject({ events: 3, bySource: { platform: 1, deployment: 1, job: 1 } });
    expect(await readFile(filename, 'utf8')).not.toContain('private');
  });
});
