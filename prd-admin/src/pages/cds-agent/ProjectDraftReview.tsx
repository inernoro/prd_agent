import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ProjectStudio } from './ProjectStudio';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog as Dialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { recycleProject, reviewProjectDraft, type ProjectDraft, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';

export function ProjectDraftReview({ session, onInsert, busy, children }: {
  session: InfraAgentSessionView;
  onInsert?: (text: string) => void;
  busy?: boolean;
  children?: (state: { draft: ProjectDraft | null; actions: ReactNode; verified: boolean; pending: boolean; posting: boolean; refresh: () => void }) => ReactNode;
}) {
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [examined, setExamined] = useState('');
  const [loaded, setLoaded] = useState('');
  const [error, setError] = useState('');
  const [recycling, setRecycling] = useState('');
  const [restored, setRestored] = useState<{ revision: string; previous: string; current: string }>();
  const [recycleError, setRecycleError] = useState('');
  const submitting = useRef(false);
  const [posting, setPosting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const ready = !busy && session.status === 'idle' && !!session.cdsSessionId && !session.activeTurnStartedAt;
  const version = [session.id, session.updatedAt, refresh].join('/');
  const pending = ready && loaded !== version;
  const open = !!examined && ready && !pending && examined === draft?.revision;
  useEffect(() => {
    if (!ready) {
      setLoaded('');
      setExamined('');
      setRecycling('');
      setRecycleError('');
      setError('');
      return;
    }
    let ignore = false;
    void reviewProjectDraft(session.id).then(result => {
      if (ignore) return;
      if (result.success) {
        const item = result.data?.item ?? null;
        setDraft(prev => item?.commit && prev?.commit === item.commit && !item.files.length ? { ...item, files: prev.files } : item);
        setError('');
      } else {
        setDraft(null);
        setError(result.error?.message || '读取草稿失败，请刷新重试。');
      }
    }).catch(() => { if (!ignore) { setDraft(null); setError('暂时无法读取草稿，请刷新重试。'); } })
      .finally(() => { if (!ignore) setLoaded(version); });
    return () => { ignore = true; };
  }, [session.id, version, ready]);

  async function recycle() {
    if (!ready || !draft || draft.revision !== recycling || pending || error || submitting.current || !draft.canRecycle) return;
    submitting.current = true;
    setPosting(true);
    setRecycleError('');
    try {
      const result = await recycleProject(session.id, draft.revision);
      const item = result.success && result.data?.item;
      if (!item || item.revision !== draft.revision || !item.current || !item.previous || item.previous === item.current) {
        setRecycleError(result.error?.message || '尚未确认回收结果，请刷新后核对原草稿。');
        return;
      }
      setRestored(item);
    } catch {
      setRecycleError('回收结果尚未确认。请稍后核对，未确认前暂停提交。');
    } finally {
      submitting.current = false;
      setPosting(false);
      setRecycling('');
      setRefresh(n => n + 1);
    }
  }

  async function approve() {
    if (!draft || !open || submitting.current || error || draft.commit || draft.recovering) return;
    submitting.current = true;
    setPosting(true);
    try {
      const result = await reviewProjectDraft(session.id, draft.revision);
      if (!result.success || !result.data?.item?.commit) {
        setError(result.error?.message || '还未确认提交结果，请刷新草稿。');
        return;
      }
      setDraft({ ...result.data.item, files: draft.files });
      setExamined('');
    } catch {
      setError('暂时无法确认提交结果，请刷新草稿。');
    } finally {
      submitting.current = false;
      setPosting(false);
    }
  }

  const studio = onInsert && session.status === 'idle' && !session.activeTurnStartedAt
    ? <ProjectStudio session={session} draft={ready && !error ? draft : null} onInsert={onInsert} /> : null;
  function render(actions: ReactNode) {
    return children ? children({ draft, actions, pending, verified: ready && !pending && !error && !!draft && !draft.recovering && !posting, posting, refresh: () => setRefresh(n => n + 1) }) : actions;
  }
  if (!ready) return render(studio);
  if (pending) return render(<span role="status" className="inline-flex items-center gap-2 text-xs"><MapSpinner size={14} />正在核对草稿</span>);
  const reload = <Button size="sm" disabled={posting} onClick={() => { setExamined(''); setRefresh(n => n + 1); }}>刷新草稿</Button>;
  if (draft?.commit && !error) return render(<>
    {studio}
    <span className="text-xs text-token-secondary">已提交 {draft.commit.slice(0, 8)} · CDS 自动部署</span>
    {draft.warning && <span role="alert" className="text-xs">{draft.warning}</span>}
    {draft.previewUrl && <a className="text-sm underline" target="_blank" rel="noopener noreferrer" href={draft.previewUrl}>打开在线预览</a>}
    {draft.warning && reload}
  </>);
  if ((error && !open) || !draft?.files.length) return render(<>{studio}{error && <div className="text-xs" role="alert">{error} {reload}</div>}</>);
  return render(<>
    {studio}
    {recycleError && <span className="w-full text-xs" role="alert">{recycleError}</span>}
    {draft.recovering && !recycleError && <span className="text-xs">正在等待原草稿恢复，已暂停修改与提交</span>}
    {restored?.revision === draft.revision && !draft.recovering && <span role="status" title={restored.previous + ' → ' + restored.current}>
      容器已更换，未提交的草稿一致
    </span>}
    {draft.canRecycle && <Button variant="ghost" size="sm" disabled={posting} onClick={() => setRecycling(draft.revision)}>
      {draft.recovering ? '核对恢复结果' : '回收容器'}
    </Button>}
    {draft.recovering && !draft.canRecycle && reload}
    <Dialog open={!!recycling && recycling === draft.revision} maxWidth={440} onOpenChange={value => { if (!value && !posting) setRecycling(''); }}
      title={draft.recovering ? '核对原草稿' : '回收项目专用容器？'}
      description={draft.recovering ? '只核对上一次的回收结果，不会再次回收。' : '未提交的改动会保留在项目工作卷上。新容器启动后，将在这条对话核对草稿。期间暂时无法修改或提交。'}
      content={<p role="status" className="flex items-center gap-2 text-sm text-token-secondary">
        {posting ? <><MapSpinner size={16} />正在等待工作区并核对草稿，可能需要几分钟</> : <>{draft.files.length} 个文件 · 草稿 {draft.revision.slice(0, 8)}</>}
      </p>}
      actions={<div className="flex w-full justify-end gap-2">
        <Button disabled={posting} onClick={() => setRecycling('')}>取消</Button>
        <Button variant="primary" disabled={posting} onClick={() => void recycle()}>{draft.recovering ? '确认核对' : '保留草稿并回收'}</Button>
      </div>} />
    {!draft.recovering && <Button size="sm" variant="secondary" disabled={posting} onClick={() => setExamined(draft.revision)}>查看改动 · {draft.files.length} 个文件</Button>}
    {!children && <span className="text-xs text-token-secondary">草稿已保存，审批前不会提交</span>}
    <Dialog open={open} mobileHeight="full" maxWidth={860} onOpenChange={value => { if (!value && !posting) setExamined(''); }}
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
        <Button disabled={posting} onClick={() => setExamined('')}>继续修改</Button>
        {error ? reload : <Button variant="primary" disabled={posting} onClick={() => void approve()}>
          {posting ? <><MapSpinner size={14} /> 正在提交</> : '批准并提交预览'}
        </Button>}
      </div>} />
  </>);
}
