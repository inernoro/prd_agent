import { clamp, type Layout } from './ink';
import type { Target } from './ink';
import type { SignalPlayer } from './player';

type Point = { x: number; y: number };
type Drag = { start: Point; last: Point; mark?: Target; fact: number; moved: boolean };

type GestureHost = Pick<
  SignalPlayer,
  'canvas' | 'tooltip' | 'ink' | 'pan' | 'zoom' | 'activate' | 'fact' | 'toggle' | 'factLabel'
> & {
  ui: { paused: boolean };
  state: { inGap: boolean };
  drawing: { hits: [number, number, number][] };
  panel?: unknown;
  scrub?: (target: Target, x: number) => void;
};

export function attachGestures(player: GestureHost, signal: AbortSignal) {
  const { canvas, tooltip, ui } = player;
  const pointers = new Map<number, Point>();
  let drag: Drag | undefined;
  let pinch = 0;
  const point = (event: MouseEvent): Point => {
    const { L } = player.ink;
    const r = canvas.getBoundingClientRect();
    return { x: ((event.clientX - r.left) * L.w) / r.width, y: ((event.clientY - r.top) * L.h) / r.height };
  };
  const onGraph = (p: Point) => p.y >= player.ink.L.top && p.y < player.ink.L.tabsY;
  const separation = () => {
    const [a, b] = pointers.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  function findTarget(p: Point) {
    const { targets } = player.ink;
    for (let i = targets.length - 1; i >= 0; i--) {
      const q = targets[i];
      if (p.x >= q.x && p.x <= q.x + q.w && p.y >= q.y && p.y <= q.y + q.h) return q;
    }
  }
  function closest(p: Point) {
    if (!onGraph(p) || player.state.inGap) return -1;
    let best = player.ink.L.phone ? 22 ** 2 : 11 ** 2,
      hit = -1;
    for (const [x, y, index] of player.drawing.hits) {
      const d = (x - p.x) ** 2 + (y - p.y) ** 2;
      if (d < best) {
        best = d;
        hit = index;
      }
    }
    return hit;
  }
  function hide() {
    tooltip.hidden = true;
    canvas.style.cursor = 'default';
  }
  function hover(event: PointerEvent, p: Point) {
    const q = findTarget(p);
    const index = q ? -1 : closest(p);
    canvas.style.cursor = q || index !== -1 ? 'pointer' : onGraph(p) ? 'grab' : 'default';
    if (!ui.paused || (!q && index === -1)) {
      tooltip.hidden = true;
      return;
    }
    tooltip.textContent = index >= 0 ? player.factLabel(index) : (q?.name ?? '');
    tooltip.hidden = false;
    const r = canvas.getBoundingClientRect();
    const x = event.clientX - r.left,
      y = event.clientY - r.top;
    tooltip.style.left = clamp(x + 14, 4, r.width - tooltip.offsetWidth - 5) + 'px';
    tooltip.style.top =
      clamp(
        y + tooltip.offsetHeight + 20 > r.height ? y - tooltip.offsetHeight - 12 : y + 16,
        4,
        r.height - tooltip.offsetHeight - 5,
      ) + 'px';
  }
  canvas.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0 || player.panel) return;
      hide();
      const start = point(event);
      pointers.set(event.pointerId, start);
      canvas.setPointerCapture(event.pointerId);
      if (pointers.size > 1) {
        drag = undefined;
        pinch = separation();
        return;
      }
      const mark = findTarget(start);
      drag = { start, last: start, mark, fact: mark ? -1 : closest(start), moved: false };
    },
    { signal },
  );
  canvas.addEventListener(
    'pointermove',
    (event) => {
      if (player.panel) return;
      const p = point(event);
      if (pointers.has(event.pointerId)) pointers.set(event.pointerId, p);
      if (pointers.size > 1) {
        const [a, b] = pointers.values(),
          n = separation();
        if (n > 0 && pinch > 0) player.zoom(n / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
        pinch = n;
      } else if (drag) {
        if (!drag.moved && Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < 6) return;
        drag.moved = true;
        const { mark, last } = drag;
        if (mark && ['scrub', 'samples', 'step'].includes(mark.kind)) player.scrub?.(mark, p.x);
        else if (onGraph(drag.start)) player.pan(p.x - last.x, p.y - last.y);
        drag.last = p;
      } else if (event.pointerType !== 'touch') hover(event, p);
    },
    { signal },
  );
  canvas.addEventListener(
    'pointerup',
    (event) => {
      pointers.delete(event.pointerId);
      const hit = drag;
      drag = undefined;
      if (!hit || hit.moved || player.panel) return;
      if (hit.mark) player.activate(hit.mark, point(event).x);
      else if (hit.fact !== -1) player.fact(hit.fact);
      else if (onGraph(hit.start)) player.toggle();
    },
    { signal },
  );
  const cancel = (event: PointerEvent) => {
    if (pointers.delete(event.pointerId)) {
      drag = undefined;
      hide();
    }
  };
  canvas.addEventListener('pointercancel', cancel, { signal });
  canvas.addEventListener('lostpointercapture', cancel, { signal });
  canvas.addEventListener('pointerleave', hide, { signal });
  canvas.addEventListener(
    'wheel',
    (event) => {
      const p = point(event);
      if (!onGraph(p) || player.panel) return;
      event.preventDefault();
      hide();
      if (event.ctrlKey || event.metaKey) player.zoom(Math.exp(-event.deltaY * 0.004), p.x, p.y);
      else {
        const scale = player.ink.L.w / canvas.clientWidth;
        player.pan(-event.deltaX * scale, -event.deltaY * scale);
      }
    },
    { passive: false, signal },
  );
}

export function panField(
  ui: { zoom: number; shift: [number, number] },
  cam: { scale: number; x: number; y: number },
  size: Layout,
  dx: number,
  dy: number,
) {
  const move = (mid: number, prev: number, distance: number, extent: number, world: number) => {
    const lo = (mid - world * 1.12) * ui.zoom + prev,
      hi = (mid + world * 0.12) * ui.zoom + prev;
    return clamp(prev + (((distance * ui.zoom) / cam.scale) * world) / extent, lo, hi);
  };
  ui.shift = [move(cam.x, ui.shift[0], dx, size.gw, 1000), move(cam.y, ui.shift[1], dy, size.gh, 780)];
}
