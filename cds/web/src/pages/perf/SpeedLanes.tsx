import { ChevronRight } from 'lucide-react';
import { useMemo, useState, type CSSProperties } from 'react';
import { HEALTH_GOAL, fmtMs, meetsGoal, okPercent, type CurvePoint, type SpeedItem } from '../../../../src/shared/speed';
import { laneLayout, laneX, LANE_TICKS, nameOf } from './speed-view';
import { Spark, useWidth } from './SpeedChart';

export interface Lane { id: string; name: string; note: string; items: SpeedItem[]; curve?: CurvePoint[] }

/** 一张画布：每个点是一个接口，越靠右越慢；标准线从顶贯到底，过线的就是要改的。没有数据的不占行，收在最下面一句话里。 */
export function SpeedLanes({ lanes, onOpen, onLane }: { lanes: Lane[]; onOpen: (i: SpeedItem) => void; onLane?: (id: string) => void }) {
  const lit = lanes.filter(l => l.items.length), empty = lanes.filter(l => !l.items.length);
  return <div className="sp-plate">
    <div className="sp-lanes" data-spark={lit.some(l => (l.curve?.length ?? 0) > 1) || undefined}>
      <div className="sp-lane sp-zone" aria-hidden><span /><div style={AT}><i /></div><span /></div>
      <div className="sp-lane sp-lane-axis" aria-hidden><span /><div className="sp-axis">{LANE_TICKS.map(t => <i key={t.ratio} data-std={t.ratio === 1 || undefined} style={{ left: `${laneX(t.ratio) * 100}%` }}>{t.name}</i>)}</div><span /></div>
      {lit.map(l => {
        const slow = l.items.filter(i => i.state === 'slow').length;
        const percent = okPercent({ ok: l.items.length - slow, slow }) ?? 0, good = meetsGoal(percent);
        const name = <><b title={l.name}><span>{l.name}</span>{onLane && <ChevronRight aria-hidden />}</b><small>{l.note}</small></>;
        return <section key={l.id} className="sp-lane" data-tone={good ? 'ok' : 'bad'} aria-label={`${l.name}，${l.items.length} 个接口，${slow} 个慢`}>
          {onLane ? <button type="button" className="sp-lane-name" onClick={() => onLane(l.id)}>{name}</button> : <div className="sp-lane-name">{name}</div>}
          <Dots items={l.items} onOpen={onOpen} />
          <div className="sp-lane-end" data-go={onLane ? '' : undefined} onClick={onLane && (() => onLane(l.id))}>
            {l.curve && l.curve.length > 1 && <Spark points={l.curve} />}
            <span><b>{percent}<i>%</i></b><small>{good ? '达标' : `差 ${HEALTH_GOAL - percent}%`}</small></span>
          </div>
        </section>;
      })}
    </div>
    {empty.length > 0 && <p className="sp-none">{empty.map(l => l.name).join('、')}还没有数据</p>}
  </div>;
}

const AT = { '--std-at': `${laneX(1) * 100}%` } as CSSProperties;

function Dots({ items, onOpen }: { items: SpeedItem[]; onOpen: (i: SpeedItem) => void }) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const size = width < 480 ? 8 : 11, ratios = useMemo(() => items.map(i => i.now.p75 / i.std), [items]);
  const { dots, height } = useMemo(() => laneLayout(ratios, width, size), [ratios, width, size]);
  const hit = at === null ? undefined : items[at];
  return <div className="sp-dots" ref={ref} style={{ ...AT, height }}>
    <u />
    {width > 0 && <svg width={width} height={height} aria-hidden onPointerLeave={() => setAt(null)}>
      {dots.map((d, n) => <circle key={items[n].projectId + items[n].key} cx={d.x} cy={height / 2 + d.y} r={(size - 2) / 2 + (at === n ? 2 : 0)} data-slow={items[n].state === 'slow' || undefined}
        fillOpacity={items[n].state === 'slow' ? 1 : 0.35 + 0.6 * laneX(ratios[n]) / laneX(1)} style={{ animationDelay: `${Math.round(d.x / width * 420)}ms` }} onPointerEnter={() => setAt(n)} onClick={() => onOpen(items[n])} />)}
    </svg>}
    {hit && <span className="sp-tip" style={{ left: Math.min(width - 110, Math.max(110, dots[at!].x)) }}><b>{nameOf(hit.key).path}</b>{fmtMs(hit.now.p75)}，标准 {fmtMs(hit.std)}</span>}
  </div>;
}
