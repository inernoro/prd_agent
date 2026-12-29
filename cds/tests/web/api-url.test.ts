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

describe('项目和分支列表首次读取遇到非结构化网关响应', () => {
  const branch = '/api/branches?project=team-1&view=cards&live=false&fresh=0&archives=rows';
  const opaque = (status: number) => new Response('Service Temporarily Unavailable'.padEnd(100), {
    status, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });

  it('只有最终成功的卡片响应可交出快照标记，重试前的网关和拒绝响应都不可用', async () => {
    setLocationHostname('cds.example.com');
    const key = 'X-CDS-Cards-Snapshot';
    const failed = opaque(503);
    failed.headers.set(key, 'obsolete');
    const request = vi.fn().mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(new Response('{"branches":[]}', { headers: { [key]: 'latest' } }))
      .mockResolvedValueOnce(new Response('{"error":"denied"}', { status: 403, headers: { [key]: 'rejected' } }));
    vi.stubGlobal('fetch', request);
    const seen: Array<string | null> = [];
    const options = { onSuccessHeaders: (headers: Headers) => { seen.push(headers.get(key)); } };
    await expect(apiRequest(branch, options)).resolves.toEqual({ branches: [] });
    await expect(apiRequest(branch, options)).rejects.toMatchObject({ status: 403 });
    expect(seen).toEqual(['latest']);
  });

  it.each([
    [branch, 503], ['/api/projects/team-1?view=branch-list', 502], ['/api/projects?view=cards', 504],
    ['/api/projects/team-1?view=branch-list&projection=header', 504],
  ] as const)('只在原地址重读一次 %s (%i)', async (path, status) => {
    setLocationHostname('cds.example.com');
    const request = vi.fn().mockResolvedValueOnce(opaque(status)).mockResolvedValueOnce(new Response('{"ok":true}'));
    vi.stubGlobal('fetch', request);
    await expect(apiRequest(path)).resolves.toEqual({ ok: true });
    expect(request.mock.calls.map(([url]) => url)).toEqual([apiUrl(path), apiUrl(path)]);
  });

  it('第二次拒绝不再回退，保留最终请求号和诊断', async () => {
    setLocationHostname('localhost');
    const request = vi.fn().mockResolvedValueOnce(opaque(503))
      .mockResolvedValueOnce(new Response('{"error":"denied"}', { status: 403, headers: { 'x-cds-request-id': 'ed117cab' } }));
    vi.stubGlobal('fetch', request);
    await expect(apiRequest(branch)).rejects.toMatchObject({
      status: 403, requestId: 'ed117cab', body: { error: 'denied' }, transient: false,
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([branch, branch]);
  });

  it('重读之前已取消则不再发送', async () => {
    setLocationHostname('cds.example.com');
    const signal = new AbortController();
    const request = vi.fn(async () => opaque(503));
    vi.stubGlobal('fetch', request);
    const read = apiRequest(branch, { signal: signal.signal });
    signal.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('持续失败只读两次，子实例不切换来源', async () => {
    vi.stubGlobal('window', { location: { hostname: 'cds.example.com' }, __CDS_PREVIEW_INSTANCE__: true });
    const request = vi.fn(async (_url: string) => opaque(503));
    vi.stubGlobal('fetch', request);
    await expect(apiRequest(branch)).rejects.toMatchObject({ status: 503 });
    expect(request.mock.calls.map(([url]) => url)).toEqual([branch, branch]);
  });

  it.each([
    [branch, { retryTransient: false }], [branch, { method: 'POST' }], [branch.replace('fresh=0', 'fresh=1'), {}],
    ['/api/projects/team-1?view=branch-list&projection=header&live=true', {}],
    ['/api/projects/team-1?view=branch-list&projection=other', {}],
    [branch.replace('live=false', 'live=true'), {}], [branch + '&force=true', {}], ['/api/remote-branches?project=team-1', {}],
  ] as const)('不扩展到副作用或显式禁用的请求 %s %j', async (path, options) => {
    setLocationHostname('cds.example.com');
    const request = vi.fn(async () => opaque(503));
    vi.stubGlobal('fetch', request);
    await expect(apiRequest(path, options)).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'login', {}], [403, 'denied', {}], [429, 'busy', {}], [429, '', {}],
    [503, '', { 'Retry-After': '30' }], [503, 'busy', { 'Retry-After': '30' }],
    [503, 'busy', { 'x-cds-request-id': 'ae160c9b' }],
    [503, '{"error":"self_update_draining"}', { 'Content-Type': 'application/json' }],
  ] as const)('保留业务错误和明确等待，HTTP %i %s %j', async (status, body, headers) => {
    setLocationHostname('localhost');
    const request = vi.fn(async () => new Response(body, { status, headers }));
    vi.stubGlobal('fetch', request);
    await expect(apiRequest(branch)).rejects.toMatchObject({ status });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
