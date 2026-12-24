import type { PerfEndpointView, PerfLevel } from '../../../../src/shared/perf';
import { fx, ms, pct, type PerfRow } from './perf-model';

/* 倍数用以 2 为底的对数刻度：0.5× 与 2× 离标准线一样远。 */
const LO = Math.log2(0.25), HI = Math.log2(8);
export const ratioX = (r: number) => Math.min(1, Math.max(0, (Math.log2(Math.max(r, 0.01)) - LO) / (HI - LO)));

/** 达标率圆环：环的长度是现在，细刻度是上次。 */
export function PassGauge({ rate, before }: { rate?: number; before?: number }) {
  const R = 44, C = 2 * Math.PI * R;
  const value = rate ?? 0;
  const tick = before !== undefined ? before * 360 - 90 : undefined;
  return <div className="pf-gauge" role="img" aria-label={`达标率 ${pct(rate)}`}>
    <svg viewBox="0 0 108 108">
      <circle cx="54" cy="54" r={R} className="pf-gauge-track" />
      {rate !== undefined && <circle cx="54" cy="54" r={R} className="pf-gauge-fill" data-tone={value >= 0.8 ? 'ok' : value >= 0.5 ? 'warn' : 'bad'}
        strokeDasharray={`${(C * value).toFixed(1)} ${C.toFixed(1)}`} transform="rotate(-90 54 54)" />}
      {tick !== undefined && <line x1="54" y1="4" x2="54" y2="14" className="pf-gauge-tick" transform={`rotate(${tick + 90} 54 54)`} />}
    </svg>
    <div className="pf-gauge-v"><b>{rate === undefined ? '-' : Math.round(value * 100)}</b>{rate !== undefined && <small>%</small>}</div>
  </div>;
}

/** 标准线：每个点是一个接口，横轴是相对本类标准的倍数，竖线是 1×。 */
export function StandardStrip({ rows, onPick }: { rows: PerfRow[]; onPick: (key: string) => void }) {
  const placed = rows.filter(r => r.now !== undefined);
  const W = 1000, H = 220, mid = 120, step = 15;
  const lanes = new Map<number, number>();
  const dots = placed.slice().sort((a, b) => a.now! - b.now!).map(r => {
    const x = 16 + ratioX(r.now!) * (W - 32);
    const bucket = Math.round(x / 15);
    const n = lanes.get(bucket) ?? 0;
    lanes.set(bucket, n + 1);
    const y = mid + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * step;
    return { r, x, y: Math.max(14, Math.min(H - 30, y)) };
  });
  const one = 16 + ratioX(1) * (W - 32);
  const ticks = [0.25, 0.5, 1, 2, 4, 8];
  return <svg className="pf-strip" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img"
    aria-label={`${placed.length} 个接口相对标准的位置`}>
    <rect x="0" y="0" width={one} height={H - 22} className="pf-zone-ok" />
    <rect x={one} y="0" width={W - one} height={H - 22} className="pf-zone-bad" />
    {ticks.map(t => <g key={t}>
      <line x1={16 + ratioX(t) * (W - 32)} x2={16 + ratioX(t) * (W - 32)} y1="0" y2={H - 22} className="pf-grid" />
      <text x={16 + ratioX(t) * (W - 32)} y={H - 6} className="pf-axis" textAnchor={t === 0.25 ? 'start' : t === 8 ? 'end' : 'middle'}>{t}×</text>
    </g>)}
    {dots.filter(d => d.r.before !== undefined && Math.abs(d.r.delta!) >= 0.1).map(d => {
      const bx = 16 + ratioX(d.r.before!) * (W - 32);
      return <line key={`t${d.r.e.key}`} x1={bx} x2={d.x} y1={d.y} y2={d.y} className="pf-trail" data-tone={d.r.delta! < 0 ? 'ok' : 'bad'} />;
    })}
    <line x1={one} x2={one} y1="0" y2={H - 22} className="pf-one" />
    {dots.map(d => <g key={d.r.e.key} className="pf-dot" data-tone={d.r.tone} data-counted={d.r.counted} role="button" tabIndex={0}
      aria-label={`${d.r.e.method} ${d.r.e.path} ${fx(d.r.now)}`} onClick={() => onPick(d.r.e.key)}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(d.r.e.key); } }}>
      <title>{`${d.r.e.method} ${d.r.e.path} · ${fx(d.r.now)}${d.r.counted ? '' : '（未计入）'}`}</title>
      {d.r.tone === 'warn' ? <rect x={d.x - 5} y={d.y - 5} width="10" height="10" transform={`rotate(45 ${d.x} ${d.y})`} />
        : <circle cx={d.x} cy={d.y} r="6.5" />}
    </g>)}
  </svg>;
}

/** 分类走势：每根柱是一次快照的达标率，最后一根是现在。 */
export function CategoryBars({ trend }: { trend: (number | null)[] }) {
  const shown = trend.slice(-14);
  const W = 280, H = 40, gap = 3, bw = Math.max(4, (W - gap * (Math.max(shown.length, 1) - 1)) / Math.max(shown.length, 1));
  return <svg className="pf-cbars" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
    {shown.map((v, i) => {
      const x = i * (bw + gap);
      const last = i === shown.length - 1;
      return <g key={i} data-last={last}>
        <rect x={x} y="0" width={bw} height={H} className="pf-cbar-bg" data-empty={v === null} />
        {v !== null && <rect x={x} y={H - v * H} width={bw} height={v * H} className="pf-cbar" />}
        {last && <rect x={x + 0.75} y="0.75" width={bw - 1.5} height={H - 1.5} className="pf-cbar-now" />}
      </g>;
    })}
  </svg>;
}

/** 分类点阵：本类全部接口相对标准线的位置。 */
export function CategoryDots({ rows, onPick }: { rows: PerfRow[]; onPick: (key: string) => void }) {
  const W = 360, H = 30, one = 16 + ratioX(1) * (W - 32);
  const lanes = new Map<number, number>();
  return <svg className="pf-cdots" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="本类接口与标准">
    <rect x="0" y="0" width={one} height={H} className="pf-zone-ok" />
    <rect x={one} y="0" width={W - one} height={H} className="pf-zone-bad" />
    <line x1={one} x2={one} y1="0" y2={H} className="pf-one" />
    {rows.filter(r => r.now !== undefined).map(r => {
      const x = 16 + ratioX(r.now!) * (W - 32);
      const b = Math.round(x / 9), n = lanes.get(b) ?? 0;
      lanes.set(b, n + 1);
      const y = 15 + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 7;
      return <g key={r.e.key} className="pf-dot" data-tone={r.tone} data-counted={r.counted} onClick={() => onPick(r.e.key)}>
        <title>{`${r.e.path} · ${fx(r.now)}`}</title>
        {r.tone === 'warn' ? <rect x={x - 3.5} y={y - 3.5} width="7" height="7" transform={`rotate(45 ${x} ${y})`} /> : <circle cx={x} cy={y} r="4" />}
      </g>;
    })}
  </svg>;
}

/** 接口行里的小走势：虚线是本类标准，空心点是上次，实心点是现在。 */
export function Spark({ row, count }: { row: PerfRow; count: number }) {
  const W = 96, H = 28;
  const values = row.e.history.map((v, i) => v == null ? null : { r: v / row.threshold, i }).filter(Boolean) as { r: number; i: number }[];
  if (!values.length) return <span className="pf-ep-na">{row.e.self ? '仅自报' : '未复测'}</span>;
  const rs = values.map(v => v.r).concat([1]);
  let lo = Math.log2(Math.min(...rs) * 0.8), hi = Math.log2(Math.max(...rs) * 1.25);
  if (hi - lo < 1) { const m = (hi + lo) / 2; lo = m - 0.5; hi = m + 0.5; }
  const y = (r: number) => 2 + (hi - Math.log2(r)) / (hi - lo) * (H - 4);
  const x = (i: number) => 4 + (count > 1 ? i * (W - 8) / (count - 1) : (W - 8) / 2);
  const y1 = y(1);
  const last = values[values.length - 1], prev = values.length > 1 ? values[values.length - 2] : undefined;
  return <svg className="pf-spark" viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
    <rect x="0" y="0" width={W} height={Math.max(0, y1)} className="pf-spark-bad" />
    <line x1="0" x2={W} y1={y1} y2={y1} className="pf-spark-std" />
    {values.length > 1 && <polyline points={values.map(v => `${x(v.i).toFixed(1)},${y(v.r).toFixed(1)}`).join(' ')} className="pf-spark-line" />}
    {prev && <circle cx={x(prev.i)} cy={y(prev.r)} r="2.2" className="pf-spark-before" />}
    <circle cx={x(last.i)} cy={y(last.r)} r="2.8" className="pf-spark-now" data-tone={last.r <= 1 ? 'ok' : 'bad'} />
  </svg>;
}

const levelTone: Record<number, string> = { 1: 'self', 2: 'l2', 3: 'l3', 4: 'l4' };

/** 接口档案的大走势：每次快照的 P75，按证据等级着色，带标准线。 */
export function HistoryChart({ e, threshold, snapshots }: { e: PerfEndpointView; threshold: number; snapshots: { at: number; label: string }[] }) {
  const W = 640, H = 200, padL = 52, padB = 26;
  const shown: { v: number | null; i: number; level: PerfLevel | null }[] = e.history.map((v, i) => ({ v, i, level: e.levels[i] }))
    .filter(p => p.level !== null);
  const selfValues = shown.filter(p => p.v === null).length;
  const values = shown.filter(p => p.v !== null).map(p => p.v as number);
  if (!values.length) return <p className="pf-empty-line">还没有计入的测量。{selfValues ? '只有智能体自报，等 CDS 复测后才画走势。' : ''}</p>;
  const max = Math.max(threshold * 1.4, ...values) * 1.08;
  const y = (v: number) => (H - padB) - v / max * (H - padB - 8);
  const x = (i: number) => padL + (snapshots.length > 1 ? i * (W - padL - 12) / (snapshots.length - 1) : (W - padL - 12) / 2);
  const counted = shown.filter(p => p.v !== null);
  return <svg className="pf-history" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="历次 P75 与标准">
    <rect x={padL} y="8" width={W - padL - 12} height={Math.max(0, y(threshold) - 8)} className="pf-zone-bad" />
    {[0, threshold, max * 0.92].map((v, i) => <g key={i}>
      <line x1={padL} x2={W - 12} y1={y(v)} y2={y(v)} className={i === 1 ? 'pf-one' : 'pf-grid'} />
      <text x={padL - 6} y={y(v) + 4} textAnchor="end" className="pf-axis">{ms(v)}</text>
    </g>)}
    {counted.length > 1 && <polyline points={counted.map(p => `${x(p.i)},${y(p.v!)}`).join(' ')} className="pf-history-line" />}
    {counted.map(p => <circle key={p.i} cx={x(p.i)} cy={y(p.v!)} r="4.5" className="pf-history-pt" data-level={levelTone[p.level ?? 2]}
      data-tone={p.v! <= threshold ? 'ok' : 'bad'}><title>{`${snapshots[p.i]?.label ?? ''} · ${ms(p.v!)}`}</title></circle>)}
    <text x={W - 12} y={y(threshold) - 6} textAnchor="end" className="pf-axis pf-axis-std">标准 {ms(threshold)}</text>
  </svg>;
}
