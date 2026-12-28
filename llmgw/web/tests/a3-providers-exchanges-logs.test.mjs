import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('A3 供应方密钥闭环、转接上游复用与请求记录 purpose 打标筛选', async () => {
  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/platforms', pretendToBeVisual: true });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'ClipboardEvent', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage'];
  const previous = Object.fromEntries(names.map((n) => [n, globalThis[n]]));
  for (const n of names) if (dom.window[n]) globalThis[n] = dom.window[n];
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import('react-dom/client');
  const routerModule = await import('react-router-dom');
  globalThis.__a3TestRouter = { ...routerModule.default, ...routerModule };

  const state = {
    role: 'owner',
    keyOverviewThrows: false,
    calls: [],
    platforms: [
      { id: 'pv-err', name: 'OpenRouter', platformType: 'openai', apiUrl: 'https://openrouter.ai/api/v1', enabled: true, hasKey: true, keyStatus: 'ok', authority: 'llm_gateway', maxConcurrency: 20 },
      { id: 'pv-unreadable', name: 'DeepSeek', platformType: 'openai', apiUrl: 'https://api.deepseek.com/v1', enabled: true, hasKey: true, keyStatus: 'unreadable', authority: 'llm_gateway', maxConcurrency: 20 },
      { id: 'pv-missing', name: 'Anthropic', platformType: 'claude', apiUrl: 'https://api.anthropic.com/v1', enabled: true, hasKey: false, keyStatus: 'missing', authority: 'llm_gateway', maxConcurrency: 20 },
    ],
    providerKeyOverview: {
      revealFingerprint: true,
      generatedAt: '2026-12-20T09:00:00Z',
      items: [
        {
          platformId: 'pv-err',
          keyStatus: 'ok',
          keyFingerprint: 'sk-or-…9c2a',
          keyRecordedAt: '2026-12-01T08:00:00Z',
          keyRecordedBy: 'admin',
          verification: { state: 'err', text: '上游拒绝（403）', failureKind: 'auth', httpStatus: 403, at: '2026-12-20T08:50:00Z', elapsedMs: 210, consecutiveFailures: 2, trigger: 'schedule' },
          modelCount: 5,
          enabledModelCount: 5,
          inheritModelCount: 4,
          ownKeyModelCount: 1,
          calls24h: 2400,
          failed24h: 30,
          successRate24h: 98.8,
          lastCallAt: '2026-12-20T08:55:00Z',
          keyHistory: [{ action: 'rotate', fingerprint: 'sk-or-…9c2a', previousFingerprint: 'sk-or-…1100', at: '2026-12-01T08:00:00Z', actor: 'admin', rotationTestId: 'rt-done', testSummary: '测试 4 个型号，3 个通过' }],
          verificationSchedule: { enabled: true, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin' },
        },
        {
          platformId: 'pv-unreadable',
          keyStatus: 'unreadable',
          keyFingerprint: null,
          keyRecordedAt: null,
          keyRecordedBy: null,
          verification: { state: 'unreadable', text: '密文无法解密', failureKind: 'crypto', httpStatus: null, at: null, elapsedMs: null, consecutiveFailures: 1, trigger: null },
          modelCount: 2,
          enabledModelCount: 2,
          inheritModelCount: 2,
          ownKeyModelCount: 0,
          calls24h: 0,
          failed24h: 0,
          successRate24h: null,
          lastCallAt: null,
          keyHistory: [],
          verificationSchedule: { enabled: true, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin' },
        },
        {
          platformId: 'pv-missing',
          keyStatus: 'missing',
          keyFingerprint: null,
          keyRecordedAt: null,
          keyRecordedBy: null,
          verification: { state: 'missing', text: '未配置密钥', failureKind: null, httpStatus: null, at: null, elapsedMs: null, consecutiveFailures: 0, trigger: null },
          modelCount: 0,
          enabledModelCount: 0,
          inheritModelCount: 0,
          ownKeyModelCount: 0,
          calls24h: 0,
          failed24h: 0,
          successRate24h: null,
          lastCallAt: null,
          keyHistory: [],
          verificationSchedule: { enabled: true, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin' },
        },
      ],
    },
    exchanges: [
      { id: 'ex-1', name: 'Gemini 原生转接', version: 2, models: [{ modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', modelType: 'chat', enabled: true }], modelAlias: '', modelAliases: [], targetUrl: 'https://generativelanguage.googleapis.com/v1beta', targetAuthScheme: 'x-goog-api-key', transformerType: 'gemini-native', enabled: true, hasKey: true, authority: 'llm_gateway', sourceCollection: 'llmgw_model_exchanges' },
    ],
    exchangeKeyOverview: {
      revealFingerprint: true,
      generatedAt: '2026-12-20T09:00:00Z',
      items: [
        {
          exchangeId: 'ex-1',
          keyStatus: 'ok',
          keyFingerprint: 'AIzaSy…8f3K',
          keyRecordedAt: '2026-12-10T08:00:00Z',
          keyRecordedBy: 'owner',
          verification: { state: 'ok', text: '验证通过', failureKind: null, httpStatus: 200, at: '2026-12-20T08:40:00Z', elapsedMs: 165, consecutiveFailures: 0, trigger: 'schedule' },
          keyHistory: [],
        },
      ],
    },
    logQueries: [],
    logs: [
      { id: 'log-kv', requestId: 'req-kv-1', provider: 'OpenRouter', platformName: 'OpenRouter', model: 'gpt-4o-mini', appCallerCode: 'system.key-check', status: 'succeeded', statusCode: 200, startedAt: '2026-12-20T08:50:00Z', durationMs: 180, requestPurpose: 'key-verification' },
      { id: 'log-mt', requestId: 'req-mt-1', provider: 'OpenRouter', platformName: 'OpenRouter', model: 'gpt-4o', appCallerCode: 'system.model-test', status: 'succeeded', statusCode: 200, startedAt: '2026-12-20T08:51:00Z', durationMs: 320, requestPurpose: 'model-test' },
    ],
    modelTests: {
      retentionDays: 30,
      estimates: { minimal: { calls: 1, costUsd: 0.0001 } },
      probe: { enabled: false, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin', estMonthlyCostUsd: 0.14, lastRunAt: null, lastState: null },
      items: [
        { id: 'mt-1', trigger: 'manual', via: 'public', state: 'ok', httpStatus: 200, firstTokenMs: 410, totalMs: 988, costUsd: 0.0001, detail: '你好', requestId: 'req-hist-1', at: '2026-12-20T08:00:00Z' },
      ],
    },
  };
  globalThis.__a3TestState = state;

  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);

  const server = await createServer({
    root: rootDir,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'a3-providers-exchanges-logs-fixture',
      enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0a3-test-router'; },
      load(id) {
        if (id === '\0a3-test-router') {
          return Object.keys(globalThis.__a3TestRouter).filter((n) => n !== 'default').map((n) => `export const ${n}=globalThis.__a3TestRouter.${n};`).join('\n');
        }
        if (id.endsWith('/src/lib/auth.tsx')) {
          return 'export function useAuth(){return {tenant:{id:"t1",role:globalThis.__a3TestState.role,teamIds:[]},user:{username:"owner"}}};export const useOptionalAuth=useAuth;';
        }
        if (id.endsWith('/src/components/ConfirmDialog.tsx')) {
          return 'export function useDialogs(){return {confirm:async()=>true,promptText:async()=>null}}';
        }
        if (id.endsWith('/src/lib/api.ts')) {
          return apiNames.map((name) => {
            if (name === 'getPlatforms') return 'export async function getPlatforms(){return {success:true,data:{items:globalThis.__a3TestState.platforms,total:globalThis.__a3TestState.platforms.length}}}';
            if (name === 'getProviderKeyOverview') return 'export async function getProviderKeyOverview(){if(globalThis.__a3TestState.keyOverviewThrows)throw new Error("key-loop down");return {success:true,data:globalThis.__a3TestState.providerKeyOverview}}';
            if (name === 'verifyProviderKeys') return 'export async function verifyProviderKeys(){globalThis.__a3TestState.calls.push({op:"verifyAll"});return {success:true,data:globalThis.__a3TestState.providerKeyOverview}}';
            if (name === 'checkApiKey') return 'export async function checkApiKey(type,id,body){globalThis.__a3TestState.calls.push({op:"checkKey",type,id,hasKey:!!body.apiKey,useStoredKey:!!body.useStoredKey});return {success:true,data:{checkId:"chk-1",passed:true,elapsedMs:420,candidateFingerprint:"sk-new-…4f9a",steps:[{id:"connect",label:"连接上游",state:"ok",result:"120 ms",elapsedMs:120,httpStatus:200,reason:null,next:null},{id:"auth",label:"鉴权与额度",state:"ok",result:"200",elapsedMs:90,httpStatus:200,reason:null,next:null},{id:"models",label:"型号覆盖",state:"ok",result:"覆盖 4 / 4",elapsedMs:100,httpStatus:200,reason:null,next:null},{id:"invoke",label:"试调用",state:"ok",result:"110 ms",elapsedMs:110,httpStatus:200,reason:null,next:null}],plan:{top:{count:4,coveragePct:96,estSeconds:8,estCostUsd:0.002,modelNames:["gpt-4o-mini"]},all:{count:4,coveragePct:100,estSeconds:8,estCostUsd:0.002,modelNames:["gpt-4o-mini"]}}}}}';
            if (name === 'rotatePlatformApiKeyWithTest') return 'export async function rotatePlatformApiKeyWithTest(id,body){globalThis.__a3TestState.calls.push({op:"rotatePlatform",id,testScope:body.testScope});return {success:true,data:{...globalThis.__a3TestState.platforms[0],rotationTestId:"rt-done"}}}';
            if (name === 'rotateExchangeApiKeyWithTest') return 'export async function rotateExchangeApiKeyWithTest(id,body){globalThis.__a3TestState.calls.push({op:"rotateExchange",id,testScope:body.testScope});return {success:true,data:{...globalThis.__a3TestState.exchanges[0],rotationTestId:"rt-done"}}}';
            if (name === 'getRotationTest') return 'export async function getRotationTest(id){return {success:true,data:{id,targetType:"platform",targetId:"pv-err",targetName:"OpenRouter",scope:"top",trigger:"rotation",status:"finished",total:2,done:2,passed:1,failed:1,elapsedMs:1800,costUsd:0.0012,coverage:"近 7 天调用量前 10 的型号",oldFingerprint:"sk-or-…9c2a",newFingerprint:"sk-new-…4f9a",actor:"owner",startedAt:"2026-12-20T09:01:00Z",finishedAt:"2026-12-20T09:01:02Z",items:[{modelId:"m-fail",modelName:"claude-3.7",displayName:"Claude 3.7",state:"err",httpStatus:403,elapsedMs:210,costUsd:0,failureKind:"auth",reason:"该密钥未开通此型号权限。",next:"可改用专属密钥或停用。",requestId:"req-1"},{modelId:"m-ok",modelName:"gpt-4o-mini",displayName:"GPT-4o mini",state:"ok",httpStatus:200,elapsedMs:340,costUsd:0.0012,failureKind:null,reason:null,next:null,requestId:"req-2"}]}}}';
            if (name === 'setModelEnabled') return 'export async function setModelEnabled(id,enabled){globalThis.__a3TestState.calls.push({op:"setModelEnabled",id,enabled});return {success:true,data:{id,enabled}}}';
            if (name === 'getExchanges') return 'export async function getExchanges(){return {success:true,data:{items:globalThis.__a3TestState.exchanges,total:1}}}';
            if (name === 'getExchangeMeta') return 'export async function getExchangeMeta(){return {success:true,data:{transformerTypes:[{value:"gemini-native",label:"Gemini"}],authSchemes:[{value:"x-goog-api-key",label:"x-goog-api-key"}],modelTypes:[{value:"chat",label:"对话"}]}}}';
            if (name === 'getExchangeKeyOverview') return 'export async function getExchangeKeyOverview(){return {success:true,data:globalThis.__a3TestState.exchangeKeyOverview}}';
            if (name === 'getImageLayeringCapability') return 'export async function getImageLayeringCapability(){return {success:true,data:{state:"not-installed"}}}';
            if (name === 'getLogs') return 'export async function getLogs(params){globalThis.__a3TestState.logQueries.push(params);const list=params.purpose?globalThis.__a3TestState.logs.filter(x=>x.requestPurpose===params.purpose):globalThis.__a3TestState.logs;return {success:true,data:{items:list,total:list.length,page:1,pageSize:30}}}';
            if (name === 'getLogsMeta') return 'export async function getLogsMeta(){return {success:true,data:{models:[],statuses:["succeeded"],providers:["OpenRouter"],appCallers:[],transports:[],requestTypes:[],operations:[],sourceSystems:[],ingressProtocols:[],modelPolicies:[],serviceKeyIds:[],clientCodes:[],environments:[]}}}';
            if (name === 'getLogsSummary') return 'export async function getLogsSummary(){return {success:true,data:{total:2,upstreamCalls:2,succeeded:2,failed:0,totalTokens:100,pricedRequests:2,unknownCostRequests:0,priceCoveragePercent:100,estimatedCostUsd:0.001}}}';
            if (name === 'getLogDetail') return 'export async function getLogDetail(id){const found=globalThis.__a3TestState.logs.find(x=>x.id===id)||globalThis.__a3TestState.logs[0];return {success:true,data:{...found,upstreamCallCount:1,statusQueryCount:0,outputImages:[],providerAttempts:[],routerTrace:{isFallback:false,droppedParameters:[],steps:[]}}}}';
            if (name === 'getModelTests') return 'export async function getModelTests(){return {success:true,data:globalThis.__a3TestState.modelTests}}';
            return `export async function ${name}(){return {success:true,data:{items:[]}}}`;
          }).join('\n');
        }
      },
    }],
  });

  let root;
  const { MemoryRouter, Routes, Route, useLocation } = globalThis.__a3TestRouter;
  let currentUrl = '';
  function UrlProbe() {
    const loc = useLocation();
    currentUrl = `${loc.pathname}${loc.search}`;
    return null;
  }
  const click = async (el) => { assert.ok(el, '缺少目标元素'); await act(async () => el.click()); };
  const fillInput = async (el, val) => {
    assert.ok(el, '缺少输入框');
    await act(async () => {
      el.focus();
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, val);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };

  try {
    const { PlatformsPage } = await server.ssrLoadModule('/src/pages/PlatformsPage.tsx');
    const { ExchangesPage } = await server.ssrLoadModule('/src/pages/ExchangesPage.tsx');
    const { LogsView } = await server.ssrLoadModule('/src/components/LogsView.tsx');
    const { ModelTestPane } = await server.ssrLoadModule('/src/components/a3/ModelTestPane.tsx');
    const { evaluateProviderHealth, buildFallbackVerification } = await server.ssrLoadModule('/src/lib/providerHealthPolicy.ts');

    // 0. D1 供应方异常归因与自相矛盾拦截单测
    const fixedNow = Date.parse('2026-12-20T09:00:00Z');
    const okVerify = { state: 'ok', text: '验证通过', failureKind: null, httpStatus: 200, at: '2026-12-20T08:40:00Z', elapsedMs: 150, consecutiveFailures: 0, trigger: 'schedule' };
    // (a) 验证通过 + 近 24h 0 调用 + 几周前陈旧失败记录（对应线上 OpenRouter 场景）：绝不标调用异常、不出提示
    const staleOpenRouter = evaluateProviderHealth({
      platform: { enabled: true, authority: 'llm_gateway', apiUrl: 'https://openrouter.ai/api/v1', recentCallStatus: 'rejected', recentCallAt: '2026-12-01T10:00:00Z' },
      overview: { calls24h: 0, failed24h: 0, lastCallAt: null, lastCallStatus24h: null, lastCallHttpStatus24h: null, keyRecordedAt: '2026-12-01T08:00:00Z' },
      keyStatus: 'ok',
      verify: okVerify,
      inheritCount: 4,
      nowMs: fixedNow,
    });
    assert.equal(staleOpenRouter.statusKind, 'ok');
    assert.equal(staleOpenRouter.alertMessage, null);
    // 降级态（ov == null，key-loop 概览不可用）时，沿用 PlatformItem 最近调用状态并按调用失败文案（非密钥验证失败）提示
    const fallbackErr = buildFallbackVerification({ recentCallStatus: 'quota_exhausted', recentCallAt: '2026-11-01T10:00:00Z', updatedAt: null }, 'ok');
    assert.equal(fallbackErr.state, 'err');
    const degradedDecision = evaluateProviderHealth({
      platform: { enabled: true, authority: 'llm_gateway', apiUrl: 'https://example.test/v1', recentCallStatus: 'quota_exhausted', recentCallAt: '2026-11-01T10:00:00Z' },
      overview: null,
      keyStatus: 'ok',
      verify: fallbackErr,
      inheritCount: 3,
      nowMs: fixedNow,
    });
    assert.equal(degradedDecision.statusKind, 'err');
    assert.match(degradedDecision.alertMessage, /最近一次调用于 \d{2}\/\d{2} \d{2}:\d{2} 失败（余额或额度不足），3 个型号受影响/);
    assert.equal(degradedDecision.alertMessage.includes('验证通过'), false);
    // (b) 验证通过 + 近 24h 1500 次调用中偶发 2 次失败但最近一次调用已成功（对应线上 OpenAI 99.9% 场景）：不标调用异常
    const mostlyHealthy = evaluateProviderHealth({
      platform: { enabled: true, authority: 'llm_gateway', apiUrl: 'https://api.openai.com/v1', recentCallStatus: 'succeeded', recentCallAt: '2026-12-20T08:59:00Z' },
      overview: { calls24h: 1500, failed24h: 2, lastCallAt: '2026-12-20T08:59:00Z', lastCallStatus24h: 'succeeded', lastCallHttpStatus24h: 200, keyRecordedAt: '2026-12-01T08:00:00Z' },
      keyStatus: 'ok',
      verify: okVerify,
      inheritCount: 12,
      nowMs: fixedNow,
    });
    assert.equal(mostlyHealthy.statusKind, 'ok');
    assert.equal(mostlyHealthy.alertMessage, null);
    // (c) 近 24h 最近一次调用失败：提示只写单一具体原因 + 时刻 + HTTP 状态码，绝不含「验证通过」
    const recentCallFailed = evaluateProviderHealth({
      platform: { enabled: true, authority: 'llm_gateway', apiUrl: 'https://openrouter.ai/api/v1', recentCallStatus: 'rejected', recentCallAt: '2026-12-19T16:02:00Z' },
      overview: { calls24h: 4, failed24h: 1, lastCallAt: '2026-12-19T16:02:00Z', lastCallStatus24h: 'failed', lastCallHttpStatus24h: 403, keyRecordedAt: '2026-12-01T08:00:00Z' },
      keyStatus: 'ok',
      verify: okVerify,
      inheritCount: 4,
      nowMs: fixedNow,
    });
    assert.equal(recentCallFailed.statusKind, 'err');
    assert.match(recentCallFailed.alertMessage, /最近一次调用于 \d{2}\/\d{2} \d{2}:\d{2} 失败（HTTP 403），4 个型号受影响/);
    assert.equal(recentCallFailed.alertMessage.includes('验证通过'), false);
    assert.equal(recentCallFailed.alertMessage.includes('密钥验证或最近调用异常'), false);
    // (d) 失败之后已重新录入新密钥且新密钥验证通过：不再拿旧密钥的失败报警
    const rotatedAfterFail = evaluateProviderHealth({
      platform: { enabled: true, authority: 'llm_gateway', apiUrl: 'https://openrouter.ai/api/v1', recentCallStatus: 'rejected', recentCallAt: '2026-12-19T16:02:00Z' },
      overview: { calls24h: 4, failed24h: 1, lastCallAt: '2026-12-19T16:02:00Z', lastCallStatus24h: 'failed', lastCallHttpStatus24h: 403, keyRecordedAt: '2026-12-20T08:00:00Z' },
      keyStatus: 'ok',
      verify: okVerify,
      inheritCount: 4,
      nowMs: fixedNow,
    });
    assert.equal(rotatedAfterFail.statusKind, 'ok');
    assert.equal(rotatedAfterFail.alertMessage, null);

    // 1. 供应方页：指纹、异常标记、顶部异常直达替换、验证与自动测试闭环
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/platforms'] },
          React.createElement(UrlProbe),
          React.createElement(Routes, null,
            React.createElement(Route, { path: '/platforms', element: React.createElement(PlatformsPage) }),
            React.createElement(Route, { path: '/models', element: React.createElement('div', { id: 'models-dest' }, '模型页') }),
          ),
        ),
      );
    });

    const rows = document.querySelectorAll('[data-a3="provider-row"]');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].querySelector('[data-a3="fingerprint"]').textContent, 'sk-or-…9c2a');
    assert.ok(rows[0].textContent.includes('1 个用专属密钥'));
    assert.equal(rows[0].querySelector('[data-a3="provider-replace"]').textContent.trim(), '替换密钥');
    assert.ok(rows[1].textContent.includes('无法解密'));
    assert.equal(rows[1].querySelector('[data-a3="provider-replace"]').textContent.trim(), '重新录入');
    assert.ok(rows[2].textContent.includes('未配置'));
    assert.equal(rows[2].querySelector('[data-a3="provider-replace"]').textContent.trim(), '填写密钥');

    // A-25 & D1: 顶部异常提示按优先级写明单一具体原因（pv-unreadable 无法解密优先于 pv-err 验证失败），且可直达替换抽屉
    const noticeText = document.querySelector('[data-a3="notice-key"]').textContent;
    assert.equal(noticeText.includes('验证通过'), false, '顶部异常横幅绝不出现自相矛盾的「验证通过」');
    assert.ok(noticeText.includes('DeepSeek 的通讯密钥当前无法解密'), '无法解密优先级最高且写明单一具体原因');
    // 将全部供应方设为验证通过且近 24h 无失败时，不出顶部提示、状态列显示「启用」而非「调用异常」
    const savedPlatforms = state.platforms;
    const savedOverviewItems = state.providerKeyOverview.items;
    state.platforms = [
      { id: 'pv-ok', name: 'OpenRouter', platformType: 'openai', apiUrl: 'https://openrouter.ai/api/v1', enabled: true, hasKey: true, keyStatus: 'ok', authority: 'llm_gateway', maxConcurrency: 20, recentCallStatus: 'rejected', recentCallAt: '2026-12-01T10:00:00Z' },
    ];
    state.providerKeyOverview.items = [
      {
        platformId: 'pv-ok',
        keyStatus: 'ok',
        keyFingerprint: 'sk-or-…42af',
        keyRecordedAt: '2026-12-01T08:00:00Z',
        keyRecordedBy: 'admin',
        verification: okVerify,
        modelCount: 2,
        enabledModelCount: 2,
        inheritModelCount: 2,
        ownKeyModelCount: 0,
        calls24h: 0,
        failed24h: 0,
        successRate24h: null,
        lastCallAt: null,
        lastCallStatus24h: null,
        lastCallHttpStatus24h: null,
        keyHistory: [],
        verificationSchedule: { enabled: true, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin' },
      },
    ];
    await act(async () => root.unmount());
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/platforms'] }, React.createElement(PlatformsPage)));
    });
    assert.equal(document.querySelector('[data-a3="notice-key"]'), null, '验证通过且近 24h 无失败时不出顶部异常横幅');
    const okRowText = document.querySelector('[data-a3="provider-row"]').textContent;
    assert.ok(okRowText.includes('启用'), '验证通过且近 24h 无失败时状态显示启用');
    assert.equal(okRowText.includes('调用异常'), false, '绝不误标调用异常');
    // 恢复异常夹具继续测试替换闭环（只留 pv-err 验证失败以便点 notice-replace 直达 OpenRouter）
    state.platforms = savedPlatforms.filter((p) => p.id !== 'pv-unreadable');
    state.providerKeyOverview.items = savedOverviewItems.filter((i) => i.platformId !== 'pv-unreadable');
    await act(async () => root.unmount());
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/platforms'] },
          React.createElement(UrlProbe),
          React.createElement(Routes, null,
            React.createElement(Route, { path: '/platforms', element: React.createElement(PlatformsPage) }),
            React.createElement(Route, { path: '/models', element: React.createElement('div', { id: 'models-dest' }, '模型页') }),
          ),
        ),
      );
    });
    const verifyErrNotice = document.querySelector('[data-a3="notice-key"]').textContent;
    assert.match(verifyErrNotice, /OpenRouter 的密钥于 \d{2}\/\d{2} \d{2}:\d{2} 验证失败（HTTP 403 · 上游拒绝（403）），4 个型号受影响/);

    await click(document.querySelector('[data-a3="notice-replace"]'));
    const replaceDrawer = document.querySelector('[data-a3="replace-drawer"]');
    assert.ok(replaceDrawer, '打开替换密钥抽屉');
    assert.equal(replaceDrawer.querySelector('[data-a3="save-test"]').disabled, true, '验证前保存按钮禁用');

    await fillInput(replaceDrawer.querySelector('[data-a3="new-key-input"]'), 'sk-test-candidate-do-not-leak');
    assert.equal(document.body.textContent.includes('sk-test-candidate-do-not-leak'), false, '任何界面不回显完整候选密钥');
    assert.ok(replaceDrawer.textContent.includes('sk-new-…4f9a'), '只显示服务端返回的头尾指纹');
    assert.equal(replaceDrawer.querySelector('[data-a3="scope-top"]').checked, true, '默认选中调用量最高的 10 个型号');
    assert.equal(replaceDrawer.querySelector('[data-a3="save-test"]').disabled, false, '四步验证通过后允许保存');

    await click(replaceDrawer.querySelector('[data-a3="save-test"]'));
    assert.deepEqual(state.calls.find((c) => c.op === 'rotatePlatform'), { op: 'rotatePlatform', id: 'pv-err', testScope: 'top' });

    // A-31–A-33: 自动切换到 RotationDrawer 结果
    const rotDrawer = document.querySelector('[data-a3="rotation-drawer"]');
    assert.ok(rotDrawer, '保存后进入自动测试抽屉');
    assert.ok(rotDrawer.textContent.includes('测试请求在请求记录里标为「密钥验证」，不计入调用方预算与限额'));
    const failItem = rotDrawer.querySelector('[data-a3="fail-item"]');
    assert.ok(failItem.textContent.includes('Claude 3.7'));
    await click([...failItem.querySelectorAll('button')].find((b) => b.textContent.trim() === '停用'));
    assert.deepEqual(state.calls.at(-1), { op: 'setModelEnabled', id: 'm-fail', enabled: false });
    await click([...failItem.querySelectorAll('button')].find((b) => b.textContent.includes('改用专属密钥')));
    assert.equal(currentUrl, '/models?open=key-m-fail', '改用专属密钥跳转到模型页对应型号抽屉');

    await act(async () => root.unmount());

    state.platforms = savedPlatforms;
    state.providerKeyOverview.items = savedOverviewItems;

    // 2. A-06 & A-07: viewer 隐藏指纹 + getProviderKeyOverview 异常时优雅降级不白屏
    state.role = 'viewer';
    state.keyOverviewThrows = true;
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/platforms'] }, React.createElement(PlatformsPage)));
    });
    assert.equal(document.querySelectorAll('[data-a3="provider-row"]').length, 3, 'key-loop 失败退化为 getPlatforms 数据不白屏');
    assert.equal(document.querySelector('[data-a3="fingerprint"]'), null, '无 ConfigWrite 权限不显示指纹');
    state.keyOverviewThrows = false;
    await act(async () => root.unmount());

    // 3. F15 转接上游：viewer 不显示指纹，owner 显示指纹并复用 ReplaceKeyDrawer
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/exchanges'] }, React.createElement(ExchangesPage)));
    });
    assert.equal(document.querySelector('[data-a3="fingerprint"]'), null, '转接上游对只读角色隐藏指纹');
    await act(async () => root.unmount());

    state.role = 'owner';
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/exchanges'] }, React.createElement(ExchangesPage)));
    });
    assert.equal(document.querySelector('[data-a3="fingerprint"]').textContent, 'AIzaSy…8f3K');
    await click(document.querySelector('[data-a3="exchange-replace"]'));
    const exReplace = document.querySelector('[data-a3="replace-drawer"]');
    assert.ok(exReplace, '转接上游复用 ReplaceKeyDrawer');
    await fillInput(exReplace.querySelector('[data-a3="new-key-input"]'), 'AIza-candidate-only');
    await click(exReplace.querySelector('[data-a3="save-test"]'));
    assert.deepEqual(state.calls.find((c) => c.op === 'rotateExchange'), { op: 'rotateExchange', id: 'ex-1', testScope: 'top' });
    await act(async () => root.unmount());

    // 4. 请求记录打标：?purpose=key-verification 透传、弱色标签展示与筛选清除
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/logs?purpose=key-verification&group=none'] },
          React.createElement(UrlProbe),
          React.createElement(LogsView),
        ),
      );
    });
    assert.equal(state.logQueries.at(-1).purpose, 'key-verification', 'URL purpose 参数透传给 GET /gw/logs');
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 1);
    assert.equal(document.querySelector('.lg-log-purpose-tag').textContent, '密钥验证');

    // 打开详情抽屉核对标签
    await click(document.querySelector('.lg-log-table-row'));
    const detailDialog = document.querySelector('[role="dialog"][aria-label="请求详情"]');
    assert.ok(detailDialog.textContent.includes('密钥验证'), '详情抽屉显示密钥验证标签');
    await click(detailDialog.querySelector('[aria-label="关闭详情"]'));

    // 清除用途筛选后展示全部记录，同时看到密钥验证与型号测试两枚标签
    await click(document.querySelector('.lg-log-purpose-clear'));
    assert.equal(new URLSearchParams(currentUrl.split('?')[1] || '').get('purpose'), null);
    const purposeTags = [...document.querySelectorAll('.lg-log-purpose-tag')].map((n) => n.textContent);
    assert.deepEqual(purposeTags, ['密钥验证', '型号测试']);
    await act(async () => root.unmount());

    // 5. D4 型号测试分页：单行公开模型路径提示 + 有测试历史时「最近一次结果」展示最近记录摘要而非空态
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/models'] },
          React.createElement(ModelTestPane, {
            modelId: 'm-1',
            publicId: 'default-chat-curated',
            providerName: 'OpenAI',
            canRun: true,
          }),
        ),
      );
    });
    const publicBtn = document.querySelector('.a3-segwide button');
    assert.equal(publicBtn.getAttribute('title'), '经公开模型 default-chat-curated', '调用路径按钮悬停展示完整公开模型标识');
    assert.equal(publicBtn.querySelector('.a3-segwide-id').textContent, 'default-chat-curated');
    const latestSummary = document.querySelector('[data-a3="latest-history-summary"]');
    assert.ok(latestSummary, '有测试历史时「最近一次结果」展示最近一次历史摘要');
    assert.ok(latestSummary.textContent.includes('200'));
    assert.ok(latestSummary.textContent.includes('988 ms'));
    assert.equal(document.body.textContent.includes('还没有运行过测试'), false, '有历史记录时不显示空态提示');
    await act(async () => root.unmount());

    state.modelTests = { ...state.modelTests, items: [] };
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/models'] },
          React.createElement(ModelTestPane, {
            modelId: 'm-empty',
            publicId: 'default-chat-curated',
            providerName: 'OpenAI',
            canRun: true,
          }),
        ),
      );
    });
    assert.equal(document.querySelector('[data-a3="latest-history-summary"]'), null, '测试历史为空时不渲染摘要卡片');
    assert.ok(document.body.textContent.includes('还没有运行过测试'), '测试历史为空时显示空态说明');
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const n of names) globalThis[n] = previous[n];
    delete globalThis.__a3TestRouter;
    delete globalThis.__a3TestState;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
