import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentAdmissionFailures, DeploymentPhaseTimeout, startupWarnings, type QueuedPhase } from '../../src/services/deployment-admission.js';
import { DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS } from '../../src/services/deployment-phase-budget.js';
import { calculatePreviewMemoryCapacity, DeploymentPhaseBudget, restoreDeploymentMemoryReservations } from '../../src/services/deployment-phase-budget.js';

import { acquireBuildSlot, buildGateStatus, __resetBuildGateForTest, setMaxConcurrentBuildsProvider,
  setBuildGateHostLoadProvider, type BuildLoadPressure } from '../../src/services/build-gate.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { BranchEntry, ServiceState } from '../../src/types.js';

describe('部署阶段容量准入', () => {
  beforeEach(() => { __resetBuildGateForTest(); setBuildGateHostLoadProvider(() => ({ load1: 0, cores: 18 })); });
  afterEach(() => { __resetBuildGateForTest(); setBuildGateHostLoadProvider(null); });

  it('以实际内存的 85% 动态重算上限，并同时遵守显式 Docker 容量', () => {
    expect(calculatePreviewMemoryCapacity(100_000, 70_000)).toEqual({ scope: 'host', totalMB: 100_000, usedMB: 30_000, limitMB: 85_000 });
    expect(calculatePreviewMemoryCapacity(200_000, 170_000)?.limitMB).toBe(170_000);
    expect(calculatePreviewMemoryCapacity(100_000, 70_000, { totalMB: 40_000, usedMB: 30_000 }))
      .toEqual({ scope: 'docker', totalMB: 40_000, usedMB: 30_000, limitMB: 34_000 });
    expect(calculatePreviewMemoryCapacity(100_000, 10_000, { totalMB: 40_000, usedMB: 5_000 })?.scope).toBe('host');
    expect(calculatePreviewMemoryCapacity(100_000, undefined)).toBeNull();
  });

  it('只在真实启动进入内存队列时立即重查有完整容器 ID 的冷预约', async () => {
    const budget = new DeploymentPhaseBudget(() => 3200);
    for (let i = 1; i <= 4; i++) budget.reserveKnownMemory(`old-${i}`, 512, { projectId: 'existing' }, 64, true, String(i).repeat(64));
    const retry = vi.fn(() => budget.reconcileMemoryReservations(async (_key, _owner, id) =>
      id === '1'.repeat(64) || id === '2'.repeat(64), { recoveredOnly: true }));
    budget.setRecoveredMemoryPressureHandler(retry);
    const pending = budget.acquire('start', { branchId: 'new' }, { memoryMB: 768, reservationKey: 'new' });
    expect(budget.snapshot().start.queued).toEqual([expect.objectContaining({ reason: 'memory-headroom',
      memory: expect.objectContaining({ availableMB: 3200, reservedMB: 2048, requestedMB: 768, headroomMB: 1024, requiredMB: 3840 }) })]);
    const release = await pending;
    try {
      expect(retry).toHaveBeenCalledTimes(1);
      expect(budget.memorySnapshot().map(row => row.key).sort()).toEqual(['new', 'old-3', 'old-4']);
    } finally { release(); budget.releaseMemory('new'); }
  });

  it('宿主真的缺内存时保留无 CID 和本代在途预约，取消排队不触发盘点', async () => {
    const budget = new DeploymentPhaseBudget(() => 1000);
    const retry = vi.fn(); budget.setRecoveredMemoryPressureHandler(retry);
    budget.reserveKnownMemory('unknown', 512, {}, 64, true);
    budget.reserveKnownMemory('active', 512, {}, 64, false, '1'.repeat(64));
    const controller = new AbortController();
    const pending = budget.acquire('start', {}, { signal: controller.signal }).catch(() => undefined);
    await Promise.resolve(); expect(retry).not.toHaveBeenCalled();
    budget.reserveKnownMemory('recovered', 512, {}, 64, true, '2'.repeat(64));
    const aborted = budget.acquire('start', {}, { signal: controller.signal }).catch(() => undefined);
    controller.abort(); await Promise.all([pending, aborted]);
    expect(retry).not.toHaveBeenCalled(); expect(budget.memorySnapshot()).toHaveLength(3);
  });

  it('编译槽不足时首次启动不占半份资源，既有启动可以先推进', async () => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot({ holder: { projectId: 'existing' } });
    const budget = new DeploymentPhaseBudget(() => 10000), ac = new AbortController();
    const owner = { projectId: 'cold', operationId: 'op', operationGeneration: 1 };
    const pending = budget.acquireSourceStart(owner, 'candidate', { holder: owner }, { signal: ac.signal });
    try {
      expect(budget.snapshot().start.active).toHaveLength(0); expect(budget.memorySnapshot()).toEqual([]);
      expect(budget.snapshot().start.queued[0].reason).toBe('build-capacity');
      const existing = await budget.acquire('start', { projectId: 'existing' }, { reservationKey: 'existing' });
      existing(); budget.releaseMemory('existing');
      expect(buildGateStatus()).toMatchObject({ active: 1, queued: 1 });
      expect(buildGateStatus().waiters[0].projectId).toBe('cold');
      occupied.release(); budget.pump(); const admission = await pending;
      expect(budget.snapshot().start.active).toHaveLength(1); expect(buildGateStatus().active).toBe(1);
      admission.take('candidate', owner, 512, () => {})();
      expect(budget.memorySnapshot()).toHaveLength(1);
    } finally { ac.abort(); occupied.release(); (await pending.catch(() => undefined))?.dispose(); budget.releaseMemory('candidate'); }
    expect(buildGateStatus().active).toBe(0); expect(budget.snapshot().start.active).toHaveLength(0);
  });

  it.each(['abort', 'supersede'] as const)('联合等待%s后不残留编译、启动或物理预约', async mode => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot(), budget = new DeploymentPhaseBudget(() => 10000), ac = new AbortController();
    let current = true;
    const pending = budget.acquireSourceStart({ projectId: 'cold' }, 'candidate', {},
      { signal: ac.signal, check: () => { if (!current) throw new Error('superseded'); } });
    const rejected = expect(pending).rejects.toThrow(mode === 'abort' ? '取消' : 'superseded');
    if (mode === 'abort') ac.abort(); else { current = false; budget.pump(); }
    await rejected; occupied.release();
    expect(buildGateStatus()).toMatchObject({ active: 0, queued: 0 });
    expect(budget.snapshot().start).toMatchObject({ active: [], queued: [] }); expect(budget.memorySnapshot()).toEqual([]);
  });

  it.each([
    ['同项目首次启动缺编译槽时，已持编译槽的既有更新仍可启动并归还资源', 512, 10000],
    ['同项目首次启动内存不足时，已有编译槽且较小的更新仍能推进', 2048, 2200],
  ] as const)('%s', async (_scenario, memoryMB, availableMemory) => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot({ holder: { projectId: 'same' } });
    const budget = new DeploymentPhaseBudget(() => availableMemory), ac = new AbortController();
    const cold = budget.acquireSourceStart({ projectId: 'same', branchId: 'cold' }, 'cold', {}, { signal: ac.signal, memoryMB }).catch(() => undefined);
    let releaseExisting: (() => void) | undefined;
    const existing = budget.acquire('start', { projectId: 'same', branchId: 'update' }, { signal: ac.signal, reservationKey: 'update' })
      .then(release => { releaseExisting = release; }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(releaseExisting).toBeTypeOf('function'));
      expect(buildGateStatus().active).toBe(1);
      expect(budget.snapshot().start.queued.map(item => item.branchId)).toEqual(['cold']);
      expect(budget.memorySnapshot().map(item => item.key)).toEqual(['update']);
    } finally {
      ac.abort(); releaseExisting?.(); budget.releaseMemory('update'); occupied.release();
      (await cold)?.dispose(); await existing;
    }
    expect(budget.snapshot().start).toMatchObject({ active: [], queued: [] });
    expect(buildGateStatus().active).toBe(0);
  });

  it('联合准入只交付同一身份和资源，消费后保留物理责任且不释放后继预约', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000), owner = { projectId: 'p', operationGeneration: 1 };
    const admission = await budget.acquireSourceStart(owner, 'candidate', {}, { memoryMB: 600 });
    try {
      expect(() => admission.take('other', owner, 600, () => {})).toThrow('身份');
      expect(() => admission.take('candidate', { ...owner, operationGeneration: 2 }, 600, () => {})).toThrow('身份');
      expect(() => admission.take('candidate', owner, 512, () => {})).toThrow('资源');
      expect(admission.consumed).toBe(false);
      admission.take('candidate', owner, 600, () => {})();
      expect(admission.consumed).toBe(true); expect(() => admission.take('candidate', owner, 600, () => {})).toThrow('身份');
      budget.reserveKnownMemory('candidate', 700, { ...owner, operationGeneration: 2 });
      admission.dispose(); admission.dispose();
      expect(budget.memorySnapshot()).toEqual([{ key: 'candidate', memoryMB: 700, pids: 64, owner: { ...owner, operationGeneration: 2 } }]);
    } finally { admission.dispose(); budget.releaseMemory('candidate'); }
  });

  it('已有更新持续排队时，另一项目更早且合格的首次源码仍按项目轮转获准', async () => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot({ holder: { projectId: 'busy' } });
    const budget = new DeploymentPhaseBudget(() => 10000), ac = new AbortController(), order: string[] = [];
    const cold = budget.acquireSourceStart({ projectId: 'cold' }, 'cold', { holder: { projectId: 'cold' } }, { signal: ac.signal })
      .then(admission => { order.push('cold'); admission.dispose(); });
    const updates = Array.from({ length: 5 }, (_, index) => acquireBuildSlot({ holder: { projectId: 'busy' }, signal: ac.signal })
      .then(slot => { order.push(`update-${index}`); slot.release(); }));
    const settled = Promise.all([cold, ...updates]); settled.catch(() => {});
    try {
      occupied.release(); await settled;
      expect(order.indexOf('cold')).toBeLessThan(3);
      expect(order).toHaveLength(6);
    } finally { ac.abort(); occupied.release(); await settled.catch(() => {}); }
    expect(buildGateStatus()).toMatchObject({ active: 0, queued: 0 });
    expect(budget.memorySnapshot()).toEqual([]);
  });

  it('首次源码物理资源不合格时不挡已有编译等待者，也不持有半份容量', async () => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot({ holder: { projectId: 'busy' } });
    const budget = new DeploymentPhaseBudget(() => 2200), ac = new AbortController(); let ran = false;
    const cold = budget.acquireSourceStart({ projectId: 'cold' }, 'cold', { holder: { projectId: 'cold' } }, { signal: ac.signal, memoryMB: 2048 })
      .then(admission => { ran = true; admission.dispose(); }).catch(() => {});
    const updates = Array.from({ length: 5 }, () => acquireBuildSlot({ holder: { projectId: 'busy' }, signal: ac.signal }).then(slot => slot.release()));
    try {
      occupied.release(); await Promise.all(updates);
      expect(ran).toBe(false); expect(budget.snapshot().start.active).toEqual([]);
      expect(budget.memorySnapshot()).toEqual([]);
    } finally { ac.abort(); occupied.release(); await cold; await Promise.allSettled(updates); }
    expect(buildGateStatus()).toMatchObject({ active: 0, queued: 0 });
  });

  it.each(['abort', 'save-error'] as const)('联合排队通知%s仍结清原排队及两份未授予资源', async mode => {
    setMaxConcurrentBuildsProvider(() => 1);
    const occupied = await acquireBuildSlot(), budget = new DeploymentPhaseBudget(() => 10000), ac = new AbortController();
    const ended = vi.fn();
    try {
      await expect(budget.acquireSourceStart({ projectId: 'p' }, 'candidate', {
        signal: ac.signal, onQueued: () => { if (mode === 'abort') ac.abort(); else throw new Error('queue save refused'); }, onStart: ended,
      }, { signal: ac.signal })).rejects.toThrow(mode === 'abort' ? '取消' : 'queue save refused');
      expect(ended).not.toHaveBeenCalled();
      expect(budget.snapshot().start).toMatchObject({ active: [], queued: [] });
      expect(budget.memorySnapshot()).toEqual([]);
      expect(buildGateStatus()).toMatchObject({ active: 1, queued: 0 });
    } finally { ac.abort(); occupied.release(); }
  });

  it('尚未创建的准入收尾只释放捕获预约，同名后继和原有未知责任均保持', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000), owner = { projectId: 'p', operationGeneration: 1 };
    const admission = await budget.acquireSourceStart(owner, 'candidate', {});
    budget.reserveKnownMemory('candidate', 700, { ...owner, operationGeneration: 2 }); admission.dispose();
    expect(buildGateStatus().active).toBe(0); expect(budget.memorySnapshot()[0].owner.operationGeneration).toBe(2);
    await expect(budget.acquireSourceStart(owner, 'candidate', {})).rejects.toThrow('已有物理预约');
    expect(buildGateStatus().active).toBe(0); expect(budget.memorySnapshot()[0].memoryMB).toBe(700);
    budget.releaseMemory('candidate');
  });

  it('共同授予后但消费前取消，仍不得启动并归还两份未创建资源', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000), ac = new AbortController(), owner = { projectId: 'p' };
    const admission = await budget.acquireSourceStart(owner, 'candidate', {}, { signal: ac.signal }); ac.abort();
    expect(() => admission.take('candidate', owner, 512, () => {})).toThrow('取消');
    expect(admission.consumed).toBe(false); admission.dispose();
    expect(budget.snapshot().start.active).toHaveLength(0); expect(budget.memorySnapshot()).toEqual([]);
    expect(buildGateStatus().active).toBe(0);
  });

  it('宿主达到既有饱和线时只保留一份启动期预留，恢复容量后半秒内推进', async () => {
    let load1 = 18;
    setBuildGateHostLoadProvider(() => ({ load1, cores: 18 }));
    const budget = new DeploymentPhaseBudget(() => 10000);
    const first = await budget.acquire('start', { projectId: 'a' }, { reservationKey: 'a' });
    first();
    let admitted = false;
    const second = budget.acquire('start', { projectId: 'b' }, { reservationKey: 'b' }).then(release => {
      admitted = true; release();
    });
    await Promise.resolve(); expect(admitted).toBe(false);
    expect((budget.snapshot().start as { queued: Array<{ reason: string }> }).queued[0].reason).toBe('cpu-startup-capacity');
    load1 = 8; await second; expect(admitted).toBe(true);
    budget.releaseMemory('a'); budget.releaseMemory('b');
  });
  it('三个项目都有资格时，单项目积压不能使第三项目超过三个释放轮次才获准', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000, { pull: 1 });
    const first = await budget.acquire('pull', { projectId: 'a' });
    const order: string[] = [];
    const jobs = [...Array(8).fill('a'), ...Array(8).fill('b'), 'c'].map(projectId =>
      budget.run('pull', { projectId }, async () => { order.push(projectId); }));
    first(); await Promise.all(jobs);
    expect(order.indexOf('c')).toBeLessThan(3);
    expect(order.slice(0, 3).sort()).toEqual(['a', 'b', 'c']);
  });

  it('拉取满额不阻塞就绪和清理；失败及重复归还不会泄漏名额', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000, { pull: 1, start: 1, ready: 1, cleanup: 1 });
    const pull = await budget.acquire('pull', { projectId: 'a' });
    await expect(budget.run('ready', { projectId: 'b' }, async () => true)).resolves.toBe(true);
    await expect(budget.run('cleanup', { projectId: 'b' }, async () => { throw new Error('remove failed'); })).rejects.toThrow('remove failed');
    await expect(budget.run('cleanup', { projectId: 'c' }, async () => true)).resolves.toBe(true);
    pull(); pull();
    expect((budget.snapshot().pull as { active: unknown[] }).active).toHaveLength(0);
  });

  it('同一项目积压时不同项目轮流推进，不改变各项目内部先进先出', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000, { pull: 1, start: 1, ready: 1, cleanup: 1 });
    const first = await budget.acquire('pull', { projectId: 'a' });
    const order: string[] = [];
    const jobs = ['a', 'a', 'b', 'c'].map((projectId, index) => budget.run('pull', { projectId }, async () => { order.push(`${projectId}${index}`); }));
    first(); await Promise.all(jobs);
    expect(order).toEqual(['b2', 'c3', 'a0', 'a1']);
  });

  it('内存不足保持等待；新增预留一起计入，资源恢复后推进，取消仍立即退队', async () => {
    let memory = 1600;
    const budget = new DeploymentPhaseBudget(() => memory);
    const first = await budget.acquire('start', { projectId: 'a' }, { memoryMB: 512 });
    const ac = new AbortController();
    const cancelled = budget.acquire('start', { projectId: 'b' }, { memoryMB: 512, signal: ac.signal });
    const rejection = expect(cancelled).rejects.toThrow('取消');
    expect(budget.snapshot().start.queued[0]).toMatchObject({ reason: 'memory-headroom',
      memory: { availableMB: 1600, reservedMB: 512, requestedMB: 512, headroomMB: 1024, requiredMB: 2048, deficitMB: 448 } });
    memory = Number.NaN;
    expect(budget.snapshot().start.queued[0]).toMatchObject({ reason: 'memory-headroom',
      memory: { availableMB: null, requiredMB: 2048, deficitMB: null } });
    ac.abort(); await rejection;
    memory = 1200;
    const waiting = budget.acquire('start', { projectId: 'c' }, { memoryMB: 512 });
    first(); budget.pump();
    expect((budget.snapshot().start as { active: unknown[] }).active).toHaveLength(0);
    memory = 2000; budget.pump();
    const release = await waiting; release();
  });

  it('等待期间资格失效时不启动，也不占后继槽位', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000, { pull: 1, start: 1, ready: 1, cleanup: 1 });
    const active = await budget.acquire('pull', {});
    let valid = true, ran = false;
    const obsolete = budget.run('pull', { projectId: 'a' }, async () => { ran = true; },
      { check: () => { if (!valid) throw new Error('superseded'); } });
    const rejected = expect(obsolete).rejects.toThrow('superseded');
    valid = false; active(); await rejected;
    expect(ran).toBe(false);
    await expect(budget.run('pull', { projectId: 'b' }, async () => true)).resolves.toBe(true);
  });

  it('Docker创建返回后启动槽归还，未就绪内存预留仍保留到就绪或真实回收', async () => {
    const budget = new DeploymentPhaseBudget(() => 2000);
    const release = await budget.acquire('start', { projectId: 'a' }, { memoryMB: 600, reservationKey: 'warming' });
    release();
    expect((budget.snapshot().start as { active: unknown[] }).active).toHaveLength(0);
    expect(budget.memorySnapshot()).toHaveLength(1);
    const next = budget.acquire('start', { projectId: 'b' }, { memoryMB: 600, reservationKey: 'next' });
    expect((budget.snapshot().start as { queued: unknown[] }).queued).toHaveLength(1);
    budget.releaseMemory('warming');
    const released = await next; released(); budget.releaseMemory('next');
    expect(budget.memorySnapshot()).toEqual([]);
  });

  it('PID余量不足时保持等待，启动回执不能提前归还线程预留', async () => {
    let pids = 96;
    const budget = new DeploymentPhaseBudget(() => 10000, {}, 1024, () => pids);
    const first = await budget.acquire('start', { projectId: 'a' }, { reservationKey: 'warming' });
    first();
    const next = budget.acquire('start', { projectId: 'b' }, { reservationKey: 'next' });
    expect((budget.snapshot().start as { queued: Array<{ reason: string }> }).queued[0].reason).toBe('pid-headroom');
    expect(budget.memorySnapshot()[0].pids).toBe(64);
    pids = 192; budget.pump(); const release = await next; release();
    budget.releaseMemory('warming'); budget.releaseMemory('next');
  });
});


describe('重启后的部署内存预留', () => {
  const id = 'a'.repeat(64);
  it('仅为确有未决创建预约的分支解析配置，多条预约共享一次解析', async () => {
    const {branch,budget}=fixture('running');
    const empty={...branch,id:'idle',services:{}};
    const busy={...branch,services:{...branch.services,
      api:{...branch.services.web,containerName:'api',profileId:'api'}}};
    let count=0;
    const result=await restoreDeploymentMemoryReservations([empty,busy],owner=>{
      expect(owner.id).toBe(branch.id);
      count++;
      return [];
    },{budget});
    expect(count).toBe(1);
    expect(result.retained).toBe(2);
    expect(budget.memorySnapshot()).toHaveLength(2);
  });
  function fixture(status: string, receipt: Record<string, unknown> = {}) {
    const branch = { id: 'branch', projectId: 'project', services: { web: {
      profileId: 'web', containerName: 'old-web', containerId: id, creationIssued: true,
      hostPort: 10001, status: 'error',
    } } } as unknown as BranchEntry;
    const shell = new MockShellExecutor();
    shell.addResponsePattern(/docker inspect/, () => ({ stdout: JSON.stringify({ id, status, running: status === 'running', restarting: status === 'restarting', project: 'project', branch: 'branch', profile: 'web', ...receipt }), stderr: '', exitCode: 0 }));
    const budget = new DeploymentPhaseBudget(() => 2000);
    return { branch, shell, budget };
  }

  function delayedInspection() {
    const f = fixture('exited');
    let reply!: (result: { stdout: string; stderr: string; exitCode: number }) => void;
    const pending = new Promise<Parameters<typeof reply>[0]>(resolve => { reply = resolve; });
    const exec = vi.spyOn(f.shell, 'exec').mockImplementation(() => pending);
    const stopped = { id, status: 'exited', running: false, restarting: false, project: 'project', branch: 'branch', profile: 'web' };
    const finish = (changes = {}) => reply({ stdout: JSON.stringify({ ...stopped, ...changes }), stderr: '', exitCode: 0 });
    const local = [f.branch];
    const start = (restoreStatic = async () => {}) => restoreDeploymentMemoryReservations([f.branch], () => [], {
      ...f, restoreStatic, currentLocalBranches: () => local,
    });
    return { ...f, exec, finish, reply, start, local };
  }

  it('慢盘点不阻塞主控，先恢复内存与 PID 责任，实证停止后才唤醒其他启动', async () => {
    const f = delayedInspection();
    const pending = f.start();
    let initial: Awaited<typeof pending> | undefined;
    try {
      pending.then(value => { initial = value; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(initial).toMatchObject({ confirmedFinished: 0, retained: 1 });
      expect(f.budget.memorySnapshot()).toMatchObject([{ key: 'old-web', memoryMB: 512, pids: 64 }]);
      expect(f.budget.hasStartupMemoryHeadroom(600)).toBe(false);
      const request = f.budget.acquire('start', { projectId: 'other' }, { memoryMB: 600, reservationKey: 'other' });
      expect(f.budget.snapshot().start.queued).toHaveLength(1);
      f.finish();
      expect(await initial!.inspection).toBe(1);
      const release = await request;
      release(); f.budget.releaseMemory('other');
      expect(f.budget.memorySnapshot()).toEqual([]);
      expect(f.exec).toHaveBeenCalledOnce();
    } finally { f.finish(); await pending; }
  });

  it.each(['预约替换', '容器替换', '服务替换', '已在运行', '迁出本机', '分支替换', '同名多项', '标识不符', '重启中', '超时', '不确定'])(
    '后台收到旧回执时保留责任 · %s', async reason => {
      const f = delayedInspection();
      const service = f.branch.services.web;
      if (reason === '同名多项') f.branch.services.api = { ...service, profileId: 'api', containerId: 'b'.repeat(64) };
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      try {
        const result = await f.start();
        if (reason === '预约替换') f.budget.reserveKnownMemory('old-web', 768, f.budget.memorySnapshot()[0].owner, 64, true, id);
        if (reason === '容器替换') service.containerId = 'c'.repeat(64);
        if (reason === '服务替换') f.branch.services.web = { ...service };
        if (reason === '已在运行') service.status = 'running';
        if (reason === '迁出本机') f.local.length = 0;
        if (reason === '分支替换') f.local[0] = { ...f.branch };
        if (reason === '超时') clock.mockReturnValue(15_000);
        if (reason === '不确定') f.reply({ stdout: '', stderr: 'daemon unavailable', exitCode: 1 });
        else f.finish(reason === '标识不符' ? { profile: 'api' } : reason === '重启中' ? { restarting: true } : {});
        expect(await result.inspection).toBe(0);
        expect(f.budget.memorySnapshot()).toMatchObject([{ key: 'old-web', memoryMB: reason === '预约替换' ? 768 : 512 }]);
      } finally { clock.mockRestore(); f.finish(); }
    });

  it('仅精确缺失的回执可在后台结清，静态恢复失败后迟到的结果不能记账', async () => {
    const f = delayedInspection();
    const result = await f.start();
    f.reply({ stdout: '', stderr: 'Error: No such container: ' + id, exitCode: 1 });
    expect(await result.inspection).toBe(1);
    expect(f.budget.memorySnapshot()).toEqual([]);
    const failed = delayedInspection();
    await expect(failed.start(async () => { throw new Error('restore failed'); })).rejects.toThrow('restore failed');
    failed.finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(failed.budget.memorySnapshot()).toEqual([]);
  });

  it('静态恢复前已到达的停止回执不额外占用启动额度', async () => {
    const f = delayedInspection();
    const result = await f.start(async () => {
      f.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(result).toEqual({ confirmedFinished: 1, retained: 0 });
    expect(f.budget.memorySnapshot()).toEqual([]);
  });

  it('静态恢复未结束时允许只读盘点先行，恢复结束后才解析并记账', async () => {
    const f = fixture('running');
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    const restoreStatic = vi.fn(() => wait);
    const profiles = vi.fn(() => []);
    const pending = restoreDeploymentMemoryReservations([f.branch], profiles, { ...f, restoreStatic });
    try {
      await vi.waitFor(() => expect(f.shell.commands.length).toBe(1));
      expect(restoreStatic).toHaveBeenCalledOnce();
      expect(profiles).not.toHaveBeenCalled();
      expect(f.budget.memorySnapshot()).toEqual([]);
    } finally { done(); await pending; }
    expect(profiles).toHaveBeenCalledOnce();
    expect(f.budget.memorySnapshot()).toHaveLength(1);
    expect(f.shell.commands).toHaveLength(1);
  });

  it('静态运行态恢复失败时禁止应用已读取的预留结果', async () => {
    const f = fixture('running');
    const restoreStatic = async () => { throw new Error('restore failed'); };
    await expect(restoreDeploymentMemoryReservations([f.branch], () => [], { ...f, restoreStatic }))
      .rejects.toThrow('restore failed');
    expect(f.budget.memorySnapshot()).toHaveLength(0);
  });

  it('恢复改变容器身份后，旧容器已停止的证据不适用于新容器', async () => {
    const f = fixture('exited');
    const restoreStatic = async () => { f.branch.services.web.containerId = 'b'.repeat(64); };
    const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { ...f, restoreStatic });
    expect(f.shell.commands).toHaveLength(1);
    expect(f.shell.commands[0]).toContain(id);
    expect(result).toEqual({ confirmedFinished: 0, retained: 1 });
    expect(f.budget.memorySnapshot()).toHaveLength(1);
  });

  it('只按最终状态确定预留，盘点开始后新增的未决服务保守记账', async () => {
    const f = fixture('exited');
    f.branch.services.web.status = 'running';
    const restoreStatic = async () => { f.branch.services.web.status = 'error'; };
    const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { ...f, restoreStatic });
    expect(result.retained).toBe(1);
    expect(f.budget.memorySnapshot()).toHaveLength(1);
  });

  it('静态恢复期间已经明确恢复的服务不再重复预留', async () => {
    const f = fixture('running');
    const restoreStatic = async () => { f.branch.services.web.status = 'running'; };
    const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { ...f, restoreStatic });
    expect(result.retained).toBe(0);
    expect(f.budget.memorySnapshot()).toHaveLength(0);
  });

  it('静态恢复长时间阻塞后不得依靠过期证据放行', async () => {
    const f = fixture('exited');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const restoreStatic = async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        now = 16000;
      };
      const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { ...f, restoreStatic });
      expect(result.retained).toBe(1);
      expect(f.budget.memorySnapshot()).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each(['exited', 'dead'])('已核实停止的旧容器 %s 不恢复预留，新的项目能够启动', async status => {
    const f = fixture(status);
    await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.budget.memorySnapshot()).toEqual([]);
    const release = await f.budget.acquire('start', { projectId: 'new-project' }, { memoryMB: 600, reservationKey: 'new-web' });
    release(); f.budget.releaseMemory('new-web');
    expect(f.shell.commands).toHaveLength(1);
    expect(f.shell.commands[0]).toMatch(/^docker inspect /);
    expect(f.branch.services.web.status).toBe('error');
  });

  it.each(['running', 'created', 'restarting'])('未完成的 %s 容器仍保留启动余量', async status => {
    const f = fixture(status);
    await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.budget.memorySnapshot()).toHaveLength(1);
  });

  it.each([{ id: 'b'.repeat(64) }, { project: 'other' }, { branch: 'other' }, { profile: 'other' }, { running: true }, { restarting: true }])('停止证据身份或状态不一致时保持预留 %j', async receipt => {
    const f = fixture('exited', receipt);
    await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.budget.memorySnapshot()).toHaveLength(1);
  });

  it('一次恢复可分批核完数百个历史容器，保留状态不明和仍在运行的预约', async () => {
    const f = fixture('exited');
    f.branch.services = {};
    const kindById = new Map<string, number>();
    for (let i = 0; i < 562; i++) {
      const profile = `web-${i}`;
      const containerId = (i + 1).toString(16).padStart(64, '0');
      kindById.set(containerId, i);
      f.branch.services[profile] = { profileId: profile, containerName: profile, containerId, creationIssued: true,
        hostPort: 10000 + i, status: 'error' } as BranchEntry['services'][string];
    }
    f.shell.addResponsePatternFirst(/docker inspect/, match => {
      const ids = match.input!.match(/\b[a-f0-9]{64}\b/g)!;
      expect(ids.length).toBeLessThanOrEqual(64);
      const stdout: string[] = [], stderr: string[] = [];
      for (const id of ids) {
        const i = kindById.get(id)!;
        if (i % 3 === 0) stderr.push(`Error response from daemon: No such container: ${id}`);
        else stdout.push(JSON.stringify({ id, status: i < 560 ? 'exited' : 'running', running: i >= 560,
          restarting: false, project: i === 1 ? 'foreign' : 'project', branch: 'branch', profile: `web-${i}` }));
      }
      return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode: stderr.length ? 1 : 0 };
    });
    const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.shell.commands).toHaveLength(9);
    expect(result).toEqual({ confirmedFinished: 560, retained: 2 });
    expect(f.budget.memorySnapshot().map(item => item.key)).toEqual(['web-1', 'web-560']);
  });

  it.each([false, true])('启动盘点最多并发两批，等在途回执且故障后不再派发（失败 %s）', async fail => {
    const { branch, budget } = fixture('exited');
    const web = branch.services.web;
    branch.services = {};
    for (let i = 1; i <= 130; i++) {
      const name = 'web-' + i;
      branch.services[name] = { ...web, profileId: name, containerName: name, containerId: i.toString(16).padStart(64, '0') };
    }
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const seen: string[][] = [];
    let settled = false;
    const recovery = restoreDeploymentMemoryReservations([branch], () => [], { budget, shell: {
      async exec(command, options) {
        expect(options?.executionLane).toBe('observation');
        const ids = command.match(/\b[a-f0-9]{64}\b/g)!;
        seen.push(ids);
        if (seen.length === 1) await held;
        else if (fail) throw new Error('docker unavailable');
        return { exitCode: 1, stdout: '', stderr: ids.map(key => 'Error: No such object: ' + key).join('\n') };
      },
    } }).then(result => { settled = true; return result; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(seen.map(batch => batch.length)).toEqual([64, 64]);
    expect(settled).toBe(false);
    release();
    expect(await recovery).toEqual(fail ? { confirmedFinished: 64, retained: 66 } : { confirmedFinished: 130, retained: 0 });
    expect(seen.map(batch => batch.length)).toEqual(fail ? [64, 64] : [64, 64, 2]);
    expect(new Set(seen.flat()).size).toBe(fail ? 128 : 130);
    expect(budget.memorySnapshot().map(row => row.key)).toEqual(fail
      ? Array.from({ length: 66 }, (_, i) => 'web-' + (65 + i)) : []);
  });

  it.each(['daemon error', 'conflicting receipt', 'prefixed error'])('缺席证据不明确时保留预约 (%s)', async kind => {
    const f = fixture('exited');
    const absent = `Error: No such object: ${id}`;
    f.shell.addResponsePatternFirst(/docker inspect/, () => ({
      stdout: kind === 'conflicting receipt' ? JSON.stringify({ id, status: 'running', running: true }) : '',
      stderr: kind === 'daemon error' ? `${absent}\ndaemon unavailable` : kind === 'prefixed error' ? `Warning: ${absent}` : absent,
      exitCode: 1,
    }));
    await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.budget.memorySnapshot()).toHaveLength(1);
  });

  it('超过启动读取的总时限时保留预约', async () => {
    const f = fixture('exited');
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(15_001);
    try {
      const result = await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
      expect(result).toEqual({ confirmedFinished: 0, retained: 1 });
    } finally { clock.mockRestore(); }
  });

  it('无法读取 Docker 时保持未知运行的预留，不执行清理', async () => {
    const f = fixture('exited');
    f.shell.addResponsePatternFirst(/docker inspect/, () => ({ stdout: '', stderr: 'daemon unavailable', exitCode: 1 }));
    await restoreDeploymentMemoryReservations([f.branch], () => [], { shell: f.shell, budget: f.budget });
    expect(f.budget.memorySnapshot()).toHaveLength(1);
    expect(f.shell.commands.every(command => command.startsWith('docker inspect '))).toBe(true);
  });
});

const owner = { projectId: 'p1', branchId: 'b1', profileId: 'api', operationId: 'op-old', operationGeneration: 1 };
const idlePressure = (): BuildLoadPressure => ({ load1: 0, cores: 18, ratio: 0, factor: 1.2, saturated: false });

describe('部署依赖准入失败传播', () => {
  const web = { id: 'web', dependsOn: ['api'] };
  const create = (): ServiceState => ({ profileId: 'web', containerName: 'old', hostPort: 8080, status: 'running',
    pendingRuntime: { containerName: 'next', hostPort: 9090 } });
  const timeout = new DeploymentPhaseTimeout('start', { enqueuedAt: 0, profileId: 'api', reason: 'pid-headroom' }, 1200001);

  it('只响应同一轮的结构化错误，忽略已满足的基础设施依赖，下一轮仍可重试', () => {
    const plan = new DeploymentAdmissionFailures(), service = create();
    plan.record('api', new Error(timeout.message));
    expect(plan.blockDependent(web, service, new Set())).toBeUndefined();
    plan.record('api', timeout);
    expect(plan.blockDependent(web, service, new Set(['api']))).toBeUndefined();
    expect(new DeploymentAdmissionFailures().blockDependent(web, service, new Set())).toBeUndefined();
    expect(service.status).toBe('running');
  });

  it.each(['new', 'old', 'changed', 'issued', 'identified'])('所有任务收敛后只归还本轮尚未创建的预约 %s', scenario => {
    const plan = new DeploymentAdmissionFailures(), service = create(), reserved = service.pendingRuntime!;
    plan.record('api', timeout);
    expect(plan.blockDependent(web, service, new Set())?.detail).toEqual({
      profileId: 'web', dependency: 'api', blockedBy: 'api', code: 'cds.start.pid_timeout',
    });
    expect(plan.get('web')).toBe(timeout);
    expect(service.pendingRuntime).toBe(reserved);
    if (scenario === 'changed') service.pendingRuntime = { ...reserved };
    if (scenario === 'issued') reserved.creationIssued = true;
    if (scenario === 'identified') reserved.containerId = 'existing';
    const current = service.pendingRuntime;
    plan.releaseSkipped(new Set(scenario === 'old' ? [] : [reserved]));
    expect(service.pendingRuntime).toBe(scenario === 'new' ? undefined : current);
    expect(service.containerName).toBe('old');
  });
});

describe('阶段队列超时证据', () => {
  it.each([
    [320.24, 256, 'memory_timeout', '可用 320 MB，需要 1536 MB'],
    [NaN, 256, 'memory_unknown', '采样不可用'],
    [5000, 1, 'pid_timeout', '进程数预算'],
    [5000, 256, 'build_timeout', '联合额度'],
  ] as const)('按超时时的实际阻塞区分 %d MB、%d PID、%s', async (mb, pids, code, text) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const budget = new DeploymentPhaseBudget(() => mb, {}, 1024, () => pids, idlePressure);
      const attempt = budget.acquire('start', owner, { reservationKey: 'fresh', tryAcquireBuild: () => false }).catch(e => e);
      clock.mockReturnValue(100 + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS);
      budget.pump();
      expect(budget.startQueueSnapshot()).toHaveLength(1);
      clock.mockReturnValue(101 + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS);
      budget.pump();
      const error = await attempt;
      expect(error).toBeInstanceOf(DeploymentPhaseTimeout);
      expect(error.failure).toMatchObject({ phase: 'start-admission', owner: 'cds', serviceId: 'api',
        code: 'cds.start.' + code, summary: expect.stringContaining(text), retryable: true });
      expect(budget.memorySnapshot()).toEqual([]);
      expect(budget.startQueueSnapshot()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('保留取消优先级。就绪队列满不能写成内存故障', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10);
    try {
      const budget = new DeploymentPhaseBudget(() => 0, { ready: 0 });
      let stale = false;
      const cancelled = budget.acquire('start', owner, { check: () => { if (stale) throw new Error('cancel'); } });
      const ready = budget.acquire('ready', owner);
      stale = true;
      clock.mockReturnValue(11 + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS);
      budget.pump();
      await expect(cancelled).rejects.toThrow('cancel');
      await expect(ready).rejects.toMatchObject({ failure: { code: 'cds.ready.queue_timeout', phase: 'ready-admission' } });
    } finally { clock.mockRestore(); }
  });
});

describe('启动期CPU占位与物理责任分离', () => {
  it.each(['qualification', 'physical'] as const)('三份启动在%s结算前阻止第四份，资格和物理责任分别保留', async mode => {
    const budget = new DeploymentPhaseBudget(() => 10000, {}, 1024, () => 256, idlePressure);
    const valid = [true, true, true];
    for (let index = 0; index < 3; index++) {
      const release = await budget.acquire('start', { ...owner, projectId: mode === 'physical' ? String(index) : owner.projectId, operationId: `op-${index}` }, {
        reservationKey: `warm-${index}`, check: mode === 'qualification' ? () => { if (!valid[index]) throw new Error('资格失效'); } : undefined });
      release();
    }
    const before = budget.memorySnapshot();
    expect(before.every(item => Object.keys(item).sort().join(',') === 'key,memoryMB,owner,pids')).toBe(true);
    expect(budget.snapshot().start.active).toEqual([]);
    let admitted = false;
    const abort = new AbortController();
    const next = budget.acquire('start', { ...owner, operationId: 'next' }, { reservationKey: 'next', signal: abort.signal })
      .then(release => { admitted = true; return release; }, () => undefined);
    try {
      await Promise.resolve(); expect(admitted).toBe(false);
      expect(budget.snapshot().start.queued[0].reason).toBe('cpu-startup-capacity');
      if (mode === 'qualification') valid[0] = false; else budget.releaseMemory('warm-0');
      budget.pump(); await Promise.resolve();
      expect(admitted).toBe(true);
      expect(budget.memorySnapshot().filter(item => item.key.startsWith('warm-'))).toEqual(mode === 'qualification' ? before : before.slice(1));
    } finally { abort.abort(); (await next)?.(); for (const item of budget.memorySnapshot()) budget.releaseMemory(item.key); }
  });

  it.each(['memory-headroom', 'pid-headroom'] as const)('失效启动资格仍保留%s的原始物理保护', async reason => {
    let memory = reason === 'memory-headroom' ? 2000 : 10000;
    let pids = reason === 'pid-headroom' ? 96 : 256;
    let current = true;
    const budget = new DeploymentPhaseBudget(() => memory, {}, 1024, () => pids, idlePressure);
    const release = await budget.acquire('start', owner, { reservationKey: 'obsolete',
      check: () => { if (!current) throw new Error('资格失效'); } });
    release(); current = false;
    const before = budget.memorySnapshot();
    const abort = new AbortController(); let admitted = false;
    const next = budget.acquire('start', { ...owner, operationId: 'next' }, { reservationKey: 'next', signal: abort.signal })
      .then(released => { admitted = true; return released; }, () => undefined);
    try {
      await Promise.resolve(); expect(admitted).toBe(false);
      expect(budget.snapshot().start.queued[0].reason).toBe(reason);
      expect(budget.memorySnapshot()).toEqual(before);
      memory = 10000; pids = 256; budget.pump(); await Promise.resolve();
      expect(admitted).toBe(true);
      expect(budget.memorySnapshot().find(item => item.key === 'obsolete')).toEqual(before[0]);
    } finally { abort.abort(); (await next)?.(); for (const item of budget.memorySnapshot()) budget.releaseMemory(item.key); }
  });
  it('实际阶段任务await结束后资格已失效时不能发布迟到结果', async () => {
    const budget = new DeploymentPhaseBudget(() => 10000, {}, 1024, () => Infinity, idlePressure);
    let entered!: () => void, finish!: () => void, current = true;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const response = new Promise<void>(resolve => { finish = resolve; });
    const task = budget.run('ready', owner, async () => { entered(); await response; return true; },
      { check: () => { if (!current) throw new Error('superseded'); } });
    const rejected = expect(task).rejects.toThrow('superseded');
    await started; current = false; finish(); await rejected;
    expect(budget.snapshot().ready.active).toEqual([]);
  });
});

describe('启动等待诊断', () => {
  const blocked = (availableMB: number | null, reservedMB: number): QueuedPhase => ({
    enqueuedAt: 1, reason: 'memory-headroom',
    memory: { availableMB, requestedMB: 512, reservedMB, headroomMB: 1024, requiredMB: 1536 + reservedMB,
      deficitMB: availableMB == null ? null : 1536 + reservedMB - availableMB },
  });
  it('同一服务的申请、余量、其他预留和余额才能相减，CPU 及缺采样分列', () => {
    const warnings = startupWarnings([blocked(1089, 0), blocked(1948.5, 512), blocked(null, 0),
      { enqueuedAt: 1, reason: 'cpu-startup-capacity' }, { enqueuedAt: 1, reason: 'phase-capacity' }]);
    expect(warnings.map(w => w.code)).toEqual(['startup-memory', 'startup-sample', 'startup-cpu']);
    expect(warnings[0].message).toContain('2 个服务');
    expect(warnings[0].message).toContain('还差 100 MB');
    expect(warnings[0].message).toContain('其他预留 512 MB');
    expect(warnings[1].message).toContain('1 个服务');
    expect(warnings[2].message).not.toContain('内存');
    expect(startupWarnings([blocked(null, 0)]).map(w => w.code)).toEqual(['startup-sample']);
  });
  it('历史降温决定不能代替当前采样，也不向新队列报告过期结论', () => {
    const report = { observedAt: 1, trigger: 'startup', outcome: 'no-candidate', idleSeconds: 86400,
      availableMB: 0, scope: 'host', candidates: { eligible: 0, busy: 1, unknown: 1, protected: 1, unobserved: 0, recent: 3 } } as const;
    expect(startupWarnings([], report, 3)).toEqual([]);
    expect(startupWarnings([{ ...blocked(1089, 0), enqueuedAt: 2 }], report, 3)[0].message).not.toContain('没有符合条件');
    for (const at of [0, 120_001]) expect(startupWarnings([blocked(1089, 0)], report, at)[0].message).not.toContain('没有符合条件');
  });
});
