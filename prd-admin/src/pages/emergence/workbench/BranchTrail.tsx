import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ViewportPortal } from '@xyflow/react';
import { ChevronDown, CornerUpLeft } from 'lucide-react';
import { AnchoredMenu } from '@/components/ui/AnchoredMenu';
import { nearestParent, ORIGIN, type Session } from './model';
import { DirectionFace, Sun, planetOf } from './Stars';
import { type constellation } from './treeLayout';
import './orient.css';

type TrailProps = { session: Session; path: string[]; onJump: (id: string) => void };

/** 路径永远以树的父子关系为准。过深时只保留最近几颗星，展开可以到任意一级。 */
export function BranchTrail({ session, path, onJump }: TrailProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const chain = path.map(id => session.directions.find(d => d.id === id)!);
  const active = chain.at(-1);
  useEffect(() => { setOpen(false); }, [active?.id]);
  if (!active) return null;
  const jump = (id: string) => { setOpen(false); onJump(id); };
  return <nav className="emw-trail" aria-label="探索路径">
    <button type="button" className="emw-trail-stop" title={session.origin?.title} aria-label="回到原点" onClick={() => jump(ORIGIN)}><Sun /></button>
    {chain.slice(-5, -1).map((d, index, row) => {
      const depth = path.length - row.length + index;
      return <button key={d.id} type="button" className="emw-trail-stop" title={`第 ${depth} 层 · ${d.title}`}
        aria-label={`回到第 ${depth} 层，${d.title}`} onClick={() => jump(d.id)}>
        <DirectionFace session={session} direction={d} size={18} />
      </button>;
    })}
    <button type="button" ref={anchor} data-testid="trail-open" className="emw-trail-now" aria-expanded={open} title={active.title}
      aria-label={`查看探索路径，第 ${chain.length} 层，${active.title}`} onClick={() => setOpen(!open)}>
      <DirectionFace session={session} direction={active} size={23} />
      <b>第 {chain.length} 层</b><span>{active.title}</span><ChevronDown size={14} aria-hidden />
    </button>
    {open && <AnchoredMenu open anchorRef={anchor} onClose={() => setOpen(false)} align="left" minWidth={308}
      className="emw-trail-choices surface-tone-dark" theme="dark" style={{ width: 358, padding: 6, maxHeight: 'min(480px, 66dvh)' }}>
      <div role="group" aria-label="经过的方向" data-testid="trail-steps">
        {[ORIGIN, ...path].map((id, i) => {
          const d = chain[i - 1];
          return <button key={id} type="button" aria-current={id === active.id ? 'step' : undefined} onClick={() => jump(id)}>
            {d ? <DirectionFace session={session} direction={d} size={21} /> : <Sun />}
            <small>{i ? `第 ${i} 层` : '原点'}</small><span>{d?.title ?? session.origin?.title}</span>
            {id !== active.id && <CornerUpLeft size={14} aria-hidden />}
          </button>;
        })}
      </div>
    </AnchoredMenu>}
  </nav>;
}

/** 在同一相机里缩成星图。行星、父子关系和可点击目标都取自当前这棵树。 */
export function Constellation({ session, path, onJump, chart }: TrailProps & { chart: ReturnType<typeof constellation> }) {
  const { points, column, row, view: { zoom } } = chart;
  const active = path.at(-1), route = new Set(path);
  const size = Math.min(44, row * 78, column * 115);
  const style = { '--star-size': size + 'px', '--caption': Math.min(212, column * 253) + 'px', '--inverse': 1 / zoom } as CSSProperties;
  const root = points.get(ORIGIN)!;
  return <ViewportPortal>
    <div className="emw-atlas" data-testid="constellation" style={style} data-roomy={chart.roomy || undefined} data-compact={row < .34 || column < .22 || undefined}>
      <svg width="1" height="1" aria-hidden>
        {session.directions.map(d => {
          const to = points.get(d.id);
          if (!to) return null;
          const parent = d.kind ? nearestParent(session, d, id => points.get(id)?.x, to.x)?.id : d.parentId;
          const from = parent && points.get(parent);
          if (!from) return null;
          const start = from.y + (parent === ORIGIN || d.kind ? 0 : size * .94 / zoom);
          const mid = (start + to.y) / 2;
          return <path key={d.id} d={`M${from.x} ${from.y} V${start} C${from.x} ${mid} ${to.x} ${mid} ${to.x} ${to.y}`}
            vectorEffect="non-scaling-stroke" data-route={route.has(d.id) || undefined} data-join={d.kind} />;
        })}
      </svg>
      <button type="button" className="emw-atlas-star emw-atlas-sun" style={{ left: root.x, top: root.y }}
        title={session.origin?.title} aria-label="打开原点" onClick={() => onJump(ORIGIN)}><Sun large /><strong>{session.origin?.title}</strong></button>
      {session.directions.map(d => {
        const point = points.get(d.id);
        if (!point) return null;
        return <button key={d.id} type="button" className="emw-atlas-star" data-id={d.id} aria-label={d.title} title={d.title}
          style={{ left: point.x, top: point.y, '--orbit': `var(--emw-planet-${planetOf(session, d)})` } as CSSProperties}
          aria-current={d.id === active ? 'location' : undefined} data-route={route.has(d.id) || undefined}
          onClick={() => onJump(d.id)}>
          <DirectionFace session={session} direction={d} size={size} />
          <strong>{d.title}</strong>
        </button>;
      })}
    </div>
  </ViewportPortal>;
}
