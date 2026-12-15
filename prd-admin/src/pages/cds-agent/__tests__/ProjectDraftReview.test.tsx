// @vitest-environment jsdom
import { type ReactNode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectDraftReview } from '../ProjectDraftReview';
import { type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { fail, ok } from '@/types/api';

const inspect = vi.hoisted(() => vi.fn());
const recycle = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/infraAgentSessions', () => ({ reviewProjectDraft: inspect, recycleProject: recycle }));
vi.mock('../ProjectStudio', () => ({ ProjectStudio: () => null }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));
vi.mock('@/components/ui/ResponsiveDialog', () => ({
  ResponsiveDialog: ({ open, actions }: { open: boolean; actions: ReactNode }) => open ? actions : null,
}));

const session = { id: 'mine', status: 'idle', connectionId: 'project-test', cdsSessionId: 'workspace', updatedAt: 'today' } as InfraAgentSessionView;
const failed = { ...session, status: 'failed', clientApp: 'map-cloud-app', toolPolicy: 'code-writable-confirm', runtimeProfileId: 'paired' };
const draft = { branch: 'codex/test', revision: 'first', base: 'initial', files: [{ path: 'index.html', previewHtml: '当前画面', diff: '+当前画面' }] };
let root: Root;
let host: HTMLElement;
const render = (busy = false, current = session) => act(async () => root.render(
  <ProjectDraftReview busy={busy} session={current}>
    {state => <div data-verified={state.verified}>{state.draft?.files[0]?.previewHtml}{state.actions}</div>}
  </ProjectDraftReview>,
));
const find = (name: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.includes(name));
const click = (name: string) => act(async () => { find(name)!.click(); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  recycle.mockReset();
  inspect.mockReset().mockResolvedValue(ok({ item: draft }));
  host = document.createElement('div');
  root = createRoot(host);
});
it('回收和核验草稿不会批准提交，成功后读取同一对话', async () => {
  inspect.mockResolvedValue(ok({ item: { ...draft, canRecycle: true } }));
  recycle.mockResolvedValue(ok({ item: { revision: draft.revision, previous: 'one', current: 'two' } }));
  await render();
  await click('回收容器');
  expect(recycle).not.toHaveBeenCalled();
  await click('保留草稿并回收');
  expect(recycle).toHaveBeenCalledWith('mine', 'first');
  expect(inspect.mock.calls).toEqual([['mine'], ['mine']]);
  expect(host.textContent).toContain('容器已更换');
});

it('核对未完成时不允许批准，容器未变不能宣称已恢复', async () => {
  inspect.mockResolvedValue(ok({ item: { ...draft, canRecycle: true, recovering: true } }));
  recycle.mockResolvedValue(ok({ item: { revision: draft.revision, previous: 'one', current: 'one' } }));
  await render();
  expect(find('查看改动')).toBeUndefined();
  await click('核对恢复结果');
  await click('确认核对');
  expect(host.textContent).toContain('尚未确认');
  expect(host.textContent).not.toContain('容器已更换');
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('正在修改时可看上一版，原审批失效，版本读取失败不会沿用旧页面', async () => {
  await render();
  await click('查看改动');
  expect(find('批准并提交')).toBeDefined();
  await render(true);
  expect(host.textContent).toContain('当前画面');
  expect(host.querySelector('[data-verified="true"]')).toBeNull();
  expect(find('批准并提交')).toBeUndefined();
  inspect.mockResolvedValueOnce(fail('forbidden', '无法读取'));
  await render();
  expect(host.textContent).not.toContain('当前画面');
  expect(find('刷新草稿')).toBeDefined();
  expect(inspect.mock.calls.every(args => args.length === 1)).toBe(true);
});

it('查看、取消均不提交，提交只能使用亲自核对的版本，并保留画面', async () => {
  await render();
  await click('查看改动');
  await click('继续修改');
  expect(inspect.mock.calls).toEqual([['mine']]);
  await click('查看改动');
  inspect.mockResolvedValueOnce(ok({ item: { ...draft, commit: 'committed', files: [] } }));
  await click('批准并提交');
  expect(inspect.mock.calls).toEqual([['mine'], ['mine', 'first']]);
  expect(host.textContent).toContain('当前画面');
  expect(host.textContent).toContain('已提交');
  expect(find('批准并提交')).toBeUndefined();
});

it('在审阅期间有新版本，必须重开审阅，不能把批准交给另一版', async () => {
  await render();
  await click('查看改动');
  inspect.mockResolvedValueOnce(ok({ item: { ...draft, revision: 'other' } }));
  await render(false, { ...session, updatedAt: 'tomorrow' });
  expect(find('批准并提交')).toBeUndefined();
  expect(inspect.mock.calls).toEqual([['mine'], ['mine']]);
});

it.each([
  { isArchived: true }, { activeTurnStartedAt: 'today' }, { manualTakeoverEnabled: true },
  { toolPolicy: 'readonly-auto' }, { clientApp: 'other' }, { runtimeProfileId: null },
  { cdsSessionId: null }, { connectionId: 'shared' },
])('失败后不能在未经授权或未结束的对话中读取草稿 %o', async change => {
  await render(false, { ...failed, ...change });
  expect(inspect).not.toHaveBeenCalled();
  expect(find('查看改动')).toBeUndefined();
});

it('失败时原审批失效，只读查看保留的文件，重连但新轮未成功时仍不能批准或回收', async () => {
  inspect.mockResolvedValue(ok({ item: { ...draft, canRecycle: true } }));
  await render();
  await click('查看改动');
  expect(find('批准并提交')).toBeDefined();
  await render(false, failed);
  expect(find('批准并提交')).toBeUndefined();
  expect(find('回收容器')).toBeUndefined();
  expect(host.textContent).toContain('当前画面');
  await click('查看改动');
  expect(find('关闭')).toBeDefined();
  expect(find('批准并提交')).toBeUndefined();
  inspect.mockResolvedValue(ok({ item: { ...draft, canRecycle: true, executionStatus: 'failed' } }));
  await render(false, session);
  await click('查看改动');
  expect(find('批准并提交')).toBeUndefined();
  expect(find('回收容器')).toBeUndefined();
  expect(inspect.mock.calls).toEqual([['mine'], ['mine'], ['mine']]);
  expect(recycle).not.toHaveBeenCalled();
});

it('失败后只读核对覆盖三分钟，到期停下仍可手动刷新，离开时停止核对', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValue(ok({ item: { ...draft, canRecycle: true, executionStatus: 'running' } }));
  await render(false, failed);
  await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
  expect(host.textContent).toContain('正在核对原工作区');
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(host.textContent).toContain('仍未确认');
  expect(find('回收容器')).toBeUndefined();
  expect(find('批准并提交')).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  expect(inspect).toHaveBeenCalledTimes(21);
  await click('刷新草稿');
  expect(host.textContent).toContain('正在核对原工作区');
  await render(false, { ...failed, isArchived: true });
  expect(vi.getTimerCount()).toBe(0);
  expect(inspect).toHaveBeenCalledTimes(22);
  expect(inspect.mock.calls.every(args => args.length === 1)).toBe(true);
  expect(recycle).not.toHaveBeenCalled();
});
