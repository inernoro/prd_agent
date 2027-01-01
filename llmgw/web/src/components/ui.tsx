// 轻量自包含 UI 原语（不复用 prd-admin 的 design/*，本 mini-app 独立组件风格）。

import { useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';

export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelPos, setPanelPos] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);

  const reposition = useCallback(() => {
    const trigger = rootRef.current?.querySelector('button')?.getBoundingClientRect();
    if (!trigger) return;
    const margin = 12;
    const gap = 6;
    const vw = Math.max(240, window.innerWidth || 1024);
    const vh = Math.max(240, window.innerHeight || 768);
    const width = Math.min(380, Math.max(220, vw - margin * 2));
    const panelHeight = Math.min(panelRef.current?.offsetHeight || 180, Math.max(120, vh - margin * 2));
    const left = Math.round(Math.max(margin, Math.min(trigger.left, vw - width - margin)));
    const below = vh - margin - (trigger.bottom + gap);
    const above = trigger.top - gap - margin;
    const openUp = below < panelHeight && above > below;
    const rawTop = openUp ? trigger.top - gap - panelHeight : trigger.bottom + gap;
    const top = Math.round(Math.max(margin, Math.min(rawTop, vh - panelHeight - margin)));
    const maxHeight = Math.max(120, Math.min(280, vh - margin * 2));
    setPanelPos({ left, top, width, maxHeight });
  }, []);

  useEffect(() => {
    if (!open) {
      setPanelPos(null);
      return;
    }
    reposition();
    const raf = window.requestAnimationFrame(reposition);
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, reposition]);

  const panel = open ? (
    <div
      ref={panelRef}
      role="note"
      style={{
        position: 'fixed',
        zIndex: 'var(--z-popover)' as unknown as number,
        top: panelPos?.top ?? 12,
        left: panelPos?.left ?? 12,
        right: 'auto',
        bottom: 'auto',
        width: panelPos?.width ?? 320,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: panelPos?.maxHeight ?? 280,
        visibility: panelPos ? 'visible' : 'hidden',
        overflowY: 'auto',
        padding: '10px 12px',
        border: '1px solid var(--border-strong)',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-elevated)',
        boxShadow: 'var(--shadow-drawer)',
        color: 'var(--text-secondary)',
        fontSize: 'var(--fs-body)',
        lineHeight: 'var(--lh-body)',
      }}
    >
      {children}
    </div>
  ) : null;

  return (
    <div ref={rootRef} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        style={{
          width: 22,
          height: 22,
          padding: 0,
          border: '1px solid var(--border-subtle)',
          borderRadius: 999,
          background: 'transparent',
          color: 'var(--text-muted)',
          fontSize: 'var(--fs-secondary)',
          fontWeight: 700,
          lineHeight: 1,
          cursor: 'pointer',
        }}
      >
        ?
      </button>
      {panel && typeof document !== 'undefined' ? createPortal(panel, document.body) : panel}
    </div>
  );
}

// 统一收敛调用方传入的暗色硬编码色值与低对比告警前景色，保障浅/深双主题 AA 对比度。
const CHIP_COLOR_MAP: Record<string, string> = {
  '#34d399': 'var(--ok)',
  '#3fb950': 'var(--ok)',
  '#4ade80': 'var(--ok)',
  '#22c55e': 'var(--ok)',
  'var(--warn)': 'var(--warn-text)',
  '#fbbf24': 'var(--warn-text)',
  '#d29922': 'var(--warn-text)',
  '#eab308': 'var(--warn-text)',
  '#facc15': 'var(--warn-text)',
  '#38bdf8': 'var(--info)',
  '#60a5fa': 'var(--info)',
  '#ef4444': 'var(--err)',
  '#f87171': 'var(--err)',
  '#fca5a5': 'var(--err)',
};

function normalizeChipColor(color: string): string {
  return CHIP_COLOR_MAP[color.trim().toLowerCase()] ?? color;
}

function normalizeChipBg(bg: string): string {
  const key = bg.trim().toLowerCase().replace(/\s+/g, '');
  if (key.startsWith('rgba(52,211,153,') || key.startsWith('rgba(63,185,80,')) return 'var(--ok-bg)';
  if (key.startsWith('rgba(251,191,36,') || key.startsWith('rgba(210,153,34,')) return 'var(--warn-bg)';
  return bg;
}

export function Chip({ label, color, bg, title, atomic = false }: { label: string; color: string; bg: string; title?: string; atomic?: boolean }) {
  const resolvedColor = normalizeChipColor(color);
  const resolvedBg = normalizeChipBg(bg);
  return (
    <span
      title={title}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        borderRadius: 999,
        padding: '0 6px',
        minHeight: 17,
        maxWidth: '100%',
        minWidth: 0,
        whiteSpace: atomic ? 'nowrap' : 'normal',
        overflowWrap: atomic || label.length <= 8 ? 'normal' : 'anywhere',
        fontSize: 'var(--fs-micro)',
        fontWeight: 600,
        flexShrink: 0,
        color: resolvedColor,
        background: resolvedBg,
      }}
    >
      {label}
    </span>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <Loader2 size={size} className="lg-spin" style={{ color: 'var(--accent)' }} />;
}

export function SectionLoader({ text }: { text?: string }) {
  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        padding: 40,
        color: 'var(--text-muted)',
        fontSize: 'var(--fs-caption)',
      }}
    >
      <Spinner size={22} />
      {text ? <span>{text}</span> : null}
    </div>
  );
}

type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const BTN_STYLE: Record<BtnVariant, CSSProperties> = {
  primary: { background: 'var(--accent-fill)', color: 'var(--accent-contrast)', border: '1px solid transparent', fontWeight: 600 },
  secondary: { background: 'var(--bg-surface)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', fontWeight: 500 },
  ghost: { background: 'transparent', color: 'var(--a3-t2)', border: '1px solid transparent', fontWeight: 500 },
  danger: { background: 'transparent', color: 'var(--err)', border: '1px solid var(--border-subtle)', fontWeight: 500 },
};

export function Button({
  variant = 'secondary',
  size = 'md',
  children,
  style,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; children: ReactNode }) {
  // 对齐 A3 控件高度（32 / 36px）与 8px 圆角（--radius），字号走 --fs-secondary。
  const h = size === 'sm' ? 32 : 36;
  return (
    <button
      {...rest}
      style={{
        ...BTN_STYLE[variant],
        height: h,
        padding: size === 'sm' ? '0 12px' : '0 14px',
        borderRadius: 'var(--radius)',
        fontSize: 'var(--fs-secondary)',
        whiteSpace: 'nowrap',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        opacity: rest.disabled ? 0.5 : 1,
        cursor: rest.disabled ? 'not-allowed' : 'pointer',
        transition: 'background 0.15s, opacity 0.15s, border-color 0.15s, color 0.15s',
        ...style,
      }}
    >
      {children}
    </button>
  );
}

export function Card({ children, style, className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...rest}
      className={className}
      style={{
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius)',
        boxShadow: 'var(--shadow-card)',
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/**
 * 页面级提示条（错误 / 成功 / 说明）。
 *
 * 此前每个页面自己拍一套 errorStyle / noticeStyle，且有一批写的是 `var(--danger)`
 * 与 `var(--success)` —— 这两个 token 在 theme.css 里**从未定义过**，于是整条
 * `color` 声明作废：报错文字根本没变红，用 color-mix 的地方连底色和边框都一起丢了。
 * 语义色只有 --ok / --warn / --err / --info 四个（外加 -bg），一律从这里取。
 */
export function InlineAlert({ tone = 'info', children }: { tone?: 'error' | 'ok' | 'info'; children: ReactNode }) {
  const token = tone === 'error' ? 'err' : tone === 'ok' ? 'ok' : 'info';
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      style={{
        padding: '9px 11px',
        border: `1px solid color-mix(in srgb, var(--${token}) 32%, transparent)`,
        borderRadius: 'var(--radius-sm)',
        background: `var(--${token}-bg)`,
        color: `var(--${token})`,
        fontSize: 'var(--fs-body)',
        lineHeight: 'var(--lh-body)',
      }}
    >
      {children}
    </div>
  );
}

export function ReadOnlyNotice({ children = '当前角色可以查看这些配置，但不能修改。需要变更时请联系 Owner 或 Admin。' }: { children?: ReactNode }) {
  return (
    // 整句话，走正文档：12px 承载成句解释正是「字号乱」的观感来源（规则三守卫会拦）。
    <div role="status" style={{ padding: '9px 12px', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--bg-elevated)', color: 'var(--text-secondary)', fontSize: 'var(--fs-body)', lineHeight: 'var(--lh-body)' }}>
      {children}
    </div>
  );
}

export function TabBar<K extends string>({
  items,
  activeKey,
  onChange,
  ariaLabel = '页面分类',
}: {
  items: { key: K; label: string }[];
  activeKey: K;
  onChange: (k: K) => void;
  ariaLabel?: string;
}) {
  const [focusKey, setFocusKey] = useState(activeKey);
  const tabs = useRef(new Map<K, HTMLButtonElement>());
  useEffect(() => setFocusKey(activeKey), [activeKey]);
  const stopKey = items.some(item => item.key === focusKey) ? focusKey : activeKey;
  return (
    <div role="tablist" onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusKey(activeKey); }} aria-label={ariaLabel} style={{ display: 'flex', gap: 2, overflowX: 'auto', borderBottom: '1px solid var(--border-subtle)', flexShrink: 0, scrollbarWidth: 'none' }}>
      {items.map((it) => {
        const active = it.key === activeKey;
        return (
          <button
            key={it.key}
            type="button"
            role="tab"
            ref={node => { if (node) tabs.current.set(it.key, node); else tabs.current.delete(it.key); }}
            tabIndex={it.key === stopKey ? 0 : -1}
            aria-selected={active}
            onFocus={() => setFocusKey(it.key)}
            onClick={() => { setFocusKey(it.key); onChange(it.key); }}
            onKeyDown={event => {
              const index = items.findIndex(item => item.key === it.key);
              let next: number | null = null;
              if (event.key === 'ArrowRight') next = (index + 1) % items.length;
              if (event.key === 'ArrowLeft') next = (index - 1 + items.length) % items.length;
              if (event.key === 'Home') next = 0;
              if (event.key === 'End') next = items.length - 1;
              if (next !== null) { event.preventDefault(); tabs.current.get(items[next].key)?.focus(); }
              // Manual activation avoids fetching another workspace while merely exploring tabs.
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onChange(it.key); }
            }}
            style={{
              background: 'transparent',
              border: 'none',
              minHeight: 44,
              padding: '10px 14px',
              fontSize: 'var(--fs-body)',
              fontWeight: active ? 600 : 500,
              color: active ? 'var(--accent)' : 'var(--text-secondary)',
              borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
              marginBottom: -1,
              whiteSpace: 'nowrap',
            }}
          >
            {it.label}
          </button>
        );
      })}
    </div>
  );
}
