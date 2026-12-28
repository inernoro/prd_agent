import { useMemo, useState, type CSSProperties } from 'react';
import { HEALTH_GOAL, fmtMs, meetsGoal, okPercent, type SpeedItem } from '../../../../src/shared/speed';
import { laneLayout, laneX, LANE_TICKS, nameOf } from './speed-view';
import { useWidth } from './SpeedChart';

export interface Lane { id: string; name: string; note: string; items: SpeedItem[] }

/** 每个点是一个接口，越靠右越慢；所有泳道共用同一条标准线，过线的就是要改的。 */
export function SpeedLanes({ lanes, onOpen, onLane }: { lanes: Lane[]; onOpen: (i: SpeedItem) => void; onLane?: (id: string) => void }) {
  return <div className="sp-lanes">
    <div className="sp-lane sp-lane-axis" aria-hidden><span /><div className="sp-axis">{LANE_TICKS.map(t => <i key={t.ratio} data-std={t.ratio === 1 || undefined} style={{ left: `${laneX(t.ratio) * 100}%` }}>{t.name}</i>)}</div><span /></div>
    {lanes.map(l => {
      const slow = l.items.filter(i => i.state === 'slow').length;
      const percent = okPercent({ ok: l.items.length - slow, slow }), good = percent !== null && meetsGoal(percent);
      const name = <><b>{l.name}</b><small>{l.note}</small></>;
      return <section key={l.id} className="sp-lane" data-tone={percent === null ? 'none' : good ? 'ok' : 'bad'} data-slow={slow > 0 || undefined} aria-label={`${l.name}，${l.items.length} 个接口，${slow} 个慢`}>
        {onLane ? <button type="button" className="sp-lane-name" onClick={() => onLane(l.id)}>{name}</button> : <div className="sp-lane-name">{name}</div>}
        <Dots items={l.items} onOpen={onOpen} />
        <div className="sp-lane-end">{percent !== null ? <><b>{good ? '达标' : `差 ${HEALTH_GOAL - percent}%`}</b><small>{slow ? `${slow} / ${l.items.length} 慢` : `${l.items.length} 个`}</small></> : <small>还没有数据</small>}</div>
      </section>;
    })}
  </div>;
}

function Dots({ items, onOpen }: { items: SpeedItem[]; onOpen: (i: SpeedItem) => void }) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const size = width < 480 ? 8 : 11;
  const { dots, height } = useMemo(() => laneLayout(items.map(i => i.now.p75 / i.std), width, size), [items, width, size]);
  const hit = at === null ? undefined : items[at];
  return <div className="sp-dots" ref={ref} style={{ height, '--std-at': `${laneX(1) * 100}%` } as CSSProperties}>
    <u style={{ left: `${laneX(1) * 100}%` }} />
    {width > 0 && <svg width={width} height={height} aria-hidden onPointerLeave={() => setAt(null)}>
      {dots.map((d, n) => <circle key={items[n].projectId + items[n].key} cx={d.x} cy={height / 2 + d.y} r={(size - 1) / 2 + (at === n ? 2 : 0)} data-slow={items[n].state === 'slow' || undefined}
        style={{ animationDelay: `${Math.round(d.x / width * 420)}ms` }} onPointerEnter={() => setAt(n)} onClick={() => onOpen(items[n])} />)}
    </svg>}
    {hit && <span className="sp-tip" style={{ left: Math.min(width - 110, Math.max(110, dots[at!].x)) }}><b>{nameOf(hit.key).path}</b>{fmtMs(hit.now.p75)}，标准 {fmtMs(hit.std)}</span>}
  </div>;
}
