import { lazy, Suspense, useEffect, useState } from 'react';
import { ArrowUpRight, Film, Globe, Plus } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, SearchField } from '@/components/design/ListPage';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { getQuickCreationRun, listQuickCreationTemplates, listQuickCreationWorks } from '@/services/real/quickCreation';
import type { QcRun, QcTemplate, QcWork } from '../quick-creation-agent/types';
import { getDesignReference } from './designReference';
import { projectWorkRows, workBrief } from './projectCreation';

const FilmPlayer = lazy(() => import('../quick-creation-agent/BrowserExport').then(m => ({ default: m.BrowserFilmPlayer })));
const VideoPlayer = lazy(() => import('../quick-creation-agent/ResultPanel').then(m => ({ default: m.VideoPlayer })));

const labels = { paused: '已暂停', queued: '排队中', running: '制作中', failed: '未完成', done: '已完成', 'trial-ready': '可试看' };

export function WorkLibrary({ entry, id, select, projectSession }: { entry: string; projectSession: string; id?: string; select: (id: string) => void }) {
  const [local, setLocal] = useState(true);
  const [works, setWorks] = useState<QcWork[]>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [styles, setStyles] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    const controller = new AbortController();
    void listQuickCreationTemplates(controller.signal).then(res => {
      if (res.success && !controller.signal.aborted) setStyles(new Map(res.data.items.map(t => [t.id, t.name])));
    }).catch(() => { /* 风格目录暂不可用时仍可按标题和时间找作品。 */ });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    let current = true;
    setFailed(false);
    setWorks(undefined);
    void listQuickCreationWorks(local ? { projectSession } : undefined).then(res => {
      if (!current) return;
      if (!res.success) throw new Error();
      setWorks(res.data.items);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [attempt, local, projectSession]);
  const filtered = works && projectWorkRows(works, styles, query);
  return <div className="mx-auto flex h-full min-h-0 max-w-3xl flex-col gap-3 py-3">
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        {['本项目', '全部作品'].map((label, index) => <Button key={label} size="sm" aria-pressed={local === (index === 0)}
          variant={local === (index === 0) ? 'secondary' : 'ghost'} onClick={() => setLocal(index === 0)}>{label}</Button>)}
      </div>
      <a href={entry} target="_blank" rel="noreferrer" className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm"><Plus size={15} />新建创作</a>
    </div>
    <SearchField value={query} onChange={setQuery} placeholder="搜作品名称或风格" className="min-w-0 shrink-0" />
    {failed ? <EmptyState title="没能读取作品" description="项目对话仍可继续。" action={<Button onClick={() => setAttempt(n => n + 1)}>重试</Button>} />
      : !filtered ? <EmptyState title="正在读取作品" icon={<MapSpinner size={20} />} />
      : !filtered.length ? <EmptyState title={query ? '没有匹配的作品' : '还没有网页或视频'} description={query ? '试试其他关键词。' : local ? '在项目页面点「做成视频」，或切换到「全部作品」选一份设计参考。' : '新建创作后，可以在这里选择作品。'} />
      : <div className="min-h-0 flex-1 overflow-y-auto">
        {filtered.map(({ work: w, details, time }) => <ListRow key={w.runId} selected={w.runId === id} title={w.title}
          meta={[...details, labels[w.status], time]}
          trailing={w.kind === 'web' ? <Globe size={16} /> : <Film size={16} />} onClick={() => select(w.runId)} />)}
      </div>}
  </div>;
}

type Work = { run: QcRun; template?: QcTemplate; design: Awaited<ReturnType<typeof getDesignReference>> };
export type Reference = { id: string; name: string; style: string; text: string };

export function useSourceWork(id?: string) {
  const [work, setWork] = useState<Work>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setWork(undefined);
    setFailed(false);
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(runId: string) {
      const res = await getQuickCreationRun(runId, signal);
      if (signal.aborted) return;
      if (!res.success || !res.data.isOwner || res.data.id !== runId) throw new Error();
      const run = res.data;
      const [design, templates] = await Promise.all([getDesignReference(run), listQuickCreationTemplates(signal).catch(() => null)]);
      const template = templates?.success ? templates.data.items.find(t => t.id === run.templateId) : undefined;
      if (!signal.aborted) setWork({ run, design, template });
    }
    void load(id).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [id, attempt]);
  return { work: work?.run.id === id ? work : undefined, failed, refresh: () => setAttempt(v => v + 1) };
}

const busy = <EmptyState title="正在打开作品" icon={<MapSpinner size={20} />} />;

export function SourceCanvas({ source, phone, entry, onUse }: {
  source: ReturnType<typeof useSourceWork>; phone: boolean; entry: string; onUse: (r: Reference) => void;
}) {
  if (source.failed) return <EmptyState title="无法打开这份作品" description="请确认作品属于当前账号，或从作品列表中重新选择。" action={<Button onClick={source.refresh}>重试</Button>} />;
  if (!source.work) return busy;
  const { run, template, design } = source.work;
  const reference = { id: run.id, name: run.title, text: design?.text || workBrief(run), style: design?.style || '' };
  const ready = run.status === 'done' || run.status === 'trial-ready';
  return <>
    <div className="min-h-0 flex-1 overflow-auto rounded-xl">
      {design ? <iframe className="mx-auto block h-full w-full border-0 bg-white" referrerPolicy="no-referrer" title="网页原作" sandbox=""
        srcDoc={design.documentHtml} style={{ maxWidth: phone ? 390 : undefined }} />
        : ready && template && run.kind === 'video' ? <Suspense fallback={busy}><div className="qc-scope h-full overflow-y-auto">
          {run.bundleUrl ? <FilmPlayer run={run} controlsBelow /> : <VideoPlayer run={run} template={template} />}
        </div></Suspense>
        : <div className="mx-auto max-w-xl space-y-4 py-8">
          <h2 className="text-xl font-semibold">{run.title}</h2>
          <p role="status" className="text-sm text-token-secondary">{run.status === 'failed'
            ? '生成未完成。可以用下方文稿继续，或打开原任务查看原因。'
            : ready ? run.kind === 'web' ? '无法核对发布时的页面。下方是可引用的原稿，请打开原任务查看网页。' : '请在原任务中查看作品。' : '作品仍在制作，可以打开原任务查看进度。'}</p>
          <p className="whitespace-pre-wrap break-words text-sm leading-7">{reference.text}</p>
          {!ready && <Button onClick={source.refresh}>刷新作品</Button>}
        </div>}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-token-secondary">
      <span className="min-w-0 flex-1 truncate" title={run.title}>{run.title}{run.project && ' · ' + (run.project.commit?.slice(0, 8) || '项目草稿')} · {template?.name || labels[run.status]}{!design && run.kind === 'web' && ' · 仅可引用文字'}</span>
      <a className="inline-flex min-h-9 items-center gap-1 max-md:min-h-11" href={entry + '&run=' + run.id} target="_blank" rel="noreferrer">原任务<ArrowUpRight size={14} /></a>
      <Button disabled={!reference.text && !reference.style} size="sm" onClick={() => onUse(reference)}>
        {reference.style ? '用这份设计' : '引用文稿'}
      </Button>
    </div>
  </>;
}

export function EditReference({ initial, dismiss, attach }: { initial: Reference; dismiss: () => void; attach: (r: Reference) => void }) {
  const [value, setValue] = useState(initial);
  const field = 'mt-2 block w-full resize-y rounded-lg bg-token-nested p-3 text-sm leading-6 max-md:text-base';
  return <ResponsiveDialog open mobileHeight="full" title="带到项目对话" maxWidth={720} onOpenChange={open => { if (!open) dismiss(); }}
    content={<div className="space-y-4 text-sm">
      <p className="break-words">{value.name} · 只附上下面保留的内容。回到对话点击发送后，才会交给项目。</p>
      <label className="block">参考文字<textarea className={field + ' h-[23dvh]'} value={value.text} onChange={e => setValue({ ...value, text: e.target.value })} /></label>
      {initial.style && <>
        <label className="flex min-h-11 cursor-pointer items-center gap-2">
          <input className="size-4" type="checkbox" checked={!!value.style} onChange={e => setValue({ ...value, style: e.target.checked ? initial.style : '' })} />
          沿用配色、排版和可提取的图形
        </label>
        {value.style && <details>
          <summary className="cursor-pointer text-token-secondary">查看或修改设计细节</summary>
          <textarea aria-label="设计细节" className={field + ' h-[19dvh]'} value={value.style} onChange={e => setValue({ ...value, style: e.target.value })} />
        </details>}
      </>}
    </div>}
    actions={<><Button onClick={dismiss}>取消</Button><Button variant="primary" disabled={!value.text.trim() && !value.style.trim()} onClick={() => attach(value)}>确认引用</Button></>} />;
}
