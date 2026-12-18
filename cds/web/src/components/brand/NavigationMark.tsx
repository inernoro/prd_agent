import { useEffect, useRef } from 'react';
import { NAVIGATION_RECEIPT } from '@/lib/navigationReceipt';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { CdsGem } from './CdsGem';

// Separate module boundaries keep the two sheets out of the initial bundle.
// URL modules also work with test bundlers that lack a WebP file loader.
const effects = {
  orbit: { load: () => import('./orbitSheet'), duration: 1860 },
  echo: { load: () => import('./echoSheet'), duration: 1950 },
};
// The route skeleton and the actual page mount separate top bars. Continue
// one timeline across that handoff, and never restart it on sidebar changes.
let introStartedAt: number | undefined;
// The sheet is 8 × 7. The compositor steps through it once; no animation loop,
// shader or canvas lives on the dashboard. The static V13 frame stays underneath.
const frames: Keyframe[] = Array.from({ length: 56 }, (_, i) => ({
  transform: `translate(${-(i % 8) * 100 / 8}%, ${-Math.floor(i / 8) * 100 / 7}%)`,
  easing: 'steps(1, end)',
}));

export function NavigationMark({ drawerOpen }: { drawerOpen?: boolean }): JSX.Element {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const mark = host.current;
    const trigger = mark?.parentElement;
    if (!mark || !trigger || drawerOpen === false || !mark.animate) return;
    const system = window.matchMedia('(prefers-reduced-motion: reduce)');
    const disabled = () => document.hidden || reducedSurfaceMotion() || !mark.getClientRects().length;
    // Mouse clicks can leave focus on the link long after the pointer moves away.
    const interacting = () => trigger.matches(':hover, :focus-visible');
    let entered = false;
    let timer: number | undefined;
    let running: { image: HTMLImageElement; animation?: Animation; effect: keyof typeof effects; subtle: boolean } | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      timer = undefined;
      running?.animation?.cancel();
      running?.image.remove();
      running = undefined;
      delete mark.dataset.effect;
    };
    const schedule = () => {
      if (drawerOpen || timer !== undefined || running || interacting() || disabled()) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!interacting()) play('idle');
      }, 15_000 + Math.random() * 10_000);
    };
    const play = (mode: 'intro' | 'idle' | 'orbit' | 'echo') => {
      const effect = mode === 'echo' ? 'echo' : 'orbit';
      const subtle = mode === 'idle';
      if (disabled() || running?.effect === 'echo' || (running?.effect === effect && !running.subtle)) return;
      stop();
      const image = new Image();
      image.alt = '';
      if (subtle) image.style.opacity = '0.6';
      running = { image, effect, subtle };
      void effects[effect].load().then(async sheet => {
        if (running?.image !== image) return;
        image.src = sheet.default;
        await image.decode();
        if (running?.image !== image) return;
        if (disabled()) return stop();
        const now = performance.now();
        const elapsed = mode === 'intro' && introStartedAt !== undefined ? now - introStartedAt : 0;
        entered = true;
        if (elapsed >= effects[effect].duration) {
          stop();
          schedule();
          return;
        }
        mark.append(image);
        mark.dataset.effect = effect;
        const animation = image.animate(frames, { duration: effects[effect].duration });
        if (!drawerOpen) introStartedAt ??= now;
        if (elapsed > 0) animation.currentTime = elapsed;
        running.animation = animation;
        animation.onfinish = () => {
          if (running?.image !== image) return;
          stop();
          schedule();
        };
      }).catch(() => { if (running?.image === image) stop(); });
    };
    const hover = () => play('orbit');
    const saved = () => play('echo');
    const preference = () => {
      if (disabled()) return stop();
      if (!entered && drawerOpen) return hover();
      if (!entered && (introStartedAt === undefined || performance.now() - introStartedAt < effects.orbit.duration)) {
        return play('intro');
      }
      schedule();
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    trigger.addEventListener('mouseenter', hover, options);
    trigger.addEventListener('focus', hover, options);
    trigger.addEventListener('mouseleave', schedule, options);
    trigger.addEventListener('blur', schedule, options);
    window.addEventListener(NAVIGATION_RECEIPT, saved, options);
    window.addEventListener('cds-motion-preference', preference, options);
    window.addEventListener('storage', event => {
      if (event.key === null || event.key === 'cds.reduce-motion') preference();
    }, options);
    document.addEventListener('visibilitychange', preference, options);
    system.addEventListener('change', preference, options);
    window.addEventListener('resize', preference, options);
    preference();
    return () => { events.abort(); stop(); };
  }, [drawerOpen]);

  return (
    <span ref={host} className="cds-navigation-mark" aria-hidden>
      <CdsGem mode="brand" detail="simple" className="h-full w-full" aria-hidden />
    </span>
  );
}
