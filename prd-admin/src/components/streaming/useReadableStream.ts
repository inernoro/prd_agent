import { useEffect, useRef, useState } from 'react';

/**
 * 只合并已收到的增量，不排队重播。在句读和换行处刷新。
 * 连续无标点时留出读一个短语的间隔，慢流也有等待上限。
 * 停止、结束、出错或服务端改写时，立刻对齐原始内容。
 */
export function useReadableStream(text: string, streaming: boolean) {
  const [shown, setShown] = useState(() => streaming && text.length < 4 ? '' : text);
  const since = useRef<number>();
  const reset = !streaming || !text.startsWith(shown);
  const visible = reset || (!shown && text.length >= 4 && !/[\d.,]$/u.test(text)) ? text : shown;

  useEffect(() => {
    if (text === visible) {
      since.current = undefined;
      if (shown !== text) setShown(text);
      return;
    }
    const now = Date.now();
    since.current ??= now;
    const delta = text.slice(visible.length);
    const sentence = /[。！？；\n]|[.!?]\s/u.test(delta);
    const phrase = delta.length >= 8 && /[，、：,;:]/u.test(delta);
    const delay = sentence ? 64 : phrase || (delta.length >= 18 && !/[\d.,]$/u.test(delta)) ? 140 : 240;
    const wait = Math.max(0, delay - (now - since.current));
    const flush = () => { since.current = undefined; setShown(text); };
    if (!wait) { flush(); return; }
    const timer = window.setTimeout(flush, wait);
    return () => window.clearTimeout(timer);
  }, [shown, text, visible]);

  return visible;
}
