import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { createNetwork } from './geometry';
import { caption, header } from './head';
import { layout, paint, readPalette, type Layout, type Paint, type Palette, type Target } from './ink';
import { instruments } from './instruments';
import { network, type Drawing } from './network';
import { clamp, frame, duration, slot, time, type Playback, type ReadingFrame, type Signal } from './story';
import { attachGestures } from './gestures';

export type Inspection = {
  type: 'sample';
  index: number;
  at: number;
  signal?: Pick<Signal, 'ch' | 'key' | 'value' | 'explain'>;
  gap: boolean;
};
export type Panel = Inspection | { type: 'menu' };
export type ControlView = {
  targets: Target[];
  focus: number;
  layout: Layout;
  status: string;
  paused: boolean;
};

// 镜头停稳的时刻。采样时间来自原记录，拖动波形时也按真实的采样间隔定位。
const stops = [0.4, 4.64, 6.73, 10.52, 13.38, 16.06, 20.9, 23.53, 28.87, 31.7];

export class SignalPlayer {
  model = createNetwork(0);
  readonly ui: Playback = {
    paused: false,
    pin: null,
    hot: -1,
    wave: 0,
    zoom: 1,
    shift: [0, 0],
    reduce: false,
    t: 0,
    speed: 1,
    exact: null,
  };
  state!: ReadingFrame;
  ink!: Paint;
  drawing!: Drawing;
  panel: Panel | null = null;

  private ctx: CanvasRenderingContext2D;
  private palette: Palette;
  private size!: Layout;
  private observer: ResizeObserver;
  private abort = new AbortController();
  private raf = 0;
  private last = 0;
  private wasPlaying = false;
  private controlStamp = '';

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly controls: (snapshot: ControlView) => void,
    private readonly open: (panel: Panel | null) => void,
    readonly tooltip: HTMLDivElement,
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('浏览器无法绘制感知网络');
    this.ctx = ctx;
    this.ui.reduce = reducedSurfaceMotion();
    this.ui.paused = this.ui.reduce;
    this.palette = readPalette(canvas);
    const { signal } = this.abort;
    this.resize();
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(canvas);
    attachGestures(this, signal);
    document.addEventListener('visibilitychange', this.syncPlayback, { signal });
    window.addEventListener('cds-motion-preference', this.motionPreference, { signal });
    window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', this.motionPreference, { signal });
    void document.fonts.ready.then(() => {
      if (!signal.aborted) this.draw();
    });
    this.syncPlayback();
  }

  destroy() {
    this.abort.abort();
    this.observer.disconnect();
    cancelAnimationFrame(this.raf);
  }

  private resize = () => {
    const { canvas } = this;
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    // 按实际像素绘制。浏览器缩放或全屏时避免分配超大缓冲区。
    const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(9_000_000 / (w * h)));
    this.size = layout(w, h);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(canvas.width / this.size.w, 0, 0, canvas.height / this.size.h, 0, 0);
    this.controlStamp = '';
    this.draw();
  };

  refreshTheme() {
    this.palette = readPalette(this.canvas);
    this.draw();
  }

  private motionPreference = () => {
    this.ui.reduce = reducedSurfaceMotion();
    if (this.ui.reduce) this.ui.paused = true;
    this.syncPlayback();
  };

  private tick = (now: number) => {
    this.raf = 0;
    if (this.ui.paused || document.hidden || this.abort.signal.aborted) return;
    const delta = Math.max(0, Math.min(0.1, (now - this.last) / 1000));
    this.last = now;
    this.ui.t = Math.min(duration, this.ui.t + delta * this.ui.speed);
    if (this.ui.t >= duration) this.ui.paused = true;
    this.draw();
    if (!this.ui.paused) this.raf = requestAnimationFrame(this.tick);
  };

  private syncPlayback = () => {
    cancelAnimationFrame(this.raf);
    if (this.abort.signal.aborted || document.hidden) return;
    this.last = performance.now();
    this.draw();
    if (!this.ui.paused) this.raf = requestAnimationFrame(this.tick);
  };

  draw() {
    if (!this.size || this.abort.signal.aborted) return;
    const { ui, model, size } = this;
    const state = (this.state = frame(model, ui.t, ui.pin, ui.exact));
    const ink = (this.ink = paint(this.ctx, size, document.documentElement.dataset.theme === 'dark', this.palette));
    ui.wave = ui.reduce ? 0 : ui.t;
    ink.rect(0, 0, size.w, size.h, ink.bg);
    const drawing = (this.drawing = network(ink, model, state, ui));
    header(ink, model, state, ui, drawing);
    caption(ink, model, state, ui, drawing);
    instruments(ink, model, state, ui, drawing);

    // 画布逐帧更新。只在语义或控件变化时刷新 React 和读屏提示。
    const stamp = [
      model.id,
      state.stage,
      ui.paused,
      ui.pin,
      !!ui.exact,
      ui.paused ? state.now : 0,
      ui.reduce,
      state.inGap,
      state.checked,
      state.pre,
      state.error,
      state.ran,
      state.reading?.n,
      state.reading?.free === null,
      ink.targets.some((t) => t.kind === 'reset'),
      ui.t >= duration,
    ].join('|');
    if (stamp === this.controlStamp) return;
    this.controlStamp = stamp;
    this.controls({
      targets: ink.targets.filter(
        (t) =>
          ['toggle', 'menu', 'reset', 'tab', 'samples', 'scrub', 'step'].includes(t.kind) ||
          (ui.paused && t.kind === 'port' && Array.isArray(t.value) && t.value[0] === state.focus),
      ),
      layout: size,
      paused: ui.paused,
      focus: state.focus,
      status: ['MAP 测试部署 ' + time(model.deployment.since), state.title, state.sub, state.note]
        .filter(Boolean)
        .join('。')
        .replace('？。', '？'),
    });
  }

  private resetCamera() {
    this.ui.pin = null;
    this.ui.exact = null;
    this.ui.zoom = 1;
    this.ui.shift = [0, 0];
    this.ui.hot = -1;
    this.tooltip.hidden = true;
  }

  seek(seconds: number, paused = true) {
    this.resetCamera();
    this.ui.t = clamp(seconds, 0, duration);
    this.ui.paused = paused;
    this.syncPlayback();
  }

  toggle() {
    const { ui } = this;
    if (ui.t >= duration || (ui.exact !== null && ui.exact >= this.model.deployment.ended)) this.seek(0, false);
    else if (ui.paused) this.seek(ui.t, false);
    else {
      ui.paused = true;
      this.syncPlayback();
    }
  }

  private show(panel: Panel) {
    if (!this.panel) this.wasPlaying = !this.ui.paused;
    this.ui.paused = true;
    this.ui.hot = -1;
    this.tooltip.hidden = true;
    this.panel = panel;
    this.syncPlayback();
    this.open(panel);
  }

  menu() {
    this.show({ type: 'menu' });
  }

  close(play = this.panel?.type === 'menu' && this.wasPlaying) {
    this.panel = null;
    this.open(null);
    if (play) this.toggle();
    else this.syncPlayback();
  }

  choose(id: number) {
    this.panel = null;
    this.open(null);
    this.model = createNetwork(id);
    this.seek(0, this.ui.reduce);
  }

  sample(index?: number, signal?: Inspection['signal'], timestamp?: number) {
    const { state, model, ui } = this;
    const i = clamp(index ?? (state.intro ? 0 : state.idx), 0, model.samples.length - 1);
    const row = model.samples[i];
    const at = timestamp ?? (index == null && !state.intro ? state.now : row.at);
    const gap = i === model.gap - 1 && at > row.at && at < model.samples[model.gap].at;
    this.resetCamera();
    ui.t = model.fromAt(at);
    ui.exact = at;
    ui.pin = signal?.ch ?? (gap ? 1 : at >= model.deployment.ended ? 5 : at < row.at ? 0 : row.n ? 2 : 1);
    this.show({ type: 'sample', index: i, signal, at, gap });
  }

  fact(index: number) {
    const f = this.model.facts[index];
    if (f)
      this.sample(
        slot(this.model.samples, f.at, (r) => r.at),
        f,
        f.at,
      );
  }

  selectChannel(channel: number) {
    const list = this.model.sequence.flatMap((v, i) => (v === channel ? [i + 1] : []));
    const stage = this.state.focus === channel ? (list.find((n) => n > this.state.stage) ?? list[0]) : list[0];
    if (stage) this.seek(stops[stage]);
  }

  private selectReading(i: number, timestamp?: number) {
    const row = this.model.samples[clamp(i, 0, this.model.samples.length - 1)];
    this.resetCamera();
    this.ui.t = this.model.fromAt(timestamp ?? row.at);
    this.ui.exact = timestamp ?? row.at;
    this.ui.pin = 1;
    this.ui.paused = true;
    this.syncPlayback();
  }

  scrub(q: Target, x: number, inspect = false) {
    const fraction = clamp((x - q.x) / q.w);
    if (q.kind === 'samples') {
      const { samples } = this.model;
      const at = samples[0].at + (samples[samples.length - 1].at - samples[0].at) * fraction;
      const before = clamp(
        slot(samples, at, (r) => r.at),
        0,
        samples.length - 1,
      );
      // 波形中的斜线区代表没有记录的时段。选中它不能跳到相邻采样。
      if (before === this.model.gap - 1 && at > samples[before].at) {
        const timestamp = clamp(Math.round(at), samples[before].at + 1, samples[before + 1].at - 1);
        if (inspect) this.sample(before, undefined, timestamp);
        else this.selectReading(before, timestamp);
        return;
      }
      const closest =
        before === samples.length - 1 || at - samples[before].at < samples[before + 1].at - at ? before : before + 1;
      if (inspect) this.sample(closest);
      else this.selectReading(closest);
    } else if (q.kind === 'step') this.seek(stops[1 + Math.round(fraction * 7)]);
    else this.seek(duration * fraction);
  }

  activate(q: Target, x?: number) {
    const { model, state } = this;
    this.tooltip.hidden = true;
    switch (q.kind) {
      case 'reset':
        this.seek(stops[0]);
        break;
      case 'toggle':
        this.toggle();
        break;
      case 'menu':
        this.menu();
        break;
      case 'fact':
        if (typeof q.value === 'number') this.fact(q.value);
        break;
      case 'port': {
        if (!Array.isArray(q.value)) return;
        const [ch, j] = q.value;
        const port = this.drawing.ports[ch][j];
        if (port.fact) this.fact(port.fact.index);
        else
          this.sample(
            state.wide ? model.samples.length - 1 : state.idx,
            { ch, key: port.key, value: '无记录', explain: port.missing },
            state.wide ? model.deployment.ended : state.now,
          );
        break;
      }
      case 'hub':
      case 'tab':
        if (typeof q.value === 'number') this.selectChannel(q.value);
        break;
      case 'step':
        if (x != null) this.scrub(q, x);
        else this.seek(stops[state.stage >= 8 ? 1 : state.stage + 1]);
        break;
      case 'scrub':
        if (x != null) this.scrub(q, x);
        else this.seek(this.ui.t >= duration ? 0 : Math.min(duration, this.ui.t + 1));
        break;
      case 'samples':
        if (x != null) this.scrub(q, x, true);
        else this.sample();
        break;
    }
  }

  shortcut(key: string) {
    if (this.panel) return false;
    const { state } = this;
    switch (key) {
      case 'Escape':
        this.seek(stops[0]);
        break;
      case ' ':
      case 'k':
        this.toggle();
        break;
      case 'Enter':
        this.sample();
        break;
      case 'Home':
        this.seek(0);
        break;
      case 'End':
        this.seek(duration);
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        this.selectReading((state.intro ? -1 : state.idx) + (key === 'ArrowLeft' ? -1 : 1));
        break;
      case 'm':
        this.menu();
        break;
      case '=':
      case '+':
      case '-':
        this.zoom(key === '-' ? 0.86 : 1.16, this.size.w / 2, this.size.top + this.size.gh / 2);
        break;
      default:
        if (!/^[1-6]$/.test(key)) return false;
        this.selectChannel(Number(key) - 1);
    }
    return true;
  }

  pan(dx: number, dy: number) {
    const {
      ui,
      drawing: { cam },
      size,
    } = this;
    ui.paused = true;
    ui.hot = -1;
    const move = (mid: number, prev: number, distance: number, extent: number, world: number) => {
      const lo = (mid - world * 1.12) * ui.zoom + prev,
        hi = (mid + world * 0.12) * ui.zoom + prev;
      return clamp(prev + (((distance * ui.zoom) / cam.scale) * world) / extent, lo, hi);
    };
    ui.shift = [move(cam.x, ui.shift[0], dx, size.gw, 1000), move(cam.y, ui.shift[1], dy, size.gh, 780)];
    this.draw();
  }

  zoom(factor: number, x: number, y: number) {
    const { ui, size } = this;
    const old = ui.zoom;
    ui.zoom = clamp(old * factor, 0.58, 2.85);
    const k = ui.zoom / old;
    ui.shift = [ui.shift[0] * k, ui.shift[1] * k];
    this.pan(((x - size.w / 2) * (1 - k)) / k, ((y - size.gh / 2 - size.top) * (1 - k)) / k);
  }
}
