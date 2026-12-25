/* 持续优化 · 项目性能：外框（顶栏 + 筛选条 + 画布 + 右栏）与概览。 */
import { Fragment, createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Plus, RotateCcw } from 'lucide-react';
import { perfCategories } from '../../../../src/shared/perf';
import {
  axisTicks, baseIndex, change, colLabel, counted, eligible, fmtMs, fx, hm, hsh, lpos, md, tickLabel, maxAt, overAt, rateAt, ratioOf, shortPath, statusOf, tokMatch, tone, uncounted, valueOf,
  type Api, type Board, type Cmp, type Tok, type Uncounted,
} from './board-model';
import { Count, Delta, Gly, Head, IcoGo, Lv, pp, useWidth } from './PerfParts';

export type PerfView = 'overview' | 'standard' | 'disputes' | 'rounds' | 'releases';

/* ---------- 外框 ---------- */
/** 复测进度、操作回执等页面级提示，放在顶栏下方，各视图共用。 */
export const BannerCtx = createContext<ReactNode>(null);
export function Frame({ t1, t2, rail, flow, children }: { t1: ReactNode; t2?: ReactNode; rail?: ReactNode; flow?: boolean; children: ReactNode }) {
  return <>
    <div className="pf-t1">{t1}</div>
    {t2 && <div className="pf-t2">{t2}</div>}
    <Banner />
    <div className="pf-body" data-rail={rail ? 'true' : 'false'}>
      <div className={flow ? 'pf-canvas pf-flow' : 'pf-canvas'}>{children}</div>
      {rail && <aside className="pf-rail" aria-label="本次">{rail}</aside>}
    </div>
  </>;
}

function Banner() { const b = useContext(BannerCtx); return b ? <div className="pf-banner">{b}</div> : null; }

export function Tabs({ view, onView, counts }: { view: PerfView; onView: (v: PerfView) => void; counts: { disputes: number; round: number; drifts: number } }) {
  const tabs: [PerfView, string, number?, string?][] = [['overview', '概览'], ['standard', '速度标准'], ['disputes', '分类裁决', counts.disputes, 'warn'],
    ['rounds', '优化轮次', counts.round || undefined], ['releases', '发布与监控', counts.drifts || undefined, 'bad']];
  return <nav className="pf-tabs" aria-label="性能">{tabs.map(([v, label, n, t]) => <button type="button" key={v} className="pf-tab" aria-current={view === v ? 'true' : 'false'} onClick={() => onView(v)}>
    {label}{n != null && <span className="n" data-tone={t ?? ''}>{n}</span>}</button>)}</nav>;
}

export function TokBar({ list, tok, onTok }: { list: [Tok | string, string, number | string, string?][]; tok?: string; onTok?: (t: Tok) => void }) {
  return <div className="pf-toks" role="group" aria-label="筛选">{list.map(([k, label, n, t]) => <button type="button" key={k} className="pf-tok" data-tone={t ?? ''}
    aria-pressed={tok === k ? 'true' : 'false'} onClick={() => onTok?.(tok === k ? 'all' : k as Tok)}>{label}<b>{n}</b></button>)}</div>;
}

export const PlusBtn = ({ onClick }: { onClick: () => void }) => <Button size="sm" onClick={onClick}><Plus aria-hidden /><span>新增性能快照</span></Button>;

/* ---------- 标准线主图：汇聚 / 按分类 ---------- */
function SwarmMap({ b, cmp, tok, lanes, replay, onOpen }: { b: Board; cmp: Cmp; tok: Tok; lanes: boolean; replay: number; onOpen: (key: string) => void }) {
  const [box, W] = useWidth<HTMLDivElement>();
  const [go, setGo] = useState(false);
  const [tip, setTip] = useState<{ a: Api; x: number; y: number }>();
  const bi = baseIndex(b, cmp);
  useEffect(() => {
    setGo(false);
    let r2 = 0;
    const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => setGo(true)); });
    return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
  }, [replay, cmp, lanes, W]);
  const narrow = W < 560, cats = perfCategories.filter(c => b.apis.some(a => a.c === c.key));
  const H = lanes ? (narrow ? 420 : 380) : (narrow ? 260 : 270), L = lanes && !narrow ? 84 : 10, R = 14, T = 40;
  const x = (r: number) => L + lpos(r, b.axis) / 100 * (W - L - R);
  const x1 = x(1), laneH = (H - T - 22) / cats.length, rad = lanes ? (narrow ? 4.5 : 5.5) : (narrow ? 5.5 : 8);
  const el = b.apis.filter(a => eligible(a, b)), oN = overAt(b, b.NOW);
  const pts = useMemo(() => {
    const list = b.apis.flatMap(a => {
      const v = valueOf(a); if (v === undefined) return [];
      const r = v / a.th, was = a.h?.[bi];
      return [{ a, r, cx: x(r), lx: was != null ? x(was / a.th) : x(r), y: 0 }];
    });
    const swarm = (group: typeof list, cy: number, maxOff: number) => {
      const placed: typeof list = [];
      group.slice().sort((p, q) => p.cx - q.cx).forEach(p => {
        let y: number | undefined;
        for (let k = 0; k < 60; k++) {
          let off = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * rad * 1.05;
          if (Math.abs(off) > maxOff) off = (hsh(p.a.key) % 7 - 3) * 2;
          const yy = cy + off;
          if (!placed.some(q => Math.hypot(q.cx - p.cx, q.y - yy) < rad * 2.1) || Math.abs(off) >= maxOff) { y = yy; break; }
        }
        p.y = y ?? cy; placed.push(p);
      });
    };
    if (lanes) cats.forEach((c, i) => swarm(list.filter(p => p.a.c === c.key), T - 4 + laneH * i + laneH / 2 + (narrow ? 4 : 0), laneH / 2 - rad));
    else swarm(list, T + (H - T - 22) / 2, (H - T - 30) / 2);
    return list;
  }, [b, bi, W, lanes]); // eslint-disable-line react-hooks/exhaustive-deps
  /* 只给计入的点标名字：自报的空心点不进对比，标上名字会被读成「最慢的三个」 */
  const tops = pts.filter(p => counted(p.a)).sort((p, q) => q.r - p.r).slice(0, 3).map(p => p.a.key);
  const labY = new Map<string, number>(), boxes: { x0: number; x1: number; y: number }[] = [];
  pts.filter(p => tops.includes(p.a.key)).sort((p, q) => p.cx - q.cx).forEach(p => {
    const w = (shortPath(p.a.p).length + 6) * 6.6, x0 = p.cx > W - 150 ? p.cx + rad - w : p.cx - w / 2;
    /* 标签放在它横跨的那一段点云的上方或下方，不压在别的点上 */
    const under = pts.filter(q => q.cx + rad > x0 - 4 && q.cx - rad < x0 + w + 4).map(q => q.y);
    const up = Math.min(p.y, ...under) - rad - 6, dn = Math.max(p.y, ...under) + rad + 14;
    const hit = (yy: number) => boxes.some(q => x0 < q.x1 && x0 + w > q.x0 && Math.abs(yy - q.y) < 14);
    let yy = up >= T + 4 && !hit(up) ? up : dn <= H - 24 && !hit(dn) ? dn : up;
    while (hit(yy) && yy > T) yy -= 14;
    boxes.push({ x0, x1: x0 + w, y: yy }); labY.set(p.a.key, yy - p.y);
  });
  const col = (t: string) => t === 'ok' ? 'var(--ok)' : t === 'warn' ? 'var(--warn)' : 'var(--bad)';
  return <div className="pf-swarm-box" ref={box}>
    <svg className={go ? 'pf-swarm go' : 'pf-swarm'} viewBox={`0 0 ${W} ${H}`} style={{ height: `${H / 16}rem` }} role="img" aria-label="全部接口相对标准线的位置与移动">
      <defs>
        <linearGradient id="pf-okz" x1="0" x2="1"><stop offset="0" stopColor="hsl(var(--ok))" stopOpacity="0" /><stop offset="1" stopColor="hsl(var(--ok))" stopOpacity="0.16" /></linearGradient>
        <linearGradient id="pf-badz" x1="0" x2="1"><stop offset="0" stopColor="hsl(var(--bad))" stopOpacity="0.2" /><stop offset="1" stopColor="hsl(var(--bad))" stopOpacity="0.03" /></linearGradient>
        <linearGradient id="pf-scanz" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="hsl(var(--primary))" stopOpacity="0" /><stop offset="0.5" stopColor="hsl(var(--primary))" stopOpacity="0.9" /><stop offset="1" stopColor="hsl(var(--primary))" stopOpacity="0" /></linearGradient>
      </defs>
      <rect x={L} y={T - 8} width={x1 - L} height={H - T - 4} fill="url(#pf-okz)" />
      <rect x={x1} y={T - 8} width={W - R - x1} height={H - T - 4} fill="url(#pf-badz)" />
      {axisTicks(b.axis).map(t => <g key={t}><line x1={x(t)} x2={x(t)} y1={T - 8} y2={H - 18} stroke="hsl(var(--hairline))" /><text x={x(t)} y={H - 4} textAnchor="middle" className="pf-ax">{tickLabel(t)}</text></g>)}
      {lanes && cats.map((c, i) => {
        const y0 = T - 4 + laneH * i;
        return <g key={c.key}>{i > 0 && <line x1={L} x2={W - R} y1={y0} y2={y0} stroke="hsl(var(--hairline))" strokeDasharray="2 3" />}
          {narrow ? <text x={L + 2} y={y0 + 11} className="pf-lane">{c.name}</text>
            : <text x={0} y={y0 + laneH / 2 + 4} className="pf-lane">{c.name} <tspan className="pf-ax">{fmtMs(c.thresholdMs)}</tspan></text>}</g>;
      })}
      <rect className="pv-glow" x={x1 - 7} y={T - 8} width="14" height={H - T - 10} rx="7" fill="hsl(var(--foreground))" opacity="0.14" />
      <line x1={x1} x2={x1} y1={T - 8} y2={H - 18} stroke="hsl(var(--foreground))" strokeWidth="2.5" />
      <rect className="pf-scan" x={x1 - 1.5} y={T - 8} width="3" height="60" fill="url(#pf-scanz)" style={{ ['--h' as string]: `${(H - T - 70) / 16}rem` }} />
      <rect x={x1 - 34} y={T - 34} width="68" height="20" rx="10" fill="hsl(var(--foreground))" />
      <text x={x1} y={T - 20} textAnchor="middle" className="pf-pill">标准 1×</text>
      {el.length > 0 ? <>
        <text x={x1 - 46} y={T - 18} textAnchor="end" className="pf-zone" fill="hsl(var(--ok-ink))">达标 <tspan className="pf-zn">{el.length - oN}</tspan></text>
        <text x={x1 + 46} y={T - 18} className="pf-zone" fill="hsl(var(--bad))"><tspan className="pf-zn">{oN}</tspan> 超标</text>
      </> : <text x={x1 + 46} y={T - 18} className="pf-zone" fill="hsl(var(--muted-foreground))">空心 = 自报，未计入</text>}
      {pts.map((p, i) => {
        const a = p.a, tn = tone(p.r) || 'ok', dx = p.lx - p.cx, moved = Math.abs(dx) > 3, at = go ? p.cx : p.lx, end = p.cx > W - 150;
        return <g key={a.key} className={tokMatch(a, b, cmp, tok) ? 'dot mv' : 'dot mv dim'} style={{ transform: `translate(${at}px,${p.y}px)`, transitionDelay: `${i * 3}ms` }}
          tabIndex={0} role="button" aria-label={`${a.m} ${a.p} ${fx(p.r)}`} onClick={() => onOpen(a.key)}
          onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onOpen(a.key); } }}
          onMouseEnter={() => setTip({ a, x: p.cx, y: p.y })} onMouseLeave={() => setTip(undefined)}>
          {moved && <line className="pf-tail" x1={dx} x2="0" y1="0" y2="0" stroke={`hsl(${dx > 0 ? 'var(--ok)' : 'var(--bad)'})`} strokeWidth={rad * 0.55} strokeLinecap="round" opacity="0.4" />}
          {moved && Math.abs(dx) > 40 && <circle className="pf-halo" r={rad + 5} fill="none" stroke={`hsl(${col(tn)})`} strokeWidth="1.5" />}
          {a.dispute ? <path d="M0 -6.5 6.5 0 0 6.5 -6.5 0Z" fill="hsl(var(--warn))" stroke="hsl(var(--surface-raised))" strokeWidth="1.5" />
            : !counted(a) ? <circle r={rad} fill="hsl(var(--surface-raised))" stroke="hsl(var(--muted-foreground))" strokeWidth="1.5" strokeDasharray="2 1.5" />
              : <circle r={moved ? rad + 1 : rad} fill={`hsl(${col(tn)})`} stroke="hsl(var(--surface-raised))" strokeWidth="1.5" />}
          {!lanes && !narrow && tops.includes(a.key) && Math.abs(labY.get(a.key) ?? 0) > rad + 16 && <line className="pf-lead" x1="0" x2="0" y1={Math.sign(labY.get(a.key)!) * (rad + 1)} y2={labY.get(a.key)! + (labY.get(a.key)! < 0 ? 3 : -11)} />}
          {!lanes && !narrow && tops.includes(a.key) && <text y={labY.get(a.key) ?? -12} x={end ? rad : 0} textAnchor={end ? 'end' : 'middle'} className="pf-dl" data-tone={tn}>{shortPath(a.p)} {fx(p.r)}</text>}
          <circle r="12" fill="transparent" />
        </g>;
      })}
    </svg>
    {tip && <MapTip b={b} cmp={cmp} a={tip.a} left={tip.x + 18 + 290 > W ? tip.x - 290 : tip.x + 18} top={Math.max(4, tip.y - 30)} />}
  </div>;
}

function MapTip({ b, cmp, a, left, top }: { b: Board; cmp: Cmp; a: Api; left: number; top: number }) {
  const c = change(a, b, cmp), r = ratioOf(a), bi = baseIndex(b, cmp);
  return <div className="pv-tip" style={{ left: `${Math.max(4, left) / 16}rem`, top: `${top / 16}rem` }}>
    <div className="p">{a.m} {a.p}</div>
    <div className="k"><span className="pv-mute">{perfCategories.find(x => x.key === a.c)?.name}</span><span>≤ {fmtMs(a.th)}</span></div>
    {a.h && c ? <>
      <div className="k"><span className="pv-mute">{cmp === 'base' ? '基线' : '上次'} → 本次</span><span className="pv-num">{fmtMs(a.h[bi])} → <b>{fmtMs(a.h[b.NOW])}</b></span></div>
      <div className="k"><span className="pv-mute">变化</span><Delta d={c.d} lowerIsGood /></div>
    </> : <div className="k"><span className="pv-mute">{counted(a) ? '计入' : '仅自报'}</span><span>{fmtMs(valueOf(a))}</span></div>}
    <div className="k"><span className="pv-mute">距标准</span><b className="pv-x" data-tone={tone(r)}>{fx(r)}</b></div>
  </div>;
}

/* ---------- 分类面板：达标率柱 + 点位条 + 三行接口 ---------- */
const BAR_SLOTS = 12;
function EpSpark({ a, b, bi }: { a: Api; b: Board; bi: number }) {
  const W = 96, H = 28, h = a.h ?? [];
  const rs = [...h.filter((v): v is number => v != null).map(v => v / a.th), 1];
  let lo = Math.log2(Math.min(...rs) * 0.8), hi = Math.log2(Math.max(...rs) * 1.25);
  if (hi - lo < 1) { const m = (hi + lo) / 2; lo = m - 0.5; hi = m + 0.5; }
  const y = (r: number) => 2 + (hi - Math.log2(r)) / (hi - lo) * (H - 4);
  const pts = h.flatMap((v, i) => v == null ? [] : [[4 + i * (W - 8) / Math.max(1, b.cols.length - 1), y(v / a.th), i] as const]);
  const y1 = y(1), pb = pts.find(p => p[2] === bi), pn = pts.at(-1);
  /* 只有一次测量画不出走势：画成一条刻度，点在标准线左边就是达标 */
  if (pts.length < 2 && pn) {
    const sx = 4 + lpos(1, b.axis) / 100 * (W - 8), px = 4 + lpos(h[pn[2]]! / a.th, b.axis) / 100 * (W - 8), ok = h[pn[2]]! / a.th <= 1;
    return <svg className="pf-ep-sp" viewBox={`0 0 ${W} ${H}`} aria-label="只有一次测量">
      <rect x="4" y={H / 2 - 3} width={sx - 4} height="6" rx="3" fill="hsl(var(--ok) / 0.16)" /><rect x={sx} y={H / 2 - 3} width={W - 4 - sx} height="6" rx="3" fill="hsl(var(--bad) / 0.12)" />
      <line x1={sx} x2={sx} y1={H / 2 - 7} y2={H / 2 + 7} stroke="hsl(var(--foreground) / 0.7)" strokeWidth="1.5" />
      <circle cx={px} cy={H / 2} r="3.4" fill={`hsl(var(--${ok ? 'ok' : 'bad'}))`} stroke="hsl(var(--surface-raised))" strokeWidth="1.2" /></svg>;
  }
  return <svg className="pf-ep-sp" viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
    <rect x="0" y="0" width={W} height={y1} fill="hsl(var(--bad) / 0.08)" />
    <line x1="0" x2={W} y1={y1} y2={y1} stroke="hsl(var(--foreground) / 0.55)" strokeWidth="1" strokeDasharray="2 2" />
    {pts.length > 1 && <polyline points={pts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')} fill="none" stroke="hsl(var(--muted-foreground))" strokeWidth="1.25" strokeLinejoin="round" />}
    {pb && pn && pb !== pn && <circle cx={pb[0]} cy={pb[1]} r="2.2" fill="hsl(var(--surface-raised))" stroke="hsl(var(--muted-foreground))" strokeWidth="1.2" />}
    {pn && <circle cx={pn[0]} cy={pn[1]} r="2.8" fill={`hsl(var(--${h[pn[2]]! / a.th <= 1 ? 'ok' : 'bad'}))`} />}
  </svg>;
}

function CatPanel({ c, b, cmp, tok, onOpen, onMore }: { c: typeof perfCategories[number]; b: Board; cmp: Cmp; tok: Tok; onOpen: (k: string) => void; onMore: () => void }) {
  const bi = baseIndex(b, cmp);
  const list = b.apis.filter(a => a.c === c.key), cl = list.filter(a => eligible(a, b));
  const okN = cl.filter(a => a.h![b.NOW]! <= a.th).length;
  const rateOf = (i: number) => { const n = cl.filter(a => a.h![i] != null); return n.length ? n.filter(a => a.h![i]! <= a.th).length / n.length : null; };
  const d = rateOf(b.NOW) != null && rateOf(bi) != null ? rateOf(b.NOW)! - rateOf(bi)! : undefined;
  /* 计入的接口先列（离标准最近的在上），自报的只在计入的不够三行时补位 */
  const rows = list.slice().sort((p, q) => Number(counted(q)) - Number(counted(p)) || (valueOf(q) ?? 0) / q.th - (valueOf(p) ?? 0) / p.th).slice(0, 3);
  /* 柱子固定 12 格，快照不够时左侧留空格，柱宽不随快照数变成大方块 */
  const slots = BAR_SLOTS, from = Math.max(0, b.cols.length - slots), shown = b.cols.slice(from), pad = slots - shown.length, s1 = b.axis;
  return <section className="pf-p span-8 pf-cat" data-cat={c.key}>
    <Head title={c.name}><span className="pf-tag">≤ {fmtMs(c.thresholdMs)}</span>
      {cl.length > 0 ? <><span className="pf-ct"><Gly s="ok" /><b>{okN}</b></span><span className="pf-ct"><Gly s="bad" /><b>{cl.length - okN}</b></span></>
        : <span className="pf-ct pf-ct-na">未计入</span>}
      {d !== undefined && Math.abs(d) >= 0.005 && <Delta d={d} lowerIsGood={false} format={pp} />}</Head>
    <div className="pf-cg">
      <div className="pf-bars" aria-label={`${b.cols.length} 次快照的达标率`}>{Array.from({ length: pad }, (_, k) => <i key={`pad${k}`} data-t="pad" aria-hidden="true" />)}{shown.map((s, k) => {
        const i = from + k, r = rateOf(i);
        return <i key={s.id} style={{ ['--p' as string]: `${Math.round((r ?? 0) * 100)}%` }} data-t={r == null ? 'none' : r >= 0.999 ? 'ok' : r >= 0.5 ? 'warn' : 'bad'} data-now={i === b.NOW ? 'true' : 'false'}
          title={`${colLabel(b, i)} · ${r == null ? '未测' : `${Math.round(r * 100)}% 达标`}`} />;
      })}</div>
      <div className="pf-bars-l"><span>{shown.length ? md(shown[0].at) : ''}</span><span>达标率</span><b>{cl.length ? `${Math.round(okN / cl.length * 100)}%` : '—'}</b></div>
      <div className="pf-strip" aria-label="各接口相对标准的位置" style={{ ['--std' as string]: `${lpos(1, s1).toFixed(1)}%` }}><b style={{ left: 'var(--std)' }} /><em>1×</em>{list.map(a => {
        const r = ratioOf(a); if (r === undefined) return null;
        const p = lpos(r, s1), wv = a.h?.[bi], was = wv != null ? lpos(wv / a.th, s1) : p;
        return <Fragment key={a.key}>{Math.abs(was - p) > 1.5 && <s style={{ left: `${Math.min(was, p).toFixed(1)}%`, width: `${Math.abs(was - p).toFixed(1)}%` }} data-d={p < was ? 'ok' : 'bad'} />}
          <i style={{ left: `${p.toFixed(1)}%`, top: `${22 + (hsh(a.key) % 5) * 14}%` }} data-t={statusOf(a)} data-dim={tokMatch(a, b, cmp, tok) ? 'false' : 'true'} title={`${a.m} ${a.p} · ${fx(r)}`}
            role="button" tabIndex={-1} onClick={() => onOpen(a.key)} /></Fragment>;
      })}</div>
    </div>
    <div className="pf-eps">
      <div className="pf-ep-h"><span>接口</span><span>走势</span><span>{cmp === 'base' ? '基线' : '上次'} → 现在</span></div>
      {rows.map(a => {
        const r = ratioOf(a), wv = bi !== b.NOW ? a.h?.[bi] : undefined, st = statusOf(a);
        return <button type="button" key={a.key} className="pf-ep" data-t={st} data-dim={tokMatch(a, b, cmp, tok) ? 'false' : 'true'} title={`${a.m} ${a.p}`} onClick={() => onOpen(a.key)}>
          <Gly s={st} /><span className="nm">{shortPath(a.p)}</span>
          {a.h ? <EpSpark a={a} b={b} bi={bi} /> : <span className="pf-ep-na">未复测</span>}
          <span className="rr"><small>{wv != null && counted(a) ? fx(wv / a.th) : counted(a) ? '新' : '自报'}</small><i aria-hidden="true">→</i><b data-tone={counted(a) ? tone(r) : ''}>{fx(r)}</b></span>
        </button>;
      })}
      <div className="pf-ep-f">{list.length > 3 ? <button type="button" className="pf-ep-more" onClick={onMore}>还有 {list.length - 3} 个接口</button> : <span>共 {list.length} 个接口</span>}</div>
    </div>
  </section>;
}

function MiniTrend({ a, w = 110, h = 22 }: { a: Api; w?: number; h?: number }) {
  const s = (a.h ?? []).map(v => v == null ? null : v / a.th);
  const known = s.filter((v): v is number => v != null);
  if (!known.length) return null;
  const hi = Math.max(1.3, ...known);
  const x = (i: number) => 1 + i * (w - 2) / Math.max(1, s.length - 1);
  const y = (v: number) => 2 + (1 - Math.log(1 + v) / Math.log(1 + hi)) * (h - 4);
  const pts = s.flatMap((v, i) => v == null ? [] : [`${x(i).toFixed(1)},${y(v).toFixed(1)}`]).join(' ');
  const end = known.at(-1)!, col = end <= 1 ? 'hsl(var(--ok))' : end <= 1.5 ? 'hsl(var(--warn))' : 'hsl(var(--bad))';
  return <svg className="pv-mini" viewBox={`0 0 ${w} ${h}`} aria-label={`近 ${s.length} 次快照倍数，实线为标准`}>
    <rect x="0" y="0" width={w} height={y(1)} fill="hsl(var(--bad-soft))" opacity="0.55" />
    <line x1="0" x2={w} y1={y(1)} y2={y(1)} stroke="hsl(var(--foreground))" strokeWidth="1" />
    <polyline points={pts} fill="none" stroke="hsl(var(--info))" strokeWidth="1.5" strokeLinejoin="round" />
    <circle cx={x(s.length - 1)} cy={y(end)} r="2.6" fill={col} stroke="hsl(var(--surface-raised))" strokeWidth="1" />
  </svg>;
}

/* ---------- 右栏：本次 / 跨过标准线 / 待处理 ---------- */
function MainRail({ b, cmp, onOpen, onView, todo }: { b: Board; cmp: Cmp; onOpen: (k: string) => void; onView: (v: PerfView) => void; todo: { disputes: number; drifts: number; round?: { no: number; n: number } } }) {
  const bi = baseIndex(b, cmp);
  const ch = b.apis.flatMap(a => { const c = change(a, b, cmp); return c ? [{ a, c }] : []; });
  const F = ch.filter(x => x.c.kind === 'faster').sort((p, q) => p.c.d - q.c.d), S = ch.filter(x => x.c.kind === 'slower').sort((p, q) => q.c.d - p.c.d);
  const flat = ch.length - F.length - S.length, NP = ch.filter(x => x.c.newPass), NF = ch.filter(x => x.c.newFail);
  const rows = [...F.slice(0, 6), ...S.slice(0, 5)], mx = Math.max(0.2, ...rows.map(x => Math.min(1, Math.abs(x.c.d)))), tot = Math.max(1, ch.length);
  const q = (r: number) => Math.max(2, Math.min(98, (Math.log2(Math.max(0.35, Math.min(2.8, r))) + 1.5) / 3 * 100));
  return <>
    {ch.length === 0 ? <section className="pf-p pf-now">
      <Head title="本次" />
      <p className="pf-now-na">{b.cols.length < 2
        ? `要有两次计入的测量（CDS 复测或每天的真实访问汇总）才能比出谁变快、谁变慢。${b.cols.length ? '现在只有 1 次。' : '现在还没有。'}`
        : '最近两次测量没有同时测到的接口，比不出变化。'}</p>
    </section> : <section className="pf-p pf-now">
      <Head title="本次" cc={`对比 ${colLabel(b, bi)}`} />
      <div className="pf-duo">
        <div data-t="ok"><span>变快</span><strong><Count to={F.length} /></strong><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 9 1 3h8z" fill="currentColor" /></svg></div>
        <div data-t="bad"><span>变慢</span><strong><Count to={S.length} /></strong><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1 9 7H1z" fill="currentColor" /></svg></div>
      </div>
      <div className="pf-split" title={`变快 ${F.length} · 持平 ${flat} · 变慢 ${S.length}`}>
        <i data-t="ok" style={{ width: `${(F.length / tot * 100).toFixed(1)}%` }} /><i style={{ width: `${(flat / tot * 100).toFixed(1)}%` }} /><i data-t="bad" style={{ width: `${(S.length / tot * 100).toFixed(1)}%` }} />
      </div>
      <div className="pf-split-l"><span>{F.length} 变快</span><span>{flat} 持平</span><span>{S.length} 变慢</span></div>
      {rows.length > 0 && <div className="pf-bfs"><div className="pf-bf-h"><span>变快</span><span>变慢</span></div>{rows.map(x => {
        const l = x.c.d < 0, w = Math.min(1, Math.abs(x.c.d)) / mx * 50;
        return <button type="button" key={x.a.key} className="pf-bf" title={`${x.a.m} ${x.a.p} · ${fmtMs(x.c.was)} → ${fmtMs(x.c.now)}`} onClick={() => onOpen(x.a.key)}>
          <span className="nm">{shortPath(x.a.p)}</span><span className="tr"><i data-d={l ? 'l' : 'r'} style={{ width: `${w.toFixed(1)}%` }} /></span>
          <b data-t={l ? 'ok' : 'bad'}>{x.c.d >= 2 ? `×${(1 + x.c.d).toFixed(1)}` : `${l ? '−' : '+'}${Math.round(Math.abs(x.c.d) * 100)}%`}</b></button>;
      })}</div>}
    </section>}
    {NP.length + NF.length > 0 && <section className="pf-p">
      <Head title="跨过标准线" cc={<><span className="pv-t-ok">{NP.length} 新达标</span> · <span className="pv-t-bad">{NF.length} 新超标</span></>} />
      <div className="pf-cxs">{[...NP.map(x => [x, 'ok'] as const), ...NF.map(x => [x, 'bad'] as const)].map(([x, t]) => {
        const r0 = x.c.was / x.a.th, r1 = x.c.now / x.a.th, x0 = q(r0), x1 = q(r1);
        return <button type="button" key={x.a.key} className="pf-cx" onClick={() => onOpen(x.a.key)}><span className="nm">{shortPath(x.a.p)}</span>
          <span className="tk"><b /><u data-t={t} style={{ left: `${Math.min(x0, x1).toFixed(1)}%`, width: `${Math.abs(x1 - x0).toFixed(1)}%` }} /><em style={{ left: `${x0.toFixed(1)}%` }} /><i data-t={t} style={{ left: `${x1.toFixed(1)}%` }} /></span>
          <small>{fx(r0)} → <b className={`pv-t-${t}`}>{fx(r1)}</b></small></button>;
      })}</div>
    </section>}
    <TrafficPanel b={b} />
    <section className="pf-p">
      <Head title="待处理" />
      <div className="pf-mvs">
        <button type="button" className="pf-todo" onClick={() => onView('disputes')}><Gly s="warn" /><span className="nm">分类争议</span><b>{todo.disputes}</b><IcoGo /></button>
        <button type="button" className="pf-todo" onClick={() => onView('releases')}><Gly s="bad" /><span className="nm">发布后偏离</span><b>{todo.drifts}</b><IcoGo /></button>
        {todo.round && <button type="button" className="pf-todo" onClick={() => onView('rounds')}><Gly s="info" /><span className="nm">第 {todo.round.no} 轮优化中</span><b>{todo.round.n}</b><IcoGo /></button>}
      </div>
    </section>
  </>;
}

/**
 * 真实访问：CDS 每天从默认分支的转发日志汇总接口耗时，每个项目默认就有、不需要配置。
 * 说清它测的是什么、上次和下次、没写出来时的原因，让人知道这份数据不是 CDS 发请求测的。
 */
function TrafficPanel({ b }: { b: Board }) {
  const st = b.view.trafficStatus;
  if (!st) return null;
  const last = b.view.snapshots.filter(s => s.source === 'traffic').at(-1);
  return <section className="pf-p pf-trf" aria-label="真实访问">
    <Head title="真实访问" cc="每天自动汇总" />
    <div className="pf-pb">
      {last ? <p>{hm(last.window?.from ?? last.at)} 到 {hm(last.at)}，{last.branch ?? '默认分支'} 上有 {last.count} 个接口的真实请求够计入，按 P75 记为 L4。</p>
        : <p>CDS 会读默认分支的访问日志，汇总近 24 小时每个接口的真实耗时，不发请求，也不需要登录配置。</p>}
      {st.skipped && <p className="pv-mute">{hm(st.skipped.at)}：{st.skipped.reason}。</p>}
      <p className="pv-mute">下次汇总约 {hm(st.nextAt)}</p>
    </div>
  </section>;
}

/** 一个接口都没计入时放在概览最上面：说清达标率为什么还算不出来，以及要做什么。原因用 CDS 复测时记下的原话。 */
function UncountedNote({ u }: { u: Uncounted }) {
  const skipped = u.run ? Math.max(0, u.total - u.run.tried) : 0;
  return <section className="pf-p span-24 pf-unc" role="status" aria-label="还没有计入的测量">
    <Head title="还没有计入的测量" cc={`${u.total} 个接口`} />
    <div className="pf-unc-b">
      {u.run ? <p>最近一次 CDS 复测（{hm(u.run.at)}{u.run.branch ? ` · ${u.run.branch}` : ''}）请求了 {u.run.tried} 个接口，
        {u.run.failed >= u.run.tried ? '全部没有测到' : `${u.run.failed} 个没有测到`}{skipped > 0 ? `，另有 ${skipped} 个没进这次复测` : ''}。达标率要等 CDS 测到才算得出来。</p>
        : <p>现在只有智能体自报的数字，自报不计入达标率。CDS 每天会从默认分支的真实访问里自动汇总接口耗时，也可以现在发起一次「CDS 复测」。</p>}
      {u.traffic && <p>真实访问：{u.traffic}。</p>}
      {u.reasons.length > 0 && <ul>{u.reasons.slice(0, 4).map(r => <li key={r.text}><b>{r.n} 个</b><span>{r.text}</span></li>)}</ul>}
      {u.run && <p className="pf-unc-next">处理好上面的原因后，再发起一次「CDS 复测」。</p>}
    </div>
  </section>;
}

export function Overview({ b, t1, onOpen, onView, todo }: {
  b: Board; t1: ReactNode; onOpen: (k: string) => void; onView: (v: PerfView) => void;
  todo: { disputes: number; drifts: number; round?: { no: number; n: number } };
}) {
  const [cmp, setCmp] = useState<Cmp>('last');
  const [tok, setTok] = useState<Tok>('all');
  const [lanes, setLanes] = useState(false);
  const [replay, setReplay] = useState(0);
  const bi = baseIndex(b, cmp);
  const el = b.apis.filter(a => eligible(a, b));
  const ch = b.apis.flatMap(a => { const c = change(a, b, cmp); return c ? [{ a, c }] : []; });
  const rN = Math.round(rateAt(b, b.NOW) * 100), rB = Math.round(rateAt(b, bi) * 100), oN = overAt(b, b.NOW);
  const t2 = <>
    <TokBar tok={tok} onTok={setTok} list={[['all', '全部', b.apis.length], ['over', '超标', oN, 'bad'], ['faster', '变快', ch.filter(x => x.c.kind === 'faster').length, 'ok'],
      ['slower', '变慢', ch.filter(x => x.c.kind === 'slower').length, 'bad'], ['newPass', '新达标', ch.filter(x => x.c.newPass).length, 'ok'],
      ['newFail', '新超标', ch.filter(x => x.c.newFail).length, 'bad'], ['dispute', '争议', b.apis.filter(a => a.dispute).length, 'warn']]} />
    <span className="sp" />
    {b.cols.length >= 2 && <><span className="pf-lab">对比</span>
      <div className="pf-seg" role="group" aria-label="对比">
        <button type="button" aria-pressed={cmp === 'last' ? 'true' : 'false'} onClick={() => setCmp('last')}>上次 #{b.NOW}</button>
        <button type="button" aria-pressed={cmp === 'base' ? 'true' : 'false'} onClick={() => setCmp('base')}>基线 #1</button>
      </div></>}
  </>;
  const none = uncounted(b);
  const rows = ch.filter(x => tokMatch(x.a, b, cmp, tok)).sort((p, q) => p.c.d - q.c.d);
  return <Frame t1={t1} t2={t2} rail={<MainRail b={b} cmp={cmp} onOpen={onOpen} onView={onView} todo={todo} />}>
    {none && <UncountedNote u={none} />}
    <section className="pf-p span-24 pf-hero">
      <Head title="标准线" cc={b.cols.length >= 2 ? `实测 ÷ 本类标准 · 对比 ${colLabel(b, bi)}` : '实测 ÷ 本类标准'}>
        <div className="pf-seg" role="group" aria-label="排布">
          <button type="button" aria-pressed={!lanes ? 'true' : 'false'} onClick={() => setLanes(false)}>汇聚</button>
          <button type="button" aria-pressed={lanes ? 'true' : 'false'} onClick={() => setLanes(true)}>按分类</button>
        </div>
        <button type="button" className="pf-ib" title="回放本次移动" aria-label="回放本次移动" onClick={() => setReplay(n => n + 1)}><RotateCcw aria-hidden /></button>
      </Head>
      <div className="pf-hero-b">
        <div className="pf-ring">
          <svg viewBox="0 0 132 132" aria-label="达标率"><circle cx="66" cy="66" r="54" className="trk" />
            {el.length > 0 && <><circle cx="66" cy="66" r="54" className="was" style={{ ['--p' as string]: rB }} />
              <RingArc from={rB} to={rN} replay={replay} /></>}</svg>
          {el.length > 0 ? <div className="pf-ring-c"><strong><Count key={`${replay}-${cmp}`} to={rN} from={rB} /></strong><small>%</small></div>
            : <div className="pf-ring-c" data-na="true"><strong>—</strong></div>}
          <div className="pf-ring-l">{el.length > 0 ? '达标率' : '达标率 · 未计入'}</div>
          {el.length > 0 && b.cols.length >= 2 && <Delta d={(rN - rB) / 100} lowerIsGood={false} format={pp} />}
          <dl className="pf-mini3">
            <div><dt>达标</dt><dd className={el.length > 0 ? 'pv-t-ok' : 'pv-mute'}>{el.length > 0 ? <Count to={el.length - oN} /> : '—'}</dd></div>
            <div><dt>超标</dt><dd className={el.length > 0 ? 'pv-t-bad' : 'pv-mute'}>{el.length > 0 ? <Count to={oN} /> : '—'}</dd></div>
            <div><dt>最远</dt><dd className={oN > 0 ? 'pv-t-bad' : 'pv-mute'}>{oN > 0 ? fx(maxAt(b, b.NOW)) : '—'}</dd></div>
          </dl>
        </div>
        <SwarmMap b={b} cmp={cmp} tok={tok} lanes={lanes} replay={replay} onOpen={onOpen} />
      </div>
    </section>
    {perfCategories.filter(c => b.apis.some(a => a.c === c.key)).map(c => <CatPanel key={c.key} c={c} b={b} cmp={cmp} tok={tok} onOpen={onOpen} onMore={() => setTok('all')} />)}
    <section className="pf-p span-24" id="pf-endpoints">
      <Head title="接口" cc={rows.length} />
      <div className="pf-tbl-w"><table className="pv-tbl pf-tbl">
        <thead><tr><th>接口</th><th className="pv-hide-md">分类</th><th className="r pv-hide-sm">{cmp === 'base' ? '基线' : '上次'}</th><th className="r">本次</th><th>变化</th><th>距标准</th><th className="pv-hide-sm">{b.cols.length} 次</th><th className="pv-hide-md">证据</th></tr></thead>
        <tbody>{rows.length === 0 && <tr className="pf-tbl-na"><td colSpan={8}>{ch.length === 0
          ? '要有两次计入的测量，这里才会列出每个接口的变化。全部接口按分类列在上面的面板里，点开可看档案。'
          : '没有符合这个筛选的接口。'}</td></tr>}
        {rows.map(({ a, c }) => {
          const r = c.now / a.th;
          return <tr key={a.key} onClick={() => onOpen(a.key)}>
            <td><Gly s={statusOf(a)} /> <span className="pv-path" title={`${a.m} ${a.p}`}><b>{a.m}</b>{a.p}</span></td>
            <td className="pv-mute pv-hide-md">{perfCategories.find(x => x.key === a.c)?.name}</td>
            <td className="r pv-mute pv-hide-sm pv-num">{fmtMs(c.was)}</td><td className="r pv-num"><b>{fmtMs(c.now)}</b></td>
            <td><Delta d={c.d} lowerIsGood /></td><td><span className="pv-x" data-tone={tone(r)}>{fx(r)}</span></td>
            <td className="pv-hide-sm"><MiniTrend a={a} /></td><td className="pv-hide-md"><Lv lv={a.lv} /></td>
          </tr>;
        })}
        </tbody>
      </table></div>
    </section>
  </Frame>;
}

function RingArc({ from, to, replay }: { from: number; to: number; replay: number }) {
  const [p, setP] = useState(from);
  useEffect(() => {
    setP(from);
    let r2 = 0;
    const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => setP(to)); });
    return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
  }, [from, to, replay]);
  return <circle cx="66" cy="66" r="54" className="arc" style={{ ['--p' as string]: p }} />;
}
