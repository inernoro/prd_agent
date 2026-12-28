/**
 * 持续优化。一页回答三件事：整体有没有变好（曲线）、现在哪些慢、哪些已经改好。
 * 数据由 CDS 转发时自动记下，这里没有任何需要先配置的步骤。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { fmtMs, okPercent, type SpeedItem, type SpeedOverview } from '../../../src/shared/speed';
import { usePlanningRead } from './engineering-planning/planning-ui';
import { SpeedDetailDialog } from './perf/SpeedDetail';
import { StandardsDialog } from './perf/SpeedStandards';
import { OkCurve } from './perf/SpeedChart';
import { barScale, nameOf } from './perf/speed-view';
import './perf/perf.css';

const REFRESH_MS = 30_000;

export function PerfPage() {
  const [params, setParams] = useSearchParams();
  const projectId = params.get('project') ?? '';
  const openKey = params.get('api') ?? '';
  const openProject = params.get('of') ?? projectId;
  const [reload, setReload] = useState(0);
  const [standards, setStandards] = useState(false);
  // 项目下拉始终用全量，选中项目后只在前端筛，切换不用等。
  const read = usePlanningRead<SpeedOverview>(projectId ? `/api/speed?project=${encodeURIComponent(projectId)}` : '/api/speed', reload);
  const list = usePlanningRead<{ projects: { id: string; name: string; aliasName?: string }[] }>('/api/projects', 0);
  const data = read.data;

  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setReload(n => n + 1); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  const go = (next: Record<string, string>) => setParams(p => {
    const q = new URLSearchParams(p);
    for (const [k, v] of Object.entries(next)) if (v) q.set(k, v); else q.delete(k);
    return q;
  });
  const names = useMemo(() => new Map((Array.isArray(data?.projects) ? data.projects : []).map(p => [p.id, p.name])), [data]);
  const by = (state: SpeedItem['state']) => (Array.isArray(data?.items) ? data.items : []).filter(i => i.state === state);
  const slow = by('slow'), fixed = by('fixed'), ok = by('ok'), few = data?.few ?? 0;
  const counted = slow.length + fixed.length + ok.length;
  const percent = okPercent({ ok: counted - slow.length, slow: slow.length });
  const open = (i: SpeedItem) => go({ api: i.key, of: i.projectId === projectId ? '' : i.projectId });
  const rows = (items: SpeedItem[]) => <Rows items={items} names={projectId ? undefined : names} onOpen={open} />;

  const options = list.data?.projects ?? [];
  const shell = (body: ReactNode) => <AppShell active="improvements" topbar={<TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '持续优化' }]} />} />} wide>
    <Workspace fluid className="sp">{body}</Workspace></AppShell>;

  if (!data && !read.error) return shell(<LoadingBlock label="正在读取接口耗时" />);
  return shell(<div className="sp-page">
    <header className="sp-head">
      <span className="sp-pick"><select aria-label="项目" value={projectId} onChange={e => go({ project: e.target.value, api: '', of: '' })}>
        <option value="">全部项目</option>
        {projectId && !options.some(p => p.id === projectId) && <option value={projectId}>{names.get(projectId) ?? projectId}</option>}
        {options.map(p => <option key={p.id} value={p.id}>{p.aliasName || p.name}</option>)}
      </select></span>
      {data?.recording && <button type="button" className="cds-bl-fill sp-btn" onClick={() => setStandards(true)}>什么算慢</button>}
    </header>
    {read.error && <p className="sp-error" role="alert">{read.error}</p>}
    {data && !data.recording && <Blank title="这台 CDS 还没开始记录" text="接上 Mongo 并打开访问日志后，会自动记下每个接口的耗时。" />}
    {data?.recording && counted === 0 && <Blank title="还没有结论" text={few ? `${few} 个接口有人访问了，每个满 5 次就会出现在这里。` : '有人打开这个项目的预览后，接口耗时会自动出现在这里。'} />}
    {data?.recording && counted > 0 && <>
      <section className="sp-hero">
        <div className="sp-score">
          <strong>{percent}<i>%</i></strong>
          <span>{slow.length ? <>{counted} 个接口里 <b>{slow.length} 个慢</b></> : `${counted} 个接口都不慢`}</span>
        </div>
        <OkCurve points={data.curve} />
      </section>
      {slow.length > 0 && <Group title="慢" n={slow.length}>{rows(slow)}</Group>}
      {fixed.length > 0 && <Group title="改好了" n={fixed.length}>{rows(fixed)}</Group>}
      {ok.length > 0 && <Fold key={`ok${projectId}`} title="不慢" n={ok.length} start={slow.length + fixed.length === 0}>{rows(ok)}</Fold>}
      {few > 0 && <p className="sp-few">另有 {few} 个访问不到 5 次，还没有结论</p>}
    </>}
    {openKey && <SpeedDetailDialog projectId={openProject} projectName={names.get(openProject) ?? ''} endpoint={openKey} reload={reload}
      onClose={() => go({ api: '', of: '' })} onChanged={() => setReload(n => n + 1)} />}
    {data?.standards && <StandardsDialog open={standards} onOpenChange={setStandards} value={data.standards} canEdit={data.canEditStandards} onSaved={() => setReload(n => n + 1)} />}
  </div>);
}

function Blank({ title, text }: { title: string; text: string }) {
  return <section className="sp-blank"><h2>{title}</h2><p>{text}</p></section>;
}

function Group({ title, n, children }: { title: string; n: number; children: ReactNode }) {
  return <section className="sp-group" aria-label={`${title} ${n} 个`}><h2>{title}<b>{n}</b></h2>{children}</section>;
}

function Fold({ title, n, start, children }: { title: string; n: number; start: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(start);
  return <section className="sp-group"><h2><button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{title}<b>{n}</b><ChevronDown aria-hidden /></button></h2>{open && children}</section>;
}

/** 一行一个接口：名字、长条、耗时。竖线是标准，过线就是慢。 */
function Rows({ items, names, onOpen }: { items: SpeedItem[]; names?: Map<string, string>; onOpen: (i: SpeedItem) => void }) {
  const scale = barScale(items);
  return <ul className="sp-rows">{items.map(i => {
    const n = nameOf(i.key);
    return <li key={i.projectId + i.key}><button type="button" className="sp-row" data-state={i.state} onClick={() => onOpen(i)}
      aria-label={`${n.tag} ${n.path}，现在 ${fmtMs(i.now.p75)}，标准 ${fmtMs(i.std)}`}>
      <span className="sp-name"><code>{n.path}</code><small>{[n.tag, names?.get(i.projectId)].filter(Boolean).join(' · ')}</small></span>
      <span className="sp-bar"><i style={{ width: `${scale.width(i.now.p75 / i.std)}%` }} /><u style={{ left: `${scale.standard}%` }} /></span>
      <span className="sp-time">{i.was !== undefined && <s>{fmtMs(i.was)}</s>}<b>{fmtMs(i.now.p75)}</b><small>标准 {fmtMs(i.std)}</small></span>
    </button></li>;
  })}</ul>;
}
