// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AskViewport } from './AskViewport';

it('避让手机键盘只扣实际遮挡，点击操作按钮不回弹，收起、平移和缩放不重复扣除', () => {
  const view = Object.assign(new EventTarget(), { height: 840, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', view);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(<AskViewport><textarea /><button>发送</button></AskViewport>));
    const area = host.querySelector<HTMLElement>('.context-ask-viewport')!;
    let bottom = 840;
    const gap = () => parseFloat(area.style.marginBottom) || 0;
    area.getBoundingClientRect = () => new DOMRect(0, 0, 390, bottom - gap());
    const resize = () => view.dispatchEvent(new Event('resize'));
    view.height = 540;
    resize();
    expect(gap()).toBe(0);
    host.querySelector('textarea')!.focus();
    expect(gap()).toBe(300);
    resize();
    expect(gap()).toBe(300);
    view.offsetTop = 80;
    view.dispatchEvent(new Event('scroll'));
    expect(gap()).toBe(220);
    host.querySelector('button')!.focus();
    expect(gap()).toBe(220);
    view.offsetTop = 0;
    view.height = 840;
    resize();
    expect(gap()).toBe(0);
    host.querySelector('textarea')!.focus();
    bottom = view.height = 520;
    resize();
    expect(gap()).toBe(0);
    view.scale = 2;
    view.height = 260;
    resize();
    expect(gap()).toBe(0);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
