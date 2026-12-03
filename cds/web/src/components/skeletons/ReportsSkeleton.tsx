/**
 * 清单的布局约定，正文与骨架共用。没有外框、没有底色条、没有行间横线：
 * 靠间距、分组标题和结论图标区分；唯一的边界是清单与正文之间那条能拖的线。
 */
export const REPORTS_LEDGER = {
  shell: 'flex h-full min-h-0 flex-col bg-card',
  gutter: (compact: boolean): string => (compact ? 'px-4 lg:px-3' : 'px-4 lg:px-5'),
  heading: (compact: boolean): string => `flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 py-2.5 ${compact ? 'px-4 lg:px-3' : 'px-4 lg:px-5'}`,
  /** 桌面整页一份一行；收窄或在手机上变成「图标 + 标题 + 第二行」。 */
  row: (compact: boolean): string => `group grid cursor-pointer grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 px-4 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/70 ${compact
    ? 'lg:grid-cols-[1.25rem_minmax(0,1fr)_2rem] lg:gap-x-2.5 lg:px-3 lg:py-2'
    : 'lg:min-h-[2.6rem] lg:grid-cols-[1.25rem_minmax(0,1fr)_9rem_6rem_minmax(0,20rem)_6rem_2rem] lg:items-center lg:gap-x-4 lg:px-5 lg:py-1'}`,
} as const;

export function ReportsSkeleton({ overview = false }: { overview?: boolean }): JSX.Element {
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" role="status" aria-label="正在加载验收报告" aria-busy="true" data-reports-skeleton>
    {overview ? <div className="cds-loading-skeleton-panel h-44 rounded-lg" aria-hidden="true" /> : <div className="min-h-0 flex-1 overflow-hidden" aria-hidden="true">
      <div className={REPORTS_LEDGER.heading(false)}>
        <div className="flex min-w-0 flex-wrap items-center gap-0.5">{[0, 1, 2, 3].map(index => <span key={index} className="cds-loading-skeleton-panel h-[1.875rem] w-16 rounded-md" />)}</div>
        <div className="flex min-w-0 basis-full items-center gap-1 lg:flex-1 lg:basis-[24rem] lg:justify-end">
          <span className="cds-loading-skeleton-panel h-8 min-w-[8rem] flex-1 rounded-md lg:max-w-[18rem]" /><span className="cds-loading-skeleton-line h-4 w-[7.75rem]" />
        </div>
      </div>
      {[3, 4, 3, 5].map((count, group) => <div key={group}>
        <div className={`pb-1 pt-3 ${REPORTS_LEDGER.gutter(false)}`}><div className="flex h-5 items-center"><span className="cds-loading-skeleton-line h-3.5 w-28" /></div></div>
        {Array.from({ length: count }, (_, index) => <div key={index} className={REPORTS_LEDGER.row(false)}>
          <span className="cds-loading-skeleton-panel h-[1.125rem] w-[1.125rem] rounded-full" />
          <span className="min-w-0"><span className="flex h-5 items-center"><span className="cds-loading-skeleton-line h-3.5 w-72 max-w-full" /></span><span className="mt-1.5 flex h-4 items-center lg:hidden"><span className="cds-loading-skeleton-line h-3 w-40 max-w-full" /></span></span>
          {['w-12', 'w-10', 'w-40', 'w-10'].map((width, cell) => <span key={cell} className={`cds-loading-skeleton-line hidden h-3 max-w-full lg:block ${width} ${cell === 3 ? 'justify-self-end' : ''}`} />)}
          <span className="h-[3.25rem] w-[3.25rem] lg:h-8 lg:w-8" />
        </div>)}
      </div>)}
    </div>}
  </div>;
}
