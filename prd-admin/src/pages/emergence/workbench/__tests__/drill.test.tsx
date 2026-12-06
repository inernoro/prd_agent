// @vitest-environment jsdom
/**
 * 分栏：往下多少层都一层一列排开，每层一样宽、字不截断；点哪条，它下面那层就排在右边。
 * 2026-12-06 用户在预览上的原话：「2 个节点以后就压缩了内容，我甚至无法向下去思考」。
 */
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DrillColumns, pathTo } from '../DrillColumns';
import { ORIGIN, type Direction, type Session } from '../model';
import { useWorkbench } from '../store';

vi.mock('../hero/motion', () => ({ isStill: () => true }));

const LONG = '先把每一位客户的第一次下单记下来，再看他们三十天内回来了几次，回来的人里有多少是因为上一次的提醒。';
const dir = (id: string, parentId: string): Direction => ({ id, parentId, title: `第 ${id} 条`, description: LONG, task: '', audience: '', unknown: '', refs: [], notes: [], inherited: [], value: 3, difficulty: 2, status: 'idea', face: 0 });
/* 一条一直往下长到第七层，另有一个主方向和一条旁支 */
const chain = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const directions = [...chain.map((id, i) => dir(id, i ? chain[i - 1] : ORIGIN)), dir('z', ORIGIN), dir('c2', 'b')];
const session = (): Session => ({ ...useWorkbench.getState().session, id: 't', canEdit: true, directions, works: [], probes: [], origin: { title: '让老客户回来', refs: [], notes: [] } });

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const grow = vi.fn(async () => undefined);
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollTo = vi.fn();
  useWorkbench.setState({ session: session(), selected: undefined, drill: undefined, armed: undefined, lit: undefined, busy: false, grow });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); grow.mockClear(); });

const columns = () => [...host.querySelectorAll<HTMLElement>('.emw-col')];
const titles = (col: HTMLElement) => [...col.querySelectorAll('[data-testid=direction-card] h3')].map(h => h.textContent);
const show = () => act(async () => root.render(<DrillColumns session={useWorkbench.getState().session} />));

it('路径从最上面一级走到它', () => {
  expect(pathTo({ directions }, 'g').map(d => d.id)).toEqual(chain);
  expect(pathTo({ directions }, 'c2').map(d => d.id)).toEqual(['a', 'b', 'c2']);
  expect(pathTo({ directions }, undefined)).toEqual([]);
});

it('一进来看第一个主方向；走到第七层，七层都排开，最后一列是它下面还没想的那层', async () => {
  await show();
  expect(useWorkbench.getState().drill).toBe('a');
  await act(async () => useWorkbench.setState({ drill: 'g' }));
  await show();
  const cols = columns();
  expect(cols).toHaveLength(8);
  expect(titles(cols[0])).toEqual(['第 a 条', '第 z 条']);
  expect(titles(cols[2])).toEqual(['第 c 条', '第 c2 条']);
  expect(titles(cols[6])).toEqual(['第 g 条']);
  expect(cols[7].querySelector('[data-testid=explore-here]')).not.toBeNull();
  /* 每一层的卡字都是完整的，没有因为深而换成缩略的样子 */
  expect(cols[6].querySelector('.emw-cc-open > p')!.textContent).toBe(LONG);
  expect([...host.querySelectorAll('[data-testid=direction-card][data-path]')].map(c => (c as HTMLElement).dataset.id)).toEqual(chain);
  expect(host.querySelector('[data-testid=direction-card][data-on]')!.getAttribute('data-id')).toBe('g');
});

it('点旁支，右边换成它下面那层；点路径上的一级就退回去', async () => {
  useWorkbench.setState({ drill: 'e' });
  await show();
  const c2 = host.querySelector<HTMLElement>('[data-id=c2] .emw-cc-open')!;
  await act(async () => c2.click());
  await show();
  expect(useWorkbench.getState().drill).toBe('c2');
  expect(columns()).toHaveLength(4);
  const crumb = [...host.querySelectorAll<HTMLButtonElement>('.emw-path button')].find(b => b.textContent === '第 a 条')!;
  await act(async () => crumb.click());
  await show();
  expect(columns()).toHaveLength(2);
});

it('还没往下想的那一条，卡上就能继续探索；点了它就成了正看着的那条，按钮挪到右边那一列', async () => {
  useWorkbench.setState({ drill: 'a' });
  await show();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-id=z] [data-testid=explore]')!.click());
  expect(grow).toHaveBeenCalledWith({ kind: 'explore', nodeId: 'z' });
  expect(useWorkbench.getState().drill).toBe('z');
  expect(host.querySelector('[data-id=a] [data-testid=explore]'), '已经往下想过的不再给这个按钮').toBeNull();
  await show();
  expect(host.querySelector('[data-id=z] [data-testid=explore]'), '正看着的这条，按钮在右边那一列，卡上不重复').toBeNull();
  expect(host.querySelector('[data-testid=explore-here]')).not.toBeNull();
});

it('正在往下写的那条，作为一张虚线卡出现在它那一层的最后，写完前点不动', async () => {
  const run = { id: 'r', treeId: 't', kind: 'explore', status: 'Running', phase: 'write', nodeId: 'z', picked: [], liveText: '', expected: 3, landed: 1, revision: 1, draftTitle: '正在写的新方向', draftDescription: '写到一半', createdAt: new Date().toISOString() } as unknown as NonNullable<Session['run']>;
  useWorkbench.setState({ drill: 'z', session: { ...session(), run } });
  await show();
  const last = columns().at(-1)!, ghost = last.querySelector<HTMLElement>('[data-testid=growing]')!;
  expect(ghost.textContent).toContain('正在写的新方向');
  expect(ghost.dataset.id, '还没有编号，拖论点也落不上去').toBeUndefined();
  await act(async () => ghost.querySelector<HTMLElement>('.emw-cc-open')!.click());
  expect(useWorkbench.getState().drill).toBe('z');
  expect(last.querySelector('[data-testid=explore-here]'), '正在写就不再给「继续探索」').toBeNull();
});

it('每层一样宽，卡里的字不截断', () => {
  const css = readFileSync('src/pages/emergence/workbench/workbench.css', 'utf8');
  const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? '';
  expect(rule('.emw-col')).toMatch(/flex: none; width: 320px/);
  expect(css.match(/\.emw-cc[^{]*\{[^}]*line-clamp/), '分栏的卡不许截字').toBeNull();
});
