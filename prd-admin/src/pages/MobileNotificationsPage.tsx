import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  Paperclip,
} from 'lucide-react';
import { getAdminNotifications } from '@/services';
import type { AdminNotificationItem } from '@/services/contracts/notifications';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { getNotificationType, isEscalationNotification } from '@/lib/notificationTypeRegistry';
import { NotificationFacts } from '@/components/notifications/NotificationFacts';
import { useNotificationActions } from '@/components/notifications/useNotificationActions';
import type { GetAdminNotificationsResponse } from '@/services/contracts/notifications';
import { toast } from '@/lib/toast';
import '@/pages/mobile-home/mobile-home.css';

/** 移动端系统通知页：待确认的在上，已确认的在下。行的样式与手机首页共用。 */
export default function MobileNotificationsPage() {
  const [notifications, setNotifications] = useState<AdminNotificationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<GetAdminNotificationsResponse['summary']>();
  const [hasMore, setHasMore] = useState(false);

  const loadNotifications = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getAdminNotifications({ includeHandled: true });
      if (res.success) {
        setNotifications(res.data.items ?? []);
        setSummary(res.data.summary);
        setHasMore(Boolean(res.data.hasMore));
      } else toast.error('通知读取失败', res.error?.message ?? '请稍后刷新重试。');
    } catch { toast.error('通知读取失败', '请稍后刷新重试，已有列表已保留。'); }
    finally { setLoading(false); }
  }, []);
  const { openNotification, confirmNotifications, handlingId, handlingAll } = useNotificationActions({ refresh: loadNotifications });

  useEffect(() => { void loadNotifications(); }, [loadNotifications]);

  const sortByCreatedDesc = (a: AdminNotificationItem, b: AdminNotificationItem) => {
    const ta = new Date(a.createdAt).getTime() || 0;
    const tb = new Date(b.createdAt).getTime() || 0;
    return tb - ta;
  };

  // 用户要求：通知不再出现催办。兜底过滤已下线的催办/超时提醒残留。
  const visibleNotifications = useMemo(
    () => notifications.filter((n) => !isEscalationNotification(n)),
    [notifications],
  );

  const activeNotifications = useMemo(
    () => visibleNotifications.filter((n) => n.status === 'open').slice().sort(sortByCreatedDesc),
    [visibleNotifications],
  );

  const handledNotifications = useMemo(
    () => visibleNotifications.filter((n) => n.status === 'handled').slice().sort(sortByCreatedDesc),
    [visibleNotifications],
  );

  const busy = handlingAll || Boolean(handlingId);

  return (
    <div className="mobile-home no-scrollbar">
      <div className="mh-section !mb-4">
        <div className="mh-heading !mb-1">
          <h2>{loading && notifications.length === 0 ? '正在读取通知…' : `${activeNotifications.length} 条待确认`}</h2>
          {activeNotifications.length > 0 && (
            <button type="button" className="mobile-tap-target !text-token-primary font-medium" onClick={() => void confirmNotifications(activeNotifications, true)} disabled={busy}>
              确认当前 {activeNotifications.length} 条
            </button>
          )}
        </div>
        <p className="mh-note !mt-0 !text-[13px] !leading-5">
          {summary && <>{summary.independentIncidentCount} 个已识别独立故障，{summary.unclassifiedCount} 条未分类。</>}
          {hasMore && '只显示最近一批。'}
          确认只是标记看过，不代表故障已修复；共享通知对所有人生效。
          <button type="button" className="mobile-tap-target" disabled={loading} onClick={() => void loadNotifications()}>刷新</button>
        </p>
      </div>

      {activeNotifications.length > 0 && (
        <div className="mh-section space-y-2">
          {activeNotifications.map((item) => {
            const variant = getNotificationType(item);
            const TypeIcon = variant.icon;
            return (
              <div key={item.id} className="mh-block flex gap-3 p-4" style={{ cursor: item.actionUrl ? 'pointer' : undefined }}
                onClick={item.actionUrl ? () => void openNotification(item) : undefined}>
                {/* 颜色只留在这个图标上，说明是哪一类 */}
                <TypeIcon size={18} className="mt-0.5 shrink-0" style={{ color: variant.fg }} aria-label={variant.label} />
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-semibold leading-[21px]">{item.title}</div>
                  {item.message && <div className="mt-1 text-[14px] leading-[21px] text-token-secondary">{item.message}</div>}
                  {item.attachments && item.attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {item.attachments.map((att, idx) => (
                        <a key={idx} href={att.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-token-nested px-2 text-[12px] text-token-secondary">
                          <Paperclip size={12} /><span className="max-w-[160px] truncate">{att.name}</span>
                        </a>
                      ))}
                    </div>
                  )}
                  <NotificationFacts item={item} />
                  <div className="mobile-tap-row -mb-2 mt-1 flex items-center justify-between gap-2">
                    {item.actionUrl ? (
                      <button type="button" className="min-h-10 text-[14px] font-semibold" onClick={(event) => { event.stopPropagation(); void openNotification(item); }} disabled={busy}>
                        {item.actionLabel || '查看对应对象'}
                      </button>
                    ) : <span />}
                    <button type="button" className="inline-flex min-h-10 items-center gap-1 text-[14px] text-token-muted" disabled={busy}
                      onClick={(e) => { e.stopPropagation(); void confirmNotifications([item], false); }}
                      aria-label={`确认通知：${item.title}`}>
                      {handlingId === item.id || handlingAll ? <MapSpinner size={14} /> : <CheckCircle2 size={15} />}确认
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!loading && activeNotifications.length === 0 && handledNotifications.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-token-muted">
          <Bell size={32} />
          <div className="text-[14px]">暂无通知</div>
        </div>
      )}

      {handledNotifications.length > 0 && (
        <section className="mh-section" aria-label="已确认">
          <div className="mh-heading"><h2>已确认</h2></div>
          {handledNotifications.slice(0, 20).map((item) => (
            <div key={item.id} className="py-3">
              <div className="break-words text-[14px] font-medium">{item.title}</div>
              {item.message && <div className="mt-0.5 line-clamp-1 text-[13px] text-token-muted">{item.message}</div>}
              <NotificationFacts item={item} />
              <div className="mt-1 flex items-center justify-between gap-3 text-[12px] text-token-muted">
                <span>{item.handledAt ? `确认于 ${new Date(item.handledAt).toLocaleString('zh-CN')}` : '已确认通知'}</span>
                {item.actionUrl && <button type="button" className="mobile-tap-target min-h-8 shrink-0 font-semibold text-token-primary" onClick={() => void openNotification(item)}>{item.actionLabel || '查看对应对象'}</button>}
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
