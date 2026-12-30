import type { Layout } from './types';

/** 星轨只取最新一段，业务和输入框始终保留完整草稿。 */
export const LIMIT = 40;
export const inkCaption = (value: string) => [...value.replace(/\s+/g, ' ').trim()].slice(-LIMIT);
export type Letter = { ch: string; born: number };
export function editInk(previous: Letter[], value: string, now: number, still: boolean) {
  const next = inkCaption(value);
  let same = 0, suffix = 0;
  while (same < next.length && next[same] === previous[same]?.ch) same++;
  if (next.length === same && previous.length === same) return;
  while (suffix < Math.min(next.length, previous.length) - same &&
    next[next.length - suffix - 1] === previous[previous.length - suffix - 1].ch) suffix++;
  // 长句输入窗口滚动时，沿用剩余字的时间，不把整句话再飞一次。
  let shifted = 0;
  if (previous.length === LIMIT && next.length === LIMIT && !suffix) {
    for (let offset = 1; offset <= LIMIT / 2; offset++) {
      if (previous.slice(offset).every((letter, i) => letter.ch === next[i])) {
        shifted = offset; same = LIMIT - offset; break;
      }
    }
  }
  const added = next.length - same - suffix;
  // 一次选词是一个整体，不能让后面的字先追上来。
  const letters = next.map((ch, i) => {
    if (i < same) return previous[i + shifted];
    if (i >= next.length - suffix) return previous[previous.length - next.length + i];
    return { ch, born: still ? now - 1 : now };
  });
  return { letters, added };
}

/** 起点跟着编辑器，终点贴着星体。手机要从标题外侧绕过。 */
export function inkPath(l: Layout, length: number) {
  const { source, core, phone, w } = l;
  const r = core.r * .9;
  const side = phone ? 1 : -1;
  const dx = core.x + side * r * .68, dy = core.y + r * .735;
  const space = Math.min(core.x - l.quiet[0].x1, w - core.x);
  const width = Math.max(60, phone ? w - 88 : Math.min(5.25 * r, 1.76 * (space - 24)));
  const gap = phone ? Math.min(r * 2.48, l.quiet[0].y0 - core.y - 36) : Math.min(r * 1.84, (l.quiet[1].y0 - core.y) * .68);
  const em = Math.max(phone ? 15 : 17, Math.min(phone ? 19 : 28, r * (phone ? .47 : .295), width / Math.max(1, length)));
  const controls = phone
    ? [w, source.y - 18, w + 5, dy + r * .1]
    : [source.x + (dx - source.x) * .34, source.y - r * .22, dx - r * 1.33, dy + r * .95];
  return { controls, ends: [source.x, source.y, dx, dy], width, em, gap };
}

/** 共用同一条三次曲线，字迹与光流都经过编辑器边沿。 */
export const INK_PATH = /* glsl */ `
uniform vec4 uEnds, uControls;
uniform vec4 uInk;     // 编辑器联动强度、光脉冲年龄、星轨字宽、可用宽度
uniform vec4 uTyped;   // 文本长度、文字显隐、手机、静止
uniform float uGap;
float inkSlope(){ return -.16 + .018 * sin(uTime * .65) * (1. - uTyped.w); }
float inkHeight(float dx){ return uGap + dx * (inkSlope() - dx * .1 / uInk.w); }
float inkMask(vec2 p){
  vec2 d = p - uCore.xy;
  float halfWidth = min(uTyped.x * uInk.z, uInk.w) * .5;
  float distanceToText = max(abs(d.x) - halfWidth, abs(d.y - inkHeight(d.x)) - .55 * uInk.z);
  return uTyped.y * (1. - smoothstep(0.,uInk.z,distanceToText));
}
vec2 traceAt(float t) {
  float a = 1. - t;
  return a*a*a*uEnds.xy + 3.*a*t*(a*uControls.xy + t*uControls.zw) + t*t*t*uEnds.zw;
}
float inkRise(float age){ return smoothstep(0., .78, age); }
`;

/** 空闲时星球送来一缕光，编辑时沿同一条路径将新词送回。 */
export const INK_VERT = /* glsl */ `
attribute vec4 seed;
uniform float uReturn;
varying vec4 vInk;
void main() {
  float t = seed.x, kind = seed.w, motion = 1. - uTyped.w;
  float dust = step(1.5, kind), strand = step(.5, kind);
  if (dust > .5 && kind < 2.5) t = fract(t + uTime * motion * (.22 + seed.z * .29 + uPress * .38));
  float wide = sin(3.14159 * t);
  vec2 delta = traceAt(t + .003) - traceAt(t - .003);
  vec2 normal = normalize(vec2(-delta.y,delta.x) + .00001);
  float phase = 8. * t - 2.4 * uTime * motion;
  float curl = sin(phase) * 6.2 + sin(phase * .51) * 3.;
  float bias = mix(curl, -curl * 1.42, strand);
  bias += dust * ((seed.y - .5) * 56. * seed.z + 5. * sin(phase * 1.5 + seed.y * 5.));
  vec2 center = traceAt(t) + normal * bias * wide * mix(1., .53, uTyped.z);
  float wave = inkRise(uInk.y);
  wave = mix(wave, 1. - wave, uReturn);
  float pulse = (1. - smoothstep(.67,1.12,uInk.y)) * exp(-abs(wave - t) * 13.) * motion;
  float live = uInk.x * (1. - smoothstep(0., .31, uLaunch));
  float energy = .42 + .12 * uTyped.y + pulse * 1.45 + uPress * 1.3;
  float sparkle = .5 + .5 * sin(seed.y * 43. + t * 15. + uTime * motion * 4.);
  float size = mix(3.6, 2.1, strand), power = mix(.42, .20, strand);
  if (dust > .5) {
    size = 1.6 + seed.z * seed.z * 6.2;
    power = sparkle * (.18 + 1.22 * seed.y) * wide;
  }
  if (kind > 2.5) {
    center = mix(uEnds.xy, uEnds.zw, seed.x);
    size = (seed.x > .5 ? 90. : 52.) * (1. + pulse * .18);
    power = .95;
  }
  if (kind > 3.5) {
    center = traceAt(wave);
    size = mix(15., 48., seed.x);
    power = (1. - smoothstep(.7,1.,uInk.y)) * motion;
  }
  power *= 1. - .98 * inkMask(center);
  vInk = vec4(mix(CORAL,GOLD,.35 + .65 * sparkle), power * live * energy);
  gl_PointSize = size * uDpr;
  vec2 p = center / uSize * 2. - 1.;
  gl_Position = vec4(p.x, -p.y, 0., 1.);
}`;

export const INK_FRAG = /* glsl */ `
precision highp float;
varying vec4 vInk;
void main(){
  vec2 d = gl_PointCoord - .5;
  float r = length(d) * 2.;
  float k = pow(max(0., 1. - r), 3.);
  gl_FragColor = vec4((vInk.rgb + vec3(.45,.43,.38) * k) * vInk.a * k, 1.);
}`;
