/** CDS 自己按周期跑的后台工作。这里只看状态；它们由平台自动执行，不在这里启停。 */
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { releaseMoment } from '@/lib/releaseActivity';
import { formatFleetAgo } from '@/lib/releaseFleet';
import { intervalText } from '@/lib/task-center-view';
import { countdownTo, formatDuration } from '@/lib/task-schedule-view';
import type { PlatformTask } from '@/types/task-schedule';
import { StatusChip, TASK_CARD, TASK_LINE } from './TaskTable';

type Status = PlatformTask['status'];
const COLUMNS = 'minmax(10rem,1fr) 4.5rem 6rem 6rem minmax(0,1.8fr) 7rem 5rem 8rem';
const ORDER: Status[] = ['failed', 'attention', 'running', 'success', 'waiting'];
const VIEW: Record<Status, { label: string; dot: string; ink: string }> = {
  waiting: { label: '还没执行', dot: 'bg-[hsl(var(--hairline-strong))]', ink: 'text-muted-foreground' },
  running: { label: '执行中', dot: 'bg-primary', ink: 'text-primary' },
  success: { label: '正常', dot: 'bg-ok', ink: 'text-ok' },
  attention: { label: '有发现', dot: 'bg-warn', ink: 'text-warn' },
  failed: { label: '没跑成', dot: 'bg-bad', ink: 'text-bad' },
};

export function PlatformTasks({ tasks, loading, error, now, onRetry }: {
  tasks: PlatformTask[] | null; loading: boolean; error: string; now: number; onRetry: () => void;
}): JSX.Element {
  const [status, setStatus] = useState<Status | null>(null);
  if (!tasks) {
    return loading ? <ContentLoading label="读取平台任务" variant="table" /> : (
      <section role="alert" className={`${TASK_CARD} flex flex-wrap items-center gap-3 px-[1.125rem] py-5 text-sm`}>
        {error || '平台任务读取失败'}<Button variant="outline" size="sm" onClick={onRetry}>重试</Button>
      </section>
    );
  }
  const visible = tasks.filter((task) => !status || task.status === status)
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
  return (
    <section className={TASK_CARD} aria-label="平台任务">
      <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">
        <StatusChip active={status === null} label="平台任务" count={tasks.length} onClick={() => setStatus(null)} />
        {ORDER.map((key) => {
          const count = tasks.filter((task) => task.status === key).length;
          return count === 0 && status !== key ? null : (
            <StatusChip key={key} active={status === key} dot={VIEW[key].dot} label={VIEW[key].label} count={count} onClick={() => setStatus(status === key ? null : key)} />
          );
        })}
        {error ? <span role="alert" className="text-xs text-bad">刷新失败：{error}</span> : null}
      </div>
      {tasks.length === 0 ? <p className={`${TASK_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>这个实例没有平台任务</p> : (
        <div className={`${TASK_LINE} grid gap-3 bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2 text-[0.6875rem] text-muted-foreground max-lg:hidden`} style={{ gridTemplateColumns: COLUMNS }}>
          <span>任务</span><span>类别</span><span>周期</span><span>状态</span><span>结果</span><span>上次</span><span>用时</span><span>下次</span>
        </div>
      )}
      <ul>
        {visible.map((task) => (
          <li
            key={task.id} data-platform-task={task.id} style={{ gridTemplateColumns: COLUMNS }}
            className={`${TASK_LINE} grid items-center gap-x-3 gap-y-1 px-[1.125rem] py-3 text-[0.7812rem] max-lg:!grid-cols-2 ${task.status === 'failed' ? 'bg-bad-soft' : ''}`}
          >
            <span className="min-w-0 truncate font-semibold" title={task.name}>{task.name}</span>
            <span className="text-xs text-muted-foreground max-lg:text-right">{task.group}</span>
            <span className="text-xs">{intervalText(task.intervalMs)}</span>
            <span className={`flex items-center gap-1.5 text-xs max-lg:justify-end ${VIEW[task.status].ink}`}>
              <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${VIEW[task.status].dot}`} />{VIEW[task.status].label}
            </span>
            <span className="line-clamp-2 min-w-0 break-words text-xs text-muted-foreground max-lg:col-span-2" title={task.message}>{task.message || '—'}</span>
            <span className="text-xs text-muted-foreground">{task.lastFinishedAt ? formatFleetAgo(Date.parse(task.lastFinishedAt), now) : '—'}</span>
            <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:text-right">{formatDuration(task.durationMs)}</span>
            <span className="cds-ident text-[0.7188rem]" title={releaseMoment(task.nextRunAt, now)}>{countdownTo(task.nextRunAt, now)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
