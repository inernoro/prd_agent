import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiRequest, apiUrl, shouldPreferCdsPassthrough } from '../../web/src/lib/api';

function setLocationHostname(hostname: string): void {
  vi.stubGlobal('window', { location: { hostname } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('dashboard api url routing', () => {
  it('does not repeat an explicit fetch through a transient or alternate route', async () => {
    setLocationHostname('cds.example.com');
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest('/api/remote-branches?project=p&force=true', { retryTransient: false }))
      .rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 429, 503])('keeps final HTTP %i, diagnostic and request id after an unreadable 503', async status => {
    vi.useFakeTimers();
    setLocationHostname('cds.example.com');
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"terminal"}', { status, headers: { 'x-cds-request-id': 'ac120bd4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const test = expect(apiRequest('/api/branches')).rejects.toMatchObject({
      status, requestId: 'ac120bd4', body: { error: 'terminal' }, transient: false,
    });
    await vi.advanceTimersByTimeAsync(500);
    await test;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not try another endpoint after explicit permission denial', async () => {
    setLocationHostname('localhost');
    const fetchMock = vi.fn(async () => new Response('', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest('/api/branches')).rejects.toMatchObject({ status: 403, transient: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not replay a write after an empty 503', async () => {
    setLocationHostname('cds.example.com');
    const fetchMock = vi.fn(async () => new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest('/api/sample', { method: 'POST' })).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('prefers CDS master passthrough on production-like hosts', () => {
    expect(apiUrl('/api/self-status', 'cds.miduo.org')).toBe('/_cds/api/self-status');
    expect(apiUrl('/api/pending-imports?limit=20', 'preview.example.com')).toBe(
      '/_cds/api/pending-imports?limit=20'
    );
  });

  it('keeps a normal hosted dashboard on its own API when the server opts in', () => {
    vi.stubGlobal('window', { location: { hostname: 'isolated-cds.example.test' }, __CDS_SAME_ORIGIN_API__: true });
    expect(apiUrl('/api/auth/login')).toBe('/api/auth/login');
    expect(shouldPreferCdsPassthrough()).toBe(false);
  });

  it('does not fall back to a parent control plane after an opted-in own API fails', async () => {
    vi.stubGlobal('window', { location: { hostname: 'isolated-cds.example.test' }, __CDS_SAME_ORIGIN_API__: true });
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest('/api/self-status')).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/self-status');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' });
  });

  it('keeps vite dev proxy paths on localhost', () => {
    expect(apiUrl('/api/self-status', 'localhost')).toBe('/api/self-status');
    expect(apiUrl('/api/self-status', '127.0.0.1')).toBe('/api/self-status');
    expect(apiUrl('/api/self-status', '::1')).toBe('/api/self-status');
  });

  it('does not double-prefix passthrough or non-api paths', () => {
    expect(apiUrl('/_cds/api/self-status', 'cds.miduo.org')).toBe('/_cds/api/self-status');
    expect(apiUrl('/assets/app.js', 'cds.miduo.org')).toBe('/assets/app.js');
  });

  it('exposes a deterministic host preference predicate', () => {
    expect(shouldPreferCdsPassthrough('cds.miduo.org')).toBe(true);
    expect(shouldPreferCdsPassthrough('localhost')).toBe(false);
  });

  it('does not retry production passthrough failures against bare /api', async () => {
    setLocationHostname('cds.miduo.org');
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiRequest('/api/pending-imports')).rejects.toMatchObject({ status: 404 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/_cds/api/pending-imports');
  });

  it('keeps the local dev alternate retry for unreadable GET failures', async () => {
    setLocationHostname('localhost');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiRequest('/api/pending-imports')).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/pending-imports');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/_cds/api/pending-imports');
  });
});
