import { useLayoutEffect, useRef, type CSSProperties, type MutableRefObject } from 'react';
import { Button } from '@/components/design/Button';
import { Brush } from './Inscription';
import { rootsOf, type Session } from '../model';
import { RunClock } from '../pieces';
import { DirectionFace, planetOf } from '../Stars';
import { runningOf, useWorkbench } from '../store';
import type { Flight } from './Hero';
import { arrivalTimes, between, destination, directionArc, ease, growthLayout, mix, orbitProgress, type Idea, type Landing, type Point } from './growth';
import './growth.css';

export { captureIdea, type Idea } from './growth';

type Props = { idea: Idea; session: Session; still: boolean; phone: boolean; flight: MutableRefObject<Flight>; onPrepare: (id: string) => void };
const stamp = (el: HTMLElement, p: Point, size: number, opacity: number) => {
  el.style.transform = `translate3d(${p.x}px,${p.y}px,0) translate(-50%,-50%) scale(${size})`;
  el.style.opacity = String(opacity);
};
const percent = (n: number) => n.toFixed(3);
const order = [0, 1, 2];
const tail = Array.from({ length: 36 }, (_, j) => {
  const t = (j + 1) / 36, scatter = Math.sqrt(t) * (j % 5 + 1) * 2.1;
  return { delay: t * 420, x: scatter * Math.cos(j * 2.4), y: scatter * Math.sin(j * 2.4), r: 1.8 - t, opacity: (1 - t) * .84 };
});

/** 首页发起时保留原 WebGL 星体。等树量好真实坐标才交棒，不让动画代替生成结果。 */
export function GrowingTree({ session, idea, phone, still, flight, onPrepare }: Props) {
  const frame = useRef<HTMLDivElement>(null);
  const roots = rootsOf(session).slice(0, 3);
  const run = runningOf(session);
  const pending = useRef({ roots, done: !run });
  pending.current = { roots, done: !run };
  const stop = useWorkbench(s => s.stop);
  useLayoutEffect(() => {
    const scene = frame.current!, main = scene.closest<HTMLElement>('.emw')!;
    const signs = [...scene.querySelectorAll<HTMLElement>('.emw-idea-glyph')];
    const parts = [...scene.querySelectorAll<HTMLElement>('.emw-growing-part')].map(node => ({
      orbit: node.querySelector<HTMLElement>('.emw-new-planet')!,
      name: node.querySelector<HTMLElement>('.emw-new-title')!,
      trail: [...node.querySelectorAll<SVGCircleElement>(':scope > svg circle')],
      plume: node.querySelector<SVGSVGElement>(':scope > svg')!,
    }));
    const caption = scene.querySelector<HTMLElement>('.emw-idea-caption')!;
    const status = scene.querySelector<HTMLElement>('.emw-idea-status')!;
    const oldHome = main.querySelector<HTMLElement>('.emw-home');
    if (oldHome) oldHome.inert = true;
    const toolbar = main.querySelector<HTMLElement>('.emw-top-actions');
    if (toolbar) toolbar.inert = true;
    const born = new Map<string, number>();
    const start = performance.now();
    let ready = 0, raf = 0, finished = false, preparingAt: number | undefined;
    let target: Landing | undefined;
    let measured: HTMLElement | null = null;
    let lastWidth = 0, lastHeight = 0;
    const travel = flight.current;
    const property = (key: string, value: string) => {
      const name = '--growth-' + key;
      if (main.style.getPropertyValue(name) !== value) main.style.setProperty(name, value);
    };
    const finish = () => {
      const state = useWorkbench.getState();
      if (state.session.id !== session.id || runningOf(state.session) || !state.settling) return;
      finished = true;
      state.patch({ settling: false, view: state.session.directions.length ? 'map' : 'discussion', selected: undefined });
    };
    const draw = (now: number) => {
      if (finished) return;
      const { roots: data, done } = pending.current;
      const w = scene.clientWidth, h = scene.clientHeight;
      const captionHeight = caption.offsetHeight, captionWidth = caption.offsetWidth;
      if (!w || !h) { if (done) finish(); return; }
      const ms = still ? 4000 : now - start;
      const time = arrivalTimes(data, born, ms);
      const open = time.length ? still ? 1 : ease(time[0], 880, ms) : 0;
      const { core, spots, caption: text } = growthLayout(w, h, phone, open);
      if (lastWidth !== w || lastHeight !== h) { target = undefined; lastWidth = w; lastHeight = h; }
      if (done && (still || !data.length)) { finish(); return; }
      // 等最后一个标题落稳，利用阅读间隙排版和首次绘制。避免挂载整幅画布打断行星运动。
      const last = Math.max(...time, 0);
      if (done && ms >= last + 925) {
        if (preparingAt === undefined) { preparingAt = ms; onPrepare(session.id); }
        const map = main.querySelector<HTMLElement>('.emw-canvas');
        if (map && map !== measured) { measured = map; measured.inert = true; ready = ms; }
        if (map && ms - ready >= 350 && (!target || ms - ready < 570)) target = destination(map, data.map(r => r.id), phone);
        if (!target && ms - preparingAt > 2100) { finish(); return; }
      }
      const landing = target ? ms - ready - 590 : -1;
      const slide = ease(0, 1140, landing), handover = ease(830, 430, landing);
      const sun = target ? between(core, target.sun, slide) : core;
      const radius = mix(core.r, (target?.sun.width ?? 0) * .5, slide);
      // 画布直接消费同一份坐标，星盘跟随主星一起移动。
      travel.star = { x: sun.x, y: sun.y, r: radius / .9 };
      if (still) {
        property('x', sun.x + 'px'); property('y', sun.y + 'px'); property('d', radius * 2 + 'px');
      }
      property('handover', percent(handover));
      property('tree', percent(ease(695, 485, landing)));
      property('tools', percent(ease(910, 470, landing)));
      const launch = still ? 1 : travel.at;
      // 从初始位置到正中这段镜头，跟随首页实际的起点和变焦曲线。
      const origin = {
        x: parseFloat(main.style.getPropertyValue('--cx')) || core.x,
        y: parseFloat(main.style.getPropertyValue('--cy')) || core.y,
      };
      const live = between(origin, sun, orbitProgress(launch, true));
      const label = target ? between(text, target.title, slide) : text;
      const labelScale = 1 - .46 * slide;
      // 两句题字各自保持整行，随输入一起收进星核。返回的方向只展示真实标题。
      signs.forEach((el, j) => {
        const letter = idea.glyphs[j], second = j >= 4;
        const swallow = ease(second ? 310 : 80, second ? 840 : 750, ms);
        const path = between(letter, live, swallow);
        path.y -= Math.sin(swallow * Math.PI) * Math.min(95, h * .105) * (second ? -.6 : 1);
        stamp(el, path, 1 - swallow, 1 - ease(.52, .38, swallow));
      });
      const labelAlpha = ease(1630, 405, ms) * (1 - ease(555, 250, landing));
      stamp(caption, label, labelScale, labelAlpha);
      status.style.opacity = String(ease(400, 550, ms) * (1 - ease(0, 340, landing)));
      parts.forEach(({ orbit, name, plume, trail }, i) => {
        const age = time[i] === undefined ? -1 : still ? 1000 : ms - time[i];
        const growth = ease(0, 780, age);
        const end = target?.cards[i];
        const spot = spots[i];
        // 小屏最右侧的行星要横跨到列表左边。先到达图标中心，再显出下方的真实图标。
        const glide = ease(30 + 32 * i, phone ? 715 : 775, landing);
        const point = end ? between(spot, end.planet, glide) : spot;
        const side = i - 1;
        const size = phone ? 40 : Math.min(76, h * .088);
        const at = directionArc(live, radius, point, side, w, captionWidth, size, phone);
        const behindText = (p: Point) => side ? 1 : ease(captionHeight / 2, 24, Math.abs(p.y - label.y));
        const flying = !still && age > 0 && age < 1200;
        plume.style.opacity = flying ? String(ease(0, 130, age) * (1 - ease(645, 555, age))) : '0';
        if (flying) trail.forEach((dot, j) => {
          const { x, y, delay, opacity } = tail[j];
          const t = ease(0, 780, age - delay), p = at(t);
          dot.setAttribute('cx', String(p.x + x));
          dot.setAttribute('cy', String(p.y + y));
          dot.setAttribute('opacity', String(opacity * behindText(p) * ease(0, .08, t)));
        });
        const alpha = 1 - ease(805, 305, landing);
        const position = at(growth);
        const diameter = mix(size, end?.planet.width ?? size, glide) * (.15 + .85 * growth);
        const clearance = position.y - label.y - (captionHeight + diameter) / 2;
        const visible = side || growth === 1 ? 1 : ease(2, size * .55, clearance);
        stamp(orbit, position, diameter / 80, ease(.06, .56, growth) * alpha * visible);
        const head = { x: spot.x, y: spot.y + size / 2 + (phone ? 32 : 30) - growth * 6 };
        stamp(name, end ? between(head, end.name, glide) : head, .95 + .05 * growth - .32 * glide, ease(385,490,age) * (1 - ease(phone ? 200 : 520,380,landing)));
      });
      if (landing >= 1430) finish();
    };
    const loop = (now: number) => { draw(now); if (!finished) raf = requestAnimationFrame(loop); };
    loop(start);
    return () => {
      cancelAnimationFrame(raf);
      delete travel.star;
      if (oldHome) oldHome.inert = false;
      if (toolbar) toolbar.inert = false;
      if (measured) measured.inert = false;
      for (const k of ['x','y','d','tree','tools','handover']) main.style.removeProperty('--growth-' + k);
    };
  }, [idea, phone, still, session.id, flight, onPrepare]);

  const focus = idea.prompt || session.focus || session.origin?.title;
  const phase = run?.phase;
  const status = run?.draftTitle && phase === 'spread'
    ? `第 ${Math.min(roots.length + 1,run.expected)} 个方向 · ${run.draftTitle}`
    : roots.length ? `已找到 ${roots.length} 个方向` : phase === 'read' ? '正在读材料' : phase === 'origin' ? '正在梳理你的想法' : '正在寻找不同的切入点';
  return <div className="emw-grow" ref={frame} data-testid="gather-stage" data-phase={phase || 'spread'}>
    {order.map(i => {
      const d = roots[i], color = d ? `var(--emw-planet-${planetOf(session,d)})` : 'var(--emw-blast-core)';
      return <div key={i} className="emw-growing-part" style={{ '--planet': color } as CSSProperties} aria-hidden="true">
        <svg width="100%" height="100%" fill="currentColor">
          {tail.map(({ r }, j) => <circle key={j} r={r} />)}
        </svg>
        <div className="emw-new-planet">{d && <DirectionFace session={session} direction={d} size={80} />}</div>
        <div className="emw-new-title">{d?.title}</div>
      </div>;
    })}
    {idea.glyphs.map(({ text, size }, index) =>
      <span key={index} aria-hidden="true" className="emw-idea-glyph" style={{ fontSize: size ?? idea.size, fontWeight: idea.weight }} data-gold={index >= 4 || undefined}><Brush char={text} index={index} /></span>)}
    <div className="emw-idea-caption">{focus}</div>
    <div className="emw-idea-status">
      <span role="status">{status}</span>
      {run && <div><RunClock /><Button variant="ghost" size="sm" data-testid="stop-launch" onClick={() => void stop()}>停下</Button></div>}
    </div>
  </div>;
}
