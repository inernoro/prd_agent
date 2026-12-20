import { useLayoutEffect, useRef } from 'react';

/** 只移动选中项的底色，文字和可点范围始终在最终位置。 */
export function useSelectionGlide(value: string | null) {
  const marker = useRef<HTMLSpanElement>(null);
  const last = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const surface = marker.current;
    const current = surface?.parentElement;
    const previous = last.current;
    last.current = current ?? null;
    if (!surface?.animate || !current || !previous || previous === current
      || previous.parentElement !== current.parentElement
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    // 不记录旧像素坐标。旋转屏幕、标签变宽或横向滚动后，用同一时刻的两个位置。
    const from = previous.getBoundingClientRect();
    const to = current.getBoundingClientRect();
    if (!from.width || !to.width || Math.abs(from.top - to.top) > 2) return;
    const delta = from.left - to.left + (from.width - to.width) / 2;
    const movement = surface.animate([
      { transform: `translateX(${delta}px) scaleX(${from.width / to.width})` },
      { transform: 'translateX(0) scaleX(1)' },
    ], { duration: 215, easing: 'cubic-bezier(.2,.8,.22,1)' });
    return () => movement.cancel();
  }, [value]);

  return marker;
}
