/** 发布中心主页面的骨架：和加载完成后的布局一致（电脑上是页头 + 矩阵 + 右侧详情，手机上是三块卡片）。 */
export function ReleaseHubSkeleton(): JSX.Element {
  const card = 'cds-surface-raised cds-hairline overflow-hidden rounded-[0.875rem] border';
  return (
    <div role="status" aria-busy="true" aria-label="正在加载发布中心" data-release-hub-skeleton>
      <div className="flex flex-col gap-3 max-sm:hidden" aria-hidden="true">
        <div className="flex items-end justify-between gap-2">
          <div className="space-y-2"><div className="cds-loading-skeleton-line h-6 w-40" /><div className="cds-loading-skeleton-line h-3 w-64" /></div>
          <div className="cds-loading-skeleton-panel h-9 w-44 rounded-lg" />
        </div>
        <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <div className={card}>
            <div className="flex h-14 items-center gap-6 px-3"><span className="cds-loading-skeleton-line h-3 w-12" /><span className="flex-1" />{[0, 1, 2, 3].map((i) => <span key={i} className="cds-loading-skeleton-line h-4 w-12" />)}</div>
            {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="flex h-12 items-center gap-6 border-t border-[hsl(var(--hairline)/0.6)] px-3"><span className="cds-loading-skeleton-line h-4 w-56 max-w-full" /><span className="flex-1" />{[0, 1, 2, 3].map((c) => <span key={c} className="cds-loading-skeleton-panel h-6 w-12 rounded-full" />)}</div>)}
          </div>
          <div className={`${card} space-y-3 p-3 max-xl:hidden`}><div className="cds-loading-skeleton-line h-5 w-24" /><div className="cds-loading-skeleton-line h-3 w-52" /><div className="cds-loading-skeleton-panel h-8 w-36 rounded-md" />{[0, 1, 2].map((i) => <div key={i} className="cds-loading-skeleton-line h-4 w-full" />)}</div>
        </div>
      </div>
      <div className="flex flex-col gap-6 sm:hidden" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-8 w-40" />
        <div className={`${card} space-y-3 p-4`}><div className="cds-loading-skeleton-line h-4 w-32" /><div className="cds-loading-skeleton-line h-9 w-44" /><div className="cds-loading-skeleton-line h-4 w-56 max-w-full" /></div>
        <div className={card}>{[0, 1, 2].map((i) => <div key={i} className="flex h-14 items-center border-b border-[hsl(var(--hairline)/0.6)] px-4 last:border-b-0"><span className="cds-loading-skeleton-line h-4 w-3/5" /></div>)}</div>
      </div>
    </div>
  );
}
