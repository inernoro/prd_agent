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

it('共享预览的旧版浮标展开、重连或切换技能时只让浮标避让，保留编辑区宽度和用户保存的位置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 375);
  const host = document.body.appendChild(document.createElement('div'));
  const widget = document.body.appendChild(document.createElement('div'));
  widget.id = 'cds-v13-widget';
  const badge = document.createElement('div');
  badge.className = 'cds';
  Object.defineProperties(badge, { offsetTop: { value: 699 }, offsetHeight: { value: 35 } });
  const trigger = document.createElement('button');
  trigger.setAttribute('aria-haspopup', 'menu');
  badge.style.cssText = 'position:fixed;left:16px;bottom:16px;margin-bottom:62px';
  widget.attachShadow({ mode: 'open' }).append(badge);
  const root = createRoot(host);
  let width = 35;
  let top = 620;
  let resized = () => {};
  const observed = new Set<Element>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: () => void) {}
    observe(node: Element) {
      observed.add(node);
      if (node === badge) resized = this.cb;
    }
    unobserve(node: Element) { observed.delete(node); }
    disconnect() { observed.clear(); }
  });
  const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === badge) {
      const dy = parseFloat(badge.style.transform.match(/translateY\((-?[\d.]+)/)?.[1] ?? '0');
      const extra = parseFloat(badge.style.translate.split(' ')[1]) || 0;
      return new DOMRect(16, badge.offsetTop + dy + extra, width, badge.offsetHeight);
    }
    if (this === trigger) return new DOMRect(137.5, 583, 44, 44);
    if (this.className === 'context-ask-viewport') return new DOMRect(0, 100, 375, 712);
    if (this.className === 'context-ask-input') return new DOMRect(0, top, 375, 812 - top);
    if (this.className === 'context-skills') return new DOMRect(10, top - 200, 355, 200);
    return new DOMRect();
  });
  const draw = (menu = false, visible = true) => act(async () => root.render(
    <AskViewport visible={visible}>
      <div className="context-ask-input" data-cds-dock="">
        {menu && <section data-cds-dock="" className="context-skills" />}
        <textarea defaultValue="未发出的草稿" />
      </div>
    </AskViewport>,
  ));
  const check = (limit: number) => {
    const style = host.firstElementChild!.getAttribute('style') ?? '';
    expect(style).not.toMatch(/--ask-preview-(?:left|right|bottom)/);
    expect(badge.getBoundingClientRect().bottom).toBe(limit - 8);
    expect(badge.style.bottom).toBe('16px');
    expect(badge.style.marginBottom).toBe('62px');
  };
  try {
    await draw();
    check(top);
    expect(observed.has(host.querySelector('.context-ask-input')!)).toBe(true);
    width = 351;
    resized();
    check(top);
    // 断线时旧版状态条展开，遇到后台卡片的菜单后用独立的 translate 跳回屏底。
    // 该临时位移不应被当作新的锚点，否则两个观察器会不断互相修正。
    document.body.append(trigger);
    top = 604;
    resized();
    check(583);
    const anchor = badge.style.transform;
    await act(async () => { badge.style.translate = '-8px 208px'; });
    expect(badge.style.transform).toBe(anchor);
    await act(async () => { badge.style.translate = ''; });
    check(583);
    trigger.remove();
    top = 554;
    resized();
    check(top);
    await draw(true);
    check(top - 200);
    await draw();
    check(top);
    await act(async () => { badge.setAttribute('data-cds-docked', ''); });
    expect(badge.style.transform).toBe('');
    await act(async () => { badge.removeAttribute('data-cds-docked'); });
    check(top);
    await draw(false, false);
    expect(badge.style.transform).toBe('');
    expect(host.querySelector('textarea')!.value).toBe('未发出的草稿');
    await draw();
    check(top);
    await act(async () => { badge.style.transform = 'scale(0.9)'; });
    resized();
    expect(badge.style.transform).toBe('scale(0.9)');
    await act(async () => { badge.style.transform = ''; });
    check(top);
    top = 756;
    resized();
    expect(badge.style.transform).toBe('');
    expect(host.firstElementChild!.getAttribute('style')).not.toMatch(/--ask-preview-(?:left|right|bottom)/);
    top = 620;
    resized();
    check(top);
    await act(async () => { widget.remove(); });
    expect(badge.style.transform).toBe('');
    expect(host.firstElementChild!.getAttribute('style') ?? '').not.toContain('--ask-preview');
  } finally {
    act(() => root.unmount());
    rects.mockRestore();
    trigger.remove();
    widget.remove();
    host.remove();
    vi.unstubAllGlobals();
  }
});
