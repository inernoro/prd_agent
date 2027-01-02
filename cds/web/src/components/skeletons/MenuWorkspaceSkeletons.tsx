import '../../pages/design-workspace/design-library-layout.css';
import '../../pages/design-workspace/design-board.css';
import '../../pages/engineering-planning/planning-workspace-layout.css';
import { CdsGem, CdsGemLoader } from '@/components/brand/CdsGem';
import { LoadingWaitHint } from './ContentLoading';

function DesignCardPlaceholders({ list }: { list: boolean }): JSX.Element {
  return <div className={list ? 'dw-list' : 'dw-card-grid'}>
    {[0, 1, 2, 3, 4, 5].map(index => {
      const isDeck = !list && index % 2 === 0;
      return <article
        className="dw-design-card"
        data-kind={isDeck ? 'board' : 'design'}
        key={index}
      >
        <div className="dw-thumb">
          {isDeck ? (
            <div className="dw-skeleton-deck">
              <span className="dw-skeleton-deck-back2" aria-hidden="true" />
              <span className="dw-skeleton-deck-back1" aria-hidden="true" />
              <span
                className="dw-skeleton-deck-front cds-loading-skeleton-panel"
                style={{ animationDelay: `${index * 90}ms` }}
              />
            </div>
          ) : (
            <div
              className="dw-skeleton-thumb cds-loading-skeleton-panel"
              style={{ animationDelay: `${index * 90}ms` }}
            />
          )}
        </div>
        <footer>
          <div className="dw-card-heading dw-skeleton-card-title">
            <span
              className="cds-loading-skeleton-line h-3.5 max-w-full"
              style={{ width: ['68%', '76%', '62%', '74%', '66%', '72%'][index], animationDelay: `${index * 70}ms` }}
            />
          </div>
          <div className="dw-card-meta dw-skeleton-card-row">
            <span className="cds-loading-skeleton-line h-3 w-16" style={{ animationDelay: `${index * 70 + 40}ms` }} />
            <span className="cds-loading-skeleton-line ml-auto h-3 w-12" style={{ animationDelay: `${index * 70 + 80}ms` }} />
          </div>
          {list && <div className="dw-card-provenance dw-skeleton-card-row">
            <span className="cds-loading-skeleton-line h-3 w-20 max-w-full" />
          </div>}
        </footer>
      </article>;
    })}
  </div>;
}

function DesignFolderPlaceholders(): JSX.Element {
  return <div className="dw-card-grid">
    {[0, 1, 2, 3].map(index => <div className="dw-folder dw-surface" key={index}>
      <div className="dw-folder-art">
        <span className="cds-loading-skeleton-panel" style={{ animationDelay: `${index * 110}ms` }} />
      </div>
      <div className="dw-folder-title dw-skeleton-folder-title">
        <span className="cds-loading-skeleton-line h-3.5 w-24 max-w-full" />
        <span className="cds-loading-skeleton-line ml-auto h-3 w-7" />
      </div>
      <div className="dw-folder-meta dw-skeleton-card-row">
        <span className="cds-loading-skeleton-line h-3 w-20" />
      </div>
    </div>)}
  </div>;
}

function DesignLibrarySkeleton({ search }: { search: URLSearchParams }): JSX.Element {
  const frameworks = search.get('view') === 'frameworks';
  const foldersWall = !frameworks && search.get('view') === 'folders';
  const list = !frameworks && search.get('mode') === 'list';
  const showRail = !frameworks;
  return <div className="dw-library-skeleton" aria-hidden="true">
    <div className="dw-library-bar dw-row">
      <div className="dw-library-scope dw-row">
        {frameworks ? (
          <h1>框架</h1>
        ) : (
          <div className="dw-skeleton-kind-seg">
            <span className="dw-skeleton-pill cds-loading-skeleton-panel w-14" />
            <span className="dw-skeleton-pill cds-loading-skeleton-panel w-14" />
            <span className="dw-skeleton-pill cds-loading-skeleton-panel w-16" />
          </div>
        )}
      </div>
      {!frameworks && <div className="dw-tools dw-right">
        <span className="dw-search dw-skeleton-search cds-loading-skeleton-panel" />
        <span className="dw-skeleton-control cds-loading-skeleton-panel w-[6.5rem]" />
        <span className="dw-segments dw-skeleton-control cds-loading-skeleton-panel w-[4.5rem]" />
        <span className="dw-skeleton-control cds-loading-skeleton-panel w-[5.5rem]" />
        <span className="dw-skeleton-actions">
          <span className="dw-skeleton-control cds-loading-skeleton-panel w-[5.25rem]" />
          <span className="dw-skeleton-control cds-loading-skeleton-panel w-[5.5rem]" />
        </span>
      </div>}
    </div>
    <div className="db-library-shell" data-has-rail={showRail || undefined}>
      {showRail && (
        <aside className="db-library-rail dw-skeleton-rail">
          <div className="db-rail-top-row">
            <div className="dw-skeleton-rail-seg">
              <span className="cds-loading-skeleton-panel h-8 flex-1 rounded-lg" />
              <span className="cds-loading-skeleton-panel h-8 flex-1 rounded-lg" />
            </div>
            <span className="db-rail-mobile-toggle cds-loading-skeleton-panel h-8 w-24 rounded-lg" />
          </div>
          <div className="db-rail-section db-rail-collapsible">
            <span className="cds-loading-skeleton-line h-3 w-16" />
            <div className="dw-skeleton-rail-list">
              {[76, 84, 64].map((pct, i) => (
                <div key={i} className="dw-skeleton-rail-item">
                  <span className="cds-loading-skeleton-panel size-4 shrink-0 rounded" />
                  <span className="cds-loading-skeleton-line h-3.5" style={{ width: `${pct}%`, animationDelay: `${i * 75}ms` }} />
                  <span className="cds-loading-skeleton-line ml-auto h-3 w-5 shrink-0" />
                </div>
              ))}
            </div>
          </div>
          <div className="db-rail-section db-rail-collapsible">
            <span className="cds-loading-skeleton-line h-3 w-14" />
            <div className="dw-skeleton-rail-list">
              {[52, 46, 62].map((pct, i) => (
                <div key={i} className="dw-skeleton-rail-item">
                  <span className="cds-loading-skeleton-panel size-4 shrink-0 rounded" />
                  <span className="cds-loading-skeleton-line h-3.5" style={{ width: `${pct}%`, animationDelay: `${(i + 3) * 75}ms` }} />
                  <span className="cds-loading-skeleton-line ml-auto h-3 w-5 shrink-0" />
                </div>
              ))}
            </div>
          </div>
          <div className="db-rail-section db-rail-collapsible">
            <span className="cds-loading-skeleton-line h-3 w-12" />
            <div className="dw-skeleton-rail-list">
              {[70, 56, 78, 60].map((pct, i) => (
                <div key={i} className="dw-skeleton-rail-item">
                  <span className="cds-loading-skeleton-panel size-4 shrink-0 rounded" />
                  <span className="cds-loading-skeleton-line h-3.5" style={{ width: `${pct}%`, animationDelay: `${(i + 6) * 75}ms` }} />
                  <span className="cds-loading-skeleton-line ml-auto h-3 w-5 shrink-0" />
                </div>
              ))}
            </div>
          </div>
        </aside>
      )}
      <div className="dw-gallery dw-library">
        {frameworks ? <DesignCardPlaceholders list={false} /> : foldersWall ? (
          <section aria-label="文件夹">
            <div className="db-time-bucket-head mb-2">
              <span className="cds-loading-skeleton-line h-4 w-20" />
              <span className="cds-loading-skeleton-line h-3 w-10" />
            </div>
            <DesignFolderPlaceholders />
          </section>
        ) : (
          <section aria-label="全部最新更新" className="db-time-stream">
            <div className="db-time-bucket">
              <div className="db-time-bucket-head">
                <span className="cds-loading-skeleton-line h-3.5 w-12" />
                <span className="cds-loading-skeleton-line h-3 w-20" />
                <span className="cds-loading-skeleton-line h-3 w-36 max-w-[40%]" />
              </div>
              <DesignCardPlaceholders list={list} />
            </div>
          </section>
        )}
      </div>
    </div>
  </div>;
}

function DesignDraftSkeleton({ sideClosed }: { sideClosed: boolean }): JSX.Element {
  return <div className="dw-draft-loading" aria-hidden="true">
    <header className="dw-draft-loading-header" data-design-detail-skeleton>
      <div className="dw-draft-loading-title"><span className="cds-loading-skeleton-line h-5 w-44" /></div>
      <div className="dw-draft-loading-actions">
        <span className="cds-loading-skeleton-panel h-8 w-24 rounded-lg" />
        <span className="cds-loading-skeleton-panel h-8 w-8 rounded-lg" />
        <span className="cds-loading-skeleton-panel h-8 w-8 rounded-lg" />
      </div>
      <div className="dw-draft-loading-tabs">
        <span className="cds-loading-skeleton-line h-3.5 w-10" />
        <span className="cds-loading-skeleton-line h-3.5 w-10" />
        <span className="cds-loading-skeleton-line h-3.5 w-10" />
      </div>
    </header>
    <div className="dw-draft-loading-body" data-side={sideClosed ? 'off' : undefined}>
      <div className="dw-draft-loading-canvas">
        <div className="dw-draft-loading-canvas-tools">
          <span className="cds-loading-skeleton-panel h-8 w-20 rounded-lg" />
          <span className="cds-loading-skeleton-panel h-8 w-24 rounded-lg" />
          <span className="cds-loading-skeleton-panel h-8 w-8 rounded-lg" />
        </div>
        <div className="dw-draft-loading-preview cds-loading-skeleton-panel">
          <div className="dw-draft-loading-orb">
            <CdsGemLoader size="lg" />
          </div>
        </div>
        <span className="cds-loading-skeleton-line h-3 w-32" />
      </div>
      {!sideClosed && <aside className="dw-draft-loading-side">
        {['当前画面', '需求', '说明', '反馈', '资料'].map((label, idx) => <div key={label}>
          <span className="cds-loading-skeleton-line h-3.5 w-14" style={{ animationDelay: `${idx * 80}ms` }} />
          <span className="cds-loading-skeleton-line h-3 w-32 max-w-full" style={{ animationDelay: `${idx * 80 + 40}ms` }} />
        </div>)}
      </aside>}
    </div>
  </div>;
}

export function DesignBoardStudioSkeleton({ boardId }: { boardId?: string | null }): JSX.Element {
  const cleanId = boardId?.trim() || '';
  const statusTitle = cleanId ? `正在读取草稿 ${cleanId}` : '正在读取草稿';
  return <div
    className="db-studio-shell db-board-loading-studio"
    data-design-board-skeleton
    data-testid="board-studio-loading-skeleton"
  >
    <header className="db-canvas-topbar db-board-loading-topbar" aria-hidden="true">
      <div className="db-topbar-cluster">
        <CdsGem mode="brand" detail="simple" className="db-brand-gem" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--back" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--title" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--sheet db-board-loading-desktop-only" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--scope db-board-loading-desktop-only" />
      </div>
      <div className="db-topbar-cluster">
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--compare db-board-loading-desktop-only" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--icon db-board-loading-desktop-only" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--icon db-board-loading-desktop-only" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--cta" />
      </div>
    </header>
    <div className="db-canvas-stage db-board-loading-stage">
      <div className="db-board-loading-badge" data-testid="board-loading-status-badge">
        <CdsGemLoader size="lg" />
        <div className="db-board-loading-copy">
          <strong>{statusTitle}</strong>
          <span>同步画框 · 还原视口</span>
        </div>
      </div>
      <div className="db-board-loading-grid" aria-hidden="true">
        {[0, 1, 2, 3].map(idx => <div key={idx} className="db-board-loading-frame">
          <div className="db-board-loading-frame-head">
            <span className="cds-loading-skeleton-line db-board-loading-frame-num" style={{ animationDelay: `${idx * 120}ms` }} />
            <span className="cds-loading-skeleton-line db-board-loading-frame-title" style={{ animationDelay: `${idx * 120 + 40}ms` }} />
          </div>
          <div
            className="cds-loading-skeleton-panel db-board-loading-art"
            style={{ animationDelay: `${idx * 140}ms` }}
          />
        </div>)}
      </div>
      <div className="db-board-loading-dock" aria-hidden="true">
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--dock-sm" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--dock-sm" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--dock-md" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--dock-sm" />
        <span className="cds-loading-skeleton-panel db-board-loading-pill db-board-loading-pill--dock-sm" />
      </div>
    </div>
  </div>;
}

export function DesignBoardPresentSkeleton({
  boardId,
  frameCode,
  embed,
}: {
  boardId?: string | null;
  frameCode?: string | null;
  embed?: boolean;
}): JSX.Element {
  const cleanId = boardId?.trim() || '';
  const cleanFrame = frameCode?.trim() || '';
  const statusTitle = embed ? '正在打开只读嵌入视图' : '正在打开草稿演示画面';
  return (
    <div className="db-present-loading-stage" role="status" aria-label={statusTitle} aria-busy="true">
      <div className="db-present-loading-card">
        <div className="cds-loading-skeleton-panel db-present-loading-canvas" aria-hidden="true" />
        <div className="db-board-loading-badge db-present-loading-badge">
          <CdsGemLoader size="lg" />
          <div className="db-board-loading-copy">
            <strong>{statusTitle}</strong>
            <span>{cleanId ? `${cleanId}${cleanFrame ? ` · ${cleanFrame}` : ''}` : '准备演示画框'}</span>
          </div>
        </div>
      </div>
      <div className="db-present-loading-reel" aria-hidden="true">
        {[0, 1, 2, 3, 4].map(i => (
          <span
            key={i}
            className="cds-loading-skeleton-panel db-present-loading-reel-thumb"
            style={{ animationDelay: `${i * 95}ms` }}
          />
        ))}
      </div>
    </div>
  );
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
