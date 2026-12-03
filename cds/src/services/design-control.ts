import { createHash, randomUUID } from 'node:crypto';
import { designControlLimits, designControlView, type DesignControlEvent, type DesignControlHistory, type DesignControlRecord } from '../shared/design-control.js';
import type { DesignAuthor, DesignFeedback } from '../shared/design-workspace.js';
import { designId, designRecord, invalidDesign } from './design-package.js';
import { planningText, rejectPlanning } from './engineering-planning-input.js';

export const designControlTypes = ['control.give', 'control.accept', 'control.beat', 'control.finish', 'control.reclaim'] as const;
export type DesignControlType = typeof designControlTypes[number];
export const isDesignControlType = (value: unknown): value is DesignControlType => designControlTypes.includes(value as DesignControlType);
export type DesignControlActor = { who: DesignAuthor; human: boolean; session?: string };

const lost = (message: string): never => rejectPlanning(409, 'design_control_lost', message);
const held = (message: string): never => rejectPlanning(409, 'design_control_held', message);
const conflict = (message: string): never => rejectPlanning(409, 'design_control_changed', message);

/** 会话标识由智能体自己生成并保管，服务端只留摘要：两个会话用同一把 Key 时也分得开。 */
export function controlSession(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) return invalidDesign('会话标识格式不正确，请用 cdscli design control 收到');
  return createHash('sha256').update(value).digest('hex');
}

/** 这个身份最近一次是不是被收回的。之后有人正常做完一轮，就不再拦它。 */
const reclaimedFrom = (history: DesignControlHistory | undefined, id: string): DesignControlEvent | undefined => {
  const events = history?.events ?? [];
  const round = events.slice(events.map(row => row.kind === 'finish').lastIndexOf(true) + 1);
  const last = round.filter(row => row.kind === 'accept' ? row.by.id === id : row.to?.id === id).at(-1);
  return last?.kind === 'reclaim' ? last : undefined;
};

/**
 * 写稿件前核对控制权。没有人交接过的稿件和真人操作不受影响；读取和反馈往来也不经过这里。
 * 返回即可以写，否则抛出写明「现在在谁手上、该怎么办」的错误。
 */
export function requireDesignControl(history: DesignControlHistory | undefined, actor: DesignControlActor): void {
  if (actor.human || !history) return;
  const current = history.current;
  if (current?.holder.id === actor.who.id) {
    if (!current.accepted) return conflict('这份稿件已经交给你，先点「收到，开始做」，再写入');
    if (current.session && current.session !== actor.session) return lost('这一手已由你的另一个会话收到，这个会话不能接着写。先回读控制权');
    return;
  }
  const taken = reclaimedFrom(history, actor.who.id);
  if (taken) return lost(`${taken.by.label}已经收回你的控制权，请停下，不要接着写。${current ? `现在在 ${current.holder.label} 手上` : '要继续，请项目成员重新交给你'}`);
  if (current) return held(`控制权在 ${current.holder.label} 手上${current.accepted ? '' : '，还没收到'}，等对方交给你再写`);
}

/** 一句话提示：智能体写反馈不受影响，但要让它知道自己已经不拿着控制权。 */
export function designControlNotice(history: DesignControlHistory | undefined, actor: DesignControlActor): string | undefined {
  if (actor.human || !history) return undefined;
  const taken = history.current?.holder.id === actor.who.id ? undefined : reclaimedFrom(history, actor.who.id);
  return taken ? `${taken.by.label}已经收回你的控制权。反馈已提交，稿件不能接着写` : undefined;
}

const minutes = (value: unknown): number => typeof value === 'number' && Number.isInteger(value) && value >= 5 && value <= designControlLimits.maxExpectMinutes
  ? value : invalidDesign('请填写预计用时，5 分钟到 24 小时');

export type DesignControlContext = {
  history: DesignControlHistory | undefined; actor: DesignControlActor; now: string; activeAt?: string;
  feedback: readonly DesignFeedback[]; members: () => Promise<readonly DesignAuthor[]>;
};

/** 换手的唯一入口。报到（control.beat）不产生修订，只在这里核对身份。 */
export async function advanceDesignControl(type: DesignControlType, input: Record<string, unknown>, context: DesignControlContext): Promise<DesignControlHistory> {
  const { history, actor, now } = context;
  const { who } = actor;
  const current = history?.current;
  const common = ['type', 'requestId', 'designId', 'controlId'];
  const record = (event: Omit<DesignControlEvent, 'at' | 'by'>, next?: DesignControlRecord): DesignControlHistory =>
    ({ ...(next ? { current: next } : {}), events: [...(history?.events ?? []), { ...event, at: now, by: who }].slice(-designControlLimits.events) });
  const expected = input.controlId === undefined || input.controlId === null ? undefined : designId(input.controlId, '控制权编号');
  const target = async (value: unknown) => {
    const id = planningText(value, '接手人', 160);
    return (await context.members()).find(row => row.id === id) ?? invalidDesign('请选择当前项目中可以接手的人或智能体');
  };
  const hand = async (to: DesignAuthor, note: string, feedbackId?: string): Promise<DesignControlRecord> => ({
    id: `CTL-${randomUUID()}`, holder: to, from: who, givenAt: now, note, ...(feedbackId ? { feedbackId } : {}) });
  const thread = (value: unknown) => {
    if (value === undefined) return undefined;
    const id = designId(value, '反馈编号');
    return (context.feedback.find(row => row.id === id) ?? invalidDesign('这份稿件没有这条反馈')).id;
  };
  const own = () => {
    if (!current) {
      const taken = reclaimedFrom(history, who.id);
      return taken ? lost(`${taken.by.label}已经收回你的控制权，请停下`) : conflict('现在没有人拿着控制权，请先回读');
    }
    if (current.holder.id !== who.id || expected !== current.id) {
      requireDesignControl(history, actor);
      return lost('控制权已经换手，请先回读，不要用旧编号接着写');
    }
    if (!current.accepted) return conflict('先点「收到，开始做」');
    if (current.session && current.session !== actor.session) return lost('这一手已由你的另一个会话收到，这个会话不能接着写');
    return current;
  };

  if (type === 'control.give') {
    designRecord(input, '交出控制权', [...common, 'toId', 'note', 'feedbackId']);
    if (current) own();
    else if (expected) conflict('控制权已经结束或被收回，请先回读');
    else requireDesignControl(history, actor);
    const to = await target(input.toId);
    if (to.id === who.id) invalidDesign('自己接着做不用交出，直接续上就行');
    const note = planningText(input.note, '要对方做什么', 80);
    const next = await hand(to, note, thread(input.feedbackId));
    return record({ kind: 'give', controlId: next.id, to, body: note }, next);
  }
  if (type === 'control.accept') {
    designRecord(input, '收到，开始做', [...common, 'doing', 'expectMinutes', 'feedbackId']);
    const doing = planningText(input.doing, '在做什么', 80), expectMinutes = minutes(input.expectMinutes);
    if (!actor.human && !actor.session) invalidDesign('请用 cdscli design control accept 收到，它会带上会话标识');
    if (current) {
      if (current.holder.id !== who.id) { requireDesignControl(history, actor); return held(`控制权在 ${current.holder.label} 手上`); }
      if (expected !== current.id) return conflict('控制权已经换手，请先回读');
      // 上一个会话已经断了，同一身份可以重新收到；换新编号后旧会话不能再写。
      if (current.accepted && designControlView(history, Date.parse(now), context.activeAt).state !== 'stalled') {
        return conflict('这一手已经有人收到，正在做，不能重复开始');
      }
    } else {
      if (expected) return conflict('控制权已经结束或被收回，请先回读');
      requireDesignControl(history, actor);
    }
    const { session: _session, ...base } = current ?? await hand(who, doing, thread(input.feedbackId));
    const next: DesignControlRecord = { ...base, ...(current?.accepted ? { id: `CTL-${randomUUID()}` } : {}), accepted: { at: now, doing, expectMinutes }, ...(actor.session ? { session: actor.session } : {}) };
    return record({ kind: 'accept', controlId: next.id, body: doing }, next);
  }
  if (type === 'control.beat') {
    designRecord(input, '续上控制权', common);
    own();
    return history!;
  }
  if (type === 'control.finish') {
    designRecord(input, '结束这一手', [...common, 'note']);
    const row = own(), note = planningText(input.note, '做完了什么', 80);
    return record({ kind: 'finish', controlId: row.id, body: note });
  }
  designRecord(input, '收回控制权', [...common, 'toId', 'note']);
  if (!current) return conflict('现在没有人拿着控制权');
  if (expected !== current.id) return conflict('控制权已经换手，请先回读');
  const note = planningText(input.note, '收回原因', 80);
  // 项目成员随时可以收回；交出的智能体只能撤回还没收到的，或收回已经停了的。
  if (!actor.human) {
    if (current.from.id !== who.id || current.holder.id === who.id) return rejectPlanning(403, 'design_forbidden', '只有交出的人或项目成员可以收回');
    const { state } = designControlView(history, Date.parse(now), context.activeAt);
    if (state === 'working') return rejectPlanning(403, 'design_forbidden', `${current.holder.label}还在做，没有停。需要中断请让项目成员收回`);
  }
  const to = input.toId === undefined ? undefined : await target(input.toId);
  if (to?.id === current.holder.id) return invalidDesign('请改交给别人，或不填接手人只收回');
  const reclaimed = record({ kind: 'reclaim', controlId: current.id, to: current.holder, body: note });
  if (!to) return reclaimed;
  const next = await hand(to, note);
  return { current: next, events: [...reclaimed.events, { kind: 'give' as const, controlId: next.id, at: now, by: who, to, body: note }].slice(-designControlLimits.events) };
}
