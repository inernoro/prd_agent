// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { EmailAiDrawer } from './EmailAiDrawer';

const { stream } = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('@/services', () => ({ EMAIL_DRAFT_STREAM_URL: 'draft', EMAIL_POLISH_STREAM_URL: 'polish' }));
vi.mock('@/lib/useSseStream', () => ({ connectSse: stream }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: true }) }));
vi.mock('@/components/context-ask/ReaderSidebar', () => ({ useReaderSidebar: () => ({ width: 520 }) }));
vi.mock('@/components/streaming/AiAnswer', () => ({ AiAnswer: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('does not apply incomplete email text, or accept a late done after stop', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const apply = vi.fn();
  const evt = (event: string, text = '') => ({ event, data: JSON.stringify({ text }) });
  const button = (label: string) => Array.from(document.body.querySelectorAll('button'))
    .find(b => b.textContent?.trim() === label)!;
  stream.mockImplementation(({ onEvent, signal }) => {
    onEvent(evt('typing', '这是一封信'));
    return new Promise(resolve => signal.addEventListener('abort', () => resolve({ success: false })));
  });
  try {
    act(() => root.render(<EmailAiDrawer open initialMode="polish" initialContent="草稿" onClose={vi.fn()} onApply={apply} />));
    const drawer = document.querySelector('aside[aria-label="AI 邮件助手"]')!;
    expect(drawer.classList.contains('bg-token-dialog')).toBe(true);
    expect(drawer.classList.contains('bg-token-card')).toBe(false);
    const action = document.querySelector<HTMLButtonElement>('.ai-submit')!;
    const field = document.querySelector('textarea')!;
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(stream).not.toHaveBeenCalled();
    act(() => action.click());
    expect(action.ariaLabel).toBe('停止接收');
    expect(button('应用到正文').disabled).toBe(true);
    await act(async () => action.click());
    act(() => stream.mock.calls[0][0].onEvent(evt('done')));
    expect(button('应用到正文').disabled).toBe(true);
    expect(document.body.textContent).toContain('这是一封信');
    expect(apply).not.toHaveBeenCalled();
    stream.mockImplementationOnce(async ({ onEvent }) => {
      onEvent(evt('typing', '完整的信'));
      onEvent(evt('done'));
      return { success: true };
    });
    await act(async () => action.click());
    act(() => button('应用到正文').click());
    expect(apply).toHaveBeenCalledWith('完整的信');
  } finally { act(() => root.unmount()); }
});
