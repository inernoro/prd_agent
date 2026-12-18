/** 首页主视觉：把构图和信号接到河上。只在真的要画的时候才加载这个文件 */
import { Runner } from './engine';
import type { RiverLine } from './lines';
import { createRiver } from './river';
import type { Fx, LandStrip, Layout, Rect, Signals } from './types';

export interface SceneHost {
  canvas: HTMLCanvasElement; font: string; still: boolean;
  rgb(css: string): [number, number, number];
  /** 首页的构图。页面变了会重新量 */
  home(): Layout;
  /** 转场走到哪：核在下一幕的圆心和半径 */
  next(): Layout['core'];
  onFirstFrame(): void; onLost(): void;
  /** 转场走了多少 */
  onLaunch(at: number): void;
}
export interface Scene {
  lines(list: RiverLine[], fed: boolean): void;
  typed(text: string): void;
  pointer(x: number, y: number, on: boolean): void;
  press(on: boolean): void;
  bloom(on: boolean): void;
  /** 核走到正中，这几句逐字落到页面上的位置；false 是走回首页 */
  launch(on: boolean): void;
  land(strips: LandStrip[]): void;
  /** 构图变了，静帧要重画 */
  redraw(): void;
  dispose(): void;
}
const FAR: Rect = { x0: -9e3, y0: -9e3, x1: -8e3, y1: -8e3 };
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => t < 0 ? 0 : t > 1 ? 1 : t * t * t * (t * (6 * t - 15) + 10);

/** 转场时的构图：核在前六成时间里走完，句子同时在飞，左边空出来的时候它们已经到了 */
export function layoutAt(home: Layout, next: Layout['core'], launch: number): Layout {
  if (launch <= 0) return home;
  const k = ease(Math.min(1, launch / 0.6)), { w, h, phone } = home, side = Math.max(245, w * 0.225);
  const core = { x: mix(home.core.x, next.x, k), y: mix(home.core.y, next.y, k), r: mix(home.core.r, next.r, k) };
  const quiet: [Rect, Rect] = launch < 0.3 ? home.quiet : phone ? [{ x0: -50, x1: w + 50, y0: h * 0.4, y1: h + 50 }, FAR]
    : [{ x0: -50, y0: -50, x1: w / 2 - side + 70, y1: h + 50 }, { x0: w / 2 + side - 70, y0: -50, x1: w + 50, y1: h + 50 }];
  return { ...home, core, quiet, field: mix(home.field, home.field * 0.8, k) };
}

/** 转场多少秒，走回来多少秒。按钟走，不按帧走：帧再少、窗口去后台再回来，也在这个时间里到 */
export const GO = 1.9;
const BACK = 0.9;

export function createScene(host: SceneHost): Scene {
  /* 前面垫着同一颗核的静态图，画布直接以完整的样子淡进来，不从暗变亮 */
  const sig: Signals = { time: 0, intro: 1, pointer: { x: 0, y: 0, on: 0 }, near: 0, typing: 0, fed: 0, press: 0, bloom: 0, launch: 0, still: host.still };
  const want = { px: 0, py: 0, on: 0, press: 0, fed: 0, launch: 0 };
  let fx: Fx | undefined, clock = 0, expanded = false;
  const layout = () => layoutAt(host.home(), sig.launch > 0 ? host.next() : host.home().core, sig.launch);
  const runner = new Runner({
    canvas: host.canvas, still: host.still, startAt: 23.5, onFirstFrame: host.onFirstFrame, onLost: host.onLost, layout,
    create: stage => (fx = createRiver(stage, host.font)),
    signals(dt, time) {
      const l = layout(), damp = (rate: number) => host.still ? 1 : 1 - Math.exp(-dt * rate), p = sig.pointer;
      p.x += (want.px - p.x) * damp(9); p.y += (want.py - p.y) * damp(9); p.on += (want.on - p.on) * damp(5);
      const far = Math.hypot(p.x - l.core.x, p.y - l.core.y), reach = Math.max(l.core.r * 3.2, l.field * 0.9);
      const near = Math.max(0, p.on * (1 - Math.min(1, Math.max(0, (far - l.core.r) / (reach - l.core.r)))) ** 1.5);
      sig.near += (near - sig.near) * damp(4);
      sig.typing = Math.max(0, sig.typing - dt * 0.7);
      sig.fed += (want.fed - sig.fed) * damp(2.2);
      sig.press += (want.press - sig.press) * damp(want.press ? 16 : 6);
      sig.bloom = expanded ? Math.min(1, sig.bloom + dt * .7) : Math.max(0, sig.bloom - dt * 1.1);
      if (sig.launch !== want.launch) {
        const was = clock, gone = ((clock = performance.now()) - was) / 1000;
        sig.launch = host.still ? want.launch : want.launch > sig.launch ? Math.min(1, sig.launch + gone / GO) : Math.max(0, sig.launch - gone / BACK);
        /* 走回首页以后，落过位的字回到河里 */
        if (sig.launch === 0) fx!.land([]);
        host.onLaunch(sig.launch);
      }
      sig.time = time;
      return sig;
    },
  });
  return {
    lines(list, fed) { want.fed = fed ? 1 : 0; fx!.lines(list, host.rgb); runner.invalidate(); },
    typed(text) { const more = fx!.typed(text); sig.typing = Math.min(1, sig.typing + 0.34 * more); runner.invalidate(); },
    pointer(x, y, on) { want.px = x; want.py = y; want.on = on ? 1 : 0; runner.invalidate(); },
    press(on) { want.press = on ? 1 : 0; runner.invalidate(); },
    bloom(on) { expanded = on; },
    launch(on) { want.launch = on ? 1 : 0; clock = performance.now(); runner.invalidate(); },
    land(strips) { fx!.land(strips); },
    redraw() { runner.invalidate(); },
    dispose() { runner.dispose(); },
  };
}
