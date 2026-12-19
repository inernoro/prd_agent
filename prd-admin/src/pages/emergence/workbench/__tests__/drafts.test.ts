// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { draftKey, readDraft, rememberEditor, resumeEditor, writeDraft } from '../drafts';
import { useWorkbench } from '../store';

const api = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), start: vi.fn(), remove: vi.fn() }));
vi.mock('@/services', () => ({
  createEmergenceTree: api.create, getEmergenceTree: api.get,
  startEmergenceRun: api.start, deleteEmergenceTree: api.remove,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const current = useWorkbench.getState;
const user = { userId: 'alice', username: 'a', displayName: '甲', role: 'QA' as const };
const accepted = { success: true, data: { treeId: 't' } };
const rejected = { success: false, error: { message: '未受理' } };

beforeEach(() => {
  useAuthStore.setState({ user });
  api.create.mockResolvedValue({ success: true, data: { tree: { id: 't' } } });
  api.get.mockImplementation(async (id: string) => ({
    success: true, data: { tree: { id }, nodes: [], messages: [], materials: [], works: [], canEdit: true },
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  sessionStorage.clear();
  useAuthStore.setState({ user: null });
  current().startNew();
});

it('第一次创建失败留在首页，已建画布但未受理时跟着画布走，成功再清', async () => {
  const draft = '  写四项方案首页，怎么写？\n ';
  current().patch({ draft });
  api.create.mockResolvedValueOnce(rejected);
  await current().launch();
  current().startNew();
  expect(current().draft).toBe(draft);
  expect(api.start).not.toHaveBeenCalled();
  api.start.mockResolvedValueOnce(rejected);
  await current().launch();
  expect(api.start.mock.calls[0][1]).toMatchObject({ kind: 'launch', focus: draft.trim() });
  expect(current().draft).toBe(draft);
  current().startNew();
  expect(current().draft).toBe('');
  await current().open('t');
  expect(current().draft).toBe(draft);
  api.start.mockResolvedValueOnce(accepted);
  await current().launch();
  await current().open('t');
  expect(current().draft).toBe('');
});

it('受理前又写了相同的提问也保留，清空和其他画布互不影响', async () => {
  await current().open('t');
  const draft = '怎么写？';
  current().patch({ draft });
  api.start.mockResolvedValueOnce(accepted);
  const pending = current().ask(draft);
  current().patch({ draft: '换一句' });
  current().patch({ draft });
  await pending;
  await current().open('other');
  expect(current().draft).toBe('');
  await current().open('t');
  expect(current().draft).toBe(draft);
  current().patch({ draft: '' });
  expect(readDraft(draftKey('t'))).toBeUndefined();
});

it('只接续同一浏览位置的有效草稿，不覆盖显式跳转，删除成功才清掉对应画布', async () => {
  const mark = { tree: 't', id: 'd', offset: -5, top: 665 };
  for (const tree of ['t', 'tt']) writeDraft(draftKey(tree, 'd'), { text: '先写一个真实案例', kind: 'limit' });
  rememberEditor('entry', 't', 'd', mark);
  expect(resumeEditor('entry', 't')).toEqual({ node: 'd', mark });
  expect(resumeEditor('link', 't')).toBeUndefined();
  expect(resumeEditor('entry', 'tt')).toBeUndefined();
  api.remove.mockResolvedValueOnce(rejected).mockResolvedValueOnce(accepted);
  await current().remove('t');
  expect(resumeEditor('entry', 't')?.node).toBe('d');
  await current().remove('t');
  expect(resumeEditor('entry', 't')).toBeUndefined();
  expect(readDraft(draftKey('tt', 'd'))?.text).toBe('先写一个真实案例');
});

it('换账号同时清理首页和方向草稿，较晚的创建结果不能写到别人名下', async () => {
  current().patch({ draft: '第一份' });
  writeDraft(draftKey('t', 'a'), { text: '另一份' });
  const pending = current().launch();
  useAuthStore.getState().login({ ...user, userId: 'bob' }, 'test');
  await pending;
  expect(current().draft).toBe('');
  expect(current().session.id).toBe('');
  expect(api.start).not.toHaveBeenCalled();
  useAuthStore.setState({ user });
  expect(readDraft(draftKey(''))).toBeUndefined();
  expect(readDraft(draftKey('t', 'a'))).toBeUndefined();
});

it('损坏、写满和禁用存储都不阻碍继续输入，也不读出已过期的旧句', () => {
  const key = draftKey('')!;
  sessionStorage.setItem(key, '{');
  expect(readDraft(key)).toBeUndefined();
  sessionStorage.setItem(key, JSON.stringify({ text: '旧句', kind: 'constructor' }));
  expect(readDraft(key)?.kind).toBeUndefined();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
  current().patch({ draft: '新句' });
  expect(current().draft).toBe('新句');
  expect(readDraft(key)).toBeUndefined();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('disabled'); });
  expect(readDraft(key)).toBeUndefined();
});
