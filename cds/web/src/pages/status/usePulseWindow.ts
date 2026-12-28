import { useLayoutEffect, useState, type RefObject } from 'react';

export interface PulseWindow {
  first: number;
  end: number;
  height: number;
  stride: number;
  top: number;
  left: number;
  width: number;
}

// Keep all buttons in keyboard and scroll order. Render the contents of rows
// near the viewport and keep row zero as a size reference for zoom/compact mode.
const overscan = 3;
export function spacerHeight(area: PulseWindow | undefined, index: number) {
  return area && index > 0 && (index < area.first - overscan || index >= area.end + overscan) ? area.height : undefined;
}

export function sameWindow(a: PulseWindow, b: PulseWindow) {
  return a.first === b.first && a.end === b.end && a.height === b.height && a.stride === b.stride
    && a.top === b.top && a.left === b.left && a.width === b.width;
}

/** Each list has uniform single-line rows. Cache their geometry on resize or
 * scroll, so a server snapshot never needs to force layout during React commit. */
export function usePulseWindow(root: RefObject<HTMLElement>, selector: '.pulse-table' | '.pulse-cards', hasRows: boolean, compact = false) {
  const [areas, setAreas] = useState<PulseWindow[]>([]);
  useLayoutEffect(() => {
    const board = root.current;
    if (!board || typeof ResizeObserver === 'undefined') return;
    if (!hasRows) { setAreas([]); return; }

    const panes = [...board.querySelectorAll<HTMLElement>(selector)];
    const update = () => {
      // A refresh can move or remove the original first item.
      const sample = board.querySelector<HTMLElement>('.pulse-slot, button.pulse-record');
      if (!sample) return;
      const box = board.getBoundingClientRect();
      // Read the layout height. A moving slot's transformed bounds can vary
      // by a fraction of a pixel and falsely invalidate every other lane.
      const style = getComputedStyle(sample);
      const height = parseFloat(style.height);
      const stride = height + parseFloat(style.marginBottom);
      if (!stride) return;
      const next = panes.map(pane => {
        // Empty lanes need a destination before the first ticket arrives.
        const stack = pane.querySelector('.pulse-stack') ?? sample;
        const clip = pane.getBoundingClientRect();
        const rect = stack.getBoundingClientRect();
        return {
          first: Math.max(0, Math.floor((clip.top - rect.top) / stride)),
          end: Math.ceil((clip.bottom - rect.top) / stride),
          height, stride, top: rect.top - box.top, left: rect.left - box.left, width: rect.width,
        };
      });
      setAreas(old => old.length === next.length && next.every((a, i) => sameWindow(a, old[i])) ? old : next);
    };
    const observer = new ResizeObserver(update);
    for (const pane of panes) {
      observer.observe(pane);
      pane.addEventListener('scroll', update, { passive: true });
    }
    update();
    return () => {
      observer.disconnect();
      for (const pane of panes) pane.removeEventListener('scroll', update);
    };
  }, [root, selector, hasRows, compact]);
  return areas;
}
