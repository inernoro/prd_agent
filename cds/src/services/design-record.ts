import { randomUUID } from 'node:crypto';
import { pendingMilestone, readingChecks, type RecordAction, type RecordFact, type RecordTopic, type RecordTrace, type RecordProgress } from '../shared/design-record.js';
import { currentDesignRun, designAcceptanceTarget, designProgramEvidenceRequired, type DesignRule, type DesignAuthor, type DesignCoedit, type DesignFeedback, type DesignEntry, type DesignRun, type DesignVersion } from '../shared/design-workspace.js';
import { designProgramStatus, designVisualKey, designVisualSlots } from '../shared/design-visual.js';
import { designRuleApplicable } from '../shared/design-methods.js';
import { verifiedDesignProgramRow } from './design-question-evidence.js';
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

type TraceItem = RecordTrace['items'][number] & { progress: RecordProgress };

function progress(stage: RecordProgress['stage'], reason: string): RecordProgress {
  return { stage, reason };
}

// Aggregate only the checks named by this fact. Unrelated failures still belong to the run result.
function linkedProgress(all: TraceItem[]): RecordProgress {
  const active = all.filter(item => item.progress.stage !== 'excluded');
  if (!active.length) return progress('excluded', '关联的验收项本轮均不适用。');
  const result = applicableProgress(active);
  if (active.length === all.length) return result;
  const skipped = all.filter(item => item.progress.stage === 'excluded').map(item => item.id);
  return progress(result.stage, result.reason + skipped.join('、') + ' 本轮不适用。');
}

function applicableProgress(items: TraceItem[]): RecordProgress {
  if (items.length === 1) return items[0].progress;
  const stages = items.map(item => item.progress.stage);
  for (const stage of ['invalid', 'failed'] as const) {
    const issue = items.find(item => item.progress.stage === stage);
    if (issue) return progress(stage, issue.id + ' ' + issue.progress.reason);
  }
  const total = items.length;
  const accepted = stages.filter(stage => stage === 'accepted').length;
  const complete = accepted + stages.filter(stage => stage === 'implemented').length;
  if (accepted === total) return progress('accepted', `关联的 ${total} 项均通过所有规定画面的检查和独立复验。`);
  if (complete === total) return progress('implemented', `关联的 ${total} 项检查均通过，还有 ${total - accepted} 项待独立复验。`);
  if (complete || stages.includes('partial')) return progress('partial', `关联的 ${total} 项中，${complete} 项已有完整的实现证据。`);
  return progress('requested', '本轮还没有与这些验收项对应的程序取证和通过的检查结果。');
}

// Index a run once, even if many replies refer to the same rule.
function runEvidence(entry: DesignEntry, version: DesignVersion, run: DesignRun | undefined, participants?: ReadonlySet<string>) {
  const cells = new Map(run?.cells.map(cell => [cell.itemId + '/' + cell.slot, cell]));
  const program = designProgramEvidenceRequired(version) || !!run?.programEvidence;
  const proof = run && program ? designProgramStatus(version, run) : undefined;
  const items = new Map<string, TraceItem>();
  function item(rule: DesignRule): TraceItem {
    const prior = items.get(rule.id);
    if (prior) return prior;
    const applicable = designRuleApplicable(version, rule, entry, run);
    let checked = 0, reviewed = 0;
    let mismatch = false, failed = false, observed = false;
    const slots = rule.slots.map(slot => {
      if (!applicable) return { slot, status: '本轮不适用' };
      if (!run) return { slot, status: '未提供实现证据' };
      const cell = cells.get(rule.id + '/' + slot);
      const row = { slot, ...(cell?.actual && { actual: cell.actual }) };
      const screenId = rule.screenId ?? designAcceptanceTarget(version, rule, slot)?.id;
      const image = program && screenId ? verifiedDesignProgramRow(version, run, screenId, slot) : undefined;
      if (!cell || cell.status === 'missing') {
        return { ...row, status: '缺证', gap: image ? 'check' as const : 'both' as const };
      }
      if (cell.status === 'failed') failed = true;
      if (cell.imageId || cell.measured || cell.status === 'passed') observed = true;
      if (proof?.invalid) return { ...row, status: '图证无效' };
      if (program && (!image || image.source.dataset !== (version.demoData?.sha256 ?? image.source.fixtureDigest)
        || cell.imageId && cell.imageId !== image.image)) {
        if (image) mismatch = true;
        return { ...row, status: '缺证' };
      }
      const imageId = image?.image ?? cell.imageId;
      const evidence = { ...row, ...(imageId && { imageId }) };
      if (cell.status === 'failed') return { ...evidence, status: '未通过' };
      if (!imageId) return { ...row, status: '缺证' };
      if (cell.status !== 'passed') return { ...evidence, status: '待判定' };
      if (image) {
        const { review, by, digest, fixtureDigest } = image.source;
        // A legacy verdict or an image shared by several rules cannot prove this specific check.
        const sameEvidence = review?.digest === digest && review.fixtureDigest === fixtureDigest;
        // 旧的复验摘要只说明这张新图还需要复验。实现证据本身仍按当前检查核对。
        if ((cell.commit && cell.commit !== run.commit)
          || (cell.dataset && cell.dataset !== image.source.dataset)) mismatch = true;
        if (cell.capturedBy === 'cds' && cell.commit === run.commit && run.commit && cell.dataset === image.source.dataset
          && cell.imageId === image.image && digest && fixtureDigest && by) {
          checked++;
          if (run.openedBy && review?.matched && sameEvidence && review.by && !participants?.has(review.by)) reviewed++;
        }
        if (!review?.matched || !sameEvidence || by === review.by || review.by === run.openedBy ||
          participants && (!review.by || !run.openedBy || participants.has(review.by))) return { ...evidence, status: '待复验' };
      }
      return { ...evidence, status: '通过' };
    });
    const result = !run && applicable && slots.length ? '待验收' : ['图证无效', '未通过', '缺证', '待判定', '待复验', '本轮不适用']
      .find(status => slots.some(row => row.status === status)) ?? (slots.length ? '通过' : '缺证');
    const total = slots.length;
    function itemProgress(): RecordProgress {
      if (!applicable) return progress('excluded', '本轮不适用这项检查。');
      if (!run) return progress('requested', '尚未开始本轮验收，未提供实现证据。');
      if (proof?.invalid || mismatch) return progress('invalid', '本轮提交、数据、截图或复验结果不一致，请重新取证。');
      if (failed) return progress('failed', '本轮有画面未通过检查，请修复后重验。');
      if (!checked && observed) return progress('partial', '已有截图或实测记录，仍需核对本轮程序图证和该项检查结果。');
      if (!checked && slots.length && slots.every(row => 'gap' in row && row.gap === 'check')) {
        return progress('requested', '各端已有本轮截图，缺这项要求的检查记录。');
      }
      if (!checked) return progress('requested', '本轮还没有这项要求的实现证据。');
      if (checked < total) return progress('partial', `仅 ${checked}/${total} 个规定画面有本轮程序取证和通过的检查结果。`);
      if (reviewed < total) return progress('implemented', `${total} 个规定画面均已取证并通过检查，还有 ${total - reviewed} 个画面待独立复验。`);
      return progress('accepted', `${total} 个规定画面均已通过检查，独立复验结果一致。`);
    }
    const value = { id: rule.id, rule: rule.rule, slots, result, progress: itemProgress() };
    items.set(rule.id, value);
    return value;
  }
  return { item, proof };
}

function evidenceParticipants(run: DesignRun | undefined, topics: Iterable<RecordTopic>) {
  const ids = new Set<string>();
  if (run?.openedBy) ids.add(run.openedBy);
  for (const row of Object.values(run?.programEvidence ?? {})) if (row) ids.add(row.by);
  for (const topic of topics) if (topic.proof && topic.proof.round === run?.id) ids.add(topic.proof.author.id);
  return ids;
}

// The deployment checklist also covers requirements never cited in the discussion.
// Never copy free text or screenshot references into the deployment summary.
export function deploymentItems(entry: DesignEntry, version: DesignVersion, run?: DesignRun): RecordTrace['items'] {
  const evidence = runEvidence(entry, version, run, evidenceParticipants(run, entry.recordTopics ?? []));
  const cells = new Map(run?.cells.map(cell => [cell.itemId + '/' + cell.slot, cell]));
  return version.acceptance.flatMap(rule => {
    const item = evidence.item(rule);
    if (item.progress.stage === 'excluded') return [];
    const slots = rule.slots.map((slot, index) => {
      const { status, gap } = item.slots[index];
      if (!run) return { slot, gap: 'both' as const, status: '缺截图和检查记录' };
      if (item.progress.stage === 'invalid') return { slot, status: '需重新核对图证' };
      if (gap) return { slot, gap, status: gap === 'check' ? '已有截图，缺本项检查记录' : '缺截图和检查记录' };
      const cell = cells.get(item.id + '/' + slot);
      const screen = rule.screenId ?? designAcceptanceTarget(version, rule, slot)?.id;
      const image = screen && verifiedDesignProgramRow(version, run, screen, slot);
      if (cell?.status === 'failed') return { slot, status: '检查未通过' };
      if (!designProgramEvidenceRequired(version) && !run.programEvidence) {
        return status === '缺证' ? { slot, gap: 'capture' as const, status: '缺本项截图' } : { slot, status };
      }
      if (!image) return { slot, gap: 'capture' as const, status: '缺本轮程序截图' };
      if (cell?.status === 'passed' && (cell.capturedBy !== 'cds' || cell.commit !== run.commit ||
        cell.dataset !== image.source.dataset || cell.imageId !== image.image || !image.source.by ||
        !image.source.digest || !image.source.fixtureDigest)) return { slot, gap: 'check' as const, status: '缺与截图匹配的程序检查' };
      return { slot, status };
    });
    return [{ ...item, slots }];
  });
}

function traceProgress(items: TraceItem[], topic: RecordTopic, run: DesignRun | undefined,
  proof: ReturnType<typeof runEvidence>['proof'], historical: boolean, pending?: RecordTopic): Pick<RecordTrace, 'result' | 'owner' | 'next'> {
  const step = (result: string, owner: string, next: string) => ({ result, owner, next });
  if (historical) return step(run?.signed ? '原轮已签收' : '历史轮次', '无', '查看原轮记录，当前进度以新一轮为准');
  if (!run) return step('待验收', '实现', '核对部署并开始验收');
  const has = (result: string) => items.some(item => item.result === result);
  if (proof?.invalid || topic.review?.round === run.id && !topic.review.matched) {
    return step('图证无效', '实现', '核对提交、演示数据和复验差异，重新开轮取证');
  }
  if (run.signed) return step(run.signed.verdict === 'conditional' ? '有条件签收' : '已签收', '无', '查看本轮签收记录');
  const conditional = run.verdict === 'conditional';
  if (run.verdict === 'failed' || !conditional && has('未通过')) return step('本轮未通过', '实现', '修复未通过的验收项后重新验收');
  if ((!conditional && has('缺证')) || (proof && proof.captured < proof.total)) return step('待补证', '实现', '补齐本轮所缺画面和主题的截图');
  if (topic.proof?.round !== run.id) return step('待交图', '实现', '提交本轮全部程序截图编号');
  if (has('待复验') || proof && proof.reviewed < proof.captured || topic.review?.round !== run.id) {
    return step('待独立复验', '设计', '逐画面独立复验并记录结论');
  }
  if (topic.assessment?.misses?.length) return step('接手未达标', '设计', '修订后另开一轮验证接手情况');
  if (!topic.reading) return step('待初读', '首次读者', '独立复述进度并找回原证据');
  if (!topic.assessment) return step('待盲读审查', '审查', '核对初读原话和实际查找路径');
  if (pending && pending.start.milestone !== topic.start.milestone) {
    const action = traceProgress([], pending, run, proof, false);
    return { ...action, next: '请先为其他里程碑完成这一步，' + action.next };
  }
  if ((!conditional && has('待判定')) || run.verdict === 'needs_evidence') return step('待判定', '设计', '核对其余验收项与本轮证据');
  return step(conditional ? '有条件通过，未签收' : '待签收', '负责人', '核对本轮结论并确认签收');
}

/** Project explicit rule references only. Never write derived state back to the immutable fact index. */
export function attachRecordTraces(entry: DesignEntry, topics: RecordTopic[], context: Iterable<RecordTopic> = topics): RecordTopic[] {
  const deployment = entry.recordDeployment;
  const current = deployment ? entry.runs.find(row => deployment.status === 'verified' && row.id === deployment.runId)
    : currentDesignRun(entry);
  const versions = new Map(entry.versions.map(version => [version.version, {
    version, rules: new Map(version.acceptance.map(rule => [rule.id, rule])),
  }]));
  const runs = new Map(entry.runs.map(run => [run.id, run]));
  const upgrades = new Map(entry.runs.filter(run => run.upgradeId).map(run => [run.version + '/' + run.upgradeId, run]));
  const handoffs = new Map<string, RecordTopic>();
  const retired = new Map<string, RecordFact>();
  const milestones = Array.from(context);
  const pending = current && pendingMilestone(milestones, current);
  const participants = evidenceParticipants(current, milestones);
  for (const row of milestones) {
    const change = row.start.change;
    if (change?.type && change.type !== '调整') {
      const prior = retired.get(change.from);
      if (!prior || Date.parse(prior.at) <= Date.parse(row.start.at)) retired.set(change.from, row.start);
    }
    if (row.proof) handoffs.set(row.start.milestone + '/' + row.proof.round, row);
  }
  const cache = new Map<DesignRun | DesignVersion, ReturnType<typeof runEvidence>>();
  function project(fact: RecordFact, topic: RecordTopic): RecordFact {
    const source = versions.get(fact.version);
    const revision = fact.kind === '提议' && retired.get(fact.topic);
    if (!source || (!fact.itemIds?.length && !revision)) return fact;
    const direct = runs.get(fact.round);
    if (fact.kind === '回复' && !replyInScope(topic.start, fact.round, direct)) return fact;
    const run = direct ?? upgrades.get(fact.version + '/' + fact.round);
    if (run && (run.version !== fact.version || fact.commit && fact.commit !== run.commit)) return fact;
    const key = run ?? source.version;
    let evidence = cache.get(key);
    if (!evidence) {
      evidence = runEvidence(entry, source.version, run, run === current ? participants : undefined);
      cache.set(key, evidence);
    }
    const items: TraceItem[] = [];
    for (const id of fact.itemIds ?? []) {
      const rule = source.rules.get(id);
      if (!rule) return fact;
      items.push(evidence.item(rule));
    }
    const historical = run ? run.id !== current?.id || !!run.signed && entry.currentSignoffRunId !== undefined && entry.currentSignoffRunId !== run.id
      : entry.upgrade?.id !== fact.round || entry.upgrade.targetVersion !== fact.version || entry.upgrade.status !== 'active';
    // 撤销的是原提议，后来挂在同一话题的独立反馈仍按自己的验收项跟进。
    if (revision) {
      const excluded = progress('excluded', '原提议已' + revision.change!.type + '，不计入当前进度。');
      return { ...fact, trace: { retired: true, progress: excluded, owner: '无', result: '原提议已' + revision.change!.type,
        next: '旧方案无需再验。' + revision.lead + (revision.milestone === fact.milestone || revision.version !== fact.version ? ''
          : '。原目标「' + (source.version.goals?.find(goal => goal.id === fact.goal)?.goal || fact.goal) + '」仍按本版要求独立验收。'),
        items: items.map(item => historical ? { ...item, progress: excluded }
          : { id: item.id, rule: item.rule, result: '仅作历史关联', slots: [], progress: excluded }),
        ...(historical && run && { historical, runId: run.id, commit: run.commit }) } };
    }
    const handoff = run && handoffs.get(fact.milestone + '/' + run.id);
    const review = (handoff ?? topic).review;
    const override = historical ? progress('excluded', '仅保留原轮证据，不计入当前进度。')
      : review && review.round === run?.id && !review.matched ? progress('invalid', '本轮独立复验不一致，请重新取证。') : undefined;
    return { ...fact, trace: { items: override ? items.map(item => ({ ...item, progress: override })) : items,
      progress: override ?? linkedProgress(items), ...traceProgress(items, handoff ?? topic, run, evidence.proof, historical, pending),
      ...(run && { runId: run.id, commit: run.commit }), ...(historical && { historical }) } };
  }
  return topics.map(topic => {
    const start = project(topic.start, topic);
    const latest = topic.start === topic.latest ? start : project(topic.latest, topic);
    const facts = topic.facts?.map(fact => fact === topic.start ? start : fact === topic.latest ? latest : project(fact, topic));
    return { ...topic, start, latest, ...(facts && { facts }) };
  });
}

function replyInScope(start: RecordFact, round: string, run?: DesignRun) {
  return round === start.round || (!start.commit && run?.version === start.version && run.upgradeId === start.round);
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

function recordReference(entry: DesignEntry, raw: unknown) {
  const source = designRecord(raw, '原话', ['thread', 'at']);
  const thread = designId(source.thread, '原讨论');
  const at = planningText(source.at, '发言时间', 40);
  const feedback = entry.feedback?.find(row => row.id === thread);
  const comment = entry.comments.find(row => row.id === thread);
  const times = feedback ? [feedback.createdAt, ...feedback.replies.map(row => row.at),
    ...feedback.decisions.map(row => row.at), ...(feedback.transitions ?? []).map(row => row.at)] :
    comment ? [comment.createdAt, ...comment.replies.map(row => row.createdAt), ...comment.reviews.map(row => row.at)] : [];
  if (times.filter(t => t === at).length !== 1) conflict('请引用该稿件内能唯一定位的原话');
  return { thread, at };
}

// 合稿只引用本稿已有发言与反馈附图。它不创建实施计划、验收结论或后续指派。
export function prepareCoedit(entry: DesignEntry, version: DesignVersion, feedback: DesignFeedback,
  message: Record<string, unknown>, lead: string): DesignCoedit {
  designRecord(message, '同页改动', ['kind', 'lead', 'baseVersion', 'screenId', 'region', 'outcome', 'sources', 'attachmentIds']);
  const { baseVersion, outcome } = message;
  const screenId = designId(message.screenId, '画面');
  const region = planningText(message.region, '区域', 60);
  const base = entry.versions.find(row => row.version === baseVersion);
  if (!base || base.version > version.version || !base.screens.some(screen => screen.id === screenId)
      || !version.screens.some(screen => screen.id === screenId)) return invalidDesign('请核对共同版本和本版都有的画面编号');
  if (outcome !== 'pending' && outcome !== 'combined' && outcome !== 'kept' && outcome !== 'replaced') {
    return invalidDesign('请注明同页改动是待核对、合并、保留还是替换');
  }
  if (!Array.isArray(message.sources) || message.sources.length < 2 || message.sources.length > 8) {
    return invalidDesign('请引用两至八条原话');
  }
  const sources = message.sources.map(raw => recordReference(entry, raw));
  if (new Set(sources.map(row => row.thread + '/' + row.at)).size !== sources.length) invalidDesign('请勿重复引用同一条原话');
  const attachmentIds = identifiers(message.attachmentIds ?? [], '同页附图', 8);
  for (const id of attachmentIds) {
    const shot = feedback.attachments?.find(item => item.id === id);
    if (!shot || (shot.version ?? feedback.version) !== version.version ||
        (shot.screenId ?? (feedback.version === version.version ? feedback.screenId : undefined)) !== screenId) {
      invalidDesign('请引用本反馈中同版、同画面的附图');
    }
  }
  return { kind: 'coedit', lead, baseVersion: base.version, screenId, region, outcome, sources, attachmentIds };
}

export function prepareRecord(entry: DesignEntry, version: DesignVersion, index: RecordIndex, actor: DesignActor,
  author: DesignAuthor, now: string, raw: unknown): RecordFact {
  const body = designRecord(raw, '记录');
  const kind = body.kind as RecordAction;
  if (!['提议', '回复', '举证', '复验', '初读', '盲读'].includes(kind)) return invalidDesign('请选择有效的记录动作');
  const extra = kind === '提议' ? ['change', 'source', 'itemIds'] : kind === '回复' ? ['itemIds'] : kind === '初读' ? ['path'] : kind === '盲读' ? ['checks'] : [];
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
  if (body.itemIds !== undefined) {
    const ids = identifiers(body.itemIds, '验收项编号', target.items.length);
    if (!ids.length || ids.some(id => !target.items.includes(id))) invalidDesign('请至少选择一条属于本版目标的验收项');
    fact.itemIds = ids;
  }
  if (kind === '提议') {
    if (actor.designRole === 'impl-agent' || !actor.permissions.includes('write') || (actor.id !== version.publisher.id && actor.designRole !== 'design-agent')) deny('请由设计方提交提议');
    if (!active || (round !== upgrade.id && (!run || run.signed || currentDesignRun(entry)?.id !== round))) conflict('请使用当前实施或验收轮次提出计划');
    if (prior || parents.some(id => !index.has(id)) || refs.length) conflict('请使用新事件编号和已有的直接起因，图证请单独提交');
    if (body.source !== undefined) fact.source = recordReference(entry, body.source);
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
    if (refs.length || !replyInScope(prior.start, round, run)) conflict('请回复原事件或所属历史轮次，图证请单独提交');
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
