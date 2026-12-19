import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { QcAttachment } from '../../prd-admin/src/pages/quick-creation-agent/types';

// 只模拟 MAP 业务接口，保留 CDS 预览工具自身的状态流和真实布局。
const mapApi = (url: URL) => url.pathname.startsWith('/api/');

// 布局与阅读回归使用静止背景；动态画布单独由三档演示用例验证。
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: 'reduce' }); });

test('代码视频播放器用空格暂停和继续，焦点在字幕按钮时保持按钮行为', async ({ page }) => {
  const source = await readFile(new URL('../../prd-api/src/PrdAgent.Api/Services/QuickCreationBrowserPlayback.cs', import.meta.url), 'utf8');
  const sandbox = source.split('private const string Sandbox = """')[1].split('""";')[0];
  const code = Buffer.from('export async function prepare(){} export async function renderFrame(){}').toString('base64');
  const controls = `<script>
    let paused = true;
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', { get: () => paused });
    HTMLMediaElement.prototype.play = async function () { paused = false; this.dispatchEvent(new Event('play')); };
    HTMLMediaElement.prototype.pause = function () { paused = true; this.dispatchEvent(new Event('pause')); };
  </script>`;
  const film = sandbox.replace('__MAP_FILM_COVER__', 'hidden')
    .replace('__MAP_CAPTURE_ONLY__', 'false')
    .replace('__MAP_USE_SELECTED_COVER__', 'false')
    .replace('__MAP_SUPPRESS_CAPTION_OVERLAY__', 'false')
    .replace('__MAP_FILM_DATA__', JSON.stringify({
      durationSec: 18, width: 1920, height: 1080, scenes: [{ code, durationSec: 18 }],
      captions: [{ fromSec: 0, toSec: 18, text: '测试字幕' }], aac: '', opus: '',
    })).replace('<script type="module">', `${controls}<script type="module">`);
  expect(film).not.toMatch(/__MAP_[A-Z_]+__/);
  await page.setContent('<iframe title="播放器" sandbox="allow-scripts"></iframe>');
  await page.locator('iframe').evaluate((iframe: HTMLIFrameElement, html) => { iframe.srcdoc = html; }, film);
  const player = page.frameLocator('iframe');
  const audio = player.locator('audio');
  const paused = () => audio.evaluate((element: HTMLAudioElement) => element.paused);
  await player.locator('#play-film').click();
  await expect.poll(paused).toBe(false);
  await page.keyboard.press('Space');
  await expect.poll(paused).toBe(true);
  await page.keyboard.press('Space');
  await expect.poll(paused).toBe(false);
  const captions = player.getByRole('button', { name: '字幕' });
  await expect(captions).toHaveAttribute('aria-pressed', 'true');
  await captions.focus();
  await page.keyboard.press('Space');
  await expect(captions).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(paused).toBe(false);
});

for (const surface of ['网页托管', '原分享链接']) {
  test(`旧代码视频等待新版播放器：${surface}`, async ({ page }) => {
    const site = { id: 'retained-code-film', title: '已保存的代码视频', siteUrl: 'https://hosting.example/retained-code-film/index.html',
      entryFile: 'index.html', contentShape: 'self-contained-html', sourceType: 'quick-creation', isCodeVideo: true,
      ownerUserId: 'hosting-video-qa', coverImageUrl: '/qa-code-film-cover.webp', files: [], tags: [], totalSize: 1024, askEnabled: false,
      createdAt: '2026-11-30T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z' };
    await page.addInitScript(() => {
      if (window.top !== window) return;
      localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
        isAuthenticated: true, user: { userId: 'hosting-video-qa', username: 'hosting-video-qa', role: 'ADMIN' },
        token: 'hosting-video-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
        menuCatalog: [], menuCatalogLoaded: true,
      }, version: 0 }));
    });
    let finishContent!: () => void;
    const contentGate = new Promise<void>(resolve => { finishContent = resolve; });
    await page.route('**/qa-code-film-cover.webp', route => route.fulfill({
      contentType: 'image/webp', path: '../prd-admin/public/avatars/nohead.webp',
    }));
    let oldPlayerRequests = 0;
    await page.context().route(site.siteUrl, route => {
      oldPlayerRequests++;
      return route.fulfill({ contentType: 'text/html', body: '<h1>旧播放器</h1>' });
    });
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let data: unknown = { items: [], folders: [], tags: [], teams: [], total: 0 };
      if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
      if (path === '/api/web-pages/shares/view/qa-retained-video') data = { title: site.title, shareType: 'single', sites: [site] };
      if (path === '/api/web-pages') data = { items: [site], total: 1 };
      if (path === `/api/web-pages/${site.id}`) data = site;
      if (path === `/api/web-pages/${site.id}/revisions`) data = [];
      if (path === `/api/web-pages/${site.id}/content` || path === '/api/web-pages/shares/view/qa-retained-video/content') {
        await contentGate;
        data = { siteId: site.id, title: site.title, contentType: 'text/html', html: '<!doctype html><h1>新版播放器</h1>' };
      }
      await route.fulfill({ json: { success: true, data, error: null } });
    });
    try {
      const hosting = surface === '网页托管';
      await page.goto(hosting ? `/web-pages?openSite=${site.id}` : '/s/wp/qa-retained-video');
      const reader = hosting ? page.getByRole('dialog', { name: site.title, exact: true }) : page;
      const cover = reader.locator('[data-film-start]');
      const poster = cover.getByRole('img', { name: site.title + ' 封面', exact: true });
      await expect(poster).toBeVisible();
      await expect.poll(() => poster.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      const start = cover.getByRole('button', { name: '播放', exact: true });
      await expect(start).toBeEnabled();
      const hint = cover.getByRole('status').filter({ hasText: '正在准备影片' });
      await expect(hint).toHaveCount(0);
      if (hosting) {
        await expect(hint).toHaveText('正在准备影片，就绪后自动打开', { timeout: 8_000 });
      } else {
        await start.click();
        await cover.getByRole('button', { name: '取消播放', exact: true }).click();
        await expect(start).toHaveAttribute('aria-pressed', 'false');
      }
      const player = reader.locator(`iframe[title="${site.title}"]`);
      await expect(player).toHaveCount(0);
      finishContent();
      await expect(player.contentFrame().getByRole('heading', { name: '新版播放器' })).toBeVisible();
      await expect(player).not.toHaveAttribute('src', site.siteUrl);
      await expect(cover).toHaveCount(0);
      expect(oldPlayerRequests).toBe(0);
    } finally {
      finishContent();
    }
  });
}

test('网页托管生成入口与 V10 手机输入框', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'hosting-v8-qa', username: 'hosting-v8-qa', role: 'ADMIN' },
      token: 'hosting-v8-qa-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
      menuCatalog: [], menuCatalogLoaded: true,
    }, version: 0 }));
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: class {
      onresult?: (event: unknown) => void;
      onend?: () => void;
      start() {
        queueMicrotask(() => this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '使用温和的配色' } }] }));
      }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    } });
  });
  const base = '/api/quick-creation';
  const runId = 'b'.repeat(32);
  let trialReady = false;
  let completed = false;
  let hostingSaved = false;
  let hostingRequests = 0;
  let shareCreated = false;
  let approvals = 0;
  const hostedSiteId = 'finished-code-video';
  const share = { id: 'code-video-share', token: 'code-video-share', siteId: hostedSiteId, siteIds: [hostedSiteId],
    shareType: 'single', visibility: 'logged-in', viewCount: 0, isRevoked: false,
    expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString() };
  await page.route(mapApi, async route => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [], fragments: [] };
    if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
    if (path === `${base}/templates`) data = {
      items: [{ id: 'sketchnote', name: '视觉笔记', nameEn: 'Sketchnote', categoryId: 'presentation', line: '纸面笔记' }],
      categories: [{ id: 'presentation', name: '知识讲解' }],
      source: { name: 'Lemo-Opuscar by Lemomo (LemoLab)', url: 'https://example.invalid/', posterLicense: 'CC BY 4.0' },
    };
    if (path === `${base}/works`) data = { items: [{
      runId, title: '测试中的影片', kind: 'video', templateId: 'sketchnote', status: 'running',
      publishStatus: 'none', summary: '生成中', updatedAt: '2026-11-29T01:00:00Z',
    }] };
    if (path === `${base}/runs/${runId}` || path === `${base}/runs/${runId}/publish`) {
      if (path.endsWith('/publish')) {
        expect(route.request().method()).toBe('POST');
        hostingRequests++;
        hostingSaved = true;
      }
      data = {
      id: runId, kind: 'video', title: '测试中的影片', templateId: 'sketchnote', status: completed ? 'done' : trialReady ? 'trial-ready' : 'running',
      trial: !completed && trialReady ? { status: 'ready', seconds: 28, restScenes: 4 } : undefined,
      videoHome: completed ? { at: '2026-11-29T01:00:00Z' } : undefined,
      ask: '用户确认的分镜：\n' + '画面与旁白的完整分镜内容。\n'.repeat(40),
      briefUserRequests: '为新同事做培训视频', attachments: [], elapsedSec: trialReady ? 0 : 132, remainSec: 480, publish: hostingSaved ? { status: 'done', siteId: hostedSiteId } : { status: 'none' },
      bundleUrl: completed ? `${base}/runs/${runId}/film-bundle` : undefined,
      stages: [{ key: 'composing-page', status: 'running', progress: 42, label: 'OpenDesign 正在创作视频 · 已调用模型 7 次' }],
      };
    }
    if (path === '/api/web-pages/shares') data = { items: shareCreated ? [share] : [] };
    if (path === '/api/web-pages/private-sources') data = { items: [], requiresConfirmation: false };
    if (path === '/api/web-pages/share') {
      expect(route.request().postDataJSON()).toMatchObject({ siteId: hostedSiteId, visibility: 'logged-in', expiresInDays: 7 });
      shareCreated = true;
      data = { ...share, shareUrl: '/s/wp/code-video-share' };
    }
    if (path === `${base}/runs/${runId}/trial/approve`) {
      const error = ++approvals === 1
        ? { code: 'FILM_CHECKPOINT_UNAVAILABLE', message: '试看仍可播放，暂时取不到续做素材。请稍后再试' }
        : { code: 'FILM_CHECKPOINT_NOT_RETAINED', message: '续做素材已不在，原试看仍可播放。请回到创作页检查稿件' };
      return route.fulfill({ status: 409, json: { success: false, error } });
    }
    if (path === `${base}/attachments/knowledge`) data = {
      id: 'a'.repeat(32), name: '需求评审的三个习惯.md', kind: 'kb', status: 'ready', meta: '示例稿件', chars: 1840,
    } satisfies QcAttachment;
    if (path === `${base}/estimate`) {
      const { attachmentIds } = route.request().postDataJSON() as { attachmentIds: string[] };
      data = attachmentIds.length ? {
        choice: 'auto', targetSec: 180, autoSec: 180, fullSec: 438, chars: 1840, scenes: 13,
        generateMin: [35, 54], basis: '稿件 1,840 字，全文照念约 7 分钟；自动取约 3 分钟讲重点',
        trialDefault: true, trialMin: [4, 8],
      } : {
        choice: 'auto', targetSec: 60, autoSec: 60, fullSec: null, chars: null, scenes: 4,
        generateMin: [25, 38], basis: '内容来自对话；自动取约 1 分钟', trialDefault: false, trialMin: [3, 6],
      };
    }
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto('/web-pages');
  const workspace = page.locator('[data-tour-id="webpages-root"]');
  // 左栏：最上面是空间切换，下面是「资产库 | 合集」；分享是资产库里的一个筛选，不再是顶部切换栏
  const rail = workspace.locator('[data-tour-id="webpages-library-rail"]');
  const sections = rail.getByRole('group', { name: '资产库或合集' });
  await expect(workspace.getByRole('group', { name: '工作区' })).toHaveCount(0);
  await expect(workspace).toHaveAttribute('data-workspace-tab', 'library');
  await rail.getByRole('group', { name: '网页筛选' }).getByRole('button', { name: /^分享中/ }).click();
  await expect(workspace).toHaveAttribute('data-workspace-tab', 'shares');
  await expect(sections.getByRole('button', { name: '资产库', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await sections.getByRole('button', { name: '合集', exact: true }).click();
  await expect(workspace).toHaveAttribute('data-workspace-tab', 'collections');
  await expect(workspace.getByRole('region', { name: '我的合集' })).toBeVisible();
  await sections.getByRole('button', { name: '资产库', exact: true }).click();
  await expect(workspace).toHaveAttribute('data-workspace-tab', 'library');
  const toolbar = page.locator('.web-hosting-toolbar-actions');
  await expect(toolbar.getByRole('button', { name: '合集', exact: true })).toHaveCount(0);
  // 生成、上传、按模版新建文档与生成设置都收进顶栏唯一的「新建」菜单
  const newMenu = toolbar.locator('[data-tour-id="webpages-new-menu"]');
  await expect(newMenu, '教程锚在常驻的「新建」按钮上').toBeVisible();
  await expect(toolbar.getByRole('button', { name: '上传网页', exact: true })).toHaveCount(0);
  await newMenu.click();
  const menu = page.getByRole('menu', { name: '新建' });
  await expect(menu.getByRole('menuitem')).toHaveText(['AI 生成网页或视频', '上传网页', '按模版新建文档', '生成设置']);
  await testInfo.attach('网页托管新建菜单', { body: await page.screenshot(), contentType: 'image/png' });
  const desktopGenerate = menu.getByRole('menuitem', { name: 'AI 生成网页或视频' });
  await expect(desktopGenerate).toHaveAttribute('data-tour-id', 'webpages-generate-primary');
  await desktopGenerate.click();
  await expect(page.locator('[data-qc-ready=compose]')).toHaveAttribute('data-output', 'web');
  const landing = page.locator('[data-qc=landing]');
  await expect(landing.locator('img.qc-landing-background')).toHaveCount(0);
  await expect(landing).toHaveCSS('background-image', 'none');
  await expect(landing.getByRole('textbox', { name: '发给快速创作', exact: true })).toBeInViewport();
  const starters = landing.locator('[data-qc=starter]');
  await expect(starters).toHaveCount(3);
  await starters.first().focus();
  expect(await starters.first().evaluate(el => {
    const row = el.parentElement!;
    const style = getComputedStyle(row);
    return style.overflowX === 'visible' && style.overflowY === 'visible';
  })).toBe(true);
  await expect(page.getByRole('heading', { name: '把一份文档，变成视频或网页' })).toBeInViewport();
  await testInfo.attach('快速创作首页', { body: await page.screenshot(), contentType: 'image/png' });
  await page.getByRole('button', { name: '返回网页托管', exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileGenerate = page.getByRole('button', { name: '生成', exact: true });
  await expect(mobileGenerate, '视频小技巧的手机生成按钮需要保留锚点').toHaveAttribute('data-tour-id', 'webpages-mobile-generate');
  await mobileGenerate.click();
  await expect(page.locator('[data-qc-ready=compose]')).toHaveAttribute('data-output', 'web');
  await expect(landing).toHaveCSS('background-image', 'none');
  await expect(landing).toBeInViewport();
  await expect(page.getByRole('button', { name: '返回网页托管', exact: true })).toHaveCount(1);
  await expect(landing.getByRole('button', { name: '从知识库选', exact: true })).toBeInViewport();
  await expect(landing.locator('[data-qc=style-chip]')).toBeInViewport();
  await expect.poll(() => landing.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  const tools = page.locator('[data-qc=composer-tools]');
  await expect(tools.getByRole('button')).toHaveCount(5);
  const submit = tools.locator('[data-qc=submit]');
  const send = tools.locator('[data-qc=brief-send]');
  const input = page.getByRole('textbox', { name: '发给快速创作', exact: true });
  await expect(page.getByRole('region', { name: '预览' })).toHaveCount(0);
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAttribute('title', /添加一份稿件/);
  await expect(send).toHaveCount(0);
  await expect(page.locator('[data-qc=block-reason]')).toHaveCount(0);
  await input.fill('我想做一个培训短片');
  await expect(send).toBeEnabled();
  await expect(submit).toHaveCount(0);
  await input.clear();
  await tools.locator('[data-qc=composer-plus]').click();
  const plus = page.locator('[data-qc=plus-menu]');
  await expect(plus.getByRole('button')).toHaveText(['上传稿件或图片', '从知识库选择', '用示例稿件试一下']);
  await testInfo.attach('手机添加资料', { body: await page.screenshot(), contentType: 'image/png' });
  await plus.getByRole('button', { name: '从知识库选择' }).click();
  const docs = page.getByRole('dialog', { name: '从知识库选择' });
  await expect(docs).toBeVisible();
  await expect(docs.getByRole('button', { name: '放入', exact: true })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(docs).toBeHidden();
  await tools.locator('[data-qc=composer-plus]').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    plus.getByRole('button', { name: '上传稿件或图片' }).click(),
  ]);
  expect(chooser.isMultiple()).toBe(true);
  const outputChip = tools.locator('[data-qc=output-chip]');
  const styleChip = tools.locator('[data-qc=style-chip]');
  await outputChip.click();
  const outputMenu = page.locator('[data-qc=output-popover]');
  const output = outputMenu.getByRole('group', { name: '选择产出' });
  await expect(output).toBeVisible();
  // 时长面板滚动到底时，背景作品仍留在原位。
  await expect(outputMenu).toHaveCSS('overscroll-behavior-y', 'contain');
  await testInfo.attach('手机切换产出和风格', { body: await page.screenshot(), contentType: 'image/png' });
  await output.getByRole('button', { name: '视频', exact: true }).click();
  await expect(outputChip).toHaveAttribute('data-output', 'video');
  await expect(styleChip).toHaveAttribute('aria-label', /视觉笔记/);
  await page.keyboard.press('Escape');
  await expect(landing).toHaveCSS('overflow-y', 'auto');
  await expect(outputChip).toBeFocused();
  await expect(outputMenu).toBeHidden();
  await page.locator('[data-qc=sample-doc]').click();
  await expect(outputChip).toContainText('3 分钟');
  await expect(styleChip).toHaveAttribute('aria-label', /视觉笔记/);
  await expect(tools.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
  await expect(tools.locator('[data-qc=brief-send]')).toHaveCount(0);
  await tools.getByRole('button', { name: '语音输入', exact: true }).click();
  await expect(input).toHaveValue('使用温和的配色');
  await expect(submit).toBeEnabled();
  await expect(send).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  const worksLink = page.locator('[data-qc=works-link]');
  expect(await worksLink.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await worksLink.click();
  const recent = page.locator('[data-qc=recent-works]');
  await expect(recent).toBeInViewport();
  const tabs = recent.getByRole('tab');
  await expect(tabs).toHaveCount(2);
  expect(await tabs.evaluateAll(nodes => nodes.every(n => n.getBoundingClientRect().height >= 44))).toBe(true);
  const work = page.locator(`[data-work="${runId}"]`);
  await expect(work).toContainText('生成中');
  await work.click();
  await expect(page.locator('[data-qc=stage-title]')).toHaveText('正在创作');
  await expect(page.getByRole('progressbar', { name: '总进度' })).toHaveAttribute('aria-valuenow', '42');
  const requests = page.locator('[data-qc=brief-run-requests]');
  const scriptText = page.getByText(/用户确认的分镜/);
  await expect(requests).toBeVisible();
  await expect(scriptText).toBeHidden();
  await expect(page.getByRole('progressbar', { name: '总进度' })).toBeInViewport();
  await requests.getByText('创作要求', { exact: true }).click();
  await expect(scriptText).toBeVisible();
  await expect.poll(() => scriptText.evaluate(node => {
    const panel = node.parentElement!;
    return panel.clientHeight <= 128 && panel.scrollHeight > panel.clientHeight;
  })).toBe(true);
  await requests.getByText('创作要求', { exact: true }).click();
  await expect(scriptText).toBeHidden();
  await expect(page.getByText(/已调用模型 7 次/)).toBeHidden();
  await page.locator('[data-qc=process-toggle]').click();
  await expect(page.getByText(/已调用模型 7 次/)).toBeVisible();
  await testInfo.attach('手机任务进展', { body: await page.screenshot(), contentType: 'image/png' });

  const taskUrl = page.url();
  await page.getByRole('button', { name: '返回快速创作首页', exact: true }).click();
  await expect(page).toHaveURL(/\/quick-creation-agent\?from=web-pages$/);
  await expect(page.locator('[data-qc-ready=compose]')).toBeVisible();
  await page.goto(taskUrl);
  await expect(page.locator('[data-qc=stage-title]')).toHaveText('正在创作');
  await expect(landing).toHaveCount(0);
  await expect(page.locator('img.qc-landing-background')).toHaveCount(0);

  trialReady = true;
  await page.reload();
  const trial = page.locator('[data-qc=trial-ready]');
  await expect(trial).toBeVisible();
  await expect(page.locator('[data-qc=sent-attachments]')).toHaveCount(0);
  await expect(page.locator('[data-qc=run-progress]')).not.toContainText('用时 0 秒');
  await trial.getByRole('button', { name: '满意，继续做完' }).click();
  await expect(trial.getByRole('alert')).toContainText('暂时取不到续做素材');
  await trial.getByRole('button', { name: '重试续做' }).click();
  await expect(trial.getByRole('alert')).toContainText('续做素材已不在');
  await expect(trial.getByRole('button', { name: '重试续做' })).toHaveCount(0);
  await expect(trial.getByRole('button', { name: '回去添加原稿' })).toBeEnabled();
  expect(approvals).toBe(2);

  completed = true;
  await page.reload();
  const shareCard = page.getByRole('region', { name: '分享', exact: true });
  await expect(shareCard.getByRole('button', { name: '生成链接并复制' })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认发布到作品广场' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '在作品广场查看' })).toBeVisible();
  expect(hostingRequests).toBe(1);
  expect(shareCreated).toBe(false);
  await shareCard.getByRole('button', { name: '生成链接并复制' }).click();
  await expect(shareCard.getByRole('textbox', { name: '分享链接' })).toHaveValue(/\/s\/wp\/code-video-share$/);
  await expect(shareCard.getByRole('button', { name: /谁能打开/ })).toContainText('登录的人');
  await expect(shareCard.getByRole('button', { name: '撤销这条链接' })).toBeVisible();
  await page.reload();
  await expect(shareCard.getByRole('textbox', { name: '分享链接' })).toHaveValue(/\/s\/wp\/code-video-share$/);
  expect(hostingRequests).toBe(1);

  // 切回输入区时，不能只露出正文而把模板名称留在屏外。这里不主动滚动输入框。
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/quick-creation-agent?webdev=lesson');
  const lessonInput = landing.getByRole('textbox', { name: '发给快速创作' });
  const lessonGoal = '给新同事讲解一次慢请求，先让大家猜原因，再展示每一步的证据。'.repeat(4);
  await lessonInput.fill(lessonGoal);
  for (const name of ['决策工作坊', '案例推演']) {
    await landing.getByRole('button', { name: `使用${name}模板` }).click();
    await expect(landing.getByRole('button', { name: `移除${name}模板` })).toBeInViewport({ ratio: 0.99 });
    await expect(lessonInput).toHaveValue(lessonGoal);
    await expect(lessonInput).not.toBeFocused();
    await expect(landing.getByRole('button', { name: '选教材' })).toBeInViewport({ ratio: 0.99 });
    await expect(landing.locator('[data-qc=submit]')).toBeInViewport({ ratio: 0.99 });
    await expect(landing.locator('[data-qc=submit]')).toBeDisabled();
  }
});

for (const resume of ['点重试', '读回已保存回复']) {
  test(`快速创作${resume}后继续到分镜确认`, async ({ page }) => {
    const briefId = 'a'.repeat(32);
    const base = '/api/quick-creation';
    const briefPath = `${base}/brief/${briefId}`;
    const brief = {
      id: briefId, revision: 1, kind: 'video', styleId: 'sketchnote', busy: false,
      attachments: [], messages: [] as Array<{ id: string; role: string; text: string; startsProduction?: boolean }>,
      script: [] as Array<{ index: number; visual: string; narration: string }>,
      brief: { ready: true, title: '需求评审', fields: [], missing: [], summary: ['视频', '需求评审', '视觉笔记'] },
    };
    const turns: Array<{ mode: string; turnId: string; context: { revision: number } }> = [];
    let runRequests = 0;
    let releaseReply!: () => void;
    const allowReply = new Promise<void>(resolve => { releaseReply = resolve; });
    await page.addInitScript(() => {
      localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
        isAuthenticated: true, user: { userId: 'brief-qa', username: 'brief-qa', role: 'ADMIN' },
        token: 'brief-qa-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
        menuCatalog: [], menuCatalogLoaded: true,
      }, version: 0 }));
    });
    await page.route(mapApi, async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [], fragments: [] };
      if (pathname === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
      if (pathname === `${base}/templates`) data = {
        items: [{ id: 'sketchnote', name: '视觉笔记', nameEn: 'Sketchnote', categoryId: 'presentation', line: '纸面笔记' }],
        categories: [{ id: 'presentation', name: '知识讲解' }],
        source: { name: 'Lemo-Opuscar by Lemomo (LemoLab)', url: 'https://example.invalid/', posterLicense: 'CC BY 4.0' },
      };
      if (pathname === briefPath) data = brief;
      if (pathname === `${base}/runs` && request.method() === 'POST') runRequests++;
      if (pathname === `${briefPath}/messages`) {
        const turn = request.postDataJSON() as (typeof turns)[number];
        turns.push(turn);
        if (turns.length === 1) await allowReply;
        const respond = (event: string, payload: object) => route.fulfill({ contentType: 'text/event-stream',
          body: `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n` });
        if (resume === '点重试' && turns.length === 1) {
          await respond('error', { message: '这次没有收到回复，请重试' });
          return;
        }
        brief.revision++;
        if (turn.mode === 'message') {
          brief.messages.push({ id: turn.turnId + '-reply', role: 'agent', text: '正在准备分镜', startsProduction: true });
          if (resume === '读回已保存回复') {
            await respond('phase', { message: '正在理解创作要求' });
            return;
          }
        } else {
          brief.script = [{ index: 1, visual: '纸面上出现标题', narration: '先读目标' }];
        }
        await respond('session', { session: brief, start: turn.mode === 'message' });
        return;
      }
      await route.fulfill({ json: { success: true, data, error: null } });
    });

    await page.goto(`/quick-creation-agent?from=web-pages&brief=${briefId}`);
    const composerStatus = page.locator('[data-qc=composer-status]');
    await expect(composerStatus).toContainText('简报已就绪');
    await expect(composerStatus).not.toContainText('0/0');
    await expect(composerStatus).toContainText('可以生成分镜');
    const briefPill = composerStatus.getByRole('button', { name: '查看创作简报，已就绪' });
    await briefPill.click();
    const briefPopover = page.locator('[data-qc=brief-popover]');
    const summary = briefPopover.getByText('视频 · 需求评审 · 视觉笔记', { exact: true });
    await expect(summary).toBeInViewport({ ratio: 0.99 });
    await summary.hover();
    await expect(briefPopover).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(briefPopover).toBeHidden();
    const primaryAction = page.locator('[data-qc=submit]');
    await expect(primaryAction).toHaveText('生成分镜');
    await expect(primaryAction).toBeEnabled();
    await expect(primaryAction).toBeInViewport();
    await page.getByRole('textbox', { name: '发给快速创作', exact: true }).fill('可以开始了');
    await page.getByRole('button', { name: '发给快速创作', exact: true }).click();
    try {
      await expect(composerStatus).toContainText('正在整理创作简报', { timeout: 2000 });
      await expect(primaryAction).toBeDisabled();
    } finally {
      releaseReply();
    }
    if (resume === '点重试') {
      await expect(page.locator('#qc-composer-status')).toHaveText('这次没有收到回复，请重试');
      await expect(primaryAction).toBeDisabled();
      await composerStatus.getByRole('button', { name: '重试', exact: true }).click();
    }
    await expect(composerStatus).toContainText('分镜已就绪');
    await expect(page.locator('[data-qc=script-confirm]')).toBeEnabled();
    await expect(primaryAction).toHaveText('生成视频');
    await expect(primaryAction).toBeEnabled();
    if (resume === '点重试') expect(turns[1]).toEqual(turns[0]);
    expect(turns.at(-1)).toMatchObject({ mode: 'script', context: { revision: 2 } });
    expect(turns.filter(turn => turn.mode === 'script')).toHaveLength(1);
    expect(runRequests).toBe(0);
  });
}

test('右侧快捷面板「上传并分享」直接提交 ZIP，收起后只剩展开按钮；上传窗口遇到多个网页时先看预览再选首页', async ({ page }) => {
  const { ZipWriter, TextReader, Uint8ArrayWriter } = createRequire(new URL('../../prd-admin/package.json', import.meta.url))('@zip.js/zip.js');
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await zip.add('bundle/compare.html', new TextReader('<title>三种对比</title><link rel="stylesheet" href="css/a.css"><h1 id="compare">对比</h1>'));
  await zip.add('bundle/pages/detail.html', new TextReader('<title>详情页</title><h1>详情</h1>'));
  await zip.add('bundle/run.sh', new TextReader('echo sample'));
  await zip.add('bundle/scan.html', new TextReader('<title>扫描报告</title><h1>报告</h1>'));
  await zip.add('bundle/css/a.css', new TextReader('h1{color:rgb(1,2,3)}'));
  const buffer = Buffer.from(await zip.close());
  // Simulate a legacy ZIP with backslashes in both its local header and its central directory.
  const pathWithSlash = 'bundle/pages/detail.html';
  for (let index = buffer.indexOf(pathWithSlash); index !== -1; index = buffer.indexOf(pathWithSlash, index + pathWithSlash.length)) {
    buffer.write('bundle\\pages\\detail.html', index);
  }
  let uploadBody: string | null = null;
  let resumeRequests = 0;
  let finishResume!: () => void;
  const resumeResponse = new Promise<void>(resolve => { finishResume = resolve; });
  const manualSite = { id: 'manual', title: 'scan', entryFile: 'map-file.html', visibility: 'private', files: [] };
  await page.addInitScript(() => {
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'zip-qa', username: 'zip-qa', role: 'ADMIN' },
      token: 'zip-qa-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
      menuCatalog: [], menuCatalogLoaded: true,
    }, version: 0 }));
    sessionStorage.setItem('web-pages:pending-optimization-session', JSON.stringify({ sessionId: 'previous-upload' }));
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [] };
    if (pathname === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
    if (pathname === '/api/web-pages/upload' && request.method() === 'POST') {
      uploadBody = request.postData();
      data = { id: 'published', title: 'scan', entryFile: 'map-directory.html', visibility: 'private' };
    }
    const optimization = '/api/web-pages/optimization/uploads';
    if (pathname === `${optimization}/previous-upload`) {
      resumeRequests++;
      await resumeResponse;
      await route.fulfill({ status: 404, json: { success: false, data: null, error: { code: 'NOT_FOUND' } } });
      return;
    }
    if (pathname === optimization && request.method() === 'POST')
      data = { sessionId: 'zip-qa', chunkSize: buffer.length, totalChunks: 1 };
    if (pathname === `${optimization}/zip-qa`)
      data = { status: 'saved', review: { outcome: 'saved', site: manualSite } };
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto('/web-pages');
  const dock = page.locator('[data-tour-id="share-dock-panel"]');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'), dock.getByRole('button', { name: '拖文件到这里上传并分享，或点这里选择' }).click(),
  ]);
  await chooser.setFiles({ name: 'scan.zip', mimeType: 'application/zip', buffer });
  await expect(dock.getByRole('button', { name: '无密码分享' })).toBeVisible();
  expect(uploadBody).toContain('filename="scan.zip"');
  expect(uploadBody).not.toMatch(/name="(?:entryFile|openAsDirectory)"/);

  await dock.getByRole('button', { name: '收起快捷面板' }).click();
  // 收起后只剩一个展开按钮，不占卡片的位置
  await expect(dock.getByRole('button', { name: '展开快捷面板' })).toBeVisible();
  await expect(dock.locator('button')).toHaveCount(1);
  // 顶栏的上传收进了「新建」菜单
  await page.locator('[data-tour-id="webpages-new-menu"]').click();
  await page.getByRole('menuitem', { name: '上传网页' }).click();
  const dialog = page.getByRole('dialog', { name: '上传网页' });
  const fileInput = dialog.locator('input[type="file"]');
  // 上次的检查还没查完，也不挡着人传新文件
  await expect.poll(() => resumeRequests).toBe(1);
  await fileInput.setInputFiles({ name: 'scan.zip', mimeType: 'application/zip', buffer });
  finishResume();
  const picker = page.getByRole('dialog', { name: '哪个是首页？' });
  const pages = picker.getByRole('radio');
  await expect(pages).toHaveCount(3);
  await expect(pages.first()).toBeChecked();
  await expect(picker.getByText('扫描报告')).toBeVisible();
  // 预览真的渲染出来，样式也从包里带上了
  await expect(picker.frameLocator('iframe[title="compare.html 预览"]').locator('#compare')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await picker.getByText('三种对比').click();
  const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/web-pages/optimization/uploads'
    && req.method() === 'POST');
  await picker.getByRole('button', { name: '用这一页' }).click();
  const payload = (await request).postDataJSON();
  expect(payload).toMatchObject({ entryIndex: 0 });
  expect(payload).not.toHaveProperty('entryFile');
  await expect(page.getByRole('dialog', { name: '可以打开了' })).toBeVisible();
  expect(resumeRequests).toBe(1);
});

test('合集切换到较早版本成员时不复制上一成员的预览地址', async ({ page }) => {
  const sites = ['a', 'b'].map((id, index) => ({ id, title: `来源文档 ${id}`, siteUrl: `https://hosting.example/${id}/${id}.html?v=${index ? '10000' : '20000'}`,
    entryFile: `${id}.html`, contentShape: 'self-contained-html', showVersionHistory: true, totalSize: 1024, entrySize: 1024, fileCount: 1 }));
  const versions: string[] = [];
  let holdShare = false, release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route('https://hosting.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>原文</h1>' }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path.endsWith('/annotation-runtime.js')) {
      await route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../../prd-api/src/PrdAgent.Infrastructure/Services/Assets/hostedAnnotations.js', import.meta.url), 'utf8') }); return;
    }
    let data: unknown = { items: [], total: 0 };
    if (path === '/api/web-pages/shares/view/provenance-token') {
      if (holdShare) await waiting;
      data = { title: '版本来源合集', shareType: 'collection', createdBy: 'author', createdAt: '2026-11-15T00:00:00Z', sites };
    } else if (path.endsWith('/revisions')) {
      const site = sites.find(item => item.id === url.searchParams.get('siteId'))!;
      versions.push(site.id);
      data = [{ id: `${site.id}-current`, siteId: site.id, versionLabel: 'V1', contentVersionKey: site.id === 'a' ? '20000' : '10000',
        isCurrent: true, canPreview: true, siteUrl: site.siteUrl, entryFile: site.entryFile, contentShape: site.contentShape }];
    } else if (path.endsWith('/comments')) data = { comments: [], commentsEnabled: true, canComment: false };
    else if (path.endsWith('/html') || path.endsWith('/content')) data = { html: '<!doctype html><html><head></head><body><h1>原文</h1></body></html>', contentType: 'text/html' };
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  try {
    await page.goto('/s/wp/provenance-token?siteId=a');
    await expect.poll(() => versions.includes('a')).toBe(true);
    await expect(page.locator('iframe[title="来源文档 a"]')).toBeVisible();
    await expect(page.getByRole('button', { name: '网页版本：V1', exact: true })).toBeVisible();
    holdShare = true;
    await page.evaluate(() => { history.pushState(null, '', '/s/wp/provenance-token?siteId=b'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect.poll(() => versions.includes('b')).toBe(true);
    const frame = page.locator('iframe[title="来源文档 b"]');
    await expect(frame).toBeVisible();
    await expect.poll(() => frame.evaluate(element => element.getAttribute('srcdoc') || element.getAttribute('src') || '')).toContain('hosting.example/b/');
  } finally { release(); }
});

for (const action of ['管理合集', '分享']) {
  test(`章节分享旧阅读地址的${action}进入原章节入口`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'chapter-owner', username: 'chapter-owner', displayName: '章节验收', role: 'ADMIN' },
      token: 'chapter-test-token', refreshToken: 'chapter-test-refresh', sessionKey: 'chapter-test-session',
      permissions: ['access', 'web-pages.read'], permissionsLoaded: true, isRoot: false,
      menuCatalog: [], menuCatalogLoaded: true, cdnBaseUrl: '', permFingerprint: 'chapter-test',
    }, version: 0 })));
    const calls: string[] = [];
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      calls.push(`${request.method()} ${path}`);
      let data: unknown = { items: [], total: 0 };
      if (path === '/api/web-pages/shares/view/chapter-token') data = {
        title: '章节分享验收', shareType: 'collection', documentCollectionId: 'chapters', createdBy: 'chapter-owner', createdAt: '2026-11-15T00:00:00Z',
        sites: [{ id: 'chapter-member', title: '章节成员', siteUrl: '', files: [], totalSize: 0 }],
      };
      else if (path.startsWith('/api/web-pages/collections/')) { await route.abort(); return; }
      else if (path.endsWith('/comments')) data = { comments: [], commentsEnabled: true, canComment: false };
      await route.fulfill({ json: { success: true, data, error: null } });
    });
    await page.goto('/s/wp/chapter-token');
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/web-pages/collections/chapters${action === '分享' ? '/share' : ''}$`));
    expect(calls.some(call => call.includes('/collections/compat/'))).toBe(false);
    expect(calls.some(call => !call.startsWith('GET '))).toBe(false);
  });
}

// 验证真实列表路由的生产组件；API 使用隔离测试数据，不操作用户站点。
for (const width of [390, 1440]) {
  for (const theme of ['light', 'dark'] as const) {
    for (const size of ['small', 'medium', 'large'] as const) {
      test(`托管真实列表 ${width}px ${theme} ${size} 统计对齐且不溢出`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 1000 });
        const date = new Date().toISOString();
        const tagNames = ['知识生成', 'opendesign-e4', 'HTML PPT', 'qa-webask-20261103', '验收', 'CDS', '每日验收-2026-09-06-网页托管-复测', '知识事实', 'LongUnbrokenTagNameForOverflowVerification', '归档', '设计', '研发', '周报'];
        const tagCounts = [64, 20, 6, 5, 4, 3, 3, 2, 123456, 2, 1, 1, 1];
        const titles = ['米多项目缺陷复发根因审查报告', '活动指南', '超长中文标题与LongUnbrokenEnglishTitle用于验证省略和新标记', '图书角'];
        const counts = [3, 0, 987654321, 0];
        const views = [8, 0, 987654321, 1];
        const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="190"><rect width="360" height="190" fill="#e1e8ef"/></svg>');
        const portraitCover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="90" height="160"><rect width="90" height="160" fill="#e1e8ef"/></svg>');
        const sites = titles.map((title, i) => ({
          id: `layout-${i}`, title, sourceType: 'upload', cosPrefix: '', entryFile: 'index.html', siteUrl: '',
          files: Array.from({ length: i === 2 ? 103 : 1 }, (_, n) => ({ path: n ? `page-${n}.html` : 'index.html', cosKey: '', size: 1024, mimeType: 'text/html' })),
          isCodeVideo: i === 1, coverImageUrl: i === 1 ? portraitCover : cover, totalSize: [349901, 242278, 591872, 45056][i], tags: ['产品', '验收', '网页', '第四个标签'], folderCanonicalName: '',
          ownerUserId: 'qa-layout-user', viewCount: views[i], visibility: 'private',
          description: i === 2 ? '用于检查长描述的底部统计是否和短描述对齐。'.repeat(5) : '测试描述',
          createdAt: date, updatedAt: date,
        }));
        const traffic = Object.fromEntries(sites.map((site, i) => [site.id, {
          all: { visits: views[i], visitors: views[i], lastViewedAt: views[i] ? date : null },
          external: { visits: i === 2 ? 2 : 0, visitors: i === 2 ? 1 : 0, lastViewedAt: i === 2 ? date : null },
          activeShareLinks: i === 0 || i === 2 ? 1 : 0,
        }]));
        const activity = Object.fromEntries(sites.map((site, i) => [site.id, { editCount: counts[i], isNew: i === 1 || i === 2 }]));
        await page.addInitScript(({ size }) => {
          localStorage.setItem('webpages.pref.cardSize', size);
          localStorage.setItem('webpages.pref.viewMode', 'grid');
          localStorage.setItem('webpages.pref.groupMode', 'time');
          localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
            isAuthenticated: true, user: { userId: 'qa-layout-user', username: 'qa-layout-user', displayName: '布局验收', role: 'ADMIN' },
            token: 'qa-layout-token', refreshToken: 'qa-layout-refresh', sessionKey: 'qa-layout-session',
            permissions: ['access', 'web-pages.read'], permissionsLoaded: true, isRoot: false,
            menuCatalog: [], menuCatalogLoaded: true, cdnBaseUrl: '', permFingerprint: 'qa-layout',
          }, version: 0 }));
        }, { size });
        await page.route('**/api/**', async route => {
          const path = new URL(route.request().url()).pathname;
          let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [] };
          if (path === '/api/web-pages') data = { items: sites, total: sites.length, activity, traffic,
            visitors: Object.fromEntries(sites.map((site, i) => [site.id, views[i]])) };
          else if (path === '/api/web-pages/related-documents/summaries') data = { items: Object.fromEntries(sites.map((site, i) => [site.id, { count: i === 3 ? 0 : 3, mainTitle: i === 3 ? undefined : titles[0], isMain: i === 0, titles: i === 3 ? [] : titles.filter(title => title !== site.title) }])) };
          else if (path === '/api/web-pages/layout-3/collection-contexts') data = { items: [], total: 0, totalContexts: 0, page: 1, pageSize: 20 };
          else if (path === '/api/web-pages/layout-3/related-documents') data = { items: [sites[3]], canManage: true, version: 0 };
          else if (path === '/api/web-pages/tags') data = { tags: tagNames.map((tag, index) => ({ tag, count: tagCounts[index] })) };
          else if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
          else if (path === '/api/web-pages/shares') data = { items: [...[0, 2].map(i => ({ id: `layout-share-${i}`, token: `layout-share-${i}`, siteId: sites[i].id,
            siteIds: [sites[i].id], shareType: 'single', createdAt: date, expiresAt: null, isRevoked: false, viewCount: 0 })),
              { id: 'expired', token: 'expired', siteId: sites[1].id, siteIds: [sites[1].id], shareType: 'single',
                createdAt: date, expiresAt: new Date(Date.now() - 60_000).toISOString(), isRevoked: false, viewCount: 0 },
              { id: 'single-member-collection', token: 'single-member-collection', siteId: sites[3].id, siteIds: [sites[3].id], shareType: 'collection',
                createdAt: date, expiresAt: null, isRevoked: false, viewCount: 0 },
            ] };
          else if (path === '/api/changelog/current-week') data = { weekStart: date, weekEnd: date, fetchedAt: date,
            dataSourceAvailable: true, source: 'local', totalDays: 0, totalEntries: 0, daysOffset: 0, hasMore: false, fragments: [] };
          await route.fulfill({ json: { success: true, data, error: null } });
        });
        await page.goto('/web-pages');
        const cards = page.locator('[data-tour-id="webpages-card"]');
        await expect(cards).toHaveCount(4);
        await expect(page.getByLabel('已编辑 987654321 次', { exact: true })).toBeAttached();
        await expect(cards.locator('.related-trigger')).toHaveCount(3);
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        await page.evaluate(() => document.fonts.ready);
        const unlinkedCard = cards.nth(3);
        await expect(cards.nth(0).locator('[data-site-shared-badge]')).toHaveCount(1);
        await expect(cards.nth(1).locator('[data-site-shared-badge]')).toHaveCount(0);
        await expect(unlinkedCard.locator('[data-site-shared-badge]')).toHaveCount(0);
        await expect(unlinkedCard.locator('.related-trigger')).toHaveCount(0);
        await unlinkedCard.hover();
        await expect(unlinkedCard.locator('.related-trigger')).toHaveCount(0);
        await unlinkedCard.getByRole('button', { name: '更多设置', exact: true }).filter({ visible: true }).last().click();
        await page.getByRole('menuitem', { name: '关联与合集', exact: true }).click();
        const relations = page.getByRole('dialog', { name: '关联文档', exact: true });
        await expect(relations.getByText('暂无关联文档。')).toBeVisible();
        await relations.getByRole('button', { name: '管理关联', exact: true }).click();
        const manager = page.getByRole('dialog', { name: '管理关联文档', exact: true });
        await expect(manager).toBeVisible();
        await manager.getByRole('button', { name: '取消', exact: true }).click();
        await page.mouse.move(0, 0);
        await expect(unlinkedCard.locator('.related-trigger')).toHaveCount(0);
        const portrait = page.locator('[data-hosted-site-id="layout-1"] [data-site-card-thumbnail]');
        await expect(portrait).toHaveAttribute('data-card-aspect', 'portrait');
        // 缩略图固定 16:10，高度跟着列宽走；竖版封面在同一高度里完整显示
        expect(await portrait.evaluate(el => { const box = el.getBoundingClientRect(); return box.width / box.height; })).toBeCloseTo(1.6, 1);
        const posterBounds = await portrait.locator('img').boundingBox();
        expect(posterBounds!.width / posterBounds!.height).toBeCloseTo(9 / 16, 2);
        const metrics = await cards.evaluateAll(elements => elements.map(card => {
          const bounds = card.getBoundingClientRect();
          const stats = card.querySelector<HTMLElement>('[data-site-card-stats]')!;
          const statsBounds = stats.getBoundingClientRect();
          const editBounds = card.querySelector('[data-site-edit-badge]')?.getBoundingClientRect();
          const thumbBounds = card.querySelector('[data-site-card-thumbnail]')!.getBoundingClientRect();
          const sharedBounds = card.querySelector('[data-site-shared-badge]')?.getBoundingClientRect();
          const selectBounds = card.querySelector('[data-site-select]')!.getBoundingClientRect();
          const meta = card.querySelector<HTMLElement>('[data-site-card-meta]')!;
          const columns = getComputedStyle(stats).gridTemplateColumns.split(/\s+/).length;
          const titleBounds = card.querySelector('h3')!.getBoundingClientRect();
          const badge = card.querySelector('[aria-label="新创建，尚未打开"]');
          const badgeBounds = badge?.getBoundingClientRect();
          const slots = Array.from(stats.children).map(child => child.getBoundingClientRect()).filter(rect => rect.height > 0);
          return {
            title: card.querySelector('h3')!.textContent, cardTop: bounds.top, cardWidth: bounds.width, cardHeight: bounds.height, metaTop: meta.getBoundingClientRect().top - bounds.top,
            statsHeight: statsBounds.height, columns, metricCount: slots.length,
            editInFooter: !!editBounds && editBounds.top >= statsBounds.top && editBounds.bottom <= statsBounds.bottom && editBounds.top >= thumbBounds.bottom,
            shareInThumbnail: !sharedBounds || sharedBounds.bottom <= thumbBounds.bottom,
            selectionAtTop: selectBounds.top <= thumbBounds.top + 8 && selectBounds.bottom <= thumbBounds.top + 44,
            noThumbnailStrip: !card.querySelector('[data-site-thumbnail-meta]'),
            metaFits: meta.scrollWidth <= meta.clientWidth,
            overflow: slots.some(rect => rect.left < bounds.left || rect.right > bounds.right),
            wrapped: slots.some(rect => rect.height > 16.5),
            badgeGap: badgeBounds ? badgeBounds.left - titleBounds.right : null,
            badgeInCard: !badgeBounds || badgeBounds.right <= bounds.right,
            titleLineHeight: card.querySelector('[data-site-card-title]')!.getBoundingClientRect().height,
            statsRightGap: meta.getBoundingClientRect().right - slots[slots.length - 1].right,
          };
        }));
        for (const metric of metrics) {
          // 尺寸档是每列的下限，富余的宽度由整行平分；不能窄过这一档，也不能宽到本该多放一列
          if (width === 1440) {
            const min = ({ small: 176, medium: 264, large: 360 })[size];
            expect(metric.cardWidth, JSON.stringify(metric)).toBeGreaterThanOrEqual(min);
            expect(metric.cardWidth, JSON.stringify(metric)).toBeLessThan(min * 1.5);
          }
          expect(metric.overflow, JSON.stringify(metric)).toBe(false);
          expect(metric.wrapped, JSON.stringify(metric)).toBe(false);
          expect(metric.metricCount).toBe(3);
          expect(Math.abs(metric.statsRightGap)).toBeLessThan(1);
          expect(metric.statsHeight).toBeCloseTo(16, 0);
          expect(metric.editInFooter).toBe(true);
          expect(metric.shareInThumbnail).toBe(true);
          expect(metric.selectionAtTop).toBe(true);
          expect(metric.noThumbnailStrip).toBe(true);
          expect(metric.metaFits, JSON.stringify(metric)).toBe(true);
          expect(metric.badgeInCard).toBe(true);
          expect(metric.titleLineHeight).toBeCloseTo(20, 0);
          if (metric.badgeGap !== null) {
            expect(metric.badgeGap).toBeGreaterThanOrEqual(5);
            expect(metric.badgeGap).toBeLessThanOrEqual(7);
          }
        }
        await expect(cards.locator('[data-site-edit-badge]')).toHaveCount(4);
        await expect(page.getByLabel('已编辑 0 次', { exact: true })).toHaveCount(2);
        // 与 Demo 一样按自身内容定高，不为同行长描述或选中边框补空白；统计相对位置保持一致。
        expect(Math.max(...metrics.map(metric => metric.metaTop)) - Math.min(...metrics.map(metric => metric.metaTop))).toBeLessThan(1);
        // Compare cards with the same description. Large cards still honor the body content height.
        const portraitCardHeight = await page.locator('[data-hosted-site-id="layout-1"]').evaluate(el => el.getBoundingClientRect().height);
        const standardCardHeight = await unlinkedCard.evaluate(el => el.getBoundingClientRect().height);
        expect(Math.abs(portraitCardHeight - standardCardHeight)).toBeLessThan(1);
        const shortTitle = cards.filter({ hasText: '活动指南' });
        await shortTitle.scrollIntoViewIfNeeded();
        const rightGap = await shortTitle.evaluate(card => card.getBoundingClientRect().right - card.querySelector('[aria-label="新创建，尚未打开"]')!.getBoundingClientRect().right);
        expect(rightGap).toBeGreaterThan(20);
        await expect(cards.first().locator('[data-site-shared-badge]')).toBeVisible();
        await expect(cards.locator('[title="我创建的"]')).toHaveCount(0);
        const editBadge = cards.first().locator('[data-site-edit-badge]');
        await editBadge.hover();
        await expect(editBadge).toBeVisible();
        // 鼠标真实命中徽标，不能被浮出的操作条盖住，否则悬浮说明不可达。
        await expect.poll(() => editBadge.evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        })).toBe(true);
        await expect(editBadge).toHaveAttribute('title', /成功发布 3 次内容修改/);
        await page.mouse.move(0, 0);
        const image = await cards.first().locator('..').screenshot();
        await testInfo.attach(`真实列表-${width}-${theme}-${size}`, { body: image, contentType: 'image/png' });
        await testInfo.attach('布局测量', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' });
        // 三档都提供常驻按钮，详情不折叠、不省略；查看详情不是打开网页，不写访问记录。

        const visited: string[] = [];
        page.on('request', request => { if (request.url().includes('/record-view')) visited.push(request.url()); });
        const trigger = cards.nth(2).getByRole('button', { name: '查看网页详情' });
        await expect(cards.getByRole('button', { name: '查看网页详情' })).toHaveCount(4);
        await trigger.click();
        const dialog = page.getByRole('dialog', { name: '网页详情' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('heading', { name: titles[2], exact: true })).toBeVisible();
        await expect(dialog.getByText(sites[2].description, { exact: true })).toBeVisible();
        await expect(dialog.getByText('第四个标签', { exact: true })).toBeVisible();
        for (const [label, value] of [['已发布的内容修改', '987654321 次'], ['原累计浏览', '987654321 次（旧口径）'], ['来源', '手动上传']]) {
          await expect(dialog.locator('dt').filter({ hasText: label }).locator('..').locator('dd')).toHaveText(value);
        }
        const allTraffic = dialog.getByRole('region', { name: '全部访问（含作者）', exact: true });
        const externalTraffic = dialog.getByRole('region', { name: '外部访问（不含已登录作者）', exact: true });
        await expect(allTraffic).toContainText('987654321 次');
        await expect(allTraffic).toContainText('987654321 位');
        await expect(externalTraffic).toContainText('2 次');
        await expect(externalTraffic).toContainText('1 位');
        await expect(dialog.getByText('创建时间', { exact: true })).toHaveCount(1);
        await expect(dialog.getByText('更新时间', { exact: true })).toHaveCount(1);
        await expect(dialog.locator('details, [aria-expanded="false"]')).toHaveCount(0);
        await expect(dialog.getByRole('tab', { name: '基本信息', exact: true })).toHaveAttribute('aria-selected', 'true');
        await expect(dialog.getByRole('region', { name: '完整文件列表' })).toHaveCount(0);
        await expect(dialog).toHaveCSS('max-width', '840px');
        await expect.poll(async () => (await dialog.boundingBox())!.width).toBeCloseTo(Math.min(840, width * 0.92), 1);
        expect(await dialog.evaluate(el => ({
          bodyFont: getComputedStyle(el.querySelector('[data-site-details]')!).fontSize,
          titleFont: getComputedStyle(el.querySelector('[data-site-details] h2')!).fontSize,
          columns: getComputedStyle(el.querySelector('[data-site-details-columns]')!).gridTemplateColumns.split(/\s+/).length,
        }))).toMatchObject({ bodyFont: '12px', titleFont: '14px', columns: width >= 768 ? 2 : 1 });
        if (width >= 768) {
          const rows = dialog.locator('dt').filter({ hasText: /^(已发布的内容修改|创建时间|更新时间|最近访问)$/ }).locator('..');
          expect(await rows.evaluateAll(items => items.every(row => Array.from(row.children).every(cell => {
            return cell.getBoundingClientRect().height <= parseFloat(getComputedStyle(cell).lineHeight) + 1;
          })))).toBe(true);
        }
        await dialog.getByRole('tab', { name: '文件 · 103', exact: true }).click();
        await expect(dialog.getByRole('region', { name: '完整文件列表' }).locator('li')).toHaveCount(103);
        await expect(allTraffic).toContainText('987654321 次');
        await expect(externalTraffic).toContainText('2 次');
        expect(await dialog.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const body = el.querySelector('.prd-dialog-body')!;
          return rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth && body.scrollWidth <= body.clientWidth && body.scrollHeight > body.clientHeight;
        })).toBe(true);
        await testInfo.attach(`完整详情-${width}-${theme}-${size}`, { body: await dialog.screenshot(), contentType: 'image/png' });
        await dialog.getByText('page-102.html', { exact: true }).scrollIntoViewIfNeeded();
        await expect(dialog.getByText('page-102.html', { exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect(visited).toEqual([]);

        if (width === 1440 && size === 'small') {
          const rail = page.locator('[data-tour-id="webpages-library-rail"]');
          const tags = rail.getByRole('region', { name: '标签筛选' });
          await expect(tags.locator('.web-library-tags__item')).toHaveCount(8);
          await expect(tags.getByRole('button', { name: '更多标签 · 5' })).toBeVisible();
          const longName = tags.getByRole('button', { name: /每日验收-2026-09-06-网页托管-复测/ });
          await expect(longName).toHaveAttribute('title', '每日验收-2026-09-06-网页托管-复测 · 3 个网页');
          const checkRows = async () => {
            const rows = await tags.locator('.web-library-tags__item').evaluateAll(items => items.map(item => {
              const rect = item.getBoundingClientRect();
              const name = item.querySelector('.web-library-tags__name')!;
              const count = item.querySelector('.web-library-tags__count')!.getBoundingClientRect();
              return { height: rect.height, overflow: item.scrollWidth > item.clientWidth,
                countRight: count.right, nameRight: name.getBoundingClientRect().right, countLeft: count.left,
                nowrap: getComputedStyle(name).whiteSpace };
            }));
            for (const row of rows) {
              expect(row.height).toBe(32);
              expect(row.overflow).toBe(false);
              expect(row.nowrap).toBe('nowrap');
              expect(row.nameRight).toBeLessThanOrEqual(row.countLeft - 7);
              expect(row.countRight).toBeCloseTo(rows[0].countRight, 0);
            }
          };
          await checkRows();
          await testInfo.attach(`标签侧栏-${theme}`, { body: await rail.screenshot(), contentType: 'image/png' });
          await tags.getByRole('button', { name: '更多标签 · 5' }).click();
          await expect(tags.locator('.web-library-tags__item')).toHaveCount(13);
          await checkRows();
          const chosen = tags.getByRole('button', { name: /LongUnbrokenTagNameForOverflowVerification/ });
          const request = page.waitForRequest(request => new URL(request.url()).pathname === '/api/web-pages'
            && new URL(request.url()).searchParams.get('tag') === tagNames[8]);
          await chosen.click();
          await request;
          await expect(chosen).toHaveAttribute('aria-pressed', 'true');
          await tags.getByRole('button', { name: '收起标签' }).click();
          await expect(tags.locator('.web-library-tags__item')).toHaveCount(9);
          await expect(chosen).toBeVisible();
          await expect(tags.getByRole('button', { name: '更多标签 · 4' })).toHaveAttribute('aria-expanded', 'false');
          await testInfo.attach(`标签已选-${theme}`, { body: await rail.screenshot(), contentType: 'image/png' });
          await tags.getByRole('button', { name: '清除标签筛选' }).click();
          await expect(tags.locator('.web-library-tags__item')).toHaveCount(8);
          await expect(tags.locator('[aria-pressed="true"]')).toHaveCount(0);
          await longName.focus();
          await page.keyboard.press('Enter');
          await expect(longName).toHaveAttribute('aria-pressed', 'true');
          await page.keyboard.press('Enter');
          await expect(longName).toHaveAttribute('aria-pressed', 'false');
        }

      });
    }
  }
}

test('返回定位的分页外网页移到团队后，不会在个人空间恢复旧卡片', async ({ page }) => {
  const date = new Date().toISOString();
  const target = { id: 'return-target', title: '返回定位目标', sourceType: 'upload', ownerUserId: 'qa-return',
    siteUrl: '', cosPrefix: '', entryFile: 'index.html', files: [], totalSize: 42, tags: [], visibility: 'private',
    createdAt: date, updatedAt: date, sharedTeamIds: [] as string[] };
  let moved = false;
  await page.addInitScript(() => {
    localStorage.setItem('webpages.pref.cardSize', 'small');
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'qa-return', username: 'qa-return', role: 'ADMIN' },
      token: 'qa-return-token', refreshToken: 'qa-return-refresh', sessionKey: 'qa-return-session',
      permissions: ['access', 'web-pages.read'], permissionsLoaded: true, isRoot: false,
      menuCatalog: [], menuCatalogLoaded: true, cdnBaseUrl: '', permFingerprint: 'qa-return',
    }, version: 0 }));
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [] };
    if (path === '/api/web-pages/return-target') data = target;
    else if (path === '/api/web-pages/return-target/teams') {
      expect(route.request().postDataJSON()).toEqual({ teamIds: ['target-team'] });
      target.sharedTeamIds = ['target-team']; moved = true;
    } else if (path === '/api/teams') data = { items: [{ team: { id: 'target-team', name: '目标团队' }, role: 'owner' }] };
    else if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
    else if (path === '/api/changelog/current-week') data = { weekStart: date, weekEnd: date, fetchedAt: date,
      dataSourceAvailable: true, source: 'local', totalDays: 0, totalEntries: 0, daysOffset: 0, hasMore: false, fragments: [] };
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto('/web-pages?focusSite=return-target');
  const card = page.locator('[data-hosted-site-id="return-target"]').first();
  await expect(card).toBeVisible();
  await expect(page).not.toHaveURL(/focusSite=/);
  await expect(card).toBeVisible();
  await card.hover();
  await card.getByRole('button', { name: '更多设置' }).click();
  await page.getByText('移动到空间或文件夹', { exact: true }).click();
  await page.getByRole('button', { name: '目标团队', exact: true }).click();
  await page.getByRole('button', { name: '移动', exact: true }).click();
  await expect.poll(() => moved).toBe(true);
  await expect(card).toHaveCount(0);
});

// 回归：关联点击只打开当前页模态窗，不能经过列表路由或丢失原阅读现场。
for (const mode of ['list', 'account-share', 'guest-share'] as const) {
  test(`关联文档当前页预览保留原背景：${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sites = ['source', 'target'].map(id => ({ id, title: id === 'source' ? '来源文档' : '关联目标',
      siteUrl: `https://hosting.example/${id}/index.html`, entryFile: 'index.html', contentShape: 'self-contained-html',
      showVersionHistory: false,
      ownerUserId: 'qa-related-user', sourceType: 'upload', files: [], tags: [], totalSize: 1024,
      cosPrefix: '', folderCanonicalName: '', createdAt: '2026-11-05T00:00:00Z', updatedAt: '2026-11-05T00:00:00Z', askEnabled: false }));
    const apiRequests: string[] = [];
    const errors: string[] = [];
    // Playwright 的 serviceWorkers:block 在不透明沙箱 iframe 注入脚本会抛平台错误；仍记录所有应用错误。
    page.on('pageerror', error => {
      if (!error.message.includes("Service worker is disabled because the context is sandboxed")) errors.push(error.message);
    });
    if (mode !== 'guest-share') await page.addInitScript(() => {
      if (window.top !== window) return;
      localStorage.setItem('prd-admin-auth', JSON.stringify({
      state: { isAuthenticated: true, user: { userId: 'qa-related-user', username: 'qa-related-user', role: 'ADMIN' },
        token: 'qa-related-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
        isRoot: false, menuCatalog: [], menuCatalogLoaded: true }, version: 0,
    })); });
    await page.context().route('**/api/**', async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      apiRequests.push(path);
      if (path.endsWith('/annotation-runtime.js')) {
        await route.fulfill({ contentType: 'text/javascript', body: await readFile(
          new URL('../../prd-api/src/PrdAgent.Infrastructure/Services/Assets/hostedAnnotations.js', import.meta.url), 'utf8') });
        return;
      }
      let data: unknown = { items: [], folders: [], tags: [], teams: [], total: 0 };
      if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
      else if (path === '/api/changelog/current-week') data = { weekStart: sites[0].createdAt, weekEnd: sites[0].createdAt, fetchedAt: sites[0].createdAt, dataSourceAvailable: true, source: 'local', totalDays: 0, totalEntries: 0, daysOffset: 0, hasMore: false, fragments: [] };
      else if (path === '/api/web-pages') data = { items: sites, total: sites.length };
      else if (path === '/api/web-pages/related-documents/summaries') data = { items: { source: { count: 1, isMain: true, titles: ['关联目标'] } } };
      else if (path.endsWith('/collection-contexts')) data = { items: [], total: 0, totalContexts: 0, page: 1, pageSize: 20 };
      else if (path.endsWith('/related-documents')) data = { version: 1, mainSiteId: 'source', canManage: false,
        hasPermissionDifferences: false, items: sites.map(site => ({ ...site, isMain: site.id === 'source',
          // 访客引用同合集成员；账号态关联当前合集以外但本人可读的网页。
          isManual: !(mode === 'guest-share' && site.id === 'target'),
          mentions: mode === 'guest-share' && site.id === 'target' ? [{ commentId: 'source-comment', authorName: '引用者', sourceSiteId: 'source', sourceTitle: '来源文档', label: '来源文档中的评论引用' }] : [],
          preview: { ...site, useShareAccess: mode === 'guest-share' },
          href: mode === 'guest-share' ? `/s/wp/qa-related?siteId=${site.id}` : `/web-pages?openSite=${site.id}` })) };
      else if (path === '/api/web-pages/share') data = { token: 'qa-visit', shareUrl: '/s/wp/qa-visit' };
      else if (path === '/api/web-pages/shares/view/qa-visit') data = { title: '关联目标', shareType: 'single', sites: [sites[1]] };
      else if (path === '/api/web-pages/shares/view/qa-related') data = { title: '来源分享', shareType: 'collection', sites: mode === 'account-share' ? [sites[0]] : sites };
      else if (path.endsWith('/content')) {
        const id = url.searchParams.get('siteId') || path.split('/')[3];
        data = { siteId: id, siteUrl: `https://hosting.example/${id}/index.html`, contentType: 'text/html',
          html: `<!doctype html><h1>${id === 'source' ? '来源正文' : '目标正文'}</h1><input aria-label="保留输入"><div style="height:2000px"></div>` };
      } else if (path.endsWith('/revisions')) data = path.includes('/target/') || path.includes('/qa-visit/')
        ? [{ id: 'target-v1', siteId: 'target', versionLabel: 'V1', contentVersionKey: '2026-11-05', isCurrent: true,
          canPreview: true, siteUrl: sites[1].siteUrl, entryFile: 'index.html', contentShape: 'self-contained-html' }] : [];
      else if (path.endsWith('/comments')) data = { commentsEnabled: true, canComment: false,
        comments: path.includes('/target/') || path.includes('/qa-visit/') ? [{ id: 'target-comment', siteId: 'target', contentVersion: '2026-11-05',
          content: '预览文档已有评论', authorUserId: 'reviewer', authorName: '审阅者', createdAt: sites[0].createdAt, canDelete: false }] : [] };
      else if (path === '/api/web-pages/target') {
        if (route.request().method() === 'PUT') {
          expect(route.request().postDataJSON()).toEqual({ showVersionHistory: !sites[1].showVersionHistory });
          sites[1].showVersionHistory = !sites[1].showVersionHistory;
        }
        data = sites[1];
      }
      await route.fulfill({ json: { success: true, data, error: null } });
    });
    await page.goto(mode === 'list' ? '/web-pages?keepFilter=1' : '/s/wp/qa-related');
    if (mode !== 'list') await page.locator('.hosted-share-member').filter({ hasText: '来源文档' }).click();
    const originalUrl = page.url();
    let sourceFrame;
    if (mode === 'list') {
      await page.locator('[data-hosted-site-id="source"] .related-trigger').click();
    } else {
      sourceFrame = page.locator('iframe[title="来源文档"]').contentFrame();
      await sourceFrame.getByLabel('保留输入').fill('原页面状态');
      await sourceFrame.locator('body').evaluate(el => { el.ownerDocument.defaultView!.scrollTo(0, 200); });
      await expect(page.locator('.share-topbar')).toBeVisible();
      await expect(page.locator('.ledger-reading-article,.ledger-reading-sidebar,.hosted-ledger')).toHaveCount(0);
      const frame = await page.locator('iframe[title="来源文档"]').elementHandle();
      await page.locator('.share-topbar .related-trigger').click();
      expect(await page.locator('iframe[title="来源文档"]').evaluate((node, original) => node === original, frame)).toBe(true);
      await expect(sourceFrame.getByLabel('保留输入')).toHaveValue('原页面状态');
    }
    const listReads = apiRequests.filter(path => path === '/api/web-pages').length;
    const related = page.getByRole('dialog', { name: '关联文档', exact: true });
    await related.getByText('关联目标', { exact: true }).click();
    const modal = mode === 'guest-share' ? page.getByRole('dialog', { name: '关联文档预览', exact: true })
      : page.getByRole('dialog', { name: '关联目标', exact: true });
    await expect(modal).toBeVisible();
    await expect(modal.locator('iframe').first().contentFrame().getByRole('heading', { name: '目标正文' })).toBeVisible();
    const discussion = modal.getByRole('button', { name: '批注与讨论' });
    await expect(discussion).toHaveAttribute('aria-expanded', 'false');
    expect(page.url()).toBe(originalUrl);
    expect(page.context().pages()).toHaveLength(1);
    expect(apiRequests.filter(path => path === '/api/web-pages')).toHaveLength(listReads);
    if (mode === 'guest-share') expect(apiRequests).not.toContain('/api/web-pages/target');
    if (mode === 'account-share') {
      const version = modal.getByRole('button', { name: '网页版本：V1', exact: true });
      await expect(version).toHaveCount(0);
      for (const enabled of [true, false]) {
        await modal.getByRole('button', { name: '更多', exact: true }).click();
        await page.getByRole('menuitem', { name: '设置', exact: true }).click();
        const settings = page.getByRole('dialog', { name: '设置', exact: true });
        await settings.getByRole('switch', { name: '显示历史版本' }).click();
        await settings.getByRole('button', { name: '保存网页信息', exact: true }).click();
        await expect(settings.getByRole('status')).toHaveText('网页信息已保存');
        await settings.getByRole('button', { name: '关闭', exact: true }).last().click();
        await expect(version).toHaveCount(enabled ? 1 : 0);
      }
      await expect(sourceFrame!.getByLabel('保留输入')).toHaveValue('原页面状态');
    }
    if (mode === 'list') {
      await expect(discussion).toHaveAccessibleDescription('1 条评论');
      await expect(modal.getByText('预览文档已有评论')).toBeHidden();
      await discussion.click();
      await expect(modal.getByText('预览文档已有评论')).toBeVisible();
      await discussion.click();
      await expect(discussion).toHaveAttribute('aria-expanded', 'false');

      await modal.getByRole('button', { name: '更多', exact: true }).click();
      const open = page.getByRole('menuitem', { name: '新窗口打开', exact: true });
      await expect(open).toBeInViewport();
      const [external] = await Promise.all([page.context().waitForEvent('page'), open.click()]);
      await expect(external).toHaveURL(/\/s\/wp\/qa-visit$/);
      await expect(external.locator('.share-topbar')).toBeVisible();
      await expect(external.locator('.hosted-ledger,[role="dialog"]')).toHaveCount(0);
      await expect(external.locator('iframe').contentFrame().getByRole('heading', { name: '目标正文' })).toBeVisible();
      const externalDiscussion = external.getByRole('button', { name: '批注与讨论' });
      await expect(externalDiscussion).toHaveAccessibleDescription('1 条评论');
      await expect(externalDiscussion).toHaveAttribute('aria-expanded', 'false');
      await externalDiscussion.click();
      await expect(external.getByText('预览文档已有评论')).toBeVisible();
      await external.reload();
      await expect(externalDiscussion).toHaveAttribute('aria-expanded', 'false');
      await external.setViewportSize({ width: 390, height: 844 });
      const documentTab = external.getByRole('tab', { name: '正文' });
      await expect(documentTab).toHaveAttribute('aria-selected', 'true');
      await external.getByRole('tab', { name: '讨论' }).click();
      await expect(external.getByText('预览文档已有评论')).toBeVisible();
      await documentTab.click();
      await external.setViewportSize({ width: 1440, height: 900 });
      await expect(externalDiscussion).toHaveAttribute('aria-expanded', 'false');
      await external.goto(new URL('/s/wp/qa-visit?review=current', external.url()).href);
      await expect(externalDiscussion).toHaveAttribute('aria-expanded', 'true');
      expect(apiRequests.filter(path => path === '/api/web-pages')).toHaveLength(listReads);
      await external.close();
    }
    // 原生和 Radix 阅读器都必须一次只关闭最上层，不丢失当前正文状态。
    await modal.locator('.related-trigger').click();
    await expect(page.getByRole('dialog', { name: '关联文档', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '关联文档', exact: true })).toHaveCount(0);
    await expect(modal).toBeVisible();
    await expect(modal.locator('.related-trigger')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    expect(page.url()).toBe(originalUrl);
    if (mode === 'list') {
      const card = page.locator('[data-hosted-site-id="target"]');
      await card.hover();
      await card.getByRole('button', { name: '更多设置' }).click();
      await page.getByText('评论管理', { exact: true }).click();
      await expect(modal.getByText('预览文档已有评论')).toBeVisible();
    }
    if (sourceFrame) {
      await expect(sourceFrame.getByLabel('保留输入')).toHaveValue('原页面状态');
      expect(await sourceFrame.locator('body').evaluate(el => el.ownerDocument.defaultView!.scrollY)).toBe(200);
    }
    expect(errors).toEqual([]);
  });
}

// 合集选择控制同一文档区；单一上下文不显示无意义的选择栏。
for (const width of [390, 1440]) for (const theme of ['light', 'dark'] as const) for (const multiple of [false, true]) {
  test(`文档合集联动 ${width}px ${theme} ${multiple ? '多个合集' : '单个合集多条分享'}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 960 });
    const date = '2026-11-11T10:00:00Z';
    const site = { id: 'context-source', title: '发布指南', description: '合集联动验收', sourceType: 'upload', cosPrefix: '', entryFile: 'index.html', siteUrl: 'https://hosting.example/context-source/index.html',
      coverImageUrl: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="190"><rect width="360" height="190" fill="#e1e8ef"/></svg>'),
      files: [], totalSize: 1024, ownerUserId: 'qa-context-user', visibility: 'private', viewCount: 0, tags: [], createdAt: date, updatedAt: date };
    const totalContexts = multiple ? 45 : 1;
    const link = (id: number, index = 0) => ({ id: `link-${id}-${index}`, title: `发布资料 ${id}`, shareUrl: `/s/wp/original-${id}-${index}`, createdAt: date, accessLevel: 'public', memberCount: 2, isActive: true, statusLabel: '有效' });
    const context = (id: number) => ({ id: `collection:${id}`, title: `发布资料 ${id}`, memberCount: multiple ? 12 : 2, updatedAt: date, collectionId: String(id), legacyShareId: null, shareCount: 3, primaryLink: link(id) });
    await page.addInitScript(() => {
      if (window.top !== window) return;
      localStorage.setItem('webpages.pref.viewMode', 'grid'); localStorage.setItem('webpages.pref.cardSize', 'medium');
      localStorage.setItem('prd-admin-auth', JSON.stringify({ state: { isAuthenticated: true,
        user: { userId: 'qa-context-user', username: 'qa-context-user', role: 'ADMIN' }, token: 'qa-context-session',
        permissions: ['access', 'web-pages.read'], permissionsLoaded: true, isRoot: false, menuCatalog: [], menuCatalogLoaded: true }, version: 0 }));
    });
    const errors: string[] = [], platformErrors: string[] = [], writes: string[] = [];
    // 与上方阅读器回归一致：保留 Playwright 禁用 SW 的沙箱注入错误证据，应用错误仍须为零。
    page.on('pageerror', error => {
      if (error.message.includes('Service worker is disabled because the context is sandboxed')) platformErrors.push(error.stack || error.message);
      else errors.push(error.stack || error.message);
    });
    await page.route('https://hosting.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>发布指南</h1>' }));
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), path = decodeURIComponent(url.pathname);
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.request().method()) && path.startsWith('/api/web-pages')) writes.push(path);
      let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [] };
      if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
      else if (path === '/api/web-pages') data = { items: [site], total: 1 };
      else if (path === '/api/web-pages/related-documents/summaries') data = { items: { 'context-source': { count: 1, isMain: true, titles: ['会议纪要'] } } };
      else if (path.endsWith('/content')) data = { siteId: site.id, siteUrl: site.siteUrl, contentType: 'text/html', html: '<!doctype html><h1>发布指南</h1>' };
      else if (path.endsWith('/collection-contexts')) {
        const current = Number(url.searchParams.get('page') || 1), keyword = url.searchParams.get('keyword') || '';
        const ids = Array.from({ length: totalContexts }, (_, id) => id).filter(id => !keyword || String(id).includes(keyword));
        data = { items: ids.slice((current - 1) * 20, current * 20).map(context), total: ids.length, totalContexts, page: current, pageSize: 20 };
      } else if (path.endsWith('/documents')) {
        const id = Number(path.match(/collection:(\d+)/)?.[1] || 0);
        data = { version: 0, mainSiteId: site.id, canManage: false, hasPermissionDifferences: false, contextLabel: '合集成员',
          items: [{ id: site.id, title: '发布指南', isMain: true, href: '/web-pages?openSite=context-source' },
            { id: `target-${id}`, title: `关联目标 ${id}`, href: `/web-pages?openSite=target-${id}` },
            ...(multiple ? Array.from({ length: 10 }, (_, i) => ({ id: `extra-${id}-${i}`, title: `补充文档 ${i}`, href: `/web-pages?openSite=extra-${id}-${i}` })) : [])] };
      } else if (path.endsWith('/links')) {
        const id = Number(path.match(/collection:(\d+)/)?.[1] || 0);
        data = { items: [0, 1, 2].map(index => link(id, index)), total: 3, page: 1, pageSize: 20 };
      } else if (path === '/api/changelog/current-week') data = { weekStart: date, weekEnd: date, fetchedAt: date, dataSourceAvailable: true, source: 'local', totalDays: 0, totalEntries: 0, daysOffset: 0, hasMore: false, fragments: [] };
      await route.fulfill({ json: { success: true, data, error: null } });
    });
    await page.goto('/web-pages');
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const trigger = page.locator('[data-hosted-site-id="context-source"] .related-trigger');
    await expect(trigger).toHaveCount(1); await trigger.click();
    const dialog = page.getByRole('dialog', { name: '关联文档', exact: true });
    await expect(dialog.locator('.related-document-card')).toHaveCount(multiple ? 9 : 2);
    const footer = dialog.getByRole('region', { name: '合集链接操作', exact: true });
    await expect(footer.getByLabel('合集完整地址', { exact: true })).toHaveValue(new URL('/s/wp/original-0-0', page.url()).href);
    await expect(footer.getByRole('button', { name: '复制合集链接', exact: true })).toBeEnabled();
    await expect(dialog.locator('[aria-label="文档关系类型"]')).toHaveCount(0);
    await expect(footer.getByRole('link', { name: '打开合集', exact: true })).toHaveAttribute('href', new URL('/s/wp/original-0-0', page.url()).href);
    await expect(footer.getByRole('link', { name: '打开合集', exact: true })).toHaveAttribute('target', '_blank');
    const sidebar = dialog.getByRole('complementary', { name: '所属合集' });
    if (multiple) {
      await expect(sidebar).toBeVisible(); await expect(sidebar.locator('.collection-context-select')).toHaveCount(20);
      await sidebar.locator('.collection-context-select').nth(1).click();
      await expect(dialog.locator('.related-document-card').filter({ hasText: '关联目标 1' })).toBeVisible();
      await expect(sidebar.locator('a')).toHaveCount(0);
      await expect(footer.getByLabel('合集完整地址', { exact: true })).toHaveValue(new URL('/s/wp/original-1-0', page.url()).href);
      await footer.getByRole('button', { name: '查看全部 3 条链接', exact: true }).click();
      await expect(footer.locator('.collection-context-link-option')).toHaveCount(3);
      await footer.locator('.collection-context-link-option').nth(2).click();
      await expect(footer.getByLabel('合集完整地址', { exact: true })).toHaveValue(new URL('/s/wp/original-1-2', page.url()).href);
      await expect(footer.getByRole('link', { name: '打开合集', exact: true })).toHaveAttribute('href', new URL('/s/wp/original-1-2', page.url()).href);
      await sidebar.getByLabel('搜索所属合集', { exact: true }).fill('44');
      await expect(sidebar.locator('.collection-context-select')).toHaveCount(1);
      await expect(dialog.locator('.related-document-card').filter({ hasText: '关联目标 44' })).toBeVisible();
      await sidebar.getByRole('button', { name: '清除合集搜索' }).click();
      await expect(sidebar.locator('.collection-context-select')).toHaveCount(20);
      await sidebar.getByRole('navigation', { name: '合集分页', exact: true }).getByRole('button', { name: '下一页' }).click();
      await expect(sidebar.locator('.collection-context-select').first()).toHaveText('发布资料 20');
      await expect(footer.getByLabel('合集完整地址', { exact: true })).toHaveValue(new URL('/s/wp/original-20-0', page.url()).href);
      const left = await sidebar.boundingBox(), right = await dialog.locator('.collection-context-documents').boundingBox();
      expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x + 1);
    } else {
      await expect(sidebar).toHaveCount(0); await dialog.getByRole('button', { name: '查看全部 3 条链接', exact: true }).click();
      await expect(footer.locator('.collection-context-link-option')).toHaveCount(3);
      await footer.locator('.collection-context-link-option').nth(1).click();
      await expect(footer.getByLabel('合集完整地址', { exact: true })).toHaveValue(new URL('/s/wp/original-0-1', page.url()).href);
      await expect(dialog.locator('[data-collection-layout="single"]')).toBeVisible();
    }
    await dialog.getByRole('button', { name: '列表视图', exact: true }).click();
    await expect(dialog.locator('.related-document-grid.is-list')).toBeVisible();
    await dialog.getByRole('button', { name: '卡片视图', exact: true }).click();
    const box = await dialog.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width); expect(box!.y + box!.height).toBeLessThanOrEqual(960);
    const anchorBox = await trigger.boundingBox();
    expect(box!.y >= anchorBox!.y + anchorBox!.height || box!.y + box!.height <= anchorBox!.y).toBe(true);
    const footerBefore = await footer.boundingBox();
    expect(footerBefore!.y + footerBefore!.height).toBeCloseTo(box!.y + box!.height, 0);
    expect(footerBefore!.width).toBeCloseTo(box!.width, 0);
    await dialog.locator('.related-documents-scroll').evaluate(node => { node.scrollTop = node.scrollHeight; });
    const footerAfter = await footer.boundingBox();
    expect(footerAfter!.y).toBeCloseTo(footerBefore!.y, 0);
    const actions = await footer.locator('.collection-context-link-actions').boundingBox();
    expect(actions!.y + actions!.height).toBeLessThanOrEqual(footerAfter!.y + footerAfter!.height);
    const overflow = await dialog.evaluate(node => node.scrollWidth > node.clientWidth); expect(overflow).toBe(false);
    expect(errors).toEqual([]); expect(writes).toEqual([]);
    await testInfo.attach('sandbox-platform-diagnostics', { body: JSON.stringify(platformErrors), contentType: 'application/json' });
    await page.screenshot({ path: testInfo.outputPath('collection-context-layout.png'), fullPage: false });
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`合集原分享阅读 ${theme}：慢响应切换不空白，返回目录不丢成员，迟到请求不覆盖`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => { if (!error.message.includes('Service worker is disabled because the context is sandboxed')) errors.push(error.message); });
    const sites = ['main', 'second', 'third', 'fourth'].map((id, index) => ({ id, title: `阅读文档 ${index + 1}`, siteUrl: `https://hosting.example/${id}/index.html`, entryFile: 'index.html', contentShape: 'self-contained-html', totalSize: 1024, entrySize: 1024, fileCount: 1 }));
    const shared = { title: '切换验收合集', shareType: 'collection', mainSiteId: 'main', sites, createdAt: '2026-11-15T00:00:00Z', createdBy: 'author' };
    let requests = 0;
    let delayNext = false;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route('https://hosting.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>原文内容</h1>' }));
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/annotation-runtime.js')) {
        await route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../../prd-api/src/PrdAgent.Infrastructure/Services/Assets/hostedAnnotations.js', import.meta.url), 'utf8') });
        return;
      }
      let data: unknown = { items: [], total: 0 };
      let stale = false;
      if (path === '/api/web-pages/shares/view/navigation-token') {
        requests++;
        if (delayNext) { delayNext = false; await delayed; stale = true; }
        data = stale ? { ...shared, title: '迟到的旧响应' } : shared;
      } else if (path.endsWith('/comments')) data = { comments: [], commentsEnabled: true, canComment: false };
      else if (path.endsWith('/html') || path.endsWith('/content')) data = { html: '<!doctype html><h1>原文内容</h1>', contentType: 'text/html' };
      await route.fulfill({ headers: stale ? { 'x-navigation-test': 'stale' } : {}, json: { success: true, data, error: null } });
    });
    await page.goto('/s/wp/navigation-token');
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect(page.getByRole('heading', { name: shared.title, exact: true })).toBeVisible();
    const initialRequests = requests;
    delayNext = true;
    await page.locator('.ledger-directory .hosted-share-member').filter({ hasText: '阅读文档 2' }).click();
    await expect.poll(() => requests).toBe(initialRequests + 1);
    await expect(page.locator('iframe[title="阅读文档 2"]')).toBeVisible();
    await expect(page.getByText('正在读取分享文档…', { exact: true })).toHaveCount(0);
    await testInfo.attach('等待复核时的阅读界面', { body: await page.screenshot(), contentType: 'image/png' });
    await page.goBack();
    await expect.poll(() => requests).toBe(initialRequests + 2);
    await expect(page.locator('.ledger-directory .hosted-share-member')).toHaveCount(4);
    await expect(page.getByRole('heading', { name: shared.title, exact: true })).toBeVisible();
    const lateResponse = page.waitForResponse(response => response.headers()['x-navigation-test'] === 'stale');
    release();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.getByRole('heading', { name: shared.title, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '迟到的旧响应', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
    await testInfo.attach('完整目录', { body: await page.screenshot(), contentType: 'image/png' });
    await expect(page.locator('.ledger-directory .hosted-share-member')).toHaveCount(4);
  });
}

test('首页作品广场和视频资产都能预览团队发布的成片', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const teamRunId = 'd'.repeat(32);
  const customerRun = {
    id: teamRunId, runId: teamRunId, title: '团队分享的成片', kind: 'video', templateId: 'sketchnote',
    templateName: '视觉笔记', ownerName: '同事', mine: false, durationSec: 59, updatedAt: '2026-11-30T01:00:00Z',
  };
  await page.addInitScript(() => {
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'video-qa', username: 'video-qa', role: 'ADMIN' },
      token: 'video-qa-session', permissions: ['access', 'web-pages.read'], permissionsLoaded: true,
      menuCatalog: [], menuCatalogLoaded: true,
    }, version: 0 }));
  });
  await page.route(mapApi, async route => {
    const url = new URL(route.request().url());
    let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [], fragments: [] };
    if (url.pathname === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
    if (url.pathname === '/api/submissions/public/creators') data = { creators: [] };
    if (url.pathname === '/api/quick-creation/assets' && url.searchParams.get('kind') === 'video' && ['showcase', 'team'].includes(url.searchParams.get('scope') ?? '')) {
      data = { items: [customerRun], total: 1 };
    }
    if (url.pathname === `/api/quick-creation/runs/${teamRunId}`) data = {
      ...customerRun, status: 'done', isOwner: false, bundleUrl: `/api/quick-creation/runs/${teamRunId}/film-bundle`,
      publish: { status: 'none' },
    };
    if (url.pathname === `/api/quick-creation/runs/${teamRunId}/film-bundle`) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><button>播放团队成片</button>' });
    }
    return route.fulfill({ json: { success: true, data, error: null } });
  });

  await page.goto('/');
  const homeShowcase = page.getByRole('region', { name: '作品广场', exact: true });
  const homeVideos = homeShowcase.locator('[data-video-shelf=showcase]');
  await expect(page.locator('[data-video-shelf=mine], [data-video-shelf=team]')).toHaveCount(0);
  await expect(homeVideos.getByRole('heading', { name: '看看别人在做什么' })).toBeVisible();
  await homeVideos.getByRole('button', { name: '预览 团队分享的成片' }).click();
  let preview = page.getByRole('dialog', { name: '团队分享的成片' });
  await expect(preview.frameLocator('iframe').getByRole('button', { name: '播放团队成片' })).toBeVisible();
  await expect(preview.getByRole('link', { name: '打开创作记录' })).toHaveCount(0);
  await preview.getByRole('button', { name: '关闭预览' }).click();

  await homeVideos.getByRole('link', { name: '查看广场视频' }).click();
  await expect(page).toHaveURL(/\/showcase\?type=video$/);
  await expect(page.getByRole('button', { name: '视频', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-video-shelf=showcase]').getByRole('button', { name: '预览 团队分享的成片' }).click();
  preview = page.getByRole('dialog', { name: '团队分享的成片' });
  await expect(preview.frameLocator('iframe').getByRole('button', { name: '播放团队成片' })).toBeVisible();
  await preview.getByRole('button', { name: '关闭预览' }).click();

  await page.goto('/videos#team');
  await expect(page.getByRole('heading', { name: '视频', exact: true })).toBeVisible();
  await expect(page.locator('main > header img[src="/video-library-hero.webp"]')).toBeVisible();
  await expect(page.locator('[data-video-shelf=mine]').getByRole('heading', { name: /我的视频\s*0/ })).toBeVisible();
  await page.locator('[data-video-shelf=team]').getByRole('button', { name: '预览 团队分享的成片' }).click();
  await expect(page).toHaveURL(new RegExp(`/videos\\?watch=${teamRunId}`));
  preview = page.getByRole('dialog', { name: '团队分享的成片' });
  await expect(preview.frameLocator('iframe').getByRole('button', { name: '播放团队成片' })).toBeVisible();
});

test('单篇分享的标题与说明保持紧凑且底边留空', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const token = 'standalone-review';
  const site = { id: 'standalone', title: '单篇网页', description: '由知识驱动设计生成',
    siteUrl: 'https://hosting.example/standalone/index.html', entryFile: 'index.html', viewerIsOwner: true, contentShape: 'multi-file' };
  const sharePath = `/api/web-pages/shares/view/${token}`;
  const contextsPath = `/api/web-pages/${site.id}/collection-contexts`;
  await page.addInitScript(() => {
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'author', username: 'author' },
      token: 'author-session', permissions: [], permissionsLoaded: true,
      menuCatalog: [], menuCatalogLoaded: true,
    }, version: 0 }));
  });
  await page.route('https://hosting.example/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><h1>单篇正文</h1>' }));
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    let data: unknown = { items: [] };
    if (pathname === sharePath) {
      data = { title: site.title, shareType: 'single', sites: [site], createdBy: 'author', createdAt: '2026-11-26T12:00:00Z' };
    }
    if (pathname === contextsPath) data = { items: [], total: 0, totalContexts: 0, page: 1, pageSize: 20 };
    if (pathname === `${sharePath}/revisions`) data = [{ id: 'current', siteId: site.id, versionLabel: 'V1',
      contentVersionKey: '2026-11-26T12:00:00Z', canPreview: true, isCurrent: true, siteUrl: site.siteUrl }];
    if (pathname.endsWith('/comments')) data = { comments: [], commentsEnabled: true, canComment: true };
    return route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto(`/s/wp/${token}`);
  await expect(page.frameLocator('iframe[title="单篇网页"]').getByRole('heading', { name: '单篇正文' })).toBeVisible();
  const toolbar = page.locator('.review-reader-toolbar');
  await expect(toolbar.getByRole('button', { name: '修改标题' })).toBeVisible();
  await expect(toolbar.getByText(site.description, { exact: true })).toBeVisible();
  const geometry = await toolbar.evaluate(bar => {
    const title = bar.querySelector('.review-reader-identity-line > span')!.getBoundingClientRect();
    const description = bar.querySelector('.review-reader-source')!.getBoundingClientRect();
    return { gap: description.top - title.bottom, bottom: bar.getBoundingClientRect().bottom - description.bottom };
  });
  expect.soft(geometry.gap, '标题到说明的间距').toBeLessThanOrEqual(5);
  expect.soft(geometry.bottom, '说明到工具栏底边的间距').toBeGreaterThanOrEqual(7);
});

test('文件拖到网页卡片上只走替换不新建上传；批量关联不把评论引用写成成员', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const date = new Date().toISOString();
  const sites = ['drop-a', 'drop-b'].map((id, i) => ({
    id, title: `拖放验证 ${i + 1}`, sourceType: 'upload', cosPrefix: '', entryFile: 'index.html', siteUrl: '',
    files: [{ path: 'index.html', cosKey: '', size: 1024, mimeType: 'text/html' }], totalSize: 1024, tags: [],
    folderCanonicalName: '', ownerUserId: 'qa-drop-user', viewCount: 0, visibility: 'private', description: '',
    createdAt: date, updatedAt: date,
  }));
  const uploads: string[] = [];
  const saved: unknown[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('webpages.pref.viewMode', 'grid');
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true, user: { userId: 'qa-drop-user', username: 'qa-drop-user', displayName: '拖放验收', role: 'ADMIN' },
      token: 'qa-drop-token', refreshToken: 'qa-drop-refresh', sessionKey: 'qa-drop-session',
      permissions: ['access', 'web-pages.read'], permissionsLoaded: true, isRoot: false,
      menuCatalog: [], menuCatalogLoaded: true, cdnBaseUrl: '', permFingerprint: 'qa-drop',
    }, version: 0 }));
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /upload/.test(path)) uploads.push(path);
    let data: unknown = { items: [], total: 0, folders: [], tags: [], teams: [] };
    if (path === '/api/web-pages') data = { items: sites, total: sites.length };
    else if (path === '/api/web-pages/related-documents/summaries') data = { items: {} };
    else if (path.endsWith('/related-documents') && request.method() === 'GET') data = { canManage: true, version: 3, mainSiteId: 'drop-a',
      items: [{ id: 'drop-a', title: '拖放验证 1', isManual: true }, { id: 'mentioned-elsewhere', title: '评论里提到的文档', isManual: false }] };
    else if (path.endsWith('/related-documents')) { saved.push(request.postDataJSON()); data = { version: 4, items: [] }; }
    else if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'web-pages.read'], menuCatalog: [], isRoot: false };
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto('/web-pages');
  const cards = page.locator('[data-tour-id="webpages-card"]');
  await expect(cards).toHaveCount(2);

  // 卡片处理了 drop（替换内容）就不该再冒泡成页面级「新建上传」
  await cards.first().evaluate(card => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['<h1>new</h1>'], 'replace.html', { type: 'text/html' }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      card.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  });
  await expect(page.getByRole('dialog', { name: '替换网页内容' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '上传网页' })).toHaveCount(0);
  expect(uploads).toEqual([]);
  await page.getByRole('dialog', { name: '替换网页内容' }).getByRole('button', { name: '取消' }).click();

  // 批量关联：沿用已有手动成员，评论引用不写进去
  for (const card of [cards.nth(0), cards.nth(1)]) {
    await card.hover();
    await card.getByRole('button', { name: '选择', exact: true }).click();
  }
  await page.getByRole('button', { name: '关联这 2 个' }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toEqual({ siteIds: ['drop-a', 'drop-b'], mainSiteId: 'drop-a', version: 3 });
});
