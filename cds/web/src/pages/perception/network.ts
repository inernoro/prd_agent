import { roots, src, projection, type FieldPoint, type FieldGraph, type Camera } from './geometry';
import { clamp, mix, curve, path, type Paint } from './ink';
type Rect = [number, number, number, number];
const within = (p: number[], w: number, h: number, pad = 0) =>
  p[0] >= -pad && p[0] <= w + pad && p[1] >= -pad && p[1] <= h + pad;
const overlaps = ([x, y, w, h]: Rect, [u, v, a, b]: Rect) =>
  x < u + a + 3 && u < x + w + 3 && y < v + b + 2 && v < y + h + 2;
const portSide = [-1, 1, 1, 1, -1, 1];
function moving(
  P: Paint,
  a: number[],
  b: number[],
  u: number[],
  v: number[],
  t: number,
  col: string,
  r: number,
  alpha: number,
) {
  const { c, circ } = P,
    pt = path(c, a, b, u, v, t);
  const from = path(c, a, b, u, v, Math.max(0, t - 0.033));
  P.line(from[0], from[1], pt[0], pt[1], col, alpha * 0.65, r * 1.18);
  circ(pt[0], pt[1], r, col, alpha);
  if (r > 2) circ(pt[0], pt[1], r + 2, col, alpha * 0.19);
}

type Port = { label: string; on: boolean };
type FieldState<T extends Port> = {
  ports: T[][];
  channels: string[];
  rear: string[];
  cam: Camera;
  idx: number;
  signal: number;
  inGap: boolean;
  wide: boolean;
  isWide: boolean;
  pulseTime: number;
  traced: boolean[];
  strength: number[];
  activeIndex: number;
  reduce: boolean;
  // 对未接入的数据源保留灰色端口。只有本轮有新证据的关系可以发出实时脉冲。
  fresh?: ReadonlySet<number>;
};
export function drawNetwork<T extends Port>(
  P: Paint,
  model: { graph: FieldGraph; facts: FieldPoint[] },
  state: FieldState<T>,
) {
  const { c, L, cl, active, label, mark, circ, rect, halo, line, ink, bg, mute, text, measure, target, dark } = P;
  const { gw: w, gh: h, top, pad, phone, desk } = L;
  const {
    cam,
    ports,
    channels,
    rear,
    idx,
    signal,
    inGap,
    wide,
    isWide,
    pulseTime,
    traced,
    strength,
    activeIndex,
    reduce,
    fresh,
  } = state;
  const { graph, facts } = model;
  const { project, base } = projection(cam, w, h);
  const pp = (a: number[]) => project(a[0], a[1], a[2]),
    hubs = roots.map(pp),
    inputs = src.map(pp);
  const tips = graph.tips.map((g) => g.map(pp));
  const gap = inGap ? 1 : 0;
  const tone = inGap ? mute : cl[activeIndex];
  const flowing = (ch: number) => !fresh || fresh.has(ch);
  const z = desk ? 0.88 : phone ? 1.04 : 1;
  c.save();
  c.translate(pad, top);
  c.beginPath();
  c.rect(0, 0, w, h);
  c.clip();
  c.lineCap = 'round';
  // The faint scan plane tracks the real replay head. It stops during retention gaps.
  const scan = ((pulseTime / 4.7 + 0.16) % 1) * h;
  if (!reduce && !inGap) {
    let g = c.createLinearGradient(0, scan - h * 0.17, 0, scan);
    g.addColorStop(0, tone + '00');
    g.addColorStop(1, tone);
    rect(0, scan - h * 0.17, w, h * 0.17, g, 0.047);
    line(0, scan, w, scan, tone, 0.18, 0.9);
  }
  // Stable, sparse metric ruler
  for (let j = 0; j <= 40; j++) {
    const y = (h * j) / 40;
    line(0, y, j % 5 ? 3 : 7, y, ink, j % 5 ? 0.12 : 0.29, 0.86);
    line(w, y, w - (j % 5 ? 3 : 7), y, ink, j % 5 ? 0.12 : 0.29, 0.86);
  }
  for (let j = 0; j < 6; j++) {
    let [x, y] = hubs[j],
      k = strength[j],
      color = inGap || (fresh && !traced[j]) ? mute : cl[j];
    if (!within(hubs[j], w, h, 230)) continue;
    const sz = clamp(base, 0.84, 1.16) * Math.sqrt(cam.scale);
    halo(x, y, (94 + 67 * k) * sz, color, (0.043 + 0.119 * k) * (dark ? 1.15 : 1));
    halo(x, y, (48 + 20 * k) * sz, color, 0.064 + 0.14 * k);
  }
  const medium = P.medium;
  const live = !gap;
  for (const rail of graph.rails) {
    const { ch, i } = rail,
      [x, y] = pp(rail.top),
      [u, v] = pp(rail.bot),
      col = traced[ch] ? cl[ch] : mute,
      k = strength[ch];
    line(x, y, u, v, medium, 0.123, 0.78);
    line(x, y, u, v, col, 0.055 + 0.086 * k, 0.86);
    const u1 = Math.sin(pulseTime * 0.43 + i);
    for (const f of [0, 1]) {
      const X = mix(x, u, f),
        Y = mix(y, v, f);
      circ(X, Y, (1.8 + 0.38 * u1) * z, col, 0.93);
      circ(X, Y + (f ? -1 : 1) * 7 * z, 1.42 * z, ink, 0.84);
      circ(X, Y + (f ? -1 : 1) * 14 * z, 1.12 * z, col, 0.7);
    }
    if (live && flowing(ch)) {
      const q = (i * 0.535 + pulseTime * (0.11 + (i % 3) * 0.053)) % 1;
      const X = mix(x, u, q),
        Y = mix(y, v, q);
      line(X, Y, X, Y - 13, col, 0.54, 0.93);
      circ(X, Y, 1.3 + k * 1.2, col, 0.95);
    }
  }
  // Bent fibres between hubs. Pulses indicate the focused class of evidence.
  const paths: [number[], number[], number[], number[], string, number, number, boolean][] = [];
  for (let j = 0; j < graph.bundles.length; j++) {
    const edge = graph.bundles[j],
      { ch, peer, kind } = edge;
    const a = pp(edge.a),
      b1 = pp(edge.b),
      u = pp(edge.a1),
      v = pp(edge.b1);
    const k = ch < 0 ? 0 : Math.max(strength[ch], (strength[peer] || 0) * 0.91);
    const present = kind === 2 || kind === 4 ? ports[ch][edge.idx].on : kind === 3 ? isWide || edge.idx <= idx : true;
    const on = present && (!fresh || ch < 0 || (traced[ch] && (peer < 0 || traced[peer])));
    let color =
      ch < 0
        ? medium
        : (fresh && !on) || (!traced[ch] && !traced[peer])
          ? mute
          : k > 0.3
            ? strength[ch] > 0.3
              ? cl[ch]
              : cl[peer]
            : j % 3 === 0
              ? cl[ch]
              : medium;
    const isTip = kind === 2;
    let a0 = kind === 1 ? 0.078 : kind === 3 ? 0.061 : kind === 4 ? 0.099 : 0.24;
    let opacity = (on ? a0 + k * (isTip ? 0.49 : 0.13) : a0 * 0.4) * (gap ? 0.6 : 1);
    const weight = (isTip ? 1.05 : kind === 1 ? 0.78 : 0.68) + k * 0.31;
    if (!on && isTip) c.setLineDash([3, 4]);
    curve(c, a, b1, u, v, color, opacity, weight);
    if (!on && isTip) c.setLineDash([]);
    if (!flowing(ch) && !flowing(peer)) continue;
    if (k > 0.31 && on && live && (traced[ch] || traced[peer])) {
      if (isTip || j % 4 === 1) curve(c, a, b1, u, v, color, 0.07 * k, isTip ? 5 : 3.1);
      if (isTip || j % 2 === 1) paths.push([a, b1, u, v, color, j, k, isTip]);
    } else if (!k && on && j % 6 === 0 && live && traced[ch]) paths.push([a, b1, u, v, color, j, 0.26, isTip]);
  }
  const loc: [number, number, number, string, number, boolean, boolean, number][] = [];
  const available = wide ? facts.length : signal;
  const prominence = clamp(Math.sqrt(cam.scale), 0.86, 1.46);
  for (const q of graph.atoms) {
    const { ch, phase, weight, j } = q;
    const f = facts[j],
      p = pp(q.loc),
      seen = j < available,
      powered = strength[ch];
    const near =
      seen &&
      !wide &&
      (fresh ? flowing(ch) && f.row >= 0 && f.row === idx : j >= signal - 16 || (idx >= 0 && f.row === idx));
    const on = powered * (seen ? 1 : 0.3);
    const k = on;
    const col =
      inGap || (fresh && !traced[ch])
        ? medium
        : !seen
          ? weight < 0.11
            ? cl[ch]
            : medium
          : weight < 0.34 || near || k > 0.25
            ? cl[ch]
            : medium;
    const a = seen ? 0.244 + weight * 0.305 + k * 0.228 : 0.163 + weight * 0.192;
    if (q.connect || near || q.via) {
      let b = pp(q.source);
      const op = (seen ? 0.125 : 0.08) + 0.089 * weight + (seen ? 0.175 : 0.145) * k;
      if (within(p, w, h, 100) || within(b, w, h, 100)) {
        const bend = (phase - 0.5) * 0.16;
        const mx = (p[0] + b[0]) * 0.5 + bend * (b[1] - p[1]),
          my = (p[1] + b[1]) * 0.5 - bend * (b[0] - p[0]);
        c.strokeStyle = col;
        c.globalAlpha = op * (gap ? 0.44 : 1);
        c.lineWidth = (0.52 + weight * 0.28 + on * 0.42) * prominence;
        c.beginPath();
        c.moveTo(b[0], b[1]);
        c.quadraticCurveTo(mx, my, p[0], p[1]);
        c.stroke();
        if (fresh && traced[ch]) {
          // 窗口、字段和采样沿同一条曲线对齐，只有真实读数进入命中检测。
          const at = q.color * 0.76 + 0.12,
            u = 1 - at;
          const tickX = u * u * b[0] + 2 * at * u * mx + at * at * p[0],
            tickY = u * u * b[1] + 2 * at * u * my + at * at * p[1];
          circ(tickX, tickY, (0.69 + q.weight * 1.06) * prominence, q.color > 0.64 ? ink : cl[ch], 0.43 + on * 0.26);
          if (f.svc >= 0) {
            const end = tips[ch][f.svc];
            line(p[0], p[1], end[0], end[1], col, op * 0.58, 0.66);
          }
          const center = pp(q.anchor);
          if (f.row < 0 || q.color < 0.34) line(center[0], center[1], p[0], p[1], medium, op * 0.58, 0.64);
        }
        if (seen && live && flowing(ch) && ((q.phase < 0.44 && k > 0.2) || near || j % 39 === 3)) {
          const tt = (pulseTime * q.rate * (on ? 1 : 0.62) + q.phase) % 1;
          const dx = (1 - tt) ** 2 * b[0] + 2 * tt * (1 - tt) * mx + tt ** 2 * p[0];
          const dy = (1 - tt) ** 2 * b[1] + 2 * tt * (1 - tt) * my + tt ** 2 * p[1];
          circ(dx, dy, (0.89 + 0.76 * on) * prominence, near ? cl[ch] : col, 0.75);
        }
      }
      if (q.via) {
        const end = hubs[ch];
        line(p[0], p[1], end[0], end[1], col, op * 0.69, 0.65);
      }
    }
    if (!within(p, w, h, 12)) continue;
    let size = q.size * (1 + (p[2] - 1) * 1.9) * prominence;
    if (fresh) size *= 1.24;
    if (q.color > 0.955 && near) size += 2;
    loc.push([p[0], p[1], size, col, a, seen, near, j]);
  }
  for (let i = 0; i < graph.anchors.length; i++) {
    const a = pp(graph.anchors[i]);
    if (!within(a, w, h, 8)) continue;
    const known = i <= idx || wide;
    circ(a[0], a[1], (1.03 + 0.76 * (i % 3)) * prominence, known ? cl[3] : ink, known ? 0.42 : 0.16);
    if (i === idx && !wide && live && !fresh) {
      for (let j = 0; j < 5; j++) line(a[0], a[1], hubs[j][0], hubs[j][1], cl[j], 0.43, 1.04);
      circ(a[0], a[1], 6, bg, 0.96);
      circ(a[0], a[1], 4.7, ink, 0.94);
      circ(a[0], a[1], 12 + 3 * Math.cos(pulseTime * 6), cl[3], 0.38, 1.3);
    }
  }
  const hits: [number, number, number][] = [];
  for (let [x, y, r, col, a, seen, near, j] of loc) {
    if (near) r += 0.72;
    if (gap) a *= 0.73;
    if (r > 2.25 || (near && r > 1.64)) {
      circ(x, y, r + 1.2, bg, 0.89);
      circ(x, y, r, col, seen ? 0.84 : a);
      if (seen && r > 3.3) circ(x, y, r * 0.34, bg, 0.96);
    } else circ(x, y, r, col, Math.min(1, a + (near ? 0.36 : seen ? 0.105 : 0.02)));
    if (seen) hits.push([x + pad, y + top, j]);
  }
  for (const [a, b1, u, v, col, j, k, isTip] of paths) {
    let pos = (pulseTime * (0.39 + 0.08 * (j % 5)) + j * 0.13137) % 1;
    moving(P, a, b1, u, v, pos, col, isTip ? 2.78 : 2.01, k * 0.9);
    if (isTip && k > 0.52) moving(P, a, b1, u, v, (pos + 0.47) % 1, col, 1.72, 0.74);
  }
  // Reading branches carry signal keys. A hollow port has no matching observation.
  const namez = phone ? 0.97 : desk ? 0.93 : 1;
  const headZone: Rect = [0, 0, phone ? 355 : desk ? 366 : 415, phone ? 173 : desk ? 140 : 164];
  const occupied: Rect[] = [headZone, [w - 167, 0, 167, 77]];
  const glyphs = [];
  const id = activeIndex;
  const typeSize = (phone ? 14.3 : desk ? 12.1 : 13.1) * clamp(cam.scale ** 0.25, 0.9, 1.14);
  function portSize(ch: number) {
    const normal = typeSize + (strength[ch] > 0.72 ? (ch === 2 ? 3.9 : 2.84) : 0);
    if (phone && !wide && id === ch && ch === 2) return Math.min(normal, 17.25);
    return normal;
  }
  const reserved: Rect[] = [];
  if (!wide && !inGap)
    for (let j = 0; j < tips[id].length; j++) {
      const [x, y] = tips[id][j],
        s = portSize(id);
      const width = measure(ports[id][j].label, s, 700, true) + 9;
      if (!within([x, y], w, h, -4)) continue;
      const left = x + 9 + width > w - 4 ? x - width - 9 : x + 9;
      reserved.push([left - 2, y - s * 0.68, width, s * 1.36]);
    }
  for (let ch = 0; ch < 6; ch++) {
    const [x, y] = hubs[ch];
    if (!within(hubs[ch], w, h, 13)) continue;
    const v = strength[ch],
      known = traced[ch];
    const main = ch === id && !inGap && (!fresh || known);
    const rr = (11.7 + v * 7.1) * namez * clamp(Math.sqrt(cam.scale), 0.95, 1.18);
    const tw = (main ? 24 : 16.6) * namez,
      th = tw * 1.7,
      off = rr + 9 * namez;
    const tagWidth = measure(channels[ch], tw, main ? 710 : 660) + tw * 1.9;
    const side = main && (ch === 2 || ch === 1 || ch === 5) ? -1 : portSide[ch];
    let pos: Rect | undefined;
    const vertical = [-1, -1, -1, 1, 1, -1][ch];
    const tries = [
      [side, vertical],
      [-side, vertical],
      [side, -vertical],
      [-side, -vertical],
      [0, vertical],
      [0, -vertical],
    ];
    for (const [sx, sy] of tries) {
      const a = sx === 1 ? x + off : sx === -1 ? x - off - tagWidth : x - tagWidth / 2;
      const y1 = sy === 1 ? y + rr * 0.5 : y - rr * 0.5 - th;
      const area: Rect = [a, sx === 0 ? y1 + sy * rr : y1, tagWidth, th];
      if (
        area[0] < 5 ||
        area[0] + tagWidth > w - 5 ||
        area[1] < 5 ||
        area[1] + th > h - 5 ||
        occupied.some((q) => overlaps(q, area))
      )
        continue;
      if (reserved.some((q) => overlaps(q, area))) continue;
      if (hubs.some((p, i) => i !== ch && overlaps(area, [p[0] - 15, p[1] - 15, 30, 30]))) continue;
      pos = area;
      break;
    }
    if (!pos && main)
      pos = [clamp(x - tagWidth / 2, 8, w - tagWidth - 8), clamp(y - th - rr - 14, 4, h - th - 5), tagWidth, th];
    if (pos) occupied.push(pos);
    occupied.push([x - rr - 5, y - rr - 5, rr * 2 + 10, rr * 2 + 10]);
    glyphs.push({ x, y, rr, ch, v, main, known, pos, tw, th });
  }
  const order = [id, ...[1, 3, 2, 4, 5, 0].filter((i) => i !== id)];
  for (const ch of order) {
    for (let i = 0; i < tips[ch].length; i++) {
      const [x, y] = tips[ch][i];
      if (!within([x, y], w, h, -4)) continue;
      const { label: value, on } = ports[ch][i],
        k = strength[ch];
      const color = !on || gap ? mute : k > 0.35 ? text[ch] : ink;
      const size = portSize(ch);
      const width = measure(value, size, k > 0.28 ? 700 : 520, true) + 9;
      circ(x, y, (1.86 + k * 1.44) * z, on ? color : mute, on ? 0.9 : 0.54, on ? 0 : 1.05);
      if (ch === id && on) circ(x, y, 6.3 * z, cl[ch], 0.49, 1.15);
      const left = x - width - 9,
        right = x + 9;
      const prefersRight = right + width <= w - 4,
        primary = prefersRight ? right : left;
      const positions = [[primary, y]];
      if (phone && ch === id && !wide) {
        const other = prefersRight ? left : right;
        positions.push(
          [other, y],
          [primary, y - 4.5],
          [other, y - 4.5],
          [primary, y + 4.5],
          [other, y + 4.5],
          [primary, y + 1.5 * size],
          [other, y + 1.5 * size],
          [other, y - 1.5 * size],
        );
      }
      const ok = positions.find(([lx, ly]) => {
        const box: Rect = [lx - 2, ly - size * 0.68, width, size * 1.34];
        if (
          phone &&
          ch === id &&
          !wide &&
          tips[ch].some((point, index) => index !== i && overlaps(box, [point[0] - 4, point[1] - 3, 7, 6]))
        )
          return false;
        return (
          lx >= 6 &&
          lx + width <= w - 4 &&
          box[1] >= 3 &&
          box[1] + box[3] <= h &&
          !occupied.some((ob) => overlaps(box, ob))
        );
      });
      if (!ok) continue;
      const [lx, ly] = ok,
        area: Rect = [lx - 2, ly - size * 0.68, width, size * 1.34];
      occupied.push(area);
      if (Math.abs(ly - y) > 3) line(x, y, clamp(x, lx, lx + width), ly, color, 0.49, 1.1);
      rect(...area, bg, k > 0.3 ? 0.9 : 0.68);
      label(value, lx + 2, ly, size, color, k > 0.28 ? 700 : 520, 'left', true, on ? 0.95 : 0.5);
      target(
        value,
        Math.min(lx, x) - 5 + pad,
        ly - size * 0.79 + top,
        Math.max(x + 5, lx + width + 3) - Math.min(lx, x) + 5,
        size * 1.58,
        'port',
        [ch, i],
      );
    }
  }
  const labelled = new Set<string>();
  // A few sample labels travel with the same evidence points as the glow.
  for (let i = 0; i < loc.length; i++) {
    const [x, y, , , , seen, near, j] = loc[i];
    const f = facts[j];
    if (fresh ? labelled.has(f.key) || !traced[f.ch] : (j % 43 !== 7 && !(near && f.ch === id)) || (!seen && j % 2))
      continue;
    const h1 = typeSize * 0.85,
      w1 = measure(f.key, h1, 500, true) + 7;
    const area: Rect = [x + 5, y - h1 * 0.63, w1, h1 * 1.3];
    if (area[0] + w1 > w - 6 || area[1] < 7 || area[1] + area[3] > h - 10 || occupied.some((a) => overlaps(area, a)))
      continue;
    occupied.push(area);
    if (fresh) labelled.add(f.key);
    rect(...area, bg, 0.84);
    label(f.key, x + 8, y, h1, seen && near ? text[f.ch] : ink, 550, 'left', true, seen ? 0.75 : 0.45);
  }
  for (let j = 0; j < inputs.length; j++) {
    const [x, y] = inputs[j];
    if (!within([x, y], w, h, -5)) continue;
    const sourceColor = rear[j] === 'VOC' ? mute : ink;
    const size = (j === 0 ? 6.5 : j === 4 ? 3.5 : 4.8) * z;
    circ(x, y, size + 2, bg, 0.95);
    circ(x, y, size, sourceColor, 0.96);
    if (j < 3) circ(x, y, size * 0.34, bg, 0.96);
    const ty = y + (j === 0 ? -21 : 20) * z;
    if (j !== 1 && !occupied.some((a) => overlaps(a, [x - 28, ty - 8, 58, 18])))
      label(rear[j], x, ty, 13 * z, sourceColor, 710, 'center', true);
  }
  for (const { x, y, rr, ch, v, main, known, pos, tw } of glyphs.sort((a, b) => Number(a.main) - Number(b.main))) {
    const color = inGap || !known ? mute : cl[ch],
      fill = inGap || !known ? mute : active[ch];
    const f = (pulseTime * 0.91 + ch * 0.13) % 1;
    const alpha = known ? 0.88 : 0.5;
    if (known && (main || v > 0.2)) {
      halo(x, y, rr * 3.4, color, 0.29);
      if (flowing(ch)) circ(x, y, rr * (1.35 + f * 1.2), color, (1 - f) * 0.52, 1.15);
      circ(x, y, rr * 1.4, color, 0.54, 1.12);
      circ(x, y, rr * 1.2, color, 0.18);
    } else circ(x, y, rr * 1.56, color, 0.3, 0.89);
    circ(x, y, rr + 1.56, bg, 1);
    circ(x, y, rr, fill, main ? 1 : alpha);
    circ(x, y, rr + 1.1, color, alpha, 1.38);
    circ(x, y, rr - 1.26, bg, 0.84, 0.99);
    mark(ch, x, y, rr * 0.69, P.reverse, pulseTime * (main ? 0.26 : 0.09), 1);
    target(channels[ch], x - rr - 9 + pad, y - rr - 9 + top, 2 * rr + 18, 2 * rr + 18, 'hub', ch);
    if (pos) {
      let [a, b1, w1, h1] = pos;
      line(x, y, clamp(x, a, a + w1), clamp(y, b1, b1 + h1), color, 0.68, 1.31);
      if (main) {
        rect(a + 4, b1 + 4, w1, h1, color, 0.12);
        rect(a, b1, w1, h1, fill);
      } else {
        rect(a, b1, w1, h1, bg, 0.94);
        c.globalAlpha = 0.61;
        c.strokeStyle = color;
        c.lineWidth = 1.14;
        c.strokeRect(a, b1, w1, h1);
      }
      mark(ch, a + tw * 0.79, b1 + h1 * 0.5, tw * 0.5, main ? P.reverse : color, pulseTime * (main ? 0.24 : 0.08));
      label(channels[ch], a + tw * 1.5, b1 + h1 * 0.485, tw, main ? P.reverse : ink, main ? 700 : 630);
      target('定位' + channels[ch], a + pad, b1 + top, w1, h1, 'hub', ch);
    }
  }
  c.restore();
  c.globalAlpha = 1;
  return { hits, cam, activeIndex, ports };
}
