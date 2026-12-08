import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { branchEvents } from '../../src/services/branch-events.js';
import { DeploymentRunService } from '../../src/services/deployment-run.js';
import { StateService } from '../../src/services/state.js';

describe('DeploymentRunService', () => {
  let stateFile: string;
  let stateService: StateService;
  let clock: Date;

  beforeEach(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-deployment-run-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile);
    stateService.load();
    stateService.addProject({ id: 'p1', slug: 'p1', name: 'P1' } as any);
    stateService.addBranch({
      id: 'b1',
      projectId: 'p1',
      branch: 'feat/run-ledger',
      worktreePath: '/tmp/b1',
      services: {},
      status: 'idle',
      createdAt: '2026-07-10T00:00:00.000Z',
    });
    clock = new Date('2026-07-10T01:00:00.000Z');
  });

  it('有效排队不按执行心跳超时，队列取消立即更新同一代次run', async () => {
    const runs = new DeploymentRunService(stateService, { now: () => clock });
    const coordinator = new BranchOperationCoordinator(); runs.bindOperationCoordinator(coordinator);
    const active = coordinator.begin({ projectId: 'p1', branchId: 'b1', kind: 'deploy', trigger: 'manual' });
    const queued = coordinator.begin({ projectId: 'p1', branchId: 'b1', kind: 'deploy', trigger: 'webhook', commitSha: 'b'.repeat(40), commitPinned: true, configHash: 'cfg' });
    const run = await runs.begin({ projectId: 'p1', branchId: 'b1', trigger: 'webhook', initialStatus: 'queued', operationId: queued.operationId, operationGeneration: queued.generation });
    clock = new Date(clock.getTime() + 30 * 60_000);
    expect(runs.reconcileInterrupted()).toEqual([]); expect(runs.get(run.id)?.status).toBe('queued');
    coordinator.completeAll(active.lease!, 'completed');
    expect(runs.reconcileInterrupted()).toEqual([]);
    coordinator.cancelBranch('b1', '停止分支');
    expect(runs.get(run.id)?.status).toBe('cancelled');
  });

  it('重放凭据过期在等待查询中取消原run，不重复迁移终态', async () => {
    let realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow);
    try {
      const runs = new DeploymentRunService(stateService, { now: () => clock });
      const coordinator = new BranchOperationCoordinator(); runs.bindOperationCoordinator(coordinator);
      const active = coordinator.begin({ projectId: 'p1', branchId: 'b1', kind: 'deploy', trigger: 'manual' });
      const queued = coordinator.begin({ projectId: 'p1', branchId: 'b1', kind: 'deploy', trigger: 'webhook', commitSha: 'b'.repeat(40), commitPinned: true, configHash: 'cfg' });
      const run = await runs.begin({ projectId: 'p1', branchId: 'b1', trigger: 'webhook', initialStatus: 'queued', operationId: queued.operationId, operationGeneration: queued.generation });
      coordinator.completeAll(active.lease!, 'completed');
      realNow += 6 * 60_000; clock = new Date(clock.getTime() + 30 * 60_000);
      expect(() => runs.reconcileInterrupted()).not.toThrow();
      expect(runs.get(run.id)?.status).toBe('cancelled');
      expect(runs.get(run.id)?.events.filter((event) => event.phase === 'superseded')).toHaveLength(1);
    } finally { nowSpy.mockRestore(); }
  });

  it('没有对应实际待办的过期queued记录仍收敛为失败', async () => {
    const runs = new DeploymentRunService(stateService, { now: () => clock });
    const run = await runs.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual', initialStatus: 'queued', operationId: 'op_missing', operationGeneration: 2 });
    clock = new Date(clock.getTime() + 30 * 60_000);
    expect(runs.reconcileInterrupted().map((r) => r.id)).toEqual([run.id]);
    expect(runs.get(run.id)?.status).toBe('failed');
  });

  afterEach(async () => {
    await stateService.flush();
    const dir = path.dirname(stateFile);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function createService(maxEvents = 500): DeploymentRunService {
    return new DeploymentRunService(stateService, {
      now: () => new Date(clock),
      idFactory: () => 'dr_test',
      maxEvents,
    });
  }

  it('缺产物等待可靠保存并恢复原run、配置和代次，领取后不再次恢复', async () => {
    const target = 'b'.repeat(40); const coordinator = new BranchOperationCoordinator();
    const intentKeyDirectory = path.dirname(stateFile);
    const runs = new DeploymentRunService(stateService, { intentKeyDirectory }); runs.bindOperationCoordinator(coordinator);
    const request = { projectId: 'p1', branchId: 'b1', profileId: 'api', kind: 'deploy-profile' as const,
      trigger: 'manual' as const, actor: 'original', source: 'api.deploy-profile', commitSha: target, commitPinned: true, configHash: 'cfg' };
    const decision = coordinator.begin(request, { waitForArtifacts: true });
    const input = { profiles: [{ id: 'api', name: 'API', dockerImage: `ghcr.io/owned/api:sha-${target}`, workDir: '.', command: '',
      containerPort: 3000, prebuiltImage: true }], configuredEnv: { SECRET: 'original-private-value' }, configHash: 'cfg',
      profileOverrides: undefined, ciTargetSha: target, targetCommitSha: target,
      artifactAdmission: { state: 'waiting' as const, targetCommitSha: target, checkedAt: '', reason: 'missing' as const, artifacts: [] } };
    coordinator.rememberDeploymentInput(decision.operationId, decision.generation, input);
    const run = await runs.begin({ projectId: 'p1', branchId: 'b1', profileId: 'api', trigger: 'manual', initialStatus: 'queued',
      operationId: decision.operationId, operationGeneration: decision.generation, commitSha: target, configHash: 'cfg', phase: 'artifact-wait',
      executionInput: { request, input } });
    const progress = { ...input.artifactAdmission, executorId: 'local', checkedAt: clock.toISOString(), artifacts: [{
      profileIds: ['api'], image: `ghcr.io/owned/api@sha256:${'a'.repeat(64)}`, revision: target, platform: 'linux/amd64',
      selectedImage: input.profiles[0].dockerImage, requestedImage: input.profiles[0].dockerImage,
    }] };
    await runs.checkpointArtifactWait(run, { ...progress, executorId: 'different-executor' });
    await runs.checkpointArtifactWait(run, { ...progress, targetCommitSha: 'c'.repeat(40) });
    await runs.checkpointArtifactWait(run, { ...progress, state: 'ready' });
    const unchanged = new StateService(stateFile); unchanged.load();
    const unchangedCoordinator = new BranchOperationCoordinator();
    expect(new DeploymentRunService(unchanged, { intentKeyDirectory }).restoreQueued(unchangedCoordinator).map(item => item.id)).toEqual([run.id]);
    expect(unchangedCoordinator.getArtifactWaiters()[0].input.artifactAdmission).toEqual(input.artifactAdmission);
    await runs.checkpointArtifactWait(run, progress);
    expect(runs.canPreserveQueuedRun(run.id, coordinator)).toBe(true);
    const cold = new StateService(stateFile); cold.load();
    const recovered = new DeploymentRunService(cold, { intentKeyDirectory }); const nextCoordinator = new BranchOperationCoordinator();
    expect(recovered.restoreQueued(nextCoordinator).map(item => item.id)).toEqual([run.id]);
    const [{ pending, input: restored }] = nextCoordinator.getArtifactWaiters();
    expect(pending).toMatchObject({ operationId: decision.operationId, generation: decision.generation, request: { source: 'api.deploy-profile', actor: 'original', profileId: 'api' } });
    expect(restored.configuredEnv).toEqual(input.configuredEnv); expect(nextCoordinator.drainReady()).toEqual([]);
    expect(restored.artifactAdmission).toEqual(progress);
    nextCoordinator.updateArtifactWaiter(pending, { ...restored.artifactAdmission!, state: 'ready' });
    const [claim] = nextCoordinator.drainReady();
    const replay = nextCoordinator.begin({ ...claim.request, pendingReplay: { operationId: claim.operationId, generation: claim.generation } });
    expect(replay).toMatchObject({ status: 'started', operationId: decision.operationId, generation: decision.generation });
    await recovered.claimQueued(run.id);
    const afterClaim = new StateService(stateFile); afterClaim.load();
    expect(new DeploymentRunService(afterClaim).restoreQueued(new BranchOperationCoordinator())).toEqual([]);
    expect(afterClaim.getDeploymentRun(run.id)?.status).toBe('preparing');
    await recovered.flush();
  });

  it('persists the run before execution and links it from the branch', async () => {
    const service = createService();
    const run = await service.begin({
      projectId: 'p1',
      branchId: 'b1',
      trigger: 'webhook',
      commitSha: 'abc123',
    });

    expect(run.status).toBe('pending');
    expect(run.seq).toBe(1);
    expect(run.events[0].status).toBe('pending');
    expect(stateService.getBranch('b1')?.lastDeploymentRunId).toBe('dr_test');

    const reloadedState = new StateService(stateFile);
    reloadedState.load();
    expect(reloadedState.getDeploymentRun('dr_test')?.commitSha).toBe('abc123');
    expect(reloadedState.getBranch('b1')?.lastDeploymentRunId).toBe('dr_test');
  });

  it('发布当前部署的排队、执行和终态变更，旧任务收尾时不刷新分支', async () => {
    const runs = new DeploymentRunService(stateService);
    const stages: string[] = [];
    const readCurrent = () => {
      const id = stateService.getBranch('b1')?.lastDeploymentRunId;
      if (id) stages.push(runs.get(id)!.status);
    };
    branchEvents.on('branch.updated', readCurrent);
    try {
      const first = await runs.begin({ projectId: 'p1', branchId: 'b1', trigger: 'webhook', initialStatus: 'queued', commitSha: 'a'.repeat(40) });
      runs.transition(first.id, 'preparing', { phase: 'prepare', message: '准备部署' });
      const next = await runs.begin({ projectId: 'p1', branchId: 'b1', trigger: 'webhook', initialStatus: 'queued', commitSha: 'b'.repeat(40) });
      runs.cancel(first.id, '被新提交替代');
      runs.cancel(next.id, '已取消');
      expect(stages).toEqual(['queued', 'preparing', 'queued', 'cancelled']);
    } finally {
      branchEvents.off('branch.updated', readCurrent);
    }
  });

  it('enforces legal transitions and keeps terminal runs immutable', async () => {
    const service = createService();
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    service.transition('dr_test', 'preparing', { phase: 'pull', message: '正在准备源码' });
    service.transition('dr_test', 'building', { phase: 'build', message: '正在构建' });
    service.transition('dr_test', 'starting', { phase: 'start', message: '正在启动' });
    service.transition('dr_test', 'verifying', { phase: 'ready', message: '正在验证' });
    const completed = service.transition('dr_test', 'running', { phase: 'complete', message: '部署完成' });

    expect(completed.status).toBe('running');
    expect(completed.finishedAt).toBeTruthy();
    expect(completed.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(() => service.append('dr_test', {
      phase: 'late', level: 'info', status: 'done', message: '不应追加',
    })).toThrow(/terminal/);
  });

  it('rejects skipped states that would make the ledger ambiguous', async () => {
    const service = createService();
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    expect(() => service.transition('dr_test', 'running', {
      phase: 'complete',
      message: '跳过全部阶段',
    })).toThrow(/pending -> running/);
  });

  it('supports afterSeq resume and reports a truncated event window', async () => {
    const service = createService(3);
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    service.append('dr_test', { phase: 'one', level: 'info', status: 'running', message: 'one' });
    service.append('dr_test', { phase: 'two', level: 'info', status: 'running', message: 'two' });
    service.append('dr_test', { phase: 'three', level: 'info', status: 'running', message: 'three' });

    const run = service.get('dr_test')!;
    expect(run.seq).toBe(4);
    expect(run.firstEventSeq).toBe(2);
    expect(service.getEventsAfter('dr_test', 2).events.map((event) => event.seq)).toEqual([3, 4]);
    expect(service.getEventsAfter('dr_test', 0).truncated).toBe(true);
  });

  it('reconciles stale non-terminal runs to a structured failure', async () => {
    const service = createService();
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'system' });
    service.transition('dr_test', 'preparing', { phase: 'pull', message: '正在准备' });
    clock = new Date('2026-07-10T01:20:01.000Z');

    const reconciled = service.reconcileInterrupted(clock, 20 * 60 * 1000);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].status).toBe('failed');
    expect(reconciled[0].failure).toMatchObject({
      code: 'cds.run.interrupted',
      owner: 'cds',
      retryable: true,
    });
  });

  it('启动收尸：心跳早于本进程启动时刻的在途 run 一律收掉，不等 15 分钟；晚于启动的不动', async () => {
    const service = createService();
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    service.transition('dr_test', 'preparing', { phase: 'pull', message: '正在准备' });
    // 上一个进程在 01:04 写了最后一次心跳
    clock = new Date('2026-07-10T01:04:00.000Z');
    service.append('dr_test', { phase: 'build', level: 'info', status: 'info', message: '构建心跳' });

    // 本进程 01:05 起来：心跳才停 1 分钟，周期收割不会碰它——但它已经没人推了
    const processStartedAt = new Date('2026-07-10T01:05:00.000Z');
    clock = new Date('2026-07-10T01:05:30.000Z');
    expect(service.reconcileInterrupted(clock, 15 * 60 * 1000)).toHaveLength(0);
    const orphaned = service.reconcileOrphanedByRestart(processStartedAt);
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0].status).toBe('failed');
    expect(orphaned[0].failure).toMatchObject({ code: 'cds.run.interrupted-by-restart', retryable: true });

    // 重入幂等
    expect(service.reconcileOrphanedByRestart(processStartedAt)).toHaveLength(0);
  });

  it('启动收尸不碰本进程起来之后才有心跳的 run', async () => {
    const service = createService();
    clock = new Date('2026-07-10T01:06:00.000Z');
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    service.transition('dr_test', 'preparing', { phase: 'pull', message: '正在准备' });
    expect(service.reconcileOrphanedByRestart(new Date('2026-07-10T01:05:00.000Z'))).toHaveLength(0);
    expect(service.get('dr_test')!.status).toBe('preparing');
  });

  it('reconcileInterrupted 周期语义：心跳新鲜不收割、终态跳过、重入幂等', async () => {
    const service = createService();
    await service.begin({ projectId: 'p1', branchId: 'b1', trigger: 'manual' });
    service.transition('dr_test', 'preparing', { phase: 'pull', message: '正在准备' });

    // 心跳新鲜（刚 append 过）→ 不收割
    clock = new Date('2026-07-10T01:05:00.000Z');
    service.append('dr_test', { phase: 'queue', level: 'info', status: 'info', message: '排队心跳' });
    expect(service.reconcileInterrupted(clock, 15 * 60 * 1000)).toHaveLength(0);

    // 心跳停跳超过阈值 → 收割为失败
    clock = new Date('2026-07-10T01:20:01.000Z');
    const reaped = service.reconcileInterrupted(clock, 15 * 60 * 1000);
    expect(reaped).toHaveLength(1);
    expect(reaped[0].status).toBe('failed');

    // 已终态 → 第二轮（周期重入）不再处理，幂等
    clock = new Date('2026-07-10T02:00:00.000Z');
    expect(service.reconcileInterrupted(clock, 15 * 60 * 1000)).toHaveLength(0);
  });

  it('refuses a project and branch mismatch', async () => {
    const service = createService();
    await expect(service.begin({
      projectId: 'other',
      branchId: 'b1',
      trigger: 'manual',
    })).rejects.toThrow(/project mismatch/);
  });
});
