import '../../pages/design-workspace/design-library-layout.css';
import '../../pages/engineering-planning/planning-workspace-layout.css';
import { LoadingWaitHint } from './ContentLoading';

export function DesignWorkspaceSkeleton({ search }: { search: URLSearchParams }): JSX.Element {
  const detail = Boolean(search.get('design') || search.get('brief') || (search.get('framework') && search.has('tab')));
  const frameworks = search.get('view') === 'frameworks';
  const list = !frameworks && search.get('mode') === 'list';
  return <div role="status" aria-label="正在读取设计工作区" aria-busy="true">
    {detail ? <>
      <header className="border-b border-border" data-design-detail-skeleton aria-hidden="true">
        <div className="flex h-12 items-center"><div className="cds-loading-skeleton-line h-5 w-44 max-w-full" /></div>
        <div className="flex h-10 items-center"><div className="cds-loading-skeleton-line h-3 w-48 max-w-full" /></div>
      </header>
      <div className="cds-loading-skeleton-panel mt-4 h-56 rounded-lg lg:h-[min(55vh,32rem)]" aria-hidden="true" />
    </> : <>
      <div className="dw-library-bar dw-row" aria-hidden="true">
        <div className="dw-library-scope flex h-[1.6875rem] items-center"><div className="cds-loading-skeleton-line h-5 w-16" /></div>
        {!frameworks && <div className="dw-tools dw-right">
          <span className="dw-search block min-w-0"><span className="cds-loading-skeleton-panel block h-[2.125rem] w-[min(15rem,42vw)] rounded-md max-sm:w-full" /></span>
          <span className="cds-loading-skeleton-panel h-[2.125rem] w-24 rounded-md" />
          <span className="dw-segments cds-loading-skeleton-panel h-[2.125rem] w-16 rounded-md" />
          <span className="cds-loading-skeleton-panel h-[2.125rem] w-20 rounded-md" />
        </div>}
      </div>
      <div className="dw-gallery dw-library" aria-hidden="true">
        <div className={list ? 'dw-list' : 'dw-card-grid'}>
          {[0, 1, 2, 3].map(index => <div className="dw-design-card min-w-0 overflow-hidden rounded-[.625rem] border border-border bg-card" key={index}>
            <div className="dw-thumb cds-loading-skeleton-panel" />
            <footer className="grid min-w-0 gap-1 px-[.6875rem] py-2">
              <div className="cds-loading-skeleton-line h-3.5 w-28 max-w-full" />
              <div className="cds-loading-skeleton-line h-3 w-20 max-w-full" />
            </footer>
          </div>)}
        </div>
      </div>
    </>}
    <LoadingWaitHint label="正在读取设计工作区" />
  </div>;
}

export function EngineeringPlanningSkeleton({ view }: { view?: string | null }): JSX.Element {
  const debt = view === 'debts' || view === 'map' || view === 'evolution';
  return <div className="flex min-w-0 flex-col" role="status" aria-label="加载工程规划" aria-busy="true" data-planning-skeleton>
    <header className="ep-workhead ep-workhead--v1" aria-hidden="true">
      <span className="cds-loading-skeleton-line block h-5 w-20" />
      <div className="ep-project-picker"><div className="cds-loading-skeleton-panel h-8 w-full rounded-md" /></div>
      <div className="ep-level-tabs">
        <div className="cds-loading-skeleton-panel h-7 w-24 rounded-md" />
        <div className="cds-loading-skeleton-panel h-7 w-24 rounded-md" />
      </div>
      <div className="ep-page-actions"><div className="cds-loading-skeleton-panel h-8 w-40 max-w-full rounded-md" /></div>
    </header>
    <div className="ep-contextbar" aria-hidden="true">
      <div className="flex h-[1.625rem] min-w-0 items-center"><div className="cds-loading-skeleton-line h-3 w-40 max-w-full" /></div>
      <div className="ep-tabs flex min-h-8 items-center gap-2">
        {Array.from({ length: debt ? 3 : 2 }, (_, index) => <div className="cds-loading-skeleton-panel h-7 w-16 rounded-md" key={index} />)}
      </div>
    </div>
    {debt && <div className="ep-debt-scope" aria-hidden="true"><div className="cds-loading-skeleton-panel h-8 w-44 rounded-md" /></div>}
    <div className="pt" aria-hidden="true">
      <div className="pt-toolbar"><div className="cds-loading-skeleton-panel h-8 w-40 rounded-md" /></div>
      <div className="rounded-lg border border-border bg-card">
        {[0, 1, 2].map(index => <div key={index} className="flex min-h-11 items-center gap-4 border-b border-border px-3 last:border-b-0">
          <div className="cds-loading-skeleton-line h-3 w-20 shrink-0" />
          <div className={`cds-loading-skeleton-line h-3 ${index === 1 ? 'w-1/3' : 'w-1/2'}`} />
        </div>)}
      </div>
    </div>
    <LoadingWaitHint label="加载工程规划" />
  </div>;
}
