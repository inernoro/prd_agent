/** 任务详情里的走势与设置：近 30 天结果、最近每次用时，以及这条任务的运行约束。 */
import { daysSummary, runResultLabel, taskDays } from '@/lib/task-center-view';
import { formatDuration, statusTone } from '@/lib/task-schedule-view';
import type { ScheduledJob, ScheduledJobRun } from '@/types/task-schedule';
import { DayBars } from './TaskTable';

const BOX = 'min-w-0 rounded-md border border-[hsl(var(--hairline))] p-3';
const HEAD = 'mb-2 flex flex-wrap items-baseline gap-x-2 text-[0.7188rem] text-muted-foreground';
const AXIS = 'mt-1 flex justify-between cds-ident text-[0.625rem] text-muted-foreground';

export function TaskTrend({ job, runs, now }: { job: ScheduledJob; runs: ScheduledJobRun[]; now: number }): JSX.Element {
  const days = taskDays(job, runs, now);
  const summary = daysSummary(days);
  const recent = runs.filter((run) => typeof run.durationMs === 'number' && run.status !== 'skipped').slice(0, 40).reverse();
  const max = Math.max(1, ...recent.map((run) => run.durationMs || 0));
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className={BOX} data-task-trend>
        <div className={HEAD}>
          <span className="text-[0.7812rem] font-semibold text-foreground">近 30 天</span>
          <span>{summary.runs} 次</span>
          {summary.failed ? <span className="text-bad">失败 {summary.failed}</span> : null}
          {summary.rate === null ? null : <span>成功率 {summary.rate}%</span>}
        </div>
        <DayBars days={days} className="h-16" />
        <div className={AXIS}><span>{days[0].day.slice(5)}</span><span>今天</span></div>
      </div>
      <div className={BOX}>
        <div className={HEAD}>
          <span className="text-[0.7812rem] font-semibold text-foreground">每次用时</span>
          {recent.length ? <span>最近 {recent.length} 次，最长 {formatDuration(max)}</span> : null}
        </div>
        {recent.length === 0 ? <p className="flex h-16 items-center text-xs text-muted-foreground">还没有样本</p> : (
          <div className="flex h-16 items-end gap-[2px]">
            {recent.map((run) => (
              <span
                key={run.id} title={`${new Date(run.queuedAt).toLocaleString()} · ${runResultLabel(run)} · ${formatDuration(run.durationMs)}`}
                className={`max-w-[1rem] flex-1 rounded-t-[2px] opacity-80 ${statusTone(run.status)}`}
                style={{ height: `${Math.max(4, (run.durationMs || 0) / max * 100)}%` }}
              />
            ))}
          </div>
        )}
        <div className={AXIS}><span>更早</span><span>最近</span></div>
      </div>
    </div>
  );
}

export function TaskFacts({ job }: { job: ScheduledJob }): JSX.Element {
  const verdicts = job.completion?.allowedVerdicts;
  const facts: Array<[string, string]> = [
    ['超时', `${job.timeoutSeconds} 秒`],
    ['失败重试', job.retryCount ? `${job.retryCount} 次` : '不重试'],
    ['漏跑宽限', `${job.scheduleGraceSeconds ?? 120} 秒`],
    ['上一轮没跑完', '跳过这一轮'],
    ['完成条件', job.completion ? `至少 ${job.completion.minCount} 份报告${verdicts?.length === 1 ? '且结论通过' : ''}` : '动作全部成功'],
    ['时区', job.schedule.timezone || 'Asia/Shanghai'],
  ];
  return (
    <dl className={`${BOX} grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3`} data-task-facts>
      {facts.map(([label, value]) => (
        <div key={label} className="min-w-0"><dt className="text-[0.6875rem] text-muted-foreground">{label}</dt><dd className="truncate" title={value}>{value}</dd></div>
      ))}
      {job.description ? (
        <div className="col-span-full min-w-0"><dt className="text-[0.6875rem] text-muted-foreground">说明</dt><dd className="whitespace-pre-wrap break-words">{job.description}</dd></div>
      ) : null}
    </dl>
  );
}
