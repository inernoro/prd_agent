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
import { createOperatorConsoleRouter, isOperatorSubmission } from '../../src/routes/operator-console.js';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { operatorOpRegistry } from '../../src/services/operator-console.js';
import * as publishedIndex from '../../src/services/mongo-index-approval.js';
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
  let stateService: StateService;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-opc-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    const app = express();
    const globalJsonParser = express.json();
    app.use((req, res, next) => isOperatorSubmission(req.method, req.path)
      ? next() : globalJsonParser(req, res, next));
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

  it('相同只读申请复用待批编号，发起凭据不同仍隔离', async () => {
    const read = { opId: 'host.stats', purpose: '核对预览主机负载' };
    const submit = (headers = AGENT) => request(server, 'POST', base + '/request', read, headers);
    const first = await submit();
    expect((await submit()).body.receipt.id).toBe(first.body.receipt.id);
    expect((await submit({ 'x-test-caller': 'second-agent' })).body.receipt.id).not.toBe(first.body.receipt.id);
    const bad = await request(server, 'POST', base + '/request', { ...read, purpose: 'password=private-value' }, AGENT);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain('private-value');
  });

  it('理由不改变精确授权。不同命令要重批，只有管理员可撤销一笔有效授权', async () => {
    const command = 'df -h /';
    shell.addResponse(command, { stdout: 'ok', stderr: '', exitCode: 0 });
    const submit = (purpose: string, cmd = command) => request(server, 'POST', base + '/request',
      { opId: 'shell.run', args: { command: cmd }, purpose }, AGENT);
    const inbox = async () => (await request(server, 'GET', base + '/requests?view=inbox', undefined, OWNER)).body;
    const first = await submit('核对根分区余量');
    const id = first.body.receipt.id;
    expect((await inbox()).pending[0]).toMatchObject({ id, purpose: '核对根分区余量', args: { command } });
    await request(server, 'POST', base + '/requests/' + id + '/approve', { scope: 'session' }, OWNER);
    expect((await submit('再次核对')).body.request.approvedScope).toBe('session');
    const changed = await submit('换一条', 'tool --password private-value');
    expect(changed.status).toBe(202);
    const review = await inbox();
    expect(review.pending[0].reuseNotice).toContain('命令或参数');
    expect(JSON.stringify(review)).not.toMatch(/private-value|callerKey|argsHash/);
    expect(review.grants[0]).toMatchObject({ requestId: id, purpose: '核对根分区余量', autoApprovals: 1 });
    expect(JSON.stringify(review.grants)).not.toContain(command);
    const url = base + '/grants/' + review.grants[0].id + '/revoke';
    for (const caller of [AGENT, MEMBER]) expect((await request(server, 'POST', url, {}, caller)).status).toBe(403);
    expect((await request(server, 'POST', url, {}, OWNER)).status).toBe(200);
    expect((await submit('已撤销')).status).toBe(202);
    expect((await inbox()).grants).toBeUndefined();
  });
  it('发布清单单项只接受系统级提议，禁止直接执行，只有人类所有者可逐笔批准', async () => {
    const opId = 'maintenance.build-index';
    const args = {projectId:'prd-agent',branchId:'prd-agent-main',indexId:'logs.lookup'};
    const body = {opId,args};
    const caps = async (headers:Record<string,string>) =>
      (await request(server,'GET',base+'/capabilities',undefined,headers)).body.ops.find((o:any)=>o.id===opId);
    expect(await caps(AGENT)).toMatchObject({requestable:true,requiredArgs:['projectId','branchId','indexId']});
    expect(await caps(MEMBER)).toMatchObject({requestable:false});
    for (const caller of [MEMBER,{'x-test-peer':'other'}]) {
      expect((await request(server,'POST',base+'/request',body,caller)).status).toBe(403);
    }
    expect((await request(server,'POST',base+'/run',body,OWNER)).status).toBe(403);
    const prepare = vi.spyOn(publishedIndex, 'prepareIndexRequest').mockResolvedValue({
      ...args, revision:'r', dbName:'demo', profileId:'api', docCount:10, catalogSha:'v1', definition:'{}', impact:'small' });
    const run = vi.spyOn(operatorOpRegistry.get(opId)!, 'run').mockResolvedValue({summary:'done'});
    try {
      const send = () => request(server,'POST',base+'/request',body,AGENT);
      const submitted = await send();
      expect(submitted.status).toBe(202);
      const id = submitted.body.receipt.id;
      const route = base+'/requests/'+id+'/approve';
      expect((await request(server,'POST',route,{},AGENT)).status).toBe(403);
      expect(run).not.toHaveBeenCalled();
      expect((await request(server,'POST',route,{scope:'session'},OWNER)).status).toBe(200);
      expect(operatorApprovalService.get(id)?.approvedScope).toBe('once');
      expect(run).toHaveBeenCalledWith(expect.objectContaining({actor:'owner'}),expect.objectContaining({revision:'r'}));
      expect((await request(server,'POST',route,{},OWNER)).status).toBe(404);
      expect((await send()).status).toBe(202);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { prepare.mockRestore(); run.mockRestore(); }
  });

  describe('发布日志恢复的逐笔授权和原文保护', () => {
    const opId = 'release.restore-logs';
    const at = '2026-12-18T10:00:00.000Z';
    const fixture = () => {
      const windows = ['1', '2'].map(key => {
        const logs = [1, 2, 3].map(seq => ({ seq, at, level: 'info', message: 'private-' + key + seq }));
        const item = { releaseId: 'rel_' + key.repeat(16), targetId: 'prod', startedAt: at, commitSha: key.repeat(40), logs };
        stateService.addReleaseRun({ ...item, projectId: 'alpha', status: 'success', seq: 3, finishedAt: at,
          logs: logs.slice(-1), firstEventSeq: 3 } as any);
        return item;
      });
      return { opId, args: { projectId: 'alpha', windows } };
    };
    const get = (id: string) => stateService.getReleaseRun(id)!;
    const poll = async (id: string) => {
      const path = base + '/requests/' + id;
      let body;
      await vi.waitFor(async () => {
        body = (await request(server, 'GET', path, undefined, AGENT)).body;
        expect(body.receipt.status).not.toBe('approved');
      });
      return body as any;
    };
    const submit = (body: object) => request(server, 'POST', base + '/request', body, AGENT);
    const approve = (id: string) => request(server, 'POST', base + '/requests/' + id + '/approve', { scope: 'session' }, OWNER);

    it('only a global caller may propose a window, and only the owner may approve it once', async () => {
      const body = fixture();
      const caps = async (headers: Record<string, string>) => (await request(server, 'GET', base + '/capabilities',
        undefined, headers)).body.ops.find((item: any) => item.id === opId);
      expect(await caps(MEMBER)).toMatchObject({ requestable: false });
      expect(await caps(AGENT)).toMatchObject({ requestable: true, requiredArgs: ['projectId', 'windows'] });
      expect((await request(server, 'POST', base + '/request', body, MEMBER)).status).toBe(403);
      expect((await request(server, 'POST', base + '/request', body, { 'x-test-peer': 'peer' })).status).toBe(403);
      expect((await request(server, 'POST', base + '/run', body, OWNER)).status).toBe(403);
      const pending = await submit(body);
      expect(pending.status).toBe(202);
      const { id } = pending.body.receipt;
      expect((await request(server, 'POST', base + '/requests/' + id + '/approve', {}, AGENT)).status).toBe(403);
      expect(pending.body.request.args.missingLines).toBe(4);
      expect(get(body.args.windows[0].releaseId).logs).toHaveLength(1);
      const inbox = await request(server, 'GET', base + '/requests?view=inbox', undefined, OWNER);
      expect(JSON.stringify([pending.body, inbox.body])).not.toContain('private-');
      expect((await approve(id)).status).toBe(200);
      const result = await poll(id);
      expect(result.receipt).toMatchObject({ status: 'completed', nextAction: 'done',
        verification: { kind: 'release_log_window', runs: 2, restored: 4, checked: true } });
      expect(result.request.approvedScope).toBe('once');
      expect(JSON.stringify(result)).not.toContain('private-');
      expect(fs.readFileSync(path.join(path.dirname(stateService.getCacheBase()), 'operator-approvals.json'), 'utf8')).not.toContain('private-');
      for (const w of body.args.windows) expect(get(w.releaseId)).toMatchObject({ ...w, seq: 3, firstEventSeq: 1, status: 'success' });
      expect((await approve(id)).status).toBe(404);
      expect((await submit(body)).body.receipt.status).toBe('not_accepted');
    });

    it.each(['changed tail', 'seq gap', 'different target', 'wrong project', 'duplicate', 'running', 'future', 'malformed', 'stale marker', 'mixed targets', 'incomplete commit'])(
      '拒绝 %s，审批记录不保留证据正文', async kind => {
        const body = fixture();
        const [w] = body.args.windows;
        if (kind === 'changed tail') get(w.releaseId).logs = [{ ...w.logs[2], level: 'error' }];
        if (kind === 'seq gap') w.logs[1].seq++;
        if (kind === 'different target') w.targetId = 'other';
        if (kind === 'wrong project') body.args.projectId = 'other';
        if (kind === 'duplicate') body.args.windows[1] = w;
        if (kind === 'running') get(w.releaseId).status = 'running';
        if (kind === 'stale marker') get(w.releaseId).firstEventSeq = 2;
        if (kind === 'mixed targets') w.targetId = get(w.releaseId).targetId = 'other';
        if (kind === 'incomplete commit') w.commitSha = get(w.releaseId).commitSha = '12345678';
        if (kind === 'future') w.logs[1].at = '2099-12-18T10:00:00.000Z';
        if (kind === 'malformed') Object.assign(w.logs[0], { command: 'private-command' });
        const response = await submit(body);
        expect(response.body.receipt).toMatchObject({ status: 'not_accepted', nextAction: 'fix_request' });
        expect(JSON.stringify(response.body)).not.toContain('private-');
        expect(get(w.releaseId).logs).toHaveLength(1);
      });

    it('keeps global body parsing on adjacent endpoints', () => {
      expect(isOperatorSubmission('POST', base + '/request/')).toBe(true);
      expect(isOperatorSubmission('GET', base + '/request')).toBe(false);
      for (const route of ['/requests/req-x/approve', '/run', '/request/sub']) {
        expect(isOperatorSubmission('POST', base + route)).toBe(false);
      }
    });

    it('accepts a realistic pair of log windows over 100 KiB without enlarging ordinary requests', async () => {
      const body = fixture();
      for (const w of body.args.windows) {
        w.logs = Array.from({ length: 500 }, (_, i) => ({
          seq: i + 701, at, level: 'info', message: 'private-' + '汉'.repeat(49),
        }));
        Object.assign(get(w.releaseId), { seq: 1200, firstEventSeq: 1181, logs: w.logs.slice(-20) });
      }
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(220 * 1024);
      const accepted = await submit(body);
      expect(accepted.status).toBe(202);
      expect(JSON.stringify(accepted.body)).not.toContain('private-');
      const id = accepted.body.receipt.id;
      await approve(id);
      expect((await poll(id)).receipt.verification).toMatchObject({ restored: 960, runs: 2, checked: true });
      const tooLarge = { opId: 'host.stats', args: { text: 'private-'.repeat(14000) } };
      for (const headers of [AGENT, MEMBER]) {
        const denied = await request(server, 'POST', base + '/request', tooLarge, headers);
        expect(denied.status).toBe(413);
        expect(denied.body.receipt).toMatchObject({ status: 'not_accepted', nextAction: 'fix_request' });
        expect(JSON.stringify(denied.body)).not.toContain('private-');
      }
      const invalid = await submit({ opId, args: { text: 'private-'.repeat(70000) } });
      expect(invalid.status).toBe(413);
      expect(invalid.body.receipt.code).toBe('invalid_request');
      expect(JSON.stringify(invalid.body)).not.toContain('private-');
    });

    it.each(['legacy missing marker', 'cancellation tail after finish'])('supports %s', async kind => {
      const body = fixture();
      const [w] = body.args.windows;
      const run = get(w.releaseId);
      if (kind === 'legacy missing marker') {
        delete run.firstEventSeq;
      } else {
        run.status = 'failed';
        // Cancellation is terminal before all buffered executor output is emitted.
        w.logs[1].at = '2026-12-18T10:00:00.010Z';
        w.logs[2].at = '2026-12-18T10:00:00.020Z';
        run.logs = [{ ...w.logs[2], level: 'info' }];
      }
      const accepted = await submit(body);
      expect(accepted.status).toBe(202);
      await approve(accepted.body.receipt.id);
      expect((await poll(accepted.body.receipt.id)).receipt.verification).toMatchObject({ restored: 4, checked: true });
      expect(get(w.releaseId)).toMatchObject({ firstEventSeq: 1, logs: w.logs, finishedAt: at });
    });

    it('rechecks all targets before mutating any window', async () => {
      const body = fixture();
      const id = (await submit(body)).body.receipt.id;
      get(body.args.windows[1].releaseId).commitSha = 'f'.repeat(40);
      await approve(id);
      expect((await poll(id)).receipt).toMatchObject({ status: 'failed', code: 'release_log_snapshot_changed' });
      for (const w of body.args.windows) expect(get(w.releaseId).logs).toHaveLength(1);
    });

    it('a lost storage acknowledgement is unknown and cannot authorize replay', async () => {
      const body = fixture();
      const id = (await submit(body)).body.receipt.id;
      vi.spyOn(stateService, 'flush').mockRejectedValueOnce(new Error('private-error'));
      await approve(id);
      const result = await poll(id);
      expect(result.receipt).toMatchObject({ status: 'unknown', code: 'execution_unknown', nextAction: 'verify_result', retryable: false });
      expect(JSON.stringify(result)).not.toContain('private-');
      expect((await submit(body)).body.receipt.status).toBe('not_accepted');
    });

    it('a fresh controller cannot authorize an import from just its persisted summary', async () => {
      const body = fixture();
      const id = (await submit(body)).body.receipt.id;
      const storagePath = path.join(path.dirname(stateService.getCacheBase()), 'operator-approvals.json');
      operatorApprovalService.init({ stateService, shell, repoRoot: tmpDir, storagePath: null });
      operatorApprovalService.init({ stateService, shell, repoRoot: tmpDir, storagePath });
      expect((await poll(id)).receipt).toMatchObject({ status: 'expired', code: 'release_log_source_expired',
        retryable: true, nextAction: 'request_again' });
      expect((await approve(id)).status).toBe(404);
      for (const w of body.args.windows) expect(get(w.releaseId).logs).toHaveLength(1);
    });
  });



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

  it('系统管理员调用 GET /operator/ops → 放行(200)', async () => {
    const res = await request(server, 'GET', '/api/cds-system/operator/ops', undefined, OWNER);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.ops)).toBe(true);
  });

  it('系统管理员调用 approve(请求不存在)→ 过了鉴权门,落到 404 而非 403', async () => {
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

  it.each([
    { exitCode: 0, stderr: '', check: false },
    { exitCode: 0, stderr: 'private-error', check: true },
    { exitCode: 7, stderr: '', check: false },
    { exitCode: 7, stderr: 'private-error', check: true },
  ])('退出码 $exitCode，标准错误标记 $check，精确授权不跨凭据、不跨参数', async ({ exitCode, stderr, check }) => {
    shell.addResponse('private-command', { stdout: 'private-output', stderr, exitCode });
    const body = { opId: 'shell.run', args: { command: 'private-command' } };
    const created = await request(server, 'POST', base + '/request', body, AGENT);
    const path = base + '/requests/' + created.body.request.id;
    const approved = await request(server, 'POST', path + '/approve', { scope: 'session' }, OWNER);
    expect(approved.body.receipt).toMatchObject({ status: 'approved', nextAction: 'poll', retryable: false });
    const done = await request(server, 'GET', path, undefined, AGENT);
    expect(done.body.request.result.details.exitCode).toBe(exitCode);
    expect(done.body.receipt.verification).toEqual({
      kind: 'process_exit', exitCode, ...(check ? { stderrPresent: true } : {}),
    });
    expect(done.body.receipt).toMatchObject(exitCode === 0
      ? { status: 'completed', code: 'completed', nextAction: check ? 'verify_result' : 'done', retryable: false }
      : { status: 'failed', code: 'shell_exit_nonzero', nextAction: 'verify_result', retryable: false });
    expect(JSON.stringify(done.body.receipt)).not.toContain('private-');
    const fake = { 'x-test-caller': 'another', authorization: 'Bearer first-agent' };
    expect((await request(server, 'POST', base + '/request', body, fake)).status).toBe(202);
    const changed = { ...body, args: { command: 'different' } };
    expect((await request(server, 'POST', base + '/request', changed, AGENT)).status).toBe(202);
    const reused = await request(server, 'POST', base + '/request', body, AGENT);
    expect(reused.body.request.approvedScope).toBe('session');
    expect(reused.body.receipt.status).toBe(exitCode === 0 ? 'completed' : 'failed');
    expect(reused.body.receipt.nextAction).toBe(done.body.receipt.nextAction);
    expect(reused.body.receipt.verification).toEqual(done.body.receipt.verification);
    expect(JSON.stringify(reused.body.receipt)).not.toContain('private-');
    expect(reused.body.ok).toBe(exitCode === 0);
    expect(shell.commands).toEqual(['private-command', 'private-command']);
  });
});
