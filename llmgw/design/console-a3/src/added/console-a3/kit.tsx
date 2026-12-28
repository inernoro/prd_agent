import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronRight, X } from 'lucide-react';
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
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === '') next.delete(k); else next.set(k, v); }
    setParams(next, { replace: true });
  };
  return { get: (k: string) => params.get(k), set };
}

export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    load().then(d => { if (alive) setData(d); }).catch(e => { if (alive) setError(e instanceof Error ? e.message : '读取失败，请刷新重试'); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error };
}

export function PageHead({ title, meta, actions }: { title: string; meta: ReactNode; actions?: ReactNode }) {
  return (
    <header className="a3-head">
      <div><h1>{title}</h1><p className="a3-meta">{meta}</p></div>
      {actions ? <div className="a3-actions">{actions}</div> : null}
    </header>
  );
}

const UPSTREAM_TABS = [
  { key: 'providers', label: '供应方', to: '/platforms', n: 4 },
  { key: 'models', label: '上游模型', to: '/models', n: 125 },
  { key: 'exchanges', label: '转接上游', to: '/exchanges', n: 6 },
  { key: 'catalog', label: '模型名录', to: '/platforms?view=catalog' },
  { key: 'imagegen', label: '生图契约', to: '/platforms?view=imagegen' },
];
/** 上游一组页面共用同一条页签，固定在标题下方 */
export function UpstreamTabs({ active }: { active: string }) {
  const navigate = useNavigate();
  return (
    <nav className="a3-tabs" role="tablist" aria-label="上游">
      {UPSTREAM_TABS.map(t => (
        <button key={t.key} type="button" role="tab" className="a3-tab" aria-selected={t.key === active} onClick={() => navigate(t.to)}>
          {t.label}{t.n ? <span className="a3-n">{t.n}</span> : null}
        </button>
      ))}
    </nav>
  );
}

export function Seg<T extends string>({ items, value, onChange, label, testid }: { items: Array<{ key: T; label: string; n?: number }>; value: T; onChange: (v: T) => void; label: string; testid?: string }) {
  return (
    <div className="a3-seg" role="group" aria-label={label} data-a3={testid}>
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
  const max = Math.max(...values), min = Math.min(...values), range = max - min || 1;
  const pts = values.map((v, i) => `${(i * 200 / (values.length - 1)).toFixed(1)},${(3 + 20 * (1 - (v - min) / range)).toFixed(1)}`).join(' ');
  return (
    <svg viewBox="0 0 200 26" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts} fill="none" stroke="var(--text-primary)" strokeOpacity="0.45" strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/** 右侧深潜抽屉：Esc / 点遮罩关闭；关闭后列表状态不变（由地址保存） */
export function Drawer({ title, badge, idline, tabs, tab, onTab, onClose, children, footer, testid = 'drawer' }: {
  title: ReactNode; badge?: ReactNode; idline?: ReactNode; tabs?: Array<{ key: string; label: string }>; tab?: string; onTab?: (k: string) => void;
  onClose: () => void; children: ReactNode; footer?: ReactNode; testid?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <>
      <div className="a3-scrim" onClick={onClose} />
      <aside className="a3-drawer" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '详情'} ref={ref} tabIndex={-1} data-a3={testid} data-ready="true">
        <div className="a3-dr-head">
          <div className="a3-dr-row1"><h2>{title}</h2>{badge}<button type="button" className="a3-iconbtn is-sm" aria-label="关闭详情" data-a3="drawer-close" onClick={onClose}><X className="a3-ic" /></button></div>
          {idline ? <div className="a3-idline">{idline}</div> : null}
          {tabs ? (
            <div className="a3-dr-tabs" role="tablist">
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
    setPos({ top: Math.min(r.bottom + 4, window.innerHeight - h - 12), left: Math.max(12, r.right - w) });
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && e.target !== anchor) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', close); window.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); window.removeEventListener('keydown', key); };
  }, [anchor, onClose]);
  return createPortal(<div className="a3-menu" role="menu" ref={ref} style={pos} data-a3="row-menu">{children}</div>, document.body);
}

export function HelpLink({ icon, title, desc }: { icon: ReactNode; title: string; desc: string }) {
  return <a href="#/learn">{icon}<span><b>{title}</b><small>{desc}</small></span><ChevronRight className="a3-ic-sm a3-go" /></a>;
}

export function LoadState({ error }: { error: string | null }) {
  return <div className="a3-notice is-neutral" role="status" style={{ marginTop: 24 }}>{error ?? '正在读取…'}</div>;
}
