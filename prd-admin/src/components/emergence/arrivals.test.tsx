// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmergenceHandoff, EmergenceWork, EmergenceWorkKind } from '@/services/contracts/emergence';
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
const started = () => calls.filter((c) => c.method === 'POST' && /quick-creation\/runs|image-gen\/runs|submissions/.test(c.url));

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

describe('作品登记', () => {
  it('能做的六种都有去处、有名字，除了试一次都有接手的页面；演示不再新做，做好的打开那张网页', () => {
    const kinds = OUTLETS.flatMap((o) => o.kinds);
    expect([...kinds, 'deck'].sort()).toEqual(Object.keys(WORK_REGISTRY).sort());
    expect(kinds.filter((k) => !WORK_REGISTRY[k].path)).toEqual(['trial']);
    expect(WORK_REGISTRY.deck.path!(work('deck', { siteId: 's' }))).toBe('/web-pages?openSite=s');
    expect(WORK_REGISTRY.plan.path!(work('plan'))).toContain('/review-agent/submit?emergenceWork=w');
    expect(WORK_REGISTRY.plan.path!(work('plan', { submissionId: 's' }))).toBe('/review-agent/submissions/s');
  });
  it('海报挑竖版，模型没有竖版就不动', () => {
    expect(portraitSize([{ size: '1024x1024', aspectRatio: '1:1' }, { size: '768x1024', aspectRatio: '3:4' }, { size: '1024x1536', aspectRatio: '2:3' }])).toBe('1024x1536');
    expect(portraitSize([{ size: '1024x1024', aspectRatio: '1:1' }])).toBeUndefined();
  });
});
