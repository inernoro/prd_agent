import ReactMarkdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { remarkLooseStrong } from '@/components/streaming/remarkLooseStrong';

export function AskCitationExcerpt({ text, expanded = true }: { text: string; expanded?: boolean }) {
  // ReactMarkdown 将原始 HTML 当作文本输出，保留原文里的泛型和标签示例。
  return <ReactMarkdown disallowedElements={['section', 'sup']} remarkPlugins={[remarkGfm, remarkBreaks, remarkLooseStrong]} components={{
    a: ({ href, children }) => href && !href.startsWith('#')
      ? <a href={href} target="_blank" rel="noopener noreferrer" tabIndex={expanded ? undefined : -1}>{children}</a> : <>{children}</>,
    img: ({ alt }) => alt ? <span>{alt}</span> : null,
    table: ({ children }) => <div className="ask-citation-table"><table>{children}</table></div>,
  }}>{text}</ReactMarkdown>;
}
