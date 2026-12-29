export const clamp = (v: number) => Math.min(1, Math.max(0, v));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => t * t * (3 - 2 * t);
export const smooth = (a: number, b: number, t: number) => ease(clamp((t - a) / (b - a)));
export const tau = Math.PI * 2;

// 同一位置的月坑和星点在重绘、反向播放时保持一致。
export function source(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
