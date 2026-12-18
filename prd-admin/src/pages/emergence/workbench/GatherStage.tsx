import { useEffect, useRef, useState, type CSSProperties, type MutableRefObject } from 'react';
import { Button } from '@/components/design/Button';
import { planetSpot, stripRows } from './gatherLayout';
import { HAND_OVER, type Flight } from './hero/Hero';
import type { RiverLine } from './hero/lines';
import { isStill } from './hero/motion';
import { gathered, refKey, rootsOf, toneVar, type Session } from './model';
import { RunClock } from './pieces';
import { runningOf, useWorkbench } from './store';
import { Planet } from './Stars';

/**
 * 涌现过程。上一屏勾选的那几句话站在核的两边，化成圆点落进星里，核凝成原点，方向从原点下面走出来。
 * 从首页点进来的，句子是从那条河里逐字飞过来的：飞的时候归首页的画布管，落稳了换成这里的字，再开始往里汇。
 * 走到哪一步只看服务端推来的阶段：模型还在想时，这几句话一遍遍汇进去；写好一个方向，才走出来一个。
 */
export type GatherPhase = 'read' | 'pick' | 'origin' | 'spread';
const PHASES: { key: GatherPhase; label: string }[] = [
  { key: 'read', label: '读材料' }, { key: 'pick', label: '汇入原文' }, { key: 'origin', label: '凝成原点' }, { key: 'spread', label: '展开方向' },
];
/** 最后一个方向走到位以后，再停这么久换成画布 */
const REST_MS = 1300;
/** 句子飞到以后，先站这么久再往里落 */
const STAND_MS = 700;
/** 目标定了，还站着的句子先用这么久收掉，再出标题 */
const CLEAR_MS = 260;
const ease = (t: number) => t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t);
const rand = (n: number) => { const v = Math.sin(n * 127.1) * 43758.5453; return v - Math.floor(v); };
const absorbAt = (i: number) => 1500 + i * 420;

export function GatherStage({ session, onPhase, lines, flight }: { session: Session; onPhase: (phase: GatherPhase) => void; /** 从首页来的：河里那几句 */ lines: RiverLine[]; flight: MutableRefObject<Flight> }) {
  const run = runningOf(session);
  const settling = useWorkbench(s => s.settling), patch = useWorkbench(s => s.patch), stop = useWorkbench(s => s.stop);
  const phase: GatherPhase = !run ? 'spread' : run.phase === 'think' ? 'pick' : run.phase;
  const roots = rootsOf(session).slice(0, 3);
  /* 先用上一屏勾选的；没提过问就直接涌现的，用首页河里那几句；都没有，站出来的是材料本身 */
  const picked = run?.picked.length ? run.picked : gathered(session);
  const kept = useRef<{ key: string; m: string; text: string; from: string }[]>([]);
  if (!kept.current.length) kept.current = picked.length
    ? picked.slice(0, 6).map(r => ({ key: refKey(r), m: r.materialId, text: r.quote, from: r.materialTitle }))
    : lines.length ? lines.map(l => ({ key: l.text, m: l.materialId, text: l.text, from: l.from })) : session.materials.filter(m => m.state === 'ok').slice(0, 6).map(m => ({ key: m.id, m: m.id, text: m.title, from: `${m.readTo} 段` }));
  const strips = kept.current;
  /* 站出来的最多六句，数字写实际选的 */
  const total = useRef({ refs: 0, materials: 0 });
  if (run?.picked.length || !total.current.refs) total.current = { refs: picked.length, materials: session.materials.filter(m => m.state === 'ok').length };

  useEffect(() => { onPhase(phase); }, [phase, onPhase]);

  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const goal = useRef<HTMLHeadingElement>(null), progress = useRef<HTMLDivElement>(null);
  const quotes = useRef<(HTMLElement | null)[]>([]);
  const planets = useRef<(HTMLDivElement | null)[]>([]);
  const model = useRef({ session, strips, phase, count: roots.length });
  model.current = { session, strips, phase, count: roots.length };
  const [arrived, setArrived] = useState(false);
  /* 句子都收掉了：标题才出来，两样不同时在一个地方 */
  const [clear, setClear] = useState(false);

  useEffect(() => {
    if (!settling || run || !arrived) return;
    const timer = window.setTimeout(() => patch({ settling: false, selected: window.innerWidth < 768 ? undefined : rootsOf(session)[0]?.id }), REST_MS);
    return () => window.clearTimeout(timer);
  }, [settling, run, arrived, patch, session]);

  useEffect(() => {
    const still = isStill();
    /* 矮的手机上太阳靠上、缩小，和 workbench.css 里的同一个条件 */
    const small = window.matchMedia('(max-width: 767px) and (max-height: 740px)');
    let begin = performance.now();
    const born: number[] = [], flew = flight.current.at < 1;
    let standUntil = 0, leaving = 0;
    const stood: number[] = [];
    let frame = 0, last = 0, formed = 0;
    const colors = new Map<string, string>();
    const colorOf = (value: string) => {
      const name = value.match(/var\((--[\w-]+)\)/)?.[1];
      if (!name) return value;
      if (!colors.has(name)) colors.set(name, getComputedStyle(box.current!).getPropertyValue(name).trim());
      return colors.get(name)!;
    };
    const draw = () => {
      const el = box.current, cv = canvas.current, ctx = cv?.getContext('2d');
      if (!el || !cv || !ctx) return;
      const { session: s, strips: rs, phase: at, count } = model.current, now = performance.now();
      const w = el.clientWidth, h = el.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1), narrow = w < 640;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      const cx = w / 2, cy = h * (small.matches ? 0.2 : narrow ? 0.27 : 0.4), waiting = at === 'read' || at === 'pick';
      /* 目标有几行、进度占多高都量真实的，中间剩下的才给行星 */
      const above = progress.current?.offsetTop ?? h, below = goal.current ? goal.current.offsetTop + goal.current.offsetHeight : cy + (narrow ? 208 : 194);
      /* 还在飞，或者刚站稳：停在「都站好了」那一刻 */
      const flying = flight.current.at < 1;
      if (flying) standUntil = now + STAND_MS;
      if (now < standUntil) begin = now - 1050;
      if (!waiting && !flying && !leaving) { leaving = now; rs.forEach((_, i) => { stood[i] = Number(quotes.current[i]?.style.opacity ?? 0); }); }
      const rest = !leaving ? 1 : still || Math.max(0, ...stood) < 0.02 ? 0 : Math.max(0, 1 - (now - leaving) / CLEAR_MS);
      if (!rest && !formed) { formed = now; setClear(true); }
      const since = formed ? now - formed : 0;
      /* 还在想的时候，一轮汇完停一停再来一轮 */
      const round = absorbAt(rs.length) + 1600, t = waiting ? (still ? 1200 : (now - begin) % round) : round;

      const tallest = narrow ? Math.max(0, ...quotes.current.slice(0, rs.length).map(q => q?.offsetHeight ?? 0)) : 0, start = cy + h * 0.185, rowsOf = stripRows({ start, above, tall: tallest, count: rs.length, wish: h * 0.076 });
      rs.forEach((strip, i) => {
        const node = quotes.current[i];
        if (!node) return;
        if (narrow && i >= rowsOf.fit) { node.style.opacity = '0'; node.dataset.out = ''; return; }
        delete node.dataset.out;
        /* 目标定了：没落完的就在原地收掉，不往星上跳。静的时候直接收起，不留一层淡字 */
        if (leaving) { node.style.opacity = String(stood[i] * rest); return; }
        const left = i % 2 === 0, row = Math.floor(i / 2), rows = left ? Math.ceil(rs.length / 2) : Math.floor(rs.length / 2);
        const nw = node.offsetWidth, nh = node.offsetHeight;
        /* 左右两列对着核站，中间一行离核最远，形成一个弧 */
        const bow = rows > 1 ? Math.abs(row - (rows - 1) / 2) / ((rows - 1) / 2) : 0;
        /* 窗口窄的时候往里收，句子不伸到画面外面 */
        const out = Math.min(Math.max(245, w * 0.225) + nw / 2 - bow * 34, cx - nw / 2 - 16);
        const x = narrow ? w / 2 : left ? cx - out : cx + out;
        const y = narrow ? start + i * rowsOf.step : h * 0.42 + (row - (rows - 1) / 2) * h * 0.215;
        const enter = ease((t - i * 90) / 520), go = ease((t - absorbAt(i)) / 700);
        node.style.opacity = String(flying ? ease((flight.current.at - HAND_OVER.from) / HAND_OVER.for) : enter * (1 - ease((go - 0.1) / 0.5)));
        node.style.transform = `translate(${x + (cx - x) * go * go - nw / 2}px, ${y + (cy - y) * go * go - nh / 2 + (1 - enter) * 14}px) scale(${1 - go * 0.72})`;
        if (!waiting || t < absorbAt(i)) return;
        ctx.fillStyle = colorOf(toneVar(s, strip.m));
        for (let n = 0; n < 34; n++) {
          const id = i * 1000 + n, k = ease((t - absorbAt(i) - rand(id) * 620) / (640 + rand(id + 2) * 480));
          if (k <= 0 || k >= 1) continue;
          const sx = x + (rand(id + 4) - 0.5) * nw, sy = y + (rand(id + 6) - 0.5) * nh;
          /* 句子散成一把纯色圆点，沿弧线落进星里 */
          const a = Math.atan2(sy - cy, sx - cx) + k * k * (left ? -2.4 : 2.4), r = Math.hypot(sx - cx, sy - cy) * (1 - k);
          ctx.beginPath(); ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, (2 + rand(id + 10) * 4) * Math.min(1, k * 6, (1 - k) * 6), 0, 6.283); ctx.fill();
        }
      });

      /* 全部收完，从星的边上荡开两圈平的线。星这时正往上挪，圈跟着它 */
      const star = formed && !still && since < 1000 ? el.parentElement?.querySelector('.emw-core')?.getBoundingClientRect() : undefined, base = star && el.getBoundingClientRect();
      if (star && base) [0, 170].forEach(delay => {
        const ring = ease((since - delay) / 820);
        if (ring > 0 && ring < 1) { ctx.strokeStyle = colorOf('var(--emw-core)'); ctx.lineWidth = 5 * (1 - ring); ctx.beginPath(); ctx.arc(star.left + star.width / 2 - base.left, star.top + star.height / 2 - base.top, star.width * 0.56 + ring * w * 0.42, 0, 6.283); ctx.stroke(); }
      });

      planets.current.forEach((node, i) => {
        if (!node) return;
        if (i < count && formed && born[i] === undefined) born[i] = Math.max(now, formed + 620 + i * 160, (born[i - 1] ?? 0) + 320);
        const k = born[i] === undefined ? 0 : still ? 1 : ease((now - born[i]) / 780);
        const tx = w * (narrow ? 0.2 + i * 0.3 : 0.24 + i * 0.26), { y: ty, scale } = planetSpot({ wish: h * (narrow ? 0.8 : 0.82), below, above, tall: node.offsetHeight });
        /* 方向从原点那句话下面走出来，不从字上穿过 */
        const oy = below + 8;
        const px = cx + (tx - cx) * k, py = oy + (ty - oy) * k;
        node.style.opacity = String(Math.min(1, k * 1.6));
        node.style.transform = `translate(${px}px, ${py}px) translate(-50%, -46px) scale(${(0.25 + k * 0.75) * scale})`;
        if (k <= 0) return;
        /* 只连已经返回的方向。光尘沿同一条曲线流向行星，静态模式只保留连线。 */
        const end = Math.max(oy, py - 42 * scale), span = end - oy;
        const ink = colorOf(`var(--emw-planet-${i})`);
        ctx.save();
        ctx.strokeStyle = ink;
        ctx.beginPath(); ctx.moveTo(cx, oy); ctx.bezierCurveTo(cx, oy + span * .62, px, oy + span * .38, px, end);
        ctx.globalAlpha = .24; ctx.lineWidth = 4; ctx.stroke();
        ctx.globalAlpha = .9; ctx.lineWidth = 1; ctx.stroke();
        if (!still && span > 0) {
          ctx.fillStyle = ink;
          for (let j = 0; j < 96; j++) {
            const u = (rand(j) + since * .00034) % 1, v = 1 - u;
            const x = cx + (px - cx) * ease(u), y = oy + span * u * (1.86 * v * v + 1.14 * u * v + u * u);
            const size = .65 + rand(j + 17) ** 4 * 1.7;
            ctx.globalAlpha = Math.min(1, u * 6, v * 6) * k;
            ctx.fillRect(x + (rand(j + 29) - .5) * 14, y + (rand(j + 43) - .5) * 8, size, size);
          }
        }
        ctx.restore();
      });
      if (count > 0 && born.length >= count && now - born[count - 1] > 780) setArrived(true); else if (count > 0) setArrived(false);
    };
    /* 每秒最多约 40 帧，低配机器上给页面留出余量 */
    const loop = (at: number) => { if (at - last > 24) { last = at; draw(); } frame = requestAnimationFrame(loop); };
    draw();
    /* 句子在页面上站好了，把位置告诉首页那块画布，字才知道往哪飞 */
    if (flew) flight.current.place?.(quotes.current.filter((q): q is HTMLElement => Boolean(q) && q!.dataset.out === undefined));
    if (!still) frame = requestAnimationFrame(loop);
    const timer = still ? window.setInterval(draw, 160) : 0;
    return () => { cancelAnimationFrame(frame); window.clearInterval(timer); };
  }, [flight]);

  const current = PHASES.findIndex(p => p.key === phase);
  const writing = run?.phase === 'spread' || run?.phase === 'origin' ? run.draftTitle : undefined;
  return (
    <section ref={box} className="emw-gather" data-testid="gather-stage" data-phase={phase}>
      <canvas ref={canvas} aria-hidden="true" />
      {strips.map((strip, i) => (
        <blockquote key={strip.key} ref={el => { quotes.current[i] = el; }} className="emw-strip" data-side={i % 2 ? 'right' : 'left'} style={{ '--tone': toneVar(session, strip.m), opacity: 0 } as CSSProperties} aria-hidden="true">
          <p>{strip.text}</p><small><i />{strip.from}</small>
        </blockquote>
      ))}
      <h2 ref={goal} className="emw-gather-origin" data-on={(current >= 2 && clear) || undefined}>{session.origin?.title ?? (current >= 2 ? session.title : '')}</h2>
      {[0, 1, 2].map(i => <div key={i} ref={el => { planets.current[i] = el; }} className="emw-gather-planet" style={{ opacity: 0 }}><Planet index={i} size={84} /><strong>{roots[i]?.title}</strong></div>)}
      <div ref={progress} className="emw-progress" role="status">
        <ol className="emw-phases" aria-label="涌现进度">{PHASES.map((p, i) => <li key={p.key} data-state={i < current ? 'done' : i === current ? 'active' : 'todo'}><i aria-hidden />{p.label}</li>)}</ol>
        <p>{writing ? `正在写第 ${Math.min(3, (run?.landed ?? 0) + 1)} 个方向：${writing}` : phase === 'pick' && run?.thinkingTail ? run.thinkingTail : `${total.current.refs ? `${total.current.refs} 段原文` : `${total.current.materials} 份材料`}，离开这一页也会继续写`}</p>
        <p className="emw-progress-run">{run && <><RunClock /><Button variant="ghost" size="sm" data-testid="stop-launch" onClick={() => void stop()}>停下</Button></>}</p>
      </div>
    </section>
  );
}
