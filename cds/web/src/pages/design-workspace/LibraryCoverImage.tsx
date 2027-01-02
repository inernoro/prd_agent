import { useEffect, useRef, useState, type HTMLAttributes, type SVGProps } from 'react';

// A native lazy image can start downloading several screens ahead. Keep
// folder art strictly in view and prefetch only nearby cards.
type Watch = { observer: IntersectionObserver; pending: Map<Element, () => void> };
const watches = new Map<Element | null, Watch>();

function watch(target: Element, root: Element | null, reveal: () => void) {
  let group = watches.get(root);
  if (!group) {
    const pending = new Map<Element, () => void>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) pending.get(entry.target)?.();
      }
    }, root ? { root, rootMargin: '20% 0%' } : undefined);
    group = { pending, observer };
    watches.set(root, group);
  }
  const { pending, observer } = group;
  const stop = () => {
    if (!pending.delete(target)) return;
    observer.unobserve(target);
    if (!pending.size) {
      observer.disconnect();
      watches.delete(root);
    }
  };
  pending.set(target, () => { stop(); reveal(); });
  observer.observe(target);
  return stop;
}

function useArtwork<T extends Element>(folder?: boolean) {
  const ref = useRef<T>(null);
  const [visible, show] = useState(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    const target = ref.current;
    if (!target || visible) return;
    // The library scrolls inside the shell. A margin on the window alone
    // cannot reach past that scroll container.
    return watch(target, folder ? null : target.closest('.cds-main'), () => show(true));
  }, [folder, visible]);

  return [ref, visible] as const;
}

export function LibraryCoverImage({ src, folder, className, onLoad, onError }: {
  src: string; folder?: boolean; className?: string; onLoad?: () => void; onError?: () => void;
}) {
  const [image, visible] = useArtwork<HTMLImageElement>(folder);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  useEffect(() => {
    if (!visible) return;
    const el = image.current;
    if (el && el.complete && el.naturalWidth > 0) {
      onLoadRef.current?.();
    }
  }, [image, visible, src]);

  return (
    <img
      ref={image}
      className={className}
      src={visible ? src : undefined}
      alt=""
      loading="lazy"
      decoding="async"
      onLoad={visible ? onLoad : undefined}
      onError={visible ? onError : undefined}
    />
  );
}

// Keep a fixed frame in layout. Only mount the decorative paths once near
// the scrollport, then keep them across scrolling and theme changes.
export function LibraryCoverSvg({ children, folder, ...props }:
  Pick<SVGProps<SVGSVGElement>, 'className' | 'viewBox' | 'preserveAspectRatio' | 'children'> & { folder?: boolean }) {
  const [ref, visible] = useArtwork<SVGSVGElement>(folder);
  return <svg ref={ref} {...props} aria-hidden="true">{visible && children}</svg>;
}

// Keep a fixed board-stage box in layout. Only mount paper deck / editorial
// artwork and real cover overlays once near the scrollport, then keep them
// across scrolling and theme changes.
export function LibraryCoverStage({ children, folder, ...props }: HTMLAttributes<HTMLDivElement> & { folder?: boolean }) {
  const [ref, visible] = useArtwork<HTMLDivElement>(folder);
  return <div ref={ref} {...props}>{visible && children}</div>;
}
