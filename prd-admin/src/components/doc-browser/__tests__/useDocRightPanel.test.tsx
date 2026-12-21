// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readTocWidth, useDocRightPanel } from '../useDocRightPanel';

const pref = 'doc-browser-right-collapsed';
const widthKey = 'doc-browser-toc-width';
let width: number;
const observers = new Set<() => void>();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Reader({ entry, comments }: { entry?: string; comments: boolean }) {
  const { columnsRef, collapsed, setCollapsed } = useDocRightPanel(entry, comments);
  return <div ref={columnsRef}>
    <button aria-pressed={!collapsed} onClick={() => setCollapsed(!collapsed)}>章节</button>
    <button onClick={() => setCollapsed(false)}>批注</button>
  </div>;
}
const render = (entry?: string, comments = false) => act(() => root.render(<Reader entry={entry} comments={comments} />));
const open = () => host.querySelector('button')?.getAttribute('aria-pressed') === 'true';
const click = (index = 0) => act(() => host.querySelectorAll('button')[index].click());
const resize = (next: number) => act(() => {
  width = next;
  observers.forEach(fn => fn());
});

beforeEach(() => {
  width = 548;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private update: () => void) {}
    observe() { observers.add(this.update); }
    disconnect() { observers.delete(this.update); }
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  sessionStorage.removeItem(pref);
  sessionStorage.removeItem(widthKey);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(observers.size).toBe(0);
});

it('提问占用正文时默认收起章节，关闭问答恢复，窗口变宽立即归还空间', () => {
  render();
  expect(open()).toBe(true);
  expect(observers.size).toBe(0);
  render('doc');
  expect(open()).toBe(false);
  resize(748);
  expect(open()).toBe(true);
  resize(548);
  expect(open()).toBe(false);
  render();
  expect(open()).toBe(true);
  expect(sessionStorage.getItem(pref)).toBeNull();
});

it('可以临时展开，直到关闭或换文档，仍保留平时的收起偏好', () => {
  render();
  click();
  expect(sessionStorage.getItem(pref)).toBe('1');
  render('a');
  click();
  expect(open()).toBe(true);
  resize(820);
  resize(548);
  expect(open()).toBe(true);
  render('b');
  expect(open()).toBe(false);
  click();
  render();
  expect(open()).toBe(false);
  expect(sessionStorage.getItem(pref)).toBe('1');
});

it('正在查看批注时不自动收起，已经收起时也可由批注主动打开', () => {
  render('a', true);
  expect(open()).toBe(true);
  click();
  expect(open()).toBe(false);
  click(1);
  expect(open()).toBe(true);
  render();
  expect(open()).toBe(true);
  expect(sessionStorage.getItem(pref)).toBeNull();
});

it('按真实的章节列偏好计算，个人宽度过大和无效时仍有边界', () => {
  sessionStorage.setItem(widthKey, '无效');
  expect(readTocWidth()).toBe(210);
  sessionStorage.setItem(widthKey, '890');
  expect(readTocWidth()).toBe(480);
  width = 890;
  render('a');
  expect(open()).toBe(false);
  sessionStorage.setItem(widthKey, '30');
  resize(890);
  expect(readTocWidth()).toBe(160);
  expect(open()).toBe(true);
});
