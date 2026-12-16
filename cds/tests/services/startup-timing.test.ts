import { EventEmitter } from 'node:events';
import type { Server, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { logStartupStage, restoreWithPools, startupTimingSnapshot, watchFirstDashboardRequest } from '../../src/services/startup-timing.js';

it('保留本进程第一次监听的计时，采样只读且不向诊断写入命令和上下文', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    logStartupStage('dashboard-listening', performance.now() - 23);
    const original = startupTimingSnapshot()['dashboard-listening'];
    expect(Object.keys(original).sort()).toEqual(['durationMs', 'sinceProcessStartMs']);
    expect(original.durationMs).toBeGreaterThanOrEqual(23);
    const sampled = startupTimingSnapshot();
    sampled['dashboard-listening'].durationMs = -1;
    logStartupStage('dashboard-listening', performance.now() - 120);
    expect(startupTimingSnapshot()['dashboard-listening']).toEqual(original);
  } finally { log.mockRestore(); }
});

it.each(['pools', 'storage'] as const)('拆分存储与观测池在首个异步等待处重叠，先结束 %s 仍不接管', async (first) => {
  const calls: string[] = [];
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const pending = { pools: barrier(), storage: barrier() };
  const boot = restoreWithPools({
    poolsStartedAt: performance.now(), splitMongo: true,
    warm: () => { calls.push('pools'); return pending.pools.promise; },
    restore: () => { calls.push('storage'); return pending.storage.promise.then(() => 'instance'); },
  }).then(id => calls.push('ready:' + id));
  expect(calls).toEqual(['pools', 'storage']);
  pending[first].resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(calls).not.toContain('ready');
  pending[first === 'pools' ? 'storage' : 'pools'].resolve();
  await boot;
  expect(calls).toEqual(['pools', 'storage', 'ready:instance']);
});

it('已读出持久化身份但观测池启动异常时，不发布身份和恢复预留', async () => {
  const publish = vi.fn();
  const restoreReservations = vi.fn();
  const restore = vi.fn(async () => 'durable-instance');
  const boot = restoreWithPools({
    poolsStartedAt: performance.now(), splitMongo: true, restore,
    warm: async () => { await Promise.resolve(); throw new Error('worker failed'); },
  }).then(id => { publish(id); restoreReservations(); });
  await expect(boot).rejects.toThrow('worker failed');
  expect(restore).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  expect(restoreReservations).not.toHaveBeenCalled();
});

it('文件存储仍在预热后读取，恢复失败不能接管', async () => {
  const calls: string[] = [];
  const restore = async () => { calls.push('restore'); throw new Error('failed to load'); };
  const boot = restoreWithPools({
    poolsStartedAt: performance.now(), splitMongo: false,
    warm: async () => { await Promise.resolve(); calls.push('warmed'); }, restore,
  });
  await expect(boot).rejects.toThrow('failed to load');
  expect(calls).toEqual(['warmed', 'restore']);
  await expect(restoreWithPools({
    poolsStartedAt: performance.now(), splitMongo: true, warm: async () => {}, restore,
  })).rejects.toThrow('failed to load');
});

it.each(['finish', 'close'])('接管后仅计第一笔请求，区分写回和提前断开 %s', (event) => {
  const server = new EventEmitter() as Server;
  const res = new EventEmitter() as ServerResponse;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stages = () => log.mock.calls.map(([msg]) => JSON.parse(String(msg).slice('[startup-timing] '.length)));
  try {
    server.on('request', (_req, response) => { response.emit(event); response.emit('close'); });
    watchFirstDashboardRequest(server, Date.now() - 1600);
    server.emit('request', { url: '/private-data' }, res);
    server.emit('request', {}, res);
    expect(stages().map(s => s.stage)).toEqual([
      'dashboard-park-to-adoption', 'dashboard-first-request',
      event === 'finish' ? 'dashboard-first-finish' : 'dashboard-first-abort',
    ]);
    expect(stages()[0].durationMs).toBeGreaterThanOrEqual(1599);
    expect(JSON.stringify(stages())).not.toContain('private-data');
    expect(server.listenerCount('request')).toBe(1);
    expect(res.listenerCount('finish') + res.listenerCount('close')).toBe(0);
  } finally { log.mockRestore(); }
});

it('交接时刻不可靠时仅略过跨进程时差，仍可接收请求', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const since of [undefined, NaN, 0, Date.now() + 60_000, Date.now() - 60_000]) {
      const server = new EventEmitter() as Server;
      watchFirstDashboardRequest(server, since);
      expect(server.listenerCount('request')).toBe(1);
    }
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

it('预读等待工作池就绪，与分片恢复重叠，接管必须等两份结果', async () => {
  const order: string[] = [];
  let releasePool!: () => void;
  let releaseState!: () => void;
  let releaseHistory!: () => void;
  const pool = new Promise<void>(resolve => { releasePool = resolve; });
  const state = new Promise<void>(resolve => { releaseState = resolve; });
  const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  const boot = restoreWithPools({
    poolsStartedAt: performance.now(), splitMongo: true,
    warm: () => pool,
    restore: async () => { order.push('restore'); await state; return 'durable'; },
    prefetchAfterWarm: async () => { order.push('history'); await history; },
  });
  const accepted = vi.fn();
  void boot.then(accepted);
  expect(order).toEqual(['restore']);
  releasePool();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(order).toEqual(['restore', 'history']);
  releaseState();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(accepted).not.toHaveBeenCalled();
  releaseHistory();
  await expect(boot).resolves.toBe('durable');
  expect(accepted).toHaveBeenCalledWith('durable');
});

it('非分片启动不提前读取历史，预热失败也不预读', async () => {
  const prefetchAfterWarm = vi.fn(async () => {});
  const input = { poolsStartedAt: performance.now(), prefetchAfterWarm, restore: async () => 'saved' };
  await expect(restoreWithPools({ ...input, splitMongo: false, warm: async () => {} })).resolves.toBe('saved');
  await expect(restoreWithPools({ ...input, splitMongo: true, warm: async () => { throw Error('pools'); } })).rejects.toThrow('pools');
  expect(prefetchAfterWarm).not.toHaveBeenCalled();
});
