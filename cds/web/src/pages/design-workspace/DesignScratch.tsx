// 设计临时区：写想法、挂多个稿件版本、留评论，把出稿过程记下来。
// 不是交付：不进验收、不能定稿、签收或交接，也不占正式版本号。
import { useEffect, useMemo, useState } from 'react';
import { Archive, FileUp, MessageSquare, NotebookPen, Plus, Presentation, RotateCcw } from 'lucide-react';
import { MotionLink } from '@/components/layout/RouteMotion';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { apiRequest, apiUrl } from '@/lib/api';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import type { DesignScratchItem, DesignScratchList } from '../../../../src/shared/design-scratch';
import type { DesignModuleRef, DesignSystem } from '../../../../src/shared/design-workspace';
import { designDate, designPath } from './design-ui';
import './design-scratch.css';

const scratchPath = (project: string) => `${designPath(project)}/scratch`;
const errorText = (error: unknown) => (error as { message?: string })?.message ?? '操作没有完成，请重试';
const time = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));

const scopeValue = (scope?: DesignModuleRef) => scope ? `${scope.systemId}/${scope.moduleId}` : '';
const scopeOf = (value: string): DesignModuleRef | null => {
  const [systemId, moduleId] = value.split('/');
  return systemId && moduleId ? { systemId, moduleId } : null;
};
const scopeName = (systems: DesignSystem[], scope?: DesignModuleRef) => {
  const system = systems.find(row => row.id === scope?.systemId);
  const module = system?.modules.find(row => row.id === scope?.moduleId);
  return system && module ? `${system.name} / ${module.name}` : undefined;
};
function ModuleSelect({ systems, value, onChange, name }: { systems: DesignSystem[]; value?: string; onChange?: (value: string) => void; name?: string }) {
  return <select className="dsc-module" name={name} aria-label="归属模块" {...(value !== undefined ? { value } : { defaultValue: '' })} onChange={event => onChange?.(event.target.value)}>
    <option value="">未归入模块</option>
    {systems.map(system => <optgroup key={system.id} label={system.name}>
      {system.modules.map(module => <option key={module.id} value={`${system.id}/${module.id}`}>{module.name}</option>)}</optgroup>)}
  </select>;
}

export function DesignScratch({ project, itemId, onSelect }: {
  project: string; itemId?: string; onSelect: (id: string) => void;
}) {
  const [reload, setReload] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const list = usePlanningRead<DesignScratchList>(scratchPath(project), reload);
  const items = list.data?.items ?? [];
  const visible = items.filter(item => showArchived || item.status === 'open');
  const selected = itemId ?? visible[0]?.id;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const canWrite = Boolean(list.data?.permissions.write);

  const create = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    setError('');
    try {
      const receipt = await apiRequest<{ result: { itemId: string } }>(scratchPath(project), { method: 'POST',
        body: { requestId: crypto.randomUUID(), title: String(data.get('title') ?? ''), notes: String(data.get('notes') ?? ''),
          ...(scopeOf(String(data.get('scope') ?? '')) ? { scope: scopeOf(String(data.get('scope'))) } : {}) } });
      setCreating(false);
      setReload(value => value + 1);
      onSelect(receipt.result.itemId);
    } catch (failure) { setError(errorText(failure)); }
  };

  return <div className="dsc" data-testid="design-scratch">
    <header className="dsc-head">
      <div>
        <h1>临时区 <span className="dsc-badge">非正式</span></h1>
        <p>把想法、方向稿和讨论先放在这里。这里的内容不算交付：不进验收，不能定稿、签收或交接；要交付时按正式流程发布。</p>
      </div>
      <div className="dsc-row">
        <MotionLink className="ep-button" to={`/design?${new URLSearchParams({ project, view: 'present', ...(selected ? { item: selected } : {}) })}`}
          title="按系统和模块整理好的只读展示页，可以复制链接给老板或评审"><Presentation />作品展示</MotionLink>
        {canWrite && <button type="button" className="ep-button ep-button--primary" onClick={() => setCreating(value => !value)}><Plus />新建临时稿</button>}
      </div>
    </header>
    {creating && <form className="dsc-create" onSubmit={event => { event.preventDefault(); void create(event.currentTarget); }}>
      <input name="title" required maxLength={120} placeholder="标题，例如：首页三种方向" aria-label="标题" />
      {(list.data?.systems.length ?? 0) > 0 && <ModuleSelect systems={list.data!.systems} name="scope" />}
      <textarea name="notes" rows={3} maxLength={20000} placeholder="先写想法：想试什么、为什么、拿不准的地方" aria-label="想法" />
      <div className="dsc-row"><button type="submit" className="ep-button ep-button--primary">建立</button>
        <button type="button" className="ep-button" onClick={() => setCreating(false)}>取消</button></div>
    </form>}
    {error && <p role="alert" className="dsc-error">{error}</p>}
    <div className="dsc-body">
      <nav className="dsc-list" aria-label="临时稿">
        {list.error ? <p role="alert" className="dsc-error">{list.error} <button type="button" className="ep-button" onClick={() => setReload(value => value + 1)}>重试</button></p>
          : list.loading && !list.data ? <ContentLoading label="正在读取临时区" variant="inline" />
          : !visible.length ? <p className="dsc-empty">{items.length ? '打开的临时稿都收起了。' : canWrite
            ? '临时区还是空的。点「新建临时稿」写下第一个想法；智能体也可以用 cdscli design scratch 写入。'
            : '临时区还是空的。出稿人或设计智能体写入后会出现在这里。'}</p>
          : visible.map(item => <button type="button" key={item.id} className="dsc-item" aria-current={item.id === selected || undefined} onClick={() => onSelect(item.id)}>
            <strong>{item.title}</strong>
            <span>{item.excerpt || '还没有写想法'}</span>
            <small>{scopeName(list.data?.systems ?? [], item.scope) ? `${scopeName(list.data!.systems, item.scope)} · ` : ''}{item.versions.length} 稿 · {item.commentCount} 条评论 · {designDate(item.updatedAt)}{item.status === 'archived' ? ' · 已收起' : ''}{item.promoted ? ` · 已转为 ${item.promoted.designId} V${item.promoted.version}` : ''}</small>
          </button>)}
        {items.some(item => item.status === 'archived') && <label className="dsc-toggle"><input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />显示已收起的</label>}
      </nav>
      {selected ? <ScratchDetail key={selected} project={project} itemId={selected} canWrite={canWrite} systems={list.data?.systems ?? []}
        canComment={Boolean(list.data?.permissions.comment)} onChanged={() => setReload(value => value + 1)} />
        : <section className="dsc-detail dsc-detail--empty"><p className="dsc-muted">选一份临时稿查看想法、稿件和讨论。</p></section>}
    </div>
  </div>;
}

function ScratchDetail({ project, itemId, canWrite, canComment, onChanged, systems }: {
  project: string; itemId: string; canWrite: boolean; canComment: boolean; onChanged: () => void; systems: DesignSystem[];
}) {
  const base = `${scratchPath(project)}/${encodeURIComponent(itemId)}`;
  const [reload, setReload] = useState(0);
  const read = usePlanningRead<DesignScratchItem>(base, reload);
  const item = read.data;
  const [draft, setDraft] = useState<{ title: string; notes: string; revision: number }>();
  const [viewing, setViewing] = useState<number>();
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (item && !draft) setDraft({ title: item.title, notes: item.notes, revision: item.revision }); }, [item, draft]);
  const current = viewing ?? item?.versions.at(-1)?.number;
  const dirty = Boolean(item && draft && (draft.title !== item.title || draft.notes !== item.notes));
  const theme = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

  const run = async (path: string, body: Record<string, unknown>, after?: () => void) => {
    setBusy(true); setError('');
    try {
      await apiRequest(`${base}${path}`, { method: 'POST', body: { requestId: crypto.randomUUID(), ...body } });
      after?.();
      setReload(value => value + 1);
      onChanged();
    } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  };
  const upload = async (file: File, label: string) => {
    if (file.size > 3.8 * 1048576) { setError('原型超过 3.8 MiB，请用 prototype-build.mjs 构建的单文件 HTML'); return; }
    await run('/versions', { html: await file.text(), ...(label.trim() ? { label: label.trim() } : {}) }, () => setViewing(undefined));
  };
  const records = useMemo(() => item?.records.slice().reverse() ?? [], [item]);

  if (read.error) return <section className="dsc-detail"><p role="alert" className="dsc-error">{read.error}</p></section>;
  if (!item || !draft) return <section className="dsc-detail"><ContentLoading label="正在读取临时稿" variant="table" /></section>;
  return <section className="dsc-detail" aria-label={item.title}>
    <div className="dsc-notes">
      {canWrite ? <input className="dsc-title" value={draft.title} maxLength={120} aria-label="标题" onChange={event => setDraft({ ...draft, title: event.target.value })} />
        : <h2 className="dsc-title">{item.title}</h2>}
      <div className="dsc-row dsc-meta">
        {canWrite && systems.length ? <ModuleSelect systems={systems} value={scopeValue(item.scope)} onChange={value => void run('/edit', {
          baseRevision: draft.revision, scope: scopeOf(value) }, () => setDraft({ ...draft, revision: draft.revision + 1 }))} />
          : <span className="dsc-muted">{scopeName(systems, item.scope) ?? '未归入模块'}</span>}
        <MotionLink className="ep-button" to={`/design?${new URLSearchParams({ project, view: 'present', item: item.id, ...(current ? { v: String(current) } : {}) })}`}><Presentation />展示</MotionLink>
      </div>
      <p className="dsc-muted">{item.id} · {item.author.label} 建于 {time(item.createdAt)}{item.designKey ? ` · ${item.designKey}` : ''}{item.designId ? ` · 关联 ${item.designId}` : ''}</p>
      {item.promoted && <p className="dsc-promoted">已转为正式稿件 {item.promoted.designId} V{item.promoted.version}（正式版本按完整门禁和真人自检发布）</p>}
      {canWrite ? <textarea className="dsc-notes-text" value={draft.notes} rows={4} maxLength={20000} aria-label="想法"
        placeholder="想法、取舍、待确认的问题都写在这里，每次保存都会留在过程记录里" onChange={event => setDraft({ ...draft, notes: event.target.value })} />
        : <div className="dsc-notes-text dsc-notes-read">{item.notes || '还没有写想法'}</div>}
      {canWrite && <div className="dsc-row">
        <button type="button" className="ep-button ep-button--primary" disabled={!dirty || busy} onClick={() => run('/edit', {
          baseRevision: draft.revision, ...(draft.title !== item.title ? { title: draft.title } : {}), ...(draft.notes !== item.notes ? { notes: draft.notes } : {}),
        }, () => setDraft({ ...draft, revision: draft.revision + 1 }))}><NotebookPen />保存修改</button>
        {dirty && <button type="button" className="ep-button" onClick={() => setDraft({ title: item.title, notes: item.notes, revision: item.revision })}>放弃修改</button>}
        {draft.revision !== item.revision && <button type="button" className="ep-button" onClick={() => setDraft({ title: item.title, notes: item.notes, revision: item.revision })}><RotateCcw />载入别人改过的版本</button>}
        <button type="button" className="ep-button dsc-push" disabled={busy} onClick={() => run('/status', { status: item.status === 'open' ? 'archived' : 'open' })}>
          <Archive />{item.status === 'open' ? '收起' : '重新打开'}</button>
      </div>}
    </div>

    <div className="dsc-versions">
      <div className="dsc-version-bar" role="tablist" aria-label="稿件版本">
        {item.versions.map(version => <button type="button" role="tab" key={version.number} aria-selected={version.number === current}
          onClick={() => setViewing(version.number)} title={version.note}>第 {version.number} 稿{version.label ? ` · ${version.label}` : ''}</button>)}
        {canWrite && <VersionUpload busy={busy} onUpload={upload} />}
      </div>
      {current ? <iframe className="dsc-frame" title={`${item.title} · 第 ${current} 稿`} sandbox="allow-scripts" referrerPolicy="no-referrer"
        src={apiUrl(`${base}/versions/${current}?theme=${theme}`)} />
        : <p className="dsc-empty dsc-frame">还没有稿件。{canWrite ? '上传一份单文件 HTML 原型（可以是 A、B、C 多个方向），每次上传都是新的一稿，旧稿保留。' : ''}</p>}
      {current && item.versions.find(row => row.number === current)?.note && <p className="dsc-muted">{item.versions.find(row => row.number === current)!.note}</p>}
    </div>

    <div className="dsc-side">
      <h3><MessageSquare />讨论</h3>
      {item.comments.length ? <ol className="dsc-comments">{item.comments.map(row => <li key={row.id}>
        <p>{row.body}</p><small>{row.by.label} · {time(row.at)}{row.versionNumber ? ` · 针对第 ${row.versionNumber} 稿` : ''}</small></li>)}</ol>
        : <p className="dsc-muted">还没有评论。</p>}
      {canComment && <form className="dsc-comment" onSubmit={event => { event.preventDefault(); if (comment.trim()) void run('/comments', { body: comment.trim(), ...(current ? { versionNumber: current } : {}) }, () => setComment('')); }}>
        <textarea value={comment} rows={3} maxLength={4000} aria-label="评论" placeholder={current ? `评论第 ${current} 稿` : '写评论'} onChange={event => setComment(event.target.value)} />
        <button type="submit" className="ep-button" disabled={busy || !comment.trim()}>发表</button>
      </form>}
      <h3>过程记录</h3>
      <ol className="dsc-records">{records.map((row, index) => <li key={`${row.at}-${index}`}>
        <span>{row.summary}</span><small>{row.by.label} · {time(row.at)}</small>
        {row.notes !== undefined && <details><summary>当时的想法</summary><p>{row.notes || '（清空）'}</p></details>}
      </li>)}</ol>
    </div>
    {error && <p role="alert" className="dsc-error dsc-detail-error">{error}</p>}
  </section>;
}

function VersionUpload({ busy, onUpload }: { busy: boolean; onUpload: (file: File, label: string) => Promise<void> }) {
  const [label, setLabel] = useState('');
  return <span className="dsc-upload">
    <input value={label} maxLength={40} placeholder="标签，如 A" aria-label="稿件标签" onChange={event => setLabel(event.target.value)} />
    <label className="ep-button" aria-disabled={busy || undefined}><FileUp />上传一稿
      <input type="file" accept=".html,text/html" hidden disabled={busy} onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void onUpload(file, label).then(() => setLabel(''));
      }} /></label>
  </span>;
}
