import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_DEPLOYMENT_RUNS_PER_PROJECT, StateService } from '../../src/services/state.js';
import { BranchLifecycleService, branchCompletelyStarted } from '../../src/services/branch-lifecycle.js';
import { isAutoWakeEligible } from '../../src/services/branch-wake-eligibility.js';
import type { BranchEntry } from '../../src/types.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

const DAY = 86_400_000;
const roots: string[] = [];
afterEach(async () => { await flushAllJsonStateStores(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-branch-lifecycle-')); roots.push(root);
  const state = new StateService(path.join(root, 'state.json')); state.load();
  let now = Date.parse('2026-11-09T12:00:00Z');
  const observed = new Set<string>(); let known = true;
  const active = new Set<string>(); const audit = { record: vi.fn() };
  const add = (id: string, overrides: Partial<BranchEntry> = {}) => {
    const branch = { id, projectId: 'default', branch: `feature/${id}`, worktreePath: path.join(root, id), services: {},
      status: 'idle', createdAt: new Date(now - 2 * DAY).toISOString(), ...overrides } as BranchEntry;
    fs.mkdirSync(branch.worktreePath, { recursive: true }); fs.writeFileSync(path.join(branch.worktreePath, 'data'), 'keep me');
    state.addBranch(branch); for (const service of Object.values(branch.services)) if (service.status === 'running') observed.add(service.containerName);
    return state.getBranch(id)!;
  };
  const stop = vi.fn(async (branch: BranchEntry) => {
    for (const service of Object.values(branch.services)) { observed.delete(service.containerName); service.status = 'stopped'; }
    branch.status = 'idle';
  });
  const remove = vi.fn(async (id: string) => { state.removeBranch(id); });
  const service = new BranchLifecycleService({ state, clock: () => now, observed: () => known ? observed : null,
    active: id => active.has(id), expectedProfiles: () => ['api', 'web'], stop, remove, audit, flush: () => state.flush() });
  return { root, state, service, add, stop, remove, active, audit, observed, advance: (ms: number) => { now += ms; }, unknown: () => { known = false; } };
}
function partial(): Partial<BranchEntry> { return { services: { api: { profileId: 'api', containerName: 'owned-api', status: 'running', hostPort: 12000 } } }; }

describe('分支生命周期与归档', () => {
  it('扫描只保存计时改变的分支，计时稳定后不重复写入', async () => {
    const f = fixture();
    const since = '2026-11-09T11:59:00Z';
    const starting = f.add('partial', partial());
    const ready = f.add('ready', { status: 'running', incompleteSince: since, services: {
      api: { profileId: 'api', containerName: 'ready-api', status: 'running', hostPort: 12001 },
      web: { profileId: 'web', containerName: 'ready-web', status: 'running', hostPort: 12002 },
    } });
    const idle = f.add('idle', { incompleteSince: since, lastAccessedAt: since });
    f.add('untouched', { lastAccessedAt: since });
    const save = vi.spyOn(f.state.getBackingStore(), 'save');
    await f.service.sweep();
    expect(save.mock.calls.map(([, hints]) => hints)).toEqual([
      [{ kind: 'branches', id: starting.id }],
      [{ kind: 'branches', id: ready.id }],
      [{ kind: 'branches', id: idle.id }],
    ]);
    expect(starting.incompleteSince).toBe('2026-11-09T12:00:00.000Z');
    expect(ready.incompleteSince).toBeNull();
    expect(idle.incompleteSince).toBeNull();
    save.mockClear();
    f.advance(60_000);
    await f.service.sweep();
    expect(save).not.toHaveBeenCalled();
  });

  it('被动预览访问在归档前可唤醒、归档中拒绝，恢复后才重新允许', async () => {
    const f = fixture();
    const branch = f.add('cooled', { ...partial(), status: 'idle', lastStopSource: 'cds' });
    branch.services.api.status = 'stopped';
    expect(isAutoWakeEligible(branch)).toBe(true);
    await f.service.archive(branch.id, 'manual archive', 'user');
    expect(branch.archive).toBeTruthy();
    expect(isAutoWakeEligible(branch)).toBe(false);
    await f.service.restore(branch.id, 'user');
    expect(isAutoWakeEligible(branch)).toBe(true);
  });

  it('30分钟前保留部分运行，边界到达后停止全部本分支容器并记录策略原因', async () => {
    const f = fixture(); const branch = f.add('partial', partial());
    await f.service.sweep(); expect(f.stop).not.toHaveBeenCalled();
    f.advance(30 * 60_000 - 1); await f.service.sweep(); expect(f.stop).not.toHaveBeenCalled();
    const save = vi.spyOn(f.state.getBackingStore(), 'save');
    f.advance(1); await f.service.sweep(); expect(f.stop).toHaveBeenCalledTimes(1);
    expect(save.mock.calls.map(([, hints]) => hints)).toEqual([
      [{ kind: 'branches', id: branch.id }, { kind: 'activityLogs' }],
    ]);
    expect(f.state.getActivityLogs(branch.projectId)[0]).toMatchObject({ type: 'stop', branchId: branch.id });
    expect(branch.services.api.status).toBe('stopped'); expect(branch.lastStopSource).toBe('cds');
    expect(branch.lastStopReason).toContain('整组未完全启动超过 30 分钟');
    expect(branch.archive).toBeUndefined(); expect(branch.incompleteSince).toBeNull();
    expect(fs.readFileSync(path.join(branch.worktreePath, 'data'), 'utf8')).toBe('keep me');
    expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'branch.lifecycle.startup-stopped' }));
  });

  it('CI失败但旧版本整组健康时，不自动停止健康服务', async () => {
    const f = fixture(); f.add('healthy', { ...partial(), status: 'running', ciImageStatus: 'failed',
      services: { ...partial().services, web: { profileId: 'web', containerName: 'owned-web', status: 'running', hostPort: 12001 } } });
    await f.service.sweep(); f.advance(DAY); await f.service.sweep(); expect(f.stop).not.toHaveBeenCalled();
  });

  it.each([true, false])('替换失败保留旧发布实例，仅在完整运行可观察时保护健康预览：%s', async healthy => {
    const f = fixture();
    const branch = f.add('replacement', { status: 'running', services: {
      api: { profileId: 'api', containerName: 'old-api', hostPort: 1, status: 'running' },
      web: { profileId: 'web', containerName: 'old-web', hostPort: 2, status: 'running' },
    } });
    for (const service of Object.values(branch.services)) {
      service.servingRuntime = { containerName: service.containerName, hostPort: service.hostPort };
      service.containerName = `failed-${service.profileId}`;
      service.status = 'error';
    }
    branch.status = 'error';
    if (!healthy) f.observed.delete('old-web');
    await f.service.sweep();
    f.advance(31 * 60_000); await f.service.sweep();
    expect(f.stop).toHaveBeenCalledTimes(healthy ? 0 : 1);
    if (healthy) {
      expect(f.service.preview('default', 'incomplete').candidates).toHaveLength(0);
      expect(branch.lastStopReason).toBeUndefined();
    }
  });

  it('用户重新部署使用本轮30分钟窗口，不继承前一轮未完成计时', async () => {
    const f = fixture(); const branch = f.add('retry', partial()); await f.service.sweep();
    f.advance(20 * 60_000); branch.lastDeployStartedAt = '2026-11-09T12:20:00Z'; await f.service.sweep();
    f.advance(10 * 60_000); await f.service.sweep(); expect(f.stop).not.toHaveBeenCalled();
    f.advance(20 * 60_000); await f.service.sweep(); expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it('CI等待及停止的空分支可归档，完整运行分支不在主要清理范围', async () => {
    const f = fixture(); f.add('ci', { ciImageStatus: 'waiting' }); f.add('stopped');
    f.add('healthy', { services: { api: { profileId: 'api', containerName: 'a', status: 'running', hostPort: 1 },
      web: { profileId: 'web', containerName: 'w', status: 'running', hostPort: 2 } }, status: 'running' });
    expect(f.service.preview('default', 'incomplete').candidates.map(b => b.id)).toEqual(['ci', 'stopped']);
    expect(f.service.preview('default', 'all').candidates).toHaveLength(3);
    const result = await f.service.cleanup('default', 'incomplete', 'user');
    expect(result.archivedCount).toBe(2); expect(f.stop).not.toHaveBeenCalled();
    expect(f.state.getBranch('ci')?.archive?.reason).toContain('未完全启动');
    expect(f.state.getBranch('healthy')?.archive).toBeUndefined();
  });

  it('归档只隐藏和停止；工作区、数据及服务元数据在保留期内仍存在，重载可恢复', async () => {
    const f = fixture(); const branch = f.add('partial', partial());
    const save = vi.spyOn(f.state.getBackingStore(), 'save');
    await f.service.archive(branch.id, 'manual archive', 'user');
    expect(f.stop).toHaveBeenCalledTimes(1); expect(f.remove).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(branch.worktreePath, 'data'))).toBe(true);
    const reloaded = new StateService(path.join(f.root, 'state.json')); reloaded.load();
    expect(reloaded.getBranch(branch.id)?.archive?.actor).toBe('user');
    expect(reloaded.getActivityLogs(branch.projectId)[0]).toMatchObject({ type: 'branch-archived', branchId: branch.id });
    expect(reloaded.getBranch(branch.id)?.services.api.status).toBe('stopped');
    await f.service.restore(branch.id, 'user'); expect(branch.archive).toBeNull();
    await f.service.sweep(); expect(branch.archive).toBeNull(); expect(f.stop).toHaveBeenCalledTimes(1);
    const scope = [{ kind: 'branches', id: branch.id }, { kind: 'activityLogs' }];
    expect(save.mock.calls.map(([, hints]) => hints)).toEqual([scope, scope]);
    expect(f.state.getActivityLogs(branch.projectId)[0]).toMatchObject({ type: 'branch-restored', branchId: branch.id });
  });

  it('退役快照保留期间即使早已过期也不得删除分支，仍能从归档恢复', async () => {
    const f = fixture(), b = f.add('pending');
    await f.service.archive('pending', 'manual', 'user');
    f.advance(38 * DAY);
    Object.assign(b, { retirementNeedsDeploy: true, retirementSnapshotDigest: 'a'.repeat(64) });
    await f.service.sweep();
    expect(f.remove).not.toHaveBeenCalled();
    await f.service.restore('pending', 'user');
    expect(b.archive).toBeNull();
    expect(b.retirementNeedsDeploy).toBe(true);
  });

  it('归档30天边界之前绝不物理回收，到期才调用已有分支回收流程', async () => {
    const f = fixture(); f.add('old'); await f.service.archive('old', 'manual', 'user');
    f.advance(30 * DAY - 1); await f.service.sweep(); expect(f.remove).not.toHaveBeenCalled();
    f.advance(1); await f.service.sweep(); expect(f.remove).toHaveBeenCalledTimes(1); expect(f.remove).toHaveBeenCalledWith('old');
  });

  it.each([undefined, 'embedded', 'master-node'])('本机归属%s到期后可回收，远端归属保留并记录延后', async executorId => {
    const f = fixture(); f.add('local', { executorId }); f.add('remote', { executorId: 'remote-node' });
    await f.service.archive('local', 'manual'); await f.service.archive('remote', 'manual');
    f.advance(30 * DAY); await f.service.sweep();
    expect(f.remove).toHaveBeenCalledTimes(1); expect(f.remove).toHaveBeenCalledWith('local');
    expect(f.state.getBranch('remote')?.archive).toBeTruthy();
    expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ branchId: 'remote', action: 'branch.lifecycle.deferred', message: expect.stringContaining('远端') }));
  });

  it('没有访问记录且闲置24小时才自动归档；记录过预览的分支不套用此规则', async () => {
    const f = fixture(); const old = f.add('never'); f.add('visited', { lastAccessedAt: new Date().toISOString() });
    f.add('recent', { createdAt: '2026-11-09T11:59:00Z' });
    await f.service.sweep(); expect(old.archive).toBeTruthy(); expect(f.state.getBranch('visited')?.archive).toBeUndefined();
    expect(f.state.getBranch('recent')?.archive).toBeUndefined();
  });

  it('主分支、固定、调试中以及忙碌分支都跳过，跨项目目标也不进入清理', async () => {
    const f = fixture(); f.add('main', { branch: 'main', ...partial() }); f.add('pinned', { pinnedByUser: true });
    f.add('debug', { isColorMarked: true }); f.add('busy'); f.active.add('busy'); f.add('other', { projectId: 'other' });
    expect(f.service.preview('default', 'all').candidates).toHaveLength(0);
    await f.service.sweep(); expect(f.stop).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });

  it('Docker状态未知或停止未确认时不归档，失败不能伪装成已经释放资源', async () => {
    const f = fixture(); const branch = f.add('partial', partial()); f.stop.mockImplementation(async () => {});
    await expect(f.service.archive(branch.id, 'manual')).rejects.toThrow('停止尚未确认');
    expect(branch.archive).toBeUndefined(); f.unknown();
    await expect(f.service.archive(branch.id, 'manual')).rejects.toThrow('状态尚未确认'); expect(branch.archive).toBeUndefined();
  });

  it('停止过程中有新push则取消归档，保留新提交在默认列表', async () => {
    const f = fixture(); const branch = f.add('raced', partial());
    f.stop.mockImplementation(async () => { branch.lastPushAt = '2026-11-09T12:01:00Z'; });
    await expect(f.service.archive(branch.id, 'manual')).rejects.toThrow('分支状态已变化'); expect(branch.archive).toBeUndefined();
  });

  it('副本没有就绪时整组不算完全启动', () => {
    const branch = { status: 'running', services: { api: { status: 'running' } }, replicaSets: {
      api: { enabled: true, members: [{ status: 'provisioning' }] },
    } } as unknown as BranchEntry;
    expect(branchCompletelyStarted(branch, ['api'])).toBe(false);
  });

  it('自动停止期间的新push不被旧策略覆盖为停止记录', async () => {
    const f = fixture(); const branch = f.add('raced-stop', { ...partial(), incompleteSince: '2026-11-09T10:00:00Z' });
    f.stop.mockImplementation(async () => { branch.lastPushAt = '2026-11-09T12:01:00Z'; });
    await f.service.sweep();
    expect(branch.lastStopReason).toBeUndefined();
    expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'branch.lifecycle.deferred', message: expect.stringContaining('分支状态已变化') }));
  });

  it('恢复时取得锁失败不泄漏清理标志，重试仍能恢复', async () => {
    const f = fixture(); f.add('restore'); await f.service.archive('restore', 'manual');
    const release = vi.fn(); const lock = vi.fn().mockImplementationOnce(() => { throw new Error('busy'); })
      .mockImplementation(() => ({ assertCurrent: () => {}, release }));
    const service = new BranchLifecycleService({ state: f.state, observed: () => new Set(), active: () => false,
      stop: f.stop, remove: f.remove, lock });
    await expect(service.restore('restore', 'user')).rejects.toThrow('busy');
    expect(f.state.getBranch('restore')?.archive).toBeTruthy();
    await service.restore('restore', 'user'); expect(f.state.getBranch('restore')?.archive).toBeNull();
    expect(release).toHaveBeenCalledWith(false);
  });

  it('跨过下一次定时扫描也不会丢掉正在停止的任务，关闭等待其结束', async () => {
    const f = fixture(); f.add('slow', { ...partial(), incompleteSince: '2026-11-09T10:00:00Z' });
    let finish!: () => void;
    const originalStop = f.stop.getMockImplementation()!;
    f.stop.mockImplementation(async branch => { await new Promise<void>(resolve => { finish = resolve; }); await originalStop(branch); });
    vi.useFakeTimers();
    try {
      f.service.start(); await vi.advanceTimersByTimeAsync(60_000);
      expect(f.stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      let closed = false; const closing = f.service.close().then(() => { closed = true; });
      await Promise.resolve(); expect(closed).toBe(false); expect(f.stop).toHaveBeenCalledTimes(1);
      finish(); await closing; expect(closed).toBe(true);
    } finally { finish?.(); vi.useRealTimers(); await f.service.close(); }
  });
});

describe('磁盘压力下的归档预览容器', () => {
  function archived() {
    const f = fixture();
    const id = '1'.repeat(64), image = 'ghcr.io/example/app:' + 'b'.repeat(40);
    const now = Date.parse('2026-11-09T12:00:00Z');
    const old = new Date(now - 2 * DAY).toISOString();
    const branch = f.add('archived', {
      lastDeploymentRunId: 'run', currentVersionId: 'v1',
      archive: { archivedAt: old, retireAt: new Date(now + DAY).toISOString(), actor: 'janitor', reason: 'idle' },
      services: { api: { profileId: 'api', status: 'stopped', containerId: id, deployedImage: image, hostPort: 12000, containerName: 'owned-api' } },
    });
    f.state.addDeploymentVersion({ id: 'v1', projectId: 'default', branchId: branch.id, createdByRunId: 'run',
      createdAt: old, configHash: 'cfg', commitSha: 'b'.repeat(40), migrations: [], capabilities: [],
      profiles: [{ name: 'API', profileId: 'api', artifactKind: 'prebuilt-image', reusable: true, artifactImage: image, containerPort: 80 }] });
    const run = f.state.addDeploymentRun({ id: 'run', projectId: 'default', branchId: branch.id,
      trigger: 'manual', status: 'running', phase: 'complete', versionId: 'v1', seq: 1, firstEventSeq: 1,
      startedAt: old, updatedAt: old, finishedAt: old, events: [] });
    const docker = { id, name: '/owned-api', image, state: 'exited', running: false, finished: old, mounts: 0,
      restart: 'no', managed: 'true', type: 'app', instance: 'here', 'project.id': 'default', 'branch.id': branch.id, 'profile.id': 'api' };
    const saved: string[] = [];
    const exec = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('docker container inspect ')) return { exitCode: 0, stdout: JSON.stringify(docker), stderr: '' };
      expect(cmd).toBe('docker container rm ' + id);
      expect(saved).toEqual(['pending']);
      return { exitCode: 0, stdout: id + '\n', stderr: '' };
    });
    const usage = vi.fn((): number | null => 86);
    const flush = vi.fn(async () => { await f.state.flush(); saved.push(branch.previewReclaims![0].result); });
    const subject = new BranchLifecycleService({
      state: f.state, clock: () => now, observed: () => f.observed, active: key => f.active.has(key),
      stop: f.stop, remove: f.remove, audit: f.audit, flush, lock: () => ({ assertCurrent: vi.fn(), release: vi.fn() }),
      pressure: { shell: { exec } as unknown as import('../../src/types.js').IShellExecutor, instance: 'here', usage },
    });
    return { ...f, branch, subject, docker, saved, exec, usage, flush, id, run };
  }

  it('退役快照待恢复期间，压力回收不能删除同一分支的既有容器', async () => {
    const f = archived();
    Object.assign(f.branch, { retirementNeedsDeploy: true, retirementSnapshotDigest: 'a'.repeat(64) });
    await f.subject.sweep();
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.saved).toEqual([]);
  });

  function rotateProjectHistory(f: ReturnType<typeof archived>) {
    // Keep this peer outside automatic archiving so its flush cannot consume the race hook.
    const peer = f.add('peer', { lastAccessedAt: '2026-11-09T11:00:00Z' });
    const saves = vi.spyOn(f.state, 'save');
    for (let i = 0; i < MAX_DEPLOYMENT_RUNS_PER_PROJECT; i++) {
      f.state.addDeploymentRun({ ...f.run, id: 'peer-' + i, branchId: peer.id,
        status: 'running', phase: 'complete', versionId: undefined, startedAt: '2026-11-08T11:00:00Z',
        updatedAt: '2026-11-08T11:01:00Z', finishedAt: '2026-11-08T11:01:00Z' });
    }
    expect(f.state.getDeploymentRun(f.run.id)).toBeUndefined();
    expect(f.state.getDeploymentRuns({ projectId: 'default' })).toHaveLength(MAX_DEPLOYMENT_RUNS_PER_PROJECT);
    return saves;
  }

  it('其他分支挤出最后一次部署后，重启仍能双检并回收，轮换只保留必要字段', async () => {
    const f = archived();
    const saves = rotateProjectHistory(f);
    expect(saves.mock.calls.at(-1)?.[0]).toContainEqual({ kind: 'branches', id: f.branch.id });
    await f.state.flush();
    const state = new StateService(path.join(f.root, 'state.json')); state.load();
    const b = state.getBranch(f.branch.id)!;
    expect(state.getDeploymentRun(f.run.id)).toBeUndefined();
    expect(b.previewRunReceipt).toEqual({ id: f.run.id, branchId: b.id, projectId: b.projectId, versionId: 'v1',
      status: 'running', phase: 'complete', finishedAt: f.run.finishedAt });
    const service = new BranchLifecycleService({
      state, clock: () => Date.parse('2026-11-09T12:00:00Z'), observed: () => f.observed, active: () => false,
      stop: f.stop, remove: f.remove, lock: () => ({ assertCurrent: vi.fn(), release: vi.fn() }),
      flush: async () => { await state.flush(); f.saved.push(b.previewReclaims![0].result); },
      pressure: { shell: { exec: f.exec } as unknown as import('../../src/types.js').IShellExecutor, instance: 'here', usage: f.usage },
    });
    await service.sweep();
    expect(f.saved).toEqual(['pending', 'removed']);
    expect(f.exec).toHaveBeenCalledTimes(3);
  });

  it.each([{ status: 'failed' }, { status: 'cancelled' }, { phase: 'build' }, { finishedAt: undefined },
    { versionId: 'other' }])('被轮换的非成功部署或错误版本不能授权回收 %o', async patch => {
    const f = archived(); Object.assign(f.run, patch);
    rotateProjectHistory(f);
    await f.subject.sweep(); expect(f.exec).not.toHaveBeenCalled();
  });

  it('新部署即使复用旧 ID 也让旧凭据失效，显式退场后不从版本推断成功', async () => {
    const f = archived(); rotateProjectHistory(f);
    expect(f.branch.previewRunReceipt?.id).toBe(f.run.id);
    f.state.addDeploymentRun({ ...f.run, status: 'failed', startedAt: '2026-11-09T10:00:00Z' });
    expect(f.branch.previewRunReceipt).toBeUndefined();
    await f.subject.sweep(); expect(f.exec).not.toHaveBeenCalled();
    f.state.removeDeploymentRunsForBranch(f.branch.id);
    await f.subject.sweep(); expect(f.exec).not.toHaveBeenCalled();
  });

  it('预览退场时即使运行明细已轮换也要清掉凭据', async () => {
    const f = archived(); rotateProjectHistory(f);
    expect(f.branch.previewRunReceipt).toBeDefined();
    f.state.removeDeploymentRunsForBranch(f.branch.id);
    expect(f.branch.previewRunReceipt).toBeUndefined();
    await f.subject.sweep(); expect(f.exec).not.toHaveBeenCalled();
  });

  it('凭据在持久化意图时改变则保留容器', async () => {
    const f = archived(); rotateProjectHistory(f);
    const write = f.flush.getMockImplementation()!;
    f.flush.mockImplementationOnce(async () => {
      await write();
      f.branch.previewRunReceipt!.projectId = 'other';
    });
    await f.subject.sweep();
    expect(f.branch.previewRunReceipt?.projectId).toBe('other');
    expect(f.saved).toEqual(['pending', 'cancelled']);
    expect(f.exec).toHaveBeenCalledTimes(2);
  });

  it('同分支首个服务带挂载时让下一轮检查其他服务，每轮只尝试一个', async () => {
    const f = archived();
    const mounted = '2'.repeat(64);
    f.branch.services = { web: { ...f.branch.services.api, profileId: 'web', containerName: 'owned-web',
      containerId: mounted }, ...f.branch.services };
    const version = f.state.getDeploymentVersion('v1')!;
    version.profiles.push({ ...version.profiles[0], profileId: 'web', name: 'Web' });
    const impl = f.exec.getMockImplementation()!;
    f.exec.mockImplementation(async cmd => cmd.startsWith('docker container inspect ') && cmd.endsWith(mounted)
      ? { exitCode: 0, stderr: '', stdout: JSON.stringify({ ...f.docker, id: mounted, name: '/owned-web',
        'profile.id': 'web', mounts: 1 }) } : impl(cmd));
    await f.subject.sweep();
    expect(f.exec).toHaveBeenCalledTimes(1); expect(f.saved).toEqual([]);
    await f.subject.sweep();
    expect(f.saved).toEqual(['pending', 'removed']);
    expect(f.exec.mock.calls.filter(([cmd]) => cmd.startsWith('docker container rm '))).toEqual([['docker container rm ' + f.id, { timeout: 10_000 }]]);
  });
  it('同一版本被重新部署，使用最新成功运行绑定的版本', async () => {
    const f = archived();
    f.state.addDeploymentRun({ ...f.run, id: 'reused' });
    await f.subject.sweep();
    expect(f.saved).toEqual(['pending', 'removed']);
  });
  it.each([{ versionId: 'other' }, { status: 'failed' }, { phase: 'build' }, { finishedAt: undefined },
    { projectId: 'other' }, { branchId: 'other' }])('版本创建记录仍在但部署未确认时不清理 %o', async patch => {
    const f = archived(); Object.assign(f.run, patch);
    await f.subject.sweep(); expect(f.exec).not.toHaveBeenCalled();
  });
  it('落盘期间最新一次部署变化时中止，即便复用同一版本', async () => {
    const f = archived();
    const write = f.flush.getMockImplementation()!;
    f.flush.mockImplementationOnce(async () => {
      await write();
      f.state.addDeploymentRun({ ...f.run, id: 'reused' });
    });
    await f.subject.sweep();
    expect(f.saved).toEqual(['pending', 'cancelled']); expect(f.exec).toHaveBeenCalledTimes(2);
  });
  it('持久化意图后只按完整 ID 清除一次，恢复归档和重启后还能读到原记录和版本', async () => {
    const f = archived();
    await f.subject.sweep(); await f.subject.sweep();
    expect(f.saved).toEqual(['pending', 'removed']);
    expect(f.exec).toHaveBeenCalledTimes(3);
    expect(f.stop).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
    await f.subject.restore('archived', 'operator');
    const reload = new StateService(path.join(f.root, 'state.json')); reload.load();
    expect(reload.getBranch('archived')).toMatchObject({ archive: null, currentVersionId: 'v1',
      previewReclaims: [{ cause: 'disk', result: 'removed', profileId: 'api', containerId: f.id }] });
    expect(reload.getDeploymentVersion('v1')).toBeDefined();
    expect(fs.readFileSync(path.join(f.branch.worktreePath, 'data'), 'utf8')).toBe('keep me');
  });
  it.each([{ mounts: 1 }, { running: true }, { state: 'created' }, { type: 'infra' }, { instance: 'elsewhere' },
    { protected: 'true' }, { 'project.id': 'foreign' }, { 'branch.id': 'other' }, { finished: '2026-11-08T12:00:00Z' },
    { id: '2'.repeat(64) }, { restart: 'always' }, { image: 'other' }])('不移除未确认或受保护的对象 %o', async patch => {
    const f = archived(); Object.assign(f.docker, patch);
    await f.subject.sweep();
    expect(f.exec).toHaveBeenCalledTimes(1); expect(f.saved).toEqual([]);
  });
  it('无压力、未知压力、在途部署、停止证据冲突和版本不匹配均跳过', async () => {
    const f = archived();
    f.usage.mockReturnValueOnce(84).mockReturnValueOnce(null);
    await f.subject.sweep(); await f.subject.sweep();
    f.active.add(f.branch.id); await f.subject.sweep(); f.active.clear();
    f.observed.add('owned-api'); await f.subject.sweep(); f.observed.clear();
    f.branch.currentVersionId = 'other'; await f.subject.sweep();
    expect(f.exec).not.toHaveBeenCalled();
  });
  it('落盘失败时不执行，复核压力下降时取消', async () => {
    const f = archived();
    f.flush.mockRejectedValueOnce(Error('write failed')); await f.subject.sweep();
    expect(f.exec).toHaveBeenCalledTimes(1);
    const g = archived();
    g.usage.mockReturnValueOnce(90).mockReturnValueOnce(88).mockReturnValueOnce(84);
    await g.subject.sweep();
    expect(g.saved).toEqual(['pending', 'cancelled']); expect(g.exec).toHaveBeenCalledTimes(2);
  });
  it('回执不匹配，保留未确认记录并停止重试', async () => {
    const f = archived();
    const impl = f.exec.getMockImplementation()!;
    f.exec.mockImplementation(async cmd => cmd.startsWith('docker container rm')
      ? { stdout: '', stderr: '', exitCode: 1 } : impl(cmd));
    await f.subject.sweep(); await f.subject.sweep();
    expect(f.saved).toEqual(['pending', 'unconfirmed']); expect(f.exec).toHaveBeenCalledTimes(3);
  });
});
