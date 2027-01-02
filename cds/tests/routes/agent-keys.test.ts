/**
 * Tests for project-scoped Agent Keys.
 *
 * Covers:
 *   1) sign → list → revoke happy path
 *   2) auth with project-key permits project-scoped routes for its own project
 *   3) project list discovery is isolated to the key's own project
 *   4) auth with project-key rejects another project's routes with 403
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBootstrapRouter } from '../../src/routes/bootstrap.js';
import { createCredentialSelfCheckRouter } from '../../src/routes/credential-self-check.js';
import type { SkillProxy } from '../../src/services/skill-proxy.js';
import { cloudInstallTemplate } from '../../web/src/lib/cloud-install-template.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createProjectsRouter, assertProjectAccess } from '../../src/routes/projects.js';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { Project } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(headers || {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode!, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Agent Keys (project-scoped)', () => {
  let tmpDir: string;
  let stateService: StateService;
  let shell: MockShellExecutor;
  let server: http.Server;

  function seedLegacyProject(project: Partial<Project> = {}): void {
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'default',
      slug: 'default',
      name: 'Legacy Default',
      kind: 'git',
      dockerNetwork: 'cds-proj-default',
      legacyFlag: true,
      createdAt: now,
      updatedAt: now,
      ...project,
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-agentkeys-test-'));
    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();
    seedLegacyProject();

    // Two projects: legacy default + a second one ("alt-project") so we
    // can cover cross-project mismatch.
    stateService.addProject({
      id: 'alt-proj-id',
      slug: 'alt-project-abc',
      name: 'Alt Project',
      gitRepoUrl: 'https://github.com/fixture/workspace.git',
      kind: 'git',
      dockerNetwork: 'cds-proj-alt',
      legacyFlag: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    shell = new MockShellExecutor();

    const app = express();
    app.use(express.json());
    // Minimal middleware mirroring the server: stamp req.cdsProjectKey
    // whenever the X-AI-Access-Key header matches a known project key.
    app.use((req, _res, next) => {
      const h = req.headers['x-ai-access-key'] as string | undefined;
      if (h && h.startsWith('cdsp_')) {
        const match = stateService.findAgentKeyForAuth(h);
        if (match) {
          (req as any).cdsProjectKey = match;
        }
      }
      next();
    });
    app.use('/api', createBootstrapRouter({ repoRoot: path.resolve(process.cwd(), '..'), cdsUpstream: '', skillProxy: {} as SkillProxy }));
    app.use('/api', createCredentialSelfCheckRouter({ stateService }));
    app.use('/api', createProjectsRouter({ stateService, shell }));

    server = app.listen(0);
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('installs the public bundle and verifies a fresh cloud checkout with only the host and project key', async () => {
    const execute = promisify(execFile);
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cwd = path.join(tmpDir, 'checkout');
    fs.mkdirSync(cwd);
    const env = { PATH: process.env.PATH, HOME: tmpDir, PYTHONDONTWRITEBYTECODE: '1' };
    const run = (cmd: string, args: string[]) => execute(cmd, args, { cwd, env });
    await run('git', ['init', '-q']);
    const remote = (owner: string) => `git@github.com:${owner}/workspace.git`;
    await run('git', ['remote', 'add', 'origin', remote('another-org')]);
    const install = () => run('sh', ['-c', cloudInstallTemplate(origin)]);
    const downloads: { path: string; agent?: string; anonymous: boolean }[] = [];
    const observe = (req: http.IncomingMessage) => {
      downloads.push({
        path: (req.url ?? '').split('?')[0], agent: req.headers['user-agent'],
        anonymous: !['x-ai-access-key', 'ai-access-key', 'authorization', 'cookie'].some(k => k in req.headers),
      });
    };
    server.prependListener('request', observe);
    try {
      await install();
    } finally {
      server.off('request', observe);
    }
    expect(downloads).toEqual([
      { path: '/api/agent/setup.json', agent: 'curl/8.5.0', anonymous: true },
      { path: '/api/skills/cds-pack/download', agent: 'curl/8.5.0', anonymous: true },
    ]);
    await install(); // idempotent on a persisted cloud image
    const cli = path.join(tmpDir, '.agents/skills/cds/cli/cdscli.py');
    const keys = '/api/projects/alt-proj-id/agent-keys';
    const signed = await request(server, 'POST', keys, { projectAccess: 'rw', label: 'cloud test' });
    expect(signed.status).toBe(201);
    const key = signed.body.plaintext;
    const receipt = '?view=agent-setup&environment=cloud';
    const scoped = { 'X-AI-Access-Key': key };
    expect((await request(server, 'GET', '/api/projects/default' + receipt, undefined, scoped)).status).toBe(403);
    expect((await request(server, 'GET', '/api/projects/alt-proj-id' + receipt)).status).toBe(403);
    const unknown = await request(server, 'GET', '/api/projects/alt-proj-id' + receipt, undefined, scoped);
    expect(unknown.status).toBe(409);
    expect(unknown.body).toEqual({ error: 'repository_mismatch' });
    const check = async (...extra: string[]) => {
      const child = await execute('python3', [cli, 'setup-check', ...extra], {
        cwd, env: { ...env, CDS_HOST: origin, CDS_PROJECT_KEY: key },
      }).catch(e => e as { stdout: string; stderr: string });
      expect((child.stdout + child.stderr).includes(key)).toBe(false);
      return JSON.parse(child.stdout);
    };
    const list = async () => (await request(server, 'GET', keys)).body.keys;
    expect(JSON.stringify(await check())).toContain('repository_mismatch');
    expect((await list())[0].setupRead).toBeUndefined();
    await run('git', ['remote', 'set-url', 'origin', remote('Fixture')]);
    expect(JSON.stringify(await check('--expected-project', 'default'))).toContain('project_mismatch');
    expect((await list())[0].setupRead).toBeUndefined();
    expect(await check()).toMatchObject({ ok: true, data: { connected: true, projectId: 'alt-proj-id' } });
    expect(await list()).toMatchObject([{ id: signed.body.keyId, usable: true, setupRead: { environment: 'cloud' } }]);
    expect(fs.existsSync(path.join(cwd, '.cds'))).toBe(false);
    expect((await request(server, 'DELETE', keys + '/' + signed.body.keyId)).status).toBe(200);
    expect((await check()).ok).toBe(false);
    expect(await list()).toMatchObject([{ usable: false }]);
  }, 60000);

  it('sign + list + revoke happy path', async () => {
    // Sign
    const signRes = await request(server, 'POST', '/api/projects/default/agent-keys', {});
    expect(signRes.status).toBe(201);
    expect(signRes.body.plaintext).toMatch(/^cdsp_/);
    expect(typeof signRes.body.keyId).toBe('string');
    expect(typeof signRes.body.preview).toBe('string');
    const keyId = signRes.body.keyId as string;

    // List — should see one active key, no plaintext/hash exposed.
    const listRes = await request(server, 'GET', '/api/projects/default/agent-keys');
    expect(listRes.status).toBe(200);
    expect(listRes.body.keys).toHaveLength(1);
    const entry = listRes.body.keys[0];
    expect(entry.id).toBe(keyId);
    expect(entry.status).toBe('active');
    expect(entry.scope).toBe('rw');
    expect(entry.hash).toBeUndefined();
    expect(entry.plaintext).toBeUndefined();

    // Revoke
    const revokeRes = await request(
      server,
      'DELETE',
      `/api/projects/default/agent-keys/${keyId}`,
    );
    expect(revokeRes.status).toBe(200);

    // List again — still visible but revoked.
    const listRes2 = await request(server, 'GET', '/api/projects/default/agent-keys');
    expect(listRes2.status).toBe(200);
    expect(listRes2.body.keys).toHaveLength(1);
    expect(listRes2.body.keys[0].status).toBe('revoked');
    expect(listRes2.body.keys[0].revokedAt).toBeTruthy();
  });

  it('project-key authenticates requests against its own project', async () => {
    // Sign a key for 'default' (behind cookie auth, no header).
    const signRes = await request(server, 'POST', '/api/projects/default/agent-keys', {});
    expect(signRes.status).toBe(201);
    const plaintext = signRes.body.plaintext as string;

    // State service resolves the plaintext → same project.
    const match = stateService.findAgentKeyForAuth(plaintext);
    expect(match).not.toBeNull();
    expect(match!.projectId).toBe('default');

    // A request carrying the project key can PUT its own project.
    const putRes = await request(
      server,
      'PUT',
      '/api/projects/default',
      { description: 'touched by project key' },
      { 'X-AI-Access-Key': plaintext },
    );
    expect(putRes.status).toBe(200);
    expect(putRes.body.project.description).toBe('touched by project key');

    // And it can list / revoke within the same project.
    const listRes = await request(
      server,
      'GET',
      '/api/projects/default/agent-keys',
      undefined,
      { 'X-AI-Access-Key': plaintext },
    );
    expect(listRes.status).toBe(200);

    // assertProjectAccess helper: direct unit check too.
    const allow = assertProjectAccess({ cdsProjectKey: match! }, 'default');
    expect(allow).toBeNull();
  });

  it('project-key only discovers its bound project in the project list', async () => {
    const signRes = await request(server, 'POST', '/api/projects/default/agent-keys', {});
    expect(signRes.status).toBe(201);
    const plaintext = signRes.body.plaintext as string;

    const scopedList = await request(
      server,
      'GET',
      '/api/projects',
      undefined,
      { 'X-AI-Access-Key': plaintext },
    );
    expect(scopedList.status).toBe(200);
    expect(scopedList.body.total).toBe(1);
    expect(scopedList.body.projects.map((project: Project) => project.id)).toEqual(['default']);

    const unscopedList = await request(server, 'GET', '/api/projects');
    expect(unscopedList.status).toBe(200);
    expect(unscopedList.body.total).toBe(2);
    expect(unscopedList.body.projects.map((project: Project) => project.id).sort()).toEqual([
      'alt-proj-id',
      'default',
    ]);
  });

  it('project-key is refused on a different project (403 project_mismatch)', async () => {
    // Sign a key under 'default'.
    const signRes = await request(server, 'POST', '/api/projects/default/agent-keys', {});
    const plaintext = signRes.body.plaintext as string;

    // Attempt to PUT a different project with the default-project key.
    const res = await request(
      server,
      'PUT',
      '/api/projects/alt-proj-id',
      { description: 'should be rejected' },
      { 'X-AI-Access-Key': plaintext },
    );
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('project_mismatch');
    expect(res.body.expected).toBe('default');
    expect(res.body.got).toBe('alt-proj-id');

    // Read routes must use the same scope guard. Filtering only the project
    // list is insufficient because callers can address a known id directly.
    const getRes = await request(
      server,
      'GET',
      '/api/projects/alt-proj-id',
      undefined,
      { 'X-AI-Access-Key': plaintext },
    );
    expect(getRes.status).toBe(403);
    expect(getRes.body.error).toBe('project_mismatch');

    const listOtherKeysRes = await request(
      server,
      'GET',
      '/api/projects/alt-proj-id/agent-keys',
      undefined,
      { 'X-AI-Access-Key': plaintext },
    );
    expect(listOtherKeysRes.status).toBe(403);
    expect(listOtherKeysRes.body.error).toBe('project_mismatch');

    // And DELETE of the other project's keys is equally blocked.
    const delRes = await request(
      server,
      'DELETE',
      '/api/projects/alt-proj-id/agent-keys/whatever',
      undefined,
      { 'X-AI-Access-Key': plaintext },
    );
    expect(delRes.status).toBe(403);
    expect(delRes.body.error).toBe('project_mismatch');

    // Creating a new project is also refused for project-keys.
    const createRes = await request(
      server,
      'POST',
      '/api/projects',
      { name: 'Should Fail' },
      { 'X-AI-Access-Key': plaintext },
    );
    expect(createRes.status).toBe(403);
    expect(createRes.body.error).toBe('project_key_cannot_create');
  });

  it('assertProjectAccess is a no-op when no project key is attached', () => {
    // Bootstrap-key / cookie-auth case: cdsProjectKey undefined.
    expect(assertProjectAccess({}, 'anything')).toBeNull();
    expect(assertProjectAccess({ cdsProjectKey: undefined }, 'anything')).toBeNull();
  });
});
