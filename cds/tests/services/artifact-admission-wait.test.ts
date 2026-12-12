import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginSelfUpdateDrain, endSelfUpdateDrain } from '../../src/services/deploy-drain.js';
import { BranchOperationCoordinator, pendingDeployBody } from '../../src/services/branch-operation-coordinator.js';
import { refreshArtifactWaiters, registerArtifactWaitRefresher, requestArtifactWaitRefresh, scheduleArtifactRecheck } from '../../src/services/artifact-admission-wait.js';
import type { DeploymentInputSnapshot } from '../../src/services/deployment-input.js';
import type { ArtifactAdmission } from '../../src/services/artifact-admission.js';
import type { BranchEntry } from '../../src/types.js';

const target = 'b'.repeat(40);
const branch: BranchEntry = { id: 'b', projectId: 'p', branch: 'feature/b', worktreePath: '/tmp/b', status: 'running', createdAt: '2026-10-11', services: {} };
const waiting: ArtifactAdmission = { state: 'waiting', targetCommitSha: target, checkedAt: '', reason: 'missing', artifacts: [] };
function fixture() {
  const coordinator = new BranchOperationCoordinator();
  const request = { branchId: 'b', projectId: 'p', kind: 'deploy' as const, trigger: 'manual' as const, source: 'api.deploy-branch',
    actor: 'original-actor', commitSha: target, commitPinned: true, configHash: 'cfg' };
  const decision = coordinator.begin(request, { waitForArtifacts: true });
  const input: DeploymentInputSnapshot = { profiles: [{ id: 'api', name: 'API', dockerImage: `ghcr.io/owned/api:sha-${target}`,
    prebuiltImage: true, workDir: '.', command: '', containerPort: 3000 }], configuredEnv: { SECRET: 'private' },
    profileOverrides: undefined, ciTargetSha: target, targetCommitSha: target, configHash: 'cfg', artifactAdmission: waiting };
  coordinator.rememberDeploymentInput(decision.operationId, decision.generation, input);
  return { coordinator, request, decision, input };
}

describe('原任务的产物等待与领取', () => {
  it.each(['manual', 'webhook'] as const)('实时快照%s请求不排产物等待，不并入或覆盖在途操作', trigger => {
    const coordinator = new BranchOperationCoordinator();
    const request = { branchId: 'b', projectId: 'p', kind: 'deploy' as const, trigger,
      commitSha: target, commitPinned: true, configHash: 'cfg', hasOneShotOptions: true };
    expect(coordinator.begin(request, { waitForArtifacts: true, requireImmediate: true }).status).toBe('rejected');
    expect(coordinator.getArtifactWaiters()).toEqual([]); expect(coordinator.getActiveOperations()).toEqual([]);
    const active = coordinator.begin({ ...request, trigger: 'manual', hasOneShotOptions: false });
    expect(active.status).toBe('started');
    expect(coordinator.begin(request, { requireImmediate: true }).status).toBe('rejected');
    expect(coordinator.getPendingWebhookDeploy('b')).toBeUndefined(); expect(active.lease!.isCurrent()).toBe(true);
    coordinator.completeAll(active.lease!, 'completed');
    expect(coordinator.begin(request, { requireImmediate: true }).status).toBe('started');
  });
  it('未执行的原操作进入等待，不占分支执行租约且常规drain不能提前领取', () => {
    const { coordinator, decision, request } = fixture();
    expect(decision.status).toBe('merged'); expect(coordinator.getActiveOperations()).toHaveLength(0);
    expect(coordinator.drainReady()).toEqual([]);
    expect(coordinator.begin(request, { waitForArtifacts: true })).toMatchObject({ status: 'joined', operationId: decision.operationId, generation: decision.generation });
    expect(coordinator.getArtifactWaiters()).toHaveLength(1);
  });

  it('部分产物保持等待，全部确认后重放仍使用原身份、原范围、原来源和原配置', async () => {
    const { coordinator, decision } = fixture(); let available = false;
    const options = { coordinator, getBranch: () => branch, recheckMs: 0, containerService: {
      inspectDeploymentArtifacts: async (): Promise<ArtifactAdmission> => ({ ...waiting, state: available ? 'ready' : 'waiting' }) } };
    expect(await refreshArtifactWaiters(options)).toEqual([]);
    available = true; const [pending] = await refreshArtifactWaiters(options);
    expect(pending).toMatchObject({ operationId: decision.operationId, generation: decision.generation, request: { actor: 'original-actor', source: 'api.deploy-branch' } });
    expect(pendingDeployBody(pending).pendingReplay).toEqual({ operationId: decision.operationId, generation: decision.generation });
    const replay = { ...pending.request, pendingReplay: { operationId: pending.operationId, generation: pending.generation } };
    expect(coordinator.getDeploymentInputForReplay(replay)?.configuredEnv).toEqual({ SECRET: 'private' });
    expect(coordinator.begin(replay)).toMatchObject({ status: 'started', operationId: decision.operationId, generation: decision.generation });
    expect(await refreshArtifactWaiters(options)).toEqual([]);
  });

  it.each(['stop', 'new-target'] as const)('复核期间%s使旧目标失效，迟到成功不能恢复', async (action) => {
    const { coordinator, request, input } = fixture(); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const round = refreshArtifactWaiters({ coordinator, getBranch: () => branch, containerService: {
      inspectDeploymentArtifacts: async (): Promise<ArtifactAdmission> => { entered(); await gate; return { ...waiting, state: 'ready' }; } } });
    await started;
    if (action === 'stop') coordinator.begin({ branchId: 'b', projectId: 'p', kind: 'stop', trigger: 'manual' });
    else {
      const newer = coordinator.begin({ ...request, commitSha: 'c'.repeat(40) }, { waitForArtifacts: true });
      coordinator.rememberDeploymentInput(newer.operationId, newer.generation, { ...input, targetCommitSha: 'c'.repeat(40),
        artifactAdmission: { ...waiting, targetCommitSha: 'c'.repeat(40) } });
    }
    release(); expect(await round).toEqual([]);
    expect(coordinator.getArtifactWaiters().some(item => item.pending.request.commitSha === target)).toBe(false);
  });

  it('复核结果不能借同一操作身份改写目标或已受理私有配置', () => {
    const { coordinator } = fixture(); const [{ pending }] = coordinator.getArtifactWaiters();
    expect(coordinator.updateArtifactWaiter(pending, { ...waiting, state: 'ready', targetCommitSha: 'c'.repeat(40) })).toBe(false);
    expect(coordinator.drainReady()).toEqual([]);
    expect(coordinator.getArtifactWaiters()[0].input.configuredEnv).toEqual({ SECRET: 'private' });
  });

  it('超过单轮上限时只复制有限私有输入，并在后续轮次覆盖其他任务', async () => {
    const { coordinator, input, request } = fixture();
    for (let index = 1; index < 20; index++) {
      const decision = coordinator.begin({ ...request, branchId: `b${index}` }, { waitForArtifacts: true });
      coordinator.rememberDeploymentInput(decision.operationId, decision.generation, input);
    }
    expect(coordinator.getArtifactWaiters()).toHaveLength(16);
    const visited: string[] = [];
    const options = { coordinator, getBranch: (id: string) => ({ ...branch, id }), recheckMs: 0,
      containerService: { inspectDeploymentArtifacts: async (): Promise<ArtifactAdmission> => waiting },
      inspect: async (pending: any): Promise<ArtifactAdmission> => { visited.push(pending.branchId); return waiting; } };
    await refreshArtifactWaiters(options); expect(visited).toHaveLength(16);
    await refreshArtifactWaiters(options); expect(new Set(visited).size).toBe(20);
  });

  it('周期调用合并成同一轮，实际派发仅一次，并保留重试间隔', async () => {
    const { coordinator } = fixture(); let checks = 0; let now = 100;
    const options = { coordinator, now: () => now, getBranch: () => branch, containerService: {
      inspectDeploymentArtifacts: async (): Promise<ArtifactAdmission> => { checks++; return waiting; } } };
    let rounds = 0;
    registerArtifactWaitRefresher(coordinator, async () => { rounds++; await refreshArtifactWaiters(options); });
    const first = requestArtifactWaitRefresh(coordinator); const second = requestArtifactWaitRefresh(coordinator);
    expect(first).toBe(second); await first; expect(rounds).toBe(1); expect(checks).toBe(1);
    await requestArtifactWaitRefresh(coordinator); expect(checks).toBe(1);
    now += 30_000; await requestArtifactWaitRefresh(coordinator); expect(checks).toBe(2);
  });
});

describe('精确镜像发布回执与等待复核', () => {
  afterEach(() => { endSelfUpdateDrain(); vi.useRealTimers(); });

  function watch(coordinator: BranchOperationCoordinator, inspect: () => Promise<ArtifactAdmission>) {
    const retries: boolean[] = [];
    const dispatched: string[] = [];
    registerArtifactWaitRefresher(coordinator, async targetKeys => {
      const ready = await refreshArtifactWaiters({ coordinator, targetKeys, now: () => Date.now(), getBranch: id => ({ ...branch, id }),
        containerService: { inspectDeploymentArtifacts: async (_profiles, _target, assertCurrent, options) => {
          assertCurrent?.(); retries.push(!!options?.retry);
          return inspect();
        } } });
      dispatched.push(...ready.map(p => p.operationId));
    });
    return { retries, dispatched };
  }

  const missing = { ...waiting, checkedAt: '2026-12-11', profileIds: ['api'] };
  const ready: ArtifactAdmission = { ...waiting, state: 'ready', checkedAt: '2026-12-11' };

  it('另一项核验已取快照时受理的新部署，旧轮结束立即初查，无需等下一次巡检', async () => {
    vi.useFakeTimers();
    const { coordinator, request, input } = fixture();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const { retries, dispatched } = watch(coordinator, async () => { await hold; return ready; });
    const first = requestArtifactWaitRefresh(coordinator);
    await vi.advanceTimersByTimeAsync(0);
    const next = coordinator.begin({ ...request, branchId: 'next' }, { waitForArtifacts: true });
    coordinator.rememberDeploymentInput(next.operationId, next.generation, input);
    const second = requestArtifactWaitRefresh(coordinator);
    expect(retries).toEqual([false]);
    release(); await Promise.all([first, second]);
    expect(retries).toEqual([false, false]);
    expect(dispatched).toHaveLength(2); expect(dispatched[1]).toBe(next.operationId);
  });

  it('初查途中到达的重复回执合并成一次新鲜复核，保持原操作身份并且只派发一次', async () => {
    vi.useFakeTimers();
    const { coordinator, decision } = fixture();
    const [{ pending }] = coordinator.getArtifactWaiters();
    let finish!: (result: ArtifactAdmission) => void;
    const first = new Promise<ArtifactAdmission>(resolve => { finish = resolve; });
    let available = false;
    const { retries, dispatched } = watch(coordinator, async () => available ? ready : first);
    const round = requestArtifactWaitRefresh(coordinator);
    await vi.advanceTimersByTimeAsync(0);
    scheduleArtifactRecheck(coordinator, pending, '9/1');
    scheduleArtifactRecheck(coordinator, pending, '9/1');
    await vi.advanceTimersByTimeAsync(0);
    expect(retries).toEqual([false]); expect(dispatched).toEqual([]);
    available = true; finish(missing); await round;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retries).toEqual([false, false]);
    expect(dispatched).toEqual([decision.operationId]);
  });

  it.each(['verification-unavailable', 'access-denied', 'cache-budget', 'revision-mismatch', 'platform-mismatch'] as const)(
    '首次核验结果为 %s 时只给暂不可用的镜像一次提前补查，不直接放行',
    async reason => {
      vi.useFakeTimers();
      const { coordinator } = fixture();
      const result = { ...missing, reason };
      const { retries, dispatched } = watch(coordinator, async () => result);
      await requestArtifactWaitRefresh(coordinator);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(retries).toEqual([false]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(retries).toEqual(reason === 'verification-unavailable' ? [false, true] : [false]);
      expect(dispatched).toEqual([]);
      expect(coordinator.getArtifactWaiters()[0].input.artifactAdmission).toEqual(result);
    },
  );

  it('无回执的缺失镜像只补查一次，未通过仍等待，定期巡检仍用重试缓存', async () => {
    vi.useFakeTimers();
    const { coordinator } = fixture();
    const { retries, dispatched } = watch(coordinator, async () => missing);
    await requestArtifactWaitRefresh(coordinator);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(retries).toEqual([false]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(retries).toEqual([false, true]);
    expect(dispatched).toEqual([]);
    expect(coordinator.getArtifactWaiters()[0].input.artifactAdmission).toEqual(missing);
    await requestArtifactWaitRefresh(coordinator);
    expect(retries).toEqual([false, true, true]);
  });

  it('重复成功回执不能反复重拉，另一个工作流可唤醒，仍缺镜像时受单任务上限约束', async () => {
    vi.useFakeTimers();
    const { coordinator } = fixture();
    const [{ pending }] = coordinator.getArtifactWaiters();
    const { retries, dispatched } = watch(coordinator, async () => missing);
    await requestArtifactWaitRefresh(coordinator);
    for (const receipt of ['one', 'one', 'two', 'two', 'three', 'four', 'five']) {
      scheduleArtifactRecheck(coordinator, pending, receipt);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(retries).toEqual([false, false, false, false, false]);
    expect(dispatched).toEqual([]);
    expect(coordinator.isArtifactWaiterCurrent(pending)).toBe(true);
  });

  it('按 SHA 和原操作代次筛选后再限制单轮数量，目标之外的等待不参与抢占', async () => {
    vi.useFakeTimers();
    const { coordinator, input, request } = fixture();
    for (let index = 1; index < 20; index++) {
      const queued = coordinator.begin({ ...request, branchId: `other-${index}` }, { waitForArtifacts: true });
      coordinator.rememberDeploymentInput(queued.operationId, queued.generation, input);
    }
    const sha = 'a'.repeat(40);
    const queued = coordinator.begin({ ...request, branchId: 'late', commitSha: sha }, { waitForArtifacts: true });
    coordinator.rememberDeploymentInput(queued.operationId, queued.generation,
      { ...input, targetCommitSha: sha, artifactAdmission: { ...missing, targetCommitSha: sha } });
    const [{ pending }] = coordinator.getArtifactWaiters(16, 0, { targetCommitSha: sha });
    const { retries, dispatched } = watch(coordinator, async () => ({ ...ready, targetCommitSha: sha }));
    scheduleArtifactRecheck(coordinator, pending, '9/1');
    await vi.advanceTimersByTimeAsync(1);
    expect(retries).toEqual([false]);
    expect(dispatched).toEqual([queued.operationId]);
    expect(coordinator.getArtifactWaiterKeys()).toHaveLength(20);
  });

  it.each(['stop', 'drain', 'supersede'] as const)('回执到达后在领取前%s，不重查、不领取、不覆盖其他目标', async action => {
    vi.useFakeTimers();
    const { coordinator, input, request } = fixture();
    const [{ pending }] = coordinator.getArtifactWaiters();
    const { retries, dispatched } = watch(coordinator, async () => ready);
    scheduleArtifactRecheck(coordinator, pending, '9/1');
    if (action === 'stop') coordinator.cancelBranch('b', 'stop');
    if (action === 'drain') beginSelfUpdateDrain(Date.now());
    if (action === 'supersede') {
      const next = 'a'.repeat(40);
      const decision = coordinator.begin({ ...request, commitSha: next }, { waitForArtifacts: true });
      coordinator.rememberDeploymentInput(decision.operationId, decision.generation,
        { ...input, targetCommitSha: next, artifactAdmission: { ...waiting, targetCommitSha: next } });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retries).toEqual([]); expect(dispatched).toEqual([]);
  });

  it('复核完成前进入排空，已通过的镜像不能领取，原任务留待后续巡检', async () => {
    vi.useFakeTimers();
    const { coordinator } = fixture();
    const [{ pending }] = coordinator.getArtifactWaiters();
    const { retries, dispatched } = watch(coordinator, async () => { beginSelfUpdateDrain(Date.now()); return ready; });
    scheduleArtifactRecheck(coordinator, pending, '9/1');
    await vi.advanceTimersByTimeAsync(1);
    expect(retries).toEqual([false]); expect(dispatched).toEqual([]);
    expect(coordinator.isArtifactWaiterCurrent(pending)).toBe(true);
  });
});

it('本机拉取提示只在同轮同一项目可见，下一轮与构建唤醒均从空集合开始', async () => {
  const { coordinator, request, input } = fixture();
  for (const [branchId, projectId] of [['c', 'p'], ['d', 'other']]) {
    const next = coordinator.begin({ ...request, branchId, projectId }, { waitForArtifacts: true });
    coordinator.rememberDeploymentInput(next.operationId, next.generation, input);
  }
  const seen: string[] = [];
  const inspect: NonNullable<Parameters<typeof refreshArtifactWaiters>[0]['inspect']> =
    async (pending, _input, _entry, _assert, _fresh, pulls) => {
      seen.push(pending.request.projectId + '-' + pulls.size);
      pulls.set('ref', 'hint');
      return waiting;
    };
  const options = { coordinator, inspect, recheckMs: 0, getBranch: (id: string) => ({ ...branch, id, projectId: id === 'd' ? 'other' : 'p' }),
    containerService: { inspectDeploymentArtifacts: async () => waiting } };
  await refreshArtifactWaiters(options);
  expect(seen.sort()).toEqual(['other-0', 'p-0', 'p-1']);
  seen.length = 0;
  await refreshArtifactWaiters({ ...options, targetKeys: new Set(coordinator.getArtifactWaiterKeys()) });
  expect(seen.sort()).toEqual(['other-0', 'p-0', 'p-1']);
});
