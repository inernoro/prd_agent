import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('请求记录无感增量刷新：切换页面免全局加载秒显旧数据，趋势与估算左侧显示更新图标，新增记录动态插入顶部', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/logs' });
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Event',
    'MouseEvent',
    'requestAnimationFrame',
    'getComputedStyle',
    'IntersectionObserver',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  globalThis.requestAnimationFrame = (callback) => callback();
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.scrollTo = () => {};

  const router = await import('react-router-dom');
  globalThis.__incRouter = { ...router.default, ...router };

  const baseRow = {
    appCallerCode: 'prd-agent.chat::chat',
    requestType: 'chat',
    platformId: 'plat-openai',
    status: 'succeeded',
    statusCode: 200,
    model: 'gpt-4o',
    provider: 'OpenAI',
    operation: 'invoke',
    upstreamCallCount: 1,
    providerAttempts: [],
  };
  const t0 = Date.now() - 5 * 60_000;
  globalThis.__inc = {
    holdLogs: false,
    pendingLogsResolvers: [],
    rows: [
      { ...baseRow, id: 'log-2', requestId: 'req-2', startedAt: new Date(t0 + 2_000).toISOString() },
      { ...baseRow, id: 'log-1', requestId: 'req-1', startedAt: new Date(t0 + 1_000).toISOString() },
    ],
  };

  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((match) => match[1]);
  const server = await createServer({
    root: process.env.W2_TEST_ROOT || fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: path.join(os.tmpdir(), `llmgw-vite-log-inc-${process.pid}`),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [
      {
        name: 'incremental-logs-api',
        enforce: 'pre',
        resolveId(id) {
          if (id === 'react-router-dom') return '\0inc-router';
        },
        load(id) {
          if (id === '\0inc-router') {
            return Object.keys(globalThis.__incRouter)
              .filter((name) => name !== 'default')
              .map((name) => `export const ${name}=globalThis.__incRouter.${name};`)
              .join('\n');
          }
          if (id.endsWith('/src/lib/api.ts')) {
            return apiNames
              .map((name) => {
                if (name === 'getStoredTenant') {
                  return 'export function getStoredTenant() { return { id: "tenant-inc-test" }; }';
                }
                if (name === 'getLogs') {
                  return `export async function getLogs() {
                    const payload = { success: true, data: { items: [...globalThis.__inc.rows], total: globalThis.__inc.rows.length } };
                    if (globalThis.__inc.holdLogs) {
                      return new Promise((resolve) => globalThis.__inc.pendingLogsResolvers.push(() => resolve(payload)));
                    }
                    return payload;
                  }`;
                }
                if (name === 'getLogsSummary') {
                  return 'export async function getLogsSummary() { return { success: true, data: { totalCalls: globalThis.__inc.rows.length, succeeded: globalThis.__inc.rows.length, failed: 0, totalInputTokens: 120, totalOutputTokens: 80, totalCostUsd: 0.012 } }; }';
                }
                if (name === 'getLogsTimeseries') {
                  return 'export async function getLogsTimeseries() { return { success: true, data: { points: [{ bucket: "2026-12-23T00:00:00Z", total: 2, failed: 0 }] } }; }';
                }
                return `export async function ${name}() { return { success: true, data: { items: [], statuses: ['succeeded', 'failed'], models: ['gpt-4o'] } }; }`;
              })
              .join('\n');
          }
        },
      },
    ],
  });

  let root;
  try {
    const { mergeTopLogRows, clearLogListResume } = await server.ssrLoadModule('/src/lib/logListResume.ts');
    clearLogListResume();

    // 1. 纯函数断言：动态顶部插入、原位状态更新、无变化引用保持
    const unchanged = mergeTopLogRows(globalThis.__inc.rows, [...globalThis.__inc.rows], 30);
    assert.equal(unchanged.rows, globalThis.__inc.rows, '无新增且内容未变时保持原数组引用');
    assert.equal(unchanged.prependedCount, 0);

    const prepended = mergeTopLogRows(
      globalThis.__inc.rows,
      [
        { ...baseRow, id: 'log-3', requestId: 'req-3', startedAt: new Date(t0 + 3_000).toISOString() },
        { ...baseRow, id: 'log-2', requestId: 'req-2', status: 'failed', startedAt: new Date(t0 + 2_000).toISOString() },
        { ...baseRow, id: 'log-1', requestId: 'req-1', startedAt: new Date(t0 + 1_000).toISOString() },
      ],
      30,
    );
    assert.equal(prepended.prependedCount, 1);
    assert.deepEqual(
      prepended.rows.map((r) => r.id),
      ['log-3', 'log-2', 'log-1'],
      '新记录插入顶部且保留仍匹配筛选的记录',
    );
    assert.equal(prepended.rows[1].status, 'failed', '重叠行状态原位刷新');

    // 当首屏不足一整页且旧行因状态或时间窗口变化离开结果集时，过期行必须被剔除，同时在跨页交集场景保留窗口内历史页
    const droppedStale = mergeTopLogRows(
      prepended.rows,
      [
        { ...baseRow, id: 'log-3', requestId: 'req-3', startedAt: new Date(t0 + 3_000).toISOString() },
        { ...baseRow, id: 'log-1', requestId: 'req-1', startedAt: new Date(t0 + 1_000).toISOString() },
      ],
      30,
      { total: 2 },
    );
    assert.deepEqual(
      droppedStale.rows.map((r) => r.id),
      ['log-3', 'log-1'],
      '不再匹配当前筛选或窗口的旧记录自动移除',
    );

    const pagedKeepInWindow = mergeTopLogRows(
      [
        { ...baseRow, id: 'p1-a', requestId: 'ra', startedAt: new Date(t0 + 5_000).toISOString() },
        { ...baseRow, id: 'p1-gone', requestId: 'rg', startedAt: new Date(t0 + 4_000).toISOString() },
        { ...baseRow, id: 'p1-b', requestId: 'rb', startedAt: new Date(t0 + 3_000).toISOString() },
        { ...baseRow, id: 'p2-keep', requestId: 'rk', startedAt: new Date(t0 + 2_000).toISOString() },
        { ...baseRow, id: 'p2-expired', requestId: 're', startedAt: new Date(t0 - 10_000).toISOString() },
      ],
      [
        { ...baseRow, id: 'p1-new', requestId: 'rn', startedAt: new Date(t0 + 6_000).toISOString() },
        { ...baseRow, id: 'p1-a', requestId: 'ra', startedAt: new Date(t0 + 5_000).toISOString() },
        { ...baseRow, id: 'p1-b', requestId: 'rb', startedAt: new Date(t0 + 3_000).toISOString() },
      ],
      3,
      { from: new Date(t0).toISOString(), total: 4 },
    );
    assert.deepEqual(
      pagedKeepInWindow.rows.map((r) => r.id),
      ['p1-new', 'p1-a', 'p1-b', 'p2-keep'],
      '跨页增量刷新：新行置顶、剔除第1页已脱筛行与超窗尾页行，保留窗口内已加载的第2页记录',
    );
    assert.equal(pagedKeepInWindow.needsTailRevalidate, false, '保留尾部全为终态且 total 增量吻合时不触发额外尾部页重读');

    // 当服务端 total 仍大于单页容量（如 5 -> 4，pageSize=3），且保留的第 2 页存在 running 非终态行或 total 差值不守恒时，必须标记 needsTailRevalidate=true
    const pagedRunningTail = mergeTopLogRows(
      [
        { ...baseRow, id: 'r1', requestId: 'rr1', status: 'running', startedAt: new Date(t0 + 5_000).toISOString() },
        { ...baseRow, id: 'r2', requestId: 'rr2', status: 'running', startedAt: new Date(t0 + 4_000).toISOString() },
        { ...baseRow, id: 'r3', requestId: 'rr3', status: 'running', startedAt: new Date(t0 + 3_000).toISOString() },
        { ...baseRow, id: 'r4', requestId: 'rr4', status: 'running', startedAt: new Date(t0 + 2_000).toISOString() },
        { ...baseRow, id: 'r5', requestId: 'rr5', status: 'running', startedAt: new Date(t0 + 1_000).toISOString() },
      ],
      [
        { ...baseRow, id: 'r1', requestId: 'rr1', status: 'running', startedAt: new Date(t0 + 5_000).toISOString() },
        { ...baseRow, id: 'r2', requestId: 'rr2', status: 'running', startedAt: new Date(t0 + 4_000).toISOString() },
        { ...baseRow, id: 'r3', requestId: 'rr3', status: 'running', startedAt: new Date(t0 + 3_000).toISOString() },
      ],
      3,
      { from: new Date(t0).toISOString(), total: 4, prevTotal: 5 },
    );
    assert.equal(pagedRunningTail.needsTailRevalidate, true, '第2页存在非终态或脱筛记录时触发尾部页核验重读');

    // 2. 组件集成断言：首次进入 -> 切到其他页面 -> 切回 /logs 时零全局加载，左侧显示刷新图标，完成后新记录插到顶部
    const { createRoot } = await import('react-dom/client');
    const { MemoryRouter, Routes, Route, useNavigate } = globalThis.__incRouter;
    const { LogsView } = await server.ssrLoadModule('/src/components/LogsView.tsx');
    const NavHarness = () => {
      globalThis.__inc.navigate = useNavigate();
      return null;
    };

    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/logs'] },
          React.createElement(
            React.Fragment,
            null,
            React.createElement(NavHarness),
            React.createElement(
              Routes,
              null,
              React.createElement(Route, { path: '/overview', element: React.createElement('div', { id: 'other-page' }, '概览页') }),
              React.createElement(Route, { path: '/logs', element: React.createElement(LogsView) }),
            ),
          ),
        ),
      );
    });

    assert.deepEqual(
      [...document.querySelectorAll('.lg-log-table-row')].map((el) => el.getAttribute('data-log-row-id')),
      ['log-2', 'log-1'],
    );

    // 切换到其他页面，期间后台产生了一条新请求 log-top-new，并挂起下一次 getLogs 响应以观察更新中状态
    await act(async () => globalThis.__inc.navigate('/overview'));
    assert.ok(document.querySelector('#other-page'));

    globalThis.__inc.rows = [
      { ...baseRow, id: 'log-top-new', requestId: 'req-top-new', startedAt: new Date(t0 + 9_000).toISOString() },
      ...globalThis.__inc.rows,
    ];
    globalThis.__inc.holdLogs = true;

    await act(async () => globalThis.__inc.navigate('/logs'));

    // 切回瞬间：旧列表立刻可见，绝不出现全局 SectionLoader（「加载中…」空白阻塞态）
    assert.deepEqual(
      [...document.querySelectorAll('.lg-log-table-row')].map((el) => el.getAttribute('data-log-row-id')),
      ['log-2', 'log-1'],
      '切回请求记录立即渲染缓存行，无全局清空闪烁',
    );
    assert.equal(document.body.textContent.includes('加载中…'), false, '切回页面不触发全局加载中遮罩');

    // 正在更新的刷新图标位于「趋势与估算」按钮正左侧
    const updatingIcon = document.querySelector('[data-testid="logs-updating-icon"]');
    const trendBtn = document.querySelector('.lg-log-trend-toggle');
    assert.ok(updatingIcon, '后台同步期间显示正在更新的刷新图标');
    assert.ok(trendBtn, '趋势与估算按钮存在');
    assert.equal(updatingIcon.nextElementSibling, trendBtn, '刷新图标紧邻位于「趋势与估算」正左侧');

    // 放行后台增量请求：新记录动态插入顶部，刷新图标自动收起
    globalThis.__inc.holdLogs = false;
    await act(async () => {
      while (globalThis.__inc.pendingLogsResolvers.length > 0) {
        const flush = globalThis.__inc.pendingLogsResolvers.shift();
        flush();
      }
    });

    assert.deepEqual(
      [...document.querySelectorAll('.lg-log-table-row')].map((el) => el.getAttribute('data-log-row-id')),
      ['log-top-new', 'log-2', 'log-1'],
      '后台增量返回后将新增记录动态插入列表顶部',
    );
    assert.equal(document.querySelector('[data-testid="logs-updating-icon"]'), null, '同步完成后刷新图标自动消失');
  } finally {
    await act(async () => root?.unmount());
    await server.close();
    dom.window.close();
    for (const [name, value] of Object.entries(previous)) globalThis[name] = value;
    delete globalThis.__incRouter;
    delete globalThis.__inc;
  }
});
