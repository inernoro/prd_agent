import { useEffect, useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { AS_FONT_FAMILY } from '@/lib/appStoreTokens';
import { useAppStoreColors } from '@/hooks/useAppStoreColors';

/**
 * 移动端底部 Sheet —— iOS Action Sheet 风。
 *
 * 用途：把桌面端堆在工具栏的次要操作 / 筛选项收纳进底部弹层，
 * 保证移动端「进内容前 ≤1 条控制条」（mobile-first-density 规则）。
 *
 * 遵循 frontend-modal 三硬约束：
 *  - createPortal 到 document.body（脱离任何祖先 overflow/transform）
 *  - 高度走 inline style，滚动区 min-height:0 + overscroll contain
 *  - ESC + 点遮罩关闭
 */
export interface MobileBottomSheetProps {
  open: boolean;
  variant?: 'default' | 'home';
  onClose: () => void;
  title?: string;
  /** 标题下方的弱提示说明 */
  note?: string;
  children: React.ReactNode;
}

export function MobileBottomSheet(props: MobileBottomSheetProps) {
  return props.variant === 'home' ? <HomeSheet {...props} /> : <DefaultSheet {...props} />;
}

/** 只允许从标题区拖动，内容区保留原生滚动。焦点、遮罩和 Escape 交给 Dialog。 */
function HomeSheet({ open, onClose, title, children }: MobileBottomSheetProps) {
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; time: number } | null>(null);

  function release(close: boolean) {
    drag.current = null;
    if (panel.current) {
      panel.current.style.transition = '';
      panel.current.style.transform = '';
    }
    if (overlay.current) overlay.current.style.opacity = '';
    if (close) onClose();
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) release(true); }}>
      <Dialog.Portal>
        <Dialog.Overlay ref={overlay} className="mh-overlay" />
        <Dialog.Content ref={panel} className="mh-sheet" aria-describedby={undefined}
          onOpenAutoFocus={() => { trigger.current = document.activeElement as HTMLElement | null; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus({ preventScroll: true });
          }}
          style={{ maxHeight: '90dvh' }}>
          <div className="mh-grip"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button')) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { id: event.pointerId, start: event.clientY, time: event.timeStamp };
            }}
            onPointerMove={(event) => {
              if (drag.current?.id !== event.pointerId || !panel.current || !overlay.current) return;
              const distance = Math.max(0, event.clientY - drag.current.start);
              panel.current.style.transition = 'none';
              panel.current.style.transform = `translateY(${distance}px)`;
              overlay.current.style.opacity = String(Math.max(0, 1 - distance / panel.current.offsetHeight));
            }}
            onPointerCancel={() => release(false)}
            onPointerUp={(event) => {
              if (drag.current?.id !== event.pointerId || !panel.current) return;
              const distance = event.clientY - drag.current.start;
              const speed = distance / Math.max(1, event.timeStamp - drag.current.time);
              const dismiss = distance > panel.current.offsetHeight * 0.28 || (distance > 32 && speed > 0.65);
              if (dismiss) panel.current.style.setProperty('--mh-release', `${distance}px`);
              release(dismiss);
            }}>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close aria-label="关闭"><span><X size={17} /></span></Dialog.Close>
          </div>
          <div className="mh-content no-scrollbar">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function DefaultSheet({ open, onClose, title, note, children }: MobileBottomSheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const node = (
    <div
      aria-hidden={!open}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2000,
        pointerEvents: open ? 'auto' : 'none',
        fontFamily: AS_FONT_FAMILY,
      }}
    >
      {/* 遮罩 */}
      <div
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          background: 'rgba(0,0,0,0.5)',
          opacity: open ? 1 : 0,
          transition: 'opacity 0.3s ease',
        }}
      />
      {/* Sheet 本体 */}
      <div
        role="dialog"
        aria-modal="true"
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          background: 'var(--bg-base)',
          borderRadius: '22px 22px 0 0',
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 16px)',
          transform: open ? 'translateY(0)' : 'translateY(100%)',
          transition: 'transform 0.4s cubic-bezier(0.32,0.72,0,1)',
          maxHeight: '82%',
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
      >
        <div
          style={{
            width: 38,
            height: 5,
            borderRadius: 3,
            background: 'var(--border-strong)',
            margin: '8px auto 6px',
          }}
        />
        {title && (
          <h3
            style={{
              fontSize: 20,
              fontWeight: 600,
              letterSpacing: '-0.02em',
              color: 'var(--text-primary)',
              padding: '6px 20px 4px',
            }}
          >
            {title}
          </h3>
        )}
        {note && (
          <p style={{ fontSize: 12, color: 'var(--text-muted)', padding: '0 20px 10px', lineHeight: 1.4 }}>
            {note}
          </p>
        )}
        <div style={{ paddingTop: title ? 4 : 8 }}>{children}</div>
      </div>
    </div>
  );

  return createPortal(node, document.body);
}

/** Sheet 内的标准操作行 */
export function MobileSheetRow({
  icon,
  label,
  accent,
  danger,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  accent?: string;
  danger?: boolean;
  onClick?: () => void;
}) {
  const C = useAppStoreColors();
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-3.5 text-left active:opacity-60 transition-opacity"
      style={{ padding: '14px 20px' }}
    >
      <span
        className="shrink-0 flex items-center justify-center"
        style={{
          width: 30,
          height: 30,
          borderRadius: 'var(--radius-item)',
          background: accent ?? C.surface,
        }}
      >
        {icon}
      </span>
      <span
        style={{
          fontSize: 17,
          fontWeight: 500,
          color: danger ? C.red : C.label,
        }}
      >
        {label}
      </span>
    </button>
  );
}
