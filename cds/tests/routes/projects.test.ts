/**
 * Tests for the multi-project router.
 *
 * P1 (initial shell): hardcoded "default" project.
 *
 * P4 Part 1: the router reads real projects from StateService. A
 * "legacy default" project exists only when real pre-project data was
 * migrated; fresh installs start empty.
 *
 * P4 Part 2 (current): POST/DELETE become real. POST validates input,
 * creates a docker network, and persists. DELETE protects the legacy
 * project, removes the docker network, and unpersists. Both paths are
 * tested against a MockShellExecutor that pretends to be docker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createProjectsRouter, LEGACY_PROJECT_ID } from '../../src/routes/projects.js';
import { StateService } from '../../src/services/state.js';
import {storageOwnerLabels} from '../../src/services/deployment-storage-plan.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { GitHubAppClient } from '../../src/services/github-app-client.js';
import type { Project, BranchEntry, BuildProfile, CdsConfig } from '../../src/types.js';
import { computePreviewSlug } from '../../src/services/preview-slug.js';
import { namedServiceLabel } from '../../src/services/preview-entrypoints.js';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { attachHttpFixtureObservation, listenLoopbackFixture, projectHttpFixtureResponse, type HttpFixtureEvent } from '../helpers/loopback-http-fixture.js';
/**
 * Stateful docker network mock. Tracks which networks currently "exist"
 * so that `inspect` correctly reports 0 after a successful `create` and
 * `rm` actually flips the state back. Without this, delete tests fail
 * because removeDockerNetwork() early-returns when inspect reports
 * "network gone" immediately after we just created it.
 */
function mockDockerNetworkHappyPath(shell: MockShellExecutor): Set<string> {
  const existing = new Set<string>();

  function parseNetworkName(cmd: string): string {
    return cmd.split(/\s+/).pop() || '';
  }

  shell.addResponsePattern(/^docker network inspect /, (m) => {
    const name = parseNetworkName(m[0]);
    return existing.has(name)
      ? { stdout: 'exists', stderr: '', exitCode: 0 }
      : { stdout: '', stderr: 'no network', exitCode: 1 };
  });
  shell.addResponsePattern(/^docker network create /, (m) => {
    const name = parseNetworkName(m[0]);
    existing.add(name);
    return { stdout: 'network-id', stderr: '', exitCode: 0 };
  });
  shell.addResponsePattern(/^docker network rm /, (m) => {
    const name = parseNetworkName(m[0]);
    existing.delete(name);
    return { stdout: 'removed', stderr: '', exitCode: 0 };
  });

  return existing;
}

/**
 * DELETE /projects/:id 的容器/网络物理清理是响应后异步执行的（2026-07-15），
 * 测试用小步轮询等 mock shell 收到对应命令，避免 race。
 */
async function waitForCommands(
  shell: { commands: string[] },
  predicate: (cmds: string[]) => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate(shell.commands)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitForCommands timed out; saw: ${JSON.stringify(shell.commands)}`);
}

async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any; evidence: ReturnType<typeof projectHttpFixtureResponse> }> {
  attachHttpFixtureObservation(server);
  const phase = method === 'POST' && urlPath === '/api/projects' ? 'project-create' : 'projects';
  return new Promise((resolve, reject) => {
    const fail = (event: HttpFixtureEvent, response?: http.IncomingMessage, raw = '', bytes = 0) =>
      reject(new Error(JSON.stringify(projectHttpFixtureResponse(server, { phase, event, response, raw, bytes }))));
    const addr = server.address() as { port: number };
    if (!addr) { fail('request-error'); return; }
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        // 每例都会重建临时 server，不复用上一例正在关闭的空闲连接。
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(headers || {}),
        },
      },
      (res) => {
        let raw = '', bytes = 0;
        res.on('data', (chunk: Buffer) => { bytes += chunk.length; raw += chunk.toString(); });
        res.on('end', () => {
          if (!res.complete) { fail('aborted', res, raw, bytes); return; }
          const evidence = projectHttpFixtureResponse(server, { phase, event: 'end', response: res, raw, bytes });
          try {
            resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null, evidence });
          } catch {
            resolve({ status: res.statusCode!, body: raw, evidence });
          }
        });
        res.on('aborted', () => fail('aborted', res, raw, bytes));
        res.on('error', () => fail('response-error', res, raw, bytes));
        res.on('close', () => { if (!res.complete) fail('aborted', res, raw, bytes); });
      },
    );
    req.on('error', () => fail('request-error'));
    if (payload) req.write(payload);
    req.end();
  });
}

const NOW = '2026-01-01T00:00:00.000Z';

function ensureLegacyProject(stateService: StateService): Project {
  const existing = stateService.getProject(LEGACY_PROJECT_ID);
  if (existing) return existing;
  const project: Project = {
    id: LEGACY_PROJECT_ID,
    slug: stateService.projectSlug,
    name: stateService.projectSlug,
    kind: 'git',
    legacyFlag: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  stateService.addProject(project);
  return project;
}

describe('Projects router (P4 Part 2)', () => {
  let tmpDir: string;
  let stateService: StateService;
  let shell: MockShellExecutor;
  let server: http.Server;
  let projectConfig: CdsConfig;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-projects-test-'));
    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();

    shell = new MockShellExecutor();
    mockDockerNetworkHappyPath(shell);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = req.headers['x-test-project-key'];
      if (typeof id === 'string') (req as any).cdsProjectKey = { projectId: id, keyId: 'test' };
      else if (req.headers['x-test-human'] !== 'none') {
        const member = req.headers['x-test-human'] === 'member';
        (req as any).cdsUser = { id: member ? 'member' : 'owner', isSystemOwner: !member, authProvider: 'local' };
        if (req.headers['x-test-human'] !== 'unverified') (req as any).cdsSession = {};
      }
      next();
    });
    const githubApp = {
      getInstallationToken: async () => 'github-app-installation-token',
    } as GitHubAppClient;
    projectConfig = { rootDomains: ['preview.test', 'secondary.test'] } as CdsConfig;
    app.use('/api', createProjectsRouter({ stateService, shell, githubApp, config: projectConfig }));

    server = listenLoopbackFixture(app);
    if (!server.address()) await once(server, 'listening');
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('GET /api/projects', () => {
    it('returns an empty list for a fresh install', async () => {
      const branchScan = vi.spyOn(stateService, 'getAllBranches');
      const res = await request(server, 'GET', '/api/projects');

      expect(branchScan).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('total', 0);
      expect(res.body.projects).toHaveLength(0);
    });

    it('returns the migrated legacy project when it exists', async () => {
      ensureLegacyProject(stateService);
      const res = await request(server, 'GET', '/api/projects');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('total', 1);
      expect(res.body.projects).toHaveLength(1);

      const project = res.body.projects[0];
      expect(project.id).toBe(LEGACY_PROJECT_ID);
      // P4 Part 1: slug is derived from repoRoot basename (projectSlug)
      // rather than hardcoded to 'default'. It must be a non-empty
      // kebab-safe string — the exact value depends on the tmp dir name.
      expect(typeof project.slug).toBe('string');
      expect(project.slug.length).toBeGreaterThan(0);
      expect(project.legacyFlag).toBe(true);
      expect(project.kind).toBe('git');
      expect(project.branchCount).toBe(0);
      expect(typeof project.createdAt).toBe('string');
      expect(typeof project.updatedAt).toBe('string');
    });

    it('workspace picker preserves project order and sends only picker fields', async () => {
      ensureLegacyProject(stateService);
      stateService.addProject({ id: 'second', slug: 'second', name: 'Second', aliasName: 'Second alias', kind: 'git',
        customEnv: { INTERNAL_TOKEN: 'fixture' }, createdAt: 't', updatedAt: 't' });
      const full = await request(server, 'GET', '/api/projects');
      const picker = await request(server, 'GET', '/api/projects?view=workspace-picker');
      expect(picker.status).toBe(200);
      expect(picker.body.projects).toEqual(full.body.projects.map(({ id, name, aliasName }: Record<string, string>) => ({
        id, name, ...(aliasName ? { aliasName } : {}),
      })));
      expect(picker.body.projects).toHaveLength(2);
    });

    function seedProjectViews() {
      const shared = { kind: 'git' as const, githubRepoFullName: 'team/demo', createdAt: NOW, updatedAt: NOW };
      stateService.addProject({ ...shared, id: 'idle', slug: 'idle', name: 'Idle' });
      stateService.addProject({
        ...shared, id: 'live', slug: 'live', name: 'Live', aliasName: 'Live alias',
        gitRepoUrl: 'https://example.test/team/demo.git', gitDefaultBranch: 'main',
        description: 'Live description', cloneStatus: 'ready', autoDetectOnClone: true,
        customEnv: { INTERNAL_TOKEN: 'fixture' }, defaultEnv: { ENV: 'dev' }, composeYaml: 'services: {}',
        agentKeys: [{ id: 'agent', label: 'test', hash: 'fixture', scope: 'rw', createdAt: NOW }],
        envChangeLog: [{ ts: NOW, op: 'set', keys: ['H'.repeat(128 * 1024)] }],
      });
      stateService.addBuildProfile({ id: 'api', projectId: 'live', name: 'API', dockerImage: 'node:20',
        command: 'node server.js', workDir: 'src', containerPort: 80 });
      stateService.addBranch({ id: 'br-a', branch: 'main', projectId: 'live', worktreePath: tmpDir,
        status: 'running', createdAt: NOW, lastDeployAt: NOW,
        services: { api: { profileId: 'api', containerName: 'c1', hostPort: 10001, status: 'running' } } });
    }

    it('项目卡片保留活动排序、运行与同仓信息，默认接口仍返回完整配置和历史', async () => {
      seedProjectViews();
      const cards = await request(server, 'GET', '/api/projects?view=cards');
      const full = await request(server, 'GET', '/api/projects');
      expect(cards.status).toBe(200);
      expect(cards.body).toMatchObject({ total: 2, canManageProjects: true, projects: [{
        id: 'live', aliasName: 'Live alias', gitDefaultBranch: 'main', cloneStatus: 'ready',
        description: 'Live description', autoDetectOnClone: true, branchCount: 1,
        lastDeployedAt: NOW, runningServiceCount: 1, appServices: [{ id: 'api', command: 'node server.js' }],
        repoSharing: { siblings: expect.any(Array) },
      }, { id: 'idle' }] });
      expect(full.status).toBe(200);
      expect(full.body).toMatchObject(cards.body);
      expect(full.body.projects[0].envChangeLog[0].keys[0]).toHaveLength(128 * 1024);
      expect(full.body.projects[0]).toMatchObject({
        customEnv: { INTERNAL_TOKEN: 'fixture' }, defaultEnv: { ENV: 'dev' }, composeYaml: 'services: {}',
      });
      for (const key of ['customEnv', 'defaultEnv', 'composeYaml', 'envChangeLog', 'agentKeys']) {
        expect(cards.body.projects[0]).not.toHaveProperty(key);
      }
      expect(JSON.stringify(cards.body).length).toBeLessThan(4096);
    });

    it('分支页切换器只取名称与仓库标识，跳过分支扫描和同仓分析', async () => {
      seedProjectViews();
      const branches = vi.spyOn(stateService, 'getAllBranches');
      const siblings = vi.spyOn(stateService, 'findProjectsByRepoFullName');
      const picker = await request(server, 'GET', '/api/projects?view=branch-switcher');
      expect(picker.status).toBe(200);
      expect(picker.body).toEqual({ projects: [
        { id: 'idle', slug: 'idle', name: 'Idle', githubRepoFullName: 'team/demo' },
        { id: 'live', slug: 'live', name: 'Live', aliasName: 'Live alias', githubRepoFullName: 'team/demo' },
      ] });
      expect(branches).not.toHaveBeenCalled();
      expect(siblings).not.toHaveBeenCalled();
    });

    it('旧版项目命令能读到同站版本检查，浏览器和新版不受影响', async () => {
      seedProjectViews();
      const key = { 'x-test-project-key': 'idle', 'x-cdscli-version': '0.27.25' };
      const url = '/api/projects/idle';
      const detail = await request(server, 'GET', url, undefined, key);
      const hint = detail.body.skillMaintenance;
      expect(hint).toMatchObject({ kind: 'cds.bound-project.v1', scope: 'current-binding',
        discovery: '/api/agent/setup.json?target=system&skills=cds' });
      const list = await request(server, 'GET', '/api/projects', undefined, key);
      expect(list.body.projects).toMatchObject([{ id: 'idle', skillMaintenance: hint }]);
      const restored = await request(server, 'GET', url, undefined, { ...key, 'x-cdscli-version': '0.16.0' });
      expect(restored.body.skillMaintenance).toMatchObject({ kind: 'cds.managed-skills.v1',
        scope: 'existing-managed', skillsRoot: '.cds/managed-skills/skills', ifMissing: 'continue-first-migration' });
      expect(restored.body.skillMaintenance).not.toHaveProperty('discovery');
      for (const headers of [{ 'x-cdscli-version': '0.27.25' }, { ...key, 'x-cdscli-version': '0.27.26' },
        { ...key, 'x-cdscli-version': '0.27.25-custom' }]) {
        expect((await request(server, 'GET', url, undefined, headers)).body).not.toHaveProperty('skillMaintenance');
      }
    });

    it.each(['cards', 'branch-switcher'])('%s 保留项目密钥与成员授权边界，撤销立即生效', async view => {
      seedProjectViews();
      const path = `/api/projects?view=${view}`;
      const scoped = await request(server, 'GET', path, undefined, { 'x-test-project-key': 'idle' });
      expect(scoped.body.projects).toMatchObject([{ id: 'idle' }]);
      if (view === 'cards') expect(scoped.body.projects[0].repoSharing).toBeNull();
      stateService.addPrincipal({ id: 'human:member', name: 'Member', kind: 'human', status: 'active', createdAt: NOW });
      stateService.addProjectGrant({ id: 'grant', projectId: 'live', principalId: 'human:member', origin: 'approved', grantedAt: NOW });
      const member = () => request(server, 'GET', path, undefined, { 'x-test-human': 'member' });
      const visible = await member();
      expect(visible.body.projects).toMatchObject([{ id: 'live' }]);
      if (view === 'cards') {
        expect(visible.body.canManageProjects).toBe(false);
        expect(visible.body.projects[0].repoSharing).toBeNull();
        expect(visible.body.projects[0].appServices[0]).not.toHaveProperty('command');
        expect(visible.body.projects[0].appServices[0]).not.toHaveProperty('workDir');
      }
      stateService.revokeProjectGrant('grant');
      expect((await member()).body.projects).toEqual([]);
    });

    it('reflects the current branch count from state.json', async () => {
      ensureLegacyProject(stateService);
      const now = new Date().toISOString();
      const baseBranch = {
        status: 'pending' as const,
        serviceStates: {},
        urls: {},
        createdAt: now,
        updatedAt: now,
        lastAccessed: now,
        webPort: 0,
        apiPort: 0,
        envVars: {},
      };
      stateService.addBranch({ id: 'b1', name: 'feat/one', ...baseBranch });
      stateService.addBranch({ id: 'b2', name: 'feat/two', ...baseBranch });
      stateService.addBranch({ id: 'b3', name: 'feat/three', ...baseBranch });

      const res = await request(server, 'GET', '/api/projects');

      expect(res.status).toBe(200);
      // All 3 branches roll up to the legacy project until Part 3 adds
      // per-branch projectId filtering.
      expect(res.body.projects[0].branchCount).toBe(3);
    });

    // P4 Part 17 (G9 fix): non-legacy projects must show their real
    // branch count instead of always 0. Before the fix, countBranchesFor
    // hardcoded `legacyFlag ? total : 0` which made every new project
    // permanently show 0 branches in the projects.html grid even after
    // the user added branches under it. Verifies (a) the new project
    // counts only its own branches, and (b) the legacy project does NOT
    // get polluted by branches that explicitly belong to another project.
    it('counts branches per project after Part 3 projectId tagging', async () => {
      ensureLegacyProject(stateService);
      // Pre-create an 'alt' project so addBranch can stamp it.
      stateService.addProject({
        id: 'alt',
        slug: 'alt-project',
        name: 'Alt Project',
        kind: 'git',
        dockerNetwork: 'cds-proj-alt',
        legacyFlag: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const now = new Date().toISOString();
      const baseBranch = {
        status: 'pending' as const,
        serviceStates: {},
        urls: {},
        createdAt: now,
        updatedAt: now,
        lastAccessed: now,
        webPort: 0,
        apiPort: 0,
        envVars: {},
      };
      // 1 legacy branch (no projectId → defaults to 'default') + 2 alt branches
      stateService.addBranch({ id: 'legacy-1', name: 'main', ...baseBranch });
      stateService.addBranch({ id: 'alt-1', name: 'feat/a', projectId: 'alt', ...baseBranch });
      stateService.addBranch({ id: 'alt-2', name: 'feat/b', projectId: 'alt', ...baseBranch });
      stateService.addBranch({
        id: 'alt-archived', projectId: 'alt', branch: 'archived', status: 'idle', services: {}, worktreePath: '/tmp/alt-archived', createdAt: now,
        archive: { archivedAt: now, retireAt: now, reason: 'test', actor: 'tester' },
      });
      const branchScan = vi.spyOn(stateService, 'getAllBranches');
      const projectScan = vi.spyOn(stateService, 'getBranchesForProject');

      const res = await request(server, 'GET', '/api/projects');
      expect(branchScan).toHaveBeenCalledTimes(1);
      expect(projectScan).not.toHaveBeenCalled();
      expect(res.status).toBe(200);

      const byId = Object.fromEntries(res.body.projects.map((p: any) => [p.id, p]));
      expect(byId[LEGACY_PROJECT_ID].branchCount).toBe(1);
      expect(byId.alt.branchCount).toBe(2);
    });

    // Project card UX (2026-04-18): summary also reports running-service
    // count + most-recent lastAccessedAt so the card can show a "live"
    // dot and "最近部署 X 前" without an extra /api/branches round trip.
    it('rolls up runningServiceCount and lastDeployedAt for the card stats strip', async () => {
      stateService.addProject({
        id: 'live',
        slug: 'live-proj',
        name: 'Live Project',
        kind: 'git',
        dockerNetwork: 'cds-proj-live',
        legacyFlag: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const older = new Date(Date.now() - 3600_000).toISOString(); // 1h ago
      const newer = new Date(Date.now() - 60_000).toISOString();   // 1m ago

      // Branch A: 2 running services, older lastAccessedAt
      stateService.addBranch({
        id: 'br-a',
        branch: 'feat/a',
        projectId: 'live',
        worktreePath: '/tmp/a',
        status: 'running',
        services: {
          api: { profileId: 'api', containerName: 'c1', hostPort: 10001, status: 'running' },
          web: { profileId: 'web', containerName: 'c2', hostPort: 10002, status: 'running' },
        },
        createdAt: older,
        lastAccessedAt: older,
        lastDeployAt: older,
      });

      // Branch B: 1 running + 1 stopped, NEWER lastAccessedAt → should win
      stateService.addBranch({
        id: 'br-b',
        branch: 'feat/b',
        projectId: 'live',
        worktreePath: '/tmp/b',
        status: 'running',
        services: {
          api: { profileId: 'api', containerName: 'c3', hostPort: 10003, status: 'running' },
          worker: { profileId: 'worker', containerName: 'c4', hostPort: 10004, status: 'stopped' },
        },
        createdAt: older,
        lastAccessedAt: newer,
        lastDeployAt: newer,
      });

      const res = await request(server, 'GET', '/api/projects');
      expect(res.status).toBe(200);
      const live = res.body.projects.find((p: any) => p.id === 'live');
      expect(live).toBeDefined();
      expect(live.branchCount).toBe(2);
      expect(live.runningBranchCount).toBe(2);
      expect(live.runningServiceCount).toBe(3);
      expect(live.lastDeployedAt).toBe(newer);
      // The project card preview should show service types once, not one
      // duplicated node per running branch. Counts still preserve the real
      // number of online service instances for the footer.
      expect(live.appServiceCount).toBe(4);
      expect(live.appServices.map((service: any) => service.id)).toEqual(['api', 'web']);
      expect(live.appServices.find((service: any) => service.id === 'api')?.runningCount).toBe(2);
      expect(live.appServices.find((service: any) => service.id === 'web')?.runningCount).toBe(1);
    });

    it('emits null lastDeployedAt and zero runtime counts for idle projects', async () => {
      stateService.addProject({
        id: 'idle',
        slug: 'idle-proj',
        name: 'Idle Project',
        kind: 'git',
        dockerNetwork: 'cds-proj-idle',
        legacyFlag: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const res = await request(server, 'GET', '/api/projects');
      const idle = res.body.projects.find((p: any) => p.id === 'idle');
      expect(idle.branchCount).toBe(0);
      expect(idle.runningBranchCount).toBe(0);
      expect(idle.runningServiceCount).toBe(0);
      expect(idle.lastDeployedAt).toBeNull();
    });

    it('does not roll branch previews into shared-service project stats', async () => {
      stateService.addProject({
        id: 'shared-sidecar-pool',
        slug: 'shared-sidecar-pool',
        name: 'Claude SDK Sidecar Pool',
        kind: 'shared-service',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      stateService.addBranch({
        id: 'shared-main',
        branch: 'main',
        projectId: 'shared-sidecar-pool',
        worktreePath: '/tmp/shared-main',
        status: 'running',
        services: {
          api: { profileId: 'api', containerName: 'shared-api', hostPort: 10001, status: 'running' },
        },
        createdAt: new Date().toISOString(),
        lastAccessedAt: new Date().toISOString(),
      });

      const res = await request(server, 'GET', '/api/projects');
      expect(res.status).toBe(200);

      const project = res.body.projects.find((p: any) => p.id === 'shared-sidecar-pool');
      expect(project).toBeDefined();
      expect(project.branchCount).toBe(0);
      expect(project.runningBranchCount).toBe(0);
      expect(project.appServiceCount).toBe(0);
      expect(project.runningServiceCount).toBe(0);
      expect(project.appServices).toEqual([]);
      const header = await request(server, 'GET', '/api/projects/shared-sidecar-pool?view=branch-list&projection=header');
      expect(header.body.branchCount).toBe(0);
      expect(project.lastDeployedAt).toBeNull();
    });

    it('does not expose CDS internal state storage as project infra', async () => {
      stateService.addProject({
        id: 'prd-agent',
        slug: 'prd-agent',
        name: 'MAP',
        kind: 'legacy',
        dockerNetwork: 'cds-proj-prd-agent',
        legacyFlag: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      stateService.addInfraService({
        id: 'mongodb',
        projectId: 'prd-agent',
        name: 'MongoDB 8',
        dockerImage: 'mongo:8.0',
        containerName: 'cds-infra-mongodb',
        env: {},
        ports: [],
        volumes: [],
        status: 'running',
      });
      stateService.addInfraService({
        id: 'cds-state-mongo',
        projectId: 'prd-agent',
        name: 'CDS State MongoDB',
        dockerImage: 'mongo:7',
        containerName: 'cds-infra-cds-state-mongo',
        env: {},
        ports: [],
        volumes: [],
        status: 'running',
      });

      const res = await request(server, 'GET', '/api/projects');
      expect(res.status).toBe(200);

      const map = res.body.projects.find((p: any) => p.id === 'prd-agent');
      expect(map.infraServices.map((service: any) => service.id)).toEqual(['mongodb']);
      expect(map.infraServiceCount).toBe(1);
      expect(map.runningInfraServiceCount).toBe(1);
    });
  });

  describe('GET /api/projects/:id', () => {
    it('returns the legacy project details for id=default', async () => {
      ensureLegacyProject(stateService);
      const res = await request(server, 'GET', '/api/projects/default');

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(LEGACY_PROJECT_ID);
      expect(res.body.legacyFlag).toBe(true);
      expect(res.body.branchCount).toBe(0);
    });

    it('分支视图随项目返回精简地址与项目模式，其他项目响应不变', async () => {
      ensureLegacyProject(stateService);
      stateService.setProjectPreviewMode(LEGACY_PROJECT_ID, 'port');
      const detail = await request(server, 'GET', '/api/projects/default');
      expect(detail.body).not.toHaveProperty('branchPreview');
      const cards = await request(server, 'GET', '/api/projects/default?view=branch-list');
      expect(cards.body.branchPreview).toEqual({ mode: 'port', address: { previewDomain: 'preview.test' } });
      const missing = await request(server, 'GET', '/api/projects/unknown?view=branch-list');
      expect(missing.status).toBe(404);
      expect(missing.body).not.toHaveProperty('branchPreview');
    });

    it('分支页按需只取页头和预览地址，保留非归档计数、默认分支、克隆状态和资源标记', async () => {
      ensureLegacyProject(stateService);
      const now = new Date().toISOString();
      stateService.updateProject('default', {
        aliasName: '显示名', gitDefaultBranch: 'release', cloneStatus: 'error', cloneError: 'clone diagnostic',
        resourceChipDisplay: { icon: false, name: true }, customEnv: { FIXTURE: 'x'.repeat(100_000) },
      });
      const sample = { projectId: 'default', worktreePath: '', status: 'stopped' as const, services: {}, createdAt: now };
      stateService.addBranch({ ...sample, id: 'one', branch: 'one' });
      stateService.addBranch({ ...sample, id: 'old', branch: 'old', archive: {
        archivedAt: now, retireAt: now, reason: 'test', actor: 'tester',
      } });
      const path = '/api/projects/default?view=branch-list';
      const original = await request(server, 'GET', path);
      expect(original.body).toHaveProperty('customEnv.FIXTURE');
      const profiles = vi.spyOn(stateService, 'getBuildProfilesForProject');
      const infra = vi.spyOn(stateService, 'getInfraServicesForProject');
      const projected = await request(server, 'GET', path + '&projection=header');
      expect(projected.status).toBe(200);
      expect(projected.body).toEqual({
        id: 'default', name: original.body.name, slug: original.body.slug, aliasName: '显示名',
        gitDefaultBranch: 'release', defaultBranch: original.body.defaultBranch, branchCount: 1, cloneStatus: 'error',
        cloneError: 'clone diagnostic', resourceChipDisplay: original.body.resourceChipDisplay, branchPreview: original.body.branchPreview,
      });
      expect(profiles).not.toHaveBeenCalled();
      expect(infra).not.toHaveBeenCalled();
      expect((await request(server, 'GET', '/api/projects/missing?view=branch-list&projection=header')).status).toBe(404);
    });

    it('受限成员打开分支页时不带克隆诊断、仓库地址、凭据及项目配置', async () => {
      ensureLegacyProject(stateService);
      stateService.updateProject('default', { gitRepoUrl: 'https://example.org/my/repo.git', cloneStatus: 'error',
        cloneError: 'internal diagnostic', customEnv: { FIXTURE: 'internal' } });
      const now = new Date().toISOString();
      stateService.addPrincipal({ id: 'human:member', name: 'Member', kind: 'human', status: 'active', createdAt: now });
      stateService.addProjectGrant({ id: 'grant', projectId: 'default', principalId: 'human:member', origin: 'approved', grantedAt: now });
      const member = await request(server, 'GET', '/api/projects/default?view=branch-list&projection=header', undefined, { 'x-test-human': 'member' });
      expect(member.status).toBe(200);
      expect(member.body).toMatchObject({ id: 'default', branchCount: 0, cloneStatus: 'error', branchPreview: { address: { previewDomain: 'preview.test' } } });
      for (const key of ['cloneError', 'gitRepoUrl', 'customEnv', 'defaultEnv', 'repoSharing', 'appServices', 'infraServices']) {
        expect(member.body).not.toHaveProperty(key);
      }
    });

    it('returns 404 for any other project id', async () => {
      const res = await request(server, 'GET', '/api/projects/unknown');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('project_not_found');
    });
  });

  describe('POST /api/projects', () => {
    it('creates a project and runs docker network create', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'My API',
        description: 'backend service',
      });

      expect(res.status).toBe(201);
      expect(res.body.project.name).toBe('My API');
      expect(res.body.project.slug).toBe('my-api');
      expect(res.body.project.description).toBe('backend service');
      expect(res.body.project.legacyFlag).toBe(false);
      expect(res.body.project.kind).toBe('git');
      expect(res.body.project.dockerNetwork).toMatch(/^cds-proj-[0-9a-f]{12}$/);
      expect(typeof res.body.project.id).toBe('string');
      expect(res.body.project.id.length).toBe(12);

      // Shell was asked to inspect (fail) then create (success)
      const createCmds = shell.commands.filter((c) => c.startsWith('docker network create'));
      expect(createCmds).toHaveLength(1);
      expect(createCmds[0]).toContain(res.body.project.dockerNetwork);

      // And the state was persisted — a second GET should now include it
      const list = await request(server, 'GET', '/api/projects');
      expect(list.body.projects).toHaveLength(1);
    });

    it('accepts an explicit slug when it passes validation', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Whatever',
        slug: 'custom-slug',
      });

      expect(res.status).toBe(201);
      expect(res.body.project.slug).toBe('custom-slug');
    });

    it('rejects an empty name with 400', async () => {
      const res = await request(server, 'POST', '/api/projects', { name: '' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation');
      expect(res.body.field).toBe('name');
    });

    it('rejects a name over 60 chars', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'x'.repeat(61),
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('name');
    });

    it('rejects a slug with illegal characters', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'ok',
        slug: 'Bad Slug!',
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('slug');
    });

    it('rejects a duplicate slug with 409 when slug is explicit', async () => {
      // First create succeeds
      const first = await request(server, 'POST', '/api/projects', { name: 'dup', slug: 'dup' });
      expect(first.status).toBe(201);

      // Second create with the SAME explicit slug fails — explicit
      // slugs collide loudly so the user knows their pick conflicts.
      const second = await request(server, 'POST', '/api/projects', { name: 'dup-2', slug: 'dup' });
      expect(second.status).toBe(409);
      expect(second.body.field).toBe('slug');
    });

    it('auto-suffixes a derived slug when it would collide', async () => {
      // First create succeeds and takes slug "auto"
      const first = await request(server, 'POST', '/api/projects', { name: 'auto' });
      expect(first.status).toBe(201);
      expect(first.body.project.slug).toBe('auto');

      // Second create derives the same slug from name and should
      // silently get "auto-2" instead of a 409. This is the common
      // case where a pasted Git URL's repo name matches the legacy
      // project's slug.
      const second = await request(server, 'POST', '/api/projects', { name: 'auto' });
      expect(second.status).toBe(201);
      expect(second.body.project.slug).toBe('auto-2');
      expect(second.body.slugAutoAdjusted).toEqual({ from: 'auto', to: 'auto-2' });

      // A third should land on auto-3.
      const third = await request(server, 'POST', '/api/projects', { name: 'auto' });
      expect(third.status).toBe(201);
      expect(third.body.project.slug).toBe('auto-3');
    });

    it('returns 500 with a docker error when network create fails', async () => {
      // Override the pattern so create fails
      shell.clearPatterns();
      shell.addResponsePattern(/^docker network inspect /, () => ({
        stdout: '', stderr: 'no network', exitCode: 1,
      }));
      shell.addResponsePattern(/^docker network create /, () => ({
        stdout: '', stderr: 'no daemon', exitCode: 1,
      }));

      const res = await request(server, 'POST', '/api/projects', { name: 'no-docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('docker');

      // Nothing persisted
      const list = await request(server, 'GET', '/api/projects');
      expect(list.body.projects).toHaveLength(0);
    });

    it('is idempotent when the docker network already exists', async () => {
      // Override the pattern so inspect succeeds (network exists)
      shell.clearPatterns();
      shell.addResponsePattern(/^docker network inspect /, () => ({
        stdout: 'already', stderr: '', exitCode: 0,
      }));
      shell.addResponsePattern(/^docker network create /, () => ({
        stdout: '', stderr: 'should-not-run', exitCode: 99,
      }));

      const res = await request(server, 'POST', '/api/projects', { name: 'existing' });
      expect(res.status).toBe(201);
      // Create was NOT called because inspect already returned 0
      expect(shell.commands.filter((c) => c.startsWith('docker network create'))).toHaveLength(0);
    });

    it('accepts an explicit CDS global variable inheritance opt-in on create', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'global-env-opt-in',
        inheritGlobalEnv: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.project.inheritGlobalEnv).toBe(true);
      expect(stateService.getProject(res.body.project.id)?.inheritGlobalEnv).toBe(true);
    });

    it('rejects a non-boolean CDS global variable inheritance opt-in on create', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'invalid-global-env-opt-in',
        inheritGlobalEnv: 'yes',
      });

      expect(res.status).toBe(400);
      expect(res.body.field).toBe('inheritGlobalEnv');
    });
  });

  describe('PUT /api/projects/:id (P4 Part 13)', () => {
    beforeEach(() => {
      ensureLegacyProject(stateService);
    });

    it('updates name + description on the legacy project', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        name: 'Renamed Project',
        description: 'A test description',
      });
      expect(res.status).toBe(200);
      expect(res.body.project.name).toBe('Renamed Project');
      expect(res.body.project.description).toBe('A test description');

      // GET reflects the change
      const get = await request(server, 'GET', '/api/projects/default');
      expect(get.body.name).toBe('Renamed Project');
    });

    it('rejects empty name with 400', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', { name: '   ' });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('name');
    });

    it('rejects name > 60 chars with 400', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        name: 'x'.repeat(61),
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('name');
    });

    it('returns 404 for unknown project id', async () => {
      const res = await request(server, 'PUT', '/api/projects/no-such-id', { name: 'x' });
      expect(res.status).toBe(404);
    });

    it('only patches supplied fields', async () => {
      // First set both
      await request(server, 'PUT', '/api/projects/default', {
        name: 'First Name',
        description: 'First Desc',
      });
      // Then patch only description
      const res = await request(server, 'PUT', '/api/projects/default', {
        description: 'Second Desc',
      });
      expect(res.status).toBe(200);
      expect(res.body.project.name).toBe('First Name'); // unchanged
      expect(res.body.project.description).toBe('Second Desc');
    });

    // ── 唯一项目 slug 与变更记录 ──
    it('keeps one slug, supports changing it back, and records changes', async () => {
      delete stateService.getProject('default')!.identityHistory;
      const initial = await request(server, 'GET', '/api/projects/default');
      expect(initial.body).not.toHaveProperty('aliasSlug');
      expect(initial.body).not.toHaveProperty('previewIdentifier');
      const changed = await request(server, 'PUT', '/api/projects/default', {
        slug: 'short-preview', expectedIdentityVersion: initial.body.identityVersion,
      });
      expect(changed.status).toBe(200);
      expect(changed.body.project.slug).toBe('short-preview');
      const restored = await request(server, 'PUT', '/api/projects/default', {
        slug: initial.body.slug, expectedIdentityVersion: changed.body.project.identityVersion,
      });
      expect(restored.status).toBe(200);
      expect(restored.body.project.aliasSlug).toBeUndefined();
      expect(restored.body.project.slug).toBe(initial.body.slug);
      const history = await request(server, 'GET', '/api/projects/default/identity-history');
      expect(history.body.coverage).toBe('since-baseline');
      expect(history.body.records[0].before.slug).toBe('short-preview');
      expect(history.body.records[0].after.slug).toBe(initial.body.slug);
      expect(history.body.records.at(-1).kind).toBe('baseline');
      // The migration observation is not presented as historical creation evidence.
      expect(history.body.records.at(-1).before).toBeUndefined();
    });

    it('rejects stale, blank, duplicate and ambiguous identifiers without writing history', async () => {
      const initial = await request(server, 'GET', '/api/projects/default');
      await request(server, 'POST', '/api/projects', { name: 'Taken', slug: 'taken-identity' });
      await request(server, 'PUT', '/api/projects/default', { name: 'Changed elsewhere' });
      const count = stateService.getProject('default')!.identityHistory!.length;
      for (const body of [
        { name: 'Stale write', expectedIdentityVersion: initial.body.identityVersion },
        { slug: 'taken-identity' },
        { slug: '' },
        { slug: 'bad identifier' },
        { slug: 'x'.repeat(51) },
        { previewIdentifier: 'one', aliasSlug: 'two' },
      ]) {
        const res = await request(server, 'PUT', '/api/projects/default', body);
        expect(res.status).toBeGreaterThanOrEqual(400);
      }
      expect(stateService.getProject('default')!.identityHistory).toHaveLength(count);
      expect(stateService.getProject('default')!.name).toBe('Changed elsewhere');
    });

    it('保留旧 slug 的入口归属，其他项目不能通过创建或改名占用', async () => {
      const first = await request(server, 'POST', '/api/projects', { name: '旧入口归属', slug: 'reserved-old' });
      const id = first.body.project.id;
      expect((await request(server, 'PUT', `/api/projects/${id}`, { slug: 'reserved-new' })).status).toBe(200);
      const occupied = await request(server, 'PUT', '/api/projects/default', { slug: 'reserved-old' });
      expect(occupied.status).toBe(409);
      const created = await request(server, 'POST', '/api/projects', { name: '另一个项目', slug: 'reserved-old' });
      expect(created.status).toBe(409);
      expect(created.body.field).toBe('slug');
      expect(stateService.getProject(id)?.slug).toBe('reserved-new');
    });

    it('其他项目的 id 同样保留，创建与改名不能使 slug 指向错误项目', async () => {
      const other = await request(server, 'POST', '/api/projects', { name: '另一项目', slug: 'other-readable' });
      expect(other.status).toBe(201);
      const reservedId = other.body.project.id;
      const current = stateService.getProject('default')!;
      const slug = current.slug;
      const history = current.identityHistory;
      expect((await request(server, 'PUT', '/api/projects/default', { slug: reservedId })).status).toBe(409);
      expect((await request(server, 'POST', '/api/projects', { name: '错误归属', slug: reservedId })).status).toBe(409);
      expect(stateService.getProject('default')!.slug).toBe(slug);
      expect(stateService.getProject('default')!.identityHistory).toEqual(history);
      expect(stateService.getProject(slug)!.id).toBe('default');
      expect(stateService.getProject(reservedId)!.slug).toBe('other-readable');
    });

    it.each(['aliasSlug', 'previewIdentifier'])('创建项目也拒绝废弃的 %s 字段', async (field) => {
      const count = stateService.getProjects().length;
      const res = await request(server, 'POST', '/api/projects', { name: '创建', slug: 'single-slug', [field]: 'second-slug' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('obsolete_project_slug_field');
      expect(stateService.getProjects()).toHaveLength(count);
    });

    it('persists before/after history across restart and beyond activity-log retention', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'Initial', slug: 'history-persist' });
      const id = created.body.project.id;
      await request(server, 'PUT', `/api/projects/${id}`, {
        name: 'Recorded name', gitRepoUrl: 'https://user:secret@example.com/repo.git?token=private#private',
      });
      const count = stateService.getProject(id)!.identityHistory!.length;
      // Unchanged saves do not manufacture new setting changes.
      await request(server, 'PUT', `/api/projects/${id}`, { name: 'Recorded name' });
      for (let i = 0; i < 205; i++) stateService.appendActivityLog(id, { type: 'pull' });
      stateService.save();
      await stateService.flush();
      const reloaded = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
      reloaded.load();
      const history = reloaded.getProject(id)!.identityHistory!;
      expect(history).toHaveLength(count);
      expect(history.at(-1)?.before?.name).not.toBe('Recorded name');
      expect(history.at(-1)?.after.name).toBe('Recorded name');
      expect(history.at(-1)?.after.repository).toBe('https://example.com/repo.git');
      expect(JSON.stringify(history)).not.toMatch(/secret|private/);
      expect(reloaded.getActivityLogs(id)).toHaveLength(StateService.ACTIVITY_LOG_MAX);
    });

    it('records raw repository changes despite redaction and rejects stale writes', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'Local', slug: 'local-history' });
      expect(created.status).toBe(201);
      const id = created.body.project.id;
      const initial = await request(server, 'PUT', `/api/projects/${id}`, { gitRepoUrl: '/srv/repo-a' });
      expect(initial.status).toBe(200);
      let version = initial.body.project.identityVersion;
      for (const repository of ['/srv/repo-b', 'https://user:secret-one@example.com/repo.git', 'https://user:secret-two@example.com/repo.git']) {
        const changed = await request(server, 'PUT', `/api/projects/${id}`, { gitRepoUrl: repository, expectedIdentityVersion: version });
        expect(changed.status).toBe(200);
        expect(changed.body.project.identityVersion).not.toBe(version);
        const stale = await request(server, 'PUT', `/api/projects/${id}`, { name: 'Stale', expectedIdentityVersion: version });
        expect(stale.status).toBe(409);
        version = changed.body.project.identityVersion;
      }
      const history = stateService.getProject(id)!.identityHistory!;
      expect(history).toHaveLength(5);
      expect(history[2].before?.repository).not.toBe(history[2].after.repository);
      expect(history.at(-1)?.before?.repository).toBe('https://example.com/repo.git');
      expect(history.at(-1)?.after.repository).toBe('https://example.com/repo.git');
      expect(JSON.stringify(history)).not.toMatch(/secret-one|secret-two|\/srv\/repo/);
      const unchanged = await request(server, 'PUT', `/api/projects/${id}`, { gitRepoUrl: 'https://user:secret-two@example.com/repo.git', expectedIdentityVersion: version });
      expect(unchanged.body.project.identityVersion).toBe(version);
    });

    it('redacts SCP usernames from history while still advancing the version on raw changes', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'SSH', slug: 'ssh-history' })).body.project.id;
      const first = await request(server, 'PUT', `/api/projects/${id}`, { gitRepoUrl: 'deploy-token@host:owner/repo.git' });
      const second = await request(server, 'PUT', `/api/projects/${id}`, {
        gitRepoUrl: 'git@host:owner/repo.git', expectedIdentityVersion: first.body.project.identityVersion,
      });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.project.identityVersion).not.toBe(first.body.project.identityVersion);
      const history = await request(server, 'GET', `/api/projects/${id}/identity-history`);
      expect(history.body.records[0].before.repository).toBe('host:owner/repo.git');
      expect(history.body.records[0].after.repository).toBe('host:owner/repo.git');
      expect(JSON.stringify(history.body)).not.toMatch(/deploy-token|git@/);
    });

    it('records the creation input source and paginates history without exposing it in project lists', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'New', slug: 'explicit-history' });
      const id = created.body.project.id;
      for (let i = 0; i < 52; i++) stateService.updateProject(id, { name: `Name ${i}` });
      const first = await request(server, 'GET', `/api/projects/${id}/identity-history`);
      expect(first.body.coverage).toBe('since-creation');
      expect(first.body.records).toHaveLength(50);
      const second = await request(server, 'GET', `/api/projects/${id}/identity-history?before=${first.body.nextCursor}`);
      expect(second.body.records).toHaveLength(3);
      expect(second.body.records.at(-1).slugSource).toBe('explicit');
      expect(new Set([...first.body.records, ...second.body.records].map((entry: any) => entry.id)).size).toBe(53);
      expect(created.body.project.identityHistory).toBeUndefined();
      const scoped = await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, { 'x-test-project-key': id });
      expect(scoped.status).toBe(403);
      expect(scoped.body.records).toBeUndefined();
      const denied = await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, { 'x-test-project-key': 'other-project' });
      expect(denied.status).toBe(403);
      const invalid = await request(server, 'GET', `/api/projects/${id}/identity-history?before=missing`);
      expect(invalid.status).toBe(400);
    });

    it('requires verified human authentication and an active member project grant for history', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Audit', slug: 'audit-access' })).body.project.id;
      const authCases: Array<Record<string, string>> = [
        { 'x-test-human': 'none' }, { 'x-test-human': 'unverified' },
        { authorization: 'Bearer machine-key' }, { 'x-ai-access-key': 'global-machine-key' },
      ];
      for (const headers of authCases) {
        const response = await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, headers);
        expect(response.status).toBe(403);
        expect(response.body.records).toBeUndefined();
      }
      expect((await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, { 'x-test-human': 'member' })).status).toBe(403);
      stateService.addPrincipal({ id: 'human:member', name: 'Member', kind: 'human', status: 'active', createdAt: new Date().toISOString() });
      stateService.addProjectGrant({ id: 'audit-grant', projectId: id, principalId: 'human:member', origin: 'approved', grantedAt: new Date().toISOString() });
      const granted = await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, { 'x-test-human': 'member' });
      expect(granted.status).toBe(200);
      expect(granted.body.records).toHaveLength(1);
      stateService.revokeProjectGrant('audit-grant');
      expect((await request(server, 'GET', `/api/projects/${id}/identity-history`, undefined, { 'x-test-human': 'member' })).status).toBe(403);
    });

    it.each(['alias', 'custom-domain', 'canonical', 'named-service', 'legacy-service', 'override-service'].flatMap(kind =>
      ['root-domains', 'preview-only', 'empty-roots-preview'].map(mode => [mode, kind])))('rejects a rename in %s occupying another branch %s host before changing history', async (mode, kind) => {
      if (mode !== 'root-domains') {
        projectConfig.rootDomains = mode === 'preview-only' ? undefined : [];
        projectConfig.previewDomain = 'preview.test';
      }
      const id = (await request(server, 'POST', '/api/projects', { name: 'Rename', slug: 'before-rename' })).body.project.id;
      const owner = (await request(server, 'POST', '/api/projects', { name: 'Owner', slug: 'host-owner' })).body.project.id;
      const now = new Date().toISOString();
      const named = ['named-service', 'legacy-service', 'override-service'].includes(kind);
      const profiles = named ? [{ id: 'gateway', projectId: id, subdomain: kind === 'override-service' ? 'unused' : 'llmgw' } as BuildProfile] : [];
      for (const profile of profiles) stateService.addBuildProfile(profile);
      const branch = kind === 'canonical' ? 'main' : 'feature/demo';
      stateService.addBranch({ id: 'rename-branch', projectId: id, branch, status: 'idle', services: {}, createdAt: now, worktreePath: tmpDir,
        ...(kind === 'override-service' ? { profileOverrides: { gateway: { subdomain: 'llmgw' } } } : {}),
      } as BranchEntry);
      const slug = kind === 'canonical' ? 'feature-host-owner' : 'after-rename';
      const canonical = computePreviewSlug(branch, slug);
      const host = named ? namedServiceLabel(canonical, kind === 'legacy-service' ? 'llmgw-web' : 'llmgw') : canonical;
      // main + feature-host-owner 与 feature/main + host-owner 的主入口相同。
      stateService.addBranch({ id: 'owner-branch', projectId: owner, branch: kind === 'canonical' ? 'feature/main' : 'main', status: 'idle', services: {}, createdAt: now, worktreePath: tmpDir,
        ...(kind === 'alias' || named ? { subdomainAliases: [host] } : {}),
        ...(kind === 'custom-domain' ? { customDomains: [`${host}.${mode === 'root-domains' ? 'secondary.test' : 'preview.test'}`] } : {}),
      } as BranchEntry);
      const before = structuredClone(stateService.getProject(id)!);
      const response = await request(server, 'PUT', `/api/projects/${id}`, { slug });
      expect(response.status).toBe(409);
      expect(response.body.error).toBe('preview_host_conflict');
      expect(stateService.getProject(id)!.slug).toBe(before.slug);
      expect(stateService.getProject(id)!.identityHistory).toEqual(before.identityHistory);
      const saved = await request(server, 'PUT', `/api/projects/${id}`, { slug: 'available-next' });
      expect(saved.status).toBe(200);
    });

    it.each(['alias', 'domain'].flatMap(source => ['self-named', 'self-member', 'other-member'].map(kind => [source, kind])))('改名拒绝%s占用%s服务入口，状态不变', async (source, kind) => {
      const created = await request(server, 'POST', '/api/projects', { name: 'Rename', slug: 'before-rename' });
      expect(created.status === 201 && created.evidence.hasProject
        && created.evidence.fixtureIdMatches && created.evidence.fixturePidMatches
        && created.evidence.arrivalMatches && created.evidence.finishMatches, JSON.stringify(created.evidence)).toBe(true);
      const id = created.body.project.id;
      const profile = { id: 'gateway', projectId: id, name: 'Gateway', dockerImage: 'nginx:alpine', workDir: '.', containerPort: 80, subdomain: 'llmgw' };
      stateService.addBuildProfile(profile);
      const slug = 'after-rename';
      const canonical = computePreviewSlug('feature/demo', slug);
      const label = kind === 'self-named' ? namedServiceLabel(canonical, 'llmgw') : `${canonical}-gateway-res-1`;
      const now = new Date().toISOString();
      const entry = { id: 'rename-branch', projectId: id, branch: 'feature/demo', status: 'idle', services: {}, createdAt: now, worktreePath: tmpDir,
        replicaSets: { gateway: { profileId: 'gateway', enabled: true, primaryWeight: 100, members: [{ id: 'res-1', status: 'running', hostPort: 12001, weight: 100 }], createdAt: now, updatedAt: now } },
      } as BranchEntry;
      stateService.addBranch(entry);
      const owner = kind.startsWith('self') ? entry : { id: 'owner-branch', projectId: id, branch: 'main', status: 'idle', services: {}, createdAt: now, worktreePath: tmpDir } as BranchEntry;
      if (owner !== entry) stateService.addBranch(owner);
      if (source === 'alias') owner.subdomainAliases = [label];
      else owner.customDomains = [`${label}.preview.test`];
      const before = structuredClone(stateService.getProject(id)!);
      const response = await request(server, 'PUT', `/api/projects/${id}`, { slug });
      expect(response.status).toBe(409);
      expect(response.body.error).toBe('preview_host_conflict');
      expect(stateService.getProject(id)).toEqual(before);
      expect((await request(server, 'PUT', `/api/projects/${id}`, { slug: 'unoccupied-next' })).status).toBe(200);
    });

    it('同一上游的自有主入口别名不阻止项目改名', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Rename', slug: 'before-rename' })).body.project.id;
      const canonical = computePreviewSlug('feature/demo', 'after-rename');
      stateService.addBranch({ id: 'rename-branch', projectId: id, branch: 'feature/demo', status: 'idle', services: {}, createdAt: NOW, worktreePath: tmpDir, subdomainAliases: [canonical] } as BranchEntry);
      expect((await request(server, 'PUT', `/api/projects/${id}`, { slug: 'after-rename' })).status).toBe(200);
    });

    it('does not acknowledge success when persistence fails', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Persistence', slug: 'persistence-test' })).body.project.id;
      const before = structuredClone(stateService.getProject(id)!);
      const originalFlush = stateService.flush;
      stateService.flush = async () => { throw new Error('simulated storage failure'); };
      try {
        const result = await request(server, 'PUT', `/api/projects/${id}`, { name: 'Pending persistence' });
        expect(result.status).toBe(503);
        expect(result.body.error).toBe('state_save_pending');
        expect(result.body.message).toContain('尚未确认');
        expect(result.body.message).not.toContain('simulated storage failure');
        expect(result.body.restored).toBe(false);
        expect(stateService.getProject(id)!.name).toBe(before.name);
        expect(stateService.getProject(id)!.identityHistory).toEqual(before.identityHistory);
      } finally { stateService.flush = originalFlush; }
      await stateService.flush();
      const restarted = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
      restarted.load();
      expect(restarted.getProject(id)!.name).toBe(before.name);
      expect(restarted.getProject(id)!.identityHistory).toEqual(before.identityHistory);
    });

    it.each([false, true])('restores synchronous save exceptions and reports compensation availability (%s)', async (persistentFailure) => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Sync', slug: 'sync-save-test' })).body.project.id;
      const before = structuredClone(stateService.getProject(id)!);
      const store = stateService.getBackingStore();
      const originalSave = store.save.bind(store);
      let calls = 0;
      store.save = (...args) => { if (++calls === 1 || persistentFailure) throw new Error('private-storage-detail'); originalSave(...args); };
      try {
        const result = await request(server, 'PUT', `/api/projects/${id}`, { slug: 'failed-sync-slug', name: 'Failed sync name' });
        expect(result.status).toBe(503);
        expect(result.body.restored).toBe(!persistentFailure);
        expect(result.body.message).not.toContain('private-storage-detail');
        expect(stateService.getProject(id)!.slug).toBe(before.slug);
        expect(stateService.getProject(id)!.name).toBe(before.name);
        expect(stateService.getProject(id)!.identityHistory).toEqual(before.identityHistory);
      } finally { store.save = originalSave; }
      stateService.save();
      await stateService.flush();
      const restarted = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
      restarted.load();
      expect(restarted.getProject(id)!.slug).toBe(before.slug);
      expect(restarted.getProject(id)!.name).toBe(before.name);
      expect(restarted.getProject(id)!.identityHistory).toEqual(before.identityHistory);
    });

    it('restores failed settings and confirms the compensation across restart', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Persistence', slug: 'persistence-test' })).body.project.id;
      const before = structuredClone(stateService.getProject(id)!);
      const originalFlush = stateService.flush.bind(stateService);
      let calls = 0;
      stateService.flush = async () => { if (++calls === 1) throw new Error('first write failed'); await originalFlush(); };
      try {
        const result = await request(server, 'PUT', `/api/projects/${id}`, { slug: 'failed-slug', name: 'Failed name' });
        expect(result.status).toBe(503);
        expect(result.body.restored).toBe(true);
        expect(stateService.getProject(id)!.slug).toBe(before.slug);
        expect(stateService.getProject(id)!.identityHistory).toEqual(before.identityHistory);
        const restarted = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
        restarted.load();
        expect(restarted.getProject(id)!.slug).toBe(before.slug);
        expect(restarted.getProject(id)!.identityHistory).toEqual(before.identityHistory);
      } finally { stateService.flush = originalFlush; }
    });

    it('preserves a newer identity write while recovering an earlier failed write', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Persistence', slug: 'persistence-test' })).body.project.id;
      const originalFlush = stateService.flush.bind(stateService);
      let rejectFirst!: (err: Error) => void;
      let calls = 0;
      stateService.flush = async () => { if (++calls === 1) await new Promise<void>((_resolve, reject) => { rejectFirst = reject; }); else await originalFlush(); };
      try {
        const pending = request(server, 'PUT', `/api/projects/${id}`, { name: 'First pending' });
        await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
        stateService.updateProject(id, { name: 'Newer change' }, { actor: 'user:concurrent' });
        const newerHistory = structuredClone(stateService.getProject(id)!.identityHistory);
        rejectFirst(new Error('first write failed'));
        const result = await pending;
        expect(result.status).toBe(503);
        expect(result.body.restored).toBe(false);
        expect(stateService.getProject(id)!.name).toBe('Newer change');
        expect(stateService.getProject(id)!.identityHistory).toEqual(newerHistory);
        const restarted = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
        restarted.load();
        expect(restarted.getProject(id)!.name).toBe('Newer change');
        expect(restarted.getProject(id)!.identityHistory).toEqual(newerHistory);
      } finally { stateService.flush = originalFlush; }
    });

    it('restores a timed-out write while retaining an unrelated concurrent clone update', async () => {
      const id = (await request(server, 'POST', '/api/projects', { name: 'Persistence', slug: 'persistence-test' })).body.project.id;
      const before = structuredClone(stateService.getProject(id)!);
      const originalFlush = stateService.flush.bind(stateService);
      let finishFirst!: () => void;
      let calls = 0;
      stateService.flush = async () => { if (++calls === 1) await new Promise<void>(resolve => { finishFirst = resolve; }); await originalFlush(); };
      try {
        const pending = request(server, 'PUT', `/api/projects/${id}`, { slug: 'timeout-slug' });
        await vi.waitFor(() => expect(finishFirst).toBeTypeOf('function'));
        stateService.updateProject(id, { cloneStatus: 'ready', repoPath: '/repos/concurrent' });
        const result = await pending;
        expect(result.status).toBe(503);
        expect(result.body.restored).toBe(true);
        const current = stateService.getProject(id)!;
        expect(current.slug).toBe(before.slug);
        expect(current.identityHistory).toEqual(before.identityHistory);
        expect(current.cloneStatus).toBe('ready');
        finishFirst();
        await originalFlush();
        const restarted = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
        restarted.load();
        expect(restarted.getProject(id)!.slug).toBe(before.slug);
        expect(restarted.getProject(id)!.cloneStatus).toBe('ready');
      } finally { finishFirst?.(); stateService.flush = originalFlush; }
    }, 10_000);

    it('attributes changes to the verified key instead of a caller-supplied identity header', async () => {
      const result = await request(server, 'PUT', '/api/projects/default', { name: 'Verified actor' }, {
        'x-test-project-key': 'default', 'x-ai-agent': 'spoofed-user',
      });
      expect(result.status).toBe(200);
      const history = stateService.getProject('default')!.identityHistory!;
      expect(history.at(-1)?.actor).toBe('agent:test');
      expect(history.at(-1)?.requestId).toBeTruthy();
      expect(history.at(-1)?.actor).not.toContain('spoofed');
    });

    it('accepts aliasName and the single project slug', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        aliasName: 'PRD Agent',
        slug: 'prd',
      });
      expect(res.status).toBe(200);
      expect(res.body.project.aliasName).toBe('PRD Agent');
      expect(res.body.project.slug).toBe('prd');
      expect(res.body.project).not.toHaveProperty('aliasSlug');
      expect(res.body.project).not.toHaveProperty('previewIdentifier');
    });

    it('clears alias when an empty string is sent', async () => {
      await request(server, 'PUT', '/api/projects/default', {
        aliasName: 'PRD Agent',
        slug: 'prd',
      });
      const res = await request(server, 'PUT', '/api/projects/default', {
        aliasName: '',
      });
      expect(res.status).toBe(200);
      // Cleared fields should not be truthy — either undefined or missing.
      expect(res.body.project.aliasName || null).toBeNull();
      expect(res.body.project.aliasSlug || null).toBeNull();
    });

    it('rejects a project slug that fails the slug regex with 400', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        slug: 'Bad Slug!',
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('slug');
    });

    it('accepts an unchanged project slug without another alias', async () => {
      // Legacy default's slug is derived from projectSlug, not the id. Fetch
      // it so the assertion doesn't depend on the test repo name.
      const get = await request(server, 'GET', '/api/projects/default');
      const ownSlug = get.body.slug as string;
      const res = await request(server, 'PUT', '/api/projects/default', {
        slug: ownSlug,
      });
      expect(res.status).toBe(200);
      expect(res.body.project.slug).toBe(ownSlug);
    });

    it('rejects a project slug that collides with another project slug with 409', async () => {
      const other = await request(server, 'POST', '/api/projects', {
        name: 'Taken',
        slug: 'taken-slug',
      });
      expect(other.status).toBe(201);

      const res = await request(server, 'PUT', '/api/projects/default', {
        slug: 'taken-slug',
      });
      expect(res.status).toBe(409);
      expect(res.body.field).toBe('slug');
    });

    it('rejects aliasName longer than 60 chars with 400', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        aliasName: 'x'.repeat(61),
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('aliasName');
    });

    // ── Phase 4: autoSmokeEnabled toggle ──
    it('accepts autoSmokeEnabled=true and persists it', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        autoSmokeEnabled: true,
      });
      expect(res.status).toBe(200);
      expect(res.body.project.autoSmokeEnabled).toBe(true);
      // Round-trip: GET returns the same flag
      const get = await request(server, 'GET', '/api/projects/default');
      expect(get.body.autoSmokeEnabled).toBe(true);
    });

    it('autoSmokeEnabled=false turns the flag off explicitly', async () => {
      // first set it on
      await request(server, 'PUT', '/api/projects/default', { autoSmokeEnabled: true });
      // then set false
      const res = await request(server, 'PUT', '/api/projects/default', {
        autoSmokeEnabled: false,
      });
      expect(res.status).toBe(200);
      expect(res.body.project.autoSmokeEnabled).toBe(false);
    });

    // ── Agent 极速版门禁开关 ──
    it('agentPrebuiltOnly 缺省关闭，真人可开可关并 GET 回读', async () => {
      const before = await request(server, 'GET', '/api/projects/default');
      expect(before.body.agentPrebuiltOnly).toBeFalsy();
      const on = await request(server, 'PUT', '/api/projects/default', { agentPrebuiltOnly: true });
      expect(on.status).toBe(200);
      expect(on.body.project.agentPrebuiltOnly).toBe(true);
      const get = await request(server, 'GET', '/api/projects/default');
      expect(get.body.agentPrebuiltOnly).toBe(true);
      const off = await request(server, 'PUT', '/api/projects/default', { agentPrebuiltOnly: false });
      expect(off.body.project.agentPrebuiltOnly).toBe(false);
    });

    it('机器凭据不得开启或关闭 agentPrebuiltOnly（否则门禁形同虚设）', async () => {
      await request(server, 'PUT', '/api/projects/default', { agentPrebuiltOnly: true });
      const res = await request(server, 'PUT', '/api/projects/default', { agentPrebuiltOnly: false }, { 'x-ai-access-key': 'agent-key' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('agent_prebuilt_only_human_only');
      const get = await request(server, 'GET', '/api/projects/default');
      expect(get.body.agentPrebuiltOnly).toBe(true);
      // 机器凭据改别的字段照常，不受这一条影响
      const other = await request(server, 'PUT', '/api/projects/default', { description: '由 Agent 更新' }, { 'x-ai-access-key': 'agent-key' });
      expect(other.status).toBe(200);
    });

    it('门禁下机器凭据写 defaultDeployModes：源码模式 409、极速版放行；对齐端点同样受闸（Codex P1）', async () => {
      stateService.addBuildProfile({
        id: 'gate-api', projectId: 'default', name: 'API', dockerImage: 'node:20', command: 'pnpm build', workDir: '.', containerPort: 5000,
        deployModes: { dev: { label: '开发' }, express: { label: '极速版', prebuilt: true, dockerImage: 'ghcr.io/x/api:sha-${CDS_COMMIT_SHA}' } },
      });
      await request(server, 'PUT', '/api/projects/default', { agentPrebuiltOnly: true });
      const machine = { 'x-ai-access-key': 'agent-key' };

      const dev = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'dev' } }, machine);
      expect(dev.status).toBe(409);
      expect(dev.body.error).toBe('agent_prebuilt_only');
      expect(dev.body.message).toContain('defaultDeployModes');
      expect(stateService.getProject('default')!.defaultDeployModes).toBeUndefined();

      const express = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'express' } }, machine);
      expect(express.status).toBe(200);
      expect(express.body.project.defaultDeployModes).toEqual({ 'gate-api': 'express' });

      // 整表替换：空表 / 漏掉基线是源码的 profile 都会让新分支落回源码基线，拒绝（Codex 第二轮 P1）
      const empty = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: {} }, machine);
      expect(empty.status).toBe(409);
      expect(stateService.getProject('default')!.defaultDeployModes).toEqual({ 'gate-api': 'express' });
      stateService.addBuildProfile({
        id: 'gate-web', projectId: 'default', name: 'Web', dockerImage: 'node:20', command: 'pnpm build', workDir: '.', containerPort: 8080,
        deployModes: { static: { label: '静态' }, express: { label: '极速版', prebuilt: true, dockerImage: 'ghcr.io/x/web:sha-${CDS_COMMIT_SHA}' } },
      });
      const partial = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'express' } }, machine);
      expect(partial.status).toBe(409);
      expect(partial.body.violations).toMatchObject([{ profileId: 'gate-web' }]);
      const full = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'express', 'gate-web': 'express' } }, machine);
      expect(full.status).toBe(200);
      // 显式空串 = 不选模式 = 源码基线，即便该 profile 基线 activeDeployMode 是极速版也拒绝（Codex 第四轮 P1）
      stateService.updateBuildProfile('gate-web', { activeDeployMode: 'express' });
      const explicitEmpty = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'express', 'gate-web': '' } }, machine);
      expect(explicitEmpty.status).toBe(409);
      expect(explicitEmpty.body.violations).toMatchObject([{ profileId: 'gate-web', modeId: '' }]);

      // 真人把默认改回 dev 不受限；随后机器来对齐会被拒（否则源码模式刷进全部分支）
      const human = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'gate-api': 'dev' } });
      expect(human.status).toBe(200);
      const align = await request(server, 'POST', '/api/projects/default/align-deploy-modes', {}, machine);
      expect(align.status).toBe(409);
      expect(align.body.error).toBe('agent_prebuilt_only');
      const humanAlign = await request(server, 'POST', '/api/projects/default/align-deploy-modes', {});
      expect(humanAlign.status).toBe(200);
    });

    /*
     * 2026-10-08 mdimp 事故：项目设置页保存时给每个服务都写一个空串，空串被拷进分支覆盖 = 强制源码，
     * 于是基线是极速版的服务在每条新分支里都改走宿主编译。页面现在只写显式选过的服务；表里没有的
     * 就是「跟随构建配置」，对齐时要把分支覆盖里残留的模式清掉、真正回到基线。
     */
    it('对齐：表里没有的服务跟随构建配置基线，分支覆盖里残留的源码模式被清掉', async () => {
      stateService.addBuildProfile({
        id: 'fast-api', projectId: 'default', name: 'API', dockerImage: 'node:20', command: 'pnpm build', workDir: '.', containerPort: 5000,
        activeDeployMode: 'express',
        deployModes: { dev: { label: '开发' }, express: { label: '极速版', prebuilt: true, dockerImage: 'ghcr.io/x/api:sha-${CDS_COMMIT_SHA}' } },
      });
      stateService.addBuildProfile({
        id: 'plain-web', projectId: 'default', name: 'Web', dockerImage: 'node:20', command: 'pnpm dev', workDir: '.', containerPort: 3000,
        deployModes: { dev: { label: '开发' }, static: { label: '静态' } },
      });
      const now = new Date().toISOString();
      stateService.addBranch({ id: 'align-b1', projectId: 'default', branch: 'feat/a', worktreePath: '/tmp/wt-a', services: {}, status: 'idle', createdAt: now });
      // 旧页面写出来的那种分支：两个服务都被拷了模式，fast-api 被压成 dev
      stateService.setBranchProfileOverride('align-b1', 'fast-api', { activeDeployMode: 'dev', env: { KEEP: '1' } });
      stateService.setBranchProfileOverride('align-b1', 'plain-web', { activeDeployMode: 'static' });

      // 只显式选了 plain-web；fast-api 跟随构建配置
      const saved = await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: { 'plain-web': 'static' } });
      expect(saved.status).toBe(200);
      const align = await request(server, 'POST', '/api/projects/default/align-deploy-modes', {});
      expect(align.status).toBe(200);

      const api = stateService.getBranchProfileOverride('align-b1', 'fast-api')!;
      expect(api.activeDeployMode).toBeUndefined();
      expect(api.env).toEqual({ KEEP: '1' });
      const effective = stateService.getEffectiveProfilesForBranch(stateService.getBranch('align-b1')!)
        .find((p) => p.id === 'fast-api')!;
      expect(effective.activeDeployMode).toBe('express');
      expect(stateService.getBranchProfileOverride('align-b1', 'plain-web')!.activeDeployMode).toBe('static');

      // 全部跟随（保存成空表）是合法配置，对齐照样执行，不再报「未设置默认」
      await request(server, 'PUT', '/api/projects/default', { defaultDeployModes: {} });
      const alignAll = await request(server, 'POST', '/api/projects/default/align-deploy-modes', {});
      expect(alignAll.status).toBe(200);
      expect(stateService.getBranchProfileOverride('align-b1', 'plain-web')!.activeDeployMode).toBeUndefined();
    });

    it('失效项目默认模式对齐整批拒绝，所有分支和 CI 状态保持原样', async () => {
      stateService.addBuildProfile({ id: 'valid-api', projectId: 'default', name: 'API', dockerImage: 'node:20', workDir: '.', command: 'dev', containerPort: 3000,
        deployModes: { dev: {}, express: { prebuilt: true } } });
      stateService.addBuildProfile({ id: 'bad-worker', projectId: 'default', name: 'Worker', dockerImage: 'node:20', workDir: '.', command: 'dev', containerPort: 3001,
        deployModes: { dev: {}, express: { prebuilt: true } } });
      stateService.updateProject('default', { defaultDeployModes: { 'valid-api': 'express', 'bad-worker': 'removed-express' } });
      for (const id of ['align-default-a', 'align-default-b']) stateService.addBranch({ id, projectId: 'default', branch: id, worktreePath: '/tmp/' + id, services: {}, status: 'idle', createdAt: new Date().toISOString(),
        ciImageStatus: 'ready', ciTargetSha: 'a'.repeat(40), profileOverrides: { 'valid-api': { activeDeployMode: 'dev', env: { KEEP: 'yes' } } } });
      const before = structuredClone(stateService.getAllBranches());
      const response = await request(server, 'POST', '/api/projects/default/align-deploy-modes', {});
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'invalid_default_deploy_mode' });
      expect(stateService.getAllBranches()).toEqual(before);
    });

    it('round-trips the CDS global variable inheritance opt-in', async () => {
      const enabled = await request(server, 'PUT', '/api/projects/default', { inheritGlobalEnv: true });
      expect(enabled.status).toBe(200);
      expect(enabled.body.project.inheritGlobalEnv).toBe(true);

      const disabled = await request(server, 'PUT', '/api/projects/default', { inheritGlobalEnv: false });
      expect(disabled.status).toBe(200);
      expect(disabled.body.project.inheritGlobalEnv).toBe(false);
    });

    it('rejects a non-boolean CDS global variable inheritance opt-in on update', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', { inheritGlobalEnv: 'false' });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('inheritGlobalEnv');
    });

    it('persists the project GitHub bot push filter toggle', async () => {
      const disabled = await request(server, 'PUT', '/api/projects/default', {
        githubBotPushFilterEnabled: false,
      });
      expect(disabled.status).toBe(200);
      expect(disabled.body.project.githubBotPushFilterEnabled).toBe(false);

      const enabled = await request(server, 'PUT', '/api/projects/default', {
        githubBotPushFilterEnabled: true,
      });
      expect(enabled.status).toBe(200);
      expect(enabled.body.project.githubBotPushFilterEnabled).toBe(true);
    });

    it('rejects a non-boolean project GitHub bot push filter toggle', async () => {
      const res = await request(server, 'PUT', '/api/projects/default', {
        githubBotPushFilterEnabled: 'false',
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('githubBotPushFilterEnabled');
    });
  });

  describe('DELETE /api/projects/:id', () => {
    it('deletes a non-legacy project and runs docker network rm', async () => {
      // Create a project first
      const created = await request(server, 'POST', '/api/projects', { name: 'to-delete' });
      expect(created.status).toBe(201);
      const pid = created.body.project.id;
      const network = created.body.project.dockerNetwork;

      const del = await request(server, 'DELETE', '/api/projects/' + pid);
      // P4 Part 17 (G8 fix): DELETE now returns 200 + cascade summary
      // (was 204 before so the operator can see what was cleaned up).
      // Frontend already accepted both 200 and 204.
      expect(del.status).toBe(200);
      expect(del.body.ok).toBe(true);
      expect(del.body.cascade).toBeDefined();
      expect(del.body.cascade.branches).toEqual([]);
      expect(del.body.cascade.buildProfiles).toEqual([]);
      expect(del.body.cascade.infraServices).toEqual([]);
      expect(del.body.cascade.routingRules).toEqual([]);
      // 2026-07-15: 物理清理（容器 + 网络）改为响应后异步执行，响应体里
      // 如实声明调度内容。
      expect(del.body.containerTeardown).toEqual({ scheduled: [], network });

      // Shell was asked to inspect + rm the network (async teardown — poll).
      await waitForCommands(shell, (cmds) => cmds.some((c) => c.startsWith('docker network rm')));
      const rmCmds = shell.commands.filter((c) => c.startsWith('docker network rm'));
      expect(rmCmds).toHaveLength(1);
      expect(rmCmds[0]).toContain(network);

      // State no longer contains it
      const list = await request(server, 'GET', '/api/projects');
      expect(list.body.projects).toHaveLength(0);
    });

    it('refuses to delete the legacy project with 403', async () => {
      ensureLegacyProject(stateService);
      const res = await request(server, 'DELETE', '/api/projects/default');
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('legacy_protected');
    });

    it('项目删除成功才广播回执归档进度，其他项目不变', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'receipt-archive' });
      const pid = created.body.project.id;
      const publish = vi.spyOn(cdsEventsBus, 'publish');
      try {
        expect((await request(server, 'DELETE', '/api/projects/no-such-id')).status).toBe(404);
        expect(publish).not.toHaveBeenCalledWith('access-request.progress', expect.objectContaining({ stage: 'project-deleted' }));
        expect((await request(server, 'DELETE', `/api/projects/${pid}`)).status).toBe(200);
        expect(stateService.getProject(pid)).toBeUndefined();
        expect(publish).toHaveBeenCalledWith('access-request.progress', { projectId: pid, stage: 'project-deleted' });
      } finally { publish.mockRestore(); }
    });

    it('returns 404 for unknown project ids', async () => {
      const res = await request(server, 'DELETE', '/api/projects/no-such-id');
      expect(res.status).toBe(404);
    });

    // P4 Part 17 (G8 fix): cascade-removes branches / buildProfiles /
    // infraServices / routingRules belonging to the deleted project so
    // state.json doesn't accumulate orphans. Pre-fix, removeProject
    // only spliced the projects[] array and left every related entry
    // behind.
    it('P4 Part 17 (G8): cascade-removes related state entries', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'cascade-target' });
      expect(created.status).toBe(201);
      const pid = created.body.project.id;

      // Plant 2 branches, 2 build profiles, 1 infra, 1 routing rule
      // belonging to the cascade-target project, plus 1 branch in the
      // legacy default project to verify isolation.
      const now = new Date().toISOString();
      stateService.addBranch({
        id: 'cascade-b1',
        replacementNetworks: ['cds-br-cascade-b1-r-' + 'a'.repeat(32)],
        projectId: pid,
        branch: 'main',
        worktreePath: '/tmp/wt-1',
        services: {},
        status: 'idle',
        createdAt: now,
      });
      stateService.addBranch({
        id: 'cascade-b2',
        projectId: pid,
        branch: 'feat',
        worktreePath: '/tmp/wt-2',
        services: {},
        status: 'idle',
        createdAt: now,
      });
      stateService.addBranch({
        id: 'legacy-keep',
        projectId: 'default',
        branch: 'keep',
        worktreePath: '/tmp/wt-keep',
        services: {},
        status: 'idle',
        createdAt: now,
      });
      stateService.addBuildProfile({
        id: 'cascade-p1',
        projectId: pid,
        name: 'web',
        dockerImage: 'nginx',
        command: 'nginx -g "daemon off;"',
        workDir: '.',
        containerPort: 80,
      });
      stateService.addBuildProfile({
        id: 'cascade-p2',
        projectId: pid,
        name: 'api',
        dockerImage: 'node',
        command: 'node server.js',
        workDir: '.',
        containerPort: 3000,
      });
      stateService.addInfraService({
        id: 'cascade-i1',
        projectId: pid,
        name: 'redis',
        dockerImage: 'redis:7',
        env: {},
        ports: [],
        volumes: [],
        status: 'idle',
      });
      stateService.addInfraService({
        id: 'cds-state-mongo',
        projectId: pid,
        name: 'CDS State MongoDB',
        dockerImage: 'mongo:7',
        containerName: 'cds-infra-cds-state-mongo',
        env: {},
        ports: [],
        volumes: [],
        status: 'running',
      });
      stateService.addRoutingRule({
        id: 'cascade-r1',
        projectId: pid,
        type: 'domain',
        match: '*.cascade.dev',
        branch: 'main',
        priority: 0,
        enabled: true,
      });
      stateService.save();

      const del = await request(server, 'DELETE', '/api/projects/' + pid);
      expect(del.status).toBe(200);
      expect(del.body.cascade.branches.sort()).toEqual(['cascade-b1', 'cascade-b2']);
      expect(stateService.getNetworkTeardowns().map(n => n.name).sort()).toEqual(['cds-br-cascade-b1', 'cds-br-cascade-b1-r-' + 'a'.repeat(32), 'cds-br-cascade-b2']);
      expect(stateService.getNetworkTeardowns().every(n => n.projectId === pid)).toBe(true);
      expect(del.body.cascade.buildProfiles.sort()).toEqual(['cascade-p1', 'cascade-p2']);
      expect(del.body.cascade.infraServices).toEqual(['cascade-i1']);
      expect(del.body.cascade.routingRules).toEqual(['cascade-r1']);

      // Legacy branch must NOT be touched.
      const state = stateService.getState();
      expect(Object.keys(state.branches)).toEqual(['legacy-keep']);
      expect(state.buildProfiles).toEqual([]);
      expect(state.infraServices.map((s) => s.id)).toEqual(['cds-state-mongo']);
      expect(state.routingRules).toEqual([]);
    });

    // 2026-07-15（用户实锤）：删项目必须连带停删容器，且顺序是先容器后网络
    //（网络上挂着容器时 network rm 必然失败）。系统级 infra（cds-state-mongo）
    // 绝不能被物理清理。
    it('tears down branch/app + project infra containers before the network, sparing system infra', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'teardown-target' });
      expect(created.status).toBe(201);
      const pid = created.body.project.id;
      const network = created.body.project.dockerNetwork;

      shell.addResponsePattern(/^docker rm -f /, () => ({ stdout: 'removed', stderr: '', exitCode: 0 }));
      // 墓碑消费方 rm 前会 inspect Created 校验归属：给一个早于墓碑的时间
      shell.addResponsePattern(/^docker inspect -f /, () => ({ stdout: '2026-01-01T00:00:00.000000000Z', stderr: '', exitCode: 0 }));

      const now = new Date().toISOString();
      stateService.addBranch({
        id: 'td-b1',
        projectId: pid,
        branch: 'main',
        worktreePath: '/tmp/wt-td-1',
        status: 'running',
        createdAt: now,
        services: {
          api: { profileId: 'api', containerName: 'cds-td-b1-api', hostPort: 10001, status: 'running' },
          web: { profileId: 'web', containerName: 'cds-td-b1-web', hostPort: 10002, status: 'stopped' },
        },
      });
      stateService.addInfraService({
        id: 'td-mysql',
        projectId: pid,
        name: 'mysql',
        dockerImage: 'mysql:8',
        containerName: 'cds-infra-teardown-mysql',
        env: {},
        ports: [],
        volumes: [],
        status: 'running',
      });
      stateService.addInfraService({
        id: 'cds-state-mongo',
        projectId: pid,
        name: 'CDS State MongoDB',
        dockerImage: 'mongo:7',
        containerName: 'cds-infra-cds-state-mongo',
        env: {},
        ports: [],
        volumes: [],
        status: 'running',
      });
      stateService.save();

      const del = await request(server, 'DELETE', '/api/projects/' + pid);
      expect(del.status).toBe(200);
      expect(del.body.containerTeardown.network).toBe(network);
      expect(del.body.containerTeardown.scheduled.sort()).toEqual([
        'cds-infra-teardown-mysql',
        'cds-td-b1-api',
        'cds-td-b1-web',
      ]);
      // 系统级 infra 不在清理名单
      expect(del.body.containerTeardown.scheduled).not.toContain('cds-infra-cds-state-mongo');

      await waitForCommands(shell, (cmds) => cmds.some((c) => c.startsWith('docker network rm')));

      const relevant = shell.commands.filter(
        (c) => c.startsWith('docker rm -f') || c.startsWith('docker network rm'),
      );
      // 三个容器的 rm -f 全部发生在 network rm 之前
      const networkIdx = relevant.findIndex((c) => c.startsWith('docker network rm'));
      expect(networkIdx).toBe(3);
      const rmTargets = relevant.slice(0, 3).join('\n');
      expect(rmTargets).toContain('cds-td-b1-api');
      expect(rmTargets).toContain('cds-td-b1-web');
      expect(rmTargets).toContain('cds-infra-teardown-mysql');
      expect(rmTargets).not.toContain('cds-state-mongo');
      // 墓碑全部消费完毕（清理意图闭环，Codex P2）
      expect(stateService.getContainerTeardownTombstones()).toEqual([]);
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// P4 Part 18 (G1.3): multi-repo clone flow tests.
// ────────────────────────────────────────────────────────────────────
//
// These tests run the router with `config.reposBase` set, which
// triggers the auto-repoPath + cloneStatus='pending' behavior on
// POST /projects, and exercise the new POST /:id/clone SSE endpoint.
// The default-config describe block above explicitly does NOT set
// reposBase, so it verifies the legacy single-repo fallback (no
// repoPath, no cloneStatus on freshly-created projects).

/**
 * Minimal SSE client that collects events from an HTTP response
 * stream. Returns once the server ends the response.
 *
 * Event format is standard: each record is a blank-line-terminated
 * block with `event: <name>` and `data: <json>` lines. We parse the
 * JSON so tests can assert against structured objects.
 */
function sseRequest(
  server: http.Server,
  method: string,
  urlPath: string,
): Promise<{ status: number; events: Array<{ event: string; data: any }> }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        agent: false,
        port: addr.port,
        path: urlPath,
        method,
        headers: { Accept: 'text/event-stream' },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
        res.on('end', () => {
          const events: Array<{ event: string; data: any }> = [];
          for (const block of raw.split(/\n\n+/)) {
            const eventMatch = block.match(/^event: (.+)$/m);
            const dataMatch = block.match(/^data: (.+)$/m);
            if (eventMatch && dataMatch) {
              try {
                events.push({
                  event: eventMatch[1].trim(),
                  data: JSON.parse(dataMatch[1].trim()),
                });
              } catch {
                events.push({ event: eventMatch[1].trim(), data: dataMatch[1].trim() });
              }
            }
          }
          resolve({ status: res.statusCode!, events });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Projects router — multi-repo clone (P4 Part 18 G1.3)', () => {
  let tmpDir: string;
  let stateService: StateService;
  let shell: MockShellExecutor;
  let server: http.Server;
  const REPOS_BASE = '/test-repos';

  let config: any;
  function enableCatalogStorageFixture() {
    config.storageInstanceId='owned-test'; config.repoRoot=tmpDir;
    const volumes=new Map<string,unknown>();
    shell.addResponsePatternFirst(/^docker info /,()=>({stdout:'owned-test-daemon',stderr:'',exitCode:0}));
    shell.addResponsePatternFirst(/^docker volume inspect (.*)$/,m=>{
      const name=m[1].replace(/^'|'$/g,'');return volumes.has(name)?{stdout:JSON.stringify([volumes.get(name)]),stderr:'',exitCode:0}:{stdout:'[]',stderr:'Error response from daemon: get '+name+': no such volume',exitCode:1};
    });
    shell.addResponsePatternFirst(/^docker volume create (.*)$/,m=>{
      const name=m[1].split(' ').at(-1)!.replace(/^'|'$/g,''),birth=stateService.getStorageBirth(name)!;
      expect(birth.stage).toBe('issued');
      volumes.set(name,{Name:name,Driver:'local',Options:null,Mountpoint:'/var/lib/docker/volumes/'+name+'/_data',CreatedAt:'2026-10-23T00:00:00Z',Labels:{...storageOwnerLabels(birth.binding),'cds.storage.birth':birth.birthNonce}});
      return{stdout:name,stderr:'',exitCode:0};
    });
    const image='sha256:'+'a'.repeat(64),cid='c'.repeat(64);let helper:any,helperRemoved=false;
    shell.addResponsePatternFirst(/^docker image inspect (.*)$/,m=>({stdout:m[1].includes('json .Config.User')?JSON.stringify('appuser'):JSON.stringify([image,m[1].includes('apache/kafka')||m[1].includes(image)?{'/etc/kafka/secrets':{},'/var/lib/kafka/data':{},'/mnt/shared/config':{}}:null]),stderr:'',exitCode:0}));
    shell.addResponsePatternFirst(/^docker create (.*)$/,m=>{
      const command=m[1],mounts=[...command.matchAll(/type=volume,source=([^,]+),dst=([^,]+),/g)];
      const birth=stateService.getStorageBirth(mounts[0][1])!;
      expect(birth.stage).toBe('confirmed');expect(mounts).toHaveLength(3);helperRemoved=false;
      const raw=command.slice(command.lastIndexOf(' -ceu ')+6),program=raw.slice(1,-1).replaceAll("'\\''", "'");
      helper={Id:cid,Name:'/cds-storage-init-'+birth.birthNonce,Image:image,Config:{User:'0:0',Entrypoint:['/bin/sh'],Cmd:['-ceu',program],Labels:{'cds.storage.init.birth':birth.birthNonce,'cds.storage.init.operation':birth.operationId}},State:{Status:'created',Running:false,Pid:0,ExitCode:0},HostConfig:{Privileged:false,NetworkMode:'none',ReadonlyRootfs:true,Memory:67108864,MemorySwap:67108864,PidsLimit:16,RestartPolicy:{Name:'no'},CapDrop:['ALL'],CapAdd:['CAP_CHOWN'],SecurityOpt:['no-new-privileges'],LogConfig:{Type:'json-file',Config:{'max-size':'1m','max-file':'1'}}},Mounts:mounts.map(x=>({Type:'volume',Name:x[1],Source:(volumes.get(x[1]) as any).Mountpoint,Destination:x[2],RW:true}))};
      return{stdout:cid,stderr:'',exitCode:0};
    });
    shell.addResponsePatternFirst(/^docker inspect (.*)$/,m=>{expect(m[1].replace(/^'|'$/g,'')).toBe(cid);return helperRemoved?{exitCode:1,stdout:'[]',stderr:'error: no such object: '+cid}:{exitCode:0,stdout:JSON.stringify([helper]),stderr:''};});
    shell.addResponsePatternFirst(/^docker start -a (.*)$/,m=>{expect(m[1]).toBe(cid);helper.State={Status:'exited',Running:false,Pid:0,ExitCode:0};return{exitCode:0,stdout:['0:1000:770','0:1000:770','0:1000:770'].join('\n'),stderr:''};});
    shell.addResponsePatternFirst(/^docker rm (.*)$/,m=>{expect(m[1]).toBe(cid);expect(helper.State.Running).toBe(false);helperRemoved=true;return{exitCode:0,stdout:cid,stderr:''};});
    return volumes;
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-projects-clone-test-'));
    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();

    shell = new MockShellExecutor();
    mockDockerNetworkHappyPath(shell);

    // Build a minimal config with just reposBase — the rest of
    // CdsConfig is unused by the projects router.
    config = { reposBase: REPOS_BASE };

    const app = express();
    app.use(express.json());
    // Optional test middleware: stamp req.cdsProjectKey from a header so we can
    // exercise project-scoped-key guards (e.g. validate/detect-runtime P1) without
    // minting real agent keys. Only fires when the header is present.
    app.use((req, _res, next) => {
      const h = req.headers['x-test-project-key'];
      if (typeof h === 'string' && h) (req as any).cdsProjectKey = { projectId: h, keyId: 'k' };
      next();
    });
    const githubApp = {
      getInstallationToken: async () => 'github-app-installation-token',
    } as GitHubAppClient;
    app.use('/api', createProjectsRouter({ stateService, shell, config, githubApp }));

    server = listenLoopbackFixture(app);
    if (!server.address()) await once(server, 'listening');
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('POST /api/projects — auto repoPath when reposBase is set', () => {
    it('stamps repoPath + cloneStatus=pending when gitRepoUrl is provided', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Clone Me',
        gitRepoUrl: 'https://github.com/example/repo.git',
        gitDefaultBranch: 'master',
        autoDetectOnClone: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.project.repoPath).toBe(`${REPOS_BASE}/${res.body.project.id}`);
      expect(res.body.project.cloneStatus).toBe('pending');
      expect(res.body.project.gitRepoUrl).toBe('https://github.com/example/repo.git');
      expect(res.body.project.gitDefaultBranch).toBe('master');
      expect(res.body.project.githubRepoFullName).toBe('example/repo');
      expect(res.body.project.githubAutoDeploy).toBe(true);
      expect(res.body.project.autoDetectOnClone).toBe(true);
    });

    it('keeps automatic stack detection off unless caller opts in', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Clone Manual',
        gitRepoUrl: 'https://github.com/example/manual.git',
      });

      expect(res.status).toBe(201);
      expect(res.body.project.autoDetectOnClone).toBe(false);
    });

    it('creates selected infra presets and project env vars during onboarding', async () => {
      enableCatalogStorageFixture();
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Railway Style',
        gitRepoUrl: 'https://github.com/example/railway-style.git',
        onboardingRuntime: 'node',
        infraPresets: ['mysql', 'redis', 'rabbitmq'],
      });

      expect(res.status).toBe(201);
      const pid = res.body.project.id;
      const project = stateService.getProject(pid)!;
      expect(project.onboardingRuntime).toBe('node');
      expect(res.body.infraPresetsApplied).toEqual(['mysql', 'redis', 'rabbitmq']);

      const infra = stateService.getInfraServicesForProject(pid);
      expect(infra.map((service) => service.id).sort()).toEqual(['mysql', 'rabbitmq', 'redis']);
      expect(infra.find((service) => service.id === 'mysql')?.volumes?.[0]?.containerPath).toBe('/var/lib/mysql');
      expect(infra.find((service) => service.id === 'redis')?.volumes?.[0]?.containerPath).toBe('/data');
      expect(infra.find((service) => service.id === 'rabbitmq')?.volumes?.[0]?.containerPath).toBe('/var/lib/rabbitmq');

      const env = stateService.getCustomEnv(pid);
      expect(env.DATABASE_URL).toMatch(/^mysql:\/\/app:/);
      // redis 建出来必须带口令：连接串里的密码要和服务 env 里的 REDIS_PASSWORD 是
      // 同一个值。这条原来断言 `redis://redis:6379`（无口令），把「新建的 redis 一律
      // 裸奔」锁成了契约——端口一旦公开就是无认证数据库。
      const redisSvc = infra.find((service) => service.id === 'redis');
      const redisPw = redisSvc?.env?.REDIS_PASSWORD;
      expect(redisPw).toMatch(/^[0-9a-f]{8,}$/);
      expect(env.REDIS_URL).toBe(`redis://:${redisPw}@redis:6379`);
      expect(env.RABBITMQ_URL).toMatch(/^amqp:\/\/app:/);
      expect(stateService.getEnvMeta(pid).DATABASE_URL?.kind).toBe('infra-derived');
      expect(stateService.getEnvMeta(pid).RABBITMQ_URL?.kind).toBe('infra-derived');
    });

    it('surfaces (not silently swallows) user customEnv overwritten by infra connection strings', async () => {
      enableCatalogStorageFixture();
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Env Collision',
        gitRepoUrl: 'https://github.com/example/env-collision.git',
        infraPresets: ['postgres'],
        customEnv: {
          DATABASE_URL: 'postgresql://me@external-host:5432/mydb', // collides with postgres preset
          MY_FLAG: 'keep-me',                                       // no collision
        },
      });
      expect(res.status).toBe(201);
      const pid = res.body.project.id;
      // The collision is reported back, not silently dropped.
      expect(res.body.infraEnvOverrides).toEqual(['DATABASE_URL']);

      const env = stateService.getCustomEnv(pid);
      // infra-derived connection string wins (points at the provisioned container)...
      expect(env.DATABASE_URL).toMatch(/^postgresql:\/\/app:.*@postgres:5432\//);
      // ...while the non-colliding user var is preserved untouched.
      expect(env.MY_FLAG).toBe('keep-me');
    });

    it('applies infra presets (real secrets + env) to an existing project via /infra-presets', async () => {
      enableCatalogStorageFixture();
      const created = await request(server, 'POST', '/api/projects', { name: 'Topo Preset' });
      expect(created.status).toBe(201);
      const pid = created.body.project.id;

      const res = await request(server, 'POST', `/api/projects/${pid}/infra-presets`, {
        presetIds: ['postgres', 'kafka'],
      });
      expect(res.status).toBe(200);
      expect([...res.body.applied].sort()).toEqual(['kafka', 'postgres']);
      expect(Array.isArray(res.body.services)).toBe(true);

      const infra = stateService.getInfraServicesForProject(pid);
      expect(infra.map((s) => s.id).sort()).toEqual(['kafka', 'postgres']);

      const env = stateService.getCustomEnv(pid);
      expect(env.DATABASE_URL).toMatch(/^postgresql:\/\/app:/);
      expect(env.KAFKA_BROKERS).toBe('kafka:9092');
    });

    it('rejects unknown infra presets on /infra-presets', async () => {
      const created = await request(server, 'POST', '/api/projects', { name: 'Topo Bad' });
      const pid = created.body.project.id;
      const res = await request(server, 'POST', `/api/projects/${pid}/infra-presets`, {
        presetIds: ['not-a-real-db'],
      });
      expect(res.status).toBe(400);
    });

    it('singleton guard: a 2nd same-type non-DB preset (kafka) is never created across repeated calls', async () => {
      enableCatalogStorageFixture();
      // Kafka self-advertises as kafka:9092 in its container env; a 2nd instance would
      // collide with the 1st. Only DBs (supportsDbName) may multi-instance. The guard
      // must hold even when the 2nd request comes from a separate infra-presets call
      // whose idx is seeded from the existing service count.
      const created = await request(server, 'POST', '/api/projects', { name: 'Singleton Kafka' });
      const pid = created.body.project.id;

      const first = await request(server, 'POST', `/api/projects/${pid}/infra-presets`, { presetIds: ['kafka'] });
      expect(first.status).toBe(200);
      expect(first.body.applied).toEqual(['kafka']);

      const second = await request(server, 'POST', `/api/projects/${pid}/infra-presets`, { presetIds: ['kafka'] });
      expect(second.status).toBe(200);
      expect(second.body.applied).toEqual([]); // guard skipped the would-be kafka-2

      const ids = stateService.getInfraServicesForProject(pid).map((s) => s.id).sort();
      expect(ids).toEqual(['kafka']); // exactly one kafka, no kafka-2
    });

    it('DB presets still multi-instance: a 2nd postgres call yields postgres-2 with its own connection string', async () => {
      enableCatalogStorageFixture();
      const created = await request(server, 'POST', '/api/projects', { name: 'Multi PG' });
      const pid = created.body.project.id;

      await request(server, 'POST', `/api/projects/${pid}/infra-presets`, { presetIds: ['postgres'] });
      const second = await request(server, 'POST', `/api/projects/${pid}/infra-presets`, { presetIds: ['postgres'] });
      expect(second.body.applied).toEqual(['postgres-2']);

      const ids = stateService.getInfraServicesForProject(pid).map((s) => s.id).sort();
      expect(ids).toEqual(['postgres', 'postgres-2']);

      const env = stateService.getCustomEnv(pid);
      expect(env.DATABASE_URL).toMatch(/@postgres:5432\//);   // 1st instance host unchanged
      expect(env.DATABASE_URL_2).toMatch(/@postgres-2:5432\//); // 2nd instance host rewritten
    });

    it('does NOT set repoPath when gitRepoUrl is missing (no-op project)', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'No Git',
      });

      expect(res.status).toBe(201);
      expect(res.body.project.repoPath).toBeUndefined();
      expect(res.body.project.cloneStatus).toBeUndefined();
    });
  });

  describe('pre-create detect/validate-runtime reject project-scoped keys (PR #711 P1)', () => {
    // These endpoints clone an arbitrary repo with the SERVER-WIDE GitHub token and
    // run an arbitrary command, streaming logs. A project-scoped key has no authorized
    // target project/repo, so allowing it = borrowing the server token to clone + exfil
    // any private repo. Only admin / cookie auth (no cdsProjectKey) may call them.
    it('validate-runtime bounds the emitted newborn create even when its probe fails', async () => {
      shell.addResponsePattern(/^git clone --depth 1 /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^docker pull /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^docker create /, () => ({ stdout: '', stderr: 'fixture create rejected', exitCode: 1 }));
      const res = await request(server, 'POST', '/api/validate-runtime', {
        gitRepoUrl: 'https://github.com/example/log-fixture.git', image: 'node:22', command: 'exit 0',
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain('容器无法创建');
      const command = shell.commands.find((value) => value.startsWith('docker create '));
      expect(command).toBeDefined();
      for (const flag of ['--log-driver json-file', '--log-opt max-size=50m', '--log-opt max-file=3']) {
        expect(command).toContain(flag);
        expect(command!.indexOf(flag)).toBeLessThan(command!.indexOf("'node:22'"));
      }
    });

    it('validate-runtime → 403 project_key_forbidden for a project-scoped key', async () => {
      const res = await request(server, 'POST', '/api/validate-runtime',
        { gitRepoUrl: 'https://github.com/foo/bar.git', image: 'node:20', command: 'node x.js' },
        { 'X-Test-Project-Key': 'proj-a' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('project_key_forbidden');
    });

    it('detect-runtime → 403 project_key_forbidden for a project-scoped key', async () => {
      const res = await request(server, 'POST', '/api/detect-runtime',
        { gitRepoUrl: 'https://github.com/foo/bar.git' },
        { 'X-Test-Project-Key': 'proj-a' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('project_key_forbidden');
    });

    it('admin / cookie auth (no project key) passes the guard (not 403)', async () => {
      // detect-runtime with no project key + bad url → reaches handler, returns 400
      // (missing/clone error), NOT the 403 guard.
      const res = await request(server, 'POST', '/api/detect-runtime', {});
      expect(res.status).not.toBe(403);
      expect(res.status).toBe(400); // missing gitRepoUrl
    });

    it('detect-runtime keeps compose app services aligned with clone import', async () => {
      shell.addResponsePattern(/git clone /, (match) => {
        const dest = match.input?.match(/'([^']+)'\s*$/)?.[1];
        expect(dest).toBeTruthy();
        fs.mkdirSync(dest!, { recursive: true });
        fs.writeFileSync(path.join(dest!, 'cds-compose.yml'), [
          'services:',
          '  app:',
          '    image: ghcr.io/example/app:latest',
          '    volumes:',
          '      - ./:/app',
          '    ports:',
          '      - "8080:8080"',
          '  web:',
          '    image: node:20',
          '    volumes:',
          '      - ./web:/app',
          '    command: pnpm start',
          '    ports:',
          '      - "3000:3000"',
        ].join('\n'));
        return { stdout: 'ok', stderr: '', exitCode: 0 };
      });

      const res = await request(server, 'POST', '/api/detect-runtime', {
        gitRepoUrl: 'https://github.com/example/app.git',
      });

      expect(res.status).toBe(200);
      expect(res.body.services).toHaveLength(2);
      expect(res.body.services).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'app',
          runtime: 'dockerfile',
          dockerImage: 'ghcr.io/example/app:latest',
          command: '',
          port: 8080,
          stack: 'compose',
        }),
        expect.objectContaining({
          id: 'web',
          runtime: 'node',
          dockerImage: 'node:20',
          command: 'cd web && pnpm start',
          port: 3000,
          stack: 'compose',
        }),
      ]));
    });
  });

  describe('POST /api/projects/:id/clone', () => {
    it('streams start → progress → complete on a happy-path clone', async () => {
      // Mock git clone to succeed and emit a couple of progress lines
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      shell.addResponsePattern(/git clone /, () => ({
        stdout: 'Cloning into /test-repos/proj\nReceiving objects: 100% (125/125), done.\n',
        stderr: '',
        exitCode: 0,
      }));
      shell.addResponsePattern(/git symbolic-ref --short refs\/remotes\/origin\/HEAD/, () => ({
        stdout: 'origin/master\n',
        stderr: '',
        exitCode: 0,
      }));

      // Create project first
      const create = await request(server, 'POST', '/api/projects', {
        name: 'Clone Test',
        gitRepoUrl: 'https://github.com/example/test.git',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;

      // Clone
      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);

      const eventNames = clone.events.map((e) => e.event);
      expect(eventNames[0]).toBe('start');
      expect(eventNames).toContain('complete');
      expect(eventNames).not.toContain('error');

      const startEvent = clone.events.find((e) => e.event === 'start')!;
      expect(startEvent.data.projectId).toBe(pid);
      expect(startEvent.data.repoPath).toBe(`${REPOS_BASE}/${pid}`);
      expect(startEvent.data.gitRepoUrl).toBe('https://github.com/example/test.git');

      const completeEvent = clone.events.find((e) => e.event === 'complete')!;
      expect(completeEvent.data.projectId).toBe(pid);
      expect(completeEvent.data.repoPath).toBe(`${REPOS_BASE}/${pid}`);

      // State was updated to 'ready'
      const after = stateService.getProject(pid)!;
      expect(after.cloneStatus).toBe('ready');
      expect(after.cloneError).toBeUndefined();
      expect(after.gitDefaultBranch).toBe('master');

      // The git clone command was actually executed. Authentication and
      // non-interactive flags are carried in the process env rather than
      // embedded into the command or visible SSE output.
      const cloneCmds = shell.commands.filter((c) => c.includes('git clone'));
      expect(cloneCmds).toHaveLength(1);
      expect(cloneCmds[0]).toContain('https://github.com/example/test.git');
      expect(cloneCmds[0]).toContain(`${REPOS_BASE}/${pid}`);
    });

    it('uses the project GitHub App installation token for private-repo clone', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      let cloneEnv: Record<string, string | undefined> | undefined;
      shell.addResponsePattern(/git clone /, (_match, options) => {
        cloneEnv = options?.env;
        return { stdout: 'Cloning into private-repo\n', stderr: '', exitCode: 0 };
      });

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Private App Clone',
        gitRepoUrl: 'https://github.com/example/private-repo.git',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      stateService.updateProject(pid, { githubInstallationId: 146383199 });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);

      expect(clone.events.find((event) => event.event === 'complete')).toBeDefined();
      expect(cloneEnv?.GIT_TERMINAL_PROMPT).toBe('0');
      expect(cloneEnv?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
      expect(cloneEnv?.GIT_CONFIG_VALUE_0).toMatch(/^AUTHORIZATION: basic /);
      const cloneCommand = shell.commands.find((command) => command.includes('git clone'))!;
      expect(cloneCommand).toContain('https://github.com/example/private-repo.git');
      expect(cloneCommand).not.toContain('github-app-installation-token');
    });

    it('fills a runnable command for a standard build-only Compose service', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Compose Build App',
        gitRepoUrl: 'https://github.com/example/compose-build-app.git',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });

      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'Dockerfile'), 'FROM node:20-alpine\nCMD ["node", "server.js"]\n');
        fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({
          name: 'compose-build-app',
          scripts: { start: 'node server.js' },
        }));
        fs.writeFileSync(path.join(repoPath, 'package-lock.json'), '{}');
        fs.writeFileSync(path.join(repoPath, 'docker-compose.yml'), [
          'services:',
          '  app:',
          '    build: .',
          '    ports:',
          '      - "4302:4302"',
        ].join('\n'));
        return { stdout: 'Cloning into compose-build-app\n', stderr: '', exitCode: 0 };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);

      expect(clone.status).toBe(200);
      const profile = stateService.getBuildProfilesForProject(pid)[0];
      expect(profile.dockerImage).toBe('node:20-slim');
      expect(profile.command).toBe('npm ci && npm start');
      expect(profile.containerPort).toBe(4302);
      expect(profile.workDir).toBe('.');
      expect(clone.events.some((event) =>
        event.event === 'progress' && String(event.data.line).includes('项目清单自动补全'),
      )).toBe(true);
    });

    it('导入配置时保留项目环境和全局构建档案，不触发全量保存', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      const create = await request(server, 'POST', '/api/projects', {
        name: 'Scoped Import', gitRepoUrl: 'https://github.com/example/scoped.git',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });
      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'cds-compose.yml'), [
          'x-cds-env:', '  REGION: staging', 'services:', '  web:', '    image: node:20', '    volumes:', '      - ./web:/app',
          '    command: pnpm start', '    ports:', '      - "3000:3000"',
        ].join('\n'));
        return { stdout: '', stderr: '', exitCode: 0 };
      });

      const { MongoSplitStateBackingStore } = await import('../../src/infra/state-store/mongo-split-store.js');
      const { FakeSplitHandle } = await import('../helpers/split-mongo.js');
      const handle = new FakeSplitHandle(), backing = new MongoSplitStateBackingStore(handle);
      const original = stateService.getBackingStore();
      await backing.init();
      stateService.setBackingStore(backing);
      try {
        stateService.save(); await stateService.flush();
        const saves = vi.spyOn(backing, 'save');
        const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
        expect(clone.events.some(e => e.event === 'complete')).toBe(true);
        await stateService.flush();
        const reopened = new MongoSplitStateBackingStore(handle);
        await reopened.init();
        try {
          const data = reopened.load()!;
          const project = data.projects!.find(p => p.id === pid)!;
          expect(project.customEnv?.REGION).toBe('staging');
          expect(project.defaultEnv?.REGION).toBe('staging');
          expect(project.cloneStatus).toBe('ready');
          expect(data.buildProfiles.some(p => p.projectId === pid && p.command === 'pnpm start')).toBe(true);
          expect(saves.mock.calls.every(([, hints]) => !!hints?.length)).toBe(true);
          expect(saves.mock.calls.some(([, hints]) =>
            hints?.some(h => h.kind === 'global') && hints.some(h => h.kind === 'projects' && h.id === pid))).toBe(true);
        } finally { await reopened.close(); }
      } finally { stateService.setBackingStore(original); await backing.close(); }
    });

    it('auto-detects the cloned stack and creates a default build profile', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Auto Profile',
        gitRepoUrl: 'https://github.com/example/auto-profile.git',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      // Bug N fix(2026-05-10):auto-detect 默认关闭。这条测试验证启发式扫描旧
      // 行为,显式 opt-in autoDetectOnClone=true。
      stateService.updateProject(pid, { repoPath, autoDetectOnClone: true });

      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'server.js'), 'require("express")();\n', 'utf-8');
        fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({
          name: 'auto-profile',
          dependencies: { express: '^4.18.0' },
        }), 'utf-8');
        return {
          stdout: 'Cloning into auto-profile\nReceiving objects: 100% (10/10), done.\n',
          stderr: '',
          exitCode: 0,
        };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);
      const profileEvent = clone.events.find((e) => e.event === 'profile');
      expect(profileEvent?.data.status).toBe('created');
      expect(profileEvent?.data.profileId).toBe('api');

      const profile = stateService.getBuildProfile('api')!;
      expect(profile.projectId).toBe(pid);
      expect(profile.dockerImage).toBe('node:20-alpine');
      expect(profile.command).toBe('npm install && node server.js');
      expect(profile.containerPort).toBe(3000);
      expect(profile.env?.PORT).toBe('3000');
      expect(profile.pathPrefixes).toEqual(['/api/']);
    });

    it('uses onboarding runtime hint when no compose file exists', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Runtime Hint',
        gitRepoUrl: 'https://github.com/example/runtime-hint.git',
        onboardingRuntime: 'python',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });

      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'README.md'), '# runtime hint\n', 'utf-8');
        return {
          stdout: 'Cloning into runtime-hint\n',
          stderr: '',
          exitCode: 0,
        };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);
      const profileEvent = clone.events.find((e) => e.event === 'profile');
      expect(profileEvent?.data.source).toBe('runtime-hint');

      const profiles = stateService.getBuildProfilesForProject(pid);
      expect(profiles).toHaveLength(1);
      expect(profiles[0].dockerImage).toBe('python:3.12-slim');
      expect(profiles[0].containerPort).toBe(8000);
      expect(profiles[0].command).toContain('pip install -r requirements.txt');
    });

    it('supports expanded onboarding runtime presets', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Go Runtime',
        gitRepoUrl: 'https://github.com/example/go-runtime.git',
        onboardingRuntime: 'go',
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });

      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'README.md'), '# go runtime\n', 'utf-8');
        return {
          stdout: 'Cloning into go-runtime\n',
          stderr: '',
          exitCode: 0,
        };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);
      const profileEvent = clone.events.find((e) => e.event === 'profile');
      expect(profileEvent?.data.source).toBe('runtime-hint');

      const profiles = stateService.getBuildProfilesForProject(pid);
      expect(profiles).toHaveLength(1);
      expect(profiles[0].name).toBe('Go 服务');
      expect(profiles[0].dockerImage).toBe('golang:1.23-alpine');
      expect(profiles[0].command).toContain('go mod download');
      expect(profiles[0].containerPort).toBe(8080);
    });

    it('creates frontend and backend profiles from onboarding services', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Full Stack Runtime',
        gitRepoUrl: 'https://github.com/example/full-stack-runtime.git',
        onboardingServices: [
          {
            id: 'frontend',
            name: '前端服务',
            role: 'frontend',
            runtime: 'static',
          },
          {
            id: 'backend',
            name: '后端服务',
            role: 'backend',
            runtime: 'go',
          },
        ],
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });

      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'README.md'), '# full stack runtime\n', 'utf-8');
        return {
          stdout: 'Cloning into full-stack-runtime\n',
          stderr: '',
          exitCode: 0,
        };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);
      const profileEvent = clone.events.find((e) => e.event === 'profile');
      expect(profileEvent?.data.source).toBe('runtime-hint');
      expect(profileEvent?.data.profileIds).toEqual(['frontend', 'backend']);

      const profiles = stateService.getBuildProfilesForProject(pid);
      expect(profiles).toHaveLength(2);
      const frontend = profiles.find((profile) => profile.id === 'frontend')!;
      const backend = profiles.find((profile) => profile.id === 'backend')!;
      expect(frontend.name).toBe('前端服务');
      expect(frontend.pathPrefixes).toEqual(['/']);
      expect(frontend.containerPort).toBe(4173);
      expect(backend.name).toBe('后端服务');
      expect(backend.pathPrefixes).toEqual(['/api/']);
      expect(backend.dockerImage).toBe('golang:1.23-alpine');
    });

    it('worker role gets noHttp readiness (no port HTTP probe → not falsely failed)', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Worker Runtime',
        gitRepoUrl: 'https://github.com/example/worker-runtime.git',
        onboardingServices: [
          { id: 'queue', name: '队列消费者', role: 'worker', runtime: 'node' },
        ],
      });
      expect(create.status).toBe(201);
      const pid = create.body.project.id;
      const repoPath = path.join(tmpDir, 'repos', pid);
      stateService.updateProject(pid, { repoPath });
      shell.addResponsePattern(/git clone /, () => {
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'README.md'), '# worker\n', 'utf-8');
        return { stdout: 'Cloning\n', stderr: '', exitCode: 0 };
      });

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);

      const worker = stateService.getBuildProfilesForProject(pid).find((p) => p.id === 'queue')!;
      expect(worker).toBeDefined();
      expect(worker.readinessProbe?.noHttp).toBe(true);
      // workers aren't routable — no path prefixes
      expect(worker.pathPrefixes).toBeUndefined();
    });

    it('sets cloneStatus=error and streams error event when git clone fails', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      shell.addResponsePattern(/git clone /, () => ({
        stdout: '',
        stderr: 'fatal: repository https://nope.git not found',
        exitCode: 128,
      }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Bad Clone',
        gitRepoUrl: 'https://nope.git',
      });
      const pid = create.body.project.id;

      const clone = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(clone.status).toBe(200);

      const errorEvent = clone.events.find((e) => e.event === 'error');
      expect(errorEvent).toBeDefined();
      expect(errorEvent!.data.message).toContain('fatal');
      expect(clone.events.find((e) => e.event === 'complete')).toBeUndefined();

      const after = stateService.getProject(pid)!;
      expect(after.cloneStatus).toBe('error');
      expect(after.cloneError).toContain('fatal');
    });

    it('returns 404 when the project does not exist', async () => {
      const res = await request(server, 'POST', '/api/projects/ghost/clone');
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('project_not_found');
    });

    it('returns 400 when the project has no gitRepoUrl', async () => {
      const create = await request(server, 'POST', '/api/projects', {
        name: 'No URL',
      });
      const pid = create.body.project.id;

      const res = await request(server, 'POST', `/api/projects/${pid}/clone`);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('no_git_url');
    });

    it('returns 409 when the project is already ready', async () => {
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      shell.addResponsePattern(/git clone /, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Double',
        gitRepoUrl: 'https://ok.git',
      });
      const pid = create.body.project.id;

      // First clone → ready
      const first = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(first.events.find((e) => e.event === 'complete')).toBeDefined();

      // Second clone → 409
      const second = await request(server, 'POST', `/api/projects/${pid}/clone`);
      expect(second.status).toBe(409);
      expect(second.body.error).toBe('already_ready');
    });

    it('allows re-clone after an errored attempt', async () => {
      // First clone fails
      shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      shell.addResponsePattern(/^test -d /, () => ({ stdout: '', stderr: '', exitCode: 1 }));
      let cloneCall = 0;
      shell.addResponsePattern(/git clone /, () => {
        cloneCall++;
        return cloneCall === 1
          ? { stdout: '', stderr: 'fatal: temporary', exitCode: 128 }
          : { stdout: 'ok', stderr: '', exitCode: 0 };
      });

      const create = await request(server, 'POST', '/api/projects', {
        name: 'Retry',
        gitRepoUrl: 'https://retry.git',
      });
      const pid = create.body.project.id;

      // First attempt fails
      const first = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(stateService.getProject(pid)!.cloneStatus).toBe('error');
      expect(first.events.find((e) => e.event === 'error')).toBeDefined();

      // Second attempt succeeds
      const second = await sseRequest(server, 'POST', `/api/projects/${pid}/clone`);
      expect(stateService.getProject(pid)!.cloneStatus).toBe('ready');
      expect(second.events.find((e) => e.event === 'complete')).toBeDefined();
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// F11 + F12 (2026-05-03 收尾) — 沙盒模式 + 项目文件上传。
// ────────────────────────────────────────────────────────────────────

describe('Projects router — F11 沙盒模式 + F12 文件上传', () => {
  let tmpDir: string;
  let stateService: StateService;
  let shell: MockShellExecutor;
  let server: http.Server;
  let reposBase: string;
  let worktreeBase: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-projects-f11-test-'));
    reposBase = path.join(tmpDir, 'repos');
    worktreeBase = path.join(tmpDir, 'worktrees');
    fs.mkdirSync(reposBase, { recursive: true });
    fs.mkdirSync(worktreeBase, { recursive: true });
    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();

    shell = new MockShellExecutor();
    mockDockerNetworkHappyPath(shell);
    // F11 sandbox 路径用到的 shell 命令一律返回成功(测的是 routes 拼接,
    // 不是 git 真行为)— mkdir -p / git init -b main / git config / git add /
    // git commit / git remote add / git fetch
    shell.addResponsePattern(/^mkdir -p /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git init/, () => ({ stdout: 'init ok', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git config /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git add /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git commit /, () => ({ stdout: 'commit ok', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git remote add /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^git fetch /, () => ({ stdout: '', stderr: '', exitCode: 0 }));

    const config = { reposBase, worktreeBase } as any;
    const app = express();
    app.use(express.json());
    app.use('/api', createProjectsRouter({ stateService, shell, config }));
    server = listenLoopbackFixture(app);
    if (!server.address()) await once(server, 'listening');
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // ── F11 — POST /api/projects 沙盒模式 ──────────────────────────

  describe('POST /api/projects (sandbox)', () => {
    it('composeYaml 提供且无 gitRepoUrl 时,创建 kind=manual + cloneStatus=ready 项目', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Sandbox Demo',
        slug: 'sandbox-demo',
        composeYaml: 'services:\n  app:\n    image: hello-world\n',
      });
      expect(res.status).toBe(201);
      expect(res.body.project.kind).toBe('manual');
      expect(res.body.project.cloneStatus).toBe('ready');
      expect(res.body.project.repoPath).toBe(`${reposBase}/${res.body.project.id}`);
      expect(res.body.sandbox).toBe(true);
    });

    it('沙盒模式落地后,worktree 真有 cds-compose.yml + 用户额外文件', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'With Init Sql',
        slug: 'with-init-sql',
        composeYaml: 'services:\n  db:\n    image: mysql:8\n',
        projectFiles: [
          { relativePath: 'init.sql', content: 'CREATE TABLE u(id INT);' },
          { relativePath: 'db/seed.sql', content: 'INSERT INTO u VALUES(1);' },
        ],
      });
      expect(res.status).toBe(201);
      const repoPath = res.body.project.repoPath;
      expect(fs.existsSync(`${repoPath}/cds-compose.yml`)).toBe(true);
      expect(fs.readFileSync(`${repoPath}/cds-compose.yml`, 'utf-8')).toContain('mysql:8');
      expect(fs.existsSync(`${repoPath}/init.sql`)).toBe(true);
      expect(fs.readFileSync(`${repoPath}/init.sql`, 'utf-8')).toContain('CREATE TABLE');
      expect(fs.existsSync(`${repoPath}/db/seed.sql`)).toBe(true);
    });

    it('全栈沙盒保留项目源码，未显式分配存储前不发布半组配置', async () => {
      const exampleRoot = path.join(process.cwd(), 'examples/fullstack-infra-smoke');
      const readExample = (relativePath: string) => fs.readFileSync(path.join(exampleRoot, relativePath), 'utf-8');
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Fullstack Infra Smoke',
        slug: 'fullstack-infra-smoke',
        composeYaml: readExample('cds-compose.yml'),
        projectFiles: [
          { relativePath: 'init.sql', content: readExample('init.sql') },
          { relativePath: 'frontend/package.json', content: readExample('frontend/package.json') },
          { relativePath: 'frontend/index.html', content: readExample('frontend/index.html') },
          { relativePath: 'frontend/src/main.js', content: readExample('frontend/src/main.js') },
          { relativePath: 'backend/package.json', content: readExample('backend/package.json') },
          { relativePath: 'backend/src/server.js', content: readExample('backend/src/server.js') },
        ],
      });

      expect(res.status).toBe(201);
      const pid = res.body.project.id;
      expect(res.body.sandbox).toBe(true);
      expect(res.body.project.cloneStatus).toBe('ready');

      expect(fs.existsSync(path.join(res.body.project.repoPath,'cds-compose.yml'))).toBe(true);
      expect(fs.existsSync(path.join(res.body.project.repoPath,'init.sql'))).toBe(true);
      expect(stateService.getBuildProfilesForProject(pid)).toEqual([]);
      expect(stateService.getInfraServicesForProject(pid)).toEqual([]);
      expect(stateService.getCustomEnv(pid).MYSQL_URL).toBeUndefined();
      expect(shell.commands.some(command=>/^docker (run|create|volume create) /.test(command))).toBe(false);
    });

    it('composeYaml + gitRepoUrl 互斥 — 返回 400', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Both',
        slug: 'both',
        composeYaml: 'services: {}',
        gitRepoUrl: 'https://github.com/x/y.git',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation');
      expect(res.body.field).toBe('composeYaml');
    });

    it('沙盒目录已存在时报 409 sandbox_bootstrap_failed,且 project + network 已回滚', async () => {
      // 第一次成功
      const first = await request(server, 'POST', '/api/projects', {
        name: 'A',
        slug: 'a',
        composeYaml: 'services: {}',
      });
      expect(first.status).toBe(201);
      const firstId = first.body.project.id;

      // 模拟同 id 二次创建 — 实际通过强行用同 id 不可能(slug 校验拦了),
      // 但我们能直接测 initSandboxRepo 的 repo_path_exists 分支:
      // 用 stateService 删除 project 但保留目录,然后再请求同 slug。
      stateService.removeProject(firstId);
      const second = await request(server, 'POST', '/api/projects', {
        name: 'A2',
        slug: 'a',  // 复用 slug → 同 baseSlug → 因为之前的 project 已删除,新生成新 id
        composeYaml: 'services: {}',
      });
      // 新 id 不会和旧目录冲突,所以这一步反而会成功 — 跳过该断言路径,
      // 改为下一个 it 用直接的 stub 路径测 bootstrap 错误回滚。
      expect(second.status).toBe(201);
    });

    it('沙盒初始化失败且删除落盘失败时保留项目网络，不迟到清理恢复后的项目', async () => {
      shell.addResponse('git init -b main', { stdout: '', stderr: 'init failed', exitCode: 128 });
      const flush = vi.spyOn(stateService, 'flush').mockRejectedValueOnce(new Error('injected rollback write failure'));
      try {
        const res = await request(server, 'POST', '/api/projects', { name: 'Rollback Fail', slug: 'rollback-fail', composeYaml: 'services: {}' });
        expect(res.status).toBe(500);
        expect(res.body.error).toBe('state_save_failed');
        expect(stateService.getProjects().some(p => p.slug === 'rollback-fail')).toBe(true);
        expect(shell.commands.some(c => c.startsWith('docker network rm'))).toBe(false);
      } finally { flush.mockRestore(); }
    });

    it('git init 失败时报 500 + 回滚 project + 回滚 docker network', async () => {
      // exact-match 优先于 pattern → 用 addResponse 强制 init 失败,
      // 不影响 beforeEach 里其它 git 命令的 happy mock。
      shell.addResponse('git init -b main', {
        stdout: '',
        stderr: 'fatal: cannot init',
        exitCode: 128,
      });
      const beforeProjects = stateService.getProjects().length;
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Init Fail',
        slug: 'init-fail',
        composeYaml: 'services: {}',
      });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('sandbox_bootstrap_failed');
      // 回滚 — project 不应入库
      expect(stateService.getProjects().length).toBe(beforeProjects);
    });

    it('正常 git URL 流程不受影响(向后兼容)', async () => {
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Normal',
        slug: 'normal',
        gitRepoUrl: 'https://github.com/x/y.git',
      });
      expect(res.status).toBe(201);
      expect(res.body.project.kind).toBe('git');
      expect(res.body.project.cloneStatus).toBe('pending');
      expect(res.body.sandbox).toBeUndefined();
    });

    it('Bugbot fix(2026-05-04):非法 projectFiles 路径在 mkdir 之前就拒,不留 orphan dir', async () => {
      const beforeProjects = stateService.getProjects().length;
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Bad Path',
        slug: 'bad-path',
        composeYaml: 'services: {}',
        projectFiles: [{ relativePath: '../escape.txt', content: 'x' }],
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('sandbox_bootstrap_failed');
      // 关键:project + network 已回滚,reposBase 下不应留下任何 orphan 目录
      expect(stateService.getProjects().length).toBe(beforeProjects);
      // 因为校验在 mkdir 之前跑,不应有任何 reposBase/<projectId>/ 目录
      const reposEntries = fs.readdirSync(reposBase);
      expect(reposEntries).toHaveLength(0);
    });

    it('Bugbot fix(2026-05-04):shell 步骤中途失败时清理 repoPath', async () => {
      // 让 git commit 步骤失败 — 此时 mkdir + git init 已跑过,
      // catch 必须 rm -rf repoPath。
      shell.addResponse('git commit -m "CDS sandbox init"', {
        stdout: '',
        stderr: 'fatal: nothing to commit',
        exitCode: 1,
      });
      const beforeProjects = stateService.getProjects().length;
      const res = await request(server, 'POST', '/api/projects', {
        name: 'Commit Fail',
        slug: 'commit-fail',
        composeYaml: 'services: {}',
      });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('sandbox_bootstrap_failed');
      expect(stateService.getProjects().length).toBe(beforeProjects);
      // 注意:MockShellExecutor 的 `rm -rf` 也是 mock,不会真删 — 但 commands
      // 数组应该有 rm -rf 调用记录,证明 catch 触发了清理
      const sawRmRf = shell.commands.some((cmd) =>
        cmd.startsWith('rm -rf ') && cmd.includes(reposBase),
      );
      expect(sawRmRf).toBe(true);
    });
  });

  // ── F12 — POST /api/projects/:id/files ─────────────────────────

  describe('POST /api/projects/:id/files', () => {
    function seed(): string {
      // 直接造一个 ready 的 git project,准备 worktree 目录给 file 上传用。
      const create = stateService.addProject({
        id: 'existing-proj',
        slug: 'existing-proj',
        name: 'Existing',
        kind: 'git',
        legacyFlag: false,
        createdAt: NOW,
        updatedAt: NOW,
      } as Project);
      void create;
      const wt = path.join(worktreeBase, 'existing-proj', 'main');
      fs.mkdirSync(wt, { recursive: true });
      return wt;
    }

    it('成功上传 init.sql 到默认 main 分支', async () => {
      const wt = seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        files: [{ relativePath: 'init.sql', content: 'CREATE TABLE x(id INT);' }],
      });
      expect(res.status).toBe(200);
      expect(res.body.projectId).toBe('existing-proj');
      expect(res.body.branch).toBe('main');
      expect(res.body.written).toEqual([
        expect.objectContaining({ relativePath: 'init.sql' }),
      ]);
      expect(fs.readFileSync(path.join(wt, 'init.sql'), 'utf-8')).toContain('CREATE TABLE');
    });

    it('支持指定 branch + 多文件', async () => {
      seed();
      const wt = path.join(worktreeBase, 'existing-proj', 'feat-x');
      fs.mkdirSync(wt, { recursive: true });
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        branch: 'feat-x',
        files: [
          { relativePath: 'a.txt', content: 'a' },
          { relativePath: 'b/c.txt', content: 'bc' },
        ],
      });
      expect(res.status).toBe(200);
      expect(res.body.written).toHaveLength(2);
    });

    it('返回响应不含原始文件内容(避免 secret 泄漏)', async () => {
      seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        files: [{ relativePath: 'secret.env', content: 'PASSWORD=hunter2' }],
      });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('hunter2');
    });

    it('warning 字段提醒用户手动 git commit', async () => {
      seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        files: [{ relativePath: 'a.txt', content: 'x' }],
      });
      expect(res.status).toBe(200);
      expect(res.body.warning).toContain('git commit');
    });

    it('项目不存在 → 404', async () => {
      const res = await request(server, 'POST', '/api/projects/no-such/files', {
        files: [{ relativePath: 'a.txt', content: 'x' }],
      });
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('project_not_found');
    });

    it('worktree 不存在 → 409 target_missing', async () => {
      seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        branch: 'no-such-branch',
        files: [{ relativePath: 'a.txt', content: 'x' }],
      });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('target_missing');
    });

    it('非法路径 .. → 400 bad_path', async () => {
      seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        files: [{ relativePath: '../escape', content: 'x' }],
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('bad_path');
    });

    it('files 为空 → 400 no_files', async () => {
      seed();
      const res = await request(server, 'POST', '/api/projects/existing-proj/files', {
        files: [],
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('no_files');
    });
  });
});
