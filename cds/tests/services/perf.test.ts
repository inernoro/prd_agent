import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createPerfRouter, type PerfAccess } from '../../src/routes/perf.js';
import { PerfService, parsePerfProbeHeader, type PerfCommit, type PerfFetch } from '../../src/services/perf.js';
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
    expect(started.skipped.map(s => s.reason)).toEqual(expect.arrayContaining(['缺少带真实参数的 samplePath', '有副作用的请求不自动复测', '页面需浏览器实测']));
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

  it('只接受单个合法的复测请求头', () => {
    expect(parsePerfProbeHeader('Authorization: Bearer x')).toEqual({ Authorization: 'Bearer x' });
    expect(parsePerfProbeHeader('Host: evil')).toEqual({});
    expect(parsePerfProbeHeader('X-A: b\r\nX-B: c')).toEqual({});
    expect(parsePerfProbeHeader(undefined)).toEqual({});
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
      expect(view).toMatchObject({ permissions: ['read', 'write'], targets: [{ branch: 'feat' }], job: null });
      const ruling = await post(`${s.base}/projects/p/perf/rulings`, { key: 'GET /a', category: 'list', reason: '数组' });
      expect(ruling.status).toBe(403);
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
      ['GET', '/projects/x/perf/remeasure'], ['POST', '/projects/x/perf/remeasure'], ['POST', '/projects/x/perf/remeasure/cancel'], ['GET', '/perf/platform']]) {
      expect(resolveApiLabel(m, p)).not.toMatch(/perf/);
    }
  });
});
