// Manual CDS CI only. Render the real UI with in-memory examples for design
// review. No connection to a control plane and no changes to the web build.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { clickWithPointer, createMobileContext, finalizeVideo, launch } from '../../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';
import { build } from '../web/node_modules/vite/dist/node/index.js';
import { relationFixtures } from './fixtures/relation-fixtures.mjs';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const out = process.env.CDS_TOUR_EVIDENCE
  ? resolve(process.env.CDS_TOUR_EVIDENCE)
  : await mkdtemp(join(tmpdir(), 'cds-console-tour-'));
await mkdir(out, { recursive: true });
console.log('Console tour evidence:', out);
process.chdir(web); // Tailwind resolves its content paths from the web root.
const entry = join(web, 'review-entry.mjs');
const output = await build({
  configFile: false, envFile: false, root: web, publicDir: false, logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', __REVIEW_GRAPH__: JSON.stringify(relationFixtures().minimal) },
  esbuild: { jsx: 'automatic' }, resolve: { alias: { '@': join(web, 'src') } },
  plugins: [{
    name: 'standalone-review', enforce: 'pre',
    resolveId(id) { return id === entry ? id : null; },
    load(id) {
      if (id === entry) return "import '../scripts/fixtures/console-tour.mjs'; import './src/main.tsx';";
    },
    transform(source, id) {
      // A downloaded file has no server to resolve /branches/*. Preserve
      // browser back and forward and card transitions using hash history.
      if (id.endsWith('/lib/previewUrl.ts'))
        return source.replace('protocol: window.location.protocol, hostname: window.location.hostname',
          "protocol: 'https:', hostname: 'example.invalid'");
      if (id.endsWith('/components/layout/RouteMotion.tsx'))
        return source.replace('import { createBrowserHistory,', 'import { createHashHistory as createBrowserHistory,');
      // Settings uses an inner fragment. Keep the enclosing file route intact.
      if (id.endsWith('/pages/CdsSettingsPage.tsx'))
        return source.replace("window.location.hash.replace(/^#/, '')", "window.location.hash.split('#')[2] || ''")
          .replace('`#${activeTab}`', "window.location.hash.split('#').slice(0, 2).join('#') + '#' + activeTab");
    },
  }],
  build: {
    write: false, target: 'es2022', minify: 'esbuild', cssCodeSplit: false,
    lib: { entry, name: 'ConsoleReview', formats: ['iife'], fileName: 'demo' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const assets = [output].flat().flatMap(x => x.output);
const scripts = assets.filter(a => a.type === 'chunk');
assert.equal(scripts.length, 1);
const css = assets.filter(a => a.fileName.endsWith('.css')).map(a => Buffer.from(a.source).toString()).join('\n');
assert(css.includes('.cds-app-shell'));
const demo = join(out, 'CDS.html');
const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src data: blob:; base-uri 'none'; form-action 'none'";
await writeFile(demo, '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">'
  + '<meta http-equiv="Content-Security-Policy" content="' + csp + '"><meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<title>CDS · 离线界面演示</title><style>' + css.replace(/<\/style/gi, '<\\/style') + '</style></head>'
  + '<body><div id="root"></div><script>' + scripts[0].code.replace(/<\/script/gi, '<\\/script') + '</script></body></html>');
const config = { screenshot: { width: 1600, height: 960, deviceScaleFactor: 1 } };
const { browser, page } = await launch(config, { recordVideoDir: out });
const url = pathToFileURL(demo).href;
const errors = [], checks = [];
const card = '[data-surface-card="project:fixture-project"]';
const branch = '[data-surface-card="branch:fixture-project-0"]';
async function open(page) {
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => { errors.push(e.message); console.error(e.stack?.slice(0, 450)); });
  page.on('request', r => { if (/^https?:/.test(r.url())) errors.push('Unexpected external request to ' + new URL(r.url()).hostname); });
  page.on('console', m => {
    if (m.type() === 'error' && m.text().includes('[cds-dashboard] render failed')) {
      errors.push(m.text().slice(0, 300));
      console.error(m.text().slice(0, 300));
    }
  });
  await page.goto(url);
}
async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(780);
  const state = await page.evaluate(() => ({
    route: location.hash, scheme: document.documentElement.dataset.theme,
    text: (document.querySelector('.cds-main')?.innerText || '').trim().slice(0, 100),
    width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
    columns: document.querySelector('.cds-project-inventory-grid')
      ? getComputedStyle(document.querySelector('.cds-project-inventory-grid')).gridTemplateColumns.split(' ').length : null,
  }));
  checks.push({ name, ...state });
  console.log(name, JSON.stringify(state));
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', style: 'canvas[data-recording-pointer]{visibility:hidden}' });
}
try {
  await open(page);
  await page.locator(card).waitFor();
  await shot(page, 'projects');
  await page.locator('.cds-topbar-brand').hover();
  await page.waitForTimeout(1950);
  await clickWithPointer(page, page.locator(card + ' .cds-project-card-link'));
  await page.locator(branch).waitFor();
  await shot(page, 'branches');
  await clickWithPointer(page, page.locator(branch));
  await page.locator('.cds-branch-detail-drawer').waitFor();
  await shot(page, 'detail');
  await page.keyboard.press('Escape');
  await page.locator('.cds-branch-detail-drawer').waitFor({ state: 'hidden' });
  await page.goBack();
  await page.locator(card).waitFor();
  const rail = page.locator('.cds-rail');
  for (const theme of ['light', 'dark']) {
    const suffix = theme === 'dark' ? '-dark' : '';
    if (suffix) {
      await clickWithPointer(page, rail.locator('.cds-rail-theme-toggle'));
      await page.locator('html[data-theme=dark]').waitFor();
      await page.waitForTimeout(750);
      await shot(page, 'projects-dark');
      await clickWithPointer(page, page.locator(card + ' .cds-project-card-link'));
      await page.locator(branch).waitFor();
      await shot(page, 'branches-dark');
      await page.locator(branch).press('Enter');
      await page.locator('.cds-branch-detail-drawer').waitFor();
      await shot(page, 'detail-dark');
      await page.keyboard.press('Escape');
      await page.locator('.cds-branch-detail-drawer').waitFor({ state: 'hidden' });
    }
    for (const route of ['release-center', 'task-schedule', 'reports', 'status', 'code-reviews', 'engineering-planning', 'design', 'cds-settings', 'project-list']) {
      await clickWithPointer(page, rail.locator('a[href^="#/' + route + '"]').first());
      await page.waitForFunction(r => location.hash.startsWith('#/' + r), route);
      if (route !== 'project-list') await shot(page, route + suffix);
    }
    await page.locator(card).waitFor();
    await clickWithPointer(page, page.getByRole('button', { name: '全局搜索项目、分支和操作' }));
    const search = page.getByRole('dialog', { name: '命令面板' });
    await search.locator('input').fill('MAP');
    await shot(page, 'search' + suffix);
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'hidden' });
    await clickWithPointer(page, rail.locator('.cds-account-trigger'));
    await page.locator('.cds-account-menu').waitFor();
    await shot(page, 'account' + suffix);
    await page.keyboard.press('Escape');
    await page.locator('.cds-account-menu').waitFor({ state: 'hidden' });
  }
  await finalizeVideo(page, page.context(), out, 'walkthrough');
  const { page: mobile } = await createMobileContext(browser, config, { viewport: { width: 375, height: 812 }, recordVideoDir: out });
  try {
    await open(mobile);
    await mobile.locator(card).waitFor();
    await shot(mobile, 'mobile-projects');
    await mobile.locator('[aria-label="打开导航菜单"]:visible').tap();
    await mobile.locator('.cds-mobile-drawer.is-open[aria-hidden="false"]').waitFor();
    await shot(mobile, 'mobile-menu');
    await mobile.keyboard.press('Escape');
    await mobile.locator('.cds-mobile-drawer[aria-hidden="true"]:not(.is-open)').waitFor({ state: 'attached' });
    await mobile.locator(card + ' .cds-project-card-link').tap();
    await mobile.locator(branch).waitFor();
    await shot(mobile, 'mobile-branches');
  } finally { await finalizeVideo(mobile, mobile.context(), out, 'mobile'); }
  assert.equal(checks[0].columns, 5);
  assert.equal(checks.find(s => s.name === 'projects-dark')?.columns, 5);
  assert(checks.every(s => s.scheme === (s.name.endsWith('-dark') ? 'dark' : 'light')));
  assert(checks.every(s => s.text), 'A screen has no readable content');
  assert(checks.every(s => s.overflow <= 1));
  assert.deepEqual(errors, []);
} catch (err) {
  if (!page.isClosed()) {
    console.error(await page.locator('body').innerText().then(s => s.slice(0, 330)));
    await page.screenshot({ path: join(out, 'diagnostic.png') });
  }
  throw err;
} finally {
  await writeFile(join(out, 'screens.json'), JSON.stringify({ checks, errors }, null, 2));
  if (!page.isClosed()) await finalizeVideo(page, page.context(), out, 'walkthrough');
  await browser.close();
}
