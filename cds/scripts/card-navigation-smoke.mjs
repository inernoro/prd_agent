// Run after the Web build. Use the actual console bundle with isolated layout
// fixtures. No backend, credentials, deployment or network access required.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { isEventStream, resolveFixture } from './fixtures/mobile-layout-fixtures.mjs';

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const base = 'https://console.invalid';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [];
  let member = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (route.request().isNavigationRequest()) return route.fulfill({ path: dist + 'index.html' });
    const path = url.pathname.replace(/^\/_cds/, '');
    if (path.startsWith('/api/')) {
      if (isEventStream(path)) return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
      let json = resolveFixture(path) ?? {};
      if (member && path === '/api/auth/status') json = { ...json, user: { ...json.user, isSystemOwner: false } };
      return route.fulfill({ json });
    }
    if (existsSync(dist + path)) return route.fulfill({ path: dist + path });
    await route.abort();
  });
  await page.addInitScript(() => {
    window.zoom = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const result = animate.call(this, frames, options);
      const pseudo = options?.pseudoElement ?? '';
      if (/^::view-transition-(new|old)\(cds-/.test(pseudo)) {
        const card = pseudo.includes('old') ? frames.at(-1) : frames[0];
        window.zoom.push({ pseudo, transform: card.transform, clip: card.clipPath });
      }
      return result;
    };
  });
  const motion = () => page.evaluate(() => window.zoom);
  const expectZoom = async (number, direction, name = 'content') => {
    await page.waitForFunction(n => window.zoom.length >= n && !document.documentElement.classList.contains('cds-surface-motion'), number);
    const log = await motion();
    assert.equal(log.length, number);
    assert.equal(log.at(-1).pseudo, `::view-transition-${direction}(cds-${name})`);
    assert.ok(log.at(-1).clip?.startsWith('inset('));
    return log.at(-1);
  };
  await page.goto(base + '/project-list');
  const project = page.locator('[data-surface-card="project:fixture-project"] a[data-surface-route]');
  const search = page.getByRole('combobox', { name: '搜索分支、提交或标签' });
  const scope = page.getByRole('button', { name: '全局搜索项目、分支和操作' });
  const palette = page.getByRole('dialog', { name: '命令面板' });
  const branch = page.locator('[data-surface-card="branch:fixture-branch-alpha"]');
  await project.click();
  await branch.waitFor();
  const original = await expectZoom(1, 'new');
  assert.equal(await page.locator('.cds-topbar-actions .cds-palette-hint').count(), 0);
  await search.fill('alpha');
  await page.locator('#branch-search-options').waitFor();
  await scope.click();
  await palette.waitFor();
  assert.equal(await palette.locator('input').inputValue(), 'alpha');
  assert.equal(await page.locator('#branch-search-options').count(), 0);
  await page.keyboard.press('Escape');
  await search.fill('beta');
  await search.press('Control+k');
  await palette.waitFor();
  assert.equal(await palette.locator('input').inputValue(), 'beta');
  await page.keyboard.press('Escape');
  await search.clear();
  await search.press('Escape');
  await branch.press('Enter');
  await page.locator('.cds-branch-detail-drawer').waitFor();
  await expectZoom(2, 'new', 'detail');
  await page.keyboard.press('Escape');
  await expectZoom(3, 'old', 'detail');
  assert.ok(await branch.evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 900, height: 760 });
  await page.goBack();
  await project.waitFor();
  const collapsed = await expectZoom(4, 'old');
  assert.notEqual(collapsed.transform, original.transform);
  assert.ok(await project.evaluate(el => el === document.activeElement));
  await page.goForward();
  await branch.waitFor();
  const expanded = await expectZoom(5, 'new');
  assert.equal(expanded.transform, collapsed.transform);
  await page.getByRole('link', { name: 'CDS 项目列表', exact: true }).click();
  await project.waitFor();
  await expectZoom(6, 'old');
  await project.click();
  await branch.waitFor();
  await expectZoom(7, 'new');
  await page.locator('.cds-rail a[href="/project-list"]').first().click();
  await project.waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await project.click();
  await branch.waitFor();
  await page.goBack();
  await project.waitFor();
  assert.equal((await motion()).length, 7);
  member = true;
  await page.reload();
  await project.click();
  await search.waitFor();
  assert.equal(await scope.count(), 0);
  await search.press('Control+k');
  assert.equal(await palette.count(), 0);
  assert.deepEqual(errors, []);
  console.log('通过：合并搜索、权限、详情往返、窗口变化后退和前进、左栏和减少动效。');
} finally {
  await browser.close();
}
