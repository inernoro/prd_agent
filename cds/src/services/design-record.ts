import { randomUUID } from 'node:crypto';
import { readingChecks, type RecordAction, type RecordFact, type RecordTopic } from '../shared/design-record.js';
import { currentDesignRun, type DesignAuthor, type DesignEntry, type DesignRun, type DesignVersion } from '../shared/design-workspace.js';
import { designProgramStatus, designVisualKey, designVisualSlots } from '../shared/design-visual.js';
import { designDigest, designId, designRecord, invalidDesign } from './design-package.js';
import { planningText, rejectPlanning } from './engineering-planning-input.js';
import type { DesignActor } from './design-workspace.js';

type Link = { fact: RecordFact; previous?: Link };
type Indexed = RecordTopic & { tail: Link };
export type RecordIndex = Map<string, Indexed>;
const conflict = (message: string): never => rejectPlanning(409, 'design_conflict', message);
const deny = (message: string): never => rejectPlanning(403, 'design_forbidden', message);

// Keep immutable tails across workspace revisions. A reply never copies the discussion or reduces old facts.
export function appendRecord(previous: RecordIndex | undefined, fact: RecordFact): RecordIndex {
  const topics = new Map(previous);
  const prior = topics.get(fact.topic);
  const row: Indexed = { start: fact, next: [], ...prior, latest: fact, count: (prior?.count ?? 0) + 1,
    tail: { fact, previous: prior?.tail } };
  if (fact.kind === '举证') {
    row.proof = fact;
    delete row.review;
    delete row.reading;
    delete row.assessment;
  }
  if (fact.kind === '复验') row.review = fact;
  if (fact.kind === '初读') row.reading = fact;
  if (fact.kind === '盲读') row.assessment = fact;
  topics.set(fact.topic, row);
  for (const id of fact.parents) {
    const parent = topics.get(id)!;
    topics.set(id, { ...parent, next: [...parent.next, fact.topic] });
  }
  return topics;
}

export function readTopics(index?: RecordIndex, topic?: string, summary = false): RecordTopic[] {
  if (!index) return [];
  const rows = topic ? [index.get(topic) ?? conflict('未找到事件，请核对事件编号')] : Array.from(index.values());
  return rows.map(({ tail, ...row }) => {
    if (summary) return row;
    const facts: RecordFact[] = [];
    for (let link: Link | undefined = tail; link; link = link.previous) facts.push(link.fact);
    return { ...row, facts: facts.reverse() };
  });
}

function identifiers(value: unknown, name: string, max: number) {
  if (!Array.isArray(value) || value.length > max) return invalidDesign('请核对' + name + '列表');
  const ids = value.map(id => designId(id, name));
  if (new Set(ids).size !== ids.length) invalidDesign(name + '不能重复');
  return ids;
}

export function proofRows(version: DesignVersion, run: DesignRun) {
  return version.screens.flatMap(screen => designVisualSlots(screen).map(slot => {
    const key = designVisualKey(screen.id, slot);
    const shot = run.visual?.[key], proof = run.programEvidence?.[key];
    return { key, shot, proof };
  }));
}

function involved(entry: DesignEntry, index: RecordIndex, id: string, round: string, milestone: string) {
  if (entry.versions.some(v => v.publisher.id === id) || entry.upgrade?.startedBy === id ||
    entry.reviewers?.some(r => r.id === id) || entry.runs.some(run => run.openedBy === id || run.signed?.by === id ||
      Object.values(run.programEvidence ?? {}).some(row => row?.by === id || row?.review?.by === id))) return true;
  if (entry.feedback?.some(f => [f.author, f.handler, f.confirmer, ...f.replies.map(r => r.author), ...f.decisions.map(r => r.author),
    ...(f.transitions ?? []).map(r => r.author)].some(a => a?.id === id)) ||
    entry.comments.some(c => c.author.id === id || c.replies.some(r => r.author.id === id) || c.reviews.some(r => r.by === id || r.author?.id === id))) return true;
  for (const row of index.values()) {
    for (let link: Link | undefined = row.tail; link; link = link.previous) {
      const fact = link.fact;
      if (fact.author.id !== id) continue;
      // One independent visit may cover multiple goals, only before any assessment of that visit.
      if (fact.kind === '初读' && fact.round === round && fact.milestone !== milestone && !row.assessment) continue;
      return true;
    }
  }
  return false;
}

export function milestones(version: DesignVersion) {
  return (version.goals ?? []).map(goal => ({ ...goal, milestone: 'MS-' + designDigest(JSON.stringify([
    version.version, version.sha256, goal.id, goal.doneWhen, goal.items,
  ])).slice(0, 32) }));
}

export function prepareRecord(entry: DesignEntry, version: DesignVersion, index: RecordIndex, actor: DesignActor,
  author: DesignAuthor, now: string, raw: unknown): RecordFact {
  const body = designRecord(raw, '记录');
  const kind = body.kind as RecordAction;
  if (!['提议', '回复', '举证', '复验', '初读', '盲读'].includes(kind)) return invalidDesign('请选择有效的记录动作');
  const extra = kind === '提议' ? ['change', 'source'] : kind === '初读' ? ['path'] : kind === '盲读' ? ['checks'] : [];
  designRecord(body, '记录', ['goal', 'milestone', 'version', 'round', 'topic', 'parents', 'kind', 'lead', 'refs', 'request', ...extra]);
  designId(body.request, '请求编号');
  const topic = designId(body.topic, '事件'), goal = designId(body.goal, '目标'), milestone = designId(body.milestone, '里程碑');
  const round = designId(body.round, '轮次'), parents = identifiers(body.parents, '起因', 32), refs = identifiers(body.refs, '证据', 512);
  const lead = planningText(body.lead, '事实或原话', 8000);
  const target = milestones(version).find(g => g.id === goal && g.milestone === milestone);
  if (body.version !== version.version || !target?.doneWhen || !target.items.length ||
    target.items.some(id => !version.acceptance.some(rule => rule.id === id))) return conflict('请核对该版目标、完成条件和整组验收项');
  const prior = index.get(topic);
  const run = entry.runs.find(r => r.id === round && r.version === version.version);
  const upgrade = entry.upgrade;
  const active = upgrade?.status === 'active' && upgrade.targetVersion === version.version;
  const fact: RecordFact = { id: 'REC-' + randomUUID(), topic, parents, goal, milestone, round, version: version.version, kind, lead, refs,
    author, at: now, ...(run && { commit: run.commit, dataset: version.demoData?.sha256 }) };
  if (kind === '提议') {
    if (actor.designRole === 'impl-agent' || !actor.permissions.includes('write') || (actor.id !== version.publisher.id && actor.designRole !== 'design-agent')) deny('请由设计方提交提议');
    if (!active || (round !== upgrade.id && (!run || run.signed || currentDesignRun(entry)?.id !== round))) conflict('请使用当前实施或验收轮次提出计划');
    if (prior || parents.some(id => !index.has(id)) || refs.length) conflict('请使用新事件编号和已有的直接起因，图证请单独提交');
    if (body.source !== undefined) {
      const source = designRecord(body.source, '原话', ['thread', 'at']);
      const thread = designId(source.thread, '原讨论');
      const at = planningText(source.at, '发言时间', 40);
      const feedback = entry.feedback?.find(row => row.id === thread);
      const comment = entry.comments.find(row => row.id === thread);
      const times = feedback ? [feedback.createdAt, ...feedback.replies.map(row => row.at),
        ...feedback.decisions.map(row => row.at), ...(feedback.transitions ?? []).map(row => row.at)] :
        comment ? [comment.createdAt, ...comment.replies.map(row => row.createdAt), ...comment.reviews.map(row => row.at)] : [];
      if (times.filter(t => t === at).length !== 1) conflict('请引用该稿件内能唯一定位的原话');
      fact.source = { thread, at };
    }
    if (body.change !== undefined) {
      const change = designRecord(body.change, '计划变更', ['from', 'reason', 'type']);
      const from = designId(change.from, '原计划');
      if (!parents.includes(from)) return conflict('请把原计划列为直接起因');
      const type = change.type === undefined ? '调整' : change.type;
      if (type !== '调整' && type !== '删除' && type !== '作废' && type !== '替换') return invalidDesign('请核对计划变更类型');
      fact.change = { type, from, before: index.get(from)!.start.lead, reason: planningText(change.reason, '变更理由', 2000) };
    }
    return fact;
  }
  if (!prior || parents.length || prior.start.goal !== goal || prior.start.milestone !== milestone || prior.start.version !== version.version) {
    return conflict('请按原事件的目标、里程碑和版本追加记录，不能改写起因');
  }
  if (kind === '回复') {
    if (refs.length || (round !== prior.start.round && !run)) conflict('请回复原事件或所属历史轮次，图证请单独提交');
    return fact;
  }
  if (!active || !run || !run.openedBy || run.signed || currentDesignRun(entry)?.id !== round || run.upgradeId !== upgrade.id ||
    (prior.start.round !== upgrade.id && prior.start.round !== run.id)) return conflict('请使用当前未签收运行及其所属实施计划');
  const rows = proofRows(version, run);
  const status = designProgramStatus(version, run);
  const images = rows.map(({ shot }) => shot?.imageId);
  const sameRound = prior.proof?.round === run.id;
  if (kind === '举证') {
    if (actor.id === version.publisher.id || (actor.designRole !== 'impl-agent' && !(actor.permissions.includes('write') && !actor.gitPublishOnly &&
      actor.designRole !== 'design-agent' && (actor.id === run.openedBy || actor.id === upgrade.startedBy)))) {
      deny('请由实施方交回本轮程序图证');
    }
    const alreadySubmitted = [...index.values()].some(row => row.start.milestone === milestone && row.proof?.round === round);
    if (alreadySubmitted || status.invalid || !rows.length || images.length !== refs.length || new Set(images).size !== refs.length ||
      images.some(id => !id || !refs.includes(id)) || rows.some(({ shot, proof }) => !proof || !shot?.referenceImageId ||
        proof.capturedBy !== 'cds' || shot.capturedBy !== 'cds' || proof.commit !== run.commit || shot.commit !== run.commit ||
        !proof.dataset || proof.dataset !== shot.dataset || proof.dataset !== (version.demoData?.sha256 ?? proof.fixtureDigest))) {
      conflict('请交齐本轮每个画面和主题的程序截图，已提交或已作废的图证不能重复使用');
    }
    return fact;
  }
  if (!sameRound || !prior.proof) return conflict('请先由实现方交齐本轮图证');
  if (kind === '初读') {
    if (!prior.review?.matched || prior.reading || refs.length || status.invalid) conflict('请在图证复验一致后保留一次初读原话');
    if (involved(entry, index, actor.id, round, milestone)) deny('请换一位未参与该稿件的读者');
    fact.path = planningText(body.path, '实际查找路径', 3000);
    return fact;
  }
  const assigned = actor.kind === 'human' && actor.permissions.includes('approve') && entry.reviewers?.some(r => r.id === actor.id);
  if ((!assigned && actor.id !== version.publisher.id && !actor.projectCollaborator) || actor.designRole === 'impl-agent' ||
    actor.id === run.openedBy || actor.id === prior.proof.author.id || rows.some(r => r.proof?.by === actor.id)) {
    deny('请由没有开轮、交图或取证的设计方或评审人独立核对');
  }
  if (kind === '复验') {
    const reviewers = new Set(rows.flatMap(({ proof }) => proof?.review ? [proof.review.by] : []));
    if (prior.review || refs.length !== 1 || refs[0] !== run.id || !rows.length || status.invalidProvenance ||
      !reviewers.has(actor.id) || reviewers.has(run.openedBy) || reviewers.has(prior.proof.author.id) ||
      rows.some(({ proof }) => proof && reviewers.has(proof.by))) {
      conflict('请由本轮独立复验人汇总，开轮、举证和取证者不能参与复验，已有结论不能替换');
    }
    const mismatch = rows.some(r => r.proof?.review?.matched === false);
    if (!mismatch && (status.invalid || status.reviewed !== rows.length)) conflict('还有画面没有有效复验结论，请逐一复验');
    fact.matched = !mismatch;
    return fact;
  }
  if (!prior.review?.matched || status.invalid || !prior.reading || prior.reading.author.id === actor.id ||
    prior.assessment || refs.length !== 1 || refs[0] !== prior.reading.id) conflict('请引用本轮独立初读原话，保留首次判定');
  const checks = designRecord(body.checks, '盲读核对', [...readingChecks]);
  if (readingChecks.some(key => typeof checks[key] !== 'boolean')) return invalidDesign('请逐项核对进度、原因、责任角色、下一步和原证据');
  fact.misses = readingChecks.filter(key => !checks[key]);
  return fact;
}
