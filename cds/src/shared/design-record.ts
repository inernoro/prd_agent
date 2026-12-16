import type { DesignAuthor, DesignRun } from './design-workspace.js';

export const readingChecks = ['进度', '原因', '责任角色', '下一步', '找回原证据'] as const;
export type RecordAction = '提议' | '回复' | '举证' | '复验' | '初读' | '盲读';
export type RecordProgress = {
  stage: 'requested' | 'implemented' | 'accepted' | 'partial' | 'failed' | 'invalid' | 'excluded';
  reason: string;
};
export type RecordTrace = {
  /** 只反映所关联验收项的证据，不代替整轮签收结论。 */
  progress?: RecordProgress;
  items: Array<{ id: string; rule: string; result: string; progress?: RecordProgress;
    slots: Array<{ slot: string; status: string; gap?: 'capture' | 'check' | 'both'; actual?: string; imageId?: string }> }>;
  owner: string; next: string; result: string;
  runId?: string; commit?: string; historical?: boolean; retired?: boolean;
};
export type RecordFact = {
  id: string; topic: string; parents: string[]; version: number; goal: string; milestone: string;
  round: string; commit?: string; dataset?: string; kind: RecordAction; at: string;
  author: DesignAuthor; lead: string; refs: string[];
  itemIds?: string[];
  /** CDS 在读取时根据验收运行派生，不写入记录。 */
  trace?: RecordTrace;
  change?: { type?: '调整' | '作废' | '删除' | '替换'; from: string; before: string; reason: string };
  source?: { thread: string; at: string };
  path?: string; misses?: string[]; matched?: boolean;
};
export type RecordTopic = {
  start: RecordFact; latest: RecordFact; count: number; next: string[];
  facts?: RecordFact[];
  proof?: RecordFact; review?: RecordFact; reading?: RecordFact; assessment?: RecordFact;
};

export function recordStage(topic: RecordTopic, run?: DesignRun) {
  if (!topic.proof || topic.proof.round !== run?.id) return topic.start.trace?.retired ? topic.start.trace.result : '待实现交图';
  if (!topic.review) return '待独立复验';
  if (!topic.review.matched) return '需重新取证';
  if (!topic.assessment) return topic.reading ? '待审查初读记录' : '复验一致，待盲读';
  if (topic.assessment.misses?.length) return '接手未达标，待修订';
  return run.signed ? '接手达标，已签收' : '接手达标，未签收';
}

/** A new run must collect fresh evidence for every declared milestone, including those missing a hand-in. */
export function pendingMilestone(topics: RecordTopic[], run: DesignRun): RecordTopic | undefined {
  const byGoal = new Map<string, RecordTopic>();
  for (const row of topics) {
    if (row.start.version !== run.version) continue;
    const id = row.start.milestone;
    const prior = byGoal.get(id);
    if (!prior || row.proof?.round === run.id || prior.proof?.round !== run.id) byGoal.set(id, row);
  }
  return [...byGoal.values()].find(row => row.proof?.round !== run.id || !row.review?.matched ||
    !row.assessment || row.assessment.misses?.length !== 0);
}
