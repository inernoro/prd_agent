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
  it.each(['device-code', 'multiple', 'local', 'isAdministrator', 'isSystemOwner'] as const)('requires a personal session and existing project grant in %s mode', async mode => {
    const origin = new URL('https://cds.example.test');
    const auth = new AuthService({ store: new MemoryAuthStore(), github: null, config: {} });
    const member = await auth.createLocalUser({ username: 'fixture-member', password: 'test-member-password' });
    const outsider = await auth.createLocalUser({ username: 'fixture-outsider', password: 'test-other-password' });
    const admin = mode === 'isSystemOwner' || mode === 'isAdministrator';
    if (admin) {
      Object.assign(member, { [mode]: true });
      const lookup = auth.findUserById.bind(auth);
      auth.findUserById = async id => id === member.id ? member : lookup(id);
    }
    const sessions = new Map([
      ['member', { cdsUser: member, cdsSession: await auth.createSessionForUser(member.id, { userAgent: null, ipAddress: null }) }],
      ['outsider', { cdsUser: outsider, cdsSession: await auth.createSessionForUser(outsider.id, { userAgent: null, ipAddress: null }) }],
    ]);
    const project = { kind: 'git', id: 'project-1', slug: 'project-1', name: 'Project 1', agentKeyCollaboration: mode === 'isAdministrator', gitRepoUrl: 'https://github.com/fixture/one.git' };
    const connections: IdentityConnection[] = [];
    const credentials: UserCredential[] = [];
    const keys: AgentKey[] = [];
    const principal = { id: 'human:' + member.id, status: 'active' };
    const grants: Array<{ principalId: string; projectId: string; revokedAt?: string }> = admin ? [] : [{ principalId: principal.id, projectId: project.id }];
    const principals = admin ? [] : [principal];
    const recovery: Record<string, unknown> = {};
    const projects = [project];
    const state = {
      getProjects: () => projects,
      getProject: (id: string) => projects.find(p => p.id === id),
      getIdentityConnections: () => connections,
      addIdentityConnection: (value: IdentityConnection) => connections.push(value),
      updateIdentityConnection: (id: string, updates: Partial<IdentityConnection>) => Object.assign(connections.find(row => row.id === id)!, updates),
      getProjectGrants: () => grants,
      getPrincipal: (id: string) => principals.find(p => p.id === id),
      getPrincipals: () => principals,
      addPrincipal: (p: typeof principal) => principals.push(p),
      addProjectGrant: (g: typeof grants[number]) => grants.push(g),
      getHumanAccessRecoveries: () => recovery,
      setHumanAccessRecovery: (id: string, record: unknown) => { recovery[id] = record; },
      save: () => {},
      addUserCredential: (credential: UserCredential) => credentials.push(credential),
      getUserCredentials: () => credentials,
      addAgentKey: (_id: string, key: AgentKey) => keys.push(key),
      getAgentKeys: () => keys,
      findAgentKeyForAuth: (value: string) => {
        const key = keys.find(k => k.hash === createHash('sha256').update(value).digest('hex') && !k.revokedAt);
        return key && { keyId: key.id, projectId: project.id, memberPrincipalId: principal.id };
      },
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
      if (admin) {
        const label = '办公笔记本 · 1234ab';
        const created = await request('/api/identity-connections', { repository: project.gitRepoUrl, selfService: true, deviceLabel: label });
        const { requestId, confirmationCode: code } = created.json;
        const confirmation = '/api/identity/connections/' + requestId + '/self-confirm';
        const headers = { 'x-test-session': 'member' };
        const review = await request(confirmation, { code }, headers);
        expect(review.json).toMatchObject({ deviceLabel: label, createProjectGrant: true, projectId: project.id });
        expect(grants).toHaveLength(0);
        expect(Boolean(review.json.projectCollaboration)).toBe(project.agentKeyCollaboration);
        const approve = { code, approve: true, accountId: member.id, projectId: project.id,
          projectCollaboration: review.json.projectCollaboration };
        if (!project.agentKeyCollaboration) {
          expect((await request(confirmation, { ...approve, createProjectGrant: true, projectCollaboration: true }, headers)).status).toBe(409);
        }
        expect((await request(confirmation, approve, headers)).status).toBe(409);
        expect(grants).toHaveLength(0);
        expect((await request(confirmation, { ...approve, createProjectGrant: true }, headers)).status).toBe(200);
        const delivered = await request('/api/identity-connections/' + requestId, undefined, { 'x-poll-token': String(created.json.pollToken) });
        expect(delivered.json).toMatchObject({ status: 'approved', principalId: principal.id, deviceLabel: label });
        expect(credentials[0]).toMatchObject({ memberScoped: true, projectIds: [project.id], label });
        expect(Boolean(credentials[0].projectCollaboration)).toBe(project.agentKeyCollaboration);
        expect(grants).toHaveLength(1);
        grants[0].revokedAt = new Date().toISOString();
        const second = await request('/api/identity-connections', { repository: project.gitRepoUrl, selfService: true });
        const denied = await request('/api/identity/connections/' + second.json.requestId + '/self-confirm',
          { ...approve, createProjectGrant: true, code: second.json.confirmationCode }, headers);
        expect(denied.status).toBe(403);
        expect(grants).toHaveLength(1);
        return;
      }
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
      if (mode === 'multiple') {
        const second = { ...project, id: 'second', name: 'Second', slug: 'duplicate' };
        projects.push(second, { ...project, id: 'hidden' },
          { ...project, id: 'fork', gitRepoUrl: 'https://github.com/other/one.git' });
        grants.push({ principalId: principal.id, projectId: 'fork' });
        const review = (projectId?: string, approve = false) => request(confirmPath,
          { code: confirmationCode, accountId: member.id, projectId, approve }, memberHeaders);
        expect((await review()).json.projectId).toBe(project.id);
        grants.push({ principalId: principal.id, projectId: second.id });
        expect((await review()).json.choices.map((item: { id: string }) => item.id)).toEqual([project.id, second.id]);
        expect((await review('hidden')).status).toBe(403);
        expect((await review('fork')).status).toBe(403);
        expect((await review('second')).json.projectId).toBe(second.id);
        const pinned = await request('/api/identity-connections', {
          repository: project.gitRepoUrl, projectId: second.slug, requireProjectId: true, selfService: true,
        });
        expect(pinned.status).toBe(201);
        const strict = '/api/identity/connections/' + pinned.json.requestId + '/self-confirm';
        expect((await request(strict, { code: pinned.json.confirmationCode }, memberHeaders)).status).toBe(403);
        grants.at(-1)!.revokedAt = new Date().toISOString();
        expect((await review('second', true)).status).toBe(403);
        expect(connections[0].status).toBe('pending');
        expect(keys).toHaveLength(0);
        expect((await review(project.id, true)).status).toBe(200);
        expect(connections[0].projectId).toBe(project.id);
        return;
      }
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
      const initial = (await request(statusPath, undefined, pollHeaders)).json;
      expect(initial).toMatchObject({ status: 'approved', projectId: project.id });
      expect(credentials[0].projectIds).toEqual([project.id]);
      expect((await request(statusPath + '/ack', {}, pollHeaders)).json).toEqual({ delivered: true });
      expect((await request(confirmPath, approve, memberHeaders)).status).toBe(409);
      expect(connections[0].envelope).toBeUndefined();

      // Reconfirm a legacy preview connection. Its name, project and account come from the original credential.
      const access = { 'x-ai-access-key': String(initial.authorizationKey) };
      const extension = { repository: project.gitRepoUrl, deviceLabel: 'different', projectId: project.id, extendCollaboration: true };
      expect((await request('/api/identity-connections', extension, access)).status).toBe(409);
      project.agentKeyCollaboration = true;
      expect((await request('/api/identity-connections', extension)).status).toBe(409);
      const ticket = await request('/api/identity-connections', extension, access);
      expect(ticket.status).toBe(201);
      const url = '/api/identity/connections/' + ticket.json.requestId + '/self-confirm';
      const body = { code: ticket.json.confirmationCode };
      expect((await request(url, body, { 'x-test-session': 'outsider' })).status).toBe(403);
      expect((await request(url, body, memberHeaders)).json).toMatchObject({
        deviceLabel: credentials[0].label, projectCollaboration: true, extendCollaboration: true,
      });
      const decision = { ...approve, ...body, projectCollaboration: true };
      expect((await request(url, decision, memberHeaders)).status).toBe(409);
      expect((await request(url, { ...decision, extendCollaboration: true }, memberHeaders)).status).toBe(200);
      const progress = () => request('/api/identity-connections/' + ticket.json.requestId, undefined,
        { 'x-poll-token': String(ticket.json.pollToken) });
      project.agentKeyCollaboration = false;
      expect((await progress()).status).toBe(409);
      project.agentKeyCollaboration = true;
      credentials[0].revokedAt = new Date().toISOString();
      expect((await progress()).status).toBe(409);
      delete credentials[0].revokedAt;
      keys.push({ ...keys[0], id: 'another-active-child' });
      expect((await progress()).status).toBe(409);
      keys.pop();
      expect(credentials[0].projectCollaboration).toBeUndefined();
      for (let retry = 0; retry < 2; retry++) {
        expect((await progress()).json).toEqual({ status: 'scope-confirmed', projectId: project.id });
      }
      expect(credentials[0].projectCollaboration).toBe(true);
      expect(credentials).toHaveLength(1);
      expect(keys).toHaveLength(1);
      project.agentKeyCollaboration = false;
      expect((await progress()).status).toBe(409);
      project.agentKeyCollaboration = true;
      credentials[0].revokedAt = new Date().toISOString();
      expect((await progress()).status).toBe(409);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
