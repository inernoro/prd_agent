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

const RAIL_MORPH_SLOTS = 12;

function createDetailCardMorph(targetSurfaceId: string | null) {
  const pairs: Array<[string, string]> = [];
  const touched = new Set<HTMLElement>();
  const applyPairs = () => {
    for (const [surfaceId, slotName] of pairs) {
      const el = findSurfaceCard(surfaceId);
      if (el && el.hasAttribute('data-branch-card-id')) {
        el.style.viewTransitionName = slotName;
        touched.add(el);
      }
    }
  };
  return {
    beforeSnapshot() {
      if (!targetSurfaceId || typeof document === 'undefined') return;
      const cards = Array.from(document.querySelectorAll<HTMLElement>('.cds-main [data-branch-card-id][data-surface-card]'));
      const targetIdx = cards.findIndex((el) => el.dataset.surfaceCard === targetSurfaceId);
      if (targetIdx < 0) return;
      const seen = new Set<string>([targetSurfaceId]);
      pairs.push([targetSurfaceId, 'rail-card-0']);
      let slot = 1;
      for (let offset = 1; slot < RAIL_MORPH_SLOTS && (targetIdx - offset >= 0 || targetIdx + offset < cards.length); offset += 1) {
        const up = targetIdx - offset >= 0 ? cards[targetIdx - offset]?.dataset.surfaceCard : undefined;
        if (up && !seen.has(up) && slot < RAIL_MORPH_SLOTS) {
          seen.add(up);
          pairs.push([up, `rail-card-${slot}`]);
          slot += 1;
        }
        const down = targetIdx + offset < cards.length ? cards[targetIdx + offset]?.dataset.surfaceCard : undefined;
        if (down && !seen.has(down) && slot < RAIL_MORPH_SLOTS) {
          seen.add(down);
          pairs.push([down, `rail-card-${slot}`]);
          slot += 1;
        }
      }
      applyPairs();
    },
    afterFlush() {
      if (pairs.length > 0) applyPairs();
    },
    cleanup() {
      for (const el of touched) {
        el.style.viewTransitionName = '';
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
    const morph = createDetailCardMorph(targetId);
    runSurfaceMotion(() => {
      openedFrom.current = targetId;
      flushSync(mount);
      morph.afterFlush();
    }, card, false, true, morph);
  }, []);
  const retarget = useCallback((cardOrId: HTMLElement | string | null) => {
    openedFrom.current = typeof cardOrId === 'string' ? cardOrId : (cardOrId?.dataset.surfaceCard ?? null);
  }, []);
  const close = useCallback((unmount: () => void) => {
    const id = openedFrom.current;
    const morph = createDetailCardMorph(id);
    runSurfaceMotion(() => {
      openedFrom.current = null;
      flushSync(unmount);
      morph.afterFlush();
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
    }, id ? () => findSurfaceCard(id) : null, true, true, morph);
  }, []);
  return { open, retarget, close };
}
