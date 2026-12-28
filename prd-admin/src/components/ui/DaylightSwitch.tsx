import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type PointerEvent } from 'react';
import type { ThemeTransitionOrigin } from '@/lib/themeTransition';
import { useReducedMotion } from '@/lib/useReducedMotion';
import { resolveThemeMode, type MobileThemeMode } from '@/stores/mobileThemeStore';
import { zoomInMs, clamp, dragFrame, eclipseMotion, rest, type EclipseFrame } from './eclipse/motion';
import { createStage, paintEclipse } from './eclipse/paint';
import './DaylightSwitch.css';

type Props = {
  dark: boolean;
  compact?: boolean;
  onSelectMode: (mode: MobileThemeMode, origin: ThemeTransitionOrigin) => void;
};

export type DaylightSwitchHandle = { selectMode: (mode: MobileThemeMode) => void };

type Drag = { id: number; x: number; from: number; distance: number; moved: boolean };

// 帧状态只用于绘制，明暗偏好和随系统变化仍由外层控制。
function mountEclipse(canvas: HTMLCanvasElement, initial: boolean) {
  const ctx = canvas.getContext('2d');
  const button = canvas.parentElement!;
  canvas.hidden = !ctx;
  let frame = rest(initial);
  let request = 0;
  let stage:
    | { layer: HTMLCanvasElement; ctx: CanvasRenderingContext2D; view: ReturnType<typeof createStage> }
    | undefined;
  let destination = initial;
  let width = 0,
    height = 0;

  function draw(next: EclipseFrame) {
    frame = next;
    if (stage) paintEclipse(stage.ctx, width, height, frame, stage.view);
    else if (ctx) paintEclipse(ctx, width, height, frame);
  }

  function resize() {
    const box = button.getBoundingClientRect();
    if (box.width === width && box.height === height) return;
    width = box.width;
    height = box.height;
    if (stage) finish();
    else draw(frame);
  }

  const observer = new ResizeObserver(resize);
  observer.observe(button);
  resize();

  // 快照期间 Chrome 也可能将点击发给 html。原开关可连点，点其余画面跳过特写，
  // 防止意外操作被星空遮住的设置项。
  function sceneClick(event: MouseEvent) {
    if (!stage || (event.target !== stage.layer && event.target !== document.documentElement)) return;
    const controls = button.closest('[data-daylight-controls]')?.querySelectorAll('button') ?? [button];
    for (const target of controls) {
      const { left, right, top, bottom } = target.getBoundingClientRect();
      if (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom) {
        target.click();
        return;
      }
    }
    finish();
  }

  function stop() {
    cancelAnimationFrame(request);
    document.removeEventListener('click', sceneClick);
    document.removeEventListener('keydown', escape);
    document.removeEventListener('visibilitychange', finish);
    window.removeEventListener('resize', finish);
    window.removeEventListener('scroll', finish, true);
    stage?.layer.remove();
    stage = undefined;
    canvas.style.visibility = '';
  }

  function finish() {
    stop();
    draw(rest(destination));
  }

  function escape(event: KeyboardEvent) {
    if (event.key === 'Escape' || event.key === 'Tab') finish();
  }

  function play(dark: boolean, burst: boolean) {
    if (!stage || !burst) stop();
    else cancelAnimationFrame(request);
    destination = dark;
    if (!ctx) return finish();
    if (burst && !stage) {
      const box = button.getBoundingClientRect();
      if (!box.width || !box.height || box.bottom <= 0 || box.top >= window.innerHeight) return finish();
      // 脱离设置列表的滚动裁剪，不改变原按钮的尺寸、焦点和命中范围。
      const layer = document.createElement('canvas');
      layer.className = 'daylight-eclipse';
      layer.setAttribute('aria-hidden', 'true');
      const context = layer.getContext('2d');
      if (!context) return finish();
      stage = { layer, ctx: context, view: createStage(box) };
      canvas.style.visibility = 'hidden';
      document.body.append(layer);
      document.addEventListener('click', sceneClick);
      document.addEventListener('keydown', escape);
      document.addEventListener('visibilitychange', finish);
      window.addEventListener('resize', finish);
      window.addEventListener('scroll', finish, true);
      draw(frame);
    }
    const motion = eclipseMotion(frame, dark, burst);
    const start = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - start);
      if (elapsed >= motion.duration) return finish();
      draw(motion.at(elapsed));
      request = requestAnimationFrame(tick);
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

export const DaylightSwitch = forwardRef<DaylightSwitchHandle, Props>(function DaylightSwitch(
  { dark, compact, onSelectMode },
  ref,
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof mountEclipse>>();
  const drag = useRef<Drag>();
  const dragged = useRef(false);
  const reduced = useReducedMotion();
  const current = useRef(dark);
  const requested = useRef<boolean>();

  useLayoutEffect(() => {
    const drawing = mountEclipse(canvas.current!, current.current);
    scene.current = drawing;
    return () => drawing.dispose();
  }, []);

  useLayoutEffect(() => {
    if (reduced || current.current !== dark) {
      drag.current = undefined;
      // 系统偏好自动变化、侧栏等其他入口都不应突然放大设置中的开关。
      if (reduced || document.hidden || requested.current !== dark) scene.current?.preview(rest(dark));
      else scene.current?.play(dark, true);
      requested.current = undefined;
      current.current = dark;
    }
  }, [dark, reduced]);

  function selectMode(mode: MobileThemeMode) {
    const button = canvas.current!.parentElement!;
    const box = button.getBoundingClientRect();
    const next = resolveThemeMode(mode) === 'dark';
    requested.current = next !== dark && !reduced ? next : undefined;
    onSelectMode(mode, {
      clientX: box.right - box.height / 2,
      clientY: box.top + box.height / 2,
      revealDelay: requested.current === undefined || scene.current?.frame.zoom ? 0 : zoomInMs,
    });
  }

  // 同排的白天、黑夜和随系统共用同一条切换路径。
  useImperativeHandle(ref, () => ({ selectMode }));

  function select(next: boolean) {
    if (next !== dark) selectMode(next ? 'dark' : 'light');
    else if (!reduced && dragged.current) scene.current?.play(dark, false);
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
        select(position >= 0.5);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(event) => {
        // 拖动松手已经提交，保留原生点击、空格、回车和辅助技术激活。
        if (event.detail && dragged.current) return;
        select(!dark);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        select(event.key === 'ArrowRight');
      }}
    >
      <canvas ref={canvas} aria-hidden="true" />
    </button>
  );
});
