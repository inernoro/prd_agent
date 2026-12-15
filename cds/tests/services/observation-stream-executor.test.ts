import { traceExecutor } from '../helpers/cleanup-lifecycle-trace.js';
import {unitBindMountInspector} from '../helpers/storage-bind-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import * as childProcess from 'node:child_process';
import { ObservationStreamExecutor } from '../../src/services/observation-stream-executor.js';
import { IsolatedShellExecutor } from '../../src/services/isolated-shell-executor.js';
import { ShellExecutor } from '../../src/services/shell-executor.js';
import { ContainerService } from '../../src/services/container.js';
import { shellQuoteArg } from '../../src/services/secure-database-cli.js';
import type { CdsConfig } from '../../src/types.js';
import { deploymentPhaseBudget, setDeploymentPhaseMemoryProvider } from '../../src/services/deployment-phase-budget.js';
import { setBuildGateHostLoadProvider } from '../../src/services/build-gate.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, exec: vi.fn(actual.exec), spawn: vi.fn(actual.spawn) };
});
const pools: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];
const originalPath = process.env.PATH;
const command = (program: string): string => ['exec', process.execPath, '-e', program].map((x, i) => i ? shellQuoteArg(x) : x).join(' ');
async function streams(count = 1): Promise<ObservationStreamExecutor> {
  const pool = traceExecutor(new ObservationStreamExecutor(count), 'startup-stream'); pools.push(pool); await pool.start(); return pool;
}
async function directory(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cds-startup-stream-')); dirs.push(dir); return dir;
}
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('Stream fixture did not become ready');
}
async function reserveStartup(): Promise<void> {
  setDeploymentPhaseMemoryProvider(() => 10000);
  setBuildGateHostLoadProvider(() => ({ load1: 0, cores: 18 }));
  (await deploymentPhaseBudget.acquire('start', { projectId: 'fixture' }, { reservationKey: 'owned-fixture' }))();
}
afterEach(async () => {
  await Promise.all(pools.splice(0).map(p => p.close()));
  await Promise.all(dirs.splice(0).map(p => rm(p, { recursive: true, force: true })));
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  deploymentPhaseBudget.releaseMemory('owned-fixture');
  setDeploymentPhaseMemoryProvider(null); setBuildGateHostLoadProvider(null);
  vi.clearAllMocks();
});

describe('独立启动日志执行槽真实进程', () => {
  it('仅预热一槽，小工厂按并发补齐，满载时显式拒绝且不从 Master 创建进程', async () => {
    const pool = await streams(3); vi.clearAllMocks();
    const initial = pool.getStats(); const ready = pool.getLifecycle();
    expect(initial.actors).toHaveLength(1);
    const ac = new AbortController(); const started = new Set<string>();
    const open = (id: string) => pool.exec(`echo ${id}; exec sleep 30`, {
      signal: ac.signal, timeout: 0, onData: chunk => { started.add(chunk.trim()); },
    }).catch(error => error.code);
    const running = [open('one')];
    try {
      await until(() => started.has('one'));
      expect(pool.getStats().actors).toHaveLength(1);
      running.push(open('two'));
      await until(() => started.has('two'));
      expect(pool.getStats().actors).toHaveLength(2);
      running.push(open('three'));
      await until(() => started.has('three'));
      await expect(pool.exec('echo denied', { onData: () => {} })).rejects.toMatchObject({ code: 'capacity' });
      const full = pool.getStats();
      expect(full).toMatchObject({ factoryPid: initial.factoryPid, supervisorPid: initial.supervisorPid, active: 3, admitted: 3, queued: 0 });
      expect(new Set(full.actors.map(actor => actor.pid)).size).toBe(3);
      expect(pool.getLifecycle()).toEqual(ready);
      expect(childProcess.spawn).not.toHaveBeenCalled(); expect(childProcess.exec).not.toHaveBeenCalled();
    } finally { ac.abort(); }
    expect(await Promise.all(running)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(pool.getStats()).toMatchObject({ admitted: 0, active: 0, bytes: 0 });
  });

  it('扩容时已取消的请求不会在新槽就绪后执行，超时仅终止所属流', async () => {
    const pool = await streams(2); const dir = await directory(); const sentinel = path.join(dir, 'cancelled');
    const ac = new AbortController(); let entered = false;
    const running = pool.exec('echo active; exec sleep 30', {
      signal: ac.signal, timeout: 0, onData: () => { entered = true; },
    }).catch(error => error.code);
    try {
      await until(() => entered);
      const cancelled = new AbortController();
      const pending = pool.exec(`touch ${shellQuoteArg(sentinel)}`, { signal: cancelled.signal, onData: () => {} });
      cancelled.abort();
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
      expect((await pool.exec('echo ready', { onData: () => {} })).exitCode).toBe(0);
      await expect(access(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(pool.exec('exec sleep 30', { timeout: 100, onData: () => {} })).rejects.toMatchObject({ code: 'deadline' });
      expect(pool.getStats()).toMatchObject({ active: 1, admitted: 1 });
    } finally { ac.abort(); }
    expect(await running).toBe('cancelled');
  });

  it('超过10MiB的实际输出不捕获全文，回调按序消费后才完成且不从Master创建', async () => {
    const pool = await streams(); vi.clearAllMocks();
    let prefix = ''; let received = 0;
    const result = await pool.exec(command("process.stdout.write(process.ppid+'\\n');process.stdout.write(Buffer.alloc(12*1024*1024,120));process.stdout.write('尾部𠮷');"), {
      timeout: 20_000, onData: async chunk => {
        if (!received) prefix = chunk;
        await new Promise(r => setTimeout(r, 1)); received += Buffer.byteLength(chunk);
      },
    });
    const parent = Number(prefix.split('\n')[0]);
    expect(parent).not.toBe(process.pid);
    expect(pool.getStats().actors.map(actor => actor.pid)).toContain(parent);
    expect(received).toBe(Buffer.byteLength(String(parent) + '\n尾部𠮷') + 12 * 1024 * 1024);
    expect(result).toEqual({ stdout: '', stderr: '', exitCode: 0 });
    expect(childProcess.spawn).not.toHaveBeenCalled(); expect(childProcess.exec).not.toHaveBeenCalled();
    expect(pool.getStats().admitted).toBe(0);
  }, 25_000);

  it('持续流工厂整体故障释放原占用，清理后新读取恢复且不重放旧生产者', async () => {
    const pool = await streams(2); const dir = await directory();
    const marker = path.join(dir, 'started'), executions = path.join(dir, 'once');
    const before = pool.getStats();
    const failed = expect(pool.exec(`echo once >> ${shellQuoteArg(executions)}; touch ${shellQuoteArg(marker)}; sleep 30`, {
      timeout: 0, signal: new AbortController().signal, onData: () => {},
    })).rejects.toMatchObject({ code: 'unavailable' });
    for (let i = 0; i < 300; i++) { try { await access(marker); break; } catch { await new Promise(r => setTimeout(r, 10)); } }
    await access(marker); expect(pool.getStats().admitted).toBe(1);
    expect((await pool.exec('echo expand', { onData: () => {} })).exitCode).toBe(0);
    const expanded = pool.getStats(); expect(expanded.actors).toHaveLength(2);
    process.kill(-before.factoryPid!, 'SIGKILL'); await failed;
    expect(pool.getStats().admitted).toBe(0);
    await until(() => !pool.getStats().unavailable && !!pool.getStats().factoryPid && pool.getStats().factoryPid !== before.factoryPid);
    expect(pool.getStats().supervisorPid).toBe(before.supervisorPid);
    expect(pool.getStats().actors).toHaveLength(1);
    let observed = '';
    expect((await pool.exec('echo new-stream', { timeout: 5000, onData: chunk => { observed += chunk; } })).exitCode).toBe(0);
    expect(observed.trim()).toBe('new-stream'); expect(pool.getStats().admitted).toBe(0);
    expect((await readFile(executions, 'utf8')).trim()).toBe('once');
    for (const pid of [before.factoryPid!, ...expanded.actors.map(actor => actor.pid)]) {
      const state = await new ShellExecutor().exec(`ps -o stat= -p ${pid}`);
      expect(state.stdout.trim()).toMatch(/^(Z.*)?$/);
    }
  });

  it('实际慢消费暂停上游，满流槽不启动新命令且不占健康查询槽', async () => {
    const dir = await directory(); const marker = path.join(dir, 'producer-finished');
    const sentinel = path.join(dir, 'must-not-start');
    const pool = await streams();
    const health = new IsolatedShellExecutor(new ShellExecutor(), { concurrency: 1 }); pools.push(health); await health.start();
    let release!: () => void; let entered = false; let received = 0; let completed = false;
    const gate = new Promise<void>(r => { release = r; });
    const program = `const {once}=require('node:events');(async()=>{for(let i=0;i<32;i++){if(!process.stdout.write(Buffer.alloc(65536,120)))await once(process.stdout,'drain');}require('node:fs').writeFileSync(${JSON.stringify(marker)},'done');})();`;
    const running = pool.exec(command(program), { timeout: 15_000, onData: async chunk => {
      if (!entered) { entered = true; await gate; } received += Buffer.byteLength(chunk);
    } }).then(result => { completed = true; return result; });
    try {
      await until(() => entered); await new Promise(r => setTimeout(r, 100));
      expect(completed).toBe(false); await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(pool.exec(`touch ${shellQuoteArg(sentinel)}`, { onData: () => {} })).rejects.toMatchObject({ code: 'capacity' });
      await expect(access(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await health.exec('echo health-ready', { executionLane: 'observation', timeout: 1000 })).stdout.trim()).toBe('health-ready');
    } finally { release(); }
    expect((await running).exitCode).toBe(0); expect(received).toBe(2 * 1024 * 1024);
    await expect(access(marker)).resolves.toBeUndefined();
  });

  it('实际取消清理子进程后释放流槽并可再次读取', async () => {
    const dir = await directory(); const pidFile = path.join(dir, 'owned-child.pid');
    const pool = await streams(); const ac = new AbortController();
    const running = pool.exec(`sleep 30 & echo $! > ${shellQuoteArg(pidFile)}; wait`, { signal: ac.signal, timeout: 5000, onData: () => {} });
    const rejected = expect(running).rejects.toMatchObject({ code: 'cancelled' });
    await until(() => pool.getStats().active === 1);
    for (let i = 0; i < 100; i++) { try { await access(pidFile); break; } catch { await new Promise(r => setTimeout(r, 10)); } }
    const pid = Number((await readFile(pidFile, 'utf8')).trim()); ac.abort(); await rejected;
    expect((await new ShellExecutor().exec(`ps -o stat= -p ${pid}`)).stdout.trim()).toMatch(/^(Z.*)?$/);
    let data = ''; expect((await pool.exec('echo next-read', { onData: chunk => { data += chunk; } })).exitCode).toBe(0);
    expect(data.trim()).toBe('next-read'); expect(pool.getStats().admitted).toBe(0);
  });

  it('实际启动信号跨块匹配，等待清理且生产注入不由Master启动docker', async () => {
    const dir = await directory(); const trace = path.join(dir, 'parent.json');
    await writeFile(path.join(dir, 'docker'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(trace)},JSON.stringify({ppid:process.ppid,args:process.argv.slice(2)}));process.stdout.write('startup-');setTimeout(()=>process.stdout.write('ready'),40);setInterval(()=>{},1000);\n`, { mode: 0o700 });
    process.env.PATH = `${dir}:${originalPath || ''}`;
    const pool = await streams(); vi.clearAllMocks();
    const container = new ContainerService(new ShellExecutor(), {} as CdsConfig, undefined, undefined, pool, undefined, unitBindMountInspector);
    const progress: string[] = [];
    await reserveStartup();
    const ready = await container.waitForStartupSignal('owned-fixture', 'startup-ready', chunk => { progress.push(chunk); }, 2);
    if (!ready) console.error(JSON.stringify({ scope: 'owned-startup-signal-fixture', progress, stats: pool.getStats(),
      producer: await readFile(trace, 'utf8').catch(() => 'not-started') }));
    expect(ready).toBe(true);
    expect(deploymentPhaseBudget.memorySnapshot().some(item => item.key === 'owned-fixture')).toBe(false);
    const view = JSON.parse(await readFile(trace, 'utf8'));
    expect(view.ppid).not.toBe(process.pid); expect(view.args).toEqual(['logs', '-f', 'owned-fixture']);
    expect(childProcess.spawn).not.toHaveBeenCalled(); expect(pool.getStats().admitted).toBe(0);
  });

  it('匹配后清理未确认不报告就绪', async () => {
    const failed = { exec: async (_command: string, options: { onData: (chunk: string) => void }) => {
      options.onData('ready'); throw Object.assign(new Error('fixture cleanup unknown'), { code: 'cleanup' });
    } } as unknown as ObservationStreamExecutor;
    const container = new ContainerService(new ShellExecutor(), {} as CdsConfig, undefined, undefined, failed, undefined, unitBindMountInspector);
    await reserveStartup();
    expect(await container.waitForStartupSignal('owned-fixture', 'ready')).toBe(false);
    expect(deploymentPhaseBudget.memorySnapshot().some(item => item.key === 'owned-fixture')).toBe(true);
  });

  it('启动信号迟到成功不能退役等待期间替换的同名新预约', async () => {
    let confirm!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { confirm = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const stream = { exec: async (_command: string, options: { onData: (chunk: string) => void }) => {
      options.onData('ready'); entered(); await pending;
      throw Object.assign(new Error('fixture cancelled'), { code: 'cancelled' });
    } } as unknown as ObservationStreamExecutor;
    const container = new ContainerService(new ShellExecutor(), {} as CdsConfig, undefined, undefined, stream, undefined, unitBindMountInspector);
    await reserveStartup();
    const ready = container.waitForStartupSignal('owned-fixture', 'ready');
    await started;
    deploymentPhaseBudget.reserveKnownMemory('owned-fixture', 512, { projectId: 'new-owner' });
    const newer = deploymentPhaseBudget.memorySnapshot().find(item => item.key === 'owned-fixture');
    confirm(); expect(await ready).toBe(true);
    expect(deploymentPhaseBudget.memorySnapshot().find(item => item.key === 'owned-fixture')).toEqual(newer);
  });
});
