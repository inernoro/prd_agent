// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const origin = 'https://map-login-parallel-codex-prd-agent.miduo.org';
const check = 'https://cds.miduo.org/api/hosted-sso/panel/session?bindingCheck=live';
const sw = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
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

afterEach(() => { vi.useRealTimers(); });

describe('MAP 登录预览并行校验', () => {
  it.each([{ ready: true, binding: 'linked' }, { ready: false }, { ready: true, binding: 'unbound' },
    { ready: true, binding: 'denied' }])('当前导航只交付一次未经改写的实时响应 %j', async verdict => {
    const x = harness();
    const result = Response.json(verdict);
    let release!: (response: Response) => void;
    x.fetch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    expect(x.visit().response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledWith(check, expect.objectContaining({
      credentials: 'include', mode: 'cors', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    }));
    expect(x.read('another').response).toBeUndefined();
    const first = x.read();
    expect(x.read().response).toBeUndefined();
    release(result);
    expect(await first.response).toBe(result);
    expect(x.fetch).toHaveBeenCalledTimes(1);
    expect(x.cacheOpen).not.toHaveBeenCalled();
  });

  it('两个标签页、刷新和权限变更不会复用旧结果', async () => {
    const x = harness();
    const yes = Response.json({ ready: true, binding: 'linked' });
    const no = new Response('', { status: 403 });
    x.fetch.mockResolvedValueOnce(yes).mockResolvedValueOnce(no);
    x.visit('/login', 'A');
    x.visit('/login', 'B');
    expect(await x.read('B').response).toBe(no);
    expect(await x.read('A').response).toBe(yes);
    x.visit('/login', 'new');
    expect(await (await x.read('new').response).json()).toEqual({ ready: false });
    expect(x.fetch).toHaveBeenCalledTimes(3);
  });

  it.each(['/', '/dashboard', '/login-other', '/login?cdsSso=denied', '/login?returnUrl=%2F%2Felsewhere.invalid',
    '/login?returnUrl=/api/auth', '/login?returnUrl=/a&returnUrl=/b', '/login?returnUrl=/%5Cbad', '/login?returnUrl=/_cds/a'])(
    '普通页面、回调和不合规跳转不启动校验 %s', path => {
      const x = harness();
      expect(x.visit(path).response).toBeUndefined();
      expect(x.fetch).not.toHaveBeenCalled();
    });

  it('正常回跳不转发地址参数，仅对当前试验站启用', async () => {
    const x = harness();
    const path = '/login?returnUrl=%2Fquick-creation-agent';
    x.current.url = origin + path;
    x.visit(path);
    expect(x.fetch.mock.calls[0][0]).toBe(check);
    expect((await x.read().response).status).toBe(200);
    for (const y of [harness('https://example.invalid'), harness(origin + '.invalid'), harness(origin, true)]) {
      y.visit();
      expect(y.fetch).not.toHaveBeenCalled();
    }
  });

  it('拒绝嵌套、预取、省流、无新文档标识的导航和变更过的请求', () => {
    const x = harness();
    x.visit('/login', '');
    x.visit('/login', 'iframe', { destination: 'iframe' });
    x.visit('/login', 'low', { headers: new Headers({ 'save-data': 'on' }) });
    x.visit('/login', 'prefetch', { headers: new Headers({ 'sec-purpose': 'prefetch' }) });
    expect(x.fetch).not.toHaveBeenCalled();
    x.visit();
    for (const override of [{ credentials: 'omit' }, { redirect: 'follow' }, { cache: 'default' },
      { mode: 'no-cors' }, { method: 'POST' }, { headers: new Headers({ authorization: 'test' }) }]) {
      expect(x.read('one', override).response).toBeUndefined();
    }
    expect(x.send(check + '&other=1', panel, 'one').response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([{ visibilityState: 'hidden' }, { url: origin + '/other' }, { frameType: 'nested' }])(
    '客户端变化时保留原请求 %j', async change => {
      const x = harness();
      x.visit();
      Object.assign(x.current, change);
      const read = x.read();
      await read.response;
      expect(x.fetch).toHaveBeenLastCalledWith(read.request);
    });

  it('错过首帧、取消和网络故障时绝不复用', async () => {
    vi.useFakeTimers();
    const x = harness();
    await x.visit().work;
    x.advance(200);
    const late = x.read();
    await late.response;
    expect(x.fetch).toHaveBeenLastCalledWith(late.request);
    const nav = new AbortController();
    x.visit('/login', 'cancel', { signal: nav.signal });
    nav.abort();
    expect(x.read('cancel').response).toBeUndefined();
    x.visit('/login', 'expired');
    vi.advanceTimersByTime(1500);
    expect(x.read('expired').response).toBeUndefined();
    x.fetch.mockRejectedValueOnce(new Error('unavailable'));
    await x.visit().work;
    expect(x.read().response).toBeUndefined();
  });

  it('文档加载较慢时只接管同次导航仍在途的校验，不重复请求', async () => {
    vi.useFakeTimers();
    const x = harness();
    let finish!: (response: Response) => void;
    x.fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    x.visit();
    x.advance(880);
    vi.advanceTimersByTime(880);
    const accepted = x.read();
    const live = Response.json({ ready: true, binding: 'linked' });
    finish(live);
    expect(await accepted.response).toBe(live);
    expect(x.read().response).toBeUndefined();
    expect(x.fetch).toHaveBeenCalledTimes(1);
  });

  it('响应一旦返回即缩短交付时限，即使正在核验窗口也不放宽', async () => {
    vi.useFakeTimers();
    const x = harness();
    await x.visit().work;
    vi.advanceTimersByTime(150);
    expect(x.read().response).toBeUndefined();
    const work = x.visit();
    let finish!: (client: typeof x.current) => void;
    x.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const late = x.read();
    await work.work;
    x.advance(151);
    finish(x.current);
    await late.response;
    expect(x.fetch).toHaveBeenLastCalledWith(late.request);
  });

  it('导航的绝对时限不随响应到达时间延长，后台计时器延迟也不复用', async () => {
    const x = harness();
    const work = x.visit();
    x.advance(1490);
    await work.work;
    x.advance(11);
    const late = x.read();
    await late.response;
    expect(x.fetch).toHaveBeenLastCalledWith(late.request);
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
