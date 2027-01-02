import { describe, expect, it } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  addStat, bucketOf, curve, defaultStandards, diagnose, emptyStat, judge, normalizePath, meetsGoal, okPercent, parsePageReport, quantile, requestTarget, dayStart,
  type DayReading, type SpeedOverview,
} from '../../src/shared/speed.js';
import { SpeedRecorder } from '../../src/services/speed-recorder.js';
import { MemorySpeedStore } from '../../src/services/speed-store.js';
import { SpeedService } from '../../src/services/speed.js';
import { readMemoryProgress } from '../../src/services/memory-progress.js';
import { createSpeedRouter } from '../../src/routes/speed.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const json = 'application/json; charset=utf-8';
const kindOf = (method: string, path: string, type = json, status = 200) => requestTarget({ method, path, status, type })?.kind;

describe('接口归到哪类标准', () => {
  it('不只认 /api 开头：业务系统自己的路径同样计入', () => {
    expect(requestTarget({ method: 'GET', path: '/health-api/api/user/context?token=abc', status: 200, type: json })).toEqual({ key: 'GET /health-api/api/user/context', kind: 'read', ok: true });
    expect(kindOf('GET', '/StubManage/GetStubHistories', 'application/json')).toBe('read');
    expect(kindOf('POST', '/StubManage/GetStubHistories')).toBe('read');
    expect(kindOf('POST', '/order/pageList')).toBe('read');
    expect(kindOf('POST', '/api/orders')).toBe('write');
    expect(kindOf('POST', '/api/getaway')).toBe('write');
    expect(kindOf('POST', '/health-api/api/auth/refresh')).toBe('login');
    expect(kindOf('GET', '/orders', 'text/html; charset=utf-8')).toBe('doc');
    expect(kindOf('GET', '/api/orders/export')).toBe('heavy');
    expect(kindOf('GET', '/api/report', 'application/pdf')).toBe('heavy');
  });

  it('静态资源、长连接、存活检查、CDS 自己的路径不算接口', () => {
    for (const [path, type] of [['/assets/a.js', 'text/javascript'], ['/version.json', json], ['/health', json], ['/logo.svg', ''], ['/_cds/api/me', json],
      ['/api/events', 'text/event-stream'], ['/runtime-config', 'application/javascript']]) expect(kindOf('GET', path, type), path).toBeUndefined();
    expect(requestTarget({ method: 'GET', path: '/api/a', status: 200, type: json, streaming: true })).toBeNull();
  });

  it('秒回的报错不计入快慢：4xx 丢弃，5xx 只记失败', () => {
    expect(requestTarget({ method: 'GET', path: '/api/a', status: 401, type: json })).toBeNull();
    expect(requestTarget({ method: 'GET', path: '/api/a', status: 502, type: json })?.ok).toBe(false);
  });

  it('编号归成 :id，查询串不留，认不出的路径不要', () => {
    expect(normalizePath('/api/web-pages/66f0c3a1b2c3d4e5f6a7b8c9/revisions/12?x=secret')).toBe('/api/web-pages/:id/revisions/:id');
    expect(normalizePath('/a/%E4%B8%AD')).toBeNull();
    expect(normalizePath('relative')).toBeNull();
  });

  it('浏览器上报的数字越界就丢弃', () => {
    expect(parsePageReport({ path: '/login?a=1', ms: 1234.4, ttfb: 80, kb: 900, reqs: 30 })).toMatchObject({ key: 'PAGE /login', ms: 1234 });
    for (const bad of [null, 'x', { path: '/a', ms: 0, ttfb: 1, kb: 1, reqs: 1 }, { path: '/a', ms: 9e9, ttfb: 1, kb: 1, reqs: 1 }, { path: '/a', ms: 5 }]) expect(parsePageReport(bad)).toBeNull();
  });
});

describe('直方图与结论', () => {
  it('占比显示不会让不足 95% 的项目、类别或某一天跨过目标', () => {
    expect(okPercent({ ok: 0, slow: 0 })).toBeNull();
    expect(meetsGoal(okPercent({ ok: 18, slow: 1 })!)).toBe(false);
    expect(meetsGoal(okPercent({ ok: 19, slow: 1 })!)).toBe(true);
    for (let total = 1; total <= 1000; total++) {
      const threshold = Math.ceil(95 * total / 100);
      for (const ok of [threshold - 1, threshold]) {
        const shown = okPercent({ ok, slow: total - ok })!;
        expect(meetsGoal(shown)).toBe(100 * ok >= total * 95);
        expect(shown === 100).toBe(ok === total);
      }
    }
  });

  const stat = (...ms: number[]) => { const s = emptyStat(); for (const v of ms) { s.n++; const b = bucketOf(v); s.h[b] = (s.h[b] ?? 0) + 1; } return s; };
  it('分位数误差不超过一格（约 8%）', () => {
    const values = Array.from({ length: 200 }, (_, i) => 100 + i * 10);
    const p75 = quantile(stat(...values).h, 0.75);
    expect(Math.abs(p75 - 1600) / 1600).toBeLessThan(0.08);
    const split = addStat(stat(...values.slice(0, 90)), stat(...values.slice(90)));
    expect(quantile(split.h, 0.75)).toBe(p75);
  });

  const names = Array.from({ length: 30 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  const days = (f: (i: number) => number | null): (DayReading | null)[] => names.map((_, i) => { const v = f(i); return v === null ? null : { n: 10, p50: v / 2, p75: v }; });
  const now = (p75: number) => ({ n: 20, p50: p75 / 2, p75, p95: p75 });

  it('一直慢不给日期；中途变慢给出从哪天开始', () => {
    expect(judge(now(900), days(() => 900), names, 500)).toEqual({ state: 'slow', now: now(900) });
    expect(judge(now(900), days(i => i < 20 ? 200 : 900), names, 500)).toMatchObject({ state: 'slow', since: '2026-12-21' });
  });
  it('慢过、现在不慢算改好了，并留下原来的耗时', () => {
    expect(judge(now(200), days(i => i < 20 ? 900 : 200), names, 500)).toMatchObject({ state: 'fixed', was: 900, since: '2026-12-21' });
  });
  it('当天刚改好：最近 20 次快了就算，不等当天平均被拉下来', () => {
    expect(judge(now(200), days(() => 900), names, 500)).toMatchObject({ state: 'fixed', was: 900, since: '2026-12-30' });
  });
  it('不到 5 次不下结论；7 天没人访问就不再列出', () => {
    expect(judge(null, names.map((_, i) => i === 29 ? { n: 3, p50: 1, p75: 9000 } : null), names, 500)?.state).toBe('few');
    expect(judge(null, days(i => i < 10 ? 900 : null), names, 500)).toBeNull();
  });
  it('曲线：没人访问的日子沿用结论，最后一点和列表一致，有慢的就不会显示 100%', () => {
    const c = curve([{ std: 500, days: days(i => i === 0 ? 900 : i === 3 ? 200 : null), state: 'ok' }], names);
    expect(c.slice(0, 5).map(okPercent)).toEqual([0, 0, 0, 100, 100]);
    expect(okPercent(c[15])).toBeNull();
    expect(okPercent(c[29])).toBe(100);
    expect(okPercent({ ok: 999, slow: 1 })).toBe(99);
  });
  it('建议分得清「一直慢」「时快时慢」「返回太大」', () => {
    const item = { projectId: 'p', key: 'GET /a', kind: 'read' as const, std: 500, state: 'slow' as const };
    const facts = (p50: number, bytes: number) => diagnose({ item: { ...item, now: { n: 20, p50, p75: 1800, p95: 3000 } }, stat: { ...emptyStat(), n: 20, bytes }, branches: [] }).map(f => f.fact).join('|');
    expect(facts(900, 0)).toContain('一半以上');
    expect(facts(100, 0)).toContain('每 4 次有 1 次');
    expect(facts(100, 20 * 3 * 1024 * 1024)).toContain('3.0 MB');
  });
});

describe('从转发记录到页面', () => {
  const T0 = Date.UTC(2026, 11, 20, 4);
  function setup() {
    let t = T0;
    const store = new MemorySpeedStore();
    const branches: ({ id: string; deployedAt?: number } & Record<'projectId' | 'branch' | 'commit', string>)[] = [{ id: 'imp-main', projectId: 'imp', branch: 'main', commit: 'aaaaaaaa1111' }, { id: 'imp-fix', projectId: 'imp', branch: 'fix', commit: 'bbbbbbbb2222' }];
    store.branchInfo = id => branches.find(b => b.id === id);
    const recorder = new SpeedRecorder(store, () => t);
    const service = new SpeedService(store, () => branches, () => t);
    const hit = (path: string, ms: number, n = 6, branchId = 'imp-main', extra = {}) => { for (let i = 0; i < n; i++) recorder.observe({ layer: 'master-proxy', method: 'GET', path, status: 200, durationMs: ms, branchId,
      response: { headers: { 'content-type': json }, bodyBytes: 100 }, ...extra }); };
    return { store, recorder, service, hit, deploy: (id: string, at: number) => { branches.find(b => b.id === id)!.deployedAt = at; }, at: (v: number) => { t = v; } };
  }
  const P = { id: 'imp', name: '标识中台' };

  it('每条都计入、不抽样；CDS 自己的定时访问只计首页', async () => {
    const { store, recorder, hit } = setup();
    hit('/Order/List', 100, 40);
    hit('/', 30, 5, 'imp-main', { status: 401, requestKind: 'polling', request: { headers: { 'user-agent': 'cds-uptime-monitor/1.0' } } });
    hit('/api/poll', 30, 5, 'imp-main', { requestKind: 'polling' });
    hit('/Order/List', 100, 5, '');
    await recorder.flush();
    const day = [...store.docs.values()];
    expect(day.map(d => [d.k, d.n, d.kind, d.p, d.bn])).toEqual([['GET /Order/List', 40, 'read', 'imp', 'main'], ['GET /', 5, 'doc', 'imp', 'main']]);
    await recorder.close();
  });

  it('每个系统、每类标准各有自己的走势，看不到的系统不出现', async () => {
    const s = setup();
    s.hit('/Order/List', 1800); s.hit('/', 20, 6, 'imp-main', { response: { headers: { 'content-type': 'text/html' }, bodyBytes: 100 } }); await s.recorder.flush();
    const o = await s.service.overview([P, { id: 'idle', name: '没人用' }], true);
    expect(o.systems.map(x => [x.id, x.curve.map(okPercent)])).toEqual([['imp', [50]], ['idle', []]]);
    expect(o.systems.map(x => x.visits)).toEqual([12, 0]);
    expect(Object.fromEntries(o.kinds.map(k => [k.kind, k.curve.map(okPercent)]))).toEqual({ read: [0], doc: [100] });
    expect((await s.service.overview([{ id: 'idle', name: '没人用' }], true)).systems.map(x => x.id)).toEqual(['idle']);
    await s.recorder.close();
  });

  it('一个项目有几个网站：声明了入口的各算各的，同名接口不混；没声明的当一个', async () => {
    const s = setup();
    s.hit('/api/list', 100); s.hit('/api/list', 900, 6, 'imp-main', { site: 'llmgw' });
    s.recorder.page('imp-main', { path: '/', ms: 800, ttfb: 1, kb: 1, reqs: 1 }, 'llmgw');
    await s.recorder.flush();
    const two = { ...P, sites: [{ id: 'llmgw', name: '网关' }] };
    const o = await s.service.overview([two], true);
    expect(o.items.map(i => [i.site, i.key, i.state])).toEqual([['llmgw', 'llmgw GET /api/list', 'slow'], [undefined, 'GET /api/list', 'ok']]);
    expect(o.systems.map(x => [x.id, x.name, x.curve.map(okPercent), x.few])).toEqual([['imp', '标识中台', [100], 0], ['imp~llmgw', '网关', [0], 1]]);
    expect((await s.service.detail(two, 'llmgw GET /api/list', true, '')).item.now.p75).toBe(900);
    const report = await s.service.report(two, 'https://cds.test');
    expect(report).toContain('GET /api/list（网站：网关）');
    expect(report).toContain('key=llmgw%20GET%20%2Fapi%2Flist');
    await s.service.setKind('imp', 'llmgw GET /api/list', 'heavy');
    await s.recorder.close();
  });

  it('CDS 自己的接口也记，部署和容器操作不当接口比快慢', async () => {
    const s = setup();
    s.hit('/api/projects', 90, 5, '', { layer: 'master' });
    s.hit('/api/branches/a/deploy', 90_000, 5, '', { layer: 'master', requestKind: 'deploy' });
    await s.recorder.flush();
    expect([...s.store.docs.values()].map(d => [d.b, d.k, d.n])).toEqual([['cds-self-monitor', 'GET /api/projects', 5]]);
    await s.recorder.close();
  });

  it('有接口当天只有报错，不会让整页读不出来', async () => {
    const s = setup();
    s.hit('/api/list', 900);
    s.hit('/api/broken', 900, 3, 'imp-main', { status: 503 });
    await s.recorder.flush();
    const page = await s.service.overview([P], true);
    expect(page.items.map(i => i.key)).toEqual(['GET /api/list']);
    expect(await s.service.report(P, 'https://cds.example.test')).toContain('/api/list');
  });

  it('变慢 → 给出原因 → 改好 → 曲线回升', async () => {
    const s = setup();
    const load = async (day: number, list: number) => { s.at(T0 + day * DAY); s.hit('/Order/List', list); s.hit('/Order/Info', 80); await s.recorder.flush(); };
    await load(0, 200); await load(1, 1800); await load(2, 1800);
    let o = await s.service.overview([P], true);
    expect(o.items.map(i => [i.key, i.state, i.since])).toEqual([['GET /Order/List', 'slow', '2026-12-21'], ['GET /Order/Info', 'ok', undefined]]);
    const d = await s.service.detail(P, 'GET /Order/List', true, 'https://cds.test');
    expect(d.findings[0].fact).toMatch(/12 月 21 日起变慢，之前是 (19|20|21)\d ms，当天运行的是提交 aaaaaaaa/);
    expect(d.brief).toContain('GET /Order/List');
    expect(await s.service.report(P, 'https://cds.test')).not.toContain('/Order/Info');
    s.at(T0 + 2 * DAY + 3 * HOUR); s.hit('/Order/List', 150, 20, 'imp-fix'); await s.recorder.flush();
    s.at(T0 + 2 * DAY + 3 * HOUR + 40_000);
    o = await s.service.overview([P], true);
    expect(o.items.map(i => i.state)).toEqual(['fixed', 'ok']);
    expect(o.items[0].was).toBeGreaterThan(1600);
    expect(o.curve.map(okPercent)).toEqual([100, 50, 100]);
    expect((await s.service.detail(P, 'GET /Order/List', true, '')).branches.map(b => [b.branch, b.p75 > 500])).toEqual([['fix', false], ['main', true]]);
    await s.recorder.close();
  });

  it('同一小时里改快：重新部署后有 5 次新访问就算改好，不等一小时，也不被旧访问拖住', async () => {
    const s = setup();
    const see = async (t: number) => { await s.recorder.flush(); s.at(t); return (await s.service.overview([P], true)).items[0]; };
    s.hit('/Order/List', 900, 300);
    expect((await see(T0 + 60_000)).state).toBe('slow');
    s.deploy('imp-main', T0 + 60_000);
    s.hit('/Order/List', 90, 4);
    expect(await see(T0 + 120_000)).toMatchObject({ state: 'slow', pending: { branch: 'main', seen: 4, at: T0 + 60_000 } });
    expect((await s.service.detail(P, 'GET /Order/List', true, '')).branches[0].fresh).toBe(4);
    s.hit('/Order/List', 90, 1);
    expect(await see(T0 + 180_000)).toMatchObject({ state: 'fixed', now: { n: 5, p75: 90 } });
    expect((await s.service.detail(P, 'GET /Order/List', true, '')).days.at(-1)!.r!.p75).toBe(90);
    // 别的分支还在跑旧代码而且有人用，整体就还是慢；分支对比里能看到这条分支已经快了。
    s.hit('/Order/List', 900, 12, 'imp-fix');
    expect((await see(T0 + 240_000)).state).toBe('slow');
    expect((await s.service.detail(P, 'GET /Order/List', true, '')).branches.map(b => [b.branch, b.p75])).toEqual([['main', 90], ['fix', 900]]);
    await s.recorder.close();
  });

  it('改标准立刻重算历史；改归类只影响这个项目这个接口', async () => {
    const s = setup();
    s.hit('/Order/List', 700); await s.recorder.flush();
    const state = async () => (await s.service.overview([P], true)).items[0].state;
    expect(await state()).toBe('slow');
    await s.service.setStandards({ read: 900 });
    expect(await state()).toBe('ok');
    await s.service.setStandards({ read: 500 });
    await s.service.setKind('imp', 'GET /Order/List', 'heavy');
    expect(await state()).toBe('ok');
    await s.service.setKind('imp', 'GET /Order/List', null);
    expect(await state()).toBe('slow');
    await expect(s.service.setStandards({ read: 1 })).rejects.toThrow('加载数据');
    await expect(s.service.setKind('imp', 'nope', 'read')).rejects.toThrow();
    await s.recorder.close();
  });

  it('页面再多人刷新也只读一次；过去的日子只读一遍；看一个接口只读它自己的行', async () => {
    const s = setup();
    s.hit('/Order/List', 700); s.hit('/Order/Info', 80); await s.recorder.flush();
    await Promise.all(Array.from({ length: 20 }, () => s.service.overview([P], true)));
    const cold = s.store.reads.length;
    expect(cold).toBe(31);
    s.at(T0 + 60_000);
    await Promise.all(Array.from({ length: 20 }, () => s.service.overview([P], true)));
    expect(s.store.reads.length - cold).toBe(2);
    await s.service.detail(P, 'GET /Order/List', true, '');
    expect(s.store.reads.at(-1)).toMatchObject({ keys: ['GET /Order/List'] });
    expect(s.store.reads.length - cold).toBe(3);
    await s.recorder.close();
  });

  it('一行不随访问次数变大，接口数有上限', async () => {
    const s = setup();
    for (let i = 0; i < 20_000; i++) s.hit('/Order/List', 1 + (i * 7919) % 120_000, 1);
    await s.recorder.flush();
    const [doc] = s.store.docs.values();
    expect(doc.n).toBe(20_000);
    expect(doc.last).toHaveLength(20);
    expect(JSON.stringify(doc).length).toBeLessThan(4096);
    const word = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26);
    for (let b = 0; b < 40; b++) { for (let i = 0; i < 450; i++) s.hit(`/scan/${word(i)}`, 10, 1, `br-${b}`); await s.recorder.flush(); }
    expect([...s.store.docs.values()].filter(d => d.b === 'br-0')).toHaveLength(400);
    expect(s.store.docs.size).toBe(10_000);
    await s.recorder.close();
  });

  it('写库失败的数据留到下次，不丢也不重复', async () => {
    const s = setup();
    const write = s.store.write.bind(s.store);
    s.store.write = async () => { throw new Error('down'); };
    s.hit('/a', 100, 5); await s.recorder.flush();
    s.hit('/a', 100, 5); s.store.write = write; await s.recorder.flush();
    expect([...s.store.docs.values()].map(d => d.n)).toEqual([10]);
    await s.recorder.close();
  });

  it('只看得到有权限的项目；智能体不能改归类；非所有者不能改标准', async () => {
    const s = setup();
    s.hit('/Order/List', 700); await s.recorder.flush();
    const app = express();
    app.use('/api', createSpeedRouter({ service: s.service,
      memory:(ids,host,all,period)=>readMemoryProgress(ids,host,all,()=>[],period),
      projects: req => req.get('who') ? [P] : [], canEditStandards: req => req.get('who') === 'owner', host: () => 'https://cds.test',
      access: (req, id) => ({ read: req.get('who') && id === 'imp' ? P : null, write: req.get('who') !== 'agent' }) }));
    const server = createServer(app); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const call = (path: string, who: string, body?: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`,
      { headers: { who, 'content-type': 'application/json' }, ...(body ? { method: 'PUT', body: JSON.stringify(body) } : {}) });
    try {
      expect(((await (await call('/speed', 'agent')).json()) as SpeedOverview).items).toHaveLength(1);
      expect(((await (await call('/speed', '')).json()) as SpeedOverview).items).toHaveLength(0);
      expect((await call('/speed?project=other', 'agent')).status).toBe(404);
      for (const path of ['/speed/memory?period=all','/speed/memory?project=imp&project=other']) {
        expect((await call(path,'owner')).status).toBe(400);
      }
      expect((await call('/speed/memory?project=other','agent')).status).toBe(404);
      expect((await call('/speed/memory','')).status).toBe(404);
      const memory = await call('/speed/memory?project=imp&period=now','member');
      expect(memory.headers.get('Cache-Control')).toContain('no-store');
      expect((await memory.json()).current).not.toHaveProperty('budget');
      expect((await (await call('/speed/memory?project=imp','owner')).json()).current).toHaveProperty('budget');
      expect((await call('/projects/other/speed/report', 'agent')).status).toBe(404);
      expect(await (await call('/projects/imp/speed/report', 'agent')).text()).toContain('/Order/List');
      expect((await call('/projects/imp/speed/kind', 'agent', { key: 'GET /Order/List', kind: 'heavy' })).status).toBe(403);
      expect((await call('/speed/standards', 'member', { read: 900 })).status).toBe(403);
      expect((await call('/speed/standards', 'owner', { read: 900 })).status).toBe(200);
    } finally { server.close(); await s.recorder.close(); }
  });

  it('没有访问日志的 CDS 说明没在记录，而不是显示零个慢', async () => {
    const o = await new SpeedService(new MemorySpeedStore(false), () => []).overview([P], true);
    expect(o).toMatchObject({ recording: false, items: [], standards: defaultStandards() });
  });

  it('一天按北京时间切', () => {
    expect(new Date(dayStart(Date.UTC(2026, 11, 20, 17))).toISOString()).toBe('2026-12-20T16:00:00.000Z');
  });

  it('短随机分享码和 NanoID 会归一成 :id，常规业务路由词不被误伤', () => {
    expect(normalizePath('/s/wp/gL2dWVxI_jel')).toBe('/s/wp/:id');
    expect(normalizePath('/s/wp/NxC7R-rRxyNg')).toBe('/s/wp/:id');
    expect(normalizePath('/share/K9x2mP4q')).toBe('/share/:id');
    for (const keep of ['/StubManage/GetStubHistories', '/order/pageList', '/api/OrderListV2', '/api/oauth2Callback', '/api/sha256Hash', '/api/v2ApiClient']) {
      expect(normalizePath(keep), keep).toBe(keep);
    }
  });

  it('提供项目只读总览、待积累样本、统计周期与结构化筛选报告（含防爆内存上限）', async () => {
    const s = setup();
    s.hit('/Order/List', 1800, 15);
    s.hit('/Order/List', 1800, 5, 'imp-main', { status: 503 });
    s.hit('/Order/New', 120, 2);
    s.hit('/gw/logs', 900, 8, 'imp-main', { site: 'llmgw' });
    await s.recorder.flush();

    const P2 = { ...P, sites: [{ id: 'llmgw', name: 'LLM Gateway' }] };
    const ov = await s.service.overview([P2], true);
    expect(ov.cycle?.verifySamples).toBe(5);
    expect(ov.cycle?.nowSamples).toBe(20);
    expect(ov.pendingSamples?.map(x => [x.key, x.n])).toEqual([['GET /Order/New', 2]]);
    const listItem = ov.items.find(i => i.key === 'GET /Order/List')!;
    expect(listItem.visits30d).toBe(15);
    expect(listItem.errors30d).toBe(5);
    expect(listItem.causeTag).toBe('伴随报错');

    const det = await s.service.detail(P2, 'GET /Order/List', true, 'https://cds.test');
    expect(det.metrics?.visits30d).toBe(15);
    expect(det.metrics?.errors30d).toBe(5);
    expect(det.metrics?.errorRate).toBe(25);
    expect(det.brief).toContain('cdscli speed verify');
    expect(det.brief).toContain('影响了哪些指标');

    const app = express();
    app.use('/api', createSpeedRouter({
      service: s.service,
      projects: () => [P2],
      canEditStandards: () => false,
      host: () => 'https://cds.test',
      access: (_req, id) => ({ read: id === 'imp' ? P2 : null, write: false }),
    }));
    const server = createServer(app);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      const projOv = await (await fetch(`${base}/projects/imp/speed/overview`)).json() as SpeedOverview;
      expect(projOv.items).toHaveLength(2);
      const reportJson = await (await fetch(`${base}/projects/imp/speed/report?format=json&site=llmgw`)).json() as { summary: { slow: number }; cases: { key: string }[] };
      expect(reportJson.summary.slow).toBe(1);
      expect(reportJson.cases.map(c => c.key)).toEqual(['llmgw GET /gw/logs']);
      expect((await fetch(`${base}/projects/imp/speed/report?kind=bogus`)).status).toBe(400);
    } finally {
      server.close();
      await s.recorder.close();
    }
  });
});
