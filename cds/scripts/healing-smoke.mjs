// Offline UI smoke test. Uses only temporary files, a loopback server and the built CDS assets.
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright';
import { createHealingRouter } from '../src/routes/healing.ts';
import { LocalHealingStore } from '../src/services/healing-store.ts';
import { HealingService } from '../src/services/healing.ts';
import { resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'healing-dashboard-'));
const service = new HealingService(new LocalHealingStore(path.join(root, 'issues.json')));
const app = express();
app.use(express.json());
app.use('/api', (req, _res, next) => {
  req.cdsUser = { id: 'fixture-owner', isSystemOwner: true };
  req.cdsSession = {};
  next();
});
app.use('/api', createHealingRouter(service, true));
app.get('/api/auth/status', (_req, res) => res.json({
  ...resolveFixture('/api/auth/status'), healingAccess: true, healingObservations: true, improvementAccess: 'read',
}));
app.use('/api', (req, res) => {
  const endpoint = '/api' + req.path;
  if (isEventStream(endpoint)) { res.type('text/event-stream').send(': fixture\n\n'); return; }
  res.json(resolveFixture(endpoint) ?? {});
});
app.use(express.static(dist));
app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
const server = app.listen(0, '127.0.0.1');
let browser;
try {
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const at = Date.now();
  for (let i = 0; i < 100; i++) {
    service.capture({ source: 'http', operation: 'GET /branches/:id/resources/:resourceId/backups', priority: 2,
      projectId: 'fixture-project', branchId: 'preview-feature-database-backup-list-1234',
      code: 'http_500', evidence: { at: at - i, status: 500, requestId: i === 0 ? '7111bafc' : 'abcdef01' } });
  }
  for (let i = 1; i < 30; i++) {
    const [source, operation, code] = [
      ['deployment', '分支部署', 'build.compile.typescript'], ['browser', 'branch-detail', 'render'],
      ['job', '计划任务', 'timeout'], ['platform', 'infra-backup', 'task_failed'],
    ][i % 4];
    service.capture({ source, operation, code, projectId: source === 'platform' ? null : 'fixture-' + i,
      target: String(i), priority: 2, evidence: { at: at - i * 65_000 } });
  }
  await service.flush();
  assert.equal(await service.runAvailable(), 30);
  browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH || undefined, headless: true });
  for (const [width, height, theme] of [[1440, 960, 'dark'], [1280, 768, 'light'], [1024, 768, 'dark'],
    [768, 1024, 'light'], [390, 844, 'light'], [320, 680, 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.addInitScript(value => localStorage.setItem('cds_theme', value), theme);
    await page.goto(origin + '/status?view=healing');
    const take = async (suffix = '') => {
      if (process.env.HEALING_SCREENSHOTS) await page.screenshot({
        path: path.join(process.env.HEALING_SCREENSHOTS, 'healing-' + width + suffix + '.png'), animations: 'disabled',
      });
    };
    await page.locator('.heal-row[aria-pressed=true]').waitFor({ timeout: 15_000 }).catch(async error => {
      await take('-error');
      console.error(errors, (await page.locator('body').innerText()).slice(-350));
      throw error;
    });
    await page.getByText('只读诊断结果', { exact: true }).waitFor({ state: 'attached' });
    await page.evaluate(() => document.fonts.ready);
    await take();
    const overflow = async () => page.evaluate(() => Array.from(document.querySelectorAll(
      '.cds-main, .heal-board, .heal-surface, .heal-split-view, .heal-toolbar, .heal-map, .heal-points, .heal-stats, .heal-row',
    )).filter(node => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1).map(node => node.className));
    assert.deepEqual(await overflow(), [], 'overflow ' + width);
    assert.equal(await page.locator('.heal-stats strong').first().innerText(), '129');
    assert.equal(await page.locator('.heal-rows button').count(), 25);
    await page.getByRole('button', { name: '下一页' }).click();
    await page.getByText('第 2 页，共 2 页').waitFor();
    assert.equal(await page.locator('.heal-rows button').count(), 5);
    await page.getByRole('button', { name: /页面异常，/ }).click();
    await page.locator('.heal-filters').waitFor();
    assert.equal(await page.locator('.heal-rows button').count(), 8);
    await page.getByText('清空筛选').click();
    await page.getByLabel('请求 ID').fill('7111bafc');
    await page.getByRole('button', { name: '查询', exact: true }).click();
    await page.locator('.heal-filters').waitFor();
    assert.equal(await page.locator('.heal-rows button').count(), 1);
    await page.getByRole('button', { name: /备份列表查询失败/ }).click();
    await page.getByText('只读诊断结果', { exact: true }).waitFor();
    await page.locator('.heal-evidence summary').click();
    await page.getByText('请求 7111bafc', { exact: true }).waitFor();
    assert.deepEqual(await overflow(), [], 'detail overflow ' + width);
    if (width < 1024) {
      await take('-detail');
      await page.getByRole('button', { name: '返回列表' }).click();
      await page.locator('.heal-list').waitFor();
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(width + '×' + height, theme, 'OK');
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await service.close();
  await rm(root, { recursive: true, force: true });
}
