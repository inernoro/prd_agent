// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fail, ok } from '@/types/api';
import { useProjectConversation } from '../useProjectConversation';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/apiClient', () => ({ apiRequest: request }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({ user: { userId: 'owner' } }) } }));

const id = 'a'.repeat(32);
const path = '/api/infra-agent-sessions/' + id;
const initial = {
  id, userId: 'owner', clientApp: 'map-cloud-app', status: 'idle', connectionId: 'project-abc',
  cdsProjectId: 'pool', gitRef: 'codex/example', gitRepository: 'org/app', runtimeProfileId: 'paired',
  toolPolicy: 'code-writable-confirm', isArchived: false, timeoutSeconds: 60, cdsSessionId: 'workspace',
  activeTurnStartedAt: null as string | null,
};
const project = {
  id: initial.connectionId, projectId: 'pool', codeProjectId: 'app', codeRuntimeProfileId: 'paired',
  status: 'active', partner: 'cds', partnerBaseUrl: 'https://cds.example.org',
};
let root: Root;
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
  root = createRoot(document.createElement('div'));
  current = { ...initial };
  allow = true;
  request.mockReset().mockImplementation(async (url: string, options: { method: string }) => {
    if (url === path) return ok({ item: current });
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
