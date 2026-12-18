import { useEffect } from 'react';
import { X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/design/Button';
import { getNotificationType } from '@/lib/notificationTypeRegistry';
import type { AdminNotificationItem } from '@/services/contracts/notifications';
import { notificationPlainText } from './notificationText';

/**
 * 主动弹出的那一张。只有需要用户动手的事才会走到这里（判据在 needsAttention），
 * 所以它只回答三件事：出了什么事、去哪处理、怎么关掉。时间、次数、批量确认和免打扰都在通知列表里。
 */
export function NotificationToast({ item, others, busy, onOpen, onShowAll, onDismiss, onHover }: {
  item: AdminNotificationItem;
  /** 除了这一条，还有几条没处理 */
  others: number;
  busy: boolean;
  onOpen: () => void;
  onShowAll: () => void;
  onDismiss: () => void;
  onHover: (hovering: boolean) => void;
}) {
  // 轮询、切换窗口或权限变化可能直接卸载弹窗，此时没有 mouseleave 事件。
  useEffect(() => () => onHover(false), [onHover]);
  const type = getNotificationType(item);
  const Icon = type.icon;
  return createPortal(
    <section role="alert" aria-label={`${type.label}：${item.title}`} className="notice-toast"
      onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}>
      <span className="notice-icon" data-level={item.level}><Icon size={16} /></span>
      <div className="min-w-0 flex-1">
        <p className="m-0 text-[14px] font-semibold leading-5 text-token-primary">{item.title}</p>
        {item.message && <p className="m-0 mt-1 line-clamp-2 text-[13px] leading-5 text-token-secondary">{notificationPlainText(item.message)}</p>}
        <div className="mt-3 flex items-center gap-3">
          <Button size="sm" variant="primary" disabled={busy} onClick={onOpen}>{item.actionUrl ? item.actionLabel || '去处理' : '查看详情'}</Button>
          {others > 0 && <button type="button" className="cursor-pointer text-[12px] text-token-muted hover-text-primary" onClick={onShowAll}>还有 {others} 条</button>}
        </div>
      </div>
      <button type="button" onClick={onDismiss} aria-label="关闭提醒" title="关闭提醒，通知仍保留在列表里"
        className="hover-bg-soft -mr-1 -mt-1 inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-token-muted">
        <X size={15} />
      </button>
    </section>,
    document.body,
  );
}
