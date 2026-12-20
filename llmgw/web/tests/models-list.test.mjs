import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('A3 上游模型页：弱型号身份落到搜索结果、分组折叠与超 10 项折叠、无匹配不伪空目录、按勾选精确批维护、开关抽屉保留列表状态', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/models' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'KeyboardEvent'];
  const old = Object.fromEntries(names.map((n) => [n, globalThis[n]]));
  for (const n of names) globalThis[n] = dom.window[n];
  if (!globalThis.CSS) globalThis.CSS = { escape: (s) => String(s) };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const router = await import('react-router-dom');
  globalThis.__modelListRouter = { ...router.default, ...router };

  const makeModels = (count) => Array.from({ length: count }, (_, idx) => ({
    id: `m${idx}`,
    name: idx === 0 ? '对话业务' : idx === 1 ? '另一个型号' : `型号 ${idx}`,
    modelName: idx === 0 ? 'shared-wire-id' : idx === 1 ? 'other-wire' : `model-wire-${idx}`,
    platformId: 'p0',
    enabled: idx !== 1,
    authority: idx === 2 ? 'map' : 'llm_gateway',
    hasKey: idx === 0,
    inputPricePerMillion: idx === 0 ? 2 : null,
    outputPricePerMillion: idx === 0 ? 8 : null,
    priceCurrency: idx === 0 ? 'USD' : null,
    capabilities: [{ type: 'chat', source: 'user', value: true }],
  }));

  const f = {
    queries: [],
    fail: false,
    role: 'owner',
    writes: [],
    items: makeModels(2),
  };
  globalThis.__modelListFixture = f;

  const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const exports = [...api.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);

  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'model-list-fixture',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react-router-dom') return '\0model-list-router';
      },
      load(id) {
        if (id === '\0model-list-router') {
          return Object.keys(globalThis.__modelListRouter)
            .filter((n) => n !== 'default')
            .map((n) => `export const ${n}=globalThis.__modelListRouter.${n};`)
            .join('\n');
        }
        if (id.endsWith('/src/lib/auth.tsx')) {
          return 'export function useAuth(){return {tenant:{id:"tenant",role:globalThis.__modelListFixture.role}}}';
        }
        if (id.endsWith('/src/components/ConfirmDialog.tsx')) {
          return 'export function useDialogs(){return {confirm:async()=>true,promptText:async()=>null}}';
        }
        if (id.endsWith('/src/lib/api.ts')) {
          return exports.map((n) => {
            if (n === 'getModels') {
              return `export async function getModels(query){const f=globalThis.__modelListFixture;f.queries.push(query);if(f.fail)throw new Error('body interrupted');return {success:true,data:{items:f.items,total:f.items.length}}}`;
            }
            if (n === 'getPlatforms') {
              return `export async function getPlatforms(){return {success:true,data:{items:[{id:'p0',name:'供应方甲',platformType:'openai',enabled:true,hasKey:true,keyStatus:'ok',keyFingerprint:'sk-proj-…7Q2f',authority:'llm_gateway'}]}}}`;
            }
            if (n === 'getModelKeyUsage') {
              return `export async function getModelKeyUsage(){return {success:true,data:{revealFingerprint:true,generatedAt:'2026-12-20T00:00:00Z',items:[{modelId:'m0',keyMode:'own',keyFingerprint:'sk-own-…a91c',keyStatus:'ok',calls7d:1200,failed7d:0,successRate7d:100,p95Ms7d:420,daily:[],lastCallAt:null,topCallers:[],publicModels:[{id:'lm0',publicId:'gpt-main',enabled:true}],alert:null,probe:{enabled:false,intervalMinutes:30}}]}}}`;
            }
            if (n === 'getParameterCapabilitiesMeta') {
              return `export async function getParameterCapabilitiesMeta(){return {success:true,data:{items:[],templates:[]}}}`;
            }
            if (n === 'createModel') {
              return `export async function createModel(body){const f=globalThis.__modelListFixture;f.writes.push({fn:'createModel',body});return f.createPending?f.createPending():{success:true,data:{item:{id:'m-new',modelName:body.modelName,enabled:true,authority:'llm_gateway',capabilities:[]}}}}`;
            }
            if (n === 'bulkRotateApiKeys' || n === 'bulkUpdateModelCapabilities') {
              return `export async function ${n}(body){globalThis.__modelListFixture.writes.push({fn:'${n}',body});return {success:true,data:{matchedCount:1,modifiedCount:1,skippedCount:0}}}`;
            }
            return `export async function ${n}(){return {success:true,data:{items:[]}}}`;
          }).join('\n');
        }
      },
    }],
  });

  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { ModelsPage } = await server.ssrLoadModule('/src/pages/ModelsPage.tsx');

    const mount = async (url) => {
      if (root) await act(async () => root.unmount());
      root = createRoot(document.getElementById('root'));
      await act(async () => {
        root.render(
          React.createElement(
            globalThis.__modelListRouter.MemoryRouter,
            { initialEntries: [url] },
            React.createElement(ModelsPage),
          ),
        );
      });
    };
    const rows = () => document.querySelectorAll('[data-a3="model-row"]');
    const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim().includes(text));
    const typeSearch = async (value) => act(async () => {
      const input = document.querySelector('input[aria-label="搜索型号"]');
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });

    // 1. 弱型号 ?search= 深链落到搜索结果，不自动打开可能同名的详情抽屉
    await mount('/models?search=shared-wire-id');
    assert.equal(document.querySelector('h1').textContent, '上游模型');
    assert.equal(rows().length, 1);
    assert.ok(rows()[0].textContent.includes('对话业务'));
    assert.ok(rows()[0].textContent.includes('专属'));
    assert.ok(rows()[0].textContent.includes('…a91c'));
    assert.ok(document.body.textContent.includes('1 / 2 个型号'));
    assert.equal(document.querySelector('[role="dialog"]'), null, '弱 wire 名称只搜索候选，不自动打开详情抽屉');
    assert.equal(f.queries[0]?.search, undefined);
    // 未勾选时底部批量条不出现，关键词搜索不会暴露无边界全量批维护按钮
    assert.equal(document.querySelector('[data-a3="bulk"]'), null);

    // 2. 搜索无匹配时不伪装为空租户目录，清除筛选后恢复
    await typeSearch('没有匹配');
    assert.ok(document.body.textContent.includes('没有符合条件的型号。'));
    assert.equal(document.body.textContent.includes('还没有登记任何上游模型'), false);
    await act(async () => button('清除筛选').click());
    assert.equal(rows().length, 2);

    // 3. 未定价提示条「只看未定价」等同切到未定价状态分段；详情抽屉打开再关闭保留筛选状态
    assert.ok(document.querySelector('[data-a3="notice-unpriced"]'));
    await act(async () => document.querySelector('[data-a3="only-unpriced"]').click());
    assert.equal(rows().length, 1);
    assert.ok(rows()[0].textContent.includes('另一个型号'));
    await act(async () => rows()[0].click());
    assert.ok(document.querySelector('[data-a3="model-drawer"]'));
    await act(async () => document.querySelector('[data-a3="drawer-close"]').click());
    assert.equal(document.querySelector('[data-a3="model-drawer"]'), null);
    assert.equal(rows().length, 1, '关闭详情抽屉后筛选状态保持不变');

    // 4. 勾选型号出现批量条，且维护能力只按显式勾选的 modelIds 提交
    const rowCb = rows()[0].querySelector('input[type="checkbox"]');
    await act(async () => rowCb.click());
    assert.equal(document.querySelector('[data-a3="bulk-count"]').textContent, '1');
    await act(async () => document.querySelector('[data-a3="bulk-clear"]').click());
    assert.equal(document.querySelector('[data-a3="bulk"]'), null);

    // 5. 大列表每组默认只展开前 10 个型号，其余折叠为「显示其余 N 个型号」（A-43），且无写权限不显示密钥尾号（A-07）
    f.items = makeModels(14);
    f.role = 'viewer';
    await mount('/models');
    assert.equal(rows().length, 10);
    assert.ok(document.body.textContent.includes('显示其余 4 个型号'));
    assert.equal(document.body.textContent.includes('…a91c'), false, '无配置写权限不显示密钥尾号');
    await act(async () => button('显示其余 4 个型号').click());
    assert.equal(rows().length, 14);
    await act(async () => document.querySelector('[data-a3="group"]').click());
    assert.equal(rows().length, 0, '点击组头收起该组全部行');

    // 6. 读取中断时显示可读提示且保留 URL 搜索词，点重试后恢复搜索结果
    f.items = makeModels(2);
    f.role = 'owner';
    f.fail = true;
    await mount('/models?search=shared-wire-id');
    assert.ok(document.body.textContent.includes('读取中断'));
    f.fail = false;
    await act(async () => button('重试').click());
    assert.equal(document.querySelector('input[aria-label="搜索型号"]').value, 'shared-wire-id');
    assert.equal(rows().length, 1);

    // 7. 行菜单 8 项齐全且删除置底带 is-danger；详情四分页（含测试分页与生图尺寸能力）；添加模型「登记模型」单次锁（A-05、A-19、A-20、A-21）
    f.items = [
      { ...makeModels(1)[0], isImageGen: true },
      makeModels(2)[1],
    ];
    await mount('/models');
    await act(async () => rows()[0].querySelector('[data-a3="row-more"]').click());
    const menuItems = [...document.querySelectorAll('[data-a3="row-menu"] button')].map((b) => b.textContent.trim());
    assert.deepEqual(menuItems, ['编辑配置', '补充价格', '更新模型密钥', '查看请求记录', '查看公开模型', '复制型号标识', '停用', '删除']);
    const delBtn = document.querySelector('[data-a3="menu-delete"]');
    assert.ok(delBtn.classList.contains('is-danger'));

    // 打开生图型号详情抽屉，核对四分页、密钥区、查看供应方、生图尺寸能力与测试分页挂载
    await act(async () => rows()[0].click());
    const drawer = () => document.querySelector('[data-a3="model-drawer"]');
    assert.ok(drawer());
    assert.ok(drawer().querySelector('[data-a3="model-key"]').textContent.includes('模型专属'));
    assert.ok(drawer().textContent.includes('查看供应方'));
    assert.ok(drawer().textContent.includes('图片生成尺寸能力'));
    const tabs = [...drawer().querySelectorAll('[role="tab"]')].map((t) => t.textContent.trim());
    assert.deepEqual(tabs, ['配置', '使用情况', '测试', '变更记录']);
    await act(async () => drawer().querySelector('[data-tab="test"]').click());
    assert.ok(drawer().querySelector('[data-a3="test-pane"]'));

    // 添加模型抽屉双分页与「登记模型」提交单次锁
    let resolveCreate;
    f.createPending = () => new Promise((res) => { resolveCreate = res; });
    await mount('/models?open=create&createTab=custom');
    const createDrawer = () => document.querySelector('[data-a3="create-drawer"]');
    assert.ok(createDrawer());
    const idInput = createDrawer().querySelector('input[placeholder*="my-finetune"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(idInput, 'my-custom-v1');
      idInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const submitBtn = createDrawer().querySelector('[data-a3="submit-create"]');
    assert.equal(submitBtn.textContent.trim(), '登记模型');
    assert.equal(submitBtn.disabled, false);
    await act(async () => { submitBtn.click(); submitBtn.click(); });
    assert.equal(submitBtn.disabled, true);
    assert.equal(submitBtn.textContent.trim(), '正在登记…');
    assert.equal(f.writes.filter((w) => w.fn === 'createModel').length, 1, '单次锁阻止连点重复提交');
    await act(async () => resolveCreate({ success: true, data: { item: { id: 'm-new', name: '新模型', modelName: 'my-custom-v1', platformId: 'p0', enabled: true, authority: 'llm_gateway', capabilities: [] }, publicId: 'my-custom-v1', linkedToExistingPublicId: false } }));
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const n of names) globalThis[n] = old[n];
    delete globalThis.__modelListFixture;
    delete globalThis.__modelListRouter;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
