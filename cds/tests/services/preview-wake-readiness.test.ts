import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerService, createWakeHttpCheck } from '../../src/services/container.js';
import { computeCdsInstanceId } from '../../src/services/orphan-container-reaper.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { CdsConfig } from '../../src/types.js';

const id = 'a'.repeat(64);
const second = 'b'.repeat(64);
const firstBoot = '2026-12-29T10:30:01.214Z|0';
const nextBoot = '2026-12-29T10:30:02.006Z|1';
const runtime = { containerId: id, hostPort: 22045 };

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
  const restart = (wakeHttp?: ReturnType<typeof createWakeHttpCheck>, operation = 'branch-auto-wake') =>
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
    const check = createWakeHttpCheck(runtime, { readinessProbe: { intervalSeconds } })!;
    expect(await check.verify()).toBe(false);
    const result = f.restart(check);
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(f.observed).toEqual([0, step, 2 * step]);
    expect(f.shell.commands.filter(c => c.startsWith('docker restart'))).toEqual([`docker restart -- '${id}'`]);
    expect(await check.verify()).toBe(true);
    f.state.boot = nextBoot;
    expect(await check.verify()).toBe(false);
    f.state.boot = firstBoot;
    f.state.id = second;
    expect(await check.verify()).toBe(false);
    f.state.id = id;
    f.state.alive = false;
    expect(await check.verify()).toBe(false);
    f.state.lease = false;
    await expect(check.verify()).rejects.toThrow('superseded');
  });

  it('第二次采样前进程重启，重新取得三次连续样本', async () => {
    const f = fixture();
    const check = createWakeHttpCheck({ ...runtime, containerId: id.slice(0, 12) }, {})!;
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(500);
    f.state.boot = nextBoot;
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(f.observed).toEqual([0, 1000, 2000, 3000]);
    expect(await check.verify()).toBe(true);
  });

  it('登记和宿主不符时拒绝重启，探测阶段身份被替换也不能发布', async () => {
    const f = fixture();
    expect(await f.restart(createWakeHttpCheck({ ...runtime, containerId: second }, {}))).toBe(false);
    expect(f.shell.commands.some(c => c.startsWith('docker restart'))).toBe(false);
    const check = createWakeHttpCheck(runtime, {})!;
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(1500);
    f.state.id = second;
    await vi.runAllTimersAsync();
    expect(await result).toBe(false);
    expect(await check.verify()).toBe(false);
  });

  it.each(['stopped', 'unknown'] as const)('第三次采样时容器退出或证据丢失不能当作就绪，%s', async failure => {
    const f = fixture();
    const check = createWakeHttpCheck(runtime, {})!;
    const result = f.restart(check);
    await vi.advanceTimersByTimeAsync(1500);
    if (failure === 'stopped') f.state.alive = false;
    else f.state.boot = 'unknown|0';
    await vi.runAllTimersAsync();
    expect(await result).toBe(false);
    expect(await check.verify()).toBe(false);
    expect(f.observed).toHaveLength(3);
  });

  it('无 HTTP、身份无效、静态站或手动重启不改变原节奏', async () => {
    expect(createWakeHttpCheck(runtime, { readinessProbe: { noHttp: true } })).toBeUndefined();
    expect(createWakeHttpCheck(runtime, { readinessProbe: { intervalSeconds: -1 } })).toBeUndefined();
    expect(createWakeHttpCheck(runtime, undefined)).toBeUndefined();
    expect(createWakeHttpCheck({ ...runtime, hostPort: 0 }, {})).toBeUndefined();
    expect(createWakeHttpCheck({ ...runtime, containerId: 'unknown' }, {})).toBeUndefined();
    expect(createWakeHttpCheck({ ...runtime, runtimeKind: 'static' }, {})).toBeUndefined();
    const f = fixture();
    const result = f.restart();
    await vi.runAllTimersAsync();
    expect(await result).toBe(true);
    expect(f.observed).toEqual([2000, 4000, 6000]);
    const manual = f.restart(createWakeHttpCheck(runtime, {}), 'manual');
    await vi.runAllTimersAsync();
    expect(await manual).toBe(true);
    expect(f.observed.slice(3)).toEqual([8000, 10000, 12000]);
  });

  it('真实入口按存活、启动信号、应用探测、身份复查顺序放行', () => {
    const code = readFileSync('src/index.ts', 'utf8');
    const at = code.indexOf('createWakeHttpCheck(svc, profile)');
    expect(at).toBeGreaterThan(0);
    const body = code.slice(at, code.indexOf("svc.status = 'running'", at));
    expect(body).toMatch(/restartServiceInPlace\([\s\S]*?wakeHttp,[\s\S]*?waitForStartupSignal\([\s\S]*?waitForReadiness\([\s\S]*?await wakeHttp\.verify\(\)/);
  });
});
