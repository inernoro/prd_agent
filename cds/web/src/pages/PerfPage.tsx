/**
 * 持续优化。从头到尾只回答一个问题：什么叫慢，以及如何不慢。
 *
 * 三层清晰闭环：
 * 1. 全局总览：一眼看清托管了多少系统、整体趋势、离 95% 目标还差多少、最值得先改的慢点与系统健康榜；
 * 2. 应用/大类详情：按多网站与六类标准钻取，区分符合/不符合/待积累样本，支持一键生成项目分析报告给智能体；
 * 3. 单接口诊断：看 P50/P75/P95、30 天走势、慢因建议、改完影响哪些指标、何时生效与统计周期，一键复制给智能体。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, Check, ChevronDown, FileText, Globe,
  LayoutList, Minus, Search, SlidersHorizontal, Sparkles, TrendingDown, TrendingUp, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { resolveScopedProjectId, useGlobalProjectScope, writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { LoadingBlock } from '@/pages/cds-settings/components';
import {
  CARRY_DAYS, CURVE_DAYS, HEALTH_GOAL, MIN_SAMPLES, NOW_SAMPLES, REFRESH_MINUTES,
  fmtMs, isSpeedKind, meetsGoal, okPercent, speedKinds, speedKindName, splitKey, systemId,
  type SpeedItem, type SpeedKind, type SpeedOverview,
} from '../../../src/shared/speed';
import { usePlanningRead } from './engineering-planning/planning-ui';
import { SpeedDetailDialog } from './perf/SpeedDetail';
import { SpeedReportDialog } from './perf/SpeedReportDialog';
import { StandardsDialog } from './perf/SpeedStandards';
import { MemoryProgress } from './perf/MemoryProgress';
import { HealthRing, type RingPart } from './perf/HealthRing';
import { OkCurve } from './perf/SpeedChart';
import { SpeedLanes } from './perf/SpeedLanes';
import { FixedRows, OkRows, PendingSamplesList, PendingVerifyStrip, SlowRows } from './perf/SpeedRows';
import { SpeedSystems } from './perf/SpeedSystems';
import { fasterBy, fmtVisitsParts, sortSlowItems, trendDelta, type SlowSortMode } from './perf/speed-view';
import './perf/perf.css';

const REFRESH_MS = 30_000;
type EndpointTab = 'slow' | 'fixed' | 'ok' | 'few';
type SystemViewMode = 'board' | 'lanes';

export function PerfPage() {
  const [params, setParams] = useSearchParams();
  const globalProjectScope = useGlobalProjectScope();
  const projectId = resolveScopedProjectId(params.get('project'), globalProjectScope);
  const openKey = params.get('api') ?? '';
  const openProject = params.get('of') ?? projectId;
  const [reload, setReload] = useState(0);
  const [standards, setStandards] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [sortMode, setSortMode] = useState<SlowSortMode>('impact');
  const [systemView, setSystemView] = useState<SystemViewMode>('board');
  const [endpointTab, setEndpointTab] = useState<EndpointTab>('slow');
  const [kindFilter, setKindFilter] = useState<SpeedKind | ''>('');
  const [endpointQuery, setEndpointQuery] = useState('');
  const [showAllGlobalSlow, setShowAllGlobalSlow] = useState(false);

  const read = usePlanningRead<SpeedOverview>(projectId ? `/api/speed?project=${encodeURIComponent(projectId)}` : '/api/speed', reload);
  const list = usePlanningRead<{ projects: { id: string; name: string; aliasName?: string }[] }>('/api/projects', 0);
  const data = read.data;

  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setReload(n => n + 1); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    setKindFilter('');
    setEndpointQuery('');
    setEndpointTab('slow');
    setShowAllGlobalSlow(false);
  }, [projectId, params.get('site'), params.get('kind')]);

  const go = (next: Record<string, string>) => setParams(p => {
    const q = new URLSearchParams(p);
    for (const [k, v] of Object.entries(next)) if (v) q.set(k, v); else q.delete(k);
    return q;
  });

  const projects = Array.isArray(data?.projects) ? data.projects : [];
  const sites = Array.isArray(data?.systems) ? data.systems : [];
  const names = useMemo(() => new Map(sites.map(s => [s.id, s.name])), [sites]);
  const owner = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);

  const siteParam = projectId && sites.length > 1 ? params.get('site') ?? '' : '';
  const site = sites.find(s => siteParam && (s.site ?? '-') === siteParam);
  const visit = (id: string) => {
    const s = sites.find(x => x.id === id);
    if (s) go({ project: s.projectId, kind: '', site: s.site ?? (sites.some(x => x.projectId === s.projectId && x.site) ? '-' : '') });
  };
  const kind = params.get('kind');
  const inKind: SpeedKind | '' = !projectId && isSpeedKind(kind) ? kind : '';

  const all = Array.isArray(data?.items) ? data.items : [];
  const items = inKind ? all.filter(i => i.kind === inKind) : site ? all.filter(i => i.site === site.site) : all;
  const pendingSamples = useMemo(() => {
    const raw = Array.isArray(data?.pendingSamples) ? data.pendingSamples : [];
    return raw.filter(s => (!inKind || s.kind === inKind) && (!site || s.site === site.site));
  }, [data?.pendingSamples, inKind, site]);

  const slowRaw = items.filter(i => i.state === 'slow');
  const slow = useMemo(() => sortSlowItems(slowRaw, sortMode), [slowRaw, sortMode]);
  const pendingVerify = useMemo(() => slow.filter(i => !!i.pending), [slow]);
  const fixed = useMemo(() => [...items.filter(i => i.state === 'fixed')].sort((a, b) => (b.since ?? '').localeCompare(a.since ?? '') || fasterBy(b) - fasterBy(a)), [items]);
  const ok = items.filter(i => i.state === 'ok');
  const few = (site ?? data)?.few ?? 0;
  const percent = okPercent({ ok: items.length - slow.length, slow: slow.length }) ?? 0;
  const open = (i: SpeedItem) => go({ api: i.key, of: i.projectId === projectId ? '' : i.projectId });
  const from = projectId && (site || sites.length < 2) ? undefined : names;

  const systems = useMemo(() => sites.map(p => {
    const mine = items.filter(i => systemId(i.projectId, i.site) === p.id);
    const bad = mine.filter(i => i.state === 'slow').length;
    return { ...p, ownerName: owner.get(p.projectId), items: mine, n: mine.length, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }) };
  }).sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || b.slow - a.slow || b.n - a.n), [sites, items, owner]);

  const active = systems.filter(s => s.percent !== null);
  const idle = systems.filter(s => s.percent === null);

  const kinds = useMemo(() => speedKinds.map(k => {
    const mine = items.filter(i => i.kind === k.kind);
    const bad = mine.filter(i => i.state === 'slow').length;
    return { kind: k.kind, name: k.name, about: k.about, items: mine, slow: bad, percent: okPercent({ ok: mine.length - bad, slow: bad }) };
  }), [items]);

  const note = (s: { projectId: string; site?: string; n: number; slow: number }) =>
    `${s.site ? `${owner.get(s.projectId) ?? s.projectId} · ` : ''}${s.n} 个接口${s.slow ? `，${s.slow} 个慢` : ''}`;

  const parts: RingPart[] = projectId ? kinds.map(k => ({ id: k.kind, name: k.name, percent: k.percent })) : inKind ? active : systems;
  const points = inKind ? data?.kinds?.find(k => k.kind === inKind)?.curve ?? [] : (site ?? data)?.curve ?? [];
  const delta = useMemo(() => trendDelta(points), [points]);
  const gapText = meetsGoal(percent) ? '已达健康目标' : <>离 {HEALTH_GOAL}% 目标还差 <b>{HEALTH_GOAL - percent}%</b></>;
  const worstKind = [...kinds].sort((a, b) => b.slow - a.slow)[0];
  const worstSystem = [...active].sort((a, b) => b.slow - a.slow)[0];
  const currentProjectName = site?.name ?? projects.find(p => p.id === projectId)?.name ?? '当前项目';
  const totalVisits = (site ?? data)?.visits ?? 0;

  // 项目详情视图下的筛选结果（支持按六类标准 + 搜索词筛选）
  const qNorm = endpointQuery.trim().toLowerCase();
  const matchesFilter = (i: SpeedItem) => (!kindFilter || i.kind === kindFilter) && (!qNorm || i.key.toLowerCase().includes(qNorm));
  const filteredSlow = useMemo(() => slow.filter(matchesFilter), [slow, kindFilter, qNorm]);
  const filteredFixed = useMemo(() => fixed.filter(matchesFilter), [fixed, kindFilter, qNorm]);
  const filteredOk = useMemo(() => ok.filter(matchesFilter), [ok, kindFilter, qNorm]);
  const filteredPendingSamples = useMemo(() => pendingSamples.filter(s => (!kindFilter || s.kind === kindFilter) && (!qNorm || s.key.toLowerCase().includes(qNorm))), [pendingSamples, kindFilter, qNorm]);

  const activeTab: EndpointTab = endpointTab === 'slow' && !filteredSlow.length && filteredFixed.length && !qNorm && !kindFilter
    ? 'fixed' : endpointTab;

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

  if (!data && !read.error) return shell(<LoadingBlock label="正在汇总各系统真实性能数据" />);

  const avgFaster = fixed.length ? Math.round(fixed.reduce((n, i) => n + fasterBy(i), 0) / fixed.length) : 0;

  return shell(<div className="sp-page" key={projectId + siteParam + inKind}>
    <header className="sp-head">
      <div className="sp-head-left">
        {(projectId || inKind) && <button type="button" className="cds-bl-fill cds-touch-target sp-btn sp-back" onClick={() => { writeGlobalProjectScope(''); go({ project: '', kind: '', site: '', api: '', of: '' }); }}>
          <ArrowLeft aria-hidden />全部项目
        </button>}
        {inKind && <h1>{speedKindName(inKind)}<small>标准 {data?.standards ? fmtMs(data.standards[inKind]) : ''}</small></h1>}
        {projectId && sites.length > 1 && <div className="sp-sites cds-hscroll-clean" role="group" aria-label="项目内网站切换">
          {[{ id: '', name: `全部网站 (${sites.length})`, value: '', pct: okPercent({ ok: all.filter(i => i.state !== 'slow').length, slow: all.filter(i => i.state === 'slow').length }) },
            ...sites.map(s => {
              const mine = all.filter(i => systemId(i.projectId, i.site) === s.id);
              const bad = mine.filter(i => i.state === 'slow').length;
              return { id: s.id, name: s.name, value: s.site ?? '-', pct: okPercent({ ok: mine.length - bad, slow: bad }) };
            })].map(s => <button key={s.id} type="button" aria-pressed={s.value === (site ? siteParam : '')} onClick={() => go({ site: s.value })}>
              <span>{s.name}</span>{s.pct !== null && <em>{s.pct}%</em>}
            </button>)}
        </div>}
        {projectId && sites.length <= 1 && <span className="sp-single-site-note"><Globe aria-hidden />单网站模式（未声明独立入口时默认合为一个系统）</span>}
        {!projectId && !inKind && <nav className="sp-guide cds-hscroll-clean" aria-label="三步持续优化流程">
          <button type="button" onClick={() => setStandards(true)}><b>01</b>统一慢标准</button>
          <span aria-hidden>→</span>
          <button type="button" onClick={() => document.getElementById('sp-priority')?.scrollIntoView({ behavior: 'smooth' })}><b>02</b>定位最重慢点</button>
          <span aria-hidden>→</span>
          <button type="button" onClick={() => { if (slow[0]) open(slow[0]); else setStandards(true); }}><b>03</b>交给智能体改 · 满 {MIN_SAMPLES} 次自动回写</button>
        </nav>}
      </div>
      <div className="sp-head-actions">
        {data?.recording && <button type="button" className="cds-bl-fill cds-touch-target sp-btn" onClick={() => setStandards(true)}>
          <SlidersHorizontal aria-hidden />什么算慢 &amp; 周期
        </button>}
        {projectId && data?.recording && <Button size="sm" className="sp-primary-btn cds-touch-target" onClick={() => setReportOpen(true)}>
          <FileText aria-hidden />分析报告给智能体
        </Button>}
      </div>
    </header>

    {read.error && <p className="sp-error" role="alert">{read.error}</p>}
    {data && !data.recording && <Blank title="这台 CDS 还没开启性能记录" text="接上 MongoDB 并启用访问日志后，所有接入 CDS 的系统默认自动上报接口与页面耗时，无需任何业务配置。" />}
    {data?.recording && items.length === 0 && <Blank title="已默认开启自动采集，等待真实访问" text={few ? `已发现 ${few} 个接口有访问，每个满 ${MIN_SAMPLES} 次真实访问后即产出快慢结论。` : '无需任何配置，只要有人打开系统预览或调用接口，耗时数据就会自动出现在这里。'}>
      {pendingSamples.length > 0 && <div className="sp-blank-samples">
        <h3>已采集到以下接口（满 {MIN_SAMPLES} 次即出结论）</h3>
        <PendingSamplesList samples={pendingSamples.slice(0, 10)} names={from} />
      </div>}
    </Blank>}

    {data?.recording && items.length > 0 && <>
      <section className="sp-hero">
        <div className="sp-hero-ring">
          <HealthRing parts={parts} percent={percent} unit={projectId ? '类标准' : '个系统'} onOpen={id => {
            if (projectId) { setKindFilter(prev => prev === id ? '' : id as SpeedKind); document.getElementById('sp-workbench')?.scrollIntoView({ behavior: 'smooth' }); }
            else visit(id);
          }} />
        </div>
        <div className="sp-story">
          <div className="sp-story-top">
            <h2>{projectId || inKind ? <>{inKind ? speedKindName(inKind) : currentProjectName}，</> : <><em>{systems.length}</em> 个托管系统，</>}{gapText}</h2>
            {delta && <span className="sp-delta" data-tone={delta.tone}>
              {delta.tone === 'up' ? <TrendingUp aria-hidden /> : delta.tone === 'down' ? <TrendingDown aria-hidden /> : <Minus aria-hidden />}
              {delta.label}
            </span>}
          </div>
          <p className="sp-story-desc">
            {slow.length > 0 ? <>
              {items.length} 个已评估接口里 <b>{slow.length} 个慢</b>，{projectId ? '主要集中在 ' : '主要拖分在 '}
              {projectId && worstKind ? <button type="button" onClick={() => { setKindFilter(worstKind.kind); setEndpointTab('slow'); document.getElementById('sp-workbench')?.scrollIntoView({ behavior: 'smooth' }); }}>{worstKind.name}（{worstKind.slow} 个慢）</button>
                : worstSystem ? <button type="button" onClick={() => visit(worstSystem.id)}>{worstSystem.name}（{worstSystem.slow} 个慢）</button> : null}
            </> : <><Sparkles className="sp-inline-ico" aria-hidden />当前范围 {items.length} 个已评估接口全部符合全局标准</>}
          </p>
        </div>
        <div className="sp-hero-trend">
          {!projectId && slow.length > 0 && <div className="sp-story-cta">
            <Button size="sm" className="sp-primary-btn cds-touch-target" onClick={() => open(slow[0])}>
              第一步：先改影响最大的慢接口<ArrowRight aria-hidden />
            </Button>
            {!inKind && worstSystem && <button type="button" className="cds-bl-fill cds-touch-target sp-btn" onClick={() => visit(worstSystem.id)}>
              进入 {worstSystem.name} 详情
            </button>}
          </div>}
          <OkCurve points={points} />
        </div>
        <dl className="sp-facts">
          {projectId ? <Fact n={String(items.length)} unit="个" text={few ? `已纳入评估 · 另有 ${few} 个待满 ${MIN_SAMPLES} 次` : '已纳入评估接口'} />
            : <Fact n={String(systems.length)} unit="个" text={`${active.length} 个近期活跃 · ${idle.length} 个暂无访问`} />}
          <Fact n={String(slow.length)} unit="个" text={slow.length ? `超标待改 · 占 ${Math.round(slow.length / items.length * 100)}%` : '全部符合全局标准'} bad={slow.length > 0} />
          <Fact n={String(fixed.length)} unit="个" text={fixed.length ? `近 ${CURVE_DAYS} 天已改好 · 平均快 ${avgFaster}%` : `近 ${CURVE_DAYS} 天改好`} good={fixed.length > 0} />
          {!inKind ? (() => { const v = fmtVisitsParts(totalVisits); return <Fact n={v.value} unit={v.unit} text={`近 ${CURVE_DAYS} 天真实访问 · 零配置采集`} />; })()
            : <Fact n={fmtMs(data.standards[inKind])} unit="" text={`「${speedKindName(inKind)}」全局 P75 标准`} />}
        </dl>
        <button type="button" className="sp-hero-foot" onClick={() => setStandards(true)}>
          <span>统计口径：每 4 次超 1 次算慢（P75） · 近 2 天最近 {NOW_SAMPLES} 次算当前 · 新部署满 {MIN_SAMPLES} 次约 {REFRESH_MINUTES} 分钟刷新 · 趋势留 {CURVE_DAYS} 天（{CARRY_DAYS} 天无访问退出）</span>
          <b>查看与调整标准</b>
        </button>
      </section>

      <PendingVerifyStrip items={pendingVerify} names={from} onOpen={open} />

      {projectId ? <>
        <section className="sp-group" aria-label="六类标准">
          <div className="sp-group-head">
            <h2>六类标准<small>点击任意大类筛选下方接口</small></h2>
            {kindFilter && <button type="button" className="cds-bl-fill cds-touch-target sp-btn sp-btn-xs" onClick={() => setKindFilter('')}>查看全部大类</button>}
          </div>
          <ul className="sp-kinds">{kinds.map(k => <li key={k.kind}>
            <KindTile name={k.name} std={fmtMs(data.standards[k.kind])} n={k.items.length} slow={k.slow} percent={k.percent}
              active={kindFilter === k.kind} onOpen={() => setKindFilter(prev => prev === k.kind ? '' : k.kind)} />
          </li>)}</ul>
        </section>

        <section className="sp-group" id="sp-workbench" aria-label="接口清单">
          <div className="sp-group-head">
            <h2>{kindFilter ? `${speedKindName(kindFilter)} · 接口清单` : '接口与页面明细'}</h2>
            <div className="sp-workbench-tools">
              <div className="sp-seg cds-hscroll-clean" role="tablist" aria-label="状态筛选">
                <button type="button" role="tab" aria-selected={activeTab === 'slow'} onClick={() => setEndpointTab('slow')}>不符合标准<b>{filteredSlow.length}</b></button>
                <button type="button" role="tab" aria-selected={activeTab === 'fixed'} onClick={() => setEndpointTab('fixed')}>已改好<b>{filteredFixed.length}</b></button>
                <button type="button" role="tab" aria-selected={activeTab === 'ok'} onClick={() => setEndpointTab('ok')}>符合标准<b>{filteredOk.length}</b></button>
                <button type="button" role="tab" aria-selected={activeTab === 'few'} onClick={() => setEndpointTab('few')}>待积累<b>{few}</b></button>
              </div>
              <label className="cds-bl-fill sp-search">
                <Search aria-hidden />
                <input type="search" value={endpointQuery} onChange={e => setEndpointQuery(e.target.value)} placeholder="搜索接口路径..." aria-label="搜索接口路径" />
              </label>
              {activeTab === 'slow' && <select className="cds-bl-fill sp-sort" aria-label="慢接口排序方式" value={sortMode} onChange={e => setSortMode(e.target.value as SlowSortMode)}>
                <option value="impact">按综合影响排序</option>
                <option value="ratio">按超标倍数排序</option>
                <option value="recent">按最近变慢排序</option>
                <option value="visits">按近 30 天访问排序</option>
              </select>}
            </div>
          </div>

          {activeTab === 'slow' && (filteredSlow.length > 0
            ? <SlowRows items={filteredSlow} names={from} onOpen={open} />
            : <div className="sp-plate"><p className="sp-empty-inline">{qNorm || kindFilter ? '当前筛选下没有慢接口' : '当前项目没有慢接口，全部符合全局标准'}</p></div>)}
          {activeTab === 'fixed' && (filteredFixed.length > 0
            ? <FixedRows items={filteredFixed} names={from} onOpen={open} />
            : <div className="sp-plate"><p className="sp-empty-inline">近 {CURVE_DAYS} 天暂无从慢改到达标的记录</p></div>)}
          {activeTab === 'ok' && <div className="sp-plate">{filteredOk.length > 0
            ? <OkRows items={filteredOk} names={from} onOpen={open} />
            : <p className="sp-empty-inline">当前筛选下暂无已达标接口</p>}</div>}
          {activeTab === 'few' && <div className="sp-plate">
            <p className="sp-sample-note">以下接口已被 CDS 自动捕获，每个在近 {CARRY_DAYS} 天内攒满 {MIN_SAMPLES} 次访问后自动进入正式评估（最多展示前 30 条）。</p>
            <PendingSamplesList samples={filteredPendingSamples} names={from} />
          </div>}
        </section>

        <Fold title="六类标准耗时分布泳道" n={items.length} start={false}>
          <SpeedLanes onOpen={open} lanes={kinds.map(k => ({ id: k.kind, name: k.name, note: `标准 ${fmtMs(data.standards[k.kind])}${k.slow ? ` · ${k.slow} 个慢` : ''}`, items: k.items }))} />
        </Fold>
      </> : inKind ? <>
        <section className="sp-group" aria-label="涉及的系统">
          <div className="sp-group-head">
            <h2>涉及的系统<b>{active.length}</b></h2>
            <div className="sp-seg" role="group" aria-label="视图切换">
              <button type="button" aria-pressed={systemView === 'board'} onClick={() => setSystemView('board')}><LayoutList aria-hidden />健康榜</button>
              <button type="button" aria-pressed={systemView === 'lanes'} onClick={() => setSystemView('lanes')}>分布泳道</button>
            </div>
          </div>
          {systemView === 'board'
            ? <SpeedSystems systems={active} onVisit={visit} onOpenEndpoint={open} />
            : <SpeedLanes onOpen={open} onLane={visit} lanes={active.map(s => ({ id: s.id, name: s.name, note: note(s), items: s.items, curve: s.curve }))} />}
        </section>
        {slow.length > 0 && <section className="sp-group" id="sp-priority">
          <div className="sp-group-head">
            <h2>不符合标准<b>{slow.length}</b></h2>
            <select className="cds-bl-fill sp-sort" aria-label="慢接口排序方式" value={sortMode} onChange={e => setSortMode(e.target.value as SlowSortMode)}>
              <option value="impact">按综合影响排序</option>
              <option value="ratio">按超标倍数排序</option>
              <option value="recent">按最近变慢排序</option>
              <option value="visits">按近 30 天访问排序</option>
            </select>
          </div>
          <SlowRows items={slow} names={from} onOpen={open} />
        </section>}
        {fixed.length > 0 && <Group title="已改好" n={fixed.length}><FixedRows items={fixed} names={from} onOpen={open} /></Group>}
        {ok.length > 0 && <Fold title="符合标准" n={ok.length} start={false}><OkRows items={ok} names={from} onOpen={open} /></Fold>}
      </> : <>
        <section className="sp-group" aria-label="六类标准">
          <div className="sp-group-head">
            <h2>六类全局标准<small>点击大类查看哪些系统符合、哪些不符合</small></h2>
          </div>
          <ul className="sp-kinds">{kinds.map(k => <li key={k.kind}>
            <KindTile name={k.name} std={fmtMs(data.standards[k.kind])} n={k.items.length} slow={k.slow} percent={k.percent} onOpen={() => go({ kind: k.kind })} />
          </li>)}</ul>
        </section>

        {slow.length > 0 && <section className="sp-group" id="sp-priority" aria-label="优先优化慢点">
          <div className="sp-group-head">
            <h2>最急需优化<b>{slow.length}</b><small>点开任意一项看慢因与影响，一键交给智能体改</small></h2>
            <div className="sp-workbench-tools">
              <select className="cds-bl-fill sp-sort" aria-label="慢接口排序方式" value={sortMode} onChange={e => setSortMode(e.target.value as SlowSortMode)}>
                <option value="impact">按综合影响排序</option>
                <option value="ratio">按超标倍数排序</option>
                <option value="recent">按最近变慢排序</option>
                <option value="visits">按近 30 天访问排序</option>
              </select>
              {slow.length > 5 && <button type="button" className="cds-bl-fill cds-touch-target sp-btn sp-btn-xs" onClick={() => setShowAllGlobalSlow(v => !v)}>
                {showAllGlobalSlow ? '只看前 5 项' : `展开全部 ${Math.min(25, slow.length)} 项`}
              </button>}
            </div>
          </div>
          <SlowRows items={slow.slice(0, showAllGlobalSlow ? 25 : 5)} names={from} onOpen={open} />
        </section>}

        <section className="sp-group" aria-label="在用的系统">
          <div className="sp-group-head">
            <h2>在用的系统<b>{active.length}</b><small>点进任意系统查看应用详情与优化报告</small></h2>
            <div className="sp-seg" role="group" aria-label="系统视图切换">
              <button type="button" aria-pressed={systemView === 'board'} onClick={() => setSystemView('board')}><LayoutList aria-hidden />健康榜</button>
              <button type="button" aria-pressed={systemView === 'lanes'} onClick={() => setSystemView('lanes')}>分布泳道</button>
            </div>
          </div>
          {systemView === 'board'
            ? <SpeedSystems systems={active} onVisit={visit} onOpenEndpoint={open} />
            : <SpeedLanes onOpen={open} onLane={visit} lanes={active.map(s => ({ id: s.id, name: s.name, note: note(s), items: s.items, curve: s.curve }))} />}
        </section>

        {fixed.length > 0 && <Group title="近期已改好" n={fixed.length}><FixedRows items={fixed.slice(0, 8)} names={from} onOpen={open} /></Group>}
        {idle.length > 0 && <Fold title="已托管 · 暂无近期访问" n={idle.length} start={false}>
          <p className="sp-sample-note">以下系统已默认开启零配置性能采集，无需任何接入步骤，产生真实访问后自动移入上方列表。</p>
          <ul className="sp-idle">{idle.map(s => <li key={s.id} title={s.name}>{s.name}</li>)}</ul>
        </Fold>}
      </>}
    </>}

    {!inKind && <div className="sp-infra-wrap">
      <MemoryProgress key={projectId} project={projectId} reload={reload} range={params.get('memory')} select={memory => go({ memory })} />
    </div>}

    {openKey && (() => {
      const openSite = splitKey(openKey)?.site;
      const openSysId = systemId(openProject, openSite);
      const openSysName = names.get(openSysId) ?? owner.get(openProject) ?? '';
      const sysItems = all.filter(i => systemId(i.projectId, i.site) === openSysId);
      const primaryScope = !projectId && sysItems.length > 0
        ? { name: openSysName || '当前系统', items: sysItems }
        : { name: site?.name ?? projects.find(p => p.id === projectId)?.name ?? '全部系统', items: site ? all.filter(i => i.site === site.site) : all };
      return <SpeedDetailDialog
        projectId={openProject}
        projectName={openSysName}
        scope={primaryScope}
        globalScope={!projectId ? { name: '全部系统', items: all } : undefined}
        endpoint={openKey}
        reload={reload}
        onClose={() => go({ api: '', of: '' })}
        onChanged={() => setReload(n => n + 1)}
      />;
    })()}

    {projectId && reportOpen && <SpeedReportDialog
      open={reportOpen}
      onOpenChange={setReportOpen}
      projectId={projectId}
      projectName={currentProjectName}
      site={site ? siteParam : undefined}
      kind={kindFilter}
      reload={reload}
      onOpenEndpoint={key => go({ api: key, of: '' })}
    />}

    {data?.standards && <StandardsDialog open={standards} onOpenChange={setStandards} value={data.standards} canEdit={data.canEditStandards} onSaved={() => setReload(n => n + 1)} />}
  </div>);
}

/** 一类标准：过了目标是绿的勾，没过是红的叉，并说还差多少。 */
function KindTile({ name, std, n, slow, percent, active, onOpen }: { name: string; std: string; n: number; slow: number; percent: number | null; active?: boolean; onOpen: () => void }) {
  const good = percent !== null && meetsGoal(percent);
  return <button type="button" className="sp-kind" data-tone={percent === null ? 'none' : good ? 'ok' : 'bad'} data-active={active || undefined} disabled={percent === null} onClick={onOpen}>
    <span className="sp-kind-head"><b>{name}</b>{percent !== null && (good ? <Check aria-label="达标" /> : <X aria-label="没达标" />)}</span>
    <strong>{percent ?? '—'}{percent !== null && <i>%</i>}</strong>
    <span className="sp-goal"><i style={{ width: `${percent ?? 0}%` }} /><u style={{ left: `${HEALTH_GOAL}%` }} /></span>
    <small><span>标准 {std}</span><span>{percent === null ? '没有数据' : slow ? `${slow} / ${n} 慢` : `${n} 个全部达标`}</span></small>
  </button>;
}

/** 首屏底下的四个真实指标。 */
function Fact({ n, unit, text, good, bad }: { n: string; unit: string; text: string; good?: boolean; bad?: boolean }) {
  return <div data-good={good || undefined} data-bad={bad || undefined}><dt>{text}</dt><dd>{n}{unit && <i>{unit}</i>}</dd></div>;
}

function Blank({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return <section className="sp-blank"><h2>{title}</h2><p>{text}</p>{children}</section>;
}

function Group({ title, n, children }: { title: string; n: number; children: ReactNode }) {
  return <section className="sp-group" aria-label={`${title} ${n} 个`}><h2>{title}<b>{n}</b></h2>{children}</section>;
}

function Fold({ title, n, start, children }: { title: string; n: number; start: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(start);
  return <section className="sp-plate sp-fold"><h2><button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><span>{title}<b>{n}</b></span><ChevronDown aria-hidden /></button></h2>{open && children}</section>;
}
