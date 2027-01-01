import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Eye, X } from 'lucide-react';

export type EntityPreviewField = {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
};

export type EntityPreviewSection = {
  title: string;
  description?: ReactNode;
  fields?: EntityPreviewField[];
  content?: ReactNode;
};

type EntityPreviewDrawerProps = {
  buttonLabel: string;
  title: string;
  kicker: string;
  icon?: ReactNode;
  summary: ReactNode;
  sections: EntityPreviewSection[];
  status?: Array<{ label: string; tone?: 'neutral' | 'good' | 'warning' }>;
  initiallyOpen?: boolean;
};

export function useDrawerFocus(open: boolean, close: () => void, drawerRef: RefObject<HTMLElement>, closeButtonRef: RefObject<HTMLElement>, returnRef?: RefObject<HTMLElement>) {
  const closeAction = useRef(close); closeAction.current = close;
  useEffect(() => {
    if (!open) return undefined;
    const origin = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const activeDialog = document.activeElement?.closest('[role="dialog"]');
      if (activeDialog && activeDialog !== drawerRef.current) return;
      if (event.key === 'Escape') { event.preventDefault(); closeAction.current(); return; }
      if (event.key !== 'Tab') return;
      const focusable = drawerRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])');
      if (!focusable?.length) { event.preventDefault(); drawerRef.current?.focus(); return; }
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (!drawerRef.current?.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('keydown', onKeyDown); document.body.style.overflow = previousOverflow; const target = returnRef?.current || origin; if (target?.isConnected) target.focus(); };
  }, [open]);
}

export function EntityPreviewDrawer({ buttonLabel, title, kicker, icon, summary, sections, status = [], initiallyOpen = false }: EntityPreviewDrawerProps) {
  const [open, setOpen] = useState(initiallyOpen);
  const titleId = useId();
  const triggerButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);

  useDrawerFocus(open, () => setOpen(false), drawerRef, closeButtonRef, triggerButtonRef);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        onClick={() => setOpen(true)}
        style={triggerStyle}
        aria-haspopup="dialog"
      >
        <Eye size={13} />
        {buttonLabel}
      </button>
      {open ? createPortal(
        <div style={portalStyle}>
          <button type="button" aria-label="关闭关联详情" onClick={() => setOpen(false)} style={backdropStyle} />
          <aside
            ref={drawerRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            style={{ ...drawerStyle, height: '100dvh', maxHeight: '100dvh' }}
          >
            <header style={headerStyle}>
              <div style={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
                {icon ? <span style={headerIconStyle}>{icon}</span> : null}
                <div style={{ minWidth: 0 }}>
                  <div style={kickerStyle}>{kicker}</div>
                  <h2 id={titleId} style={titleStyle}>{title}</h2>
                </div>
              </div>
              <button ref={closeButtonRef} type="button" aria-label="关闭" onClick={() => setOpen(false)} style={closeStyle}>
                <X size={17} />
              </button>
            </header>

            <div style={scrollStyle}>
              <section style={summaryStyle}>
                <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 'var(--fs-secondary)', lineHeight: 1.7 }}>{summary}</p>
                {status.length ? (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 11 }}>
                    {status.map((item, statusIndex) => <span key={`${item.label}-${statusIndex}`} style={statusStyle(item.tone)}>{item.label}</span>)}
                  </div>
                ) : null}
              </section>

              {sections.map((section) => (
                <section key={section.title} style={sectionStyle}>
                  <h3 style={sectionTitleStyle}>{section.title}</h3>
                  {section.description ? <p style={sectionDescriptionStyle}>{section.description}</p> : null}
                  {section.fields?.length ? (
                    <dl style={fieldListStyle}>
                      {section.fields.map((field, fieldIndex) => (
                        <div key={`${field.label}-${fieldIndex}`} style={fieldStyle}>
                          <dt style={fieldLabelStyle}>{field.label}</dt>
                          <dd style={fieldValueStyle}>{field.value == null ? '未配置' : field.value}</dd>
                          {field.hint ? <dd style={fieldHintStyle}>{field.hint}</dd> : null}
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {section.content}
                </section>
              ))}

              <section style={securityStyle}>
                <strong style={{ color: 'var(--text-primary)', fontSize: 'var(--fs-caption)' }}>安全边界</strong>
                <p style={{ margin: '5px 0 0', color: 'var(--text-muted)', fontSize: 'var(--fs-micro)', lineHeight: 1.6 }}>
                  密钥明文不会在预览中显示。这里读取的是当前租户已经有权查看的配置摘要，不会发起上游请求，也不会改变路由。
                </p>
              </section>
            </div>
          </aside>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

const triggerStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  width: 'fit-content',
  // 触发器是一枚行内标签，不得在窄列里被拆成「查看 / Provider」两行。
  whiteSpace: 'nowrap',
  flexShrink: 0,
  padding: 0,
  border: 0,
  background: 'transparent',
  color: 'var(--accent)',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: 'var(--fs-micro)',
  lineHeight: 1.4,
  textDecoration: 'underline',
  textDecorationColor: 'color-mix(in srgb, var(--accent) 38%, transparent)',
  textUnderlineOffset: 3,
};

const portalStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 'var(--z-preview-drawer)' as unknown as number,
  display: 'flex',
  justifyContent: 'flex-end',
};

const backdropStyle: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  border: 0,
  background: 'var(--drawer-backdrop)',
  cursor: 'default',
};

const drawerStyle: React.CSSProperties = {
  position: 'relative',
  zIndex: 1,
  display: 'flex',
  flexDirection: 'column',
  width: 'min(820px, 100vw)',
  minWidth: 0,
  overflow: 'hidden',
  background: 'var(--bg-surface)',
  borderLeft: '1px solid var(--border-subtle)',
  boxShadow: 'var(--shadow-drawer)',
};

const headerStyle: React.CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 12,
  padding: '18px 18px 14px',
  borderBottom: '1px solid var(--border-subtle)',
};

const kickerStyle: React.CSSProperties = {
  color: 'var(--accent)',
  fontSize: 'var(--fs-micro)',
  fontWeight: 700,
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
};

const titleStyle: React.CSSProperties = {
  margin: '5px 0 0',
  color: 'var(--text-primary)',
  fontSize: 'var(--fs-metric)',
  overflowWrap: 'anywhere',
};

const headerIconStyle: React.CSSProperties = {
  width: 40,
  height: 40,
  flexShrink: 0,
  display: 'grid',
  placeItems: 'center',
  border: '1px solid color-mix(in srgb, var(--accent) 38%, var(--border-subtle))',
  borderRadius: 'var(--radius)',
  background: 'var(--accent-soft)',
  color: 'var(--accent)',
};

const closeStyle: React.CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  width: 44,
  height: 44,
  flexShrink: 0,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm)',
  background: 'var(--bg-elevated)',
  color: 'var(--text-secondary)',
  cursor: 'pointer',
};

const scrollStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  padding: 18,
};

const summaryStyle: React.CSSProperties = {
  padding: 14,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius)',
  background: 'var(--bg-elevated)',
};

const sectionStyle: React.CSSProperties = {
  marginTop: 16,
};

const sectionTitleStyle: React.CSSProperties = {
  margin: 0,
  color: 'var(--text-primary)',
  fontSize: 'var(--fs-secondary)',
};

const sectionDescriptionStyle: React.CSSProperties = {
  margin: '5px 0 0',
  color: 'var(--text-muted)',
  fontSize: 'var(--fs-micro)',
  lineHeight: 1.6,
};

const fieldListStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
  gap: 8,
  margin: '9px 0 0',
};

const fieldStyle: React.CSSProperties = {
  minWidth: 0,
  padding: 10,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm)',
  background: 'var(--bg-input)',
};

const fieldLabelStyle: React.CSSProperties = {
  color: 'var(--text-muted)',
  fontSize: 'var(--fs-micro)',
};

const fieldValueStyle: React.CSSProperties = {
  margin: '5px 0 0',
  color: 'var(--text-primary)',
  fontSize: 'var(--fs-caption)',
  lineHeight: 1.55,
  overflowWrap: 'anywhere',
};

const fieldHintStyle: React.CSSProperties = {
  margin: '4px 0 0',
  color: 'var(--text-muted)',
  fontSize: 'var(--fs-micro)',
  lineHeight: 1.5,
};

const securityStyle: React.CSSProperties = {
  marginTop: 16,
  padding: 12,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm)',
  background: 'var(--accent-soft)',
};

function statusStyle(tone: 'neutral' | 'good' | 'warning' = 'neutral'): React.CSSProperties {
  const colors = tone === 'good'
    ? { color: 'var(--ok)', background: 'var(--ok-bg)' }
    : tone === 'warning'
      ? { color: 'var(--warn-text)', background: 'var(--warn-bg)' }
      : { color: 'var(--text-secondary)', background: 'var(--bg-surface)' };
  return {
    ...colors,
    padding: '4px 7px',
    borderRadius: 999,
    fontSize: 'var(--fs-micro)',
    fontWeight: 650,
  };
}
