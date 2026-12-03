import { useState, type ReactNode } from 'react';
import { BellOff, ChevronDown, Download } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { getNotificationType } from '@/lib/notificationTypeRegistry';
import { needsAttention } from '@/lib/notificationPresentation';
import type { AdminNotificationItem } from '@/services/contracts/notifications';
import { NotificationFacts } from './NotificationFacts';
import { ensureDownloadName, notificationPlainText } from './notificationText';

type RowActions = {
  busyId: string | null;
  busyAll: boolean;
  onOpen: (item: AdminNotificationItem) => void;
  onConfirm: (item: AdminNotificationItem) => void;
};

async function download(url: string, name: string) {
  try {
    const blob = await (await fetch(url)).blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    URL.revokeObjectURL(link.href);
  } catch {
    window.open(url, '_blank');
  }
}

function NotificationRow({ item, busyId, busyAll, onOpen, onConfirm }: { item: AdminNotificationItem } & RowActions) {
  const [open, setOpen] = useState(false);
  const type = getNotificationType(item);
  const Icon = type.icon;
  return (
    <li className="notice-row">
      <div className="flex items-start gap-3">
        <span className="notice-icon" data-level={needsAttention(item) ? item.level : undefined} title={type.label}><Icon size={15} /></span>
        <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="min-w-0 flex-1 cursor-pointer text-left">
          <span className="block text-[14px] font-medium leading-5 text-token-primary">{item.title}</span>
          {item.message && <span className={`mt-0.5 text-[12px] leading-5 text-token-muted ${open ? 'block' : 'line-clamp-1'}`}>{notificationPlainText(item.message)}</span>}
        </button>
        <RelativeTime value={item.createdAt} mode="compact" className="shrink-0 pt-0.5 text-[12px] tabular-nums text-token-muted" />
        {item.actionUrl && <Button size="sm" className="shrink-0" disabled={busyAll || busyId === item.id} onClick={() => onOpen(item)}>{item.actionLabel || '去处理'}</Button>}
        <button type="button" aria-label={open ? '收起详情' : '展开详情'} aria-expanded={open} onClick={() => setOpen(value => !value)}
          className="hover-bg-soft inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-token-muted">
          <ChevronDown size={15} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
      </div>
      {open && (
        <div className="pl-[40px] pr-1 pb-1">
          <div className="text-[12px] text-token-muted">{[type.label, item.sourceLabel !== type.label && item.sourceLabel].filter(Boolean).join(' · ')}</div>
          <NotificationFacts item={item} />
          {!!item.attachments?.length && (
            <div className="mt-2 flex flex-wrap gap-2">
              {item.attachments.map((file, index) => {
                const name = ensureDownloadName(file.name, file.mimeType);
                return <Button key={index} size="sm" variant="ghost" onClick={() => { void download(file.url, name); }}><Download size={13} />{name}{file.sizeBytes > 0 && ` (${(file.sizeBytes / 1024).toFixed(1)} KB)`}</Button>;
              })}
            </div>
          )}
          <div className="mt-3 flex items-center gap-3">
            <Button size="sm" disabled={busyAll || Boolean(busyId)} onClick={() => onConfirm(item)}>标为已处理</Button>
            <span className="text-[12px] text-token-muted">{item.targetUserId ? '只更新通知状态，不代表故障已修复。' : '这是共享通知，标记后所有人都会看到已处理；不代表故障已修复。'}</span>
          </div>
        </div>
      )}
    </li>
  );
}

const SNOOZE = [
  { value: 'on', label: '出错时弹出提醒' },
  { value: '1', label: '1 小时内不弹' },
  { value: '4', label: '4 小时内不弹' },
  { value: 'today', label: '今天不弹' },
] as const;

/** 要动手的排在前面，其余的安静列在后面。每条一行，点开才看细节和标为已处理。 */
export function NotificationList({ tabs, items, loading, hasMore, snoozed, onSnooze, onConfirmAll, ...row }: {
  /** 通知 / 推送订阅的切换，和本列表的操作同一行 */
  tabs: ReactNode;
  items: AdminNotificationItem[];
  loading: boolean;
  hasMore: boolean;
  snoozed: boolean;
  /** 传毫秒数暂停弹出，传 0 恢复 */
  onSnooze: (ms: number) => void;
  onConfirmAll: () => void;
} & RowActions) {
  const urgent = items.filter(needsAttention);
  const rest = items.filter(item => !needsAttention(item));
  const snooze = (value: string) => {
    if (value === 'on') return onSnooze(0);
    if (value !== 'today') return onSnooze(Number(value) * 3_600_000);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    onSnooze(Math.max(60_000, end.getTime() - Date.now()));
  };
  return (
    <>
      <div className="toolbar-actions flex shrink-0 flex-wrap items-center gap-2">
        {tabs}
        <label className="ml-auto inline-flex items-center gap-2 text-[12px] text-token-muted">
          {snoozed && <BellOff size={14} aria-hidden />}
          <select className="toolbar-fill h-[34px] cursor-pointer px-3 text-[13px] text-token-secondary" aria-label="弹出提醒"
            value={snoozed ? 'paused' : 'on'} onChange={event => snooze(event.target.value)}>
            {snoozed && <option value="paused">已暂停弹出</option>}
            {SNOOZE.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <Button size="sm" disabled={items.length === 0 || row.busyAll || Boolean(row.busyId)} onClick={onConfirmAll}>全部标为已处理</Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pr-1" style={{ overscrollBehavior: 'contain' }}>
        {items.length === 0 && !loading && <EmptyState title="没有未处理的通知" description="出错或需要你处理的事会出现在这里。" />}
        {[{ title: '需要处理', list: urgent }, { title: '其他通知', list: rest }].filter(group => group.list.length > 0).map(group => (
          <section key={group.title} aria-label={group.title}>
            <h3 className="m-0 flex items-baseline gap-2 pb-1 pt-3 text-[13px] font-semibold text-token-primary">{group.title}<span className="text-[12px] font-normal tabular-nums text-token-muted">{group.list.length}</span></h3>
            <ul className="m-0 list-none p-0">{group.list.map(item => <NotificationRow key={item.id} item={item} {...row} />)}</ul>
          </section>
        ))}
        {hasMore && <p className="py-3 text-[12px] text-token-muted">只显示最近一批，处理后会继续补上。</p>}
      </div>
    </>
  );
}
