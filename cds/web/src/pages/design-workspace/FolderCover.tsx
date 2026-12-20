import { useEffect, useRef, useState } from 'react';

// Native lazy loading can fetch every private screenshot within several
// screens of a short library. Let one observer defer folder art until it
// actually intersects, without deferring the main cards or folder actions.
const pending = new Map<Element, () => void>();
let observer: IntersectionObserver | undefined;

function unwatch(target: Element) {
  pending.delete(target);
  observer?.unobserve(target);
  if (pending.size === 0) {
    observer?.disconnect();
    observer = undefined;
  }
}

export function FolderCover({ src }: { src: string }) {
  const image = useRef<HTMLImageElement>(null);
  const [visible, show] = useState(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    const target = image.current;
    if (!target || visible) return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const reveal = pending.get(entry.target);
        if (reveal) {
          unwatch(entry.target);
          reveal();
        }
      }
    });
    pending.set(target, () => show(true));
    observer.observe(target);
    return () => unwatch(target);
  }, [visible]);

  return <img ref={image} src={visible ? src : undefined} alt="" loading="lazy" decoding="async" />;
}
