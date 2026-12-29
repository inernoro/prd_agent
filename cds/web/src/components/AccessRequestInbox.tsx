import { MotionLink as Link } from '@/components/layout/RouteMotion';
/*
 * AccessRequestInbox — 被动授权审批提醒(右下角)
 *
 * Agent 发起授权申请，用户在右下角核对范围后批准。
 *   - 有 pending 时默认直接展开首条申请,展示来源、范围和目的
 *   - 用户可主动稍后处理,只收起当前提醒,待审批申请仍留在信息中心
 *   - 卡片上直接提供「批准 / 拒绝」按钮,无需先点开一个小徽章
 *   - Dialog 负责查看全部 pending 和补充说明
 *   - 订阅 useCdsEvents.lastAccessRequestEvent → 自动刷新
 *   - 挂在 AppShell,任何页面可见
 *
 * 安全:操作员永远看不到授权密钥明文(批准后由发起方凭 pollToken 轮询取走一次)。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { KeyRound, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { apiRequest, ApiError } from '@/lib/api';
import { useApprovalWakeup } from '@/hooks/useApprovalWakeup';
import { createApprovalPollingGate } from '@/hooks/approvalPolling';
import { readDismissedReceipts, writeDismissedReceipt, receiptBelongsOnPage, receiptProjectId, RECEIPT_DISMISS_EVENT } from '@/lib/onboarding-receipts';

interface AccessRequest {
  id: string;
  kind?: 'project' | 'bootstrap';
  projectId: string;
  projectName?: string;
  agentName: string;
  purpose: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt?: string;
  creationReceiptEnabled?: boolean;
  receiptArchived?: boolean;
  deliveredAt?: string;
  requestedProject?: { name: string; repository?: string };
  targetBound?: boolean;
  designAccess?: 'read' | 'feedback' | 'publish';
  createdProject?: { id: string; name: string; createdAt: string };
}

interface AccessRequestsResponse {
  requests?: AccessRequest[];
  pendingCount?: number;
}

const designApprovalLabels = {
  read: '设计只读',
  feedback: '实施反馈',
  publish: '设计发布',
} as const;

function approveLabel(request: AccessRequest): string {
  if (request.kind === 'bootstrap') return '批准一次建项目';
  return request.designAccess ? `批准${designApprovalLabels[request.designAccess]}` : '批准项目访问';
}

function RequestTarget({ request }: { request: AccessRequest }): JSX.Element | null {
  if (request.designAccess) {
    return <p className="mt-2 text-xs text-muted-foreground">申请范围为当前项目的{designApprovalLabels[request.designAccess]}。</p>;
  }
  if (request.kind !== 'bootstrap') return null;
  return (
    <div className="mt-2 rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs leading-5 break-all">
      <p>申请目标：{request.requestedProject?.name || '未提供项目名称'}</p>
      <p>仓库：{request.requestedProject?.repository || '未提供仓库'}</p>
      <p className="mt-1 text-muted-foreground">{request.targetBound ? '授权仅限以上项目和仓库；目标变更会被拦截，建成后转为该项目权限。' : '历史申请未绑定目标；尚未批准的申请请让 Agent 更新技能后重新提交。'}</p>
    </div>
  );
}

export function AccessRequestInbox({
  onCountChange,
  placement: defaultPlacement = 'inline',
  inlineHost,
  queue = 'inbox',
}: {
  onCountChange?: (count: number) => void;
  placement?: 'inline' | 'floating';
  /** Move the same queue into the open information center, keeping busy and deferred state. */
  inlineHost?: HTMLElement | null;
  queue?: 'inbox' | 'all';
} = {}): JSX.Element | null {
  const placement = inlineHost ? 'inline' : defaultPlacement;
  const location = useLocation();
  const [pending, setPending] = useState<AccessRequest[]>([]);
  const [receipts, setReceipts] = useState<AccessRequest[]>([]);
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissedReceipts());
  // 只收起当前已看过的浮动提醒；申请仍待审批，并留在信息中心。
  const [deferredRequests, setDeferredRequests] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState('');
  const [refreshGate] = useState(() => createApprovalPollingGate<AccessRequestsResponse>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const syncDismissal = (event: Event): void => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id === 'string') setDismissed((previous) => [...new Set([...previous, id])].slice(-50));
    };
    window.addEventListener(RECEIPT_DISMISS_EVENT, syncDismissal);
    return () => window.removeEventListener(RECEIPT_DISMISS_EVENT, syncDismissal);
  }, []);

  const dismissReceipt = (id: string): void => {
    writeDismissedReceipt(id);
    setDismissed((previous) => [...new Set([...previous, id])].slice(-50));
    window.dispatchEvent(new CustomEvent(RECEIPT_DISMISS_EVENT, { detail: id }));
  };

  const refresh = useCallback(async (fresh = false) => {
    try {
      const read = (signal: AbortSignal) => apiRequest<AccessRequestsResponse>(
        queue === 'all' ? '/api/access-requests?queue=all' : '/api/access-requests', { signal });
      const result = await (fresh ? refreshGate.runFresh(read) : refreshGate.run(read));
      if (!mounted.current) return;
      setRefreshError('');
      if (result.kind === 'forbidden') { setPending([]); setReceipts([]); return; }
      const data = result.data;
      const requests = data.requests || [];
      setPending(requests.filter((r) => r.status === 'pending'));
      setReceipts(requests.filter((r) => r.kind === 'bootstrap' && r.status === 'approved' && r.creationReceiptEnabled
        && Date.now() - Date.parse(r.decidedAt || r.createdAt) < 24 * 60 * 60 * 1000)
        .sort((a, b) => (b.decidedAt || b.createdAt).localeCompare(a.decidedAt || a.createdAt)));
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) { setPending([]); setReceipts([]); }
      setRefreshError(error instanceof Error ? error.message : '请求失败，请稍后重试');
    }
  }, [refreshGate, queue]);

  useApprovalWakeup('access', refresh);

  const approve = useCallback(async (reqId: string) => {
    if (busy) return;
    setBusy(reqId);
    try {
      await apiRequest(`/api/access-requests/${encodeURIComponent(reqId)}/approve`, { method: 'POST' });
      await refresh(true);
    } finally {
      setBusy(null);
    }
  }, [busy, refresh]);

  const reject = useCallback(async (reqId: string) => {
    if (busy) return;
    setBusy(reqId);
    try {
      await apiRequest(`/api/access-requests/${encodeURIComponent(reqId)}/reject`, { method: 'POST', body: {} });
      setPending((prev) => prev.filter((r) => r.id !== reqId));
    } finally {
      setBusy(null);
    }
  }, [busy]);

  const count = pending.length;
  useEffect(() => {
    onCountChange?.(count);
  }, [count, onCountChange]);

  const pageProjectId = receiptProjectId(location);
  const receipt = receipts.find((item) => !dismissed.includes(item.id)
    && receiptBelongsOnPage(item, pageProjectId, placement));
  if (refreshError) {
    const errorNotice = (
      <section
        data-cds-notice-surface={placement === 'floating' ? '' : undefined}
        role="alert"
        className={placement === 'floating'
          ? 'fixed bottom-[5.25rem] right-5 z-[80] max-w-sm rounded-lg border border-destructive/30 bg-background p-3 text-sm shadow-lg'
          : 'rounded-lg border border-destructive/30 p-3 text-sm'}
      >
        <p>授权申请读取失败：{refreshError}</p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => void refresh()}>重试</Button>
      </section>
    );
    if (inlineHost) return createPortal(errorNotice, inlineHost);
    return placement === 'floating' ? createPortal(errorNotice, document.body) : errorNotice;
  }
  if (count === 0 && !receipt) return null;
  const primary = pending.find((item) => placement !== 'floating' || !deferredRequests.includes(item.id));
  if (!primary && !receipt) return null;
  const primaryBusy = primary && busy === primary.id;

  const receiptCard = receipt ? (
    <section className="rounded-xl border bg-[hsl(var(--surface-raised))] p-4 shadow-2xl" aria-live="polite" aria-label="首次接入进度">
      <div className="flex items-start gap-2">
        {receipt.createdProject ? <ShieldCheck className="h-5 w-5 shrink-0 text-ok" /> : <Loader2 className="h-5 w-5 shrink-0 animate-spin text-muted-foreground" />}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">{receipt.createdProject ? '项目已创建，授权已收敛' : receipt.deliveredAt ? 'Agent 已领取授权，等待创建结果' : '已批准，等待 Agent 领取授权'}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{receipt.agentName}</p>
          {receipt.createdProject ? <p className="mt-2 text-xs font-medium">回执所属项目：{receipt.createdProject.name}</p> : null}
          <RequestTarget request={receipt} />
          {receipt.createdProject ? (
            <>
              <p className="mt-2 text-xs">CDS 已确认创建“{receipt.createdProject.name}”，一次建项目权限已失效。</p>
              <Link className="mt-3 inline-flex min-h-10 items-center text-sm font-medium text-primary underline" to={`/branches/${encodeURIComponent(receipt.createdProject.id)}`}>进入已创建的项目</Link>
            </>
          ) : (
            <p className="mt-2 text-xs text-muted-foreground">创建成功后会在这里显示实际项目入口。若长时间未完成，请让 Agent 检查执行结果并继续，无需重复批准。</p>
          )}
          <Button variant="ghost" size="sm" className="mt-2" onClick={() => dismissReceipt(receipt.id)}>收起回执</Button>
        </div>
      </div>
    </section>
  ) : null;

  const primaryCard = primary ? (
    <section
      className="relative w-full overflow-hidden rounded-xl border border-warn/45 max-lg:[&_button]:min-h-[44px] max-lg:[&_button]:whitespace-normal max-lg:[&_button]:h-auto
                 bg-[hsl(var(--surface-raised))] shadow-2xl"
      role={placement === 'floating' ? 'alert' : 'region'}
      aria-live={placement === 'floating' ? 'assertive' : 'off'}
      aria-label={`${count} 个授权申请需要处理`}
    >
      <div className="absolute inset-y-0 left-0 w-1 bg-warn" aria-hidden />
      <div className="p-4 pl-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full
                          bg-warn-soft text-warn">
            <ShieldAlert className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-foreground">需要你的授权</h2>
              <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full
                               bg-warn px-2 text-xs font-bold text-black">
                {count}
              </span>
            </div>
            <p className="mt-1 text-sm leading-5 text-muted-foreground">
              <strong className="text-foreground">{primary.agentName || '未知 Agent'}</strong>
              {' '}申请
              {primary.kind === 'bootstrap' ? '创建一个新项目' : (
                <>访问项目 <code className="font-mono text-foreground">{primary.projectName || primary.projectId}</code></>
              )}
            </p>
            <RequestTarget request={primary} />
            {primary.purpose ? (
              <p className="mt-2 rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2
                            text-xs leading-5 text-foreground/85">
                {primary.purpose}
              </p>
            ) : null}
            <p className="mt-2 text-[0.6875rem] text-muted-foreground">
              {new Date(primary.createdAt).toLocaleString('zh-CN')}，授权内容只会交付给发起方一次
            </p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-10"
            onClick={() => { void reject(primary.id); }}
            disabled={primaryBusy}
          >
            {primaryBusy ? <Loader2 className="animate-spin" /> : null}
            拒绝
          </Button>
          <Button
            type="button"
            variant="default"
            className="min-h-10"
            onClick={() => { void approve(primary.id); }}
            disabled={primaryBusy || (primary.kind === 'bootstrap' && !primary.targetBound)}
          >
            {primaryBusy ? <Loader2 className="animate-spin" /> : <KeyRound />}
            {approveLabel(primary)}
          </Button>
        </div>
        {placement === 'floating' ? <Button
          type="button"
          variant="ghost"
          className="mt-2 min-h-10 w-full"
          onClick={() => setDeferredRequests((current) => [...new Set([...current, ...pending.map((item) => item.id)])])}
        >稍后在信息中心处理</Button> : null}
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-2 min-h-10 w-full rounded-md text-xs font-medium text-muted-foreground
                     transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
        >
          {count > 1 ? `查看全部 ${count} 条申请` : '查看申请详情'}
        </button>
      </div>
    </section>
  ) : receiptCard;

  const primarySurface = placement === 'floating' && typeof document !== 'undefined'
    ? createPortal((
      <div
        data-cds-notice-surface=""
        data-testid="cds-access-request-floating"
        className="pointer-events-auto fixed bottom-[5.25rem] right-5 z-[210] max-h-[calc(100dvh-6.5rem)]
                   w-[min(26.25rem,calc(100vw-2.5rem))] overflow-y-auto"
      >
        {primaryCard}
      </div>
    ), document.body)
    : primaryCard;

  return (
    <>
      {inlineHost ? createPortal(primarySurface, inlineHost) : primarySurface}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="max-w-3xl overflow-hidden"
          style={{ maxHeight: 'min(48.75rem, calc(100dvh - 2rem))' }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5" />
              需要你的明确授权
            </DialogTitle>
            <DialogDescription>
              外部 Agent 可以在没有预置密钥时发起申请。已有项目会签发该项目的授权；首次接入
              只签发一次性建项目权限，项目创建后自动失效。授权内容只交付给发起方一次，此处不显示。
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] overflow-y-auto space-y-3" style={{ minHeight: 0 }}>
            {pending.length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">没有待批准的授权申请</div>
            ) : (
              pending.map((item) => {
                const isBusy = busy === item.id;
                return (
                  <div key={item.id} className="cds-surface-sunken cds-hairline rounded-md p-3">
                    <div className="text-sm">
                      <div className="font-semibold text-foreground">{item.agentName || '未知 Agent'}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {item.kind === 'bootstrap' ? (
                          <span className="font-medium text-foreground">范围: 创建一个新项目</span>
                        ) : (
                          <>项目: <code className="font-mono">{item.projectId}</code></>
                        )}
                        {' · '}
                        {new Date(item.createdAt).toLocaleString('zh-CN')}
                      </div>
                      <RequestTarget request={item} />
                      {item.purpose ? (
                        <div className="mt-1 text-xs text-foreground/80">{item.purpose}</div>
                      ) : null}
                    </div>
                    <div className="mt-3 flex justify-end gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => reject(item.id)} disabled={isBusy}>
                        {isBusy ? <Loader2 className="animate-spin" /> : null}
                        拒绝
                      </Button>
                      <Button type="button" variant="default" size="sm" onClick={() => approve(item.id)} disabled={isBusy || (item.kind === 'bootstrap' && !item.targetBound)}>
                        {isBusy ? <Loader2 className="animate-spin" /> : null}
                        {approveLabel(item)}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
