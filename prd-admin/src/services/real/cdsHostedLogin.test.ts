import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from './apiClient';
import { getSsoOptionsReal, isCdsHostedLoginReady } from './auth';
import { fail, ok } from '@/types/api';

vi.mock('./apiClient', () => ({ apiRequest: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(apiRequest).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('CDS hosted login availability', () => {
  it('does not contact CDS unless the MAP deployment opts in', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await isCdsHostedLoginReady(false)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['SERVER_UNAVAILABLE', 'INVALID_FORMAT'])('recovers login options after %s on the first visit', async (code) => {
    const options = ok({ items: [], passwordLoginDisabled: false, cdsEnabled: true });
    vi.mocked(apiRequest).mockResolvedValueOnce(fail(code, '暂时不可用')).mockResolvedValueOnce(options);

    const result = getSsoOptionsReal();
    await vi.runAllTimersAsync();

    expect(await result).toEqual(options);
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it('recovers the configured preview after a timeout and a temporary gateway failure', async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ enabled: true }));
    vi.stubGlobal('fetch', fetch);

    const result = isCdsHostedLoginReady(true);
    await vi.runAllTimersAsync();

    expect(await result).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith('/_cds/api/hosted-sso/panel/status', expect.objectContaining({
      credentials: 'omit',
      redirect: 'error',
    }));
  });

  it.each([
    { status: 200, enabled: false },
    { status: 403, enabled: false },
  ])('respects an explicit denial without retries ($status)', async ({ status, enabled }) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ enabled }, { status }));
    vi.stubGlobal('fetch', fetch);

    expect(await isCdsHostedLoginReady(true)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the entry hidden if every response is a fallback HTML page', async () => {
    const fetch = vi.fn().mockImplementation(async () =>
      new Response('<html>MAP</html>', { headers: { 'Content-Type': 'text/html' } }));
    vi.stubGlobal('fetch', fetch);

    const result = isCdsHostedLoginReady(true);
    await vi.runAllTimersAsync();

    expect(await result).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
