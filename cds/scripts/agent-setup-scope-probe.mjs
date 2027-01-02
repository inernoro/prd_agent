#!/usr/bin/env node
// Real dashboard → GlobalAgentAccess → dialog. Only transport responses are synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { startViteDevServer } from './lib/vite-dev-server.mjs';
import { resolveFixture, isEventStream, FIXTURE_PROJECT_ID } from './fixtures/mobile-layout-fixtures.mjs';

let browser;
let server;
const evidenceDir = process.env.CDS_AGENT_SETUP_EVIDENCE_DIR;
if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
try {
  server = await startViteDevServer();
  browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH || undefined });
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    context.setDefaultTimeout(15000);
    context.setDefaultNavigationTimeout(60000);
    const errors = [];
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    let projectMode = 'ok';
    let failedRequests = 0;
    let anonymousAuth = false;
    const releaseProjects = [];
    let issued = 0;
    let read = false;
    const sample = 'cdsp_' + 'fixture'.repeat(5);
    let projectRequestStarted;
    await context.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/auth/status' && anonymousAuth) {
        await route.fulfill({ json: { authenticated: false, enabled: true } });
        return;
      }
      if (pathname === `/api/projects/${FIXTURE_PROJECT_ID}/agent-keys`) {
        if (route.request().method() === 'POST') {
          issued++;
          assert.equal(route.request().postDataJSON().projectAccess, 'rw');
          await route.fulfill({ status: 201, json: { keyId: 'issued', plaintext: sample } });
        } else {
          const setupRead = { environment: 'cloud', at: new Date().toISOString() };
          await route.fulfill({ json: { canIssueRestrictedPermissions: true, keys: [
            { id: 'older', label: '旧工作区', usable: true, setupRead },
            ...(issued ? [{ id: 'issued', label: '新工作区', usable: true, setupRead: read ? setupRead : undefined }] : []),
          ] } });
        }
        return;
      }
      if (pathname === '/api/projects') {
        if (projectMode === 'wait') await new Promise(resolve => {
          releaseProjects.push(resolve);
          projectRequestStarted();
        });
        if (projectMode === 'fail' || projectMode === 'signed-out') {
          failedRequests++;
          await route.fulfill({ status: projectMode === 'signed-out' ? 401 : 503, json: { error: 'scope_probe_unavailable' } });
          return;
        }
        const projects = projectMode === 'empty' ? [] : [
          ...resolveFixture(pathname).projects.map(p => ({ ...p, githubRepoFullName: 'fixture/workspace' })),
          { id: 'cds-self', name: 'CDS Self', slug: 'cds-self' },
        ];
        await route.fulfill({ json: { projects, canManageProjects: true } });
        return;
      }
      await route.fulfill(isEventStream(pathname)
        ? { contentType: 'text/event-stream', body: ': fixture\n\n' }
        : { json: resolveFixture(pathname) ?? {} });
    });
    const openEntry = async (tools = true) => {
      if (width < 640) {
        await page.getByRole('button', { name: '打开导航菜单', exact: true }).click();
        await page.locator('.cds-mobile-drawer-panel').getByRole('button', { name: '接入 Agent', exact: true }).click();
      } else {
        await page.getByRole('button', { name: '接入 Agent', exact: true }).first().click();
      }
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      if (tools) await dialog.getByRole('button', { name: '更多工具', exact: true }).click();
      return dialog;
    };
    const open = async url => {
      await page.goto(server.url + url, { waitUntil: 'domcontentloaded' });
      return openEntry();
    };
    const copyPrompt = async dialog => {
      await dialog.getByRole('button', { name: '复制短接入口令', exact: true }).click();
      const prompt = await dialog.locator('pre').innerText();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), prompt);
      return new URL(prompt.match(/https?:\/\/[^，\s]+/)[0]);
    };
    const checkLayout = async name => {
      await page.evaluate(async () => {
        await Promise.all(document.getAnimations()
          .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().iterations))
          .map(animation => animation.finished.catch(() => {})));
      });
      const bounds = await page.getByRole('dialog').boundingBox();
      assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, 'Dialog exceeds the viewport');
      if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${name}-${width}.png`) });
    };

    await page.goto(server.url + '/project-list', { waitUntil: 'domcontentloaded' });
    let dialog = await openEntry(false);
    const action = name => dialog.getByRole('button', { name, exact: true });
    await action('复制接入指令').click();
    const promptUrl = async () => new URL((await page.evaluate(() => navigator.clipboard.readText())).match(/https?:\/\/[^，\s]+/)[0]);
    const automatic = await promptUrl();
    assert.equal(automatic.searchParams.get('target'), 'repository');
    assert.equal(automatic.searchParams.has('project'), false);
    await action('云端开发').click();
    assert.equal(await action('生成并复制').count(), 0);
    await action('本地开发').click();
    await checkLayout('repository');
    await action('审批方式').click();
    await action('返回接入').last().click();
    await page.keyboard.press('Escape');
    await page.goto(server.url + `/branches/${FIXTURE_PROJECT_ID}`, { waitUntil: 'domcontentloaded' });
    dialog = await openEntry(false);
    await action('复制接入指令').click();
    assert.equal((await promptUrl()).searchParams.get('project'), FIXTURE_PROJECT_ID);
    await action('云端开发').click();
    await action('生成并复制').waitFor();
    await action('云端开发').click();
    await checkLayout('cloud');
    assert.equal(issued, 0);
    // A denied clipboard write must not re-issue the key on retry or insert it in HTML.
    await page.evaluate(() => {
      const clipboard = navigator.clipboard;
      Object.defineProperty(clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new Error('denied')) });
    });
    await action('生成并复制').click();
    await action('重试复制').waitFor();
    assert.equal(issued, 1);
    assert.equal((await dialog.innerHTML()).includes(sample), false);
    await page.evaluate(() => { delete navigator.clipboard.writeText; });
    await action('重试复制').click();
    await action('已复制').waitFor();
    assert.equal(issued, 1);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText().then(t => t.startsWith('cdsp_'))), true);
    assert.equal((await dialog.innerHTML()).includes(sample), false);
    await action('查看接入状态').click();
    await dialog.getByText('等待项目读取回执').waitFor();
    await dialog.getByText(/旧工作区/).waitFor();
    read = true;
    await action('刷新状态').click();
    await dialog.getByText('已读取目标项目').waitFor();
    assert.equal(issued, 1);
    console.log(`PASS ${width}: repository selection, page scope, cloud issue and matching read receipt`);
    await page.keyboard.press('Escape');
    await page.goto(server.url + '/branches/not-visible', { waitUntil: 'domcontentloaded' });
    dialog = await openEntry(false);
    await dialog.getByText('目标项目不可用').waitFor();
    assert.equal(await action('复制接入指令').isEnabled(), false);
    await page.keyboard.press('Escape');

    dialog = await open('/cds-settings#auth');
    let url = await copyPrompt(dialog);
    assert.equal(url.searchParams.get('target'), 'system');
    assert.equal(url.searchParams.has('project'), false);
    console.log(`PASS ${width}: system task stays system with CDS Self present`);
    await dialog.getByRole('button', { name: '上手助手', exact: true }).click();
    const starter = dialog.locator('[data-agent-starter="true"]');
    await starter.getByRole('button').filter({ hasText: /经验/ }).first().click();
    await starter.getByRole('button').filter({ hasText: /产品|前端|后端|全栈|测试|运维/ }).first().click();
    await starter.getByRole('button', { name: '确认这些技能', exact: true }).click();
    await starter.getByRole('button', { name: '生成我的上手包', exact: true }).click();
    await starter.getByRole('button', { name: '复制启动提示词', exact: true }).click();
    const startup = await page.evaluate(() => navigator.clipboard.readText());
    url = new URL([...startup.matchAll(/https?:\/\/[^，\s]+/g)].map(match => match[0]).find(link => link.includes('/api/agent/setup.md?')));
    assert.equal(url.searchParams.get('target'), 'system');
    assert.equal(url.searchParams.get('mission'), 'auth');
    assert.equal(url.searchParams.has('project'), false);
    console.log(`PASS ${width}: Starter preserves system SSO scope through the actual clipboard`);
    await page.keyboard.press('Escape');

    dialog = await open('/branches/not-visible');
    await dialog.getByRole('alert').filter({ hasText: '当前项目不在可见列表中' }).waitFor();
    assert.equal(await dialog.locator('pre').count(), 0);
    await dialog.getByRole('combobox').selectOption(FIXTURE_PROJECT_ID);
    url = await copyPrompt(dialog);
    assert.equal(url.searchParams.get('project'), FIXTURE_PROJECT_ID);
    console.log(`PASS ${width}: unavailable page target blocks prompt until explicit selection`);
    await page.keyboard.press('Escape');

    // Open after the surrounding page has loaded so only modal discovery fails.
    await page.goto(server.url + `/branches/${FIXTURE_PROJECT_ID}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: width < 640 ? '打开导航菜单' : '接入 Agent', exact: true }).first().waitFor();
    projectMode = 'fail';
    dialog = await openEntry();
    await dialog.getByRole('alert').filter({ hasText: '项目范围暂时无法确认' }).waitFor();
    assert(failedRequests > 0);
    assert.equal(await dialog.locator('pre').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: '复制短接入口令', exact: true }).count(), 0);
    await checkLayout('scope-error');
    projectMode = 'wait';
    const waitingForProjects = new Promise(resolve => { projectRequestStarted = resolve; });
    await dialog.getByRole('button', { name: '重新读取项目', exact: true }).click();
    const copy = dialog.getByRole('button', { name: '正在确认项目范围', exact: true });
    await copy.waitFor();
    let requestTimer;
    try {
      await Promise.race([waitingForProjects, new Promise((_, reject) => {
        requestTimer = setTimeout(() => reject(new Error('Retry did not request the project scope')), 15000);
      })]);
    } finally { clearTimeout(requestTimer); }
    assert.equal(await copy.isEnabled(), false);
    await dialog.getByRole('status', { name: '读取项目接入说明', exact: true }).waitFor();
    assert.equal(await dialog.locator('pre').count(), 0, 'pending scope must not expose a ready prompt');
    projectMode = 'ok';
    assert(releaseProjects.length > 0);
    for (const release of releaseProjects.splice(0)) release();
    url = await copyPrompt(dialog);
    assert.equal(await dialog.getByRole('status', { name: '读取项目接入说明', exact: true }).count(), 0);
    assert.equal(url.searchParams.get('project'), FIXTURE_PROJECT_ID);
    console.log(`PASS ${width}: failed discovery → blocked retry → original project restored`);
    await checkLayout('scope-recovered');
    await page.keyboard.press('Escape');

    projectMode = 'empty';
    dialog = await open('/project-list');
    url = await copyPrompt(dialog);
    assert.equal(url.searchParams.get('target'), 'new');
    console.log(`PASS ${width}: genuine empty list still allows first project onboarding`);
    await page.keyboard.press('Escape');
    projectMode = 'signed-out';
    anonymousAuth = true;
    await page.goto(server.url + '/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '接入 Agent', exact: true }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '更多工具', exact: true }).click();
    url = await copyPrompt(dialog);
    assert.equal(url.searchParams.get('target'), 'new');
    console.log(`PASS ${width}: signed-out discovery still allows first project approval flow`);
    await page.keyboard.press('Escape');
    anonymousAuth = false;
    dialog = await open('/branches/not-visible');
    await dialog.getByRole('alert').filter({ hasText: '当前项目不在可见列表中' }).waitFor();
    assert.equal(await dialog.locator('pre').count(), 0);
    await dialog.getByRole('button', { name: /创建一个新项目/ }).click();
    url = await copyPrompt(dialog);
    assert.equal(url.searchParams.get('target'), 'new');
    console.log(`PASS ${width}: signed-out page target stays blocked until explicit new-project choice`);
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser?.close();
  server?.stop();
}
