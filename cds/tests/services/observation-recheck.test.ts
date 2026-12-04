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

describe('启动阶段查不到状态', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  async function alive(reply: (attempt: number) => ExecResult, readinessFollows: boolean) {
    let inspections = 0; const output: string[] = [];
    const shell: IShellExecutor = { exec: async command => {
      if (command.startsWith('docker logs')) throw new ObservationExecutionError('deadline');
      return reply(++inspections);
    } };
    const container = new ContainerService(shell, {} as CdsConfig);
    const result = (container as any).waitForContainerAlive('api', (line: string) => output.push(line), { readinessFollows })
      .then(() => 'passed', (error: Error) => error);
    await vi.runAllTimersAsync();
    return { result: await result, inspections, output: output.join('') };
  }
  const timeout = (): never => { throw new ObservationExecutionError('deadline'); };

  it('超时一次后查到容器在跑，服务照常启动', async () => {
    const actual = await alive(attempt => attempt === 1 ? timeout() : ok('running|0'), false);
    expect(actual.result).toBe('passed');
    expect(actual.inspections).toBe(4);
  });

  it('一直超时且后面有就绪探测：有限次后交给就绪探测，不判服务失败', async () => {
    const actual = await alive(timeout, true);
    expect(actual.result).toBe('passed');
    expect(actual.inspections).toBe(3);
    expect(actual.output).toContain('交给就绪探测确认');
  });

  it('一直超时且没有就绪探测：如实报未确认，不能当成已启动', async () => {
    expect((await alive(timeout, false)).result).toBeInstanceOf(ObservationUnconfirmedError);
  });

  it.each([true, false])('容器真的退出仍报失败，日志查询超时不盖掉退出码（readinessFollows=%s）', async readinessFollows => {
    const actual = await alive(attempt => attempt === 1 ? timeout() : ok('exited|137'), readinessFollows);
    expect(actual.result).toBeInstanceOf(Error);
    expect((actual.result as Error).message).toContain('启动后退出 (exit code: 137)');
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
