// Chromium fixture, no credentials. Run after the web build. Use --saturation
// to verify concurrent HTTP/1.1 tabs with healthy multiplexed streams.
// Default simulates old servers, stalled headers, stalled frames and a reconnect.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { isEventStream, resolveFixture } from './fixtures/mobile-layout-fixtures.mjs';

const dist = resolve(process.env.CDS_TEST_DIST || fileURLToPath(new URL('../web/dist', import.meta.url)));
const saturation = process.argv.includes('--saturation');
const browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH });
const streams = new Set();
const errors = [];
let statusAttempts = 0, closedSilent = 0, branchAttempts = 0, recoveredReads = 0, standalone = 0, multiplexed = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (isEventStream(path) || path === '/api/activity-stream') {
    if (path === '/api/activity-stream') standalone++;
    streams.add(res);
    res.on('close', () => streams.delete(res));
    if (path === '/api/cds-events' && ++statusAttempts <= 2 && !saturation) {
      res.on('close', () => closedSilent++);
      // First socket: no headers. Second: headers but never a valid frame.
      if (statusAttempts === 1) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': pending\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': open\n\n');
    if (path === '/api/cds-events') {
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
    }
    if (path === '/api/branches/stream') {
      branchAttempts++;
      // Third page: an open branch socket whose first snapshot never arrives.
      if (branchAttempts === 3 && !saturation) return;
      const snapshot = structuredClone(resolveFixture('/api/branches'));
      const combined = saturation && req.url.includes('&activity=1');
      if (combined) { snapshot.activity = true; multiplexed++; }
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
      if (combined) res.write('event: activity\ndata: {"id":1,"path":"/api/branches","source":"ai","agent":"fixture-activity","branchId":"fixture-branch-alpha","ts":"2026-12-12T12:00:00.000Z"}\n\n');
    }
    return;
  }
  if (path.startsWith('/api/')) {
    const body = structuredClone(resolveFixture(path) || {});
    if (saturation && path === '/api/branches') body.branches[0].lastAiOccupantAt = new Date().toISOString();
    if (path === '/api/branches' && branchAttempts >= 4 && req.url.includes('&fresh=1')) {
      recoveredReads++;
      body.branches[0].branch = 'feature/recovered-from-list';
    }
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
try {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  // Use an actual HTTP server. Mocking via route.fulfill bypasses socket limits.
  for (let i = 0; i < 2; i++) {
    const page = await context.newPage();
    await page.goto(base + '/branches/fixture-project', { waitUntil: 'commit' });
    if (saturation) {
      const activity = page.locator('[data-branch-card-id="fixture-branch-alpha"] button[aria-expanded][title*="fixture-activity"]');
      await activity.click({ timeout: 5000 });
      await page.getByRole('dialog', { name: 'feature/alpha AI 操作记录' }).getByText('fixture-activity').first().waitFor({ timeout: 5000 });
    } else if (!i) await page.locator('[data-branch-card-id]').first().waitFor({ timeout: 5000 });
  }
  // Under load even the second tab's own card request can end up queued.
  const due = performance.now() + 5000;
  const expected = saturation ? 4 : 6;
  while (streams.size !== expected && performance.now() < due) await delay(20);
  assert.equal(streams.size, expected, 'unexpected HTTP/1.1 socket count for two branch tabs');
  assert.equal(standalone, saturation ? 0 : 2);
  assert.equal(multiplexed, saturation ? 2 : 0);
  const page = await context.newPage();
  const start = performance.now();
  await page.goto(base + '/project-list', { waitUntil: 'commit', timeout: 12000 });
  const link = page.locator('article a[href="/branches/fixture-project"]');
  await link.click({ timeout: 5000, trial: true });
  const projectClickMs = Math.round(performance.now() - start);
  if (!saturation) {
    const expires = performance.now() + 3000;
    while (closedSilent !== 2 && performance.now() < expires) await delay(20);
    assert.equal(closedSilent, 2);
    await Promise.all(context.pages().slice(0, 2).map(p => p.close()));
    await link.click();
    // The reconnect snapshot is deliberately stale. Only the authoritative
    // GET after successful reconnection can expose the changed branch name.
    const card = page.locator('[data-branch-card-id="fixture-branch-alpha"]');
    await card.getByText('feature/alpha', { exact: true }).first().waitFor({ timeout: 5000 });
    await card.getByText('feature/recovered-from-list', { exact: true }).first().waitFor({ timeout: 19000 });
    assert.equal(branchAttempts, 4);
    assert.ok(recoveredReads > 0);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ saturation, projectClickMs, closedSilent, branchAttempts, recoveredReads, standalone, multiplexed }));
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
