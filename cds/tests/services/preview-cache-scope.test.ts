import { createHash } from 'node:crypto';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProxyHandler } from '../../src/forwarder/proxy-handler.js';
import { resolveRoute } from '../../src/forwarder/route-resolver.js';
import { ForwarderRoutePublisher } from '../../src/services/forwarder-route-publisher.js';
import { previewCacheScope } from '../../src/services/preview-cache-policy.js';
import { ProxyService } from '../../src/services/proxy.js';
import type { StateService } from '../../src/services/state.js';
import type { CdsConfig } from '../../src/types.js';

const year = 'public, max-age=31536000, immutable';
const revalidate = 'no-cache, must-revalidate';
const sha = (body: string) => createHash('sha256').update(body).digest('hex');
const assets = Array.from({ length: 23 }, (_, i) => {
  const ext = i < 5 ? 'js' : i < 21 ? 'css' : 'svg';
  const mime = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[ext];
  const body = { js: 'void ' + i, css: '.a' + i + '{}', svg: '<svg width="' + i + '"/>' }[ext];
  const file = '/assets/' + i + '.' + ext;
  const key = i === 0 ? '_contentHash' : 'v';
  const url = file + '?' + key + '=' + sha(body);
  return { url, file, key, mime, body };
});
const target = assets[0].url;
const rule = (projectId: string, urls = [target]) => ({
  id: 'release', projectId, branchId: projectId + '-one', profileId: 'web', host: 'one-' + projectId + '.invalid', urls,
});
const a = rule('alpha');
const b = rule('beta');

afterEach(() => vi.restoreAllMocks());

// Real routing, route publication/serialization and response streams. Only disk and HTTP transport are stubbed.
function fixture(mode: string) {
  const projects = ['alpha', 'beta'].map(id => ({
    id, slug: id, customEnv: { UNRELATED: 'never-copy-to-routes' } as Record<string, string>,
  }));
  const entries = projects.flatMap(project => ['one', 'two'].map(branch => ({
    id: project.id + '-' + branch, branch, projectId: project.id, status: 'running',
    services: {
      web: { profileId: 'web', hostPort: 8100, status: 'running' },
      other: { profileId: 'other', hostPort: 8200, status: 'running' },
    },
  })));
  const state = {
    getProjects: () => projects, getProject: (id: string) => projects.find(p => p.id === id),
    getAllBranches: () => entries, findBranchByAlias: () => undefined, getBuildProfiles: () => [],
    getState: () => ({ branches: Object.fromEntries(entries.map(e => [e.id, e])) }),
    getEffectiveProfilesForBranch: () => [{ id: 'web' }, { id: 'other', pathPrefixes: ['/other/'] }],
  } as unknown as StateService;
  const rootDomains = ['alias.invalid', 'invalid'];
  const publisher = new ForwarderRoutePublisher({ state, rootDomains, outputPath: 'unused' });
  vi.spyOn(publisher as unknown as { writeAtomic: () => void }, 'writeAtomic').mockImplementation(() => {});
  const master = new ProxyService(state, { rootDomains } as CdsConfig);
  master.setResolveUpstream((_branch, profile) => profile === 'web' ? 'http://web.invalid:8100' : 'http://other.invalid:8200');
  const forwarder = new ProxyHandler();
  const transport = vi.spyOn(http, 'request');
  function publicAsset(url: string) {
    const { body, mime } = assets.find(asset => asset.url === url) ?? assets[0];
    return { status: 200, body, mime, cache: year };
  }
  async function send(host: string, url = target, method = 'GET', origin = publicAsset(url),
    request: IncomingHttpHeaders = {}, response: IncomingHttpHeaders = {}) {
    transport.mockImplementationOnce(((opts: http.RequestOptions, receive: (res: Readable) => void) => {
      expect(opts.path).toBe(url);
      expect(opts.method).toBe(method);
      const stream = Object.assign(Readable.from([Buffer.from(origin.body)]), {
        statusCode: origin.status, headers: { 'content-type': origin.mime, 'cache-control': origin.cache,
          'cdn-cache-control': origin.cache, ...response },
      });
      const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
      sink.once('finish', () => receive(stream));
      return sink;
    }) as typeof http.request);
    const req = Object.assign(Readable.from([]), { url, method, headers: { host, ...request } }) as IncomingMessage;
    const headers: IncomingHttpHeaders = {};
    let body = '';
    const res = Object.assign(new Writable({ write(chunk, _encoding, done) { body += chunk; done(); } }), {
      statusCode: 0, getHeader: (name: string) => headers[name.toLowerCase()],
      setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
      writeHead(status: number, result: IncomingHttpHeaders) { this.statusCode = status; Object.assign(headers, result); },
    });
    const done = finished(res);
    if (mode === '主代理') master.handleRequest(req, res as unknown as ServerResponse);
    else {
      // 独立转发入口用主机名选路，原始 Host 仍交给响应策略。
      const hostname = host.split(':')[0];
      const route = resolveRoute(publisher.getPublishedRoutes(hostname), hostname, url);
      expect(route).toBeTruthy();
      await forwarder.handle(req, res as unknown as ServerResponse, route);
    }
    await done;
    return { status: res.statusCode, body, cache: headers['cache-control'], mime: headers['content-type'],
      cdn: headers['cdn-cache-control'], profile: headers['x-cds-profile'] };
  }
  return { projects, publisher, send, close: () => forwarder.destroy() };
}

describe.each(['主代理', '独立转发器'])('%s 项目缓存范围', mode => {
  it('带有效端口的 Host 与已发布的主机名一致，别名和异常端口不放宽', async ({ onTestFinished }) => {
    const { projects, publisher, send, close } = fixture(mode);
    onTestFinished(close);
    projects[0].customEnv.CDS_PREVIEW_CACHE_RULES = JSON.stringify([a]);
    expect(publisher.publishNow()).toBe(true);
    for (const host of [a.host, a.host + ':443', a.host.toUpperCase() + ':8443']) {
      expect((await send(host)).cache, host).toBe(year);
    }
    for (const host of ['one-alpha.alias.invalid:443', a.host + ':65536', a.host + ':443:1', a.host + ':invalid']) {
      expect((await send(host)).cache, host).toBe(revalidate);
    }
  });

  it('未配置的预览项目保留非静态 GET 和 POST 的源站短缓存', async ({ onTestFinished }) => {
    const { projects, publisher, send, close } = fixture(mode);
    onTestFinished(close);
    projects[0].customEnv.CDS_PREVIEW_CACHE_RULES = JSON.stringify([a]);
    expect(publisher.publishNow()).toBe(true);
    for (const [method, url, mime] of [
      ['GET', '/readme.txt', 'text/plain'], ['GET', '/public-feed', 'application/json'],
      ['POST', '/public-feed', 'application/json'], ['GET', '/assets/notes', 'text/plain'],
    ]) {
      const origin = { status: 200, body: '{}', mime, cache: 'public, max-age=60' };
      expect(await send(b.host, url, method, origin)).toMatchObject({ ...origin, cdn: origin.cache });
    }
  });

  it('清单不放宽身份请求、Set-Cookie、私有响应、HTML、API 和源站拒绝的 HEAD', async ({ onTestFinished }) => {
    const { projects, publisher, send, close } = fixture(mode);
    onTestFinished(close);
    projects[0].customEnv.CDS_PREVIEW_CACHE_RULES = JSON.stringify([a]);
    expect(publisher.publishNow()).toBe(true);
    for (const name of ['cookie', 'authorization', 'x-api-key', 'x-ai-access-key', 'x-cds-token', 'x-branch']) {
      expect((await send(a.host, target, 'GET', undefined, { [name]: 'fixture' })).cache).not.toContain('immutable');
    }
    for (const response of [{ 'set-cookie': ['fixture=1'] }, { 'cache-control': 'private, max-age=60' },
      { 'content-type': 'text/html' }, { vary: 'Cookie' }]) {
      const result = await send(a.host, target, 'GET', undefined, {}, response);
      expect(result.status).toBe(200);
      expect(result.cache).toContain('no-cache');
    }
    expect((await send(a.host, '/api' + target)).cache).toBe(revalidate);
    const denied = { status: 401, body: '', mime: 'application/json', cache: 'no-store' };
    expect(await send(a.host, target, 'HEAD', denied)).toMatchObject(denied);
  });

  it('保留原规则与顺序，单独添加、撤回并恢复 alpha，beta 不变', async ({ onTestFinished }) => {
    const { projects: [alpha, beta], publisher, send, close } = fixture(mode);
    onTestFinished(close);
    const before = [{ ...a, id: 'z', urls: [assets[1].url] }, { ...a, id: 'a', urls: [assets[2].url] }];
    const original = JSON.stringify(before);
    const other = JSON.stringify([b]);
    alpha.customEnv.CDS_PREVIEW_CACHE_RULES = original;
    beta.customEnv.CDS_PREVIEW_CACHE_RULES = other;
    async function verify(expected: string) {
      expect(publisher.publishNow()).toBe(true);
      expect(JSON.stringify(publisher.getPublishedRoutes())).not.toContain('never-copy-to-routes');
      expect((await send(a.host)).cache).toBe(expected);
      expect((await send(b.host)).cache).toBe(year);
      for (const item of before) expect((await send(a.host, item.urls[0])).cache).toBe(year);
      expect(beta.customEnv.CDS_PREVIEW_CACHE_RULES).toBe(other);
      return publisher.getPublishedRoutes();
    }
    const baseline = await verify(revalidate);
    const change = { ...a, urls: [target, target.replace('/assets/', '/other/')] };
    const active = JSON.stringify([...before, change]);
    alpha.customEnv.CDS_PREVIEW_CACHE_RULES = active;
    const changed = await verify(year);
    expect((await send('two-alpha.invalid')).cache).toBe(revalidate);
    expect((await send('one-alpha.alias.invalid')).cache).toBe(revalidate);
    expect(await send(a.host, change.urls[1])).toMatchObject({ profile: 'other', cache: revalidate });
    for (const url of [target.replace('/0.', '/unlisted.'), target.replace('/assets/', '/Assets/'),
      target.replace('_contentHash', 'v'), target.replace(sha(assets[0].body), sha('different')), target + '&extra=1']) {
      expect((await send(a.host, url)).cache, url).toBe(revalidate);
    }
    for (const method of ['POST', 'PATCH', 'DELETE', 'OPTIONS']) expect((await send(a.host, target, method)).cache).toBe(revalidate);
    const rules = JSON.parse(alpha.customEnv.CDS_PREVIEW_CACHE_RULES) as typeof before;
    alpha.customEnv.CDS_PREVIEW_CACHE_RULES = JSON.stringify(rules.filter(r => r.id !== change.id));
    expect(alpha.customEnv.CDS_PREVIEW_CACHE_RULES).toBe(original);
    expect(await verify(revalidate)).toEqual(baseline);
    alpha.customEnv.CDS_PREVIEW_CACHE_RULES = active;
    expect(await verify(year)).toEqual(changed);
    expect(publisher.publishNow()).toBe(false);
  });

  it('5 JS、16 CSS、2 SVG 各九种 GET，保留状态、类型、正文及源站限制', async ({ onTestFinished }) => {
    const { projects, publisher, send, close } = fixture(mode);
    onTestFinished(close);
    projects[0].customEnv.CDS_PREVIEW_CACHE_RULES = JSON.stringify([rule('alpha', assets.map(x => x.url))]);
    expect(publisher.publishNow()).toBe(true);
    const counts = { immutable: 0, noStore: 0, conflict: 0 };
    for (const { file, url, key, body, mime } of assets) {
      const wrong = sha('wrong-' + body);
      const bad = file + '?' + key + '=' + wrong;
      for (const variant of [url, file, url + '&refresh=1', url + '&extra=1', url + '&' + key + '=' + sha(body),
        file + '?wrong=' + sha(body), bad, url + '&' + key + '=' + wrong, bad + '&' + key + '=' + sha(body)]) {
        const conflict = new URLSearchParams(variant.split('?')[1]).getAll(key).some(value => value !== sha(body));
        const cache = variant === url ? year : 'no-store';
        const origin = { status: conflict ? 409 : 200, mime: conflict ? 'application/json' : mime,
          body: conflict ? '{"error":"conflict"}' : body, cache };
        const result = await send(a.host, variant, 'GET', origin);
        expect(result, variant).toMatchObject({ ...origin, cdn: cache, profile: 'web' });
        if (result.status === 409) counts.conflict++;
        else if (result.cache === year) counts.immutable++;
        else counts.noStore++;
      }
    }
    expect(counts).toEqual({ immutable: 23, noStore: 115, conflict: 69 });
  });
});

it('只有所属项目和精确路由获得清单，错误配置不放宽', () => {
  const scope = (value: string, route = a) => previewCacheScope({ id: a.projectId, customEnv: { CDS_PREVIEW_CACHE_RULES: value } }, route);
  for (const value of ['', '{', '{}', '[null]', JSON.stringify([b]), JSON.stringify([a, a]),
    ...['/api/', '/_cds/', '/../', '/%61ssets/'].map(prefix => JSON.stringify([{ ...a, urls: [target.replace('/assets/', prefix)] }]))]) {
    expect(scope(value)).toBeUndefined();
  }
  const withPort = { ...a, host: a.host + ':443' };
  expect(scope(JSON.stringify([withPort]), withPort)).toBeUndefined();
  for (const key of ['projectId', 'branchId', 'host', 'profileId']) {
    expect(scope(JSON.stringify([a]), { ...a, [key]: 'other' })).toBeUndefined();
  }
});
