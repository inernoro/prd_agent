import type { DesignTheme } from './design-workspace.js';

export const designHandoffPolicy = 'prototype-v1';
// A full draft can declare 80 screens, each with light and dark variants.
export const designHandoffCaseLimit = 160;
// Each sandbox runs at most this many scenes. The local runner uses the same batches and limits.
export const designHandoffBatchSize = 6;
// A busy host is retried by CDS after these waits. Nobody has to click again.
export const designHandoffRetryDelays = [30_000, 120_000, 300_000, 600_000];
// The latest version still without a receipt this long after publishing lost its check (usually to a restart) and queues again.
// Long enough for a busy full run to finish first, and well inside the 30 minutes release.mjs register waits.
export const designHandoffRecoverAfterMs = 10 * 60_000;
export const designHandoffChecks = [
  'text', 'value', 'attribute', 'visible', 'enabled', 'media-playing', 'audio-playing', 'fullscreen',
] as const;
export type DesignHandoffCheck = typeof designHandoffChecks[number];
export type DesignHandoffRead = 'text' | 'value' | 'attribute';
type Target = { selector: string };
export type DesignHandoffStep =
  | (Target & { action: 'click' })
  | (Target & { action: 'fill' | 'select'; value: string })
  | (Target & { action: 'attach'; name: string; value: string })
  | (Target & { action: 'remember'; check: DesignHandoffRead; attribute?: string; as: string })
  | (Target & { action: 'expect'; check: DesignHandoffCheck; attribute?: string; equals?: string | boolean; sameAs?: string });
export type DesignHandoffCase = {
  id: string; title: string; screenId: string; ruleIds: string[]; theme: DesignTheme; steps: DesignHandoffStep[];
};
export type DesignHandoffPlan = { cases: DesignHandoffCase[] };

export function designHandoffQuestionExpectation(step?: DesignHandoffStep) {
  if (step?.action !== 'expect') return;
  if (typeof step.equals === 'string') return { value: step.equals, editable: true };
  const value = step.sameAs ? '与先前记录的状态一致' : ({
    visible: step.equals === false ? '目标元素不可见' : '目标元素可见',
    enabled: step.equals === false ? '目标控件不可用' : '目标控件可用',
    'media-playing': '视频正在播放', 'audio-playing': '声音正在播放', fullscreen: '进入全屏',
    text: '文字符合声明的结果', value: '值符合声明的结果', attribute: '属性符合声明的结果',
  })[step.check];
  return { value, editable: false };
}
export const designHandoffFailureCodes = ['entry', 'control', 'expectation', 'host-capability', 'runtime'] as const;
export type DesignHandoffFailureCode = typeof designHandoffFailureCodes[number];
export type DesignHandoffCaseResult = { caseId: string } & (
  | { status: 'passed'; step?: never; code?: never }
  | { status: 'failed'; step: number; code: 'entry' | 'control' | 'expectation' }
  | { status: 'unavailable'; step?: number; code: 'host-capability' | 'runtime' }
);
/** A draft fault repeats. Only the same failure at the same step, seen again in a fresh browser, counts against the draft. */
export function settleDesignHandoff(first: readonly DesignHandoffCaseResult[], again: readonly DesignHandoffCaseResult[]): DesignHandoffCaseResult[] {
  return first.map(row => {
    if (row.status !== 'failed') return row;
    const second = again.find(other => other.caseId === row.caseId);
    if (second?.status === 'failed' && second.step === row.step && second.code === row.code) return row;
    return second && second.status !== 'failed' ? second : { caseId: row.caseId, status: 'unavailable', code: 'runtime' };
  });
}
export type DesignHandoffCaseReceipt = DesignHandoffCaseResult & {
  title: string; screenId: string; ruleIds: string[]; theme: DesignTheme;
  owner?: 'design' | 'cds'; message?: string;
};
export type DesignHandoffReceipt = {
  status: 'passed' | 'failed' | 'unavailable'; policy: typeof designHandoffPolicy;
  id: string; binding: string; checkedAt: string; cases: DesignHandoffCaseReceipt[];
  /** 因为机器忙，CDS 已经自动重试过几次 */
  attempt?: number;
};
export type DesignHandoffState = (DesignHandoffReceipt & { retryAt?: string })
  | (Omit<DesignHandoffReceipt, 'status'> & { status: 'missing-model'; gaps: string[]; retryAt?: never }) | {
  status: 'missing-plan' | 'pending' | 'running' | 'unavailable' | 'legacy'; checkedAt?: never; cases?: never; retryAt?: string;
};

export const designHandoffStatusNames: Record<DesignHandoffState['status'], string> = {
  'missing-plan': '待补交接场景',
  'missing-model': '还没用真实模型跑过',
  legacy: '沿用已定基线',
  pending: '待运行',
  running: '检查中',
  passed: '可交给实施',
  failed: '交接检查未通过',
  unavailable: '机器忙，还没查完',
};
export const designHandoffFailureMessages: Record<DesignHandoffFailureCode, string> = {
  entry: '原型未到达声明的画面。请核对入口和就绪状态。',
  control: '该步找不到唯一可操作的控件。请核对进入状态、控件编号和遮挡。',
  expectation: '操作结果与场景的预期不符。请按该步复现并修正。',
  'host-capability': 'CDS 内嵌预览不支持该动作。请使用 CDS 的大屏入口，或补充可在原型内运行的交互。',
  runtime: '机器忙，这个场景没跑完，不算稿件的问题。',
};
