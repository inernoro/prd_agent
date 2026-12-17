import { describe, expect, it, vi } from 'vitest';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { applyDockerStop } from '../../src/services/docker-lifecycle-state.js';
import { beginRuntimeScan, canRetryPreview, healPreviewService, inspectOwnedRuntime, observeRuntime, previewRuntime,
  type HealingPorts, type ObservedContainer } from '../../src/services/preview-healing.js';
import type { BranchEntry, DeploymentRun, ServiceState } from '../../src/types.js';

function setup() {
  const id = 'a'.repeat(64);
  const svc: ServiceState = { containerId: id, profileId: 'web', containerName: 'demo', hostPort: 9000, status: 'running' };
  const branch = { id: 'b', projectId: 'p', status: 'running', services: { web: svc } } as BranchEntry;
  let now = Date.now();
  const record: ObservedContainer = { containerId: id, containerName: 'demo', running: false, exitCode: 1, oomKilled: false,
    finishedAt: new Date(now - 200).toISOString() };
  const ops = new BranchOperationCoordinator();
  const start = vi.fn(async (_: string, check: () => void) => { check(); record.running = true; return true; });
  const persist = vi.fn(async () => {});
  const io: HealingPorts = {
    eligible: () => true, now: () => now, inspect: async () => ({ ...record }), persist,
    acquire: () => {
      const result = ops.begin({ projectId: 'p', branchId: 'b', kind: 'auto-restart', profileId: 'web', trigger: 'system' });
      return result.status === 'started' ? result.lease! : null;
    },
    release: (lease, status) => { ops.completeAll(lease, status); },
    start, ready: async () => true,
  };
  const tick = () => healPreviewService(branch, svc, { ...record }, io);
  return { id, branch, svc, record, io, start, ops, tick, persist, advance: (ms: number) => { now += ms; } };
}

describe('恢复只操作原预览，不创建部署', () => {
  it('恢复期间发起的旧盘点迟到，不覆盖新就绪结果，后续新故障仍生效', async () => {
    const t = setup();
    const down = { ...t.record };
    let stale!: ReturnType<typeof beginRuntimeScan>;
    t.io.ready = async () => { stale = beginRuntimeScan(); return true; };
    await t.tick();
    stale(t.svc, true, down);
    stale(t.svc, true);
    stale(t.svc, false);
    expect(previewRuntime(t.branch, false)).toBeUndefined();
    beginRuntimeScan()(t.svc, true, down);
    expect(previewRuntime(t.branch, false)).toBe('down');
    expect(t.start).toHaveBeenCalledTimes(1);
  });

  it('两路并发只有一方获得租约，持久化先于启动，探测通过才发布', async () => {
    const t = setup();
    t.io.ready = async () => {
      expect(t.svc.status).toBe('restarting');
      expect(previewRuntime(t.branch, false)).toBe('recovering');
      return true;
    };
    await Promise.all([t.tick(), t.tick(), t.tick()]);
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.persist.mock.invocationCallOrder[0]).toBeLessThan(t.start.mock.invocationCallOrder[0]);
    expect(t.svc.status).toBe('running');
    expect(t.ops.getActiveOperations('b')).toHaveLength(0);
    await t.tick();
    expect(t.start).toHaveBeenCalledTimes(1);
  });

  it('并发人工停止优先，已排队命令也必须在执行前重检', async () => {
    const t = setup();
    let sideEffects = 0;
    t.io.start = async (_, check) => {
      t.ops.begin({ projectId: 'p', branchId: 'b', kind: 'stop', trigger: 'manual' });
      t.branch.lastStopSource = 'user';
      t.branch.status = 'idle';
      t.svc.status = 'stopped';
      check(); sideEffects++; return true;
    };
    await t.tick(); await t.tick();
    expect(sideEffects).toBe(0);
    expect(previewRuntime(t.branch, false)).toBe('stopped');
    expect(t.svc.status).toBe('stopped');
  });

  it('落盘期间切换运行身份不会启动旧容器，迟到退出事件无效', async () => {
    const t = setup();
    t.io.persist = async () => { t.svc.containerId = 'b'.repeat(64); t.svc.status = 'running'; };
    await t.tick();
    expect(t.start).not.toHaveBeenCalled();
    expect(applyDockerStop({ getBranch: () => t.branch } as never, { branchId: 'b', profileId: 'web', action: 'die',
      containerId: t.id, containerName: 'demo' })).toBeUndefined();
    expect(t.svc.status).toBe('running');
  });

  it('首次落盘失败绝不启动', async () => {
    const t = setup();
    t.io.persist = async () => { throw new Error('storage offline'); };
    await expect(t.tick()).rejects.toThrow('storage offline');
    expect(t.start).not.toHaveBeenCalled();
    expect(t.ops.getActiveOperations('b')).toHaveLength(0);
  });

  it('已执行但响应丢失，重启后只复核就绪状态', async () => {
    const t = setup();
    t.io.start = async () => { t.record.running = true; throw new Error('response lost'); };
    await t.tick();
    expect(t.svc.previewRecovery?.phase).toBe('backoff');
    t.advance(31_000);
    t.io.start = t.start;
    await t.tick();
    expect(t.svc.status).toBe('running');
    expect(t.start).not.toHaveBeenCalled();
  });

  it('运行中未就绪不重复启动，短时间崩溃不能清零重试预算', async () => {
    const t = setup();
    t.io.ready = async () => false;
    await t.tick(); await t.tick();
    expect(t.svc.status).toBe('error');
    t.advance(31_000); await t.tick();
    t.advance(61_000); await t.tick();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(previewRuntime(t.branch, false)).toBe('failed');
    t.io.ready = async () => true;
    t.advance(121_000); await t.tick();
    expect(t.svc.status).toBe('running');
    expect(t.start).toHaveBeenCalledTimes(1);
    const crash = setup();
    for (let i = 0; i < 6; i++) {
      await crash.tick(); crash.record.running = false; crash.advance(5_000);
    }
    expect(crash.start).toHaveBeenCalledTimes(3);
    expect(crash.svc.previewRecovery?.phase).toBe('failed');
  });

  it.each(['user','scheduler','paused','owner','identity','pending','oom','signal','normal','unknown','generation','missing','replacement'])(
    '%s 无启动副作用', async kind => {
      const t = setup();
      switch (kind) {
        case 'user': case 'scheduler': t.branch.lastStopSource = kind; break;
        case 'paused': case 'owner': t.io.eligible = () => false; break;
        case 'identity': t.svc.containerId = undefined; break;
        case 'pending': t.svc.pendingRuntime = { ...t.svc }; break;
        case 'oom': t.record.oomKilled = true; break;
        case 'signal': t.record.exitCode = 143; break;
        case 'normal': t.record.exitCode = 0; break;
        case 'unknown': t.record.finishedAt = undefined; break;
        case 'generation': t.io.inspect = async () => { t.branch.lastDeploymentRunId = 'new'; return t.record; }; break;
        case 'missing': t.io.inspect = async () => null; break;
        case 'replacement': t.io.inspect = async () => ({ ...t.record, finishedAt: new Date(0).toISOString() }); break;
      }
      await t.tick();
      expect(t.start).not.toHaveBeenCalled();
    });
  it('失联和主机确认缺失不同，恢复或换代后不能沿用旧状态', () => {
    const t = setup();
    observeRuntime(t.svc, false);
    expect(previewRuntime(t.branch, false)).toBe('unknown');
    observeRuntime(t.svc, true);
    expect(previewRuntime(t.branch, false)).toBe('missing');
    observeRuntime(t.svc, true, t.record);
    expect(previewRuntime(t.branch, false)).toBe('down');
    t.svc.containerId = 'c'.repeat(64);
    expect(previewRuntime(t.branch, false)).toBeUndefined();
    expect(previewRuntime(t.branch, true)).toBe('paused');
  });
  it('不同实例不能接管本机同名容器', async () => {
    const t = setup();
    const inspect = (owner: string) => inspectOwnedRuntime(async () => ({
      exitCode: 0, stdout: [t.id,'/demo','exited',1,false,t.record.finishedAt,true,'app',owner,'p','b','web'].join('|'),
    }), t.id, t.branch, 'web', 'mycds');
    expect(await inspect('primary')).toBeNull();
    expect(await inspect('mycds')).toMatchObject(t.record);
  });
  it('只允许恢复当前分支当前目标的最后一次可重试中断，受理后重复请求立即作废', () => {
    const { branch } = setup();
    const sha = 'a'.repeat(40);
    const run = { id: 'old', commitSha: sha, status: 'failed', branchId: 'b', projectId: 'p',
      failure: { owner: 'cds', retryable: true } } as DeploymentRun;
    branch.lastDeploymentRunId = run.id; branch.githubCommitSha = sha;
    expect(canRetryPreview(branch, run, sha)).toBe(true);
    expect(canRetryPreview(branch, run, 'b'.repeat(40))).toBe(false);
    branch.lastDeploymentRunId = 'new';
    expect(canRetryPreview(branch, run, sha)).toBe(false);
  });
});
