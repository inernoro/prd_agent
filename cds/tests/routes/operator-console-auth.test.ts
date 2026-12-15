/**
 * operator-console 人类鉴权回归 — 2026-05-29 Cursor Bugbot(High)+ Codex(P1×2):
 * operator console 能以 root 跑任意 shell、审批/拒绝请求。此前只靠顶层中间件放行
 * AI access key / 项目级 cdsp_ key,导致任何认证调用方都能自请求+自审批执行 root
 * shell,且能读 destructive op 的 confirmText。本测试锁死:run/ops/approve/reject/
 * requests 必须由已登录的系统所有者执行,普通本地用户、AI/项目 key 一律 403。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createOperatorConsoleRouter } from '../../src/routes/operator-console.js';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { operatorOpRegistry } from '../../src/services/operator-console.js';
import { operatorApprovalService, OperatorQueueFull } from '../../src/services/operator-approval.js';
import { installClusterIdentity } from '../../src/services/cluster-identity-context.js';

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
  let shell: MockShellExecutor;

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
      if (req.get('x-test-caller')) {
        Object.assign(req, { _aiSession: { id: 'static', token: req.get('x-test-caller') } });
      }
      if (req.get('x-test-peer')) {
        const peer = req.get('x-test-peer')!;
        installClusterIdentity(req, {
          clusterId: 'cluster', authorityNodeId: 'authority', nodeId: 'node',
          aiSession: { id: peer, token: '', agentName: 'test', approvedAt: '', expiresAt: '' },
        });
      }
      next();
    });
    shell = new MockShellExecutor();
    app.use('/api', createOperatorConsoleRouter({
      stateService,
      shell,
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
  const AGENT = { 'x-test-caller': 'first-agent' };
  const base = '/api/cds-system/operator';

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
    const created = await request(server, 'POST', url, { opId: 'host.stats' }, AGENT);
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

  it('匿名请求与未经认证的头都不能发现或提交操作，不能按同一 IP 恢复记录', async () => {
    const forged = { 'x-ai-access-key': 'first-agent', authorization: 'Bearer first-agent' };
    for (const [method, path] of [['GET', '/capabilities'], ['GET', '/mine'], ['POST', '/request']]) {
      const result = await request(server, method, base + path, { opId: 'host.stats' }, forged);
      expect(result.status).toBe(401);
      expect(result.body.receipt).toMatchObject({ id: null, code: 'unauthorized', retryable: false });
    }
  });

  it('可发现已注册操作的入参名称，但没有二次确认口令或管理权限', async () => {
    const result = await request(server, 'GET', base + '/capabilities', undefined, AGENT);
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.body.ops)).not.toContain('docker exec');
    expect(result.body.ops.map((op: { id: string }) => op.id)).toEqual(operatorOpRegistry.list().map(op => op.id));
    expect(result.body.ops).toContainEqual(expect.objectContaining({
      id: 'shell.run', requiredArgs: ['command'], requestable: true, danger: 'destructive',
    }));
    for (const op of result.body.ops) {
      expect(Object.keys(op).sort()).toEqual(['danger', 'id', 'name', 'optionalArgs', 'requestable', 'requiredArgs', 'requiresProjectKey']);
    }
    for (const { confirmText } of operatorOpRegistry.list()) {
      if (confirmText) expect(JSON.stringify(result.body)).not.toContain(confirmText);
    }
    expect((await request(server, 'GET', base + '/ops', undefined, AGENT)).status).toBe(403);
    expect((await request(server, 'POST', base + '/run', { opId: 'host.stats' }, AGENT)).status).toBe(403);
    expect(shell.commands).toHaveLength(0);
  });

  it('断线后按认证凭据找回回执，凭据优先级与同一来源的其他头无关', async () => {
    const body = { opId: 'shell.run', args: { command: 'private-command' } };
    const mixed = { ...AGENT, authorization: 'Bearer spoof', 'x-ai-impersonate': 'private-actor' };
    const other = { ...mixed, 'x-test-caller': 'different-key' };
    const created = await request(server, 'POST', base + '/request', body, mixed);
    expect(created.status).toBe(202);
    const id = created.body.request.id;
    const path = base + '/requests/' + id;
    expect(created.body.request.requestedBy).toBe('ai');
    expect(created.body.receipt).toMatchObject({ id, opId: 'shell.run', status: 'pending', nextAction: 'poll', retryable: false });
    expect((await request(server, 'GET', path, undefined, AGENT)).body.receipt).toEqual(created.body.receipt);
    expect((await request(server, 'POST', path + '/approve', {}, AGENT)).status).toBe(403);
    expect((await request(server, 'GET', path, undefined, other)).body.receipt).toMatchObject({ code: 'forbidden', id: null });
    expect((await request(server, 'GET', base + '/mine', undefined, other)).body.receipts).toEqual([]);
    expect((await request(server, 'GET', base + '/mine', undefined, OWNER)).body.receipts).toEqual([]);
    await request(server, 'POST', path + '/reject', {}, OWNER);
    const recent = (await request(server, 'GET', base + '/mine', undefined, AGENT)).body.receipts;
    expect(recent).toEqual([expect.objectContaining({ id, status: 'rejected', nextAction: 'stop', retryable: false })]);
    expect(JSON.stringify(recent)).not.toMatch(/private-|first-agent|spoof|callerKey|args|logs|stdout|stderr/);
    expect(shell.commands).toHaveLength(0);
  });

  it('从节点仅信任已验证的集群身份，不采用本地密钥头或共用 static 标识', async () => {
    const peer = { 'x-test-peer': 'approved-session', 'x-ai-access-key': 'first-agent' };
    const receipt = (await request(server, 'POST', base + '/request', { opId: 'host.stats' }, peer)).body.receipt;
    expect(receipt.status).toBe('pending');
    const read = (headers: Record<string, string>) => request(server, 'GET', base + '/mine', undefined, headers);
    expect((await read(peer)).body.receipts).toEqual([receipt]);
    expect((await read(AGENT)).body.receipts).toEqual([]);
    expect((await read({ ...peer, 'x-test-peer': 'static' })).status).toBe(401);
  });

  it('提交参数有误、凭据不适用和操作不存在时均能读取下一步且不会进入审批', async () => {
    const rejected = await request(server, 'POST', base + '/request', { opId: 'database.sql' }, AGENT);
    expect(rejected.status).toBe(403);
    expect(rejected.body.receipt).toMatchObject({ id: null, status: 'not_accepted', nextAction: 'use_project_key' });
    const bad = await request(server, 'POST', base + '/request', { opId: 'shell.run', args: { command: ' ' } }, AGENT);
    expect(bad.status).toBe(400);
    expect(bad.body.receipt).toMatchObject({ id: null, status: 'not_accepted', code: 'invalid_request', nextAction: 'fix_request' });
    const { body } = await request(server, 'POST', base + '/request', { opId: 'private-op', args: { sql: 'private-query' } }, AGENT);
    expect(body).toMatchObject({ ok: false, request: { status: 'rejected' },
      receipt: { opId: null, status: 'not_accepted', code: 'unknown_operation', nextAction: 'discover', retryable: false } });
    const receipts = (await request(server, 'GET', base + '/mine?limit=1', undefined, AGENT)).body.receipts;
    expect(receipts).toEqual([body.receipt]);
    expect(JSON.stringify(receipts)).not.toContain('private-');
    expect((await request(server, 'GET', base + '/requests?view=inbox', undefined, OWNER)).body.pending).toEqual([]);
  });

  it('队列满明确未受理，查询记录不存在时不建议重放', async () => {
    const mock = vi.spyOn(operatorApprovalService, 'submitRequest').mockRejectedValueOnce(new OperatorQueueFull());
    try {
      const result = await request(server, 'POST', base + '/request', { opId: 'host.stats' }, AGENT);
      expect(result.status).toBe(429);
      expect(result.body.receipt).toMatchObject({
        id: null, opId: 'host.stats', status: 'not_accepted', code: 'operator_queue_full', nextAction: 'retry_later', retryable: true,
      });
    } finally { mock.mockRestore(); }
    const missing = await request(server, 'GET', base + '/requests/missing', undefined, AGENT);
    expect(missing.status).toBe(404);
    expect(missing.body.receipt).toMatchObject({ id: null, status: 'unknown', code: 'request_not_found', retryable: false });
  });

  it.each([false, true])('授权主机采集限并发、只投递一次，缺失项对申请人可见 (故障 %s)', async broken => {
    let inFlight = 0, peak = 0, total = 0;
    Object.assign(shell, { execBackgroundObservation: async (cmd: string) => {
      total++;
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 2));
      inFlight--;
      if (broken && cmd === 'uptime') throw new Error('private-timeout');
      if (broken && cmd.startsWith('free')) return { stdout: 'private-error', stderr: '', exitCode: 7 };
      if (broken && cmd.startsWith('df')) return { stdout: '', stderr: 'private-error', exitCode: 0 };
      return { stdout: cmd.startsWith('docker') ? '' : 'private-output', stderr: '', exitCode: 0 };
    } });
    const pending = await request(server, 'POST', base + '/request', { opId: 'host.stats' }, AGENT);
    const path = base + '/requests/' + pending.body.receipt.id;
    expect(pending.body.receipt.verification).toBeUndefined();
    expect(total).toBe(0);
    expect((await request(server, 'POST', path + '/approve', { scope: 'once' }, OWNER)).status).toBe(200);
    let receipt;
    for (let attempt = 0; attempt < 50; attempt++) {
      receipt = (await request(server, 'GET', path, undefined, AGENT)).body.receipt;
      if (receipt.status !== 'approved') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(receipt).toMatchObject(broken
      ? { status: 'failed', code: 'host_stats_incomplete', nextAction: 'verify_result', retryable: false }
      : { status: 'completed', nextAction: 'done' });
    expect(receipt.verification).toEqual({ kind: 'host_samples', observed: broken ? 3 : 6,
      checked: true, missing: broken ? ['uptime', 'memory', 'disk'] : [] });
    expect(JSON.stringify(receipt)).not.toContain('private-');
    expect((await request(server, 'GET', base + '/mine', undefined, AGENT)).body.receipts).toContainEqual(receipt);
    expect({ peak, total }).toEqual({ peak: 2, total: 6 });
    expect(shell.commands).toHaveLength(0);
  });

  it.each([0, 7])('按实际退出码 %i 回报命令成败，精确授权不跨凭据、不跨参数', async exitCode => {
    shell.addResponse('private-command', { stdout: 'private-output', stderr: 'private-error', exitCode });
    const body = { opId: 'shell.run', args: { command: 'private-command' } };
    const created = await request(server, 'POST', base + '/request', body, AGENT);
    const path = base + '/requests/' + created.body.request.id;
    const approved = await request(server, 'POST', path + '/approve', { scope: 'session' }, OWNER);
    expect(approved.body.receipt).toMatchObject({ status: 'approved', nextAction: 'poll', retryable: false });
    const done = await request(server, 'GET', path, undefined, AGENT);
    expect(done.body.request.result.details.exitCode).toBe(exitCode);
    expect(done.body.receipt.verification).toEqual({ kind: 'process_exit', exitCode });
    expect(done.body.receipt).toMatchObject(exitCode === 0
      ? { status: 'completed', code: 'completed', nextAction: 'done' }
      : { status: 'failed', code: 'shell_exit_nonzero', nextAction: 'verify_result', retryable: false });
    expect(JSON.stringify(done.body.receipt)).not.toContain('private-');
    const fake = { 'x-test-caller': 'another', authorization: 'Bearer first-agent' };
    expect((await request(server, 'POST', base + '/request', body, fake)).status).toBe(202);
    const changed = { ...body, args: { command: 'different' } };
    expect((await request(server, 'POST', base + '/request', changed, AGENT)).status).toBe(202);
    const reused = await request(server, 'POST', base + '/request', body, AGENT);
    expect(reused.body.request.approvedScope).toBe('session');
    expect(reused.body.receipt.status).toBe(exitCode === 0 ? 'completed' : 'failed');
    expect(reused.body.ok).toBe(exitCode === 0);
    expect(shell.commands).toEqual(['private-command', 'private-command']);
  });
});
