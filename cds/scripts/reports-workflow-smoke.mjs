/** Deterministic reading/layout regression; never a live service acceptance result.
 * Run: PWPATH=... CDS_REPORTS_EVIDENCE=/tmp/reports pnpm exec tsx scripts/reports-workflow-smoke.mjs
 * CDS_REPORTS_SOURCE may point at another checkout's cds directory to run this exact script against the old UI.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';
import { buildReportsOverview } from '../src/services/acceptance-overview.ts';
import { buildPipelineOverview, buildPipelineSeries } from '../src/services/acceptance-pipeline.ts';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PWPATH || 'playwright');
const source = path.resolve(process.env.CDS_REPORTS_SOURCE || fileURLToPath(new URL('..', import.meta.url)));
const out = process.env.CDS_REPORTS_EVIDENCE || '/tmp/cds-reports-workflow';
await fs.mkdir(out, { recursive: true });
const { startViteDevServer } = await import(pathToFileURL(path.join(source, 'scripts/lib/vite-dev-server.mjs')));
const server = await startViteDevServer();
const browser = await chromium.launch({ headless: true, executablePath: process.env.CDS_CHROMIUM_PATH }).catch(error => { server.stop(); throw error; });
const now = new Date('2026-11-15T12:00:00Z');
const projectFacts = resolveFixture('/api/projects').projects[0];
const projects = [{ ...projectFacts, id: 'fixture-project', name: '阅读样例', aliasName: '阅读样例', slug: 'reading-fixture' }, { ...projectFacts, id: 'fixture-other', name: '另一个项目', aliasName: '另一个项目', slug: 'other-fixture' }];
const makeReports = n => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, title: `功能验收 · 阅读对象${String(i).padStart(2,'0')} · 2026-11-15`, format: 'html', sizeBytes: 1234, createdAt: new Date(now.getTime() - (i + 1) * 60000).toISOString(), projectId: 'fixture-project', folderId: i === 0 ? 'f1' : null, verdict: i % 3 === 0 ? 'fail' : 'pass', defectCounts: { p0: 0, p1: i % 3 === 0 ? 1 : 0, p2: 0 }, tier: 'L2', branch: `feature/reading-${i}`, commitSha: (i + 1).toString(16).padStart(40, 'a'), reportType: 'acceptance' }));
const makeDecisionReports = () => [
  { ...makeReports(1)[0], title: '演示数据：回归验收（未通过）', tier: 'regression', defectCounts: undefined, branch: 'feat/sample-running', commitSha: undefined },
  { ...makeReports(2)[1], title: '分支预览 其他系统 监控检查异常，原因未明', format: 'markdown', verdict: undefined, tier: undefined, defectCounts: undefined, branch: undefined, commitSha: undefined },
];
const longReportTitle = '功能验收 · 这是一份需要完整阅读才能区分目标和范围的超长报告标题'.repeat(3) + ' · 末尾标识可辨认';
const longReportBranch = 'feature/long-branch-name-that-must-wrap-without-losing-the-distinguishing-final-suffix-20261115';
const makeBranches = reports => reports.map((report, i) => ({ id: `b${i}`, projectId: report.projectId, branch: report.branch, commitSha: report.commitSha, status: 'running', createdAt: report.createdAt, lastDeployAt: report.createdAt, services: { web: { status: 'running' } } }));
const folders = [{ id: 'f1', name: '回归证据', projectId: 'fixture-project', createdAt: now.toISOString() }];
const task = i => ({ id: `t${i}`, title: `审查样例${i}`, projectId: 'fixture-project', sourceType: 'github', sourceName: `reading-${i}`, branchName: 'feature/reading', status: 'completed', phase: 'completed', progress: { totalFiles: 8, scannedFiles: 8 }, createdAt: now.toISOString(), updatedAt: now.toISOString(), delivery: { status: 'not_requested' }, findingsSummary: { p1: 1 }, reportId: 'r0' });
const results = [], metrics = [], unknown = new Set(), writes = [], pageErrors = [];
async function fixture({ width = 1440, theme = 'light', count = 2, reviews = 2, decisionRows = false, unrecorded = false, failFolders = false, failReports = false, failReview = false, failOverview = false, directReports = [], failDirectReports = [], reportProjects = {}, inspection = { templates: [], tasks: [] }, failInspection = false } = {}) {
  const state = { count, reviews, decisionRows, failFolders, failReports, failReview, failOverview,
    directReports: new Map(directReports.map(report => [report.id, report])), failDirectReports: new Set(failDirectReports),
    metadataReads: [], reportReads: [], acceptanceReads: [], heldReports: new Map(), reportProjects, inspection, failInspection };
  const holdReport = id => {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    state.heldReports.set(id, { wait, release });
    return async () => { release(); await Promise.all(state.metadataReads.filter(read => read.id === id).map(read => read.finished)); };
  };
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addInitScript(theme => { if (window === window.top) localStorage.setItem('cds_theme', theme); }, theme);
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname.replace(/^\/_cds/, '');
    if (url.origin !== server.url) { await route.abort(); throw new Error('Fixture attempted non-local access: ' + url.origin); }
    if (pathname === '/fixture-download') return route.fulfill({ contentType: 'text/plain', headers: { 'Content-Disposition': 'attachment; filename=fixture.txt' }, body: 'synthetic download only' });
    if (!pathname.startsWith('/api/')) return route.continue();
    if (request.method() !== 'GET') { writes.push(pathname); return route.fulfill({ status: 405, json: { error: 'fixture forbids writes' } }); }
    if (isEventStream(pathname)) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    const error = (status = 500) => route.fulfill({ status, headers: { 'x-cds-request-id': 'fixture-error' }, json: { error: '合成读取错误' } });
    const reports = (state.decisionRows ? makeDecisionReports().map((report, i) => state.decisionRows === 'long' && i === 0
      ? { ...report, title: longReportTitle, branch: longReportBranch }
      : state.decisionRows === 'mixed' && i === 1 ? { ...report, projectId: 'fixture-other' } : report) : makeReports(state.count).map(report => unrecorded ? { ...report, defectCounts: undefined } : report))
      .map(report => ({ ...report, projectId: state.reportProjects[report.id] ?? report.projectId, ...state.reportFlags?.[report.id] })).concat(state.events ?? []);
    if (pathname === '/api/reports') {
      state.reportReads.push({ projectId: url.searchParams.get('projectId'), status: state.failReports ? (typeof state.failReports === 'number' ? state.failReports : 500) : 200 });
      return state.failReports ? error(typeof state.failReports === 'number' ? state.failReports : 500) : route.fulfill({ json: { reports: url.searchParams.has('projectId') ? reports.filter(report => report.projectId === url.searchParams.get('projectId')) : reports } });
    }
    if (pathname === '/api/report-folders') return state.failFolders ? error() : route.fulfill({ json: { folders: url.searchParams.has('projectId') ? folders.filter(folder => folder.projectId === url.searchParams.get('projectId')) : folders } });
    if (pathname === '/api/reports/overview') return state.failOverview ? error() : route.fulfill({ json: { overview: buildReportsOverview(reports, [], { to: now, days: Number(url.searchParams.get('days') || 7) }) } });
    if (pathname === '/api/reports/pipeline') return route.fulfill({ json: { pipeline: buildPipelineOverview(projects, makeBranches(reports), [], reports, { now, recentDays: Number(url.searchParams.get('recentDays') || 7) }), series: buildPipelineSeries(projects, makeBranches(reports), reports, { now, days: 90 }) } });
    if (/^\/api\/reports\/[^/]+\/raw$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/')[3]);
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh"><body><h1>阅读正文已到达</h1><p>合成报告证据</p><p>报告编号：${id.replace(/[&<>"']/g, '')}</p></body></html>` });
    }
    if (/^\/api\/reports\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/')[3]);
      const report = state.directReports.get(id) ?? reports.find(report => report.id === id);
      const status = state.failDirectReports.has(id) ? 503 : report ? 200 : 404;
      let finish;
      const read = { id, status, delivered: false, finished: new Promise(resolve => { finish = resolve; }) };
      state.metadataReads.push(read);
      try {
        const gate = state.heldReports.get(id);
        if (gate) await gate.wait;
        if (status === 200) await route.fulfill({ json: { report } });
        else await route.fulfill({ status, headers: { 'x-cds-request-id': 'fixture-report-detail' }, json: { error: status === 503 ? '合成报告详情暂不可用' : '合成报告不存在' } });
        read.delivered = true;
      } catch (error) { read.deliveryError = error.message; }
      finally { finish(); }
      return;
    }
    if (pathname === '/api/acceptance/templates' || pathname === '/api/acceptance/tasks') {
      state.acceptanceReads.push({ path: pathname, projectId: url.searchParams.get('projectId') });
      if (state.failInspection) return error();
      return route.fulfill({ json: pathname.endsWith('/templates') ? { templates: state.inspection.templates } : { tasks: state.inspection.tasks } });
    }
    if (pathname === '/api/acceptance/matrix') return route.fulfill({ json: { tasks: state.inspection.tasks, rows: state.inspection.tasks.length ? [{ templateId: 'tpl1', caseId: 'LOGIN-01', title: '登录后进入首页', module: '账号', criticality: 'core',
      cells: state.inspection.tasks.map((value, i) => ({ taskId: value.id, applicable: true, status: i ? 'fail' : 'pass', flaky: false, evidence: [] })) }] : [] } });
    if (pathname === '/api/projects') return route.fulfill({ json: { projects, canManageProjects: true } });
    if (pathname === '/api/code-reviews') {
      if (state.failReview) return error();
      const offset = Number(url.searchParams.get('offset') || 0), total = state.reviews;
      return route.fulfill({ json: { tasks: Array.from({ length: Math.max(0, Math.min(10, total - offset)) }, (_, i) => task(i + offset)), totals: { source: total, report: 0, all: total }, newCount: 0, historyCount: 0, snapshotAt: now.toISOString(), page: { offset, limit: 10, total, nextOffset: offset + 10 < total ? offset + 10 : null } } });
    }
    if (pathname === '/api/cds-system/connections') return route.fulfill({ json: { connections: [] } });
    const body = resolveFixture(pathname);
    if (body === null) unknown.add(pathname);
    return route.fulfill({ json: body ?? {} });
  });
  const page = await context.newPage(); page.setDefaultTimeout(8000); page.setDefaultNavigationTimeout(30000); // Vite cold startup is not the layout latency assertion.
  page.on('pageerror', error => pageErrors.push(error.message));
  return { page, context, state, holdReport };
}
async function settled(page) {
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
}
async function dismissReportMenu(page) {
  // 等菜单接管键盘及指针事件后再按 Esc，避免在浮层注册完成前发键。
  await page.waitForFunction(() => {
    const menu = document.activeElement?.closest('[role="menu"]');
    return menu && getComputedStyle(document.body).pointerEvents === 'none' && getComputedStyle(menu).pointerEvents === 'auto';
  });
  await settled(page);
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'hidden' });
}
async function shot(page, name) { await settled(page); await page.screenshot({ path: path.join(out, name + '.png') }); }
async function check(name, run) {
  if (process.env.CDS_REPORTS_CASE && !process.env.CDS_REPORTS_CASE.split('|').some(filter => name.includes(filter))) return;
  try { await run(); results.push({ name, pass: true }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, pass: false, error: error.message }); console.log('FAIL ' + name + ': ' + error.message.slice(0, 400)); }
}
const topAction = async (page, name) => {
  const more = page.getByRole('button', { name: '更多操作', exact: true });
  if (await more.isVisible()) await more.click();
  await page.getByRole('button', { name, exact: true }).filter({ visible: true }).first().click();
};
const row = page => page.locator('#reports-ledger [data-report-id]').first();
const metadataRequest = (request, id) => request.method() === 'GET'
  && new URL(request.url()).pathname.replace(/^\/_cds/, '') === `/api/reports/${encodeURIComponent(id)}`;
async function reportBody(page, report) {
  await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达', exact: true }).waitFor();
  await page.frameLocator('iframe').getByText(`报告编号：${report.id}`, { exact: true }).waitFor();
  assert.equal(await page.locator('iframe').count(), 1, 'exactly one report viewer is mounted');
  assert.equal(await page.locator('iframe').getAttribute('title'), report.title, 'reader metadata and body identify the same report');
}
try {
  for (const [width, theme] of [[1440, 'light'], [390, 'dark']]) {
    await check(`report-video-badge-${width}-${theme}`, async () => {
      const { page, context, state } = await fixture({ width, theme, count: 3 });
      try {
        state.reportFlags = { r0: { hasVideo: true }, r1: { hasVideo: false } };
        await page.goto(server.url + '/reports?project=fixture-project');
        const record = id => page.locator(`[data-report-id="${id}"]`);
        const badge = id => record(id).getByTitle('含视频', { exact: true });
        await badge('r0').waitFor();
        assert.match(await record('r0').getAttribute('aria-label'), /含视频/);
        for (const id of ['r1', 'r2']) {
          await record(id).waitFor();
          assert.equal(await badge(id).count(), 0, 'false and missing flags have no camera');
        }
        await shot(page, `report-video-badge-${width}-${theme}`);
        await badge('r0').click();
        await reportBody(page, makeReports(1)[0]);
        state.reportFlags = { r0: { hasVideo: false }, r1: { hasVideo: true } };
        await page.goto(server.url + '/reports?project=fixture-project');
        await badge('r1').waitFor();
        await record('r0').waitFor();
        assert.equal(await badge('r0').count(), 0, 'a removed video clears the camera');
      } finally { await context.close(); }
    });
  }

  await check('direct-report-metadata-503-has-real-retry', async () => {
    const report = { ...makeReports(1)[0], id: 'archived-retry', title: '新归档报告 · 重读样例', folderId: null };
    const { page, context, state } = await fixture({ count: 0, directReports: [report], failDirectReports: [report.id] });
    try {
      await page.goto(server.url + `/reports?project=fixture-project&report=${report.id}`);
      const retry = page.getByRole('button', { name: '重试打开报告', exact: true });
      await retry.waitFor(); await settled(page);
      const before = state.metadataReads.length;
      assert(before > 0 && state.metadataReads.every(read => read.status === 503), 'failure is a real detail GET503, not an empty list');
      assert.equal(await page.locator('iframe:visible').count(), 0);
      state.failDirectReports.delete(report.id);
      const requestedAgain = page.waitForRequest(request => metadataRequest(request, report.id));
      await retry.click(); await requestedAgain; await reportBody(page, report);
      assert(state.metadataReads.slice(before).some(read => read.id === report.id && read.status === 200 && read.delivered), 'retry really sends another successful metadata GET');
      metrics.push({ case: 'direct-report-metadata-503-has-real-retry', failedMetadataReads: before, metadataReadsAfterRetry: state.metadataReads.length, rawBody: report.id });
      await shot(page, 'direct-report-retry');
    } finally { await context.close(); }
  });
  for (const failReports of [false, 503]) await check(`direct-report-independent-of-${failReports ? 'failed' : 'empty'}-list`, async () => {
    const report = { ...makeReports(1)[0], id: 'archived-outside-list', title: '新归档报告 · 尚未进入清单', folderId: null };
    const { page, context, state } = await fixture({ width: 390, count: 0, failReports, directReports: [report] });
    try {
      await page.goto(server.url + `/reports?project=fixture-project&report=${report.id}`);
      await reportBody(page, report);
      if (failReports) await page.getByRole('button', { name: '重试读取报告', exact: true }).waitFor();
      await settled(page); await reportBody(page, report);
      assert(state.reportReads.some(read => read.status === (failReports || 200)), 'list really returned the requested empty/503 fixture');
      assert.equal(await page.getByText('还没有验收报告', { exact: true }).filter({ visible: true }).count(), 0, 'list empty state does not replace the selected reader');
      await shot(page, `direct-report-list-${failReports ? '503' : 'empty'}`);
    } finally { await context.close(); }
  });
  await check('direct-report-late-A-cannot-replace-new-B', async () => {
    const archived = { ...makeReports(1)[0], id: 'archived-slow-A', title: '新归档慢响应 A', folderId: null };
    const next = makeReports(2)[1];
    const { page, context, state, holdReport } = await fixture({ directReports: [archived] });
    const release = holdReport(archived.id);
    try {
      const started = page.waitForRequest(request => metadataRequest(request, archived.id));
      await page.goto(server.url + `/reports?project=fixture-project&report=${archived.id}`); await started;
      const nextRow = page.locator('#reports-ledger [data-report-id="r1"]'); await nextRow.waitFor(); await nextRow.click();
      await reportBody(page, next);
      await release(); await settled(page); await reportBody(page, next);
      assert(state.metadataReads.filter(read => read.id === archived.id).every(read => read.delivered), 'late A was actually delivered, not hidden by request cancellation');
      assert.equal(await page.getByText(archived.title, { exact: true }).filter({ visible: true }).count(), 0);
      metrics.push({ case: 'direct-report-late-A-cannot-replace-new-B', lateReport: archived.id, selectedBody: next.id, lateDeliveries: state.metadataReads.filter(read => read.id === archived.id).length });
      await shot(page, 'direct-report-reversed-response');
    } finally { await release(); await context.close(); }
  });
  await check('direct-report-cross-project-late-response-cannot-backfill', async () => {
    const archived = { ...makeReports(1)[0], id: 'archived-project-A', title: '旧项目慢响应报告', folderId: null };
    const next = { ...makeReports(2)[1], projectId: 'fixture-other' };
    const { page, context, state, holdReport } = await fixture({ directReports: [archived], reportProjects: { r1: 'fixture-other' } });
    const release = holdReport(archived.id);
    try {
      const started = page.waitForRequest(request => metadataRequest(request, archived.id));
      await page.goto(server.url + `/reports?project=fixture-project&report=${archived.id}`); await started; await row(page).waitFor();
      await topAction(page, '功能巡检');
      const project = page.getByRole('combobox', { name: '巡检项目', exact: true });
      await project.locator('option[value="fixture-other"]').waitFor({ state: 'attached' }); await project.selectOption('fixture-other');
      await page.waitForURL(url => url.searchParams.get('project') === 'fixture-other');
      await page.getByRole('button', { name: '返回验收报告', exact: true }).click();
      const nextRow = page.locator('#reports-ledger [data-report-id="r1"]'); await nextRow.waitFor(); await nextRow.click(); await reportBody(page, next);
      await release(); await settled(page); await reportBody(page, next);
      assert.equal(new URL(page.url()).searchParams.get('project'), 'fixture-other');
      assert(state.metadataReads.filter(read => read.id === archived.id).every(read => read.delivered), 'old-project response was delivered after the project changed');
      assert.equal(await page.getByText(archived.title, { exact: true }).filter({ visible: true }).count(), 0);
      metrics.push({ case: 'direct-report-cross-project-late-response-cannot-backfill', selectedProject: 'fixture-other', selectedBody: next.id, oldProjectDeliveries: state.metadataReads.filter(read => read.id === archived.id).length });
      await shot(page, 'direct-report-project-race');
    } finally { await release(); await context.close(); }
  });
  await check('acceptance-templates-independent-of-report-503', async () => {
    const { page, context, state } = await fixture({ failReports: 503 });
    try {
      await page.goto(server.url + '/reports?project=fixture-project&view=templates');
      const heading = page.getByRole('heading', { name: '还没有巡检记录', exact: true }); await heading.waitFor();
      await page.getByRole('button', { name: '返回验收报告', exact: true }).click();
      await page.getByRole('button', { name: '重试读取报告', exact: true }).waitFor();
      await page.goto(server.url + '/reports?project=fixture-project&view=templates'); await heading.waitFor(); await settled(page);
      assert.equal(await page.getByRole('button', { name: '重试读取报告', exact: true }).count(), 0, 'failed report loading does not cover the templates workspace');
      assert(await page.getByRole('button', { name: '新建功能清单', exact: true }).first().isEnabled(), 'templates retain their own working controls');
      assert(state.reportReads.some(read => read.status === 503));
      assert(state.acceptanceReads.some(read => read.path === '/api/acceptance/templates' && read.projectId === 'fixture-project'));
      assert(state.acceptanceReads.some(read => read.path === '/api/acceptance/tasks' && read.projectId === 'fixture-project'));
      await shot(page, 'templates-despite-report-503');
    } finally { await context.close(); }
  });
  const inspectionTemplate = { id: 'tpl1', projectId: 'fixture-project', title: '核心功能', description: '每周检查一次', version: 1, createdAt: now.toISOString(),
    cases: [{ caseId: 'LOGIN-01', title: '登录后进入首页', module: '账号', criticality: 'core', environments: ['production'], breadcrumb: ['首页'], entryPath: '/', preconditions: [], inputs: [], steps: [], assertions: [], evidenceRequired: true, cleanup: 'none', cleanupInstructions: '', owner: '测试' }] };
  const inspectionRound = i => ({ id: `round${i}`, projectId: 'fixture-project', templateId: 'tpl1', templateVersion: 1, title: `第 ${i} 轮检查`, environment: 'production', status: 'completed', cases: inspectionTemplate.cases, results: {}, createdAt: now.toISOString(),
    summary: { planned: 1, executed: 1, pass: i === 1 ? 1 : 0, fail: i === 1 ? 0 : 1, blocked: 0, notRun: 0, flaky: 0, gate: i === 1 ? 'pass' : 'fail' } });
  for (const width of [1440, 390]) for (const theme of ['light', 'dark']) await check(`inspection-states-${width}-${theme}`, async () => {
    const { page, context, state } = await fixture({ width, theme });
    try {
      await page.goto(server.url + '/reports?project=fixture-project'); await row(page).waitFor();
      assert.equal(await page.getByRole('button', { name: /测试清单|执行任务|历史矩阵/ }).count(), 0, 'reports page no longer carries the four-tab row');
      await topAction(page, '功能巡检');
      const start = page.getByRole('heading', { name: '还没有巡检记录', exact: true }); await start.waitFor();
      assert.equal(await page.getByRole('navigation', { name: '功能巡检步骤' }).count(), 0, 'empty inspection offers no empty pages to click through');
      assert(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'start page overflows horizontally');
      await shot(page, `inspection-start-${width}-${theme}`);
      for (const view of ['tasks', 'matrix']) { await page.goto(server.url + `/reports?project=fixture-project&view=${view}`); await start.waitFor(); }
      await page.getByRole('button', { name: '新建功能清单', exact: true }).click();
      await page.getByRole('heading', { name: '新建功能清单', exact: true }).waitFor();
      state.inspection.templates = [inspectionTemplate];
      await page.goto(server.url + '/reports?project=fixture-project&view=matrix');
      await page.getByRole('button', { name: '开始第一轮', exact: true }).waitFor();
      const steps = page.getByRole('navigation', { name: '功能巡检步骤' });
      assert.equal(await steps.getByRole('button', { name: /历次对比/ }).count(), 0, 'comparison waits for a first round');
      state.inspection.tasks = [inspectionRound(1), inspectionRound(2)];
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await steps.getByRole('button', { name: /历次对比/ }).click();
      await page.getByRole('link', { name: '第 2 轮检查', exact: true }).waitFor();
      assert(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'comparison overflows horizontally');
      await shot(page, `inspection-matrix-${width}-${theme}`);
      await steps.getByRole('button', { name: /每轮检查/ }).click(); await page.getByRole('button', { name: '查看与继续执行' }).first().waitFor();
      await shot(page, `inspection-rounds-${width}-${theme}`);
      await page.getByRole('button', { name: '返回验收报告', exact: true }).click(); await row(page).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('view'), null);
    } finally { await context.close(); }
  });
  await check('inspection-scope-and-failure', async () => {
    const { page, context, state } = await fixture({ failInspection: true });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      await topAction(page, '功能巡检');
      await page.getByRole('combobox', { name: '巡检项目', exact: true }).selectOption('fixture-project');
      await page.getByText('操作未完成', { exact: false }).first().waitFor();
      assert.equal(await page.getByRole('heading', { name: '还没有巡检记录', exact: true }).count(), 0, 'a failed read is not reported as empty');
      state.failInspection = false;
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByRole('heading', { name: '还没有巡检记录', exact: true }).waitFor();
      await page.getByRole('button', { name: '返回验收报告', exact: true }).click(); await row(page).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('project'), null, 'entering from all projects returns to all projects');
    } finally { await context.close(); }
  });
  for (const theme of ['light', 'dark']) await check(`one-list-two-widths-${theme}`, async () => {
    const { page, context } = await fixture({ theme, count: 60, unrecorded: true });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      await page.getByRole('group', { name: '验收结论' }).getByRole('button', { name: /^通过/ }).click();
      const ids = () => page.locator('#reports-ledger [data-report-id]').evaluateAll(rows => rows.map(el => el.dataset.reportId));
      const rows = page.locator('[data-report-rows]'), before = await ids();
      // 没记录缺陷数的行带一段读屏文字；它若不随清单滚动，整页会多出一条滚动条。
      const scrolls = await page.evaluate(() => { const main = document.querySelector('.cds-main'), list = document.querySelector('[data-report-rows]'); return { hidden: list.querySelectorAll('.sr-only').length, list: list.scrollHeight - list.clientHeight, main: main.scrollHeight - main.clientHeight }; });
      assert(scrolls.hidden > 0 && scrolls.list > 0 && scrolls.main <= 1, 'only the list scrolls, never the whole page: ' + JSON.stringify(scrolls));
      await rows.evaluate(el => { el.dataset.sameNode = 'yes'; }); const target = page.locator('#reports-ledger [data-report-id="r40"]'); await target.scrollIntoViewIfNeeded(); const scroll = await rows.evaluate(el => el.scrollTop);
      assert(scroll > 0); const wide = (await rows.boundingBox()).width;
      await target.click(); await page.locator('iframe').waitFor(); await settled(page);
      assert.deepEqual(await ids(), before, 'opening a report keeps the same order and the same filter'); assert.equal(await rows.getAttribute('data-same-node'), 'yes', 'it is the same list, not a second one');
      assert((await rows.boundingBox()).width < wide / 2); await shot(page, `one-list-reading-${theme}`);
      const frames = await page.evaluate(() => { const px = el => ['Top', 'Right', 'Bottom', 'Left'].map(side => parseFloat(getComputedStyle(el)[`border${side}Width`])); const main = document.querySelector('.cds-main').getBoundingClientRect(), list = document.querySelector('[data-report-rows]').getBoundingClientRect(), body = document.querySelector('iframe').getBoundingClientRect();
        return { list: px(document.querySelector('#reports-ledger')), rows: px(document.querySelector('[data-report-id]')), reader: px(document.querySelector('iframe').parentElement.parentElement), left: list.left - main.left, right: main.right - body.right, bottom: main.bottom - body.bottom, gap: body.left - list.right }; });
      assert.deepEqual([frames.list, frames.rows, frames.reader].flat().filter(Boolean), [], 'no frames or row rules: ' + JSON.stringify(frames));
      assert([frames.left, frames.right, frames.bottom].every(value => Math.abs(value) < 1) && frames.gap < 3, 'both panes run edge to edge with one line between them: ' + JSON.stringify(frames));
      await page.locator('[data-active-report]').focus(); await page.keyboard.press('ArrowDown'); await page.waitForURL(url => url.searchParams.get('report') === 'r41');
      await page.keyboard.press('ArrowUp'); await page.waitForURL(url => url.searchParams.get('report') === 'r40');
      await page.getByRole('button', { name: '排序和分组' }).click(); await page.getByRole('menu').waitFor(); await page.keyboard.press('Escape'); await page.getByRole('menu').waitFor({ state: 'hidden' }); assert.equal(await page.locator('iframe').count(), 1, 'Escape closes the menu first');
      await page.getByRole('button', { name: '全屏查看报告' }).click(); await page.keyboard.press('Escape'); await page.getByRole('button', { name: '全屏查看报告' }).waitFor(); assert.equal(await page.locator('iframe').count(), 1, 'Escape leaves full screen first');
      await page.locator('[data-active-report]').focus(); await page.keyboard.press('Escape'); await page.locator('iframe').waitFor({ state: 'detached' }); await settled(page);
      assert(Math.abs(await rows.evaluate(el => el.scrollTop) - scroll) < 2, 'Escape returns to the same place in the list'); assert.deepEqual(await ids(), before);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-report-id')), 'r40');
    } finally { await context.close(); }
  });
  for (const width of [1440, 390]) for (const theme of ['light', 'dark']) await check(`report-return-paths-${width}-${theme}`, async () => {
    const { page, context } = await fixture({ width, theme, count: 35 });
    try {
      const crumb = page.getByRole('navigation', { name: '面包屑' }), reading = page.locator('iframe');
      const open = async id => { await page.locator(`#reports-ledger [data-report-id="${id}"]`).click(); await reading.waitFor(); assert.equal(new URL(page.url()).searchParams.get('report'), id, 'the open report is in the address'); };
      await page.goto(server.url + '/code-reviews'); await page.goto(server.url + '/reports'); await row(page).waitFor();
      const target = page.locator('#reports-ledger [data-report-id="r30"]'); await target.scrollIntoViewIfNeeded();
      const scroll = await page.locator('[data-report-rows]').evaluate(el => el.scrollTop); assert(scroll > 0, 'start from the middle of the list');
      await open('r30'); await settled(page); await shot(page, `reader-header-${width}-${theme}`);
      const header = await page.evaluate(() => { const back = document.querySelector('[aria-label="返回报告首页"]'), bar = back.parentElement, h = bar.querySelector('h2'); return { title: h.getBoundingClientRect().width, bar: bar.getBoundingClientRect().width, barHeight: bar.getBoundingClientRect().height, overflow: document.documentElement.scrollWidth > innerWidth,
        small: [...bar.querySelectorAll('button,a')].map(el => ({ name: el.getAttribute('aria-label') || el.textContent.trim(), w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height })).filter(x => x.w && (!x.name || (innerWidth < 1024 && (x.w < 44 || x.h < 44)))) }; });
      if (width === 1440) assert(await page.locator('[data-active-report]').evaluate(el => { const box = el.parentElement.getBoundingClientRect(), r = el.getBoundingClientRect(); return r.top >= box.top && r.bottom <= box.bottom; }), 'the directory shows where the open report lives');
      assert(header.title / header.bar > 0.6, 'the title gets most of the header: ' + JSON.stringify(header)); assert(!header.overflow); assert.deepEqual(header.small, [], 'icon actions are named and touchable');
      // 清单常驻页面，那一行一直在；要等正文收起，才算真的退回来了。
      await page.goBack(); await reading.waitFor({ state: 'detached' }); await settled(page);
      assert.equal(new URL(page.url()).pathname, '/reports', 'browser back returns to the list, not out of the acceptance center');
      const restored = await page.evaluate(() => ({ scroll: document.querySelector('[data-report-rows]').scrollTop, focus: document.activeElement?.getAttribute('data-report-id') || document.activeElement?.tagName }));
      assert(Math.abs(restored.scroll - scroll) < 2 && restored.focus === 'r30', 'browser back restores scroll and focus: ' + JSON.stringify({ expected: scroll, ...restored }));
      await page.goForward(); await reading.waitFor(); await page.reload(); await reading.waitFor();
      await page.getByRole('button', { name: '返回报告首页' }).click(); await reading.waitFor({ state: 'detached' }); assert.equal(new URL(page.url()).searchParams.get('report'), null);
      await page.locator('[data-report-rows]').evaluate(el => el.scrollTo(0, 0)); await open('r0');
      if (width === 1440) {
        await page.getByRole('button', { name: /^打开报告：功能验收 · 阅读对象03/ }).click(); await page.waitForURL(url => url.searchParams.get('report') === 'r3');
        await page.goBack(); await reading.waitFor({ state: 'detached' }); assert.equal(new URL(page.url()).searchParams.get('report'), null, 'one back step leaves the reader even after switching reports');
        await open('r0');
        await crumb.getByRole('button', { name: '回归证据', exact: true }).click(); await reading.waitFor({ state: 'detached' });
        assert.equal(await page.locator('#reports-ledger [data-report-id]').count(), 1, 'folder crumb narrows the list to that folder');
        await shot(page, `crumb-folder-${width}-${theme}`);
        assert.equal(await crumb.getByRole('button', { name: '回归证据', exact: true }).count(), 0, 'the current directory is not a link to itself');
        await crumb.getByRole('button', { name: '阅读样例', exact: true }).click(); await page.waitForFunction(() => document.querySelectorAll('#reports-ledger [data-report-id]').length === 35);
      }
      await crumb.getByRole('button', { name: '验收中心', exact: true }).click(); await reading.waitFor({ state: 'detached' }); await row(page).waitFor();
      assert.equal(await crumb.getByRole('button').count(), 0, 'at the top level there is nothing above to return to');
    } finally { await context.close(); }
  });
  for (const theme of ['light', 'dark']) for (const scope of ['', '?project=fixture-project']) await check(`report-split-drag-${theme}${scope ? '-project' : '-all'}`, async () => {
    const { page, context } = await fixture({ theme, count: 12 });
    try {
      await page.goto(server.url + '/reports' + scope); await row(page).waitFor(); await row(page).click();
      await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor(); await settled(page);
      const handle = page.getByRole('separator', { name: '调整报告目录宽度' });
      const list = handle.locator('xpath=preceding-sibling::div[1]'), reader = page.locator('iframe');
      const widths = async () => ({ list: (await list.boundingBox()).width, reader: (await reader.boundingBox()).width });
      const top = (await list.boundingBox()).y;
      const before = await widths(), box = await handle.boundingBox();
      await shot(page, `split-before-${theme}${scope ? '-project' : '-all'}`);
      assert(box.width >= 11, 'the whole gap between the panes is the drag target: ' + box.width);
      const y = box.y + box.height / 3, x = box.x + box.width / 2;
      await page.mouse.move(x, y); await page.mouse.down();
      // The pointer travels through the sandboxed report; the pane must keep following it.
      await page.mouse.move(x + 60, y, { steps: 4 }); await page.mouse.move(x + 200, y, { steps: 8 });
      const during = await widths();
      assert(Math.abs(during.list - before.list - 200) < 3, `pane follows the pointer over the iframe: ${JSON.stringify({ before, during })}`);
      assert(Math.abs(before.reader - during.reader - 200) < 3, 'reader gives up exactly that width');
      await shot(page, `split-dragging-${theme}${scope ? '-project' : '-all'}`);
      await page.mouse.up(); await page.mouse.move(x - 100, y);
      assert.deepEqual(await widths(), during, 'releasing ends the drag');
      await page.reload(); await reader.waitFor(); await settled(page);
      assert(Math.abs((await widths()).list - during.list) < 2, 'width survives a reload');
      const again = await handle.boundingBox();
      await page.mouse.move(again.x + 6, y); await page.mouse.down(); await page.mouse.move(10, y, { steps: 6 }); await page.mouse.up();
      const narrow = await widths(); assert(narrow.list > 200, 'directory keeps a usable minimum'); await shot(page, `split-narrow-${theme}${scope ? '-project' : '-all'}`);
      await handle.press('ArrowRight'); assert((await widths()).list > narrow.list, 'keyboard resizes too');
      await handle.press('End'); assert((await widths()).reader > 300, 'reader keeps a usable minimum');
      await handle.dblclick(); assert(Math.abs((await widths()).list - before.list) < 2, 'double click restores the default');
      await page.getByRole('textbox', { name: '搜索报告标题' }).fill('没有这个标题');
      await page.getByText('没有匹配的报告标题', { exact: true }).waitFor();
      await page.getByRole('button', { name: '清空搜索' }).click(); await list.getByText('阅读对象05', { exact: false }).waitFor();
      metrics.push({ case: 'report-split-drag', theme, before, during, narrow, listTop: top });
    } finally { await context.close(); }
  });
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    await check(`mobile-ledger-facts-${width}-${theme}`, async () => {
      const { page, context } = await fixture({ width, theme, decisionRows: true });
      try {
        await page.goto(server.url + '/reports?project=fixture-project'); await row(page).waitFor(); await settled(page);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme, 'actual theme initialized');
        const record = page.locator('[data-report-id="r0"]');
        const boxes = await Promise.all([
          record.getByText(makeDecisionReports()[0].title, { exact: true }),
          width === 390 ? record.getByText('未通过', { exact: true }) : record.locator('[title="未通过"]'), record.getByText('regression', { exact: true }),
          record.getByText('regression', { exact: true }), record.getByText('feat/sample-running', { exact: true }),
          record.getByRole('button', { name: '打开报告操作菜单' }),
        ].map(locator => locator.filter({ visible: true }).boundingBox()));
        const [title, verdict, tier, defects, target, more] = boxes;
        const archive = await record.getByText(/^\d{2}:\d{2}$/).filter({ visible: true }).boundingBox();
        const recordBox = await record.boundingBox();
        const decisionSpread = Math.max(verdict.y, tier.y, defects.y) - Math.min(verdict.y, tier.y, defects.y);
        const unknownRecord = page.locator('[data-report-id="r1"]');
        assert.equal(await (width === 390 ? unknownRecord.getByText('无结论', { exact: true }) : unknownRecord.locator('[title="无结论"]')).filter({ visible: true }).count(), 1);
        assert.equal(await unknownRecord.getByText(/^P[012] 0$|无缺陷/).count(), 0, 'unknown defects never become zero');
        metrics.push({ case: `mobile-ledger-facts-${width}-${theme}`, rowHeight: recordBox.height, decisionSpread, title, verdict, tier, defects, target, archive, more, actualScroll: await page.locator('[data-report-rows]').evaluate(el => el.scrollTop), paint: await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor) });
        await shot(page, `mobile-ledger-facts-${width}-${theme}`);
        if (width === 390) {
          assert(decisionSpread <= 36, `tier sits right above the verdict, not ${decisionSpread}px away`);
          assert(recordBox.height <= 130, `frozen ordinary row is ${recordBox.height}px; useful facts must group naturally`);
          assert(title.y < verdict.y && title.y < target.y, 'full title leads the report');
          assert(more.width >= 44 && more.height >= 44, 'More keeps mobile hit area');
          assert(archive.x + archive.width <= more.x, 'time never runs under the More button');
          assert(title.x >= 0 && title.x + title.width <= width && target.x + target.width <= width);
          assert.equal(await record.getByText('阅读样例', { exact: true }).filter({ visible: true }).count(), 0, 'project scope already identifies the project');
        } else {
          assert(recordBox.height <= 40, `one report is one line on desktop, not ${recordBox.height}px`);
        }
      } finally { await context.close(); }
    });
  }
  for (const width of [375, 390]) for (const theme of ['light', 'dark']) {
    await check(`mobile-ledger-long-${width}-${theme}`, async () => {
      const { page, context } = await fixture({ width, theme, decisionRows: 'long' });
      try {
        await page.goto(server.url + '/reports?project=fixture-project'); await row(page).waitFor(); await settled(page);
        const record = page.locator('[data-report-id="r0"]');
        const title = record.getByText(longReportTitle, { exact: true });
        const branch = record.getByText(longReportBranch, { exact: true }).filter({ visible: true });
        const titleBox = await title.boundingBox(), branchBox = await branch.boundingBox();
        assert(titleBox.x >= 0 && titleBox.x + titleBox.width <= width && branchBox.x + branchBox.width <= width, 'long title and branch remain inside viewport');
        assert(await title.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).textOverflow !== 'ellipsis'), 'title remains complete, with natural height');
        assert.equal(await title.innerText(), longReportTitle);
        const hit = await title.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + 8)); });
        assert(hit, 'full title is genuinely hit-testable from the viewport');
        const before = await page.locator('[data-report-rows]').evaluate(el => el.scrollTop);
        await shot(page, `mobile-ledger-long-${width}-${theme}`);
        await title.click({ position: { x: 12, y: 8 } });
        await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
        await page.getByRole('button', { name: '返回报告首页' }).click(); await record.waitFor(); await settled(page);
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-report-id')), 'r0');
        const after = await page.locator('[data-report-rows]').evaluate(el => el.scrollTop);
        assert(Math.abs(before - after) < 2, 'return keeps actual list scroll');
        for (const key of ['Enter', 'Space']) {
          await record.focus(); await page.keyboard.press(key);
          await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
          await page.getByRole('button', { name: '返回报告首页' }).click(); await record.waitFor();
        }
        await record.getByRole('button', { name: '打开报告操作菜单' }).click();
        await page.getByRole('menu').waitFor();
        assert.equal(await page.locator('iframe:visible').count(), 0, 'More does not accidentally open the report');
        await dismissReportMenu(page);
        metrics.push({ case: `mobile-ledger-long-${width}-${theme}`, titleBox, branchBox, pointerClicksToRead: 1, wheelGestures: 0, actualScrollBefore: before, actualScrollAfter: after, keyboardOpen: ['Enter', 'Space'], moreDoesNotOpenReader: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      } finally { await context.close(); }
    });
  }
  for (const width of [1440, 390]) for (const theme of ['light', 'dark']) await check(`ledger-sections-${width}-${theme}`, async () => {
    const { page, context, state } = await fixture({ width, theme, count: 12 });
    try {
      state.events = [['open', '正式 CDS 监控读取失败'], ['recovered', '正式 CDS 手机通知连接检查异常']].map(([eventState, title], i) => ({ id: `e${i}`, title, format: 'md', sizeBytes: 300, createdAt: now.toISOString(), projectId: null, folderId: null,
        classification: { categories: ['monitoring'], primarySystem: 'cds', relatedSystems: [], environments: ['production'] }, monitorEvent: { eventId: `ev${i}`, targetId: 'target-1', state: eventState, snapshots: [{ detectedAt: now.toISOString() }, { detectedAt: now.toISOString() }] } }));
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      const ids = () => page.locator('#reports-ledger [data-report-id]').evaluateAll(rows => rows.map(el => el.dataset.reportId));
      assert(!(await ids()).some(id => id.startsWith('e')), 'automatic alerts do not crowd out acceptance reports');
      const outcome = page.getByRole('group', { name: '验收结论' });
      await outcome.getByRole('button', { name: /^未通过\s*4$/ }).click(); assert.deepEqual(await ids(), ['r0', 'r3', 'r6', 'r9']);
      await outcome.getByRole('button', { name: /^全部/ }).click();
      assert((await page.locator('#reports-ledger').boundingBox()).y - (await page.locator('.cds-main').boundingBox()).y < 40, 'nothing takes a row above the list');
      const clipped = await page.locator('#reports-ledger').evaluate(el => { const edge = el.getBoundingClientRect(); return [...el.querySelector(':scope > div').querySelectorAll('button,input')].filter(node => node.getBoundingClientRect().right > edge.right + 1).map(node => node.getAttribute('aria-label') || node.textContent); });
      assert.deepEqual(clipped, [], 'no ledger control is cut off at the right edge');
      await shot(page, `ledger-reports-${width}-${theme}`);
      await page.getByRole('button', { name: '打开报告库筛选' }).click(); await page.getByRole('dialog', { name: '筛选报告' }).waitFor(); await shot(page, `ledger-filter-${width}-${theme}`);
      await page.getByRole('dialog', { name: '筛选报告' }).getByRole('button', { name: /^回归证据/ }).click(); await page.keyboard.press('Escape');
      assert.deepEqual(await ids(), ['r0']); await page.getByRole('button', { name: '去掉筛选 范围：回归证据' }).click(); assert.equal((await ids()).length, 12);
      await page.getByRole('button', { name: /^监控告警\s*2$/ }).click(); await page.locator('[data-report-id="e0"]').waitFor(); assert.deepEqual((await ids()).sort(), ['e0', 'e1']);
      await page.getByText('共 2 条', { exact: true }).waitFor(); assert.equal(await page.getByText(/^\d+ 份$/).count(), 0, 'alerts are not counted as reports');
      await page.getByRole('group', { name: '告警状态' }).getByRole('button', { name: /^未恢复\s*1$/ }).click(); assert.deepEqual(await ids(), ['e0']);
      await page.getByRole('button', { name: '通知模板', exact: true }).waitFor(); await shot(page, `ledger-events-${width}-${theme}`);
      await page.locator('[data-report-id="e0"]').click(); await page.locator('iframe').waitFor(); await page.getByRole('navigation', { name: '面包屑' }).getByRole('button', { name: /监控告警|CDS 自身/ }).first().click();
      await page.locator('[data-report-id="e0"]').waitFor(); assert.equal(new URL(page.url()).searchParams.get('view'), 'events');
      await page.goto(server.url + '/reports?target=target-1'); await page.locator('[data-report-id="e1"]').waitFor();
      await page.getByRole('button', { name: '验收报告', exact: true }).click(); await page.locator('[data-report-id="r0"]').waitFor(); assert.equal(new URL(page.url()).searchParams.has('target'), false);
      assert(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth));
    } finally { await context.close(); }
  });
  await check('mobile-ledger-global-project-identity', async () => {
    const { page, context } = await fixture({ width: 390, decisionRows: 'mixed' });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor(); await settled(page);
      for (const [id, name] of [['r0', '阅读样例'], ['r1', '另一个项目']]) {
        const record = page.locator(`[data-report-id="${id}"]`);
        assert.equal(await record.getByText(name, { exact: true }).filter({ visible: true }).count(), 1, 'global list identifies every project');
      }
      await shot(page, 'mobile-ledger-global-project-identity');
    } finally { await context.close(); }
  });
  for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
    await check(`report-list-${width}-${theme}`, async () => {
      const { page, context } = await fixture({ width, theme });
      try {
        await page.goto(server.url + '/reports'); await row(page).waitFor(); await settled(page);
        const box = await row(page).boundingBox();
        if (!box) { await shot(page, `missing-row-${width}-${theme}`); await fs.writeFile(path.join(out, `missing-row-${width}-${theme}.json`), JSON.stringify({text: await page.locator('body').innerText(), pageErrors, unknown: [...unknown]}, null, 2)); throw new Error('Report row disappeared after data load'); }
        const layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, scroll: document.querySelector('.cds-main')?.scrollTop || 0, mainScrollHeight: document.querySelector('.cds-main')?.scrollHeight }));
        const preceding = await page.evaluate(() => ['.pp-root', '[aria-label="交叉分类筛选"]'].map(selector => { const el = document.querySelector(selector); const visible = Boolean(el && !el.closest('details:not([open])') && el.checkVisibility()); return { selector, visible, height: visible ? el.getBoundingClientRect().height : 0 }; }));
        metrics.push({ case: `report-list-${width}-${theme}`, firstDataY: box.y, rowHeight: box.height, precedingReadingRegions: preceding, ...layout });
        await shot(page, `reports-${width}-${theme}`);
        assert(box.y < (width === 390 ? 450 : 350), `first report y=${box.y}`);
        assert(!layout.overflow, 'page overflows horizontally');
        if (width === 390) {
          const title = await row(page).getByText('功能验收 · 阅读对象00 · 2026-11-15', { exact: true }).boundingBox();
          assert(title.x >= 0 && title.x + title.width <= width, 'report title needs horizontal scrolling');
          const trigger = row(page).getByRole('button', { name: '打开报告操作菜单' });
          const action = await trigger.boundingBox();
          assert(action.x >= 0 && action.x + action.width <= width && action.width >= 44 && action.height >= 44, 'record action target visible and usable: ' + JSON.stringify(action));
          // Click outside the small glyph, close the menu, and stay on this list.
          await trigger.click({ position: { x: 3, y: action.height / 2 } });
          await page.getByRole('menuitem', { name: '打开报告', exact: true }).waitFor();
          await dismissReportMenu(page);
          assert(await row(page).isVisible(), 'edge click must not open the report');
          // Standard (85%) was measured above with no scale attribute.
          for (const scale of ['80', '100']) {
            await page.evaluate(value => { document.documentElement.dataset.uiScale = value; }, scale);
            const target = await trigger.boundingBox();
            assert(target.width >= 44 && target.height >= 44 && target.x >= 0 && target.x + target.width <= width,
              `menu target at ${scale}%: ${JSON.stringify(target)}`);
          }
        }
        assert.equal(await page.getByRole('button', { name: '上一页', exact: true }).count(), 0, 'two records do not need pagination');
      } finally { await context.close(); }
    });
  }

  for (const width of [1440, 390]) await check(`reading-task-scroll-${width}`, async () => {
    const { page, context } = await fixture({ width });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor(); await settled(page);
      const title = row(page).getByText(makeReports(2)[0].title, { exact: true });
      let gestures = 0;
      await page.mouse.move(width / 2, 600);
      while ((await title.boundingBox()).y > (width === 390 ? 764 : 820) && gestures < 10) {
        await page.mouse.wheel(0, 400); await settled(page); gestures++;
      }
      const scroll = await page.locator('[data-report-rows]').evaluate(el => el.scrollTop);
      await title.click(); await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
      metrics.push({ case: `reading-task-scroll-${width}`, scrollPx: scroll, wheelGestures: gestures, clicksToRead: 1, result: 'report-body-visible' });
      await shot(page, `reading-task-${width}`);
      assert.equal(gestures, 0, 'first report can be read from the initial viewport');
    } finally { await context.close(); }
  });

  await check('overview-mobile-small-and-large-expanded', async () => {
    const { page, context, state } = await fixture({ width: 390 });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      await topAction(page, '验收概况');
      await page.locator('.z-stages').waitFor(); await settled(page);
      const stage = await page.locator('.z-stages').boundingBox();
      metrics.push({ case: 'overview-mobile-2', stagesHeight: stage.height });
      await shot(page, 'overview-390-small'); assert(stage.height < 250, `two-report stage is ${stage.height}px`);
      assert(await page.getByText('近 90 天', { exact: false }).count(), 'independent trend window is explicit');
      await page.getByRole('button', { name: '放大', exact: true }).click();
      await page.locator('.ex').waitFor(); await shot(page, 'overview-390-expanded');
      assert.equal(await page.locator('#reports-ledger').count(), 0, 'overview does not repeat the report list');
      state.count = 1200; await page.getByRole('button', { name: '更多操作', exact: true }).click(); await page.getByRole('button', { name: '刷新', exact: true }).click(); await page.keyboard.press('Escape');
      await shot(page, 'overview-390-large'); await page.getByRole('navigation', { name: '面包屑' }).getByRole('button', { name: '验收中心', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('#reports-ledger [data-report-id]').length > 100);
      await page.locator('[data-report-rows]').evaluate(el => { el.scrollTop = el.scrollHeight; }); await page.waitForFunction(() => document.querySelectorAll('#reports-ledger [data-report-id]').length > 200);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    } finally { await context.close(); }
  });
  await check('folder-failure-retains-readable-reports-and-retries', async () => {
    const { page, context, state } = await fixture({ failFolders: true });
    try {
      await page.goto(server.url + '/reports'); await page.getByText('目录信息未确认', { exact: false }).waitFor();
      await row(page).waitFor(); await row(page).getByRole('button', { name: '打开报告操作菜单' }).click();
      const menu = page.getByRole('menu');
      assert.equal(await menu.getByRole('menuitem', { name: '未归类', exact: true }).isEnabled(), false, 'unconfirmed directory cannot mutate');
      await dismissReportMenu(page); await shot(page, 'reports-folder-error');
      state.failFolders = false; await page.getByRole('button', { name: '重试读取目录' }).click();
      await page.getByText('目录信息未确认', { exact: false }).waitFor({ state: 'hidden' });
      await row(page).waitFor();
    } finally { await context.close(); }
  });
  await check('reader-return-keeps-list-and-keyboard-directory', async () => {
    const { page, context } = await fixture({ width: 390, count: 35 });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      assert.equal(await page.locator('#reports-ledger [data-report-id]').count(), 35, 'every report is in one continuous list');
      const lastReport = page.locator('#reports-ledger [data-report-id]').last();
      await lastReport.getByText(makeReports(35)[34].title, { exact: true }).waitFor();
      await lastReport.scrollIntoViewIfNeeded();
      const lastBox = await lastReport.boundingBox();
      assert(lastBox.y < 844 && lastBox.y + lastBox.height > 0, 'last report is reachable');
      const record = page.locator('#reports-ledger [data-report-id]').first();
      const title = await record.getByText(/^功能验收 · 阅读对象/).innerText(); await record.scrollIntoViewIfNeeded();
      const scroll = await page.locator('[data-report-rows]').evaluate(el => el.scrollTop);
      await record.click(); await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
      await page.getByRole('button', { name: '打开报告目录' }).click();
      const dialog = page.getByRole('dialog', { name: '报告目录' }); await dialog.waitFor();
      await page.keyboard.press('Shift+Tab');
      assert(await dialog.evaluate(el => el.contains(document.activeElement)), 'reverse Tab remains in directory');
      await page.keyboard.press('Tab'); assert(await dialog.evaluate(el => el.contains(document.activeElement)), 'forward Tab remains in directory');
      await shot(page, 'reports-directory-mobile'); await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '打开报告目录');
      await page.getByRole('button', { name: '返回报告首页' }).click();
      await page.locator('#reports-ledger [data-report-id]').filter({ hasText: title }).waitFor(); await settled(page);
      assert((await page.evaluate(() => document.activeElement?.textContent || '')).includes(title), 'return focuses original report');
      assert(Math.abs((await page.locator('[data-report-rows]').evaluate(el => el.scrollTop)) - scroll) < 2, 'return preserves list scroll');
    } finally { await context.close(); }
  });


  await check('directory-nested-menu-keyboard-and-hit-targets', async () => {
    const { page, context } = await fixture({ width: 390, count: 4 });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      await page.locator('#reports-ledger [data-report-id]').nth(1).click();
      await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
      await page.getByRole('button', { name: '打开报告目录', exact: true }).click();
      const directory = page.locator('[role="dialog"][aria-label="报告目录"]');
      await directory.waitFor();
      const records = directory.locator('[aria-label^="打开报告："]');
      const boxes = await records.evaluateAll(rows => rows.map(row => {
        const r = row.getBoundingClientRect(), menu = row.querySelector('button[aria-label="打开报告操作菜单"]')?.getBoundingClientRect();
        return { y: r.y, bottom: r.bottom, height: r.height, menu: menu ? { y: menu.y, bottom: menu.bottom, width: menu.width, height: menu.height } : null };
      }));
      for (let i = 0; i < boxes.length; i++) {
        const item = boxes[i]; assert(item.menu && item.menu.height >= 44 && item.menu.y >= item.y - 1 && item.menu.bottom <= item.bottom + 1, 'menu target fits its own report row');
        assert(item.menu.width >= 44, 'directory menu keeps mobile target width');
        if (i + 1 < boxes.length) assert(item.menu.bottom <= boxes[i + 1].y + 1, 'neighboring report targets do not overlap');
      }
      const otherReport = directory.locator('[aria-label^="打开报告：功能验收 · 阅读对象00 · 2026-11-15"]');
      const trigger = otherReport.getByRole('button', { name: '打开报告操作菜单', exact: true });
      await trigger.focus(); await page.keyboard.press('Enter');
      const menu = page.getByRole('menu'); await menu.waitFor();
      assert(await directory.isVisible(), 'Enter opens the menu without opening a report');
      assert(await page.locator('h2[title="功能验收 · 阅读对象01 · 2026-11-15"]').isVisible(), 'selected report remains unchanged');
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('Tab');
      assert(await menu.evaluate(el => el.contains(document.activeElement)), 'menu owns its keyboard focus');
      await shot(page, 'directory-menu-keyboard');
      await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
      assert(await directory.isVisible(), 'first Escape only closes the menu');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开报告操作菜单');
      await page.keyboard.press('Escape'); await directory.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开报告目录');
      assert.notEqual(await page.locator('body').evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    } finally { await context.close(); }
  });
  await check('directory-folder-menu-dialog-cancel', async () => {
    const { page, context } = await fixture({ width: 390, count: 4 });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      await page.getByRole('button', { name: '排序和分组' }).click(); await page.getByRole('menuitem', { name: '按项目和文件夹' }).click(); await row(page).click();
      await page.frameLocator('iframe').getByRole('heading', { name: '阅读正文已到达' }).waitFor();
      await page.getByRole('button', { name: '打开报告目录', exact: true }).click();
      const directory = page.locator('[role="dialog"][aria-label="报告目录"]');
      const folder = directory.locator('[role="button"]').filter({ has: page.locator('span', { hasText: /^回归证据$/ }) });
      const trigger = folder.getByRole('button', { name: '打开文件夹操作菜单', exact: true });
      await trigger.focus(); await page.keyboard.press('Enter'); await page.getByRole('menu').waitFor();
      await page.getByRole('menuitem', { name: '重命名文件夹', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '重命名文件夹', exact: true }); await dialog.waitFor();
      await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
      await shot(page, 'directory-rename-dialog');
      await dialog.getByRole('button', { name: '取消', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => getComputedStyle(document.body).pointerEvents !== 'none');
      assert(await page.evaluate(() => document.activeElement !== document.body && document.activeElement?.isConnected), 'cancel returns focus to a connected control');
      assert.notEqual(await page.locator('.cds-main').evaluate(el => el.style.overflow), 'hidden');
      await page.getByRole('button', { name: '打开报告目录', exact: true }).click(); await directory.waitFor();
      await directory.locator('[aria-label^="打开报告：功能验收 · 阅读对象00 · 2026-11-15"]').waitFor();
    } finally { await context.close(); }
  });


  await check('report-create-folder-cancel-returns-to-filter', async () => {
    const { page, context } = await fixture({ width: 390 });
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      const trigger = page.getByRole('button', { name: '打开报告库筛选', exact: true });
      await trigger.focus(); await page.keyboard.press('Enter');
      await page.getByRole('dialog', { name: '筛选报告' }).getByRole('button', { name: '新建文件夹', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '新建文件夹', exact: true }); await dialog.waitFor();
      await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
      await dialog.getByRole('button', { name: '取消', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开报告库筛选');
      assert.notEqual(await page.locator('body').evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    } finally { await context.close(); }
  });

  await check('shared-dropdown-link-origin-disabled-and-native-contracts', async () => {
    const { page, context } = await fixture();
    try {
      await page.goto(server.url + '/reports'); await row(page).waitFor();
      // Test-only consumer of the actual loaded components; no product route or substitute menu.
      await page.evaluate(async () => {
        const urls = performance.getEntriesByType('resource').map(entry => entry.name);
        const find = pattern => { const url = urls.find(value => pattern.test(value)); if (!url) throw Error('Actual component module not loaded: ' + pattern); return url; };
        const RM = await import(find(/\/react\.js\?/)), DM = await import(find(/\/react-dom_client\.js\?/));
        const Router = await import(find(/\/react-router-dom\.js\?/));
        const Menu = await import(find(/\/src\/components\/ui\/dropdown-menu\.tsx/));
        const Motion = await import(find(/\/src\/components\/layout\/RouteMotion\.tsx/));
        const R = RM.default ?? RM, RD = DM.default ?? DM, h = R.createElement;
        window.__dropdownContract = { routes: [], origin: '', actions: 0 };
        function RouteProbe() { const location = Router.useLocation(); R.useEffect(() => { window.__dropdownContract.routes.push(location.pathname + location.search); }, [location.key]); return h('p', { id: 'dropdown-contract-route' }, location.pathname + location.search); }
        function OriginProbe() { const origin = R.useContext(Motion.SurfaceOriginContext); R.useEffect(() => { window.__dropdownContract.origin = origin?.id || ''; }, [origin]); return h('span', null, '共享来源'); }
        function Harness() {
          const [busy, setBusy] = R.useState(false); window.__setDropdownBusy = setBusy;
          return h(Router.MemoryRouter, { initialEntries: ['/reports?fixture=one'] },
            h(RouteProbe), h(Menu.DropdownMenu, { trigger: h('button', { id: 'dropdown-contract-trigger', disabled: busy, style: { minHeight: '3.25rem', padding: '0.5rem' } }, '共享契约菜单') },
              h(Menu.DropdownLabel, null, h(OriginProbe)),
              h(Menu.DropdownItem, { asChild: true, href: '/reports?fixture=one&folder=f1' }, '同页目标'),
              h(Menu.DropdownItem, { asChild: true, href: '/reports?fixture=forbidden', disabled: true }, '不可用链接'),
              h(Menu.DropdownItem, { asChild: true, href: '/fixture-download', download: 'fixture.txt' }, '下载样本'),
              h(Menu.DropdownItem, { asChild: true, href: 'https://example.invalid/help', target: '_blank', rel: 'noopener noreferrer' }, '外链属性'),
              h(Menu.DropdownItem, { onSelect: () => { window.__dropdownContract.actions++; } }, '普通命令')));
        }
        const mount = document.createElement('div'); mount.id = 'dropdown-contract-consumer';
        Object.assign(mount.style, { position: 'fixed', inset: '0', zIndex: '40', background: 'hsl(var(--background))', padding: '1rem' });
        document.body.append(mount); RD.createRoot(mount).render(h(Harness));
      });
      const trigger = page.locator('#dropdown-contract-trigger'); await trigger.waitFor();
      const open = async () => { await trigger.focus(); await page.keyboard.press('Enter'); await page.getByRole('menu').waitFor(); };
      const unlocked = () => page.waitForFunction(() => getComputedStyle(document.body).pointerEvents !== 'none');
      await page.setViewportSize({ width: 1440, height: 180 });
      await open(); await settled(page);
      const constrained = await page.getByRole('menu').evaluate(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }; });
      assert(constrained.top >= 0 && constrained.bottom <= 180 && constrained.scrollHeight > constrained.clientHeight, 'a short viewport bounds the menu while retaining scrollable items: ' + JSON.stringify(constrained));
      await page.setViewportSize({ width: 1440, height: 900 });
      const disabled = page.getByRole('menuitem', { name: '不可用链接', exact: true });
      assert.equal(await disabled.getAttribute('aria-disabled'), 'true'); assert.equal(await disabled.getAttribute('href'), null);
      await disabled.dispatchEvent('click'); assert.equal(await page.locator('#dropdown-contract-route').innerText(), '/reports?fixture=one');
      await page.keyboard.press('Home');
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '同页目标');
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '下载样本');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), '下载样本', 'keyboard skips disabled links');
      const external = page.getByRole('menuitem', { name: '外链属性', exact: true });
      assert.equal(await external.getAttribute('target'), '_blank'); assert.equal(await external.getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await page.evaluate(() => window.__dropdownContract.origin), 'dropdown-contract-trigger', 'SurfaceOrigin is the persistent trigger');
      await page.getByRole('menuitem', { name: '同页目标', exact: true }).click();
      await page.waitForFunction(() => window.__dropdownContract.routes.at(-1) === '/reports?fixture=one&folder=f1');
      await page.getByRole('menu').waitFor({ state: 'hidden' }); await unlocked();
      assert.equal(await page.evaluate(() => window.__dropdownContract.routes.length), 2, 'same-path navigation occurs once and retains its query');
      await open();
      const downloadEvent = page.waitForEvent('download'); await page.getByRole('menuitem', { name: '下载样本', exact: true }).click();
      const download = await downloadEvent; assert.equal(download.suggestedFilename(), 'fixture.txt'); assert.equal(await download.failure(), null);
      await page.getByRole('menu').waitFor({ state: 'hidden' }); await unlocked();
      await open();
      const popupEvent = context.waitForEvent('page'); await page.getByRole('menuitem', { name: '同页目标', exact: true }).click({ modifiers: ['ControlOrMeta'] });
      const popup = await popupEvent; await popup.waitForURL('**/reports?fixture=one&folder=f1'); await popup.close();
      await page.getByRole('menu').waitFor({ state: 'hidden' }); await unlocked();
      assert.equal(await page.evaluate(() => window.__dropdownContract.routes.length), 2, 'opening a new tab keeps the current route unchanged');
      await open(); await page.evaluate(() => window.__setDropdownBusy(true));
      await page.getByRole('menu').waitFor({ state: 'hidden' }); assert(await trigger.isDisabled()); await unlocked();
      await page.evaluate(() => window.__setDropdownBusy(false)); assert.equal(await page.getByRole('menu').count(), 0, 're-enabling never reopens a stale menu');
      await open(); await page.getByRole('menuitem', { name: '普通命令', exact: true }).click();
      await page.getByRole('menu').waitFor({ state: 'hidden' }); await unlocked();
      assert.equal(await page.evaluate(() => window.__dropdownContract.actions), 1);
      await shot(page, 'shared-dropdown-contract');
    } finally { await context.close(); }
  });


  await check('shared-dropdown-project-page-navigation', async () => {
    const { page, context } = await fixture();
    try {
      await page.goto(server.url + '/project-list');
      const trigger = page.getByRole('button', { name: '阅读样例 项目操作', exact: true }); await trigger.waitFor();
      await trigger.focus(); await page.keyboard.press('Enter');
      const link = page.getByRole('menuitem', { name: '查看分支', exact: true }); await link.waitFor();
      assert.equal(await link.getAttribute('href'), '/branches/fixture-project'); await link.click();
      await page.waitForURL('**/branches/fixture-project'); await page.getByText('feature/alpha', { exact: true }).first().waitFor({ timeout: 30000 }); // Lazy Vite module startup is not a measured task latency.
      assert.equal(await page.getByRole('menu').count(), 0);
      await page.waitForFunction(() => getComputedStyle(document.body).pointerEvents !== 'none');
      await page.goBack(); await trigger.waitFor(); await shot(page, 'shared-dropdown-project-return');
    } catch (error) {
      await shot(page, 'shared-dropdown-project-blocked');
      await fs.writeFile(path.join(out, 'shared-dropdown-project-blocked.json'), JSON.stringify({ url: page.url(), text: await page.locator('body').innerText(), unknown: [...unknown], pageErrors }, null, 2));
      throw error;
    } finally { await context.close(); }
  });

  await check('report-read-failure-retains-list-and-retries', async () => {
    const { page, context, state } = await fixture({ failReports: true });
    try {
      await page.goto(server.url + '/reports');
      await page.getByRole('button', { name: '重试读取报告', exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { name: '还没有报告' }).count(), 0);
      state.failReports = false; await page.getByRole('button', { name: '重试读取报告', exact: true }).click(); await row(page).waitFor();
      state.failReports = true; await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByText('报告刷新失败', { exact: false }).waitFor(); await row(page).waitFor();
      await shot(page, 'reports-last-known-list');
    } finally { await context.close(); }
  });
  await check('classification-deeplink-and-overview-failure', async () => {
    const { page, context, state } = await fixture();
    try {
      await page.goto(server.url + '/reports?project=fixture-project&systems=unknown'); await row(page).waitFor();
      await page.getByRole('button', { name: '去掉筛选 系统：系统待确认', exact: true }).waitFor();
      await page.getByRole('button', { name: '清空筛选', exact: true }).click(); await page.waitForURL(url => !url.searchParams.has('systems'));
      assert.equal(new URL(page.url()).searchParams.has('systems'), false); assert.equal(new URL(page.url()).searchParams.get('project'), 'fixture-project');
      state.failOverview = true; await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByText('版本关系汇总未读取成功', { exact: false }).waitFor(); await row(page).waitFor();
      await page.getByRole('button', { name: '打开报告库筛选', exact: true }).click();
      await page.getByRole('group', { name: '报告类型', exact: true }).getByRole('button', { name: /^功能验收\s*2$/ }).click(); await row(page).waitFor();
      await page.keyboard.press('Escape'); await page.getByRole('button', { name: '去掉筛选 类型：功能验收', exact: true }).waitFor();
      await shot(page, 'reports-classification-fallback');
    } finally { await context.close(); }
  });

  await check('project-evidence-keeps-project-and-clears-other-filters', async () => {
    const { page, context } = await fixture();
    try {
      await page.goto(server.url + '/reports?project=fixture-project&systems=unknown&target=fixture-monitor&view=overview');
      await page.getByRole('navigation', { name: '面包屑' }).getByText('验收概况', { exact: true }).waitFor();
      await page.getByRole('button', { name: '1 份', exact: true }).first().click();
      await row(page).waitFor(); await row(page).getByText('功能验收 · 阅读对象00 · 2026-11-15', { exact: true }).waitFor();
      const query = new URL(page.url()).searchParams;
      assert.equal(query.get('project'), 'fixture-project');
      for (const key of ['view', 'systems', 'target']) assert.equal(query.has(key), false, key + ' cannot hide selected evidence');
      await shot(page, 'reports-project-evidence');
      await page.getByRole('button', { name: '返回原验收概况', exact: true }).click();
      const restored = new URL(page.url()).searchParams;
      assert.equal(restored.get('view'), 'overview'); assert.equal(restored.get('project'), 'fixture-project');
      assert.equal(restored.get('systems'), 'unknown'); assert.equal(restored.get('target'), 'fixture-monitor');
      await page.getByRole('button', { name: '1 份', exact: true }).first().waitFor(); await settled(page);
      await page.waitForFunction(() => document.activeElement?.getAttribute('data-report-cluster-target') === '阅读对象00');
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-report-cluster-target')), '阅读对象00', 'return focuses originating evidence');
    } finally { await context.close(); }
  });

  await check('empty-reports-remains-confirmed-empty', async () => {
    const { page, context } = await fixture({ count: 0 });
    try {
      await page.goto(server.url + '/reports'); await page.getByText('还没有验收报告', { exact: true }).waitFor();
      await shot(page, 'reports-empty'); assert.equal(await page.getByRole('alert').count(), 0);
    } finally { await context.close(); }
  });

  for (const total of [0, 2, 25]) await check(`review-pagination-${total}`, async () => {
    const { page, context } = await fixture({ reviews: total });
    try {
      await page.goto(server.url + '/code-reviews');
      const count = page.getByRole('group', { name: '记录来源' }).locator('[aria-pressed="true"] .cr-num');
      await count.waitFor();
      assert.equal(await count.textContent(), String(total));
      const list = page.locator('.cr-list-surface[aria-busy="false"]');
      await list.waitFor();
      const records = list.locator('a[id^="review-record-"]');
      const expected = Math.min(total, 10);
      assert.deepEqual(await records.evaluateAll(rows => rows.map(row => row.id)),
        Array.from({ length: expected }, (_, i) => `review-record-t${i}`));
      const empty = list.getByRole('heading', { name: '还没有代码审查记录', exact: true });
      assert.equal(await empty.isVisible(), total === 0);
      if (total > 0) await records.last().waitFor();
      if (total > 10) await list.getByText(`共 ${total} 条`, { exact: false }).waitFor();
      else assert.equal(await list.locator('.cr-pagination').count(), 0);
      await shot(page, `code-reviews-${total}`);
      assert.equal(await page.getByRole('navigation', { name: '任务分页' }).count(), total > 10 ? 1 : 0);
      if (total > 10) { await page.getByRole('button', { name: '下一页任务' }).click(); await page.locator('#review-record-t10').waitFor(); await page.getByRole('button', { name: '第 3 页', exact: true }).click(); await page.locator('#review-record-t24').waitFor(); await page.locator('#review-record-t24').scrollIntoViewIfNeeded(); }
    } finally { await context.close(); }
  });
  await check('review-first-read-error-is-not-empty-and-retry', async () => {
    const { page, context, state } = await fixture({ failReview: true });
    try {
      await page.goto(server.url + '/code-reviews'); await page.getByRole('button', { name: '重试读取', exact: true }).waitFor();
      assert(await page.getByRole('alert').getByText('审查记录暂时无法读取', { exact: true }).isVisible(), 'the primary message identifies the failed reading task');
      assert(await page.getByRole('alert').locator('p').isVisible(), 'the recovery instruction is visible without opening technical details');
      await shot(page, 'code-reviews-read-error');
      assert.equal(await page.getByRole('heading', { name: '还没有代码审查记录' }).count(), 0);
      state.failReview = false; await page.getByRole('button', { name: '重试读取', exact: true }).click();
      await page.locator('#review-record-t0').waitFor();
    } finally { await context.close(); }
  });
  await check('review-out-of-range-has-return', async () => {
    const { page, context } = await fixture({ reviews: 2 });
    try {
      await page.goto(server.url + '/code-reviews?page=5'); await page.getByText('当前页无记录，共 2 条', { exact: true }).waitFor();
      await page.getByRole('button', { name: '第 1 页', exact: true }).click(); await page.locator('#review-record-t0').waitFor();
    } finally { await context.close(); }
  });
  assert.deepEqual([...unknown], [], 'every requested API path registered');
  assert.deepEqual(writes, [], 'reading paths never write');
  assert.deepEqual(pageErrors, [], 'no page runtime errors');
} finally {
  await browser.close(); server.stop();
  const files = ['web/src/pages/ReportsPage.tsx', 'web/src/pages/CodeReviewsPage.tsx', 'web/src/pages/reports/CompactStrip.tsx', 'web/src/pages/code-reviews/ReviewUi.tsx', 'web/src/components/ui/dropdown-menu.tsx', 'web/src/components/layout/AppShell.tsx', 'web/src/pages/code-reviews/ReviewTaskDetails.tsx', 'web/src/pages/reports/ReportsOverview.tsx', 'web/src/pages/reports/TrendCharts.tsx'];
  const hashes = Object.fromEntries(await Promise.all(files.map(async file => [file, createHash('sha256').update(await fs.readFile(path.join(source, file))).digest('hex')])));
  await fs.writeFile(path.join(out, 'result.json'), JSON.stringify({ provenance: 'deterministic-fixture', commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(), source, hashes, scriptSha256: createHash('sha256').update(await fs.readFile(fileURLToPath(import.meta.url))).digest('hex'), results, metrics, unknown: [...unknown], writes, pageErrors }, null, 2));
}
if (results.some(result => !result.pass)) process.exitCode = 1;
