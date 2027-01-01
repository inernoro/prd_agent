import type { Components, ExtraProps } from 'react-markdown';
import { StreamingText, type StreamingMode } from './StreamingText';

type Element = NonNullable<ExtraProps['node']>;
type Tree = { children: Element['children'] };

/** Markdown 的文本节点接入现有 StreamingText，父级合并到达的短句，子节点只做显现。
 * 在 sanitize 之后运行；只构造受控 span，不开启模型输出的 raw HTML。
 * 调用方须保持 components 的身份稳定，否则每个 chunk 都会重播旧文字动画。
 */
export function rehypeStreamingText({ streaming = false, cursor = false }: { streaming?: boolean; cursor?: boolean } = {}) {
  return (tree: Tree) => {
    if (!streaming) return;
    const walk = (parent: Tree | Element) => {
      parent.children = parent.children.map((child): Element['children'][number] => {
        if (child.type === 'text' && child.value.trim()) {
          return { type: 'element', tagName: 'span', properties: { dataStreamingText: true }, children: [child] };
        }
        if (child.type === 'element' && !['pre', 'code', 'kbd', 'sup'].includes(child.tagName)
          && child.properties.dataFootnotes === undefined
          && !String(child.properties.className ?? '').includes('katex')) walk(child);
        return child;
      });
    };
    walk(tree);
    if (!cursor) return;
    const caret: Element = { type: 'element', tagName: 'span', properties: { dataStreamingCursor: true }, children: [] };
    // 沿最后一个块找到正文行尾；停在代码块时放在代码之后，不能回退到前文。
    let target: Tree | Element = tree;
    const containers = ['p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'table', 'thead', 'tbody', 'tr'];
    while (true) {
      const last = target.children.filter((child) => child.type !== 'text' || child.value.trim()).at(-1);
      if (last?.type !== 'element' || !containers.includes(last.tagName)) break;
      target = last;
    }
    target.children.push('type' in target && target.type === 'element'
      ? caret
      : { type: 'element', tagName: 'p', properties: {}, children: [caret] });
  };
}

/** 在模块级选择动效。组件身份稳定，追加内容时能保留已经读过的字。 */
export function createStreamingMarkdownSpan(mode: StreamingMode): Components['span'] {
  return function StreamingSpan({ node, children, ...props }) {
    if (node?.properties.dataStreamingCursor !== undefined) return <StreamingText text="" mode={mode} streaming paced cursor />;
    if (node?.properties.dataStreamingText !== undefined) {
      const text = node.children.map((child) => child.type === 'text' ? child.value : '').join('');
      return <StreamingText text={text} mode={mode} streaming paced cursor={false} animateTailChars={320} />;
    }
    return <span {...props}>{children}</span>;
  };
}

export const StreamingMarkdownSpan = createStreamingMarkdownSpan('phrase');
