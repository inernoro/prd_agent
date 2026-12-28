import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerDeps } from '../../src/server.js';
import { createHealingRouter } from '../../src/routes/healing.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { HealingService } from '../../src/services/healing.js';
import { LocalHealingStore } from '../../src/services/healing-store.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

describe('自愈中心访问边界', () => {
  let root: string, service: HealingService;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cds-healing-router-'));
    service = new HealingService(new LocalHealingStore(path.join(root, 'healing.json')), { paused: true });
  });
  afterEach(async () => {
    for (const close of cleanup.splice(0)) await close();
    await service.close();
    await flushAllJsonStateStores();
    vi.unstubAllEnvs();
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

  function server(preview = false) {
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
    const shell = new MockShellExecutor();
    const app = createServer({
      stateService: state, shell, healing: service, registerResourceShutdown: close => cleanup.push(close),
      worktreeService: new WorktreeService(shell, root), containerService: {} as ServerDeps['containerService'],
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
    const request = await server(true);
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
    expect(JSON.stringify(live)).not.toMatch(/private-project|leaseHash|history|evidence|recentBatches/);
    expect(JSON.stringify(data)).not.toContain('private-project');
    expect((await request('/api/healing/issues/' + realId)).status).toBe(404);
    expect((await request('/api/healing/observations', {}, { code: 'render', area: 'other' })).status).toBe(403);
    expect((await service.list({})).totals.events).toBe(1);
  });
});
