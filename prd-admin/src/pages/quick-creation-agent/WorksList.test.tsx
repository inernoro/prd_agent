// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { WorksList } from './WorksList';
import type { QcWork } from './types';

const works: QcWork[] = [
  ['a', 'video', 'trial-ready', 'none'],
  ['b', 'web', 'queued', 'none'],
  ['c', 'video', 'running', 'none'],
  ['d', 'web', 'done', 'done'],
  ['e', 'web', 'done', 'failed'],
].map(([runId, kind, status, publishStatus]) => ({
  runId, kind, status, publishStatus, title: runId, templateId: '', summary: '', updatedAt: '',
} as QcWork));

const host = document.createElement('div');
const root = createRoot(host);
const open = vi.fn();
const create = vi.fn();
function render(items: QcWork[], total = items.length) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  act(() => root.render(<WorksList works={items} total={total} templates={[]} onOpen={open} onCreate={create} />));
}
function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(b => b.textContent === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}
const ids = () => [...host.querySelectorAll('button[data-run-id]')].map(b => b.getAttribute('data-run-id'));

afterEach(() => {
  act(() => root.render(null));
  host.remove();
  vi.unstubAllGlobals();
});

it('类型和状态组合筛选，状态数跟随类型，并保留打开和新建操作', () => {
  render(works);
  click('视频');
  expect(ids()).toEqual(['a', 'c']);
  click('进行中1');
  expect(ids()).toEqual(['c']);
  click('网页');
  expect(ids()).toEqual(['b']);
  click('已发布1');
  expect(ids()).toEqual(['d']);
  click('需要处理1');
  expect(ids()).toEqual(['e']);
  click('视频');
  expect(ids()).toEqual(['a']);
  act(() => host.querySelector<HTMLButtonElement>('[data-run-id]')!.click());
  expect(open).toHaveBeenCalledWith('a');
  click('新建');
  expect(create).toHaveBeenCalledOnce();
});

it('仅筛选最近记录时说明范围，刷新时保留条件，空结果可同时清除两项筛选', () => {
  render(works, 90);
  expect(host.textContent).toContain('仅显示和筛选最近 5 个任务');
  click('已发布1');
  click('视频');
  expect(ids()).toEqual([]);
  expect(host.textContent).toContain('最近的任务中没有符合条件的作品');
  render([...works, { ...works[3], kind: 'video', runId: 'f' }], 90);
  expect(ids()).toEqual(['f']);
  render(works, 90);
  click('清除筛选');
  expect(ids()).toEqual(['a', 'b', 'c', 'd', 'e']);
});

function search(text: string) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索作品标题"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

it('按标题搜索并同步状态数，清空搜索保留类型和状态，清除筛选重置全部', () => {
  const items = works.map((work, i) => ({ ...work, title: ['MAP 试片', 'MAP 网页', 'Map 预告', '指南', '月报'][i] }));
  render(items);
  search('  mAp  ');
  expect(ids()).toEqual(['a', 'b', 'c']);
  click('进行中2');
  click('视频');
  expect(ids()).toEqual(['c']);
  const input = search('试片');
  expect(ids()).toEqual([]);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click());
  expect(ids()).toEqual(['c']);
  search('试片');
  click('清除筛选');
  expect(input.value).toBe('');
  expect(ids()).toEqual(['a', 'b', 'c', 'd', 'e']);
  search('指南');
  expect(ids()).toEqual(['d']);
  render([...items, { ...items[3], runId: 'f' }]);
  expect(ids()).toEqual(['d', 'f']);
  search('  ');
  expect(ids()).toHaveLength(6);
});
