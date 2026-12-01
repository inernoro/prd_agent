import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';

const origin = 'https://quick-creation-readiness-codex-prd-agent.miduo.org';
const commit = process.env.E2E_EXPECTED_COMMIT;
const completeId = process.env.E2E_QC_RETRY_FILM;
const trialId = process.env.E2E_QC_EXISTING_WEB;
const previousSiteId = '9e459942e3750a72c4b6301166f996f6';
const previousShare = '/s/wp/1OJdm-QNTgU5';
const priorCommit = 'cd51385864fe9f3b94646ade9621b9f63421a102';
assert.equal(process.env.E2E_BASE_URL, origin);
assert.match(commit ?? '', /^[a-f0-9]{40}$/);
assert.match(completeId ?? '', /^[a-f0-9]{32}$/);
if (trialId) assert.match(trialId, /^[a-f0-9]{32}$/);
assert.notEqual(process.env.E2E_QC_GENERATE, 'true');
assert.notEqual(process.env.E2E_QC_BRIEF, 'true');
const out = join(process.env.RUNNER_TEMP, 'dsn-1400e277-evidence');
await mkdir(out, { recursive: true });

const browser = await chromium.launch();
const rows = [];
const failures = [];
let sessionState;
let accessToken;
const safeURL = (id) => `${origin}/quick-creation-agent?run=${id}&from=web-pages`;
const shot = (page, name) => page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
try {
  const cases = [
    { device: 'desktop', theme: 'dark', viewport: { width: 1440, height: 900 } },
    { device: 'phone', theme: 'light', viewport: { width: 375, height: 812 } },
    { device: 'phone', theme: 'dark', viewport: { width: 375, height: 812 } },
  ];
  for (const { device, theme, viewport } of cases) {
    const page = await browser.newPage({ viewport, hasTouch: device === 'phone', isMobile: device === 'phone', deviceScaleFactor: 1, storageState: sessionState });
    try {
      const version = await page.request.get(`${origin}/api/version`, { headers: { 'User-Agent': 'MAP-Quick-Creation-Readiness/1.0' } });
      assert.equal(version.status(), 200);
      const payload = await version.json();
      assert.equal((payload.data ?? payload).actualCommit, commit);
      if (!accessToken) {
        await page.goto(origin);
        await page.getByRole('button', { name: '登录 / 注册', exact: true }).click();
        await page.locator('input[autocomplete="username"]').first().fill(process.env.E2E_USER);
        await page.locator('input[autocomplete="current-password"]').first().fill(process.env.E2E_PASSWORD);
        const [login] = await Promise.all([
          page.waitForResponse(response => response.url() === `${origin}/api/v1/auth/login` && response.request().method() === 'POST'),
          page.getByRole('button', { name: '开始身份确认', exact: true }).click(),
        ]);
        assert.equal(login.status(), 200);
        await expect(page.getByRole('button', { name: '登录 / 注册', exact: true })).toBeHidden();
        accessToken = (await login.json()).data?.accessToken;
        assert.ok(accessToken, 'Cloud login returned no session');
        sessionState = await page.context().storageState();
      }
      const headers = { Authorization: 'Bearer ' + accessToken, 'X-Client': 'admin' };
      let canReadSite = false;
      if (device === 'desktop') {
        const access = await page.request.get(origin + '/api/web-pages/' + previousSiteId, { headers });
        canReadSite = access.ok();
        rows.push({ surface: 'hosting-acl', status: access.status(), viewerCanRead: canReadSite });
      }
      for (const [kind, id] of [['done', completeId], ['trial-ready', trialId]]) {
        if (!id) continue;
        const access = await page.request.get(origin + '/api/quick-creation/runs/' + id, { headers });
        rows.push({ surface: 'task-acl', run: id, status: access.status(), viewerCanRead: access.ok() });
        if (access.status() === 404 || access.status() === 403) continue;
        assert.equal(access.status(), 200);
        await page.goto(safeURL(id));
        try {
          await expect(page.locator(`[data-qc-ready=run-${kind}]`)).toBeVisible({ timeout: 40_000 });
        } catch (error) {
          rows.push({ device, kind, missingReady: true, path: new URL(page.url()).pathname,
            loginVisible: await page.getByRole('button', { name: '登录 / 注册', exact: true }).isVisible() });
          await shot(page, `${kind}-${device}-${theme}-load-failed`);
          throw error;
        }
        await page.locator('html').evaluate((root, theme) => { root.dataset.theme = theme; }, theme);
        if (device === 'phone') {
          await page.getByRole('tab', { name: /^预览/ }).filter({ visible: true }).first().click();
        }
        await expect(page.locator('[data-qc=run-stage]')).toBeVisible();
        const frame = page.locator('[data-qc=browser-player] iframe');
        const film = frame.contentFrame();
        const poster = film.locator('#film-cover');
        const play = film.locator('#play-film');
        const controls = film.locator('.controls');
        const audio = film.locator('audio');
        const seek = film.getByRole('slider', { name: '播放进度' });
        await expect(play).toBeVisible({ timeout: 30_000 });
        await expect(controls).toBeHidden();
        const bounds = await film.locator('figure').boundingBox();
        assert.ok(bounds && Math.abs(bounds.width / bounds.height - 16 / 9) < 0.08, 'Controls and poster must share the video canvas footprint');
        if (device === 'phone' && commit !== priorCommit) {
          const stage = await frame.boundingBox();
          assert.ok(stage && Math.abs(stage.height - bounds.height) < 2, 'Phone embeds the frame without unused black space');
        }
        // The CDS proxy adds a developer badge over the sandbox iframe on narrow
        // screens. Its hit-test failure was captured separately. Exclude the
        // preview-only overlay to check the production player touch targets.
        if (device === 'phone') {
          await page.addStyleTag({ content: '#cds-widget[data-cds-widget-root] { display: none !important; }' });
        }
        const notice = page.getByRole('button', { name: '收起本次弹窗', exact: true }).filter({ visible: true }).first();
        if (await notice.isVisible()) await notice.click();
        await expect(film.locator('#cover-duration')).toHaveText(/^\d+:\d{2}$/);
        if (kind === 'done') {
          await expect.poll(() => poster.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
        } else {
          await expect(page.locator('[data-qc=trial-coverage]')).toContainText(/已做好 2 \/ [3-9]/);
          await expect.poll(() => film.locator('canvas').evaluate(canvas => {
            const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            let visible = 0;
            for (let i = 3; i < data.length; i += 4096) if (data[i] > 0) visible++;
            return visible;
          })).toBeGreaterThan(10);
        }
        await shot(page, `${kind}-${device}-${theme}-before-play`);
        if (device === 'phone') await play.tap();
        else await play.click();
        await expect.poll(() => audio.evaluate(element => element.currentTime)).toBeGreaterThan(0.2);
        if (device === 'desktop') {
          await page.keyboard.press('Space');
          await expect.poll(() => audio.evaluate(element => element.paused)).toBe(true);
          await expect(controls).toHaveCSS('opacity', '1');
          await expect(seek).toBeVisible();
          await expect(film.getByRole('button', { name: '字幕' })).toBeVisible();
          await page.keyboard.press('Space');
          await expect.poll(() => audio.evaluate(element => element.paused)).toBe(false);
          await page.keyboard.press('Space');
          await expect.poll(() => audio.evaluate(element => element.paused)).toBe(true);
        } else {
          await expect(controls).toHaveCSS('opacity', '1');
          await expect(seek).toBeVisible();
          await film.locator('#playback-toggle').tap();
          await expect.poll(() => audio.evaluate(element => element.paused)).toBe(true);
        }
        const forward = film.getByRole('button', { name: '下一幕' });
        await seek.press('Home');
        await expect.poll(() => audio.evaluate(element => element.currentTime)).toBeLessThan(0.1);
        const back = film.getByRole('button', { name: '上一幕' });
        await expect(back).toBeDisabled();
        if (device === 'phone') await forward.tap();
        else await forward.click();
        await expect.poll(() => audio.evaluate(element => element.currentTime)).toBeGreaterThan(0.5);
        await expect(back).toBeEnabled();
        if (device === 'phone') await back.tap();
        else await back.click();
        await expect.poll(() => audio.evaluate(element => element.currentTime)).toBeLessThan(1);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
        await shot(page, `${kind}-${device}-${theme}-paused`);
        const touchPoints = await page.evaluate(() => navigator.maxTouchPoints);
        if (device === 'phone') assert.ok(touchPoints >= 1);
        rows.push({ device, theme, viewport, isMobile: device === 'phone', touchPoints, run: id, kind, poster: kind === 'done',
          playAndPause: true, cdsOverlayExcluded: device === 'phone', transport: 'floating', seek: true, nextAndPrevious: true, figureAspectRatio: bounds.width / bounds.height });
      }
    } catch (error) {
      failures.push(error);
      rows.push({ device, theme, failure: error.message.split('\n').slice(0, 6).join('\n') });
      await shot(page, `${device}-${theme}-failed`);
    } finally { await page.close(); }
  }
  for (const [surface, route] of [['hosting', `/web-pages?openSite=${previousSiteId}`], ['share', previousShare]]) {
    const page = await browser.newPage({ storageState: sessionState, viewport: { width: 1440, height: 900 } });
    const responses = [], errors = [];
    page.on('pageerror', error => { errors.push(error.message.slice(0, 200)); });
    page.on('requestfailed', request => {
      responses.push({ path: new URL(request.url()).pathname, failure: request.failure()?.errorText });
    });
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (/preview|api|\/s\/wp|ShareViewPage/.test(path) || !response.ok()) responses.push({ path, status: response.status(), type: response.headers()['content-type'] });
    });
    try {
      const response = await page.goto(origin + route, { waitUntil: 'commit', timeout: 45_000 });
      assert.equal(response?.status(), 200);
      const host = page.frameLocator('iframe[title="architectural-decision-records"]').last();
      const film = host.frameLocator('iframe[title="影片"]');
      await expect(film.locator('#film-cover')).toBeVisible({ timeout: 60_000 });
      await film.locator('#play-film').click();
      const audio = film.locator('audio');
      await expect.poll(() => audio.evaluate(element => element.currentTime)).toBeGreaterThan(0.2);
      await page.keyboard.press('Space');
      await expect.poll(() => audio.evaluate(element => element.paused)).toBe(true);
      await page.keyboard.press('Space');
      await expect.poll(() => audio.evaluate(element => element.paused)).toBe(false);
      await page.keyboard.press('Space');
      await expect.poll(() => audio.evaluate(element => element.paused)).toBe(true);
      await shot(page, `retained-${surface}-paused`);
      rows.push({ surface, retained: true, spacePauseAndResume: true, errors });
    } catch (error) {
      failures.push(error);
      const frames = await page.locator('iframe').evaluateAll(els => els.map(el => ({ title: el.title, sandbox: el.getAttribute('sandbox') })));
      const documentReadyState = await page.evaluate(() => document.readyState);
      const output = await page.locator('body').innerText().then(body => body.split('\n').filter(line => /加载|错误|网页预览|暂无|登陆|登录|失败|分享/.test(line)).slice(-20));
      rows.push({ surface, failed: true, frames, errors, responses, output, documentReadyState });
      await shot(page, `${surface}-failed`);
    } finally { await page.close(); }
  }
  const projectPage = await browser.newPage({ storageState: sessionState, viewport: { width: 1440, height: 900 } });
  try {
    await projectPage.goto(safeURL(completeId));
    await expect(projectPage.locator('[data-qc-ready=run-done]')).toBeVisible({ timeout: 40_000 });
    const retained = await projectPage.request.get(`${origin}/api/quick-creation/runs/${completeId}`, {
      headers: { Authorization: 'Bearer ' + accessToken, 'X-Client': 'admin' },
    });
    assert.equal(retained.status(), 200);
    const item = (await retained.json()).data;
    assert.ok(item.attachments.length > 0, 'Use the retained work with its original document');

    await projectPage.getByRole('button', { name: '在作品广场查看', exact: true }).click();
    await expect(projectPage).toHaveURL(`${origin}/showcase?type=video`);
    await projectPage.getByPlaceholder('搜索作品...').fill(item.title);
    const squareCard = projectPage.locator(`[data-video-shelf=showcase] [data-video-card="${completeId}"]`);
    await expect(squareCard).toBeVisible({ timeout: 25_000 });
    const guide = projectPage.locator('[aria-label="关闭高亮引导"]');
    let dismissedGuide = false;
    try { await squareCard.click({ timeout: 4_000 }); }
    catch (error) {
      if (!await guide.first().isVisible()) throw error;
      await projectPage.keyboard.press('Escape');
      await expect(guide.first()).toBeHidden();
      dismissedGuide = true;
      await squareCard.click();
    }
    const player = projectPage.getByRole('dialog').frameLocator('iframe');
    await expect(player.locator('#play-film')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => player.locator('#film-cover').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
    await shot(projectPage, 'showcase-retained-cover');
    await player.locator('#play-film').click();
    await expect.poll(() => player.locator('audio').evaluate(element => element.currentTime)).toBeGreaterThan(0.2);
    await player.getByRole('button', { name: '下一幕' }).click();
    await expect.poll(() => player.locator('audio').evaluate(element => element.currentTime)).toBeGreaterThan(1);
    await shot(projectPage, 'showcase-retained-video');
    rows.push({ surface: 'showcase', run: completeId, playsExistingVideo: true, dismissedGuide });

    await projectPage.goto(safeURL(completeId));
    await projectPage.getByRole('button', { name: '编辑新版本', exact: true }).click();
    await expect(projectPage).toHaveURL(`${origin}/quick-creation-agent?from=web-pages`);
    await expect(projectPage.locator('[data-qc=attachment-tray]')).toHaveAttribute('data-count', String(item.attachments.length));
    await expect(projectPage.locator('[data-qc=style-chip]')).toHaveAttribute('data-template', item.templateId);
    await expect(projectPage.locator('#qc-ask')).toHaveValue(item.briefUserRequests ?? item.ask ?? '');
    await projectPage.locator('[data-qc=output-chip]').click();
    const voice = projectPage.locator('[data-qc=narration-settings]');
    await expect(voice.locator('select option')).toHaveCount(8);
    await expect(voice.getByRole('option', { name: /湾湾小何/ })).toHaveCount(1);
    await expect(voice.getByRole('slider')).toBeVisible();
    await expect(voice.getByRole('button', { name: '试听', exact: true })).toBeEnabled();
    await shot(projectPage, 'edit-retains-settings');
    rows.push({ surface: 'edit-existing', run: completeId, attachments: item.attachments.length, style: item.templateId,
      requestsRetained: true, availableVoiceChoices: 8 });

    await projectPage.goto(safeURL(completeId));
    await expect(projectPage.locator('[data-qc-ready=run-done]')).toBeVisible();
    await projectPage.getByRole('button', { name: '返回快速创作首页', exact: true }).click();
    await expect(projectPage).toHaveURL(`${origin}/quick-creation-agent?from=web-pages`);
    await expect(projectPage.locator('[data-qc=landing]')).toBeVisible();
    await expect.poll(() => projectPage.locator('.qc-landing-background').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
    const generate = projectPage.locator('[data-qc=submit]');
    await expect(generate).toBeDisabled();
    await expect(generate).toHaveAttribute('data-block-reason', /稿件|想做什么/);
    await shot(projectPage, 'return-to-creation-home');
    rows.push({ surface: 'return-to-creation-home', run: completeId, keepsEntry: true, backgroundLoaded: true, emptyReasonVisible: true });
  } catch (error) {
    failures.push(error);
    rows.push({ surface: 'retained-creation-journey', failure: error.message.split('\n').slice(0, 8).join('\n') });
    await shot(projectPage, 'retained-creation-journey-failed');
  } finally { await projectPage.close(); }
  if (failures.length) throw new AggregateError(failures, `${failures.length} cloud playback scenario(s) failed`);
} finally {
  await writeFile(join(out, 'result.json'), JSON.stringify({ commit, origin, rows }, null, 2));
  await browser.close();
}
