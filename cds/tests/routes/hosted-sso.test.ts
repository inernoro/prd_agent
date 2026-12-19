import http from 'node:http';
import type { Collection } from 'mongodb';
import type { OidcArtifact } from '../../src/infra/auth-store/oidc-store.js';
import express from 'express';
import { describe, it, expect } from 'vitest';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { AuthService } from '../../src/services/auth-service.js';
import { HostedSso } from '../../src/services/hosted-sso.js';
import { createHostedSsoRouter, protectHostedSsoControlBrowser } from '../../src/routes/hosted-sso.js';
import type { BranchEntry, Project, ReleaseTarget } from '../../src/types.js';
import type { StateService } from '../../src/services/state.js';

const origin = new URL('https://cds.example.net');
const siteAddress = 'https://preview.example.net';

describe('hosted SSO administration', () => {
  it('requires a supported runtime, a published same-domain origin and verified owner step-up', async () => {
    const auth = new AuthService({ store: new MemoryAuthStore(), github: null, config: {} });
    const owner = await auth.createLocalUser({ username: 'site-owner', password: 'isolated-owner-password', isSystemOwner: true });
    const meta = { userAgent: null, ipAddress: null };
    const ordinary = await auth.createSessionForUser(owner.id, meta);
    const member = await auth.createLocalUser({ username: 'site-member', password: 'isolated-member-password' });
    const memberSession = await auth.createSessionForUser(member.id, meta);
    const verified = await auth.createSessionForUser(owner.id, { ...meta, passkeyAuthenticated: true });
    const branch = { id: 'site-a', projectId: 'project-a', branch: 'feat/test', services: {} } as BranchEntry;
    const production = 'https://map.example.org';
    const project = { id: branch.projectId, kind: 'git', name: 'Example' } as Project;
    const target = { projectId: project.id, isEnabled: true,
      ssh: { healthcheckUrl: production + '/api/version' } } as ReleaseTarget;
    const state = {
      getProjects: () => [project],
      getReleaseTargets: () => [target],
      updateProject: (_id: string, changes: Partial<Project>) => Object.assign(project, changes),
      getBranch: (id: string) => id === branch.id ? branch : undefined,
      getProject: () => project,
      getBuildProfiles: () => [{ id: 'api', name: 'API', projectId: project.id }],
      getAllBranches: () => [branch],
      save: () => {},
      flush: async () => {},
    } as unknown as StateService;
    const routes = [{ _id: 'a', branchId: branch.id, host: 'preview.example.net', upstreamPort: 9000, weight: 100 }];
    const sso = new HostedSso(origin, state, auth, () => routes);
    const app = express();
    app.use(protectHostedSsoControlBrowser(origin, () => sso));
    app.use(express.json());
    app.use('/api', createHostedSsoRouter({
      auth, state, sso, accepting: () => true,
      hasSystemSession: req => req.headers.cookie === '__Host-cds_token=verified-fixture',
      oidcStore: {} as Collection<OidcArtifact>,
    }));
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener');

    const request = (path: string, token: string, body?: object, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: address.port, path, method: body ? 'PUT' : 'GET',
        headers: { Host: origin.host, Origin: origin.origin, Cookie: '__Host-cds_gh_session=' + token, 'Content-Type': 'application/json', ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
    try {
      const sites = '/api/hosted-sso/sites';
      const payload = { origin: siteAddress, deniedUserIds: [], application: { loginPath: '/auth/start', callbackPath: '/auth/callback' } };
      const panel = '/api/hosted-sso/panel';
      const session = panel + '/session';
      const previewOrigin = { Origin: siteAddress, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-site' };
      const projectProxy = { 'X-CDS-Internal': '1', 'X-CDS-Source-Host': 'preview.example.net' };
      expect((await request(sites + '/site-a', ordinary.token, payload)).status).toBe(403);
      if (Number(process.versions.node.split('.')[0]) < 22) {
        expect((await request(sites + '/site-a', verified.token, payload)).status).toBe(400);
        expect(branch.hostedSso).toBeUndefined();
        expect(JSON.parse((await request(panel + '/status', '', undefined, projectProxy)).body)).toEqual({ enabled: false });
        branch.hostedSso = sso.configure(branch.id, new URL(siteAddress), [], payload.application);
        const guarded = await request(session, ordinary.token, undefined, previewOrigin);
        expect(guarded.status).toBe(403);
        expect(guarded.body).toBe('Forbidden'); // Reached the route; this runtime does not provide OIDC.
        expect(JSON.parse((await request(sites, ordinary.token, undefined, previewOrigin)).body).code).toBe('cds_browser_origin_required');
        return;
      }
      expect((await request(sites + '/site-a', verified.token, { ...payload, origin: 'https://unpublished.example.net' })).status).toBe(409);
      expect((await request(sites + '/site-a', verified.token, payload)).status).toBe(200);
      expect(sso.site(branch.id)?.origin.origin).toBe(siteAddress);
      const read = JSON.parse((await request(sites, verified.token)).body) as { sites: unknown[] };
      expect(read.sites).toMatchObject([
        { id: 'project:project-a', origins: [production], config: null },
        { id: 'site-a', origins: [siteAddress], config: { origin: siteAddress } },
      ]);
      const projectSite = sites + '/project:project-a';
      expect((await request(projectSite, ordinary.token, { ...payload, origin: siteAddress })).status).toBe(409);
      expect((await request(projectSite, ordinary.token, { ...payload, origin: production })).status).toBe(200);
      expect(sso.site('project:project-a')?.origin.origin).toBe(production);
      const clientQuery = '?client_id=cds-site%3Aproject%3Aproject-a';
      const projectReady = '/api/hosted-sso/project-ready' + clientQuery;
      const projectSession = '/api/hosted-sso/project-session' + clientQuery + '&state=' + 'A'.repeat(43);
      const productionOrigin = { Origin: production, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site' };
      expect(JSON.parse((await request(projectReady, '', undefined, productionOrigin)).body)).toEqual({ enabled: true });
      expect((await request(projectReady, '', undefined, { ...productionOrigin, Origin: 'https://unrelated.example.org' })).status).toBe(403);
      expect((await request(projectSession, ordinary.token, undefined, productionOrigin)).status).toBe(403);
      const navigation = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'cross-site' };
      expect((await request(projectSession, ordinary.token, undefined, navigation)).headers.location)
        .toBe(production + '/auth/callback/status?state=' + 'A'.repeat(43) + '&ready=1');
      expect((await request(projectSession, '', undefined, navigation)).headers.location)
        .toBe(production + '/auth/callback/status?state=' + 'A'.repeat(43) + '&ready=0');
      target.isEnabled = false;
      expect(sso.site('project:project-a')).toBeUndefined();
      target.isEnabled = true;
      expect(JSON.parse((await request(panel + '/status', '', undefined, projectProxy)).body)).toEqual({
        enabled: true, panelBinding: true, sessionCheckUrl: `${origin.origin}${panel}/session`,
      });
      expect(JSON.parse((await request(panel + '/status', '')).body)).toEqual({ enabled: false });
      expect(sso.previewAccessTarget('preview.example.net')).toMatchObject({
        projectId: project.id, branchId: branch.id, origin: siteAddress,
      });
      expect(sso.previewAccessTarget('map.example.org')).toBeUndefined();
      expect(sso.previewAccessTarget('unpublished.example.net')).toBeUndefined();
      const allowed = await request(session, ordinary.token, undefined, previewOrigin);
      expect(allowed.status).toBe(200);
      expect(JSON.parse(allowed.body)).toEqual({ ready: true });
      expect(allowed.headers['access-control-allow-origin']).toBe(siteAddress);
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');
      expect(allowed.headers['cache-control']).toBe('no-store');
      const probe = session + '?bindingCheck=1';
      const issue = async () => JSON.parse((await request(probe, ordinary.token, undefined, previewOrigin)).body);
      const hint = await issue();
      expect(hint).toEqual({ ready: true, ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      expect(JSON.parse((await request(probe, '', undefined, previewOrigin)).body)).toEqual({ ready: false });
      const site = sso.site(branch.id)!;
      expect(await sso.consumeBindingCheck({ ...site, projectId: 'other' }, hint.ticket)).toBeUndefined();
      expect(await sso.consumeBindingCheck(site, hint.ticket)).toBeUndefined();
      expect(await sso.consumeBindingCheck({ ...site, id: 'other' }, (await issue()).ticket)).toBeUndefined();
      expect(await sso.consumeBindingCheck({ ...site, revision: 'changed' }, (await issue()).ticket)).toBeUndefined();
      const redeem = async (ticket: string, headers: http.OutgoingHttpHeaders = {}) => {
        return new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request({ hostname: '127.0.0.1', port: address.port, path: panel + '/check', method: 'POST',
            headers: { Host: origin.host, 'Content-Type': 'application/json', ...headers } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
          });
          req.on('error', reject);
          req.end(JSON.stringify({ ticket, clientId: 'cds-site:' + site.id, redirectUri: siteAddress + '/auth/callback' }));
        });
      };
      const one = (await issue()).ticket;
      expect((await redeem(one, previewOrigin)).status).toBe(403);
      const checked = await redeem(one);
      expect(checked.status).toBe(200);
      expect(JSON.parse(checked.body)).toEqual({ sub: owner.id, projectId: project.id });
      expect((await redeem(one)).status).toBe(403);
      // Node's built-in fetch sends Sec-Fetch-Mode even for a server-to-server POST.
      const serverFetch = { 'Sec-Fetch-Mode': 'cors' };
      const next = (await issue()).ticket;
      for (const extra of [
        { Origin: origin.origin }, { Referer: origin.href }, { Cookie: 'project=fixture' },
        { 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Dest': 'empty' }, { 'Sec-Fetch-User': '?1' },
        { 'Sec-Fetch-Mode': 'navigate' }, { 'Sec-Fetch-Mode': 'no-cors' },
      ]) {
        expect((await redeem(next, { ...serverFetch, ...extra })).status).toBe(403);
      }
      const backendCheck = await redeem(next, serverFetch);
      expect(backendCheck.status).toBe(200);
      expect(JSON.parse(backendCheck.body)).toEqual({ sub: owner.id, projectId: project.id });
      expect((await redeem(next, serverFetch)).status).toBe(403);
      const anonymous = await request(session, '', undefined, previewOrigin);
      expect(JSON.parse(anonymous.body)).toEqual({ ready: false });
      const system = await request(session, '', undefined, { ...previewOrigin, Cookie: '__Host-cds_token=verified-fixture' });
      expect(JSON.parse(system.body)).toEqual({ ready: false, switchAccount: true });
      const invalid = await request(session, '', undefined, { ...previewOrigin, Cookie: '__Host-cds_token=expired' });
      expect(JSON.parse(invalid.body)).toEqual({ ready: false });
      const unregistered = await request(session, ordinary.token, undefined, { ...previewOrigin, Origin: 'https://unpublished.example.net' });
      expect(unregistered.status).toBe(403);
      expect(unregistered.headers['access-control-allow-origin']).toBeUndefined();
      expect((await request(session, ordinary.token, {}, previewOrigin)).status).toBe(403);
      expect((await request(sites, ordinary.token, undefined, previewOrigin)).status).toBe(403);
      expect((await request(session, ordinary.token, undefined, { ...previewOrigin, 'Sec-Fetch-Mode': 'no-cors' })).status).toBe(403);
      expect((await request(session, ordinary.token, undefined, { ...previewOrigin, ...projectProxy })).status).toBe(403);
      expect((await request(panel + '/start?returnUrl=/work&switchAccount=true', '', undefined, projectProxy)).status).toBe(303);
      expect((await request(sites + '/site-a', verified.token, { ...payload, deniedUserIds: [owner.id] })).status).toBe(200);
      expect(JSON.parse((await request(session, ordinary.token, undefined, previewOrigin)).body)).toEqual({ ready: false, switchAccount: true });
      expect((await request(sites + '/site-a', verified.token, { ...payload, suspended: true })).status).toBe(200);
      expect(sso.site(branch.id)).toBeUndefined();
      expect((await request(session, ordinary.token, undefined, previewOrigin)).status).toBe(403);
      expect((await request(panel + '/start', '', undefined, projectProxy)).status).toBe(404);
      const path = '/api/hosted-sso/projects/' + project.id;
      const policy = { apiProfileId: 'api', deniedUserIds: [], application: payload.application };
      expect(project.hostedSso).toBeUndefined();
      expect((await request(path, memberSession.token, policy)).status).toBe(403);
      expect((await request(path, ordinary.token, { ...policy, apiProfileId: 'unrelated' })).status).toBe(400);
      expect((await request(path, ordinary.token, policy, previewOrigin)).status).toBe(403);
      expect((await request(path, ordinary.token, policy)).status).toBe(200);
      expect(project.hostedSso).toMatchObject(policy);
      expect((await request(path, ordinary.token, { ...policy, suspended: true })).status).toBe(200);
      expect(project.hostedSso?.suspended).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
