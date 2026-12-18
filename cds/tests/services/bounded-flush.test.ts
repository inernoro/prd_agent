import { describe, expect, it, vi } from 'vitest';
import { waitForSelfUpdateCheckpoint, waitForFlushWithTimeout } from '../../src/services/bounded-flush.js';

describe('waitForFlushWithTimeout', () => {
  it('returns flushed when persistence finishes before the deadline', async () => {
    await expect(waitForFlushWithTimeout(async () => undefined, 50)).resolves.toBe('flushed');
  });

  it('returns failed and reports the error when persistence throws', async () => {
    const errors: unknown[] = [];
    const result = await waitForFlushWithTimeout(async () => {
      throw new Error('mongo unavailable');
    }, 50, (err) => errors.push(err));

    expect(result).toBe('failed');
    expect((errors[0] as Error).message).toBe('mongo unavailable');
  });

  it('returns timeout when persistence hangs so restart paths can continue', async () => {
    const startedAt = Date.now();
    const result = await waitForFlushWithTimeout(async () => {
      await new Promise<void>(() => { /* stuck write-behind queue */ });
    }, 20);

    expect(result).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe('交接准备阶段的状态确认', () => {
  it('超过一秒仍等待原写入，收到确认后立即结束，不重复提交', async () => {
    vi.useFakeTimers();
    try {
      const write = vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 2517)));
      const pending = waitForSelfUpdateCheckpoint(write);
      await vi.advanceTimersByTimeAsync(2517);
      expect(await pending).toBe('flushed');
      expect(write).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('长时间无响应只返回超时，迟到的成功不改写结论', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const pending = waitForSelfUpdateCheckpoint(() => new Promise<void>(resolve => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toBe('timeout');
      finish();
      expect(await pending).toBe('timeout');
    } finally { vi.useRealTimers(); }
  });

  it('实际写入失败时立即报告，不等到超时', async () => {
    const report = vi.fn();
    const failure = new Error('store unavailable');
    expect(await waitForSelfUpdateCheckpoint(async () => { throw failure; }, report)).toBe('failed');
    expect(report).toHaveBeenCalledWith(failure);
  });
});
