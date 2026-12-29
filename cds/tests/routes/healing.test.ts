import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerDeps } from '../../src/server.js';
import { createHealingRouter } from '../../src/routes/healing.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { OperationExecutionError, OperationSlotsBusyError } from '../../src/services/isolated-shell-executor.js';
import { HealingService } from '../../src/services/healing.js';
import { LocalHealingStore } from '../../src/services/healing-store.js';
import { buildSelfCheck, type SelfCheckDeps } from '../../src/services/self-check.js';
import { discoverMonitors } from '../../src/services/monitor-discovery.js';
import { selfCheckUrl, SELF_PROJECT_ID } from '../../src/services/self-monitoring-bootstrap.js';
import { reconcileDiscoveredMonitors } from '../../src/services/monitor-reconcile.js';
import { UptimeMonitorService, uptimeConfigFromEnv } from '../../src/services/uptime-monitor.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

describe('自愈中心访问边界', () => {
  let root: string, service: HealingService;
  let store: LocalHealingStore;
  let health: HealingService['health'] | undefined;
  let clock: number | undefined;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cds-healing-router-'));
    health = undefined;
    clock = undefined;
    store = new LocalHealingStore(path.join(root, 'healing.json'));
    service = new HealingService(store, { paused: true, now: () => clock ?? Date.now() });
  });
  afterEach(async () => {
    for (const close of cleanup.splice(0)) await close();
    await service.close();
    await flushAllJsonStateStores();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function start(app: express.Express) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.unshift(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error();
    const url = 'http://127.0.0.1:' + addr.port;
    return (path: string, headers: Record<string, string> = {}, body?: unknown) =>
      fetch(url + path, {
        method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
      });
  }

  function server(preview = false, withPast = false,
    log: Pick<ServerDeps, 'serverEventLogStore' | 'healingLogStatus'> = {},
    setup?: (state: StateService, shell: MockShellExecutor) => Partial<ServerDeps['containerService']>) {
    vi.stubEnv('CDS_AUTH_MODE', preview ? 'disabled' : 'basic');
    vi.stubEnv('CDS_PREVIEW_INSTANCE', preview ? '1' : '0');
    vi.stubEnv('CDS_SSO_ENABLED', '0');
    vi.stubEnv('CDS_HEALING', '1');
    vi.stubEnv('CDS_USERNAME', 'healing-owner');
    vi.stubEnv('CDS_PASSWORD', 'fixture-password');
    vi.stubEnv('CDS_AI_ACCESS_KEY', 'fixture-key');
    vi.stubEnv('CDS_REPO_ROOT', root);
    vi.stubEnv('CDS_STORAGE_MODE', 'json');
    vi.stubEnv('CDS_PUBLIC_BASE_URL', 'http://localhost:9900');
    const state = new StateService(path.join(root, 'state.json'), root);
    state.load();
    if (withPast) {
      const run = { id: 'dr_' + 'a'.repeat(24), status: 'failed', branchId: 'private-branch', projectId: 'one',
        failure: { code: 'cds.start.memory_timeout', summary: 'sensitive-failure' },
        finishedAt: new Date(Date.now() - 7 * 3600_000).toISOString() };
      Object.assign(state.getState(), { deploymentRuns: { [run.id]: run } });
    }
    const shell = new MockShellExecutor();
    const app = createServer({
      ...log,
      stateService: state, shell, healing: service, registerResourceShutdown: close => cleanup.push(close),
      registerHealingHealth: read => { health = read; },
      worktreeService: new WorktreeService(shell, root), containerService: (setup?.(state, shell) ?? {}) as ServerDeps['containerService'],
      proxyService: { getProxyLog: () => [], setOnProxyLog: () => {}, handleSwitchFromExpress() {} } as unknown as ServerDeps['proxyService'],
      bridgeService: {} as ServerDeps['bridgeService'],
      config: {
        repoRoot: root, worktreeBase: path.join(root, 'worktrees'), masterPort: 9900, workerPort: 5500,
        dockerNetwork: 'fixture', portStart: 10001, sharedEnv: {}, jwt: { secret: 'fixture', issuer: 'test' },
        mode: 'standalone', executorPort: 9901, rootDomains: ['example.test'],
      },
    });
    return start(app);
  }

  it.each(['busy', 'capacity', 'text', 'deadline', 'down'])('MongoDB 命令只将类型明确的繁忙拒绝归为平台问题 (%s)', async kind => {
    const refused = kind === 'busy' || kind === 'capacity';
    const execute = vi.fn(() => {
      if (kind === 'text') return { stdout: '', stderr: '任务执行繁忙，请稍后重试。', exitCode: 1 };
      throw kind === 'busy' ? new OperationSlotsBusyError() :
        new OperationExecutionError(kind === 'capacity' ? 'capacity' : 'deadline');
    });
    const request = await server(false, false, {}, (state, shell) => {
      const createdAt = new Date().toISOString();
      state.addProject({ id: 'own', slug: 'own', name: 'Own', kind: 'git', createdAt, updatedAt: createdAt });
      state.addBranch({ id: 'db', projectId: 'own', branch: 'db', status: 'running', worktreePath: root, createdAt, services: {} });
      state.addInfraService({ id: 'private', projectId: 'own', name: 'MongoDB 7', dockerImage: 'mongo:7',
        containerPort: 27017, hostPort: 27017, containerName: 'private-db', status: kind === 'down' ? 'error' : 'running',
        dbName: 'orders', env: {}, volumes: [] });
      shell.addResponsePattern(/mongosh/, execute);
      return {};
    });
    const response = await request('/api/branches/db/resources/infra%3Aprivate/data/mongo/command',
      { 'X-AI-Access-Key': 'fixture-key' }, { database: 'orders', command: 'db.getCollection("users").find({}).limit(5);' });
    expect(execute).toHaveBeenCalledTimes(kind === 'down' ? 0 : 1);
    expect(response.status).toBe(refused ? 503 : 500);
    const body = await response.json();
    if (refused) expect(body).toMatchObject({ code: 'cds.operation.busy', error: '任务执行繁忙，请稍后重试。' });
    else expect(body.code).toBeUndefined();
    await service.flush();
    const page = await service.list({});
    expect(page.issues).toMatchObject([{ code: refused ? 'cds.operation.busy' : 'http_500', projectId: 'own',
      branchId: 'db', count: 1 }]);
    expect(JSON.stringify(await service.detail(page.issues[0].id))).not.toMatch(/orders|private|users|mongosh/);
  });

  it.each([5, 0])('停止返回 503 时按本次操作区分已确认的 %i 个服务和未确认的服务', async confirmed => {
    const stop = vi.fn(async ({ profileId }: { profileId: string }) => {
      if (profileId === 'unconfirmed') throw new Error('private-daemon-message');
    });
    const request = await server(false, false, {}, state => {
      const createdAt = new Date().toISOString();
      const services = Object.fromEntries(['unconfirmed', ...Array.from({ length: confirmed }, (_, i) => 'web-' + i)]
        .map(profileId => [profileId, { profileId, containerName: 'private-' + profileId, status: 'running', hostPort: 10200 }]));
      state.addProject({ id: 'own', slug: 'own', name: 'Own', kind: 'git', createdAt, updatedAt: createdAt });
      state.addBranch({ id: 'partial', projectId: 'own', branch: 'partial', status: 'running', worktreePath: root, createdAt, services });
      return { stopRuntimeGroup: stop, getLogs: async () => '' };
    });
    const response = await request('/api/branches/partial/stop', { 'X-AI-Access-Key': 'fixture-key' }, {});
    expect(response.status).toBe(503);
    expect(stop).toHaveBeenCalledTimes(confirmed + 1);
    const code = confirmed ? 'branch_stop_partial' : 'branch_stop_unconfirmed';
    const result = await response.json();
    expect(result).toMatchObject({ code, confirmed, unconfirmed: 1, failedServices: ['unconfirmed'] });
    expect(result.error).not.toContain('重试');
    await service.flush();
    const page = await service.list({});
    expect(page.issues).toMatchObject([{ code, projectId: 'own', branchId: 'partial', count: 1 }]);
    const detail = await service.detail(page.issues[0].id);
    expect(detail?.evidence).toMatchObject([{ status: 503, stop: { confirmed, unconfirmed: 1 } }]);
    expect(JSON.stringify(detail)).not.toContain('private-');
    expect(stop).toHaveBeenCalledTimes(confirmed + 1);
  });

  it('无需访问看板，存储读写失效和丢弃观测可由常设自检发现，持续健康后通知恢复', async () => {
    await server();
    expect(health).toBeTypeOf('function');
    const entry = await readFile(new URL('../../src/index.ts', import.meta.url), 'utf8');
    expect(entry).toContain('healingHealth = { read, config: uptimeConfig }');
    expect(entry).toMatch(/await localServerEventLogStore\.init\(\);\s*localServerEventLogReady = true;/);
    const wiring = entry.slice(entry.indexOf('const serverDeps: ServerDeps ='), entry.indexOf('const app = createServer(serverDeps)'));
    expect(wiring).toMatch(/healingLogStatus:\s*\(\) => !localServerEventLogStore \? 'disabled' : localServerEventLogReady \? 'available' : 'failed'/);
    expect(entry).toMatch(/const selfCheckDeps: SelfCheckDeps = \{\s*healingHealth,/);
    clock = Date.now();
    const now = () => clock!;
    const config = { ...uptimeConfigFromEnv(root), storePath: '', intervalMs: 60_000, failureThreshold: 3, recoveryThreshold: 1 };
    const id = 'healing.collector';
    const deps: SelfCheckDeps = {
      now, deploymentRuns: () => [], unresolvedWebhookDispatches: () => 0, webhookDeliveries: () => [],
      buildGate: () => ({ active: 0, queued: 0, max: 1, waiters: [] }), cycleHealth: () => null,
      processStartedAt: () => now() - 60_000, diskUsage: () => null, dockerPing: async () => ({ ok: true, ms: 2 }),
      httpStats: async () => null, selfStatus: () => null, liveAlarmChannels: () => 1, storeBackend: () => 'json',
    };
    expect((await buildSelfCheck(deps)).checks[id]).toBeUndefined();
    deps.healingHealth = { read: health!, config };
    const doc = await buildSelfCheck(deps);
    expect(doc.checks[id]).toMatchObject({ status: 'pass', observedValue: 0 });
    const endpointUrl = selfCheckUrl(7000);
    const discovered = discoverMonitors(doc, endpointUrl).monitors.filter(m => m.componentId === id);
    expect(discovered).toMatchObject([{ op: 'eq', value: '0', failuresToAlarm: 3, severity: 'P1', intervalSeconds: 60 }]);
    const { upsert } = reconcileDiscoveredMonitors({ endpointUrl, projectId: SELF_PROJECT_ID,
      discovered, existing: [], hash: () => 'healing', now: () => new Date(now()).toISOString() });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(await buildSelfCheck(deps))));
    const alerts = vi.fn();
    const monitor = new UptimeMonitorService({ config, now, onAlert: alerts,
      state: { getAllBranches: () => [], getUptimeMonitors: () => upsert } });
    const poll = async (rounds: number) => {
      for (let n = 0; n < rounds; n++) {
        clock = now() + config.intervalMs;
        await monitor.runCycle();
      }
    };
    await poll(1);
    const failed = vi.spyOn(store, 'read').mockRejectedValue(new Error('private-path'));
    const list = vi.spyOn(store, 'list').mockRejectedValue(new Error('private-path'));
    const event = { source: 'http', projectId: null, operation: 'GET /tasks', code: 'http_500', priority: 2 } as const;
    service.capture({ ...event, evidence: { at: now() } });
    await expect(service.flush()).rejects.toThrow('private-path');
    await poll(2);
    expect(alerts).not.toHaveBeenCalled();
    await poll(5);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0][0]).toBe('uptime.target.down');
    const outage = alerts.mock.calls[0][1];
    expect(outage.targetId).toBe('monitor@' + upsert[0].id);
    expect(JSON.stringify(outage)).not.toContain('private-path');
    await monitor.markAlarmDelivered(outage.targetId, 'local-test', outage.detectedAt);
    expect((await buildSelfCheck(deps)).checks[id].status).toBe('fail');
    expect(list).not.toHaveBeenCalled();
    failed.mockRestore();
    await service.flush();
    await poll(10);
    expect(alerts).toHaveBeenCalledTimes(1);
    await poll(1);
    expect(alerts.mock.calls[1][0]).toBe('uptime.target.recovered');
    // Clear the shared cooldown, then lose just one observation between probes.
    await poll(20);
    service.capture({ ...event, evidence: { at: now(), runId: 'x'.repeat(140_000) } });
    await service.flush();
    expect(health!()).toMatchObject({ dropped: 1, pending: 0, degraded: false });
    await poll(3);
    expect(alerts.mock.calls.map(([type]) => type)).toEqual(['uptime.target.down', 'uptime.target.recovered', 'uptime.target.down']);
    await poll(4);
    expect((await buildSelfCheck(deps)).checks[id]).toMatchObject({ status: 'pass', observedValue: 0 });
  });

  it.each(['failed', 'disabled', 'available'] as const)('日志库启动状态 %s 经主服务同时传到看板与无访问自检', async status => {
    const findRecent = vi.fn(async () => []);
    await server(false, true, {
      serverEventLogStore: { record() {}, findRecent },
      healingLogStatus: () => status,
    });
    await vi.waitFor(() => expect(health?.().degraded).toBe(status === 'failed'));
    const live = await service.live();
    expect(live.coverage?.incidents).toBe(status);
    expect(live.issues).toHaveLength(1);
    expect(live.collector.degraded).toBe(status === 'failed');
    expect(findRecent).toHaveBeenCalledTimes(status === 'available' ? 1 : 0);
  });

  it('实际 CDS 服务只允许所有者查看，自愈接口自身失败不会反复入队', async () => {
    const request = await server();
    const login = await request('/api/login', {}, { username: 'healing-owner', password: 'fixture-password' });
    expect(login.status).toBe(200);
    const auth = { cookie: login.headers.get('set-cookie')!.split(';')[0] };
    expect(await (await request('/api/auth/status', auth)).json()).toMatchObject({ healingAccess: true, healingObservations: true });
    expect((await request('/api/healing/issues')).status).toBe(401);
    expect((await request('/api/healing/issues', { 'X-AI-Access-Key': 'fixture-key' })).status).toBe(403);
    expect((await request('/api/healing/live')).status).toBe(401);
    expect((await request('/api/healing/live', { 'X-AI-Access-Key': 'fixture-key' })).status).toBe(403);
    const observation = { area: 'branch-detail', code: 'render' };
    expect((await request('/api/healing/observations', auth, { ...observation, message: 'private' })).status).toBe(400);
    expect((await request('/api/healing/observations', auth, observation)).status).toBe(202);
    await service.flush();
    const list = await request('/api/healing/issues?source=browser', auth);
    expect(list.headers.get('cache-control')).toContain('no-store');
    const page = await list.json();
    expect(page).toMatchObject({ matching: 1, collector: { paused: true } });
    const live = await request('/api/healing/live', auth);
    expect(live.headers.get('cache-control')).toContain('no-store');
    const snapshot = await live.json();
    expect(snapshot).toMatchObject({ collector: { paused: true }, truncated: false,
      issues: [{ id: page.issues[0].id, state: 'queued', activity: [[expect.any(Number), 1]] }] });
    expect(JSON.stringify(snapshot)).not.toMatch(/leaseHash|history|recentBatches|evidence|revision|purgeAt/);
    vi.spyOn(service, 'live').mockRejectedValueOnce(new Error('private database path'));
    const failed = await request('/api/healing/live', auth);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('private');
    expect((await request('/api/healing/issues?requestId=private', auth)).status).toBe(400);
    const detail = await request('/api/healing/issues/' + page.issues[0].id, auth);
    expect(await detail.json()).toMatchObject({ source: 'browser', state: 'queued', operation: 'branch-detail' });
    vi.spyOn(service, 'list').mockRejectedValueOnce(new Error('private database path'));
    const down = await request('/api/healing/issues', auth);
    expect(down.status).toBe(503);
    expect(await down.text()).not.toContain('private');
    await service.flush();
    expect((await service.list({})).totals.events).toBe(1);
  });

  it('真实控制面从启动前账本加载卡片，只有所有者能查看脱敏历史详情，实时问题池保持不变', async () => {
    const request = await server(false, true);
    const login = await request('/api/login', {}, { username: 'healing-owner', password: 'fixture-password' });
    const auth = { cookie: login.headers.get('set-cookie')!.split(';')[0] };
    const live = await (await request('/api/healing/live', auth)).json();
    expect(live.issues).toHaveLength(1);
    const [card] = live.issues;
    expect(card).toMatchObject({ code: 'cds.start.memory_timeout', pastCount: 1, activity: [], dayActivity: [[expect.any(Number), 1]] });
    const path = '/api/healing/issues/' + card.id;
    expect((await request(path, auth)).status).toBe(404);
    expect((await request(path + '?view=live', { 'X-AI-Access-Key': 'fixture-key' })).status).toBe(403);
    const detail = await (await request(path + '?view=live', auth)).json();
    expect(detail).toMatchObject({ history: [], pastCount: 1, evidence: [{ runId: 'dr_' + 'a'.repeat(24) }] });
    expect(JSON.stringify([live, detail])).not.toMatch(/sensitive-failure|references/);
    expect((await (await request('/api/healing/issues', auth)).json()).matching).toBe(0);
  });

  it('已验证普通成员只能上报固定标签及获准项目，不开放列表或详情', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { cdsUser: { id: 'member-1', isSystemOwner: false }, cdsSession: {} });
      next();
    });
    app.use('/api', createHealingRouter(service, true, (_req, candidate) => candidate === 'allowed' ? 'p1' : undefined));
    app.use('/disabled', createHealingRouter(service, false));
    const request = await start(app);
    const data = { area: 'projects', code: 'script' };
    expect((await request('/api/healing/observations', {}, data)).status).toBe(202);
    expect((await request('/api/healing/observations', {}, { ...data, projectId: 'other' })).status).toBe(403);
    expect((await request('/api/healing/observations', {}, { ...data, projectId: 'allowed' })).status).toBe(202);
    await service.flush();
    expect((await service.list({ projectId: 'p1' })).matching).toBe(1);
    expect((await service.list({})).matching).toBe(2);
    expect((await request('/disabled/healing/observations', {}, data)).status).toBe(403);
    expect((await request('/api/healing/issues')).status).toBe(403);
    expect((await request('/api/healing/live')).status).toBe(403);
    expect((await request('/api/healing/issues/' + 'a'.repeat(64))).status).toBe(403);
  });

  it('公开分支预览只读独立样例，不能写入样例或访问真实记录', async () => {
    const realId = service.capture({ projectId: 'private-project', operation: 'GET /private', source: 'http',
      code: 'http_500', priority: 2, evidence: { at: Date.now() } });
    await service.flush();
    const request = await server(true, true);
    expect(health).toBeUndefined();
    expect(await (await request('/api/auth/status')).json()).toMatchObject({ healingAccess: true, healingObservations: false });
    const response = await request('/api/healing/issues?requestId=c05dcafe');
    const data = await response.json();
    expect(data).toMatchObject({ preview: true, matching: 1, issues: [{ count: 100, state: 'diagnosed' }] });
    expect(data.totals.byState).toMatchObject({ watching: 1, diagnosed: 23, queued: 14, diagnosing: 9 });
    const responseLive = await request('/api/healing/live', { 'Accept-Encoding': 'gzip' });
    expect(responseLive.headers.get('vary')).toContain('Accept-Encoding');
    expect(responseLive.headers.get('content-encoding')).toBe('gzip');
    const live = await responseLive.json();
    expect(live.preview).toBe(true);
    expect(live.issues).toHaveLength(47);
    const plain = await request('/api/healing/live', { 'Accept-Encoding': 'gzip;q=0, identity' });
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect((await plain.json()).issues.find((row: { lastRequestId?: string }) => row.lastRequestId === 'c05dcafe'))
      .toMatchObject({ count: 100, state: 'diagnosed' });
    expect(JSON.stringify(live)).not.toMatch(/private-project|private-branch|sensitive-failure|coverage|leaseHash|history|evidence|recentBatches/);
    expect(JSON.stringify(data)).not.toContain('private-project');
    expect((await request('/api/healing/issues/' + realId)).status).toBe(404);
    expect((await request('/api/healing/observations', {}, { code: 'render', area: 'other' })).status).toBe(403);
    expect((await service.list({})).totals.events).toBe(1);
  });
});
