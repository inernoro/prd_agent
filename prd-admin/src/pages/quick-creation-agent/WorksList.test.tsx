// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorksList } from './WorksList';
import type { QcWork } from './types';

let host: HTMLDivElement;
let root: Root;
const open = vi.fn();
const web: QcWork = {
  runId: 'web', title: '给新同事的课程', kind: 'web', templateId: 'book', summary: '章节已生成',
  status: 'done', publishStatus: 'done', updatedAt: '2026-12-19T08:00:00Z',
};
const works: QcWork[] = [
  web,
  { ...web, runId: 'video', title: '竖屏短片', kind: 'video', aspect: 'portrait', status: 'paused', publishStatus: 'none', posterUrl: '/still.webp' },
  { ...web, runId: 'trial', title: '培训试看', kind: 'video', status: 'trial-ready', publishStatus: 'none' },
  { ...web, runId: 'retry', title: '重新保存', publishStatus: 'failed' },
];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  open.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const ids = () => Array.from(host.querySelectorAll<HTMLElement>('[data-run-id]'), row => row.dataset.runId);
const choose = (label: string) => {
  const target = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.startsWith(label));
  expect(target).toBeDefined();
  act(() => target!.click());
};

it('状态筛选区分暂停、待确认和保存失败，点击竖屏封面打开原任务', () => {
  act(() => root.render(<WorksList works={works} total={4} templates={[]} onOpen={open} />));
  expect(ids()).toEqual(['web', 'video', 'trial', 'retry']);
  expect(host.querySelectorAll('h1')).toHaveLength(0);
  choose('需要处理');
  expect(ids()).toEqual(['trial', 'retry']);
  choose('进行中');
  expect(ids()).toEqual(['video']);
  const cover = host.querySelector<HTMLImageElement>('[data-card-aspect=portrait] img')!;
  expect(cover.getAttribute('src')).toBe('/still.webp');
  act(() => cover.click());
  expect(open.mock.calls).toEqual([['video']]);
  choose('已发布');
  expect(ids()).toEqual(['web']);
});

it('总数大于已取列表时标记最近，筛选为空可以回到已有作品', () => {
  act(() => root.render(<WorksList works={[web]} total={12} templates={[]} onOpen={open} />));
  choose('需要处理');
  expect(host.textContent).toContain('这个分类下暂时没有作品');
  choose('最近');
  expect(ids()).toEqual(['web']);
});

it('区分读取中、读取失败和真正的空列表', () => {
  for (const feedback of ['正在读取作品', '暂时无法读取作品', null]) {
    act(() => root.render(<WorksList works={[]} total={feedback ? null : 0} feedback={feedback} templates={[]} onOpen={open} />));
    expect(host.textContent).toContain(feedback ?? '还没有作品');
    if (feedback) expect(host.textContent).not.toContain('还没有作品');
  }
});
