// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBuilderAgent } from '../useBuilderAgent';

// 只替代 HTTP 传输和当前账号，连接、会话及审批全部走产品 service。
const auth = vi.hoisted(() => ({ user: { userId: 'u' } }));
const request = vi.hoisted(() => vi.fn());
vi.mock('@/stores/authStore', () => ({ useAuthStore: (selector: (s: typeof auth) => unknown) => selector(auth) }));
vi.mock('@/services/real/apiClient', () => ({ apiRequest: request }));

const base = '/api/infra-agent-sessions';
const ok = (data: unknown) => ({ success: true, data, error: null });
const connection = (id: string) => ({ id, partner: 'cds', projectId: id, status: 'active', scopes: ['shared-service:deploy', 'deployment:stream'] });
const profile = { id: 'rp', runtime: 'claude-sdk', model: '测试配置', isDefault: true, hasApiKey: true };
const date = (seq: number) => new Date(1000 * seq).toISOString();
const event = (seq: number, type: string, payload: object) => ({ id: String(seq), sessionId: 's', seq, type, payloadJson: JSON.stringify(payload), createdAt: date(seq) });
const row = (role: string, content: string, seq: number) => ({ id: String(seq), sessionId: 's', role, content, status: 'completed', createdAt: date(seq) });
const posts = () => request.mock.calls.filter(([, init]) => init.method === 'POST').map(([url]) => url);
let root: Root, agent: ReturnType<typeof useBuilderAgent>;
let links: ReturnType<typeof connection>[], rows: ReturnType<typeof row>[], events: ReturnType<typeof event>[];
let session: { id: string; userId: string; connectionId: string; cdsProjectId: string; status: string; cdsSessionId: string; toolPolicy: string };
let healthy: number, failSend: boolean;

function Panel({ scope }: { scope: string }) { agent = useBuilderAgent(scope); return null; }
const show = (scope = 'tree/a') => act(async () => root.render(<Panel scope={scope} />));
const send = (text = '先比较两版') => act(async () => { expect(await agent.send(text)).toBe(true); });
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1700); });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  localStorage.clear();
  auth.user.userId = 'u';
  healthy = 1;
  failSend = false;
  links = [connection('c'), { ...connection('x'), status: 'revoked' }, connection('z')];
  session = { id: 's', userId: 'u', connectionId: 'c', cdsProjectId: 'c', status: 'idle', cdsSessionId: '', toolPolicy: 'code-writable-confirm' };
  events = []; rows = [];
  request.mockImplementation(async (url: string, { method, body }) => {
    if (url === '/api/infra-connections') return ok({ items: links });
    if (url === '/api/infra-agent-runtime-profiles') return ok({ items: [profile] });
    if (url === base + '/runtime-status') return ok({ diagnostics: { healthyCount: healthy } });
    if (url === base + '?limit=100') return ok({ items: [session] });
    if (url === base && method === 'POST') return ok({ item: session });
    if (url === base + '/s/start') return ok({ item: session = { ...session, cdsSessionId: 'remote' } });
    if (url === base + '/s/messages' && method === 'POST') {
      if (failSend) return { success: false, error: { code: 'message_dispatch_pending', message: 'private diagnostic' } };
      rows.push(row('user', body.content, rows.length + 1));
      return ok({ item: session = { ...session, status: 'running' } });
    }
    if (url === base + '/s/messages?limit=200') return ok({ items: rows });
    if (url.startsWith(base + '/s/events?')) return ok({ items: events });
    if (url === base + '/s/tool-approvals/q') return ok({ item: session });
    throw Error('unexpected request');
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  request.mockReset();
});

it('打开只读项目，首次发送防连点，按真实顺序启动，增量 HTML 落库后不重复，下一轮复用', async () => {
  await show();
  expect(agent.connections.map(c => c.id)).toEqual(['c', 'z']);
  expect(posts()).toEqual([]);
  await act(async () => { expect(await Promise.all([agent.send('做两版'), agent.send('做两版')])).toEqual([true, false]); });
  expect(posts()).toEqual([base, base + '/s/start', base + '/s/messages']);
  expect(request.mock.calls.find(([url]) => url === base)?.[1].body).toMatchObject({ connectionId: 'c', runtimeProfileId: 'rp', toolPolicy: 'code-writable-confirm' });
  expect(agent.busy).toBe(true);
  events.push(event(2, 'text_delta', { text: '<section>' }));
  await tick();
  expect(agent.messages.at(-1)?.content).toBe('<section>');
  const html = '<section>余位 2</section>';
  events.push(event(3, 'done', { finalText: html }));
  rows.push(row('assistant', html, 3));
  session.status = 'idle';
  await tick();
  expect(agent.messages.map(m => m.content)).toEqual(['做两版', html]);
  expect(agent.busy).toBe(false);
  await send('采用第二版');
  expect(posts()).toEqual([base, base + '/s/start', base + '/s/messages', base + '/s/messages']);
  expect(agent.messages.at(-1)?.role).toBe('user');
  expect(JSON.stringify(localStorage)).not.toContain('采用第二版');
});

it.each(['allow', 'deny'] as const)('只接受当前工具的明确决定 %s，回执晚到也不会重复提交', async decision => {
  await show(); await send();
  events.push(event(2, 'tool_call', { status: 'waiting', approvalId: 'q', toolName: 'write', argsSummary: '活动页', risk: 'dangerous' }));
  await tick();
  expect(agent.approvals[0]).toMatchObject({ approvalId: 'q', argsSummary: '活动页' });
  expect(posts()).toHaveLength(3);
  await act(async () => {
    expect(await agent.approve('wrong', decision)).toBe(false);
    expect(await agent.approve('q', decision)).toBe(true);
  });
  expect(await agent.approve('q', decision)).toBe(false);
  expect(request).toHaveBeenCalledWith(base + '/s/tool-approvals/q', { method: 'POST', body: { decision } });
  expect(posts()).toHaveLength(4);
  events.push(event(3, 'tool_result', { approvalId: 'q', decision }), event(4, 'done', { finalText: '已回复' }));
  await tick();
  expect(agent.approvals).toEqual([]);
  expect(agent.messages.at(-1)?.content).toBe('已回复');
});

it('项目、方向和账号隔离，回到原方向恢复消息，禁止读取错配的会话', async () => {
  await show(); await send();
  await act(async () => agent.selectConnection('z'));
  expect(agent.sessionId).toBeUndefined();
  await act(async () => agent.selectConnection('c'));
  expect(agent.sessionId).toBe('s');
  await show('tree/b');
  expect(agent.messages).toEqual([]);
  auth.user.userId = 'v';
  await show();
  expect(agent.sessionId).toBeUndefined();
  auth.user.userId = 'u';
  await show();
  expect(agent.messages[0].content).toBe('先比较两版');
  await show('tree/b');
  session.userId = 'v';
  await show();
  expect(agent.error).toContain('核对');
  expect(agent.messages).toEqual([]);
  expect(posts()).toHaveLength(3);
});

it('旧方向创建会话的请求晚到，不能自动启动或覆盖新方向', async () => {
  await show();
  let finish!: () => void, pending!: Promise<boolean>;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(ok({ item: session })); }));
  await act(async () => { pending = agent.send('测试'); });
  await show('tree/b');
  await act(async () => { finish(); expect(await pending).toBe(false); });
  expect(agent.sessionId).toBeUndefined();
  expect(posts()).toEqual([base]);
});

it('刷新只读，原始画板 HTML 以终态事件补充，下一轮和落库后仍不重不漏', async () => {
  await show();
  await send();
  const html = '<!doctype html>\n<button>余位</button>';
  events.push(event(2, 'done', { finalText: html }));
  await tick();
  await act(async () => agent.refresh());
  expect(posts()).toHaveLength(3);
  expect(agent.messages[1].content).toBe(html);
  rows.push(row('user', '定稿', 3));
  await act(async () => agent.refresh());
  expect(agent.messages.map(m => m.content)).toEqual(['先比较两版', html, '定稿']);
  rows.splice(1, 0, row('assistant', html, 2));
  await tick();
  expect(agent.messages.map(m => m.content)).toEqual(['先比较两版', html, '定稿']);
});

it('没有方向或未登录时不请求，启动后降级为只读时不能继续发送', async () => {
  await show('');
  expect(request).not.toHaveBeenCalled();
  auth.user.userId = '';
  await show();
  expect(request).not.toHaveBeenCalled();
  auth.user.userId = 'u';
  await show();
  request.mockResolvedValueOnce(ok({ item: session })).mockResolvedValueOnce(ok({ item: { ...session, cdsSessionId: 'r', toolPolicy: 'readonly-auto' } }));
  await act(async () => { expect(await agent.send('改动')).toBe(false); });
  expect(posts()).toEqual([base, base + '/s/start']);
  expect(agent.error).toContain('权限');
});

it('明确提示缺权限和只读降级，失败后刷新只核对消息，从不重发', async () => {
  links = [{ ...connection('c'), scopes: ['instance:read'] }];
  await show();
  expect(agent.error).toContain('权限');
  expect(await agent.send('任务')).toBe(false);
  links = [connection('c')]; healthy = 0;
  await act(async () => agent.refresh());
  expect(agent.error).toContain('运行服务');
  expect(posts()).toEqual([]);
  healthy = 1; failSend = true;
  await act(async () => agent.refresh());
  await act(async () => { expect(await agent.send('任务')).toBe(false); });
  expect(agent.error).toContain('无需重复发送');
  expect(agent.error).not.toContain('private');
  await act(async () => agent.refresh());
  await tick();
  expect(posts()).toHaveLength(3);
});
