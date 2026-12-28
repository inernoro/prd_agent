// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useKeyboardInset } from '../useKeyboardInset';

function Page({ on }: { on: boolean }) {
  const ref = useRef<HTMLDivElement>(null), inset = useKeyboardInset(ref, on);
  return <div><div ref={ref} data-inset={inset}><div className="emw-compose"><textarea /><button>提问</button></div></div></div>;
}

it('手机键盘盖住多少就让开多少，收起来就还原；电脑上不管', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const view = Object.assign(new EventTarget(), { offsetTop: 0, height: 800 });
  vi.stubGlobal('visualViewport', view);
  let resized!: (entries: { target: Element }[]) => void;
  const observe = vi.fn(), disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resized) { resized = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = function () { scrolled.push(this); };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const inset = () => host.querySelector<HTMLElement>('[data-inset]')!.dataset.inset;
  const keyboard = (height: number, offsetTop = 0) => act(async () => { Object.assign(view, { height, offsetTop }); view.dispatchEvent(new Event('resize')); });
  await act(async () => root.render(<Page on />));
  /* 这一块的父级底边在 740，下面是底栏 */
  const box = host.querySelector('[data-inset]')!, parent = box.parentElement!;
  expect(observe).toHaveBeenCalledWith(parent);
  expect(observe).toHaveBeenCalledWith(box);
  parent.getBoundingClientRect = () => ({ bottom: 740 }) as DOMRect;
  await keyboard(460);
  expect(inset(), '没在写字，别的原因变矮不管').toBe('0');
  await act(async () => host.querySelector('textarea')!.focus());
  expect(inset()).toBe('280');
  expect(scrolled.at(-1)!.className, '连「提问」一起滚进来').toBe('emw-compose');
  await keyboard(460, 120);
  expect(inset(), '页面被推上去过，盖住的就少了').toBe('160');
  scrolled.length = 0;
  await act(async () => resized([{ target: box }]));
  expect(scrolled.at(-1)!.className, '等工作台变矮以后，再按实际位置做一次避让').toBe('emw-compose');
  parent.getBoundingClientRect = () => ({ bottom: 550 }) as DOMRect;
  await act(async () => resized([{ target: parent }]));
  expect(inset(), '浏览器已经缩小外壳，不能再扣一次键盘高度').toBe('0');
  expect(scrolled.at(-1)!.className).toBe('emw-compose');
  parent.getBoundingClientRect = () => ({ bottom: 740 }) as DOMRect;
  await act(async () => resized([{ target: parent }]));
  expect(inset()).toBe('160');
  await act(async () => host.querySelector('textarea')!.blur());
  expect(inset()).toBe('0');
  await act(async () => root.render(<Page on={false} />));
  expect(disconnect).toHaveBeenCalledOnce();
  await act(async () => host.querySelector('textarea')!.focus());
  expect(inset()).toBe('0');
  await act(async () => root.unmount());
  host.remove(); vi.unstubAllGlobals();
});
