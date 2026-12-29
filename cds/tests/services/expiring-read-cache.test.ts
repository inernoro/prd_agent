import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExpiringReadCache } from '../../src/services/expiring-read-cache.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('退出项目不再访问，到期仍主动释放结果和唯一计时器', () => {
  const reads = new ExpiringReadCache<{ rows: number[] }>(1_000, 32);
  for (let i = 0; i < 32; i++) reads.set(String(i), { rows: [i] });
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1_000);
  expect(reads.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('上一份到期不会误删续写结果，写入超限时先释放最早的一份', () => {
  const reads = new ExpiringReadCache<string>(5_000, 2);
  reads.set('a', 'old');
  vi.advanceTimersByTime(500);
  reads.set('b', 'b');
  reads.set('a', 'new');
  reads.set('c', 'c');
  expect(reads.size).toBe(2);
  expect(reads.get('b')).toBeUndefined();
  vi.advanceTimersByTime(4_500);
  expect(reads.get('a')).toBe('new');
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(500);
  expect(reads.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('计时器被主线程延误也不能返回过期结果，关闭与失效都释放引用', () => {
  const reads = new ExpiringReadCache<string>(100, 4);
  reads.set('before', 'v');
  vi.setSystemTime(Date.now() + 100);
  expect(reads.get('before')).toBeUndefined();
  expect(reads.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  reads.set('write', 'v');
  reads.delete('write');
  expect(reads.get('write')).toBeUndefined();
  reads.set('again', 'v');
  reads.clear();
  expect(vi.getTimerCount()).toBe(0);
  expect(reads.size).toBe(0);
});

it('到期只释放缓存引用，不会打断仍在等待结果的请求', async () => {
  const reads = new ExpiringReadCache<Promise<number>>(100, 1);
  let finish!: (n: number) => void;
  const work = new Promise<number>(resolve => { finish = resolve; });
  reads.set('key', work);
  const existing = reads.get('key');
  vi.advanceTimersByTime(100);
  expect(reads.size).toBe(0);
  finish(4);
  await expect(existing).resolves.toBe(4);
});

it.each([0, -1, NaN, Infinity])('停用或无效 TTL %s 不保留结果', ms => {
  const reads = new ExpiringReadCache<string>(ms, 1);
  reads.set('bad', 'value');
  expect(reads.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('不同项目的版本比较不混用，最近一次请求结束一分钟后释放', async () => {
  const { ReleaseComparisonReader } = await import('../../src/services/release-comparison.js');
  const root = vi.fn(() => '/repo');
  const reader = new ReleaseComparisonReader(root, undefined, args => args.includes('merge-base') ? 'c'.repeat(40) : 'src/main.ts\0');
  const read = (project: string) => reader.read(project, 'a'.repeat(40), 'b'.repeat(40));
  const first = await read('a');
  expect(await read('a')).toBe(first);
  expect(await read('b')).not.toBe(first);
  expect(root).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(60_000);
  expect(vi.getTimerCount()).toBe(0);
  expect(await read('a')).not.toBe(first);
  expect(root).toHaveBeenCalledTimes(3);
});
