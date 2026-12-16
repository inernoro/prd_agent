import { diffInlineAtoms, tokenizeInlineAtoms, type DiffSeg } from '@/lib/lineDiff';

// 时间和日期作为整体阅读。即使两边分钟相同，也要看得见完整的前后值。
const values = /(\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:\d{4}年)?\d{1,2}月\d{1,2}日|\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|\d+(?:\.\d+)?(?:%|％|元|人|份|天|次|小时|分钟|个名额))/gu;
function atoms(text: string) {
  return text.split(values).flatMap((part, i) => i % 2 ? [part] : tokenizeInlineAtoms(part));
}

/** 先在选区内裁掉不变的部分。长段落只改末尾时也能准确定位，不跨出选区找另一处相同数字。 */
export function editDiff(text: string, start: number, end: number, replacement: string): DiffSeg[] {
  // 只划选小时、分钟或某一位日期也显示完整时间。这里扩展的上下文不参与写入。
  for (const hit of text.matchAll(values)) {
    const lo = hit.index!, hi = lo + hit[0].length;
    if (lo > start) break;
    if (hi < end || !/[:：年月日/-]/u.test(hit[0])) continue;
    replacement = text.slice(lo, start) + replacement + text.slice(end, hi);
    start = lo; end = hi;
    break;
  }
  const before = atoms(text.slice(start, end)), after = atoms(replacement);
  let first = 0, a = before.length, b = after.length;
  while (first < a && first < b && before[first] === after[first]) first++;
  while (a > first && b > first && before[a - 1] === after[b - 1]) { a--; b--; }
  const left = text.slice(0, start) + before.slice(0, first).join('');
  const right = before.slice(a).join('') + text.slice(end);
  const middle = diffInlineAtoms(before.slice(first, a), after.slice(first, b));
  return [{ type: 'eq', text: left }, ...middle, { type: 'eq', text: right }];
}

function shorten(value: string, size: number) {
  const chars = Array.from(value);
  return chars.length > size ? chars.slice(0, size - 1).join('') + '…' : value;
}

/** 用第一次改动附近的原句做摘要，全文保留在可展开的位置里。 */
export function changeSummary(changes: DiffSeg[], undone: boolean) {
  const first = changes.findIndex(s => s.type !== 'eq');
  const next = changes.findIndex((s, i) => i > first && s.type === 'eq');
  const left = (changes[first - 1]?.text ?? '').trim().split(/[。！？；，\n]/).at(-1) ?? '';
  const right = (changes[next]?.text ?? '').trim().split(/[。！？；，\n]/)[0];
  const value = (type: 'del' | 'add') => shorten(changes.slice(first, next)
    .filter(s => s.type === type).map(s => s.text).join(''), 16);
  const from = value(undone ? 'add' : 'del'), to = value(undone ? 'del' : 'add');
  const context = Array.from(left).slice(-10).join('').trim();
  const unit = /^(个名额|名额|个|元|天|次|人|份|小时|分钟|%|％)/u.exec(right)?.[0];
  const tail = unit ?? (context ? '' : shorten(right, 8));
  return { context, from, to, tail: [tail, next < changes.length - 1 ? '等' : ''].filter(Boolean).join(' ') };
}

export function describeChange(changes: DiffSeg[], undone: boolean) {
  const { context, from, to, tail } = changeSummary(changes, undone);
  const change = from && to ? from + ' → ' + to : from ? '删除「' + from + '」' : '新增「' + to + '」';
  return [context, change, tail].filter(Boolean).join(' ');
}
