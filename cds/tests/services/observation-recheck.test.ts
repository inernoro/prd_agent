import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdsConfig, ExecResult, IShellExecutor } from '../../src/types.js';
import { ContainerService } from '../../src/services/container.js';
import { ObservationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { ObservationUnconfirmedError } from '../../src/services/observation-recheck.js';
const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: '' });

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
