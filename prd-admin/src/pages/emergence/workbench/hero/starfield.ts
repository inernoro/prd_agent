import type { EmergenceTreeSummary as Tree } from '@/services/contracts/emergence';
import type { Point } from './growth';

export type Sky = { w: number; h: number; x: number; y: number; rx: number; ry: number; core: number };
export type World = Point & { size: number; hit: number; color: number };

export function skyOf(w: number, h: number): Sky {
  const short = Math.min(w, h);
  return { w, h, x: w / 2, y: h / 2 + 3, rx: Math.max(70, w / 2 - Math.min(78, w * .065)),
    ry: Math.max(60, (h / 2 - (w < 620 ? 94 : 78)) * 1.16), core: Math.max(18, Math.min(52, short * .056)) };
}

// 按同一组旋臂坐标放置尘带与想法。中心留给首页的主星，最近四颗落在内圈。
const arm = (r: number, k: number) => -2.94 * Math.log(r) + k * Math.PI * 2 / 3 - .12;
function project(s: Sky, r: number, a: number): Point {
  const u = Math.cos(a) * r, v = Math.sin(a) * r;
  return { x: s.x + s.rx * u, y: s.y + s.ry * (.77 * v - .31 * u) };
}
export function random(seed: number) {
  return () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296);
}

/** 以 id 为种子试探旋臂周围的空位，密集处逐步放宽选点。 */
export function placeWorlds(s: Sky, rows: Tree[], clouds: (Point & { r: number })[] = []): World[] {
  const worlds: World[] = [];
  const cell = 60, bins = new Map<number, World[]>(), key = (x: number, y: number) => x * 10000 + y;
  const spacing = Math.min(56, Math.sqrt(s.rx * s.ry * 1.05 / Math.max(rows.length, 18)));
  const space = (p: Point) => {
    const x = Math.floor(p.x / cell), y = Math.floor(p.y / cell);
    let distance = Math.hypot(p.x - s.x, p.y - s.y) - s.core * 1.35;
    for (const cloud of clouds) {
      distance = Math.min(distance, Math.max(Math.abs(p.x - cloud.x) - cloud.r, Math.abs(p.y - cloud.y - cloud.r * .17) - cloud.r * .7));
    }
    for (let i = x - 1; i <= x + 1; i++) for (let j = y - 1; j <= y + 1; j++) {
      const nearby = bins.get(key(i, j));
      if (nearby) for (const b of nearby) distance = Math.min(distance, Math.hypot(p.x - b.x, p.y - b.y) - b.size * .5);
    }
    return distance;
  };
  rows.forEach(({ id, nodeCount }, i) => {
    const rnd = random([...id].reduce((n, c) => Math.imul(n, 31) + c.charCodeAt(0) | 0, 71));
    const color = i < 4 ? i : Math.floor(rnd() * 4);
    const weight = Math.min(1, Math.log2(1 + nodeCount) / 5);
    let size = i < 4 ? Math.min(34, s.core * .88) : Math.max(6, Math.min(23, spacing * (.106 + rnd() ** 2 * .19 + weight * .154)));
    let best = project(s, .5, i), room = -Infinity;
    if (i < 4) {
      const a = (.082 + i / Math.min(rows.length, 4)) * Math.PI * 2;
      const rx = Math.min(s.rx * .66, s.core * 3.6), ry = Math.min(s.ry * .56, s.core * 2.08);
      best = { x: s.x + rx * Math.cos(a), y: s.y + ry * (Math.sin(a) - .35 * Math.cos(a)) };
    }
    if (i >= 4 || (clouds.length && space(best) < size)) {
      const r0 = i < 4 ? .47 : Math.sqrt(.034 + .94 * (i - 3.5) / (rows.length - 4));
      for (let trial = 0; trial < 52; trial++) {
        const k = trial < 8 ? i : Math.floor(rnd() * 3);
        const r = trial < 24 ? Math.min(.995, Math.max(.15, r0 + (rnd() - .5) * .22)) : Math.sqrt(.025 + .97 * rnd());
        const p = project(s, r, arm(r, k) + (rnd() - .5) * (trial < 7 ? .46 : trial < 24 ? 1.1 : 2.6));
        const d = space(p);
        if (d > room) { room = d; best = p; }
        if (room >= Math.max(13, spacing) - 4) break;
      }
      size = Math.min(size, Math.max(4, room * .91));
    }
    const world = { ...best, size, hit: Math.max(size, Math.min(44, spacing, room + size / 2)), color };
    worlds.push(world);
    const bin = key(Math.floor(best.x / cell), Math.floor(best.y / cell));
    if (!bins.has(bin)) bins.set(bin, []);
    bins.get(bin)!.push(world);
  });
  return worlds;
}

// 整张星图共用四对近、远景纹理。把光晕、云带和明暗一次画完，缩放时不再逐颗重算滤镜。
const moons = new WeakMap<HTMLElement, Map<string, string>>();
export function moonTextures(page: HTMLElement) {
  const cached = moons.get(page);
  if (cached) return cached;
  const style = getComputedStyle(page), images = new Map<string, string>();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return images;
  const paper = style.getPropertyValue('--emw-paper').trim();
  const ink = style.getPropertyValue('--emw-ink').trim();
  const save = (key: string) => {
    images.set(key, canvas.toDataURL());
    ctx.clearRect(0, 0, 128, 128);
  };
  ['m2', 'm1', 'm3', 'm0'].forEach((name, i) => {
    const tint = style.getPropertyValue('--emw-' + name).trim();
    const point = ctx.createRadialGradient(64, 64, 0, 64, 64, 63);
    point.addColorStop(0, paper); point.addColorStop(.09, paper);
    point.addColorStop(.245, tint); point.addColorStop(.26, 'transparent');
    ctx.save();
    ctx.fillStyle = tint;
    ctx.shadowColor = tint;
    ctx.shadowBlur = 33;
    ctx.beginPath(); ctx.arc(64, 64, 10, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = point;
    ctx.fillRect(0, 0, 128, 128);
    ctx.restore();
    save('--point-' + i);
    ctx.fillStyle = tint;
    ctx.fillRect(0, 0, 128, 128);
    const rnd = random(3 + i * 785);
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 128; x++) {
        const lat = y + x * (i % 2 ? .3 : -.37) - (x - 64) ** 2 * .0025;
        const band = lat + (i === 1 || i === 2 ? 2 : 8) * Math.sin(.11 * x + Math.sin(.12 * y)) + 2 * rnd();
        const v = Math.sin(band * .157) * .3 + Math.cos(band * .57) * .13 + rnd() * .2;
        ctx.fillStyle = v > 0 ? paper : ink;
        ctx.globalAlpha = Math.abs(v);
        ctx.fillRect(x, y, 1, 1);
      }
    }
    const shade = ctx.createRadialGradient(39, 28, 2, 56, 46, 85);
    shade.addColorStop(0, paper); shade.addColorStop(.42, 'transparent'); shade.addColorStop(.91, ink); shade.addColorStop(1, tint);
    ctx.fillStyle = shade; ctx.globalAlpha = .86;
    ctx.fillRect(0, 0, 128, 128); ctx.globalAlpha = 1;
    save('--surface-' + i);
  });
  moons.set(page, images);
  return images;
}

/** 只在进入星系或改尺寸时烘焙一次。微尘没有交互含义，所有行星都来自历史记录。 */
export function paintCloud(canvas: HTMLCanvasElement, s: Sky, palette: HTMLElement) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = s.w * ratio;
  canvas.height = s.h * ratio;
  ctx.scale(ratio, ratio);
  const style = getComputedStyle(palette);
  const [gold, rose, orange, frost, lilac, white] = ['blast-core','m0','blast','kind-push','m3','paper'].map(name => style.getPropertyValue('--emw-' + name).trim());
  const rnd = random(31280);
  ctx.globalCompositeOperation = 'lighter';
  const glow = (x: number, y: number, r: number, c: string, alpha: number) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, c); g.addColorStop(1, 'transparent');
    ctx.fillStyle = g; ctx.globalAlpha = alpha; ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  };
  const point = (x: number, y: number, width: number, c: string, alpha: number) => {
    ctx.globalAlpha = alpha; ctx.fillStyle = c;
    ctx.fillRect(x, y, width, width);
  };
  for (let j = 0; j < 1100; j++) point(rnd() * s.w, rnd() * s.h, .45 + rnd(), white, .08 + rnd() * .34);
  const light = (r: number, k: number) => r < .36 ? orange : k === 0 ? gold : k === 1 ? lilac : frost;
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 58; i++) {
      const r = .09 + i / 61;
      const p = project(s, r, arm(r, k) + (rnd() - .5) * .18);
      glow(p.x, p.y, s.core * (1.2 + 1.7 * rnd()), light(r, k), .070 * (1.12 - r * .56));
    }
    for (let line = 0; line < 18; line++) {
      ctx.beginPath();
      const offset = (rnd() - .5) * .39, start = .095 + rnd() * .6;
      const stop = Math.min(.995, start + .04 + rnd() * .3);
      for (let r = start; r <= stop; r += .002) {
        const p = project(s, r, arm(r, k) + offset);
        ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = light(start, k);
      ctx.globalAlpha = .06 + .18 * rnd(); ctx.lineWidth = .22 + .38 * rnd(); ctx.stroke();
    }
  }
  const count = Math.min(44000, Math.floor(s.w * s.h / 29));
  for (let i = 0; i < count; i++) {
    const k = i % 3, r = .07 + .99 * rnd();
    const scatter = (rnd() + rnd() + rnd() - 1.5) * (.08 + .78 * rnd() ** 2);
    const p = project(s, r, arm(r, k) + scatter);
    const x = p.x + (rnd() - .5) * 5, y = p.y + (rnd() - .5) * s.core * .48;
    const color = i % 7 === 0 ? white : i % 13 === 0 ? rose : light(r, k);
    const density = Math.min(1, 9 * (1.06 - r)) * Math.min(1, 9 * (r - .145));
    point(x, y, .35 + rnd() ** 5 * 1.21, color, density * (.12 + rnd() ** 3 * .62));
    if (!(i % 131)) glow(x, y, 1 + 5 * rnd(), color, .32 * density);
  }
  // 星尘的中心透空，露出原主星的日冕，混色不遮住表面的细节。
  ctx.globalCompositeOperation = 'destination-out';
  const hole = ctx.createRadialGradient(s.x, s.y, s.core * 1.18, s.x, s.y, s.core * 2.9);
  hole.addColorStop(0, white); hole.addColorStop(1, 'transparent');
  ctx.fillStyle = hole; ctx.globalAlpha = 1;
  ctx.fillRect(0, 0, s.w, s.h);
}
