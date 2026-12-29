/**
 * 落句：一条字的河。材料里的原文一句接一句从输入框边上出来，贴着一张斜盘绕着核转，一圈比一圈小，
 * 转到最里面，字散成光尘落进核里。它讲的是：你放进来的每一句话，都在往同一个地方落。
 *
 * 所有字都在同一条螺旋上，位置只由「在河里走了多远」决定：
 * - 外圈的字大、慢、近，是完整的一句；越往里越小；
 * - 盘是斜着看的，所以沿画面上的弧长匀速走，字距才处处一样；
 * - 字的大小跟着那一点的流速走，字距就自然跟着缩；到了最里面流速猛增，字被拉开，散成一个个光点。
 * 盘前面的字朝着我们，盘后面另排一份同样朝着我们的，只是虚一点、暗一点。
 * 字是页面字体画进一张图集的，一个字一个实例，位置全在顶点着色器里按时间算。
 * 句子由外面给（lines.ts），这里一个字都不自带。
 */
import { Geometry, Mesh, Program, Texture, Triangle } from 'ogl';
import { applyCommon, commonUniforms, FULLSCREEN_VERT, GLSL_COMMON, GLSL_FRAG_HEAD, GLSL_NOISE, GLSL_STAR, type Stage } from './engine';
import type { RiverLine } from './lines';
import type { Fx } from './types';
import { editInk, inkPath, INK_FRAG, INK_PATH, INK_VERT, LIMIT as TYPED, type Letter } from './ink';

const CELL = 96, EM = 66;
/** 字的图集：红通道是清楚的字，绿通道是同一个字的虚影，用来做景深 */
class Atlas {
  /* 一格 96 像素、字 66 像素：画面上最大的字按 2 倍画也只有四十几像素，纹理总是往小里取，笔画不会断。
     装得下 441 个字：两批句子加上正在打的，换批时不会互相顶掉 */
  readonly side = 2048; readonly cell = CELL; readonly cols = Math.floor(2048 / CELL); readonly px = EM;
  readonly canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D; private map = new Map<string, { col: number; row: number; adv: number }>(); private next = 0;
  dirty = true;
  constructor(private font: string, private weight = 500) {
    this.canvas.width = this.canvas.height = this.side;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.fillStyle = 'rgb(0 0 0)'; this.ctx.fillRect(0, 0, this.side, this.side);
  }
  /** 再放这么多字会不会绕回开头 */
  full(more: number) { return this.next + more > this.cols * this.cols; }
  clear() { this.map.clear(); this.next = 0; }
  get(ch: string) {
    const hit = this.map.get(ch); if (hit) return hit;
    const i = this.next++ % (this.cols * this.cols), col = i % this.cols, row = Math.floor(i / this.cols), c = this.ctx, s = this.cell;
    c.save(); c.beginPath(); c.rect(col * s, row * s, s, s); c.clip();
    c.fillStyle = 'rgb(0 0 0)'; c.fillRect(col * s, row * s, s, s);
    c.globalCompositeOperation = 'lighter'; c.font = `${this.weight} ${this.px}px ${this.font}`; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
    const x = col * s + s / 2, y = row * s + s / 2 + this.px * 0.36;
    c.fillStyle = 'rgb(255 0 0)'; c.fillText(ch, x, y);
    const adv = Math.max(0.3, c.measureText(ch).width / this.px);   // 要在还原画笔之前量，之后字体就变回默认的了
    /* 虚影用阴影画：把字本身挪到画布外，只留下模糊的影子 */
    c.shadowColor = 'rgb(0 255 0)'; c.shadowBlur = 10.5; c.shadowOffsetX = 4096; c.fillText(ch, x - 4096, y);
    c.restore();
    const entry = { col, row, adv };
    this.map.set(ch, entry); this.dirty = true; return entry;
  }
}

/* PRE：句子在入口外面先藏多远。TYPED：正在打的最多放多少字。ROOM：两批句子、前后两面、远处那层加起来最多多少个字 */
const PRE = 0.03, ROOM = 1500;

/* 河的形状，字和光尘共用 */
const RIVER = /* glsl */ `
uniform vec4 uGeom;    // 字停在多大的圈（核半径的倍数）、从多大的圈进来（比前一项多出多少）、盘的倾斜余弦、盘在画面里的转角
uniform vec4 uPath;    // 出来时的角度、有字的那一段一共绕几圈、有字的那一段占全程多少、圈收得多匀（1 是每圈收一样多）
uniform vec3 uWarp;    // 斜盘上匀速走要用的修正
uniform vec4 uRun;     // 半径为 1 的一圈在画面上多少像素、盘正前方是第零点几圈、在前面慢多少、字散开的那一段一共几圈
uniform float uStarR;  // 星体在画面上的半径
uniform float uShrink; // 越往里字缩得多快（手机上缩得慢，最小也不低于 14 像素）
/* s：在河里走了多久。0 是刚从输入框边上出来，到 uPath.z 字开始散，到 1 落进核里。返回绕到第几圈。
   盘朝着我们的那半圈走得慢，绕到后面走得快：读得到的句子就总比读不到的多 */
float turnsAt(float s){
  float st = uPath.z, sg = s / st, e = clamp((s - st) / (1. - st), 0., 1.);
  float n = s <= st ? uPath.y * (sg + .15 * sg * sg) / 1.15 : uPath.y + (uRun.w - 2.2) * e + 2.2 * e * e * e;
  return n - uRun.z * (1. - e) / 6.2832 * sin(6.2832 * (n - uRun.y));
}
/* 第 n 圈上字散开了多少（0 还是完整的句子，1 落进核里） */
float looseAt(float n){ return clamp((n - uPath.y) / uRun.w, 0., 1.); }
/* 第 n 圈有多大 */
float rhoAt(float n){
  /* 有字的几圈差不多一圈收一样多，盘前面的几行上下间距才匀 */
  return n <= uPath.y ? uGeom.x + uGeom.y * pow(1. - n / uPath.y, uPath.w) : mix(uGeom.x, .9, pow(looseAt(n), 1.4));
}
/* 那里的字该多大（相对刚出来时） */
float scaleAt(float n, float rho){ return pow(rho / (uGeom.x + uGeom.y), uShrink) * (1. - .72 * looseAt(n)); }
/* 画面上的位置。front 大于零是盘朝着我们的那一半 */
vec2 riverPos(float n, float rho, out float front){
  float lam = uPath.x - 6.28318530718 * n;
  float th = lam + uWarp.x * sin(2. * lam) + uWarp.y * sin(4. * lam) + uWarp.z * sin(6. * lam);
  vec2 o = vec2(cos(th), sin(th));
  front = o.y;
  vec2 e = vec2(o.x, o.y * uGeom.z) * rho * (1. + front * .07);
  float cw = cos(uGeom.w), sw = sin(uGeom.w);
  return uCore.xy + vec2(e.x * cw - e.y * sw, e.x * sw + e.y * cw) * uStarR;
}
float quietBox(vec2 p, vec4 b, float feather){ return mix(smoothstep(0., feather, sdBox(p, b)), 1., uIcon); }
float quietEdge(vec2 p, float feather){ float edge = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y)); return mix(smoothstep(-4., feather, edge), 1., uIcon); }
`;

/* 星面、尘粒和光丝都用同一个投影。近端遮住星面，远端被星面挡住。 */
const INNER_ORBIT = /* glsl */ `
uniform float uBloom;
uniform float uGrowing;
float forming(){ return uGrowing * smoothstep(.43, .96, uLaunch); }
/* 星尘在标题上方渐隐，外侧保持完整的轨道。 */
float captionSpace(vec2 p){
  vec2 q = (p - uCore.xy) / uStarR;
  return 1. - forming() * smoothstep(.97, 1.58, q.y) * (1. - smoothstep(1.55, 3.5, abs(q.x)));
}
float unfold(){ return smoothstep(.12, .84, uBloom); }
float pulse(){ return exp(-pow(abs(uBloom - .235) * 10., 2.)) * min(1., uBloom * 16.); }
float orbitRadius(){ return mix(1.58, 1.42, smoothstep(.36, .50, uGeom.z)); }
float orbitStrength(){ return (1. - uIcon) * (1. - smoothstep(.0, .45, uLaunch) + forming()) * uIntro; }
float wave(float a, float r){
  return .085 * sin(2. * a + 1.7 * r - .14 * uTime) + .033 * cos(3. * a - 2.7 * r + .11 * uTime);
}
vec2 branchEnd(vec2 side){
  vec2 reach = min(vec2(2.6, 1.32) * uStarR, vec2(uField * .69, uCore.y * .53));
  return side * reach;
}
`;

const BODY = /* glsl */ `
${GLSL_COMMON}${GLSL_FRAG_HEAD}${GLSL_NOISE}${GLSL_STAR}
uniform vec4 uGeom;
uniform float uImpact;
uniform float uStarR;
uniform vec2 uTurn;   // 星体自转到哪了、表面流动到哪了
${INNER_ORBIT}
float flare(vec2 d){
  return 2. / (2. + dot(d,d)) + exp(-abs(d.x)*.32 - abs(d.y)*3.) + exp(-abs(d.y)*.42 - abs(d.x)*3.);
}
void main(){
  vec2 p = stagePx();
  float spread = unfold(), flash = pulse();
  float R = uStarR * (1. - .04 * uPress - .36 * spread + .08 * flash) * mix(.88, 1., uIntro);
  vec2 q = (p - uCore.xy) / R; float rad = length(q);
  float c = cos(-uGeom.w), s = sin(-uGeom.w);
  vec2 e = vec2(q.x * c - q.y * s, q.x * s + q.y * c);
  float rho = length(vec2(e.x, e.y / uGeom.z));
  float qz = quiet(p, 90.);
  vec3 col = BG;
  float open = 1. - smoothstep(.0, .5, uLaunch) * .6 + forming() * .52;
  float orbit = orbitStrength() * (1. - spread);
  /* 星野向输入区淡出，保留字和卡片的净空。 */
  if (qz > 0. && uIcon < .5) {
    vec2 grid = (p - uCore.xy) / 19.;
    vec2 pin = hash22(floor(grid));
    float dotLight = 1. - smoothstep(.0, .046, length(fract(grid) - pin));
    float mist = exp(-rho * rho * .083);
    col += qz * open * (mix(vec3(-.045, -.042, -.03), vec3(.13, .026, .006), mist)
        + mix(vec3(.34,.54,1.), CREAM, pin.x) * dotLight * pin.y * .54);
  }
  /* 盘面被核照亮：贴近核的地方有一层很薄的光，顺着盘的方向 */
  float plane = (exp(-max(rho - 1., 0.) * 1.1) * .30 + exp(-rho * rho * .05) * .05) * open * smoothstep(.95, 1.2, rad);
  col += mix(vec3(1., .78, .48), vec3(.80, .22, .27), smoothstep(.9, 3.6, rho)) * plane * qz * uIntro * mix(1., .5, uIcon);
  float lit = .10 * uNear + .22 * uPress + .05 * uTyping + .12 * uImpact;
  if (rad > 1. - 3. / R && rad < 2.5){
    float corona = coronaShort(q, uTime * .04, 1. + .5 * uNear + 1.2 * uPress);
    float d = max(rad - 1., 0.);
    /* 留出日冕里的明暗，不让朝向观察者的半圈被白边吞掉 */
    float lower = smoothstep(-.2, .65, e.y);
    corona *= 1. - orbit * (.38 + .40 * lower);
    col += (coronaTint(d) * corona + limbGlow(q) * (1. - .28 * lower * orbit)) * uIntro * (1. + 2. * lit);
    col += vec3(1., .60, .38) * (.10 / (1. + d * d * 14.)) * uIntro * qz;
  }
  if (rad < 1. + 2. / R){
    float aa = starEdge(rad, 1. / R);
    col = mix(col, starBody(q, uTurn.x, uTurn.y, lit + flash * .25) * mix(.55, 1., uIntro), aa);
  }
  /* 把盘面投回轨道坐标。近侧的尘埃透过星光，背侧只在星体之外可见。 */
  if (orbit > 0. && rho < 5.){
    vec2 disk = e * (R / uStarR) / vec2(1., uGeom.z);
    float radius = length(disk);
    float front = disk.y / max(radius, .001);
    float a = atan(disk.y, disk.x + .00001), r = radius / (1. + .07 * front);
    float offset = r - orbitRadius() - wave(a, orbitRadius());
    float visible = max(smoothstep(.0, .35, front), smoothstep(.99, 1.12, rad) * .48);
    float veil = orbit * visible * mix(qz, 1., 1. - smoothstep(1., 1.2, rad)) * captionSpace(p);
    float belt = exp(-offset * offset * 13.);
    float ridge = exp(-abs(offset) * min(60., R * .65));
    col *= 1. - vec3(.31, .56, .68) * belt * veil;
    col += (vec3(1., .42, .11) * (.38 * belt + .29 * exp(-abs(offset) * 7.)) + CREAM * ridge * .58) * veil;
    if (rad > 1. && rad < 3.4) {
      vec2 side = sign(e);
      float phi = .67 + .32 * sin(uTime * .13 + side.x * 2. + side.y);
      vec2 spark = side * vec2(cos(phi), sin(phi)*uGeom.z) * (2.48 + .28 * side.x * side.y);
      col += mix(vec3(.53,.71,1.), GOLD, step(0.,side.x*side.y)) * flare((e - spark) * R) * orbit * qz;
    }
    /* 同心流线各有相位和波幅，外圈从金色逐渐过渡到冷蓝色。 */
    for (int j = 0; j < 3; j++){
      float lane = 2.14 + float(j) * .87;
      float delta = r - lane - wave(a, lane);
      float strands = .5 + .5 * cos(delta * 66. + 1.4 * sin(3. * a + lane + uTime * .21));
      float light = .55 + .45 * sin(2. * a + lane * 2.9 - uTime * .11);
      col += mix(vec3(1., .54, .27), vec3(.41,.58,1.), float(j) * .45)
        * (.055 + .15 * strands * strands) * exp(-delta * delta * 32.) * light * veil;
    }
  }
  if (uBloom > 0.) {
    vec2 d = p - uCore.xy;
    col += CREAM * flash * exp(-abs(d.y) * .23 - abs(d.x) / R);
    vec2 delta = d - branchEnd(sign(d));
    col += mix(vec3(.55,.73,1.), GOLD, step(0.,d.x*d.y)) * spread *
      (flare(delta) * 1.9 + .55 * exp(-abs(length(delta) - min(7., R * .2)) * 1.9));
  }
  float ring = uLaunch * 2.4;
  if (uLaunch > 0. && ring < 1.) col += GOLD * exp(-pow(abs(rad - 1. - ring * 5.) * R / 2.2, 2.)) * (1. - ring) * (1. - ring) * .7;
  gl_FragColor = vec4(grain(col), 1.);
}`;

const GLYPH_VERT = /* glsl */ `
${GLSL_COMMON}${RIVER}
attribute vec2 position;   // 四个角
attribute vec4 aGlyph;     // 图集列、行、这个字落后句头多少个字宽（盘前面的排法）、同上（盘后面的排法）
attribute vec4 aSlot;      // 这一句在河里排在哪（0..1）、种类（0 句子 2 打出来的 3 远处虚化的）、新的一批还是换掉的一批、排在盘前面还是后面
attribute vec3 aTint;      // 颜色，认材料
attribute vec4 aDyn;       // 落点 x、y、要不要落、落点字号（打出来的字存出生时刻）
uniform float uFlow;       // 河流到哪了（0..1 循环）
uniform float uBloom;
uniform float uSwap;       // 新的一批涌进来多少了
${INK_PATH}
uniform float uEm;
uniform float uGrowing;
varying vec2 vUv; varying vec4 vCol; varying float vBlur;
void main(){
  float seat = aSlot.x, kind = aSlot.y, fresh = aSlot.z, backSide = aSlot.w, land = aDyn.z;
  float typed = step(1.5, kind) * step(kind, 2.5), far = step(2.5, kind);
  /* 这一句的句头走到哪了 */
  float h = fract(seat + uFlow + far * .5);
  float sh = h * (1. + ${PRE}) - ${PRE};
  /* 转场：不落位的句子一口气流进核里 */
  float rush = smoothstep(.0, .42, uLaunch) * (1. - land);
  sh = mix(sh, max(sh, 1.03), rush * rush);
  float nh = turnsAt(sh), rhoH = rhoAt(nh), wide = far > .5 ? 1.5 : 1.;
  float emH = uEm * scaleAt(nh, rhoH);
  float lag = mix(aGlyph.z, aGlyph.w, backSide);
  /* 字按画面上的距离一个挨一个排；到了里面，字一个个脱开，有的抢在前头 */
  float eH = looseAt(nh);
  float n = nh + lag * emH / (uRun.x * rhoH) + eH * hash11(seat * 43. + aGlyph.z * 3.3) * .12;
  float e = looseAt(n), rho = rhoAt(n) * wide;
  float front; vec2 pos = riverPos(n, rho, front);
  float f2; vec2 ahead = riverPos(n + .004, rhoAt(n + .004) * wide, f2);
  vec2 b = normalize(ahead - pos + 1e-5); if (b.x < 0.) b = -b;        // 字永远不倒过来
  /* 绕到盘两头时字会竖起来挤在一起：还没竖起来就淡掉 */
  float tip = smoothstep(.34, .68, abs(b.x));
  float size = uEm * scaleAt(n, rho / wide) * (1. + front * .05) * (1. + far * .3) * (1. - .5 * smoothstep(0., .07, e));

  float side = mix(smoothstep(-.06, .14, front), 1. - smoothstep(-.14, .06, front), backSide);
  /* 新的一批顺着河从入口一路涌进来，走到哪换到哪 */
  float reveal = 1. - smoothstep(-.1, .15, n - mix(-.4, uPath.y + uRun.w + .3, uSwap));
  float show = typed > .5 ? 1. : mix(1. - reveal, reveal, fresh);
  vec3 colr = typed > .5 ? vec3(1., .88, .60) : aTint;
  float inner = smoothstep(uPath.y * .55, uPath.y, n);
  colr = mix(colr, vec3(1., .86, .56), inner * .7 + e * .3);
  float dist = length(pos - uCore.xy);
  float focus = uPointer.z * exp(-dot(pos - uPointer.xy, pos - uPointer.xy) / (130. * 130.));
  float alpha = mix(1., .30, backSide) * side * tip * show;
  /* 一句话整句露出来以后才显形，不让人看到半截 */
  float nTail = nh + (aGlyph.z + aGlyph.w) * emH / (uRun.x * rhoH);
  /* 走完有字的几圈，整句很快化成光尘，不留半散的字；字小到看不清的也一样 */
  alpha *= smoothstep(-.01, .05, nTail) * (1. - smoothstep(.0, .07, e)) * mix(smoothstep(11.5, 13., size), 1., uIcon);
  alpha *= smoothstep(uStarR * 1.02, uStarR * 1.2, dist);
  alpha = alpha * (1. + .5 * focus) + focus * .1 * side * tip * show;
  /* 从输入框边上出来：在它底下的那一截看不见。绕到标题后面的只留很淡的一层 */
  float under = quietBox(pos, uQuietA, 22.);
  alpha *= mix(mix(0., .16, backSide), 1., under) * quietBox(pos, uQuietB, 60.) * quietEdge(pos, 70.) * uIntro * (1. - rush * rush);
  vBlur = backSide * .55 * (1. - focus) + (1. - smoothstep(.0, .5, uIntro)) * .6;
  if (far > .5){
    alpha = .085 * side * tip * show * smoothstep(-.12, .0, n) * (1. - smoothstep(uPath.y * .7, uPath.y, n)) * quietBox(pos, uQuietA, 90.) * quietBox(pos, uQuietB, 90.) * quietEdge(pos, 90.) * uIntro * (1. - rush) * (1. - uIcon);
    vBlur = 2.; colr = mix(CREAM, vec3(1., .7, .5), .4);
  }
  // 前方一弧交给草稿。系统的介绍后退，汇聚时再让选中的材料接手。
  float user = uTyped.y * (1. - smoothstep(.0, .42, uLaunch));
  alpha *= 1. - user * mix(.58,.94,smoothstep(-uStarR, uStarR, pos.y - uCore.y));
  if (uGrowing > .5) alpha *= 1. - smoothstep(.0, .17, uLaunch);
  if (typed > .5){
    float age = uTime - aDyn.w, k = inkRise(age);
    float lengthPx = uTyped.x * uInk.z;
    float dx = aGlyph.z * uInk.z - max(lengthPx * .5, lengthPx - .5 * uInk.w);
    float slope = inkSlope() - dx * .2 / uInk.w;
    vec2 seatPos = uCore.xy + vec2(dx, inkHeight(dx));
    // 短词整组随光流，长段与手机在近侧直接排开，不横穿标题。
    float fan = smoothstep(.14, .94, k);
    vec2 path = traceAt(k) + vec2((aGlyph.z - aDyn.x) * uInk.z * .69, 0.);
    pos = mix(path, seatPos, fan);
    pos.y -= sin(fan * 3.14159) * min(28.,uStarR * .35);
    float reveal = smoothstep(.14,.32,age);
    if (aDyn.y > 6. || uTyped.z > .5) {
      pos = seatPos;
      reveal = smoothstep(.34,.62,age - .23 * clamp(.5 + dx / uInk.w,0.,1.));
      pos.y += (1. - reveal) * 7.;
    }
    float gather = smoothstep(.0, .29, uLaunch);
    if (uGrowing > .5) {
      // 保持每个字在近侧弧上的前后关系，从句末起依次卷入日冕。
      float delay = .18 * clamp(.5 - dx / max(lengthPx,1.),0.,1.);
      gather = smoothstep(.015, .42, uLaunch - delay);
      vec2 arm = pos - uCore.xy;
      float turn = gather * .84, c = cos(turn), s = sin(turn);
      pos = uCore.xy + mat2(c,-s,s,c) * arm * (1. - gather);
    } else pos = mix(pos, uCore.xy + vec2(dx * .34, .45 * uStarR), gather);
    b = normalize(vec2(1., slope * k));
    size = uInk.z * mix(.54, 1., k) * (1. - gather * .85);
    float visible = smoothstep(.0, .44 * uInk.z, .5 * uInk.w - abs(dx));
    alpha = reveal * visible * uTyped.y * (1. - gather) * step(-40.,aDyn.w);
    colr = mix(vec3(1.,.69,.35),vec3(1.,.9,.69),k);
    if (uGrowing > .5) colr = mix(colr, vec3(1., .62, .17), gather);
    vBlur = (1. - k) * .42;
  }
  /* 转场：这几句逐字落到核两边站好，落稳以后让给页面上的字 */
  if (land > .5){
    float k = clamp((uLaunch - fract(seat * 2.2) * .10 + aGlyph.z * .0035) / .5, 0., 1.); k = k * k * k * (k * (6. * k - 15.) + 10.);
    pos = mix(pos, aDyn.xy, k); b = normalize(mix(b, vec2(1., 0.), k)); size = mix(size, aDyn.w, k);
    colr = mix(colr, CREAM, k); vBlur *= 1. - k;
    alpha = mix(alpha, 1., smoothstep(.0, .45, k)) * (1. - smoothstep(.68, .8, uLaunch));
  }
  vec2 up = vec2(b.y, -b.x);
  vec2 quad = pos + (b * position.x + up * position.y) * size * ${(CELL / EM).toFixed(4)};
  vUv = (aGlyph.xy + vec2(position.x + .5, .5 - position.y)) * ${(CELL / 2048).toFixed(6)};
  vCol = vec4(colr, alpha * (1. - smoothstep(.05, .56, uBloom)));
  vec2 clip = quad / uSize * 2. - 1.;
  gl_Position = vec4(clip.x, -clip.y, 0., alpha > .003 ? 1. : 0.);
}`;
const GLYPH_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uAtlas;
varying vec2 vUv; varying vec4 vCol; varying float vBlur;
void main(){
  /* 远处那一层虚到只剩一团笔画 */
  float a = vBlur > 1.5 ? texture2D(uAtlas, vUv, 1.2).g : mix(texture2D(uAtlas, vUv).r, texture2D(uAtlas, vUv).g * .9, vBlur);
  gl_FragColor = vec4(vCol.rgb * a * vCol.a, 1.);
}`;

/* 光尘：一份顺着同一条河流，把河的身子显出来；一份贴着核打转，是字散开以后落进去的那一段 */
const DUST_VERT = /* glsl */ `
${GLSL_COMMON}${RIVER}
${INNER_ORBIT}
${INK_PATH}
attribute vec4 seed;
uniform float uFlow, uSwap;
varying vec4 vCol;
void main(){
  float rush = smoothstep(.0, .5, uLaunch) * (1. - forming());
  float inner = step(seed.x, .42);
  float orbit = orbitStrength();
  float band = step(seed.x, .15) * (1. - uIcon);
  vec2 pos; float front, alpha; vec3 c;
  if (inner < .5){
    /* 在河里：比字走得快一点，有快有慢 */
    float s = fract(seed.y + uFlow * mix(1.4, 2.6, seed.w)) * (1. + ${PRE}) - ${PRE};
    s = mix(s, 1.02, rush * rush);
    float n = turnsAt(s) + (seed.w - .5) * .012, e = looseAt(n), rho = rhoAt(n);
    float wide = mix(.22, .5, smoothstep(0., uPath.y, n)) * (1. - .7 * e);
    float off = (seed.z - .5) * 2.; off = sign(off) * off * off;
    pos = riverPos(n, rho + off * wide, front);
    /* 字化掉的那一段，光尘最密：看得出字变成了它 */
    float burst = exp(-pow(abs(n - uPath.y - .12) / .22, 2.));
    alpha = mix(.20, .5, smoothstep(0., uPath.y, n)) * (1. + 1.2 * e + 1.6 * burst) * smoothstep(-.12, .0, n) * (1. - smoothstep(.9, 1., e));
    c = mix(vec3(1., .74, .56), vec3(1., .84, .54), smoothstep(uPath.y * .5, uPath.y + uRun.w, n));
    alpha *= quietBox(pos, uQuietA, 26.);
  } else {
    float edge = uGeom.x;
    float spread = seed.y * 2. - 1.;
    float radius = mix(1.02, edge * 1.05, pow(seed.y, .8));
    radius = mix(radius, orbitRadius() + .34 * spread * abs(spread), band);
    /* 角速度以原轨道计算，避免收拢时运行时间越久跳得越快 */
    float th = -(seed.z * 6.2832 + uTime * .05 * pow(edge / radius, 1.6) + rush * 3.);
    float rho = (radius + wave(th, radius)) * (1. - rush * .6);
    vec2 o = vec2(cos(th), sin(th)); front = o.y;
    vec2 e = vec2(o.x, o.y * uGeom.z + (seed.w - .5) * .05) * rho * (1. + front * .07);
    float cw = cos(uGeom.w), sw = sin(uGeom.w);
    pos = uCore.xy + vec2(e.x * cw - e.y * sw, e.x * sw + e.y * cw) * uStarR;
    float near = 1. - smoothstep(1., edge, rho);
    alpha = mix(.10, .62, near * near) * (.6 + .4 * sin(rho * 6.5 + 1.));
    float sparkle = .8 + .2 * sin(4. * th + 1.7 * uTime + seed.w * 17.);
    alpha = mix(alpha, mix(.76, .38, smoothstep(.36, .50, uGeom.z)) * sparkle * (1. - .65 * abs(spread)), band);
    c = mix(vec3(.95, .50, .38), vec3(1., .84, .54), near);
    alpha *= quietBox(pos, uQuietA, 60.);
  }
  float spread = unfold(), flash = pulse();
  if (uBloom > 0.) {
    vec2 side = step(vec2(.5), seed.xy) * 2. - 1.;
    float u = fract(seed.z + uTime * .091), arc = sin(u * 3.14159);
    float bend = arc * (1. + (seed.w - .5) * .24);
    vec2 end = branchEnd(side);
    vec2 path = end * vec2(u + .055 * sin(6.28 * u + 1.2) * arc, smoothstep(0., 1., u))
              + uStarR * vec2(side.y * .48, -side.x * .46) * bend;
    path += uStarR * (hash22(seed.zw) - .5) * (.035 + .21 * arc) * seed.w;
    float k = smoothstep(.08, .75, uBloom - .11 * seed.w - .06 * side.x);
    pos = mix(pos, uCore.xy + path, k);
    c = mix(c, side.x * side.y > 0. ? GOLD : vec3(.56,.72,1.), k * .7);
    alpha = mix(alpha * (1. + flash), (.17 + .62 * seed.w) * (.76 + u * .54), k);
    front = mix(front, -.8, k);
  }
  float back = 1. - smoothstep(-.3, .12, front);
  float dist = length(pos - uCore.xy) / (uStarR * (1. - .36 * spread + .08 * flash));
  float outside = smoothstep(1., 1.14, dist);
  float crossing = orbit * smoothstep(.08, .42, front) * (1. - outside);
  alpha *= mix(1., .5, back) * (.35 + .65 * seed.w) * (outside + crossing * (.32 + .68 * band));
  alpha *= quietBox(pos, uQuietB, 70.) * quietEdge(pos, 70.) * uIntro * (1. - rush * rush) * mix(1., .7, uIcon) * (1. + .4 * uNear + .5 * uFed + 2. * uSwap * (1. - uSwap) + .8 * uTyping);
  /* 外侧仍然叠加星光。掠过亮面时用少许不透明度保住金色颗粒的层次。 */
  alpha *= mix(1. - .94 * inkMask(pos) * (1. - rush) * (1. - smoothstep(.05,.56,uBloom)), captionSpace(pos), forming());
  float cover = crossing * clamp(alpha, 0., .9);
  vCol = vec4(mix(c, mix(GOLD, CREAM, seed.w), crossing) * alpha, cover * .68);
  vec2 clip = pos / uSize * 2. - 1.;
  gl_Position = vec4(clip.x, -clip.y, 0., 1.);
  gl_PointSize = mix(1., 1.9, seed.w * seed.w) * max(uDpr, 1.) * (1. + front * .2) * clamp(uStarR / 50., .6, 1.);
}`;
const DUST_FRAG = /* glsl */ `
precision highp float;
varying vec4 vCol;
void main(){ vec2 d = gl_PointCoord - .5; gl_FragColor = vCol * (1. - smoothstep(.1, .5, length(d))); }`;

/** 斜着看一个圆：沿画面上的弧长匀速走时，角度要怎么修正。返回修正的三个系数和平均的弧长比 */
function ellipseWarp(c: number) {
  const M = 1440, g = (t: number) => Math.hypot(Math.sin(t), c * Math.cos(t));
  const cum = new Float64Array(M + 1);
  for (let i = 0; i < M; i++) cum[i + 1] = cum[i] + g((i + .5) / M * Math.PI * 2);
  const total = cum[M], a = [0, 0, 0];
  for (let i = 0; i < M; i++) {
    const th = (i + .5) / M * Math.PI * 2, lam = (cum[i] + cum[i + 1]) / 2 / total * Math.PI * 2, dLam = (cum[i + 1] - cum[i]) / total * Math.PI * 2;
    for (let k = 0; k < 3; k++) a[k] += (th - lam) * Math.sin(2 * (k + 1) * lam) * dLam / Math.PI;
  }
  const theta = (lam: number) => lam + a[0] * Math.sin(2 * lam) + a[1] * Math.sin(4 * lam) + a[2] * Math.sin(6 * lam);
  return { a, mean: total / M, theta };
}

/** 句子在河里的样子：一句排两份，一份给盘前面，一份给盘后面，字序相反，所以两边读起来都是正的 */
interface Strand { text: string; start: number }

export function createRiver(stage: Stage, font: string): Fx {
  const { gl } = stage, atlas = new Atlas(font);
  const uniforms = { ...commonUniforms(), uGeom: { value: [3, 3, .38, -.1] }, uPath: { value: [2.2, 2.6, .86, 1.3] }, uWarp: { value: [0, 0, 0] }, uRun: { value: [400, .13, .3, 3.3] }, uStarR: { value: 80 }, uShrink: { value: .75 }, uTurn: { value: [0, 0] } };
  const uBloom = { value: 0 }, uGrowing = { value: 0 };
  const uImpact = { value: 0 };
  const body = new Mesh(gl, { geometry: new Triangle(gl), program: new Program(gl, { vertex: FULLSCREEN_VERT, fragment: BODY, uniforms: { ...uniforms, uBloom, uImpact, uGrowing }, depthTest: false, depthWrite: false }) });

  /* 打出来的字排在最前面，后面是两批句子 */
  const total = TYPED + ROOM, aGlyph = new Float32Array(total * 4), aSlot = new Float32Array(total * 4), aDyn = new Float32Array(total * 4), aTint = new Float32Array(total * 3);
  for (let i = 0; i < TYPED; i++) { aSlot.set([0, 2, 0, 0], i * 4); aDyn[i * 4 + 3] = -99; }
  const usage = gl.DYNAMIC_DRAW, geometry = new Geometry(gl, {
    position: { size: 2, data: new Float32Array([-.5, -.5, .5, -.5, .5, .5, -.5, .5]) }, index: { data: new Uint16Array([0, 1, 2, 0, 2, 3]) },
    aGlyph: { size: 4, instanced: 1, data: aGlyph, usage }, aSlot: { size: 4, instanced: 1, data: aSlot, usage }, aDyn: { size: 4, instanced: 1, data: aDyn, usage }, aTint: { size: 3, instanced: 1, data: aTint, usage },
  });
  const texture = new Texture(gl, { image: atlas.canvas, generateMipmaps: true, flipY: false, premultiplyAlpha: false, anisotropy: 8 });
  const textU = { ...uniforms, uBloom, uAtlas: { value: texture }, uFlow: { value: 0 }, uSwap: { value: 1 }, uTyped: { value: [0, 0, 0, 0] }, uEm: { value: 20 },
    uGrowing, uGap: { value: 0 }, uReturn: { value: 0 }, uInk: { value: [0, 0, 0, 0] }, uControls: { value: [0, 0, 0, 0] }, uEnds: { value: [0, 0, 0, 0] } };
  const program = new Program(gl, { vertex: GLYPH_VERT, fragment: GLYPH_FRAG, uniforms: textU, transparent: true, depthTest: false, depthWrite: false, cullFace: false });
  program.setBlendFunc(gl.ONE, gl.ONE);
  const text = new Mesh(gl, { geometry, program });
  let sd = 11; const rnd = () => { sd = (sd * 16807) % 2147483647; return sd / 2147483647; };
  const DUST = 30000, dseed = new Float32Array(DUST * 4); for (let i = 0; i < dseed.length; i++) dseed[i] = rnd();
  const dustProgram = new Program(gl, { vertex: DUST_VERT, fragment: DUST_FRAG, uniforms: textU, transparent: true, depthTest: false, depthWrite: false });
  dustProgram.setBlendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const dust = new Mesh(gl, { mode: gl.POINTS, geometry: new Geometry(gl, { seed: { size: 4, data: dseed } }), program: dustProgram });

  const inkProgram = new Program(gl, { vertex: GLSL_COMMON + INK_PATH + INK_VERT, fragment: INK_FRAG, uniforms: textU, transparent: true, depthTest: false, depthWrite: false });
  inkProgram.setBlendFunc(gl.ONE, gl.ONE);
  const stream: number[] = [];
  for (const [kind, count] of [920, 780, 350, 2, 2].entries()) {
    for (let i = 0; i < count; i++) stream.push(i / (count - 1), rnd(), rnd(), kind);
  }
  const ink = new Mesh(gl, { mode: gl.POINTS, geometry: new Geometry(gl, { seed: { size: 4, data: new Float32Array(stream) } }), program: inkProgram });

  let now = 0, last = -1, still = false, flow = 0, turn = 0, surf = 0, swap = 1, life = 300;
  let warp = ellipseWarp(.36), warpFor = .36;
  type Tinted = { text: string; tint: [number, number, number] };
  let current: Tinted[] = [], before: Tinted[] = [], strands: Strand[] = [], used = TYPED;
  let typing: Letter[] = [], typedLength = 0, typedOn = 0, pulseAt = -10, active = 0, width = 0;
  let focused = false, toEditorAt = -10;

  const put = (line: Tinted, seat: number, kind: number, fresh: number) => {
    const chars = [...line.text], offs: number[] = []; let off = 0;
    for (const ch of chars) { const g = atlas.get(ch); off += g.adv / 2; offs.push(off); off += g.adv / 2 + 0.07; }
    for (const back of [0, 1]) {
      if (!back && !kind && fresh) strands.push({ text: line.text, start: used });
      chars.forEach((ch, i) => {
        if (!ch.trim() || used >= total) return;
        const g = atlas.get(ch);
        aGlyph.set([g.col, g.row, -(off - offs[i]), -offs[i]], used * 4); aSlot.set([seat, kind, fresh, back], used * 4); aDyn.set([0, 0, 0, 0], used * 4); aTint.set(line.tint, used * 3); used += 1;
      });
    }
  };
  const upload = () => { for (const k of ['aGlyph', 'aSlot', 'aDyn', 'aTint'] as const) geometry.attributes[k].needsUpdate = true; geometry.instancedCount = used; };
  const layOut = () => {
    /* 装不下了就整张重画：正在用的字都会再画一遍 */
    if (atlas.full([...current, ...before].reduce((n, l) => n + [...l.text].length, TYPED))) { atlas.clear(); writeTyped(); }
    used = TYPED; strands = [];
    [before, current].forEach((list, fresh) => {
      list.forEach((line, i) => put(line, i / list.length, 0, fresh));
      /* 远处虚化的一层：还是同一批句子，放大、虚掉，只当纵深 */
      for (let k = 0; k < Math.min(3, list.length); k++) put(list[(k * 2 + 1) % list.length], k / 3, 3, fresh);
    });
    upload();
  };
  function writeTyped() {
    let off = 0;
    const shown = typing.slice(-TYPED);
    for (let k = 0; k < TYPED; k++) {
      const ch = shown[k]?.ch;
      const g = ch?.trim() ? atlas.get(ch) : undefined, half = g ? g.adv / 2 : .15;
      if (ch) off += half;
      aGlyph.set(g ? [g.col, g.row, off, 0] : [0, 0, off, 0], k * 4);
      aDyn[k * 4 + 3] = g ? shown[k].born : -99;
      if (ch) off += half + 0.07;
    }
    for (let i = 0; i < shown.length;) {
      let j = i + 1;
      while (j < shown.length && shown[j].born === shown[i].born) j++;
      const center = (aGlyph[i * 4 + 2] + aGlyph[(j - 1) * 4 + 2]) / 2;
      for (let k = i; k < j; k++) { aDyn[k * 4] = center; aDyn[k * 4 + 1] = j - i; }
      i = j;
    }
    typedLength = off;
    if (Math.abs(width - typedLength) > 6) width = typedLength;
  }

  return {
    frame(sig, l) {
      /* 第一帧直接落在当前时刻该在的位置，之后按快慢往上加 */
      const dt = last < 0 ? sig.time : Math.min(.1, Math.max(0, sig.time - last)); last = sig.time; now = sig.time; still = sig.still;
      const R = l.core.r * (l.icon ? 1 : .9), tilt = l.phone ? .5 : .36;
      if (tilt !== warpFor) { warp = ellipseWarp(tilt); warpFor = tilt; }
      /* 字从输入框右边出来：按它离核多远，定出最外一圈有多大 */
      const startTheta = 2.2, lead = Math.cos(Math.PI - startTheta);
      const rho0 = l.icon ? l.field / R : l.phone ? Math.min(4.6, (l.w * .6) / R) : Math.min(7.2, Math.max(4.6, (l.core.x - l.quiet[0].x1 - 30) / (lead * R)));
      const rhoEnd = l.icon ? 1.5 : l.phone ? 2.4 : 3.4, turns = l.icon ? 1.6 : l.phone ? 1.7 : 2.6, st = .86;
      /* 出来时的角度要换算成匀速走的那把尺 */
      let lam = startTheta; for (let i = 0; i < 8; i++) lam -= (warp.theta(lam) - startTheta) * .8;
      // 主星的轴线固定。指针只影响光晕和经过的文字，不改变星盘姿态。
      uBloom.value = sig.bloom * (1 - Math.min(1, sig.launch * 3));
      // 收拢以后把同一片星盘转向观众。保留尘埃的相位，鼠标不再带动镜头。
      const forming = l.growing ? Math.max(0, (sig.launch - .43) / .57) : 0;
      const angle = -.22;
      uniforms.uGeom.value = [rhoEnd, rho0 - rhoEnd, tilt * (1 - (l.phone ? .44 : .34) * forming), angle * (1 - forming) - .15 * forming];
      uniforms.uPath.value = [lam, turns, st, 1.3]; uniforms.uShrink.value = l.phone ? .35 : .75;
      uniforms.uWarp.value = warp.a; uniforms.uStarR.value = R;
      const em = l.icon ? R * .3 : l.phone ? 17 : Math.max(17, Math.min(23, R * .235));
      /* 盘正前方是第零点几圈；字散开的那一段绕几圈；在前面慢多少 */
      const frontAt = (lam - Math.PI / 2) / (Math.PI * 2), loose = turns * 1.13 * (1 - st) / st + 2.2, bunch = l.icon ? 0 : .4;
      uniforms.uRun.value = [Math.PI * 2 * warp.mean * R, frontAt, bunch, loose];
      /* 刚出来时每走完全程要经过多少像素：一圈的弧长乘上转过的圈数 */
      const track = Math.PI * 2 * (turns / (1.15 * st)) * warp.mean * rho0 * R;
      life = track / (l.icon ? 10 : l.phone ? 15 : 26);
      flow += dt / life * (1 + 1.5 * sig.press); turn += dt * .04; surf += dt * .05;
      if (swap < 1) { swap = still ? 1 : swap + (1 - swap) * (1 - Math.exp(-dt * 2.2)); if (swap > .995) { swap = 1; before = []; } }
      typedOn += ((typing.length ? 1 : 0) - typedOn) * (still ? 1 : 1 - Math.exp(-Math.min(dt, .1) * 6));
      uniforms.uTurn.value = [turn, surf];
      textU.uFlow.value = flow % 1; textU.uSwap.value = swap; textU.uEm.value = em;
      const step = still ? 1 : 1 - Math.exp(-dt * 12);
      const intensity = typing.length ? 1 : l.focused ? .94 : .70;
      if (l.focused && !focused && pulseAt < now - .1) toEditorAt = now;
      focused = !!l.focused;
      active += (intensity - active) * step;
      width += (typedLength - width) * step;
      const path = inkPath(l, width);
      const idle = !typing.length && !focused;
      const returning = idle || toEditorAt > pulseAt;
      const age = idle ? (now % 5.8) * .55 : now - Math.max(toEditorAt, pulseAt);
      uImpact.value = still || returning ? 0 : active * Math.exp(-18 * (age - .78) ** 2);
      textU.uReturn.value = Number(returning);
      uGrowing.value = Number(!!l.growing);
      textU.uGap.value = path.gap;
      textU.uEnds.value = path.ends;
      textU.uControls.value = path.controls;
      textU.uInk.value = [active * (1 - sig.bloom), age, path.em, path.width];
      textU.uTyped.value = [width, typedOn, Number(l.phone), Number(still)];
      applyCommon(uniforms, sig, l, stage.pixelRatio());
      if (atlas.dirty) { texture.needsUpdate = true; atlas.dirty = false; }
      stage.renderer.render({ scene: body, sort: false });
      stage.renderer.render({ scene: dust, clear: false, sort: false });
      if (active && !l.icon && sig.launch < .31) stage.renderer.render({ scene: ink, clear: false, sort: false });
      if (used > TYPED || typedOn > .01) stage.renderer.render({ scene: text, clear: false, sort: false });
    },
    lines(list: RiverLine[], rgb) {
      const next = list.map((l): Tinted => {
        const tone = rgb(l.tone), keep = l.materialId === 'system' ? .08 : .62;
        return { text: l.text, tint: CREAM.map((c, i) => c + (tone[i] - c) * keep) as [number, number, number] };
      });
      /* 第一批直接在河里，后来的涌进来 */
      before = current; current = next; swap = before.length && !still ? 0 : 1;
      if (swap === 1) before = [];
      layOut();
    },
    typed(value) {
      const edit = editInk(typing, value, now, still);
      if (!edit) return 0;
      typing = edit.letters;
      if (edit.added) pulseAt = now;
      /* 清空了：字留在原处一起淡掉 */
      if (!typing.length) return 0;
      if (atlas.full(TYPED)) { atlas.clear(); layOut(); }
      writeTyped(); upload();
      return edit.added;
    },
    land(strips) {
      for (let i = TYPED; i < used; i++) aDyn[i * 4 + 2] = 0;
      for (const strip of strips) {
        const strand = strands.find(s => s.text === strip.text);
        if (!strand) continue;
        const own = strip.glyphs.filter(g => g.ch.trim());
        own.forEach((g, k) => { if (g.size) aDyn.set([g.x, g.y, 1, g.size], (strand.start + k) * 4); });
      }
      geometry.attributes.aDyn.needsUpdate = true;
    },
    dispose() { body.geometry.remove(); body.program.remove(); geometry.remove(); program.remove(); dust.geometry.remove(); dustProgram.remove(); ink.geometry.remove(); inkProgram.remove(); gl.deleteTexture(texture.texture); },
  };
}
const CREAM = [1, .953, .886];
