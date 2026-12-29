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

const api = vi.hoisted(() => ({ trees: vi.fn(), material: vi.fn() }));
vi.mock('@/services', async (load) => ({ ...await load<object>(), listEmergenceTrees: api.trees, readEmergenceMaterial: api.material }));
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
