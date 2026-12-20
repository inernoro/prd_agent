// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { EmergenceDetail, EmergenceNode } from '@/services/contracts/emergence';
import { DirectionPanel } from '../DirectionPanel';
import { panelDrafts } from '../drafts';
import { useSession, useWorkbench } from '../store';
import { boardTask, toSession } from '../model';

const api = vi.hoisted(() => ({ update: vi.fn(), tree: vi.fn(), copy: vi.fn(), mobile: vi.fn(), make: vi.fn() }));
vi.mock('@/services', async load => ({ ...await load<object>(), updateEmergenceNode: api.update, getEmergenceTree: api.tree, makeEmergenceWork: api.make }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: api.mobile, useBreakpoint: () => ({ isMobile: api.mobile() }) }));
vi.mock('@/lib/clipboard', async load => ({ ...await load<object>(), copyWithFeedback: api.copy }));

const node: EmergenceNode = {
  id: 'chosen', treeId: 't', parentIds: [], nodeType: 'capability', valueScore: 4, difficultyScore: 2, status: 'idea', tags: [], createdAt: '',
  title: '先看名额再报名', description: '场次卡片标注余位', audience: '到店顾客', task: '先选场次，再填资料', unknown: '要不要开放候补',
  notes: [{ id: 'a', kind: 'must', text: '报名后给出回执' }],
  groundingContent: '材料原文不带出', bridgeAssumptions: [], missingCapabilities: [],
};
const detail: EmergenceDetail = {
  tree: { id: 't', focus: '别让顾客填完才发现满员', title: '门店活动报名', isPublic: false, fedCount: 0, useSystem: false, legacy: false, createdAt: '', updatedAt: '' },
  nodes: [node, { ...node, id: 'other', title: '另一个方向' }], canEdit: true, works: [], materials: [],
  messages: [{ role: 'user', id: 'q', text: '讨论记录不带出', refs: [], createdAt: '' }],
  inherited: { chosen: [{ id: 'b', kind: 'limit', text: '已满的场次不可选', fromId: 'seed', fromTitle: '活动' }] },
};

let root: Root;
const host = document.createElement('div');
const get = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
function Selected() {
  const session = useSession();
  return <DirectionPanel direction={session.directions[0]} onClose={() => undefined} />;
}
async function mount(canEdit = true, mobile = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.mobile.mockReturnValue(mobile);
  useWorkbench.setState({ session: toSession({ ...detail, canEdit }) });
  root = createRoot(host);
  panelDrafts.setState(new Map(), true);
  await act(async () => root.render(<MemoryRouter><Selected /></MemoryRouter>));
}
afterEach(async () => {
  await act(async () => root.unmount());
  useWorkbench.setState(useWorkbench.getInitialState());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('只复制已选方向、原话和生效条件，预览与复制的内容相同，不创建网页或其他作品', async () => {
  await mount();
  api.copy.mockResolvedValue(true);
  await act(async () => get('preview-board-task').click());
  const text = get('board-task-text').textContent!;
  for (const part of ['【原话】别让顾客填完才发现满员', '【选定方向】先看名额再报名', '先选场次，再填资料', '到店顾客', '【要求】报名后给出回执',
    '【限制】已满的场次不可选', '【待确认】要不要开放候补', '个人自由画板', '两版可交互', '应该看到什么', '请返回画板链接', '等我选定']) expect(text).toContain(part);
  expect(text).not.toMatch(/另一个方向|材料原文|讨论记录/);
  await act(async () => get('copy-board-task').click());
  expect(api.copy.mock.calls[0][0]).toBe(text);
  expect(api.make).not.toHaveBeenCalled();
});

it('等「只记下」的条件回读到界面后才允许复制', async () => {
  await mount();
  api.copy.mockResolvedValue(true);
  api.update.mockResolvedValue({ success: true });
  let finish!: () => void;
  const extra = { id: 'c', kind: 'limit', text: '禁止重复报名' };
  api.tree.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ success: true, data: { ...detail, nodes: [{ ...node, notes: [...node.notes!, extra] }] } });
  }));
  await act(async () => get('note-limit').click());
  await act(async () => {
    const box = get('note-text');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, extra.text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => get('note-keep').click());
  expect(get('copy-board-task').disabled).toBe(true);
  await act(async () => finish());
  await act(async () => get('copy-board-task').click());
  expect(api.copy.mock.calls[0][0]).toContain('【限制】禁止重复报名');
});

it('条件保存后读取失败，旧请求即便晚到也不能放行过期的任务，重新读取后才能交接', async () => {
  await mount();
  api.update.mockResolvedValue({ success: true });
  let deliverOld!: () => void;
  api.tree.mockImplementationOnce(() => new Promise(resolve => {
    deliverOld = () => resolve({ success: true, data: detail });
  })).mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({
    success: true, data: { ...detail, nodes: [{ ...node, notes: [] }] },
  });
  const oldRequest = useWorkbench.getState().refresh();
  await act(async () => useWorkbench.getState().keepNote('chosen', { remove: 'a' }));
  await act(async () => { deliverOld(); await oldRequest; });
  expect(get('copy-board-task')).toBeNull();
  await act(async () => get('refresh-board-task').click());
  expect(get('copy-board-task').disabled).toBe(false);
  await act(async () => get('preview-board-task').click());
  expect(get('board-task-text').textContent).not.toContain('报名后给出回执');
});

it('手机复制受限时自动展开原文，可以手动选取', async () => {
  await mount(true, true);
  api.copy.mockResolvedValue(false);
  expect(get('board-task-text')).toBeNull();
  await act(async () => get('copy-board-task').click());
  expect(get('board-task-text').textContent).toBe(api.copy.mock.calls[0][0]);
});

it('只读方向不提供交接，旧方向没有原话时只写目标和已有说明', async () => {
  await mount(false);
  expect(get('copy-board-task')).toBeNull();
  const session = toSession({ ...detail, tree: { ...detail.tree, focus: '' }, nodes: [{ ...node, task: undefined }] });
  const text = boardTask(session, session.directions[0]);
  expect(text).not.toContain('【原话】');
  expect(text).toContain('【目标】门店活动报名');
  expect(text).toContain(node.description);
});
