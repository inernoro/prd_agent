/*
  控制台 A3「安静精密」调性的共用组件（设计稿 DSN-7D11579A，设计标识 llmgw/console-a3）。

  规则（与 a3.css 一致）：
  - 字重只有 400 / 600；字号只用 theme.css 的七档令牌；
  - 三级文字：主 --text-primary、次 .a3-t2、弱 .a3-t3；正常状态写灰字，只有待处理（warn）与失败（err）着色；
  - 每个画面页头只有一个实心主按钮（.a3-btn.is-primary），其余为描边或文字按钮；
  - 抽屉、页签、筛选都写进地址，关掉再回来还在、能直接分享。
*/
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronRight, X } from 'lucide-react';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { CardsSkeleton, OverviewSkeleton, TableSkeleton } from '@/components/a3/PageSkeleton';
import './a3.css';

/** 手机键盘弹出（视口变矮）时，把正在输入的框滚到可视区中间，紧挨着的筛选与按钮不被键盘盖住 */
if (typeof window !== 'undefined' && !(window as unknown as { __a3Keyboard?: boolean }).__a3Keyboard) {
  (window as unknown as { __a3Keyboard?: boolean }).__a3Keyboard = true;
  let lastHeight = window.innerHeight;
  window.addEventListener('resize', () => {
    const shrank = window.innerHeight < lastHeight;
    lastHeight = window.innerHeight;
    const el = document.activeElement as HTMLElement | null;
    if (shrank && el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.closest('.a3-page, .a3-drawer')) el.scrollIntoView({ block: 'center' });
  });
}

/** 抽屉、页签、筛选都放进地址：任何一个状态都能直达、能分享、关掉再回来还在 */
export function useQuery() {
  const [params, setParams] = useSearchParams();
  const set = useCallback((patch: Record<string, string | null>) => {
    setParams(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) { if (v === null || v === '') next.delete(k); else next.set(k, v); }
      return next;
    }, { replace: true });
  }, [setParams]);
  return { get: (k: string) => params.get(k), set, params };
}

function sameDeps(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/** 读取一次数据；支持 SWR 内存缓存（cacheKey）与保留旧数据局部刷新，切页回来 0ms 呈现上次结果。 */
export function useLoad<T>(
  load: () => Promise<T>,
  deps: unknown[] = [],
  options?: { cacheKey?: string | null; keepPrevious?: boolean; freshMs?: number; staleMs?: number },
) {
  const cacheKey = options?.cacheKey ?? null;
  const keepPrevious = options?.keepPrevious ?? Boolean(cacheKey);
  const [resolved, setResolved] = useState<{ data: T | null; deps: unknown[] }>(() => {
    const cached = cacheKey ? readViewCache<T>(cacheKey) : null;
    return { data: cached ? cached.value : null, deps: [...deps] };
  });
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tick, setTick] = useState(0);

  const depsMatched = sameDeps(resolved.deps, deps);
  const cachedFallback = !depsMatched && cacheKey ? readViewCache<T>(cacheKey) : null;
  const data = depsMatched
    ? resolved.data
    : cachedFallback
      ? cachedFallback.value
      : keepPrevious
        ? resolved.data
        : null;

  useEffect(() => {
    let alive = true;
    const targetDeps = [...deps];
    const cached = cacheKey ? readViewCache<T>(cacheKey) : null;
    setError(null);
    if (cached) {
      setResolved({ data: cached.value, deps: targetDeps });
    } else if (!keepPrevious) {
      setResolved(prev => (sameDeps(prev.deps, targetDeps) ? prev : { data: null, deps: targetDeps }));
    }
    setRefreshing(true);
    load()
      .then(d => {
        if (alive) {
          if (cacheKey) writeViewCache(cacheKey, d, { freshMs: options?.freshMs, staleMs: options?.staleMs });
          setError(null);
          setRefreshing(false);
          setResolved({ data: d, deps: targetDeps });
        }
      })
      .catch(e => {
        if (alive) {
          setRefreshing(false);
          if (!cached && !keepPrevious) {
            setResolved({ data: null, deps: targetDeps });
          }
          setError(e instanceof Error ? e.message : '读取失败，请刷新重试');
        }
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, cacheKey, tick]);

  const setData = useCallback((updater: T | null | ((prev: T | null) => T | null)) => {
    const snapshotDeps = [...deps];
    setResolved(prev => {
      const base = sameDeps(prev.deps, snapshotDeps) ? prev.data : null;
      const next = typeof updater === 'function' ? (updater as (p: T | null) => T | null)(base) : updater;
      if (cacheKey && next !== null) {
        writeViewCache(cacheKey, next, { freshMs: options?.freshMs, staleMs: options?.staleMs });
      }
      return { data: next, deps: snapshotDeps };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, cacheKey]);

  const reload = useCallback(() => setTick(t => t + 1), []);
  return { data, error, refreshing, reload, setData };
}

export function PageHead({ title, meta, actions }: { title: string; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="a3-head">
      <div><h1>{title}</h1>{meta ? <p className="a3-meta">{meta}</p> : null}</div>
      {actions ? <div className="a3-actions">{actions}</div> : null}
    </header>
  );
}

/** 横向可滑动页签与分段条：检测左右溢出并附加渐隐类名，滑到尽头自动取消对应侧渐隐（D3） */
function useScrollFade<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [fade, setFade] = useState<{ l: boolean; r: boolean }>({ l: false, r: false });
  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const l = el.scrollLeft > 2;
    const r = el.scrollWidth - el.clientWidth - el.scrollLeft > 2;
    setFade((prev) => (prev.l === l && prev.r === r ? prev : { l, r }));
  }, []);
  useLayoutEffect(() => {
    sync();
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      ro?.disconnect();
    };
  }, [sync]);
  return { ref, cls: `${fade.l ? ' is-fade-l' : ''}${fade.r ? ' is-fade-r' : ''}` };
}

export type UpstreamTabKey = 'providers' | 'models' | 'exchanges' | 'catalog' | 'imagegen';
const UPSTREAM_TABS: Array<{ key: UpstreamTabKey; label: string; to: string }> = [
  { key: 'providers', label: '供应方', to: '/platforms' },
  { key: 'models', label: '上游模型', to: '/models' },
  { key: 'exchanges', label: '转接上游', to: '/platforms?view=exchange&kind=exchange' },
  { key: 'catalog', label: '模型名录', to: '/platforms?view=catalog' },
  { key: 'imagegen', label: '生图契约', to: '/platforms?view=imagegen' },
];
/** 上游一组页面共用同一条页签，固定在标题下方；counts 只给已知的数量，未知不显示 */
export function UpstreamTabs({ active, counts }: { active: UpstreamTabKey; counts?: Partial<Record<UpstreamTabKey, number | null>> }) {
  const navigate = useNavigate();
  const fade = useScrollFade<HTMLElement>();
  return (
    <nav ref={fade.ref} className={`a3-tabs${fade.cls}`} role="tablist" aria-label="上游">
      {UPSTREAM_TABS.map(t => {
        const n = counts?.[t.key];
        return (
          <button key={t.key} type="button" role="tab" className="a3-tab" aria-selected={t.key === active} data-tab={t.key} onClick={() => navigate(t.to)}>
            {t.label}{n != null ? <span className="a3-n">{n}</span> : null}
          </button>
        );
      })}
    </nav>
  );
}

export function Seg<T extends string>({ items, value, onChange, label, testid }: { items: Array<{ key: T; label: string; n?: number | null }>; value: T; onChange: (v: T) => void; label: string; testid?: string }) {
  const fade = useScrollFade<HTMLDivElement>();
  return (
    <div ref={fade.ref} className={`a3-seg${fade.cls}`} role="group" aria-label={label} data-a3={testid}>
      {items.map(i => (
        <button key={i.key} type="button" data-f={i.key} aria-pressed={i.key === value} onClick={() => onChange(i.key)}>
          {i.label}{i.n != null ? <span className="a3-n">{i.n}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Tag({ tone, children }: { tone?: 'warn' | 'err' | 'ok' | 'acc'; children: ReactNode }) {
  return <span className={`a3-tag${tone ? ` is-${tone}` : ''}`}>{children}</span>;
}
export function Dot({ tone }: { tone?: 'ok' | 'warn' | 'err' | 'acc' | 'off' }) {
  return <span className={`a3-dot${tone ? ` is-${tone}` : ''}`} />;
}

export function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <svg viewBox="0 0 200 26" aria-hidden="true" />;
  const max = Math.max(...values), min = Math.min(...values), range = max - min || 1;
  const pts = values.map((v, i) => `${(i * 200 / (values.length - 1)).toFixed(1)},${(3 + 20 * (1 - (v - min) / range)).toFixed(1)}`).join(' ');
  return (
    <svg viewBox="0 0 200 26" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts} fill="none" stroke="var(--text-primary)" strokeOpacity="0.45" strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/** 右侧深潜抽屉：Esc / 点遮罩关闭；关闭后列表状态不变（由地址保存） */
export function Drawer({ title, badge, idline, tabs, tab, onTab, onClose, children, footer, testid = 'drawer', wide }: {
  title: ReactNode; badge?: ReactNode; idline?: ReactNode; tabs?: Array<{ key: string; label: string }>; tab?: string; onTab?: (k: string) => void;
  onClose: () => void; children: ReactNode; footer?: ReactNode; testid?: string; wide?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const tabsFade = useScrollFade<HTMLDivElement>();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [trigger] = useState(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  useLayoutEffect(() => {
    const drawerEl = ref.current;
    if (!drawerEl?.contains(document.activeElement)) drawerEl?.focus({ preventScroll: true });
    return () => queueMicrotask(() => {
      if (drawerEl?.isConnected) return;
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected && !drawerEl?.contains(active)) return;
      if (trigger?.isConnected && trigger.getClientRects().length > 0 && !trigger.closest('[inert]')) {
        trigger.focus({ preventScroll: true });
      }
    });
  }, [trigger]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[data-dialog="confirm"], dialog[open]')) {
        closeRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return createPortal(
    <>
      <div className="a3-scrim" onClick={onClose} />
      <aside className="a3-drawer" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '详情'} ref={ref} tabIndex={-1} data-a3={testid} data-ready="true" style={wide ? { width: 'min(640px, 100vw)' } : undefined}>
        <div className="a3-dr-head">
          <div className="lg-drawer-grip" aria-hidden="true"><span /></div>
          <div className="a3-dr-row1"><h2>{title}</h2>{badge}<button type="button" className="a3-iconbtn is-sm" aria-label="关闭详情" data-a3="drawer-close" onClick={onClose}><X className="a3-ic" /></button></div>
          {idline ? <div className="a3-idline">{idline}</div> : null}
          {tabs ? (
            <div ref={tabsFade.ref} className={`a3-dr-tabs${tabsFade.cls}`} role="tablist">
              {tabs.map(t => <button key={t.key} type="button" role="tab" className="a3-tab" data-tab={t.key} aria-selected={t.key === tab} onClick={() => onTab?.(t.key)}>{t.label}</button>)}
            </div>
          ) : null}
        </div>
        <div className="a3-dr-body">{children}</div>
        {footer ? <div className="a3-dr-foot">{footer}</div> : null}
      </aside>
    </>,
    document.body,
  );
}

export function Sec({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="a3-sec">
      {title || action ? <div className="a3-sec-h">{title ? <h3>{title}</h3> : <span />}{action}</div> : null}
      {children}
    </section>
  );
}

/** 行菜单：贴着触发按钮弹出，点外面或 Esc 关闭 */
export function Menu({ anchor, onClose, children }: { anchor: HTMLElement; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: -999, left: -999 });
  useEffect(() => {
    const r = anchor.getBoundingClientRect(), w = ref.current?.offsetWidth ?? 220, h = ref.current?.offsetHeight ?? 300;
    setPos({ top: Math.max(12, Math.min(r.bottom + 4, window.innerHeight - h - 12)), left: Math.max(12, r.right - w) });
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', close); window.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); window.removeEventListener('keydown', key); };
  }, [anchor, onClose]);
  return createPortal(<div className="a3-menu" role="menu" ref={ref} style={pos} data-a3="row-menu" onClick={e => e.stopPropagation()}>{children}</div>, document.body);
}

export function HelpLink({ icon, title, desc, to }: { icon: ReactNode; title: string; desc: string; to: string }) {
  return <Link to={to}>{icon}<span><b>{title}</b><small>{desc}</small></span><ChevronRight className="a3-ic-sm a3-go" /></Link>;
}

/** 读取中（结构化骨架屏）/ 读取失败（可读提示与重试，不白屏 A-06） */
export function LoadState({
  error,
  onRetry,
  variant = 'table',
  rows = 8,
  columns = 5,
}: {
  error: string | null;
  onRetry?: () => void;
  variant?: 'overview' | 'table' | 'cards' | 'inline';
  rows?: number;
  columns?: number;
}) {
  if (error) {
    return (
      <div className="a3-notice is-err" role="alert" style={{ marginTop: 20 }}>
        <span className="a3-grow">读取失败：{error}</span>
        {onRetry ? <button type="button" className="a3-link" onClick={onRetry}>重试</button> : null}
      </div>
    );
  }
  if (variant === 'overview') return <OverviewSkeleton />;
  if (variant === 'cards') return <CardsSkeleton a3 />;
  if (variant === 'inline') {
    return (
      <div className="a3-notice is-neutral" role="status" style={{ marginTop: 16 }}>
        <span className="a3-grow">正在同步数据…</span>
      </div>
    );
  }
  return <TableSkeleton rows={rows} columns={columns} withToolbar a3 />;
}

/** 搜索框：按 / 聚焦（输入框、文本域里按 / 不抢） */
export function SearchBox({ value, onChange, placeholder, label, testid }: { value: string; onChange: (v: string) => void; placeholder: string; label: string; testid?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName ?? '').toUpperCase();
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        window.setTimeout(() => ref.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <label className="a3-search" data-a3={testid}>
      <svg className="a3-ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
      <input ref={ref} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} aria-label={label} />
      <span className="a3-kbd">/</span>
    </label>
  );
}

/** 头尾指纹只取尾号：sk-proj-…7Q2f → …7Q2f */
export function fingerprintTail(fp: string | null | undefined): string {
  if (!fp) return '—';
  const parts = fp.split('…');
  return parts.length > 1 ? `…${parts[parts.length - 1]}` : fp;
}

export function fmtCalls(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export function fmtUsd(v: number | null | undefined, digits = 4): string {
  if (v == null) return '未知';
  return `$${v.toFixed(digits)}`;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / MM/DD HH:mm */
export function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
