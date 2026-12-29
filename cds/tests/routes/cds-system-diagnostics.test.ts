import { mongoReadMeter } from '../../src/services/mongo-read-meter.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createCdsSystemDiagnosticsRouter } from '../../src/routes/cds-system-diagnostics.js';
import { recordFullSnapshot, snapshotCallers } from '../../src/services/experience-diagnostics.js';
import { beginOperationRequest } from '../../src/services/operation-hotspots.js';
import { recordMainThreadSection, sseConnectionTrackerMiddleware } from '../../src/services/main-thread-diagnostics.js';
import { ReadinessMonitor } from '../../src/services/readiness-monitor.js';
import { ReleaseCommitRailReader } from '../../src/services/release-commit-rail.js';

async function call(server: http.Server, method: string, urlPath: string, headers: Record<string, string> = {}, body?: unknown) {
  const port = (server.address() as { port: number }).port;
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      let raw = '';
      res.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: raw && !String(res.headers['content-type']).includes('event-stream') ? JSON.parse(raw) : {} }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe('主线程诊断路由', () => {
  let server: http.Server;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(sseConnectionTrackerMiddleware);
    app.get('/api/cds-events', (_req, res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.flushHeaders();
      res.write(': open\n\n');
      res.write('event: snapshot\ndata: {"value":"你好"}\n\n');
      res.end();
    });
    // 测试用身份戳：模拟全局 auth 之后挂在 req 上的字段
    app.use((req, _res, next) => {
      if (req.headers['x-test-project-key']) {
        (req as unknown as { cdsProjectKey: { projectId: string; keyId: string } }).cdsProjectKey = { projectId: 'mdimp', keyId: 'k1' };
      }
      if (req.headers['x-test-owner']) {
        Object.assign(req, { cdsUser: { id: 'owner', isSystemOwner: true }, cdsSession: { id: 's2' } });
      }
      if (req.headers['x-test-member']) {
        Object.assign(req, { cdsUser: { id: 'u1', isSystemOwner: false, username: 'member' }, cdsSession: { id: 's1' } });
      }
      next();
    });
    const monitor = new ReadinessMonitor({ exec: async () => { throw new Error('fixture-private'); } });
    const check = await monitor.checkDocker();
    monitor.record({ docker: check }, check, false);
    app.use('/api', createCdsSystemDiagnosticsRouter(undefined, undefined, monitor));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('系统级调用方拿到事件循环、主线程画像、进程与宿主信息', async () => {
    const res = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('eventLoop');
    expect(res.body).toHaveProperty('mainThread.current.sections');
    expect(res.body).toHaveProperty('mainThread.stalls');
    expect(res.body).toHaveProperty('mainThread.sseOpen');
    expect(res.body).toHaveProperty('process.rssMB');
    expect(res.body).toHaveProperty('host.cores');
    expect(res.body.cpuProfileInFlight).toBe(false);
  });

  it('把浏览器样本和首个实际事件按随机 ID 对齐，只保留性能字段', async () => {
    const trace = '1234'.repeat(8);
    const view = 'abcd'.repeat(8);
    const sample = { kind: 'stream', stream: 'cds-events', phase: 'frame', trace, view,
      browserAt: Date.now(), openedMs: 250, firstFrameMs: 6010, parseMs: 18, chars: 13,
      path: '/private/should-not-appear', payload: 'private-contents' };
    expect((await call(server, 'GET', `/api/cds-events?_cdsTrace=${trace}`)).status).toBe(200);
    expect((await call(server, 'POST', '/api/client-performance', { 'content-type': 'application/json' }, sample)).status).toBe(403);
    expect((await call(server, 'POST', '/api/client-performance',
      { 'content-type': 'application/json', 'x-test-member': '1' }, sample)).status).toBe(204);
    const res = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread');
    const found = res.body.experience as Record<string, unknown>[];
    expect(found.filter(item => item.trace === trace)).toEqual([
      expect.objectContaining({ kind: 'stream-server', status: 200, bytes: Buffer.byteLength('event: snapshot\ndata: {"value":"你好"}\n\n') }),
      expect.objectContaining({ kind: 'stream', view, firstFrameMs: 6010, parseMs: 18 }),
    ]);
    expect(JSON.stringify(found)).not.toMatch(/private-contents|should-not-appear|你好/);
  });

  it('关联全量复制原因与调用位置，移除绝对路径', async () => {
    const caller = snapshotCallers('Error\n    at MongoSplitStore.save (/secret/server/store.ts:23:1)\n    at StateService.save (file:///home/owner/state.ts:10:2)\n    at trigger (/home/owner/server.js:12:7)');
    recordFullSnapshot('unscoped-save', 1122.3, caller);
    const res = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread');
    expect(res.body.experience).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'state-snapshot', reason: 'unscoped-save', cloneMs: 1122,
      caller: ['StateService.save state.ts:10:2', 'trigger server.js:12:7'],
    })]));
    expect(JSON.stringify(res.body.experience)).not.toContain('/home/');
  });

  it('健康失败阶段仅人类系统管理员可见，混入项目密钥也拒绝', async () => {
    const path = '/api/cds-system/diagnostics/main-thread';
    expect((await call(server, 'GET', path)).body).not.toHaveProperty('readiness');
    const owner = await call(server, 'GET', path, { 'x-test-owner': '1' });
    expect(owner.body.readiness).toMatchObject({ failed: 1, failures: [{ failed: ['docker'] }] });
    expect(JSON.stringify(owner.body)).not.toContain('fixture-private');
    expect((await call(server, 'GET', path, { 'x-test-owner': '1', 'x-test-project-key': '1' })).status).toBe(403);
  });

  it('项目级 Key 不能读也不能采样', async () => {
    const get = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread', { 'x-test-project-key': '1' });
    expect(get.status).toBe(403);
    expect(get.body.error).toBe('system_scope_required');
    const post = await call(server, 'POST', '/api/cds-system/diagnostics/cpu-profile?seconds=5', { 'x-test-project-key': '1' });
    expect(post.status).toBe(403);
  });

  it('只有项目授权的成员账号被拒绝', async () => {
    const res = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread', { 'x-test-member': '1' });
    expect(res.status).toBe(403);
  });

  it('提交历史等待独立读取时，主线程诊断仍可响应', async () => {
    let release!: () => void;
    let completed = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reader = new ReleaseCommitRailReader({
      repoRootResolver: () => '/owned',
      runner: async () => { await gate; throw new Error('owned read unavailable'); },
    });
    const pending = reader.read({ projectId: 'owned', branch: 'main', targets: [] })
      .then(result => { completed = true; return result; });
    try {
      const response = await call(server, 'GET', '/api/cds-system/diagnostics/main-thread');
      expect(response.status).toBe(200);
      expect(completed).toBe(false);
    } finally { release(); }
    expect((await pending).rail.unavailableReason).toBeTruthy();
  });
});

/**
 * 接线守卫（判据与接线纪律 · 形状 2）：埋点删掉不会让任何功能测试变红，
 * 只会让诊断接口静默少一项数据。这里逐个钉住「哪个文件必须报哪个分段」。
 */
describe('主线程诊断接线', () => {
  const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../src', rel), 'utf8');

  const wiring: Array<[string, string[]]> = [
    ['infra/state-store/mongo-split-store.ts', [
      "'state.snapshot.full-clone'",
      "'state.snapshot.partial-clone'",
      '`state.persist.serialize.${input.label}`',
      "'state.persist.serialize.global'",
    ]],
    ['infra/state-store/json-backing-store.ts', ["'state.persist.serialize.json-file'"]],
    ['infra/state-store/mongo-backing-store.ts', ["'state.snapshot.sanitize'"]],
    ['routes/branches.ts', [
      "'api.branches.compute'",
      "'api.branches.serialize'",
      "'api.branches.widget-serialize'",
      "'sse.branches.snapshot.project'",
      "'sse.branches.snapshot.all'",
      "'sse.branches.event'",
    ]],
    ['services/uptime-monitor.ts', ['writeUptimeHistory(this.deps.config.storePath']],
    ['services/uptime-history-write.ts', ["'uptime.persist'"]],
    ['index.ts', ['startMainThreadDiagnostics();']],
    ['server.ts', [
      "'sse.state.broadcast'",
      'app.use(sseConnectionTrackerMiddleware);',
      "app.use('/api', createCdsSystemDiagnosticsRouter(archive && {",
      "'GET /cds-system/diagnostics/browser-evidence'",
      "'GET /cds-system/diagnostics/main-thread'",
      "'POST /cds-system/diagnostics/cpu-profile'",
    ]],
  ];

  it.each(wiring)('%s 接上了诊断埋点', (file, needles) => {
    const text = src(file);
    for (const needle of needles) expect(text, `${file} 缺少 ${needle}`).toContain(needle);
  });

  it('syncCollection 的每个调用方都带了分段名', () => {
    const text = src('infra/state-store/mongo-split-store.ts');
    const calls = text.split('await this.syncCollection({').length - 1;
    const labelled = (text.match(/await this\.syncCollection\(\{\n\s+label: '/g) || []).length;
    expect(calls).toBeGreaterThan(0);
    expect(labelled).toBe(calls);
  });
});

describe('正式浏览器样本收据', () => {
  const path = '/api/cds-system/diagnostics/browser-evidence';
  const old = 'a'.repeat(40), current = 'b'.repeat(40);
  const id = 'c'.repeat(32);
  const event = { id, clientBuild: old, source: 'automation', secret: 'unwanted', sample: {
    kind: 'page', phase: 'ready', route: 'branches', visitId: 'd'.repeat(32), view: 'e'.repeat(32),
    elapsedMs: 314, browserAt: Date.now(), from: 'route', path: '/private', resources: [
      { resource: 'branches', startMs: 12, endMs: 200, bytes: 500, query: 'private' },
    ],
  } };
  let server: http.Server;
  const stored: Awaited<ReturnType<import('../../src/services/experience-archive.js').ExperienceArchive['read']>>['rows'] = [];
  const post = (events: unknown[], role = 'member') => call(server, 'POST', '/api/client-performance',
    { 'content-type': 'application/json', role }, { events });

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _, next) => {
      const role = req.headers.role;
      if (role === 'project' || role === 'both') Object.assign(req, { cdsProjectKey: { projectId: 'p' } });
      if (['member', 'owner', 'sso', 'both'].includes(String(role))) Object.assign(req, {
        cdsUser: { id: 'user', isSystemOwner: role !== 'member', authProvider: role === 'sso' ? 'sso' : 'local' }, cdsSession: { id: 'session' },
      });
      next();
    });
    app.use('/api', createCdsSystemDiagnosticsRouter({
      currentBuild: async () => current,
      store: {
        append: async (events, receivedBuild) => {
          if (events.some(e => e.id === '0'.repeat(32))) throw new Error('private storage error');
          stored.push(...events.map(e => ({ ...e, receivedBuild, receivedAt: Date.now() })));
          return events.map(e => e.id);
        },
        read: async () => ({ rows: stored }),
      },
    }));
    app.use((_req, res) => res.status(404).json({ error: "not_found" }));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  it('历史和实测证据只对系统管理员开放，拒绝任意时间范围和数据源',async()=>{
    const base='/api/cds-system/diagnostics/ops-';
    for (const view of ['trend','visits','events']) {
      for (const role of ['project','member','unknown','sso','both']) {
        expect((await call(server,'GET',base+view+'?period=1h',{role})).status).toBe(403);
      }
    }
    const owner={role:'owner'};
    for(const query of ['period=1h&period=30d','period=__proto__','period=365d','period=1h&source=unknown']){
      expect((await call(server,'GET',base+'visits?'+query,owner)).status).toBe(400);
    }
    expect((await call(server,'GET',base+'trend?period=1h',owner)).status).toBe(503);
    expect((await call(server,'GET',base+'benchmark',owner)).status).toBe(404);
  });

  it('操作热点仅允许系统管理员读取，拒绝混合身份、重复项目参数，不回传路径和追踪信息', async () => {
    const url = '/api/cds-system/diagnostics/operation-hotspots';
    for (const role of ['project', 'member', 'unknown', 'sso', 'both']) {
      expect((await call(server, 'GET', url, { role })).status).toBe(403);
    }
    const owner = { role: 'owner' };
    expect((await call(server, 'GET', url + '?project=a&project=b', owner)).status).toBe(400);
    expect((await call(server, 'GET', url + '?project=../secret', owner)).status).toBe(400);
    beginOperationRequest('GET', '/api/branches/private-branch/metrics')?.(503);
    recordMainThreadSection('api.branches.compute', 42);
    recordMainThreadSection('private-branch', 66);
    recordMainThreadSection('state.snapshot.global.runs', 37);
    recordMainThreadSection('state.snapshot.slice.projects', 23);
    recordMainThreadSection('state.snapshot.slice.private-branch', 66);
    recordMainThreadSection('state.history.envChangeLog', 18);
    recordMainThreadSection('state.history.private-branch', 37);
    recordMainThreadSection('state.history.private', 15);
    await mongoReadMeter.read('cds_design_workspace_commits', { toArray: async () => [{ note: 'private-branch' }] });
    const res = await call(server, 'GET', url + '?project=proj_1', owner);
    expect(res.body).toHaveProperty('hostMemory');
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/private-branch|caller|stream-server|proj_1|\/api\/branches/);
    const data = res.body as {requests: {current: {rows: unknown[]}; previous?: {rows: unknown[]}}; thread: {current: {rows: unknown[]}; previous?: {rows: unknown[]}}};
    expect([...data.requests.current.rows, ...data.requests.previous?.rows ?? []]).toContainEqual(expect.objectContaining({name:'分支指标', errors:1}));
    expect([...data.thread.current.rows, ...data.thread.previous?.rows ?? []]).toContainEqual(expect.objectContaining({name:'计算分支列表'}));
    expect([...data.thread.current.rows, ...data.thread.previous?.rows ?? []]).toContainEqual(
      expect.objectContaining({name:'快照细分 · 发布与任务记录'}));
    const displayed = [...data.thread.current.rows, ...data.thread.previous?.rows ?? []];
    for (const name of ['增量快照 · 项目', '历史编码 · 项目环境变更', '历史编码 · 受限记录']) {
      expect(displayed).toContainEqual(expect.objectContaining({ name }));
    }
    expect(res.body.r2).toMatchObject({ startedAt: expect.any(Number), rows: expect.any(Array) });
    expect(res.body.database).toMatchObject({ current: expect.any(Object), startup: expect.any(Object) });
    expect(res.body.libraryCheckpoints).toMatchObject({ restored: expect.any(Number), written: expect.any(Number) });
    expect(Object.values(res.body.libraryCheckpoints).every(Number.isSafeInteger)).toBe(true);
    expect(JSON.stringify(res.body.database)).toContain('设计稿修订');
    expect(res.body.services).toBeNull();
  });

  it('仅系统管理员可回读，旧标签和接收版本分列，拒绝项不阻塞其他样本', async () => {
    const rejected = 'f'.repeat(32);
    expect((await post([event, { ...event, id: rejected, sample: { ...event.sample, route: 'unwanted' } }])).body)
      .toEqual({ acknowledged: [id], rejected: [rejected] });
    for (const role of ['project', 'member', 'unknown']) {
      expect((await call(server, 'GET', path, { role })).status).toBe(403);
    }
    const response = await call(server, 'GET', path, { role: 'owner' });
    expect(response.body.rows).toEqual([expect.objectContaining({ id, clientBuild: old, receivedBuild: current })]);
    expect(JSON.stringify(response.body.rows)).not.toMatch(/private|unwanted|secret|session|user/);
  });

  it('保留列表失败的状态和规范请求号，拒收原始错误、路径及任意标识', async () => {
    const failed = { ...event.sample, phase: 'error', resources: [
      { ...event.sample.resources[0], httpStatus: 503 }, { ...event.sample.resources[0], httpStatus: 0 },
    ], readFailure: { resource: 'branches', httpStatus: 503, requestId: 'abcd0123', message: 'private' } };
    const rows = [failed, { ...failed, readFailure: { ...failed.readFailure, requestId: 'unwanted' } },
      { ...failed, phase: 'ready' }, { ...failed, readFailure: { ...failed.readFailure, resource: 'projects' } }];
    const result = await post(rows.map((sample, i) => ({ ...event, sample, id: String(i + 1).repeat(32) })));
    expect(result.status).toBe(200);
    const samples = stored.slice(-4).map(x => x.sample);
    expect(samples[0]).toMatchObject({ readFailure: { resource: 'branches', httpStatus: 503, requestId: 'abcd0123' } });
    expect(samples[0]).toHaveProperty('resources.0.httpStatus', 503);
    expect(samples[0]).not.toHaveProperty('resources.1.httpStatus');
    expect(samples[1]).not.toHaveProperty('readFailure.requestId');
    expect(samples[2]).not.toHaveProperty('readFailure');
    expect(samples[3]).not.toHaveProperty('readFailure');
    expect(JSON.stringify(samples)).not.toMatch(/private|unwanted|secret|session|user/);
  });

  it('拒绝未授权、超长批次和重复编号，存储不可用绝不回执', async () => {
    expect((await post([event], 'project')).status).toBe(403);
    expect((await post([event, event])).status).toBe(400);
    expect((await post(Array(13).fill(event))).status).toBe(400);
    expect(await post([{ ...event, id: '0'.repeat(32) }])).toEqual({
      status: 503, body: { error: 'archive_unavailable' },
    });
  });
});
