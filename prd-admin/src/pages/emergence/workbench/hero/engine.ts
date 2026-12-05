/**
 * 首页主视觉的舞台：一块画布、一个循环。
 * - 自动降分辨率：隔一阵量一次画一帧要多久，超出预算就把渲染倍率往下调，富余了再升回去；
 * - 页面切走、舞台滚出视口就停；
 * - dispose 时取消循环、解绑监听、释放显卡资源并主动丢掉上下文。
 * 着色器是手写的，ogl 只负责程序、缓冲和纹理。
 */
import { Renderer } from 'ogl';
import type { Fx, Layout, Signals } from './types';

export interface Stage { renderer: Renderer; gl: Renderer['gl']; canvas: HTMLCanvasElement; pixelRatio(): number }

export interface RunOptions {
  canvas: HTMLCanvasElement; create(stage: Stage): Fx;
  /** 只画一张，状态变了再画一张，没有循环 */
  still: boolean;
  layout(): Layout; signals(dt: number, time: number): Signals;
  onFirstFrame?(): void;
  /** 显卡把画布收回去了 */
  onLost?(): void;
  /** 从哪一刻开始：第一帧就有句子露出来 */
  startAt?: number;
  /** 烤小版本时固定按这个倍率画 */
  fixedDpr?: number;
}

export class Runner {
  fx: Fx; stage: Stage;
  private raf = 0; private last = 0; private time = 0; private dead = false; private visible = true; private dirty = true; private first = true;
  private scale = 1; private bornAt = 0; private nextAt = 0; private samples: number[] = []; private pixel = new Uint8Array(4);
  private io?: IntersectionObserver;
  constructor(private o: RunOptions) {
    const renderer = new Renderer({ canvas: o.canvas, alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance', dpr: 1 });
    this.stage = { renderer, gl: renderer.gl, canvas: o.canvas, pixelRatio: () => renderer.dpr };
    this.fx = o.create(this.stage);
    this.time = o.startAt ?? 0;
    document.addEventListener('visibilitychange', this.onVis);
    o.canvas.addEventListener('webglcontextlost', this.onLost);
    if ('IntersectionObserver' in window) { this.io = new IntersectionObserver(es => { this.visible = es[0].isIntersecting; this.kick(); }); this.io.observe(o.canvas); }
    this.kick();
  }
  private onVis = () => this.kick();
  private onLost = (e: Event) => { e.preventDefault(); this.dead = true; cancelAnimationFrame(this.raf); this.o.onLost?.(); };
  /** 状态变了（改了尺寸、点了按钮），静帧模式下重画一张 */
  invalidate() { this.dirty = true; if (this.o.still) this.kick(); }
  private kick() { if (this.dead) return; cancelAnimationFrame(this.raf); this.last = 0; if (!document.hidden && this.visible) this.raf = requestAnimationFrame(this.tick); }
  private fit(layout: Layout) {
    /* 一律按 2 倍画，1 倍屏上由浏览器缩回去：细字和星体边缘靠这个才平滑。显卡吃不消时由下面的自动降倍率往回收 */
    const budget = Math.sqrt(5.2e6 / (layout.w * layout.h)), dpr = this.o.fixedDpr ?? Math.max(0.6, Math.min(2, Math.max(1.5, budget)) * this.scale), r = this.stage.renderer;   // 大屏上超采样封顶在五百万像素上下
    if (r.dpr !== dpr || r.width !== layout.w || r.height !== layout.h) { r.dpr = dpr; r.setSize(layout.w, layout.h); }
  }
  /** 画一帧。dt 是秒。 */
  render(dt: number) {
    const layout = this.o.layout();
    if (layout.w < 2 || layout.h < 2) return;
    this.fit(layout);
    if (!this.o.still) this.time += dt;
    this.fx.frame(this.o.signals(dt, this.time), layout);
    if (this.first) { this.first = false; this.o.onFirstFrame?.(); }
  }
  private tick = (now: number) => {
    if (this.dead) return;
    const dtMs = this.last ? now - this.last : 16.7; this.last = now;
    if (this.o.still) { if (this.dirty) { this.dirty = false; this.render(0); } return; }
    this.raf = requestAnimationFrame(this.tick);
    /* 自动降分辨率：直接量画一帧要多久。隔一阵挑连着的三帧，画完读回一个像素，逼显卡把这一帧真的画完再看表。
       不看帧间隔：屏幕本身是 30 赫兹、浏览器省电限帧时，间隔长并不说明显卡慢 */
    const timing = this.due(now), t0 = timing ? performance.now() : 0;
    this.render(Math.min(0.05, dtMs / 1000));
    if (timing) { const gl = this.stage.gl; gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.pixel); this.measured(performance.now() - t0, now); }
  };
  /** 这一帧要不要量。开头一秒多在编译着色器、上传纹理，不拿它下结论 */
  private due(now: number) { if (!this.bornAt) this.bornAt = now; if (!this.nextAt) this.nextAt = this.bornAt + 1300; return now >= this.nextAt; }
  private measured(ms: number, now: number) {
    this.samples.push(ms);
    if (this.samples.length < 3) return;
    const cost = this.samples.sort((a, b) => a - b)[1]; this.samples.length = 0;
    /* 预算按 60 帧的 16.7 毫秒留一半余量 */
    if (cost > 11 && this.scale > 0.3) { this.scale = Math.max(0.3, this.scale * Math.max(0.6, Math.sqrt(8.5 / cost))); this.nextAt = now + 900; }
    else if (cost < 4.5 && this.scale < 1) { this.scale = Math.min(1, this.scale * Math.min(1.3, Math.sqrt(7 / cost))); this.nextAt = now + 2500; }
    else this.nextAt = now + 4000;
  }
  dispose() {
    this.dead = true; cancelAnimationFrame(this.raf);
    document.removeEventListener('visibilitychange', this.onVis);
    this.o.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.io?.disconnect();
    this.fx.dispose();
    this.stage.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/* 着色器共用片段 */
export const GLSL_COMMON = /* glsl */ `
precision highp float;
uniform vec2 uSize;      // 舞台 CSS 尺寸
uniform float uDpr;
uniform float uTime;
uniform vec3 uCore;      // 核心 x、y、按钮半径（CSS 像素，y 向下）
uniform float uField;
uniform vec4 uQuietA;    // 两块安静区 x0 y0 x1 y1
uniform vec4 uQuietB;
uniform float uIntro, uNear, uTyping, uPress, uLaunch, uIcon;
uniform vec3 uPointer;   // x、y、有没有
uniform float uFed;      // 放进了材料
const vec3 BG = vec3(0.0824, 0.0510, 0.0588);   // 页面夜色的 --bg-base
const vec3 GOLD = vec3(1.0, 0.765, 0.361);
const vec3 CREAM = vec3(1.0, 0.953, 0.886);
const vec3 CORAL = vec3(1.0, 0.478, 0.404);
const vec3 ROSE = vec3(1.0, 0.553, 0.604);
const vec3 WINE = vec3(0.42, 0.105, 0.20);
const vec3 TEAL = vec3(0.373, 0.863, 0.753);
float hash11(float p){ p = fract(p * .1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash21(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float sdBox(vec2 p, vec4 b){ vec2 c = (b.xy + b.zw) * .5, h = (b.zw - b.xy) * .5; vec2 d = abs(p - c) - h; return length(max(d, 0.)) + min(max(d.x, d.y), 0.); }
/* 离文字和卡片越近越淡 */
float quiet(vec2 p, float feather){
  float edge = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  return mix(smoothstep(0., feather, sdBox(p, uQuietA)) * smoothstep(0., feather, sdBox(p, uQuietB)) * smoothstep(-4., feather * .9, edge), 1., uIcon);
}
`;
export const GLSL_FRAG_HEAD = /* glsl */ `
/* 片元里的舞台坐标：CSS 像素，y 向下 */
vec2 stagePx(){ return vec2(gl_FragCoord.x, uSize.y * uDpr - gl_FragCoord.y) / uDpr; }
/* 暗部渐变在 8 位下会起条纹，出片前加一点颗粒 */
vec3 grain(vec3 c){ float n = hash21(gl_FragCoord.xy + fract(uTime) * 61.); return c + (n - .5) * (1.6 / 255.); }
`;

/* 温度到颜色：酒红、珊瑚、橙、金、淡金、近白 */
export const GLSL_HEAT = /* glsl */ `
vec3 heat(float t){
  vec3 c = mix(vec3(.20, .035, .08), vec3(.78, .20, .22), smoothstep(.0, .34, t));
  c = mix(c, vec3(1., .47, .26), smoothstep(.28, .56, t));
  c = mix(c, GOLD, smoothstep(.5, .78, t));
  c = mix(c, vec3(1., .90, .63), smoothstep(.74, .98, t));
  return mix(c, vec3(1., .975, .90), smoothstep(.98, 1.25, t));
}
`;
/* 三维的值噪声和两档分形噪声 */
export const GLSL_NOISE = /* glsl */ `
float h1(float n){ return fract(sin(n) * 43758.5453123); }
float n3(vec3 p){
  vec3 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  float n = dot(i, vec3(1., 57., 113.));
  return mix(mix(mix(h1(n), h1(n + 1.), f.x), mix(h1(n + 57.), h1(n + 58.), f.x), f.y),
             mix(mix(h1(n + 113.), h1(n + 114.), f.x), mix(h1(n + 170.), h1(n + 171.), f.x), f.y), f.z);
}
float fbm3(vec3 p){ float a = .5, s = 0.; for (int i = 0; i < 5; i++){ s += a * n3(p); p = p * 2.03 + vec3(7.1, 3.3, 5.7); a *= .5; } return s; }
float fbm2(vec3 p){ float a = .5, s = 0.; for (int i = 0; i < 3; i++){ s += a * n3(p); p = p * 2.07 + vec3(1.7, 9.2, 4.1); a *= .5; } return s; }
`;
/**
 * 那颗星：对流的表面、边缘压暗、贴着边的一圈细日冕。要先带上 GLSL_NOISE 和 GLSL_HEAT。
 * q 是相对圆心、以星半径为 1 的坐标（y 向下）。
 */
export const GLSL_STAR = /* glsl */ `
vec3 starBody(vec2 q, float turn, float t, float lit){
  float rad = length(q), mu = sqrt(max(0., 1. - rad * rad));
  vec3 n = vec3(q.x, -q.y, mu);
  float ca = cos(turn), sa = sin(turn);
  vec3 s = vec3(n.x * ca + n.z * sa, n.y, -n.x * sa + n.z * ca);
  s = vec3(s.x, s.y * .94 - s.z * .34, s.y * .34 + s.z * .94);
  float warp = fbm2(s * 1.8 + vec3(0., t, 0.));
  /* 大的对流团块上面叠一层细的米粒组织 */
  float cells = fbm3(s * 3.2 + warp * 1.5 + vec3(t * .6, 0., -t));
  float gran = fbm2(s * 14. + warp * 2. + vec3(0., 0., t * 3.));
  /* 正中留一块平静的亮面，字压在上面看得清 */
  float calm = smoothstep(.86, .25, rad);
  /* 再叠一层很慢很大的明暗起伏，星面才不平 */
  float swell = fbm2(s * 1.05 + vec3(t * .5, t * .3, 0.));
  float pat = ((cells - .47) * .62 + (gran - .5) * .20 + (swell - .5) * .26) * mix(1., .42, calm);
  /* 边缘压暗：从金一路平滑地退到橙红，不留一圈硬线 */
  float limb = pow(mu, .9);
  float T = mix(.50, 1.12, limb) + pat * mix(.55, .5, mu) * smoothstep(0., .25, mu) + .05 * dot(n.xy, vec2(-.55, .62)) + lit;
  return heat(T);
}
/* 贴着边缘的短日冕：一根根很细，长短不一，有的地方几乎没有。不是一圈放射的光芒 */
/* 星体边上那一圈：颜色和星面的边缘接得上（橙红），往外很快淡掉。星体就是靠它融进日冕的，没有白边 */
vec3 limbGlow(vec2 q){ float d = max(length(q) - 1., 0.); return vec3(1., .47, .26) * exp(-d * 9.) * .96 + vec3(1., .62, .38) * exp(-d * 3.2) * .14; }
/* 细丝的颜色：根上是和边缘一样的橙红，往外变成暖白，再远退成珊瑚色 */
vec3 coronaTint(float d){ vec3 c = mix(vec3(1., .58, .32), vec3(1., .92, .76), smoothstep(0., .12, d)); return mix(c, vec3(1., .58, .40), smoothstep(.2, .8, d)); }
/* 画星体时用的边：两三个像素宽的平滑过渡 */
float starEdge(float rad, float px){ return 1. - smoothstep(1. - 1.6 * px, 1. + .9 * px, rad); }
float coronaShort(vec2 q, float t, float reach){
  float rad = length(q), d = max(rad - 1., 0.), ang = atan(q.y, q.x);
  vec3 cyl = vec3(cos(ang), sin(ang), 0.);
  float hair = n3(cyl * 38. + vec3(0., 0., d * 1.4 - t * 2.));
  float hair2 = n3(cyl * 97. + vec3(5., 0., d * 2.6 - t * 3.));
  float lobes = fbm2(cyl * 1.15 + vec3(0., 0., t * .22));
  float len = (.035 + .34 * pow(max(lobes - .28, 0.) * 1.6, 2.2)) * reach;
  float striae = .30 + .55 * hair + .42 * hair2;
  return exp(-d / len) * (.22 + .95 * striae * striae) * (.45 + 1.0 * lobes);
}
`;
export const FULLSCREEN_VERT = 'attribute vec2 position; void main(){ gl_Position = vec4(position, 0., 1.); }';

export type Uniforms = Record<string, { value: unknown }>;
export const commonUniforms = (): Uniforms => ({
  uSize: { value: [1, 1] }, uDpr: { value: 1 }, uTime: { value: 0 }, uCore: { value: [0, 0, 1] }, uField: { value: 1 },
  uQuietA: { value: [0, 0, 0, 0] }, uQuietB: { value: [0, 0, 0, 0] }, uIntro: { value: 0 }, uNear: { value: 0 }, uTyping: { value: 0 },
  uPress: { value: 0 }, uLaunch: { value: 0 }, uIcon: { value: 0 }, uPointer: { value: [0, 0, 0] }, uFed: { value: 0 },
});
export function applyCommon(u: Uniforms, s: Signals, l: Layout, dpr: number) {
  u.uSize.value = [l.w, l.h]; u.uDpr.value = dpr; u.uTime.value = s.time; u.uCore.value = [l.core.x, l.core.y, l.core.r]; u.uField.value = l.field;
  const [a, b] = l.quiet; u.uQuietA.value = [a.x0, a.y0, a.x1, a.y1]; u.uQuietB.value = [b.x0, b.y0, b.x1, b.y1];
  u.uIntro.value = s.intro; u.uNear.value = s.near; u.uTyping.value = s.typing; u.uPress.value = s.press; u.uLaunch.value = s.launch; u.uIcon.value = l.icon ? 1 : 0;
  u.uPointer.value = [s.pointer.x, s.pointer.y, s.pointer.on]; u.uFed.value = s.fed;
}
