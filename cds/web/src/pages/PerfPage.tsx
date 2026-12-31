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
import { CURVE_DAYS, HEALTH_GOAL, MIN_SAMPLES, NOW_SAMPLES, fmtMs, isSpeedKind, meetsGoal, okPercent, speedKinds, speedKindName, splitKey, systemId, type SpeedItem, type SpeedKind, type SpeedOverview } from '../../../src/shared/speed';
import { usePlanningRead } from './engineering-planning/planning-ui';
import { SpeedDetailDialog } from './perf/SpeedDetail';
import { StandardsDialog } from './perf/SpeedStandards';
import { MemoryProgress } from './perf/MemoryProgress';
import { HealthRing, type RingPart } from './perf/HealthRing';
import { OkCurve } from './perf/SpeedChart';
import { SpeedLanes } from './perf/SpeedLanes';
import { FixedRows, OkRows, SlowRows } from './perf/SpeedRows';
import { fasterBy } from './perf/speed-view';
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
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  const sites = Array.isArray(data?.systems) ? data.systems : [];
  const names = useMemo(() => new Map(sites.map(s => [s.id, s.name])), [sites]);
  // 项目里有几个网站时，可以只看其中一个；主站用 - 表示。
  const siteParam = projectId && sites.length > 1 ? params.get('site') ?? '' : '';
  const site = sites.find(s => siteParam && (s.site ?? '-') === siteParam);
  const visit = (id: string) => { const s = sites.find(x => x.id === id); if (s) go({ project: s.projectId, kind: '', site: s.site ?? (sites.some(x => x.projectId === s.projectId && x.site) ? '-' : '') }); };
  const kind = params.get('kind');
  const inKind: SpeedKind | '' = !projectId && isSpeedKind(kind) ? kind : '';
  const all = Array.isArray(data?.items) ? data.items : [];
  const items = inKind ? all.filter(i => i.kind === inKind) : site ? all.filter(i => i.site === site.site) : all;
  const slow = items.filter(i => i.state === 'slow'), fixed = items.filter(i => i.state === 'fixed'), ok = items.filter(i => i.state === 'ok'), few = (site ?? data)?.few ?? 0;
  const percent = okPercent({ ok: items.length - slow.length, slow: slow.length }) ?? 0;
  const open = (i: SpeedItem) => go({ api: i.key, of: i.projectId === projectId ? '' : i.projectId });
  const from = projectId && (site || sites.length < 2) ? undefined : names;
  const systems = sites.map(p => {
    const mine = items.filter(i => systemId(i.projectId, i.site) === p.id), bad = mine.filter(i => i.state === 'slow').length;
    return { ...p, n: mine.length, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }) };
  }).sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || b.n - a.n);
  const active = systems.filter(s => s.percent !== null), idle = systems.filter(s => s.percent === null);
  const kinds = speedKinds.map(k => {
    const mine = items.filter(i => i.kind === k.kind), bad = mine.filter(i => i.state === 'slow').length;
    return { kind: k.kind, name: k.name, items: mine, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }) };
  });
  const owner = new Map(projects.map(p => [p.id, p.name]));
  const note = (s: { projectId: string; site?: string; n: number; slow: number }) => `${s.site ? `${owner.get(s.projectId) ?? s.projectId} · ` : ''}${s.n} 个接口${s.slow ? `，${s.slow} 个慢` : ''}`;
  const parts: RingPart[] = projectId ? kinds.map(k => ({ id: k.kind, name: k.name, percent: k.percent })) : inKind ? active : systems;
  const points = inKind ? data?.kinds?.find(k => k.kind === inKind)?.curve ?? [] : (site ?? data)?.curve ?? [];
  const gapText = meetsGoal(percent) ? '已达标' : <>离目标还差 <b>{HEALTH_GOAL - percent}%</b></>;
  const worst = projectId ? [...kinds].sort((a, b) => b.slow - a.slow)[0] : [...active].sort((a, b) => b.slow - a.slow)[0];

  const options = list.data?.projects ?? [];
  const mergedOptions = useMemo(() => {
    if (!projectId || options.some(p => p.id === projectId)) return options;
    return [{ id: projectId, name: projects.find(p => p.id === projectId)?.name ?? projectId }, ...options];
  }, [options, projectId, projects]);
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
          onChange={next => go({ project: next, kind: '', site: '', api: '', of: '' })}
        />
      ),
    },
    ...(inKind ? [{ label: speedKindName(inKind) }] : []),
  ]} />} />} wide>
    <Workspace fluid className="sp">{body}</Workspace></AppShell>;

  if (!data && !read.error) return shell(<LoadingBlock label="正在读取接口耗时" />);
  return shell(<div className="sp-page" key={projectId + siteParam + inKind}>
    <header className="sp-head">
      {(projectId || inKind) && <button type="button" className="cds-bl-fill sp-btn sp-back" onClick={() => { writeGlobalProjectScope(''); go({ project: '', kind: '', site: '', api: '', of: '' }); }}><ArrowLeft aria-hidden />全部项目</button>}
      {inKind ? <h1>{speedKindName(inKind)}</h1> : null}
      {projectId && sites.length > 1 && <div className="sp-sites" role="group" aria-label="网站">{[{ id: '', name: '全部', value: '' }, ...sites.map(s => ({ id: s.id, name: s.name, value: s.site ?? '-' }))].map(s =>
        <button key={s.id} type="button" aria-pressed={s.value === (site ? siteParam : '')} onClick={() => go({ site: s.value })}>{s.name}</button>)}</div>}
      {data?.recording && <button type="button" className="cds-bl-fill sp-btn sp-std-btn" onClick={() => setStandards(true)}>什么算慢</button>}
    </header>
    {!inKind && <MemoryProgress key={projectId} project={projectId} reload={reload} range={params.get('memory')}
      select={memory => go({ memory })} />}
    {read.error && <p className="sp-error" role="alert">{read.error}</p>}
    {data && !data.recording && <Blank title="这台 CDS 还没开始记录" text="接上 Mongo 并打开访问日志后，会自动记下每个接口的耗时。" />}
    {data?.recording && items.length === 0 && <Blank title="还没有结论" text={few ? `${few} 个接口有人访问了，每个满 5 次就会出现在这里。` : '有人打开这个系统的预览后，接口耗时会自动出现在这里。'} />}
    {data?.recording && items.length > 0 && <>
      <section className="sp-hero">
        <HealthRing parts={parts} percent={percent} unit={projectId ? '类标准' : '个系统'} onOpen={id => projectId ? document.getElementById('sp-lanes')?.scrollIntoView({ behavior: 'smooth' }) : visit(id)} />
        <div className="sp-story">
          <h2>{projectId || inKind ? null : <><em>{systems.length}</em> 个系统，</>}{gapText}</h2>
          <p>{slow.length ? <>{items.length} 个接口里 {slow.length} 个慢，{projectId ? '主要是' : '主要在'}<button type="button" onClick={() => projectId ? undefined : visit((worst as { id: string }).id)} disabled={!!projectId}>{worst.name}</button></> : `${items.length} 个接口都不慢`}</p>
          <OkCurve points={points} />
        </div>
        <dl className="sp-facts">
          {!inKind && <Fact n={((site ?? data).visits ?? 0).toLocaleString('zh-CN')} unit="次" text={`真实访问，近 ${CURVE_DAYS} 天`} />}
          <Fact n={String(fixed.length)} unit="个" text={fixed.length ? `已改好，平均快 ${Math.round(fixed.reduce((n, i) => n + fasterBy(i), 0) / fixed.length)}%` : `近 ${CURVE_DAYS} 天改好`} good={fixed.length > 0} />
          <Fact n={String(NOW_SAMPLES)} unit="次" text="最近的访问，算现在的快慢" />
          <Fact n={String(MIN_SAMPLES)} unit="次" text="新版本攒满这些访问就更新" />
        </dl>
      </section>
      {projectId || inKind ? <>
        <section className="sp-group" id="sp-lanes"><h2>{projectId ? '六类标准' : '各个系统'}</h2>
          <SpeedLanes onOpen={open} onLane={projectId ? undefined : visit} lanes={projectId
            ? kinds.map(k => ({ id: k.kind, name: k.name, note: `标准 ${fmtMs(data.standards[k.kind])}${k.slow ? ` · ${k.slow} 个慢` : ''}`, items: k.items }))
            : active.map(s => ({ id: s.id, name: s.name, note: note(s), items: items.filter(i => systemId(i.projectId, i.site) === s.id) }))} />
        </section>
        {slow.length > 0 && <Group title="先改这些" n={slow.length}><SlowRows items={slow} names={from} onOpen={open} /></Group>}
        {fixed.length > 0 && <Group title="改好了" n={fixed.length}><FixedRows items={fixed} names={from} onOpen={open} /></Group>}
        {ok.length > 0 && <Fold title="不慢" n={ok.length} start={false}><OkRows items={ok} names={from} onOpen={open} /></Fold>}
        {few > 0 && !inKind && <p className="sp-few">另有 {few} 个访问不到 5 次，还没有结论</p>}
      </> : <>
        <section className="sp-group" aria-label="六类标准"><h2>六类标准</h2>
          <ul className="sp-kinds">{kinds.map(k => <li key={k.kind}><KindTile name={k.name} std={fmtMs(data.standards[k.kind])} n={k.items.length} slow={k.slow} percent={k.percent} onOpen={() => go({ kind: k.kind })} /></li>)}</ul>
        </section>
        <section className="sp-group" aria-label="系统"><h2>在用的系统<b>{active.length}</b></h2>
          <SpeedLanes onOpen={open} onLane={visit} lanes={active.map(s => ({ id: s.id, name: s.name, note: note(s), items: items.filter(i => systemId(i.projectId, i.site) === s.id), curve: s.curve }))} />
        </section>
        {fixed.length > 0 && <Group title="改好了" n={fixed.length}><FixedRows items={[...fixed].sort((a, b) => (b.since ?? '').localeCompare(a.since ?? '') || fasterBy(b) - fasterBy(a)).slice(0, 8)} names={from} onOpen={open} /></Group>}
        {idle.length > 0 && <Fold title="还没人访问" n={idle.length} start={idle.length <= 24}><ul className="sp-idle">{idle.map(s => <li key={s.id} title={s.name}>{s.name}</li>)}</ul></Fold>}
      </>}
    </>}
    {openKey && <SpeedDetailDialog projectId={openProject} projectName={names.get(systemId(openProject, splitKey(openKey)?.site)) ?? ''} scope={{ name: site?.name ?? projects.find(p => p.id === projectId)?.name ?? '全部系统', items: site ? all.filter(i => i.site === site.site) : all }} endpoint={openKey} reload={reload}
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

/** 首屏底下的四个数：数据从哪来、改了多少、多久算一次。 */
function Fact({ n, unit, text, good }: { n: string; unit: string; text: string; good?: boolean }) {
  return <div data-good={good || undefined}><dt>{text}</dt><dd>{n}<i>{unit}</i></dd></div>;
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
