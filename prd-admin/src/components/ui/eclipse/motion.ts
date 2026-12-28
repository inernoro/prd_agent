export const clamp = (value: number) => Math.min(1, Math.max(0, value));

// 月面接触与星轨独立。天亮和收轨共用起点，星空停留时保持夜色。
export const contactMs = 1300;
export const eclipseMs = 2000;
export const starsSettleAt = 1870;
export const starsFadeAt = starsSettleAt + 2200;
export const nightSkyMs = starsFadeAt + 2000;
export const dawnGatherAt = 2300;
export const revealAt = (dark: boolean) => (dark ? 334 : dawnGatherAt);

// 6 × 6 的月面序列，见 scripts/eclipse/bake.mjs。只移裁切窗口里的图片，外框保持原位。
const columns = 6;
const last = columns * columns - 1;
const indexOf = (pos: number) => Math.round(clamp(pos) * last);

export function tile(pos: number) {
  const i = indexOf(pos);
  return (
    'translate(' +
    (-(i % columns) * 100) / columns +
    '%, ' +
    (-Math.floor(i / columns) * 100) / columns +
    '%)'
  );
}

export function rollMoon(image: HTMLImageElement, from: number, dark: boolean, quick: boolean) {
  const to = Number(dark);
  const steps = Math.abs(indexOf(from) - indexOf(to));
  image.style.transform = tile(to);
  if (!steps || !image.animate) return;
  const frames = Array.from({ length: steps + 1 }, (_, i) => ({
    transform: tile(from + ((to - from) * i) / steps),
    easing: 'steps(1, end)',
  }));
  return image.animate(frames, {
    duration: quick ? 180 : 466,
    delay: quick || dark ? 0 : 535,
    easing: 'cubic-bezier(.36, 0, .32, 1)',
    fill: 'backwards',
  });
}
