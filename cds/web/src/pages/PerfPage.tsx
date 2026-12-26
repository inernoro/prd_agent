import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useSearchParams } from 'react-router-dom';
import { Gauge, LoaderCircle, Plus, RefreshCw, Square } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { apiRequest } from '@/lib/api';
import { usePlanningRead, workspaceProjects, type WorkspaceProjectList } from './engineering-planning/planning-ui';
import { buildBoard, drifts, disputes, hm, pickRemeasureBranch, roundGroups, type PerfJobView, type PerfProjectView } from './perf/board-model';
import { SnapshotDialog } from './perf/PerfDialogs';
import { BannerCtx, Frame, Overview, PlusBtn, Tabs, type PerfView } from './perf/PerfOverview';
import { PlatformBoard, type PerfPlatformView } from './perf/PerfPlatform';
import { RoundDialog } from './perf/PerfRounds';
import { DisputesView, DossierView, ReleasesView, RoundsView, StandardView } from './perf/PerfViews';
import './perf/perf.css';

const views: PerfView[] = ['overview', 'standard', 'disputes', 'rounds', 'releases'];

function JobStatus({ job, canWrite, onCancel }: { job: PerfJobView; canWrite: boolean; onCancel: () => void }) {
  const running = job.state === 'running';
  const elapsed = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
  const eta = running && job.done > 0 ? Math.round(elapsed / job.done * (job.total - job.done)) : undefined;
  return <div className="pf-job" data-state={job.state} role="status">
    <div className="pf-job-head">
      {running ? <LoaderCircle className="pf-spin" aria-hidden /> : <Gauge aria-hidden />}
      <b>{running ? `CDS 正在复测 ${job.branch}` : job.message ?? '复测已结束'}</b>
      {running && canWrite && <Button variant="ghost" size="sm" onClick={onCancel}><Square aria-hidden />停止</Button>}
    </div>
    <div className="pf-job-bar"><i style={{ transform: `scaleX(${job.total ? job.done / job.total : 0})` }} /></div>
    <small>{job.done}/{job.total} 个接口 · 已用 {elapsed} s{eta !== undefined ? ` · 预计还需约 ${eta} s` : running ? ' · 正在测第一个接口' : ''}
      {running && job.current ? ` · ${job.current}` : ''}</small>
    {!running && job.skipped.length > 0 && <details><summary>{job.skipped.length} 个接口未能复测</summary>
      <ul>{job.skipped.slice(0, 20).map(s => <li key={s.key}><span className="pf-mono">{s.key}</span> {s.reason}</li>)}</ul></details>}
  </div>;
}

export function PerfPage() {
  const [params, setParams] = useSearchParams();
  const projects = usePlanningRead<WorkspaceProjectList>('/api/projects', 0);
  const options = workspaceProjects(projects.data);
  const projectId = params.get('project') ?? '';
  const view = (views.includes(params.get('view') as PerfView) ? params.get('view') : 'overview') as PerfView;
  const apiKey = params.get('api') ?? '';
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState(false);
  const [roundDialog, setRoundDialog] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [branch, setBranch] = useState('');
  const [job, setJob] = useState<PerfJobView | null>(null);
  const read = usePlanningRead<PerfProjectView>(projectId ? `/api/projects/${encodeURIComponent(projectId)}/perf` : null, reload);
  const platform = usePlanningRead<PerfPlatformView>(projectId ? null : '/api/perf/platform', reload);
  const data = read.data && read.data.projectId === projectId ? read.data : undefined;
  const project = options.find(p => p.id === projectId);
  const projectName = project?.aliasName || project?.name || projectId;
  const lastJob = useRef<string>();

  useEffect(() => { if (data) setJob(data.job); }, [data]);
  useEffect(() => {
    if (!data?.targets.length) return;
    // 默认复测默认分支（main），而不是列表里按名字排在最前的分支。
    if (!data.targets.some(t => t.branch === branch)) setBranch(pickRemeasureBranch(data.targets, data.snapshots.at(-1)?.branch) ?? '');
  }, [data, branch]);
  useEffect(() => {
    if (job?.state !== 'running' || !projectId) return;
    // 第一次进度尽快回来（0.6 s），之后每 1.5 s 一次；上一次没回来不发下一次，避免请求叠在一起。
    let stopped = false, timer = 0;
    const tick = (ms: number) => {
      timer = window.setTimeout(() => {
        void apiRequest<{ job: PerfJobView | null }>(`/api/projects/${encodeURIComponent(projectId)}/perf/remeasure`, { headers: { 'X-CDS-Poll': 'true' } })
          .then(r => { if (!stopped) setJob(r.job); }).catch(() => undefined)
          .finally(() => { if (!stopped) tick(1500); });
      }, ms);
    };
    tick(600);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [job?.state, projectId]);
  useEffect(() => {
    // 复测从「进行中」变为结束（无论是谁发起的）时重读一次，让新结果进入图表。
    // 服务端已不再保留这次任务（例如 CDS 重启）时同样重读，以存下来的结果为准。
    const was = lastJob.current;
    lastJob.current = job?.state === 'running' ? job.id : undefined;
    if (was && (!job || (job.id === was && job.state !== 'running'))) setReload(n => n + 1);
  }, [job]);

  const board = useMemo(() => data ? buildBoard(data) : undefined, [data]);
  const groups = useMemo(() => board ? roundGroups(board) : [], [board]);
  const counts = useMemo(() => board ? { disputes: disputes(board).length, drifts: drifts(board).length, round: groups.at(-1)?.released === false ? groups.at(-1)!.items.length : 0 } : { disputes: 0, drifts: 0, round: 0 }, [board, groups]);
  const canWrite = data?.permissions.includes('write') ?? false;
  const canApprove = data?.permissions.includes('approve') ?? false;
  const last = data?.snapshots.at(-1);

  const go = (next: Partial<{ project: string; view: PerfView; api: string }>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) { if (v) p.set(k, v); else p.delete(k); }
    if (next.view === 'overview') p.delete('view');
    if (!('api' in next)) p.delete('api');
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

  const header = <TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '持续优化' }, { label: projectId ? `${projectName} 性能` : '性能记录' }]} />} />;
  const scope = <div className="pf-seg" role="group" aria-label="范围">
    <button type="button" aria-pressed={!projectId ? 'true' : 'false'} onClick={() => go({ project: '', view: 'overview' })}>平台</button>
    <button type="button" aria-pressed={projectId ? 'true' : 'false'} onClick={() => go({ project: projectId || options[0]?.id || '' })} disabled={!options.length}>项目</button>
  </div>;
  const picker = <select className="pv-select" aria-label="切换项目" value={projectId} onChange={e => go({ project: e.target.value })}>
    {!projectId && <option value="">选择项目</option>}
    {projectId && !project && <option value={projectId}>{projectId}</option>}
    {options.map(p => <option key={p.id} value={p.id}>{p.aliasName || p.name}</option>)}
  </select>;
  const shell = (body: JSX.Element) => <AppShell active="improvements" topbar={header} wide>
    <Workspace fluid className="pv">{body}</Workspace></AppShell>;

  if (!projectId) {
    // 加载时只放与路由骨架同形同位的占位，数据到达后页头和内容一起出现。
    if (platform.loading && !platform.data) return shell(<LoadingBlock label="正在汇总各项目性能" />);
    const t1 = <>{scope}<h1>性能记录</h1><span className="sp" />{picker}</>;
    if (platform.error || !platform.data) return shell(<Frame t1={t1}><p className="pf-form-error span-24" role="alert">{platform.error ?? '性能记录暂时无法读取'}</p></Frame>);
    return shell(<PlatformBoard data={platform.data} t1={t1} onOpen={id => go({ project: id })} />);
  }
  if (!data && !read.error) return shell(<LoadingBlock label="正在读取项目性能" />);

  const t1 = <>{scope}<h1>{projectName} 性能</h1>
    {board && board.apis.length > 0 && <Tabs view={apiKey ? 'overview' : view} onView={v => go({ view: v })} counts={counts} />}
    <span className="sp" />
    {last && <span className="pf-fresh pv-mono" title="最近一次快照">#{data!.snapshots.length} · {hm(last.at)}{last.branch ? ` · ${last.branch}` : ''}{last.commitSha ? `@${last.commitSha.slice(0, 7)}` : ''}</span>}
    {canWrite && data && data.targets.length > 0 && board && board.apis.length > 0 && <span className="pf-remeasure">
      <select className="pv-select" aria-label="复测分支" value={branch} onChange={e => setBranch(e.target.value)}>
        {data.targets.map(t => <option key={t.branch} value={t.branch}>{t.branch}{t.isDefault ? '（发布后验证）' : ''}</option>)}
      </select>
      <Button variant="outline" size="sm" onClick={remeasure} disabled={job?.state === 'running'} title="CDS 向所选分支的预览地址请求，结果计入达标率"><RefreshCw aria-hidden />CDS 复测</Button>
    </span>}
    {picker}<PlusBtn onClick={() => setDialog(true)} /></>;
  const banner = (notice || error || read.error || job) ? <>
    {(notice || error) && <p className={error ? 'pf-form-error' : 'pf-notice'} role={error ? 'alert' : 'status'}>{error || notice}</p>}
    {read.error && <p className="pf-form-error" role="alert">{read.error}</p>}
    {job && <JobStatus job={job} canWrite={canWrite} onCancel={cancel} />}
  </> : null;
  const open = (key: string) => go({ view, api: key });
  const api = board && apiKey ? board.by.get(apiKey) : undefined;
  let body: JSX.Element;
  if (!board || !board.apis.length) body = <Frame t1={t1}><section className="pf-p span-24 pf-empty">
    <Gauge aria-hidden /><h2>还没有性能数据</h2>
    <p>CDS 每天会读默认分支的访问日志，把真实请求够多的接口按耗时自动列进来，不需要任何配置。{trafficLine(data?.trafficStatus)}</p>
    <p>想把接口找全（含访问少的），让智能体按代码整理并自测上传。上传的数字记为自报，CDS 对分支预览复测后才计入达标率。</p>
    <ol><li>复制提示词给智能体，或粘贴快照 JSON</li><li>首次上传核对接口覆盖范围</li><li>点「CDS 复测」得到计入的结果</li></ol>
    <Button onClick={() => setDialog(true)}><Plus aria-hidden />新增性能快照</Button></section></Frame>;
  else if (api) body = <DossierView b={board} a={api} t1={t1} groups={groups} onBack={() => go({ view, api: '' })} />;
  else if (view === 'standard') body = <StandardView b={board} t1={t1} onOpen={open} />;
  else if (view === 'disputes') body = <DisputesView key={board.view.revision} b={board} t1={t1} canApprove={canApprove} onRuled={done} />;
  else if (view === 'rounds') body = <RoundsView b={board} t1={t1} groups={groups} canWrite={canWrite} onNew={() => setRoundDialog(true)} onOpen={open} />;
  else if (view === 'releases') body = <ReleasesView b={board} t1={t1} canApprove={canApprove} onSaved={done} onOpen={open} />;
  else body = <Overview b={board} t1={t1} onOpen={open} onView={v => go({ view: v })}
    todo={{ disputes: counts.disputes, drifts: counts.drifts, ...(counts.round ? { round: { no: groups.at(-1)!.no, n: counts.round } } : {}) }} />;
  return shell(<BannerCtx.Provider value={banner}>
    {body}
    <SnapshotDialog open={dialog} onOpenChange={setDialog} projectId={projectId} projectName={projectName} branch={branch || undefined}
      first={!data?.snapshots.length} canWrite={canWrite} onUploaded={done} />
    {data && board && <RoundDialog open={roundDialog} onOpenChange={setRoundDialog} projectId={projectId} apis={board.apis} branch={branch || undefined} onSaved={done} />}
  </BannerCtx.Provider>);
}

/** 空页上说清真实访问什么时候会有数据，或者为什么还没有。 */
function trafficLine(st: PerfProjectView['trafficStatus']): string {
  if (!st) return '';
  if (st.skipped) return `最近一次（${hm(st.skipped.at)}）没能汇总：${st.skipped.reason}。下次约 ${hm(st.nextAt)}。`;
  return `下次汇总约 ${hm(st.nextAt)}。`;
}
