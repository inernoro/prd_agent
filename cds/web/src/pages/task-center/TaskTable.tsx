import { SurfaceCard } from '@/components/layout/SurfaceCard';
/** 任务中心第一屏：全部任务一张表，状态数可以点着筛选，启停和执行就在行内。 */
import { useState } from 'react';
import { Copy, Globe2, MoreHorizontal, Pencil, Play, Rocket, Search, Terminal, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { DropdownItem, DropdownMenu } from '@/components/ui/dropdown-menu';
import { releaseMoment } from '@/lib/releaseActivity';
import { formatFleetAgo } from '@/lib/releaseFleet';
import {
  ACTION_LABEL, TASK_SORTS, TASK_STATUSES, daysSummary, isTaskRunning, runNeedsConfirm, runResultLabel, sortTasks, taskActions, taskDays, taskHasStatus, taskIsBad,
  type TaskDay, type TaskSortKey, type TaskStatusKey,
} from '@/lib/task-center-view';
import { countdownTo, formatDuration, scheduleLabel, taskHealthTone } from '@/lib/task-schedule-view';
import type { ScheduledJob, ScheduledJobRun, TargetType } from '@/types/task-schedule';

export const TASK_CARD = 'cds-surface-raised cds-hairline min-w-0 overflow-hidden rounded-[0.875rem] border';
export const TASK_LINE = 'border-t border-[hsl(var(--hairline)/0.6)]';
export const TASK_SELECT = 'h-8 max-w-[12rem] rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-[0.75rem]';
const COLUMNS = 'minmax(11rem,1.3fr) 8rem minmax(8rem,1fr) 9.5rem 10rem 7.5rem 11.5rem';

export const ACTION_ICON: Record<TargetType, typeof Globe2> = { http: Globe2, command: Terminal, release: Rocket };
const STATUS_DOT: Record<TaskStatusKey, string> = { attention: 'bg-bad', running: 'bg-primary', enabled: 'bg-ok', paused: 'bg-muted-foreground' };

export function StatusChip({ active, dot, label, count, onClick, testKey }: {
  active: boolean; dot?: string; label: string; count: number; onClick: () => void; testKey?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      data-status-chip={testKey}
      aria-pressed={active}
      onClick={onClick}
      className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[0.7812rem] ${active ? 'bg-[hsl(var(--surface-sunken))] font-semibold' : 'hover:bg-[hsl(var(--surface-sunken))]'}`}
    >
      {dot ? <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} /> : null}
      {label} <span className="cds-ident">{count}</span>
    </button>
  );
}

export function TaskSwitch({ job, busy, onToggle }: { job: ScheduledJob; busy: boolean; onToggle: (job: ScheduledJob) => void }): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={job.enabled}
      aria-label={`${job.enabled ? '停用' : '启用'} ${job.name}`}
      title={job.enabled ? '停用' : '启用'}
      disabled={busy}
      onClick={(event) => { event.stopPropagation(); onToggle(job); }}
      className={`relative h-[1.1875rem] w-[2.125rem] shrink-0 rounded-full transition-colors disabled:opacity-50 ${job.enabled ? 'bg-primary' : 'bg-[hsl(var(--hairline-strong))]'}`}
    >
      <span className={`absolute top-0.5 h-[0.9375rem] w-[0.9375rem] rounded-full bg-[hsl(var(--surface-raised))] shadow transition-[left] ${job.enabled ? 'left-[1.0625rem]' : 'left-0.5'}`} />
    </button>
  );
}

export function RunButton({ job, running, onRun, primary = false }: { job: ScheduledJob; running: boolean; onRun: (jobId: string) => void; primary?: boolean }): JSX.Element {
  const label = running ? '执行中' : primary ? '立即执行' : '执行';
  const variant = primary ? 'default' : 'outline';
  if (!runNeedsConfirm(job)) {
    return <Button variant={variant} size="sm" disabled={running} title="立即执行" onClick={(event) => { event.stopPropagation(); onRun(job.id); }}><Play />{label}</Button>;
  }
  const actions = taskActions(job);
  const release = actions.some((action) => action.type === 'release' && !action.dryRun && !action.requireApproval);
  return (
    <span onClick={(event) => event.stopPropagation()}>
      <ConfirmAction
        trigger={<Button variant={variant} size="sm" disabled={running} title="立即执行"><Play />{label}</Button>}
        scopeKey={job.id} destructive={false} title={`立即执行「${job.name}」？`}
        description={release ? '会真的发布到目标环境。' : `依次执行 ${actions.length} 个动作。`}
        confirmLabel="执行" onConfirm={() => onRun(job.id)}
      />
    </span>
  );
}

/** 一天一根，高度按当天次数，失败露红；没执行的那天只留底线。 */
export function DayBars({ days, className = 'h-5' }: { days: TaskDay[]; className?: string }): JSX.Element {
  const total = (day: TaskDay) => day.success + day.failed + day.skipped;
  const max = Math.max(1, ...days.map(total));
  return (
    <span className={`flex items-end gap-px ${className}`} aria-hidden="true">
      {days.map((day) => (
        <span
          key={day.day}
          title={`${day.day}：成功 ${day.success}，失败 ${day.failed}，跳过 ${day.skipped}`}
          className="flex min-w-[2px] flex-1 flex-col justify-end overflow-hidden rounded-[1px]"
          style={{ height: total(day) === 0 ? '2px' : `${Math.max(25, total(day) / max * 100)}%` }}
        >
          {total(day) === 0 ? <span className="h-full bg-[hsl(var(--hairline-strong))]" /> : null}
          {day.failed > 0 ? <span className="min-h-[3px] bg-bad" style={{ flexGrow: day.failed }} /> : null}
          {day.skipped > 0 ? <span className="bg-warn/60" style={{ flexGrow: day.skipped }} /> : null}
          {day.success > 0 ? <span className="bg-ok/80" style={{ flexGrow: day.success }} /> : null}
        </span>
      ))}
    </span>
  );
}

export interface TaskTableProps {
  jobs: ScheduledJob[];
  /** 从项目页进来时先筛到这个项目。 */
  initialProject?: string;
  runsByJob: Map<string, ScheduledJobRun[]>;
  projectName: (id: string) => string;
  actionText: (job: ScheduledJob) => string;
  now: number;
  wide: boolean;
  runningId: string;
  togglingId: string;
  onOpen: (job: ScheduledJob, card?: boolean) => void;
  onOpenRun: (run: ScheduledJobRun) => void;
  onRun: (jobId: string) => void;
  onToggle: (job: ScheduledJob) => void;
  onEdit: (job: ScheduledJob) => void;
  onDuplicate: (job: ScheduledJob) => void;
  onDelete: (job: ScheduledJob) => void;
}

export function TaskMenu({ job, onEdit, onDuplicate, onDelete }: Pick<TaskTableProps, 'onEdit' | 'onDuplicate' | 'onDelete'> & { job: ScheduledJob }): JSX.Element {
  return (
    <DropdownMenu width={170} trigger={<Button variant="outline" size="sm" aria-label={`${job.name} 的更多操作`}><MoreHorizontal /></Button>}>
      <DropdownItem onSelect={() => onEdit(job)}><Pencil className="h-4 w-4" />编辑</DropdownItem>
      <DropdownItem onSelect={() => onDuplicate(job)}><Copy className="h-4 w-4" />复制一份</DropdownItem>
      <DropdownItem destructive onSelect={() => onDelete(job)}><Trash2 className="h-4 w-4" />删除</DropdownItem>
    </DropdownMenu>
  );
}

export function TaskTable(props: TaskTableProps): JSX.Element {
  const { jobs, runsByJob, projectName, actionText, now, wide, onOpen } = props;
  const [query, setQuery] = useState('');
  const [project, setProject] = useState(() => jobs.some((job) => job.projectId === props.initialProject) ? props.initialProject || '' : '');
  const [type, setType] = useState<'' | TargetType>('');
  const [status, setStatus] = useState<TaskStatusKey | null>(null);
  const [sort, setSort] = useState<TaskSortKey>('attention');
  const projects = [...new Set(jobs.map((job) => job.projectId))];
  const types = (['http', 'command', 'release'] as const).filter((item) => jobs.some((job) => taskActions(job).some((action) => action.type === item)));
  const scoped = jobs.filter((job) => (!project || job.projectId === project) && (!type || taskActions(job).some((action) => action.type === type)));
  const searchable = jobs.length > 5;
  const keyword = searchable ? query.trim().toLowerCase() : '';
  const visible = sortTasks(scoped, sort, now).filter((job) => (!status || taskHasStatus(job, status, now))
    && (!keyword || `${job.name} ${job.description || ''} ${projectName(job.projectId)} ${actionText(job)}`.toLowerCase().includes(keyword)));

  const name = (job: ScheduledJob): JSX.Element => (
    <span className="block min-w-0">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${taskHealthTone(job)}`} />
        <span className="truncate text-[0.8438rem] font-semibold" title={job.name}>{job.name}</span>
      </span>
      <span className="block truncate pl-[0.8125rem] text-[0.6875rem] text-muted-foreground">
        {job.enabled && taskIsBad(job) && job.health ? <span className="text-bad">{job.health.message} · </span> : null}{projectName(job.projectId)}
      </span>
    </span>
  );
  const operations = (job: ScheduledJob): JSX.Element => (
    <span className="flex items-center justify-end gap-2" onClick={(event) => event.stopPropagation()}>
      <TaskSwitch job={job} busy={props.togglingId === job.id} onToggle={props.onToggle} />
      <RunButton job={job} running={props.runningId === job.id || isTaskRunning(job)} onRun={props.onRun} />
      <TaskMenu job={job} onEdit={props.onEdit} onDuplicate={props.onDuplicate} onDelete={props.onDelete} />
    </span>
  );
  const cells = (job: ScheduledJob) => ({
    chain: <ChainCell job={job} text={actionText(job)} />,
    last: <LastRunCell job={job} run={runsByJob.get(job.id)?.[0]} now={now} onOpenRun={props.onOpenRun} />,
    trend: <TrendCell job={job} runs={runsByJob.get(job.id) || []} now={now} />,
    next: <NextRunCell job={job} now={now} />,
  });

  return (
    <section className={TASK_CARD} aria-label="全部任务">
      <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">
        <StatusChip active={status === null} label="任务" count={scoped.length} onClick={() => setStatus(null)} testKey="all" />
        {TASK_STATUSES.map((item) => {
          const count = scoped.filter((job) => taskHasStatus(job, item.key, now)).length;
          return count === 0 && status !== item.key ? null : (
            <StatusChip key={item.key} active={status === item.key} dot={STATUS_DOT[item.key]} label={item.label} count={count}
              testKey={item.key} onClick={() => setStatus(status === item.key ? null : item.key)} />
          );
        })}
        <span className="flex-1" />
        {searchable ? (
          <label className="flex h-8 w-[14rem] min-w-0 items-center gap-2 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-[0.7812rem] focus-within:border-[hsl(var(--hairline-strong))] max-lg:w-full">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="名称、项目、地址、命令" aria-label="搜索任务" className="min-w-0 flex-1 bg-transparent outline-none" />
          </label>
        ) : null}
        {projects.length > 1 ? (
          <select aria-label="项目" value={project} onChange={(event) => setProject(event.target.value)} className={TASK_SELECT}>
            <option value="">全部项目</option>
            {projects.map((id) => <option key={id} value={id}>{projectName(id)}</option>)}
          </select>
        ) : null}
        {types.length > 1 ? (
          <select aria-label="动作类型" value={type} onChange={(event) => setType(event.target.value as typeof type)} className={TASK_SELECT}>
            <option value="">全部动作</option>
            {types.map((item) => <option key={item} value={item}>{ACTION_LABEL[item]}</option>)}
          </select>
        ) : null}
        {jobs.length > 1 ? (
          <select aria-label="排序" value={sort} onChange={(event) => setSort(event.target.value as TaskSortKey)} className={TASK_SELECT}>
            {TASK_SORTS.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
        ) : null}
      </div>
      {visible.length === 0 ? (
        <p className={`${TASK_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>
          没有符合条件的任务
          <button type="button" className="ml-3 text-primary underline" onClick={() => { setQuery(''); setProject(''); setType(''); setStatus(null); }}>清除筛选</button>
        </p>
      ) : wide ? (
        <>
          <div className={`${TASK_LINE} grid gap-3 bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2 text-[0.6875rem] text-muted-foreground`} style={{ gridTemplateColumns: COLUMNS }}>
            <span>任务</span><span>触发</span><span>动作</span><span>最近一次</span><span>近 30 天</span><span>下次执行</span><span className="text-right">操作</span>
          </div>
          {visible.map((job) => {
            const cell = cells(job);
            return (
              <div
                key={job.id} data-job-row={job.id} role="button" tabIndex={0} onClick={() => onOpen(job)}
                onKeyDown={(event) => { if (event.key === 'Enter' && event.target === event.currentTarget) onOpen(job); }}
                className={`${TASK_LINE} grid cursor-pointer items-center gap-3 px-[1.125rem] py-2.5 text-[0.7812rem] transition-colors hover:bg-[hsl(var(--surface-sunken))] ${taskIsBad(job) ? 'bg-bad-soft' : ''}`}
                style={{ gridTemplateColumns: COLUMNS }}
              >
                {name(job)}<span className="truncate text-xs" title={scheduleLabel(job)}>{scheduleLabel(job)}</span>{cell.chain}{cell.last}{cell.trend}{cell.next}{operations(job)}
              </div>
            );
          })}
        </>
      ) : (
        <div className={`${TASK_LINE} grid gap-3 p-3.5 md:grid-cols-2`}>
          {visible.map((job) => {
            const cell = cells(job);
            return (
              <SurfaceCard key={job.id} surfaceId={`job:${job.id}:list`}
                data-job-row={job.id} tabIndex={0} onClick={() => onOpen(job, true)}
                onKeyDown={event => { if (event.key === 'Enter' && event.target === event.currentTarget) onOpen(job, true); }}
                className={`flex min-w-0 cursor-pointer flex-col rounded-[0.625rem] border p-3 ${taskIsBad(job) ? 'border-bad/30 bg-bad-soft' : 'border-[hsl(var(--hairline))]'}`}
              >
                {name(job)}
                <dl className="mt-2.5 grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-xs [&_dt]:text-[0.7188rem] [&_dt]:text-muted-foreground">
                  <dt>触发</dt><dd>{scheduleLabel(job)}</dd>
                  <dt>动作</dt><dd className="min-w-0">{cell.chain}</dd>
                  <dt>最近一次</dt><dd className="min-w-0">{cell.last}</dd>
                  <dt>近 30 天</dt><dd className="min-w-0">{cell.trend}</dd>
                  <dt>下次执行</dt><dd className="min-w-0">{cell.next}</dd>
                </dl>
                <div className="mt-auto pt-3 [&_button:not([role=switch])]:h-11">{operations(job)}</div>
              </SurfaceCard>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ChainCell({ job, text }: { job: ScheduledJob; text: string }): JSX.Element {
  const actions = taskActions(job);
  return (
    <span className="block min-w-0">
      <span className="flex items-center gap-2 text-xs">
        {[...new Set(actions.map((action) => action.type))].map((item) => {
          const Icon = ACTION_ICON[item];
          return <span key={item} className="flex items-center gap-1"><Icon className="h-3.5 w-3.5 text-muted-foreground" />{ACTION_LABEL[item]}</span>;
        })}
        {actions.length > 1 ? <span className="text-muted-foreground">{actions.length} 步</span> : null}
      </span>
      <span className="block truncate text-[0.6875rem] text-muted-foreground" title={text}>{text}</span>
    </span>
  );
}

function LastRunCell({ job, run, now, onOpenRun }: { job: ScheduledJob; run?: ScheduledJobRun; now: number; onOpenRun: (run: ScheduledJobRun) => void }): JSX.Element {
  if (!run) {
    // 运行记录会裁剪，任务自己记着最后一次的结果。
    if (!job.lastRunAt || !job.lastRunStatus) return <span className="text-xs text-muted-foreground">还没执行过</span>;
    return (
      <span className="block min-w-0">
        <span className={`block truncate text-xs ${job.lastRunStatus === 'failed' ? 'text-bad' : 'text-ok'}`}>{runResultLabel({ status: job.lastRunStatus })}</span>
        <span className="block truncate text-[0.6875rem] text-muted-foreground">{formatFleetAgo(Date.parse(job.lastRunAt), now)}</span>
      </span>
    );
  }
  const tone = run.status === 'failed' ? 'text-bad' : run.status === 'skipped' ? 'text-warn' : run.status === 'success' ? 'text-ok' : 'text-primary';
  return (
    <button type="button" title="查看日志" onClick={(event) => { event.stopPropagation(); onOpenRun(run); }} className="block w-full min-w-0 text-left hover:underline">
      <span className={`block truncate text-xs ${tone}`}>{runResultLabel(run)}</span>
      <span className="block truncate text-[0.6875rem] text-muted-foreground">{formatFleetAgo(Date.parse(run.startedAt || run.queuedAt), now)} · {formatDuration(run.durationMs)}</span>
    </button>
  );
}

function TrendCell({ job, runs, now }: { job: ScheduledJob; runs: ScheduledJobRun[]; now: number }): JSX.Element {
  const days = taskDays(job, runs, now);
  const summary = daysSummary(days);
  return (
    <span className="block min-w-0">
      <DayBars days={days} />
      <span className="mt-0.5 block truncate text-[0.6875rem] text-muted-foreground">
        {summary.runs === 0 ? '没有执行' : `${summary.runs} 次${summary.rate === null ? '' : ` · 成功 ${summary.rate}%`}`}
      </span>
    </span>
  );
}

function NextRunCell({ job, now }: { job: ScheduledJob; now: number }): JSX.Element {
  if (!job.enabled) {
    return <span className={`text-xs ${job.autoDisabledReason ? 'text-bad' : 'text-muted-foreground'}`} title={job.autoDisabledReason}>{job.autoDisabledReason ? '已自动停用' : '已停用'}</span>;
  }
  if (!job.nextRunAt) return <span className="text-xs text-muted-foreground">{job.schedule.type === 'push' ? '等推送' : '手动执行'}</span>;
  return (
    <span className="block min-w-0">
      <span className="block truncate text-xs">{releaseMoment(job.nextRunAt, now)}</span>
      <span className="block truncate cds-ident text-[0.6875rem] text-muted-foreground">{countdownTo(job.nextRunAt, now)}</span>
    </span>
  );
}
