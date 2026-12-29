import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isAnnotationAnchor } from './useHostedAnnotations';

const script = readFileSync(path.resolve(__dirname, '../../../../prd-api/src/PrdAgent.Infrastructure/Services/Assets/hostedAnnotations.js'), 'utf8');
type PreviewGeometryMessage = { items: { id: string; rect: { top: number } }[] };
const previewMessages = (messages: Record<string, unknown>[]) => messages.filter(message => message.type === 'map-annotation-previews') as unknown as PreviewGeometryMessage[];
const tick = () => new Promise(resolve => setTimeout(resolve, 40));
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); });
async function setup(beforeRuntime?: (win: Window & typeof globalThis) => void) {
  const dom = new JSDOM('<!doctype html><iframe></iframe>', { url: 'https://app.example/', runScripts: 'dangerously', pretendToBeVisual: true });
  const win = dom.window.document.querySelector('iframe')!.contentWindow! as Window & typeof globalThis;
  win.document.body.innerHTML = '<main><p id="intro">交付周期：预计三天交付，请提前确认。</p><button id="submit">提交申请</button><div><img src="photo.jpg" alt="产品照片"></div><p>重复文字</p><p>重复文字</p></main>';
  Object.defineProperty(win, 'CSS', { value: { escape: (value: string) => value } });
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 10, top: 20, right: 210, bottom: 60, width: 200, height: 40 }) });
  Object.defineProperty(win.Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 10, top: 20, right: 210, bottom: 60, width: 200, height: 40 }) });
  Object.defineProperty(win.Range.prototype, 'getClientRects', { value: () => [{ left: 10, top: 20, right: 210, bottom: 60, width: 200, height: 40 }] });
  const messages: Record<string, unknown>[] = [];
  dom.window.addEventListener('message', event => messages.push(event.data));
  beforeRuntime?.(win);
  win.eval(script);
  cleanups.push(() => { win.dispatchEvent(new win.Event('pagehide')); dom.window.close(); });
  const send = (data: Record<string, unknown>, source: MessageEventSource | null = dom.window as unknown as Window) => win.dispatchEvent(new win.MessageEvent('message', { source, data: { nonce: 'test', siteId: 'site1', ...data } }));
  const init = (threads: unknown[] = [], enabled = true) => send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled, threads });
  return { dom, win, messages, send, init, layer: () => win.document.querySelector('[data-map-annotation-layer]')?.shadowRoot };
}

describe('hosted page annotation runtime', () => {
  it('首帧滚动未生效且没有后续 resize 时，在绘制后恢复一次', async () => {
    const { win, init } = await setup();
    const script = win.document.createElement('script');
    script.dataset.mapAnnotations = 'v1';
    script.dataset.readingTop = '655';
    win.document.body.appendChild(script);
    const scroll = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => {
      Object.defineProperty(win, 'scrollY', { value: 655 });
    });
    win.scrollTo = scroll;
    init();
    expect(win.scrollY).toBe(0);
    await expect.poll(() => win.scrollY).toBe(655);
    init();
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('新正文有实际尺寸后再定位，读者开始操作就停止恢复（提前触控 %s）', async touched => {
    const scroll = vi.fn();
    const { win, init } = await setup(frame => {
      const tag = frame.document.createElement('script');
      tag.dataset.readingTop = '655';
      tag.dataset.mapAnnotations = 'v1';
      frame.document.body.appendChild(tag);
      Object.defineProperty(frame, 'innerHeight', { value: 0, configurable: true });
      frame.scrollTo = scroll;
    });
    await tick();
    init();
    expect(scroll).not.toHaveBeenCalled();
    if (touched) win.dispatchEvent(new win.Event('pointerdown'));
    Object.defineProperty(win, 'innerHeight', { value: 796 });
    win.dispatchEvent(new win.Event('resize'));
    init();
    if (touched) expect(scroll).not.toHaveBeenCalled();
    else expect(scroll).toHaveBeenCalledWith({ top: 655, behavior: 'instant' });
  });

  it('修改后按完整正文回看位置，忽略重复文字、部分命中与错误会话', async () => {
    const { win, init, send } = await setup();
    const scroll = vi.fn();
    win.HTMLElement.prototype.scrollIntoView = scroll;
    init([], false);
    const message = { type: 'map-annotation-reveal-text', text: '交付周期：预计三天交付，请提前确认。' };
    send({ ...message, text: '重复文字' });
    send({ ...message, text: '三天交付' });
    send({ ...message, nonce: 'old' });
    expect(scroll).not.toHaveBeenCalled();
    send(message);
    expect(scroll).toHaveBeenCalledOnce();
    expect(scroll.mock.contexts[0]).toBe(win.document.getElementById('intro'));
  });

  it('双栏以原文段序分组，只弱化隐藏后的底色，保留逐条编号', async () => {
    const t = await setup();
    const paragraph = t.win.document.getElementById('intro')!;
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue({
      left: 72, top: 20, right: 272, bottom: 60, width: 200, height: 40,
    } as DOMRect);
    const anchor = { pagePath: '/site/index.html', selector: '#intro', tagName: 'p', kind: 'text',
      text: '预计三天', elementText: '交付周期：预计三天交付，请提前确认。' };
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', dualColumn: true, displayMode: 'bubble',
      threads: [{ id: 'one', anchor }, { id: 'resolved', anchor, isResolved: true }, { id: 'two', anchor }] });
    await expect.poll(() => t.messages.find(message => message.type === 'map-annotation-paragraphs')).toMatchObject({
      items: [{ id: 'one', paragraph: 1 }, { id: 'resolved', paragraph: 1 }, { id: 'two', paragraph: 1 }],
    });
    expect(t.layer()!.querySelector('.pnum')).toBeNull();
    expect([...t.layer()!.querySelectorAll('.pin:not([hidden])')].map(pin => pin.textContent)).toEqual(['1', '3']);
    const firstPin = t.layer()!.querySelector<HTMLElement>('.pin:not([hidden])')!;
    const highlight = t.layer()!.querySelector<HTMLElement>('.highlight:not([hidden])')!;
    const verticalOffset = (element: HTMLElement) => Number(/,(-?[\d.]+)px\)$/.exec(element.style.transform)?.[1]);
    expect(verticalOffset(firstPin)).toBeLessThan(verticalOffset(highlight));
    t.send({ type: 'map-annotation-previews-hide' });
    await expect.poll(() => t.layer()!.querySelectorAll('.highlight.dim:not([hidden])').length).toBe(1);
    (t.layer()!.querySelector('[aria-label="打开批注 3"]') as HTMLButtonElement).click();
    await expect.poll(() => t.layer()!.querySelectorAll('.highlight.active:not(.dim)').length).toBe(1);
    expect(t.layer()!.querySelectorAll('.highlight.dim:not([hidden])')).toHaveLength(0);
  });
  it('仅提示同段选字，接收选区操作后以蓝色待批注标记保留原文', async () => {
    const t = await setup();
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', dualColumn: true, suggestSelection: true });
    const paragraph = t.win.document.getElementById('intro')!, range = t.win.document.createRange();
    range.setStart(paragraph.firstChild!, 5); range.setEnd(paragraph.firstChild!, 9);
    t.win.getSelection()!.addRange(range);
    t.win.document.dispatchEvent(new t.win.Event('selectionchange'));
    await expect.poll(() => t.messages.find(message => message.type === 'map-annotation-selection')).toMatchObject({
      anchor: { kind: 'text', selector: '#intro', text: '预计三天' },
    });
    const selection = t.messages.find(message => message.type === 'map-annotation-selection')!;
    t.send({ type: 'map-annotation-accept-selection', anchor: selection.anchor });
    await expect.poll(() => t.layer()!.querySelector('.pending-mark')).toBeTruthy();
    expect(paragraph.textContent).toBe('交付周期：预计三天交付，请提前确认。');
  });
  it('只发送靠近视口顶端的横幅颜色，滚离后清空，不再查询 DOM', async () => {
    const t = await setup();
    const hero = t.win.document.createElement('header');
    hero.style.backgroundImage = 'linear-gradient(rgb(18, 59, 74), rgb(201, 119, 43))';
    t.win.document.body.prepend(hero);
    vi.spyOn(hero, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1024, bottom: 124, width: 1024, height: 124 } as DOMRect);
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', dualColumn: true });
    const lastTint = () => t.messages.filter(message => message.type === 'map-annotation-header-tints').at(-1);
    await expect.poll(lastTint).toMatchObject({ colors: [[18, 59, 74], [201, 119, 43]] });
    const scan = vi.spyOn(t.win.document, 'querySelectorAll');
    Object.defineProperty(t.win, 'scrollY', { configurable: true, value: 300 });
    t.win.dispatchEvent(new t.win.Event('scroll'));
    await expect.poll(lastTint).toMatchObject({ colors: null });
    expect(scan).not.toHaveBeenCalled();
  });
  it('双栏聚焦位置时保留托管正文内部滚动容器的原生定位', async () => {
    const t = await setup();
    const intro = t.win.document.querySelector('#intro')!;
    const container = intro.parentElement!;
    container.style.overflowY = 'auto';
    Object.defineProperty(container, 'scrollHeight', { value: 900 });
    Object.defineProperty(container, 'clientHeight', { value: 300 });
    const scrollIntoView = vi.fn();
    Object.defineProperty(intro, 'scrollIntoView', { value: scrollIntoView });
    const anchor = { pagePath: '/site/index.html', selector: '#intro', tagName: 'p', kind: 'element',
      elementText: '交付周期：预计三天交付，请提前确认。' };
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', dualColumn: true,
      displayMode: 'bubble', threads: [{ id: 'one', anchor }] });
    t.send({ type: 'map-annotation-focus', id: 'one' });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
  });
  it('连续滚动按帧发布跟随几何，不清空气泡或扫描全文', async () => {
    const t = await setup();
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: false, displayMode: 'bubble',
      threads: [{ id: 'scroll-note', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }] });
    await expect.poll(() => t.messages.find(message => message.type === 'map-annotation-previews')).toMatchObject({ items: [{ id: 'scroll-note' }] });
    const original = previewMessages(t.messages).at(-1)!.items[0].rect.top;
    t.messages.length = 0;
    const scan = vi.spyOn(t.win.document, 'querySelectorAll');
    for (let i = 1; i <= 5; i++) {
      Object.defineProperty(t.win, 'scrollY', { configurable: true, value: i * 2 });
      t.win.dispatchEvent(new t.win.Event('scroll')); await tick();
    }
    const updates = previewMessages(t.messages);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every(message => message.items.length === 1)).toBe(true);
    expect(updates.at(-1)!.items[0].rect.top).toBe(original - 10);
    expect(scan).not.toHaveBeenCalled(); scan.mockRestore();
  });
  it('全隐保留编号，点击编号重新显示单条，全部显示可恢复所有气泡', async () => {
    const t = await setup();
    const anchor = { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' };
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', displayMode: 'bubble', threads: [{ id: 'one', anchor }, { id: 'two', anchor }] });
    await expect.poll(() => previewMessages(t.messages).at(-1)?.items.length).toBe(2);
    t.send({ type: 'map-annotation-previews-hide' }); await tick();
    expect(previewMessages(t.messages).at(-1)!.items).toEqual([]);
    expect(t.layer()!.querySelectorAll('.pin:not([hidden])')).toHaveLength(2);
    (t.layer()!.querySelectorAll('.pin')[1] as HTMLButtonElement).click(); await tick();
    expect(previewMessages(t.messages).at(-1)!.items.map(item => item.id)).toEqual(['two']);
    t.send({ type: 'map-annotation-previews-show' }); await tick();
    expect(previewMessages(t.messages).at(-1)!.items).toHaveLength(2);
  });
  it('新文档握手重放宿主的单条收起集合，编号与全显可重新打开', async () => {
    const t = await setup(), anchor = { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' };
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', displayMode: 'bubble', dismissedPreviewIds: ['one'], revealedPreviewIds: ['one'], threads: [{ id: 'one', anchor }, { id: 'two', anchor }] });
    await expect.poll(() => previewMessages(t.messages).at(-1)?.items.map(item => item.id)).toEqual(['two']);
    expect(t.layer()!.querySelectorAll('.pin:not([hidden])')).toHaveLength(2);
    (t.layer()!.querySelectorAll('.pin')[0] as HTMLButtonElement).click();
    await expect.poll(() => previewMessages(t.messages).at(-1)?.items).toHaveLength(2);
    t.send({ type: 'map-annotation-preview-dismiss', id: 'one' });
    await expect.poll(() => previewMessages(t.messages).at(-1)?.items.map(item => item.id)).toEqual(['two']);
    t.send({ type: 'map-annotation-previews-show' });
    await expect.poll(() => previewMessages(t.messages).at(-1)?.items).toHaveLength(2);
  });
  it('展开全部可见气泡且点击相邻编号同步选中，不被悬停抢回', async () => {
    const t = await setup();
    const anchor = { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' };
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: false,
      threads: [{ id: 'one', anchor }, { id: 'two', anchor, isResolved: true }], displayMode: 'bubble' });
    await tick();
    expect(t.layer()?.querySelectorAll('.pin')).toHaveLength(2);
    await expect.poll(() => t.messages.find(message => message.type === 'map-annotation-previews')).toMatchObject({ items: [{ id: 'one' }, { id: 'two' }] });
    const pins = t.layer()!.querySelectorAll<HTMLButtonElement>('.pin');
    pins[1].click(); await tick();
    expect(pins[1].classList.contains('active')).toBe(true);
    expect(t.messages.some(message => message.type === 'map-annotation-preview' && message.id === 'two')).toBe(true);
    pins[0].dispatchEvent(new t.win.Event('pointerenter')); await tick();
    expect(pins[1].classList.contains('active')).toBe(true);
    pins[0].click();
    await expect.poll(() => t.messages.filter(message => message.type === 'map-annotation-preview').at(-1)?.id).toBe('one');
    expect(pins[0].classList.contains('active')).toBe(true);
  });
  it('编号圆点始终在后插入的高亮边框上方，点击仍能打开对应批注', async () => {
    const t = await setup();
    t.init([{ id: 'above-outline', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }], false);
    await expect.poll(() => t.layer()?.querySelector('.outline[data-mark]')).toBeTruthy();
    const layer = t.layer()!, pin = layer.querySelector<HTMLButtonElement>('.pin')!, box = layer.querySelector<HTMLElement>('.outline[data-mark]')!;
    // jsdom 不计算 shadowRoot 样式；用同一份运行时样式在普通根中验证层级。
    const style = t.win.document.createElement('style'); style.textContent = layer.querySelector('style')!.textContent;
    t.win.document.head.appendChild(style);
    const samplePin = pin.cloneNode() as HTMLElement, sampleBox = box.cloneNode() as HTMLElement;
    t.win.document.body.append(samplePin, sampleBox);
    expect(Number(t.win.getComputedStyle(samplePin).zIndex)).toBeGreaterThan(Number(t.win.getComputedStyle(sampleBox).zIndex));
    pin.click(); await tick();
    expect(t.messages.some(message => message.type === 'map-annotation-activate' && message.id === 'above-outline')).toBe(true);
  });
  it('previews a chat bubble using geometry only, dismisses it and keeps standard numbered markers', async () => {
    const t = await setup();
    const threads = [{ id: 'chat', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }];
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: false, threads, displayMode: 'bubble' });
    await tick();
    await expect.poll(() => t.messages.find(message => message.type === 'map-annotation-preview')).toMatchObject({ id: 'chat', rect: { left: 10, top: 20, width: 200, height: 40 } });
    expect(t.messages.find(message => message.type === 'map-annotation-preview')).not.toHaveProperty('content');
    t.send({ type: 'map-annotation-preview-dismiss' });
    await expect.poll(() => previewMessages(t.messages).at(-1)).toMatchObject({ items: [] });
    expect(t.messages.some(message => message.type === 'map-annotation-preview-hide')).toBe(true);
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: false, threads, displayMode: 'standard' });
    await tick();
    expect(t.layer()?.querySelector<HTMLButtonElement>('.pin')?.hidden).toBe(false);
  });
  it('switches between bubbles, standard highlights and hidden marks without losing threads or rebuilding pins', async () => {
    const t = await setup();
    const threads = [{ id: 'display', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }];
    const show = (displayMode: string) => t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: false, threads, displayMode });
    show('bubble'); await tick();
    const pin = t.layer()!.querySelector<HTMLButtonElement>('.pin')!;
    expect(pin.hidden).toBe(false);
    show('standard'); await tick();
    expect(pin.hidden).toBe(false);
    expect(t.layer()!.querySelector('.outline[data-mark]')).toBeTruthy();
    show('hidden'); await tick();
    expect(t.win.document.querySelector<HTMLElement>('[data-map-annotation-layer]')!.style.display).toBe('none');
    show('bubble'); await tick();
    expect(t.layer()!.querySelector('.pin')).toBe(pin);
    expect(pin.hidden).toBe(false);
    expect(t.win.document.querySelector<HTMLElement>('[data-map-annotation-layer]')!.style.display).toBe('block');
  });
  it('binds the clicked element without triggering its original action', async () => {
    const t = await setup(); t.init();
    let clicked = false;
    t.win.document.querySelector('#submit')!.addEventListener('click', () => { clicked = true; });
    t.win.document.querySelector<HTMLElement>('#submit')!.click();
    await tick();
    const anchor = t.messages.find(m => m.type === 'map-annotation-selected')?.anchor;
    expect(clicked).toBe(false);
    expect(isAnnotationAnchor(anchor)).toBe(true);
    expect(anchor).toMatchObject({ selector: '#submit', tagName: 'button', pagePath: '/site/index.html', kind: 'element', text: '提交申请' });
    expect(t.messages.some(m => m.type === 'map-annotation-ready')).toBe(true);

  });
  it('reuses marker nodes and cached elements through document and nested scrolling', async () => {
    const t = await setup();
    t.init([{ id: 'smooth', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }], false);
    await expect.poll(() => t.layer()?.querySelector('.pin:not([hidden])')).toBeTruthy();
    const layer = t.layer()!;
    const pin = layer.querySelector('.pin'), box = layer.querySelector('.outline[data-mark]');
    const lookup = vi.spyOn(t.win.document, 'querySelector');
    for (let i = 0; i < 20; i++) t.win.dispatchEvent(new t.win.Event('scroll'));
    await tick();
    expect(layer.querySelector('.pin')).toBe(pin);
    expect(layer.querySelector('.outline[data-mark]')).toBe(box);
    expect(lookup).not.toHaveBeenCalled();
    t.win.document.querySelector('main')!.dispatchEvent(new t.win.Event('scroll', { bubbles: false }));
    lookup.mockClear(); await tick();
    expect(layer.querySelector('.pin')).toBe(pin);
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
  });
  it.each(['fixed', 'sticky'])('tracks a descendant of a %s ancestor during document scrolling', async (position) => {
    const t = await setup();
    const ancestor = t.win.document.querySelector<HTMLElement>('main')!;
    ancestor.style.position = position;
    let scroll = 0;
    const rect = vi.spyOn(t.win.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.hasAttribute('data-map-annotation-layer') ? -scroll : 20;
      return { left: 10, top, right: 210, bottom: top + 40, width: 200, height: 40, x: 10, y: top, toJSON: () => ({}) };
    });
    t.init([{ id: 'viewport', anchor: { pagePath: '/site/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }], false);
    await tick();
    const pin = t.layer()!.querySelector<HTMLElement>('.pin')!;
    const initial = pin.style.transform;
    const lookup = vi.spyOn(t.win.document, 'querySelector');
    scroll = 120;
    t.win.dispatchEvent(new t.win.Event('scroll'));
    await tick();
    expect(initial).toMatch(/,8px\)$/);
    expect(pin.style.transform).toMatch(/,128px\)$/);
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore(); rect.mockRestore();
  });
  it('keeps a pin attached to a stable ID after copy changes and reports removal', async () => {
    const t = await setup(); t.init(); t.win.document.querySelector<HTMLElement>('#submit')!.click(); await tick();
    const anchor = t.messages.find(m => m.type === 'map-annotation-selected')!.anchor;
    t.win.document.querySelector('#submit')!.textContent = '发送申请';
    t.init([{ id: 'thread', anchor }], false); await tick();
    expect(t.layer()?.querySelector('.pin')?.textContent).toBe('1');
    t.win.document.querySelector('#submit')!.remove(); await tick();
    await expect.poll(() => t.messages.filter(m => m.type === 'map-annotation-locations').at(-1)?.missingIds).toEqual(['thread']);

  });
  it('captures exact text plus context and renders a range highlight', async () => {
    const t = await setup(); t.init();
    const el = t.win.document.querySelector('#intro')!, range = t.win.document.createRange();
    range.setStart(el.firstChild!, 5); range.setEnd(el.firstChild!, 11);
    t.win.getSelection()!.addRange(range);
    el.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true })); await tick();
    const anchor = t.messages.find(m => m.type === 'map-annotation-selected')?.anchor;
    expect(anchor).toMatchObject({ kind: 'text', text: '预计三天交付', prefix: '交付周期：', suffix: '，请提前确认。' });
    t.init([{ id: 'quote', anchor }], false); await tick();
    expect(t.layer()?.querySelector('.highlight')).toBeTruthy();

  });
  it('rejects initialization from a different frame and ignores threads on another page', async () => {
    const t = await setup();
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html', enabled: true }, t.win);
    expect(t.layer()).toBeUndefined();
    t.init([{ id: 'foreign', anchor: { pagePath: '/other.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }], false); await tick();
    expect(t.layer()?.querySelector('.pin:not([hidden])')).toBeNull();

  });
  it('restores the same logical page across immutable publishing directories', async () => {
    const t = await setup();
    t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/web-hosting/sites/site1/.versions/revision-2/index.html?v=2', enabled: false,
      threads: [{ id: 'published', anchor: { pagePath: '/web-hosting/sites/site1/index.html', selector: '#submit', tagName: 'button', kind: 'element', elementText: '提交申请' } }] });
    await expect.poll(() => t.layer()?.querySelector('.pin')?.textContent).toBe('1');
    await expect.poll(() => t.messages.filter(m => m.type === 'map-annotation-locations').at(-1)?.missingIds).toEqual([]);
  });
  it('requires a unique semantic match for positional anchors after a content version change', async () => {
    const t = await setup();
    t.init([{ id: 'changed', anchor: { pagePath: '/site/index.html', selector: 'p:nth-of-type(2)', tagName: 'p',
      kind: 'element', elementText: '重复文字', contentVersion: 'previous-version' } }], false);
    await expect.poll(() => t.messages.filter(m => m.type === 'map-annotation-locations').at(-1)?.missingIds).toEqual(['changed']);
    expect(t.layer()?.querySelector('.pin:not([hidden])')).toBeNull();
  });
  it('does not guess between duplicate replacements when a positional target disappears', async () => {
    const t = await setup();
    t.init([{ id: 'duplicate', anchor: { pagePath: '/site/index.html', selector: '#missing', tagName: 'p', kind: 'element', elementText: '重复文字' } }], false);
    await tick();
    expect(t.layer()?.querySelector('.pin:not([hidden])')).toBeNull();
    await expect.poll(() => t.messages.filter(m => m.type === 'map-annotation-locations').at(-1)?.missingIds).toEqual(['duplicate']);

  });
});

it('改写模式回传真实选区序号和坐标，普通批注不携带改写素材', async () => {
  const t = await setup();
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: true, pickingText: true, threads: [] });
  const last = t.win.document.querySelectorAll('p')[2];
  last.click();
  await tick();
  const chosen = t.messages.find(m => m.type === 'map-annotation-selected');
  expect(chosen).toMatchObject({ editText: '重复文字', occurrence: { index: 1, total: 2 },
    rect: { left: 10, top: 20, width: 200, height: 40 } });
  t.init();
  last.click();
  await tick();
  const comment = t.messages.filter(m => m.type === 'map-annotation-selected')[1];
  expect(comment).not.toHaveProperty('editText');
  expect(comment).not.toHaveProperty('occurrence');
});

it('选项和可编辑控件计入同文序号，但不能通过改写选中控件', async () => {
  const t = await setup(win => {
    win.document.body.innerHTML = '<select><option>待处理</option></select><p>待处理</p>'
      + '<div contenteditable="true">待处理</div><textarea>待处理</textarea><svg><text>待处理</text></svg>'
      + '<section>待处理' + '文'.repeat(8000) + '</section>';
  });
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/', enabled: true, pickingText: true, threads: [] });
  const doc = t.win.document;
  doc.querySelector('option')!.click();
  doc.querySelector('div')!.click();
  doc.querySelector('p')!.click();
  await tick();
  expect(t.messages.filter(m => m.type === 'map-annotation-selected')).toMatchObject([
    { editText: '待处理', occurrence: { index: 1, total: 3 } },
  ]);
});

it('点选改写后取消不留下批注草稿标记，普通批注仍有标记', async () => {
  const t = await setup();
  const init = { type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', dualColumn: true };
  const text = t.win.document.querySelector('#intro') as HTMLElement;
  const draftCount = () => t.layer()!.querySelectorAll('.pending-mark').length;
  t.send({ ...init, enabled: true, pickingText: true });
  text.click();
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selected')).toHaveProperty('editId');
  await tick();
  t.send({ ...init, enabled: false, pending: false });
  await tick();
  expect(draftCount()).toBe(0);
  t.send({ ...init, enabled: true });
  text.click();
  await expect.poll(draftCount).toBe(1);
});

it.each(['standard', 'webkit', 'inline'])('点选含内联标签的段落只定位命中文字节点（%s）', async mode => {
  const t = await setup();
  const p = t.win.document.querySelector('p')!;
  p.innerHTML = '37 人，第二批<strong>37</strong>人';
  const num = p.querySelector('strong')!;
  const range = t.win.document.createRange();
  range.setStart(num.firstChild!, 1);
  range.collapse(true);
  if (mode === 'standard') Object.defineProperty(t.win.document, 'caretPositionFromPoint', { value: () => ({ offsetNode: num.firstChild }) });
  if (mode === 'webkit') Object.defineProperty(t.win.document, 'caretRangeFromPoint', { value: () => range });
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: true, pickingText: true, threads: [] });
  (mode === 'inline' ? num : p).click();
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selected'))
    .toMatchObject({ editText: '37', occurrence: { index: 1, total: 2 }, anchor: { prefix: '37 人，第二批', suffix: '人' } });
});

it('划词跨标签时不借用选区之外的同文，批注仍保留原句', async () => {
  const t = await setup();
  const p = t.win.document.querySelector('p')!;
  p.innerHTML = '第<strong>二批，第二批</strong>';
  const range = t.win.document.createRange();
  range.setStart(p.firstChild!, 0);
  range.setEnd(p.lastChild!.firstChild!, 2);
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: true, pickingText: true, threads: [] });
  t.win.getSelection()!.addRange(range);
  p.click();
  await tick();
  const selected = t.messages.find(m => m.type === 'map-annotation-selected');
  expect(selected).toMatchObject({ editText: '', anchor: { text: '第二批' } });
  expect(selected?.occurrence).toBeUndefined();
});

it('网页连续数字按真实选区回传重叠序号', async () => {
  const t = await setup();
  const p = t.win.document.querySelector('p')!;
  p.textContent = '111';
  const range = t.win.document.createRange();
  range.setStart(p.firstChild!, 1);
  range.setEnd(p.firstChild!, 3);
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', enabled: true, pickingText: true, threads: [] });
  t.win.getSelection()!.addRange(range);
  p.click();
  await tick();
  expect(t.messages.find(m => m.type === 'map-annotation-selected'))
    .toMatchObject({ editText: '11', occurrence: { index: 1, total: 2 } });
});

it('改写跟踪划词的真实 Range，收起侧栏后只测量原选区，原字变化后丢弃坐标', async () => {
  const t = await setup();
  const settings = { type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1',
    dualColumn: true, suggestSelection: true, canRewrite: true };
  t.send(settings);
  const last = t.win.document.querySelectorAll('p')[2], range = t.win.document.createRange();
  range.selectNodeContents(last);
  t.win.getSelection()!.addRange(range);
  t.win.document.dispatchEvent(new t.win.Event('selectionchange'));
  const selected = () => t.messages.find(m => m.type === 'map-annotation-selection');
  await expect.poll(selected).toMatchObject({ editId: expect.any(Number), occurrence: { index: 1, total: 2 } });
  const id = selected()!.editId;
  const changes = () => t.messages.filter(m => m.type === 'map-annotation-edit-position');
  t.send({ type: 'map-annotation-dismiss-selection' });
  t.send({ ...settings, editId: id, canRewrite: false });
  await expect.poll(() => changes().at(-1)).toMatchObject({ editId: id, rect: { left: 10, top: 20 } });
  Object.defineProperty(t.win.Range.prototype, 'getBoundingClientRect', { configurable: true,
    value(this: Range) { return { left: this.commonAncestorContainer === last ? 150 : 20, top: 42, width: 200, height: 40 }; } });
  t.win.dispatchEvent(new t.win.Event('resize'));
  await expect.poll(() => changes().at(-1)).toMatchObject({ editId: id, rect: { left: 150, top: 42 } });
  last.textContent = '已由他人修改';
  t.win.dispatchEvent(new t.win.Event('resize'));
  await expect.poll(() => changes().at(-1)).toMatchObject({ editId: id, rect: null });
  t.send(settings);
  await tick();
  expect(changes()).toHaveLength(3);
  expect(changes().every(item => !('text' in item) && !('anchor' in item))).toBe(true);
});

it('点选改写只向本次选区回传位置，取消和版本切换不重放旧坐标', async () => {
  const t = await setup();
  const init = { type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/index.html?v=1', contentVersion: 'a' };
  t.send({ ...init, enabled: true, pickingText: true });
  t.win.document.querySelectorAll('p')[2].click();
  const chosen = () => t.messages.find(m => m.type === 'map-annotation-selected');
  await expect.poll(chosen).toMatchObject({ editId: expect.any(Number) });
  const id = chosen()!.editId as number;
  const position = () => t.messages.filter(m => m.type === 'map-annotation-edit-position');
  t.send({ ...init, editId: id + 1 });
  await tick();
  expect(position()).toHaveLength(0);
  t.send({ ...init, editId: id });
  await expect.poll(position).toHaveLength(1);
  t.send({ ...init, editId: id, contentVersion: 'b' });
  Object.defineProperty(t.win, 'innerWidth', { value: 1200 });
  t.win.dispatchEvent(new t.win.Event('resize'));
  await tick();
  expect(position()).toHaveLength(1);
});

it.each(['p', 'div', 'h2'])('三击 %s 整行跨到下一段起点时，浮条和定位只取本段', async tag => {
  const t = await setup();
  const doc = t.win.document;
  const intro = doc.createElement(tag);
  intro.textContent = '把一份骑行产品需求，变成可演示的作品';
  doc.body.prepend(intro);
  const next = doc.querySelector('#intro')!;
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/', enabled: false, suggestSelection: true, canRewrite: true, threads: [] });
  const range = doc.createRange();
  range.setStart(intro.firstChild!, 0);
  range.setEnd(next.firstChild!, 0);
  t.win.getSelection()!.addRange(range);
  doc.dispatchEvent(new t.win.Event('selectionchange'));
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selection')).toMatchObject({
    anchor: { text: intro.textContent, tagName: tag }, occurrence: { index: 0, total: 1 },
  });
});

it('长段落不截断改写正文，不越过批注锚点长度限制', async () => {
  const t = await setup();
  const doc = t.win.document;
  const intro = doc.querySelector('#intro')!;
  intro.textContent = '骑行路线和休息点。'.repeat(180);
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/', enabled: false, suggestSelection: true, canRewrite: true, threads: [] });
  const range = doc.createRange();
  range.selectNodeContents(intro);
  t.win.getSelection()!.addRange(range);
  doc.dispatchEvent(new t.win.Event('selectionchange'));
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selection')).toMatchObject({
    editText: intro.textContent, occurrence: { index: 0, total: 1 },
  });
  expect(isAnnotationAnchor(t.messages.find(m => m.type === 'map-annotation-selection')?.anchor)).toBe(true);
});

it.each(['div', 'input', 'label', 'h3'])('改写模式点击 %s 能锁定控件组，普通阅读照常勾选', async target => {
  const t = await setup();
  const body = t.win.document.body;
  body.innerHTML = '<div><h3>检查项</h3><label><input type="checkbox" value="im-private"> 甲</label><label><input type=checkbox>乙</label></div><label><input type=checkbox>独立</label>';
  const input = body.querySelector('input')!;
  const init = { type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/', threads: [] };
  t.send({ ...init, enabled: false });
  input.click();
  expect(input.checked).toBe(true);
  t.send({ ...init, enabled: true, pickingText: true });
  body.querySelector<HTMLElement>(target)!.click();
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selected')).toMatchObject({
    choice: { first: 0, total: 3, type: 'checkbox', labels: ['甲', '乙'] },
  });
  expect(JSON.stringify(t.messages.find(m => m.type === 'map-annotation-selected'))).not.toContain('im-private');
  expect(input.checked).toBe(true);
});

it('不同表单的勾选不是同一个单选组，定位不会误选', async () => {
  const t = await setup();
  const body = t.win.document.body;
  body.innerHTML = '<div><form><label><input type="checkbox">甲</label></form><form><label><input type="checkbox">乙</label></form></div>';
  t.send({ type: 'map-annotation-init', siteUrl: 'https://hosting.example/site/', threads: [], enabled: true, pickingText: true });
  const input = body.querySelector('input')!;
  input.click();
  await expect.poll(() => t.messages.find(m => m.type === 'map-annotation-selected')).toMatchObject({
    choice: { unsupported: true },
  });
  expect(input.checked).toBe(false);
});
