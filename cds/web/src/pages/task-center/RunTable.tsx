/** 运行记录表：总览里看最近几条，运行记录分区看全部。步骤和日志展开在对应行下面。 */
import { Fragment, useState } from 'react';
import { CheckCircle2, CircleSlash, Loader2, MinusCircle, ScrollText, XCircle } from 'lucide-react';
import { MotionLink } from '@/components/layout/RouteMotion';
import { Button } from '@/components/ui/button';
import { releaseMoment } from '@/lib/releaseActivity';
import { TRIGGER_LABEL, runMatches, runResultLabel, type RunStatusFilter } from '@/lib/task-center-view';
import { formatDuration, statusTone } from '@/lib/task-schedule-view';
import type { ScheduledJob, ScheduledJobRun } from '@/types/task-schedule';
import { StatusChip, TASK_CARD, TASK_LINE, TASK_SELECT } from './TaskTable';

const COLUMNS = '6.5rem minmax(0,1fr) 5rem minmax(6rem,10rem) 8rem 5rem 4.5rem';
const PAGE_SIZE = 40;
const INK: Record<ScheduledJobRun['status'], string> = { success: 'text-ok', failed: 'text-bad', skipped: 'text-warn', running: 'text-primary', queued: 'text-muted-foreground' };

type Recover = (job: ScheduledJob, runId: string) => void;

export function RunDetails({ run, job, onRecover }: { run: ScheduledJobRun; job?: ScheduledJob; onRecover: Recover }): JSX.Element {
  return (
    <div className="min-w-0 space-y-2">
      {run.steps?.length ? (
        <ol className="grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))]">
          {run.steps.map((step) => {
            const Icon = step.status === 'success' ? CheckCircle2 : step.status === 'failed' ? XCircle : step.status === 'skipped' ? MinusCircle : CircleSlash;
            const code = step.httpStatus ? ` · ${step.httpStatus}` : step.exitCode !== undefined ? ` · exit ${step.exitCode}` : '';
            return (
              <li key={step.index} className="flex min-w-0 items-center gap-2 rounded-[0.5625rem] bg-[hsl(var(--surface-base))] px-2.5 py-1.5 text-[0.75rem]">
                <Icon className={`h-3.5 w-3.5 shrink-0 ${step.status === 'success' ? 'text-ok' : step.status === 'failed' ? 'text-bad' : 'text-muted-foreground'}`} />
                <span className="min-w-0 flex-1 truncate" title={step.name}>{step.index}. {step.name}</span>
                <span className="shrink-0 cds-ident text-[0.6875rem] text-muted-foreground">{step.status === 'not-run' ? '未执行' : `${formatDuration(step.durationMs)}${code}`}</span>
              </li>
            );
          })}
        </ol>
      ) : null}
      {run.error ? <p className="break-words text-[0.75rem] text-bad">{run.error}</p> : null}
      {run.scheduledFor ? <p className="text-[0.7188rem] text-muted-foreground">应执行 {new Date(run.scheduledFor).toLocaleString()}</p> : null}
      {run.recovery ? (
        <p data-recovery-record className="text-[0.7188rem] text-warn">
          已核实已有产物：{new Date(run.recovery.verifiedAt).toLocaleString()}；原失败：{run.recovery.error || '执行失败'}{run.recovery.failedAt ? `（${new Date(run.recovery.failedAt).toLocaleString()}）` : ''}
        </p>
      ) : null}
      {run.artifacts?.length || run.releaseId || job?.recoveryRequiredRunId === run.id ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.75rem]">
          {run.artifacts?.map((artifact) => (
            <MotionLink key={artifact.reportId} className="text-primary underline" to={`/reports?report=${encodeURIComponent(artifact.reportId)}`}>已验证报告 · {artifact.sha256.slice(0, 12)} · {artifact.sizeBytes} 字节</MotionLink>
          ))}
          {run.releaseId ? <MotionLink className="text-primary underline" to={`/release-center?${new URLSearchParams({ project: run.projectId, section: 'evidence' })}`}>发布记录</MotionLink> : null}
          {job && job.recoveryRequiredRunId === run.id ? <Button variant="outline" size="sm" onClick={() => onRecover(job, run.id)}>核实已有产物</Button> : null}
        </div>
      ) : null}
      <pre className="m-0 max-h-[24rem] overflow-auto whitespace-pre-wrap break-words rounded-[0.5625rem] bg-[hsl(var(--surface-base))] px-3 py-2.5 cds-ident text-xs leading-[1.75]">{run.log || '没有日志'}</pre>
    </div>
  );
}

export interface RunRowsProps {
  runs: ScheduledJobRun[];
  jobs: ScheduledJob[];
  projectName: (id: string) => string;
  now: number;
  openId: string;
  onOpen: (runId: string) => void;
  onSelectJob: (job: ScheduledJob) => void;
  onRecover: Recover;
}

export function RunRows({ runs, jobs, projectName, now, openId, onOpen, onSelectJob, onRecover }: RunRowsProps): JSX.Element {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const grid = { gridTemplateColumns: COLUMNS };
  return (
    <div className="px-2 pb-2">
      <div className="grid gap-3 px-2.5 pb-1.5 pt-0.5 text-[0.6875rem] font-medium text-muted-foreground max-lg:hidden" style={grid}>
        <span>结果</span><span>任务</span><span>触发</span><span>步骤</span><span>时间</span><span>用时</span><span />
      </div>
      <ul className="space-y-0.5">
        {runs.map((run) => {
          const job = byId.get(run.jobId);
          const active = run.status === 'running' || run.status === 'queued';
          const open = openId === run.id;
          return (
            <Fragment key={run.id}>
              <li
                data-run-row={run.id} style={grid}
                className={`grid items-center gap-x-3 gap-y-1 rounded-lg px-2.5 py-2.5 text-[0.7812rem] transition-colors hover:bg-[hsl(var(--surface-sunken))]/70 max-lg:!grid-cols-[minmax(0,1fr)_auto] ${run.status === 'failed' ? 'bg-bad-soft' : ''}`}
              >
                <span className={`flex items-center gap-1.5 ${INK[run.status]}`}>
                  {active ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${statusTone(run.status)}`} />}
                  {runResultLabel(run)}
                </span>
                <button type="button" disabled={!job} onClick={() => job && onSelectJob(job)} className="min-w-0 text-left enabled:hover:underline max-lg:order-first max-lg:col-span-2">
                  <span className="block truncate font-medium">{job?.name || '已删除的任务'}</span>
                  <span className={`block truncate text-[0.6875rem] ${run.error ? 'text-bad' : 'text-muted-foreground'}`} title={run.error}>{run.error || projectName(run.projectId)}</span>
                </button>
                <span className="text-xs max-lg:justify-self-end">{TRIGGER_LABEL[run.trigger]}</span>
                <span className="flex min-w-0 items-center gap-1 text-[0.6875rem] text-muted-foreground">
                  {(run.steps || []).slice(0, 8).map((step) => <span key={step.index} title={`${step.index}. ${step.name}`} className={`h-1.5 w-3 rounded-sm ${statusTone(step.status)}`} />)}
                  {run.steps?.length ? <span className="ml-1">{run.steps.filter((step) => step.status === 'success').length}/{run.steps.length}</span> : null}
                </span>
                <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:text-right">{releaseMoment(run.startedAt || run.queuedAt, now)}</span>
                <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:hidden">{active ? '进行中' : formatDuration(run.durationMs)}</span>
                <span className="flex justify-end max-lg:col-span-2 max-lg:justify-start max-lg:pt-1 [&_button]:h-[1.8125rem] [&_button]:px-2 max-lg:[&_button]:h-9">
                  <Button variant="ghost" size="sm" aria-expanded={open} className="text-primary hover:bg-[hsl(var(--surface-sunken))]" onClick={() => onOpen(open ? '' : run.id)}><ScrollText />查看日志</Button>
                </span>
              </li>
              {open ? <li data-run-detail={run.id} className="rounded-lg bg-[hsl(var(--surface-sunken))]/80 px-3 py-3"><RunDetails run={run} job={job} onRecover={onRecover} /></li> : null}
            </Fragment>
          );
        })}
      </ul>
    </div>
  );
}

const FILTERS: Array<{ key: RunStatusFilter; label: string; dot?: string }> = [
  { key: 'all', label: '全部' },
  { key: 'failed', label: '失败', dot: 'bg-bad' },
  { key: 'skipped', label: '跳过', dot: 'bg-warn' },
  { key: 'running', label: '执行中', dot: 'bg-primary' },
];
const RANGES = [{ value: '', label: '全部时间' }, { value: '1', label: '近 24 小时' }, { value: '7', label: '近 7 天' }];

export function RunHistory(props: RunRowsProps): JSX.Element {
  const { runs, jobs, now } = props;
  const [filter, setFilter] = useState<RunStatusFilter>('all');
  const [jobId, setJobId] = useState('');
  const [trigger, setTrigger] = useState('');
  const [range, setRange] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const names = new Map(jobs.map((job) => [job.id, job.name]));
  const scoped = runs.filter((run) => (!jobId || run.jobId === jobId) && (!trigger || run.trigger === trigger)
    && (!range || now - Date.parse(run.queuedAt) <= Number(range) * 86_400_000));
  const visible = scoped.filter((run) => runMatches(run, filter));
  const jobIds = [...new Set(runs.map((run) => run.jobId))];
  return (
    <section className={TASK_CARD} aria-label="运行记录">
      <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">
        {FILTERS.map((item) => {
          const count = scoped.filter((run) => runMatches(run, item.key)).length;
          return count === 0 && item.key !== 'all' && filter !== item.key ? null : (
            <StatusChip key={item.key} active={filter === item.key} dot={item.dot} label={item.label} count={count} testKey={`run-${item.key}`} onClick={() => setFilter(item.key)} />
          );
        })}
        <span className="flex-1" />
        {jobIds.length > 1 ? (
          <select aria-label="任务" value={jobId} onChange={(event) => setJobId(event.target.value)} className={TASK_SELECT}>
            <option value="">全部任务</option>
            {jobIds.map((id) => <option key={id} value={id}>{names.get(id) || `已删除的任务 ${id.slice(-6)}`}</option>)}
          </select>
        ) : null}
        <select aria-label="触发方式" value={trigger} onChange={(event) => setTrigger(event.target.value)} className={TASK_SELECT}>
          <option value="">全部触发</option>
          {Object.entries(TRIGGER_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="时间范围" value={range} onChange={(event) => setRange(event.target.value)} className={TASK_SELECT}>
          {RANGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </div>
      {visible.length === 0
        ? <p className={`${TASK_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>{runs.length === 0 ? '还没有运行记录' : '没有符合条件的运行记录'}</p>
        : <RunRows {...props} runs={visible.slice(0, limit)} />}
      {visible.length > limit ? (
        <div className={`${TASK_LINE} px-[1.125rem] py-2.5 text-center`}>
          <Button variant="ghost" size="sm" onClick={() => setLimit((value) => value + PAGE_SIZE)}>再显示 {Math.min(PAGE_SIZE, visible.length - limit)} 条</Button>
        </div>
      ) : null}
    </section>
  );
}
