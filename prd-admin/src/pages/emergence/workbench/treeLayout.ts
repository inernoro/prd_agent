/**
 * 整棵树的排法。第一排是主方向，组合夹在它的两条中间、低一些，设想排在最右。
 * 下一层按追问分组，贴着各自的上级居中。全部展开和只看一支使用同一套位置规则。
 * 高度用画布真实量到的数，所以文字多几行、作品多几件，都只会把下面的往下推，不会压住。
 */
import { getViewportForBounds, type Viewport } from '@xyflow/react';
import { kidsOf, ORIGIN, rootIndex, rootsOf, type Direction, type Tree } from './model';

type Turn = { x: number; y: number };
export type Box = { x: number; y: number; w: number; into?: Turn; out?: Turn };
export const LANE = 248, SLOT = 100;
const GAP = 22, STACK = 12, TWIG = 30, ORIGIN_W = 430, STEP = 152;
/** 上下两层之间：下一层的行星伸出卡片上沿，再留出画线的地方 */
export const ROW_GAP = 68;
export const shelfOf = (id: string) => `shelf-${id}`;

/** 绕行点属于对齐后的行列。端点离开格子时，改用直接连接两个实际端点的曲线。 */
export function branchTurns(boxes: ReadonlyMap<string, Box>, moved: ReadonlyMap<string, Turn>, parent: string, child: string) {
  if (moved.has(parent) || moved.has(child) || moved.has(shelfOf(parent))) return {};
  return { out: boxes.get(parent)?.out, into: boxes.get(child)?.into };
}

/** 开场和选中时的延迟取景，只能在同一段空闲时间内生效。 */
export function deferFraming(epoch: { current: number }, delay: number, frame: () => void) {
  const scheduled = epoch.current;
  const timer = setTimeout(() => { if (scheduled === epoch.current) frame(); }, delay);
  return () => clearTimeout(timer);
}
/** 卡片上最小的正文字号，和 workbench.css 里的一致 */
export const BODY = 12.5;
/** 缩小以后，正文至少还要有这么多像素 */
export const READABLE = 10;
/** 上下分栏时，全图要能把多层方向放在顶部工具条与底部操作条之间。 */
export const MIN_ZOOM = .1;
const legible = (zoom: number) => zoom * BODY >= READABLE - 0.25;
const FRAME_PAD = 14, RING = 10;
const PRIMARY_SPAN = 3 * LANE + 2 * GAP + 2 * RING;
/** 三张主方向连同外圈和留白，按正文可读下限需要的画布宽度。 */
export const PRIMARY_WIDTH = PRIMARY_SPAN * READABLE / BODY + 2 * FRAME_PAD;
/** 排在第一排的：主方向、组合、设想。往下拆出来的，哪怕升成了主方向，也长在上一级下面 */
export const inBand = (d: Direction) => Boolean(d.kind) || d.parentId === ORIGIN;

/** 从第一排一直到它，一路经过的方向。断了的（上一级找不到）当作没有 */
export function pathTo(s: Pick<Tree, 'directions'>, id: string | undefined): string[] {
  const out: string[] = [];
  for (let d = s.directions.find(x => x.id === id); d && !out.includes(d.id); d = s.directions.find(x => x.id === d!.parentId)) {
    out.unshift(d.id);
    if (inBand(d)) return out;
  }
  return [];
}
/** 进来时展开哪一支：最近拆出来的那一条所在的那一层 */
export const latestOpen = (s: Pick<Tree, 'directions'>) => [...s.directions].reverse().find(d => !inBand(d))?.parentId;

/** 当前路径以及接下来可选的那一排。作品跟随所属方向，不会因为打开作品架而断线。 */
export function branchLight(tree: Pick<Tree, 'directions'>, id?: string) {
  const path = pathTo(tree, id);
  const route = new Set<string>([ORIGIN]);
  const visible = new Set<string>([ORIGIN]);
  if (path.length) {
    for (const key of path) {
      route.add(key);
      route.add(shelfOf(key));
    }
    for (const key of route) visible.add(key);
    for (const kid of kidsOf(tree, path[path.length - 1])) {
      visible.add(kid.id);
      visible.add(shelfOf(kid.id));
    }
  }
  return { path, route, visible };
}

/** 星图沿用画布的行列和分组。只压缩卡片阅读空间，不受折叠、临时拖拽和作品高度影响。 */
export function constellation(tree: Tree, order: readonly string[], width: number, height: number) {
  const grid = layoutTree({ directions: tree.directions, works: [] }, undefined, () => 108, undefined, true, order);
  grid.delete('slot');
  const points = new Map([...grid].map(([id, b]) => [id, { x: b.x + b.w / 2, y: b.y }]));
  const xs = [...points.values()].map(p => p.x), top = Math.min(108, height * .22);
  const bottom = Math.max(1, ...[...points.values()].map(p => p.y));
  const left = Math.min(...xs), right = Math.max(...xs);
  // 宽树要用足高度来分隔文字，深树要用足宽度来分隔兄弟，不能让一个维度挤掉另一维。
  const column = Math.max(.001, Math.min(1.06, (width - 28) / (right - left + LANE)));
  const foot = height >= 560 ? 94 : 62;
  const row = Math.max(.001, Math.min(1.04, (height - top - foot) / bottom));
  const zoom = Math.min(column, row);
  for (const point of points.values()) {
    point.x *= column / zoom;
    point.y *= row / zoom;
  }
  const view = { x: (width - (left + right) * column) / 2, y: top + Math.max(0, height - top - foot - bottom * row) / 2, zoom };
  return { points, view, column, row, roomy: foot === 94 && row > .6 && column >= .3 };
}

const FIT = { top: '14px', bottom: '22px', left: '20px', right: '20px' } as const;
/* 卡片密的时候，底部留给停靠的操作条 */
const DOCKED = { ...FIT, bottom: '88px' } as const;
type Room = { width: number; height: number; /** 左上角那块说明 */ card: { width: number; height: number }; dense: boolean };

/** 正好放下整棵树的镜头。第一排和它的连线要落在左上说明的下面 */
export function wholeView(boxes: Map<string, Box>, size: (id: string) => number | undefined, { width, height, card, dense }: Room): Viewport {
  const all = [...boxes], left = Math.min(...all.map(([, b]) => b.x)), right = Math.max(...all.map(([, b]) => b.x + b.w)), bottom = Math.max(...all.map(([id, b]) => b.y + (size(id) ?? 90)));
  const y = Math.min(0, ...all.map(([, b]) => b.y));
  const bounds = { x: left, y, width: right - left, height: bottom - y }, fit = dense ? DOCKED : FIT;
  const first = getViewportForBounds(bounds, width, height, MIN_ZOOM, 1.25, fit);
  /* 太阳旁边放得下说明，只让第一排避开；放不下，整棵树都往下挪 */
  const sun = boxes.get('origin')!, beside = (sun.x + 40) * first.zoom + first.x > card.width + 24;
  const top = Math.round(card.height + 14 - (beside ? (size('origin') ?? GUESS.origin) * first.zoom : -18));
  return first.y >= top ? first : getViewportForBounds(bounds, width, height, MIN_ZOOM, 1.25, { ...fit, top: `${top}px` });
}

/**
 * 首排只有三个主方向时，给它们让出「再长一个」占的空间。定位到下级时仍按原大看选中的方向。
 */
export function openingView(boxes: Map<string, Box>, size: (id: string) => number | undefined, room: Room, focus?: string, primary?: { ids: string[]; screen: ViewRoom }): Viewport {
  const whole = wholeView(boxes, size, room), at = boxes.get(focus ?? '') ?? boxes.get('origin')!;
  const fits = legible(whole.zoom);
  if (primary && (!focus || primary.ids.includes(focus))) {
    const row = primary.ids.map(id => ({ ...boxes.get(id)!, height: size(id) ?? GUESS.card }));
    const center = boxes.get('origin')!.x + ORIGIN_W / 2;
    const start = fits ? whole : { x: room.width / 2 - center, y: room.card.height + FRAME_PAD, zoom: 1 };
    return revealPrimary(start, row, primary.screen);
  }
  if (fits) return whole;
  const { width, height, card } = room, all = [...boxes], zoom = 1;
  const left = Math.min(...all.map(([, b]) => b.x)), right = Math.max(...all.map(([, b]) => b.x + b.w)), bottom = Math.max(...all.map(([id, b]) => b.y + (size(id) ?? 90)));
  return {
    /* 横向放得下就整棵居中，放不下才跟着正看的那一条 */
    zoom, x: (right - left) * zoom <= width - 40 ? (width - (left + right) * zoom) / 2 : Math.min(20 - left * zoom, Math.max(width - 20 - right * zoom, width / 2 - (at.x + at.w / 2) * zoom)),
    /* 在上面几排就从头看起，在下面就把它放到中间 */
    y: at.y * zoom + card.height > height * 0.72 ? Math.max(height - 22 - bottom * zoom, height * 0.42 - at.y * zoom) : card.height + 22,
  };
}

type Frame = { l: number; t: number; r: number; b: number };
type ViewRoom = { width: number; height: number; below: number; over: Frame[]; goal?: { y: number; top: number } };

/** 历史三方向展开详情时，用当前缩放让出侧栏。窄窗上下分栏后也给整排留出外圈。 */
export function revealPrimary(view: Viewport, cards: (Box & { height: number })[], room: ViewRoom): Viewport {
  let zoom = Math.min(view.zoom, Math.max(MIN_ZOOM, (room.width - 2 * FRAME_PAD) / PRIMARY_SPAN));
  let y = view.y;
  // 原问题和首排能一起读时，把标题让到工具栏下。高度不足时仍优先看全三张卡。
  if (room.goal && cards.length) {
    const span = Math.max(...cards.map(c => c.y + c.height)) + 10 - room.goal.y;
    const fit = (room.height - room.below - room.goal.top) / span;
    if (fit >= READABLE / BODY) {
      zoom = Math.min(zoom, fit);
      y = Math.max(y, room.goal.top - room.goal.y * zoom);
    }
  }
  return revealResults(zoom === view.zoom && y === view.y ? view : { ...view, y, zoom }, cards, room);
}

/** 只有从「查看全图」主动回到卡片时才恢复阅读比例。手动缩放不设下限。 */
export function readingView(view: Viewport, beforeOverview?: number): Viewport {
  if (beforeOverview == null || legible(view.zoom)) return view;
  return { ...view, zoom: Math.max(READABLE / BODY, Math.min(1, beforeOverview)) };
}

/** 只跟随这轮新长出的整排卡。优先平移，挤不下才缩到可读下限，手动缩得更小的保持原样。 */
export function revealResults(view: Viewport, cards: (Box & { height: number })[], room: ViewRoom): Viewport {
  if (!cards.length || !room.width || !room.height) return view;
  const row = {
    l: Math.min(...cards.map(c => c.x)) - RING, r: Math.max(...cards.map(c => c.x + c.w)) + RING,
    t: Math.min(...cards.map(c => c.y)) - 44, b: Math.max(...cards.map(c => c.y + c.height)) + 10,
  };
  // 顶部的按钮、小地图与底部停靠条都不随画布缩放。
  const top = Math.max(14, ...room.over.map(o => o.b + 8)), bottom = room.height - Math.max(14, room.below);
  const fit = Math.min((room.width - 2 * FRAME_PAD) / (row.r - row.l), (bottom - top) / (row.b - row.t));
  const zoom = Math.min(view.zoom, Math.max(READABLE / BODY, fit));
  // 放不下整排时从第一张开始读，避免把左右两张各切掉一半。
  const x = Math.max(FRAME_PAD - row.l * zoom, Math.min(view.x, room.width - FRAME_PAD - row.r * zoom));
  const y = Math.max(top - row.t * zoom, Math.min(view.y, bottom - row.b * zoom));
  return zoom === view.zoom && x === view.x && y === view.y ? view : { x, y, zoom };
}

/**
 * 选中哪条、键盘走到哪条，镜头就把它整个露出来：连外圈和伸出去的行星在内，离画布的边都有空，也不压在左上的说明、右上的小地图和底部的操作条下面。
 * 只挪够用的那一点，不改缩放。比画布还大的，先保证左上看得见。
 */
export function reveal(view: Viewport, card: Frame, room: ViewRoom): Viewport {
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
const GUESS = { origin: 236, card: 300, work: 70 };

/** 只预留几何位置，没有标题、节点或边。实到的卡片从左到右占用这些位置。 */
export type BranchPlan = { id: string; parent: string; expected: number };
export const branchSeat = (runId: string, index: number) => `seat-${runId}-${index}`;

/** 生成之初把父星和新一排同时带进视野，不跟着流式文本追焦。 */
export function branchView(view: Viewport, parent: Box, row: (Box & { height: number })[], room: ViewRoom): Viewport {
  if (!row.length || !room.width || !room.height) return view;
  const left = Math.min(...row.map(p => p.x)), right = Math.max(...row.map(p => p.x + p.w));
  const top = 60, bottom = room.height - room.below;
  const floor = Math.max(...row.map(p => p.y + p.height)) + 10;
  const fit = Math.min((room.width - 48) / (right - left), (bottom - top) / (floor - parent.y));
  const zoom = Math.min(view.zoom, Math.max(READABLE / BODY, fit));
  // 已经有多排子节点时，优先把这次新长的这一排放进窗口。
  const center = (room.width - (left + right) * zoom) / 2;
  // 已展开的邻支可能把新一排推到一侧。能同时容纳时，给父卡和右上角的小地图留出空间。
  const minX = 20 - left * zoom, maxX = room.width - 20 - right * zoom;
  const inset = Math.max(12, ...room.over.filter(o => o.b > top && o.l > room.width * .6).map(o => room.width - o.l + 12));
  const x = Math.max(minX, Math.min(maxX, Math.max(18 - parent.x * zoom,
    Math.min(center, room.width - inset - (parent.x + parent.w) * zoom))));
  const y = Math.max(top - (row[0].y - ROW_GAP) * zoom, Math.min(top - parent.y * zoom, bottom - floor * zoom));
  return { x, y, zoom };
}

/** 整理只记下拖过的同一排里的左右顺序。别的分支、后来新长的卡以及服务端的顺序都不变。 */
export function tidyOrder(previous: readonly string[], directions: Direction[], boxes: Map<string, Box>, moved: ReadonlyMap<string, Turn>) {
  const rows = new Map<string, string[]>();
  for (const d of directions) {
    const box = boxes.get(d.id);
    if (!box) continue;
    const key = JSON.stringify([d.parentId, d.kind, box.y]);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key)!.push(d.id);
  }
  const rank = new Set(previous);
  for (const ids of rows.values()) {
    if (ids.length < 2 || !ids.some(id => moved.has(id))) continue;
    const left = (id: string) => (moved.get(id) ?? boxes.get(id)!).x;
    ids.sort((a, b) => left(a) - left(b) || boxes.get(a)!.x - boxes.get(b)!.x);
    for (const id of ids) rank.delete(id);
    for (const id of ids) rank.add(id);
  }
  return [...rank];
}

/** 相邻分支挤在一起时，各往两侧让一部分。空着的地方不用跟着移动。 */
function balance(groups: { left: number; width: number }[]) {
  const blocks: { start: number; count: number; offset: number }[] = [];
  let cursor = 0;
  groups.forEach((group, i) => {
    const block = { start: i, count: 1, offset: group.left - cursor };
    group.left = cursor;
    cursor += group.width + 2 * GAP;
    while (blocks.length && blocks.at(-1)!.offset > block.offset) {
      const prev = blocks.pop()!;
      block.offset = (prev.offset * prev.count + block.offset * block.count) / (prev.count + block.count);
      block.start = prev.start;
      block.count += prev.count;
    }
    blocks.push(block);
  });
  for (const { start, count, offset } of blocks) {
    for (let i = start; i < start + count; i++) groups[i].left += offset;
  }
}

export function layoutTree(s: Tree & { branch?: BranchPlan }, ghost: Direction | undefined, size: (id: string) => number | undefined, open?: string, all = false, order: readonly string[] = []) {
  const boxes = new Map<string, Box>();
  const tree: Tree = ghost ? { ...s, directions: [...s.directions, ghost] } : s;
  const h = (id: string, kind: keyof typeof GUESS) => size(id) ?? GUESS[kind];
  /** 一张卡和它的作品架，返回占到多低 */
  const place = (id: string, x: number, y: number) => {
    boxes.set(id, { x, y, w: LANE });
    let bottom = y + h(id, 'card');
    if (tree.works.some(w => w.nodeId === id)) {
      boxes.set(shelfOf(id), { x: x + TWIG, y: bottom + STACK, w: LANE - TWIG });
      bottom += STACK + h(shelfOf(id), 'work');
    }
    return bottom;
  };

  const rank = new Map(order.map((id, i) => [id, i]));
  const sorted = (row: Direction[]) => row.sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size));
  const original = rootsOf(tree), roots = sorted([...original]);
  const combos = sorted(tree.directions.filter(d => d.kind === 'combo')), dreams = sorted(tree.directions.filter(d => d.kind === 'dream'));
  /* 旧树里的组合可以接自任何一条，按它们各在哪一列算 */
  const gapOf = (d: Direction) => Math.min(...d.parents!.map(id => roots.indexOf(original[rootIndex(tree, id)])));
  /* 原点下面留出操作条的位置 */
  const top = h('origin', 'origin') + 128;
  let x = 0, floor = top;
  const column = (d: Direction, y: number) => { floor = Math.max(floor, place(d.id, x, y)); x += LANE + GAP; };
  roots.forEach((r, i) => {
    column(r, top);
    combos.filter(c => gapOf(c) === i).forEach(c => column(c, top + STEP));
  });
  /* 一个主方向都没有的旧树，组合自己排成一排 */
  if (!roots.length) combos.forEach(c => column(c, top + STEP));
  dreams.forEach(d => column(d, top + STEP));
  boxes.set('slot', { x, y: top + 34, w: SLOT });
  /* 原点对着第一排的正中，不被右边的「再长一个」拉偏 */
  const first = boxes.get(roots[0]?.id ?? ''), last = boxes.get(roots.at(-1)?.id ?? '');
  const middle = first && last ? (first.x + last.x + LANE) / 2 : LANE / 2;
  boxes.set('origin', { x: middle - ORIGIN_W / 2, y: 0, w: ORIGIN_W });

  const path = new Set(pathTo(tree, open)), pitch = LANE + GAP;
  let level = [...roots, ...combos, ...dreams];
  while (level.length) {
    const groups = level.flatMap(parent => {
      if (!all && !path.has(parent.id)) return [];
      const rows: Direction[][] = [];
      for (const kid of kidsOf(tree, parent.id)) {
        if (boxes.has(kid.id)) continue;
        const last = rows.at(-1);
        if (!last || last.length >= 3 || last[0].runId !== kid.runId) rows.push([kid]);
        else last.push(kid);
      }
      const plan = s.branch?.parent === parent.id ? s.branch : undefined;
      if (plan && !rows.some(row => row[0].runId === plan.id)) rows.push([]);
      if (!rows.length) return [];
      const width = Math.max(plan?.expected ?? 0, ...rows.map(row => row.length)) * pitch - GAP;
      const left = boxes.get(parent.id)!.x + (LANE - width) / 2;
      return [{ rows, width, left, plan }];
    }).sort((a, b) => a.left + a.width / 2 - b.left - b.width / 2);
    balance(groups);
    const start = floor + ROW_GAP;
    level = [];
    for (const { left, width, rows, plan } of groups) {
      let y = start;
      rows.forEach((row, index) => {
        const pending = plan && (!row.length || row[0].runId === plan.id) ? plan : undefined;
        const count = Math.max(row.length, pending?.expected ?? 0);
        const rowX = left + (width + GAP - count * pitch) / 2;
        if (pending) for (let i = row.length; i < count; i++) {
          boxes.set(branchSeat(pending.id, i), { x: rowX + i * pitch, y, w: LANE, into: index ? { x: left - GAP / 2, y: start - ROW_GAP / 2 } : undefined });
        }
        let bottom = y;
        sorted(row).forEach((kid, i) => {
          bottom = Math.max(bottom, place(kid.id, rowX + i * pitch, y));
          level.push(kid);
        });
        // 同一方向多次追问时，后排从左侧接入，前排向下探索从右侧绕出。
        for (const kid of row) {
          const box = boxes.get(kid.id)!;
          if (index) box.into = { x: left - GAP / 2, y: start - ROW_GAP / 2 };
          if (index < rows.length - 1) box.out = { x: left + width + GAP / 2, y: bottom + ROW_GAP / 2 };
        }
        floor = Math.max(floor, bottom);
        y = bottom + ROW_GAP;
      });
    }
  }
  return boxes;
}
