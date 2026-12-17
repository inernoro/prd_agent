/** Same camera language as the approved monitor workspace; no spring or vertical drift. */
export const SURFACE_MOTION = { enter: 520, exit: 460, cardEnter: 360, cardExit: 290, ease: 'cubic-bezier(.22,.8,.24,1)', maxScale: 2.2 } as const;
export interface SurfaceRect { x: number; y: number; w: number; h: number }
export function surfaceCamera(rect: SurfaceRect, width: number, height: number) {
  const scale = Math.max(1, Math.min(width / Math.max(1, rect.w), height / Math.max(1, rect.h)));
  const x = width / 2 - scale * (rect.x + rect.w / 2), y = height / 2 - scale * (rect.y + rect.h / 2);
  const zoom = Math.min(scale, SURFACE_MOTION.maxScale), cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  return {
    zoom: `translate(${cx - zoom * cx}px,${cy - zoom * cy}px) scale(${zoom})`,
    collapsed: `translate(${-x / scale}px,${-y / scale}px) scale(${1 / scale})`,
    clip: `inset(${Math.max(0, scale * rect.y + y)}px ${Math.max(0, width - (scale * rect.x + x + scale * rect.w))}px ${Math.max(0, height - (scale * rect.y + y + scale * rect.h))}px ${Math.max(0, scale * rect.x + x)}px round ${10 * scale}px)`,
  };
}
export function elementRect(element: Element): SurfaceRect {
  const { left: x, top: y, width: w, height: h } = element.getBoundingClientRect();
  return { x, y, w, h };
}
/** Fit a uniformly scaled window over the card, cropping excess instead of stretching text. */
export function cardWindow(card: SurfaceRect, area: SurfaceRect) {
  if (!(card.w > 0 && card.h > 0 && area.w > 0 && area.h > 0)) return;
  const scale = Math.max(card.w / area.w, card.h / area.h);
  const dx = (area.w - card.w / scale) / 2, dy = (area.h - card.h / scale) / 2;
  return {
    transform: `translate(${card.x - area.x - dx * scale}px,${card.y - area.y - dy * scale}px) scale(${scale})`,
    clipPath: `inset(${Math.max(0, dy)}px ${Math.max(0, dx)}px round ${14 / scale}px)`,
  };
}
interface Transition { ready: Promise<void>; finished: Promise<void>; skipTransition(): void }
type MotionDocument = Document & { startViewTransition?: (change: () => void | Promise<void>) => Transition };
export interface SurfaceMotionHooks {
  beforeSnapshot?: () => void;
  cleanup?: () => void;
}
let active: Transition | undefined;
let activeCleanup: (() => void) | undefined;
let generation = 0;
function clearMotionClasses(root: HTMLElement): void {
  root.classList.remove('cds-surface-motion', 'cds-detail-motion', 'cds-detail-reverse');
}
export function skipSurfaceMotion(): void {
  ++generation;
  active?.skipTransition();
  active = undefined;
  const prev = activeCleanup;
  activeCleanup = undefined;
  prev?.();
  if (typeof document !== 'undefined') clearMotionClasses(document.documentElement);
}
/** Reads may run during a return. Do not reorder the destination mid-animation. */
export function afterCardMotion(): Promise<void> | undefined {
  return active?.finished.catch(() => undefined);
}
export function reducedSurfaceMotion(): boolean {
  let stored = false; try { stored = localStorage.getItem('cds.reduce-motion') === 'true'; } catch { /* storage is optional */ }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches || stored;
}
/** On return the list may not exist until after the navigation has committed. */
export function runSurfaceMotion(
  change: () => void | Promise<void>,
  source: Element | (() => Element | null) | null,
  reverse = false,
  detail = false,
  hooks?: SurfaceMotionHooks,
): void {
  const ownGeneration = ++generation;
  const doc = document as MotionDocument, root = document.documentElement;
  active?.skipTransition();
  active = undefined;
  const prevCleanup = activeCleanup;
  activeCleanup = undefined;
  prevCleanup?.();
  clearMotionClasses(root);
  if (!source || !doc.startViewTransition || root.classList.contains('cds-theme-motion') || reducedSurfaceMotion()) { void change(); return; }
  const initial = typeof source === 'function' ? null : elementRect(source);
  if (initial && (!initial.w || !initial.h)) { void change(); return; }
  const target = () => document.querySelector(detail ? '.cds-branch-detail-drawer' : '.cds-main')?.getBoundingClientRect();
  const oldArea = reverse ? target() : null;
  root.classList.add('cds-surface-motion');
  if (detail) {
    root.classList.add('cds-detail-motion');
    if (reverse) root.classList.add('cds-detail-reverse');
  }
  hooks?.beforeSnapshot?.();
  activeCleanup = hooks?.cleanup;
  let transition: Transition;
  try {
    transition = doc.startViewTransition(async () => {
      if (ownGeneration !== generation) return;
      await change();
      // Keep suppression on the mounted surface. Removing the root flag must not
      // restart its CSS entry animation after the snapshot camera has finished.
      document.querySelectorAll('.cds-drawer-anim').forEach(node => {
        node.setAttribute('data-cds-surface-entered', '');
      });
    });
    active = transition;
  }
  catch {
    const clean = activeCleanup;
    activeCleanup = undefined;
    clean?.();
    clearMotionClasses(root);
    void change();
    return;
  }
  void transition.ready.then(() => {
    if (active !== transition || ownGeneration !== generation) return;
    const area = oldArea ?? target();
    const returned = typeof source === 'function' ? source() : null;
    const card = returned ? elementRect(returned) : initial;
    // Cards to the left of a side drawer are still valid origins.
    const viewport = detail ? document.querySelector('.cds-main')?.getBoundingClientRect() : area;
    if (!area || !card || !viewport || card.x >= viewport.right || card.y >= viewport.bottom || card.x + card.w <= viewport.left || card.y + card.h <= viewport.top) {
      transition.skipTransition();
      return;
    }
    if (detail) {
      // Apple Split-View damped sheet glide: full spatial travel synced with viewport-visible rail cards,
      // keeping 1:1 crisp text scale and unrounded rectangular bounds so macOS Retina skips mask rasterization.
      const detailFrames = [
        { transform: 'translate3d(11rem, 0px, 0px)', clipPath: 'inset(0px 0px 0px 0px)', opacity: 0, zIndex: 2 },
        { opacity: 0.96, offset: reverse ? 0.76 : 0.24, zIndex: 2 },
        { transform: 'translate3d(0px, 0px, 0px)', clipPath: 'inset(0px 0px 0px 0px)', opacity: 1, zIndex: 2 },
      ];
      root.animate(reverse ? [...detailFrames].reverse() : detailFrames, {
        duration: reverse ? 240 : 290,
        easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
        fill: 'both',
        pseudoElement: `::view-transition-${reverse ? 'old' : 'new'}(cds-detail)`,
      });
      return;
    }
    const start = cardWindow(card, { x: area.left, y: area.top, w: area.width, h: area.height });
    if (!start) return;
    // Keep the list and navigation still behind the single moving window.
    const frames = [
      { ...start, opacity: 0, zIndex: 2 },
      { opacity: 1, offset: reverse ? .72 : .28, zIndex: 2 },
      { transform: 'none', clipPath: 'inset(0px 0px round 0px)', opacity: 1, zIndex: 2 },
    ];
    root.animate(reverse ? frames.reverse() : frames, {
      duration: reverse ? SURFACE_MOTION.cardExit : SURFACE_MOTION.cardEnter,
      easing: SURFACE_MOTION.ease, fill: 'both',
      pseudoElement: `::view-transition-${reverse ? 'old' : 'new'}(cds-content)`,
    });
  }).catch(() => undefined);
  void transition.finished.catch(() => undefined).finally(() => {
    if (active === transition) {
      active = undefined;
      const clean = activeCleanup;
      activeCleanup = undefined;
      clean?.();
      clearMotionClasses(root);
    }
  });
}
