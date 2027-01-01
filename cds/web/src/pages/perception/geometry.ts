import { mix, clamp } from './ink';
type Bundle = {
  a: number[];
  b: number[];
  a1: number[];
  b1: number[];
  ch: number;
  idx: number;
  kind: number;
  peer: number;
};
type Rail = { top: number[]; bot: number[]; ch: number; i: number };
// 世界坐标不随采样数量漂移，镜头只跟随播放阶段或用户选择的触手。
export const roots = [
  [346, 391, 15],
  [573, 192, 3],
  [527, 348, 46],
  [532, 598, 14],
  [401, 460, 64],
  [850, 438, 5],
];
export const src = [
  [58, 391, 5],
  [140, 413, -23],
  [75, 490, 15],
  [139, 552, 21],
  [213, 609, -7],
];
export const rear = ['QUEUE', 'CDS', 'STATE', 'LEDGER', 'CLOCK'];
export const view = [
  [1, 500, 390, 0, 0],
  [1.62, 359, 388, 0.16, -0.05],
  [1.67, 575, 189, -0.29, 0.08],
  [1.47, 622, 341, -0.174, -0.014],
  [1.67, 555, 570, 0.232, 0.05],
  [1.56, 491, 454, -0.243, -0.055],
  [1.37, 733, 431, 0.07, 0.05],
];
const endpoints = [
  [
    [412, 230],
    [386, 259],
    [472, 279],
    [351, 229],
    [296, 304],
  ],
  [
    [688, 59],
    [667, 82],
    [687, 110],
    [715, 136],
    [724, 211],
    [736, 240],
    [651, 266],
  ],
  [
    [720, 262],
    [752, 289],
    [783, 316],
    [805, 344],
    [820, 376],
    [671, 414],
  ],
  [
    [730, 552],
    [711, 586],
    [713, 621],
    [693, 659],
    [661, 690],
    [638, 719],
    [591, 739],
  ],
  [
    [622, 490],
    [665, 519],
    [681, 551],
    [728, 582],
    [611, 608],
  ],
  [
    [882, 358],
    [915, 395],
    [929, 483],
    [844, 524],
  ],
];
export type Camera = { scale: number; x: number; y: number; az: number; el: number };
export type FieldPoint = { ch: number; key: string; row: number; svc: number; seed?: number };
export type FieldGraph = ReturnType<typeof wires>;
export function projection(cam: Camera, w: number, h: number) {
  const s = cam.scale,
    ca = Math.cos(cam.az),
    sa = Math.sin(cam.az),
    ce = Math.cos(cam.el),
    se = Math.sin(cam.el);
  const sx = w / 1000,
    sy = h / 780,
    wide = Math.min(1.45, Math.max(1, w / h / 1.32)),
    tight = Math.min(1.18, Math.max(1, h / w / 1.15));
  const base = clamp(Math.pow(sx * sy, 0.5), 0.66, 1.45);
  function project(x: number, y: number, z: number) {
    const dx = x - cam.x,
      dy = y - cam.y;
    const hz = ca * z + sa * dx;
    const rz = se * dy + ce * hz;
    const persp = 1610 / (1610 - rz);
    return [w * 0.5 + (ca * dx - sa * z) * sx * s * persp, h * 0.5 + (ce * dy - se * hz) * sy * s * persp, persp, rz];
  }
  return { project, base, wide, tight };
}
export function random(s: number) {
  s = Math.imul(s ^ (s >>> 16), 0x7feb352d);
  s = Math.imul(s ^ (s >>> 15), 0x846ca68b);
  return ((s ^ (s >>> 16)) >>> 0) / 4294967296;
}
const xyz = (a: number[], b: number[], t: number) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
function point(a: number[], b: number[], t: number, dx: number, dy: number, dz: number) {
  const r = xyz(a, b, t),
    k = Math.sin(t * Math.PI);
  return [r[0] + dx * k, r[1] + dy * k, r[2] + dz * k];
}
// 两种数据源使用同一投影与布线。实时页传入业务关联，不继承部署回放的判定顺序。
export function wires(model: { facts: FieldPoint[]; samples: readonly unknown[] }, links?: [number, number][]) {
  const { facts, samples } = model,
    keyMap = new Map<string, number[]>();
  const anchors: number[][] = [];
  const tips = endpoints.map((group, ch) =>
    group.map(([x, y], j) => [x, y, (random((ch * 15 + j + 71) * 412) - 0.5) * 123]),
  );
  const atoms = [],
    rails: Rail[] = [],
    bundles: Bundle[] = [];
  const incident = [350, 375, -12],
    log = [402, 444, 6];
  const add = (
    a: number[],
    b: number[],
    ch: number,
    dx: number,
    dy: number,
    dz: number,
    kind: number,
    idx = -1,
    peer = -1,
  ) => {
    let a1 = xyz(a, b, 0.34),
      b1 = xyz(a, b, 0.68);
    a1[0] += dx;
    a1[1] += dy;
    a1[2] += dz;
    b1[0] += dx * 0.81;
    b1[1] += dy * 0.74;
    b1[2] += dz * 0.76;
    bundles.push({ a, b, a1, b1, ch, idx, kind, peer });
  };
  const trace = (
    a: number[],
    b: number[],
    ch: number,
    n: number,
    spread: number,
    curve: number,
    kind: number,
    idx: number,
    peer: number,
  ) => {
    for (let i = 0; i < n; i++) {
      const rn = (j: number) => random(1331 + ch * 3413 + (idx + 4) * 893 + 41 * i + 131 * j + kind * 17);
      const bend = curve + (rn(1) - 0.5) * spread;
      add(a, b, ch, (rn(2) - 0.5) * spread, bend, (rn(3) - 0.5) * 182, kind, idx, peer);
    }
  };
  // The trunk follows the actual sequence of predicates. Repeated curves are sensor strands.
  for (let ch = 0; ch < 6; ch++) {
    const a = roots[ch],
      b = roots[(ch + 1) % 6];
    if (!links && ch !== 5) trace(a, b, ch, 8, 26, [-42, 12, -12, 24, -27, 10][ch], 1, -1, (ch + 1) % 6);
    tips[ch].forEach((p, i) => {
      const start = roots[ch];
      const d = ch === 1 ? -1 : ch === 3 ? 1 : ch === 0 ? -1 : ch === 5 ? 0.2 : 0;
      const dx = p[0] - start[0],
        dy = p[1] - start[1];
      const c1 = [start[0] + dx * (ch === 1 || ch === 3 ? 0.08 : 0.27), start[1] + dy * 0.65 + d * 14, start[2] + 34];
      const c2 = [start[0] + dx * 0.59, p[1] - dy * 0.06, p[2] - 38];
      bundles.push({ a: start, b: p, a1: c1, b1: c2, ch, idx: i, peer: -1, kind: 2 });
      if (ch === 2 || ch === 1 || ch === 3 || ch === 4) {
        const node = ch === 3 ? log : incident;
        add(node, p, ch, 17, (p[1] - node[1]) * 0.22, 24, 4, i);
      }
    });
  }
  if (links) {
    for (const [ch, peer] of links) {
      trace(roots[ch], roots[peer], ch, 10, 37, ch < peer ? -24 : 24, 1, -1, peer);
    }
    trace(src[0], roots[0], 0, 12, 36, 0, 1, -1, 0);
    trace(src[2], roots[2], 2, 8, 37, -20, 1, -1, 2);
    trace(src[3], roots[1], 1, 8, 44, -32, 1, -1, 1);
  } else {
    trace(src[0], roots[0], 0, 9, 38, 0, 1, -1, 0);
    trace(src[1], log, 4, 8, 27, 0, 1, -1, 4);
    trace(src[3], roots[4], 4, 7, 22, -13, 1, -1, 4);
    trace(roots[0], roots[3], 3, 7, 50, 49, 1, -1, 3);
    trace(roots[2], roots[5], 5, 5, 24, 9, 1, -1, 2);
    trace(roots[3], roots[5], 5, 4, 20, 26, 1, -1, 3);
    trace(roots[1], roots[5], 1, 4, 25, -48, 1, -1, 5);
  }
  for (let i = 0; i < 4; i++) add(src[i], src[i + 1], -1, -6, 8, 10, 0);
  add(src[1], src[3], -1, 1, 9, 7, 0);
  add(src[3], roots[3], 3, 0, 65, 28, 0);
  // Each tick of the vertical bus corresponds to a recorded group of observations.
  for (let i = 0; i < 14; i++) {
    const x = 352 + i * 6.5 + Math.sin(i * 3) * 1.9,
      z = (random(35 * i + 52) - 0.5) * 185;
    const top = [x, 16 + 7 * (i % 3), z],
      bot = [x - 6, 756 - 6 * (i % 3), z];
    const ch = i % 6;
    rails.push({ top, bot, ch, i });
  }
  for (let i = 0; i < samples.length; i++) {
    const p = i / Math.max(1, samples.length - 1);
    const base = p * 145 - 67;
    const a = [
      376 + base + Math.sin(p * 13) * 79,
      401 + Math.sin(6 * i) * 34 + Math.cos(p * 8) * 30,
      random(i * 49 + 9) * 153 - 80,
    ];
    anchors.push(a);
    if (i % 5 === 0) add(src[0], a, 0, (random(i + 90) - 0.5) * 25, (random(i + 410) - 0.45) * 85, -13, 3, i);
    if (!links && i % 3 === 0) add(a, roots[5], 5, 12, (random(i * 60 + 31) - 0.52) * 64, 22, 3, i);
  }
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i],
      ch = f.ch;
    let id = (f.seed ?? i) * 373 + 6091;
    function rnd() {
      id += 79;
      return random(id);
    }
    const scatter = () => rnd() + rnd() + rnd() - 1.5;
    const a = roots[ch],
      pivot = anchors[f.row] || incident;
    const rail = rails[(i * 5 + ch) % rails.length];
    const tag = f.svc >= 0 ? f.svc : Math.floor(rnd() * tips[ch].length);
    const u = rnd(),
      v = rnd();
    let target = tips[ch][tag % tips[ch].length],
      start = a,
      shape;
    const dist = () => 0.03 + 0.94 * rnd();
    if (links) {
      // 同一标记沿数据源、采样总线、触手分三段。节点位置由字段或原始事件决定，
      // 窗口计数增加不会将其他触手洗牌。每根线上的刻度不代表新的探测器。
      const input = [src[0], src[3], src[2], src[3], roots[1], roots[4]][ch];
      const envelope = [385 + scatter() * 90, 402 + scatter() * 89, scatter() * 180];
      start = f.row >= 0 ? pivot : input;
      target = a;
      if (ch === 0 && u < 0.39) {
        shape = point(input, envelope, dist(), scatter() * 27, scatter() * 51, scatter() * 148);
      } else if (u < 0.5) {
        shape = point(envelope, a, dist(), scatter() * 102, scatter() * 91, scatter() * 188);
      } else if (u < 0.69 && f.svc >= 0) {
        shape = point(a, tips[ch][tag], dist(), scatter() * 46, scatter() * 42, scatter() * 121);
        start = envelope;
      } else if (u < 0.86) {
        shape = [a[0] + scatter() * 115, a[1] + scatter() * 93, scatter() * 165];
        start = envelope;
      } else if (ch === 0 || ch === 3) {
        start = ch === 0 ? rail.top : rail.bot;
        shape = point(start, envelope, dist(), scatter() * 7, scatter() * 16, scatter() * 77);
      } else {
        shape = envelope;
      }
    } else if (ch === 0) {
      if (u < 0.59) {
        start = src[v < 0.52 ? 0 : 1];
        target = pivot;
        shape = point(start, target, dist(), scatter() * 25, scatter() * 49, scatter() * 136);
      } else if (u < 0.79) {
        start = rail.top;
        target = pivot;
        shape = point(start, target, dist(), scatter() * 2, scatter() * 10, scatter() * 20);
      } else {
        start = a;
        target = v < 0.44 ? tips[0][tag] : log;
        shape = point(start, target, dist(), scatter() * 85, scatter() * 76, scatter() * 172);
      }
    } else if (ch === 1) {
      if (u < 0.45) {
        start = pivot;
        target = a;
        shape = point(start, target, dist(), scatter() * 73, scatter() * 53, scatter() * 125);
      } else if (u < 0.66) {
        shape = point(a, target, dist(), scatter() * 35, scatter() * 34 - 14, scatter() * 120);
      } else if (u < 0.8) {
        start = src[0];
        target = a;
        shape = point(start, target, dist(), scatter() * 57, scatter() * 71, scatter() * 170);
      } else {
        shape = [a[0] + scatter() * 110, a[1] + scatter() * 85, scatter() * 125];
        target = incident;
      }
    } else if (ch === 2) {
      if (u < 0.32) {
        start = pivot;
        target = a;
        shape = point(start, target, dist(), scatter() * 100, scatter() * 103, scatter() * 231);
      } else if (u < 0.54) {
        start = a;
        shape = point(start, target, dist(), scatter() * 36, scatter() * 43, scatter() * 177);
      } else if (u < 0.69) {
        start = src[v < 0.4 ? 0 : 1];
        target = pivot;
        shape = point(start, target, dist(), scatter() * 52, scatter() * 36, scatter() * 177);
      } else if (u < 0.79) {
        start = a;
        target = roots[3];
        shape = point(start, target, dist(), scatter() * 113, scatter() * 66, scatter() * 152);
      } else if (u < 0.91) {
        start = pivot;
        target = roots[5];
        shape = point(start, target, dist(), scatter() * 92, scatter() * 62, scatter() * 187);
      } else {
        start = pivot;
        shape = [377 + scatter() * 182, 393 + scatter() * 134, scatter() * 191];
        target = a;
      }
    } else if (ch === 3) {
      if (u < 0.31) {
        start = src[3];
        target = pivot;
        shape = point(start, target, dist(), scatter() * 47, scatter() * 35, scatter() * 165);
      } else if (u < 0.6) {
        start = pivot;
        target = a;
        shape = point(start, target, dist(), scatter() * 112, scatter() * 77, scatter() * 116);
      } else if (u < 0.87) {
        shape = point(a, target, dist(), scatter() * 46, scatter() * 54 + 14, scatter() * 165);
      } else {
        start = log;
        target = rail.bot;
        shape = point(start, target, dist(), scatter() * 3, scatter() * 23, scatter() * 30);
      }
    } else if (ch === 4) {
      if (u < 0.29) {
        start = src[3];
        target = a;
        shape = point(start, target, dist(), scatter() * 54, scatter() * 46, scatter() * 99);
      } else if (u < 0.47) {
        start = a;
        target = rail.bot;
        shape = point(start, target, dist(), scatter() * 4, scatter() * 15, scatter() * 21);
      } else if (u < 0.75) {
        start = a;
        target = roots[5];
        shape = point(start, target, dist(), scatter() * 37, scatter() * 52, scatter() * 170);
      } else {
        start = pivot;
        target = a;
        shape = point(start, target, dist(), scatter() * 67, scatter() * 75, scatter() * 97);
      }
    } else {
      start = log;
      target = a;
      shape = point(start, target, dist(), scatter() * 81, scatter() * 40, scatter() * 132);
    }
    let strength = rnd(),
      size = (0.69 + Math.pow(strength, 5) * 2.16) * (f.ch === 5 ? 1.35 : 1);
    const source = links ? start : rnd() < 0.66 ? start : target;
    const connect = rnd() < (ch === 2 ? 0.66 : 0.76);
    const via = !!links || f.row < 0 || rnd() < 0.21;
    atoms.push({
      ch,
      loc: shape,
      source,
      anchor: pivot,
      connect,
      via,
      size,
      tag,
      weight: rnd(),
      color: rnd(),
      phase: rnd(),
      rate: 0.09 + 0.33 * rnd(),
      j: i,
    });
    const indices = keyMap.get(f.key);
    if (indices) indices.push(i);
    else keyMap.set(f.key, [i]);
  }
  return { atoms, rails, bundles, tips, keyMap, anchors };
}
