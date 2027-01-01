import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { useAnchoredPosition } from '@/components/ui/anchored-popover';
/*
 * SiteNoticeInbox — 右上角「信息中心」（合并了两条主线，2026-07-30）：
 *
 * 1. **服务端账本数据源**（本分支，2026-07-29）：站内提醒来自 GET /api/notices。
 *    此前是 localStorage + window CustomEvent 的纯浏览器实现，服务端从没记过一条，
 *    发布失败 / 生产掉线在没人开着页面时彻底沉默。localStorage 现在连缓存都不做：
 *    账本是服务端权威，前端不做第二份归并（两份归并必然漂移）。
 * 2. **信息中心外壳**（main c26c017）：铃铛聚合授权审批 / 待定导入 / 系统更新 /
 *    提交收件四个子收件箱的计数，面板走 overlay dock + 浮动定位。
 *
 * 兼容层保留：BranchListPage 那四处 window.dispatchEvent('cds:notice:upsert')
 * 一行不用改——本组件把它从「写 localStorage」改成「乐观插入 + POST /api/notices」。
 *
 * 死链自动清理（main 211242d 的意图，落到新数据源上）：通知引用的项目已删除时
 * （GET /api/projects/:id 明确 404），改调服务端 dismiss 而不是删本地缓存——
 * 账本在服务端，本地删了下一次 refresh 又会回来。
 *
 * 两处如实告知（绝不假装通知过谁）：
 *   - 外发未配置时顶部显示「仅记录在 CDS 本地，未外发」；
 *   - 单条通知的外发失败原因原样展示。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, Database, ExternalLink, Rocket, Settings, ShieldAlert, TerminalSquare, Trash2, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { AccessRequestInbox } from '@/components/AccessRequestInbox';
import { CommitInbox } from '@/components/CommitInbox';
import { GlobalUpdateBadge } from '@/components/GlobalUpdateBadge';
import { PendingImportInbox } from '@/components/PendingImportInbox';
import { apiRequest, ApiError } from '@/lib/api';
import { shouldDismissOnEscape, shouldDismissOnPointerDown } from '@/lib/outside-dismiss';
import { useOverlayDock } from '@/lib/useOverlayDock';
import { useCdsEvents } from '@/hooks/useCdsEvents';
import { OPEN_APPROVAL_INBOX, type OperatorInbox } from '@/hooks/approvalPolling';
import { OperatorRecords, useOperatorReadState } from './OperatorRecords';
import type { DesignReviewNotice } from '../../../src/shared/design-workspace';

type NoticeLevel = 'info' | 'warning' | 'danger';

/** window 'cds:notice:upsert' 的载荷。tone 是历史字段名，与 level 等价。 */
export interface SiteNoticePayload {
  id: string;
  title: string;
  body: string;
  tone?: NoticeLevel;
  href?: string;
  actionLabel?: string;
  source?: string;
  projectId?: string;
  projectName?: string;
  projectSlug?: string;
}

/** 与后端 CdsNoticeRecord 对齐。 */
interface SiteNotice {
  id: string;
  dedupeKey: string;
  level: NoticeLevel;
  title: string;
  body: string;
  source?: string;
  projectId?: string;
  projectName?: string;
  projectSlug?: string;
  href?: string;
  actionLabel?: string;
  createdAt: string;
  updatedAt: string;
  occurrences: number;
  readAt?: string;
  dismissedAt?: string;
  outbound?: { status: 'sent' | 'skipped' | 'failed'; at: string; reason?: string; reference?: string };
}

interface NoticesResponse {
  notices: SiteNotice[];
  outbound: { configured: boolean; reason?: string };
}

type PreviewAccessNotices = { pending: number; approved: Array<{ id: string; project: string }> };
const emptyPreviewAccess: PreviewAccessNotices = { pending: 0, approved: [] };

// 每个私有来源单独超时、提交。慢的预览服务不应挡住账号审批或设计评审。
function usePrivateNotice<T>(identity: string | undefined, url: string, validate: (value: T) => boolean) {
  const [snapshot, setSnapshot] = useState<{ identity: string; data?: T }>();
  useEffect(() => {
    if (!identity) { setSnapshot(undefined); return; }
    let active = true;
    let request: AbortController | undefined;
    const refresh = async () => {
      if (request || document.hidden) return;
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      try {
        const data = await apiRequest<T>(url, { signal: controller.signal });
        if (active) setSnapshot({ identity, data: validate(data) ? data : undefined });
      } catch {
        if (active) setSnapshot({ identity });
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 10000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener(OPEN_APPROVAL_INBOX, refresh);
    return () => {
      active = false;
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(OPEN_APPROVAL_INBOX, refresh);
    };
  }, [identity, url, validate]);
  return identity && snapshot?.identity === identity ? snapshot : undefined;
}

function validPending(data: { pending: number }): boolean {
  return Number.isSafeInteger(data?.pending) && data.pending >= 0;
}
function validPreview(data: PreviewAccessNotices): boolean {
  return validPending(data) && Array.isArray(data.approved);
}
function validReviews(data: { notices: DesignReviewNotice[] }): boolean {
  return Array.isArray(data?.notices);
}

function levelClass(level: NoticeLevel = 'info'): string {
  // 语义色走 token，暗/亮双主题各自成立（禁暗色字面量 fallback）。
  if (level === 'danger') return 'border-[hsl(var(--destructive))]/35 bg-[hsl(var(--destructive))]/10 text-[hsl(var(--destructive))]';
  if (level === 'warning') return 'border-warn/35 bg-warn-soft text-warn';
  return 'border-info/35 bg-info-soft text-info';
}

function NoticeIcon({ source }: { source?: string }): JSX.Element {
  if (source === 'schema') return <Database className="h-4 w-4" />;
  if (source === 'env') return <TerminalSquare className="h-4 w-4" />;
  if (source === 'release' || source === 'drift') return <Rocket className="h-4 w-4" />;
  if (source === 'uptime' || source === 'system') return <ShieldAlert className="h-4 w-4" />;
  return <Settings className="h-4 w-4" />;
}

function noticeProjectLabel(notice: SiteNotice): string {
  return notice.projectName || notice.projectSlug || notice.projectId || '';
}

function outboundHint(notice: SiteNotice): string | null {
  if (!notice.outbound) return null;
  if (notice.outbound.status === 'failed') return `外发失败：${notice.outbound.reason || '原因未知'}`;
  if (notice.outbound.status === 'skipped') return notice.outbound.reason || '未外发，仅记录在 CDS 本地';
  return null;
}

/** 账本记录时刻；不是上游故障发生时刻，跨轮次也不重写首次记录。 */
export function NoticeRecordTimes({ createdAt, updatedAt }: Pick<SiteNotice, 'createdAt' | 'updatedAt'>): JSX.Element {
  const stamp = (label: string, value: string): JSX.Element => {
    const at = typeof value === 'string' ? Date.parse(value) : NaN;
    return <span>{label}：{Number.isFinite(at)
      ? <time dateTime={value} title={value}>{new Date(at).toLocaleString('zh-CN', { hour12: false })}</time>
      : '时间未记录'}</span>;
  };
  return <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[0.6875rem] leading-4 text-muted-foreground">
    {stamp('首次记录', createdAt)}
    {stamp('最近记录', updatedAt)}
  </div>;
}

export function SiteNoticeInbox({
  canReadAccessRequests = false, operatorPendingCount = 0, operatorInbox, operatorIdentity, onOpenOperatorRequests, includeOperations = true, previewAccessIdentity, designReviewIdentity, accountApprovalIdentity,
}: {
  canReadAccessRequests?: boolean;
  operatorPendingCount?: number;
  operatorInbox?: OperatorInbox;
  operatorIdentity?: string;
  onOpenOperatorRequests?: (id: string) => void;
  includeOperations?: boolean;
  previewAccessIdentity?: string;
  designReviewIdentity?: string;
  accountApprovalIdentity?: string;
} = {}): JSX.Element {
  const host = useOverlayDock('#cds-information-center-host');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [notices, setNotices] = useState<SiteNotice[]>([]);
  const preview = usePrivateNotice(previewAccessIdentity, '/api/auth/preview/notices', validPreview);
  const accounts = usePrivateNotice(accountApprovalIdentity, '/api/auth/account-actions/pending', validPending);
  const reviews = usePrivateNotice(designReviewIdentity, '/api/auth/design/notices', validReviews);
  const unavailable = [
    preview && !preview.data && '预览访问',
    accounts && !accounts.data && '账号审批',
    reviews && !reviews.data && '设计评审',
  ].filter(Boolean);
  const loading = (previewAccessIdentity && !preview) || (accountApprovalIdentity && !accounts) || (designReviewIdentity && !reviews);
  const [outbound, setOutbound] = useState<{ configured: boolean; reason?: string }>({ configured: true });
  const [open, setOpen] = useState(false);
  const [accessHost, setAccessHost] = useState<HTMLDivElement | null>(null);
  const [expandedNoticeIds, setExpandedNoticeIds] = useState<Set<string>>(() => new Set());
  const panelPosition = useAnchoredPosition({ open, anchorRef: triggerRef, panelRef, widthRem: 28, align: 'start', maxHeightRem: 48 });
  const [sourceCounts, setSourceCounts] = useState({
    access: 0,
    commit: 0,
    import: 0,
    update: 0,
  });
  const { lastNoticeEvent } = useCdsEvents(includeOperations);
  const noticeEventTs = lastNoticeEvent?.ts ?? null;

  const updateSourceCount = useCallback((source: keyof typeof sourceCounts, count: number): void => {
    setSourceCounts((current) => current[source] === count ? current : { ...current, [source]: count });
  }, []);
  useEffect(() => { if (!canReadAccessRequests) updateSourceCount('access', 0); }, [canReadAccessRequests, updateSourceCount]);
  const handleAccessCount = useCallback((count: number) => updateSourceCount('access', count), [updateSourceCount]);
  const handleCommitCount = useCallback((count: number) => updateSourceCount('commit', count), [updateSourceCount]);
  const handleImportCount = useCallback((count: number) => updateSourceCount('import', count), [updateSourceCount]);
  const handleUpdateCount = useCallback((count: number) => updateSourceCount('update', count), [updateSourceCount]);

  /*
   * 点外部 / Esc 关闭（2026-08-05 用户反馈「失焦之后这个窗口应该关闭」）。
   * 照 AppShell 的 UserAccountMenu 范式：同样是 portal 出去的浮层 + 独立 trigger，
   * 只能走 document 级监听 + 双 ref 排除，不能靠冒泡。
   *
   * 判据收在 shouldDismissOnPointerDown 里（含 [role="dialog"] 豁免）——面板内的
   * 授权/导入收件箱会把 Radix Dialog portal 到 body，不豁免的话在弹窗里一点就会把
   * 面板连同弹窗一起卸载。
   *
   * 刻意不监听 scroll：面板自己的列表区可滚（下面 overflow-y-auto），滚动关闭会误伤。
   */
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      if (!shouldDismissOnPointerDown({
        target: event.target,
        owned: [panelRef.current, triggerRef.current],
      })) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // 与 pointerdown 同一套豁免：焦点在面板内 portal 出去的弹窗里时，这次 Esc 属于
      // 那个弹窗，不能顺手把底下的面板也关了、还把焦点抢回铃铛。
      if (!shouldDismissOnEscape({ target: event.target, activeElement: document.activeElement })) return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const refresh = useCallback(async (): Promise<void> => {
    if (!includeOperations) return;
    try {
      const res = await apiRequest<NoticesResponse>('/api/notices');
      setNotices(Array.isArray(res?.notices) ? res.notices : []);
      if (res?.outbound) setOutbound(res.outbound);
    } catch {
      // 铃铛取不到账本不该炸掉整个 shell：保持上一次的展示，等下一次事件/打开时再拉。
    }
  }, [includeOperations]);

  useEffect(() => { void refresh(); }, [refresh]);

  // 服务端记了新通知 → 实时增量刷新（不轮询）。
  useEffect(() => {
    if (!noticeEventTs) return;
    void refresh();
  }, [noticeEventTs, refresh]);

  // 兼容层：BranchListPage 等页面仍用 window 事件报「环境变量缺失」这类前端侧发现的问题。
  // 乐观插入让铃铛立刻亮，同时 POST 到服务端账本落库（失败就靠下一次 refresh 纠正）。
  const pendingRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!includeOperations) return;
    const onUpsert = (event: Event): void => {
      const detail = (event as CustomEvent<SiteNoticePayload>).detail;
      if (!detail?.id || !detail.title) return;
      const level: NoticeLevel = detail.tone || 'info';
      const nowIso = new Date().toISOString();
      setNotices((current) => {
        const existing = current.find((item) => item.id === detail.id);
        if (existing?.dismissedAt) return current;
        const next: SiteNotice = {
          ...existing,
          id: detail.id,
          dedupeKey: existing?.dedupeKey || detail.id,
          level,
          title: detail.title,
          body: detail.body,
          source: detail.source,
          projectId: detail.projectId,
          projectName: detail.projectName,
          projectSlug: detail.projectSlug,
          href: detail.href,
          actionLabel: detail.actionLabel,
          createdAt: existing?.createdAt || nowIso,
          updatedAt: nowIso,
          occurrences: existing ? existing.occurrences + 1 : 1,
        };
        return [next, ...current.filter((item) => item.id !== detail.id)];
      });
      if (pendingRef.current.has(detail.id)) return;
      pendingRef.current.add(detail.id);
      void apiRequest('/api/notices', {
        method: 'POST',
        body: {
          id: detail.id,
          title: detail.title,
          body: detail.body,
          level,
          source: detail.source || 'ops',
          projectId: detail.projectId,
          projectName: detail.projectName,
          projectSlug: detail.projectSlug,
          href: detail.href,
          actionLabel: detail.actionLabel,
        },
      }).catch(() => { /* 落库失败不回滚乐观插入：下一次 refresh 会以服务端为准 */ })
        .finally(() => { pendingRef.current.delete(detail.id); });
    };
    window.addEventListener('cds:notice:upsert', onUpsert);
    return () => window.removeEventListener('cds:notice:upsert', onUpsert);
  }, [includeOperations]);

  const activeNotices = useMemo(() => includeOperations ? notices.filter((item) => !item.dismissedAt) : [], [includeOperations, notices]);
  const previewAccess = preview?.data ?? emptyPreviewAccess;
  const designReviews = reviews?.data?.notices ?? [];
  const accountPending = accounts?.data?.pending ?? 0;
  const operatorRead = useOperatorReadState(operatorIdentity, operatorInbox?.alerts);
  const unreadCount = activeNotices.filter((item) => !item.readAt).length;
  const informationCount = unreadCount
    + sourceCounts.access
    + sourceCounts.commit
    + sourceCounts.import
    + sourceCounts.update
    + previewAccess.pending
    + previewAccess.approved.length
    + designReviews.length
    + accountPending
    + operatorPendingCount;
  const alertLabel = operatorRead.unread ? `，${operatorRead.unread} 条运维异常未读` : '';

  const dismissNotice = useCallback((id: string): void => {
    const now = new Date().toISOString();
    setNotices((current) => current.map((item) => (
      item.id === id ? { ...item, readAt: item.readAt || now, dismissedAt: now } : item
    )));
    void apiRequest(`/api/notices/${encodeURIComponent(id)}/dismiss`, { method: 'POST' })
      .catch(() => { void refresh(); });
  }, [refresh]);

  // 陈旧通知清理（2026-07-21 的意图，迁移到服务端账本）：通知携带创建时刻的项目 id，
  // 项目删除/重建后旧通知的深链会落到 /settings/<旧id> 404。面板打开时对引用的项目
  // 逐个探活，确认 404（project_not_found）的通知改调服务端 dismiss——本地删除没用，
  // 账本在服务端，下一次 refresh 又会回来。网络错误/5xx 不动（可能是瞬时故障，不能误删）。
  // 每个项目 id 每次会话只探一次。
  const checkedProjectIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!open || !includeOperations) return;
    const idsToCheck = [...new Set(
      notices
        .filter((item) => !item.dismissedAt && item.projectId)
        .map((item) => item.projectId as string),
    )].filter((id) => !checkedProjectIdsRef.current.has(id));
    if (idsToCheck.length === 0) return;
    let cancelled = false;
    void Promise.all(idsToCheck.map(async (id) => {
      try {
        await apiRequest(`/api/projects/${encodeURIComponent(id)}`);
        checkedProjectIdsRef.current.add(id);
        return null;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          checkedProjectIdsRef.current.add(id);
          return id;
        }
        return null; // 瞬时错误不判死，下次打开重探
      }
    })).then((results) => {
      if (cancelled) return;
      const goneIds = new Set(results.filter((id): id is string => !!id));
      if (goneIds.size === 0) return;
      for (const notice of notices) {
        if (!notice.dismissedAt && notice.projectId && goneIds.has(notice.projectId)) {
          dismissNotice(notice.id);
        }
      }
    });
    return () => { cancelled = true; };
  }, [open, includeOperations, notices, dismissNotice]);

  const markAllRead = (): void => {
    const now = new Date().toISOString();
    const before = notices;
    setNotices(notices.map((item) => (item.dismissedAt || item.readAt ? item : { ...item, readAt: now })));
    void apiRequest('/api/notices/read-all', { method: 'POST' })
      .catch(() => { setNotices(before); });
  };

  // 单独获准处理项目授权的用户不一定有系统设置权限，其浮动收件箱也必须挂载。
  if (!host) return <></>;

  return createPortal((
    <>
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className={`cds-site-notice-trigger inline-flex h-9 w-9 max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:min-w-[var(--cds-touch-min,3.25rem)] items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground transition-colors hover:text-foreground ${informationCount > 0 || operatorRead.unread > 0 ? 'cds-site-notice-trigger--active' : ''}`}
          aria-label={`信息中心${informationCount ? `，${informationCount} 条待处理` : ''}${alertLabel}`}
          aria-expanded={open}
          title={`信息中心${informationCount ? ` · ${informationCount} 条待处理` : ''}${alertLabel}`}
          onClick={() => {
            const nextOpen = !open;
            if (nextOpen) {
              window.dispatchEvent(new Event(OPEN_APPROVAL_INBOX));
              void refresh();
              if (includeOperations) markAllRead();
            }
            setOpen(nextOpen);
          }}
        >
          <Bell className="h-5 w-5" />
          {operatorRead.unread > 0 && <span aria-hidden className="absolute -left-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-destructive" />}
          {informationCount > 0 ? (
            <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center font-mono text-[0.625rem] leading-4 text-primary-foreground">
              {informationCount > 99 ? '99+' : informationCount}
            </span>
          ) : null}
        </button>
      </div>

      {/* 同一笔申请只显示一份。打开信息中心时，把右下角的卡片移入面板。 */}
      {canReadAccessRequests ? <AccessRequestInbox placement="floating" onCountChange={handleAccessCount} inlineHost={accessHost} /> : null}

      {open ? createPortal((
        <div
          ref={panelRef}
          data-cds-notice-surface=""
          data-testid="cds-information-center-panel"
          className="fixed z-[220] flex flex-col overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] shadow-2xl"
          style={{ ...panelPosition, overflowY: 'hidden', overflowX: 'hidden' }}
        >
          <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-sm font-semibold">信息中心</div>
              {includeOperations && <div className="mt-0.5 truncate text-[0.6875rem] text-muted-foreground">系统动态、运维操作待授权与站内信</div>}
            </div>
            <button type="button" className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:min-w-[var(--cds-touch-min,3.25rem)] hover:bg-muted/30 hover:text-foreground" onClick={() => setOpen(false)} aria-label="关闭信息中心">
              <X className="h-4 w-4" />
            </button>
          </div>

          {includeOperations && !outbound.configured ? (
            <div className="border-b border-[hsl(var(--hairline))] bg-warn-soft px-3 py-2 text-[0.6875rem] leading-4 text-warn">
              {outbound.reason || '未配置外发凭据，通知仅记录在 CDS 本地'}
            </div>
          ) : null}

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3" style={{ overscrollBehavior: 'contain' }}>
            {operatorInbox && <OperatorRecords inbox={operatorInbox} read={operatorRead}
              onReview={id => { setOpen(false); onOpenOperatorRequests?.(id); }} />}
            {canReadAccessRequests ? <div ref={setAccessHost} className="empty:hidden" /> : null}
            {includeOperations && <>
              <PendingImportInbox onCountChange={handleImportCount} />
              <GlobalUpdateBadge onCountChange={handleUpdateCount} />
              <CommitInbox onCountChange={handleCommitCount} />
            </>}
            {accountPending > 0 && <Link to="/cds-settings?accountView=approvals#users" onClick={() => setOpen(false)}
              className="block rounded-md border border-warn/35 bg-warn-soft p-3 text-sm">
              <strong className="block font-medium">账号操作申请</strong>
              <span className="text-xs text-muted-foreground">{accountPending} 项待审批</span>
            </Link>}
            {previewAccess.pending > 0 && (
              <Link to="/preview-access" onClick={() => setOpen(false)}
                className="block rounded-md border border-warn/35 bg-warn-soft p-3 text-sm">
                <strong className="block font-medium">分支预览访问申请</strong>
                <span className="text-xs text-muted-foreground">{previewAccess.pending} 项待审批</span>
              </Link>
            )}
            {includeOperations && previewAccessIdentity && previewAccess.pending === 0 && <Link to="/preview-access"
              onClick={() => setOpen(false)} className="block rounded-md border p-3 text-sm">预览审批设置</Link>}
            {previewAccess.approved.map(item => (
              <Link key={item.id} to={`/preview-access?request=${encodeURIComponent(item.id)}`} onClick={() => setOpen(false)}
                className="flex items-start justify-between gap-3 rounded-md border p-3 text-sm">
                <span className="min-w-0"><strong className="block font-medium">预览访问已批准</strong>
                  <span className="break-words text-xs text-muted-foreground">{item.project}</span></span>
                <span className="shrink-0 text-primary">返回原预览</span>
              </Link>
            ))}
            {designReviews.map(item => (
              <Link key={`${item.projectId}/${item.id}`} to={`/design?${new URLSearchParams({ project: item.projectId,
                design: item.designId, version: String(item.version) })}`} onClick={() => setOpen(false)}
                className="flex items-start justify-between gap-3 rounded-md border p-3 text-sm">
                <span className="min-w-0"><strong className="block font-medium">{item.title} · V{item.version}</strong>
                  <span className="break-words text-xs text-muted-foreground">设计评审{item.occurrences > 1 ? ` · 合并 ${item.occurrences} 次更新` : ''}</span></span>
                <span className="shrink-0 text-primary">查看稿件</span>
              </Link>
            ))}

            {unavailable.length > 0 && <div role="status" className="text-xs text-warn">
              {unavailable.join('、')}提醒读取失败，稍后自动重试
            </div>}
            {loading && <ContentLoading label="正在读取更多提醒" variant="inline" />}
            {activeNotices.length === 0 && informationCount === 0 && !operatorInbox?.alerts.length && !operatorInbox?.grants?.length && !loading && !unavailable.length ? (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">暂无提醒</div>
            ) : activeNotices.length > 0 ? (
              <section className="overflow-hidden rounded-md border border-[hsl(var(--hairline))]">
                <div className="border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs font-semibold text-foreground">
                  站内提醒（服务端记录，关掉页面也不会漏）
                </div>
                {activeNotices.map((notice) => {
                  const bodyExpanded = expandedNoticeIds.has(notice.id);
                  const bodyCanExpand = notice.body.length > 180 || notice.body.includes('\n');
                  return (
                  <div key={notice.id} className="border-b border-[hsl(var(--hairline))] px-3 py-3 last:border-b-0">
                    <div className="flex items-start gap-3">
                      <span className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${levelClass(notice.level)}`}>
                        <NoticeIcon source={notice.source} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start gap-2">
                          <div className="min-w-0 flex-1 text-sm font-semibold leading-5">{notice.title}</div>
                          {notice.occurrences > 1 ? (
                            <span className="shrink-0 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.625rem] leading-4 text-muted-foreground">
                              {notice.occurrences} 次
                            </span>
                          ) : null}
                        </div>
                        {noticeProjectLabel(notice) ? (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.6875rem] leading-4 text-muted-foreground">
                            <span className="inline-flex max-w-full items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5">
                              <span className="shrink-0">项目</span>
                              <span className="truncate font-medium text-foreground">{noticeProjectLabel(notice)}</span>
                            </span>
                            {notice.projectSlug && notice.projectSlug !== noticeProjectLabel(notice) ? (
                              <span className="truncate font-mono text-[0.625rem]">{notice.projectSlug}</span>
                            ) : null}
                          </div>
                        ) : null}
                        <NoticeRecordTimes createdAt={notice.createdAt} updatedAt={notice.updatedAt} />
                        <div className={`mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground ${bodyExpanded ? '' : 'line-clamp-3'}`}>
                          {notice.body}
                        </div>
                        {bodyCanExpand ? (
                          <button
                            type="button"
                            className="mt-1 text-[0.6875rem] font-medium text-primary hover:underline"
                            aria-expanded={bodyExpanded}
                            onClick={() => setExpandedNoticeIds((current) => {
                              const next = new Set(current);
                              if (next.has(notice.id)) next.delete(notice.id);
                              else next.add(notice.id);
                              return next;
                            })}
                          >
                            {bodyExpanded ? '收起详情' : '展开详情'}
                          </button>
                        ) : null}
                        {outboundHint(notice) ? (
                          <div className="mt-1 text-[0.6875rem] leading-4 text-muted-foreground/80">{outboundHint(notice)}</div>
                        ) : null}
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {notice.href ? (
                            <a
                              href={notice.href}
                              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-primary/35 bg-primary/10 px-2 text-xs font-medium text-primary hover:bg-primary/15"
                            >
                              <ExternalLink className="h-3 w-3" />
                              {notice.actionLabel || '打开'}
                            </a>
                          ) : null}
                          <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] px-2 text-xs text-muted-foreground hover:bg-muted/30 hover:text-foreground"
                            onClick={() => dismissNotice(notice.id)}
                          >
                            <Trash2 className="h-3 w-3" />
                            不再提醒
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                  );
                })}
              </section>
            ) : null}
          </div>
        </div>
      ), document.body) : null}
    </>
  ), host);
}
