import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('主动治理前端闭环：概览异常横幅2小时静默、防中断只读演练抽屉与一键补齐参考单价', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'localStorage'];
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};

  const { createRoot } = await import('react-dom/client');
  const router = await import('react-router-dom');
  globalThis.__proactiveRouter = { ...router.default, ...router };

  const state = {
    drillRequests: [],
    appliedPrices: [],
  };
  globalThis.__proactiveFixture = state;

  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);
  const cacheDir = await mkdtemp(join(tmpdir(), 'llmgw-proactive-'));

  const server = await createServer({
    cacheDir,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [
      {
        name: 'proactive-gov-fixture',
        enforce: 'pre',
        resolveId(id) {
          if (id === 'react-router-dom') return '\0proactive-router';
        },
        load(id) {
          if (id === '\0proactive-router') {
            return Object.keys(globalThis.__proactiveRouter)
              .filter((n) => n !== 'default')
              .map((n) => `export const ${n}=globalThis.__proactiveRouter.${n};`)
              .join('\n');
          }
          if (id.endsWith('/src/lib/auth.tsx')) {
            return 'export function useAuth(){return {tenant:{id:"t1",name:"MAP",role:"admin"},user:{id:"u1",username:"ops"}}}';
          }
          if (id.endsWith('/src/lib/api.ts')) {
            return apiNames
              .map((name) => {
                if (name === 'getOverviewConsole') {
                  return `export async function getOverviewConsole(){return {success:true,data:{
                    range:"24h",tenantName:"MAP",from:"2026-12-26T00:00:00Z",to:"2026-12-27T00:00:00Z",
                    axisLabels:["00:00","06:00","12:00","18:00","现在"],canReadRecentRequests:true,
                    kpis:[{key:"req",label:"请求量",value:"1,200",delta:"近 24 小时",series:[10,20]}],
                    traffic:[{label:"00:00",ok:100,err:12}],
                    todos:[],recent:[],distribution:{caller:[],model:[],identity:[],key:[]},
                    trust:{priced:800,unpriced:400,unreconciled:1200},
                    health:{statusText:"网关运行正常",ok:true,latencyMs:4,version:"abc1234",upstreams:[]},
                    anomalyBanner:{
                      clusterKey:"video-dub::upstream_model_missing",
                      callerCode:"video-dub",callerName:"视频配音",
                      causeCode:"upstream_model_missing",causeTitle:"上游找不到该模型名",
                      headline:"视频配音 最近 10 分钟连续失败 12 次（上游找不到该模型名）",
                      detail:"建议核对公开模型所绑定的上游模型 ID",
                      ownerTone:"err",
                      windowMinutes:10,failedCount:12,totalCount:20,failureRatePercent:60,
                      logsHref:"/logs?status=failed&appCallerCode=video-dub",
                      actionLabel:"核对模型",actionTo:"/logical-models",
                      detectedAt:"2026-12-27T00:00:00Z"
                    }
                  }}}`;
                }
                if (name === 'getFailoverReadiness') {
                  return `export async function getFailoverReadiness(){return {success:true,data:{
                    generatedAt:"2026-12-27T00:00:00Z",readyCount:1,totalChecked:2,
                    items:[
                      {callerCode:"chat-main",displayName:"通用对话",calls7d:3200,status:"ready",statusText:"已就绪（2个备用密钥 + 2条线路）",actionLabel:"测一下",actionTo:"/governance#failover-check"},
                      {callerCode:"video-dub",displayName:"视频配音",calls7d:450,status:"missing_backup",statusText:"缺少备用密钥与备用线路",actionLabel:"补上备用密钥",actionTo:"/platforms"}
                    ]
                  }}}`;
                }
                if (name === 'runFailoverDrill') {
                  return `export async function runFailoverDrill(body){
                    globalThis.__proactiveFixture.drillRequests.push(body);
                    return {success:true,data:{
                      callerCode:body?.callerCode||"chat-main",displayName:"通用对话",testedAt:"2026-12-27T00:00:00Z",
                      allPassed:true,summary:"3 项备用检查全部通过，未改动任何线上配置。",
                      steps:[
                        {key:"backup_key",title:"备用密钥连通性",ok:true,skipped:false,resultText:"通过 · 88ms",detail:"2号备用口袋鉴权通过"},
                        {key:"backup_route",title:"备用线路连通性",ok:true,skipped:false,resultText:"通过 · 110ms",detail:"备用上游模型列表正常"},
                        {key:"bark_alert",title:"手机提醒通道",ok:true,skipped:false,resultText:"已送达",detail:"已向 1 台设备发送 [测试] 通知"}
                      ]
                    }};
                  }`;
                }
                if (name === 'getUnpricedModels') {
                  return `export async function getUnpricedModels(){return {success:true,data:{
                    coveragePercent:66.7,pricedRequests:800,unpricedRequests:400,totalRequests:1200,
                    items:[
                      {modelId:"m1",modelName:"gpt-4o",displayName:"GPT-4o",platformId:"p1",platformName:"OpenAI",calls30d:400,suggestedInputPricePerMillion:2.5,suggestedOutputPricePerMillion:10,referenceSource:"OpenAI 官方参考价",canApplyDirectly:true}
                    ]
                  }}}`;
                }
                if (name === 'applyReferencePrices') {
                  return `export async function applyReferencePrices(items){
                    globalThis.__proactiveFixture.appliedPrices.push(items);
                    return {success:true,data:{updatedCount:items.length,skippedCount:0,message:"已为 1 个常用模型填入参考单价"}};
                  }`;
                }
                return `export async function ${name}(){return {success:true,data:{items:[]}}}`;
              })
              .join('\n');
          }
        },
      },
    ],
  });

  let root;
  try {
    const { OverviewPage } = await server.ssrLoadModule('/src/pages/HomePage.tsx');
    const { FailoverReadinessPanel } = await server.ssrLoadModule('/src/components/a3/FailoverReadinessPanel.tsx');
    const { QuickPricingFillPanel } = await server.ssrLoadModule('/src/components/a3/QuickPricingFillPanel.tsx');

    root = createRoot(document.getElementById('root'));

    // 1. 概览主动异常横幅 + 2 小时静默
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/'] },
          React.createElement(OverviewPage),
        ),
      );
    });
    const banner = document.querySelector('[data-testid="overview-anomaly-banner"]');
    assert.ok(banner, '存在持续报错集群时概览必须展示异常横幅');
    assert.match(banner.textContent, /视频配音 最近 10 分钟连续失败 12 次/);
    const viewLink = banner.querySelector('a');
    assert.ok(viewLink && viewLink.getAttribute('href')?.includes('/logs?status=failed&appCallerCode=video-dub'));
    const muteBtn = [...banner.querySelectorAll('button')].find((b) => b.textContent.includes('2 小时不再提醒'));
    assert.ok(muteBtn, '横幅必须提供 2 小时不再提醒按钮');
    await act(async () => muteBtn.click());
    assert.equal(document.querySelector('[data-testid="overview-anomaly-banner"]'), null, '点击 2 小时静默后横幅必须立即消失');

    // 2. 防中断检查 + 只读演练抽屉
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/governance'] },
          React.createElement(FailoverReadinessPanel),
        ),
      );
    });
    assert.match(document.body.textContent, /1\/2 个常用业务已就绪/);
    assert.match(document.body.textContent, /缺少备用密钥与备用线路/);
    const drillBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('测一下备用方案'));
    assert.ok(drillBtn, '防中断检查面板必须有测一下备用方案主按钮');
    await act(async () => drillBtn.click());
    assert.deepEqual(state.drillRequests, [{ callerCode: 'chat-main' }]);
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog, '点击演练必须弹出右侧抽屉');
    assert.match(dialog.textContent, /3 项备用检查全部通过/);
    assert.match(dialog.textContent, /备用密钥连通性/);
    assert.match(dialog.textContent, /备用线路连通性/);
    assert.match(dialog.textContent, /手机提醒通道/);

    // 3. 补齐模型单价面板 + 一键填参考价
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/usage'] },
          React.createElement(QuickPricingFillPanel),
        ),
      );
    });
    assert.match(document.body.textContent, /66\.7%/);
    const batchFillBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('按参考价一键填好'));
    assert.ok(batchFillBtn, '存在缺价模型时必须展示按参考价一键填好按钮');
    await act(async () => batchFillBtn.click());
    assert.equal(state.appliedPrices.length, 1);
    assert.deepEqual(state.appliedPrices[0][0], {
      modelId: 'm1',
      modelName: 'gpt-4o',
      platformId: 'p1',
      inputPricePerMillion: 2.5,
      outputPricePerMillion: 10,
    });
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
    dom.window.close();
    for (const name of names) globalThis[name] = previous[name];
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete globalThis.__proactiveRouter;
    delete globalThis.__proactiveFixture;
  }
});
