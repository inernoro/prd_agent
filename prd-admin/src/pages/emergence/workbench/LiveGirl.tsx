import { useEffect, useRef } from 'react';
import { useStill } from './hero/motion';

type Performance = 'idle' | 'jump' | 'land' | 'return';
const clips = {
  idle: [7, 4, 28, 80], jump: [8, 5, 40, 40], land: [8, 5, 40, 40],
  return: [10, 7, 65, 40], happy: [7, 4, 28, 80],
} as const;

function imagePath(key: keyof typeof clips) {
  return '/emergence/live/' + key + '.webp';
}

/** Baked Blender poses. Keep a single frame clock across polling and layout updates. */
export function LiveGirl({ mode, className }: { mode: Performance; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useStill(mode === 'land');
  useEffect(() => {
    const actor = ref.current;
    if (!actor) return;
    const landing = mode === 'land';
    const stage = mode === 'idle';
    const next = mode === 'return' ? 'happy' : 'idle';
    const motion = new Image();
    const standby = new Image();
    let raf = 0, last = '', start: number | undefined, released = false;
    // Preload the take-off while the invitation is on screen.
    standby.src = imagePath(stage ? 'jump' : next);
    actor.style.visibility = landing ? 'hidden' : '';
    actor.style.transform = '';
    const draw = (now: number) => {
      if (released) return;
      start ??= now;
      const age = now - start;
      const [, , size, ms] = clips[mode];
      const loop = age >= size * ms;
      const clip = reduce ? next : loop && mode !== 'jump' ? next : mode;
      const [cols, rows, length, period] = clips[clip];
      const index = reduce ? 0 : loop && mode === 'jump' ? length - 1
        : Math.floor((loop ? age - size * ms : age) / period) % length;
      if (last !== clip + index) {
        actor.style.backgroundImage = 'url(' + imagePath(clip) + ')';
        actor.style.backgroundSize = cols * 100 + '% ' + rows * 100 + '%';
        actor.style.backgroundPosition = (index % cols) / (cols - 1) * 100 + '% ' + Math.floor(index / cols) / (rows - 1) * 100 + '%';
        last = clip + index;
      }
      actor.style.visibility = '';
      if (landing && !reduce && age < 560) {
        const t = age / 560;
        actor.style.transform = 'translate3d(0,' + (-127 * (1 - t * t)) + '%,0) rotate(' + (-9 * (1 - t)) + 'deg)';
      } else if (landing) actor.style.transform = '';
      if (!reduce && !(loop && mode === 'jump')) raf = requestAnimationFrame(draw);
    };
    motion.onload = () => { if (!released) raf = requestAnimationFrame(draw); };
    motion.src = imagePath(reduce ? next : mode);
    return () => { released = true; motion.onload = null; cancelAnimationFrame(raf); };
  }, [mode, reduce]);

  return <div ref={ref} className={className} role="img" aria-label="猫耳女孩"
    data-performance={mode} style={{ width: '100%', aspectRatio: '1', backgroundRepeat: 'no-repeat', pointerEvents: 'none' }} />;
}
