// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { HistoryDialog, HistoryGrid } from '../HistoryDialog';

const list = vi.hoisted(() => vi.fn());
vi.mock('@/services', async (load) => ({ ...await load<object>(), listEmergenceTrees: list }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }) }));

const tree = (id: string, over: Partial<EmergenceTreeSummary> = {}): EmergenceTreeSummary => ({ id, title: `第 ${id} 次`, nodeCount: 4, directions: 3, quote: '131 次问的是同一句', works: [], updatedAt: '2026-12-04T00:00:00Z', ...over });
const titles = () => [...document.querySelectorAll('[data-testid=history-item] strong')].map((x) => x.textContent);
const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
let host: HTMLElement, root: Root;
class Watch { observe() {} disconnect() {} unobserve() {} }
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('ResizeObserver', Watch); vi.stubGlobal('IntersectionObserver', Watch); list.mockReset(); host = document.body.appendChild(document.createElement('div')); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const show = async (onRemove = vi.fn(async () => true)) => { await act(async () => root.render(<HistoryDialog current="now" onOpen={vi.fn()} onRemove={onRemove} onClose={vi.fn()} />)); await wait(); };
const type = async (text: string) => {
  const box = document.querySelector<HTMLInputElement>('[data-testid=history] input')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text); box.dispatchEvent(new Event('input', { bubbles: true })); });
  await wait(300);
};

it('能一页页往前翻，翻页时新冒出来的不会列两遍', async () => {
  list.mockImplementation(async (page: number) => ({ success: true, data: { total: 4, items: page === 1 ? [tree('now'), tree('3'), tree('2')] : [tree('2'), tree('1')] } }));
  await show();
  expect(titles(), '正开着的这次不列').toEqual(['第 3 次', '第 2 次']);
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid=history-more]')!.click());
  await wait();
  expect(titles()).toEqual(['第 3 次', '第 2 次', '第 1 次']);
  expect(document.querySelector('[data-testid=history-more]')).toBeNull();
});

it('按词去服务端找，没找到说清楚是哪个词', async () => {
  list.mockImplementation(async (_page: number, _size: number, q: string) => ({ success: true, data: q ? { total: 0, items: [] } : { total: 12, items: [tree('1')] } }));
  await show();
  await type('移轴');
  expect(list).toHaveBeenLastCalledWith(1, expect.any(Number), '移轴');
  expect(document.querySelector('[data-testid=history]')!.textContent).toContain('没有找到「移轴」');
  await type('');
  expect(titles()).toEqual(['第 1 次']);
});

it('读不出来就说读不出来，不说没做过', async () => {
  list.mockResolvedValue({ success: false, data: null, error: { code: 'X', message: '网络断了' } });
  await show();
  expect(document.querySelector('[role=alert]')!.textContent).toContain('网络断了');
  expect(document.body.textContent).not.toContain('做过的涌现会出现在这里');
});

it('竖图整张放进横框，背后垫同一张，横图看顶上；没有封面图的网页把页面缩小', async () => {
  list.mockResolvedValue({ success: true, data: { total: 3, items: [tree('竖', { works: ['video'], imageUrl: '/v.png' }), tree('横', { works: ['web'], imageUrl: '/w.png' }), tree('页', { works: ['web'], page: { id: 's', siteUrl: 'https://x.test/i.html' } })] } });
  await show();
  const [tall, wide, page] = [...document.querySelectorAll('.emw-cover')], load = (box: Element, w: number, h: number) => act(async () => {
    const img = box.querySelector('img')!; Object.defineProperties(img, { naturalWidth: { value: w }, naturalHeight: { value: h } }); img.dispatchEvent(new Event('load'));
  });
  await load(tall, 1080, 1920); await load(wide, 1280, 800);
  expect([...tall.querySelectorAll('img')].map(img => [img.className, img.hasAttribute('data-tall'), img.getAttribute('src')])).toEqual([['emw-behind', false, '/v.png'], ['', true, '/v.png']]);
  expect(wide.querySelector('img')!.hasAttribute('data-tall')).toBe(false);
  expect(readFileSync('src/pages/emergence/workbench/workbench.css', 'utf8'), '竖图不裁').toMatch(/img\[data-tall\] \{ object-fit: contain;/);
  expect(page.querySelector('.emw-cover-page')).not.toBeNull();
  expect(page.querySelector('q')).toBeNull();
});

it('封面用做出来的作品，图坏了退回行星和原文', async () => {
  list.mockResolvedValue({ success: true, data: { total: 2, items: [tree('有', { works: ['poster'], imageUrl: '/p.png' }), tree('无')] } });
  await show();
  const [made, plain] = [...document.querySelectorAll('.emw-cover')];
  expect(made.querySelector('img')!.getAttribute('src')).toBe('/p.png');
  expect(made.querySelector('q')).toBeNull();
  expect(plain.querySelector('q')!.textContent).toContain('131 次');
  await act(async () => { made.querySelector('img')!.dispatchEvent(new Event('error')); });
  expect(made.querySelector('img')).toBeNull();
  expect(made.querySelector('q')).not.toBeNull();
  expect(made.textContent).toContain('海报');
});

it('首页展示画布截图和有顺序的替代文字，旧画布可以照常打开', async () => {
  const open = vi.fn();
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:canvas-preview';
    static revokeObjectURL = revokeObjectURL;
  });
  const items = [tree('多', { directions: 4 }), tree('旧', { directions: 1 })];
  const names = '先做验证、再看边界、补齐材料、对齐验收';
  const previews = new Map([['多', { image: new Blob([], { type: 'image/webp' }), description: names }]]);
  await act(async () => root.render(<HistoryGrid row items={items} previews={previews} onOpen={open} />));
  const [many, legacy] = document.querySelectorAll('[data-testid=recent-canvas]');
  expect(many.querySelector('img')?.getAttribute('src')).toBe('blob:canvas-preview');
  expect(many.querySelector('img')?.alt).toBe(`画布方向依次为 ${names}`);
  expect(legacy.querySelector('img')).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('[data-session=多]')!.click());
  expect(open).toHaveBeenCalledWith('多');
  await act(async () => root.render(null));
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:canvas-preview');
});
