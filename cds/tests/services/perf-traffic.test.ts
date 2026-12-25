import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PerfService, type PerfCommit } from '../../src/services/perf.js';
import { isCdsOwnRequest, isIdSegment, summarizeTraffic, trafficEndpoint, type TrafficRecord } from '../../src/services/perf-traffic.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function store() {
  const dir = mkdtempSync(join(tmpdir(), 'perf-traffic-'));
  dirs.push(dir);
  return new FileProjectRevisionStore<PerfCommit>(dir);
}
const rec = (method: string, path: string, durationMs: number, extra: Partial<TrafficRecord> = {}): TrafficRecord =>
  ({ layer: 'forwarder', method, path, status: 200, durationMs, requestKind: 'user-traffic', ...extra });
const many = (n: number, f: (i: number) => TrafficRecord) => Array.from({ length: n }, (_, i) => f(i));

describe('真实访问：请求归到接口', () => {
  it('编号段换成 :id，查询串丢掉，按路径推断特征', () => {
    expect(trafficEndpoint('get', '/api/defects/6750c2a9e1b4f80012ab34cd?token=secret')).toEqual({ key: 'GET /api/defects/:id', method: 'GET', path: '/api/defects/:id', traits: ['single'] });
    expect(trafficEndpoint('GET', '/api/defects')?.traits).toEqual(['collection']);
    expect(trafficEndpoint('GET', '/api/defects?keyword=登录')?.traits).toEqual(['keyword']);
    expect(trafficEndpoint('POST', '/api/v1/auth/login')?.traits).toEqual(['auth']);
    expect(trafficEndpoint('POST', '/api/defects')?.traits).toEqual([]);
    expect(trafficEndpoint('GET', '/api/users/123/files/550e8400-e29b-41d4-a716-446655440000')?.path).toBe('/api/users/:id/files/:id');
  });
  it('静态资源、页面文档、长连接和 CDS 自己的路径不收', () => {
    for (const path of ['/', '/login', '/assets/index-abc.js', '/api/logo.png', '/api/events/stream', '/_cds/api/branches', '/api/x?y=1'.replace('/api/x', '/static/x')]) {
      expect(trafficEndpoint('GET', path)).toBeNull();
    }
    expect(trafficEndpoint('OPTIONS', '/api/defects')).toBeNull();
  });
  it('普通单词不当作编号', () => {
    expect(isIdSegment('me')).toBe(false);
    expect(isIdSegment('workflow-agent')).toBe(false);
    expect(isIdSegment('document-store')).toBe(false);
    expect(isIdSegment('42')).toBe(true);
    expect(isIdSegment('aB3dE5fG7hJ9kL1m')).toBe(true);
  });
  it('CDS 复测、页面实测和存活探测不算真实访问', () => {
    expect(isCdsOwnRequest({ requestKind: 'user-traffic', request: { headers: { 'user-agent': 'cds-perf/1' } } })).toBe(true);
    expect(isCdsOwnRequest({ requestKind: 'user-traffic', request: { headers: { 'x-cds-perf': '1', 'user-agent': 'Mozilla/5.0 Chrome/141' } } })).toBe(true);
    expect(isCdsOwnRequest({ requestKind: 'polling' })).toBe(true);
    expect(isCdsOwnRequest({ requestKind: 'user-traffic', request: { headers: { 'user-agent': 'Mozilla/5.0 Chrome/141' } } })).toBe(false);
  });
});

describe('真实访问：汇成测量', () => {
  it('按接口取分位数，失败只记次数，样本不够不计入', () => {
    const records = [
      ...many(20, i => rec('GET', `/api/defects/${1000 + i}`, 100 + i * 10)),
      rec('GET', '/api/defects/1', 0, { status: 500 }),
      ...many(4, () => rec('GET', '/api/rare', 50)),
      ...many(3, () => rec('GET', '/api/broken', 10, { status: 502 })),
      ...many(30, () => rec('GET', '/api/defects/1', 5, { request: { headers: { 'user-agent': 'cds-perf/1' } } })),
      ...many(6, () => rec('GET', '/assets/app.js', 5)),
    ];
    const s = summarizeTraffic(records, 24);
    expect(s.measurements).toHaveLength(1);
    const m = s.measurements[0];
    expect(m).toMatchObject({ key: 'GET /api/defects/:id', n: 20, p50: 190, p75: 240, p95: 280, failed: 1, traits: ['single'] });
    expect(m.note).toContain('近 24 小时真实访问');
    // 稀有接口与全部失败的接口都不下结论
    expect(s.sparse).toBe(2);
    expect(s.ignored).toBe(36);
  });
  it('两层转发都有记录时只取记录多的那一层，不重复计数', () => {
    const records = [...many(8, () => rec('GET', '/api/a', 100)), ...many(5, () => rec('GET', '/api/a', 90, { layer: 'master-proxy' })), rec('GET', '/api/a', 1, { layer: 'master' })];
    const s = summarizeTraffic(records, 24);
    expect(s.measurements[0].n).toBe(8);
  });
  it('套得上已登记的路径模板时记到原接口上，字面段多的模板优先', () => {
    const known = [{ method: 'GET', path: '/api/stores/:storeId/docs' }, { method: 'GET', path: '/api/users/{id}' }, { method: 'GET', path: '/api/users/me' }];
    const records = [...many(5, i => rec('GET', `/api/stores/s${i}/docs`, 100)), ...many(5, () => rec('GET', '/api/users/me', 40)), ...many(5, () => rec('GET', '/api/users/42', 60))];
    const keys = summarizeTraffic(records, 24, known).measurements.map(m => [m.key, m.traits]);
    expect(keys).toEqual(expect.arrayContaining([['GET /api/stores/:storeId/docs', []], ['GET /api/users/me', []], ['GET /api/users/{id}', []]]));
  });
});

describe('真实访问：默认就有的 L4 快照', () => {
  const traffic = (records: TrafficRecord[], since: Date[] = []) => ({ branch: 'main', read: async (s: Date) => { since.push(s); return records; } });

  it('汇成 L4 快照计入达标率，不覆盖智能体给的分类', async () => {
    let now = 1_000_000_000;
    const service = new PerfService(store(), undefined, () => now);
    await service.upload('p1', { measurements: [{ method: 'GET', path: '/api/defects/:defectId', traits: ['single'], category: 'detail', p75: 300 }] }, { kind: 'agent', id: 'k', label: '智能体' });
    const records = [...many(10, () => rec('GET', '/api/defects/77', 2600)), ...many(10, () => rec('POST', '/api/defects', 400))];
    expect(await service.observeTraffic('p1', traffic(records))).toHaveProperty('snapshotId');
    const view = await service.overview('p1');
    const snap = view.snapshots.at(-1)!;
    expect(snap).toMatchObject({ level: 4, source: 'traffic', actor: 'CDS 真实访问', branch: 'main', window: { from: now - 24 * 3_600_000, to: now } });
    const detail = view.endpoints.find(e => e.key === 'GET /api/defects/:defectId')!;
    expect(detail).toMatchObject({ status: 'over', level: 4, category: 'detail', current: { p75: 2600, level: 4 } });
    expect(detail.claim).toBeUndefined();
    // 智能体没登记的接口由真实访问补进来
    expect(view.endpoints.find(e => e.key === 'POST /api/defects')).toMatchObject({ category: 'submit', status: 'ok', level: 4 });
    // 真实访问不是 CDS 复测：最近一次复测的结果不受影响，持续监控也不把它当作上一轮
    expect(detail.lastCdsRun).toBeUndefined();
    expect(await service.monitorStatus('p1')).toBeUndefined();

    // 24 小时内不重复汇总；到期后窗口从上一份的结束处接着算
    expect(await service.trafficTick({ projects: () => ['p1'], source: () => traffic(records) })).toEqual([]);
    now += 24 * 3_600_000;
    const since: Date[] = [];
    expect(await service.trafficTick({ projects: () => ['p1'], source: () => traffic(records, since) })).toEqual(['p1']);
    expect(since[0].getTime()).toBe(now - 24 * 3_600_000);
  });

  it('访问太少或没有默认分支时不写快照，把原因留给页面', async () => {
    let now = 5_000_000_000;
    const service = new PerfService(store(), undefined, () => now);
    expect(await service.observeTraffic('p1', traffic(many(3, () => rec('GET', '/api/a', 10))))).toEqual({ reason: expect.stringContaining('访问太少（记录到 3 次）') });
    let st = await service.trafficStatus('p1');
    expect(st.skipped?.reason).toContain('访问太少');
    expect(st.nextAt).toBe(now + 3_600_000);
    expect((await service.overview('p1')).snapshots).toHaveLength(0);
    // 一小时内不再重试
    expect(await service.trafficTick({ projects: () => ['p1'], source: () => ({ error: '不该被调用' }) })).toEqual([]);
    now += 3_600_000;
    await service.trafficTick({ projects: () => ['p1'], source: () => ({ error: '项目还没有默认分支' }) });
    st = await service.trafficStatus('p1');
    expect(st.skipped?.reason).toBe('项目还没有默认分支');
  });

  it('优化登记之后，整段窗口都在登记之后的真实访问才算「登记之后」', async () => {
    let now = 9_000_000_000;
    const service = new PerfService(store(), undefined, () => now);
    const slow = many(10, () => rec('GET', '/api/a', 900));
    await service.observeTraffic('p1', traffic(slow));
    now += 1_000;
    await service.addRound('p1', { title: '加索引', change: '给 a 加索引', keys: ['GET /api/a'], branch: 'main' }, { kind: 'agent', id: 'k', label: '智能体' });
    now += 3_600_000;
    // 第二天的汇总：窗口从上一份结束（登记之前）开始，混着改之前的请求，不能用来判定
    now += 23 * 3_600_000;
    await service.observeTraffic('p1', traffic(many(10, () => rec('GET', '/api/a', 100))));
    expect((await service.overview('p1')).rounds[0].verdict).toBe('pending');
    now += 24 * 3_600_000;
    await service.observeTraffic('p1', traffic(many(10, () => rec('GET', '/api/a', 100))));
    const round = (await service.overview('p1')).rounds[0];
    expect(round).toMatchObject({ verdict: 'effective', effects: [{ key: 'GET /api/a', before: 900, after: 100 }] });
  });
});

describe('接线', () => {
  it('服务端启动真实访问汇总，读的是默认分支的转发日志', () => {
    const server = readFileSync(join(__dirname, '../../src/server.ts'), 'utf8');
    expect(server).toMatch(/perfService\.startTrafficObserver\(/);
    expect(server).toMatch(/findPerfSamples/);
    const route = readFileSync(join(__dirname, '../../src/routes/perf.ts'), 'utf8');
    expect(route).toMatch(/trafficStatus: await deps\.service\.trafficStatus\(/);
  });
});
