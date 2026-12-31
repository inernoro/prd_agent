import { useLayoutEffect, useRef } from 'react';
import { useReadableStream } from '@/components/streaming/useReadableStream';
import { StreamingText } from '@/components/streaming/StreamingText';
import { RotateCcw, Square } from 'lucide-react';
import { askStreamingText } from './askStreamingText';
import { AskMarkdown } from './AskMarkdown';
import { AskAnswerFooter } from './AskAnswerFooter';
import { AskRefusalCard, type AskRefusalKey } from './askRefusal';
import type { AskMessage } from './askTypes';
import './askThread.css';

export function AskQuestion({ content, skill }: { content: string; skill?: string }) {
  return <div className="ask-question">
    <div>
      {skill && <div className="text-xs text-token-secondary">@{skill}</div>}
      {content}
    </div>
  </div>;
}

export function AskAnswer({ message, title, children }: {
  message: AskMessage;
  title?: string;
  children?: React.ReactNode;
}) {
  const visible = useReadableStream(message.content, !!message.streaming);
  return <div className="ask-answer">
    {message.thinking && <AskThinking text={message.thinking} streaming={!!message.streaming && !message.content} />}
    <StreamingText
      text={message.streaming ? askStreamingText(visible) : visible}
      streaming={!!message.streaming}
      markdown paced
      cursor={false}
      renderMarkdown={content => <AskMarkdown content={content} sourceTitle={title} streaming={!!message.streaming} />}
    />
    {children}
  </div>;
}

interface Props {
  renderMessage?: (index: number) => React.ReactNode;
  intro?: React.ReactNode;
  afterMessages?: React.ReactNode;
  hideActions?: boolean;
  editing?: boolean;
  scrollRef?: React.RefObject<HTMLDivElement>;
  messages: AskMessage[];
  onRate?: (answerId: string, rating: number) => Promise<void>;
  /** 一条都还没问时的开场白；空则用站点标题兜底 */
  welcome?: string | null;
  title: string;
  /** 开场问题。起手长条已经把它们浮在上方时传空数组——同一批问题铺两遍是噪音 */
  openingQuestions: string[];
  onPick: (question: string) => void;
  refusal: AskRefusalKey | null;
  /** 后端这次给的原话（带真实数字），只在它确实对应当前这一档时才传进来 */
  refusalServerMessage?: string | null;
  onLogin: () => void;
  onRetry: () => void;
  isBusy: boolean;
  phaseMessage: string;
  elapsedSeconds: number;
  onCancel?: () => void;
  stopInComposer?: boolean;
  /** 起手态（长条）下不渲染开场白那段引导——长条自己已经写了「只依据本页正文」 */
  hideIntro?: boolean;
}

const THREAD_PADDING = 14;

// 贴底时，若上一问只差半行就能看全，用末尾留白补齐。
// 只在屏幕上沿穿过文字时调整，不能把回答末尾或操作按钮推到输入区下面。
function followLatest(view: HTMLDivElement, question: HTMLDivElement | null) {
  const previous = parseFloat(view.style.paddingBottom) || THREAD_PADDING;
  const end = view.scrollHeight - view.clientHeight + THREAD_PADDING - previous;
  let padding = THREAD_PADDING;
  if (question && end > 0) {
    const edge = view.getBoundingClientRect().top + end - view.scrollTop;
    const box = question.getBoundingClientRect();
    if (box.top < edge && box.bottom > edge) {
      const range = document.createRange();
      range.selectNodeContents(question);
      for (const line of range.getClientRects()) {
        // 跳过整块气泡和技能标签的容器，只对齐文字行。
        if (line.height > 2 * THREAD_PADDING || line.top >= edge || line.bottom <= edge) continue;
        const hidden = edge - line.top;
        const visible = line.bottom - edge;
        padding += hidden <= visible ? -Math.ceil(hidden) - 1 : Math.ceil(visible) + 1;
        break;
      }
    }
  }
  if (padding !== previous) view.style.paddingBottom = Math.max(2, padding) + 'px';
  view.scrollTop = view.scrollHeight;
}

/**
 * 对话流本体：开场白、开场问题、拒绝卡、消息、等待态。
 *
 * 从 AskPanel 里抽出来，是因为它现在有两个宿主——嵌在预览弹窗右侧的面板，
 * 和访客页那个会形变的浮层坞。抄两份的下场在 predicate-and-wiring-discipline
 * 形状 3 里写着：同一个渲染分裂成两份，改一处忘一处。
 *
 * 滚动容器由本组件持有：贴底逻辑（有新内容就贴住底部，用户正在往上翻时不抢）
 * 和消息列表是同一件事，拆开两边都要重写一遍。
 */
export default function AskThread({
  messages, welcome, title, openingQuestions, onPick, onRate,
  refusal, refusalServerMessage, onLogin, onRetry,
  isBusy, phaseMessage, elapsedSeconds, onCancel, stopInComposer, hideIntro, intro, renderMessage, afterMessages, hideActions, scrollRef, editing,
}: Props) {
  const localRef = useRef<HTMLDivElement>(null);
  const innerRef = scrollRef ?? localRef;

  const followsBottom = useRef(true);
  const hasMessages = messages.length > 0;
  const lastQuestion = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const latest = messages.at(-1);
  const turn = latest?.role === 'user' ? latest.id : messages.at(-2)?.id;
  const previousTurn = useRef(turn);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el || !hasMessages || typeof ResizeObserver === 'undefined') return;
    // 换行、收放键盘只改变可读高度，不要把正在看的最后一句推到输入框背后。
    const observer = new ResizeObserver(() => {
      if (followsBottom.current) followLatest(el, lastQuestion.current);
    });
    // 贴底时会改变 paddingBottom，对齐被上沿截断的提问。监听外框，避免把这次内边距变化再次当成视口改变。
    observer.observe(el, { box: 'border-box' });
    // 一批文字可能在两个网络分块之间显示，容器高度不变时也要跟随正文增长。
    if (transcript.current) observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [hasMessages, innerRef]);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    // 在 DOM 增长前记录用户是否贴底，避免完成区突然增高后误判为用户正在上翻。
    if (previousTurn.current !== turn || !hasMessages) followsBottom.current = true;
    previousTurn.current = turn;
    if (hasMessages && followsBottom.current) followLatest(el, lastQuestion.current);
  }, [messages, openingQuestions, isBusy, innerRef, editing, turn, hasMessages]);

  const editingEmpty = editing && messages.length === 0;
  const empty = !editing && messages.length === 0;
  const showOpening = empty && openingQuestions.length > 0 && !refusal;
  const completedAnswer = !isBusy && latest?.role === 'assistant'
    && !latest.streaming && !latest.error && !latest.stopped && latest.content.trim() ? latest : null;

  return (
    <div
      ref={innerRef}
      data-edit-empty={editingEmpty || undefined}
      onScroll={(event) => {
        const el = event.currentTarget;
        followsBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      }}
      style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: THREAD_PADDING, display: editingEmpty ? 'none' : 'flex', flexDirection: 'column' }}
    >
      {empty && intro}
      {empty && !intro && !hideIntro && (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
          {welcome?.trim() || `关于「${title}」，有什么想了解的？`}
        </div>
      )}

      {showOpening && (
        <div style={{ marginTop: hideIntro ? 0 : 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {openingQuestions.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => onPick(q)}
              style={{
                textAlign: 'left', padding: '9px 12px', borderRadius: 'var(--radius-control)',
                background: 'var(--nested-block-bg)', minHeight: 44,
                color: 'var(--text-primary)', fontSize: 14, cursor: 'pointer', lineHeight: 1.5,
              }}
            >
              {q}
            </button>
          ))}
        </div>
      )}

      {!editing && refusal && (
        <AskRefusalCard
          refusal={refusal}
          serverMessage={refusalServerMessage}
          onLogin={onLogin}
          onRetry={onRetry}
        />
      )}

      <div style={{ flexShrink: 0 }} ref={transcript}>
      {messages.map((m, index) => (
        // id 给历史面板做锚点：点一条历史要能滚回那一轮，而不是只把面板关掉
        <div key={m.id} id={`ask-msg-${m.id}`} ref={m.role === 'user' && m.id === turn ? lastQuestion : undefined}
          style={{ marginTop: 16 }}>
          {renderMessage ? renderMessage(index) : m.role === 'user' ? (
            <AskQuestion content={m.content} skill={m.skill?.label} />
          ) : (
            <AskAnswer message={m} title={title}>
              {m.error && <div className="ask-response-error">
                <span role="alert">{m.error}</span>
                {!editing && m === latest && m.retryable && !refusal && !isBusy &&
                  <button type="button" onClick={onRetry}><RotateCcw size={13} aria-hidden="true" />重试回答</button>}
              </div>}
            </AskAnswer>
          )}
          {m.stopped && <div className="ask-response-stopped">
            <span role="status">已停止</span>
            {/* 独立历史浮窗没有草稿恢复。共享提问框由原来的发送键负责重发。 */}
            {onCancel && !editing && m === latest && m.retryable && !refusal && !isBusy &&
              <button type="button" onClick={onRetry}><RotateCcw size={13} aria-hidden="true" />重新回答</button>}
          </div>}
        </div>
      ))}
      </div>

      {isBusy && <div role="status" aria-live="polite"
        style={{ marginTop: 10, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)', fontSize: 12 }}>
        <span>{phaseMessage || '正在思考…'}{elapsedSeconds > 0 ? ` · 已等待 ${elapsedSeconds} 秒` : ''}</span>
        {!stopInComposer && onCancel && <button type="button" onClick={onCancel} aria-label="停止回答"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minHeight: 28, marginLeft: 'auto' }}>
          <Square size={10} fill="currentColor" />停止
        </button>}
      </div>}
      {!editing && afterMessages}
      {!editing && !hideActions && completedAnswer && <AskAnswerFooter key={completedAnswer.id} answer={completedAnswer}
        messages={messages} blocked={!!refusal} onAsk={onPick} onRate={onRate} />}
    </div>
  );
}

export function AskThinking({ text, streaming }: { text: string; streaming: boolean }) {
  const visible = useReadableStream(text, streaming);
  const windowRef = useRef<HTMLDivElement>(null);
  const followsEnd = useRef(true);
  useLayoutEffect(() => {
    const element = windowRef.current;
    if (element && followsEnd.current) element.scrollTop = element.scrollHeight;
  }, [visible]);

  return <details className="ask-thinking" open>
    <summary>模型思考</summary>
    <div className="ask-thinking-scroll" role="region" aria-label="模型思考内容" tabIndex={0} ref={windowRef}
      onScroll={({ currentTarget }) => {
        followsEnd.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 24;
      }}>
      <StreamingText text={visible} paced streaming={streaming} cursor={false} />
    </div>
  </details>;
}
