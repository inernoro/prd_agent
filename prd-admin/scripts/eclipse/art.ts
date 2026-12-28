import { smooth, source, tau } from './math';
export { switches, starlight } from './paint';

// 火花和冷色余迹各画一次。三条对数螺线共享卷曲方向，外围逐渐散开成独立的星尘。
export function trails(cool: boolean) {
  const canvas = document.createElement('canvas');
  const size = 960;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(size / 2, size / 2);
  ctx.lineCap = 'round';
  ctx.globalCompositeOperation = 'lighter';
  const rand = source(cool ? 92854 : 2227);
  const palette = cool
    ? ['#90C3FF', '#e59dff', '#FF8BB6', '#ACA6FF', '#FFCEE0']
    : ['#FFB054', '#FFE5AE', '#FF8F48', '#FF7568', '#FFF1CA'];
  for (let i = 0; i < (cool ? 1660 : 1350); i++) {
    const r = 0.085 + 0.9 * rand() ** 0.86;
    const mist = rand() < (cool ? 0.36 : 0.22);
    const phase = mist ? rand() * tau : (rand() + rand() + rand() - 1.5) * (cool ? 0.65 : 0.42 + r * 0.13);
    const angle = ((i % 3) * tau) / 3 - 1.35 * Math.log(r) + phase;
    const d = r * size * 0.5;
    const len = (cool ? 0.52 : 1) * (5 + rand() * 17) * (0.54 + 0.77 * r) * (mist ? 0.42 : 1);
    const spread = (rand() * 0.38 + 0.17) * len;
    const w = (0.53 + rand() ** 2 * 1.36) * (cool ? 0.86 : 1);
    const fade = smooth(0.084, 0.17, r) * smooth(0.98, 0.69, r);
    const a = fade * (mist ? 0.48 : 1) * (0.46 + rand() * 0.54);
    const hue = palette[Math.floor(rand() * palette.length)];
    ctx.strokeStyle = hue;
    function stroke(start: number, end: number, width: number, alpha: number) {
      ctx.beginPath();
      ctx.lineWidth = width;
      ctx.globalAlpha = a * alpha;
      for (const u of [start, (start + end) / 2, end]) {
        const t = angle - (u * len) / d;
        const radius = d - u * spread;
        ctx.lineTo(radius * Math.cos(t), radius * Math.sin(t));
      }
      ctx.stroke();
    }
    if (w > 1.1) stroke(0, 1, w * 3.8, 0.11);
    stroke(0, 1, w, 0.65);
    stroke(0, 0.54, w * 0.82, 0.68);
    if (w > 1.28) stroke(0, 0.14, w * 1.04, 0.64);
  }
  return canvas;
}
