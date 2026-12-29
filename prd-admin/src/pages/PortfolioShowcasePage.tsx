import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { ShowcaseGallery } from '@/components/showcase/ShowcaseGallery';
import { SHOWCASE_TYPES } from '@/components/showcase/showcaseTypes';
import { useDebounce } from '@/hooks/useDebounce';
import { useIsMobile } from '@/hooks/useBreakpoint';

export default function PortfolioShowcasePage() {
  const [params, setParams] = useSearchParams();
  const type = SHOWCASE_TYPES.find((item) => item.key === params.get('type'))?.key ?? '';
  const [search, setSearch] = useState('');
  const mobile = useIsMobile();
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchRow = useRef<HTMLDivElement>(null);
  const showSearch = searchOpen || search.length > 0;
  useEffect(() => {
    if (mobile && showSearch) searchRow.current?.querySelector('input')?.focus();
  }, [mobile, showSearch]);
  const closeSearch = () => {
    setSearch('');
    setSearchOpen(false);
    searchButton.current?.focus();
  };
  const searching = mobile && showSearch;
  const keyword = useDebounce(search, 300);
  const changeType = (next: string) => setParams(next ? { type: next } : {}, { replace: true });

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 md:gap-5">
      <div data-tour-id="showcase-tabs" data-searching={searching || undefined} className="shrink-0 md:contents max-md:[&>header]:flex-nowrap max-md:[&>header]:gap-x-1 max-md:[&_.surface-segment]:min-h-11 max-md:[&_.surface-segment]:min-w-11 max-md:[&_.surface-segment]:px-1! max-md:[&_.surface-segment]:bg-transparent! max-md:[&_.surface-segment]:shadow-none! max-md:[&_.surface-segment-marker]:hidden max-md:[&_.surface-choice-group]:bg-transparent! max-md:[&_.surface-choice-group]:p-0! max-md:[&_.surface-segment[aria-pressed=true]]:font-semibold! max-md:[&_.toolbar-actions>button]:bg-transparent!">
        <PageHeader title="作品广场" tabs={searching ? undefined : SHOWCASE_TYPES} activeTab={type} onTabChange={changeType}
          actions={mobile ? (
            <>
              {searching && (
                <div ref={searchRow} className="showcase-query min-w-0 flex-1" onKeyDown={event => { if (event.key === 'Escape') closeSearch(); }}>
                  <SearchField value={search} onChange={setSearch} placeholder="搜作品名或作者" className="!w-full [&>input]:h-11" dataTourId="showcase-search" />
                </div>
              )}
              <button type="button" ref={searchButton} aria-expanded={showSearch}
                aria-label={showSearch ? '关闭搜索' : '搜作品名或作者'}
                data-tour-id={showSearch ? undefined : 'showcase-search'}
                onClick={() => showSearch ? closeSearch() : setSearchOpen(true)}
                className="inline-flex size-11 items-center justify-center rounded-xl text-token-secondary active:opacity-70">
                {showSearch ? <X size={18} /> : <Search size={18} />}
              </button>
            </>
          ) : <SearchField value={search} onChange={setSearch} placeholder="搜作品名或作者" className="sm:w-[240px]" dataTourId="showcase-search" />} />
      </div>
      {/* 作者筛选随搜索展开。已经选中的作者保留在作品上方，方便直接取消。 */}
      <div className={`min-h-0 flex-1 overflow-y-auto max-md:overflow-x-hidden max-md:[&>[data-tour-id=showcase-gallery]]:gap-3 ${mobile && !showSearch ? '[&_[data-tour-id=showcase-creators]:not(:has([aria-pressed=true]))]:hidden' : ''}`} style={{ overscrollBehavior: 'contain' }}>
        <ShowcaseGallery type={type} search={keyword} onShowAll={() => { setSearch(''); setSearchOpen(false); changeType(''); }} />
      </div>
    </div>
  );
}
