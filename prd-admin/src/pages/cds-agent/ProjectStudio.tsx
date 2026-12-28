import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { AppWindow, ArrowUpRight, Film as FilmIcon, Globe, Monitor, Smartphone } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import '../quick-creation-agent/quickCreation.css';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useAuthStore } from '@/stores/authStore';
import type { InfraAgentSessionView, ProjectDraft } from '@/services/real/infraAgentSessions';
import { addTextAttachment, getQuickCreationRun, listQuickCreationTemplates, listQuickCreationWorks } from '@/services/real/quickCreation';
import type { QcRun, QcTemplate, QcWork } from '../quick-creation-agent/types';
import { creativeId, developmentPrompt, projectPages, readDraftPage, workBrief } from './projectCreation';

const WebPreview = lazy(() => import('../quick-creation-agent/ResultPanel').then(m => ({ default: m.WebPreview })));
const Film = lazy(() => import('../quick-creation-agent/BrowserExport').then(m => ({ default: m.BrowserFilmPlayer })));
const VideoPlayer = lazy(() => import('../quick-creation-agent/ResultPanel').then(m => ({ default: m.VideoPlayer })));

const control = 'w-full rounded-lg border border-token-subtle bg-token-nested px-3 py-2 text-sm text-token-primary max-md:text-base';
const loading = <p role="status" className="flex items-center justify-center gap-2 p-10 text-sm"><MapSpinner size={16} />正在读取作品</p>;

interface Props {
  session: InfraAgentSessionView;
  draft?: ProjectDraft | null;
  onInsert: (text: string) => void;
}

export function ProjectStudio({ session, draft, onInsert }: Props) {
  const pages = projectPages(draft);
  const firstWork = useMemo(() => {
    const query = new URLSearchParams(window.location.search);
    return query.get('sessionId') === session.id ? creativeId(query.get('creation')) : undefined;
  }, [session.id]);
  const [mode, setMode] = useState<'page' | 'work' | null>(firstWork ? 'work' : null);
  const [index, setIndex] = useState(0);
  const page = pages[index] ?? pages[0];
  const entry = '/quick-creation-agent?projectSession=' + encodeURIComponent(session.id);
  const close = () => setMode(null);
  const insert = (text: string) => { close(); onInsert(text); };

  return <>
    <Button size="sm" variant="secondary" onClick={() => setMode('work')}><FilmIcon size={15} />网页与视频</Button>
    {page && <Button size="sm" variant="primary" onClick={() => setMode('page')}><AppWindow size={15} />预览草稿</Button>}
    {mode === 'work' && <WorkPicker entry={entry} branch={session.gitRef} initial={firstWork} close={close} insert={insert} />}
    {mode === 'page' && draft && page && <PagePreview draft={draft} key={draft?.revision + page.path} file={page} pages={pages}
      pick={setIndex} entry={entry} session={session} close={close} insert={insert} />}
  </>;
}

type Action = { close: () => void; insert: (text: string) => void; entry: string };

export function PagePreview({ draft, file, pages, pick, entry, session, close, insert, scriptOnly = false }: Action & {
  scriptOnly?: boolean;
  draft: ProjectDraft;
  file: ProjectDraft['files'][number]; pages: ProjectDraft['files']; pick: (i: number) => void; session: InfraAgentSessionView;
}) {
  const navigate = useNavigate();
  const [phone, setPhone] = useState(false);
  const page = useMemo(() => readDraftPage(file.previewHtml!), [file.previewHtml]);
  const [script, setScript] = useState(page.text);
  const [editing, setEditing] = useState(scriptOnly);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const title = page.title || file.path.split('/').pop()!;
  async function toFilm() {
    if (pending || !script.trim()) return;
    setPending(true);
    setError('');
    try {
      const result = await addTextAttachment({
        name: title.slice(0, 80) + '.md', text: script.trim(),
        project: { sessionId: session.id, path: file.path, revision: draft.revision, commit: draft.commit },
      });
      if (!result.success) { setError(result.error.message || '稿件没有保存，请重试。'); return; }
      if (useAuthStore.getState().user?.userId !== session.userId) return;
      navigate(entry, { state: { projectScript: { user: session.userId, id: session.id, attachment: result.data } } });
    } catch { setError('没有保存视频稿，请检查网络后重试。'); }
    finally { setPending(false); }
  }
  return <ResponsiveDialog mobileHeight="full" open maxWidth={1140} onOpenChange={open => { if (!open && !pending) close(); }}
    title={<span className="max-w-[52vw] truncate">{editing ? '准备视频稿' : title}</span>}
    titleAction={!editing && <Button size="sm" variant="ghost" onClick={() => setPhone(!phone)}>
      {phone ? <Monitor size={15} /> : <Smartphone size={15} />}{phone ? '宽屏' : '手机'}</Button>}
    content={editing ? <div className="space-y-3">
      <p className="text-sm text-token-secondary">稿件来自{draft.commit ? '已提交的页面 ' + draft.commit.slice(0, 8) : '当前草稿'}。修改稿件不会改动网页，选好风格和配音后再生成。</p>
      <textarea aria-label="视频稿" value={script} disabled={pending} onChange={e => setScript(e.target.value)}
        className={control + ' h-[45dvh] resize-none leading-7'} />
      {error && <p role="alert" className="text-sm">{error}</p>}
    </div> : <div className="space-y-2">
      {pages.length > 1 && <select className={control} aria-label="草稿页面" value={pages.indexOf(file)} onChange={e => pick(Number(e.target.value))}>
        {pages.map((p, i) => <option key={p.path} value={i}>{p.path}</option>)}
      </select>}
      <div className="overflow-hidden rounded-lg border border-token-subtle bg-token-nested">
        <iframe sandbox="" title="项目页面草稿" referrerPolicy="no-referrer" srcDoc={page.documentHtml}
          className="mx-auto block h-[min(68dvh,760px)] w-full border-0 bg-white" style={{ maxWidth: phone ? 390 : undefined }} />
      </div>
      <p className="text-xs text-token-secondary">尚未提交 · 这里可看版式和原生交互。脚本和外部资源请在审批后的分支预览中查看。</p>
    </div>}
    actions={editing ? <>
      <Button disabled={pending} onClick={() => scriptOnly ? close() : setEditing(false)}>返回草稿</Button>
      <Button variant="primary" disabled={pending || !script.trim()} onClick={() => void toFilm()}>{pending ? '正在保存' : '去选风格和配音'}</Button>
    </> : <>
      <Button variant="secondary" onClick={() => setEditing(true)}><FilmIcon size={15} />做成视频</Button>
      <Button variant="primary" onClick={() => insert('继续修改 ' + file.path + '，保留当前设计。请')}>继续修改</Button>
    </>} />;
}

function WorkPicker({ entry, branch, initial, close, insert }: Action & { branch?: string | null; initial?: string }) {
  const [catalog, setCatalog] = useState<{ works: QcWork[]; styles: QcTemplate[] }>();
  const [id, setId] = useState(initial);
  const [run, setRun] = useState<QcRun>();
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [brief, setBrief] = useState('');
  const [request, setRequest] = useState('');
  const [writing, setWriting] = useState(false);
  useEffect(() => {
    let active = true;
    setMessage('');
    void Promise.all([listQuickCreationWorks(), listQuickCreationTemplates()]).then(([works, styles]) => {
      if (!active) return;
      if (!works.success || !styles.success) {
        setMessage('暂时读不到你的创作，请检查快速创作权限或稍后重试。');
        return;
      }
      setCatalog({ works: works.data.items, styles: styles.data.items });
      setId(value => value || works.data.items[0]?.runId);
    }).catch(() => { if (active) setMessage('未能读取作品列表，请重试。'); });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => {
    if (!id || !catalog) return;
    const controller = new AbortController();
    setMessage('');
    void getQuickCreationRun(id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.success || result.data.id !== id || !result.data.isOwner) {
        setMessage('只能选用你自己的创作。请确认作品仍在，或从列表重新选择。');
        return;
      }
      setRun(result.data);
      setBrief(workBrief(result.data));
    }).catch(() => { if (!controller.signal.aborted) setMessage('未能读取这份作品，请重试。'); });
    return () => controller.abort();
  }, [id, catalog]);
  const active = run?.id === id ? run : undefined;
  const style = catalog?.styles.find(t => t.id === active?.templateId);
  const ready = active && ['done', 'trial-ready'].includes(active.status);
  const switchWork = (next?: string) => {
    setId(next);
    setRun(undefined);
    setBrief('');
    setRequest('');
    setWriting(false);
  };
  const launch = <a href={entry} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 text-sm text-token-primary hover:underline">新建创作<ArrowUpRight size={15} /></a>;
  return <Dialog open maxWidth={1060} onOpenChange={open => { if (!open) close(); }}
    title={writing ? '带到项目对话' : '我的网页与视频'} titleAction={!writing && launch}
    content={message ? <div className="space-y-4 p-5 text-sm">
      <p role="alert">{message}</p><Button onClick={() => { switchWork(); setCatalog(undefined); setAttempt(n => n + 1); }}>重新选择</Button>
    </div> : !catalog ? loading : !id ? <div className="space-y-3 py-12 text-center text-sm text-token-secondary">
      <p>还没有作品。先用快速创作做一份网页或视频，再回来加交互。</p>{launch}
    </div> : <div className="space-y-3">
      {!writing && <select aria-label="选择我的作品" className={control} value={id} onChange={e => switchWork(e.target.value)}>
        {!catalog.works.some(w => w.runId === id) && <option value={id}>{active?.title || '当前作品'}</option>}
        {catalog.works.map(w => <option key={w.runId} value={w.runId}>{w.kind === 'video' ? '视频' : '网页'} · {w.title} · {catalog.styles.find(s => s.id === w.templateId)?.name || w.templateId} · {w.updatedAt.slice(0, 16).replace('T', ' ')}</option>)}
      </select>}
      {!active ? loading : writing ? <>
        <div className="break-words text-sm text-token-secondary">{active.title} · {style?.name} · 将交给 {branch || '当前项目'}</div>
        <label className="block text-sm">带入的文字
          <textarea value={brief} onChange={e => setBrief(e.target.value)} className={control + ' mt-1 h-[26dvh] leading-6'} />
        </label>
        <label className="block text-sm">想加什么功能？
          <textarea rows={2} value={request} onChange={e => setRequest(e.target.value)} placeholder="例如，让读者逐站打卡，集齐三枚印章后展示纪念卡。" className={control + ' mt-1'} />
        </label>
        <p className="text-xs text-token-muted">只填入标题、风格和上面的文字。可在对话框里再改，发送后才开始开发。</p>
      </> : <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-token-secondary">
          <span>{active.kind === 'web' ? <Globe className="mr-1 inline" size={14} /> : <FilmIcon className="mr-1 inline" size={14} />}{style?.name}
            {active.status === 'trial-ready' ? ' · 试看' : active.durationSec ? ' · ' + Math.round(active.durationSec) + ' 秒' : ''}</span>
          <a className="underline" href={entry + '&run=' + encodeURIComponent(id)} target="_blank" rel="noreferrer">打开原任务</a>
        </div>
        {ready && style ? <Suspense fallback={loading}>
          <div className={`qc-scope max-h-[58dvh] overflow-auto rounded-lg border border-token-subtle p-2 ${active.kind === 'video' && active.bundleUrl ? 'lg:h-[58dvh]' : ''}`}>
            {active.kind === 'web' ? <WebPreview key={id} run={active} template={style} /> : active.bundleUrl
              ? <Film key={id} run={active} controlsBelow /> : <VideoPlayer key={id} run={active} template={style} />}
          </div>
        </Suspense> : <div className="space-y-3 rounded-lg border border-token-subtle p-4">
          <p className="text-sm">{active.status === 'failed' ? active.failure?.message || '生成没有完成' : ready ? '请在原任务中查看作品' : '作品还在生成，可先用原稿开发'}</p>
          <p className="text-xs text-token-secondary">可带入的文字</p>
          <p className="max-h-[34dvh] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">{brief || '打开原任务检查稿件，或自行填写。'}</p>
        </div>}
      </>}
    </div>}
    actions={<>
      <Button onClick={() => writing ? setWriting(false) : close()}>{writing ? '返回作品' : '关闭'}</Button>
      {active && !message && (writing
        ? <Button variant="primary" disabled={!brief.trim()} onClick={() => insert(developmentPrompt(active.title, style?.name || '', brief, request))}>填入对话</Button>
        : <Button variant="primary" onClick={() => setWriting(true)}>用内容开发互动页</Button>)}
    </>} />;
}
