/**
 * 整棵树的排法。每个主方向独占一列：卡片、它做出的作品（摆在一个架子上）、它往下拆的方向，依次排在同一列里。
 * 往下拆的某一条升成主方向后，在右边有自己的一列，低一级，线从上一级的侧面伸过来。
 * 两个方向之间的空列留给它们的组合，设想在最下面。
 * 高度用画布真实量到的数，所以文字多几行、作品多几件，都只会把下面的往下推，不会压住。
 */
import { getViewportForBounds, type Viewport } from '@xyflow/react';
import { isMain, kidsOf, rootIndex, rootsOf, type Direction, type Tree } from './model';

export type Box = { x: number; y: number; w: number };
export const LANE = 248, SLOT = 100;
const GAP = 22, STACK = 12, TWIG = 30, ORIGIN_W = 430, STEP = 152;
export const DREAM_PORT = 104;
export const shelfOf = (id: string) => `shelf-${id}`;
/** 卡片上最小的正文字号，和 workbench.css 里的一致。精简卡字大、内容少，缩小以后仍然看得清 */
export const BODY = { full: 12.5, compact: 18.5 };
/** 缩小以后，正文至少还要有这么多像素 */
export const READABLE = 10;
const legible = (zoom: number, compact: boolean) => zoom * BODY[compact ? 'compact' : 'full'] >= READABLE - 0.25;

const FIT = { top: '14px', bottom: '22px', left: '20px', right: '20px' } as const;
/* 卡片密的时候，底部留给停靠的操作条 */
const DOCKED = { ...FIT, bottom: '88px' } as const;
type Room = { width: number; height: number; /** 左上角那块说明 */ card: { width: number; height: number }; dense: boolean };

/** 正好放下整棵树的镜头。第一排和它的连线要落在左上说明的下面 */
export function wholeView(boxes: Map<string, Box>, size: (id: string) => number | undefined, { width, height, card, dense }: Room): Viewport {
  const all = [...boxes], left = Math.min(...all.map(([, b]) => b.x)), right = Math.max(...all.map(([, b]) => b.x + b.w)), bottom = Math.max(...all.map(([id, b]) => b.y + (size(id) ?? 90)));
  const bounds = { x: left, y: 0, width: right - left, height: bottom }, fit = dense ? DOCKED : FIT;
  const first = getViewportForBounds(bounds, width, height, 0.15, 1.25, fit);
  /* 太阳旁边放得下说明，只让第一排避开；放不下，整棵树都往下挪 */
  const sun = boxes.get('origin')!, beside = (sun.x + 40) * first.zoom + first.x > card.width + 24;
  const top = Math.round(card.height + 14 - (beside ? (size('origin') ?? GUESS.origin) * first.zoom : -18));
  return first.y >= top ? first : getViewportForBounds(bounds, width, height, 0.15, 1.25, { ...fit, top: `${top}px` });
}

/** 整棵树放进来以后，完整的卡还看得清就用完整的，看不清就换成字更大的精简卡 */
export const needsCompact = (s: Tree, size: (id: string) => number | undefined, room: Room) =>
  room.width > 0 && !legible(wholeView(layoutTree(s, undefined, size), size, room).zoom, false);

/**
 * 进来时镜头停在哪。精简卡也看不清整棵的，就停在正看着的那一条附近，其余靠小地图和拖动。
 */
export function openingView(boxes: Map<string, Box>, size: (id: string) => number | undefined, room: Room, compact: boolean, focus?: string): Viewport {
  const whole = wholeView(boxes, size, room), at = boxes.get(focus ?? '') ?? boxes.get('origin')!;
  if (legible(whole.zoom, compact)) return whole;
  const { width, height, card } = room, all = [...boxes], zoom = READABLE / BODY[compact ? 'compact' : 'full'] + 0.02;
  const left = Math.min(...all.map(([, b]) => b.x)), right = Math.max(...all.map(([, b]) => b.x + b.w)), bottom = Math.max(...all.map(([id, b]) => b.y + (size(id) ?? 90)));
  return {
    zoom, x: Math.min(20 - left * zoom, Math.max(width - 20 - right * zoom, width / 2 - (at.x + at.w / 2) * zoom)),
    /* 在上面几排就从头看起，在下面就把它放到中间 */
    y: at.y * zoom + card.height > height * 0.72 ? Math.max(height - 22 - bottom * zoom, height * 0.42 - at.y * zoom) : card.height + 22,
  };
}

type Frame = { l: number; t: number; r: number; b: number };
/**
 * 选中哪条、键盘走到哪条，镜头就把它整个露出来：连外圈和伸出去的行星在内，离画布的边都有空，也不压在左上的说明、右上的小地图和底部的操作条下面。
 * 只挪够用的那一点，不改缩放。比画布还大的，先保证左上看得见。
 */
export function reveal(view: Viewport, card: Frame, room: { width: number; height: number; /** 底部留给停靠的操作条 */ below: number; /** 浮在上面的东西 */ over: Frame[] }): Viewport {
  const pad = 14, z = view.zoom, at = (dx: number, dy: number): Frame => ({ l: card.l * z + view.x + dx, t: card.t * z + view.y + dy, r: card.r * z + view.x + dx, b: card.b * z + view.y + dy });
  const fit = (lo: number, hi: number, min: number, max: number) => lo < min || hi - lo > max - min ? min - lo : hi > max ? max - hi : 0;
  const now = at(0, 0), max = { r: room.width - pad, b: room.height - Math.max(pad, room.below) };
  let dx = fit(now.l, now.r, pad, max.r), dy = fit(now.t, now.b, pad, max.b);
  for (const o of room.over) {
    const c = at(dx, dy), w = Math.min(c.r, o.r) - Math.max(c.l, o.l), h = Math.min(c.b, o.b) - Math.max(c.t, o.t);
    if (w <= 0 || h <= 0) continue;
    /* 往下让，或者往旁边让，挑动得少又放得下的 */
    const down = o.b + 8 - c.t, side = o.l < room.width / 2 ? o.r + 8 - c.l : o.l - 8 - c.r;
    if (c.b + down <= max.b && (Math.abs(down) <= Math.abs(side) || c.l + side < pad || c.r + side > max.r)) dy += down; else dx += side;
  }
  return dx || dy ? { zoom: z, x: view.x + dx, y: view.y + dy } : view;
}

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
