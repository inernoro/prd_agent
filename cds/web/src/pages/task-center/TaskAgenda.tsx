import { SurfaceCard } from '@/components/layout/SurfaceCard';
/** 日程：循环任务放顶上一行，其余任务按天排开。今天已执行的带结果，之后的是计划时刻。 */
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { buildAgenda, isFrequent, upcomingRuns, type AgendaEvent } from '@/lib/task-center-view';
import { countdownTo, formatClock, scheduleLabel, statusTone } from '@/lib/task-schedule-view';
import type { ScheduledJob, ScheduledJobRun } from '@/types/task-schedule';
import { TASK_CARD, TASK_LINE } from './TaskTable';

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const clock = (at: number): string => formatClock(new Date(at).toISOString());

interface AgendaProps {
  jobs: ScheduledJob[];
  projectName: (id: string) => string;
  now: number;
  onSelectJob: (job: ScheduledJob, fromCard?: boolean) => void;
}

export function TaskAgenda({ jobs, runs, projectName, now, onSelectJob }: AgendaProps & { runs: ScheduledJobRun[] }): JSX.Element {
  const days = buildAgenda(jobs, runs, now);
  const loops = jobs.filter((job) => job.enabled && isFrequent(job));
  return (
    <section className={TASK_CARD} aria-label="未来 7 天">
      <div className="flex min-h-14 flex-wrap items-center gap-2 px-[1.125rem] py-3">
        <h2 className="mr-2 text-sm font-bold">未来 7 天</h2>
        {loops.map((job) => (
          <button
            key={job.id} type="button" onClick={() => onSelectJob(job)} title={projectName(job.projectId)}
            className="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-lg bg-[hsl(var(--surface-sunken))] px-2.5 text-xs hover:text-primary"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{job.name}</span>
            <span className="shrink-0 text-muted-foreground">{scheduleLabel(job)}</span>
          </button>
        ))}
      </div>
      <div className={`${TASK_LINE} grid sm:grid-cols-2 lg:grid-cols-7`}>
        {days.map(({ start, events }, index) => {
          const date = new Date(start);
          return (
            <div
              key={start} data-agenda-day={index}
              className={`min-w-0 border-b border-[hsl(var(--hairline)/0.6)] p-2.5 lg:min-h-[18rem] lg:border-b-0 lg:border-l lg:first:border-l-0 ${index === 0 ? 'bg-primary/[0.04]' : ''}`}
            >
              <div className="mb-2 flex items-baseline gap-1.5 px-1">
                <span className={`text-[0.8125rem] font-semibold ${index === 0 ? 'text-primary' : ''}`}>{index === 0 ? '今天' : index === 1 ? '明天' : WEEKDAY[date.getDay()]}</span>
                <span className="cds-ident text-[0.6875rem] text-muted-foreground">{date.getMonth() + 1}/{date.getDate()}</span>
                <span className="ml-auto cds-ident text-[0.6875rem] text-muted-foreground">{events.length || ''}</span>
              </div>
              {events.length === 0 ? <p className="px-1 text-[0.6875rem] text-muted-foreground">无</p> : (
                <ul className="space-y-1">
                  {events.map((event) => (
                    <AgendaItem key={`${event.job.id}:${event.at}:${event.run?.id || ''}`} event={event} project={projectName(event.job.projectId)} onSelect={onSelectJob} />
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function AgendaItem({ event, project, onSelect }: { event: AgendaEvent; project: string; onSelect: AgendaProps['onSelectJob'] }): JSX.Element {
  const { job, run } = event;
  return (
    <li>
      <SurfaceCard asChild surfaceId={`job:${job.id}:agenda:${event.at}:${run?.id ?? ''}`}>
      <button
        type="button" onClick={() => onSelect(job, true)} title={`${job.name} · ${project}`}
        className={`flex w-full min-w-0 items-start gap-1.5 rounded-md border border-[hsl(var(--hairline))] px-2 py-1.5 text-left hover:border-primary/50 ${run ? 'bg-[hsl(var(--surface-sunken))]' : 'border-dashed'}`}
      >
        <span className={`mt-[0.3125rem] h-[0.375rem] w-[0.375rem] shrink-0 rounded-full ${run ? statusTone(run.status) : 'bg-[hsl(var(--hairline-strong))]'}`} />
        <span className="min-w-0">
          <span className="block cds-ident text-[0.6875rem] text-muted-foreground">{clock(event.at)}</span>
          <span className="line-clamp-2 break-words text-[0.75rem] leading-snug">{job.name}</span>
        </span>
      </button>
      </SurfaceCard>
    </li>
  );
}

export function UpcomingTasks({ jobs, projectName, now, onSelectJob, onSeeAll }: AgendaProps & { onSeeAll: () => void }): JSX.Element {
  const events = upcomingRuns(jobs, now);
  return (
    <section className={TASK_CARD} aria-label="接下来">
      <div className="flex items-center gap-2 px-[1.125rem] py-3">
        <h2 className="text-sm font-bold">接下来</h2>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={onSeeAll}>日程</Button>
      </div>
      {events.length === 0 ? <p className="px-[1.125rem] py-6 text-xs text-muted-foreground">没有定时触发</p> : (
        <ul className="space-y-0.5 px-2 pb-2">
          {events.map((event) => (
            <li key={`${event.job.id}:${event.at}`}>
              <button type="button" onClick={() => onSelectJob(event.job)} className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--surface-sunken))]/75">
                <span className="w-11 shrink-0 cds-ident text-[0.7812rem]">{clock(event.at)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[0.7812rem] font-medium">{event.job.name}</span>
                  <span className="block truncate text-[0.6875rem] text-muted-foreground">{projectName(event.job.projectId)}</span>
                </span>
                <span className="shrink-0 cds-ident text-[0.6875rem] text-muted-foreground">{countdownTo(new Date(event.at).toISOString(), now)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
