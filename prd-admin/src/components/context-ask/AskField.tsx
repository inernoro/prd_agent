import { useLayoutEffect, useRef, type RefObject } from 'react';
import { Send } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useImeSubmit } from '@/hooks/useImeSubmit';
import './contextAsk.css';

type Props = {
  inputRef?: RefObject<HTMLTextAreaElement>;
  id?: string;
  label?: string;
  placeholder: string;
  value: string;
  maxLength?: number;
  onChange: (value: string, end: number) => void;
  blocked?: boolean;
  disabled?: boolean;
  busy?: boolean;
  sendLabel?: string;
  hideSend?: boolean;
  onSubmit: () => void;
  onEnter?: () => void;
};

/** 提问、追问、改写只有这一个输入样式。回车可以生成草稿，不能代替点按确认。 */
export function AskField({ inputRef, id, label, placeholder, value, onChange, maxLength, blocked,
  disabled, busy, sendLabel, hideSend, onSubmit, onEnter }: Props) {
  const own = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? own;
  const caption = sendLabel ?? '发送';
  const wide = !!sendLabel && sendLabel !== '发送' && sendLabel !== '发送修改要求';
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    if (window.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = () => {
      const scroll = el.scrollTop;
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 2 + 'px';
      el.scrollTop = scroll;
    };
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== el.clientWidth) { width = el.clientWidth; resize(); }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, field, wide, hideSend]);
  const submit = useImeSubmit(() => {
    if (blocked || busy || hideSend) return;
    if (onEnter) onEnter();
    else if (!disabled) onSubmit();
  });
  return <div className="context-ask-row" data-wide={wide || undefined} data-manual={hideSend || undefined}>
    <textarea ref={field} id={id} aria-label={label ?? placeholder} rows={1} placeholder={placeholder}
      disabled={blocked && !busy} readOnly={blocked && busy} value={value} maxLength={maxLength} {...(hideSend ? {} : submit)}
      onChange={e => onChange(e.currentTarget.value, e.currentTarget.selectionStart)} />
    {!hideSend && <button type="button" disabled={blocked || busy || disabled} aria-label={caption} title={caption}
      onPointerDown={e => {
        if (e.button === 0 && document.activeElement === field.current) e.preventDefault();
      }} onClick={onSubmit}>
      {busy ? <MapSpinner size={14} /> : !wide && <Send size={16} />}
      {sendLabel && <span className={wide ? undefined : 'sr-only'}>{sendLabel}</span>}
    </button>}
  </div>;
}
