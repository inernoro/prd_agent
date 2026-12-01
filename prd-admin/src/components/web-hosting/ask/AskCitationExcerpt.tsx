import ReactMarkdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { remarkLooseStrong } from '@/components/streaming/remarkLooseStrong';

interface ExcerptNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: ExcerptNode[];
  value?: string;
}

function remarkLiteralExcerptFootnotes() {
  return (tree: ExcerptNode, file: { value: string | Uint8Array }) => {
    const source = String(file.value);
    const keepLiteral = (node: ExcerptNode): ExcerptNode => {
      if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start !== undefined && end !== undefined) {
          const text = { type: 'text', value: source.slice(start, end) };
          return node.type === 'footnoteDefinition' ? { type: 'paragraph', children: [text] } : text;
        }
      }
      if (node.children) node.children = node.children.map(keepLiteral);
      return node;
    };
    keepLiteral(tree);
  };
}

export function AskCitationExcerpt({ text, expanded = true }: { text: string; expanded?: boolean }) {
  // ReactMarkdown 将原始 HTML 当作文本输出，保留原文里的泛型和标签示例。
  // 原文自己的脚注只作为引文内容，保留标记与定义，避免生成答复内的第二套链接。
  return <ReactMarkdown remarkPlugins={[remarkGfm, remarkLiteralExcerptFootnotes, remarkBreaks, remarkLooseStrong]} components={{
    a: ({ href, children }) => href && !href.startsWith('#')
      ? <a href={href} target="_blank" rel="noopener noreferrer" tabIndex={expanded ? undefined : -1}>{children}</a> : <>{children}</>,
    img: ({ alt }) => alt ? <span>{alt}</span> : null,
    table: ({ children }) => <div className="ask-citation-table"><table>{children}</table></div>,
  }}>{text}</ReactMarkdown>;
}
