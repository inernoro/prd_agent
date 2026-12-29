import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type PointerEvent } from 'react';
import type { ThemeTransitionOrigin } from '@/lib/themeTransition';
import { useReducedMotion } from '@/lib/useReducedMotion';
import { resolveThemeMode, type MobileThemeMode } from '@/stores/mobileThemeStore';
import moon from '@/assets/eclipse/switch.webp';
import { clamp, revealAt, rollMoon, tile } from './eclipse/motion';
import { createSky } from './eclipse/sky';
import './DaylightSwitch.css';

type Props = {
  dark: boolean;
  compact?: boolean;
  onSelectMode: (mode: MobileThemeMode, origin: ThemeTransitionOrigin) => void;
};

export type DaylightSwitchHandle = { selectMode: (mode: MobileThemeMode) => void };

type Drag = { id: number; x: number; from: number; distance: number; moved: boolean };

// 日月只在原开关里滚动。星轨独立于滚动容器，整个过渡没有任何逐帧 JS 绘制。
function mountEclipse(image: HTMLImageElement, initial: boolean) {
  const button = image.closest('button')!;
  const sky = createSky();
  let from = Number(initial),
    destination = from;
  let roll: Animation | undefined;
  let active: AbortController | undefined;
  image.style.transform = tile(from);

  function position() {
    const progress = roll?.effect?.getComputedTiming().progress ?? 1;
    return from + (destination - from) * progress;
  }
  function stop() {
    active?.abort();
    active = undefined;
    roll?.cancel();
    roll = undefined;
    sky.clear();
  }
  function preview(pos: number) {
    stop();
    destination = pos;
    image.style.transform = tile(pos);
  }
  function play(dark: boolean, controller?: AbortController) {
    const pos = position();
    const previous = controller && !dark ? sky.settledSky() : undefined;
    stop();
    from = pos;
    destination = Number(dark);
    roll = rollMoon(image, pos, dark, !controller);
    if (!controller) return;
    const box = button.getBoundingClientRect();
    if (!image.animate || !box.width || !box.height || box.bottom <= 0 || box.top >= window.innerHeight) {
      // 分段按钮还在视口里时，开关可能已滚出屏幕。没有星轨就直接完成换色。
      controller.abort();
      return;
    }
    active = controller;
    const options = { signal: controller.signal };
    function finish() {
      preview(destination);
    }
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' || event.key === 'Tab') finish();
      },
      options,
    );
    // Chrome 在 View Transition 期间可能把命中目标改成 html。仅接回本组按钮的原位连点。
    document.addEventListener(
      'click',
      (event) => {
        if (
          event.target !== document.documentElement ||
          !('activeViewTransition' in document && document.activeViewTransition)
        )
          return;
        const controls = button.closest('[data-daylight-controls]')?.querySelectorAll('button') ?? [button];
        for (const control of controls) {
          const rect = control.getBoundingClientRect();
          if (
            event.clientX >= rect.left &&
            event.clientX < rect.right &&
            event.clientY >= rect.top &&
            event.clientY < rect.bottom
          ) {
            control.click();
            break;
          }
        }
      },
      options,
    );
    document.addEventListener('visibilitychange', finish, options);
    window.addEventListener('resize', finish, options);
    window.addEventListener('scroll', finish, { ...options, capture: true });
    sky.play(box, dark, finish, previous);
  }
  return {
    position,
    preview,
    play,
    stop,
    get switching() {
      return sky.switching;
    },
  };
}

export const DaylightSwitch = forwardRef<DaylightSwitchHandle, Props>(function DaylightSwitch(
  { dark, compact, onSelectMode },
  ref,
) {
  const image = useRef<HTMLImageElement>(null);
  const scene = useRef<ReturnType<typeof mountEclipse>>();
  const drag = useRef<Drag>();
  const dragged = useRef(false);
  const reduced = useReducedMotion();
  const current = useRef(dark);
  const requested = useRef<{ dark: boolean; controller?: AbortController }>();

  useLayoutEffect(() => {
    const drawing = mountEclipse(image.current!, current.current);
    scene.current = drawing;
    return () => {
      requested.current?.controller?.abort();
      drawing.stop();
    };
  }, []);

  useLayoutEffect(() => {
    if (reduced || current.current !== dark) {
      drag.current = undefined;
      // 外部同步或系统自动换色只更新按钮。连续切换时，按最新偏好就近回位。
      if (reduced || document.hidden || requested.current?.dark !== dark) {
        requested.current?.controller?.abort();
        scene.current?.preview(Number(dark));
      } else scene.current?.play(dark, requested.current.controller);
      requested.current = undefined;
      current.current = dark;
    }
  }, [dark, reduced]);

  function selectMode(mode: MobileThemeMode) {
    const button = image.current!.closest('button')!;
    const box = button.getBoundingClientRect();
    const next = resolveThemeMode(mode) === 'dark';
    const burst = next !== dark && !reduced && !scene.current?.switching && !document.hidden;
    const controller = burst ? new AbortController() : undefined;
    requested.current = next !== dark ? { dark: next, controller } : undefined;
    onSelectMode(mode, {
      clientX: box.right - box.height / 2,
      clientY: box.top + box.height / 2,
      revealDelay: controller ? revealAt(next) : 0,
      signal: controller?.signal,
    });
  }

  // 同排的白天、黑夜和随系统共用同一条切换路径。
  useImperativeHandle(ref, () => ({ selectMode }));

  function select(next: boolean) {
    if (next !== dark) selectMode(next ? 'dark' : 'light');
    else if (!reduced && dragged.current) scene.current?.play(dark);
  }

  function slide(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (!active || event.pointerId !== active.id) return;
    const dx = event.clientX - active.x;
    if (!active.moved && Math.abs(dx) < 4) return;
    active.moved = true;
    const position = clamp(active.from + dx / active.distance);
    if (!reduced) scene.current?.preview(position);
    return position;
  }

  function cancel(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== event.pointerId) return;
    if (drag.current.moved) scene.current?.preview(Number(dark));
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
          from: scene.current?.position() ?? Number(dark),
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
      <span className="daylight-orbit" aria-hidden="true">
        <img
          ref={image}
          src={moon}
          alt=""
          draggable={false}
          onLoad={(event) => {
            event.currentTarget.dataset.loaded = 'true';
          }}
        />
      </span>
    </button>
  );
});
