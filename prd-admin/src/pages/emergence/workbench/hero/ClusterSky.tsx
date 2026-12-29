import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { ease, mix } from './growth';
import { random, type Sky, type World } from './starfield';
import type { Cluster, orbitOf } from './constellations';
import './cluster.css';

type Orbit = ReturnType<typeof orbitOf>;
const hues = ['m0','m1','kind-push','m3','blast-core'];
const color = (c: Cluster) => 'var(--emw-' + hues[c.tint] + ')';

// 纹理仅与色板有关，既不含原文，也不会随星球数增加。空闲时绘好，动画期间仅变换图层。
const textures = new WeakMap<HTMLElement, HTMLCanvasElement[]>();
export function nebulae(page: HTMLElement) {
  const cached = textures.get(page);
  if (cached) return cached;
  const style = getComputedStyle(page);
  const paper = style.getPropertyValue('--emw-paper').trim();
  const layers = hues.map((hue, tint) => {
    const ink = style.getPropertyValue('--emw-' + hue).trim();
    const canvas = document.createElement('canvas');
    canvas.width = 480; canvas.height = 330;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return canvas;
    const rand = random(4687 + tint * 1923);
    ctx.setTransform(.75, 0, 0, .75, 240, 165);
    ctx.rotate(-.15 - rand() * .16);
    ctx.scale(1, .48 + rand() * .15);
    ctx.globalCompositeOperation = 'lighter';
    const mist = (x: number, y: number, r: number, alpha: number) => {
      const halo = ctx.createRadialGradient(x, y, 0, x, y, r);
      halo.addColorStop(0, ink); halo.addColorStop(1, 'transparent');
      ctx.fillStyle = halo; ctx.globalAlpha = alpha;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    };
    mist(0, 0, 290, .105);
    const arms = tint % 2 + 2, start = rand() * Math.PI;
    for (let k = 0; k < arms; k++) {
      const angle = (t: number) => start + k * 2 * Math.PI / arms + Math.log(1.3 - t) * 2.9;
      for (let j = 0; j < 14; j++) {
        const t = j / 15, a = angle(t);
        mist(Math.cos(a) * t * 224, Math.sin(a) * t * 224, 50 + t * 35, .11 - t * .09);
      }
      ctx.strokeStyle = ink;
      for (let j = 0; j < 7; j++) {
        ctx.beginPath();
        const off = rand() * .45, end = .5 + rand() * .54;
        for (let t = rand() * .56; t < end; t += .01) {
          const a = angle(t) + off;
          ctx.lineTo(Math.cos(a) * t * 228, Math.sin(a) * t * 228);
        }
        ctx.lineWidth = 1.3; ctx.globalAlpha = .08 + rand() * .16; ctx.stroke();
      }
      for (let i = 0; i < 850; i++) {
        const t = rand(), a = angle(t) + (rand() - .5) * 1.1;
        const r = t * 242 + (rand() - .5) * 70;
        const x = r * Math.cos(a), y = r * Math.sin(a);
        const size = .9 + 3.5 * rand() ** 8;
        ctx.fillStyle = i % 5 ? ink : paper; ctx.globalAlpha = (.2 + rand() * .77) * (1 - t * .55);
        ctx.fillRect(x, y, size, size * 1.65);
        if (i % 47 === 0) mist(x, y, 14, .42);
      }
    }
    mist(0, 0, 50, .44);
    return canvas;
  });
  textures.set(page, layers);
  return layers;
}

function Nebula({ cluster }: { cluster: Cluster }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const source = nebulae(el.closest<HTMLElement>('.emw')!)[cluster.tint];
    el.getContext('2d')?.drawImage(source, 0, 0);
  }, [cluster.tint]);
  return <canvas aria-hidden ref={ref} width={480} height={330} />;
}

export function ClusterMark({ cluster: c, found, paused, last, open }: {
  cluster: Cluster; found: number; paused: boolean; last: boolean; open: () => void;
}) {
  return <button className="emw-cluster" type="button" data-testid="galaxy-cluster"
    style={{ left: c.x, top: c.y, width: c.r * 2, '--dust': color(c), '--r': c.r + 'px' } as CSSProperties}
    data-name={c.label} disabled={paused || !found} data-pin={last || undefined}
    aria-label={c.label + '星团，' + found + ' 个想法'} onClick={open}>
    <Nebula cluster={c} />
    <span><strong>{c.label}</strong><b>{found}</b></span>
  </button>;
}

function StarDust({ sky, orbit }: { sky: Sky; orbit: Orbit }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current!, ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const { x, y } = orbit.center, { rx, ry, tilt } = orbit.ellipses.at(-1)!;
    const style = getComputedStyle(canvas), rnd = random(275);
    ctx.clearRect(0, 0, sky.w, sky.h);
    ctx.fillStyle = style.color;
    for (let i = 0; i < 3500; i++) {
      const a = rnd() * Math.PI * 2, d = rnd() + rnd() - 1;
      const radius = .61 + d * .32;
      const u = rx * Math.cos(a) * radius;
      const size = .5 + rnd() ** 6 * 1.34;
      ctx.globalAlpha = .06 + rnd() ** 2 * .46;
      ctx.fillRect(x + u, y + ry * Math.sin(a) * radius * .84 + u * tilt * 1.6, size, size);
    }
  }, [sky, orbit]);
  return <canvas ref={ref} width={sky.w} height={sky.h} style={{ color: 'var(--dust)' }} />;
}

export function OrbitLines({ sky, orbit, topic }: { sky: Sky; orbit: Orbit; topic: Cluster }) {
  const { x, y } = orbit.center;
  return <div className="emw-orbit-field" aria-hidden style={{ '--dust': color(topic) } as CSSProperties}>
    <StarDust sky={sky} orbit={orbit} />
    <svg width={sky.w} height={sky.h}>
      {orbit.ellipses.map(({ rx, ry, tilt }) =>
        <g key={rx} transform={`matrix(1 ${tilt} 0 1 ${x} ${y})`}>
          <ellipse rx={rx} ry={ry} />
          <ellipse rx={rx * .973} ry={ry * .937} />
        </g>)}
    </svg>
    <div style={{ left: x, top: y }}><strong>{topic.label}</strong><span>{topic.members.length} 个想法</span></div>
  </div>;
}

/** 选中后以星团为消失点。向外走原路，反向操作从当前进度续走，不换画面或复制星球。 */
export function useClusterFlight(field: RefObject<HTMLDivElement | null>, sky: Sky, worlds: World[],
  active: Cluster | undefined, orbit: Orbit | undefined, inward: boolean, still: boolean, leave: () => void) {
  const at = useRef(0), finish = useRef(leave);
  finish.current = leave;
  useLayoutEffect(() => {
    if (!active || !orbit) { at.current = 0; return; }
    const el = field.current!, stage = el.parentElement!;
    const hero = stage.parentElement!.querySelector<HTMLElement>('.emw-hero-fx')!;
    const background = el.querySelector<HTMLElement>('.emw-outer-stars > canvas')!;
    const detail = el.querySelector<HTMLElement>('.emw-orbit-field')!;
    const marks = [...el.querySelectorAll<HTMLElement>('.emw-cluster')].map(node => ({
      node, selected: node.dataset.name === active.label, title: node.querySelector('span')!,
      x: parseFloat(node.style.left), y: parseFloat(node.style.top),
    }));
    const stars = [...el.querySelectorAll<HTMLElement>('.emw-galaxy-star')].map((node, i) => ({
      node, p: worlds[i], dest: orbit.planets.get(i),
    }));
    const start = at.current, end = inward ? 1 : 0;
    const duration = still ? 0 : (inward ? 975 : 805) * Math.abs(end - start);
    let last = performance.now(), elapsed = 0, raf = 0;
    const move = (x: number, y: number) => x + 'px ' + y + 'px';
    const step = (now: number) => {
      elapsed += Math.min(42, Math.max(0, now - last));
      last = now;
      const f = duration ? ease(0, duration, elapsed) : 1;
      const t = at.current = mix(start, end, f);
      const dx = (orbit.center.x - active.x) * t, dy = (orbit.center.y - active.y) * t;
      const stretch = 1.9 * t * t;
      const fade = String(1 - ease(.02, .55, t)), light = String(ease(.56, .44, t));
      stage.toggleAttribute('data-flying', f < 1);
      hero.style.opacity = fade;
      background.style.opacity = String(1 - .91 * t);
      background.style.translate = move(dx + stretch * (sky.x - active.x), dy + stretch * (sky.y - active.y));
      background.style.scale = String(1 + stretch);
      for (const m of marks) {
        m.node.style.translate = move(dx + stretch * (m.x - active.x), dy + stretch * (m.y - active.y));
        m.node.style.opacity = m.selected ? String(1 - .875 * t) : fade;
        m.node.style.scale = String(1 + (m.selected ? Math.min(7, sky.rx / active.r) * t : stretch));
        m.title.style.opacity = String(1 - ease(0, .19, t));
      }
      detail.style.opacity = light;
      detail.style.scale = String(.73 + .27 * t);
      detail.style.translate = move((active.x - orbit.center.x) * (1 - t), (active.y - orbit.center.y) * (1 - t));
      for (const { node, p, dest } of stars) {
        if (!dest) {
          node.style.translate = move(dx + stretch * (p.x - active.x), dy + stretch * (p.y - active.y));
          node.style.opacity = fade;
          continue;
        }
        node.style.translate = move((dest.x - p.x) * t, (dest.y - p.y) * t);
        node.style.scale = String(mix(p.size / dest.size, 1, t));
      }
      stage.style.setProperty('--caption', String(ease(.73, .27, t)));
      if (f < 1) raf = requestAnimationFrame(step);
      else if (!inward) finish.current();
    };
    step(last);
    return () => {
      cancelAnimationFrame(raf);
      stage.removeAttribute('data-flying');
      stage.style.removeProperty('--caption');
      hero.style.removeProperty('opacity');
      for (const node of [background, ...marks.flatMap(m => [m.node, m.title]), ...stars.map(s => s.node)]) {
        node.style.removeProperty('opacity');
        node.style.removeProperty('translate');
        node.style.removeProperty('scale');
      }
    };
  }, [active, orbit, sky, worlds, inward, still, field]);
}
