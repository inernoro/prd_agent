// Run after the Web build. Use the actual console bundle with isolated layout
// fixtures. No backend, credentials, deployment or network access required.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { isEventStream, resolveFixture } from './fixtures/mobile-layout-fixtures.mjs';

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const base = 'https://console.invalid';
const evidence = process.env.CDS_CARD_EVIDENCE;
if (evidence) mkdirSync(evidence, { recursive: true });
const browser = await chromium.launch({ headless: true });
const viewport = { width: 1600, height: 960 };
const context = await browser.newContext({ viewport, serviceWorkers: 'block',
  recordVideo: evidence ? { dir: evidence, size: viewport } : undefined });
try {
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  let member = false;
  let rapidNavigation = false;
  let holdCards;
  let branchCount = 3;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (route.request().isNavigationRequest()) return route.fulfill({ path: dist + 'index.html' });
    const path = url.pathname.replace(/^\/_cds/, '');
    if (path.startsWith('/api/')) {
      if (isEventStream(path)) return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
      let json = resolveFixture(path) ?? {};
      if (path === '/api/projects' && url.searchParams.get('view') === 'cards') {
        if (holdCards) await holdCards;
        json = { ...json, projects: json.projects.map(p => ({ ...p, branchCount,
          repoSharing: { siblings: [{ id: 'sibling', name: 'CDS Self', scope: [] }] } })) };
      }
      if (rapidNavigation && path === '/api/projects') {
        const second = { ...json.projects[0], id: 'another', slug: 'another', name: '另一个项目', aliasName: '另一个项目' };
        json = { ...json, projects: [...json.projects, second] };
      }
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
  // A real pending response, not a race against a timeout. The return transition
  // must finish on the old cards before the next version is even available.
  async function returnBeforeResponse(go, number) {
    let release;
    holdCards = new Promise(resolve => { release = resolve; });
    const started = page.waitForRequest(request => request.url().includes('/api/projects?view=cards'));
    const oldCount = branchCount;
    try {
      await Promise.all([go(), started]);
      const collapsed = await expectZoom(number, 'old');
      assert.equal(await project.locator('.cds-project-branch-count').innerText(), oldCount + ' 分支');
      assert.equal(await inventory.inputValue(), '窄屏');
      assert.ok(await project.evaluate(el => document.activeElement === el));
      branchCount++;
      return collapsed;
    } finally {
      holdCards = undefined;
      release();
    }
  }
  // The cards can be nested in transparent grids and workspaces. Check the
  // first painted background behind them, not just the shell's declared color.
  const checkSurfaces = async (name, card) => {
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme });
      await page.locator('html[data-theme="' + colorScheme + '"]').waitFor();
      const { actual, expected } = await card.evaluate(node => {
        function backdrop(el) {
          for (; el; el = el.parentElement) {
            const color = getComputedStyle(el).backgroundColor;
            if (color !== 'rgba(0, 0, 0, 0)') return color;
          }
          return 'transparent';
        }
        const style = getComputedStyle(document.documentElement);
        const swatch = document.createElement('span').style;
        const surface = key => {
          swatch.color = 'hsl(' + style.getPropertyValue('--surface-' + key) + ')';
          return swatch.color;
        };
        return {
          actual: {
            rail: backdrop(document.querySelector('.cds-rail')),
            bar: backdrop(document.querySelector('.cds-topbar')),
            page: backdrop(node.parentElement),
            card: backdrop(node),
          },
          expected: { rail: surface('sunken'), bar: surface('sunken'), page: surface('base'), card: surface('raised') },
        };
      });
      assert.deepEqual(actual, expected, name + ' ' + colorScheme + ' ' + JSON.stringify({ actual, expected }));
      assert.equal(new Set([actual.rail, actual.page, actual.card]).size, 3);
      assert.ok(await page.locator('.cds-main').evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius) > 0));
      console.log(name, colorScheme, actual);
      if (evidence) await page.screenshot({ path: evidence + '/' + name + (colorScheme === 'light' ? '' : '-dark') + '.png' });
    }
  };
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
  const inventory = page.getByRole('searchbox', { name: '搜索项目或服务' });
  await inventory.waitFor();
  await checkSurfaces('projects', page.locator('[data-surface-card="project:fixture-project"]'));
  assert.equal(await page.getByRole('button', { name: '打开命令面板' }).count(), 0);
  await page.keyboard.press('/');
  assert.ok(await inventory.evaluate(el => el === document.activeElement));
  await inventory.fill('fixture');
  await scope.click();
  await palette.waitFor();
  assert.equal(await palette.locator('input').inputValue(), 'fixture');
  await page.keyboard.press('Escape');
  await inventory.fill('test');
  await inventory.press('Control+k');
  await palette.waitFor();
  assert.equal(await palette.locator('input').inputValue(), 'test');
  await page.keyboard.press('Escape');
  await inventory.clear();
  await inventory.fill('窄屏');
  assert.equal(await page.getByText('同仓', { exact: true }).count(), 0);
  await project.click();
  await branch.waitFor();
  const original = await expectZoom(1, 'new');
  await checkSurfaces('branches', branch);
  assert.equal(await page.locator('.cds-topbar-actions .cds-palette-hint').count(), 0);
  await search.fill('alpha');
  await page.locator('#branch-search-options').waitFor();
  await search.press('Tab');
  const preview = search.locator('xpath=ancestor::form').locator('button[type="submit"]');
  assert.ok(await preview.evaluate(el => document.activeElement === el));
  await preview.press('Tab');
  assert.ok(await scope.evaluate(el => document.activeElement === el));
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
  const collapsed = await returnBeforeResponse(() => page.goBack(), 4);
  await project.getByText('4 分支', { exact: true }).waitFor();
  assert.notEqual(collapsed.transform, original.transform);
  assert.ok(await project.evaluate(el => el === document.activeElement));
  await page.goForward();
  await branch.waitFor();
  const expanded = await expectZoom(5, 'new');
  assert.equal(expanded.transform, collapsed.transform);
  await returnBeforeResponse(() => page.getByRole('link', { name: 'CDS 项目列表', exact: true }).click(), 6);
  await project.getByText('5 分支', { exact: true }).waitFor();
  assert.equal(await inventory.inputValue(), '窄屏');
  // Clear this visit's saved filter before the separate two-project scenario.
  await inventory.clear();
  console.log('通过：列表读取挂起时，浏览器返回和面包屑均缩回原卡片，刷新后显示最新数据。');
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
  await inventory.waitFor();
  assert.equal(await scope.count(), 0);
  await inventory.press('Control+k');
  assert.equal(await palette.count(), 0);
  await project.click();
  await search.waitFor();
  assert.equal(await scope.count(), 0);
  await search.press('Control+k');
  assert.equal(await palette.count(), 0);
  // Dispatch both activations in one task so the first PUSH is in history
  // before React can commit the branch page. A breadcrumb must still open
  // the list, even though Back would now land on the other project's page.
  rapidNavigation = true;
  member = false;
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(base + '/project-list');
  await project.waitFor();
  const first = page.locator('[data-surface-card="project:another"] a[data-surface-route]');
  await first.waitFor();
  const paths = await page.evaluate(([a, b]) => [a, b].map(link => {
    link.click();
    return location.pathname;
  }), [await first.elementHandle(), await project.elementHandle()]);
  assert.deepEqual(paths, ['/branches/another', '/branches/fixture-project']);
  await branch.waitFor();
  await page.getByRole('link', { name: 'CDS 项目列表', exact: true }).click();
  await project.waitFor();
  assert.equal(new URL(page.url()).pathname, '/project-list');
  console.log('通过：连续点击两个项目后，面包屑返回列表。');

  // Exercise the built dashboard, including the two lazy imports. A bare
  // WebP URL can receive a cached login redirect from the deployed gateway.
  const mark = page.locator('.cds-topbar-brand .cds-navigation-mark');
  const sheets = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/assets\/(orbit|echo)(Sheet)?-/.test(path)) sheets.push(path);
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await page.reload();
  await mark.waitFor();
  await mark.hover();
  assert.deepEqual(sheets, []);
  await page.mouse.move(460, 320);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const animated = async (effect, opacity = '1') => {
    const image = page.locator(`.cds-topbar-brand [data-effect="${effect}"] > img`);
    const frame = await image.evaluate(img => ({
      webp: img.src.startsWith('data:image/webp;base64,'),
      width: img.naturalWidth,
      height: img.naturalHeight,
      animations: img.getAnimations().length,
      opacity: getComputedStyle(img).opacity,
    }));
    assert.deepEqual(frame, { webp: true, width: 768, height: 672, animations: 1, opacity });
  };
  await animated('orbit');
  assert.equal(sheets.length, 1);
  // Advance past the longest idle delay while the user still targets the logo.
  const image = mark.locator('img');
  const assertNoIdle = async () => {
    await image.waitFor({ state: 'detached' });
    await page.clock.fastForward(26_000);
    await page.waitForTimeout(200); // Allow the cached image to decode.
    assert.equal(await image.count(), 0);
  };
  await mark.hover();
  await assertNoIdle();
  const logo = page.locator('.cds-topbar-brand');
  const assertIdle = async () => {
    await page.clock.fastForward(26_000);
    await animated('orbit', '0.6');
  };
  await logo.click();
  // The click image is attached only after decoding. Waiting for detachment
  // first can succeed before the animation even starts.
  await animated('orbit');
  await page.mouse.move(460, 320);
  await image.waitFor({ state: 'detached' });
  await assertIdle();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.ok(await logo.evaluate(el => el.matches(':focus-visible')));
  await animated('orbit');
  await assertNoIdle();
  await page.keyboard.press('Tab');
  await assertIdle();
  assert.equal(sheets.length, 1);
  await page.locator('.cds-rail .cds-account-trigger').click();
  await page.locator('.cds-account-scale [data-ui-scale-option][data-active="false"]').first().click();
  await animated('echo');
  assert.equal(sheets.length, 2);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mark.locator('img').waitFor({ state: 'detached' });
  await mark.waitFor();
  console.log('通过：左上角流光与保存回声分开按需加载，减少动态效果时停播。');
  assert.deepEqual(errors, []);
  console.log('通过：合并搜索、权限、详情往返、窗口变化后退和前进、左栏和减少动效。');
} finally {
  await context.close();
  await browser.close();
}
