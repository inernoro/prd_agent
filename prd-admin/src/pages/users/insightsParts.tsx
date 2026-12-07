import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { resolveAvatarUrl } from '@/lib/avatar';
import type { InsightsPersonRef } from '@/services';

/** 头像：服务端给的完整地址优先，没有就按用户名和文件名推。 */
export function PersonAvatar({ person, size = 24, ring }: { person?: Pick<InsightsPersonRef, 'username' | 'userType' | 'botKind' | 'avatarFileName' | 'avatarUrl' | 'displayName'> | null; size?: number; ring?: boolean }) {
  return (
    <span
      className="inline-block shrink-0 overflow-hidden rounded-full bg-token-nested"
      style={{ width: size, height: size, boxShadow: ring ? '0 0 0 2px var(--bg-base)' : undefined }}
      title={person?.displayName}
    >
      {person && (
        <UserAvatar
          src={resolveAvatarUrl({ username: person.username, userType: person.userType, botKind: person.botKind, avatarFileName: person.avatarFileName ?? null, avatarUrl: person.avatarUrl })}
          alt=""
          className="h-full w-full object-cover"
        />
      )}
    </span>
  );
}

export function AvatarStack({ people, max = 5 }: { people: Array<InsightsPersonRef | undefined>; max?: number }) {
  const shown = people.filter(Boolean).slice(0, max) as InsightsPersonRef[];
  return (
    <span className="inline-flex shrink-0">
      {shown.map((p, i) => (
        <span key={p.userId} style={{ marginLeft: i === 0 ? 0 : -6 }}><PersonAvatar person={p} size={22} ring /></span>
      ))}
    </span>
  );
}

/** 与上一段相比：大于三倍写成倍数，避免出现 +6864% 这种读不懂的数。 */
/** neutral：涨跌本身不分好坏（例如花费），只报数不上红绿 */
export function Delta({ current, previous, label, format = (v) => v.toLocaleString(), neutral }: { current: number; previous: number; label: string; format?: (v: number) => string; neutral?: boolean }) {
  const diff = current - previous;
  let text: string;
  if (diff === 0) text = '持平';
  else if (previous === 0) text = `+${format(current)}`;
  else if (current / previous >= 3) text = `×${(current / previous).toFixed(1)}`;
  else text = `${diff > 0 ? '+' : '-'}${Math.round(Math.abs(diff) / previous * 100)}%`;
  const color = neutral ? 'var(--text-secondary)' : diff > 0 ? 'var(--semantic-success-text)' : diff < 0 ? 'var(--semantic-danger-text)' : 'var(--text-muted)';
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-[12px] tabular-nums text-token-muted">
      <span style={{ color }}>{text}</span>
      <span>{label} {format(previous)}</span>
    </span>
  );
}

/** 一条小趋势线，最后一个点加圆点。只用来看走势，不标刻度。 */
export function Sparkline({ values, height = 26 }: { values: number[]; height?: number }) {
  if (values.length < 2) return <div style={{ height }} />;
  const max = Math.max(...values, 1);
  const min = Math.min(...values);
  const pts = values.map((v, i) => [i / (values.length - 1) * 100, height - 3 - (v - min) / Math.max(1, max - min) * (height - 7)]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className="mt-1.5 block w-full overflow-visible" style={{ height }} aria-hidden>
      <path d={`${line} L100 ${height} L0 ${height} Z`} fill="var(--text-primary)" opacity={0.06} />
      <path d={line} fill="none" stroke="var(--text-primary)" strokeOpacity={0.65} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r={2} fill="var(--text-primary)" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** 悬停提示：跟着鼠标走，读数用。 */
export function useHoverTip() {
  const [tip, setTip] = useState<{ x: number; y: number; body: ReactNode } | null>(null);
  const node = tip ? (
    <div
      className="surface-popover pointer-events-none fixed z-[90] whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[12px] leading-5 text-token-primary"
      style={{ left: Math.min(tip.x + 14, window.innerWidth - 200), top: tip.y + 14 }}
    >
      {tip.body}
    </div>
  ) : null;
  return { show: (e: { clientX: number; clientY: number }, body: ReactNode) => setTip({ x: e.clientX, y: e.clientY, body }), hide: () => setTip(null), node };
}

/** 两条线的面积图：实线是这一段，虚线是上一段。悬停读当天的值。 */
export function CompareArea({ current, previous, labels, unit }: { current: number[]; previous: number[]; labels: string[]; unit: string }) {
  const tip = useHoverTip();
  const gradientId = useId();
  const [hover, setHover] = useState<number | null>(null);
  // 按容器实际宽度画，字号和线宽不随屏幕放大
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setW(Math.max(280, Math.round(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 180, L = 28, B = 20, R = 8;
  const max = Math.max(5, Math.ceil(Math.max(...current, ...previous, 1) / 5) * 5);
  const x = (i: number) => L + i / Math.max(1, current.length - 1) * (W - L - R);
  const y = (v: number) => 6 + (1 - v / max) * (H - B - 6);
  const path = (arr: number[]) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  const ticks = [0, max / 2, max];
  const step = (W - L - R) / Math.max(1, current.length - 1);
  return (
    <div ref={boxRef} className="relative" onMouseLeave={() => { tip.hide(); setHover(null); }}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block max-w-full overflow-visible" role="img" aria-label={`近 ${current.length} 天每天${unit}`}>
        <defs>
          <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity={0.18} />
            <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--border-subtle)" strokeWidth={1} />
            <text x={L - 6} y={y(t) + 3} textAnchor="end" fontSize={10.5} fill="var(--text-muted)">{Math.round(t)}</text>
          </g>
        ))}
        {[0, Math.floor((current.length - 1) / 2), current.length - 1].map((i) => (
          <text key={i} x={x(i)} y={H - 4} fontSize={10.5} fill="var(--text-muted)" textAnchor={i === 0 ? 'start' : i === current.length - 1 ? 'end' : 'middle'}>{i === current.length - 1 ? '今天' : labels[i]?.slice(5)}</text>
        ))}
        <path d={`${path(current)} L${x(current.length - 1)} ${y(0)} L${x(0)} ${y(0)} Z`} fill={`url(#${gradientId})`} />
        <path d={path(previous)} fill="none" stroke="var(--text-muted)" strokeOpacity={0.7} strokeWidth={1.5} strokeDasharray="4 4" />
        <path d={path(current)} fill="none" stroke="var(--accent-primary)" strokeWidth={2} strokeLinejoin="round" />
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={6} y2={H - B} stroke="var(--border-default)" strokeWidth={1} />}
        {hover !== null && <circle cx={x(hover)} cy={y(current[hover])} r={4} fill="var(--accent-primary)" stroke="var(--bg-base)" strokeWidth={2} />}
        {hover === null && <circle cx={x(current.length - 1)} cy={y(current[current.length - 1])} r={4} fill="var(--accent-primary)" stroke="var(--bg-base)" strokeWidth={2} />}
        {current.map((v, i) => (
          <rect
            key={i}
            x={x(i) - step / 2}
            y={0}
            width={step}
            height={H - B}
            fill="transparent"
            onMouseMove={(e) => {
              setHover(i);
              tip.show(e, <><b>{labels[i]?.slice(5)}</b><br />{v} {unit}<br /><span className="text-token-muted">前一段同一天 {previous[i] ?? 0} {unit}</span></>);
            }}
          />
        ))}
      </svg>
      {tip.node}
    </div>
  );
}

/** 一排小柱：最后 highlightLast 根颜色深一点。 */
export function MiniColumns({ values, highlightLast = 7, height = 30, onHover, onLeave }: { values: number[]; highlightLast?: number; height?: number; onHover?: (i: number, e: React.MouseEvent) => void; onLeave?: () => void }) {
  const max = Math.max(...values, 1);
  return (
    <div className="flex items-end gap-[2px]" style={{ height }} onMouseLeave={onLeave}>
      {values.map((v, i) => (
        <i
          key={i}
          className="block min-w-0 flex-1"
          onMouseMove={onHover ? (e) => onHover(i, e) : undefined}
          style={{
            height: `${Math.max(v > 0 ? 8 : 4, v / max * 100)}%`,
            background: i >= values.length - highlightLast ? 'var(--text-muted)' : 'var(--border-default)',
            opacity: v > 0 ? 1 : 0.5,
          }}
        />
      ))}
    </div>
  );
}

export function fmtAgo(iso?: string | null, fallback = '从未'): string {
  if (!iso) return fallback;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return fallback;
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  if (d < 365) return `${Math.floor(d / 30)} 个月前`;
  return `${Math.floor(d / 365)} 年前`;
}

/** 按北京时间取日期，与后端分桶一致 */
export function beijingDate(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

export function dayHeading(date: string): string {
  const today = beijingDate(new Date().toISOString());
  const yesterday = beijingDate(new Date(Date.now() - 86400000).toISOString());
  if (date === today) return '今天';
  if (date === yesterday) return '昨天';
  return date.slice(5);
}

export function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function money(usd: number): string {
  if (usd >= 100) return `$${Math.round(usd).toLocaleString()}`;
  return `$${usd.toFixed(2)}`;
}

export function Section({ title, right, children, className }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={className}>
      <h3 className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-token-primary">
        <span className="min-w-0 truncate">{title}</span>
        {right && <span className="ml-auto flex shrink-0 items-center gap-2 text-[12px] font-normal text-token-muted">{right}</span>}
      </h3>
      {children}
    </section>
  );
}
