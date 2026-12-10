import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCdsHostedLoginReady } from './auth';

afterEach(() => vi.unstubAllGlobals());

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
