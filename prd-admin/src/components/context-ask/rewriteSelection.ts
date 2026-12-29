import { isReplaceSafe, resolveSelectionRange } from '../doc-browser/selectionEdit';
import type { SiteChoiceGroup } from '@/services/real/webPages';
import type { EditTarget } from './editMotion';
import type { Fragment, TextSelection } from './MicroReplace';

export class ReadOnlyEditSource extends Error {}

/** 网页只回传可见文本及同文序号。写入用服务器快照里的原文和偏移，绝不信任 iframe 的源坐标。 */
export type ChoiceHit = Pick<SiteChoiceGroup, 'first' | 'total' | 'type' | 'labels'> | { unsupported: true };

export type TextHit = {
  choice?: ChoiceHit;
  text: string;
  locate?: EditTarget;
  offset?: number;
  occurrence?: { index: number; total: number };
};
export type PagePicker = (picked: (hit: TextHit | null) => void, invalid: (message: string) => void) => () => void;

export type ResolvedHit = {
  index: number; start: number; end: number; locate?: EditTarget;
  merged?: Fragment; lastIndex?: number;
};

export function resolveTextHit(fragments: Fragment[], hit: TextHit, documentText?: string, choices?: SiteChoiceGroup[]): ResolvedHit | undefined {
  const { text, offset, occurrence, locate } = hit;
  // 即使标签在文中只出现一次，控件也不能退回文字替换。
  const choice = hit.choice;
  if (choice) {
    if ('unsupported' in choice) return;
    const group = choices?.find(g => g.first === choice.first && g.total === choice.total && g.type === choice.type
      && g.labels.length === choice.labels.length && g.labels.every((label, index) => label === choice.labels[index]));
    if (!group) return;
    const description = group.title + '（' + group.labels.length + ' 项）' + (group.type === 'radio' ? '单选' : '多选');
    return { index: group.first, start: 0, end: description.length, locate,
      merged: { offset: group.offset, text: description, choice: group } };
  }
  if (!text.trim()) return;
  if (offset != null && documentText != null && !documentText.startsWith(text, offset)) return;
  const matches: ResolvedHit[] = [];
  for (const [index, part] of fragments.entries()) {
    if (offset != null) {
      const start = offset - part.offset;
      if (start < 0) return;
      if (start >= part.text.length) continue;
      const end = start + text.length;
      if (part.text.startsWith(text, start)) return { index, start, end, locate };
      // 划词和点段共用这条路径。只有文档有可信的完整快照，不能靠拼接行猜测换行和空白。
      if (documentText == null || end <= part.text.length) return;
      let lastIndex = index;
      while (fragments[lastIndex + 1]?.offset < offset + text.length) lastIndex++;
      const last = fragments[lastIndex];
      if (last.offset + last.text.length < offset + text.length) return;
      const merged = { offset: part.offset, text: documentText.slice(part.offset, last.offset + last.text.length) };
      return { index, start, end, locate, merged, lastIndex };
    }
    let start = part.text.indexOf(text);
    while (start >= 0) {
      matches.push({ index, start, end: start + text.length, locate });
      if (matches.length > (occurrence?.total ?? 1)) return;
      start = part.text.indexOf(text, start + 1);
    }
  }
  if (matches.length === (occurrence?.total ?? 1)) return matches[occurrence?.index ?? 0];
}

/** 使用真实起点统计同文序号，包含「111」中相互重叠的两个「11」。 */
export function documentOccurrence(paper: HTMLElement, range: Range, text: string) {
  const before = range.cloneRange();
  before.selectNodeContents(paper);
  before.setEnd(range.startContainer, range.startOffset);
  const original = range.toString();
  const at = before.toString().length + Math.max(0, original.indexOf(text));
  const all = paper.textContent ?? '';
  let domOccurrenceIndex = 0, domOccurrenceTotal = 0;
  if (text) {
    for (let i = all.indexOf(text); i >= 0; i = all.indexOf(text, i + 1)) {
      if (i < at) domOccurrenceIndex++;
      domOccurrenceTotal++;
    }
  }
  return { domOccurrenceIndex, domOccurrenceTotal };
}

export function documentHit(paper: HTMLElement, range: Range, body: string, prefix: number): TextSelection | undefined {
  const selectedText = range.toString().trim();
  if (!paper.contains(range.commonAncestorContainer) || !selectedText || selectedText.length > 8000) return;
  const position = resolveSelectionRange(body, {
    selectedText, startOffset: -1, endOffset: -1, ...documentOccurrence(paper, range, selectedText),
  });
  if (!position || !isReplaceSafe(body, position)) return;
  const text = body.slice(position.start, position.end);
  return { text, offset: prefix + position.start, locate: () => {
    if (!paper.isConnected || !paper.contains(range.commonAncestorContainer) || range.toString().trim() !== selectedText) return null;
    const rect = range.getBoundingClientRect(), bounds = paper.getBoundingClientRect();
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom ? rect : null;
  } };
}

/** 保留定位用的副本。原生选区交给编辑器后，松手触发的延迟读取不能再打开划词浮条。 */
export function takeDocumentRange(paper: HTMLElement | null, expected?: string): Range | null {
  const selection = paper?.ownerDocument.getSelection();
  if (!paper || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!paper.contains(range.commonAncestorContainer)
    || (expected != null && range.toString().trim() !== expected.trim())) return null;
  const saved = range.cloneRange();
  selection.removeAllRanges();
  return saved;
}

export function documentPicker(entryId: string, body: string, prefix: number): PagePicker {
  return (picked, invalid) => {
    const paper = Array.from(document.querySelectorAll<HTMLElement>('[data-document-entry]'))
      .find(el => el.dataset.documentEntry === entryId && el.clientWidth > 0);
    if (!paper) {
      invalid('请先打开当前文档的正文。');
      return () => {};
    }
    paper.dataset.rewritePick = '';
    let hover: HTMLElement | undefined;
    const blockAt = (target: EventTarget | null) => {
      if (!(target instanceof Element) || target.closest('button, input, textarea, [contenteditable="true"]')) return;
      const block = target.closest<HTMLElement>('p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, figcaption');
      if (block && paper.contains(block) && block.textContent?.trim()) return block;
    };
    const highlight = (next?: HTMLElement) => {
      if (hover === next) return;
      hover?.removeAttribute('data-rewrite-hover');
      hover = next;
      if (hover) hover.dataset.rewriteHover = '';
    };
    const move = (e: PointerEvent) => highlight(blockAt(e.target));
    const leave = () => highlight();
    const choose = (event: MouseEvent) => {
      const block = blockAt(event.target);
      const range = takeDocumentRange(paper);
      if (!block && !range) return;
      event.preventDefault();
      event.stopPropagation();
      const target = range ?? document.createRange();
      if (!range && block) target.selectNodeContents(block);
      const hit = documentHit(paper, target, body, prefix);
      if (!hit) { invalid('无法确认这处原文。请重新划选一段连续的文字。'); return; }
      cleanup();
      picked(hit);
    };
    // 只在显式开启后接管正文。原生拖选、滚动与移动端长按保留给浏览器。
    const cleanup = () => {
      highlight();
      paper.removeAttribute('data-rewrite-pick');
      paper.removeEventListener('pointermove', move);
      paper.removeEventListener('pointerleave', leave);
      paper.removeEventListener('click', choose, true);
    };
    paper.addEventListener('pointermove', move);
    paper.addEventListener('pointerleave', leave);
    paper.addEventListener('click', choose, true);
    return cleanup;
  };
}
