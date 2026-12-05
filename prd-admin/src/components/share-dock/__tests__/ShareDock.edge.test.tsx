// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ShareDock, followRightEdge } from '../ShareDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const setWidth = (w: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, value: w });
const handleRight = () => {
  const el = document.querySelector<HTMLElement>('[data-tour-id="share-dock-panel"]')!;
  return parseFloat(el.style.left) + 20; // 收起后的把手宽 20
};

beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('投放面板贴着右边', () => {
  it('窗口变宽后，收起的把手仍贴在右边，不压在内容上', async () => {
    setWidth(1024);
    await act(async () => root.render(<ShareDock mime="x" slots={[]} persistKey="t" defaultCollapsed />));
    expect(handleRight()).toBe(1024);
    setWidth(1440);
    await act(async () => window.dispatchEvent(new Event('resize')));
    expect(handleRight()).toBe(1440);
  });

  it('上次在窄窗口里记下的位置，换到宽窗口打开时跟着右边走', async () => {
    sessionStorage.setItem('share-dock:t:pos', JSON.stringify({ left: 1024 - 192 - 16, top: 200, vw: 1024 }));
    setWidth(1440);
    await act(async () => root.render(<ShareDock mime="x" slots={[]} persistKey="t" defaultCollapsed />));
    expect(handleRight()).toBe(1440);
  });

  it('拖到左半边的面板不跟着右边走', () => {
    expect(followRightEdge(40, 192, 1024, 1440)).toBe(40);
    expect(followRightEdge(800, 192, 1024, 1440)).toBe(1216);
  });
});
