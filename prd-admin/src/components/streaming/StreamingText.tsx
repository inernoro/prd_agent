import { Fragment, memo, useEffect, useRef, type ReactNode } from 'react';
import { MapCursor } from './MapCursor';
import { closeOpenMarkdown, MARKDOWN_STREAM_CARET } from './streamingMarkdown';
import { useReadableStream } from './useReadableStream';
import './streaming.css';

export type StreamingMode = 'phrase' | 'blur' | 'wordFade' | 'typewriter' | 'rise';

export interface StreamingTextProps {
  /** 始终传累计全文。历史和终态直接展示，只有新到达的短句渐显。 */
  text: string;
  streaming?: boolean;
  mode?: StreamingMode;
  markdown?: boolean;
  renderMarkdown?: (content: string) => ReactNode;
  /** 仅显式指定的预览显示光标，避免把闪烁字符写进答案、复制内容或代码块。 */
  cursor?: boolean;
  cursorContent?: 'map' | 'bar' | 'dot' | ReactNode;
  /** 进度卡可只保留尾部。普通长答案只限制动效范围，不截断全文。 */
  maxTailChars?: number;
  animateTailChars?: number;
  block?: boolean;
  className?: string;
  /** Markdown 子节点、先过滤引用的阅读器，其父级已经按短句合并过增量。 */
  paced?: boolean;
}

function renderCursor(content: StreamingTextProps['cursorContent']) {
  if (content === 'bar' || content === 'dot') {
    return <span className={`streaming-text-caret streaming-text-caret--${content}`} aria-hidden />;
  }
  return <span className="streaming-text-caret streaming-text-caret--custom" aria-hidden>
    {content === 'map' || content == null ? <MapCursor /> : content}
  </span>;
}

function lines(text: string) {
  if (!text.includes('\n')) return text;
  return text.split('\n').map((line, i) => <Fragment key={i}>{i > 0 && <br />}{line}</Fragment>);
}

function safeStart(text: string, index: number) {
  return index > 0 && /[\uDC00-\uDFFF]/.test(text[index]) ? index - 1 : Math.max(0, index);
}

type Snapshot = { text: string; starts: number[] };

/** 记录已提交的短句起点，不随 SSE 包边界重新分词。稳定前缀保持一个文本节点。 */
function Phrases({ text, limit, tail }: { text: string; limit?: number; tail: number }) {
  const last = useRef<Snapshot>({ text: '', starts: [] });
  const from = safeStart(text, limit ? text.length - limit : 0);
  const lower = Math.max(from, safeStart(text, text.length - tail));
  const prev = last.current;
  const append = text.startsWith(prev.text);
  let starts = append ? prev.starts.filter(pos => pos >= lower) : [];
  if (text && (!append || text.length > prev.text.length)) {
    const pos = Math.max(lower, append ? prev.text.length : 0);
    if (pos < text.length) starts.push(pos);
  }
  if (starts.length > 64) starts = starts.slice(-64);
  useEffect(() => { last.current = { text, starts }; });
  return <>
    {from > 0 && '…'}
    {lines(text.slice(from, starts[0] ?? text.length))}
    {starts.map((start, i) => <span key={start} className="streaming-u">{lines(text.slice(start, starts[i + 1]))}</span>)}
  </>;
}

export const StreamingText = memo(function StreamingText({
  text, streaming = false, mode = 'phrase', markdown, renderMarkdown, cursor, cursorContent, paced,
  maxTailChars, animateTailChars = 640, block, className,
}: StreamingTextProps) {
  const visible = useReadableStream(text || '', streaming && !paced);
  const showCursor = cursor ?? (streaming && cursorContent != null);
  if (markdown && renderMarkdown) {
    const source = streaming ? closeOpenMarkdown(visible) + (showCursor ? MARKDOWN_STREAM_CARET : '') : visible;
    return <div className={className}>{renderMarkdown(source)}</div>;
  }
  const from = safeStart(visible, maxTailChars ? visible.length - maxTailChars : 0);
  return <span className={`streaming-text streaming-text--${mode} ${block ? 'streaming-text--block' : ''} ${className ?? ''}`.trim()}>
    {streaming
      ? <Phrases text={visible} limit={maxTailChars} tail={animateTailChars} />
      : lines((from ? '…' : '') + visible.slice(from))}
    {showCursor && renderCursor(cursorContent)}
  </span>;
});
