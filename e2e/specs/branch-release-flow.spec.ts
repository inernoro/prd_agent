import { test, expect, type Page } from '@playwright/test';
import { installOperationsFixtures, openReleaseSettings, run } from '../fixtures/admin-operations.mjs';

function releaseRequest(targetId: string) {
  return {
    path: '/api/releases/branches/compat-branch/runs', method: 'POST',
    body: { targetId, previewUrl: 'https://example.test', preflightId: 'compat-preflight', expectedCommitSha: run.commitSha },
  };
}

test.beforeEach(async ({ browser, page }, info) => {
  info.annotations.push({ type: 'engine-version', description: browser.version() });
  page.on('pageerror', error => info.annotations.push({ type: 'pageerror', description: error.message }));
});
test.afterEach(async ({}, info) => {
  expect(info.annotations.filter(x => x.type === 'pageerror')).toEqual([]);
});

async function branchCard(page: Page) {
  await page.goto('http://127.0.0.1:5273/project-list');
  await page.getByText('窄屏样例项目', { exact: true }).first().click();
  const card = page.locator('[data-branch-card-id="compat-branch"]');
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: '预览', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '发布到', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '预览更多操作', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '发布到', exact: true })).toHaveCount(0);
  const release = page.getByRole('menuitem', { name: /^发布到/ });
  await expect(release).toContainText('当前分支 · 逐目标发布');
  await release.click();
  return page.getByRole('dialog', { name: '发布到', exact: true });
}

for (const width of [1440, 390, 320]) for (const theme of ['light', 'dark']) {
  test(`分支卡片 ${width} ${theme} 选择环境后预检并主动提交`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const fixture = await installOperationsFixtures(page);
    fixture.setPreflightPass(true);
    fixture.setReleaseTargets([{ id: 'compat-target', projectId: 'fixture-project', name: '预发环境', type: 'site', isEnabled: true }]);
    await page.addInitScript(t => localStorage.setItem('cds_theme', t), theme);
    const dialog = await branchCard(page);
    if (width === 320) await page.evaluate(() => document.documentElement.style.fontSize = '200%');
    const option = dialog.getByRole('button', { name: '发布到 预发环境', exact: true });
    await option.scrollIntoViewIfNeeded();
    const bounds = await option.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await expect(dialog.getByText('选择发布环境，查看检查结果后开始发布。')).toBeVisible();
    const onboarding = dialog.getByRole('button', { name: '接入新环境', exact: true });
    await onboarding.scrollIntoViewIfNeeded();
    // 按钮边界在屏内仍可能有 nowrap 文字溢出；检查实际内容宽度。
    expect(await onboarding.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true);
    const record = dialog.getByRole('link', { name: '发布记录', exact: true });
    await record.scrollIntoViewIfNeeded();
    expect(await record.evaluate(link => link.scrollWidth <= link.clientWidth)).toBe(true);
    await option.scrollIntoViewIfNeeded();
    const optionBox = await option.boundingBox();
    const titleBox = await dialog.getByRole('heading', { name: '发布到', exact: true }).boundingBox();
    const footerBox = await record.boundingBox();
    expect(optionBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height);
    expect(optionBox!.y + optionBox!.height).toBeLessThanOrEqual(footerBox!.y);
    expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('branch-release-environments.png') });
    await dialog.getByRole('button', { name: '发布到 预发环境', exact: true }).click();
    const submit = dialog.getByRole('button', { name: '开始发布', exact: true });
    await expect(submit).toBeEnabled();
    expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
    await submit.click();
    await expect(page.getByRole('dialog', { name: '发布成功', exact: true })).toBeVisible();
    expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toEqual([releaseRequest('compat-target')]);
    await page.screenshot({ path: info.outputPath('branch-release-success.png') });
  });
}

test('Agent 接入环境后在原窗口出现，排除其他项目、停用与归档环境', async ({ page }) => {
  const fixture = await installOperationsFixtures(page);
  fixture.setPreflightPass(true);
  fixture.setReleaseTargets([
    { id: 'foreign', name: '其他项目', projectId: 'other', isEnabled: true },
    { id: 'disabled', name: '停用环境', projectId: 'fixture-project', isEnabled: false },
    { id: 'archived', name: '归档环境', projectId: 'fixture-project', isEnabled: true, lifecycle: 'archived' },
  ]);
  const dialog = await branchCard(page);
  await expect(dialog.getByText(/还没有发布环境/)).toBeVisible();
  // Agent 与 UI 共用同一个登记及列表合同；写入全部由测试夹具隔离。
  const registered = await page.evaluate(async () => {
    const response = await fetch('/api/releases/targets', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Agent 新接入环境', projectId: 'fixture-project', environment: 'staging', isCanonical: false, host: 'new.example.test', port: 22, user: 'deploy', privateKeyRef: 'test-key-reference', appPath: '/srv/example', strategy: { mode: 'project-script', scriptFile: 'cds-release.sh' }, healthcheckUrl: 'https://new.example.test' }) });
    return response.status;
  });
  expect(registered).toBe(201);
  await expect(dialog.getByRole('button', { name: '发布到 Agent 新接入环境' })).toBeVisible({ timeout: 10000 });
  await expect(dialog.getByRole('button', { name: /发布到 (其他项目|停用环境|归档环境)/ })).toHaveCount(0);
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
  await dialog.getByRole('button', { name: '发布到 Agent 新接入环境', exact: true }).click();
  await dialog.getByRole('button', { name: '开始发布', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '发布成功', exact: true })).toBeVisible();
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toEqual([releaseRequest('compat-new-environment')]);
});

test('预检失败不会发布，修复后重新选择环境只发布一次', async ({ page }) => {
  const fixture = await installOperationsFixtures(page);
  fixture.setReleaseTargets([{ id: 'compat-target', projectId: 'fixture-project', name: '测试环境', isEnabled: true }]);
  const dialog = await branchCard(page);
  await dialog.getByRole('button', { name: '发布到 测试环境', exact: true }).click();
  const blocker = dialog.getByText(/阻断 · 隔离预检失败/);
  const submit = dialog.getByRole('button', { name: '开始发布', exact: true });
  await expect(blocker).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
  // 后台环境刷新不能抹掉检查失败的反馈。
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(blocker).toBeVisible();
  fixture.setPreflightPass(true);
  await dialog.getByRole('button', { name: '发布到 测试环境', exact: true }).click();
  await submit.click();
  await expect(page.getByRole('dialog', { name: '发布成功', exact: true })).toBeVisible();
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(1);
});

test('快速重复选择只受理一次发布', async ({ page }) => {
  const fixture = await installOperationsFixtures(page);
  fixture.setPreflightPass(true);
  fixture.setReleaseTargets([{ id: 'compat-target', projectId: 'fixture-project', name: '测试环境', isEnabled: true }]);
  const dialog = await branchCard(page);
  await dialog.getByRole('button', { name: '发布到 测试环境', exact: true }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  const submit = dialog.getByRole('button', { name: '开始发布', exact: true });
  await expect(submit).toBeEnabled();
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
  await submit.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(page.getByRole('dialog', { name: '发布成功', exact: true })).toBeVisible();
  expect(fixture.writes.filter(x => x.path.endsWith('/preflight'))).toHaveLength(1);
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(1);
});

test('检查期间关闭窗口不会在后台开始发布', async ({ page }) => {
  const fixture = await installOperationsFixtures(page);
  fixture.setReleaseTargets([{ id: 'compat-target', projectId: 'fixture-project', name: '测试环境', isEnabled: true }]);
  let finishCheck!: () => void;
  let observed!: () => void;
  let served!: () => void;
  const gate = new Promise<void>(resolve => { finishCheck = resolve; });
  const entered = new Promise<void>(resolve => { observed = resolve; });
  const finished = new Promise<void>(resolve => { served = resolve; });
  await page.route('**/api/releases/branches/compat-branch/preflight', async route => {
    observed();
    await gate;
    try { await route.fulfill({ json: { ok: true, checks: [] } }); }
    finally { served(); }
  });
  const dialog = await branchCard(page);
  await dialog.getByRole('button', { name: '发布到 测试环境', exact: true }).click();
  await entered;
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(dialog).not.toBeVisible();
  finishCheck();
  await finished;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  expect(fixture.writes.filter(x => x.path.endsWith('/runs'))).toHaveLength(0);
});

for (const terminal of ['success', 'failed']) test(`运行中发布通过实际 SSE 协议更新为 ${terminal}，重连保留历史日志`, async ({ page }) => {
  const fixture = await installOperationsFixtures(page);
  fixture.setPreflightPass(true);
  fixture.setReleaseTargets([{ id: 'compat-target', projectId: 'fixture-project', name: '流式测试环境', isEnabled: true }]);
  const boot = { seq: 1, at: new Date().toISOString(), level: 'info', message: 'STREAM_BOOT_HISTORY' };
  const next = { ...boot, seq: 2, message: 'STREAM_LIVE_APPEND' };
  const running = { releaseId: 'stream-run', projectId: 'fixture-project', branchId: 'compat-branch', targetId: 'compat-target', status: 'running', startedAt: boot.at, seq: 1, logs: [boot], steps: [] };
  let starts = 0;
  await page.route('**/api/releases/branches/compat-branch/runs', route => { starts++; return route.fulfill({ json: { run: running } }); });
  let streams = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  await page.route('**/api/releases/runs/stream-run/stream?*', async route => {
    streams++;
    const headers = { 'access-control-allow-origin': new URL(route.request().url()).origin, 'access-control-allow-credentials': 'true' };
    if (streams === 1) {
      expect(new URL(route.request().url()).searchParams.get('afterSeq')).toBe('1');
      await route.fulfill({ contentType: 'text/event-stream', headers, body: 'retry: 100\n\n' + event('snapshot', { run: running, logs: [] }) + event('release.log', { releaseId: running.releaseId, log: next }) });
      return;
    }
    await gate;
    await route.fulfill({ contentType: 'text/event-stream', headers, body: event('snapshot', { run: { ...running, seq: 2, logs: [] }, logs: [] }) + event('release.status', { releaseId: running.releaseId, run: { ...running, status: terminal, finishedAt: new Date().toISOString(), seq: 2 } }) });
  });
  const dialog = await branchCard(page);
  await dialog.getByRole('button', { name: '发布到 流式测试环境', exact: true }).click();
  await dialog.getByRole('button', { name: '开始发布', exact: true }).click();
  const active = page.getByRole('dialog');
  await active.getByText('查看发布日志', { exact: true }).click();
  await expect(active.locator('pre')).toContainText('STREAM_BOOT_HISTORY');
  await expect(active.locator('pre')).toContainText('STREAM_LIVE_APPEND');
  finish();
  await expect(page.getByRole('dialog', { name: terminal === 'success' ? '发布成功' : '发布失败', exact: true })).toBeVisible();
  await expect(active.locator('pre')).toContainText('STREAM_BOOT_HISTORY');
  await expect(active.locator('pre')).toContainText('STREAM_LIVE_APPEND');
  expect(starts).toBe(1);
});

for (const theme of ['light', 'dark']) test(`${theme} 大字弹窗暂时让预览浮标退让，关闭后恢复`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await installOperationsFixtures(page);
  await page.addInitScript(t => localStorage.setItem('cds_theme', t), theme);
  const dialog = await branchCard(page);
  // 与父 CDS 注入根节点保持同一合同；不依赖诊断长连接来制造遮挡。
  await page.evaluate(() => {
    const badge = document.createElement('div');
    badge.id = 'cds-widget'; badge.setAttribute('data-cds-widget-root', ''); badge.textContent = '预览浮标';
    badge.style.cssText = 'position:fixed;right:12px;bottom:88px;z-index:99999;width:44px;height:44px;background:orange';
    document.body.appendChild(badge); document.documentElement.style.fontSize = '200%';
  });
  const badge = page.locator('#cds-widget');
  await expect(badge).toBeHidden();
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(badge).toBeVisible();
  await page.evaluate(() => document.documentElement.style.fontSize = '100%');
  await page.getByLabel('打开导航菜单', { exact: true }).click();
  await page.getByRole('link', { name: '发布中心', exact: true }).first().click();
  await expect(page).toHaveURL(/\/release-center/);
  await openReleaseSettings(page);
  await expect(page.getByRole('region', { name: '全部环境', exact: true })).toBeVisible();
  if (!await page.getByRole('link', { name: '发布工作台', exact: true }).filter({ visible: true }).last().isVisible()) {
    await page.getByRole('button', { name: '更多操作', exact: true }).click();
  }
  await page.getByRole('link', { name: '发布工作台', exact: true }).filter({ visible: true }).last().click();
  await expect(page.getByRole('heading', { name: '选择版本与目标', exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: '发布方式' }).getByRole('link', { name: '逐目标发布', exact: true }).click();
  await page.getByRole('button', { name: '流水线', exact: true }).click();
  const pipeline = page.getByRole('dialog');
  await expect(pipeline).toBeVisible();
  await expect(badge).toBeHidden();
  await pipeline.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(badge).toBeVisible();
});
