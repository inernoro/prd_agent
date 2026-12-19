import { currentDesignRun, designImplementationTargetVersion, type DesignEntry, type DesignCoedit, type DesignRun, type DesignVersion } from '../../../../src/shared/design-workspace';
import { changedDeploymentSteps } from '../../../../src/shared/design-continuation';
import { designProgramStatus } from '../../../../src/shared/design-visual';
import { pendingMilestone, recordStage, type RecordFact, type RecordTopic, type RecordTrace } from '../../../../src/shared/design-record';
import { collect } from './DesignRecord';

export type TraceLink = { fact: RecordFact; trace: RecordTrace };
export type Line = {
  traces?: TraceLink[]; cited?: Line;
  id: string; topic: string; title: string; who: string; author: string; version: number; at: string;
  action: string; text: string; fact?: RecordFact; original?: string; raisedIn?: number; index?: number;
};
export type Group = { key: string; title: string; lines: Line[]; decision?: Line; event?: RecordTopic };
const roles: Record<string, string> = { 'impl-agent': '实现', 'design-agent': '设计', person: '成员', agent: '智能体' };
const actorRole = (kind?: string) => kind && roles[kind] || '未标注';
const title = (body: string) => body.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 110);

export type CoeditNote = {
  message: DesignCoedit; version: number; thread: string; raisedIn: number; at: string; author: string; reason: string;
  sources: Array<Line | null | undefined>; pictures: Array<{ id: string; title: string }>;
};

export function recordGroups(entry: DesignEntry) {
  const groups = new Map<string, Group>();
  const { said } = collect(entry);
  for (const [index, row] of said.entries()) {
    const { key, title, raisedIn } = row.topic;
    const group: Group = groups.get(key) ?? { key, title, lines: [] };
    group.lines.push({ id: key + '/' + index, topic: key, title, at: row.at, action: row.act, text: row.body, author: row.who,
      who: actorRole(row.author.kind), version: row.v, raisedIn, original: key, index: group.lines.length - 1 });
    if (row.extra || ['完结', '重开', '声明处理', '退回'].includes(row.act)) group.decision = group.lines.at(-1);
    groups.set(key, group);
  }
  // 引用只属于被点名的那次发言。同一条原话可能分别进入多份提议。
  const originals = new Map<string, Line | null>();
  for (const group of groups.values()) for (const line of group.lines) {
    const key = line.topic.slice(2) + '/' + line.at;
    originals.set(key, originals.has(key) ? null : line);
  }
  // 原话按线程和发言时间回查，避免把同名作者或同段文字当成同一次发言。
  const coedits: CoeditNote[] = [];
  for (const thread of entry.feedback ?? []) for (const reply of thread.replies) {
    const message = reply.message;
    if (message?.kind !== 'coedit') continue;
    coedits.push({ message, version: reply.revision ?? thread.version, thread: thread.id, raisedIn: thread.version,
      at: reply.at, author: reply.author.label, reason: reply.body,
      sources: message.sources.map(row => originals.get(row.thread + '/' + row.at)),
      pictures: (thread.attachments ?? []).filter(shot => message.attachmentIds.includes(shot.id)) });
  }
  for (const event of entry.recordTopics ?? []) {
    const key = event.start.topic;
    const lines = (event.facts ?? [event.start]).map((fact): Line => ({
      id: fact.id, topic: key, title: title(event.start.lead), at: fact.at, action: fact.kind, text: fact.lead,
      author: fact.author.label, version: fact.version, fact,
      who: fact.kind === '提议' ? '设计' : fact.kind === '举证' ? '实现' : fact.kind === '初读' ? '读者'
        : fact.kind === '复验' || fact.kind === '盲读' ? '审查' : actorRole(fact.author.kind),
    }));
    for (const line of lines) {
      const fact = line.fact!;
      const source = fact.source;
      if (source) line.cited = originals.get(source.thread + '/' + source.at) ?? undefined;
      if (!fact.trace?.items.length && !fact.trace?.retired) continue;
      const link = { fact, trace: fact.trace };
      line.traces = [link];
      if (line.cited) (line.cited.traces ??= []).push(link);
    }
    groups.set(key, { key, title: title(event.start.lead), lines, event });
  }
  const rows = [...groups.values()].filter(group => group.lines.length);
  rows.forEach(group => group.lines.reverse());
  rows.sort((a, b) => Number(!!b.event) - Number(!!a.event) || b.lines[0].at.localeCompare(a.lines[0].at));
  return { rows, coedits, all: rows.flatMap(row => row.lines).sort((a, b) => b.at.localeCompare(a.at)) };
}

export function coeditsByRegion(notes: CoeditNote[], version: number) {
  const groups = new Map<string, CoeditNote[]>();
  for (const note of notes.filter(row => row.version === version).sort((a, b) => b.at.localeCompare(a.at))) {
    const key = note.message.screenId + '/' + note.message.region;
    const group = groups.get(key);
    if (group) group.push(note);
    else groups.set(key, [note]);
  }
  return groups;
}

// 讨论可能在续版后才补写。只按完整编号找线索，不能用发言时间、作者或关键词推断复验。
export function mentionedRuns(text: string) {
  return text.split(/[^A-Za-z0-9_-]+/).filter(token => token.startsWith('RUN-'));
}

export function roundQuotes(lines: Line[], run: Pick<DesignRun, 'id' | 'version' | 'commit'>) {
  const reviews: Line[] = [], discussion: Line[] = [];
  for (const line of lines) {
    const fact = line.fact;
    if (!fact) {
      if (line.original && line.text.includes(run.id) && mentionedRuns(line.text).includes(run.id)) discussion.push(line);
      continue;
    }
    if (fact.round !== run.id || fact.version !== run.version || !run.commit || fact.commit !== run.commit) continue;
    if (fact.kind === '复验' && typeof fact.matched === 'boolean' && fact.refs.length === 1 && fact.refs[0] === run.id) {
      reviews.push(line);
    }
    if (fact.kind === '回复') discussion.push(line);
  }
  return { reviews, discussion };
}

export function roundFacts(version: DesignVersion, run?: DesignRun) {
  const proof = designProgramStatus(version, run);
  const failed = Object.values(run?.programEvidence ?? {}).filter(item => item?.review?.matched === false).length;
  const missing = Math.max(0, proof.total - proof.reviewed - failed);
  const passed = run?.cells.filter(row => row.status === 'passed').length ?? 0;
  const result = !run ? '尚未开始验收' : proof.invalid ? '本轮图证无效' :
    ({ passed: '逐项通过', failed: '本轮未通过', conditional: '有条件通过', needs_evidence: '待补证据' })[run.verdict];
  return { ...proof, failed, missing, passed, result };
}

export const slotNames: Record<string, string> = {
  'phone-light': '手机浅色', 'phone-dark': '手机深色', 'desktop-light': '桌面浅色', 'desktop-dark': '桌面深色',
};

export function deploymentFor(entry: DesignEntry, version: DesignVersion) {
  const info = entry.recordDeployment;
  if (!info || info.version !== version.version || info.version !== designImplementationTargetVersion(entry)) return;
  const target = info.target === 'preview' ? 'PR #' + info.pullRequest + ' 预览' : info.target === 'installed' ? '主用 CDS' : '未关联部署';
  const label = info.commit ? target + ' · ' + info.commit.slice(0, 10)
    : info.target === 'unbound' ? target : target + ' · 尚未核实';
  const group = (label: string, ...stages: string[]) => {
    const items = info.items.filter(item => item.progress && stages.includes(item.progress.stage));
    if (!items.length) return '';
    return (items.length === 1 && items[0].id.length <= 8 ? items[0].id + ' ' : items.length + ' 项') + label;
  };
  const summary = info.runId && info.status === 'unverified' ? '原证据待核对'
    : [group('需重验', 'failed', 'invalid'), group('缺证', 'partial', 'requested'),
      group('待复验', 'implemented'), group('已验收', 'accepted')].filter(Boolean).join(' · ');
  const previous = info.runId && entry.runs.find(row => row.id === info.runId && row.version === info.version);
  const detail = info.target === 'unbound' ? '未关联 PR 预览或主用 CDS，无法确认这版设计部署了哪些改动。'
    : info.status === 'changed' ? (previous && previous.commit === info.commit
      ? '提交相同，但验收入口已变化。请在新入口重新取证。' : '当前部署与原验收提交不同，原结果仅供追溯。')
    : info.status === 'unverified' ? 'CDS 暂时无法确认这个入口正在运行的提交。'
    : previous ? '运行提交和入口与本轮验收一致。' : '预览正在运行，尚未开始本版验收。';
  const scope = info.items.filter(item => item.progress?.stage === 'accepted' || item.progress?.stage === 'implemented');
  return { ...info, label, summary, detail, previous, scope };
}

// 以 CDS 返回的单项判定为准。同一验收项被多条讨论引用时只列一次。
export function missingChecks(entry: DesignEntry, run?: DesignRun) {
  const gaps = new Map<string, string>();
  if (!run) return [];
  const info = entry.recordDeployment;
  const groups = info?.version === run.version && info.status === 'verified' && info.runId === run.id && info.commit === run.commit
    ? [info.items] : (entry.recordTopics ?? []).flatMap(topic => (topic.facts ?? [topic.start, topic.latest]).flatMap(fact => {
      const trace = fact.trace;
      return trace && !trace.retired && !trace.historical && trace.runId === run.id &&
        trace.commit === run.commit && fact.version === run.version ? [trace.items] : [];
    }));
  for (const items of groups) {
    for (const item of items) {
      if (gaps.has(item.id) || !item.progress || !['requested', 'partial'].includes(item.progress.stage)) continue;
      const slots = item.slots.filter(row => row.gap || row.status === '缺证').map(row => slotNames[row.slot] ?? row.slot);
      if (slots.length) {
        const rule = item.rule.trim().replace(/[。！？]$/, '');
        const title = rule.length > 33 ? rule.slice(0, 32) + '…' : rule;
        gaps.set(item.id, item.id + '「' + title + '」缺少' + slots.join('、') + '的检查证据');
      }
    }
  }
  return Array.from(gaps.values());
}

export function nextStep(entry: DesignEntry, version: DesignVersion, run?: DesignRun) {
  const active = currentDesignRun(entry);
  const { failed, invalid, captured, total, reviewed } = roundFacts(version, run);
  const target = designImplementationTargetVersion(entry);
  const pending = run && pendingMilestone(entry.recordTopics ?? [], run);
  const role = '实现智能体';
  const start = '开始新一轮，运行机器检查';
  const review = '逐项判定，独立复验全部 ' + total + ' 组画面';
  const plan = (headline: string, reason: string, first: string, action: string, next: string, after: string) =>
    ({ headline, reason, first, action, next, after });
  if (target !== version.version) return plan('正在查看 V' + version.version, target ? '当前实施目标为 V' + target : '还未锁定实施目标。',
    '负责人', '核对实施版本', '实现', '按锁定的目标交付');
  const deployment = deploymentFor(entry, version);
  if (deployment?.status === 'changed') {
    const step = changedDeploymentSteps(entry.control);
    return plan('部署已变化，待重新验收', deployment.detail, step.first, step.action, step.next, step.after);
  }
  if (deployment?.status === 'unverified' && deployment.target !== 'unbound') return plan('部署尚未核实', deployment.detail,
    '实现', '确认入口和运行提交', '设计', '核实后再使用本轮证据');
  if (deployment && !deployment.runId) return plan(entry.upgrade?.status === 'active' ? '实施中，尚未验收' : '待开始验收',
    deployment.detail, '实现', deployment.target === 'unbound' ? '关联部署，按端取证' : '按运行提交开始验收',
    '设计', '核对各项证据并独立复验');
  if (run?.signed && active?.id === run.id && (entry.currentSignoffRunId === undefined || entry.currentSignoffRunId === run.id)) {
    return plan('本轮已签收', '签收只对应当时的构建。', '负责人', '查看签收记录', '设计', '后续调整另开版本');
  }
  if (!run || active?.id !== run.id) return plan(entry.upgrade?.status === 'active' ? '实施中，尚未验收' : '待开始验收',
    run ? '之前的结果保留在原轮次。' : entry.feedback?.some(row => row.stage === 'raised' || (!row.stage && row.status === 'open'))
      ? '还没有验收运行。反馈中的待接手只表示该条讨论未被认领。' : '还需核对部署，才能开始验收。',
    role, '核对部署并开始验收', '设计', '待取证后逐项核对');
  if (invalid || run.verdict === 'failed') return plan('上轮未通过，待重新验收',
    failed ? '同条件重拍与原图证不一致，无法据此判定实现有偏差。请核对设计图重拍和真实页面实拍各自的结果。' : invalid ? '图证来源、构建或数据集不一致。' : '本轮存在未通过的验收项。',
    role, invalid ? '重开验收，选择只查变化项' : start, '设计', review);
  const gaps = missingChecks(entry, run);
  if (gaps.length && run.verdict === 'needs_evidence') {
    const first = gaps[0] + (gaps.length > 1 ? '，另有 ' + (gaps.length - 1) + ' 项缺证' : '') + '。';
    const needShots = deployment?.items.some(item => item.slots.some(row => row.gap === 'both' || row.gap === 'capture'));
    return plan('还有 ' + gaps.length + ' 项待补证', first, '实现', needShots ? '补齐各端截图和检查记录' : '补齐缺证项的检查记录',
      '设计', reviewed === total && total > 0 ? '核对补交结果，汇总复验结论' : '核对补交结果并完成独立复验');
  }
  if (pending) {
    // 交接按锁定目标推进。即便原提议已替换，标题也只指向仍需交接的目标。
    const goal = version.goals?.find(row => row.id === pending.start.goal);
    const reason = '待交接目标 · ' + (goal?.goal || pending.start.goal);
    // 已经取证的画面不必重拍。交图与汇总复验结论是另外两次交接。
    const remaining = total - reviewed;
    const follow = total === 0 ? '按目标逐项核对' : remaining ? '独立复验剩余 ' + remaining + ' 组画面' : '提交已有的独立复验结论';
    if (pending.proof?.round !== run.id) {
      if (total && captured === total) return plan(remaining ? '已取证，待提交编号' : '已复验，待提交编号',
        '本轮 ' + total + ' 组画面已取证，尚未提交截图编号。' + reason, '实现', '提交本轮截图编号', '设计', follow);
      return plan('待补齐整轮图证', reason, '实现', '核对本轮全部图证，提交截图编号', '设计', follow);
    }
    const misses = pending.assessment?.misses;
    return plan(!pending.review && total && !remaining ? '待提交复验结论' : recordStage(pending, run), misses?.length ? '首次读者未能说明' + misses.join('、') : reason,
      !pending.review || misses?.length ? '设计' : pending.reading ? '审查' : '首次读者',
      !pending.review ? follow : misses?.length ? '修订后另开一轮' : pending.reading ? '核对原话和路径' : '复述进度并找回依据',
      misses?.length ? '新读者' : '负责人', misses?.length ? '重新验证接手' : '核对各项结论后签收');
  }
  if (run.signed) return plan('原轮已签收，部署已变化', '原签收只代表当时的构建。', role, start, '设计', review);
  if (captured < total && run.verdict === 'needs_evidence') return plan('正在取证', '已有 ' + captured + ' 组程序图证，共 ' + total + ' 组。', '实现', '交齐本轮图证', '设计', review);
  if (reviewed < captured || run.verdict === 'needs_evidence') return plan('待核对本轮证据', '逐项判定和独立复验分开记录。', '设计', review, '审查', '核对接手情况');
  return plan('待成员签收', '已有验收结论，仍需成员确认。', '负责人', '核对判定和独立复验', '有权成员', '确认后签收');
}
