import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetForTests, followBranchConsole, useCdsEvents } from '../../web/src/hooks/useCdsEvents.js';

// Exercise the real store and timers without mounting React.
vi.mock('react', () => ({
  useEffect: () => {},
  useSyncExternalStore: (subscribe: (cb: () => void) => unknown, read: () => unknown) => {
    subscribe(() => {});
    return read();
  },
}));
const opened: Feed[] = [];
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
afterEach(() => {
  _resetForTests();
  opened.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
