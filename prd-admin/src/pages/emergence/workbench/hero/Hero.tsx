/**
 * 首页主视觉「落句」的外壳：量出页面的构图，把鼠标、打字、材料、按下和转场接到特效上。
 * 画面本身在 scene.ts，要画的时候才加载；加载之前、没有 WebGL 的时候，是一张烤好的静态图。
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject } from 'react';
import { Play } from 'lucide-react';
import { createPortal } from 'react-dom';
import stillDesk from '@/assets/emergence/river.webp';
import stillPhone from '@/assets/emergence/river-phone.webp';
import { useWorkbench } from '../store';
import { inkCaption, inkPath } from './ink';
import type { RiverLine } from './lines';
import { allowMotion, hasWebGL, onlyImage, useStill } from './motion';
import type { Scene } from './scene';
import type { LandStrip, Layout, Rect } from './types';

/** 静态图的边长相当于几个核直径，和 scripts/bake-emergence-core.mjs 里的同一个数 */
const SPAN = 4.3;
/** 句子站好以后，画布上的字和页面上的字在这一段里交接 */
export const HAND_OVER = { from: 0.68, for: 0.12 };
/** 转场最多等这么久，比它自己走完（scene.ts 的 GO）多留一点 */
const LATE_MS = 2300;
/** 转场和汇聚那一幕之间传的两样东西：走到哪了，句子站在哪 */
export interface Flight { at: number; place?: (strips: HTMLElement[]) => void; star?: Layout['core'] }

const FAR: Rect = { x0: -9e3, y0: -9e3, x1: -8e3, y1: -8e3 };
const box = (el: Element, base: DOMRect): Rect => { const r = el.getBoundingClientRect(); return { x0: r.left - base.left, y0: r.top - base.top, x1: r.right - base.left, y1: r.bottom - base.top }; };

/** 核摆在哪、多大（矮的手机上文字靠上，核跟着收小）：由标题栏、输入框和「最近涌现」中间空出来的地方决定 */
export function heroLayout(stage: { w: number; h: number; phone: boolean; narrow: boolean }, copy: Rect, recent: Rect, composer: Rect): Layout {
  const { w, h, phone, narrow } = stage, short = copy.y0 < 210;
  if (phone) return {
    w, h, phone, icon: false, core: short ? { x: w / 2, y: 80, r: 36 } : { x: w / 2, y: 108, r: 46 }, field: Math.min(w * 0.52, 190),
    quiet: [{ x0: -50, x1: w + 50, y0: copy.y0 - 4, y1: h + 900 }, FAR], source: { x: composer.x1 - 28, y: composer.y0 },
  };
  const left = copy.x1 + (narrow ? 26 : 44), free = Math.max(120, w - left), top = Math.max(200, Math.min(recent.y0, h));
  return {
    w, h, phone, icon: false,
    core: { x: left + free * (narrow ? 0.5 : 0.47), y: top * 0.5 + (narrow ? 0 : 8), r: Math.max(48, Math.min(112, free * 0.15, top * 0.175)) },
    field: Math.min(free * 0.5, top * 0.6),
    quiet: [{ ...copy, x1: copy.x1 + 6 }, { x0: -50, x1: w + 50, y0: recent.y0 - 4, y1: h + 400 }],
    source: { x: composer.x1, y: (composer.y0 + composer.y1) / 2 },
  };
}
export const heroSize = (w: number) => w < 1100 ? 'narrow' : w < 1640 ? 'desk' : 'wide';

/** 页面上的句子，每个字现在站在哪 */
function glyphsOf(strips: HTMLElement[], base: DOMRect): LandStrip[] {
  const range = document.createRange();
  return strips.flatMap(el => {
    const para = el.querySelector('p'), node = para?.firstChild;
    if (!para || !node || node.nodeType !== Node.TEXT_NODE) return [];
    const text = node.textContent ?? '', frame = para.getBoundingClientRect(), size = parseFloat(getComputedStyle(para).fontSize);
    let at = 0;
    return [{ text, glyphs: [...text].map(ch => {
      range.setStart(node, at); at += ch.length; range.setEnd(node, at);
      const r = range.getBoundingClientRect();
      /* 被截掉的行不落位 */
      return { ch, x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top, size: r.bottom > frame.bottom + 2 || !r.width ? 0 : size };
    }) }];
  });
}

export function Hero({ phone, lines, fed, held, flying, flight, onLive, onLanded, growing }: {
  growing?: boolean;
  phone: boolean;
  lines: RiverLine[]; /** 放进了材料，不是系统能力 */ fed: boolean;
  /** 已经点了涌现，在等服务端开始 */ held: boolean;
  /** 正在转到汇聚那一幕 */ flying: boolean;
  flight: MutableRefObject<Flight>;
  /** 画布真的在动：只有这时才有转场 */
  onLive: (live: boolean) => void; onLanded: () => void;
}) {
  const root = useRef<HTMLDivElement>(null), layout = useRef<Layout>(), scene = useRef<Scene>();
  const still = useStill();
  const [ready, setReady] = useState(false);
  const [caption, setCaption] = useState('');
  const composing = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<{ id: number; x: number; moved: boolean }>();
  const now = useRef({ lines, fed, held, flying, onLive, onLanded });
  now.current = { lines, fed, held, flying, onLive, onLanded };

  /* 整页。父组件的 ref 这时还没挂上，从自己往上找 */
  const pageOf = () => root.current?.closest<HTMLElement>('.emw') ?? null;

  /* 构图：谁的大小变了都重新量一次。转场时首页已经收起，用最后量到的 */
  useLayoutEffect(() => {
    const el = pageOf();
    if (!el || flying) return;
    const measure = () => {
      const copy = el.querySelector('.emw-hero > div'), recent = el.querySelector('.emw-recent'), composer = el.querySelector('.emw-compose');
      if (!copy || !recent || !composer || !root.current) return;
      el.dataset.size = phone ? 'phone' : heroSize(el.clientWidth);
      // 拉远时画面有缩放，排版始终以没有变换的工作台为准。
      const frame = el.getBoundingClientRect();
      const base = new DOMRect(frame.left, frame.top - el.querySelector('.emw-home')!.scrollTop, frame.width, frame.height);
      const at = heroLayout({ w: el.clientWidth, h: el.clientHeight, phone, narrow: el.clientWidth < 1100 }, box(copy, base), box(recent, base), box(composer, base));
      at.focused = !!composer.querySelector('textarea:focus');
      layout.current = at;
      const { width, em, gap, ends, controls } = inkPath(at, 0);
      root.current.querySelector('path')?.setAttribute('d', `M${ends[0]} ${ends[1]} C${controls.join(' ')} ${ends[2]} ${ends[3]}`);
      el.style.setProperty('--ink-gap', `${gap}px`);
      el.style.setProperty('--ink-width', `${width}px`);
      el.style.setProperty('--ink-em', `${em}px`);
      for (const [k, v] of [['--cx', at.core.x], ['--cy', at.core.y], ['--cr', at.core.r]] as const) el.style.setProperty(k, `${v.toFixed(1)}px`);
      const { x, y, r } = at.core;
      const radius = phone ? Math.min(at.w / 2 - 34, r * 3.28)
        : Math.min(x - copy.getBoundingClientRect().right + base.left - 38, at.w - x - 42, r * 3.38);
      const depth = phone ? r * 1.6 : Math.min(r * 1.74, y - 104, box(recent, base).y0 - y - 42);
      el.style.setProperty('--emw-orbit-x', Math.max(r * 1.6, radius) + 'px');
      el.style.setProperty('--emw-orbit-y', Math.max(r * 1.33, depth) + 'px');
      scene.current?.redraw();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    for (const name of ['.emw-hero > div', '.emw-recent', '.emw-compose']) { const part = el.querySelector(name); if (part) watch.observe(part); }
    watch.observe(el);
    const focus = (event: FocusEvent) => {
      if (!layout.current || !(event.target instanceof HTMLTextAreaElement) || !event.target.closest('.emw-hero')) return;
      layout.current.focused = event.type === 'focusin';
      scene.current?.redraw();
    };
    el.addEventListener('focusin', focus);
    el.addEventListener('focusout', focus);
    return () => {
      watch.disconnect();
      el.removeEventListener('focusin', focus);
      el.removeEventListener('focusout', focus);
    };
  }, [phone, flying]);

  /* 光流、可点击区域和静态后备共用一次选词。候选拼音不会出现在星轨上。 */
  useEffect(() => {
    const el = pageOf();
    if (!el) return;
    const sync = () => {
      if (composing.current) return;
      const draft = useWorkbench.getState().draft;
      // 接单成功会清空业务草稿，已送出的那一句仍要在星轨上完成吸入。
      if (!draft && (now.current.held || now.current.flying)) return;
      setCaption(inkCaption(draft).join(''));
      scene.current?.typed(draft);
    };
    const start = () => { composing.current = true; };
    // 有些输入法先结束组合，再发最后一个 input。
    let afterComposition: number | undefined;
    const end = () => {
      composing.current = false;
      window.clearTimeout(afterComposition);
      afterComposition = window.setTimeout(sync, 0);
    };
    el.addEventListener('compositionstart', start);
    el.addEventListener('compositionend', end);
    const off = useWorkbench.subscribe((s, p) => { if (s.draft !== p.draft) sync(); });
    sync();
    return () => {
      off();
      window.clearTimeout(afterComposition);
      el.removeEventListener('compositionstart', start);
      el.removeEventListener('compositionend', end);
    };
  }, []);

  useEffect(() => {
    const el = pageOf(), host = root.current;
    if (!el || !host || onlyImage() || !hasWebGL()) return;
    let gone = false;
    const canvas = document.createElement('canvas'), off = new AbortController(), on = { signal: off.signal };
    const stop = () => { setReady(false); now.current.onLive(false); if (now.current.flying) now.current.onLanded(); };
    void import('./scene').then(({ createScene }) => {
      if (gone || !layout.current) return;
      const probe = host.appendChild(document.createElement('i'));
      const made = createScene({
        canvas, still, font: getComputedStyle(el).fontFamily, home: () => layout.current!,
        rgb: css => { probe.style.color = css; const n = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number) ?? [255, 244, 226]; return [n[0] / 255, n[1] / 255, n[2] / 255]; },
        /* 下一幕的核已经在那儿了，只是还没显出来：直接照着它走 */
        next: () => {
          if (flight.current.star) return flight.current.star;
          const target = el.querySelector('.emw-core')!;
          const r = target.getBoundingClientRect(), base = host.getBoundingClientRect();
          return { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top, r: r.width / 1.8 };
        },
        onFirstFrame: () => { setReady(true); now.current.onLive(!still); },
        onLost: stop,
        onLaunch: at => {
          flight.current.at = at;
          if (at >= 0.86 && now.current.flying) el.dataset.landed = ''; else delete el.dataset.landed;
          if (at >= 1 && now.current.flying) now.current.onLanded();
        },
      });
      scene.current = made; host.append(canvas);
      made.lines(now.current.lines, now.current.fed);
      if (!composing.current) made.typed(useWorkbench.getState().draft);
      const local = (e: PointerEvent) => {
        const b = host.getBoundingClientRect();
        made.pointer((e.clientX - b.left) * host.clientWidth / b.width, (e.clientY - b.top) * host.clientHeight / b.height, true);
      };
      el.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') local(e); }, on);
      el.addEventListener('pointerleave', () => made.pointer(0, 0, false), on);
    }).catch(() => { if (!gone) stop(); });
    return () => {
      gone = true; off.abort(); scene.current?.dispose(); scene.current = undefined; canvas.remove(); host.querySelector('i')?.remove();
      flight.current = { at: 1 }; delete el.dataset.landed; now.current.onLive(false);
    };
  }, [still, flight]);

  useEffect(() => { scene.current?.lines(lines, fed); }, [lines, fed]);
  useEffect(() => {
    scene.current?.press(held);
    if (!held && !flying && !useWorkbench.getState().draft) {
      setCaption('');
      scene.current?.typed('');
    }
  }, [held, flying]);
  useEffect(() => {
    if (expanded && (flying || held || !ready || still)) setExpanded(false);
    if (ready && !still) scene.current?.bloom(expanded && !flying && !held);
  }, [expanded, ready, still, held, flying]);
  useLayoutEffect(() => {
    if (!scene.current) return;
    if (layout.current) layout.current.growing = growing;
    if (flying) { flight.current = { at: 0, place: strips => scene.current?.land(glyphsOf(strips, root.current!.getBoundingClientRect())) }; }
    scene.current.launch(flying);
    if (!flying || growing) return;
    /* 画不动、迟迟没有下一帧的时候，到点也换成页面上的字 */
    const late = window.setTimeout(() => now.current.onLanded(), LATE_MS);
    return () => window.clearTimeout(late);
  }, [flying, flight, growing]);

  /* 放在滚动层里，手指从星核上起滑也能浏览最近记录。此按钮绝不发起生成。 */
  const home = !flying ? pageOf()?.querySelector('.emw-home') : null;
  return <>
    {home && caption && !held && !expanded && createPortal(
      <button type="button" className="emw-orbit-draft" aria-label="回到输入框编辑想法" title="继续编辑"
        data-drawn={ready || undefined}
        onClick={() => home.querySelector<HTMLTextAreaElement>('.emw-compose textarea')?.focus()}>
        <span aria-hidden="true">{caption}</span>
      </button>, home)}
    {home && ready && !still && createPortal(<button type="button" className="emw-orbit" aria-label="展开星尘" aria-pressed={expanded}
      disabled={held} title={expanded ? '收回星尘' : '展开星尘'}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        drag.current = { id: e.pointerId, x: e.clientX, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const active = drag.current;
        if (!active || active.id !== e.pointerId || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        active.moved ||= Math.abs(e.clientX - active.x) > 6;
        if (e.pointerType === 'touch' && active.moved && root.current) {
          const box = root.current.getBoundingClientRect();
          scene.current?.pointer(e.clientX - box.left, e.clientY - box.top, true);
        }
      }}
      onLostPointerCapture={e => { if (e.pointerType === 'touch') scene.current?.pointer(0, 0, false); }}
      onKeyDown={e => { if (e.key === 'Escape') setExpanded(false); }}
      onClick={e => { if (!e.detail || !drag.current?.moved) setExpanded(value => !value); }}
    />, home)}
    <div ref={root} className="emw-hero-fx" data-testid="hero-fx" data-ready={ready || undefined} data-still={still || undefined} aria-hidden="true">
      <img src={phone ? stillPhone : stillDesk} alt="" style={{ '--span': SPAN } as CSSProperties} />
      <svg width="100%" height="100%" fill="none" aria-hidden="true"><path stroke="var(--emw-blast-core)" strokeOpacity=".36" /></svg>
    </div>
    {still && (ready || onlyImage()) && !flying && <button type="button" className="emw-motion" data-testid="play-motion" onClick={() => { setReady(false); allowMotion(); }}><Play size={13} fill="currentColor" aria-hidden />播放动效</button>}
  </>;
}
