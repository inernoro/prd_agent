// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useReadableStream } from './useReadableStream';

it('短分块合并展示，等待有上限，纠正、停止和完成都不留旧内容', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const node = document.createElement('div');
  const root = createRoot(node);
  function Reader({ text, live }: { text: string; live: boolean }) {
    return <div>{useReadableStream(text, live)}</div>;
  }
  const show = (text: string, live = true) => act(() => root.render(<Reader text={text} live={live} />));
  try {
    show('本');
    show('本月');
    expect(node.textContent).toBe('');
    show('本月交付');
    show('本月交付2');
    show('本月交付24');
    expect(node.textContent).toBe('本月交付');
    act(() => vi.advanceTimersByTime(240));
    expect(node.textContent).toBe('本月交付24');
    show('本月交付24项。');
    act(() => vi.advanceTimersByTime(64));
    expect(node.textContent).toBe('本月交付24项。');
    show('本月交付24项。同比');
    show('核对后为23项。');
    expect(node.textContent).toBe('核对后为23项。');
    show('核对后为23项。另');
    show('核对后为23项。[引用:1]', false);
    act(() => vi.runAllTimers());
    expect(node.textContent).toBe('核对后为23项。[引用:1]');
  } finally { act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
