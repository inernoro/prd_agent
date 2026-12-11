import { afterEach, describe, expect, it, vi } from 'vitest';
import { canOfferCdsQuickLogin, isCdsHostedLoginReady } from './auth';

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock('@/services/real/apiClient', () => ({ apiRequest }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('CDS hosted login availability', () => {
  it('does not contact CDS unless the MAP deployment opts in', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await isCdsHostedLoginReady(false)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires an enabled registration from the same-origin CDS proxy', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('<html>MAP</html>', { headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockResolvedValueOnce(Response.json({ enabled: true }))
      .mockRejectedValueOnce(new Error('upstream connection failed'));
    vi.stubGlobal('fetch', fetch);

    expect(await isCdsHostedLoginReady(true)).toBe(false);
    expect(await isCdsHostedLoginReady(true)).toBe(false);
    expect(await isCdsHostedLoginReady(true)).toBe(true);
    expect(await isCdsHostedLoginReady(true)).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/_cds/api/hosted-sso/panel/status', expect.objectContaining({
      credentials: 'omit',
      redirect: 'error',
    }));
  });
});

describe('CDS quick login offer', () => {
  const sessionCheckUrl = 'https://cds.example.test/api/hosted-sso/panel/session';

  function prepare(enabled = true, linked = false, authorizedUrl = sessionCheckUrl) {
    apiRequest
      .mockResolvedValueOnce({ success: true, data: { cdsEnabled: enabled } })
      .mockResolvedValueOnce({ success: true, data: { eligible: true, linked, sessionCheckUrl: authorizedUrl } });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('does not make a CDS request on a standalone MAP installation', async () => {
    const fetch = prepare(false);
    expect(await canOfferCdsQuickLogin()).toBe(false);
    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops before the session check when the account is already bound', async () => {
    const fetch = prepare(true, true);
    expect(await canOfferCdsQuickLogin()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not send browser credentials to a URL unconfirmed by MAP', async () => {
    const fetch = prepare(true, false, 'https://other.example.test/api/hosted-sso/panel/session');
    expect(await canOfferCdsQuickLogin()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('uses a valid CDS browser session result (%s)', async (ready) => {
    const fetch = prepare();
    fetch.mockResolvedValueOnce(Response.json({ ready }));
    expect(await canOfferCdsQuickLogin()).toBe(ready);
    expect(fetch).toHaveBeenLastCalledWith(sessionCheckUrl, expect.objectContaining({
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
    }));
  });
});
