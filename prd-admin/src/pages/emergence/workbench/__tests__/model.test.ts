import { describe, expect, it, vi } from 'vitest';
import type { EmergenceDetail, EmergenceMaterial, EmergenceNode, EmergenceProbe, EmergenceRef, EmergenceRun } from '@/services/contracts/emergence';
import { locateParagraph } from '@/components/emergence/paragraph';
import { clip, cracksOf, gathered, goalRefs, growingAt, kidsOf, openPairs, ORIGIN, toSession, treeMarkdown, unusedCount, usageLine, usesAt } from '../model';
import { BODY, branchSeat, branchView, branchTurns, deferFraming, LANE, latestOpen, layoutTree, openingView, pathTo, READABLE, readingView, revealPrimary, revealResults, ROW_GAP, tidyOrder, wholeView, type Box } from '../treeLayout';
import { patternOf } from '../Stars';
import { branchLight, constellation, shelfOf } from '../treeLayout';

const ref = (materialId: string, paragraph: number, quote = `${materialId} 的第 ${paragraph} 段`): EmergenceRef => ({ materialId, paragraph, materialTitle: `材料${materialId}`, quote, hash: `${materialId}${paragraph}` });
const node = (id: string, over: Partial<EmergenceNode> = {}): EmergenceNode => ({
  id, treeId: 't', parentId: 'seed', parentIds: [], title: `方向${id}`, description: `说明${id}`, groundingContent: '', bridgeAssumptions: [], missingCapabilities: [],
  nodeType: 'capability', valueScore: 3, difficultyScore: 2, status: 'idea', tags: [], createdAt: '', ...over,
});
const seed = node('seed', { parentId: undefined, nodeType: 'seed', title: '原点' });

it('只亮起沿途的方向、直属下一层和对应的作品。切换枝条时不会把上条线也照亮', () => {
  const s = toSession(detail([seed, node('a'), node('b'), node('c', { parentId: 'a' }), node('d', { parentId: 'c' }),
    node('e', { parentId: 'c' }), node('f', { parentId: 'd' }), node('g', { parentId: 'b' })]));
  const first = branchLight(s, 'c');
  expect(first.path).toEqual(['a', 'c']);
  expect(first.visible).toEqual(new Set([ORIGIN, 'a', 'c', 'd', 'e', ...['a', 'c', 'd', 'e'].map(shelfOf)]));
  expect(first.route.has('d')).toBe(false);
  expect(branchLight(s, 'g').path).toEqual(['b', 'g']);
  expect(branchLight(s, 'missing').path).toEqual([]);
});

it('全局包含旁支和深层方向，忽略空位。窄窗口和超长的树也能完整取景', () => {
  const chain = Array.from({length: 32}, (_, i) => node('deep' + i, { parentId: i ? 'deep' + (i - 1) : 'b' }));
  const s = toSession(detail([seed, node('a'), node('b'), node('c'), node('sibling', {parentId: 'a'}), ...chain]));
  for (const [w,h] of [[458,332],[1120,720],[800,430]]) {
    const { points, view } = constellation(s, [], w, h);
    expect(points.size).toBe(s.directions.length + 1);
    expect(points.has('slot')).toBe(false);
    expect(points.has('sibling')).toBe(true);
    for (const p of points.values()) {
      const x = p.x * view.zoom + view.x, y = p.y * view.zoom + view.y;
      expect(x > 0 && x < w && y > 0 && y < h).toBe(true);
    }
  }
});

it('继续探索只预留位置。无论分批到达几条，父节点和已经出现的子方向都不改位置', () => {
  const branch = { id: 'r', parent: 'b', expected: 3 };
  const batch = [1,2,3].map(i => node('kid'+i, { parentId: branch.parent, runId: branch.id }));
  const layout = (count: number, done = false) => {
    const tree = toSession(detail([seed, node('a'), node('b'), node('c'), ...batch.slice(0,count)]));
    const boxes = layoutTree({ ...tree, branch: done ? undefined : branch }, undefined, () => 310, 'b');
    expect(tree.directions).toHaveLength(3 + count);
    return boxes;
  };
  const empty = layout(0);
  for (const n of [1,2,3]) {
    const boxes = layout(n);
    expect(boxes.get('b')).toEqual(empty.get('b'));
    for (let i = 0; i < n; i++) {
      expect(boxes.get(batch[i].id)).toEqual(empty.get(branchSeat('r',i)));
      expect(boxes.has(branchSeat('r',i))).toBe(false);
    }
  }
  const two = layout(2,true);
  expect(two.has(branchSeat('r',2))).toBe(false);
  expect(two.get('kid1')!.x + two.get('kid2')!.x).toBe(2 * two.get('b')!.x);
  const seats = [0,1,2].map(i => ({ ...empty.get(branchSeat('r',i))!, height: 310 }));
  const room = { width: 1100, height: 850, over: [], below: 92 };
  const parent = empty.get('b')!;
  const view = branchView({ x: 0, y: 0, zoom: 1.3 },parent,seats,room);
  expect(parent.y * view.zoom + view.y).toBeGreaterThanOrEqual(50);
  expect((seats[0].y + 310) * view.zoom + view.y).toBeLessThan(room.height - room.below);
  expect((seats[2].x + LANE) * view.zoom + view.x).toBeLessThan(room.width);
});
const material = (id: string): EmergenceMaterial => ({ id, kind: 'document', title: `材料${id}`, state: 'ok', paragraphs: 4, readTo: 4, used: [] });
const detail = (nodes: EmergenceNode[], over: Partial<EmergenceDetail> = {}): EmergenceDetail => ({
  tree: { id: 't', title: '一次涌现', isPublic: false, fedCount: 0, useSystem: false, legacy: false, createdAt: '', updatedAt: '' },
  canEdit: true, materials: [material('a'), material('b')], nodes, messages: [], works: [], ...over,
});
const run = (over: Partial<EmergenceRun>): EmergenceRun => ({ id: 'r', treeId: 't', kind: 'explore', status: 'Running', phase: 'spread', picked: [], liveText: '', expected: 3, landed: 0, revision: 1, createdAt: '', ...over });

it('截取引用和提问建议时保留完整的生僻字，仍清理末尾标点和半截英文', () => {
  expect(clip('姓名𠮷田', 3)).toBe('姓名…');
  expect(clip('姓名𠮷田', 4)).toBe('姓名𠮷…');
  expect(clip('姓名𠮷', 4)).toBe('姓名𠮷');
  expect(clip('姓名，𠮷田', 4)).toBe('姓名…');
  expect(clip('姓名，ABC 说明', 5)).toBe('姓名…');
});

describe('旧涌现树照样能打开', () => {
  const old = toSession(detail([
    seed,
    node('1', { groundingContent: '种子里说过导出很慢', techPlan: '先做导出队列', missingCapabilities: ['排队'], bridgeAssumptions: ['有人在等'] }),
    node('2'), node('11', { parentId: '1' }),
    node('c', { parentId: '1', parentIds: ['1', '2'], nodeType: 'combination' }),
    node('f', { parentId: 'c', parentIds: ['c'], nodeType: 'fantasy' }),
    node('lost', { parentId: '已经删掉的' }),
  ]));
  const at = (id: string) => old.directions.find((d) => d.id === id)!;

  it('一条都不丢，父节点没了的挂回原点', () => {
    expect(old.directions.map((d) => d.id)).toEqual(['1', '2', '11', 'c', 'f', 'lost']);
    expect(at('lost').parentId).toBe(ORIGIN);
    expect(at('11').parentId).toBe('1');
    expect(at('c')).toMatchObject({ kind: 'combo', parents: ['1', '2'] });
    expect(at('f')).toMatchObject({ kind: 'dream', parents: ['c'] });
  });
  it('没有逐段依据的只给说明，不冒充原文', () => {
    expect(at('1')).toMatchObject({ refs: [], grounding: '种子里说过导出很慢', task: '先做导出队列', unknown: '有人在等；排队' });
  });
  it('互相指着的坏数据不会转圈', () => {
    const s = toSession(detail([seed, node('x', { parentId: 'y' }), node('y', { parentId: 'x' })]));
    expect(s.directions.every((d) => d.parentId === ORIGIN)).toBe(true);
  });
  it('只有种子的旧树停在讨论，没有原点', () => {
    expect(toSession(detail([seed])).origin).toBeUndefined();
  });
});

describe('攒下的原文和占位', () => {
  it('引用过的去重，没权限看的不算', () => {
    const message = { id: 'm', role: 'assistant' as const, text: '', createdAt: '', refs: [ref('a', 1), ref('a', 1), ref('b', 2, '')] };
    expect(gathered({ messages: [message, { ...message, role: 'user', refs: [ref('b', 3)] }] })).toEqual([ref('a', 1)]);
  });
  it('同一句话按指纹认：段号变过也是一条，段号撞上也不会并成一条', () => {
    const old = { ...ref('a', 2, '131 次'), hash: 'x' }, now = { ...ref('a', 1, '131 次'), hash: 'x' }, other = { ...ref('a', 2, '58 人'), hash: 'y' };
    const message = { id: 'm', role: 'assistant' as const, text: '', createdAt: '', refs: [old, now, other] };
    expect(gathered({ messages: [message] }).map((r) => r.quote)).toEqual(['131 次', '58 人']);
  });
  it('正在写的那一条占在它要落的位置上', () => {
    const nodes = [seed, node('1'), node('2'), node('3')];
    expect(growingAt(toSession(detail(nodes, { run: run({ nodeId: '2', draftTitle: '先' }) })))).toMatchObject({ parentId: '2', title: '先' });
    expect(growingAt(toSession(detail(nodes, { run: run({ kind: 'combine' }) })))).toMatchObject({ kind: 'combo', parents: ['1', '2'] });
    expect(growingAt(toSession(detail(nodes, { run: run({ kind: 'root', expected: 1 }) })))).toMatchObject({ parentId: ORIGIN });
    expect(growingAt(toSession(detail(nodes, { run: run({ nodeId: '2', landed: 3 }) })))).toBeUndefined();
    expect(growingAt(toSession(detail(nodes, { run: run({ kind: 'discuss' }) })))).toBeUndefined();
  });
  it('接过的两条不再接一次', () => {
    const s = toSession(detail([seed, node('1'), node('2'), node('3'), node('c', { parentIds: ['1', '2'], nodeType: 'combination' })]));
    expect(openPairs(s).map((p) => p.map((d) => d.id))).toEqual([['2', '3']]);
  });
  it('原文前面插了一段，引用仍指到同一段；改掉了就说找不到', () => {
    expect(locateParagraph({ paragraph: 2, hash: 'x' }, ['a', 'x'])).toBe(2);
    expect(locateParagraph({ paragraph: 2, hash: 'x' }, ['新', 'a', 'x'])).toBe(3);
    expect(locateParagraph({ paragraph: 2, hash: 'x' }, ['a', '改过'])).toBe(0);
  });
  it('导出写清依据来自哪一段，旧依据照实标明', () => {
    const text = treeMarkdown(toSession(detail([seed, node('1', { refs: [ref('a', 2)] }), node('2', { groundingContent: '旧说明' })])));
    expect(text).toContain('依据：《材料a》第 2 段');
    expect(text).toContain('依据（来自方向说明）：旧说明');
  });
});

describe('一直带着的话、升降、原文用量', () => {
  it('自己的和继承来的分开，导出只写自己的', () => {
    const s = toSession(detail([seed, node('1', { notes: [{ id: 'n', kind: 'limit', text: '不改现有页面' }] }), node('11', { parentId: '1', wish: '做成游戏', wishKind: 'idea' })],
      { inherited: { 11: [{ id: 'n', kind: 'limit', text: '不改现有页面', fromId: '1', fromTitle: '方向1' }] } }));
    expect(s.directions[1]).toMatchObject({ notes: [], wishKind: 'idea', inherited: [{ fromId: '1' }] });
    expect(treeMarkdown(s).split('限制：不改现有页面')).toHaveLength(2);
  });
  it('没人用的只算读到的；原文挪了位置，用量跟着走', () => {
    expect(unusedCount({ materials: [{ ...material('a'), paragraphs: 9, readTo: 5, used: [1, 2, 8] }] })).toBe(3);
    const s = toSession(detail([seed, node('1', { refs: [ref('a', 2)] })]));
    expect(usesAt(s, 'a', 3, ['x', 'y', 'a2']).map((d) => d.id)).toEqual(['1']);
    expect(usesAt(s, 'a', 2, ['x', 'y', 'a2'])).toEqual([]);
  });
});

describe('论点问出来的', () => {
  const probe = (id: string, nodeId: string, state: EmergenceProbe['state'], over: Partial<EmergenceProbe['lens']> = {}): EmergenceProbe => ({
    id, treeId: 't', nodeId, lens: { id, deck: '关键假设', code: 'A-08', title: '值守', ask: '我们默认有人在', ...over }, title: `问题${id}`, text: '周末来问的人没人接', see: '翻上个月周末的咨询', fix: '没人在时页面先给答案。', state, createdAt: '',
  });
  it('没处理的是黑缝，处理过的是金缝，没问出问题的没有缝', () => {
    const s = toSession(detail([seed, node('1')], { probes: [probe('a', '1', 'open'), probe('b', '1', 'firm'), probe('c', '1', 'clear'), probe('d', 'seed', 'grown')] }));
    expect(cracksOf(s, '1')).toEqual(['open', 'firm']);
    expect(cracksOf(s, s.origin!.id)).toEqual(['grown']);
  });
  it('去掉加固留下的要求，缝和当时的办法都还在', () => {
    const s = toSession(detail([seed, node('1', { notes: [] })], { probes: [probe('a', '1', 'firm')] }));
    expect(cracksOf(s, '1')).toEqual(['firm']);
    expect(s.probes[0].fix).toBe('没人在时页面先给答案。');
  });
  it('正在追问不算在长方向', () => {
    expect(growingAt(toSession(detail([seed, node('1')], { run: run({ kind: 'probe', nodeId: '1' }) })))).toBeUndefined();
  });
  it('导出带上问过的和加固过的关键假设，没加固的、别的牌不算', () => {
    const s = toSession(detail([{ ...seed, notes: [{ id: 'n', kind: 'must', text: '先问人数' }] }, node('1'), node('2')], {
      probes: [probe('a', '1', 'firm'), probe('b', '2', 'firm'), probe('c', 'seed', 'open', { code: 'A-01' }), probe('d', '1', 'firm', { deck: '加固六问', code: undefined })],
    }));
    const text = treeMarkdown(s), json = text.match(/```json\n"assumptions": ([\s\S]+?)\n```/)![1];
    expect(JSON.parse(json)).toEqual([{ id: 'A-08', if_broken: '没人在时页面先给答案；没人在时页面先给答案' }]);
    expect(text).toContain('整棵树都带着：\n\n- 要求：先问人数');
    expect(text).toContain('问「目标」：问题c。周末来问的人没人接。怎么加固：没人在时页面先给答案。（还没处理）');
  });
  it('没问过就不多写两节', () => {
    expect(treeMarkdown(toSession(detail([seed, node('1')])))).not.toMatch(/追问|关键假设/);
  });
});

describe('原文用量说成一句话', () => {
  const m = (paragraphs: number, readTo: number, used: number[]) => ({ materials: [{ ...material('a'), paragraphs, readTo, used }] });
  it.each([
    [m(3, 3, [1, 2, 3]), '3 段都用上了。'],
    [m(3, 3, [1]), '3 段。用上了 1 段，2 段还没人用。'],
    [m(9, 5, [1, 2, 3, 4, 5]), '9 段。读到的 5 段都用上了，还有 4 段太长这次没读到。'],
    [m(9, 5, [1]), '9 段。用上了 1 段，4 段还没人用，还有 4 段太长这次没读到。'],
  ])('%#', (s, line) => { expect(usageLine(s)).toBe(line); });
  it('目标用到的，是攒下的加上定目标的那一段，不重复算', () => {
    expect(goalRefs(toSession(detail([{ ...seed, refs: [ref('a', 1)], goalRef: ref('a', 2) }, node('1')]))).map((r) => r.paragraph)).toEqual([1, 2]);
    expect(goalRefs(toSession(detail([{ ...seed, refs: [ref('a', 1)], goalRef: ref('a', 1) }, node('1')])))).toHaveLength(1);
  });
});

describe('树长大以后谁也不压谁', () => {
  const tall = (id: string) => id === 'origin' ? 240 : id.startsWith('shelf') ? 150 : 180 + (id.length * 37) % 140;
  const clash = (boxes: Map<string, Box>) => {
    const list = [...boxes].filter(([id]) => id !== 'slot');
    return list.flatMap(([a, p], i) => list.slice(i + 1).filter(([b, q]) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + tall(b) && q.y < p.y + tall(a)).map(([b]) => `${a} 压住 ${b}`));
  };
  const work = (nodeId: string) => ({ id: `w${nodeId}`, treeId: 't', nodeId, kind: 'web' as const, title: '', state: 'done' as const, stateLabel: '', createdAt: '' });
  const s = toSession(detail([
    seed, node('1'), node('22'), node('333'),
    node('1a', { parentId: '1' }), node('1ab', { parentId: '1a' }), node('1abc', { parentId: '1ab' }), node('1abcd', { parentId: '1abc' }),
    /* 升成主方向的也长在上一级下面 */
    node('1up', { parentId: '1a', main: true }), node('1up2', { parentId: '1up' }),
    node('c1', { parentIds: ['1', '22'], nodeType: 'combination' }), node('c22', { parentIds: ['22', '333'], nodeType: 'combination' }),
    node('c22k', { parentId: 'c22' }), node('f', { parentIds: ['c1', 'c22'], nodeType: 'fantasy' }), node('ff2', { parentIds: ['c1'], nodeType: 'fantasy' }),
  ], { works: [work('1'), work('1a'), work('c1'), work('f')] }));

  it('展开任何一支都不压，第一排的每一张都在，那一支一路到底都在', () => {
    for (const d of [undefined, ...s.directions]) {
      const boxes = layoutTree(s, undefined, tall, d?.id);
      for (const band of s.directions.filter(x => x.kind || x.parentId === ORIGIN)) expect(boxes.has(band.id), `${band.id} 没有位置`).toBe(true);
      for (const id of pathTo(s, d?.id)) for (const kid of s.directions.filter(x => x.parentId === id)) expect(boxes.has(kid.id), `展开 ${d?.id} 时 ${kid.id} 没有位置`).toBe(true);
      expect(clash(boxes), `展开 ${d?.id}`).toEqual([]);
    }
  });
  it('每一条都有展开得到它的路', () => {
    for (const d of s.directions) expect(layoutTree(s, undefined, tall, d.parentId).has(d.id) || layoutTree(s, undefined, tall, d.id).has(d.id), d.id).toBe(true);
  });
  it('正在长的那一条也有自己的位置', () => {
    for (const r of [run({ kind: 'dream' }), run({ kind: 'explore', nodeId: '1ab' }), run({ kind: 'root' })]) {
      const t = toSession(detail([seed, node('1'), node('22'), node('333'), node('1a', { parentId: '1' }), node('1ab', { parentId: '1a' })], { run: r }));
      const ghost = growingAt(t)!, boxes = layoutTree(t, ghost, tall, r.nodeId);
      expect(boxes.has(ghost.id), r.kind).toBe(true);
      expect(clash(boxes)).toEqual([]);
    }
  });
  it('旧树只有组合没有主方向，也排得开', () => {
    const t = toSession(detail([seed, node('1'), node('11', { parentId: '1' }), node('12', { parentId: '1' }), node('c', { parentIds: ['11', '12'], nodeType: 'combination' })]));
    expect(clash(layoutTree(t, undefined, tall, '11'))).toEqual([]);
  });
  it('靠边的方向能向两侧展开，相邻两组平分让出的空间，不会把末组一直挤到右边', () => {
    const tree = toSession(detail([seed, node('a'), node('b'), ...['a', 'b'].flatMap(parentId =>
      [1, 2, 3].map(i => node(parentId + i, { parentId, runId: parentId })))]));
    const boxes = layoutTree(tree, undefined, tall, undefined, true);
    const x = (id: string) => boxes.get(id)!.x;
    expect(x('a2') - x('a')).toBe(x('b') - x('b2'));
    expect(x('a1')).toBeLessThan(x('a'));
    expect(x('a3') + LANE).toBeLessThan(x('b1'));
    expect(clash(boxes)).toEqual([]);
    const single = layoutTree(tree, undefined, tall, 'a');
    expect(single.get('a2')!.x).toBe(single.get('a')!.x);
  });
  it('同方向多轮追问分排，作品架和下次生成的占位卡不重叠，第一排仍能继续下钻', () => {
    const tree = toSession(detail([seed, node('a'), node('b'),
      ...[1, 2, 3].map(i => node('old' + i, { parentId: 'a', runId: 'first' })),
      node('new', { parentId: 'a', runId: 'r' }), node('deep', { parentId: 'old2' })],
    { works: [work('old1')], run: run({ nodeId: 'a', landed: 1 }) }));
    const ghost = growingAt(tree)!;
    const boxes = layoutTree(tree, ghost, tall, 'old2', true);
    const at = (id: string) => boxes.get(id)!;
    expect(at('new').y).toBe(at(ghost.id).y);
    expect(at('new').y).toBeGreaterThan(at('shelf-old1').y + tall('shelf-old1'));
    expect((at('new').x + at(ghost.id).x) / 2).toBe(at('a').x);
    expect(at('new').into!.x).toBeLessThan(at('old1').x);
    expect(at('old2').out!.x).toBeGreaterThan(at(ghost.id).x + LANE);
    const moved = new Map([['old2', { x: -300, y: 400 }], ['new', { x: 900, y: 850 }]]);
    expect(branchTurns(boxes, moved, 'old2', 'deep')).toEqual({});
    expect(branchTurns(boxes, moved, 'a', 'new')).toEqual({});
    expect(branchTurns(boxes, moved, 'a', ghost.id).into).toEqual(at(ghost.id).into);
    expect(branchTurns(boxes, new Map(), 'old2', 'deep').out).toEqual(at('old2').out);
    expect(at('deep').y).toBeGreaterThan(at('new').y + tall('new'));
    expect(clash(boxes)).toEqual([]);
  });
  it('整理只换同级左右顺序，保持父子、作品架和生成顺序，再整理不漂移', () => {
    const before = layoutTree(s, undefined, tall, undefined, true);
    const dragged = new Map([['333', { x: -200, y: 800 }], ['1up', { x: -400, y: 100 }]]);
    const order = tidyOrder([], s.directions, before, dragged);
    const after = layoutTree(s, undefined, tall, undefined, true, order);
    expect(after.get('333')!.x).toBeLessThan(after.get('1')!.x);
    expect(after.get('1up')!.x).toBeLessThan(after.get('1ab')!.x);
    expect(after.get('1up2')!.y).toBeGreaterThan(after.get('1up')!.y);
    expect(after.get('shelf-1')!.x - after.get('1')!.x).toBe(before.get('shelf-1')!.x - before.get('1')!.x);
    expect(kidsOf(s, '1a').map(d => d.id)).toEqual(['1ab', '1up']);
    expect(tidyOrder(order, s.directions, after, new Map())).toEqual(order);
    expect(clash(after)).toEqual([]);
  });
});

describe('一直往下拆：每一层都是整卡，横着铺在上一级下面', () => {
  const size = (id: string) => id === 'origin' ? 240 : id.startsWith('shelf') ? 150 : 330, card = { width: 190, height: 150 };
  /* 1 往下拆三条，第二条再拆三条，一直到第六层；2 下面也拆了，但没展开 */
  const nodes = [seed, node('1'), node('2'), node('3'), node('2a', { parentId: '2' }), node('2b', { parentId: '2' })];
  let up = '1';
  for (let level = 1; level <= 5; level++) {
    const ids = ['a', 'b', 'c'].map(k => `${up}${k}`);
    ids.forEach(id => nodes.push(node(id, { parentId: up })));
    up = ids[1];
  }
  const deep = toSession(detail(nodes)), open = up;
  const room = (width: number, height: number, dense = true) => ({ width, height, card, dense });
  const boxes = layoutTree(deep, undefined, size, open);

  it('每一张都和第一排一样宽，同一层排在同一高度，在上一级下面', () => {
    for (const [id, b] of boxes) if (deep.directions.some(d => d.id === id)) expect(b.w, id).toBe(LANE);
    for (const id of pathTo(deep, open)) {
      const kids = deep.directions.filter(d => d.parentId === id).map(d => boxes.get(d.id)!), p = boxes.get(id)!;
      if (!kids.length) continue;
      expect(new Set(kids.map(k => k.y)).size, `${id} 的下一层在同一高度`).toBe(1);
      expect(kids[0].y, `${id} 的下一层在它下面`).toBeGreaterThanOrEqual(p.y + size(id) + ROW_GAP);
      const l = Math.min(...kids.map(k => k.x)), r = Math.max(...kids.map(k => k.x + k.w));
      expect(p.x + p.w / 2, `${id} 对着它的下一层`).toBeGreaterThanOrEqual(l);
      expect(p.x + p.w / 2).toBeLessThanOrEqual(r);
    }
  });
  it('只展开正在看的那一支，别的支收着', () => {
    expect(boxes.has('2a')).toBe(false);
    expect(boxes.has('1a'), '同一层的兄弟还在').toBe(true);
    expect(boxes.has('1aa'), '兄弟的下一层收着').toBe(false);
    expect(layoutTree(deep, undefined, size, '2').has('2a'), '点到哪支展开哪支').toBe(true);
  });
  it('一直往下也不往右长：每层都收在第一排的宽度里', () => {
    const right = Math.max(...['1', '2', '3'].map(id => boxes.get(id)!.x + LANE));
    for (const [id, b] of boxes) if (deep.directions.some(d => d.id === id)) expect(b.x + b.w, id).toBeLessThanOrEqual(right);
  });
  it('进来时展开的是最近拆出来的那一层', () => {
    expect(latestOpen(deep)).toBe(open.slice(0, -1));
    expect(latestOpen(toSession(detail([seed, node('1'), node('2')])))).toBeUndefined();
  });
  it('首次测量后马上完成追问，旧开场与选中定时器不能抢回视野', () => {
    vi.useFakeTimers();
    try {
      const epoch = { current: 0 }, camera = vi.fn();
      deferFraming(epoch, 120, () => camera('opening'));
      deferFraming(epoch, 60, () => camera('parent'));
      epoch.current++;
      camera('result');
      vi.advanceTimersByTime(150);
      expect(camera.mock.calls).toEqual([['result']]);
      deferFraming(epoch, 60, () => camera('next'));
      vi.advanceTimersByTime(60);
      expect(camera).toHaveBeenLastCalledWith('next');
    } finally { vi.useRealTimers(); }
  });
  it('追问、继续探索、再追问：每层新卡都在工具栏和底部操作条之间，能平移就不改缩放', () => {
    const screen = { width: 1040, height: 664, below: 92, over: [{ l: 870, t: 10, r: 1020, b: 138 }] };
    let view = { x: 40, y: 22, zoom: 1.1 };
    for (const [parent, count] of [['1', 2], ['1b', 3], ['1bb', 2]] as const) {
      const row = ['a', 'b', 'c'].slice(0, count).map(k => ({ ...boxes.get(parent + k)!, height: k === 'b' ? 308 : 252 }));
      const next = revealResults(view, row, screen);
      expect(next.zoom).toBe(view.zoom);
      expect(next.y).toBeLessThan(view.y);
      for (const c of row) {
        expect(c.x * next.zoom + next.x).toBeGreaterThanOrEqual(14);
        expect((c.x + c.w) * next.zoom + next.x).toBeLessThanOrEqual(screen.width - 14);
        expect((c.y - 34) * next.zoom + next.y).toBeGreaterThanOrEqual(146);
        expect((c.y + c.height) * next.zoom + next.y).toBeLessThanOrEqual(screen.height - screen.below);
      }
      expect(revealResults(next, row, screen)).toBe(next);
      view = next;
    }
  });
  it('同一张卡追问多轮，只跟随本轮孩子并保持返回次序，旧卡仍在原位', () => {
    const s = toSession(detail([seed, node('1'), node('2'), node('old', { parentId: '1' }),
      node('past', { parentId: '1', runId: 'prev' }), node('b', { parentId: '1', runId: 'now' }),
      node('other', { parentId: '2', runId: 'now' }), node('a', { parentId: '1', runId: 'now' })]));
    expect(kidsOf(s, '1', 'now').map(d => d.id)).toEqual(['b', 'a']);
    expect(kidsOf(s, '1', 'cancelled')).toEqual([]);
    expect(kidsOf(s, '1').map(d => d.id)).toEqual(['old', 'past', 'b', 'a']);
  });
  it('新卡已经露全就保持原地，只差高度时只向上移刚好够用的距离', () => {
    const screen = { width: 960, height: 640, below: 92, over: [] };
    const row = [{ x: 180, y: 1160, w: LANE, height: 264 }, { x: 450, y: 1160, w: LANE, height: 252 }];
    const visible = { x: 45, y: -970, zoom: 1 };
    expect(revealResults(visible, row, screen)).toBe(visible);
    expect(revealResults({ ...visible, y: -800 }, row, screen)).toEqual({ ...visible, y: 640 - 92 - 1160 - 264 - 10 });
  });
  it('窄画布只为本轮结果缩小，重复追问时不把左边已有的方向也算进来', () => {
    const screen = { width: 700, height: 640, below: 92, over: [{ l: 0, t: 8, r: 680, b: 56 }] };
    const row = [4, 5, 6].map(i => ({ x: i * 270, y: 1900, w: LANE, height: 252 }));
    const view = { x: 0, y: 0, zoom: 1 };
    const next = revealResults(view, row, screen);
    expect(next.zoom).toBeCloseTo((700 - 28) / (3 * LANE + 2 * 22 + 20));
    expect(next.zoom * BODY).toBeGreaterThanOrEqual(READABLE);
    expect(row[0].x * next.zoom + next.x).toBeGreaterThan(14);
    expect((row[2].x + LANE) * next.zoom + next.x).toBeLessThan(700 - 14);
    expect(revealResults({ ...view, zoom: .55 }, row, screen).zoom).toBe(.55);
    expect(revealResults(view, [], screen)).toBe(view);
    const small = revealResults(view, row, { ...screen, width: 480 });
    expect(small.zoom * BODY).toBeCloseTo(READABLE);
    expect(row[0].x * small.zoom + small.x).toBeGreaterThan(14);
    expect((row[0].x + LANE) * small.zoom + small.x).toBeLessThan(480);
  });
  it('历史展开详情时先平移整排，窄窗再缩小到刚好容纳三张卡', () => {
    const row = [0, 1, 2].map(i => ({ x: i * 270, y: 400, w: LANE, height: 278 }));
    const old = { zoom: .87, x: 155, y: 13 };
    for (const width of [744, 836, 612]) {
      const screen = { width, height: 448, below: 92, over: [{ l: 8, r: 350, t: 8, b: 52 }] };
      const view = revealPrimary(old, row, screen);
      expect(view.zoom).toBeCloseTo(Math.min(.87, (width - 28) / 808));
      expect(view.x).toBeGreaterThanOrEqual(14);
      expect(view.x + 788 * view.zoom).toBeLessThanOrEqual(width - 14);
      expect(view.y + 678 * view.zoom).toBeLessThanOrEqual(356);
      expect(revealPrimary(view, row, screen)).toBe(view);
    }
  });
  it('从深层旧图直达主卡时三张都在，直达下级时读下级', () => {
    const ids = ['1', '2', '3'], screen = { width: 612, height: 448, below: 92, over: [] };
    const frame = (id: string) => openingView(boxes, size, room(612, 448), id, { ids, screen });
    for (const id of ids) {
      const view = frame(id);
      expect(view.x + boxes.get('1')!.x * view.zoom).toBeGreaterThanOrEqual(14);
      expect(view.x + (boxes.get('3')!.x + LANE) * view.zoom).toBeLessThanOrEqual(598);
    }
    expect(frame(open)).toEqual(openingView(boxes, size, room(612, 448), open));
  });
  it('重开三方向时原问题避开工具条，长摘要只缩到刚好能读，短窗优先主卡', () => {
    const screen = { width: 1092, height: 632, over: [], below: 14, goal: { y: 176, top: 48 } };
    const view = { zoom: 1, x: 152, y: -155 };
    for (const y of [413, 545]) {
      const row = [0, 1, 2].map(i => ({ x: i * 270, y, w: LANE, height: 272 }));
      const at = revealPrimary(view, row, screen);
      expect(at.zoom).toBeCloseTo(y === 413 ? 1 : 570 / 651);
      expect(at.y + 176 * at.zoom).toBeGreaterThanOrEqual(48);
      expect(at.y + (y + 282) * at.zoom).toBeLessThanOrEqual(618);
      const short = revealPrimary(view, row, { ...screen, height: 448, below: 92 });
      expect(short.zoom).toBe(1);
      expect(short.y + (y + 282) * short.zoom).toBeLessThanOrEqual(356);
    }
  });
  it('上下分栏看七层全图，首排可点，末层在操作条上方', () => {
    const tall = new Map<string, Box>([['origin', { x: 166, y: 0, w: 430 }]]);
    for (let i = 0; i < 7; i++) tall.set(String(i), { x: 270, y: 308 + i * 360, w: LANE });
    const view = wholeView(tall, id => id === 'origin' ? 240 : 292, {
      width: 836, height: 448, card: { width: 0, height: 40 }, dense: true,
    });
    expect(view.y + 308 * view.zoom).toBeGreaterThan(40);
    expect(view.y + (2468 + 292) * view.zoom).toBeLessThanOrEqual(448 - 87);
  });
  it('全图回到选中卡恢复可读比例，手动缩小或已经能读时不改缩放', () => {
    const overview = { x: 20, y: 114, zoom: .2517 };
    expect(readingView(overview)).toBe(overview);
    expect(readingView(overview, .87).zoom).toBe(.87);
    expect(readingView(overview, .35).zoom * BODY).toBe(READABLE);
    const near = { ...overview, zoom: .9 };
    expect(readingView(near, 1)).toBe(near);
  });
  it('一排卡的行星各不一样，也和上一级不一样', () => {
    for (const id of pathTo(deep, open)) {
      const kids = deep.directions.filter(d => d.parentId === id), up = deep.directions.find(d => d.id === id)!;
      const marks = kids.map(k => patternOf(deep, k));
      expect(new Set(marks).size, `${id} 下面那一排`).toBe(kids.length);
      expect(marks, `${id} 的下一层不和它一样`).not.toContain(patternOf(deep, up));
    }
    expect(['1', '2', '3'].map(id => patternOf(deep, deep.directions.find(d => d.id === id)!)), '主方向还是原来那颗').toEqual([0, 1, 2]);
  });
  it('首屏优先放全三条主方向，只缩到刚好露出两边的外圈，宽屏沿用全图比例', () => {
    const ids = ['1', '2', '3'], tree = toSession(detail([seed, ...ids.map(id => node(id))]));
    const first = layoutTree(tree, undefined, size);
    const frame = (width: number, focus?: string) => openingView(first, size, room(width, 800, false), focus, {
      ids, screen: { width, height: 800, below: 14, over: [{ l: 8, r: 350, t: 8, b: 40 }] },
    });
    const view = frame(744, '1');
    expect(view.zoom).toBeCloseTo(716 / 808);
    expect(view.zoom * BODY).toBeGreaterThan(READABLE);
    expect(frame(1340, '1')).toEqual(wholeView(first, size, room(1340, 800, false)));
    for (const [width, at] of [[744, view], [600, frame(600)]] as const) {
      expect(at.x - 10 * at.zoom).toBeCloseTo(14);
      expect(at.x + (first.get('3')!.x + LANE + 10) * at.zoom).toBeCloseTo(width - 14);
    }
  });
  it('整棵放得下就看整棵；放不下按原大停在正看的那一条，不缩小', () => {
    const few = toSession(detail([seed, node('1'), node('2'), node('3')]));
    const whole = layoutTree(few, undefined, size), wide = room(1340, 800, false);
    expect(openingView(whole, size, wide)).toEqual(wholeView(whole, size, wide));
    for (const [w, h] of [[1340, 800], [990, 800], [800, 600]]) {
      const at = boxes.get(open)!, view = openingView(boxes, size, room(w, h), open);
      expect(view.zoom * BODY, `${w}x${h}`).toBeGreaterThanOrEqual(READABLE);
      expect(view.zoom, '按原大').toBe(1);
      expect(at.y * view.zoom + view.y, '正看的那一条在画面里').toBeGreaterThanOrEqual(0);
      expect(at.y * view.zoom + view.y).toBeLessThan(h);
      expect(wholeView(boxes, size, room(w, h)).zoom, '整理才看整棵').toBeLessThan(view.zoom);
    }
  });
});
