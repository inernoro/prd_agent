// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LessonPatterns } from './LessonGallery';

it('关闭试读回到原模板，使用模板后由输入框接管焦点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const editor = document.createElement('textarea');
  document.body.append(editor, host);
  const root = createRoot(host);
  const apply = vi.fn(() => requestAnimationFrame(() => editor.focus()));
  try {
    await act(async () => root.render(<LessonPatterns onPick={apply} />));
    const trigger = host.querySelectorAll<HTMLButtonElement>('button[aria-label^="试读"]')[1];
    trigger.focus();
    await act(async () => trigger.click());
    const close = document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="关闭"]');
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(apply).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    const useTemplate = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find(button => button.textContent === '使用这个模板');
    await act(async () => useTemplate!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    editor.remove();
    host.remove();
    vi.unstubAllGlobals();
  }
});
