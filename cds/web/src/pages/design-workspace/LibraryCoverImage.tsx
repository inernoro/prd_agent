import { useEffect, useRef, useState } from 'react';

// A native lazy image can start downloading several screens ahead. Keep
// folder art strictly in view and prefetch only nearby cards.
type Watch = { observer: IntersectionObserver; pending: Map<Element, () => void> };
const watches = new Map<Element | null, Watch>();

function watch(image: HTMLImageElement, root: Element | null, reveal: () => void) {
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
    if (!pending.delete(image)) return;
    observer.unobserve(image);
    if (!pending.size) {
      observer.disconnect();
      watches.delete(root);
    }
  };
  pending.set(image, () => { stop(); reveal(); });
  observer.observe(image);
  return stop;
}

export function LibraryCoverImage({ src, folder, onError }: {
  src: string; folder?: boolean; onError?: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [visible, show] = useState(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    const target = image.current;
    if (!target || visible) return;
    // The library scrolls inside the shell. A margin on the window alone
    // cannot reach past that scroll container.
    return watch(target, folder ? null : target.closest('.cds-main'), () => show(true));
  }, [folder, visible]);

  return <img ref={image} src={visible ? src : undefined} alt="" loading="lazy" decoding="async" onError={visible ? onError : undefined} />;
}
