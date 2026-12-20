// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const origin = 'https://map-login-parallel-codex-prd-agent.miduo.org';
const check = 'https://cds.miduo.org/api/hosted-sso/panel/session?bindingCheck=live';
const sw = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const navigation = { mode: 'navigate', destination: 'document' };
const panel = { mode: 'cors', credentials: 'include', cache: 'no-store', redirect: 'error', destination: '' };

function harness(site = origin, saveData = false) {
  const handlers: Array<(event: object) => void> = [];
  const fetch = vi.fn((_request: unknown, _init?: RequestInit) => Promise.resolve(new Response('page')));
  const cacheOpen = vi.fn(async () => ({ keys: async () => [], put: vi.fn() }));
  runInNewContext(sw, {
    self: {
      location: { origin: site }, navigator: { connection: { saveData } },
      addEventListener: (name: string, cb: (event: object) => void) => { if (name === 'fetch') handlers.push(cb); },
    },
    fetch, URL, setTimeout, clearTimeout, AbortController, Response, caches: { open: cacheOpen },
  });

  function send(url: string, params: Record<string, unknown>) {
    const request = { url, headers: new Headers(), method: 'GET', signal: new AbortController().signal, ...params };
    const respondWith = vi.fn<(value: Promise<Response>) => void>();
    for (const handle of handlers) handle({ request, respondWith });
    return { request, response: respondWith.mock.calls[0]?.[0] };
  }
  return {
    fetch, cacheOpen, send,
    visit: (path = '/login', overrides = {}) => send(site + path, { ...navigation, ...overrides }),
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('MAP 预览导航', () => {
  it('慢导航、并发标签和撤权后刷新均不抢跑、拦截或复用浮窗校验', async () => {
    vi.useFakeTimers();
    const x = harness();
    let deliver!: (r: Response) => void;
    x.fetch.mockReturnValueOnce(new Promise(resolve => { deliver = resolve; }));
    const slow = x.visit('/login?returnUrl=%2Fquick-creation-agent');
    await vi.advanceTimersByTimeAsync(3100);
    const page = new Response('real', { headers: { 'Content-Security-Policy': "default-src 'self'" } });
    const denied = new Response('denied', { status: 403 });
    x.fetch.mockResolvedValueOnce(denied);
    expect(await x.visit().response).toBe(denied);
    expect(x.send(check, panel).response).toBeUndefined();
    deliver(page);
    expect(await slow.response).toBe(page);
    expect(x.send(check, panel).response).toBeUndefined();
    const redirect = Response.redirect(origin + '/login', 302);
    x.fetch.mockResolvedValueOnce(redirect);
    expect(await x.visit().response).toBe(redirect);
    expect(x.send(check, panel).response).toBeUndefined();
    expect(x.fetch.mock.calls.map(([req]) => (req as Request).url)).toEqual([
      slow.request.url, origin + '/login', origin + '/login',
    ]);
    expect(x.cacheOpen).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('其他主机、非登录页、回调、框架、预取与节流模式不产生额外请求', () => {
    expect(harness('https://other.example').visit().response).toBeUndefined();
    expect(harness(origin, true).visit().response).toBeUndefined();
    const x = harness();
    for (const url of ['/', '/app', '/login/callback', '/login?code=test', '/login?returnUrl=%2F%2Fother.example',
      '/login?returnUrl=%2Fapi%2Fprivate', '/login?returnUrl=%2F%5Cother', '/login?returnUrl=%2F&state=test']) {
      expect(x.visit(url).response).toBeUndefined();
    }
    for (const overrides of [{ method: 'POST' }, { destination: 'iframe' }, { signal: AbortSignal.abort() },
      { headers: new Headers({ 'sec-purpose': 'prefetch' }) }, { headers: new Headers({ 'save-data': 'on' }) }]) {
      expect(x.visit('/login', overrides).response).toBeUndefined();
    }
    expect(x.send(origin + '/assets/app.js', { destination: 'script' }).response).toBeUndefined();
    expect(x.fetch).not.toHaveBeenCalled();
  });

  it.each(['empty', 'offline', 'timeout', 'no-content'])('空文档或网络中断只提供无表单的手动恢复 %s', async kind => {
    vi.useFakeTimers();
    const x = harness();
    if (kind === 'offline') x.fetch.mockRejectedValueOnce(new Error('private'));
    if (kind === 'empty') x.fetch.mockResolvedValueOnce(new Response('', { headers: { 'Content-Length': '0' } }));
    if (kind === 'no-content') x.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    if (kind === 'timeout') x.fetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('private')));
    }));
    const visit = x.visit('/login?returnUrl=%2Fprivate');
    await vi.advanceTimersByTimeAsync(8100);
    const res = await visit.response;
    expect(res?.status).toBe(503);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(res?.headers.get('content-security-policy')).toContain("default-src 'none'");
    const markup = await res?.text();
    expect(markup).toContain('重新打开');
    expect(markup).not.toMatch(/private|<input|<script|<form|refresh|一键登录/);
    expect(x.fetch).toHaveBeenCalledOnce();
    expect(x.cacheOpen).not.toHaveBeenCalled();
  });

  it('取消导航中止请求，不以错误页替换', async () => {
    const x = harness();
    const controller = new AbortController();
    x.fetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error()));
    }));
    const visit = x.visit('/login', { signal: controller.signal });
    controller.abort();
    expect((await visit.response)?.type).toBe('error');
    expect(x.fetch).toHaveBeenCalledOnce();
  });

  it('原有分享收件箱仍单独处理 POST', async () => {
    const x = harness();
    const redirect = vi.spyOn(Response, 'redirect').mockReturnValue(new Response(null, { status: 303 }));
    await x.send(origin + '/share-defect', { method: 'POST', formData: async () => new FormData() }).response;
    expect(x.cacheOpen).toHaveBeenCalledOnce();
    expect(redirect).toHaveBeenCalledWith('/defect-agent?action=submit&shared=1', 303);
    expect(x.fetch).not.toHaveBeenCalled();
  });
});

async function boot(url = origin + '/login', frame = false) {
  const { window } = new JSDOM(html, { url, pretendToBeVisual: true });
  const { document, MutationObserver, HTMLScriptElement, location, navigator } = window;
  const script = document.querySelector('script')!.textContent!;
  runInNewContext(script, { window: frame ? { top: window } : window, location, navigator, document,
    MutationObserver, HTMLScriptElement, setTimeout, clearTimeout });
  document.head.append(document.createComment('end'));
  document.body.append(document.createComment('end'));
  await Promise.resolve();
  return { window, document };
}

describe('MAP 登录首屏', () => {
  it('只在预览登录页等待挂载，字库异步就绪，挂载后移除全部占位与计时器', async () => {
    vi.useFakeTimers();
    const { window, document } = await boot(origin + '/login?returnUrl=%2Fapp');
    expect(document.querySelector('link[href="https://cds.miduo.org"]')?.getAttribute('rel')).toBe('preconnect');
    expect(document.querySelector('[role=status]')?.textContent).toContain('正在打开');
    expect(document.querySelector('#login-boot button, #login-boot input')).toBeNull();
    const font = document.querySelector<HTMLLinkElement>('#map-fonts')!;
    expect(font.media).toBe('print');
    font.dispatchEvent(new window.Event('load'));
    expect(font.media).toBe('all');
    document.querySelector('#root')!.append(document.createElement('main'));
    await Promise.resolve();
    expect(document.querySelector('#login-boot, [data-login-boot]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    window.close();
  });

  it.each(['error', 'timeout'])('主资源加载失败可手动重试，迟到的真实页面仍可接管 %s', async kind => {
    vi.useFakeTimers();
    const { window, document } = await boot();
    const retry = document.querySelector<HTMLAnchorElement>('#login-boot a')!;
    expect(retry.hidden).toBe(true);
    if (kind === 'error') document.querySelector('script[type=module]')!.dispatchEvent(new window.Event('error'));
    else await vi.advanceTimersByTimeAsync(6600);
    expect(retry.hidden).toBe(false);
    expect(retry.href).toBe(origin + '/login');
    document.querySelector('#root')!.append(document.createElement('main'));
    await Promise.resolve();
    expect(document.querySelector('#login-boot')).toBeNull();
    window.close();
  });

  it('其他入口和嵌套文档不预连接、不挂载、不改字体', async () => {
    for (const [url, frame] of [[origin + '/', false], ['https://other.example/login', false],
      [origin + '/login', true]] as const) {
      const { window, document } = await boot(url, frame);
      expect(document.querySelector('#login-boot, [data-login-boot], link[href="https://cds.miduo.org"]')).toBeNull();
      expect(document.querySelector<HTMLLinkElement>('#map-fonts')?.media).toBe('');
      window.close();
    }
  });
});
