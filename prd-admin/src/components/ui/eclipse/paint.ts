import { clamp, mix, smooth, source, tau } from './motion';
import { paintMoon } from './moon';
import type { EclipseFrame } from './motion';

type Context = CanvasRenderingContext2D;
const rgb = (v: number[], a = 1) => 'rgba(' + v[0] + ',' + v[1] + ',' + v[2] + ',' + clamp(a) + ')';
const blend = (a: number[], b: number[], t: number) => a.map((x, i) => mix(x, b[i], t));
const between = (a: number[], b: number[], c: number[], t: number) =>
  t < 0.5 ? blend(a, b, t * 2) : blend(b, c, t * 2 - 1);
// 三束日珥沿螺线放出，随半径减速。反向时从远处回收。
const rng = source(59803);
const stars = Array.from({ length: 920 }, () => ({
  x: rng(),
  y: rng(),
  r: rng() ** 7,
  f: rng(),
  k: rng(),
  phase: rng() * tau,
}));
const dust = Array.from({ length: 2540 }, (_, i) => {
  const d = rng(),
    speed = 0.38 + 0.85 * rng();
  const hazy = rng() < 0.19;
  const phase = hazy ? rng() * tau : (rng() + rng() + rng() - 1.5) * 0.54;
  const kind = rng();
  return {
    phase: ((i % 3) / 3) * tau + 0.63 + phase,
    delay: rng() * 0.158,
    d,
    speed: 0.88 + speed * 0.16,
    scale: (0.018 + 0.982 * d ** 1.06) * (1 + (speed - 0.8) * 0.26),
    kind,
    length: 0.5 + rng(),
    spread: rng() - 0.5,
    intensity: hazy ? 0 : Math.floor(rng() * 3),
    group: Math.floor(kind * 5) * 3 + (rng() < 0.5 ? 0 : 15),
  };
});
function glow(
  g: Context,
  x: number,
  y: number,
  rgbColor: number[],
  rad: number,
  brightness: number,
  falloff = 1,
) {
  if (brightness < 0.002 || rad <= 0) return;
  const grad = g.createRadialGradient(x, y, 0, x, y, rad);
  for (const [d, k] of [
    [0, 1],
    [0.13, 0.91],
    [0.27, 0.74],
    [0.48, 0.42],
    [0.72, 0.14],
    [0.9, 0.022],
    [1, 0],
  ])
    grad.addColorStop(d, rgb(rgbColor, brightness * Math.pow(k, falloff)));
  g.fillStyle = grad;
  g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
}
function nightSky(g: Context, W: number, H: number, opacity: number, t: number) {
  if (opacity < 0.001) return;
  g.save();
  g.globalCompositeOperation = 'lighter';
  const n = Math.min(stars.length, Math.max(W > 120 ? 56 : 25, Math.ceil((W * H) / 900)));
  for (let i = 0; i < n; i++) {
    const s = stars[i],
      x = s.x * W,
      y = s.y * H,
      a = opacity * (0.27 + 0.73 * s.f) * (0.74 + 0.26 * Math.cos(s.phase + t * 6));
    const rad = 0.29 + 1.12 * s.r;
    const clr = s.k < 0.41 ? [162, 201, 255] : s.k < 0.82 ? [255, 226, 190] : [230, 238, 255];
    g.globalAlpha = clamp(a);
    g.fillStyle = rgb(clr, 0.89);
    if (s.r < 0.44) {
      g.fillRect(x, y, rad * 2, rad * 2);
      continue;
    }
    glow(g, x, y, clr, rad * 6, 0.21, 2);
    if (s.r > 0.89 && s.f > 0.43) {
      glow(g, x, y, clr, rad * 16, 0.16, 1.9);
      g.globalAlpha = clamp(a * 0.54);
      g.beginPath();
      g.moveTo(x - 0.46, y - 0.46);
      g.lineTo(x, y - rad * 8);
      g.lineTo(x + 0.46, y - 0.46);
      g.lineTo(x + rad * 7, y);
      g.lineTo(x + 0.46, y + 0.46);
      g.lineTo(x, y + rad * 8);
      g.lineTo(x - 0.46, y + 0.46);
      g.lineTo(x - rad * 7, y);
      g.fill();
    }
    g.globalAlpha = clamp(a * 1.27);
    g.beginPath();
    g.arc(x, y, rad, 0, tau);
    g.fill();
  }
  g.restore();
}
// prettier-ignore
const flame=[
 [[255,155,74],[255,197,114],[255,227,173],[255,241,197],[255,207,135]],
 [[255,101,56],[255,137,82],[255,175,105],[255,221,158],[255,162,76]],
 [[246,58,89],[255,103,135],[230,85,105],[255,137,163],[224,76,107]],
 [[138,111,225],[174,152,243],[254,136,181],[125,140,250],[232,84,142]],
 [[119,156,246],[191,217,255],[254,198,140],[154,152,240],[233,222,253]]
];
function palette(k: number, amount: number) {
  const x = clamp(amount) * 3.9999,
    i = Math.floor(x);
  return blend(flame[i][k], flame[i + 1][k], x - i);
}
function spiral(
  g: Context,
  X: number,
  Y: number,
  R: number,
  t: number,
  energy: number,
  sunrise: boolean,
  W: number,
  H: number,
) {
  if (t <= 0 || t >= 1 || energy < 0.001) return;
  // 按色温、亮度分组。一次描边画整组，避免每帧给数千条轨迹逐一换笔。
  const paths = Array.from({ length: 30 }, () => new Path2D());
  const extent = Math.hypot(Math.max(X, W - X), Math.max(Y, H - Y)) / R;
  const reach = Math.min(10.7, Math.max(5.2, extent) * 1.3);
  const count = W < 600 ? 1360 : dust.length;
  const speed = smooth(1, 0.53, t);
  const tail = smooth(1, 0.27, t) * (0.22 + speed * 0.78);
  const drift = smooth(0.2, 0.72, t) * 2.56;
  const descent = smooth(0.75, 0.15, t);
  const gain = smooth(0, 0.065, t) * smooth(1, 0.72, t) * energy;
  const warm = sunrise ? smooth(0.73, 0.2, t) : 0;
  for (let i = 0; i < count; i++) {
    const a = dust[i],
      v = t - a.delay;
    if (v <= 0) continue;
    const d = clamp(v * 1.16);
    const progress = 1 - (1 - d) ** 1.56;
    const radius = 0.97 + (0.03 + (reach - 1) * a.scale) * progress;
    const rr = radius * R;
    const theta = a.phase + 5.45 * (2 - d) * d * a.speed - 1.67 * Math.log(radius) + drift * a.spread;
    const x = rr * Math.cos(theta),
      y = rr * Math.sin(theta);
    if (X + x < -R || X + x > W + R || Y + y < -R || Y + y > H + R) continue;
    const dl = Math.min(0.45, (0.048 + (0.042 + 0.083 * a.kind) * radius) * tail) * R * a.length;
    const da = Math.min(0.25, dl / rr);
    const back = rr - descent * dl * (0.29 + 0.75 * a.d);
    const x0 = back * Math.cos(theta - da),
      y0 = back * Math.sin(theta - da);
    const path = paths[a.group + (v < 0.025 ? 0 : a.intensity)];
    path.moveTo(x0, y0);
    path.quadraticCurveTo((x + x0) / 2 + (y - y0) * da * 0.29, (y + y0) / 2 - (x - x0) * da * 0.29, x, y);
  }
  g.save();
  g.translate(X, Y);
  g.lineCap = 'round';
  g.globalCompositeOperation = sunrise ? 'source-over' : 'lighter';
  const weight = Math.max(1.05, R * 0.0115) * (0.55 + speed * 0.45);
  for (let i = 0; i < paths.length; i += 3) {
    const k = (i / 3) % 5;
    const color = palette(k, (t - 0.128) * 1.86 + (i < 15 ? -0.077 : 0.077));
    g.strokeStyle = rgb(blend(color, [255, 100 + 14 * k, 25], warm * 0.78));
    if (t < 0.58) {
      g.globalAlpha = 0.14 * gain * smooth(0.58, 0.36, t);
      g.lineWidth = 3.2 * weight;
      g.stroke(paths[i + 2]);
    }
    for (let j = 0; j < 3; j++) {
      g.globalAlpha = gain * (0.26 + 0.34 * j);
      g.lineWidth = weight * (0.7 + 0.32 * j);
      g.stroke(paths[i + j]);
    }
  }
  g.restore();
}
function circle(g: Context, x: number, y: number, r: number, style: string | CanvasGradient) {
  g.fillStyle = style;
  g.beginPath();
  g.arc(x, y, r, 0, tau);
  g.fill();
}
function path(x: number, y: number, w: number, h: number) {
  const p = new Path2D();
  const r = h / 2;
  p.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
  p.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
  p.closePath();
  return p;
}
function recess(
  g: Context,
  x: number,
  y: number,
  w: number,
  h: number,
  shade: number[],
  night: number,
  pixelRatio: number,
) {
  const p = path(x, y, w, h);
  g.save();
  const fill = blend(shade, [1, 3, 9], night * 0.53);
  const grad = g.createLinearGradient(x, y, x + h * 0.4, y + h);
  grad.addColorStop(0, rgb(blend(fill, [8, 9, 16], 0.06 + night * 0.18)));
  grad.addColorStop(0.4, rgb(fill));
  grad.addColorStop(1, rgb(blend(fill, [255, 254, 250], (1 - night) * 0.2)));
  g.fillStyle = grad;
  g.fill(p);
  g.strokeStyle = rgb([255, 253, 245], mix(0.48, 0.03, night));
  g.lineWidth = 0.009 * h;
  g.translate(0, h * 0.004);
  g.stroke(p);
  g.translate(0, -h * 0.004);
  g.clip(p);
  const cutter = new Path2D();
  cutter.rect(x - w, y - w, w * 3, h + 2 * w);
  cutter.addPath(p);
  function inner(color: string, dx: number, dy: number, blur: number) {
    g.save();
    g.shadowColor = color;
    g.shadowBlur = blur * h * pixelRatio;
    g.shadowOffsetX = dx * h * pixelRatio;
    g.shadowOffsetY = dy * h * pixelRatio;
    g.fillStyle = 'white';
    g.fill(cutter, 'evenodd');
    g.restore();
  }
  inner(rgb([254, 253, 248], mix(0.72, 0.055, night)), -0.019, -0.049, 0.067);
  inner(rgb([0, 1, 8], mix(0.23, 0.63, night)), 0.019, 0.039, 0.057);
  inner(rgb([13, 15, 32], mix(0.14, 0.2, night)), 0.021, 0.042, 0.015);
  inner(rgb([88, 73, 57], (1 - night) * 0.12), 0, 0.016, 0.027);
  g.restore();
}
function sunlight(g: Context, X: number, Y: number, R: number, day: number, cover: number, light: number) {
  const heat = smooth(0.01, 0.98, day);
  if (cover > 0.999) return;
  const base = between([180, 71, 28], [255, 166, 75], [255, 255, 239], heat);
  const rim = between([134, 56, 23], [251, 125, 49], [255, 235, 111], heat);
  const sg = g.createRadialGradient(X - R * 0.045, Y - R * 0.02, 0, X, Y, R);
  sg.addColorStop(0, rgb(blend(base, [255, 254, 215], 0.17 + 0.53 * heat)));
  sg.addColorStop(0.62, rgb(base));
  sg.addColorStop(0.84, rgb(blend(base, rim, 0.11)));
  sg.addColorStop(0.961, rgb(blend(base, rim, 0.28)));
  sg.addColorStop(1, rgb(rim));
  g.save();
  g.globalAlpha = 1 - cover;
  glow(g, X, Y, [255, 209, 135], R * 3.2, (0.03 + 0.28 * (1 - heat)) * light);
  glow(g, X, Y, [255, 246, 182], R * 1.66, 0.7 * light);
  glow(g, X, Y, [255, 171, 38], R * 1.27, 0.49 * light, 0.7);
  circle(g, X, Y, R, sg);
  g.strokeStyle = rgb([255, 205, 48], heat * 0.39);
  g.lineWidth = Math.max(0.9, 0.009 * R);
  g.stroke();
  g.restore();
}
function corona(g: Context, X: number, Y: number, R: number, cover: number, intensity: number) {
  if (cover <= 0.001) return;
  g.save();
  g.globalCompositeOperation = 'lighter';
  const hue = [255, 237, 215];
  const grad = g.createRadialGradient(X, Y, R * 0.89, X, Y, R * 1.82);
  for (const [d, v] of [
    [0.89, 0],
    [0.967, 0.18],
    [0.991, 0.92],
    [1, 0.98],
    [1.012, 0.53],
    [1.027, 0.32],
    [1.045, 0.21],
    [1.12, 0.096],
    [1.24, 0.047],
    [1.46, 0.018],
    [1.82, 0],
  ])
    grad.addColorStop((d - 0.89) / 0.93, rgb(hue, v));
  g.globalAlpha = clamp(cover * (0.9 + intensity * 0.45));
  circle(g, X, Y, R * 1.82, grad);
  for (const a of [3.1, -2.44, -1.47, 0.83]) {
    const b = 0.11 + intensity * 0.19;
    glow(g, X + Math.cos(a) * R, Y + Math.sin(a) * R, [255, 236, 205], R * 0.39, b, 1.8);
  }
  g.restore();
}

type Stage = {
  anchor: DOMRect;
  width: number;
  height: number;
  sky: HTMLCanvasElement;
};

// 只在切换期间创建星空底图，所有帧复用同一片星空。
export function createStage(anchor: DOMRect): Stage {
  const width = window.innerWidth,
    height = window.innerHeight;
  const sky = document.createElement('canvas');
  const scale = Math.min(1, Math.sqrt(1500000 / (width * height)));
  sky.width = Math.round(width * scale);
  sky.height = Math.round(height * scale);
  const ctx = sky.getContext('2d');
  if (ctx) {
    ctx.scale(scale, scale);
    nightSky(ctx, width, height, 1.17, 1);
  }
  return { anchor, width, height, sky };
}

export function paintEclipse(
  g: Context,
  buttonWidth: number,
  buttonHeight: number,
  state: EclipseFrame,
  stage?: Stage,
) {
  if (!(buttonWidth > 0 && buttonHeight > 0)) return;
  const { pos, night, t, energy, returning, zoom } = state;
  const H = stage?.height ?? Math.ceil(2 * buttonHeight * 0.442 * 2.3);
  const W = stage?.width ?? Math.ceil(H + buttonWidth - buttonHeight);
  const focusWidth = Math.min(W * (W < 600 ? 0.81 : 0.57), H * 0.9, 760);
  const w = mix(buttonWidth, focusWidth, zoom),
    h = (w * buttonHeight) / buttonWidth;
  const R = h * 0.442,
    D = w - h;
  const middleX = stage ? mix(stage.anchor.left + buttonWidth / 2, W / 2, zoom) : W / 2;
  const Y = stage ? mix(stage.anchor.top + buttonHeight / 2, H / 2, zoom) : H / 2;
  const x = middleX - w / 2,
    y = Y - h / 2,
    X = middleX + D / 2;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(1650000 / (W * H)));
  const { canvas } = g;
  const width = Math.round(W * pixelRatio),
    height = Math.round(H * pixelRatio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
  }
  g.setTransform(width / W, 0, 0, height / H, 0, 0);
  const day = 1 - night,
    cx = X - D * (1 - pos),
    cy = Y - h * 0.023 * Math.sin(Math.PI * pos);
  const cover = smooth(0.913, 0.999, pos);
  const light = (0.28 + 0.72 * day) * (1 - cover);
  const coronaStrength = energy * smooth(0.85, 0.11, t);
  const shade = between([234, 231, 228], [137, 148, 180], [15, 17, 22], night);
  const exposure = smooth(0, 0.97, zoom);
  const starLevel = smooth(0.61, 0.993, night) * (1 - smooth(0.67, 0.23, t) * energy * 0.72);
  if (exposure < 1) g.clearRect(0, 0, W, H);
  if (stage && exposure > 0) {
    g.save();
    g.globalAlpha = exposure;
    g.fillStyle = rgb(shade);
    g.fillRect(0, 0, W, H);
    glow(g, x - 0.1 * w, Y, [165, 180, 201], w * 0.86, day * 0.23);
    glow(g, X, Y, [226, 167, 116], R * 5, light * 0.16);
    glow(g, X, Y, [255, 251, 242], R * 4.5, light * day * 0.95, 0.68);
    if (starLevel > 0) {
      g.globalAlpha = starLevel * exposure;
      g.drawImage(stage.sky, 0, 0, W, H);
    }
    g.restore();
  }
  recess(g, x, y, w, h, shade, night, pixelRatio);
  if (night > 0.6) {
    g.save();
    g.clip(path(x, y, w, h));
    g.translate(x, y);
    nightSky(g, w, h, starLevel * mix(1.64, 0.9, zoom), t);
    g.restore();
  }
  if (day > 0.001 || cover < 1) {
    g.save();
    g.globalAlpha = mix(0.59, 1, zoom);
    glow(g, X, Y, [255, 172, 68], R * 3.45, light * 0.18);
    glow(g, X, Y, [255, 251, 233], R * 3.33, light * day * 0.98, 0.59);
    glow(g, X, Y, [255, 255, 246], R * 1.83, light * 0.91, 0.42);
    g.restore();
  }
  const projected = paintMoon(
    // 缩放时保持球面采样尺寸，避免每帧都重新建立月面投影。
    (stage ? (focusWidth * 0.884 * buttonHeight) / buttonWidth : 2 * R) * pixelRatio,
    pos,
    Math.pow(light, 0.78),
    night,
    cover,
    smooth(0.22, 0.93, t),
  );
  g.save();
  g.globalAlpha = (1 - cover) * (0.98 - night * 0.42);
  g.shadowColor = rgb([16, 11, 6], 0.36);
  g.shadowBlur = 0.33 * R * pixelRatio;
  g.shadowOffsetX = -0.105 * R * pixelRatio;
  g.shadowOffsetY = 0.11 * R * pixelRatio;
  circle(g, cx, cy, R * 0.96, 'black');
  g.restore();
  sunlight(g, X, Y, R * 0.942, day, cover, light);
  if (energy > 0) spiral(g, X, Y, R, t, energy, returning, W, H);
  corona(g, X, Y, R, cover, coronaStrength);
  if (projected) g.drawImage(projected, cx - R, cy - R, 2 * R, 2 * R);
  else circle(g, cx, cy, R, rgb(blend([185, 187, 193], [15, 16, 19], night)));
  if (cover > 0) {
    g.lineWidth = Math.max(0.94, R * 0.009);
    g.strokeStyle = rgb([255, 245, 224], cover * (0.61 + coronaStrength * 0.36));
    g.beginPath();
    g.arc(cx, cy, R, 0, tau);
    g.stroke();
  }
  const scint = smooth(0.754, 0.937, pos) * smooth(0.998, 0.954, pos);
  if (scint > 0.001) {
    g.save();
    g.globalCompositeOperation = 'lighter';
    glow(g, cx + R, cy, [255, 141, 62], R * 1.28, scint * 0.28);
    glow(g, cx + R, cy, [255, 211, 160], R * 0.47, scint * 0.41);
    glow(g, cx + R, cy, [255, 249, 228], R * 0.12, scint);
    g.restore();
  }

  // 开关的余光留在槽口附近。星轨在向外扩散时避让周围的表单。
  if (zoom >= 0.99) return;
  const span = 2.3 + zoom * 2.5,
    len = R * span;
  const fall = g.createRadialGradient(X, Y, 0, X, Y, len);
  fall.addColorStop(0, 'white');
  fall.addColorStop(1.2 / span, 'white');
  fall.addColorStop(1.82 / span, rgb([255, 255, 255], 0.23 + 0.77 * zoom));
  fall.addColorStop(0.8, rgb([255, 255, 255], 0.04 + zoom * 0.83));
  fall.addColorStop(1, rgb([255, 255, 255], exposure));
  g.save();
  g.globalCompositeOperation = 'destination-in';
  g.fillStyle = fall;
  const mask = new Path2D();
  mask.rect(0, 0, W, H);
  mask.addPath(path(x - R * 0.085, y - R * 0.085, w + R * 0.17, h + R * 0.17));
  g.clip(mask, 'evenodd');
  g.fillRect(0, 0, W, H);
  g.restore();
}
