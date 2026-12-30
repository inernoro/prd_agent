import { useLayoutEffect, useRef } from 'react';
import { useWorkbench } from '../store';
import { between, ease, mix, type Point } from './growth';
import { Moon } from './OrbitHistory';
import { skyOf } from './starfield';
import { skyCamera } from './galaxyCamera';

export type Passage = Point & { size: number; index: number; tree: string; node?: string; back: boolean };

function anchorOf(page: HTMLElement, node?: string) {
  return page.querySelector<HTMLElement>(node && node !== 'origin'
    ? '.emw-map .emw-dir[data-selected] .emw-face .emw-planet, .emw-side .emw-planet'
    : '.emw-map .emw-sun .emw-star, .emw-list .emw-star');
}
function satellite(page: HTMLElement, tree: string) {
  return [...page.querySelectorAll<HTMLElement>(page.hasAttribute('data-galaxy') ? '.emw-galaxy-star' : '.emw-moon-stop')].find(el => el.dataset.tree === tree)?.querySelector<HTMLElement>('.emw-moon');
}

export function departure(page: HTMLElement, tree: string, index: number, node?: string, back = false): Passage | undefined {
  const body = back ? anchorOf(page, node) : satellite(page, tree);
  if (!body || getComputedStyle(body).visibility === 'hidden') return;
  const base = page.getBoundingClientRect(), r = body.getBoundingClientRect();
  if (!r.width || r.bottom < base.top || r.top > base.bottom || r.right < base.left || r.left > base.right) return;
  const size = back || body.closest('.emw-galaxy-star') ? r.width : body.offsetWidth * (body.closest('[data-lit]') ? 1.16 : 1);
  return { tree, node, index, back, x: r.left - base.left + r.width / 2, y: r.top - base.top + r.height / 2, size };
}

/** 细小的尘带随行星拉开，再随真实方向的图标收拢。 */
function Dust() {
  return <svg className="emw-return-dust" viewBox="-240 -105 480 210" aria-hidden="true">
    {[140,188,222].map(r => <ellipse key={r} rx={r} ry={r * .32} fill="none" stroke="currentColor" strokeWidth=".62" opacity=".42" />)}
    {Array.from({ length: 148 }, (_, i) => {
      const a = i * 2.4, r = 127 + 92 * Math.pow((i * 37 % 151) / 151, .62);
      return <circle key={i} cx={Math.cos(a) * r} cy={Math.sin(a) * r * .32 + Math.sin(i * .98) * 5}
        r={i % 19 ? .54 + i % 3 * .31 : 2.4} opacity={.28 + i % 7 * .11} />;
    })}
  </svg>;
}

/** 只接管这一次点击。取景由真实画布完成，目标取实测图标；接口迟到就让星体留在空中。 */
export function ReturnToTree({ trip, onEnd }: { trip: Passage; onEnd: () => void }) {
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const screen = stage.current!, page = screen.parentElement!;
    const star = screen.querySelector<HTMLElement>('.emw-moon')!;
    const curtain = screen.querySelector<HTMLElement>('.emw-flight-veil')!;
    const tail = screen.querySelector<SVGPathElement>('path')!;
    const dust = screen.querySelector<SVGSVGElement>('.emw-return-dust')!;
    const space = !trip.back && page.querySelector<HTMLElement>('.emw-galaxy-space');
    const sky = skyOf(page.clientWidth, page.clientHeight);
    const camera = space ? skyCamera(page, space, sky) : undefined;
    const outgoing = trip.back ? anchorOf(page, trip.node) : satellite(page, trip.tree);
    if (outgoing) outgoing.style.visibility = 'hidden';
    const home = page.querySelector<HTMLElement>('.emw-home');
    const tools = page.querySelector<HTMLElement>('.emw-top-actions');
    if (home) home.inert = true;
    if (tools) tools.inert = true;
    const begin = performance.now();
    let raf = 0, done = false, cancelled = false, arrive = 0, opened = 0;
    let canvas: HTMLElement | null = null;
    let dock: HTMLElement | null = null;
    let landing = { x: 0, y: 0, size: 0 };
    const open = () => {
      if (trip.back) {
        const work = useWorkbench.getState();
        if (work.session.id === trip.tree) { work.startNew(); void work.loadHistory(); }
        opened = performance.now();
        return;
      }
      void useWorkbench.getState().open(trip.tree, { node: trip.node }).finally(() => {
        if (!cancelled) opened = performance.now();
      });
    };
    const frame = (time: number) => {
      const age = Math.max(0, time - begin);
      const w = page.clientWidth, h = page.clientHeight;
      const hub = { x: w * .5, y: h * .45, size: Math.min(135, .185 * w, .19 * h) };
      if (age >= 440 && !done) { done = true; open(); }
      if (opened && !arrive && age >= 560 && time - opened >= (trip.back ? 112 : 215)) {
        const { session, selected, opening } = useWorkbench.getState();
        canvas = page.querySelector<HTMLElement>(trip.back ? '.emw-home' : '.emw-canvas');
        const target = trip.back ? satellite(page, trip.tree) : anchorOf(page, selected);
        const r = target?.getBoundingClientRect(), base = page.getBoundingClientRect();
        if ((!trip.back && session.id !== trip.tree) || opening === 'missing') { arrive = time; landing = hub; }
        else if (r?.width && r.top >= base.top && r.left >= base.left && r.bottom <= base.bottom && r.right <= base.right) {
          if (trip.back && target) { dock = target; dock.style.transition = 'none'; }
          landing = { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top, size: dock?.offsetWidth ?? r.width };
          arrive = time;
        } else if (!session.directions.length || time - opened > 740) { arrive = time; landing = hub; }
      }
      const lift = ease(0, 560, age), since = arrive ? time - arrive : 0, land = ease(0, 530, since);
      const point = between(between(trip, hub, lift), landing, land);
      const bow = camera ? 0 : Math.min(80, h * .095);
      point.y -= Math.sin(lift * Math.PI) * bow + Math.sin(land * Math.PI) * bow * .55;
      const size = mix(mix(trip.size, hub.size, lift), landing.size, land);
      // 以点击的星为消失点拉近整个星盘。到达树时沿用同一个中心，交还真实的节点。
      if (camera && !done) {
        const zoom = 1 + 2.8 * lift * lift;
        camera.focus({ x: point.x + (sky.x - trip.x) * zoom, y: point.y + (sky.y - trip.y) * zoom }, zoom);
      }
      star.style.transform = `translate3d(${point.x}px,${point.y}px,0) translate(-50%,-50%) scale(${size / 144})`;
      star.style.opacity = String(1 - ease(322, 182, since));
      if (dock) dock.style.opacity = String(ease(366, 138, since));
      dust.style.transform = `translate3d(${point.x}px,${point.y}px,0) translate(-50%,-50%) rotate(${-8 - 12 * lift - 9 * land}deg) scale(${size / 144})`;
      dust.style.opacity = String(ease(0, 450, age) * (1 - ease(15, 342, since)));
      tail.setAttribute('d', `M${trip.x} ${trip.y} Q${(trip.x + hub.x) / 2} ${(trip.y + hub.y) / 2 - bow * 2} ${hub.x} ${hub.y}`);
      tail.style.strokeDashoffset = String(1 - lift);
      tail.style.opacity = camera ? '0' : String(Math.sin(lift * Math.PI) * .68);
      const reveal = ease(28, 452, since);
      curtain.style.opacity = String((camera ? ease(92, 320, age) : ease(0, 350, age)) * (1 - reveal));
      if (canvas) canvas.style.setProperty('--emw-open', String(reveal));
      if (age > 1300 && !arrive) screen.dataset.wait = '';
      else delete screen.dataset.wait;
      if (since >= 535) { onEnd(); return; }
      raf = requestAnimationFrame(frame);
    };
    frame(begin);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      canvas?.style.removeProperty('--emw-open');
      dock?.style.removeProperty('opacity');
      dock?.style.removeProperty('transition');
      if (home) home.inert = false;
      if (tools) tools.inert = false;
      if (outgoing) outgoing.style.removeProperty('visibility');
    };
  }, [trip, onEnd]);
  return <div className="emw-flight" aria-live="polite" ref={stage}>
    <div className="emw-flight-veil" />
    <svg aria-hidden="true" width="100%" height="100%"><path pathLength="1" strokeDasharray="1" fill="none" stroke="var(--emw-blast-core)" /></svg>
    <Dust />
    <Moon index={trip.index} />
    <span role="status">正在打开这次涌现</span>
  </div>;
}
