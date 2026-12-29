import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { HttpLogStore, type HttpLogSink } from '../../src/services/http-log-store.js';
import * as selfCheck from '../../src/services/self-check.js';
import { buildSelfCheck, readHttpSelfCheckStats, type SelfCheckDeps } from '../../src/services/self-check.js';

const now = Date.parse('2026-10-15T09:00:00Z');
async function actualProductionReader(store: HttpLogSink & { init(): Promise<void> }, diagnostics = {
  serverEventLogStoreFromEnv: () => ({ init: async () => {} }),
  agentActivityStoreFromEnv: async () => {},
}) {
  const source = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  let initializationStart = -1, initializationEnd = -1, reader = '';
  const visit = (node: ts.Node): void => {
    if (ts.isVariableStatement(node)) {
      const names = node.declarationList.declarations.map(d => d.name.getText(file));
      if (names.includes('activeHttpLogStore')) initializationStart = node.getStart(file);
      if (names.includes('offHostAuditConfig')) initializationEnd = node.getStart(file);
    }
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'selfCheckDeps' && node.initializer
      && ts.isObjectLiteralExpression(node.initializer)) {
      const property = node.initializer.properties.find(p => p.name?.getText(file) === 'httpStats');
      if (property && ts.isPropertyAssignment(property)) reader = property.initializer.getText(file);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(initializationStart).toBeGreaterThan(0); expect(initializationEnd).toBeGreaterThan(initializationStart); expect(reader).not.toBe('');
  const context = { ...selfCheck, ...diagnostics, httpLogStoreFromEnv: () => store, performance, logStartupStage: () => {},
    console: { log: () => {}, warn: () => {} }, factory: null as unknown };
  const actualInitialization = source.slice(initializationStart, initializationEnd);
  vm.runInNewContext(ts.transpileModule(`factory = (async () => { ${actualInitialization}\nreturn (${reader}); })();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return await context.factory as SelfCheckDeps['httpStats'];
}

function doc(httpStats: SelfCheckDeps['httpStats']) {
  return buildSelfCheck({ now: () => now, deploymentRuns: () => [], unresolvedWebhookDispatches: () => 0,
    webhookDeliveries: () => [], buildGate: () => ({ active: 0, queued: 0, max: 2, waiters: [] }),
    cycleHealth: () => ({ sinceLastCycleMs: 0, stale: false, running: false, watchdogResets: 0 }),
    processStartedAt: () => now - 3600000, diskUsage: () => ({ totalBytes: 100, freeBytes: 90 }),
    dockerPing: async () => ({ ok: true, ms: 1 }), httpStats, liveAlarmChannels: () => 1,
    selfStatus: () => ({ ready: true, bundleStale: false, headSha: 'fixed', currentBranch: 'main' }), storeBackend: () => 'mongo-split' });
}

it('实际初始化失败后保留未知，真实未初始化空日志类不能被生产接线当作零失败', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://127.0.0.1:1' });
  vi.spyOn(store, 'init').mockRejectedValue(new Error('owned fixture initialization refused'));
  const read = vi.spyOn(store, 'findRecent');
  try {
    const result = await doc(await actualProductionReader(store));
    expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'warn', observedValue: null });
    expect(result.checks['api.requests-30m']).toMatchObject({ status: 'warn', observedValue: null });
    expect(read).not.toHaveBeenCalled();
  } finally { await store.close(); }
});

it('实际初始化成功且查询可读的空结果才显示零失败', async () => {
  const read = vi.fn(async () => []), store = { init: async () => {}, record: () => {}, findRecent: read };
  const result = await doc(await actualProductionReader(store));
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'pass', observedValue: 0 });
  expect(read).toHaveBeenCalledTimes(2);
});

it('实际生产查询抛错继续显示未知而不补零', async () => {
  const store = { init: async () => {}, record: () => {}, findRecent: async () => { throw new Error('owned fixture read failed'); } };
  const result = await doc(await actualProductionReader(store));
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'warn', observedValue: null });
});

function directHelperDoc(store: HttpLogSink, initialized: boolean) {
  const deps: SelfCheckDeps = { now: () => now, deploymentRuns: () => [], unresolvedWebhookDispatches: () => 0,
    webhookDeliveries: () => [], buildGate: () => ({ active: 0, queued: 0, max: 2, waiters: [] }),
    cycleHealth: () => ({ sinceLastCycleMs: 0, stale: false, running: false, watchdogResets: 0 }),
    processStartedAt: () => now - 3600000, diskUsage: () => ({ totalBytes: 100, freeBytes: 90 }),
    dockerPing: async () => ({ ok: true, ms: 1 }),
    httpStats: since => readHttpSelfCheckStats(store, initialized, since, now), liveAlarmChannels: () => 1,
    selfStatus: () => ({ ready: true, bundleStale: false, headSha: 'fixed', currentBranch: 'main' }), storeBackend: () => 'mongo-split' };
  return buildSelfCheck(deps);
}

it('真实未初始化日志类的空返回不能被统计链解释为零失败', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://127.0.0.1:1' }); // 构造不连接真实数据库。
  expect(await store.findRecent()).toEqual([]);
  const read = vi.spyOn(store, 'findRecent');
  const result = await directHelperDoc(store, false);
  expect(read).not.toHaveBeenCalled();
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'warn', observedValue: null });
  expect(result.checks['api.requests-30m']).toMatchObject({ status: 'warn', observedValue: null });
  await store.close();
});

it('初始化成功且查询确实可读的空记录才允许零失败', async () => {
  const read = vi.fn(async () => []);
  const result = await directHelperDoc({ record: () => {}, findRecent: read }, true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'pass', observedValue: 0 });
});

it('就绪后查询抛错仍使用原自检未知兜底，不能被补零', async () => {
  const result = await directHelperDoc({ record: () => {}, findRecent: async () => { throw new Error('fixture read failed'); } }, true);
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'warn', observedValue: null });
});

it('index实际注入初始化成功标志和同一受测读取函数', () => {
  const index = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  expect(index).toMatch(/let activeHttpLogStoreReady = false;[\s\S]*?try \{\s*await activeHttpLogStore.init\(\);\s*activeHttpLogStoreReady = true;/);
  expect(index).toContain('httpStats: (sinceMs) => readHttpSelfCheckStats(activeHttpLogStore, activeHttpLogStoreReady, sinceMs)');
});


it('日志和活动存储并行启动，各自失败不覆盖其他存储的就绪状态', async () => {
  const started: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const launch = (name: string) => async () => { started.push(name); await wait; };
  const read = vi.fn(async () => []);
  const pending = actualProductionReader({ init: launch('http'), record: () => {}, findRecent: read }, {
    serverEventLogStoreFromEnv: () => ({ init: async () => {
      await launch('event')();
      throw new Error('fixture: event log unavailable');
    } }),
    agentActivityStoreFromEnv: launch('activity'),
  });
  try {
    expect(started.sort()).toEqual(['activity', 'event', 'http']);
    expect(read).not.toHaveBeenCalled();
  } finally { release(); }
  const result = await doc(await pending);
  expect(result.checks['api.widget-stream-failures-6h']).toMatchObject({ status: 'pass', observedValue: 0 });
});

it('常设巡检只读四个统计字段，两类时间窗、样本上限与原诊断一致，详情仍可读正文', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://unused' });
  const primary = [
    { method: 'GET', path: '/api/branches?q=a', status: 200, durationMs: 45 },
    { method: 'POST', path: '/api/branches', status: 503, durationMs: 650 },
    { method: 'GET', path: '/api/branches', status: 200, durationMs: 110 },
  ];
  const streams = ['/_cds/api/branches/stream?id=1', '/_cds/api/activity-stream', '/_cds/api/activity-stream-extra'];
  const cursor = {
    limit: vi.fn().mockReturnThis(), sort: vi.fn().mockReturnThis(), project: vi.fn().mockReturnThis(),
    toArray: vi.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(streams.map(path => ({ path })))
      .mockResolvedValueOnce([{ response: { bodyPreview: 'fixture' } }]),
  };
  const find = vi.fn().mockReturnValue(cursor);
  Object.assign(store, { collection: { find } });
  const since = now - 30 * 60_000;
  expect(await readHttpSelfCheckStats(store, true, since, now)).toEqual({
    requests: 3, serverErrors: 1, branchesP95Ms: 110, branchesRequests: 2, widgetStreamFailures: 2,
  });
  expect(find.mock.calls[0][0]).toMatchObject({ layer: 'master', ts: { $gte: new Date(since) } });
  expect(find.mock.calls[1][0]).toMatchObject({
    layer: 'forwarder', status: { $gte: 500 }, ts: { $gte: new Date(now - 6 * 60 * 60_000) },
  });
  expect(cursor.limit.mock.calls).toEqual([[5000], [5000]]);
  expect(cursor.sort.mock.calls).toEqual([[{ ts: -1 }], [{ ts: -1 }]]);
  const fields = { _id: 0, method: 1, path: 1, status: 1, durationMs: 1 };
  expect(cursor.project.mock.calls).toEqual([[fields], [fields]]);
  expect(await store.findRecent()).toEqual([{ response: { bodyPreview: 'fixture' } }]);
  expect(cursor.project).toHaveBeenCalledTimes(2);
});

it('巡检读取失败时保留未知，不退回全文读取，也不把断开的库当成空集', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://unused' });
  const full = vi.spyOn(store, 'findRecent');
  expect((await directHelperDoc(store, true)).checks['api.requests-30m']).toMatchObject({ status: 'warn', observedValue: null });
  expect(full).not.toHaveBeenCalled();
});

it('主控巡检在数据库端合计最近窗口，原始时长仍按原规则计算，恢复流另查六小时', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://unused' });
  const durations = [3, 9, 0.2, NaN, Infinity, 17.75, 5, 6, 12, 46];
  const aggregate = vi.fn((_pipeline: unknown[], _options: unknown) => ({
    toArray: async () => [{ requests: 3700, serverErrors: 8, durations }],
  }));
  const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), project: vi.fn().mockReturnThis(),
    toArray: async () => [{ path: '/_cds/api/branches/stream?t=service' }, { path: '/_cds/api/branches/stream-other' }] };
  const find = vi.fn((_filter: unknown) => cursor);
  Object.assign(store, { collection: { aggregate, find } });
  const now = Date.UTC(2026, 11, 23);
  const since = now - 30 * 60_000;
  const stats = await readHttpSelfCheckStats(store, true, since, now);
  expect(stats).toEqual({ requests: 3700, serverErrors: 8, branchesP95Ms: 46, branchesRequests: 8, widgetStreamFailures: 1 });
  expect(aggregate).toHaveBeenCalledTimes(1);
  const [pipeline, options] = aggregate.mock.calls[0];
  expect(pipeline.slice(0, 3)).toEqual([
    { $match: { layer: 'master', ts: { $gte: new Date(since) } } },
    { $sort: { ts: -1 } }, { $limit: 5000 },
  ]);
  expect(options).toMatchObject({ allowDiskUse: false, maxTimeMS: 1800 });
  expect(JSON.stringify(pipeline)).toContain('$convert');
  expect(JSON.stringify(pipeline)).toContain('$indexOfBytes');
  expect(JSON.stringify(pipeline)).not.toMatch(/bodyPreview|requestId|headers|\$\$ROOT/);
  expect(find).toHaveBeenCalledTimes(1);
  expect(find.mock.calls[0][0]).toMatchObject({
    layer: 'forwarder', status: { $gte: 500 }, ts: { $gte: new Date(now - 6 * 60 * 60_000) },
  });
  expect(cursor.limit).toHaveBeenCalledWith(5000);
  expect(cursor.project).toHaveBeenCalledWith({ _id: 0, method: 1, path: 1, status: 1, durationMs: 1 });
});

it('聚合超时、缺字段、错误类型或计数越界时报告未知，不追加扫描也不假报健康', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://unused' });
  const ok = { requests: 2, serverErrors: 0, durations: [21] };
  const find = vi.fn(() => { throw Error('no additional query'); });
  for (const reply of [
    null, [{}], [ok, ok], [{ ...ok, requests: 5001 }], [{ ...ok, requests: 0 }], [{ ...ok, serverErrors: 3 }],
    [{ ...ok, durations: [1,2,3] }], [{ ...ok, durations: ['2'] }], [{ ...ok, durations: undefined }],
  ]) {
    const aggregate = vi.fn(() => ({ toArray: async () => {
      if (!reply) throw new Error('fixture: deadline');
      return reply;
    } }));
    Object.assign(store, { collection: { aggregate, find } });
    expect((await directHelperDoc(store, true)).checks['api.requests-30m']).toMatchObject({ status: 'warn', observedValue: null });
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(find).not.toHaveBeenCalled();
  }
});

it('聚合确实返回空集时照常检查恢复流，不把空的摘要视为通信错误', async () => {
  const store = new HttpLogStore({ uri: 'mongodb://unused' });
  const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), project: vi.fn().mockReturnThis(),
    toArray: async () => [] };
  const aggregate = vi.fn(() => ({ toArray: async () => [] }));
  Object.assign(store, { collection: { aggregate, find: () => cursor } });
  expect(await readHttpSelfCheckStats(store, true, 1)).toEqual({
    requests: 0, serverErrors: 0, branchesP95Ms: null, branchesRequests: 0, widgetStreamFailures: 0,
  });
  expect(aggregate).toHaveBeenCalledTimes(1);
});
