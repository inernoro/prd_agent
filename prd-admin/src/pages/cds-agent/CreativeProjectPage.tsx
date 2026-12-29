import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, ChevronDown, ChevronsLeft, ChevronsRight, Clapperboard, History, Layers, Monitor, Paperclip, RefreshCw, Smartphone, X } from 'lucide-react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { SegmentPills } from '@/components/design/SegmentPills';
import { MarkdownContent } from '@/components/ui/MarkdownContent';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useProjectBottomInset } from './useProjectBottomInset';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useAuthStore } from '@/stores/authStore';
import type { InfraAgentSessionView, ProjectDraft, InfraAgentMessageView, ProjectExecutor } from '@/services/real/infraAgentSessions';
import { creativeId, projectMessage, projectPages, readDraftPage } from './projectCreation';
import { ProjectDraftReview } from './ProjectDraftReview';
import { PagePreview } from './ProjectStudio';
import { dedicated, MissingProject, OpenProject, ProjectMenu } from './ProjectMenu';
import { EditReference, SourceCanvas, WorkLibrary, useSourceWork, type Reference } from './SourceWork';
import { useProjectConversation } from './useProjectConversation';

const Legacy = lazy(() => import('./CdsAgentPage'));
const opening = <EmptyState title="正在打开对话" icon={<MapSpinner size={24} />} />;
const legacy = <Suspense fallback={opening}><Legacy /></Suspense>;

export function CreativeProjectPage() {
  const [query] = useSearchParams();
  const userId = useAuthStore(s => s.user?.userId);
  const mode = query.get('viewMode') ?? query.get('mode');
  if (mode === 'pro' || mode === 'simple') return legacy;
  if (!userId) return opening;
  if (!query.has('sessionId')) return query.has('creation') ? <MissingProject /> : <OpenProject key={userId} userId={userId} />;
  const id = creativeId(query.get('sessionId'));
  if (!id) return <MissingProject />;
  return <Conversation key={userId + '/' + id} id={id} userId={userId} />;
}

function Conversation({ id, userId }: { id: string; userId: string }) {
  const chat = useProjectConversation(id, userId);
  const session = chat.session;
  if (!session) return chat.loading ? opening : <MissingProject retry={chat.refresh} />;
  if (session.isArchived) return <MissingProject archived />;
  if (!dedicated(session, userId)) return legacy;
  return <ProjectDraftReview session={session} busy={chat.busy}>
    {state => <Workspace {...state} chat={chat} session={session} />}
  </ProjectDraftReview>;
}

function Message({ message }: { message: InfraAgentMessageView }) {
  const [more, setMore] = useState(false);
  const mine = message.role === 'user';
  // 失败回复可能只有上游诊断。恢复说明统一使用会话错误码映射，不渲染原文。
  if (!mine && message.status === 'failed') return <p className="text-sm text-token-secondary">此条回复已中断</p>;
  const text = message.content.replace(/^【(?:Code 巡检模式|对话模式)】[^\n]*\n/, '').trim();
  const cutoff = mine ? 155 : 410;
  const summary = mine ? text.split('\n\n【已确认的作品参考】')[0] : text;
  const long = text.length > cutoff || summary !== text;
  const body = long && !more ? summary.slice(0, cutoff) + (summary.length > cutoff ? '…' : '') : text;
  return <article className={'min-w-0 text-[14px] leading-6 [overflow-wrap:anywhere] ' + (mine ? 'ml-auto w-fit max-w-[94%] rounded-2xl rounded-br-sm bg-token-nested px-4 py-3' : 'pr-2')}>
    {mine ? <div className="whitespace-pre-wrap">{body}</div> : <MarkdownContent content={body} className="min-w-0 overflow-x-auto text-sm leading-6" />}
    {summary !== text && !more && <div className="mt-2 flex items-center gap-1 text-xs text-token-secondary"><Paperclip size={13} />已附作品参考</div>}
    {message.status === 'failed' && <div className="mt-1 text-sm text-[var(--semantic-danger-text)]">消息未能送达</div>}
    {message.status === 'streaming' && <span className="text-xs text-token-secondary">正在回复</span>}
    {long && <Button size="sm" variant="ghost" className="mt-1" aria-expanded={more} onClick={() => setMore(!more)}>{more ? '收起' : '展开全文'}</Button>}
  </article>;
}

type Panel = 'draft' | 'source' | 'library';
interface WorkspaceProps {
  chat: ReturnType<typeof useProjectConversation>;
  session: InfraAgentSessionView;
  draft: ProjectDraft | null;
  actions: ReactNode;
  refresh: () => void;
  pending: boolean;
  posting: boolean;
  verified: boolean;
  retryBlocked: boolean;
  readBlocked: boolean;
}

function Workspace({ session, chat, draft, actions, refresh, pending, posting, verified, retryBlocked, readBlocked }: WorkspaceProps) {
  const { isDesktop, isMobile } = useBreakpoint();
  const { chatInset, canvasInset } = useProjectBottomInset(isMobile);
  const [query, setQuery] = useSearchParams();
  const [projectMenu, setProjectMenu] = useState(false);
  const githubStart = useLocation().state?.githubStart;
  const fromGitHub = githubStart?.id === session.id && githubStart?.user === session.userId && typeof githubStart.ask === 'string';
  const [talk, setTalk] = useState(fromGitHub);
  useEffect(() => {
    if (fromGitHub) setQuery(query, { replace: true, state: null });
  }, [fromGitHub, query, setQuery]);
  const [phone, setPhone] = useState(false);
  const [wide, setWide] = useState(false);
  const [script, setScript] = useState(false);
  const [path, setPath] = useState('');
  const [input, setInput] = useState<string>(() => fromGitHub ? githubStart.ask : '');
  const [selected, setSelected] = useState<ProjectExecutor>();
  const executors = draft?.executors ?? [];
  const executor = [selected, draft?.executor, ...executors].find((x): x is ProjectExecutor => !!x && executors.includes(x));
  const names = { codex: 'Codex', claude: 'Claude' };
  const [reference, setReference] = useState<Reference>();
  const [editing, setEditing] = useState<Reference>();
  const [history, setHistory] = useState(false);
  const messages = chat.messages.filter(m => m.role === 'assistant' || m.role === 'user');
  const scroll = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const submitting = useRef(false);
  const workId = creativeId(query.get('creation'));
  const source = useSourceWork(workId);
  const entry = '/quick-creation-agent?projectSession=' + session.id;
  const pages = projectPages(draft);
  const file = pages.find(p => p.path === path) ?? pages[0];
  const page = useMemo(() => file?.previewHtml ? readDraftPage(file.previewHtml) : null, [file?.previewHtml]);
  const title = page?.title || file?.path.split('/').pop() || session.gitRepository?.split('/').pop() || '项目对话';
  const draftTab = query.get('canvas') === 'draft';
  const tab: Panel = query.get('canvas') === 'library' ? 'library' : !draftTab && query.has('creation') ? 'source' : 'draft';
  const canResize = isDesktop && ((tab === 'draft' && page) || (tab === 'source' && source.work?.design));
  const showingChat = isDesktop ? !wide : talk;
  const showingWork = isDesktop || !talk;
  const locked = chat.busy || posting || chat.loading || !!draft?.recovering || pending;
  const failed = session.status === 'failed' || draft?.executionStatus === 'failed';
  const checkingDraft = session.status === 'failed' && draft?.executionStatus === 'running' && !pending && !chat.busy;
  const blocked = retryBlocked || chat.needsRefresh || session.toolPolicy !== 'code-writable-confirm' || session.manualTakeoverEnabled;
  const lastMessage = messages[messages.length - 1];
  const earlier = history ? 0 : Math.max(0, messages.map(m => m.role).lastIndexOf('user'));
  const visible = messages.slice(earlier);
  const showProgress = chat.progress || (chat.busy ? '正在确认进度' : '');

  useEffect(() => {
    if (readBlocked) { setScript(false); setPath(''); }
  }, [readBlocked]);
  useEffect(() => {
    if (!history && showingChat && following.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [lastMessage?.id, lastMessage?.content, showingChat, history]);
  useEffect(() => {
    if (!wide) return;
    const restore = (event: KeyboardEvent) => { if (event.key === 'Escape') setWide(false); };
    window.addEventListener('keydown', restore);
    return () => window.removeEventListener('keydown', restore);
  }, [wide]);

  function changePanel(next: Panel, selected = workId) {
    const params = new URLSearchParams({ sessionId: session.id });
    if (selected) params.set('creation', selected);
    if (next !== 'source') params.set('canvas', next);
    setQuery(params, { replace: true });
    setTalk(false);
  }
  function focusChat() {
    setWide(false);
    setTalk(true);
    requestAnimationFrame(() => editor.current?.focus());
  }
  function addReference(item: Reference) {
    setReference(item);
    setEditing(undefined);
    focusChat();
  }
  async function submit() {
    if (submitting.current || locked || blocked || !input.trim()) return;
    const text = projectMessage(input, reference);
    submitting.current = true;
    following.current = true;
    try {
      if (!await chat.send(text, executor)) return;
      setHistory(false);
      setInput('');
      setReference(undefined);
      if (isDesktop && tab !== 'draft') changePanel('draft');
    } finally {
      submitting.current = false;
    }
  }
  const chooseProject = <Button size="sm" variant="ghost" title="切换项目对话" aria-label="切换项目对话"
    onClick={() => setProjectMenu(true)}><History size={17} /><ChevronDown size={13} /></Button>;
  const tabs: { value: Panel; label: string }[] = [{ value: 'draft', label: draft?.commit ? '已提交' : '项目草稿' }];
  if (query.has('creation')) tabs.push({ value: 'source', label: source.work?.run.kind === 'video' ? '视频' : source.work?.run.kind === 'web' ? '网页原作' : '原作' });
  tabs.push({ value: 'library', label: '我的作品' });
  const reload = () => { chat.refresh(); refresh(); };
  const feedback = <>
    {!!showProgress && <div role="status" className="flex items-center gap-2 text-xs text-token-secondary"><MapSpinner size={14} />{showProgress}</div>}
    {chat.error && <div role="alert" className="text-sm">{chat.error}
      {failed && !showingChat && !blocked && executor && <Button size="sm" disabled={locked} onClick={focusChat}>去对话</Button>}
      {!checkingDraft && <Button size="sm" disabled={locked} onClick={reload}>刷新对话</Button>}</div>}
    {(checkingDraft || readBlocked) && actions}
  </>;
  // 外壳已处理底边和安全区。手机浮条在导航上方，宽屏仅实际被挡的列避让。
  return <div className="flex h-full min-h-0 w-full min-w-0 flex-col gap-2 overflow-hidden max-md:[body:has(>#cds-v13-widget)_&]:pb-12 max-lg:[&_.map-btn]:min-h-11 max-lg:[&_.surface-segment]:min-h-11 px-2 pt-1 text-token-primary lg:flex-row lg:gap-6 lg:px-5 lg:pt-3" data-project-desk="">
    {!isDesktop && <div className="flex shrink-0 items-center justify-between gap-1">
      {chooseProject}
      <SegmentPills<Panel | 'chat'> className="min-w-0" ariaLabel="工作区" options={[
        { value: 'draft', label: draft?.commit ? '已提交' : '草稿' },
        ...(query.has('creation') ? [{ value: 'source' as const, label: '原作' }] : []),
        { value: 'library', label: '作品' }, { value: 'chat', label: '对话' },
      ]} value={talk ? 'chat' : tab} onChange={value => value === 'chat' ? setTalk(true) : changePanel(value)} />
    </div>}
    <section {...chatInset} aria-label="项目对话" className={(showingChat ? 'flex' : 'hidden') + ' min-h-0 min-w-0 flex-1 flex-col gap-3 lg:w-[clamp(320px,27vw,460px)] lg:flex-none'}>
      {isDesktop && <div className="toolbar-actions flex min-h-10 shrink-0 items-center gap-2">
        {chooseProject}<h1 title={title} className="min-w-0 flex-1 truncate text-lg font-semibold">{title}</h1>
        <Button variant="ghost" size="sm" aria-label="刷新对话与草稿" title="刷新对话与草稿" disabled={locked || pending} onClick={reload}><RefreshCw size={15} /></Button>
      </div>}
      <span className="truncate text-xs text-token-secondary" title={session.title}>{session.gitRepository?.split('/').pop()} · {session.gitRef}{executor && !draft?.commit && ' · 审批前不会提交'}</span>
      <div ref={scroll} className="min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto pb-4 pr-1 pt-2" onScroll={e => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
      }}>
        {earlier > 0 && <Button size="sm" variant="ghost" className="mx-auto" onClick={() => setHistory(true)}>查看之前的 {earlier} 条消息</Button>}
        {visible.map(m => <Message key={m.id} message={m} />)}
        {!lastMessage && !chat.loading && !chat.error && !readBlocked &&
          <EmptyState title="从哪一处开始改？" description="直接说出想做的改动，也可以从「我的作品」选一份网页或视频做参考。" />}
      </div>
      {showingChat && feedback}
      {verified && draft?.executor && draft.model && <p className="truncate text-xs text-token-secondary" title={draft.sdkVersion ? names[draft.executor] + ' SDK ' + draft.sdkVersion : undefined}>
        {names[draft.executor]} · {draft.executionStatus === 'completed'
          ? draft.commit ? '已提交至预览分支 ' + draft.commit.slice(0, 8) : '上次修改已完成'
          : draft.executionStatus === 'failed' ? '上次未完成' : '处理中'}
      </p>}
      <div className="shrink-0 rounded-2xl bg-token-nested p-3 focus-within:ring-1 focus-within:ring-inset focus-within:ring-[var(--text-secondary)]">
        {reference && <div className="mb-1 flex items-center gap-1">
          <Button size="sm" className="min-w-0" onClick={() => setEditing(reference)} disabled={locked}>
            <Paperclip size={14} className="shrink-0" /><span className="truncate">{reference.name}</span></Button>
          <Button variant="ghost" size="sm" onClick={() => setReference(undefined)} disabled={locked} aria-label="移除引用"><X size={15} /></Button>
        </div>}
        <textarea aria-label="修改要求" placeholder={readBlocked ? '暂时无法修改项目' : reference ? '想用这份参考做什么？' : failed ? '核对草稿后，想接着改哪里？' : '想改哪里？'} ref={editor} rows={3}
          className="block w-full resize-none bg-transparent p-1 text-base leading-6 outline-none lg:text-sm" value={input}
          readOnly={readBlocked || submitting.current || !!draft?.recovering}
          onFocus={() => { if (draft?.fromCheckpoint && !readBlocked && !locked) refresh(); }}
          onChange={e => setInput(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
          }} />
        <div className="mt-2 flex items-center justify-between gap-2">
          {executor ? <div className="min-w-0">
            <SegmentPills<ProjectExecutor> ariaLabel="本次由谁修改" options={executors.map(value => ({ value, label: names[value] }))}
              value={executor} onChange={setSelected} />
          </div> : <span className="text-xs text-token-secondary">{readBlocked ? '已暂停发送' : draft?.recovering ? '正在恢复工作区'
            : draft?.fromCheckpoint ? '输入修改要求时连接工作区' : retryBlocked ? '请先核对草稿和项目授权' : '审批前不会提交'}</span>}
          <Button size="sm" variant="primary" className="min-h-9" disabled={locked || blocked || !input.trim()} onClick={() => void submit()}>发送<ArrowUp size={15} /></Button>
        </div>
      </div>
    </section>
    <section {...canvasInset} aria-label="作品预览" className={(showingWork ? 'flex' : 'hidden') + ' min-h-0 min-w-0 flex-1 flex-col gap-3'}>
      <div className="hidden min-h-10 shrink-0 items-center justify-between gap-2 lg:flex">
        <SegmentPills<Panel> className="min-w-0" options={tabs} ariaLabel="选择画面" value={tab} onChange={value => changePanel(value)} />
        {isDesktop && <div className="toolbar-actions flex items-center gap-1">
          {canResize && <Button size="sm" variant="ghost" onClick={() => setPhone(!phone)}>{phone ? <Monitor size={16} /> : <Smartphone size={16} />}{phone ? '宽屏' : '手机'}</Button>}
          <Button size="sm" variant="ghost" onClick={() => setWide(!wide)}>{wide ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}{wide ? '显示对话' : '放大'}</Button>
        </div>}
      </div>
      {!showingChat && feedback}
      {tab === 'library' && <WorkLibrary key={session.id} projectSession={session.id} id={workId} entry={entry} select={id => { if (id !== reference?.id) setReference(undefined); changePanel('source', id); }} />}
      {tab === 'source' && (workId ? <SourceCanvas key={workId} source={source} phone={phone} entry={entry} onUse={setEditing} />
        : <EmptyState title="作品链接不完整" action={<Button onClick={() => changePanel('library')}>重新选择</Button>} />)}
      <div className={(tab === 'draft' ? 'flex' : 'hidden') + ' min-h-0 flex-1 flex-col gap-3'}>
        {pages.length > 1 && <select aria-label="草稿页面" className="toolbar-fill w-full" value={file.path} onChange={e => setPath(e.target.value)}>
          {pages.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
        </select>}
        {page?.application && !readBlocked && <p className="text-xs text-token-secondary">
          {page.text ? '这里展示应用封面。' : '此应用需要构建后运行。'}
          {draft?.commit ? '在线预览就绪后，可打开应用使用完整功能。' : '审批后会自动构建，可在在线预览中使用完整功能。'}
        </p>}
        {page?.application && !page.text ? <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState icon={<Layers size={24} />} title={title} description={file.path} />
        </div> : page ? <iframe className="mx-auto block min-h-0 w-full flex-1 rounded-xl border-0 bg-white" title="项目页面草稿"
          sandbox="" referrerPolicy="no-referrer" srcDoc={page.documentHtml} style={{ maxWidth: phone ? 390 : undefined }} />
          : <div className="flex min-h-0 flex-1 flex-col overflow-auto">
            <EmptyState icon={pending || chat.busy ? <MapSpinner size={20} /> : <Layers size={24} />}
              title={pending ? '正在打开草稿' : draft?.fromCheckpoint ? '已保存的改动' : readBlocked ? '暂时无法查看当前草稿' : chat.busy ? '正在修改项目' : draft?.commit ? '已提交到预览分支' : draft?.files.length ? '这些改动需要在分支站点查看' : '还没有可预览的页面'}
              description={readBlocked ? undefined : draft?.commit ? '可打开在线预览。此版本未保存可取稿的页面，下次修改网页并提交后可在这里做视频。'
                : draft?.files.length ? draft.files.map(f => f.path).join(' · ') : '在对话里说出你的需求，或从「我的作品」选择设计参考。'}
              action={!isDesktop && !readBlocked && <Button onClick={focusChat}>去对话</Button>} />
          </div>}
        {!readBlocked && <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-token-secondary">
          {page && (isDesktop || !draft?.commit) && <span className="flex min-w-[3em] flex-1 items-center gap-1 whitespace-nowrap" title={file.path}>
            {failed && !pending && !chat.busy ? '已保留' : draft?.fromCheckpoint ? '未提交' : !verified ? '上一版' : draft?.commit ? '已审阅' : '未提交'}<span className="hidden truncate md:inline"> · {file.path.split('/').pop()}</span>
          </span>}
          {!checkingDraft && actions}
          {page && <Button size="sm" disabled={posting || !verified || failed} onClick={() => setScript(true)}><Clapperboard size={15} className="hidden sm:block" />做成视频</Button>}
        </div>}
      </div>
    </section>
    {projectMenu && <ProjectMenu userId={session.userId} session={session} close={() => setProjectMenu(false)} refresh={reload} />}
    {editing && <EditReference initial={editing} dismiss={() => setEditing(undefined)} attach={addReference} />}
    {script && verified && draft && file && <PagePreview draft={draft} scriptOnly key={draft?.revision + file.path} file={file} pages={pages} pick={i => setPath(pages[i].path)}
      session={session} close={() => setScript(false)} entry={entry} insert={setInput} />}
  </div>;
}
