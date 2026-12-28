import { clamp, ease, mix, smooth, source, tau } from './motion';

// 用周期高度场模拟月面。月球滚动时只移动经度，根据月坑法线和太阳方位重新求光。
function buildTerrain() {
  const w = 512,
    h = w >> 1,
    mask = w - 1,
    size = w * h,
    rand = source(238141);
  const height = new Float32Array(size),
    diffuse = new Float32Array(size);
  // 周期噪声让月球转过经线时看不到接缝。
  function noise(field: Float32Array, step: number, amp: number) {
    const cols = w / step,
      rows = h / step,
      a = Float32Array.from({ length: cols * (rows + 1) }, () => rand() * 2 - 1);
    for (let y = 0; y < h; y++) {
      const j = Math.floor(y / step) * cols,
        s = ease((y % step) / step);
      for (let x = 0; x < w; x++) {
        const i = Math.floor(x / step),
          k = (i + 1) % cols,
          t = ease((x % step) / step);
        field[y * w + x] +=
          amp * mix(mix(a[j + i], a[j + k], t), mix(a[j + i + cols], a[j + k + cols], t), s);
      }
    }
  }
  for (const [n, v] of [
    [64, 0.76],
    [32, 0.6],
    [16, 0.37],
    [8, 0.25],
    [4, 0.14],
    [2, 0.08],
    [1, 0.065],
  ])
    noise(diffuse, n, v);
  for (const [n, v] of [
    [16, 0.21],
    [8, 0.095],
    [4, 0.053],
    [2, 0.025],
    [1, 0.011],
  ])
    noise(height, n, v);
  for (let i = 0; i < size; i++)
    diffuse[i] = 0.91 + 0.095 * diffuse[i] + 0.087 * smooth(-0.2, 0.35, diffuse[i]) + 0.028 * (rand() - 0.5);
  function crater(cx: number, cy: number, r: number, depth: number) {
    const cos = Math.max(0.17, Math.sin((cy / h) * Math.PI)),
      rx = r / cos,
      phase = rand() * tau;
    for (let y = Math.max(1, Math.floor(cy - r * 1.58)); y < Math.min(h - 1, cy + r * 1.58); y++) {
      for (let x = Math.floor(cx - rx * 1.58); x <= cx + rx * 1.58; x++) {
        const u = (x - cx) / rx,
          v = (y - cy) / r,
          angle = Math.atan2(v, u);
        const d =
          Math.sqrt(u * u + v * v) *
          (1 + 0.038 * Math.sin(angle * 4 + phase) + 0.024 * Math.cos(angle * 6 - phase));
        if (d > 1.55) continue;
        const i = y * w + (x & mask);
        const wall = smooth(0.18, 0.93, d),
          rim = Math.exp(-Math.pow((d - 0.99) / 0.184, 2));
        const peak = r > 5 ? 0.06 * Math.exp(-d * d * 65) : 0;
        height[i] += r * depth * (-0.277 * (1 - wall) + 0.081 * rim + peak);
        diffuse[i] += depth * (-0.055 * (1 - wall) + 0.05 * rim);
      }
    }
  }
  for (let i = 0; i < 1300; i++) {
    const r = 0.55 + Math.pow(rand(), 5) * 2.3;
    crater(w * rand(), h * (0.09 + 0.82 * rand()), r, 0.15 + rand() * 0.75);
  }
  for (let i = 0; i < 235; i++)
    crater(w * rand(), h * (0.08 + 0.84 * rand()), 2 + rand() ** 3 * 8, 0.08 + rand() * 0.38);
  const landmarks = [
    [0.52, -0.34, 0.086],
    [0.43, -0.45, 0.048],
    [0.57, -0.56, 0.035],
    [-0.21, 0.15, 0.05],
    [-0.34, 0.51, 0.036],
    [0.29, 0.34, 0.045],
    [-0.59, -0.06, 0.074],
    [-0.82, 0.35, 0.055],
    [0.08, -0.62, 0.073],
    [0.46, 0.12, 0.024],
    [-0.54, -0.42, 0.047],
    [0.08, 0.65, 0.038],
    [0.01, 0.36, 0.023],
  ];
  for (const [x, y, r] of landmarks)
    crater(
      w / 2 + (Math.asin(x / Math.sqrt(1 - y * y)) * w) / tau,
      h / 2 + (Math.asin(y) * w) / tau,
      (r * w) / tau,
      0.88,
    );
  const slopeX = new Float32Array(size),
    slopeY = new Float32Array(size);
  for (let y = 1; y < h - 1; y++) {
    const scale = 0.55 / Math.max(0.25, Math.sin((y * Math.PI) / h));
    for (let x = 0; x < w; x++) {
      const i = w * y + x;
      slopeX[i] = (height[y * w + ((x - 1) & mask)] - height[y * w + ((x + 1) & mask)]) * scale;
      slopeY[i] = (height[i - w] - height[i + w]) * 0.55;
    }
  }
  return { w, h, mask, diffuse, slopeX, slopeY };
}

let terrain: ReturnType<typeof buildTerrain> | undefined;

// 同一尺寸的球面投影只算一次，不在每一帧重复执行反三角函数。
function project(size: number) {
  const { w, h } = (terrain ??= buildTerrain());
  const tex = document.createElement('canvas');
  tex.width = tex.height = size;
  const cx = tex.getContext('2d');
  if (!cx) return;
  let count = 0;
  const f = () => new Float32Array(size * size);
  const points = new Uint32Array(size * size),
    longitude = f();
  const X = f(),
    Y = f(),
    Z = f(),
    side = f(),
    top = f(),
    row = f(),
    latitudeCos = f();
  const pix = cx.createImageData(size, size);
  for (let j = 0; j < size; j++)
    for (let i = 0; i < size; i++) {
      const x = (2 * i + 1) / size - 1,
        y = (2 * j + 1) / size - 1,
        dd = x * x + y * y;
      if (dd >= 1) continue;
      const z = Math.sqrt(1 - dd),
        len = Math.sqrt(1 - y * y),
        k = count++;
      points[k] = (j * size + i) * 4;
      X[k] = x;
      Y[k] = y;
      Z[k] = z;
      longitude[k] = w / 2 + (Math.atan2(x, z) * w) / tau;
      row[k] = Math.min(h - 2, Math.max(1, Math.round(h / 2 + (Math.asin(y) * w) / tau))) * w;
      side[k] = z / len;
      top[k] = x / len;
      latitudeCos[k] = len;
      pix.data[points[k] + 3] = 255 * clamp(((1 - Math.sqrt(dd)) * size) / 2 + 0.42);
    }

  return { tex, cx, pix, points, longitude, X, Y, Z, side, top, row, latitudeCos, count };
}

// 只保留开关和特写各一份投影。镜头移回按钮时不重新建表，也不会随窗口尺寸累积。
let small: ReturnType<typeof project>;
let large: ReturnType<typeof project>;

export function paintMoon(
  diameter: number,
  travel: number,
  light: number,
  night: number,
  cover: number,
  warm: number,
) {
  const size = Math.max(64, Math.min(288, Math.ceil(diameter / 8) * 8));
  let sphere = size <= 160 ? small : large;
  if (sphere?.tex.width !== size) {
    sphere = project(size);
    if (size <= 160) small = sphere;
    else large = sphere;
  }
  if (!sphere || !terrain) return;
  const { tex, cx, pix, points, longitude, X, Y, Z, side, top, row, latitudeCos, count } = sphere;
  const { w, mask, diffuse, slopeX, slopeY } = terrain;
  const shift = (-travel * 2.44 * w) / tau,
    pixels = pix.data;
  const ambient = 1 - night,
    rim = Math.pow(1 - cover, 0.6),
    dayTint = smooth(0.1, 0.85, night) * (1 - smooth(0.85, 1, night));
  const dirZ = -0.35 - 0.65 * travel,
    dirX = Math.sqrt(1 - dirZ * dirZ);
  for (let k = 0; k < count; k++) {
    const u = longitude[k] + shift,
      a = Math.floor(u),
      p = row[k] + (a & mask),
      q = row[k] + ((a + 1) & mask),
      t = u - a;
    const albedo = diffuse[p] + t * (diffuse[q] - diffuse[p]);
    const du = slopeX[p] + t * (slopeX[q] - slopeX[p]),
      dv = slopeY[p] + t * (slopeY[q] - slopeY[p]);
    const x = X[k],
      y = Y[k],
      z = Z[k],
      c = side[k],
      s = top[k];
    const inv = 1 / Math.sqrt(1 + du * du + dv * dv);
    const nx = (x + du * c - dv * s * y) * inv,
      ny = (y + dv * latitudeCos[k]) * inv,
      nz = (z - du * s - dv * c * y) * inv;
    const sky = Math.max(0, 0.12 * nx - 0.53 * ny + 0.63 * nz);
    const base = albedo * (95 + 108 * sky + 11 * nz);
    const cosine = nx * dirX + nz * dirZ - 0.048 * ny;
    const reflected = Math.max(0, (x - 0.32) * 1.22) * (0.46 + 0.54 * rim);
    const front = clamp((x * dirX + z * dirZ + 0.17) * 3.6);
    const incidence = clamp((cosine + 0.16) * 2.14) * front;
    const warmLight = light * (54 * reflected + 152 * incidence + 44 * Math.max(0, cosine)) * albedo;
    const frost = dayTint * base;
    const darkSide = warm * (2 + albedo * (7 + 24 * sky)) + (1 - warm) * (4 + 7 * sky) * albedo;
    const duskLight = albedo * (1 - cover) * 3.7 * rim;
    const silhouette = (z < 0.42 ? (1 - z * 2.38) ** 3 : 0) * cover * 19;
    const v = points[k],
      lum = base * ambient + darkSide * night + duskLight + silhouette;
    pixels[v] = lum + warmLight * 1.1 - frost * 0.045;
    pixels[v + 1] = lum * 1.002 + warmLight * 0.824 + night * 2.4 + frost * 0.016;
    pixels[v + 2] = lum * 1.011 + warmLight * 0.508 + night * 10.5 + frost * 0.125;
  }
  cx.putImageData(pix, 0, 0);
  return tex;
}
