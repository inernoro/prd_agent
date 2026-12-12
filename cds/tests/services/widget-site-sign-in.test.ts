import { afterEach, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { buildWidgetScript } from '../../src/widget-script.js';

const projectStatusUrl = '/_cds/api/hosted-sso/panel/status';
const authoritySessionUrl = 'https://cds.example.test/api/hosted-sso/panel/session';
const loginEntry = 'https://map.example.test/api/v1/auth/cds/start';

function client(fetch: typeof globalThis.fetch) {
  vi.useFakeTimers();
  const script = buildWidgetScript('owned', 'main');
  const start = script.indexOf('async function readSiteSignInStatus(');
  const probeStart = start === -1 ? script.indexOf('function checkSiteSignIn(') : start;
  const end = script.indexOf('function probeProjectAccount()', start);
  expect(probeStart).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(probeStart);
  let entry = loginEntry;
  const state = {
    API: '/_cds/api', authEntry: () => entry, root: { isConnected: true },
    siteLoginEntry: '', siteSignInCheck: 0, siteSignInPending: false, siteSignInRefresh: false, siteSignInEnabled: false,
    fetch, setTimeout, AbortSignal, render: vi.fn(),
    checkSiteSignIn: (_force?: boolean) => Promise.resolve(),
  };
  vm.runInNewContext(script.slice(probeStart, end), state);
  return { state, setEntry: (next: string) => { entry = next; } };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it('recovers both checks on the first page and does not duplicate an in-flight check', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce(Response.json({ ready: true }));
  const { state } = client(fetch);

  const initialCheck = state.checkSiteSignIn();
  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();
  await initialCheck;

  expect(fetch.mock.calls.map(([url, init]) => [url, init?.credentials])).toEqual([
    [projectStatusUrl, 'omit'], [projectStatusUrl, 'omit'],
    [authoritySessionUrl, 'include'], [authoritySessionUrl, 'include'],
  ]);
  expect(new Set(fetch.mock.calls.map(([, init]) => init?.signal)).size).toBe(4);
  expect(state.siteSignInEnabled).toBe(true);
  expect(state.render).toHaveBeenCalledOnce();
});

it.each([false, true])('coalesces focus events and ignores a stale ready=%s result', async (stale) => {
  let finish!: (result: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const site = () => Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(site()).mockReturnValueOnce(pending)
    .mockResolvedValueOnce(site()).mockResolvedValueOnce(Response.json({ ready: !stale }));
  const { state } = client(fetch);

  const first = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
  await state.checkSiteSignIn(true);
  await state.checkSiteSignIn(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  finish(Response.json({ ready: stale }));
  await first;

  expect(fetch).toHaveBeenCalledTimes(4);
  expect(state.siteSignInEnabled).toBe(!stale);
  expect(state.render).toHaveBeenCalledTimes(stale ? 0 : 1);
});

it('hides the action when CDS explicitly reports no eligible session', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: false }));
  const { state } = client(fetch);

  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();

  expect(fetch).toHaveBeenCalledTimes(2);
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.render).not.toHaveBeenCalled();
});

it('discards delayed results and stops retries after leaving the login page', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 503 }));
  const { state, setEntry } = client(fetch);
  const initialCheck = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  setEntry('');
  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();
  await initialCheck;

  expect(fetch).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.render).not.toHaveBeenCalled();
});
