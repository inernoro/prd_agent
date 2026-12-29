import type { EmergenceTreeSummary as Tree } from '@/services/contracts/emergence';
import type { Point } from './growth';
import { placeWorlds, type Sky, type World } from './starfield';
import type { Topic } from './topics';

const turn = Math.PI * 2;
type Ellipse = { rx: number; ry: number; tilt: number };
export type Cluster = Topic & Point & { r: number; tint: number };
export type Member = World & { width: number };

function onEllipse(center: Point, { rx, ry, tilt }: Ellipse, a: number) {
  const dx = rx * Math.cos(a);
  return { x: center.x + dx, y: center.y + ry * Math.sin(a) + tilt * dx };
}

// 宽屏沿旋臂分布，竖屏留出中线。取景器中的长轴随可用空间收放。
function centers(s: Sky, n: number): Point[] {
  const narrow = s.w < 768;
  const top = narrow ? 128 : Math.min(118, s.h * .136), bottom = narrow ? 86 : Math.min(174, 88 + s.h * .076);
  const w = s.w, h = Math.max(96, s.h - top - bottom);
  if (n > 18 || (narrow && n > 5)) {
    const cols = Math.max(2, Math.round(Math.sqrt((n + 1) * w / h * .64)));
    const rows = Math.ceil((n + 1) / cols);
    const slots = Array.from({ length: cols * rows }, (_, i) => ({
      x: (i % cols + .5 + .065 * Math.sin(i * 11)) * w / cols,
      y: top + (Math.floor(i / cols) + .5 + .12 * Math.sin(i * 7)) * h / rows,
    }));
    const d = (p: Point) => Math.hypot((p.x - s.x) / w, (p.y - s.y) / h);
    return slots.sort((a, b) => d(b) - d(a)).slice(0, n);
  }
  const rx = Math.max(1, w / 2 - Math.min(w * .21, 136)), ry = h / 2;
  const inner = n <= 8 ? 0 : Math.round(n * .36);
  return Array.from({ length: n }, (_, i) => {
    const outer = i >= inner;
    const angle = turn * (outer ? (i - inner + .24) / (n - inner) : (i + .55) / inner);
    const scale = (outer ? n < 6 ? .85 : .99 : .53) * (1 - .055 * Math.sin(i * 23));
    return onEllipse({ x: s.x, y: top + ry }, { rx: rx * scale, ry: ry * scale, tilt: -.135 * ry / rx }, angle);
  });
}

export function atlasOf(s: Sky, rows: Tree[], topics: Topic[]) {
  const points = centers(s, topics.length);
  const byStar = new Map<number, Cluster>();
  const clusters = topics.map((topic, i) => {
    const p = points[i];
    const room = points.reduce((v, q) => p === q ? v : Math.min(v, Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y) * 1.5)), Infinity);
    const r = Math.max(20, Math.min(room * .43, s.w * .16, 126, s.h * .138, p.x * .92, (s.w - p.x) * .92));
    const cluster = { ...topic, ...p, r, tint: (i * 3 + 2) % 5 };
    for (const k of topic.members) byStar.set(k, cluster);
    return cluster;
  });
  const singles = rows.filter((_, i) => !byStar.has(i));
  const placed = placeWorlds(s, singles, clusters);
  let next = 0;
  const worlds: World[] = [];
  rows.forEach((_, i) => {
    if (byStar.has(i)) return;
    const solo = placed[next++];
    worlds[i] = i < 4 ? { ...solo, color: i } : solo;
  });
  for (const c of clusters) {
    const n = c.members.length;
    c.members.forEach((i, j) => {
      const a = turn * j / n - Math.PI / 2;
      const t = .46 + .48 * ((j * .618 + .3) % 1);
      const p = onEllipse(c, { rx: c.r * t, ry: c.r * .35 * t, tilt: -.205 }, a);
      const size = Math.max(3, Math.min(12, c.r * (.05 + .048 * ((j * .72 + .4) % 1))));
      worlds[i] = { ...p, color: i < 4 ? i : (j + c.tint) % 4, size, hit: Math.max(14, size) };
    });
  }
  return { worlds, clusters, byStar };
}

/** 同一组成员在近景的轨道。环太密时只为不相撞的位置常显文字，完整原话仍可聚焦查看。 */
export function orbitOf(s: Sky, cluster: Cluster, worlds: World[]) {
  const compact = s.w < 768;
  const n = cluster.members.length;
  const center = { x: s.x, y: s.y - (compact ? 2 : 26) };
  const rx = Math.max(66, s.x - Math.min(s.w * .20, 167));
  const ry = Math.max(50, s.y - (compact ? 154 : 158));
  const rings = Math.max(1, Math.ceil(Math.sqrt(n / (compact ? 7 : 11))));
  const ellipses: Ellipse[] = [], planets = new Map<number, Member>();
  const radius = Math.min(compact ? 32 : 60, ry * .23, Math.sqrt(rx * ry / n) * .55);
  let index = 0;
  for (let k = 0; k < rings; k++) {
    const ratio = (k + 1) / rings;
    const band = { rx: rx * ratio, ry: ry * ratio, tilt: compact ? -.08 : -.17 * ry / rx };
    ellipses.push(band);
    const count = Math.round(n * (k + 1) * (k + 2) / (rings * (rings + 1))) - index;
    for (let i = 0; i < count; i++) {
      const id = cluster.members[index++];
      const a = turn * (i + (compact ? 0 : k * .5)) / count - Math.PI / 2;
      const point = onEllipse(center, band, a);
      const size = Math.max(9, radius * (.75 + ((id * 37) % 11) * .025));
      const width = 2 * Math.min(point.x - 8, s.w - point.x - 8, compact ? 69 : 128);
      const member = { ...point, size, width, color: worlds[id].color, hit: Math.max(44, size + 14) };
      for (const other of planets.values()) {
        const dx = Math.abs(point.x - other.x), dy = Math.abs(point.y - other.y);
        if (dy < Math.max(member.size, other.size) + (compact ? 52 : 67)) {
          member.width = Math.min(member.width, dx - 12);
          other.width = Math.min(other.width, dx - 12);
        }
        const distance = Math.max(dx, dy);
        member.hit = Math.min(member.hit, distance);
        other.hit = Math.min(other.hit, distance);
      }
      planets.set(id, member);
    }
  }
  return { center, ellipses, planets };
}
