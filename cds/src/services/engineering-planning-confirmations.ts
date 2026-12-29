import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DecisionConfirmationStatus, PlanningActor, PlanningProposal } from '../shared/engineering-planning.js';
import type { PlanningState } from './engineering-planning-domain.js';
import type { DecisionConfirmation } from './engineering-planning-store.js';
import { rejectPlanning } from './engineering-planning-input.js';

const ticketDigest = (ticket: string) => createHash('sha256').update(ticket).digest('hex');
const invalidLink = (): never => rejectPlanning(404, 'invalid_link', '链接无效或已被替换，请向 Agent 获取最新链接');

export function requireConfirmationAgent(actor: PlanningActor) {
  if (actor.kind !== 'agent' || !actor.permissions.includes('propose')) {
    rejectPlanning(403, 'write_forbidden', '请使用有提案权限的项目 Agent 发起确认');
  }
}

function decisionProposal(state: PlanningState, id: string) {
  const proposal = state.proposals.get(id);
  if (proposal?.kind !== 'decision') return rejectPlanning(404, 'not_found', '找不到该决策提案');
  return proposal;
}

type DecisionProposal = Extract<PlanningProposal, { kind: 'decision' }>;
// Adoption uses the existing decision verbatim. A proposal's own title may just
// describe the request, and must not mask what the member is actually accepting.
export function confirmationDraft(state: PlanningState, proposal: DecisionProposal) {
  const change = proposal.decisionChange;
  if (change?.change !== 'accepted') return proposal.draft;
  const decision = state.decisions.get(change.decisionId);
  if (!decision) return rejectPlanning(409, 'changed', '原决定已变化，请重新核对提案');
  const { title, summary, rationale, chosenOption, consequences, appliesTo, resolves, options, links, owner, reviewAt, provenance } = decision;
  return { title, summary, rationale, chosenOption, consequences, appliesTo, resolves, options, links, owner, reviewAt, provenance };
}

function changed(state: PlanningState, proposal: DecisionProposal, version: number) {
  const target = proposal.decisionChange;
  return proposal.version !== version || (target && state.decisions.get(target.decisionId)?.version !== target.expectedVersion);
}

export function issueConfirmation(state: PlanningState, issuerId: string, proposalId: string, expectedVersion: number, now: Date) {
  const proposal = decisionProposal(state, proposalId);
  if (proposal.status !== 'pending' || changed(state, proposal, expectedVersion)) {
    return rejectPlanning(409, 'invalid_state', '提案已经处理或内容有变，请先核对最新记录');
  }
  const ticket = randomBytes(32).toString('base64url');
  const confirmation: DecisionConfirmation = {
    proposalId, expectedVersion, issuerId, requestId: randomUUID(), ticketHash: ticketDigest(ticket),
    expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
  };
  return { ticket, confirmation, proposal };
}

// Only a stamp in the same revision as the member's decision counts as a successful link.
// A legacy proposal.accept may have produced an unconfirmed draft instead.
export function confirmationStatus(projectId: string, state: PlanningState, link: DecisionConfirmation, now: Date): DecisionConfirmationStatus {
  const { proposalId, expectedVersion, requestId, expiresAt, confirmedDecisionId } = link;
  const base = { projectId, proposalId, expectedVersion, requestId, expiresAt };
  const proposal = decisionProposal(state, proposalId);
  if (confirmedDecisionId && proposal.status === 'accepted' && proposal.result?.kind === 'decision'
    && proposal.result.id === confirmedDecisionId && state.decisions.has(confirmedDecisionId)) {
    return { ...base, status: 'confirmed', decisionId: confirmedDecisionId };
  }
  if (proposal.status === 'accepted') return { ...base, status: 'handled' };
  if (proposal.status !== 'pending') return { ...base, status: proposal.status };
  if (changed(state, proposal, expectedVersion)) return { ...base, status: 'changed' };
  return { ...base, status: now.getTime() >= Date.parse(expiresAt) ? 'expired' : 'pending' };
}

export function requireActiveConfirmation(state: PlanningState, actor: PlanningActor, proposalId: string, ticket: string, now: Date) {
  if (actor.kind !== 'human' || !actor.permissions.includes('approve')) {
    return rejectPlanning(403, 'write_forbidden', '请由有确认权限的项目成员登录后操作');
  }
  const link = state.decisionConfirmations?.get(proposalId);
  if (!link || link.ticketHash !== ticketDigest(ticket)) return invalidLink();
  const proposal = decisionProposal(state, proposalId);
  if (link.confirmedDecisionId) return rejectPlanning(409, 'already_confirmed', '这条决定已确认，无需重复操作');
  if (proposal.status !== 'pending') return rejectPlanning(409, 'handled', '这条提案已经处理，无需再次确认');
  if (changed(state, proposal, link.expectedVersion)) return rejectPlanning(409, 'changed', '内容已变化，请让 Agent 重新核对提案');
  if (now.getTime() >= Date.parse(link.expiresAt)) return rejectPlanning(410, 'expired', '链接已过期，请让 Agent 重新发起确认');
  return { link, proposal };
}
