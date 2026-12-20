// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { previewLoginModule } from '../../vite.config';

const origin = 'https://map-login-parallel-codex-prd-agent.miduo.org';
const check = 'https://cds.miduo.org/api/hosted-sso/panel/session?bindingCheck=live';
const sw = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const navigation = { mode: 'navigate', destination: 'document' };
const panel = { mode: 'cors', credentials: 'include', cache: 'no-store', redirect: 'error', destination: '' };

function harness(site = origin, saveData = false) {
  const handlers: Array<(event: object) => void> = [];
  const fetch = vi.fn((_request: unknown, _init?: RequestInit) => Promise.resolve(Response.json({ ready: false })));
  const current = { type: 'window', frameType: 'top-level', visibilityState: 'visible', url: site + '/login' };
  const get = vi.fn(async () => current);
  const cacheOpen = vi.fn(async () => ({ keys: async () => [], put: vi.fn() }));
  const redirect = vi.fn();
  let now = 0;
  runInNewContext(sw, {
    self: {
      location: { origin: site }, navigator: { connection: { saveData } }, clients: { get },
      addEventListener: (name: string, cb: (event: object) => void) => { if (name === 'fetch') handlers.push(cb); },
    },
    performance: { now: () => now }, fetch, URL, setTimeout, clearTimeout, AbortController,
    Response: { redirect, error: Response.error }, caches: { open: cacheOpen },
  });

  function send(url: string, params: Record<string, unknown>, id: string) {
    const request = { url, headers: new Headers(), method: 'GET', signal: new AbortController().signal, ...params };
    const respondWith = vi.fn<(value: Promise<Response>) => void>();
    const waitUntil = vi.fn<(work: Promise<void>) => void>();
    const event = { request, clientId: id, resultingClientId: params.mode === 'navigate' ? id : '', respondWith, waitUntil };
    for (const handle of handlers) handle(event);
    return { request, response: respondWith.mock.calls[0]?.[0], work: waitUntil.mock.calls[0]?.[0] };
  }

  return {
    fetch, current, get, cacheOpen, redirect, send, advance: (ms: number) => { now += ms; },
    visit: (path = '/login', id = 'one', overrides = {}) => send(site + path, { ...navigation, ...overrides }, id),
    read: (id = 'one', overrides = {}) => send(check, { ...panel, ...overrides }, id),
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('MAP 预览原生导航与实时校验', () => {
  it('首次打开、跨页、后台、旧导航、慢启动和新标签不抢跑校验', async () => {
    const x = harness();
    expect(x.visit().response).toBeUndefined();
    expect(x.read().response).toBeUndefined();
    await x.visit('/login?returnUrl=%2Fapp', 'other').work;
    x.current.visibilityState = 'hidden';
    await x.visit('/login', 'new').work;
    x.current.visibilityState = 'visible';
    const stale = x.visit();
    x.advance(100);
    await stale.work;
    x.advance(16000);
    await x.visit().work;
    expect(x.fetch).not.toHaveBeenCalled();
    expect(x.cacheOpen).not.toHaveBeenCalled();
  });

  it.each([{ ready: true, binding: 'linked' }, { ready: false }, { ready: true, binding: 'unbound' },
    { ready: true, binding: 'denied' }])('重开同页只向新文档交付一次原始实时响应 %j', async verdict => {
    const x = harness();
    const result = Response.json(verdict);
    x.fetch.mockResolvedValueOnce(result);
    expect(x.read('previous').response).toBeUndefined();
    const visit = x.visit();
    expect(visit.response).toBeUndefined();
    await visit.work;
    expect(x.fetch).toHaveBeenCalledWith(check, expect.objectContaining({
      credentials: 'include', mode: 'cors', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    }));
    expect(x.read('other').response).toBeUndefined();
    expect(await x.read().response).toBe(result);
    expect(x.read().response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledOnce();
    expect(x.cacheOpen).not.toHaveBeenCalled();
  });

  it('只允许原用户窗口中再次打开的完全相同回跳地址，校验不附带导航参数', async () => {
    const x = harness();
    const path = '/login?returnUrl=%2Fquick-creation-agent';
    x.current.url = origin + path;
    x.read('before');
    await x.visit().work;
    expect(x.fetch).not.toHaveBeenCalled();
    await x.visit(path).work;
    expect(x.fetch.mock.calls[0][0]).toBe(check);
    expect((await x.read().response).status).toBe(200);
  });

  it('只持有当前导航仍在途的请求，同时刷新不会共用结果', async () => {
    const x = harness();
    let finish!: (response: Response) => void;
    x.fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    x.read('before');
    const nav = x.visit();
    await x.visit('/login', 'other').work;
    x.advance(880);
    const claim = x.read();
    expect(x.read('other').response).toBeUndefined();
    const live = Response.json({ ready: true, binding: 'linked' });
    finish(live);
    await nav.work;
    expect(await claim.response).toBe(live);
    expect(x.fetch).toHaveBeenCalledOnce();
  });

  it('未及时领取时立即丢弃且暂停预取，不能放宽任何响应时效限制', async () => {
    vi.useFakeTimers();
    const x = harness();
    x.read('before');
    await x.visit().work;
    x.advance(150);
    vi.advanceTimersByTime(150);
    expect(x.read().response).toBeUndefined();
    await x.visit().work;
    expect(x.fetch).toHaveBeenCalledOnce();
    x.advance(15500);
    x.read('next');
    const pending = x.visit();
    await vi.advanceTimersByTimeAsync(0);
    await pending.work;
    const claim = x.read();
    x.advance(151);
    await claim.response;
    expect(x.fetch).toHaveBeenLastCalledWith(claim.request);
  });

  it('后台计时器延迟也不能超过导航的绝对时限', async () => {
    const x = harness();
    x.read('before');
    await x.visit().work;
    x.advance(1501);
    const claim = x.read();
    await claim.response;
    expect(x.fetch).toHaveBeenLastCalledWith(claim.request);
  });

  it.each([{ visibilityState: 'hidden' }, { url: origin + '/other' }, { frameType: 'nested' }])(
    '目标文档变化时必须重新校验 %j', async change => {
      const x = harness();
      x.read('before');
      await x.visit().work;
      Object.assign(x.current, change);
      const request = x.read();
      await request.response;
      expect(x.fetch).toHaveBeenLastCalledWith(request.request);
    });

  it('取消和网络故障不复用，不拦截真实文档', async () => {
    const x = harness();
    const ctrl = new AbortController();
    x.read('before');
    await x.visit('/login', 'one', { signal: ctrl.signal }).work;
    ctrl.abort();
    expect(x.read().response).toBeUndefined();
    x.advance(16000);
    x.read();
    x.fetch.mockRejectedValueOnce(new Error('offline'));
    await x.visit().work;
    expect(x.read().response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledTimes(2);
  });

  it('其他主机、回调、非法回跳、预取与节流模式不产生额外请求', async () => {
    for (const x of [harness('https://example.invalid'), harness(origin + '.invalid'), harness(origin, true)]) {
      x.read('prev');
      await x.visit().work;
      expect(x.fetch).not.toHaveBeenCalled();
    }
    const x = harness();
    x.read('before');
    for (const url of ['/', '/app', '/login/callback', '/login?code=test', '/login?returnUrl=%2F%2Fother.example',
      '/login?returnUrl=%2Fapi%2Fprivate', '/login?returnUrl=%2F%5Cother', '/login?returnUrl=%2F&state=test']) {
      expect(x.visit(url).work).toBeUndefined();
    }
    for (const overrides of [{ method: 'POST' }, { destination: 'iframe' }, { signal: AbortSignal.abort() },
      { headers: new Headers({ 'sec-purpose': 'prefetch' }) }, { headers: new Headers({ 'save-data': 'on' }) }]) {
      expect(x.visit('/login', 'one', overrides).work).toBeUndefined();
    }
    expect(x.visit('/login', '').work).toBeUndefined();
    expect(x.fetch).not.toHaveBeenCalled();
    await x.visit().work;
    for (const override of [{ credentials: 'omit' }, { redirect: 'follow' }, { cache: 'default' },
      { mode: 'no-cors' }, { method: 'POST' }, { headers: new Headers({ authorization: 'test' }) }]) {
      expect(x.read('one', override).response).toBeUndefined();
    }
    expect(x.send(check + '&other=1', panel, 'one').response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledOnce();
    expect(await x.read().response).toBeDefined();
  });

  it('原有分享收件箱仍单独处理 POST，其他资源原样放行', async () => {
    const x = harness();
    expect(x.send(origin + '/assets/app.js', { destination: 'script' }, 'one').response).toBeUndefined();
    await x.send(origin + '/share-defect', { method: 'POST', formData: async () => new FormData() }, 'one').response;
    expect(x.cacheOpen).toHaveBeenCalledOnce();
    expect(x.redirect).toHaveBeenCalledWith('/defect-agent?action=submit&shared=1', 303);
    expect(x.fetch).not.toHaveBeenCalled();
  });
});

async function boot(url = origin + '/login', frame = false, source = html, saveData = false) {
  const { window } = new JSDOM(source, { url, pretendToBeVisual: true });
  const { document, MutationObserver, HTMLScriptElement, location, navigator } = window;
  if (saveData) Object.defineProperty(navigator, 'connection', { value: { saveData } });
  const script = document.querySelector('script')!.textContent!;
  runInNewContext(script, { window: frame ? { top: window } : window, location, navigator, document,
    MutationObserver, HTMLScriptElement, setTimeout, clearTimeout });
  document.head.append(document.createComment('end'));
  document.body.append(document.createComment('end'));
  await Promise.resolve();
  return { window, document };
}

describe('MAP 登录首屏', () => {
  const chunk = { type: 'chunk', fileName: 'assets/LoginPage-aB_9-local.js', isDynamicEntry: true,
    facadeModuleId: '/repo/prd-admin/src/pages/LoginPage.tsx' };

  it('只提前取当前构建的登录模块，不在授权回调、其他页面或省流模式请求', async () => {
    vi.useFakeTimers();
    const built = previewLoginModule(html, [chunk]);
    for (const [url, frame, saveData, expected] of [
      [origin + '/login', false, false, true], [origin + '/login?returnUrl=%2Fapp', false, false, true],
      [origin + '/login?code=test', false, false, false], [origin + '/login#callback', false, false, false],
      [origin + '/login', true, false, false], [origin + '/login', false, true, false],
      [origin + '/quick-creation-agent', false, false, false], ['https://other.example/login', false, false, false],
    ] as const) {
      const { window, document } = await boot(url, frame, built, saveData);
      const hints = document.querySelectorAll<HTMLLinkElement>('link[rel=modulepreload]');
      expect([...hints].map(h => h.href)).toEqual(expected ? [origin + '/' + chunk.fileName] : []);
      if (expected) expect(hints[0].crossOrigin).toBe('anonymous');
      window.close();
    }
  });

  it('构建缺少唯一登录入口或路径不合法时不提前加载', () => {
    for (const files of [[], [chunk, chunk], [{ ...chunk, type: 'asset' }], [{ ...chunk, isDynamicEntry: false }],
      [{ ...chunk, facadeModuleId: '/src/pages/SyntheticLoginPage.tsx' }],
      [{ ...chunk, fileName: 'assets/LoginPage-../other.js' }], [{ ...chunk, fileName: 'https://other.example/login.js' }]]) {
      expect(previewLoginModule(html, files)).toContain("const chunk = ''");
    }
  });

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
