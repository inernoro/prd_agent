// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loginAfterExpiry } from '@/services/real/apiClient';
import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';
import { LiveDesk } from '../LiveDesk';
import { LiveEntry, LiveProvider } from '../LiveEntry';
import { projectRoom } from '../useLiveSession';

const request = vi.hoisted(() => vi.fn());
const voice = vi.hoisted(() => ({ supported: false, local: false, transcribing: false, listening: false, start: vi.fn(), stop: vi.fn(), cancel: vi.fn() }));
vi.mock('@/services/real/apiClient', async load => ({ ...await load<object>(), apiRequest: request }));
vi.mock('../useLiveSpeech', () => ({ useLiveSpeech: () => ({ ...voice, hint: voice.local ? '本地听写 · 最长 20 秒' : '' }) }));

const base = '/api/emergence/live';
const path = base + '/rooms/session';
const idea = (id: string, mine = false, isPublic = true): LiveIdea => ({
  id, text: id, role: 'build', mine, isPublic, echoes: 0, echoed: false, notes: [], takes: [],
});
const initial = (): LiveRoom => ({
  id: 'session', owner: false, closed: false, people: 0, revision: 0, seed: '做一件事',
  sourceTitle: '报名页', hasTeaching: true, ideas: [], groups: [], phase: '',
});
const ok = (data: unknown) => ({ success: true, data });
const find = (name: string) => document.querySelector<HTMLButtonElement>('[data-testid="live-' + name + '"]');
const click = (name: string) => act(async () => find(name)!.click());
const type = (name: string, text: string) => act(async () => {
  const input = find(name)!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const posts = () => request.mock.calls.filter(([, o]) => o.method === 'POST');
const route = () => document.querySelector('output')?.textContent;
function Current() { return <output>{useLocation().search}</output>; }
let host: HTMLElement, root: Root, room: LiveRoom;
const mount = (stage = false) => act(async () => root.render(<MemoryRouter><Current /><LiveDesk id="session" stage={stage} /></MemoryRouter>));
const tick = (ms = 1500) => act(async () => vi.advanceTimersByTimeAsync(ms).then(() => undefined));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  room = initial();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  voice.supported = voice.transcribing = voice.local = false;
  request.mockReset().mockImplementation(async (url: string) => {
    if (url === path || url === path + '?stage=true') return ok(room);
    if (url === base + '/mine?treeId=source') return ok({ items: [] });
    if (url === base + '/rooms') return ok({ ...room, owner: true });
    throw new Error('未预期的请求');
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('访客手机拿到会场入场事件后才落地，接手只跳到登录路径', async () => {
  const id = 'p' + '4'.repeat(32);
  const url = '/api/live-preview/' + id;
  room = { ...initial(), id, preview: true, serverTime: 10000, ideas: [idea('another')] };
  request.mockImplementation(async (target: string) => {
    if (target === url) return ok(room);
    if (target === url + '/arrive') return ok({ ...room, flightAt: 11450, revision: 1 });
    throw new Error();
  });
  await act(async () => root.render(<MemoryRouter><Current /><LiveDesk id={id} stage={false} guest /></MemoryRouter>));
  expect(find('girl')?.dataset.flight).toBeUndefined();
  expect(posts()).toHaveLength(1);
  expect(posts()[0][1]).toMatchObject({ auth: false, headers: { 'X-Live-Intent': 'join' } });
  await tick(2980);
  expect(find('girl')?.dataset.flight).toBe('11450');
  await act(async () => find('take')!.click());
  expect(route()).toBe('?join=' + id);
  expect(posts()).toHaveLength(1);
});

it('独立大屏根据手机触发的同一个时间起跳，后续轮询不重播', async () => {
  const id = 'p' + '5'.repeat(32);
  room = { ...initial(), id, preview: true, serverTime: 10000 };
  request.mockImplementation(async () => ok(room));
  await act(async () => root.render(<MemoryRouter><LiveDesk id={id} stage guest /></MemoryRouter>));
  expect(find('stage')?.dataset.mode).toBe('idle');
  expect(find('close')).toBeNull();
  expect(find('jump')).toBeNull();
  room = { ...room, flightAt: 11450, revision: 1, serverTime: 10650 };
  await tick(650);
  await tick(930);
  expect(find('actor')?.dataset.flight).toBe('11450');
  const actor = find('actor');
  await tick(1400);
  expect(find('actor')).toBe(actor);
  expect(posts()).toHaveLength(0);
});

it('过期会话重新登录只还原会场地址，其他路径保持原行为', () => {
  expect(loginAfterExpiry({ pathname: '/emergence', search: '?join=room-a&text=redact' })).toBe('/login?returnUrl=%2Femergence%3Fjoin%3Droom-a');
  expect(loginAfterExpiry({ pathname: '/emergence', search: '?live=room-a' })).toBe('/login?returnUrl=%2Femergence%3Flive%3Droom-a');
  expect(loginAfterExpiry({ pathname: '/emergence', search: '?join=%2Fother' })).toBe('/login');
  expect(loginAfterExpiry({ pathname: '/other', search: '?join=abc' })).toBe('/login');
});

it('开场先说明公开范围，确认后仅带原树和成品节点。历史场次直接打开', async () => {
  const open = (key: string) => act(async () => root.render(<MemoryRouter><Current />
    <LiveProvider key={key} userId="owner" treeId="source"><LiveEntry nodeId="finished" place="shelf" /></LiveProvider>
  </MemoryRouter>));
  await open('first');
  await click('start-shelf');
  expect(document.body.textContent).toContain('最初的那句话和成品标题');
  expect(posts()).toHaveLength(0);
  await click('confirm');
  expect(posts()[0][1].body).toEqual({ treeId: 'source', nodeId: 'finished' });
  expect(route()).toBe('?live=session');
  request.mockResolvedValueOnce(ok({ items: [{ id: 'old', treeId: 'source', nodeId: 'finished', closed: true, count: 3 }] }));
  await open('again');
  await click('reopen');
  expect(route()).toBe('?live=old');
  expect(posts()).toHaveLength(1);
});

it('投影走专用读取，去除私有想法、本人标识、个人树和私有分组', async () => {
  const shared = idea('公开', true);
  shared.takes.push({ mine: true, state: 'done', phase: '', treeId: 'private-tree', directions: [] });
  room = { ...room, owner: true, treeId: 'original', ideas: [idea('仅自己', true, false), shared],
    groups: [{ title: '待移除', ideaIds: ['仅自己'] }, { title: '公开类别', ideaIds: ['公开'] }] };
  const view = projectRoom(room);
  expect(view.ideas).toHaveLength(1);
  expect(view.groups).toEqual([{ title: '公开类别', ideaIds: ['公开'] }]);
  expect(view.ideas[0].mine).toBe(false);
  expect(view.ideas[0].takes[0].treeId).toBeUndefined();
  expect(view.treeId).toBeUndefined();
  await mount(true);
  expect(request.mock.calls[0][0]).toBe(path + '?stage=true');
  expect(host.textContent).not.toContain('仅自己');
  await click('exit');
  expect(route()).toBe('?tree=original');
});

it('私存不会改变投屏版本，仍显示本人新内容，不显示他人私存。公开需要主动选择', async () => {
  room = { ...room, ideas: [idea('不该显示', false, false)] };
  await mount();
  expect(host.textContent).not.toContain('不该显示');
  await type('text', '给自己');
  const saved = { ...room, ideas: [...room.ideas, idea('给自己', true, false)] };
  request.mockResolvedValueOnce(ok(saved));
  await click('submit');
  expect(posts()[0][0]).toBe(path + '/ideas');
  expect(posts()[0][1].body).toMatchObject({ role: 'build', isPublic: false, text: '给自己' });
  expect(find('idea')?.textContent).toContain('给自己');
  await tick();
  expect(find('idea')?.textContent).toContain('给自己');
  await act(async () => find('role')!.querySelectorAll('button')[1].click());
  await type('text', '教会新同事');
  await click('public');
  request.mockResolvedValueOnce(ok({ ...saved, revision: 1 }));
  await click('submit');
  expect(posts()[1][1].body).toMatchObject({ role: 'teach', isPublic: true, text: '教会新同事' });
  expect((find('public') as unknown as HTMLInputElement).checked).toBe(false);
});

it('正在听写时不可发送。失败后同内容手动重试用相同请求编号，轮询不会重发', async () => {
  voice.supported = voice.transcribing = voice.local = true;
  await mount();
  await type('text', '重新发送');
  expect(find('submit')!.disabled).toBe(true);
  expect(host.textContent).toContain('本地听写');
  voice.transcribing = false;
  await mount();
  request.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT', message: '连接超时' } });
  await click('submit');
  await tick();
  expect(posts()).toHaveLength(1);
  request.mockResolvedValueOnce(ok(room));
  await click('submit');
  expect(posts()).toHaveLength(2);
  expect(posts()[1][1].body.clientId).toBe(posts()[0][1].body.clientId);
});

it('共鸣、公开补充、接手各发一次。排队时等待真实方向，只有接手人能打开新树', async () => {
  const card = idea('接着做');
  room = { ...room, ideas: [card] };
  await mount();
  request.mockResolvedValueOnce(ok({ ...room, revision: 1, ideas: [{ ...card, echoed: true }] }));
  await click('echo');
  expect(find('echo')!.disabled).toBe(true);
  await click('note');
  await type('extra', '补充内容');
  request.mockResolvedValueOnce(ok({ ...room, revision: 2 }));
  await click('send');
  await click('take');
  await type('extra', '我的要求');
  request.mockResolvedValueOnce(ok({ ...room, revision: 3, ideas: [{ ...card, takes: [{ mine: true, state: 'queued', directions: [] }] }] }));
  await click('send');
  expect(posts().map(([url, req]) => [url, req.body.action, req.body.text])).toEqual([
    [path + '/react', 'echo', undefined], [path + '/react', 'note', '补充内容'], [path + '/react', 'take', '我的要求'],
  ]);
  expect(find('take')).toBeNull();
  expect(find('open-tree')).toBeNull();
  const done = { state: 'done' as const, phase: '', treeId: 'other', directions: [{ title: '方向一', detail: '说明' }] };
  room = { ...room, revision: 4, closed: true, ideas: [{ ...card, takes: [{ ...done, mine: false }, { ...done, mine: true, treeId: 'mytree' }] }] };
  await tick();
  expect(find('submit')).toBeNull();
  expect(host.querySelectorAll('[data-testid=live-open-tree]')).toHaveLength(1);
  await click('open-tree');
  expect(route()).toBe('?tree=mytree');
});

it('全员会场同版本提交保留本人回执，未变化轮询不重置选读', async () => {
  const id = 'p' + '6'.repeat(32);
  const url = '/api/live-preview/' + id;
  const shared = { ...idea('别人'), number:1 };
  room = { ...initial(), id, preview:true, audience:true, revision:8, ideas:[shared], pageNumbers:[1], publicCount:1 };
  request.mockImplementation(async (target:string) => {
    if (target === url) return ok(room);
    if (target === url + '?since=8') return ok({ unchanged:true });
    if (target === url + '/ideas') return ok({ ...room, ideas:[{...idea('我的发言',true),number:2}], pageNumbers:[2],publicCount:2,
      groups:[{ title:'带教',ideaIds:['我的发言'] }] });
    throw new Error('意外的请求');
  });
  await act(async () => root.render(<MemoryRouter><LiveDesk id={id} stage={false} guest /></MemoryRouter>));
  await type('text','我的发言');
  await click('submit');
  expect(find('receipt')?.textContent).toContain('#002');
  expect(find('receipt')?.textContent).toContain('带教');
  await tick(3000);
  expect(request.mock.calls.some(([target]) => target === url + '?since=8')).toBe(true);
  expect(find('receipt')?.textContent).toContain('#002');
  expect(posts()).toHaveLength(1);
  expect(posts()[0][1].headers['Idempotency-Key']).toBe(posts()[0][1].body.clientId);
});

it('全员会场按主题翻页和按编号查找，登录接手回到指定原话', async () => {
  const id = 'p' + '8'.repeat(32);
  const url = '/api/live-preview/' + id;
  const subject = { ...idea('早期想法'), number:1 };
  const last = { ...idea('最新'), number:51 };
  room = { ...initial(), id, preview:true, audience:true, revision:2, ideas:[last], pageNumbers:[51], publicCount:51,
    groups:[{title:'活动', ideaIds:[subject.id]}] };
  request.mockImplementation(async (target:string) => {
    if (target === url) return ok(room);
    if (target === url + '?topic=&page=1') return ok({ ...room, pageNumbers:[26], ideas:[{ ...idea('另一页'), number:26 }] });
    if (target === url + '?number=1' || target === url + '?topic=' + encodeURIComponent('活动') + '&page=0') {
      return ok({ ...room, ideas:[subject,last], pageNumbers:[1] });
    }
    if (target === base + '/preview/' + id + '?ideaId=' + encodeURIComponent(subject.id)) return ok({ ...room, ideas:[subject,last] });
    throw new Error('意外的请求');
  });
  await act(async () => root.render(<MemoryRouter><Current /><LiveDesk key="phone" id={id} stage={false} guest /></MemoryRouter>));
  const next = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '下一页');
  await act(async () => next!.click());
  expect(find('idea')?.textContent).toContain('另一页');
  const topic = host.querySelector('select')!;
  await act(async () => { topic.value = '活动'; topic.dispatchEvent(new Event('change',{ bubbles:true })); });
  expect(find('idea')?.textContent).toContain('早期想法');
  const number = host.querySelector('input[inputmode=numeric]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(number, '001');
    number.dispatchEvent(new Event('input', { bubbles:true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
  expect(request.mock.calls.some(([target]) => target === url + '?number=1')).toBe(true);
  expect(find('idea')?.textContent).toContain('早期想法');
  await click('take');
  expect(route()).toBe('?join=' + id);
  await act(async () => root.render(<MemoryRouter><LiveDesk key="member" id={id} stage={false} /></MemoryRouter>));
  expect(find('idea')?.textContent).toContain('早期想法');
  expect(find('extra')).toBeTruthy();
});
