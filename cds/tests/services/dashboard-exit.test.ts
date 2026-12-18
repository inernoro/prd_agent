import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleDashboardExit } from '../../src/services/dashboard-handoff.js';

afterEach(() => { vi.useRealTimers(); });

function pending() {
  let ready!: () => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });
  const drain = vi.fn((exit: () => void, _extra?: number) => exit());
  return { ready, handoff: Object.assign(drain, { listening }) };
}

function fixture(parked = true, remaining = 980) {
  vi.useFakeTimers();
  const response = new EventEmitter() as ServerResponse;
  const { ready, handoff } = pending();
  const exit = vi.fn();
  const retained = scheduleDashboardExit(parked ? handoff : undefined, Date.now() + remaining, response, exit);
  return { response, ready, handoff, exit, retained };
}

describe('计划内主控退出', () => {
  it.each(['listening','finish','retained'] as const)('最后收到 %s 才允许提前排空，保留原响应的完整宽限期', async last => {
    const { response, ready, handoff, exit, retained } = fixture();
    const marks = { listening: ready, finish: () => response.emit('finish'), retained };
    for (const [k, fn] of Object.entries(marks)) if (k !== last) fn();
    await vi.advanceTimersByTimeAsync(120);
    expect(exit).not.toHaveBeenCalled();
    marks[last]();
    await vi.advanceTimersByTimeAsync(2);
    expect(exit).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledOnce();
    expect(handoff.mock.calls[0][1]).toBeGreaterThanOrEqual(858);
    retained();
    await vi.advanceTimersByTimeAsync(1000);
    expect(exit).toHaveBeenCalledOnce();
    expect(response.listenerCount('finish')).toBe(0);
  });

  it.each(['no-holder', 'no-ready', 'aborted', 'no-receipt'] as const)('缺少证据时只走原截止时间 %s', async mode => {
    const { response, ready, handoff, exit, retained } = fixture(mode !== 'no-holder');
    if (mode !== 'no-ready') ready();
    response.emit(mode === 'aborted' ? 'close' : 'finish');
    if (mode !== 'no-receipt') retained();
    await vi.advanceTimersByTimeAsync(979);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledTimes(mode === 'no-holder' ? 0 : 1);
    expect(response.listenerCount('finish')).toBe(0);
    retained();
    ready();
    response.emit('finish');
    await vi.advanceTimersByTimeAsync(10);
    expect(exit).toHaveBeenCalledOnce();
  });

  it('同一个 finish 上后注册的请求记账先于退出', async () => {
    const { response, ready, exit, retained } = fixture();
    const recorded = vi.fn();
    response.once('finish', () => { expect(exit).not.toHaveBeenCalled(); recorded(); });
    ready();
    retained();
    await vi.advanceTimersByTimeAsync(1);
    response.emit('finish');
    await vi.advanceTimersByTimeAsync(2);
    expect(recorded).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it('最后保存用完预算时仍让调用者先结束 SSE，截止时间不受迟到回执影响', async () => {
    const { response, ready, exit, handoff, retained } = fixture(true, -10);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledOnce();
    response.emit('finish');
    ready();
    retained();
    await vi.advanceTimersByTimeAsync(1000);
    expect(exit).toHaveBeenCalledOnce();
  });
});
