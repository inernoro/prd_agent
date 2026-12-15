import { useEffect, useRef } from 'react';
import { NAVIGATION_RECEIPT } from '@/lib/navigationReceipt';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { CdsGem } from './CdsGem';

const effects = {
  orbit: { src: () => new URL('./orbit.webp', import.meta.url).href, duration: 1860 },
  echo: { src: () => new URL('./echo.webp', import.meta.url).href, duration: 1950 },
};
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
    const disabled = () => document.hidden || !mark.getClientRects().length || reducedSurfaceMotion();
    let running: { image: HTMLImageElement; animation?: Animation; effect: keyof typeof effects } | undefined;
    const stop = () => {
      running?.animation?.cancel();
      running?.image.remove();
      running = undefined;
      delete mark.dataset.effect;
    };
    const play = (effect: keyof typeof effects) => {
      if (disabled() || running?.effect === effect || running?.effect === 'echo') return;
      stop();
      const image = new Image();
      image.alt = '';
      image.src = effects[effect].src();
      running = { image, effect };
      void image.decode().then(() => {
        if (running?.image !== image) return;
        if (disabled()) return stop();
        mark.append(image);
        mark.dataset.effect = effect;
        const animation = image.animate(frames, { duration: effects[effect].duration });
        running.animation = animation;
        animation.onfinish = () => { if (running?.image === image) stop(); };
      }).catch(() => { if (running?.image === image) stop(); });
    };
    const hover = () => play('orbit');
    const saved = () => play('echo');
    const preference = () => { if (running && disabled()) stop(); };
    const events = new AbortController();
    const options = { signal: events.signal };
    trigger.addEventListener('mouseenter', hover, options);
    trigger.addEventListener('focus', hover, options);
    window.addEventListener(NAVIGATION_RECEIPT, saved, options);
    window.addEventListener('cds-motion-preference', preference, options);
    window.addEventListener('storage', preference, options);
    document.addEventListener('visibilitychange', preference, options);
    system.addEventListener('change', preference, options);
    window.addEventListener('resize', preference, options);
    if (drawerOpen) hover();
    return () => { events.abort(); stop(); };
  }, [drawerOpen]);

  return (
    <span ref={host} className="cds-navigation-mark" aria-hidden>
      <CdsGem mode="brand" detail="simple" className="h-full w-full" aria-hidden />
    </span>
  );
}
