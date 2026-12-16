import { parseFrontmatter } from '@/lib/frontmatter';
import { getDocumentContent } from '@/services/real/documentStore';
import { isReplaceSafe } from '../doc-browser/selectionEdit';
import type { EditSnapshot, Fragment, TextSelection } from './MicroReplace';

export async function documentChanges(
  entryId: string, initial: TextSelection | undefined,
  write: (id: string, value: string, expected: string) => Promise<{ updatedAt?: string }>,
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
  const save = async (value: string, expected: string) => {
    const result = await write(entryId, value, expected);
    onSaved(value);
    return result.updatedAt;
  };
  return {
    fragments, initial,
    reader: { source: { kind: 'doc', id: entryId }, version: updatedAt },
    apply: async (fragment, start, end, replacement) => {
      const a = fragment.offset + start, b = fragment.offset + end;
      if (!isReplaceSafe(body, { start: a - prefix, end: b - prefix }))
        throw new Error('选区跨越链接或格式标记，请调整选区后重试。');
      const value = raw.slice(0, a) + replacement + raw.slice(b);
      const after = await save(value, updatedAt);
      return async () => {
        if (!after) throw new Error('没有取得保存版本，请在版本历史中核对。');
        await save(raw, after);
      };
    },
  };
}
