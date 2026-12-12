import { useEffect, useState, type HTMLAttributes } from 'react';

/**
 * 手机上横着滑的一行，桌面上照常换行。所有横滑的行都用它：
 * 那头还有东西就渐隐，滑到头渐隐收掉，两头给外圈留位。样式在 workbench.css 的 .emw-slide。
 */
export function Slide({ className = '', ...rest }: HTMLAttributes<HTMLDivElement>) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el) return;
    const look = () => {
      const slides = getComputedStyle(el).overflowX === 'auto', more = slides ? [el.scrollLeft > 1 && 'start', el.scrollLeft + el.clientWidth < el.scrollWidth - 1 && 'end'].filter(Boolean).join(' ') : '';
      if (more) el.dataset.more = more; else delete el.dataset.more;
    };
    look();
    el.addEventListener('scroll', look, { passive: true });
    if (typeof ResizeObserver === 'undefined') return () => el.removeEventListener('scroll', look);
    const size = new ResizeObserver(look), watch = () => { size.disconnect(); size.observe(el); for (const kid of el.children) size.observe(kid); look(); };
    const kids = new MutationObserver(watch);
    watch(); kids.observe(el, { childList: true });
    return () => { el.removeEventListener('scroll', look); size.disconnect(); kids.disconnect(); };
  }, [el]);
  return <div ref={setEl} className={`emw-slide ${className}`} {...rest} />;
}
