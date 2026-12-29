import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ProjectStudio } from './ProjectStudio';
import { ProjectPreviewLink } from './ProjectPreviewLink';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog as Dialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { checkProjectRecovery, downloadProjectDraft, openProjectDraft, recycleProject, reviewProjectDraft, syncProjectDraftBase, type ProjectDraft, type ProjectRecovery, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { saveBlobAsFile } from '@/components/web-hosting/sourceDownload';
import { canInspectFailedDraft } from './cloudProject';
import { ok } from '@/types/api';

// 仅展示服务端核准的完整公开入口，不用分支地址拼接，也不主动请求。
function workspaceWakeUrl(value?: string | null) {
  if (!value || !/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}\/healthz$/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.href === value && url.hostname.split('.').every(label => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'))) return value;
  } catch { /* 地址异常时仍可手动重连。 */ }
}

export function ProjectDraftReview({ session, openingDraft, onInsert, onReadBlocked, busy, children }: {
  session: InfraAgentSessionView;
  openingDraft?: ProjectDraft;
  onInsert?: (text: string) => void;
  onReadBlocked?: (sessionId: string | null) => void;
  busy?: boolean;
  children?: (state: { draft: ProjectDraft | null; actions: ReactNode; verified: boolean; pending: boolean; posting: boolean; retryBlocked: boolean; readBlocked: boolean; refresh: () => void }) => ReactNode;
}) {
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [examined, setExamined] = useState('');
  const [loaded, setLoaded] = useState('');
  const [error, setError] = useState('');
  const [recycling, setRecycling] = useState('');
  const [restored, setRestored] = useState<{ revision: string; previous: string; current: string }>();
  const [recycleError, setRecycleError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [syncResult, setSyncResult] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [fileError, setFileError] = useState('');
  const editing = useRef('');
  const reviewGeneration = useRef(0);
  const submitting = useRef(false);
  const [operation, setOperation] = useState<'recycle' | 'approve' | 'sync'>();
  const posting = !!operation;
  const [refresh, setRefresh] = useState(0);
  const [paused, setPaused] = useState(false);
  const failed = session.status === 'failed';
  const inspectFailed = canInspectFailedDraft(session);
  const ready = !busy && !!session.cdsSessionId && !session.activeTurnStartedAt && (session.status === 'idle' || inspectFailed);
  // 重连成功与修改成功是两件事。新消息尚未完成时，不能批准失败轮留下的文件。
  const readBlocked = !!draft?.workspaceUnavailable || (!draft && !!error);
  const savedOnly = !!draft?.fromCheckpoint;
  const readOnly = savedOnly || readBlocked || failed || draft?.executionStatus === 'failed' || draft?.executionStatus === 'running';
  const version = [session.id, session.cdsSessionId, session.status, session.updatedAt, refresh].join('/');
  const firstCopy = !refresh && openingDraft?.fromCheckpoint && openingDraft.branch === session.gitRef ? openingDraft : undefined;
  const pending = ready && loaded !== version;
  const open = !!examined && ready && !pending && examined === draft?.revision;
  const canSync = !readBlocked && !savedOnly && draft?.canSyncBase === true && !draft.recovering && !draft.commit
    && draft.executionStatus !== 'running' && !session.isArchived && !session.manualTakeoverEnabled;
  useEffect(() => {
    onReadBlocked?.(pending || readBlocked || savedOnly ? session.id : null);
  }, [onReadBlocked, pending, readBlocked, savedOnly, session.id]);
  useEffect(() => {
    reviewGeneration.current++;
    setFileError('');
    setSyncResult('');
    setExamined('');
    setRecycling('');
    if (!ready) {
      if (session.activeTurnStartedAt || session.status === 'running') editing.current = session.id;
      setLoaded('');
      setRecycleError('');
      setError('');
      return;
    }
    let ignore = false;
    // 未送达的单次授权可能在工作区保留 180 秒。只串行读取草稿，不启动会话或重发消息。
    let timer: number | undefined;
    let checks = 0;
    const preferSaved = !refresh && !inspectFailed && editing.current !== session.id && session.connectionId.startsWith('project-');
    const readDraft = !preferSaved ? reviewProjectDraft
      : firstCopy ? () => Promise.resolve(ok({ item: firstCopy })) : openProjectDraft;
    const read = () => readDraft(session.id).then(result => {
      if (ignore) return;
      if (result.success) {
        const item = result.data?.item ?? null;
        setError('');
        if (item?.fromCheckpoint) {
          if (!item.savedAt || !item.revision || !item.files?.length || item.commit) {
            setDraft(null);
            setError('暂时无法核实已保存的文件，请刷新草稿。');
            return;
          }
          // 云端副本只能查看和下载。恢复期间沿用原核验轮询，不能凭快照发起新的回收。
          setDraft({
            fromCheckpoint: true, savedAt: item.savedAt, branch: item.branch, base: item.base,
            revision: item.revision, files: item.files, warning: item.warning,
            workspaceUnavailable: item.workspaceUnavailable, recovering: item.recovering,
            canRecycle: !!item.recovering && item.canRecycle,
          });
          return;
        }
        if (item?.workspaceUnavailable) {
          // 离线只展示本次核准的已提交页面，不沿用草稿、执行权限或自动核对预览的设置。
          setDraft({
            workspaceUnavailable: true, wakeUrl: workspaceWakeUrl(item.wakeUrl),
            branch: item.branch, base: '', revision: '', files: [],
            commit: item.commit, approvedPages: item.commit ? item.approvedPages : null,
          });
          return;
        }
        setDraft(prev => item && prev && !prev.workspaceUnavailable && prev.revision === item.revision && !item.files.length
          && (item.recovering || (item.commit && prev.commit === item.commit))
          ? { ...item, files: prev.files } : item);
        if (inspectFailed && item?.executionStatus === 'running') {
          setPaused(checks >= 20);
          if (checks < 20) {
            checks++;
            timer = window.setTimeout(read, 10_000);
          }
        }
      } else {
        setDraft(null);
        setError(result.error?.code === 'project_draft_forbidden'
          ? '项目授权已变更，请核对原项目连接后刷新。'
          : toUserReadableErrorMessage(result.error, { fallbackMessage: '读取草稿失败', recoveryMessage: '请刷新重试。' }));
      }
    }).catch(() => { if (!ignore) { setDraft(null); setError('暂时无法读取草稿，请刷新重试。'); } })
      .finally(() => { if (!ignore) setLoaded(version); });
    void read();
    return () => { ignore = true; window.clearTimeout(timer); };
  }, [session.id, session.connectionId, session.activeTurnStartedAt, session.status, version, ready, refresh, inspectFailed, firstCopy]);

  // 旧服务只返回回收回执，仍按原路径重读。只读核对框不能在恢复后直接变为审批框。
  const acceptRecovery = useCallback((receipt: NonNullable<ProjectRecovery['item']>) => {
    const { current, previous, revision, draft: live } = receipt;
    setExamined('');
    setRestored({ current, previous, revision });
    setRecycleError('');
    if (!live || live.revision !== revision || live.branch !== session.gitRef || live.container !== current
      || !live.volumeMounted || live.executionStatus !== 'completed' || !live.savedAt || !live.files?.length
      || live.workspaceUnavailable || live.fromCheckpoint || live.commit || live.recovering || live.canRecycle) return false;
    setDraft(live);
    return true;
  }, [session.gitRef]);

  // 长时间排队不等于回收失败。恢复页面后也只核对同一份草稿，不重发回收或审批。
  const recoveryRevision = ready && !pending && !posting && (!readOnly || savedOnly && !failed && !readBlocked)
    && !error && draft?.recovering && draft.canRecycle
    ? draft.revision : null;
  useEffect(() => {
    if (!recoveryRevision) { setWaiting(false); return; }
    const controller = new AbortController();
    const started = Date.now();
    const deadline = started + 22 * 60_000;
    let timer: number | undefined;
    setWaiting(true);
    const check = async () => {
      const result = await checkProjectRecovery(session.id, recoveryRevision, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      const item = result?.success ? result.data.item : null;
      if (item?.revision === recoveryRevision && item.current && item.previous && item.previous !== item.current) {
        if (!acceptRecovery(item)) setRefresh(n => n + 1);
        return;
      }
      const code = result?.error?.code?.toLowerCase();
      if (code === 'project_recycle_not_replaced' || code === 'project_recycle_queue_timeout' || code === 'project_recycle_absent') {
        setRecycleError(toUserReadableErrorMessage(result?.error, { fallbackMessage: '回收未完成', recoveryMessage: '请刷新原对话查看草稿。' }));
        setRefresh(n => n + 1);
        return;
      }
      if ((result?.data?.pending || !result || code === 'project_recycle_unconfirmed' || code === 'network_error' || code === 'timeout')
        && Date.now() < deadline) {
        // 首分钟保持串行短轮询，避免容器刚就绪就等满 15 秒。长队列或网络失败时退避。
        const fast = result?.data?.pending && Date.now() - started < 60_000;
        timer = window.setTimeout(check, fast ? 4000 : 15000);
        return;
      }
      setWaiting(false);
      setRecycleError('尚未确认原草稿已恢复，修改与提交已暂停。请稍后核对恢复结果。');
    };
    timer = window.setTimeout(check, 4000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [session.id, recoveryRevision, acceptRecovery]);

  async function recycle() {
    if (readOnly || !ready || !draft || draft.revision !== recycling || pending || error || submitting.current || !draft.canRecycle) return;
    submitting.current = true;
    setOperation('recycle');
    setRecycleError('');
    let accepted = false;
    const generation = reviewGeneration.current;
    try {
      const result = draft.recovering
        ? await checkProjectRecovery(session.id, draft.revision)
        : await recycleProject(session.id, draft.revision);
      if (result.data?.pending || generation !== reviewGeneration.current) return;
      const item = result.success && result.data?.item;
      if (!item || item.revision !== draft.revision || !item.current || !item.previous || item.previous === item.current) {
        setRecycleError(!result.success && result.error.code.toLowerCase().startsWith('project_')
          && result.error.code !== 'project_draft_conflict'
          ? toUserReadableErrorMessage(result.error, { fallbackMessage: '尚未确认回收结果', recoveryMessage: '请刷新后核对原草稿。' })
          : '尚未确认回收结果。请稍后核对原草稿，确认前暂停修改和提交。');
        return;
      }
      accepted = acceptRecovery(item);
    } catch {
      setRecycleError('回收结果尚未确认。请稍后核对，未确认前暂停提交。');
    } finally {
      submitting.current = false;
      setOperation(undefined);
      setRecycling('');
      if (!accepted && generation === reviewGeneration.current) setRefresh(n => n + 1);
    }
  }

  async function syncBase() {
    if (!open || !canSync || !draft || submitting.current || error || recycling) return;
    const generation = reviewGeneration.current;
    submitting.current = true;
    setOperation('sync');
    setSyncResult('');
    const unconfirmed = '尚未确认分支同步结果。草稿未提交，请刷新草稿再核对。';
    try {
      const result = await syncProjectDraftBase(session.id, draft.revision);
      if (generation !== reviewGeneration.current) return;
      if (!result.success) {
        const messages: Record<string, string> = {
          project_draft_conflict: '分支和草稿的版本有冲突。请刷新草稿，检查分支是否改动了同一文件。',
          project_draft_forbidden: '项目授权已变更，请核对原项目连接后刷新草稿。',
          project_branch_unavailable: '暂时无法读取远端分支。请稍后刷新草稿，再同步分支。',
          project_draft_sync_unconfirmed: unconfirmed,
        };
        setError(messages[result.error.code] || toUserReadableErrorMessage(result.error, {
          fallbackMessage: '尚未确认分支同步结果', recoveryMessage: '请刷新草稿再核对。',
        }));
        return;
      }
      const item = result.data.item;
      // 基线变了，旧核对凭据必须失效。同步也不能把未成功的修改变成可批准的版本。
      if (!item?.base || !item.revision || item.branch !== draft.branch || item.commit || !item.files?.length
        || (item.base !== draft.base && item.revision === draft.revision)
        || item.executionStatus !== draft.executionStatus || item.recovering) {
        setError(unconfirmed);
        return;
      }
      setDraft(item);
      setExamined('');
      setSyncResult((item.base === draft.base ? '分支已是最新版本 ' : '已同步到分支版本 ')
        + item.base.slice(0, 8) + '。草稿未提交，请重新查看改动。');
    } catch {
      if (generation === reviewGeneration.current) setError(unconfirmed);
    } finally {
      submitting.current = false;
      setOperation(undefined);
    }
  }

  async function downloadFiles() {
    if (downloading || !open || !draft?.savedAt || posting) return;
    const generation = reviewGeneration.current;
    setDownloading(true);
    setFileError('');
    try {
      const { blob, fileName } = await downloadProjectDraft(session.id, draft.revision);
      if (generation === reviewGeneration.current) saveBlobAsFile(blob, fileName);
    } catch (err) {
      if (generation === reviewGeneration.current) setFileError(toUserReadableErrorMessage(err,
        { fallbackMessage: '暂时未能下载改动', recoveryMessage: '请刷新草稿后重试。' }));
    } finally { setDownloading(false); }
  }

  async function approve() {
    if (readOnly || !draft || !open || submitting.current || error || draft.commit || draft.recovering) return;
    submitting.current = true;
    setOperation('approve');
    try {
      const result = await reviewProjectDraft(session.id, draft.revision);
      if (!result.success || !result.data?.item?.commit) {
        setError(toUserReadableErrorMessage(result.error, { fallbackMessage: '还未确认提交结果', recoveryMessage: '请刷新草稿。' }));
        return;
      }
      const item = result.data.item;
      setDraft(item.revision === draft.revision ? { ...item, files: draft.files } : item);
      setExamined('');
    } catch {
      setError('暂时无法确认提交结果，请刷新草稿。');
    } finally {
      submitting.current = false;
      setOperation(undefined);
    }
  }

  const studio = onInsert && !readOnly && session.status === 'idle' && !session.activeTurnStartedAt
    ? <ProjectStudio session={session} draft={ready && !error ? draft : null} onInsert={onInsert} /> : null;
  function render(actions: ReactNode) {
    const retryBlocked = savedOnly || readBlocked || draft?.executionStatus === 'running' && ready
      || failed && !!session.cdsSessionId && (!inspectFailed || !!error || (!!draft?.files.length && !draft.executors?.length));
    return children ? children({
      draft: failed && !inspectFailed ? null : draft, actions, pending, retryBlocked, readBlocked,
      verified: ready && !readOnly && !pending && !error && !!draft && !draft.recovering && !posting,
      posting, refresh: () => setRefresh(n => n + 1),
    }) : actions;
  }
  if (!ready) return render(studio);
  if (pending) return render(<span role="status" className="inline-flex items-center gap-2 text-xs"><MapSpinner size={14} />正在核对草稿</span>);
  if (draft?.workspaceUnavailable && !savedOnly) return render(
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span role="status" className="w-full leading-5 text-token-secondary">
        工作区暂时离线，{draft.approvedPages?.length ? '只能查看上次提交的页面。' : '无法核对当前草稿。'}
        {draft.wakeUrl ? '打开预览后，请回到这里重新连接。' : '请稍后重新连接。'}
      </span>
      {draft.wakeUrl && <a className="inline-flex min-h-11 items-center underline" href={draft.wakeUrl}
        target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">打开工作区预览</a>}
      <Button size="sm" disabled={posting} onClick={() => setRefresh(n => n + 1)}>重新连接</Button>
    </div>,
  );
  const reload = <Button size="sm" disabled={posting} onClick={() => { setExamined(''); setRefresh(n => n + 1); }}>刷新草稿</Button>;
  if (inspectFailed && draft?.executionStatus === 'running') return render(
    <span role="status" className="inline-flex items-center gap-2 text-xs text-token-secondary">
      {paused ? '仍未确认上次修改的结果，已暂停发送。请刷新草稿再核对。'
        : <><MapSpinner size={14} />正在核对原工作区，可能需要约 3 分钟。确认前暂停发送。</>}
      {reload}
    </span>,
  );
  if (draft?.commit && !error) return render(<>
    {studio}
    <span className="flex-1 whitespace-nowrap text-xs text-token-secondary">已提交 {draft.commit.slice(0, 8)}{!draft.verifyPreview && <span className="sr-only sm:not-sr-only"> · CDS 分支</span>}</span>
    {draft.warning && <span role="alert" className="text-xs">{draft.warning}</span>}
    {draft.verifyPreview
      ? <ProjectPreviewLink key={session.id + '/' + draft.commit} session={session} commit={draft.commit} refresh={() => setRefresh(n => n + 1)} />
      : draft.previewUrl && <a className="inline-flex min-h-11 items-center whitespace-nowrap text-sm underline md:min-h-0" target="_blank" rel="noopener noreferrer" href={draft.previewUrl}>打开在线预览</a>}
    {draft.warning && reload}
  </>);
  if ((error && !open) || !draft || (!draft.files.length && !draft.recovering)) return render(<>{studio}{error && <div className="text-xs" role="alert">{error} {reload}</div>}</>);
  return render(<>
    {studio}
    {draft.warning && <span role="status" className="w-full text-xs">{draft.warning}</span>}
    {draft.warning && !savedOnly && reload}
    {syncResult && !open && <span className="w-full text-xs" role="status">{syncResult}</span>}
    {recycleError && !waiting && <span className="w-full text-xs" role="alert">{recycleError}</span>}
    {draft.recovering && waiting && <span className="inline-flex items-center gap-2 text-xs" role="status">
      <MapSpinner size={14} />正在等待专用工作区并自动核对草稿，可能需要几分钟。可以离开，稍后回到原对话。
    </span>}
    {!readOnly && restored?.revision === draft.revision && !draft.recovering && <span role="status" title={restored.previous + ' → ' + restored.current}>
      容器已更换，未提交的草稿一致
    </span>}
    {!readOnly && draft.canRecycle && !waiting && <Button variant="ghost" size="sm" disabled={posting} onClick={() => setRecycling(draft.revision)}>
      {draft.recovering ? '核对恢复结果' : '回收容器'}
    </Button>}
    {draft.recovering && !waiting && (readOnly || !draft.canRecycle) && <><span className="text-xs">正在等待原草稿恢复，已暂停修改与提交</span>{reload}</>}
    <Dialog open={!readOnly && !!recycling && recycling === draft.revision} maxWidth={440} onOpenChange={value => { if (!value && !posting) setRecycling(''); }}
      title={draft.recovering ? '核对原草稿' : '回收项目专用容器？'}
      description={draft.recovering ? '只核对上一次的回收结果，不会再次回收。' : '先核对云端副本，再更换容器。等待期间可以查看和下载已保存的改动，核对完成后可继续修改。'}
      content={<p role="status" className="flex items-center gap-2 text-sm text-token-secondary">
        {posting ? <><MapSpinner size={16} />正在等待工作区并核对草稿，可能需要几分钟</> : <>{draft.files.length > 0 && draft.files.length + ' 个文件 · '}草稿 {draft.revision.slice(0, 8)}</>}
      </p>}
      actions={<div className="flex w-full justify-end gap-2">
        <Button disabled={posting} onClick={() => setRecycling('')}>取消</Button>
        <Button variant="primary" disabled={posting} onClick={() => void recycle()}>{draft.recovering ? '确认核对' : '保留草稿并回收'}</Button>
      </div>} />
    {(!draft.recovering || savedOnly) && <Button size="sm" variant="secondary" disabled={posting} onClick={() => { setSyncResult(''); setExamined(draft.revision); }}>
      <span>查看改动<span className="sr-only sm:not-sr-only"> · {draft.files.length} 个文件</span></span>
    </Button>}
    {savedOnly && !draft.recovering && <Button size="sm" onClick={() => setRefresh(n => n + 1)}>{draft.workspaceUnavailable ? '重新连接' : '继续编辑'}</Button>}
    {draft.savedAt && <span className="text-xs text-token-secondary">已保存到云端{savedOnly && ' · 只读'}</span>}
    {readOnly && !savedOnly && !draft.recovering && <span className="text-xs text-token-secondary">草稿只读，修改成功后可提交</span>}
    {!readOnly && !children && <span className="text-xs text-token-secondary">审批前不会提交</span>}
    <Dialog open={open} mobileHeight="full" maxWidth={860} onOpenChange={value => { if (!value && !posting) setExamined(''); }}
      title="核对本次改动"
      description={savedOnly ? '仅查看这次保存的文件。下载包含改动后的完整文件，保留项目内路径。'
        : readOnly ? '这是原工作区保留的改动。请回到对话继续修改，成功后再审批或回收容器。'
        : `${session.connectionId.startsWith('project-') ? '用你的 GitHub 账号' : ''}提交到 ${draft.branch} 后将自动触发分支预览。继续修改会保留草稿。`}
      content={<div className="max-h-[52dvh] space-y-3 overflow-y-auto">
        <div className="flex flex-wrap items-center gap-2 text-xs text-token-secondary">
          <span>基于 {draft.base.slice(0, 8)} · {draft.files.length} 个文件</span>
          {canSync && <>
            <Button size="sm" disabled={posting || !!error} onClick={() => void syncBase()}>
              {operation === 'sync' ? <><MapSpinner size={14} /> 正在同步分支</> : '同步分支'}
            </Button>
            <span>只更新分支版本，保留草稿，不提交。</span>
          </>}
        </div>
        {draft.files.map(file => <section key={file.path} className="min-w-0">
          <h4 className="mb-1 break-all text-xs font-semibold">{file.path}</h4>
          <pre dir="ltr" className="overflow-x-auto rounded-lg border border-token-subtle p-3 text-xs leading-5">{file.diff.split('\n').map((line, i) =>
            <span key={i} className="block min-h-5" style={{ color: line.startsWith('+') ? 'var(--accent-fg-success)' : line.startsWith('-') ? 'var(--accent-fg-danger)' : undefined }}>{line}</span>)}</pre>
        </section>)}
      </div>}
      actions={<div className="flex w-full flex-wrap items-center justify-end gap-2">
        {error && <p role="alert" className="w-full text-sm">{error}</p>}
        {fileError && <p role="alert" className="w-full text-sm">{fileError}</p>}
        {draft.savedAt && !draft.commit && <Button disabled={posting || downloading} onClick={() => void downloadFiles()}>
          {downloading ? <><MapSpinner size={14} /> 正在下载</> : '下载改动'}
        </Button>}
        <Button disabled={posting} onClick={() => setExamined('')}>{readOnly ? '关闭' : '继续修改'}</Button>
        {error ? reload : !readOnly && <Button variant="primary" disabled={posting} onClick={() => void approve()}>
          {operation === 'approve' ? <><MapSpinner size={14} /> 正在提交</> : '批准并提交预览'}
        </Button>}
      </div>} />
  </>);
}
