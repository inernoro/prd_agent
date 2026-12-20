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
  const fetch = vi.fn();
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
  it('登录页保持原生导航，慢加载、多标签和权限变更后都只由浮窗校验', async () => {
    vi.useFakeTimers();
    const x = harness();
    for (const page of ['/login', '/login?returnUrl=%2Fquick-creation-agent', '/login']) {
      expect(x.visit(page).response).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3100);
      expect(x.send(check, panel).response).toBeUndefined();
    }
    expect(x.fetch).not.toHaveBeenCalled();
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
