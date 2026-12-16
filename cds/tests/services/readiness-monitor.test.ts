import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { expectedSpaPaths, probeRouteHttp, ReadinessMonitor } from '../../src/services/readiness-monitor.js';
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
