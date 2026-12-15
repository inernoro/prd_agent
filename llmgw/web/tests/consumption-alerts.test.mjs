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
    root: fileURLToPath(new URL('../', import.meta.url)), server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: 'consumption-api-fixture', enforce: 'pre', load(id) {
      if (id.endsWith('/src/lib/api.ts')) return `
        let rateReliefs = [];
        export async function getConsumptionAlerts(alertId){
          return {success:true,data:{items:globalThis.__consumptionAlertsFixture,canManageRateRelief:alertId==='actionable' && !globalThis.__reader,
            rateReliefs:globalThis.__reader?rateReliefs.map(({scope,appCallerCode,expiresAt})=>({scope,appCallerCode,expiresAt})):rateReliefs}};
        }
        export async function grantRateRelief(alertId,scope,reason){
          if (alertId!=='actionable'||!reason.trim()) throw new Error();
          rateReliefs=[{scope,id:'r1',appCallerCode:scope==='tenant'?null:'studio::chat',reason,expiresAt:new Date(Date.now()+900000).toISOString()}];
          return {success:true,data:rateReliefs[0]};
        }
        export async function restoreRateLimit(id){
          if(id!=='r1') throw new Error();
          rateReliefs=[];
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
    await click('确认放开当前租户 15 分钟');
    assert.match(document.querySelector('.lg-relief-active').textContent, /全系统（当前租户）/);
    assert.equal(button('放开全系统'), undefined);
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
