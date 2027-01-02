import { useEffect, useRef, type ReactNode, type SVGProps } from 'react';
import { cdsHoleImage } from '../../../../src/shared/cds-hole';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { cn } from '@/lib/utils';

// Keep the component API used by the shell, skeletons and loaders. The image
// is the fully expanded V13 shader, with no per-icon WebGL context.
type GemMineral = 'iris' | 'amber';
export interface CdsGemProps extends Omit<SVGProps<SVGSVGElement>, 'children' | 'mode'> {
  mode?: 'brand' | 'loader' | 'static';
  mineral?: GemMineral;
  entrance?: boolean;
  detail?: 'full' | 'simple';
  title?: string;
}

const ORBIT_DURATION_MS = 1860;
const ORBIT_FRAMES: Keyframe[] = Array.from({ length: 56 }, (_, i) => ({
  transform: `translate(${(-(i % 8) * 100) / 8}%, ${(-Math.floor(i / 8) * 100) / 7}%)`,
  easing: 'steps(1, end)',
}));

let orbitSheetPromise: Promise<string> | undefined;

function loadDecodedOrbitSheet(): Promise<string> {
  if (!orbitSheetPromise) {
    orbitSheetPromise = import('./orbitSheet')
      .then(async sheet => {
        const href = sheet.default;
        if (typeof Image === 'function') {
          const probe = new Image();
          probe.src = href;
          if (typeof probe.decode === 'function') {
            await probe.decode().catch(() => undefined);
          }
        }
        return href;
      })
      .catch(err => {
        orbitSheetPromise = undefined;
        throw err;
      });
  }
  return orbitSheetPromise;
}

export function CdsGem({
  mode = 'static', mineral, entrance, detail, className, title = 'CDS', ...props
}: CdsGemProps): JSX.Element {
  return (
    <svg
      className={cn('cds-black-hole', className)}
      viewBox="0 0 192 192"
      role="img"
      aria-label={title}
      data-mode={mode}
      data-tone={mineral}
      data-entrance={entrance || undefined}
      data-detail={detail}
      {...props}
    >
      <image width="192" height="192" href={cdsHoleImage} />
    </svg>
  );
}

const gemLoaderSizes = {
  xs: 'h-[1.375rem] w-[1.375rem]',
  sm: 'h-[1.75rem] w-[1.75rem]',
  md: 'h-[2.5rem] w-[2.5rem]',
  lg: 'h-[3.375rem] w-[3.375rem]',
  xl: 'h-[4.5rem] w-[4.5rem]',
} as const;

export type CdsGemLoaderSize = keyof typeof gemLoaderSizes;

export function CdsGemLoader({
  className,
  gemClassName,
  label,
  size = 'sm',
  mineral = 'iris',
  inline = true,
  active = true,
}: {
  className?: string;
  gemClassName?: string;
  label?: ReactNode;
  size?: CdsGemLoaderSize;
  mineral?: GemMineral;
  inline?: boolean;
  active?: boolean;
}): JSX.Element {
  const markRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const mark = markRef.current;
    if (!active || !mark || typeof window === 'undefined' || typeof mark.animate !== 'function') {
      return;
    }

    const systemMotion = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    let inView = typeof IntersectionObserver !== 'function';
    let disposed = false;
    let spriteEl: HTMLSpanElement | undefined;
    let animation: Animation | undefined;

    const shouldPause = () =>
      disposed || document.hidden || reducedSurfaceMotion() || !inView;

    const stop = () => {
      animation?.cancel();
      animation = undefined;
      spriteEl?.remove();
      spriteEl = undefined;
      delete mark.dataset.orbitActive;
    };

    const start = () => {
      if (shouldPause() || spriteEl) return;
      const el = document.createElement('span');
      el.className = 'cds-black-hole-sprite';
      el.setAttribute('aria-hidden', 'true');
      spriteEl = el;

      void loadDecodedOrbitSheet()
        .then(href => {
          if (spriteEl !== el || shouldPause()) {
            if (spriteEl === el) stop();
            return;
          }
          el.style.backgroundImage = `url("${href}")`;
          mark.append(el);
          mark.dataset.orbitActive = 'true';
          const anim = el.animate(ORBIT_FRAMES, {
            duration: ORBIT_DURATION_MS,
            iterations: Infinity,
          });
          anim.currentTime = performance.now() % ORBIT_DURATION_MS;
          animation = anim;
        })
        .catch(() => {
          if (spriteEl === el) stop();
        });
    };

    const sync = () => {
      if (shouldPause()) stop();
      else start();
    };

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(entries => {
        const entry = entries[entries.length - 1];
        inView = Boolean(entry?.isIntersecting);
        sync();
      });
      observer.observe(mark);
    }

    const events = new AbortController();
    const opts = { signal: events.signal };
    window.addEventListener('cds-motion-preference', sync, opts);
    window.addEventListener('storage', event => {
      if (event.key === null || event.key === 'cds.reduce-motion') sync();
    }, opts);
    document.addEventListener('visibilitychange', sync, opts);
    systemMotion?.addEventListener('change', sync, opts);

    sync();

    return () => {
      disposed = true;
      events.abort();
      observer?.disconnect();
      stop();
    };
  }, [active]);

  return (
    <span
      className={cn(
        'cds-logo-loader',
        inline ? 'inline-flex' : 'flex',
        label ? 'items-center gap-2.5' : 'items-center justify-center',
        className,
      )}
      role={label ? 'status' : 'img'}
      aria-live={label ? 'polite' : undefined}
      aria-label={label ? undefined : 'CDS 正在加载'}
    >
      <span
        ref={markRef}
        className={cn('cds-logo-loader-mark', gemLoaderSizes[size], gemClassName)}
        data-gem-size={size}
        aria-hidden="true"
      >
        <CdsGem
          mode="loader"
          mineral={mineral}
          detail={size === 'lg' || size === 'xl' ? 'full' : 'simple'}
          className="h-full w-full"
        />
      </span>
      {label ? <span>{label}</span> : null}
    </span>
  );
}
