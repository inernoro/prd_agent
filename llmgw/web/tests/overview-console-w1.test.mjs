import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('viewCache：支持 fresh/stale/过期判定、LRU 容量上限与按前缀清理', async () => {
  const {
    readViewCache,
    writeViewCache,
    invalidateViewCache,
    clearViewCache,
    buildOverviewCacheKey,
    buildBucketDetailCacheKey,
  } = await import('../src/lib/viewCache.ts');

  clearViewCache();
  assert.equal(readViewCache('missing'), null);

  writeViewCache('k1', { n: 1 }, { freshMs: 1000, staleMs: 5000 }, 100);
  const freshHit = readViewCache('k1', 500);
  assert.ok(freshHit);
  assert.equal(freshHit.fresh, true);
  assert.deepEqual(freshHit.value, { n: 1 });

  const staleHit = readViewCache('k1', 2000);
  assert.ok(staleHit);
  assert.equal(staleHit.fresh, false);
  assert.deepEqual(staleHit.value, { n: 1 });

  assert.equal(readViewCache('k1', 5200), null);

  // 不同租户/角色/窗口缓存键严格隔离
  const a = buildOverviewCacheKey('t1', 'admin', 'alice', '24h');
  const b = buildOverviewCacheKey('t2', 'admin', 'alice', '24h');
  const c = buildOverviewCacheKey('t1', 'billing', 'alice', '24h');
  const d = buildOverviewCacheKey('t1', 'admin', 'alice', '7d');
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.notEqual(
    buildBucketDetailCacheKey('t1', 'admin', 'alice', '2027-01-01T00:00:00Z', '2027-01-01T01:00:00Z'),
    buildBucketDetailCacheKey('t2', 'admin', 'alice', '2027-01-01T00:00:00Z', '2027-01-01T01:00:00Z'),
  );

  // 容量上限（64 条）LRU 淘汰
  for (let i = 0; i < 70; i++) {
    writeViewCache(`item:${i}`, i, { freshMs: 1000, staleMs: 5000 }, 100);
  }
  assert.equal(readViewCache('item:0', 200), null);
  assert.equal(readViewCache('item:69', 200)?.value, 69);

  writeViewCache('prefix:one', 1, undefined, 100);
  writeViewCache('prefix:two', 2, undefined, 100);
  writeViewCache('other:one', 3, undefined, 100);
  invalidateViewCache('prefix:');
  assert.equal(readViewCache('prefix:one', 200), null);
  assert.equal(readViewCache('prefix:two', 200), null);
  assert.equal(readViewCache('other:one', 200)?.value, 3);
  clearViewCache();
});

test('HomePage：最近请求防粘连与移动双行布局、SWR 秒开回访、柱状图点击下钻归因面板', async () => {
  const css = await readFile(new URL('../src/pages/HomePage.css', import.meta.url), 'utf8');
  assert.match(css, /@media\s*\(max-width:\s*640px\)/, 'HomePage.css 应包含 <=640px 移动端双行遥测行规则');
  assert.match(css, /a3-ov-td-time[\s\S]*padding-right:\s*14px/, '时间列应保留足够右内边距防止粘连');
  assert.match(css, /min-height:\s*44px/, '移动端行触区至少 44px');
  assert.match(css, /a3-ov-recent-table[\s\S]*overflow:\s*hidden/, '桌面端表格单元格必须启用 overflow: hidden');

  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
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
    'ResizeObserver',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  for (const name of names) {
    globalThis[name] = dom.window[name];
  }
  globalThis.requestAnimationFrame = (cb) => cb();
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const router = await import('react-router-dom');
  globalThis.__ovRouter = { ...router.default, ...router };

  const overviewPayload = {
    range: '7d',
    tenantName: '测试租户',
    from: '2026-12-25T00:00:00.000Z',
    to: '2027-01-01T00:00:00.000Z',
    axisLabels: ['12/25', '12/27', '12/29', '12/31', '现在'],
    canReadRecentRequests: true,
    kpis: [
      { key: 'req', label: '请求量', value: '120', delta: '较前 7 天 +10.0%', series: [10, 20, 30] },
    ],
    traffic: [
      {
        label: '12/31',
        ok: 42,
        err: 3,
        fromIso: '2026-12-31T00:00:00.000Z',
        toIso: '2026-12-31T12:00:00.000Z',
      },
      {
        label: '01/01',
        ok: 70,
        err: 5,
        fromIso: '2026-12-31T12:00:00.000Z',
        toIso: '2027-01-01T00:00:00.000Z',
      },
    ],
    todos: [],
    recent: [
      {
        id: 'log-1',
        requestId: 'req-1',
        startedAt: '2027-01-01T00:44:00.000Z',
        time: '01/01 00:44',
        caller: 'product-agent.graph-executor',
        model: 'gpt-5',
        ok: true,
        result: '200',
        ms: '420 ms',
        cost: '$0.012',
      },
    ],
    distribution: { caller: [], model: [], identity: [], key: [] },
    trust: { priced: 100, unpriced: 10, unreconciled: 10 },
    health: { statusText: '网关运行正常', ok: true, latencyMs: 12, version: 'abc1234', upstreams: [] },
  };

  const bucketDetailPayload = {
    from: '2026-12-31T12:00:00.000Z',
    to: '2027-01-01T00:00:00.000Z',
    totalRequests: 75,
    succeededRequests: 70,
    failedRequests: 5,
    otherRequests: 0,
    costs: [
      { currency: 'USD', amount: 1.85, pricedRequests: 60 },
      { currency: 'CNY', amount: 4.2, pricedRequests: 10 },
    ],
    topCallers: [
      { key: 'app-a', label: 'product-agent.graph-executor', requests: 50, failed: 3, costUsd: 1.4, costCny: null },
    ],
    topModels: [
      { key: 'gpt-5', label: 'gpt-5', requests: 45, failed: 2, costUsd: 1.4, costCny: null },
    ],
    failureReasons: [
      { code: '429', label: '429 触发限流', count: 5 },
    ],
  };

  globalThis.__ovTest = {
    tenant: { id: 'tenant-w1', name: '测试租户', role: 'owner' },
    user: { username: 'tester' },
    overviewPayload,
    bucketDetailPayload,
    holdOverview: false,
    pendingOverview: [],
    bucketCalls: [],
  };

  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((match) => match[1]);
  const server = await createServer({
    root: process.env.W2_TEST_ROOT || fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: path.join(os.tmpdir(), `llmgw-vite-ov-w1-${process.pid}`),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [
      {
        name: 'ov-w1-mocks',
        enforce: 'pre',
        resolveId(id) {
          if (id === 'react-router-dom') return '\0ov-router';
          if (id === '@/lib/auth') return '\0ov-auth';
          if (id === '@/components/CalendarSpend') return '\0ov-cal';
          if (id === '@/components/OnboardingChecklist') return '\0ov-onboard';
        },
        load(id) {
          if (id === '\0ov-router') {
            return Object.keys(globalThis.__ovRouter)
              .filter((name) => name !== 'default')
              .map((name) => `export const ${name}=globalThis.__ovRouter.${name};`)
              .join('\n');
          }
          if (id === '\0ov-auth' || id.endsWith('/src/lib/auth.tsx')) {
            return 'export function useAuth() { return { tenant: globalThis.__ovTest.tenant, user: globalThis.__ovTest.user }; }';
          }
          if (id === '\0ov-cal' || id.endsWith('/src/components/CalendarSpend.tsx')) {
            return 'export function CalendarSpend() { return null; }';
          }
          if (id === '\0ov-onboard' || id.endsWith('/src/components/OnboardingChecklist.tsx')) {
            return 'export function OnboardingChecklist() { return null; }';
          }
          if (id.endsWith('/src/lib/api.ts')) {
            return apiNames
              .map((name) => {
                if (name === 'getOverviewConsole') {
                  return `export async function getOverviewConsole() {
                    const res = { success: true, data: globalThis.__ovTest.overviewPayload };
                    if (globalThis.__ovTest.holdOverview) {
                      return new Promise((resolve) => globalThis.__ovTest.pendingOverview.push(() => resolve(res)));
                    }
                    return res;
                  }`;
                }
                if (name === 'getOverviewBucketDetail') {
                  return `export async function getOverviewBucketDetail(from, to) {
                    globalThis.__ovTest.bucketCalls.push({ from, to });
                    return { success: true, data: { ...globalThis.__ovTest.bucketDetailPayload, from, to } };
                  }`;
                }
                return `export async function ${name}() { return { success: true, data: {} }; }`;
              })
              .join('\n');
          }
        },
      },
    ],
  });

  let root;
  try {
    const { clearViewCache } = await server.ssrLoadModule('/src/lib/viewCache.ts');
    clearViewCache();
    const { createRoot } = await import('react-dom/client');
    const { MemoryRouter, Routes, Route, useNavigate } = globalThis.__ovRouter;
    const { OverviewPage } = await server.ssrLoadModule('/src/pages/HomePage.tsx');

    const NavHarness = () => {
      globalThis.__ovTest.navigate = useNavigate();
      return null;
    };

    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/?range=7d'] },
          React.createElement(
            React.Fragment,
            null,
            React.createElement(NavHarness),
            React.createElement(
              Routes,
              null,
              React.createElement(Route, { path: '/', element: React.createElement(OverviewPage) }),
              React.createElement(Route, { path: '/other', element: React.createElement('div', { id: 'other' }, '其他页面') }),
            ),
          ),
        ),
      );
    });

    // 1. 最近请求时间列宽 >= 108px
    const timeCol = document.querySelector('col.a3-ov-col-time');
    assert.ok(timeCol, '最近请求表头存在时间列 col');
    assert.ok(parseInt(timeCol.style.width, 10) >= 108, '时间列宽至少 108px 避免与调用方粘连');

    // 2. 请求量柱状图移除 aria-hidden 并升级为可点击 <button>
    const chart = document.querySelector('.a3-chart');
    assert.ok(chart, '柱状图容器存在');
    assert.equal(chart.getAttribute('aria-hidden'), null, '柱状图不得再标记 aria-hidden');
    assert.equal(chart.getAttribute('role'), 'group');
    const bars = [...document.querySelectorAll('button[data-a3="traffic-bar"]')];
    assert.equal(bars.length, 2);
    assert.equal(bars[1].getAttribute('aria-pressed'), 'false');

    // 3. 点击柱子展开归因面板并展示 Top 调用方/模型/失败原因与跳转日志深链
    await act(async () => {
      bars[1].click();
    });
    assert.equal(bars[1].getAttribute('aria-pressed'), 'true');
    assert.equal(globalThis.__ovTest.bucketCalls.length, 1);
    assert.equal(globalThis.__ovTest.bucketCalls[0].from, '2026-12-31T12:00:00.000Z');
    assert.equal(globalThis.__ovTest.bucketCalls[0].to, '2027-01-01T00:00:00.000Z');

    const panel = document.querySelector('[data-testid="bucket-detail-panel"]');
    assert.ok(panel, '点击柱子后展开时段归因面板');
    assert.ok(panel.textContent.includes('$1.85'));
    assert.ok(panel.textContent.includes('¥4.20'));
    assert.ok(panel.textContent.includes('product-agent.graph-executor'));
    assert.ok(panel.textContent.includes('429 触发限流'));
    const drillLink = panel.querySelector('a[href^="/logs?"]');
    assert.ok(drillLink, '存在跳转请求记录明细的按钮');
    assert.ok(drillLink.getAttribute('href').includes('from=2026-12-31T12%3A00%3A00.000Z'));
    assert.ok(drillLink.getAttribute('href').includes('to=2027-01-01T00%3A00%3A00.000Z'));

    // 再次点击同一根柱子收起面板
    await act(async () => {
      bars[1].click();
    });
    assert.equal(document.querySelector('[data-testid="bucket-detail-panel"]'), null);

    // 4. 切走再切回：SWR 缓存立即显示上次内容，不清空为「正在读取…」，并在标题旁显示刷新图标
    await act(async () => globalThis.__ovTest.navigate('/other'));
    assert.ok(document.querySelector('#other'));

    globalThis.__ovTest.holdOverview = true;
    await act(async () => globalThis.__ovTest.navigate('/?range=7d'));

    assert.equal(document.body.textContent.includes('正在读取…'), false, '切回概览页不得清空成正在读取…');
    assert.ok(document.body.textContent.includes('product-agent.graph-executor'), '切回瞬间可见上次缓存数据');
    assert.ok(document.querySelector('[data-testid="overview-refreshing-icon"]'), '后台刷新时标题旁显示轻量刷新图标');

    globalThis.__ovTest.holdOverview = false;
    await act(async () => {
      while (globalThis.__ovTest.pendingOverview.length > 0) {
        globalThis.__ovTest.pendingOverview.shift()();
      }
    });
    assert.equal(document.querySelector('[data-testid="overview-refreshing-icon"]'), null, '刷新完成后刷新图标消失');
  } finally {
    await act(async () => root?.unmount());
    await server.close();
    dom.window.close();
    for (const [name, value] of Object.entries(previous)) globalThis[name] = value;
    delete globalThis.__ovRouter;
    delete globalThis.__ovTest;
  }
});
