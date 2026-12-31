import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('第二批请求→详情→调用链→返回保留筛选、已加载记录及选中身份，关闭不重置筛选', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/logs' });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'requestAnimationFrame', 'getComputedStyle', 'IntersectionObserver'];
  const previous = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  for (const name of names) globalThis[name] = dom.window[name];
  globalThis.requestAnimationFrame = callback => callback();
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  const router = await import('react-router-dom'); globalThis.__journeyRouter = { ...router.default, ...router };
  const base = { appCallerCode: 'shared-code', requestType: 'chat', platformId: 'upstream', status: 'failed', statusCode: 403, model: 'sample-model', logicalModelPublicId: 'business-route', logicalModelId: 'route-id', offeringId: 'matched-offering', provider: 'example-upstream', operation: 'invoke', startedAt: new Date(Date.now() - 60 * 60_000).toISOString(), upstreamCallCount: 1, error: '账户额度不足', providerAttempts: [] };
  globalThis.__journey = { calls: [], rows: [1, 2, 3, 4].map(i => ({ ...base, isFallback: i === 4, expectedModel: 'business-route', id: `row-${i}`, requestId: `request-${i}` })) };
  globalThis.__journey.rows[3].routerTrace = {
    actualModel: base.model, requestedModel: 'business-route', logicalModelPublicId: 'business-route', logicalModelId: 'route-id',
    steps: [
      { order: 1, stage: 'policy', label: 'requested model', value: 'business-route', status: 'info' },
      { order: 2, stage: 'model', label: 'logical model', value: 'business-route (route-id)', status: 'info' },
      { order: 3, stage: 'provider', label: 'actual model', value: base.model, status: 'info' },
      { order: 4, stage: 'fallback', label: 'fallback', value: '上游限流', status: 'warning' },
    ],
  };
  const apiSource = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  const apiNames = [...apiSource.matchAll(/^export (?:async )?function (\w+)/gm)].map(match => match[1]);
  const server = await createServer({ root: process.env.W2_TEST_ROOT || fileURLToPath(new URL('../', import.meta.url)), server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] }, ssr: { noExternal: ['react-router-dom'] }, plugins: [{ name: 'journey-api', enforce: 'pre', resolveId(id) { if (id === 'react-router-dom') return '\0journey-router'; }, load(id) {
    if (id === '\0journey-router') return Object.keys(globalThis.__journeyRouter).filter(name => name !== 'default').map(name => `export const ${name}=globalThis.__journeyRouter.${name};`).join('\n');
    if (id.endsWith('/src/lib/api.ts')) return apiNames.map(name => {
      if (name === 'getLogs') return `export async function getLogs(params) {
        globalThis.__journey.calls.push(params);
        if (globalThis.__journey.group && params.groupTasks === 'true') {
          const anchor = { ...globalThis.__journey.rows[0], runId: 'sample-run',
            taskSummary: globalThis.__journey.summary ?? { count: 2, failed: 1, succeeded: 1, running: 0, missingCost: 1, costUsd: 0.02, tokens: 42, elapsedMs: 1000 } };
          return { success: true, data: { items: [anchor], total: 1 } };
        }
        if (params.taskAnchor) return { success: true, data: { items: globalThis.__journey.rows.slice(0, 2), total: 2 } };
        if (globalThis.__journey.delay && params.status === 'succeeded') return new Promise(resolve => { globalThis.__journey.resolve = resolve; });
        const rows = globalThis.__journey.rows.filter(row =>
          Date.parse(row.startedAt) >= Date.parse(params.from) && Date.parse(row.startedAt) < Date.parse(params.to)
          && (!params.requestId || row.requestId === params.requestId || row.id === params.requestId));
        return { success: true, data: { items: rows.slice((params.page - 1) * 2, params.page * 2), total: rows.length } };
      }`;
      if (name === 'getLogDetail') return 'export async function getLogDetail(id){return {success:true,data:globalThis.__journey.rows.find(row=>row.id===id)}}';
      if (name === 'getLogTrace') return 'export async function getLogTrace(){return {success:true,data:{ambiguous:false,total:1,page:1,pageSize:50,items:[{log:globalThis.__journey.rows[3],recordKind:"request",sameReceiptRecords:0,attempts:[]}]}}}';
      return `export async function ${name}(){return {success:true,data:{items:globalThis.__journey.catalog?.['${name}'] ?? [],statuses:['failed','succeeded'],models:['sample-model']}}}`;
    }).join('\n');
  } }] });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { MemoryRouter, Routes, Route, useLocation, useNavigate } = globalThis.__journeyRouter;
    const { LogsView } = await server.ssrLoadModule('/src/components/LogsView.tsx');
    const { LogTracePage } = await server.ssrLoadModule('/src/pages/LogTracePage.tsx');
    const { buildLogRequestHref, getLogReturnTarget, getLogTaskContext } = await server.ssrLoadModule('/src/lib/logNavigation.ts');
    const Location = () => { globalThis.__journey.navigate = useNavigate(); return React.createElement('output', { id: 'route' }, useLocation().pathname + useLocation().search); };
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: ['/logs?status=failed&model=sample-model'] }, React.createElement(React.Fragment, null, React.createElement(Location), React.createElement(Routes, null, React.createElement(Route, { path: '/usage', element: React.createElement('div', {id:'origin'}, '原账单') }), React.createElement(Route, { path: '/overview', element: React.createElement('div', {id:'origin'}, '原概览') }), React.createElement(Route, { path: '/logs', element: React.createElement(LogsView) }), React.createElement(Route, { path: '/logs/trace', element: React.createElement(LogTracePage) }))))));
    const click = async node => { assert.ok(node, 'expected action exists'); await act(async () => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))); };
    await click([...document.querySelectorAll('button')].find(node => node.textContent === '加载更多'));
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4);
    const callsBeforeBack = globalThis.__journey.calls.length;
    await click(document.querySelectorAll('.lg-log-table-row')[3]);
    await act(async () => globalThis.__journey.navigate(-1));
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4, 'Back retains every page of the live list');
    assert.equal(globalThis.__journey.calls.length, callsBeforeBack, 'Back keeps the same query window and does not load page 1');
    const lastRow = document.querySelectorAll('.lg-log-table-row')[3];
    assert.equal(lastRow.querySelector('.lg-log-model-name').textContent, 'sample-model');
    assert.equal(lastRow.querySelector('[title*="business-route"]'), null);
    const modelAnchor = lastRow.querySelector('a[href^="/models/view"]');
    assert.equal(modelAnchor.querySelector('.lg-log-entity').title, 'sample-model');
    await act(async () => modelAnchor.focus());
    const hover = document.querySelector('.lg-log-entity-hover-card');
    assert.equal(hover.querySelector('strong').textContent, 'sample-model');
    assert.doesNotMatch(hover.textContent, /business-route/);
    await act(async () => {
      modelAnchor.blur();
      await new Promise(resolve => window.setTimeout(resolve, 160));
    });
    assert.equal(document.querySelector('.lg-log-entity-hover-card'), null);
    const modelLink = new URL(modelAnchor.getAttribute('href'), 'http://local');
    assert.equal(modelLink.searchParams.get('model'), 'sample-model');
    assert.equal(modelLink.searchParams.get('modelSource'), 'request');
    assert.equal(modelLink.searchParams.get('logicalModelId'), 'route-id');
    assert.equal(modelLink.searchParams.get('requestOfferingId'), 'matched-offering');
    let entityReturn;
    for (const path of ['/models/view', '/platforms/view', '/app-callers/view']) {
      const link = lastRow.querySelector(`a[href^="${path}"]`);assert.ok(link,`rendered ${path} entry`);const target=new URL(link.getAttribute('href'),'http://local');const context=new URLSearchParams(target.searchParams.get('context'));assert.equal(context.get('status'),'failed');assert.equal(context.get('model'),'sample-model');assert.equal(context.get('selectedLogId'),'row-4');assert.ok(context.get('from'));assert.ok(context.get('to'));if(path==='/app-callers/view')assert.equal(target.searchParams.get('requestType'),'chat');
      entityReturn = getLogReturnTarget(getLogTaskContext(target.search)).href;
      assert.equal(new URL(entityReturn, 'http://local').searchParams.get('liveList'), '1');
    }
    const body = document.querySelector('.lg-log-table-body'); body.scrollTop = 350; body.dispatchEvent(new dom.window.Event('scroll'));
    await click(document.querySelectorAll('.lg-log-table-row')[3]);
    assert.match(document.querySelector('#route').textContent, /status=failed/);
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4);
    assert.match(document.body.textContent, /账户额度不足/);
    const drawer = document.querySelector('[aria-label="请求详情"]');
    assert.ok(drawer.querySelector('[title="sample-model"]'), '详情抽屉顶部显示上游型号');
    assert.doesNotMatch(drawer.textContent, /business-route/);
    await click([...drawer.querySelectorAll('[role="tab"]')].find(node => node.textContent === '路由'));
    assert.match(drawer.textContent, /路由标识.*business-route/);
    const rawRoute = [...drawer.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '查看原始路由标识');
    assert.ok(rawRoute && !rawRoute.open);
    assert.equal(drawer.textContent.match(/business-route/g)?.length, 1, '相同的请求原值和路由标识仅保留在折叠区');
    const visibleTrace = drawer.cloneNode(true);
    visibleTrace.querySelectorAll('details:not([open])').forEach(node => node.remove());
    assert.doesNotMatch(visibleTrace.textContent, /business-route/);
    assert.match(visibleTrace.textContent, /实际模型sample-model/);
    assert.match(visibleTrace.textContent, /上游限流/);
    await click(rawRoute.querySelector('summary'));
    assert.ok(rawRoute.open);
    assert.match(rawRoute.textContent, /business-route.*route-id/);
    const calls = globalThis.__journey.calls.length;
    await click([...document.querySelectorAll('a')].find(node => /核对上游尝试与失败依据|查看完整关联调用链/.test(node.textContent)));
    assert.match(document.querySelector('#route').textContent, /^\/logs\/trace/);
    await click([...document.querySelectorAll('a')].find(node => /返回原请求|返回调用记录/.test(node.textContent)));
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4, 'restores both loaded batches');
    assert.equal(document.querySelectorAll('.lg-log-table-row')[3].getAttribute('aria-current'), 'true');
    assert.equal(document.querySelector('.lg-log-table-body').scrollTop, 350);
    assert.equal(globalThis.__journey.calls.length, calls, 'does not reset list to first batch');
    await click(document.querySelector('[aria-label="关闭详情"]'));
    const route = new URL(document.querySelector('#route').textContent, 'http://local');
    assert.equal(route.searchParams.get('status'), 'failed'); assert.equal(route.searchParams.get('model'), 'sample-model'); assert.equal(route.searchParams.has('transaction'), false);
    assert.equal(route.searchParams.has('to'), false, 'closing after the trace round trip restores a live list');
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4, 'restoring the live window keeps both loaded pages');
    // A delayed response from another filter must never overwrite a restored request list.
    const originalRoute = document.querySelector('#route').textContent;
    globalThis.__journey.delay = true;
    await act(async () => { const status = document.querySelector('select[aria-label="状态"]'); status.value = 'succeeded'; status.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 0, 'old records are cleared while new filter is pending');
    await act(async () => globalThis.__journey.navigate(originalRoute));
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4, 'previous successful filter can resume while another read is pending');
    await act(async () => globalThis.__journey.resolve({ success: true, data: { items: [{ ...base, id: 'wrong-filter', status: 'succeeded' }], total: 1 } }));
    assert.equal(document.querySelectorAll('.lg-log-table-row').length, 4, 'late response cannot replace the resumed list');
    assert.equal(document.querySelector('[data-log-row-id="wrong-filter"]'), null);
    assert.equal(document.querySelector('select[aria-label="状态"]').value, 'failed');
    // An external receipt lookup is one browser entry. Manual drill-down still has its own Back step.
    for (const origin of ['/usage?from=2026-11-01T00%3A00%3A00Z#billing-original', '/overview?range=7d']) {
      await act(async () => globalThis.__journey.navigate(origin));
      await act(async () => globalThis.__journey.navigate(buildLogRequestHref('request-2')));
      assert.match(document.querySelector('#route').textContent, /transaction=row-2/);
      assert.doesNotMatch(document.querySelector('#route').textContent, /openRequest=/);
      await act(async () => globalThis.__journey.navigate(-1));
      assert.ok(document.querySelector('#origin'), 'one Back returns to the originating task');
    }
    await act(async () => globalThis.__journey.navigate('/logs?requestId=request-2&transaction=row-1&openRequest=1'));
    assert.match(document.querySelector('#route').textContent, /transaction=row-1/); assert.doesNotMatch(document.querySelector('#route').textContent, /openRequest=/, 'existing selected record has priority and consumes the intent');
    await act(async () => globalThis.__journey.navigate('/overview?range=7d'));
    await act(async () => globalThis.__journey.navigate('/logs?requestId=not-retained&openRequest=1'));
    assert.doesNotMatch(document.querySelector('#route').textContent, /transaction=/, 'no match does not open or push another entry');
    await act(async () => globalThis.__journey.navigate(-1)); assert.ok(document.querySelector('#origin'));
    await act(async () => globalThis.__journey.navigate('/logs?requestId=not-retained&openRequest=1'));
    await act(async () => { const range = document.querySelector('[aria-label="时间范围"]'); range.value = '7d'; range.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    assert.doesNotMatch(document.querySelector('#route').textContent, /openRequest=/, 'manual range changes end the prior external intent');
    await act(async () => globalThis.__journey.navigate('/logs?requestId=not-retained&openRequest=1'));
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
    await act(async () => { const input = document.querySelector('[aria-label="按请求 ID 查找"]'); setter.call(input, 'request-2'); input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
    await act(async () => document.querySelector('form.lg-log-search').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    assert.match(document.querySelector('#route').textContent, /transaction=row-2/);
    await act(async () => globalThis.__journey.navigate(-1));
    assert.match(document.querySelector('#route').textContent, /requestId=request-2/); assert.doesNotMatch(document.querySelector('#route').textContent, /transaction=/, 'a new manual request search must not inherit the unmatched external replace intent');
    // A notification targets the alert first. A subsequent explicit lookup targets the request.
    await act(async () => globalThis.__journey.navigate('/logs?requestId=request-1&alertId=blocked'));
    await click([...document.querySelectorAll('.lg-logs-tabs button')].find(el => el.textContent === '业务请求'));
    assert.match(document.querySelector('#route').textContent, /alertId=blocked/);
    assert.doesNotMatch(document.querySelector('#route').textContent, /transaction=/);
    await act(async () => { const input = document.querySelector('[aria-label="按请求 ID 查找"]'); setter.call(input, 'request-2'); input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
    await act(async () => document.querySelector('form.lg-log-search').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    assert.match(document.querySelector('#route').textContent, /transaction=row-2/);
    await act(async () => globalThis.__journey.navigate('/logs?requestId=request-1&alertId=blocked'));
    await click([...document.querySelectorAll('button')].find(el => el.textContent === '上游调用'));
    assert.equal(document.querySelector('.lg-log-table-row .lg-log-model-name').textContent, 'sample-model');
    assert.doesNotMatch(document.querySelector('#route').textContent, /alertId=/);
    await act(async () => globalThis.__journey.navigate('/logs'));
    await click(document.querySelector('.lg-log-table-row'));
    assert.match(document.querySelector('#route').textContent, /transaction=row-1/);
    await act(async () => globalThis.__journey.navigate(-1));
    assert.match(document.querySelector('#route').textContent, /^\/logs/); assert.doesNotMatch(document.querySelector('#route').textContent, /transaction=/, 'manual detail Back closes one list drill-down');

    const oldTo = Date.now() - 10 * 60_000;
    const oldWindow = new URLSearchParams({
      range: '7d', status: 'failed', model: 'sample-model',
      from: new Date(oldTo - 7 * 24 * 60 * 60_000).toISOString(),
      to: new Date(oldTo).toISOString(),
    });
    globalThis.__journey.rows.unshift({ ...base, id: 'new-failed', startedAt: new Date(oldTo + 1000).toISOString() });
    await act(async () => globalThis.__journey.navigate('/overview'));
    await act(async () => globalThis.__journey.navigate('/logs?' + oldWindow));
    assert.equal(document.querySelector('[data-log-row-id="new-failed"]'), null);
    const realNow = Date.now;
    const whileHistorical = realNow() + 1000;
    globalThis.__journey.rows.unshift({ ...base, id: 'arrived-while-historical', startedAt: new Date(whileHistorical).toISOString() });
    Date.now = () => whileHistorical + 1000;
    try {
      await act(async () => globalThis.__journey.navigate('/logs?range=7d&status=failed&model=sample-model'));
      assert.ok(document.querySelector('[data-log-row-id="arrived-while-historical"]'), 'sidebar navigation picks up requests made while viewing history');
    } finally { Date.now = realNow; }
    await act(async () => globalThis.__journey.navigate('/logs?' + oldWindow));
    assert.equal(document.querySelector('[data-log-row-id="new-failed"]'), null);
    await click(document.querySelector('[aria-label="刷新日志"]'));
    assert.ok(document.querySelector('[data-log-row-id="new-failed"]'), 'refresh advances an old list window and finds the failed request');
    const refreshed = globalThis.__journey.calls.at(-1);
    assert.equal(refreshed.page, 1);
    assert.equal(refreshed.status, 'failed');
    assert.equal(refreshed.model, 'sample-model');
    assert.equal(Date.parse(refreshed.to) - Date.parse(refreshed.from), 7 * 24 * 60 * 60_000);
    assert.doesNotMatch(document.querySelector('#route').textContent, /[?&]to=/, 'preset list URLs stay live');

    const newRequestAt = Date.parse(refreshed.to) + 1000;
    globalThis.__journey.rows.unshift({ ...base, id: 'newer-failed', startedAt: new Date(newRequestAt).toISOString() });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    Date.now = () => newRequestAt + 1000;
    try {
      await act(async () => document.dispatchEvent(new dom.window.Event('visibilitychange')));
      assert.ok(document.querySelector('[data-log-row-id="newer-failed"]'), 'returning to the tab queries the new request');
      await click(document.querySelector('[data-log-row-id="newer-failed"]'));
      const frozenDetail = document.querySelector('#route').textContent;
      const detailCalls = globalThis.__journey.calls.length;
      await act(async () => document.dispatchEvent(new dom.window.Event('visibilitychange')));
      assert.equal(document.querySelector('#route').textContent, frozenDetail);
      assert.equal(globalThis.__journey.calls.length, detailCalls, 'request details keep their original window when returning to the tab');
      await click(document.querySelector('[aria-label="关闭详情"]'));
      assert.doesNotMatch(document.querySelector('#route').textContent, /[?&]to=/, 'closing live details resumes the live list');
      assert.equal(globalThis.__journey.calls.length, detailCalls, 'closing live details keeps the loaded query until the next refresh');
      const afterClose = Date.now() + 1000;
      globalThis.__journey.rows.unshift({ ...base, id: 'after-close', startedAt: new Date(afterClose).toISOString() });
      Date.now = () => afterClose + 1000;
      await act(async () => document.dispatchEvent(new dom.window.Event('visibilitychange')));
      assert.ok(document.querySelector('[data-log-row-id="after-close"]'), 'returning after closing details finds new requests');
      await act(async () => globalThis.__journey.navigate('/overview'));
      await act(async () => globalThis.__journey.navigate(entityReturn));
      assert.match(document.querySelector('#route').textContent, /liveList=1/);
      await act(async () => document.dispatchEvent(new dom.window.Event('visibilitychange')));
      assert.doesNotMatch(document.querySelector('#route').textContent, /[?&](to|liveList)=/);
      assert.ok(document.querySelector('[data-log-row-id="after-close"]'), 'returning from an entity allows the list to refresh');
    } finally {
      Date.now = realNow;
    }

    const reopen = '[aria-label="重新打开上次查看的请求"]';
    await act(async () => globalThis.__journey.navigate('/logs?runId=revisit-run&anchor=outside-page'));
    assert.ok(!document.body.textContent.includes('刚才查看的请求'));
    await click(document.querySelector('.lg-logs-heading ' + reopen));
    const reopened = new URLSearchParams(document.querySelector('#route').textContent.split('?')[1]);
    assert.equal(reopened.get('transaction'), 'outside-page');
    assert.equal(reopened.get('runId'), 'revisit-run');
    await click(document.querySelector('[aria-label="关闭详情"]'));

    // The task row should load only scoped children, never open its representative by accident.
    globalThis.__journey.group = true;
    await act(async () => globalThis.__journey.navigate('/logs?runId=sample-run'));
    const group = document.querySelector('.lg-task-row');
    const header = document.querySelector('.lg-log-table-head');
    assert.equal(group.style.gridTemplateColumns, header.style.gridTemplateColumns);
    assert.equal(group.querySelector('.lg-log-model-name').textContent, 'sample-model');
    assert.equal(group.querySelector('[data-column="input"]').style.gridColumn, 'span 2');
    assert.match(group.querySelector('[data-column="cost"]').textContent, /\$|未计价/);
    assert.match(group.querySelector('[data-column="status"]').textContent, /1 条异常/);
    assert.match(group.textContent, /2 条请求/);
    assert.match(group.textContent, /1 条异常/);
    assert.equal(document.querySelectorAll('.lg-task-step').length, 0);
    await click(group);
    assert.equal(globalThis.__journey.calls.at(-1).taskAnchor, globalThis.__journey.rows[0].id);
    assert.equal(globalThis.__journey.calls.at(-1).runId, 'sample-run');
    assert.equal(document.querySelectorAll('.lg-task-step').length, 2);
    assert.equal(document.querySelector('.lg-task-step .lg-log-entity').textContent, 'sample-model');
    await click(document.querySelectorAll('.lg-task-step')[1]);
    assert.equal(new URLSearchParams(document.querySelector('#route').textContent.split('?')[1]).get('transaction'), globalThis.__journey.rows[1].id);
    await click(document.querySelector('[aria-label="关闭详情"]'));
    assert.equal(document.querySelector(reopen), null);
    await click(document.querySelector('.lg-task-row'));
    assert.equal(document.querySelectorAll('.lg-task-step').length, 0);
    const usd = { currency: 'USD', amount: 1.1425, providerCount: 10, estimatedCount: 0 };
    const summary = { count: 12, failed: 2, succeeded: 10, running: 0, missingCost: 0, noUsageCount: 2,
      inputTokens: 123, outputTokens: 45, costs: [usd], elapsedMs: 1000 };
    const showSummary = async (runId, overrides = {}) => {
      globalThis.__journey.summary = { ...summary, ...overrides };
      await act(async () => globalThis.__journey.navigate('/logs?runId=' + runId));
      return document.querySelector('.lg-task-row [data-column="cost"]');
    };
    const paid = await showSummary('paid');
    assert.equal(paid.textContent, '$1.14供应商实际');
    assert.match(paid.querySelector('[title]').title, /10 条供应商实际，2 条无可计价用量/);
    assert.equal(document.querySelector('.lg-task-row [data-column="input"]').textContent, '123 tok');
    assert.equal(document.querySelector('.lg-task-row [data-column="output"]').textContent, '45 tok');
    const mixed = await showSummary('mixed', { costs: [usd, { currency: null, amount: 2, providerCount: 0, estimatedCount: 1 }], missingCost: 1, noUsageCount: 0 });
    assert.equal(mixed.textContent, '$1.14供应商实际2.00估算 · 未知币种1 条未计价');
    const estimatedOnly = await showSummary('est-only', {
      costs: [{ currency: 'USD', amount: 0.1312, providerCount: 0, estimatedCount: 3 }],
      missingCost: 0,
      noUsageCount: 0,
    });
    assert.equal(estimatedOnly.textContent, '$0.1312', '普通已知币种估算任务行不应重复显示「估算」副文');
    assert.match(estimatedOnly.querySelector('[title]').title, /3 条估算/);
    const costHelpBtn = document.querySelector('[data-a3="column-help-trigger"]');
    assert.ok(costHelpBtn, '金额列表头必须提供可点击的 ? 说明按钮');
    await click(costHelpBtn);
    const costHelpPopover = document.querySelector('[data-a3="column-help-popover"]');
    assert.ok(costHelpPopover, '点击金额表头 ? 图标后必须弹出计价口径说明浮层');
    assert.match(costHelpPopover.textContent, /公开价估算/);
    await click(costHelpBtn);
    assert.equal(document.querySelector('[data-a3="column-help-popover"]'), null, '再次点击 ? 按钮应关闭说明浮层');
    const empty = await showSummary('empty', { costs: [], noUsageCount: 12, inputTokens: null, outputTokens: null });
    assert.match(empty.textContent, /无可计价用量/);
    assert.doesNotMatch(empty.textContent, /0|未计价/);
    assert.ok(document.querySelector('.lg-task-row [data-column="output"]'));
    await click([...document.querySelectorAll('button')].find(node => node.textContent === '逐条'));
    assert.equal(globalThis.__journey.calls.at(-1).groupTasks, undefined);
    assert.equal(document.querySelector('.lg-task-row'), null);
    assert.match(document.querySelector('#route').textContent, /group=none/);

    // 沿用上面逐条记录生成的真实链接。历史请求和配置页对缺失路由的处理不同。
    const { ModelDetailsPage, ProviderDetailsPage } = await server.ssrLoadModule('/src/pages/EntityDetailsPages.tsx');
    const showModel = async (key, href = modelLink.pathname + modelLink.search, View = ModelDetailsPage) =>
      act(async () => root.render(React.createElement(MemoryRouter, { key, initialEntries: [href] }, React.createElement(View))));
    const upstream = { id: 'physical', platformId: 'upstream', modelName: 'sample-model', enabled: true, pricePerCall: 0.03,
      capabilities: [{ type: 'vision', value: true }, { type: 'tools', value: false }] };
    const catalog = globalThis.__journey.catalog = {
      getModels: [{ ...upstream, id: 'other', platformId: 'not-this', pricePerCall: 9 }, upstream],
      getLogicalModels: [{ id: 'route-id', publicId: 'business-route', enabled: true, capabilities: ['chat'],
        offerings: [{ id: 'target', targetId: upstream.id, targetKind: 'model', enabled: true, targetName: upstream.modelName }] }],
    };
    await showModel('visible');
    assert.equal(document.querySelector('#capabilities .lg-entity-detail-capabilities')?.textContent, 'vision');
    catalog.getLogicalModels[0].offerings[0].upstreamModelId = 'another-version';
    await showModel('reassigned');
    assert.match(document.querySelector('#capabilities').textContent, /未取得/);
    assert.doesNotMatch(document.querySelector('#routing').textContent, /继承 Provider/);
    assert.doesNotMatch(document.body.textContent, /USD 0\.03\/次|当前模型尚未声明能力/);
    catalog.getLogicalModels = [];
    await showModel('removed');
    assert.equal(document.querySelector('h1')?.textContent, 'sample-model');
    assert.match(document.body.textContent, /USD 0\.03\/次/);
    assert.doesNotMatch(document.body.textContent, /USD 9\/次/);
    assert.equal(globalThis.__journey.calls.at(-1).model, 'sample-model');
    catalog.getModels = [{ ...upstream, name: 'sample-model', modelName: 'unrelated' }];
    await showModel('unregistered');
    assert.equal(document.querySelector('h1')?.textContent, 'sample-model');
    assert.match(document.body.textContent, /当前配置未解析/);
    assert.doesNotMatch(document.body.textContent, /USD 0\.03\/次|unrelated/);

    // 日志中观测到的供应方没有配置。同名公开模型不能成为这条记录的路由。
    globalThis.__journey.rows = [{ ...base, id: 'observed', logicalModelId: null }];
    catalog.getLogicalModels = [{ id: 'other-logical', publicId: base.model, name: '同名公开模型', capabilities: [], offerings: [] }];
    catalog.getModels = [upstream];
    await showModel('observed', '/platforms/view?name=example-upstream', ProviderDetailsPage);
    const observed = document.querySelector('#models a.lg-collection-detail-card').getAttribute('href');
    const query = new URL(observed, 'http://local').searchParams;
    assert.equal(query.get('modelSource'), 'request');
    assert.equal(query.get('platformId'), 'upstream');
    await showModel('observed-model', observed);
    assert.equal(document.querySelector('h1').textContent, base.model);
    assert.match(document.body.textContent, /USD 0\.03\/次/);
  } finally {
    if (root) await act(async () => root.unmount()); await server.close(); dom.window.close();
    for (const name of names) globalThis[name] = previous[name];
    delete globalThis.IS_REACT_ACT_ENVIRONMENT; delete globalThis.__journey; delete globalThis.__journeyRouter;
  }
});
