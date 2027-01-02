import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentityRouter } from '../../src/routes/identity.js';
import { createHumanProjectAccessMiddleware } from '../../src/middleware/human-project-access.js';
import { StateService } from '../../src/services/state.js';
import type { AuthService } from '../../src/services/auth-service.js';
import { installClusterIdentity } from '../../src/services/cluster-identity-context.js';

describe('personal device management', () => {
  const mine = 'uc_000000000000000000000001';
  const other = 'uc_000000000000000000000002';
  const targets = [{ projectId: 'one', keyId: 'primary' }, { projectId: 'two', keyId: 'expired' }];
  const path = '/api/me/devices';
  const createdAt = '2022-01-01T00:00:00Z';
  const later = '2022-02-01T00:00:00Z';
  const expiresAt = '2099-01-01T00:00:00Z';
  const me = { id: 'member', username: '本机成员', status: 'active', authProvider: 'local' };
  let root: string;
  let state: StateService;
  let server: Server;
  let origin: URL;
  let active: boolean;

  async function send(route: string, data?: unknown, kind = 'member', otherOrigin = false) {
    const response = await fetch(origin.origin + route, { method: data ? 'POST' : 'GET',
      headers: { 'X-Test-Session': kind, 'Content-Type': 'application/json',
        ...(otherOrigin ? { Origin: 'https://elsewhere.invalid' } : data ? { Origin: origin.origin } : {}) },
      body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, body: await response.json() as any, cache: response.headers.get('cache-control') };
  }

  beforeEach(async () => {
    active = true;
    root = mkdtempSync(join(tmpdir(), 'cds-my-devices-'));
    state = new StateService(join(root, 'state.json'), root);
    state.load();
    for (const id of ['one', 'two']) {
      state.addProject({ id, slug: id, name: id === 'one' ? '本人项目' : '项目授权已收回的内部名称', kind: 'git',
        dockerNetwork: 'fixture', legacyFlag: false, createdAt, updatedAt: createdAt });
    }
    for (const [id, user] of [[mine, 'member'], [other, 'other']]) {
      const principalId = 'human:' + user;
      state.addPrincipal({ id: principalId, name: user, kind: 'human', status: 'active', createdAt });
      state.addUserCredential({ id, principalId, label: user === 'member' ? '本机' : '别人的机器',
        memberScoped: true, projectIds: ['one', 'two'], hash: 'private-source', createdAt, expiresAt });
      state.addProjectGrant({ id: user + '-grant', principalId, projectId: 'one', origin: 'approved', grantedAt: createdAt });
    }
    for (const t of [...targets, { projectId: 'one', keyId: 'not-mine' }]) {
      const personal = t.keyId !== 'not-mine';
      state.addAgentKey(t.projectId, { id: t.keyId, principalId: personal ? 'human:member' : 'human:other',
        hash: 'private-child', scope: 'rw', issuedByCredentialId: personal ? mine : other, createdAt, lastUsedAt: later,
        expiresAt: t.keyId === 'expired' ? createdAt : expiresAt, label: 'private-label' });
    }
    const app = express();
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port);
    app.use(express.json());
    app.use((req, _res, next) => {
      const kind = req.get('X-Test-Session');
      if (kind !== 'anonymous') Object.assign(req, { cdsUser: me,
        cdsSession: kind === 'no-session' ? undefined : { userId: kind === 'wrong-session' ? 'other' : me.id } });
      if (kind === 'machine') Object.assign(req, { cdsAccess: { keyId: 'other' } });
      if (kind === 'cluster') installClusterIdentity(req, { nodeId: 'n', clusterId: 'c', authorityNodeId: 'a' });
      if (kind === 'preview') req.headers['x-cds-source-host'] = 'preview.invalid';
      next();
    });
    const authService = { findUserById: async () => active ? me : undefined } as unknown as AuthService;
    app.use(createHumanProjectAccessMiddleware(state));
    app.use('/api', createIdentityRouter({ stateService: state, publicOrigin: origin, authService }));
    app.use((_req, res) => { res.status(404).json({ error: 'missing' }); });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await state.flush();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns only the signed-in member’s devices and minimal IDs for lost access', async () => {
    expect(state.recordProjectSetupRead('one', 'primary', 'local')).toBe(true);
    expect(state.recordProjectSetupRead('two', 'expired', 'local')).toBe(false);
    expect(state.recordProjectSetupRead('one', 'not-mine', 'cloud')).toBe(true);
    const result = await send(path + '?accountId=other');
    expect(result.status).toBe(200);
    expect(result.cache).toContain('no-store');
    expect(result.body.rows).toHaveLength(1);
    expect(result.body.rows[0]).toMatchObject({ principal: { id: 'human:member' },
      grants: [{ projectId: 'one', projectName: '本人项目' }],
      activeCredentials: [{ id: mine, label: '本机', lastUsedAt: later, downstream: [
        { ...targets[0], projectName: '本人项目', setupRead: { environment: 'local' } }, { ...targets[1], projectName: 'two' },
      ] }] });
    expect(JSON.stringify(result.body)).not.toMatch(/private-|授权已收回的内部名称|other|别人的机器|not-mine|cloud/);
    expect((await send('/api/identity/overview')).status).toBe(403);
    expect((await send('/api/identity/user-credentials/' + mine + '/revoke', {})).status).toBe(403);
  });

  it('expires temporary read receipts without changing or extending credentials', () => {
    const key = state.getAgentKeys('one').find(k => k.id === 'primary')!;
    const original = structuredClone(key);
    expect(state.recordProjectSetupRead('one', key.id, 'local')).toBe(true);
    expect(state.projectSetupRead('one', key)?.environment).toBe('local');
    expect(state.projectSetupRead('two', key)).toBeUndefined();
    expect(state.projectSetupRead('one', { ...key, revokedAt: later })).toBeUndefined();
    const future = Date.now() + 24 * 60 * 60 * 1000 + 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      expect(state.projectSetupRead('one', key)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(key).toEqual(original);
  });

  it('requires a live local human session and a same-site request', async () => {
    for (const kind of ['anonymous', 'no-session', 'wrong-session', 'machine', 'cluster', 'preview']) {
      expect([401, 403]).toContain((await send(path, undefined, kind)).status);
      expect([401, 403]).toContain((await send(path + '/' + mine + '/revoke', { expectedTargets: targets }, kind)).status);
    }
    expect((await send(path, undefined, 'member', true)).status).toBe(403);
    expect((await send(path + '/' + mine + '/revoke', { expectedTargets: targets }, 'member', true)).status).toBe(403);
    active = false;
    expect((await send(path)).status).toBe(403);
    expect(state.getUserCredentials().some(c => c.revokedAt)).toBe(false);
  });

  it('requires the complete current impact list and disconnects just one device', async () => {
    const revoke = path + '/' + mine + '/revoke';
    expect((await send(path + '/' + other + '/revoke', { expectedTargets: [] })).status).toBe(404);
    for (const expectedTargets of [undefined, [], [targets[0]], [targets[0], targets[0]]]) {
      expect((await send(revoke, { expectedTargets })).status).toBe(409);
    }
    expect(state.getUserCredentials().some(c => c.revokedAt)).toBe(false);
    expect(state.getAllAgentKeysWithProject().some(c => c.revokedAt)).toBe(false);
    const done = await send(revoke, { expectedTargets: [...targets].reverse() });
    expect(done.body).toEqual({ ok: true, revoked: mine, cascadedCount: 2 });
    expect(state.getUserCredentials().filter(c => c.revokedAt).map(c => c.id)).toEqual([mine]);
    expect(state.getAllAgentKeysWithProject().filter(c => c.revokedAt).map(c => c.id)).toEqual(['primary', 'expired']);
    expect((await send(revoke, { expectedTargets: [] })).status).toBe(409);
    expect((await send(path)).body.rows[0].retiredCredentials[0]).toMatchObject({ id: mine, status: 'revoked' });
  });

  it('keeps an expired connection visible and refuses an outdated list of linked Keys', async () => {
    state.getUserCredentials()[0].expiresAt = createdAt;
    const listed = (await send(path)).body.rows[0].retiredCredentials[0];
    expect(listed).toMatchObject({ id: mine, status: 'expired' });
    expect(listed.downstream).toHaveLength(2);
    state.addAgentKey('one', { id: 'recent', label: 'private-new', hash: 'private-child', scope: 'rw',
      principalId: 'human:member', issuedByCredentialId: mine, createdAt, expiresAt });
    const revoke = path + '/' + mine + '/revoke';
    expect((await send(revoke, { expectedTargets: listed.downstream })).status).toBe(409);
    expect(state.getAllAgentKeysWithProject().some(k => k.revokedAt)).toBe(false);
    const fresh = (await send(path)).body.rows[0].retiredCredentials[0];
    expect((await send(revoke, { expectedTargets: fresh.downstream })).body.cascadedCount).toBe(3);
  });

  it('does not show or disconnect an inconsistent ownership record', async () => {
    state.getAgentKeys('one').find(k => k.id === 'primary')!.principalId = 'human:other';
    expect((await send(path)).body).toEqual({ rows: [], unclaimed: [] });
    expect((await send(path + '/' + mine + '/revoke', { expectedTargets: targets })).status).toBe(404);
    expect(state.getAllAgentKeysWithProject().some(k => k.revokedAt)).toBe(false);
  });
});
