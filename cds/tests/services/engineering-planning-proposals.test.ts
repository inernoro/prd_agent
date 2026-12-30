import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanningActor } from '../../src/shared/engineering-planning.js';
import { EngineeringPlanningService, FileEngineeringPlanningStore } from '../../src/services/engineering-planning.js';

const project = 'proposal-fixture';
const otherProject = 'other-proposal-fixture';
const author: PlanningActor = { kind: 'agent', id: 'runner', label: '审查助手', permissions: ['read', 'propose'] };
const reviewer: PlanningActor = { kind: 'human', id: 'reviewer', label: '项目负责人', permissions: ['read', 'propose', 'write', 'approve'] };
const title = '黑白主题报表导出操作触发重复网络请求';
const similarTitle = '黑白主题报表导出操作触发重复的网络请求';
const source = { type: 'review', ref: 'review:fixture:1', url: 'https://example.com/reviews/1' };

function recordId(receipt: Awaited<ReturnType<EngineeringPlanningService['command']>>) {
  if (!('id' in receipt.result)) throw new Error('Expected an engineering planning record');
  return receipt.result.id;
}

describe('engineering planning proposal review', () => {
  let directory: string;
  let planning: EngineeringPlanningService;

  function open() {
    return new EngineeringPlanningService(new FileEngineeringPlanningStore(directory), () => new Date('2026-11-20T09:00:00Z'));
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cds-planning-proposals-'));
    planning = open();
  });

  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  function create(requestId: string, projectId = project, draftTitle = title) {
    return planning.command(projectId, reviewer, { type: 'debt.create', requestId, title: draftTitle, source });
  }

  it('采纳已有草稿时核对真实记录，不能用提案名称替代，原决定更新即失效', async () => {
    const original = { title: '完成后通知', rationale: '无需停留在页面上' };
    const decisionId = recordId(await planning.command(project, reviewer, {
      type: 'decision.create', requestId: 'existing-draft', source, ...original,
    }));
    const proposalId = recordId(await planning.command(project, author, {
      type: 'proposal.submit', requestId: 'request-adoption', kind: 'decision', source,
      decisionChange: { change: 'accepted', decisionId, expectedVersion: 1 },
      draft: { title: '采纳原有决定', rationale: '仅是提议内容' },
    }));
    const link = await planning.requestDecisionConfirmation(project, author, proposalId, 1);
    expect(link).toMatchObject(original);
    const review = await open().reviewDecisionConfirmation(project, reviewer, proposalId, link.ticket);
    expect(review.draft).toMatchObject(original);
    expect(JSON.stringify(await new FileEngineeringPlanningStore(directory).read(project, 0))).not.toContain(link.ticket);
    await open().command(project, reviewer, { type: 'decision.change', decisionId, expectedVersion: 1,
      change: 'accepted', reason: '已通过另一条途径确认', requestId: 'accepted-elsewhere' });
    await expect(planning.confirmDecision(project, reviewer, proposalId, link.ticket, reviewer.id))
      .rejects.toMatchObject({ code: 'changed' });
    expect((await planning.decisionConfirmationStatus(project, author, proposalId, link.requestId)).status).toBe('changed');
    await expect(planning.requestDecisionConfirmation(project, author, proposalId, 1)).rejects.toMatchObject({ status: 409 });
  });

  it('旧请求与新链接争用同一版本时重查票据，不能覆盖新链接', async () => {
    const proposalId = recordId(await planning.command(project, author, {
      type: 'proposal.submit', requestId: 'submit-conflict', kind: 'decision', source, draft: { title: '完成后通知' },
    }));
    const old = await planning.requestDecisionConfirmation(project, author, proposalId, 1);
    const store = new FileEngineeringPlanningStore(directory);
    const append = store.append.bind(store);
    let replaced = false;
    store.append = async commit => {
      if (!replaced) {
        replaced = true;
        await open().requestDecisionConfirmation(project, author, proposalId, 1);
      }
      return append(commit);
    };
    const concurrent = new EngineeringPlanningService(store, () => new Date('2026-11-20T09:00:05Z'));
    await expect(concurrent.confirmDecision(project, reviewer, proposalId, old.ticket, reviewer.id))
      .rejects.toMatchObject({ code: 'invalid_link' });
    expect(replaced).toBe(true);
    expect((await planning.decisionHistory(project)).decisions).toHaveLength(0);
  });

  function propose(requestId: string, draftTitle = similarTitle, metadata = {}) {
    return planning.command(project, author, {
      type: 'proposal.submit', requestId, kind: 'debt', draft: { title: draftTitle }, source, ...metadata,
    });
  }

  it('attributes the actual source and increases the original debt interest once after human approval', async () => {
    const original = await create('original-debt');
    const debtId = recordId(original);
    const submitted = await propose('review-finding', similarTitle, {
      skill: 'cds-review', confidence: 0.88, source: { ...source, excerpt: '已放行这次改动，下一个 PR 补齐。' },
    });
    expect(submitted.result).toMatchObject({
      status: 'pending', author: { id: author.id, label: author.label }, skill: 'cds-review', confidence: 0.88,
      source: { ...source, excerpt: '已放行这次改动，下一个 PR 补齐。' }, suggest: { dupOf: debtId, dupTitle: title },
    });
    expect((await planning.debt(project, debtId)).debt.hitCount).toBe(0);
    expect((await planning.debts(project)).items).toHaveLength(1);

    const approval = { type: 'proposal.accept', requestId: 'review-confirmation', proposalId: recordId(submitted), as: 'hit', debtId };
    await expect(planning.command(project, { ...author, permissions: reviewer.permissions }, approval)).rejects.toMatchObject({ status: 403 });
    const results = await Promise.all([planning.command(project, reviewer, approval), open().command(project, reviewer, approval)]);
    expect(results.map(item => item.reused).sort()).toEqual([false, true]);
    expect(results[0].result).toMatchObject({ status: 'accepted', result: { kind: 'debt', id: debtId, mode: 'hit' } });

    planning = open();
    expect((await planning.debts(project)).items).toHaveLength(1);
    const detail = await planning.debt(project, debtId);
    expect(detail.debt).toMatchObject({ hitCount: 1, status: 'open', source });
    expect(detail.events.filter(event => event.type === 'hit')).toMatchObject([{
      actor: { id: reviewer.id }, proposedBy: { id: author.id },
      proposal: { id: recordId(submitted), skill: 'cds-review', source },
    }]);
  });

  it('只允许原 Agent 按版本撤回待确认的决策提案，重试保留一条审计事件', async () => {
    const submit = { type: 'proposal.submit', requestId: 'recap-original', kind: 'decision', source,
      draft: { title: '导出完成后再通知', rationale: '无需在页面等待' } };
    const proposalId = recordId(await planning.command(project, author, submit));
    const command = { type: 'proposal.withdraw', proposalId, requestId: 'recap-withdraw', expectedVersion: 1, reason: '与已有记录重复' };
    for (const other of [{ ...author, id: 'other' }, { ...reviewer, id: author.id },
      { ...author, permissions: ['read'] as PlanningActor['permissions'] }]) {
      await expect(planning.command(project, other, command)).rejects.toMatchObject({ status: 403 });
    }
    await expect(planning.command(otherProject, author, command)).rejects.toMatchObject({ status: 404 });
    for (const patch of [{ expectedVersion: undefined }, { reason: ' ' }, { author: author.id }]) {
      await expect(planning.command(project, author, { ...command, ...patch })).rejects.toMatchObject({ status: 400 });
    }
    await expect(planning.command(project, author, { ...command, expectedVersion: 2 })).rejects.toMatchObject({ status: 409 });
    const debt = await propose('recap-debt-draft', '导出操作触发重复网络请求');
    await expect(planning.command(project, author, { ...command, proposalId: recordId(debt) })).rejects.toMatchObject({ status: 403 });
    const withdrawn = await planning.command(project, { ...author, label: '新名称' }, command);
    expect(withdrawn.result).toMatchObject({ id: proposalId, status: 'withdrawn', version: 2, reason: command.reason,
      author: { id: author.id }, handledBy: { id: author.id, label: '新名称' } });
    const reopened = open();
    expect(await reopened.command(project, author, command)).toMatchObject({ reused: true, result: withdrawn.result });
    await expect(reopened.command(project, reviewer, { type: 'proposal.accept', requestId: 'recap-too-late', proposalId }))
      .rejects.toMatchObject({ status: 409 });
    expect(await reopened.command(project, author, { ...submit, requestId: 'recap-resubmit' }))
      .toMatchObject({ reused: true, result: { status: 'withdrawn' } });
    const board = await reopened.board(project, author);
    expect(board.events.filter(row => row.type === 'withdrawn')).toMatchObject([{ entityId: proposalId,
      actor: { id: author.id }, note: command.reason, proposal: { id: proposalId, source } }]);
    expect(board.proposals.filter(row => row.status === 'pending').map(row => row.id)).toEqual([recordId(debt)]);
    expect(board.decisions).toEqual([]);
  });

  it('共享项目写权限不包含采纳决定，直接写入也不能代成员确认', async () => {
    const collaborator: PlanningActor = { ...author, permissions: reviewer.permissions, projectCollaborator: true };
    const decisionId = recordId(await planning.command(project, reviewer, { type: 'decision.create', requestId: 'draft-recap',
      title: '只在导出完成时通知', source }));
    const command = { type: 'decision.change', change: 'accepted', decisionId, expectedVersion: 1,
      requestId: 'adopt-recap', reason: '成员已核对' };
    await expect(planning.command(project, collaborator, command)).rejects.toMatchObject({ status: 403 });
    expect((await planning.decisionHistory(project)).decisions).toEqual([]);
    await planning.command(project, reviewer, command);
    for (const change of ['amended', 'deprecated']) {
      await expect(planning.command(project, collaborator, { ...command, requestId: 'direct-' + change,
        expectedVersion: 2, change, reason: '直接更改已确认的决定' })).rejects.toMatchObject({ status: 403 });
    }
    expect((await planning.decisionHistory(project)).decisions).toMatchObject([{ id: decisionId,
      day: '2026-11-20', dateSource: 'acceptance' }]);
  });

  it('确认记录早于看板的最近 250 个事件，仍保留确认日，不用推测日期代替', async () => {
    const at = '2026-11-19T16:05:00Z';
    const decision = { id: 'earlier', projectId: project, version: 2, title: '只在导出完成时通知',
      source: { type: 'manual' as const, ref: 'export' }, status: 'accepted' as const,
      createdAt: '2026-11-03T00:00:00Z', updatedAt: at,
      provenance: { level: 'inferred' as const, url: source.url, occurredOn: '2025-03-01', basis: '旧记录只注明了月份' } };
    const accepted = { id: 'adopted', projectId: project, entity: 'decision' as const, entityId: decision.id,
      type: 'accepted' as const, at, actor: reviewer };
    const rest = Array.from({ length: 250 }, (_, i) => ({ ...accepted, id: 'later-' + i, type: 'reviewed' as const }));
    const service = new EngineeringPlanningService({
      read: async (_, after) => after ? [] : [{ projectId: project, revision: 1, decisions: [decision], plans: [],
        proposals: [], debts: [], events: [accepted, ...rest] }],
      append: async () => { throw new Error('只读回顾不能写入'); },
    });
    const board = await service.board(project, author);
    expect(board.events.some(event => event.type === 'accepted')).toBe(false);
    expect(board.decisions[0].acceptedAt).toBe(at);
    expect((await service.decisionHistory(project)).decisions).toMatchObject([{ id: decision.id,
      day: '2026-11-20', dateSource: 'acceptance' }]);
  });

  it('成员与 Agent 同时确认和撤回，只有一次状态变更能生效', async () => {
    const proposalId = recordId(await planning.command(project, author, { type: 'proposal.submit', kind: 'decision', source,
      requestId: 'recap-race-submit', draft: { title: '后台导出' } }));
    const results = await Promise.allSettled([
      planning.command(project, author, { type: 'proposal.withdraw', proposalId, requestId: 'recap-race-withdraw',
        expectedVersion: 1, reason: '已有同类记录' }),
      planning.command(project, reviewer, { type: 'proposal.confirm-decision', proposalId, requestId: 'recap-race-confirm', expectedVersion: 1 }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const board = await open().board(project, author);
    expect(board.proposals[0].version).toBe(2);
    expect(board.decisions).toHaveLength(board.proposals[0].status === 'accepted' ? 1 : 0);
  });

  it('keeps one proposal for the same source and title even after rejection, while allowing another finding from that source', async () => {
    const first = await propose('fixture-first', '导出操作触发重复网络请求');
    expect(first.result).not.toHaveProperty('confidence');
    const proposalId = recordId(first);
    await planning.command(project, reviewer, { type: 'proposal.reject', requestId: 'fixture-dismiss', proposalId, reason: '暂时不采纳' });
    const retried = await propose('fixture-retried', '导出操作触发重复网络请求');
    expect(retried).toMatchObject({ reused: true, result: { id: proposalId, status: 'rejected' } });
    const second = await propose('fixture-second', '导出文件名缺少时区');
    expect(recordId(second)).not.toEqual(proposalId);
    expect((await planning.board(project, author)).proposals).toHaveLength(2);
    expect((await planning.debts(project)).items).toEqual([]);
  });

  it('creates a plan and its selected debt links only after one member approval', async () => {
    const debtId = recordId(await create('fixture-plan-debt'));
    const foreignId = recordId(await create('fixture-other-debt', otherProject));
    const submit = { type: 'proposal.submit', kind: 'plan', requestId: 'fixture-plan', source,
      draft: { title: '本轮偿还计划', debtIds: [debtId] } };
    await expect(planning.command(project, author, { ...submit, draft: { ...submit.draft, debtIds: [foreignId] } }))
      .rejects.toMatchObject({ status: 404 });
    await expect(planning.command(project, author, { ...submit, draft: { ...submit.draft, debtIds: [debtId, debtId] } }))
      .rejects.toMatchObject({ status: 400 });
    const pending = await planning.command(project, author, submit);
    expect(pending.result).toMatchObject({ status: 'pending', draft: { debtIds: [debtId] } });
    const pendingBoard = await planning.board(project, reviewer);
    expect(pendingBoard.plans).toEqual([]);
    expect(pendingBoard.relatedDebts?.[debtId]).toMatchObject({ title, status: 'open' });
    const approval = { type: 'proposal.accept', proposalId: recordId(pending), requestId: 'fixture-plan-confirm' };
    await expect(planning.command(project, { ...author, permissions: reviewer.permissions }, approval)).rejects.toMatchObject({ status: 403 });
    const accepted = await planning.command(project, reviewer, approval);
    expect((await open().command(project, reviewer, approval)).reused).toBe(true);

    const plans = (await open().board(project, reviewer)).plans;
    expect(accepted.result).toMatchObject({ status: 'accepted', result: { kind: 'plan', id: plans[0].id } });
    expect(plans).toHaveLength(1);
    expect(plans[0]).not.toHaveProperty('debtIds');
    expect(plans[0].steps).toMatchObject([{ kind: 'debt', title, relatedId: debtId, status: 'todo' }]);
    const debt = await planning.debt(project, debtId);
    expect(debt.debt).toMatchObject({ status: 'open', version: 1, source });
    expect(debt.events.filter(event => event.type === 'planned')).toMatchObject([{ relatedPlanId: plans[0].id }]);
  });

  it('leaves the proposal and both debts unchanged when a selected debt closes before approval', async () => {
    const first = recordId(await create('fixture-other-during-approval'));
    const second = recordId(await planning.command(project, reviewer, {
      type: 'debt.create', requestId: 'fixture-debt-to-close', title: '定时任务跨时区漏发', source: { ...source, ref: 'fixture:other-source' },
    }));
    const submission = { type: 'proposal.submit', kind: 'plan', requestId: 'fixture-plan-stale', source,
      draft: { title: '待确认的偿还计划', debtIds: [first, second] } };
    const proposal = await planning.command(project, author, submission);
    await planning.command(project, reviewer, { type: 'debt.drop', requestId: 'fixture-close-debt', debtId: second,
      expectedVersion: 1, kind: 'cancelled', reason: '这笔历史记录已关闭' });
    await expect(planning.command(project, reviewer, { type: 'proposal.accept', requestId: 'fixture-stale-confirm', proposalId: recordId(proposal) }))
      .rejects.toMatchObject({ status: 409, code: 'plan_debt_closed' });
    await expect(planning.command(project, author, { ...submission, requestId: 'fixture-fresh-plan',
      draft: { ...submission.draft, title: '更新后的待确认计划' } })).rejects.toMatchObject({ status: 409, code: 'plan_debt_closed' });
    const board = await planning.board(project, reviewer);
    expect(board.plans).toEqual([]);
    expect(board.proposals).toMatchObject([{ id: recordId(proposal), status: 'pending' }]);
    expect((await planning.debt(project, first)).events.some(event => event.type === 'planned')).toBe(false);
  });

  it('matches only current project debts and rechecks the displayed target before recording a hit', async () => {
    const foreign = await create('fixture-foreign', otherProject, similarTitle);
    const submitted = await propose('fixture-wrong-project');
    expect(submitted.result).not.toHaveProperty('suggest');
    const target = await create('fixture-local');
    const debtId = recordId(target);
    const proposalId = recordId(submitted);
    expect((await planning.board(project, author)).proposals[0].suggest).toMatchObject({ dupOf: debtId });
    const acceptHit = { type: 'proposal.accept', requestId: 'fixture-stale-target', as: 'hit', proposalId };
    await expect(planning.command(project, reviewer, { ...acceptHit, debtId: recordId(foreign) })).rejects.toMatchObject({ status: 409 });
    await planning.command(project, reviewer, {
      type: 'debt.drop', requestId: 'fixture-drop', debtId, expectedVersion: 1, kind: 'cancelled', reason: '误记',
    });
    expect((await planning.board(project, author)).proposals[0]).not.toHaveProperty('suggest');
    await expect(planning.command(project, reviewer, { ...acceptHit, debtId })).rejects.toMatchObject({ status: 409 });
    expect((await planning.debt(otherProject, recordId(foreign))).debt.hitCount).toBe(0);
    expect((await planning.board(project, reviewer)).proposals[0].status).toBe('pending');
  });

  it('honors the explicit new-debt action and carries skill attribution into the creation history', async () => {
    const original = await create('fixture-original');
    const submitted = await propose('fixture-different', similarTitle, { skill: 'cds-qa', confidence: 0 });
    expect(submitted.result).toMatchObject({ confidence: 0, suggest: { dupOf: recordId(original) } });
    const accepted = await planning.command(project, reviewer, {
      type: 'proposal.accept', requestId: 'fixture-new', as: 'new', proposalId: recordId(submitted),
    });
    const debt = (await planning.debts(project)).items.find(item => item.id !== recordId(original));
    expect(debt).toMatchObject({ title: similarTitle, source, hitCount: 0 });
    expect(accepted.result).toMatchObject({ status: 'accepted', result: { kind: 'debt', id: debt?.id } });
    const detail = await planning.debt(project, debt!.id);
    expect(detail.events).toMatchObject([{
      type: 'created', actor: { id: reviewer.id }, proposedBy: { id: author.id },
      proposal: { id: recordId(submitted), skill: 'cds-qa', source }, note: expect.stringContaining('cds-qa'),
    }]);
  });

  it('validates optional metadata and prevents a requester from supplying the duplicate recommendation', async () => {
    for (const metadata of [{ confidence: -0.1 }, { confidence: 1.1 }, { confidence: '0.9' }, { skill: ' ' },
      { source: { ...source, url: 'javascript:alert(1)' } }, { suggest: { dupOf: 'other-debt' } }]) {
      await expect(propose('fixture-invalid', similarTitle, metadata)).rejects.toMatchObject({ status: 400 });
    }
    expect((await planning.board(project, author)).proposals).toEqual([]);
  });
});
