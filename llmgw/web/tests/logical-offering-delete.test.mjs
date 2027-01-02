import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('SmartDeleteDialog 线路/模型删除预检、一键解绑、硬阻断保护、徽章语义色及只读权限', async () => {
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
  globalThis.__offeringDeleteRouter = { ...router.default, ...router };
  const offering = (id, enabled, extra = {}) => ({ id, targetKind: 'model', targetId: `model-${id}`, targetName: id, upstreamModelId: id, enabled, priority: 10, weight: 1, queuePosition: enabled ? 1 : 0, targetUsable: true, healthStatus: 0, ...extra });
  const fixture = {
    role: 'admin', reads: 0, calls: [], unbindCalls: [], checks: [], deleted: [], prompts: [], typed: 'exact', failure: null,
    items: [{
      id: 'logical-quality', publicId: 'chat-quality', name: '公开聊天', identityKind: 'stable', aliases: ['legacy-chat'], modelType: 'chat', capabilities: ['chat'], allowedAppCallerCodes: ['arena.run'], defaultForAppCallerCodes: ['arena.run'], isDefaultForType: true, routingStrategy: 'priority', enabled: true,
      offerings: [
        offering('official-enabled', true),
        offering('legacy-disabled', false, { skipReason: '手动停用' }),
        offering('protected-disabled', false, { skipReason: '手动停用' }),
      ],
    }],
  };
  globalThis.__offeringDeleteFixture = fixture;
  const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...api.matchAll(/^export (?:async )?function (\w+)/gm)].map(match => match[1]);
  const cacheDir = await mkdtemp(join(tmpdir(), 'llmgw-offering-delete-'));
  const server = await createServer({
    cacheDir, root: fileURLToPath(new URL('../', import.meta.url)), server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] }, ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'offering-delete-fixture', enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0offering-delete-router'; },
      load(id) {
        if (id === '\0offering-delete-router') return Object.keys(globalThis.__offeringDeleteRouter).filter(name => name !== 'default').map(name => `export const ${name}=globalThis.__offeringDeleteRouter.${name};`).join('\n');
        if (id.endsWith('/src/lib/auth.tsx')) return 'export function useAuth(){return {tenant:{role:globalThis.__offeringDeleteFixture.role}}}';
        if (id.endsWith('/src/components/ConfirmDialog.tsx')) return 'export function useDialogs(){return {promptText:async options=>{const f=globalThis.__offeringDeleteFixture;f.prompts.push(options);return f.typed==="exact"?options.requireExact:f.typed},confirm:async()=>false}}';
        if (id.endsWith('/src/lib/lifecycleApi.ts')) return `
          export function resolveRouteBadgeClass(h, z=false){if(h==="disabled")return "a3-tag is-muted";if(h==="down"||h==="blocked")return "a3-tag is-err";if(z)return "a3-tag is-warn";return h==="live"?"a3-tag is-ok":"a3-tag is-acc";}
          export function formatRelativeTimeZh(){return "3 分钟前";}
          export async function previewCleanupDisabled(){return {success:true,data:{scope:"offerings",offerings:[],models:[],summary:{totalDisabledOfferings:2,safeOfferingCount:1,totalDisabledModels:0,unreferencedModelCount:0,safeModelCount:0}}}}
          export async function previewPinnedModelSync(){return {success:true,data:{autoSyncEnabled:true,intervalHours:24,totalCandidates:2,flagshipCount:1,scannedPlatforms:1,warnings:[],candidates:[]}}}
          export async function previewDelete(entityType, id){
            if(id==="official-enabled"){
              return {success:true,data:{entityType,id,name:id,subtitle:"公开聊天",canDirectDelete:false,canOneClickUnbind:true,hardBlocked:false,blockers:[{code:"OFFERING_ENABLED",category:"status",title:"线路当前处于启用状态",count:1,items:["将先停用再移除"],autoDetachable:true,requiresReplacement:false,hardBlocked:false}],replacementCandidates:[]}};
            }
            if(id==="protected-disabled"){
              return {success:true,data:{entityType,id,name:id,subtitle:"公开聊天",canDirectDelete:false,canOneClickUnbind:false,hardBlocked:true,blockers:[{code:"OFFERING_INFLIGHT_JOBS",category:"inflight",title:"存在运行中的在途任务",count:1,items:["1 个未完成视频任务"],autoDetachable:false,requiresReplacement:false,hardBlocked:true}],replacementCandidates:[]}};
            }
            if(id==="logical-quality"){
              return {success:true,data:{entityType,id,name:"公开聊天",subtitle:"chat-quality",modelType:"chat",canDirectDelete:false,canOneClickUnbind:true,hardBlocked:false,blockers:[{code:"IS_DEFAULT_FOR_TYPE",category:"routing",title:"当前 chat 用途默认模型",count:1,items:["chat 用途默认"],autoDetachable:true,requiresReplacement:true,hardBlocked:false}],replacementCandidates:[{id:"rep-1",publicId:"chat-next",name:"下一代对话",modelType:"chat",catalogTier:"builtin_service"}]}};
            }
            return {success:true,data:{entityType,id,name:id,subtitle:"",canDirectDelete:true,canOneClickUnbind:false,hardBlocked:false,blockers:[],replacementCandidates:[]}};
          }
          export async function unbindAndDelete(body){
            const f=globalThis.__offeringDeleteFixture;
            f.unbindCalls.push(body);
            if(body.entityType==="offering"){f.items=f.items.map(x=>({...x,offerings:x.offerings.filter(o=>o.id!==body.id)}));}
            return {success:true,data:{deleted:true,entityType:body.entityType,id:body.id,replacementLogicalModelId:body.replacementLogicalModelId||null,detachedSummary:["已自动解绑并删除"]}};
          }
          export async function applyCleanupDisabled(){return {success:true,data:{deletedOfferings:0,deletedModels:0,detachedOfferings:0,detachedPoolRefs:0,skipped:[],message:"ok"}}}
          export async function applyPinnedModelSync(){return {success:true,data:{createdLogicalModels:0,createdPhysicalModels:0,createdOfferings:0,skippedExisting:0,syncedPublicIds:[],errors:[],message:"ok"}}}
        `;
        if (id.endsWith('/src/lib/api.ts')) return apiNames.map(name => {
          if (name === 'getLogicalModels') return 'export async function getLogicalModels(){const f=globalThis.__offeringDeleteFixture;f.reads++;return {success:true,data:{items:structuredClone(f.items)}}}';
          if (name === 'getExchangeMeta') return 'export async function getExchangeMeta(){return {success:true,data:{modelTypes:[{value:"chat",label:"聊天"}]}}}';
          if (name === 'checkLogicalModelDeletion') return 'export async function checkLogicalModelDeletion(id){const f=globalThis.__offeringDeleteFixture;f.checks.push(id);return {success:true,data:{canDelete:id!=="blocked-model",reasons:id==="blocked-model"?["仍有业务配置，请先迁移"]:[],offerings:17}}}';
          if (name === 'deleteLogicalModel') return 'export async function deleteLogicalModel(id){const f=globalThis.__offeringDeleteFixture;f.deleted.push(id);return {success:true,data:{offeringsDeleted:0}}}';
          if (name === 'deleteModelOffering') return 'export async function deleteModelOffering(logicalId,offeringId){const f=globalThis.__offeringDeleteFixture;f.calls.push({logicalId,offeringId});f.items=f.items.map(x=>x.id===logicalId?{...x,offerings:x.offerings.filter(o=>o.id!==offeringId)}:x);return {success:true,data:{logicalModelId:logicalId,offeringId,removed:true}}}';
          return `export async function ${name}(){return {success:true,data:{items:[]}}}`;
        }).join('\n');
      },
    }],
  });
  let root;
  const buttons = label => [...document.querySelectorAll('button')].filter(button => button.textContent.trim().includes(label));
  const row = id => [...document.querySelectorAll('.lg-logical-model-route-detail')].find(element => element.textContent.includes(id));
  const remove = id => [...row(id).querySelectorAll('button')].find(button => button.textContent.trim() === '删除线路');
  const click = async button => { assert.ok(button, '缺少目标按钮'); await act(async () => button.click()); };
  try {
    const { LogicalModelsPage } = await server.ssrLoadModule('/src/pages/LogicalModelsPage.tsx');
    root = createRoot(document.getElementById('root'));
    const render = key => act(async () => root.render(React.createElement(globalThis.__offeringDeleteRouter.MemoryRouter, { initialEntries: ['/logical-models'] }, React.createElement(LogicalModelsPage, { key }))));
    await render('admin');
    assert.ok(buttons('清理已停用 (2)').length > 0, '工具栏应展示清理已停用入口及数量');

    await click(document.querySelector('[data-a3="logical-model-row"]'));
    // 徽章语义色验证：主=is-ok（绿），已停用=is-muted（弱灰）
    assert.ok(row('official-enabled').querySelector('.a3-tag.is-ok'), '主线路应使用绿底 is-ok');
    assert.ok(row('legacy-disabled').querySelector('.a3-tag.is-muted'), '已停用线路应使用弱灰 is-muted');

    // 1) 启用线路可直接点删除 -> SmartDeleteDialog 提供「一键解绑并删除」
    assert.equal(remove('official-enabled').disabled, false, '启用线路可点击打开一键解绑删除预检');
    await click(remove('official-enabled'));
    assert.match(document.body.textContent, /线路当前处于启用状态/);
    await click(buttons('一键解绑并删除')[0]);
    assert.equal(fixture.unbindCalls.length, 1);
    assert.equal(fixture.unbindCalls[0].entityType, 'offering');
    assert.equal(fixture.unbindCalls[0].id, 'official-enabled');

    // 2) 无阻断的已停用线路走直接删除确认
    await click(remove('legacy-disabled'));
    await click(buttons('确认删除')[0]);
    assert.deepEqual(fixture.calls[0], { logicalId: 'logical-quality', offeringId: 'legacy-disabled' });
    assert.equal(row('legacy-disabled'), undefined, '成功后从同一列表局部移除');

    // 3) 存在在途任务时硬阻断禁用按钮
    await click(remove('protected-disabled'));
    assert.match(document.body.textContent, /在途任务保护/);
    assert.equal(buttons('一键解绑并删除')[0].disabled, true, '存在在途任务时禁止自动强删');
    await click([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '取消'));

    // 4) 对外原始型号同步横条
    await click(buttons('对外原始型号')[0]);
    assert.match(document.body.textContent, /最新上游发现/);
    assert.match(document.body.textContent, /查看并一键同步/);

    // 5) 只读角色不可见删除按钮（整行点击打开详情抽屉）
    fixture.role = 'viewer'; await render('viewer'); await click(document.querySelector('[data-a3="logical-model-row"]'));
    assert.equal(buttons('删除线路').length, 0, '只读角色不可见写操作');

    // 6) 批量删除仍保留服务端预检与保护
    fixture.role = 'admin';
    const baseItem = fixture.items[0];
    fixture.items = ['safe-model', 'blocked-model'].map(id => ({ ...baseItem, id, publicId: id, name: id, enabled: false, isDefaultForType: false, defaultForAppCallerCodes: [], offerings: [] }));
    await render('batch'); await click(buttons('选择已停用')[0]);
    fixture.typed = 'exact'; await click(buttons('删除所选')[0]);
    assert.deepEqual(fixture.deleted, ['safe-model'], '仅删除预检通过项，保留有引用模型');
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close(); await rm(cacheDir, { recursive: true, force: true }); dom.window.close();
    for (const name of names) globalThis[name] = previous[name];
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else delete globalThis.navigator;
    delete globalThis.__offeringDeleteFixture; delete globalThis.__offeringDeleteRouter; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
