import { memo } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { annotationPreviewText } from './annotationPreviewText';

type MarkdownNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { alt?: string };
  children?: MarkdownNode[];
};

const inlineElements = new Set(['strong', 'em', 'del', 'code']);
const blockElements = /^(?:blockquote|h[1-6]|li|p|pre|td|th|tr)$/;

function inlinePreview() {
  return (tree: { children: MarkdownNode[] }) => {
    let hasText = false;
    let spacePending = false;

    function textNodes(value: string, type = 'text'): MarkdownNode[] {
      const text = value.replace(/\s+/g, ' ').trim();
      if (!text) {
        spacePending ||= value.length > 0;
        return [];
      }
      const needsSpace = hasText && (spacePending || /^\s/.test(value));
      hasText = true;
      spacePending = /\s$/.test(value);
      return needsSpace ? [{ type: 'text', value: ' ' }, { type, value: text }] : [{ type, value: text }];
    }

    function flatten(node: MarkdownNode): MarkdownNode[] {
      if (node.type === 'text' || node.type === 'raw') return textNodes(node.value ?? '', node.type);
      const tag = node.tagName ?? '';
      if (tag === 'br' || tag === 'hr') {
        spacePending = true;
        return [];
      }
      if (tag === 'img') return textNodes(` ${node.properties?.alt?.trim() || '图片'} `);

      const block = blockElements.test(tag);
      if (block) spacePending = true;
      const children = (node.children ?? []).flatMap(flatten);
      if (block) spacePending = true;
      if (!inlineElements.has(tag) || !children.length) return children;
      // Keep the separator outside emphasis or code styling.
      const [first, ...rest] = children;
      return first.type === 'text' && first.value === ' '
        ? [first, { ...node, children: rest }]
        : [{ ...node, children }];
    }

    tree.children = tree.children.flatMap(flatten);
  };
}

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
  const limited = previewLength !== undefined && content.length > previewLength;
  const rehypePlugins: NonNullable<Options['rehypePlugins']> = inline ? [inlinePreview] : [];
  if (limited) rehypePlugins.push([limitPreview, previewLength]);
  return <Wrapper className={className ? `hosted-comment-markdown ${className}` : 'hosted-comment-markdown'}>
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
      {content}
    </ReactMarkdown>
  </Wrapper>;
});
