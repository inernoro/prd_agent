import { useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import '@/pages/mobile-home/mobile-home.css';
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

// 所有底部面板共用手柄和焦点管理。拖动只在标题区生效，内容区保留原生滚动。
export function MobileBottomSheet({ open, onClose, title, note, children, variant }: MobileBottomSheetProps) {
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
            <Dialog.Title>{title ?? '操作'}</Dialog.Title>
            <Dialog.Close aria-label="关闭"><span><X size={17} /></span></Dialog.Close>
          </div>
          <div className={variant === 'home' ? 'mh-content no-scrollbar' : 'min-h-0 overflow-y-auto overscroll-contain'}>
            {note && <p className="px-5 pb-3 text-[13px] text-token-muted">{note}</p>}
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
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
