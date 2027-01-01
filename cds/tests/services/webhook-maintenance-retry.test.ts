import { describe, expect, it, vi } from 'vitest';
import type { BranchEntry, DeploymentRun } from '../../src/types.js';
import { branchDeliveryFacts } from '../../src/services/running-version.js';
import { branchEvents } from '../../src/services/branch-events.js';
import { reconcileStaleDeployDispatches } from '../../src/services/deploy-dispatch-reconciler.js';
import { SelfUpdateDeferredError, resumeMaintenanceDeploys, unresolvedWebhookDispatches } from '../../src/services/webhook-maintenance-retry.js';
import { defaultLocalhostDeploy } from '../../src/routes/github-webhook.js';

const now = Date.parse('2026-09-20T15:00:00Z');
const iso = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const archive = { archivedAt: iso(-1), retireAt: iso(30), reason: '合并后归档', actor: 'test' };
function fixture() {
  const branch = { id: 'b', projectId: 'p', githubCommitSha: 'abc', lastDeployDispatchCommitSha: 'abc',
    lastDeployDispatchAt: iso(-5), lastDeployDispatchSource: 'webhook', lastDeployDispatchStatus: 'failed',
    maintenanceDeferredDeploy: { commitSha: 'abc', createdAt: iso(-5), attempts: 0 },
  } as BranchEntry;
  const state = { getAllBranches: () => [branch], getBranch: () => branch, getProject: () => ({ paused: false }), save: vi.fn(), flush: vi.fn(async () => {}) };
  const deps = { draining: () => false, dispatch: vi.fn(async () => {}), now: () => now };
  return { branch, state, deps };
}
describe('自更新明确拒绝后的有界补发', () => {
  it('已归档的历史失败和过期队列不计入待处理，仍保留活跃分支的失败', () => {
    const archived = fixture().branch;
    archived.archive = archive;
    archived.maintenanceDeferredDeploy!.createdAt = new Date(Date.now() - 31 * 60_000).toISOString();
    const active = { ...fixture().branch, id: 'active', archive: null, maintenanceDeferredDeploy: undefined };
    expect(unresolvedWebhookDispatches([archived, active])).toBe(1);
    archived.maintenanceDeferredDeploy = undefined;
    expect(unresolvedWebhookDispatches([archived])).toBe(0);
    expect(archived.lastDeployDispatchStatus).toBe('failed');
  });
  it('已经归档的分支既不领取也不补发，原等待记录不变', async () => {
    const { branch, state, deps } = fixture();
    branch.archive = archive;
    const before = structuredClone(branch);
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    expect(branch).toEqual(before);
  });
  it('领取落盘时分支归档，归还原领取且不消耗次数，恢复后同一队列只发一次', async () => {
    const { branch, state, deps } = fixture();
    state.flush.mockImplementationOnce(async () => { branch.archive = archive; });
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(state.flush).toHaveBeenCalledTimes(2);
    expect(branch.maintenanceDeferredDeploy).toMatchObject({ claimed: false, attempts: 0 });
    branch.archive = null;
    await resumeMaintenanceDeploys(state, deps);
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(branch.lastDeployDispatchStatus).toBe('accepted');
  });
  it('排队超过派发巡检阈值，旧巡检不判中断也不触发另一条补发路径', async () => {
    const { state, branch, deps } = fixture();
    branch.lastDeployDispatchStatus = 'queued';
    branch.maintenanceDeferredDeploy!.createdAt = branch.lastDeployDispatchAt = iso(-20);
    expect(reconcileStaleDeployDispatches(state as any, { now: new Date(now), staleAfterMinutes: 15 })).toEqual([]);
    expect(branch.lastDeployDispatchStatus).toBe('queued');
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(reconcileStaleDeployDispatches(state as any, { now: new Date(now), staleAfterMinutes: 15 })).toEqual([]);
  });
  it('升级前的排队记录按结构识别，清除旧错误，并以恢复派发时间计算超时', async () => {
    const { branch, state, deps } = fixture();
    branch.lastDeployDispatchError = '历史错误';
    const view = () => branchDeliveryFacts(branch, { ...state, getDeploymentVersion: () => undefined } as any);
    expect(view()).toMatchObject({ lastDeployDispatchStatus: 'queued', lastDeployDispatchError: undefined });
    branch.githubCommitSha = 'next';
    expect(view().lastDeployDispatchStatus).toBeUndefined();
    branch.githubCommitSha = 'abc';
    const events = vi.fn();
    branchEvents.on('branch.updated', events);
    try {
      deps.dispatch.mockRejectedValueOnce(new SelfUpdateDeferredError('draining'));
      await resumeMaintenanceDeploys(state, deps);
      expect(branch.lastDeployDispatchStatus).toBe('queued');
      expect(branch.lastDeployDispatchError).toBeUndefined();
      await resumeMaintenanceDeploys(state, deps);
      expect(branch.lastDeployDispatchAt).toBe(iso(0));
      expect(events.mock.calls.map(([e]) => [e.branchId, e.patch.lastDeployDispatchStatus]))
        .toEqual([['b', 'queued'], ['b', 'accepted']]);
    } finally { branchEvents.off('branch.updated', events); }
  });
  it.each(['before', 'during'] as const)('部署已接收，领取 %s 出现同一提交的在途记录不重发', async timing => {
    const { branch, state, deps } = fixture();
    const run = { projectId: 'p', branchId: 'b', commitSha: 'abc', startedAt: iso(-1), status: 'preparing' } as DeploymentRun;
    const runs = timing === 'before' ? [run] : [];
    state.flush.mockImplementationOnce(async () => { runs.push(run); });
    const backing = { ...state, getDeploymentRuns: () => runs };
    await resumeMaintenanceDeploys(backing, deps);
    await resumeMaintenanceDeploys(backing, deps);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(branch.maintenanceDeferredDeploy).toBeUndefined();
    expect(branch.lastDeployDispatchStatus).toBe('accepted');
  });
  it.each(['failed', 'cancelled'] as const)('同一提交另有 %s 部署不吞掉尚未领取的请求，已领取则不盲发', async status => {
    for (const claimed of [false, true]) {
      const { state, branch, deps } = fixture();
      branch.maintenanceDeferredDeploy!.claimed = claimed;
      branch.lastDeploymentRunId = 'separate';
      const run = { id: 'separate', projectId: 'p', branchId: 'b', commitSha: 'abc', status, startedAt: iso(-1) } as DeploymentRun;
      const backing = { ...state, getDeploymentRuns: () => [run] };
      await resumeMaintenanceDeploys(backing, deps);
      await resumeMaintenanceDeploys(backing, deps);
      expect(deps.dispatch).toHaveBeenCalledTimes(claimed ? 0 : 1);
      expect(branch.lastDeployDispatchStatus).toBe(claimed ? 'failed' : 'accepted');
    }
  });
  it('其他项目、其他提交、单服务、上次的部署均不能吞掉本次排队', async () => {
    const { branch, state, deps } = fixture();
    const run = { projectId: 'p', branchId: 'b', commitSha: 'abc', startedAt: iso(-1) } as DeploymentRun;
    const getDeploymentRuns = () => [{ ...run, projectId: 'x' }, { ...run, branchId: 'x' },
      { ...run, commitSha: 'x' }, { ...run, profileId: 'web' }, { ...run, startedAt: iso(-6) }];
    await resumeMaintenanceDeploys({ ...state, getDeploymentRuns }, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(branch.lastDeployDispatchStatus).toBe('accepted');
  });
  it.each([
    ['旧提交在排空期间完成', 'old', -7, undefined, true],
    ['单服务先完成', 'abc', -1, 'web', true],
    ['相同版本已经部署完成', 'abc', -7, undefined, false],
    ['排队后已主动整分支回滚', 'old', -2, undefined, false],
  ] as const)('%s 时按实际部署记录判断是否继续', async (_name, commitSha, start, profileId, shouldResume) => {
    const { state, branch, deps } = fixture();
    branch.lastDeploymentRunId = 'latest';
    branch.lastDeployAt = iso(-1);
    const run = { id: 'latest', projectId: 'p', branchId: 'b', commitSha, profileId,
      startedAt: iso(start), finishedAt: iso(-1), status: 'running', events: [] } as DeploymentRun;
    const backing = { ...state, getDeploymentRuns: () => [run], getDeploymentVersion: () => undefined };
    const view = branchDeliveryFacts(branch, backing as any, { get: () => run });
    expect(view.lastDeployDispatchStatus === 'queued').toBe(shouldResume);
    await resumeMaintenanceDeploys(backing, deps);
    await resumeMaintenanceDeploys(backing, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(shouldResume ? 1 : 0);
    expect(branch.maintenanceDeferredDeploy).toBeUndefined();
  });
  it('领取写入期间再次排空，可以安全归还未发出的请求，恢复后只派发一次', async () => {
    const { branch, state, deps } = fixture();
    let draining = false;
    state.flush.mockImplementationOnce(async () => { draining = true; });
    await resumeMaintenanceDeploys(state, { ...deps, draining: () => draining });
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(branch.maintenanceDeferredDeploy).toMatchObject({ claimed: false, attempts: 0 });
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });
  it('部署端已接收但终态落盘失败须上报，不能再次派发', async () => {
    const { state, deps } = fixture();
    state.flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('final flush'));
    await expect(resumeMaintenanceDeploys(state, deps)).rejects.toThrow('final flush');
    await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });
  it('排空时不发；排空结束先持久化领取再发；成功后不重发', async () => {
    const { branch, state, deps } = fixture();
    await resumeMaintenanceDeploys(state, { ...deps, draining: () => true }); expect(deps.dispatch).not.toHaveBeenCalled();
    deps.dispatch.mockImplementation(async () => { expect(state.flush).toHaveBeenCalled(); expect(branch.maintenanceDeferredDeploy?.claimed).toBe(true); });
    await resumeMaintenanceDeploys(state, deps);
    expect(branch.lastDeployDispatchStatus).toBe('accepted'); expect(branch.maintenanceDeferredDeploy).toBeUndefined();
    await resumeMaintenanceDeploys(state, deps); expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });
  it('最多 3 次，仅明确的自更新拒绝允许等待后重发', async () => {
    const { branch, state, deps } = fixture(); deps.dispatch.mockRejectedValue(new SelfUpdateDeferredError('draining'));
    for (let i = 0; i < 4; i++) await resumeMaintenanceDeploys(state, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(3); expect(branch.maintenanceDeferredDeploy).toBeUndefined();
    expect(unresolvedWebhookDispatches([branch])).toBe(1);
  });
  it('超时/结果不明、过期、重启前已领取都不自动重试', async () => {
    for (const mode of ['ambiguous', 'expired', 'claimed']) {
      const { branch, state, deps } = fixture();
      if (mode === 'expired') branch.maintenanceDeferredDeploy!.createdAt = iso(-31);
      if (mode === 'claimed') branch.maintenanceDeferredDeploy!.claimed = true;
      deps.dispatch.mockRejectedValue(new Error('timeout'));
      await resumeMaintenanceDeploys(state, deps); await resumeMaintenanceDeploys(state, deps);
      expect(deps.dispatch).toHaveBeenCalledTimes(mode === 'ambiguous' ? 1 : 0);
      expect(branch.maintenanceDeferredDeploy).toBeUndefined(); expect(unresolvedWebhookDispatches([branch])).toBe(1);
    }
  });
  it('新提交/已成功部署取消旧补发，暂停项目不启动部署', async () => {
    const a = fixture(); a.branch.githubCommitSha = 'new'; await resumeMaintenanceDeploys(a.state, a.deps); expect(a.deps.dispatch).not.toHaveBeenCalled(); expect(unresolvedWebhookDispatches([a.branch])).toBe(0);
    const b = fixture(); b.branch.lastDeployAt = iso(-1); await resumeMaintenanceDeploys(b.state, b.deps); expect(b.deps.dispatch).not.toHaveBeenCalled();
    expect(unresolvedWebhookDispatches([b.branch])).toBe(0);
    const c = fixture(); c.state.getProject = () => ({ paused: true }); await resumeMaintenanceDeploys(c.state, c.deps); expect(c.deps.dispatch).not.toHaveBeenCalled();
  });
  it('并发收敛不重复领取，执行中被新提交替代不覆盖新状态', async () => {
    const { branch, state, deps } = fixture(); let done!: () => void;
    deps.dispatch.mockImplementation(() => new Promise<void>(r => { done = r; }));
    const run = resumeMaintenanceDeploys(state, deps); await vi.waitFor(() => expect(done).toBeDefined());
    await resumeMaintenanceDeploys(state, deps); expect(deps.dispatch).toHaveBeenCalledTimes(1);
    branch.maintenanceDeferredDeploy = undefined; branch.lastDeployDispatchCommitSha = 'new'; branch.lastDeployDispatchStatus = 'dispatching';
    done(); await run; expect(branch.lastDeployDispatchStatus).toBe('dispatching');
  });
  it('A 领取保存挂起或失败时，独立项目 B 仍准确补发一次', async () => {
    const { branch, deps } = fixture();
    const other = { ...fixture().branch, id: 'other', projectId: 'b' };
    let fail!: (error: Error) => void;
    const blocked = new Promise<void>((_, reject) => { fail = reject; });
    const branches = [branch, other];
    const state = { ...fixture().state, getAllBranches: () => branches,
      getBranch: (id: string) => branches.find(b => b.id === id),
      flush: (id?: string) => id === 'p' ? blocked : Promise.resolve() };
    const result = resumeMaintenanceDeploys(state, deps);
    await vi.waitFor(() => expect(deps.dispatch).toHaveBeenCalledWith('other', 'abc'));
    await resumeMaintenanceDeploys(state, deps);
    fail(new Error('A failed'));
    await expect(result).rejects.toThrow('A failed');
    expect(branch.maintenanceDeferredDeploy?.claimed).toBe(false);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });

  it('持久化失败不派发网络请求', async () => {
    const { state, deps } = fixture(); state.flush.mockRejectedValue(new Error('store down'));
    await expect(resumeMaintenanceDeploys(state, deps)).rejects.toThrow('store down'); expect(deps.dispatch).not.toHaveBeenCalled();
  });
  it('HTTP 503 只识别结构化 self_update_draining，其它拒绝不会被重试', async () => {
    let body = { error: 'self_update_draining' };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 503 })));
    try {
      const dispatch = defaultLocalhostDeploy({ masterPort: 7000 } as any, { getBranch: () => undefined } as any);
      await expect(dispatch('b', 'abc')).rejects.toBeInstanceOf(SelfUpdateDeferredError);
      body = { error: 'unavailable' }; await expect(dispatch('b', 'abc')).rejects.not.toBeInstanceOf(SelfUpdateDeferredError);
    } finally { vi.unstubAllGlobals(); }
  });
});
