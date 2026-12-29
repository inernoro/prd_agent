import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';

// 环境免疫:本套件的 createServer 会读 CDS_USERNAME / CDS_PASSWORD 决定是否开
// basic auth。开发机/Agent 沙箱常为连接远端 CDS 配置这两个变量,导致所有
// 未带凭据的请求 401、10 个用例假红(2026-07-21 排查:main 基线即红,曾被
// 误判为分支回归)。套件级摘除 + 恢复;需要 auth 的用例(public-status)自行
// 显式 set/restore,不受影响。
const AUTH_ENV_KEYS = [
  'CDS_AUTH_MODE',
  'CDS_USERNAME',
  'CDS_PASSWORD',
  'CDS_BASIC_SESSION_GENERATION',
  'CDS_PUBLIC_BASE_URL',
  'CDS_GITHUB_CLIENT_ID',
  'CDS_GITHUB_CLIENT_SECRET',
  'CDS_ACCOUNT_GITHUB_CLIENT_ID',
  'CDS_ACCOUNT_GITHUB_CLIENT_SECRET',
  'CDS_GOOGLE_CLIENT_ID',
  'CDS_GOOGLE_CLIENT_SECRET',
  'CDS_PASSKEYS_ENABLED',
  'CDS_HOSTED_SSO_ENABLED',
  'CDS_SYSTEM_PASSWORD_APPROVER_IDS',
  'CDS_SSO_ENABLED',
  'CDS_SSO_AUTHORIZATION_URL',
  'CDS_SSO_TOKEN_URL',
  'CDS_SSO_CLIENT_ID',
  'CDS_SSO_CLIENT_SECRET',
  'CDS_PUBLIC_HEALTH_DETAILS',
] as const;
const savedAuthEnv = new Map<string, string | undefined>();
beforeAll(() => {
  for (const key of AUTH_ENV_KEYS) {
    savedAuthEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterAll(() => {
  for (const key of AUTH_ENV_KEYS) {
    const value = savedAuthEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { auditApiLabels, createServer, installSpaFallback, resolveApiLabel } from '../../src/server.js';
import { createClusterRouter } from '../../src/routes/cluster.js';
import { createSchedulerRouter } from '../../src/scheduler/routes.js';
import { StateService } from '../../src/services/state.js';
import { EngineeringPlanningService } from '../../src/services/engineering-planning.js';
import { registryStore } from '../../src/services/registry-access.js';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { ExecutorRegistry } from '../../src/scheduler/executor-registry.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { WorktreeService } from '../../src/services/worktree.js';
import type { CdsConfig } from '../../src/types.js';
import type { ServerEventLogSink, ServerEventRecord } from '../../src/services/server-event-log-store.js';
import type { ActiveHttpRequestRecord, HttpActiveRequestFilter, HttpLogRecord, HttpLogSink } from '../../src/services/http-log-store.js';
import { loadCdsEnvFile } from '../../src/load-env.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
/**
 * Integration regression test: verifies that routes mounted after the
 * base createServer() (scheduler + cluster) are reachable and return
 * JSON — not the dashboard's index.html.
 *
 * The bug this test guards against: the original createServer() installed
 * `app.get('*', ...)` as a SPA fallback at the bottom of the middleware
 * stack. Any `/api/*` route mounted later (in index.ts) was shadowed by
 * that catch-all and got index.html back instead of reaching its handler.
 * Production saw "无法查询集群状态" toasts because the dashboard's fetch
 * of /api/cluster/status received 200 text/html and res.json() threw.
 *
 * Fix: `installSpaFallback()` is a separate exported helper that index.ts
 * calls AFTER all dynamic routes are mounted. This test recreates that
 * ordering discipline in miniature and asserts that:
 *
 *   1. /api/cluster/status returns JSON (not HTML)
 *   2. /api/executors/capacity returns JSON (not HTML)
 *   3. An unknown path like /arbitrary-page still falls through to HTML
 *   4. An unknown /api/* path returns JSON 404-ish, never HTML
 */

function makeConfig(overrides: Partial<CdsConfig> = {}): CdsConfig {
  return {
    repoRoot: '/tmp/cds-integration-test',
    worktreeBase: '/tmp/cds-integration-test/worktrees',
    masterPort: 9900,
    workerPort: 5500,
    dockerNetwork: 'cds-network',
    portStart: 10001,
    sharedEnv: {},
    jwt: { secret: 'test-secret', issuer: 'prdagent' },
    mode: 'standalone',
    executorPort: 9901,
    rootDomains: ['test.example.org'],
    ...overrides,
  };
}

interface HttpResponse {
  status: number;
  contentType: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}

async function request(
  server: http.Server,
  urlPath: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: urlPath, method: 'GET', headers },
      (res) => {
        let raw = '';
        res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
        res.on('end', () => {
          resolve({
            status: res.statusCode!,
            contentType: (res.headers['content-type'] || '').toString(),
            body: raw,
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function requestJson(
  server: http.Server,
  method: string,
  urlPath: string,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      res.on('end', () => resolve({
        status: res.statusCode!,
        contentType: (res.headers['content-type'] || '').toString(),
        body: raw,
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function requestRaw(
  server: http.Server,
  method: string,
  urlPath: string,
  payload: string | Buffer,
  headers: http.OutgoingHttpHeaders = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      res.on('end', () => resolve({
        status: res.statusCode!,
        contentType: (res.headers['content-type'] || '').toString(),
        body: raw,
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function startForwarderActiveServer(active: ActiveHttpRequestRecord[]): Promise<http.Server> {
  const forwarder = http.createServer((req, res) => {
    if ((req.url || '').startsWith('/__forwarder/active')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        active,
        total: active.length,
        generatedAt: new Date().toISOString(),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>((resolve) => forwarder.listen(0, '127.0.0.1', resolve));
  return forwarder;
}

describe('Server route ordering (regression)', () => {
  it('运维操作名覆盖实际注册的 API 路由', () => {
    expect(auditApiLabels(buildRealServerWithEvents([]))).toEqual([]);
    expect(resolveApiLabel('POST', '/api/projects/demo/design/boards/b1/fidelity-check')).toBe('核对草稿保真度');
    expect(resolveApiLabel('POST', '/api/projects/demo/design/drafts/b1/fidelity-check')).toBe('核对草稿保真度');
    expect(resolveApiLabel('GET', '/api/projects/demo/design/boards/b1/fidelity-check')).not.toBe('核对草稿保真度');
  });

  it('运行时区分授权、预览、资源读写和评审重试，不吞相邻路径', () => {
    const resource = '/api/branches/feature-a/resources/db-1';
    expect(resolveApiLabel('GET', resource + '/backups')).toBe('列出分支资源备份');
    expect(resolveApiLabel('POST', resource + '/backups')).toBe('创建分支资源备份');
    expect(resolveApiLabel('POST', resource + '/data/query-write')).toBe('执行分支数据库写入');
    expect(resolveApiLabel('GET', resource + '/extra/backups')).toBe('');
    expect(resolveApiLabel('POST', '/api/projects/demo/agent-sessions/s1/tool-approvals/a1')).toBe('处理智能体工具审批');
    expect(resolveApiLabel('POST', '/api/branches/demo/preview-address/verify')).toBe('验证分支预览地址');
    expect(resolveApiLabel('GET', '/api/code-reviews/settings')).toBe('查看代码评审设置');
    expect(resolveApiLabel('GET', '/api/code-reviews/cr1')).toBe('查看代码评审详情');
    expect(resolveApiLabel('POST', '/api/code-reviews/cr1/delivery/retry')).toBe('重试投递代码评审结果');
  });

  it('主控未就绪不开始工程巡检，深探失败保留 503，兜底启动三项任务一次', async () => {
    const removals = vi.spyOn(EngineeringPlanningService.prototype, 'sweepRecordedRemovals').mockResolvedValue(undefined);
    const files = vi.spyOn(EngineeringPlanningService.prototype, 'scanGithubFileAnchors').mockResolvedValue(0);
    const pairs = vi.spyOn(EngineeringPlanningService.prototype, 'sweepDuplicatePairs').mockResolvedValue(undefined);
    try {
      const ready = vi.fn();
      let release!: () => void;
      const app = buildRealServerWithEvents([], state => {
        const createdAt = new Date().toISOString();
        state.addProject({ id: 'check', slug: 'check', name: 'check', kind: 'git', createdAt, updatedAt: createdAt });
      }, undefined, { deferPlanningSweep: start => { release = start; }, onLocalDashboardReady: ready });
      server = await startServer(app);
      const probe = await request(server, '/healthz?probe=routes');
      expect(probe.status).toBe(503);
      expect(ready).not.toHaveBeenCalled();
      expect(removals).not.toHaveBeenCalled();
      release();
      release();
      await vi.waitFor(() => expect(pairs).toHaveBeenCalled());
      for (const step of [removals, files, pairs]) {
        expect(step.mock.calls.filter(([id]) => id === 'check')).toHaveLength(1);
      }
    } finally {
      removals.mockRestore();
      files.mockRestore();
      pairs.mockRestore();
    }
  });

  it('直连健康路径变体脱敏但保留真实故障状态，并兼容显式诊断与深探', async () => {
    const app = buildRealServerWithEvents([]);
    server = await startServer(app);
    for (const url of ['/healthz', '/healthz/', '/HEALTHZ', '/HeAlThZ/?lightweight=0']) {
      const result = await request(server, url);
      expect(result.status).toBe(503); // 本夹具未提供可用 Docker，不能伪装为健康。
      expect(JSON.parse(result.body)).toEqual({ ok: false, port: 9900 });
      expect(result.headers['x-powered-by']).toBeUndefined();
    }
    expect(JSON.parse((await request(server, '/healthz?probe=routes')).body).checks).toHaveProperty('routesHttp');
    for (const headers of [{ 'X-Forwarded-For': '127.0.0.1' }, { Forwarded: 'for=127.0.0.1' }]) {
      const publicProbe = await request(server, '/healthz?probe=routes', headers);
      expect(publicProbe.status).toBe(503);
      expect(JSON.parse(publicProbe.body)).toEqual({ ok: false, port: 9900 });
    }
    const original = process.env.CDS_PUBLIC_HEALTH_DETAILS;
    process.env.CDS_PUBLIC_HEALTH_DETAILS = '1';
    try {
      const detailed = await request(server, '/healthz?probe=routes');
      expect(detailed.status).toBe(503);
      expect(JSON.parse(detailed.body).checks).toHaveProperty('routesHttp');
      const live = await request(server, '/healthz?lightweight=1');
      expect(live.status).toBe(200);
      expect(JSON.parse(live.body)).toEqual({ ok: true, port: 9900 });
    } finally {
      if (original === undefined) delete process.env.CDS_PUBLIC_HEALTH_DETAILS;
      else process.env.CDS_PUBLIC_HEALTH_DETAILS = original;
    }
  });
  let tmpDir: string;
  let webDir: string;
  let server: http.Server | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-integration-'));
    // Fake "dashboard" dir so installSpaFallback has something to serve
    webDir = path.join(tmpDir, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<html><body>DASHBOARD</body></html>');
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  /**
   * Minimal createServer stand-in: mimics the real `createServer()` shape
   * (mounts /api/* routes, does NOT install SPA fallback), plus lets the
   * test mount extra routers after the fact — the exact ordering that
   * production uses.
   */
  function buildApp(): express.Express {
    const app = express();
    app.set('etag', false);
    app.use(express.json());
    // Pretend there's an existing /api/branches route (matches production shape)
    const fakeBranches = express.Router();
    fakeBranches.get('/branches', (_req, res) => res.json({ ok: true }));
    app.use('/api', fakeBranches);
    return app;
  }

  function startServer(app: express.Express): Promise<http.Server> {
    return new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
  }

  function buildRealServerWithEvents(
    events: ServerEventRecord[],
    setupState?: (stateService: StateService) => void,
    authStore?: MemoryAuthStore,
    handoff?: Pick<Parameters<typeof createServer>[0], 'deferPlanningSweep' | 'onLocalDashboardReady'>,
  ): express.Express {
    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    setupState?.(stateService);
    const serverEventLogStore: ServerEventLogSink = {
      record() {},
      async findRecent(filter = {}) {
        const severityRank = { info: 10, warn: 20, error: 30 } as const;
        const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
        return events
          .filter((event) => {
            if (filter.category && event.category !== filter.category) return false;
            if (filter.severity && event.severity !== filter.severity) return false;
            if (filter.minSeverity && severityRank[event.severity] < severityRank[filter.minSeverity]) return false;
            if (filter.source && event.source !== filter.source) return false;
            if (filter.action && event.action !== filter.action) return false;
            if (filter.containerName && event.containerName !== filter.containerName) return false;
            if (filter.branchId && event.branchId !== filter.branchId) return false;
            if (filter.profileId && event.profileId !== filter.profileId) return false;
            if (filter.projectId && event.projectId !== filter.projectId) return false;
            if (filter.requestId && event.requestId !== filter.requestId) return false;
            if (filter.operationId && event.operationId !== filter.operationId && event.details?.operationId !== filter.operationId) return false;
            if (filter.since && event.ts < new Date(filter.since)) return false;
            if (filter.before && event.ts >= new Date(filter.before)) return false;
            return true;
          })
          .sort((a, b) => b.ts.getTime() - a.ts.getTime())
          .slice(0, limit);
      },
    };
    return createServer({
      stateService,
      worktreeService: new WorktreeService(new MockShellExecutor(), tmpDir),
      containerService: {} as any,
      proxyService: {
        getProxyLog: () => [],
        setOnProxyLog: () => {},
        handleSwitchFromExpress: (_req: unknown, _res: unknown) => {},
      } as any,
      bridgeService: {} as any,
      shell: new MockShellExecutor(),
      config: makeConfig({ repoRoot: tmpDir, worktreeBase: path.join(tmpDir, 'worktrees') }),
      serverEventLogStore,
      authStore,
      ...handoff,
    });
  }

  function buildRealServerWithHttpLogs(
    logs: HttpLogRecord[],
    active: ActiveHttpRequestRecord[] = [],
    onFindActiveFilter?: (filter: HttpActiveRequestFilter) => void,
    captureWrites = false,
    serverEvents: Array<Record<string, unknown>> = [],
    setupState?: (state: StateService) => void,
    shell = new MockShellExecutor(),
    getPublishedRoutes?: (host?: string) => import('../../src/forwarder/types.js').RouteRecord[],
  ): express.Express {
    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    setupState?.(stateService);
    const httpLogStore: HttpLogSink = {
      record(record) {
        if (!captureWrites) return;
        logs.push({
          ...record,
          _id: `captured-${logs.length + 1}`,
          ts: new Date(),
        });
      },
      async findRecent(filter = {}) {
        const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
        return logs
          .filter((log) => {
            if (filter.method && log.method !== filter.method.toUpperCase()) return false;
            if (filter.minStatus && log.status < filter.minStatus) return false;
            if (filter.pathContains && !log.path.includes(filter.pathContains)) return false;
            if (filter.minDurationMs && log.durationMs < filter.minDurationMs) return false;
            if (filter.requestKind && log.requestKind !== filter.requestKind) return false;
            if (filter.since && log.ts < new Date(filter.since)) return false;
            if (filter.until && log.ts > new Date(filter.until)) return false;
            return true;
          })
          .sort((a, b) => filter.sort === 'duration'
            ? (b.durationMs - a.durationMs) || (b.ts.getTime() - a.ts.getTime())
            : b.ts.getTime() - a.ts.getTime())
          .slice(0, limit);
      },
      findActive(filter = {}) {
        onFindActiveFilter?.(filter);
        const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
        return active
          .filter((request) => {
            if (filter.requestKind && request.requestKind !== filter.requestKind) return false;
            if (filter.minAgeMs && request.ageMs < filter.minAgeMs) return false;
            return true;
          })
          .sort((a, b) => filter.sort === 'started'
            ? new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
            : b.ageMs - a.ageMs)
          .slice(0, limit);
      },
    };
    return createServer({
      stateService,
      worktreeService: new WorktreeService(new MockShellExecutor(), tmpDir),
      containerService: {} as any,
      proxyService: {
        getProxyLog: () => [],
        setOnProxyLog: () => {},
        handleSwitchFromExpress: (_req: unknown, _res: unknown) => {},
      } as any,
      bridgeService: {} as any,
      shell,
      config: makeConfig({ repoRoot: tmpDir, worktreeBase: path.join(tmpDir, 'worktrees') }),
      httpLogStore, getPublishedRoutes,
      serverEventLogStore: {
        record(record) { serverEvents.push(record as unknown as Record<string, unknown>); },
      },
    });
  }

  it('命名预览只有精确发布的分支可读，撤下路由后立刻拒绝，不能靠后缀回退', async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'basic');
    vi.stubEnv('CDS_USERNAME', 'fixture-admin');
    vi.stubEnv('CDS_PASSWORD', 'fixture-password');
    vi.stubEnv('CDS_USE_FORWARDER', '1');
    try {
      const host = 'main-demo-llmgw.example.test';
      const routes = [{ _id: 'route', host, weight: 100, upstreamPort: 11100, branchId: 'demo-main' }];
      const headers = { 'x-cds-internal': '1', 'x-cds-source-host': host };
      const now = new Date().toISOString();
      server = await startServer(buildRealServerWithHttpLogs([], [], undefined, false, [], state => {
        state.addProject({ id: 'demo', slug: 'demo', name: 'Demo', kind: 'git', createdAt: now, updatedAt: now });
        for (const branch of ['main', 'other']) state.addBranch({
          id: 'demo-' + branch, projectId: 'demo', branch, worktreePath: tmpDir, status: 'idle', services: {}, createdAt: now,
        });
      }, undefined, name => name === host ? routes : []));
      const own = '/api/branches?branch=demo-main';
      const result = await request(server, own, headers);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body).branches.map((b: { id: string }) => b.id)).toEqual(['demo-main']);
      expect((await request(server, '/api/branches?branch=demo-other', headers)).status).toBe(403);
      expect((await request(server, '/api/branches/stream?branch=demo-other', headers)).status).toBe(403);
      expect((await request(server, '/api/build-profiles?project=other', headers)).status).toBe(403);
      routes.length = 0;
      expect((await request(server, own, { ...headers, 'x-cds-source-branch-id': 'demo-main' })).status).toBe(403);
      expect((await request(server, own, { ...headers, 'x-cds-source-host': 'unknown-demo.example.test' })).status).toBe(403);
    } finally { vi.unstubAllEnvs(); }
  });

  it('关闭站点登录时运维仍验证已批准的配对令牌，撤销即失效', async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'disabled');
    vi.stubEnv('CDS_CACHE_BASE', path.join(tmpDir, 'cache'));
    try {
      server = await startServer(buildRealServerWithHttpLogs([]));
      const url = '/api/cds-system/operator/';
      const pair = await requestJson(server, 'POST', '/api/ai/request-access', {agentName:'fixture-operator'});
      const { requestId } = JSON.parse(pair.body);
      expect((await requestJson(server, 'POST', '/api/ai/approve/'+requestId, {})).status).toBe(200);
      const { token } = JSON.parse((await request(server, '/api/ai/request-status/'+requestId)).body);
      expect(token).toBeTruthy();
      const headers = {'X-CDS-AI-Token':token};
      expect((await request(server,url+'capabilities',headers)).status).toBe(200);
      const submitted = await requestJson(server,'POST',url+'request',{opId:'host.stats'},headers);
      expect(submitted.status).toBe(202);
      const target = url+'requests/'+JSON.parse(submitted.body).receipt.id;
      expect((await request(server,target,headers)).status).toBe(200);
      expect((await request(server,url+'mine',headers)).status).toBe(200);
      expect((await request(server,target,{'X-CDS-AI-Token':'unknown'})).status).toBe(401);
      expect((await requestJson(server,'DELETE','/api/ai/sessions/'+requestId,{})).status).toBe(200);
      expect((await request(server,target,headers)).status).toBe(401);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['disabled', 'basic'])('运维回执始终跟随真实身份且 HTTP 日志不含操作输入输出 (%s)', async mode => {
    const logs: HttpLogRecord[] = [];
    vi.stubEnv('CDS_AUTH_MODE', mode);
    vi.stubEnv('CDS_USERNAME', 'fixture-admin');
    vi.stubEnv('CDS_PASSWORD', 'fixture-password');
    vi.stubEnv('CDS_AI_ACCESS_KEY', 'fixture-operator-a');
    vi.stubEnv('CDS_CACHE_BASE', path.join(tmpDir, 'cache'));
    try {
      server=await startServer(buildRealServerWithHttpLogs(logs, [], undefined, true));
      const url='/api/cds-system/operator/';
      const headers={'X-AI-Access-Key':'fixture-operator-a'};
      const ops=await request(server,url+'capabilities',headers);
      expect(ops.status).toBe(200);
      expect(JSON.parse(ops.body).ops).toContainEqual(expect.objectContaining({id:'shell.run',requestable:true}));
      const args={command:'echo private-argument-marker'};
      const submit=await requestJson(server,'POST',url+'request',{opId:'shell.run',args},
        {...headers,Authorization:'Bearer decoy-for-log'});
      expect(submit.status).toBe(202);
      const {receipt}=JSON.parse(submit.body);
      expect(receipt.status).toBe('pending');
      const mine=await request(server,url+'mine',headers);
      expect(JSON.parse(mine.body).receipts).toContainEqual(expect.objectContaining({id:receipt.id}));
      expect(mine.body).not.toContain('private-argument-marker');
      const target=url+'requests/'+receipt.id;
      expect((await request(server,target,headers)).status).toBe(200);
      vi.stubEnv('CDS_AI_ACCESS_KEY','fixture-operator-b');
      expect((await request(server,target,{'X-AI-Access-Key':'fixture-operator-b'})).status).toBe(403);
      expect((await request(server,url+'mine')).status).toBe(401);
      expect(logs.map(log=>log.path)).toContain(url+'request');
      expect(JSON.stringify(logs)).not.toMatch(/private-argument-marker|decoy-for-log|fixture-operator-a/);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([68, 512 * 1024])('preserves %i-byte screenshots across asynchronous basic authentication and HTTP logging', async (size) => {
    const logs: HttpLogRecord[] = [];
    vi.stubEnv('CDS_AUTH_MODE', 'basic');
    vi.stubEnv('CDS_USERNAME', 'fixture-admin');
    vi.stubEnv('CDS_PASSWORD', 'fixture-password');
    vi.stubEnv('CDS_AI_ACCESS_KEY', 'fixture-upload-key');
    vi.stubEnv('CDS_CACHE_BASE', path.join(tmpDir, 'cache'));
    try {
      const app = buildRealServerWithHttpLogs(logs, [], undefined, true);
      // A persisted-session lookup can yield while the request body arrives.
      vi.spyOn(app.locals.cdsAuthService, 'validateSession').mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return null;
      });
      server = await startServer(app);
      const pngSource = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const png = Buffer.alloc(size);
      pngSource.copy(png);
      const upload = await requestRaw(server, 'POST', '/api/reports/assets', png, {
        'Content-Type': 'image/png', 'X-AI-Access-Key': 'fixture-upload-key',
      });
      expect(upload.status).toBe(201);
      const { asset } = JSON.parse(upload.body);
      expect(asset.sizeBytes).toBe(png.length);
      const download = await request(server, new URL(asset.url, 'http://localhost').pathname);
      expect(download.status).toBe(200);
      expect(download.contentType).toContain('image/png');
      const savedPng = fs.readFileSync(path.join(tmpDir, 'report-assets', asset.name));
      expect(savedPng.equals(png)).toBe(true);
      const log = logs.find((row) => row.path === '/api/reports/assets');
      expect(log?.status).toBe(201);
      expect(log?.request?.bodyBytes).toBe(png.length);
      expect(log?.request?.bodyPreview).toContain('omitted binary body');
      // Reports bypass the global JSON parser as well; the same async gap
      // must preserve large text bodies, while normal JSON logging still works.
      const content = '# Uploaded report\n' + 'evidence '.repeat(15_000);
      const report = await requestJson(server, 'POST', '/api/reports', {
        title: 'Upload regression', format: 'md', content,
      }, { 'X-AI-Access-Key': 'fixture-upload-key' });
      expect(report.status).toBe(201);
      const meta = JSON.parse(report.body).report;
      expect(fs.readFileSync(path.join(tmpDir, 'reports', `${meta.id}.md`), 'utf8')).toBe(content);
      expect(logs.find((row) => row.path === '/api/reports')?.request?.bodyBytes).toBeGreaterThan(100 * 1024);
      const denied = await requestRaw(server, 'POST', '/api/reports/assets', png, {
        'Content-Type': 'image/png', 'X-AI-Access-Key': 'invalid-key',
      });
      expect(denied.status).toBe(401);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it('real createServer exposes queryable /api/server-events before branch router fallback', async () => {
    const app = buildRealServerWithEvents([
      {
        _id: 'evt-start',
        ts: new Date('2026-05-26T23:00:00.000Z'),
        category: 'system',
        severity: 'info',
        source: 'branch-operation-coordinator',
        action: 'branch.operation.started',
        projectId: 'prd-agent',
        branchId: 'prd-agent-main',
        requestId: 'req-start',
        operationId: 'op-start',
        details: { operationId: 'op-start', trigger: 'webhook', commitSha: '1111111' },
      },
      {
        _id: 'evt-cancel',
        ts: new Date('2026-05-26T23:01:00.000Z'),
        category: 'system',
        severity: 'warn',
        source: 'branch-operation-coordinator',
        action: 'branch.operation.cancelled',
        projectId: 'prd-agent',
        branchId: 'prd-agent-main',
        requestId: 'req-cancel',
        operationId: 'op-cancel',
        details: { operationId: 'op-cancel', trigger: 'manual', actor: 'user' },
      },
    ]);
    server = await startServer(app);

    const res = await request(
      server,
      '/api/server-events?operationId=op-cancel&branchId=prd-agent-main&action=branch.operation.cancelled',
    );

    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/json');
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.disabled).toBe(false);
    expect(body.total).toBe(1);
    expect(body.events[0].operationId).toBe('op-cancel');
    expect(body.events[0].requestId).toBe('req-cancel');
    expect(body.events[0].details.trigger).toBe('manual');
    const window = await request(server, '/api/server-events?since=2026-05-26T23:00:00.000Z&before=2026-05-26T23:01:00.000Z');
    expect(window.status).toBe(200);
    expect(JSON.parse(window.body).events.map((event: ServerEventRecord) => event._id)).toEqual(['evt-start']);
  });

  it('real createServer treats /_cds/api/* as a master API alias, not SPA HTML', async () => {
    const app = buildRealServerWithEvents([
      {
        _id: 'evt-cds-alias',
        ts: new Date('2026-05-28T09:00:00.000Z'),
        category: 'system',
        severity: 'info',
        source: 'test',
        action: 'alias.probe',
        requestId: 'req-alias',
      },
    ]);
    installSpaFallback(app, webDir);
    server = await startServer(app);

    const res = await request(server, '/_cds/api/server-events?action=alias.probe');

    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/json');
    expect(res.body).not.toContain('DASHBOARD');
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.total).toBe(1);
    expect(body.events[0].requestId).toBe('req-alias');
  });

  it('scopes verification operation logs to the global key grants even without a project query', async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'basic');
    vi.stubEnv('CDS_USERNAME', 'operator');
    vi.stubEnv('CDS_PASSWORD', 'test-password');
    vi.stubEnv('CDS_SSO_ENABLED', 'false');
    try {
      const key = 'cdsg_verification-fixture-global-key';
      const now = new Date();
      const events: ServerEventRecord[] = ['own', 'other'].map(projectId => ({
        _id: projectId, projectId, ts: now, category: 'system', severity: 'info',
        source: 'artifact-verification', action: 'artifact-verification.attempt',
      }));
      server = await startServer(buildRealServerWithEvents(events, state => {
        for (const id of ['own', 'other']) state.addProject({
          id, slug: id, name: id, kind: 'git', createdAt: now.toISOString(), updatedAt: now.toISOString(),
        });
        state.addGlobalAgentKey({ id: 'verification-key', label: 'fixture', scope: 'rw',
          access: { projects: ['own'], canCreateProjects: false },
          hash: crypto.createHash('sha256').update(key).digest('hex'), createdAt: now.toISOString() });
      }));
      const headers = { 'X-AI-Access-Key': key };
      const own = await request(server, '/api/server-events?source=artifact-verification', headers);
      expect(own.status).toBe(200);
      expect(JSON.parse(own.body).events.map((event: ServerEventRecord) => event._id)).toEqual(['own']);
      const other = await request(server, '/api/server-events?source=artifact-verification&projectId=other', headers);
      expect(other.status).toBe(403);
    } finally { vi.unstubAllEnvs(); }
  });

  it('real createServer exposes public auth capability before basic auth gate', async () => {
    const prevMode = process.env.CDS_AUTH_MODE;
    const prevUser = process.env.CDS_USERNAME;
    const prevPass = process.env.CDS_PASSWORD;
    const prevPublicBaseUrl = process.env.CDS_PUBLIC_BASE_URL;
    try {
      delete process.env.CDS_AUTH_MODE;
      process.env.CDS_USERNAME = 'operator';
      process.env.CDS_PASSWORD = 'secret';
      process.env.CDS_PUBLIC_BASE_URL = 'https://cds.example.test';

      const app = buildRealServerWithEvents([], (stateService) => {
        const now = new Date().toISOString();
        stateService.addProject({
          id: 'auth-secret-project',
          slug: 'auth-secret-project',
          name: 'Auth Secret Project',
          kind: 'git',
          dockerNetwork: 'cds-proj-auth-secret',
          legacyFlag: false,
          customEnv: { OWNER_ONLY_SECRET: 'visible-to-owner' },
          createdAt: now,
          updatedAt: now,
        });
        stateService.setCustomEnvVar('GLOBAL_OWNER_ONLY', 'global-owner-value', '_global');
      });
      server = await startServer(app);

      const res = await request(server, '/api/auth/public-status');

      expect(res.status).toBe(200);
      expect(res.contentType).toContain('application/json');
      const body = JSON.parse(res.body);
      expect(body).toEqual({
        mode: 'basic',
        enabled: true,
        loginMethods: {
          github: false,
          local: true,
          sso: false,
        },
        accountProviders: { github: false, google: false },
        capabilities: {
          userManagement: true,
          userActivity: true,
          durableUsers: false,
        },
        sso: {
          enabled: false,
          providerId: 'ticket-sso',
          label: '使用 SSO 登录',
        },
      });

      const me = await request(server, '/api/me', { Cookie: 'cds_token=invalid' });
      expect(me.status).toBe(401);

      const login = await new Promise<HttpResponse>((resolve, reject) => {
        const addr = server!.address() as { port: number };
        const payload = JSON.stringify({ username: 'operator', password: 'secret' });
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: '/api/login',
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            let raw = '';
            res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
            res.on('end', () => resolve({
              status: res.statusCode!,
              contentType: (res.headers['content-type'] || '').toString(),
              body: raw,
              headers: res.headers,
            }));
          },
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
      expect(login.status).toBe(200);
      const loginSetCookies = Array.isArray(login.headers['set-cookie'])
        ? login.headers['set-cookie']
        : [String(login.headers['set-cookie'] || '')];
      const rawCookie = loginSetCookies[0];
      const cookie = rawCookie.split(';')[0];
      expect(rawCookie).toContain('; Secure');
      expect(loginSetCookies).toEqual(expect.arrayContaining([
        expect.stringMatching(/^cds_gh_session=.*Max-Age=0/),
        expect.stringMatching(/^cds_sso_session=.*Max-Age=0/),
      ]));

      const authedMe = await request(server, '/api/me', { Cookie: cookie });
      expect(authedMe.status).toBe(200);
      const meBody = JSON.parse(authedMe.body);
      expect(meBody.user).toMatchObject({
        username: 'operator',
        authProvider: 'legacy',
        isSystemOwner: true,
      });

      expect(cookie).toMatch(/^cds_token=/);
      const humanToken = cookie.slice('cds_token='.length);
      const machineToken = crypto.createHash('sha256').update('cds:operator:secret').digest('hex');
      expect(humanToken).not.toBe(machineToken);
      const headerAuthedApi = await request(server, '/api/branches', { 'X-CDS-Token': machineToken });
      expect(headerAuthedApi.status).toBe(200);
      const replayedMachineCookie = await request(server, '/api/me', {
        Cookie: `cds_token=${machineToken}`,
      });
      expect(replayedMachineCookie.status).toBe(401);
      const replayedHumanHeader = await request(server, '/api/branches', {
        'X-CDS-Token': humanToken,
      });
      expect(replayedHumanHeader.status).toBe(401);

      // The unified local-login endpoint must preserve the original account,
      // even though it now also accepts persisted local users.
      const compatibleLogin = await requestJson(server, 'POST', '/api/auth/login', {
        username: 'operator',
        password: 'secret',
      });
      expect(compatibleLogin.status).toBe(200);
      const compatibleSetCookies = Array.isArray(compatibleLogin.headers['set-cookie'])
        ? compatibleLogin.headers['set-cookie']
        : [String(compatibleLogin.headers['set-cookie'] || '')];
      const compatibleCookie = compatibleSetCookies[0].split(';')[0];
      expect(compatibleCookie).toMatch(/^cds_token=/);
      expect(compatibleSetCookies).toEqual(expect.arrayContaining([
        expect.stringMatching(/^cds_gh_session=.*Max-Age=0/),
        expect.stringMatching(/^cds_sso_session=.*Max-Age=0/),
      ]));

      const duplicateLegacyUser = await requestJson(server, 'POST', '/api/auth/users', {
        username: 'operator',
        password: 'another-password-1',
      }, { Cookie: compatibleCookie });
      expect(duplicateLegacyUser.status).toBe(409);
      expect(JSON.parse(duplicateLegacyUser.body)).toMatchObject({ code: 'username_taken' });

      // The original account is the system owner and can provision a persisted
      // local member without any GitHub OAuth configuration.
      const created = await requestJson(server, 'POST', '/api/auth/users', {
        username: 'member',
        password: 'member-password-1',
        name: 'Member',
      }, { Cookie: compatibleCookie });
      expect(created.status).toBe(201);
      expect(JSON.parse(created.body).user).toMatchObject({
        username: 'member',
        authProvider: 'local',
        isSystemOwner: false,
      });

      const memberLogin = await requestJson(server, 'POST', '/api/auth/login', {
        username: 'member',
        password: 'member-password-1',
      });
      expect(memberLogin.status).toBe(200);
      const memberSetCookies = Array.isArray(memberLogin.headers['set-cookie'])
        ? memberLogin.headers['set-cookie']
        : [String(memberLogin.headers['set-cookie'] || '')];
      const memberCookie = memberSetCookies[0].split(';')[0];
      expect(memberCookie).toMatch(/^cds_gh_session=/);
      expect(memberSetCookies).toEqual(expect.arrayContaining([
        expect.stringMatching(/^cds_token=.*Max-Age=0/),
        expect.stringMatching(/^cds_sso_session=.*Max-Age=0/),
      ]));

      expect(JSON.parse((await request(server, '/api/auth/status', { Cookie: memberCookie })).body).approvalCapabilities)
        .toEqual({ operator: false, accessRequests: false });
      const memberMe = await request(server, '/api/me', { Cookie: memberCookie });
      expect(memberMe.status).toBe(200);
      expect(JSON.parse(memberMe.body).user).toMatchObject({
        username: 'member',
        authProvider: 'local',
        isSystemOwner: false,
      });
      const deniedUsers = await request(server, '/api/auth/users', { Cookie: memberCookie });
      expect(deniedUsers.status).toBe(403);
      const deniedOperator = await request(server, '/api/cds-system/operator/ops', { Cookie: memberCookie });
      expect(deniedOperator.status).toBe(403);

      const memberProjects = await request(server, '/api/projects', { Cookie: memberCookie });
      expect(JSON.parse(memberProjects.body).projects).toEqual([]);
      const memberId = JSON.parse(created.body).user.id;
      const unauthorizedDetail = await request(server, '/api/projects/auth-secret-project', { Cookie: memberCookie });
      expect(unauthorizedDetail.status).toBe(403);
      const cannotSelfGrant = await requestJson(server, 'PUT', `/api/auth/users/${memberId}/projects`, {
        projectIds: ['auth-secret-project'],
      }, { Cookie: memberCookie });
      expect(cannotSelfGrant.status).toBe(403);
      const grant = await requestJson(server, 'PUT', `/api/auth/users/${memberId}/projects`, {
        projectIds: ['auth-secret-project'],
      }, { Cookie: compatibleCookie });
      expect(grant.status).toBe(200);
      const authorizedProjects = await request(server, '/api/projects', { Cookie: memberCookie });
      const memberSecretProject = JSON.parse(authorizedProjects.body).projects.find(
        (project: { id: string }) => project.id === 'auth-secret-project',
      );
      expect(memberSecretProject.customEnv).toBeUndefined();
      const memberEnv = await request(server, '/api/env?scope=_all', { Cookie: memberCookie });
      expect(memberEnv.status).toBe(403);
      const memberDelete = await requestJson(server, 'DELETE', '/api/projects/auth-secret-project', {}, { Cookie: memberCookie });
      expect(memberDelete.status).toBe(403);
      const revoked = await requestJson(server, 'PUT', `/api/auth/users/${memberId}/projects`, {
        projectIds: [],
      }, { Cookie: compatibleCookie });
      expect(revoked.status).toBe(200);
      expect(JSON.parse((await request(server, '/api/projects', { Cookie: memberCookie })).body).projects).toEqual([]);
      expect((await request(server, '/api/projects/auth-secret-project', { Cookie: memberCookie })).status).toBe(403);

      const persistedOwnerCreated = await requestJson(server, 'POST', '/api/auth/users', {
        username: 'persisted-owner',
        password: 'persisted-owner-password-1',
        name: 'Persisted Owner',
        isSystemOwner: true,
      }, { Cookie: compatibleCookie });
      expect(persistedOwnerCreated.status).toBe(201);
      const persistedOwnerLogin = await requestJson(server, 'POST', '/api/auth/login', {
        username: 'persisted-owner',
        password: 'persisted-owner-password-1',
      });
      const persistedOwnerCookie = (persistedOwnerLogin.headers['set-cookie'] as string[])[0].split(';')[0];
      const ownerOperator = await request(server, '/api/cds-system/operator/ops', { Cookie: persistedOwnerCookie });
      expect(ownerOperator.status).toBe(200);
      const ownerProjects = await request(server, '/api/projects', { Cookie: persistedOwnerCookie });
      const ownerSecretProject = JSON.parse(ownerProjects.body).projects.find(
        (project: { id: string }) => project.id === 'auth-secret-project',
      );
      expect(ownerSecretProject.customEnv).toEqual({ OWNER_ONLY_SECRET: 'visible-to-owner' });
      const ownerEnv = await request(server, '/api/env?scope=_all', { Cookie: persistedOwnerCookie });
      expect(JSON.parse(ownerEnv.body).env._global).toEqual({ GLOBAL_OWNER_ONLY: 'global-owner-value' });

      const ownerUsers = await request(server, '/api/auth/users', { Cookie: compatibleCookie });
      expect(ownerUsers.status).toBe(200);
      expect(JSON.parse(ownerUsers.body).users).toHaveLength(2);

      const ownerActivity = await request(server, '/api/auth/activity', { Cookie: compatibleCookie });
      expect(ownerActivity.status).toBe(200);
      expect(JSON.parse(ownerActivity.body).activity).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: 'create-user', targetId: JSON.parse(created.body).user.id }),
      ]));
    } finally {
      if (prevMode === undefined) delete process.env.CDS_AUTH_MODE;
      else process.env.CDS_AUTH_MODE = prevMode;
      if (prevUser === undefined) delete process.env.CDS_USERNAME;
      else process.env.CDS_USERNAME = prevUser;
      if (prevPass === undefined) delete process.env.CDS_PASSWORD;
      else process.env.CDS_PASSWORD = prevPass;
      if (prevPublicBaseUrl === undefined) delete process.env.CDS_PUBLIC_BASE_URL;
      else process.env.CDS_PUBLIC_BASE_URL = prevPublicBaseUrl;
    }
  });

  it('通行证复制响应的密码不进入HTTP日志，审计路径保持原资源范围',async()=>{
    const logs:HttpLogRecord[]=[];
    const app=buildRealServerWithHttpLogs(logs,[],undefined,true);
    const route='/api/branches/qa/resources/infra%3Apostgres/database-passes/0123456789abcdefabcd/credentials';
    const canary='temporary-pass-password-canary';
    app.get(route,(_req,res)=>res.json({username:'cdsp_test',password:canary,tlsCa:'public-test-ca'}));
    // 只替换业务响应，保留真实服务器在分支 Router 前安装的认证和日志中间件。
    const stack=(app as any)._router.stack;
    const responseLayer=stack.pop();
    const branchRouterIndex=stack.findIndex((layer:any)=>layer.handle?.stack?.some((nested:any)=>
      nested.route?.path==='/branches/:id/resources/:resourceId/database-passes/:passId/credentials'));
    expect(branchRouterIndex).toBeGreaterThan(-1);
    stack.splice(branchRouterIndex,0,responseLayer);
    server=await startServer(app);
    const response=await request(server,route+'?unused='+canary,{'User-Agent':canary});
    expect(response.status).toBe(200);expect(JSON.parse(response.body).password).toBe(canary);
    const log=logs.find(row=>row.path===route);
    expect(log).toBeDefined();expect(JSON.stringify(log)).not.toContain(canary);
    expect(log?.response?.bodyPreview||'').not.toContain('public-test-ca');
  });

  describe('项目镜像仓库凭据', () => {
    const route = '/api/projects/registry-a/registry-credentials';
    const admin = { 'X-AI-Access-Key': 'fixture-static-admin' };
    const repository = 'docker.cnb.cool/acme/app';
    const registration = { repository, username: 'private-user-canary', token: 'private-registry-canary' };
    const credentials = { username: 'operator', password: 'fixture-password' };
    const action = { 'X-CDS-Human-Action': 'manage-registry-credentials' };
    const setup = (state: StateService) => {
      const createdAt = new Date().toISOString();
      for (const id of ['registry-a', 'registry-b', 'mirror']) {
        state.addProject({ id, slug: id + '-slug', name: id, kind: 'git', createdAt, updatedAt: createdAt,
          ...(id === 'mirror' ? { mirror: { source: 'parent-cds' as const, capturedAt: createdAt } } : {}) });
      }
      const key = (id: string, value: string) => ({ id, label: id, scope: 'rw' as const, createdAt,
        hash: crypto.createHash('sha256').update(value).digest('hex') });
      state.addAgentKey('registry-a', { ...key('project', 'cdsp_registry_key'), projectAccess: 'admin' });
      state.addGlobalAgentKey({ ...key('one', 'cdsg_single'), access: { projects: ['registry-a'], canCreateProjects: false } });
      state.addGlobalAgentKey({ ...key('all', 'cdsg_admin'), access: { projects: 'all', canCreateProjects: false } });
    };

    beforeEach(() => {
      vi.stubEnv('CDS_AUTH_MODE', 'basic');
      vi.stubEnv('CDS_USERNAME', credentials.username);
      vi.stubEnv('CDS_PASSWORD', credentials.password);
      vi.stubEnv('CDS_AI_ACCESS_KEY', admin['X-AI-Access-Key']);
      vi.stubEnv('CDS_PREVIEW_INSTANCE', '0');
      vi.stubEnv('CDS_SECRET_KEY', 'fixture-sealing-key');
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

    it('拒绝匿名、项目管理员密钥、受限全局密钥、普通成员及缺少操作头的会话', async () => {
      server = await startServer(buildRealServerWithEvents([], setup));
      const cookie = async (account: typeof credentials) => {
        const login = await requestJson(server!, 'POST', '/api/auth/login', account);
        expect(login.status).toBe(200);
        return { Cookie: login.headers['set-cookie']![0].split(';')[0] };
      };
      const owner = await cookie(credentials);
      const member = { username: 'member', password: 'member-password-1' };
      const created = await requestJson(server, 'POST', '/api/auth/users', member, owner);
      expect(created.status).toBe(201);
      const grant = await requestJson(server, 'PUT', `/api/auth/users/${JSON.parse(created.body).user.id}/projects`,
        { projectIds: ['registry-a'] }, owner);
      expect(grant.status).toBe(200);
      expect((await request(server, route)).status).toBe(401);
      const project = { 'X-AI-Access-Key': 'cdsp_registry_key' };
      for (const headers of [project, { ...owner, ...project }, { 'X-AI-Access-Key': 'cdsg_single' }, await cookie(member)]) {
        expect((await request(server, route, headers)).status).toBe(403);
        for (const method of ['PUT', 'DELETE', 'POST']) {
          const result = await requestJson(server, method, route + (method === 'POST' ? '/check' : ''), registration, { ...headers, ...action });
          expect(result.status).toBe(403);
        }
      }
      expect((await requestJson(server, 'PUT', route, registration, owner)).status).toBe(403);
      expect((await requestJson(server, 'PUT', route, registration, { ...owner, ...action })).status).toBe(200);
      expect((await request(server, route.replace('registry-a', 'mirror'), admin)).status).toBe(403);
      vi.stubEnv('CDS_PREVIEW_INSTANCE', '1');
      expect((await request(server, route, owner)).status).toBe(403);
    });

    it('系统凭据按真实项目隔离，验证、撤销、删除项目全程不回显密钥或记录请求', async () => {
      const logs: HttpLogRecord[] = [], events: Array<Record<string, unknown>> = [];
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const shell = new MockShellExecutor();
      const evidence = { bytes: 74, truncated: true, sha256: 'a'.repeat(64) };
      shell.addResponsePattern(/manifest.*inspect/, () => ({
        exitCode: 0, stdout: JSON.stringify({ code: 'registry_denied', ...evidence }), stderr: '',
      }));
      server = await startServer(buildRealServerWithHttpLogs(logs, [], undefined, true, events, setup, shell));
      const alias = '/_cds/api/PROJECTS/registry-a-slug/REGISTRY-CREDENTIALS/';
      const global = { 'X-AI-Access-Key': 'cdsg_admin' };
      const saved = await requestJson(server, 'PUT', alias, registration, global);
      expect(saved.status).toBe(200);
      const { credential } = JSON.parse(saved.body);
      expect(credential.repository).toBe(repository);
      const listed = await request(server, route, admin);
      expect(listed.headers['cache-control']).toContain('no-store');
      expect(JSON.parse(listed.body)).toEqual({ credentials: [credential] });
      expect(JSON.parse((await request(server, route.replace('registry-a', 'registry-b'), admin)).body)).toEqual({ credentials: [] });
      const image = repository + ':release';
      const outside = await requestJson(server, 'POST', route + '/check', { image: repository + '-other:release' }, admin);
      expect(outside.status).toBe(200);
      expect(JSON.parse(outside.body)).toMatchObject({ ok: false, code: 'registry_scope_denied' });
      expect(shell.stdins.some(input => input?.includes(registration.token))).toBe(false);
      const checked = await requestJson(server, 'POST', route + '/check', { image }, admin);
      expect(checked.status).toBe(200);
      expect(JSON.parse(checked.body)).toEqual({ ok: false, code: 'registry_denied', message: expect.stringContaining('权限') });
      const audit = await request(server, route + '/audit', admin);
      expect(audit.status).toBe(200);
      expect(JSON.parse(audit.body).attempts).toEqual([expect.objectContaining({
        requestId: checked.headers['x-cds-request-id'], code: 'registry_denied', image, action: 'check', ...evidence,
      })]);
      expect(JSON.parse((await request(server, route.replace('registry-a', 'registry-b') + '/audit', admin)).body).attempts).toEqual([]);
      expect(shell.stdins.some(input => input?.includes(registration.token))).toBe(true);
      expect(shell.commands.join(' ')).not.toContain(registration.token);
      expect(events).toContainEqual(expect.objectContaining({
        projectId: 'registry-a', requestId: checked.headers['x-cds-request-id'],
        details: expect.objectContaining({ actor: 'ai:static', resultCode: 'registry_denied', image, authVersion: credential.version, evidence }),
      }));
      expect((await requestJson(server, 'DELETE', route, {}, admin)).status).toBe(400);
      expect(JSON.parse((await requestJson(server, 'DELETE', route, { repository }, admin)).body)).toEqual({ removed: true });
      expect(JSON.parse((await requestJson(server, 'DELETE', route, { repository }, admin)).body)).toEqual({ removed: false });
      expect(JSON.parse((await request(server, route, admin)).body)).toEqual({ credentials: [] });
      const malformed = await requestRaw(server, 'PUT', alias, JSON.stringify(registration).slice(0, -1), admin);
      expect(malformed.status).toBe(400);
      const bad = await requestJson(server, 'PUT', alias + '?value=' + registration.token, registration,
        { ...admin, 'User-Agent': registration.token, 'X-CDS-Request-Id': registration.token });
      expect(bad.status).toBe(400);
      const widget = await requestJson(server, 'PUT', alias + '?value=' + registration.token, registration,
        { ...admin, 'X-CDS-Internal': '1' });
      expect(widget.status).toBe(403);
      expect(logs.length).toBeGreaterThan(5);
      expect(logs.every(log => !log.response?.bodyPreview && !Object.keys(log.request.headers ?? {}).length)).toBe(true);
      const all = JSON.stringify([saved, listed, checked, audit, malformed, bad, widget, logs, events, warnings.mock.calls]);
      for (const value of [registration.token, registration.username, admin['X-AI-Access-Key']]) expect(all).not.toContain(value);
      expect((await requestJson(server, 'PUT', route, registration, admin)).status).toBe(200);
      const store = registryStore(tmpDir);
      expect(store.has('registry-a')).toBe(true);
      expect((await requestJson(server, 'DELETE', '/api/projects/registry-a', {}, admin)).status).toBe(200);
      expect(store.has('registry-a')).toBe(false);
    });

    it('未启用认证时不允许匿名访问', async () => {
      vi.stubEnv('CDS_AUTH_MODE', 'disabled');
      server = await startServer(buildRealServerWithEvents([], setup));
      expect((await request(server, route)).status).toBe(403);
      expect((await requestJson(server, 'PUT', route, registration, action)).status).toBe(403);
    });
  });

  it('密封存储全部 Express 路径变体在解析和认证前抑制请求材料', async () => {
    const prevMode = process.env.CDS_AUTH_MODE;
    const prevUser = process.env.CDS_USERNAME;
    const prevPass = process.env.CDS_PASSWORD;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env.CDS_AUTH_MODE = 'basic';
      process.env.CDS_USERNAME = 'operator';
      process.env.CDS_PASSWORD = 'secret';
      const logs: HttpLogRecord[] = [];
      const events: Array<Record<string, unknown>> = [];
      const app = buildRealServerWithHttpLogs(logs, [], undefined, true, events);
      server = await startServer(app);
      const canary = 'sealed-storage-log-canary';

      const routes = [
        `/api/cds-system/sealed-storage/initialize?value=${canary}`,
        `/_cds/api/cds-system/sealed-storage/initialize?value=${canary}`,
        `/api/CDS-SYSTEM/SEALED-STORAGE/INITIALIZE/?value=${canary}`,
        `/_cds/api/CDS-SYSTEM/SEALED-STORAGE/INITIALIZE/?value=${canary}`,
      ];
      for (const route of routes) {
        const response = await requestJson(server, 'POST', route, { value: canary }, {
          'User-Agent': canary,
          Referer: `https://example.test/${canary}`,
          'X-CDS-Trigger': canary,
          'X-CDS-Request-Id': canary,
          'X-Forwarded-For': canary,
          'X-Forwarded-Proto': canary,
          Host: canary,
        });
        expect(response.status).toBe(401);
        expect(response.headers['x-cds-suppress-activity']).toBeUndefined();
        expect(JSON.stringify(response.headers)).not.toContain(canary);
      }

      const malformed = `{\"value\":\"${canary}\"`;
      const oversized = JSON.stringify({ value: `${canary}${'x'.repeat(110_000)}` });
      for (const [route, payload] of [
        ['/api/cds-system/sealed-storage/initialize/', malformed],
        ['/_cds/api/CDS-SYSTEM/SEALED-STORAGE/INITIALIZE', oversized],
      ] as const) {
        const response = await requestRaw(server, 'POST', route, payload, {
          'User-Agent': canary,
          Referer: `https://example.test/${canary}`,
          'X-CDS-Trigger': canary,
          'X-CDS-Request-Id': canary,
          'X-Forwarded-For': canary,
          'X-Forwarded-Proto': canary,
          Host: canary,
        });
        expect(response.status).toBe(401);
        expect(response.body).not.toContain(canary);
        expect(JSON.stringify(response.headers)).not.toContain(canary);
      }

      expect(logs).toHaveLength(routes.length + 2);
      for (const log of logs) {
        expect(log.path).toBe('/api/cds-system/sealed-storage/initialize');
        expect(log.request.bodyPreview).toBe('[cds request body omitted]');
        expect(log.request.headers).toEqual({});
        expect(JSON.stringify(log)).not.toContain(canary);
      }
      expect(JSON.stringify(events)).not.toContain(canary);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(canary);
    } finally {
      warnSpy.mockRestore();
      if (prevMode === undefined) delete process.env.CDS_AUTH_MODE;
      else process.env.CDS_AUTH_MODE = prevMode;
      if (prevUser === undefined) delete process.env.CDS_USERNAME;
      else process.env.CDS_USERNAME = prevUser;
      if (prevPass === undefined) delete process.env.CDS_PASSWORD;
      else process.env.CDS_PASSWORD = prevPass;
    }
  });

  it('人工初始化不会把任意请求头写入 HTTP 或持久审计日志', async () => {
    const previous = {
      mode: process.env.CDS_AUTH_MODE,
      user: process.env.CDS_USERNAME,
      pass: process.env.CDS_PASSWORD,
      publicBaseUrl: process.env.CDS_PUBLIC_BASE_URL,
      envFile: process.env.CDS_ENV_FILE,
      secret: process.env.CDS_SECRET_KEY,
    };
    const envFile = path.join(tmpDir, 'sealed.env');
    const canary = 'sealed-header-canary-must-not-survive';
    try {
      process.env.CDS_AUTH_MODE = 'basic';
      process.env.CDS_USERNAME = 'operator';
      process.env.CDS_PASSWORD = 'secret';
      process.env.CDS_PUBLIC_BASE_URL = 'https://cds.example.test';
      process.env.CDS_ENV_FILE = envFile;
      delete process.env.CDS_SECRET_KEY;
      const logs: HttpLogRecord[] = [];
      const events: Array<Record<string, unknown>> = [];
      const app = buildRealServerWithHttpLogs(logs, [], undefined, true, events);
      server = await startServer(app);

      const login = await requestJson(server, 'POST', '/api/login', {
        username: 'operator',
        password: 'secret',
      });
      const rawCookie = Array.isArray(login.headers['set-cookie'])
        ? login.headers['set-cookie'][0]
        : String(login.headers['set-cookie'] || '');
      const cookie = rawCookie.split(';')[0];
      const initialized = await requestRaw(
        server,
        'POST',
        '/api/cds-system/sealed-storage/initialize',
        '',
        {
          Cookie: cookie,
          'X-CDS-Human-Action': 'initialize-sealed-storage',
          'User-Agent': canary,
          Referer: `https://example.test/${canary}`,
          'X-CDS-Trigger': canary,
          'X-CDS-Request-Id': canary,
          'X-Forwarded-For': canary,
          'X-Forwarded-Proto': canary,
          Host: canary,
        },
      );

      expect(initialized.status).toBe(200);
      expect(initialized.headers['x-cds-suppress-activity']).toBeUndefined();
      expect(JSON.stringify(initialized.headers)).not.toContain(canary);
      const sealedLog = logs.find((log) => log.path === '/api/cds-system/sealed-storage/initialize');
      expect(sealedLog?.request.headers).toEqual({});
      expect(JSON.stringify(sealedLog)).not.toContain(canary);
      expect(JSON.stringify(events)).not.toContain(canary);
      expect(events.some((event) => event.source === 'sealed-storage-bootstrap')).toBe(true);
      expect(events.some((event) => event.source === 'api-mutation')).toBe(true);
    } finally {
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore('CDS_AUTH_MODE', previous.mode);
      restore('CDS_USERNAME', previous.user);
      restore('CDS_PASSWORD', previous.pass);
      restore('CDS_PUBLIC_BASE_URL', previous.publicBaseUrl);
      restore('CDS_ENV_FILE', previous.envFile);
      restore('CDS_SECRET_KEY', previous.secret);
    }
  });

  describe('environment owner password rotation with passkey approval', () => {
    const owner = 'fixture-environment-owner';
    const oldPassword = 'Synthetic-before-Q8a61yR!';
    const newPassword = 'Synthetic-after-X4c73kD!';
    const unrelatedPassword = 'Synthetic-stale-Z9u65pL!';
    const member = 'fixture-local-member';
    const memberPassword = 'Synthetic-member-V7r32gW!';
    const nextMemberPassword = 'Synthetic-member-next-P6j17nK!';
    const agentKey = 'cdsp_rotation_synthetic_project_key';
    const projectId = 'rotation-fixture-project';
    const rotatePath = '/api/auth/change-password';
    const agentHeaders = { 'X-AI-Access-Key': agentKey };
    const authority = 'https://cds-rotation.example.org';
    const trustedBrowser = { Host: new URL(authority).host, Origin: authority };
    const passkeyId = Buffer.from('approved-fixture-device').toString('base64url');
    const approverName = 'named-admin';
    let passkeysEnabled = false;

    beforeEach(() => {
      for (const name of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    function configure(enableApproval = false) {
      passkeysEnabled = enableApproval;
      const envFile = path.join(tmpDir, 'selected-auth.env');
      const decoy = path.join(tmpDir, '.cds.env');
      const content = (password: string) => [
        '# Synthetic owner configuration',
        `export CDS_USERNAME="${owner}"`,
        '',
        `CDS_PASSWORD='${password}'`,
        '# Adjacent values retain exact bytes',
        "export CDS_MODE='standalone'",
        '',
      ].join('\n');
      fs.writeFileSync(envFile, content(oldPassword), { mode: 0o600 });
      fs.writeFileSync(decoy, content(unrelatedPassword), { mode: 0o600 });
      vi.stubEnv('CDS_ENV_FILE', envFile);
      vi.stubEnv('CDS_AUTH_MODE', 'basic');
      vi.stubEnv('CDS_USERNAME', undefined);
      vi.stubEnv('CDS_PASSWORD', undefined);
      vi.stubEnv('CDS_BASIC_SESSION_GENERATION', undefined);
      vi.stubEnv('CDS_MODE', 'standalone');
      vi.stubEnv('CDS_SSO_ENABLED', 'false');
      vi.stubEnv('CDS_PASSKEYS_ENABLED', enableApproval ? '1' : undefined);
      vi.stubEnv('CDS_SYSTEM_PASSWORD_APPROVER_IDS', enableApproval ? passkeyId : undefined);
      vi.stubEnv('CDS_PUBLIC_BASE_URL', enableApproval ? authority : undefined);
      loadCdsEnvFile();
      return { envFile, decoy, content };
    }

    function createFixtureServer(authStore?: MemoryAuthStore) {
      return startServer(buildRealServerWithEvents([], state => {
        if (state.getProject(projectId)) return;
        const now = new Date().toISOString();
        state.addProject({ id: projectId, slug: projectId, name: 'Synthetic project', kind: 'git', createdAt: now, updatedAt: now });
        state.addAgentKey(projectId, { id: 'rotation-fixture-key', label: 'synthetic', scope: 'rw',
          hash: crypto.createHash('sha256').update(agentKey).digest('hex'), createdAt: now });
      }, authStore));
    }

    function login(password: string, username = owner, endpoint = '/api/auth/login') {
      return requestJson(server!, 'POST', endpoint, { username, password }, passkeysEnabled ? trustedBrowser : {});
    }

    function browserCookie(loginResponse: HttpResponse, name = 'cds_token') {
      expect(loginResponse.status).toBe(200);
      const cookieName = passkeysEnabled ? `__Host-${name}` : name;
      const cookie = loginResponse.headers['set-cookie']?.find(value => value.startsWith(`${cookieName}=`))?.split(';')[0];
      expect(Boolean(cookie), 'expected an authenticated browser cookie').toBe(true);
      return { Cookie: cookie!, ...(passkeysEnabled ? trustedBrowser : {}) };
    }

    function rotate(before: string, after: string, headers: http.OutgoingHttpHeaders = {}, approval?: unknown) {
      return requestJson(server!, 'POST', rotatePath, { oldPassword: before, newPassword: after, approval }, headers);
    }

    async function approvalFixture() {
      const memory = new MemoryAuthStore();
      const approver = await memory.createLocalUser({
        username: approverName, passwordHash: 'unused', passwordSalt: 'unused', isSystemOwner: true,
      });
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const { x, y } = publicKey.export({ format: 'jwk' });
      const coseKey = Buffer.concat([
        Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x!, 'base64url'),
        Buffer.from('225820', 'hex'), Buffer.from(y!, 'base64url'),
      ]);
      const key = { id: passkeyId, counter: 0, userId: approver.id, publicKey: coseKey.toString('base64url'), createdAt: new Date().toISOString() };
      const authStore = Object.assign(memory, { passkeys: {
        find: async (id: string) => id === key.id ? { ...key } : null,
        list: async (id: string) => id === key.userId ? [{ ...key }] : [],
        insert: async () => {},
        advanceCounter: async (id: string, previous: number, next: number) => {
          if (id !== key.id || previous !== key.counter || next <= previous) return false;
          key.counter = next;
          return true;
        },
      } });
      server = await createFixtureServer(authStore);
      const approve = async (browser: ReturnType<typeof browserCookie>, verified = true) => {
        const response = await requestJson(server!, 'POST', rotatePath + '/approval',
          { oldPassword, newPassword }, browser);
        expect(response.status).toBe(200);
        const { challenge, allowCredentials, userVerification } = JSON.parse(response.body);
        expect(allowCredentials).toEqual([{ id: passkeyId, type: 'public-key' }]);
        expect(userVerification).toBe('required');
        const ticket = response.headers['set-cookie']?.find(value => value.startsWith('__Host-cds-system-password-approval='))?.split(';')[0];
        expect(Boolean(ticket)).toBe(true);
        const authenticatorData = Buffer.alloc(37);
        crypto.createHash('sha256').update(new URL(authority).hostname).digest().copy(authenticatorData);
        authenticatorData[32] = verified ? 5 : 1;
        authenticatorData.writeUInt32BE(key.counter + 1, 33);
        const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: authority }));
        const signedData = Buffer.concat([authenticatorData, crypto.createHash('sha256').update(clientData).digest()]);
        const signature = crypto.sign('sha256', signedData, privateKey);
        const assertion = {
          id: passkeyId, rawId: passkeyId, type: 'public-key', clientExtensionResults: {},
          response: { authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientData.toString('base64url'), signature: signature.toString('base64url') },
        };
        return { headers: { ...browser, Cookie: `${browser.Cookie}; ${ticket}` }, assertion };
      };
      return { authStore, approver, approve };
    }

    function machineCredential(password: string) {
      return { 'X-CDS-Token': crypto.createHash('sha256').update(`cds:${owner}:${password}`).digest('hex') };
    }

    function checkUnmodified(filename: string, expected: string) {
      expect(fs.readFileSync(filename, 'utf8') === expected, 'configuration bytes were preserved').toBe(true);
    }

    function errorCode(response: HttpResponse): unknown {
      try { return JSON.parse(response.body).code; } catch { return undefined; }
    }

    it('requires one explicit approval for the exact password and audits the administrator across restart', async () => {
      const { envFile, decoy, content } = configure(true);
      const { authStore, approver, approve } = await approvalFixture();
      const oldBrowser = browserCookie(await login(oldPassword));
      const oldLegacyLogin = browserCookie(await login(oldPassword, owner, '/api/login'));
      expect((await request(server, '/api/projects', machineCredential(oldPassword))).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      const localUser = await requestJson(server, 'POST', '/api/auth/users', { username: member, password: memberPassword }, oldBrowser);
      expect(localUser.status).toBe(201);
      const memberBrowser = browserCookie(await login(memberPassword, member), 'cds_gh_session');

      expect((await rotate(oldPassword, newPassword, oldBrowser)).status).toBe(403);
      checkUnmodified(envFile, content(oldPassword));
      const mismatched = await approve(oldBrowser);
      expect((await rotate(oldPassword, unrelatedPassword, mismatched.headers, mismatched.assertion)).status).toBe(403);
      expect((await rotate(oldPassword, newPassword, mismatched.headers, mismatched.assertion)).status).toBe(403);
      const unverified = await approve(oldBrowser, false);
      expect((await rotate(oldPassword, newPassword, unverified.headers, unverified.assertion)).status).toBe(403);
      const rejected = await approve(oldBrowser);
      expect((await rotate(oldPassword, newPassword, rejected.headers, { ...rejected.assertion, id: 'unlisted-device' })).status).toBe(403);
      const approved = await approve(oldBrowser);
      expect((await rotate(oldPassword, newPassword, { ...approved.headers, ...agentHeaders }, approved.assertion)).status).toBe(403);
      expect((await rotate(oldPassword, newPassword, approved.headers, approved.assertion)).status).toBe(200);
      const updated = fs.readFileSync(envFile, 'utf8');
      const passwordAssignment = /^\s*(?:export\s+)?CDS_PASSWORD=/;
      const sessionGenerationAssignment = /^\s*(?:export\s+)?CDS_BASIC_SESSION_GENERATION=/;
      const withoutRotation = (text: string) => text.split('\n')
        .filter(line => !passwordAssignment.test(line) && !sessionGenerationAssignment.test(line)
          && !line.startsWith('# CDS_SYSTEM_PASSWORD_ROTATION ')).join('\n');
      expect(withoutRotation(updated) === withoutRotation(content(oldPassword)), 'unrelated settings are preserved').toBe(true);
      expect(updated.split('\n').filter(line => passwordAssignment.test(line)).length).toBe(1);
      expect(updated.split('\n').filter(line => sessionGenerationAssignment.test(line))).toHaveLength(1);
      expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
      checkUnmodified(decoy, content(unrelatedPassword));
      for (const prior of [oldBrowser, oldLegacyLogin]) expect((await request(server, '/api/me', prior)).status).toBe(401);
      for (const route of ['/api/auth/login', '/api/login']) {
        expect((await login(oldPassword, owner, route)).status).toBe(401);
        expect((await request(server, '/api/me', browserCookie(await login(newPassword, owner, route)))).status).toBe(200);
      }
      expect((await request(server, '/api/projects', machineCredential(oldPassword))).status).toBe(401);
      expect((await request(server, '/api/projects', machineCredential(newPassword))).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      expect((await request(server, '/api/me', memberBrowser)).status).toBe(200);
      const activity = JSON.parse((await request(server, '/api/auth/activity', browserCookie(await login(newPassword)))).body).activity;
      expect(activity.filter((event: any) => event.action === 'system-password.rotate')).toEqual([
        expect.objectContaining({ userId: approver.id, userLogin: approverName, at: expect.any(String) }),
      ]);
      expect(JSON.stringify(activity)).not.toContain(newPassword);
      const memberAudit = JSON.parse((await request(server, '/api/auth/activity', memberBrowser)).body).activity;
      expect(memberAudit.some((event: any) => event.action === 'system-password.rotate')).toBe(false);

      await flushAllJsonStateStores();
      const previousServer = server;
      await new Promise<void>(resolve => previousServer.close(() => resolve()));
      vi.stubEnv('CDS_PASSWORD', undefined);
      vi.stubEnv('CDS_BASIC_SESSION_GENERATION', undefined);
      loadCdsEnvFile();
      server = await createFixtureServer(authStore);
      expect((await login(oldPassword)).status).toBe(401);
      expect((await request(server, '/api/me', browserCookie(await login(newPassword)))).status).toBe(200);
      expect((await request(server, '/api/me', oldBrowser)).status).toBe(401);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      expect((await request(server, '/api/me', memberBrowser)).status).toBe(200);
      const afterRestart = JSON.parse((await request(server, '/api/auth/activity', browserCookie(await login(newPassword)))).body).activity;
      expect(afterRestart.filter((event: any) => event.action === 'system-password.rotate')).toHaveLength(1);
    });

    it('rejects anonymous, scoped-key, machine, incorrect and weak attempts and preserves local-account password changes', async () => {
      const { envFile, content } = configure();
      server = await createFixtureServer();
      const cookie = browserCookie(await login(oldPassword));
      for (const headers of [{}, agentHeaders, machineCredential(oldPassword)]) {
        expect([401, 403]).toContain((await rotate(oldPassword, newPassword, headers)).status);
        checkUnmodified(envFile, content(oldPassword));
      }
      const unavailable = await rotate(oldPassword, newPassword, cookie);
      expect(unavailable.status).toBe(409);
      expect(errorCode(unavailable)).toBe('account_action_required');
      const noPasskeyApproval = await requestJson(server!, 'POST', rotatePath + '/approval',
        { oldPassword, newPassword }, cookie);
      expect(noPasskeyApproval.status).toBe(409);
      expect(errorCode(noPasskeyApproval)).toBe('system_password_approval_unavailable');
      checkUnmodified(envFile, content(oldPassword));

      expect((await requestJson(server, 'POST', '/api/auth/users', {
        username: member, password: memberPassword, isSystemOwner: true,
      }, cookie)).status).toBe(201);
      const local = browserCookie(await login(memberPassword, member), 'cds_gh_session');
      expect((await request(server, '/api/auth/users', local)).status).toBe(200);
      expect((await rotate(oldPassword, newPassword, local)).status).toBe(400);
      expect((await rotate(memberPassword, nextMemberPassword, local)).status).toBe(200);
      expect((await request(server, '/api/me', local)).status).toBe(401);
      expect((await login(memberPassword, member)).status).toBe(401);
      expect((await login(nextMemberPassword, member)).status).toBe(200);
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
      checkUnmodified(envFile, content(oldPassword));
    });

    it('leaves the externally replaced authority and active sessions intact when the file disagrees', async () => {
      const { envFile, decoy, content } = configure(true);
      const { approve } = await approvalFixture();
      const cookie = browserCookie(await login(oldPassword));
      const approved = await approve(cookie);
      fs.writeFileSync(envFile, content(unrelatedPassword));
      const denied = await rotate(oldPassword, newPassword, approved.headers, approved.assertion);
      expect(denied.status).toBe(409);
      expect(errorCode(denied) === 'system_password_source_mismatch').toBe(true);
      checkUnmodified(envFile, content(unrelatedPassword));
      checkUnmodified(decoy, content(unrelatedPassword));
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
      expect((await login(oldPassword)).status).toBe(200);
      expect((await login(newPassword)).status).toBe(401);
    });

    it('rejects a concurrent writer lock without taking over the selected file', async () => {
      const { envFile, content } = configure(true);
      const { approve } = await approvalFixture();
      const cookie = browserCookie(await login(oldPassword));
      const approved = await approve(cookie);
      const lock = `${envFile}.write.lock`;
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'owner'), `${process.pid}\nsynthetic-owner\n`, { mode: 0o600 });
      expect((await rotate(oldPassword, newPassword, approved.headers, approved.assertion)).status).toBe(409);
      expect(fs.existsSync(path.join(lock, 'owner'))).toBe(true);
      checkUnmodified(envFile, content(oldPassword));
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
    });
  });

  describe('environment owner password rotation with a recorded account action', () => {
    const owner = 'fixture-environment-owner';
    const oldPassword = 'Synthetic-before-Q8a61yR!';
    const newPassword = 'Synthetic-after-X4c73kD!';
    const unrelatedPassword = 'Synthetic-stale-Z9u65pL!';
    const member = 'fixture-local-member';
    const memberPassword = 'Synthetic-member-V7r32gW!';
    const nextMemberPassword = 'Synthetic-member-next-P6j17nK!';
    const localOwner = 'fixture-local-owner';
    const localOwnerPassword = 'Synthetic-local-owner-S3z52tM!';
    const agentKey = 'cdsp_rotation_synthetic_project_key';
    const staticKey = 'rotation-fixture-static-key';
    const projectId = 'rotation-fixture-project';
    const personalPath = '/api/auth/change-password';
    const systemPath = '/api/auth/system-password';
    const noticePath = '/api/auth/sign-in-notice';
    const systemProof = 'cds_system_session_proof';
    const reason = 'Scheduled rotation of the shared system account in this fixture';
    const agentHeaders = { 'X-AI-Access-Key': agentKey };
    const staticHeaders = { 'X-AI-Access-Key': staticKey };
    const desktopAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
    const mobileAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';

    interface RotationRequest {
      id: string;
      targetName: string;
      expiresAt: string;
      status: string;
      affectedSessions: number;
    }

    beforeEach(() => {
      for (const name of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    function configure() {
      const envFile = path.join(tmpDir, 'selected-auth.env');
      const decoy = path.join(tmpDir, '.cds.env');
      const content = (password: string) => [
        '# Synthetic owner configuration',
        `export CDS_USERNAME="${owner}"`,
        '',
        `CDS_PASSWORD='${password}'`,
        '# Adjacent values retain exact bytes',
        "export CDS_MODE='standalone'",
        '',
      ].join('\n');
      fs.writeFileSync(envFile, content(oldPassword), { mode: 0o600 });
      fs.writeFileSync(decoy, content(unrelatedPassword), { mode: 0o600 });
      vi.stubEnv('CDS_ENV_FILE', envFile);
      vi.stubEnv('CDS_AUTH_MODE', 'basic');
      vi.stubEnv('CDS_USERNAME', undefined);
      vi.stubEnv('CDS_PASSWORD', undefined);
      vi.stubEnv('CDS_BASIC_SESSION_GENERATION', undefined);
      vi.stubEnv('CDS_AI_ACCESS_KEY', staticKey);
      vi.stubEnv('CDS_MODE', 'standalone');
      vi.stubEnv('CDS_SSO_ENABLED', 'false');
      loadCdsEnvFile();
      return { envFile, decoy, content };
    }

    function createFixtureServer(authStore?: MemoryAuthStore) {
      return startServer(buildRealServerWithEvents([], state => {
        if (state.getProject(projectId)) return;
        const now = new Date().toISOString();
        state.addProject({ id: projectId, slug: projectId, name: 'Synthetic project', kind: 'git', createdAt: now, updatedAt: now });
        state.addAgentKey(projectId, { id: 'rotation-fixture-key', label: 'synthetic', scope: 'rw',
          hash: crypto.createHash('sha256').update(agentKey).digest('hex'), createdAt: now });
      }, authStore));
    }

    function login(password: string, username = owner, endpoint = '/api/auth/login', headers: http.OutgoingHttpHeaders = {}) {
      return requestJson(server!, 'POST', endpoint, { username, password }, headers);
    }

    function issuedCookie(response: HttpResponse, name: string): string | undefined {
      return response.headers['set-cookie']?.map(line => line.split(';', 1)[0]).find(pair =>
        [name, `__Host-${name}`].some(candidate => pair.startsWith(`${candidate}=`) && pair.length > candidate.length + 1),
      );
    }

    function browserCookie(loginResponse: HttpResponse, name = 'cds_token') {
      expect(loginResponse.status).toBe(200);
      const cookie = issuedCookie(loginResponse, name);
      expect(Boolean(cookie), 'expected an authenticated browser cookie').toBe(true);
      const proof = name === 'cds_token' ? issuedCookie(loginResponse, systemProof) : undefined;
      return { Cookie: [cookie, proof].filter(Boolean).join('; ') };
    }

    interface SystemBrowser {
      authCookie: string;
      proofCookie?: string;
      userAgent: string;
    }

    async function systemBrowser(userAgent: string, endpoint = '/api/auth/login', password = oldPassword): Promise<SystemBrowser> {
      const response = await login(password, owner, endpoint, { 'User-Agent': userAgent });
      expect(response.status).toBe(200);
      const authCookie = issuedCookie(response, 'cds_token');
      expect(Boolean(authCookie), 'a shared-account login keeps the ordinary authentication cookie').toBe(true);
      return {
        authCookie: authCookie!,
        proofCookie: issuedCookie(response, systemProof),
        userAgent,
      };
    }

    function systemBrowserHeaders(browser: SystemBrowser): http.OutgoingHttpHeaders {
      return {
        Cookie: [browser.authCookie, browser.proofCookie].filter(Boolean).join('; '),
        'User-Agent': browser.userAgent,
      };
    }

    async function refreshSystemBrowser(browser: SystemBrowser): Promise<SystemBrowser> {
      const response = await request(server!, '/api/me', systemBrowserHeaders(browser));
      expect(response.status).toBe(200);
      return {
        ...browser,
        authCookie: issuedCookie(response, 'cds_token') ?? browser.authCookie,
        proofCookie: issuedCookie(response, systemProof) ?? browser.proofCookie,
      };
    }

    function changePersonal(before: string, after: string, headers: http.OutgoingHttpHeaders) {
      return requestJson(server!, 'POST', personalPath, { oldPassword: before, newPassword: after }, headers);
    }

    function prepare(headers: http.OutgoingHttpHeaders) {
      return requestJson(server!, 'POST', `${systemPath}/prepare`, { reason }, headers);
    }

    function confirm(
      id: string, headers: http.OutgoingHttpHeaders, before = oldPassword, after = newPassword,
      options: { targetName?: string; notify?: boolean } = {},
    ) {
      return requestJson(server!, 'POST', `${systemPath}/${id}/confirm`, {
        targetName: owner,
        oldPassword: before,
        newPassword: after,
        notify: true,
        ...options,
      }, headers);
    }

    async function prepareRequest(headers: http.OutgoingHttpHeaders): Promise<RotationRequest> {
      const response = await prepare(headers);
      expect(response.status).toBe(201);
      const pending = (JSON.parse(response.body) as { request: RotationRequest }).request;
      expect(typeof pending.id === 'string' && pending.id.length > 0).toBe(true);
      expect(pending.targetName).toBe(owner);
      expect(Date.parse(pending.expiresAt)).toBeGreaterThan(Date.now());
      expect(pending.status).toBe('pending');
      expect([oldPassword, newPassword].some(secret => response.body.includes(secret)), 'approval response contains no password').toBe(false);
      return pending;
    }

    function expectCompleted(response: HttpResponse, id: string) {
      expect(response.status).toBe(200);
      const completed = (JSON.parse(response.body) as { request: RotationRequest }).request;
      expect({ id: completed.id, status: completed.status }).toEqual({ id, status: 'completed' });
      expect([oldPassword, newPassword].some(secret => response.body.includes(secret)), 'rotation receipt contains no password').toBe(false);
    }

    async function restartFixture(authStore: MemoryAuthStore) {
      await flushAllJsonStateStores();
      if (server?.listening) {
        const current = server;
        await new Promise<void>(resolve => current.close(() => resolve()));
      }
      vi.stubEnv('CDS_PASSWORD', undefined);
      vi.stubEnv('CDS_BASIC_SESSION_GENERATION', undefined);
      loadCdsEnvFile();
      server = await createFixtureServer(authStore);
    }

    function checkRotationFile(filename: string, original: string) {
      const updated = fs.readFileSync(filename, 'utf8');
      const passwordAssignment = /^\s*(?:export\s+)?CDS_PASSWORD=/;
      const signingAssignment = /^\s*(?:export\s+)?CDS_BASIC_SESSION_GENERATION=/;
      const withoutRotation = (text: string) => text.split('\n').filter(line =>
        !passwordAssignment.test(line) && !signingAssignment.test(line),
      ).join('\n');
      expect(withoutRotation(updated) === withoutRotation(original), 'adjacent configuration is preserved byte for byte').toBe(true);
      expect(updated.split('\n').filter(line => passwordAssignment.test(line)).length).toBe(1);
      const signing = updated.split('\n').filter(line => signingAssignment.test(line));
      expect(signing.length).toBe(1);
      expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
      return signing[0]!;
    }

    function machineCredential(password: string) {
      return { 'X-CDS-Token': crypto.createHash('sha256').update(`cds:${owner}:${password}`).digest('hex') };
    }

    function checkUnmodified(filename: string, expected: string) {
      expect(fs.readFileSync(filename, 'utf8') === expected, 'configuration bytes were preserved').toBe(true);
    }

    function errorCode(response: HttpResponse): unknown {
      try { return JSON.parse(response.body).code; } catch { return undefined; }
    }

    it('registers independently refreshed shared-account browsers and exposes safe session summaries', async () => {
      configure();
      server = await createFixtureServer(new MemoryAuthStore());
      const desktopLogin = await systemBrowser(desktopAgent);
      const mobileLogin = await systemBrowser(mobileAgent, '/api/login');
      expect(Boolean(desktopLogin.proofCookie && mobileLogin.proofCookie), 'each shared-account login issues session proof').toBe(true);
      expect((await request(server, '/api/me', { Cookie: desktopLogin.proofCookie })).status).toBe(401);
      const proofValue = desktopLogin.proofCookie!.split('=', 2)[1];
      expect((await request(server, '/api/me', { Cookie: `cds_gh_session=${proofValue}` })).status).toBe(401);
      const desktop = await refreshSystemBrowser(desktopLogin);
      const mobile = await refreshSystemBrowser(mobileLogin);
      expect(desktop.proofCookie === mobile.proofCookie, 'the browsers have distinct proofs').toBe(false);

      const status = await request(server, systemPath, systemBrowserHeaders(desktop));
      expect(status.status).toBe(200);
      const { sessions } = JSON.parse(status.body) as {
        sessions: Array<{ device: string; location: string | null; createdAt: string; lastSeenAt: string }>;
      };
      expect(Array.isArray(sessions)).toBe(true);
      expect(sessions.length).toBe(2);
      expect(sessions.map(session => session.device).sort()).toEqual(['Linux', 'iOS']);
      for (const session of sessions) {
        expect(Object.keys(session).sort()).toEqual(['createdAt', 'device', 'lastSeenAt', 'location']);
        const created = Date.parse(session.createdAt);
        const seen = Date.parse(session.lastSeenAt);
        expect(Number.isFinite(created) && Number.isFinite(seen) && seen >= created).toBe(true);
      }
      const rawSecrets = [desktop.authCookie, desktop.proofCookie!, mobile.authCookie, mobile.proofCookie!]
        .map(cookie => cookie.slice(cookie.indexOf('=') + 1));
      for (const secret of [...rawSecrets, oldPassword, newPassword]) {
        expect(status.body.includes(secret), 'session summaries contain no plaintext credential').toBe(false);
      }
      for (const rawAgent of [desktopAgent, mobileAgent]) {
        expect(status.body.includes(rawAgent), 'session summaries use safe device labels').toBe(false);
      }
      expect((await prepareRequest(systemBrowserHeaders(desktop))).affectedSessions).toBe(2);
    });

    it('requires proof for a rotated shared-account browser to read its sign-in notice', async () => {
      configure();
      const authStore = new MemoryAuthStore();
      server = await createFixtureServer(authStore);
      const browser = await refreshSystemBrowser(await systemBrowser(desktopAgent));
      const pending = await prepareRequest(systemBrowserHeaders(browser));
      expectCompleted(await confirm(pending.id, systemBrowserHeaders(browser)), pending.id);
      expect((await request(server, '/api/me', { Cookie: browser.authCookie })).status).toBe(401);

      for (const headers of [{}, { Cookie: browser.authCookie }, { Cookie: `${systemProof}=fixture-unregistered-proof` }]) {
        const notice = await request(server, noticePath, headers);
        expect(notice.status).toBe(200);
        expect((JSON.parse(notice.body) as { notice: unknown }).notice === null).toBe(true);
      }
      expect(Boolean(browser.proofCookie), 'the stale browser can still prove its registered session').toBe(true);
      const proof = { Cookie: browser.proofCookie! };
      expect((await request(server, '/api/me', proof)).status).toBe(401);
      const noticed = await request(server, noticePath, proof);
      expect(noticed.status).toBe(200);
      const notice = (JSON.parse(noticed.body) as {
        notice: { action: string; at: string; requestId?: string; receiptId?: string } | null;
      }).notice;
      expect(notice?.action).toBe('rotate-system-password');
      expect(Number.isFinite(Date.parse(notice?.at ?? ''))).toBe(true);
      if (notice?.requestId !== undefined) expect(notice.requestId).toBe(pending.id);
      if (notice?.receiptId !== undefined) expect(notice.receiptId).toBe(pending.id);
      expect(Object.keys(notice ?? {}).every(key => ['action', 'at', 'requestId', 'receiptId'].includes(key))).toBe(true);
      expect(noticed.body.includes(oldPassword) || noticed.body.includes(newPassword), 'sign-in notice contains no password').toBe(false);

      const freshBrowser = await systemBrowser(desktopAgent, '/api/auth/login', newPassword);
      expect((await request(server, '/api/me', systemBrowserHeaders(freshBrowser))).status).toBe(200);
      const freshNotice = await request(server, noticePath, { Cookie: freshBrowser.proofCookie });
      expect(freshNotice.status).toBe(200);
      expect((JSON.parse(freshNotice.body) as { notice: unknown }).notice === null).toBe(true);
      await restartFixture(authStore);
      const afterRestart = await request(server, noticePath, proof);
      expect(afterRestart.status).toBe(200);
      expect((JSON.parse(afterRestart.body) as { notice: typeof notice }).notice).toEqual(notice);
      expect((await request(server, '/api/me', { Cookie: browser.authCookie })).status).toBe(401);
    });

    it('directs the live system owner to one-time approval from the former password route', async () => {
      const { envFile, content } = configure();
      server = await createFixtureServer();
      const cookie = browserCookie(await login(oldPassword));
      const response = await changePersonal(oldPassword, newPassword, cookie);
      expect(response.status).toBe(409);
      expect(errorCode(response)).toBe('account_action_required');
      checkUnmodified(envFile, content(oldPassword));
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
    });

    it('requires distinct confirmations and keeps original sessions invalid after restoring the prior password and restarting', async () => {
      const { envFile, decoy, content } = configure();
      const authStore = new MemoryAuthStore();
      server = await createFixtureServer(authStore);
      const oldBrowser = browserCookie(await login(oldPassword));
      const oldLegacyLogin = browserCookie(await login(oldPassword, owner, '/api/login'));
      expect((await request(server, '/api/projects', machineCredential(oldPassword))).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      const localUser = await requestJson(server, 'POST', '/api/auth/users', { username: member, password: memberPassword }, oldBrowser);
      expect(localUser.status).toBe(201);
      const memberBrowser = browserCookie(await login(memberPassword, member), 'cds_gh_session');
      const secondOwner = await requestJson(server, 'POST', '/api/auth/users', {
        username: localOwner, password: localOwnerPassword, isSystemOwner: true,
      }, oldBrowser);
      expect(secondOwner.status).toBe(201);
      const secondOwnerId = (JSON.parse(secondOwner.body) as { user: { id: string } }).user.id;
      const localOwnerBrowser = browserCookie(await login(localOwnerPassword, localOwner), 'cds_gh_session');

      const first = await prepareRequest(oldBrowser);
      checkUnmodified(envFile, content(oldPassword));
      expect((await request(server, '/api/me', oldBrowser)).status).toBe(200);
      expectCompleted(await confirm(first.id, oldBrowser), first.id);
      const firstSigning = checkRotationFile(envFile, content(oldPassword));
      checkUnmodified(decoy, content(unrelatedPassword));
      for (const prior of [oldBrowser, oldLegacyLogin]) expect((await request(server, '/api/me', prior)).status).toBe(401);
      for (const route of ['/api/auth/login', '/api/login']) {
        expect((await login(oldPassword, owner, route)).status).toBe(401);
        expect((await request(server, '/api/me', browserCookie(await login(newPassword, owner, route)))).status).toBe(200);
      }
      expect((await request(server, '/api/projects', machineCredential(oldPassword))).status).toBe(401);
      expect((await request(server, '/api/projects', machineCredential(newPassword))).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      expect((await request(server, '/api/me', memberBrowser)).status).toBe(200);

      const firstRotatedBrowser = browserCookie(await login(newPassword));
      const replay = await confirm(first.id, firstRotatedBrowser, newPassword, unrelatedPassword);
      expectCompleted(replay, first.id);
      expect(checkRotationFile(envFile, content(oldPassword)) === firstSigning, 'replaying approval preserves the completed rotation').toBe(true);
      expect((await login(unrelatedPassword)).status).toBe(401);
      await restartFixture(authStore);
      expect((await login(oldPassword)).status).toBe(401);
      expect((await request(server, '/api/me', firstRotatedBrowser)).status).toBe(200);
      expect((await request(server, '/api/me', oldBrowser)).status).toBe(401);

      const restore = await prepareRequest(localOwnerBrowser);
      expect(restore.id).not.toBe(first.id);
      expectCompleted(await confirm(restore.id, localOwnerBrowser, newPassword, oldPassword), restore.id);
      const restoredSigning = checkRotationFile(envFile, content(oldPassword));
      expect(restoredSigning === firstSigning, 'each confirmation rotates the signing seed').toBe(false);
      checkUnmodified(decoy, content(unrelatedPassword));
      for (const prior of [oldBrowser, oldLegacyLogin, firstRotatedBrowser]) {
        expect((await request(server, '/api/me', prior)).status).toBe(401);
      }
      expect((await login(newPassword)).status).toBe(401);
      const restoredBrowser = browserCookie(await login(oldPassword));
      expect((await request(server, '/api/me', restoredBrowser)).status).toBe(200);
      await restartFixture(authStore);
      for (const prior of [oldBrowser, oldLegacyLogin, firstRotatedBrowser]) {
        expect((await request(server, '/api/me', prior)).status).toBe(401);
      }
      expect((await request(server, '/api/me', restoredBrowser)).status).toBe(200);
      expect((await login(oldPassword)).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      expect((await request(server, '/api/me', memberBrowser)).status).toBe(200);

      const audit = await request(server, '/api/auth/activity', restoredBrowser);
      expect(audit.status).toBe(200);
      const activity = await authStore.listActivity();
      const storedReceipts = [];
      for (const [receiptId, actorId, actorName] of [
        [first.id, `basic:${owner}`, owner],
        [restore.id, secondOwnerId, localOwner],
      ]) {
        const stored = await authStore.accountActions?.get(receiptId);
        expect({
          id: stored?.id,
          status: stored?.status,
          targetName: stored?.targetName,
          action: stored?.action,
          reason: stored?.reason,
          requestedBy: stored?.requestedByAccountId,
          approvedBy: stored?.approvedByAccountId,
          executedBy: stored?.executedByAccountId,
        }).toEqual({
          id: receiptId,
          status: 'completed',
          targetName: owner,
          action: 'rotate-system-password',
          reason,
          requestedBy: actorId,
          approvedBy: actorId,
          executedBy: actorId,
        });
        expect(activity.filter(entry => entry.action === 'rotate-system-password'
          && entry.summary.includes(receiptId) && entry.userLogin === actorName).length).toBe(1);
        storedReceipts.push(stored);
      }
      const evidence = [audit.body, JSON.stringify(activity), JSON.stringify(storedReceipts)];
      for (const secret of [oldPassword, newPassword, memberPassword, localOwnerPassword, unrelatedPassword]) {
        expect(evidence.some(value => value.includes(secret)), 'account audit contains no plaintext credentials').toBe(false);
      }
    });

    it('requires owner identity, exact username, notification acknowledgement and valid passwords while preserving personal changes', async () => {
      const { envFile, content } = configure();
      server = await createFixtureServer();
      const cookie = browserCookie(await login(oldPassword));
      const pending = await prepareRequest(cookie);
      const metadata = await request(server, systemPath, cookie);
      expect(metadata.status).toBe(200);
      expect([oldPassword, newPassword].some(secret => metadata.body.includes(secret)), 'system account metadata contains no password').toBe(false);
      expect((await request(server, '/api/projects', staticHeaders)).status).toBe(200);
      expect((await request(server, `/api/projects/${projectId}`, agentHeaders)).status).toBe(200);
      expect((await request(server, '/api/projects', machineCredential(oldPassword))).status).toBe(200);
      expect((await requestJson(server, 'POST', '/api/auth/users', { username: member, password: memberPassword }, cookie)).status).toBe(201);
      const local = browserCookie(await login(memberPassword, member), 'cds_gh_session');
      for (const headers of [{}, agentHeaders, staticHeaders, machineCredential(oldPassword), local]) {
        expect([401, 403]).toContain((await request(server, systemPath, headers)).status);
        expect([401, 403]).toContain((await prepare(headers)).status);
        expect([401, 403]).toContain((await confirm(pending.id, headers)).status);
        checkUnmodified(envFile, content(oldPassword));
      }
      const wrongName = await confirm(pending.id, cookie, oldPassword, newPassword, { targetName: 'fixture-other-owner' });
      expect(wrongName.status).toBe(400);
      const noNotice = await confirm(pending.id, cookie, oldPassword, newPassword, { notify: undefined });
      expect(noNotice.status).toBe(400);
      const rejectedNotice = await confirm(pending.id, cookie, oldPassword, newPassword, { notify: false });
      expect(rejectedNotice.status).toBe(400);
      const wrongPassword = await confirm(pending.id, cookie, unrelatedPassword);
      expect(wrongPassword.status).toBe(400);
      expect(errorCode(wrongPassword) === 'invalid_credentials').toBe(true);
      expect((await confirm(pending.id, cookie, oldPassword, 'weak')).status).toBe(400);
      checkUnmodified(envFile, content(oldPassword));

      expect((await changePersonal(oldPassword, newPassword, local)).status).toBe(400);
      expect((await changePersonal(memberPassword, nextMemberPassword, local)).status).toBe(200);
      expect((await request(server, '/api/me', local)).status).toBe(401);
      expect((await login(memberPassword, member)).status).toBe(401);
      expect((await login(nextMemberPassword, member)).status).toBe(200);
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
      checkUnmodified(envFile, content(oldPassword));
    });

    it('leaves the externally replaced authority and active sessions intact when the file disagrees', async () => {
      const { envFile, decoy, content } = configure();
      const authStore = new MemoryAuthStore();
      server = await createFixtureServer(authStore);
      const cookie = browserCookie(await login(oldPassword));
      const pending = await prepareRequest(cookie);
      fs.writeFileSync(envFile, content(unrelatedPassword));
      const denied = await confirm(pending.id, cookie);
      expect(denied.status).toBe(409);
      expect(errorCode(denied) === 'system_password_source_mismatch').toBe(true);
      const failed = await authStore.accountActions?.get(pending.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.failureCode).toBe('system_password_source_mismatch');
      checkUnmodified(envFile, content(unrelatedPassword));
      checkUnmodified(decoy, content(unrelatedPassword));
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
      expect((await login(oldPassword)).status).toBe(200);
      expect((await login(newPassword)).status).toBe(401);
    });

    it('rejects a concurrent writer lock without taking over the selected file', async () => {
      const { envFile, content } = configure();
      server = await createFixtureServer();
      const cookie = browserCookie(await login(oldPassword));
      const pending = await prepareRequest(cookie);
      const lock = `${envFile}.write.lock`;
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'owner'), `${process.pid}\nsynthetic-owner\n`, { mode: 0o600 });
      expect([409, 423, 503]).toContain((await confirm(pending.id, cookie)).status);
      expect(fs.existsSync(path.join(lock, 'owner'))).toBe(true);
      checkUnmodified(envFile, content(oldPassword));
      expect((await request(server, '/api/me', cookie)).status).toBe(200);
    });
  });

  it('real createServer gates protected routes when SSO is the only login method', async () => {
    try {
      process.env.CDS_SSO_ENABLED = '1';
      process.env.CDS_SSO_AUTHORIZATION_URL = 'https://map.example/api/console-sso/authorize';
      process.env.CDS_SSO_TOKEN_URL = 'https://map.example/api/console-sso/token';
      process.env.CDS_SSO_CLIENT_ID = 'cds-console';
      process.env.CDS_SSO_CLIENT_SECRET = 'secret-value';

      const app = buildRealServerWithEvents([]);
      server = await startServer(app);

      const publicStatus = await request(server, '/api/auth/public-status');
      expect(publicStatus.status).toBe(200);
      expect(JSON.parse(publicStatus.body)).toMatchObject({
        mode: 'sso',
        enabled: true,
        loginMethods: {
          github: false,
          local: false,
          sso: true,
        },
      });

      const protectedApi = await request(server, '/api/server-events');
      expect(protectedApi.status).toBe(401);
      expect(JSON.parse(protectedApi.body).error).toBe('unauthorized');

      const start = await request(server, '/api/auth/sso/start');
      expect(start.status).toBe(302);
      expect(String(start.headers.location)).toContain('https://map.example/api/console-sso/authorize');
    } finally {
      delete process.env.CDS_SSO_ENABLED;
      delete process.env.CDS_SSO_AUTHORIZATION_URL;
      delete process.env.CDS_SSO_TOKEN_URL;
      delete process.env.CDS_SSO_CLIENT_ID;
      delete process.env.CDS_SSO_CLIENT_SECRET;
    }
  });

  it('reports human approval capabilities separately from project-key authentication', async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'basic'); vi.stubEnv('CDS_USERNAME', 'operator'); vi.stubEnv('CDS_PASSWORD', 'secret'); vi.stubEnv('CDS_SSO_ENABLED', 'false');
    try {
      const key = 'cdsp_approval_fixture-project-key';
      const app = buildRealServerWithEvents([], state => {
        state.addProject({ id: 'approval-project', slug: 'approval-project', name: 'Approval Project', kind: 'git', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        state.addAgentKey('approval-project', { id: 'approval-key', label: 'fixture', scope: 'rw', hash: crypto.createHash('sha256').update(key).digest('hex'), createdAt: new Date().toISOString() });
      });
      server = await startServer(app);
      const machine = { 'X-AI-Access-Key': key };
      const machineStatus = await request(server, '/api/auth/status', machine);
      expect(machineStatus.status).toBe(200);
      expect(JSON.parse(machineStatus.body).approvalCapabilities).toEqual({ operator: false, accessRequests: false });
      expect((await request(server, '/api/cds-system/operator/requests', machine)).status).toBe(403);
      expect((await request(server, '/api/access-requests', machine)).status).toBe(403);
      const login = await requestJson(server, 'POST', '/api/login', { username: 'operator', password: 'secret' });
      expect(login.status).toBe(200);
      const raw = login.headers['set-cookie']; const cookie = (Array.isArray(raw) ? raw[0] : String(raw)).split(';')[0];
      const human = { Cookie: cookie };
      expect(JSON.parse((await request(server, '/api/auth/status', human)).body).approvalCapabilities)
        .toEqual({ operator: true, accessRequests: true });
      expect((await request(server, '/api/cds-system/operator/requests', human)).status).toBe(200);
      expect((await request(server, '/api/access-requests', human)).status).toBe(200);
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps disabled-mode access requests available without claiming human operator permission', async () => {
    vi.stubEnv('CDS_AUTH_MODE', 'disabled'); vi.stubEnv('CDS_USERNAME', ''); vi.stubEnv('CDS_PASSWORD', ''); vi.stubEnv('CDS_SSO_ENABLED', 'false');
    try {
      server = await startServer(buildRealServerWithEvents([]));
      expect(JSON.parse((await request(server, '/api/auth/status')).body).approvalCapabilities)
        .toEqual({ operator: false, accessRequests: true });
      expect((await request(server, '/api/cds-system/operator/requests')).status).toBe(403);
      expect((await request(server, '/api/access-requests')).status).toBe(200);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['basic', 'sso-only'] as const)('keeps %s Ticket SSO project access without granting system ownership', async (mode) => {
    const previousUser = process.env.CDS_USERNAME;
    const previousPassword = process.env.CDS_PASSWORD;
    try {
      if (mode === 'basic') {
        process.env.CDS_USERNAME = 'operator';
        process.env.CDS_PASSWORD = 'secret';
      } else {
        delete process.env.CDS_USERNAME;
        delete process.env.CDS_PASSWORD;
      }
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true,
        data: { subject: 'provider:compat-user', username: 'sso-user', displayName: 'SSO User' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
      const app = buildRealServerWithEvents([], state => {
        state.addProject({ id: 'sso-compat-project', slug: 'sso-compat-project', name: 'SSO兼容项目', kind: 'git',
          dockerNetwork: 'sso-compat', legacyFlag: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        state.addBranch({ id: 'sso-compat-branch', projectId: 'sso-compat-project', branch: 'main', status: 'idle',
          worktreePath: tmpDir, services: {}, createdAt: new Date().toISOString() });
        state.setSsoConfig({ enabled: true, providerId: 'ticket-sso', label: '使用 SSO 登录',
          authorizationUrl: 'https://provider.example/authorize', tokenUrl: 'https://provider.example/token',
          clientId: 'cds-console', clientSecret: 'fake-sso-secret', defaultRedirect: '/project-list' });
      });
      server = await startServer(app);
      const start = await request(server, '/api/auth/sso/start');
      const state = new URL(String(start.headers.location)).searchParams.get('state');
      expect(state).toBeTruthy();
      const exchange = await requestJson(server, 'POST', '/api/auth/sso/exchange', { code: 'a'.repeat(43), state });
      expect(exchange.status).toBe(200);
      const rawCookie = Array.isArray(exchange.headers['set-cookie']) ? exchange.headers['set-cookie'][0] : String(exchange.headers['set-cookie'] || '');
      const headers = { Cookie: rawCookie.split(';')[0] };
      const status = await request(server, '/api/auth/status', headers);
      expect(JSON.parse(status.body).user).toMatchObject({ authProvider: 'ticket-sso', isSystemOwner: false });
      expect(JSON.parse(status.body).approvalCapabilities).toEqual({ operator: false, accessRequests: mode === 'sso-only' });
      const projects = await request(server, '/api/projects', headers);
      expect(projects.status).toBe(200);
      expect(JSON.parse(projects.body).projects.map((project: { id: string }) => project.id)).toContain('sso-compat-project');
      const branches = await request(server, '/api/branches?project=sso-compat-project', headers);
      expect(branches.status).toBe(200);
      expect(JSON.parse(branches.body).branches.map((branch: { id: string }) => branch.id)).toEqual(['sso-compat-branch']);
      expect((await request(server, '/api/projects/sso-compat-project', headers)).status).toBe(200);
      expect((await request(server, '/api/auth/sso/config', headers)).status).toBe(403);
      expect((await requestJson(server, 'PUT', '/api/auth/sso/config', { enabled: false }, headers)).status).toBe(403);
      const logout = await requestJson(server, 'POST', '/api/auth/sso/logout', {}, headers);
      expect(logout.status).toBe(200);
      expect((await request(server, '/api/projects', headers)).status).toBe(401);
    } finally {
      vi.unstubAllGlobals();
      if (previousUser === undefined) delete process.env.CDS_USERNAME;
      else process.env.CDS_USERNAME = previousUser;
      if (previousPassword === undefined) delete process.env.CDS_PASSWORD;
      else process.env.CDS_PASSWORD = previousPassword;
    }
  });

  it('does not expose SSO config to SSO sessions or project-scoped Agent keys', async () => {
    const prevUser = process.env.CDS_USERNAME;
    const prevPass = process.env.CDS_PASSWORD;
    try {
      process.env.CDS_USERNAME = 'operator';
      process.env.CDS_PASSWORD = 'secret';
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        success: true,
        data: {
          subject: 'provider:user-1',
          username: 'sso-user',
          displayName: 'SSO User',
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })));

      const projectKey = 'cdsp_reviewconfig_review-key-secret';
      const app = buildRealServerWithEvents([], (stateService) => {
        stateService.addProject({
          id: 'review-config-project',
          slug: 'reviewconfig-project',
          name: 'Review Config Project',
          kind: 'git',
          dockerNetwork: 'cds-proj-review-config',
          legacyFlag: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        stateService.addAgentKey('review-config-project', {
          id: 'review01',
          label: 'review project key',
          hash: crypto.createHash('sha256').update(projectKey).digest('hex'),
          scope: 'rw',
          createdAt: new Date().toISOString(),
        });
        stateService.setSsoConfig({
          enabled: true,
          providerId: 'ticket-sso',
          label: '使用 SSO 登录',
          authorizationUrl: 'https://provider.example/authorize',
          tokenUrl: 'https://provider.example/token',
          clientId: 'cds-console',
          clientSecret: 'stored-secret',
          defaultRedirect: '/project-list',
        });
      });
      server = await startServer(app);

      const start = await request(server, '/api/auth/sso/start');
      const state = new URL(String(start.headers.location)).searchParams.get('state');
      expect(state).toBeTruthy();
      const exchange = await requestJson(server, 'POST', '/api/auth/sso/exchange', {
        code: 'a'.repeat(43),
        state,
      });
      expect(exchange.status).toBe(200);
      const ssoCookie = (Array.isArray(exchange.headers['set-cookie'])
        ? exchange.headers['set-cookie'][0]
        : String(exchange.headers['set-cookie'] || '')).split(';')[0];

      const deniedSsoRead = await request(server, '/api/auth/sso/config', { Cookie: ssoCookie });
      expect(deniedSsoRead.status).toBe(403);
      expect(deniedSsoRead.body).not.toContain('stored-secret');
      expect(deniedSsoRead.body).not.toContain('provider.example/token');

      const deniedAgentRead = await request(server, '/api/auth/sso/config', {
        'X-AI-Access-Key': projectKey,
      });
      expect(deniedAgentRead.status).toBe(403);
      expect(deniedAgentRead.body).not.toContain('cds-console');
      expect(deniedAgentRead.body).not.toContain('provider.example/token');

      const denied = await requestJson(server, 'PUT', '/api/auth/sso/config', {
        enabled: false,
        label: '不应保存',
      }, { Cookie: ssoCookie });
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.body).error).toBe('human_owner_required');

      const login = await requestJson(server, 'POST', '/api/login', {
        username: 'operator',
        password: 'secret',
      });
      expect(login.status).toBe(200);
      const localCookie = (Array.isArray(login.headers['set-cookie'])
        ? login.headers['set-cookie'][0]
        : String(login.headers['set-cookie'] || '')).split(';')[0];
      const allowedRead = await request(server, '/api/auth/sso/config', { Cookie: localCookie });
      expect(allowedRead.status).toBe(200);
      expect(JSON.parse(allowedRead.body)).toMatchObject({
        clientId: 'cds-console',
        hasClientSecret: true,
      });
      expect(allowedRead.body).not.toContain('stored-secret');
      const allowed = await requestJson(server, 'PUT', '/api/auth/sso/config', {
        enabled: false,
        label: '本地所有者可保存',
      }, { Cookie: localCookie });
      expect(allowed.status).toBe(200);
      expect(JSON.parse(allowed.body).label).toBe('本地所有者可保存');
    } finally {
      vi.unstubAllGlobals();
      if (prevUser === undefined) delete process.env.CDS_USERNAME;
      else process.env.CDS_USERNAME = prevUser;
      if (prevPass === undefined) delete process.env.CDS_PASSWORD;
      else process.env.CDS_PASSWORD = prevPass;
    }
  });

  it('preserves and invalidates the existing HTTPS GitHub session when passkeys are disabled', async () => {
    try {
      process.env.CDS_AUTH_MODE = 'github';
      process.env.CDS_GITHUB_CLIENT_ID = 'test-client';
      process.env.CDS_GITHUB_CLIENT_SECRET = 'test-secret';
      process.env.CDS_PUBLIC_BASE_URL = 'https://cds.example.test';
      const authStore = new MemoryAuthStore();
      const user = await authStore.upsertUser({
        githubId: 42,
        githubLogin: 'logout-user',
        email: null,
        name: 'Logout User',
        avatarUrl: null,
        orgs: [],
      });
      const session = await authStore.createSession({
        userId: user.id,
        ttlMs: 60_000,
        userAgent: 'integration-test',
        ipAddress: '127.0.0.1',
      });
      const app = buildRealServerWithEvents([], undefined, authStore);
      server = await startServer(app);

      const existing = await request(server, '/api/me', { Cookie: `cds_gh_session=${session.token}` });
      expect(existing.status).toBe(200);
      expect(JSON.parse(existing.body).user.id).toBe(user.id);
      const siteStatus = await request(server, '/api/hosted-sso/panel/status');
      expect(siteStatus.status).toBe(200);
      expect(JSON.parse(siteStatus.body)).toEqual({ enabled: false });

      const response = await requestJson(server, 'POST', '/api/auth/sso/logout', {}, {
        Cookie: `cds_gh_session=${session.token}; cds_token=legacy-basic-token`,
      });

      expect(response.status).toBe(200);
      expect(await authStore.findSessionByToken(session.token)).toBeNull();
      const cleared = response.headers['set-cookie'] as string[];
      expect(cleared).toEqual(expect.arrayContaining([
        expect.stringMatching(/^cds_sso_session=.*Max-Age=0.*; Secure/),
        expect.stringMatching(/^cds_gh_session=.*Max-Age=0.*; Secure/),
        expect.stringMatching(/^cds_token=.*Max-Age=0.*; Secure/),
      ]));
    } finally {
      delete process.env.CDS_AUTH_MODE;
      delete process.env.CDS_GITHUB_CLIENT_ID;
      delete process.env.CDS_GITHUB_CLIENT_SECRET;
      delete process.env.CDS_PUBLIC_BASE_URL;
    }
  });

  it.each([true, false])('keeps password and hosted project login available (passkey store: %s)', async (withPasskeys) => {
    const authority = 'https://cds.example.org';
    const version = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
    vi.stubEnv('CDS_AUTH_MODE', 'basic');
    vi.stubEnv('CDS_USERNAME', 'fixture-operator');
    vi.stubEnv('CDS_PASSWORD', 'fixture-operator-password');
    vi.stubEnv('CDS_PUBLIC_BASE_URL', authority);
    vi.stubEnv('CDS_HOSTED_SSO_ENABLED', '1');
    Object.defineProperty(process.versions, 'node', { ...version, value: '22.0.0' });
    try {
      const store = Object.assign(new MemoryAuthStore(), {
        passkeys: withPasskeys ? {
          find: async () => null,
          list: async () => [],
          insert: async () => {},
          advanceCounter: async () => false,
        } : undefined,
        oidcArtifacts: {},
      }) as unknown as MemoryAuthStore;
      const app = buildRealServerWithEvents([], undefined, store);
      const password = 'fixture-account-password';
      await app.locals.cdsAuthService.createLocalUser({ username: 'fixture-member', password });
      await app.locals.cdsAuthService.createLocalUser({ username: 'fixture-site-owner', password, isSystemOwner: true });
      const listener = await startServer(app);
      server = listener;
      const browser = { Host: new URL(authority).host, Origin: authority };

      const status = await request(listener, '/api/auth/public-status', browser);
      expect(JSON.parse(status.body).loginMethods).toMatchObject({ local: true });
      expect(JSON.parse(status.body).loginMethods.passkey).toBeUndefined();
      expect((await requestJson(listener, 'POST', '/api/auth/passkeys/login/options', {}, browser)).status).toBe(withPasskeys ? 404 : 401);

      for (const username of ['fixture-member', 'fixture-site-owner']) {
        const loggedIn = await requestJson(listener, 'POST', '/api/auth/login', { username, password }, browser);
        expect(loggedIn.status).toBe(200);
        const cookie = loggedIn.headers['set-cookie']?.find(value => value.startsWith('__Host-cds_gh_session='))?.split(';')[0];
        expect(cookie).toBeTruthy();
        const signedIn = { ...browser, Cookie: cookie };
        const who = JSON.parse((await request(listener, '/api/auth/status', signedIn)).body);
        expect(who.user.username).toBe(username);
        if (username === 'fixture-member') {
          expect(who.canUsePasskeys).toBeUndefined();
          expect((await requestJson(listener, 'POST', '/api/auth/passkeys/register/options', {}, signedIn)).status).toBe(withPasskeys ? 401 : 403);
        } else {
          expect(who.hostedSiteSso).toBe(true);
          expect(who.canUsePasskeys).toBe(withPasskeys ? true : undefined);
          expect((await request(listener, '/api/hosted-sso/sites', signedIn)).status).toBe(200);
          const saved = await requestJson(listener, 'PUT', '/api/hosted-sso/sites/fixture', {}, signedIn);
          expect(JSON.parse(saved.body).code).toBe('passkey_verification_required');
        }
      }
    } finally {
      Object.defineProperty(process.versions, 'node', version);
      vi.unstubAllEnvs();
    }
  });

  it('requires recent Passkey verification for release, project grants and secret reads on the CDS authority', async () => {
    const authority = 'https://cds.example.org';
    vi.stubEnv('CDS_AUTH_MODE', 'github');
    vi.stubEnv('CDS_GITHUB_CLIENT_ID', 'test-client');
    vi.stubEnv('CDS_GITHUB_CLIENT_SECRET', 'test-secret');
    vi.stubEnv('CDS_PUBLIC_BASE_URL', authority);
    vi.stubEnv('CDS_PASSKEYS_ENABLED', '1');
    try {
      const authStore = Object.assign(new MemoryAuthStore(), {
        passkeys: {
          find: async () => null,
          list: async () => [],
          insert: async () => {},
          advanceCounter: async () => false,
        },
      });
      const user = await authStore.upsertUser({
        githubId: 42, githubLogin: 'verification-user', email: null, name: 'Verification User', avatarUrl: null, orgs: [],
      });
      const session = { userId: user.id, ttlMs: 3600_000, userAgent: 'integration-test', ipAddress: '127.0.0.1' };
      const password = await authStore.createSession(session);
      const verified = { ...session, passkeyAuthenticated: true as const };
      const stale = await authStore.createSession(verified, new Date(Date.now() - 360_000));
      const fresh = await authStore.createSession(verified);
      const listener = await startServer(buildRealServerWithEvents([], undefined, authStore));
      server = listener;
      const authorityHeaders = { Host: new URL(authority).host, Origin: authority };
      const oldCookie = await request(listener, '/api/me', { ...authorityHeaders, Cookie: `cds_gh_session=${fresh.token}` });
      expect(oldCookie.status).toBe(401);
      const verifiedCookie = await request(listener, '/api/me', { ...authorityHeaders, Cookie: `__Host-cds_gh_session=${fresh.token}` });
      expect(verifiedCookie.status).toBe(200);
      const browserSession = { ...authorityHeaders, Cookie: `__Host-cds_gh_session=${fresh.token}` };
      expect((await request(listener, '/_cds/api/me', browserSession)).status).toBe(200);
      const sibling = await request(listener, '/_cds/api/me', {
        ...browserSession, Origin: 'https://preview.example.org', 'Sec-Fetch-Site': 'same-site',
      });
      expect(sibling.status).toBe(403);
      expect(JSON.parse(sibling.body).code).toBe('cds_browser_origin_required');
      for (const [method, route] of [
        ['POST', '/api/releases/branches/fixture-missing/runs'],
        ['PUT', '/api/auth/users/fixture-missing/projects'],
        ['GET', '/api/branches/fixture-missing/effective-env/reveal'],
      ] as const) {
        for (const { token } of [password, stale, fresh]) {
          const headers = {
            Host: new URL(authority).host,
            Origin: authority,
            Cookie: `__Host-cds_gh_session=${token}`,
          };
          const response = method === 'GET' ? await request(listener, route, headers) : await requestJson(listener, method, route, {}, headers);
          if (token === fresh.token) {
            expect(response.body).not.toContain('passkey_verification_required');
          } else {
            expect(response.status).toBe(403);
            expect(JSON.parse(response.body).code).toBe('passkey_verification_required');
          }
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['since', 'before'])('real createServer rejects invalid /api/server-events %s timestamps', async (parameter) => {
    const app = buildRealServerWithEvents([]);
    server = await startServer(app);

    const res = await request(server, `/api/server-events?${parameter}=not-a-date`);

    expect(res.status).toBe(400);
    expect(res.contentType).toContain('application/json');
    expect(JSON.parse(res.body).error).toBe(`invalid_${parameter}`);
  });

  it('real createServer advertises bundled cdscli version on API responses', async () => {
    const cliDir = path.join(tmpDir, '.claude', 'skills', 'cds', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'cdscli.py'), 'VERSION = "9.8.7"\n');
    const app = buildRealServerWithEvents([]);
    server = await startServer(app);

    const res = await request(server, '/api/server-events');

    expect(res.status).toBe(200);
    expect(res.headers['x-cds-cli-latest']).toBe('9.8.7');
  });

  it('real createServer exposes slow HTTP endpoint rankings from duration samples', async () => {
    const base = {
      _id: 'unused',
      ts: new Date('2026-05-27T08:00:00.000Z'),
      layer: 'master' as const,
      requestId: 'req',
      method: 'GET',
      protocol: 'http',
      host: 'cds.test',
      path: '/api/branches',
      status: 200,
      durationMs: 1,
      outcome: 'ok' as const,
      request: {},
      response: {},
    };
    const app = buildRealServerWithHttpLogs([
      { ...base, _id: '1', requestId: 'r1', path: '/api/branches?project=prd-agent', durationMs: 5 },
      { ...base, _id: '2', requestId: 'r2', path: '/api/branches/prd-agent-main/logs', durationMs: 1200 },
      { ...base, _id: '3', requestId: 'r3', path: '/api/branches/prd-agent-main/logs', durationMs: 800, status: 500, outcome: 'server-error' },
      { ...base, _id: '4', requestId: 'r4', path: '/api/projects/prd-agent', durationMs: 30 },
      { ...base, _id: '5', requestId: 'r5', path: '/api/executors/capacity', durationMs: 60 },
      { ...base, _id: '6', requestId: 'r6', path: '/api/branches/stream', durationMs: 40 },
    ]);
    server = await startServer(app);

    const res = await request(server, '/api/http-logs/slow?sample=1000&top=5&includeNoise=1');

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.sampleSize).toBe(6);
    expect(body.endpoints[0]).toMatchObject({
      method: 'GET',
      endpoint: '/api/branches/:branchId/logs',
      count: 2,
      errorCount: 1,
      maxMs: 1200,
    });
    expect(body.endpoints[0].slowest.requestId).toBe('r2');
    expect(body.endpoints.map((endpoint: { endpoint: string }) => endpoint.endpoint)).toContain('/api/executors/capacity');
    expect(body.endpoints.map((endpoint: { endpoint: string }) => endpoint.endpoint)).toContain('/api/branches/stream');
  });

  it('slow HTTP ranking defaults to duration samples so completed long tasks are not hidden by recent noise', async () => {
    const base = {
      _id: 'unused',
      ts: new Date('2026-05-27T08:00:00.000Z'),
      layer: 'master' as const,
      requestId: 'req',
      method: 'GET',
      protocol: 'http',
      host: 'cds.test',
      path: '/api/projects/prd-agent/instances',
      status: 200,
      durationMs: 2,
      outcome: 'ok' as const,
      request: {},
      response: {},
    };
    const logs: HttpLogRecord[] = [
      ...Array.from({ length: 20 }, (_, index) => ({
        ...base,
        _id: `noise-${index}`,
        requestId: `noise-${index}`,
        ts: new Date(`2026-05-27T08:01:${String(index).padStart(2, '0')}.000Z`),
      })),
      {
        ...base,
        _id: 'deploy-slow',
        requestId: 'deploy-slow',
        ts: new Date('2026-05-27T07:59:00.000Z'),
        method: 'POST',
        path: '/api/branches/prd-agent-main/deploy',
        requestKind: 'deploy',
        durationMs: 42_000,
      },
    ];
    const app = buildRealServerWithHttpLogs(logs);
    server = await startServer(app);

    const res = await request(server, '/api/http-logs/slow?sample=10&top=3&includeNoise=1');

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.sort).toBe('duration');
    expect(body.endpoints[0]).toMatchObject({
      requestKind: 'deploy',
      method: 'POST',
      endpoint: '/api/branches/:branchId/deploy',
      maxMs: 42_000,
    });
  });

  it('real createServer exposes active HTTP requests with age and kind filters', async () => {
    const active: ActiveHttpRequestRecord[] = [
      {
        id: 'active-deploy',
        startedAt: new Date('2026-05-27T08:00:00.000Z'),
        ageMs: 45_000,
        layer: 'master',
        requestKind: 'deploy',
        requestId: 'active-deploy',
        method: 'POST',
        host: '127.0.0.1:9900',
        path: '/api/branches/prd-agent-main/deploy',
        branchId: 'prd-agent-main',
        request: {},
      },
      {
        id: 'active-poll',
        startedAt: new Date('2026-05-27T08:00:20.000Z'),
        ageMs: 2_000,
        layer: 'master',
        requestKind: 'polling',
        requestId: 'active-poll',
        method: 'GET',
        host: 'cds.test',
        path: '/api/projects/prd-agent/instances',
        request: {},
      },
    ];
    const app = buildRealServerWithHttpLogs([], active);
    server = await startServer(app);

    const res = await request(server, '/api/http-logs/active?requestKind=deploy&minAgeMs=30000');

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.total).toBe(1);
    expect(body.active[0]).toMatchObject({
      requestKind: 'deploy',
      requestId: 'active-deploy',
      ageMs: 45_000,
    });
  });

  it('real createServer excludes the current observer request from active performance overview', async () => {
    const active: ActiveHttpRequestRecord[] = [
      {
        id: 'observer-active',
        startedAt: new Date('2026-06-16T08:00:00.000Z'),
        ageMs: 5_000,
        layer: 'master',
        requestKind: 'polling',
        requestId: 'observer-active',
        method: 'GET',
        host: '127.0.0.1:9900',
        path: '/api/perf/overview',
        request: {},
      },
      {
        id: 'real-active-deploy',
        startedAt: new Date('2026-06-16T08:00:10.000Z'),
        ageMs: 45_000,
        layer: 'master',
        requestKind: 'deploy',
        requestId: 'real-active-deploy',
        method: 'POST',
        host: '127.0.0.1:9900',
        path: '/api/branches/prd-agent-main/deploy/api',
        branchId: 'prd-agent-main',
        profileId: 'api',
        request: {},
      },
    ];
    const app = buildRealServerWithHttpLogs([], active);
    server = await startServer(app);

    const res = await request(server, '/api/perf/overview', {
      'x-cds-request-id': 'observer-active',
      'x-cds-poll': 'true',
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.activeSummary.total).toBe(1);
    expect(body.activeSummary.byKind.polling).toBe(0);
    expect(body.activeSummary.byKind.deploy).toBe(1);
    expect(body.activeRequests.map((request: ActiveHttpRequestRecord) => request.requestId)).toEqual(['real-active-deploy']);
  });

  it('real createServer expands local active source limit before final merge', async () => {
    const seenLimits: Array<number | undefined> = [];
    const app = buildRealServerWithHttpLogs([], [], (filter) => seenLimits.push(filter.limit));
    server = await startServer(app);

    const res = await request(server, '/api/perf/overview');

    expect(res.status).toBe(200);
    expect(seenLimits).toContain(5000);
  });

  it('real createServer merges active HTTP requests from the forwarder diagnostic endpoint', async () => {
    const forwarderActive: ActiveHttpRequestRecord[] = [
      {
        id: 'forwarder-active-deploy',
        startedAt: new Date('2026-06-16T08:00:00.000Z'),
        ageMs: 61_000,
        layer: 'forwarder',
        requestKind: 'deploy',
        requestId: 'forwarder-active-deploy',
        method: 'POST',
        host: 'preview.miduo.org',
        path: '/api/branches/prd-agent-main/deploy/api',
        branchId: 'prd-agent-main',
        profileId: 'api',
        upstream: '127.0.0.1:10001',
        request: {},
      },
    ];
    const forwarder = await startForwarderActiveServer(forwarderActive);
    const oldPort = process.env.CDS_FORWARDER_PORT;
    const oldUseForwarder = process.env.CDS_USE_FORWARDER;
    process.env.CDS_FORWARDER_PORT = String((forwarder.address() as { port: number }).port);
    process.env.CDS_USE_FORWARDER = '1';
    try {
      const app = buildRealServerWithHttpLogs([], [{
        ...forwarderActive[0],
        id: 'master-active-deploy',
        layer: 'master',
        ageMs: 60_000,
        upstream: null,
      }]);
      server = await startServer(app);

      const res = await request(server, '/api/http-logs/active?requestKind=deploy&minAgeMs=30000');

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.total).toBe(1);
      expect(body.active[0]).toMatchObject({
        layer: 'forwarder',
        requestKind: 'deploy',
        requestId: 'forwarder-active-deploy',
        profileId: 'api',
      });

      const overviewRes = await request(server, '/api/perf/overview');
      expect(overviewRes.status).toBe(200);
      const overview = JSON.parse(overviewRes.body);
      expect(overview.activeSummary.byKind.deploy).toBe(1);
      expect(overview.activeRequests[0]).toMatchObject({
        layer: 'forwarder',
        requestKind: 'deploy',
        requestId: 'forwarder-active-deploy',
      });
    } finally {
      if (oldPort == null) delete process.env.CDS_FORWARDER_PORT;
      else process.env.CDS_FORWARDER_PORT = oldPort;
      if (oldUseForwarder == null) delete process.env.CDS_USE_FORWARDER;
      else process.env.CDS_USE_FORWARDER = oldUseForwarder;
      await new Promise<void>((resolve) => forwarder.close(() => resolve()));
    }
  });

  it('cluster router returns JSON when mounted BEFORE installSpaFallback', async () => {
    const app = buildApp();

    // Build minimal deps for the cluster router
    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    let agent: null = null;
    app.use('/api/cluster', createClusterRouter({
      config: makeConfig(),
      stateService,
      registry,
      getExecutorAgent: () => agent,
      setExecutorAgent: () => { agent = null; },
      getStrategy: () => 'least-load',
      setStrategy: () => {},
    }));

    // CRITICAL: SPA fallback installed LAST
    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    const res = await request(server, '/api/cluster/status');
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/json');
    expect(res.body).toContain('effectiveRole');
    expect(res.body).not.toContain('DASHBOARD');
  });

  it('scheduler router (/api/executors/capacity) returns JSON, not HTML', async () => {
    const app = buildApp();

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    app.use('/api/executors', createSchedulerRouter({
      registry,
      config: makeConfig(),
    }));

    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    const res = await request(server, '/api/executors/capacity');
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/json');
    // Parse must succeed without throwing, and shape must match ClusterCapacity
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty('online');
    expect(body).toHaveProperty('total');
    expect(body).not.toContain?.('DASHBOARD');
  });

  it('regression: SPA fallback fails closed for non-API paths when React dist is missing', async () => {
    const app = buildApp();

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    let agent: null = null;
    app.use('/api/cluster', createClusterRouter({
      config: makeConfig(),
      stateService,
      registry,
      getExecutorAgent: () => agent,
      setExecutorAgent: () => { agent = null; },
      getStrategy: () => 'least-load',
      setStrategy: () => {},
    }));

    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    // Unknown non-API path must not fall through to stale static HTML.
    const res = await request(server, '/some/spa/route');
    expect(res.status).toBe(404);
    expect(res.contentType).toContain('text/html');
    expect(res.body).not.toContain('DASHBOARD');
  });

  // ── React migration: per-route progressive replacement ──
  //
  // installSpaFallback() owns two layers of routing:
  //
  //   1. /api/* — mounted upstream, never shadowed (the recovery endpoint
  //      POST /api/factory-reset lives here and must always reach its
  //      handler regardless of how many routes the React app claims).
  //   2. The React app (cds/web/dist/) — owns every non-API dashboard path,
  //      plus the /assets/* directory for hashed bundles.
  //
  // These tests pin the contract so a future refactor can't accidentally let
  // dashboard routes regress to static HTML, or worse, let the React SPA
  // fallback start swallowing /api/*.

  it('react mount: when cds/web/dist is missing, dashboard paths are not served from legacy static HTML', async () => {
    const app = buildApp();
    // Point reactDistOverride at a directory that doesn't exist; the helper
    // must warn-and-skip cleanly without crashing.
    installSpaFallback(app, webDir, path.join(tmpDir, 'no-react-dist'));
    server = await startServer(app);

    // Legacy /api/branches (mounted by buildApp) must still return JSON.
    const apiRes = await request(server, '/api/branches');
    expect(apiRes.contentType).toContain('application/json');
    expect(apiRes.body).toContain('"ok":true');

    // /hello would normally be claimed by React, but with no dist on disk it
    // must fail closed instead of serving stale legacy static HTML.
    const hello = await request(server, '/hello');
    expect(hello.status).toBe(404);
    expect(hello.contentType).toContain('text/html');
    expect(hello.body).not.toContain('DASHBOARD');
  });

  it('keeps warm page and probe reads off the shared file queue, without shadowing root assets', async () => {
    const app = buildApp();
    app.locals.browserEvidence = true;
    const dist = path.join(tmpDir, 'entry');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.html'), '<head>CHECK');
    fs.writeFileSync(path.join(dist, '.build-sha'), 'a'.repeat(40));
    installSpaFallback(app, webDir, dist);
    server = await startServer(app);
    const stat = vi.spyOn(fs, 'stat');
    const read = vi.spyOn(fs.promises, 'readFile');
    try {
      const paths = ['/project-list', '/branch-list', '/task-schedule', '/cds-settings', '/branches/f9e8b956d3dd?tab=ops'];
      for (const p of paths) {
        const result = await request(server, p);
        expect(result.status).toBe(200);
        expect(result.body).toContain('a'.repeat(40));
        expect(result.headers['cache-control']).toContain('no-store');
        expect(result.headers['x-frame-options']).toBe('DENY');
      }
      expect(stat).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally { stat.mockRestore(); read.mockRestore(); }
    fs.writeFileSync(path.join(dist, 'reports'), 'ROOT FILE');
    expect((await request(server, '/reports')).body).toBe('ROOT FILE');
    fs.unlinkSync(path.join(dist, 'index.html'));
    expect((await request(server, '/branch-list')).status).toBe(503);
  });

  it('uses the served stamp even after a doc-only release, never injects arbitrary stamp data', async () => {
    const app = buildApp();
    app.locals.browserEvidence = true;
    const dist = path.join(tmpDir, 'stamped');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.html'), '<html><head></head><body>CDS</body></html>');
    installSpaFallback(app, webDir, dist);
    server = await startServer(app);
    for (const stamp of ['a'.repeat(40), 'b'.repeat(40)]) {
      fs.writeFileSync(path.join(dist, '.build-sha'), stamp);
      expect((await request(server, '/project-list')).body).toContain(`__CDS_EVIDENCE_BUILD__="${stamp}"`);
    }
    fs.writeFileSync(path.join(dist, '.build-sha'), '</script><script>private');
    expect((await request(server, '/project-list')).body).not.toMatch(/private|__CDS_EVIDENCE_BUILD__/);
  });

  it('react mount: serves all dashboard routes from React and leaves recovery API intact', async () => {
    const app = buildApp();

    // Build a fake React dist with the same shape Vite emits.
    const reactDist = path.join(tmpDir, 'react-dist');
    fs.mkdirSync(reactDist, { recursive: true });
    fs.writeFileSync(
      path.join(reactDist, 'index.html'),
      '<html><body data-app="react">REACT_BUNDLE</body></html>',
    );
    fs.mkdirSync(path.join(reactDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(reactDist, 'assets', 'main-abc.js'), 'console.log("react");');

    // Mount a fake recovery endpoint upstream — it must remain reachable
    // regardless of what installSpaFallback does below.
    const recovery = express.Router();
    recovery.post('/factory-reset', (_req, res) => res.json({ ok: true, reset: true }));
    app.use('/api', recovery);

    installSpaFallback(app, webDir, reactDist, [
      '/hello',
      '/cds-settings',
      '/project-list',
      '/branches',
      '/branch-list',
      '/branch-panel',
      '/branch-topology',
      '/settings',
    ]);
    server = await startServer(app);

    // 1. /hello (a migrated route) returns the React SPA shell.
    const hello = await request(server, '/hello');
    expect(hello.status).toBe(200);
    expect(hello.contentType).toContain('text/html');
    expect(hello.body).toContain('REACT_BUNDLE');
    expect(hello.body).not.toContain('DASHBOARD');

    // 2. /hello/sub (a deep link under a migrated prefix) also lands on
    //    the React shell so client-side routing can resolve it.
    const helloDeep = await request(server, '/hello/sub-route');
    expect(helloDeep.body).toContain('REACT_BUNDLE');

    // 3. /assets/main-abc.js serves the React asset bundle.
    const asset = await request(server, '/assets/main-abc.js');
    expect(asset.status).toBe(200);
    expect(asset.body).toContain('console.log("react")');

    // 4. /api/factory-reset (the recovery endpoint) is NOT shadowed.
    const recoveryRes = await new Promise<HttpResponse>((resolve, reject) => {
      const addr = server!.address() as { port: number };
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: '/api/factory-reset',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
        },
        (res) => {
          let raw = '';
          res.on('data', (c: Buffer) => (raw += c.toString()));
          res.on('end', () => resolve({
            status: res.statusCode!,
            contentType: (res.headers['content-type'] || '').toString(),
            body: raw,
          }));
        },
      );
      req.on('error', reject);
      req.write('{}');
      req.end();
    });
    expect(recoveryRes.status).toBe(200);
    expect(recoveryRes.contentType).toContain('application/json');
    expect(recoveryRes.body).toContain('"reset":true');

    // 5. A newly migrated semantic path is also claimed by React.
    const settings = await request(server, '/cds-settings');
    expect(settings.contentType).toContain('text/html');
    expect(settings.body).toContain('REACT_BUNDLE');
    expect(settings.body).not.toContain('DASHBOARD');

    // 6. The project list has also moved to React.
    const projectList = await request(server, '/project-list');
    expect(projectList.contentType).toContain('text/html');
    expect(projectList.body).toContain('REACT_BUNDLE');
    expect(projectList.body).not.toContain('DASHBOARD');

    // 7. Project settings deep links are claimed by React.
    const branchList = await request(server, '/branches/demo-project');
    expect(branchList.contentType).toContain('text/html');
    expect(branchList.body).toContain('REACT_BUNDLE');
    expect(branchList.body).not.toContain('DASHBOARD');

    const legacyBranchList = await request(server, '/branch-list?project=demo-project');
    expect(legacyBranchList.contentType).toContain('text/html');
    expect(legacyBranchList.body).toContain('REACT_BUNDLE');
    expect(legacyBranchList.body).not.toContain('DASHBOARD');

    const branchPanel = await request(server, '/branch-panel?project=demo-project');
    expect(branchPanel.contentType).toContain('text/html');
    expect(branchPanel.body).toContain('REACT_BUNDLE');
    expect(branchPanel.body).not.toContain('DASHBOARD');

    const branchPanelDeep = await request(server, '/branch-panel/demo-branch?project=demo-project');
    expect(branchPanelDeep.body).toContain('REACT_BUNDLE');

    const branchTopology = await request(server, '/branch-topology?project=demo-project');
    expect(branchTopology.body).toContain('REACT_BUNDLE');
    expect(branchTopology.body).not.toContain('DASHBOARD');

    // 8. Project settings deep links are claimed by React.
    const projectSettings = await request(server, '/settings/demo-project');
    expect(projectSettings.contentType).toContain('text/html');
    expect(projectSettings.body).toContain('REACT_BUNDLE');
    expect(projectSettings.body).not.toContain('DASHBOARD');

    const projectSettingsDeep = await request(server, '/settings/demo-project/stats');
    expect(projectSettingsDeep.body).toContain('REACT_BUNDLE');

    // 9. The old settings.html entry redirects to the semantic path.
    const settingsRedirect = await request(server, '/settings.html?project=demo-project');
    expect(settingsRedirect.status).toBe(301);
    expect(settingsRedirect.body).toContain('/settings/demo-project');

    const settingsNoProject = await request(server, '/settings.html');
    expect(settingsNoProject.status).toBe(302);
    expect(settingsNoProject.body).toContain('/project-list');

    // 10. The old basic-auth login filename is retired; it must never serve
    // the legacy HTML file or fall through to the legacy SPA shell.
    const loginRedirect = await request(server, '/login.html?redirect=%2Fcds-settings');
    expect(loginRedirect.status).toBe(301);
    expect(loginRedirect.body).toContain('/login?redirect=%2Fcds-settings');
    expect(loginRedirect.body).not.toContain('DASHBOARD');

    // 11. Unknown non-API paths still resolve to React, which owns the
    // client-side 404/redirect decision.
    const unknown = await request(server, '/some/legacy/route');
    expect(unknown.body).toContain('REACT_BUNDLE');
    expect(unknown.body).not.toContain('DASHBOARD');
  });

  it('react mount: forbids framing every shell entry while preserving report raw embedding policy', async () => {
    const app = buildApp();
    const reactDist = path.join(tmpDir, 'react-dist');
    fs.mkdirSync(reactDist, { recursive: true });
    fs.writeFileSync(path.join(reactDist, 'index.html'), '<html><head></head><body>CONTROL_PLANE</body></html>');
    app.get('/api/reports/fixture/raw', (_req, res) => {
      res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
      res.type('html').send('<p>REPORT_CONTENT</p>');
    });
    installSpaFallback(app, webDir, reactDist);
    server = await startServer(app);
    for (const route of ['/', '/project-list', '/branch-list', '/release-center', '/reports', '/unknown-entry']) {
      const page = await request(server, route);
      expect(page.status).toBe(200);
      expect(page.headers['content-security-policy']).toBe("frame-ancestors 'none'");
      expect(page.headers['x-frame-options']).toBe('DENY');
    }
    const raw = await request(server, '/api/reports/fixture/raw');
    expect(raw.body).toContain('REPORT_CONTENT');
    expect(raw.headers['content-security-policy']).toBe('sandbox allow-scripts');
    expect(raw.headers['x-frame-options']).toBeUndefined();
  });

  it('react mount: serves a missing hashed asset from the previous web generation', async () => {
    const app = buildApp();
    const reactDist = path.join(tmpDir, 'react-dist');
    const previousDist = `${reactDist}.previous`;
    fs.mkdirSync(path.join(reactDist, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(previousDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(reactDist, 'index.html'), '<html><body>CURRENT</body></html>');
    fs.writeFileSync(
      path.join(previousDist, 'assets', 'ProjectListPage-old.js'),
      'export const generation = "previous";',
    );

    installSpaFallback(app, webDir, reactDist);
    server = await startServer(app);

    const asset = await request(server, '/assets/ProjectListPage-old.js');
    expect(asset.status).toBe(200);
    expect(asset.contentType).toContain('application/javascript');
    expect(asset.body).toContain('generation = "previous"');
    expect(asset.headers['cache-control']).toContain('immutable');
    const missing = await request(server, '/assets/ProjectListPage-not-retained.js');
    expect(missing.status).toBe(404);
    expect(missing.body).not.toContain('CURRENT');
  });

  it('react mount: serves the previous index during the directory switch gap', async () => {
    const app = buildApp();
    const reactDist = path.join(tmpDir, 'react-dist');
    const previousDist = `${reactDist}.previous`;
    fs.mkdirSync(reactDist, { recursive: true });
    fs.writeFileSync(path.join(reactDist, 'index.html'), '<html><body>PREVIOUS_INDEX</body></html>');

    installSpaFallback(app, webDir, reactDist);
    server = await startServer(app);
    fs.renameSync(reactDist, previousDist);

    const page = await request(server, '/project-list');
    expect(page.status).toBe(200);
    expect(page.contentType).toContain('text/html');
    expect(page.body).toContain('PREVIOUS_INDEX');
  });

  it('regression: SPA fallback installed TOO EARLY now returns JSON 404 (not HTML)', async () => {
    // This test memorializes a production failure mode + the 2026-05-04 hardening.
    //
    // Original bug:installing SPA fallback BEFORE the cluster router meant
    //   `app.get('*')` caught `/api/cluster/status` and served HTML index.html
    //   with status 200 — frontend's apiRequest got HTML body, JSON.parse
    //   silently failed, downstream code crashed on property access.
    //
    // Fix(2026-05-04):installSpaFallback now adds `if (req.path.startsWith('/api/'))
    //   return next()` to the wildcard handler AND registers a `app.use('/api', ...)`
    //   JSON-404 catch-all. So:
    //     - Wrong order(fallback first):API requests still don't reach the
    //       late-mounted router, BUT they get a proper JSON 404 instead of HTML —
    //       frontend can detect missing endpoints cleanly.
    //     - Correct order(fallback last,as installSpaFallback comment instructs):
    //       cluster router runs, returns its real JSON. (Tested by the earlier
    //       'cluster router returns JSON when mounted BEFORE installSpaFallback'
    //       case in this file.)
    const app = buildApp();

    // WRONG ORDER: fallback first
    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    let agent: null = null;
    app.use('/api/cluster', createClusterRouter({
      config: makeConfig(),
      stateService,
      registry,
      getExecutorAgent: () => agent,
      setExecutorAgent: () => { agent = null; },
      getStrategy: () => 'least-load',
      setStrategy: () => {},
    }));

    server = await startServer(app);

    const res = await request(server, '/api/cluster/status');
    // Post-fix: JSON 404, NOT HTML. Frontend apiRequest sees ApiError(404)
    // and can show a proper "endpoint missing" toast, not a property-access crash.
    expect(res.status).toBe(404);
    expect(res.contentType).toContain('application/json');
    expect(res.body).not.toContain('DASHBOARD');
    const parsed = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
    expect(parsed.error).toBe('not_found');
  });

  // ── Auth middleware bypass for cluster peer-to-peer endpoints ──
  //
  // Production bug: the auth middleware in createServer() only recognized
  // cookie / X-CDS-Token / X-AI-Access-Key / X-Cds-Internal. Cross-node
  // register and heartbeat calls carry X-Bootstrap-Token / X-Executor-Token
  // and were rejected with 401 before the route handler ever ran. These
  // tests simulate the full auth-enabled server and verify the bypass.

  /** Build a full app with the real auth middleware enabled. */
  function buildAuthedApp(): express.Express {
    const app = express();
    app.set('etag', false);
    app.use(express.json());

    // Mimic the production auth middleware (see server.ts). Only the parts
    // relevant to the cluster bypass are needed — a valid cookie value of
    // "valid-token" passes, everything else gets 401 UNLESS the path is on
    // the cluster peer-to-peer bypass list.
    app.use((req, res, next) => {
      // Cluster peer-to-peer bypasses — MUST come before the generic
      // cookie check, matching the production fix.
      const reqMethod = req.method;
      const reqPath = req.path;
      if (reqMethod === 'POST' && reqPath === '/api/executors/register') return next();
      if (reqMethod === 'POST' && /^\/api\/executors\/[^/]+\/heartbeat$/.test(reqPath)) return next();
      if (reqMethod === 'DELETE' && /^\/api\/executors\/[^/]+$/.test(reqPath)) return next();
      if (reqMethod === 'POST' && /^\/api\/executors\/[^/]+\/drain$/.test(reqPath)) return next();

      // Cookie-based auth (simplified)
      const cookie = (req.headers.cookie || '').match(/cds_token=([^;]+)/);
      if (cookie && cookie[1] === 'valid-token') return next();
      res.status(401).json({ error: '未登录' });
    });

    return app;
  }

  async function postJson(
    srv: http.Server,
    urlPath: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      const addr = srv.address() as { port: number };
      const data = JSON.stringify(body);
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: urlPath,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
            ...headers,
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
          res.on('end', () => resolve({
            status: res.statusCode!,
            contentType: (res.headers['content-type'] || '').toString(),
            body: raw,
          }));
        },
      );
      req.on('error', reject);
      req.write(data);
      req.end();
    });
  }

  it('regression: auth bypass allows POST /api/executors/register without cookie', async () => {
    const app = buildAuthedApp();

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    const future = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    app.use('/api/executors', createSchedulerRouter({
      registry,
      config: makeConfig({ bootstrapToken: { value: 'boot-abc', expiresAt: future } }),
    }));

    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    // No cookie, only X-Bootstrap-Token — mirrors what a remote executor
    // sends during the bootstrap flow.
    const res = await postJson(
      server,
      '/api/executors/register',
      {
        id: 'remote-x',
        host: 'remote.local',
        port: 9901,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      },
      { 'X-Bootstrap-Token': 'boot-abc' },
    );

    // Pre-fix: 401 "未登录". Post-fix: 200 with node body.
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/json');
    expect(res.body).toContain('remote-x');
    expect(res.body).not.toContain('未登录');
  });

  it('regression: auth bypass allows POST /api/executors/:id/heartbeat without cookie', async () => {
    const app = buildAuthedApp();

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    // Pre-register so heartbeat has a target
    registry.register({
      id: 'hb-target',
      host: 'hb.local',
      port: 9901,
      capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
    });

    app.use('/api/executors', createSchedulerRouter({
      registry,
      config: makeConfig({ executorToken: 'perm-token' }),
    }));

    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    const res = await postJson(
      server,
      '/api/executors/hb-target/heartbeat',
      { load: { memoryUsedMB: 100, cpuPercent: 5 }, branches: {} },
      { 'X-Executor-Token': 'perm-token' },
    );

    expect(res.status).toBe(200);
    expect(res.body).toContain('ok');
  });

  it('auth bypass does NOT cover GET /api/executors or /api/cluster/status (dashboard UI paths)', async () => {
    const app = buildAuthedApp();

    const stateFile = path.join(tmpDir, 'state.json');
    const stateService = new StateService(stateFile);
    stateService.load();
    const registry = new ExecutorRegistry(stateService);

    let agent: null = null;
    app.use('/api/cluster', createClusterRouter({
      config: makeConfig(),
      stateService,
      registry,
      getExecutorAgent: () => agent,
      setExecutorAgent: () => { agent = null; },
      getStrategy: () => 'least-load',
      setStrategy: () => {},
    }));
    app.use('/api/executors', createSchedulerRouter({ registry, config: makeConfig() }));

    installSpaFallback(app, webDir, path.join(tmpDir, "no-react-dist"));

    server = await startServer(app);

    // Dashboard UI paths must STILL require cookie auth — we don't want to
    // accidentally expose capacity numbers to anonymous callers.
    const status = await request(server, '/api/cluster/status');
    expect(status.status).toBe(401);

    const list = await request(server, '/api/executors/capacity');
    expect(list.status).toBe(401);
  });
});
