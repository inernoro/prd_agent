// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KnowledgePicker } from './KnowledgePicker';

const api = vi.hoisted(() => ({ snapshot: vi.fn(), entries: vi.fn(), stores: vi.fn(), recent: vi.fn() }));
vi.mock('@/services/real/quickCreation', () => ({ addKnowledgeAttachment: api.snapshot }));
vi.mock('@/services/real/documentStore', () => ({
  listDocumentStoresWithPreview: api.stores,
  listKnowledgeEntriesPaged: api.entries,
  listRecentDocumentEntries: api.recent,
}));

let host: HTMLDivElement;
let root: Root;
const pick = vi.fn();
const close = vi.fn();
const ok = (items: unknown[]) => ({ success: true, data: { items, total: items.length } });
const click = async (title: string) => {
  const button = Array.from(document.querySelectorAll('button')).find(b => b.title === title || b.textContent === title);
  expect(button?.disabled, title).toBe(false);
  await act(async () => { button!.click(); });
};
const entry = (id: string) => ({ id, title: '教材' + id, fileSize: 128 });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  api.recent.mockResolvedValue(ok([{ ...entry('A'), storeName: '个人', storeId: 'mine' }]));
  api.stores.mockImplementation(async (_page, _limit, { scope }) =>
    ok([{ name: scope === 'mine' ? '个人' : '项目团队', id: scope, documentCount: 3 }]));
  api.entries.mockResolvedValue(ok([entry('B'), entry('C'), entry('D')]));
  api.snapshot.mockImplementation(async id => ({ success: true, data: { id, kind: 'kb', status: 'ready', name: '教材' + id } }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('一层弹窗跨最近和团队勾选，第四篇有提示，确认之前不创建附件', async () => {
  await act(async () => root.render(<KnowledgePicker items={[]} onPick={pick} onClose={close} />));
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.querySelector<HTMLButtonElement>('[data-qc="kb-picker-confirm"]')?.disabled).toBe(true);
  await click('个人 / 教材A');
  await click('项目团队');
  await click('项目团队 / 教材B');
  await click('项目团队 / 教材C');
  await click('项目团队 / 教材D');
  expect(document.body.textContent).toContain('最多选 3 篇');
  expect(api.snapshot).not.toHaveBeenCalled();
  await click('放入 3 篇');
  expect(api.snapshot.mock.calls).toEqual([['A', 'mine'], ['B', 'team'], ['C', 'team']]);
  expect(pick.mock.calls[0][0].map((item: { knowledge: unknown }) => item.knowledge)).toEqual([
    { entryId: 'A', storeId: 'mine' }, { entryId: 'B', storeId: 'team' }, { entryId: 'C', storeId: 'team' },
  ]);
});
it('单篇读取失败时原输入不动，保留选择且只重试失败稿件', async () => {
  await act(async () => root.render(<KnowledgePicker items={[]} onPick={pick} onClose={close} />));
  await click('个人 / 教材A');
  await click('项目团队');
  await click('项目团队 / 教材B');
  api.snapshot.mockResolvedValueOnce({ success: true, data: { id: 'a' } })
    .mockResolvedValueOnce({ success: false, error: { message: '暂时读不到' } });
  await click('放入 2 篇');
  expect(document.body.textContent).toContain('教材B」未能放入');
  expect(pick).not.toHaveBeenCalled();
  await click('放入 2 篇');
  expect(api.snapshot.mock.calls).toEqual([['A', 'mine'], ['B', 'team'], ['B', 'team']]);
  expect(pick).toHaveBeenCalledTimes(1);
});
it('关闭选材后焦点回到入口，下一次 Tab 不会回到页面开头', async () => {
  const trigger = document.createElement('button');
  host.before(trigger);
  try {
    trigger.focus();
    await act(async () => root.render(<KnowledgePicker items={[]} trigger={trigger} onPick={pick}
      onClose={() => root.render(null)} />));
    await click('取消');
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(api.snapshot).not.toHaveBeenCalled();
  } finally {
    trigger.remove();
  }
});
it('弹窗刚移入焦点时按 Escape 也能立即关闭，且只关闭一次', async () => {
  // 直接在首个焦点事件里按键，覆盖弹层进入键盘栈之前的时序。
  const escape = (target: Element) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const onFocus = (event: FocusEvent) => {
    if (!(event.target instanceof HTMLElement) || !event.target.closest('[role="dialog"]')) return;
    document.removeEventListener('focusin', onFocus);
    escape(event.target);
  };
  document.addEventListener('focusin', onFocus);
  try {
    await act(async () => root.render(<KnowledgePicker items={[]} onPick={pick} onClose={close} />));
    expect(close).toHaveBeenCalledTimes(1);
    // 完全挂载后交由弹窗自身处理，不能再触发第二次。
    close.mockClear();
    await act(async () => { escape(document.activeElement!); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(api.snapshot).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener('focusin', onFocus);
  }
});
it('重开已有选择，取消不改变原稿，也不重复请求', async () => {
  const existing = { id: 'saved', name: '教材A', knowledge: { entryId: 'A', storeId: 'mine' }, meta: '个人' };
  await act(async () => root.render(<KnowledgePicker items={[{ ...existing, kind: 'kb', status: 'ready' }]} onPick={pick} onClose={close} />));
  expect(document.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
  await click('个人 / 教材A');
  await click('取消');
  expect(api.snapshot).not.toHaveBeenCalled();
  expect(pick).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
it('快速切回最近使用会丢弃过期的跨库响应', async () => {
  let resolve!: (value: unknown) => void;
  api.entries.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => root.render(<KnowledgePicker items={[]} onPick={pick} onClose={close} />));
  await click('项目团队');
  await click('最近使用');
  await act(async () => { resolve(ok([entry('B')])); });
  expect(document.body.textContent).toContain('教材A');
  expect(document.body.textContent).not.toContain('教材B');
});
