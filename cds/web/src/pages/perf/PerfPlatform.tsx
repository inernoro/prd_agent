/* 持续优化 · 平台总面板：全平台达标率走势、分布迁移、各项目、每周动向与记录。
 * 每周走势（timeline）由服务端按周汇总后提供；没有时只展示各项目当前摘要，不拼凑曲线。 */
import { useState, type ReactNode } from 'react';
import { perfCategory, type PerfProjectSummary } from '../../../../src/shared/perf';
import { fx, md, shortPath } from './board-model';
import { Frame, TokBar } from './PerfOverview';
import { Count, Delta, Gly, Head, pp, useWidth } from './PerfParts';

export interface PerfPlatformWeek { label: string; rate: number; endpoints: number; up: number; down: number; savedHours?: number; ratios?: number[] }
export interface PerfPlatformTimeline {
  since: number; weeks: PerfPlatformWeek[]; optimizations?: number; regressions?: number;
  milestones: { week: number; text: string; kind: 'join' | 'std' }[];
  events: { at: number; kind: 'up' | 'down' | 'join' | 'std'; text: string; project?: string }[];
}
export type PerfPlatformProject = PerfProjectSummary & { faster?: number; slower?: number };
export interface PerfPlatformView { projects: PerfPlatformProject[]; timeline?: PerfPlatformTimeline }

const pctOf = (p: PerfProjectSummary) => p.counted ? Math.round(p.passing / p.counted * 100) : 0;
const firstRate = (p: PerfProjectSummary) => { const v = p.trend.find(x => x != null); return v == null ? undefined : Math.round(v * 100); };

/** 节点文字的估计宽度（11px 字号：汉字约一个字号宽，其余约 0.58 个字号宽） */
const textW = (s: string) => [...s].reduce((n, ch) => n + (/[\u2E80-\uFFFF]/.test(ch) ? 11.5 : 6.6), 0);
const anchorOf = (week: number, li: number) => week === 0 ? 'start' : week > li - 2 ? 'end' : 'middle';
/** 给曲线节点分配上下两行文字；两行都会和已放下的文字重叠时只留圆点，悬停仍能看到当周数据 */
function placeMilestones<M extends { week: number; text: string }>(list: M[], xOf: (m: M) => number, li: number, W: number) {
  const rows: [number, number][][] = [[], []];
  return list.map((m, k) => {
    const w = textW(m.text), a = anchorOf(m.week, li), cx = xOf(m);
    const l = Math.max(0, a === 'start' ? cx : a === 'end' ? cx - w : cx - w / 2), r = Math.min(W, l + w);
    const fits = (row: number) => rows[row].every(([a0, b0]) => r + 8 < a0 || l > b0 + 8);
    const pref = k % 2, row = fits(pref) ? pref : fits(1 - pref) ? 1 - pref : null;
    if (row !== null) rows[row].push([l, r]);
    return { m, row };
  });
}

function HeroCurve({ t }: { t: PerfPlatformTimeline }) {
  const [box, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number>();
  const wk = t.weeks, H = 250, L = 36, R = 16, T = 30, B = 24;
  const x = (i: number) => L + i * (W - L - R) / Math.max(1, wk.length - 1), y = (v: number) => T + (1 - v) * (H - T - B);
  const maxIf = Math.max(1, ...wk.map(w => w.endpoints)) * 1.05, yb = (v: number) => H - B - v / maxIf * (H - T - B) * 0.35;
  const pts = wk.map((w, i) => [x(i), y(w.rate)] as const), d = `M${pts.map(p => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' L')}`;
  let len = 0; for (let k = 1; k < pts.length; k++) len += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
  const bw = (W - L - R) / wk.length * 0.5, li = wk.length - 1, h = hover !== undefined ? wk[hover] : undefined;
  return <div className="pf-curve" ref={box}>
    <svg viewBox={`0 0 ${W} ${H}`} style={{ height: `${H / 16}rem` }} role="img" aria-label="全平台达标率走势"
      onMouseMove={e => { const r = e.currentTarget.getBoundingClientRect(), px = (e.clientX - r.left) * W / r.width; setHover(Math.max(0, Math.min(li, Math.round((px - L) / ((W - L - R) / Math.max(1, li)))))); }}
      onMouseLeave={() => setHover(undefined)}>
      <defs><linearGradient id="pv-hg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="hsl(var(--ok))" stopOpacity="0.32" /><stop offset="1" stopColor="hsl(var(--ok))" stopOpacity="0" /></linearGradient></defs>
      {[0, 0.25, 0.5, 0.75, 1].map(v => <g key={v}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={v === 1 ? 'hsl(var(--foreground) / 0.5)' : 'hsl(var(--hairline))'} strokeDasharray={v === 1 ? '4 3' : undefined} />
        <text x={L - 6} y={y(v) + 3.5} textAnchor="end" className="pf-ax">{v * 100}%</text></g>)}
      <text x={W - R} y={y(1) - 6} textAnchor="end" className="pf-ax pf-ax-b">全部达标 100%</text>
      {wk.map((w, i) => <g key={i}><rect className="pv-rise" style={{ animationDelay: `${i * 40}ms` }} x={x(i) - bw / 2} y={yb(w.endpoints)} width={bw} height={H - B - yb(w.endpoints)} rx="2" fill="hsl(var(--muted-foreground) / 0.18)" />
        {(i % 2 === 0 || i === li) && <text x={x(i)} y={H - 6} textAnchor="middle" className="pf-ax">{w.label}</text>}</g>)}
      <path className="pv-rise" style={{ animationDelay: '900ms' }} d={`${d} L${x(li)} ${H - B} L${x(0)} ${H - B}Z`} fill="url(#pv-hg)" />
      <path className="pv-draw" style={{ ['--len' as string]: Math.ceil(len) }} d={d} fill="none" stroke="hsl(var(--ok))" strokeWidth="2.75" strokeLinejoin="round" strokeLinecap="round" />
      {placeMilestones(t.milestones.filter(m => m.week <= li), m => x(m.week), li, W).map(({ m, row }, k) => {
        const mx = x(m.week), my = y(wk[m.week].rate), c = m.kind === 'join' ? 'info' : 'foreground';
        return <g key={k} className="pv-rise" style={{ animationDelay: `${1200 + k * 120}ms` }}>
          <line x1={mx} x2={mx} y1={my + 6} y2={H - B} stroke={`hsl(var(--${c}) / 0.35)`} strokeDasharray="2 2" />
          <circle cx={mx} cy={my} r="4.5" fill="hsl(var(--surface-raised))" stroke={`hsl(var(--${c}))`} strokeWidth="2" />
          {row !== null && <text x={mx} y={my + (row ? 18 : -10)} textAnchor={anchorOf(m.week, li)} className="pf-ax" fill={`hsl(var(--${m.kind === 'join' ? 'info' : 'muted-foreground'}))`}>{m.text}</text>}</g>;
      })}
      <g className="pv-rise" style={{ animationDelay: '1900ms' }}><circle cx={x(li)} cy={y(wk[li].rate)} r="6" fill="hsl(var(--ok))" stroke="hsl(var(--surface-raised))" strokeWidth="2" />
        <circle cx={x(li)} cy={y(wk[li].rate)} r="11" fill="none" stroke="hsl(var(--ok))" opacity="0.4" /></g>
      {hover !== undefined && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="hsl(var(--foreground) / 0.3)" />}
    </svg>
    {h && <div className="pv-tip" style={{ left: `${Math.min(W - 200, x(hover!) + 14) / 16}rem`, top: '2.5rem' }}>
      <div className="pv-mute">{h.label} 当周</div><div className="k"><span>达标率</span><b>{Math.round(h.rate * 100)}%</b></div>
      <div className="k"><span className="pv-mute">接口数</span><span>{h.endpoints}</span></div>
      <div className="k"><span className="pv-mute">新达标 / 回退</span><span><span className="pv-t-ok">{h.up}</span> / <span className="pv-t-bad">{h.down}</span></span></div></div>}
  </div>;
}

/** 分布迁移：每行一周，横轴是「实测 ÷ 标准」的 log2，按核密度画成山脊，标准线左侧为达标。 */
function Ridge({ weeks }: { weeks: PerfPlatformWeek[] }) {
  const [box, W] = useWidth<HTMLDivElement>();
  const rowsAll = weeks.map((w, i) => [w, i] as const).filter(([w]) => w.ratios?.length);
  const pick = rowsAll.slice(-8);
  const narrow = W < 640, L = narrow ? 44 : 64, R = narrow ? 52 : 90, rowH = 30, amp = 54, T = 58, H = T + pick.length * rowH + amp * 0.35 + 22;
  const lo = -2.2, hi = 3.2, x = (l: number) => L + (l - lo) / (hi - lo) * (W - L - R), x1 = x(0);
  const maxN = Math.max(1, ...pick.map(([w]) => w.ratios!.length));
  return <div className="pv-ridge" ref={box}>
    <svg viewBox={`0 0 ${W} ${H}`} style={{ height: `${H / 16}rem` }} role="img" aria-label="倍数分布随时间迁移">
      <defs><clipPath id="pv-okc"><rect x="0" y="0" width={x1} height={H} /></clipPath><clipPath id="pv-badc"><rect x={x1} y="0" width={W} height={H} /></clipPath></defs>
      {[-2, -1, 1, 2, 3].map(l => <g key={l}><line x1={x(l)} x2={x(l)} y1={T - 8} y2={H - 18} stroke="hsl(var(--hairline))" /><text x={x(l)} y={H - 4} textAnchor="middle" className="pf-ax">{2 ** l}×</text></g>)}
      {pick.map(([w], r) => {
        const t = pick.length > 1 ? r / (pick.length - 1) : 1, base = T + r * rowH + amp * 0.35, ls = w.ratios!.map(v => Math.log2(Math.max(0.05, v)));
        const bwk = 0.32, dens = (l: number) => ls.reduce((s, v) => s + Math.exp(-0.5 * ((l - v) / bwk) ** 2), 0) / ls.length;
        const ds = Array.from({ length: 121 }, (_, k) => { const l = lo + (hi - lo) * k / 120; return [x(l), dens(l)] as const; });
        const peak = Math.max(...ds.map(p => p[1])) || 1, scale = amp * (0.62 + 0.38 * w.ratios!.length / maxN) / peak;
        const pts = ds.map(([px, v]) => `${px.toFixed(1)} ${(base - v * scale).toFixed(1)}`);
        const area = `M${x(lo)} ${base} L${pts.join(' L')} L${x(hi)} ${base} Z`, line = `M${pts.join(' L')}`;
        return <g key={w.label} className="pv-rise" style={{ animationDelay: `${200 + r * 140}ms` }}>
          <path d={area} fill="hsl(var(--surface-raised))" /><path d={area} fill={`hsl(var(--ok) / ${(0.22 + 0.32 * t).toFixed(2)})`} clipPath="url(#pv-okc)" />
          <path d={area} fill={`hsl(var(--bad) / ${(0.42 - 0.2 * t).toFixed(2)})`} clipPath="url(#pv-badc)" /><path d={line} fill="none" stroke="hsl(var(--foreground) / 0.55)" strokeWidth="1.1" />
          <text x={L - 8} y={base - 2} textAnchor="end" className="pf-ax">{w.label}</text>
          <text x={W - R + 8} y={base - 2} className="pf-rl" data-t={w.rate >= 0.8 ? 'ok' : w.rate >= 0.6 ? '' : 'bad'}>{Math.round(w.rate * 100)}%{!narrow && <tspan className="pf-ax"> 达标</tspan>}</text></g>;
      })}
      <rect className="pv-glow" x={x1 - 5} y={T - 14} width="10" height={H - T - 4} rx="5" fill="hsl(var(--foreground))" opacity="0.18" />
      <line x1={x1} x2={x1} y1={T - 14} y2={H - 18} stroke="hsl(var(--foreground))" strokeWidth="2.5" />
      <rect x={x1 - 30} y={T - 30} width="60" height="18" rx="9" fill="hsl(var(--foreground))" /><text x={x1} y={T - 17} textAnchor="middle" className="pf-pill">标准 1×</text>
      <text x={x1 - 38} y={T - 17} textAnchor="end" className="pf-ax" fill="hsl(var(--ok-ink))">← 达标</text><text x={x1 + 38} y={T - 17} className="pf-ax" fill="hsl(var(--bad))">超标 →</text>
    </svg>
  </div>;
}

function Flow({ weeks }: { weeks: PerfPlatformWeek[] }) {
  const [box, W] = useWidth<HTMLDivElement>(600);
  const H = 186, L = 26, R = 8, mid = 100, bw = (W - L - R) / weeks.length, top = Math.max(10, ...weeks.map(w => Math.max(w.up, w.down))), k = Math.min(4, 80 / top);
  return <div className="pf-flow-box" ref={box}><svg viewBox={`0 0 ${W} ${H}`} style={{ height: `${H / 16}rem` }} role="img" aria-label="每周新达标与回退">
    <line x1={L} x2={W - R} y1={mid} y2={mid} stroke="hsl(var(--hairline-strong))" />
    {[10, 20].filter(v => v <= top).map(v => <g key={v}><text x={L - 4} y={mid - v * k + 3} textAnchor="end" className="pf-ax">{v}</text><line x1={L} x2={W - R} y1={mid - v * k} y2={mid - v * k} stroke="hsl(var(--hairline))" strokeDasharray="2 3" /></g>)}
    {weeks.map((w, i) => {
      const cx = L + i * bw + bw / 2, b = bw * 0.56, add = i > 0 ? w.endpoints - weeks[i - 1].endpoints : 0;
      return <g key={i} className="pv-rise" style={{ animationDelay: `${i * 50}ms` }}>
        <rect x={cx - b / 2} y={mid - w.up * k} width={b} height={w.up * k} rx="2" fill="hsl(var(--ok))"><title>{w.label} 新达标 {w.up}</title></rect>
        <rect x={cx - b / 2} y={mid + 2} width={b} height={w.down * k} rx="2" fill="hsl(var(--bad))"><title>{w.label} 回退 {w.down}</title></rect>
        {add > 0 && <><circle cx={cx} cy={mid + 34} r={Math.min(9, 3 + add / 9)} fill="hsl(var(--muted-foreground) / 0.35)"><title>新接入 {add}</title></circle>
          <text x={cx} y={mid + 54} textAnchor="middle" className="pf-ax">+{add}</text></>}
        {(i % 3 === 0 || i === weeks.length - 1) && <text x={cx} y={H - 2} textAnchor="middle" className="pf-ax">{w.label}</text>}</g>;
    })}
  </svg></div>;
}

function RateSpark({ trend }: { trend: (number | null)[] }) {
  const W = 120, H = 26, idx = trend.map((v, i) => [v, i] as const).filter(([v]) => v != null) as [number, number][];
  if (!idx.length) return null;
  const x = (i: number) => 1 + i * (W - 2) / Math.max(1, trend.length - 1), y = (v: number) => 2 + (1 - v) * (H - 4), [lv, li] = idx.at(-1)!;
  return <svg className="pf-pspark" viewBox={`0 0 ${W} ${H}`} aria-hidden="true"><line x1="0" x2={W} y1={y(1)} y2={y(1)} stroke="hsl(var(--foreground))" strokeWidth="1" strokeDasharray="2 2" />
    <polyline points={idx.map(([v, i]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} fill="none" stroke="hsl(var(--ok))" strokeWidth="1.6" strokeLinejoin="round" />
    <circle cx={x(li)} cy={y(lv)} r="2.5" fill="hsl(var(--ok))" /></svg>;
}

export function PlatformBoard({ data, t1, onOpen }: { data: PerfPlatformView; t1: ReactNode; onOpen: (id: string) => void }) {
  const list = data.projects.filter(p => p.endpoints > 0).sort((a, b) => b.endpoints - a.endpoints), empty = data.projects.filter(p => !p.endpoints);
  const t = data.timeline?.weeks.length ? data.timeline : undefined, wk = t?.weeks, last = wk?.at(-1), first = wk?.[0];
  const counted = list.reduce((n, p) => n + p.counted, 0), passing = list.reduce((n, p) => n + p.passing, 0), endpoints = list.reduce((n, p) => n + p.endpoints, 0);
  const rate = last ? Math.round(last.rate * 100) : counted ? Math.round(passing / counted * 100) : 0, r0 = first ? Math.round(first.rate * 100) : undefined;
  const t2 = <TokBar list={[['all', '项目', list.length], ['if', '接口', endpoints], ['ok', '达标', `${rate}%`, 'ok'],
    ...(last ? [['up', '本周新达标', last.up, 'ok'], ['down', '本周回退', last.down, 'bad']] as [string, string, number, string][] : [])]} />;
  const farthest = list.flatMap(p => p.farthest.map(f => ({ ...f, project: p }))).sort((a, b) => b.ratio - a.ratio).slice(0, 6);
  const rail = t ? <section className="pf-p pf-ledger-p"><Head title="记录" cc={t.events.length} />
    <ul className="pf-ledger">{t.events.map((l, i) => <li key={i} data-k={l.kind}><span className="dt pv-mono">{md(l.at)}</span><i className="ic" /><div><b>{l.project ?? '平台'}</b><span>{l.text}</span></div></li>)}</ul>
  </section> : <section className="pf-p"><Head title="离标准最远" cc="倍数 = P75 ÷ 标准" />
    {farthest.length ? <div className="pf-pb pf-far">{farthest.map(f => <button type="button" key={`${f.project.projectId}${f.method}${f.path}`} onClick={() => onOpen(f.project.projectId)} title={`${f.method} ${f.path}`}>
      <span className="nm">{shortPath(f.path)}<small>{f.project.name} · {perfCategory(f.category).name}</small></span><b className="pv-x" data-tone="bad">{fx(f.ratio)}</b></button>)}</div>
      : <p className="pf-pb pv-mute">计入的接口都在标准线内。</p>}</section>;
  return <Frame t1={t1} t2={t2} rail={rail}>
    <section className="pf-p span-24 pf-hero pf-hero2"><div className="pf-hero-b">
      <div className="pf-bigs">
        <div><span>全平台达标率</span><strong><b><Count to={rate} from={r0 ?? 0} /></b><small>%</small></strong>
          {r0 !== undefined && <Delta d={(rate - r0) / 100} lowerIsGood={false} format={pp} />}{r0 !== undefined && <em>接入时 {r0}%</em>}</div>
        {last?.savedHours !== undefined ? <div><span>用户每天少等</span><strong><b><Count to={last.savedHours} dec={1} /></b><small>小时</small></strong></div>
          : <div><span>CDS 复测计入</span><strong><b><Count to={counted} /></b><small>个</small></strong></div>}
        <div className="pf-two">
          <div><span>{t?.optimizations !== undefined ? '完成优化' : '达标'}</span><strong><b><Count to={t?.optimizations ?? passing} /></b></strong></div>
          <div><span>{t?.regressions !== undefined ? '拦截回退' : '超标'}</span><strong><b><Count to={t?.regressions ?? counted - passing} /></b></strong></div></div>
      </div>
      {t ? <HeroCurve t={t} /> : <div className="pf-curve pf-curve-e"><p className="pv-mute">每周走势要等至少两周的复测记录。现在先看各项目的当前达标情况。</p></div>}
    </div></section>
    {wk?.some(w => w.ratios?.length) && <section className="pf-p span-24"><Head title="分布迁移" cc="每两周 · 实测 ÷ 标准">
      <span className="pv-legend"><span><i data-t="ok" />达标</span><span><i data-t="bad" />超标</span></span></Head><Ridge weeks={wk} /></section>}
    {list.map(p => {
      const r = pctOf(p), s = firstRate(p);
      return <section key={p.projectId} className="pf-p span-8 pf-proj" role="button" tabIndex={0} onClick={() => onOpen(p.projectId)} onKeyDown={e => { if (e.key === 'Enter') onOpen(p.projectId); }}>
        <Head title={p.name}>{p.firstAt && <span className="pf-tag pv-mono">{md(p.firstAt)}</span>}
          {p.faster !== undefined && <span className="pf-ct"><Gly s="ok" /><b>{p.faster}</b></span>}{p.slower !== undefined && <span className="pf-ct"><Gly s="bad" /><b>{p.slower}</b></span>}
          {p.disputes > 0 && <span className="pf-ct"><Gly s="warn" /><b>{p.disputes}</b></span>}</Head>
        <div className="pf-proj-b"><div><strong>{r}<small>%</small></strong>{s !== undefined && <Delta d={(r - s) / 100} lowerIsGood={false} format={pp} />}
          <em>{s !== undefined ? `${s}% 起 · ` : ''}{p.endpoints} 接口{p.worst !== undefined ? ` · 最远 ${fx(p.worst)}` : ''}</em></div><RateSpark trend={p.trend} /></div>
      </section>;
    })}
    {empty.map(p => <section key={p.projectId} className="pf-p span-8 pf-proj" data-empty="true" role="button" tabIndex={0} onClick={() => onOpen(p.projectId)} onKeyDown={e => { if (e.key === 'Enter') onOpen(p.projectId); }}>
      <Head title={p.name} /><p className="pf-pb pv-mute">还没有性能快照。进入项目后点「新增性能快照」，把提示词交给智能体即可开始。</p></section>)}
    {wk && <section className="pf-p span-24"><Head title="每周动向"><span className="pv-legend"><span><i data-t="ok" />新达标</span><span><i data-t="bad" />回退</span><span><i data-t="none" />新接入</span></span></Head>
      <Flow weeks={wk} /></section>}
  </Frame>;
}
