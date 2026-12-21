import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetForTests, followBranchConsole, useCdsEvents } from '../../web/src/hooks/useCdsEvents.js';

// Exercise the real store and timers without mounting React.
vi.mock('react', () => ({
  useEffect: (effect: () => unknown) => effect(),
  useSyncExternalStore: (subscribe: (cb: () => void) => unknown, read: () => unknown) => {
    subscribed.push(subscribe(() => {}) as () => void);
    return read();
  },
}));
const opened: Feed[] = [];
const subscribed: Array<() => void> = [];
class Feed extends EventTarget {
  close = vi.fn();
  onerror?: () => void;
  constructor(public url = 'branch') {
    super();
    if (url !== 'branch') opened.push(this);
  }
  send(type: string, data: unknown = {}, event = 'cds.global') {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify({ type, ts: 'now', data }) }));
  }
}
const snapshot = { currentBranch: 'main', headSha: '123' };

beforeEach(() => {
  vi.useFakeTimers();
  const location = { origin: 'http://localhost', hostname: 'localhost', search: '' };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location, setTimeout, clearTimeout }));
  vi.stubGlobal('location', location);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('EventSource', Feed);
  useCdsEvents();
  expect(opened.map(es => es.url)).toEqual(['/api/cds-events']);
});
it('does not subscribe to instance events or expose the previous owner snapshot for project members', () => {
  opened[0].send('self.status', snapshot);
  expect(useCdsEvents(false)).toMatchObject({ snapshot: null, effectiveConnection: 'idle' });
  _resetForTests();
  opened.length = 0;
  useCdsEvents(false);
  expect(opened).toHaveLength(0);
});

afterEach(() => {
  _resetForTests();
  opened.length = 0;
  subscribed.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps one retry deadline across route changes, remounts and new listeners', () => {
  opened[0].onerror?.();
  const delay = vi.getTimerCount();
  expect(delay).toBe(1);
  const firstRetry = useCdsEvents().nextReconnectAt;
  expect(firstRetry).toBeTruthy();
  expect(opened).toHaveLength(1);
  for (const remove of subscribed.splice(0)) remove();
  expect(useCdsEvents().nextReconnectAt).toBe(firstRetry);
  expect(opened).toHaveLength(1);
  vi.advanceTimersByTime(4000);
  expect(opened).toHaveLength(1);
  vi.advanceTimersByTime(2000);
  expect(opened).toHaveLength(2);
  opened[1].onerror?.();
  for (const remove of subscribed.splice(0)) remove();
  useCdsEvents();
  vi.advanceTimersByTime(8000);
  expect(opened).toHaveLength(2);
  vi.advanceTimersByTime(4000);
  expect(opened).toHaveLength(3);
});

it('closes a live feed on pagehide and resumes exactly once on a cached page return', () => {
  opened[0].send('self.status', snapshot, 'self.status');
  window.dispatchEvent(new Event('pagehide'));
  expect(opened[0].close).toHaveBeenCalledTimes(1);
  opened[0].onerror?.();
  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
  vi.advanceTimersByTime(120_000);
  expect(opened).toHaveLength(1);
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('pageshow'));
  expect(opened).toHaveLength(2);
  opened[0].send('self.status', { ...snapshot, headSha: 'stale' }, 'self.status');
  expect(useCdsEvents().snapshot).toEqual(snapshot);
  opened[1].send('self.status', { ...snapshot, headSha: 'new' }, 'self.status');
  expect(useCdsEvents().snapshot?.headSha).toBe('new');
});

it('cancels retries when leaving, without turning a real online event into a second timer', () => {
  opened[0].onerror?.();
  window.dispatchEvent(new Event('pagehide'));
  vi.advanceTimersByTime(100_000);
  expect(opened).toHaveLength(1);
  window.dispatchEvent(new Event('pageshow'));
  opened[1].onerror?.();
  window.dispatchEvent(new Event('online'));
  expect(opened).toHaveLength(3);
  opened[2].send('self.status', snapshot, 'self.status');
  vi.advanceTimersByTime(10_000);
  expect(opened).toHaveLength(3);
});

it('leaves branch sockets to their owner and waits for pageshow when they return the console', () => {
  const branch = new Feed();
  const release = followBranchConsole(branch as unknown as EventSource, vi.fn());
  branch.send('self.status', snapshot);
  window.dispatchEvent(new Event('pagehide'));
  release();
  expect(branch.close).not.toHaveBeenCalled();
  expect(opened).toHaveLength(1);
  window.dispatchEvent(new Event('pageshow'));
  expect(opened).toHaveLength(2);
});

it('keeps the dedicated feed for old servers, malformed frames and unconfirmed handoffs', () => {
  const branch = new Feed();
  const release = followBranchConsole(branch as unknown as EventSource, vi.fn());
  branch.dispatchEvent(new MessageEvent('cds.global', { data: '{' }));
  branch.send('heartbeat');
  branch.send('self.status', { headSha: 'partial' });
  branch.send('operator.request.created', { requestId: 'premature' });
  expect(useCdsEvents().lastOperatorRequestEvent).toBeNull();
  opened[0].send('self.status', snapshot, 'self.status');
  expect(useCdsEvents().connection).toBe('connected');
  release();
  branch.send('self.status', snapshot);
  expect(opened[0].close).not.toHaveBeenCalled();
  expect(opened).toHaveLength(1);
});

it('delivers the owner inbox on the borrowed stream and hands it back exactly once', () => {
  const branch = new Feed();
  const release = followBranchConsole(branch as unknown as EventSource, vi.fn());
  branch.send('self.status', snapshot);
  expect(opened[0].close).toHaveBeenCalledOnce();
  branch.send('operator.request.created', { requestId: 'one' });
  branch.send('notice.created', { id: 'two' });
  opened[0].send('operator.request.created', { requestId: 'stale' }, 'operator.request.created');
  opened[0].onerror?.();
  expect(useCdsEvents()).toMatchObject({
    connection: 'connected', snapshot, lastOperatorRequestEvent: { requestId: 'one' }, lastNoticeEvent: { id: 'two' },
  });
  release();
  release();
  expect(branch.close).not.toHaveBeenCalled();
  expect(opened).toHaveLength(2);
  opened[1].send('self.status', snapshot, 'self.status');
  branch.send('self.status', { ...snapshot, headSha: 'stale' });
  expect(useCdsEvents().snapshot).toEqual(snapshot);
});

it('cancels pending dedicated retries and falls back when forwarded heartbeats stop', () => {
  opened[0].onerror?.();
  const branch = new Feed();
  const silent = vi.fn(() => release());
  const release = followBranchConsole(branch as unknown as EventSource, silent);
  branch.send('self.status', snapshot);
  vi.advanceTimersByTime(45_000);
  branch.send('heartbeat');
  vi.advanceTimersByTime(59_999);
  expect(opened).toHaveLength(1);
  expect(silent).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(silent).toHaveBeenCalledOnce();
  expect(opened).toHaveLength(2);
});
