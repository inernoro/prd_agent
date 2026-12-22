import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';
import { gatewayLoginAction, cdsLoginError, cdsRetryPath, gatewayReturnPath } from '../src/lib/gatewayCds.ts';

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
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    Object.assign(globalThis, before);
  }
});
