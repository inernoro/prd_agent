import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { fmtDay, fmtMs, okPercent, type CurvePoint, type DayReading } from '../../../../src/shared/speed';

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el); setWidth(el.clientWidth);
    return () => watch.disconnect();
  }, []);
  return [ref, width] as const;
}

interface Point { day: string; v: number | null; tip: string }

/** 一条线加一个可选的标准线。悬停或手指划过时显示当天的数。 */
function Line({ points, max, min, height, tone, standard, mark, ends, label }: {
  points: Point[]; max: number; min: number; height: number; tone: 'ok' | 'bad'; standard?: number; mark?: string; ends?: [string, string]; label: string;
}) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const top = 20, bottom = 24, side = 6;
  const x = (i: number) => points.length === 1 ? width - side : side + i * (width - side * 2) / (points.length - 1);
  const y = (v: number) => top + (1 - (Math.min(max, Math.max(min, v)) - min) / (max - min)) * (height - top - bottom);
  const drawn = points.map((p, i) => ({ ...p, i })).filter((p): p is Point & { i: number; v: number } => p.v !== null);
  const path = drawn.map((p, n) => `${n ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const last = drawn.at(-1);
  const near = at === null ? undefined : drawn.reduce<(typeof drawn)[number] | undefined>((a, p) => !a || Math.abs(p.i - at) < Math.abs(a.i - at) ? p : a, undefined);
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setAt(points.length < 2 ? 0 : (e.clientX - box.left - side) / ((width - side * 2) / (points.length - 1)));
  };
  return <div className="sp-chart" ref={ref} data-tone={tone}>
    {width > 0 && <svg width={width} height={height} role="img" aria-label={label} onPointerMove={move} onPointerLeave={() => setAt(null)}>
      <line className="base" x1={0} x2={width} y1={height - bottom} y2={height - bottom} />
      {ends && <line className="base" x1={0} x2={width} y1={y(max)} y2={y(max)} />}
      {standard !== undefined && <line className="std" x1={0} x2={width} y1={y(standard)} y2={y(standard)} />}
      {drawn.length > 1 && <path className="area" d={`${path}L${x(last!.i)},${height - bottom}L${x(drawn[0].i)},${height - bottom}Z`} />}
      <path className="line" d={path} />
      {drawn.length < 8 && drawn.map(p => <circle key={p.day} className="dot" cx={x(p.i)} cy={y(p.v)} r={3} />)}
      {last && <circle className="dot end" cx={x(last.i)} cy={y(last.v)} r={4.5} />}
      {near && <><line className="cursor" x1={x(near.i)} x2={x(near.i)} y1={top} y2={height - bottom} /><circle className="dot end" cx={x(near.i)} cy={y(near.v)} r={4.5} /></>}
      {ends && <><text x={side} y={y(max) - 5}>{ends[0]}</text><text x={side} y={height - bottom - 6}>{ends[1]}</text></>}
      <text x={side} y={height - 6}>{points.length > 1 ? fmtDay(points[0].day) : ''}</text>
      <text x={width - side} y={height - 6} textAnchor="end">今天</text>
    </svg>}
    {standard !== undefined && width > 0 && <span className="sp-std" style={{ top: y(standard) }}>{mark}</span>}
    {near && <span className="sp-tip" style={{ left: Math.min(width - 80, Math.max(80, x(near.i))) }}><b>{near.tip}</b>{near.i === points.length - 1 ? '今天' : fmtDay(near.day)}</span>}
  </div>;
}

export function OkCurve({ points }: { points: CurvePoint[] }) {
  const rows = points.map(p => { const v = okPercent(p); return { day: p.day, v, tip: v === null ? '' : `${v}% 不慢，${p.slow} 个慢` }; });
  const lowest = Math.min(...rows.map(r => r.v ?? 100));
  const floor = Math.max(0, Math.floor((lowest - 8) / 10) * 10);
  return <div className="sp-curve">
    <Line points={rows} max={100} min={floor} height={184} tone="ok" ends={['100%', `${floor}%`]} label="不慢的接口占比，近 30 天" />
    {points.length === 1 && <p>从今天开始记，明天起就能看到变化</p>}
  </div>;
}

export function TimeCurve({ days, std, slow }: { days: { day: string; r: DayReading | null }[]; std: number; slow: boolean }) {
  const first = Math.max(0, days.findIndex(d => d.r));
  const rows = days.slice(first).map(d => ({ day: d.day, v: d.r?.p75 ?? null, tip: d.r ? `${fmtMs(d.r.p75)} · ${d.r.n} 次` : '' }));
  const peak = Math.max(std * 1.25, ...rows.map(r => (r.v ?? 0) * 1.1));
  return <Line points={rows} max={peak} min={0} height={168} tone={slow ? 'bad' : 'ok'} standard={std} mark={`标准 ${fmtMs(std)}`} label="每天的耗时，近 30 天" />;
}
