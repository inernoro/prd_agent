// Run with pnpm test cds-identity. No network, browser profile or account required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { runInNewContext } from 'node:vm';

const file = name => readFileSync(new URL('./extension/' + name, import.meta.url), 'utf8');
const site = 'https://map.test';
const entry = site + '/api/v1/auth/cds/start?returnUrl=%2Fsettings%3Ftab%3Daccount';

test('The installer grants no site access or cookie permission by default', () => {
  const manifest = JSON.parse(file('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions.sort(), ['activeTab', 'scripting', 'storage']);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
});

async function visit({ mode = 'linked', href = entry, path = '/login', approved = site,
  recent = false, frame = false, interrupt = false, routes = [] } = {}) {
  let redirect;
  const listeners = {};
  const window = { addEventListener: (event, fn) => { listeners[event] = fn; } };
  window.navigation = { addEventListener: window.addEventListener };
  window.top = frame ? {} : window;
  const location = Object.assign(new URL(path, site), { replace: url => { redirect = url; } });
  const link = { getAttribute: () => null, matches: () => true, isConnected: true, dataset: { cdsIdentity: mode }, href };
  const document = { visibilityState: 'visible', addEventListener() {}, querySelector: () => link };
  const storage = {
    async get() { return { 'site:map.test': approved, 'attempt:map.test': recent ? Date.now() : 0 }; },
    async set() { if (interrupt) listeners.pointerdown(); },
  };
  runInNewContext(file('identity.js'), {
    window, document, location, chrome: { storage: { local: storage } }, URL, URLSearchParams, AbortController,
    setTimeout() {}, clearTimeout() {}, MutationObserver: class { observe() {} disconnect() {} },
  });
  await new Promise(resolve => setImmediate(resolve));
  for (const next of routes) {
    location.href = new URL(next, site).href;
    listeners.currententrychange();
    await new Promise(resolve => setImmediate(resolve));
  }
  return redirect;
}

test('A new SPA visit restarts the watcher but cleaning a callback URL does not', async () => {
  assert.equal(await visit({ path: '/settings', routes: ['/login'] }), entry + '&useCurrentAccount=true');
  const callback = '/login?googleLogin=unbound';
  assert.equal(await visit({ path: callback, routes: ['/login'] }), undefined);
  assert.equal(await visit({ path: callback, routes: ['/login', '/home', '/login'] }), entry + '&useCurrentAccount=true');
});

test('Linked previews use the current CDS account and preserve the local destination', async () => {
  assert.equal(await visit(), entry + '&useCurrentAccount=true');
});

test('Project sites first request the existing browser session check', async () => {
  assert.equal(await visit({ mode: 'project' }),
    site + '/api/v1/auth/cds/status/start?returnUrl=%2Fsettings%3Ftab%3Daccount&autoLogin=true');
});

test('No auto login on unapproved origins, frames, unrelated flows or user interaction', async () => {
  for (const options of [
    { approved: '' }, { approved: site + ':8443' }, { mode: 'unbound' }, { mode: 'denied' },
    { path: '/settings' }, { path: '/login?cdsBindingReauth=1' }, { path: '/login?googleLogin=unbound' },
    { path: '/login?cdsSso=cancelled' }, { path: '/login?cdsChecked=1' },
    { frame: true }, { recent: true }, { interrupt: true },
  ]) assert.equal(await visit(options), undefined, JSON.stringify(options));
});

test('Only the exact local CDS sign-in route is allowed', async () => {
  for (const href of [
    entry.replace('map.test', 'elsewhere.test'), entry.replace('cds/start', 'cds/binding/start'),
    entry + '&switchAccount=true', entry + '&returnUrl=%2F', entry + '#fragment',
    entry.replace('%2Fsettings', '%2F%2Felsewhere.test'), entry.replace('%2Fsettings', '%2F%5Celsewhere.test'),
  ]) assert.equal(await visit({ href }), undefined, href);
});
