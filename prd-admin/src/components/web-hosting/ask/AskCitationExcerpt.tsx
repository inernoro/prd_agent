import ReactMarkdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { remarkLooseStrong } from '@/components/streaming/remarkLooseStrong';

export function AskCitationExcerpt({ text, expanded = true }: { text: string; expanded?: boolean }) {
  return <ReactMarkdown skipHtml disallowedElements={['section', 'sup']} remarkPlugins={[remarkGfm, remarkBreaks, remarkLooseStrong]} components={{
    a: ({ href, children }) => href && !href.startsWith('#')
      ? <a href={href} target="_blank" rel="noopener noreferrer" tabIndex={expanded ? undefined : -1}>{children}</a> : <>{children}</>,
    img: ({ alt }) => alt ? <span>{alt}</span> : null,
    table: ({ children }) => <div className="ask-citation-table"><table>{children}</table></div>,
  }}>{text}</ReactMarkdown>;
}
