import type { DesignControlView } from './design-control.js';
import { feedbackHandover } from './design-feedback.js';
import {
  currentDesignRun, designImplementationTargetVersion,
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
export function feedbackRecipient(entry: Pick<DesignEntry, 'control'>, row: DesignFeedback) {
  if (row.status === 'closed' || row.stage === 'done') return undefined;
  const ctl = entry.control?.control;
  if (ctl?.feedbackId === row.id) return ctl.holder;
  if (row.turn || row.stage || row.handler || row.confirmer) {
    const hand = feedbackHandover(row);
    return hand.clock?.holder ?? (hand.stage === 'review' ? row.confirmer : row.handler);
  }
  return undefined;
}

export function designContinuation(entry: DesignEntry, view: DesignControlView, actor: DesignAuthor) {
  const current = view.control;
  const latest = entry.versions.at(-1)!;
  const target = designImplementationTargetVersion(entry);
  const active = entry.versions.find(v => v.version === target);
  const run = currentDesignRun(entry);
  const last = (row: DesignFeedback) => row.replies.at(-1)?.at ?? row.createdAt;
  const open = (entry.feedback ?? []).filter(f => f.status !== 'closed' && f.stage !== 'done')
    .sort((a,b) => last(b).localeCompare(last(a)));
  const assigned = open.find(f => f.id === current?.feedbackId);
  const threads = [ ...(assigned ? [assigned] : []), ...open.filter(f => f !== assigned) ].slice(0, 5)
    .map(row => {
      const lastMessage = row.replies.at(-1) ?? row;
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
  const suggested = current ? designRoleName(current.holder) : !active ? '设计智能体'
    : !run ? '实现智能体' : '设计智能体';
  const next = current?.accepted?.doing || current?.note || (!active ? '设计方核对方案和实施目标'
    : !run ? '实现方核对版本、实际部署和未完成的交付项' : '设计方核对该轮检查、部署与独立复验状态');
  return {
    designId: entry.id, title: latest.title, designKey: entry.designKey,
    latestVersion: latest.version, baselineVersion: entry.frozen, implementedVersion: entry.implementedVersion, targetVersion: target,
    goals: (active ?? latest).goals?.map(g => ({ goal: g.goal, doneWhen: g.doneWhen })),
    framework: (active ?? latest).framework, frameworkVersion: (active ?? latest).frameworkVersion,
    actor: { ...actor, role: designRoleName(actor) }, action, suggested, next,
    ...(current && { holder: current.holder, controlId: current.id, feedbackId: current.feedbackId }),
    openCount: open.length, threads, pullRequest: entry.pullRequest,
    run: run && run.version === target && entry.upgrade?.status !== 'cancelled'
      ? { id: run.id, version: run.version, commit: run.commit, target: run.target ?? 'preview',
        taskId: run.taskId, verdict: run.verdict, signedAt: run.signed?.at } : null,
  };
}
