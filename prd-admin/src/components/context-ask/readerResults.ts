import type { ReaderAnswer } from '@/services/real/readerChecks';

export type ReaderResult = { before?: ReaderAnswer; after?: ReaderAnswer; error?: string };
const normalize = (text: string) => text.replace(/[\s，。！？、]/g, '');

export function readerVerdict(row: ReaderResult, compare: boolean) {
  const { before, after, error } = row;
  if (error) return '未完成';
  if (!before) return '待试问';
  if (!compare) return before.supported ? '有依据' : '依据不足';
  if (!after) return '待复测';
  if (before.version !== after.version) return '版本已变化';
  if (before.model !== after.model) return '模型不同，需核对';
  if (!after.supported) return before.supported ? '失去依据' : '依据不足';
  if (!before.supported) return '新增依据';
  // 同义表述不能仅凭字面差异判错。关键引文、回答同时变化时交给作者判断。
  if (normalize(before.answer) !== normalize(after.answer) && normalize(before.quote) !== normalize(after.quote))
    return '结论待核对';
  return '仍可回答';
}

export function needsReview(label: string) {
  return !['有依据', '仍可回答', '新增依据', '待试问'].includes(label);
}

/** 只补入原选区中确实被移除的引文，不用模型生成的答案覆盖作者的新稿。 */
export function restoreQuote(original: string, draft: string, quote: string) {
  const text = quote.trim();
  if (!text || !original.includes(text) || draft.includes(text)) return null;
  // 只改了句子开头时优先找能直接补回的完整分句。
  const missing = text.split(/(?<=[。！？；])/).filter(s => s.trim() && !draft.includes(s.trim()));
  if (!missing.length) return null;
  const next = draft.trimEnd() + (/[。！？；\n]$/.test(draft.trimEnd()) ? '' : '。') + missing.join('');
  return next.length <= 8000 ? next : null;
}
