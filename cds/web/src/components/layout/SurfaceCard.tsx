import { Slot } from '@radix-ui/react-slot';
import { forwardRef, useCallback, useRef, type HTMLAttributes } from 'react';
import { flushSync } from 'react-dom';
import { runSurfaceMotion } from '@/lib/surfaceMotion';

/** Use a stable, namespaced identity, never the index or position in the grid.
 * A single-link card can use asChild to keep the existing anchor and semantics. */
export const SurfaceCard = forwardRef<HTMLElement, HTMLAttributes<HTMLElement> & {
  surfaceId: string; asChild?: boolean; detailHref?: string;
}>(function SurfaceCard({ surfaceId, asChild, detailHref, ...props }, ref) {
  const Tag = asChild ? Slot : 'article';
  return <Tag {...props} ref={ref} data-surface-card={surfaceId} data-surface-href={detailHref} />;
});

export function findSurfaceCard(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.cds-main [data-surface-card="${CSS.escape(id)}"]`);
}

export function cardFocus(card: HTMLElement): HTMLElement | null {
  return card.matches('a[href],button,[tabindex]') ? card : card.querySelector('a[href],button,[tabindex]');
}

const VISIBLE_RAIL_SLOTS = 6;

function createViewportCardGlide(targetSurfaceId: string | null) {
  const pairs: Array<[string, string]> = [];
  const touched = new Set<HTMLElement>();
  const applyPairs = () => {
    for (const [surfaceId, slotName] of pairs) {
      const el = findSurfaceCard(surfaceId);
      if (el && el.hasAttribute('data-branch-card-id')) {
        el.style.viewTransitionName = slotName;
        el.style.contentVisibility = 'visible';
        touched.add(el);
      }
    }
  };
  return {
    beforeSnapshot() {
      if (!targetSurfaceId || typeof document === 'undefined') return;
      const main = document.querySelector<HTMLElement>('.cds-main');
      if (!main) return;
      const mainRect = main.getBoundingClientRect();
      if (mainRect.height <= 0 || mainRect.width <= 0) return;
      const allCards = Array.from(main.querySelectorAll<HTMLElement>('[data-branch-card-id][data-surface-card]'));
      const visible: Array<{ id: string; cx: number; cy: number }> = [];
      let targetCenter: { cx: number; cy: number } | null = null;
      for (const el of allCards) {
        const id = el.dataset.surfaceCard;
        if (!id) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const inViewport = r.bottom > mainRect.top + 4 && r.top < mainRect.bottom - 4;
        if (id === targetSurfaceId) {
          targetCenter = { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          if (inViewport) visible.push({ id, cx: targetCenter.cx, cy: targetCenter.cy });
        } else if (inViewport) {
          visible.push({ id, cx: r.left + r.width / 2, cy: r.top + r.height / 2 });
        }
      }
      const seen = new Set<string>();
      if (targetCenter) {
        pairs.push([targetSurfaceId, 'rail-card-0']);
        seen.add(targetSurfaceId);
      }
      const anchor = targetCenter ?? { cx: mainRect.left + mainRect.width / 3, cy: mainRect.top + mainRect.height / 3 };
      const neighbors = visible
        .filter((item) => !seen.has(item.id))
        .sort((a, b) => Math.hypot(a.cx - anchor.cx, a.cy - anchor.cy) - Math.hypot(b.cx - anchor.cx, b.cy - anchor.cy));
      let slot = pairs.length;
      for (const item of neighbors) {
        if (slot >= VISIBLE_RAIL_SLOTS) break;
        seen.add(item.id);
        pairs.push([item.id, `rail-card-${slot}`]);
        slot += 1;
      }
      applyPairs();
    },
    afterFlush() {
      if (pairs.length > 0) applyPairs();
    },
    cleanup() {
      for (const el of touched) {
        el.style.viewTransitionName = '';
        el.style.contentVisibility = '';
      }
      touched.clear();
    },
  };
}

/** Non-route details use the same origin, geometry and motion preferences. */
export function useCardDrawer() {
  const openedFrom = useRef<string | null>(null);
  const open = useCallback((card: HTMLElement | null, mount: () => void) => {
    const targetId = card?.dataset.surfaceCard ?? null;
    const glide = createViewportCardGlide(targetId);
    runSurfaceMotion(() => {
      openedFrom.current = targetId;
      flushSync(mount);
      glide.afterFlush();
    }, card, false, true, glide);
  }, []);
  const retarget = useCallback((cardOrId: HTMLElement | string | null) => {
    openedFrom.current = typeof cardOrId === 'string' ? cardOrId : (cardOrId?.dataset.surfaceCard ?? null);
  }, []);
  const close = useCallback((unmount: () => void) => {
    const id = openedFrom.current;
    const glide = createViewportCardGlide(id);
    runSurfaceMotion(() => {
      openedFrom.current = null;
      flushSync(unmount);
      glide.afterFlush();
      const returned = id ? findSurfaceCard(id) : null;
      if (returned?.isConnected) {
        const main = returned.closest<HTMLElement>('.cds-main');
        if (main) {
          const mainRect = main.getBoundingClientRect();
          const cardRect = returned.getBoundingClientRect();
          if (mainRect.height > 0 && (cardRect.bottom <= mainRect.top || cardRect.top >= mainRect.bottom)) {
            returned.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          }
        }
        cardFocus(returned)?.focus({ preventScroll: true });
      }
    }, id ? () => findSurfaceCard(id) : null, true, true, glide);
  }, []);
  return { open, retarget, close };
}
