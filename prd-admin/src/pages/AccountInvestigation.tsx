import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';
import { investigateAccount, type InvestigationAnchor, type InvestigationReport } from '@/services/real/accountSafety';

export function AccountInvestigation({ anchor, openEvidence, reviewRestore }: {
  anchor?: InvestigationAnchor;
  openEvidence: (operationId: string) => void;
  reviewRestore: (id: string) => void;
}) {
  const [question, setQuestion] = useState('');
  const [report, setReport] = useState<InvestigationReport>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const canRestore = useAuthStore(s => hasEffectivePermission(s.permissions, 'users.restore', s.isRoot)
    && hasEffectivePermission(s.permissions, 'users.write', s.isRoot));

  const run = useCallback(async (request: InvestigationAnchor | { question: string }) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setReport(undefined);
    setError('');
    try {
      const response = await investigateAccount(request);
      if (response.success) setReport(response.data);
      else setError(response.error?.message || '证据暂时无法核对，请稍后重试。');
    } catch {
      setError('未取得调查结果，无法确认账号状态。请稍后重试。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, []);
  useEffect(() => { if (anchor) void run(anchor); }, [anchor, run]);

  return <div className="min-h-0 space-y-4 overflow-y-auto text-[13px] text-token-primary [overflow-wrap:anywhere]"
    style={{ maxHeight: 'min(64dvh, 640px)' }}>
    {!anchor && <form className="flex items-center gap-2" onSubmit={e => {
      e.preventDefault();
      if (question.trim()) void run({ question: question.trim() });
    }}>
      <input className="prd-field h-10 min-w-0 flex-1 px-3 text-sm" placeholder="谁不见了？输入完整名称或用户 ID"
        aria-label="账号调查问题" maxLength={128} autoComplete="off" disabled={busy} value={question}
        onChange={e => { setQuestion(e.target.value); setReport(undefined); setError(''); }} />
      <Button type="submit" size="sm" disabled={busy || !question.trim()}>开始调查</Button>
    </form>}
    {busy && <div className="flex items-center gap-2" role="status">
      <MapSpinner size={15} />正在核对账号、身份和送达记录，通常需要几秒钟
    </div>}
    {error && <p role="alert">{error}</p>}
    {report && <section className="space-y-3" aria-label="只读调查结果" aria-live="polite">
      <div><h3 className="text-base font-semibold">{report.summary}</h3>
        <div className="mt-1 text-token-secondary">目标 {report.targetId} · 未修改账号</div></div>
      <p><strong className="mr-2">恢复建议</strong>{report.advice}</p>
      <ol className="divide-y divide-[var(--border-subtle)]">
        {report.findings.map(({ title, detail, evidence }) => <li key={evidence.eventId} className="py-2">
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <strong>{title}</strong><time className="text-xs text-token-secondary" dateTime={evidence.at}>
              {new Date(evidence.at).toLocaleString()}</time>
          </div>
          <p>{detail}</p>
          <details className="text-xs text-token-secondary">
            <summary className="cursor-pointer py-1">核对证据</summary>
            <div>事件 {evidence.eventId}</div><div>请求 {evidence.requestId}</div>
            <div>操作 {evidence.operationId}</div><div>上游 {evidence.parentId || '请求起点'}</div>
            <div>发起人 {evidence.identity.actorId} · 执行身份 {evidence.identity.effectiveId}</div>
            <Button variant="ghost" size="xs" onClick={() => openEvidence(evidence.operationId)}>打开原始操作</Button>
          </details>
        </li>)}
      </ol>
      <div className="space-y-1 text-xs text-token-secondary">{report.limits.map(line => <p key={line}>{line}</p>)}</div>
      {canRestore && report.canReview &&
        <Button variant="secondary" size="sm" onClick={() => reviewRestore(report.targetId)}>核对并恢复</Button>}
    </section>}
  </div>;
}
