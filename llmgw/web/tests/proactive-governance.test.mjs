import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('主动治理前端闭环：概览异常横幅2小时静默、防中断纯平分栏演练、紫胶囊提醒手机预览、/settings多页签与侧栏文案', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage'];
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.matchMedia = (query) => ({
    matches: query.includes('min-width: 960px'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });

  const { createRoot } = await import('react-dom/client');
  const router = await import('react-router-dom');
  globalThis.__proactiveRouter = { ...router.default, ...router };

  const state = {
    drillRequests: [],
    appliedPrices: [],
    savedBark: null,
    testedBark: [],
    failUnpricedModels: false,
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
            return 'export function useAuth(){return {tenant:{id:"t1",name:"MAP",isInternal:true,role:"admin",teamIds:[]},user:{id:"u1",username:"ops",displayName:"值班运维"},logout(){}}}export function useOptionalAuth(){return useAuth();}';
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
                      callerCode:body?.callerCode||"chat-main",displayName:"通用对话",ranAt:"2026-12-27T00:00:00Z",
                      allPassed:true,summary:"3 项备用检查全部通过，未改动任何线上配置。",
                      steps:[
                        {key:"backup_key",title:"备用密钥连通性",ok:true,skipped:false,resultText:"通过 · 88ms",detail:"2号备用口袋鉴权通过"},
                        {key:"backup_route",title:"备用线路连通性",ok:true,skipped:false,resultText:"通过 · 110ms",detail:"备用上游模型列表正常"},
                        {key:"bark_alert",title:"手机提醒通道",ok:true,skipped:false,resultText:"已送达",detail:"已向 1 台设备发送 [测试] 通知"}
                      ]
                    }};
                  }`;
                }
                if (name === 'getBarkAlertSettings') {
                  return `export async function getBarkAlertSettings(){return {success:true,data:{
                    enabled:true,serverUrl:"https://api.day.app",group:"MAP System-LLMGW",
                    notifyOnPocketSwitch:true,notifyOnUpstreamFailover:true,notifyOnAllUnavailable:true,
                    notifyOnRefillRecovered:true,notifyOnCallerAnomaly:true,
                    anomalyWindowMinutes:10,anomalyMinFailures:5,anomalyMinFailureRatePercent:15,
                    anomalyCooldownMinutes:30,notifyOnBusinessInputErrors:false,cooldownMinutes:5,
                    devices:[{id:"dev-1",name:"值班负责人 iPhone",keyFingerprint:"AbCd…9988",enabled:true}],
                    recentDeliveries:[]
                  }}}`;
                }
                if (name === 'saveBarkAlertSettings') {
                  return `export async function saveBarkAlertSettings(body){
                    globalThis.__proactiveFixture.savedBark = body;
                    return {success:true,data:{...body,devices:[{id:"dev-1",name:"值班负责人 iPhone",keyFingerprint:"AbCd…9988",enabled:true}],recentDeliveries:[]}};
                  }`;
                }
                if (name === 'testBarkAlert') {
                  return `export async function testBarkAlert(body){
                    globalThis.__proactiveFixture.testedBark.push(body);
                    return {success:true,data:{sentCount:1,succeededCount:1,summary:"已向值班设备发出测试提醒（HTTP 200）",deliveries:[]}};
                  }`;
                }
                if (name === 'getUnpricedModels') {
                  return `export async function getUnpricedModels(){
                    if (globalThis.__proactiveFixture.failUnpricedModels) {
                      return {success:false,data:null,error:{code:"UPSTREAM_ERROR",message:"模拟扫描失败"}};
                    }
                    return {success:true,data:{
                    coveragePercent:66.7,pricedRequests30d:800,unpricedRequests30d:400,totalRequests30d:1200,
                    items:[
                      {modelId:"m1",modelName:"gpt-4o",displayName:"GPT-4o",platformId:"p1",platformName:"OpenAI",calls30d:400,suggestedInputPricePerMillion:2.5,suggestedOutputPricePerMillion:10,referenceSource:"OpenAI 官方参考价",canApplyDirectly:true}
                    ]
                  }};}`;
                }
                if (name === 'applyReferencePrices') {
                  return `export async function applyReferencePrices(items){
                    globalThis.__proactiveFixture.appliedPrices.push(items);
                    return {success:true,data:{updatedCount:items.length,skippedCount:0,message:"已为 1 个常用模型填入参考单价"}};
                  }`;
                }
                if (name === 'getLogDetail') {
                  return `export async function getLogDetail(id){return {success:true,data:{
                    id,requestId:"req-split-1",provider:"openai",model:"gpt-4.1",status:"failed",statusCode:404,
                    error:"The model gpt-4.1 does not exist",durationMs:180,upstreamCallCount:1,statusQueryCount:0,
                    operation:"invoke",startedAt:"2026-12-27T00:00:00Z",outputImages:[],providerAttempts:[],
                    routerTrace:{isFallback:false,droppedParameters:[],steps:[]}
                  }}}`;
                }
                if (name === 'getAvailableTenants') {
                  return `export async function getAvailableTenants(){return {success:true,data:[]}}`;
                }
                if (name === 'getStoredTenant') {
                  return `export function getStoredTenant(){return {id:"t1",name:"MAP",isInternal:true,role:"admin",teamIds:[]}}`;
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
    const { SettingsPage } = await server.ssrLoadModule('/src/pages/SettingsPage.tsx');
    const { ConsoleLayout } = await server.ssrLoadModule('/src/components/ConsoleLayout.tsx');
    const { GenerationDetailsDrawer } = await server.ssrLoadModule('/src/components/GenerationDetailsDrawer.tsx');

    root = createRoot(document.getElementById('root'));

    // 1. 侧栏导航文案已对齐为「防中断检查」(/governance) 与「提醒与控制台」(/settings)
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/'] },
          React.createElement(ConsoleLayout),
        ),
      );
    });
    const govLink = document.querySelector('aside a[href="/governance"]');
    const settingsLink = document.querySelector('aside a[href="/settings"]');
    assert.ok(govLink, '侧栏必须保留 /governance 路由入口');
    assert.equal(govLink.textContent.trim(), '防中断检查');
    assert.ok(settingsLink, '侧栏必须保留 /settings 路由入口');
    assert.equal(settingsLink.textContent.trim(), '提醒与控制台');

    // 2. 概览主动异常横幅 + 2 小时静默 + 补齐单价入口直达 /settings?tab=pricing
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
    const pricingLink = document.querySelector('a[href="/settings?tab=pricing"]');
    assert.ok(pricingLink, '概览费用可信度一键补齐单价必须直达 /settings?tab=pricing');
    const muteBtn = [...banner.querySelectorAll('button')].find((b) => b.textContent.includes('2 小时不再提醒'));
    assert.ok(muteBtn, '横幅必须提供 2 小时不再提醒按钮');
    await act(async () => muteBtn.click());
    assert.equal(document.querySelector('[data-testid="overview-anomaly-banner"]'), null, '点击 2 小时静默后横幅必须立即消失');

    // 3. 防中断检查 + 纯平右侧演练分栏（零 .a3-scrim、零厚底栏 .a3-dr-foot、行内紧凑「再测一次」）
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
    const drillBtn = document.querySelector('[data-a3="run-drill-btn"]');
    assert.ok(drillBtn, '防中断检查面板必须有测一下备用方案主按钮');
    await act(async () => drillBtn.click());
    assert.deepEqual(state.drillRequests, [{ callerCode: 'chat-main' }]);
    assert.equal(document.querySelector('.a3-scrim'), null, '防中断演练右栏不得渲染暗色遮罩 .a3-scrim');
    assert.equal(document.querySelector('.a3-dr-foot'), null, '防中断演练右栏不得渲染底部厚栏 .a3-dr-foot');
    const drillPane = document.querySelector('[data-a3="drill-drawer"]');
    assert.ok(drillPane, '点击演练必须在右侧纯平分栏内展示结果');
    assert.match(drillPane.textContent, /3 项备用检查全部通过/);
    assert.match(drillPane.textContent, /备用密钥连通性/);
    assert.match(drillPane.textContent, /备用线路连通性/);
    assert.match(drillPane.textContent, /手机提醒通道/);
    const rerunBtn = drillPane.querySelector('[data-a3="drill-rerun"]');
    assert.ok(rerunBtn, '演练右栏内必须提供紧凑「再测一次」按钮');
    await act(async () => rerunBtn.click());
    assert.equal(state.drillRequests.length, 2);

    // 4. 请求详情纯平分栏模式（presentation="split"：零暗色遮罩 + 输入框聚焦时不窃取左右方向键）
    let prevCalls = 0;
    let nextCalls = 0;
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/logs'] },
          React.createElement(
            'div',
            null,
            React.createElement('input', { id: 'split-filter-input', defaultValue: 'abc' }),
            React.createElement(GenerationDetailsDrawer, {
              logId: 'log-split-1',
              presentation: 'split',
              onClose() {},
              onPrevious() { prevCalls += 1; },
              onNext() { nextCalls += 1; },
            }),
          ),
        ),
      );
    });
    const splitLogPane = document.querySelector('[data-testid="log-split-pane"]');
    assert.ok(splitLogPane, '桌面请求记录分栏模式必须渲染纯平右栏');
    assert.equal(document.querySelector('[role="dialog"]'), null, 'split 模式下不得渲染模态对话框遮罩');
    assert.match(splitLogPane.textContent, /上游已经下线或找不到这个型号/);
    const filterInput = document.getElementById('split-filter-input');
    filterInput.focus();
    await act(async () => {
      filterInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      filterInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    assert.equal(prevCalls, 0, '筛选输入框聚焦时 ArrowLeft 不得切换详情记录');
    assert.equal(nextCalls, 0, '筛选输入框聚焦时 ArrowRight 不得切换详情记录');
    filterInput.blur();
    await act(async () => {
      window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    assert.equal(nextCalls, 1, '非输入态下 ArrowRight 仍应正常切换下一条记录');

    // 5. /settings 提醒与费用校准：紫胶囊开关、手机实时预览、默认页签预取补价角标、补齐单价与外观主题
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { initialEntries: ['/settings'] },
          React.createElement(SettingsPage),
        ),
      );
    });
    assert.ok(document.querySelector('[data-a3="alerts-page"]'), '/settings 默认应展示手机提醒页签');
    const pricingTabBeforeClick = document.querySelector('[data-a3="tab-pricing"]');
    assert.ok(pricingTabBeforeClick, '应存在补齐模型单价页签');
    assert.match(pricingTabBeforeClick.textContent, /1/, '默认停留在手机提醒页签时应已预取缺价数量角标');
    const barkCenter = document.querySelector('[data-testid="bark-alert-center"]');
    assert.ok(barkCenter);
    assert.equal(
      barkCenter.querySelectorAll('input[type="checkbox"]').length,
      0,
      '手机提醒页不得再使用裸浏览器 checkbox',
    );
    const swCritical = barkCenter.querySelector('[data-a3="sw-critical"]');
    const swAnomaly = barkCenter.querySelector('[data-a3="sw-anomaly"]');
    const swFailover = barkCenter.querySelector('[data-a3="sw-failover"]');
    assert.equal(swCritical?.getAttribute('role'), 'switch');
    assert.equal(swAnomaly?.getAttribute('role'), 'switch');
    assert.equal(swFailover?.getAttribute('role'), 'switch');
    assert.equal(swFailover?.getAttribute('aria-checked'), 'true');
    await act(async () => swFailover.click());
    assert.equal(swFailover.getAttribute('aria-checked'), 'false');

    const phonePreview = document.querySelector('[data-a3="phone-preview"]');
    assert.ok(phonePreview, '右列必须展示「手机上收到的样子」实时预览卡');
    assert.match(document.body.textContent, /手机上收到的样子/);
    const testPushBtn = document.querySelector('[data-a3="send-test-push"]');
    assert.ok(testPushBtn);
    await act(async () => testPushBtn.click());
    assert.equal(document.querySelector('[data-a3="phone-preview-status"]')?.textContent, '测试已送达');

    const saveAlertsBtn = document.querySelector('[data-a3="save-alerts-btn"]');
    assert.ok(saveAlertsBtn);
    await act(async () => saveAlertsBtn.click());
    assert.ok(state.savedBark, '页头保存提醒设置按钮必须触发 saveBarkAlertSettings');

    // 切换到「补齐模型单价」页签 (?tab=pricing)
    const pricingTab = document.querySelector('[data-a3="tab-pricing"]');
    assert.ok(pricingTab);
    await act(async () => pricingTab.click());
    assert.ok(document.querySelector('[data-a3="pricing-page"]'), '点击补齐模型单价页签后必须切换视图');
    assert.match(document.body.textContent, /66\.7%/);
    const batchFillBtn = document.querySelector('[data-a3="fill-all-prices-btn"]');
    assert.ok(batchFillBtn, '补齐单价页签页头必须展示按参考价一键填好主按钮');
    await act(async () => batchFillBtn.click());
    assert.equal(state.appliedPrices.length, 1);
    assert.deepEqual(state.appliedPrices[0][0], {
      modelId: 'm1',
      modelName: 'gpt-4o',
      platformId: 'p1',
      inputPricePerMillion: 2.5,
      outputPricePerMillion: 10,
    });

    // 切换到「外观主题」页签 (?tab=appearance)，确认原有 3 项主题单选完整保留
    const appearanceTab = document.querySelector('[data-a3="tab-appearance"]');
    assert.ok(appearanceTab);
    await act(async () => appearanceTab.click());
    assert.ok(document.querySelector('[data-a3="appearance-page"]'));
    assert.match(document.body.textContent, /跟随系统/);
    assert.match(document.body.textContent, /浅色/);
    assert.match(document.body.textContent, /深色/);

    // 6. 缺价模型扫描失败时，/settings?tab=pricing 页头主按钮绝不能误报「已全部填好」
    state.failUnpricedModels = true;
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__proactiveRouter.MemoryRouter,
          { key: 'pricing-load-fail', initialEntries: ['/settings?tab=pricing'] },
          React.createElement(SettingsPage),
        ),
      );
    });
    const failedPricingBtn = document.querySelector('[data-a3="fill-all-prices-btn"]');
    assert.ok(failedPricingBtn);
    assert.equal(failedPricingBtn.textContent.trim(), '按参考价一键填好', '加载失败时主按钮不得误显示已全部填好');
    assert.equal(failedPricingBtn.disabled, true);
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
