/**
 * Tests for 被动授权(passive access grant)— 最短路径版(免密发起 + 一次性 pollToken)。
 *
 * Covers the security-critical properties:
 *   1) 免密发起:无任何凭据即可 POST 发起,返回一次性 pollToken
 *   2) 轮询必须带正确 pollToken;无/错 token → 403(攻击者取不走别人批准的密钥)
 *   3) 防刷:同项目 pending 超过上限 → 429
 *   4) 全生命周期:发起 → 操作员批准 → 凭 token 取授权密钥一次 → 再轮询无明文
 *   5) 操作员列表不暴露授权密钥明文,也不暴露 pollTokenHash
 *   6) 拒绝路径
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';
import { createAccessRequestsRouter } from '../../src/routes/access-requests.js';
import { resolveEngineeringPlanningAccess } from '../../src/services/engineering-planning-access.js';
import { DesignWorkspaceService, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { StateService } from '../../src/services/state.js';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';
import { isPublicAgentSetupRoute } from '../../src/shared/agent-setup.js';
import { isMonitorOnboardingAgentRoute } from '../../src/shared/monitor-onboarding.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(headers || {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode!, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Access Requests (被动授权 · 最短路径)', () => {
  it('项目删除后存量回执自动归档，审计和其他正常授权保持原样，重新加载仍归档', async () => {
    const now = new Date().toISOString();
    const receipt = {
      id: 'completed-bootstrap', kind: 'bootstrap' as const, projectId: '__new_project__',
      agentName: 'Codex', purpose: '归档回归', status: 'approved' as const,
      pollTokenHash: 'a'.repeat(64), createdAt: now, decidedAt: now, deliveredAt: now,
      creationReceiptEnabled: true, createdProject: { id: 'proj-a', name: 'Alpha', createdAt: now },
    };
    stateService.addAccessRequest(receipt);
    stateService.addAccessRequest({ ...receipt, id: 'creating-bootstrap', createdProject: undefined });
    stateService.addAccessRequest({ ...receipt, id: 'project-approval', kind: 'project', projectId: 'proj-a', createdProject: undefined });
    let response = await request(server, 'GET', '/api/access-requests');
    expect(response.body.requests.find((r: any) => r.id === receipt.id).receiptArchived).not.toBe(true);
    stateService.removeProject('proj-a');
    await flushAllJsonStateStores();
    stateService.load();
    response = await request(server, 'GET', '/api/access-requests');
    expect(response.body.requests.find((r: any) => r.id === receipt.id)).toMatchObject({
      receiptArchived: true, creationReceiptEnabled: false, status: 'approved', createdProject: receipt.createdProject,
    });
    for (const id of ['creating-bootstrap', 'project-approval']) {
      expect(response.body.requests.find((r: any) => r.id === id).receiptArchived).not.toBe(true);
    }
    expect(stateService.getAccessRequest(receipt.id)).toEqual(receipt);
    expect(JSON.stringify(response.body)).not.toContain(receipt.pollTokenHash);
  });


  let tmpDir: string;
  let stateService: StateService;
  let server: http.Server;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-accessreq-test-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    stateService.load();
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'proj-a', slug: 'proj-alpha', name: 'Alpha', kind: 'git',
      dockerNetwork: 'cds-proj-a', legacyFlag: false, createdAt: now, updatedAt: now,
    });

    const app = express();
    app.use(express.json());
    // Faithfully replicate server.ts auth gate:
    //  - the two access-request endpoints are public (no auth);
    //  - everything else: simulate operator cookie auth.
    app.use((req, _res, next) => {
      if (req.method === 'POST' && /^\/api\/projects\/[^/]+\/access-requests$/.test(req.path)) return next();
      if (req.method === 'GET' && /^\/api\/projects\/[^/]+\/access-requests\/[^/]+$/.test(req.path)) return next();
      if (req.method === 'POST' && req.path === '/api/bootstrap-access-requests') return next();
      if ((req.method === 'GET' || req.method === 'DELETE') && /^\/api\/bootstrap-access-requests\/[^/]+$/.test(req.path)) return next();
      // 默认模拟原始账号的人类 cookie 登录;带 x-local-user 时模拟持久化本地会话;
      // 带 x-machine-key 时模拟「机器密钥通过全局鉴权但不是人」。
      if (req.headers['x-member'] === '1') {
        (req as any).cdsUser = { id: 'member', username: 'member', isSystemOwner: false, authProvider: 'local' };
        (req as any).cdsSession = { id: 'member-session' };
        return next();
      }
      if (req.headers['x-machine-key'] !== '1') {
        if (req.headers['x-local-user'] === '1') {
          (req as any).cdsUser = {
            username: 'local-owner', isSystemOwner: true, authProvider: 'local',
          };
          (req as any).cdsSession = { id: 'local-session' };
        } else {
          (req as any)._cdsCookieAuth = true;
          (req as any)._cdsBasicHumanAuth = true;
          (req as any).cdsUser = {
            username: 'legacy-owner', isSystemOwner: true, authProvider: 'legacy',
          };
        }
      }
      next();
    });
    app.use('/api', createAccessRequestsRouter({ stateService }));
    server = app.listen(0);
  });

  it.each(['rejected', 'expired', 'cancelled'] as const)('发起方清理保留原%s终态与审批记录，不重复发事件', async terminal => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Terminal', repository: 'https://github.com/acme/terminal' },
    });
    expect(init.status).toBe(201);
    const id = init.body.requestId, headers = { 'X-Poll-Token': init.body.pollToken };
    const endpoint = `/api/bootstrap-access-requests/${id}`;
    if (terminal === 'rejected') {
      expect((await request(server, 'POST', `/api/access-requests/${id}/reject`, { reason: '原操作员拒绝' })).status).toBe(200);
    } else if (terminal === 'expired') {
      stateService.updateAccessRequest(id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
      expect((await request(server, 'GET', '/api/access-requests')).status).toBe(200);
    } else expect((await request(server, 'DELETE', endpoint, undefined, headers)).status).toBe(200);
    const before = structuredClone(stateService.getAccessRequest(id));
    expect(before?.status).toBe(terminal);
    const events: unknown[] = [];
    const unsubscribe = cdsEventsBus.subscribe(event => {
      if (event.type === 'access-request.decided') events.push(event.data);
    });
    try {
      const cleanup = await request(server, 'DELETE', endpoint, undefined, headers);
      expect(cleanup.status).toBe(200);
      expect(stateService.getAccessRequest(id)).toEqual(before);
      expect(events).toEqual([]);
      expect(cleanup.body.cancelled).toBe(terminal === 'cancelled');
      const poll = await request(server, 'GET', endpoint, undefined, headers);
      expect(poll.body.status).toBe(terminal);
      if (terminal === 'rejected') expect(poll.body.rejectReason).toBe('原操作员拒绝');
    } finally { unsubscribe(); }
  });

  it('普通成员不能枚举其他项目的授权目标、回执或批准申请', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      agentName: 'test', requestedProject: { name: 'Private', repository: 'https://github.com/acme/private' },
    });
    const headers = { 'x-member': '1' };
    const list = await request(server, 'GET', '/api/access-requests', undefined, headers);
    expect(list.status).toBe(403);
    expect(JSON.stringify(list.body)).not.toContain('acme/private');
    for (const action of ['approve', 'reject']) {
      const result = await request(server, 'POST', `/api/access-requests/${init.body.requestId}/${action}`, {}, headers);
      expect(result.status).toBe(403);
    }
    expect(stateService.getAccessRequest(init.body.requestId)?.status).toBe('pending');
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('免密发起 → 返回 requestId + 一次性 pollToken', async () => {
    const res = await request(server, 'POST', '/api/projects/proj-a/access-requests', { agentName: 'Claude', purpose: 'x' });
    expect(res.status).toBe(201);
    expect(typeof res.body.requestId).toBe('string');
    expect(typeof res.body.pollToken).toBe('string');
    expect(res.body.status).toBe('pending');
  });

  it.each([true, false])('一次项目接入后按当前项目协作设置核实实施登记能力，共享协作 %s', async enabled => {
    const projectId = 'delivery';
    const now = new Date().toISOString();
    stateService.addProject({
      id: projectId, slug: projectId, name: '交付项目', kind: 'git', agentKeyCollaboration: enabled,
      dockerNetwork: 'cds-delivery', legacyFlag: false, createdAt: now, updatedAt: now,
    });
    const endpoint = `/api/projects/${projectId}/access-requests`;
    const init = await request(server, 'POST', endpoint, {
      agentName: '项目助手', purpose: '负责设计实施、分支部署和验收回填',
    });
    expect(init.status).toBe(201);
    expect(stateService.getAgentKeys(projectId)).toHaveLength(0);
    const decision = await request(server, 'POST', `/api/access-requests/${init.body.requestId}/approve`, {}, { 'x-local-user': '1' });
    expect(decision.status).toBe(200);
    const delivery = await request(server, 'GET', `${endpoint}/${init.body.requestId}`, undefined, {
      'X-Poll-Token': init.body.pollToken,
    });
    expect(delivery.status).toBe(200);
    const identity = stateService.findAgentKeyForAuth(delivery.body.authorizationKey);
    expect(identity?.projectId).toBe(projectId);
    const agent = { cdsProjectKey: identity } as unknown as express.Request;
    const actor = resolveEngineeringPlanningAccess(agent, stateService, projectId, 'design');
    expect(actor?.kind).toBe('agent');
    const workspace = new DesignWorkspaceService(new FileProjectRevisionStore<DesignWorkspaceCommit>(tmpDir));
    const { permissions } = await workspace.intake(projectId, actor!);
    expect(permissions.feedback).toBe(true);
    expect(permissions.implementation === true).toBe(enabled);
    expect(resolveEngineeringPlanningAccess(agent, stateService, 'proj-a', 'design')).toBeNull();
    expect(stateService.listAccessRequests()).toHaveLength(1);
    expect(stateService.getAgentKeys(projectId)).toHaveLength(1);
  });

  it.each(['read', 'feedback', 'publish'] as const)('免密申请设计 %s，所有者批准后只签发同项目同范围凭据', async designAccess => {
    const endpoint = '/api/projects/proj-a/access-requests';
    const init = await request(server, 'POST', endpoint, { agentName: 'Design agent', designAccess });
    expect(init.status).toBe(201);
    const requestId = init.body.requestId as string;
    const list = await request(server, 'GET', '/api/access-requests');
    const row = list.body.requests.find((entry: { id: string }) => entry.id === requestId);
    expect(row).toMatchObject({ projectId: 'proj-a', designAccess, status: 'pending' });
    expect(row).not.toHaveProperty('pollTokenHash');
    expect(row).not.toHaveProperty('issuedKeyPlaintext');
    expect(stateService.getAgentKeys('proj-a')).toHaveLength(0);

    const approve = await request(server, 'POST', `/api/access-requests/${requestId}/approve`, {}, { 'x-local-user': '1' });
    expect(approve.status).toBe(200);
    expect(JSON.stringify(approve.body).includes('cdsp_')).toBe(false);
    const deliveryPath = `${endpoint}/${requestId}`;
    expect((await request(server, 'GET', deliveryPath)).status).toBe(403);
    const pollHeaders = { 'X-Poll-Token': init.body.pollToken };
    const delivery = await request(server, 'GET', deliveryPath, undefined, pollHeaders);
    expect(delivery.status).toBe(200);
    const key = delivery.body.authorizationKey as unknown;
    expect(typeof key === 'string' && key.startsWith('cdsp_')).toBe(true);
    const credential = typeof key === 'string' ? stateService.findAgentKeyForAuth(key) : null;
    expect(credential).toMatchObject({ projectId: 'proj-a', designAccess });
    expect(credential).not.toHaveProperty('planningAccess');
    expect(stateService.getAgentKeys('proj-a')).toHaveLength(1);
    expect(stateService.getProjectGrants()).toHaveLength(0);
    const repoll = await request(server, 'GET', deliveryPath, undefined, pollHeaders);
    expect(Object.hasOwn(repoll.body, 'authorizationKey')).toBe(false);
    expect(repoll.body).toMatchObject({ status: 'approved', delivered: true });
  });

  it.each([null, '', 'write', ['publish'], 1].map(designAccess => ({ designAccess })))('拒绝无效设计授权范围 %#，留下零申请和零密钥', async ({ designAccess }) => {
    const result = await request(server, 'POST', '/api/projects/proj-a/access-requests', { designAccess });
    expect(result.status).toBe(400);
    expect(stateService.listAccessRequests()).toHaveLength(0);
    expect(stateService.getAgentKeys('proj-a')).toHaveLength(0);
  });

  it('持有该项目权限的普通成员和机器均不能批准设计发布申请', async () => {
    const now = new Date().toISOString();
    stateService.addPrincipal({ id: 'human:member', name: 'Project member', kind: 'human', status: 'active', createdAt: now });
    stateService.addProjectGrant({ id: 'member-project', projectId: 'proj-a', principalId: 'human:member', origin: 'approved', grantedAt: now });
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests', { designAccess: 'publish' });
    expect(init.status).toBe(201);
    const requestId = init.body.requestId as string;
    const approvalIdentities: Record<string, string>[] = [{ 'x-member': '1' }, { 'x-machine-key': '1' }];
    for (const headers of approvalIdentities) {
      const result = await request(server, 'POST', `/api/access-requests/${requestId}/approve`, {}, headers);
      expect(result.status).toBe(403);
    }
    expect(stateService.getAccessRequest(requestId)?.status).toBe('pending');
    expect(stateService.getAgentKeys('proj-a')).toHaveLength(0);
    expect(stateService.getProjectGrants().map(grant => grant.id)).toEqual(['member-project']);
  });

  it('同意已有主体的设计申请时不补发通用项目授权', async () => {
    const principalId = 'design-request-principal';
    const now = new Date().toISOString();
    const identity = 'cdsu_synthetic_design_request_fixture';
    stateService.addProject({ id: 'proj-b', slug: 'proj-beta', name: 'Beta', kind: 'git', dockerNetwork: 'cds-proj-b',
      legacyFlag: false, createdAt: now, updatedAt: now });
    stateService.addPrincipal({ id: principalId, name: 'Design request fixture', kind: 'machine', status: 'active', createdAt: now });
    stateService.addUserCredential({ id: 'design-request-credential', principalId, createdAt: now,
      hash: createHash('sha256').update(identity).digest('hex'), expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests',
      { designAccess: 'publish' }, { 'X-AI-Access-Key': identity });
    expect(init.status).toBe(201);
    const requestId = init.body.requestId as string;
    expect(stateService.getAccessRequest(requestId)?.principalId).toBe(principalId);
    expect((await request(server, 'POST', `/api/access-requests/${requestId}/approve`, {}, { 'x-local-user': '1' })).status).toBe(200);
    expect(stateService.getProjectGrants()).toHaveLength(0);
    expect(stateService.getAgentKeys('proj-a').map(key => key.designAccess)).toEqual(['publish']);
    const delivery = await request(server, 'GET', `/api/projects/proj-a/access-requests/${requestId}`, undefined, {
      'X-Poll-Token': init.body.pollToken,
    });
    expect(delivery.status).toBe(200);
    const key = delivery.body.authorizationKey as unknown;
    expect(typeof key === 'string' && key.startsWith('cdsp_')).toBe(true);
    const credential = typeof key === 'string' ? stateService.findAgentKeyForAuth(key) : null;
    expect(credential).toMatchObject({ projectId: 'proj-a', designAccess: 'publish' });
    const authenticatedRequest = { cdsProjectKey: credential } as unknown as express.Request;
    expect(resolveEngineeringPlanningAccess(authenticatedRequest, stateService, 'proj-a', 'design'))
      .toMatchObject({ kind: 'agent', permissions: ['read', 'write'], gitPublishOnly: true });
    expect(resolveEngineeringPlanningAccess(authenticatedRequest, stateService, 'proj-a')).toBeNull();
    expect(resolveEngineeringPlanningAccess(authenticatedRequest, stateService, 'proj-b', 'design')).toBeNull();

    expect(stateService.setPrincipalStatus(principalId, 'disabled')).toBe(true);
    expect(typeof key === 'string' ? stateService.findAgentKeyForAuth(key) : null).toBeNull();
    expect(resolveEngineeringPlanningAccess(authenticatedRequest, stateService, 'proj-a', 'design')).toBeNull();
    expect(stateService.setPrincipalStatus(principalId, 'active')).toBe(true);
    expect(typeof key === 'string' ? stateService.findAgentKeyForAuth(key) : null).toMatchObject({ projectId: 'proj-a' });

    stateService.addProjectGrant({ id: 'explicit-project-grant', projectId: 'proj-a', principalId, origin: 'approved', grantedAt: now });
    expect(stateService.revokeProjectGrant('explicit-project-grant')).toBe(true);
    expect(typeof key === 'string' ? stateService.findAgentKeyForAuth(key) : null).toBeNull();
    expect(resolveEngineeringPlanningAccess(authenticatedRequest, stateService, 'proj-a', 'design')).toBeNull();
    expect((await request(server, 'POST', '/api/projects/proj-a/access-requests', { designAccess: 'publish' },
      { 'X-AI-Access-Key': identity })).status).toBe(403);
    expect(stateService.listAccessRequests()).toHaveLength(1);
  });

  it('轮询必须带正确 pollToken:无/错 token → 403', async () => {
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'x' });
    const reqId = init.body.requestId as string;
    // 无 token
    expect((await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`)).status).toBe(403);
    // 错 token
    expect((await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': 'wrong' })).status).toBe(403);
    // 对 token → 200 pending
    const ok = await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect(ok.body).toEqual({ status: 'pending' });
  });

  it('防刷:同项目 pending 超过上限 → 429', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: `p${i}` });
      expect(r.status).toBe(201);
    }
    const over = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'overflow' });
    expect(over.status).toBe(429);
  });

  it('全生命周期:发起 → 批准 → 凭 token 取授权密钥一次', async () => {
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests',
      { agentName: 'Claude', purpose: '需要全权读环境变量' });
    const reqId = init.body.requestId as string;
    const token = init.body.pollToken as string;

    // 操作员列表:看得到 pending,但不暴露 pollTokenHash / issuedKeyPlaintext
    const list = await request(server, 'GET', '/api/access-requests');
    expect(list.body.pendingCount).toBe(1);
    expect(list.body.requests[0]).not.toHaveProperty('pollTokenHash');
    expect(list.body.requests[0].projectName).toBe('Alpha');
    expect(list.body.requests[0]).not.toHaveProperty('issuedKeyPlaintext');
    expect(list.body.requests[0]).not.toHaveProperty('designAccess');

    // 批准 → 操作员响应不含明文
    const approve = await request(server, 'POST', `/api/access-requests/${reqId}/approve`, {});
    expect(approve.status).toBe(200);
    expect(JSON.stringify(approve.body)).not.toContain('cdsp_');

    // 凭 token 轮询 → 取到授权密钥一次,且它是可用的全权项目 key
    const deliver = await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': token });
    expect(deliver.body.status).toBe('approved');
    expect(deliver.body.authorizationKey).toMatch(/^cdsp_/);
    expect(stateService.findAgentKeyForAuth(deliver.body.authorizationKey)).toEqual(
      { projectId: 'proj-a', keyId: expect.any(String) },
    );

    // 再轮询 → 无明文(一次性交付)
    const deliver2 = await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': token });
    expect(deliver2.body).toEqual({ status: 'approved', delivered: true });
  });

  it('首次接入:免密申请 → 人类批准 → 只交付一次性 create-only key', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      agentName: 'Codex', purpose: '部署一个新仓库', requestedProject: { name: 'Demo', repository: 'https://github.com/acme/demo' },
    });
    expect(init.status).toBe(201);
    const reqId = init.body.requestId as string;
    const token = init.body.pollToken as string;

    const list = await request(server, 'GET', '/api/access-requests');
    const item = list.body.requests.find((entry: any) => entry.id === reqId);
    expect(item).toMatchObject({ kind: 'bootstrap', projectId: '__new_project__' });
    expect(item).not.toHaveProperty('pollTokenHash');

    const approve = await request(server, 'POST', `/api/access-requests/${reqId}/approve`, {});
    expect(approve.status).toBe(200);
    expect(JSON.stringify(approve.body)).not.toContain('cdsg_');

    const deliver = await request(server, 'GET', `/api/bootstrap-access-requests/${reqId}`, undefined, {
      'X-Poll-Token': token,
    });
    expect(deliver.body.authorizationKey).toMatch(/^cdsg_/);
    const match = stateService.findGlobalAgentKeyForAuth(deliver.body.authorizationKey);
    expect(match?.access).toEqual({ canCreateProjects: true, projects: [] });
    const entry = stateService.getGlobalAgentKeys().find((key) => key.id === match?.keyId);
    expect(entry?.oneTime).toBe(true);
    expect(entry?.creationTarget).toEqual({ name: 'Demo', repository: 'github.com/acme/demo' });
    const receiptList = await request(server, 'GET', '/api/access-requests');
    const receipt = receiptList.body.requests.find((row: any) => row.id === reqId);
    expect(receipt.status).toBe('approved');
    expect(receipt.creationReceiptEnabled).toBe(true);
    expect(receipt.deliveredAt).toEqual(expect.any(String));
    expect(receipt.createdProject).toBeUndefined();
    expect(receipt.issuedKeyPlaintext).toBeUndefined();

    const deliverAgain = await request(server, 'GET', `/api/bootstrap-access-requests/${reqId}`, undefined, {
      'X-Poll-Token': token,
    });
    expect(deliverAgain.body).toEqual({ status: 'approved', delivered: true });
  });

  it('超时申请不能晚批，列表与轮询均不再显示可批准授权', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Timeout', repository: 'https://github.com/acme/demo' }, waitSeconds: 10,
    });
    const id = init.body.requestId;
    expect(Date.parse(stateService.getAccessRequest(id)!.expiresAt!) - Date.now()).toBeLessThanOrEqual(10_000);
    stateService.updateAccessRequest(id, { expiresAt: new Date(Date.now() - 1).toISOString() });
    const approve = await request(server, 'POST', `/api/access-requests/${id}/approve`, {});
    expect(approve.status).toBe(409);
    expect(stateService.getGlobalAgentKeys()).toHaveLength(0);
    const poll = await request(server, 'GET', `/api/bootstrap-access-requests/${id}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect(poll.body.status).toBe('expired');
    expect((await request(server, 'GET', '/api/access-requests')).body.pendingCount).toBe(0);
  });

  it('批准未领取后超时会撤销密钥并清空明文，不能用于创建项目', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Timeout', repository: 'https://github.com/acme/demo' },
    });
    const id = init.body.requestId;
    await request(server, 'POST', `/api/access-requests/${id}/approve`, {});
    const plaintext = stateService.getAccessRequest(id)!.issuedKeyPlaintext!;
    stateService.updateAccessRequest(id, { expiresAt: new Date(Date.now() - 1).toISOString() });
    expect(stateService.findGlobalAgentKeyForAuth(plaintext)).toBeNull();
    expect(stateService.getAccessRequest(id)).toMatchObject({ status: 'expired' });
    expect(stateService.getAccessRequest(id)!.issuedKeyPlaintext).toBeUndefined();
  });

  it('取消仅认本申请票据，批准前后均能收口，不能撤销已经创建的项目', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Cancel', repository: 'https://github.com/acme/demo' },
    });
    const id = init.body.requestId;
    const route = `/api/bootstrap-access-requests/${id}`;
    expect((await request(server, 'DELETE', route, undefined, { 'X-Poll-Token': 'wrong' })).status).toBe(403);
    await request(server, 'POST', `/api/access-requests/${id}/approve`, {});
    const delivered = await request(server, 'GET', route, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect((await request(server, 'DELETE', route, undefined, { 'X-Poll-Token': init.body.pollToken })).status).toBe(200);
    expect(stateService.findGlobalAgentKeyForAuth(delivered.body.authorizationKey)).toBeNull();
    expect((await request(server, 'POST', `/api/access-requests/${id}/approve`, {})).status).toBe(409);
    stateService.updateAccessRequest(id, { status: 'approved', createdProject: { id: 'real', name: 'Cancel', createdAt: new Date().toISOString() } });
    expect((await request(server, 'DELETE', route, undefined, { 'X-Poll-Token': init.body.pollToken })).status).toBe(409);
    expect(stateService.getAccessRequest(id)!.status).toBe('approved');
  });

  it('未领取的一次凭据按自身期限过期，不交付已失效授权', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Undelivered', repository: 'https://github.com/acme/undelivered' },
    });
    expect(init.status).toBe(201);
    const id = init.body.requestId;
    expect((await request(server, 'POST', `/api/access-requests/${id}/approve`, {})).status).toBe(200);
    const item = stateService.getAccessRequest(id)!;
    const key = stateService.getGlobalAgentKeys().find(k => k.id === item.issuedKeyId)!;
    const plaintext = item.issuedKeyPlaintext;
    expect(item.deliveredAt).toBeUndefined();
    expect(Date.parse(item.expiresAt!)).toBeGreaterThan(Date.now());
    expect(plaintext).toBeTruthy();
    key.expiresAt = new Date(Date.now() - 1).toISOString();
    const poll = await request(server, 'GET', `/api/bootstrap-access-requests/${id}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect(poll.status).toBe(200);
    expect(poll.body.status).toBe('expired');
    expect(poll.body.authorizationKey).toBeUndefined();
    expect(item.issuedKeyPlaintext).toBeUndefined();
    expect(item.status).toBe('expired');
    expect(key.revokedAt).toBeTruthy();
  });

  it('领取但未建项目的一次凭据有硬过期，正常全局凭据不新增期限', async () => {
    const legacy = 'cdsg_local-legacy-fixture';
    stateService.addGlobalAgentKey({ id: 'legacy-unrelated', label: '原长期凭据', scope: 'rw',
      hash: createHash('sha256').update(legacy).digest('hex'), access: { canCreateProjects: false, projects: ['proj-a'] },
      createdAt: '2026-01-01T00:00:00Z' });
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Abandoned', repository: 'https://github.com/acme/demo' },
    });
    const id = init.body.requestId;
    await request(server, 'POST', `/api/access-requests/${id}/approve`, {});
    const delivered = await request(server, 'GET', `/api/bootstrap-access-requests/${id}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    const entry = stateService.getGlobalAgentKeys().find(k => k.id === stateService.getAccessRequest(id)!.issuedKeyId)!;
    expect(entry.expiresAt).toBeTruthy();
    entry.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(stateService.findGlobalAgentKeyForAuth(delivered.body.authorizationKey)).toBeNull();
    expect(stateService.getAccessRequest(id)!.status).toBe('expired');
    expect(stateService.findGlobalAgentKeyForAuth(legacy)).toMatchObject({ keyId: 'legacy-unrelated', access: { canCreateProjects: false, projects: ['proj-a'] } });
    expect(stateService.getGlobalAgentKeys().find(k => k.id === 'legacy-unrelated')!.revokedAt).toBeUndefined();
  });

  it.each(['pending', 'approved'])('过期的%s申请发送原审批刷新事件且不重复', async status => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Expiry event', repository: 'https://github.com/acme/expiry' },
    });
    const id = init.body.requestId;
    if (status === 'approved') await request(server, 'POST', `/api/access-requests/${id}/approve`, {});
    const plaintext = stateService.getAccessRequest(id)!.issuedKeyPlaintext;
    const events: unknown[] = [];
    const unsubscribe = cdsEventsBus.subscribe(event => { if (event.type === 'access-request.decided') events.push(event.data); });
    try {
      stateService.updateAccessRequest(id, { expiresAt: new Date(Date.now() - 1).toISOString() });
      if (plaintext) expect(stateService.findGlobalAgentKeyForAuth(plaintext)).toBeNull();
      const snapshot = await request(server, 'GET', '/api/access-requests');
      expect(snapshot.body.pendingCount).toBe(0);
      expect(events).toEqual([{ requestId: id, status: 'expired', pendingCount: 0 }]);
      await request(server, 'GET', '/api/access-requests');
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(init.body.pollToken);
      if (plaintext) expect(JSON.stringify(events)).not.toContain(plaintext);
    } finally { unsubscribe(); }
  });

  it('实际公共网关允许原票据撤销入口且不放行其他写法', () => {
    const source = fs.readFileSync(new URL('../../src/server.ts', import.meta.url), 'utf8');
    const ast = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
    const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'isPublicAccessRequestRoute');
    expect(declaration).toBeDefined();
    const javascript = ts.transpileModule(declaration!.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const gate = vm.runInNewContext(javascript + '; isPublicAccessRequestRoute', { isPublicAgentSetupRoute, isMonitorOnboardingAgentRoute });
    expect(gate('DELETE', '/api/bootstrap-access-requests/own-ticket')).toBe(true);
    expect(gate('PUT', '/api/bootstrap-access-requests/own-ticket')).toBe(false);
    expect(gate('DELETE', '/api/access-requests/other-ticket')).toBe(false);
    const session = 'a'.repeat(32);
    expect(gate('GET', `/api/uptime/onboarding-agent/${session}/instructions`)).toBe(true);
    expect(gate('POST', `/api/uptime/onboarding-agent/${session}/proposals`)).toBe(true);
    for (const [method, route] of [
      ['POST', `/api/uptime/onboarding-agent/${session}/instructions`],
      ['GET', `/api/uptime/onboarding-agent/${session}/proposals`],
      ['GET', `/api/uptime/onboarding-agent/${session}/instructions/`],
      ['POST', `/api/uptime/onboarding-agent/${session}/proposals/other`],
      ['GET', '/api/uptime/onboarding-agent/other-session/instructions'],
      ['GET', `/api/uptime/onboarding/${session}`],
      ['POST', `/api/uptime/onboarding/${session}/confirm`],
      ['DELETE', `/api/uptime/onboarding/${session}`],
    ]) expect(gate(method, route), `${method} ${route}`).toBe(false);
  });

  it('申请目标只保留项目名和脱敏仓库，不采信客户端创建回执', async () => {
    const init = await request(server, 'POST', '/api/bootstrap-access-requests', {
      agentName: 'Codex',
      requestedProject: { name: '  新人演练  ', repository: 'https://user:secret@github.com/example/demo.git?token=private#private' },
      createdProject: { id: 'forged', name: '假的成功' },
    });
    expect(init.status).toBe(201);
    const list = await request(server, 'GET', '/api/access-requests');
    const item = list.body.requests.find((entry: any) => entry.id === init.body.requestId);
    expect(item.requestedProject).toEqual({ name: '新人演练', repository: 'github.com/example/demo' });
    expect(item.createdProject).toBeUndefined();
    expect(JSON.stringify(item)).not.toContain('secret');
    expect(JSON.stringify(item)).not.toContain('private');
  });

  it('仓库目标保持原500字符界线，超过时拒绝而不截断授权目标', async () => {
    const repository = 'https://github.com/acme/' + 'r'.repeat(500 - 'github.com/acme/'.length);
    const accepted = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Demo', repository },
    });
    expect(accepted.status).toBe(201);
    const rejected = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'Demo', repository: repository + 'x' },
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('bootstrap_target_required');
    expect(stateService.listAccessRequests()).toHaveLength(1);
    expect(stateService.getAccessRequest(accepted.body.requestId)?.requestedProject?.repository).toHaveLength(500);
  });

  it('新申请缺少合法名称或仓库时不进入审批，不签发无目标权限', async () => {
    for (const requestedProject of [undefined, { name: 'Demo' }, { name: 'Demo', repository: 'file:///tmp/repo' }]) {
      const result = await request(server, 'POST', '/api/bootstrap-access-requests', { requestedProject });
      expect(result.status).toBe(400);
      expect(result.body.error).toBe('bootstrap_target_required');
    }
    expect(stateService.listAccessRequests()).toHaveLength(0);
    stateService.addAccessRequest({ id: 'old-unbound', kind: 'bootstrap', projectId: '__new_project__',
      agentName: 'Old', purpose: 'old', status: 'pending', createdAt: new Date().toISOString(), pollTokenHash: 'none' });
    expect((await request(server, 'POST', '/api/access-requests/old-unbound/approve', {})).status).toBe(409);
    expect(stateService.getGlobalAgentKeys()).toHaveLength(0);
  });

  it.each([60, 61, 100])('申请名称长度%s与原建项目60字符界线一致，超长目标不进入审批', async length => {
    const reply = await request(server, 'POST', '/api/bootstrap-access-requests', {
      requestedProject: { name: 'n'.repeat(length), repository: 'https://github.com/acme/demo' },
    });
    expect(reply.status).toBe(length <= 60 ? 201 : 400);
    expect(stateService.listAccessRequests()).toHaveLength(length <= 60 ? 1 : 0);
    expect(stateService.getGlobalAgentKeys()).toHaveLength(0);
  });

  it('拒绝路径:发起方凭 token 轮询看到 rejected + 原因', async () => {
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'x' });
    const reqId = init.body.requestId as string;
    const rej = await request(server, 'POST', `/api/access-requests/${reqId}/reject`, { reason: '不批' });
    expect(rej.status).toBe(200);
    const poll = await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect(poll.body).toEqual({ status: 'rejected', rejectReason: '不批' });
  });

  it('发起到不存在的项目 → 404', async () => {
    const res = await request(server, 'POST', '/api/projects/nope/access-requests', { purpose: 'x' });
    expect(res.status).toBe(404);
  });

  it.each([
    { label: '普通项目', designAccess: undefined },
    { label: '设计发布', designAccess: 'publish' },
  ])('未启用 SSO 的免登录本地模式可列出并批准 $label 申请', async ({ designAccess }) => {
    const app2 = express();
    app2.use(express.json());
    app2.use('/api', createAccessRequestsRouter({ stateService, authMode: 'disabled', isSsoEnabled: () => false }));
    const srv2 = app2.listen(0);
    try {
      const init = await request(srv2, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'local approval', designAccess });
      expect(init.status).toBe(201);
      const reqId = init.body.requestId as string;
      expect((await request(srv2, 'GET', '/api/access-requests')).status).toBe(200);
      expect((await request(srv2, 'POST', `/api/access-requests/${reqId}/approve`, {})).status).toBe(200);
      expect(stateService.getAgentKeys('proj-a').map(key => key.designAccess)).toEqual([designAccess]);
    } finally {
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
    }
  });

  it('启用 SSO 后，disabled 模式的设计审批仍要求已验证的系统管理员', async () => {
    let ssoEnabled = false;
    const app2 = express();
    app2.use(express.json());
    app2.use((req, _res, next) => {
      const approver = req.get('x-fixture-approver');
      if (approver && approver !== 'anonymous') {
        Object.assign(req, {
          cdsUser: { username: approver, isSystemOwner: approver !== 'member', authProvider: approver === 'sso' ? 'sso' : 'local' },
          cdsSession: { id: `fixture-${approver}-session` },
        });
      }
      next();
    });
    app2.use('/api', createAccessRequestsRouter({ stateService, authMode: 'disabled', isSsoEnabled: () => ssoEnabled }));
    const srv2 = app2.listen(0);
    try {
      const init = await request(srv2, 'POST', '/api/projects/proj-a/access-requests', { designAccess: 'publish' });
      expect(init.status).toBe(201);
      const requestId = init.body.requestId as string;
      const approve = `/api/access-requests/${requestId}/approve`;
      ssoEnabled = true;
      for (const approver of ['anonymous', 'member', 'sso']) {
        expect((await request(srv2, 'POST', approve, {}, { 'x-fixture-approver': approver })).status).toBe(403);
      }
      expect(stateService.getAccessRequest(requestId)?.status).toBe('pending');
      expect(stateService.getAgentKeys('proj-a')).toHaveLength(0);
      expect((await request(srv2, 'POST', approve, {}, { 'x-fixture-approver': 'owner' })).status).toBe(200);
      expect(stateService.getAgentKeys('proj-a').map(key => key.designAccess)).toEqual(['publish']);
    } finally {
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
    }
  });

  // 回归(Cursor/Codex 评审):approve/reject 必须是登录的人,机器密钥(API key)→ 403。
  // 否则项目 A 的 cdsp_ key 能批准项目 B 的申请 = 跨项目越权。
  it('机器密钥不能批准/拒绝(只有登录用户可以)', async () => {
    const init = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'x' });
    const reqId = init.body.requestId as string;
    const machine = { 'x-machine-key': '1' };
    expect((await request(server, 'POST', `/api/access-requests/${reqId}/approve`, {}, machine)).status).toBe(403);
    expect((await request(server, 'POST', `/api/access-requests/${reqId}/reject`, {}, machine)).status).toBe(403);
    // 列表也只给登录用户:机器密钥不得跨项目枚举别人的申请
    expect((await request(server, 'GET', '/api/access-requests', undefined, machine)).status).toBe(403);
    // 申请仍 pending(没被机器密钥动过)
    const poll = await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': init.body.pollToken });
    expect(poll.body.status).toBe('pending');
    // 人类(默认 cookie)可以批准
    expect((await request(server, 'POST', `/api/access-requests/${reqId}/approve`, {})).status).toBe(200);
  });

  it('持久化本地会话可以列出、批准和拒绝授权申请', async () => {
    const local = { 'x-local-user': '1' };
    const first = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'approve' });
    const second = await request(server, 'POST', '/api/projects/proj-a/access-requests', { purpose: 'reject' });

    expect((await request(server, 'GET', '/api/access-requests', undefined, local)).status).toBe(200);
    expect((await request(server, 'POST', `/api/access-requests/${first.body.requestId}/approve`, {}, local)).status).toBe(200);
    expect((await request(server, 'POST', `/api/access-requests/${second.body.requestId}/reject`, { reason: '不批' }, local)).status).toBe(200);

    const decided = stateService.listAccessRequests();
    expect(decided.find((item) => item.id === first.body.requestId)?.decidedBy).toBe('local-owner');
    expect(decided.find((item) => item.id === second.body.requestId)?.decidedBy).toBe('local-owner');
  });

  // 回归(真实环境抓到):发起存的是 project.id,调用方用 slug 轮询时不能误判 404。
  it('slug 与 id 混用:用 slug 发起 + 用 slug/id 任一轮询都能命中', async () => {
    // proj-a 的 slug 是 proj-alpha
    const init = await request(server, 'POST', '/api/projects/proj-alpha/access-requests', { purpose: 'slug' });
    expect(init.status).toBe(201);
    expect(init.body.projectId).toBe('proj-a');
    const reqId = init.body.requestId as string;
    const token = init.body.pollToken as string;
    // 用 slug 轮询
    expect((await request(server, 'GET', `/api/projects/proj-alpha/access-requests/${reqId}`, undefined, { 'X-Poll-Token': token })).body)
      .toEqual({ status: 'pending' });
    // 用 id 轮询(同一项目)
    expect((await request(server, 'GET', `/api/projects/proj-a/access-requests/${reqId}`, undefined, { 'X-Poll-Token': token })).body)
      .toEqual({ status: 'pending' });
  });
});
