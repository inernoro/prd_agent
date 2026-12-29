import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertSeal, checkTopology, identityProjectProjection, IdentityQuorum, membershipDigest, type Authority } from '../../src/services/identity-quorum.js';
import { StateService } from '../../src/services/state.js';
import { projectKeyAllowsRequest } from '../../src/server.js';
import type { Project } from '../../src/types.js';
import { createIdentityReplica, dashboardUrl, identityEndpoint, publishedRoutes, waitForIdentityDatabase } from '../../src/identity-main.js';
import { Db, MongoClient, MongoNetworkError } from 'mongodb';

it('rechecks the database after a connection failure but never retries an invalid enrollment', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const sleep = async (ms: number) => { delays.push(ms); };
  await expect(waitForIdentityDatabase(async () => {
    if (++attempts < 3) throw new MongoNetworkError('connection closed');
    return 'verified';
  }, sleep)).resolves.toBe('verified');
  await expect(waitForIdentityDatabase(async () => { throw new Error('identity_replica_unenrolled'); }, sleep))
    .rejects.toThrow('identity_replica_unenrolled');
  expect(delays).toEqual([1000, 2000]);
  await expect(waitForIdentityDatabase(async () => { throw new MongoNetworkError('offline'); }, sleep))
    .rejects.toThrow('offline');
  expect(delays.slice(2)).toEqual([1000, 2000, 4000, 5000, 5000, 5000, 5000, 5000]);
});

const origin = 'https://cds.example.test';
const authority: Authority = {
  version: 1, role: 'authority', clusterId: 'lab', nodeId: 'primary',
  members: [{ nodeId: 'standby', url: 'https://standby.example.test', projects: { p: 'local', a: 'second' }, tokenHash: '1'.repeat(64) }],
};
const enrolled = { _id: 'lab', origin, enabled: true, membership: membershipDigest(authority), signingKeyId: 'lab-key', stateDatabase: 'state' };

describe('identity-only authority', () => {
  it.runIf(Number(process.versions.node.split('.')[0]) >= 22)('checks a production Google site using the replica snapshot without deployment credentials', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cds-google-replica-'));
    const quorum = new IdentityQuorum('unused', 'auth', 'rs', 'state');
    const production = 'https://map.example.test';
    const site = { origin: production, revision: 'rev1', deniedUserIds: [], suspended: false,
      application: { loginPath: '/api/v1/auth/cds/start', callbackPath: '/api/v1/auth/cds/callback' } };
    const target = { projectId: 'p', isEnabled: true, isCanonical: true, lifecycle: 'active',
      environment: 'production', ssh: { healthcheckUrl: production + '/api/version' } };
    const client = new MongoClient('mongodb://127.0.0.1:27017');
    const db = client.db('auth');
    const session = { startTransaction: vi.fn(), commitTransaction: vi.fn(), endSession: vi.fn() };
    // Exercise IdentityQuorum.read and the actual replica router with a local driver double.
    const readGlobal = vi.fn(async () => ({ state: { releaseTargets: { prod: target } } }));
    const projects = vi.fn(() => ({ toArray: async () => [
      { doc: { id: 'p', kind: 'git', productionHostedSso: site } },
    ] }));
    const collections = {
      cds_global_state: { findOne: readGlobal },
      cds_projects: { find: projects },
      cds_branches: { find: () => ({ toArray: async () => [] }) },
      cds_identity_authorities: { findOne: async () => enrolled },
      cds_oidc_artifacts: { findOne: async ({ _id }: { _id: string }) => _id === 'signing-material' ? { _id } : null },
    };
    vi.spyOn(db, 'collection').mockImplementation((name: string) => collections[name as keyof typeof collections] as never);
    vi.spyOn(db, 'command').mockResolvedValue({ setName: 'rs', isWritablePrimary: true, hosts: ['a', 'b', 'c'] });
    vi.spyOn(client, 'db').mockReturnValue(db);
    vi.spyOn(client, 'startSession').mockReturnValue(session as never);
    vi.spyOn(quorum, 'client', 'get').mockReturnValue(client);
    vi.spyOn(quorum, 'connect').mockResolvedValue(db);
    try {
      for (const name of ['AI_ACCESS_KEY', 'CDS_AI_ACCESS_KEY', 'CDS_PASSWORD']) vi.stubEnv(name, '');
      vi.stubEnv('CDS_IDENTITY_GOOGLE_PROJECT_ID', 'p');
      vi.stubEnv('CDS_IDENTITY_GOOGLE_PRODUCTION_CLIENT_ID', 'local-test-client');
      vi.stubEnv('CDS_IDENTITY_GOOGLE_PRODUCTION_CLIENT_SECRET', 'local-test-secret');
      await mkdir(path.join(root, '.cds'));
      await writeFile(path.join(root, '.cds', 'cluster-identity.json'), JSON.stringify(authority));
      const routesFile = path.join(root, 'routes.json');
      await writeFile(routesFile, '[]');
      const app = await createIdentityReplica(quorum, { origin, repoRoot: root, webDist: root, previewHost: 'example.test', routesFile });
      expect(projects).toHaveBeenCalledWith({}, expect.objectContaining({ session,
        projection: expect.objectContaining({ 'doc.productionHostedSso': 1 }) }));
      expect(readGlobal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ session,
        projection: expect.objectContaining({ 'state.releaseTargets': { $arrayToObject: { $map: {
          input: { $objectToArray: { $ifNull: ['$state.releaseTargets', {}] } }, as: 'target',
          in: { k: '$$target.k', v: { projectId: '$$target.v.projectId', isEnabled: '$$target.v.isEnabled',
            isCanonical: '$$target.v.isCanonical', environment: '$$target.v.environment', lifecycle: '$$target.v.lifecycle',
            ssh: { healthcheckUrl: '$$target.v.ssh.healthcheckUrl' } } },
        } } } }) }));
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('missing listener');
        const query = new URLSearchParams({ client_id: 'cds-site:project:p',
          redirect_uri: production + '/api/v1/auth/methods/google/callback' });
        const ready = () => new Promise<string>((resolve, reject) => {
          get({ host: '127.0.0.1', port: address.port, path: '/api/hosted-sso/google/ready?' + query,
            headers: { Host: new URL(origin).host } }, response => {
            let body = '';
            response.setEncoding('utf8').on('data', chunk => { body += chunk; });
            response.on('end', () => resolve(body));
          }).on('error', reject);
        });
        expect(JSON.parse(await ready())).toEqual({ enabled: true });
        target.isCanonical = false;
        expect(JSON.parse(await ready())).toEqual({ enabled: false });
        target.isCanonical = true;
        site.suspended = true;
        expect(JSON.parse(await ready())).toEqual({ enabled: false });
      } finally { server.close(); }
    } finally {
      vi.unstubAllEnvs();
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  // Boot the issuer only on its supported runtime. The route contract below
  // also runs in the Node 20 control-plane test suite.
  it.runIf(Number(process.versions.node.split('.')[0]) >= 22)('serves CLI standby discovery only for a current grant and only for its projects', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cds-cli-discovery-'));
    const client = new MongoClient('mongodb://127.0.0.1:27017');
    const quorum = new IdentityQuorum('unused', 'auth', 'rs');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const key = { id: 'agent', hash: hash('cdsp_p_test'), scope: 'rw', createdAt: new Date().toISOString(), revokedAt: '' };
    const snapshot = () => StateService.identityView({
      projects: [{ id: 'p', agentKeyCollaboration: true, agentKeys: [{ ...key, projectAccess: 'rw' }] } as Project, { id: 'a' } as Project],
      globalAgentKeys: [{ id: 'limited', hash: hash('cdsg_test'), scope: 'rw', label: 'limited', createdAt: key.createdAt,
        access: { canCreateProjects: false, projects: ['a'] } }],
    });
    vi.spyOn(quorum, 'connect').mockResolvedValue(client.db('auth'));
    const read = vi.spyOn(quorum, 'read').mockImplementation(async (_config, _origin, include = true) =>
      ({ state: include ? snapshot() : StateService.identityView({}) }));
    try {
      for (const name of ['AI_ACCESS_KEY', 'CDS_AI_ACCESS_KEY', 'CDS_PASSWORD']) vi.stubEnv(name, '');
      await mkdir(path.join(root, '.cds'));
      await writeFile(path.join(root, '.cds', 'cluster-identity.json'), JSON.stringify(authority));
      const app = await createIdentityReplica(quorum, { origin, repoRoot: root, webDist: root,
        previewHost: 'example.test', routesFile: path.join(root, 'routes.json') });
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('missing listener');
        const status = (credential: string, host = new URL(origin).host) =>
          new Promise<{ code?: number; body: string }>((resolve, reject) => {
            get({ host: '127.0.0.1', port: address.port, path: '/api/cluster/identity/status',
              headers: { Host: host, 'X-AI-Access-Key': credential } }, response => {
              let body = '';
              response.setEncoding('utf8').on('data', chunk => { body += chunk; });
              response.on('end', () => resolve({ code: response.statusCode, body }));
            }).on('error', reject);
          });
        const result = await status('cdsp_p_test');
        expect(result.code).toBe(200);
        const proof = JSON.parse(result.body);
        expect(proof).toMatchObject({ role: 'authority', enabled: true, clusterId: authority.clusterId,
          members: [{ nodeId: 'standby', url: authority.members[0].url }] });
        expect(proof.members[0].projects).toEqual({ p: 'local' });
        expect(result.body).not.toContain('tokenHash');
        expect(JSON.parse((await status('cdsg_test')).body).members[0].projects).toEqual({ a: 'second' });
        expect((await status('cdsp_p_test', 'preview.example.test')).code).toBe(421);
        expect((await status('')).code).toBe(401);
        key.revokedAt = new Date().toISOString();
        expect((await status('cdsp_p_test')).code).toBe(401);
        read.mockRejectedValueOnce(new Error('identity_replica_no_quorum'));
        expect((await status('cdsg_test')).code).toBe(503);
      } finally {
        server.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])('keeps project collaboration (%s) and inherited environment policy in the replica', collaboration => {
    const key = { projectId: 'p', keyId: 'planning', planningAccess: 'read' as const };
    const project = { id: 'p', agentKeyCollaboration: collaboration, inheritGlobalEnv: true, customEnv: {},
      agentKeys: [{ id: key.keyId, scope: 'rw', planningAccess: key.planningAccess }] };
    const projected = Object.fromEntries(Object.entries(project).filter(([k]) => identityProjectProjection['doc.' + k]));
    expect(projected).not.toHaveProperty('customEnv');
    for (const source of [project, projected]) {
      const state = StateService.identityView({ projects: [source as Project] });
      const allows = (path: string) => projectKeyAllowsRequest(
        { method: 'GET', path, query: {} } as Parameters<typeof projectKeyAllowsRequest>[0], key, state);
      expect(allows('/api/config')).toBe(collaboration);
      expect(state.getProject('p')?.inheritGlobalEnv).toBe(true);
    }
  });

  it('accepts the same project bindings in another serialization order', () => {
    expect(() => assertSeal(enrolled, { ...authority,
      members: [{ ...authority.members[0], projects: { a: 'second', p: 'local' } }] }, origin, 'state')).not.toThrow();
  });

  it('stops when the issuer, membership, active status or signing identity changes', () => {
    for (const record of [null, { ...enrolled, enabled: false }, { ...enrolled, origin: 'https://other.example.test' },
      { ...enrolled, signingKeyId: '' }, { ...enrolled, stateDatabase: 'other' }, { ...enrolled, _id: 'foreign' }]) {
      expect(() => assertSeal(record, authority, origin, 'state')).toThrow('identity_replica_unenrolled');
    }
    for (const change of [{ projects: { a: 'local' } }, { url: 'https://other.example.test' }, { tokenHash: 'b'.repeat(64) }]) {
      expect(() => assertSeal(enrolled, { ...authority, members: [{ ...authority.members[0], ...change }] }, origin, 'state')).toThrow();
    }
  });

  it('requires a replica set with three different data hosts and a writable primary', () => {
    const hello = { setName: 'rs', isWritablePrimary: true, hosts: ['a', 'b', 'c'] };
    checkTopology(hello, 'rs');
    for (const change of [{ isWritablePrimary: false }, { setName: 'foreign' }, { hosts: ['a', 'b'] },
      { hosts: ['a', 'b', 'b'] }, { arbiters: ['d'] }]) {
      expect(() => checkTopology({ ...hello, ...change }, 'rs')).toThrow('identity_replica_no_quorum');
    }
  });

  it('rejects direct connections before opening a socket', async () => {
    const connect = vi.spyOn(MongoClient.prototype, 'connect');
    try {
      const quorum = new IdentityQuorum('mongodb://localhost/?directConnection=true', 'identity', 'rs');
      await expect(quorum.connect()).rejects.toThrow();
      expect(connect).not.toHaveBeenCalled();
      await quorum.close();
    } finally { vi.restoreAllMocks(); }
  });

  it('discards failed clients, validates topology and enforces majority access on a fresh retry', async () => {
    const quorum = new IdentityQuorum('mongodb://localhost/?w=1&readPreference=secondary', 'identity', 'rs');
    const connect = vi.spyOn(MongoClient.prototype, 'connect')
      .mockRejectedValueOnce(new MongoNetworkError('connection closed'))
      .mockImplementation(async function (this: MongoClient) { return this; });
    const close = vi.spyOn(MongoClient.prototype, 'close');
    vi.spyOn(Db.prototype, 'command').mockResolvedValueOnce({ isWritablePrimary: false })
      .mockResolvedValue({ setName: 'rs', isWritablePrimary: true, hosts: ['one', 'two', 'three'] });
    try {
      await expect(quorum.connect()).rejects.toThrow('connection closed');
      expect(() => quorum.client).toThrow('identity_replica_not_connected');
      await expect(quorum.connect()).rejects.toThrow('identity_replica_no_quorum');
      expect(() => quorum.client).toThrow('identity_replica_not_connected');
      expect(close).toHaveBeenCalledTimes(2);
      await quorum.connect();
      expect(new Set(connect.mock.contexts).size).toBe(3);
      expect(quorum.client.options.writeConcern?.w).toBe('majority');
      expect(quorum.client.options.readPreference?.mode).toBe('primary');
      expect(quorum.client.options.readConcern?.level).toBe('majority');
    } finally { vi.restoreAllMocks(); await quorum.close(); }
  });

  it('accepts the real dashboard paths without broadening the endpoint allowlist', () => {
    expect(dashboardUrl('/_cds/api/auth/login?x=1')).toBe('/api/auth/login?x=1');
    expect(identityEndpoint('POST', dashboardUrl('/_cds/api/auth/login'))).toBe(true);
    expect(identityEndpoint('GET', dashboardUrl('/_cds/api/auth/status'))).toBe(true);
    for (const url of ['/_cds/api/self-update', '/_cds/api/auth/bootstrap', '/_cds/_cds/api/auth/login']) {
      expect(identityEndpoint('POST', dashboardUrl(url))).toBe(false);
    }
  });

  it('checks the live publication for each SSO request and never reuses a withdrawn host', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cds-published-'));
    const file = path.join(dir, 'routes.json');
    try {
      await expect(publishedRoutes(file)).rejects.toThrow();
      const routes = [{ host: 'map.example.test', branchId: 'preview', profileId: 'api', weight: 100 }];
      await writeFile(file, JSON.stringify(routes));
      expect(await publishedRoutes(file)).toEqual(routes);
      await writeFile(file, JSON.stringify({ routes: [] }));
      expect(await publishedRoutes(file)).toEqual([]);
      await writeFile(file, JSON.stringify([{ host: 'map.example.test' }]));
      await expect(publishedRoutes(file)).rejects.toThrow('identity_replica_invalid_routes');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not mount the control plane, enroll accounts or allow management through a preview', () => {
    for (const path of ['/api/auth/bootstrap', '/api/auth/users', '/api/hosted-sso/sites', '/api/hosted-sso/projects/p',
      '/api/cluster/identity/config', '/api/branches/x/deploy', '/api/self-update', '/api/oidc/../auth/users',
      '/api/oidc/%2e%2e/auth/users', '/api/login']) {
      for (const verb of ['GET', 'POST', 'DELETE', 'PATCH']) expect(identityEndpoint(verb, path)).toBe(false);
    }
    expect(identityEndpoint('GET', '/api/oidc/.well-known/openid-configuration')).toBe(true);
    expect(identityEndpoint('POST', '/api/oidc/token')).toBe(true);
    for (const action of ['ready', 'authorize', 'callback']) {
      expect(identityEndpoint('GET', '/api/hosted-sso/google/' + action)).toBe(true);
      expect(identityEndpoint('POST', '/api/hosted-sso/google/' + action)).toBe(false);
    }
    expect(identityEndpoint('POST', '/api/hosted-sso/google/exchange')).toBe(true);
    expect(identityEndpoint('GET', '/api/hosted-sso/google/exchange')).toBe(false);
    expect(identityEndpoint('GET', '/api/credentials/self-check')).toBe(true);
    expect(identityEndpoint('GET', '/api/cluster/identity/status')).toBe(true);
    expect(identityEndpoint('POST', '/api/cluster/identity/status')).toBe(false);
    expect(identityEndpoint('POST', '/api/cluster/identity/resolve')).toBe(true);
    expect(identityEndpoint('GET', '/api/cluster/identity/resolve')).toBe(false);
  });
});
