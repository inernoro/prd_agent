import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryAuthStore } from '../../src/infra/auth-store/memory-store.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { createImprovementAccess } from '../../src/routes/improvements.js';
import { createServer } from '../../src/server.js';
import { installClusterIdentity } from '../../src/services/cluster-identity-context.js';
import { isHostedSitePreviewRequest, redactHostedSitePreviewLog } from '../../src/services/hosted-site-preview-log-policy.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { getAgentCapabilitiesForMission } from '../../src/shared/agent-mission-registry.js';
import type { CdsConfig } from '../../src/types.js';
import { listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';

const route = '/api/improvements';
const report = {
  schema: 1, scenario: 'preview', change: 'check',
  after: { source: 'release', from: 1, to: 2, cards: null, release: null, evidence: 'd'.repeat(64), script: 'a'.repeat(64),
    profile: 'b'.repeat(64), completed: 0, failed: 1, timedOut: 0, missingStart: 0, pending: 0,
    hidden: 0, abandoned: 0, stopped: false, httpErrors: null, measures: [{ metric: 'preview', n: 0, over5s: 0 }] },
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllEnvs();
});

async function setup(mode = 'basic') {
  vi.stubEnv('CDS_AUTH_MODE', mode);
  vi.stubEnv('CDS_STORAGE_MODE', 'json');
  vi.stubEnv('CDS_SSO_ENABLED', 'false');
  vi.stubEnv('CDS_USERNAME', 'fixture-owner');
  vi.stubEnv('CDS_PASSWORD', 'fixture-password');
  vi.stubEnv('CDS_GITHUB_CLIENT_ID', 'fixture');
  vi.stubEnv('CDS_GITHUB_CLIENT_SECRET', 'fixture');
  const root = mkdtempSync(join(tmpdir(), 'reports-api-'));
  const stateFile = join(root, 'state.json');
  const stateService = new StateService(stateFile, root);
  stateService.load();
  const shell = new MockShellExecutor();
  const authStore = new MemoryAuthStore();
  const logs: unknown[] = [];
  const app = createServer({
    stateService, stateFile, authStore, shell, worktreeService: new WorktreeService(shell, root),
    containerService: {} as never, bridgeService: {} as never,
    proxyService: { getProxyLog: () => [], setOnProxyLog: () => {} } as never,
    config: { repoRoot: root, worktreeBase: join(root, 'trees'), masterPort: 9900, workerPort: 5500,
      dockerNetwork: 'test', portStart: 10001, sharedEnv: {}, jwt: { secret: 'fixture', issuer: 'test' },
      mode: 'standalone', executorPort: 9901, rootDomains: [] } as CdsConfig,
    httpLogStore: { record: x => logs.push(x), beginActive: x => { logs.push(x); return 'test'; } },
    serverEventLogStore: { record: x => logs.push(x) },
  });
  const server = listenLoopbackFixture(app);
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    app.emit('close');
    await flushAllJsonStateStores();
    rmSync(root, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  async function account(owner: boolean) {
    const user = await authStore.createLocalUser({ username: owner ? 'publisher' : 'member', isSystemOwner: owner });
    const session = await authStore.createSession({ userId: user.id, ttlMs: 86_400_000, ipAddress: null, userAgent: null });
    return { id: user.id, cookie: 'cds_gh_session=' + session.token };
  }
  const call = (path: string, cookie: string, method = 'GET', headers = {}, body?: string) =>
    fetch(base + path, { method, headers: { cookie, ...headers }, body });
  const post = (cookie: string, body = JSON.stringify(report), headers = {}) =>
    call(route, cookie, 'POST', { 'content-type': 'application/json', origin: base, ...headers }, body);
  const status = async (cookie: string, headers = {}) => (await call('/api/auth/status', cookie, 'GET', headers)).json() as Promise<{ improvementAccess?: string }>;
  return { call, post, status, authStore, account, root, logs, base };
}

describe('持续优化报告的实际主控路由', () => {
  it.each(['basic', 'github'])('%s 活跃成员只读、所有者同源发布，兼容主控前缀，撤权即时生效', async mode => {
    const { account, call, post, status, root, authStore } = await setup(mode);
    const member = await account(false), owner = await account(true);
    expect((await status(member.cookie)).improvementAccess).toBe('read');
    expect((await status(owner.cookie)).improvementAccess).toBe('publish');
    const empty = await call('/_cds' + route, member.cookie);
    expect(empty.status).toBe(200);
    expect(empty.headers.get('cache-control')).toBe('private, no-store');
    expect(await empty.json()).toEqual({ revision: 0, latest: [], records: [], nextBefore: null });
    expect((await post(member.cookie)).status).toBe(403);
    expect(existsSync(join(root, 'improvements'))).toBe(false);
    const result = await post(owner.cookie);
    expect(result.status).toBe(201);
    const saved = await result.json() as { record: unknown; reused: boolean };
    expect(saved.reused).toBe(false);
    expect(JSON.stringify(saved)).not.toContain(owner.id);
    expect((await post(owner.cookie)).status).toBe(200);
    expect(await (await call(route, member.cookie)).json()).toEqual({ revision: 1, latest: [saved.record], records: [saved.record], nextBefore: null });
    expect((await call(route + '?before=1', member.cookie)).status).toBe(200);
    await authStore.setUserStatus(member.id, 'disabled');
    expect((await call(route, member.cookie)).status).toBe(401);
  });

  it('环境所有者需真实浏览器会话，拒绝混合机器或预览身份，状态与数据使用相同判据', async () => {
    const { call, post, status, base, account } = await setup();
    const login = await call('/api/login', '', 'POST', { 'content-type': 'application/json' },
      JSON.stringify({ username: 'fixture-owner', password: 'fixture-password' }));
    const owner = login.headers.get('set-cookie')!.split(';')[0];
    expect((await status(owner)).improvementAccess).toBe('publish');
    expect((await call('/_cds' + route, owner, 'POST', { 'content-type': 'application/json', origin: base }, JSON.stringify(report))).status).toBe(201);
    for (const name of ['x-ai-access-key', 'ai-access-key', 'authorization', 'x-cds-ai-token', 'x-cds-token',
      'x-cds-project-key', 'x-cds-source-host', 'x-cds-cluster-token', 'x-ai-impersonate']) {
      const headers = { [name]: 'fixture' };
      expect(await status(owner, headers)).not.toHaveProperty('improvementAccess');
      expect((await call(route, owner, 'GET', headers)).status).toBe(403);
      expect((await post(owner, undefined, headers)).status).toBe(403);
    }
    expect((await call(route, owner, 'GET', { 'x-cds-internal': '1' })).status).toBe(403);
    const member = await account(false);
    expect((await call(route, owner + '; ' + member.cookie)).status).toBe(403);
    vi.stubEnv('CDS_PREVIEW_INSTANCE', '1');
    expect(await status(owner)).not.toHaveProperty('improvementAccess');
    expect((await call(route, owner)).status).toBe(403);
    expect((await post(owner)).status).toBe(403);
  });

  it('仅允许精确路径、单个正整数游标、同源 JSON，错误和日志不含上传内容', async () => {
    const { account, call, post, logs, root } = await setup();
    const { cookie } = await account(true), member = await account(false);
    for (const path of ['/api/Improvements', route + '/', route + '/x']) {
      expect((await call(path, member.cookie)).status).toBe(403);
    }
    expect((await call(route, member.cookie, 'HEAD')).status).toBe(403);
    for (const query of ['before=0', 'before=01', 'before=1.1', 'before=9007199254740992', 'before=2&before=1',
      'before[]=1', 'project=private-canary', '__proto__=private-canary']) {
      expect((await call(route + '?' + query, member.cookie)).status).toBe(400);
    }
    expect((await post(cookie, undefined, { origin: 'https://other.test' })).status).toBe(403);
    expect((await post(cookie, undefined, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await call(route, cookie, 'POST', { 'content-type': 'application/json' }, JSON.stringify(report))).status).toBe(403);
    expect((await post(cookie, undefined, { 'content-type': 'text/plain' })).status).toBe(415);
    const invalid = JSON.stringify({ ...report, notes: 'private-canary' });
    for (const body of [invalid, invalid.slice(0, -1), 'private-canary'.repeat(1800)]) {
      const response = await post(cookie, body);
      expect(response.status).toBe(body.length > 16_384 ? 413 : 400);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.text()).not.toContain('private-canary');
    }
    expect(existsSync(join(root, 'improvements'))).toBe(false);
    expect((await post(cookie)).status).toBe(201);
    await (await call(route, member.cookie)).text();
    expect(JSON.stringify(logs)).toContain(route);
    expect(JSON.stringify(logs)).not.toMatch(/private-canary|d{64}/);
  });

  it('已开始读报告但响应前撤销会话，不返回缓存的任何记录', async () => {
    const { account, call, post, authStore } = await setup();
    const member = await account(false), owner = await account(true);
    expect((await post(owner.cookie)).status).toBe(201);
    const original = FileProjectRevisionStore.prototype.readWindow;
    vi.spyOn(FileProjectRevisionStore.prototype, 'readWindow').mockImplementationOnce(async function (...args) {
      const rows = await original.apply(this, args);
      await authStore.deleteSessionsForUser(member.id);
      return rows;
    });
    const response = await call(route, member.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(report.after.evidence);
  });

  it('上传后已撤销所有者会话不追加，读错不泄露后端错误', async () => {
    const { account, authStore, root, post, call } = await setup();
    const owner = await account(true), member = await account(false);
    vi.spyOn(FileProjectRevisionStore.prototype, 'readWindow').mockImplementationOnce(async () => {
      await authStore.deleteSessionsForUser(owner.id);
      return [];
    }).mockRejectedValueOnce(new Error('private-backend'));
    expect((await post(owner.cookie)).status).toBe(403);
    expect(existsSync(join(root, 'improvements'))).toBe(false);
    const result = await call(route, member.cookie);
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain('private-backend');
  });

  it('关闭认证时不开放报表', async () => {
    const { status, call, post } = await setup('disabled');
    expect(await status('')).not.toHaveProperty('improvementAccess');
    expect((await call(route, '')).status).toBe(403);
    expect((await post('')).status).toBe(403);
  });
});

it('代理及工作进程在解析前也屏蔽报告地址参数和请求体', () => {
  for (const path of [route, '/_cds' + route, '/platform/api/%69mprovements', '/API/IMPROVEMENTS/']) {
    expect(isHostedSitePreviewRequest(path)).toBe(true);
    expect(redactHostedSitePreviewLog(path + '?private=canary')).toBe(route);
  }
  expect(isHostedSitePreviewRequest(route + '-other')).toBe(false);
});

it('同一判据拒绝受限设备、SSO、内部身份、非主控入口和跨实例', () => {
  const access = createImprovementAccess({ primary: () => true, publicBaseUrl: 'https://cds.test', hostSessionCookies: true });
  const req = (extra = {}, host = 'cds.test') => ({
    headers: { cookie: '__Host-cds_gh_session=fixture' }, get: (key: string) => key === 'host' ? host : undefined,
    cdsSession: { userId: 'a' }, cdsUser: { id: 'a', status: 'active', isSystemOwner: false }, ...extra,
  } as unknown as Request);
  expect(access(req())).toBe('read');
  for (const name of ['cdsSsoIdentity', 'cdsMemberDevice', 'cdsLegacyMachineAuth', 'cdsProjectKey', 'cdsPrincipal',
    'cdsAccess', '_aiSession', '_cdsSourceProject']) expect(access(req({ [name]: {} }))).toBeUndefined();
  expect(access(req({}, 'preview.test'))).toBeUndefined();
  const member = req();
  installClusterIdentity(member, { clusterId: 'c', nodeId: 'n', authorityNodeId: 'a',
    user: (member as any).cdsUser, session: (member as any).cdsSession });
  expect(access(member)).toBeUndefined();
});

it('系统观测登记人工入口，不授予智能体直接工具', () => {
  const capability = getAgentCapabilitiesForMission('system-observability').find(row => row.id === 'improvements');
  expect(capability).toMatchObject({ scope: 'system', access: 'human-only', agentUse: 'guided', mcpExposure: 'not-exposed' });
  expect(capability?.mcpTools).toBeUndefined();
});
