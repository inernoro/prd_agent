import http from 'node:http';
import { createHash } from 'node:crypto';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { createIdentityConnectionsRouter } from '../../src/routes/identity-connections.js';
import { createHumanProjectAccessMiddleware } from '../../src/middleware/human-project-access.js';
import { AuthService } from '../../src/services/auth-service.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import type { StateService } from '../../src/services/state.js';
import type { IdentityConnection, UserCredential, AgentKey } from '../../src/types.js';

describe('device confirmation for an existing project member', () => {
  it.each(['device-code', 'local'] as const)('requires a personal session and existing project grant in %s mode', async mode => {
    const origin = new URL('https://cds.example.test');
    const auth = new AuthService({ store: new MemoryAuthStore(), github: null, config: {} });
    const member = await auth.createLocalUser({ username: 'fixture-member', password: 'test-member-password' });
    const outsider = await auth.createLocalUser({ username: 'fixture-outsider', password: 'test-other-password' });
    const sessions = new Map([
      ['member', { cdsUser: member, cdsSession: await auth.createSessionForUser(member.id, { userAgent: null, ipAddress: null }) }],
      ['outsider', { cdsUser: outsider, cdsSession: await auth.createSessionForUser(outsider.id, { userAgent: null, ipAddress: null }) }],
    ]);
    const project = { id: 'project-1', slug: 'project-1', name: 'Project 1', gitRepoUrl: 'https://github.com/fixture/one.git' };
    const connections: IdentityConnection[] = [];
    const credentials: UserCredential[] = [];
    const keys: AgentKey[] = [];
    const principal = { id: 'human:' + member.id, status: 'active' };
    const grants = [{ principalId: principal.id, projectId: project.id }];
    const state = {
      getProjects: () => [project],
      getProject: () => project,
      getIdentityConnections: () => connections,
      addIdentityConnection: (value: IdentityConnection) => connections.push(value),
      updateIdentityConnection: (id: string, updates: Partial<IdentityConnection>) => Object.assign(connections.find(row => row.id === id)!, updates),
      getProjectGrants: () => grants,
      getPrincipal: () => principal,
      getHumanAccessRecoveries: () => ({}),
      addUserCredential: (credential: UserCredential) => credentials.push(credential),
      getUserCredentials: () => credentials,
      addAgentKey: (_id: string, key: AgentKey) => keys.push(key),
      getAgentKeys: () => keys,
      flush: async () => {},
    } as unknown as StateService;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, sessions.get(req.get('x-test-session') ?? '')); next(); });
    app.use(createHumanProjectAccessMiddleware(state));
    app.use('/api', createIdentityConnectionsRouter({ authService: auth, stateService: state, publicOrigin: origin }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const request = (path: string, payload?: object, headers: http.OutgoingHttpHeaders = {}) =>
      new Promise<{ status: number | undefined; json: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: address.port, path, method: payload ? 'POST' : 'GET',
          headers: { Host: origin.host, Origin: origin.origin, 'Content-Type': 'application/json', ...headers } }, response => {
          let body = '';
          response.setEncoding('utf8').on('data', chunk => { body += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, json: JSON.parse(body) }));
        });
        req.on('error', reject);
        req.end(payload && JSON.stringify(payload));
      });
    try {
      if (mode === 'local') {
        const verifier = 'v'.repeat(43);
        const callbackState = 's'.repeat(43);
        const loopback = { port: 38153, state: callbackState, challenge: createHash('sha256').update(verifier).digest('base64url') };
        expect((await request('/api/identity-connections', { repository: project.gitRepoUrl, loopback: { ...loopback, port: '443' } })).status).toBe(400);
        const native = await request('/api/identity-connections', { repository: project.gitRepoUrl, expectedAccountId: member.id, loopback });
        expect(native.status).toBe(201);
        expect(native.json).toMatchObject({ mode: 'local', accountBound: true });
        expect(native.json.confirmationCode).toBeUndefined();
        const nativePath = '/api/identity-connections/' + native.json.requestId;
        const confirmation = '/api/identity/connections/' + native.json.requestId + '/self-confirm';
        const memberHeaders = { 'x-test-session': 'member' };
        const poll = { 'x-poll-token': String(native.json.pollToken) };
        expect((await request(confirmation, {})).status).toBe(401);
        expect((await request(confirmation, {}, { ...memberHeaders, Origin: 'https://preview.example.test' })).status).toBe(403);
        expect((await request(confirmation, {}, { 'x-test-session': 'outsider' })).json.error).toBe('device_account_mismatch');
        expect((await request(confirmation, {}, memberHeaders)).json).toMatchObject({ accountId: member.id, projectId: project.id });
        expect((await request(nativePath, undefined, poll)).json).toEqual({ status: 'pending' });
        const checked = { approve: true, accountId: member.id, projectId: project.id };
        const originalGrant = grants.pop()!;
        expect((await request(confirmation, checked, memberHeaders)).json.error).toBe('device_project_access_required');
        grants.push(originalGrant);
        const approved = await request(confirmation, checked, memberHeaders);
        expect(approved.status).toBe(200);
        const callback = new URL(String(approved.json.callback));
        expect(callback.origin + callback.pathname).toBe('http://127.0.0.1:38153/cds-device/callback');
        expect(callback.searchParams.get('state')).toBe(callbackState);
        expect((await request(confirmation, checked, { 'x-test-session': 'outsider' })).status).toBe(409);
        expect((await request(confirmation, { ...checked, projectId: 'different-project' }, memberHeaders)).status).toBe(409);
        expect((await request(confirmation, checked, memberHeaders)).json.callback).toBe(approved.json.callback);
        const proof = { ...poll, 'x-cds-device-code': callback.searchParams.get('code')!, 'x-cds-device-verifier': verifier };
        expect((await request(nativePath, undefined, poll)).status).toBe(403);
        expect((await request(nativePath, undefined, { ...proof, 'x-cds-device-verifier': 'x'.repeat(43) })).status).toBe(403);
        expect((await request(nativePath, undefined, { ...proof, 'x-cds-device-code': 'x'.repeat(43) })).status).toBe(403);
        expect(keys).toHaveLength(0);
        expect((await request(nativePath, undefined, proof)).json).toMatchObject({ status: 'approved', projectId: project.id });
        expect(keys).toHaveLength(1);
        expect((await request(confirmation, checked, memberHeaders)).status).toBe(409);
        expect((await request(nativePath + '/ack', {}, poll)).status).toBe(403);
        expect((await request(nativePath + '/ack', {}, proof)).json).toEqual({ delivered: true });
        expect((await request(nativePath, undefined, proof)).json).toEqual({ status: 'delivered' });
        return;
      }
      const created = await request('/api/identity-connections', { repository: project.gitRepoUrl });
      expect(created.status).toBe(201);
      const { requestId, confirmationCode, confirmationUrl, pollToken } = created.json;
      expect(confirmationUrl).toBe(origin.origin + '/connect-device?request=' + requestId);
      const statusPath = '/api/identity-connections/' + requestId;
      const confirmPath = '/api/identity/connections/' + requestId + '/self-confirm';
      const memberHeaders = { 'x-test-session': 'member' };
      expect((await request(confirmPath, { code: confirmationCode })).status).toBe(401);
      expect((await request(confirmPath, { code: confirmationCode }, { ...memberHeaders, Origin: 'https://preview.example.test' })).status).toBe(403);
      expect((await request(confirmPath, { code: pollToken }, memberHeaders)).status).toBe(403);
      expect((await request(confirmPath, { code: confirmationCode }, { 'x-test-session': 'outsider' })).status).toBe(403);
      const review = await request(confirmPath, { code: confirmationCode }, memberHeaders);
      expect(review.json).toMatchObject({ accountId: member.id, projectId: project.id });
      expect(connections[0].status).toBe('pending');
      const approve = { code: confirmationCode, approve: true, accountId: member.id, projectId: project.id };
      expect((await request(confirmPath, { ...approve, accountId: outsider.id }, memberHeaders)).status).toBe(409);
      expect((await request(confirmPath, approve, memberHeaders)).status).toBe(200);
      expect(connections[0]).toMatchObject({ approvedByAccountId: member.id, userId: member.id, projectId: project.id });
      expect(connections[0].accountProposals).toBeUndefined();
      expect((await request(statusPath, undefined, { 'x-poll-token': String(confirmationCode) })).status).toBe(403);
      const pollHeaders = { 'x-poll-token': String(pollToken) };
      expect((await request(statusPath, undefined, pollHeaders)).json).toMatchObject({ status: 'approved', projectId: project.id });
      expect(credentials[0].projectIds).toEqual([project.id]);
      expect((await request(statusPath + '/ack', {}, pollHeaders)).json).toEqual({ delivered: true });
      expect((await request(confirmPath, approve, memberHeaders)).status).toBe(409);
      expect(connections[0].envelope).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
