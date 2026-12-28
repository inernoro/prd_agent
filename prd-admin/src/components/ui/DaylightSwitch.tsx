import { useLayoutEffect, useRef, type PointerEvent } from 'react';
import type { ThemeTransitionOrigin } from '@/lib/themeTransition';
import { useReducedMotion } from '@/lib/useReducedMotion';
import { clamp, dragFrame, eclipseMotion, rest, type EclipseFrame } from './eclipse/motion';
import { paintEclipse } from './eclipse/paint';
import './DaylightSwitch.css';

type Props = {
  dark: boolean;
  compact?: boolean;
  onSelectMode: (mode: 'light' | 'dark', origin: ThemeTransitionOrigin) => void;
};

type Drag = { id: number; x: number; from: number; distance: number; moved: boolean };

// 帧状态只用于绘制，明暗偏好和随系统变化仍由外层控制。
function mountEclipse(canvas: HTMLCanvasElement, initial: boolean) {
  const ctx = canvas.getContext('2d');
  const button = canvas.parentElement!;
  canvas.hidden = !ctx;
  let frame = rest(initial);
  let request = 0;
  let width = 0,
    height = 0;

  function draw(next: EclipseFrame) {
    frame = next;
    if (ctx) paintEclipse(ctx, width, height, frame);
  }

  function resize() {
    const box = button.getBoundingClientRect();
    if (box.width === width && box.height === height) return;
    width = box.width;
    height = box.height;
    draw(frame);
  }

  const observer = new ResizeObserver(resize);
  observer.observe(button);
  resize();

  // 部分浏览器在页面快照期间把点击发给 html。只接回正在切换的本按钮范围内的点击。
  function snapshotClick(event: MouseEvent) {
    if (
      event.target !== document.documentElement ||
      !('activeViewTransition' in document && document.activeViewTransition)
    )
      return;
    const { left, right, top, bottom } = button.getBoundingClientRect();
    if (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom)
      button.click();
  }

  function stop() {
    cancelAnimationFrame(request);
    document.removeEventListener('click', snapshotClick);
  }

  function play(dark: boolean, burst: boolean) {
    stop();
    if (burst) document.addEventListener('click', snapshotClick);
    const motion = eclipseMotion(frame, dark, burst);
    const start = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - start);
      draw(motion.at(elapsed));
      if (elapsed < motion.duration) request = requestAnimationFrame(tick);
      else stop();
    };
    request = requestAnimationFrame(tick);
  }

  return {
    get frame() {
      return frame;
    },
    preview(next: EclipseFrame) {
      stop();
      draw(next);
    },
    play,
    dispose() {
      stop();
      observer.disconnect();
    },
  };
}

export function DaylightSwitch({ dark, compact, onSelectMode }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof mountEclipse>>();
  const drag = useRef<Drag>();
  const dragged = useRef(false);
  const reduced = useReducedMotion();
  const current = useRef(dark);

  useLayoutEffect(() => {
    const drawing = mountEclipse(canvas.current!, current.current);
    scene.current = drawing;
    return () => drawing.dispose();
  }, []);

  useLayoutEffect(() => {
    if (reduced || current.current !== dark) {
      drag.current = undefined;
      if (reduced || document.hidden) scene.current?.preview(rest(dark));
      else scene.current?.play(dark, true);
      current.current = dark;
    }
  }, [dark, reduced]);

  function select(next: boolean, button: HTMLButtonElement) {
    if (next === dark) {
      if (!reduced && dragged.current) scene.current?.play(dark, false);
      return;
    }
    const box = button.getBoundingClientRect();
    const motion = eclipseMotion(scene.current?.frame ?? rest(dark), next);
    onSelectMode(next ? 'dark' : 'light', {
      clientX: box.right - box.height / 2,
      clientY: box.top + box.height / 2,
      revealDelay: motion.revealDelay,
    });
  }

  function slide(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (!active || event.pointerId !== active.id) return;
    const dx = event.clientX - active.x;
    if (!active.moved && Math.abs(dx) < 4) return;
    active.moved = true;
    const position = clamp(active.from + dx / active.distance);
    if (!reduced) scene.current?.preview(dragFrame(position));
    return position;
  }

  function cancel(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== event.pointerId) return;
    if (drag.current.moved) scene.current?.preview(rest(dark));
    drag.current = undefined;
  }

  return (
    <button
      type="button"
      className={compact ? 'daylight-switch compact' : 'daylight-switch'}
      aria-label="夜间模式"
      role="switch"
      aria-checked={dark}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        const button = event.currentTarget;
        const box = button.getBoundingClientRect();
        dragged.current = false;
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          from: scene.current?.frame.pos ?? Number(dark),
          distance: Math.max(1, box.width - box.height),
          moved: false,
        };
        button.setPointerCapture(event.pointerId);
      }}
      onPointerMove={slide}
      onPointerUp={(event) => {
        if (event.pointerId !== drag.current?.id) return;
        const position = slide(event);
        drag.current = undefined;
        if (position === undefined) return;
        dragged.current = true;
        select(position >= 0.5, event.currentTarget);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(event) => {
        // 拖动松手已经提交，保留原生点击、空格、回车和辅助技术激活。
        if (event.detail && dragged.current) return;
        select(!dark, event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        select(event.key === 'ArrowRight', event.currentTarget);
      }}
    >
      <canvas ref={canvas} aria-hidden="true" />
    </button>
  );
}
