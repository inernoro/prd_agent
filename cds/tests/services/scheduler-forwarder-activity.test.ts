import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PreviewActivityCollector, resolvePreviewActivity } from '../../src/forwarder/preview-activity.js';
import { PreviewCanaryService, branchProbeTarget } from '../../src/services/preview-canary.js';
import { buildPreviewUrlForProject } from '../../src/services/comment-template.js';
import { isTrustedProbeRequest } from '../../src/services/probe-marker.js';
import { SchedulerService } from '../../src/services/scheduler.js';
import { transpile } from 'typescript';
import { activeBranchServices } from '../../src/services/branch-extra-services.js';
import { isAutoWakeEligible } from '../../src/services/branch-wake-eligibility.js';
import { settleMemberAfterStop } from '../../src/services/replica-stop.js';
import { StateService } from '../../src/services/state.js';
import { probeRequestHeaders, PROBE_MARKER_HEADER, isTrustedProbeFingerprint } from '../../src/services/probe-marker.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await flushAllJsonStateStores();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  let now = 1_790_000_000_000;
  let mono = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-forwarder-clock-')); roots.push(root);
  const state = new StateService(path.join(root, 'state.json')); state.load();
  for (const [id, age] of [['file', 3 * 3600_000], ['quiet', 3600_000]] as const) {
    state.addBranch({ id, projectId: 'default', branch: `codex/${id}`, services: {}, status: 'running',
      heatState: 'hot', worktreePath: path.join(root, id), createdAt: new Date(now - 86400_000).toISOString(),
      lastAccessedAt: new Date(now - age).toISOString() });
  }
  const scheduler = new SchedulerService(state, { enabled: true, maxHotBranches: 1, idleTTLSeconds: 86400,
    tickIntervalSeconds: 60, pinnedBranches: [] }, { now: () => now, monotonicNow: () => mono });
  const cooled: string[] = [];
  scheduler.setCoolFn(async id => { cooled.push(id); });
  return { state, scheduler, cooled, now: () => now,
    advance: (ms: number) => { now += ms; mono += ms; },
    rollback: (ms: number) => { now -= ms; },
    advanceMonotonic: (ms: number) => { mono += ms; } };
}

describe('forwarder活动收据的有限资格与恢复', () => {
  it('预览巡检每 30 秒返回 400 仍正常告警，不阻止已闲置 25 小时的分支按原规则休眠', async () => {
    const f = fixture();
    const branch = f.state.getBranch('file')!;
    branch.lastAccessedAt = new Date(f.now() - 25 * 3600_000).toISOString();
    branch.createdAt = new Date(f.now() - 26 * 3600_000).toISOString();
    const original = branch.lastAccessedAt;
    const collector = new PreviewActivityCollector(f.now);
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now() - 1000);
    f.scheduler.setMemoryCapacityProvider(async () => ({ scope: 'host', totalMB: 10000, limitMB: 8500, usedMB: 8100 }), () => true);
    const built = buildPreviewUrlForProject('example.test', branch.branch, { id: 'default', slug: 'site' });
    const target = branchProbeTarget('example.test', built, branch.id)!;
    let count = 0, alert = 0, trusted = 0;
    const service = new PreviewCanaryService({
      getTargets: () => [target],
      onAlert: () => { alert++; },
      fetchImpl: async (_url, init) => {
        count++;
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        if (isTrustedProbeRequest(headers)) trusted++;
        collector.record('file', headers);
        return new Response('', { status: 400 });
      },
    });
    for (let i = 0; i < 13; i++) {
      f.advance(30_000);
      expect((await service.runOnce())[0]).toMatchObject({ ok: false, status: 400, consecutiveFailures: i + 1 });
    }
    await f.scheduler.tick();
    expect(f.cooled).toEqual(['file']);
    expect(branch.lastAccessedAt).toBe(original);
    expect([count, trusted, alert]).toEqual([13, 13, 13]);
  });

  it('老的无marker用户收据回放原始时间；重复读取不把历史活动续到当前', async () => {
    const f = fixture();
    let observedAt = f.now() - 20 * 60_000;
    const collector = new PreviewActivityCollector(() => observedAt);
    collector.record('file', {});
    observedAt = f.now();
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now() - 1000);
    await f.scheduler.tick();
    expect(f.cooled).toEqual(['quiet']);
    const original = f.state.getBranch('file')!.lastAccessedAt;
    expect(original).toBe(new Date(f.now() - 20 * 60_000).toISOString());
    f.advance(10_000); observedAt = f.now();
    await f.scheduler.tick();
    expect(f.state.getBranch('file')!.lastAccessedAt).toBe(original);
    expect(f.scheduler.getSnapshot().previewActivity?.status).toBe('ready');
  });

  it('前代有效形状marker只得一次unknown宽限；原时间不被当用户或读取时钟', async () => {
    const f = fixture();
    let observedAt = f.now() - 5000;
    const collector = new PreviewActivityCollector(() => observedAt);
    collector.record('file', { [PROBE_MARKER_HEADER]: 'b'.repeat(48) });
    observedAt = f.now();
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now() - 1000);
    const original = f.state.getBranch('file')!.lastAccessedAt;
    await f.scheduler.tick();
    expect(f.cooled).toEqual([]);
    expect(f.scheduler.getSnapshot().previewActivity).toMatchObject({ status: 'unknown', recoveryGraceRemainingMs: 60_000 });
    f.advance(59_000); observedAt = f.now(); await f.scheduler.tick();
    expect(f.scheduler.getSnapshot().previewActivity?.recoveryGraceRemainingMs).toBe(1000);
    f.advance(1001); observedAt = f.now(); await f.scheduler.tick();
    expect(f.cooled).toEqual(['file']);
    expect(f.state.getBranch('file')!.lastAccessedAt).toBe(original);
    expect(f.scheduler.getSnapshot().previewActivity).toMatchObject({ status: 'ready', recoveryGraceRemainingMs: 0 });
  });

  it('墙钟回拨和持续读取失败不能延长恢复宽限', async () => {
    const f = fixture();
    f.scheduler.setPreviewActivitySource(async () => { throw new Error('不可读取'); }, isTrustedProbeFingerprint, f.now());
    await f.scheduler.tick();
    f.rollback(3600_000); f.advanceMonotonic(60_001);
    await f.scheduler.tick();
    expect(f.cooled).toEqual([]);
    expect(f.scheduler.getSnapshot().previewActivity?.recoveryGraceRemainingMs).toBe(0);
  });

  it('通道短暂恢复后再次失败也不能重新领宽限', async () => {
    const f = fixture(); let available = false;
    const collector = new PreviewActivityCollector(f.now);
    f.scheduler.setPreviewActivitySource(async () => {
      if (!available) throw new Error('不可读取');
      return collector.snapshot();
    }, isTrustedProbeFingerprint, f.now());
    await f.scheduler.tick();
    f.advance(30_000); available = true; f.scheduler.setMaxHotBranches(2);
    await f.scheduler.tick();
    expect(f.scheduler.getSnapshot().previewActivity?.status).toBe('ready');
    f.advance(31_000); available = false; f.scheduler.setMaxHotBranches(1);
    await f.scheduler.tick();
    expect(f.cooled).toEqual([]);
    expect(f.scheduler.getSnapshot().previewActivity?.recoveryGraceRemainingMs).toBe(0);
  });

  it('未知不能在宽限结束后当闲置或放宽maxHot；真实通道恢复才先冷却再唤醒', async () => {
    const f = fixture(); f.scheduler.setMaxHotBranches(2);
    f.state.addBranch({ id: 'new', branch: 'codex/new', services: {}, status: 'idle', heatState: 'cold',
      worktreePath: '/unused', createdAt: new Date(f.now()).toISOString() });
    const woken: string[] = []; f.scheduler.setWakeFn(async id => { woken.push(id); });
    f.scheduler.setPreviewActivitySource(async () => undefined, isTrustedProbeFingerprint, f.now());
    await expect(f.scheduler.wake('new')).rejects.toThrow('预览访问状态暂不可确认');
    expect(woken).toEqual([]); expect(f.cooled).toEqual([]);
    expect(f.state.getBranch('new')!.heatState).toBe('cold');
    f.advance(60_001);
    await expect(f.scheduler.wake('new')).rejects.toThrow('预览访问状态暂不可确认');
    expect(woken).toEqual([]); expect(f.cooled).toEqual([]);
    const collector = new PreviewActivityCollector(f.now);
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now());
    await f.scheduler.wake('new');
    expect(f.cooled).toEqual(['file']); expect(woken).toEqual(['new']);
    expect(f.scheduler.getSnapshot().capacityUsage).toEqual({ current: 2, max: 2 });
  });

  it('大量同分支访问与探针合并而非每轮overflow，真probe不能覆盖先前用户时间', () => {
    let at = 1_790_000_000_000;
    const collector = new PreviewActivityCollector(() => at);
    const headers = probeRequestHeaders();
    for (let i = 0; i < 10_000; i++) { collector.record('file', {}); collector.record('file', headers); }
    const userAt = at; at += 1000; collector.record('file', headers);
    const snapshot = collector.snapshot();
    expect(snapshot.branches).toHaveLength(1);
    expect(snapshot.branches[0].markers).toHaveLength(1);
    expect(snapshot.overflowAt).toBeUndefined();
    expect(JSON.stringify(snapshot).includes(headers[PROBE_MARKER_HEADER])).toBe(false);
    expect(resolvePreviewActivity(snapshot, at, userAt - 1, isTrustedProbeFingerprint))
      .toEqual({ observations: [{ branchId: 'file', at: userAt }], unknown: false });
  });

  it('本代匹配由master原进程校验；伪token当用户，未命中分支不记活动', () => {
    const at = 1_790_000_000_000;
    const collector = new PreviewActivityCollector(() => at);
    collector.record(undefined, {});
    collector.record('file', probeRequestHeaders());
    collector.record('quiet', { [PROBE_MARKER_HEADER]: 'a'.repeat(48), 'x-cds-poll': 'true' });
    expect(resolvePreviewActivity(collector.snapshot(), at, at - 1000, isTrustedProbeFingerprint))
      .toEqual({ observations: [{ branchId: 'quiet', at }], unknown: false });
    expect(isTrustedProbeFingerprint(createHash('sha256').update('a'.repeat(48)).digest('hex'))).toBe(false);
  });

  it('分支容量超过硬界限明确unknown，而不是悄悄称覆盖完整', () => {
    const at = 1_790_000_000_000;
    const collector = new PreviewActivityCollector(() => at);
    for (let i = 0; i < 1025; i++) collector.record(`branch-${i}`, {});
    expect(collector.snapshot().branches).toHaveLength(1024);
    expect(resolvePreviewActivity(collector.snapshot(), at, at - 1, isTrustedProbeFingerprint).unknown).toBe(true);
  });

  it('九个不同marker保留最近八个，排除当前真probe后仍得到原始最新用户时间', () => {
    let at = 1_790_000_000_000;
    const startedAt = at, collector = new PreviewActivityCollector(() => at);
    const tokens = Array.from({ length: 9 }, (_, index) => index.toString(16).padStart(48, '0'));
    const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');
    for (const token of tokens) { at++; collector.record('file', { [PROBE_MARKER_HEADER]: token }); }
    expect(collector.snapshot().branches[0].markers.map(item => item.fingerprint).sort())
      .toEqual(tokens.slice(1).map(fingerprint).sort());
    const userAt = at;
    at += 1000; collector.record('file', probeRequestHeaders());
    const snapshot = collector.snapshot();
    expect(snapshot.branches[0].markers).toHaveLength(8);
    expect(snapshot.branches[0].markerOverflowAt).toBeUndefined();
    expect(resolvePreviewActivity(snapshot, at, startedAt, isTrustedProbeFingerprint))
      .toEqual({ observations: [{ branchId: 'file', at: userAt }], unknown: false });
  });

  it('摘要保留重复marker的最大时间，迟到旧观察和同时间新指纹不丢最新非探针观察', () => {
    let at = 1_790_000_000_000;
    const startedAt = at, collector = new PreviewActivityCollector(() => at);
    const token = (index: number) => index.toString(16).padStart(48, '0');
    for (let index = 0; index < 9; index++) { at++; collector.record('file', { [PROBE_MARKER_HEADER]: token(index) }); }
    at += 100; collector.record('file', { [PROBE_MARKER_HEADER]: token(8) });
    const latest = at;
    at = startedAt + 1; collector.record('file', { [PROBE_MARKER_HEADER]: token(8) });
    collector.record('file', { [PROBE_MARKER_HEADER]: token(0) });
    at = latest; collector.record('file', { [PROBE_MARKER_HEADER]: token(9) });
    at += 1000;
    expect(collector.snapshot().branches[0].markers).toHaveLength(8);
    expect(resolvePreviewActivity(collector.snapshot(), at, startedAt, isTrustedProbeFingerprint))
      .toEqual({ observations: [{ branchId: 'file', at: latest }], unknown: false });
  });

  it('九代探针在独立forwarder中有界更换，原历史宽限结束后仍可按旧用户时间降温', async () => {
    const f = fixture(); let observedAt = f.now() - 9000;
    const collector = new PreviewActivityCollector(() => observedAt);
    for (let index = 0; index < 8; index++) {
      observedAt = f.now() - 9000 + index * 1000;
      collector.record('file', { [PROBE_MARKER_HEADER]: index.toString(16).padStart(48, '0') });
    }
    observedAt = f.now(); collector.record('file', probeRequestHeaders());
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now() - 500);
    const original = f.state.getBranch('file')!.lastAccessedAt;
    await f.scheduler.tick();
    expect(f.cooled).toEqual([]);
    expect(f.scheduler.getSnapshot().previewActivity?.status).toBe('unknown');
    f.advance(60_001); observedAt = f.now(); collector.record('file', probeRequestHeaders());
    await f.scheduler.tick();
    expect(f.scheduler.getSnapshot().previewActivity?.status).toBe('ready');
    expect(f.cooled).toEqual(['file']);
    expect(f.state.getBranch('file')!.lastAccessedAt).toBe(original);
  });

  it('旧收据的markerOverflowAt仍是未知，不能用新摘要假装补回历史证据', () => {
    const at = 1_790_000_000_000;
    const collector = new PreviewActivityCollector(() => at);
    collector.record('file', probeRequestHeaders());
    const legacy = collector.snapshot(); legacy.branches[0].markerOverflowAt = at;
    expect(resolvePreviewActivity(legacy, at, at - 1, isTrustedProbeFingerprint).unknown).toBe(true);
    expect(resolvePreviewActivity(legacy, at, at - 1, isTrustedProbeFingerprint, true).unknown).toBe(true);
    expect(resolvePreviewActivity(legacy, at, at + 1, isTrustedProbeFingerprint, true))
      .toEqual({ observations: [], unknown: false });
  });

  it('可信路由退出回收历史分支；仍存活的丢失观察不得随裁剪或时间假恢复', () => {
    let at = 1_790_000_000_000;
    const collector = new PreviewActivityCollector(() => at);
    for (let i = 0; i < 1025; i++) collector.record(`branch-${i}`, {});
    collector.retainBranches(new Set(['branch-1024']));
    expect(collector.snapshot().branches).toHaveLength(0);
    expect(resolvePreviewActivity(collector.snapshot(), at, at - 1, isTrustedProbeFingerprint, true).unknown).toBe(true);
    at++; collector.record('branch-1024', {});
    expect(resolvePreviewActivity(collector.snapshot(), at, at - 1, isTrustedProbeFingerprint).unknown).toBe(false);
    collector.retainBranches(new Set());
    expect(collector.snapshot().branches).toHaveLength(0);
    expect(collector.snapshot().overflowAt).toBeUndefined();
    // 多轮正常分支更换不会把历史 branch map 永久填满。
    for (let i = 0; i < 2000; i++) {
      collector.retainBranches(new Set([`current-${i}`]));
      collector.record(`current-${i}`, {});
    }
    expect(collector.snapshot().branches).toHaveLength(1);
    expect(collector.snapshot().overflowAt).toBeUndefined();
  });

  it('合法快照持续重放旧userAt不续期，真正闲置仍可按原TTL回收', async () => {
    const f = fixture(); f.scheduler.setMaxHotBranches(2); f.scheduler.setIdleTTLSeconds(60);
    const collector = new PreviewActivityCollector(f.now); collector.record('file', {});
    f.scheduler.setPreviewActivitySource(async () => collector.snapshot(), isTrustedProbeFingerprint, f.now() - 1000);
    await f.scheduler.tick();
    const original = f.state.getBranch('file')!.lastAccessedAt;
    f.advance(60_001); await f.scheduler.tick();
    expect(f.cooled).toContain('file');
    expect(f.state.getBranch('file')!.lastAccessedAt).toBe(original);
  });

  it.each(['future', 'before-start', 'stale'] as const)('不接受%s可信时间边界以外的收据', async kind => {
    const f = fixture(); const at = f.now();
    const snapshot = { version: 1, startedAt: at - 1000, generatedAt: at,
      branches: [{ branchId: 'file', userAt: at, markers: [] }] };
    if (kind === 'future') snapshot.generatedAt = at + 1;
    if (kind === 'before-start') snapshot.branches[0].userAt = at - 1001;
    if (kind === 'stale') { snapshot.generatedAt = at - 30_001; snapshot.startedAt = at - 40_000;
      snapshot.branches[0].userAt = at - 35_000; }
    f.scheduler.setPreviewActivitySource(async () => snapshot, isTrustedProbeFingerprint, at - 500);
    const original = f.state.getBranch('file')!.lastAccessedAt;
    await f.scheduler.tick();
    expect(f.state.getBranch('file')!.lastAccessedAt).toBe(original);
    expect(f.scheduler.getSnapshot().previewActivity?.status).toBe('unknown');
  });

  it.each(['unknown', 'victim-conflict', 'free-room', 'dynamic-full', 'forecast-wait',
    'ready', 'ready-zero', 'paused', 'revert-failed', 'exception', 'superseded'] as const)('实际预览唤醒在%s时遵守容量资格且保留原重试状态', async scenario => {
    const mode = scenario === 'ready-zero' ? 'ready' : scenario;
    const f = fixture(); let released = 0, restarts = 0; const completed: string[] = [], checkedMemory: number[] = [];
    if (mode === 'ready') vi.useFakeTimers({ toFake: ['Date'], now: f.now() });
    f.state.addBranch({ id: 'cold', projectId: 'default', branch: 'codex/cold', status: 'idle', heatState: 'cold',
      lastStopSource: 'scheduler', worktreePath: '/unused', createdAt: new Date(f.now()).toISOString(),
      services: { api: { profileId: 'api', containerName: 'fixture-only', hostPort: 1, status: 'stopped' } } } as never);
    f.scheduler.setPreviewActivitySource(async () => {
      if (mode !== 'victim-conflict') throw new Error('活动未确认');
      return new PreviewActivityCollector(f.now).snapshot();
    }, isTrustedProbeFingerprint, f.now());
    const fullStart = !['unknown', 'victim-conflict', 'dynamic-full', 'forecast-wait'].includes(mode);
    if (mode !== 'unknown' && mode !== 'victim-conflict') {
      f.scheduler.setMemoryCapacityProvider(async () => ({ scope: 'host', totalMB: 8192, limitMB: 6963.2,
        usedMB: mode === 'dynamic-full' ? 6963.2 : 2000 }));
    }
    if (mode === 'victim-conflict') f.scheduler.setCoolFn(async () => { throw new Error('原分支资格冲突'); });
    const index = fs.readFileSync(path.resolve(import.meta.dirname, '../../src/index.ts'), 'utf8');
    const start = index.indexOf('proxyService.setOnReviveCooled(async');
    const end = index.indexOf('\n  });\n}', start); expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    let revive!: (slug: string) => Promise<void>;
    let paused = false;
    const stop = vi.fn(async () => {});
    const save = vi.spyOn(f.state, 'save');
    const duration = vi.spyOn(f.state, 'recordDeployDuration');
    vi.spyOn(f.state, 'getProjects').mockImplementation(() => [{ id: 'default', paused } as never]);
    new Function('proxyService', 'stateService', 'isAutoWakeEligible', 'activeBranchServices', 'autoWakeAdmission', 'beginBackgroundBranchOperation',
      'completeBackgroundBranchOperation', 'schedulerService', 'containerService', 'deploymentPhaseBudget', 'settleMemberAfterStop',
      'activeServerEventLogStore', transpile(index.slice(start, end + 6)))(
      { setOnReviveCooled: (fn: typeof revive) => { revive = fn; } }, f.state, isAutoWakeEligible, activeBranchServices,
      { tryAcquire: () => () => { released++; }, hasHeadroom: () => true }, () => ({ assertCurrent: () => {} }),
      (_lease: unknown, status: string) => { completed.push(status); }, f.scheduler,
      {
        restartServiceInPlace: async () => {
          restarts++;
          if (mode === 'exception') throw new Error('injected restart failure');
          if (mode === 'superseded') throw Object.assign(new Error('superseded'), { name: 'BranchOperationSupersededError' });
          return mode !== 'free-room';
        },
        waitForReadiness: async () => {
          if (scenario === 'ready') vi.setSystemTime(f.now() + 37);
          paused = mode === 'paused' || mode === 'revert-failed';
          return true;
        },
        stopRuntimeGroup: stop,
        isRunning: async () => mode === 'revert-failed',
      },
      { hasStartupMemoryHeadroom: (memoryMB: number) => { checkedMemory.push(memoryMB); return mode !== 'forecast-wait'; } },
      settleMemberAfterStop, null);
    if (mode === 'exception') await expect(revive('cold')).rejects.toThrow('injected restart failure');
    else await revive('cold');
    expect(restarts).toBe(fullStart ? 1 : 0);
    expect(checkedMemory).toEqual(fullStart || mode === 'forecast-wait' ? [512] : []);
    expect(released).toBe(1);
    // 任一次未指定保存范围的调用都会让同一批写入复制全站。
    const branchHint = { kind: 'branches', id: 'cold' };
    const calls = save.mock.calls.map(([hints]) => hints);
    expect(calls[0]).toEqual([branchHint]);
    if (mode === 'victim-conflict') {
      // 调度器只把选中的 file 标为 cooling，再恢复 hot。
      const victim = [{ kind: 'branches', id: 'file' }];
      expect(calls).toEqual([[branchHint], victim, victim, [branchHint]]);
    } else if (mode === 'ready') {
      // 固定时钟，避免测试机速度决定是否走耗时持久化。零耗时不能写入预计值。
      const elapsed = scenario === 'ready-zero' ? 0 : 37;
      expect(duration).toHaveBeenCalledWith('default', 'restart', elapsed, 10 * 60 * 1000);
      expect(f.state.getDeployEstimate('default', 'restart')).toEqual(
        elapsed ? { medianMs: elapsed, sampleCount: 1 } : { medianMs: null, sampleCount: 0 },
      );
      expect(calls).toEqual([
        [branchHint],
        ...(elapsed ? [[{ kind: 'global', globalChange: 'runtime' }]] : []),
        [branchHint], // 调度器标记 hot
        [branchHint, { kind: 'activityLogs' }],
      ]);
    } else {
      for (const hints of calls) expect(hints).toEqual([branchHint]);
    }
    expect(duration).toHaveBeenCalledTimes(mode === 'ready' ? 1 : 0);
    const cold = f.state.getBranch('cold')!;
    if (mode === 'superseded') {
      expect(completed).toEqual(['cancelled']);
      expect(calls).toHaveLength(1);
      return;
    }
    expect(calls.at(-1)).toEqual(mode === 'ready' ? [branchHint, { kind: 'activityLogs' }] : [branchHint]);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(stop).toHaveBeenCalledTimes(paused ? 1 : 0);
    if (mode === 'ready') {
      expect(completed).toEqual(['completed']);
      expect(cold).toMatchObject({ status: 'running', heatState: 'hot', services: { api: { status: 'running' } } });
      expect(f.state.getActivityLogs('default')[0]).toMatchObject({ type: 'restart', actor: 'scheduler', branchId: 'cold' });
    } else if (paused) {
      expect(completed).toEqual([mode === 'paused' ? 'cancelled' : 'failed']);
      expect(cold).toMatchObject({ status: mode === 'paused' ? 'idle' : 'error', lastStopSource: 'system' });
    } else if (fullStart) {
      expect(completed).toEqual(['failed']);
      expect(cold).toMatchObject({ status: 'error', services: { api: { status: 'error' } } });
    } else {
      expect(f.state.getBranch('cold')).toMatchObject({ status: 'idle', heatState: 'cold', services: { api: { status: 'stopped' } } });
      expect(completed).toEqual(['cancelled']); expect(f.cooled).toEqual([]);
      expect(f.state.getBranch('cold')!.lastDeployStartedAt).toBeUndefined();
    }
  });

  it('真实启动接线与诊断两条入口保持在原受限GET，非widget或日志分类兜底', () => {
    const source = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, '../../src', file), 'utf8');
    expect(source('index.ts')).toContain('schedulerService.setPreviewActivitySource(() => readForwarderPreviewActivity(diagnosticsPort), isTrustedProbeFingerprint)');
    expect(source('forwarder-main.ts')).toContain('isPrivateForwarderDiagnostic(req)');
    expect(source('forwarder-main.ts')).toContain('JSON.stringify(proxy.getStats())');
    const native = source('forwarder-main.ts');
    const nativeStats = native.slice(native.indexOf("if (url === '/__forwarder/stats')"),
      native.indexOf("if (url === '/__forwarder/active')"));
    expect(nativeStats).toContain("parsedUrl.searchParams.get('view') === 'preview-activity'");
    expect(nativeStats.indexOf('proxy.getPreviewActivity()')).toBeGreaterThan(nativeStats.indexOf('if (!isLoopback)'));
    expect(nativeStats.indexOf('proxy.getPreviewActivity()')).toBeLessThan(nativeStats.indexOf('proxy.getStats()'));
    expect(source('forwarder-main.ts')).toContain('proxy.reconcilePreviewActivityRoutes(routes)');
    expect(source('forwarder/diagnostic-routes.ts')).toContain('previewActivity: stats.previewActivity');
    expect(source('forwarder/diagnostic-routes.ts')).toContain('opts.watcher.onChange(routes => opts.proxy.reconcilePreviewActivityRoutes(routes))');
    const handler = source('forwarder/proxy-handler.ts');
    const record = handler.indexOf('this.previewActivity.record(route?.branchId, req.headers)');
    expect(record).toBeGreaterThan(handler.indexOf('route = masterRoute;'));
    expect(record).toBeLessThan(handler.indexOf('route.healthState'));
    expect(record).toBeLessThan(handler.indexOf('const activeRequestId ='));
  });
});
