import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('方案A前端闭环：三口袋组抽屉、扁平四策略模型池、调用方一键绑池、Bark告警与三步教程', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/platforms' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Event', 'MouseEvent'];
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};

  const { createRoot } = await import('react-dom/client');
  const router = await import('react-router-dom');
  globalThis.__planARouter = { ...router.default, ...router };

  const state = {
    savedPocketGroup: null,
    recoveredSlot: null,
    updatedStrategy: null,
    updatedWeight: null,
    quickRemovedOffering: null,
    boundCallerPayload: null,
    savedBark: null,
    testedBarkKinds: [],
    logicalModels: [
      {
        id: 'lm-chat-main',
        publicId: 'default-chat',
        name: '主力对话模型池',
        identityKind: 'fixed',
        aliases: [],
        modelType: 'chat',
        capabilities: ['chat'],
        allowedAppCallerCodes: [],
        defaultForAppCallerCodes: [],
        isDefaultForType: true,
        routingStrategy: 'weighted',
        enabled: true,
        displayOrder: 10,
        offerings: [
          {
            id: 'off-openai',
            logicalModelId: 'lm-chat-main',
            targetKind: 'model',
            targetId: 'mdl-gpt4o',
            targetName: 'gpt-4o',
            providerName: 'OpenAI',
            upstreamModelId: 'gpt-4o',
            enabled: true,
            priority: 10,
            weight: 80,
            queuePosition: 1,
            targetUsable: true,
            healthStatus: 0,
            consecutiveFailures: 0,
            consecutiveSuccesses: 5,
          },
          {
            id: 'off-backup',
            logicalModelId: 'lm-chat-main',
            targetKind: 'model',
            targetId: 'mdl-deepseek',
            targetName: 'deepseek-chat',
            providerName: 'DeepSeek',
            upstreamModelId: 'deepseek-chat',
            enabled: true,
            priority: 20,
            weight: 20,
            queuePosition: 2,
            targetUsable: true,
            healthStatus: 0,
            consecutiveFailures: 0,
            consecutiveSuccesses: 3,
          },
        ],
      },
    ],
    pocketGroups: [
      {
        id: 'pg-openai-1',
        platformId: 'plat-openai',
        platformName: 'OpenAI',
        name: '主力对话口袋组',
        isDefault: true,
        enabled: true,
        activePocketSlot: 2,
        allExhausted: false,
        boundModelCount: 1,
        boundModelNames: ['gpt-4o'],
        pockets: [
          {
            slot: 1,
            roleLabel: '1号主力口袋',
            label: '招行主卡',
            hasKey: true,
            keyFingerprint: 'sk-1…7Q2f',
            refillSchedule: 'daily:10:00,18:00',
            refillScheduleText: '每日 10:00 / 18:00',
            timezoneOffsetMinutes: 480,
            state: 'exhausted',
            isActiveCurrent: false,
            isRefillDue: false,
            lastErrorCode: 'QUOTA_EXCEEDED',
          },
          {
            slot: 2,
            roleLabel: '2号超限口袋',
            label: '超限备用卡',
            hasKey: true,
            keyFingerprint: 'sk-2…Xk3m',
            refillSchedule: 'daily:10:00,18:00',
            refillScheduleText: '每日 10:00 / 18:00',
            timezoneOffsetMinutes: 480,
            state: 'ready',
            isActiveCurrent: true,
            isRefillDue: false,
          },
        ],
      },
    ],
  };
  globalThis.__planAFixture = state;

  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);
  const cacheDir = await mkdtemp(join(tmpdir(), 'llmgw-plan-a-'));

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
        name: 'plan-a-fixture',
        enforce: 'pre',
        resolveId(id) {
          if (id === 'react-router-dom') return '\0plan-a-router';
        },
        load(id) {
          if (id === '\0plan-a-router') {
            return Object.keys(globalThis.__planARouter)
              .filter((n) => n !== 'default')
              .map((n) => `export const ${n}=globalThis.__planARouter.${n};`)
              .join('\n');
          }
          if (id.endsWith('/src/lib/auth.tsx')) {
            return 'export function useAuth(){return {tenant:{id:"t1",name:"MAP",role:"admin"}}}';
          }
          if (id.endsWith('/src/components/ConfirmDialog.tsx')) {
            return 'export function useDialogs(){return {confirm:async()=>true,promptText:async(o)=>o.requireExact}}';
          }
          if (id.endsWith('/src/lib/lifecycleApi.ts')) {
            return `
              export function resolveRouteBadgeClass(h, z=false){if(h==="disabled")return "a3-tag is-muted";if(h==="down"||h==="blocked")return "a3-tag is-err";if(z)return "a3-tag is-warn";return h==="live"?"a3-tag is-ok":"a3-tag is-acc";}
              export function formatRelativeTimeZh(){return "刚刚";}
              export async function previewCleanupDisabled(){return {success:true,data:{scope:"offerings",offerings:[],models:[],summary:{totalDisabledOfferings:0,safeOfferingCount:0,totalDisabledModels:0,unreferencedModelCount:0,safeModelCount:0}}}}
              export async function previewPinnedModelSync(){return {success:true,data:{autoSyncEnabled:true,intervalHours:24,totalCandidates:0,flagshipCount:0,scannedPlatforms:1,warnings:[],candidates:[]}}}
              export async function previewDelete(entityType, id){return {success:true,data:{entityType,id,name:id,subtitle:"",canDirectDelete:true,canOneClickUnbind:false,hardBlocked:false,blockers:[],replacementCandidates:[]}}}
              export async function unbindAndDelete(body){return {success:true,data:{deleted:true,entityType:body.entityType,id:body.id,detachedSummary:[]}}}
              export async function applyCleanupDisabled(){return {success:true,data:{deletedOfferings:0,deletedModels:0,detachedOfferings:0,detachedPoolRefs:0,skipped:[],message:"ok"}}}
              export async function applyPinnedModelSync(){return {success:true,data:{createdLogicalModels:0,createdPhysicalModels:0,createdOfferings:0,skippedExisting:0,syncedPublicIds:[],errors:[],message:"ok"}}}
            `;
          }
          if (id.endsWith('/src/lib/api.ts')) {
            return apiNames
              .map((name) => {
                if (name === 'getPlatforms') {
                  return 'export async function getPlatforms(){return {success:true,data:{items:[{id:"plat-openai",name:"OpenAI",platformType:"openai",apiUrl:"https://api.openai.com",enabled:true,hasKey:true,keyFingerprint:"sk-1…7Q2f",authority:"llm_gateway",sourceCollection:"llmgw_platforms"}]}}}';
                }
                if (name === 'getModels') {
                  return 'export async function getModels(){return {success:true,data:{items:[{id:"mdl-gpt4o",name:"GPT-4o",modelName:"gpt-4o",platformId:"plat-openai",enabled:true,hasKey:false,authority:"llm_gateway",sourceCollection:"llmgw_models",capabilities:[]},{id:"mdl-deepseek",name:"DeepSeek",modelName:"deepseek-chat",platformId:"plat-openai",enabled:true,hasKey:false,authority:"llm_gateway",sourceCollection:"llmgw_models",capabilities:[]}]}}}';
                }
                if (name === 'getLogicalModels') {
                  return 'export async function getLogicalModels(){return {success:true,data:{items:structuredClone(globalThis.__planAFixture.logicalModels)}}}';
                }
                if (name === 'getExchangeMeta') {
                  return 'export async function getExchangeMeta(){return {success:true,data:{modelTypes:[{value:"chat",label:"对话"}],transformerTypes:[],authSchemes:[]}}}';
                }
                if (name === 'getPocketGroups') {
                  return 'export async function getPocketGroups(){return {success:true,data:{items:structuredClone(globalThis.__planAFixture.pocketGroups)}}}';
                }
                if (name === 'updatePocketGroup') {
                  return 'export async function updatePocketGroup(id,body){globalThis.__planAFixture.savedPocketGroup={id,body};return {success:true,data:globalThis.__planAFixture.pocketGroups[0]}}';
                }
                if (name === 'recoverPocketSlot') {
                  return 'export async function recoverPocketSlot(id,slot){globalThis.__planAFixture.recoveredSlot={id,slot};globalThis.__planAFixture.pocketGroups[0].pockets[0].state="ready";return {success:true,data:{pocketGroupId:id,slot,recovered:true,elapsedMs:42,message:"1号主力口袋探测通过，已立即恢复可用并归位。",group:globalThis.__planAFixture.pocketGroups[0]}}}';
                }
                if (name === 'updateLogicalModel') {
                  return 'export async function updateLogicalModel(id,body){const f=globalThis.__planAFixture;if(body.routingStrategy){f.updatedStrategy=body.routingStrategy;f.logicalModels[0].routingStrategy=body.routingStrategy;}if(body.defaultForAppCallerCodes){f.boundCallerPayload={id,body};f.logicalModels[0].defaultForAppCallerCodes=body.defaultForAppCallerCodes;}return {success:true,data:structuredClone(f.logicalModels[0])}}';
                }
                if (name === 'updateModelOffering') {
                  return 'export async function updateModelOffering(lid,oid,body){const f=globalThis.__planAFixture;f.updatedWeight={lid,oid,weight:body.weight};const found=f.logicalModels[0].offerings.find(o=>o.id===oid);if(found&&body.weight!==undefined)found.weight=body.weight;return {success:true,data:structuredClone(found)}}';
                }
                if (name === 'setModelOfferingEnabled') {
                  return 'export async function setModelOfferingEnabled(lid,oid,enabled){const f=globalThis.__planAFixture;const found=f.logicalModels[0].offerings.find(o=>o.id===oid);if(found)found.enabled=enabled;return {success:true,data:{enabled}}}';
                }
                if (name === 'deleteModelOffering') {
                  return 'export async function deleteModelOffering(lid,oid){const f=globalThis.__planAFixture;f.quickRemovedOffering={lid,oid};f.logicalModels[0].offerings=f.logicalModels[0].offerings.filter(o=>o.id!==oid);return {success:true,data:{removed:true}}}';
                }
                if (name === 'getBarkAlertSettings') {
                  return 'export async function getBarkAlertSettings(){return {success:true,data:{enabled:true,serverUrl:"https://api.day.app",group:"MAP System-LLMGW",notifyOnPocketSwitch:true,notifyOnUpstreamFailover:true,notifyOnAllUnavailable:true,notifyOnRefillRecovered:true,cooldownMinutes:5,devices:[{id:"dev-1",name:"值班iPhone",keyFingerprint:"AbCd…9988",enabled:true}],recentDeliveries:[]}}}';
                }
                if (name === 'saveBarkAlertSettings') {
                  return 'export async function saveBarkAlertSettings(body){globalThis.__planAFixture.savedBark=body;return {success:true,data:{...body,devices:[{id:"dev-1",name:"值班iPhone",keyFingerprint:"AbCd…9988",enabled:true}],recentDeliveries:[]}}}';
                }
                if (name === 'testBarkAlert') {
                  return 'export async function testBarkAlert(body){globalThis.__planAFixture.testedBarkKinds.push(body.kind);return {success:true,data:{sentCount:1,succeededCount:1,summary:"已成功向 1 台设备送达 Bark 推送",deliveries:[]}}}';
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
  const setReactInputValue = (el, val) => {
    const proto = el instanceof dom.window.HTMLSelectElement
      ? dom.window.HTMLSelectElement.prototype
      : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter?.call(el, val);
    el.dispatchEvent(new dom.window.Event(el instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };

  try {
    const { PlatformsPage } = await server.ssrLoadModule('/src/pages/PlatformsPage.tsx');
    const { LogicalModelsPage } = await server.ssrLoadModule('/src/pages/LogicalModelsPage.tsx');
    const { AppCallerDefaultModel, AppCallerDefaultsProvider } = await server.ssrLoadModule('/src/components/AppCallerDefaultModel.tsx');
    const { BarkAlertCenterCard } = await server.ssrLoadModule('/src/components/a3/BarkAlertCenterCard.tsx');
    const { LearningCenterPage } = await server.ssrLoadModule('/src/pages/LearningCenterPage.tsx');

    root = createRoot(document.getElementById('root'));

    // 1. 上游页：展示三口袋状态胶囊 + 打开口袋组抽屉 + 财务提前充值立即探测归位
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__planARouter.MemoryRouter,
          { initialEntries: ['/platforms?open=pockets-plat-openai'] },
          React.createElement(PlatformsPage),
        ),
      );
    });
    assert.match(document.body.textContent, /主力对话口袋组/);
    assert.match(document.body.textContent, /2超限 在用/);
    const recoverBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('财务已提前充值，立即探测归位'));
    assert.ok(recoverBtn, '耗尽口袋必须展示立即探测归位按钮');
    await act(async () => recoverBtn.click());
    assert.deepEqual(state.recoveredSlot, { id: 'pg-openai-1', slot: 1 });

    // 验证添加第 4 号备用口袋并设置每月指定刷新日（18 号 / 23 号）不会被重置为每日预设
    const addSlotBtn = document.querySelector('[data-a3="add-pocket-slot"]');
    assert.ok(addSlotBtn, '应提供添加第 4 号备用口袋按钮');
    await act(async () => addSlotBtn.click());
    const slot1Sched = document.querySelector('select[aria-label="1号主力口袋 财务自动充值刷新时间"]');
    assert.ok(slot1Sched);
    await act(async () => setReactInputValue(slot1Sched, 'monthly'));
    const slot1Day = document.querySelector('select[aria-label="1号主力口袋 每月刷新日"]');
    assert.ok(slot1Day, '选择每月刷新后应展开 1~28 日选择器');
    await act(async () => setReactInputValue(slot1Day, '18'));
    const slot4Sched = document.querySelector('select[aria-label="4号备用口袋 财务自动充值刷新时间"]');
    assert.ok(slot4Sched, '应渲染第 4 号备用口袋表单');
    await act(async () => setReactInputValue(slot4Sched, 'monthly'));
    const slot4Day = document.querySelector('select[aria-label="4号备用口袋 每月刷新日"]');
    assert.ok(slot4Day);
    await act(async () => setReactInputValue(slot4Day, '23'));
    const savePocketBtn = document.querySelector('[data-a3="save-pocket-group"]');
    assert.ok(savePocketBtn);
    await act(async () => savePocketBtn.click());
    assert.equal(state.savedPocketGroup?.body?.pockets?.length, 4);
    assert.equal(state.savedPocketGroup?.body?.pockets?.[0]?.refillSchedule, 'monthly:18:00:00');
    assert.equal(state.savedPocketGroup?.body?.pockets?.[3]?.refillSchedule, 'monthly:23:00:00');

    // 2. 扁平模型池：四种策略卡片切换 + 0% 池内宕机兜底位滑块 + 免敲ID快速移除
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__planARouter.MemoryRouter,
          { initialEntries: ['/logical-models?publicId=default-chat'] },
          React.createElement(LogicalModelsPage),
        ),
      );
    });
    const viewBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '查看' || b.textContent.trim() === '收起');
    if (viewBtn && viewBtn.textContent.trim() === '查看') {
      await act(async () => viewBtn.click());
    }
    assert.ok(document.querySelector('[data-testid="flat-pool-workbench"]'), '展开模型池应显示扁平模型池工作台');

    const slider = document.querySelector('input[aria-label="DeepSeek 权重滑块"]');
    assert.ok(slider, '权重模式应渲染实时滑块');
    await act(async () => setReactInputValue(slider, '0'));
    const applyWeightBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '应用');
    assert.ok(applyWeightBtn, '滑到 0 应出现应用按钮');
    await act(async () => applyWeightBtn.click());
    assert.equal(state.updatedWeight.weight, 0);

    const rrCard = document.querySelector('[data-testid="pool-strategy-round_robin"]');
    assert.ok(rrCard);
    await act(async () => rrCard.click());
    assert.equal(state.updatedStrategy, 'round_robin');

    assert.equal(document.querySelectorAll('.lg-logical-model-route-detail').length, 2, '上游线路应只渲染一次、不再重复绘制两遍');
    const rmBtns = [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === '删除线路');
    assert.ok(rmBtns.length >= 2);
    await act(async () => rmBtns[1].click());
    const confirmDelBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '确认删除');
    assert.ok(confirmDelBtn, '应打开 SmartDeleteDialog 确认删除');
    await act(async () => confirmDelBtn.click());
    assert.deepEqual(state.quickRemovedOffering, { lid: 'lm-chat-main', oid: 'off-backup' });

    // 3. 调用方 1:1 下拉一键绑池
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__planARouter.MemoryRouter,
          { initialEntries: ['/app-callers'] },
          React.createElement(
            AppCallerDefaultsProvider,
            { returnSearch: '' },
            React.createElement(AppCallerDefaultModel, {
              item: { appCallerCode: 'prd-agent.chat::chat', requestType: 'chat' },
            }),
          ),
        ),
      );
    });
    const callerSelect = document.querySelector('select[aria-label="prd-agent.chat::chat 直接对接模型池"]');
    assert.ok(callerSelect, '调用方行内应提供 1:1 模型池下拉选择器');
    await act(async () => setReactInputValue(callerSelect, 'lm-chat-main'));
    assert.deepEqual(state.boundCallerPayload?.body?.defaultForAppCallerCodes, ['prd-agent.chat::chat']);

    // 4. Bark 手机告警中心：保存与分级测试推送
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__planARouter.MemoryRouter,
          { initialEntries: ['/gateway-settings'] },
          React.createElement(BarkAlertCenterCard),
        ),
      );
    });
    const testAnomalyPushBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('发一条测试提醒'));
    const testCriticalPushBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('测试紧急强响铃'));
    const saveBarkBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('保存提醒设置'));
    assert.ok(testAnomalyPushBtn && testCriticalPushBtn && saveBarkBtn);
    await act(async () => testAnomalyPushBtn.click());
    await act(async () => testCriticalPushBtn.click());
    assert.deepEqual(state.testedBarkKinds, ['caller_anomaly', 'all_unavailable']);
    await act(async () => saveBarkBtn.click());
    assert.equal(state.savedBark?.notifyOnCallerAnomaly, true);

    // 5. 学习中心：展示四大用户故事入口卡片、展开版三步配好指南且保留 10 个概念索引
    await act(async () => {
      root.render(
        React.createElement(
          globalThis.__planARouter.MemoryRouter,
          { initialEntries: ['/learn'] },
          React.createElement(LearningCenterPage),
        ),
      );
    });
    assert.equal(document.querySelectorAll('[data-story-card]').length, 4);
    assert.match(document.body.textContent, /第一次初始化/);
    assert.match(document.body.textContent, /日常运营与换模型/);
    assert.match(document.body.textContent, /异常应急排查/);
    assert.match(document.body.textContent, /团队与正式上线/);
    assert.match(document.body.textContent, /三步配好不断流网关/);
    assert.equal(document.querySelectorAll('.lg-topic-grid > *').length, 10);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
    dom.window.close();
    for (const name of names) globalThis[name] = previous[name];
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else delete globalThis.navigator;
    delete globalThis.__planAFixture;
    delete globalThis.__planARouter;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
