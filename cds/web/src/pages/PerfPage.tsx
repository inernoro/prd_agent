/**
 * 持续优化。三层同一套画法：全局看托管了多少系统、离目标差多少；点进系统或某类标准看哪些符合、哪些不符合；再点进接口看原因。
 * 数据由 CDS 转发时自动记下，这里没有任何需要先配置的步骤。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, ChevronDown, X } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { resolveScopedProjectId, useGlobalProjectScope, writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { HEALTH_GOAL, fmtMs, isSpeedKind, meetsGoal, okPercent, speedKinds, speedKindName, type SpeedItem, type SpeedKind, type SpeedOverview } from '../../../src/shared/speed';
import { usePlanningRead } from './engineering-planning/planning-ui';
import { SpeedDetailDialog } from './perf/SpeedDetail';
import { StandardsDialog } from './perf/SpeedStandards';
import { MemoryProgress } from './perf/MemoryProgress';
import { HealthRing, type RingPart } from './perf/HealthRing';
import { OkCurve } from './perf/SpeedChart';
import { SpeedLanes } from './perf/SpeedLanes';
import { nameOf, overBar, overText, splitPath } from './perf/speed-view';
import './perf/perf.css';

const REFRESH_MS = 30_000;

export function PerfPage() {
  const [params, setParams] = useSearchParams();
  const globalProjectScope = useGlobalProjectScope();
  const projectId = resolveScopedProjectId(params.get('project'), globalProjectScope);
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
  const kind = params.get('kind');
  const inKind: SpeedKind | '' = !projectId && isSpeedKind(kind) ? kind : '';
  const all = Array.isArray(data?.items) ? data.items : [];
  const items = inKind ? all.filter(i => i.kind === inKind) : all;
  const slow = items.filter(i => i.state === 'slow'), fixed = items.filter(i => i.state === 'fixed'), ok = items.filter(i => i.state === 'ok'), few = data?.few ?? 0;
  const percent = okPercent({ ok: items.length - slow.length, slow: slow.length }) ?? 0;
  const open = (i: SpeedItem) => go({ api: i.key, of: i.projectId === projectId ? '' : i.projectId });
  const from = projectId ? undefined : names;
  const systems = (Array.isArray(data?.projects) ? data.projects : []).map(p => {
    const mine = items.filter(i => i.projectId === p.id), bad = mine.filter(i => i.state === 'slow').length;
    return { ...p, n: mine.length, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }), curve: data?.systems?.find(s => s.id === p.id)?.curve ?? [] };
  }).sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || b.n - a.n);
  const active = systems.filter(s => s.percent !== null), idle = systems.filter(s => s.percent === null);
  const kinds = speedKinds.map(k => {
    const mine = items.filter(i => i.kind === k.kind), bad = mine.filter(i => i.state === 'slow').length;
    return { kind: k.kind, name: k.name, items: mine, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }) };
  });
  const parts: RingPart[] = projectId ? kinds.map(k => ({ id: k.kind, name: k.name, percent: k.percent })) : inKind ? active : systems;
  const points = inKind ? data?.kinds?.find(k => k.kind === inKind)?.curve ?? [] : data?.curve ?? [];
  const gapText = meetsGoal(percent) ? '已达标' : <>离目标还差 <b>{HEALTH_GOAL - percent}%</b></>;
  const worst = projectId ? [...kinds].sort((a, b) => b.slow - a.slow)[0] : active[0];

  const options = list.data?.projects ?? [];
  const mergedOptions = useMemo(() => {
    if (!projectId || options.some(p => p.id === projectId)) return options;
    return [{ id: projectId, name: names.get(projectId) ?? projectId }, ...options];
  }, [options, projectId, names]);
  const shell = (body: ReactNode) => <AppShell active="improvements" topbar={<TopBar left={<Crumb items={[
    { label: 'CDS', href: '/project-list' },
    { label: '持续优化' },
    {
      label: '',
      dropdown: (
        <TopBarProjectSwitcher
          ariaLabel="系统"
          allLabel="全部项目"
          value={projectId}
          projects={mergedOptions}
          loading={list.loading}
          onChange={next => go({ project: next, kind: '', api: '', of: '' })}
        />
      ),
    },
    ...(inKind ? [{ label: speedKindName(inKind) }] : []),
  ]} />} />} wide>
    <Workspace fluid className="sp">{body}</Workspace></AppShell>;

  if (!data && !read.error) return shell(<LoadingBlock label="正在读取接口耗时" />);
  return shell(<div className="sp-page" key={projectId + inKind}>
    <header className="sp-head">
      {(projectId || inKind) && <button type="button" className="cds-bl-fill sp-btn sp-back" onClick={() => { writeGlobalProjectScope(''); go({ project: '', kind: '', api: '', of: '' }); }}><ArrowLeft aria-hidden />全部项目</button>}
      {inKind ? <h1>{speedKindName(inKind)}</h1> : null}
      {data?.recording && <button type="button" className="cds-bl-fill sp-btn sp-std-btn" onClick={() => setStandards(true)}>什么算慢</button>}
    </header>
    {!inKind && <MemoryProgress key={projectId} project={projectId} reload={reload} range={params.get('memory')}
      select={memory => go({ memory })} />}
    {read.error && <p className="sp-error" role="alert">{read.error}</p>}
    {data && !data.recording && <Blank title="这台 CDS 还没开始记录" text="接上 Mongo 并打开访问日志后，会自动记下每个接口的耗时。" />}
    {data?.recording && items.length === 0 && <Blank title="还没有结论" text={few ? `${few} 个接口有人访问了，每个满 5 次就会出现在这里。` : '有人打开这个系统的预览后，接口耗时会自动出现在这里。'} />}
    {data?.recording && items.length > 0 && <>
      <section className="sp-hero">
        <HealthRing parts={parts} percent={percent} unit={projectId ? '类标准' : '个系统'} onOpen={id => projectId ? document.getElementById('sp-lanes')?.scrollIntoView({ behavior: 'smooth' }) : go({ project: id, kind: '' })} />
        <div className="sp-story">
          <h2>{projectId || inKind ? null : <><em>{systems.length}</em> 个系统，</>}{gapText}</h2>
          <p>{slow.length ? <>{items.length} 个接口里 {slow.length} 个慢，{projectId ? '主要是' : '主要在'}<button type="button" onClick={() => projectId ? undefined : go({ project: (worst as { id: string }).id, kind: '' })} disabled={!!projectId}>{worst.name}</button></> : `${items.length} 个接口都不慢`}</p>
          <OkCurve points={points} />
        </div>
      </section>
      {projectId || inKind ? <>
        <section className="sp-group" id="sp-lanes"><h2>{projectId ? '六类标准' : '各个系统'}</h2>
          <SpeedLanes onOpen={open} onLane={projectId ? undefined : id => go({ project: id, kind: '' })} lanes={projectId
            ? kinds.map(k => ({ id: k.kind, name: k.name, note: `标准 ${fmtMs(data.standards[k.kind])}${k.slow ? ` · ${k.slow} 个慢` : ''}`, items: k.items }))
            : active.map(s => ({ id: s.id, name: s.name, note: s.slow ? `${s.n} 个接口，${s.slow} 个慢` : `${s.n} 个接口`, items: items.filter(i => i.projectId === s.id) }))} />
        </section>
        {slow.length > 0 && <Group title="先改这些" n={slow.length}><SlowRows items={slow} names={from} onOpen={open} /></Group>}
        {fixed.length > 0 && <Group title="改好了" n={fixed.length}><div className="sp-plate"><OkRows items={fixed} names={from} onOpen={open} /></div></Group>}
        {ok.length > 0 && <Fold title="不慢" n={ok.length} start={false}><OkRows items={ok} names={from} onOpen={open} /></Fold>}
        {few > 0 && !inKind && <p className="sp-few">另有 {few} 个访问不到 5 次，还没有结论</p>}
      </> : <>
        <section className="sp-group" aria-label="六类标准"><h2>六类标准</h2>
          <ul className="sp-kinds">{kinds.map(k => <li key={k.kind}><KindTile name={k.name} std={fmtMs(data.standards[k.kind])} n={k.items.length} slow={k.slow} percent={k.percent} onOpen={() => go({ kind: k.kind })} /></li>)}</ul>
        </section>
        <section className="sp-group" aria-label="系统"><h2>在用的系统<b>{active.length}</b></h2>
          <SpeedLanes onOpen={open} onLane={id => go({ project: id })} lanes={active.map(s => ({ id: s.id, name: s.name, note: s.slow ? `${s.n} 个接口，${s.slow} 个慢` : `${s.n} 个接口`, items: items.filter(i => i.projectId === s.id), curve: s.curve }))} />
        </section>
        {idle.length > 0 && <Fold title="还没人访问" n={idle.length} start={idle.length <= 24}><ul className="sp-idle">{idle.map(s => <li key={s.id} title={s.name}>{s.name}</li>)}</ul></Fold>}
      </>}
    </>}
    {openKey && <SpeedDetailDialog projectId={openProject} projectName={names.get(openProject) ?? ''} endpoint={openKey} reload={reload}
      onClose={() => go({ api: '', of: '' })} onChanged={() => setReload(n => n + 1)} />}
    {data?.standards && <StandardsDialog open={standards} onOpenChange={setStandards} value={data.standards} canEdit={data.canEditStandards} onSaved={() => setReload(n => n + 1)} />}
  </div>);
}

/** 一类标准：过了目标是绿的勾，没过是红的叉，并说还差多少。 */
function KindTile({ name, std, n, slow, percent, onOpen }: { name: string; std: string; n: number; slow: number; percent: number | null; onOpen: () => void }) {
  const good = percent !== null && meetsGoal(percent);
  return <button type="button" className="sp-kind" data-tone={percent === null ? 'none' : good ? 'ok' : 'bad'} disabled={percent === null} onClick={onOpen}>
    <span className="sp-kind-head"><b>{name}</b>{percent !== null && (good ? <Check aria-label="达标" /> : <X aria-label="没达标" />)}</span>
    <strong>{percent ?? '—'}{percent !== null && <i>%</i>}</strong>
    <span className="sp-goal"><i style={{ width: `${percent ?? 0}%` }} /><u style={{ left: `${HEALTH_GOAL}%` }} /></span>
    <small><span>标准 {std}</span><span>{percent === null ? '没有数据' : slow ? `${slow} / ${n} 慢` : `${n} 个`}</span></small>
  </button>;
}

function Blank({ title, text }: { title: string; text: string }) {
  return <section className="sp-blank"><h2>{title}</h2><p>{text}</p></section>;
}

function Group({ title, n, children }: { title: string; n: number; children: ReactNode }) {
  return <section className="sp-group" aria-label={`${title} ${n} 个`}><h2>{title}<b>{n}</b></h2>{children}</section>;
}

function Fold({ title, n, start, children }: { title: string; n: number; start: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(start);
  return <section className="sp-plate sp-fold"><h2><button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><span>{title}<b>{n}</b></span><ChevronDown aria-hidden /></button></h2>{open && children}</section>;
}

interface RowsProps { items: SpeedItem[]; names?: Map<string, string>; onOpen: (i: SpeedItem) => void }

function Name({ item, names, std }: { item: SpeedItem; names?: Map<string, string>; std?: boolean }) {
  const n = nameOf(item.key), [head, tail] = splitPath(n.path), note = [n.tag, names?.get(item.projectId), std && `标准 ${fmtMs(item.std)}`].filter(Boolean).join(' · ');
  return <span className="sp-name"><code title={n.path}><span>{head}</span><b>{tail}</b></code>{note && <small>{note}</small>}</span>;
}
const says = (i: SpeedItem) => { const n = nameOf(i.key); return `${n.tag} ${n.path}，现在 ${fmtMs(i.now.p75)}，标准 ${fmtMs(i.std)}`; };

/** 慢的：左边缘是标准线，往右越长超得越多，刻度和上面的泳道一致，最该先改的在最上面。 */
function SlowRows({ items, names, onOpen }: RowsProps) {
  const { width, ticks } = overBar(items.map(i => i.now.p75 / i.std)), same = items.every(i => i.std === items[0].std);
  return <div className="sp-plate"><ol className="sp-slow">
    <li className="sp-slow-line" aria-hidden><span /><span /><i><b>{same ? `标准 ${fmtMs(items[0].std)}` : '标准线'}</b>{ticks.map(t => <em key={t.name} style={{ left: `${t.at}%` }}>{t.name}</em>)}</i></li>
    {items.map((i, k) => <li key={i.projectId + i.key}><button type="button" onClick={() => onOpen(i)} aria-label={says(i)}>
      <span className="sp-rank">{k + 1}</span>
      <Name item={i} names={names} std={!same} />
      <span className="sp-over"><i style={{ width: `${width(i.now.p75 / i.std)}%` }} /></span>
      <span className="sp-time"><b>{fmtMs(i.now.p75)}</b><small>{overText(i.now.p75 / i.std)}</small></span>
    </button></li>)}
  </ol></div>;
}

/** 不慢的：整条槽就是标准，用了多少填多少。改好的多一个改之前的数。 */
function OkRows({ items, names, onOpen }: RowsProps) {
  return <ul className="sp-fine">{items.map(i => <li key={i.projectId + i.key}><button type="button" onClick={() => onOpen(i)} aria-label={says(i)}>
    <Name item={i} names={names} />
    {i.was !== undefined && <s>{fmtMs(i.was)}</s>}
    <span className="sp-used"><i style={{ width: `${Math.min(100, Math.max(2, i.now.p75 / i.std * 100))}%` }} /></span>
    <b>{fmtMs(i.now.p75)}</b>
  </button></li>)}</ul>;
}
