import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdeaError, parseIdeaCommand, type IdeaRequestActor } from '../../src/services/idea-flow-domain.js';
import { IdeaFlowService, type IdeaCheckRunner, type IdeaFlowCommit } from '../../src/services/idea-flow.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { IdeaCheckItem } from '../../src/shared/idea-flow.js';

const projectId = 'idea-repo';
const HOUR = 3_600_000;
const boss: IdeaRequestActor = { kind: 'human', id: 'u-boss', label: '老板', permissions: ['read', 'propose', 'write', 'approve'] };
const owner: IdeaRequestActor = { kind: 'human', id: 'u-owner', label: '流程负责人', permissions: ['read', 'propose', 'write', 'approve'] };
const codex: IdeaRequestActor = { kind: 'agent', id: 'project-key:k1', label: '老板的 Codex', permissions: ['read', 'propose', 'write'], ownerUserId: 'u-boss' };
const reader: IdeaRequestActor = { kind: 'agent', id: 'project-key:k2', label: '只读', permissions: ['read'] };

const item = (id: string, status: IdeaCheckItem['status'], gate = 'start'): IdeaCheckItem => ({ id, gate, title: id, status, detail: status === 'fail' ? `${id} 没过` : '' });
const report = (passed: number, total: number, commit?: string) => ({
  phase: 'iterate', gates: ['base', 'iterate'], passed, total, ...(commit ? { commit } : {}),
  items: Array.from({ length: total }, (_, i) => item(`iterate.${i}`, i < passed ? 'pass' : 'fail', 'iterate')),
});

let dir: string;
let clock: number;
let checkItems: IdeaCheckItem[];
let checks: number;
let service: IdeaFlowService;
let seq = 0;

function makeService(runCheck?: IdeaCheckRunner) {
  return new IdeaFlowService(new FileProjectRevisionStore<IdeaFlowCommit>(dir), { now: () => new Date(clock), runCheck });
}
const runner: IdeaCheckRunner = async ({ gate }) => {
  checks += 1;
  return { commit: 'c'.repeat(40), phase: gate, gates: ['base', gate], items: checkItems,
    passed: checkItems.filter(row => row.status === 'pass').length, total: checkItems.filter(row => row.status !== 'pending' && row.status !== 'skip').length };
};
function send(actor: IdeaRequestActor, body: Record<string, unknown>) {
  return service.command(projectId, actor, { requestId: `r-${++seq}`, ...body });
}
async function rejected(promise: Promise<unknown>): Promise<IdeaError> {
  const error = await promise.then(() => undefined, failure => failure);
  expect(error).toBeInstanceOf(IdeaError);
  return error as IdeaError;
}
async function register(name = '补货助手') {
  return (await send(codex, { type: 'idea.register', name })).result.id;
}
async function passGate(ideaId: string, gate: 'start' | 'iterate' | 'launch') {
  await send(codex, { type: 'gate.request', ideaId, gate });
  await send(boss, { type: 'gate.confirm', ideaId, gate });
  return send(owner, { type: 'gate.review', ideaId, gate, verdict: 'pass', note: '范围清楚' });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'idea-flow-'));
  clock = Date.parse('2026-12-19T01:00:00Z');
  checkItems = [item('start.brief', 'pass'), item('start.owner', 'pending')];
  checks = 0;
  service = makeService(runner);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('登记与会话', () => {
  it('Agent 登记时发起人取凭据的主人，编号顺延', async () => {
    const receipt = await send(codex, { type: 'idea.register', name: '补货助手', branch: 'main' });
    expect(receipt.result).toMatchObject({ id: 'IDEA-001', phase: 'start', status: 'normal', sponsor: { id: 'u-boss' } });
    expect((await send(codex, { type: 'idea.register', name: '排班助手' })).result.id).toBe('IDEA-002');
    expect((await rejected(send(codex, { type: 'idea.register', name: '补货助手' }))).code).toBe('duplicate_name');
  });

  it('只读凭据不能写，命令里不能冒充项目或操作者', async () => {
    expect((await rejected(send(reader, { type: 'idea.register', name: 'x' }))).status).toBe(403);
    expect(() => parseIdeaCommand({ type: 'idea.register', requestId: 'r', name: 'x', actor: 'u-owner' })).toThrow(IdeaError);
  });

  it('两小时内重复开工算同一个会话；开始期第三个会话起只能收口', async () => {
    const ideaId = await register();
    await send(codex, { type: 'idea.session', ideaId });
    clock += HOUR;
    await send(codex, { type: 'idea.session', ideaId });
    let detail = await service.detail(projectId, ideaId);
    expect(detail.summary.budget).toMatchObject({ used: 1, limit: 2, unit: 'session', exhausted: false });
    clock += 3 * HOUR;
    await send(codex, { type: 'idea.session', ideaId });
    clock += 3 * HOUR;
    const third = await send(codex, { type: 'idea.session', ideaId });
    expect(third.result).toMatchObject({ status: 'closing', closingRequired: true });
    detail = await service.detail(projectId, ideaId);
    expect(detail.sync).toMatchObject({ closingRequired: true, budget: { used: 3, limit: 2, unit: 'session' } });
  });

  it('收口选 B 追加一个会话，选 C 暂停，暂停后只有流程负责人能恢复', async () => {
    const ideaId = await register();
    for (let i = 0; i < 3; i++) { await send(codex, { type: 'idea.session', ideaId }); clock += 3 * HOUR; }
    expect((await send(codex, { type: 'idea.decide', ideaId, choice: 'B', note: '只做补货清单' })).result.closingRequired).toBe(false);
    const paused = await send(codex, { type: 'idea.decide', ideaId, choice: 'C', note: '先放一放' });
    expect(paused.result).toMatchObject({ phase: 'paused', status: 'paused' });
    expect((await rejected(send(codex, { type: 'idea.resume', ideaId }))).status).toBe(403);
    expect((await rejected(send(boss, { type: 'idea.resume', ideaId }))).code).toBe('self_review');
    expect((await send(owner, { type: 'idea.resume', ideaId })).result).toMatchObject({ phase: 'start', status: 'normal' });
  });

  it('开始期停留满三天也算预算用完', async () => {
    const ideaId = await register();
    clock += 3 * 24 * HOUR;
    expect((await service.detail(projectId, ideaId)).summary).toMatchObject({ status: 'closing', daysInPhase: 3 });
  });
});

describe('立项门：机器检查、发起人确认、另一位成员审查', () => {
  it('服务端检查不过就不能申请；豁免只能由流程负责人给', async () => {
    const ideaId = await register();
    checkItems = [item('start.brief', 'fail'), item('start.direction', 'pass')];
    const failure = await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'start' }));
    expect(failure.code).toBe('gate_check_failed');
    expect(failure.extra?.items).toEqual([{ id: 'start.brief', title: 'start.brief', detail: 'start.brief 没过' }]);
    expect((await rejected(send(codex, { type: 'gate.waive', ideaId, gate: 'start', item: 'start.brief', reason: 'x' }))).status).toBe(403);
    expect((await rejected(send(boss, { type: 'gate.waive', ideaId, gate: 'start', item: 'start.brief', reason: 'x' }))).code).toBe('self_review');
    await send(owner, { type: 'gate.waive', ideaId, gate: 'start', item: 'start.brief', reason: '试点先放行' });
    const requested = await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
    expect(requested.result).toMatchObject({ status: 'reviewing', openGate: { gate: 'start', status: 'requested', check: { source: 'server' } } });
  });

  it('只有发起人本人能确认，发起人不能审查自己，审查通过才换期', async () => {
    const ideaId = await register();
    await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
    expect((await rejected(send(codex, { type: 'gate.confirm', ideaId, gate: 'start' }))).status).toBe(403);
    expect((await rejected(send(owner, { type: 'gate.confirm', ideaId, gate: 'start' }))).code).toBe('not_sponsor');
    expect((await rejected(send(owner, { type: 'gate.review', ideaId, gate: 'start', verdict: 'pass', note: 'ok' }))).code).toBe('unconfirmed');
    await send(boss, { type: 'gate.confirm', ideaId, gate: 'start' });
    expect((await rejected(send(boss, { type: 'gate.review', ideaId, gate: 'start', verdict: 'pass', note: 'ok' }))).code).toBe('self_review');
    const passed = await send(owner, { type: 'gate.review', ideaId, gate: 'start', verdict: 'pass', note: '值得做，范围清楚' });
    expect(passed.result).toMatchObject({ phase: 'iterate', status: 'normal', budget: { used: 0, limit: 10, unit: 'round' } });
    expect((await service.detail(projectId, ideaId)).idea.sponsor).toEqual({ id: 'u-boss', label: '老板' });
  });

  it('审查退回后可以再申请；申请错门或重复申请会被拒绝', async () => {
    const ideaId = await register();
    expect((await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'iterate' }))).code).toBe('wrong_gate');
    await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
    expect((await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'start' }))).code).toBe('gate_open');
    await send(owner, { type: 'gate.review', ideaId, gate: 'start', verdict: 'return', note: '不做什么没写清' });
    expect((await send(codex, { type: 'gate.request', ideaId, gate: 'start' })).result.status).toBe('reviewing');
  });

  it('检查跑不起来时明确拒绝，不放行', async () => {
    service = makeService(async () => { throw new Error('项目还没有克隆想法仓库'); });
    const ideaId = await register();
    const failure = await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'start' }));
    expect(failure).toMatchObject({ status: 503, code: 'check_unavailable' });
    expect(failure.message).toContain('项目还没有克隆想法仓库');
  });
});

describe('迭代期：打分、停滞、自动冻结、纠偏', () => {
  async function iterating() {
    const ideaId = await register();
    await passGate(ideaId, 'start');
    return ideaId;
  }

  it('同一提交只算一轮；连续三轮不涨即停滞并自动冻结范围，回报前不能申请开工门', async () => {
    const ideaId = await iterating();
    await send(codex, { type: 'idea.report', ideaId, report: report(5, 10, 'a1a1a1a') });
    await send(codex, { type: 'idea.report', ideaId, report: report(5, 10, 'a1a1a1a') });
    expect((await service.detail(projectId, ideaId)).summary.budget?.used).toBe(1);
    await send(codex, { type: 'idea.report', ideaId, report: report(4, 10, 'b2b2b2b') });
    await send(codex, { type: 'idea.report', ideaId, report: report(5, 10, 'c3c3c3c') });
    const fourth = await send(codex, { type: 'idea.report', ideaId, report: report(5, 10, 'd4d4d4d') });
    expect(fourth.result.status).toBe('directive');
    const detail = await service.detail(projectId, ideaId);
    expect(detail.sync.directives).toEqual([expect.objectContaining({ id: 'D1', type: '冻结范围', baseline: 'd4d4d4d', active: true })]);
    expect((await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'iterate' }))).code).toBe('directive_pending');
    const acked = await send(codex, { type: 'directive.ack', ideaId, directiveId: 'D1', note: '已转告，只修缺项' });
    expect(acked.result).toMatchObject({ status: 'stalled', closingRequired: true });
    // 收口选 B：重新数停滞窗口，并追加三轮。
    const narrowed = await send(codex, { type: 'idea.decide', ideaId, choice: 'B', note: '砍掉商品详情页' });
    expect(narrowed.result).toMatchObject({ status: 'normal', budget: { limit: 13 } });
  });

  it('得分在涨就不算停滞', async () => {
    const ideaId = await iterating();
    for (const [passed, sha] of [[3, 'aaaaaaa'], [4, 'bbbbbbb'], [4, 'ccccccc'], [6, 'ddddddd']] as const) {
      await send(codex, { type: 'idea.report', ideaId, report: report(passed, 10, sha) });
    }
    expect((await service.detail(projectId, ideaId)).summary).toMatchObject({ status: 'normal', trend: [0.3, 0.4, 0.4, 0.6] });
  });

  it('冻结范围默认用最新上报的提交做基线；没有上报过就要手填', async () => {
    const ideaId = await iterating();
    expect((await rejected(send(owner, { type: 'directive.issue', ideaId, directiveType: '冻结范围', text: '先别加页面' }))).code).toBe('invalid');
    await send(codex, { type: 'idea.report', ideaId, report: report(6, 10, 'abcdef1') });
    await send(owner, { type: 'directive.issue', ideaId, directiveType: '冻结范围', text: '先别加页面' });
    expect((await service.detail(projectId, ideaId)).sync.directives[0]).toMatchObject({ baseline: 'abcdef1' });
  });

  it('退回回到上一期并重置预算；Agent 不能下指令', async () => {
    const ideaId = await iterating();
    expect((await rejected(send(codex, { type: 'directive.issue', ideaId, directiveType: '提醒', text: 'x' }))).status).toBe(403);
    const back = await send(owner, { type: 'directive.issue', ideaId, directiveType: '退回', text: '要办成的事写成了功能清单，重写' });
    expect(back.result).toMatchObject({ phase: 'start', status: 'directive', budget: { used: 0, unit: 'session' } });
  });

  it('收口指令要求下一次先做收口题，收口后解除', async () => {
    const ideaId = await iterating();
    await send(owner, { type: 'directive.issue', ideaId, directiveType: '收口', text: '在原地打转，先收口' });
    await send(codex, { type: 'directive.ack', ideaId, directiveId: 'D1', note: '已提出收口题' });
    expect((await service.detail(projectId, ideaId)).summary).toMatchObject({ status: 'closing', closingRequired: true });
    clock += 1000;
    expect((await send(codex, { type: 'idea.decide', ideaId, choice: 'A', note: '按现在申请' })).result.closingRequired).toBe(false);
  });
});

describe('上线门与幂等', () => {
  it('上线门不跑机器检查、不设豁免，通过后已上线', async () => {
    const ideaId = await register();
    await passGate(ideaId, 'start');
    checkItems = [item('iterate.routes', 'pass')];
    await passGate(ideaId, 'iterate');
    const before = checks;
    expect((await rejected(send(owner, { type: 'gate.waive', ideaId, gate: 'launch', item: 'x', reason: 'y' }))).code).toBe('no_waiver');
    const live = await passGate(ideaId, 'launch');
    expect(checks).toBe(before);
    expect(live.result).toMatchObject({ phase: 'live', status: 'live' });
  });

  it('同一请求编号重放返回原回执，内容不同则冲突；版本不符也冲突', async () => {
    const first = await service.command(projectId, codex, { type: 'idea.register', requestId: 'same', name: '补货助手' });
    const again = await service.command(projectId, codex, { type: 'idea.register', requestId: 'same', name: '补货助手' });
    expect(again).toEqual({ ...first, reused: true });
    expect((await rejected(service.command(projectId, codex, { type: 'idea.register', requestId: 'same', name: '别的' }))).code)
      .toBe('idempotency_conflict');
    expect((await rejected(send(codex, { type: 'idea.session', ideaId: first.result.id, expectedVersion: 99 }))).code).toBe('version_conflict');
  });

  it('换一个服务实例从存储重放，状态一致', async () => {
    const ideaId = await register();
    await passGate(ideaId, 'start');
    const replayed = makeService(runner);
    expect((await replayed.detail(projectId, ideaId)).summary.phase).toBe('iterate');
    const board = await replayed.board(projectId, owner);
    expect(board.viewer.canGovern).toBe(true);
    expect((await replayed.board(projectId, codex)).viewer.canGovern).toBe(false);
  });
});
