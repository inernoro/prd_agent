// @vitest-environment jsdom
import { type ReactNode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectDraftReview } from '../ProjectDraftReview';
import { type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { fail, ok } from '@/types/api';

const inspect = vi.hoisted(() => vi.fn());
const openDraft = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
vi.mock('@/components/web-hosting/sourceDownload', () => ({ saveBlobAsFile: save }));
const recycle = vi.hoisted(() => vi.fn());
const checkRecovery = vi.hoisted(() => vi.fn());
const sync = vi.hoisted(() => vi.fn());
const projects = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/infraConnections', () => ({ listCodeProjects: projects }));
vi.mock('@/services/real/apiClient', () => ({ apiRequest: sync }));
// 普通项目预览不依赖课程服务。即使独立课程目录读取失败，已核对的链接也须保留。
vi.mock('@/services/real/projectLessons', () => ({ getProjectLessons: async () => fail('UNAVAILABLE', '课程暂不可用') }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: {} }));
vi.mock('@/services/real/infraAgentSessions', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/real/infraAgentSessions')>(),
  openProjectDraft: openDraft, reviewProjectDraft: inspect, downloadProjectDraft: download,
  recycleProject: recycle, checkProjectRecovery: checkRecovery,
}));
vi.mock('../ProjectStudio', () => ({ ProjectStudio: () => null }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));
vi.mock('@/components/ui/ResponsiveDialog', () => ({
  ResponsiveDialog: ({ open, actions, content }: { open: boolean; actions: ReactNode; content: ReactNode }) =>
    open ? <>{content}{actions}</> : null,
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
  checkRecovery.mockReset();
  sync.mockReset();
  projects.mockReset().mockResolvedValue(ok({ items: [] }));
  inspect.mockReset().mockResolvedValue(ok({ item: draft }));
  openDraft.mockReset().mockImplementation((id: string) => inspect(id));
  download.mockReset();
  save.mockReset();
  host = document.createElement('div');
  root = createRoot(host);
});
const saved = { ...draft, savedAt: '2026-12-29T03:20:00Z', fromCheckpoint: true, canRecycle: true, canSyncBase: true };

it('打开已保存版本和下载不连接工作区，只有用户要求续改时才恢复实时权限', async () => {
  openDraft.mockResolvedValueOnce(ok({ item: saved }));
  const blob = new Blob(['files']);
  download.mockResolvedValue({ blob, fileName: 'draft.zip' });
  await render();
  expect(openDraft).toHaveBeenCalledWith('mine');
  expect(host.textContent).toContain('已保存到云端');
  expect(find('回收容器')).toBeUndefined();
  await click('查看改动');
  expect(find('同步分支')).toBeUndefined();
  expect(find('批准并提交')).toBeUndefined();
  await click('下载改动');
  expect(download).toHaveBeenCalledWith('mine', draft.revision);
  expect(save).toHaveBeenCalledWith(blob, 'draft.zip');
  expect(inspect).not.toHaveBeenCalled();
  await click('关闭');
  await click('继续编辑');
  expect(inspect.mock.calls).toEqual([['mine']]);
  await click('查看改动');
  expect(find('批准并提交')).toBeDefined();
});

it('回收中新设备能核对和下载同一份文件，不能批准、同步或再次回收', async () => {
  vi.useFakeTimers();
  openDraft.mockResolvedValueOnce(ok({ item: { ...saved, recovering: true } }));
  checkRecovery.mockResolvedValueOnce(ok({ item: { revision: draft.revision, previous: 'one', current: 'two' } }));
  await render();
  await click('查看改动');
  expect(find('下载改动')).toBeDefined();
  expect(host.textContent).not.toMatch(/继续编辑|批准并提交|回收容器|同步分支/);
  expect(inspect).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(checkRecovery).toHaveBeenCalledTimes(1);
  expect(inspect.mock.calls).toEqual([['mine']]);
  expect(recycle).not.toHaveBeenCalled();
  expect(host.textContent).toContain('容器已更换');
});

const restored = {
  ...draft, container: 'two', volumeMounted: true, executionStatus: 'completed', savedAt: saved.savedAt,
};

it('回收确认带回已核对的同版工作卷，关闭旧核对框，避免重复读工作器', async () => {
  vi.useFakeTimers();
  openDraft.mockResolvedValueOnce(ok({ item: { ...saved, recovering: true } }));
  checkRecovery.mockResolvedValueOnce(ok({ item: { revision: draft.revision, previous: 'one', current: 'two', draft: restored } }));
  await render(false, { ...session, gitRef: draft.branch });
  await click('查看改动');
  expect(find('下载改动')).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(host.textContent).toContain('容器已更换');
  expect(host.textContent).not.toMatch(/下载改动|批准并提交|回收容器/);
  expect(host.querySelector('[data-verified="true"]')).not.toBeNull();
  await click('查看改动');
  expect(find('批准并提交')).toBeDefined();
  expect(inspect).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(checkRecovery).toHaveBeenCalledTimes(1);
});

it.each([
  { revision: 'other' }, { container: 'one' }, { volumeMounted: false }, { fromCheckpoint: true },
  { branch: 'codex/other' }, { recovering: true }, { executionStatus: 'failed' }, { files: [] },
])('回执草稿缺少原版本、挂载或新实例证据时重新核对 %j', async invalid => {
  vi.useFakeTimers();
  openDraft.mockResolvedValueOnce(ok({ item: { ...saved, recovering: true } }));
  checkRecovery.mockResolvedValueOnce(ok({ item: {
    revision: draft.revision, previous: 'one', current: 'two', draft: { ...restored, ...invalid },
  } }));
  inspect.mockResolvedValueOnce(fail('forbidden', 'unauthorized'));
  await render(false, { ...session, gitRef: draft.branch });
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(inspect.mock.calls).toEqual([['mine']]);
  expect(host.querySelector('[data-verified="true"]')).toBeNull();
  expect(host.textContent).not.toMatch(/批准并提交|回收容器|容器已更换/);
  expect(recycle).not.toHaveBeenCalled();
});

it('短期排队每四秒串行核对，长队列退避，任何阶段都不会再发回收', async () => {
  vi.useFakeTimers();
  openDraft.mockResolvedValueOnce(ok({ item: { ...saved, recovering: true } }));
  checkRecovery.mockResolvedValue(ok({ pending: true }));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(checkRecovery).toHaveBeenCalledTimes(15);
  await act(async () => vi.advanceTimersByTimeAsync(14_999));
  expect(checkRecovery).toHaveBeenCalledTimes(15);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(checkRecovery).toHaveBeenCalledTimes(16);
  expect(recycle).not.toHaveBeenCalled();
});

it('保存证据缺失不能升级为可写草稿，重新连接被拒绝时也不能保留旧页面', async () => {
  openDraft.mockResolvedValueOnce(ok({ item: { ...saved, savedAt: null } }));
  inspect.mockResolvedValueOnce(ok({ item: { ...saved, workspaceUnavailable: true, warning: '原卷未就绪' } }))
    .mockResolvedValueOnce(fail('project_draft_forbidden', 'HTTP 403'));
  await render();
  expect(host.textContent).not.toMatch(/当前画面|已保存到云端|查看改动|回收容器/);
  await click('刷新草稿');
  expect(host.textContent).toContain('原卷未就绪');
  await click('重新连接');
  expect(host.textContent).toContain('项目授权已变更');
  expect(host.textContent).not.toMatch(/当前画面|已保存到云端|查看改动|回收容器|HTTP/);
});

it('下载期间对话已经换版，迟到的文件不交给浏览器', async () => {
  openDraft.mockResolvedValueOnce(ok({ item: saved }));
  let complete!: (value: unknown) => void;
  download.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  await render();
  await click('查看改动');
  await click('下载改动');
  expect(find('正在下载')?.disabled).toBe(true);
  await render(true);
  await act(async () => complete({ blob: new Blob(['old']), fileName: 'old.zip' }));
  expect(save).not.toHaveBeenCalled();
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
  vi.useFakeTimers();
  checkRecovery.mockResolvedValue(ok({ item: { revision: draft.revision, previous: 'one', current: 'one' } }));
  await render();
  expect(find('查看改动')).toBeUndefined();
  expect(find('核对恢复结果')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(checkRecovery).toHaveBeenCalledTimes(1);
  expect(recycle).not.toHaveBeenCalled();
  expect(host.textContent).toContain('尚未确认');
  expect(host.textContent).not.toContain('容器已更换');
});

it('收到排队回执后只复核原草稿，恢复前不能审批，恢复后不重复回收', async () => {
  vi.useFakeTimers();
  const active = { ...draft, canRecycle: true };
  inspect.mockResolvedValueOnce(ok({ item: active })).mockResolvedValueOnce(ok({ item: { ...active, recovering: true } }));
  recycle.mockResolvedValue(ok({ pending: true }));
  checkRecovery.mockResolvedValueOnce(ok({ pending: true })).mockResolvedValueOnce(ok({
    item: { previous: 'one', current: 'two', revision: draft.revision },
  }));
  await render();
  await click('回收容器');
  await click('保留草稿并回收');
  expect(host.textContent).toContain('自动核对草稿');
  expect(find('查看改动')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(find('查看改动')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(find('查看改动')).toBeDefined();
  expect(host.textContent).toContain('容器已更换');
  expect(recycle).toHaveBeenCalledTimes(1);
  expect(checkRecovery).toHaveBeenCalledTimes(2);
  expect(inspect.mock.calls.every(call => call.length === 1)).toBe(true);
});

it.each([
  ['project_recycle_not_replaced', '专用容器未能更换'],
  ['project_recycle_queue_timeout', '启动排队超时'],
])('容器切换时只有核对记录仍可恢复，确认失败且旧卷完整后必须由用户重新发起 %s', async (code, message) => {
  vi.useFakeTimers();
  inspect.mockResolvedValueOnce(ok({ item: { ...draft, files: [], canRecycle: true, recovering: true } }))
    .mockResolvedValueOnce(ok({ item: { ...draft, canRecycle: true } }));
  checkRecovery.mockResolvedValue(fail(code, '错误原文'));
  await render();
  expect(host.textContent).toContain('自动核对草稿');
  expect(find('批准并提交')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(host.textContent).toContain(message);
  expect(host.textContent).not.toContain('错误原文');
  expect(host.textContent).not.toContain('容器已更换');
  expect(find('回收容器')).toBeDefined();
  expect(recycle).not.toHaveBeenCalled();
});

it('离开原对话时停止核对，过期响应不得写入新对话', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValueOnce(ok({ item: { ...draft, canRecycle: true, recovering: true } }));
  await render();
  await render(false, { ...session, id: 'other' });
  await act(async () => vi.advanceTimersByTimeAsync(25_000));
  expect(checkRecovery).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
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

const published = { ...draft, commit: 'a'.repeat(40), files: [], verifyPreview: true, previewUrl: 'https://old.example.org/' };
const liveUrl = 'https://preview.example.org/ride.html';

it.each([
  'http://course.example.org/healthz', 'https://user@course.example.org/healthz',
  'https://course.example.org:8443/healthz', 'https://course.example.org/healthz?next=x',
  'https://course.example.org/healthz#', 'https://course.example.org/../healthz',
  'https://course.example.org/', 'https://localhost/healthz', '//course.example.org/healthz',
])('离线时地址不符合公开工作区入口约定，仅允许手动重新连接 %s', async wakeUrl => {
  inspect.mockResolvedValue(ok({ item: { ...published, workspaceUnavailable: true, wakeUrl } }));
  await render();
  expect(host.querySelector('a')).toBeNull();
  expect(find('重新连接')).toBeDefined();
  expect(host.querySelector('[data-verified="true"]')).toBeNull();
  expect(sync).not.toHaveBeenCalled();
});

it('原简单模式也暂停发送，不能沿用同一版本已读的草稿文件，恢复后才解除', async () => {
  const notify = vi.fn();
  const view = (updatedAt: string) => act(async () => root.render(
    <ProjectDraftReview session={{ ...session, updatedAt }} onReadBlocked={notify} />,
  ));
  await view('first');
  expect(find('查看改动')).toBeDefined();
  inspect.mockResolvedValueOnce(ok({ item: {
    ...draft, workspaceUnavailable: true, files: [], canRecycle: true, canSyncBase: true, recovering: true,
  } }));
  await view('next');
  expect(notify).toHaveBeenLastCalledWith(session.id);
  expect(host.textContent).not.toMatch(/查看改动|同步分支|核对恢复结果|批准并提交/);
  await click('重新连接');
  expect(notify).toHaveBeenLastCalledWith(null);
  expect(find('查看改动')).toBeDefined();
  expect(inspect.mock.calls).toEqual([['mine'], ['mine'], ['mine']]);
});

it('审批只提交一次，CDS 仍在显示旧首页时只给部署进度，核对到同一提交才可打开页面', async () => {
  vi.useFakeTimers();
  const project = { ...session, cdsProjectId: 'pool', gitRef: 'codex/test' };
  projects.mockResolvedValue(ok({ items: [{ id: project.connectionId, projectId: 'pool', codeProjectId: 'app',
    partner: 'cds', status: 'active', partnerBaseUrl: 'https://cds.example.org' }] }));
  await render(false, project);
  await click('查看改动');
  inspect.mockResolvedValueOnce(ok({ item: published }));
  sync.mockResolvedValueOnce(ok({ commit: published.commit, previewUrl: null }))
    .mockResolvedValueOnce(ok({ commit: published.commit, previewUrl: liveUrl }));
  await click('批准并提交');
  expect(host.textContent).toContain('预览准备中');
  expect(host.textContent).not.toContain('打开在线预览');
  expect(host.querySelector('a')?.href).toBe('https://cds.example.org/branches/app?focusRef=codex%2Ftest');
  expect(sync).toHaveBeenCalledWith(expect.stringContaining('/mine/project-draft/preview?commit=' + published.commit),
    expect.objectContaining({ method: 'GET' }));
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(host.querySelector('a')?.href).toBe(liveUrl);
  expect(host.textContent).toContain('打开在线预览');
  expect(host.textContent).not.toContain('查看部署');
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(sync).toHaveBeenCalledTimes(2);
  expect(inspect.mock.calls).toEqual([['mine'], ['mine', 'first']]);
});

it('改了提交或撤销授权后立即停止核对，不能显示旧链接', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValue(ok({ item: published }));
  sync.mockResolvedValueOnce(ok({ commit: 'different', previewUrl: liveUrl }))
    .mockResolvedValueOnce(fail('project_draft_forbidden', '内部诊断'));
  await render();
  expect(host.textContent).toContain('提交已变化');
  await click('刷新草稿');
  expect(host.textContent).toContain('授权已变更');
  expect(host.querySelector('a')).toBeNull();
  expect(projects).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(sync).toHaveBeenCalledTimes(2);
});

it('标明应用部署、首页、资源的核对进度，全部通过后才出现入口', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValue(ok({ item: published }));
  for (const stage of ['version', 'entry', 'assets']) {
    sync.mockResolvedValueOnce(ok({ commit: published.commit, previewUrl: null, stage }));
  }
  sync.mockResolvedValueOnce(ok({ commit: published.commit, previewUrl: liveUrl }));
  await render();
  for (const step of ['等待新版本部署', '正在核对应用首页', '正在核对应用资源']) {
    expect(host.textContent).toContain(step);
    expect(host.textContent).not.toContain('打开在线预览');
    await act(async () => vi.advanceTimersByTimeAsync(10000));
  }
  expect(host.querySelector('a')?.href).toBe(liveUrl);
  expect(sync).toHaveBeenCalledTimes(4);
});

it('网络超时后核对有上限，手动继续只读原提交', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValue(ok({ item: published }));
  sync.mockRejectedValue(new Error('诊断信息'));
  await render();
  expect(host.textContent).toContain('暂时无法连接预览');
  await act(async () => vi.advanceTimersByTimeAsync(900000));
  expect(sync).toHaveBeenCalledTimes(29);
  expect(host.querySelector('a')).toBeNull();
  sync.mockResolvedValueOnce(ok({ commit: published.commit, previewUrl: liveUrl }));
  await click('重新核对');
  expect(host.querySelector('a')?.href).toBe(liveUrl);
  expect(inspect.mock.calls).toEqual([['mine']]);
});

it('切换对话时撤销尚未返回的核对，迟到的地址不能覆盖新草稿', async () => {
  vi.useFakeTimers();
  inspect.mockResolvedValueOnce(ok({ item: published }));
  let resolve!: (value: unknown) => void;
  sync.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render();
  const signal = sync.mock.calls[0][1].signal;
  await render(false, { ...session, id: 'other' });
  expect(signal.aborted).toBe(true);
  await act(async () => { resolve(ok({ commit: published.commit, previewUrl: liveUrl })); });
  expect(host.querySelector('a')).toBeNull();
  expect(host.textContent).toContain('查看改动');
});

it('窄屏收起补充文字时仍可读出改动数量和预览分支，审批前不显示在线入口', async () => {
  await render();
  expect(find('查看改动')?.textContent).toBe('查看改动 · 1 个文件');
  expect(host.querySelector('a')).toBeNull();
  await click('查看改动');
  expect(host.textContent).toContain('1 个文件');
  const previewUrl = 'https://branch.example.com/ride.html';
  inspect.mockResolvedValueOnce(ok({ item: { ...draft, commit: '0123456789abcdef', previewUrl, files: [] } }));
  await click('批准并提交');
  expect(host.textContent).toContain('已提交 01234567 · CDS 分支');
  expect(host.querySelector('a')?.getAttribute('href')).toBe(previewUrl);
  expect(host.querySelector('a')?.textContent).toBe('打开在线预览');
  expect(find('查看改动')).toBeUndefined();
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

const syncable = { ...draft, canSyncBase: true, executionStatus: 'completed' };
const synced = { ...syncable, base: '0123456789abcdef', revision: 'second' };

it('仅有分支同步授权时显示入口，独立同步后必须重开核对，批准只用新版本', async () => {
  await render();
  await click('查看改动');
  expect(find('同步分支')).toBeUndefined();
  inspect.mockResolvedValue(ok({ item: syncable }));
  sync.mockResolvedValue(ok({ item: synced }));
  await render(false, { ...session, updatedAt: 'next' });
  await click('查看改动');
  await click('同步分支');
  expect(sync).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenCalledWith('/api/infra-agent-sessions/mine/project-draft/sync-base',
    expect.objectContaining({ method: 'POST', body: { revision: 'first' } }));
  expect(host.textContent).toContain('已同步到分支版本 01234567');
  expect(host.textContent).toContain('草稿未提交，请重新查看改动');
  expect(find('批准并提交')).toBeUndefined();
  expect(inspect.mock.calls).toEqual([['mine'], ['mine']]);
  await click('查看改动');
  expect(host.textContent).toContain('基于 01234567');
  inspect.mockResolvedValueOnce(ok({ item: { ...synced, commit: 'published' } }));
  await click('批准并提交');
  expect(inspect.mock.calls.at(-1)).toEqual(['mine', 'second']);
});

it('失败草稿可同步基线，但不恢复审批和回收权限', async () => {
  inspect.mockResolvedValue(ok({ item: { ...syncable, executionStatus: 'failed' } }));
  sync.mockResolvedValue(ok({ item: { ...synced, executionStatus: 'failed', canRecycle: true } }));
  await render(false, failed);
  await click('查看改动');
  await click('同步分支');
  expect(host.textContent).toContain('已同步到分支版本 01234567');
  await click('查看改动');
  expect(find('批准并提交')).toBeUndefined();
  expect(find('回收容器')).toBeUndefined();
  expect(host.querySelector('[data-verified="true"]')).toBeNull();
  expect(inspect.mock.calls).toEqual([['mine']]);
});

it.each([
  [fail('project_draft_conflict', 'HTTP 409 secret'), '版本有冲突'],
  [fail('project_branch_unavailable', 'HTTP 503 secret'), '暂时无法读取远端分支'],
  [fail('project_draft_sync_unconfirmed', 'HTTP 503 secret'), '尚未确认'],
  [fail('project_draft_forbidden', 'HTTP 403 secret'), '项目授权已变更'],
  [ok({ item: { ...synced, revision: 'first' } }), '尚未确认'],
  [ok({ item: { ...synced, branch: 'other' } }), '尚未确认'],
  [ok({ item: { ...synced, executionStatus: 'failed' } }), '尚未确认'],
])('冲突或返回不可信时保留原草稿，刷新前不能提交 %s', async (response, label) => {
  inspect.mockResolvedValue(ok({ item: syncable }));
  sync.mockResolvedValue(response);
  await render();
  await click('查看改动');
  await click('同步分支');
  expect(host.textContent).toContain(label);
  expect(host.textContent).toContain('当前画面');
  expect(host.textContent).not.toMatch(/HTTP|secret/);
  expect(find('批准并提交')).toBeUndefined();
  expect(find('刷新草稿')).toBeDefined();
  expect(inspect.mock.calls).toEqual([['mine']]);
});

it('失败草稿同步未确认，可在核对框里刷新，但不能批准或回收', async () => {
  inspect.mockResolvedValue(ok({ item: { ...syncable, executionStatus: 'failed' } }));
  sync.mockRejectedValue(new Error('HTTP 502 secret'));
  await render(false, failed);
  await click('查看改动');
  await click('同步分支');
  expect(host.textContent).toContain('尚未确认');
  expect(host.textContent).not.toMatch(/HTTP|secret/);
  await click('刷新草稿');
  await click('查看改动');
  expect(find('同步分支')!.disabled).toBe(false);
  expect(find('批准并提交')).toBeUndefined();
  expect(find('回收容器')).toBeUndefined();
  expect(inspect.mock.calls).toEqual([['mine'], ['mine']]);
  expect(sync).toHaveBeenCalledTimes(1);
});

it('同步中阻止连点和并发批准，迟到结果不能覆盖更新后的对话', async () => {
  inspect.mockResolvedValue(ok({ item: syncable }));
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  sync.mockImplementationOnce(async () => { await wait; return ok({ item: synced }); });
  await render();
  await click('查看改动');
  const button = find('同步分支')!;
  const approve = find('批准并提交')!;
  await act(async () => { button.click(); button.click(); approve.click(); });
  expect(host.textContent).toContain('正在同步分支');
  expect(host.textContent).not.toContain('正在提交');
  expect(approve.disabled).toBe(true);
  expect(sync).toHaveBeenCalledTimes(1);
  expect(inspect.mock.calls).toEqual([['mine']]);
  inspect.mockResolvedValue(ok({ item: { ...syncable, base: 'newer', revision: 'third' } }));
  await render(false, { ...session, updatedAt: 'next' });
  await act(async () => { finish(); await wait; });
  await click('查看改动');
  expect(host.textContent).toContain('基于 newer');
  expect(host.textContent).not.toContain('01234567');
});
