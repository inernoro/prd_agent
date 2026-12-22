import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';

type Element = DefaultTreeAdapterMap['element'];
const hasSource = (el: Element) => el.attrs.some(({ name, value }) => name === 'src' && value.trim());

/** 只识别正文中的播放器，忽略脚本、注释、示例文本和单独的海报。 */
export function reportHasVideo(content: string): boolean {
  if (!/<video[\s/>]/i.test(content)) return false;

  const pending = parseFragment(content).childNodes;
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
