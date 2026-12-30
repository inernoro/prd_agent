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
import { healingDayReader } from '../src/services/healing-day.ts';
import { HealingQueue } from '../src/services/healing-queue.ts';
import { localDiagnosticAgent } from '../src/services/healing-agent.ts';
import { resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'healing-dashboard-'));
const store = new LocalHealingStore(path.join(root, 'issues.json'));
const service = new HealingService(store);
const queue = new HealingQueue(store);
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
  const capture = (i, priority = 2) => {
    const [source, operation, code] = [
      ['deployment', '分支部署', 'build.compile.typescript'], ['browser', 'branch-detail', 'render'],
      ['job', '计划任务', 'timeout'], ['platform', 'infra-backup', 'task_failed'],
    ][i % 4];
    return service.capture({ source, operation, code, projectId: source === 'platform' ? null : 'fixture-' + i,
      target: String(i), priority, evidence: { at: at - i * 55_000 } });
  };
  for (let i = 1; i < 29; i++) capture(i);
  await service.flush();
  browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH || undefined, headless: true });
  // Exercise actual queue transitions, including a completion faster than a refresh.
  const player = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
  const faults = [];
  player.on('pageerror', error => faults.push(error.message));
  await player.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  await player.goto(origin + '/status?view=healing');
  await player.locator('[data-lane=waiting] .pulse-ticket').first().waitFor();
  const monitorNav = player.getByRole('navigation', { name: '监控视图' });
  assert.equal(await monitorNav.locator('[aria-current=page]').innerText(), '自愈中心');
  assert.equal(await monitorNav.getByRole('link', { name: '持续优化' }).count(), 0);
  const first = await queue.claim(localDiagnosticAgent.name);
  assert.equal(first.task.count, 100);
  const selector = '[data-issue="' + first.task.id + '"]';
  const original = await player.locator('[data-lane=waiting] ' + selector).elementHandle();
  await original.focus();
  // A new high-priority ticket arrives during the very same refresh as the claim.
  const incoming = capture(29, 1);
  await service.flush();
  const checkTransfer = async lane => {
    const before = await original.boundingBox();
    const moving = player.locator('[data-lane=' + lane + '] .pulse-transfer' + selector);
    await moving.waitFor({ state: 'attached', timeout: 8_000 });
    const mid = await moving.evaluate((card, { firstButton, before }) => {
      const animation = card.getAnimations().find(a => a.effect.getKeyframes().some(k => k.transform));
      const { delay, duration } = animation.effect.getTiming();
      for (const a of card.closest('.pulse-lanes').getAnimations({ subtree: true })) {
        if (a.effect.getKeyframes().some(k => k.transform)) a.currentTime = delay + duration * .25;
      }
      const box = card.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      const source = document.elementFromPoint(before.x + 12, before.y + before.height / 2);
      return {
        same: card === firstButton, focused: card === document.activeElement,
        vacated: !source.closest('.pulse-ticket'),
        visible: card.contains(top) && getComputedStyle(card).opacity === '1',
        count: document.querySelectorAll('.pulse-ticket').length, x: box.x,
      };
    }, { firstButton: original, before });
    assert(mid.same && mid.visible && mid.focused, 'the original button must stay interactive and focused across lanes');
    assert(mid.vacated, 'the source slot stays open while the ticket lifts out');
    assert.equal(mid.count, 30, 'no cloned ticket in flight');
    if (lane === 'done') {
      // Firefox can report a slightly different bounding height for a translated
      // slot. Reproduce a subpixel change without changing the row's layout.
      const continued = await moving.evaluate(async card => {
        const flight = card.getAnimations().find(a => a.effect.getKeyframes().some(k => k.transform));
        flight.pause();
        const waiting = document.querySelector('[data-lane=waiting] .pulse-cards');
        const sample = waiting.querySelector('.pulse-slot');
        sample.style.transform = 'scaleY(1.0001)';
        waiting.scrollTop = waiting.clientHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        sample.style.removeProperty('transform');
        const active = waiting.scrollTop > 0 && flight.playState === 'paused' && card.classList.contains('pulse-transfer');
        if (active) flight.play();
        return active;
      });
      assert(continued, 'scrolling the waiting column must not interrupt a transfer between the other columns');
    }
    await moving.waitFor({ state: 'detached' });
    const landed = player.locator('[data-lane=' + lane + '] ' + selector);
    assert(await landed.evaluate((card, firstButton) => card === firstButton, original));
    assert(before.x < mid.x && mid.x < (await landed.boundingBox()).x, 'travel from the old lane to the next');
  };
  await checkTransfer('running');
  assert.equal(await player.locator('[data-lane=waiting] .pulse-ticket').first().getAttribute('data-issue'), incoming);
  assert(await queue.complete(first, await localDiagnosticAgent.diagnose(first.task, new AbortController().signal)));
  await checkTransfer('done');
  await original.dispose();
  await player.getByRole('button', { name: '暂停实时刷新' }).click();
  // Keyboard navigation to a row outside the visible window should restore its contents.
  for (const [list, content] of [['[data-lane=waiting] .pulse-ticket', 'strong'], ['button.pulse-record', 'time']]) {
    const buttons = player.locator(list);
    await buttons.last().focus();
    await buttons.last().locator(content).waitFor();
    await buttons.first().focus();
  }
  assert.equal(await service.runAvailable(), 29);
  await player.getByRole('button', { name: '为什么需要感知' }).click();
  await player.getByRole('dialog').getByText('区分诊断和恢复').waitFor();
  const guide = await player.getByRole('dialog').boundingBox();
  assert(Math.abs(guide.x + guide.width / 2 - 720) < 1 && Math.abs(guide.y + guide.height / 2 - 450) < 1,
    'help should stay centered during its entrance ' + JSON.stringify(guide));
  await player.keyboard.press('Escape');
  await player.getByRole('dialog').waitFor({ state: 'hidden' });
  await player.getByRole('button', { name: '选择时间范围' }).click();
  await player.getByRole('menuitem', { name: '15 分钟' }).click();
  await player.getByText('每 15 秒', { exact: true }).waitFor();
  await player.getByRole('button', { name: '上一时段' }).click();
  assert.equal(await player.locator('.pulse-metrics strong').first().innerText(), '13');
  await player.getByRole('button', { name: '下一时段' }).click();
  assert.equal(await player.locator('[data-lane=waiting] [data-issue]').count(), 29);
  const grid = player.locator('.pulse-grid');
  const firstCell = await grid.evaluate(button => {
    const { width, height } = button.querySelector('svg').viewBox.baseVal;
    return { x: button.clientWidth * 8 / width, y: button.clientHeight * 8 / height };
  });
  await grid.hover({ position: firstCell });
  await player.locator('.pulse-tip').waitFor();
  assert.equal(await player.locator('.pulse-lanes [data-active=true]').count(), 1);
  assert.equal(await player.locator('.pulse-record[data-active=true]').count(), 1);
  assert.equal(await grid.locator('path[data-muted=false][data-cells]').getAttribute('data-cells'), '1');
  const gap = { ...firstCell, x: firstCell.x * 2 };
  await grid.hover({ position: gap });
  await player.locator('.pulse-tip').waitFor({ state: 'hidden' });
  await grid.click({ position: gap });
  assert.equal(await player.getByRole('dialog').count(), 0, 'space between two matrix cells has no issue');
  await player.getByRole('button', { name: '恢复实时刷新' }).click();
  await player.waitForFunction(() => document.querySelectorAll('[data-lane=done] [data-issue]').length === 30);
  await player.getByRole('button', { name: '筛选问题' }).click();
  await player.getByRole('menuitem', { name: '接口失败' }).click();
  assert.equal(await player.locator('[data-issue]').count(), 1);
  await player.getByRole('button', { name: '显示方式' }).click();
  await player.getByRole('menuitem', { name: '紧凑卡片' }).click();
  await player.locator('.pulse-lanes[data-compact=true]').waitFor();
  assert.equal(await grid.locator('path[data-cells]').getAttribute('data-cells'), '100');
  await grid.click({ position: firstCell });
  await player.getByRole('dialog').getByText('只读诊断结果', { exact: true }).waitFor();
  await player.keyboard.press('Escape');
  await player.getByRole('dialog').waitFor({ state: 'hidden' });
  // Unavailable data may be shown as stale. Permission loss must remove it immediately.
  await player.route('**/api/healing/live', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await player.getByText(/读取失败，当前显示上次/).waitFor();
  assert.equal(await player.locator('[data-issue]').count(), 1);
  await player.route('**/api/healing/live', route => route.fulfill({ status: 403, json: { error: 'forbidden' } }));
  await player.getByText(/当前会话已无法读取/).waitFor();
  assert.equal(await player.locator('[data-issue]').count(), 0);
  assert.deepEqual(faults, []);
  await player.close();
  console.log('queue transfers, pause/resume, scope, details, stale data and permission loss OK');
  const past = ['a', 'b', 'a'].map((branchId, i) => ({
    id: 'dr_' + String(i).padStart(24, '0'), branchId, projectId: 'earlier', status: 'failed',
    finishedAt: new Date(at - (i + 1) * 3600_000).toISOString(), failure: { code: 'cds.start.memory_timeout' },
  }));
  service.start(healingDayReader({
    getState: () => ({ branches: { a: {}, b: {} }, deploymentRuns: past }),
  }, { list: () => [{ name: '基础设施健康', status: 'attention' }] }, null, at));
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
    await page.locator('.pulse-lanes [data-issue]').first().waitFor({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    await take('-live');
    const spill = await page.evaluate(() => [...document.querySelectorAll(
      '.cds-main, .pulse-screen, .pulse-list-tools, .pulse-metrics, .pulse-lane, .pulse-heading, .pulse-ticket, .pulse-day',
    )].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    assert.deepEqual(spill, [], 'live overflow ' + width);
    assert.equal(await page.locator('.pulse-period b').innerText(), '24 小时');
    await page.locator('.pulse-day').getByText('1 项需关注').waitFor();
    await page.getByLabel('搜索问题').fill('启动等待内存超时');
    assert.deepEqual(await page.locator('.pulse-metrics strong').allInnerTexts(), ['3', '2', '1']);
    await page.getByRole('button', { name: '查看 24 小时感知与成效' }).click();
    await page.locator('.pulse-review summary').filter({ hasText: '启动等待内存超时 · 2 个分支 · 3 次' }).waitFor();
    // Exercise a proposal receipt entirely offline without changing the live sample or the verified totals.
    await page.route('**/api/healing/issues/*', async route => {
      const response = await route.fetch();
      const issue = await response.json();
      await route.fulfill({ response, json: { ...issue, investigation: {
        stage: 'submitted', pr: { number: 123, sha: 'a'.repeat(40),
          proof: { reproduction: 'b'.repeat(40), fix: 'a'.repeat(40), assertions: 4 } },
      } } });
    }, { times: 1 });
    await page.locator('.pulse-review details button').first().click();
    await page.getByText('历史记录未进入实时诊断队列', { exact: true }).waitFor();
    const link = page.getByRole('dialog').getByRole('link', { name: 'PR #123' });
    assert.equal(await link.getAttribute('href'), 'https://github.com/inernoro/prd_agent/pull/123');
    await page.getByRole('dialog').getByText(/线上恢复尚未核验/).waitFor();
    assert.equal(await page.locator('.heal-evidence li').count(), 2);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByLabel('搜索问题').fill('7111bafc');
    assert.equal(await page.locator('[data-issue]').count(), 1);
    assert.equal(await page.locator('.pulse-metrics strong').first().innerText(), '100');
    await page.locator('.pulse-grid').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').getByText('只读诊断结果', { exact: true }).waitFor();
    const box = await page.getByRole('dialog').boundingBox();
    assert(box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0 && box.y + box.height <= height + 1,
      'detail outside viewport ' + width + ' ' + JSON.stringify(box));
    await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: '打开问题池' }).click();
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
    if (width === 1280 || width === 320) {
      const quiet = { ...await service.live(), issues: [] };
      await page.route('**/api/healing/live', route => route.fulfill({ json: quiet }));
      await page.goto(origin + '/status?view=healing');
      await page.locator('.pulse-task-table [data-status=attention]').getByText('基础设施健康').waitFor();
      assert.deepEqual(await page.locator('.pulse-metrics strong').allInnerTexts(), ['0', '0', '0']);
      assert.equal(await page.locator('[data-issue]').count(), 0);
      await page.getByLabel('搜索问题').fill('内存');
      await page.locator('.pulse-table').getByText('没有匹配的问题').waitFor();
      assert.equal(await page.locator('.pulse-task-table').count(), 0);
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
