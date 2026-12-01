import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1:5538';
const database = 'mcp_expiry_qa';
const container = process.env.QA_MONGO_CONTAINER;
const commit = process.env.GITHUB_SHA;
const out = path.join(process.env.RUNNER_TEMP, 'mcp-qa-evidence');
assert.equal(process.env.MongoDB__DatabaseName, database);
assert.equal(process.env.MongoDB__ConnectionString, 'mongodb://127.0.0.1:27017');
assert.match(container, /^[a-f0-9]{64}$/);
assert.match(commit, /^[a-f0-9]{40}$/);
await mkdir(out, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
let token;
async function app(route, options = {}) {
  const res = await page.request.fetch(origin + route, {
    ...options,
    headers: { Authorization: 'Bearer ' + (options.token ?? token) },
  });
  assert.equal(res.status(), 200, route);
  return res.json();
}
async function create(name) {
  const { success, data } = await app('/api/agent-api-keys', {
    method: 'POST', data: { name, scopeMode: 'manual', scopes: ['active-tasks:use'] },
  });
  assert.equal(success, true);
  assert.match(data.item.id, /^[a-f0-9]{32}$/);
  return { id: data.item.id, name, key: data.apiKey };
}
async function assertCallable(fixture) {
  const result = await app('/api/mcp', {
    method: 'POST', token: fixture.key,
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'map_tasks_mine' } },
  });
  assert.ok(result.result && !result.result.isError, fixture.name + ' 的 MCP 调用应成功');
}
function setExpiry(fixture, daysAgo) {
  const result = execFileSync('docker', ['exec', container, 'mongosh', '--quiet', database, '--eval',
    'JSON.stringify(db.agent_api_keys.updateOne(' +
    JSON.stringify({ _id: fixture.id, Name: fixture.name, IsActive: true, RevokedAt: null }) +
    ', {$set: {ExpiresAt: new Date(Date.now() - ' + daysAgo + ' * 86400000)}}))',
  ], { encoding: 'utf8' });
  const update = JSON.parse(result.trim());
  assert.equal(update.matchedCount, 1);
  assert.equal(update.modifiedCount, 1);
}
const shot = name => page.screenshot({ path: path.join(out, name + '.png') });
const row = name => page.getByRole('listitem').filter({ hasText: name });
try {
  const version = await page.request.get(origin + '/api/version');
  assert.equal((await version.json()).actualCommit, commit);
  const login = page.waitForResponse(res => new URL(res.url()).pathname === '/api/v1/auth/login');
  await page.goto(origin + '/login');
  await page.locator('input[autocomplete="username"]').fill(process.env.MAP_INITIAL_ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(process.env.MAP_INITIAL_ADMIN_PASSWORD);
  await page.getByRole('button', { name: /^(开始身份确认|进入控制台)$/ }).click();
  token = (await (await login).json()).data.accessToken;
  assert.ok(token);
  await page.waitForURL(url => !url.pathname.startsWith('/login'));

  const expired = await create('验收 已过宽限期');
  const grace = await create('验收 仍在宽限期');
  const unused = await create('验收 从未调用');
  await assertCallable(expired);
  await assertCallable(grace);
  setExpiry(expired, 12);
  setExpiry(grace, 2);
  const unusable = await page.request.post(origin + '/api/mcp', {
    headers: { Authorization: 'Bearer ' + expired.key },
    data: { jsonrpc: '2.0', id: 1, method: 'initialize' },
  });
  assert.equal(unusable.status(), 401);
  await assertCallable(grace);

  await page.getByRole('button', { name: '百宝箱', exact: true }).click();
  await page.getByRole('button', { name: /^智能体接入台/ }).first().click();
  await expect(page.getByRole('list', { name: '可用客户端' })).toBeVisible();
  await expect(row(expired.name)).toHaveCount(0);
  await expect(row(grace.name)).toBeVisible();
  await expect(row(unused.name)).toBeVisible();
  await page.getByRole('button', { name: /^查看历史/ }).click();
  await expect(row(expired.name)).toContainText('已过期');
  await shot('01-expired-in-history');
  await page.getByRole('button', { name: '返回可用客户端' }).click();

  const batch = page.getByRole('button', { name: /^批量断开/ });
  await batch.click();
  const dialog = page.getByRole('dialog', { name: '批量断开客户端' });
  await expect(dialog).toContainText(expired.name);
  await expect(dialog).toContainText(unused.name);
  await expect(dialog).not.toContainText(grace.name);
  await expect(dialog.getByRole('button', { name: '确认断开 2 个客户端' })).toBeEnabled();
  await shot('02-batch-candidates');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(row(unused.name)).toBeVisible();

  await batch.click();
  await dialog.getByRole('checkbox', { name: /^从未使用/ }).uncheck();
  await dialog.getByRole('button', { name: '确认断开 1 个客户端' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row(unused.name)).toBeVisible();
  await expect(row(grace.name)).toBeVisible();
  await assertCallable(grace);
  await page.getByRole('button', { name: /^查看历史/ }).click();
  await expect(row(expired.name)).toContainText('已断开');
  await shot('03-expired-disconnected');
  await writeFile(path.join(out, 'result.json'), JSON.stringify({
    commit,
    passed: ['过期凭证默认隐藏', '历史可见且可批量断开', '取消保留', '仅断开选中分类', '宽限期凭证仍可调用'],
  }, null, 2));
  console.log('真实分支应用已验证过期断开与宽限期保护，证据已生成。');
} catch (error) {
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser.close();
}
