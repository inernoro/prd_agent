// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { DocBrowser } from '../DocBrowser';

it('提问并排时给正文让宽，仍可手动展开章节，离开时还原原有偏好', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const widths = new Set<() => void>();
  let width = 680;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: ResizeObserverCallback) {}
    private tick = () => this.notify([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    observe() { widths.add(this.tick); }
    disconnect() { widths.delete(this.tick); }
    unobserve() { this.disconnect(); }
  });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  const entry = { id: 'memo', title: '复盘.md', contentType: 'text/markdown', sourceType: 'text', isFolder: false, fileSize: 80 };
  const load = async () => ({ text: '# 数据\n今年\n\n## 总结\n正文', fileUrl: null, contentType: entry.contentType });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (docked: boolean) => act(async () => {
    root.render(<MemoryRouter><DocBrowser entries={[entry]} selectedEntryId="memo" onSelectEntry={() => {}}
      unifiedHeader={{ dockedAsk: docked }} loadContent={load} /></MemoryRouter>);
  });
  const change = async (next: number) => act(async () => {
    width = next;
    for (const notify of Array.from(widths)) notify();
  });
  const chapters = () => host.querySelector('[aria-label="本页章节导航"]');
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}本页章节"]`);
  const key = 'doc-browser-right-collapsed';
  try {
    await render(true);
    expect(chapters()).toBeTruthy();
    sessionStorage.setItem('doc-browser-toc-width', '310');
    await change(669);
    expect(chapters()).toBeNull();
    await change(670);
    expect(chapters()).toBeTruthy();
    sessionStorage.removeItem('doc-browser-toc-width');
    await change(386);
    expect(chapters()).toBeNull();
    expect(button('显示')?.getAttribute('aria-pressed')).toBe('false');
    expect(sessionStorage.getItem(key)).toBeNull();
    await change(680);
    expect(chapters()).toBeTruthy();
    await change(386);
    await act(async () => button('显示')!.click());
    expect(chapters()).toBeTruthy();
    await change(374);
    expect(chapters()).toBeTruthy();
    await render(false);
    expect(chapters()).toBeTruthy();
    await render(true);
    expect(chapters()).toBeNull();
    await render(false);
    expect(chapters()).toBeTruthy();
    await act(async () => button('收起')!.click());
    await render(true);
    await change(680);
    await render(false);
    expect(chapters()).toBeNull();
    expect(sessionStorage.getItem(key)).toBe('1');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    sessionStorage.removeItem(key);
    sessionStorage.removeItem('doc-browser-toc-width');
    if (scroll) HTMLElement.prototype.scrollIntoView = scroll;
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
