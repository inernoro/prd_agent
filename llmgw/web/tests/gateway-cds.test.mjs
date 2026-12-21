import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';
import { gatewayHint, gatewayPortal, cdsLoginError, cdsRetryPath } from '../src/lib/gatewayCds.ts';

const map = 'https://map.shared.test';
const consoleUrl = 'https://gateway.shared.test';
const proxy = { enabled: false, setup: { mode: 'portal', url: map } };

test('only the exact published HTTPS pair can display the CDS sign-in', () => {
  assert.equal(gatewayPortal(map + '/', proxy, consoleUrl), map);
  for (const home of [null, map + '/login', 'https://map.shared.test.other', 'http://map.shared.test', consoleUrl]) {
    assert.equal(gatewayPortal(home, proxy, consoleUrl), null);
  }
  assert.equal(gatewayPortal(map, { ...proxy, enabled: true }, consoleUrl), null);
  assert.equal(gatewayPortal(map, { enabled: false, setup: { mode: 'project', url: map } }, consoleUrl), null);
  const frame = { contentWindow: {} };
  const event = { source: frame.contentWindow, origin: map, data: { type: 'map.gateway.cds', status: 'linked' } };
  assert.equal(gatewayHint(event, frame, map), 'linked');
  assert.equal(gatewayHint({ ...event, origin: consoleUrl }, frame, map), null);
  assert.equal(gatewayHint({ ...event, source: {} }, frame, map), null);
  assert.equal(gatewayHint({ ...event, data: { type: 'map.gateway.cds', status: 'x' } }, frame, map), null);
  assert.match(cdsLoginError('?cdsSso=forbidden'), /网关权限/);
  assert.equal(cdsLoginError('?cdsSso=unknown'), null);
});

test('a CDS retry keeps a local page and its filters, never an auth route or another origin', () => {
  for (const path of ['//other.test', '/\\other.test', '/login', '/auth/map', '/usage/../auth/map',
    '/usage#code=redacted', '/%2Fother', '/usage\n', 'https://other.test']) {
    assert.equal(cdsRetryPath('?' + new URLSearchParams({ returnTo: path })), '/');
  }
  const path = '/usage?range=day&filter=mine';
  assert.equal(cdsRetryPath('?' + new URLSearchParams({ returnTo: path })), path);
});

test('gateway login posts only the local destination after a live linked response, with immediate duplicate protection', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: consoleUrl + '/login', pretendToBeVisual: true });
  const keys = ['window', 'document', 'localStorage', 'fetch', 'IS_REACT_ACT_ENVIRONMENT', '__cdsLoginFixture'];
  const before = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const checks = [];
  const destinations = [];
  const exchanges = [];
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, options) => { checks.push([url, options.credentials]); return Response.json(proxy); },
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
    document.head.appendChild(document.createElement('script')).setAttribute('data-cds-widget', '');
    await act(async () => root.render(React.createElement(LoginPage, { key: 'preview' })));
    assert.deepEqual(checks, [['/_cds/api/hosted-sso/panel/status', 'omit']]);
    const report = (status, origin = map) => act(async () => {
      const frame = document.querySelector('iframe');
      assert.equal(frame.src, map + '/api/v1/auth/cds/gateway/status');
      window.dispatchEvent(new window.MessageEvent('message', {
        source: frame.contentWindow, origin, data: { type: 'map.gateway.cds', status },
      }));
    });
    await report('linked', 'https://other.shared.test');
    assert.equal(document.querySelector('.gateway-cds-login'), null);
    await report('switch-account');
    assert.match(document.body.textContent, /切换到有此项目权限的个人账号/);
    assert.equal(document.querySelector('.gateway-cds-login'), null);
    await act(async () => document.querySelector('.gateway-cds-hint button').click());
    await report('unbound');
    assert.equal(document.querySelector('.gateway-cds-login'), null);
    assert.match(document.body.textContent, /绑定账号/);
    await act(async () => document.querySelector('.gateway-cds-hint button').click());
    await report('linked');
    assert.equal(document.querySelector('iframe'), null);
    const form = document.querySelector('.gateway-cds-login');
    assert.equal(form.action, map + '/api/v1/auth/cds/gateway/start');
    assert.equal(form.method, 'post');
    assert.deepEqual([...new window.FormData(form)], [['returnTo', '/usage?range=day']]);
    const submit = () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await act(async () => { assert.equal(submit(), true); assert.equal(submit(), false); });
    assert.match(form.textContent, /正在连接 CDS/);
    assert.equal(form.querySelector('button').disabled, true);
    assert.equal(document.querySelector('#llmgw-password').readOnly, true);
    const { MapSsoPage } = await server.ssrLoadModule('/src/pages/MapSsoPage.tsx');
    const fixtureCode = 'f'.repeat(43);
    dom.reconfigure({ url: consoleUrl + '/auth/map?via=cds&returnTo=%2Fusage%3Frange%3Dday#code=' + fixtureCode });
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(MapSsoPage))));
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
    assert.match(document.querySelector('[role="alert"]').textContent, /上次登录未完成/);
    await report('signed-out');
    assert.match(document.body.textContent, /登录个人 CDS 账号/);
    assert.doesNotMatch(document.body.textContent, /重新发起一键登录/);
    await act(async () => document.querySelector('.gateway-cds-hint button').click());
    await report('switch-account');
    assert.match(document.body.textContent, /切换到有此项目权限/);
    await act(async () => document.querySelector('.gateway-cds-hint button').click());
    await report('linked');
    assert.equal(document.querySelector('[role="alert"]'), null);
    assert.deepEqual([...new window.FormData(document.querySelector('.gateway-cds-login'))], [['returnTo', '/usage?range=day']]);
    globalThis.__cdsLoginFixture.location = { state: null, search: '?cdsSso=cancelled' };
    await act(async () => root.render(React.createElement(LoginPage, { key: 'cancelled' })));
    await report('unbound');
    assert.match(document.body.textContent, /绑定账号/);
    assert.ok(document.querySelector('.gateway-cds-hint button'));
    assert.equal(document.querySelector('[role="alert"]'), null);
    globalThis.__cdsLoginFixture.location = { state: null, search: '?cdsSso=forbidden' };
    await act(async () => root.render(React.createElement(LoginPage, { key: 'failed-check' })));
    assert.match(document.querySelector('[role="alert"]').textContent, /没有模型网关权限/);
    await report('unavailable');
    assert.match(document.querySelector('[role="alert"]').textContent, /没有模型网关权限/);
    assert.ok(document.querySelector('.gateway-cds-hint button'));
    assert.equal(document.querySelector('.gateway-cds-login'), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    Object.assign(globalThis, before);
  }
});
