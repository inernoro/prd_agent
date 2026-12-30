import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { view, type Camera } from './geometry';
import { attachGestures, panField } from './gestures';
import { clamp, ease, layout, mix, paint, readPalette, type Layout, type Paint, type Target } from './ink';
import { drawNetwork } from './network';
import { liveMeters } from './liveMeters';
import { describe, type Feed } from './liveData';
import {
  lanes,
  liveScene,
  newEvents,
  routeFor,
  sameRun,
  stopped,
  type LiveScene,
  type FieldReading,
  type PointName,
  type LiveEvent,
} from './signalField';

export type Selection = { node: PointName; evidence?: FieldReading };
export type Overlay = { targets: Target[]; layout: Layout; active: number; manual: boolean; focus: number | null };
const sourceNames = ['MAP', 'CDS', 'HTTP', 'STATE', 'VOC'];

// 动画只决定镜头看向哪里。标题、时间、读数与自愈回执始终使用同一份最新摘要。
export class LiveCanvas {
  private feed: Feed;
  private observed = performance.now();
  private scene: LiveScene;
  private size!: Layout;
  private readonly ctx: CanvasRenderingContext2D;
  private palette;
  private readonly abort = new AbortController();
  private observer: ResizeObserver;
  private theme: MutationObserver;
  private raf = 0;
  private last = 0;
  private geometryKey = '';
  private pending: number[] = [];
  private fresh = new Set<number>();
  private changedAt = -Infinity;
  private focus: number | null = null;
  private started = 0;
  private from = view[0];
  private position = view[0];
  private manual = false;
  private reduce = reducedSurfaceMotion();
  readonly ui = { paused: true, zoom: 1, shift: [0, 0] as [number, number] };
  ink!: Paint;
  drawing!: { hits: [number, number, number][]; cam: Camera };
  private selection: Selection | null = null;
  get state() {
    return { inGap: this.scene.quiet };
  }

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly tooltip: HTMLDivElement,
    feed: Feed,
    private overlay: (o: Overlay) => void,
    private inspect: (o: Selection | null) => void,
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('浏览器无法绘制感知网络');
    this.ctx = ctx;
    this.feed = feed;
    this.scene = liveScene(feed);
    this.palette = readPalette(canvas);
    const { signal } = this.abort;
    this.resize();
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(canvas);
    this.theme = new MutationObserver(() => {
      this.palette = readPalette(canvas);
      this.refresh();
    });
    this.theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    attachGestures(this, signal);
    document.addEventListener('visibilitychange', this.visibility, { signal });
    window.addEventListener('cds-motion-preference', this.motionPreference, { signal });
    window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', this.motionPreference, { signal });
    void document.fonts.ready.then(() => {
      if (!signal.aborted) this.refresh();
    });
  }
  destroy() {
    this.abort.abort();
    this.observer.disconnect();
    this.theme.disconnect();
    cancelAnimationFrame(this.raf);
  }
  private visibility = () => {
    if (document.hidden) {
      this.clearMotion();
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.tooltip.hidden = true;
    } else this.refresh();
  };
  private motionPreference = () => {
    this.reduce = reducedSurfaceMotion();
    this.clearMotion();
    this.refresh();
  };
  private resize = () => {
    const w = this.canvas.clientWidth,
      h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.size = layout(w, h, true);
    const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(9_000_000 / (w * h)));
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(this.canvas.width / this.size.w, 0, 0, this.canvas.height / this.size.h, 0, 0);
    this.refresh();
  };
  private moveTo(ch: number | null) {
    this.from = this.position;
    this.focus = ch;
    this.started = performance.now();
  }
  private clearMotion() {
    this.pending = [];
    this.fresh.clear();
    this.changedAt = -Infinity;
    if (!this.manual) this.moveTo(null);
  }
  update(next: Feed) {
    const prior = this.feed;
    if (prior === next) return;
    const changes = newEvents(prior, next);
    const restarted = !sameRun(prior.data, next.data);
    this.feed = next;
    this.observed = performance.now();
    this.scene = liveScene(next);
    if (changes.length || restarted || stopped(next)) this.tooltip.hidden = true;
    if (restarted || stopped(next)) {
      this.clearMotion();
      if (restarted) this.reset();
    } else if (changes.length && !document.hidden && !this.reduce && !this.manual) {
      const incoming = changes.flatMap(routeFor).filter((ch) => this.scene.traced[ch]);
      for (const ch of incoming) this.fresh.add(ch);
      // 一轮多条日志可以同时命中同一触手。合并相邻焦点，限制积压，新预警优先。
      const urgent = changes.some((e) => e.kind === 'warning' || e.kind === 'restored');
      if (urgent) {
        this.pending = [];
        // 目录与预警同批抵达时直接展示判断，再跟随处置。
        const risk = incoming.indexOf(4);
        if (risk > 0) incoming.splice(0, risk);
      }
      this.pending = [...new Set([...this.pending, ...incoming])].filter((ch) => urgent || ch !== this.focus).slice(-4);
      if (urgent || this.focus == null) this.moveTo(this.pending.shift() ?? null);
      this.changedAt = this.observed;
    }
    this.refresh();
  }

  private tick = (now: number) => {
    this.raf = 0;
    if (document.hidden || this.abort.signal.aborted || !this.size) return;
    // 概览仅保留轻微视差。静态偏好和断流时只在倒计时或数据更新时重绘。
    if (now - this.last >= (this.reduce || this.scene.quiet ? 500 : 1000 / 40)) this.draw(now);
    if (!this.scene.quiet && (!this.reduce || this.feed.data.next)) this.raf = requestAnimationFrame(this.tick);
  };
  private refresh() {
    if (!this.size || document.hidden || this.abort.signal.aborted) return;
    this.draw(performance.now());
    if (!this.raf && !this.scene.quiet) this.raf = requestAnimationFrame(this.tick);
  }
  private draw(now: number) {
    this.last = now;
    const scene = this.scene,
      { quiet, traced, ports, channels } = scene;
    const fixed = this.reduce || quiet;
    if (!this.manual && this.focus != null && now - this.started > 2700) {
      this.moveTo(this.pending.shift() ?? null);
      if (this.focus == null) this.fresh.clear();
    }
    if (now - this.changedAt > 10_800) this.fresh.clear();
    const focus = this.focus;
    const wave = fixed ? 0 : now / 1000;
    const to = view[focus == null ? 0 : focus + 1];
    const mixBy = fixed ? 1 : ease((now - this.started) / 1010);
    this.position = to.map((v, j) => mix(this.from[j], v, mixBy));
    const [scale, x, y, az, el] = this.position;
    const { zoom, shift } = this.ui;
    const drift = this.manual || fixed ? 0 : Math.sin(wave * 0.86);
    const cam = {
      scale: scale * zoom,
      x: x - shift[0] / zoom + drift * 3,
      y: y - shift[1] / zoom,
      az: az + drift * 0.014,
      el,
    };
    const lastCh = scene.samples.at(-1);
    const latest = lastCh ? routeFor(lastCh).at(-1) : undefined;
    const active = focus ?? (latest != null && traced[latest] ? latest : traced[4] ? 4 : 0);
    const strength = traced.map((on, k) =>
      !on ? 0 : focus === k ? 0.98 : focus == null && k === active ? 0.75 : this.fresh.has(k) ? 0.32 : 0,
    );
    const palette = quiet
      ? {
          ...this.palette,
          cl: this.palette.cl.map(() => this.palette.mute),
          text: this.palette.text.map(() => this.palette.mute),
          active: this.palette.active.map(() => this.palette.mute),
        }
      : this.palette;
    const P = (this.ink = paint(this.ctx, this.size, document.documentElement.dataset.theme === 'dark', palette));
    const L = P.L;
    P.rect(0, 0, L.w, L.h, P.bg);
    const fields = ports.map((ps, ch) =>
      ps.map((p) => ({ ...p, on: p.on && !quiet, label: focus === ch ? p.value : p.key })),
    );
    this.drawing = drawNetwork(P, scene, {
      ports: fields,
      channels,
      rear: sourceNames,
      cam,
      idx: scene.samples.length - 1,
      signal: scene.facts.length,
      inGap: quiet,
      wide: focus == null,
      isWide: focus == null,
      pulseTime: wave,
      traced,
      strength,
      activeIndex: active,
      reduce: fixed,
      fresh: this.fresh,
    });
    const { data: s, ageMs } = this.feed;
    const remaining = Math.max(0, Math.ceil(((s.next?.at ?? 0) - s.asOf - ageMs - (now - this.observed)) / 1000));
    liveMeters(P, scene, this.feed, cam, focus, active, wave, this.manual, remaining, this.fresh.size > 0);
    const key = [L.w, L.h, active, this.manual, focus].join('/');
    if (this.geometryKey !== key) {
      this.geometryKey = key;
      this.overlay({
        layout: L,
        active,
        focus,
        manual: this.manual,
        targets: P.targets.filter((t) => t.kind === 'tab' || t.kind === 'source'),
      });
    }
  }

  factLabel(index: number) {
    const entry = this.scene.facts[index]?.reading;
    if (!entry) return '';
    return entry.key + ' · ' + entry.value;
  }
  fact(index: number) {
    const item = this.scene.facts[index]?.reading;
    if (item) this.select(item.node, item);
  }
  private event(e?: LiveEvent) {
    if (!e) return;
    const node = e.kind === 'ready' ? 'ready' : lanes[routeFor(e).at(-1) ?? 0];
    this.select(node, { key: e.kind, node, value: describe(e), at: e.at, on: true });
  }
  activate(t: Target) {
    const q = t.value;
    if (t.kind === 'port' && Array.isArray(q)) {
      const item = this.scene.ports[q[0]][q[1]];
      this.select(item.node, item);
    } else if (t.kind === 'reset') this.reset();
    else if (typeof q === 'number') {
      if (t.kind === 'event') this.event(this.feed.data.events.find((e) => e.id === q));
      else if (t.kind === 'source') this.select(q ? 'customer' : 'ready');
      else if (t.kind === 'hub' || t.kind === 'tab') this.select(lanes[q]);
    }
  }
  // 首次定位只聚焦。再次选择或点图上节点才展开证据，避免遮住刚点亮的分支。
  pin(node: PointName) {
    const ch = lanes.findIndex((k) => k === node);
    if (ch < 0 || (this.manual && ch === this.focus)) {
      this.select(node);
      return;
    }
    this.manual = true;
    this.clearMotion();
    this.selection = null;
    this.inspect(null);
    this.tooltip.hidden = true;
    this.ui.zoom = 1;
    this.ui.shift = [0, 0];
    this.moveTo(ch);
    this.refresh();
  }
  select(node: PointName, evidence?: FieldReading) {
    this.clearMotion();
    if (this.selection?.node === node && !evidence) {
      this.reset();
      return;
    }
    this.ui.zoom = 1;
    this.ui.shift = [0, 0];
    this.manual = true;
    const ch = lanes.findIndex((k) => k === node);
    this.moveTo(ch < 0 ? null : ch);
    this.selection = { node, evidence };
    this.tooltip.hidden = true;
    this.inspect(this.selection);
    this.refresh();
  }
  toggle() {
    this.reset();
  }
  reset() {
    this.manual = false;
    this.ui.zoom = 1;
    this.ui.shift = [0, 0];
    this.clearMotion();
    this.selection = null;
    this.inspect(null);
    this.refresh();
  }
  pan(dx: number, dy: number) {
    this.manual = true;
    this.clearMotion();
    panField(this.ui, this.drawing.cam, this.size, dx, dy);
    this.refresh();
  }
  zoom(factor: number, x: number, y: number) {
    const old = this.ui.zoom;
    this.ui.zoom = clamp(old * factor, 0.58, 2.85);
    const k = this.ui.zoom / old;
    this.ui.shift = [this.ui.shift[0] * k, this.ui.shift[1] * k];
    this.pan(((x - this.size.w / 2) * (1 - k)) / k, ((y - this.size.gh / 2) * (1 - k)) / k);
  }
}
