import { describe, expect, it } from 'vitest';
import { AuthService } from '../../src/services/auth-service.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { HostedSso, hostedProjectDeploymentEnv, isCommonSite, isApplicationPath, siteReturnPath, type HostedSsoConfig } from '../../src/services/hosted-sso.js';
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
});
