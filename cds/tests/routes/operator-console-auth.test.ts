/**
 * operator-console 人类鉴权回归 — 2026-05-29 Cursor Bugbot(High)+ Codex(P1×2):
 * operator console 能以 root 跑任意 shell、审批/拒绝请求。此前只靠顶层中间件放行
 * AI access key / 项目级 cdsp_ key,导致任何认证调用方都能自请求+自审批执行 root
 * shell,且能读 destructive op 的 confirmText。本测试锁死:run/ops/approve/reject/
 * requests 必须由已登录的系统所有者执行,普通本地用户、AI/项目 key 一律 403。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createOperatorConsoleRouter } from '../../src/routes/operator-console.js';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
async function request(
  server: http.Server, method: string, urlPath: string, body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port: addr.port, path: urlPath, method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null }); }
        catch { resolve({ status: res.statusCode!, body: raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('operator-console 人类鉴权门', () => {
  let tmpDir: string;
  let server: http.Server;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-opc-'));
    const stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    const app = express();
    app.use(express.json());
    // 模拟 server.ts 顶层 auth:持久化会话会同时挂 cdsUser + cdsSession。
    app.use((req, _res, next) => {
      if (req.headers['x-test-owner'] === '1') {
        (req as any).cdsUser = { username: 'owner', isSystemOwner: true, authProvider: 'local' };
        (req as any).cdsSession = { id: 'owner-session' };
      }
      if (req.headers['x-test-member'] === '1') {
        (req as any).cdsUser = { username: 'member', isSystemOwner: false, authProvider: 'local' };
        (req as any).cdsSession = { id: 'member-session' };
      }
      next();
    });
    app.use('/api', createOperatorConsoleRouter({
      stateService,
      shell: new MockShellExecutor() as any,
      repoRoot: tmpDir,
    }));
    await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const OWNER = { 'x-test-owner': '1' };
  const MEMBER = { 'x-test-member': '1' };

  it('非人类调用 POST /operator/run → 403(封死 AI/项目 key 跑 root shell)', async () => {
    const res = await request(server, 'POST', '/api/cds-system/operator/run', { opId: 'shell.run', args: { command: 'id' } });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_owner_required');
  });

  it('非人类调用 GET /operator/ops → 403(不泄露 confirmText)', async () => {
    const res = await request(server, 'GET', '/api/cds-system/operator/ops');
    expect(res.status).toBe(403);
  });

  it('非人类调用 approve / reject → 403(封死自审自批)', async () => {
    const a = await request(server, 'POST', '/api/cds-system/operator/requests/x/approve', {});
    const r = await request(server, 'POST', '/api/cds-system/operator/requests/x/reject', {});
    expect(a.status).toBe(403);
    expect(r.status).toBe(403);
  });

  it('普通持久化账号调用 GET /operator/ops → 403', async () => {
    const res = await request(server, 'GET', '/api/cds-system/operator/ops', undefined, MEMBER);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_owner_required');
  });

  it('系统所有者调用 GET /operator/ops → 放行(200)', async () => {
    const res = await request(server, 'GET', '/api/cds-system/operator/ops', undefined, OWNER);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.ops)).toBe(true);
  });

  it('系统所有者调用 approve(请求不存在)→ 过了鉴权门,落到 404 而非 403', async () => {
    const res = await request(server, 'POST', '/api/cds-system/operator/requests/nope/approve', {}, OWNER);
    expect(res.status).toBe(404);
  });

  it('信息中心只给所有者返回待批与异常，人工拒绝后不产生预检提醒', async () => {
    const url = '/api/cds-system/operator/request';
    const inbox = url + 's?view=inbox';
    const created = await request(server, 'POST', url, { opId: 'host.stats' });
    expect(created.status).toBe(202);
    const id = created.body.request.id;
    expect((await request(server, 'GET', inbox, undefined, MEMBER)).status).toBe(403);
    expect((await request(server, 'GET', inbox, undefined, OWNER)).body).toEqual({
      ok: true, pending: [expect.objectContaining({ id })], alerts: [],
    });
    const rejected = await request(server, 'POST', url + 's/' + id + '/reject', {}, OWNER);
    expect(rejected.body.request).toMatchObject({ status: 'rejected', approvedBy: 'owner' });
    expect((await request(server, 'GET', inbox, undefined, OWNER)).body).toEqual({ ok: true, pending: [], alerts: [] });
    expect((await request(server, 'GET', url + 's', undefined, OWNER)).body.recent[0].id).toBe(id);
  });

  it('AI 仍可发起待批请求 POST /operator/request(请求入口对 AI 开放)', async () => {
    const res = await request(server, 'POST', '/api/cds-system/operator/request', { opId: 'host.stats' });
    // 不是 403(鉴权门不拦 request);具体 200/202 由审批服务决定
    expect(res.status).not.toBe(403);
  });
});
