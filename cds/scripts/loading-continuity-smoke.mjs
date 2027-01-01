/** 本机验收：分别拦住 lazy chunk 与 API。所有响应合成，不调用真实模型/部署。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { verifyPublicLoading } from './loading-public-smoke.mjs';
import { verifyProjectListAuthPending } from './loading-auth-pending-smoke.mjs';
import { verifySettingsRefresh } from './project-settings-refresh-smoke.mjs';
import { verifyLoadingRefresh } from './loading-refresh-smoke.mjs';
import { verifyCodeReviewDocument } from './code-review-document-smoke.mjs';
import { verifyMonitorWorkspaceNavigation, verifyMonitorOnboardingSessionCleanup } from './monitor-workspace-navigation-smoke.mjs';
import { verifyEngineeringPlanningRefresh } from './engineering-planning-refresh-smoke.mjs';
import { verifyEngineeringPlanningDetail } from './engineering-planning-detail-smoke.mjs';
import { verifyEngineeringPlanningApproval } from './engineering-planning-approval-smoke.mjs';
import { FIXTURE_PROJECT_ID, resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.argv.find(a => /^http/.test(a)) ?? 'http://127.0.0.1:8870';
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), '合成验收仅允许本机，不拦截真实公网请求');
const flag = process.argv.indexOf('--out');
const out = path.resolve(flag >= 0 ? process.argv[flag + 1] : '/tmp/cds-loading-smoke');
await fs.mkdir(out, { recursive: true });
const onlyFlag = process.argv.indexOf('--only');
const only = onlyFlag >= 0 ? process.argv[onlyFlag + 1].split(',') : null;
const before = process.argv.includes('--before');
const scenes = JSON.parse(await fs.readFile(path.join(here, '../web/src/components/skeletons/loading-scenes.json'), 'utf8'));
const selectors = {
  projects: '[aria-label="加载项目列表"]', branches: '[aria-label="加载项目与本地分支列表"]',
  'branch-detail': '[aria-label^="加载分支详情"]', relations: '[data-branch-relations-skeleton]',
  'agent-table': '[data-agent-requests-skeleton]', 'topology': '[data-topology-page-skeleton]', 'release-center': '[data-release-center-skeleton]', 'release-hub': '[data-release-hub-skeleton]', monitor: '[aria-label="正在读取监控数据"]',
  settings: '[data-settings-content-skeleton]', 'project-settings': '[data-settings-page-skeleton]',
  'personal-settings': '[data-personal-settings-skeleton]',
  'release-console': '[data-release-console-skeleton]', rows: '[role="status"][aria-busy="true"]',
  'release-approval': '[data-release-approval-skeleton]', 'project-monitor': '[data-project-status-skeleton]',
  'code-reviews': '[data-code-reviews-skeleton]',
  'engineering-planning': '[aria-label="加载工程规划"]',
  perception: '[aria-label="正在载入感知网络"]',
  design: '[aria-label="正在读取设计工作区"]',
  dts: '[aria-label="正在加载数据同步"]',
};
const gate = () => { let release; const promise = new Promise(r => release = r); return { promise, release }; };
const browser = await chromium.launch({ headless: true, executablePath: process.env.CDS_CHROMIUM_PATH || undefined });
const results = [];
try {
  // 实时视图必须等摘要，历史视图在接口被阻塞时仍可操作。
  const routes = scenes.flatMap(s => s.kind === 'perception' ? [s, { ...s, history: true }] : [s]);
  for (const scene of routes.filter(s => s.scope !== 'standalone' && s.route !== '/branch-panel' && (!only || only.includes(s.route)))) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
    const code = gate(), data = gate(), historyChunk = gate();
    const localReplay = scene.history === true;
    const asset = '**/assets/PerceptionHistory-*.js';
    if (localReplay) {
      await context.route(asset, async route => { await historyChunk.promise; await route.continue(); });
    }
    const errors = [], requests = [];
    let authRequests = 0;
    const chunk = path.basename(scene.page, '.tsx');
    await context.route(`**/assets/${chunk}-*.js`, async route => { await code.promise; await route.continue(); });
    await context.route('**/api/**', async route => {
      const requestUrl = new URL(route.request().url());
      const p = requestUrl.pathname.replace(/^\/_cds/, '');
      if (isEventStream(p) || p === '/api/activity-stream') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (p === '/api/auth/status') {
        authRequests++;
        if (scene.kind === 'personal-settings') {
          await data.promise;
          return route.fulfill({ json: { authenticated: true, enabled: true, mode: 'basic', user: { id: 'fixture-member', username: 'fixture-member', authProvider: 'local', hasPassword: true, isSystemOwner: false } } });
        }
        if (scene.kind === 'settings' && authRequests > 1) await data.promise;
        return route.fulfill({ json: { authenticated: true, enabled: true, mode: 'basic',
          ...(scene.route === '/improvements' && { improvementAccess: 'publish' }),
          user: { id: 'fixture-owner', name: '合成验收账号', isSystemOwner: true } } });
      }
      if (!p.startsWith('/api/auth/')) { requests.push(p); await data.promise; }
      let payload = resolveFixture(p) ?? {};
      if (p === '/api/perception/live') payload = { status: 'idle' };
      // Older controllers can return HTTP 200 with no memory contract. Exercise the
      // degraded path explicitly instead of racing the assertion with React's render.
      if (p === '/api/speed/memory') payload = requestUrl.searchParams.get('period') === '1h'
        ? { now:50, projects:1, current:{ waiting:1, unknown:0, measured:0, sampledAt:null, running:null,
          longestMs:7000, serviceMiB:null, minDeficitMiB:123 }, timeline:null } : {};
      if (p === `/api/projects/${FIXTURE_PROJECT_ID}/planning` && requestUrl.searchParams.get('timeline') === '1') {
        payload = { ...payload, timeline: { debts: [], debtEvents: [] } };
      }
      if (scene.kind === 'release-center' && p === '/api/releases/center') payload = { ...payload, rows: [] };
      if (p === '/api/auth/sso/config') payload = { enabled: false, providerId: 'fixture', label: '使用 SSO 登录', authorizationUrl: '', tokenUrl: '', clientId: '', defaultRedirect: '/project-list', hasClientSecret: false };
      if (p === '/api/reports/overview') payload = {overview:{window:{from:'2026-10-01',to:'2026-11-01',days:30,previousFrom:'2026-09-01'},headline:{status:'untested',statusLabel:'尚无记录',sentence:'合成空结果',supports:[]},releaseGate:{state:'unknown',reason:'尚无记录',latest:null,lastPass:null},totals:{archived:0,folded:0,counted:0,pass:0,conditional:0,fail:0,undetermined:0,previous:{counted:0,pass:0,conditional:0,fail:0,undetermined:0}},passRate:{kind:'acceptance',numerator:0,denominator:0,rate:null,previous:{numerator:0,denominator:0,rate:null}},kinds:[],clusters:[],daily:[],mergeCoverage:{items:[],counts:{verified:0,conditional:0,failed:0,unverified:0}},reports:[],supersededReports:[]}};
      if (p === '/api/reports/pipeline') payload = {pipeline:{generatedAt:new Date().toISOString(),recentDays:null,total:{changes:0,deployed:0,accepted:0,merged:0,pass:0,conditional:0,fail:0,undetermined:0},totalLeaks:{'deployed-not-accepted':0,'merged-not-accepted':0,'merged-while-failing':0,'report-missing-change-key':0},projects:[],staleReports:0,leaks:[]},series:null};
      if (/\/agent-requests$/.test(p)) payload = {items:[],users:[],apps:[],liveCount:0,historyCount:0};
      if (p === '/api/reports') payload = {reports:[]};
      if (p === '/api/report-folders') payload = {folders:[]};
      if (/\/identity-history$/.test(p)) payload = {records:[],nextCursor:null,coverage:'complete'};
      if (p === '/api/cds-system/connections') payload = {connections:[]};
      if (p === '/api/releases/approval-inbox') payload = { target: { name: '合成审批环境' }, records: [] };
      if (p === '/api/auth/activity') payload = { activity: [] };
      try { await route.fulfill({ json: payload }); } catch (e) { if (!/closed|handled|canceled/i.test(String(e))) throw e; }
    });
    const page = await context.newPage(); page.on('pageerror', e => {if(errors.length<10) errors.push(e.message);}); page.on('console', m => { if(errors.length<10 && m.type()==='error' && !m.text().startsWith('Failed to load resource:')) errors.push(m.text().slice(0,2000)); });
    let route = scene.route.replace(':projectId', 'fixture-project').replace(':branchId', 'fixture-branch-alpha');
    if (scene.kind === 'settings') route += '#auth';
    if (localReplay) route += '?view=history';
    if (route === '/branch-list') route += '?project=fixture-project';
    if (route === '/branch-topology') route += '?project=fixture-project';
    if (route === '/release-center/approval/:authorizationId?') route = '/release-center/approval?project=fixture-project&target=fixture-release-target';
    if (scene.kind === 'release-hub') route += '?project=fixture-project';
    if (route === '/dts') route += '?project=fixture-project';
    const selector = selectors[scene.kind];
    assert(Object.hasOwn(selectors, scene.kind), `${route}: missing loading selector for ${scene.kind}`);
    const result = { route, kind: scene.kind, errors, syntheticApis: true };
    async function inspect(label) {
      // Resolve and measure the current element in one browser tick: React may
      // replace an identical skeleton between locator resolution and evaluation.
      const handle = await page.waitForFunction(selector => {
        const e = document.querySelector(selector);
        if (!e || !e.isConnected) return false;
        const workspace = e.closest('.cds-workspace');
        if (!workspace) throw new Error('Loading target has no original workspace ancestor');
        const r = e.getBoundingClientRect(), w = workspace.getBoundingClientRect();
        return { present: true, x: r.x - w.x, y: r.y - w.y, width: r.width, height: r.height,
          shape: e.outerHTML.replace(/aria-label="[^"]*"/g, '').replace(/id="[^"]*"/g, '').replace(/class="([^"]*)"/g, (_, cls) => `class="${cls.split(/\s+/).sort().join(' ')}"`) };
      }, `main .cds-workspace ${selector}`);
      let measured;
      try { measured = await handle.jsonValue(); } finally { await handle.dispose(); }
      if (['settings', 'project-settings', 'release-console'].includes(scene.kind)) await page.screenshot({ path: path.join(out, `${before ? 'before' : 'after'}-${scene.kind}-${label}.jpg`) });
      return measured;
    }
    try {
      await page.goto(base + route);
      await page.getByRole('status', { name: '页面加载中', exact: true }).waitFor();
      // 这里比较的是代码与数据两段等待，身份须先生效；身份未到的时段由 loading-auth-pending-smoke 单独核对。
      if (scene.kind !== 'personal-settings') await page.locator('a.cds-rail-item[aria-label="发布中心"]').first().waitFor({ state: 'attached' });
      result.code = await inspect('code');
      // 感知回放的采样随代码包加载。把接口继续拦住，验证不用等接口也能打开记录。
      async function verifyViewport() {
        if (!before) {
          await page.emulateMedia({reducedMotion:'reduce'});
          await page.getByRole('button',{name:'切换到黑天主题',exact:true}).click();
          await page.setViewportSize({width:390,height:844});
          assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${route}: horizontal overflow at 390`);
          assert.equal(await page.locator('main .cds-loading-skeleton-line:visible').first().evaluate(e=>getComputedStyle(e).animationName),'none');
          if (['settings','project-settings','release-console','topology','release-center','agent-table'].includes(scene.kind)) await page.screenshot({path:path.join(out,`after-${scene.kind}-dark390.jpg`)});
          result.dark390ReducedMotion = true;
          await page.setViewportSize({width:1440,height:940});
          await page.emulateMedia({reducedMotion:'no-preference'});
          await page.getByRole('button',{name:'切换到白天主题',exact:true}).click();
        }
      }
      if (localReplay) {
        assert(result.code.width > 0 && result.code.height > 0, 'the replay skeleton must be visible');
        await verifyViewport();
      }
      const readingHistory = localReplay ? page.waitForRequest(asset) : undefined;
      code.release();
      await page.getByRole('status', { name: '页面加载中', exact: true }).waitFor({ state: 'hidden' });
      if (localReplay) {
        await readingHistory;
        const pending = await inspect('history');
        assert(result.code.present && pending.present && result.code.shape === pending.shape, 'history skeleton mismatch');
        const delta = Math.max(...['x', 'y', 'width', 'height'].map(k => Math.abs(result.code[k] - pending[k])));
        assert(delta < 1, 'history skeleton moved ' + delta);
        result.history = pending;
        result.maxGeometryDelta = delta;
        historyChunk.release();
        const canvas = page.getByRole('group', { name: 'MAP 测试部署信号网络', exact: true });
        await canvas.waitFor();
        await page.locator(`main .cds-workspace ${selector}`).waitFor({ state: 'hidden' });
        await page.getByRole('navigation', { name: '感知回放操作', exact: true }).waitFor({ state: 'attached' });
        await canvas.press('m');
        const records = page.getByRole('dialog', { name: '部署记录', exact: true });
        await records.waitFor();
        const speeds = records.getByRole('group', { name: '播放速度', exact: true });
        assert.equal(await speeds.getByRole('button', { pressed: true }).count(), 1);
        assert(await speeds.evaluate(el => el.classList.contains('cds-bl-fill')), 'playback should reuse the CDS segmented control');
        await records.getByRole('button', { name: '关闭', exact: true }).click();
        await records.waitFor({ state: 'hidden' });
        result.interactiveBeforeData = true;
      } else {
        await page.locator('main .cds-workspace .cds-loading-skeleton-line:visible').first().waitFor();
        result.data = await inspect('data');
        if (route.startsWith('/release-center/approval?')) {
          const crumbs = page.getByRole('navigation', { name: '面包屑', exact: true });
          assert(await crumbs.getByText('审批列表', { exact: true }).isVisible(), 'approval list lost its heading while loading');
          assert.equal(await crumbs.getByRole('link', { name: '发布中心', exact: true }).getAttribute('href'), '/release-center?project=fixture-project&target=fixture-release-target');
        }
        await fs.writeFile(path.join(out, `pending-${scene.kind}.html`), await page.content());
        result.sameShape = result.code.present && result.data.present && result.code.shape === result.data.shape;
        result.maxGeometryDelta = result.code.present && result.data.present ? Math.max(...['x', 'y', 'width', 'height'].map(k => Math.abs(result.code[k] - result.data[k]))) : null;
        if (!before) {
          assert(result.sameShape, `${route}: code/data shape mismatch`);
          if (scene.kind === 'project-settings' || scene.kind === 'monitor') {
            // 两次快照都已经被首帧渐隐改写时，只比较相等仍会漏报。
            assert.doesNotMatch(result.code.shape, /\bdata-cds-fade-[xy]=/, `${route}: scroll fade on loading placeholder`);
          }
          // 复杂页面内有固定筛选/说明区；这里只对整页专用轮廓断言无位移。
          if (['settings', 'project-settings', 'personal-settings', 'release-console', 'release-approval', 'project-monitor', 'projects',
            'branches', 'topology', 'release-center', 'release-hub', 'agent-table', 'monitor', 'relations', 'rows', 'branch-detail',
            'code-reviews', 'engineering-planning', 'design', 'dts', 'perception'].includes(scene.kind)) {
            assert(result.maxGeometryDelta < 1, `${route}: initial skeleton moved ${result.maxGeometryDelta}`);
          }
        }
        await verifyViewport();
      }
      data.release();
      await page.locator(`main .cds-workspace ${selector}`).first().waitFor({ state: 'hidden', timeout: 15000 });
      if (localReplay) {
        result.codeReplacedSkeleton = true;
        assert(!requests.includes('/api/perception/live'), 'replay must not poll live data');
      } else {
        result.dataReplacedSkeleton = true;
        if (scene.kind === 'perception') {
          assert(requests.includes('/api/perception/live'), 'live view must read the independent observer');
          await page.getByRole('heading', { name: '等待感知进程', level: 1 }).waitFor();
          const retry = page.getByRole('button', { name: '重新读取', exact: true });
          const history = page.getByRole('link', { name: '查看部署回放', exact: true });
          assert(await retry.evaluate(el => el.classList.contains('bg-primary')), 'retry must be the primary action');
          assert(await history.evaluate(el => el.classList.contains('cds-bl-fill')), 'history is a secondary action');
          assert.equal(await page.getByRole('group', { name: 'MAP 测试部署信号网络' }).count(), 0);
        }
      }
      if (scene.kind === 'perception') {
        const tabs = page.getByRole('navigation', { name: '感知数据来源', exact: true });
        assert(await tabs.evaluate(el => el.classList.contains('monitor-view-nav')), 'use the shared CDS module navigation');
        assert.equal(await tabs.getByRole('link').count(), 2);
        assert.equal(await tabs.locator('[aria-current="page"]').innerText(), localReplay ? '部署回放' : '实时感知');
      }
      if (!before && scene.route === '/improvements') {
        // 旧地址转到 /perf，并读取接口快慢。
        assert(new URL(page.url()).pathname === '/perf', 'improvements must redirect to /perf');
        assert(requests.includes('/api/speed'), 'improvements must read the speed overview');
        await page.getByText('内存数据暂时不可用', {exact:true}).waitFor();
        await page.getByText('这台 CDS 还没开始记录', {exact:true}).waitFor();
        assert(await page.getByRole('combobox',{name:'系统',exact:true}).isEnabled(), 'project switching must remain available');
        const panel = page.getByRole('region',{name:'内存与启动'});
        await panel.getByRole('button',{name:/看趋势/}).click();
        await panel.getByText('内存历史暂时不可用。',{exact:true}).waitFor();
        assert((await panel.innerText()).includes('123 MiB'), 'a null timeline must preserve the current deficit');
        assert(requests.includes('/api/client-events'), 'invalid readings must leave a client event');
        await panel.getByRole('button',{name:/收起/}).click();
      }
      if (!before && scene.kind === 'personal-settings') {
        await page.getByRole('heading', { name: '个人设置', exact: true }).waitFor();
        await page.getByRole('button', { name: '修改密码', exact: true }).waitFor();
      }
      if (!before && scene.kind === 'settings') {
        await page.getByRole('heading', { name: '登录方式', exact: true }).waitFor();
        const localMethod = page.getByRole('listitem').filter({ hasText: '个人口令' });
        assert(await localMethod.getByText('可用', { exact: true }).isVisible(), 'older basic mode must still show password login as available');
      }
      if (!before && scene.kind === 'release-hub') {
        assert(requests.includes('/api/releases/hub'), 'the hub must read its own overview');
        await page.getByRole('button', { name: '发布', exact: true }).first().waitFor();
        await page.getByText('fixture-hub-environment').first().waitFor();
      }
      if (!before && scene.kind === 'release-center') {
        await page.getByRole('heading', { name: '全部项目环境矩阵', exact: true }).waitFor();
        await page.getByRole('combobox', { name: '项目', exact: true }).selectOption(FIXTURE_PROJECT_ID);
        await page.getByRole('heading', { name: '没有发布环境', exact: true }).waitFor();
      }
      if (!before && scene.kind === 'engineering-planning') {
        await page.getByRole('heading', { name: '活跃工程规划项目', exact: true }).waitFor();
        await page.getByRole('combobox', { name: '选择项目', exact: true }).selectOption(FIXTURE_PROJECT_ID);
        const history = page.getByRole('region', { name: '决策回顾', exact: true });
        await history.getByText('还没有确认过的决定。', { exact: true }).waitFor();
        const levels = page.getByRole('navigation', { name: '工程规划分区', exact: true });
        assert.equal(await levels.getByRole('button').first().textContent(), '决策记录');
        assert.equal(await levels.getByRole('button', { name: '决策记录' }).getAttribute('aria-current'), 'true');
        await levels.getByRole('button', { name: '落地计划', exact: true }).click();
        await page.getByRole('heading', { name: '待你确认', exact: true }).waitFor();
        const views = page.getByRole('navigation', { name: '计划视图', exact: true });
        await views.getByRole('button', { name: '进度时间线', exact: true }).click();
        await page.getByRole('region', { name: '工程规划时间线', exact: true }).waitFor();
        await levels.getByRole('button', { name: '工程债务', exact: true }).waitFor();
        result.debtMutationRefresh = await verifyEngineeringPlanningRefresh(browser, base, out);
        result.debtDetail = await verifyEngineeringPlanningDetail(browser, base, out);
        result.independentPlanApproval = await verifyEngineeringPlanningApproval(browser, base);
      }
      if (!before && scene.kind === 'design') {
        await page.getByText(/此项目还没有稿件/).waitFor();
      }
      if (!before && scene.kind === 'release-console') {
        await page.getByRole('region', { name: '批次发布', exact: true }).waitFor();
        await page.getByRole('combobox', { name: '已验收版本', exact: true }).waitFor();
        await page.getByText('需要至少两个已启用的发布目标，可先到「发布中心」补齐。', { exact: true }).waitFor();
        assert(await page.getByRole('link', { name: '逐目标发布', exact: true }).isVisible(), `${route}: per-target release entry missing`);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${route}: batch empty state overflows`);
        result.batchEmptyStateReachable = true;
      }
      if (!before && scene.kind === 'code-reviews') {
        result.documentScroll = await verifyCodeReviewDocument(browser, base, out);
        await page.locator('.cr-ui h1').waitFor();
        result.fontMatrix = [];
        for (const density of ['80', '85', '100']) {
          await page.evaluate(value => {
            if (value === '85') delete document.documentElement.dataset.uiScale;
            else document.documentElement.dataset.uiScale = value;
          }, density);
          for (const width of [1440, 1536, 1920, 2048]) {
            await page.setViewportSize({ width, height: 940 });
            result.fontMatrix.push(await page.evaluate(({ density, width }) => ({
              density, width,
              heading: getComputedStyle(document.querySelector('.cr-ui h1')).fontSize,
              body: getComputedStyle(document.querySelector('.cr-ui')).fontSize,
            }), { density, width }));
          }
          const sizes = result.fontMatrix.filter(item => item.density === density);
          assert.equal(new Set(sizes.map(item => item.heading)).size, 1, `review heading changes with viewport at density ${density}`);
          assert.equal(new Set(sizes.map(item => item.body)).size, 1, `review body changes with viewport at density ${density}`);
        }
        assert(parseFloat(result.fontMatrix.at(-1).body) > parseFloat(result.fontMatrix[0].body), 'the user density preference must still change text size');
      }
      if (scene.kind === 'branch-detail') {
        await page.locator('summary').filter({hasText:'生效配置'}).click();
        await page.getByText('没有任何自定义环境变量层。',{exact:true}).waitFor();
        await page.getByText('这条分支还没有服务配置，没有可实测的数据库。',{exact:true}).first().waitFor();
      }
      assert.deepEqual(errors, []);
    } catch (e) { await page.screenshot({path:path.join(out,`failure-${scene.kind}.jpg`)}); result.failure = String(e); result.requests = [...new Set(requests)]; await fs.writeFile(path.join(out, `failed-${scene.kind}.html`), await page.content()); }
    finally { code.release(); historyChunk.release(); data.release(); await context.close(); }
    results.push(result);
    if (result.interactiveBeforeData && !result.failure) console.log(`PASS ${route} interactive while data pending`);
    else console.log(`${result.failure ? 'FAIL' : 'PASS'} ${route} same=${result.sameShape} geometry=${result.maxGeometryDelta}`);
    if (result.failure) console.log(result.failure.slice(0,2000));
  }
  if (!before && !only) {
    try {
      await verifyPublicLoading(browser, base, out);
      await verifyProjectListAuthPending(browser, base);
      console.log('PASS project list keeps one contour while authentication resolves');
      const settings = await verifySettingsRefresh(browser, base, out);
      await fs.writeFile(path.join(out, 'project-settings-refresh-result.json'), JSON.stringify(settings,null,2));
      const refresh = await verifyLoadingRefresh(browser, base, out);
      await fs.writeFile(path.join(out, 'refresh-result.json'), JSON.stringify(refresh,null,2));
      console.log('PASS refresh retains content/input/focus; failure/retry; navigate away and reopen');
      await verifyMonitorWorkspaceNavigation(browser, base, path.join(out, 'monitor-navigation'));
      console.log('PASS monitor navigation preserves location, selection and sidebar transitions');
      await verifyMonitorOnboardingSessionCleanup(browser, base, path.join(out, 'monitor-onboarding-cleanup'));
    } catch(e) {results.push({route:'refresh-regression',failure:String(e)}); console.log('FAIL refresh-regression '+String(e));}
  }
} finally { await browser.close(); }
await fs.writeFile(path.join(out, 'results.json'), JSON.stringify({ artificialWait: 'local synthetic API/chunk gates only', paidModelRequests: 0, before, results }, null, 2));
if (!before && results.some(r => r.failure)) process.exitCode = 1;
