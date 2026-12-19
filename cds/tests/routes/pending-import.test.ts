/**
 * Tests for the pending-import router — agent-submitted CDS compose
 * YAML awaiting operator approval.
 *
 * Covers the lifecycle:
 *   1. POST /api/projects/:id/pending-import (agent submits)
 *   2. GET  /api/pending-imports           (dashboard lists pending)
 *   3. GET  /api/pending-imports/:id       (drawer fetches full YAML)
 *   4. POST /api/pending-imports/:id/approve (operator approves → apply)
 *   5. POST /api/pending-imports/:id/reject  (operator rejects → audit)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import yaml from 'js-yaml';
import { createPendingImportRouter } from '../../src/routes/pending-import.js';
import { StateService } from '../../src/services/state.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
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

const SAMPLE_YAML = `
x-cds-project:
  name: "Sample"
  description: "test compose"

x-cds-env:
  JWT_SECRET: "s3cret"
  MONGO_DB_NAME: "prdagent-test"

services:
  api:
    image: mcr.microsoft.com/dotnet/sdk:8.0
    working_dir: /app
    volumes:
      - ./prd-api:/app
    ports:
      - "5000"
    environment:
      ASPNETCORE_ENVIRONMENT: "Development"
    command: dotnet run --urls http://0.0.0.0:5000

  mongodb:
    image: mongo:7
    ports:
      - "27017"
`;

describe('Pending-import router', () => {
  let tmpDir: string;
  let stateService: StateService;
  let server: http.Server;
  let projectId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-pending-import-'));
    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();

    // Seed a non-legacy project (clone ready) for submission tests.
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'proj1',
      slug: 'sample',
      name: 'Sample',
      kind: 'git',
      cloneStatus: 'ready',
      createdAt: now,
      updatedAt: now,
    });
    projectId = 'proj1';

    const app = express();
    app.use(express.json());
    app.use('/api', createPendingImportRouter({ stateService }));

    server = app.listen(0);
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('POST /api/projects/:id/pending-import', () => {
    it('accepts a valid submission and returns importId + summary', async () => {
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'Claude Code',
        purpose: 'test import',
        composeYaml: SAMPLE_YAML,
      });
      expect(res.status).toBe(201);
      expect(res.body.importId).toMatch(/^[a-f0-9]{12}$/);
      expect(res.body.summary.addedProfiles).toContain('api');
      expect(res.body.summary.addedInfra).toContain('mongodb');
      expect(res.body.summary.addedEnvKeys).toEqual(
        expect.arrayContaining(['JWT_SECRET', 'MONGO_DB_NAME']),
      );
      expect(res.body.approveUrl).toContain(res.body.importId);
    });

    it('rejects an empty agentName with 400', async () => {
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: '',
        composeYaml: SAMPLE_YAML,
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('agentName');
    });

    it('rejects empty composeYaml with 400', async () => {
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'x',
        composeYaml: '',
      });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe('composeYaml');
    });

    it('rejects unparseable YAML with 400 parse_failed', async () => {
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'x',
        composeYaml: 'this is not yaml: services: [{{{{',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('parse_failed');
    });

    it('returns 404 for unknown project', async () => {
      const res = await request(server, 'POST', '/api/projects/no-such/pending-import', {
        agentName: 'x',
        composeYaml: SAMPLE_YAML,
      });
      expect(res.status).toBe(404);
    });

    it('returns 409 when target project clone is not ready', async () => {
      stateService.updateProject(projectId, { cloneStatus: 'cloning' });
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'x',
        composeYaml: SAMPLE_YAML,
      });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('project_not_ready');
    });

    it('returns 413 on oversized composeYaml', async () => {
      const huge = 'x'.repeat(300_000);
      const res = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'x',
        composeYaml: huge,
      });
      expect(res.status).toBe(413);
    });
  });

  describe('GET /api/pending-imports', () => {
    it('lists pending items, pending first, with counters', async () => {
      // Seed two submissions
      await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', purpose: 'first', composeYaml: SAMPLE_YAML,
      });
      await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'B', purpose: 'second', composeYaml: SAMPLE_YAML,
      });
      const res = await request(server, 'GET', '/api/pending-imports');
      expect(res.status).toBe(200);
      expect(res.body.pendingCount).toBe(2);
      expect(res.body.imports).toHaveLength(2);
      // Raw YAML must NOT leak in the list view
      expect(res.body.imports[0].composeYaml).toBeUndefined();
      expect(res.body.imports[0].summary.addedProfiles).toContain('api');
    });
  });

  describe('GET /api/pending-imports/:id', () => {
    it('returns the full record including raw YAML', async () => {
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML,
      });
      const res = await request(server, 'GET', `/api/pending-imports/${create.body.importId}`);
      expect(res.status).toBe(200);
      expect(res.body.import.composeYaml).toContain('services:');
    });

    it('returns 404 for unknown id', async () => {
      const res = await request(server, 'GET', '/api/pending-imports/nope');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/pending-imports/:id/approve', () => {
    const fullSource = `services:
  api:
    image: example/api:1
    ports: ["8080"]
    labels: {cds.prebuilt-image: "true", cds.role: api}
    environment: {TOKEN: original-private-fixture}
  web:
    image: example/web:1
    ports: ["80"]
    labels: {cds.prebuilt-image: "true", cds.role: web, cds.path-prefix: /}
x-cds-env: {JWT_SECRET: original-project-fixture}
x-cds-deploy-modes:
  web:
    express: {image: example/web:1, prebuilt: true}
`;
    const partialSource = `services:
  web:
    image: example/web:1
    ports: ["80"]
    labels: {cds.prebuilt-image: "true", cds.role: web, cds.path-prefix: /}
x-cds-deploy-modes:
  web:
    static-files:
      image: example/web:1
      prebuilt: true
      staticWeb: {imagePath: /usr/share/nginx/html, browserOnly: true}
`;

    it('merges a partial approval into the complete source without applying other services or env', async () => {
      const version = stateService.setProjectCompose(projectId, fullSource, 'manual-edit');
      stateService.setCustomEnvVar('JWT_SECRET', 'runtime-secret-fixture', projectId);
      stateService.addBuildProfile({ id: 'api-sample', projectId, name: 'api', dockerImage: 'example/api:1',
        workDir: '.', containerPort: 8080, env: { TOKEN: 'runtime-private-fixture' } });
      stateService.addBuildProfile({ id: 'web-sample', projectId, name: 'web', dockerImage: 'example/web:1',
        workDir: '.', containerPort: 80, activeDeployMode: 'express',
        deployModes: { express: { dockerImage: 'example/web:1', prebuiltImage: true } } });
      const apiBefore = structuredClone(stateService.getBuildProfile('api-sample'));
      const submitted = await request(server, 'POST', `/api/projects/${projectId}/pending-import`,
        { agentName: 'A', composeYaml: partialSource });
      const result = await request(server, 'POST', `/api/pending-imports/${submitted.body.importId}/approve`,
        { mergeSource: true, expectedComposeVersion: version });
      expect(result.status).toBe(200);
      expect(result.body.appliedProfiles).toEqual(['web-sample']);
      expect(result.body.appliedEnvKeys).toEqual([]);
      expect(stateService.getBuildProfile('api-sample')).toEqual(apiBefore);
      expect(stateService.getCustomEnv(projectId).JWT_SECRET).toBe('runtime-secret-fixture');
      const merged = yaml.load(stateService.getProject(projectId)!.composeYaml!) as any;
      const original = yaml.load(fullSource) as any;
      expect(merged.services.api).toEqual(original.services.api);
      expect(merged['x-cds-env']).toEqual(original['x-cds-env']);
      expect(Object.keys(merged['x-cds-deploy-modes'].web)).toEqual(['express', 'static-files']);
      expect(Object.keys(stateService.getBuildProfile('web-sample')!.deployModes!)).toEqual(['express', 'static-files']);
      expect(stateService.getBuildProfile('web-sample')!.activeDeployMode).toBe('express');
      expect(result.body.composeVersion).toBe(version + 1);
    });

    it.each(['stale-version', 'missing-version', 'missing-source', 'global-env', 'unknown-service'])
      ('refuses unsafe partial source merging before any state mutation: %s', async kind => {
        const version = stateService.setProjectCompose(projectId, fullSource, 'manual-edit');
        const source = kind === 'global-env' ? `${partialSource}\nx-cds-env: {ADDED: value}\n`
          : kind === 'unknown-service' ? partialSource.replaceAll('web:', 'other:') : partialSource;
        const submitted = await request(server, 'POST', `/api/projects/${projectId}/pending-import`,
          { agentName: 'A', composeYaml: source });
        expect(submitted.status).toBe(201);
        if (kind === 'missing-source') stateService.updateProject(projectId, { composeYaml: undefined });
        const before = JSON.stringify(stateService.getState());
        const result = await request(server, 'POST', `/api/pending-imports/${submitted.body.importId}/approve`,
          { mergeSource: true, ...(kind === 'missing-version' ? {} : { expectedComposeVersion: kind === 'stale-version' ? version - 1 : version }) });
        expect(result.status).toBe(409);
        expect(JSON.stringify(stateService.getState())).toBe(before);
        expect(stateService.getPendingImport(submitted.body.importId)?.status).toBe('pending');
      });

    it('stateful compose approval remains pending and publishes no config before explicit new-only allocation',async()=>{
      const created=await request(server,'POST',`/api/projects/${projectId}/pending-import`,{agentName:'A',composeYaml:SAMPLE_YAML});
      const before=JSON.stringify(stateService.getState());
      const result=await request(server,'POST',`/api/pending-imports/${created.body.importId}/approve`);
      expect(result.status).toBe(409);expect(result.body.error).toBe('storage-provision-new-only-required');expect(JSON.stringify(stateService.getState())).toBe(before);expect(stateService.getPendingImport(created.body.importId)?.status).toBe('pending');
    });

    it('applies profiles, env, and stateless infra to the target project', async () => {
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML.replace('image: mongo:7','image: example/stateless-infra:1'),
      });
      const importId = create.body.importId;

      const saves = vi.spyOn(stateService, 'save');
      const res = await request(server, 'POST', `/api/pending-imports/${importId}/approve`);
      const writes = saves.mock.calls.map(([hints]) => hints);
      saves.mockRestore();
      expect(writes.every(hints => Boolean(hints?.length))).toBe(true);
      expect(writes).toContainEqual([{ kind: 'global' }, { kind: 'projects', id: projectId }]);
      expect(res.status).toBe(200);
      expect(res.body.applied).toBe(true);
      // Non-legacy project → id is suffixed with project slug
      expect(res.body.appliedProfiles).toContain('api-sample');
      expect(res.body.appliedInfra).toContain('mongodb');
      expect(res.body.appliedEnvKeys).toEqual(
        expect.arrayContaining(['JWT_SECRET', 'MONGO_DB_NAME']),
      );

      // State reflects the apply
      const profile = stateService.getBuildProfile('api-sample');
      expect(profile).toBeDefined();
      expect(profile?.projectId).toBe(projectId);

      const infra = stateService.getInfraServicesForProject(projectId);
      const mongo = infra.find((s) => s.id === 'mongodb');
      expect(mongo).toBeDefined();
      // Regression for the P1 isolation gap: importing infra into a
      // non-legacy project must scope the container name with the
      // project's slug (matches the manual create path at
      // branches.ts:4300-4302). Otherwise two projects each importing
      // "mongodb" both get `cds-infra-mongodb` and collide on docker run.
      expect(mongo!.containerName).toBe('cds-infra-sample-mongodb');

      // 2026-04-18: pending-import writes into the target project's
      // scope so env keys don't leak cross-project. Passing projectId
      // merges _global + project overrides.
      const env = stateService.getCustomEnv(projectId);
      expect(env['JWT_SECRET']).toBe('s3cret');

      // Item itself marked approved
      const updated = stateService.getPendingImport(importId)!;
      expect(updated.status).toBe('approved');
      expect(updated.decidedAt).toBeDefined();
    });

    it('imported infra into the legacy default project keeps the bare cds-infra-<id> name', async () => {
      // Legacy projects (legacyFlag=true) keep the historical bare
      // container name for back-compat with already-running containers.
      // This mirrors branches.ts:4300-4302 which uses the same
      // legacyFlag-conditioned formula.
      const now = new Date().toISOString();
      stateService.addProject({
        id: 'default',
        slug: 'default',
        name: 'Legacy Default',
        kind: 'legacy',
        legacyFlag: true,
        createdAt: now,
        updatedAt: now,
      });
      const create = await request(server, 'POST', `/api/projects/default/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML.replace('image: mongo:7','image: example/stateless-infra:1'),
      });
      // The seeded default project mimics a migrated legacy instance;
      // clone status is absent so the not-ready guard doesn't fire.
      const importId = create.body.importId;
      const res = await request(server, 'POST', `/api/pending-imports/${importId}/approve`);
      expect(res.status).toBe(200);
      const infra = stateService.getInfraServicesForProject('default');
      const mongo = infra.find((s) => s.id === 'mongodb');
      expect(mongo).toBeDefined();
      expect(mongo!.containerName).toBe('cds-infra-mongodb');
    });

    it('refuses to approve twice', async () => {
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML.replace('image: mongo:7','image: example/stateless-infra:1'),
      });
      const importId = create.body.importId;
      await request(server, 'POST', `/api/pending-imports/${importId}/approve`);
      const res = await request(server, 'POST', `/api/pending-imports/${importId}/approve`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('already_decided');
    });

    it('does not clobber existing env keys', async () => {
      stateService.setCustomEnvVar('JWT_SECRET', 'pre-existing');
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML.replace('image: mongo:7','image: example/stateless-infra:1'),
      });
      await request(server, 'POST', `/api/pending-imports/${create.body.importId}/approve`);
      const env = stateService.getCustomEnv();
      expect(env['JWT_SECRET']).toBe('pre-existing');
    });

    it('migrates repo-structural provider contract without clobbering secrets', async () => {
      stateService.setCustomEnvVar('ASSETS_PROVIDER', 'tencentCos', projectId);
      stateService.setCustomEnvVar('JWT_SECRET', 'operator-secret', projectId);
      const composeYaml = `
x-cds-env:
  ASSETS_PROVIDER: cloudflareR2
  ASSETS_EXPECTED_PROVIDER: cloudflareR2
  JWT_SECRET: repo-secret
services:
  api:
    image: node:20
    command: node server.js
`;
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml,
      });
      expect(create.body.summary.addedEnvKeys).toEqual(
        expect.arrayContaining(['ASSETS_PROVIDER', 'ASSETS_EXPECTED_PROVIDER']),
      );
      const res = await request(
        server,
        'POST',
        `/api/pending-imports/${create.body.importId}/approve`,
      );

      expect(res.status).toBe(200);
      expect(res.body.appliedEnvKeys).toEqual(
        expect.arrayContaining(['ASSETS_PROVIDER', 'ASSETS_EXPECTED_PROVIDER']),
      );
      const env = stateService.getCustomEnv(projectId);
      expect(env.ASSETS_PROVIDER).toBe('cloudflareR2');
      expect(env.ASSETS_EXPECTED_PROVIDER).toBe('cloudflareR2');
      expect(env.JWT_SECRET).toBe('operator-secret');
    });
  });

  describe('POST /api/pending-imports/:id/reject', () => {
    it('marks rejected without applying', async () => {
      const create = await request(server, 'POST', `/api/projects/${projectId}/pending-import`, {
        agentName: 'A', composeYaml: SAMPLE_YAML,
      });
      const importId = create.body.importId;

      const res = await request(server, 'POST', `/api/pending-imports/${importId}/reject`, {
        reason: 'wrong project',
      });
      expect(res.status).toBe(200);
      expect(res.body.rejected).toBe(true);

      const updated = stateService.getPendingImport(importId)!;
      expect(updated.status).toBe('rejected');
      expect(updated.rejectReason).toBe('wrong project');

      // Nothing was applied
      expect(stateService.getBuildProfile('api-sample')).toBeUndefined();
    });
  });
});
