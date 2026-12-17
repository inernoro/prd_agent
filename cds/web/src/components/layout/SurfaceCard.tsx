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

/** Non-route details use the same origin, geometry and motion preferences. */
export function useCardDrawer() {
  const openedFrom = useRef<string | null>(null);
  const open = useCallback((card: HTMLElement | null, mount: () => void) => {
    const targetId = card?.dataset.surfaceCard ?? null;
    runSurfaceMotion(() => {
      openedFrom.current = targetId;
      flushSync(mount);
    }, card, false, true);
  }, []);
  const retarget = useCallback((cardOrId: HTMLElement | string | null) => {
    openedFrom.current = typeof cardOrId === 'string' ? cardOrId : (cardOrId?.dataset.surfaceCard ?? null);
  }, []);
  const close = useCallback((unmount: () => void) => {
    const id = openedFrom.current;
    runSurfaceMotion(() => {
      openedFrom.current = null;
      flushSync(unmount);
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
    }, id ? () => findSurfaceCard(id) : null, true, true);
  }, []);
  return { open, retarget, close };
}
