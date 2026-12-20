// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KnowledgeMatches } from '../KnowledgeMatches';

const search = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/knowledgeAsk', () => ({ searchKnowledge: search }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let target: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  target = document.createElement('div');
  root = createRoot(target);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  search.mockReset();
});

const show = async (query: string) => {
  await act(async () => root.render(<MemoryRouter>
    <KnowledgeMatches key={query} query={query} />
  </MemoryRouter>));
};
const wait = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const hits = (count: number) => ({
  success: true, data: {
    items: Array.from({ length: count }, (_, i) => ({
      title: '安排 ' + i, entryId: 'file/' + i, storeId: 'vol+1', storeName: '青竹市集',
      excerpt: '文'.repeat(80) + '北门集合',
    })), total: count, hasMore: false, storeCount: 1,
  },
});

it('连续输入只搜索停下来的词，正文高亮靠近可视开头，点击能打开指定文档', async () => {
  search.mockResolvedValue(hits(6));
  await show('北'); await wait(300);
  await show('北门'); await wait(325);
  expect(search).toHaveBeenCalledOnce();
  expect(search.mock.calls[0][0]).toEqual({ query: '北门', scope: 'all', page: 1 });
  expect(target.querySelectorAll('a')).toHaveLength(3);
  expect(target.querySelector('p mark')?.textContent).toBe('北门');
  expect(target.querySelector('p')!.textContent!.indexOf('北门')).toBeLessThan(15);
  expect(target.querySelector('a')!.getAttribute('href')).toBe('/document-store?store=vol%2B1&entry=file%2F0');
  await act(async () => target.querySelector('button')!.click());
  expect(target.querySelectorAll('a')).toHaveLength(6);
});

it('切换搜索词时取消在途请求，新查询失败能重试，旧响应不覆盖空结果', async () => {
  let resolve!: (result: ReturnType<typeof hits>) => void;
  search.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(hits(0));
  await show('北门'); await wait(325);
  const signal = search.mock.calls[0][1];
  await show('东门'); await wait(325);
  expect(signal.aborted).toBe(true);
  expect(target.querySelector('[role=alert]')).toBeTruthy();
  await act(async () => target.querySelector('button')!.click());
  await wait(325);
  await act(async () => resolve(hits(3)));
  expect(target.querySelectorAll('a')).toHaveLength(0);
  expect(target.textContent).toContain('未找到相关文档');
});
