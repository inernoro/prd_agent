// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ update: vi.fn(), tree: vi.fn() }));
vi.mock('@/services', async (load) => ({ ...await load<object>(), updateEmergenceTree: api.update, getEmergenceTree: api.tree }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

import { clearEmergenceReturn, emergenceReturn, leaveEmergence } from '@/components/emergence/returnTo';
import { nearestParent, toSession, type Direction } from '../model';
import { useWorkbench } from '../store';
import type { EmergenceDetail, EmergenceNode } from '@/services/contracts/emergence';

const dir = (id: string, extra: Partial<Direction> = {}) => ({ id, parentId: 'origin', title: id, description: '', task: '', audience: '', unknown: '', refs: [], value: 3, difficulty: 3, status: 'idea', notes: [], inherited: [], ...extra }) as Direction;

it('设想只从横向最近、又在画布上的那一条接过来', () => {
  const a = dir('a'), b = dir('b'), c = dir('c'), dream = dir('d', { parentId: 'mix', kind: 'dream', parents: ['a', 'b', 'c', 'gone'] });
  const tree = { directions: [a, b, c, dream] };
  const x: Record<string, number> = { a: 0, b: 400, c: 800 };
  expect(nearestParent(tree, dream, id => x[id], 1200)?.id).toBe('c');
  expect(nearestParent(tree, dream, id => x[id], 100)?.id).toBe('a');
  expect(nearestParent(tree, dream, id => (id === 'b' ? 400 : undefined), 1200)?.id, '没展开的不连').toBe('b');
  expect(nearestParent(tree, dream, () => undefined, 0)).toBeUndefined();
});

it('从涌现出去的那一件作品才回涌现，别的作品照旧', () => {
  clearEmergenceReturn();
  expect(emergenceReturn('w1')).toBeUndefined();
  leaveEmergence({ id: 'w1', treeId: 't', nodeId: 'n' });
  expect(emergenceReturn('w1')).toBe('/emergence?tree=t&node=n');
  expect(emergenceReturn('w2')).toBeUndefined();
  expect(emergenceReturn(null)).toBeUndefined();
  clearEmergenceReturn();
  expect(emergenceReturn('w1')).toBeUndefined();
});

const node = (id: string, extra: Partial<EmergenceNode>) => ({ id, treeId: 't', parentIds: [], title: id, description: '', nodeType: 'capability', valueScore: 3, difficultyScore: 3, status: 'idea', bridgeAssumptions: [], missingCapabilities: [], refs: [], ...extra }) as unknown as EmergenceNode;

it('原点带着分类，方向带着从哪一边入手；早先的没有就不显示', () => {
  const detail = {
    tree: { id: 't', title: '原点', fedCount: 0, useSystem: false, legacy: false },
    canEdit: true, materials: [], messages: [], works: [], probes: [],
    nodes: [node('o', { nodeType: 'seed', drive: 'idea' }), node('a', { parentId: 'o', stance: 'diverge' }), node('b', { parentId: 'o' })],
  } as unknown as EmergenceDetail;
  const s = toSession(detail);
  expect(s.origin?.drive).toBe('idea');
  expect(s.directions.map(d => d.stance)).toEqual(['diverge', undefined]);
});

beforeEach(() => { api.update.mockReset(); api.tree.mockReset(); });

it('改原点的分类：先在页面上换过来，再告诉服务端', async () => {
  useWorkbench.setState({ session: { ...useWorkbench.getState().session, id: 't', origin: { title: '原点', refs: [], notes: [] } } });
  api.update.mockResolvedValue({ success: true, data: { updated: true } });
  api.tree.mockResolvedValue({ success: false, error: { code: 'OTHER' } });
  const pending = useWorkbench.getState().setDrive('spark');
  expect(useWorkbench.getState().session.origin?.drive).toBe('spark');
  await pending;
  expect(api.update).toHaveBeenCalledWith('t', { drive: 'spark' });
});
