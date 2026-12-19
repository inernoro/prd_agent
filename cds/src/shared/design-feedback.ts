import type { DesignCoedit, DesignEntry, DesignFeedback, DesignFeedbackAction, DesignFeedbackMessage, DesignFeedbackProof, DesignFeedbackSeat, DesignRun, DesignSlot } from './design-workspace.js';

export const feedbackActionLabels = {
  take: '接手', deliver: '交付，请确认', confirm: '完结', return: '退回',
  verify: '独立复验', reassign: '改交', timeout: '超时转交', assign: '登记交接方',
} as const satisfies Record<DesignFeedbackAction, string>;
export const feedbackSeatNames: Record<DesignFeedbackSeat, string> = { raiser: '提出人', handler: '处理人', confirmer: '确认人' };

export function feedbackDuration(duration: number) {
  const minutes = Number.isFinite(duration) ? Math.max(0, Math.floor(duration / 60_000)) : 0;
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return [`${Math.floor(hours / 24)} 天`, hours % 24 ? `${hours % 24} 小时` : ''].filter(Boolean).join(' ');
  return [hours ? `${hours} 小时` : '', minutes % 60 || !hours ? `${minutes % 60} 分钟` : ''].filter(Boolean).join(' ');
}

export function feedbackTurnRoles(row: DesignFeedback) {
  return { raiser: row.author, handler: row.handler, confirmer: row.confirmer ?? (row.author.kind === 'person' ? row.author : undefined) };
}

export function feedbackTurnClock(row: DesignFeedback, now = Date.now()) {
  const turn = row.turn;
  if (!turn) return;
  const roles = feedbackTurnRoles(row);
  const holder = row.stage === 'done' ? undefined : roles[turn.seat];
  const limit = holder?.kind === 'person' ? 48 * 60 * 60_000 : 4 * 60 * 60_000;
  const dueAt = Date.parse(turn.at) + limit;
  const remaining = holder ? dueAt - now : 0;
  return { turn, roles, holder, limit, dueAt, remaining, overdue: Boolean(holder && remaining <= 0) };
}

export function feedbackClockStatus(clock: NonNullable<ReturnType<typeof feedbackTurnClock>>) {
  return clock.overdue ? `超时 ${feedbackDuration(-clock.remaining)}，限 ${feedbackDuration(clock.limit)}`
    : `已用 ${feedbackDuration(clock.limit - clock.remaining)}，限 ${feedbackDuration(clock.limit)}`;
}

export function feedbackTurnActions(row: DesignFeedback): DesignFeedbackAction[] {
  if (!row.turn || row.stage === 'done') return [];
  if (row.turn.seat === 'handler') return ['deliver'];
  if (row.turn.seat === 'raiser') return ['verify', 'return'];
  return ['confirm', row.turn.round >= 3 || row.transitions?.at(-1)?.action === 'timeout' ? 'reassign' : 'return'];
}
export const feedbackMessageLabels: Record<DesignFeedbackMessage['kind'], string> = {
  coedit: '同页改动', answer: '答复', propose: '提议约定', evidence: '证据', confirm: '确认约定',
};

export const coeditOutcomes = { pending: '待核对', combined: '合并', kept: '保留', replaced: '替换' };

// 记录页与链接接手共用同一组历史。先选版本，再按画面和区域分组，首条为该处最新意见。
export function coeditsByRegion<T extends { version: number; at: string; message: Pick<DesignCoedit, 'screenId' | 'region'> }>(
  notes: readonly T[], version: number,
) {
  const groups = new Map<string, T[]>();
  for (const note of notes.filter(row => row.version === version).sort((a, b) => b.at.localeCompare(a.at))) {
    const key = JSON.stringify([note.message.screenId, note.message.region]);
    const group = groups.get(key);
    if (group) group.push(note);
    else groups.set(key, [note]);
  }
  return groups;
}

export function feedbackMessageText(body: string, message?: DesignFeedbackMessage): string {
  if (!message) return body;
  const detail = message.kind === 'answer' ? '涉及验收项：' + message.items.join('、')
    : message.kind === 'propose' ? '结论：' + message.conclusion + '\n范围：' + message.scope
    : message.kind === 'coedit' ? ['同页改动', '起点 V' + message.baseVersion, message.screenId, message.region, coeditOutcomes[message.outcome]].join(' · ')
    : message.kind === 'evidence' ? '运行：' + message.runId + '\n提交：' + message.commit : '';
  return [message.lead, detail, body === message.lead ? '' : body].filter(Boolean).join('\n\n');
}

export function feedbackProgramProof(entry: DesignEntry, thread: DesignFeedback, run: DesignRun, screenId: string, slot: DesignSlot): DesignFeedbackProof | undefined {
  if (run.version < thread.version || thread.screenId && thread.screenId !== screenId) return undefined;
  const key = `${screenId}/${slot}` as const;
  const observed = run.programEvidence?.[key];
  const image = run.visual?.[key];
  const version = entry.versions.find(row => row.version === run.version);
  const dataset = version?.demoData?.sha256 ?? observed?.fixtureDigest;
  if (!version || !image?.imageId || !dataset || !observed || observed.review?.matched === false
    || [observed, image].some(row => row.capturedBy !== 'cds' || row.commit !== run.commit || row.dataset !== dataset)) return undefined;
  return { runId: run.id, screenId, slot, imageId: image.imageId, commit: run.commit };
}

const technicalText = /`[^`]+`|https?:\/\/\S+|\b[\da-f]{7,40}\b|(?:[\w.-]+\/)+[\w.-]+|\b[A-Za-z]+(?:[A-Z][a-z]+)+\b|\b[a-z]+_[a-z_]+\b|\b[a-z]+(?:\.[a-z]+){2,}\b/g;

export function checkFeedbackLanguage(lead: string, body: string, checkLead = true) {
  const text = [lead.trim(), body.trim()].filter(Boolean).join('\n');
  const hits = text.match(technicalText)?.length ?? 0;
  const problems: string[] = [];
  if (checkLead && (!lead.trim() || Array.from(lead.trim()).length > 40 || lead.match(technicalText))) {
    problems.push('先写一句 40 字以内的话，说明结论或下一步，代码和链接放在正文。');
  }
  if (hits > 4 || hits * 100 > Array.from(text).length) {
    problems.push(`全文有 ${hits} 处代码、路径、哈希或链接，超过 4 处或每百字 1 处；细节放进依据附件或稿件文件`);
  }
  if (checkLead && Array.from(body.trim()).length > 1500) problems.push('正文最多 1500 字。');
  return { hits, problems };
}

export function feedbackHandover(row: DesignFeedback, now = Date.now()) {
  // 同页归档不催回复，也不重置等待时间或替代原接手人。
  const replies = row.replies.filter(reply => reply.message?.kind !== 'coedit');
  const messages = [{ author: row.author, at: row.createdAt, needsReply: true },
    ...replies.map(reply => ({ ...reply, needsReply: !reply.supplement })),
    ...[...row.decisions, ...(row.transitions ?? [])].map(event => ({ ...event, needsReply: false }))]
    .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  const stage = row.stage ?? (row.status === 'closed' ? 'done' : row.status === 'responded' ? 'review'
    : replies.length ? 'working' : 'raised');
  const handler = row.handler ?? replies.find(item => item.author.id !== row.author.id)?.author;
  const clock = feedbackTurnClock(row, now);
  const holder = clock ? clock.holder : stage === 'done' ? undefined : stage === 'review' ? row.confirmer ?? row.author : handler;
  const since = clock?.turn.at ?? row.stageAt ?? messages.at(-1)!.at;
  const lastByHolder = holder && messages.reduce((last, item, index) => item.author.id === holder.id ? index : last, -1);
  const delegatedReview = stage === 'review' && row.confirmer !== undefined;
  const owed = lastByHolder === undefined ? 0 : messages.slice(lastByHolder + 1)
    .filter(message => message.needsReply && (!delegatedReview || message.at > since)).length;
  const days = Math.floor((now - Date.parse(since)) / 86_400_000);
  const stalledDays = stage === 'done' || !Number.isFinite(days) ? 0 : Math.max(0, days);
  const stall = clock?.overdue || stalledDays >= 7 ? 'bad' as const : stalledDays >= 3 ? 'warn' as const : undefined;
  return { raiser: row.author, handler, confirmer: clock?.roles.confirmer ?? row.confirmer, stage, holder, since, owed, stalledDays, stall, clock, evidence: (row.attachments?.length ?? 0) };
}

type FeedbackParts = { ask: string; done: string; problem: string; basis: string };
const headings: [keyof FeedbackParts, RegExp][] = [
  ['ask', /^(诉求|建议|希望|期望|要求)/], ['done', /^(怎么算解决|完成标准|验收|解决标准)/],
  ['basis', /^(证据|依据)/], ['problem', /^(问题|现象|约束|背景|原因)/],
];

export function feedbackParts(body: string): FeedbackParts {
  const parts: FeedbackParts = { ask: '', done: '', problem: '', basis: '' };
  let current: keyof FeedbackParts = 'problem';
  let fence = '';
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
    } else if (!fence) {
      const atx = line.match(/^ {0,3}#{1,6}[ \t]+(.+)/);
      const setext = !atx && /^\S/.test(line) && /^ {0,3}(?:=+|-+)\s*$/.test(lines[index + 1] ?? '');
      const title = atx?.[1] ?? (setext ? line : '');
      const next = headings.find(([, pattern]) => pattern.test(title.trim()))?.[0];
      if (next) {
        current = next;
        if (setext) index++;
        continue;
      }
    }
    parts[current] += line + '\n';
  }
  for (const key of Object.keys(parts) as (keyof FeedbackParts)[]) parts[key] = parts[key].trim();
  return parts;
}

export function completeFeedback(parts: FeedbackParts) {
  return Boolean(parts.ask && parts.done);
}

export function feedbackSummary(row: DesignFeedback) {
  const original = feedbackParts(row.body);
  if (completeFeedback(original)) return { parts: original, legacy: false, supplemented: true };
  const problem = [
    original.problem,
    original.ask && `### 原诉求\n\n${original.ask}`,
    original.done && `### 原完成标准\n\n${original.done}`,
  ].filter(Boolean).join('\n\n');
  for (let index = row.replies.length - 1; index >= 0; index--) {
    const reply = row.replies[index];
    if (reply.message?.kind === 'coedit' || (!reply.supplement && reply.author.id !== row.author.id)) continue;
    const { ask, done } = feedbackParts(reply.body);
    if (ask && done) return { parts: { ...original, problem, ask, done }, legacy: true, supplemented: true };
  }
  return { parts: { ...original, problem }, legacy: true, supplemented: false };
}
