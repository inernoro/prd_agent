// @vitest-environment jsdom
/** 首页主视觉的外壳：没有 WebGL 有静态图，减少动态先给静帧，离开就释放，句子来自真实材料，转场落到页面上的字 */
import { readFileSync } from 'node:fs';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmergenceWorkbench } from '../EmergenceWorkbench';
import { GatherStage } from '../GatherStage';
import { heroLayout, type Flight } from '../hero/Hero';
import { SYSTEM_LINES } from '../hero/lines';
import { useWorkbench } from '../store';
import { forgetStop, lastStop, saveStop, stopsOf, useLastStop } from '../HomeIdeas';
import { placeWorlds, skyOf } from '../hero/starfield';
import { atlasOf, orbitOf } from '../hero/constellations';
import { topicsOf } from '../hero/topics';

const api = vi.hoisted(() => ({ trees: vi.fn(), material: vi.fn(), detail: vi.fn() }));
vi.mock('@/services', async (load) => ({ ...await load<object>(), listEmergenceTrees: api.trees, readEmergenceMaterial: api.material, getEmergenceTree: api.detail }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }), useIsMobile: () => false }));
const scene = vi.hoisted(() => ({ create: vi.fn(), webgl: true }));
vi.mock('../hero/scene', () => ({ createScene: scene.create }));
vi.mock('../hero/motion', async (load) => ({ ...await load<object>(), hasWebGL: () => scene.webgl }));

const made = () => scene.create.mock.results.at(-1)!.value as Record<string, ReturnType<typeof vi.fn>>;
const given = () => scene.create.mock.calls.at(-1)![0] as { still: boolean; onFirstFrame(): void; onLaunch(at: number): void; canvas: HTMLCanvasElement };
const material = { id: 'm', kind: 'document' as const, title: '访谈', state: 'ok' as const, paragraphs: 2, readTo: 2, used: [] };
const untouched = useWorkbench.getInitialState();
let host: HTMLElement, root: Root, reduced = false;
const home = () => document.querySelector<HTMLElement>('.emw')!;
const show = async () => { await act(async () => root.render(<MemoryRouter initialEntries={['/emergence']}><EmergenceWorkbench /></MemoryRouter>)); await act(async () => { await new Promise(r => setTimeout(r, 30)); }); };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduced && q.includes('reduced-motion'), addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  /* 这里当作有显卡的电脑；没有显卡的在 motion.test.ts */
  HTMLCanvasElement.prototype.getContext = ((kind: string) => kind === 'webgl2' ? { RENDERER: 1, getExtension: () => null, getParameter: () => 'ANGLE (NVIDIA GeForce RTX 4060)' } : null) as never;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  reduced = false; scene.webgl = true; localStorage.clear();
  scene.create.mockReset().mockImplementation((h: { canvas: HTMLCanvasElement }) => ({ canvas: h.canvas, lines: vi.fn(), typed: vi.fn(), pointer: vi.fn(), press: vi.fn(), bloom: vi.fn(), launch: vi.fn(), land: vi.fn(), redraw: vi.fn(), dispose: vi.fn() }));
  api.trees.mockResolvedValue({ success: true, data: { total: 0, items: [] } }); api.material.mockReset();
  useWorkbench.setState(untouched, true);
  host = document.body.appendChild(document.createElement('div')); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('回答是一段带引用的说明，点第二个问句就原样发出，不替换草稿或发起涌现', async () => {
  await show();
  const ask = vi.fn(), launch = vi.fn();
  const followUps = ['交易为什么留在星球？', '怎么隔离客户和员工的请求？', '压测要关注哪些指标？'];
  const message = { id: 'm', role: 'assistant' as const, text: '交易仍由星球处理。两类接口共用线程池。', refs: [], followUps, createdAt: new Date().toISOString() };
  await act(async () => useWorkbench.setState(s => ({ ask, launch, draft: '还没写完', view: 'discussion', session: { ...s.session, id: 't', messages: [message] } })));
  const questions = home().querySelectorAll<HTMLButtonElement>('[data-testid=follow-up]');
  expect(Array.from(questions, q => q.textContent)).toEqual(followUps);
  expect(home().querySelector('.emw-answer')?.textContent).toBe(message.text);
  await act(async () => questions[1].click());
  expect(ask).toHaveBeenCalledWith(followUps[1], 'followUp');
  expect(ask).toHaveBeenCalledTimes(1);
  expect(launch).not.toHaveBeenCalled();
  expect(home().querySelector<HTMLTextAreaElement>('[data-testid=question]')!.value).toBe('还没写完');
  await act(async () => useWorkbench.setState({ busy: true }));
  expect(questions[0].disabled).toBe(true);
  await act(async () => useWorkbench.setState(s => ({ busy: false, session: { ...s.session, canEdit: false } })));
  expect(home().querySelector('[data-testid=follow-ups]')).toBeNull();
  expect(home().textContent).toContain(message.text);
});

it('上传新材料期间，追问和输入框一起等待，上传完成后才能接着问', async () => {
  await show();
  let finish!: () => void;
  const upload = new Promise<void>(resolve => { finish = resolve; });
  const addFiles = vi.fn(() => upload), ask = vi.fn();
  const message = { id: 'a', role: 'assistant' as const, text: '交易由星球处理。', refs: [], followUps: ['压测要看什么？'], createdAt: new Date().toISOString() };
  await act(async () => useWorkbench.setState(s => ({ addFiles, ask, draft: '未发送', session: { ...s.session, id: 't', messages: [message] } })));
  const file = new File(['压测记录'], '压测.txt');
  const input = home().querySelector<HTMLInputElement>('[data-testid=files]')!;
  Object.defineProperty(input, 'files', { value: [file] });
  const button = (id: string) => home().querySelector<HTMLButtonElement>(`[data-testid=${id}]`)!;
  const actions = ['ask', 'compose-launch', 'follow-up'].map(button);
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(addFiles).toHaveBeenCalledWith([file]);
  expect(actions.map(b => b.disabled)).toEqual([true, true, true]);
  await act(async () => button('follow-up').click());
  expect(ask).not.toHaveBeenCalled();
  await act(async () => { finish(); await upload; });
  expect(actions.map(b => b.disabled)).toEqual([false, false, false]);
  await act(async () => button('follow-up').click());
  expect(ask).toHaveBeenCalledWith(message.followUps[0], 'followUp');
});

it('历史回答没有建议问题时，仍能读到完整结论，陈述句不当追问', async () => {
  await show();
  const point = '方'.repeat(199) + '𠮷田，验收由产品负责人确认';
  const message = { id: 'm', role: 'assistant' as const, text: `第一条。${point}[1]。下一条。`, refs: [], createdAt: new Date().toISOString() };
  await act(async () => useWorkbench.setState(s => ({ view: 'discussion', session: { ...s.session, id: 't', messages: [message] } })));
  expect(home().textContent).toContain(point);
  expect(home().querySelector('[data-testid=follow-up]')).toBeNull();
  expect(home().querySelector('button.emw-point')).toBeNull();
});

it('换一组灵感、预览、点选都不会提交，选中后只填入草稿，输入时不再出现示例', async () => {
  await show();
  const ideas = () => [...home().querySelectorAll<HTMLButtonElement>('[data-testid=idea]')];
  const input = home().querySelector<HTMLTextAreaElement>('[data-testid=question]')!;
  const before = ideas()[0].textContent;
  await act(async () => home().querySelector<HTMLButtonElement>('[aria-label=换一组想法]')!.click());
  const pick = ideas()[0];
  expect(pick.textContent).not.toBe(before);
  await act(async () => pick.focus());
  const sentence = input.placeholder;
  expect(sentence).toContain('发布会');
  expect(input.value).toBe('');
  await act(async () => pick.click());
  expect(input.value).toEqual(sentence);
  expect(document.activeElement).toBe(input);
  expect(ideas()).toHaveLength(0);
  expect(home().dataset.mode).toBe('home');
});

it('接着上次只对应当前账号仍有的记录', () => {
  const row = { id: 't', title: '上次的问题', directions: 3, works: [], nodeCount: 8, updatedAt: '', quote: '' };
  saveStop('u', { tree: 't', node: 'd', depth: 4 });
  expect(lastStop('u', [row])).toEqual({ tree: 't', node: 'd', depth: 4, title: row.title });
  expect(lastStop('v', [row])).toBeUndefined();
  expect(lastStop('u', [])).toBeUndefined();
  sessionStorage.removeItem('emergence.stop.u');
});

it('上次探索不在最近列表时，不能跳到更早的树，补读后恢复上次的方向', () => {
  const recent = Array.from({ length: 6 }, (_, i) => ({ id: 'r' + i, title: '最近' + i, directions: 3 }));
  saveStop('reader', { tree: 'r0', node: 'first', depth: 1 });
  const last = { tree: 'far', node: 'target', depth: 3 };
  saveStop('reader', last);
  expect(lastStop('reader', recent)).toBeUndefined();
  expect(lastStop('reader', recent, recent[0])).toBeUndefined();
  expect(lastStop('reader', recent, { id: 'far', title: '旧想法', directions: 9 })).toEqual({ ...last, title: '旧想法' });
});

it('最近一页删空后仍能按原树取回停留位置，未读完时不提前查询', async () => {
  saveStop('reader', { tree: 'far', node: 'target', depth: 3 });
  api.detail.mockClear().mockResolvedValue({ success: true, data: { tree: { id: 'far', title: '旧想法' }, nodes: [{ id: 'target' }] } });
  function Probe({ loaded }: { loaded: boolean }) {
    const stop = useLastStop('reader', loaded ? [] : undefined);
    return <span>{stop?.title}{stop?.node}</span>;
  }
  await act(async () => root.render(<Probe loaded={false} />));
  expect(api.detail).not.toHaveBeenCalled();
  await act(async () => root.render(<Probe loaded />));
  expect(api.detail).toHaveBeenCalledTimes(1);
  expect(api.detail).toHaveBeenCalledWith('far');
  expect(host.textContent).toBe('旧想法target');
});

it('每棵树分别记住方向和取景，重选不会抹掉镜头，删除后仍能回到另一棵', () => {
  const old = { tree: 'old', node: 'n', depth: 4, frame: { x: .34, y: .23, zoom: 1.19 } };
  const other = { tree: 'other', node: 'p', depth: 2 };
  saveStop('reader', old);
  saveStop('reader', other);
  saveStop('reader', { tree: 'old', node: 'n', depth: 4 });
  expect(stopsOf('reader')).toEqual([old, other]);
  expect(stopsOf('visitor')).toEqual([]);
  saveStop('reader', { tree: 'old', node: 'new', depth: 1 });
  expect(stopsOf('reader')[0].frame).toBeUndefined();
  forgetStop('reader', 'old');
  expect(stopsOf('reader')).toEqual([other]);
  localStorage.setItem('emergence.stops.reader', 'bad data');
  expect(stopsOf('reader')).toEqual([]);
});

it('真实历史才会上轨，键盘可读原问题，离开后收起，点选打开同一条记录', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: 'recent-' + i, title: '摘要' + i, directions: 0, question: '那天的问题' + i,
    works: [], nodeCount: 0, updatedAt: new Date().toISOString(), quote: '',
  }));
  const open = vi.fn();
  useWorkbench.setState({ open });
  api.trees.mockResolvedValue({ success: true, data: { items, total: items.length } });
  await show();
  const stars = home().querySelectorAll<HTMLButtonElement>('[data-testid=orbit-tree]');
  expect(stars).toHaveLength(4);
  await act(async () => stars[2].focus());
  expect(home().querySelector('[role=tooltip]')?.textContent).toContain(items[2].question);
  await act(async () => stars[2].blur());
  expect(home().querySelector('[role=tooltip]')).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await act(async () => stars[2].click());
  expect(open).toHaveBeenCalledWith(items[2].id, { node: undefined });
});

const galaxyRows = Array.from({ length: 124 }, (_, i) => ({
  id: 'galaxy-' + i, title: '想法' + i, directions: 3, origin: '点子' + i,
  nodeCount: i % 20, works: [], quote: '', updatedAt: '2026-12-08T02:23:00Z',
}));

it('原标签页同一方向再次保存后，关掉该标签页仍能接着上次', () => {
  const stop = { tree: 'old', node: 'here', depth: 2 };
  sessionStorage.setItem('emergence.stop.legacy', JSON.stringify(stop));
  saveStop('legacy', stop);
  sessionStorage.removeItem('emergence.stop.legacy');
  expect(stopsOf('legacy')).toEqual([stop]);
});

it('连续刷新最近列表时先发后到的旧列表不会让已删的方向重现', async () => {
  const reply = (start: number) => ({ success: true, data: { items: galaxyRows.slice(start, start + 6), total: 124 - start } });
  let finish!: () => void;
  api.trees.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(reply(1)); }))
    .mockResolvedValueOnce(reply(2));
  const earlier = useWorkbench.getState().loadHistory();
  await useWorkbench.getState().loadHistory();
  finish();
  await earlier;
  expect(useWorkbench.getState().history).toEqual(reply(2).data.items);
});

it('再次刷新失败时，先发后到的成功结果仍可恢复星系入口', async () => {
  const items = galaxyRows.slice(0, 6);
  let finish!: () => void;
  api.trees.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ success: true, data: { items, total: 124 } }); }))
    .mockResolvedValueOnce({ success: false, error: { message: '网络中断' } });
  const earlier = useWorkbench.getState().loadHistory();
  await useWorkbench.getState().loadHistory();
  expect(useWorkbench.getState().historyError).toBe('网络中断');
  finish();
  await earlier;
  expect(useWorkbench.getState().history).toEqual(items);
  expect(useWorkbench.getState().historyError).toBeUndefined();
});

it('上百棵树各记各的，重新打开最早一棵也能取回原方向和镜头', () => {
  const frame = { zoom: .8, x: .27, y: -.19 };
  galaxyRows.forEach(({ id }) => saveStop('owner', { tree: id, node: id + '-3', depth: 4, frame }));
  expect(stopsOf('owner')).toHaveLength(124);
  expect(stopsOf('owner').at(-1)).toEqual({ tree: 'galaxy-0', node: 'galaxy-0-3', depth: 4, frame });
  expect(stopsOf('visitor')).toEqual([]);
});

it.each([[1550, 900], [780, 600], [375, 683]])('%i × %i 上的星位可重现，星心不被另一颗星的点击区覆盖', (width, height) => {
  const sky = skyOf(width, height), worlds = placeWorlds(sky, galaxyRows);
  expect(worlds).toEqual(placeWorlds(sky, galaxyRows));
  expect(worlds).toHaveLength(124);
  for (const p of worlds) {
    expect(Math.min(p.x, p.y, width - p.x, height - p.y)).toBeGreaterThan(p.size / 2);
    expect(worlds.every(q => p === q || Math.hypot(p.x - q.x, p.y - q.y) >= q.hit / 2)).toBe(true);
  }
});

const themes = ['扫码领红包怎么防止多发', '红包不到账怎么办', '开瓶以后能看到红包记录吗', '想把「屋顶花园」画下来', '屋顶花园需要多少阳光', '如何设计一个灯塔'].map((title, i) => ({
  ...galaxyRows[i], title, origin: title,
}));

it('从历史里找共同话题，跨问法聚合，单独的想法不硬塞，一棵树只出现一次', () => {
  expect(topicsOf(themes)).toEqual([{ label: '红包', members: [0, 1, 2] }, { label: '屋顶花园', members: [3, 4] }]);
  expect(topicsOf(galaxyRows)).toEqual([]);
  expect(topicsOf(themes.slice(0, 1))).toEqual([]);
  const related = [themes[0], themes[5]].map(row => ({ ...row, heads: ['方向一', '核对历史流水', '核对历史流水'] }));
  expect(topicsOf(related)).toEqual([{ label: '核对历史流水', members: [0, 1] }]);
  expect(topicsOf(related.map(row => ({ ...row, heads: ['方向一'] })))).toEqual([]);
});

it.each([[1810, 1050], [936, 660], [374, 703]])('%i × %i 上的星团、单星和内部行星都能点到，返回时保持位置', (w, h) => {
  const sky = skyOf(w, h);
  const groups = Array.from({ length: 15 }, (_, i) => ({ label: String(i), members: Array.from({ length: 8 }, (__, j) => i * 8 + j) }));
  const atlas = atlasOf(sky, galaxyRows, groups);
  expect(atlas.byStar.size).toBe(120);
  expect(atlas.worlds).toHaveLength(124);
  expect(atlas.worlds).toEqual(atlasOf(sky, galaxyRows, groups).worlds);
  for (const cluster of atlas.clusters) {
    expect(atlas.clusters.every(c => cluster === c || Math.abs(cluster.x - c.x) > c.r || Math.abs(cluster.y - c.y) > .5 * c.r)).toBe(true);
    const points = [...orbitOf(sky, cluster, atlas.worlds).planets.values()];
    expect(points).toHaveLength(8);
    for (const p of points) {
      expect(Math.min(p.x, p.y, w - p.x, h - p.y)).toBeGreaterThan(p.hit / 2);
      expect(points.every(q => p === q || Math.hypot(q.x - p.x, q.y - p.y) >= q.hit / 2)).toBe(true);
    }
  }
});

it('点击星团只拉近这个主题，退出可重选，点星才会打开对应的树', async () => {
  reduced = true;
  const open = vi.fn();
  useWorkbench.setState({ open });
  api.trees.mockResolvedValue({ success: true, data: { items: themes, total: themes.length } });
  await show();
  const click = (sel: string) => act(async () => home().querySelector<HTMLButtonElement>(sel)!.click());
  await click('[data-testid=galaxy-open]');
  expect(home().querySelectorAll('.emw-cluster:enabled')).toHaveLength(2);
  expect(home().querySelectorAll('.emw-galaxy-star:enabled')).toHaveLength(1);
  await click('.emw-cluster[data-name="红包"]');
  expect(home().querySelectorAll('.emw-galaxy-star:enabled')).toHaveLength(3);
  await act(async () => { home().querySelector('.emw-galaxy')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(home().querySelectorAll('.emw-cluster:enabled')).toHaveLength(2);
  await click('.emw-cluster[data-name="屋顶花园"]');
  expect(home().querySelectorAll('.emw-galaxy-star:enabled')).toHaveLength(2);
  expect(open).not.toHaveBeenCalled();
  await click('.emw-galaxy-star[data-tree="galaxy-4"]');
  expect(open).toHaveBeenCalledWith('galaxy-4', { node: undefined });
});

it('首页保留四星，输入区滚轮不切换，拉远后继续读取第二页，点选打开原树', async () => {
  reduced = true;
  const open = vi.fn();
  useWorkbench.setState({ open });
  api.trees.mockImplementation((page: number, limit: number) => ({
    success: true, data: { items: galaxyRows.slice((page - 1) * limit, page * limit), total: galaxyRows.length },
  }));
  await show();
  const wheel = (to: string, deltaY: number, wheelDeltaY?: number) => act(async () => {
    const event = new WheelEvent('wheel', { bubbles: true, deltaY });
    if (wheelDeltaY !== undefined) Object.defineProperty(event, 'wheelDeltaY', { value: wheelDeltaY });
    home().querySelector(to)!.dispatchEvent(event);
  });
  expect(home().querySelectorAll('[data-testid=orbit-tree]')).toHaveLength(4);
  await wheel('textarea', 100, -120);
  await wheel('.emw-hero', 40, -120);
  await wheel('.emw-hero', 49, -120);
  await wheel('.emw-hero', 110);
  expect(home().querySelector('.emw-galaxy')).toBeNull();
  await wheel('.emw-hero', 100, -120);
  expect(api.trees).toHaveBeenCalledWith(2, 100);
  await wheel('.emw-galaxy', -90);
  const stars = home().querySelectorAll<HTMLButtonElement>('[data-testid=galaxy-tree]');
  expect(stars).toHaveLength(124);
  await act(async () => stars[117].click());
  expect(open).toHaveBeenCalledWith('galaxy-117', { node: undefined });
});

it.each([{ ctrlKey: true }, { metaKey: true }, { deltaMode: 1 }])('捏合、组合键和按行滚动能拉远 %o', async options => {
  reduced = true;
  api.trees.mockResolvedValue({ success: true, data: { items: galaxyRows.slice(0, 6), total: 6 } });
  await show();
  await act(async () => {
    home().querySelector('.emw-hero')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 6, ...options }));
  });
  expect(home().querySelector('.emw-galaxy')).not.toBeNull();
});

it('第二页暂时读不到时仍能打开第一页，重试后按树去重', async () => {
  reduced = true;
  let failed = false;
  api.trees.mockImplementation((page: number, limit: number) => {
    if (page === 2 && !failed) { failed = true; return { success: false }; }
    return { success: true, data: { items: galaxyRows.slice(page === 2 ? 99 : 0, page * limit), total: 124 } };
  });
  await show();
  await act(async () => home().querySelector<HTMLButtonElement>('[data-testid=galaxy-open]')!.click());
  expect(home().querySelectorAll('.emw-galaxy-star')).toHaveLength(100);
  const retry = home().querySelector<HTMLButtonElement>('.emw-galaxy footer button')!;
  expect(retry.textContent).toContain('重新读取');
  await act(async () => retry.click());
  expect(home().querySelectorAll('.emw-galaxy-star')).toHaveLength(124);
});

it('没有 WebGL：有静态图，不建画布，开始涌现照样能点', async () => {
  scene.webgl = false;
  await show();
  expect(document.querySelector<HTMLImageElement>('[data-testid=hero-fx] img')!.src).toContain('river');
  expect(scene.create).not.toHaveBeenCalled();
  expect(document.querySelector('[data-testid=hero-fx] canvas')).toBeNull();
  expect(document.querySelector('[data-testid=launch]'), '首页只留输入框里一个开始涌现').toBeNull();
  const launch = document.querySelector<HTMLButtonElement>('[data-testid=compose-launch]')!;
  expect(launch.disabled).toBe(false);
  expect(launch.textContent).toBe('开始涌现');
  expect(launch.title).toContain('留空也能从本系统生成方向');
  expect(home().querySelector<HTMLButtonElement>('[data-testid=ask]')!.disabled).toBe(true);
  expect(home().querySelector('[data-testid=scope]')).toBeNull();
});
it('首次打开和重新打开材料菜单时，第一项获得焦点前就已定位到加号', async () => {
  await show();
  const add = home().querySelector<HTMLButtonElement>('[data-testid=add-material]')!;
  const positions: string[][] = [];
  const record = () => {
    const menu = document.querySelector<HTMLElement>('[role=menu]')!;
    positions.push([menu.style.left, menu.style.top]);
  };
  for (const left of [120, 240]) {
    add.getBoundingClientRect = () => new DOMRect(left, 100, 36, 36);
    document.addEventListener('focusin', record, { once: true });
    await act(async () => add.click());
    await act(async () => add.click());
  }
  expect(positions).toEqual([['120px', '142px'], ['240px', '142px']]);
});
it('加号按需展示材料入口，保留草稿和本系统的范围开关', async () => {
  await show();
  const add = home().querySelector<HTMLButtonElement>('[data-testid=add-material]')!;
  const actions = () => [...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')];
  const setSystem = vi.fn();
  api.material.mockResolvedValue({ success: true, data: { paragraphs: ['访谈正文'] } });
  await act(async () => add.click());
  expect(actions().map(b => b.textContent)).toEqual(['选知识库', '上传材料']);
  await act(async () => add.click());
  expect(actions()).toHaveLength(0);
  await act(async () => useWorkbench.setState(s => ({ setSystem, session: { ...s.session, system: false, materials: [material] }, draft: '怎么写？' })));
  expect(home().querySelector('[data-testid=scope-material]')?.textContent).toContain(material.title);
  expect(home().querySelector('[data-testid=suggestion]')).toBeNull();
  await act(async () => add.click());
  await act(async () => actions().find(b => b.textContent === '加入本系统')!.click());
  expect(setSystem).toHaveBeenCalledWith(true);
  expect(useWorkbench.getState().draft).toBe('怎么写？');
  expect(actions()).toHaveLength(0);
});
it('系统减少动态：先是静帧，点「播放动效」就动，记在这个浏览器里', async () => {
  reduced = true;
  await show();
  expect(given().still).toBe(true);
  await act(async () => given().onFirstFrame());
  const first = made();
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid=play-motion]')!.click());
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(first.dispose).toHaveBeenCalledTimes(1);
  expect(given().still).toBe(false);
  await act(async () => given().onFirstFrame());
  expect(document.querySelector('[data-testid=play-motion]')).toBeNull();
  await act(async () => root.render(null)); await show();
  expect(given().still, '再来一次不用再点').toBe(false);
});
it('点星核只展开和收回星尘，草稿不变，不会开始涌现', async () => {
  await show();
  await act(async () => { given().onFirstFrame(); useWorkbench.getState().patch({ draft: '怎么写？' }); });
  const star = home().querySelector<HTMLButtonElement>('.emw-orbit')!;
  await act(async () => star.click());
  expect(made().bloom).toHaveBeenLastCalledWith(true);
  expect(star.getAttribute('aria-pressed')).toBe('true');
  await act(async () => star.click());
  expect(made().bloom).toHaveBeenLastCalledWith(false);
  expect(made().launch).not.toHaveBeenCalledWith(true);
  expect(useWorkbench.getState().draft).toBe('怎么写？');
});
it.each([true, false])('点星轨草稿回到原输入框，长文不截断，也不发起生成，WebGL=%s', async webgl => {
  scene.webgl = webgl;
  await show();
  const draft = '第一次独自看星星。'.repeat(8) + '月亮怎么认得我？';
  await act(async () => {
    if (webgl) given().onFirstFrame();
    useWorkbench.getState().patch({ draft });
  });
  const orbit = home().querySelector<HTMLButtonElement>('.emw-orbit-draft')!;
  const question = home().querySelector<HTMLTextAreaElement>('[data-testid=question]')!;
  expect(orbit.textContent).toBe(draft.slice(-40));
  await act(async () => orbit.click());
  expect(document.activeElement).toBe(question);
  expect(question.value).toBe(draft);
  if (webgl) expect(made().launch).not.toHaveBeenCalledWith(true);
  await act(async () => useWorkbench.getState().patch({ draft: '' }));
  expect(home().querySelector('.emw-orbit-draft')).toBeNull();
});
it('离开首页就释放，画布也拿走', async () => {
  await show();
  const now = made();
  expect(document.querySelectorAll('[data-testid=hero-fx] canvas')).toHaveLength(1);
  await act(async () => root.render(null));
  expect(now.dispose).toHaveBeenCalledTimes(1);
  expect(document.querySelector('canvas')).toBeNull();
});
it('打字送进河里，拼音没选好字之前不送', async () => {
  await show();
  const box = document.querySelector<HTMLTextAreaElement>('[data-testid=question]')!;
  await act(async () => useWorkbench.getState().patch({ draft: '同事' }));
  expect(made().typed).toHaveBeenLastCalledWith('同事');
  await act(async () => { box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); useWorkbench.getState().patch({ draft: '同事neng' }); });
  expect(made().typed).toHaveBeenLastCalledWith('同事');
  expect(home().querySelector('.emw-orbit-draft')?.textContent).toBe('同事');
  await act(async () => { useWorkbench.getState().patch({ draft: '同事能' }); box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); await new Promise(r => setTimeout(r, 10)); });
  expect(made().typed).toHaveBeenLastCalledWith('同事能');
});
it('放进材料还在首页；原文没读到前用系统能力的，读到就换成它的原文', async () => {
  let answer = (_: unknown) => {};
  api.material.mockReturnValue(new Promise(r => { answer = r; }));
  await show();
  const sent = () => (made().lines.mock.calls.at(-1)![0] as { text: string }[]).map(l => l.text);
  expect(sent().every(x => SYSTEM_LINES.includes(x))).toBe(true);
  await act(async () => useWorkbench.setState(s => ({ session: { ...s.session, id: 't', system: false, materials: [material] } })));
  expect(home().dataset.mode).toBe('home');
  expect(home().querySelectorAll('[data-testid=scope-material]')).toHaveLength(1);
  expect(home().querySelector('[data-testid=compose-launch]')?.getAttribute('title')).toContain('留空也能从所选材料生成方向');
  expect(sent().every(x => SYSTEM_LINES.includes(x))).toBe(true);
  await act(async () => answer({ success: true, data: { paragraphs: ['受访者丙：要是一开始就问我几个人用，我十秒就能选好。', '买完才发现基础套餐没有审阅。'] } }));
  expect(sent(), '短的先进河').toEqual(['买完才发现基础套餐没有审阅。', '受访者丙：要是一开始就问我几个人用，我十秒就能选好。']);
});
it('从首页点开始时保留同一张星空，收到方向前只有字，停下后可继续编辑原话', async () => {
  const draft = '想把每周的阅读笔记变成周末实验';
  const run = { id: 'r', treeId: 't', kind: 'launch', status: 'Running', phase: 'think', picked: [], liveText: '', expected: 3, landed: 0, revision: 1, createdAt: new Date().toISOString() } as const;
  const launch = vi.fn(async () => {
    useWorkbench.setState(s => ({ draft: '', settling: true, session: { ...s.session, id: 't', run } as never }));
  });
  useWorkbench.setState({ draft, launch });
  await show();
  await act(async () => given().onFirstFrame());
  const sky = home().querySelector('.emw-hero-fx');
  await act(async () => home().querySelector<HTMLButtonElement>('[data-testid=compose-launch]')!.click());
  expect(launch).toHaveBeenCalledTimes(1);
  expect(home().dataset.sprout).toBe('live');
  expect(home().querySelector('.emw-hero-fx')).toBe(sky);
  expect(home().querySelector('.emw-idea-caption')?.textContent).toBe(draft);
  expect([...home().querySelectorAll('.emw-idea-glyph')].map(n => n.textContent).join('')).toBe('一念起，万象生。');
  expect(home().querySelector('.emw-new-planet svg, [data-testid=direction-card]')).toBeNull();
  await act(async () => useWorkbench.setState(s => ({ settling: false, session: { ...s.session, run: undefined } as never })));
  expect(home().dataset.mode).toBe('home');
  expect(home().querySelector('.emw-grow')).toBeNull();
  expect(home().querySelector<HTMLElement>('.emw-home')?.inert).toBe(false);
  expect(home().querySelector<HTMLTextAreaElement>('[data-testid=question]')?.value).toBe(draft);
});

it('点进汇聚：画布还在动就走转场，走完才撤；半路停下走回首页，不留东西', async () => {
  await show();
  await act(async () => given().onFirstFrame());
  const run = { id: 'r', treeId: 't', kind: 'launch' as const, status: 'Running' as const, phase: 'think' as const, picked: [], liveText: '', expected: 3, landed: 0, revision: 1, createdAt: new Date().toISOString() };
  const start = () => act(async () => useWorkbench.setState(s => ({ settling: true, session: { ...s.session, id: 't', run } as never })));
  const stop = () => act(async () => useWorkbench.setState(s => ({ settling: false, session: { ...s.session, run: undefined } as never })));
  await start();
  expect(home().dataset.flying).toBe('true');
  expect(made().launch).toHaveBeenLastCalledWith(true);
  await stop();
  expect(home().dataset.mode).toBe('home');
  expect(made().launch).toHaveBeenLastCalledWith(false);
  await act(async () => given().onLaunch(0));
  await start();
  const now = made();
  await act(async () => given().onLaunch(1));
  expect(home().dataset.flying).toBeUndefined();
  expect(now.dispose).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-testid=hero-fx]'), '汇聚只剩它自己那一块画布').toBeNull();
  expect(home().dataset.landed).toBeUndefined();
});
it('飞的时候，页面上的句子先站好不显出来，把位置交给画布', async () => {
  const flight = createRef<Flight>() as { current: Flight }, place = vi.fn();
  flight.current = { at: 0.2, place };
  const lines = ['甲这句话在原文里。', '乙这句话也在。'].map(text => ({ text, materialId: 'm', from: '访谈', tone: 'red' }));
  useWorkbench.setState(s => ({ session: { ...s.session, id: 't', materials: [material], run: { id: 'r', treeId: 't', kind: 'launch', status: 'Running', phase: 'think', picked: [], liveText: '', expected: 3, landed: 0, revision: 1, createdAt: new Date().toISOString() } } }) as never);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, bezierCurveTo() {} })) as never;
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  await act(async () => root.render(<GatherStage session={useWorkbench.getState().session} onPhase={vi.fn()} lines={lines} flight={flight} />));
  expect((place.mock.calls[0][0] as HTMLElement[]).map(x => x.querySelector('p')!.textContent)).toEqual(lines.map(l => l.text));
  expect([...document.querySelectorAll<HTMLElement>('.emw-strip')].map(x => Number(x.style.opacity))).toEqual([0, 0]);
  flight.current.at = 1;
  await act(async () => { await new Promise(r => setTimeout(r, 120)); });
  expect([...document.querySelectorAll<HTMLElement>('.emw-strip')].map(x => Number(x.style.opacity))).toEqual([1, 1]);
  vi.restoreAllMocks();
});
it('核摆在文字和卡片中间空出来的地方，各种窗口都不压字、不出边', () => {
  for (const [w, h] of [[984, 668], [1340, 868], [1820, 1048]]) {
    const narrow = w < 1100, copy = { x0: 70, y0: 120, x1: narrow ? 500 : 640, y1: 480 }, at = heroLayout({ w, h, phone: false, narrow }, copy, { x0: 70, y0: h - 290, x1: w - 70, y1: h }, copy);
    expect(at.core.x - at.core.r).toBeGreaterThan(copy.x1); expect(at.core.x + at.core.r).toBeLessThan(w); expect(at.core.y + at.core.r).toBeLessThan(h - 290);
  }
});
it('手机上材料标签和建议各占一行横着滑，矮的手机核和标题一起往上收，「提问」才不会被挤出去', () => {
  const css = readFileSync('src/pages/emergence/workbench/workbench.css', 'utf8'), phone = css.slice(css.indexOf('@media (max-width: 767px)')), low = css.slice(css.indexOf('@media (max-width: 767px) and (max-height: 740px)'));
  expect(phone).toMatch(/ {2}\.emw \.emw-slide\.emw-slide \{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/);
  const page = readFileSync('src/pages/emergence/workbench/EmergenceWorkbench.tsx', 'utf8');
  for (const row of ['emw-scope', 'emw-suggest']) expect(page).toContain(`<Slide className="${row}"`);
  const top = (block: string) => Number(block.match(/\.emw-hero \{[^}]*?padding(?:-top)?: (\d+)px/)![1]), at = (y0: number) => heroLayout({ w: 359, h: 539, phone: true, narrow: true }, { x0: 14, y0, x1: 345, y1: y0 + 300 }, { x0: 0, y0: 600, x1: 359, y1: 800 }, { x0: 14, y0: y0 + 100, x1: 345, y1: y0 + 300 });
  // 手机首页的历史入口与最近涌现同行，星核上方不再有一行工具栏。
  const tall = top(phone), short = top(low);
  expect(short).toBeLessThanOrEqual(tall - 50);
  expect(at(short).core.r).toBeLessThan(at(tall).core.r);
  for (const y0 of [tall, short]) expect(y0 - at(y0).core.y - at(y0).core.r, '核和标题之间留得下两行句子').toBeGreaterThan(60);
});
