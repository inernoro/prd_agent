import type { DesignAuthor } from './design-workspace.js';

export type DesignAssignee = DesignAuthor & { activeAt?: string };
export const designAssigneeRecentDays = 14;

/** 交出后写的「要对方做什么」；收到时写的「我在做什么、预计多久」。 */
export type DesignControlEventKind = 'give' | 'accept' | 'finish' | 'reclaim';
export type DesignControlEvent = { kind: DesignControlEventKind; controlId: string; at: string; by: DesignAuthor; to?: DesignAuthor; body: string };
export type DesignControl = {
  /** 每次换手都会换新编号，旧编号从此不能再写。 */
  id: string;
  holder: DesignAuthor;
  from: DesignAuthor;
  givenAt: string;
  note: string;
  feedbackId?: string;
  accepted?: { at: string; doing: string; expectMinutes: number };
};
/** 服务端保存的完整形态；会话摘要不对外返回。 */
export type DesignControlRecord = DesignControl & { session?: string };
export type DesignControlHistory = { current?: DesignControlRecord; events: DesignControlEvent[] };

export type DesignControlState = 'idle' | 'waiting' | 'working' | 'stalled';
export type DesignControlView = {
  state: DesignControlState;
  /** 一句能直接显示的话，例如「实现智能体正在做：改记录页。已 20 分钟，预计 2 小时」。 */
  text: string;
  control?: DesignControl;
  /** 是不是在当前查看的人手上。 */
  mine?: boolean;
  /** 最近一次报到或写入；只读请求不算。 */
  lastActiveAt?: string;
  /** 预计几点前做完。 */
  dueAt?: string;
  /** 等收到太久，或可能停了：这时可以收回改交。 */
  needsAttention: boolean;
  events: DesignControlEvent[];
};

export const designControlLimits = { events: 50, quietMs: 45 * 60_000, agentWaitMs: 4 * 60 * 60_000, personWaitMs: 48 * 60 * 60_000,
  agentExpectMinutes: 2 * 60, personExpectMinutes: 2 * 24 * 60, extendMinutes: 60, maxExpectMinutes: 7 * 24 * 60 } as const;

export function controlDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000)), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days) return [`${days} 天`, hours % 24 ? `${hours % 24} 小时` : ''].filter(Boolean).join(' ');
  return [hours ? `${hours} 小时` : '', minutes % 60 || !hours ? `${minutes % 60} 分钟` : ''].filter(Boolean).join(' ');
}

/** 状态只由程序算：谁拿着、收到没有、有没有超时、最近有没有动静。 */
export function designControlView(history: DesignControlHistory | undefined, now: number, activeAt?: string): DesignControlView {
  const events = history?.events ?? [];
  const record = history?.current;
  if (!record) {
    const last = events.at(-1);
    return { state: 'idle', events, needsAttention: false,
      text: last ? `现在没人在做。${last.by.label}做完了，没有交给下一个人` : '现在没人在做' };
  }
  const { session: _session, ...control } = record;
  if (!control.accepted) {
    const waited = now - Date.parse(control.givenAt);
    const limit = control.holder.kind === 'person' ? designControlLimits.personWaitMs : designControlLimits.agentWaitMs;
    return { state: 'waiting', control, events, needsAttention: waited >= limit, text: `等 ${control.holder.label} 收到。已等 ${controlDuration(waited)}` };
  }
  const { at, doing, expectMinutes } = control.accepted;
  const lastActiveAt = activeAt && activeAt > at ? activeAt : at;
  const elapsed = now - Date.parse(at), quiet = now - Date.parse(lastActiveAt);
  const stalled = elapsed > expectMinutes * 60_000 && quiet >= designControlLimits.quietMs;
  const plan = `预计 ${controlDuration(expectMinutes * 60_000)}`;
  return { state: stalled ? 'stalled' : 'working', control, lastActiveAt, dueAt: new Date(Date.parse(at) + expectMinutes * 60_000).toISOString(), events, needsAttention: stalled,
    text: stalled ? `${control.holder.label}可能停了：${doing}。${plan}，已 ${controlDuration(elapsed)}，${controlDuration(quiet)}没有动静`
      : `${control.holder.label}正在做：${doing}。已 ${controlDuration(elapsed)}，${plan}` };
}

/** 「到哪一步了」。合并和上线分开算，都由程序给出，不让人填。 */
export type DesignShipping = {
  /** 正在实施的版本；没有就是还没定。 */
  version?: number;
  pullRequest?: number;
  /** 这一版最近一轮验收：还没考 / 还没通过 / 通过。 */
  acceptance: 'none' | 'failed' | 'passed';
  /** 没查到不等于没合并。已经上线的一定算已合并。 */
  mergeState: 'merged' | 'open' | 'unknown';
  merged?: { at: string };
  /** 主站现在是这份稿件的哪一版、什么时候上线；查不到主站时没有这个字段，不能当成没上线。 */
  live?: { done: boolean; version?: number; at?: string };
  /** 本轮 PR 涉及的应用各自的正式部署。即使总体未知，也能看到哪一个应用缺证据。 */
  deployments?: DesignApplicationDeployment[];
};
export type DesignApplicationDeployment = { app: string; label: string; state: 'live' | 'pending' | 'unknown' };
/** 这份稿件最近的读写，新的在前。 */
export type DesignActivityRow = { at: string; by: DesignAuthor; write: boolean; text: string; times: number; ok: boolean };
