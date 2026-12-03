/**
 * 整棵树的排法。每个主方向独占一列：卡片、它做出的作品（摆在一个架子上）、它往下拆的方向，依次排在同一列里。
 * 往下拆的某一条升成主方向后，在右边有自己的一列，低一级，线从上一级的侧面伸过来。
 * 两个方向之间的空列留给它们的组合，设想在最下面。
 * 高度用画布真实量到的数，所以文字多几行、作品多几件，都只会把下面的往下推，不会压住。
 */
import { isMain, kidsOf, rootIndex, rootsOf, type Direction, type Tree } from './model';

export type Box = { x: number; y: number; w: number };
export const LANE = 248, SLOT = 100;
const GAP = 22, STACK = 12, TWIG = 30, ORIGIN_W = 430, STEP = 152;
export const DREAM_PORT = 104;
export const shelfOf = (id: string) => `shelf-${id}`;
/* 还没量到时的估计值，第一帧以后就换成真实高度 */
const GUESS = { origin: 236, root: 236, kid: 92, work: 70 };

export function layoutTree(s: Tree, ghost: Direction | undefined, size: (id: string) => number | undefined, far = false) {
  const boxes = new Map<string, Box>();
  const all: Tree = ghost ? { ...s, directions: [...s.directions, ghost] } : s;
  const h = (id: string, kind: keyof typeof GUESS) => size(id) ?? GUESS[kind];
  const lanes: { x: number; bottom: number }[] = [];
  const clear = (left: number) => Math.max(0, ...lanes.filter(l => l.x < left + LANE + GAP && l.x + LANE + GAP > left).map(l => l.bottom + 78));
  let x = 0;

  /** 一列：卡片、作品、还没升级的子方向。升级了的交给右边的列 */
  const stack = (d: Direction, left: number, top: number, depth: number): number => {
    boxes.set(d.id, { x: left + depth * TWIG, y: top, w: LANE - depth * TWIG });
    let y = top + h(d.id, depth ? 'kid' : 'root') + STACK;
    if (all.works.some(w => w.nodeId === d.id)) {
      const id = shelfOf(d.id), level = Math.min(depth + 1, 3);
      boxes.set(id, { x: left + level * TWIG, y, w: LANE - level * TWIG });
      y += h(id, 'work') + STACK;
    }
    for (const kid of kidsOf(all, d.id)) if (!isMain(kid)) y = stack(kid, left, y, Math.min(depth + 1, 3));
    return y;
  };
  /** 下面升成主方向的。中间隔着没升级的也要找到，不然会漏掉没有位置 */
  const promoted = (d: Direction): Direction[] => kidsOf(all, d.id).flatMap(k => isMain(k) ? [k] : promoted(k));
  const column = (d: Direction, top: number) => {
    const left = x, at = Math.max(top, clear(left));
    x += LANE + GAP;
    lanes.push({ x: left, bottom: stack(d, left, at, 0) });
    promoted(d).forEach(k => column(k, at + STEP));
  };

  const roots = rootsOf(all), combos = all.directions.filter(d => d.kind === 'combo');
  /* 旧树里的组合可以接自任何一条，按它们各在哪一列算 */
  const gapOf = (d: Direction) => Math.min(...d.parents!.map(id => rootIndex(all, id)));
  /* 原点下面留出操作条的位置。操作条不随画布缩小，所以看得越远留得越多 */
  const top = h('origin', 'origin') + (far ? 186 : 128);
  roots.forEach((r, i) => {
    column(r, top);
    combos.filter(c => gapOf(c) === i).forEach(c => column(c, top + STEP));
  });
  /* 一个主方向都没有的旧树，组合自己排成一排 */
  if (!roots.length) combos.forEach(c => column(c, top + STEP));
  boxes.set('slot', { x, y: top + 34, w: SLOT });
  /* 原点对着第一排的正中，不被右边的「再长一个」拉偏 */
  const first = boxes.get(roots[0]?.id ?? ''), last = boxes.get(roots.at(-1)?.id ?? '');
  const middle = first && last ? (first.x + last.x + LANE) / 2 : LANE / 2;
  boxes.set('origin', { x: middle - ORIGIN_W / 2, y: 0, w: ORIGIN_W });

  let floor = 0;
  for (const d of all.directions.filter(v => v.kind === 'dream')) {
    const from = d.parents!.map(id => boxes.get(id)).filter((b): b is Box => Boolean(b));
    const a = from.length ? Math.min(...from.map(b => b.x)) : 0, z = from.length ? Math.max(...from.map(b => b.x)) : 0, left = (a + z) / 2;
    /* 线从两侧接进来：侧边的接点要低于中间经过的每一列 */
    const passed = lanes.filter(l => l.x >= a && l.x <= z).map(l => l.bottom + 30 - DREAM_PORT);
    const at = Math.max(floor && floor + 78, clear(left), ...passed);
    floor = stack(d, left, at, 0);
    lanes.push({ x: left, bottom: floor });
    x = left + LANE + GAP;
    promoted(d).forEach(k => column(k, at + STEP));
  }
  return boxes;
}
