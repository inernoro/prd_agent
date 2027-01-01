#!/usr/bin/env node
/*
 * 窄屏布局冒烟，两种模式：
 *
 *   真实实例模式（默认，给 baseUrl 或 CDS_HOST）——打一个跑着的 CDS，数据是真的，
 *     覆盖登录之后的页面。本地排障和部署后巡检用它。
 *   离线模式（--offline）——自起 vite dev、把 /api/* 换成合成数据。不需要 Docker、
 *     不需要 Mongo、不需要项目数据，所以它能进每个 PR 的 CI。
 *
 * 为什么要有离线模式：这个脚本写好之后很长一段时间没有被任何 workflow 调用过
 * （2026-09-03 查证：搜它的名字在 .github/ 下零命中），因为它的前置在 CI 上凑不齐。
 * 一条从不运行的守卫等于没有守卫，所以把数据依赖拆掉，让判据本身跑起来。
 *
 * 离线模式测得到什么、测不到什么，说清楚：布局判据（横向溢出 / 文字被压成竖排 /
 * 可点目标被遮挡）量的是元素怎么排，合成数据一样成立；测不到的是「真实数据的
 * 长度与数量把布局撑成什么样」——那仍然要靠真实实例模式或视觉验收。
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

import { startViteDevServer } from './lib/vite-dev-server.mjs';
import { resolveFixture, isEventStream, FIXTURE_PROJECT_ID } from './fixtures/mobile-layout-fixtures.mjs';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [process.env.PWPATH, 'playwright'].filter(Boolean);
  const failures = [];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (err) {
      failures.push(`${candidate}: ${err.message}`);
    }
  }
  throw new Error(`Unable to load Playwright. Tried ${failures.join('; ')}`);
}

const { chromium } = loadPlaywright();

const OFFLINE = process.argv.includes('--offline');
const positional = process.argv.slice(2).find((a) => !a.startsWith('--'));
let baseUrl = (positional || process.env.CDS_HOST || 'http://127.0.0.1:9900').replace(/\/+$/, '');

/*
 * 离线模式把 /api/* 全部接管。装在 context 上而不是 page 上：一个 context 里
 * 后开的页面同样要被喂到，漏一个就是半条链路走真网络、然后在 CI 里超时。
 */
/*
 * 认不出的路径要留痕。原来一律回 {} 让页面走空态，而空态照样能满足
 * 「文字够多」那条判据（常驻导航就有一百五十多字），于是新增或改名的端点
 * 漏登记之后冒烟仍然全绿，量的却是一个空页面（Codex P2）。
 */
const unregisteredPaths = new Set();

async function installFixtures(context) {
  await context.route('**/api/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (isEventStream(pathname)) {
      // EventSource 拿到非 text/event-stream 会立刻 abort 并刷一条控制台错误。
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture\n\n' });
      return;
    }
    const body = resolveFixture(pathname);
    if (body === null) unregisteredPaths.add(pathname);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body ?? {}),
    });
  });
}
const viewports = [
  { label: '390', width: 390, height: 844 },
  { label: '600', width: 600, height: 844 },
  { label: '760', width: 760, height: 844 },
];

function assertOk(condition, message, details = {}) {
  if (!condition) {
    const suffix = Object.keys(details).length ? ` ${JSON.stringify(details)}` : '';
    throw new Error(`${message}${suffix}`);
  }
}

async function getFirstProject(page) {
  if (OFFLINE) return { id: FIXTURE_PROJECT_ID };
  const response = await page.request.get(`${baseUrl}/api/projects`);
  assertOk(response.ok(), 'GET /api/projects failed', { status: response.status() });
  const body = await response.json();
  const project = body?.data?.[0] || body?.data?.items?.[0] || body?.projects?.[0];
  assertOk(project?.id, 'No project available for mobile layout smoke');
  return project;
}

async function checkLayout(page, label, anchor) {
  // 锚点可以只认某个容器里的文字：整页 body 上的同名文字（比如抽屉背后那张
  // 分支卡的标题）会让「抽屉真的渲染出数据了」这件事无法被证明。
  const anchorText = typeof anchor === 'string' ? anchor : anchor?.text;
  const anchorWithin = typeof anchor === 'string' ? null : anchor?.within || null;
  const result = await page.evaluate((scopeSelector) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bodyText = document.body.innerText || '';
    const root = document.querySelector('.cds-branch-detail-drawer')
      || Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]'))
        .find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
      || document.body;
    const overflow = Math.max(
      document.documentElement.scrollWidth,
      document.body.scrollWidth,
    ) - vw;

    const squeezed = [];
    const textNodes = Array.from(root.querySelectorAll('button,a,h1,h2,h3,span,[role="button"],[role="tab"]'));
    for (const el of textNodes) {
      if (!el.checkVisibility()) continue;
      const rect = el.getBoundingClientRect();
      const text = (el.textContent || '').trim().replace(/\s+/g, '');
      if (!text || text.length < 2 || text.length > 12) continue;
      if (rect.width > 0 && rect.width < 24 && rect.height > 36) {
        squeezed.push({
          text,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
        });
      }
    }

    const covered = [];
    const targets = Array.from(root.querySelectorAll('button:not([disabled]),a[href],[role="button"],[role="tab"]'));
    for (const el of targets) {
      // 原生关闭的 details 子项可能仍返回几何尺寸，但并未绘制或参与点击。
      if (!el.checkVisibility()) continue;
      const rect = el.getBoundingClientRect();
      const text = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 30);
      if (rect.width < 28 || rect.height < 28) continue;
      if (rect.right < 0 || rect.bottom < 0 || rect.left > vw || rect.top > vh) continue;
      const x = Math.min(vw - 1, Math.max(1, rect.left + rect.width / 2));
      const y = Math.min(vh - 1, Math.max(1, rect.top + rect.height / 2));
      // A target may sit below a scroll viewport (or to the side of a horizontal
      // scroller) until the user scrolls it into view. elementFromPoint() then
      // correctly returns the clipping sibling/footer, but that is not an
      // overlap: the target is not currently exposed at that coordinate.
      let clippedByAncestor = false;
      for (let ancestor = el.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
        const ancestorStyle = getComputedStyle(ancestor);
        const ancestorRect = ancestor.getBoundingClientRect();
        const clipsX = /auto|scroll|hidden|clip/.test(ancestorStyle.overflowX);
        const clipsY = /auto|scroll|hidden|clip/.test(ancestorStyle.overflowY);
        if ((clipsX && (x < ancestorRect.left || x > ancestorRect.right))
          || (clipsY && (y < ancestorRect.top || y > ancestorRect.bottom))) {
          clippedByAncestor = true;
          break;
        }
      }
      if (clippedByAncestor) continue;
      const top = document.elementFromPoint(x, y);
      if (!top) continue;
      if (el === top || el.contains(top) || top.contains(el)) continue;
      const pointerEvents = getComputedStyle(top).pointerEvents;
      if (pointerEvents === 'none') continue;
      covered.push({
        text,
        by: (top.textContent || top.getAttribute('aria-label') || top.className || top.tagName || '').toString().trim().slice(0, 60),
        x: Math.round(x),
        y: Math.round(y),
      });
    }

    const scopeEl = scopeSelector ? document.querySelector(scopeSelector) : null;
    return {
      url: location.href,
      bodyText,
      textLength: bodyText.trim().length,
      overflow,
      squeezed: squeezed.slice(0, 10),
      covered: covered.slice(0, 10),
      scopeFound: scopeSelector ? !!scopeEl : null,
      scopeText: scopeEl ? (scopeEl.innerText || '') : '',
    };
  }, anchorWithin);

  assertOk(result.textLength > 60, `${label}: page did not render enough text`, result);
  /*
   * 内容锚点：一段只有喂对数据才会出现的文字。
   *
   * 上面那条 textLength > 60 拦不住空页面——常驻导航就有一百五十多字，
   * 所以 fixture 过期、页面退化成空态时它照样绿，而冒烟量的是一个空布局
   * （Codex P2）。锚点把「量到的是有数据的那一版」这件事钉死。
   */
  if (anchorText) {
    if (anchorWithin) {
      // 找不到容器本身就是回归（抽屉没开、类名改了），不能当「这次没法判」放行
      // ——不会红的证据比没有证据更糟（predicate-and-wiring-discipline 形状 4b）。
      assertOk(
        result.scopeFound,
        `${label}: 判据跑不起来——页面上找不到容器「${anchorWithin}」`,
        { textLength: result.textLength },
      );
      assertOk(
        result.scopeText.includes(anchorText),
        `${label}: 容器「${anchorWithin}」里找不到内容锚点「${anchorText}」——多半是它的数据喂不动了，量到的是个空壳`,
        { scopeTextLength: result.scopeText.trim().length, scopeHead: result.scopeText.slice(0, 160) },
      );
    } else {
      assertOk(
        result.bodyText.includes(anchorText),
        `${label}: 页面上找不到内容锚点「${anchorText}」——多半是 fixture 喂不动了，量到的是空页面`,
        { textLength: result.textLength, head: result.bodyText.slice(0, 160) },
      );
    }
  }
  assertOk(result.overflow <= 2, `${label}: horizontal overflow detected`, result);
  assertOk(result.squeezed.length === 0, `${label}: text squeezed into vertical layout`, result);
  assertOk(result.covered.length === 0, `${label}: clickable target is covered`, result);
  console.log(`PASS ${label} ${result.url}`);
}

/*
 * 桌面高度契约：任务中心的主操作「立即执行」必须在视野里，不能靠滚动去够。
 *
 * 它坏过一次，而且不是「偏下」这么轻：网格行是 auto，会长到最高那一栏的内容高
 * （实测 1027px）撑破 flex 容器，于是按钮被钉在 y=986 不随视口变；1536px 以下
 * 第三栏整个 `hidden`，rect 直接是 0x0——那台 14 寸笔记本上根本没有这个按钮。
 * 编译、类型、单测全都拦不住，只有真浏览器量得出来。
 *
 * 红绿闭环：把 Workspace 的 cds-workspace--fill 去掉，或把网格的
 * xl:grid-rows-[minmax(0,1fr)] 去掉，四档里至少两档立刻变红。
 */
const TASK_SCHEDULE_VIEWPORTS = [
  { label: '1280x720', width: 1280, height: 720 },
  { label: '1512x860', width: 1512, height: 860 },
  { label: '1920x860', width: 1920, height: 860 },
  { label: '1920x1080', width: 1920, height: 1080 },
];

async function checkMobileNavigationWhileChunkLoads(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let releaseChunk;
  const chunkReady = new Promise(resolve => { releaseChunk = resolve; });
  try {
    await installFixtures(context);
    const page = await context.newPage();
    await page.route('**/TaskSchedulePage.tsx', async route => {
      await chunkReady;
      await route.continue();
    });
    await page.goto(`${baseUrl}/task-schedule`, { waitUntil: 'commit' });
    await page.getByRole('status', { name: '页面加载中' }).waitFor();
    await page.locator('.cds-rail a[href="/task-schedule"]').waitFor({ state: 'attached' });

    const open = page.getByRole('button', { name: '打开导航菜单' });
    const close = page.getByRole('button', { name: '关闭导航' });
    const active = page.getByRole('navigation', { name: '主导航' }).locator('a[data-active="true"]');
    await page.evaluate(async () => { await document.fonts.ready; });
    const loadingButton = await open.boundingBox();
    assertOk(loadingButton, 'console-nav: 页面骨架必须保留手机导航按钮');
    await open.click();
    await active.waitFor();
    assertOk(await active.getAttribute('href') === '/task-schedule', 'console-nav: 等待时抽屉高亮项与当前路由不符');

    releaseChunk();
    await page.locator('[data-job-row]').first().waitFor();
    assertOk(await active.isVisible(), 'console-nav: 页面加载完成时重置了已打开的导航');
    await close.click();
    await page.evaluate(async () => { await document.fonts.ready; });
    const readyButton = await open.boundingBox();
    assertOk(readyButton && Object.keys(loadingButton).every(key => Math.abs(readyButton[key] - loadingButton[key]) <= 1),
      'console-nav: 页面加载后手机导航按钮发生位移', { loadingButton, readyButton });
    console.log('PASS console-nav: 页面骨架期间手机导航可打开，菜单高亮和按钮位置与正文一致');
  } finally {
    releaseChunk();
    await context.close();
  }
}

async function checkTaskScheduleAction(browser, viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    ignoreHTTPSErrors: true,
  });
  if (OFFLINE) await installFixtures(context);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/task-schedule`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // 慢加载时骨架既没有任务行，也不是空状态。离线数据始终有任务。
  const rows = page.locator('[data-job-row]');
  const empty = page.getByRole('heading', { name: '还没有定时任务' });
  await (OFFLINE ? rows : rows.or(empty)).filter({ visible: true }).first().waitFor();
  const label = `task-schedule:${viewport.label}`;

  const view = (selector) => page.locator(selector).filter({ visible: true }).first();
  const inViewport = async (locator) => {
    const box = await locator.boundingBox();
    return Boolean(box) && box.y >= 0 && box.y + box.height <= viewport.height;
  };
  const noOverflow = () => page.evaluate(() => document.body.scrollWidth <= window.innerWidth);
  const hasJobs = await rows.count() > 0;
  if (hasJobs) {
    // 第一屏就是任务表：行、启停、执行都要在视野里，不用先滚动。
    const row = view('[data-job-row]');
    assertOk(await inViewport(row), `${label}: 第一条任务不在首屏`);
    assertOk(await inViewport(row.getByRole('switch')), `${label}: 启停开关不在视野里`);
    assertOk(await noOverflow(), `${label}: 出现横向溢出`);
    // 点任务名进详情：主操作、走势和运行流同屏，再回到全部任务。
    const jobId = await row.getAttribute('data-job-row');
    await page.goto(`${baseUrl}/task-schedule?job=${encodeURIComponent(jobId)}`, { waitUntil: 'domcontentloaded' });
    const act = page.getByRole('button', { name: /^(立即执行|执行中)$/ }).filter({ visible: true }).first();
    await act.waitFor();
    assertOk(await inViewport(act), `${label}: 选中任务后主操作不在视野里`);
    assertOk(await view('[data-task-trend]').isVisible(), `${label}: 详情里没有走势`);
    assertOk(await page.getByText('运行流', { exact: true }).isVisible(), `${label}: 详情里没有运行流`);
    assertOk(await noOverflow(), `${label}: 详情出现横向溢出`);
    await page.getByRole('button', { name: '全部任务', exact: true }).filter({ visible: true }).last().click();
    await view('[data-job-row]').waitFor();
  } else {
    console.log(`${label}: 实例里没有定时任务，只验空状态与新建`);
    assertOk(await empty.isVisible(), `${label}: 没有任务时没有空状态`);
  }

  await page.getByRole('button', { name: '新建任务', exact: true }).filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: '空白任务', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建任务', exact: true });
  await dialog.waitFor();
  await page.waitForTimeout(300);
  assertOk(await inViewport(dialog.getByRole('button', { name: '保存', exact: true })), `${label}: 新建表单的「保存」不在视野里`);
  // 通过时也要出声：一条只在失败时说话的检查，跑没跑过在 CI 日志里看不出来。
  console.log(`PASS ${label} ${hasJobs ? '任务表 + 详情 + 新建' : '空状态 + 新建'}`);
  await context.close();
}

async function runViewport(browser, project, viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 2,
    ignoreHTTPSErrors: true,
  });
  if (OFFLINE) await installFixtures(context);
  const page = await context.newPage();
  page.on('pageerror', (err) => {
    throw err;
  });

  const projectId = project.id;
  /*
   * 第三列是内容锚点：喂对数据才会出现的一段文字。离线模式下它挡住「fixture 过期
   * → 页面走空态 → 冒烟照常绿」；真实实例模式下锚点取自真实数据，所以只在离线
   * 模式断言（真实实例上的项目名不是「窄屏样例项目」）。
   */
  const pages = [
    ['project-list', `${baseUrl}/project-list`, '窄屏样例项目'],
    ['branch-list', `${baseUrl}/branches/${encodeURIComponent(projectId)}`, 'feature/alpha'],
    // 取 /api/env 里的键名，不取项目名：项目名只能证明共享的项目 fixture 到位了，
    // 证明不了这一页自己那个请求成功（Codex P2）。
    ['project-settings', `${baseUrl}/settings/${encodeURIComponent(projectId)}#env`, 'FIXTURE_SAMPLE_KEY'],
    // 取 /api/self-branches 里的分支名。原来用的「Docker 网络容量」是这一页
    // 硬编码的小标题，响应挂掉照样能过，等于没有锚点。
    ['cds-settings', `${baseUrl}/cds-settings#maintenance`, 'fixture-self-branch'],
    // 首页取 /api/releases/hub 里的环境名，规则与配置取 /api/releases/center 里的发布目标名。原来用的项目名加 slug 是从
    // /api/projects **列表**渲染出来的（项目下拉选项），center 响应整个是空的
    // 也照样能过——那个锚点连「这一页自己的请求成功」都证明不了。
    ['release-center', `${baseUrl}/release-center?project=${encodeURIComponent(projectId)}`, 'fixture-hub-environment'],
    ['release-center-envs', `${baseUrl}/release-center?project=${encodeURIComponent(projectId)}&view=environments`, 'fixture-hub-environment'],
    ['release-center-advanced', `${baseUrl}/release-center/advanced?project=${encodeURIComponent(projectId)}`, 'fixture-release-target'],
  ];

  for (const [label, url, anchor] of pages) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(500);
    await checkLayout(page, `${viewport.label}:${label}`, OFFLINE ? anchor : undefined);
    if (OFFLINE && label === 'project-list') await checkProjectInventory(page, `${viewport.label}:${label}`);
  }

  await page.goto(`${baseUrl}/branches/${encodeURIComponent(projectId)}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(800);
  const branchCard = page.locator('[aria-label^="打开 "][aria-label$=" 详情"]').first();
  await branchCard.click({ timeout: 10000 });
  await page.waitForTimeout(800);
  /*
   * 抽屉的锚点必须限定在抽屉内部，且取一个抽屉独有的值。
   *
   * 原来用整页 body 找 `feature/alpha`：那个串在抽屉背后那张分支卡的标题上
   * 也有（实测文本节点归属 H3.cds-branch-name，不在抽屉里），于是抽屉退化成
   * 空壳时锚点照样绿。`fixture-alpha` 是分支 fixture 的 previewSlug，实测只
   * 在抽屉里渲染、抽屉外没有（Codex P2）。
   */
  await checkLayout(
    page,
    `${viewport.label}:branch-detail-drawer`,
    OFFLINE ? { text: 'fixture-alpha', within: '.cds-branch-detail-drawer' } : undefined,
  );

  const themeVisibleWhileDrawerOpen = await page.locator('.cds-theme-toggle').evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && rect.width > 0 && rect.height > 0;
  }).catch(() => false);
  assertOk(!themeVisibleWhileDrawerOpen, `${viewport.label}:branch-detail-drawer: theme toggle must hide while drawer is open`);

  await context.close();
}

async function checkNativeDetailsVisibility(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await page.setContent(`<main><p>原生折叠内容不属于当前可点击区域，但真实可见控件被覆盖仍须失败。这是离线布局测量的固定正反控制，不请求任何实际服务或业务数据。</p>
      <details style="position:absolute;left:10px;top:90px;width:250px"><summary style="padding:16px">展开原生菜单</summary><div style="position:absolute;top:50px;width:250px"><a href="#target" style="display:block;padding:16px">原生菜单入口</a></div></details>
      <button style="position:absolute;left:10px;top:230px;width:250px;height:44px">真实点击控件</button></main>`);
    await checkLayout(page, 'native-details-closed');
    await page.getByText('展开原生菜单', { exact: true }).tap();
    await checkLayout(page, 'native-details-open');
    await page.evaluate(() => {
      const cover = document.createElement('div'); cover.id = 'visibility-control-cover';
      cover.textContent = '合成遮挡'; cover.style.cssText = 'position:absolute;left:10px;top:230px;width:250px;height:44px;z-index:100;background:white';
      document.body.appendChild(cover);
    });
    let covered = false;
    try { await checkLayout(page, 'native-details-real-covered-control'); }
    catch (error) { covered = error.message.includes('clickable target is covered') && error.message.includes('真实点击控件'); }
    assertOk(covered, '真实可见控件被遮挡时，原布局判据必须仍然失败');
    console.log('PASS native-details-real-covered-control');
    await installFixtures(context);
    await page.goto(`${baseUrl}/project-list`, { waitUntil: 'networkidle' });
    const hidden = await page.locator('details:not([open]) a').evaluateAll(links => links.map(el => ({
      text: el.textContent, painted: el.checkVisibility(), height: el.getBoundingClientRect().height,
    })));
    console.log(`MEASURE native-details-real-closed-menu ${JSON.stringify(hidden)}`);
    assertOk(hidden.every(entry => !entry.painted), '关闭的原生折叠入口不得绘制');
    assertOk(hidden.every(el => !el.painted), '关闭的原生菜单子项必须未绘制');
    await page.getByRole('button', { name: '打开导航菜单', exact: true }).tap();
    const drawer = page.getByRole('navigation', { name: '主导航' });
    const instanceTrigger = drawer.getByLabel('切换 CDS 实例', { exact: true });
    await instanceTrigger.waitFor();
    const instancePanel = page.getByLabel('主备 CDS 入口', { exact: true });
    assertOk(await instancePanel.count() === 0, '关闭的实例浮层必须未挂载');
    await instanceTrigger.tap();
    await instancePanel.waitFor();
    const entries = instancePanel.getByRole('link');
    assertOk(await entries.count() === 2, '展开实例浮层必须提供两个真实入口');
    for (const entry of await entries.all()) assertOk(await entry.isVisible(), '展开实例入口必须可见');
    await page.keyboard.press('Escape');
    await instancePanel.waitFor({ state: 'detached' });
    assertOk(await instanceTrigger.evaluate(el => document.activeElement === el), '关闭实例浮层后焦点返回触发器');
    await drawer.getByRole('button', { name: '关闭导航', exact: true }).tap();
    await drawer.waitFor({ state: 'hidden' });
    // aria-hidden 先更新，等抽屉滑出视口再测底层页面的点击区域。
    await page.waitForFunction(() => document.querySelector('.cds-mobile-drawer-panel')?.getBoundingClientRect().right <= 0);
    await checkLayout(page, 'native-details-real-closed-menu', '窄屏样例项目');
  } finally { await context.close(); }
}

async function checkInstanceOutage(browser, mobile, pinned) {
  const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1440, height: 844 }, isMobile: mobile, hasTouch: mobile, acceptDownloads: true });
  const name = `instance-outage-${mobile ? 'mobile' : 'desktop'}-${pinned ? 'pinned' : 'hover'}`;
  const page = await context.newPage();
  try {
    await installFixtures(context);
    await context.route('**/api/**', route => isEventStream(new URL(route.request().url()).pathname) ? route.abort('failed') : route.fallback());
    await page.goto(`${baseUrl}/project-list`);
    if (mobile) await page.getByRole('button', { name: '打开导航菜单', exact: true }).tap();
    const inbox = page.getByRole('button', { name: /^信息中心/ });
    if (mobile) await inbox.tap(); else await inbox.click();
    const badge = page.getByRole('button', { name: /^无法确认是重启、网络还是服务退出/ });
    // 三次真实断线要经过原 5s + 10s 退避，另给首次页面编译留出准备时间。
    await badge.waitFor({ timeout: 25000 });
    const root = badge.locator('xpath=..').locator('xpath=..');
    if (!pinned) await root.getByRole('button', { name: '取消钉住(切换到鼠标移开自动收起)' }).click();
    const summary = root.getByLabel('切换 CDS 实例');
    if (mobile) await summary.tap(); else await summary.click();
    const link = root.getByRole('link', { name: '合成备用实例 · 打开控制台' });
    await link.waitFor({ timeout: 5000 });
    const download = root.getByRole('button', { name: '下载备用入口' });
    // 展开目录后，左下角的信息中心需等 ResizeObserver 按新高度重新定位。测量前不主动滚动。
    await page.waitForFunction(() => {
      const rect = document.querySelector('[data-testid="cds-information-center-panel"] button[aria-label="下载备用入口"]')?.getBoundingClientRect();
      return rect && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
    }, null, { timeout: 5000 });
    for (const target of [link, download]) {
      const measured = await target.evaluate(el => {
        const r = el.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return { width: r.width, height: r.height, x, y, hit: !!top && (top === el || el.contains(top)), viewport: innerWidth, touchPoints: navigator.maxTouchPoints };
      });
      console.log(`MEASURE ${name} ${JSON.stringify(measured)}`);
      assertOk(measured.hit && measured.x >= 0 && measured.x <= measured.viewport, `${name}: 备用入口被裁切或遮挡`, measured);
      if (mobile) assertOk(measured.touchPoints >= 1 && measured.viewport <= 480, `${name}: 必须是独立触控环境`, measured);
    }
    if (!mobile && !pinned) {
      const rect = await link.boundingBox();
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await page.waitForTimeout(350);
      assertOk(await link.isVisible(), `${name}: 移向菜单不能触发自动收起`);
    }
    const downloaded = page.waitForEvent('download', { timeout: 5000 });
    if (mobile) await download.tap(); else await download.click();
    const file = await downloaded; const stream = await file.createReadStream(); let text = '';
    for await (const chunk of stream) text += chunk.toString();
    assertOk(file.suggestedFilename() === 'cds-instance-addresses.txt' && text.includes('https://standby.example.invalid/project-list'), `${name}: 备用地址快照未交付`);
    console.log(`PASS ${name}`);
  } finally {
    if (process.env.CDS_OUTAGE_EVIDENCE) {
      fs.mkdirSync(process.env.CDS_OUTAGE_EVIDENCE, { recursive: true });
      await page.screenshot({ path: `${process.env.CDS_OUTAGE_EVIDENCE}/${name}.png` });
    }
    await context.close();
  }
}

async function checkProjectInventory(page, label) {
  await page.getByRole('heading', { name: '项目', level: 1, exact: true }).waitFor();
  await page.getByText('管理项目、分支环境与部署。', { exact: true }).waitFor();
  const cards = page.locator('.cds-project-card[data-project-id]');
  assertOk(await cards.count() === 1, `${label}: 项目页没有渲染真实样例卡片`);
  const filters = page.getByRole('group', { name: '项目状态筛选', exact: true });
  await filters.getByRole('button', { name: /^已暂停/ }).click();
  await page.getByText('没有匹配的项目', { exact: true }).waitFor();
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  const search = page.getByRole('searchbox', { name: '搜索项目或服务', exact: true });
  await search.fill('没有这个样例项目');
  await page.getByText('没有匹配的项目', { exact: true }).waitFor();
  await search.fill('窄屏样例项目');
  await cards.first().waitFor();
  await search.fill('');
  await page.getByRole('combobox', { name: '项目排序', exact: true }).selectOption('recent');
  await page.getByRole('button', { name: '列表视图', exact: true }).click();
  await page.locator('.cds-project-inventory--list').waitFor();
  await page.getByRole('button', { name: '卡片视图', exact: true }).click();
  await page.getByRole('button', { name: '导入仓库', exact: true }).click();
  await page.getByRole('textbox', { name: 'Git 仓库 URL', exact: true }).waitFor();
  await page.getByRole('button', { name: '导入仓库', exact: true }).click();
  assertOk(await page.getByRole('button', { name: '新建项目', exact: true }).isVisible(), `${label}: 项目页新建入口缺失`);
  for (const view of ['列表视图', '卡片视图']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    await checkProjectSkeletonAlignment(page, `${label}:${view}`);
  }
  console.log(`PASS ${label}: 项目页头、筛选搜索、视图切换与导入入口`);
}

const projectCardsRequest = /\/api\/projects(?:\?view=cards)?$/;

async function checkProjectSkeletonAlignment(page, label, projectResult = resolveFixture('/api/projects')) {
  let release, releaseChunk;
  const gate = new Promise(resolve => { release = resolve; });
  const chunkGate = new Promise(resolve => { releaseChunk = resolve; });
  const pattern = projectCardsRequest;
  // Offline probes use the real Vite lazy module, so both code and data waiting states are measured.
  const chunkPattern = '**/src/pages/ProjectListPage.tsx*';
  const holdChunk = async route => { await chunkGate; await route.continue(); };
  const holdProjects = async route => {
    await gate;
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(projectResult) });
  };
  const geometry = () => page.evaluate(() => Object.fromEntries([
    '.cds-project-inventory-heading', '.cds-project-inventory-toolbar', '.cds-project-card',
    '.cds-project-services', '.cds-project-metrics', '.cds-project-card-footer',
  ].map(selector => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    return [selector, { y: rect.y, height: rect.height }];
  })));
  await page.route(pattern, holdProjects);
  await page.route(chunkPattern, holdChunk);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const fallback = page.getByRole('status', { name: '页面加载中', exact: true });
    await fallback.waitFor();
    await page.locator('[aria-label="加载项目列表"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const chunkLoading = await geometry();
    const expectedActions = projectResult.canManageProjects === false ? 0 : 1;
    assertOk(await page.locator('.cds-project-inventory-actions').count() === expectedActions, `${label}: 代码加载骨架的管理能力不匹配`);
    releaseChunk();
    await fallback.waitFor({ state: 'hidden' });
    await page.locator('[aria-label="加载项目列表"]').waitFor();
    const loading = await geometry();
    assertOk(await page.locator('.cds-project-inventory-actions').count() === expectedActions, `${label}: 数据加载骨架的管理能力不匹配`);
    const transform = await page.locator('.cds-main').evaluate(main => getComputedStyle(main).transform);
    assertOk(transform === 'none', `${label}: 骨架已显示后不应再次播放整页位移动画`, { transform });
    release();
    await page.locator('.cds-project-card[data-project-id]').first().waitFor();
    // content-visibility:auto initially reports its intrinsic placeholder; measure after paint.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const ready = await geometry();
    for (const [phase, sample] of [['chunk', chunkLoading], ['data', loading]]) {
      for (const [selector, rect] of Object.entries(sample)) {
        assertOk(Math.abs(rect.y - ready[selector].y) <= 1 && Math.abs(rect.height - ready[selector].height) <= 1,
          `${label}:${phase}: ${selector} 骨架与正文垂直错位`, { loading: rect, ready: ready[selector] });
      }
    }
    console.log(`PASS ${label}: 延迟代码与项目响应，骨架与正文各区纵向偏差不超过 1px`);
  } finally {
    releaseChunk(); release();
    await page.unroute(pattern, holdProjects);
    await page.unroute(chunkPattern, holdChunk);
  }
}

async function checkProjectEnvironmentRefresh(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let release;
  try {
    await installFixtures(context);
    let refresh = false, started;
    const requested = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const targets = [{ id: 'fixture-refresh-target', projectId: FIXTURE_PROJECT_ID, environment: 'production', isEnabled: true }];
    await context.route('**/api/releases/targets', async route => {
      if (refresh) {
        started(); await gate;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: '合成刷新失败' }) });
      } else await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ targets }) });
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/project-list`);
    const filter = page.getByRole('combobox', { name: '环境筛选', exact: true });
    await filter.locator('option[value="production"]').waitFor({ state: 'attached' });
    await filter.selectOption('production');
    const assertSnapshot = async () => {
      assertOk(await filter.inputValue() === 'production' && !await filter.isDisabled(), '刷新不能清空或禁用已加载的环境筛选');
      assertOk((await page.locator('.cds-project-environment').allTextContents()).join('').includes('production'), '刷新不能清空卡片已有环境名称');
    };
    await assertSnapshot(); refresh = true;
    await page.getByRole('button', { name: '刷新项目列表', exact: true }).click();
    await requested; await assertSnapshot(); release();
    await page.getByText('发布环境刷新失败，已保留上次结果，请稍后刷新重试', { exact: true }).waitFor();
    await assertSnapshot();
    console.log('PASS project-environment-refresh: 等待及失败均保留环境名称、筛选值和可用性');
  } finally { release?.(); await context.close(); }
}

async function checkNonOwnerProjectSkeleton(browser, ticketSso = false) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await installFixtures(context);
    const theme = ticketSso ? 'light' : 'dark';
    await context.addInitScript(value => localStorage.setItem('cds_theme', value), theme);
    const auth = resolveFixture('/api/auth/status');
    const projectResult = { ...resolveFixture('/api/projects'), canManageProjects: ticketSso };
    const label = ticketSso ? 'ticket-sso' : 'member';
    await context.route('**/api/auth/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...auth, mode: ticketSso ? 'sso' : auth.mode, user: { ...auth.user, isSystemOwner: false } }) }));
    await context.route(projectCardsRequest, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(projectResult) }));
    const page = await context.newPage(); await page.goto(`${baseUrl}/project-list`);
    await page.locator('.cds-project-card[data-project-id]').first().waitFor();
    assertOk(await page.locator('.cds-project-inventory-actions').count() === (ticketSso ? 1 : 0), `${label}: 项目管理操作必须匹配既有权限`);
    const heading = page.locator('.cds-project-inventory-heading');
    await heading.getByText('管理项目、分支环境与部署。', { exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [375, 640, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const metrics = await heading.evaluate(header => {
        const box = header.getBoundingClientRect();
        const title = header.querySelector('h1').getBoundingClientRect();
        const actions = header.querySelector('.cds-project-inventory-actions')?.getBoundingClientRect();
        const sub = header.querySelector('p').getBoundingClientRect();
        return {
          theme: document.documentElement.dataset.theme,
          width: sub.width, height: sub.height,
          below: sub.top >= Math.max(title.bottom, actions?.bottom ?? 0),
          full: Math.abs(sub.left - box.left) <= 1 && Math.abs(sub.right - box.right) <= 1,
          fits: box.left >= 0 && box.right <= window.innerWidth + 1,
        };
      });
      assertOk(metrics.theme === theme && metrics.width > 300 && metrics.height > 0 && metrics.below && metrics.full && metrics.fits,
        `${label}: ${width}px 项目副标题应在标题和操作下方独占整行`, metrics);
      console.log(`PASS ${label} ${theme} ${width}px 项目副标题宽 ${metrics.width}px`);
    }
    for (const view of ['列表视图', '卡片视图']) {
      await page.getByRole('button', { name: view, exact: true }).click();
      await checkProjectSkeletonAlignment(page, `${label}:${view}`, projectResult);
      assertOk(await page.locator('.cds-project-inventory--list').count() === (view === '列表视图' ? 1 : 0),
        `${label}: 刷新后应保留${view}`);
    }
    console.log(`PASS ${label}-project-skeleton: 代码、数据等待和正文管理能力一致且保持对齐`);
  } finally { await context.close(); }
}

async function checkProjectListContinuity(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await installFixtures(context);
    const seed = resolveFixture('/api/projects');
    const projects = Array.from({ length: 80 }, (_, i) => ({ ...seed.projects[0], id: `fixture-list-${i}`, slug: `fixture-list-${i}`, aliasName: undefined, name: `列表样例项目 ${i}`, paused: false }));
    await context.route(projectCardsRequest, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...seed, projects, canManageProjects: true }) }));
    const page = await context.newPage(); await page.goto(`${baseUrl}/project-list`);
    await page.locator('.cds-project-card[data-project-id]').first().waitFor();
    await page.getByRole('button', { name: '列表视图', exact: true }).click();
    await page.locator('.cds-project-inventory--list').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const height = async scroll => page.evaluate(async shouldScroll => {
      let node = document.querySelector('.cds-project-inventory--list');
      while (node && node !== document.body && (!/(auto|scroll)/.test(getComputedStyle(node).overflowY) || node.scrollHeight <= node.clientHeight + 1)) node = node.parentElement;
      const scroller = node && node !== document.body ? node : document.scrollingElement;
      if (shouldScroll) scroller.scrollTop = scroller.scrollHeight;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return scroller.scrollHeight;
    }, scroll);
    const before = await height(false), after = await height(true);
    assertOk(Math.abs(before - after) <= 1, '列表离屏行进入视口后不得改变滚动内容高度', { before, after });
    assertOk(await page.locator('.cds-project-inventory--list .cds-project-card').count() === 80, '连续列表必须保留全部样例项目');
    console.log(`PASS project-list-continuity: 80 行滚动前后高度 ${before}/${after}`);
  } finally { await context.close(); }
}

async function checkEmptyProjectEntry(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await installFixtures(context);
    await context.route(projectCardsRequest, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [], total: 0, canManageProjects: true }) }));
    const page = await context.newPage(); await page.goto(`${baseUrl}/project-list`);
    await page.getByText('还没有项目', { exact: true }).waitFor();
    await page.getByText(/点击页头“导入仓库”/).waitFor();
    await page.getByRole('button', { name: '导入仓库', exact: true }).click();
    await page.getByRole('textbox', { name: 'Git 仓库 URL', exact: true }).waitFor();
    console.log('PASS empty-project-entry: 首次项目提示对应可见入口，展开后可粘贴仓库地址');
  } finally { await context.close(); }
}

async function checkProjectReviewRegressions(browser) {
  await checkProjectEnvironmentRefresh(browser);
  await checkNonOwnerProjectSkeleton(browser);
  await checkNonOwnerProjectSkeleton(browser, true);
  await checkProjectListContinuity(browser);
  await checkEmptyProjectEntry(browser);
}

async function checkBranchErrorLayout(browser) {
  const shortError = '容器自动唤醒失败';
  const longError = Array.from({ length: 6 }, (_, i) =>
    `service-${i}: 容器 fixture-${'a'.repeat(100)} 自动唤醒失败（可能已被回收），请改用「重新部署」`,
  ).join('；');
  const list = resolveFixture('/api/branches');
  const evidenceDir = process.env.CDS_BRANCH_ERROR_EVIDENCE;
  if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
  for (const [width, theme] of [[1920, 'light'], [390, 'dark']]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    try {
      await context.addInitScript((value) => localStorage.setItem('cds_theme', value), theme);
      await installFixtures(context);
      const page = await context.newPage();
      page.on('pageerror', (error) => { throw error; });
      let errorMessage = shortError;
      await page.route((url) => url.pathname === '/api/branches/fixture-branch-beta/failure-diagnosis',
        (route) => route.fulfill({ json: { failedServices: [] } }));
      await page.route((url) => url.pathname === '/api/branches', (route) => route.fulfill({ json: {
        ...list,
        branches: list.branches.map((branch) => branch.id === 'fixture-branch-beta'
          ? { ...branch, status: 'error', errorMessage }
          : branch),
      } }));
      const card = page.locator('[data-branch-card-id="fixture-branch-beta"]');
      const neighbor = page.locator('[data-branch-card-id="fixture-branch-alpha"]');
      const openList = async () => {
        await page.goto(`${baseUrl}/branches/${FIXTURE_PROJECT_ID}`);
        const summary = card.getByText(errorMessage, { exact: true });
        await summary.waitFor();
        await page.evaluate(() => document.fonts.ready);
        return summary;
      };
      await openList();
      const shortCardHeight = await card.evaluate((el) => el.offsetHeight);
      const shortNeighborHeight = await neighbor.evaluate((el) => el.offsetHeight);

      errorMessage = longError;
      const summary = await openList();
      const layout = await summary.evaluate((el) => ({
        height: el.clientHeight,
        scrollHeight: el.scrollHeight,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight),
        cardHeight: el.closest('article').offsetHeight,
        nativeTooltip: Boolean(el.closest('[title]')),
        fitsWidth: el.scrollWidth <= el.clientWidth + 1,
      }));
      const label = `${width}px ${theme}`;
      assertOk(layout.height <= 2 * layout.lineHeight + 1 && layout.scrollHeight > layout.height && layout.fitsWidth,
        `${label}: 长错误摘要应截在两行以内且无横向溢出`, layout);
      assertOk(layout.cardHeight <= shortCardHeight + layout.lineHeight + 1
        && await neighbor.evaluate((el) => el.offsetHeight) <= shortNeighborHeight + layout.lineHeight + 1,
        `${label}: 长错误最多比单行摘要多占一行高度`, { shortCardHeight, shortNeighborHeight, ...layout });
      assertOk(!layout.nativeTooltip, `${label}: 长错误原文不应生成原生悬浮提示`);

      const logs = card.getByRole('button', { name: '查看 feature/beta 的部署日志' });
      const redeploy = card.getByRole('button', { name: '重新部署 feature/beta' });
      assertOk(await logs.isVisible() && await redeploy.isVisible(), `${label}: 异常卡操作仍可见`);
      if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/branch-error-${width}-${theme}.png` });
      await logs.click();
      const detail = page.getByRole('dialog', { name: '分支详情' });
      const reason = detail.getByText(longError, { exact: true });
      await reason.waitFor();
      assertOk(await reason.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${label}: 完整原因在详情中可换行阅读`);
      // 错误原文来自卡片数据，可能先于异步日志就绪。等到所选分支的记录实际显示再关闭。
      await detail.getByRole('button', { name: '系统日志', exact: true }).click();
      const event = detail.getByText('已创建 feature/beta 预览分支', { exact: true });
      await event.waitFor({ state: 'visible' });
      assertOk(await event.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${label}: 系统日志在详情中可换行阅读`);
      console.log(`PASS ${label}: 长错误卡高 ${shortCardHeight} → ${layout.cardHeight}px，详情可读完整原因与分支系统日志`);
    } finally {
      await context.close();
    }
  }
}

async function main() {
  // 沙箱/CI 里 Playwright 自带的浏览器版本未必与镜像预装的一致，允许显式指定。
  const executablePath = process.env.CDS_CHROMIUM_PATH || undefined;
  const only = process.env.CDS_SMOKE_ONLY || '';
  // 生产代理注入的徽标不经过 Vite；单独运行真实 IIFE/CSS，不能拿宿主页布局代替。
  if (OFFLINE && !only) execFileSync(process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./widget-mobile-status-fixture.ts', import.meta.url))],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit' });
  let devServer = null;
  if (OFFLINE) {
    devServer = await startViteDevServer();
    baseUrl = devServer.url;
    console.log(`离线模式：前端起在 ${baseUrl}，/api/* 走合成数据`);
  }
  // 浏览器起不来（缺二进制、缺依赖）时，上面那个 dev server 也必须被收掉，
  // 否则端口一直被占——它是 strictPort，下一次跑会直接起不来（Codex P2）。
  let browser = null;
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'], executablePath });
    if (only === 'layout-visibility') {
      assertOk(OFFLINE, '原生折叠测量控制仅在离线合成环境运行');
      await checkNativeDetailsVisibility(browser);
    } else if (only === 'project-inventory') {
      assertOk(OFFLINE, '项目页失败回归只在离线合成环境运行');
      await checkProjectReviewRegressions(browser);
    } else if (only === 'branch-error-layout') {
      assertOk(OFFLINE, '分支卡片长错误回归仅在离线合成环境运行');
      await checkBranchErrorLayout(browser);
    } else if (only === 'instance-outage') {
      assertOk(OFFLINE, '断线回归仅在离线合成环境运行，不向实际服务注入断线');
      for (const mobile of [true, false]) for (const pinned of [true, false]) await checkInstanceOutage(browser, mobile, pinned);
    } else {
    if (OFFLINE && !only) {
      await checkNativeDetailsVisibility(browser);
      await checkProjectReviewRegressions(browser);
      await checkBranchErrorLayout(browser);
    }
    if (only !== 'task-schedule') {
      const probe = await browser.newPage();
      const project = await getFirstProject(probe);
      await probe.close();
      for (const viewport of viewports) {
        await runViewport(browser, project, viewport);
      }
    }
    if (OFFLINE) await checkMobileNavigationWhileChunkLoads(browser);
    for (const viewport of TASK_SCHEDULE_VIEWPORTS) {
      await checkTaskScheduleAction(browser, viewport);
    }
    if (OFFLINE && !only) for (const mobile of [true, false]) for (const pinned of [true, false]) await checkInstanceOutage(browser, mobile, pinned);
    }
  } finally {
    if (browser) await browser.close();
    if (devServer) devServer.stop();
  }

  if (OFFLINE && unregisteredPaths.size > 0) {
    const list = [...unregisteredPaths].sort();
    throw new Error(
      `${list.length} 条 API 路径没有登记 fixture，页面拿到的是空对象——量到的布局可能是空态而非真实内容。`
      + `请在 scripts/fixtures/mobile-layout-fixtures.mjs 里给它们登记数据，`
      + `或在 INTENTIONALLY_EMPTY 里声明「这里就该空」：\n  ${list.join('\n  ')}`,
    );
  }
}

main().catch(async (err) => {
  console.error(`FAIL ${err.message}`);
  process.exit(1);
});
