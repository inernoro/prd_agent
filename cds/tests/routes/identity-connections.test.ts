import http from 'node:http';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { createIdentityConnectionsRouter } from '../../src/routes/identity-connections.js';
import { createHumanProjectAccessMiddleware } from '../../src/middleware/human-project-access.js';
import { AuthService } from '../../src/services/auth-service.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import type { StateService } from '../../src/services/state.js';
import type { IdentityConnection, UserCredential, AgentKey } from '../../src/types.js';

describe('device confirmation for an existing project member', () => {
  it('requires a personal session, independent confirmation code and existing repository grant', async () => {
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
