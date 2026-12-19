import { useLayoutEffect, useRef, type ClipboardEventHandler, type ReactNode, type RefObject } from 'react';
import { Mic } from 'lucide-react';
import { fitComposerHeight } from '@/components/web-hosting/workbench/WorkbenchParts';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { toast } from '@/lib/toast';

export function useComposerVoice(value: string, onChange: (value: string) => void) {
  const base = useRef('');
  const speech = useSpeechInput({
    onResult: (finalText, interim) => onChange(base.current + finalText + interim),
    onError: message => toast.error('语音输入', message.startsWith('语音识别出错') ? '语音识别没有完成，请重试或直接输入' : message),
  });
  const toggle = () => {
    if (!speech.listening) base.current = value;
    try { speech.toggle(); }
    catch {
      speech.cancel();
      toast.error('语音输入', '无法启动语音输入，请检查麦克风后重试');
    }
  };
  return { ...speech, toggle };
}

/** 起稿、追问和修改共用一张输入面。业务动作由调用方提供，状态只在框内出现一次。 */
export function Composer({ id, inputRef, value, onChange, placeholder, label, onPaste, onEnter,
  disabled, voice, context, attachments, tools, action, compact = false, shortcut }: {
  id?: string;
  inputRef?: RefObject<HTMLTextAreaElement>;
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  label: string;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  onEnter: (direct: boolean) => void;
  disabled?: boolean;
  voice: ReturnType<typeof useComposerVoice>;
  context?: ReactNode;
  attachments?: ReactNode;
  tools?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  shortcut?: string;
}) {
  const fallback = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? fallback;
  useLayoutEffect(() => {
    if (ref.current) fitComposerHeight(ref.current);
  }, [ref, value, placeholder]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const resize = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitComposerHeight(el);
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [ref]);

  return (
    <div className="qc-composer" data-listening={voice.listening || undefined} data-compact={compact}>
      {context}
      {attachments}
      <textarea id={id} ref={ref} aria-label={label} disabled={disabled} rows={compact ? 1 : 2}
        value={value} placeholder={voice.listening ? '正在听，直接说…' : placeholder}
        className="qc-writing" onPaste={onPaste} onChange={event => {
          voice.cancel();
          onChange(event.target.value);
        }}
        title={shortcut}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) onEnter(event.ctrlKey || event.metaKey);
        }} />
      <div className="qc-composer-tools" data-qc="composer-tools">
        {tools}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {voice.supported && (
            <button type="button" data-qc="voice" className="qc-icon-btn" disabled={disabled}
              aria-pressed={voice.listening} aria-label={voice.listening ? '停止语音输入' : '语音输入'} onClick={voice.toggle}>
              {voice.listening ? <span className="qc-wave" aria-hidden><i /><i /><i /></span> : <Mic size={18} aria-hidden />}
            </button>
          )}
          {action}
        </div>
      </div>
    </div>
  );
}
