import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect as baseExpect } from '@playwright/test';
import { box, clearBoxes } from '../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';
const expect = baseExpect.configure({ timeout: 15_000 });

const { E2E_BASE_URL, E2E_USER, E2E_PASSWORD, E2E_EXPECTED_COMMIT, E2E_QC_EXISTING_WEB, E2E_QC_RETRY_FILM, E2E_QC_BRIEF, E2E_QC_GENERATE } = process.env;
const origin = E2E_BASE_URL;
const production = origin === 'https://map.ebcone.net';
assert.ok(production || origin === 'https://quick-creation-readiness-codex-prd-agent.miduo.org');
const out = join(process.env.RUNNER_TEMP, 'dsn-1400e277-evidence');
assert.match(E2E_EXPECTED_COMMIT ?? '', /^[a-f0-9]{40}$/);
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const checks = [];
const evidence = [];
let desktop;
let headers;
let initialAspect;
let failed;
async function json(page, method, path, data) {
  const actionHeaders = data == null ? headers : { ...headers, 'Idempotency-Key': randomUUID() };
  const response = await page.request.fetch(origin + path, { method, headers: actionHeaders, data });
  const body = await response.json();
  assert.ok(response.ok(), `${method} ${path} returned ${response.status()} ${body?.error?.code ?? ''}`);
  return body.data ?? body;
}
async function screenshot(page, name, caption, locator, mobileStage) {
  if (locator) {
    await expect(locator).toBeVisible();
    await expect.poll(async () => {
      await clearBoxes(page);
      try {
        await locator.scrollIntoViewIfNeeded({ timeout: 1500 });
        return await box(page, locator, name.slice(0, 2));
      } catch { return false; }
    }).toBe(true);
  }
  try {
    const annotated = await page.locator('.__acc_box').count() > 0;
    const path = name + '.png';
    await page.screenshot({ path: join(out, path), animations: 'disabled' });
    if (caption) evidence.push({ name, path, caption, annotated, viewport: page.viewportSize(),
      ...(mobileStage && { isMobile: true, touchPoints: await page.evaluate(() => navigator.maxTouchPoints),
        mobileStage, mobilePathId: 'quick-creation-portrait-preference' }) });
  } finally {
    if (locator) await clearBoxes(page);
  }
}
async function openHosting(page) {
  const link = page.getByRole('button', { name: '网页', exact: true }).filter({ visible: true }).first();
  await link.click();
  await expect(page).toHaveURL(/\/web-pages/);
}
async function openComposer(page) {
  await openHosting(page);
  const generate = page.locator('.web-hosting-toolbar-actions').getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeVisible();
  await generate.click();
  await expect(page).toHaveURL(/\/quick-creation-agent/);
  return page.locator('[data-qc=output-chip]');
}
try {
  desktop = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  assert.equal((await json(desktop, 'GET', '/api/version')).actualCommit, E2E_EXPECTED_COMMIT);
  await desktop.goto(origin);
  await desktop.getByRole('button', { name: '登录 / 注册', exact: true }).click();
  await desktop.locator('input[autocomplete="username"]').first().fill(E2E_USER);
  await desktop.locator('input[autocomplete="current-password"]').first().fill(E2E_PASSWORD);
  const [login] = await Promise.all([
    desktop.waitForResponse(response => response.url() === origin + '/api/v1/auth/login' && response.request().method() === 'POST'),
    desktop.getByRole('button', { name: '开始身份确认', exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  headers = { Authorization: 'Bearer ' + (await login.json()).data.accessToken, 'X-Client': 'admin', 'X-Client-Base-Url': origin };
  const state = await desktop.context().storageState();
  if (E2E_QC_GENERATE === 'true' && E2E_QC_BRIEF !== 'true') {
    await openHosting(desktop);
    if (!production) {
      await desktop.goto(origin + '/web-pages?focusSite=c27830cb6514462abf30c4c0b8969181');
      await expect(desktop.locator('[data-hosted-site-id="c27830cb6514462abf30c4c0b8969181"]')).toBeVisible();
    }
    const web = desktop.locator('[data-hosted-site-id]').getByLabel('网页', { exact: true }).first();
    await expect(web).toBeVisible();
    await screenshot(desktop, '11-hosted-website-card', '网页卡片用小地球图标标识类型。', web);
    const video = desktop.locator('[data-site-card-type]').filter({ hasText: '代码视频' }).first();
    if (await video.count()) await expect(video).toBeVisible();

    if (!production) {
      const attachment = await json(desktop, 'POST', '/api/quick-creation/attachments/text', {
        name: '网页卡片视觉核对.md', text: '# 网页卡片视觉核对\n\n保留真实标题与一个段落，用于核验网页生成状态。' });
      const run = await json(desktop, 'POST', '/api/quick-creation/runs', {
        kind: 'web', templateId: 'sketchnote', attachmentIds: [attachment.id], ask: '生成一张有标题和一段文字的网页。' });
      await desktop.reload();
      const card = desktop.locator(`[data-hosting-web-run="${run.id}"]`);
      await expect(card).toBeVisible({ timeout: 35_000 });
      await expect(card).toHaveAttribute('href', new RegExp(run.id));
      await expect(card).toHaveAttribute('data-web-generating', '', { timeout: 100_000 });
      const motion = () => card.evaluate(el => getComputedStyle(el, '::after').animationName);
      assert.equal(await motion(), 'web-generation-edge');
      await screenshot(desktop, '12-hosted-web-run-edge', '正在生成的网页卡片显示淡蓝边和真实状态。', card);
      await desktop.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await motion(), 'none');
      await desktop.emulateMedia({ reducedMotion: 'no-preference' });
      await desktop.getByRole('button', { name: '列表视图', exact: true }).click();
      await expect(card).toBeVisible();
      checks.push({ webRun: run.id, visibleLink: true, animatedEdge: true, reducedMotionStatic: true, visibleInList: true });
    }
    await desktop.goto(origin + '/videos');
    const shelf = desktop.locator('[data-video-shelf="mine"]');
    await expect(shelf).toBeVisible();
    const assets = await json(desktop, 'GET', '/api/quick-creation/assets?scope=mine&kind=video');
    const firstVideo = shelf.locator('[data-video-card]').first();
    if (!production || assets.items.length > 0) {
      await expect(firstVideo).toBeVisible();
      const portrait = E2E_QC_RETRY_FILM
        ? shelf.locator(`[data-video-card="${E2E_QC_RETRY_FILM}"] [data-card-aspect="portrait"]`)
        : shelf.locator('[data-card-aspect="portrait"]').first();
      if (!production || assets.items.some(item => item.aspect === 'portrait')) {
        await expect(portrait).toBeVisible();
        const ratio = await portrait.evaluate(el => el.clientWidth / el.clientHeight);
        assert.ok(Math.abs(ratio - 9 / 16) < 0.02, 'Video cover should be tall 9:16');
        await screenshot(desktop, '13-video-shelf-portrait', '视频列表的竖屏封面实际按 9:16 展示。', portrait);
        checks.push({ portraitVideoRatio: ratio });
      }
    }
    checks.push({ production, hosting: true, videoLibrary: true });
  } else {
  assert.equal(production, false, 'Generating and changing preferences are limited to the isolated preview');
  initialAspect = (await json(desktop, 'GET', '/api/quick-creation/preferences')).aspect;
  try {
    const chip = await openComposer(desktop);
    await expect(desktop.locator('[data-qc-ready=compose]')).toBeVisible();
    await expect(desktop.locator('.qc-landing-background')).toHaveCount(0);
    await chip.click();
    await desktop.locator('[data-qc=output-popover]').getByRole('radio', { name: '视频', exact: true }).click();
    await desktop.getByRole('radio', { name: /竖屏/ }).click();
    await expect(chip).toHaveAttribute('data-aspect', 'portrait');
    await expect.poll(async () => (await json(desktop, 'GET', '/api/quick-creation/preferences')).aspect).toBe('portrait');
    await screenshot(desktop, '01-desktop-portrait-preference', '电脑端把画面方向设为竖屏。', desktop.getByRole('radio', { name: /竖屏/ }));
    checks.push({ case: 'A-11/A-62', desktopSaved: 'portrait' });

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1,
      isMobile: true, hasTouch: true, colorScheme: 'light', storageState: state });
    await phone.goto(origin);
    await expect(phone.getByRole('button', { name: '登录 / 注册', exact: true })).toBeHidden();
    await phone.goto(origin + '/quick-creation-agent');
    await phone.locator('html').evaluate(root => { root.dataset.theme = 'light'; });
    const phoneChip = phone.locator('[data-qc=output-chip]');
    await expect(phoneChip).toHaveAttribute('data-aspect', 'portrait');
    await screenshot(phone, '02-phone-retrieves-portrait', '同账号的手机会话读回竖屏方向。', phoneChip, 'entry');
    await phoneChip.tap();
    const output = phone.locator('[data-qc=output-popover]');
    await output.getByRole('radio', { name: '视频', exact: true }).tap();
    const portraitOption = output.getByRole('radio', { name: /竖屏/ });
    await expect(portraitOption).toHaveAttribute('aria-checked', 'true');
    const layout = await phone.evaluate(() => ({
      touch: navigator.maxTouchPoints,
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    }));
    assert.ok(layout.touch > 0 && layout.noHorizontalOverflow);
    await screenshot(phone, '08-phone-opens-selected-orientation', '手机触控打开画面方向，竖屏仍保持选中。', portraitOption, 'result');
    checks.push({ case: 'A-62', mobileSaved: 'portrait', mobileTouches: layout.touch, noHorizontalOverflow: true });
    await phone.close();
  } catch (error) {
    failed = String(error?.message ?? error);
    await screenshot(desktop, '97-composer-navigation').catch(() => {});
  }

  if (E2E_QC_EXISTING_WEB) {
    await desktop.goto(origin + '/web-pages?focusSite=' + E2E_QC_EXISTING_WEB);
    const card = desktop.locator(`[data-hosted-site-id="${E2E_QC_EXISTING_WEB}"]`).filter({ visible: true }).first();
    await card.getByRole('button', { name: '更多设置' }).click();
    const start = desktop.getByText('生成视频', { exact: true }).filter({ visible: true }).last();
    const progress = card.getByRole('link', { name: /正在生成视频|视频排队中|试看待确认|视频好了|视频需要处理/ }).first();
    await expect.poll(async () => await start.isVisible() || await progress.isVisible()).toBe(true);
    if (await start.isVisible()) {
      await start.click();
      const dialog = desktop.getByRole('dialog', { name: '生成视频' });
      await expect(dialog.getByText(/正文由系统读取/)).toBeVisible();
      await expect(dialog.getByRole('radiogroup', { name: '推荐风格' }).getByRole('radio')).toHaveCount(3);
      await expect(dialog.getByRole('radiogroup', { name: '画面方向' }).getByRole('radio', { name: /竖屏/ })).toHaveAttribute('aria-checked', 'true');
      await expect(dialog.getByRole('button', { name: '开始生成' })).toBeEnabled();
      await screenshot(desktop, '03-hosting-source-confirmation', '来源网页的生成视频确认框显示三种推荐风格。', dialog.getByRole('radiogroup', { name: '推荐风格' }));
      checks.push({ case: 'A-63', site: E2E_QC_EXISTING_WEB, sourceRead: true, recommendations: 3 });
    } else {
      const href = await progress.getAttribute('href');
      assert.match(href ?? '', /\/quick-creation-agent\?run=[a-f0-9]{32}/);
      await screenshot(desktop, '03-hosting-source-status', '原网页卡片显示视频生成状态并可返回任务。', progress);
      checks.push({ case: 'A-63', site: E2E_QC_EXISTING_WEB, progress: await progress.textContent(), taskLink: href });
    }
  }
  if (E2E_QC_BRIEF === 'true') {
    const runId = E2E_QC_RETRY_FILM;
    const run = await json(desktop, 'GET', '/api/quick-creation/runs/' + runId);
    assert.equal(run.kind, 'web');
    assert.equal(run.status, 'done');
    const siteId = run.publish.siteId;
    const site = await json(desktop, 'GET', '/api/web-pages/' + siteId);
    const title = '架构决策记录 · V17 复核';
    const footerText = '资料来源：ADR 验收稿';
    const base = '/api/web-pages/' + siteId + '/edits';
    const original = await json(desktop, 'GET', '/api/web-pages/' + siteId + '/content');
    const htmlText = html => desktop.evaluate(source =>
      new DOMParser().parseFromString(source, 'text/html').body.textContent, html);
    assert.ok((await htmlText(original.html)).replace(/\s+/g, ' ').includes(footerText));
    await desktop.goto(origin + '/quick-creation-agent?run=' + runId + '&from=web-pages');
    const recoverExisting = E2E_QC_GENERATE === 'true';
    let draft;
    if (recoverExisting) {
      await expect.poll(async () => {
        const revisions = await json(desktop, 'GET', base + '/revisions');
        draft = revisions.find(item => item.status === 'draft' && item.instruction?.includes(title));
        return Boolean(draft);
      }, { timeout: 2 * 60_000, intervals: [4000, 6000] }).toBe(true);
    } else {
      const edit = desktop.locator('[data-qc=run-note-composer]');
      await edit.getByRole('textbox').fill('把主标题改为「' + title + '」。保留其他内容与页面布局。');
      const [submitted] = await Promise.all([
        desktop.waitForResponse(response => response.url() === origin + '/api/web-pages/' + siteId + '/edits/runs'
          && response.request().method() === 'POST'),
        edit.getByRole('button', { name: '发送' }).click(),
      ]);
      assert.equal(submitted.status(), 202);
      const editRun = (await submitted.json()).data;
      assert.match(editRun.runId, /^[a-f0-9]{32}$/);
      await expect(desktop.getByTestId('site-workbench')).toBeVisible({ timeout: 40_000 });
      await screenshot(desktop, '06-web-edit-started-by-send', '发送修改要求后打开网页编辑工作台。', desktop.getByTestId('site-workbench'));
      checks.push({ case: 'A-60', sourceRun: runId, newDraftRun: editRun.runId, clickedOnce: true });
      await expect.poll(async () => {
        const editResult = await json(desktop, 'GET', base + '/runs/' + editRun.runId);
        const status = editResult.status.toLowerCase();
        if (['error', 'failed', 'cancelled'].includes(status)) throw Error('Website edit failed: ' + status);
        return status;
      }, { timeout: 21 * 60_000, intervals: [5000, 8000, 10000] }).toBe('done');
      const drafts = await json(desktop, 'GET', base + '/revisions');
      draft = drafts.find(item => item.sourceRunId === editRun.runId);
    }
    assert.ok(draft && draft.status === 'draft', 'Hosted edit did not create a private draft revision');
    const reviewed = await json(desktop, 'GET', base + '/revisions/' + draft.id + '/preview');
    const content = await htmlText(reviewed.html);
    assert.ok(content.includes(title), 'The new draft did not contain the requested title');
    assert.ok(content.replace(/\s+/g, ' ').includes(footerText), 'The draft removed the original source footer');
    const current = await json(desktop, 'GET', '/api/web-pages/' + siteId);
    assert.equal(current.publishedRevisionId, site.publishedRevisionId);
    assert.equal(current.contentVersion, site.contentVersion);
    if (!recoverExisting)
      await screenshot(desktop, '07-web-draft-retains-original', '网页修改任务完成后可在工作台查看。', desktop.getByTestId('site-workbench'));
    checks.push({ case: 'A-60', draftId: draft.id, oldPublishedVersionPreserved: true, newTitlePresent: true });
  } else if (E2E_QC_RETRY_FILM) {
    const path = '/quick-creation-agent?run=' + E2E_QC_RETRY_FILM + '&from=web-pages';
    await desktop.goto(origin + path);
    const run = await json(desktop, 'GET', '/api/quick-creation/runs/' + E2E_QC_RETRY_FILM);
    const frame = desktop.locator('[data-qc=browser-player] iframe');
    const film = frame.contentFrame();
    const audio = film.locator('audio');
    const dismiss = desktop.getByRole('button', { name: /收起.*弹窗/ }).filter({ visible: true }).first();
    if (await dismiss.isVisible()) await dismiss.click();
    const play = film.locator('#play-film');
    await expect(play).toBeVisible({ timeout: 30_000 });
    await expect(desktop.locator('[data-qc=run-note-composer]')).toBeVisible();
    if (run.status === 'done' && run.publish.status === 'done')
      await expect(desktop.locator('[data-qc=film-cover-settings]')).toHaveCount(1);
    const dimensions = await film.locator('canvas').evaluate(c => [c.width, c.height]);
    const portrait = run.aspect === 'portrait';
    assert.deepEqual(dimensions, portrait ? [1080, 1920] : [1920, 1080]);
    if (portrait) {
      const opening = await audio.evaluate(async el => {
        const ctx = new AudioContext();
        try {
          const encoded = el.src.slice(el.src.indexOf(',') + 1);
          const audio = await ctx.decodeAudioData(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)).buffer);
          const samples = audio.getChannelData(0);
          const rms = (a, b) => {
            const from = Math.floor(a * audio.sampleRate);
            const until = Math.min(samples.length, Math.floor(b * audio.sampleRate));
            let total = 0;
            for (let i = from; i < until; i++) total += samples[i] ** 2;
            return Math.sqrt(total / (until - from));
          };
          return { openingRms: rms(0.05, 1.9), afterRms: rms(2.1, 12) };
        } finally { await ctx.close(); }
      });
      assert.ok(opening.openingRms < 0.001 && opening.afterRms > 0.002, JSON.stringify(opening));
      checks.push({ case: 'A-61', ...opening });
    }
    await screenshot(desktop, '04-playback-poster-and-actions', '竖屏成片在播放前显示真实封面。', play);
    await play.click();
    await expect.poll(() => audio.evaluate(el => el.currentTime)).toBeGreaterThan(.2);
    await desktop.keyboard.press('Space');
    await expect.poll(() => audio.evaluate(el => el.paused)).toBe(true);
    await expect(film.getByRole('slider', { name: '播放进度' })).toBeVisible();
    await screenshot(desktop, '05-playback-pauses-with-space', '按空格暂停后播放进度条仍然可见。', film.getByRole('slider', { name: '播放进度' }));
    if (run.status === 'done') {
      const exported = await json(desktop, 'GET', `/api/quick-creation/runs/${run.id}/export`);
      if (exported.downloadAvailable) {
        const file = await desktop.request.get(origin + `/api/quick-creation/runs/${run.id}/export/file`, { headers });
        assert.equal(file.status(), 200);
        const bytes = await file.body();
        assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
        const media = await desktop.evaluate(data => new Promise((resolve, reject) => {
          const src = URL.createObjectURL(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'video/mp4' }));
          const video = document.createElement('video');
          const finish = () => { clearTimeout(deadline); URL.revokeObjectURL(src); };
          const deadline = setTimeout(() => { finish(); reject(new Error('MP4 metadata timed out')); }, 10_000);
          video.onloadedmetadata = () => {
            finish(); resolve([video.videoWidth, video.videoHeight, video.duration]);
          };
          video.onerror = () => { finish(); reject(new Error('Cloud browser cannot decode the exported MP4')); };
          video.src = src;
        }), bytes.toString('base64'));
        assert.deepEqual(media.slice(0, 2), dimensions);
        checks.push({ case: 'A-62', mp4: media, exportBytes: bytes.length });
      }
    }
    checks.push({ case: 'A-60/A-61/A-62', task: run.id, status: run.status, dimensions, pausedWithSpace: true, noteComposer: true });
  }
  }
} catch (error) {
  failed = [failed, String(error?.message ?? error)].filter(Boolean).join('\n');
  if (desktop) await screenshot(desktop, '99-stopped').catch(() => {});
} finally {
  if (desktop && initialAspect) {
    await json(desktop, 'PUT', '/api/quick-creation/preferences', { aspect: initialAspect }).catch(error => {
      failed ??= String(error.message);
    });
  }
  await browser.close();
  await writeFile(join(out, 'manifest.json'), JSON.stringify(evidence, null, 2));
  await writeFile(join(out, 'result.json'), JSON.stringify({ commit: E2E_EXPECTED_COMMIT, checks, failed }, null, 2));
}
assert.equal(failed, undefined);
