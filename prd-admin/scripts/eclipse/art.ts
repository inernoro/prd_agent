import { forEachStar } from '../../src/components/ui/eclipse/stars';
import { smooth, source, tau } from './math';
export { switches } from './paint';

// 双倍以上的采样密度。亮端有细而实的光核，尾端同时收细、变暗。
export function trails(cool: boolean) {
  const canvas = document.createElement('canvas');
  const size = 2048;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(size / 2, size / 2);
  ctx.globalCompositeOperation = 'lighter';
  const random = source(cool ? 92854 : 2227);
  const palette = cool
    ? ['#8c99ff', '#ad7aff', '#ff5f9d', '#9471ff', '#b3bdff']
    : ['#ffa24b', '#ffd494', '#ff775a', '#ff486a', '#ffc08d'];

  function streak(angle: number, r: number, length: number, width: number, hue: string, alpha: number) {
    const d = (r * size) / 2;
    ctx.save();
    ctx.translate(d * Math.cos(angle), d * Math.sin(angle));
    ctx.rotate(angle - Math.PI / 2 - 0.32);
    const tail = ctx.createLinearGradient(0, 0, length, 0);
    tail.addColorStop(0, '#fff4e6');
    tail.addColorStop(0.16, hue);
    tail.addColorStop(1, hue + '24');
    ctx.globalAlpha = alpha;
    ctx.fillStyle = tail;
    ctx.beginPath();
    ctx.moveTo(0, -width / 2);
    ctx.lineTo(length, 0);
    ctx.lineTo(0, width / 2);
    ctx.arc(0, 0, width / 2, Math.PI / 2, Math.PI * 1.5);
    ctx.fill();
    ctx.restore();
  }

  // 金红螺旋逐渐冷却。外围短轨的位置与停下来的星点一一对应。
  for (let i = 0; i < (cool ? 1020 : 1380); i++) {
    const r = 0.085 + 0.9 * random() ** 0.86;
    const mist = random() < (cool ? 0.32 : 0.19);
    const phase = mist
      ? random() * tau
      : (random() + random() + random() - 1.5) * (cool ? 0.72 : 0.42 + r * 0.13);
    const angle = ((i % 3) * tau) / 3 - 1.35 * Math.log(r) + phase;
    const length = (cool ? 0.55 : 1) * (17 + random() * 43) * (0.56 + 0.81 * r) * (mist ? 0.56 : 1);
    const width = (1.8 + random() ** 2 * 2.7) * (cool ? 0.78 : 1);
    const fade = smooth(0.084, 0.17, r) * smooth(0.98, 0.69, r);
    const alpha = fade * (mist ? 0.64 : 1) * (0.66 + random() * 0.34);
    streak(angle, r, length, width, palette[Math.floor(random() * palette.length)], alpha);
  }
  if (cool)
    forEachStar((angle, r, energy, tint) => {
      streak(
        angle,
        r,
        5 + energy * 10 + tint * 5,
        1.3 + 1.7 * energy,
        palette[Math.floor(tint * palette.length)],
        0.45 + energy * 0.55,
      );
    });
  // 先限制调色板，再无损存储。保留细轨的透明轮廓，避免有损色度采样把它们抹开。
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    data[i] = Math.round(data[i] / 16) * 16;
    data[i + 1] = Math.round(data[i + 1] / 16) * 16;
    data[i + 2] = Math.round(data[i + 2] / 16) * 16;
    data[i + 3] = Math.round(data[i + 3] / 8) * 8;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}
