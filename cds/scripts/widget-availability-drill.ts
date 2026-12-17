/** Isolated rehearsal. Loopback only, disposable state, a real child process
 * in place of Docker, the actual branch router, event stream and V13 bundle. */
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { chromium } from 'playwright';
import { createBranchRouter } from '../src/routes/branches.js';
import { branchEvents, nowIso } from '../src/services/branch-events.js';
import { BranchOperationCoordinator } from '../src/services/branch-operation-coordinator.js';
import { ContainerService } from '../src/services/container.js';
import { healPreviewService, observeRuntime, type ObservedContainer } from '../src/services/preview-healing.js';
import { MockShellExecutor } from '../src/services/shell-executor.js';
import { StateService } from '../src/services/state.js';
import { WorktreeService } from '../src/services/worktree.js';
import type { CdsConfig } from '../src/types.js';
import { buildWidgetScript } from '../src/widget-script.js';

const temp = mkdtempSync(path.join(tmpdir(), 'cds-drill-'));
const output = process.env.CDS_WIDGET_FIXTURE_OUTPUT || mkdtempSync(path.join(tmpdir(), 'cds-evidence-'));
mkdirSync(output, { recursive: true });
const listen = async (server: Server, port = 0) => {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
};
const cut = async (server: Server) => {
  if (!server.listening) return;
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
};
let worker: ChildProcess | undefined, port = 0, starts = 0, deploys = 0, peerVisits = 0;
const serviceFile = path.join(temp, 'preview.cjs');
writeFileSync(serviceFile, `
  let ready = false;
  const app = require('node:http').createServer((req,res) => { res.writeHead(ready ? 200 : 503); res.end(); });
  app.listen(Number(process.argv[2]), '127.0.0.1', () => process.send(app.address().port));
  process.on('message', msg => {
    if (msg === 'crash') process.exit(1);
    if (msg === 'stop') process.exit(0);
    if (msg === 'ready') { ready = true; process.send('ready'); }
  });`);
const observed: ObservedContainer = { containerName: 'isolated', containerId: 'e'.repeat(64), running: false, oomKilled: false };
async function start() {
  assert.ok(!worker);
  worker = fork(serviceFile, [String(port)], { execArgv: [], env: {}, stdio: ['ignore','ignore','ignore','ipc'] });
  [port] = await once(worker, 'message');
  observed.running = true;
}
async function ready() {
  worker!.send('ready'); await once(worker!, 'message');
}
async function kill(reason: 'stop' | 'crash') {
  worker!.send(reason);
  [observed.exitCode] = await once(worker!, 'exit');
  worker = undefined;
  observed.finishedAt = nowIso();
  observed.running = false;
}
const health = () => fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(1200) })
  .then(async res => { await res.text(); return res.ok; }).catch(() => false);
const primaryApp = express();
const primary = createServer(primaryApp);
const peer = createServer((req, res) => {
  if (req.url === '/healthz?probe=preview') {
    assert.ok(!req.headers.cookie && !req.headers.referer && !req.headers.authorization);
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } else if (req.url === '/project-list' && req.method === 'GET') {
    assert.equal(req.headers.referer, undefined);
    peerVisits++; res.end('Isolated standby project list');
  } else { res.writeHead(404); res.end(); }
});
const stateService = new StateService(path.join(temp, 'state.json'));
stateService.load();
const shell = new MockShellExecutor();
const ops = new BranchOperationCoordinator();
const branchId = 'drill', projectId = 'isolated', name = 'codex/availability-drill', sha = 'f'.repeat(40);
const events: Record<string, unknown>[] = [], errors: string[] = [];
const browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH, args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
const beginning = Date.now();
try {
  const peerPort = await listen(peer), primaryPort = await listen(primary);
  const base = 'http://127.0.0.1:' + primaryPort, backup = 'http://127.0.0.1:' + peerPort;
  writeFileSync(path.join(temp,'cds-instances.json'), JSON.stringify({ version: 1, cluster: { id: 'drill', authorityId: 'main' },
    instances: [{ id: 'main', name: 'main', role: 'primary', url: 'https://drill.example.test' },
      { id: 'backup', name: 'backup', role: 'standby', url: backup }] }));
  const config: CdsConfig = { repoRoot: temp, worktreeBase: temp, masterPort: primaryPort, workerPort: 5500,
    dockerNetwork: 'isolated', portStart: 10001, rootDomains: ['example.test'], previewDomain: 'example.test',
    publicBaseUrl: 'https://drill.example.test', sharedEnv: {}, jwt: { secret: 'local-fixture', issuer: 'drill' } };
  await start(); await ready();
  assert.ok(await health());
  stateService.addProject({ id: projectId, name: 'Isolated', slug: projectId, kind: 'git', createdAt: nowIso(), updatedAt: nowIso() });
  stateService.addBranch({ id: branchId, projectId, branch: name, worktreePath: temp, createdAt: nowIso(), status: 'running',
    githubCommitSha: sha, lastReadyAt: nowIso(), services: { web: { profileId: 'web', containerName: observed.containerName,
      containerId: observed.containerId, hostPort: port, status: 'running', deployedImage: 'ghcr.io/example/demo:sha-' + sha } } });
  const branch = stateService.getBranch(branchId)!, svc = branch.services.web;
  const publish = async () => {
    branch.status = svc.status === 'running' ? 'running' : svc.status === 'restarting' ? 'starting' : svc.status === 'stopped' ? 'idle' : 'error';
    stateService.save([{ kind: 'branches', id: branchId }]); await stateService.flush();
    branchEvents.emitEvent({ type: 'branch.updated', payload: { branchId, projectId, ts: nowIso(), patch: { status: branch.status, services: branch.services } } });
  };
  const tick = () => healPreviewService(branch, svc, { ...observed }, {
    eligible: () => true, inspect: async () => ({ ...observed }),
    acquire: () => {
      const decision = ops.begin({ branchId, projectId, kind: 'auto-restart', trigger: 'system', profileId: 'web' });
      return decision.status === 'started' ? decision.lease! : null;
    },
    release: (lease, result) => { ops.completeAll(lease, result); },
    persist: publish,
    start: async (_, check) => { check(); starts++; await start(); return true; },
    ready: async () => {
      assert.equal(await health(), false);
      await delay(4300);
      await ready();
      return health();
    },
  });
  primaryApp.use((req, res, next) => {
    if (req.method !== 'GET') {
      if (req.url.includes('/deploy') || req.url.includes('/rollback')) deploys++;
      res.sendStatus(405); return;
    }
    next();
  });
  primaryApp.use('/_cds/api', createBranchRouter({ stateService, shell, config, branchOperationCoordinator: ops,
    containerService: new ContainerService(shell, config), worktreeService: new WorktreeService(shell, temp) }));
  primaryApp.get('/preview', (_req, res) => res.type('html').send('<!doctype html><html lang="zh"><meta charset="utf-8"><body style="background:#21232c;color:#d1d6e5;font:16px system-ui;margin:24px"><strong>CDS · mycds 隔离演练</strong>' + buildWidgetScript(branchId, name, sha) + '</body></html>'));
  const context = await browser.newContext({ viewport: { width: 920, height: 760 },
    ...(process.env.PLAYWRIGHT_BROWSERS_PATH && { recordVideo: { dir: output, size: { width: 920, height: 760 } } }) });
  await context.route('**/*', route => [base,backup].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const page = await context.newPage();
  const video = page.video();
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/(deploy|rollback)(\/|$)/.test(new URL(req.url()).pathname)) {
      errors.push('Unexpected mutation during recovery');
    }
  });
  page.setDefaultTimeout(17500);
  await page.goto(base + '/preview');
  const widget = page.locator('#cds-v13-widget');
  const badge = widget.locator('.cds-status');
  const check = async (file: string, label: string, stay = 3200) => {
    try {
      await page.waitForFunction(expected => document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds-status')?.textContent === expected, label);
    } catch (error) {
      console.error('expected', label, 'observed', await badge.allTextContents(), 'errors', errors.slice(0,3));
      throw error;
    }
    if (file === '01-running') {
      if (!await widget.locator('.cds.x').count()) await widget.locator('.cds-fold').click();
      if (!await widget.locator('.cds.open').count()) await widget.locator('.cds-open').click();
    }
    await delay(400);
    assert.equal(await badge.innerText(), label);
    assert.equal(await widget.locator('.cds-head').innerText(), label);
    if (label !== '部署完成') {
      assert.equal(await widget.locator('.cds-rail').isVisible(), false);
      assert.equal(await widget.locator('[data-cds-recovery]').isVisible(), false);
    }
    events.push({ file, label, elapsedMs: Date.now() - beginning, starts, deploys });
    console.error(file, label, starts, deploys);
    await page.screenshot({ path: path.join(output, file + '.png') });
    await delay(stay - 400);
  };
  await check('01-running', '部署完成');
  await kill('stop');
  branch.lastStopSource = 'user'; branch.lastStoppedAt = nowIso(); svc.status = 'stopped';
  await publish();
  await Promise.all([tick(), tick()]);
  await check('02-user-stop','服务已停止');
  assert.equal(await widget.locator('.cds-branch-link').getAttribute('href'), 'https://drill.example.test/branches/isolated?branch=drill');
  assert.equal(await widget.locator('[data-act="redeploy"]').isVisible(), false);
  assert.equal(starts, 0);
  assert.equal(await health(), false);
  await start(); await ready(); branch.lastReadyAt = nowIso(); svc.status = 'running';
  await publish(); await check('03-resumed','部署完成');
  await kill('crash');
  assert.equal(observed.exitCode, 1);
  assert.equal(await health(), false);
  branch.lastStopSource = 'crash'; branch.lastStoppedAt = nowIso(); branch.status = 'error'; svc.status = 'error';
  await Promise.all([tick(), tick(), tick(), check('04-recovering','正在恢复', 3050)]);
  assert.equal(starts, 1);
  assert.ok(await health());
  await check('05-recovered','部署完成');
  observeRuntime(svc, false); await publish();
  await check('06-unknown','运行状态待确认');
  assert.equal(starts, 1);
  observeRuntime(svc, true, observed); await publish();
  await check('07-verified','部署完成');
  await cut(primary);
  await check('08-standby','当前站失联');
  const peerPage = context.waitForEvent('page');
  await widget.locator('.cds-alternate').click();
  const other = await peerPage;
  await other.waitForURL(backup + '/project-list');
  assert.equal(await other.locator('body').innerText(), 'Isolated standby project list');
  await other.close(); await page.bringToFront();
  await cut(peer);
  await check('09-both-down','主备暂不可达');
  assert.equal(await widget.locator('.cds-alternate').isVisible(), false);
  await listen(peer, peerPort);
  await check('10-standby-restored','当前站失联');
  assert.equal(await widget.locator('.cds-alternate').isVisible(), true);
  await listen(primary, primaryPort);
  await check('11-reconnected','部署完成');
  assert.equal(await widget.locator('.cds-alternate').isVisible(), false);
  assert.equal(starts, 1); assert.equal(deploys, 0); assert.equal(peerVisits, 1);
  assert.deepEqual(errors, []);
  assert.equal(ops.getActiveOperations(branchId).length, 0);
  await context.close();
  if (video) copyFileSync(await video.path(), path.join(output, 'drill.webm'));
  writeFileSync(path.join(output, 'drill.json'), JSON.stringify({ scope: 'isolated-loopback', events, starts, deploys, peerVisits, errors }, null, 2));
} finally {
  if (worker) worker.kill();
  await browser.close();
  await Promise.all([cut(primary), cut(peer)]);
  await stateService.flush();
  rmSync(temp, { recursive: true, force: true });
}
