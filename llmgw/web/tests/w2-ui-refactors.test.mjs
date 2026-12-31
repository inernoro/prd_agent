import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('#9 字体与语义徽章色系：业务标识告别宋体感，已停用与主严格分色', () => {
  const theme = read('src/theme.css');
  assert.match(theme, /--font-sans:\s*'Plus Jakarta Sans Variable',\s*'Plus Jakarta Sans',\s*'Inter'/);
  assert.match(theme, /--font-mono:\s*'JetBrains Mono Variable',\s*'JetBrains Mono',\s*'Cascadia Mono'/);
  assert.match(theme, /pre,\s*code,\s*kbd,\s*samp\s*\{\s*font-family:\s*var\(--font-mono\);/);
  assert.match(theme, /\.lg-app-caller-identity code\s*\{[^}]*font-family:\s*var\(--font-sans\)/);
  for (const token of ['--tag-ok-fg', '--tag-acc-fg', '--tag-muted-fg', '--tag-warn-fg', '--tag-err-fg']) {
    assert.ok(theme.includes(token), `theme.css 缺少双主题语义徽章令牌：${token}`);
  }

  const a3 = read('src/components/a3/a3.css');
  assert.match(a3, /\.a3-mono\s*\{[^}]*font-family:\s*var\(--font-sans\)[^}]*tabular-nums/);
  assert.match(a3, /\.a3-mono-main\s*\{[^}]*font-family:\s*var\(--font-sans\)[^}]*tabular-nums/);
  assert.match(a3, /\.a3-keybox\s*\{[^}]*font-family:\s*var\(--font-mono\)/, 'API 密钥明文框必须保留等宽字体');
  assert.match(a3, /\.a3-tag\.is-muted\s*\{[^}]*dashed/, '已停用徽章必须用冷灰虚线边框区分主/启用');

  const lmCss = read('src/pages/LogicalModelsPage.css');
  for (const cls of ['.a3-tag.is-ok', '.a3-tag.is-acc', '.a3-tag.is-muted', '.a3-tag.is-warn', '.a3-tag.is-err']) {
    assert.ok(lmCss.includes(cls), `LogicalModelsPage.css 缺少语义徽章规则：${cls}`);
  }
});

test('#7 RouteFlowDiagram：渲染 6 节点链路流图、区分回退高亮与 Exchange 直通/转接', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/logs' });
  const names = ['window', 'document', 'HTMLElement', 'Event'];
  const prev = Object.fromEntries(names.map((n) => [n, globalThis[n]]));
  for (const n of names) globalThis[n] = dom.window[n];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import('react-dom/client');
  const server = await createServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let root;
  try {
    const { RouteFlowDiagram } = await server.ssrLoadModule('/src/components/RouteFlowDiagram.tsx');
    root = createRoot(document.getElementById('root'));

    // 场景 A：直通 + 无回退 + 公开模型直接命中
    await act(async () => {
      root.render(React.createElement(RouteFlowDiagram, {
        detail: {
          id: 'd1',
          requestId: 'r1',
          provider: 'openai',
          platformName: 'OpenAI 主号',
          model: 'gpt-4.1',
          logicalModelId: 'lm-1',
          logicalModelPublicId: 'chat-main',
          offeringId: 'off-1',
          sourceSystem: 'map',
          ingressProtocol: 'gw-native',
          appCallerCode: 'product-agent.chat::chat',
          modelPolicy: 'auto',
          transport: 'http',
          status: 'succeeded',
          statusCode: 200,
          upstreamCallCount: 1,
          statusQueryCount: 0,
          startedAt: '2026-12-27T00:00:00Z',
          outputImages: [],
          providerAttempts: [],
          routerTrace: { isFallback: false, droppedParameters: [], steps: [] },
        },
      }));
    });
    assert.equal(document.querySelectorAll('[data-route-node]').length, 6);
    assert.match(document.body.textContent, /直接命中公开模型线路/);
    assert.match(document.body.textContent, /直通 · 未使用 Exchange/);
    assert.ok(document.querySelector('[data-route-node="exchange"] .lg-route-card.is-passthrough'));

    // 场景 B：回退 + Exchange 转接 + 失败结果
    await act(async () => {
      root.render(React.createElement(RouteFlowDiagram, {
        detail: {
          id: 'd2',
          requestId: 'r2',
          provider: 'ark',
          platformName: '火山方舟',
          model: 'doubao-seed',
          logicalModelId: 'lm-2',
          logicalModelPublicId: 'chat-fallback',
          offeringTargetKind: 'exchange',
          modelGroupName: '备用对话池',
          sourceSystem: 'external',
          ingressProtocol: 'openai-compatible',
          modelPolicy: 'pool',
          transport: 'exchange-openai-to-ark',
          isFallback: true,
          fallbackReason: '主线路 HTTP 429 超限，自动切换',
          status: 'failed',
          statusCode: 502,
          upstreamCallCount: 2,
          statusQueryCount: 0,
          startedAt: '2026-12-27T00:00:00Z',
          outputImages: [],
          providerAttempts: [
            { order: 1, stage: 'send', status: 'failed', statusCode: 429 },
            { order: 2, stage: 'send', status: 'failed', statusCode: 502 },
          ],
          routerTrace: { isFallback: true, fallbackReason: '主线路 HTTP 429 超限，自动切换', droppedParameters: [], steps: [] },
        },
      }));
    });
    assert.match(document.body.textContent, /发生回退/);
    assert.match(document.body.textContent, /主线路 HTTP 429 超限/);
    assert.match(document.body.textContent, /已启用 Exchange 转接/);
    assert.match(document.body.textContent, /共 2 次上游尝试/);
    assert.ok(document.querySelector('[data-route-node="mechanism"] .lg-route-card.is-warn'));
    assert.ok(document.querySelector('[data-route-node="exchange"] .lg-route-card.is-acc'));
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const n of names) globalThis[n] = prev[n];
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('#15 FailoverReadinessPanel：3 维健康总览条区分多口袋防欠费与跨上游防宕机', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/governance' });
  const names = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent'];
  const prev = Object.fromEntries(names.map((n) => [n, globalThis[n]]));
  for (const n of names) globalThis[n] = dom.window[n];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import('react-dom/client');
  const router = await import('react-router-dom');
  globalThis.__w2GovRouter = { ...router.default, ...router };
  const apiSource = read('src/lib/api.ts');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);

  const server = await createServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'w2-gov-fixture',
      enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0w2-gov-router'; },
      load(id) {
        if (id === '\0w2-gov-router') {
          return Object.keys(globalThis.__w2GovRouter).filter((n) => n !== 'default').map((n) => `export const ${n}=globalThis.__w2GovRouter.${n};`).join('\n');
        }
        if (id.endsWith('/src/lib/auth.tsx')) {
          return 'export function useAuth(){return {tenant:{id:"t1",role:"owner",isInternal:true,teamIds:[]}}}';
        }
        if (id.endsWith('/src/lib/api.ts')) {
          return apiNames.map((n) => {
            if (n === 'getFailoverReadiness') {
              return `export async function getFailoverReadiness(){return {success:true,data:{
                totalChecked:2,readyCount:1,needsAttentionCount:1,
                multiPocketProviderCount:1,totalEnabledProviders:3,
                pocketProtectedCount:2,crossPlatformBackupCount:1,
                barkAlertConfigured:true,barkDeviceCount:2,
                items:[
                  {callerCode:"chat.a::chat",displayName:"主力对话",calls7d:800,hasBackupKey:true,hasBackupRoute:false,hasPocketProtection:true,eligiblePocketCount:4,distinctPlatformCount:1,hasCrossPlatformBackup:false,status:"missing_backup_route",statusText:"已享多口袋防欠费（缺跨上游备用线路）",actionLabel:"去加备用线路",actionTo:"/logical-models"},
                  {callerCode:"chat.b::chat",displayName:"高可用对话",calls7d:400,hasBackupKey:true,hasBackupRoute:true,hasPocketProtection:true,eligiblePocketCount:2,distinctPlatformCount:2,hasCrossPlatformBackup:true,status:"ready",statusText:"已就绪（多口袋防欠费 + 跨上游兜底）",actionLabel:"测一下",actionTo:""}
                ]
              }}}`;
            }
            return `export async function ${n}(){return {success:true,data:{items:[]}}}`;
          }).join('\n');
        }
      },
    }],
  });
  let root;
  try {
    const { FailoverReadinessPanel } = await server.ssrLoadModule('/src/components/a3/FailoverReadinessPanel.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(globalThis.__w2GovRouter.MemoryRouter, {}, React.createElement(FailoverReadinessPanel)));
    });
    const strip = document.querySelector('[data-a3="failover-health-strip"]');
    assert.ok(strip, '应渲染 3 维防中断健康总览条');
    assert.match(strip.textContent, /1 家供应方已配多口袋/);
    assert.match(strip.textContent, /1\/2 项业务双上游兜底/);
    assert.match(strip.textContent, /已就绪 · 2 台设备/);
    assert.match(document.body.textContent, /多口袋防欠费 \(4\)/);
    assert.match(document.body.textContent, /缺跨上游备用/);
    assert.match(document.body.textContent, /已享多口袋防欠费（缺跨上游备用线路）/);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const n of names) globalThis[n] = prev[n];
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete globalThis.__w2GovRouter;
  }
});
