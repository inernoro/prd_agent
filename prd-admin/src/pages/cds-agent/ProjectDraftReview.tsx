import { useEffect, useState } from 'react';
import { ProjectStudio } from './ProjectStudio';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { reviewProjectDraft, type ProjectDraft, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';

export function ProjectDraftReview({ session, onInsert }: { session: InfraAgentSessionView; onInsert?: (text: string) => void }) {
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [posting, setPosting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const ready = session.status === 'idle' && !!session.cdsSessionId && !session.activeTurnStartedAt;
  useEffect(() => {
    if (!ready) {
      setDraft(null);
      setOpen(false);
      setError('');
      return;
    }
    let ignore = false;
    void reviewProjectDraft(session.id).then(result => {
      if (ignore) return;
      if (result.success) {
        setDraft(result.data?.item ?? null);
        setError('');
      } else setError(result.error?.message || '读取草稿失败，请刷新重试。');
    }).catch(() => { if (!ignore) setError('暂时无法连接编程池，请刷新重试。'); });
    return () => { ignore = true; };
  }, [session.id, session.updatedAt, ready, refresh]);

  async function approve() {
    if (!draft || !ready || posting || error) return;
    setPosting(true);
    try {
      const result = await reviewProjectDraft(session.id, draft.revision);
      if (!result.success || !result.data?.item?.commit) {
        setError(result.error?.message || '还未确认提交结果，请刷新草稿。');
        return;
      }
      setDraft(result.data.item);
      setOpen(false);
    } catch {
      setError('暂时无法确认提交结果，请刷新草稿。');
    } finally {
      setPosting(false);
    }
  }

  const studio = onInsert && session.status === 'idle' && !session.activeTurnStartedAt
    ? <ProjectStudio session={session} draft={ready && !error ? draft : null} onInsert={onInsert} /> : null;
  if (!ready) return studio;
  const reload = <Button size="sm" disabled={posting} onClick={() => setRefresh(n => n + 1)}>刷新草稿</Button>;
  if (draft?.commit && !error) return <>
    {studio}
    <span className="text-xs text-token-secondary">已提交 {draft.commit.slice(0, 8)} · CDS 自动部署</span>
    {draft.warning && <span role="alert" className="text-xs">{draft.warning}</span>}
    {draft.previewUrl && <a className="text-sm underline" target="_blank" rel="noopener noreferrer" href={draft.previewUrl}>打开在线预览</a>}
    {draft.warning && reload}
  </>;
  if (!draft?.files.length) return <>{studio}{error && <div className="text-xs" role="alert">{error} {reload}</div>}</>;
  return <>
    {studio}
    <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>查看改动 · {draft.files.length} 个文件</Button>
    <span className="text-xs text-token-secondary">草稿已保存，审批前不会提交</span>
    <Dialog open={open} onOpenChange={value => { if (!posting) setOpen(value); }}
      title="核对本次改动"
      description={`${session.connectionId.startsWith('project-') ? '用你的 GitHub 账号' : ''}提交到 ${draft.branch} 后将自动触发分支预览。继续修改会保留草稿。`}
      content={<div className="max-h-[52dvh] space-y-3 overflow-y-auto">
        <p className="text-xs text-token-secondary">基于 {draft.base.slice(0, 8)} · {draft.files.length} 个文件</p>
        {draft.files.map(file => <section key={file.path} className="min-w-0">
          <h4 className="mb-1 break-all text-xs font-semibold">{file.path}</h4>
          <pre dir="ltr" className="overflow-x-auto rounded-lg border border-token-subtle p-3 text-xs leading-5">{file.diff.split('\n').map((line, i) =>
            <span key={i} className="block min-h-5" style={{ color: line.startsWith('+') ? 'var(--accent-fg-success)' : line.startsWith('-') ? 'var(--accent-fg-danger)' : undefined }}>{line}</span>)}</pre>
        </section>)}
      </div>}
      actions={<div className="flex w-full flex-wrap items-center justify-end gap-2">
        {error && <p role="alert" className="w-full text-sm">{error}</p>}
        <Button disabled={posting} onClick={() => setOpen(false)}>继续修改</Button>
        {error ? reload : <Button variant="primary" disabled={posting} onClick={() => void approve()}>
          {posting ? <><MapSpinner size={14} /> 正在提交</> : '批准并提交预览'}
        </Button>}
      </div>} />
  </>;
}
