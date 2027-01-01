import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProxyHandler } from '../../src/forwarder/proxy-handler.js';
import { applyPreviewCachePolicy, previewCacheScope } from '../../src/services/preview-cache-policy.js';
import { ProxyService } from '../../src/services/proxy.js';
import { StateService } from '../../src/services/state.js';

const year = 'public, max-age=31536000, immutable';
const data = 'window.ok = true;';
const hash = createHash('sha256').update(data).digest('hex');
const path = '/assets/app.js?v=' + hash;
const etag = '"' + hash + '"';
const upstream = { 'content-type': 'text/javascript; charset=utf-8', etag, 'cache-control': year };

function scopedRoute(host: string) {
  const route = { projectId: 'project-a', branchId: 'fixture', host: host.split(':')[0], profileId: 'web' };
  const urls = [path, ...['js', 'mjs', 'css', 'svg'].map(ext => '/app.' + ext + '?v=' + hash),
    '/app.js?sha256=' + hash, '/app.js?_contentHash=' + hash];
  const customEnv = { CDS_PREVIEW_CACHE_RULES: JSON.stringify([{ id: 'assets', ...route, urls }]) };
  return { ...route, previewCache: previewCacheScope({ id: route.projectId, customEnv }, route) };
}

const route = scopedRoute('preview.invalid');

function policy(url = path, headers: IncomingHttpHeaders = {}, origin: IncomingHttpHeaders = {},
  status = 200, method = 'GET', staticAsset = true) {
  const result: IncomingHttpHeaders = { ...upstream, ...origin };
  applyPreviewCachePolicy({ url, headers: { host: route.host, ...headers }, method } as IncomingMessage,
    result, staticAsset, status, staticAsset ? route : undefined);
  return result;
}

describe('预览缓存仅保留应用已经声明的版本策略', () => {
  it.each([
    ['js', 'application/javascript'], ['mjs', 'text/javascript; charset=utf-8'],
    ['css', 'text/css; charset=UTF-8'], ['svg', 'image/svg+xml'],
  ])('%s 保留原有效期和校验器，不延长或重写源站声明', (ext, type) => {
    const cache = 'max-age=3600, Public, immutable';
    for (const verb of ['GET', 'HEAD']) {
      const result = policy('/app.' + ext + '?v=' + hash, {}, {
        'content-type': type, 'cache-control': cache, vary: 'Accept-Encoding',
      }, 200, verb);
      expect(result['cache-control']).toBe(cache);
      expect(result.etag).toBe(etag);
      expect(result.vary).toContain('Accept-Encoding');
      expect(result.vary).toContain('Cookie');
      expect(result.vary).toContain('X-Branch');
      expect(result.vary).toContain('Authorization');
    }
  });

  it('版本参数归应用解释，正确摘要无需 ETag，CDN 声明不能放宽浏览器限制', () => {
    const cdn = { etag: undefined, 'cdn-cache-control': year };
    for (const key of ['v', 'sha256', '_contentHash']) {
      expect(policy('/app.js?' + key + '=' + hash, {}, cdn)['cache-control']).toBe(year);
    }
    const strict = policy(path, {}, { ...cdn, 'cache-control': 'no-store' });
    expect(strict['cache-control']).toBe('no-store');
    expect(strict['cdn-cache-control']).toBe(year);
    expect(policy(path, {}, { ...cdn, 'cache-control': undefined })['cache-control']).not.toContain('immutable');
  });

  it('旧客户端缓存只在 304 确认同一个强摘要时接受源站显式声明的长期策略', () => {
    const req = { 'if-none-match': etag };
    const omitted = { 'content-type': undefined };
    expect(policy(path, req, omitted, 304)['cache-control']).toBe(year);
    expect(policy(path, req, { 'content-type': 'text/html' }, 304)['cache-control']).not.toContain('immutable');
    expect(policy(path, { 'if-none-match': '*' }, omitted, 304)['cache-control']).not.toContain('immutable');
    expect(policy(path, req, { etag: undefined }, 304)['cache-control']).not.toContain('immutable');
    expect(policy('/app.json?v=' + hash, req, omitted, 304)['cache-control']).not.toContain('immutable');
  });

  it('缺少路由、旧路由、主机不符或清单从别的路由复制过来都不放宽', () => {
    for (const candidate of [undefined, { ...route, previewCache: undefined },
      ...['host', 'branchId', 'profileId', 'projectId'].map(key => ({ ...route, [key]: 'other' }))]) {
      const result = { ...upstream };
      applyPreviewCachePolicy({ url: path, method: 'GET', headers: { host: route.host } } as IncomingMessage,
        result, true, 200, candidate);
      expect(result['cache-control']).toBe('no-cache, must-revalidate');
    }
    expect(policy(path, { host: 'other.invalid', 'x-forwarded-host': route.host })['cache-control'])
      .toBe('no-cache, must-revalidate');
  });

  it('应用的 no-store 优先，非预览资源不改写', () => {
    const strict = 'private, no-store, must-revalidate';
    expect(policy(path, {}, { 'cache-control': strict })['cache-control']).toBe(strict);
    expect(policy('/page.html', {}, {}, 200, 'GET', false)).toEqual(upstream);
  });

  it('切换分支、认证和个性化响应不会进入共享缓存', () => {
    const switched = policy(path, { cookie: 'cds_branch=b' }, { vary: 'Accept-Encoding' });
    expect(switched['cache-control']).toContain('no-store');
    expect(switched.vary).toBe('Accept-Encoding, Cookie');
    for (const request of [{ cookie: 'sid=test' }, { authorization: 'Bearer fixture' }]) {
      expect(policy(path, request)['cache-control']).toContain('private');
    }
    for (const response of [{ 'set-cookie': ['sid=fixture'] }, { vary: 'Cookie' }, { vary: '*' },
      { vary: 'Accept-Encoding, Authorization' }, { 'cache-control': 'private, immutable, max-age=60' }]) {
      expect(policy(path, {}, response)['cache-control']).toContain('private');
    }
  });

  it('不凭文件名、任意参数、动态路径或不一致的版本放宽缓存', () => {
    for (const url of ['/assets/a-' + hash + '.js', '/app.js', '/app.js?v=', '/app.js?v=latest',
      '/app.js?v=1234', '/app.js?v=' + 'f'.repeat(64), path + '&v=' + hash, path + '&refresh=1',
      '/api/app.js?v=' + hash, '/runtime-config.js?v=' + hash, '/@vite/app.js?v=' + hash,
      '/_cds/app.js?v=' + hash, '/app.json?v=' + hash]) {
      expect(policy(url)['cache-control'], url).not.toContain('immutable');
    }
    for (const response of [{ 'content-type': 'text/html' }, { etag: '"' + 'e'.repeat(64) + '"' },
      { 'content-type': undefined }, { 'content-range': 'bytes 0-5/10' }, { pragma: 'no-cache' }]) {
      expect(policy(path, {}, response)['cache-control']).not.toContain('immutable');
    }
    for (const request of [{ range: 'bytes=0-5' }, { 'x-branch': 'b' }]) {
      expect(policy(path, request)['cache-control']).not.toContain('immutable');
    }
    for (const cc of ['', 'public, max-age=30', 'immutable', 'public, max-age=0, immutable',
      year + ', no-cache', year + ', must-revalidate', year + ', max-age=0']) {
      expect(policy(path, {}, { 'cache-control': cc })['cache-control']).not.toContain('immutable');
    }
    expect(policy(path, {}, {}, 200, 'POST')['cache-control']).not.toContain('immutable');
    for (const status of [206, 302, 304, 409, 500]) {
      expect(policy(path, {}, {}, status)['cache-control']).not.toContain('immutable');
    }
  });

  it('强刷、版本冲突和来源错误不可存储，即使应用错误地声明长缓存', () => {
    for (const request of [{ pragma: 'no-cache' }, ...['max-age=0', 'No-Cache', 'no-store',
      'min-fresh=1, no-cache'].map(cc => ({ 'cache-control': cc }))]) {
      expect(policy(path, request)['cache-control']).toContain('no-store');
    }
    for (const status of [404, 409, 500]) expect(policy(path, {}, {}, status)['cache-control']).toContain('no-store');
  });
});

describe('真实 HTTP 预览代理', () => {
  const servers: http.Server[] = [];
  const cleanup: (() => void)[] = [];
  async function listen(handler: http.RequestListener) {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }
  afterEach(async () => {
    for (const f of cleanup.splice(0)) f();
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
  });

  it.each(['主控', '独立转发器'])('%s 传递应用核验后的缓存与冲突，不改变状态码或正文', async mode => {
    const port = await listen((req, res) => {
      const v = new URL(req.url!, 'http://example.test').searchParams.get('v');
      const conflict = v && v !== hash;
      res.writeHead(conflict ? 409 : 200, { ...upstream, 'cache-control': v ? year : 'no-store' });
      res.end(conflict ? 'conflict' : data);
    });
    let edge: number;
    if (mode === '主控') {
      const root = mkdtempSync(join(tmpdir(), 'cds-asset-'));
      cleanup.push(() => rmSync(root, { force: true, recursive: true }));
      const state = new StateService(join(root, 'state.json'));
      state.load();
      const proxy = new ProxyService(state);
      edge = await listen((req, res) => proxy['proxyRequest'](req, res, 'http://127.0.0.1:' + port,
        { ...scopedRoute(req.headers.host!), branchName: 'fixture' }));
    } else {
      const proxy = new ProxyHandler();
      cleanup.push(() => proxy.destroy());
      edge = await listen((req, res) => void proxy.handle(req, res, {
        _id: 'web', ...scopedRoute(req.headers.host!), upstreamPort: port, weight: 100,
      }));
    }
    for (const [url, force, expected, cache] of [
      [path, false, 200, year], ['/assets/app.js', false, 200, 'no-store'],
      [path, true, 200, 'no-store'], ['/assets/app.js?v=' + '0'.repeat(64), false, 409, 'no-store'],
    ] as const) {
      const response = await fetch('http://127.0.0.1:' + edge + url,
        { headers: force ? { 'cache-control': 'no-cache' } : {} });
      expect(response.status).toBe(expected);
      expect(response.headers.get('cache-control')).toBe(cache);
      expect(await response.text()).toBe(expected === 409 ? 'conflict' : data);
    }
  });
});
