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
  /** 从原位到特写的镜头进度，两个方向都在原位结束。 */
  zoom: number;
};

export function rest(dark: boolean): EclipseFrame {
  const value = Number(dark);
  return { pos: value, night: value, t: value, energy: 0, returning: false, zoom: 0 };
}

export function dragFrame(pos: number): EclipseFrame {
  return {
    pos,
    night: smooth(0.44, 1, pos),
    t: 0,
    energy: 0,
    zoom: 0,
    returning: false,
  };
}

// 在特写铺满视口时才揭开新页面。偏好照常在 View Transition 更新回调内提交。
export const zoomInMs = 320;

export function eclipseMotion(from: EclipseFrame, dark: boolean, burst = true) {
  const to = Number(dark);
  const gap = Math.abs(from.pos - to);
  const returning = !dark;
  // 连点反向时直接从当前画面退回，避免重播一次完整特写。
  const closing = !burst || from.zoom > 0;
  const duration = closing ? 170 + gap * 210 + from.zoom * 170 : 2400;

  function at(elapsed: number): EclipseFrame {
    if (elapsed >= duration) return rest(dark);
    if (elapsed <= 0) return from;
    const u = elapsed / duration;
    if (closing) {
      const p = ease(u);
      return {
        ...from,
        pos: mix(from.pos, to, p),
        night: mix(from.night, to, p),
        zoom: from.zoom * (1 - p),
        energy: from.energy * smooth(0.5, 0, u),
      };
    }

    // 夜幕落下前先滚过月面、露出最后一线日光。天亮时先收回远处的星轨，再移开月球。
    const zoom = smooth(0, zoomInMs, elapsed) * smooth(1, 0.82, u);
    const travel = dark
      ? smooth(0.045, 0.425, u)
      : 0.22 * smooth(0.2, 0.385, u) + 0.78 * smooth(0.425, 0.765, u);
    const pos = mix(from.pos, to, travel);
    const night = mix(from.night, to, dark ? smooth(0.24, 0.407, u) : smooth(0.32, 0.72, u));
    const progress = dark ? clamp((u - 0.3) / 0.56) : clamp((u - 0.12) / 0.64);
    return {
      pos,
      night,
      zoom,
      t: dark ? progress : 1 - progress,
      energy: progress > 0 && progress < 1 ? 1 : 0,
      returning,
    };
  }

  return { duration, at };
}
