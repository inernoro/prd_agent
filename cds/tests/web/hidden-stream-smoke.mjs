// Run after building cds/web. Uses only a local HTTP/1.1 server and synthetic data.
// A real profile avoids Playwright's default focus emulation (all tabs visible).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { isEventStream, resolveFixture } from '../../scripts/fixtures/mobile-layout-fixtures.mjs';

const dist = resolve(process.env.CDS_TEST_DIST || fileURLToPath(new URL('../../web/dist', import.meta.url)));
const branch = '/api/branches';
const combined = process.argv.includes('--console-events');
const merged = new Set(), globalEvents = new Set(), errors = [];
let pendingStartup;
let resuming = false, replayCount = 0, restored = 0, standalone = 0;
function branches() {
  const result = structuredClone(resolveFixture(branch));
  result.branches[0].lastAiOccupantAt = new Date().toISOString();
  return result;
}
const server = createServer(async (req, res) => {
  const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
  const ts = new Date().toISOString();
  if (isEventStream(path) || path === '/api/activity-stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': open\n\n');
    if (path === '/api/activity-stream') standalone++;
    if (path === '/api/cds-events') {
      globalEvents.add(res);
      res.on('close', () => globalEvents.delete(res));
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ ts })}\n\n`);
    }
    if (path === branch + '/stream' && searchParams.get('activity') === '1') {
      merged.add(res);
      res.on('close', () => merged.delete(res));
      // Initial legacy response simulates an old controller. After reconnection the
      // new controller sends only a hint. Both must restore from authoritative GET.
      assert.equal(searchParams.get('snapshot'), 'hint');
      const initial = resuming
        ? { projectId: searchParams.get('project'), snapshot: 'hint', empty: false }
        : branches();
      res.write(`event: snapshot\ndata: ${JSON.stringify({ ...initial, activity: true })}\n\n`);
      if (combined && searchParams.get('consoleEvents') === '1') {
        const status = { type: 'self.status', ts, data: { headSha: 'test', currentBranch: 'main' } };
        res.write(`event: cds.global\ndata: ${JSON.stringify(status)}\n\n`);
      }
      if (resuming) for (let id = 1; id <= 200; id++) {
        const data = { id, ts, path: branch, source: 'ai', agent: 'replay-' + id, branchId: 'fixture-branch-alpha' };
        res.write(`event: activity\ndata: ${JSON.stringify(data)}\n\n`);
        replayCount++;
      }
    }
    return;
  }
  if (path.startsWith('/api/')) {
    const body = path === branch ? branches() : resolveFixture(path) || {};
    // Never complete the first tab's startup revalidation. Without cancellation
    // this can hold an identical GET in a second tab and overwrite resumed data.
    if (!pendingStartup && path === branch && !searchParams.has('fresh')) {
      pendingStartup = res;
      return;
    }
    if (resuming && path === branch && searchParams.get('fresh') === '1') {
      restored++;
      body.branches[0].branch = 'feature/recovered';
    }
    if (path.endsWith('/activity-logs')) body.logs = [{ id: '1', at: ts, type: 'branch.created', note: 'fixture-log' }];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  const file = /^\/assets\/[\w.-]+$/.test(path) ? path.slice(1) : 'index.html';
  try {
    const bytes = await readFile(resolve(dist, file));
    const mime = { '.css': 'text/css', '.js': 'application/javascript', '.woff2': 'font/woff2' };
    res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'text/html' });
    res.end(bytes);
  } catch { res.writeHead(404); res.end(); }
});
const profile = await mkdtemp(join(tmpdir(), 'cds-hidden-'));
const child = spawn(process.env.CDS_CHROMIUM_PATH || chromium.executablePath(), [
  '--headless', '--enable-automation', '--no-first-run', '--disable-background-networking',
  '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, '--window-size=1536,1000',
  ...(process.env.CDS_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
], { stdio: 'ignore' });
let browser, launchFailure;
child.once('error', error => { launchFailure = error; });
try {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const endpoint = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && child.exitCode === null && !launchFailure; i++) {
    if (await readFile(endpoint, 'utf8').catch(() => '')) break;
    await delay(50);
  }
  if (launchFailure) throw launchFailure;
  assert.equal(child.exitCode, null, 'Chromium exited early. Check CDS_CHROMIUM_PATH and browser sandbox support.');
  const [port, path] = (await readFile(endpoint, 'utf8')).split('\n');
  browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + path, { noDefaults: true });
  const context = browser.contexts()[0];
  context.setDefaultTimeout(6000);
  context.on('weberror', error => errors.push(error.error().message));
  const source = context.pages()[0] || await context.newPage();
  const card = page => page.locator('article[data-branch-card-id="fixture-branch-alpha"]');
  const link = source.locator('article a[href="/branches/fixture-project"]');
  const pages = [source];
  async function assertActive(active) {
    assert.equal(context.pages().length, 3);
    for (const page of pages) {
      const state = await page.evaluate(() => [
        document.visibilityState, document.hasFocus(), performance.getEntriesByType('navigation')[0].nextHopProtocol,
      ]);
      assert.deepEqual(state, [page === active ? 'visible' : 'hidden', page === active, 'http/1.1']);
    }
    const limit = performance.now() + 2000;
    const dedicated = combined ? 2 : 3;
    while ((globalEvents.size !== dedicated || merged.size !== 1) && performance.now() < limit) await delay(30);
    assert.equal(globalEvents.size, dedicated, 'keep one notification feed per tab');
    assert.equal(merged.size, 1, 'only the visible tab should hold a merged stream');
    assert.equal(standalone, 0);
  }
  await source.goto(base + '/project-list', { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 2; i++) {
    await source.bringToFront();
    const opened = context.waitForEvent('page');
    await link.click({ modifiers: ['ControlOrMeta'] });
    const peer = await opened;
    pages.push(peer);
    await peer.bringToFront();
    await card(peer).waitFor();
    if (!i) {
      for (let n = 0; !pendingStartup && n < 100; n++) await delay(20);
      assert.ok(pendingStartup, 'expected startup revalidation before hiding first branch tab');
    }
  }
  await source.bringToFront();
  await link.click();
  await card(source).waitFor();
  await assertActive(source);
  assert.ok(pendingStartup.destroyed, 'a hidden tab must cancel its pending startup read');
  const start = performance.now();
  await card(source).press('Enter');
  const detail = source.getByRole('dialog', { name: '分支详情' });
  await detail.locator('.cds-branch-detail-tabs').getByRole('button', { name: '日志', exact: true }).click();
  await detail.getByText('系统日志', { exact: true }).click();
  await detail.getByText('fixture-log').first().waitFor();
  const logMs = Math.round(performance.now() - start);
  let hiddenReads = 0;
  for (const page of pages.slice(1)) page.on('request', req => {
    if (!resuming && new URL(req.url()).pathname === branch) hiddenReads++;
  });
  await delay(16000); // span a complete fallback polling period
  assert.equal(hiddenReads, 0);
  await assertActive(source);
  const returned = pages[1];
  resuming = true;
  await returned.bringToFront();
  await card(returned).getByText('feature/recovered', { exact: true }).first().waitFor();
  await assertActive(returned);
  assert.ok(restored > 0);
  await card(returned).locator('button[aria-expanded][title*="replay-200"]').click();
  await returned.getByRole('dialog', { name: 'feature/recovered AI 操作记录' }).getByText('replay-200').first().waitFor();
  assert.equal(replayCount, 200);
  if (combined) {
    // Popups, unlike background tabs, all stay visible even without focus.
    // The regression used two sockets per popup and wedged every subsequent GET.
    for (const page of pages) if (page !== returned) await page.close();
    const windows = [returned];
    for (let i = 0; i < 2; i++) {
      const next = returned.waitForEvent('popup');
      await returned.evaluate(id => { window.open(location.href, id, 'popup,width=1350,height=900'); }, 'peer' + i);
      const peer = await next;
      await card(peer).waitFor();
      windows.push(peer);
    }
    const limit = performance.now() + 2500;
    while ((globalEvents.size || merged.size !== 3) && performance.now() < limit) await delay(30);
    assert.equal(merged.size, 3);
    assert.equal(globalEvents.size + standalone, 0);
    for (const page of windows) {
      assert.equal(await page.evaluate(() => document.visibilityState), 'visible');
      assert.equal(await page.evaluate(async () => (await fetch('/api/cds-system/perf-health', {
        signal: AbortSignal.timeout(3000),
      })).status), 200);
    }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ logMs, hiddenReads, restored, replayCount, global: globalEvents.size, merged: merged.size }));
} finally {
  if (browser) await browser.close();
  child.kill();
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
