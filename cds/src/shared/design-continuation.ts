import type { DesignControlView } from './design-control.js';
import { coeditsByRegion, feedbackHandover } from './design-feedback.js';
import {
  designImplementationTargetVersion,
  type DesignAuthor, type DesignEntry, type DesignFeedback,
} from './design-workspace.js';

export function designRoleName(actor?: DesignAuthor) {
  switch (actor?.kind) {
    case 'design-agent': return '设计智能体';
    case 'impl-agent': return '实现智能体';
    case 'person': return '成员';
    default: return '待核对角色';
  }
}

/** An explicit transfer beats an old handler. A legacy reply is never an assignment. */
export function assignedFeedback(entry: Pick<DesignEntry, 'control'>, row: DesignFeedback, now = Date.now()) {
  const hand = feedbackHandover(row, now);
  const ctl = entry.control?.control;
  const transfer = ctl?.feedbackId === row.id ? ctl : undefined;
  const holder = row.status === 'closed' || hand.stage === 'done' ? undefined
    : transfer?.holder ?? hand.clock?.holder ?? (hand.stage === 'review' ? row.confirmer : row.handler);
  if (holder?.id === hand.holder?.id) return hand;
  const since = transfer?.givenAt ?? hand.since;
  const days = Math.max(0, Math.floor((now - Date.parse(since)) / 86_400_000));
  return { ...hand, holder, since, owed: 0, clock: undefined, stalledDays: days,
    stall: days >= 7 ? 'bad' as const : days >= 3 ? 'warn' as const : undefined };
}

export function feedbackRecipient(entry: Pick<DesignEntry, 'control'>, row: DesignFeedback) {
  return assignedFeedback(entry, row).holder;
}

// A deployment change invalidates evidence, never a named handoff.
export function changedDeploymentSteps(view?: Pick<DesignControlView, 'control' | 'state'>) {
  const holder = view?.control?.holder;
  const who = designRoleName(holder);
  const steps = (first: string, action: string, next: string, after: string) =>
    ({ first, action, next, after, text: '部署已变化，原轮只供追溯。' + first + action + '。' + next + after + '。' });
  if (!holder) return steps('设计智能体', '先在原反馈交给实现智能体', '实现智能体', '尚未指派。接收后仅重查变化项，再交设计方独立复验');
  if (view?.state === 'stalled') return steps(who, '仍持有本轮，先核对会话是否中断', who, '确认中断后再恢复，避免重复开轮');
  if (holder.kind !== 'impl-agent' && holder.kind !== 'design-agent') {
    return steps('当前接手人', '先核对交接记录', '实现智能体', '获指派后仅重查变化项');
  }
  const receipt = view?.state === 'waiting' ? '先接收本次交接，' : '已接收，';
  return holder.kind === 'design-agent'
    ? steps(who, receipt + '核对原反馈后交给实现智能体', '实现智能体', '仅重查变化项，再交设计方复验')
    : steps(who, receipt + '核对目标和部署，仅重查变化项', '设计智能体', '收到新证据后独立复验');
}

function coeditSummary(feedback: DesignFeedback[], version: number) {
  const notes = feedback.flatMap(thread => thread.replies.flatMap(reply =>
    reply.message?.kind === 'coedit'
      ? [{ feedbackId: thread.id, at: reply.at, version: reply.revision ?? thread.version, message: reply.message }]
      : []));
  const groups = coeditsByRegion(notes, version);
  if (!groups.size) return;
  let count = 0;
  const latest = [...groups.values()].map(group => {
    count += group.length;
    const { feedbackId, at, message: { screenId, region, baseVersion, outcome, lead } } = group[0];
    return { feedbackId, at, version, screenId, region, baseVersion, outcome, lead };
  });
  // 接手摘要保持有限长度。较早的待核对意见另给原文位置，不重复列出已处理的旧意见。
  const limit = 5;
  const pending = latest.filter(row => row.outcome === 'pending');
  const other = latest.slice(limit);
  const pendingOutsideRecent = other.filter(row => row.outcome === 'pending').slice(0, limit)
    .map(({ feedbackId, at, screenId, region }) => ({ feedbackId, at, screenId, region }));
  return {
    count, regionCount: groups.size, pendingCount: pending.length, recent: latest.slice(0, limit),
    ...(pendingOutsideRecent.length && { pendingOutsideRecent }),
    ...(other.length && { readMore: `另有 ${other.length} 处改动。请用 design feedback 回读 V${version} 全部原话和附图。` }),
  };
}

export function designContinuation(entry: DesignEntry, view: DesignControlView, actor: DesignAuthor) {
  const current = view.control;
  const latest = entry.versions.at(-1)!;
  const target = designImplementationTargetVersion(entry);
  const active = entry.versions.find(v => v.version === target);
  // The record view owns the deployment check. Keep prior evidence discoverable without
  // directing another agent to recheck an older deployment, even if the commit is unchanged.
  const deployed = entry.recordDeployment;
  const run = deployed?.runId ? entry.runs.find(row => row.id === deployed.runId) : undefined;
  const deployment = deployed && { version: deployed.version, target: deployed.target, status: deployed.status,
    commit: deployed.commit, pullRequest: deployed.pullRequest, runId: deployed.runId };
  // 同页归档与交接分别提供。后来的整理不能顶掉实施方或设计方留下的最后一条交接。
  const lastReply = (row: DesignFeedback) => row.replies.filter(reply => reply.message?.kind !== 'coedit').at(-1);
  const last = (row: DesignFeedback) => lastReply(row)?.at ?? row.createdAt;
  const coedits = coeditSummary(entry.feedback ?? [], (active ?? latest).version);
  const open = (entry.feedback ?? []).filter(f => f.status !== 'closed' && f.stage !== 'done')
    .sort((a,b) => last(b).localeCompare(last(a)));
  const assigned = open.find(f => f.id === current?.feedbackId);
  const threads = [ ...(assigned ? [assigned] : []), ...open.filter(f => f !== assigned) ].slice(0, 5)
    .map(row => {
      const lastMessage = lastReply(row) ?? row;
      const owner = feedbackRecipient({ control: view }, row);
      return { id: row.id, version: row.version, title: row.title, at: last(row), status: row.stage ?? row.status,
        ...(owner ? { owner } : {}), lastReply: lastMessage.body.slice(0, 800) };
    });
  // Skills may receive a named assignment only. Suggestions and thread prose never assign a person.
  const mine = current?.holder.id === actor.id;
  const roleMatches = current && current.holder.kind === actor.kind &&
    (actor.kind === 'design-agent' || actor.kind === 'impl-agent');
  const action = !current ? 'unassigned' : !mine ? 'wait' : !roleMatches ? 'check-role'
    : view.state === 'waiting' ? 'receive' : view.state === 'stalled' ? 'check-session' : 'busy';
  const stale = run && deployment?.status === 'changed';
  const signed = run?.signed && deployment?.status === 'verified' && run.version === target;
  // 无人持有时由设计方发起交接，不能把接收方写成当前负责人。
  const suggested = current ? designRoleName(current.holder) : signed ? null : '设计智能体';
  const unknown = run && deployment?.status === 'unverified';
  const next = stale ? changedDeploymentSteps(view).text
    : unknown ? '当前部署暂时无法核实，保留原轮，恢复后先核对提交和入口。'
    : current?.accepted?.doing || current?.note || (signed ? '当前部署对应的本轮已签收，无需再次交接。'
    : !active ? '设计方核对方案和实施目标'
    : !run ? '设计方在原反馈交给实现智能体，接收后核对版本、实际部署和未完成的交付项' : '设计方核对该轮检查、部署与独立复验状态');
  return {
    ...(entry.relations && { relations: entry.relations }),
    designId: entry.id, title: latest.title, designKey: entry.designKey,
    latestVersion: latest.version, baselineVersion: entry.frozen, targetVersion: target,
    archiveAvailable: true,
    implementedVersion: entry.implementedVersion ?? null,
    signoffText: entry.implementedVersion === undefined ? '尚未签收' : `最近签收 V${entry.implementedVersion}`,
    goals: (active ?? latest).goals?.map(g => ({ goal: g.goal, doneWhen: g.doneWhen })),
    framework: (active ?? latest).framework, frameworkVersion: (active ?? latest).frameworkVersion,
    actor: { ...actor, role: designRoleName(actor) }, action, suggested, next, deployment,
    ...(current && { holder: current.holder, controlId: current.id, feedbackId: current.feedbackId }),
    openCount: open.length, threads, pullRequest: entry.pullRequest,
    ...(coedits && { coedits }),
    run: run && run.version === target && entry.upgrade?.status !== 'cancelled'
      ? { id: run.id, version: run.version, commit: run.commit, target: run.target ?? 'preview',
        taskId: run.taskId, verdict: run.verdict, signedAt: run.signed?.at } : null,
  };
}
