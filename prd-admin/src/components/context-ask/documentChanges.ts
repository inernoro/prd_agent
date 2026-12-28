import { documentPicker } from './rewriteSelection';
import type { TextChangeDetail } from '@/services/contracts/textChange';
import { parseFrontmatter } from '@/lib/frontmatter';
import { getDocumentContent, type DocumentChangeRange } from '@/services/real/documentStore';
import { findTextRange } from '../doc-browser/InlineCommentOverlay';
import { isReplaceSafe } from '../doc-browser/selectionEdit';
import type { EditSnapshot, Fragment, TextSelection } from './MicroReplace';

export type SaveTextChange = (id: string, value: string, expected: string, range: DocumentChangeRange) => Promise<{ updatedAt?: string }>;

// 只把局部逆操作留在撤回栈中，不为每一步保留整篇文档。读回后仍用原令牌做条件写入。
function reverseChange(entryId: string, write: SaveTextChange, onSaved: (raw: string) => void,
  offset: number, before: string, after: string) {
  return async (expected: string) => {
    const result = await getDocumentContent(entryId);
    if (!result.success) throw new Error('无法读取文档，请稍后重试。');
    const { content, updatedAt } = result.data;
    if (updatedAt !== expected || !content || content.slice(offset, offset + after.length) !== after)
      throw new Error('文档已有新版本，未覆盖其他修改。请刷新后查看历史版本。');
    const value = content.slice(0, offset) + before + content.slice(offset + after.length);
    const response = await write(entryId, value, expected, {
      offset, beforeLength: after.length, afterLength: before.length, undo: true,
    });
    onSaved(value);
    return response.updatedAt;
  };
}

export async function documentChanges(
  entryId: string, initial: TextSelection | undefined,
  write: SaveTextChange,
  onSaved: (raw: string) => void,
): Promise<EditSnapshot> {
  const response = await getDocumentContent(entryId);
  if (!response.success || !response.data.updatedAt || !response.data.content)
    throw new Error('无法确认文档版本，请刷新后重试。');
  const { content: raw, updatedAt } = response.data;
  const body = parseFrontmatter(raw).body;
  if (!raw.endsWith(body)) throw new Error('文档头部无法安全定位，请在编辑器中修改。');
  const prefix = raw.length - body.length;
  const fragments: Fragment[] = [];
  for (const match of body.matchAll(/[^\r\n]+/g)) {
    const text = match[0].trim();
    if (!text || text.length > 8000) continue;
    const offset = prefix + match.index! + match[0].indexOf(text);
    fragments.push({ offset, text });
  }

  if (initial && initial.offset >= prefix && raw.slice(initial.offset, initial.offset + initial.text.length) === initial.text) {
    // 用阅读器捕获的精确位置，不能用 indexOf 猜测重复句子。
    const first = fragments.findIndex(f => f.offset + f.text.length > initial.offset);
    if (first >= 0 && (fragments[first].offset > initial.offset ||
      fragments[first].offset + fragments[first].text.length < initial.offset + initial.text.length)) {
      const end = initial.offset + initial.text.length;
      let count = 0;
      while (fragments[first + count]?.offset < end) count++;
      fragments.splice(first, count, initial);
    }
  }
  return {
    fragments, initial, pickOnPage: documentPicker(entryId, body, prefix),
    locate: paragraph => {
      // 从原文搜索进入时没有浏览器选区。只认当前文档中完整、唯一、仍然可见的原句。
      const paper = Array.from(document.querySelectorAll<HTMLElement>('[data-document-entry]'))
        .find(el => el.dataset.documentEntry === entryId && el.clientWidth > 0);
      const text = paper?.textContent;
      if (!paper || !text || !text.includes(paragraph) || text.indexOf(paragraph) !== text.lastIndexOf(paragraph)) return null;
      const range = findTextRange(paper, paragraph);
      if (range?.toString() !== paragraph) return null;
      const rect = range.getBoundingClientRect(), bounds = paper.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom && rect.left >= bounds.left && rect.right <= bounds.right
        ? rect : null;
    },
    reader: { source: { kind: 'doc', id: entryId }, version: updatedAt },
    apply: async (fragment, start, end, replacement) => {
      const a = fragment.offset + start, b = fragment.offset + end;
      if (!isReplaceSafe(body, { start: a - prefix, end: b - prefix }))
        throw new Error('选区跨越链接或格式标记，请调整选区后重试。');
      const value = raw.slice(0, a) + replacement + raw.slice(b);
      const saved = await write(entryId, value, updatedAt, {
        offset: a, beforeLength: b - a, afterLength: replacement.length, undo: false,
      });
      onSaved(value);
      return { version: saved.updatedAt, undo: reverseChange(entryId, write, onSaved, a, raw.slice(a, b), replacement) };
    },
  };
}

// 整篇恢复与单段还原是两种动作。只接受同一行中可核实的整段，不做查找替换或模糊匹配。
export function historicalOffset(snapshot: string, current: string, change: TextChangeDetail): number | null {
  const { offset, after } = change;
  if (!after || snapshot.slice(offset, offset + after.length) !== after) return null;
  if (snapshot === current) return offset;
  const at = current.indexOf(after);
  if (at < 0 || current.lastIndexOf(after) !== at || snapshot.indexOf(after) !== snapshot.lastIndexOf(after)
    || (at > 0 && current[at - 1] !== '\n') || (at + after.length < current.length && current[at + after.length] !== '\n')
    || current.slice(0, at).split('\n').length !== snapshot.slice(0, offset).split('\n').length) return null;
  return at;
}

export async function restoreDocumentChange(id: string, snapshot: string, change: TextChangeDetail, write: SaveTextChange) {
  const response = await getDocumentContent(id);
  if (!response.success || !response.data.updatedAt || !response.data.content)
    throw new Error('无法读取当前文档，请刷新重试。');
  const { content: current, updatedAt } = response.data;
  const offset = historicalOffset(snapshot, current, change);
  if (offset == null) throw new Error('这处文字或位置已变化，未覆盖后续修改。请在正文中重新选择。');
  const content = current.slice(0, offset) + change.before + current.slice(offset + change.after.length);
  const saved = await write(id, content, updatedAt, {
    offset, beforeLength: change.after.length, afterLength: change.before.length, undo: true,
  });
  if (!saved.updatedAt) throw new Error('请刷新后核对最新版本。');
  return { content, updatedAt: saved.updatedAt };
}
