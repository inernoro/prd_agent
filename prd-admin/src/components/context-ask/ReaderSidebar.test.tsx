// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReaderResizeHandle, useReaderSidebar } from './ReaderSidebar';

const user = vi.hoisted(() => ({ userId: 'sidebar-test' }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (fn: (s: object) => unknown) => fn({ user }) }));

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

it('分享访客沿用会话宽度，登录后各账号独立，返回访客仍按当前会话恢复', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  function Side() {
    return <ReaderResizeHandle {...useReaderSidebar(1440, 600, 420)} />;
  }
  const render = (id: string) => {
    user.userId = id;
    act(() => root.render(<Side key={id} />));
    return host.querySelector<HTMLElement>('[role=separator]')!;
  };
  try {
    sessionStorage.setItem('web-page-ask-width', '518');
    const guest = render('');
    expect(guest.getAttribute('aria-valuenow')).toBe('518');
    act(() => guest.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
    expect(sessionStorage.getItem('web-page-ask-width')).toBe('550');
    const signed = render('reader1');
    expect(signed.getAttribute('aria-valuenow')).toBe('420');
    act(() => signed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
    expect(localStorage.getItem('map:reader-width:reader1')).toBe('452');
    expect(render('reader2').getAttribute('aria-valuenow')).toBe('420');
    expect(render('reader1').getAttribute('aria-valuenow')).toBe('452');
    const again = render('');
    expect(again.getAttribute('aria-valuenow')).toBe('550');
    act(() => again.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(sessionStorage.getItem('web-page-ask-width')).toBeNull();
    expect(localStorage.getItem('map:reader-width:reader1')).toBe('452');
  } finally {
    user.userId = 'sidebar-test';
    act(() => root.unmount());
    localStorage.removeItem('map:reader-width:reader1');
    sessionStorage.removeItem('web-page-ask-width');
    vi.unstubAllGlobals();
  }
});
