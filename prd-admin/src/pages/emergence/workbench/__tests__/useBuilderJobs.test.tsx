// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BuilderJob, BuilderTask } from '@/services/real/emergenceBuilder';
import { useBuilderJobs } from '../useBuilderJobs';
import { BuilderDesk } from '../BuilderDesk';
import { useWorkbench } from '../store';
import { boardTask, type Direction } from '../model';

// 仅在 HTTP 边界提供不同阶段的响应。按钮、对话、回读及提交契约用实际实现。
const request = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/apiClient', async load => ({ ...await load<object>(), apiRequest: request }));
vi.mock('../hero/motion', () => ({ isStill: () => true, useStill: () => true }));
const direction: Direction = {
  id: 'a', parentId: 'origin', title: '选中方向', description: '', audience: '', task: '我的目标',
  unknown: '', value: 2, difficulty: 1, status: 'idea', refs: [], notes: [], inherited: [],
};
const session = { ...useWorkbench.getInitialState().session, id: 'tree', focus: '用户原话', directions: [direction], canEdit: true };
const project = { configured: true, online: true, projectId: 'p+1', projectName: '当前项目', cdsUrl: 'https://cds.example.org' };
const ok = (data: unknown) => ({ success: true, data });
const path = '/api/emergence/builder/trees/tree';
const posts = () => request.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => init.body as BuilderTask);
const html = (s: string) => '<html><head><title>原文</title></head><body>' + s + '</body></html>';
const frames = ['left', 'right'].map(id => ({ id, title: id, html: html(id) }));
let job: BuilderJob, root: Root, host: HTMLElement, jobs: ReturnType<typeof useBuilderJobs>;
function Panel({ user, node, desk }: { user: string; node?: string; desk?: boolean }) {
  jobs = useBuilderJobs(user, 'tree', node);
  return desk ? <BuilderDesk direction={direction} jobs={jobs} close={vi.fn()} /> : null;
}
const show = (node?: string, desk = false, user = 'u') => act(async () => root.render(<Panel node={node} user={user} desk={desk} />));
const tick = (t = 1500) => act(async () => { await vi.advanceTimersByTimeAsync(t); });
const find = (name: string) => host.querySelector<HTMLButtonElement>('[data-testid="builder-' + name + '"]')!;
const click = (name: string) => act(async () => find(name).click());
const respond = (result: 'board' | 'design' | 'preview', d: Partial<BuilderJob['delivery']>) => {
  job = { ...job, state: 'idle', phase: '', delivery: { ...job.delivery, ...d },
    turns: job.turns!.map(t => t.id === job.requestId ? { ...t, result, reply: '已返回' + result } : t) };
  return tick();
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  useWorkbench.setState({ session });
  job = {
    id: 'j', treeId: 'tree', nodeId: 'a', state: 'idle', phase: '', requestId: '', turns: [],
    delivery: { boardId: '', revision: 0, frames: [], frameId: '', designId: '', version: 0, prototype: '',
      frozen: 0, checks: [], previewUrl: '', previewHtml: '' },
  };
  request.mockImplementation(async (url: string, { body }: { body?: BuilderTask }) => {
    if (url === path || url === path + '?nodeId=a') return ok({ ...project, items: job.requestId ? [job] : [] });
    if (url !== '/api/emergence/builder/tasks' || !body) throw new Error();
    job = { ...job, state: 'queued', phase: '正在准备', requestId: body.requestId, turns: [
      ...job.turns!, { id: body.requestId, step: body.step, words: body.words, failure: '', reply: '', result: '', startedAt: new Date().toISOString() },
    ] };
    return ok({ id: job.id });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useWorkbench.setState(useWorkbench.getInitialState());
  request.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('发送原话，等回读后才能选版、明确共享、二次确认，最终使用实际预览地址', async () => {
  await show('a', true);
  expect(request.mock.calls.map(([url]) => url)).toEqual([path + '?nodeId=a']);
  await act(async () => {
    const input = find('words');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '请比较两版');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { find('send').click(); find('send').click(); });
  expect(posts()).toEqual([{
    requestId: expect.stringMatching(/^[\da-f-]{36}$/i), treeId: 'tree', nodeId: 'a', projectId: 'p+1',
    previousId: '', step: 'board', words: '请比较两版', brief: boardTask(session, direction),
    boardId: '', frameId: '', designId: '', revision: 0, version: 0, confirmed: false, shareConsent: false,
  }]);
  expect(host.textContent).toContain('正在准备');
  expect(find('send').disabled).toBe(true);
  job = { ...job, phase: '正在绘制', state: 'running' };
  await tick(1499);
  expect(host.textContent).not.toContain('正在绘制');
  await tick(1);
  expect(host.textContent).toContain('正在绘制');
  await respond('board', { boardId: 'BRD-3', revision: 3, frames });
  const embedded = host.querySelector<HTMLIFrameElement>('iframe[srcdoc]')!;
  expect(embedded.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
  expect(embedded.srcdoc).toMatch(/^<!doctype html><meta .*form-action 'none';.*<html>/);
  expect(embedded.srcdoc).toContain("connect-src 'none'");
  const links = () => [...host.querySelectorAll<HTMLAnchorElement>('h3 a')].map(a => a.href);
  expect(links()).toEqual(['https://cds.example.org/design?project=p%2B1&board=BRD-3']);
  await click('pick-1');
  expect(find('send').disabled).toBe(true);
  await click('share');
  await click('send');
  expect(posts()[1]).toMatchObject({ previousId: posts()[0].requestId, step: 'design', frameId: 'right', shareConsent: true, confirmed: false, revision: 3 });
  await respond('design', { designId: 'DSN-8', frameId: 'right', version: 5, prototype: html('设计'), checks: [{ rule: '已核对', status: 'passed' }] });
  expect(links()[1]).toBe('https://cds.example.org/design?project=p%2B1&design=DSN-8&version=5');
  await click('send');
  expect(posts()).toHaveLength(2);
  await click('confirm');
  expect(posts()[2]).toMatchObject({ step: 'confirm', confirmed: true, shareConsent: false, frameId: 'right', designId: 'DSN-8', version: 5 });
  await respond('design', { frozen: 5 });
  await click('send');
  expect(posts()[3]).toMatchObject({ step: 'build', confirmed: false, version: 5, previousId: posts()[2].requestId });
  await respond('preview', { previewUrl: 'https://preview.example.org/test', previewHtml: html('预览') });
  expect(find('open-preview')).toBeNull();
  expect(host.querySelector('.emw-page-reveal')).not.toBeNull();
  await tick(1800);
  expect(host.querySelector('.emw-page-reveal')).toBeNull();
  expect(host.querySelector('iframe[src]')?.getAttribute('src')).toBe('https://preview.example.org/test');
  await show();
  expect(jobs.index.get('a')?.previewHtml).toBe(html('预览'));
  expect(request.mock.calls.at(-1)?.[0]).toBe(path);
  expect(posts()).toHaveLength(4);
});

it('进入仅预填，点击才发送。调整画板不共享，旧选择不能带入新版本', async () => {
  await show('a', true);
  expect(host.textContent).toContain('仅当前方向');
  expect(find('words').value).toContain('两版');
  await click('quick-rule');
  expect(posts()).toHaveLength(0);
  const words = find('words').value;
  await click('send');
  expect(posts()[0]).toMatchObject({ step: 'board', words, nodeId: 'a' });
  await respond('board', { boardId: 'BRD-3', revision: 3, frames });
  await click('pick-0');
  const edit = [...host.querySelectorAll('button')].find(b => b.textContent === '调整画板')!;
  await act(async () => edit.click());
  expect(find('share')).toBeNull();
  await click('send');
  expect(posts()[1]).toMatchObject({ step: 'redraw', frameId: '', boardId: 'BRD-3', shareConsent: false });
  await respond('board', { boardId: 'BRD-4', revision: 1, frames });
  expect(find('pick-0').getAttribute('aria-pressed')).toBe('false');
  expect(find('share')).toBeNull();
});

it('设计稿检查通过后仍可主动修订，不能误触定稿', async () => {
  await show('a', true);
  await click('send');
  await respond('board', { boardId: 'BRD-3', revision: 3, frames });
  await click('pick-1');
  await click('share');
  await click('send');
  await respond('design', { designId: 'DSN-8', frameId: 'right', version: 5, prototype: html('设计'), checks: [{ rule: '已核对', status: 'passed' }] });
  const edit = [...host.querySelectorAll('button')].find(b => b.textContent === '修改设计稿')!;
  await act(async () => edit.click());
  await click('send');
  expect(posts()[2]).toMatchObject({ step: 'revise', frameId: 'right', version: 5, confirmed: false, shareConsent: false });
});

it('失败说明给用户，刷新只读，失败回复不能跳到不存在的结果', async () => {
  await show('a', true);
  await click('send');
  job = { ...job, state: 'failed', turns: job.turns!.map(t => ({ ...t, failure: '无法取得画板，请重新检查项目。' })) };
  await tick();
  expect(host.textContent).toContain('无法取得画板');
  expect(find('send').disabled).toBe(false);
  await act(async () => jobs.refresh());
  await tick(4000);
  expect(posts()).toHaveLength(1);
  expect(jobs.history.delivery).toEqual({});
});

it('旧账号和方向的迟到响应不能覆盖新账号，未配置时不自动提交', async () => {
  let finish!: (data: unknown) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await show('a');
  request.mockResolvedValueOnce(ok({ configured: false }));
  await show('b', false, 'u2');
  await act(async () => finish(ok({ ...project, items: [job] })));
  expect(jobs.configured).toBe(false);
  expect(jobs.index.size).toBe(0);
  expect(posts()).toHaveLength(0);
});

it('发完立即回树先等写入，再轮询全树，网络中断后只重读不重发', async () => {
  await show('a', true);
  let finish!: () => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(ok({ id: job.id })); }));
  await click('send');
  await show();
  expect(request.mock.calls.some(([url]) => url === path)).toBe(false);
  job = { ...job, state: 'running', requestId: posts()[0].requestId };
  await act(async () => finish());
  expect(request.mock.calls.at(-1)?.[0]).toBe(path);
  request.mockRejectedValueOnce(new Error('temporary disconnect'));
  await tick();
  expect(jobs.error).toBeTruthy();
  await respond('board', { boardId: 'BRD-2', revision: 1, frames });
  expect(jobs.error).toBe('');
  expect(jobs.index.get('a')?.board?.boardId).toBe('BRD-2');
  expect(posts()).toHaveLength(1);
});
