import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createPerfRouter, type PerfAccess } from '../../src/routes/perf.js';
import { PerfService, parsePerfProbeHeader, perfDefaultBranchName, type PerfCommit, type PerfFetch, type PerfPageProbe, probeFailureReason } from '../../src/services/perf.js';
import { isPrivatePerfHost } from '../../src/services/perf-page-probe.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { resolveApiLabel } from '../../src/server.js';
import { buildPerfOverview, classifyPerf, readPerfSnapshotInput, summarizePerf } from '../../src/shared/perf.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function store() {
  const dir = mkdtempSync(join(tmpdir(), 'perf-'));
  dirs.push(dir);
  return new FileProjectRevisionStore<PerfCommit>(dir);
}
const agent = { kind: 'agent' as const, id: 'k1', label: '采集智能体' };
const human = { kind: 'human' as const, id: 'u1', label: '张三' };
const target = { baseUrl: 'https://feat.preview.example/', branch: 'feat', isDefault: false, headers: {} };
async function settle(service: PerfService, projectId: string) {
  for (let i = 0; i < 200; i++) {
    if (service.job(projectId)?.state !== 'running') return service.job(projectId)!;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('job did not finish');
}

describe('分类规则', () => {
  it('按结构化特征首条命中', () => {
    expect(classifyPerf('POST', ['auth'])?.category).toBe('login');
    expect(classifyPerf('GET', ['stream', 'collection'])?.category).toBe('stream');
    expect(classifyPerf('GET', ['attachment'])?.category).toBe('download');
    expect(classifyPerf('POST', ['async-job'])?.category).toBe('export');
    expect(classifyPerf('PAGE', [])?.category).toBe('page');
    expect(classifyPerf('GET', ['keyword', 'collection'])).toEqual({ category: 'search', rule: 'R6' });
    expect(classifyPerf('GET', ['collection'])?.category).toBe('list');
    expect(classifyPerf('GET', ['single'])?.category).toBe('detail');
    expect(classifyPerf('DELETE', [])?.category).toBe('submit');
    expect(classifyPerf('GET', [])).toBeNull();
  });
});

describe('上传校验', () => {
  it('拒绝外站地址、重复接口和缺数据', () => {
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: 'https://evil/x', p75: 1 }] })).toHaveProperty('error');
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: '//evil/x', p75: 1 }] })).toHaveProperty('error');
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: '/a', samplePath: 'http://x', p75: 1 }] })).toHaveProperty('error');
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: '/a', p75: 1 }, { method: 'get', path: '/a', p75: 2 }] })).toHaveProperty('error');
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: '/a' }] })).toHaveProperty('error');
    expect(readPerfSnapshotInput({ measurements: [{ method: 'GET', path: '/a', category: 'fast', p75: 1 }] })).toHaveProperty('error');
    const ok = readPerfSnapshotInput({ commitSha: 'ABCDEF1', measurements: [{ method: 'get', path: '/a', samples: [10, 20, 30, 40], traits: ['collection', 'bogus'] }] });
    expect(ok).toEqual({ input: { commitSha: 'abcdef1', measurements: [{ method: 'GET', path: '/a', traits: ['collection'], samples: [10, 20, 30, 40] }] } });
  });
});

describe('汇总视图', () => {
  it('自报不计入达标，争议单列，裁决后消解', () => {
    const snap = (level: 1 | 2, p75: number, at: number) => ({ type: 'snapshot' as const, snapshot: {
      id: `s${at}`, at, label: 'x', level, source: level === 1 ? 'agent' as const : 'cds' as const, actor: agent,
      measurements: [{ key: 'GET /a', method: 'GET' as const, path: '/a', traits: ['collection' as const], category: 'detail' as const, p50: p75, p75, p95: p75, n: 12 }] } });
    const only = buildPerfOverview('p', [snap(1, 900, 1)]);
    expect(only.endpoints[0]).toMatchObject({ status: 'dispute', level: 1, self: { p75: 900 }, history: [null] });
    expect(only.endpoints[0].claim).toEqual({ rule: 'list', ruleId: 'R7', submitted: 'detail' });
    const ruled = buildPerfOverview('p', [snap(1, 900, 1), snap(2, 450, 2),
      { type: 'ruling', ruling: { id: 'r', at: 3, key: 'GET /a', category: 'list', reason: '返回数组', actor: human } }]);
    expect(ruled.endpoints[0]).toMatchObject({ status: 'ok', category: 'list', ruled: true, level: 2, history: [null, 450], ratio: 0.9 });
    expect(summarizePerf('P', ruled)).toMatchObject({ counted: 1, passing: 1, disputes: 0, trend: [null, 1], farthest: [] });
    expect(Object.values(summarizePerf('P', ruled).categories)).toEqual([{ counted: 1, passing: 1 }]);
  });
});

describe('PerfService', () => {
  it('上传记为智能体自报，并能读回', async () => {
    const service = new PerfService(store());
    const r = await service.upload('p', { label: '首轮', measurements: [{ method: 'GET', path: '/api/items', samplePath: '/api/items?page=1', traits: ['collection'], samples: [100, 200, 300] }] }, agent);
    expect(r).toMatchObject({ count: 1, revision: 1 });
    const view = await new PerfService((service as unknown as { store: FileProjectRevisionStore<PerfCommit> }).store).overview('p');
    expect(view.snapshots[0]).toMatchObject({ level: 1, source: 'agent', label: '首轮', actor: '采集智能体' });
    expect(view.endpoints[0]).toMatchObject({ key: 'GET /api/items', status: 'uncounted', self: { p75: 300, n: 3 } });
    await expect(service.upload('p', { measurements: [] }, agent)).rejects.toMatchObject({ status: 400 });
  });

  it('复测只请求 CDS 解析的入口，样本足够才计入', async () => {
    const urls: string[] = [];
    const fetcher: PerfFetch = async url => { urls.push(url); return { status: url.includes('/locked') ? 401 : 200 }; };
    const service = new PerfService(store(), fetcher);
    await service.upload('p', { measurements: [
      { method: 'GET', path: '/api/items', samplePath: '/api/items?page=1', traits: ['collection'], p75: 900 },
      { method: 'GET', path: '/api/items/:id', traits: ['single'], p75: 90 },
      { method: 'GET', path: '/api/locked', traits: ['single'], p75: 90 },
      { method: 'POST', path: '/api/items', p75: 90 },
      { method: 'PAGE', path: '/items', p75: 900 },
    ] }, agent);
    const started = await service.remeasure('p', target, human);
    expect(started).toMatchObject({ state: 'running', total: 2 });
    expect(started.skipped.map(s => s.reason)).toEqual(expect.arrayContaining(['缺少带真实参数的 samplePath', '有副作用的请求不自动复测', '页面需浏览器实测，这台 CDS 没有可用的浏览器']));
    await expect(service.remeasure('p', target, human)).rejects.toMatchObject({ status: 409 });
    const job = await settle(service, 'p');
    expect(job.state).toBe('done');
    expect(new Set(urls.map(u => new URL(u).origin))).toEqual(new Set(['https://feat.preview.example']));
    expect(urls.filter(u => u.endsWith('/api/items?page=1'))).toHaveLength(13);
    expect(job.skipped.some(s => s.key === 'GET /api/locked' && s.reason.includes('CDS_PERF_PROBE_HEADER'))).toBe(true);
    const view = await service.overview('p');
    expect(view.snapshots.at(-1)).toMatchObject({ level: 2, source: 'cds', branch: 'feat', failed: 1 });
    const items = view.endpoints.find(e => e.key === 'GET /api/items')!;
    expect(items.current).toMatchObject({ level: 2, n: 12 });
    expect(items.status).toBe('ok');
    expect(view.endpoints.find(e => e.key === 'GET /api/locked')!.status).toBe('uncounted');
    // 最近一次 CDS 复测的结果逐个接口带回：测到的标 ok，没测到的带上 CDS 记下的原因；没进复测的接口没有这一项
    expect(items.lastCdsRun).toMatchObject({ level: 2, ok: true });
    expect(items.lastCdsRun?.reason).toBeUndefined();
    expect(view.endpoints.find(e => e.key === 'GET /api/locked')!.lastCdsRun).toMatchObject({ ok: false, reason: expect.stringContaining('CDS_PERF_PROBE_HEADER') });
    expect(view.endpoints.find(e => e.key === 'POST /api/items')!.lastCdsRun).toBeUndefined();
  });

  it('默认分支复测记为发布后验证，停止的复测不写入', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(r => { release = r; });
    const service = new PerfService(store(), async () => { await gate; return { status: 200 }; });
    await service.upload('p', { measurements: [{ method: 'GET', path: '/a', traits: ['single'], p75: 1 }] }, agent);
    await service.remeasure('p', { ...target, isDefault: true }, human);
    service.cancel('p');
    release();
    expect((await settle(service, 'p')).state).toBe('cancelled');
    expect((await service.overview('p')).snapshots).toHaveLength(1);
    const fast = new PerfService(store(), async () => ({ status: 200 }));
    await fast.upload('p', { measurements: [{ method: 'GET', path: '/a', traits: ['single'], p75: 1 }] }, agent);
    await fast.remeasure('p', { ...target, isDefault: true, branch: 'main' }, human);
    await settle(fast, 'p');
    expect((await fast.overview('p')).snapshots.at(-1)).toMatchObject({ level: 3, label: '发布后验证 · main' });
  });

  it('页面用浏览器实测：预热一次不计，失败写明原因', async () => {
    const opened: Record<string, string>[] = [];
    const seen: string[] = [];
    const probe: PerfPageProbe = { async open({ headers }) {
      opened.push(headers);
      return { async measure(url) { seen.push(url); return url.endsWith('/broken') ? { reason: '页面返回 HTTP 500' } : { ms: 1800 }; }, async close() {} };
    } };
    const service = new PerfService(store(), async () => ({ status: 200 }), Date.now, probe);
    await service.upload('p', { measurements: [{ method: 'PAGE', path: '/items', p75: 900 }, { method: 'PAGE', path: '/broken', p75: 900 },
      { method: 'GET', path: '/api/a', traits: ['single'], p75: 10 }] }, agent);
    expect(await service.remeasure('p', { ...target, headers: { 'X-Probe': '1' } }, human)).toMatchObject({ total: 3, skipped: [] });
    const job = await settle(service, 'p');
    expect(opened).toEqual([{ 'X-Probe': '1' }]);
    expect(seen.filter(u => u.endsWith('/items'))).toHaveLength(6);
    expect(job.skipped).toEqual([{ key: 'PAGE /broken', reason: '页面返回 HTTP 500' }]);
    const view = await service.overview('p');
    expect(view.endpoints.find(e => e.key === 'PAGE /items')).toMatchObject({ category: 'page', current: { level: 2, p75: 1800, n: 5 }, status: 'ok' });
  });

  it('关浏览器的间隙里轮询，仍能读到完整的结束状态', async () => {
    let closed!: () => void;
    const closing = new Promise<void>(resolve => { closed = resolve; });
    let closeStarted = false;
    const probe: PerfPageProbe = { async open() {
      return { async measure() { return { ms: 1200 }; }, async close() { closeStarted = true; await closing; } };
    } };
    const service = new PerfService(store(), async () => ({ status: 200 }), Date.now, probe);
    await service.upload('p', { measurements: [{ method: 'PAGE', path: '/items', p75: 900 }] }, agent);
    await service.remeasure('p', target, human);
    for (let i = 0; i < 200 && !closeStarted; i++) await new Promise(r => setTimeout(r, 5));
    expect(closeStarted).toBe(true);
    // 浏览器还没关完：任务已是终态，并带着结束时间，不能被当成过期清掉。
    expect(service.job('p')).toMatchObject({ state: 'done', done: 1 });
    expect(service.job('p')?.finishedAt).toBeTypeOf('number');
    closed();
    expect((await settle(service, 'p')).state).toBe('done');
  });

  it('页面里的私网与本机地址不放行', () => {
    for (const h of ['localhost', 'a.localhost', '127.0.0.1', '10.2.3.4', '172.20.1.1', '192.168.1.1', '169.254.169.254', '[::1]', 'fd12:3456::1', 'metadata.internal'])
      expect(isPrivatePerfHost(h)).toBe(true);
    for (const h of ['cdn.example.com', '8.8.8.8', '172.32.0.1']) expect(isPrivatePerfHost(h)).toBe(false);
  });

  it('默认分支按分支 ID 解析成分支名，兼容早期存名字的数据', () => {
    const branches = [{ id: 'map-main', branch: 'main', projectId: 'map' }, { id: 'other-main', branch: 'trunk', projectId: 'other' }];
    const state = (value: string | null) => ({
      getDefaultBranchFor: () => value,
      getBranch: (id: string) => branches.find(b => b.id === id),
      findBranchByProjectAndName: (p: string, name: string) => branches.find(b => b.projectId === p && b.branch === name),
    });
    expect(perfDefaultBranchName(state('map-main'), 'map')).toBe('main');
    expect(perfDefaultBranchName(state('main'), 'map')).toBe('main');
    // 读到的默认分支属于别的项目（早期全局设置）：按没设置处理，认本项目的 main，没有 main 就如实返回空
    expect(perfDefaultBranchName(state('other-main'), 'map')).toBe('main');
    expect(perfDefaultBranchName(state('other-main'), 'none')).toBeUndefined();
  });

  it('项目没设默认分支时认 main，其次 master，都没有才返回空', () => {
    const branches = [
      { id: 'map-main', branch: 'main', projectId: 'map' }, { id: 'map-abc', branch: 'abc', projectId: 'map' },
      { id: 'old-master', branch: 'master', projectId: 'old' }, { id: 'old-abc', branch: 'abc', projectId: 'old' },
      { id: 'bare-abc', branch: 'abc', projectId: 'bare' },
    ];
    const state = {
      getDefaultBranchFor: () => null,
      getBranch: (id: string) => branches.find(b => b.id === id),
      findBranchByProjectAndName: (p: string, name: string) => branches.find(b => b.projectId === p && b.branch === name),
    };
    expect(perfDefaultBranchName(state, 'map')).toBe('main');
    expect(perfDefaultBranchName(state, 'old')).toBe('master');
    expect(perfDefaultBranchName(state, 'bare')).toBeUndefined();
  });

  it('只接受单个合法的复测请求头', () => {
    expect(parsePerfProbeHeader('Authorization: Bearer x')).toEqual({ Authorization: 'Bearer x' });
    expect(parsePerfProbeHeader('Host: evil')).toEqual({});
    expect(parsePerfProbeHeader('X-A: b\r\nX-B: c')).toEqual({});
    expect(parsePerfProbeHeader(undefined)).toEqual({});
  });
});

describe('优化轮次', () => {
  const m = (key: string, p75: number) => ({ key, method: 'GET' as const, path: key.slice(4), traits: ['single' as const], p50: p75, p75, p95: p75, n: 12 });
  const snap = (at: number, level: 1 | 2 | 3 | 4, rows: ReturnType<typeof m>[]) => ({ type: 'snapshot' as const, snapshot: {
    id: `s${at}`, at, label: 'x', level, source: level === 1 ? 'agent' as const : 'cds' as const, actor: agent, measurements: rows } });
  const round = (at: number, keys: string[]) => ({ type: 'round' as const, round: { id: `r${at}`, at, title: '加索引', change: '', keys, actor: agent } });

  it('按登记前后第一次计入的测量判定效果，自报不算', () => {
    const pending = buildPerfOverview('p', [snap(1, 2, [m('GET /a', 500)]), round(2, ['GET /a']), snap(3, 1, [m('GET /a', 100)])]);
    expect(pending.rounds[0]).toMatchObject({ verdict: 'pending', measured: 0, effects: [{ key: 'GET /a', before: 500 }] });
    const done = buildPerfOverview('p', [snap(1, 2, [m('GET /a', 500), m('GET /b', 100)]), round(2, ['GET /a', 'GET /b']),
      snap(3, 2, [m('GET /a', 250), m('GET /b', 104)]), snap(4, 2, [m('GET /a', 900)])]);
    const r = done.rounds[0];
    expect(r).toMatchObject({ verdict: 'effective', measured: 2, improved: 1, worse: 0 });
    expect(r.effects[0]).toMatchObject({ before: 500, after: 250, afterAt: 3, crossed: 'in' });
    expect(r.effects[0].delta).toBeCloseTo(-0.5);
    const mixed = buildPerfOverview('p', [snap(1, 2, [m('GET /a', 500), m('GET /b', 100)]), round(2, ['GET /a', 'GET /b']),
      snap(3, 2, [m('GET /a', 250), m('GET /b', 400)])]);
    expect(mixed.rounds[0]).toMatchObject({ verdict: 'mixed', effects: [{}, { crossed: 'out' }] });
  });

  it('登记只接受本项目已有接口', async () => {
    const service = new PerfService(store());
    await service.upload('p', { measurements: [{ method: 'GET', path: '/a', traits: ['single'], p75: 10 }] }, agent);
    await expect(service.addRound('p', { title: '加索引', keys: ['GET /nope'] }, agent)).rejects.toMatchObject({ status: 400 });
    await expect(service.addRound('p', { title: 'x', keys: ['GET /a'] }, agent)).rejects.toMatchObject({ status: 400 });
    const saved = await service.addRound('p', { title: '加索引', change: '给 a 加覆盖索引', keys: ['GET /a', 'GET /a'], branch: 'feat', commitSha: 'ABCDEF1' }, agent);
    expect(saved).toMatchObject({ keys: ['GET /a'], commitSha: 'abcdef1', actor: { label: '采集智能体' } });
    expect((await service.overview('p')).rounds).toHaveLength(1);
  });
});

describe('持续监控', () => {
  it('到期才复测默认分支，记为 L4；没有预览时记下原因一小时后再试', async () => {
    let now = 1_000_000;
    const service = new PerfService(store(), async () => ({ status: 200 }), () => now);
    await service.upload('p', { measurements: [{ method: 'GET', path: '/a', traits: ['single'], p75: 10 }] }, agent);
    await expect(service.setMonitor('p', { enabled: true, intervalHours: 5 }, human)).rejects.toMatchObject({ status: 400 });
    const deps = { projects: () => ['p', 'q'], target: (): ReturnType<Parameters<PerfService['monitorTick']>[0]['target']> => ({ ...target, branch: 'main', isDefault: true }) };
    expect(await service.monitorTick(deps)).toBeUndefined();
    await service.setMonitor('p', { enabled: true, intervalHours: 6 }, human);
    expect(await service.monitorTick(deps)).toBe('p');
    await settle(service, 'p');
    const view = await service.overview('p');
    expect(view.snapshots.at(-1)).toMatchObject({ level: 4, label: '持续监控 · main', actor: 'CDS 定时监控' });
    expect(view.monitor).toMatchObject({ enabled: true, intervalHours: 6 });
    now += 3_600_000;
    expect(await service.monitorTick(deps)).toBeUndefined();
    expect(await service.monitorStatus('p')).toMatchObject({ nextAt: now - 3_600_000 + 6 * 3_600_000 });
    now += 6 * 3_600_000;
    const broken = { ...deps, target: () => ({ error: '分支 main 当前未运行，部署完成后再复测' }) };
    expect(await service.monitorTick(broken)).toBe('p');
    expect(await service.monitorStatus('p')).toMatchObject({ skipped: { at: now, reason: '分支 main 当前未运行，部署完成后再复测' } });
    expect(await service.monitorTick(broken)).toBeUndefined();
    now += 3_600_001;
    expect(await service.monitorTick(deps)).toBe('p');
    await settle(service, 'p');
    expect(await service.monitorStatus('p')).not.toHaveProperty('skipped');
    const ranAt = (await service.monitorStatus('p'))!.lastRunAt!;
    await service.setMonitor('p', { enabled: true, intervalHours: 12 }, human);
    expect(await service.monitorStatus('p')).toMatchObject({ lastRunAt: ranAt, nextAt: ranAt + 12 * 3_600_000 });
    await service.setMonitor('p', { enabled: false }, human);
    expect(await service.monitorStatus('p')).toBeUndefined();
  });
});

describe('路由', () => {
  async function serve(access: PerfAccess | null) {
    const service = new PerfService(store(), async () => ({ status: 200 }));
    const app = express();
    app.use('/api', createPerfRouter({
      service, resolveAccess: () => access, listProjects: () => access ? [{ id: 'p', name: '项目 P' }] : [],
      listTargets: () => [{ branch: 'feat', isDefault: false }],
      resolveTarget: (_p, branch) => branch === 'feat' ? target : { error: `没有找到分支 ${branch}` },
    }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    return { base, close: () => new Promise(r => server.close(r)) };
  }
  const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('智能体可上传与复测，不能裁决；无权限读不到项目', async () => {
    const s = await serve({ ...agent, permissions: ['read', 'write'] });
    try {
      expect((await post(`${s.base}/projects/p/perf/snapshots`, { measurements: [{ method: 'GET', path: '/a', traits: ['single'], p75: 10 }] })).status).toBe(201);
      const view = await (await fetch(`${s.base}/projects/p/perf`)).json();
      expect(view).toMatchObject({ permissions: ['read', 'write'], targets: [{ branch: 'feat' }], job: null, monitorStatus: null, rounds: [] });
      const ruling = await post(`${s.base}/projects/p/perf/rulings`, { key: 'GET /a', category: 'list', reason: '数组' });
      expect(ruling.status).toBe(403);
      expect((await fetch(`${s.base}/projects/p/perf/monitor`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"enabled":true}' })).status).toBe(403);
      expect((await post(`${s.base}/projects/p/perf/rounds`, { title: '加索引', keys: ['GET /a'] })).status).toBe(201);
      expect((await post(`${s.base}/projects/p/perf/remeasure`, { branch: 'nope' })).status).toBe(400);
      expect((await post(`${s.base}/projects/p/perf/remeasure`, { branch: 'feat' })).status).toBe(202);
      expect((await (await fetch(`${s.base}/perf/platform`)).json()).projects[0]).toMatchObject({ name: '项目 P', endpoints: 1 });
    } finally { await s.close(); }
    const denied = await serve(null);
    try { expect((await fetch(`${denied.base}/projects/p/perf`)).status).toBe(404); } finally { await denied.close(); }
  });

  it('成员裁决写入记录，理由必填', async () => {
    const s = await serve({ ...human, permissions: ['read', 'write', 'approve'] });
    try {
      await post(`${s.base}/projects/p/perf/snapshots`, { measurements: [{ method: 'GET', path: '/a', traits: ['collection'], category: 'detail', p75: 10 }] });
      expect((await post(`${s.base}/projects/p/perf/rulings`, { key: 'GET /a', category: 'list', reason: '' })).status).toBe(400);
      expect((await post(`${s.base}/projects/p/perf/rulings`, { key: 'GET /a', category: 'list', reason: '返回分页数组' })).status).toBe(201);
      const view = await (await fetch(`${s.base}/projects/p/perf`)).json();
      expect(view.endpoints[0]).toMatchObject({ category: 'list', ruled: true });
      expect(view.rulings[0]).toMatchObject({ reason: '返回分页数组', actor: { label: '张三' } });
    } finally { await s.close(); }
  });
});

describe('接线', () => {
  it('服务挂载、标签齐全', () => {
    const source = readFileSync(join(__dirname, '../../src/server.ts'), 'utf8');
    expect(source).toMatch(/app\.use\('\/api', createPerfRouter\(/);
    expect(source).toContain("'cds_perf_events'");
    for (const [m, p] of [['GET', '/projects/x/perf'], ['POST', '/projects/x/perf/snapshots'], ['POST', '/projects/x/perf/rulings'],
      ['GET', '/projects/x/perf/remeasure'], ['POST', '/projects/x/perf/remeasure'], ['POST', '/projects/x/perf/remeasure/cancel'], ['GET', '/perf/platform'],
      ['POST', '/projects/x/perf/rounds'], ['PUT', '/projects/x/perf/monitor']]) {
      expect(resolveApiLabel(m, p)).not.toMatch(/perf/);
    }
    // 监控定时器与页面实测必须真的接进服务，删掉其一这里会红。
    expect(source).toMatch(/perfService\.startMonitor\(/);
    expect(source).toMatch(/createPerfPageProbe\(process\.env\.CDS_DESIGN_BROWSER_EXECUTABLE\)/);
  });
});

describe('复测没测到的原因', () => {
  it('没配登录头时叫人去配；配了还被拒时说清是过期还是权限不够', () => {
    expect(probeFailureReason(401, false)).toContain('请在项目环境变量配置 CDS_PERF_PROBE_HEADER');
    expect(probeFailureReason(403, false)).toContain('请在项目环境变量配置 CDS_PERF_PROBE_HEADER');
    expect(probeFailureReason(401, true)).toContain('可能已过期');
    expect(probeFailureReason(403, true)).toContain('没有这个接口的权限');
    expect(probeFailureReason(403, true)).not.toContain('请在项目环境变量配置');
    expect(probeFailureReason(0, true)).toBe('请求超时或无法连接');
    expect(probeFailureReason(404, true)).toBe('多数请求返回 HTTP 404');
  });
});
