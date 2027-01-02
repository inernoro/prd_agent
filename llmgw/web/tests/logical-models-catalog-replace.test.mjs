import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('公开模型分层页签、对照展示、人民币用量、调用契约与一键替换（预览→确认）', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/logical-models' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Event', 'MouseEvent'];
  const previous = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  const { createRoot } = await import('react-dom/client');
  const router = await import('react-router-dom');
  globalThis.__catalogReplaceRouter = { ...router.default, ...router };

  const fixture = {
    replaceCalls: [],
    items: [
      {
        id: 'lm-chat',
        publicId: 'default-chat-curated',
        name: '通用对话（旗舰梯队）',
        modelType: 'chat',
        catalogTier: 'builtin_service',
        primaryUpstreamModel: 'gpt-5.4-legacy',
        primaryProviderName: 'OpenAI',
        versionTag: '5.4',
        lifecycle: 'recommended',
        fallbackTargetPublicId: 'gpt-6.3-astra',
        deprecated: false,
        identityKind: 'stable',
        capabilities: ['chat'],
        allowedAppCallerCodes: [],
        defaultForAppCallerCodes: ['quick-create::chat'],
        isDefaultForType: true,
        routingStrategy: 'priority',
        enabled: true,
        displayOrder: 1,
        requestContract: {
          modelType: 'chat',
          preferredEndpoint: 'POST /v1/chat/completions',
          allowedEndpoints: ['POST /v1/chat/completions', 'POST /v1/responses'],
          protocol: 'openai-compatible',
          contentType: 'application/json',
          responseMode: 'sync_json_or_sse',
          requiredParameters: ['model', 'messages'],
          supportedParameters: ['temperature', 'stream'],
          forbiddenParameters: ['prompt', 'voice', 'pinned_platform_id'],
          supportsAutoFallback: true,
          fallbackHeader: 'X-Gateway-Model-Fallback: auto',
        },
        offerings: [{
          id: 'off-1', targetKind: 'model', targetId: 'm-old', targetName: 'gpt-5.4-legacy',
          providerName: 'OpenAI', upstreamModelId: 'gpt-5.4-legacy', enabled: true, priority: 100, weight: 100,
          queuePosition: 1, targetUsable: true, healthStatus: 0,
        }],
      },
      {
        id: 'lm-tts',
        publicId: 'default-tts',
        name: '语音合成默认池',
        modelType: 'tts',
        catalogTier: 'builtin_service',
        primaryUpstreamModel: 'doubao-seed-tts-3.0',
        primaryProviderName: 'Exchange:豆包语音',
        versionTag: '3.0',
        lifecycle: 'recommended',
        deprecated: false,
        identityKind: 'fixed',
        capabilities: ['tts'],
        allowedAppCallerCodes: [],
        defaultForAppCallerCodes: [],
        isDefaultForType: true,
        routingStrategy: 'priority',
        enabled: true,
        displayOrder: 2,
        offerings: [{
          id: 'off-tts', targetKind: 'exchange', targetId: 'ex-1', targetName: 'Exchange:豆包语音',
          providerName: 'Exchange:豆包语音', upstreamModelId: 'doubao-seed-tts-3.0', enabled: true, priority: 100, weight: 100,
          queuePosition: 1, targetUsable: true, healthStatus: 0,
        }],
      },
      {
        id: 'lm-pinned',
        publicId: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        modelType: 'chat',
        catalogTier: 'pinned_model',
        primaryUpstreamModel: 'gpt-6.3-astra',
        primaryProviderName: 'OpenAI',
        versionTag: '6.3',
        lifecycle: 'active',
        deprecated: false,
        identityKind: 'fixed',
        capabilities: ['chat'],
        allowedAppCallerCodes: [],
        defaultForAppCallerCodes: [],
        isDefaultForType: false,
        routingStrategy: 'priority',
        enabled: true,
        displayOrder: 3,
        offerings: [{
          id: 'off-2', targetKind: 'model', targetId: 'm-new', targetName: 'gpt-6.3-astra',
          providerName: 'OpenAI', upstreamModelId: 'gpt-6.3-astra', enabled: true, priority: 100, weight: 100,
          queuePosition: 1, targetUsable: true, healthStatus: 0,
        }],
      },
    ],
    usage: [
      { publicId: 'default-chat-curated', days: ['2026-12-29', '2026-12-30'], dailyCalls: [20, 30], totalCalls: 50, totalTokens: 10000, totalCostUsd: 2.98, totalCostCny: 0, unpricedCalls: 0 },
      { publicId: 'default-tts', days: ['2026-12-29', '2026-12-30'], dailyCalls: [100, 307], totalCalls: 407, totalTokens: 0, totalCostUsd: 0, totalCostCny: 1.45, unpricedCalls: 0 },
      { publicId: 'gpt-6.3-astra', days: ['2026-12-29', '2026-12-30'], dailyCalls: [5, 10], totalCalls: 15, totalTokens: 4000, totalCostUsd: 1.2, totalCostCny: 0.5, unpricedCalls: 0 },
    ],
    models: [
      { id: 'm-new', name: 'GPT-6.3 Astra', modelName: 'gpt-6.3-astra', platformId: 'p-openai', authority: 'llm_gateway', enabled: true, inputPricePerMillion: 8, outputPricePerMillion: 40, priceCurrency: 'USD' },
    ],
    platforms: [{ id: 'p-openai', name: 'OpenAI', authority: 'llm_gateway', enabled: true }],
  };
  globalThis.__catalogReplaceFixture = fixture;

  const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...api.matchAll(/^export (?:async )?function (\w+)/gm)].map(match => match[1]);
  const cacheDir = await mkdtemp(join(tmpdir(), 'llmgw-catalog-replace-'));
  const server = await createServer({
    cacheDir,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'catalog-replace-fixture',
      enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0catalog-replace-router'; },
      load(id) {
        if (id === '\0catalog-replace-router') return Object.keys(globalThis.__catalogReplaceRouter).filter(name => name !== 'default').map(name => `export const ${name}=globalThis.__catalogReplaceRouter.${name};`).join('\n');
        if (id.endsWith('/src/lib/auth.tsx')) return 'export function useAuth(){return {tenant:{role:"admin"}}}';
        if (id.endsWith('/src/components/ConfirmDialog.tsx')) return 'export function useDialogs(){return {promptText:async()=>null,confirm:async()=>false}}';
        if (id.endsWith('/src/lib/api.ts')) return apiNames.map(name => {
          if (name === 'getLogicalModels') return 'export async function getLogicalModels(){return {success:true,data:{items:structuredClone(globalThis.__catalogReplaceFixture.items),total:3}}}';
          if (name === 'getLogicalModelUsage') return 'export async function getLogicalModelUsage(){return {success:true,data:{days:30,from:"2026-12-01",to:"2026-12-30",items:globalThis.__catalogReplaceFixture.usage}}}';
          if (name === 'getModels') return 'export async function getModels(){return {success:true,data:{items:globalThis.__catalogReplaceFixture.models}}}';
          if (name === 'getPlatforms') return 'export async function getPlatforms(){return {success:true,data:{items:globalThis.__catalogReplaceFixture.platforms}}}';
          if (name === 'getExchangeMeta') return 'export async function getExchangeMeta(){return {success:true,data:{modelTypes:[{value:"chat",label:"对话"},{value:"tts",label:"语音"}]}}}';
          if (name === 'batchReplaceLogicalModelUpstream') {
            return `export async function batchReplaceLogicalModelUpstream(req){
              const f=globalThis.__catalogReplaceFixture;
              f.replaceCalls.push(req);
              const isDryRun = req.dryRun !== false;
              const plannedItems = req.logicalModelIds.map(id=>{
                const row=f.items.find(i=>i.id===id);
                return {
                  logicalModelId:id,publicId:row.publicId,name:row.name,modelType:row.modelType,
                  catalogTier:row.catalogTier||"builtin_service",
                  previousUpstreamModel:row.primaryUpstreamModel,targetUpstreamModel:"gpt-6.3-astra",
                  offeringId:isDryRun?null:"off-new",
                  disabledOfferingCount:1,boundCallerCount:(row.defaultForAppCallerCodes||[]).length,
                  isDefaultForType:!!row.isDefaultForType,
                  status:isDryRun?"planned":"replaced",
                  action:"create_and_promote",
                  reason:isDryRun?"新增目标线路（P100），同时停用 1 条旧线路":"已切换至 gpt-6.3-astra（P100），并停用 1 条旧线路",
                };
              });
              if(!isDryRun){
                f.items=f.items.map(x=>req.logicalModelIds.includes(x.id)?{...x,primaryUpstreamModel:"gpt-6.3-astra"}:x);
              }
              return {success:true,data:{
                dryRun:isDryRun,targetKind:req.targetKind,targetId:req.targetId,
                targetLabel:"OpenAI · gpt-6.3-astra",targetProviderName:"OpenAI",targetUpstreamModel:"gpt-6.3-astra",
                disablePreviousOfferings:req.disablePreviousOfferings!==false,
                plannedCount:isDryRun?plannedItems.length:0,
                replacedCount:isDryRun?0:plannedItems.length,
                unchangedCount:0,skippedCount:0,failedCount:0,
                items:plannedItems,
              }};
            }`;
          }
          return `export async function ${name}(){return {success:true,data:{items:[]}}}`;
        }).join('\n');
      },
    }],
  });

  let root;
  const clickButton = async (label) => {
    const target = [...document.querySelectorAll('button')].find(btn => btn.textContent.trim() === label);
    assert.ok(target, `缺少按钮：${label}`);
    await act(async () => target.click());
  };

  try {
    const { resolveHelpAlign } = await server.ssrLoadModule('/src/components/PageShell.tsx');
    // 桌面右上角 ? 向左展开防右侧裁切，移动端折行贴左时自动翻向右展开防左侧裁切
    assert.equal(resolveHelpAlign({
      preferred: 'end', triggerLeft: 1310, triggerRight: 1328, clipLeft: 220, clipRight: 1440, panelWidth: 288,
    }), 'end');
    assert.equal(resolveHelpAlign({
      preferred: 'end', triggerLeft: 16, triggerRight: 34, clipLeft: 0, clipRight: 390, panelWidth: 288,
    }), 'start');
    assert.equal(resolveHelpAlign({
      preferred: 'start', triggerLeft: 1310, triggerRight: 1328, clipLeft: 220, clipRight: 1440, panelWidth: 288,
    }), 'end');

    const { LogicalModelsPage } = await server.ssrLoadModule('/src/pages/LogicalModelsPage.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(
        globalThis.__catalogReplaceRouter.MemoryRouter,
        { initialEntries: ['/logical-models'] },
        React.createElement(LogicalModelsPage),
      ));
    });

    const helpSummary = document.querySelector('summary[aria-label="模型帮助说明"]');
    assert.ok(helpSummary?.closest('.lg-help-popover--end'), '公开模型页右上角帮助浮层必须默认右对齐展开防止被视口右缘裁切');

    const bodyText = () => document.body.textContent || '';
    // 1. 显式展示内置服务对照关系与人民币用量（不再误报费用未知）
    assert.match(bodyText(), /对照 gpt-5\.4-legacy/);
    assert.match(bodyText(), /¥1\.45/);
    assert.match(bodyText(), /\$1\.20 \+ ¥0\.50/);
    assert.doesNotMatch(bodyText(), /费用未知/);

    // 2. 分层页签切换：系统内置标准服务 vs 对外原始型号
    await clickButton('系统内置标准服务 2');
    assert.equal(document.querySelectorAll('.lg-logical-model-grid:not(.lg-logical-model-heading)').length, 2);
    await clickButton('对外原始型号 1');
    assert.equal(document.querySelectorAll('.lg-logical-model-grid:not(.lg-logical-model-heading)').length, 1);
    assert.match(bodyText(), /GPT-6\.3 Astra/);
    await clickButton('全部 3');

    // 3. 调用契约详情页签（整行点击打开抽屉）
    const firstRow = document.querySelector('[data-a3="logical-model-row"]');
    assert.ok(firstRow, '缺少公开模型行');
    await act(async () => firstRow.click());
    await clickButton('调用契约');
    const contractPanel = document.querySelector('[data-testid="model-contract-panel"]');
    assert.ok(contractPanel, '应展示调用契约面板');
    assert.match(contractPanel.textContent, /POST \/v1\/chat\/completions/);
    assert.match(contractPanel.textContent, /pinned_platform_id/);
    assert.match(contractPanel.textContent, /\/v1\/models\/recommendations\?modelType=chat/);
    assert.match(contractPanel.textContent, /X-Gateway-Model-Fallback: auto/);
    await act(async () => document.querySelector('[aria-label="关闭详情"]').click());

    // 4. 一键替换内联面板：先 dryRun=true 预览，再 dryRun=false 确认
    await clickButton('一键替换');
    assert.ok(document.querySelector('[data-testid="batch-replace-upstream-panel"]'));
    await clickButton('内置对话/代码/视觉/意图（1）');
    const targetSelect = document.querySelector('select[aria-label="新对照上游模型"]');
    assert.ok(targetSelect);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(targetSelect, 'm-new');
      targetSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await clickButton('预览替换影响');
    assert.equal(fixture.replaceCalls.length, 1);
    assert.equal(fixture.replaceCalls[0].dryRun, true);
    assert.deepEqual(fixture.replaceCalls[0].logicalModelIds, ['lm-chat']);
    assert.ok(document.querySelector('[data-testid="batch-replace-preview"]'));
    assert.match(document.querySelector('[data-testid="batch-replace-preview"]').textContent, /gpt-5\.4-legacy/);
    assert.match(document.querySelector('[data-testid="batch-replace-preview"]').textContent, /gpt-6\.3-astra/);

    // 预览后在下方列表变更勾选必须立即作废旧预览并禁用确认按钮，避免未预览模型被替换
    const ttsCheckbox = document.querySelector('input[type="checkbox"][aria-label="选择 语音合成默认池"]');
    assert.ok(ttsCheckbox);
    await act(async () => ttsCheckbox.click());
    assert.equal(document.querySelector('[data-testid="batch-replace-preview"]'), null, '修改勾选后旧预览必须立即失效');
    const confirmDisabled = [...document.querySelectorAll('button')].find(btn => btn.textContent.trim().startsWith('确认一键替换'));
    assert.equal(confirmDisabled.disabled, true, '预览失效后确认按钮必须禁用');
    // 取消刚刚多选的 TTS 并重新预览后再确认执行
    await act(async () => ttsCheckbox.click());
    await clickButton('预览替换影响');
    assert.equal(fixture.replaceCalls.length, 2);
    assert.equal(fixture.replaceCalls[1].dryRun, true);

    await clickButton('确认一键替换（1）');
    assert.equal(fixture.replaceCalls.length, 3);
    assert.equal(fixture.replaceCalls[2].dryRun, false);
    assert.deepEqual(fixture.replaceCalls[2].logicalModelIds, ['lm-chat']);
    assert.match(bodyText(), /对照 gpt-6\.3-astra/);

    // 5. CSS 等高锁断言：桌面及笔记本中宽档（width > 640px 容器）保持 68px 等高不起伏，仅真窄容器（width <= 640px）切干净卡片
    const css = await readFile(new URL('../src/pages/LogicalModelsPage.css', import.meta.url), 'utf8');
    assert.match(css, /@container \(width > 640px\)[\s\S]*height:\s*68px;[\s\S]*min-height:\s*68px;[\s\S]*max-height:\s*68px;/);
    assert.match(css, /@container \(width <= 640px\)[\s\S]*height:\s*auto;[\s\S]*max-height:\s*none;/);

    // 6. HelpPopover fixed 视口钳制断言：390px 手机居中触发既不出左界也不出右界
    const pageShell = await server.ssrLoadModule('/src/components/PageShell.tsx');
    const mobileCenter = pageShell.computeHelpPopoverPosition({
      preferred: 'end',
      triggerLeft: 205,
      triggerRight: 223,
      triggerTop: 115,
      triggerBottom: 133,
      viewportWidth: 390,
      viewportHeight: 844,
      panelWidth: 288,
      panelHeight: 140,
    });
    assert.ok(mobileCenter.left >= 12, `390px 手机居中 ? 不得裁切左边缘，实际 left=${mobileCenter.left}`);
    assert.ok(mobileCenter.left + mobileCenter.width <= 390 - 12, `390px 手机居中 ? 不得裁切右边缘，实际 right=${mobileCenter.left + mobileCenter.width}`);

    const desktopRight = pageShell.computeHelpPopoverPosition({
      preferred: 'end',
      triggerLeft: 1320,
      triggerRight: 1338,
      triggerTop: 80,
      triggerBottom: 98,
      viewportWidth: 1440,
      viewportHeight: 900,
      panelWidth: 288,
      panelHeight: 140,
    });
    assert.ok(desktopRight.left + desktopRight.width <= 1440 - 12, '桌面右上角 ? 不得裁切右边缘');

    const bottomFlip = pageShell.computeHelpPopoverPosition({
      preferred: 'start',
      triggerLeft: 180,
      triggerRight: 198,
      triggerTop: 720,
      triggerBottom: 738,
      viewportWidth: 1120,
      viewportHeight: 780,
      panelWidth: 288,
      panelHeight: 180,
    });
    assert.equal(bottomFlip.up, true, '触发点贴近底部时必须向上展开');
    assert.ok(bottomFlip.top >= 12 && bottomFlip.top + 180 <= bottomFlip.top + 200 && bottomFlip.top < 720);

    // 7. theme.css 向上/右对齐固定浮层不得残留 bottom: 24px / right: -8px 拉伸面板
    const themeCss = await readFile(new URL('../src/theme.css', import.meta.url), 'utf8');
    assert.doesNotMatch(themeCss, /\.lg-help-popover--up\s*>\s*div\s*\{[^}]*bottom:\s*24px/);
    assert.doesNotMatch(themeCss, /\.lg-help-popover--end\s*>\s*div\s*\{[^}]*right:\s*-8px/);

    // 8. LogsView 响应式列默认隐藏可被齿轮设置显式恢复且不误删宽屏持久化偏好
    const logsHelpers = await server.ssrLoadModule('/src/lib/logsHelpers.ts');
    const basePrefs = logsHelpers.defaultLogTablePreferences(logsHelpers.GENERATIONS_COLUMNS);
    const compactEffective = logsHelpers.effectiveLogTablePreferences(basePrefs, 'generations', 'compact', []);
    assert.equal(compactEffective.visibleKeys.includes('input'), false, '1120px compact 默认收起输入列');
    assert.equal(compactEffective.visibleKeys.includes('output'), false, '1120px compact 默认收起输出列');
    const afterRevealInput = logsHelpers.applyResponsiveLogTablePreferenceChange(
      logsHelpers.GENERATIONS_COLUMNS,
      basePrefs,
      compactEffective,
      { ...compactEffective, visibleKeys: [...compactEffective.visibleKeys, 'input'] },
      'generations',
      'compact',
      [],
    );
    assert.deepEqual(afterRevealInput.tierRevealedKeys, ['input'], '在齿轮中重新勾选输入列必须立即进入显露集合');
    const compactAfterReveal = logsHelpers.effectiveLogTablePreferences(
      afterRevealInput.persisted,
      'generations',
      'compact',
      afterRevealInput.tierRevealedKeys,
    );
    assert.equal(compactAfterReveal.visibleKeys.includes('input'), true, '显露后输入列必须立即回到表格');
    assert.equal(afterRevealInput.persisted.visibleKeys.includes('output'), true, '未改动输出列时不得误删宽屏持久化状态');

    // 窄屏上游调用表的非必选 status 列同样可由齿轮恢复
    const upstreamBase = logsHelpers.defaultLogTablePreferences(logsHelpers.UPSTREAM_COLUMNS);
    const upstreamNarrow = logsHelpers.effectiveLogTablePreferences(upstreamBase, 'upstream', 'narrow', []);
    assert.equal(upstreamNarrow.visibleKeys.includes('status'), false, '窄屏上游表默认收起状态列');
    const upstreamAfterReveal = logsHelpers.applyResponsiveLogTablePreferenceChange(
      logsHelpers.UPSTREAM_COLUMNS,
      upstreamBase,
      upstreamNarrow,
      { ...upstreamNarrow, visibleKeys: [...upstreamNarrow.visibleKeys, 'status'] },
      'upstream',
      'narrow',
      [],
    );
    assert.deepEqual(upstreamAfterReveal.tierRevealedKeys, ['status'], '窄屏上游表勾选状态列必须进入显露集合');
    assert.equal(
      logsHelpers.effectiveLogTablePreferences(upstreamAfterReveal.persisted, 'upstream', 'narrow', upstreamAfterReveal.tierRevealedKeys).visibleKeys.includes('status'),
      true,
      '窄屏上游表勾选状态列后必须重新显示',
    );

    // 8.5 日志筛选浮层在 900/1120/390 视口严格钳制在内容区与视口边界内
    const filterAt900 = logsHelpers.computeLogsFilterPanelPosition({
      triggerBottom: 152,
      anchorRight: 884,
      viewportWidth: 900,
      viewportHeight: 720,
      contentLeft: 224,
      contentRight: 900,
    });
    assert.ok(filterAt900.left >= 224, `900px 筛选面板不得越过内容区左缘，实际 left=${filterAt900.left}`);
    assert.ok(filterAt900.left + filterAt900.width <= 900 - 12, `900px 筛选面板不得越过视口右缘，实际 right=${filterAt900.left + filterAt900.width}`);
    const filterAt390 = logsHelpers.computeLogsFilterPanelPosition({
      triggerBottom: 152,
      anchorRight: 378,
      viewportWidth: 390,
      viewportHeight: 844,
    });
    assert.ok(filterAt390.left >= 12 && filterAt390.left + filterAt390.width <= 390 - 12);

    // 8.6 HelpTip（模型名录/生图契约 ? 浮层）必须走 createPortal + fixed 定位，杜绝窄屏右缘与容器底部裁切
    const uiSrc = await readFile(new URL('../src/components/ui.tsx', import.meta.url), 'utf8');
    assert.match(uiSrc, /createPortal\(panel,\s*document\.body\)/);
    assert.match(uiSrc, /position:\s*'fixed'/);

    // 9. A3 全局表格与集合页侧栏中宽断点守卫：杜绝全局 1120px 刚性最小宽和 900px 侧栏反向变宽
    const a3Css = await readFile(new URL('../src/components/a3/a3.css', import.meta.url), 'utf8');
    assert.doesNotMatch(a3Css, /\.a3-table\s*\{[^}]*min-width:\s*1120px/);
    const collCss = await readFile(new URL('../src/components/CollectionView.css', import.meta.url), 'utf8');
    assert.match(collCss, /@media \(min-width: 861px\) and \(max-width: 1450px\)/);
    assert.match(css, /@container \(width > 820px\) and \(width <= 960px\)/);
    assert.match(css, /@container \(width > 640px\) and \(width <= 820px\)/);
    assert.match(css, /minmax\(90px,\s*0\.85fr\)\s+44px;/);
    assert.match(css, /minmax\(72px,\s*0\.75fr\)\s+44px;/);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
    dom.window.close();
    for (const name of names) globalThis[name] = previous[name];
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
  }
});
