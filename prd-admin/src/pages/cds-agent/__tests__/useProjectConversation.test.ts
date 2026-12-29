// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fail, ok } from '@/types/api';
import { useProjectConversation } from '../useProjectConversation';
import { CreativeProjectPage } from '../CreativeProjectPage';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/apiClient', () => ({ apiRequest: request }));
vi.mock('@/stores/authStore', () => {
  const getState = () => ({ user: { userId: 'owner' } });
  return { useAuthStore: Object.assign((select: (s: ReturnType<typeof getState>) => unknown) => select(getState()), { getState }) };
});
const layout = vi.hoisted(() => ({ isDesktop: true, isMobile: false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => layout }));
vi.mock('@/components/ui/MarkdownContent', () => ({ MarkdownContent: ({ content }: { content: string }) => content }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));
vi.mock('@/components/ui/ResponsiveDialog', () => ({ ResponsiveDialog: () => null }));
vi.mock('../ProjectStudio', () => ({ ProjectStudio: () => null, PagePreview: () => null }));
vi.mock('../SourceWork', () => ({ useSourceWork: () => ({}) }));

const id = 'a'.repeat(32);
const path = '/api/infra-agent-sessions/' + id;
const opening = path + '?includeSavedDraft=true';
const missingRemote = 'CDS 请求失败：HTTP 404 [session_not_found] agent session not found';
const initial = {
  id, userId: 'owner', clientApp: 'map-cloud-app', status: 'idle', connectionId: 'project-abc',
  cdsProjectId: 'pool', gitRef: 'codex/example', gitRepository: 'org/app', runtimeProfileId: 'paired',
  toolPolicy: 'code-writable-confirm', isArchived: false, timeoutSeconds: 60, cdsSessionId: 'workspace',
  lastError: null as string | null,
  activeTurnStartedAt: null as string | null,
};
const project = {
  id: initial.connectionId, projectId: 'pool', codeProjectId: 'app', codeRuntimeProfileId: 'paired',
  status: 'active', partner: 'cds', partnerBaseUrl: 'https://cds.example.org',
};
let root: Root;
let host: HTMLElement;
let hook: ReturnType<typeof useProjectConversation>;
let current: typeof initial;
let allow: boolean;
const posts = () => request.mock.calls.filter(([, options]) => options.method === 'POST');

function Probe({ target }: { target: string }) {
  hook = useProjectConversation(target, 'owner');
  return null;
}
const mount = (target = id) => act(async () => root.render(createElement(Probe, { target })));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
  layout.isDesktop = true;
  layout.isMobile = false;
  current = { ...initial };
  allow = true;
  request.mockReset().mockImplementation(async (url: string, options: { method: string }) => {
    if (url === path || url === opening) return ok({ item: current });
    if (url === '/api/infra-connections/projects') return ok({ configured: true, items: allow ? [project] : [] });
    if (url.startsWith(path + '/messages?')) return ok({ items: [
      { sessionId: id, content: current.status }, { sessionId: 'other', content: 'unrelated' },
    ] });
    if (options.method === 'POST' && url === path + '/start') {
      current = { ...current, status: 'running', cdsSessionId: 'restored' };
      return ok({ item: current });
    }
    if (options.method === 'POST' && url === path + '/messages') {
      current = { ...current, status: 'running', activeTurnStartedAt: new Date().toISOString() };
      return ok({ item: current });
    }
    throw Error('Unexpected route');
  });
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('只读指定会话，复用原工作区发一次，运行期间更新进度，完成后读取回复并停轮询', async () => {
  current.status = 'stopped';
  await mount();
  expect(hook.messages.map(m => m.content)).toEqual(['stopped']);
  await act(async () => {
    const first = hook.send(' 继续修改 ');
    expect(await hook.send('重复提交')).toBe(false);
    expect(await first).toBe(true);
  });
  expect(posts().map(([url]) => url)).toEqual([path + '/start', path + '/messages']);
  expect(posts()[1][1].body).toEqual({ content: '继续修改' });
  expect(hook.busy).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(hook.progress).toContain('3 秒');
  current = { ...initial };
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(hook.busy).toBe(false);
  expect(hook.progress).toBe('');
  expect(hook.messages.map(m => m.content)).toEqual(['idle']);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { userId: 'another' }, { isArchived: true }, { clientApp: 'inspection' }, { status: 'running' },
  { activeTurnStartedAt: '2026-01-02T03:00:00Z' }, { toolPolicy: 'readonly-auto' }, { status: 'timed_out' },
  { connectionId: 'shared' }, { runtimeProfileId: 'other' }, { manualTakeoverEnabled: true },
])('发送前再次检查项目，状态发生变化时不发消息 %o', async change => {
  await mount();
  current = { ...initial, ...change };
  await act(async () => { expect(await hook.send('不可发送')).toBe(false); });
  expect(posts()).toEqual([]);
});

it('项目撤销授权后不能用共享池代发', async () => {
  await mount();
  allow = false;
  await act(async () => { expect(await hook.send('继续')).toBe(false); });
  expect(hook.error).toContain('授权');
  expect(posts()).toEqual([]);
});

it.each([
  ['project_upstream_key_limit_exceeded', '密钥已达到额度上限'],
  ['project_upstream_unauthorized', '请联系管理员检查线路授权和密钥额度'],
  ['project_upstream_payment_required', '账单或额度'],
  ['project_upstream_rate_limited', '请求频率'],
  ['project_upstream_unavailable', '上游服务暂时不可用'],
  ['project_upstream_request_rejected', '上游服务未接受本次请求'],
  ['project_upstream_output_budget_exceeded', '费用超出了上游可用额度'],
  ['project_delivery_rejected', '未能送达本轮消息'],
  ['project_turn_not_authorized', '本轮修改未获授权'],
  ['gateway_runtime_grant_exhausted', '授权次数已用完'],
  ['project_turn_limit', '本轮修改已用完执行步数'],
  ['claude_agent_sdk_result_error', '核对已保留的草稿'],
  ['codex_turn_failed', '编程工具'],
  ['project_execution_failed', '项目修改中断'],
  ['unrecognized_project_upstream_unauthorized', '原因尚未确认'],
])('只按稳定码解释失败，未知原因不展示诊断，不自动重发 %s', async (code, label) => {
  current = { ...initial, status: 'failed', lastError: '执行失败(' + code + ')：HTTP 403 secret sk-private' };
  await mount();
  expect(hook.error).toContain(label);
  expect(hook.error).toMatch(/请/);
  expect(hook.error).not.toMatch(/HTTP|secret|sk-|登录|_/);
  if (code === 'project_upstream_unauthorized') expect(hook.error).not.toMatch(/切换|已达到额度上限|授权失效/);
  expect(posts()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('失败状态先于具体原因到达时只跟进原轮次，清除活动消息后显示原因', async () => {
  current = { ...initial, status: 'failed', activeTurnStartedAt: new Date().toISOString() };
  await mount();
  expect(hook.busy).toBe(true);
  await act(async () => { expect(await hook.send('暂不发送', 'claude')).toBe(false); });
  current = { ...initial, status: 'failed', lastError: 'project_upstream_rate_limited' };
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(hook.error).toContain('请求频率');
  expect(hook.busy).toBe(false);
  expect(posts()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('失败后重连到了不同项目，不发送新要求', async () => {
  current = { ...initial, status: 'failed' };
  await mount();
  request.mockResolvedValueOnce(ok({ item: current }))
    .mockResolvedValueOnce(ok({ items: [project] }))
    .mockResolvedValueOnce(ok({ item: { ...initial, gitRef: 'another' } }));
  await act(async () => { expect(await hook.send('继续修改', 'claude')).toBe(false); });
  expect(posts().map(([url]) => url)).toEqual([path + '/start']);
  expect(hook.error).toContain('消息未发送');
});

it.each([
  { reason: '执行失败(project_upstream_unauthorized)：HTTP 401 secret', label: '上游服务拒绝', pending: false },
  { reason: missingRemote, label: '重新连接原工作区', pending: true },
])('从原对话重新打开单文件草稿，手动改选 Claude 发送一次，未批准不提交 $label', async ({ reason, label, pending }) => {
  current = { ...initial, status: 'failed', lastError: reason };
  let checking = pending;
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url: string, options: { method: string }) => {
    if (url === path + '/project-draft') return ok({ item: {
      revision: 'draft', base: 'base', executors: ['codex', 'claude'], executor: 'codex', executionStatus: checking ? 'running' : 'failed',
      files: [{ path: 'index.html', previewHtml: '<h1>上一轮草稿</h1>', diff: '+上一轮草稿' }],
    } });
    if (url.startsWith(path + '/messages?')) return ok({ items: [
      { id: 'user', sessionId: id, role: 'user', status: 'completed', content: '原来的要求' },
      { id: 'failed', sessionId: id, role: 'assistant', status: 'failed', content: 'HTTP 401 secret' },
    ] });
    return normal(url, options);
  });
  await act(async () => root.render(createElement(MemoryRouter, {
    initialEntries: ['/cds-agent?sessionId=' + id],
  }, createElement(CreativeProjectPage))));
  const button = (label: string) => [...host.querySelectorAll('button')].find(el => el.textContent === label)!;
  expect(host.querySelector('iframe')?.srcdoc).toContain('上一轮草稿');
  expect(host.textContent).toContain(label);
  expect(host.textContent).not.toMatch(/HTTP|secret|session_not_found|agent session|批准并提交|回收容器/);
  expect(button('Codex').getAttribute('aria-pressed')).toBe('true');
  await act(async () => button(pending ? '刷新草稿' : '刷新对话').click());
  expect(host.querySelector('iframe')?.srcdoc).toContain('上一轮草稿');
  await act(async () => button('Claude').click());
  expect(button('Claude').getAttribute('aria-pressed')).toBe('true');
  await act(async () => {
    const input = host.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '请只改标题');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  if (pending) {
    expect(host.textContent?.match(/正在核对原工作区/g)).toHaveLength(1);
    expect(button('发送').disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(button('发送').disabled).toBe(true);
    checking = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(host.textContent).not.toContain('正在核对原工作区');
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(button('发送').disabled).toBe(false);
  expect(posts()).toHaveLength(0);
  await act(async () => button('发送').click());
  expect(posts().map(([url]) => url)).toEqual([path + '/start', path + '/messages']);
  expect(posts()[1][1].body).toEqual({ content: '请只改标题', executor: 'claude' });
});

const pageButton = (name: string) => [...host.querySelectorAll('button')].find(el => el.textContent === name)!;
function typeRequirement(value: string) {
  return act(async () => {
    const input = host.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function openDesk(read: () => unknown) {
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url: string, options: { method: string }) =>
    [path + '/project-draft', path + '/project-draft?preferSaved=true'].includes(url)
      && options.method === 'GET' ? read() : normal(url, options));
  return act(async () => root.render(createElement(MemoryRouter, {
    initialEntries: ['/cds-agent?sessionId=' + id],
  }, createElement(CreativeProjectPage))));
}
const offline = {
  workspaceUnavailable: true, revision: '', base: '', files: [],
  commit: 'a'.repeat(40), approvedPages: [{ path: 'index.html', previewHtml: '<h1>上次提交的课程</h1>' }],
  verifyPreview: true, wakeUrl: 'https://course.preview.example.org/healthz',
};

it('首次打开项目只读一次会话即可核对同版草稿，点继续编辑才读工作卷', async () => {
  const draft = { revision: 'r1', branch: initial.gitRef, base: 'base',
    files: [{ path: 'index.html', previewHtml: '<h1>云端文件</h1>', diff: '+云端文件' }] };
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url, options) => url === opening
    ? ok({ item: current, savedDraft: { ...draft, fromCheckpoint: true, savedAt: '2026-12-29T03:20:00Z' } })
    : normal(url, options));
  const inspect = vi.fn(() => ok({ item: draft }));
  await openDesk(inspect);
  expect(inspect).not.toHaveBeenCalled();
  expect(host.querySelector('iframe')?.srcdoc).toContain('云端文件');
  expect(host.textContent).toContain('已保存到云端');
  expect(pageButton('做成视频').disabled).toBe(true);
  expect(posts()).toHaveLength(0);
  await act(async () => pageButton('继续编辑').click());
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.filter(([url]) => url.includes('/project-draft')).map(([url]) => url)).toEqual([path + '/project-draft']);
  expect(host.textContent).not.toContain('已保存到云端');
  expect(posts()).toHaveLength(0);
});

it.each(['wrong-branch', 'live', 'not-saved'])('不把不合格的随附草稿当作可审批文件 %s', async reason => {
  const savedDraft = { branch: reason === 'wrong-branch' ? 'other' : current.gitRef,
    fromCheckpoint: reason !== 'live', savedAt: reason === 'not-saved' ? null : '2026-12-29T03:20:00Z',
    files: [{ path: 'index.html', previewHtml: '不能显示' }], revision: 'stale' };
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url, options) => url === opening ? ok({ item: current, savedDraft }) : normal(url, options));
  await openDesk(() => ok({ item: offline }));
  expect(host.querySelector('iframe')?.srcdoc ?? '').not.toContain('不能显示');
  expect(host.textContent).not.toMatch(/批准并提交|回收容器|继续编辑/);
  expect(posts()).toHaveLength(0);
});

it('已保存的页面可读，聚焦输入才连接原工作区，未经连接不会发送或取稿', async () => {
  const draft = { revision: 'first', branch: initial.gitRef, base: 'base', files: [{ path: 'index.html', previewHtml: '<h1>课程草稿</h1>', diff: '+课程草稿' }] };
  let first = true;
  await openDesk(() => ok({ item: first ? { ...draft, fromCheckpoint: true, savedAt: '2026-12-29T03:20:00Z' } : draft }));
  const reads = () => request.mock.calls.filter(([url]) => url.includes('/project-draft')).map(([url]) => url);
  expect(reads()).toEqual([path + '/project-draft?preferSaved=true']);
  expect(host.querySelector('iframe')?.srcdoc).toContain('课程草稿');
  expect(pageButton('做成视频').disabled).toBe(true);
  await typeRequirement('只修改标题');
  expect(pageButton('发送').disabled).toBe(true);
  first = false;
  await act(async () => { host.querySelector('textarea')!.dispatchEvent(new Event('focusin', { bubbles: true })); });
  expect(reads()).toEqual([path + '/project-draft?preferSaved=true', path + '/project-draft']);
  expect(posts()).toHaveLength(0);
  expect(host.querySelector('textarea')?.value).toBe('只修改标题');
  expect(pageButton('发送').disabled).toBe(false);
});

it('离线仅展示本次返回的已提交页面，用户重连前快捷键、发送与视频取稿都不可用', async () => {
  const draft = { revision: 'first', branch: initial.gitRef, base: 'base', files: [{ path: 'index.html', previewHtml: '<h1>未提交草稿</h1>', diff: '+未提交草稿' }] };
  let item: unknown = draft;
  await openDesk(() => ok({ item }));
  expect(host.querySelector('iframe')?.srcdoc).toContain('未提交草稿');
  expect(pageButton('做成视频').disabled).toBe(false);
  const input = host.querySelector('textarea')!;
  await typeRequirement('修改课名');
  expect(pageButton('发送').disabled).toBe(false);
  item = { ...offline, files: draft.files, canRecycle: true, canSyncBase: true, recovering: true };
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新对话与草稿"]')!.click());
  expect(host.textContent).toContain('工作区暂时离线');
  expect(host.textContent).not.toMatch(/查看改动|同步分支|回收容器|批准并提交|做成视频|在线预览|未提交草稿/);
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
  expect(host.querySelector('iframe')?.srcdoc).toContain('上次提交的课程');
  expect(host.querySelector('iframe')?.srcdoc).not.toContain('未提交草稿');
  const wake = host.querySelector('a')!;
  expect(wake.textContent).toBe('打开工作区预览');
  expect(wake.href).toBe(offline.wakeUrl);
  expect(wake.target).toBe('_blank');
  expect(wake.rel).toContain('noreferrer');
  expect(wake.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(input.readOnly).toBe(true);
  expect(pageButton('发送').disabled).toBe(true);
  const calls = request.mock.calls.length;
  await act(async () => {
    pageButton('发送').click();
    for (const keys of [{ ctrlKey: true }, { metaKey: true }])
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...keys }));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(request).toHaveBeenCalledTimes(calls);
  expect(request.mock.calls.some(([url]) => url === offline.wakeUrl || url.includes('/project-draft/'))).toBe(false);
  item = { ...draft, files: [{ path: 'index.html', previewHtml: '<h1>重连后的原稿</h1>', diff: '+重连后的原稿' }] };
  await act(async () => pageButton('重新连接').click());
  expect(host.querySelector('iframe')?.srcdoc).toContain('重连后的原稿');
  expect(host.textContent).not.toMatch(/暂时离线|打开工作区预览|上次提交的课程/);
  expect(input.readOnly).toBe(false);
  expect(pageButton('发送').disabled).toBe(false);
  expect(pageButton('做成视频').disabled).toBe(false);
  expect(posts()).toEqual([]);
});

it('手机上延后挂入的 CDS 浮钮不会挡住查看改动，移走后恢复底距', async () => {
  layout.isDesktop = false;
  layout.isMobile = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const widget = document.createElement('div');
  widget.id = 'cds-widget';
  document.body.append(widget);
  try {
    const item = {
      fromCheckpoint: true, savedAt: '2026-12-29T09:52:00Z', revision: 'first', branch: initial.gitRef,
      base: 'base', files: [{ path: 'README.md', diff: '+草稿' }],
    };
    await openDesk(() => ok({ item }));
    const panel = host.querySelector<HTMLElement>('section[aria-label="作品预览"]')!;
    panel.getBoundingClientRect = () => new DOMRect(16, 122, 358, 536);
    const child = document.createElement('div');
    child.id = 'cds-v13-widget';
    const shadow = child.attachShadow({ mode: 'open' });
    const ball = document.createElement('button');
    ball.className = 'cds-bar';
    ball.getBoundingClientRect = () => new DOMRect(16, 626.8125, 35.1875, 35.1875);
    shadow.append(ball);
    expect(panel.textContent).toContain('查看改动');
    await act(async () => { widget.append(child); });
    expect(panel.style.paddingBottom).toBe('40px');
    await act(async () => { child.remove(); });
    expect(panel.style.paddingBottom).toBe('0px');
    expect(posts()).toEqual([]);
  } finally {
    widget.remove();
  }
});

it('手机无快照时两个面板都能重连，恢复为空草稿后仍可开始第一次创作', async () => {
  layout.isDesktop = false;
  layout.isMobile = true;
  let disconnected = true;
  await openDesk(() => ok({ item: disconnected ? { ...offline, commit: null, approvedPages: null, wakeUrl: null } : null }));
  expect(host.querySelector('iframe,a')).toBeNull();
  expect(host.textContent).not.toMatch(/还没有可预览|从哪一处开始改|打开工作区预览/);
  expect(pageButton('重新连接').closest('section')?.getAttribute('aria-label')).toBe('作品预览');
  await act(async () => pageButton('对话').click());
  expect(pageButton('重新连接').closest('section')?.getAttribute('aria-label')).toBe('项目对话');
  expect(host.textContent).toContain('工作区暂时离线');
  disconnected = false;
  await act(async () => pageButton('重新连接').click());
  expect(host.textContent).toContain('还没有可预览的页面');
  expect(host.querySelector('textarea')?.readOnly).toBe(false);
  expect(posts()).toEqual([]);
  await typeRequirement('制作第一张课程表');
  await act(async () => pageButton('发送').click());
  expect(posts().map(([url]) => url)).toEqual([path + '/messages']);
});

it.each(['撤权', '断网'])('离线重连时遇到%s，清空已提交页面和入口，继续暂停发送', async reason => {
  let first = true;
  await openDesk(() => {
    if (first) return ok({ item: offline });
    if (reason === '撤权') return fail('project_draft_forbidden', '错误原文');
    throw new Error('错误原文');
  });
  expect(host.querySelector('iframe')?.srcdoc).toContain('上次提交的课程');
  first = false;
  await act(async () => pageButton('重新连接').click());
  expect(host.querySelector('iframe,a')).toBeNull();
  expect(host.textContent).not.toMatch(/上次提交的课程|工作区暂时离线|错误原文|还没有可预览/);
  expect(host.textContent).toContain(reason === '撤权' ? '授权已变更' : '暂时无法读取草稿');
  expect(host.querySelector('textarea')?.readOnly).toBe(true);
  expect(posts()).toEqual([]);
});

it('发送时远端工作区连接已失效，提示核对草稿，不把普通未找到误认成工作区失效', async () => {
  await mount();
  request.mockResolvedValueOnce(ok({ item: initial }))
    .mockResolvedValueOnce(ok({ items: [project] }))
    .mockResolvedValueOnce(fail('cds_request_failed', missingRemote));
  await act(async () => { expect(await hook.send('改标题', 'codex')).toBe(false); });
  expect(hook.error).toContain('核对草稿');
  expect(hook.error).toContain('重新发送时会重新连接原工作区');
  expect(hook.error).not.toMatch(/HTTP|session_not_found/);
  current = { ...initial, status: 'failed', lastError: 'HTTP 404 [session_not_found]' };
  await act(async () => hook.refresh());
  expect(hook.error).not.toContain('重新连接原工作区');
  expect(posts()).toHaveLength(1);
});

it('切换时取消旧请求，旧发送函数不再可用，旧巡检仅返回会话信息', async () => {
  await mount();
  const old = hook.send;
  const signal = request.mock.calls[0][1].signal;
  const other = 'b'.repeat(32);
  request.mockResolvedValueOnce(ok({ item: { ...initial, id: other, clientApp: 'inspection' } }));
  await mount(other);
  expect(signal.aborted).toBe(true);
  expect(hook.session?.clientApp).toBe('inspection');
  expect(hook.messages).toEqual([]);
  expect(await old('误发')).toBe(false);
  await act(async () => { expect(await hook.send('误发')).toBe(false); });
  expect(posts()).toEqual([]);
});

it('消息送达未确认时不自动重试，也不展示诊断原文', async () => {
  await mount();
  request.mockResolvedValueOnce(ok({ item: initial }))
    .mockResolvedValueOnce(ok({ items: [project] }))
    .mockResolvedValueOnce(fail('message_dispatch_pending', 'HTTP 502 secret'));
  await act(async () => { expect(await hook.send('继续')).toBe(false); });
  expect(posts()).toHaveLength(1);
  expect(hook.error).toContain('刷新原对话');
  expect(hook.error).not.toMatch(/HTTP|secret/);
  expect(hook.needsRefresh).toBe(true);
  await act(async () => { expect(await hook.send('继续')).toBe(false); });
  expect(posts()).toHaveLength(1);
  await act(async () => hook.refresh());
  expect(hook.needsRefresh).toBe(false);
});

it('超过本轮时限时结束等待并提示恢复原对话', async () => {
  current.status = 'running';
  current.activeTurnStartedAt = new Date(Date.now() - 59_000).toISOString();
  await mount();
  expect(hook.busy).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(hook.busy).toBe(false);
  expect(hook.error).toContain('超时');
  await act(async () => { expect(await hook.send('继续')).toBe(false); });
  expect(posts()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('切换项目后，迟到的重连结果不得触发发送', async () => {
  current.status = 'stopped';
  await mount();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  request.mockResolvedValueOnce(ok({ item: current }))
    .mockResolvedValueOnce(ok({ items: [project] }))
    .mockImplementationOnce(async () => { await wait; return ok({ item: initial }); });
  let delivery!: Promise<boolean>;
  await act(async () => { delivery = hook.send('旧要求'); });
  expect(posts().map(([url]) => url)).toEqual([path + '/start']);
  await mount('');
  finish();
  expect(await delivery).toBe(false);
  expect(posts()).toHaveLength(1);
  expect(hook.messages).toEqual([]);
});
