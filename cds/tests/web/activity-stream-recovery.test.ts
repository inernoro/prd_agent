import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribeActivityStream } from '../../web/src/lib/activityStream';

const opened: StubSource[] = [];
class StubSource {
  close = vi.fn();
  onerror?: () => void;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { opened.push(this); }
}

function start() {
  const receive = vi.fn();
  const observe = vi.fn(() => ({
    url: '/api/activity-stream?trace=' + (opened.length + 1),
    open: vi.fn(), stop: vi.fn(), error: vi.fn(),
    frame: <T>(_: unknown, read: () => T) => read(),
  }));
  const stop = subscribeActivityStream(observe, event => event.data, receive);
  return { observe, receive, stop };
}

describe('independent branch activity stream', () => {
  beforeEach(() => {
    opened.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('EventSource', StubSource);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('recovers after one reset, discards callbacks from the old source and uses a fresh trace', () => {
    const { observe, receive, stop } = start();
    const first = opened[0];
    first.onopen!();
    const failed = first.onerror!;
    const stale = first.onmessage!;
    failed();
    failed();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(observe.mock.results[0].value.error).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4999);
    expect(opened).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(opened.map(s => s.url)).toEqual(['/api/activity-stream?trace=1', '/api/activity-stream?trace=2']);
    expect(observe).toHaveBeenNthCalledWith(1, 'initial');
    expect(observe).toHaveBeenNthCalledWith(2, 'transport');
    failed();
    stale({ data: 'old' });
    opened[1].onopen!();
    opened[1].onmessage!({ data: 'new' });
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledWith('new');
    stop();
    expect(opened[1].close).toHaveBeenCalledTimes(1);
    expect(observe.mock.results[1].value.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off through quick resets even if the server opens and replays a frame each time', () => {
    const { stop } = start();
    for (const delay of [5000, 10000, 20000, 60000, 60000]) {
      const size = opened.length;
      const source = opened[size - 1];
      source.onopen!();
      source.onmessage!({ data: 'replay' });
      source.onerror!();
      vi.advanceTimersByTime(delay - 1);
      expect(opened).toHaveLength(size);
      vi.advanceTimersByTime(1);
      expect(opened).toHaveLength(size + 1);
    }
    const current = opened[opened.length - 1];
    current.onopen!();
    vi.advanceTimersByTime(125000);
    expect(current.close).not.toHaveBeenCalled();
    current.onerror!();
    vi.advanceTimersByTime(5000);
    expect(opened).toHaveLength(7);
    stop();
  });

  it('drops retries on cleanup, including permission changes and background HTTP/1.1 tabs', () => {
    const { stop } = start();
    const fail = opened[0].onerror!;
    fail();
    stop();
    fail();
    vi.advanceTimersByTime(120000);
    expect(opened).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats synchronous connection failures like resets and releases the retry timer', () => {
    vi.stubGlobal('EventSource', class { constructor() { throw new Error('unavailable'); } });
    const { observe, stop } = start();
    expect(observe.mock.results[0].value.error).toHaveBeenCalledTimes(1);
    vi.stubGlobal('EventSource', StubSource);
    vi.advanceTimersByTime(5000);
    expect(opened).toHaveLength(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes an unanswered handshake before retrying, with no competing sources', () => {
    const { stop, observe } = start();
    vi.advanceTimersByTime(15000);
    expect(opened[0].close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(opened).toHaveLength(2);
    expect(observe).toHaveBeenLastCalledWith('handshake-timeout');
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
