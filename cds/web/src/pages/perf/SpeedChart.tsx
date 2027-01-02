import { useId, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { HEALTH_GOAL, fmtDay, fmtMs, okPercent, type CurvePoint, type DayReading } from '../../../../src/shared/speed';

export function useWidth() {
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
  points: Point[]; max: number; min: number; height: number; tone: 'ok' | 'bad' | 'brand'; standard?: number; mark?: string; ends?: [string, string]; label: string;
}) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const fade = useId();
  const top = 22, bottom = 24, side = 6;
  const x = (i: number) => points.length === 1 ? width - side : side + i * (width - side * 2) / (points.length - 1);
  const y = (v: number) => top + (1 - (Math.min(max, Math.max(min, v)) - min) / Math.max(1, max - min)) * (height - top - bottom);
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
      <defs><linearGradient id={fade} x1="0" x2="0" y1="0" y2="1"><stop offset="0" className="fade" stopOpacity={0.26} /><stop offset="1" className="fade" stopOpacity={0} /></linearGradient></defs>
      <line className="base" x1={0} x2={width} y1={height - bottom} y2={height - bottom} />
      {standard !== undefined && <line className="std" x1={0} x2={width} y1={y(standard)} y2={y(standard)} />}
      {drawn.length > 1 && <path className="area" fill={`url(#${fade})`} d={`${path}L${x(last!.i)},${height - bottom}L${x(drawn[0].i)},${height - bottom}Z`} />}
      <path className="line" d={path} />
      {drawn.length < 10 && drawn.map(p => <circle key={p.day} className="dot" cx={x(p.i)} cy={y(p.v)} r={3} />)}
      {last && <circle className="dot end" cx={x(last.i)} cy={y(last.v)} r={4.5} />}
      {near && <><line className="cursor" x1={x(near.i)} x2={x(near.i)} y1={top} y2={height - bottom} /><circle className="dot end" cx={x(near.i)} cy={y(near.v)} r={4.5} /></>}
      {ends && <>
        <text className="sp-axis-end" x={width - side} y={top - 6} textAnchor="end">{ends[0]}</text>
        <text className="sp-axis-end" x={width - side} y={height - bottom - 6} textAnchor="end">{ends[1]}</text>
      </>}
      <text x={side} y={height - 6}>{points.length > 1 ? fmtDay(points[0].day) : ''}</text>
      <text x={width - side} y={height - 6} textAnchor="end">今天</text>
    </svg>}
    {standard !== undefined && width > 0 && <span className="sp-std" style={{ top: y(standard) }}>{mark}</span>}
    {near && <span className="sp-tip" style={{ left: Math.min(width - 96, Math.max(96, x(near.i))) }}><b>{near.tip}</b>{near.i === points.length - 1 ? '今天' : fmtDay(near.day)}</span>}
  </div>;
}

/** 不慢占比的走势，虚线是目标。 */
export function OkCurve({ points }: { points: CurvePoint[] }) {
  const rows = points.map(p => {
    const v = okPercent(p);
    return { day: p.day, v, tip: v === null ? '' : `${v}% 达标 · ${p.ok} 合格 / ${p.slow} 慢` };
  });
  const lowest = Math.min(HEALTH_GOAL, ...rows.map(r => r.v ?? 100));
  const floor = Math.max(0, Math.floor((lowest - 6) / 10) * 10);
  return <div className="sp-curve">
    <Line points={rows} max={100} min={floor} height={184} tone="brand" standard={HEALTH_GOAL} mark={`目标 ${HEALTH_GOAL}%`} ends={['100%', `${floor}%`]} label="不慢的接口占比，近 30 天" />
    {points.length === 1 && <p>从今天开始自动记录，明天起展示完整变化趋势</p>}
  </div>;
}

/** 卡片里的小走势，只看方向。 */
export function Spark({ points }: { points: CurvePoint[] }) {
  const rows = points.map(okPercent), W = 96, H = 32;
  const low = Math.min(HEALTH_GOAL - 5, ...rows.map(v => v ?? 100));
  const x = (i: number) => rows.length === 1 ? W - 4 : 4 + i * (W - 8) / (rows.length - 1), y = (v: number) => 4 + (100 - v) / Math.max(1, 100 - low) * (H - 8);
  const drawn = rows.map((v, i) => ({ v, i })).filter((p): p is { v: number; i: number } => p.v !== null);
  const end = drawn.at(-1);
  return <svg className="sp-spark" viewBox={`0 0 ${W} ${H}`} aria-hidden>
    <line x1={0} x2={W} y1={y(HEALTH_GOAL)} y2={y(HEALTH_GOAL)} />
    <path d={drawn.map((p, n) => `${n ? 'L' : 'M'}${x(p.i)},${y(p.v)}`).join('')} />
    {end && <circle cx={x(end.i)} cy={y(end.v)} r={3} />}
  </svg>;
}

export function TimeCurve({ days, std, slow }: { days: { day: string; r: DayReading | null }[]; std: number; slow: boolean }) {
  const first = Math.max(0, days.findIndex(d => d.r));
  const rows = days.slice(first).map(d => ({ day: d.day, v: d.r?.p75 ?? null, tip: d.r ? `P75 ${fmtMs(d.r.p75)} · 中位 ${fmtMs(d.r.p50)} · ${d.r.n} 次` : '' }));
  const peak = Math.max(std * 1.25, ...rows.map(r => (r.v ?? 0) * 1.12));
  return <Line points={rows} max={peak} min={0} height={168} tone={slow ? 'bad' : 'ok'} standard={std} mark={`标准 ${fmtMs(std)}`} ends={[fmtMs(peak), '0']} label="每天的耗时，近 30 天" />;
}
