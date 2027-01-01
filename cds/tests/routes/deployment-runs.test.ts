import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeploymentRunsRouter } from '../../src/routes/deployment-runs.js';
import { DeploymentRunService } from '../../src/services/deployment-run.js';
import { DeploymentVersionService } from '../../src/services/deployment-version.js';
import { DeploymentDiagnosisService } from '../../src/services/deployment-diagnosis.js';
import { StateService } from '../../src/services/state.js';

interface TestResponse {
  status: number;
  body: any;
  raw: string;
}

describe('Deployment runs router', () => {
  let tmpDir: string;
  let stateService: StateService;
  let runService: DeploymentRunService;
  let server: http.Server;
  let nextId: number;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-deployment-runs-route-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'));
    stateService.load();
    for (const projectId of ['p1', 'p2']) {
      stateService.addProject({ id: projectId, slug: projectId, name: projectId } as any);
      stateService.addBranch({
        id: `b-${projectId}`,
        projectId,
        branch: `feat/${projectId}`,
        worktreePath: `/tmp/${projectId}`,
        services: {},
        status: 'idle',
        createdAt: '2026-07-10T00:00:00.000Z',
      });
    }
    nextId = 1;
    runService = new DeploymentRunService(stateService, {
      idFactory: () => `dr_${nextId++}`,
      now: () => new Date('2026-07-10T01:00:00.000Z'),
    });

    const app = express();
    app.use((req, _res, next) => {
      const projectId = req.header('x-test-project');
      if (projectId) (req as any).cdsProjectKey = { projectId, keyId: 'test' };
      next();
    });
    app.use('/api', createDeploymentRunsRouter({
      deploymentRunService: runService,
      deploymentDiagnosisService: new DeploymentDiagnosisService(
        runService,
        new DeploymentVersionService(stateService),
        { explain: async () => ({ summary: '结构化事实表明构建失败', actions: ['修复编译错误'] }) },
      ),
      assertProjectAccess: (req, projectId) => {
        const key = (req as any).cdsProjectKey as { projectId: string } | undefined;
        return !key || key.projectId === projectId
          ? null
          : { status: 403, body: { error: 'project_mismatch' } };
      },
      pollIntervalMs: 50,
      heartbeatIntervalMs: 1_000,
    }));
    server = app.listen(0);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stateService.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('scopes list results to a project key and omits event payloads', async () => {
    await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    await runService.begin({ projectId: 'p2', branchId: 'b-p2', trigger: 'webhook' });

    const response = await request(server, 'GET', '/api/deployment-runs', undefined, {
      'x-test-project': 'p1',
    });

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.runs[0]).toMatchObject({ id: 'dr_1', projectId: 'p1', eventCount: 1 });
    expect(response.body.runs[0].latestEvent).toMatchObject({ seq: 1, status: 'pending' });
    expect(response.body.runs[0]).not.toHaveProperty('events');
  });

  it('rejects an invalid status filter', async () => {
    const response = await request(server, 'GET', '/api/deployment-runs?status=unknown');
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('状态无效');
  });

  it('enforces project access for run detail', async () => {
    await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    const response = await request(server, 'GET', '/api/deployment-runs/dr_1', undefined, {
      'x-test-project': 'p2',
    });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe('project_mismatch');
  });

  it('resumes terminal SSE output after the requested sequence', async () => {
    await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    runService.transition('dr_1', 'preparing', { phase: 'pull', message: '正在准备源码' });
    runService.fail('dr_1', {
      code: 'cds.test.failed',
      owner: 'code',
      retryable: false,
      summary: '测试失败',
      phase: 'pull',
      evidenceRefs: [],
    });

    const response = await request(server, 'GET', '/api/deployment-runs/dr_1/stream?afterSeq=1');

    expect(response.status).toBe(200);
    expect(response.raw).toContain('event: snapshot');
    expect(response.raw).toContain('id: 2');
    expect(response.raw).toContain('id: 3');
    expect(response.raw).not.toContain('id: 1\n');
    expect(response.raw).toContain('event: done');
    expect(response.raw).toContain('"status":"failed"');
  });

  it('returns deterministic diagnosis and streams visible AI explanation stages', async () => {
    await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    runService.fail('dr_1', {
      code: 'build.compile.typescript', owner: 'code', retryable: false,
      summary: 'TypeScript 编译失败', phase: 'build', evidenceRefs: ['deployment-run:dr_1:event:1'],
      suggestedAction: '修复首个类型错误',
    });

    const deterministic = await request(server, 'GET', '/api/deployment-runs/dr_1/diagnosis');
    expect(deterministic.status).toBe(200);
    expect(deterministic.body.diagnosis).toMatchObject({
      runId: 'dr_1',
      failure: { code: 'build.compile.typescript', owner: 'code' },
      ai: { status: 'ready' },
    });

    const stream = await request(server, 'GET', '/api/deployment-runs/dr_1/diagnosis/stream?ai=1');
    expect(stream.status).toBe(200);
    expect(stream.raw).toContain('event: facts-ready');
    expect(stream.raw).toContain('event: ai-stage');
    expect(stream.raw).toContain('AI Gateway 正在解释结构化部署事实');
    expect(stream.raw).toContain('event: explanation');
    expect(stream.raw).toContain('结构化事实表明构建失败');
    expect(stream.raw).toContain('event: complete');
  });

  it('shows a read-only review for an old SQL Server upgrade in every deployment view', async () => {
    const run = await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    runService.fail(run.id, {
      code: 'deploy.unknown', owner: 'unknown', retryable: true, phase: 'ready', serviceId: 'api',
      summary: 'api: 升级结果未确认。请核实备份、迁移历史和授权，勿重复执行。',
      evidenceRefs: ['deployment-run:dr_1:event:2'], suggestedAction: '直接重试',
    });
    const original = structuredClone(runService.get(run.id));
    const [list, detail, stream, diagnostic] = await Promise.all(
      ['', '/dr_1', '/dr_1/stream', '/dr_1/diagnosis'].map(suffix =>
        request(server, 'GET', '/api/deployment-runs' + suffix)),
    );
    for (const response of [list, detail, stream, diagnostic]) {
      expect(response.status).toBe(200);
      expect(response.raw).not.toContain('直接重试');
      expect(response.raw).toContain('sqlserver_upgrade_unknown');
    }
    const { diagnosis } = diagnostic.body;
    for (const item of [list.body.runs[0], detail.body.run, diagnosis, diagnosis.facts.run]) {
      expect(item.failure).toMatchObject({ retryable: false, phase: 'ready', serviceId: 'api',
        evidenceRefs: ['deployment-run:dr_1:event:2'] });
    }
    expect(diagnosis.headline).toContain('SQL Server 预览库升级结果待核实');
    expect(diagnosis.actions).toEqual([expect.stringMatching(/只读.*备份.*迁移历史.*授权/)]);
    expect(diagnosis.actions).toEqual(diagnosis.path.actions);
    expect(runService.get(run.id)).toEqual(original);
  });

  it('recognizes a legacy rejected mount in every read model without overwriting its original evidence', async () => {
    const run = await runService.begin({ projectId: 'p1', branchId: 'b-p1', trigger: 'manual' });
    runService.append(run.id, {
      phase: 'artifact-check', status: 'pending', level: 'info', message: '镜像核验通过',
      detail: { runId: run.id, executorId: 'local', outcome: 'ready', requiredProfiles: 1, checkpointedProfiles: 1,
        pullRequests: 1, pullsSucceeded: 1, reusedImages: 0, stepsMs: { pull: 21642 } },
    });
    const summary = "unsafe_deployment_storage: 服务 'cds-cds-self' 的新挂载计划被拒绝 (storage-bind-pin-required)；保留原容器与数据，请提供明确的安全存储绑定。";
    runService.append(run.id, {
      phase: 'deploy', status: 'error', level: 'error',
      message: `部署整体失败: ${summary}\nUnsafeDeploymentStorageError: ${summary}\n    at /private/server/container.js:123`,
    });
    runService.fail(run.id, {
      code: 'deploy.unknown', owner: 'unknown', retryable: true, phase: 'deploy',
      summary, evidenceRefs: ['deployment-run:dr_1:event:3'], suggestedAction: '直接重试',
    });
    const original = structuredClone(runService.get(run.id));
    const [list, detail, stream, diagnostic] = await Promise.all(
      ['', '/dr_1', '/dr_1/stream?afterSeq=2', '/dr_1/diagnosis'].map(suffix =>
        request(server, 'GET', '/api/deployment-runs' + suffix)),
    );
    const { diagnosis } = diagnostic.body;
    for (const response of [list, detail, stream, diagnostic]) {
      expect(response.status).toBe(200);
      expect(response.raw).not.toMatch(/unsafe_deployment_storage|private\/server|直接重试/);
      expect(response.raw).toContain('config.storage.bind_pin_required');
    }
    expect(stream.raw).toContain('id: 3\n');
    expect(stream.raw).not.toContain('id: 2\n');
    for (const item of [list.body.runs[0], detail.body.run, diagnosis, diagnosis.facts.run]) {
      expect(item.failure).toMatchObject({
        code: 'config.storage.bind_pin_required', owner: 'config', serviceId: 'cds-cds-self', retryable: false,
        evidenceRefs: ['deployment-run:dr_1:event:3'],
      });
    }
    expect(diagnosis.path.nodes.find((node: any) => node.state === 'blocked')?.label).toBe('存储挂载');
    expect(diagnosis.path).toMatchObject({ service: 'cds-cds-self', executor: 'local', eventSeq: 2 });
    expect(diagnosis.path.evidence).toContain('镜像核验已通过（1/1）');
    expect(diagnosis.actions).toEqual(diagnosis.path.actions);
    expect(runService.get(run.id)).toEqual(original);
  });
});

async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const address = server.address() as { port: number };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      path: urlPath,
      method,
      headers: {
        Accept: 'application/json, text/event-stream',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      res.on('end', () => {
        let parsed: any = raw;
        if (String(res.headers['content-type'] || '').includes('application/json') && raw) {
          parsed = JSON.parse(raw);
        }
        resolve({ status: res.statusCode || 0, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
