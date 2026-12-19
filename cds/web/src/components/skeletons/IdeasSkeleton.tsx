import { LoadingWaitHint } from './ContentLoading';

export type IdeasSkeletonView = 'guide' | 'board' | 'detail';

/** 按深链决定画哪一副：引导页、看板或单个想法。地址规则与页面同一个函数。 */
export function ideasSkeletonView(search: URLSearchParams): IdeasSkeletonView {
  if (search.get('idea')) return 'detail';
  return search.get('view') === 'board' ? 'board' : 'guide';
}

/** 想法页等待轮廓，与页面挂上后的布局同一副骨架。 */
export function IdeasSkeleton({ view = 'guide' }: { view?: IdeasSkeletonView }): JSX.Element {
  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4" role="status" aria-label="加载从想法开始" aria-busy="true" data-ideas-skeleton={view}>
    {view === 'guide' ? <>
      <div className="cds-loading-skeleton-panel h-40 w-full rounded-lg" aria-hidden="true" />
      <div className="grid gap-3 md:grid-cols-3" aria-hidden="true">
        {[0, 1, 2].map(index => <div key={index} className="cds-loading-skeleton-panel h-44 rounded-lg" />)}
      </div>
    </> : <>
      <div className="flex flex-wrap items-center gap-3" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-5 w-32" />
        <div className="ml-auto cds-loading-skeleton-panel h-9 w-48 rounded-md" />
      </div>
      {view === 'detail' ? <div className="cds-loading-skeleton-panel h-14 w-full rounded-lg" aria-hidden="true" /> : null}
      <div className="grid gap-2" aria-hidden="true">
        {[0, 1, 2].map(index => <div key={index} className="flex min-h-[4.5rem] items-center gap-4 rounded-lg border border-border bg-card px-4">
          <div className="min-w-0 flex-1 space-y-2">
            <div className={`cds-loading-skeleton-line h-3.5 ${index === 1 ? 'w-1/3' : 'w-1/2'}`} />
            <div className="cds-loading-skeleton-line h-3 w-1/4" />
          </div>
          <div className="cds-loading-skeleton-line hidden h-3 w-16 md:block" />
          <div className="cds-loading-skeleton-line hidden h-3 w-16 md:block" />
        </div>)}
      </div>
    </>}
    <LoadingWaitHint label="加载从想法开始" />
  </div>;
}
