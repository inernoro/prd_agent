import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { annotationPreviewText } from './annotationPreviewText';

type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

function limitPreview(limit: number) {
  return (tree: { children: MarkdownNode[] }) => {
    let remaining = limit;
    function trim(children: MarkdownNode[]) {
      for (const [index, node] of children.entries()) {
        if ((node.type === 'text' || node.type === 'raw') && node.value) {
          if (node.value.length > remaining) {
            node.value = annotationPreviewText(node.value, remaining);
            children.length = index + 1;
            return true;
          }
          remaining -= node.value.length;
        }
        if (node.children && trim(node.children)) {
          children.length = index + 1;
          return true;
        }
      }
      return false;
    }
    // Limit the rendered text so an excerpt can end inside a Markdown element.
    trim(tree.children);
  };
}

const remarkPlugins = [remarkGfm, remarkBreaks];
const inlineElements = ['strong', 'em', 'del', 'code'];
const components: Components = {
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
    : <>{children}</>,
  img: ({ src, alt }) => src
    ? <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />
    : <>{alt}</>,
  table: ({ children }) => <div className="hosted-comment-table"><table>{children}</table></div>,
};

export const HostedCommentMarkdown = memo(function HostedCommentMarkdown({ content, className, previewLength, inline = false }: {
  content: string;
  className?: string;
  previewLength?: number;
  inline?: boolean;
}) {
  const Wrapper = inline ? 'span' : 'div';
  return <Wrapper className={className ? `hosted-comment-markdown ${className}` : 'hosted-comment-markdown'}>
    <ReactMarkdown remarkPlugins={remarkPlugins}
      rehypePlugins={previewLength !== undefined && content.length > previewLength ? [[limitPreview, previewLength]] : undefined}
      allowedElements={inline ? inlineElements : undefined} unwrapDisallowed={inline} components={components}>
      {content}
    </ReactMarkdown>
  </Wrapper>;
});
