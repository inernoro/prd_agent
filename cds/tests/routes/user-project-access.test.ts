import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, createDecipheriv } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import express from 'express';
import * as sqlConsole from '../../src/services/sql-console-executor.js';
import { broadcastActivity, createServer, nextActivitySeq } from '../../src/server.js';
import { StateService } from '../../src/services/state.js';
import { readDesignSourceZip } from '../../src/services/design-package.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { humanPrincipalId, humanProjectGrantUpdateStatus, beginHumanProjectGrantUpdate } from '../../src/services/human-project-access.js';
import * as humanProjectAccess from '../../src/services/human-project-access.js';
import { createIdentityRouter, resolveUserCredential } from '../../src/routes/identity.js';
import { createUptimeRouter } from '../../src/routes/uptime.js';
import { DeploymentRunService } from '../../src/services/deployment-run.js';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { multiPreviewUrl } from '../../web/src/lib/previewUrl.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';
import { branchEvents } from '../../src/services/branch-events.js';
import { ExecutorRegistry } from '../../src/scheduler/executor-registry.js';
import type { AccessRequest, CdsConfig } from '../../src/types.js';
import { passedStates, versionedDesignFixture, withAcceptanceStandard } from '../helpers/versioned-design-fixture.js';

describe('human project grants through the production server', () => {
  let dir: string;
  let server: http.Server;
  let state: StateService;
  let base: string;
  let owner: string;
  let member: string;
  let memberId: string;
  let store: MemoryAuthStore;
  let registry: ExecutorRegistry;
  let shell: MockShellExecutor;
  let container: { getRunningContainerNames: () => Promise<Set<string>>; getTotalMemoryGB: () => Promise<number>;
    getLogs: () => Promise<string>; isRunning?: (name: string) => Promise<boolean> };

  async function call(method: string, url: string, cookie = owner, body?: unknown) {
    const res = await fetch(base + url, {
      method, headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] || '' };
  }
  const grant = (ids: string[]) => call('PUT', `/api/auth/users/${memberId}/projects`, owner, { projectIds: ids });
  function submitMemberDisable() {
    return call('POST', '/api/auth/account-actions', owner, {
      action: 'disable-user', targetId: memberId, reason: 'Verify linked project access in the fixture',
    });
  }
  async function requestMemberDisable() {
    const response = await submitMemberDisable();
    expect(response.status).toBe(201);
    expect(response.body.request).toMatchObject({ id: expect.any(String), targetId: memberId, status: 'pending' });
    expect(response.body.request.affectedSessions).toBeGreaterThan(0);
    return response.body.request.id as string;
  }
  function confirmMemberDisable(id: string) {
    return call('POST', `/api/auth/account-actions/${id}/confirm`, owner, { targetName: 'guest' });
  }
  async function setMemberStatus(status: 'active' | 'disabled') {
    if (status === 'active') return call('PATCH', `/api/auth/users/${memberId}`, owner, { status });
    const response = await submitMemberDisable();
    if (response.status !== 201) return response;
    const { request } = response.body;
    expect(request).toMatchObject({ id: expect.any(String), targetId: memberId });
    if (request.status === 'completed') {
      expect(request.affectedSessions).toBe(0);
      return response;
    }
    expect(request.status).toBe('pending');
    return confirmMemberDisable(request.id);
  }

  async function credentialCall(method: string, url: string, key: string, body?: unknown) {
    const res = await fetch(base + url, { method,
      headers: { 'x-ai-access-key': key, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }

  function seedLegacyProjectKey() {
    const id = 'legacy-project-key';
    const plaintext = 'cdsp_project-a_fixture-legacy';
    state.addAgentKey('project-a', {
      id, label: 'Legacy key', scope: 'rw',
      hash: createHash('sha256').update(plaintext).digest('hex'),
      createdAt: '2026-01-01T00:00:00Z',
    });
    return { id, plaintext };
  }

  async function listen() {
    const config: CdsConfig = { repoRoot: dir, worktreeBase: path.join(dir, 'worktrees'),
      masterPort: 9900, workerPort: 5500, dockerNetwork: 'cds', portStart: 10001,
      sharedEnv: {}, jwt: { secret: 'test', issuer: 'test' }, rootDomains: ['example.test'] };
    container = { getRunningContainerNames: async () => new Set(), getTotalMemoryGB: async () => 8,
      getLogs: async () => 'PASSWORD=fake-diagnostic-secret\nbooting\n' };
    const monitor = {
      getSummary: () => ({ targets: ['project-a', 'project-b'].map(projectId => ({ id: projectId, name: projectId, projectId, status: 'up', probeUrl: 'fixture-private-url' })) }),
      getCoverage: () => ({ total: 1, covered: 1, uncovered: [], byReason: [] }),
    } as unknown as Parameters<typeof createUptimeRouter>[0]['monitor'];
    const app = createServer({ stateService: state, uptimeMonitor: monitor, worktreeService: new WorktreeService(shell, dir),
      shell, config, authStore: store, registry, bridgeService: {} as any,
      branchOperationCoordinator: new BranchOperationCoordinator(),
      containerService: container as any,
      proxyService: { getProxyLog: () => [], setOnProxyLog: () => {}, handleSwitchFromExpress: () => {} } as any });
    app.use('/api', createUptimeRouter({ monitor, store: state }));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  beforeEach(async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'basic');
    vi.stubEnv('CDS_USERNAME', 'owner');
    vi.stubEnv('CDS_PASSWORD', 'test-owner-password');
    vi.stubEnv('CDS_PUBLIC_BASE_URL', 'https://localhost');
    vi.stubEnv('CDS_UPSTREAM', '');
    vi.stubEnv('CDS_SSO_ENABLED', 'false');
    vi.stubEnv('CDS_GRANT_RECONCILE_MS', '20');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-human-grants-'));
    state = new StateService(path.join(dir, 'state.json'), dir);
    state.load();
    for (const id of ['project-a', 'project-b']) {
      state.addProject({ id, slug: id, name: id, dockerNetwork: id, repoPath: dir,
        kind: 'git', legacyFlag: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      state.addBranch({ id: `branch-${id}`, projectId: id, branch: 'feature', status: 'idle',
        worktreePath: dir, services: {}, createdAt: new Date().toISOString() });
      state.addBuildProfile({ id: `profile-${id}`, projectId: id, name: id, dockerImage: 'node:20',
        command: '', workDir: '.', containerPort: 3000, env: { API_TOKEN: 'test-project-secret', NODE_ENV: 'test' },
        deployModes: { alternate: { label: 'alternate', env: { API_TOKEN: 'test-mode-secret' } } } });
    }
    store = new MemoryAuthStore();
    registry = new ExecutorRegistry(state);
    shell = new MockShellExecutor();
    await listen();
    owner = (await call('POST', '/api/auth/login', '', { username: 'owner', password: 'test-owner-password' })).cookie;
    const user = await call('POST', '/api/auth/users', owner, { username: 'guest', password: 'test-guest-password' });
    memberId = user.body.user.id;
    member = (await call('POST', '/api/auth/login', '', { username: 'guest', password: 'test-guest-password' })).cookie;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (let attempt = 0; attempt < 20 && humanProjectGrantUpdateStatus(state, humanPrincipalId(memberId)); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await flushAllJsonStateStores();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('applies site-wide access to a stored administrator without replacing grants, including after revocation', async () => {
    await grant(['project-a']);
    const visible = async (session: string) => (await call('GET', '/api/projects?view=grant-picker', session))
      .body.projects.map((p: { id: string }) => p.id).sort();
    expect(await visible(member)).toEqual(['project-a']);
    const grants = structuredClone(state.getProjectGrants());
    await store.setUserAdministrator(memberId, true);
    const project = state.getProject('project-a')!;
    state.addProject({ ...project, id: 'later', name: 'later', slug: 'later' });
    expect(await visible(member)).toEqual(await visible(owner));
    expect(await visible(member)).toEqual(expect.arrayContaining(['project-a', 'project-b', 'later']));
    expect((await call('GET', '/api/cds-system/operator/requests?view=inbox', member)).status).toBe(200);
    const action = await call('POST', '/api/auth/account-actions', owner, {
      action: 'revoke-admin', targetId: memberId, reason: 'Restore the original member permissions',
    });
    expect(action.status).toBe(201);
    const done = await call('POST', `/api/auth/account-actions/${action.body.request.id}/confirm`, owner, { targetName: 'guest' });
    expect(done.status).toBe(200);
    expect((await call('GET', '/api/cds-system/operator/requests?view=inbox', member)).status).toBe(401);
    const resumed = await call('POST', '/api/auth/login', '', { username: 'guest', password: 'test-guest-password' });
    expect(await visible(resumed.cookie)).toEqual(['project-a']);
    expect(state.getProjectGrants()).toEqual(grants);
  });

  it('persists an independent future policy, retaining existing grants and respecting explicit exclusions', async () => {
    const route = `/api/auth/users/${memberId}/projects`;
    const select = (projectIds: string[], includeFutureProjects: boolean, knownProjectIds?: string[]) =>
      call('PUT', route, owner, { projectIds, includeFutureProjects, knownProjectIds });
    const visible = async () => (await call('GET', '/api/projects?view=grant-picker', member)).body.projects.map((p: any) => p.id).sort();
    const create = (id: string, kind: 'git' | 'manual' | 'shared-service' = 'git') =>
      state.addProject({ ...state.getProject('project-a')!, id, kind, name: id, slug: id });
    expect((await select([], true)).body).toMatchObject({ canGrantFutureProjects: true, includeFutureProjects: true });
    expect(await visible()).toEqual([]);
    create('new-manual', 'manual');
    create('shared', 'shared-service');
    expect(await visible()).toEqual(['new-manual']);
    expect((await select(['project-b'], true, ['project-a', 'project-b'])).status).toBe(200);
    expect(await visible()).toEqual(['new-manual', 'project-b']);
    expect((await grant(['project-b'])).body.includeFutureProjects).toBe(true);
    create('new-git');
    expect(await visible()).toEqual(['new-git', 'project-b']);
    await state.flush();
    const restored = new StateService(path.join(dir, 'state.json'), dir);
    restored.load();
    expect(restored.getPrincipal(humanPrincipalId(memberId))?.futureProjectGrant).toBeTruthy();
    expect((await select(['project-b', 'new-git'], false)).body.includeFutureProjects).toBe(false);
    create('excluded');
    expect(await visible()).toEqual(['new-git', 'project-b']);
    expect((await call('PUT', route, owner, { projectIds: [], includeFutureProjects: 'true' })).status).toBe(400);
  });

  it.each([false, true])('restores the previous future policy (%s) for a project created during a failed grant write', async previous => {
    const route = `/api/auth/users/${memberId}/projects`;
    const select = (includeFutureProjects: boolean) => call('PUT', route, owner, { projectIds: [], includeFutureProjects });
    expect((await select(previous)).status).toBe(200);
    vi.spyOn(state, 'flush').mockImplementationOnce(async () => {
      state.addProject({ ...state.getProject('project-a')!, id: 'concurrent', slug: 'concurrent', name: 'concurrent' });
      throw new Error('simulated store write failure');
    });
    expect((await select(!previous)).status).toBe(500);
    const result = await call('GET', route);
    expect(result.body.includeFutureProjects).toBe(previous);
    expect(result.body.projects.find((p: any) => p.id === 'concurrent').authorized).toBe(previous);
    const active = state.getProjectGrants().filter(g => !g.revokedAt && g.principalId === humanPrincipalId(memberId));
    expect(active.map(g => g.projectId)).toEqual(previous ? ['concurrent'] : []);
  });

  it('成员只看得到获准项目的接口快慢，不能改全局标准', async () => {
    expect((await grant(['project-a'])).status).toBe(200);
    const seen = await call('GET', '/api/speed', member);
    expect(seen.status).toBe(200);
    expect(seen.body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect((await call('GET', '/api/speed', owner)).body.projects.map((p: any) => p.id)).toEqual(expect.arrayContaining(['project-a', 'project-b']));
    expect((await call('GET', '/api/speed?project=project-b', member)).status).toBe(404);
    expect((await call('GET', '/api/projects/project-b/speed/endpoint?key=GET%20/a', member)).status).toBe(403);
    expect((await call('PUT', '/api/projects/project-b/speed/kind', member, { key: 'GET /a', kind: 'read' })).status).toBe(403);
    expect((await call('GET', '/api/projects/project-a/speed/endpoint?key=GET%20/a', member)).body.error).not.toBe('project_access_denied');
    expect((await call('PUT', '/api/speed/standards', member, { read: 900 })).status).toBe(403);
  });

  it('智能体拿全局钥匙也能读慢接口报告，只限钥匙范围内的项目，不能改归类', async () => {
    const issue = async (projects: 'all' | string[]) => {
      const res = await call('POST', '/api/global-agent-keys', owner, { access: { canCreateProjects: false, projects } });
      expect(res.status).toBe(201);
      return res.body.plaintext as string;
    };
    const report = (key: string, id: string) => fetch(`${base}/api/projects/${id}/speed/report`, { headers: { 'x-ai-access-key': key } });
    const all = await issue('all');
    expect((await report(all, 'project-b')).status).toBe(200);
    expect((await credentialCall('GET', '/api/speed', all)).body.projects.map((p: any) => p.id)).toEqual(expect.arrayContaining(['project-a', 'project-b']));
    const one = await issue(['project-a']);
    expect((await report(one, 'project-a')).status).toBe(200);
    expect((await report(one, 'project-b')).status).toBe(403);
    expect((await credentialCall('GET', '/api/speed', one)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect((await credentialCall('PUT', '/api/projects/project-a/speed/kind', all, { key: 'GET /a', kind: 'read' })).status).toBeGreaterThanOrEqual(403);
    expect((await credentialCall('PUT', '/api/speed/standards', all, { read: 900 })).status).toBeGreaterThanOrEqual(403);
  });

  it('uses the effective verdict in both member reports and project improvements', async () => {
    expect((await grant(['project-a'])).status).toBe(200);
    for (const severity of ['P0', 'P1', 'P2']) {
      state.createAcceptanceReport({ projectId: 'project-a', title: severity, format: 'md',
        content: severity, verdict: 'pass', defectCounts: { [severity]: 1 } });
    }
    for (const area of ['reports', 'improvements']) {
      const value = await call('GET', '/api/projects/project-a/activity/' + area, member);
      expect(value.status).toBe(200);
      const reports = value.body.reports;
      expect(Object.fromEntries(reports.map((r: { title: string; verdict: string }) => [r.title, r.verdict])))
        .toEqual({ P0: 'fail', P1: 'fail', P2: 'pass' });
      for (const report of reports) expect(report).not.toHaveProperty('defectCounts');
    }
  });

  it('limits every project view and report body to live grants and omits global data', async () => {
    expect((await grant(['project-a'])).status).toBe(200);
    const report = (id: string) => state.createAcceptanceReport({ projectId: id, title: id, format: 'md', content: id });
    const a = report('project-a');
    const b = report('project-b');
    const raw = (id: string) => fetch(base + '/api/reports/' + id + '/raw', { headers: { Cookie: member } });
    for (const section of ['release-center', 'task-schedule', 'reports', 'status', 'improvements']) {
      const endpoint = (id: string) => call('GET', '/api/projects/' + id + '/activity/' + section, member);
      const value = await endpoint('project-a');
      expect(value.status).toBe(200);
      expect(JSON.stringify(value.body)).not.toMatch(/project-b|fixture-private-url|shareToken|objectKey/);
      if (section === 'status') expect(value.body.monitors).toEqual([{ id: 'project-a', name: 'project-a', status: 'up' }]);
      if (section === 'reports') expect(value.body.reports.map((r: any) => r.id)).toEqual([a.id]);
      expect((await endpoint('project-b')).status).toBe(403);
    }
    expect((await raw(a.id)).status).toBe(200);
    expect((await raw(b.id)).status).toBe(403);
    for (const url of ['/api/reports', '/api/uptime/summary', '/api/scheduled-jobs', '/api/bug-reports']) {
      expect((await call('GET', url, member)).status).toBe(403);
    }
    await grant([]);
    expect((await raw(a.id)).status).toBe(403);
    expect((await call('GET', '/api/projects/project-a/activity/status', member)).status).toBe(403);
  });

  it('工作连续性：管理员刷新项目列表、退出并重新登录后仍能管理原项目', async () => {
    const checkWorkspace = async (cookie: string) => {
      const result = await call('GET', '/api/projects', cookie);
      expect(result.status).toBe(200);
      expect(result.body.canManageProjects).toBe(true);
      expect(result.body.projects.map((p: { id: string }) => p.id).sort()).toEqual(['project-a', 'project-b']);
      expect((await call('GET', '/api/auth/users', cookie)).status).toBe(200);
    };
    await checkWorkspace(owner);
    await checkWorkspace(owner);
    expect((await call('POST', '/api/auth/logout', owner)).status).toBe(200);
    const login = await call('POST', '/api/auth/login', '', { username: 'owner', password: 'test-owner-password' });
    expect(login.status).toBe(200);
    expect(login.cookie).toBeTruthy();
    await checkWorkspace(login.cookie);
  });

  it.each(['成员', 'Agent'])('工作连续性：%s 从项目进入分支，看到预览入口、构建日志和对应部署记录', async role => {
    const projectId = 'project-a';
    const branch = state.getBranch('branch-project-a')!;
    const timestamp = new Date().toISOString();
    state.appendLog(branch.id, { type: 'build', startedAt: timestamp, status: 'completed',
      events: [{ step: 'build', status: 'done', log: 'workspace build complete', timestamp }] });
    const run = await new DeploymentRunService(state).begin({ projectId, branchId: branch.id, trigger: 'manual' });
    const key = role === 'Agent' ? seedLegacyProjectKey().plaintext : undefined;
    if (role === '成员') expect((await grant([projectId])).status).toBe(200);
    const read = async (url: string) => {
      const result = key ? await credentialCall('GET', url, key) : await call('GET', url, member);
      expect(result.status, url).toBe(200);
      return result.body;
    };
    const { projects } = await read('/api/projects');
    expect(projects).toContainEqual(expect.objectContaining({ id: projectId }));
    const { branches } = await read(`/api/branches?project=${projectId}`);
    const selected = branches.find((b: { id: string }) => b.id === branch.id);
    expect(selected).toMatchObject({ projectId, branch: 'feature', previewUrl: 'https://feature-project-a.example.test' });
    expect(selected.previewUrls).toContain(selected.previewUrl);
    const { logs } = await read(`/api/branches/${selected.id}/logs`);
    expect(logs[0].events[0].log).toContain('workspace build complete');
    const { runs } = await read(`/api/deployment-runs?project=${projectId}&branch=${selected.id}`);
    expect(runs[0]).toMatchObject({ id: run.id, branchId: selected.id, status: 'pending' });
  });

  it('accepts browser timing from a member through the real access middleware', async () => {
    const view = '4d'.repeat(16);
    const response = await fetch(base + '/api/client-performance', { method: 'POST',
      headers: { Cookie: member, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'page', view, route: 'design', phase: 'waiting', from: 'navigation',
        elapsedMs: 5300, browserAt: Date.now(), resources: [], path: '/private/suppressed' }) });
    expect(response.status).toBe(204);
    expect((await call('GET', '/api/cds-system/diagnostics/main-thread', member)).status).toBe(403);
    const diagnostic = await call('GET', '/api/cds-system/diagnostics/main-thread');
    expect(diagnostic.body.experience).toEqual(expect.arrayContaining([expect.objectContaining({ view, elapsedMs: 5300 })]));
    expect(JSON.stringify(diagnostic.body.experience)).not.toContain('/private/suppressed');
  });

  it('isolates project, cached branch and build-profile lists; old owner keeps global access', async () => {
    expect((await call('GET', '/api/projects', member)).body).toMatchObject({ projects: [], canManageProjects: false });
    expect((await call('GET', '/api/projects?view=workspace-picker', member)).body.projects).toEqual([]);
    // Warm the all-project cache as owner before the member request.
    expect((await call('GET', '/api/branches')).body.branches).toHaveLength(2);
    expect((await grant(['project-a'])).status).toBe(200);
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect((await call('GET', '/api/projects?view=workspace-picker', member)).body.projects.map((p: { id: string }) => p.id)).toEqual(['project-a']);
    const branches = await call('GET', '/api/branches', member);
    expect(branches.body.branches.map((b: any) => b.projectId)).toEqual(['project-a']);
    expect(branches.body.capacity).toBeUndefined();
    expect((await call('GET', '/api/build-profiles', member)).body.profiles.map((p: any) => p.projectId)).toEqual(['project-a']);
    expect((await call('GET', '/api/projects')).body.projects).toHaveLength(2);
    expect((await call('GET', '/api/projects')).body.canManageProjects).toBe(true);
  });

  it('keeps normal workspace authorization even in an authenticated preview with a demo project', async () => {
    const id = 'preview-demo';
    const at = new Date().toISOString();
    state.addProject({ id, slug: id, name: '演示项目', kind: 'git', createdAt: at, updatedAt: at });
    const designId = 'DSN-preview-navigation';
    const endpoint = `/api/projects/${id}/design`;
    const detail = `${endpoint}?view=content&designId=${designId}&version=1`;
    for (const previewMode of ['0', '1']) {
      vi.stubEnv('CDS_PREVIEW_INSTANCE', previewMode);
      expect((await call('GET', '/api/projects')).body.workspaceDemoProjectId).toBeUndefined();
      const planning = await call('GET', `/api/projects/${id}/planning?timeline=1`);
      const design = await call('GET', `/api/projects/${id}/design?view=summary`);
      expect(planning.status).toBe(200);
      expect(planning.body).toMatchObject({ projectId: id, decisions: [] });
      expect(planning.body.permissions).toContain('write');
      expect(design).toMatchObject({ status: 200, body: { projectId: id, permissions: { write: true } } });
      expect(design.body.designs.map((row: { id: string }) => row.id)).toEqual(previewMode === '1' ? [designId] : []);
      expect((await call('GET', detail)).status).toBe(previewMode === '1' ? 200 : 404);
      expect((await call('GET', detail, member)).status).toBe(404);
      expect((await call('GET', endpoint + '?view=summary', member)).status).toBe(404);
      expect((await call('GET', `/api/projects/${id}/planning`, member)).status).toBe(404);
      expect((await call('GET', `/api/projects/${id}/design`, member)).status).toBe(404);
    }
    expect((await grant([id, 'project-a'])).status).toBe(200);
    const picker = await call('GET', '/api/projects?view=workspace-picker', member);
    expect(picker.body.workspaceDemoProjectId).toBeUndefined();
    expect(picker.body.projects.map((row: { id: string }) => row.id).sort()).toEqual([id, 'project-a']);
    const library = await call('GET', endpoint + '?view=summary', member);
    expect(library.body).toMatchObject({ permissions: { write: true }, designs: [{ id: designId }] });
    const example = await call('GET', detail, member);
    expect(example).toMatchObject({ status: 200, body: {
      permissions: { actorId: library.body.permissions.actorId, write: false, review: false, sign: false, steward: false },
      designs: [{ id: designId, runs: [] }],
    } });
    expect(example.body.viewer).toBeUndefined();
    expect(example.body.designs[0].readOnlyDemo).toBe(true);
    expect((await call('GET', detail.replace('&version=1', ''), member)).body).toEqual(example.body);
    expect((await call('GET', endpoint + '?designId=' + designId, member)).body).toEqual(example.body);
    expect(example.body.designs[0].recordTopics).toHaveLength(3);
    expect((await call('GET', detail.replace('version=1', 'version=2'), member)).status).toBe(404);
    expect((await call('GET', detail + '&fromVersion=1', member)).status).toBe(404);
    expect((await call('GET', detail.replace(id, 'project-a'), member)).status).toBe(404);
    expect((await call('POST', endpoint + '/viewed', member, { kind: 'design', designId, version: 1 })).status).toBe(404);
    state.getProject(id)!.mirror = { source: 'parent-cds', capturedAt: at };
    expect((await call('GET', endpoint + '?view=summary', member)).status).toBe(404);
    expect((await call('GET', detail, member)).status).toBe(404);
  });

  it('returns only public preview inputs to members, preserving the owner config', async () => {
    const visible = await call('GET', '/api/config', member);
    expect(visible.status).toBe(200);
    expect(Object.keys(visible.body).sort()).toEqual(['previewDomain', 'workerPort']);
    expect(multiPreviewUrl({ id: 'branch-project-a', previewSlug: 'fixture-preview' }, visible.body,
      { protocol: 'https:', hostname: 'example.test' })).toBe('https://fixture-preview.example.test');
    expect(visible.body).not.toHaveProperty('jwt');
    expect(visible.body).not.toHaveProperty('sharedEnv');
    expect((await call('GET', '/api/config')).body).toHaveProperty('repoRoot', dir);
  });

  it('filters secondary CDS references and URL matches by target grants without hiding the source branch', async () => {
    await grant(['project-a']);
    state.updateProject('project-b', { gitDefaultBranch: 'feature' });
    Object.assign(state.getBranch('branch-project-b')!, {
      status: 'running', previewSlug: 'private-target-preview',
      services: { 'profile-project-b': { profileId: 'profile-project-b', containerName: 'target', hostPort: 10002, status: 'running' } },
    });
    state.setBranchProfileOverride('branch-project-a', 'profile-project-a', {
      env: { TARGET_BASE: '${CDS_REF:project-b/profile-project-b}' },
    });
    const resolvedUrl = (await call('GET', '/api/branches/branch-project-a/references')).body.references
      .find((ref: any) => ref.key === 'TARGET_BASE').resolved[0].url;
    expect(resolvedUrl).toEqual(expect.any(String));
    state.setBranchProfileOverride('branch-project-a', 'profile-project-a', {
      env: { TARGET_BASE: '${CDS_REF:project-b/profile-project-b}', TARGET_LITERAL_URL: resolvedUrl },
    });
    for (const route of ['references', 'service-graph']) {
      const url = `/api/branches/branch-project-a/${route}`;
      const view = await call('GET', url, member);
      expect(view.status).toBe(200);
      const refs = Object.fromEntries(view.body.references.map((ref: any) => [ref.key, ref]));
      expect(refs.TARGET_BASE.resolved[0]).toMatchObject({ url: null, status: 'restricted', target: { serviceId: 'profile-project-b' } });
      expect(refs.TARGET_BASE.resolved[0].target).not.toHaveProperty('projectId');
      expect(refs.TARGET_BASE.resolved[0].target).not.toHaveProperty('branchId');
      expect(refs.TARGET_BASE.value).toBe('${CDS_REF:project-b/profile-project-b}');
      expect(refs.TARGET_LITERAL_URL.matchedBranch).toBeNull();
      expect(refs.TARGET_LITERAL_URL.suggestion).toBeUndefined();
      expect(JSON.stringify(view.body)).not.toContain('branch-project-b');
      const ownerRefs = Object.fromEntries((await call('GET', url)).body.references.map((ref: any) => [ref.key, ref]));
      expect(ownerRefs.TARGET_BASE.resolved[0]).toMatchObject({ status: 'running', target: { projectId: 'project-b', branchId: 'branch-project-b' } });
      expect(ownerRefs.TARGET_LITERAL_URL.matchedBranch).toMatchObject({ branchId: 'branch-project-b' });
    }
    await grant(['project-a', 'project-b']);
    const grantedRefs = Object.fromEntries((await call('GET', '/api/branches/branch-project-a/references', member))
      .body.references.map((ref: any) => [ref.key, ref]));
    expect(grantedRefs.TARGET_BASE.resolved[0]).toMatchObject({ status: 'running', target: { branchId: 'branch-project-b' } });
    expect(grantedRefs.TARGET_LITERAL_URL.matchedBranch).toMatchObject({ branchId: 'branch-project-b' });
  });

  it('scopes deployment lists, detail, diagnosis and streams without leaking credentials', async () => {
    await grant(['project-a']);
    const runs = new DeploymentRunService(state);
    const a = await runs.begin({ projectId: 'project-a', branchId: 'branch-project-a', trigger: 'manual',
      message: 'PASSWORD=fake-run-secret' });
    const b = await runs.begin({ projectId: 'project-b', branchId: 'branch-project-b', trigger: 'manual' });
    const list = await call('GET', '/api/deployment-runs?project=project-a&branch=branch-project-a', member);
    expect(list.status).toBe(200);
    expect(list.body.runs.map((run: any) => run.id)).toEqual([a.id]);
    expect(JSON.stringify(list.body)).not.toContain('fake-run-secret');
    for (const url of [`/api/deployment-runs/${a.id}`, `/api/deployment-runs/${a.id}/diagnosis`]) {
      const result = await call('GET', url, member);
      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain('fake-run-secret');
    }
    for (const url of ['/api/deployment-runs', '/api/deployment-runs?project=project-b',
      `/api/deployment-runs/${b.id}`, `/api/deployment-runs/${b.id}/diagnosis`, `/api/deployment-runs/${b.id}/stream`]) {
      expect((await call('GET', url, member)).status).toBe(403);
    }
    const abort = new AbortController();
    const stream = await fetch(base + `/api/deployment-runs/${a.id}/stream`, { headers: { Cookie: member }, signal: abort.signal });
    const reader = stream.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('snapshot');
    expect(first).not.toContain('fake-run-secret');
    await grant([]);
    runs.append(a.id, { phase: 'build', level: 'info', message: 'after-revocation' });
    const next = await reader.read();
    expect(next.done).toBe(true);
    abort.abort();
    expect(JSON.stringify((await call('GET', `/api/deployment-runs/${a.id}`)).body)).toContain('fake-run-secret');
  });

  it('bounds a stalled grant response and restores late writes before releasing the gate', async () => {
    await grant(['project-a']);
    const previousFlushTimeout = process.env.CDS_GRANT_FLUSH_TIMEOUT_MS;
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '20');
    let finish!: () => void;
    const stalled = new Promise<void>(resolve => { finish = resolve; });
    const flush = vi.spyOn(state, 'flush').mockImplementationOnce(() => stalled);
    const response = await grant(['project-b']);
    expect(response.status).toBe(500);
    expect(response.body.error).toContain('持久化状态无法确认');
    const status = await call('GET', `/api/auth/users/${memberId}/projects`);
    expect(status.status).toBe(409);
    expect(status.body.update.reconciling).toBe(true);
    expect((await call('GET', '/api/projects', member)).status).toBe(409);
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', previousFlushTimeout);
    finish();
    await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(state, humanPrincipalId(memberId))).toBeUndefined(), { timeout: 2000 });
    expect(flush).toHaveBeenCalledTimes(3);
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'late-write-restored.json'));
    const restored = new StateService(path.join(dir, 'late-write-restored.json'));
    restored.load();
    expect(restored.getProjectGrants().filter(g => !g.revokedAt).map(g => g.projectId)).toEqual(['project-a']);
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '30000');
    expect((await grant(['project-b'])).status).toBe(200);
  });
  it('restores a timed-out grant snapshot on restart before allowing the member or linked credentials', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const projectKey = (await credentialCall('POST', '/api/identity/project-credentials', userKey, { projectId: 'project-a' })).body.plaintext;
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '20');
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(state, 'flush').mockImplementationOnce(() => pending);
    try {
      expect((await grant(['project-b'])).status).toBe(500);
      vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '30000');
      await flushAllJsonStateStores();
      fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'interrupted-grant.json'));
      for (const failedStep of ['save', 'flush'] as const) {
        const retryPath = path.join(dir, `startup-retry-${failedStep}.json`);
        fs.copyFileSync(path.join(dir, 'interrupted-grant.json'), retryPath);
        const retry = new StateService(retryPath, dir);
        if (failedStep === 'save') {
          const save = retry.save.bind(retry);
          let failRecoverySave = true;
          vi.spyOn(retry, 'save').mockImplementation(hints => {
            if (failRecoverySave && humanProjectGrantUpdateStatus(retry, principalId)?.reconciling) {
              failRecoverySave = false;
              throw new Error('fake startup recovery save failure');
            }
            save(hints);
          });
        }
        else vi.spyOn(retry, 'flush').mockRejectedValueOnce(new Error('fake startup flush failure'));
        retry.load();
        expect(humanProjectGrantUpdateStatus(retry, principalId)?.reconciling).toBe(true);
        expect(resolveUserCredential(retry, userKey)).toBeNull();
        await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(retry, principalId)).toBeUndefined());
        expect(retry.getProjectGrants().filter(g => g.principalId === principalId && !g.revokedAt).map(g => g.projectId)).toEqual(['project-a']);
        const reloaded = new StateService(retryPath, dir);
        reloaded.load();
        expect(reloaded.getHumanAccessRecoveries()).toEqual({});
        expect(reloaded.getProjectGrants().filter(g => g.principalId === principalId && !g.revokedAt).map(g => g.projectId)).toEqual(['project-a']);
      }
      const restarted = new StateService(path.join(dir, 'interrupted-grant.json'), dir);
      let allowStartup!: () => void;
      const startup = new Promise<void>(resolve => { allowStartup = resolve; });
      vi.spyOn(restarted, 'flush').mockImplementationOnce(() => startup);
      restarted.load();
      expect(restarted.getProjectGrants().filter(g => g.principalId === humanPrincipalId(memberId) && !g.revokedAt).map(g => g.projectId)).toEqual(['project-a']);
      expect(humanProjectGrantUpdateStatus(restarted, principalId)?.reconciling).toBe(true);
      const config: CdsConfig = { repoRoot: dir, worktreeBase: path.join(dir, 'worktrees'), masterPort: 9900,
        workerPort: 5500, dockerNetwork: 'cds', portStart: 10001, sharedEnv: {},
        jwt: { secret: 'test', issuer: 'test' }, rootDomains: ['example.test'] };
      const restartedApp = createServer({ stateService: restarted, worktreeService: new WorktreeService(shell, dir),
        shell, config, authStore: store, registry: new ExecutorRegistry(restarted), bridgeService: {} as any,
        containerService: container as any,
        proxyService: { getProxyLog: () => [], setOnProxyLog: () => {}, handleSwitchFromExpress: () => {} } as any });
      const restartedServer = restartedApp.listen(0, '127.0.0.1');
      await new Promise<void>(resolve => restartedServer.once('listening', resolve));
      const restartedBase = `http://127.0.0.1:${(restartedServer.address() as { port: number }).port}`;
      const read = (url: string, key?: string) => fetch(restartedBase + url,
        { headers: key ? { 'x-ai-access-key': key } : { Cookie: member } });
      try {
        expect((await read('/api/projects')).status).toBe(409);
        expect((await read('/api/projects', userKey)).status).toBe(401);
        expect((await read('/api/build-profiles?project=project-a', projectKey)).status).toBe(401);
        allowStartup();
        await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(restarted, principalId)).toBeUndefined());
        expect((await (await read('/api/projects')).json()).projects.map((p: any) => p.id)).toEqual(['project-a']);
        expect((await read('/api/branches/branch-project-b')).status).toBe(403);
        expect((await read('/api/projects', userKey)).status).toBe(200);
        expect((await read('/api/build-profiles?project=project-a', projectKey)).status).toBe(200);
      } finally {
        allowStartup();
        restartedServer.closeAllConnections();
        await new Promise<void>(resolve => restartedServer.close(() => resolve()));
      }
      await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(restarted, humanPrincipalId(memberId))).toBeUndefined());
      await restarted.flush();
      const confirmed = new StateService(path.join(dir, 'interrupted-grant.json'), dir);
      confirmed.load();
      expect(confirmed.getProjectGrants().filter(g => g.principalId === humanPrincipalId(memberId) && !g.revokedAt).map(g => g.projectId)).toEqual(['project-a']);
    } finally { finish(); }
  });

  it.each(['disabled', 'active'] as const)('keeps interrupted linked %s changes disabled across a restart', async status => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const key = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    if (status === 'active') await setMemberStatus('disabled');
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '20');
    let finish!: () => void;
    vi.spyOn(state, 'flush').mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
      expect((await setMemberStatus(status)).status).toBe(500);
      vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '30000');
      await flushAllJsonStateStores();
      const restartPath = path.join(dir, `interrupted-${status}.json`);
      fs.copyFileSync(path.join(dir, 'state.json'), restartPath);
      const restarted = new StateService(restartPath, dir);
      restarted.load();
      expect(restarted.getPrincipal(principalId)?.status).toBe('disabled');
      expect(resolveUserCredential(restarted, key)).toBeNull();
      await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(restarted, principalId)).toBeUndefined());
      expect(resolveUserCredential(restarted, key)).toBeNull();
      await restarted.flush();
      const confirmed = new StateService(restartPath, dir);
      confirmed.load();
      expect(confirmed.getPrincipal(principalId)?.status).toBe('disabled');
    } finally { finish(); }
  });

  it('reports a confirmed grant separately when journal cleanup fails, retaining the gate until cleanup recovers', async () => {
    const flush = state.flush.bind(state);
    vi.spyOn(state, 'flush').mockImplementationOnce(flush).mockRejectedValueOnce(new Error('fake journal cleanup failure'));
    const result = await grant(['project-a']);
    expect(result.status).toBe(500);
    expect(result.body.error).toContain('项目授权已保存');
    expect(result.body.error).not.toContain('本次修改未生效');
    await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(state, humanPrincipalId(memberId))).toBeUndefined());
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect(state.getHumanAccessRecoveries()).toEqual({});
  });

  it('blocks cross-project reads, writes, query overrides, derivation and system/credential escalation', async () => {
    await grant(['project-a']);
    state.getBuildProfilesForProject('project-a')[0].command = 'API_TOKEN=fake-command-env-secret redis-server --requirepass fake-command-flag-secret';
    const memberProfiles = JSON.stringify((await call('GET', '/api/build-profiles', member)).body);
    expect(memberProfiles).not.toContain('fake-command-env-secret');
    expect(memberProfiles).not.toContain('fake-command-flag-secret');
    expect(JSON.stringify((await call('GET', '/api/build-profiles')).body)).toContain('fake-command-env-secret');
    state.setBranchExtraProfiles('branch-project-a', [{ id: 'extra', name: 'extra', dockerImage: 'node:20',
      command: '', workDir: '.', containerPort: 3001,
      deployModes: { alternate: { label: 'alternate', env: { API_TOKEN: 'extra-mode-secret' } } } }]);
    for (const [method, url, body] of [
      ['GET', '/api/projects/project-b'], ['GET', '/api/branches/branch-project-b'],
      ['POST', '/api/branches/branch-project-b/stop', {}],
      ['PATCH', '/api/branches/branch-project-a', { projectId: 'project-b' }],
      ['POST', '/api/branches/branch-project-a/copy-config-from/branch-project-b', {}],
      ['POST', '/api/branches', { branch: 'new', sourceBranchId: 'branch-project-b', projectId: 'project-a' }],
      ['POST', '/api/branches?project=project-a', { branch: 'default-bypass' }],
      ['GET', '/api/branches?project=project-b'], ['GET', '/api/branches?project=project-a&project=project-b'],
      ['GET', '/api/cds-system/operator/ops'], ['GET', '/api/env?scope=_all'],
      ['POST', '/api/identity/grants', { principalId: humanPrincipalId(memberId), projectId: 'project-b' }],
      ['POST', '/api/branches/branch-project-a/container-env', {}],
      ['GET', '/api/branches/branch-project-a/container-logs-stream/profile-project-a?unmask=1'],
      ['PUT', '/api/branches/branch-project-a/profile-overrides/profile-project-a', { command: 'arbitrary host command' }],
      ['PUT', '/api/branches/branch-project-a/custom-domains', { domains: ['other.example.test'] }],
      ['GET', '/api/projects/project-a/agent-keys'], ['POST', '/api/projects', {}],
      ['GET', '/api/projects/project-a/compose'], ['GET', '/api/projects/project-a/status-page'],
      ['GET', '/api/projects/project-a/storage'],
      ['DELETE', '/api/projects/project-a', {}],
    ] as const) {
      expect((await call(method, url, member, body)).status, `${method} ${url}`).toBe(403);
    }
    expect((await call('PATCH', '/api/branches/branch-project-a', member, { notes: 'guest edited' })).status).toBe(200);
    expect(state.getBranch('branch-project-a')?.notes).toBe('guest edited');
    state.setBranchProfileOverride('branch-project-a', 'profile-project-a', {
      command: 'redis-server --requirepass test-override-command-secret',
    });
    const profiles = await call('GET', '/api/branches/branch-project-a/profile-overrides', member);
    expect(profiles.status).toBe(200);
    expect(JSON.stringify(profiles.body)).not.toContain('test-project-secret');
    expect(JSON.stringify(profiles.body)).not.toContain('test-mode-secret');
    expect(JSON.stringify(profiles.body)).not.toContain('test-override-command-secret');
    expect(state.getBranch('branch-project-a')?.profileOverrides?.['profile-project-a'].command)
      .toContain('test-override-command-secret');
    expect(JSON.stringify((await call('GET', '/api/branches/branch-project-a/profile-overrides')).body))
      .toContain('test-override-command-secret');
    expect(profiles.body.profiles[0].effective.env.NODE_ENV).toBe('test');
    for (const url of ['/api/branches', '/api/branches/branch-project-a', '/api/branches/branch-project-a/extra-services']) {
      const view = await call('GET', url, member);
      expect(view.status).toBe(200);
      expect(JSON.stringify(view.body)).not.toContain('extra-mode-secret');
    }
    expect(state.getBranch('branch-project-a')?.extraProfiles?.[0].deployModes?.alternate.env?.API_TOKEN).toBe('extra-mode-secret');
    state.setBranchExtraProfiles('branch-project-a', []);
    expect((await call('POST', '/api/branches/branch-project-a/stop', member, {})).status).toBe(200);
    expect(state.getBranch('branch-project-a')?.stopCount).toBe(1);
  });

  it('projects member summaries through safe metadata while preserving owner and stored credentials', async () => {
    state.updateProject('project-a', {
      gitRepoUrl: 'https://x-access-token:fake-repo-pat@github.com/example/repo.git',
      serviceEnv: { API_TOKEN: 'fake-service-secret' }, statusPageToken: 'fake-status-secret',
      composeYaml: 'PASSWORD: fake-compose-secret', cloneStatus: 'error', cloneError: 'fake-clone-secret',
      customEnv: { TOKEN: 'fake-custom-secret' }, defaultEnv: { PASSWORD: 'fake-default-secret' },
    });
    await grant(['project-a']);
    for (const url of ['/api/projects', '/api/projects/project-a']) {
      const result = await call('GET', url, member);
      expect(result.status).toBe(200);
      const text = JSON.stringify(result.body);
      for (const secret of ['fake-repo-pat', 'fake-service-secret', 'fake-status-secret', 'fake-compose-secret', 'fake-clone-secret', 'fake-custom-secret', 'fake-default-secret']) {
        expect(text, url).not.toContain(secret);
        expect(JSON.stringify((await call('GET', url)).body), url).toContain(secret);
      }
      const project = result.body.projects?.[0] || result.body;
      expect(project.gitRepoUrl).toBe('https://github.com/example/repo.git');
      expect(project.name).toBe('project-a');
      expect(project.serviceEnv).toBeUndefined();
      expect(project.statusPageToken).toBeUndefined();
      expect(project.recovery).toBeUndefined();
    }
    expect(state.getProject('project-a')?.gitRepoUrl).toContain('fake-repo-pat');
    expect(state.getProject('project-a')?.serviceEnv?.API_TOKEN).toBe('fake-service-secret');
  });

  it.each(['mysql', 'mongo'] as const)('allows only existing read-only %s commands in authorized resources', async runtime => {
    const mongo = runtime === 'mongo';
    if (!mongo) vi.spyOn(sqlConsole, 'executeSqlConsole').mockResolvedValue({ columns: ['answer'], rows: [['1']], rowCount: 1, resultSets: [{ columns: ['answer'], rows: [['1']], rowCount: 1 }], output: 'SQL 执行完成。' });
    state.addInfraService({ id: runtime, projectId: 'project-a', name: runtime, dockerImage: mongo ? 'mongo:7' : 'mysql:8',
      containerPort: mongo ? 27017 : 3306, hostPort: mongo ? 27017 : 3306, containerName: `fixture-${runtime}`, status: 'running',
      dbName: 'app', env: mongo ? { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: 'fake-db-password', MONGO_INITDB_DATABASE: 'app' }
        : { MYSQL_DATABASE: 'app', MYSQL_USER: 'app', MYSQL_PASSWORD: 'fake-db-password', MYSQL_ROOT_PASSWORD: 'fake-root-password' },
      volumes: [], createdAt: new Date().toISOString() });
    shell.addResponsePattern(mongo ? /fixture-mongo.*mongosh/s : /docker exec.* mysql /s, () => ({
      stdout: mongo ? '[{"_id":"u1","name":"Ann"}]\n' : 'answer\n1\n', stderr: '', exitCode: 0,
    }));
    await grant(['project-a']);
    const suffix = `/resources/infra%3A${runtime}/data/${mongo ? 'mongo/command' : 'query'}`;
    const body = mongo ? { database: 'app', command: 'db.getCollection("users").find({}).limit(50);' } : { sql: 'SELECT 1 AS answer' };
    const url = '/api/branches/branch-project-a' + suffix;
    const ownerView = await call('POST', url, owner, body);
    expect(ownerView.status).toBe(200);
    const view = await call('POST', url, member, body);
    expect(view.status).toBe(200);
    expect(view.body).toEqual(ownerView.body);
    expect(JSON.stringify(view.body)).toContain(mongo ? 'Ann' : 'answer');
    const callsBeforeWrite = shell.commands.length;
    const writeBody = mongo ? { database: 'app', command: 'db.getCollection("users").deleteMany({});' } : { sql: 'DELETE FROM users' };
    expect((await call('POST', url, member, writeBody)).status).toBe(400);
    expect(shell.commands.length).toBe(callsBeforeWrite);
    const writeUrl = '/api/branches/branch-project-a' + `/resources/infra%3A${runtime}/data/${mongo ? 'mongo/write' : 'query-write'}`;
    expect((await call('POST', writeUrl, member, writeBody)).status).toBe(403);
    expect((await call('POST', '/api/branches/branch-project-b' + suffix, member, body)).status).toBe(403);
    expect((await call('POST', url + '/unexpected', member, body)).status).toBe(403);
    await grant([]);
    expect((await call('POST', url, member, body)).status).toBe(403);
    expect((await call('POST', url, owner, body)).status).toBe(200);
  });

  it('rejects non-commit checkout input before any shell command for both members and owners', async () => {
    await grant(['project-a']);
    for (const cookie of [member, owner]) {
      for (const hash of ['HEAD; touch /tmp/cds-checkout-injection', 'abc1234\ntrue', 'abc1234`true`', '--detach', 'HEAD', 'abc123', 'g'.repeat(7), 'a'.repeat(41)]) {
        const before = shell.commands.length;
        const result = await call('POST', '/api/branches/branch-project-a/checkout/' + encodeURIComponent(hash), cookie);
        expect(result.status).toBe(400);
        expect(shell.commands.length).toBe(before);
        expect(state.getBranch('branch-project-a')?.pinnedCommit).toBeUndefined();
      }
    }
  });

  it.each(['exit', 'throw', 'long'] as const)('masks authorized remote fetch failures before truncation (%s)', async kind => {
    await grant(['project-a']);
    const password = kind === 'long' ? 'fake-origin-password-'.repeat(40) : 'fake-origin-password';
    const raw = `fatal: unable to access https://fixture-user:${password}@github.com/example/repo.git: repository unavailable`;
    shell.addResponsePattern(/git fetch origin --prune/, () => {
      if (kind === 'throw') throw new Error(raw);
      return { stdout: '', stderr: raw, exitCode: 128 };
    });
    const memberView = await call('GET', '/api/remote-branches?project=project-a', member);
    expect(memberView.status).toBe(kind === 'throw' ? 500 : 502);
    expect(JSON.stringify(memberView.body)).not.toContain('fake-origin-password');
    expect(JSON.stringify(memberView.body)).toContain('repository unavailable');
    const ownerView = await call('GET', '/api/remote-branches?project=project-a', owner);
    expect(ownerView.status).toBe(memberView.status);
    expect(JSON.stringify(ownerView.body)).toContain('fake-origin-password');
    const before = shell.commands.length;
    expect((await call('GET', '/api/remote-branches?project=project-b', member)).status).toBe(403);
    await grant([]);
    expect((await call('GET', '/api/remote-branches?project=project-a', member)).status).toBe(403);
    expect(shell.commands.length).toBe(before);
  });

  it.each(['abc1234', 'DEADBEEF', 'a'.repeat(40)])('keeps authorized commit checkout and pin state for %s', async hash => {
    await grant(['project-a']);
    shell.addResponsePattern(/git cat-file -t /, () => ({ stdout: 'commit\n', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/git checkout /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/git log --oneline -1/, () => ({ stdout: 'abc1234 历史提交\n', stderr: '', exitCode: 0 }));
    const fullSha = 'abc1234' + 'a'.repeat(33);
    shell.addResponsePattern(/git rev-parse --verify HEAD/, () => ({ stdout: fullSha + '\n', stderr: '', exitCode: 0 }));
    for (const cookie of [member, owner]) {
      const result = await call('POST', '/api/branches/branch-project-a/checkout/' + hash, cookie);
      expect(result.status).toBe(200);
      expect(result.body.pinnedCommit).toBe(fullSha);
      expect(state.getBranch('branch-project-a')?.pinnedCommit).toBe(fullSha);
      expect(shell.commands).toContain(`git cat-file -t '${hash}'`);
      expect(shell.commands).toContain(`git checkout --detach '${hash}'`);
    }
    expect((await call('POST', '/api/branches/branch-project-b/checkout/' + hash, member)).status).toBe(403);
    await grant([]);
    const before = shell.commands.length;
    expect((await call('POST', '/api/branches/branch-project-a/checkout/' + hash, member)).status).toBe(403);
    expect(shell.commands.length).toBe(before);
    expect((await call('POST', '/api/branches/branch-project-a/checkout/' + hash, owner)).status).toBe(200);
  });

  it('hides resource connection credentials in cached lists and direct resource reads without mutating owner data', async () => {
    state.addInfraService({ id: 'redis', projectId: 'project-a', name: 'Redis', dockerImage: 'redis:7',
      containerPort: 6379, hostPort: 16379, containerName: 'test-redis', status: 'stopped',
      volumes: [], env: { REDIS_PASSWORD: 'fake-resource-env-secret' },
      command: ['env', 'API_TOKEN=fake-resource-command-env-secret', 'redis-server', '--requirepass', 'fake-resource-command-secret'], createdAt: new Date().toISOString() });
    state.upsertResourceExternalAccess({ projectId: 'project-a', branchId: 'branch-project-a',
      resourceId: 'infra:redis', enabled: true, kind: 'tcp', allowlist: [],
      connectionString: 'redis://:fake-resource-connection-secret@redis.example.test:16379/0' });
    await grant(['project-a']);
    for (const url of ['/api/branches', '/api/branches/branch-project-a/resources']) {
      // Warm the owner cache first; member projections must never mutate it.
      const ownerView = await call('GET', url);
      expect(JSON.stringify(ownerView.body)).toContain('fake-resource-connection-secret');
      const view = await call('GET', url, member);
      expect(view.status).toBe(200);
      const resources = view.body.resources || view.body.branches.find((b: any) => b.id === 'branch-project-a').resources;
      const redis = resources.find((r: any) => r.id === 'infra:redis');
      expect(redis.serviceName).toBe('Redis');
      expect(redis.connectionString).toBeUndefined();
      expect(redis.externalAccess.connectionString).toBeUndefined();
      for (const secret of ['fake-resource-connection-secret', 'fake-resource-env-secret', 'fake-resource-command-secret', 'fake-resource-command-env-secret']) {
        expect(JSON.stringify(view.body), url).not.toContain(secret);
      }
      expect(JSON.stringify((await call('GET', url)).body)).toContain('fake-resource-connection-secret');
    }
    expect(state.getResourceExternalAccessForBranch('project-a', 'branch-project-a')[0].connectionString)
      .toContain('fake-resource-connection-secret');
    expect(state.getInfraServiceForProjectAndId('project-a', 'redis')?.command)
      .toContain('fake-resource-command-secret');
  });

  it('denies raw container streams and owner-unmasked archives but preserves owner archive reads', async () => {
    state.appendContainerLogArchive('branch-project-a', { projectId: 'project-a', profileId: 'profile-project-a',
      source: 'container-logs-api', masked: false, logs: 'PASSWORD=fake-owner-archive-secret' });
    await grant(['project-a']);
    for (const url of [
      '/api/branches/branch-project-a/container-logs-stream/profile-project-a',
      '/api/branches/branch-project-a/container-logs-stream/profile-project-a?unmask=1',
      '/api/branches/branch-project-a/container-log-archives',
      '/api/branches/branch-project-a/container-log-archives?includeLogs=1',
    ]) {
      const view = await call('GET', url, member);
      expect(view.status, url).toBe(403);
      expect(JSON.stringify(view.body)).not.toContain('fake-owner-archive-secret');
    }
    const ownerView = await call('GET', '/api/branches/branch-project-a/container-log-archives?includeLogs=1');
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.archives[0].logs).toContain('fake-owner-archive-secret');
    expect(state.getContainerLogArchives('branch-project-a')[0].masked).toBe(false);
  });

  it.each(['create', 'pull', 'clone-failure', 'uncloned-origin'] as const)('masks member Git failure through %s without changing owner diagnostics', async action => {
    await grant(['project-a']);
    const raw = 'repository unavailable https://fixture-user:fake-mutation-pat@github.com/fixture/repository.git';
    shell.addResponsePattern(/git fetch/, () => ({ stdout: '', stderr: raw, exitCode: 128 }));
    const method = 'POST';
    const url = action === 'pull' ? '/api/branches/branch-project-a/pull' : '/api/branches';
    const body = action === 'pull' ? {} : { projectId: 'project-a', branch: 'fixture-fetch-failure' };
    if (action === 'clone-failure') state.updateProject('project-a', { cloneStatus: 'error', cloneError: raw });
    if (action === 'uncloned-origin') state.updateProject('project-a', {
      gitRepoUrl: 'https://fixture-user:fake-mutation-pat@github.com/fixture/repository.git', repoPath: undefined,
    });
    const expectedStatus = action === 'clone-failure' || action === 'uncloned-origin' ? 409 : 500;
    const view = await call(method, url, member, body);
    expect(view.status).toBe(expectedStatus);
    expect(JSON.stringify(view.body)).not.toContain('fake-mutation-pat');
    expect(JSON.stringify(view.body)).toContain(action === 'uncloned-origin' ? 'github.com/fixture/repository.git' : 'repository unavailable');
    expect((await call(method, url, owner, body)).status).toBe(expectedStatus);
    expect(JSON.stringify((await call(method, url, owner, body)).body)).toContain('fake-mutation-pat');
    const calls = shell.commands.length;
    expect((await call(method, action === 'pull' ? '/api/branches/branch-project-b/pull' : url, member,
      action === 'pull' ? {} : { ...body, projectId: 'project-b' })).status).toBe(403);
    expect(shell.commands).toHaveLength(calls);
    await grant([]);
    expect((await call(method, url, member, body)).status).toBe(403);
    expect(shell.commands).toHaveLength(calls);
  });

  it.each(['1', 'true'] as const)('denies member force=%s before a paused project deploy, retaining owner escape hatch', async force => {
    await grant(['project-a']);
    state.updateProject('project-a', { paused: true });
    const ownerGate = await call('POST', '/api/branches/branch-project-a/deploy', owner, {});
    expect(ownerGate.status).toBe(423);
    expect(ownerGate.body.error).toBe('project_paused');
    const memberGate = await fetch(base + `/api/branches/branch-project-a/deploy?force=${force}`, {
      method: 'POST', headers: { Cookie: member, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(memberGate.status).toBe(403);
    expect((await memberGate.json()).error).toBe('human_project_forbidden');
    const calls = shell.commands.length;
    for (const suffix of ['/deploy', '/deploy/profile-project-a', '/force-rebuild/profile-project-a']) {
      const res = await fetch(base + `/api/branches/branch-project-a${suffix}?force=${force}`, {
        method: 'POST', headers: { Cookie: member, 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('human_project_forbidden');
    }
    expect(shell.commands).toHaveLength(calls);
    // An owner still passes the pause gate. Stream outcome is handled by the
    // isolated dependencies; no real containers or remote executors are used.
    const allowed = await fetch(base + `/api/branches/branch-project-a/deploy?force=${force}`, {
      method: 'POST', headers: { Cookie: owner, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(allowed.status).toBe(200);
    await allowed.text();
  });

  it.each(['/deploy', '/deploy/profile-project-a', '/force-rebuild/profile-project-a'])('applies owner project pause to member %s without suppressing reads', async suffix => {
    await grant(['project-a']);
    state.updateProject('project-a', { paused: true });
    const calls = shell.commands.length;
    const res = await fetch(base + '/api/branches/branch-project-a' + suffix, {
      method: 'POST', headers: { Cookie: member, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(423);
    const body = await res.json();
    expect(body.error).toBe('project_paused');
    expect(body).not.toHaveProperty('escapeHatch');
    expect(JSON.stringify(body)).not.toContain('?force=');
    expect(shell.commands).toHaveLength(calls);
    expect((await call('GET', '/api/projects/project-a', member)).status).toBe(200);
  });

  it('masks derived branch creation success and flush-failure responses without changing stored or owner credentials', async () => {
    vi.spyOn(WorktreeService.prototype, 'create').mockResolvedValue();
    state.setBranchExtraProfiles('branch-project-a', [{ id: 'extra', name: 'extra', dockerImage: 'node:20',
      command: 'redis-server --requirepass fake-derived-command-secret', workDir: '.', containerPort: 3001,
      env: { API_TOKEN: 'fake-derived-env-secret' },
      deployModes: { alternate: { label: 'alternate', env: { PASSWORD: 'fake-derived-mode-secret' } } } }]);
    state.setBranchProfileOverride('branch-project-a', 'profile-project-a', {
      command: 'redis-server --requirepass fake-derived-override-secret', env: { TOKEN: 'fake-derived-override-env' },
    });
    await grant(['project-a']);
    const secrets = ['fake-derived-command-secret', 'fake-derived-env-secret', 'fake-derived-mode-secret',
      'fake-derived-override-secret', 'fake-derived-override-env'];
    const created = await call('POST', '/api/branches', member, {
      branch: 'member-derived', projectId: 'project-a', sourceBranchId: 'branch-project-a',
    });
    expect(created.status).toBe(201);
    for (const secret of secrets) expect(JSON.stringify(created.body)).not.toContain(secret);
    expect(state.getBranch(created.body.branch.id)?.extraProfiles?.[0].env?.API_TOKEN).toBe('fake-derived-env-secret');
    const ownerCreated = await call('POST', '/api/branches', owner, {
      branch: 'owner-derived', projectId: 'project-a', sourceBranchId: 'branch-project-a',
    });
    expect(ownerCreated.status).toBe(201);
    for (const secret of secrets) expect(JSON.stringify(ownerCreated.body)).toContain(secret);
    vi.spyOn(state, 'flush').mockRejectedValueOnce(new Error('fake state flush failure'));
    const failed = await call('POST', '/api/branches', member, {
      branch: 'member-derived-flush-error', projectId: 'project-a', sourceBranchId: 'branch-project-a',
    });
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('state_flush_failed');
    for (const secret of secrets) expect(JSON.stringify(failed.body)).not.toContain(secret);
    expect(state.getBranch(failed.body.branch.id)?.profileOverrides?.['profile-project-a'].command)
      .toContain('fake-derived-override-secret');
  });

  it('masks member diagnostics, operation history and embedded service logs while retaining owner and stored output', async () => {
    const branch = state.getBranch('branch-project-a')!;
    branch.status = 'error';
    branch.services['profile-project-a'] = { profileId: 'profile-project-a', containerName: 'fake-container',
      hostPort: 13000, status: 'error', buildLog: 'TOKEN=fake-service-log-secret' };
    state.appendLog(branch.id, { type: 'build', startedAt: new Date().toISOString(), status: 'error',
      events: [{ step: 'build', status: 'error', log: 'API_TOKEN=fake-operation-secret',
        detail: { env: { API_TOKEN: 'fake-structured-log-secret' }, command: 'redis-server --requirepass fake-log-command-secret' },
        timestamp: new Date().toISOString() }] });
    state.appendActivityLog('project-a', { type: 'resource-data-query', branchId: branch.id,
      branchName: branch.branch, actor: 'owner', resourceId: 'app:profile-project-a', resourceName: 'App',
      result: 'success', note: 'API_TOKEN=fake-activity-secret' });
    await grant(['project-a']);
    for (const [url, secret] of [
      ['/api/branches/branch-project-a/failure-diagnosis', 'fake-diagnostic-secret'],
      ['/api/branches/branch-project-a/logs', 'fake-operation-secret'],
      ['/api/branches/branch-project-a', 'fake-service-log-secret'],
      ['/api/branches', 'fake-service-log-secret'],
      ['/api/branches/branch-project-a/resources', 'fake-service-log-secret'],
      ['/api/branches/branch-project-a/activity-logs', 'fake-activity-secret'],
      ['/api/branches/branch-project-a/resources/app%3Aprofile-project-a/audit', 'fake-activity-secret'],
    ]) {
      expect(JSON.stringify((await call('GET', url)).body), url).toContain(secret);
      const view = await call('GET', url, member);
      expect(view.status, url).toBe(200);
      expect(JSON.stringify(view.body), url).not.toContain(secret);
      expect(JSON.stringify((await call('GET', url)).body), url).toContain(secret);
    }
    expect(state.getLogs(branch.id)[0].events[0].log).toContain('fake-operation-secret');
    const memberLogs = JSON.stringify((await call('GET', '/api/branches/branch-project-a/logs', member)).body);
    expect(memberLogs).not.toContain('fake-structured-log-secret');
    expect(memberLogs).not.toContain('fake-log-command-secret');
    const ownerLogs = JSON.stringify((await call('GET', '/api/branches/branch-project-a/logs')).body);
    expect(ownerLogs).toContain('fake-structured-log-secret');
    expect(ownerLogs).toContain('fake-log-command-secret');
    expect(branch.services['profile-project-a'].buildLog).toContain('fake-service-log-secret');
  });

  it('projects runtime verification logs for members while preserving owner diagnostics and the log source', async () => {
    await grant(['project-a']);
    const sourceLog = ['runtime healthy', 'PASSWORD=fake-runtime-env-secret', 'API_TOKEN=fake-runtime-token-secret',
      'mongodb://runtime-user:fake-runtime-uri-secret@db.example.test/app', 'redis-server --requirepass fake-runtime-cli-secret'].join('\n');
    const branch = state.getBranch('branch-project-a')!;
    branch.services['profile-project-a'] = { profileId: 'profile-project-a', containerName: 'runtime-fixture', hostPort: 10001, status: 'running' };
    container.isRunning = async () => true;
    const readLogs = vi.spyOn(container, 'getLogs').mockResolvedValue(sourceLog);
    const url = '/api/branches/branch-project-a/verify-runtime/profile-project-a';
    expect((await call('POST', url, owner, {})).body.recentLogs).toBe(sourceLog);
    const view = await call('POST', url, member, {});
    expect(view.status).toBe(200);
    expect(view.body.container).toBe('runtime-fixture');
    expect(view.body.recentLogs).toContain('runtime healthy');
    expect(view.body.warnings.length).toBeGreaterThan(0);
    for (const secret of ['fake-runtime-env-secret', 'fake-runtime-token-secret', 'fake-runtime-uri-secret', 'fake-runtime-cli-secret']) {
      expect(JSON.stringify(view.body)).not.toContain(secret);
    }
    expect((await call('POST', url, owner, {})).body.recentLogs).toBe(sourceLog);
    expect(await readLogs()).toBe(sourceLog);
    expect((await call('POST', '/api/branches/branch-project-b/verify-runtime/profile-project-b', member, {})).status).toBe(403);
  });

  it.each([
    ['GET', '/resources/app%3Aprofile-project-a/logs', undefined],
    ['POST', '/container-logs', { profileId: 'profile-project-a' }],
  ] as const)('projects CLI credentials in member log snapshots through %s %s', async (method, suffix, body) => {
    await grant(['project-a']);
    const sourceLog = 'runtime healthy\nredis-server --requirepass fake-snapshot-cli-secret';
    state.getBranch('branch-project-a')!.services['profile-project-a'] = {
      profileId: 'profile-project-a', containerName: 'snapshot-fixture', hostPort: 10001, status: 'running',
    };
    container.isRunning = async () => true;
    vi.spyOn(container, 'getLogs').mockResolvedValue(sourceLog);
    const url = '/api/branches/branch-project-a' + suffix;
    expect((await call(method, url + '?unmask=1', owner, body)).body.logs).toBe(sourceLog);
    const view = await call(method, url, member, body);
    expect(view.status).toBe(200);
    expect(view.body.logs).toContain('runtime healthy');
    expect(view.body.logs).not.toContain('fake-snapshot-cli-secret');
    expect((await call(method, url + '?unmask=1', member, body)).status).toBe(403);
    expect((await call(method, url + '?unmask=1', owner, body)).body.logs).toBe(sourceLog);
    expect(await container.getLogs()).toBe(sourceLog);
  });

  it('projects complete executor frames for members without forwarding split raw credentials; owner keeps raw output', async () => {
    const remote = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        if (req.url === '/exec/deployment-owner') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ qualified: true, admissionId: 'fixture-admission' })); return; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: step\ndata: {"step":"build","status":"running","title":"safe progress","detail":{"env":{"PASSWORD":"fake-remote-map-secret"}}}\n\n');
        res.write('event: log\ndata: {"profileId":"profile-project-a","chunk":"API_TOKEN=fake-remote-');
        setImmediate(() => res.end('chunk-secret"}\n\nevent: complete\ndata: {"ok":true,"services":{}}\n\n'));
      });
    });
    remote.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => remote.once('listening', resolve));
    const executorAddress = `127.0.0.1:${(remote.address() as { port: number }).port}`;
    registry.register({ id: 'test-remote', host: '127.0.0.1', port: (remote.address() as { port: number }).port,
      role: 'remote', capacity: { maxBranches: 10, memoryMB: 8192, cpuCores: 4 } });
    await grant(['project-a']);
    try {
      for (const cookie of [member, owner]) {
        const res = await fetch(base + '/api/branches/branch-project-a/deploy', {
          method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetExecutorId: 'test-remote' }),
        });
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).toContain('safe progress');
        if (cookie === member) {
          expect(text).not.toContain(executorAddress);
          expect(text).toContain('部署调度进度');
          expect(text).not.toContain('fake-remote-map-secret');
          expect(text).not.toContain('fake-remote-chunk-secret');
          expect(text).toContain('原始输出仅系统管理员可查看');
        } else {
          expect(text).toContain(executorAddress);
          expect(text).toContain('fake-remote-map-secret');
          expect(text).toContain('fake-remote-chunk-secret');
        }
      }
      expect(JSON.stringify((await call('GET', '/api/branches/branch-project-a/logs', member)).body)).not.toContain(executorAddress);
      expect(JSON.stringify((await call('GET', '/api/branches/branch-project-a/logs', owner)).body)).toContain(executorAddress);
      expect(JSON.stringify(state.getState().logs['branch-project-a'])).toContain(executorAddress);
      const runs = (await call('GET', '/api/deployment-runs?project=project-a&branch=branch-project-a', member)).body.runs;
      expect(runs.length).toBeGreaterThan(0);
      for (const run of runs) {
        expect(JSON.stringify((await call('GET', `/api/deployment-runs/${run.id}`, member)).body)).not.toContain(executorAddress);
        expect(JSON.stringify((await call('GET', `/api/deployment-runs/${run.id}`, owner)).body)).toContain(executorAddress);
        const memberStream = await fetch(base + `/api/deployment-runs/${run.id}/stream`, { headers: { Cookie: member } });
        expect(memberStream.status).toBe(200);
        expect(await memberStream.text()).not.toContain(executorAddress);
        const ownerStream = await fetch(base + `/api/deployment-runs/${run.id}/stream`, { headers: { Cookie: owner } });
        expect(ownerStream.status).toBe(200);
        expect(await ownerStream.text()).toContain(executorAddress);
      }
    } finally {
      remote.closeAllConnections();
      await new Promise<void>(resolve => remote.close(() => resolve()));
    }
  });

  it('does not offer or accept unsupported shared-service grants or expose old grants', async () => {
    state.addProject({ id: 'shared', slug: 'shared', name: 'shared', kind: 'shared-service',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await grant(['project-a']);
    const available = await call('GET', `/api/auth/users/${memberId}/projects`);
    expect(available.body.projects.map((p: any) => p.id)).toEqual(['project-a', 'project-b']);
    expect((await grant(['project-b', 'shared'])).status).toBe(400);
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    state.addProjectGrant({ id: 'old-shared', principalId: humanPrincipalId(memberId), projectId: 'shared',
      origin: 'approved', grantedAt: new Date().toISOString(), grantedBy: 'owner' });
    expect((await call('GET', '/api/projects/shared', member)).status).toBe(403);
    expect((await call('GET', '/api/projects')).body.projects.some((p: any) => p.id === 'shared')).toBe(true);
  });

  it('validates the full set before mutation, deduplicates, persists and audits revocation', async () => {
    await grant(['project-a', 'project-a']);
    const before = state.getProjectGrants().length;
    expect((await grant(['project-b', 'missing'])).status).toBe(400);
    expect((await grant(['project-a'])).status).toBe(200);
    expect(state.getProjectGrants()).toHaveLength(before);
    fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'restored.json'));
    const restored = new StateService(path.join(dir, 'restored.json'));
    restored.load();
    expect(restored.getProjectGrants().some(g => g.principalId === humanPrincipalId(memberId) && !g.revokedAt)).toBe(true);
    expect((await grant([])).status).toBe(200);
    expect((await call('GET', '/api/branches/branch-project-a', member)).status).toBe(403);
    expect((await call('GET', '/api/projects', member)).body.projects).toEqual([]);
    const actions = await store.listActivity({ limit: 50 });
    expect(actions.filter(a => a.targetId === memberId).map(a => a.action)).toEqual(expect.arrayContaining(['grant-project', 'revoke-project']));
    expect(state.getProjectGrants().find(g => g.principalId === humanPrincipalId(memberId))?.revokedBy).toBe('owner');
  });

  it('restores failed additions, revocations and new principals before later snapshots can persist them', async () => {
    const principalId = humanPrincipalId(memberId);
    const actionsBefore = await store.listActivity({ limit: 100 });
    const flush = vi.spyOn(state, 'flush').mockRejectedValueOnce(new Error('fake grant persistence failure'));
    expect((await grant(['project-a'])).status).toBe(500);
    expect(state.getPrincipal(principalId)).toBeUndefined();
    expect(state.getProjectGrants().filter(g => g.principalId === principalId)).toEqual([]);
    expect((await call('GET', '/api/projects', member)).body.projects).toEqual([]);
    expect((await store.listActivity({ limit: 100 })).length).toBe(actionsBefore.length);
    await state.flush();
    fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'failed-addition-restored.json'));
    const reload = new StateService(path.join(dir, 'failed-addition-restored.json'));
    reload.load();
    expect(reload.getProjectGrants().filter(g => g.principalId === principalId)).toEqual([]);
    expect((await grant(['project-a'])).status).toBe(200);
    const before = JSON.stringify(state.getProjectGrants().filter(g => g.principalId === principalId));
    flush.mockRejectedValueOnce(new Error('fake revocation persistence failure'));
    expect((await grant([])).status).toBe(500);
    expect(JSON.stringify(state.getProjectGrants().filter(g => g.principalId === principalId))).toBe(before);
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect((await store.listActivity({ limit: 100 })).filter(a => a.action === 'revoke-project')).toEqual([]);
    await state.flush();
    fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'failed-revocation-restored.json'));
    const restored = new StateService(path.join(dir, 'failed-revocation-restored.json'));
    restored.load();
    expect(JSON.stringify(restored.getProjectGrants().filter(g => g.principalId === principalId))).toBe(before);
    flush.mockRejectedValueOnce(new Error('fake sustained failure')).mockRejectedValueOnce(new Error('fake compensation failure'));
    const uncertain = await grant(['project-b']);
    expect(uncertain.status).toBe(500);
    expect(uncertain.body.error).toContain('持久化状态无法确认');
    expect(JSON.stringify(state.getProjectGrants().filter(g => g.principalId === principalId))).toBe(before);
    expect(humanProjectGrantUpdateStatus(state, principalId)?.reconciling).toBe(true);
    await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(state, principalId)).toBeUndefined(), { timeout: 500 });
    expect((await grant(['project-b'])).status).toBe(200);
  });

  it('blocks pending grants and conflicting replacements while failure compensation preserves independent writes', async () => {
    let rejectFlush!: (error: Error) => void;
    let started!: () => void;
    const pending = new Promise<void>((_, reject) => { rejectFlush = reject; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(state, 'flush').mockImplementationOnce(() => { started(); return pending; });
    const saving = grant(['project-a']);
    await entered;
    expect((await call('GET', '/api/branches/branch-project-a', member)).status).toBe(409);
    expect((await call('GET', `/api/auth/users/${memberId}/projects`)).status).toBe(409);
    expect((await grant(['project-b'])).status).toBe(409);
    // Independent identity operations must not be overwritten by rollback.
    state.addProjectGrant({ id: 'independent', principalId: humanPrincipalId(memberId), projectId: 'project-b',
      origin: 'approved', grantedAt: new Date().toISOString(), grantedBy: 'other-owner' });
    rejectFlush(new Error('fake pending persistence failure'));
    expect((await saving).status).toBe(500);
    expect(state.getProjectGrants().filter(g => g.principalId === humanPrincipalId(memberId)).map(g => g.id)).toEqual(['independent']);
    expect(state.getPrincipal(humanPrincipalId(memberId))).toBeDefined();
    expect((await call('GET', '/api/projects', member)).body.projects.map((p: any) => p.id)).toEqual(['project-b']);
  });

  it('rejects competing identity grant mutations until replacement compensation finishes', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const original = state.getProjectGrants().find(g => g.principalId === principalId)!;
    let rejectFlush!: (error: Error) => void;
    let started!: () => void;
    const pending = new Promise<void>((_, reject) => { rejectFlush = reject; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(state, 'flush').mockImplementationOnce(() => { started(); return pending; });
    const saving = grant([]);
    await entered;
    const revocation = await call('POST', `/api/identity/grants/${original.id}/revoke`, owner, {});
    const addition = await call('POST', '/api/identity/grants', owner, { principalId, projectId: 'project-b' });
    rejectFlush(new Error('fake replacement persistence failure'));
    expect((await saving).status).toBe(500);
    expect(revocation.status).toBe(409);
    expect(addition.status).toBe(409);
    expect(original.revokedAt).toBeUndefined();
    expect((await call('POST', `/api/identity/grants/${original.id}/revoke`, owner, {})).status).toBe(200);
    expect((await call('GET', '/api/projects', member)).body.projects).toEqual([]);
  });

  it.each(['success', 'failure'] as const)('gates bound credentials during a slow grant replacement ending in %s', async (outcome) => {
    await grant(['project-a']);
    state.setCustomEnv({ API_TOKEN: 'test-transient-project-secret' }, 'project-b');
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const issue = (key: string, projectId: string) => credentialCall('POST', '/api/identity/project-credentials', key, { projectId });
    const existing = await issue(userKey, 'project-a');
    expect(existing.status).toBe(201);
    const existingKey = existing.body.plaintext;
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', existingKey)).status).toBe(200);
    const other = await call('POST', '/api/identity/user-credentials', owner, { name: 'unrelated machine' });
    await call('POST', '/api/identity/grants', owner, { principalId: other.body.principal.id, projectId: 'project-b' });
    const unrelated = await issue(other.body.plaintext, 'project-b');
    expect(unrelated.status).toBe(201);
    let finish!: () => void;
    let reject!: (error: Error) => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve, fail) => { finish = resolve; reject = fail; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(state, 'flush').mockImplementationOnce(() => { entered(); return pending; });
    const saving = grant(['project-a', 'project-b']);
    await started;
    let result!: Awaited<ReturnType<typeof grant>>;
    try {
      const transient = await issue(userKey, 'project-b');
      const secretRead = transient.status === 201
        ? await credentialCall('GET', '/api/env?scope=project-b', transient.body.plaintext) : undefined;
      expect({ issue: transient.status, secretRead: !!secretRead && JSON.stringify(secretRead.body).includes('test-transient-project-secret') })
        .toEqual({ issue: 401, secretRead: false });
      expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(401);
      expect((await credentialCall('GET', '/api/build-profiles?project=project-a', existingKey)).status).toBe(401);
      // A different principal and the owner must still work during recovery.
      expect((await credentialCall('GET', '/api/projects', other.body.plaintext)).status).toBe(200);
      expect((await credentialCall('GET', '/api/build-profiles?project=project-b', unrelated.body.plaintext)).status).toBe(200);
      expect((await call('GET', '/api/config')).status).toBe(200);
    } finally {
      if (outcome === 'success') finish(); else reject(new Error('fake slow grant write failure'));
      result = await saving;
    }
    expect(result.status).toBe(outcome === 'success' ? 200 : 500);
    expect(humanProjectGrantUpdateStatus(state, principalId)).toBeUndefined();
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(200);
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', existingKey)).status).toBe(200);
    const settled = await issue(userKey, 'project-b');
    expect(settled.status).toBe(outcome === 'success' ? 201 : 403);
    if (outcome === 'success') {
      expect((await credentialCall('GET', '/api/build-profiles?project=project-b', settled.body.plaintext)).status).toBe(200);
    }
  });

  it('rechecks the grant gate before issuance even for a previously resolved credential context', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const context = resolveUserCredential(state, userKey);
    expect(context).not.toBeNull();
    const release = beginHumanProjectGrantUpdate(state, principalId)!;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { cdsPrincipal: typeof context }).cdsPrincipal = context; next(); });
    app.use('/api', createIdentityRouter({ stateService: state }));
    const captured = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => captured.once('listening', resolve));
    const issue = () => fetch(`http://127.0.0.1:${(captured.address() as { port: number }).port}/api/identity/project-credentials`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: 'project-a' }),
    });
    try {
      const pending = await issue();
      expect(pending.status).toBe(409);
      expect(await pending.json()).not.toHaveProperty('plaintext');
      release();
      expect((await issue()).status).toBe(201);
    } finally {
      release();
      captured.closeAllConnections();
      await new Promise<void>(resolve => captured.close(() => resolve()));
    }
  });

  it.each(['account', 'grant'] as const)('keeps %s recovery bound to the original principal without anonymous requests or new keys', async (reason) => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const key = (await credentialCall('POST', '/api/identity/project-credentials', userKey, { projectId: 'project-a' })).body.plaintext;
    const keyCount = state.getProject('project-a')!.agentKeys!.length;
    const requestCount = state.listAccessRequests().length;
    if (reason === 'account') await setMemberStatus('disabled');
    else await grant([]);
    for (const proof of [userKey, key]) {
      const status = await credentialCall('GET', '/api/projects/project-a/access-status', proof);
      expect(status).toMatchObject({ status: 200, body: { projectId: 'project-a', state: reason === 'account' ? 'account-disabled' : 'project-access-revoked' } });
      expect(Object.keys(status.body).sort()).toEqual(['message', 'projectId', 'state']);
      expect((await credentialCall('POST', '/api/projects/project-a/access-requests', proof, { agentName: 'recovery' })).status).toBe(403);
      expect((await credentialCall('POST', '/api/identity/project-credentials', proof, { projectId: 'project-a' })).status).not.toBe(201);
    }
    expect(state.listAccessRequests()).toHaveLength(requestCount);
    expect(state.getProject('project-a')!.agentKeys).toHaveLength(keyCount);
    expect((await credentialCall('GET', '/api/projects/project-b/access-status', key)).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects/project-a/access-status', 'cdsu_unknown')).status).toBe(401);
    const ownershipPath = '/api/projects/project-a/access-status?include=project-principal';
    expect((await credentialCall('GET', ownershipPath, key)).body.principalId).toBe(principalId);
    expect((await credentialCall('GET', ownershipPath, userKey)).body).not.toHaveProperty('principalId');
    expect((await credentialCall('GET', ownershipPath, 'cdsp_unknown')).body).not.toHaveProperty('principalId');
    if (reason === 'account') await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    else await grant(['project-a']);
    expect((await credentialCall('GET', '/api/projects/project-a/access-status', key)).body.state).toBe('ready');
    expect((await credentialCall('GET', '/api/projects/project-a', key)).status).toBe(200);
    expect((await credentialCall('POST', '/api/identity/project-credentials', userKey, { projectId: 'project-a' })).status).toBe(201);
  });

  it('withholds pending approval and approved plaintext while the bound account is disabled, then resumes the same ticket', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const init = await credentialCall('POST', '/api/projects/project-a/access-requests', userKey, { agentName: 'recovery' });
    expect(init.status).toBe(201);
    const id = init.body.requestId;
    const poll = async () => {
      const res = await fetch(`${base}/api/projects/project-a/access-requests/${id}`, { headers: { 'X-Poll-Token': init.body.pollToken } });
      return res.json();
    };
    await setMemberStatus('disabled');
    expect((await call('POST', `/api/access-requests/${id}/approve`, owner, {})).status).toBe(409);
    expect(await poll()).toMatchObject({ status: 'blocked', recoveryState: 'account-disabled' });
    await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    expect((await call('POST', `/api/access-requests/${id}/approve`, owner, {})).status).toBe(200);
    expect((await setMemberStatus('disabled')).status).toBe(201);
    expect(await poll()).not.toHaveProperty('authorizationKey');
    expect(state.getAccessRequest(id)!.deliveredAt).toBeUndefined();
    await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    expect(await poll()).toMatchObject({ status: 'approved', authorizationKey: expect.stringMatching(/^cdsp_/) });
    expect(await poll()).not.toHaveProperty('authorizationKey');
  });

  it('reports durable access updates without releasing the gate and never treats revoked identity as anonymous', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const issued = await call('POST', '/api/identity/user-credentials', owner, { principalId });
    const key = issued.body.plaintext;
    const release = beginHumanProjectGrantUpdate(state, principalId)!;
    try {
      expect((await credentialCall('GET', '/api/projects/project-a/access-status', key)).body.state).toBe('access-update-pending');
      expect((await credentialCall('POST', '/api/projects/project-a/access-requests', key, {})).status).toBe(409);
      expect(state.listAccessRequests()).toHaveLength(0);
    } finally { release(); }
    const credential = state.findUserCredentialByPlaintext(key)!;
    expect((await call('POST', `/api/identity/user-credentials/${credential.id}/revoke`, owner, {})).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects/project-a/access-status', key)).body.state).toBe('credential-unusable');
    expect((await credentialCall('POST', '/api/projects/project-a/access-requests', key, {})).status).toBe(401);
    expect(state.listAccessRequests()).toHaveLength(0);
  });

  it('disables linked user and project credentials with the account, preserving unrelated machines and restoring on enable', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    const projectKey = (await credentialCall('POST', '/api/identity/project-credentials', userKey, { projectId: 'project-a' })).body.plaintext;
    const other = await call('POST', '/api/identity/user-credentials', owner, { name: 'independent machine' });
    const bypass = await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'disabled' });
    expect(bypass).toMatchObject({ status: 409, body: { code: 'account_action_required' } });
    expect((await call('GET', '/api/projects', member)).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(200);
    expect((await setMemberStatus('disabled')).status).toBe(200);
    expect((await call('GET', '/api/projects', member)).status).toBe(401);
    expect((await call('POST', '/api/auth/login', '', { username: 'guest', password: 'test-guest-password' })).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(401);
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', projectKey)).status).toBe(401);
    expect((await credentialCall('POST', '/api/identity/project-credentials', userKey, { projectId: 'project-a' })).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects', other.body.plaintext)).status).toBe(200);
    expect((await call('POST', `/api/identity/principals/${encodeURIComponent(principalId)}/status`, owner, { status: 'active' })).status).toBe(409);
    await state.flush();
    fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'disabled-account.json'));
    const restored = new StateService(path.join(dir, 'disabled-account.json'));
    restored.load();
    expect(resolveUserCredential(restored, userKey)).toBeNull();
    expect((await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' })).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(200);
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', projectKey)).status).toBe(200);
    expect((await call('GET', '/api/projects', member)).status).toBe(401);
    const resumed = await call('POST', '/api/auth/login', '', { username: 'guest', password: 'test-guest-password' });
    expect(resumed.status).toBe(200);
    expect((await call('GET', '/api/projects', resumed.cookie)).body.projects.map((project: { id: string }) => project.id)).toEqual(['project-a']);
  });

  it('wires linked account disable through the production GitHub-mode local-login router too', async () => {
    const created = await call('POST', '/api/auth/users', owner,
      { username: 'oauth-mode-owner', password: 'test-oauth-owner-password', isSystemOwner: true });
    expect(created.status).toBe(201);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.stubEnv('CDS_AUTH_MODE', 'github');
    vi.stubEnv('CDS_GITHUB_CLIENT_ID', 'fake-client-id');
    vi.stubEnv('CDS_GITHUB_CLIENT_SECRET', 'fake-client-secret');
    vi.stubEnv('CDS_ALLOWED_ORGS', '');
    const config: CdsConfig = { repoRoot: dir, worktreeBase: path.join(dir, 'worktrees'), masterPort: 9900,
      workerPort: 5500, dockerNetwork: 'cds', portStart: 10001, sharedEnv: {},
      jwt: { secret: 'test', issuer: 'test' }, rootDomains: ['example.test'] };
    const app = createServer({ stateService: state, worktreeService: new WorktreeService(shell, dir),
      shell, config, authStore: store, registry, bridgeService: {} as any, containerService: container as any,
      proxyService: { getProxyLog: () => [], setOnProxyLog: () => {}, handleSwitchFromExpress: () => {} } as any });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const login = await call('POST', '/api/auth/login', '', { username: 'oauth-mode-owner', password: 'test-oauth-owner-password' });
    expect(login.status).toBe(200);
    owner = login.cookie;
    expect((await grant(['project-a'])).status).toBe(200);
    const key = (await call('POST', '/api/identity/user-credentials', owner, { principalId: humanPrincipalId(memberId) })).body.plaintext;
    const derived = (await credentialCall('POST', '/api/identity/project-credentials', key, { projectId: 'project-a' })).body.plaintext;
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', derived)).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects/project-a/access-status', derived)).body.state).toBe('ready');
    expect((await setMemberStatus('disabled')).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects', key)).status).toBe(401);
    expect((await credentialCall('GET', '/api/build-profiles?project=project-a', derived)).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects/project-a/access-status', derived)).body.state).toBe('account-disabled');
    expect((await credentialCall('POST', '/api/projects/project-a/access-requests', derived, {})).status).toBe(403);
  });

  it('creates a disabled principal when granting an already-disabled account for the first time', async () => {
    expect((await setMemberStatus('disabled')).status).toBe(200);
    expect((await grant(['project-a'])).status).toBe(200);
    expect(state.getPrincipal(humanPrincipalId(memberId))?.status).toBe('disabled');
    expect((await call('POST', '/api/identity/user-credentials', owner, { principalId: humanPrincipalId(memberId) })).status).toBe(403);
  });

  it('rechecks account status under the grant gate after a stale user lookup', async () => {
    const lookup = store.findUserById.bind(store);
    let finish!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(store, 'findUserById').mockImplementationOnce(async id => {
      const snapshot = { ...(await lookup(id))! };
      entered(); await pending; return snapshot;
    });
    const saving = grant(['project-a']);
    await started;
    expect((await setMemberStatus('disabled')).status).toBe(200);
    finish();
    expect((await saving).status).toBe(200);
    expect(state.getPrincipal(humanPrincipalId(memberId))?.status).toBe('disabled');
  });

  it('serializes linked principal recovery with account disable while the account lookup awaits', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const disableRequest = await requestMemberDisable();
    const lookup = store.findUserById.bind(store);
    let finish!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(store, 'findUserById').mockImplementationOnce(async id => {
      const snapshot = { ...(await lookup(id))! };
      entered(); await pending; return snapshot;
    });
    const restoring = call('POST', `/api/identity/principals/${encodeURIComponent(principalId)}/status`, owner, { status: 'active' });
    await started;
    let result!: Awaited<ReturnType<typeof call>>;
    try { result = await confirmMemberDisable(disableRequest); }
    finally { finish(); }
    expect((await restoring).status).toBe(200);
    expect(result).toMatchObject({ status: 409, body: { code: 'account_access_update_pending' } });
    expect((await setMemberStatus('disabled')).status).toBe(200);
    expect(state.getPrincipal(principalId)?.status).toBe('disabled');
  });

  it('retains the credential gate until a timed-out status write and disabled compensation finish', async () => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const key = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    await setMemberStatus('disabled');
    const previousFlushTimeout = process.env.CDS_GRANT_FLUSH_TIMEOUT_MS;
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '20');
    let finish!: () => void;
    vi.spyOn(state, 'flush').mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const result = await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    expect(result.status).toBe(500);
    expect(humanProjectGrantUpdateStatus(state, principalId)?.reconciling).toBe(true);
    expect((await credentialCall('GET', '/api/projects', key)).status).toBe(401);
    expect((await grant(['project-b'])).status).toBe(409);
    // 20ms 只用于上面的受控超时，补偿和正常恢复沿用原有等待预算。
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', previousFlushTimeout);
    finish();
    await vi.waitFor(() => expect(humanProjectGrantUpdateStatus(state, principalId)).toBeUndefined(), { timeout: 2000 });
    expect(state.getPrincipal(principalId)?.status).toBe('disabled');
    expect((await credentialCall('GET', '/api/projects', key)).status).toBe(401);
    vi.stubEnv('CDS_GRANT_FLUSH_TIMEOUT_MS', '30000');
    expect((await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' })).status).toBe(200);
  });

  it.each(['disabled', 'active'] as const)('gates linked credentials and concurrent grant/status writes while %s saves', async status => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    if (status === 'active') await setMemberStatus('disabled');
    let finish!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const disableRequest = status === 'disabled' ? await requestMemberDisable() : undefined;
    vi.spyOn(state, 'flush').mockImplementationOnce(() => { entered(); return pending; });
    const saving = disableRequest ? confirmMemberDisable(disableRequest) : setMemberStatus('active');
    await started;
    try {
      expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(401);
      expect((await grant(['project-b'])).status).toBe(409);
      if (disableRequest) {
        expect(await confirmMemberDisable(disableRequest)).toMatchObject({ status: 409, body: { code: 'account_action_in_progress' } });
      }
      expect(await setMemberStatus('active')).toMatchObject({ status: 409, body: { code: 'account_access_update_pending' } });
      expect((await call('POST', `/api/identity/principals/${encodeURIComponent(principalId)}/status`, owner, { status: 'active' })).status).toBe(409);
    } finally { finish(); }
    expect((await saving).status).toBe(200);
    expect(humanProjectGrantUpdateStatus(state, principalId)).toBeUndefined();
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(status === 'active' ? 200 : 401);
  });

  it.each(['disabled', 'active'] as const)('fails closed for linked credentials when %s persistence fails', async status => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const userKey = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    if (status === 'active') await setMemberStatus('disabled');
    vi.spyOn(state, 'flush').mockRejectedValueOnce(new Error('fake linked status write failure'));
    const result = await setMemberStatus(status);
    expect(result.status).toBe(500);
    expect(result.body.error).toContain('关联机器凭据已暂停');
    expect((await credentialCall('GET', '/api/projects', userKey)).status).toBe(401);
    expect(state.getPrincipal(principalId)?.status).toBe('disabled');
    expect((await setMemberStatus(status)).status).toBe(200);
  });

  it.each(['disabled', 'active'] as const)('keeps linked credentials disabled when the auth store fails a %s change', async status => {
    await grant(['project-a']);
    const principalId = humanPrincipalId(memberId);
    const key = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
    if (status === 'active') await setMemberStatus('disabled');
    if (status === 'disabled') vi.spyOn(store, 'applyAccountSecurityChange').mockRejectedValueOnce(new Error('fake account store failure'));
    else vi.spyOn(store, 'setUserStatus').mockRejectedValueOnce(new Error('fake account store failure'));
    expect((await setMemberStatus(status)).status).toBe(500);
    expect((await credentialCall('GET', '/api/projects', key)).status).toBe(401);
    expect(state.getPrincipal(principalId)?.status).toBe('disabled');
    expect((await setMemberStatus(status)).status).toBe(200);
  });

  it.each(['compensation', 'journal cleanup'] as const)(
    'holds the gate when status save and its immediate compensation both throw until %s confirms', async phase => {
      await grant(['project-a']);
      const principalId = humanPrincipalId(memberId);
      const key = (await call('POST', '/api/identity/user-credentials', owner, { principalId })).body.plaintext;
      await setMemberStatus('disabled');

      // Recovery and journal cleanup each need their own durable acknowledgement.
      // Hold either acknowledgement explicitly instead of assuming real I/O finishes
      // inside forty 10ms polls on every runner.
      const flush = state.flush.bind(state);
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      let completed!: () => void;
      const recovered = new Promise<void>(resolve => { completed = resolve; });
      const begin = humanProjectAccess.beginHumanProjectGrantUpdate;
      vi.spyOn(humanProjectAccess, 'beginHumanProjectGrantUpdate').mockImplementation((...args) => {
        const release = begin(...args);
        if (!release) return undefined;
        return async () => {
          const confirmed = await release();
          if (confirmed) completed();
          return confirmed;
        };
      });
      let flushCount = 0;
      const blockedFlush = phase === 'compensation' ? 1 : 2;
      vi.spyOn(state, 'flush').mockImplementation(async () => {
        if (++flushCount === blockedFlush) {
          entered();
          await pending;
        }
        await flush();
      });
      const fail = () => { throw new Error('fake synchronous status save failure'); };
      vi.spyOn(state, 'save').mockImplementationOnce(fail).mockImplementationOnce(fail).mockImplementationOnce(fail);
      try {
        expect((await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' })).status).toBe(500);
        expect(humanProjectGrantUpdateStatus(state, principalId)?.reconciling).toBe(true);
        await started;
        expect(humanProjectGrantUpdateStatus(state, principalId)?.reconciling).toBe(true);
        expect((await credentialCall('GET', '/api/projects', key)).status).toBe(401);
        expect((await grant(['project-b'])).status).toBe(409);
        expect((await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' })).status).toBe(409);
      } finally {
        finish();
        await recovered;
      }
      expect(humanProjectGrantUpdateStatus(state, principalId)).toBeUndefined();
      expect(state.getPrincipal(principalId)?.status).toBe('disabled');
      await state.flush();
      fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'failed-status-compensated.json'));
      const restored = new StateService(path.join(dir, 'failed-status-compensated.json'));
      restored.load();
      expect(resolveUserCredential(restored, key)).toBeNull();
      expect(restored.getHumanAccessRecoveries()[principalId]).toBeUndefined();
    });

  it('rejects member self-grants and preserves owner/disabled-user invariants', async () => {
    expect((await call('PUT', `/api/auth/users/${memberId}/projects`, member, { projectIds: ['project-a'] })).status).toBe(403);
    expect((await call('GET', '/api/auth/users/not-a-user/projects')).status).toBe(404);
    const elevated = await call('POST', '/api/auth/users', owner, { username: 'other-owner', password: 'owner-password', isSystemOwner: true });
    expect(elevated.body.user).toMatchObject({ role: 'admin', isSystemOwner: true });
    expect(await store.findUserById(elevated.body.user.id)).toMatchObject({ isSystemOwner: false, isAdministrator: true });
    const initial = await store.createLocalUser({ username: 'bootstrap', passwordHash: 'unused', passwordSalt: 'unused', isSystemOwner: true });
    expect((await call('PUT', `/api/auth/users/${initial.id}/projects`, owner, { projectIds: [] })).status).toBe(400);
    await grant(['project-a']);
    await setMemberStatus('disabled');
    expect((await call('GET', '/api/projects', member)).status).toBe(401);
  });

  it('authenticates a passively issued design key without broadening access or bypassing revocation', async () => {
    const principalId = 'passive-design-fixture';
    const now = new Date().toISOString();
    const identity = 'cdsu_synthetic_passive_design_fixture';
    state.addPrincipal({ id: principalId, name: 'Passive design fixture', kind: 'machine', status: 'active', createdAt: now });
    state.addUserCredential({ id: 'passive-design-identity', principalId, hash: createHash('sha256').update(identity).digest('hex'),
      createdAt: now, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const approval = '/api/projects/project-a/access-requests';
    const start = await credentialCall('POST', approval, identity, { designAccess: 'publish' });
    expect(start.status).toBe(201);
    expect((await call('POST', `/api/access-requests/${start.body.requestId}/approve`, owner, {})).status).toBe(200);
    const delivery = await fetch(`${base}${approval}/${start.body.requestId}`, { headers: { 'X-Poll-Token': start.body.pollToken } });
    expect(delivery.status).toBe(200);
    const issued = await delivery.json();
    const key: string = issued.authorizationKey;
    expect(typeof key === 'string' && key.startsWith('cdsp_')).toBe(true);
    expect(state.getProjectGrants().some(grant => grant.principalId === principalId)).toBe(false);

    const checkPath = '/api/credentials/self-check';
    const identityCheck = await credentialCall('GET', checkPath, key);
    expect(identityCheck.status).toBe(200);
    expect(identityCheck.body.status).toBe('active');
    const setup = '/api/agent/setup.json?target=existing&project=project-a&mission=design-publish';
    const manifest = await credentialCall('GET', setup, key);
    expect(manifest.status).toBe(200);
    expect(manifest.body.designAccess).toBe('publish');
    const intake = '/api/projects/project-a/design/intake';
    const access = await credentialCall('GET', intake, key);
    expect(access.status).toBe(200);
    expect(access.body.permissions.write).toBe(true);

    const deniedReads = ['/api/projects/project-a', '/api/projects/project-a/planning/capabilities', '/api/projects/project-b/design/intake'];
    for (const denied of deniedReads) expect((await credentialCall('GET', denied, key)).status).toBe(403);
    const otherProjectApproval = '/api/projects/project-b/access-requests';
    expect((await credentialCall('POST', otherProjectApproval, key, { designAccess: 'publish' })).status).toBe(403);

    state.addProjectGrant({ id: 'passive-design-revoke-fixture', projectId: 'project-a', principalId, origin: 'approved', grantedAt: now });
    expect(state.revokeProjectGrant('passive-design-revoke-fixture')).toBe(true);
    expect((await credentialCall('GET', intake, key)).status).not.toBe(200);
    expect((await credentialCall('GET', checkPath, key)).body.status).toBe('grant-revoked');
    expect((await credentialCall('POST', approval, identity, { designAccess: 'publish' })).status).toBe(403);
  });

  it('项目成员只能在获授权项目运行稿件交接检查', async () => {
    expect((await grant(['project-a'])).status).toBe(200);
    const check = { type: 'handoff.check', requestId: 'member-design-check', designId: 'DSN-fixture', version: 1 };
    const own = '/api/projects/project-a/design/handoff/check';
    expect(await call('POST', own, member, check)).toMatchObject({
      status: 404, body: { error: 'design_not_found', message: '该稿件不存在' },
    });
    expect((await call('POST', own, member, { ...check, type: 'acceptance.sign' })).status).toBe(400);
    expect(await call('POST', '/api/projects/project-b/design/handoff/check', member, check)).toMatchObject({
      status: 404, body: { error: 'design_not_found', message: '没有可访问的设计项目' },
    });
  });

  function publicationFixture() {
    const projectId = 'project-a';
    const approval = `/api/projects/${projectId}/access-requests`;
    const designs = `/api/projects/${projectId}/design`;
    const sourcePath = 'design/fixture';
    const repo = path.join(dir, 'design-recovery-repo');
    const source = path.join(repo, sourcePath);
    fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=CDS Test',
      '-c', 'user.email=cds-test@example.test', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    state.updateProject(projectId, { repoPath: repo });
    const designHistory: Array<{ version: number; commit: string }> = [];

    async function designRevision(revision: number) {
      const title = `Fixture design V${revision}`;
      const write = (relative: string, data: string) => {
        const file = path.join(source, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
      };
      const writeJson = (relative: string, data: unknown) => write(relative, JSON.stringify(data));
      writeJson('design.json', withAcceptanceStandard({ project: projectId, title, prototypeVersion: revision, date: '2026-01-01', notes: '',
        rationale: '思路.md', prototype: 'dist/index.html', checks: 'checks/result.json', docs: [],
        screens: [{ id: 'main', name: 'Main', route: '#/main', viewport: 'desktop', themes: ['light'],
          entryReadySelector: 'h1', impl: '/fixture/' }],
        acceptance: [{ id: 'A-01', rule: 'Main loads', how: 'human', slots: ['desktop-light'], screenId: 'main', expected: 'The fixture title is visible.' }],
      }));
      write('思路.md', `# Goal（V${revision}）\nKeep the original design journey.`);
      write('交付说明.md', `# Delivery（V${revision}）\nThe same screen and rule identify the draft across credential renewals.`);
      write('dist/index.html', `<!doctype html><html><body><h1>${title}</h1></body></html>`);
      writeJson('checks/states.json', passedStates({ screens: [{ id: 'main' }] }, `<!doctype html><html><body><h1>${title}</h1></body></html>`));
      writeJson('checks/result.json', { total: 0, passed: 0, items: [] });
      writeJson('versions.json', { versions: designHistory });
      const history = designHistory.map(previous => {
        const prefix = `changes/v${previous.version}-v${revision}/`;
        const files = [prefix + 'summary.json', prefix + 'changes.md'];
        const none = { added: [], removed: [], changed: [] };
        const counts = { added: 0, removed: 0, changed: 0 };
        writeJson(files[0], { from: previous, to: { version: revision }, direction: 'upgrade',
          screens: none, acceptance: none, source: { files: 0, bytes: 0 } });
        write(files[1], `# V${previous.version} → V${revision}\nThe screen and rule are unchanged.`);
        return { ...previous, screens: counts, acceptance: counts, files, sourceFiles: 0 };
      });
      writeJson('changes/index.json', { to: revision, from: history });
      git('add', sourcePath);
      git('commit', '-qm', title);
      const sourceCommit = git('rev-parse', 'HEAD');
      designHistory.push({ version: revision, commit: sourceCommit });
      const archive = await readDesignSourceZip(repo, sourceCommit, sourcePath);
      if (!archive) throw new Error('The local design fixture was not archived');
      return { sourceCommit, archive };
    }

    function begin(key = '', agentName = 'Fixture designer') {
      return credentialCall('POST', approval, key, { designAccess: 'publish', agentName });
    }

    async function issue(key = '', agentName?: string) {
      const request = await begin(key, agentName);
      expect(request.status).toBe(201);
      const approve = await call('POST', `/api/access-requests/${request.body.requestId}/approve`, owner, {});
      expect(approve.status).toBe(200);
      const reply = await fetch(`${base}${approval}/${request.body.requestId}`, { headers: { 'X-Poll-Token': request.body.pollToken } });
      expect(reply.status).toBe(200);
      const { authorizationKey } = await reply.json() as { authorizationKey: string };
      const credential = state.findAgentKeyForAuth(authorizationKey);
      expect(credential).toMatchObject({ projectId, designAccess: 'publish' });
      return { key: authorizationKey, keyId: credential!.keyId };
    }

    function expire(keyId: string) {
      const entry = state.getAgentKeys(projectId).find(key => key.id === keyId);
      expect(Boolean(entry?.expiresAt)).toBe(true);
      entry!.expiresAt = new Date(Date.now() - 1000).toISOString();
    }

    function publish(key: string, input: Awaited<ReturnType<typeof designRevision>>, requestId: string, intent: Record<string, string>) {
      const params = new URLSearchParams({ requestId, sourceCommit: input.sourceCommit, sourcePath, ...intent });
      return fetch(`${base}${designs}/packages?${params}`, { method: 'POST', body: new Uint8Array(input.archive),
        headers: { 'x-ai-access-key': key, 'Content-Type': 'application/zip' } });
    }

    return { projectId, approval, designs, designRevision, issue, expire, publish, begin };
  }

  it('limits the real feedback CLI to creating and replying on one published version', async () => {
    const { designRevision, issue, publish, designs } = publicationFixture();
    const initial = await issue();
    const first = await publish(initial.key, await designRevision(1), 'feedback-first', { intent: 'create', designKey: 'fixture/main' });
    const { result: { designId } } = await first.json();
    const run = taskCli('design');
    const flags = ['--project', 'project-a', '--approval-wait', '0', '--version', '1', '--body', '请核对间距'];
    const command = ['feedback-create', designId, '--category', 'gap', '--title', '手机端间距', ...flags];
    const start = await run(...command);
    expect(start, start.error).toMatchObject({ reason: 'task_approval_pending' });
    const taskId = start.requestId;
    const target = { kind: 'design-feedback', designId, version: 1 };
    expect(state.getAccessRequest(taskId)?.task?.target).toEqual(target);
    const approve = '/api/access-requests/' + taskId + '/approve';
    expect((await call('POST', approve, owner, { taskId, taskKind: target.kind })).status).toBe(200);
    const created = await run(...command);
    expect(created, created.error).toMatchObject({ ok: true, data: { taskId, result: { version: 1, designId } } });
    expect((await run(...command)).data.reused).toBe(true);
    const feedbackId = created.data.result.id;
    const reply = await run('feedback-reply', designId, '--feedback-id', feedbackId, ...flags);
    expect(reply, reply.error).toMatchObject({ ok: true, data: { taskId, result: { version: 1, id: feedbackId } } });
    expect(state.listAccessRequests().filter(r => r.task)).toHaveLength(1);

    const { agent, requests } = draftClient('task');
    const extra = await agent('POST', requests, { target, purpose: '核对本版稿件' });
    const id = extra.body.requestId;
    await call('POST', '/api/access-requests/' + id + '/approve', owner, { taskId: id, taskKind: target.kind });
    const input = { requestId: 'not-authorized', type: 'feedback.reply', designId, feedbackId, body: '核对' };
    for (const change of [{ type: 'feedback.resolve', decision: 'close' }, { revision: 2 }, { supplement: true },
      { type: 'feedback.create', version: 2 }, { type: 'feedback.create', version: 1, handlerId: 'another' }, { designId: 'DSN-other' }]) {
      expect((await agent('POST', designs + '/feedback', { ...input, ...change }, id)).status).toBe(403);
    }
    expect((await agent('POST', designs + '/commands', input, id)).status).toBe(403);
    expect((await agent('POST', designs + '/feedback/attachments', input, id)).status).toBe(403);
    expect(state.getAgentKeys('project-a')).toHaveLength(1);
  }, 60000);

  it('keeps renewal audit identity and lets another approved project publisher revise without taking that identity', async () => {
    const { projectId, approval, designs, designRevision, issue, expire, publish, begin } = publicationFixture();
    const initial = await issue();
    const first = await publish(initial.key, await designRevision(1), 'design-recovery-first', { intent: 'create', designKey: 'fixture/main' });
    expect(first.status).toBe(201);
    const { result: { designId } } = await first.json();
    expire(initial.keyId);
    expect((await credentialCall('GET', '/api/credentials/self-check', initial.key)).body.status).toBe('expired');
    expect((await credentialCall('GET', `${designs}/intake`, initial.key)).status).toBe(401);
    const outside = await credentialCall('POST', '/api/projects/project-b/access-requests', initial.key, { designAccess: 'publish' });
    expect([401, 403]).toContain(outside.status);
    expect(state.countPendingAccessRequests('project-b')).toBe(0);

    const second = await designRevision(2);
    const reviseFirst = { intent: 'revise', designId, expectedVersion: '1' };
    const recovered = await issue(initial.key, 'Renamed fixture designer');
    const recoveredIntake = await credentialCall('GET', `${designs}/intake`, recovered.key);
    expect.soft(recoveredIntake.body.designs[0]).toMatchObject({ designId, canRevise: true });
    const renewed = await publish(recovered.key, second, 'design-recovery-renewed', reviseFirst);
    expect(renewed.status).toBe(201);

    expire(recovered.keyId);
    const recoveredAgain = await issue(recovered.key);
    const third = await publish(recoveredAgain.key, await designRevision(3), 'design-recovery-third',
      { intent: 'revise', designId, expectedVersion: '2' });
    expect(third.status).toBe(201);
    const collaborator = await issue();
    const fourth = await publish(collaborator.key, await designRevision(4), 'design-collaboration-fourth',
      { intent: 'revise', designId, expectedVersion: '3' });
    expect(fourth.status).toBe(201);
    const published = await credentialCall('GET', designs, recoveredAgain.key);
    const versions = published.body.designs.find((design: { id: string }) => design.id === designId).versions;
    expect(versions.map((version: { publisher: { id: string } }) => version.publisher.id)).toEqual([
      ...Array(3).fill('project-key:' + initial.keyId), 'project-key:' + collaborator.keyId,
    ]);

    expire(recoveredAgain.keyId);
    const pending = await begin(recoveredAgain.key);
    expect(pending.status).toBe(201);
    expect((await call('DELETE', `/api/projects/${projectId}/agent-keys/${recoveredAgain.keyId}`, owner)).status).toBe(200);
    expect((await call('POST', `/api/access-requests/${pending.body.requestId}/approve`, owner, {})).status).toBe(409);
    expect((await begin(recoveredAgain.key)).status).toBe(403);
  });

  it('reports an approved design publishing key before and after its one-time collection', async () => {
    const projectId = 'project-a';
    const keys = `/api/projects/${projectId}/agent-keys`;
    const requests = `/api/projects/${projectId}/access-requests`;
    const started = await call('POST', requests, '', { designAccess: 'publish', agentName: 'Fixture designer' });
    expect(started.status).toBe(201);
    const { requestId, pollToken } = started.body;
    expect((await call('POST', `/api/access-requests/${requestId}/approve`, owner, {})).status).toBe(200);

    const approval = state.getAccessRequest(requestId)!;
    const keyId = approval.issuedKeyId;
    const stored = state.getAgentKeys(projectId).find(key => key.id === keyId)!;
    const sensitive = [approval.issuedKeyPlaintext!, approval.pollTokenHash, stored.hash, pollToken as string];
    expect(sensitive.every(value => typeof value === 'string' && value.length > 0)).toBe(true);
    const getKey = async () => {
      const listed = await call('GET', keys);
      expect(listed.status).toBe(200);
      const metadata = JSON.stringify(listed.body);
      expect(sensitive.some(value => metadata.includes(value))).toBe(false);
      const key = listed.body.keys.find((entry: { id: string }) => entry.id === keyId);
      expect(key?.designAccess).toBe('publish');
      return key;
    };

    expect((await getKey()).designApproval).toEqual({
      requestId, approvedAt: approval.decidedAt, deliveryStatus: 'awaiting-collection', usable: true,
    });
    expect(state.getAccessRequest(requestId)?.deliveredAt).toBeUndefined();
    await grant([projectId]);
    expect((await call('GET', keys, member)).status).toBe(403);
    const elsewhere = await call('GET', '/api/projects/project-b/agent-keys');
    expect(elsewhere.body.keys).toEqual([]);

    const collected = await fetch(`${base}${requests}/${requestId}`, { headers: { 'X-Poll-Token': pollToken } });
    expect(collected.status).toBe(200);
    const { authorizationKey } = await collected.json() as { authorizationKey: string };
    const selfCheck = await credentialCall('GET', '/api/credentials/self-check', authorizationKey);
    expect(selfCheck.body).toMatchObject({ kind: 'project', status: 'active', projectId, keyId });
    const deliveredAt = state.getAccessRequest(requestId)?.deliveredAt;
    expect(deliveredAt).toEqual(expect.any(String));
    expect(state.getAccessRequest(requestId)?.issuedKeyPlaintext).toBeUndefined();
    expect((await getKey()).designApproval).toEqual({
      requestId, approvedAt: approval.decidedAt, deliveryStatus: 'delivered', deliveredAt, usable: true,
    });

    stored.expiresAt = new Date(Date.now() - 1000).toISOString();
    expect(await getKey()).toMatchObject({ status: 'active', designApproval: {
      requestId, deliveryStatus: 'delivered', deliveredAt, usable: false,
    } });
  });

  it('omits design approval diagnostics for manual keys and unverified approval records', async () => {
    const projectId = 'project-a';
    const keys = `/api/projects/${projectId}/agent-keys`;
    const manual = await call('POST', keys, owner, { designAccess: 'publish', label: 'Manual fixture publisher' });
    expect(manual.status).toBe(201);
    const now = new Date().toISOString();
    const cases: [string, Partial<AccessRequest> | null][] = [
      ['other-project', { projectId: 'project-b' }],
      ['wrong-key', { issuedKeyId: 'different-key' }],
      ['wrong-scope', { designAccess: 'feedback' }],
      ['bootstrap', { kind: 'bootstrap' }],
      ['not-approved', { status: 'rejected' }],
      ['no-delivery-evidence', { deliveredAt: undefined }],
      ['missing-request', null],
      ['legacy-project-kind', { kind: undefined }],
    ];
    for (const [id, overrides] of cases) {
      const requestId = `approval-${id}`;
      state.addAgentKey(projectId, { id, label: 'Fixture publisher', scope: 'rw', createdAt: now, designAccess: 'publish',
        designAccessRequestId: requestId, hash: createHash('sha256').update(id).digest('hex') });
      if (overrides) state.addAccessRequest({
        id: requestId, kind: 'project', projectId, status: 'approved', designAccess: 'publish',
        issuedKeyId: id, createdAt: now, decidedAt: now, deliveredAt: now,
        pollTokenHash: createHash('sha256').update(requestId).digest('hex'),
        agentName: 'Fixture designer', purpose: 'Fixture provenance', ...overrides,
      });
    }
    const listed = await call('GET', keys);
    expect(listed.status).toBe(200);
    const find = (id: string) => listed.body.keys.find((entry: { id: string }) => entry.id === id);
    for (const id of [manual.body.keyId, ...cases.map(([id]) => id).filter(id => id !== 'legacy-project-kind')]) {
      expect(find(id)).toMatchObject({ id, designAccess: 'publish' });
      expect(find(id)).not.toHaveProperty('designApproval');
      expect(JSON.stringify(find(id))).not.toContain(`approval-${id}`);
    }
    expect(find('legacy-project-kind').designApproval).toEqual({
      requestId: 'approval-legacy-project-kind', approvedAt: now, deliveryStatus: 'delivered', deliveredAt: now, usable: true,
    });
  });

  it('authorizes a design agent only for the selected project and does not issue broader keys', async () => {
    const keys = '/api/projects/project-a/agent-keys';
    const design = '/api/projects/project-a/design';
    expect((await call('POST', keys, owner, { designAccess: 'write-all' })).status).toBe(400);
    await grant(['project-a']);
    expect((await call('POST', keys, member, { designAccess: 'publish' })).status).toBe(403);
    const reader = await call('POST', keys, owner, { label: 'Fixture design reader', designAccess: 'read' });
    const publisher = await call('POST', keys, owner, { label: 'Fixture design publisher', designAccess: 'publish' });
    expect([reader.status, publisher.status]).toEqual([201, 201]);
    expect((await credentialCall('GET', design, reader.body.plaintext)).body.permissions).toMatchObject({ write: false, review: false, sign: false });
    const key = publisher.body.plaintext;
    expect((await credentialCall('GET', design, key)).body.permissions).toMatchObject({ write: true, review: false, sign: false });
    expect((await credentialCall('POST', design + '/packages', reader.body.plaintext, {})).status).toBe(403);
    expect((await credentialCall('POST', design + '/commands', key, {})).status).toBe(403);
    expect((await credentialCall('POST', keys, key, { label: 'Must not mint another key' })).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects/project-a/planning/capabilities', key)).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects/project-b/design', key)).status).toBe(403);
    expect((await call('GET', keys, owner)).body.keys).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reader.body.keyId, designAccess: 'read' }),
      expect.objectContaining({ id: publisher.body.keyId, designAccess: 'publish' }),
    ]));
    expect((await call('DELETE', keys + '/' + publisher.body.keyId, owner)).status).toBe(200);
    expect((await credentialCall('GET', design, key)).status).not.toBe(200);
  });

  it('reads the same design workspace through the project ID, current slug and former slug', async () => {
    await grant(['project-a']);
    const issued = await call('POST', '/api/projects/project-a/agent-keys', owner, { designAccess: 'read' });
    expect(issued.status).toBe(201);
    state.updateProject('project-a', { slug: 'fixture-former-design' });
    state.updateProject('project-a', { slug: 'fixture-current-design', agentKeyCollaboration: true });

    for (const selector of ['project-a', 'fixture-former-design', 'fixture-current-design']) {
      const workspace = `/api/projects/${selector}/design`;
      expect.soft(await call('GET', workspace + '?view=summary', member))
        .toMatchObject({ status: 200, body: { projectId: 'project-a' } });
      expect.soft(await credentialCall('GET', workspace + '/intake', issued.body.plaintext))
        .toMatchObject({ status: 200, body: { projectId: 'project-a', permissions: { implementation: true } } });
    }
    expect((await credentialCall('GET', '/api/projects/project-b/design/intake', issued.body.plaintext)).status).toBe(403);
  });

  function draftClient(scope: 'draft' | 'task' = 'draft') {
    const key = 'fixture-instance-design-task';
    vi.stubEnv('CDS_AI_ACCESS_KEY', key);
    const requests = '/api/projects/project-a/' + scope + '-access-requests';
    const boards = '/api/projects/project-a/design/boards';
    const target = { title: '手机审批页面', topicKey: '审批页面' };
    const agent = async (method: string, url: string, body?: unknown, id?: string, token = 'a'.repeat(43)) => {
      const res = await fetch(base + url, { method, headers: {
        'Content-Type': 'application/json', 'X-AI-Access-Key': key, 'X-Poll-Token': token,
        ...(id && { [scope === 'draft' ? 'X-CDS-Draft-Request' : 'X-CDS-Task-Request']: id }),
      }, ...(body && { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json() };
    };
    return { agent, requests, boards, target };
  }

  function taskCli(...prefix: string[]) {
    const key = 'fixture-instance-design-task';
    vi.stubEnv('CDS_AI_ACCESS_KEY', key);
    const cli = path.resolve('../.claude/skills/cds/cli/cdscli.py');
    const run = (...args: string[]) => new Promise<any>((resolve, reject) => {
      execFile('python3', [cli, ...prefix, ...args], {
        cwd: dir, env: { PATH: process.env.PATH, HOME: dir, CDS_HOST: base, AI_ACCESS_KEY: key,
          CDSCLI_NO_AUTO_UPDATE: '1', PYTHONUTF8: '1' }, timeout: 12000,
      }, (_err, out, err) => {
        if ((out + err).includes(key)) return reject(new Error('The CLI printed an instance secret.'));
        try { resolve(JSON.parse(out)); } catch { reject(new Error('CLI returned no JSON: ' + err.slice(-250))); }
      });
    });
    return run;
  }

  function previewService() {
    const branch = state.getBranch('branch-project-a')!;
    const profileId = 'profile-project-a';
    branch.services[profileId] = {
      profileId, containerName: 'preview-test', containerId: 'preview-revision-a', hostPort: 5500, status: 'running',
    };
    return { kind: 'preview-logs', branchId: branch.id, profileId };
  }

  it('recognizes a configured instance credential in local development and separates the dashboard decision', async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.stubEnv('CDS_AUTH_MODE', 'disabled');
    vi.stubEnv('CDS_USERNAME', '');
    vi.stubEnv('CDS_PASSWORD', '');
    const { agent, requests, target, boards } = draftClient();
    await listen();
    const submitted = await agent('POST', requests, target);
    expect(submitted, submitted.body.message).toMatchObject({ status: 201, body: { status: 'pending' } });
    const id = submitted.body.requestId;
    const decision = { draftBoardId: state.getAccessRequest(id)!.draftTask!.boardId };
    const admin = '/api/access-requests/' + id;
    const dashboard = (action: string, headers = {}) => fetch(base + admin + action, { method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify(decision) });
    expect((await agent('POST', admin + '/approve', decision)).status).toBe(403);
    expect((await agent('POST', admin + '/reject', {})).status).toBe(403);
    expect((await dashboard('/approve', { origin: 'https://other.example' })).status).toBe(403);
    expect((await dashboard('/approve', { 'x-forwarded-for': '192.0.2.1' })).status).toBe(403);
    expect((await dashboard('/approve')).status).toBe(200);
    const input = { ...target, empty: true, requestId: 'first' };
    expect((await agent('POST', boards, input, id)).status).toBe(201);
    expect((await agent('POST', admin + '/revoke', {})).status).toBe(403);
    expect((await dashboard('/revoke')).status).toBe(200);
    expect((await agent('POST', boards, input, id)).status).toBe(403);
  });

  it('resumes the real preview log CLI with one decision, then closes the scoped receipt', async () => {
    const run = taskCli();
    const target = previewService();
    const project = ['--project', 'project-a'];
    const logs = ['branch', 'logs', target.branchId, '--profile', target.profileId];
    const scoped = [...logs, '--task', '--approval-wait', '0'];
    expect((await run(...logs)).data.logs).toContain('booting');
    expect(state.listAccessRequests()).toHaveLength(0);
    const start = await run(...scoped);
    expect(start, start.error).toMatchObject({ ok: false, reason: 'task_approval_pending' });
    const taskId = start.requestId;
    expect((await run(...scoped)).requestId).toBe(taskId);
    const approve = '/api/access-requests/' + taskId + '/approve';
    const inbox = (await call('GET', '/api/access-requests')).body.requests;
    expect(inbox).toMatchObject([{ task: { target, label: 'feature' } }]);
    expect(inbox[0].task.binding).toBeUndefined();
    expect(inbox[0].pollTokenHash).toBeUndefined();
    const decision = { taskId, taskKind: target.kind };
    expect((await call('POST', approve, owner, { ...decision, taskKind: 'table-read' })).status).toBe(409);
    expect((await call('POST', approve, member, decision)).status).toBe(403);
    expect((await call('POST', approve, owner, decision)).status).toBe(200);
    const result = await run(...scoped);
    expect(result, result.error).toMatchObject({ ok: true, data: { taskId, logs: expect.stringContaining('booting') } });
    expect(result.data.logs).not.toContain('fake-diagnostic-secret');
    expect((await run('task', 'status', taskId, ...project)).data).toMatchObject({ target, status: 'approved' });
    expect((await run('task', 'finish', taskId)).data.status).toBe('cancelled');
    expect((await run(...scoped)).reason).toBe('cancelled');
    expect(state.listAccessRequests()).toHaveLength(1);
    expect(state.getAgentKeys('project-a')).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, '.cds/credentials.json'))).toBe(false);
  }, 60000);

  it('binds a preview task to a single service and drops observations after revocation or a deployment change', async () => {
    const { agent, requests } = draftClient('task');
    const target = previewService();
    const body = { target, purpose: '定位预览启动失败' };
    const branch = state.getBranch(target.branchId)!;
    const endpoint = '/api/branches/' + target.branchId + '/container-logs';
    const input = { profileId: target.profileId };
    branch.branch = 'main';
    expect((await agent('POST', requests, body)).status).toBe(403);
    branch.branch = 'feature';
    expect((await agent('POST', requests, { ...body, sql: 'SELECT 1' })).status).toBe(400);
    expect((await agent('POST', requests, { ...body, target: { ...target, branchId: 'branch-project-b' } })).status).toBe(403);
    const start = await agent('POST', requests, body);
    expect(start.status).toBe(201);
    const taskId = start.body.requestId;
    expect((await agent('POST', requests, { ...body, purpose: '其他' })).status).toBe(409);
    const decision = { taskId, taskKind: target.kind };
    const approve = '/api/access-requests/' + taskId + '/approve';
    expect((await agent('POST', endpoint, input, taskId)).status).toBe(403);
    expect((await agent('POST', approve, decision)).status).toBe(403);
    branch.services[target.profileId].containerId = 'preview-revision-b';
    expect((await call('POST', approve, owner, decision)).status).toBe(409);
    branch.services[target.profileId].containerId = 'preview-revision-a';
    expect((await call('POST', approve, owner, decision)).status).toBe(200);
    const approved = await agent('GET', requests + '/' + taskId);
    expect(approved.body.target).toEqual(target);
    expect(Date.parse(approved.body.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    expect(approved.body.authorizationKey).toBeUndefined();
    expect((await agent('POST', endpoint, input, taskId, 'b'.repeat(43))).status).toBe(403);
    for (const url of [endpoint + '?unmask=1', endpoint.replace('project-a', 'project-b'),
      '/api/projects/project-a/design/feedback', '/api/branches/branch-project-a/container-exec']) {
      expect((await agent('POST', url, input, taskId)).status).toBe(403);
    }
    for (const extra of [{ profileId: 'different' }, { memberId: 'r' }, { tail: 5000 }]) {
      expect((await agent('POST', endpoint, { ...input, ...extra }, taskId)).status).toBe(403);
    }
    branch.services[target.profileId].containerId = 'preview-revision-b';
    expect((await agent('POST', endpoint, input, taskId)).status).toBe(403);
    branch.services[target.profileId].containerId = 'preview-revision-a';
    container.getLogs = async () => 'old observation\n' + 'new observation\n'.repeat(500);
    const limited = await agent('POST', endpoint, input, taskId);
    expect(limited.body.logs).toBe('new observation\n'.repeat(500));
    container.getLogs = async () => {
      await call('POST', '/api/access-requests/' + taskId + '/revoke', owner);
      return 'discarded observation';
    };
    const response = await agent('POST', endpoint, input, taskId);
    expect(response.status).toBe(403);
    expect(response.body.logs).toBeUndefined();
    expect(state.getAccessRequest(taskId)?.status).toBe('cancelled');
  });

  it('resumes the real draft CLI after an interrupted wait, verifies the link and finishes the task', async () => {
    const run = taskCli('design', 'draft');
    const project = ['--project', 'project-a'];
    const create = ['create', ...project, '--title', '审批演示', '--html', 'demo.html', '--approval-wait', '0'];
    execFileSync('git', ['init', '-q', dir]);
    fs.writeFileSync(path.join(dir, 'demo.html'), '<!doctype html><html><body>第一版</body></html>');
    const start = await run(...create);
    expect(start, start.error).toMatchObject({ ok: false, reason: 'draft_approval_pending' });
    expect((await run(...create)).requestId).toBe(start.requestId);
    const request = state.getAccessRequest(start.requestId)!;
    const board = request.draftTask!.boardId;
    await call('POST', '/api/access-requests/' + request.id + '/approve', owner, { draftBoardId: board });
    const done = await run(...create);
    expect(done).toMatchObject({ ok: true, data: { verified: true, board: { id: board },
      draftUrl: base + '/design?project=project-a&board=' + board } });
    expect((await run(...create)).data.reused).toBe(true);
    const editFrame = async (value: string, revision?: number) => {
      fs.writeFileSync(path.join(dir, 'demo.html'), '<!doctype html><html><body>' + value + '</body></html>');
      return run('put-frame', 'active', ...project, '--code', 'preview', '--file', 'demo.html',
        ...(revision ? ['--expected-revision', String(revision)] : []));
    };
    const first = await editFrame('A');
    expect(first, first.error).toMatchObject({ ok: true, data: { verified: true, reused: false } });
    const second = await editFrame('B', first.data.board.revision);
    expect(second, second.error).toMatchObject({ ok: true, data: { verified: true, reused: false } });
    // Reusing the first payload must not bypass the normal revision check with a historical receipt.
    expect((await editFrame('A')).error).toContain('board_revision_required');
    const restored = await editFrame('A', second.data.board.revision);
    expect(restored, restored.error).toMatchObject({ ok: true, data: { verified: true, reused: false } });
    const saved = await call('GET', '/api/projects/project-a/design/boards/' + board, owner);
    expect(saved.body.board.frames.find((row: { code: string }) => row.code === 'preview').html).toContain('>A<');
    expect((await run('sheet-create', 'active', ...project, '--title', '第二版')).data.verified).toBe(true);
    expect((await run('sheets', 'active', ...project)).data.sheets).toHaveLength(2);
    expect((await run('finish', 'active', ...project)).data.status).toBe('cancelled');
    expect((await run(...create)).reason).toBe('cancelled');
    expect(state.listAccessRequests()).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, '.cds/credentials.json'))).toBe(false);
  }, 60000);

  it('limits draft task approval to the selected board without issuing a project key', async () => {
    const { agent, requests, boards, target } = draftClient();
    const grants = structuredClone(state.getProjectGrants());
    const [first, again] = await Promise.all([agent('POST', requests, target), agent('POST', requests, target)]);
    expect([first.status, again.status].sort()).toEqual([200, 201]);
    const id = first.body.requestId;
    expect(again.body.requestId).toBe(id);
    expect((await agent('POST', requests, { ...target, topicKey: 'another' })).status).toBe(409);
    const poll = requests + '/' + id;
    const approve = '/api/access-requests/' + id + '/approve';
    const inbox = (await call('GET', '/api/access-requests')).body.requests;
    expect(inbox).toHaveLength(1);
    expect(inbox[0].pollTokenHash).toBeUndefined();
    const board = inbox[0].draftTask.boardId;
    const decision = { draftBoardId: board };
    expect((await agent('POST', boards, target, id)).status).toBe(403);
    expect((await agent('POST', approve, decision)).status).toBe(403);
    expect((await call('POST', approve, member, decision)).status).toBe(403);
    expect((await call('POST', approve, owner)).status).toBe(409);
    expect((await call('POST', approve, owner, decision)).status).toBe(200);
    expect((await agent('GET', poll, undefined, id, 'b'.repeat(43))).status).toBe(403);
    const status = await agent('GET', poll);
    expect(status.body).toMatchObject({ status: 'approved', boardId: board });
    expect(status.body.authorizationKey).toBeUndefined();
    expect(state.getAgentKeys('project-a')).toHaveLength(0);
    expect(state.getProjectGrants()).toEqual(grants);
    await state.flush();
    const restored = new StateService(path.join(dir, 'state.json'), dir);
    restored.load();
    expect(restored.getAccessRequest(id)).toMatchObject({ status: 'approved', draftTask: { boardId: board } });
    expect(() => restored.updateAccessRequest(id, { issuedKeyPlaintext: 'invalid' })).toThrow();
    const create = { ...target, empty: true, requestId: 'first' };
    const result = await agent('POST', boards, create, id);
    expect(result).toMatchObject({ status: 201, body: { board: { id: board } } });
    expect((await agent('POST', boards, create, id)).body.reused).toBe(true);
    const boardPath = boards + '/' + board;
    expect((await agent('GET', boardPath, undefined, id)).status).toBe(200);
    for (const i of [1, 2, 3, 4, 5]) {
      expect((await agent('POST', boardPath + '/sheets', { title: '第' + i + '轮', requestId: 'edit' + i }, id)).status).toBe(201);
    }
    expect(state.listAccessRequests()).toHaveLength(1);
    expect((await agent('GET', boardPath + '/sheets', undefined, id)).body.sheets).toHaveLength(6);
    for (const url of [boards, boards + '/BRD-FFFF', boardPath.replace('project-a', 'project-b'), boardPath + '?version=1']) {
      expect((await agent('GET', url, undefined, id)).status).toBe(403);
    }
    for (const url of [boardPath + '/shares', boardPath + '/merge', boards + '-mcp', boardPath + '/frames/f/decide',
      '/api/projects/project-a/design/commands']) {
      expect((await agent('POST', url, {}, id)).status).toBe(403);
    }
    for (const extra of [{ title: '别的任务' }, { topicKey: 'other' }, { forceNew: true }, { ownerId: 'member' }]) {
      expect((await agent('POST', boards, { ...target, ...extra }, id)).status).toBe(403);
    }
    expect((await call('POST', '/api/access-requests/' + id + '/revoke')).status).toBe(200);
    expect((await agent('GET', boardPath, undefined, id)).status).toBe(403);
    expect((await agent('POST', requests, target)).body.status).toBe('cancelled');
  });

  it('resolves an existing topic before approval and stops if its original board changes', async () => {
    const { agent, requests, boards, target } = draftClient();
    const original = await call('POST', boards, owner, { ...target, empty: true, requestId: 'original' });
    const board = original.body.board.id;
    const start = await agent('POST', requests, { ...target, title: '第二阶段', purpose: '在原方案上验证手机易用性' });
    const id = start.body.requestId;
    expect(start.body.boardId).toBeUndefined();
    const item = state.getAccessRequest(id)!;
    expect(item.draftTask).toMatchObject({ boardId: board, existing: { title: target.title } });
    expect(item.purpose).toBe('在原方案上验证手机易用性');
    await store.setUserAdministrator(memberId, true);
    expect((await call('POST', '/api/access-requests/' + id + '/approve', member, { draftBoardId: board })).status).toBe(200);
    const next = await agent('POST', boards, { ...target, title: '第二阶段', requestId: 'next' }, id);
    expect(next.body.board.id).toBe(board);
    const rename = await call('PUT', boards + '/' + board, owner, { topicKey: 'different-topic', requestId: 'rename' });
    expect(rename.status).toBe(200);
    expect((await agent('GET', boards + '/' + board, undefined, id)).status).toBe(409);
    expect((await agent('POST', boards, { ...target, title: '第二阶段', requestId: 'another' }, id)).status).toBe(409);
    expect((await call('GET', boards)).body.boards).toHaveLength(1);
  });

  it('keeps rejection, expiry and completion final for the original draft request', async () => {
    const { agent, requests, target } = draftClient();
    for (const status of ['rejected', 'expired', 'cancelled']) {
      const token = status[0].repeat(43);
      const id = (await agent('POST', requests, target, undefined, token)).body.requestId;
      if (status === 'rejected') await call('POST', '/api/access-requests/' + id + '/reject');
      if (status === 'expired') state.updateAccessRequest(id, { expiresAt: new Date(0).toISOString() });
      if (status === 'cancelled') await agent('POST', requests + '/' + id + '/finish', {}, id, token);
      expect((await agent('GET', requests + '/' + id, undefined, id, token)).body.status).toBe(status);
      expect((await agent('POST', requests, target, undefined, token)).body.requestId).toBe(id);
      expect(state.getAccessRequest(id)?.decidedAt).toBeTruthy();
    }
    expect(state.countPendingAccessRequests('project-a')).toBe(0);
    expect(state.pruneAccessRequests(0)).toBe(3);
    expect(state.listAccessRequests()).toHaveLength(0);
  });

  it('reports an authenticated instance key without implying that a private project exists', async () => {
    const key = 'fixture-instance-design-key';
    vi.stubEnv('CDS_AI_ACCESS_KEY', key);
    const selfCheck = await credentialCall('GET', '/api/credentials/self-check', key);
    expect(selfCheck).toMatchObject({ status: 200, body: { kind: 'static', status: 'active' } });
    expect(selfCheck.body.projectId ?? null).toBeNull();
    for (const selector of ['project-a', 'no-such-design-project']) {
      expect.soft(await credentialCall('GET', `/api/projects/${selector}/design/intake`, key))
        .toMatchObject({ status: 403, body: { error: 'design_project_credential_required' } });
    }
  });

  it('combines planning and design grants without granting general project access', async () => {
    const project = '/api/projects/project-a';
    const permissions = { planningAccess: 'propose', designAccess: 'read' };
    const issued = await call('POST', project + '/agent-keys', owner, permissions);
    expect(issued.status).toBe(201);
    const key = issued.body.plaintext;
    const planning = await credentialCall('GET', project + '/planning/capabilities', key);
    expect(planning.status).toBe(200);
    expect(planning.body.permissions).toEqual(['read', 'propose']);
    const design = await credentialCall('GET', project + '/design', key);
    expect(design.status).toBe(200);
    expect(design.body.permissions).toMatchObject({ write: false, feedback: false, review: false });
    expect((await credentialCall('POST', project + '/planning/commands', key, {
      type: 'proposal.submit', requestId: 'combined-grants-proposal', kind: 'debt',
      source: { type: 'manual', ref: 'combined-grants' }, draft: { title: 'Combined grants proposal' },
    })).status).toBe(201);
    for (const [method, route] of [
      ['GET', project], ['GET', project + '/agent-keys'], ['POST', project + '/design/feedback'],
      ['GET', '/api/projects/project-b/planning/capabilities'], ['GET', '/api/projects/project-b/design'],
    ]) {
      expect((await credentialCall(method, route, key)).status).toBe(403);
    }
    expect((await call('GET', project + '/agent-keys')).body.keys)
      .toEqual([expect.objectContaining({ id: issued.body.keyId, ...permissions })]);
  });

  it('limits collaborative project credentials to MongoDB proposals and their own MongoDB receipts', async () => {
    const api = '/api/cds-system/operator';
    const issue = async (permissions: object) => {
      const r = await call('POST', '/api/projects/project-a/agent-keys', owner, permissions);
      expect(r.status).toBe(201);
      return r.body.plaintext as string;
    };
    const legacy = seedLegacyProjectKey().plaintext;
    const rw = await issue({ projectAccess: 'rw' });
    const admin = await issue({ projectAccess: 'admin' });
    const design = await issue({ designAccess: 'read' });
    const plan = await issue({ planningAccess: 'read' });
    // A previously permitted, unrelated receipt must not become visible in collaboration mode.
    const earlier = await credentialCall('POST', api + '/request', legacy, { opId: 'host.stats', args: {} });
    expect(earlier.status).toBe(202);
    state.updateProject('project-a', { agentKeyCollaboration: true });
    state.addInfraService({
      id: 'mongo', projectId: 'project-a', name: 'Mongo', dockerImage: 'mongo:8', containerPort: 27017, hostPort: 27017,
      containerName: 'fixture-mongo', status: 'running', dbName: 'app', volumes: [], createdAt: new Date().toISOString(),
      env: { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: 'fixture', MONGO_INITDB_DATABASE: 'app' },
    });
    shell.addResponsePattern(/docker inspect --format '\{"id":/, () => ({
      stdout: JSON.stringify({ id: 'a'.repeat(64), running: true }), stderr: '', exitCode: 0,
    }));
    shell.addResponsePattern(/updateMany/, () => ({
      stdout: '{"acknowledged":true,"matchedCount":1,"modifiedCount":1}\n', stderr: '', exitCode: 0,
    }));
    const args = {
      projectId: 'project-a', branchId: 'branch-project-a', resourceId: 'infra:mongo',
      write: { database: 'app', action: 'updateMany', collection: 'items', filter: { _id: 'a' }, update: { $unset: { sample: '' } } },
    };
    const submit = (key: string, opId = 'database.mongo', params: object = args) =>
      credentialCall('POST', api + '/request', key, { opId, args: params });
    for (const key of [legacy, rw, admin]) {
      const catalog = await credentialCall('GET', api + '/capabilities', key);
      expect(catalog.status).toBe(200);
      expect(catalog.body.ops).toMatchObject([{ id: 'database.mongo', requestable: true, requiresProjectKey: true }]);
      expect((await submit(key, 'host.stats', {})).status).toBe(403);
      expect((await submit(key, 'shell.run', { command: 'echo fixture' })).status).toBe(403);
      expect((await submit(key, 'database.sql', { ...args, sql: 'SELECT 1' })).status).toBe(403);
      expect((await credentialCall('GET', api + '/requests', key)).status).toBe(403);
      expect((await credentialCall('POST', api + '/run', key, {})).status).toBe(403);
    }
    for (const key of [design, plan]) {
      expect((await credentialCall('GET', api + '/capabilities', key)).status).toBe(403);
      expect((await submit(key)).status).toBe(403);
    }
    expect((await submit(rw, 'database.mongo', { ...args, projectId: 'project-b' })).status).toBe(403);
    expect((await submit(rw, 'database.mongo', { ...args, branchId: 'branch-project-b' })).status).toBe(400);
    expect((await submit(rw, 'database.mongo', { ...args, write: 'invalid' })).status).toBe(400);
    expect((await credentialCall('GET', api + '/requests/' + earlier.body.request.id, legacy)).status).toBe(404);
    const proposal = await submit(legacy);
    expect(proposal.status).toBe(202);
    const id = proposal.body.request.id;
    const detail = api + '/requests/' + id;
    expect((await credentialCall('GET', detail, legacy)).body.receipt).toMatchObject({ id, status: 'pending' });
    expect((await credentialCall('GET', api + '/mine', legacy)).body.receipts).toMatchObject([{ id }]);
    expect((await credentialCall('GET', api + '/mine', rw)).body.receipts).toEqual([]);
    expect((await credentialCall('GET', detail, rw)).status).toBe(404);
    for (const action of ['approve', 'reject']) {
      expect((await credentialCall('POST', detail + '/' + action, legacy, { scope: 'once' })).status).toBe(403);
    }
    const writes = () => shell.commands.filter(line => line.includes('updateMany'));
    expect(writes()).toHaveLength(0);
    expect((await call('POST', detail + '/approve', owner, { scope: 'once' })).status).toBe(200);
    await vi.waitFor(async () => {
      expect((await credentialCall('GET', detail, legacy)).body.receipt).toMatchObject({ id, status: 'completed' });
    });
    expect(writes()).toHaveLength(1);
  });

  it('uses one project grant for existing keys on the project navigation when collaboration is enabled', async () => {
    const project = '/api/projects/project-a';
    const other = '/api/projects/project-b';
    const navigation = [
      project,
      '/api/branches',
      '/api/build-profiles',
      '/api/scheduled-jobs?project=project-a',
      '/api/reports?projectId=project-a',
      '/api/acceptance/tasks?projectId=project-a',
      '/api/uptime/summary?project=project-a',
      '/api/code-reviews?projectId=project-a',
      '/api/releases/center?projectId=project-a',
    ];
    const readers = await Promise.all([
      call('POST', project + '/agent-keys', owner, { designAccess: 'read' }),
      call('POST', project + '/agent-keys', owner, { planningAccess: 'read' }),
      call('POST', other + '/agent-keys', owner, { designAccess: 'read' }),
    ]);
    expect(readers.map(row => row.status)).toEqual([201, 201, 201]);
    const [designKey, planningKey, otherKey] = readers.map(row => row.body.plaintext);
    expect((await credentialCall('GET', project, designKey)).status).toBe(403);
    state.setDefaultBranch('branch-project-b');

    expect(await call('PUT', project, owner, { agentKeyCollaboration: true })).toMatchObject({
      status: 200, body: { project: { agentKeyCollaboration: true } },
    });
    expect(await call('PUT', project, owner, { inheritGlobalEnv: true })).toMatchObject({
      status: 409, body: { error: 'project_scope_conflict' },
    });
    for (const key of [designKey, planningKey]) {
      for (const route of navigation) {
        expect((await credentialCall('GET', route, key)).status, route).toBe(200);
      }
      expect(await credentialCall('GET', project + '/design/intake', key)).toMatchObject({
        status: 200, body: { permissions: { write: true, feedback: true, frameworkPublish: true } },
      });
      expect(await credentialCall('GET', project + '/planning/capabilities', key)).toMatchObject({
        status: 200, body: { permissions: ['read', 'propose', 'write'] },
      });
      const branchList = (await credentialCall('GET', '/api/branches', key)).body;
      expect(branchList.branches.map((row: { projectId: string }) => row.projectId)).toEqual(['project-a']);
      expect(branchList.defaultBranch).toBeNull();
      expect(branchList).not.toHaveProperty('capacity');
      expect((await credentialCall('GET', '/api/build-profiles', key)).body.profiles.map((row: { projectId: string }) => row.projectId)).toEqual(['project-a']);
      expect((await credentialCall('GET', '/api/uptime/summary', key)).body.targets.map((row: { projectId: string }) => row.projectId)).toEqual(['project-a']);
      expect(Object.keys((await credentialCall('GET', '/api/config', key)).body).sort()).toEqual(['previewDomain', 'workerPort']);
      expect((await credentialCall('GET', '/api/branches/branch-project-b', key)).status).toBe(403);
      expect((await credentialCall('GET', other + '/design/intake', key)).status).toBe(403);
      expect((await credentialCall('GET', '/api/reports?project=project-b', key)).status).toBe(403);
      expect((await credentialCall('GET', '/api/self-status', key)).status).toBe(403);
      expect((await credentialCall('PUT', project, key, { agentKeyCollaboration: false })).status).toBe(403);
      expect((await credentialCall('PUT', project, key, { inheritGlobalEnv: true })).status).toBe(403);
      expect((await credentialCall('PUT', project, key, { gitRepoUrl: 'https://fixture.test/repository.git' })).status).toBe(403);
      expect((await credentialCall('POST', project + '/clone', key, {})).status).toBe(403);
      expect((await credentialCall('DELETE', project, key)).status).toBe(403);
    }
    expect(await credentialCall('PUT', project + '/preview-mode', designKey, { mode: 'port' })).toMatchObject({
      status: 200, body: { mode: 'port' },
    });
    expect(await credentialCall('POST', project + '/planning/commands', designKey, {
      type: 'decision.create', requestId: 'collaborative-project-decision',
      title: 'Project collaboration fixture', source: { type: 'manual', ref: 'fixture' },
      summary: 'Both project roles can write',
    })).toMatchObject({ status: 201 });
    expect((await credentialCall('POST', '/api/branches/branch-project-a/set-default', designKey, {})).status).toBe(200);
    expect(state.getState().defaultBranch).toBe('branch-project-b');
    expect(state.getProject('project-a')?.defaultBranch).toBe('branch-project-a');
    for (const projectId of ['project-a', 'project-b']) {
      state.addInfraService({ id: 'cache', projectId, name: 'Cache', dockerImage: 'redis:7',
        containerPort: 6379, hostPort: 16379, containerName: `fixture-cache-${projectId}`, status: 'running',
        volumes: [], env: {}, createdAt: new Date().toISOString() });
    }
    const stopInfraService = vi.fn().mockResolvedValue(undefined);
    Object.assign(container, { stopInfraService });
    const infraList = await credentialCall('GET', '/api/infra', planningKey);
    expect(infraList.status).toBe(200);
    expect(infraList.body.services.map((row: { projectId: string }) => row.projectId)).toEqual(['project-a']);
    expect((await credentialCall('POST', '/api/infra/cache/stop?project=project-b', designKey)).status).toBe(403);
    expect((await credentialCall('POST', '/api/infra/cache/stop?project=project-a', designKey)).status).toBe(200);
    expect(stopInfraService.mock.calls).toEqual([['fixture-cache-project-a', 'cds-infra-stop']]);
    expect(state.getInfraServiceForProjectAndId('project-b', 'cache')?.status).toBe('running');
    expect((await credentialCall('PUT', '/api/build-profiles/profile-project-b/deploy-mode', designKey, { mode: 'alternate' })).status).toBe(403);
    expect((await credentialCall('POST', '/api/build-profiles/bulk-set-modes', designKey, {
      filter: 'all', modes: { smoke: { label: 'Smoke', command: 'fixture' } },
    })).body.targets).toMatchObject([{ id: 'profile-project-a' }]);
    expect(state.getBuildProfile('profile-project-b')?.deployModes).not.toHaveProperty('smoke');
    expect(await credentialCall('POST', '/api/scheduled-jobs/check-target', designKey, {
      projectId: 'project-a', target: { type: 'http', url: 'https://fixture.test/' },
    })).toMatchObject({ status: 403, body: { error: 'system_runner_required' } });
    Object.assign(container, { discoverAppContainers: async () => new Map(['project-a', 'project-b'].map(projectId => [projectId, {
      branchId: 'orphan-' + projectId, profileId: 'fixture', running: true,
      containerName: 'orphan-' + projectId, network: projectId,
    }])) });
    expect(await credentialCall('POST', '/api/branches/cleanup-orphan-containers?dryRun=1', designKey)).toMatchObject({
      status: 200, body: { candidates: [{ projectId: 'project-a', containerName: 'orphan-project-a' }] },
    });
    expect((await credentialCall('GET', project + '/design/intake', otherKey)).status).toBe(403);
    expect((await credentialCall('GET', other + '/design/intake', otherKey)).body.permissions.write).toBe(false);
    expect((await call('DELETE', project + '/agent-keys/' + readers[0].body.keyId, owner)).status).toBe(200);
    expect((await credentialCall('GET', project + '/design/intake', designKey)).status).not.toBe(200);
    vi.stubEnv('CDS_AI_ACCESS_KEY', 'local-system-maintenance-fixture');
    expect(await credentialCall('PUT', project, 'local-system-maintenance-fixture', { agentKeyCollaboration: false })).toMatchObject({
      status: 200, body: { project: { agentKeyCollaboration: false } },
    });
    expect((await credentialCall('GET', project + '/design/intake', planningKey)).status).toBe(403);
  });

  it('keeps environment operations on the credential project in shared mode', async () => {
    const project = '/api/projects/project-a';
    const issued = await call('POST', project + '/agent-keys', owner, { designAccess: 'read' });
    expect((await call('PUT', project, owner, { agentKeyCollaboration: true })).status).toBe(200);
    const key = issued.body.plaintext;
    state.updateProject('project-a', { slug: 'branch-project-b' });
    expect(await credentialCall('PUT', '/api/env/FIXTURE_PROJECT_SETTING?scope=branch-project-b', key, { value: 'in-project' }))
      .toMatchObject({ status: 200, body: { scope: 'project-a' } });
    const ownEnvironment = await credentialCall('GET', '/api/env', key);
    expect(ownEnvironment).toMatchObject({ status: 200, body: { scope: 'project-a', env: { FIXTURE_PROJECT_SETTING: 'in-project' } } });
    expect(ownEnvironment.body.globalEnv).toEqual({});
    expect(await credentialCall('GET', '/api/env/audit', key)).toMatchObject({ status: 200, body: { scope: 'project-a' } });
    expect(state.getCustomEnvScope('branch-project-b')).not.toHaveProperty('FIXTURE_PROJECT_SETTING');
    expect(await credentialCall('PUT', '/api/env/FIXTURE_BRANCH_SETTING?scope=branch-project-a', key, { value: 'in-branch' }))
      .toMatchObject({ status: 200, body: { scope: 'branch-project-a' } });
    expect(state.getCustomEnvScope('branch-project-a')).toEqual({ FIXTURE_BRANCH_SETTING: 'in-branch' });
    for (const scope of ['_global', '_all', 'project-b']) {
      expect((await credentialCall('GET', `/api/env?scope=${scope}`, key)).status).toBe(403);
    }
  });

  it('does not substitute the CDS checkout for an unbound collaborative project', async () => {
    const project = '/api/projects/project-a';
    const issued = await call('POST', project + '/agent-keys', owner, { designAccess: 'read' });
    const key = issued.body.plaintext;
    state.updateProject('project-a', { repoPath: undefined });
    fs.writeFileSync(path.join(dir, 'cds-compose.yml'), 'services:\n  fixture-instance-only:\n    image: fixture\n');
    expect((await call('PUT', project, owner, { agentKeyCollaboration: true })).status).toBe(200);
    expect(await credentialCall('GET', project + '/infra/resync/sources', key))
      .toMatchObject({ status: 200, body: { repoCompose: { found: false } } });
    expect(await credentialCall('POST', project + '/compose-drift-scan', key, { createImport: true }))
      .toMatchObject({ status: 200, body: { report: { hasRepoCompose: false }, createdImportId: null } });
    expect(await credentialCall('GET', project + '/detect-preview', key)).toMatchObject({
      status: 409, body: { error: 'repo_not_ready' },
    });
    const repoPath = path.join(dir, 'project-checkout');
    const yaml = 'services:\n  fixture-project-service:\n    image: fixture\n';
    fs.mkdirSync(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cds-compose.yml'), yaml);
    const slug = 'project-fixture-slug';
    const bySlug = `/api/projects/${slug}`;
    state.updateProject('project-a', { repoPath, slug });
    expect(await credentialCall('GET', bySlug + '/infra/resync/sources', key))
      .toMatchObject({ status: 200, body: { repoCompose: { found: true, yaml } } });
    fs.renameSync(path.join(repoPath, 'cds-compose.yml'), path.join(repoPath, 'example.yml'));
    fs.symlinkSync('example.yml', path.join(repoPath, 'cds-compose.yml'));
    expect(await credentialCall('GET', bySlug + '/infra/resync/sources', key))
      .toMatchObject({ status: 200, body: { repoCompose: { found: false } } });
    expect(await credentialCall('POST', bySlug + '/compose-drift-scan', key, { createImport: true }))
      .toMatchObject({ status: 200, body: { report: { hasRepoCompose: false }, createdImportId: null } });
  });

  it('lists keys newest first and separates verified user, agent, and unconfirmed sources', async () => {
    const keys = '/api/projects/project-a/agent-keys';
    // The historical label can be arbitrary. Linked machine credentials take
    // precedence over the account that approved the original connection.
    const fixtures = [
      { id: 'old-user', createdAt: '2026-01-02T00:00:00Z', createdBy: 'owner' },
      { id: 'old-unknown', createdAt: '2026-01-04T00:00:00Z' },
      { id: 'old-agent', createdAt: '2026-01-03T00:00:00Z', createdBy: 'owner', issuedByCredentialId: 'original-user-key' },
    ];
    for (const fixture of fixtures) {
      state.addAgentKey('project-a', { hash: createHash('sha256').update(fixture.id).digest('hex'),
        scope: 'rw', label: 'AI Agent', ...fixture });
    }
    const user = await call('POST', keys, owner, { label: 'AI Agent', issuer: 'agent' });
    expect(user.status).toBe(201);
    const legacy = seedLegacyProjectKey();
    const agent = await credentialCall('POST', keys, legacy.plaintext, { label: 'owner', issuer: 'user' });
    expect(agent.status).toBe(201);
    const listed = (await call('GET', keys)).body.keys;
    expect(listed.map(({ id, issuer }: { id: string; issuer: string }) => [id, issuer])).toEqual([
      [agent.body.keyId, 'agent'], [user.body.keyId, 'user'], ['old-unknown', 'unknown'], ['old-agent', 'agent'],
      // 只有账号字段分不清是本人签发还是批准了 Agent 申请，如实记为未确认。
      ['old-user', 'unknown'],
      [legacy.id, 'unknown'],
    ]);
    expect(listed[0]).not.toHaveProperty('createdBy');
    expect(listed[1]).toMatchObject({ createdBy: 'owner', projectAccess: 'rw' });
    expect(listed.every((entry: { hash?: string; plaintext?: string }) => !entry.hash && !entry.plaintext)).toBe(true);
    expect((await call('DELETE', keys + '/' + 'old-agent')).status).toBe(200);
    expect((await call('GET', keys)).body.keys.find((entry: { id: string }) => entry.id === 'old-agent'))
      .toMatchObject({ issuer: 'agent', status: 'revoked' });
  });

  it('keeps manual keys permanent by default and enforces fixed project and all-project deadlines', async () => {
    const project = '/api/projects/project-a';
    const projectKeys = project + '/agent-keys';
    const globalKeys = '/api/global-agent-keys';
    expect((await call('POST', projectKeys, owner, { expiresInDays: '7' })).status).toBe(400);
    expect((await call('POST', globalKeys, owner, { expiresInDays: 0 })).status).toBe(400);

    const permanent = await call('POST', projectKeys, owner, { projectAccess: 'rw' });
    const fixed = await call('POST', projectKeys, owner, { projectAccess: 'rw', expiresInDays: 7 });
    const global = await call('POST', globalKeys, owner, { access: { projects: 'all' }, expiresInDays: 1 });
    expect([permanent.status, fixed.status, global.status]).toEqual([201, 201, 201]);
    expect(permanent.body.expiresAt).toBeUndefined();
    const stored = state.getAgentKeys('project-a').find(key => key.id === fixed.body.keyId)!;
    expect(Date.parse(fixed.body.expiresAt) - Date.parse(stored.createdAt)).toBeCloseTo(7 * 86_400_000, -3);
    expect(stored.expiryMode).toBe('fixed');

    expect((await credentialCall('GET', project, fixed.body.plaintext)).status).toBe(200);
    expect(stored.expiresAt).toBe(fixed.body.expiresAt);
    expect((await credentialCall('GET', '/api/projects/project-b', fixed.body.plaintext)).status).toBe(403);
    for (const id of ['project-a', 'project-b']) {
      expect((await credentialCall('GET', '/api/projects/' + id, global.body.plaintext)).status).toBe(200);
    }
    expect((await credentialCall('POST', '/api/projects', global.body.plaintext, { name: 'forbidden' })).status).toBe(403);
    const child = await credentialCall('POST', projectKeys, global.body.plaintext, { expiresInDays: 90 });
    expect(child.status).toBe(201);
    expect(child.body.expiresAt).toBe(global.body.expiresAt);
    expect(state.getAgentKeys('project-a').find(key => key.id === child.body.keyId))
      .toMatchObject({ projectAccess: 'rw', expiryMode: 'fixed', expiresAt: global.body.expiresAt });
    expect((await call('GET', globalKeys)).body.keys[0]).toMatchObject({
      id: global.body.keyId, issuer: 'user', expiresAt: global.body.expiresAt,
    });

    await state.flush();
    const restored = new StateService(path.join(dir, 'state.json'), dir);
    restored.load();
    expect(restored.getAgentKeys('project-a').find(key => key.id === fixed.body.keyId))
      .toMatchObject({ expiresAt: fixed.body.expiresAt, expiryMode: 'fixed' });
    expect(restored.getGlobalAgentKeys()[0].expiresAt).toBe(global.body.expiresAt);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(fixed.body.expiresAt));
    for (const expired of [fixed, global, child]) {
      expect((await credentialCall('GET', project, expired.body.plaintext)).status).toBe(401);
    }
    expect(restored.findGlobalAgentKeyForAuth(global.body.plaintext)).toBeNull();
    expect((await credentialCall('GET', project, permanent.body.plaintext)).status).toBe(200);
  });

  it('allows only the signed-in system owner to issue project administrator grants', async () => {
    const project = '/api/projects/project-a';
    const keys = project + '/agent-keys';
    const permissions = { projectAccess: 'admin', planningAccess: 'read', designAccess: 'feedback' };
    await grant(['project-a']);
    expect((await call('POST', keys, member, permissions)).status).toBe(403);
    expect((await call('POST', keys, owner, { projectAccess: 'system-admin' })).status).toBe(400);
    const legacy = seedLegacyProjectKey();
    expect((await credentialCall('POST', keys, legacy.plaintext, permissions)).status).toBe(403);

    const admin = await call('POST', keys, owner, permissions);
    expect(admin.status).toBe(201);
    const adminKey = admin.body.plaintext;
    const rw = await call('POST', keys);
    expect(rw.status).toBe(201);
    const rwKey = rw.body.plaintext;
    expect((await credentialCall('GET', project, rwKey)).status).toBe(200);
    expect((await credentialCall('GET', keys, rwKey)).status).toBe(403);
    expect((await credentialCall('POST', keys, rwKey, {})).status).toBe(403);
    expect((await credentialCall('DELETE', project, rwKey)).status).toBe(403);
    expect((await credentialCall('GET', project + '/planning/capabilities', rwKey)).status).toBe(403);
    expect((await credentialCall('GET', project + '/design', rwKey)).status).toBe(403);

    expect((await credentialCall('GET', '/api/cds-system/operator/requests?view=inbox', adminKey)).status).toBe(403);
    const listed = await credentialCall('GET', keys, adminKey);
    expect(listed.status).toBe(200);
    expect(listed.body.canIssueRestrictedPermissions).toBe(false);
    expect(listed.body.keys).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: admin.body.keyId, ...permissions }),
    ]));
    expect(listed.body.keys.find((key: { id: string }) => key.id === admin.body.keyId)).not.toHaveProperty('hash');
    expect((await credentialCall('GET', project + '/planning/capabilities', adminKey)).body.permissions).toEqual(['read']);
    expect((await credentialCall('GET', project + '/design', adminKey)).body.permissions)
      .toMatchObject({ feedback: true, write: false, review: false });
    expect((await credentialCall('POST', keys, adminKey, {})).status).toBe(403);
    expect((await credentialCall('DELETE', keys + '/' + admin.body.keyId, legacy.plaintext)).status).toBe(403);
    expect((await credentialCall('DELETE', keys + '/' + rw.body.keyId, adminKey)).status).toBe(200);
    expect((await credentialCall('GET', project, rwKey)).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects/project-b/agent-keys', adminKey)).status).toBe(403);
    expect((await credentialCall('POST', '/api/global-agent-keys', adminKey, {})).status).toBe(403);
    expect((await call('DELETE', keys + '/' + admin.body.keyId)).status).toBe(200);
    expect((await credentialCall('GET', keys, adminKey)).status).toBe(401);

    const otherProject = '/api/projects/project-b';
    const otherAdmin = await call('POST', otherProject + '/agent-keys', owner, { projectAccess: 'admin' });
    expect(otherAdmin.status).toBe(201);
    expect((await credentialCall('DELETE', otherProject, otherAdmin.body.plaintext)).status).toBe(200);
    expect(state.getProject('project-b')).toBeUndefined();
  });

  it('publishes project framework revisions with an existing design publishing key', async () => {
    const projectId = 'project-a';
    const design = `/api/projects/${projectId}/design`;
    const endpoint = `${design}/frameworks/publish`;
    const issued = await call('POST', `/api/projects/${projectId}/agent-keys`, owner,
      { label: 'Fixture framework publisher', designAccess: 'publish' });
    expect(issued.status).toBe(201);
    const key = issued.body.plaintext;
    const frameworkId = 'FW-fixture-published';
    const fields = { type: 'framework.publish', frameworkId, title: 'Fixture framework' };
    const first = { ...fields, requestId: 'fixture-framework-publish-1', expectedVersion: 0,
      sourceCommit: 'a'.repeat(40), material: { rules: '## R-01 First revision' },
      charter: { status: 'adopted', intent: 'Keep the project interface consistent.', problems: [], nonGoals: [],
        scope: { system: 'Fixture system', modules: [] }, owner: 'Fixture publisher' } };
    const published = await credentialCall('POST', endpoint, key, first);
    expect(published.status, published.body.message).toBe(201);
    expect(published.body).toMatchObject({ projectId, reused: false,
      result: { type: 'framework.publish', frameworkId, version: 1 } });

    const replay = await credentialCall('POST', endpoint, key, first);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ projectId, reused: true, result: published.body.result });
    expect((await credentialCall('POST', endpoint, key, { ...first, title: 'Different request payload' })).status).toBe(409);

    const second = { ...fields, requestId: 'fixture-framework-publish-2', expectedVersion: 1,
      sourceCommit: 'b'.repeat(40), material: { rules: '## R-01 Second revision' } };
    const revised = await credentialCall('POST', endpoint, key, second);
    expect(revised.status, revised.body.message).toBe(201);
    expect(revised.body.result).toMatchObject({ frameworkId, version: 2 });
    expect((await credentialCall('POST', endpoint, key, { ...second, requestId: 'fixture-framework-stale' })).status).toBe(409);

    const intake = await credentialCall('GET', `${design}/intake`, key);
    expect(intake.status).toBe(200);
    expect(intake.body.frameworks).toMatchObject([{ id: frameworkId, title: fields.title, latestVersion: 2 }]);
    expect(intake.body.frameworks[0]).not.toHaveProperty('adoptedVersion');
    const workspace = await credentialCall('GET', design, key);
    expect(workspace.status).toBe(200);
    expect(workspace.body.frameworks).toEqual([expect.objectContaining({ id: frameworkId, projectId, versions: [
      expect.objectContaining({ version: 1, material: first.material, sourceCommit: first.sourceCommit, adoption: null,
        charter: { ...first.charter, status: 'draft' } }),
      expect.objectContaining({ version: 2, material: second.material, sourceCommit: second.sourceCommit, adoption: null }),
    ] })]);
  });

  it('keeps the adopted framework version pinned and restricts framework publishing to its design scope', async () => {
    const design = '/api/projects/project-a/design';
    const keys = '/api/projects/project-a/agent-keys';
    const endpoint = `${design}/frameworks/publish`;
    const frameworkId = 'FW-fixture-adopted';
    const current = { type: 'framework.import', requestId: 'fixture-framework-import-1', frameworkId, expectedVersion: 0,
      title: 'Adopted fixture framework', sourceCommit: 'a'.repeat(40), material: { rules: '## R-01 Adopted rule' } };
    const imported = await call('POST', `${design}/commands`, owner, current);
    expect(imported.status, imported.body.message).toBe(201);
    const scope = { systemId: 'fixture-system', moduleId: 'fixture-module' };
    const configured = await call('POST', `${design}/commands`, owner, { type: 'scope.register',
      requestId: 'fixture-framework-module', ...scope, systemName: 'Fixture system', moduleName: 'Fixture module', framework: frameworkId });
    expect(configured.status, configured.body.message).toBe(201);

    const [publisher, reader, feedback] = await Promise.all((['publish', 'read', 'feedback'] as const)
      .map(designAccess => call('POST', keys, owner, { label: `Fixture framework ${designAccess}`, designAccess })));
    expect([publisher.status, reader.status, feedback.status]).toEqual([201, 201, 201]);
    const key = publisher.body.plaintext;
    const candidate = { ...current, type: 'framework.publish', requestId: 'fixture-framework-candidate', expectedVersion: 1,
      sourceCommit: 'b'.repeat(40), material: { rules: '## R-01 Pending revision' } };
    expect((await credentialCall('POST', endpoint, reader.body.plaintext, candidate)).status).toBe(403);
    expect((await credentialCall('POST', endpoint, feedback.body.plaintext, candidate)).status).toBe(403);
    expect((await credentialCall('POST', '/api/projects/project-b/design/frameworks/publish', key, candidate)).status).toBe(403);
    expect((await credentialCall('POST', endpoint, key, current)).status).toBe(400);
    expect((await credentialCall('POST', `${design}/commands`, key, current)).status).toBe(403);
    expect((await credentialCall('POST', `${design}/commands`, key,
      { type: 'design.freeze', requestId: 'fixture-framework-unauthorized-freeze', designId: 'DSN-fixture', version: 1 })).status).toBe(403);

    const proposed = await credentialCall('POST', endpoint, key, candidate);
    expect(proposed.status, proposed.body.message).toBe(201);
    const published = await credentialCall('GET', design, key);
    expect(published.status).toBe(200);
    expect(published.body.frameworks[0].versions[1]).toMatchObject({ version: 2, adoption: null, charter: { status: 'draft' } });
    const intake = await credentialCall('GET', `${design}/intake`, key);
    expect(intake.status).toBe(200);
    expect(intake.body.frameworks).toMatchObject([{ id: frameworkId, latestVersion: 2, adoptedVersion: 1 }]);
    const other = await call('GET', '/api/projects/project-b/design/intake');
    expect(other.status).toBe(200);
    expect(other.body.frameworks).toEqual([]);

    async function publishDraft(id: string, frameworkVersion?: number) {
      const archive = versionedDesignFixture({ project: 'project-a', title: 'Fixture design', scope,
        ...(frameworkVersion ? { framework: frameworkId, frameworkVersion } : {}),
        acceptance: [{ id: 'A-01', how: 'measure', screenId: 'home', rule: 'The example opens', expected: '检查：首页标题可见。' }],
        screens: [{ id: 'home', name: 'Home', route: '#/home', viewport: 'desktop',
          themes: ['light'], entryReadySelector: 'h1', impl: null }] }, 'Check the framework picked by default.', [
        { name: 'dist/index.html', data: '<!doctype html><html lang="en"><body><h1>Fixture</h1></body></html>' },
      ]);
      const query = new URLSearchParams({ requestId: `fixture-framework-${id}`, sourceCommit: 'c'.repeat(40),
        sourceMode: 'private', sourcePath: `design/${id}`, intent: 'create', designKey: `fixture/${id}` });
      const response = await fetch(`${base}${design}/packages?${query}`, { method: 'POST',
        headers: { 'x-ai-access-key': key, 'Content-Type': 'application/zip' }, body: new Uint8Array(archive) });
      const receipt = await response.json();
      expect(response.status, receipt.message).toBe(201);
      const workspace = await credentialCall('GET', `${design}?designId=${receipt.result.designId}&version=1`, key);
      expect(workspace.status).toBe(200);
      return { designId: receipt.result.designId as string, version: workspace.body.designs[0].versions[0].frameworkVersion };
    }

    const originalDraft = await publishDraft('adopted-default');
    expect(originalDraft.version).toBe(1);
    expect((await publishDraft('candidate-preview', 2)).version).toBe(2);

    const adopt = { type: 'framework.adopt', requestId: 'fixture-framework-adopt-2', frameworkId, version: 2 };
    expect((await credentialCall('POST', `${design}/commands`, key, adopt)).status).toBe(403);
    const writeKey = await call('POST', keys, owner, { label: 'Fixture ordinary project writer' });
    expect(writeKey.status).toBe(201);
    expect((await credentialCall('POST', `${design}/commands`, writeKey.body.plaintext, adopt)).status).toBe(403);
    const adopted = await call('POST', `${design}/commands`, owner, adopt);
    expect(adopted.status, adopted.body.message).toBe(201);
    expect(adopted.body.result).toMatchObject({ type: 'framework.adopt', frameworkId, version: 2 });
    expect((await credentialCall('GET', `${design}/intake`, key)).body.frameworks)
      .toMatchObject([{ id: frameworkId, latestVersion: 2, adoptedVersion: 2 }]);
    const preserved = await credentialCall('GET', `${design}?designId=${originalDraft.designId}&version=1`, key);
    expect(preserved.status).toBe(200);
    expect(preserved.body.designs[0].versions[0].frameworkVersion).toBe(1);
    expect((await publishDraft('new-default')).version).toBe(2);
  });

  it('limits read-only engineering planning keys to reading the assigned project', async () => {
    const keys = '/api/projects/project-a/agent-keys';
    const scope = '/api/projects/project-a/planning';
    const issued = await call('POST', keys, owner, { label: 'Fixture planning reader', planningAccess: 'read' });
    expect(issued.status).toBe(201);
    const key = issued.body.plaintext;
    const capability = await credentialCall('GET', scope + '/capabilities', key);
    expect(capability.status).toBe(200);
    expect(capability.body.permissions).toEqual(['read']);
    const command = {
      type: 'debt.create', requestId: 'fixture-reader-debt-1', title: 'A planning reader cannot record debt',
      source: { type: 'manual', ref: 'fixture-read-role-1' },
    };
    expect((await credentialCall('POST', scope + '/commands', key, command)).status).toBe(403);
    expect((await credentialCall('POST', scope + '/decision-confirmations', key,
      { proposalId: 'PRO-example', expectedVersion: 1 })).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects/project-b/planning/debts', key)).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects/project-a/design', key)).status).toBe(403);
    expect((await credentialCall('POST', keys, key, { label: 'Must not mint a wider key' })).status).toBe(403);
    expect((await call('GET', scope + '/debts')).body.items).toEqual([]);
  });

  it.each(['owner', 'member'])('keeps link issuance and readback on the project credential and confirmation on the %s session', async role => {
    const scope = '/api/projects/project-a/planning';
    const links = scope + '/decision-confirmations';
    const issued = await call('POST', '/api/projects/project-a/agent-keys', owner, { label: 'Link proposer', planningAccess: 'propose' });
    const key = issued.body.plaintext;
    const proposal = await credentialCall('POST', scope + '/commands', key, { type: 'proposal.submit', kind: 'decision',
      requestId: 'member-confirms-export', source: { type: 'manual', ref: 'export-result' }, draft: { title: '导出后再通知' } });
    const proposalId = proposal.body.result.id;
    const target = { proposalId, expectedVersion: 1 };
    const link = await credentialCall('POST', links, key, target);
    expect(link.status).toBe(201);
    expect((await credentialCall('POST', '/api/projects/project-b/planning/decision-confirmations', key, target)).status).toBe(403);
    const proof = { proposalId, ticket: link.body.ticket };
    const session = role === 'member' ? member : owner;
    if (role === 'member') {
      expect((await call('POST', links + '/review', session, proof)).status).toBe(404);
      expect((await grant(['project-a'])).status).toBe(200);
      expect((await call('POST', links, session, target)).status).toBe(404);
    }
    const review = await call('POST', links + '/review', session, proof);
    expect(review.status).toBe(200);
    const click = { ...proof, memberId: review.body.member.id };
    expect((await credentialCall('POST', links + '/confirm', key, click)).status).toBe(403);
    const poll = links + '/' + proposalId + '?requestId=' + link.body.requestId;
    if (role === 'member') {
      expect(click.memberId).toBe(memberId);
      expect((await call('GET', poll, session)).status).toBe(404);
      expect((await grant(['project-b'])).status).toBe(200);
      expect((await call('POST', links + '/confirm', session, click)).status).toBe(404);
      expect((await grant(['project-a'])).status).toBe(200);
    }
    expect((await credentialCall('GET', poll, key)).body.status).toBe('pending');
    const confirmed = await call('POST', links + '/confirm', session, click);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ status: 'confirmed', decisionId: expect.any(String) });
    expect((await credentialCall('GET', poll, key)).body).toEqual(confirmed.body);
  });

  it('lets a planning proposer open a proposal without recording or confirming debt', async () => {
    const keys = '/api/projects/project-a/agent-keys';
    const scope = '/api/projects/project-a/planning';
    expect((await call('POST', keys, owner, { label: 'Invalid scope', planningAccess: 'any' })).status).toBe(400);
    const issued = await call('POST', keys, owner, { label: 'Fixture planning proposer', planningAccess: 'propose' });
    expect(issued.status).toBe(201);
    const key = issued.body.plaintext;
    const capability = await credentialCall('GET', scope + '/capabilities', key);
    expect(capability.status).toBe(200);
    expect(capability.body.permissions).toEqual(['read', 'propose']);
    const source = { type: 'manual', ref: 'fixture-planning-proposer-1' };
    const draft = { title: 'An approved person must confirm this proposal' };
    const submitted = await credentialCall('POST', scope + '/commands', key, {
      type: 'proposal.submit', requestId: 'fixture-proposer-draft-1', kind: 'debt', source, draft,
    });
    expect(submitted.status).toBe(201);
    expect(submitted.body.result.status).toBe('pending');
    expect((await credentialCall('POST', scope + '/commands', key, {
      type: 'debt.create', requestId: 'fixture-proposer-debt-1', source, ...draft,
    })).status).toBe(403);
    expect((await credentialCall('POST', scope + '/commands', key, {
      type: 'proposal.accept', requestId: 'fixture-proposer-confirm-1', proposalId: submitted.body.result.id,
    })).status).toBe(403);
    expect((await credentialCall('POST', keys, key, { label: 'Must not mint a wider key' })).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects/project-b/planning/capabilities', key)).status).toBe(403);
    expect((await call('GET', scope + '/debts')).body.items).toEqual([]);
    const legacy = seedLegacyProjectKey();
    expect((await credentialCall('GET', scope + '/capabilities', legacy.plaintext)).body.permissions)
      .toEqual(['read', 'propose', 'write']);
  });

  it('multiplexes replay and live activity only for an opted-in system owner', async () => {
    await grant(['project-a']);
    const emit = (marker: string) => broadcastActivity({ id: nextActivitySeq(), ts: new Date().toISOString(),
      method: 'GET', path: '/api/' + marker, status: 200, duration: 1, source: 'user' });
    emit('prior-activity');
    const open = async (cookie: string, query: string, key?: string) => {
      const response = await fetch(base + '/api/branches/stream?project=project-a' + query, {
        headers: key ? { 'x-ai-access-key': key } : { Cookie: cookie }, signal: AbortSignal.timeout(4000),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let data = '';
      const until = async (marker: string) => {
        while (!data.includes(marker)) {
          const part = await reader.read();
          if (part.done) throw new Error('stream ended');
          data += part.value;
        }
        return data;
      };
      return { until, close: () => reader.cancel() };
    };
    for (const [cookie, query, key] of [[member, '&activity=1'], [owner, ''],
        [owner, '&activity=1&branch=branch-project-a'], ['', '&activity=1', seedLegacyProjectKey().plaintext]]) {
      const stream = await open(cookie, query, key);
      try {
        expect(await stream.until('\n\n')).not.toMatch(/"activity":true|event: activity|prior-activity/);
      } finally { await stream.close(); }
    }
    const stream = await open(owner, '&activity=1');
    try {
      expect(await stream.until('prior-activity')).toMatch(/"activity":true[\s\S]*event: activity/);
      emit('current-activity');
      expect(await stream.until('current-activity')).toMatch(/prior-activity[\s\S]*event: activity[\s\S]*current-activity/);
    } finally { await stream.close(); }

    // Barrier on the same socket after publishing. Do not rely on a negative
    // assertion against the first network chunk for restricted audiences.
    const prior = cdsEventsBus.listenerCount();
    for (const [cookie, query, key] of [
      [member, '&activity=1&consoleEvents=1'], [owner, '&consoleEvents=1'],
      [owner, '&activity=1&consoleEvents=1&branch=branch-project-a'],
      [owner, '&activity=1&consoleEvents=1&scope=account-notifications'],
      ['', '&activity=1&consoleEvents=1', seedLegacyProjectKey().plaintext],
      [owner, '&activity=1'],
    ]) {
      const restricted = await open(cookie, query, key);
      try {
        await restricted.until('event: snapshot');
        cdsEventsBus.publish('operator.request.created', { requestId: 'private-approval' });
        branchEvents.emit('any', { type: 'branch.status', payload: {
          branchId: 'branch-project-a', projectId: 'project-a', status: 'building', ts: 'branch-barrier',
        } });
        expect(await restricted.until('branch-barrier')).not.toMatch(/cds.global|private-approval/);
      } finally { await restricted.close(); }
    }
    const consoleStream = await open(owner, '&activity=1&consoleEvents=1');
    try {
      expect(await consoleStream.until('current-activity')).toMatch(/event: snapshot[\s\S]*event: cds.global[\s\S]*self.status[\s\S]*event: activity/);
      expect(cdsEventsBus.listenerCount()).toBe(prior + 1);
      cdsEventsBus.publish('operator.request.created', { requestId: 'approval-created' });
      cdsEventsBus.publish('heartbeat', { marker: 'live-heartbeat' });
      emit('after-notice');
      expect(await consoleStream.until('after-notice')).toMatch(/approval-created[\s\S]*live-heartbeat[\s\S]*event: activity/);
    } finally { await consoleStream.close(); }
    await vi.waitFor(() => expect(cdsEventsBus.listenerCount()).toBe(prior));
  });

  it('filters stream snapshot and live events, rechecking grants after subscription', async () => {
    await grant(['project-a']);
    const abort = new AbortController();
    const res = await fetch(base + '/api/branches/stream', { headers: { Cookie: member }, signal: abort.signal });
    const reader = res.body!.getReader();
    try {
      const decoder = new TextDecoder();
      const first = decoder.decode((await reader.read()).value);
      expect(first).toContain('branch-project-a');
      expect(first).not.toContain('branch-project-b');
      branchEvents.emit('any', { type: 'branch.status', payload: { branchId: 'branch-project-b', projectId: 'project-b', status: 'building', ts: 'hidden' } });
      branchEvents.emit('any', { type: 'branch.status', payload: { branchId: 'branch-project-a', projectId: 'project-a', status: 'building', ts: 'allowed' } });
      const event = decoder.decode((await reader.read()).value);
      expect(event).toContain('allowed');
      expect(event).not.toContain('hidden');
      branchEvents.emit('any', { type: 'branch.deploy-step', payload: {
        branchId: 'branch-project-a', projectId: 'project-a', log: 'API_TOKEN=fake-live-log-secret', ts: 'live-step',
      } });
      const live = decoder.decode((await reader.read()).value);
      expect(live).toContain('live-step');
      expect(live).not.toContain('fake-live-log-secret');
      await grant([]);
      branchEvents.emit('any', { type: 'branch.status', payload: { branchId: 'branch-project-a', projectId: 'project-a', status: 'idle', ts: 'revoked' } });
      // An owner-independent marker establishes that no revoked event was queued.
      await grant(['project-b']);
      branchEvents.emit('any', { type: 'branch.status', payload: { branchId: 'branch-project-b', projectId: 'project-b', status: 'idle', ts: 'new-grant' } });
      const after = decoder.decode((await reader.read()).value);
      expect(after).toContain('new-grant');
      expect(after).not.toContain('revoked');
    } finally { abort.abort(); await reader.cancel().catch(() => {}); }
  });
  async function recoveryTicket() {
    state.getProject('project-a')!.gitRepoUrl = 'https://github.com/test/original.git';
    state.getProject('project-b')!.gitRepoUrl = 'https://github.com/test/other.git';
    state.save();
    const request = await call('POST', '/api/identity-connections', '', { repository: 'git@github.com:test/original.git', agentName: '原设备恢复' });
    expect(request.status).toBe(201);
    const { requestId, pollToken } = request.body;
    const poll = async (suffix = '', method = 'GET') => {
      const response = await fetch(base + `/api/identity-connections/${requestId}${suffix}`, {
        method, headers: { 'X-Poll-Token': pollToken },
      });
      const body = await response.text();
      return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(body) : body };
    };
    const approve = (projectId = 'project-a', userId = memberId) => call('POST', `/api/identity/connections/${requestId}/approve`, owner, { projectId, userId });
    return { requestId, pollToken, poll, approve };
  }

  it('opens a fresh ordinary account with no project access, then hands over only its authorized original project', async () => {
    expect((await call('GET', '/api/projects', member)).body.projects).toHaveLength(0);
    const t = await recoveryTicket();
    expect((await t.poll()).body).toEqual({ status: 'pending' });
    expect((await t.approve()).status).toBe(409);
    await grant(['project-a', 'project-b']);
    expect((await t.approve('project-b')).status).toBe(409);
    expect((await t.approve()).status).toBe(200);
    const result = (await t.poll()).body;
    expect(result).toMatchObject({ status: 'approved', projectId: 'project-a' });
    expect((await credentialCall('GET', '/api/projects/project-a', result.authorizationKey)).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects/project-b', result.authorizationKey)).status).toBe(403);
    expect((await credentialCall('GET', '/api/projects', result.userCredential)).body.projects.map((p: any) => p.id)).toEqual(['project-a']);
    expect((await credentialCall('GET', '/api/identity/whoami', result.userCredential)).body.grants.map((g: any) => g.projectId)).toEqual(['project-a']);
    expect((await credentialCall('POST', '/api/projects', result.userCredential, { name: '不应创建' })).status).toBe(403);
    expect((await credentialCall('POST', '/api/identity/project-credentials', result.userCredential, { projectId: 'project-b' })).status).toBe(403);
    expect((await credentialCall('POST', '/api/projects/project-b/access-requests', result.userCredential, {})).status).toBe(401);
    const overview = await call('GET', '/api/identity/connections');
    expect(JSON.stringify(overview.body)).not.toMatch(/pollToken|ciphertext|authorizationKey|userCredential/);
    expect((await call('GET', '/api/identity/connections', member)).status).toBe(403);
    expect((await credentialCall('GET', '/api/identity/connections', result.authorizationKey)).status).toBe(403);
  });

  it.each(['flush', 'save-and-compensation'] as const)('keeps approved recovery retryable and failed credentials revoked after %s fails', async failure => {
    await grant(['project-a']); const t = await recoveryTicket(); await t.approve();
    if (failure === 'flush') vi.spyOn(state, 'flush').mockRejectedValueOnce(new Error('fake delivery flush failure'));
    else {
      const fail = () => { throw new Error('fake delivery save failure'); };
      vi.spyOn(state, 'save').mockImplementationOnce(fail).mockImplementationOnce(fail);
    }
    expect((await t.poll()).status).toBe(500);
    const request = state.getIdentityConnections().find(r => r.id === t.requestId)!;
    expect(request.status).toBe('approved');
    expect(request.userCredentialId).toBeUndefined(); expect(request.projectCredentialId).toBeUndefined();
    expect(request.envelope).toBeUndefined();
    expect(state.getUserCredentials().every(c => Boolean(c.revokedAt))).toBe(true);
    expect(state.getAgentKeys('project-a').every(k => Boolean(k.revokedAt))).toBe(true);
    const retry = await t.poll();
    expect(retry.status).toBe(200); expect(retry.body.status).toBe('approved');
    expect(state.getUserCredentials().filter(c => !c.revokedAt)).toHaveLength(1);
    expect(state.getAgentKeys('project-a').filter(k => !k.revokedAt)).toHaveLength(1);
    expect((await credentialCall('GET', '/api/projects/project-a', retry.body.authorizationKey)).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects/project-b', retry.body.authorizationKey)).status).toBe(403);
    await state.flush(); const restored = new StateService(path.join(dir, 'state.json'), dir); restored.load();
    expect(restored.getIdentityConnections().find(r => r.id === t.requestId)?.status).toBe('approved');
    expect(restored.getUserCredentials().filter(c => !c.revokedAt)).toHaveLength(1);
  });

  it('replays only the same encrypted credential pair until acknowledgement, with no plaintext or decryption key in saved state', async () => {
    await grant(['project-a']); const t = await recoveryTicket(); await t.approve();
    const first = (await t.poll()).body; const again = (await t.poll()).body;
    expect(again).toEqual(first);
    const r = state.getIdentityConnections().find(r => r.id === t.requestId)!;
    const saved = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    expect(saved).not.toContain(first.userCredential); expect(saved).not.toContain(first.authorizationKey); expect(saved).not.toContain(t.pollToken);
    const e = r.envelope!;
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(r.pollTokenHash, 'hex'), Buffer.from(e.iv, 'hex'));
    decipher.setAAD(Buffer.from(r.id)); decipher.setAuthTag(Buffer.from(e.tag, 'hex'));
    expect(() => Buffer.concat([decipher.update(Buffer.from(e.ciphertext, 'hex')), decipher.final()])).toThrow();
    const restored = new StateService(path.join(dir, 'state.json'), dir); restored.load();
    expect(restored.getIdentityConnections().find(r => r.id === t.requestId)?.envelope).toEqual(e);
    expect(resolveUserCredential(restored, first.userCredential)?.principalId).toBe(humanPrincipalId(memberId));
    expect((await t.poll('/ack', 'POST')).body.delivered).toBe(true);
    expect((await t.poll()).body.status).toBe('delivered');
    expect(r.envelope).toBeUndefined();
    expect(state.getUserCredentials().filter(c => c.principalId === humanPrincipalId(memberId))).toHaveLength(1);
  });

  it('cannot resurrect the encrypted envelope or issue a second pair when ACK races a retry poll', async () => {
    await grant(['project-a']); const t = await recoveryTicket(); await t.approve(); await t.poll();
    const original = store.findUserById.bind(store);
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(store, 'findUserById').mockImplementationOnce(async id => { entered(); await gate; return original(id); });
    const pending = t.poll(); await waiting;
    expect((await t.poll('/ack', 'POST')).body.delivered).toBe(true);
    release(); expect((await pending).body.status).toBe('delivered');
    expect(state.getUserCredentials()).toHaveLength(1); expect(state.getAgentKeys('project-a')).toHaveLength(1);
    expect(state.getIdentityConnections().find(r => r.id === t.requestId)?.envelope).toBeUndefined();
  });

  it('rechecks account and complete project withdrawal before approving and delivering a recovery', async () => {
    await grant(['project-a']); const t = await recoveryTicket(); await t.approve();
    await setMemberStatus('disabled');
    expect((await t.poll()).body.status).toBe('blocked'); expect(state.getUserCredentials()).toHaveLength(0);
    await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' }); await grant([]);
    expect((await t.poll()).body.status).toBe('blocked'); expect(state.getAgentKeys('project-a')).toHaveLength(0);
    await grant(['project-a']); const first = (await t.poll()).body;
    expect((await setMemberStatus('disabled')).status).toBe(201);
    expect((await t.poll()).body.status).toBe('blocked');
    await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    expect((await t.poll()).body.authorizationKey).toBe(first.authorizationKey);
  });

  it('limits self-confirmed and refreshed CLI credentials to the member view of their original project', async () => {
    state.getProject('project-a')!.gitRepoUrl = 'https://github.com/test/original.git';
    state.getProject('project-a')!.customEnv = { API_TOKEN: 'member-project-fixture-secret' };
    expect((await grant(['project-a', 'project-b'])).status).toBe(200);
    const request = await call('POST', '/api/identity-connections', '', {
      repository: 'https://github.com/test/original.git', selfService: true, expectedAccountId: memberId,
    });
    expect(request.status).toBe(201);
    const { requestId, confirmationCode, pollToken } = request.body;
    const approval = JSON.stringify({ code: confirmationCode, accountId: memberId, projectId: 'project-a', approve: true });
    const approved = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(base + `/api/identity/connections/${requestId}/self-confirm`, {
        method: 'POST',
        headers: { Cookie: member, Origin: 'https://localhost', Host: 'localhost', 'Content-Type': 'application/json' },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(approval);
    });
    expect(approved).toBe(200);
    const poll = await fetch(base + `/api/identity-connections/${requestId}`, {
      headers: { 'x-poll-token': pollToken },
    });
    expect(poll.status).toBe(200);
    const { authorizationKey, userCredential } = await poll.json();

    // Run the shipped CLI against the actual HTTP routes from two isolated Git workspaces.
    // Only the synthetic account's private device index is shared between them.
    const home = path.join(dir, 'device-home');
    fs.mkdirSync(path.join(home, '.cds'), { recursive: true, mode: 0o700 });
    const source = { credential: userCredential, principalId: humanPrincipalId(memberId), origin: base, projectId: 'project-a' };
    fs.writeFileSync(path.join(home, '.cds/user-credentials.json'), JSON.stringify({
      version: 1, hosts: { [new URL(base).host]: source },
      devices: [{ ...source, repository: 'github.com/test/original', projectKey: authorizationKey }],
    }), { mode: 0o600 });
    const restore = async (folder: string) => {
      const cwd = path.join(dir, folder);
      execFileSync('git', ['init', '-q', cwd]);
      execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@github.com:test/original.git']);
      const result = await new Promise<{ ok: boolean; data?: { reused?: boolean }; reason?: string }>((resolve, reject) => {
        execFile('python3', [path.resolve('../.claude/skills/cds/cli/cdscli.py'), 'connect', '--host', base, '--recover'], {
          cwd, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CDSCLI_NO_AUTO_UPDATE: '1', PYTHONUTF8: '1' },
          timeout: 12_000,
        }, (_, out, err) => {
          if (!out || [authorizationKey, userCredential].some(value => (out + err).includes(value))) {
            reject(new Error('Missing or unsafe device reply')); return;
          }
          try { resolve(JSON.parse(out)); } catch { reject(new Error('Invalid device reply')); }
        });
      });
      const file = path.join(cwd, '.cds/credentials.json');
      if (result.ok) {
        const bound = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(bound.projectId).toBe('project-a');
        expect(bound.projectKey === authorizationKey).toBe(true);
        execFileSync('git', ['-C', cwd, 'check-ignore', '-q', '.cds/credentials.json']);
      } else expect(fs.existsSync(file)).toBe(false);
      return result;
    };
    const keyCount = state.getAgentKeys('project-a').length;
    const ticketCount = state.getIdentityConnections().length;
    for (const folder of ['checkout-one', 'checkout-two']) {
      expect(await restore(folder)).toMatchObject({ ok: true, data: { reused: true } });
    }
    expect(state.getAgentKeys('project-a')).toHaveLength(keyCount);
    expect(state.getIdentityConnections()).toHaveLength(ticketCount);
    for (const path of ['/api/projects', '/api/projects?view=cards', '/api/projects?view=branch-switcher']) {
      const visible = await credentialCall('GET', path, userCredential);
      expect(visible.status).toBe(200);
      expect(visible.body.projects.map((project: { id: string }) => project.id)).toEqual(['project-a']);
      expect(visible.body.projects[0].customEnv).toBeUndefined();
    }
    const renewed = await credentialCall('POST', '/api/identity/project-credentials', userCredential, { projectId: 'project-a' });
    expect(renewed.status).toBe(201);
    expect((await credentialCall('POST', '/api/identity/project-credentials', userCredential, { projectId: 'project-b' })).status).toBe(403);

    for (const key of [authorizationKey, renewed.body.plaintext]) {
      const projects = await credentialCall('GET', '/api/projects', key);
      expect(projects.status).toBe(200);
      expect(projects.body.projects.map((project: { id: string }) => project.id)).toEqual(['project-a']);
      expect(JSON.stringify(projects.body)).not.toContain('member-project-fixture-secret');
      const detail = await credentialCall('GET', '/api/projects/project-a', key);
      expect(detail.status).toBe(200);
      expect(detail.body.customEnv).toBeUndefined();
      expect(await credentialCall('GET', '/api/projects/project-a/access-status?include=project-principal', key))
        .toMatchObject({ status: 200, body: { principalId: humanPrincipalId(memberId) } });
      expect((await credentialCall('GET', '/api/credentials/self-check', key)).status).toBe(200);
      expect((await credentialCall('GET', '/api/branches/branch-project-a', key)).status).toBe(200);
      expect((await credentialCall('GET', '/api/branches/branch-project-b', key)).status).toBe(403);
      expect((await credentialCall('POST', '/api/branches/branch-project-a/container-exec', key)).status).toBe(403);
      expect((await credentialCall('POST', '/api/branches/branch-project-a/container-logs?unmask=1', key)).status).toBe(403);
      expect((await credentialCall('GET', '/api/projects/project-a/agent-keys', key)).status).toBe(403);
      expect((await credentialCall('PATCH', '/api/projects/project-a', key, { name: 'not authorized' })).status).toBe(403);
    }
    expect((await grant(['project-b'])).status).toBe(200);
    expect((await credentialCall('GET', '/api/projects/project-a', authorizationKey)).status).toBe(401);
    expect((await credentialCall('GET', '/api/projects/project-a', renewed.body.plaintext)).status).toBe(401);
    expect((await restore('after-revocation')).ok).toBe(false);
    expect(state.getIdentityConnections()).toHaveLength(ticketCount);
    expect(state.getAgentKeys('project-a')).toHaveLength(keyCount + 1);
  }, 45_000);

  it('rejects unknown poll tickets, expired requests, approval replay and approval by a member', async () => {
    await grant(['project-a']); const t = await recoveryTicket();
    expect((await call('GET', `/api/identity-connections/${t.requestId}`, '')).status).toBe(403);
    expect((await call('POST', `/api/identity/connections/${t.requestId}/approve`, member, { projectId: 'project-a', userId: memberId })).status).toBe(403);
    await t.approve(); expect((await t.approve()).status).toBe(409);
    state.getIdentityConnections().find(r => r.id === t.requestId)!.expiresAt = new Date(0).toISOString();
    expect((await t.poll()).status).toBe(410);
  });

  it.each(['permanent', 'finite'] as const)('preserves a claimed legacy key original %s expiry without issuing another credential', async expiry => {
    await grant(['project-a']);
    const plain = 'cdsp_projecta_claim-expiry';
    const expiresAt = expiry === 'finite' ? new Date(Date.now() + 60 * 86_400_000).toISOString() : undefined;
    const original = { id: 'legacy-expiry', hash: createHash('sha256').update(plain).digest('hex'), scope: 'rw' as const,
      label: '原期限', createdAt: '2020-01-01T00:00:00.000Z', ...(expiresAt ? { expiresAt } : {}) };
    state.addAgentKey('project-a', { ...original });
    expect((await call('POST', '/api/identity/legacy-credentials/project-a/legacy-expiry/claim', owner, { userId: memberId })).status).toBe(200);
    const claimed = state.getAgentKeys('project-a').find(k => k.id === original.id)!;
    expect(claimed.expiresAt).toBe(expiresAt); expect(claimed).toMatchObject(original);
    expect(state.getUserCredentials()).toHaveLength(0); expect(state.getAgentKeys('project-a')).toHaveLength(1);
    await state.flush(); const restored = new StateService(path.join(dir, 'state.json'), dir); restored.load();
    expect(restored.getAgentKeys('project-a')[0].expiresAt).toBe(expiresAt);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000);
    expect(restored.findAgentKeyForAuth(plain)).toEqual({ projectId: 'project-a', keyId: original.id });
  });

  it('binds only an explicitly selected unclaimed key, preserving scope, and account/project gates follow the claimed identity', async () => {
    await grant(['project-a']); const plain = 'cdsp_projecta_only-this-unclaimed';
    state.addAgentKey('project-a', { id: 'legacy-one', hash: createHash('sha256').update(plain).digest('hex'), scope: 'rw', label: '仅本次测试', createdAt: new Date().toISOString() });
    state.addAgentKey('project-a', { id: 'legacy-other', hash: createHash('sha256').update('cdsp_other-legacy').digest('hex'), scope: 'rw', label: '其他凭据', createdAt: new Date().toISOString() });
    const claim = () => call('POST', '/api/identity/legacy-credentials/project-a/legacy-one/claim', owner, { userId: memberId });
    expect((await call('POST', '/api/identity/legacy-credentials/project-a/legacy-one/claim', member, { userId: memberId })).status).toBe(403);
    expect((await claim()).status).toBe(200);
    expect(state.getAgentKeys('project-a').find(k => k.id === 'legacy-one')).toMatchObject({ principalId: humanPrincipalId(memberId), scope: 'rw', claimedBy: 'owner' });
    expect(state.getAgentKeys('project-a').find(k => k.id === 'legacy-other')?.principalId).toBeUndefined();
    expect((await claim()).status).toBe(409);
    expect((await credentialCall('GET', '/api/projects/project-a', plain)).status).toBe(200);
    await grant([]); expect((await credentialCall('GET', '/api/projects/project-a', plain)).status).toBe(401);
    await grant(['project-a']); expect((await credentialCall('GET', '/api/projects/project-a', plain)).status).toBe(200);
    await setMemberStatus('disabled');
    expect((await credentialCall('GET', '/api/projects/project-a', plain)).status).toBe(401);
    await call('PATCH', `/api/auth/users/${memberId}`, owner, { status: 'active' });
    state.revokeAgentKey('project-a', 'legacy-one'); expect((await claim()).status).toBe(409);
    expect((await credentialCall('GET', '/api/projects/project-a', plain)).status).toBe(401);
    await state.flush(); const restored = new StateService(path.join(dir, 'state.json'), dir); restored.load();
    expect(restored.getAgentKeys('project-a').find(k => k.id === 'legacy-one')?.claimedBy).toBe('owner');
  });

});
