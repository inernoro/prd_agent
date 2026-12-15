import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerDeps } from '../../src/server.js';
import { getOperationHotspots } from '../../src/services/operation-hotspots.js';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { ContainerService } from '../../src/services/container.js';
import { listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';

describe('主控操作耗时窗口', () => {
  const epoch = Date.parse('2026-12-01T00:00:00Z');
  let stats: typeof import('../../src/services/operation-hotspots.js');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'performance'], now: epoch });
    stats = await import('../../src/services/operation-hotspots.js');
  });
  afterEach(() => { vi.useRealTimers(); vi.resetModules(); });

  it('并发请求按采样间隔分摊耗时，面板查询不清零，收尾只记一次',()=>{
    const first=stats.beginOperationRequest('GET','/api/branches/private/metrics')!;
    vi.advanceTimersByTime(5000);
    const second=stats.beginOperationRequest('GET','/api/branches/hidden/metrics')!;
    vi.advanceTimersByTime(5000);
    stats.getOperationHotspots();
    expect(stats.collectOperationLoad()).toEqual({spanMs:10000,actions:[
      {name:'分支指标',busyMs:15000,active:2,completed:0,aborted:0,failed:0},
    ]});
    vi.advanceTimersByTime(1000);
    first(500);first();
    vi.advanceTimersByTime(3000);
    second();
    expect(stats.collectOperationLoad()).toEqual({spanMs:4000,actions:[
      {name:'分支指标',busyMs:5000,active:0,completed:1,failed:1,aborted:1},
    ]});
    expect(stats.collectOperationLoad().actions).toEqual([]);
  });

  it('并发终止只结算一次，断开和服务端错误分别统计', () => {
    const a = stats.beginOperationRequest('GET', '/api/branches/private-a/metrics')!;
    const b = stats.beginOperationRequest('GET', '/API/branches/private-b/METRICS/')!;
    vi.advanceTimersByTime(12);
    const c = stats.beginOperationRequest('GET', '/api/branches/private-c/metrics')!;
    expect(stats.getOperationHotspots().active).toEqual([{ name: '分支指标', count: 3 }]);
    a(503); a(); a(200);
    vi.advanceTimersByTime(7);
    b(); b(500); c(404); c();
    const data = stats.getOperationHotspots();
    expect(data.active).toEqual([]);
    expect(data.current.rows).toEqual([{ name: '分支指标', count: 3, errors: 1, aborted: 1, totalMs: 38, maxMs: 19 }]);
    data.current.rows[0].totalMs = -1;
    expect(stats.getOperationHotspots().current.rows[0].totalMs).toBe(38);
  });

  it('边界按请求结束归档，跨窗口请求不重复，空闲多分钟不保留旧热点', () => {
    const done = stats.beginOperationRequest('POST', '/api/branches/id/pull')!;
    vi.advanceTimersByTime(1000);
    done(200);
    const pending = stats.beginOperationRequest('POST', '/api/branches/id/deploy/profile')!;
    vi.advanceTimersByTime(58999);
    expect(stats.getOperationHotspots().previous).toBeNull();
    vi.advanceTimersByTime(1);
    expect(stats.getOperationHotspots().active).toEqual([{ name: '分支部署进度流', count: 1 }]);
    pending(200);
    const data = stats.getOperationHotspots();
    expect(data.previous).toMatchObject({ durationMs: 60000, startedAt: new Date(epoch).toISOString(),
      rows: [{ name: '拉取分支代码', totalMs: 1000, count: 1 }] });
    expect(data.current).toMatchObject({ durationMs: 0, startedAt: new Date(epoch + 60000).toISOString(),
      rows: [{ name: '分支部署进度流', totalMs: 59000, count: 1 }] });
    vi.advanceTimersByTime(180025);
    expect(stats.getOperationHotspots()).toEqual({ active: [],
      current: { startedAt: new Date(epoch + 240000).toISOString(), durationMs: 25, rows: [] },
      previous: { startedAt: new Date(epoch + 180000).toISOString(), durationMs: 60000, rows: [] } });
  });

  it('忽略运维面板、订阅、无关路径和错误方法，不产生回调或定时器', () => {
    const timers = vi.getTimerCount();
    for (const path of [
      '/api/cds-system/diagnostics/main-thread', '/api/cds-system/diagnostics/operation-hotspots',
      '/api/branches/stream/', '/API/BRANCHES/STREAM', '/api/branches/state-audit',
      '/api/branches/id/container-logs-stream/profile', '/api/deployment-runs/id/stream',
      '/api/deployment-runs/id/diagnosis/stream', '/api/releases/runs/id/stream',
      '/api/self-status/stream', '/api/branches/id/pull', '/api/accounts', '/ui/projects',
    ]) expect(stats.beginOperationRequest('GET', path)).toBeUndefined();
    expect(stats.beginOperationRequest('PUT', '/api/projects')).toBeUndefined();
    expect(stats.getOperationHotspots().current.rows).toEqual([]);
    expect(stats.getOperationHotspots().active).toEqual([]);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it('固定名称和固定数量，分支、资源、服务和部署标识均不会进入输出', () => {
    const requests = [
      ['GET', '/api/branches'], ['GET', '/api/projects'],
      ['GET', '/api/branches/secret/metrics/series'], ['GET', '/api/branches/secret/logs'],
      ['GET', '/api/branches/secret/resources/secret/metrics'], ['GET', '/api/deployment-runs/secret'],
      ['GET', '/api/deployment-runs/secret/diagnosis'], ['POST', '/api/branches/secret/container-logs'],
      ['POST', '/api/branches/secret/force-rebuild/secret'], ['POST', '/api/releases/branches/secret/runs'],
    ];
    requests.forEach(([method, path], index) => {
      const done = stats.beginOperationRequest(method, path)!;
      vi.advanceTimersByTime(index + 1);
      done(200);
    });
    for (let i = 0; i < 20000; i++) stats.beginOperationRequest('GET', '/api/branches/secret-' + i + '/logs')!(200);
    const snapshot = stats.getOperationHotspots();
    expect(snapshot.current.rows).toHaveLength(requests.length);
    expect(snapshot.current.rows[0].name).toBe('发起发布');
    expect(snapshot.current.rows.find(row => row.name === '分支部署日志')?.count).toBe(20001);
    expect(JSON.stringify(snapshot)).not.toMatch(/secret|\/api\//);
  });
});

it('无持久日志时，主控实际 HTTP 完成及上传中断都能收尾且不记录参数', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-operation-hotspots-'));
  const state = new StateService(path.join(root, 'state.json'), root);
  const shell = new MockShellExecutor();
  const config: ServerDeps['config'] = { repoRoot: root, worktreeBase: path.join(root, 'worktrees'),
    masterPort: 9900, workerPort: 5500, dockerNetwork: 'fixture', portStart: 10001, sharedEnv: {},
    jwt: { secret: 'fixture', issuer: 'fixture' }, mode: 'standalone', rootDomains: ['example.test'] };
  const closers: Array<() => Promise<void>> = [];
  let server: http.Server | undefined;
  let upload: http.ClientRequest | undefined;
  try {
    for (const key of ['CDS_AI_ACCESS_KEY', 'AI_ACCESS_KEY', 'CDS_GITHUB_CLIENT_ID', 'CDS_GITHUB_CLIENT_SECRET']) {
      vi.stubEnv(key, '');
    }
    vi.stubEnv('CDS_AUTH_MODE', 'disabled');
    vi.stubEnv('CDS_SSO_ENABLED', 'false');
    vi.stubEnv('CDS_PREVIEW_INSTANCE', '0');
    vi.stubEnv('CDS_REPO_ROOT', root);
    state.load();
    const deps: ServerDeps = { stateService: state, shell, config, httpLogStore: null,
      worktreeService: new WorktreeService(shell, root), containerService: new ContainerService(shell, config),
      proxyService: { getProxyLog: () => [], setOnProxyLog: () => {} } as unknown as ServerDeps['proxyService'],
      bridgeService: {} as ServerDeps['bridgeService'], registerResourceShutdown: closer => { closers.push(closer); } };
    const app = createServer(deps);
    server = listenLoopbackFixture(app);
    if (!server.listening) await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试监听地址缺失');
    const base = 'http://127.0.0.1:' + address.port;
    const response = await fetch(base + '/_cds/api/projects?project=secret', { headers: { connection: 'close' } });
    await response.text();
    expect(response.status).toBe(200);
    expect(getOperationHotspots().current.rows).toMatchObject([{ name: '项目列表', count: 1, aborted: 0 }]);
    upload = http.request(base + '/api/branches/secret/pull', { method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': 1024 } });
    upload.on('error', () => {});
    upload.write('{');
    await vi.waitFor(() => expect(getOperationHotspots().active).toEqual([{ name: '拉取分支代码', count: 1 }]));
    upload.destroy();
    await vi.waitFor(() => expect(getOperationHotspots().active).toEqual([]));
    const data = getOperationHotspots();
    expect(data.current.rows.find(item => item.name === '拉取分支代码')).toMatchObject({ count: 1, aborted: 1, errors: 0 });
    expect(JSON.stringify(data)).not.toContain('secret');
    const record = vi.fn(), beginActive = vi.fn(() => 'active');
    deps.httpLogStore = { record, beginActive };
    const poll = await fetch(base + '/_cds/api/cds-system/diagnostics/operation-hotspots/?project=secret',
      { headers: { connection: 'close' } });
    await poll.text();
    expect(poll.status).toBe(403); // 匿名请求即使不留日志也不能绕过管理员校验。
    expect(record).not.toHaveBeenCalled();
    expect(beginActive).not.toHaveBeenCalled();
    expect(getOperationHotspots().current.rows).toEqual(data.current.rows);
    await (await fetch(base + '/api/projects', { headers: { connection: 'close' } })).text();
    expect(record).toHaveBeenCalledOnce();
    expect(beginActive).toHaveBeenCalledOnce();
  } finally {
    upload?.destroy();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await Promise.allSettled(closers.map(close => close()));
    await state.flush();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20000);
