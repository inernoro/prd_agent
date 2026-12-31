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

import { useCallback, useEffect, useRef, useState, type DOMAttributes } from 'react';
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

import { taskSummary, type TaskView } from '../../../src/shared/task-access';

interface AccessRequest {
  task?: TaskView;
  id: string;
  kind?: 'project' | 'bootstrap';
  projectId: string;
  projectName?: string;
  agentName: string;
  deviceLabel?: string;
  principalId?: string;
  purpose: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  draftTask?: { boardId: string; title: string; topicKey: string; existing?: { title: string } };
  expiresAt?: string;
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

function taskCopy(task: TaskView) {
  const target = task.target;
  switch (target.kind) {
    case 'preview-logs': return {
      title: '允许查看这项服务的日志？', action: '允许查看日志', time: '30 分钟',
      fields: [['分支', task.label], ['服务', target.profileId]],
      scope: '只读当前容器最近 500 行脱敏日志。', excluded: '不能执行命令、重启或重新部署。服务切换后失效。',
    };
    case 'table-read': return {
      title: '允许临时查看这张表？', action: '允许只读查表', time: target.minutes + ' 分钟',
      fields: [['分支', task.label], ['实例', target.resourceId], ['数据库', target.database], ['表', target.table]],
      scope: '仅抽查这张预览表，每次最多 50 行。敏感字段会遮盖。', excluded: '不能写入、运行自定义 SQL 或获取连接密码。原读表授权到期即停止。',
    };
    case 'design-feedback': return {
      title: '允许给这版设计提反馈？', action: '允许提交反馈', time: '24 小时',
      fields: [['稿件', '《' + task.label + '》'], ['版本', target.designId + ' · V' + target.version]],
      scope: '可在这版稿件上新增或回复反馈，项目成员可见。', excluded: '不能改稿、发布、指派成员或关闭反馈。',
    };
  }
}

function approveLabel(request: AccessRequest): string {
  if (request.task) return taskCopy(request.task).action;
  if (request.draftTask) return '允许做这份草稿';
  if (request.kind === 'bootstrap') return '批准一次建项目';
  return request.designAccess ? `批准${designApprovalLabels[request.designAccess]}` : '批准项目访问';
}

// Refreshes can replace an entire request or its scope before the user releases
// the button. Keep identical reviews stable and remount *all* actions on change.
function reviewKey(r: AccessRequest): string {
  return JSON.stringify([r.id, r.status, r.kind, r.projectId, r.projectName, r.principalId, r.agentName, r.deviceLabel,
    r.purpose, r.task, r.draftTask, r.designAccess, r.targetBound, r.requestedProject, r.expiresAt]);
}

// A touch-generated click can land on a new DOM element after the original
// pointer target disappeared. Native keyboard and assistive clicks stay usable.
function useDecisionPress(): DOMAttributes<HTMLButtonElement> {
  const origin = useRef<HTMLButtonElement | null>(null);
  return {
    onPointerDownCapture: e => { origin.current = e.currentTarget; },
    onKeyDownCapture: e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.repeat) e.preventDefault();
      else origin.current = e.currentTarget;
    },
    onClickCapture: e => {
      const initial = origin.current;
      origin.current = null;
      if (initial ? initial !== e.currentTarget : e.detail > 0) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}

type Decision = 'approve' | 'reject' | 'revoke';

function decisionIssue(error: unknown, action: Decision) {
  const code = error instanceof ApiError ? (error.body as { error?: string } | null)?.error : undefined;
  switch (code) {
    case 'task_target_changed': return { blocked: true, text: '任务目标或原授权已变化，未批准。请核对新目标，再决定是否拒绝旧申请。' };
    case 'device_unavailable': return { blocked: true, text: '提交申请的设备连接已失效，未批准。请先核对设备和项目。' };
    case 'account-disabled': return { blocked: true, text: '账号已停用，未批准。请先核实账号状态。' };
    case 'project-access-revoked': return { blocked: true, text: '原项目权限已收回，未批准。请先核实原项目授权。' };
    case 'access-update-pending': return { text: '项目权限仍在更新，请稍后核对这笔申请。' };
    case 'already_decided': case 'task_unavailable': case 'request_not_found':
      return { blocked: true, text: '这笔申请已处理或已失效，请核对最新状态。' };
    case 'design_project_mirrored': return { blocked: true, text: '请在原 CDS 项目核对并批准设计权限。' };
    case 'design_key_revoked': return { blocked: true, text: '原设计凭据已收回，无法继续原授权。' };
  }
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
    return { text: '当前身份无法处理这笔申请，请核对登录账号和审批权限。' };
  }
  return { text: '暂未确认' + { approve: '批准', reject: '拒绝', revoke: '收回' }[action] + '结果，请核对这笔申请的最新状态。' };
}

function RequestOrigin({ request }: { request: AccessRequest }) {
  return (
    <p className="mt-1 text-[0.875rem] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {request.agentName || '未知 Agent'}
      {request.deviceLabel && <> · 设备（自报）<bdi>{request.deviceLabel}</bdi></>}
      <span className="block">申请 {request.id} · {new Date(request.createdAt).toLocaleString('zh-CN')}</span>
    </p>
  );
}

function RequestTarget({ request }: { request: AccessRequest }): JSX.Element | null {
  if (request.task) {
    const { fields, scope, time, excluded } = taskCopy(request.task);
    const cutoff = request.task.validUntil;
    const duration = '最长 ' + time + (cutoff ? '，不晚于 ' + new Date(cutoff).toLocaleString('zh-CN') : '');
    return <>
      <dl className="mt-3 space-y-2 rounded-lg bg-[hsl(var(--surface-sunken))] p-3 text-[1rem] leading-6 [overflow-wrap:anywhere]">
        {[['项目', request.projectName || request.projectId], ...fields, ['范围', scope],
          ['期限', duration + '，可随时在信息中心收回。']].map(([key, value]) =>
          <div className="grid grid-cols-[3rem_minmax(0,1fr)] gap-2" key={key}>
            <dt className="text-muted-foreground">{key}</dt><dd>{value}</dd>
          </div>)}
      </dl>
      <p className="mt-2 text-[0.875rem] leading-5 text-muted-foreground">{excluded}</p>
    </>;
  }
  const task = request.draftTask;
  if (task) {
    return <>
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-lg bg-[hsl(var(--surface-sunken))] p-3 text-[1rem] leading-6 [overflow-wrap:anywhere]">
        <dt className="text-muted-foreground">项目</dt><dd>{request.projectName || request.projectId}</dd>
        <dt className="text-muted-foreground">草稿</dt>
        <dd>{task.existing ? <>续改《{task.existing.title}》<span className="block text-xs text-muted-foreground">{task.boardId}</span></> : <>新建《{task.title}》</>}</dd>
        <dt className="text-muted-foreground">范围</dt><dd>只能查看和编辑这份草稿。项目成员和同仓联合项目可见。</dd>
        <dt className="text-muted-foreground">期限</dt><dd>任务结束即失效，最长 24 小时。可随时在信息中心收回。</dd>
      </dl>
      <p className="mt-2 text-[0.875rem] leading-5 text-muted-foreground">不含其他草稿、对外分享、正式发布、部署和环境变量。</p>
    </>;
  }
  if (request.designAccess) {
    return <p className="mt-2 text-xs text-muted-foreground">申请范围为当前项目的{designApprovalLabels[request.designAccess]}。</p>;
  }
  if (request.kind !== 'bootstrap') return <p className="mt-2 text-xs leading-5 text-muted-foreground">
    将授予整个项目的读写权限，包括查看项目环境变量。仅限本项目，不含 CDS 系统管理。
    {request.principalId ? '同一身份可在其他工作区恢复授权。' : '该申请未绑定个人身份。'}
  </p>;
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
  const [activeTasks, setActiveTasks] = useState<AccessRequest[]>([]);
  const [issues, setIssues] = useState<Map<string, ReturnType<typeof decisionIssue>>>(new Map());
  const [resultNote, setResultNote] = useState('');
  const press = useDecisionPress();
  const [pending, setPending] = useState<AccessRequest[]>([]);
  const [receipts, setReceipts] = useState<AccessRequest[]>([]);
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissedReceipts());
  // 只收起当前已看过的浮动提醒；申请仍待审批，并留在信息中心。
  const [deferredRequests, setDeferredRequests] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<{ key: string; action: Decision } | null>(null);
  const submitting = useRef(false);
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
      if (result.kind === 'forbidden') { setPending([]); setActiveTasks([]); setReceipts([]); setResultNote(''); return; }
      const data = result.data;
      const requests = data.requests || [];
      setActiveTasks(requests.filter(r => (r.task || r.draftTask) && r.status === 'approved' && Date.parse(r.expiresAt || '') > Date.now()));
      // Do not put a newly arrived request ahead of one already being read.
      setPending(previous => {
        const byId = new Map(requests.filter(r => r.status === 'pending').map(r => [r.id, r]));
        const ordered: AccessRequest[] = [];
        for (const { id } of previous) {
          const latest = byId.get(id);
          if (latest) ordered.push(latest);
          byId.delete(id);
        }
        return ordered.concat([...byId.values()]);
      });
      setReceipts(requests.filter((r) => r.kind === 'bootstrap' && r.status === 'approved' && r.creationReceiptEnabled
        && Date.now() - Date.parse(r.decidedAt || r.createdAt) < 24 * 60 * 60 * 1000)
        .sort((a, b) => (b.decidedAt || b.createdAt).localeCompare(a.decidedAt || a.createdAt)));
      return requests;
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) { setPending([]); setActiveTasks([]); setReceipts([]); setResultNote(''); }
      setRefreshError(error instanceof Error ? error.message : '请求失败，请稍后重试');
    }
  }, [refreshGate, queue]);

  const wake = useCallback(async (fresh?: boolean) => { await refresh(fresh); }, [refresh]);
  useApprovalWakeup('access', wake);

  const decide = async (id: string, action: Decision) => {
    const item = (action === 'revoke' ? activeTasks : pending).find(r => r.id === id);
    if (!item || submitting.current) return;
    const key = reviewKey(item);
    if (action === 'approve' && issues.get(key)?.blocked) return;
    submitting.current = true;
    setBusy({ key, action });
    setResultNote('');
    let issue: ReturnType<typeof decisionIssue> | undefined;
    try {
      const body = action !== 'approve' ? {}
        : item.task ? { taskKind: item.task.target.kind, taskId: item.id }
        : item.draftTask ? { draftBoardId: item.draftTask.boardId } : undefined;
      await apiRequest(`/api/access-requests/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });
      setIssues(previous => {
        const next = new Map(previous);
        next.delete(key);
        return next;
      });
    } catch (error) {
      const failure = decisionIssue(error, action);
      issue = failure;
      setIssues(previous => new Map(previous).set(key, failure));
    } finally {
      const latest = await refresh(true);
      if (issue && latest) {
        const current = latest.find(r => r.id === id);
        // A response can be lost after the server acted, or another reviewer
        // can finish first. Don't attach this result to the next card.
        if (!current || current.status !== item.status || reviewKey(current) !== key) {
          const state = current && { approved: '已批准', rejected: '已拒绝', expired: '已过期', cancelled: '已结束', pending: '已更新，仍待处理' }[current.status];
          setResultNote('申请 ' + id + (state ? ' 的最新状态为' + state + '。' : ' 已不在队列中，请核实处理结果。'));
        }
      }
      submitting.current = false;
      setBusy(null);
    }
  };
  const approve = (id: string) => decide(id, 'approve');
  const reject = (id: string) => decide(id, 'reject');
  const issueFor = (item: AccessRequest) => {
    const issue = issues.get(reviewKey(item));
    return issue && <p role="alert" className="mt-2 text-sm text-destructive">{issue.text}</p>;
  };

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
  const active = placement !== 'floating' && activeTasks.length > 0 ? (
    <section className="space-y-2 rounded-lg bg-[hsl(var(--surface-sunken))] p-3 text-sm" aria-label="生效中的任务授权">
      <h3 className="font-medium">生效中的任务授权</h3>
      {activeTasks.map(r => <div key={reviewKey(r)} data-request-id={r.id} className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p className="font-medium">{r.projectName || r.projectId} · {r.task ? taskSummary(r.task) : r.draftTask?.existing?.title || r.draftTask?.title}</p>
          {r.task?.target.kind === 'table-read' && <p>实例 {r.task.target.resourceId}</p>}
          {r.draftTask && <p>{r.draftTask.boardId}</p>}
          {r.purpose && <p className="mt-1">{r.purpose}</p>}
          <RequestOrigin request={r} />
          <p className="text-[0.875rem] text-muted-foreground">{new Date(r.expiresAt!).toLocaleString('zh-CN')} 到期</p>
          {issueFor(r)}
        </div>
        <Button {...press} className="cds-touch-target h-[2.125rem]" variant="outline" disabled={Boolean(busy)}
          aria-label={`收回授权 ${r.id}`} onClick={() => void decide(r.id, 'revoke')}>
          {busy?.key === reviewKey(r) ? '收回中' : '收回授权'}
        </Button>
      </div>)}
    </section>
  ) : null;
  const primary = pending.find(item => !deferredRequests.includes(reviewKey(item)))
    ?? (placement === 'inline' ? pending[0] : undefined);
  const primaryBusy = Boolean(busy);
  const primaryAction = primary && busy?.key === reviewKey(primary) ? busy.action : undefined;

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

  const fixedActions = placement === 'floating';
  const primaryCard = primary ? (
    <section
      key={reviewKey(primary)}
      data-request-id={primary.id}
      className="relative w-full overflow-hidden rounded-xl border border-warn/45
                 bg-[hsl(var(--surface-raised))] shadow-2xl"
      role={placement === 'floating' ? 'alert' : 'region'}
      aria-live={placement === 'floating' ? 'assertive' : 'off'}
      aria-label={`${count} 个授权申请需要处理`}
    >
      <div className="absolute inset-y-0 left-0 w-1 bg-warn" aria-hidden />
      <div className={fixedActions ? 'flex flex-col p-4 pl-5' : 'p-4 pl-5'}
        style={fixedActions ? { maxHeight: 'calc(100dvh - 6.75rem)' } : undefined}>
        <div className={fixedActions ? 'flex min-h-0 items-start gap-3 overflow-y-auto overscroll-contain' : 'flex items-start gap-3'}>
          <div className={(primary.task || primary.draftTask) ? 'hidden sm:flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warn-soft text-warn'
            : 'flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warn-soft text-warn'}>
            <ShieldAlert className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[1.175rem] font-semibold text-foreground">{primary.task ? taskCopy(primary.task).title : primary.draftTask ? '允许设计助手做这份草稿？' : '需要你的授权'}</h2>
              <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full
                               bg-warn px-2 text-xs font-bold text-black">
                {count}
              </span>
            </div>
            {(primary.task || primary.draftTask) ? <p className="mt-1 text-[0.975rem] leading-6 text-muted-foreground [overflow-wrap:anywhere]">
              {primary.purpose || '将方案保存到 CDS，方便项目成员查看和讨论。'}
            </p> : <p className="mt-1 text-[0.975rem] leading-6 text-muted-foreground [overflow-wrap:anywhere]">
              {primary.kind === 'bootstrap' ? '申请创建一个新项目' : (
                <>申请访问项目 <code className="font-mono text-foreground">{primary.projectName || primary.projectId}</code></>
              )}
            </p>}
            <RequestOrigin request={primary} />
            <RequestTarget request={primary} />
            {!primary.task && !primary.draftTask && primary.purpose ? (
              <p className="mt-2 rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2
                            text-xs leading-5 text-foreground/85">
                {primary.purpose}
              </p>
            ) : null}
          </div>
        </div>
        {issueFor(primary)}
        <div className="mt-4 grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-2">
          <Button
            {...press}
            type="button"
            variant="outline"
            className="cds-touch-target h-auto min-h-[2.125rem] whitespace-normal px-3 text-[0.975rem]"
            onClick={() => { void reject(primary.id); }}
            disabled={primaryBusy}
          >
            {primaryAction === 'reject' ? <Loader2 className="animate-spin" /> : null}
            拒绝
          </Button>
          {!issues.get(reviewKey(primary))?.blocked && <Button
            {...press}
            type="button"
            variant="default"
            className="cds-touch-target h-auto min-h-[2.125rem] whitespace-normal px-3 text-[0.975rem]"
            onClick={() => { void approve(primary.id); }}
            disabled={primaryBusy || (primary.kind === 'bootstrap' && !primary.targetBound)}
          >
            {primaryAction === 'approve' ? <Loader2 className="animate-spin" /> : <KeyRound />}
            {approveLabel(primary)}
          </Button>}
        </div>
        {placement === 'floating' ? <Button
          {...press}
          type="button"
          variant="ghost"
          className="cds-touch-target mt-3 h-[2.125rem] w-full shrink-0"
          disabled={primaryBusy}
          onClick={() => setDeferredRequests(current => [...current, reviewKey(primary)])}
        >{count > 1 ? '稍后处理这一笔' : '稍后在信息中心处理'}</Button> : null}
        {(!(primary.task || primary.draftTask) || count > 1) && <button
          type="button"
          onClick={() => setOpen(true)}
          className="cds-touch-target mt-3 h-[2.125rem] w-full shrink-0 rounded-md text-xs font-medium text-muted-foreground
                     transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
        >
          {count > 1 ? `查看全部 ${count} 条申请` : '查看申请详情'}
        </button>}
      </div>
    </section>
  ) : receiptCard;

  const result = resultNote && <div role="status" className="flex items-center gap-2 rounded-lg bg-background p-3 text-sm [overflow-wrap:anywhere]">
    <span className="min-w-0 flex-1">{resultNote}</span>
    <Button type="button" className="cds-touch-target h-[2.125rem]" variant="ghost" onClick={() => setResultNote('')}>收起</Button>
  </div>;
  const surface = <>{result}{primaryCard}</>;
  const primarySurface = (primaryCard || result) && placement === 'floating' && typeof document !== 'undefined'
    ? createPortal((
      <div
        data-cds-notice-surface=""
        data-testid="cds-access-request-floating"
        className="pointer-events-auto fixed bottom-[5.25rem] right-5 z-[210] max-h-[calc(100dvh-6.5rem)]
                   w-[min(26.25rem,calc(100vw-2.5rem))] overflow-y-auto"
      >
        {surface}
      </div>
    ), document.body)
    : surface;

  const content = <>{primarySurface}{active}</>;
  return (
    <>
      {inlineHost ? createPortal(content, inlineHost) : content}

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
              每次只处理所选的一笔，其他权限保持不变。临时任务可在信息中心单独收回。
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] overflow-y-auto space-y-3" style={{ minHeight: 0 }}>
            {result}
            {pending.length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">没有待批准的授权申请</div>
            ) : (
              pending.map((item) => {
                const isBusy = Boolean(busy);
                const key = reviewKey(item);
                const action = busy?.key === key ? busy.action : undefined;
                return (
                  <div key={key} data-request-id={item.id} className="cds-surface-sunken rounded-md p-3 [overflow-wrap:anywhere]">
                    <div className="text-sm">
                      <div className="font-semibold text-foreground">{item.task ? taskCopy(item.task).title
                        : item.kind === 'bootstrap' ? '申请创建一个新项目' : item.draftTask ? '申请编辑草稿'
                        : '申请访问项目 ' + (item.projectName || item.projectId)}</div>
                      <RequestOrigin request={item} />
                      {item.purpose && <p className="mt-1">{item.purpose}</p>}
                      <RequestTarget request={item} />
                      {issueFor(item)}
                    </div>
                    <div className="mt-3 flex flex-wrap justify-end gap-3 [&_button]:h-[2.125rem]">
                      <Button {...press} className="cds-touch-target" type="button" variant="outline" onClick={() => void reject(item.id)} disabled={isBusy}>
                        {action === 'reject' ? <Loader2 className="animate-spin" /> : null}
                        拒绝
                      </Button>
                      {!issues.get(key)?.blocked && <Button {...press} className="cds-touch-target" type="button" variant="default" onClick={() => void approve(item.id)} disabled={isBusy || (item.kind === 'bootstrap' && !item.targetBound)}>
                        {action === 'approve' ? <Loader2 className="animate-spin" /> : null}
                        {approveLabel(item)}
                      </Button>}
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
