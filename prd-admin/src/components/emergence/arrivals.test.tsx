// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmergenceHandoff, EmergenceWork, EmergenceWorkKind } from '@/services/contracts/emergence';
import { MdToPptAgentPage } from '@/pages/md-to-ppt-agent/MdToPptAgentPage';
import { EmergenceOutline } from '@/pages/md-to-ppt-agent/EmergenceOutline';
import { seedPptFromEmergence } from '@/pages/md-to-ppt-agent/emergenceHandoff';
import { activatePptSessionContext, resolvePptSessionContext } from '@/pages/md-to-ppt-agent/sessionContext';
import { QuickCreationAgentPage } from '@/pages/quick-creation-agent/QuickCreationAgentPage';
import { ReviewAgentSubmitPage } from '@/pages/review-agent/ReviewAgentSubmitPage';
import MobileVisualAgentEditor from '@/pages/visual-agent/MobileVisualAgentEditor';
import { useAuthStore } from '@/stores/authStore';
import { portraitSize } from './PosterHandoff';
import { OUTLETS, WORK_REGISTRY } from './works';

/**
 * 四个智能体只多了「认得交接编号」这一步。
 * 不带编号进去：一个涌现接口都不问，原来的入口照旧。带着编号进去：接住交代，不自动开始。
 */
const work = (kind: EmergenceWorkKind, over: Partial<EmergenceWork> = {}): EmergenceWork =>
  ({ id: 'w', treeId: 't', nodeId: 'n', kind, title: '两问选套餐', state: 'draft', stateLabel: '要求已带入，未开始', createdAt: '', ...over });
const handoff = (kind: EmergenceWorkKind, over: Partial<EmergenceWork> = {}): EmergenceHandoff => ({
  work: work(kind, over), nodeTitle: '两问选套餐', rounds: 1, description: '先问人数', task: '做一张选择页', audience: '第一次来的客户', notes: [{ id: 'k', kind: 'limit', text: '不改现有页面' }],
  refs: [{ materialId: 'a', paragraph: 1, materialTitle: '客服问题', quote: '131 次问的是同一句', hash: 'h' }], request: '写好的要求',
});

let calls: { url: string; method: string; body: string }[] = [], answer: (url: string) => unknown = () => undefined;
let host: HTMLElement, root: Root;
const render = async (page: ReactElement, at: string) => {
  await act(async () => root.render(<MemoryRouter initialEntries={[at]}>{page}</MemoryRouter>));
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const emergence = () => calls.filter((c) => c.url.includes('/api/emergence'));
/** 真正开始做东西的请求 */
const started = () => calls.filter((c) => c.method === 'POST' && /quick-creation\/runs|outline-stream|\/convert|image-gen\/runs|submissions/.test(c.url));

/** 像人一样写进输入框再点按钮 */
const write = async (box: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
  box.dispatchEvent(new Event('input', { bubbles: true }));
});
const press = async (label: string) => {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent!.trim() === label || b.getAttribute('aria-label') === label)!;
  for (let i = 0; i < 8; i++) await act(async () => { if (!i) button.click(); await new Promise((r) => setTimeout(r, 0)); });
};
const outline = () => JSON.parse(calls.find((c) => c.url.includes('outline-stream'))!.body);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {}; Element.prototype.scrollTo = () => {};
  sessionStorage.clear(); calls = []; useAuthStore.setState({ isAuthenticated: true, token: 't', user: { userId: 'me', username: 'me', displayName: '我', role: 'PM' } as never }); answer = () => undefined;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') });
    const data = answer(url);
    return new Response(JSON.stringify(data === undefined ? { success: false, data: null, error: { code: 'NOT_FOUND', message: '没有' } } : { success: true, data, error: null }), { status: data === undefined ? 404 : 200, headers: { 'content-type': 'application/json' } });
  });
  host = document.body.appendChild(document.createElement('div')); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('不带交接编号，原来的用法不变', () => {
  it('快速创作：仍是放稿件的首页', async () => {
    await render(<QuickCreationAgentPage />, '/quick-creation-agent');
    expect(host.querySelector('[data-qc=landing]')).not.toBeNull();
    expect(host.querySelector('[data-qc=handoff]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('#qc-ask')!.value).toBe('');
    expect(calls.length).toBeGreaterThan(0);
    expect(emergence()).toEqual([]);
  });
  it('MD 转 PPT：仍恢复上一次的会话，输入框是空的', async () => {
    await render(<MdToPptAgentPage />, '/md-to-ppt-agent');
    expect(host.querySelector('[data-testid=composer-shell]')).not.toBeNull();
    expect(host.querySelector('[data-testid=handoff-strip]')).toBeNull();
    expect(emergence()).toEqual([]);
    expect(host.textContent).toContain('创意起点');
    await write([...host.querySelectorAll('textarea')].at(-1)!, '介绍一下季度计划');
    await press('发送');
    expect(outline().content).toBe('介绍一下季度计划');
    expect(outline()).not.toHaveProperty('emergenceWorkId');
    expect(host.querySelector('[data-testid=emergence-outline]')).toBeNull();
    const storage = { getItem: (key: string) => sessionStorage.getItem(key), setItem: (key: string, value: string) => sessionStorage.setItem(key, value) };
    activatePptSessionContext(resolvePptSessionContext({ key: 'a', search: '?emergenceWork=w' }, storage), storage);
    expect(resolvePptSessionContext({ key: 'b', search: '' }, storage).id, '从涌现来过一次，不占用户自己的会话').toBe('legacy');
  });
  it('视觉创作：画布上没有编号就不问交代，仍是示例和空输入框', async () => {
    answer = (url) => url.includes('/workspaces/ws') ? { workspace: { id: 'ws', title: '我的画布' }, assets: [], messages: [], canvas: null } : undefined;
    await render(<MobileVisualAgentEditor workspaceId="ws" onOpenCanvas={() => {}} />, '/visual-agent/ws');
    expect(host.textContent).toContain('说一句话，生成第一张图');
    expect(host.querySelector('[data-testid=poster-handoff]')).toBeNull();
    expect(emergence()).toEqual([]);
    expect(started()).toEqual([]);
  });
  it('产品评审：仍是上传方案文件', async () => {
    await render(<ReviewAgentSubmitPage />, '/review-agent/submit');
    expect(host.querySelector('input[type=file]')).not.toBeNull();
    expect(host.querySelector('[data-testid=plan-page]')).toBeNull();
    expect(emergence()).toEqual([]);
  });
});

describe('带着交接编号，接住交代，由用户点开始', () => {
  it('快速创作：要求写好了，不用放稿件', async () => {
    answer = (url) => url.includes('/api/emergence/works/w') ? handoff('video', { upstream: { siteId: 's', title: '选择页', versionAt: '2026-12-04T02:00:00Z' } }) : undefined;
    await render(<QuickCreationAgentPage />, '/quick-creation-agent?emergenceWork=w');
    expect(host.querySelector<HTMLTextAreaElement>('#qc-ask')!.value).toBe('写好的要求');
    expect(host.querySelector('[data-testid=handoff-upstream]')!.textContent).toContain('选择页');
    expect(host.querySelector('[data-qc=submit]')).not.toBeNull();
    expect(started()).toEqual([]);
  });
  it('MD 转 PPT：要求在输入框里，没有自动列大纲', async () => {
    answer = (url) => url.includes('/api/emergence/works/w') ? handoff('deck') : undefined;
    await render(<MdToPptAgentPage />, '/md-to-ppt-agent?emergenceWork=w');
    expect([...host.querySelectorAll('textarea')].map((x) => x.value)).toContain('写好的要求');
    expect(host.querySelector('[data-testid=handoff-strip]')).not.toBeNull();
    expect(started()).toEqual([]);
    await press('发送');
    expect(outline()).toMatchObject({ content: '写好的要求', emergenceWorkId: 'w' });
  });
  it('视觉创作：要求在输入框里，没有自动画', async () => {
    answer = (url) => url.includes('/api/emergence/works/w') ? handoff('poster', { workspaceId: 'ws' }) : url.includes('/workspaces/ws') ? { workspace: { id: 'ws', title: '海报', emergenceWorkId: 'w' }, assets: [], messages: [], canvas: null } : undefined;
    await render(<MobileVisualAgentEditor workspaceId="ws" onOpenCanvas={() => {}} />, '/visual-agent/ws?emergenceWork=w');
    expect([...host.querySelectorAll('textarea, input')].map((x) => (x as HTMLInputElement).value)).toContain('写好的要求');
    expect(host.querySelector('[data-testid=poster-handoff]')).not.toBeNull();
    expect(started()).toEqual([]);
  });
  it('产品评审：看到方案、要勾的规则和会发到哪些群，点了才送', async () => {
    answer = (url) => url.endsWith('/plan') ? { markdown: '# 两问选套餐\n\n先问人数' } : url.includes('/api/emergence/works/w') ? handoff('plan')
      : url.includes('plan-intake') ? { checks: [{ id: 'c1', category: '安全', text: '权限控制' }, { id: 'c2', category: '数据', text: '旧数据' }], notifies: [{ name: '产品评审群', channel: 'wecom', mentionAll: true }] }
        : url.endsWith('/submissions') ? { submission: { id: 'sub' } } : undefined;
    await render(<ReviewAgentSubmitPage />, '/review-agent/submit?emergenceWork=w');
    expect(host.querySelector('[data-testid=plan-body]')!.textContent).toContain('先问人数');
    expect(host.querySelector('[data-testid=plan-notifies]')!.textContent).toContain('产品评审群（会提醒所有人）');
    expect(started()).toEqual([]);
    /* 系统不知道的几项填在顶部，正文跟着重排，送的时候带上；不填也能送 */
    const box = host.querySelector<HTMLInputElement>('[data-testid=head-approver]')!, drawn = () => calls.filter((c) => c.url.endsWith('/plan'));
    const before = drawn().length;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, '老王'); box.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    expect(drawn()).toHaveLength(before + 1);
    expect(JSON.parse(drawn().at(-1)!.body)).toEqual({ approver: '老王' });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=check-yes]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=checks-rest]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=plan-send]')!.click());
    expect(started()).toHaveLength(1);
    expect(JSON.parse(started()[0].body)).toMatchObject({ emergenceWorkId: 'w', checks: { c1: 'yes', c2: 'no' }, head: { approver: '老王' } });
  });
});

describe('手机上的演示', () => {
  const page = (title: string) => ({ title, bullets: ['131 次问的是同一句'] });
  const show = (props: Partial<Parameters<typeof EmergenceOutline>[0]>) => act(async () => root.render(<EmergenceOutline pages={[page('先问人数')]} writing={false} busy={false} failed={false} onConfirm={() => {}} {...props} />));
  it('大纲列好才能确认，没做成能照着再来', async () => {
    const confirm = vi.fn(), button = () => host.querySelector<HTMLButtonElement>('[data-testid=emergence-outline-confirm]');
    await show({ pages: [page('先问人数'), undefined], writing: true });
    expect(host.textContent).toContain('正在列大纲，到第 1 页');
    expect(button()).toBeNull();
    await show({ onConfirm: confirm });
    await act(async () => button()!.click());
    expect(confirm).toHaveBeenCalledOnce();
    await show({ failed: true });
    expect(button()!.textContent).toContain('重新生成');
  });
});

describe('演示接着做到哪一步，由服务端的任务说了算', () => {
  it.each([
    ['还没开始', {}, { input: '写好的要求' }],
    ['大纲在列', { state: 'running', outlineRunId: 'o' }, { outlineRunId: 'o', input: '' }],
    ['等确认大纲', { state: 'review', outlineRunId: 'o' }, { outlineRunId: 'o', input: '' }],
    ['在生成', { state: 'running', runId: 'r', outlineRunId: 'o' }, { runId: 'r', input: '' }],
    ['没生成成，能回到大纲重来', { state: 'failed', runId: 'r', outlineRunId: 'o' }, { runId: 'r', outlineRunId: 'o', input: '' }],
    ['大纲没列成，要求还在', { state: 'failed', outlineRunId: 'o' }, { outlineRunId: 'o', input: '写好的要求' }],
  ] as [string, Partial<EmergenceWork>, object][])('%s', (_, at, expected) => {
    expect(seedPptFromEmergence(handoff('deck', at), false)).toEqual(expected);
    expect(seedPptFromEmergence(handoff('deck', at), true), '这个标签页里已经在聊的不覆盖').toEqual({ input: '' });
  });
});

describe('作品登记', () => {
  it('七种都有去处、有名字，除了试一次都有接手的页面', () => {
    const kinds = OUTLETS.flatMap((o) => o.kinds);
    expect([...kinds].sort()).toEqual(Object.keys(WORK_REGISTRY).sort());
    expect(kinds.filter((k) => !WORK_REGISTRY[k].path)).toEqual(['trial']);
    expect(WORK_REGISTRY.plan.path!(work('plan'))).toContain('/review-agent/submit?emergenceWork=w');
    expect(WORK_REGISTRY.plan.path!(work('plan', { submissionId: 's' }))).toBe('/review-agent/submissions/s');
  });
  it('海报挑竖版，模型没有竖版就不动', () => {
    expect(portraitSize([{ size: '1024x1024', aspectRatio: '1:1' }, { size: '768x1024', aspectRatio: '3:4' }, { size: '1024x1536', aspectRatio: '2:3' }])).toBe('1024x1536');
    expect(portraitSize([{ size: '1024x1024', aspectRatio: '1:1' }])).toBeUndefined();
  });
});
