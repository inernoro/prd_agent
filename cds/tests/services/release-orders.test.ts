import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReleaseOrderService, type CreateReleaseOrderInput } from '../../src/services/release-order-service.js';
import { StateService } from '../../src/services/state.js';
import { openLocalReleaseOrderStore, type ReleaseOrderStore } from '../../src/services/release-order-store.js';
import { setReleaseHealthSource } from '../../src/services/release-health-snapshot.js';
import { selfUpdateDrainBlockReason } from '../../src/services/deploy-drain.js';
import { releaseOrderItems, type ReleaseOrder } from '../../src/domain/release-order.js';
import type { BranchEntry, ReleaseRun } from '../../src/types.js';
import type { ReleaseStartInput } from '../../src/services/release-service.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

const SHA = 'a'.repeat(40);
const OLD = 'c'.repeat(40);
const NOWHERE = 'd'.repeat(40);
const T0 = Date.parse('2026-11-12T08:00:00.000Z');

describe('发布单', () => {
  let root: string; let state: StateService; let now: number; let counter: number;
  let hook: ((run: ReleaseRun, orderId?: string) => void) | undefined; let store: ReleaseOrderStore;
  let releases: ReturnType<typeof stub>; let governance: { request: ReturnType<typeof vi.fn> };
  let orders: ReleaseOrderService;

  const run = (targetId: string, extra: Partial<ReleaseRun> = {}): ReleaseRun => ({ releaseId: `run-${++counter}`, projectId: 'p1', branchId: 'b1', targetId, planId: 'plan1', commitSha: SHA,
    artifact: { type: 'branch-preview', commitSha: SHA, branchId: 'b1', branchName: 'main', previewUrl: 'https://main.preview.example.test' },
    status: 'running', startedAt: new Date(now + counter).toISOString(), logs: [], seq: 0, ...extra });

  function stub() {
    return {
      onRunStarted: vi.fn((next: (run: ReleaseRun, orderId?: string) => void) => { hook = next; }),
      isTargetBusy: vi.fn((_id: string) => ({ busy: false })),
      startRelease: vi.fn(async (input: ReleaseStartInput) => {
        input.assertDispatchAllowed?.();
        const next = run(input.targetId, { operator: input.operator });
        state.addReleaseRun(next); hook?.(next, input.orderId); return next;
      }),
      startRollback: vi.fn(async (_id: string, operator: string, back: string, _batch: unknown, _auth: string | undefined, orderId?: string, check?: () => void) => {
        check?.();
        const source = state.getReleaseRun(back)!;
        const next = run(source.targetId, { operator, commitSha: source.commitSha, rollbackOf: back, status: 'rolling_back' as never });
        state.addReleaseRun(next); hook?.(next, orderId); return next;
      }),
      cancelRelease: vi.fn((id: string) => { state.patchReleaseRun(id, { status: 'failed', failure: { code: 'release.cancelled' } as never }); return { ok: true }; }),
    };
  }
  const build = () => {
    const service = new ReleaseOrderService(state, store, releases as never, governance as never, {}, () => now);
    vi.spyOn(service, 'advance');
    return service;
  };
  const create = (extra: Partial<CreateReleaseOrderInput> = {}) => orders.create({ projectId: 'p1', commitSha: SHA, waves: [['dev'], ['prod', 'cust']], observeMin: 5, trigger: 'manual', operator: 'user:1:lin', ...extra });
  const states = (order: ReleaseOrder) => releaseOrderItems(orders.get(order.id)).map(item => item.state);
  const finish = (targetId: string, status: 'success' | 'failed' = 'success') => {
    const live = state.getReleaseRuns({ targetId })[0];
    state.patchReleaseRun(live.releaseId, { status, finishedAt: new Date(now).toISOString(), ...(status === 'failed' ? { errorMessage: '脚本退出 1' } : {}) });
  };
  // 建单会异步推进。同一张单并发调用 advance 会直接返回，必须等原来的推进完成。
  const settle = async (order: ReleaseOrder) => {
    const { calls, results } = vi.mocked(orders.advance).mock;
    const steps = results.filter((_, index) => calls[index][0] === order.id);
    expect(steps.length).toBeGreaterThan(0);
    await Promise.all(steps.map(step => step.value));
    // 模拟下一次调度，收取推进期间产生的执行结果（例如回滚启动时被取消）。
    await orders.advance(order.id);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-release-order-')); now = T0; counter = 0; hook = undefined;
    state = new StateService(path.join(root, 'state.json'), root); state.load(); store = openLocalReleaseOrderStore(path.join(root, 'orders.json'), () => now);
    state.addProject({ id: 'p1', name: 'p1', slug: 'p1', kind: 'git', createdAt: '', updatedAt: '' });
    state.addBranch({ id: 'b1', projectId: 'p1', branch: 'main', worktreePath: root, services: {}, status: 'running', githubCommitSha: SHA, createdAt: '' } as BranchEntry);
    for (const id of ['dev', 'prod', 'cust']) state.upsertReleaseTarget({ id, projectId: 'p1', name: id, type: 'ssh', isEnabled: true, createdAt: '', strategy: { mode: 'project-script', scriptFile: 'r.sh' },
      ssh: { host: '127.0.0.1', port: 22, user: 'u', privateKeyRef: 'k', appPath: `/srv/${id}`, deployCommand: '', healthcheckUrl: `https://${id}.example.test/healthz` } });
    releases = stub(); governance = { request: vi.fn() }; orders = build();
  });
  afterEach(async () => { await orders.stop(); await store.close(); setReleaseHealthSource(null); await flushAllJsonStateStores(); fs.rmSync(root, { recursive: true, force: true }); });

  it('第一波全部成功并观察够时间，才发第二波；第二波并行', async () => {
    const order = await create(); await settle(order);
    expect(states(order)).toEqual(['running', 'queued', 'queued']);
    finish('dev'); await orders.advance(order.id);
    expect(orders.get(order.id).waves[0].observeUntil).toBe(new Date(now + 5 * 60_000).toISOString());
    now += 4 * 60_000; await orders.advance(order.id);
    expect(releases.startRelease).toHaveBeenCalledTimes(1);
    now += 60_000; await orders.advance(order.id);
    expect(states(order)).toEqual(['success', 'running', 'running']);
    finish('prod'); finish('cust'); await orders.advance(order.id);
    expect(orders.get(order.id)).toMatchObject({ status: 'success', number: expect.any(Number) });
  });

  it('一个环境失败，同波的照常发完，后面的波次停下', async () => {
    const order = await create({ waves: [['dev', 'prod'], ['cust']] }); await settle(order);
    finish('dev', 'failed'); await orders.advance(order.id);
    expect(states(order)).toEqual(['failed', 'running', 'queued']);
    finish('prod'); await orders.advance(order.id);
    expect(states(order)).toEqual(['failed', 'success', 'paused']);
    expect(orders.get(order.id)).toMatchObject({ status: 'partial', haltedReason: expect.stringContaining('停下') });
    expect(releases.startRelease).toHaveBeenCalledTimes(2);
  });

  it('仅取消一条执行时，同波其他执行收尾后暂停后续波次，重启也不跳波', async () => {
    const order = await create({ waves: [['dev', 'prod'], ['cust']], observeMin: 0 });
    await settle(order);
    releases.cancelRelease(state.getReleaseRuns({ targetId: 'dev' })[0].releaseId);
    await orders.advance(order.id);
    expect(states(order)).toEqual(['cancelled', 'running', 'queued']);
    finish('prod');
    await orders.advance(order.id);
    await orders.stop();
    orders = build(); await orders.advance(order.id);
    expect(states(order)).toEqual(['cancelled', 'success', 'paused']);
    expect(orders.get(order.id).haltedReason).toContain('停下');
    expect(state.getReleaseRuns({ targetId: 'cust' })).toHaveLength(0);
  });

  it('停机打断已登记的首波时，重启不得跳过首波直接发布第二波', async () => {
    let resume = () => {};
    const saved = new Promise<void>(resolve => { resume = resolve; });
    const start = releases.startRelease.getMockImplementation()!;
    releases.startRelease.mockImplementationOnce(async input => {
      const linked = await start(input);
      await saved;
      try { input.assertDispatchAllowed?.(); }
      catch (error) { releases.cancelRelease(linked.releaseId); throw error; }
      return linked;
    });
    const order = await create({ waves: [['dev'], ['prod']], observeMin: 0 });
    await vi.waitFor(() => expect(releaseOrderItems(orders.get(order.id))[0].runId).toBeTruthy());
    const stopping = orders.stop();
    resume();
    await stopping;
    orders = build(); await orders.advance(order.id);
    expect(states(order)).toEqual(['cancelled', 'paused']);
    expect(orders.get(order.id).haltedReason).toContain('停下');
    expect(state.getReleaseRuns({ targetId: 'prod' })).toHaveLength(0);
  });

  it('观察期里健康检查不通过，后面的波次停下', async () => {
    const order = await create(); await settle(order); finish('dev'); await orders.advance(order.id);
    setReleaseHealthSource(() => ({ status: 'down', probeUrl: 'https://dev.example.test/healthz', lastSample: { t: now + 1000, up: false, ms: 5 } }) as never);
    now += 2000; await orders.advance(order.id);
    expect(states(order)).toEqual(['success', 'paused', 'paused']);
  });

  it('需要审批的环境一建单就提申请，没批不发，批了才发；驳回只影响自己', async () => {
    const put = (targetId: string, status: string) => { const all = state.getReleaseGovernance();
      all.authorizations[`a-${targetId}`] = { id: `a-${targetId}`, status, requestedBy: 'user:1:lin', expiresAt: new Date(now + 3_600_000).toISOString() } as never;
      state.saveReleaseGovernance(all); return { id: `a-${targetId}` }; };
    for (const id of ['prod', 'cust']) state.upsertReleaseTarget({ ...state.getReleaseTarget(id)!, governance: { required: true, enabledAt: '', enabledBy: 'x' } });
    governance.request.mockImplementation(async (input: { targetId: string }) => put(input.targetId, 'pending'));
    const order = await create({ waves: [['prod', 'cust']], observeMin: 0 }); await settle(order);
    expect(states(order)).toEqual(['awaiting-approval', 'awaiting-approval']);
    expect(orders.get(order.id).status).toBe('awaiting-approval');
    expect(releases.startRelease).not.toHaveBeenCalled();
    put('prod', 'approved'); put('cust', 'rejected');
    await orders.advance(order.id);
    expect(states(order)).toEqual(['running', 'rejected']);
    expect(releases.startRelease).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'prod', authorizationId: 'a-prod' }));
  });

  it('提交申请很慢时，建单和定时推进撞在一起也只提一张申请', async () => {
    state.upsertReleaseTarget({ ...state.getReleaseTarget('prod')!, governance: { required: true, enabledAt: '', enabledBy: 'x' } });
    let release = () => {}; const slow = new Promise<void>(resolve => { release = resolve; });
    governance.request.mockImplementation(async () => { await slow; return { id: 'a-prod' }; });
    const creating = create({ waves: [['prod']] });
    await vi.waitFor(() => expect(governance.request).toHaveBeenCalled());
    const ticking = orders.tick(); release();
    const order = await creating; await ticking; await settle(order);
    expect(governance.request).toHaveBeenCalledTimes(1);
    expect(orders.get(order.id).events.filter(event => event.text.includes('已提交申请'))).toHaveLength(1);
  });

  it('提交审批申请失败不会绕过审批直接发', async () => {
    state.upsertReleaseTarget({ ...state.getReleaseTarget('prod')!, governance: { required: true, enabledAt: '', enabledBy: 'x' } });
    governance.request.mockRejectedValue(new Error('主干读取失败'));
    const order = await create({ waves: [['prod']] }); await settle(order);
    expect(orders.get(order.id)).toMatchObject({ status: 'failed' });
    expect(releases.startRelease).not.toHaveBeenCalled();
  });

  it('环境被占用时排队，空出来再发', async () => {
    releases.isTargetBusy.mockReturnValue({ busy: true });
    const order = await create({ waves: [['prod']] }); await settle(order);
    expect(states(order)).toEqual(['queued']);
    releases.isTargetBusy.mockReturnValue({ busy: false }); await orders.advance(order.id);
    expect(states(order)).toEqual(['running']);
    expect(selfUpdateDrainBlockReason(now)).toBeFalsy();
  });

  it('取消只停没开始的；要求一起停才停正在发的', async () => {
    const first = await create(); await settle(first);
    await orders.cancel(first.id, 'user:1:lin');
    expect(states(first)).toEqual(['running', 'cancelled', 'cancelled']);
    expect(releases.cancelRelease).not.toHaveBeenCalled();
    await orders.cancel(first.id, 'user:1:lin', true);
    expect(releases.cancelRelease).toHaveBeenCalledTimes(1);
    expect(states(first)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('上一步还在落盘时点「一起停」，返回的单子已经是停下的，不用等下一拍', async () => {
    let release = () => {}; const slow = new Promise<void>(resolve => { release = resolve; });
    const flush = store.flush.bind(store); let hold = false;
    vi.spyOn(store, 'flush').mockImplementation(async () => { if (hold) await slow; return flush(); });
    releases.startRelease.mockImplementationOnce(async (input: ReleaseStartInput) => {
      const next = run(input.targetId); state.addReleaseRun(next); hook?.(next, input.orderId); hold = true; return next;
    });
    const order = await create({ waves: [['dev']] });
    await vi.waitFor(() => expect(states(order)).toEqual(['running']));
    const stopping = orders.cancel(order.id, 'user:1:lin', true);
    const shown = states(order); release();
    expect(shown).toEqual(['cancelled']);
    expect(releaseOrderItems(await stopping).map(item => item.state)).toEqual(['cancelled']);
  });

  it.each([false, true])('回滚尚未登记时取消，不得先执行再补停，是否一起停为 %s', async alsoRunning => {
    const old = run('prod', { commitSha: OLD, status: 'success', finishedAt: new Date(now).toISOString() }); state.addReleaseRun(old);
    const live = run('prod', { status: 'success', finishedAt: new Date(now).toISOString() }); state.addReleaseRun(live);
    let release = () => {}; const slow = new Promise<void>(resolve => { release = resolve; });
    const start = releases.startRollback.getMockImplementation()!;
    releases.startRollback.mockImplementationOnce(async (...args) => { await slow; return start(...args); });
    const order = await orders.createRollback({ targetId: 'prod', commitSha: OLD, operator: 'user:1:lin' });
    await vi.waitFor(() => expect(releases.startRollback).toHaveBeenCalled());
    const stopping = orders.cancel(order.id, 'user:1:lin', alsoRunning); release(); await stopping; await settle(order);
    expect(state.getReleaseRuns({ targetId: 'prod' })).toHaveLength(2);
    expect(releaseOrderItems(orders.get(order.id))[0].runId).toBeUndefined();
    expect(releases.cancelRelease).not.toHaveBeenCalled();
    expect(states(order)).toEqual(['cancelled']);
  });

  it('定时单到点才发', async () => {
    const order = await create({ waves: [['prod']], scheduledAt: new Date(now + 60_000).toISOString() });
    await settle(order);
    expect(orders.get(order.id).status).toBe('scheduled');
    now += 61_000; await orders.advance(order.id);
    expect(states(order)).toEqual(['running']);
  });

  it('重启后：派发途中断掉的标失败且不重发，没开始的波次继续', async () => {
    const order = await create(); await settle(order);
    const saved = structuredClone(orders.get(order.id));
    saved.waves[0].items[0] = { targetId: 'dev', targetName: 'dev', state: 'starting' };
    store.save(saved); now += 60_000; saved.waves[0].items[0].startedAt = new Date(now).toISOString(); store.save(saved);
    orders = build(); await orders.advance(order.id);
    expect(states(order)).toEqual(['failed', 'paused', 'paused']);
    expect(releases.startRelease).toHaveBeenCalledTimes(1);

    const second = await create({ waves: [['prod'], ['cust']], observeMin: 0, trigger: 'retry' }); await settle(second);
    orders = build(); finish('prod'); await orders.advance(second.id);
    expect(states(second)).toEqual(['success', 'running']);
  });

  it('停机时还没开始的退回排队，重启后接着发；停机后不再推进', async () => {
    const order = await create({ waves: [['dev'], ['prod']], observeMin: 0 });
    await orders.stop();
    expect(states(order)).toEqual(['queued', 'queued']);
    expect(state.getReleaseRuns({ targetId: 'dev' })).toEqual([]);
    await orders.advance(order.id);
    expect(states(order)).toEqual(['queued', 'queued']);
    orders = build(); await orders.advance(order.id);
    expect(states(order)).toEqual(['running', 'queued']);
    expect(state.getReleaseRuns({ targetId: 'dev' })).toHaveLength(1);
  });

  it('版本：没有运行证据的提交不能发，成功发过的旧版走固定来源', async () => {
    await expect(create({ commitSha: NOWHERE })).rejects.toThrow('没有在 CDS 部署成功过');
    state.addReleaseRun(run('dev', { commitSha: OLD, status: 'success' }));
    const order = await create({ commitSha: OLD, waves: [['prod']] }); await settle(order);
    expect(releases.startRelease).toHaveBeenLastCalledWith(expect.objectContaining({ expectedCommitSha: OLD, batchSource: expect.objectContaining({ artifact: expect.objectContaining({ commitSha: OLD }) }) }));
  });

  it('已经是这一版的环境跳过，全都是这一版则拒绝；重复提交只建一张单', async () => {
    state.addReleaseRun(run('dev', { status: 'success' }));
    await expect(create({ waves: [['dev']] })).rejects.toThrow('不用再发');
    const a = await create({ idempotencyKey: 'same-key-0001' });
    expect(releaseOrderItems(a).map(item => item.targetId)).toEqual(['prod', 'cust']);
    await settle(a);
    expect((await create({ idempotencyKey: 'same-key-0001' })).id).toBe(a.id);
    await expect(create({ idempotencyKey: 'same-key-0001', waves: [['prod']] })).rejects.toThrow('不能更改');
  });

  it('回滚走真正的回滚执行，且只能回到这个环境成功发过的版本', async () => {
    state.addReleaseRun(run('prod', { commitSha: OLD, status: 'success' })); state.addReleaseRun(run('prod', { status: 'success' }));
    await expect(orders.createRollback({ targetId: 'prod', commitSha: NOWHERE, operator: 'user:1:lin' })).rejects.toThrow('没有成功发过');
    const order = await orders.createRollback({ targetId: 'prod', commitSha: OLD, operator: 'user:1:lin' }); await settle(order);
    expect(releases.startRollback).toHaveBeenCalledWith('run-2', 'user:1:lin', 'run-1', undefined, undefined, order.id, expect.any(Function));
    expect(releases.startRelease).not.toHaveBeenCalled();
  });

  it('从别的入口发起的发布也补一张单，且不会被发布单再派发一次', async () => {
    const outside = run('prod', { operator: 'user:2:he' }); state.addReleaseRun(outside); hook!(outside);
    const [order] = store.list('p1');
    expect(order).toMatchObject({ adopted: true, trigger: 'manual', status: 'running' });
    expect(store.orderIdOfRun(outside.releaseId)).toBe(order.id);
    finish('prod'); await orders.advance(order.id);
    expect(orders.get(order.id).status).toBe('success');
    expect(releases.startRelease).not.toHaveBeenCalled();
  });
});
