import { describe, expect, it, vi } from 'vitest';
import * as live from '../../src/services/preview-login-check.js';
import { buildPreviewWidgetTag, previewLoginDocument } from '../../src/services/preview-widget-asset.js';
import http, { type IncomingMessage } from 'node:http';
import { EventEmitter } from 'node:events';
import { AuthService } from '../../src/services/auth-service.js';
import { MemoryAuthStore, DEFAULT_SESSION_TTL_MS } from '../../src/infra/auth-store/memory-store.js';
import { OIDC_SESSION_SECONDS } from '../../src/infra/auth-store/oidc-store.js';
import { OIDC_SESSION_MS } from '../../src/routes/hosted-sso.js';
import { HostedSso, hostedProjectDeploymentEnv, isCommonSite, isApplicationPath, previewLoginHint, siteReturnPath, type HostedSsoConfig } from '../../src/services/hosted-sso.js';
import type { BranchEntry } from '../../src/types.js';
import type { RouteRecord } from '../../src/forwarder/types.js';
import type { StateService } from '../../src/services/state.js';

const authority = new URL('https://cds.shared.test');
const origin = new URL('https://map.shared.test');
const application = { loginPath: '/auth/start', callbackPath: '/auth/callback' };

async function fixture() {
  const auth = new AuthService({ store: new MemoryAuthStore(), github: null, config: {} });
  const user = await auth.createLocalUser({ username: 'work-test', password: 'isolated-test-password' });
  const session = await auth.createSessionForUser(user.id, { userAgent: null, ipAddress: null });
  const branch = { id: 'map', projectId: 'map', branch: 'main', hostedSso: undefined as HostedSsoConfig | undefined };
  const routes = [{ _id: 'route-map', host: origin.host, branchId: branch.id, upstreamPort: 9000, weight: 100 }];
  const grants = [{ principalId: 'human:' + user.id, projectId: branch.projectId }];
  const state = {
    getBranch: (id: string) => id === branch.id ? branch : undefined,
    getProject: (id: string) => ({ id, kind: 'git' }),
    getProjectGrants: () => grants,
    getHumanAccessRecoveries: () => ({}),
    getPrincipal: () => undefined,
  } as unknown as StateService;
  return { auth, user, session, routes, grants, branch, sso: new HostedSso(authority, state, auth, () => routes) };
}

describe('CDS hosted SSO', () => {
  it.each([
    [200, 'application/json; charset=utf-8', '{"state":"linked"}', 'linked'],
    [302, 'application/json', '{"state":"linked"}', undefined],
    [200, 'text/html', '{"state":"linked"}', undefined],
    [200, 'application/json', ' '.repeat(1024) + '{"state":"linked"}', undefined],
    [200, 'application/json', '{"state":"unknown"}', undefined],
    [200, 'application/json', '{', undefined],
  ] as const)('bounds the local binding response (%s %s, case %#) without sending browser credentials', async (code, type, body, expected) => {
    const end = vi.fn();
    const request = vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, respond: (res: EventEmitter) => void) => {
      expect(options).toMatchObject({ method: 'POST', hostname: '127.0.0.1', port: 21000, path: live.previewLogin.binding });
      expect(options.headers).toEqual({ Origin: origin.origin, 'X-CDS-Forwarded-Host': origin.host, 'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/json', 'Content-Length': expect.any(Number) });
      const res = Object.assign(new EventEmitter(), { statusCode: code, headers: { 'content-type': type }, complete: true, destroy: vi.fn() });
      respond(res);
      res.emit('data', Buffer.from(body));
      res.emit('end');
      return Object.assign(new EventEmitter(), { end });
    }) as typeof http.request);
    try {
      const result = await live.readPreviewBinding(21000, origin, 'test');
      expect(result.state).toBe(expected);
      expect(result.httpStatus).toBe(code);
      expect(result.reason).toBe(code !== 200 ? 'http-error' : type === 'text/html' ? 'content-type'
        : body.length > 1024 ? 'size-limit' : body === '{' ? 'invalid-json' : expected ?? 'invalid-state');
      expect(end).toHaveBeenCalledWith('{"ticket":"test"}');
      expect(request).toHaveBeenCalledOnce();
    } finally { request.mockRestore(); }
  });

  it('ties the live response to a consumed challenge, the same serving API and the current grant', async () => {
    const { auth, session, user, grants } = await fixture();
    const project = { id: 'map', slug: 'map', kind: 'git', hostedSso: { apiProfileId: 'api',
      application: { loginPath: live.previewLogin.start, callbackPath: live.previewLogin.callback }, deniedUserIds: [], revision: 'rev' } };
    const branch = { id: 'test-id', projectId: project.id, branch: 'main',
      services: { api: { hostPort: 21000, status: 'running' } } } as unknown as BranchEntry;
    const state = {
      getProject: () => project, getBranch: () => branch, getAllBranches: () => [branch],
      getEffectiveProfilesForBranch: () => [], getProjectGrants: () => grants, getPrincipal: () => undefined,
      getHumanAccessRecoveries: () => ({}),
    } as unknown as StateService;
    const host = new URL(hostedProjectDeploymentEnv(state, branch, 'api', 'shared.test', authority).CdsSso__RedirectUri).host;
    const api: RouteRecord = { _id: 'api', host, branchId: branch.id, profileId: 'api',
      upstreamPort: 21000, pathPrefix: '/api/', weight: 100, healthState: 'running' };
    const routes = [api];
    const lookup = vi.fn((requestedHost?: string) => requestedHost === host ? routes : []);
    const sso = new HostedSso(authority, state, auth, lookup, undefined, 'shared.test');
    const list = vi.spyOn(state, 'getAllBranches');
    const profiles = vi.spyOn(state, 'getEffectiveProfilesForBranch');
    const site = sso.site(branch.id)!;
    expect(site?.id).toBe(branch.id);
    expect(lookup).toHaveBeenCalledWith(host);
    expect(list).not.toHaveBeenCalled();
    expect(profiles).not.toHaveBeenCalled();
    type Event = import('../../src/services/server-event-log-store.js').ServerEventRecord;
    const saved: Event[] = [];
    const sink = { record: vi.fn(), recordImmediate: async (record: Partial<Event>) => { saved.unshift(record as Event); },
      findRecent: async () => saved };
    const check = () => sso.livePanelSession(site, session.token, () => false, sink, 'ab123def');
    const linked = { state: 'linked', reason: 'linked', parseState: 'json', httpStatus: 200, contentType: 'application/json',
      responseReceived: true, upstreamRequestId: null, text: '{"state":"linked","hidden":"ignored"}' } as const;
    const upstream = vi.spyOn(live, 'readPreviewBinding');
    try {
      vi.stubEnv('CDS_HOSTED_SSO_ENABLED', '1');
      vi.stubEnv('CDS_PUBLIC_BASE_URL', authority.origin);
      expect(previewLoginHint(state.getProject(project.id), branch, host.split('.')[0], 'shared.test')).toEqual({ host, issuer: authority.origin });
      expect(await sso.livePanelSession(site, session.token, () => false)).toMatchObject({ unsupported: true });
      expect(await sso.livePanelSession(site, null, () => false, sink)).toEqual({ ready: false, switchAccount: false });
      api.upstreamHost = 'other.test';
      expect(await check()).toMatchObject({ unsupported: true });
      delete api.upstreamHost;
      routes.push({ ...api, _id: 'other', pathPrefix: live.previewLogin.binding, profileId: 'other' });
      expect(await check()).toMatchObject({ unsupported: true });
      routes.pop();
      expect(upstream).not.toHaveBeenCalled();
      upstream.mockResolvedValueOnce(linked);
      expect(await check()).toEqual({ ready: false, binding: 'retry' });
      expect(saved[0]).toMatchObject({ projectId: project.id, action: 'preview.binding.response',
        details: { branchId: branch.id, businessRequestId: 'ab123def', error: 'missing-redemption', localDecision: 'retry' } });
      expect(await sso.consumeBindingCheck(site, upstream.mock.calls[0][2])).toBeUndefined();
      upstream.mockResolvedValueOnce({ responseReceived: false, httpStatus: null, contentType: null, upstreamRequestId: null,
        reason: 'timeout', parseState: 'no-response' });
      expect(await check()).toEqual({ ready: false, binding: 'retry' });
      expect(saved[0].details).toMatchObject({ responseReceived: false, error: 'timeout', localDecision: 'retry' });
      upstream.mockImplementation(async (port, origin, ticket) => {
        expect([port, origin.host]).toEqual([21000, host]);
        expect(await sso.consumeBindingCheck(site, ticket)).toEqual({ sub: user.id, projectId: project.id });
        expect(await sso.consumeBindingCheck(site, ticket)).toBeUndefined();
        return linked;
      });
      expect(await check()).toEqual({ ready: true, binding: 'linked', loginPath: live.previewLogin.start });
      expect(saved[0].details).toMatchObject({ httpStatus: 200, localDecision: 'success', snapshot: '{"status":"linked"}' });
      expect(JSON.stringify(saved)).not.toContain(session.token);
      expect(JSON.stringify(saved)).not.toContain('ignored');
      for (const [, , ticket] of upstream.mock.calls) expect(JSON.stringify(saved)).not.toContain(ticket);
      expect(await sso.livePanelSession(site, session.token, () => false, { ...sink, findRecent: async () => [] }))
        .toEqual({ ready: false, binding: 'retry' });
      upstream.mockImplementationOnce(async (_port, _origin, ticket) => {
        await sso.consumeBindingCheck(site, ticket);
        api.upstreamPort++;
        return linked;
      });
      expect(await check()).toEqual({ ready: false, binding: 'retry' });
      api.upstreamPort--;
      upstream.mockImplementationOnce(async (_port, _origin, ticket) => {
        await sso.consumeBindingCheck(site, ticket);
        grants.pop();
        return linked;
      });
      expect(await check()).toEqual({ ready: false, binding: 'retry' });
      expect(await check()).toEqual({ ready: false, switchAccount: true });
    } finally {
      upstream.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('injects only public HTTPS discovery on top-level login pages', () => {
    const eligible = (url: string, dest = 'document') =>
      previewLoginDocument({ url, method: 'GET', headers: { 'sec-fetch-dest': dest } } as IncomingMessage);
    expect(eligible('/login?returnUrl=/')).toBe(true);
    expect(eligible('/login?cdsSso=unbound')).toBe(false);
    expect(eligible('/login?returnUrl=/&code=callback')).toBe(false);
    expect(eligible('/login', 'iframe')).toBe(false);
    expect(previewLoginDocument({ url: '/login', method: 'GET', headers: { 'save-data': 'on' } } as IncomingMessage)).toBe(false);
    expect(eligible('/profile')).toBe(false);
    const tag = (issuer: string, hosted = false) => buildPreviewWidgetTag('', {}, 'b', 'main', '', '', hosted, issuer);
    expect(tag(authority.origin)).toContain('data-cds-login-issuer="https://cds.shared.test"');
    expect(tag(authority.origin)).toContain('<script async ');
    expect(tag(authority.origin)).toContain('<link rel="preconnect" crossorigin="use-credentials" href="https://cds.shared.test">');
    expect(tag(authority.origin)).toContain('fetchpriority="high"');
    expect(tag(authority.origin)).not.toContain('panel/session');
    for (const untouched of [tag(''), tag(authority.origin, true), tag('https://host.invalid/" onload="')]) {
      expect(untouched).not.toMatch(/preconnect|fetchpriority|login-issuer/);
    }
    expect(tag('')).toContain('<script defer ');
    expect(tag(authority.origin, true)).not.toContain('data-cds-login-issuer');
    expect(tag('https://host.invalid/" onload="')).not.toContain('data-cds-login-issuer');
  });

  it('requires a separate origin on the same registrable domain and local paths', () => {
    expect(isCommonSite(authority, origin)).toBe(true);
    expect(isCommonSite(authority, authority)).toBe(false);
    expect(isCommonSite(authority, new URL('https://map.external.test'))).toBe(false);
    expect(isCommonSite(authority, new URL('https://map.shared.test.external.test'))).toBe(false);
    expect(isCommonSite(authority, new URL('http://map.shared.test'))).toBe(false);
    expect(siteReturnPath('/reports/summary?filter=current#sensitive')).toBe('/reports/summary?filter=current');
    expect(siteReturnPath('//external.test')).toBe('/');
    expect(siteReturnPath('/_cds/api/auth')).toBe('/');
    expect(siteReturnPath('/%5C/external.test')).toBe('/');
    expect(isApplicationPath('/auth/start')).toBe(true);
    expect(isApplicationPath('/auth/start?x=y')).toBe(false);
    expect(isApplicationPath('/auth/start#fragment')).toBe(false);
  });

  it('admits just the exact live route of a participating branch', async () => {
    const { sso, branch, routes } = await fixture();
    expect(() => sso.configure(branch.id, new URL('https://unpublished.shared.test'), [], application)).toThrow('unpublished_origin');
    expect(() => sso.configure(branch.id, new URL('https://map.external.test'), [], application)).toThrow('wrong_origin');
    branch.hostedSso = sso.configure(branch.id, origin, [], application);
    expect(sso.siteForHost(origin.host)?.application).toEqual(application);
    routes.push({ ...routes[0], _id: 'route-b', branchId: 'unrelated-branch' });
    expect(sso.site(branch.id)).toBeUndefined();
    routes.splice(1);
    expect(sso.site(branch.id)?.origin.href).toBe(origin.href);
    routes[0].weight = 0;
    expect(sso.site(branch.id)).toBeUndefined();
  });

  it('rechecks route, project, account and session when validating a previously issued grant', async () => {
    const { sso, auth, session, user, branch, routes, grants } = await fixture();
    branch.hostedSso = sso.configure(branch.id, origin, [], application);
    const site = sso.site(branch.id)!;
    expect(await sso.authorized(site, session.token)).toMatchObject({ user: { id: user.id } });
    routes[0].weight = 0;
    expect(await sso.authorized(site, session.token)).toBeNull();
    routes[0].weight = 100;
    const removed = grants.pop()!;
    expect(await sso.authorized(site, session.token)).toBeNull();
    grants.push(removed);
    branch.hostedSso.deniedUserIds.push(user.id);
    expect(await sso.authorized(site, session.token)).toBeNull();
    branch.hostedSso.deniedUserIds.length = 0;
    await auth.logoutAllForUser(user.id);
    expect(await sso.authorized(site, session.token)).toBeNull();
  });

  it('inherits one project policy across separately registered preview clients', async () => {
    const { auth } = await fixture();
    const project = { id: 'map', slug: 'map', kind: 'git', hostedSso: { apiProfileId: 'api', application, deniedUserIds: [], revision: 'test' } };
    const first = { id: 'first-id', projectId: project.id, branch: 'main', services: {} } as BranchEntry;
    const second = { id: 'second-id', projectId: project.id, branch: 'preview', services: {} } as BranchEntry;
    const branchEntries = [first, second];
    const state = {
      getProject: (id: string) => id === project.id ? project : undefined,
      getBranch: (id: string) => branchEntries.find(branch => branch.id === id),
      getAllBranches: () => branchEntries,
      getEffectiveProfilesForBranch: () => [],
    } as unknown as StateService;
    const firstEnv = hostedProjectDeploymentEnv(state, first, 'api', 'shared.test', authority);
    const secondEnv = hostedProjectDeploymentEnv(state, second, 'api', 'shared.test', authority);
    expect(firstEnv.CdsSso__ClientId).toBe('cds-site:first-id');
    expect(secondEnv.CdsSso__ClientId).toBe('cds-site:second-id');
    expect(firstEnv.CdsSso__RedirectUri).not.toBe(secondEnv.CdsSso__RedirectUri);
    expect(hostedProjectDeploymentEnv(state, second, 'web', 'shared.test', authority)).toEqual({});
    expect(hostedProjectDeploymentEnv(state, second, 'api', 'external.test', authority)).toEqual({});

    const routes: RouteRecord[] = branchEntries.flatMap((branch, idx) => {
      const host = new URL([firstEnv, secondEnv][idx].CdsSso__RedirectUri).host;
      return [
        { _id: branch.id + '-web', host, branchId: branch.id, profileId: 'web', upstreamPort: 9010, weight: 100 },
        { _id: branch.id + '-api', host, branchId: branch.id, profileId: 'api', pathPrefix: '/auth', upstreamPort: 9020, weight: 100 },
      ];
    });
    const sso = new HostedSso(authority, state, auth, () => routes, undefined, 'shared.test');
    expect(sso.site(first.id)?.id).toBe(first.id);
    expect(sso.site(second.id)?.id).toBe(second.id);
    expect(sso.siteForHost('external.shared.test')).toBeUndefined();
    const firstHost = routes[0].host;
    const gateway = { ...routes[0], _id: 'gateway', host: 'gateway.shared.test' };
    routes.push(gateway);
    expect(sso.previewSetup(firstHost)).toBeUndefined();
    expect(sso.previewSetup(gateway.host)).toEqual({ mode: 'portal', url: 'https://' + firstHost });
    first.hostedSso = { origin: 'https://' + firstHost, revision: 'old', application, deniedUserIds: [], suspended: true };
    expect(sso.previewSetup(gateway.host)).toEqual({ mode: 'portal', url: 'https://' + firstHost });
    delete first.hostedSso;
    expect(sso.siteForHost(gateway.host)).toBeUndefined();
    expect(sso.previewSetup('external.shared.test')).toBeUndefined();
    routes.push({ ...gateway, _id: 'conflict', branchId: second.id });
    expect(sso.previewSetup(gateway.host)).toBeUndefined();
    routes.pop();
    routes.pop();
    const { hostedSso, ...unregistered } = project;
    const unconfigured = new HostedSso(authority, { ...state, getProject: () => unregistered } as unknown as StateService,
      auth, () => routes, undefined, 'shared.test');
    expect(unconfigured.previewSetup(firstHost)).toEqual({ mode: 'project', url: 'https://cds.shared.test/cds-settings?setupProject=map#auth' });
    expect(unconfigured.siteForHost(firstHost)).toBeUndefined();
    const suspended = new HostedSso(authority, { ...state, getProject: () => ({ ...project, hostedSso: { ...hostedSso, suspended: true } }) } as unknown as StateService,
      auth, () => routes, undefined, 'shared.test');
    expect(suspended.previewSetup(firstHost)).toBeUndefined();

    const blocked = { ...routes[3], _id: 'misrouted-callback', pathPrefix: application.callbackPath, profileId: 'web' };
    routes.push(blocked);
    expect(sso.site(second.id)).toBeUndefined();
    expect(sso.previewSetup(routes[3].host)).toBeUndefined();
    expect(sso.site(first.id)?.id).toBe(first.id);
  });

  it('accepts only the host-prefixed CDS sign-in cookie for site selection', async () => {
    const { sso, session, user } = await fixture();
    const browser = (await sso.browser(undefined))!;
    expect(await sso.rememberCurrent(browser.accounts, 'cds_gh_session=' + session.token)).toBeUndefined();
    expect(await sso.rememberCurrent(browser.accounts, '__Host-cds_gh_session=' + session.token)).toBe(user.id);
  });

  it('uses a 30-day OIDC session window and slides the CDS session only on active authorization', async () => {
    expect(OIDC_SESSION_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(OIDC_SESSION_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const store = new MemoryAuthStore();
    const auth = new AuthService({ store, github: null, config: { sessionTtlMs: DEFAULT_SESSION_TTL_MS } });
    const user = await auth.createLocalUser({ username: 'sliding-preview-user', password: 'isolated-test-password' });
    const started = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const session = await store.createSession({ userId: user.id, ttlMs: DEFAULT_SESSION_TTL_MS, userAgent: null, ipAddress: null }, started);
    const initialExpiry = Date.parse(session.expiresAt);
    const branch = { id: 'map', projectId: 'map', branch: 'main',
      hostedSso: { origin: origin.origin, revision: 'rev-1', deniedUserIds: [], application } };
    const routes = [{ _id: 'route-map', host: origin.host, branchId: branch.id, upstreamPort: 9000, weight: 100 }];
    const state = {
      getBranch: (id: string) => id === branch.id ? branch : undefined,
      getProject: (id: string) => ({ id, kind: 'git' }),
      getProjectGrants: () => [{ principalId: 'human:' + user.id, projectId: branch.projectId }],
      getHumanAccessRecoveries: () => ({}),
      getPrincipal: () => undefined,
    } as unknown as StateService;
    const sso = new HostedSso(authority, state, auth, () => routes);
    const site = sso.site(branch.id)!;

    // 登录页被动探测与后台 UserInfo 校验（默认 renew: false）不得延长即将到期的会话，避免浏览器 Cookie 错过刷新时机
    expect(await sso.panelSession(site, session.token, () => false)).toEqual({ ready: true });
    expect((await sso.authorized(site, session.token))?.renewed).toBe(false);
    expect(Date.parse((await store.findSessionByToken(session.token))!.expiresAt)).toBe(initialExpiry);

    // 被站点拒绝的账号即使传入 renew: true 也不得提前延长底层 CDS 会话，避免无 Set-Cookie 响应吞掉刷新窗口
    branch.hostedSso.deniedUserIds = [user.id];
    const deniedSite = sso.site(branch.id)!;
    expect(await sso.authorized(deniedSite, session.token, { renew: true })).toBeNull();
    expect(Date.parse((await store.findSessionByToken(session.token))!.expiresAt)).toBe(initialExpiry);
    branch.hostedSso.deniedUserIds = [];

    // 浏览器交互授权（renew: true）应滑动底层 CDS 会话并返回 renewed: true 以便路由层同步下发 Set-Cookie
    const renewed = await sso.authorized(site, session.token, { renew: true });
    expect(renewed?.user.id).toBe(user.id);
    expect(renewed?.renewed).toBe(true);
    expect(Date.parse((await store.findSessionByToken(session.token))!.expiresAt)).toBeGreaterThan(initialExpiry + 4 * 24 * 60 * 60 * 1000);

    // 持久化的 Browser 账号映射在剩余寿命低于一半时自动滑动续期并重发 __Host-cds-sso-browser Cookie
    const rows = new Map<string, Record<string, unknown>>();
    const persistence = {
      findOne: async (q: { _id: string; expiresAt: { $gt: Date } }) => {
        const doc = rows.get(q._id);
        return doc && (doc.expiresAt as Date) > q.expiresAt.$gt ? doc : null;
      },
      insertOne: async (doc: Record<string, unknown>) => { rows.set(doc._id as string, doc); },
      updateOne: async (q: { _id: string }, u: { $set: Record<string, unknown> }) => {
        const doc = rows.get(q._id);
        if (doc) Object.assign(doc, u.$set);
      },
      deleteMany: async () => ({ deletedCount: 0 }),
    } as unknown as ConstructorParameters<typeof HostedSso>[4];
    const persistentSso = new HostedSso(authority, state, auth, () => routes, persistence);
    const created = (await persistentSso.browser(undefined))!;
    expect(created.newCookie).toContain('__Host-cds-sso-browser=');
    const cookieHeader = created.newCookie!.split(';', 1)[0];
    expect((await persistentSso.browser(cookieHeader))?.newCookie).toBeUndefined();
    const storedDoc = rows.get(created.accounts.id!)!;
    const nearExpiry = new Date(Date.now() + 5 * 24 * 3_600_000);
    storedDoc.expiresAt = nearExpiry;
    const slid = (await persistentSso.browser(cookieHeader))!;
    expect(slid.newCookie).toContain('__Host-cds-sso-browser=');
    expect((storedDoc.expiresAt as Date).getTime()).toBeGreaterThan(Date.now() + 25 * 24 * 3_600_000);
  });
});
