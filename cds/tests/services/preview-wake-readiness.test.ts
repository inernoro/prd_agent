import { transpile, ScriptTarget } from 'typescript';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerService, type WakeHttpConfirmation } from '../../src/services/container.js';
import { computeCdsInstanceId } from '../../src/services/orphan-container-reaper.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { CdsConfig } from '../../src/types.js';

const id = 'a'.repeat(64);
const second = 'b'.repeat(64);
const firstBoot = '2026-12-29T10:30:01.214Z|0';
const nextBoot = '2026-12-29T10:30:02.006Z|1';
const runtime = { containerId: id, hostPort: 22045 };

function proposal(service: WakeHttpConfirmation['service'], profile: WakeHttpConfirmation['profile']): WakeHttpConfirmation {
  return { service, profile };
}

function fixture() {
  const shell = new MockShellExecutor();
  const config = { repoRoot: '/wake-test' } as CdsConfig;
  const service = new ContainerService(shell, config);
  vi.spyOn(service as any, 'captureContainerDiagnostics').mockResolvedValue({});
  const observed: number[] = [];
  const state = { boot: firstBoot, id, alive: true, lease: true };
  const owner = { id, managed: 'true', type: 'app', project: 'app', branch: 'app-main', profile: 'api',
    instance: computeCdsInstanceId(config.repoRoot) };
  const reply = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
  shell.addResponsePattern(/^docker inspect --type container /, () => reply(JSON.stringify(owner)));
  shell.addResponsePattern(/^docker restart -- /, () => reply(id));
  shell.addResponsePattern(/^docker inspect --format=.*State\.ExitCode.*/, ([command]) => {
    observed.push(Date.now());
    if (!state.alive) return reply('exited|1');
    return reply(command.includes('RestartCount') ? `running|0|${state.id}|${state.boot}` : 'running|0');
  });
  shell.addResponsePattern(/^docker inspect --format=.*State\.StartedAt.*/, () =>
    reply(`${state.alive ? 'running' : 'exited'}|${state.id}|${state.boot}`));
  shell.addResponsePattern(/^docker inspect --format=".*State\.Status}}" 'app-api'$/, () => reply('exited'));
  const restart = (wakeHttp?: WakeHttpConfirmation, operation = 'branch-auto-wake') =>
    service.restartServiceInPlace('app-api', undefined, {
      projectId: 'app', branchId: 'app-main', profileId: 'api', operation, wakeHttp,
      assertCurrent: () => { if (!state.lease) throw new Error('superseded'); },
    });
  vi.useFakeTimers({ now: 0 });
  return { shell, state, restart, observed };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('代理自动唤醒的存活与应用就绪', () => {
  it.each<[number | undefined, number]>([
    [undefined, 1000], [0.2, 1000], [1, 1000], [2, 2000], [5, 2000],
  ])('HTTP 间隔 %s 秒，检查三次且就绪后不能串用其他容器或启动代', async (intervalSeconds, step) => {
    const f = fixture();
    const check = proposal(runtime, { readinessProbe: { intervalSeconds } });
    expect(check.verify).toBeUndefined();
    const result = f.restart(check);
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(f.observed).toEqual([0, step, 2 * step]);
    expect(f.shell.commands.filter(c => c.startsWith('docker restart'))).toEqual([`docker restart -- '${id}'`]);
    expect(await check.verify!()).toBe(true);
    f.state.boot = nextBoot;
    expect(await check.verify!()).toBe(false);
    f.state.boot = firstBoot;
    f.state.id = second;
    expect(await check.verify!()).toBe(false);
    f.state.id = id;
    f.state.alive = false;
    expect(await check.verify!()).toBe(false);
    f.state.lease = false;
    await expect(check.verify!()).rejects.toThrow('superseded');
  });

  it('第二次采样前进程重启，重新取得三次连续样本', async () => {
    const f = fixture();
    const check = proposal({ ...runtime, containerId: id.slice(0, 12) }, {});
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(500);
    f.state.boot = nextBoot;
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(f.observed).toEqual([0, 1000, 2000, 3000]);
    expect(await check.verify!()).toBe(true);
  });

  it('登记和宿主不符时拒绝重启，探测阶段身份被替换也不能发布', async () => {
    const f = fixture();
    expect(await f.restart(proposal({ ...runtime, containerId: second }, {}))).toBe(false);
    expect(f.shell.commands.some(c => c.startsWith('docker restart'))).toBe(false);
    const check = proposal(runtime, {});
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(1500);
    f.state.id = second;
    await vi.runAllTimersAsync();
    expect(await result).toBe(false);
    expect(await check.verify!()).toBe(false);
  });

  it.each(['stopped', 'unknown'] as const)('第三次采样时容器退出或证据丢失不能当作就绪，%s', async failure => {
    const f = fixture();
    const check = proposal(runtime, {});
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(1500);
    if (failure === 'stopped') f.state.alive = false;
    else f.state.boot = 'unknown|0';
    await vi.runAllTimersAsync();
    expect(await result).toBe(false);
    expect(await check.verify!()).toBe(false);
    expect(f.observed).toHaveLength(3);
  });

  it.each([
    proposal(runtime, { readinessProbe: { noHttp: true } }),
    proposal(runtime, { readinessProbe: { intervalSeconds: -1 } }),
    proposal(runtime, undefined),
    proposal({ ...runtime, hostPort: 0 }, {}),
    proposal({ ...runtime, containerId: 'unknown' }, {}),
    proposal({ ...runtime, containerId: undefined }, {}),
    proposal({ ...runtime, runtimeKind: 'static' }, {}),
  ])('无 HTTP、身份无效或静态站不启用提前观察 %#', async check => {
    const f = fixture();
    const result = f.restart(check);
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(check.verify).toBeUndefined();
    expect(f.observed).toEqual([2000, 4000, 6000]);
  });

  it('手动重启不改变原节奏', async () => {
    const f = fixture();
    const check = proposal(runtime, {});
    const manual = f.restart(check, 'manual');
    await vi.runAllTimersAsync();
    expect(await manual).toBe(true);
    expect(check.verify).toBeUndefined();
    expect(f.observed).toEqual([2000, 4000, 6000]);
  });

  it.each(['ready', 'replaced', 'no-signal', 'no-http'] as const)('执行真实唤醒入口的服务循环，仅在实例和应用都就绪后放行 %s', async mode => {
    const code = readFileSync('src/index.ts', 'utf8');
    const start = code.indexOf('const failed: string[] = [];', code.indexOf('proxyService.setOnReviveCooled(async'));
    const end = code.indexOf('// 唤醒跑到一半', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const run = new Function('services', 'profiles', 'containerService', 'autoWakeAdmission', 'branch', 'lease',
      transpile('return (async () => {' + code.slice(start, end) + 'return failed;})();', { target: ScriptTarget.ES2022 }));
    const f = fixture();
    const service = { ...runtime, status: 'starting', profileId: 'api', containerName: 'app-api' };
    const stages: string[] = [];
    const done = run([service], [{ id: 'api', startupSignal: 'ready' }], {
      restartServiceInPlace: (_: string, __: undefined, context: { wakeHttp: WakeHttpConfirmation }) => f.restart(context.wakeHttp),
      waitForStartupSignal: async () => { stages.push('signal'); return mode !== 'no-signal'; },
      waitForReadiness: async () => {
        stages.push('application');
        if (mode === 'replaced') f.state.boot = nextBoot;
        return mode !== 'no-http';
      },
    }, { hasHeadroom: () => true }, { id: 'app-main', projectId: 'app' }, null);
    await vi.runAllTimersAsync();
    expect(await done).toEqual(mode === 'ready' ? [] : ['app-api']);
    expect(service.status).toBe(mode === 'ready' ? 'running' : 'error');
    expect(f.observed).toEqual([0, 1000, 2000]);
    expect(stages).toEqual(mode === 'no-signal' ? ['signal'] : ['signal', 'application']);
  });
});
