import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowRight, Gauge, LoaderCircle, Plus, RefreshCw, Square } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { apiRequest } from '@/lib/api';
import { perfCategories, perfCategory, perfLevels, PERF_COUNTED_LEVEL, PERF_STANDARD_VERSION, type PerfProjectSummary } from '../../../src/shared/perf';
import { usePlanningRead, workspaceProjects, type WorkspaceProjectList } from './engineering-planning/planning-ui';
import { CategoryBars, CategoryDots, PassGauge, Spark, StandardStrip } from './perf/PerfCharts';
import { EndpointDossier, Ruling, SnapshotDialog } from './perf/PerfDialogs';
import { ReleasesView, RoundDialog, RoundsView } from './perf/PerfRounds';
import {
  categoryViews, fx, levelName, ms, pct, perfRow, shortPath, signedPct, summarize, when,
  type PerfCategoryView, type PerfJobView, type PerfProjectView, type PerfRow,
} from './perf/perf-model';
import './perf/perf.css';

type View = 'overview' | 'endpoints' | 'rounds' | 'releases' | 'standard' | 'disputes';
type Filter = 'all' | 'over' | 'faster' | 'slower' | 'in' | 'out' | 'dispute' | 'uncounted';
const viewLabels: Record<View, string> = { overview: '概览', endpoints: '接口', rounds: '优化轮次', releases: '发布验证', standard: '速度标准', disputes: '分类裁决' };
const filterLabels: Record<Filter, string> = {
  all: '全部', over: '超标', faster: '变快', slower: '变慢', in: '新达标', out: '新超标', dispute: '争议', uncounted: '未计入',
};
const matches = (r: PerfRow, f: Filter) => f === 'all' || (f === 'over' && r.tone === 'bad') || (f === 'faster' && (r.delta ?? 0) <= -0.1)
  || (f === 'slower' && (r.delta ?? 0) >= 0.1) || (f === 'in' && r.crossed === 'in') || (f === 'out' && r.crossed === 'out')
  || (f === 'dispute' && r.tone === 'warn') || (f === 'uncounted' && !r.counted && r.tone !== 'warn');

function Glyph({ row }: { row: PerfRow }) {
  return <span className="pf-glyph" data-tone={row.tone} data-counted={row.counted} aria-hidden="true" />;
}

function EndpointRow({ row, count, onPick }: { row: PerfRow; count: number; onPick: (key: string) => void }) {
  return <button type="button" className="pf-ep" data-tone={row.tone} onClick={() => onPick(row.e.key)} title={`${row.e.method} ${row.e.path}`}>
    <Glyph row={row} />
    <span className="pf-ep-name pf-mono">{shortPath(row.e.path)}</span>
    <Spark row={row} count={count} />
    <span className="pf-ep-ratio"><small>{row.before !== undefined ? fx(row.before) : row.counted ? '新' : '自报'}</small>
      <ArrowRight aria-hidden /><b data-tone={row.counted ? row.tone : 'none'}>{fx(row.now)}</b></span>
  </button>;
}

function CategoryPanel({ c, count, onPick, onMore }: { c: PerfCategoryView; count: number; onPick: (key: string) => void; onMore: () => void }) {
  const rows = c.rows.slice().sort((a, b) => (b.now ?? 0) - (a.now ?? 0));
  const known = c.trend.filter(v => v !== null) as number[];
  const change = known.length > 1 ? known[known.length - 1] - known[known.length - 2] : undefined;
  return <section className="pf-card pf-cat">
    <header className="pf-cat-head">
      <b>{c.name}</b><span className="pf-chip">≤ {ms(c.thresholdMs)}</span>
      <span className="pf-cat-counts"><i data-tone="ok" />{c.passing}<i data-tone="bad" />{c.counted - c.passing}</span>
      {change !== undefined && Math.abs(change) >= 0.005 && <span className="pf-delta" data-tone={change > 0 ? 'ok' : 'bad'}>{change > 0 ? '+' : ''}{Math.round(change * 100)} pp</span>}
    </header>
    <CategoryBars trend={c.trend} />
    <div className="pf-cat-rate"><span>{c.trend.length > 1 ? '历次达标率' : '达标率'}</span><b>{c.counted ? pct(c.passing / c.counted) : '未计入'}</b></div>
    <CategoryDots rows={rows} onPick={onPick} />
    <div className="pf-eps">
      <div className="pf-ep-h"><span>接口</span><span>走势</span><span>上次 → 现在</span></div>
      {rows.slice(0, 3).map(r => <EndpointRow key={r.e.key} row={r} count={count} onPick={onPick} />)}
      <div className="pf-ep-f">{rows.length > 3 ? <button type="button" onClick={onMore}>还有 {rows.length - 3} 个接口</button> : <span>共 {rows.length} 个接口</span>}</div>
    </div>
  </section>;
}

function ChangeBars({ rows, onPick }: { rows: PerfRow[]; onPick: (key: string) => void }) {
  const max = Math.max(0.5, ...rows.map(r => Math.abs(r.delta!)));
  return <div className="pf-change">
    {rows.map(r => <button type="button" key={r.e.key} className="pf-change-row" onClick={() => onPick(r.e.key)} title={r.e.path}>
      <span className="pf-mono">{shortPath(r.e.path)}</span>
      <span className="pf-change-track"><i data-tone={r.delta! < 0 ? 'ok' : 'bad'} style={{ width: `${Math.min(50, Math.abs(r.delta!) / max * 50)}%` }} /></span>
      <b data-tone={r.delta! < 0 ? 'ok' : 'bad'}>{signedPct(r.delta)}</b>
    </button>)}
  </div>;
}

function JobStatus({ job, canWrite, onCancel }: { job: PerfJobView; canWrite: boolean; onCancel: () => void }) {
  const running = job.state === 'running';
  const elapsed = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
  const eta = running && job.done > 0 ? Math.round(elapsed / job.done * (job.total - job.done)) : undefined;
  return <div className="pf-job" data-state={job.state} role="status">
    <div className="pf-job-head">
      {running ? <LoaderCircle className="pf-spin" aria-hidden /> : <Gauge aria-hidden />}
      <b>{running ? `CDS 正在复测 ${job.branch}` : job.message ?? '复测已结束'}</b>
      {running && canWrite && <button type="button" className="pf-btn pf-btn--ghost" onClick={onCancel}><Square aria-hidden />停止</button>}
    </div>
    <div className="pf-job-bar"><i style={{ width: `${job.total ? job.done / job.total * 100 : 0}%` }} /></div>
    <small>{job.done}/{job.total} 个接口 · 已用 {elapsed} s{eta !== undefined ? ` · 预计还需约 ${eta} s` : running ? ' · 正在测第一个接口' : ''}
      {running && job.current ? ` · ${job.current}` : ''}</small>
    {!running && job.skipped.length > 0 && <details><summary>{job.skipped.length} 个接口未能复测</summary>
      <ul>{job.skipped.slice(0, 20).map(s => <li key={s.key}><span className="pf-mono">{s.key}</span> {s.reason}</li>)}</ul></details>}
  </div>;
}

function cellTone(c?: { counted: number; passing: number }) {
  if (!c?.counted) return 'none';
  const r = c.passing / c.counted;
  return r >= 1 ? 'ok' : r >= 0.5 ? 'warn' : 'bad';
}

function PlatformView({ onOpen, head }: { onOpen: (id: string) => void; head: JSX.Element }) {
  const read = usePlanningRead<{ projects: PerfProjectSummary[] }>('/api/perf/platform', 0);
  // 加载时只放与路由骨架同形同位的占位，数据到达后页头和内容一起出现，避免占位在页头出现时下移。
  if (read.loading && !read.data) return <LoadingBlock label="正在汇总各项目性能" />;
  if (read.error) return <>{head}<p className="pf-form-error" role="alert">{read.error}</p></>;
  const list = (read.data?.projects ?? []).slice().sort((a, b) => b.endpoints - a.endpoints);
  const active = list.filter(p => p.endpoints > 0);
  const sum = (pick: (p: PerfProjectSummary) => number) => active.reduce((n, p) => n + pick(p), 0);
  const counted = sum(p => p.counted), passing = sum(p => p.passing), endpoints = sum(p => p.endpoints), disputes = sum(p => p.disputes);
  const farthest = active.flatMap(p => (p.farthest ?? []).map(f => ({ ...f, project: p }))).sort((a, b) => b.ratio - a.ratio).slice(0, 6);
  const cats = perfCategories.filter(c => active.some(p => p.categories?.[c.key]?.counted));
  return <>{head}<div className="pf-platform">
    <section className="pf-card pf-platform-hero">
      <PassGauge rate={counted ? passing / counted : undefined} />
      <div className="pf-platform-lead">
        <h2>平台性能</h2>
        <p>各项目按同一份速度标准（{PERF_STANDARD_VERSION}）衡量，只有 CDS 独立复测的结果计入达标率。</p>
        <dl className="pf-platform-kpis">
          <div><dt>接入项目</dt><dd>{active.length}</dd></div>
          <div><dt>接口</dt><dd>{endpoints}</dd></div>
          <div><dt>CDS 复测计入</dt><dd>{counted}</dd></div>
          <div data-tone="ok"><dt>达标</dt><dd>{passing}</dd></div>
          <div data-tone="bad"><dt>超标</dt><dd>{counted - passing}</dd></div>
          <div data-tone={disputes ? 'warn' : undefined}><dt>分类争议</dt><dd>{disputes}</dd></div>
        </dl>
      </div>
    </section>
    {active.length > 0 && <div className="pf-platform-mid">
      <section className="pf-card pf-matrix-card">
        <header className="pf-card-h"><h3>分类达标</h3><small>每格是该项目在这一类里达标 / 计入的接口数</small></header>
        <div className="pf-matrix-wrap">
          <table className="pf-matrix">
            <thead><tr><th>项目</th>{cats.map(c => <th key={c.key} title={`P75 ≤ ${ms(c.thresholdMs)}`}>{c.name}<small>{ms(c.thresholdMs)}</small></th>)}</tr></thead>
            <tbody>{active.map(p => <tr key={p.projectId}>
              <th><button type="button" className="pf-link" onClick={() => onOpen(p.projectId)}>{p.name}</button></th>
              {cats.map(c => { const v = p.categories?.[c.key]; return <td key={c.key} data-tone={cellTone(v)}>{v?.counted ? <span>{v.passing}<small>/{v.counted}</small></span> : <span aria-label="未测">-</span>}</td>; })}
            </tr>)}</tbody>
          </table>
        </div>
      </section>
      <section className="pf-card pf-far-card">
        <header className="pf-card-h"><h3>离标准最远</h3><small>倍数 = P75 / 标准</small></header>
        {farthest.length ? <ol className="pf-far">{farthest.map(f => <li key={`${f.project.projectId}${f.method}${f.path}`}>
          <button type="button" onClick={() => onOpen(f.project.projectId)} title={`${f.method} ${f.path}`}>
            <span className="pf-far-name"><b className="pf-mono">{shortPath(f.path)}</b><small>{f.project.name} · {perfCategory(f.category).name}</small></span>
            <span className="pf-far-bar" aria-hidden><i style={{ width: `${Math.min(100, Math.log2(f.ratio) / 3 * 100)}%` }} /></span>
            <b className="pf-far-x">{fx(f.ratio)}</b>
          </button>
        </li>)}</ol> : <p className="pf-muted">计入的接口都在标准线内。</p>}
      </section>
    </div>}
    <div className="pf-platform-grid">
      {list.map(p => <button type="button" key={p.projectId} className="pf-card pf-project" onClick={() => onOpen(p.projectId)}>
        <header><b>{p.name}</b>{p.disputes > 0 && <span className="pf-chip" data-tone="warn">争议 {p.disputes}</span>}</header>
        {p.endpoints ? <>
          <div className="pf-project-kpi"><b>{p.counted ? pct(p.passing / p.counted) : '-'}</b><span>达标 {p.passing}/{p.counted} · 共 {p.endpoints} 个接口</span></div>
          <CategoryBars trend={p.trend} />
          <small>{p.worst !== undefined ? `最远 ${fx(p.worst)}` : '还没有复测'} · 最近 {when(p.lastAt)}</small>
        </> : <><p className="pf-muted">还没有性能快照。进入项目后点「新增性能快照」，把提示词交给智能体即可开始。</p><span className="pf-project-go">进入项目<ArrowRight aria-hidden /></span></>}
      </button>)}
    </div>
  </div></>;
}

export function PerfPage() {
  const [params, setParams] = useSearchParams();
  const projects = usePlanningRead<WorkspaceProjectList>('/api/projects', 0);
  const options = workspaceProjects(projects.data);
  const projectId = params.get('project') ?? '';
  const view = (Object.keys(viewLabels).includes(params.get('view') ?? '') ? params.get('view') : 'overview') as View;
  const [filter, setFilter] = useState<Filter>('all');
  const [reload, setReload] = useState(0);
  const [picked, setPicked] = useState<string>();
  const [dialog, setDialog] = useState(false);
  const [roundDialog, setRoundDialog] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [branch, setBranch] = useState('');
  const [job, setJob] = useState<PerfJobView | null>(null);
  const read = usePlanningRead<PerfProjectView>(projectId ? `/api/projects/${encodeURIComponent(projectId)}/perf` : null, reload);
  const data = read.data && read.data.projectId === projectId ? read.data : undefined;
  const project = options.find(p => p.id === projectId);
  const projectName = project?.aliasName || project?.name || projectId;
  const lastJob = useRef<string>();

  useEffect(() => { if (data) setJob(data.job); }, [data]);
  useEffect(() => {
    if (!data?.targets.length) return;
    // 默认复测默认分支（main），而不是列表里按名字排在最前的分支。
    if (!data.targets.some(t => t.branch === branch)) setBranch((data.targets.find(t => t.isDefault) ?? data.targets[0]).branch);
  }, [data, branch]);
  useEffect(() => {
    if (job?.state !== 'running' || !projectId) return;
    const timer = setInterval(() => {
      void apiRequest<{ job: PerfJobView | null }>(`/api/projects/${encodeURIComponent(projectId)}/perf/remeasure`, { headers: { 'X-CDS-Poll': 'true' } })
        .then(r => setJob(r.job)).catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [job?.state, projectId]);
  useEffect(() => {
    // 复测从「进行中」变为结束（无论是谁发起的）时重读一次，让新结果进入图表。
    // 服务端已不再保留这次任务（例如 CDS 重启）时同样重读，以存下来的结果为准。
    const was = lastJob.current;
    lastJob.current = job?.state === 'running' ? job.id : undefined;
    if (was && (!job || (job.id === was && job.state !== 'running'))) setReload(n => n + 1);
  }, [job]);

  const rows = useMemo(() => data ? data.endpoints.map(perfRow) : [], [data]);
  const summary = useMemo(() => summarize(rows), [rows]);
  const cats = useMemo(() => data ? categoryViews(data, rows) : [], [data, rows]);
  const filtered = rows.filter(r => matches(r, filter));
  const count = data?.snapshots.length ?? 0;
  const canWrite = data?.permissions.includes('write') ?? false;
  const canApprove = data?.permissions.includes('approve') ?? false;
  const disputes = rows.filter(r => r.tone === 'warn');
  const pendingRounds = data?.rounds.filter(r => r.verdict === 'pending').length ?? 0;
  const last = data?.snapshots.at(-1);
  const lastCounted = data?.snapshots.slice().reverse().find(s => s.level >= PERF_COUNTED_LEVEL);

  const go = (next: Partial<{ project: string; view: View }>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) { if (v) p.set(k, v); else p.delete(k); }
    if (next.view === 'overview') p.delete('view');
    setParams(p);
  };
  async function remeasure() {
    setError(''); setNotice('');
    try {
      const r = await apiRequest<{ job: PerfJobView }>(`/api/projects/${encodeURIComponent(projectId)}/perf/remeasure`,
        { method: 'POST', body: branch ? { branch } : {}, retryTransient: false });
      setJob(r.job);
    } catch (e) { setError(e instanceof Error ? e.message : '复测没有开始'); }
  }
  async function cancel() {
    try { const r = await apiRequest<{ job: PerfJobView | null }>(`/api/projects/${encodeURIComponent(projectId)}/perf/remeasure/cancel`, { method: 'POST', retryTransient: false }); setJob(r.job); }
    catch (e) { setError(e instanceof Error ? e.message : '停止失败'); }
  }
  const done = (message: string) => { setNotice(message); setReload(n => n + 1); };

  const header = <TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '持续优化' }, { label: projectId ? `${projectName} 性能` : '平台性能' }]} />} />;
  const picker = <div className="pf-seg" role="tablist" aria-label="范围">
    <button type="button" role="tab" aria-selected={!projectId} onClick={() => go({ project: '', view: 'overview' })}>平台</button>
    <button type="button" role="tab" aria-selected={!!projectId} onClick={() => go({ project: projectId || options[0]?.id || '' })} disabled={!options.length}>项目</button>
  </div>;

  if (!projectId) return <AppShell active="improvements" topbar={header} wide>
    <Workspace fluid className="pf-workspace">
      <PlatformView onOpen={id => go({ project: id })}
        head={<header className="pf-head">{picker}<h1>平台性能</h1><span className="pf-chip">标准 v1.2</span></header>} />
    </Workspace>
  </AppShell>;

  if (!data && !read.error) return <AppShell active="improvements" topbar={header} wide>
    <Workspace fluid className="pf-workspace"><LoadingBlock label="正在读取项目性能" /></Workspace>
  </AppShell>;

  const endpoint = data?.endpoints.find(e => e.key === picked);
  return <AppShell active="improvements" topbar={header} wide>
    <Workspace fluid className="pf-workspace">
      <header className="pf-head">
        {picker}
        <h1>{projectName} 性能</h1>
        <nav className="pf-nav" aria-label="视图">
          {(Object.keys(viewLabels) as View[]).map(v => <button type="button" key={v} aria-current={view === v} onClick={() => go({ view: v })}>
            {viewLabels[v]}{v === 'disputes' && disputes.length > 0 && <span className="pf-count" data-tone="warn">{disputes.length}</span>}
            {v === 'endpoints' && rows.length > 0 && <span className="pf-count">{rows.length}</span>}
            {v === 'rounds' && pendingRounds > 0 && <span className="pf-count" title="等待复测判定">{pendingRounds}</span>}
            {v === 'releases' && data?.monitor?.enabled && <span className="pf-count" data-tone="ok" title="持续监控已开启">L4</span>}
          </button>)}
        </nav>
        <div className="pf-tools">
          {last && <span className="pf-meta pf-mono">#{count} · {when(last.at)}{last.branch ? ` · ${last.branch}` : ''}{last.commitSha ? `@${last.commitSha.slice(0, 7)}` : ''}</span>}
          <select className="pf-select" aria-label="选择项目" value={projectId} onChange={e => go({ project: e.target.value })}>
            {!project && <option value={projectId}>{projectId}</option>}
            {options.map(p => <option key={p.id} value={p.id}>{p.aliasName || p.name}</option>)}
          </select>
          {canWrite && data && data.targets.length > 0 && <>
            <select className="pf-select" aria-label="复测分支" value={branch} onChange={e => setBranch(e.target.value)}>
              {data.targets.map(t => <option key={t.branch} value={t.branch}>{t.branch}{t.isDefault ? '（发布后验证）' : ''}</option>)}
            </select>
            <button type="button" className="pf-btn" onClick={remeasure} disabled={job?.state === 'running' || !rows.length}
              title={rows.length ? 'CDS 向所选分支的预览地址请求，结果计入达标率' : '先上传一次快照，CDS 才知道要测哪些接口'}>
              <RefreshCw aria-hidden />CDS 复测</button>
          </>}
          <button type="button" className="pf-btn pf-btn--primary" onClick={() => setDialog(true)}><Plus aria-hidden />新增性能快照</button>
        </div>
      </header>
      {(notice || error) && <p className={error ? 'pf-form-error' : 'pf-notice'} role={error ? 'alert' : 'status'}>{error || notice}</p>}
      {job && <JobStatus job={job} canWrite={canWrite} onCancel={cancel} />}
      {read.error && <p className="pf-form-error" role="alert">{read.error}</p>}
      {data && !rows.length && <section className="pf-card pf-empty">
        <Gauge aria-hidden />
        <h2>还没有性能数据</h2>
        <p>让智能体按代码把接口找全并自测上传。上传的数字记为自报，CDS 对分支预览复测后才计入达标率。</p>
        <ol><li>复制提示词给智能体，或粘贴快照 JSON</li><li>首次上传核对接口覆盖范围</li><li>点「CDS 复测」得到计入的结果</li></ol>
        <button type="button" className="pf-btn pf-btn--primary" onClick={() => setDialog(true)}><Plus aria-hidden />新增性能快照</button>
      </section>}
      {data && rows.length > 0 && view === 'overview' && <>
        <div className="pf-filters" role="toolbar" aria-label="筛选接口">
          {(Object.keys(filterLabels) as Filter[]).map(f => {
            const n = rows.filter(r => matches(r, f)).length;
            if (f !== 'all' && !n) return null;
            return <button type="button" key={f} aria-pressed={filter === f} data-tone={f} onClick={() => setFilter(f)}>{filterLabels[f]} <b>{n}</b></button>;
          })}
          <span className="pf-filters-note">对比 {lastCounted ? `上次计入的复测 · ${when(lastCounted.at)}` : '尚无复测'}</span>
        </div>
        <div className="pf-overview">
          <div className="pf-main">
            <section className="pf-card pf-hero">
              <div className="pf-hero-side">
                <PassGauge rate={summary.rate} before={summary.rateBefore} />
                <span className="pf-muted">达标率</span>
                {summary.rate !== undefined && summary.rateBefore !== undefined && <span className="pf-delta" data-tone={summary.rate >= summary.rateBefore ? 'ok' : 'bad'}>
                  {summary.rate >= summary.rateBefore ? '+' : ''}{Math.round((summary.rate - summary.rateBefore) * 100)} pp</span>}
                <dl className="pf-hero-kpis">
                  <div><dt>达标</dt><dd data-tone="ok">{summary.passing}</dd></div>
                  <div><dt>超标</dt><dd data-tone="bad">{summary.over}</dd></div>
                  <div><dt>最远</dt><dd data-tone={summary.worst && summary.worst.now! > 1 ? 'bad' : 'ok'}>{fx(summary.worst?.now)}</dd></div>
                </dl>
              </div>
              <div className="pf-hero-strip">
                <header><b>标准线</b><span className="pf-muted">每个点是一个接口 · 竖线左侧达标 · 横线是相对上次的移动</span></header>
                <StandardStrip rows={filter === 'all' ? rows : filtered} onPick={setPicked} />
                {summary.uncounted > 0 && <small className="pf-muted">空心点 {summary.uncounted} 个是智能体自报，尚未计入</small>}
              </div>
            </section>
            <div className="pf-cats">
              {cats.map(c => <CategoryPanel key={c.key} c={{ ...c, rows: c.rows.filter(r => matches(r, filter)) }} count={count} onPick={setPicked}
                onMore={() => go({ view: 'endpoints' })} />).filter((_, i) => cats[i].rows.some(r => matches(r, filter)))}
            </div>
          </div>
          <aside className="pf-rail">
            <section className="pf-card">
              <header className="pf-rail-head"><b>本次</b><span className="pf-muted">对比上次复测</span></header>
              <div className="pf-tiles">
                <button type="button" data-tone="ok" onClick={() => setFilter('faster')}><small>变快</small><b>{summary.faster.length}</b></button>
                <button type="button" data-tone="bad" onClick={() => setFilter('slower')}><small>变慢</small><b>{summary.slower.length}</b></button>
              </div>
              {summary.faster.length + summary.slower.length > 0 ? <>
                <div className="pf-split" aria-hidden="true">
                  <i data-tone="ok" style={{ flex: summary.faster.length }} /><i style={{ flex: summary.steady }} /><i data-tone="bad" style={{ flex: summary.slower.length }} />
                </div>
                <div className="pf-split-legend"><span>{summary.faster.length} 变快</span><span>{summary.steady} 持平</span><span>{summary.slower.length} 变慢</span></div>
                <ChangeBars rows={[...summary.faster.slice(0, 6), ...summary.slower.slice(0, 5)]} onPick={setPicked} />
              </> : <p className="pf-muted pf-rail-empty">{lastCounted ? '只有一次复测，下次复测后这里显示变化。' : '还没有复测。点「CDS 复测」得到第一份计入结果。'}</p>}
            </section>
            {(summary.crossedIn.length + summary.crossedOut.length) > 0 && <section className="pf-card">
              <header className="pf-rail-head"><b>跨过标准线</b><span className="pf-muted">{summary.crossedIn.length} 新达标 · {summary.crossedOut.length} 新超标</span></header>
              {[...summary.crossedIn, ...summary.crossedOut].slice(0, 8).map(r => <button type="button" key={r.e.key} className="pf-cross" onClick={() => setPicked(r.e.key)}>
                <span className="pf-mono">{shortPath(r.e.path)}</span><span className="pf-num">{fx(r.before)} → <b data-tone={r.tone}>{fx(r.now)}</b></span>
              </button>)}
            </section>}
            <section className="pf-card">
              <header className="pf-rail-head"><b>待处理</b></header>
              <button type="button" className="pf-todo" onClick={() => go({ view: 'disputes' })} disabled={!disputes.length}><i data-tone="warn" />分类争议<b>{disputes.length}</b></button>
              <button type="button" className="pf-todo" onClick={() => { setFilter('over'); }} disabled={!summary.over}><i data-tone="bad" />超标接口<b>{summary.over}</b></button>
              <button type="button" className="pf-todo" onClick={() => { setFilter('uncounted'); }} disabled={!summary.uncounted}><i data-tone="none" />等待复测<b>{summary.uncounted}</b></button>
              <button type="button" className="pf-todo" onClick={() => go({ view: 'rounds' })} disabled={!pendingRounds}><i data-tone="ok" />优化待验证<b>{pendingRounds}</b></button>
            </section>
          </aside>
        </div>
      </>}
      {data && rows.length > 0 && view === 'endpoints' && <section className="pf-card pf-table-wrap">
        <div className="pf-filters pf-filters--inline" role="toolbar" aria-label="筛选接口">
          {(Object.keys(filterLabels) as Filter[]).map(f => <button type="button" key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{filterLabels[f]} <b>{rows.filter(r => matches(r, f)).length}</b></button>)}
        </div>
        <div className="pf-scroll-x"><table className="pf-table pf-table--endpoints">
          <colgroup><col /><col style={{ width: '10.5rem' }} /><col style={{ width: '4rem' }} /><col style={{ width: '9rem' }} /><col style={{ width: '8rem' }} /><col style={{ width: '9rem' }} /></colgroup>
          <thead><tr><th>接口</th><th>分类</th><th>证据</th><th>走势</th><th className="pf-r">P75</th><th className="pf-r">上次 → 现在</th></tr></thead>
          <tbody>{filtered.map(r => <tr key={r.e.key} onClick={() => setPicked(r.e.key)} data-tone={r.tone}>
            <td><button type="button" className="pf-link" onClick={() => setPicked(r.e.key)}><Glyph row={r} /><span className="pf-method">{r.e.method}</span> <span className="pf-mono">{r.e.path}</span></button></td>
            <td>{r.e.claim ? <span className="pf-chip" data-tone="warn" title="规则与提交方分类不一致，待项目成员裁决">{perfCategory(r.e.claim.rule).name} / {perfCategory(r.e.claim.submitted).name}</span>
              : <>{data.categories.find(c => c.key === r.e.category)?.name}{r.e.ruled ? '（已裁决）' : ''}</>}</td>
            <td><span className="pf-level" data-level={r.e.level}>L{r.e.level}</span></td>
            <td><Spark row={r} count={count} /></td>
            <td className="pf-r pf-num">{ms(r.e.current?.p75 ?? r.e.self?.p75)}{r.e.claim ? <small className="pf-muted"> 待裁决</small> : !r.e.current && r.e.self ? <small className="pf-muted"> 自报</small> : ''}</td>
            <td className="pf-r pf-num">{r.before !== undefined ? fx(r.before) : '-'} → <b data-tone={r.counted ? r.tone : 'none'}>{fx(r.now)}</b></td>
          </tr>)}</tbody>
        </table></div>
      </section>}
      {data && rows.length > 0 && view === 'rounds' && <RoundsView view={data} canWrite={canWrite} onNew={() => setRoundDialog(true)} onPick={setPicked} />}
      {data && rows.length > 0 && view === 'releases' && <ReleasesView view={data} canApprove={canApprove} onSaved={done} onPick={setPicked} />}
      {data && view === 'standard' && <div className="pf-standard">
        <section className="pf-card">
          <header className="pf-rail-head"><b>部门速度标准 {data.standardVersion}</b><span className="pf-muted">按 P75 衡量，每个接口只归一类</span></header>
          <div className="pf-std-grid">{data.categories.map(c => {
            const cv = cats.find(x => x.key === c.key);
            return <div key={c.key} className="pf-std">
              <b>{c.name}</b><span className="pf-std-t pf-num">≤ {ms(c.thresholdMs)}</span><small>{c.span}</small>
              <span className="pf-muted">{cv ? `${cv.rows.length} 个接口 · 达标 ${cv.counted ? pct(cv.passing / cv.counted) : '未计入'}` : '暂无接口'}</span>
            </div>;
          })}</div>
        </section>
        <section className="pf-card">
          <header className="pf-rail-head"><b>证据等级</b><span className="pf-muted">L{PERF_COUNTED_LEVEL} 起计入达标率</span></header>
          <ol className="pf-ladder">{perfLevels.map(l => <li key={l.level} data-counted={l.level >= PERF_COUNTED_LEVEL}>
            <span className="pf-level" data-level={l.level}>L{l.level}</span><b>{l.name}</b>
            <small>{['没有任何测量', '智能体在自己的环境采样后上传，只作参考', 'CDS 向功能分支预览请求 12 次（另有 1 次预热）', 'CDS 在默认分支上复测，代表发布后的真实表现', '开启持续监控后，CDS 按间隔自动复测默认分支'][l.level]}</small>
          </li>)}</ol>
        </section>
        <section className="pf-card">
          <header className="pf-rail-head"><b>分类规则</b><span className="pf-muted">自上而下，首条命中；提交方分类与规则不同时进入裁决</span></header>
          <table className="pf-table pf-table--compact"><tbody>{data.rules.map(r => <tr key={r.id}>
            <td className="pf-mono">{r.id}</td><td>{r.when}</td><td>{data.categories.find(c => c.key === r.category)?.name}</td>
          </tr>)}</tbody></table>
        </section>
      </div>}
      {data && view === 'disputes' && <div className="pf-disputes">
        {!disputes.length && <section className="pf-card pf-empty"><h2>没有分类争议</h2><p>提交方的分类与规则一致，或已全部裁决。裁决记录在下方。</p></section>}
        {disputes.map(r => <section className="pf-card pf-dispute" key={r.e.key}>
          <header><button type="button" className="pf-link" onClick={() => setPicked(r.e.key)}><span className="pf-method">{r.e.method}</span> <span className="pf-mono">{r.e.path}</span></button>
            <span className="pf-muted">{r.e.current ? `复测 P75 ${ms(r.e.current.p75)}` : r.e.self ? `自报 P75 ${ms(r.e.self.p75)}` : ''}</span></header>
          <Ruling endpoint={r.e} projectId={projectId} canApprove={canApprove} onRuled={done} />
        </section>)}
        {data.rulings.length > 0 && <section className="pf-card">
          <header className="pf-rail-head"><b>裁决记录</b></header>
          <table className="pf-table pf-table--compact"><tbody>{data.rulings.slice().reverse().map(r => <tr key={r.id}>
            <td className="pf-num">{when(r.at)}</td><td className="pf-mono">{r.key}</td><td>{data.categories.find(c => c.key === r.category)?.name}</td><td>{r.reason}</td><td>{r.actor.label}</td>
          </tr>)}</tbody></table>
        </section>}
      </div>}
      {data && <EndpointDossier endpoint={endpoint} view={data} onClose={() => setPicked(undefined)} canApprove={canApprove} onRuled={done} />}
      {data && <RoundDialog open={roundDialog} onOpenChange={setRoundDialog} view={data} rows={rows} branch={branch || undefined} onSaved={done} />}
      <SnapshotDialog open={dialog} onOpenChange={setDialog} projectId={projectId} projectName={projectName} branch={branch || undefined}
        first={!count} canWrite={canWrite} onUploaded={done} />
      {data && count > 0 && <p className="pf-foot pf-muted">共 {count} 次快照 · 最近一次 {last ? `${levelName(last.level)}（${last.actor}）` : ''}</p>}
    </Workspace>
  </AppShell>;
}
