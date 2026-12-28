import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';
import {
  gatewayLoginAction,
  cdsLoginError,
  cdsRetryPath,
  gatewayReturnPath,
  shouldAutoRenewCdsGateway,
  consumeCdsGatewayAutoRenew,
} from '../src/lib/gatewayCds.ts';

const map = 'https://map.shared.test';
const consoleUrl = 'https://gateway.shared.test';
test('a CDS retry keeps a local page and its filters, never an auth route or another origin', () => {
  for (const path of ['//other.test', '/\\other.test', '/login', '/auth/map', '/usage/../auth/map',
    '/usage#code=redacted', '/%2Fother', '/usage\n', 'https://other.test']) {
    assert.equal(gatewayReturnPath(path), '/');
    assert.equal(cdsRetryPath('?' + new URLSearchParams({ returnTo: path })), '/');
  }
  const path = '/usage?range=day&filter=mine';
  assert.equal(cdsRetryPath('?' + new URLSearchParams({ returnTo: path })), path);
});

test('the gateway keeps only tenant login visible and exposes a single destination-only POST to the CDS widget', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: consoleUrl + '/login', pretendToBeVisual: true });
  const keys = ['window', 'document', 'localStorage', 'fetch', 'IS_REACT_ACT_ENVIRONMENT', '__cdsLoginFixture'];
  const before = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const checks = [];
  const destinations = [];
  const exchanges = [];
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, options) => { checks.push([url, options.credentials]); throw Error('the gateway must not probe CDS independently'); },
    __cdsLoginFixture: {
      location: { state: { from: '/usage?range=day' }, search: '' },
      navigate: (...args) => destinations.push(args),
      loginWithMapCode: async code => { exchanges.push(code); return { success: true, data: { tenant: { role: 'admin' } } }; },
    },
  });
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), cacheDir: 'node_modules/.vite-gateway-cds-test',
    server: { middlewareMode: true, hmr: false },
    ssr: { noExternal: ['react-router-dom'] }, appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: 'cds-login-fixture', enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0fixture'; },
      load(id) {
        if (id === '\0fixture') return 'export const useNavigate=()=>globalThis.__cdsLoginFixture.navigate, useLocation=()=>globalThis.__cdsLoginFixture.location';
        if (id.endsWith('/src/lib/mapNavigation.ts')) return 'export const resolveMapHomeHref=()=>"/", usePlatformMapHome=()=>"https://map.shared.test/"';
        if (id.endsWith('/src/lib/auth.tsx')) return 'export const useAuth=()=>globalThis.__cdsLoginFixture';
        if (id.endsWith('/src/lib/api.ts')) return 'export async function getHealth() {}';
        if (id.endsWith('/entry/ConsciousnessScene.tsx')) return 'export const ConsciousnessScene=()=>null';
        if (id.endsWith('/entry/entryAudio.ts')) return 'export class EntryAudio { setEnabled(){} dispose(){} stop(){} }';
      },
    }],
  });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { LoginPage } = await server.ssrLoadModule('/src/pages/LoginPage.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(React.createElement(LoginPage)));
    assert.equal(checks.length, 0);
    const portal = () => document.querySelector('form[data-cds-portal-login="map.gateway.cds"]');
    const checkCard = () => {
      const card = document.querySelector('main');
      assert.equal(card.querySelectorAll('form').length, 1);
      assert.equal(card.querySelectorAll('button[type="submit"]').length, 1);
      assert.doesNotMatch(card.textContent, /CDS|一键登录|重新检查/);
      assert.equal(document.querySelector('iframe'), null);
    };
    checkCard();
    assert.equal(portal(), null);
    document.head.appendChild(document.createElement('script')).setAttribute('data-cds-widget', '');
    for (const home of [null, map + '/login', 'http://map.shared.test', consoleUrl, 'https://user@map.shared.test']) {
      assert.equal(gatewayLoginAction(home), null);
    }
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(LoginPage))));
    assert.deepEqual(checks, []);
    checkCard();
    const form = portal();
    assert.equal(form.hidden, true);
    assert.equal(form.target, '_self');
    assert.equal(form.querySelector('button'), null);
    assert.equal(form.action, map + '/api/v1/auth/cds/gateway/start');
    assert.equal(form.method, 'post');
    assert.deepEqual([...new window.FormData(form)], [['returnTo', '/usage?range=day']]);
    const submit = () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await act(async () => { assert.equal(submit(), true); assert.equal(submit(), false); });
    checkCard();
    assert.equal(document.querySelector('#llmgw-password').readOnly, true);
    const { MapSsoPage } = await server.ssrLoadModule('/src/pages/MapSsoPage.tsx');
    const fixtureCode = 'f'.repeat(43);
    dom.reconfigure({ url: consoleUrl + '/auth/map?via=cds&returnTo=%2Fusage%3Frange%3Dday#code=' + fixtureCode });
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(MapSsoPage))));
    assert.equal(portal(), null);
    assert.equal(window.location.hash, '');
    assert.deepEqual(exchanges, [fixtureCode]);
    assert.deepEqual(destinations, [['/usage?range=day', { replace: true }]]);
    dom.reconfigure({ url: consoleUrl + '/auth/map?via=cds' });
    await act(async () => root.render(React.createElement(MapSsoPage, { key: 'expired' })));
    assert.equal(document.querySelector('a').getAttribute('href'), '/login');
    assert.equal(exchanges.length, 1);
    dom.reconfigure({ url: consoleUrl + '/auth/map?via=cds&returnTo=%2Fusage%3Frange%3Dday' });
    await act(async () => root.render(React.createElement(MapSsoPage, { key: 'expired-with-path' })));
    const retry = new URL(document.querySelector('a').href);
    assert.equal(retry.pathname, '/login');
    assert.equal(retry.hash, '');
    globalThis.__cdsLoginFixture.location = { state: null, search: retry.search };
    await act(async () => root.render(React.createElement(LoginPage, { key: 'retry' })));
    checkCard();
    assert.match(portal().dataset.cdsLoginNotice, /上次登录未完成/);
    assert.deepEqual([...new window.FormData(portal())], [['returnTo', '/usage?range=day']]);
    globalThis.__cdsLoginFixture.location = { state: null, search: '?cdsSso=forbidden' };
    await act(async () => root.render(React.createElement(LoginPage, { key: 'failed-check' })));
    checkCard();
    assert.match(portal().dataset.cdsLoginNotice, /没有模型网关权限/);
    assert.equal(cdsLoginError('?cdsSso=unknown'), null);
    assert.deepEqual(checks, []);

    // 被动过期的 MAP 联合会话才声明 data-cds-auto-renew，主动退出、吊销、回调报错或租户本地账号均不声明。
    dom.window.localStorage.clear();
    dom.window.sessionStorage.clear();
    globalThis.__cdsLoginFixture.location = { state: { from: '/models' }, search: '' };
    assert.equal(shouldAutoRenewCdsGateway(''), false);
    dom.window.localStorage.setItem('llmgw.token', 'expired-local-jwt');
    dom.window.localStorage.setItem('llmgw.expiresAt', new Date(Date.now() - 60_000).toISOString());
    dom.window.localStorage.setItem('llmgw.user', JSON.stringify({ username: 'tenant-admin' }));
    assert.equal(shouldAutoRenewCdsGateway(''), false, '本地租户账号过期不得自动发起 CDS 续签');

    dom.window.localStorage.setItem('llmgw.user', JSON.stringify({ username: 'alice', identityProvider: 'map' }));
    assert.equal(shouldAutoRenewCdsGateway('?cdsSso=expired'), false, 'SSO 回调失败返回登录页时禁止循环自动提交');
    assert.equal(shouldAutoRenewCdsGateway('', 'revoked'), false, '权限吊销禁止自动续签');
    assert.equal(shouldAutoRenewCdsGateway(''), true, '冷启动发现 MAP 会话自然过期时允许单次无感续签');

    await act(async () => root.render(React.createElement(LoginPage, { key: 'auto-renew' })));
    checkCard();
    const renewForm = portal();
    assert.equal(renewForm.dataset.cdsAutoRenew, '1');
    await act(async () => {
      assert.equal(renewForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })), true);
    });
    assert.equal(dom.window.localStorage.getItem('llmgw.token'), null, '提交续签后清理已过期旧 token');
    assert.equal(shouldAutoRenewCdsGateway(''), false, '60 秒冷却期内禁止重复自动提交');
    consumeCdsGatewayAutoRenew(Date.now() - 120_000);
    dom.window.localStorage.setItem('llmgw.mapNaturalExpiry', '1');
    assert.equal(shouldAutoRenewCdsGateway(''), true, '在线到期定时器触发自然过期标记时允许单次续签');
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    Object.assign(globalThis, before);
  }
});

test('api.expireSession distinguishes natural expiry from early server revocation and syncs across tabs', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: consoleUrl + '/models', pretendToBeVisual: true });
  const keys = ['window', 'document', 'localStorage', 'sessionStorage', 'fetch'];
  const before = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
  });
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: 'node_modules/.vite-gateway-cds-api-test',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const api = await server.ssrLoadModule('/src/lib/api.ts');
    // 1. 到期前收到服务端 401（如管理员 ForceExpire 提升 TokenVersion）：属于强制下线，绝不写自动续签标记
    api.setSession({
      token: 'preview-map-active-jwt',
      username: 'alice',
      displayName: 'Alice',
      identityProvider: 'map',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenant: { id: 't1', name: 'T1', role: 'admin', teamIds: [] },
    });
    api.expireSession('expired', 'preview-map-active-jwt');
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), null, '未到期的服务端 401 强制撤销禁止自动续签');
    assert.equal(shouldAutoRenewCdsGateway(''), false);

    // 2. 会话真实到达 expiresAt 触发自然过期：写入跨标签页共享的 localStorage 标记，兄弟标签页幂等 clearSession 不误删
    api.setSession({
      token: 'preview-map-expired-jwt',
      username: 'alice',
      displayName: 'Alice',
      identityProvider: 'map',
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      tenant: { id: 't1', name: 'T1', role: 'admin', teamIds: [] },
    });
    api.expireSession('expired', 'preview-map-expired-jwt');
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), '1');
    api.clearSession();
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), '1', '兄弟标签页收到 expired 广播清理空会话时保留自然过期标记');
    assert.equal(shouldAutoRenewCdsGateway(''), true);

    // 3. 任一标签页重新登录或主动退出登录时，跨标签页共享标记立即清除，旧标签页不再静默重登
    api.setSession({
      token: 'preview-map-jwt-2',
      username: 'alice',
      displayName: 'Alice',
      identityProvider: 'map',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenant: { id: 't1', name: 'T1', role: 'admin', teamIds: [] },
    });
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), null);
    dom.window.localStorage.setItem('llmgw.mapNaturalExpiry', '1');
    api.clearSession();
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), null, '任一标签页主动登出即清除共享续签标记');
    assert.equal(shouldAutoRenewCdsGateway(''), false);
  } finally {
    await server.close();
    dom.window.close();
    Object.assign(globalThis, before);
  }
});

test('AuthProvider chunks 30-day session timers past the 32-bit setTimeout limit without premature logout', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: consoleUrl + '/models', pretendToBeVisual: true });
  const keys = ['window', 'document', 'localStorage', 'sessionStorage', 'BroadcastChannel', 'IS_REACT_ACT_ENVIRONMENT'];
  const before = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  let fakeNow = Date.parse('2026-12-27T00:00:00.000Z');
  const realDateNow = Date.now;
  Date.now = () => fakeNow;
  const maxDelay = 2 ** 31 - 1;
  const scheduled = [];
  dom.window.setTimeout = (fn, ms) => {
    const item = { id: scheduled.length + 1, fn, ms, cleared: false };
    scheduled.push(item);
    return item.id;
  };
  dom.window.clearTimeout = id => {
    const hit = scheduled.find(x => x.id === id);
    if (hit) hit.cleared = true;
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    BroadcastChannel: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: 'node_modules/.vite-gateway-cds-timer-test',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const api = await server.ssrLoadModule('/src/lib/api.ts');
    const { AuthProvider, useAuth } = await server.ssrLoadModule('/src/lib/auth.tsx');
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    api.setSession({
      token: 'preview-30d-jwt',
      username: 'alice',
      displayName: 'Alice',
      identityProvider: 'map',
      expiresAt: new Date(fakeNow + thirtyDaysMs).toISOString(),
      tenant: { id: 't1', name: 'T1', role: 'admin', teamIds: [] },
    });
    function Probe() {
      const { authed } = useAuth();
      return React.createElement('span', { 'data-authed': String(authed) });
    }
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(React.createElement(AuthProvider, null, React.createElement(Probe))));
    const firstChunk = scheduled.find(x => !x.cleared && x.ms === maxDelay);
    assert.ok(firstChunk, '首段排程使用 32 位最大延迟上限');

    // 推进到第 24.85 天首段回调触发：此时尚未满 30 天，不得提前登出，并应续排剩余约 5.15 天
    fakeNow += maxDelay;
    await act(async () => firstChunk.fn());
    assert.equal(document.querySelector('[data-authed]').getAttribute('data-authed'), 'true');
    assert.equal(api.getToken(), 'preview-30d-jwt');
    const remainingMs = thirtyDaysMs - maxDelay;
    const secondChunk = scheduled.find(x => !x.cleared && x.id !== firstChunk.id && x.ms === remainingMs);
    assert.ok(secondChunk, '应按剩余毫秒数续排第二段定时器');

    // 推进到满 30 天第二段回调触发：准时过期并写入自然过期无感续签标记
    fakeNow += remainingMs;
    await act(async () => secondChunk.fn());
    assert.equal(document.querySelector('[data-authed]').getAttribute('data-authed'), 'false');
    assert.equal(api.getToken(), null);
    assert.equal(dom.window.localStorage.getItem('llmgw.mapNaturalExpiry'), '1');
    assert.equal(shouldAutoRenewCdsGateway('', null, fakeNow), true);
  } finally {
    Date.now = realDateNow;
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    Object.assign(globalThis, before);
  }
});
