import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '@/components/markdown/Markdown';
import markdownTableStyles from '@/components/markdown/markdownTable.css?inline';
import { remarkLooseStrong } from '@/components/streaming/remarkLooseStrong';
import { sanitizeFileBaseName, saveBlobAsFile } from '../sourceDownload';
import { namespaceAskCitations } from './askAnswerText';
import { AskCitationExcerpt } from './AskCitationExcerpt';
import { excerptText } from './citationNodes';
import { askStreamingText } from './askStreamingText';
import { questionText, type AskMessage } from './askTypes';

export type AskExportFormat = 'html' | 'md';

const transcriptStyles = `
  :root {
    color-scheme: light dark;
    --paper: Canvas;
    --ink: CanvasText;
    --page: color-mix(in srgb, var(--paper) 96%, var(--ink));
    --muted: color-mix(in srgb, var(--paper) 35%, var(--ink));
    --line: color-mix(in srgb, var(--paper) 86%, var(--ink));
    --link: light-dark(#91432e, #f3ac93);
    --question: color-mix(in srgb, var(--paper) 86%, var(--link));
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink);
    font: 16px/1.7 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 840px; margin: 0 auto; padding: clamp(20px, 6vw, 64px) clamp(16px, 5vw, 40px); }
  header { border-bottom: 1px solid var(--line); padding-bottom: 20px; margin-bottom: 28px; }
  header p { margin: 0; color: var(--muted); font-size: 14px; }
  h1 { margin: 4px 0 0; font-size: clamp(24px, 5vw, 38px); line-height: 1.25; overflow-wrap: anywhere; }
  .chat-message { width: fit-content; max-width: min(100%, 680px); margin: 0 0 24px; min-width: 0; }
  .chat-message.user { margin-inline-start: auto; max-width: 90%; }
  .speaker { display: block; margin: 0 0 6px; color: var(--muted); font-size: 13px; font-weight: 650; }
  .user .speaker { text-align: end; }
  .bubble { min-width: 0; overflow-wrap: anywhere; padding: 14px 18px; background: var(--paper);
    border: 1px solid var(--line); border-radius: 4px 16px 16px 16px; }
  .user .bubble { background: var(--question); white-space: pre-wrap; border-radius: 16px 4px 16px 16px; }
  .bubble > :first-child { margin-top: 0; }
  .bubble > :last-child { margin-bottom: 0; }
  .bubble :is(h1, h2, h3, h4, h5, h6) { margin: .7em 0 .35em; font-size: 1.12em; }
  .bubble :is(p, ul, ol, pre, blockquote) { margin: .55em 0; }
  .bubble :is(ol, ul) { padding-inline-start: 1.5em; }
  a { color: var(--link); }
  blockquote { padding-inline-start: 12px; border-inline-start: 2px solid var(--line); color: var(--muted); }
  pre { padding: 12px; background: var(--page); border-radius: 8px; overflow-x: auto; }
  code { font-family: ui-monospace, monospace; font-size: .9em; }
  details { padding-top: 8px; margin-top: 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: .87em; }
  summary { cursor: pointer; width: fit-content; }
  details li + li { margin-top: .7em; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

function exportAnswerText(message: AskMessage) {
  return message.streaming || message.error || message.stopped ? askStreamingText(message.content) : message.content;
}

export function formatAskChat(title: string, messages: AskMessage[], format: AskExportFormat): string {
  const pageTitle = title.trim() || '网页托管';
  const transcript = messages.map(message => message.role === 'user' && message.skill
    ? { ...message, content: questionText(message.content, message.skill) } : message)
    .filter(message => message.content.trim());
  if (format === 'md') {
    const heading = pageTitle.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>#]/g, '\\$&');
    const turns = transcript.map((message, index) => {
      if (message.role === 'user') return `## 我\n\n${message.content}`;
      const speaker = message.stopped ? 'AI 助手（已停止）' : message.error ? 'AI 助手（回答未完成）' : 'AI 助手';
      return `## ${speaker}\n\n${namespaceAskCitations(exportAnswerText(message), index + 1)}`;
    });
    return [`# ${heading} · 聊天记录`, ...turns].join('\n\n') + '\n';
  }

  return '<!DOCTYPE html>\n' + renderToStaticMarkup(<html lang="zh-CN">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta httpEquiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" />
      <title>{`${pageTitle} · 聊天记录`}</title>
      {/* Keep the bundled CSS literal in this raw-text element, including the `>` combinators. */}
      <style dangerouslySetInnerHTML={{ __html: transcriptStyles + markdownTableStyles }} />
    </head>
    <body><main>
      <header><p>向我提问 · 聊天记录</p><h1>{pageTitle}</h1></header>
      {transcript.map((message, index) => {
        const isQuestion = message.role === 'user';
        return <article className={`chat-message ${message.role}`} key={message.id}>
          <div className="speaker">{isQuestion ? '我' : message.stopped ? 'AI 助手 · 已停止' : message.error ? 'AI 助手 · 回答未完成' : 'AI 助手'}</div>
          <div className="bubble">{isQuestion ? message.content : <ExportAnswer content={exportAnswerText(message)} prefix={`answer-${index + 1}-`} />}</div>
        </article>;
      })}
    </main></body>
  </html>);
}

function ExportAnswer({ content, prefix }: { content: string; prefix: string }) {
  return <Markdown remarkPlugins={[remarkLooseStrong]}
    remarkRehypeOptions={{ clobberPrefix: prefix, footnoteLabel: '引用原文', footnoteBackLabel: '返回正文' }}
    components={{
      section: ({ children, node }) => node?.properties.dataFootnotes !== undefined
        ? <details><summary>引用原文</summary>{children}</details> : <section>{children}</section>,
      h2: ({ id, children }) => id === 'footnote-label'
        ? <h2 id={`${prefix}footnote-label`} className="sr-only">{children}</h2> : <h2>{children}</h2>,
      li: ({ id, node, children }) => <li id={id}>{id?.startsWith(`${prefix}fn-`) && node
        ? <AskCitationExcerpt text={excerptText(node).trim()} /> : children}</li>,
      a: ({ href, id, node, children }) => <a href={href} id={id}
        aria-describedby={node?.properties.dataFootnoteRef !== undefined ? `${prefix}footnote-label` : undefined}>{children}</a>,
      img: ({ alt }) => alt ? <span>{alt}</span> : null,
    }}>{content}</Markdown>;
}

export function downloadAskChat(title: string, messages: AskMessage[], format: AskExportFormat) {
  const mime = format === 'html' ? 'text/html' : 'text/markdown';
  const blob = new Blob([formatAskChat(title, messages, format)], { type: `${mime};charset=utf-8` });
  saveBlobAsFile(blob, `${sanitizeFileBaseName(title, '网页托管')}-聊天记录.${format}`);
}
