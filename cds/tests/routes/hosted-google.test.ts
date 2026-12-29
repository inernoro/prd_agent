import http from 'node:http';
import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleSettings } from '../../src/services/google-settings.js';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { Collection } from 'mongodb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OidcArtifact } from '../../src/infra/auth-store/oidc-store.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { AuthService } from '../../src/services/auth-service.js';
import { HostedSso, hostedProjectDeploymentEnv } from '../../src/services/hosted-sso.js';
import { createHostedSsoRouter, protectHostedSsoControlBrowser } from '../../src/routes/hosted-sso.js';
import { digest, randomToken } from '../../src/services/google-identity.js';
import type { StateService } from '../../src/services/state.js';
import type { BranchEntry } from '../../src/types.js';

const authority = new URL('https://cds.shared.test');
const root = '/api/hosted-sso/google/';
const callback = authority.origin + root + 'callback';
const localPath = '/api/v1/auth/methods/google/callback';
const production = 'https://map.example.org';
const application = { loginPath: '/api/v1/auth/cds/start', callbackPath: '/api/v1/auth/cds/callback' };
const project = { id: 'map', slug: 'map', kind: 'git',
  hostedSso: { apiProfileId: 'api', application, deniedUserIds: [], revision: 'r1', suspended: false },
  productionHostedSso: { origin: production, application, deniedUserIds: [], revision: 'prod' } };
const branches = ['a', 'b'].map(id => ({ id, projectId: 'map', branch: id, services: {} } as BranchEntry));
const state = {
  getProject: (id: string) => id === project.id ? project : undefined,
  getBranch: (id: string) => branches.find(b => b.id === id),
  getAllBranches: () => branches, getEffectiveProfilesForBranch: () => [],
  getReleaseTargets: () => [{ projectId: project.id, isEnabled: true, ssh: { healthcheckUrl: production + '/api/version' } }],
} as unknown as StateService;
const sites = branches.map(branch => {
  const env = hostedProjectDeploymentEnv(state, branch, 'api', 'shared.test', authority);
  return { client_id: env.CdsSso__ClientId, redirect_uri: new URL(env.CdsSso__RedirectUri).origin + localPath };
});
const prod = { client_id: 'cds-site:project:map', redirect_uri: production + localPath };
const routes = sites.map((site, i) => ({ _id: 'api-' + i, host: new URL(site.redirect_uri).host,
  branchId: branches[i].id, profileId: 'api', pathPrefix: '/api', upstreamPort: 9000, weight: 100 }));
const records = new Map<string, OidcArtifact>();
const oidcStore = {
  findOne: async ({ _id }: { _id: string }) => records.get(_id) ?? null,
  insertOne: async (record: OidcArtifact) => {
    if (records.has(record._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
    records.set(record._id, record);
  },
  updateOne: async (filter: { _id: string; 'googleSettings.version': string }, update: { $set: Partial<OidcArtifact> }) => {
    const record = records.get(filter._id);
    if (!record || record.googleSettings?.version !== filter['googleSettings.version']) return { matchedCount: 0 };
    records.set(filter._id, { ...record, ...update.$set });
    return { matchedCount: 1 };
  },
  findOneAndDelete: async ({ _id, expiresAt }: { _id: string; expiresAt: { $gt: Date } }) => {
    const record = records.get(_id);
    if (!record?.expiresAt || record.expiresAt <= expiresAt.$gt) return null;
    records.delete(_id);
    return record;
  },
} as unknown as Collection<OidcArtifact>;

const auth = new AuthService({ store: new MemoryAuthStore(), github: null, config: {} });
const sso = new HostedSso(authority, state, auth, () => routes, oidcStore, 'shared.test');
const app = express();
app.use(protectHostedSsoControlBrowser(authority, () => sso));
app.use(express.json());
app.use('/api', createHostedSsoRouter({ auth, state, sso, accepting: () => true,
  hasSystemSession: () => false, oidcStore }));
const server = http.createServer(app);
const keys = generateKeyPair('RS256');
const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

function request(path: string, headers: Record<string, string> = {}, body?: object) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: address.port, path: root + path, method: body ? path.startsWith('settings/') ? 'PUT' : 'POST' : 'GET',
      headers: { Host: authority.host, 'Content-Type': 'application/json', ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

async function start(site = sites[0]) {
  const nonce = randomToken(), state = randomToken(), verifier = randomToken();
  const query = new URLSearchParams({ ...site, state, nonce, code_challenge: digest(verifier), code_challenge_method: 'S256' });
  const res = await request('authorize?' + query, navigation);
  expect(res.status).toBe(302);
  const url = new URL(res.headers.location!);
  expect(url.origin).toBe('https://accounts.google.com');
  expect(url.searchParams.get('redirect_uri')).toBe(callback);
  expect(url.searchParams.get('state')).not.toBe(state);
  expect(url.searchParams.get('nonce')).toBe(nonce);
  expect(url.href).not.toContain(site.redirect_uri);
  const cookie = res.headers['set-cookie']![0];
  expect(cookie).toMatch(/^__Host-cds-google=.*HttpOnly; Secure; SameSite=Lax/);
  const browser = { ...navigation, Cookie: cookie.split(';')[0] };
  expect(url.searchParams.get('code_challenge')).toBe(digest(browser.Cookie.split('=')[1]));
  const path = 'callback?state=' + url.searchParams.get('state') + '&code=upstream-only';
  return { nonce, state, verifier, url, browser, path };
}

async function google(nonce: string, overrides: Record<string, unknown> = {}, wrongKey = false) {
  const { privateKey, publicKey } = await keys;
  const id_token = await new SignJWT({ nonce, sub: 'upstream-sub', email: 'member@example.com', email_verified: true,
    iss: 'https://accounts.google.com', aud: 'preview-client', ...overrides })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuedAt().setExpirationTime('3m')
    .sign(wrongKey ? (await generateKeyPair('RS256')).privateKey : privateKey);
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ id_token, access_token: 'never-return' });
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'test' }] });
    throw new Error('unexpected endpoint ' + init.method);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe.runIf(Number(process.versions.node.split('.')[0]) >= 22)('CDSIdentity Google', () => {
  beforeAll(async () => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    records.clear();
    vi.stubEnv('CDS_SECRET_KEY', 'isolated-test-key');
    project.hostedSso.revision = 'r1';
    project.hostedSso.suspended = false;
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', 'map');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PREVIEW_CLIENT_ID', 'preview-client');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PREVIEW_CLIENT_SECRET', 'test-secret');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PRODUCTION_CLIENT_ID', 'production-client');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PRODUCTION_CLIENT_SECRET', 'prod-secret');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network disabled')));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const endpoint = 'settings/map/preview';
  const input = { enabled: true, version: '', clientId: 'test-client.apps.googleusercontent.com', clientSecret: 'private-input-only' };
  async function login(isSystemOwner: boolean) {
    const user = await auth.createLocalUser({ username: 'test-' + randomToken().slice(0, 8).toLowerCase().replace(/_/g, 'x'),
      password: 'isolated-session-password', isSystemOwner });
    const session = await auth.createSessionForUser(user.id, { userAgent: null, ipAddress: null, passkeyAuthenticated: true });
    return { Origin: authority.origin, Cookie: '__Host-cds_gh_session=' + session.token };
  }

  it('requires a recently verified administrator on the control origin for writes', async () => {
    const member = await login(false);
    const admin = await login(true);
    expect((await request(endpoint)).status).toBe(403);
    expect((await request(endpoint, member)).status).toBe(403);
    expect((await request(endpoint, member, input)).status).toBe(403);
    expect((await request(endpoint, { ...admin, Origin: 'https://other.test' }, input)).status).toBe(403);
    expect((await request('settings/unregistered/production', admin, input)).status).toBe(404);
    expect((await request('settings/map/both', admin, input)).status).toBe(404);
    expect((await request(endpoint, admin, { ...input, clientSecret: '' })).status).toBe(400);
    expect((await request(endpoint, admin, { ...input, callback: production })).status).toBe(400);
    expect((await request(endpoint, admin, { ...input, clientId: 'not-a-web-client' })).status).toBe(400);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 3600_000);
      expect((await request(endpoint, admin, input)).status).toBe(403);
    } finally { vi.useRealTimers(); }
    expect(records.size).toBe(0);
  });

  it('saves from the dashboard without environment credentials, masks readback and applies changes immediately', async () => {
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', '');
    const admin = await login(true);
    const read = async () => JSON.parse((await request(endpoint, admin)).body);
    const ready = async (site: typeof prod) => JSON.parse((await request('ready?' + new URLSearchParams(site))).body).enabled;
    expect(await read()).toMatchObject({ callback, source: 'none', hasSecret: false, registered: true });
    const response = await request(endpoint, admin, input);
    expect(response.status).toBe(200);
    const saved = JSON.parse(response.body);
    expect(await read()).toEqual(saved);
    expect(saved).toMatchObject({ source: 'dashboard', hasSecret: true, clientId: input.clientId, enabled: true });
    expect(saved).not.toHaveProperty('clientSecret');
    expect(JSON.stringify([saved, ...records.values()])).not.toContain(input.clientSecret);
    expect([...records.values()][0].googleSettings?.keyScope).toBe('system');
    expect(await ready(sites[0])).toBe(true);
    expect(await ready(sites[1])).toBe(true);
    expect(await ready(prod)).toBe(false);
    const flow = await start();
    expect(flow.url.searchParams.get('client_id')).toBe(input.clientId);
    expect((await request(endpoint, admin, input)).status).toBe(409);
    expect((await request(endpoint, admin, { ...input, version: saved.version,
      clientId: 'other.apps.googleusercontent.com', clientSecret: '' })).status).toBe(400);
    const paused = await request(endpoint, admin, { ...input, version: saved.version, enabled: false, clientSecret: '' });
    expect(paused.status).toBe(200);
    expect(await ready(sites[0])).toBe(false);
    await request(endpoint, admin, { ...input, version: JSON.parse(paused.body).version, clientSecret: '' });
    expect(await ready(sites[0])).toBe(true);
    expect((await request(flow.path, flow.browser)).status).toBe(403);
    const next = await start();
    const provider = await google(next.nonce, { aud: input.clientId });
    const returned = await request(next.path, next.browser);
    expect(new URL(returned.headers.location!).searchParams.has('code')).toBe(true);
    expect((provider.mock.calls[0][1].body as URLSearchParams).get('client_secret')).toBe(input.clientSecret);
  });

  it('does not resurrect old environment credentials when an administrator pauses a configured login', async () => {
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PREVIEW_CLIENT_ID', input.clientId);
    const admin = await login(true);
    const legacy = JSON.parse((await request(endpoint, admin)).body);
    expect(legacy).toMatchObject({ source: 'environment', enabled: true, hasSecret: true });
    const flow = await start();
    await google(flow.nonce, { aud: input.clientId });
    const res = await request(flow.path, flow.browser);
    const code = new URL(res.headers.location!).searchParams.get('code');
    expect(code).toHaveLength(43);
    const paused = await request(endpoint, admin, { ...input, enabled: false, clientSecret: '' });
    expect(JSON.parse(paused.body)).toMatchObject({ source: 'dashboard', enabled: false, hasSecret: true });
    expect(JSON.parse((await request('ready?' + new URLSearchParams(sites[0]))).body).enabled).toBe(false);
    expect((await request(endpoint, admin, { ...input, version: JSON.parse(paused.body).version })).status).toBe(200);
    expect((await request('exchange', {}, { ...sites[0], code, code_verifier: flow.verifier })).status).toBe(400);
  });

  it('keeps dashboard overrides authoritative on key failure and prevents stale concurrent overwrites', async () => {
    const admin = await login(true);
    const attempts = await Promise.all([request(endpoint, admin, input), request(endpoint, admin, input)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
    vi.stubEnv('CDS_SECRET_KEY', 'different-test-key');
    expect((await request(endpoint, admin)).status).toBe(503);
    expect((await request('ready?' + new URLSearchParams(sites[0]))).status).toBe(503);
    expect((await request(endpoint, admin, input)).status).toBe(503);
    expect(JSON.parse((await request('ready?' + new URLSearchParams(prod))).body).enabled).toBe(true);
  });

  it('recovers only the matching private link after interrupted node key publication', async () => {
    vi.stubEnv('CDS_SECRET_KEY', '');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', '');
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'google-key-')));
    try {
      const settings = new GoogleSettings(oidcStore, authority.origin, directory);
      const saved = await settings.save('map', 'preview', input);
      const folder = join(directory, '.cds', 'identity-google');
      const file = join(folder, 'node.key');
      const temporary = join(folder, '.' + 'a'.repeat(32));
      linkSync(file, temporary);
      expect(await settings.describe('map', 'preview')).toEqual(saved);
      expect(existsSync(temporary)).toBe(false);
      const unrelated = join(directory, '.' + 'a'.repeat(32));
      linkSync(file, unrelated);
      await expect(settings.describe('map', 'preview')).rejects.toThrow('Invalid credential file');
      expect(existsSync(unrelated)).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('can restart without a manually configured sealing key, and isolates project and tier', async () => {
    vi.stubEnv('CDS_SECRET_KEY', '');
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', '');
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'google-config-')));
    try {
      const settings = new GoogleSettings(oidcStore, authority.origin, directory);
      const saved = await settings.save('map', 'preview', input);
      expect([...records.values()][0].googleSettings?.keyScope).toBe('node');
      const restarted = new GoogleSettings(oidcStore, authority.origin, directory);
      expect(await restarted.describe('map', 'preview')).toEqual(saved);
      expect(await restarted.provider('other', 'preview')).toBeUndefined();
      expect(await restarted.provider('map', 'production')).toBeUndefined();
      const other = new GoogleSettings(oidcStore, authority.origin, join(directory, 'other'));
      await expect(other.provider('map', 'preview')).rejects.toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('uses one fixed Google callback for independently published branches and a separate production client', async () => {
    expect(sites[0].redirect_uri).not.toBe(sites[1].redirect_uri);
    for (const site of [...sites, prod]) {
      const ready = await request('ready?' + new URLSearchParams(site));
      expect(JSON.parse(ready.body)).toEqual({ enabled: true });
      const { url } = await start(site);
      expect(url.searchParams.get('client_id')).toBe(site === prod ? 'production-client' : 'preview-client');
    }
  });

  it('accepts a verified subject only once, only for its original client, browser, nonce and S256 proof', async () => {
    const flow = await start(sites[1]);
    const upstream = await google(flow.nonce);
    expect((await request(flow.path, navigation)).status).toBe(400);
    const response = await request(flow.path, flow.browser);
    expect(response.status).toBe(302);
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect((await request(flow.path, flow.browser)).status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    const form = upstream.mock.calls[0][1].body as URLSearchParams;
    expect(form.get('redirect_uri')).toBe(callback);
    expect(form.get('code_verifier')).toBe(flow.browser.Cookie.split('=')[1]);
    const target = new URL(response.headers.location!);
    expect(target.origin + target.pathname).toBe(sites[1].redirect_uri);
    expect(target.searchParams.get('state')).toBe(flow.state);
    const code = target.searchParams.get('code')!;
    expect(code).toHaveLength(43);
    const proof = { code, code_verifier: flow.verifier, ...sites[1] };
    const forbidden = await request('exchange', { Origin: authority.origin }, proof);
    expect(forbidden.status).toBe(403);
    expect(JSON.parse(forbidden.body)).toEqual({ error: 'access_denied' });
    expect((await request('exchange', {}, { ...proof, ...sites[0] })).status).toBe(400);
    expect((await request('exchange', {}, { ...proof, code_verifier: randomToken() })).status).toBe(400);
    const attempts = await Promise.all([request('exchange', {}, proof), request('exchange', {}, proof)]);
    expect(attempts.map(a => a.status).sort()).toEqual([200, 400]);
    expect(JSON.parse(attempts.find(a => a.status === 400)!.body)).toEqual({ error: 'invalid_grant' });
    const result = JSON.parse(attempts.find(a => a.status === 200)!.body);
    expect(result).toEqual({ nonce: flow.nonce, maskedEmail: 'm***@example.com', sub: digest('["map","preview","upstream-sub"]') });
    const evidence = [...records.values()];
    expect(evidence).toMatchObject([{ model: 'GoogleAudit', status: 200, idTokenPresent: true },
      { model: 'GoogleAudit', status: 200, keyCount: 1 },
      { model: 'GoogleVerification', outcome: 'verified', fields: { sub: 'valid', nonce: 'valid' } }]);
    expect(new Set(evidence.map(entry => entry._id.split(':')[1])).size).toBe(1);
    expect(JSON.stringify([response.headers.location, evidence, result])).not.toMatch(/test-secret|upstream-only|never-return|member@|upstream-sub/);
  });

  it('refuses foreign callbacks, missing credentials, wrong hosts and unregistered projects', async () => {
    const ready = async (site = sites[0]) => JSON.parse((await request('ready?' + new URLSearchParams(site))).body).enabled;
    expect(await ready({ ...sites[0], redirect_uri: sites[1].redirect_uri })).toBe(false);
    expect(await ready({ ...sites[0], redirect_uri: sites[0].redirect_uri + '?next=https://other.test' })).toBe(false);
    expect((await request('ready', { Host: 'other.test' })).status).toBe(404);
    expect((await request('authorize', { ...navigation, 'Sec-Fetch-Mode': 'cors' })).status).toBe(403);
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PREVIEW_CLIENT_SECRET', '');
    expect(await ready()).toBe(false);
    expect(await ready(prod)).toBe(true);
    vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', 'other');
    expect(await ready(prod)).toBe(false);
  });

  it('rejects a reassigned API path or an archived preview even with its previous client ID', async () => {
    const ready = async () => JSON.parse((await request('ready?' + new URLSearchParams(sites[0]))).body).enabled;
    routes.push({ ...routes[0], _id: 'override', pathPrefix: localPath, profileId: 'web' });
    try { expect(await ready()).toBe(false); } finally { routes.pop(); }
    branches[0].archive = { archivedAt: 'now', retireAt: 'later', actor: 'owner', reason: 'test' };
    try { expect(await ready()).toBe(false); } finally { delete branches[0].archive; }
  });

  it('checks revision and expiry even before TTL cleanup, and denies exchange after suspension', async () => {
    const flow = await start();
    project.hostedSso.revision = 'r2';
    expect((await request(flow.path, flow.browser)).status).toBe(403);
    const stale = await start();
    for (const entry of records.values()) entry.expiresAt = new Date(0);
    expect((await request(stale.path, stale.browser)).status).toBe(400);
    const active = await start();
    await google(active.nonce);
    const res = await request(active.path, active.browser);
    const proof = { ...sites[0], code: new URL(res.headers.location!).searchParams.get('code'), code_verifier: active.verifier };
    project.hostedSso.suspended = true;
    expect((await request('exchange', {}, proof)).status).toBe(400);
    project.hostedSso.suspended = false;
    for (const entry of records.values()) entry.expiresAt = new Date(0);
    expect((await request('exchange', {}, proof)).status).toBe(400);
  });

  it.each([{ nonce: 'wrong' }, { aud: 'other-client' }, { iss: 'https://unknown.test' }, { azp: 'other-client' }, { sub: '' }])
    ('rejects an invalid claim %j', async overrides => {
      const flow = await start();
      await google(flow.nonce, overrides);
      const res = await request(flow.path, flow.browser);
      const target = new URL(res.headers.location!);
      expect(target.searchParams.has('code')).toBe(false);
      expect(target.searchParams.get('error')).toBe('unavailable');
      const [claim] = Object.keys(overrides);
      expect([...records.values()].at(-1)).toMatchObject({ model: 'GoogleVerification', outcome: 'invalid_claims',
        fields: { [claim]: claim === 'sub' ? 'empty' : 'invalid' } });
      expect(JSON.stringify([...records.values()])).not.toMatch(/other-client|upstream-sub|member@|never-return/);
    });

  it('distinguishes rejected signatures from successful upstream responses without storing the token', async () => {
    const flow = await start();
    await google(flow.nonce, {}, true);
    const res = await request(flow.path, flow.browser);
    expect(new URL(res.headers.location!).searchParams.has('code')).toBe(false);
    expect([...records.values()].at(-1)).toMatchObject({ model: 'GoogleVerification', outcome: 'invalid_signature' });
    expect(JSON.stringify([...records.values()])).not.toMatch(/upstream-sub|member@|never-return|eyJ/);
  });

  it('records a redacted failure and returns cancellations without exchanging a code', async () => {
    const cancelled = await start();
    const res = await request(cancelled.path.replace('code=upstream-only', 'error=access_denied'), cancelled.browser);
    expect(new URL(res.headers.location!).searchParams.get('error')).toBe('access_denied');
    expect(fetch).not.toHaveBeenCalled();
    const flow = await start();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant', description: 'private@example.org' }, { status: 400 })));
    await request(flow.path, flow.browser);
    expect([...records.values()]).toMatchObject([{ model: 'GoogleAudit', status: 400, error: 'invalid_grant' },
      { model: 'GoogleVerification', outcome: 'token_response' }]);
    expect(JSON.stringify([...records.values()])).not.toContain('private@example.org');
  });
});
