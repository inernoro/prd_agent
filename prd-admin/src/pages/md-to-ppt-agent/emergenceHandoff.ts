import type { EmergenceHandoff } from '@/services/contracts/emergence';

/**
 * 从涌现的一条方向进来：会话跟着那件作品走，做到哪一步由服务端的任务说了算。
 * 换一台电脑、换一个标签页打开，都接着同一份，不靠这个标签页里存过什么。
 */
export interface EmergencePptSeed {
  /** 已经在生成或生成过的那一次 */
  runId?: string;
  /** 大纲那一次。还没生成，或者生成没成要重来时，把它找回来 */
  outlineRunId?: string;
  /** 还没开始时放进输入框的要求 */
  input: string;
}

export function seedPptFromEmergence(handoff: EmergenceHandoff, hasLocalSession: boolean): EmergencePptSeed {
  const { state, runId, outlineRunId } = handoff.work;
  /* 这个标签页里已经有这份演示的对话：接着它，不覆盖 */
  if (hasLocalSession) return { input: '' };
  return {
    ...(runId ? { runId } : {}),
    ...(outlineRunId && (!runId || state === 'failed') ? { outlineRunId } : {}),
    input: !runId && (state === 'draft' || state === 'failed') ? handoff.request : '',
  };
}
