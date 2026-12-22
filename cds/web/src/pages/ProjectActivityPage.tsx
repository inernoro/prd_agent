import { useContext, useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { MotionLink, useSurfaceNavigate } from '@/components/layout/RouteMotion';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ApiError, apiRequest, fetchReportRaw } from '@/lib/api';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { formatLatency, formatPercent } from '@/lib/monitorCenter';
import { projectDestination, projectDestinations } from '@/lib/projectNavigation';
import { buildMarkdownReportDocument } from '@/lib/report-document';
import { useTheme } from '@/lib/theme';
import type { ProjectActivity, ProjectArea } from '../../../src/shared/project-activity';

type Project = { id: string; name: string };
type Report = NonNullable<ProjectActivity['reports']>[number];
type Row = { id: string; name: string; detail: string; state?: string; report?: Report; area?: ProjectArea };
type Group = { title: string; rows: Row[]; empty?: string };
const labels: Record<string, string> = {
  up: '正常', down: '故障', degraded: '异常', unknown: '待确认', paused: '已暂停', queued: '排队中', running: '运行中',
  success: '成功', failed: '失败', skipped: '已跳过', pass: '通过', conditional: '有条件通过', fail: '未通过',
  healthchecking: '健康检查中', rollback_running: '回滚中', rollback_success: '已回滚', rollback_failed: '回滚失败',
  enabled: '已启用', disabled: '已停用',
};
const attention = (state?: string) => ['failed', 'rollback_failed', 'down', 'fail', 'conditional', 'degraded'].includes(state || '');
const date = (value: string) => new Date(value).toLocaleString();

function activityGroups(data: ProjectActivity, area: ProjectArea): Group[] {
  const groups: Group[] = [];
  const overview = area === 'improvements';
  function add(title: string, section: ProjectArea, rows: Row[], empty?: string) {
    groups.push({ title, rows: overview ? rows.filter(row => attention(row.state)).map(row => ({ ...row, area: section })) : rows,
      empty: empty ?? (overview ? '当前范围内没有待处理的异常' : '此项目暂无记录') });
  }
  if (data.monitors !== undefined) {
    add('监控目标', 'status', (data.monitors ?? []).map(m => ({ id: m.id, name: m.name,
      state: m.degraded && m.status !== 'down' ? 'degraded' : m.status,
      detail: `近 24 小时可用率 ${formatPercent(m.availability24h)} · 平均响应 ${formatLatency(m.avgLatencyMs24h)}`,
    })), data.monitors === null ? '暂时无法读取监控数据' : undefined);
  }
  if (data.targets) {
    const targets = data.targets;
    if (!overview) add('发布环境', 'release-center', targets.map(t => ({ id: t.id, name: t.name,
      detail: t.environment === 'production' ? '生产环境' : t.environment === 'staging' ? '预发布环境' : '其他环境',
      state: t.isEnabled ? 'enabled' : 'disabled' })));
    const releases = data.releases ?? [];
    const targetNames = new Map(targets.map(target => [target.id, target.name]));
    const seen = new Set<string>();
    add(overview ? '各环境最近一次发布' : '最近发布', 'release-center',
      releases.filter(r => {
        if (overview && seen.has(r.targetId)) return false;
        seen.add(r.targetId);
        return true;
      }).map(r => ({ id: r.id, name: targetNames.get(r.targetId) || '历史发布环境',
          detail: `${r.commitSha.slice(0, 8)} · ${date(r.startedAt)}`, state: r.status })));
  }
  if (data.jobs) {
    const jobs = data.jobs;
    const jobNames = new Map(jobs.map(job => [job.id, job.name]));
    add('定时任务', 'task-schedule', jobs.map(j => ({ id: j.id, name: j.name,
      detail: j.enabled && j.nextRunAt ? `下次执行 ${date(j.nextRunAt)}` : '无下次执行计划',
      state: j.enabled ? j.lastRunStatus || 'enabled' : 'disabled' })));
    if (data.runs) add('最近运行', 'task-schedule', data.runs.map(r => ({ id: r.id, name: jobNames.get(r.jobId) || '历史任务',
      detail: date(r.queuedAt) + (r.durationMs != null ? ` · 耗时 ${r.durationMs} ms` : ''), state: r.status })));
  }
  if (data.reports) add('验收报告', 'reports', data.reports.map(r => ({ id: r.id, name: r.title,
    detail: [r.branch, date(r.updatedAt)].filter(Boolean).join(' · '), state: r.verdict || undefined, report: r })));
  return groups;
}

function ReportReader({ report, close }: { report: Report; close: () => void }) {
  const { theme } = useTheme();
  const [raw, setRaw] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void fetchReportRaw(report.id).then(value => { if (current) setRaw(value); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [report.id]);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent frame className="h-[85dvh] max-w-5xl">
      <DialogHeader className="p-4 pr-12"><DialogTitle>{report.title}</DialogTitle>
        <DialogDescription className="sr-only">当前项目的验收报告正文</DialogDescription>
      </DialogHeader>
      {raw === undefined ? <p className="p-4" role="status">{failed ? '无法读取报告，请刷新项目并核对权限。' : '正在读取报告…'}</p>
        : <iframe className="min-h-0 w-full flex-1 border-0" title={report.title} referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          srcDoc={report.format === 'html' ? raw : buildMarkdownReportDocument(raw, theme)} />}
    </DialogContent>
  </Dialog>;
}

function ActivityList({ projectId, area, refresh }: { projectId: string; area: ProjectArea; refresh: number }) {
  const [data, setData] = useState<ProjectActivity>();
  const [failure, setFailure] = useState<'temporary' | 'unavailable'>();
  const [report, setReport] = useState<Report>();
  useEffect(() => {
    const ctrl = new AbortController();
    setData(undefined);
    setFailure(undefined);
    setReport(undefined);
    let timer: number | undefined;
    const load = async () => {
      try {
        const value = await apiRequest<ProjectActivity>(`/api/projects/${encodeURIComponent(projectId)}/activity/${area}`, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        if (value?.projectId !== projectId) throw new Error('项目与请求不一致');
        setData(value);
        setFailure(undefined);
      } catch (error) {
        if (ctrl.signal.aborted) return;
        // 只在同一账号和项目的临时读取故障中保留上次结果。撤权或返回其他项目时立即清空。
        const temporary = error instanceof TypeError || (error instanceof ApiError &&
          (error.transient || error.status >= 500 || error.status === 408 || error.status === 429));
        if (!temporary) {
          setData(undefined);
          setReport(undefined);
        }
        setFailure(temporary ? 'temporary' : 'unavailable');
      }
      if (area === 'status' || area === 'improvements') timer = window.setTimeout(load, 30_000);
    };
    void load();
    return () => { ctrl.abort(); window.clearTimeout(timer); };
  }, [projectId, area, refresh]);
  if (failure === 'unavailable') return <p role="alert">无法读取项目记录，请刷新并核对项目权限。</p>;
  if (!data && failure) return <p role="alert">项目记录暂时无法读取，请稍后重试。</p>;
  if (!data) return <p role="status">正在读取项目记录…</p>;
  return <>
    {failure && <p role="alert">刷新失败，当前显示上次成功读取的记录。稍后会自动重试。</p>}
    {activityGroups(data, area).map(group => <section key={group.title} className="overflow-hidden rounded-lg border border-border bg-card">
      <h2 className="flex items-center justify-between bg-muted/50 px-4 py-3 text-sm font-semibold">
        {group.title}<span className="font-mono text-muted-foreground">{group.rows.length}</span>
      </h2>
      {!group.rows.length ? <p className="p-5 text-sm text-muted-foreground">{group.empty}</p> :
        <ul className="divide-y divide-border">{group.rows.map(row =>
          <li key={row.id} className="flex flex-wrap items-center gap-3 p-4 text-sm">
            <div className="min-w-0 flex-1 basis-44 break-words">
              <div className="font-medium">{row.name}</div><div className="mt-1 text-xs text-muted-foreground">{row.detail}</div>
            </div>
            {row.state && <span className={attention(row.state) ? 'text-destructive' : 'text-muted-foreground'}>{labels[row.state] || row.state}</span>}
            {row.report ? <Button variant="outline" size="sm" onClick={() => setReport(row.report)}>查看报告</Button>
              : row.area ? <MotionLink to={projectDestination(row.area, projectId)} className="inline-flex items-center gap-1 text-primary">查看<ArrowRight className="size-4" /></MotionLink> : null}
          </li>)}</ul>}
    </section>)}
    {report && <ReportReader key={report.id} report={report} close={() => setReport(undefined)} />}
  </>;
}

export function ProjectActivityPage({ area }: { area: ProjectArea }) {
  const { status } = useContext(ConsoleAuthContext);
  const [search] = useSearchParams();
  const requested = useParams().projectId || search.get('project');
  const navigate = useSurfaceNavigate();
  const [projects, setProjects] = useState<Project[]>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    setFailed(false);
    void apiRequest<{ projects: Project[] }>('/api/projects?view=grant-picker', { signal: ctrl.signal })
      .then(value => { if (!ctrl.signal.aborted) setProjects(value.projects); })
      .catch(() => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [refresh]);
  const project = requested ? projects?.find(p => p.id === requested) : projects?.[0];
  const title = projectDestinations.find(d => d.area === area)!.label;
  return <AppShell topbar={<TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: title }]} />} />}>
    <Workspace><div className="mx-auto max-w-5xl space-y-4 py-5">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-xl font-semibold">{title}</h1>
        {area === 'improvements' && status?.improvementAccess && <MotionLink className="text-sm text-primary" to="/improvements?platform=1">CDS 平台体验报告</MotionLink>}
        {area === 'improvements' && project && <MotionLink className="text-sm text-primary" to={`/perf?project=${encodeURIComponent(project.id)}`}>项目性能</MotionLink>}
        {projects?.length ? <select aria-label="选择项目" value={project?.id || ''} className="h-9 max-w-full rounded-md border border-input bg-background px-3 text-sm"
          onChange={e => navigate(projectDestination(area, e.target.value))}>
          {!project && <option disabled value="">选择项目</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select> : null}
        <Button variant="outline" size="sm" onClick={() => setRefresh(n => n + 1)}><RefreshCw />刷新</Button>
      </header>
      {area === 'improvements' && <p className="text-sm text-muted-foreground">汇总监控异常、最近发布失败、任务失败和待跟进的验收报告。发布与验收各检查最近 100 条记录。</p>}
      {failed ? <p role="alert">项目列表读取失败，请重试。</p> : !projects ? <p role="status">正在加载项目…</p>
        : project ? <ActivityList key={area + '/' + project.id} area={area} projectId={project.id} refresh={refresh} />
        : <p role="status">{requested ? '此项目不存在或尚未授权，请选择其他项目。' : '还没有获授权的项目，请联系管理员。'}</p>}
    </div></Workspace>
  </AppShell>;
}
