import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContainerService } from '../../src/services/container.js';
import { IsolatedShellExecutor, ObservationExecutionError, OperationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { execDeploymentCheck, isObservationUnknown, ObservationUnconfirmedError } from '../../src/services/observation-recheck.js';
import type { CdsConfig, ExecOptions, ExecResult, IShellExecutor } from '../../src/types.js';

const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0 });

describe('部署只读核对的有限重查', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  async function settle<T>(work: Promise<T>): Promise<T | Error> {
    const result = work.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    return result;
  }

  it('超时一次后重查成功，返回真实结果并标记为部署核对', async () => {
    const exec = vi.fn<IShellExecutor['exec']>().mockRejectedValueOnce(new ObservationExecutionError('deadline')).mockResolvedValue(ok('running'));
    expect(await settle(execDeploymentCheck({ exec }, 'docker inspect api', { timeout: 5000 }))).toEqual(ok('running'));
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1][1]).toMatchObject({ timeout: 5000, executionLane: 'observation', executionPurpose: 'deployment-check' });
  });

  it('一直超时只查三次，报「未确认」并写清期限与排队情况，不带查询参数', async () => {
    const exec = vi.fn<IShellExecutor['exec']>(async () => {
      throw Object.assign(new ObservationExecutionError('deadline'), { timing: { phase: 'queued', timeoutMs: 5000, queuedMs: 5001, runningMs: 0 } });
    });
    const error = await settle(execDeploymentCheck({ exec }, 'docker inspect --format secret-format private-name', { timeout: 5000 }));
    expect(error).toBeInstanceOf(ObservationUnconfirmedError);
    expect(isObservationUnknown(error)).toBe(true);
    expect(exec).toHaveBeenCalledTimes(3);
    expect((error as Error).message).toMatch(/不代表服务本身出错.*docker inspect，每次期限 5\.0 秒，最后一次排队 5\.0 秒、没有轮到执行/);
    expect((error as Error).message).not.toMatch(/secret-format|private-name/);
  });

  it('查到的失败原样返回；有副作用的操作超时和主动取消都不重来', async () => {
    const missing = { stdout: '', stderr: 'No such container', exitCode: 1 };
    const found = vi.fn<IShellExecutor['exec']>().mockResolvedValue(missing);
    expect(await settle(execDeploymentCheck({ exec: found }, 'docker inspect api', {}))).toEqual(missing);
    expect(found).toHaveBeenCalledTimes(1);
    for (const failure of [new OperationExecutionError('deadline'), new ObservationExecutionError('cancelled'), new Error('资格已失效')]) {
      const exec = vi.fn<IShellExecutor['exec']>().mockRejectedValue(failure);
      expect(await settle(execDeploymentCheck({ exec }, 'docker inspect api', {}))).toBe(failure);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(isObservationUnknown(failure)).toBe(false);
    }
  });

  it('等待重查期间部署被取代就停止，不再发查询', async () => {
    const exec = vi.fn<IShellExecutor['exec']>().mockRejectedValue(new ObservationExecutionError('deadline'));
    const superseded = new Error('superseded');
    expect(await settle(execDeploymentCheck({ exec }, 'docker inspect api', {}, () => { throw superseded; }))).toBe(superseded);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe('启动阶段的连续存活检查', () => {
  const id = 'a'.repeat(64);
  const started = '2026-01-01T00:00:00.000000001Z';
  const pending = { id, intervalMs: 1000 };
  const running = (start = started, count = 0) => ok(`running|0|${id}|${start}|${count}`);
  const timeout = (): never => { throw new ObservationExecutionError('deadline'); };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  async function alive(reply: (attempt: number) => ExecResult, pinnedHttp?: typeof pending) {
    const initial = Date.now(); const times: number[] = []; const output: string[] = []; const logCommands: string[] = [];
    const shell: IShellExecutor = { exec: async command => {
      if (command.startsWith('docker logs')) {
        logCommands.push(command);
        throw new ObservationExecutionError('deadline');
      }
      times.push(Date.now() - initial);
      return reply(times.length);
    } };
    const container = new ContainerService(shell, {} as CdsConfig);
    const result = (container as any).waitForContainerAlive('api', (line: string) => output.push(line), { pinnedHttp })
      .then(() => 'passed', (error: Error) => error);
    await vi.runAllTimersAsync();
    return { result: await result, times, output: output.join(''), logCommands };
  }

  it('无 HTTP 就绪交接时沿用三次分隔的存活观察', async () => {
    const actual = await alive(() => ok('running|0'));
    expect(actual.result).toBe('passed');
    expect(actual.times).toEqual([2000, 4000, 6000]);
  });

  it('启动确认后即刻取样，再按配置间隔查询两次同一容器', async () => {
    const actual = await alive(() => running(), pending);
    expect(actual.result).toBe('passed');
    expect(actual.times).toEqual([0, 1000, 2000]);
    expect(actual.output).toContain('3/3');
  });

  it.each([true, false])('超时重查成功后仍做足三次存活观察 (pinned=%s)', async pinned => {
    const actual = await alive(attempt => attempt === 1 ? timeout() : running(), pinned ? pending : undefined);
    expect(actual.result).toBe('passed');
    expect(actual.times).toHaveLength(4);
  });

  it.each([true, false])('观测重试耗尽如实报未确认，不用后续就绪探测抵扣存活检查 (pinned=%s)', async pinned => {
    const actual = await alive(timeout, pinned ? pending : undefined);
    expect(actual.result).toBeInstanceOf(ObservationUnconfirmedError);
    expect(actual.times).toHaveLength(3);
    expect(actual.output).not.toContain('3/3');
  });

  it.each([true, false])('容器真的退出仍报失败，日志查询超时不盖掉退出码 (pinned=%s)', async pinned => {
    const actual = await alive(attempt => attempt === 1 ? timeout() : ok(`exited|137|${id}|${started}|0`), pinned ? pending : undefined);
    expect(actual.result).toBeInstanceOf(Error);
    expect((actual.result as Error).message).toContain('启动后退出 (exit code: 137)');
    expect(actual.logCommands).toEqual([`docker logs --timestamps --tail 30 ${pinned ? id : 'api'}`]);
  });

  it.each(['restart-count', 'started-at', 'not-running'])('进程代次不连续时重新观察完整的三轮 (%s)', async changed => {
    const actual = await alive(attempt => {
      if (attempt === 1) return running();
      if (changed === 'restart-count') return running(started, 1);
      if (changed === 'started-at') return running('2026-01-01T00:00:01.000000001Z');
      return attempt === 2 ? ok(`restarting|0|${id}|${started}|0`) : running();
    }, pending);
    expect(actual.result).toBe('passed');
    expect(actual.times).toHaveLength(changed === 'not-running' ? 5 : 4);
  });

  it('替换掉同名容器、缺失代次或持续不稳定都不能放行', async () => {
    for (const reply of [() => ok(`running|0|${'b'.repeat(64)}|${started}|0`),
      () => ok(`running|0|${id}||0`), (n: number) => running(started, n)]) {
      const actual = await alive(reply, pending);
      expect(actual.result).toBeInstanceOf(Error);
      expect(actual.output).not.toContain('3/3');
    }
  });
});

describe('部署核对的保留槽', () => {
  /** 只模拟进程池协议：记录派发顺序，由用例决定何时返回。 */
  function pool(config: { concurrency: number; reservedDeploymentChecks?: number }) {
    const started: Array<{ id: number; command: string }> = [];
    const child = Object.assign(new EventEmitter(), { connected: true, ref: () => {}, unref: () => {}, channel: null,
      send: (message: any) => {
        if (message.type === 'initialize') queueMicrotask(() => child.emit('message', { type: 'ready' }));
        if (message.type === 'exec') started.push({ id: message.id, command: message.command });
        if (message.type === 'cancel') queueMicrotask(() => child.emit('message', { type: 'cancelled', id: message.id }));
        return true;
      } });
    const shell = new IsolatedShellExecutor({ exec: async () => ok() }, { ...config, processFactory: () => child as unknown as ChildProcess });
    const finish = async (command: string) => {
      const job = started.find(item => item.command === command)!;
      child.emit('message', { type: 'result', id: job.id, result: ok(command) });
      await Promise.resolve();
    };
    return { shell, started, finish };
  }
  const poll: ExecOptions = { executionLane: 'observation', timeout: 60_000 };
  const check: ExecOptions = { ...poll, executionPurpose: 'deployment-check' };

  it('盘点和轮询占满普通槽时，部署核对仍能立即执行；普通查询不占保留槽', async () => {
    const p = pool({ concurrency: 3, reservedDeploymentChecks: 1 });
    await p.shell.start();
    const jobs = ['poll-1', 'poll-2', 'poll-3'].map(command => p.shell.exec(command, poll));
    jobs.push(p.shell.exec('check-1', check), p.shell.exec('check-2', check));
    expect(p.started.map(item => item.command)).toEqual(['poll-1', 'poll-2', 'check-1']);
    await p.finish('poll-1');
    // 部署核对先出队；等它让出来，普通查询才补上。
    await vi.waitFor(() => expect(p.started.map(item => item.command)).toEqual(['poll-1', 'poll-2', 'check-1', 'check-2']));
    await p.finish('check-1');
    await vi.waitFor(() => expect(p.started.at(-1)!.command).toBe('poll-3'));
    for (const command of ['poll-2', 'check-2', 'poll-3']) await p.finish(command);
    expect((await Promise.all(jobs)).map(item => item.stdout)).toEqual(['poll-1', 'poll-2', 'poll-3', 'check-1', 'check-2']);
    expect(p.shell.getStats()).toMatchObject({ active: 0, queued: 0, bytes: 0 });
  });

  it('超时说得出是一直在排队，还是执行了没返回', async () => {
    const p = pool({ concurrency: 1 });
    await p.shell.start();
    const running = p.shell.exec('slow', { ...poll, timeout: 60 });
    const queued = p.shell.exec('waiting', { ...poll, timeout: 30 });
    await expect(queued).rejects.toMatchObject({ code: 'deadline', timing: { phase: 'queued', timeoutMs: 30, runningMs: 0 } });
    await expect(running).rejects.toMatchObject({ code: 'deadline', timing: { phase: 'running', timeoutMs: 60 } });
    expect(p.started.map(item => item.command)).toEqual(['slow']);
  });

  it('保留槽不能吃掉全部并发，也不能开在操作池上', () => {
    const operation = { exec: async () => ok() };
    expect(() => new IsolatedShellExecutor(operation, { concurrency: 2, reservedDeploymentChecks: 2 })).toThrow('Invalid deployment check reservation');
    expect(() => new IsolatedShellExecutor(operation, { concurrency: 2, reservedDeploymentChecks: 1, isolatedLane: 'operation' })).toThrow('Invalid deployment check reservation');
  });
});
