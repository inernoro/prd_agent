import { describe, expect, it } from 'vitest';
import type { EmergenceDetail, EmergenceMaterial, EmergenceNode, EmergenceRef, EmergenceRun } from '@/services/contracts/emergence';
import { locateParagraph } from '@/components/emergence/paragraph';
import { gathered, growingAt, moveOf, openPairs, ORIGIN, toSession, treeMarkdown, unusedCount, usesAt } from '../model';
import { layoutTree, type Box } from '../treeLayout';

const ref = (materialId: string, paragraph: number, quote = `${materialId} 的第 ${paragraph} 段`): EmergenceRef => ({ materialId, paragraph, materialTitle: `材料${materialId}`, quote, hash: `${materialId}${paragraph}` });
const node = (id: string, over: Partial<EmergenceNode> = {}): EmergenceNode => ({
  id, treeId: 't', parentId: 'seed', parentIds: [], title: `方向${id}`, description: `说明${id}`, groundingContent: '', bridgeAssumptions: [], missingCapabilities: [],
  nodeType: 'capability', valueScore: 3, difficultyScore: 2, status: 'idea', tags: [], createdAt: '', ...over,
});
const seed = node('seed', { parentId: undefined, nodeType: 'seed', title: '原点' });
const material = (id: string): EmergenceMaterial => ({ id, kind: 'document', title: `材料${id}`, state: 'ok', paragraphs: 4, readTo: 4, used: [] });
const detail = (nodes: EmergenceNode[], over: Partial<EmergenceDetail> = {}): EmergenceDetail => ({
  tree: { id: 't', title: '一次涌现', isPublic: false, fedCount: 0, useSystem: false, legacy: false, createdAt: '', updatedAt: '' },
  canEdit: true, materials: [material('a'), material('b')], nodes, messages: [], works: [], ...over,
});
const run = (over: Partial<EmergenceRun>): EmergenceRun => ({ id: 'r', treeId: 't', kind: 'explore', status: 'Running', phase: 'spread', picked: [], liveText: '', expected: 3, landed: 0, revision: 1, createdAt: '', ...over });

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
  it('只有往下拆的能升降，下面还有东西时收不回去', () => {
    const s = toSession(detail([seed, node('1'), node('11', { parentId: '1' }), node('12', { parentId: '1', main: true }), node('13', { parentId: '1', main: true }), node('131', { parentId: '13' })]));
    expect(s.directions.map((d) => moveOf(s, d))).toEqual([undefined, 'promote', 'demote', undefined, 'promote']);
    expect(moveOf({ ...s, canEdit: false }, s.directions[1])).toBeUndefined();
  });
  it('没人用的只算读到的；原文挪了位置，用量跟着走', () => {
    expect(unusedCount({ materials: [{ ...material('a'), paragraphs: 9, readTo: 5, used: [1, 2, 8] }] })).toBe(3);
    const s = toSession(detail([seed, node('1', { refs: [ref('a', 2)] })]));
    expect(usesAt(s, 'a', 3, ['x', 'y', 'a2']).map((d) => d.id)).toEqual(['1']);
    expect(usesAt(s, 'a', 2, ['x', 'y', 'a2'])).toEqual([]);
  });
});

describe('树长大以后谁也不压谁', () => {
  const tall = (id: string) => id === 'origin' ? 240 : id.startsWith('shelf') ? 150 : 180 + (id.length * 37) % 140;
  const clash = (boxes: Map<string, Box>) => {
    const list = [...boxes].filter(([id]) => id !== 'slot');
    return list.flatMap(([a, p], i) => list.slice(i + 1).filter(([b, q]) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + tall(b) && q.y < p.y + tall(a)).map(([b]) => `${a} 压住 ${b}`));
  };
  const work = (nodeId: string) => ({ id: `w${nodeId}`, treeId: 't', nodeId, kind: 'web' as const, title: '', state: 'done' as const, stateLabel: '', createdAt: '' });

  it('拆了几层、做了作品、升了主方向、接了组合和设想', () => {
    const s = toSession(detail([
      seed, node('1'), node('22'), node('333'),
      node('1a', { parentId: '1' }), node('1ab', { parentId: '1a' }), node('1abc', { parentId: '1ab' }), node('1abcd', { parentId: '1abc' }),
      /* 隔着一层没升级的也要有位置 */
      node('1up', { parentId: '1a', main: true }), node('1up2', { parentId: '1up' }),
      node('c1', { parentIds: ['1', '22'], nodeType: 'combination' }), node('c22', { parentIds: ['22', '333'], nodeType: 'combination' }),
      node('c22k', { parentId: 'c22' }), node('f', { parentIds: ['c1', 'c22'], nodeType: 'fantasy' }), node('ff2', { parentIds: ['c1'], nodeType: 'fantasy' }),
    ], { works: [work('1'), work('1a'), work('c1'), work('f')] }));
    const boxes = layoutTree(s, undefined, tall);
    for (const d of s.directions) expect(boxes.has(d.id), `${d.id} 没有位置`).toBe(true);
    expect(clash(boxes)).toEqual([]);
  });
  it('正在长的那一条也有自己的位置', () => {
    const s = toSession(detail([seed, node('1'), node('22'), node('333')], { run: run({ kind: 'dream' }) }));
    const ghost = growingAt(s)!, boxes = layoutTree(s, ghost, tall);
    expect(boxes.has(ghost.id)).toBe(true);
    expect(clash(boxes)).toEqual([]);
  });
  it('旧树只有组合没有主方向，也排得开', () => {
    const s = toSession(detail([seed, node('1'), node('11', { parentId: '1' }), node('12', { parentId: '1' }), node('c', { parentIds: ['11', '12'], nodeType: 'combination' })]));
    expect(clash(layoutTree(s, undefined, tall))).toEqual([]);
  });
});
