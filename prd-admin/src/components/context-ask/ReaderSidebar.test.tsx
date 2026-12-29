// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReaderResizeHandle, useReaderSidebar } from './ReaderSidebar';

vi.mock('@/stores/authStore', () => ({ useAuthStore: (fn: (s: object) => unknown) => fn({ user: { userId: 'sidebar-test' } }) }));

it('网页调宽，同一账号的文档复用偏好。窄窗口暂时收缩，双击清除自定义宽度', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  function Drawer({ space }: { space: number }) {
    const size = useReaderSidebar(space, 600, 420);
    return <ReaderResizeHandle {...size} />;
  }
  const render = (width: number, key: string) => act(() => root.render(<Drawer space={width} key={key} />));
  const edge = () => host.querySelector<HTMLElement>('[role=separator]')!;
  const width = () => Number(edge().getAttribute('aria-valuenow'));
  const key = (value: string) => act(() => edge().dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })));
  try {
    render(1440, 'web');
    expect(width()).toBe(420);
    key('ArrowLeft');
    expect(width()).toBe(452);
    key('End');
    expect(width()).toBe(840);
    expect(localStorage.getItem('map:reader-width:sidebar-test')).toBe('840');
    render(1040, 'kb');
    expect(width()).toBe(440);
    render(1440, 'kb');
    expect(width()).toBe(840);
    key('Home');
    expect(width()).toBe(320);
    act(() => edge().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(width()).toBe(420);
    expect(localStorage.getItem('map:reader-width:sidebar-test')).toBeNull();
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});
