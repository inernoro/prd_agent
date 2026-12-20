import { useEffect, useMemo, useRef, useState } from 'react';
import type { AdminNotificationItem } from '@/services/contracts/notifications';
import { needsAttention, notificationToastKey } from '@/lib/notificationPresentation';

type Options = {
  notifications: AdminNotificationItem[];
  dismissed: Set<string>;
  paused: boolean;
  snoozed: boolean;
  collapsed: boolean;
  onDismiss: (key: string) => void;
  onCollapsedChange: (collapsed: boolean) => void;
  viewer: string;
  claim: (request: { id: string; version: string }) => Promise<boolean>;
};

/** 自动收起只消费看过的当前项；其余保留在铃铛，避免逐条接力弹窗。 */
export function useNotificationToast({ notifications, dismissed, paused, snoozed, collapsed, onDismiss, onCollapsedChange, viewer, claim }: Options) {
  const observed = useRef(new Set<string>());
  const pendingWake = useRef(false);
  const [granted, setGranted] = useState('');
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  const candidate = useMemo(() => {
    // 保留本窗口已获准且仍可见的同一事件，轮询不能打断阅读或让其他窗口重复展示。
    const reading = granted && notifications.find(item =>
      item.toastClaimedVersion && needsAttention(item) && !dismissed.has(notificationToastKey(item))
      && JSON.stringify([viewer, item.id, item.toastClaimedVersion]) === granted);
    if (reading) return reading;
    const pending = notifications.filter(item => item.toastVersion && needsAttention(item) && !dismissed.has(notificationToastKey(item)));
    return pending.find(item => item.level === 'error') ?? pending[0];
  }, [notifications, dismissed, viewer, granted]);
  const id = candidate?.id;
  const version = candidate?.toastVersion ?? candidate?.toastClaimedVersion;
  const requestKey = JSON.stringify([viewer, id, version]);
  const attempt = useRef<{ key: string; result: Promise<boolean> }>();
  const current = visible && granted === requestKey ? candidate : undefined;
  const currentKey = current ? notificationToastKey(current) : undefined;

  useEffect(() => {
    for (const item of notifications) {
      if (!item.toastVersion || !needsAttention(item)) continue;
      const key = JSON.stringify([viewer, notificationToastKey(item)]);
      if (observed.current.has(key)) continue;
      observed.current.add(key);
      if (!dismissed.has(notificationToastKey(item))) pendingWake.current = true;
    }
    if (!snoozed && pendingWake.current) {
      pendingWake.current = false;
      onCollapsedChange(false);
    }
  }, [notifications, dismissed, snoozed, onCollapsedChange, viewer]);

  useEffect(() => {
    if (!viewer || !id || !version) {
      attempt.current = undefined;
      setGranted('');
      return;
    }
    if (granted === requestKey || !candidate?.toastVersion || !visible || paused || snoozed || collapsed) return;
    let cancelled = false;
    // 严格模式和重新渲染共享一次请求。权限变化、其他窗口先展示或请求失败都安静保留在铃铛。
    if (attempt.current?.key !== requestKey) {
      attempt.current = { key: requestKey, result: claim({ id, version }).catch(() => false) };
    }
    void attempt.current.result.then(ok => {
      if (!cancelled && ok) setGranted(requestKey);
    });
    return () => { cancelled = true; };
  }, [viewer, id, version, candidate?.toastVersion, paused, snoozed, collapsed, granted, requestKey, claim, visible]);

  useEffect(() => {
    if (!currentKey || paused || snoozed || collapsed) return;
    const timer = window.setTimeout(() => {
      onDismiss(currentKey);
      onCollapsedChange(true);
    }, 12000);
    return () => window.clearTimeout(timer);
  }, [currentKey, paused, snoozed, collapsed, onDismiss, onCollapsedChange]);

  return current;
}
