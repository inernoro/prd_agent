import { useLayoutEffect, useRef, useState } from 'react';

/**
 * 上游分块与阅读节奏分离。只合并连续到达的短增量，不切开已有的一段，也不模拟逐字打印。
 * 新消息、服务端纠正、停止、错误和结束都立即以传入的完整内容为准。
 */
export function useReadableStream(text: string, streaming: boolean) {
  const [shown, setShown] = useState(() => streaming && text.length < 4 ? '' : text);
  const since = useRef<number>();
  const reset = !streaming || !text.startsWith(shown);
  const visible = reset || (!shown && text.length >= 4) ? text : shown;

  useLayoutEffect(() => {
    if (text === visible) {
      since.current = undefined;
      if (shown !== text) setShown(text);
      return;
    }
    const now = Date.now();
    since.current ??= now;
    const delta = text.slice(visible.length);
    // 小块最多等待 240ms。连续输出约每 100ms 更新一次，遇到句读或表格换行优先。
    const delay = delta.length >= 24 || /[。！？；\n]/u.test(delta) ? 64 : delta.length >= 5 ? 108 : 240;
    const wait = Math.max(0, delay - (now - since.current));
    const flush = () => { since.current = undefined; setShown(text); };
    if (wait === 0) { flush(); return; }
    const timer = window.setTimeout(flush, wait);
    return () => window.clearTimeout(timer);
  }, [shown, text, visible]);

  return visible;
}
