// @vitest-environment jsdom
/** 选材料时怎么找，没读到时怎么办，作品缩略图分不分得开 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EmergenceMaterial, EmergenceRef, EmergenceWork } from '@/services/contracts/emergence';
import { MaterialReader } from '@/components/emergence/Handoff';
import { GatherStage } from '../GatherStage';
import { OriginPanel } from '../OriginPanel';
import { DirectionPanel } from '../DirectionPanel';
import type { Direction } from '../model';
import { WorkThumb } from '../pieces';
import { ScopePicker } from '../ScopePicker';
import { useWorkbench } from '../store';
import { draftKey, forgetTreeDrafts, readDraft } from '../drafts';
import { useAuthStore } from '@/stores/authStore';

const api = vi.hoisted(() => ({ stores: vi.fn(), entries: vi.fn(), material: vi.fn(), trees: vi.fn(), lenses: vi.fn() }));
vi.mock('@/services', async (load) => ({ ...await load<object>(), readEmergenceMaterial: api.material, listEmergenceTrees: api.trees, listEmergenceLenses: api.lenses }));
vi.mock('@/services/real/documentStore', async (load) => ({ ...await load<object>(), listDocumentStoresWithPreview: api.stores, listKnowledgeEntriesPaged: api.entries }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }), useIsMobile: () => false }));
vi.mock('@/components/SitePreview', () => ({ SitePreview: ({ url }: { url: string }) => <i data-testid="page-thumb" data-url={url} /> }));

const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid=${id}]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid=${id}]`)];
const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const fail = { success: false, data: null, error: { code: 'SERVER_UNAVAILABLE', message: '服务正在换新版本' } };
let host: HTMLElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  Element.prototype.scrollIntoView = vi.fn();
  Object.values(api).forEach((f) => f.mockReset());
  host = document.body.appendChild(document.createElement('div')); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const show = async (node: ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); await wait(); };

const store = (id: string, name: string) => ({ id, name, documentCount: 2 });
const search = async (text: string, ms = 300) => {
  const box = document.querySelector<HTMLInputElement>('.emw-search input')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text); box.dispatchEvent(new Event('input', { bubbles: true })); });
  await wait(ms);
};
const library = () => {
  api.stores.mockImplementation(async (_p: number, _s: number, o?: object) => ({ success: true, data: { items: o ? [] : [store('a', '客服 FAQ'), store('b', '产品资料'), store('c', '会议')] } }));
  const texts: Record<string, string[]> = { a: ['退款怎么办', '三个人买哪个'], b: ['套餐说明'], c: ['周会'] };
  api.entries.mockImplementation(async (id: string, q: { keyword?: string }) => {
    const items = texts[id].filter((t) => !q.keyword || t.includes(q.keyword)).map((title) => ({ id: `${id}-${title}`, title }));
    return { success: true, data: { items, total: items.length } };
  });
};

it('按库名找到的库，列出它全部的文章', async () => {
  library();
  await show(<ScopePicker onClose={vi.fn()} />);
  await search('faq');
  expect(all('picker-store')).toHaveLength(1);
  expect(all('picker-entry').map((x) => x.textContent)).toEqual(['退款怎么办', '三个人买哪个']);
  expect(document.body.textContent).not.toContain('没有匹配');
  await search('套餐');
  expect(all('picker-entry').map((x) => x.textContent), '按文章名找，只列对上的').toEqual(['套餐说明']);
  await search('没有的词');
  expect(document.body.textContent).toContain('没有匹配的知识库或文章');
});

it('库很多时，名字对上的排在后面也找得到', async () => {
  library();
  api.stores.mockImplementation(async (_p: number, _s: number, o?: object) => ({ success: true, data: { items: o ? [] : [...Array.from({ length: 60 }, (_, i) => store('c', `会议 ${i}`)).map((x, i) => ({ ...x, id: `x${i}` })), store('a', '客服 FAQ')] } }));
  const answer = api.entries.getMockImplementation()!;
  api.entries.mockImplementation(async (id: string, q: object) => answer(id === 'a' ? 'a' : 'c', q));
  await show(<ScopePicker onClose={vi.fn()} />);
  await search('faq');
  expect(all('picker-entry').map((x) => x.textContent)).toEqual(['退款怎么办', '三个人买哪个']);
});

it('查找时只有一行「正在查找」，全部问完才一起摆出来', async () => {
  library();
  const done: (() => void)[] = [], answer = api.entries.getMockImplementation()!;
  await show(<ScopePicker onClose={vi.fn()} />);
  api.entries.mockImplementation(async (...args: unknown[]) => { await new Promise<void>((r) => done.push(r)); return answer(...args); });
  await search('套餐');
  expect(all('picker-searching')).toHaveLength(1);
  expect(all('picker-store')).toHaveLength(0);
  await act(async () => done[0]());
  expect(all('picker-store'), '只回来一个，先不摆').toHaveLength(0);
  await act(async () => done.forEach((r) => r()));
  await wait();
  expect(all('picker-searching')).toHaveLength(0);
  expect(all('picker-store')).toHaveLength(1);
});

it('一个库都没读到，说没读到并能再读，不说没有匹配', async () => {
  library();
  await show(<ScopePicker onClose={vi.fn()} />);
  const answer = api.entries.getMockImplementation()!;
  api.entries.mockResolvedValue(fail);
  await search('套餐');
  expect(document.body.textContent).not.toContain('没有匹配');
  api.entries.mockImplementation(answer);
  await act(async () => $('read-again')!.click());
  await wait();
  expect(all('picker-entry')).toHaveLength(1);
});

const ref: EmergenceRef = { materialId: 'm', paragraph: 2, materialTitle: '客服问题整理', quote: '58 人接着问', hash: 'h2' };
const text = { id: 'm', kind: 'document', title: '客服问题整理', state: 'ok', paragraphs: ['131 次', '58 人接着问'], hashes: ['h1', 'h2'], headings: [{ at: 0, text: '客服问题整理', hash: 't1' }, { at: 1, text: '还要看说明书的', hash: 't2' }] };

it('原文里标题照样显示，但不占段号', async () => {
  api.material.mockResolvedValue({ success: true, data: text });
  await show(<MaterialReader treeId="t" value={ref} />);
  expect([...$('source-reader')!.children].map((x) => x.textContent)).toEqual(['客服问题整理', '1131 次', '还要看说明书的', '258 人接着问']);
  expect($('source-reader')!.querySelector('[data-hit]')!.textContent).toBe('258 人接着问');
});

it('以前引用了标题的，打开时标出那个标题，不说原文改过', async () => {
  api.material.mockResolvedValue({ success: true, data: text });
  await show(<MaterialReader treeId="t" value={{ ...ref, paragraph: 0, quote: '还要看说明书的', hash: 't2' }} />);
  expect($('source-changed')).toBeNull();
  expect($('source-reader')!.querySelector('[data-hit]')!.textContent).toBe('还要看说明书的');
  await show(<MaterialReader treeId="t" value={{ ...ref, quote: '改掉的', hash: 'x' }} />);
  expect($('source-changed')!.textContent).toContain('改掉的');
});

const material: EmergenceMaterial = { id: 'm', kind: 'document', title: '客服问题整理', state: 'ok', paragraphs: 2, readTo: 2, used: [] };
const session = () => useWorkbench.getState().session;

it.each(['接着写', '改回原文', '未改动'])('离开工作台再回来，旧回执按提交时的版本清稿（%s）', async scenario => {
  const initial = useWorkbench.getState();
  let accept!: (ok: boolean) => void;
  const grow = vi.fn(() => new Promise<boolean>(done => { accept = done; }));
  const mount = async () => {
    await show(null);
    await show(<OriginPanel onClose={vi.fn()} />);
  };
  const input = () => $<HTMLInputElement>('root-wish')!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    useAuthStore.setState({ user: { userId: 'author', username: 'a', displayName: '甲', role: 'QA' } });
    useWorkbench.setState({ session: { ...initial.session, id: 't', canEdit: true, origin: { title: '目标', refs: [], notes: [] } }, grow });
    await mount();
    await type('怎么写？');
    await act(async () => { $('root-go')!.click(); });
    expect(grow).toHaveBeenCalledOnce();
    await mount();
    expect(input().value).toBe('怎么写？');
    if (scenario !== '未改动') await type('先列出四项');
    if (scenario === '改回原文') await type('怎么写？');
    await act(async () => accept(true));
    const expected = scenario === '未改动' ? '' : scenario === '接着写' ? '先列出四项' : '怎么写？';
    expect(readDraft(draftKey('t', 'origin'))?.text ?? '').toBe(expected);
    expect(input().value).toBe(expected);
    await mount();
    expect(input().value).toBe(expected);
  } finally {
    await show(null);
    useWorkbench.setState(initial);
    forgetTreeDrafts('t');
    useAuthStore.setState({ user: null });
    sessionStorage.clear();
  }
});

it('未发的追问跟着账号、画布和卡片，失败不清空，成功只清原稿', async () => {
  const initial = useWorkbench.getState();
  const grow = vi.fn().mockResolvedValue(false), keepNote = vi.fn().mockResolvedValue(false);
  const cards = ['a', 'b'].map<Direction>(id => ({
    id, parentId: 'origin', title: id, description: '主标题\n\n第一张卡', unknown: '', task: '', audience: '',
    refs: [], notes: [], inherited: [], status: 'idea', value: 3, difficulty: 2,
  }));
  const pick = (card?: Direction, user = 'u') => {
    useAuthStore.setState({ user: { userId: user, username: user, displayName: user, role: 'QA' } });
    return show(card && <DirectionPanel key={card.id} direction={card} onClose={vi.fn()} />);
  };
  const read = () => $<HTMLInputElement>('note-text')!.value;
  const type = (text: string) => act(async () => {
    const input = $('note-text')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = (id: string) => act(async () => { $(id)!.click(); });
  try {
    useWorkbench.setState({ session: { ...initial.session, id: 't', directions: cards, canEdit: true }, grow, keepNote });
    await pick(cards[0]);
    await type('先写四张卡');
    await click('note-limit');
    await pick(cards[1]);
    expect(read()).toBe('');
    await type('这条单独留着');
    await pick();
    await show(null);
    await pick(cards[0]);
    expect(grow).not.toHaveBeenCalled();
    expect(keepNote).not.toHaveBeenCalled();
    expect(read()).toBe('先写四张卡');
    expect($('note-limit')!.getAttribute('aria-pressed')).toBe('true');
    await click('say-go');
    expect(grow).toHaveBeenCalledWith({ kind: 'explore', nodeId: 'a', prompt: '先写四张卡', promptKind: 'limit' });
    expect(read()).toBe('先写四张卡');
    await click('note-keep');
    await show(null);
    await pick(cards[0]);
    expect(read()).toBe('先写四张卡');
    await act(async () => useWorkbench.setState({ session: { ...session(), id: 'other' } }));
    expect(read()).toBe('');
    await act(async () => useWorkbench.setState({ session: { ...session(), id: 't' } }));
    expect(read()).toBe('先写四张卡');
    let resolve!: (ok: boolean) => void;
    grow.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
    await click('say-go');
    await type('发出后接着写');
    await type('先写四张卡');
    await pick(cards[1]);
    await act(async () => resolve(true));
    await show(null);
    await pick(cards[0]);
    expect(read()).toBe('先写四张卡');
    await type('发出后接着写');
    grow.mockResolvedValue(true);
    await click('note-tip');
    expect(read()).toBe('发出后接着写');
    await click('say-go');
    await show(null);
    await pick(cards[0]);
    expect(read()).toBe('');
    expect($('note-limit')!.getAttribute('aria-pressed')).toBe('false');
    await pick(cards[1]);
    expect(read()).toBe('这条单独留着');
    await pick(cards[1], 'other-user');
    expect(read()).toBe('');
    await pick(cards[1]);
    await click('note-must');
    keepNote.mockResolvedValue(true);
    await click('note-keep');
    await show(null);
    await pick(cards[1]);
    expect(read()).toBe('');
    expect($('note-must')!.getAttribute('aria-pressed')).toBe('false');
    await type('删除画布时一起清理');
    await show(null);
    forgetTreeDrafts('t');
    await pick(cards[1]);
    expect(read()).toBe('');
    await type('换号后不应再出现');
    await show(null);
    useAuthStore.getState().login({ userId: 'other-user', username: 'b', displayName: '乙', role: 'QA' }, 'test');
    useWorkbench.setState({ session: { ...initial.session, id: 't', directions: cards, canEdit: true } });
    await pick(cards[1]);
    expect(read()).toBe('');
  } finally {
    await act(async () => { root.render(null); });
    useWorkbench.setState(initial);
    useAuthStore.setState({ user: null });
    sessionStorage.clear();
  }
});

it('在目标详情保留完整原话与差异，重复内容及空占位不再重复陈列', async () => {
  const initial = useWorkbench.getState();
  const focus = '第一次扫码可以领红包，第二次应该让顾客看见上一次的领取记录。'.repeat(4);
  const grow = vi.fn().mockResolvedValue(true);
  const origin = { title: '扫码领红包', asked: '扫码领红包', stated: ' N/A ', gap: '规则还没有说明重复扫码时怎么办', refs: [], notes: [] };
  try {
    useWorkbench.setState({ session: { ...useWorkbench.getInitialState().session, focus, origin, canEdit: true }, grow });
    await show(<OriginPanel onClose={vi.fn()} />);
    expect($('goal-original')?.textContent).toBe(focus);
    expect($('goal-asked')).toBeNull();
    expect($('goal-stated')).toBeNull();
    expect($('goal-gap')?.textContent).toContain(origin.gap);
    await act(async () => $('grow-gap')!.click());
    expect(grow).toHaveBeenCalledWith({ kind: 'root', prompt: origin.gap });
    const next = { ...origin, asked: '让顾客看见领取记录', stated: '一人仅可领取一次' };
    await act(async () => useWorkbench.setState({ session: { ...session(), origin: next, canEdit: false } }));
    expect($('goal-asked')?.textContent).toBe(next.asked);
    expect($('goal-stated')?.textContent).toBe(next.stated);
    expect($('grow-gap')).toBeNull();
  } finally {
    await show(null);
    useWorkbench.setState(initial);
  }
});

it('原文没读到，给「重新读取」，再读就有', async () => {
  api.material.mockResolvedValueOnce(fail).mockResolvedValue({ success: true, data: text });
  useWorkbench.setState({ session: { ...session(), id: 't', materials: [material], origin: { title: '目标', refs: [], notes: [] }, directions: [] } });
  await show(<OriginPanel onClose={vi.fn()} />);
  expect($('origin-panel')!.textContent).toContain('服务正在换新版本');
  expect($('origin-panel')!.textContent).not.toContain('正在读取');
  await act(async () => $('read-again')!.click());
  await wait();
  expect(all('root-ref')).toHaveLength(2);
});

it('最近涌现和论点没读到，记下原因，不当成没有', async () => {
  api.trees.mockResolvedValueOnce(fail); api.lenses.mockResolvedValueOnce(fail);
  useWorkbench.setState({ history: undefined, lenses: undefined });
  await useWorkbench.getState().loadHistory(); await useWorkbench.getState().loadLenses();
  expect(useWorkbench.getState()).toMatchObject({ history: undefined, historyError: '服务正在换新版本', lenses: undefined, lensError: '服务正在换新版本' });
  api.trees.mockResolvedValue({ success: true, data: { items: [], total: 0 } }); api.lenses.mockResolvedValue({ success: true, data: { items: [] } });
  await useWorkbench.getState().loadHistory(); await useWorkbench.getState().loadLenses();
  expect(useWorkbench.getState()).toMatchObject({ history: [], historyError: undefined, lenses: [], lensError: undefined });
});

it('汇聚时飘的最多六句，数字写实际选的', async () => {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
  const picked = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ...ref, paragraph: n, hash: `h${n}`, quote: `第 ${n} 句` }));
  useWorkbench.setState({ session: { ...session(), id: 't', materials: [material], directions: [], run: { id: 'r', treeId: 't', kind: 'launch', status: 'Running', phase: 'think', picked, liveText: '', expected: 3, landed: 0, revision: 1, createdAt: new Date().toISOString() } } });
  await show(<GatherStage session={session()} onPhase={vi.fn()} lines={[]} flight={{ current: { at: 1 } }} />);
  expect(document.querySelectorAll('.emw-strip')).toHaveLength(6);
  expect(document.querySelector('.emw-progress')!.textContent).toContain('7 段原文');
});

const work = (kind: EmergenceWork['kind'], over: Partial<EmergenceWork> = {}): EmergenceWork => ({ id: kind, treeId: 't', nodeId: 'n', kind, title: '两问选套餐', state: 'done', stateLabel: '', createdAt: '', ...over });
it('没有封面的网页和演示用页面本身缩小，条目和方案带上自己的图标', async () => {
  const page = { id: 's', siteUrl: 'https://x.test/a/index.html' };
  await show(<>{[work('web', { page }), work('deck', { page }), work('knowledge'), work('plan'), work('poster', { imageUrl: '/p.png' })].map((w) => <div key={w.id} data-testid="one"><WorkThumb work={w} description="先问人数" /></div>)}</>);
  const [web, deck, entry, plan, poster] = all('one');
  expect([web, deck].map((x) => x.querySelector<HTMLElement>('[data-testid=page-thumb]')?.dataset.url)).toEqual([page.siteUrl, page.siteUrl]);
  expect(poster.querySelector('img')!.getAttribute('src')).toBe('/p.png');
  const icons = [web, deck, entry, plan, poster].map((x) => x.querySelector('.emw-thumb-kind')?.innerHTML);
  expect(new Set(icons).size, '五种各有各的图标').toBe(5);
  expect(icons.every(Boolean)).toBe(true);
});
