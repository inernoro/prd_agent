import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { createMonitorReader } from '../../src/monitor-reader.js';
import { clearReadPermits, forgetPermit, grantMonitorRead, permitLifetime, readerSettings } from '../../src/services/monitor-read-access.js';

let directory: string;
let server: Server;
let origin: string;
let cookie: string;
let now: number;
const event = 'a'.repeat(32);
const readerPath = '/status/_reader/view';
const policy = (changes = {}) => writeFile(join(directory, 'policy.json'), JSON.stringify({
  instance: 'preview-1', origin, projectId: 'p', projectName: '示例项目', environment: 'staging',
  validUntil: Date.now() + 600_000, generation: 'one', ...changes,
}));
const request = (path: string, method = 'GET') => fetch(origin + path, { method, headers: { cookie } });
const issue = async (role = 'owner') => {
  const response = await request('/issue/' + role);
  const set = response.headers.getSetCookie().at(-1);
  if (set) cookie = set.split(';')[0];
  return set;
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'monitor-view-'));
  const settings = { directory, instance: 'preview-1' };
  cookie = '';
  now = Date.now();
  const app = express();
  app.get('/issue/:role', async (req, res) => {
    const role = req.params.role;
    if (role !== 'guest') Object.assign(req, { cdsUser: { isSystemOwner: role !== 'member' },
      _cdsBasicHumanAuth: role === 'owner' || role === 'member' });
    const until = await grantMonitorRead(req, res, settings, now);
    res.json({ until });
  });
  app.post('/logout', async (req, res) => {
    await forgetPermit(req, res, settings);
    res.sendStatus(204);
  });
  app.use(createMonitorReader(settings, directory, directory));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  await policy();
  const row = { id: 'art', projectId: 'p', environment: 'staging', name: '生图',
    checkedAt: now, nextAt: now + 30_000, incidents: [
      { taskId: 'art', projectId: 'p', environment: 'staging', name: '事件详情', failure: { id: event } },
    ] };
  await writeFile(join(directory, 'results.json'), JSON.stringify([row,
    { ...row, projectId: 'other', name: '其他项目' }, { ...row, environment: 'preview', name: '其他环境' }]));
  await writeFile(join(directory, 'index.html'), '<title>监控中心</title>');
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

describe('独立读取只在授权的测试项目中生效', () => {
  it('默认关闭，缺少预览开关、授权目录或实例都不能启用', () => {
    const env = { CDS_MONITOR_ACCESS_DIR: directory, CDS_MONITOR_READER_INSTANCE: 'preview-1' };
    expect(readerSettings(env)).toBeUndefined();
    expect(readerSettings({ CDS_PREVIEW_INSTANCE: '1' })).toBeUndefined();
    expect(readerSettings({ CDS_PREVIEW_INSTANCE: '1', ...env })?.directory).toBe(directory);
  });
  it('允许读取不含业务数据的页面，匿名、机器请求和普通成员没有只读授权', async () => {
    const page = await request('/status?resultEvent=' + event);
    expect(page.headers.get('x-cds-monitor-mode')).toBe('read-only');
    expect(await page.text()).not.toContain('生图');
    for (const role of ['guest', 'machine', 'member']) expect(await issue(role)).toBeUndefined();
    expect((await request(readerPath)).status).toBe(403);
  });
  it('总览只包含一个项目和环境，只有原链接能取出对应事件', async () => {
    const issued = await issue();
    expect(issued).toContain('HttpOnly');
    expect(issued).toContain('SameSite=Lax');
    const first = await request(readerPath);
    expect(first.headers.get('cache-control')).toContain('no-store');
    const home = await first.json();
    expect(home.results.map((r: {name:string}) => r.name)).toEqual(['生图']);
    expect(home.results[0].incidents).toBeUndefined();
    expect(home.resultIncident).toBeUndefined();
    const opened = await (await request(readerPath + '?resultEvent=' + event)).json();
    expect(opened.resultIncident.name).toBe('事件详情');
    const invalid = await (await request(readerPath + '?resultEvent=' + 'b'.repeat(32))).json();
    expect(invalid.resultIncident).toBeUndefined();
    expect((await request(readerPath + '?resultEvent=bad')).status).toBe(400);
  });
  it('覆盖授权、撤销代次或丢失策略后，已打开的地址均不能重新取数', async () => {
    await issue();
    for (const change of [{ projectId: 'b' }, { environment: 'preview' }, { instance: 'preview-2' },
      { origin: 'https://example.invalid' }, { generation: 'two' }, { validUntil: now - 1 },
      { validUntil: now + 1_000_000 }]) {
      await policy(change);
      expect((await request(readerPath)).status).toBe(403);
    }
    await rm(join(directory,'policy.json'));
    expect((await request(readerPath)).status).toBe(403);
    expect(await issue()).toBeUndefined();
  });
  it('只读凭证只在浏览器内保存原值，登出立即撤回', async () => {
    await issue();
    const name = (await readdir(directory)).find(f => f.endsWith('.permit'))!;
    expect(name).toBeTruthy();
    expect(await readFile(join(directory, name), 'utf8')).not.toContain(cookie.split('=')[1]);
    expect((await request('/logout','POST')).status).toBe(204);
    expect((await request(readerPath)).status).toBe(403);
  });
  it('过期后不可读，独立进程不自续期', async () => {
    now -= permitLifetime + 1;
    await policy({ validUntil: Date.now() + 180_000 });
    expect(await issue()).toContain('HttpOnly');
    expect((await request(readerPath)).status).toBe(403);
  });
  it('授权受策略剩余时间约束，更新策略也不能延长旧浏览器授权的六分钟上限', async () => {
    now -= permitLifetime - 60_000;
    await policy({ validUntil: Date.now() + 180_000 });
    expect(await issue()).toContain('HttpOnly');
    await policy({ validUntil: Date.now() + 20_000 });
    const limited = await (await request(readerPath)).json();
    expect(limited.remainingMs).toBeGreaterThan(0);
    expect(limited.remainingMs).toBeLessThanOrEqual(20_000);
    await policy();
    const renewed = await (await request(readerPath)).json();
    expect(renewed.remainingMs).toBeGreaterThan(limited.remainingMs);
    expect(renewed.remainingMs).toBeLessThanOrEqual(60_000);
  });
  it('清理只收回过期授权，全端退出保留策略与其他文件', async () => {
    const settings = { directory, instance: 'preview-1' };
    await issue();
    const expired = join(directory, 'f'.repeat(64) + '.permit');
    const other = join(directory, 'other.permit');
    await writeFile(expired, '{}');
    await writeFile(other, 'keep');
    const old = new Date(Date.now() - permitLifetime - 1_000);
    await utimes(expired, old, old);
    await clearReadPermits(settings, true);
    expect(await readdir(directory)).not.toContain('f'.repeat(64) + '.permit');
    expect((await request(readerPath)).status).toBe(200);
    await clearReadPermits(settings);
    expect((await request(readerPath)).status).toBe(403);
    expect(await readFile(other, 'utf8')).toBe('keep');
    expect(await issue()).toContain('HttpOnly');
  });
  it('没有写入口，不能通过静态资源地址读取目录文件', async () => {
    await issue();
    expect((await request(readerPath,'POST')).status).toBe(405);
    expect((await request('/status/_reader/policy.json')).status).toBe(404);
    expect((await request('/status/_reader/results.json')).status).toBe(404);
  });
  it('采集输出损坏时明确标记不可读，保留授权边界', async () => {
    await issue();
    await writeFile(join(directory,'results.json'), '{');
    expect((await (await request(readerPath)).json()).resultsIssue).toContain('暂时读不到');
  });
});
