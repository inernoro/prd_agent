import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from '../../web/src/lib/api';
import { observeBrowserFailure, observeTransportFailure, setHealingEndpoint } from '../../web/src/lib/healing-observations';

describe('页面异常的最小化上报', () => {
  const endpoint = '/api/healing/observations';
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('window', { location: { hostname: 'localhost', pathname: '/branches/project-a', search: '?branch=b1&private=secret' } });
    vi.stubGlobal('fetch', fetchMock);
    setHealingEndpoint(endpoint);
  });
  afterEach(() => {
    setHealingEndpoint(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('仅发送分类和项目提示，重复的同一异常不重复上报，拒绝回传地址或异常文本', () => {
    const error = new Error('secret');
    observeBrowserFailure('render', error);
    observeBrowserFailure('script', error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(JSON.parse(init.body)).toEqual({ area: 'branch-detail', code: 'render', projectId: 'project-a' });
    expect(JSON.stringify(init)).not.toMatch(/secret|branch=b1|stack/);
  });

  it('不递归上报，不观察取消、已关联的 HTTP 失败或自愈中心自身', async () => {
    observeBrowserFailure('promise', new DOMException('', 'AbortError'));
    observeTransportFailure(endpoint, new Error('network'));
    fetchMock.mockResolvedValueOnce(new Response('failure', { status: 500, headers: { 'x-cds-request-id': '7111bafc' } }));
    const error = await apiRequest('/api/projects').catch(e => e);
    observeBrowserFailure('promise', error);
    window.location.pathname = '/status';
    window.location.search = '?view=healing';
    observeBrowserFailure('script', new Error('board'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('重试后成功不产生网关失败事件，最终失败只上报一次，上报失败不改变原错误', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const result = apiRequest('/api/projects');
    await vi.advanceTimersByTimeAsync(501);
    await expect(result).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 502 })).mockRejectedValueOnce(new Error('down'));
    await expect(apiRequest('/api/projects', { retryTransient: false })).rejects.toMatchObject({ status: 502 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).code).toBe('gateway');
  });

  it('网络异常即使被页面捕获也上报，不上传查询串，未处理的同一异常只记一次', async () => {
    const error = new TypeError('unreachable');
    fetchMock.mockRejectedValueOnce(error);
    await expect(apiRequest('/api/projects?private=secret')).rejects.toBe(error);
    observeBrowserFailure('promise', error);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      area: 'branch-detail', code: 'network', projectId: 'project-a',
    });
  });

  it('未知异常对象与禁止上报的身份不影响页面', () => {
    expect(() => observeBrowserFailure('promise', { get name() { throw new Error('private'); } })).not.toThrow();
    setHealingEndpoint(null);
    observeBrowserFailure('script', new Error('other'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
