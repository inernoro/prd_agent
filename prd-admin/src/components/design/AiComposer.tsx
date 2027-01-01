import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject, type TextareaHTMLAttributes } from 'react';
import { Send, Square } from 'lucide-react';
import { useImeSubmit } from '@/hooks/useImeSubmit';
import { MapSpinner } from '@/components/ui/VideoLoader';
import './aiComposer.css';

const useFieldLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function fitComposerHeight(el: HTMLTextAreaElement, manuscript = false) {
  const y = el.scrollTop;
  el.style.height = 'auto';
  // 稿件的上下限由容器宽度和视口决定，交给 .ai-manuscript 的 min/max-height。
  const measured = el.value ? el.scrollHeight : 44;
  el.style.height = (manuscript ? measured : Math.max(44, Math.min(measured, 116))) + 'px';
  el.scrollTop = y;
}

type SubmitProps = {
  onSubmit: () => void;
  disabled?: boolean;
  busy?: boolean;
  /** 只传真实的中止操作。不可取消的提交阶段显示进度，不能让人误以为已停止后台任务。 */
  onStop?: () => void;
  stopPending?: boolean;
  busyLabel?: string;
  stopLabel?: string;
  sendLabel?: string;
  /** “生成视频”等需要明确结果的操作可以在图标旁保留动词。 */
  showLabel?: boolean;
  title?: string;
  testId?: string;
  /** 教程需定位可操作的原生控件，不能指向包含了其他工具的外框。 */
  tour?: { inputTourId?: string; submitTourId?: string };
  /** 保留现有表单的原生提交语义、辅助说明、业务定位标记。 */
  submitProps?: { type?: 'submit' | 'button'; 'aria-describedby'?: string; [key: `data-${string}`]: string | undefined };
};

/** 文字和富文本编辑器共用同一颗按钮。切换状态时保留 DOM、焦点、尺寸与落点。 */
export function AiSubmitButton({ onSubmit, disabled, busy, onStop, stopPending, busyLabel = '正在处理', stopLabel = '停止回答',
  sendLabel = '发送', showLabel, title, testId, tour, submitProps }: SubmitProps) {
  const canStop = busy && onStop;
  const waiting = busy && (!canStop || stopPending);
  const caption = waiting ? (stopPending ? '正在停止' : busyLabel) : canStop ? stopLabel : sendLabel;
  return <button data-tour-id={tour?.submitTourId} {...submitProps} type={busy ? 'button' : submitProps?.type ?? 'button'} className="ai-submit" data-testid={testId} data-wide={showLabel || undefined}
    data-verbose={(showLabel && Math.max(sendLabel.length, stopLabel.length, busyLabel.length) > 4) || undefined}
    disabled={!!waiting || (!canStop && disabled)} aria-label={caption} title={(!busy && title) || caption}
    onPointerDown={e => {
      // 点击发送不让软键盘先收起，Tab 和键盘激活不受影响。
      if (e.button === 0 && e.currentTarget.closest('.ai-composer')?.contains(document.activeElement)) e.preventDefault();
    }}
    onKeyDown={e => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); }}
    onClick={e => {
      if (e.detail > 1) { e.preventDefault(); return; }
      if (canStop) canStop();
      else if (submitProps?.type !== 'submit') onSubmit();
    }}>
    <span className="ai-submit-face">
      {waiting ? <MapSpinner size={15} decorative /> : canStop ? <Square size={14} fill="currentColor" /> : <Send size={17} />}
      {showLabel && <span>{caption}</span>}
    </span>
  </button>;
}

type FrameProps = SubmitProps & {
  context?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
  hideSend?: boolean;
};

/** 富文本、图片引用等结构化编辑器共享外框和操作按钮，不反复序列化编辑器内部选区。 */
export function AiComposerFrame({ children, context, leading, trailing, className, hideSend, ...action }: FrameProps & {
  children: ReactNode;
}) {
  return <div className={`ai-composer ${className ?? ''}`.trim()} data-manual={hideSend || undefined}>
    {context}
    <div className="ai-composer-line">
      {leading}
      {children}
      {trailing}
      {!hideSend && <AiSubmitButton {...action} />}
    </div>
  </div>;
}

export type AiComposerProps = FrameProps & {
  value: string;
  onChange: (value: string, cursor: number) => void;
  inputRef?: RefObject<HTMLTextAreaElement>;
  id?: string;
  label?: string;
  placeholder: string;
  maxLength?: number;
  /** blocked 禁止编辑，disabled 仅禁止发送，允许先写下一句。 */
  blocked?: boolean;
  /** 技能/提及候选先消费 Enter。 */
  onEnter?: (modified: boolean) => void;
  /** 有些操作须显式点击才执行，例如真实发布。 */
  multilineOnly?: boolean;
  /** 长文默认 Enter 换行，仅用 Ctrl/⌘ + Enter 快捷提交。 */
  submitOnModifier?: boolean;
  /** 剧本、朗读稿、代码等原文需要多行阅读空间，保留手动缩放。 */
  manuscript?: boolean;
  textareaProps?: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>,
    'value' | 'onChange' | 'rows' | 'disabled' | 'onCompositionStart' | 'onCompositionEnd'> & { [key: `data-${string}`]: string | undefined };
};

/** 内容从底部向上生长，发送和停止始终跟着最后一行。宿主只提供上下文、工具和业务行为。 */
export function AiComposer({ value, onChange, label, placeholder, inputRef, id, maxLength, blocked, hideSend,
  onEnter, multilineOnly, submitOnModifier, manuscript, context, leading, trailing, className, textareaProps, ...action }: AiComposerProps) {
  const own = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? own;
  const submit = useImeSubmit(event => {
    if (blocked || action.busy || hideSend || multilineOnly) return;
    if (onEnter) onEnter(event.metaKey || event.ctrlKey);
    else if (!action.disabled) action.onSubmit();
  });

  // field-sizing 不可用的浏览器也要在外部回填、清空、侧栏调宽时重算，并保留滚动位置。
  useFieldLayout(() => {
    const el = field.current;
    if (!el || window.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = () => fitComposerHeight(el, manuscript);
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== width) { width = el.clientWidth; resize(); }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, field, manuscript]);

  // 窄栏把生成按钮排在稿件下方。浏览器只会跟随光标，粘贴后按钮可能落在滚动区外。
  useFieldLayout(() => {
    if (!manuscript || hideSend || typeof ResizeObserver === 'undefined') return;
    const el = field.current;
    const frame = el?.closest<HTMLElement>('.ai-composer');
    if (!el || !frame) return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const current = el.clientHeight;
      const grew = current > height;
      height = current;
      if (grew && el.ownerDocument.activeElement === el && el.selectionStart === el.value.length) {
        frame.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [field, hideSend, manuscript]);

  return <AiComposerFrame {...action} className={manuscript ? `ai-manuscript ${className || ''}` : className} hideSend={hideSend}
    context={context} leading={leading} trailing={trailing} disabled={blocked || action.disabled}>
      <textarea data-tour-id={action.tour?.inputTourId} {...textareaProps} ref={field} id={id} rows={1} aria-label={label || placeholder}
        placeholder={placeholder} maxLength={maxLength} value={value}
        disabled={blocked && !(action.busy && action.onStop)} readOnly={!!(blocked && action.busy && action.onStop) || textareaProps?.readOnly}
        onCompositionStart={submit.onCompositionStart} onCompositionEnd={submit.onCompositionEnd}
        onKeyDown={e => {
          textareaProps?.onKeyDown?.(e);
          if (e.defaultPrevented || hideSend || multilineOnly || e.altKey || e.shiftKey || e.key !== 'Enter') return;
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (submitOnModifier && !e.metaKey && !e.ctrlKey) return;
          if (e.repeat) { e.preventDefault(); return; }
          if (!e.ctrlKey && !e.metaKey && window.matchMedia?.('(pointer: coarse)').matches) return;
          submit.onKeyDown(e);
        }}
        onChange={e => onChange(e.currentTarget.value, e.currentTarget.selectionStart)} />
  </AiComposerFrame>;
}
