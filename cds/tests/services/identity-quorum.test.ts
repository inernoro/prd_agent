import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertSeal, checkTopology, identityProjectProjection, IdentityQuorum, membershipDigest, type Authority } from '../../src/services/identity-quorum.js';
import { StateService } from '../../src/services/state.js';
import { projectKeyAllowsRequest } from '../../src/server.js';
import type { Project } from '../../src/types.js';
import { dashboardUrl, identityEndpoint, publishedRoutes, waitForIdentityDatabase } from '../../src/identity-main.js';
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
    expect(identityEndpoint('GET', '/api/credentials/self-check')).toBe(true);
    expect(identityEndpoint('POST', '/api/cluster/identity/resolve')).toBe(true);
    expect(identityEndpoint('GET', '/api/cluster/identity/resolve')).toBe(false);
  });
});
