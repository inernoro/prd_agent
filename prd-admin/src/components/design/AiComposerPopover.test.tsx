// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Menu from './AiComposerPopover';

let host: HTMLDivElement;
let root: Root;
const renderMenu = async (size: boolean) => {
  const Panel = size ? Menu.SizeContent : Menu.Content;
  await act(async () => root.render(
    <div>
      <button>返回</button>
      <Menu.Root defaultOpen>
        <Menu.Trigger>选择</Menu.Trigger>
        <Menu.Portal>
          <Panel><button>选项</button></Panel>
        </Menu.Portal>
      </Menu.Root>
    </div>,
  ));
  // Radix 在打开事件结束后才监听外部指针，避免开启动作本身关闭菜单。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
};
const outside = () => act(async () => {
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  document.body.click();
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  window.dispatchEvent(new Event('resize'));
  expect(document.body.style.pointerEvents).not.toBe('none');
});

it.each([
  [375, false, false],
  [375, true, true],
  [1024, true, false],
  [1024, true, true],
] as const)('窄屏或触控时点外部只收起当前菜单（%i，触控 %s，尺寸 %s）', async (width, coarse, size) => {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' && coarse }));
  window.dispatchEvent(new Event('resize'));
  await renderMenu(size);
  const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(document.body.style.pointerEvents).toBe('none');
  expect(panel.style.pointerEvents).toBe('auto');
  await outside();
  expect(panel.isConnected).toBe(false);
  expect(document.body.style.pointerEvents).not.toBe('none');
});

it.each([true, false])('桌面照常操作底页，只有尺寸菜单支持跨区域连续选择（尺寸 %s）', async size => {
  await renderMenu(size);
  expect(document.body.style.pointerEvents).not.toBe('none');
  await outside();
  expect(!!document.querySelector('[role="dialog"]')).toBe(size);
});
