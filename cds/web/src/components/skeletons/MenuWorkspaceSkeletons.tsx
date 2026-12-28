import '../../pages/design-workspace/design-library-layout.css';
import '../../pages/design-workspace/design-board.css';
import '../../pages/engineering-planning/planning-workspace-layout.css';
import { CdsGem, CdsGemLoader } from '@/components/brand/CdsGem';
import { LoadingWaitHint } from './ContentLoading';

function DesignCardPlaceholders({ list }: { list: boolean }): JSX.Element {
  return <div className={list ? 'dw-list' : 'dw-card-grid'}>
    {[0, 1, 2, 3].map(index => <article className="dw-design-card" key={index}>
      <div className="dw-thumb">
        <div className="dw-skeleton-thumb cds-loading-skeleton-panel" />
      </div>
      <footer>
        <div className="dw-skeleton-card-title"><span className="cds-loading-skeleton-line h-3.5 w-28 max-w-full" /></div>
        <div className="dw-card-meta dw-skeleton-card-row">
          <span className="cds-loading-skeleton-line h-3 w-10" />
          <span className="cds-loading-skeleton-line h-3 w-8" />
        </div>
        <div className="dw-card-provenance dw-skeleton-card-row">
          <span className="cds-loading-skeleton-line h-3 w-16 max-w-full" />
        </div>
      </footer>
    </article>)}
  </div>;
}

function DesignFolderPlaceholders(): JSX.Element {
  return <div className="dw-card-grid">
    {[0, 1].map(index => <div className="dw-folder dw-surface" key={index}>
      <div className="dw-folder-art"><span className="cds-loading-skeleton-panel" /></div>
      <div className="dw-folder-title dw-skeleton-folder-title">
        <span className="cds-loading-skeleton-line h-3.5 w-24 max-w-full" />
        <span className="cds-loading-skeleton-line ml-auto h-3 w-7" />
      </div>
      <div className="dw-folder-meta dw-skeleton-card-row">
        <span className="cds-loading-skeleton-line h-3 w-16" />
      </div>
    </div>)}
  </div>;
}

function DesignLibrarySkeleton({ search }: { search: URLSearchParams }): JSX.Element {
  const frameworks = search.get('view') === 'frameworks';
  const foldersWall = !frameworks && search.get('view') === 'folders';
  const list = !frameworks && search.get('mode') === 'list';
  const status = search.get('status') || search.get('filter');
  const scoped = Boolean(search.get('group') || search.get('module'));
  const filtered = Boolean(search.get('q')?.trim() || search.get('tag') || search.get('frameworkFilter')
    || (status && status !== 'all') || scoped);
  return <div className="dw-library-skeleton" aria-hidden="true">
    <div className="dw-library-bar dw-row">
      <div className="dw-library-scope dw-row">
        {scoped ? <span className="cds-loading-skeleton-line h-5 w-20" /> : <h1>{frameworks ? '框架' : '设计'}</h1>}
      </div>
      {!frameworks && <div className="dw-tools dw-right">
        <span className="dw-search dw-skeleton-search cds-loading-skeleton-panel" />
        <span className="dw-skeleton-control cds-loading-skeleton-panel w-[7.25rem]" />
        <span className="dw-skeleton-control cds-loading-skeleton-panel w-[6.5rem]" />
        <span className="dw-segments dw-skeleton-control cds-loading-skeleton-panel w-[4.75rem]" />
        <span className="dw-skeleton-control cds-loading-skeleton-panel w-[6.25rem]" />
        <span className="dw-skeleton-actions">
          <span className="dw-skeleton-control cds-loading-skeleton-panel w-20" />
          <span className="dw-skeleton-control cds-loading-skeleton-panel w-[5.75rem]" />
        </span>
      </div>}
    </div>
    <div className="dw-gallery dw-library">
      {frameworks ? <DesignCardPlaceholders list={false} /> : foldersWall ? <>
        <section aria-label="文件夹">
          <h2>文件夹 <span className="cds-loading-skeleton-line inline-block size-3" /></h2>
          <DesignFolderPlaceholders />
        </section>
      </> : filtered ? <>
        {status === 'attention' && !scoped && !search.get('tag') && !search.get('frameworkFilter') &&
          <section aria-label="等你处理"><h2>等你处理</h2><DesignCardPlaceholders list={list} /></section>}
        <section aria-label="全部最新更新">
          <h2><span className="cds-loading-skeleton-line inline-block h-3.5 w-24" /></h2>
          <DesignCardPlaceholders list={list} />
        </section>
      </> : <>
        <section aria-label="等你处理">
          <h2>等你处理 <span className="cds-loading-skeleton-line inline-block size-3" /></h2>
          <div className="dw-skeleton-attention"><span className="cds-loading-skeleton-line h-3 w-32" /></div>
        </section>
        <section aria-label="全部最新更新">
          <h2><span className="cds-loading-skeleton-line inline-block h-3.5 w-28" /></h2>
          <DesignCardPlaceholders list={list} />
        </section>
      </>}
    </div>
  </div>;
}

function DesignDraftSkeleton({ sideClosed }: { sideClosed: boolean }): JSX.Element {
  return <div className="dw-draft-loading" aria-hidden="true">
    <header className="dw-draft-loading-header" data-design-detail-skeleton>
      <div className="dw-draft-loading-title"><span className="cds-loading-skeleton-line h-5 w-40" /></div>
      <div className="dw-draft-loading-actions">
        <span className="cds-loading-skeleton-panel h-8 w-28 rounded-md" />
        <span className="cds-loading-skeleton-panel h-8 w-8 rounded-md" />
        <span className="cds-loading-skeleton-panel h-8 w-8 rounded-md" />
      </div>
      <div className="dw-draft-loading-tabs">
        <span className="cds-loading-skeleton-line h-3.5 w-8" />
        <span className="cds-loading-skeleton-line h-3.5 w-8" />
        <span className="cds-loading-skeleton-line h-3.5 w-8" />
      </div>
    </header>
    <div className="dw-draft-loading-body" data-side={sideClosed ? 'off' : undefined}>
      <div className="dw-draft-loading-canvas">
        <div className="dw-draft-loading-canvas-tools">
          <span className="cds-loading-skeleton-panel h-8 w-20 rounded-md" />
          <span className="cds-loading-skeleton-panel h-8 w-24 rounded-md" />
          <span className="cds-loading-skeleton-panel h-8 w-8 rounded-md" />
        </div>
        <div className="dw-draft-loading-preview cds-loading-skeleton-panel" />
        <span className="cds-loading-skeleton-line h-3 w-28" />
      </div>
      {!sideClosed && <aside className="dw-draft-loading-side">
        {['当前画面', '需求', '说明', '反馈', '资料'].map(label => <div key={label}>
          <span className="cds-loading-skeleton-line h-3.5 w-12" />
          <span className="cds-loading-skeleton-line h-3 w-24 max-w-full" />
        </div>)}
      </aside>}
    </div>
  </div>;
}

export function DesignBoardStudioSkeleton({ boardId }: { boardId?: string | null }): JSX.Element {
  const cleanId = boardId?.trim() || '';
  const statusText = cleanId ? `正在读取草稿 ${cleanId}...` : '正在读取草稿...';
  return <div
    className="db-studio-shell db-board-loading-studio"
    data-design-board-skeleton
    data-testid="board-studio-loading-skeleton"
  >
    <header className="db-canvas-topbar" aria-hidden="true">
      <div className="db-topbar-cluster">
        <CdsGem mode="brand" detail="simple" className="db-brand-gem" />
        <span className="cds-loading-skeleton-panel h-7 w-16 rounded-full" />
        <span className="cds-loading-skeleton-panel h-7 w-52 max-w-[42vw] rounded-full" />
      </div>
      <div className="db-topbar-cluster">
        <span className="cds-loading-skeleton-panel h-7 w-24 rounded-full" />
        <span className="cds-loading-skeleton-panel h-7 w-16 rounded-full" />
        <span className="cds-loading-skeleton-panel h-7 w-16 rounded-full" />
      </div>
    </header>
    <div className="db-canvas-stage db-board-loading-stage">
      <div className="db-board-loading-badge">
        <CdsGemLoader size="md" label={statusText} />
      </div>
      <div className="db-board-loading-grid" aria-hidden="true">
        {[0, 1, 2, 3].map(idx => <div key={idx} className="db-board-loading-frame">
          <div className="flex items-center gap-2">
            <span className="cds-loading-skeleton-line h-3 w-10 rounded" />
            <span className="cds-loading-skeleton-line h-3 w-28 rounded" />
          </div>
          <div className="cds-loading-skeleton-panel db-board-loading-art" />
        </div>)}
      </div>
    </div>
  </div>;
}

export function DesignWorkspaceSkeleton({ search }: { search: URLSearchParams }): JSX.Element {
  const draft = search.get('design');
  const board = search.get('board') || search.get('draft');
  const tab = search.get('tab');
  const delivery = draft && (!tab || tab === 'delivery');
  const isBoard = Boolean(board && !draft);
  const detail = Boolean(draft || search.get('brief') || (search.get('framework') && search.has('tab')));
  const label = isBoard ? '正在读取草稿' : '正在读取设计工作区';
  return <div role="status" aria-label={label} aria-busy="true">
    {isBoard ? <DesignBoardStudioSkeleton boardId={board} /> : delivery ? <DesignDraftSkeleton sideClosed={search.get('side') === 'off'} /> : detail ? <>
      <header className="border-b border-border" data-design-detail-skeleton aria-hidden="true">
        <div className="flex h-12 items-center"><div className="cds-loading-skeleton-line h-5 w-44 max-w-full" /></div>
        <div className="flex h-10 items-center"><div className="cds-loading-skeleton-line h-3 w-48 max-w-full" /></div>
      </header>
      <div className="cds-loading-skeleton-panel mt-4 h-56 rounded-lg lg:h-[min(55vh,32rem)]" aria-hidden="true" />
    </> : <DesignLibrarySkeleton search={search} />}
    <LoadingWaitHint label={label} />
  </div>;
}

export function EngineeringPlanningSkeleton({ view }: { view?: string | null }): JSX.Element {
  const debt = view === 'debts' || view === 'map' || view === 'evolution';
  const history = !view || view === 'history';
  return <div className="flex min-w-0 flex-col" role="status" aria-label="加载工程规划" aria-busy="true" data-planning-skeleton>
    <header className="ep-workhead ep-workhead--v1" aria-hidden="true">
      <span className="cds-loading-skeleton-line block h-5 w-20" />
      <div className="ep-project-picker"><div className="cds-loading-skeleton-panel h-8 w-full rounded-md" /></div>
      <div className="ep-level-tabs">
        {[0, 1, 2].map(index => <div key={index} className="cds-loading-skeleton-panel h-7 w-20 rounded-md" />)}
      </div>
      {!history && <div className="ep-page-actions"><div className="cds-loading-skeleton-panel h-8 w-40 max-w-full rounded-md" /></div>}
    </header>
    {history ? <div className="mx-auto mt-6 grid w-full max-w-[58rem] gap-8" aria-hidden="true">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="cds-loading-skeleton-line h-5 w-28" />
        <div className="cds-loading-skeleton-panel h-9 w-full rounded-md sm:w-64" />
      </div>
      {[0, 1].map(index => <div key={index} className="grid gap-2">
        <div className="cds-loading-skeleton-line h-4 w-1/2" />
        <div className="cds-loading-skeleton-line h-3 w-4/5" />
      </div>)}
    </div> : <>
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
    </>}
    <LoadingWaitHint label="加载工程规划" />
  </div>;
}
