import { memo, useId, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { EmergenceTreeSummary as Row } from '@/services/contracts/emergence';
import type { LastStop } from '../HomeIdeas';
import './orbit.css';

/** 云层只在小球表面生成一次，公转只移动合成层。颜色来自画布已有的四种方向。 */
export const Moon = memo(function Moon({ index }: { index: number }) {
  const id = useId(), sea = index === 0 || index === 3;
  return <span className="emw-moon" aria-hidden="true" data-color={index}>
    <svg viewBox="0 0 100 100" focusable="false">
      <defs>
        <filter id={id + 'air'} colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" seed={index + 6} baseFrequency={sea ? '.032 .033' : '.016 .069'} numOctaves="4" result="noise" />
          <feDisplacementMap in="SourceGraphic" in2="noise" xChannelSelector="R" yChannelSelector="G" scale={sea ? 67 : 26} />
        </filter>
        <radialGradient id={id + 'light'} cx=".35" cy=".23" r=".78">
          <stop stopColor="var(--emw-paper)" stopOpacity=".68" />
          <stop offset=".38" stopColor="currentColor" stopOpacity=".05" />
          <stop offset=".71" stopColor="var(--emw-ink)" stopOpacity=".39" />
          <stop offset=".94" stopColor="var(--emw-ink)" stopOpacity=".86" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".32" />
        </radialGradient>
      </defs>
      <g transform={`rotate(${[26, -22, 18, -42][index]} 50 50)`} filter={`url(#${id}air)`}>
        <rect x="-40" y="-40" width="180" height="180" fill="currentColor" />
        <path d="M-22 32 Q45 61 122 32 M-22 66 Q38 92 122 63 M-22 6 Q56 27 122 6" stroke="var(--emw-ink)" strokeWidth={sea ? 20 : 10} opacity=".42" fill="none" />
        <path d="M-22 22 Q45 49 122 24 M-22 53 Q38 80 122 52 M-22 11 Q56 31 122 9" stroke="var(--emw-paper)" strokeWidth={sea ? 11 : 4} opacity=".74" fill="none" />
      </g>
      <circle cx="50" cy="50" r="50" fill={`url(#${id}light)`} />
    </svg>
  </span>;
});

export function thoughtOf(row: Row) {
  return row.question?.trim() || row.origin?.trim() || row.title;
}

export function OrbitHistory({ items, highlight, mark, stops, onPick, disabled }: {
  items: Row[]; highlight?: string; mark: (id?: string) => void; stops: LastStop[];
  onPick: (id: string) => void; disabled: boolean;
}) {
  const ring = useRef<HTMLDivElement>(null), tip = useRef<HTMLDivElement>(null);
  const which = items.findIndex(i => i.id === highlight), row = items[which];
  const stop = stops.find(s => s.tree === row?.id);
  const tipId = useId();
  useLayoutEffect(() => {
    const tag = tip.current, track = ring.current;
    if (!tag || !track || !row) return;
    const anchor = track.querySelectorAll('button')[which];
    const home = track.closest<HTMLElement>('.emw-home')!;
    const place = () => {
      const r = anchor.getBoundingClientRect(), outer = home.getBoundingClientRect();
      const base = tag.offsetParent?.getBoundingClientRect();
      if (!base) return;
      if (getComputedStyle(track).visibility === 'hidden') { tag.style.visibility = 'hidden'; return; }
      const w = tag.offsetWidth, h = tag.offsetHeight;
      const ox = r.left + r.width / 2, oy = r.top + r.height / 2;
      const cx = ox - w / 2, cy = oy - h / 2;
      // 优先往外摆。在窄屏上避开主星、相邻小行星和输入框。
      const band = track.getBoundingClientRect();
      const obstacles = [...home.querySelectorAll('.emw-moon-stop,.emw-compose,.emw-inscription')]
        .filter(el => el !== anchor).map(el => el.getBoundingClientRect());
      const radius = parseFloat(getComputedStyle(track).getPropertyValue('--cr')) || 0;
      obstacles.push(new DOMRect(band.left + band.width / 2 - radius, band.top + band.height / 2 - radius, 2 * radius, 2 * radius));
      const vertical = [r.top - h - 8, r.bottom + 8];
      if (oy > band.top + band.height / 2) vertical.reverse();
      const candidates = [[cx, vertical[0]], [cx, vertical[1]], [r.right + 8, cy], [r.left - w - 8, cy]];
      const [{ x, y }] = candidates.map(([l, t]) => {
        const x = Math.max(outer.left + 10, Math.min(outer.right - w - 10, l));
        const y = Math.max(outer.top + 6, Math.min(outer.bottom - h - 6, t));
        const area = (b: DOMRect) => Math.max(0, Math.min(x + w, b.right) - Math.max(x, b.left))
          * Math.max(0, Math.min(y + h, b.bottom) - Math.max(y, b.top));
        const score = area(r) * 50 + obstacles.reduce((sum, b) => sum + area(b), 0);
        return { x, y, score };
      }).sort((a,b) => a.score - b.score);
      tag.style.left = (x - base.left) + 'px';
      tag.style.top = (y - base.top + (tag.offsetParent === home ? home.scrollTop : 0)) + 'px';
    };
    place();
    window.addEventListener('resize', place);
    home.addEventListener('scroll', place);
    return () => { window.removeEventListener('resize', place); home.removeEventListener('scroll', place); };
  }, [which, row]);
  return <>
    <div className="emw-moons" ref={ring} role="group" aria-label="最近涌现的星轨" data-paused={highlight || disabled || undefined}
      onKeyDown={e => { if (e.key === 'Escape') mark(); }}>
      {items.map((item, i) => {
        const chosen = which === i;
        return <button key={item.id} type="button" className="emw-moon-stop" data-tree={item.id} data-testid="orbit-tree"
          aria-label={`打开涌现，${thoughtOf(item)}`} aria-describedby={chosen ? tipId : undefined} data-lit={chosen || undefined} disabled={disabled}
          style={{ '--offset': ((i / items.length + .082) * 100) + '%' } as CSSProperties}
          onPointerEnter={e => { if (e.pointerType !== 'touch') mark(item.id); }}
          onPointerLeave={e => { if (e.pointerType !== 'touch') mark(); }}
          onFocus={e => { if (e.currentTarget.matches(':focus-visible')) mark(item.id); }} onBlur={() => mark()}
          onClick={() => onPick(item.id)}>
          <Moon index={i} />
        </button>;
      })}
    </div>
    {row && !disabled && <div id={tipId} role="tooltip" ref={tip} className="emw-moon-note" data-testid="orbit-thought">
      <strong>{thoughtOf(row)}</strong>
      <small>{!row.directions ? '继续讨论' : stop ? `回到第 ${stop.depth} 层` : `展开 ${row.directions} 个方向`}<ArrowUpRight size={14} aria-hidden /></small>
    </div>}
  </>;
}
