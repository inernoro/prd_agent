/** 页面正文的外层留白。代码包加载、数据加载、真实内容三段共用，少一处就会左右跳一下 */
export const RELEASE_HUB_ROOT = 'flex min-w-0 flex-col gap-3 px-[var(--cds-main-px)] pb-4 pt-[var(--cds-main-pt)]';

/** 发布中心的骨架：和加载完成后的概览一致（一排切换、左边主卡片、右边环境列表；手机上是主卡片加一组行）。 */
export function ReleaseHubSkeleton(): JSX.Element {
  const card = 'cds-bl-card min-w-0 rounded-[0.875rem] p-4';
  const row = (i: number) => <div key={i} className="flex h-12 items-center gap-3"><span className="cds-loading-skeleton-line h-4 w-2/5" /><span className="flex-1" /><span className="cds-loading-skeleton-panel h-7 w-14 rounded-lg" /></div>;
  const side = <div className="flex flex-1 flex-col gap-2.5 py-2"><span className="cds-loading-skeleton-line h-3 w-24" /><span className="cds-loading-skeleton-line h-7 w-32" /><span className="cds-loading-skeleton-line h-4 w-3/5" /></div>;
  return (
    <div role="status" aria-busy="true" aria-label="正在加载发布中心" data-release-hub-skeleton>
      <div className="flex flex-col gap-3" aria-hidden="true">
        <div className="cds-loading-skeleton-panel h-9 w-72 max-w-full rounded-lg" />
        <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1.8fr)_minmax(20rem,1fr)]">
          <div className={card}>
            <div className="flex gap-6 max-sm:flex-col max-sm:gap-2">{side}{side}</div>
            <div className="cds-loading-skeleton-panel mt-3 h-12 rounded-xl" />
            <div className="mt-4 space-y-3">{[0, 1, 2].map((i) => <div key={i} className="cds-loading-skeleton-line h-4 w-3/4" />)}</div>
          </div>
          <div className={card}><div className="cds-loading-skeleton-line mb-2 h-4 w-20" />{[0, 1, 2, 3].map(row)}</div>
        </div>
      </div>
    </div>
  );
}
