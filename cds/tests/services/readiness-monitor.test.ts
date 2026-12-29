import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { expectedSpaPaths, probeRouteHttp, ReadinessMonitor, RouteProbeTiming, scheduleHandoffMonitor } from '../../src/services/readiness-monitor.js';
import { ObservationExecutionError, OperationExecutionError, OperationSlotsBusyError } from '../../src/services/isolated-shell-executor.js';
import type { ExecOptions, ExecResult, IShellExecutor } from '../../src/types.js';

const success = { exitCode: 0, stdout: '24.0.0', stderr: '' };

describe('只读 Docker 健康检查', () => {
  it('只在普通槽位全部占用且未派发时使用普通观测，串行三次均实际读取', async () => {
    const exec = vi.fn(async (_: string, options?: ExecOptions) => {
      if (!options?.executionLane) throw new OperationSlotsBusyError();
      return success;
    });
    const monitor = new ReadinessMonitor({ exec });
    for (let n = 0; n < 3; n++) {
      const docker = await monitor.checkDocker();
      expect(docker).toMatchObject({ ok: true, lane: 'observation' });
      monitor.record({ docker, routesHttp: { ok: true } }, docker, true);
    }
    expect(exec).toHaveBeenCalledTimes(6);
    for (const [i, [cmd, opts]] of exec.mock.calls.entries()) {
      expect(cmd).toBe('docker version --format "{{.Server.Version}}"');
      expect(opts).toEqual(i % 2 ? { executionLane: 'observation', timeout: expect.any(Number) } : { timeout: 3000 });
      expect(opts!.timeout).toBeGreaterThan(0);
      expect(opts!.timeout).toBeLessThanOrEqual(3000);
    }
    expect(monitor.snapshot()).toMatchObject({ completed: 3, busy: 3, recovered: 3, failed: 0, lastBusy: { deep: true } });
  });

  it('不掩盖池不可用、未就绪、大小限制、执行超时、清理异常和 Docker 退出失败', async () => {
    for (const error of ['unavailable','closed','capacity','deadline','cleanup','cancelled'] as const) {
      const exec = vi.fn().mockRejectedValue(new OperationExecutionError(error));
      expect(await new ReadinessMonitor({ exec }).checkDocker()).toMatchObject({ ok: false, outcome: error });
      expect(exec).toHaveBeenCalledTimes(1);
    }
    const exec = vi.fn().mockResolvedValue({ ...success, exitCode: 1, stderr: 'error' });
    expect(await new ReadinessMonitor({ exec }).checkDocker()).toMatchObject({ ok: false, outcome: 'nonzero' });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('只有同一服务重叠的备用检查共享命令，失败后立刻清除，不能借用旧结果', async () => {
    let reject!: (reason: unknown) => void;
    const gate = new Promise<ExecResult>((_, r) => { reject = r; });
    let physical = 0;
    const exec: IShellExecutor['exec'] = async (_, opts) => {
      if (!opts?.executionLane) throw new OperationSlotsBusyError();
      return ++physical === 1 ? gate : success;
    };
    const monitor = new ReadinessMonitor({ exec });
    const first = monitor.checkDocker();
    const second = monitor.checkDocker();
    await Promise.resolve();
    expect(physical).toBe(1);
    expect(await new ReadinessMonitor({ exec }).checkDocker()).toMatchObject({ ok: true });
    reject(Object.assign(new ObservationExecutionError('deadline'), { timing: { phase: 'queued' } }));
    expect(await first).toMatchObject({ ok: false, outcome: 'queue-timeout', lane: 'observation' });
    expect(await second).toMatchObject({ ok: false, outcome: 'queue-timeout', lane: 'joined' });
    expect(await monitor.checkDocker()).toMatchObject({ ok: true, lane: 'observation' });
    expect(physical).toBe(3);
  });

  it('总预算耗尽后不再发出备用命令', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(3101);
    try {
      const exec = vi.fn().mockRejectedValue(new OperationSlotsBusyError());
      expect(await new ReadinessMonitor({ exec }).checkDocker()).toMatchObject({ ok: false, outcome: 'deadline' });
      expect(exec).toHaveBeenCalledTimes(1);
    } finally { now.mockRestore(); }
  });

  it('仅保留最近的故障阶段和耗时，不记录状态正文、异常消息、路径或命令', async () => {
    const exec = vi.fn().mockRejectedValue(new Error('private-log')).mockResolvedValueOnce(success);
    const monitor = new ReadinessMonitor({ exec });
    const docker = await monitor.checkDocker();
    monitor.record({ docker, state: { ok: false }, acceptanceLeases: { ok: false } }, docker, false);
    expect(monitor.snapshot().failures[0].failed).toEqual(['state']);
    for (let i = 0; i < 15; i++) {
      const check = await monitor.checkDocker();
      monitor.record({ docker: check, routesHttp: { ok: false }, '/private-path': { ok: false } }, check, false);
    }
    const snapshot = monitor.snapshot();
    expect(snapshot.failed).toBe(16);
    expect(snapshot.failures).toHaveLength(12);
    expect(snapshot.failures[0]).toMatchObject({ failed: ['docker','routesHttp'], docker: { outcome: 'exception' } });
    expect(JSON.stringify(snapshot)).not.toMatch(/private|version|detail|stdout|stderr/);
  });
});


describe('深度路由回执', () => {
  it('并行访问四条固定路由，识别重定向、失败码、超时和断线，仅保留受限诊断字段', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/project-list') res.writeHead(302, { Location: '/login' }).end();
      else if (req.url === '/branch-list') res.writeHead(503, { 'Content-Type': 'fixture-private' }).end('private');
      else if (req.url === '/cds-settings') req.socket.destroy();
      // /task-schedule deliberately accepts the connection without responding.
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing fixture port');
      const routes = await Promise.all(expectedSpaPaths.map(path => probeRouteHttp(address.port, path)));
      expect(routes.map(r => [r.path, r.status, r.outcome, r.ok])).toEqual([
        ['/project-list', 302, 'ok', true],
        ['/branch-list', 503, 'http', false],
        ['/cds-settings', 0, 'transport', false],
        ['/task-schedule', 0, 'timeout', false],
      ]);
      const monitor = new ReadinessMonitor({ exec: async () => success });
      const docker = await monitor.checkDocker();
      monitor.record({ docker, routesHttp: { ok: false } }, docker, false, routes);
      const failure = monitor.snapshot().failures[0];
      expect(failure.failed).toEqual(['routesHttp']);
      expect(failure.routes).toEqual(routes.map(({ path, status, outcome }) =>
        ({ path, status, outcome, durationMs: expect.any(Number) })));
      expect(JSON.stringify(failure)).not.toMatch(/private|detail|contentType|socket|probe timeout/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('真实回环阶段观测', () => {
  it.each([200, 503])('分段响应 %i 按响应头判定，写完后才补记回执和诊断的完成耗时', async status => {
    const tracker = new RouteProbeTiming();
    let stream!: http.ServerResponse;
    const server = http.createServer((req, res) => {
      tracker.observe(req, res);
      stream = res;
      res.writeHead(status);
      res.write('first-private');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing fixture port');
      const probe = await probeRouteHttp(address.port, '/project-list', tracker);
      const monitor = new ReadinessMonitor({ exec: async () => success });
      const docker = await monitor.checkDocker();
      const ok = status === 200;
      expect(probe).toMatchObject({ ok, status, outcome: ok ? 'ok' : 'http' });
      monitor.record({ routesHttp: { ok } }, docker, ok, [probe]);
      const row = monitor.snapshot().firstDeep!.routes![0];
      expect(row.stages?.finishedMs).toBeUndefined();
      expect(probe.stages?.finishedMs).toBeUndefined();
      const done = new Promise<void>(resolve => stream.once('finish', resolve));
      stream.end('second-private');
      await done;
      expect(probe.stages?.finishedMs).toBeGreaterThanOrEqual(probe.durationMs);
      expect(row.stages?.finishedMs).toEqual(probe.stages?.finishedMs);
      expect(row.durationMs).toBe(probe.durationMs);
      if (!ok) expect(monitor.snapshot().failures[0].routes![0]).toEqual(row);
      expect(JSON.stringify(monitor.snapshot())).not.toMatch(/private|detail|contentType/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('超时窗口只统计本面板的接入增量，完成后不带到下次检查', async () => {
    const tracker = new RouteProbeTiming();
    let observed!: () => void;
    const started = new Promise<void>(resolve => { observed = resolve; });
    const server = http.createServer((req, res) => {
      tracker.observe(req, res);
      if (req.url === '/cds-settings') { observed(); return; }
      res.writeHead(200).end('private-canary');
    });
    server.on('connection', socket => tracker.accepted(socket));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing fixture port');
      const probe = (path: typeof expectedSpaPaths[number]) => probeRouteHttp(address.port, path, tracker);
      const slow = probe('/cds-settings');
      await started;
      const first = await probe('/project-list');
      expect(first.ok).toBe(true);
      expect(first.stages).toMatchObject({ connections: 1, requests: 1, activeMs: expect.any(Number) });
      const expired = await slow;
      expect(expired).toMatchObject({ outcome: 'timeout', ok: false, stages: { connections: 2, requests: 2 } });
      const monitor = new ReadinessMonitor({ exec: async () => success });
      monitor.record({ routesHttp: { ok: false } }, await monitor.checkDocker(), false, [expired]);
      const later = await probe('/branch-list');
      expect(later.stages).toMatchObject({ connections: 1, requests: 1 });
      const original = monitor.snapshot().firstDeep!.routes![0];
      expect(original.stages).toMatchObject({ connections: 2, requests: 2, activeMs: expect.any(Number) });
      if (original.stages?.turns !== undefined) expect(original.stages.turns).toBeGreaterThan(0);
      expect(JSON.stringify(original)).not.toMatch(/private-canary|127\.0\.0\.1/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('同路径并发关联独立，区分应用未接入、已接入未写回和完成响应', async () => {
    const tracker = new RouteProbeTiming();
    let visits = 0;
    const server = http.createServer((req, res) => {
      const n = visits++;
      if (n === 0) return;
      tracker.observe(req, res);
      if (n === 1) return;
      res.writeHead(302, { Location: '/fixture-private' }).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing fixture port');
      server.on('connection', socket => tracker.accepted(socket));
      const results = await Promise.all(Array.from({ length: 4 }, () =>
        probeRouteHttp(address.port, '/branch-list', tracker)));
      expect(results.filter(r => r.ok && r.status === 302)).toHaveLength(2);
      const timed = results.filter(r => r.outcome === 'timeout');
      expect(timed).toHaveLength(2);
      expect(timed.filter(r => r.stages?.enteredMs !== undefined)).toHaveLength(1);
      for (const r of results) {
        expect(r.stages).toMatchObject({ assignedMs: expect.any(Number), connectedMs: expect.any(Number), sentMs: expect.any(Number) });
        if (process.platform === 'linux') expect(r.stages?.acceptedMs).toEqual(expect.any(Number));
        if (r.ok) expect(r.stages).toMatchObject({ enteredMs: expect.any(Number), finishedMs: expect.any(Number) });
        else expect(r.stages).not.toHaveProperty('finishedMs');
      }
      const probe = results.find(r => r.ok)!;
      Object.assign(probe.stages!, { private: 'fixture-private', assignedMs: -1, sentMs: NaN });
      const monitor = new ReadinessMonitor({ exec: async () => success });
      const docker = await monitor.checkDocker();
      monitor.record({ docker, routesHttp: { ok: false } }, docker, false, [probe]);
      const original = probe.stages!.enteredMs;
      probe.stages!.enteredMs = 40000;
      const route = monitor.snapshot().failures[0].routes![0];
      expect(route.stages?.enteredMs).toEqual(original);
      expect(route.stages).not.toHaveProperty('assignedMs');
      expect(route.stages).not.toHaveProperty('sentMs');
      expect(JSON.stringify(route)).not.toMatch(/private|fixture|headers|detail|contentType|port|address/i);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

it('首个完成的深度检查保留到进程退出，普通探活不挤掉对照或失败记录', async () => {
  const monitor = new ReadinessMonitor({ exec: async () => success });
  const docker = await monitor.checkDocker();
  for (let i = 0; i < 20; i++) {
    const ok = i === 0 || i === 19;
    const checks = expectedSpaPaths.map(path => ({
      path, ok, status: ok ? 302 : 503, durationMs: 20 + i, contentType: 'private', detail: 'hidden',
      stages: { assignedMs: 0, enteredMs: i }, outcome: ok ? 'ok' as const : 'http' as const,
    }));
    monitor.record({ routesHttp: { ok } }, docker, ok, checks);
    monitor.record({ docker }, docker, true);
  }
  const snapshot = monitor.snapshot();
  expect(snapshot).toMatchObject({ completed: 40, failed: 18, busy: 0 });
  expect(snapshot.firstDeep?.routes?.map(r => r.stages?.enteredMs)).toEqual([0, 0, 0, 0]);
  expect(snapshot.latestDeep?.routes?.map(r => r.stages?.enteredMs)).toEqual([19, 19, 19, 19]);
  expect(snapshot.failures).toHaveLength(12);
  expect(snapshot.failures[0].routes?.[0].stages?.enteredMs).toBe(7);
  expect(JSON.stringify(snapshot)).not.toMatch(/private|hidden|detail|contentType/);
});

describe('接管主控的首轮巡检', () => {
  it('页面自检通过后交还事件循环，重复深检与定时器只能发起一轮', async () => {
    vi.useFakeTimers();
    try {
      const start = vi.fn();
      const pending = scheduleHandoffMonitor(60_000, start);
      pending.ready();
      pending.ready();
      expect(start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledWith('ready');
      pending.ready();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each([[60_000, 6_000], [10_000, 5_000]])('周期 %d ms 没有成功回执时，在 %d ms 自行启动且不重复', async (period, limit) => {
    vi.useFakeTimers();
    try {
      const start = vi.fn();
      const pending = scheduleHandoffMonitor(period, start);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledWith('deadline');
      pending.ready();
      await vi.advanceTimersByTimeAsync(period);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('停机撤销待启动巡检，迟到的回执不得重启，已收到回执 %s', async ready => {
    vi.useFakeTimers();
    try {
      const start = vi.fn();
      const pending = scheduleHandoffMonitor(60_000, start);
      if (ready) pending.ready();
      pending.cancel();
      pending.ready();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(start).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
