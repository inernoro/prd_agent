import { clamp, mix, smooth, source, tau } from './math';
import { paintMoon } from './moon';

type Context = CanvasRenderingContext2D;
const rgb = (v: number[], a = 1) => 'rgba(' + v[0] + ',' + v[1] + ',' + v[2] + ',' + clamp(a) + ')';
const blend = (a: number[], b: number[], t: number) => a.map((x, i) => mix(x, b[i], t));
const between = (a: number[], b: number[], c: number[], t: number) =>
  t < 0.5 ? blend(a, b, t * 2) : blend(b, c, t * 2 - 1);
const rng = source(59803);
const stars = Array.from({ length: 400 }, () => ({
  x: rng(),
  y: rng(),
  r: rng() ** 7,
  f: rng(),
  k: rng(),
  phase: rng() * tau,
}));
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

// 一格对应 192 × 85⅓ 的实际开关，外圈日晕交给 CSS。所有帧共用同一圆心。
function paintSwitch(g: Context, pos: number) {
  const night = smooth(0.43, 0.995, pos);
  const w = 192,
    h = w / 2.25,
    W = 192,
    H = 192 / 2.25,
    pixelRatio = 1.5;
  const x = (W - w) / 2,
    y = (H - h) / 2,
    D = w - h,
    R = h * 0.442;
  const X = W / 2 + D / 2,
    Y = H / 2;
  const shade = between([234, 231, 228], [137, 148, 180], [15, 17, 22], night);
  g.scale(pixelRatio, pixelRatio);
  g.fillStyle = rgb(shade);
  g.fillRect(0, 0, W, H);
  const day = 1 - night,
    cx = X - D * (1 - pos),
    cy = Y - h * 0.023 * Math.sin(Math.PI * pos);
  const cover = smooth(0.913, 0.999, pos);
  const light = (0.28 + 0.72 * day) * (1 - cover);
  const starLevel = smooth(0.61, 0.993, night);
  recess(g, x, y, w, h, shade, night, pixelRatio);
  if (night > 0.6) {
    g.save();
    g.clip(path(x, y, w, h));
    g.translate(x, y);
    nightSky(g, w, h, starLevel * 1.64, 1);
    g.restore();
  }
  if (day > 0.001 || cover < 1) {
    g.save();
    g.globalAlpha = 0.59;
    glow(g, X, Y, [255, 172, 68], R * 3.45, light * 0.18);
    glow(g, X, Y, [255, 251, 233], R * 3.33, light * day * 0.98, 0.59);
    glow(g, X, Y, [255, 255, 246], R * 1.83, light * 0.91, 0.42);
    g.restore();
  }
  const projected = paintMoon(
    2 * R * pixelRatio,
    pos,
    Math.pow(light, 0.78),
    night,
    cover,
    smooth(0.9, 1, pos),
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
  corona(g, X, Y, R, cover, 0);
  if (projected) g.drawImage(projected, cx - R, cy - R, 2 * R, 2 * R);
  else circle(g, cx, cy, R, rgb(blend([185, 187, 193], [15, 16, 19], night)));
  if (cover > 0) {
    g.lineWidth = Math.max(0.94, R * 0.009);
    g.strokeStyle = rgb([255, 245, 224], cover * 0.61);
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

  const span = 2.3,
    len = R * span;
  const fall = g.createRadialGradient(X, Y, 0, X, Y, len);
  fall.addColorStop(0, 'white');
  fall.addColorStop(1.2 / span, 'white');
  fall.addColorStop(1.82 / span, rgb([255, 255, 255], 0.23));
  fall.addColorStop(0.8, rgb([255, 255, 255], 0.04));
  fall.addColorStop(1, 'transparent');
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

export function switches() {
  const sheet = document.createElement('canvas'),
    cell = document.createElement('canvas');
  cell.width = 288;
  cell.height = 128;
  sheet.width = 6 * cell.width;
  sheet.height = 6 * cell.height;
  const g = sheet.getContext('2d')!,
    tile = cell.getContext('2d')!;
  for (let i = 0; i < 36; i++) {
    tile.reset();
    paintSwitch(tile, i / 35);
    g.drawImage(cell, (i % 6) * cell.width, Math.floor(i / 6) * cell.height);
  }
  return sheet;
}

export function starlight() {
  const field = document.createElement('canvas');
  field.width = field.height = 560;
  nightSky(field.getContext('2d')!, 560, 560, 1.42, 1);
  return field;
}
