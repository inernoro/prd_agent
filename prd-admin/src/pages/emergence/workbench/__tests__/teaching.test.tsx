// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Lesson, TeachingAction, TeachingArtifact } from '@/services/real/emergenceTeaching';
import { BuilderShelfProvider, BuilderWorks } from '../BuilderShelf';
import { TeachingDesk } from '../TeachingDesk';
import { ReceivedLessons, TeachingLinks, TeachingProvider } from '../TeachingBridge';
import { chosenPlan, nextTeachingTask, shareAddress, teachingCards } from '../teachingResults';

const request = vi.hoisted(() => vi.fn());
const directory = vi.hoisted(() => vi.fn());
vi.mock('@/services', () => ({ searchDirectoryUsers: directory }));
vi.mock('@/services/real/apiClient', async load => ({ ...await load<object>(), apiRequest: request }));

const base = '/api/emergence/teaching';
const page = (title: string) => '<!doctype html><html><body>' + title + '<script>void 0</script></body></html>';
const artifact = (kind: TeachingArtifact['kind'], version = 1): TeachingArtifact => ({
  kind, title: kind + version, version, siteId: kind + '-' + version,
  url: '/local-assets/notes.html', html: page(kind + version),
});
const directions = [{ title: '演练', detail: '试一次' }, { title: '入门', detail: '逐步说' }];
const lesson = (role: Lesson['role'] = 'teacher'): Lesson => ({
  id: 'lesson', treeId: 'original', nodeId: 'node', nodeTitle: '本次的方向',
  ownerName: '开发者', teacherName: '讲师甲', role, note: '给新同事看',
  state: 'idle', phase: '', failure: '', turns: [], directions: [], artifacts: [], updatedAt: '1',
  source: { title: '原成品', designId: 'DSN', version: 3, hash: 'hash', checks: ['登录'], html: page('真实预览') },
});
let data: Lesson, visible: boolean, root: Root, host: HTMLElement;
const success = (data: unknown) => ({ success: true, data });
function list() {
  return success({ online: true, items: !visible ? [] : [{
    ...data, source: { ...data.source, html: '' }, artifacts: data.artifacts.map(a => ({ ...a, html: '' })),
  }] });
}
function tick(ms = 1800) { return act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const query = (name: string) => document.querySelector<HTMLButtonElement>('[data-testid="teaching-' + name + '"]');
const click = (name: string) => act(async () => query(name)!.click());
const posts = () => request.mock.calls.filter(([, cfg]) => cfg.method === 'POST');
const type = (name: string, value: string) => act(async () => {
  const el = query(name)! as unknown as HTMLInputElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const desk = () => act(async () => root.render(<MemoryRouter><TeachingDesk userId="logged" id="lesson" /></MemoryRouter>));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  directory.mockReset().mockResolvedValue(success({ items: [
    { userId: 'usr-alt', displayName: '讲师甲', username: 'alt' },
    { userId: 'usr-42', displayName: '讲师甲', username: 'alice' },
    { userId: 'dev', displayName: '开发者', username: 'developer' },
  ] }));
  data = lesson();
  visible = true;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  request.mockReset().mockImplementation(async (path: string, cfg: { method?: string; body: TeachingAction }) => {
    if (path.startsWith(base + '/mine')) return list();
    if (path === base + '/lesson' || path === base + '/handoff') return success(data);
    if (path === base + '/lesson/act' || path === '/api/quick-creation/teaching/lesson') {
      const { step, words, choice } = cfg.body;
      data = {
        ...data, state: ['host', 'share'].includes(step) ? 'idle' : 'queued',
        turns: [...data.turns, { step, words, choice, requestId: 'new-' + step, reply: '' }],
        updatedAt: String(Number(data.updatedAt) + 1),
      };
      if (step === 'host') data.artifacts = [artifact('host')];
      if (step === 'share') data.share = { active: true, url: '/s/0123', views: 0 };
      return success(data);
    }
    throw new Error('不应访问 ' + path);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Address() {
  return <span data-testid="teaching-address">{useLocation().search}</span>;
}

const source = (user = 'dev') => act(async () => root.render(<MemoryRouter initialEntries={['/?tree=original']}>
  <Address />
  <TeachingProvider userId={user} treeId="original">
    <TeachingLinks nodeId="node" title="成品" version={3} place="shelf" />
    <ReceivedLessons />
  </TeachingProvider>
</MemoryRouter>));

async function chooseRecipient(partial: string, account: string) {
  const field = document.querySelector<HTMLInputElement>('.emw-transfer input')!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, partial);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await tick(260);
  expect(directory).toHaveBeenCalledWith(partial, 50);
  const option = [...document.querySelectorAll('span')].find(item => item.textContent === '@' + account);
  await act(async () => option!.click());
}

it('按部分姓名搜索同名讲师，确认后只按所选账号、当前节点和版本发起交接', async () => {
  data = lesson('owner');
  await source();
  await click('handoff-shelf');
  expect(query('self')!.nextElementSibling).toBe(query('other'));
  await click('other');
  expect(query('check')!.disabled).toBe(true);
  await chooseRecipient('讲师', 'alice');
  await type('note', '  讲清楚撤销  ');
  await click('check');
  expect(posts()).toHaveLength(0);
  expect(document.body.textContent).toContain('@alice');
  await click('confirm');
  expect(posts()).toHaveLength(1);
  expect(posts()[0][0]).toBe(base + '/handoff');
  expect(posts()[0][1].body).toEqual({ treeId: 'original', nodeId: 'node', version: 3, teacherId: 'usr-42', note: '讲清楚撤销' });
  await click('done');
});

it('本人接手不换路由，保留原成品并显示可编辑的教学分支，回到原节点能直接重开', async () => {
  data = lesson('self');
  visible = false;
  await source();
  const origin = query('handoff-shelf');
  await click('handoff-shelf');
  visible = true;
  await click('self');
  expect(posts()).toHaveLength(1);
  expect(posts()[0][1].body).toEqual({ treeId: 'original', nodeId: 'node', version: 3, self: true, note: '' });
  expect(directory).not.toHaveBeenCalled();
  expect(query('address')?.textContent).toBe('?tree=original');
  expect(query('desk')?.dataset.nodeId).toBe('node');
  expect(query('plan')?.disabled).toBe(false);
  expect(query('revoke')).toBeNull();
  expect(query('received')).toBeNull();
  expect(query('done')).toBeNull();
  await click('close');
  expect(query('desk')).toBeNull();
  expect(query('handoff-shelf')).toBe(origin);
  expect(query('branch')?.textContent).toContain('我的教学');
  await click('branch');
  expect(query('desk')).not.toBeNull();
  expect(posts()).toHaveLength(1);
  await source('other');
  expect(query('desk')).toBeNull();
});

it('不能把自己当作其他讲师，切换账号后不沿用已开的交接面板', async () => {
  visible = false;
  await source();
  await click('handoff-shelf');
  await click('other');
  await chooseRecipient('开发', 'developer');
  expect(query('check')!.disabled).toBe(true);
  await source('other');
  expect(query('check')).toBeNull();
  expect(posts()).toHaveLength(0);
});

it('收件只出现本人获授权的成果，开发者树按原节点显示不同版本，切换账户清空', async () => {
  const render = (user?: string) => act(async () => root.render(<MemoryRouter>
    <TeachingProvider userId={user} treeId=""><ReceivedLessons />
      <TeachingLinks nodeId="node" title="成品" version={3} place="shelf" />
      <TeachingLinks nodeId="elsewhere" title="其他方向" version={1} place="shelf" />
    </TeachingProvider>
  </MemoryRouter>));
  await render('teacher');
  expect(query('received')?.textContent).toContain('原成品');
  expect(query('branch')).toBeNull();
  data = { ...lesson('owner'), directions, artifacts: [artifact('host'), artifact('video'), artifact('video', 2)] };
  await render('dev');
  expect(query('received')).toBeNull();
  expect(host.querySelectorAll('[data-testid=teaching-branch]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-testid=teaching-result-video]')).toHaveLength(2);
  await render();
  expect(query('branch')).toBeNull();
});

it('开发者从历史重开原树，成品下恢复同一讲师的全部成果，不重新发起交接', async () => {
  data = { ...lesson('owner'), directions, share: { url: '/s/0123', views: 1, active: true },
    artifacts: [artifact('host'), artifact('video'), artifact('video', 2), artifact('tutorial')] };
  const index = new Map([['node', {
    confirmed: true, previewUrl: 'https://preview.example.org/actual', previewHtml: data.source.html,
    design: { designId: 'DSN', version: 3, frameId: 'left', html: page('原型'), checks: [] },
  }]]);
  const open = (treeId: string) => act(async () => root.render(<MemoryRouter>
    <TeachingProvider key={treeId} userId="dev" treeId={treeId}>
      <BuilderShelfProvider index={index} onOpen={vi.fn()}><BuilderWorks nodeId="node" place="shelf" /></BuilderShelfProvider>
    </TeachingProvider>
  </MemoryRouter>));
  await open('original');
  expect(query('branch')?.textContent).toContain('讲师甲');
  await open('elsewhere');
  expect(query('branch')).toBeNull();
  await open('original');
  expect(query('branch')?.textContent).toContain('讲师甲');
  expect([...host.querySelectorAll('[data-testid^=teaching-result-]')].map(el => el.textContent))
    .toEqual(['教学方向2 个方向', '练习网页已托管', '教学短片V1', '教学短片V2', '图文教程V1', '培训合集1 次访问']);
  expect(posts()).toHaveLength(0);
});

it('继续涌现后只轮询，不重发。选方向托管原成品，视频走快速创作，教程并排展示跟练网页', async () => {
  await desk();
  expect(query('desk')?.dataset.sessionId).toBe('original');
  const preview = host.querySelector('iframe')!;
  expect(preview.srcdoc).toContain('真实预览');
  expect(preview.srcdoc.indexOf('Content-Security-Policy')).toBeLessThan(preview.srcdoc.indexOf('<script>'));
  expect(preview.getAttribute('sandbox')).not.toContain('allow-same-origin');
  expect(query('plan')!.disabled).toBe(true);
  await type('words', '给第一次接触的同事看');
  await click('plan');
  expect(posts()[0][1].body.words).toBe('给第一次接触的同事看');
  expect(query('cancel')).not.toBeNull();
  data = { ...data, state: 'idle', directions, updatedAt: '3' };
  await tick();
  expect(posts()).toHaveLength(1);
  expect(query('host')!.disabled).toBe(true);
  await click('direction');
  await click('host');
  expect(posts()[1][1].body.choice).toBe('演练');
  expect(posts()[1][1].body.previousId).toBe('new-plan');
  expect(chosenPlan(data)).toBe('演练');
  expect(host.querySelector('iframe')?.srcdoc).toContain('host1');
  await type('words', '演示取消');
  await click('video');
  expect(posts()[2][0]).toBe('/api/quick-creation/teaching/lesson');
  data = { ...data, state: 'idle', artifacts: [...data.artifacts, artifact('video')], updatedAt: '6' };
  await tick();
  expect(host.querySelector('iframe')?.srcdoc).toContain('video1');
  await type('words', '写成教程');
  await click('tutorial');
  data = { ...data, state: 'idle', artifacts: [...data.artifacts, artifact('tutorial')], updatedAt: '8' };
  await tick();
  expect([...host.querySelectorAll('iframe')].map(f => f.title)).toEqual(['图文教程', '跟练网页']);
  expect(posts()).toHaveLength(4);
  expect(request.mock.calls.every(([url]) => !url.includes('/trees/'))).toBe(true);
});

it('密码单独发送，分享须再确认。撤回后移除所有作品和入口', async () => {
  data = { ...data, directions, artifacts: [artifact('host'), artifact('video'), artifact('tutorial')] };
  await desk();
  expect(query('share')!.disabled).toBe(true);
  await type('password', 'test-only');
  expect(query('password')!.getAttribute('type')).toBe('password');
  await click('share');
  expect(posts()).toHaveLength(0);
  await click('confirm-share');
  const payload = posts()[0][1].body;
  expect(payload.words).toBe('');
  expect(payload.password).toBe('test-only');
  expect(query('link')!.getAttribute('href')).toBe(location.origin + '/s/0123');
  expect(host.textContent).not.toContain(payload.password);
  expect(query('revise-video')).toBeNull();
  await click('tree');
  expect(query('overview')).not.toBeNull();
  visible = false;
  await tick(12000);
  expect(query('overview')).toBeNull();
  expect(query('link')).toBeNull();
  expect(host.querySelector('iframe')).toBeNull();
});

it('开发者可看同一成果但没有讲师操作权，讲师重做视频后不能发布旧教程', async () => {
  data = { ...lesson('owner'), directions, artifacts: [artifact('host'), artifact('video'), artifact('tutorial'), artifact('video', 2)] };
  expect(nextTeachingTask(data)).toBe('tutorial');
  expect(teachingCards(data).filter(c => c.kind === 'video').map(c => c.id)).toEqual(['video-1', 'video-2']);
  await desk();
  expect(query('words')).toBeNull();
  expect(query('revoke')).not.toBeNull();
  expect(host.querySelector('iframe')?.srcdoc).toContain('video2');
  await click('card-video');
  expect(host.querySelector('iframe')?.srcdoc).toContain('video1');
  expect(shareAddress('https://example.com/s/123')).toBeUndefined();
  expect(shareAddress('/s/../other')).toBeUndefined();
});

it('读取失败显示恢复建议，不把上游异常显示给用户', async () => {
  request.mockRejectedValueOnce(new Error('Raw backend error /api/private'));
  await desk();
  expect(host.textContent).not.toContain('/api/private');
  expect(host.textContent).toContain('请刷新');
});

it('另一个窗口完成创作后保留正文，接下来的写入绑定当前看到的轮次', async () => {
  data = { ...data, directions, artifacts: [artifact('host')] };
  await desk();
  data = { ...data, updatedAt: '2', state: 'running', phase: '正在制作短片',
    turns: [{ step: 'video', words: '为学员讲解', reply: '', requestId: 'other' }] };
  await tick(12000);
  expect(host.textContent).toContain('正在制作短片');
  expect(query('video')).toBeNull();
  expect(host.querySelector('iframe')?.srcdoc).toContain('host1');
  data = { ...data, updatedAt: '3', state: 'idle', artifacts: [...data.artifacts, artifact('video')] };
  await tick();
  expect(host.querySelector('iframe')?.srcdoc).toContain('video1');
  expect(request.mock.calls.filter(([url]) => url === base + '/lesson')).toHaveLength(2);
  await click('revise-video');
  await type('words', '放慢演示');
  await click('video');
  expect(posts()[0][1].body.previousId).toBe('other');
});
