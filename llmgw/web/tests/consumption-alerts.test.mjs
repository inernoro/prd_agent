import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('动态增长预警展示历史依据且保留旧固定告警语义', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/logs' });
  const previous = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fixture = [
    { id: 'dynamic', metric: 'request_rate_baseline', kind: 'warning', scope: 'app-caller', appCallerCode: 'future-task::chat', origin: 'automatic', windowSeconds: 3600, windowStart: '2026-10-29T12:00:00Z', count: 6, limit: 6, baselineAverage: 2, baselineSamples: 3 },
    { id: 'fixed', kind: 'blocked', scope: 'tenant', origin: 'general', windowSeconds: 60, windowStart: '2026-10-29T12:00:00Z', restoresAt: '2026-10-29T12:01:00Z', count: 21, limit: 20 },
    { id: 'actionable', appCallerCode: 'studio::chat', kind: 'blocked', scope: 'app-caller', origin: 'automatic', windowSeconds: 3600,
      windowStart: new Date().toISOString(), restoresAt: new Date(Date.now() + 3600000).toISOString(), count: 104, limit: 100,
      canRequestResolution: true, retry: { available: 1 } },
  ];
  globalThis.__consumptionAlertsFixture = fixture;
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), server: { middlewareMode: true, hmr: false, watch: null, ws: false }, appType: 'custom', logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: 'consumption-api-fixture', enforce: 'pre', load(id) {
      if (id.endsWith('/src/lib/api.ts')) return `
        let rateReliefs = [], rateReliefHistory = [], active = [];
        export async function getSpeechRate(account) {
          const matches=account==='alice'?[{username:'alice',key:'k',displayName:'甲'}]:[];
          return {success:true,data:{matches,active}};
        }
        export async function startSpeechRate(person,multiplier,minutes,reason) {
          if(person.key!=='k'||multiplier!==5||minutes!==15||!reason.trim()) throw new Error();
          active=[{...person,multiplier,id:'one',expiresAt:new Date(Date.now()+900000).toISOString()}];
          return {success:true};
        }
        export async function endSpeechRate(id) {
          if(id!=='one') throw new Error();
          active=[];
          return {success:true};
        }
        export async function getConsumptionAlerts(alertId){
          return {success:true,data:{items:globalThis.__consumptionAlertsFixture,canManageSpeechRate:!globalThis.__reader && !globalThis.__consumptionAlertsFixture.length,canManageRateRelief:alertId==='actionable' && !globalThis.__reader,
            rateReliefs:globalThis.__reader?rateReliefs.map(({scope,appCallerCode,expiresAt})=>({scope,appCallerCode,expiresAt})):rateReliefs,
            rateReliefHistory:globalThis.__reader?[]:rateReliefHistory}};
        }
        export async function grantRateRelief(alertId,scope,reason,durationMinutes=15){
          if (alertId!=='actionable'||!reason.trim()||!(durationMinutes>=5&&durationMinutes<=1440)) throw new Error();
          const now = Date.now();
          const exp = new Date(now + durationMinutes * 60000).toISOString();
          rateReliefs=[{scope,id:'r1',appCallerCode:scope==='tenant'?null:'studio::chat',durationMinutes,actorUsername:'admin',reason,expiresAt:exp}];
          rateReliefHistory=[{id:'h-'+rateReliefHistory.length,reliefId:'r1',action:'rate_relief.start',scope,appCallerCode:scope==='tenant'?null:'studio::chat',durationMinutes,reason,actorUsername:'admin',createdAt:new Date(now).toISOString(),expiresAt:exp},...rateReliefHistory];
          return {success:true,data:rateReliefs[0]};
        }
        export async function restoreRateLimit(id){
          if(id!=='r1') throw new Error();
          const prev = rateReliefs[0];
          rateReliefs=[];
          rateReliefHistory=[{id:'h-'+rateReliefHistory.length,reliefId:id,action:'rate_relief.restore',scope:prev?.scope||'tenant',appCallerCode:prev?.appCallerCode||null,durationMinutes:prev?.durationMinutes||15,reason:'管理员从请求预警提前恢复限流',actorUsername:'admin',createdAt:new Date().toISOString(),expiresAt:prev?.expiresAt||null},...rateReliefHistory];
          return {success:true,data:{restored:true}};
        }
        export async function resolveConsumptionAlert(id, action){
          const item = globalThis.__consumptionAlertsFixture.find(row=>row.id===id);
          if(action.action==='retry') item.retry = { available: 0, queued: 1 };
          return {success:true};
        }`;
    } }],
  });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { ConsumptionAlertsPanel } = await server.ssrLoadModule('/src/components/ConsumptionAlertsPanel.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { refreshToken: 0 })));
    assert.match(document.body.textContent, /动态增长/);
    assert.match(document.body.textContent, /历史均值 2，3 个已结束窗口/);
    assert.match(document.body.textContent, /不修改现有限额/);
    assert.match(document.body.textContent, /已限流 · 1 条预警/);
    assert.equal(document.querySelectorAll('li').length, 3);
    assert.match(document.querySelectorAll('li')[1].textContent, /已拦截.*租户合计/);
    assert.match(document.querySelectorAll('li')[1].textContent, /额度已恢复/);
    const actionable = document.querySelectorAll('li')[2];
    assert.match(actionable.textContent, /不操作.*自动恢复本窗口额度/);
    await act(async () => Array.from(actionable.querySelectorAll('button')).find(button => button.textContent.includes('恢复后补跑')).click());
    assert.match(actionable.textContent, /1 个批次已安排，等待调用方回执/);
    await act(async () => Array.from(actionable.querySelectorAll('button')).find(button => button.textContent === '申请临时额度').click());
    assert.ok(actionable.querySelector('form input[type="number"]'));
    const button = label => Array.from(document.querySelectorAll('button')).find(node => node.textContent === label);
    assert.equal(button('放开此调用方'), undefined);
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { key:'link', alertId:'actionable', refreshToken: 1 })));
    assert.equal(document.querySelector('details').open, true);
    assert.match(document.querySelector('.lg-alert-target').textContent, /studio::chat/);
    const click = async label => act(async () => button(label).click());
    await click('放开此调用方');
    assert.match(document.body.textContent, /仍受租户总量限制/);
    await click('确认放开 15 分钟');
    assert.match(document.querySelector('.lg-relief-active').textContent, /studio::chat/);
    assert.equal(button('放开此调用方'), undefined);
    globalThis.__reader = true;
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { key:'viewer', alertId:'actionable', refreshToken: 2 })));
    assert.match(document.querySelector('summary').textContent, /已临时放开/);
    assert.doesNotMatch(document.body.textContent, /请联系当前租户|临时恢复业务并观察请求量/);
    assert.equal(button('提前恢复限流'), undefined);
    assert.equal(button('放开全系统'), undefined);
    globalThis.__reader = false;
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { key:'admin', alertId:'actionable', refreshToken: 3 })));
    await click('提前恢复限流');
    assert.ok(button('放开此调用方'));
    await act(async () => document.querySelector('.lg-alert-target .lg-relief-controls button:last-child').click());
    // 验证可选放开时长（不再强制锁死 15 分钟）且保留放开记录
    const durationSelect = document.querySelector('.lg-relief-form select[aria-label="放开时长"]');
    assert.ok(durationSelect, '提供放开时长下拉选择器');
    await act(async () => {
      durationSelect.value = '120';
      durationSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await click('确认放开当前租户 2 小时');
    assert.match(document.querySelector('.lg-relief-active').textContent, /全系统（当前租户）/);
    assert.match(document.querySelector('.lg-relief-active').textContent, /2 小时/);
    assert.equal(button('放开全系统'), undefined);
    await act(async () => document.querySelector('[data-testid="toggle-relief-history"]').click());
    assert.match(document.querySelector('[data-testid="rate-relief-history"]').textContent, /放开 2 小时/);
    assert.match(document.querySelector('[data-testid="rate-relief-history"]').textContent, /提前恢复/);
    // 没有告警也可提前处理大批量配音。模拟从 MAP 语音创作直达。
    globalThis.__consumptionAlertsFixture = [];
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { key:'speech', showSpeech:true, refreshToken:4 })));
    assert.match(document.body.textContent, /语音临时扩容/);
    const input = document.querySelector('.lg-speech-rate input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'alice');
      input.dispatchEvent(new dom.window.Event('input', {bubbles:true}));
    });
    await click('查找账号');
    assert.match(document.body.textContent, /甲 @alice/);
    const selects = document.querySelectorAll('.lg-speech-rate select');
    for (const [node, value] of [[selects[0], '5'], [selects[1], '15']]) {
      await act(async () => {
        node.value = value;
        node.dispatchEvent(new dom.window.Event('change', {bubbles:true}));
      });
    }
    await click('确认扩容');
    assert.match(document.body.textContent, /甲 @alice · 5 倍/);
    await click('提前结束');
    await click('确认恢复');
    assert.match(document.body.textContent, /已恢复原频率/);
    assert.doesNotMatch(document.body.textContent, /生效中 · 北京时间/);
    globalThis.__reader = true;
    await act(async () => root.render(React.createElement(ConsumptionAlertsPanel, { key:'speech-reader', showSpeech:true, refreshToken:5 })));
    assert.equal(document.querySelector('.lg-speech-rate'), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.act;
    delete globalThis.__reader;
    delete globalThis.__consumptionAlertsFixture;
  }
});
