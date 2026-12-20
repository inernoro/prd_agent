/**
 * 想法页上的操作：选方向、收口、申请过门由发起人本人在页面上做；收口时系统给出推荐项；
 * 新建想法后的接入进度按授权申请与会话点亮。
 */
import express from 'express';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createIdeaFlowRouter } from '../../src/routes/idea-flow.js';
import { IdeaError, type IdeaRequestActor } from '../../src/services/idea-flow-domain.js';
import { IdeaFlowService, type IdeaFlowCommit } from '../../src/services/idea-flow.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { IdeaCheckItem } from '../../src/shared/idea-flow.js';

const projectId = 'idea-repo';
const boss: IdeaRequestActor = { kind: 'human', id: 'u-boss', label: '老板', permissions: ['read', 'propose', 'write', 'approve'] };
const owner: IdeaRequestActor = { kind: 'human', id: 'u-owner', label: '王工', permissions: ['read', 'propose', 'write', 'approve'] };
const codex: IdeaRequestActor = { kind: 'agent', id: 'project-key:k1', label: '老板的 Codex', permissions: ['read', 'propose', 'write'], ownerUserId: 'u-boss' };
const item = (id: string, status: IdeaCheckItem['status'], gate = 'iterate'): IdeaCheckItem => ({ id, gate, title: id, status, detail: status === 'fail' ? `${id} 没过` : '' });
const report = (passed: number, total: number, commit: string) => ({
  phase: 'iterate', gates: ['base', 'iterate'], passed, total, commit,
  items: Array.from({ length: total }, (_, i) => item(`iterate.${i}`, i < passed ? 'pass' : 'fail')),
});

let dir: string;
let clock: number;
let service: IdeaFlowService;
let seq = 0;
const send = (actor: IdeaRequestActor, body: Record<string, unknown>) => service.command(projectId, actor, { requestId: `w-${++seq}`, ...body });
async function rejected(promise: Promise<unknown>): Promise<IdeaError> {
  const error = await promise.then(() => undefined, failure => failure);
  expect(error).toBeInstanceOf(IdeaError);
  return error as IdeaError;
}
async function iterating() {
  const ideaId = (await send(codex, { type: 'idea.register', name: `宠物成长日记 ${seq}` })).result.id;
  await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
  await send(boss, { type: 'gate.confirm', ideaId, gate: 'start' });
  await send(owner, { type: 'gate.review', ideaId, gate: 'start', verdict: 'pass', note: '范围清楚' });
  return ideaId;
}
/** 连续四轮同分：停滞，且自动冻结范围；回报指令后进入待收口。 */
async function stalledWith(passed: number, total: number) {
  const ideaId = await iterating();
  for (const sha of ['a1a1a1a', 'b2b2b2b', 'c3c3c3c', 'd4d4d4d']) {
    clock += 1000;
    await send(codex, { type: 'idea.report', ideaId, report: report(passed, total, sha) });
  }
  await send(codex, { type: 'directive.ack', ideaId, directiveId: 'D1', note: '已转告' });
  return ideaId;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'idea-web-'));
  clock = Date.parse('2026-12-20T01:00:00Z');
  service = new IdeaFlowService(new FileProjectRevisionStore<IdeaFlowCommit>(dir), {
    now: () => new Date(clock),
    runCheck: async ({ gate }) => ({ commit: 'c'.repeat(40), phase: gate, gates: ['base', gate], items: [item('start.brief', 'pass', 'start')], passed: 1, total: 1 }),
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('发起人的决定只能由发起人本人在页面上做', () => {
  it('流程负责人不能替老板收口或申请过门，Agent 代发起人可以', async () => {
    const ideaId = await stalledWith(5, 10);
    const blocked = await rejected(send(owner, { type: 'idea.decide', ideaId, choice: 'B', note: '只做记录体重' }));
    expect(blocked).toMatchObject({ status: 403, code: 'not_sponsor' });
    expect(blocked.message).toContain('纠偏');
    expect((await rejected(send(owner, { type: 'gate.request', ideaId, gate: 'iterate' }))).code).toBe('not_sponsor');
    expect((await send(boss, { type: 'idea.decide', ideaId, choice: 'B', note: '只做记录体重' })).result.closingRequired).toBe(false);
  });

  it('选方向同样只认发起人本人（先过发起人检查，再看画板）', async () => {
    const ideaId = (await send(codex, { type: 'idea.register', name: '会员积分' })).result.id;
    expect((await rejected(send(owner, { type: 'idea.pick', ideaId, code: 'B', note: '提醒优先' }))).code).toBe('not_sponsor');
    expect((await rejected(send(boss, { type: 'idea.pick', ideaId, code: 'B', note: '提醒优先' }))).code).not.toBe('not_sponsor');
  });
});

describe('收口推荐', () => {
  it('差得多推荐缩小范围，差得少推荐按现在申请', async () => {
    const wide = await stalledWith(5, 10);
    expect((await service.detail(projectId, wide)).summary.advice).toEqual({ choice: 'B', reason: '还差 5 项，收窄到最要紧的一件，再给 3 轮' });
    const close = await stalledWith(8, 10);
    expect((await service.detail(projectId, close)).summary.advice).toMatchObject({ choice: 'A', reason: expect.stringContaining('只差 2 项') });
  });

  it('预算用完且得分不到一半推荐先停；不需要收口时没有推荐', async () => {
    const ideaId = await iterating();
    await send(owner, { type: 'idea.budget', ideaId, budget: { iterateRounds: 2 } });
    for (const [passed, sha] of [[2, 'aaaaaaa'], [3, 'bbbbbbb']] as const) {
      clock += 1000;
      await send(codex, { type: 'idea.report', ideaId, report: report(passed, 10, sha) });
    }
    expect((await service.detail(projectId, ideaId)).summary.advice).toMatchObject({ choice: 'C' });
    const fresh = await iterating();
    expect((await service.detail(projectId, fresh)).summary.advice).toBeUndefined();
  });

  it('选过 A 后在下一轮推送前不再追问；新一轮仍停滞时重新要求收口', async () => {
    const ideaId = await stalledWith(5, 10);
    clock += 1000;
    expect((await send(boss, { type: 'idea.decide', ideaId, choice: 'A', note: '按现在申请' })).result).toMatchObject({ closingRequired: false });
    clock += 1000;
    const again = await send(codex, { type: 'idea.report', ideaId, report: report(5, 10, 'e5e5e5e') });
    expect(again.result.closingRequired).toBe(true);
  });
});

describe('接入进度', () => {
  let server: http.Server;
  afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));
  async function get(url: string) {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}${url}`);
    return { status: res.status, body: await res.json() };
  }
  async function listen(connectRequest?: Parameters<typeof createIdeaFlowRouter>[0]['connectRequest']) {
    const app = express();
    app.use('/api', createIdeaFlowRouter({ service, resolveAccess: () => boss, connectRequest }));
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
  }

  it('带上授权申请状态、能否就地批准，以及累计会话数', async () => {
    const ideaId = (await send(boss, { type: 'idea.register', name: '门店补货盘点' })).result.id;
    await listen((_req, project, idea) => ({ canApprove: true,
      request: { id: 'r1', status: 'approved', agentName: `Codex ${project}/${idea}`, createdAt: '2026-12-20T01:00:00Z', delivered: true } }));
    let status = await get(`/api/projects/${projectId}/ideas/${ideaId}/connect`);
    expect(status.body).toEqual({ canApprove: true, sessions: 0,
      request: { id: 'r1', status: 'approved', agentName: `Codex ${projectId}/${ideaId}`, createdAt: '2026-12-20T01:00:00Z', delivered: true } });
    await send(codex, { type: 'idea.session', ideaId });
    status = await get(`/api/projects/${projectId}/ideas/${ideaId}/connect`);
    expect(status.body.sessions).toBe(1);
  });

  it('没有授权申请服务时只报会话数；想法不存在是 404', async () => {
    const ideaId = (await send(boss, { type: 'idea.register', name: '门店补货盘点' })).result.id;
    await listen();
    expect((await get(`/api/projects/${projectId}/ideas/${ideaId}/connect`)).body).toEqual({ request: null, canApprove: false, sessions: 0 });
    expect((await get(`/api/projects/${projectId}/ideas/IDEA-099/connect`)).status).toBe(404);
  });
});
