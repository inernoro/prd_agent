import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import './mobile-shell.css';

export interface MobileBottomSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  note?: string;
  children: ReactNode;
  testid?: string;
}

/**
 * 移动端底部面板（对齐 MAP 移动端规范 R-28）：
 * - 通过 createPortal 挂到 document.body，脱离祖先 overflow/transform 裁切
 * - 拖动下拉关闭仅在顶部手柄/标题区生效，内容区保留原生纵向滚动
 * - 右上 44x44 关闭按钮 + ESC / 点遮罩关闭，关闭后归还焦点给触发元素
 */
export function MobileBottomSheet({
  open,
  onClose,
  title,
  note,
  children,
  testid = 'mobile-bottom-sheet',
}: MobileBottomSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{ id: number; startY: number; startAt: number } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (triggerRef.current?.isConnected) {
        triggerRef.current.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  function settleDrag(dismiss: boolean) {
    dragRef.current = null;
    if (panelRef.current) {
      panelRef.current.style.transition = '';
      panelRef.current.style.transform = '';
    }
    if (scrimRef.current) {
      scrimRef.current.style.opacity = '';
    }
    if (dismiss) onCloseRef.current();
  }

  return createPortal(
    <div
      ref={scrimRef}
      className="lg-mbs-scrim"
      data-a3={`${testid}-scrim`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="lg-mbs-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-a3={testid}
      >
        <div
          className="lg-mbs-grip"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            if ((event.target as Element).closest('button')) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            dragRef.current = { id: event.pointerId, startY: event.clientY, startAt: event.timeStamp };
          }}
          onPointerMove={(event) => {
            if (dragRef.current?.id !== event.pointerId || !panelRef.current || !scrimRef.current) return;
            const dy = Math.max(0, event.clientY - dragRef.current.startY);
            panelRef.current.style.transition = 'none';
            panelRef.current.style.transform = `translateY(${dy}px)`;
            const h = Math.max(120, panelRef.current.offsetHeight);
            scrimRef.current.style.opacity = String(Math.max(0, 1 - dy / h));
          }}
          onPointerCancel={() => settleDrag(false)}
          onPointerUp={(event) => {
            if (dragRef.current?.id !== event.pointerId || !panelRef.current) return;
            const dy = event.clientY - dragRef.current.startY;
            const velocity = dy / Math.max(1, event.timeStamp - dragRef.current.startAt);
            const dismiss = dy > panelRef.current.offsetHeight * 0.28 || (dy > 32 && velocity > 0.65);
            settleDrag(dismiss);
          }}
        >
          <span className="lg-mbs-bar" aria-hidden="true" />
          <div className="lg-mbs-head">
            <strong>{title}</strong>
            <button
              type="button"
              className="lg-mbs-close"
              aria-label="关闭面板"
              data-a3={`${testid}-close`}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
          {note ? <p className="lg-mbs-note">{note}</p> : null}
        </div>
        <div className="lg-mbs-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
