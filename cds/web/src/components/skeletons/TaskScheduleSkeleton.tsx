import type { TaskSection } from '@/lib/task-center-view';

export const TASK_LAYOUT = {
  root: 'flex flex-col gap-3 xl:min-h-0 xl:flex-1',
  columns: 'grid flex-1 gap-3 xl:min-h-0 xl:grid-rows-[minmax(0,1fr)] xl:grid-cols-[18.75rem_minmax(0,1fr)]',
  panel: 'flex min-h-0 flex-col overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]',
  indexHeader: 'flex shrink-0 items-center gap-2 border-b border-[hsl(var(--hairline))] px-3 py-2.5',
  timelineHeader: 'items-center justify-between border-b border-[hsl(var(--hairline))] px-4 py-2',
  runHeader: 'flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[hsl(var(--hairline))] px-4 py-2.5',
} as const;

const SECTIONS: ReadonlyArray<{ id: TaskSection; label: string }> = [
  { id: 'tasks', label: '全部任务' },
  { id: 'runs', label: '运行记录' },
  { id: 'calendar', label: '日程' },
  { id: 'platform', label: '平台任务' },
];

export const TASK_SECTIONS_CLASS = 'flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-7 pt-5 max-sm:px-4';

export function TaskCenterNavigation({ section, badgeFor, onSelect }: {
  section: TaskSection; badgeFor?: (id: TaskSection) => string; onSelect?: (id: TaskSection) => void;
}): JSX.Element {
  return <nav aria-label="任务中心分区" className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[hsl(var(--hairline))] px-6 py-2.5 max-sm:px-4">
    {SECTIONS.map(item => {
      const badge = badgeFor?.(item.id);
      return <button
        key={item.id} type="button" aria-pressed={section === item.id} onClick={() => onSelect?.(item.id)} disabled={!onSelect}
        className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[0.7812rem] transition-colors duration-150 ${section === item.id ? 'bg-primary/[0.12] font-semibold text-primary' : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'}`}
      >
        {item.label}
        {badge ? <span className="cds-ident text-[0.6562rem] opacity-70">{badge}</span> : null}
        {!onSelect && item.id === 'tasks' ? <span className="cds-loading-skeleton-line h-2 w-5" /> : null}
      </button>;
    })}
  </nav>;
}

function SkeletonTable({ rows, chips = 3 }: { rows: number; chips?: number }): JSX.Element {
  return <div className="cds-surface-raised cds-hairline min-w-0 overflow-hidden rounded-[0.875rem] border">
    <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">{Array.from({ length: chips }, (_, index) => <span key={index} className="cds-loading-skeleton-panel h-8 w-20 rounded-lg" />)}</div>
    {Array.from({ length: rows }, (_, index) => <div key={index} className="flex items-center gap-4 border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-3">
      <span className="min-w-0 flex-1 space-y-2"><span className="cds-loading-skeleton-line block h-3 w-3/5" /><span className="cds-loading-skeleton-line block h-3 w-2/5" /></span>
      <span className="cds-loading-skeleton-panel h-8 w-32 rounded-lg max-sm:w-16" />
    </div>)}
  </div>;
}

export function TaskScheduleSkeleton({ section = 'tasks', detail = false }: { section?: TaskSection; detail?: boolean }): JSX.Element {
  return <div className="flex h-full min-h-0 flex-col" role="status" aria-busy="true" aria-label="加载任务调度配置" data-task-schedule-skeleton>
    <TaskCenterNavigation section={section} />
    <div className={TASK_SECTIONS_CLASS} aria-hidden="true">
      {detail ? <div className={TASK_LAYOUT.root}><div className={TASK_LAYOUT.columns}>
        {[4, 5].map(rows => <div key={rows} className={`${TASK_LAYOUT.panel} p-3`}>{Array.from({ length: rows }, (_, index) => <span key={index} className="cds-loading-skeleton-panel mb-2 block h-14 rounded-md" />)}</div>)}
      </div></div> : section === 'tasks' ? <div className="flex min-w-0 flex-col gap-4">
        <SkeletonTable rows={4} chips={4} />
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]"><SkeletonTable rows={5} chips={1} /><SkeletonTable rows={4} chips={1} /></div>
      </div> : <SkeletonTable rows={7} />}
    </div>
  </div>;
}
