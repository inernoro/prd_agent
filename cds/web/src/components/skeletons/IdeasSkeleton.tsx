import { LoadingWaitHint } from './ContentLoading';

export type IdeasSkeletonView = 'list' | 'detail';

/** 按深链决定画哪一副：想法列表或单个想法。地址规则与页面同一个函数。 */
export function ideasSkeletonView(search: URLSearchParams): IdeasSkeletonView {
  return search.get('idea') ? 'detail' : 'list';
}

/** 想法页等待轮廓，与页面挂上后的布局同一副骨架。 */
export function IdeasSkeleton({ view = 'list' }: { view?: IdeasSkeletonView }): JSX.Element {
  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4" role="status" aria-label="加载想法" aria-busy="true" data-ideas-skeleton={view}>
    {view === 'list' ? <>
      <div className="flex items-center gap-3" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-6 w-20" />
        <div className="ml-auto cds-loading-skeleton-panel h-9 w-28 rounded-md" />
      </div>
      <div className="cds-loading-skeleton-line mt-2 h-4 w-64" aria-hidden="true" />
      <div className="grid gap-2" aria-hidden="true">
        {[0, 1, 2].map(index => <div key={index} className="flex min-h-[4.5rem] items-center gap-5 rounded-xl border border-border bg-card px-5">
          <div className="min-w-0 flex-1 space-y-2">
            <div className={`cds-loading-skeleton-line h-3.5 ${index === 1 ? 'w-1/3' : 'w-1/2'}`} />
            <div className="cds-loading-skeleton-line h-3 w-1/4" />
          </div>
          <div className="cds-loading-skeleton-line hidden h-1.5 w-28 md:block" />
          <div className="cds-loading-skeleton-line hidden h-3 w-48 md:block" />
          <div className="cds-loading-skeleton-line h-8 w-20" />
        </div>)}
      </div>
    </> : <>
      <div className="space-y-2" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-6 w-48" />
        <div className="cds-loading-skeleton-line h-3 w-64" />
      </div>
      <div className="cds-loading-skeleton-line mt-4 h-6 w-full" aria-hidden="true" />
      <div className="cds-loading-skeleton-panel h-40 w-full rounded-2xl" aria-hidden="true" />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_19rem]" aria-hidden="true">
        <div className="cds-loading-skeleton-panel h-56 rounded-2xl" />
        <div className="cds-loading-skeleton-panel h-56 rounded-2xl" />
      </div>
    </>}
    <LoadingWaitHint label="加载想法" />
  </div>;
}
