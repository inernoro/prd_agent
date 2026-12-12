// 临时稿详情：沿用正式稿件的页头、标签栏、画布和右栏，只保留「交付」。
// 临时稿不算交付：没有验收、记录、定稿、签收和交接；右栏只放基础属性、想法、讨论和过程。
import { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp, Link2, Monitor, Smartphone } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { MotionLink } from '@/components/layout/RouteMotion';
import { apiRequest } from '@/lib/api';
import { copyTextToClipboard } from '@/lib/clipboard';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import type { DesignScratchItem, DesignScratchList } from '../../../../src/shared/design-scratch';
import type { DesignModuleRef, DesignSystem } from '../../../../src/shared/design-workspace';
import { designPath, designPublisherLabel } from './design-ui';
import { scratchHref, scratchPrototype } from './DesignScratchCard';
import './design-scratch.css';

const devices = { desktop: { width: 1280, height: 800, name: '桌面' }, phone: { width: 390, height: 844, name: '手机' } } as const;
type Device = keyof typeof devices;
const time = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const errorText = (error: unknown) => (error as { message?: string })?.message ?? '操作没有完成，请重试';
const scopeValue = (scope?: DesignModuleRef) => scope ? `${scope.systemId}/${scope.moduleId}` : '';
const scopeOf = (value: string): DesignModuleRef | null => {
  const [systemId, moduleId] = value.split('/');
  return systemId && moduleId ? { systemId, moduleId } : null;
};
export const scratchModuleName = (systems: DesignSystem[], scope?: DesignModuleRef) => {
  const system = systems.find(row => row.id === scope?.systemId);
  const module = system?.modules.find(row => row.id === scope?.moduleId);
  return system && module ? `${system.name} / ${module.name}` : undefined;
};

export function DesignScratchDetail({ projectId, itemId, versionNumber, device, onChange, onHead }: {
  projectId: string; itemId: string; versionNumber?: number; device: Device; onChange: (fields: Record<string, string>) => void;
  /** 标题和状态显示在页面顶部的面包屑里，和正式稿件一致 */
  onHead?: (head: { title: string; promoted?: { version: number } } | undefined) => void;
}) {
  const base = `${designPath(projectId)}/scratch`;
  const path = `${base}/${encodeURIComponent(itemId)}`;
  const [reload, setReload] = useState(0);
  const read = usePlanningRead<DesignScratchItem>(path, reload);
  const list = usePlanningRead<DesignScratchList>(base, reload);
  const item = read.data?.id === itemId ? read.data : undefined;
  const systems = list.data?.systems ?? [];
  const canWrite = Boolean(list.data?.permissions.write);
  const canComment = Boolean(list.data?.permissions.comment);
  const current = item?.versions.find(row => row.number === versionNumber) ?? item?.versions.at(-1);
  const theme = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const [notes, setNotes] = useState<{ text: string; revision: number }>();
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (item && (!notes || notes.revision < item.revision)) setNotes({ text: item.notes, revision: item.revision }); }, [item, notes]);
  const records = useMemo(() => item?.records.slice().reverse() ?? [], [item]);
  useEffect(() => { onHead?.(item ? { title: item.title, promoted: item.promoted } : undefined); }, [item, onHead]);
  useEffect(() => () => onHead?.(undefined), [onHead]);

  const run = async (endpoint: string, body: Record<string, unknown>, after?: () => void) => {
    setBusy(true); setIssue('');
    try {
      await apiRequest(path + endpoint, { method: 'POST', body: { requestId: crypto.randomUUID(), ...body } });
      after?.();
      setReload(value => value + 1);
    } catch (failure) { setIssue(errorText(failure)); } finally { setBusy(false); }
  };
  const upload = async (file: File) => {
    if (file.size > 3.8 * 1048576) { setIssue('原型超过 3.8 MiB，请用 prototype-build.mjs 构建的单文件 HTML'); return; }
    await run('/versions', { html: await file.text() }, () => onChange({ v: '' }));
  };
  const share = () => {
    const url = new URL(scratchHref(projectId, itemId, current?.number), window.location.href);
    void copyTextToClipboard(url.href).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1600); });
  };

  if (read.error) return <p role="alert" className="dw-placeholder">{read.error}</p>;
  if (!item) return <ContentLoading label="正在打开临时稿" variant="table" />;
  const dirty = notes !== undefined && notes.text !== item.notes;
  return <>
    <header className="dw-head dw-head--draft dw-head--v18" data-scratch={item.id}>
      <div className="dw-draft-bar">
        <div className="dw-draft-heading">
          <h1 title={item.title}>{item.title}</h1>
          <span className="dw-status" data-state="scratch">{item.promoted ? `已转为正式稿件 V${item.promoted.version}` : '临时稿'}</span>
        </div>
        <div className="dw-tools dw-draft-actions">
          {item.versions.length > 0 && <select className="dw-version-select" aria-label="第几稿" value={current?.number}
            onChange={event => onChange({ v: event.target.value })}>
            {[...item.versions].reverse().map(row => <option key={row.number} value={row.number}>
              第 {row.number} 稿{row.label ? ` · ${row.label}` : ''}{row.number === item.versions.at(-1)?.number ? ' · 最新' : ''}</option>)}
          </select>}
          <div className="dw-segments" aria-label="设备">
            {(Object.keys(devices) as Device[]).map(value => <button key={value} type="button" aria-pressed={device === value} aria-label={devices[value].name}
              title={devices[value].name} onClick={() => onChange({ device: value === 'desktop' ? '' : value })}>{value === 'desktop' ? <Monitor /> : <Smartphone />}</button>)}
          </div>
          {canWrite && <label className="ep-button" aria-disabled={busy || undefined}><FileUp />上传一稿
            <input type="file" accept=".html,text/html" hidden disabled={busy} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void upload(file);
            }} /></label>}
          <button type="button" className="ep-button" onClick={share}><Link2 />{copied ? '已复制' : '复制链接'}</button>
        </div>
      </div>
      <div className="dw-draft-tabbar">
        <nav className="dw-tablinks" aria-label="稿件标签"><button type="button" className="dw-tab" aria-current="true">交付</button></nav>
        <span className="dw-scratch-limits">临时稿没有验收和记录，不能定稿或交接</span>
      </div>
    </header>
    {issue && <div className="dw-message ep-error" role="alert">{issue}</div>}
    <div className="dw-deliver">
      <div className="dw-canvas-slot">
        <ScratchStage key={`${item.id}/${current?.number}/${device}`} device={device} title={`${item.title} · 第 ${current?.number ?? 0} 稿`}
          src={current ? scratchPrototype(projectId, item.id, current.number, theme) : undefined} />
      </div>
      <aside className="dw-sp dw-scratch-side" aria-label="临时稿信息">
        <div className="dw-sp-body">
          <section className="dw-sp-sec">
            <h3>基础属性</h3>
            <dl className="dw-scratch-props">
              <dt>编号</dt><dd><code>{item.id}</code></dd>
              <dt>归属</dt><dd>{canWrite && systems.length ? <select aria-label="归属模块" value={scopeValue(item.scope)} disabled={busy}
                onChange={event => void run('/edit', { baseRevision: item.revision, scope: scopeOf(event.target.value) })}>
                <option value="">未归入模块</option>
                {systems.map(system => <optgroup key={system.id} label={system.name}>
                  {system.modules.map(module => <option key={module.id} value={`${system.id}/${module.id}`}>{module.name}</option>)}</optgroup>)}
              </select> : scratchModuleName(systems, item.scope) ?? '未归入模块'}</dd>
              <dt>出稿人</dt><dd>{designPublisherLabel(item.author.label)}</dd>
              <dt>稿数</dt><dd>{item.versions.length ? `${item.versions.length} 稿` : '还没有稿件'}</dd>
              <dt>更新</dt><dd>{time(item.updatedAt)}</dd>
              {item.promoted && <><dt>正式稿件</dt><dd><MotionLink className="ep-link" to={'/design?' + new URLSearchParams({ project: projectId, design: item.promoted.designId, version: String(item.promoted.version) })}>
                {item.promoted.designId} V{item.promoted.version}</MotionLink></dd></>}
            </dl>
            {current?.note && <p className="dw-scratch-note"><strong>这一稿：</strong>{current.note}</p>}
          </section>
          <section className="dw-sp-sec">
            <h3>想法</h3>
            {canWrite && notes ? <>
              <textarea className="dw-scratch-text" rows={5} maxLength={20000} aria-label="想法" value={notes.text}
                placeholder="想试什么、为什么、拿不准的地方" onChange={event => setNotes({ ...notes, text: event.target.value })} />
              {dirty && <div className="dw-row dw-scratch-acts">
                <button type="button" className="ep-button ep-button--primary" disabled={busy}
                  onClick={() => void run('/edit', { baseRevision: notes.revision, notes: notes.text })}>保存</button>
                <button type="button" className="ep-button" onClick={() => setNotes({ text: item.notes, revision: item.revision })}>放弃</button>
              </div>}
            </> : <p className="dw-scratch-read">{item.notes || '还没有写想法。'}</p>}
          </section>
          <section className="dw-sp-sec">
            <h3>讨论<small>{item.comments.length}</small></h3>
            {item.comments.length ? <ol className="dw-scratch-list">{item.comments.map(row => <li key={row.id}>
              <p>{row.body}</p><small>{designPublisherLabel(row.by.label)} · {time(row.at)}{row.versionNumber ? ` · 第 ${row.versionNumber} 稿` : ''}</small></li>)}</ol>
              : <p className="dw-muted">还没有讨论。</p>}
            {canComment && <form className="dw-scratch-comment" onSubmit={event => {
              event.preventDefault();
              if (comment.trim()) void run('/comments', { body: comment.trim(), ...(current ? { versionNumber: current.number } : {}) }, () => setComment(''));
            }}>
              <textarea rows={2} maxLength={4000} aria-label="评论" value={comment} placeholder={current ? `说说第 ${current.number} 稿` : '写评论'}
                onChange={event => setComment(event.target.value)} />
              <button type="submit" className="ep-button" disabled={busy || !comment.trim()}>发表</button>
            </form>}
          </section>
          <section className="dw-sp-sec">
            <h3>过程<small>{records.length}</small></h3>
            <ol className="dw-scratch-list dw-scratch-records">{records.map((row, index) => <li key={`${row.at}-${index}`}>
              <p>{row.summary}</p><small>{designPublisherLabel(row.by.label)} · {time(row.at)}</small>
              {row.notes !== undefined && <details><summary>当时的想法</summary><p>{row.notes || '（清空）'}</p></details>}
            </li>)}</ol>
          </section>
          {!item.promoted && <section className="dw-sp-sec">
            <h3>转为正式稿件</h3>
            <p className="dw-muted">选定方向后，设计智能体按正式流程发布（完整门禁和真人自检），发布成功后在这里登记，临时稿会指向正式版本。</p>
            {canWrite && <code className="dw-scratch-cmd">cdscli design scratch promote {item.id} --design &lt;稿件编号&gt; --version &lt;版本&gt;</code>}
          </section>}
          {canWrite && <section className="dw-sp-sec">
            <button type="button" className="ep-text-button" disabled={busy}
              onClick={() => void run('/status', { status: item.status === 'open' ? 'archived' : 'open' })}>
              {item.status === 'open' ? '收起这份临时稿（稿件库不再显示）' : '重新放回稿件库'}</button>
          </section>}
        </div>
      </aside>
    </div>
  </>;
}

/** 按设备逻辑宽度渲染原型再缩放进画布：桌面稿不挤成手机布局，手机稿居中 */
function ScratchStage({ src, device, title }: { src?: string; device: Device; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const logical = devices[device];
  const fitHeight = device === 'phone' && size && size.height >= 560;
  const scale = size ? Math.min(1, size.width / logical.width, fitHeight ? size.height / logical.height : Infinity) : 0;
  const height = device === 'phone' ? logical.height : size ? size.height / (scale || 1) : logical.height;
  return <div className="dw-scratch-stage" data-device={device} ref={box}>
    {!src ? <p className="dw-muted">还没有稿件。设计智能体用 release.mjs scratch 上传，或点右上角「上传一稿」。</p>
      : scale > 0 && <div className="dw-scratch-frame" style={{ width: `${logical.width * scale}px`, height: `${height * scale}px` }}>
        <iframe title={title} src={src} sandbox="allow-scripts" referrerPolicy="no-referrer"
          style={{ width: `${logical.width}px`, height: `${height}px`, transform: `scale(${scale})` }} />
      </div>}
  </div>;
}
