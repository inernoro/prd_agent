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

export type EclipseFrame = {
  pos: number;
  night: number;
  /** 星轨从日冕到远处的进度 */
  t: number;
  energy: number;
  returning: boolean;
};

export function rest(dark: boolean): EclipseFrame {
  const value = Number(dark);
  return { pos: value, night: value, t: value, energy: 0, returning: false };
}

export function dragFrame(pos: number): EclipseFrame {
  return {
    pos,
    night: smooth(0.44, 1, pos),
    t: 0.12 * smooth(0.56, 1, pos),
    energy: 0.8 * smooth(0.75, 0.99, pos),
    returning: false,
  };
}

// 拖过一段后只补剩余路程。入夜先合拢再放出星轨，天亮时星轨逆向收束。
export function eclipseMotion(from: EclipseFrame, dark: boolean, burst = true) {
  const to = Number(dark);
  const gap = Math.abs(from.pos - to);
  const move = burst ? (dark ? 455 : 590) * (0.22 + 0.78 * Math.sqrt(gap)) : 170 + gap * 210;
  const delay = dark ? move * smooth(0, 0.7, gap) * 0.61 : 0;
  const stars = dark ? 1110 : 995;
  const duration = burst ? delay + stars : move;
  const revealDelay = move * (dark ? 0.52 : 0.17);

  function at(elapsed: number): EclipseFrame {
    if (elapsed >= duration) return rest(dark);
    const u = clamp(elapsed / move);
    const pos = mix(from.pos, to, ease(u));
    const night = mix(from.night, to, smooth(dark ? 0.58 * (1 - from.pos) : 0.27, 1, u));
    if (!burst || elapsed < delay) {
      return { ...from, pos, night, energy: from.energy * (1 - smooth(0, burst ? delay : move, elapsed)) };
    }
    const t = clamp((elapsed - delay) / stars);
    return {
      pos,
      night,
      t: dark ? t : 1 - t,
      energy: dark ? 1 : smooth(0.12, 0.6, from.pos),
      returning: !dark,
    };
  }

  return { duration, revealDelay, at };
}
