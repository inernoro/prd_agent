import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import { createIdeaBoardPort, IDEA_BOARD_GROUP } from '../../src/services/idea-flow-boards.js';
import { IdeaError, type IdeaRequestActor } from '../../src/services/idea-flow-domain.js';
import { IdeaFlowService, type IdeaBoardPort, type IdeaCheckRunner, type IdeaFlowCommit } from '../../src/services/idea-flow.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import type { IdeaCheckItem } from '../../src/shared/idea-flow.js';

const projectId = 'idea-repo';
const boss: IdeaRequestActor = { kind: 'human', id: 'u-boss', label: '老板', permissions: ['read', 'propose', 'write', 'approve'] };
const owner: IdeaRequestActor = { kind: 'human', id: 'u-owner', label: '流程负责人', permissions: ['read', 'propose', 'write', 'approve'] };
const codex: IdeaRequestActor = { kind: 'agent', id: 'project-key:k1', label: '老板的 Codex', permissions: ['read', 'propose', 'write'], ownerUserId: 'u-boss' };
const teammate: DesignActor = { kind: 'human', id: 'u-dev', label: '研发', permissions: ['read'] };
const page = (title: string) => `<!doctype html><html><body><main><h1>${title}</h1></main></body></html>`;

let dir: string;
let clock: number;
let seq = 0;
let boards: DesignBoardService;
let service: IdeaFlowService;
let checkItems: IdeaCheckItem[];
let checkPages: string[] | undefined;

const runner: IdeaCheckRunner = async ({ gate }) => ({
  commit: 'c'.repeat(40), phase: gate, gates: ['base', gate], items: checkItems,
  passed: checkItems.filter(row => row.status === 'pass').length,
  total: checkItems.filter(row => row.status === 'pass' || row.status === 'fail').length,
  ...(checkPages ? { pages: checkPages } : {}),
});
function makeService(port?: IdeaBoardPort) {
  return new IdeaFlowService(new FileProjectRevisionStore<IdeaFlowCommit>(dir), { now: () => new Date(clock), runCheck: runner, boards: port });
}
function send(actor: IdeaRequestActor, body: Record<string, unknown>, requestId = `r-${++seq}`) {
  return service.command(projectId, actor, { requestId, ...body });
}
async function rejected(promise: Promise<unknown>): Promise<IdeaError> {
  const error = await promise.then(() => undefined, failure => failure);
  expect(error).toBeInstanceOf(IdeaError);
  return error as IdeaError;
}
async function register(name = '补货助手') {
  const receipt = await send(codex, { type: 'idea.register', name });
  return { ideaId: receipt.result.id, boardId: receipt.result.boardId! };
}
async function passGate(ideaId: string, gate: 'start' | 'iterate') {
  await send(codex, { type: 'gate.request', ideaId, gate });
  await send(boss, { type: 'gate.confirm', ideaId, gate });
  return send(owner, { type: 'gate.review', ideaId, gate, verdict: 'pass', note: '可以' });
}
async function startWithDirections(ideaId: string) {
  await send(codex, { type: 'idea.draft', ideaId, code: 'A', title: '方向 A：清单优先', html: page('A') });
  await send(codex, { type: 'idea.draft', ideaId, code: 'B', title: '方向 B：提醒优先', html: page('B') });
  await send(codex, { type: 'idea.pick', ideaId, code: 'B', note: '店长每天先看提醒' });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'idea-drafts-'));
  clock = Date.parse('2026-12-19T01:00:00Z');
  boards = new DesignBoardService(new InMemoryBoardRevisionStore(), { now: () => new Date(clock) });
  service = makeService(createIdeaBoardPort(() => boards));
  checkItems = [{ id: 'start.brief', gate: 'start', title: '一页纸', status: 'pass', detail: '' },
    { id: 'start.board', gate: 'start', title: '画板和画框存在', status: 'pending', detail: '由 CDS 核对' }];
  checkPages = undefined;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('登记时建好团队可见的设计草稿画板', () => {
  it('画板归发起人、放在想法草稿文件夹，项目里其他成员看得到也能批注', async () => {
    const { ideaId, boardId } = await register();
    expect(boardId).toMatch(/^BRD-/);
    const board = await boards.get(projectId, teammate, boardId);
    expect(board).toMatchObject({ title: '想法草稿 · 补货助手', group: IDEA_BOARD_GROUP, visibility: 'team', ownerId: 'u-boss', frames: [] });
    expect((await boards.list(projectId, teammate)).map(row => row.id)).toContain(boardId);
    const detail = await service.detail(projectId, ideaId, { board: true });
    expect(detail.sync.board).toBe(boardId);
    expect(detail.board).toMatchObject({ id: boardId, frames: [] });
  });

  it('同一请求编号重试只建一张画板', async () => {
    const first = await send(codex, { type: 'idea.register', name: '排班助手' }, 'same');
    const again = await send(codex, { type: 'idea.register', name: '排班助手' }, 'same');
    expect(again.reused).toBe(true);
    expect(again.result.boardId).toBe(first.result.boardId);
    expect(await boards.list(projectId, teammate)).toHaveLength(1);
  });

  it('命令本身不成立时不写画板：重名登记不会多出画板', async () => {
    await register();
    expect((await rejected(send(codex, { type: 'idea.register', name: '补货助手' }))).code).toBe('duplicate_name');
    expect(await boards.list(projectId, teammate)).toHaveLength(1);
  });
});

describe('推草稿和选方向', () => {
  it('草稿推到想法画板，同一代号再推是覆盖；选方向写进画板的胜出画框和批注', async () => {
    const { ideaId, boardId } = await register();
    await startWithDirections(ideaId);
    const receipt = await send(codex, { type: 'idea.draft', ideaId, code: 'A', title: '方向 A：清单优先（改）', html: page('A2') });
    expect(receipt.result.drafts).toBe(2);
    const board = await boards.get(projectId, teammate, boardId);
    expect(board.frames.map(frame => [frame.code, frame.title])).toEqual([['A', '方向 A：清单优先（改）'], ['B', '方向 B：提醒优先']]);
    expect(board.frames[0].html).toContain('A2');
    const winner = board.frames.find(frame => frame.id === board.winnerFrameId);
    expect(winner?.code).toBe('B');
    expect(winner?.comments?.[0].body).toContain('店长每天先看提醒');
    expect(receipt.result.direction).toEqual({ code: 'B', title: '方向 B：提醒优先' });
  });

  it('画板里没有的代号不能选；暂停后不能再推草稿', async () => {
    const { ideaId } = await register();
    expect((await rejected(send(codex, { type: 'idea.pick', ideaId, code: 'Z', note: 'x' }))).status).toBe(404);
    await send(codex, { type: 'idea.decide', ideaId, choice: 'C', note: '先放一放' });
    expect((await rejected(send(codex, { type: 'idea.draft', ideaId, code: 'A', title: 'A', html: page('A') }))).code).toBe('wrong_phase');
  });

  it('草稿里带访问密钥会被画板拒收，想法不记这次推送', async () => {
    const { ideaId } = await register();
    const error = await rejected(send(codex, { type: 'idea.draft', ideaId, code: 'A', title: 'A', html: '<p>ghp_' + 'a'.repeat(30) + '</p>' }));
    expect(error.code).toBe('board_secret_rejected');
    expect((await service.detail(projectId, ideaId)).summary.drafts).toBe(0);
  });

  it('老想法补一张画板，或改用已有的个人画板（改为团队可见），旧草稿记录作废', async () => {
    const legacy = makeService();
    service = legacy;
    const ideaId = (await send(codex, { type: 'idea.register', name: '老想法' })).result.id;
    expect((await service.detail(projectId, ideaId)).summary.boardId).toBeUndefined();
    service = makeService(createIdeaBoardPort(() => boards));
    const created = await send(codex, { type: 'idea.board', ideaId });
    expect(created.result.boardId).toMatch(/^BRD-/);
    await send(codex, { type: 'idea.draft', ideaId, code: 'A', title: 'A', html: page('A') });

    const personal = await boards.create(projectId, { ...codex, permissions: ['read', 'propose', 'write'] } as DesignActor,
      { requestId: 'p1', title: '老板的个人画板', empty: true });
    expect(personal.board.visibility).toBe('personal');
    const adopted = await send(codex, { type: 'idea.board', ideaId, boardId: personal.board.id });
    expect(adopted.result).toMatchObject({ boardId: personal.board.id, drafts: 0 });
    expect((await boards.get(projectId, teammate, personal.board.id)).visibility).toBe('team');
    expect((await rejected(send(codex, { type: 'idea.board', ideaId, boardId: personal.board.id }))).code).toBe('already_linked');
  });
});

describe('门禁核对画板本身', () => {
  it('立项门：少于两张方向稿或没选定方向就不过，补齐后通过', async () => {
    const { ideaId } = await register();
    await send(codex, { type: 'idea.draft', ideaId, code: 'A', title: '方向 A', html: page('A') });
    const error = await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'start' }));
    expect(error.code).toBe('gate_check_failed');
    const failing = (error.extra?.items as Array<{ id: string; detail: string }>);
    expect(failing.map(row => row.id)).toEqual(['start.board']);
    expect(failing[0].detail).toContain('只有 1 张方向稿');
    expect(failing[0].detail).toContain('还没有选定方向');

    await send(codex, { type: 'idea.draft', ideaId, code: 'B', title: '方向 B', html: page('B') });
    await send(codex, { type: 'idea.pick', ideaId, code: 'A', note: '更简单' });
    const receipt = await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
    const check = receipt.result.openGate?.check;
    expect(check?.items.find(row => row.id === 'start.board')?.status).toBe('pass');
    expect(check).toMatchObject({ passed: 2, total: 2 });
    expect(check).not.toHaveProperty('pages');
  });

  it('过门审查中草稿冻结', async () => {
    const { ideaId } = await register();
    await startWithDirections(ideaId);
    await send(codex, { type: 'gate.request', ideaId, gate: 'start' });
    expect((await rejected(send(codex, { type: 'idea.draft', ideaId, code: 'C', title: 'C', html: page('C') }))).code).toBe('gate_open');
  });

  it('开工门：页面清单里的每个页面本期都要推到画板，开始期的方向稿不算', async () => {
    const { ideaId } = await register();
    await startWithDirections(ideaId);
    await passGate(ideaId, 'start');
    clock += 60_000;
    checkItems = [{ id: 'iterate.job', gate: 'iterate', title: '本版恰好一件事', status: 'pass', detail: '' },
      { id: 'iterate.drafts', gate: 'iterate', title: '原型页面都已推到画板', status: 'pending', detail: '由 CDS 核对' }];
    checkPages = ['补货清单', '商品详情'];
    await send(codex, { type: 'idea.draft', ideaId, code: 'restock', title: '补货清单', html: page('补货清单'), commit: 'a'.repeat(40) });
    const error = await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'iterate' }));
    expect((error.extra?.items as Array<{ detail: string }>)[0].detail).toContain('商品详情');

    // 流程负责人可以豁免这一项。
    await send(owner, { type: 'gate.waive', ideaId, gate: 'iterate', item: 'iterate.drafts', reason: '详情页先用文字说明' });
    expect((await send(codex, { type: 'gate.request', ideaId, gate: 'iterate' })).result.status).toBe('reviewing');
  });

  it('画板被删掉后过门给出明确原因', async () => {
    const { ideaId, boardId } = await register();
    await startWithDirections(ideaId);
    await boards.remove(projectId, { ...teammate, permissions: ['read', 'write'], steward: true } as DesignActor, boardId, { requestId: 'rm' });
    const error = await rejected(send(codex, { type: 'gate.request', ideaId, gate: 'start' }));
    expect((error.extra?.items as Array<{ detail: string }>)[0].detail).toContain('已不存在');
    expect((await service.detail(projectId, ideaId, { board: true })).board).toBeNull();
  });

  it('没有画板服务的实例：登记照常，画板项保持待 CDS，不挡门', async () => {
    service = makeService();
    const receipt = await send(codex, { type: 'idea.register', name: '无画板' });
    expect(receipt.result.boardId).toBeUndefined();
    const gate = await send(codex, { type: 'gate.request', ideaId: receipt.result.id, gate: 'start' });
    expect(gate.result.openGate?.check?.items.find(row => row.id === 'start.board')?.status).toBe('pending');
  });
});
