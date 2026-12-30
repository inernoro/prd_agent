import { describe, expect, it, vi } from 'vitest';
import { HealingService } from '../../src/services/healing.js';
import type { HealingLiveIssue } from '../../src/shared/healing.js';
import { configuredInvestigations, HealingInvestigations } from '../../src/services/healing-investigations.js';
import { LocalHealingStore } from '../../src/services/healing-store.js';
import { LEASE_MS } from '../../src/services/healing-queue.js';

const at = Date.now();
const stop = 'POST /branches/:id/stop';
const query = 'POST /branches/:id/resources/:resourceId/data/mongo/command';
const deployment = '分支部署';
const proof = { reproduction: 'b'.repeat(40), fix: 'c'.repeat(40), assertions: 4 };
function sample(code: string, operation: string, count: number, branchId = 'a', projectId = 'one'): HealingLiveIssue {
  return { id: branchId + code, projectId, branchId, source: operation === deployment ? 'deployment' : 'http',
    code, operation, state: 'watching', count, firstSeenAt: at - 100, lastSeenAt: at, attempts: 0,
    priority: 2, activity: [], pastCount: count, dayActivity: [[at, count]] };
}
const samples = [
  sample('branch_stop_partial', stop, 2),
  sample('runtime.network.unconfirmed', deployment, 3, 'legacy', 'two'),
  sample('cds.operation.busy', query, 1), sample('cds.operation.busy', query, 1, 'b'),
  sample('cds.operation.busy', deployment, 1, 'c'),
];

describe('自愈调查和实时问题池分开记账', () => {
  it('默认不启动修复消费，显式暂停不打开隔离数据库，缺少专用连接时拒绝启动', async () => {
    const factory = vi.fn(configuredInvestigations);
    const service = new HealingService(new LocalHealingStore(null), { paused: true, investigations: factory });
    try {
      vi.stubEnv('CDS_HEALING_REVIEW_PROJECTS', '');
      expect(configuredInvestigations()).toBeUndefined();
      vi.stubEnv('CDS_HEALING_REVIEW_PROJECTS', 'one');
      vi.stubEnv('CDS_HEALING_REVIEW_URI', '');
      expect(configuredInvestigations).toThrow();
      service.start();
      expect(factory).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await service.close(); }
  });

  it('历史快照过期时跳过这一轮，后续刷新可以自动恢复', async () => {
    vi.useFakeTimers();
    const desk = new HealingInvestigations(new LocalHealingStore(null));
    const observe = vi.spyOn(desk, 'observe');
    const service = new HealingService(new LocalHealingStore(null), { investigations: new Map([['one', desk]]) });
    let unavailable = false;
    try {
      service.start(async () => {
        if (unavailable) throw new Error('history unavailable');
        return { coverage: { projects: 1, branches: 0, checkedAt: Date.now(), jobs: 0, tasks: [], incidents: 'available' },
          observations: [], outcomes: new Map() };
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(observe).toHaveBeenCalledTimes(1);
      unavailable = true;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(service.health().degraded).toBe(true);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(observe).toHaveBeenCalledTimes(2);
      expect(service.health().degraded).toBe(false);
    } finally { await service.close(); vi.useRealTimers(); }
  });

  it('无人打开页面时历史和实时信号会自动进入独立队列，未绑定项目不受影响', async () => {
    const store = new LocalHealingStore(null);
    const desk = new HealingInvestigations(store, () => at, 'one');
    const service = new HealingService(new LocalHealingStore(null), { now: () => at, investigations: new Map([['one', desk]]) });
    const id = service.capture({ source: 'http', operation: stop, code: 'branch_stop_partial', projectId: 'one',
      branchId: 'owned', priority: 1, evidence: { at, requestId: '145201ab', status: 503 } })!;
    await service.flush();
    service.start(async () => ({
      coverage: { projects: 2, branches: 3, checkedAt: at, jobs: 0, tasks: [], incidents: 'available' },
      observations: ['one', 'two'].map(projectId => ({ id: projectId, signal: {
        projectId, branchId: 'archived', priority: 1 as const, operation: deployment,
        source: 'deployment' as const, code: 'runtime.network.unconfirmed', evidence: { at: at - 42000 },
      } })), outcomes: new Map(),
    }));
    try {
      await vi.waitFor(async () => expect((await store.list({})).matching).toBe(2), { timeout: 2500 });
      expect((await service.list({})).matching).toBe(1);
      expect((await service.detail(id))?.investigation?.stage).toEqual('queued');
      expect((await service.detail('one', true))?.investigation?.stage).toEqual('queued');
      expect((await service.detail('two', true))?.investigation).toBeUndefined();
      expect(await desk.claim('two')).toBeUndefined();
    } finally { await service.close(); }
  });

  it('排队中断会触发常设采集探针，正常规则诊断仍然能够运行', async () => {
    const desk = new HealingInvestigations(new LocalHealingStore(null));
    vi.spyOn(desk, 'observe').mockRejectedValue(new Error('unavailable'));
    const service = new HealingService(new LocalHealingStore(null), { investigations: new Map([['one', desk]]) });
    service.capture({ source: 'http', operation: stop, code: 'branch_stop_partial', projectId: 'one',
      branchId: 'owned', priority: 1, evidence: { at: Date.now(), status: 503 } });
    await service.flush();
    service.start();
    try {
      await vi.waitFor(() => expect(service.health().degraded).toBe(true), { timeout: 2200 });
      await service.runAvailable();
      expect((await service.list({})).issues[0].state).toBe('diagnosed');
      expect(service.health().lastDegradedAt).toBeGreaterThan(0);
    } finally { await service.close(); }
  });
  it('八次观测归成三单，反复扫描不重复领取，执行器只获得本项目脱敏证据', async () => {
    const store = new LocalHealingStore(null);
    const queue = new HealingInvestigations(store, () => at);
    const input = structuredClone(samples);
    await Promise.all([queue.observe(input, at), queue.observe(input, at)]);
    await new HealingInvestigations(store, () => at).observe(input, at);
    expect(input).toEqual(samples);
    expect((await store.list({})).matching).toBe(3);
    const first = await queue.claim('one');
    expect(first?.work).toMatchObject({ code: 'branch_stop_partial', occurrences: 2, branches: 1 });
    const next = await queue.claim('one');
    expect(next?.work).toMatchObject({ code: 'cds.operation.busy', occurrences: 3, branches: 3, deployments: 1 });
    expect(await queue.claim('one')).toBeUndefined();
    const network = await queue.claim('two');
    expect(network?.work).toMatchObject({ code: 'runtime.network.unconfirmed', occurrences: 3, branches: 1 });
    expect(JSON.stringify(network?.work)).not.toMatch(/legacy|projectId|branchId|requestId|token/);
    expect(await queue.claim('two')).toBeUndefined();
  });

  it('普通状态码、无归属、过期、未知和不匹配的来源均不触发修复', async () => {
    const store = new LocalHealingStore(null);
    const queue = new HealingInvestigations(store, () => at);
    await queue.observe([
      sample('http_503', stop, 30), sample('http_500', query, 30),
      sample('branch_stop_partial', query, 5), sample('deploy.unknown', deployment, 3),
      { ...samples[0], projectId: null }, { ...samples[0], branchId: undefined },
      { ...samples[0], lastSeenAt: at - 86400000 }, { ...samples[0], lastSeenAt: at + 5000 },
      { ...samples[0], source: 'browser' }, { ...samples[0], dayActivity: [] },
    ], at);
    expect((await store.list({})).matching).toBe(0);
  });

  it('队首过期只拦截该任务，同一毫秒迟到的另一条证据可以补全范围', async () => {
    let now = at;
    const store = new LocalHealingStore(null);
    const desk = new HealingInvestigations(store, () => now, 'one');
    await desk.observe([samples[0]], now);
    now += 86_400_000;
    const fresh = samples.slice(2).map(row => ({ ...row, lastSeenAt: now, dayActivity: [[now, 1] as [number, number]] }));
    await desk.observe(fresh.slice(0, 1), now);
    await desk.observe(fresh, now);
    await desk.observe(fresh, now);
    const next = await desk.claim('one');
    expect(next?.work).toMatchObject({ code: 'cds.operation.busy', occurrences: 3, branches: 3, deployments: 1 });
    expect(await desk.claim('one')).toBeUndefined();
    expect((await store.read(next!.id))?.count).toBe(2);
  });

  it('送审意图先落库，发布时进程中断必须先查回执，不能自动推送第二次', async () => {
    let now = Date.now();
    const store = new LocalHealingStore(null);
    const queue = new HealingInvestigations(store, () => now);
    await queue.observe([samples[0]], now);
    const lease = (await queue.claim('one'))!;
    for (const step of ['reproduced', 'verifying', 'verified'] as const) await lease.advance(step);
    const sha = 'e'.repeat(40);
    await expect(lease.prepare(sha, { ...proof, assertions: 0 })).rejects.toThrow();
    expect(await lease.prepare(sha, proof)).toBe(true);
    expect(await queue.status(samples[0])).toEqual({ stage: 'submitting' });
    await expect(lease.submit({ number: 7, sha: 'a'.repeat(40) })).rejects.toThrow();
    now += LEASE_MS + 1;
    const restarted = new HealingInvestigations(store, () => now);
    expect(await restarted.claim('one')).toBeUndefined();
    expect(await lease.submit({ number: 7, sha })).toBe(false);
    expect(await restarted.status(samples[0])).toEqual({ stage: 'needs-human' });
    expect((await store.read(lease.id))?.history.at(-1)?.submission).toEqual({ sha, proof });
  });

  it('过期的消费者不能交卷，提交回执不能伪装成恢复或因旧观测再次派单', async () => {
    let now = at;
    const store = new LocalHealingStore(null);
    const queue = new HealingInvestigations(store, () => now);
    await queue.observe([samples[0]], now);
    const old = (await queue.claim('one'))!;
    now += LEASE_MS + 1;
    const current = (await queue.claim('one'))!;
    expect(await old.advance('reproduced')).toBe(false);
    const pr = { number: 27, sha: 'a'.repeat(40) };
    await expect(current.submit(pr)).rejects.toThrow();
    expect(await current.advance('reproduced')).toBe(true);
    expect(await current.advance('verifying')).toBe(true);
    expect(await current.advance('verified')).toBe(true);
    await expect(current.submit(pr)).rejects.toThrow();
    expect(await current.prepare(pr.sha, proof)).toBe(true);
    expect(await current.submit(pr)).toBe(true);
    await queue.observe([samples[0]], now);
    expect(await queue.claim('one')).toBeUndefined();
    expect(await queue.status(samples[0])).toMatchObject({ stage: 'submitted', pr });
    expect(await queue.status({ ...samples[0], projectId: 'other' })).toBeUndefined();
    expect(await queue.status(samples[0])).not.toHaveProperty('verifiedAt');
    now += 86_400_000;
    await queue.observe([{ ...samples[0], lastSeenAt: now, dayActivity: [[now, 1]] }], now);
    expect(await queue.claim('one')).toBeUndefined();
    expect(await queue.status(samples[0])).toMatchObject({ stage: 'submitted', pr: { ...pr, proof } });
  });
});
