import { useState } from 'react';
import { OPEN_APPROVAL_INBOX, type OperatorAlert, type OperatorInbox } from '@/hooks/approvalPolling';
import { apiRequest } from '@/lib/api';

function readIds(key: string | undefined): string[] {
  if (!key) return [];
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(key) || '[]');
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(-20) : [];
  } catch { return []; }
}

/** Seen IDs belong to this tab and account. Errors are never counted as approvable requests. */
export function useOperatorReadState(identity?: string, alerts: OperatorAlert[] = []) {
  const key = identity ? 'cds:operator-seen:' + identity : undefined;
  const [seen, setSeen] = useState(() => readIds(key));
  const unread = alerts.filter(item => !seen.includes(item.id)).length;
  const mark = () => {
    const ids = alerts.map(item => item.id).slice(0, 20);
    setSeen(ids);
    if (key) try { sessionStorage.setItem(key, JSON.stringify(ids)); } catch { /* memory only */ }
  };
  return { seen, unread, mark };
}

const resultTitles: Record<OperatorAlert['reason'], string> = {
  database_engine_unsupported: '数据库类型不支持 · 未进入审批',
  preflight_failed: '预检未通过 · 未进入审批',
  unknown_operation: '操作不可用 · 未进入审批',
  expired: '审批已过期',
  execution_failed: '执行未成功',
};

function stamp(value: string): string {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '时间未记录';
}

export function OperatorRecords({ inbox, read, onReview }: {
  inbox: OperatorInbox; read: ReturnType<typeof useOperatorReadState>; onReview: (id: string) => void;
}) {
  const [revoking, setRevoking] = useState('');
  const [notice, setNotice] = useState('');
  async function revoke(id: string) {
    setRevoking(id);
    setNotice('');
    try {
      await apiRequest(`/api/cds-system/operator/grants/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
      setNotice('已撤销。下次执行需要重新申请，正在执行的操作不受影响。');
    } catch {
      setNotice('无法确认是否已撤销。请核对最新授权列表。');
    } finally {
      setRevoking('');
      window.dispatchEvent(new Event(OPEN_APPROVAL_INBOX));
    }
  }
  return <>
    {inbox.pending.length > 0 && <section aria-label="运维操作待授权" className="rounded-md bg-warn-soft p-3 text-sm">
      <h3 className="font-medium">运维操作待授权 · {inbox.pending.length}</h3>
      {inbox.pending.map(item => <button key={item.id} type="button"
        className="mt-2 flex w-full items-center justify-between gap-2 rounded-md py-1 text-left hover:bg-muted/50 max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:text-base"
        aria-label={`运维操作待授权 · ${item.opName} · ${item.id} · 查看请求`} onClick={() => onReview(item.id)}>
        <span className="min-w-0 break-words">{item.opName}
          {item.purpose && <span className="block break-all text-xs">申请原因　{item.purpose}</span>}
          <span className="block break-all text-xs text-muted-foreground">{stamp(item.requestedAt)} · {item.id}</span>
        </span>
        <span className="shrink-0 text-primary">查看请求</span>
      </button>)}
    </section>}
    {notice && <p role="status" className="text-xs">{notice}</p>}
    {!!inbox.grants?.length && <details className="rounded-md bg-muted/40 px-3 py-2 text-xs max-lg:text-[0.9375rem]">
      <summary className="cursor-pointer font-medium max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:py-3 max-lg:text-base">有效的运维授权 · {inbox.grants.length}</summary>
      {inbox.grants.map(grant => <div key={grant.id} className="mt-3 flex items-center justify-between gap-2">
        <div className="min-w-0 break-all">
          <p className="font-medium">{grant.opName}</p>
          {grant.purpose && <p>原申请原因　{grant.purpose}</p>}
          {grant.autoApprovals !== undefined && <p>已免确认 {grant.autoApprovals} 次</p>}
          <p className="text-muted-foreground">{grant.requestedBy || '历史授权'} · {grant.requestId || stamp(grant.approvedAt)}</p>
          <p className="text-muted-foreground">{new Date(grant.expiresAt).toLocaleString('zh-CN', { hour12: false })} 到期</p>
        </div>
        <button type="button" className="shrink-0 rounded px-2 py-2 text-destructive hover:bg-muted max-lg:min-h-[var(--cds-touch-min,3.25rem)]" disabled={!!revoking}
          aria-label={`撤销授权 · ${grant.opName} · ${grant.requestId || stamp(grant.approvedAt)}`}
          onClick={() => void revoke(grant.id)}>{revoking === grant.id ? '撤销中' : '撤销授权'}</button>
      </div>)}
    </details>}
    {inbox.alerts.length > 0 && <section aria-label="运维申请异常" className="rounded-md border border-[hsl(var(--hairline))] p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">运维申请异常 · 近 24 小时</h3>
        {read.unread > 0 && <button type="button" className="text-xs text-primary" onClick={read.mark}>
          {read.unread} 条标为已读
        </button>}
      </div>
      {inbox.alerts.map(item => <div key={item.id} className="mt-2 space-y-1 break-words border-t border-[hsl(var(--hairline))] pt-2">
        <strong className="font-medium text-destructive">
          {!read.seen.includes(item.id) && '未读 · '}{resultTitles[item.reason] || '操作异常'}
        </strong>
        <p>{[item.projectName, item.opName].filter(Boolean).join(' · ')}</p>
        <p className="text-xs text-muted-foreground">{item.message}</p>
        <p className="break-all text-xs text-muted-foreground">{stamp(item.eventAt)} · {item.id}</p>
      </div>)}
    </section>}
  </>;
}
