import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { marked } from 'marked';

type Element = DefaultTreeAdapterMap['element'];
const hasSource = (el: Element) => el.attrs.some(({ name, value }) => name === 'src' && value.trim());
export const mayContainVideo = (content: string) => /<video[\s/>]/i.test(content);

/** 只识别正文中的播放器，忽略脚本、注释、示例文本和单独的海报。 */
export function reportHasVideo(content: string, format: 'html' | 'md' = 'html'): boolean {
  if (!mayContainVideo(content)) return false;

  // 与阅读页一样先渲染 Markdown。代码围栏和行内代码中的标签是示例。
  const html = format === 'md' ? marked.parse(content, { async: false, gfm: true }) : content;
  const pending = parseFragment(html).childNodes;
  while (pending.length) {
    const node = pending.pop()!;
    if (!('tagName' in node)) continue;
    if (node.tagName === 'video' && (hasSource(node) || node.childNodes.some(
      child => 'tagName' in child && child.tagName === 'source' && hasSource(child),
    ))) return true;
    for (const child of node.childNodes) pending.push(child);
  }
  return false;
}
