// 预构建验收。只启动本机源站和实际转发器，不依赖项目、外网或浏览器已有缓存。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { chromium } from 'playwright';
import { previewCacheScope } from '../dist/services/preview-cache-policy.js';
import { ProxyHandler } from '../dist/forwarder/proxy-handler.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const year = 'public, max-age=31536000, immutable';
const wrong = '0'.repeat(64);
const assets = version => Array.from({ length: 23 }, (_, i) => {
  const ext = i < 5 ? 'js' : i < 21 ? 'css' : 'svg';
  const mime = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[ext];
  const data = {
    js: '(window.parts ??= []).push("' + version + i + '");',
    css: ':root{--asset-' + i + ':' + version + '}',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" height="16" width="' + (version === 'A' ? 16 : 17) + '"><title>' + i + '</title></svg>',
  }[ext];
  const file = '/assets/' + i + '.' + ext;
  const [key, other] = i === 0 ? ['v', 'sha256'] : ['sha256', 'v'];
  return { ext, mime, file, key, other, data, url: file + '?' + key + '=' + sha(data) };
});

let current = assets('A');
let received = [];
function origin(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    return res.end('<!doctype html><link rel="icon" href="data:,">' + current.map(a => ({
      js: '<script src="' + a.url + '"></script>',
      css: '<link rel="stylesheet" href="' + a.url + '">',
      svg: '<img src="' + a.url + '">',
    })[a.ext]).join(''));
  }
  const a = current.find(item => item.file === url.pathname);
  if (!a) return res.writeHead(404).end();
  if (req.method === 'HEAD') return res.writeHead(401, { 'cache-control': 'no-store' }).end();
  received.push(req.url);
  const conflict = url.searchParams.getAll(a.key).some(v => v !== sha(a.data));
  const cc = req.url === a.url ? year : 'no-store';
  res.writeHead(conflict ? 409 : 200, {
    'content-type': conflict ? 'application/json' : a.mime,
    'cache-control': cc, 'cdn-cache-control': cc,
  });
  res.end(conflict ? '{"error":"conflict"}' : a.data);
}

async function check(base, a) {
  const invalid = a.file + '?' + a.key + '=' + wrong;
  const variants = [a.url, a.file, a.url + '&refresh=1', a.url + '&extra=1',
    a.url + '&' + a.key + '=' + sha(a.data), invalid, a.url + '&' + a.key + '=' + wrong,
    invalid + '&' + a.key + '=' + sha(a.data), a.file + '?' + a.other + '=' + sha(a.data)];
  for (const [index, path] of variants.entries()) {
    const res = await fetch(base + path);
    const conflict = index >= 5 && index <= 7;
    assert.equal(res.status, conflict ? 409 : 200, path);
    assert.equal(res.headers.get('content-type'), conflict ? 'application/json' : a.mime);
    for (const key of ['cache-control', 'cdn-cache-control']) {
      assert.equal(res.headers.get(key), index === 0 ? year : 'no-store', path);
    }
    if (conflict) assert.deepEqual(await res.json(), { error: 'conflict' });
    else assert.equal(sha(Buffer.from(await res.arrayBuffer())), sha(a.data));
  }
  for (const path of [a.url, invalid]) {
    const head = await fetch(base + path, { method: 'HEAD' });
    assert.equal(head.status, 401);
    assert.equal(head.headers.get('cache-control'), 'no-store');
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }
}

async function visit(page, navigate, version, requests) {
  received = [];
  await navigate();
  const result = await page.evaluate(() => ({
    js: window.parts,
    css: Array.from({ length: 16 }, (_, i) => getComputedStyle(document.documentElement).getPropertyValue('--asset-' + (5 + i))),
    svg: [...document.images].map(img => img.naturalWidth),
    transfers: performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname.startsWith('/assets/')).map(e => e.transferSize),
  }));
  assert.deepEqual(result.js, Array.from({ length: 5 }, (_, i) => version + i));
  assert.deepEqual(result.css, Array(16).fill(version));
  assert.deepEqual(result.svg, Array(2).fill(version === 'A' ? 16 : 17));
  assert.equal(result.transfers.length, 23);
  assert.equal(received.length, requests, '回源请求数');
  if (requests === 0) assert.ok(result.transfers.every(bytes => bytes === 0));
}

const servers = [];
async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
const proxy = new ProxyHandler();
let browser;
try {
  const upstreamPort = await listen(origin);
  const port = await listen((req, res) => {
    const route = { projectId: 'project-a', branchId: 'fixture', profileId: 'web', host: '127.0.0.1:' + port };
    const rule = { id: 'build', ...route, urls: current.map(a => a.url) };
    const project = { id: route.projectId, customEnv: { CDS_PREVIEW_CACHE_RULES: JSON.stringify([rule]) } };
    void proxy.handle(req, res, {
      _id: 'preview', ...route, previewCache: previewCacheScope(project, route), upstreamPort, weight: 100,
    });
  });
  const base = 'http://127.0.0.1:' + port;
  for (const a of current) await check(base, a);
  browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH || undefined });
  const session = await browser.newContext({ serviceWorkers: 'block' });
  const page = await session.newPage();
  await visit(page, () => page.goto(base + '/?first'), 'A', 23);
  await visit(page, () => page.goto(base + '/?second'), 'A', 0);
  await visit(page, () => page.reload(), 'A', 0);
  const old = current;
  current = assets('B');
  const next = await session.newPage();
  await visit(next, () => next.goto(base + '/?new'), 'B', 23);
  for (const a of old) {
    const cold = await fetch(base + a.url);
    assert.equal(cold.status, 409);
    assert.equal(cold.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await cold.json(), { error: 'conflict' });
    const warm = await page.evaluate(async url => {
      const r = await fetch(url);
      return { status: r.status, body: await r.text() };
    }, a.url);
    if (warm.status === 200) assert.equal(sha(warm.body), sha(a.data));
    else assert.equal(warm.status, 409);
  }
  current = old;
  await visit(next, () => next.goto(base + '/?back'), 'A', 0);
  const cdp = await session.newCDPSession(next);
  await visit(next, async () => {
    const done = next.waitForEvent('load');
    await cdp.send('Page.reload', { ignoreCache: true });
    await done;
  }, 'A', 23);
  console.log('PASS preview versions, 207 GET, 46 HEAD, warm, reload, A → B → A, hard reload');
} finally {
  await browser?.close();
  proxy.destroy();
  await Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
}
