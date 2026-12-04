import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { ShowcaseGallery } from '@/components/showcase/ShowcaseGallery';
import { SHOWCASE_TYPES } from '@/components/showcase/showcaseTypes';
import { useDebounce } from '@/hooks/useDebounce';

export default function PortfolioShowcasePage() {
  const [params, setParams] = useSearchParams();
  const type = SHOWCASE_TYPES.find((item) => item.key === params.get('type'))?.key ?? '';
  const [search, setSearch] = useState('');
  const keyword = useDebounce(search, 300);
  const changeType = (next: string) => setParams(next ? { type: next } : {}, { replace: true });

  return (
    <div className="flex h-full min-h-0 flex-col gap-5">
      <div data-tour-id="showcase-tabs" className="contents">
        <PageHeader title="作品广场" tabs={SHOWCASE_TYPES} activeTab={type} onTabChange={changeType}
          actions={<SearchField value={search} onChange={setSearch} placeholder="搜作品名或作者" className="sm:w-[240px]" dataTourId="showcase-search" />} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        <ShowcaseGallery type={type} search={keyword} onShowAll={() => { setSearch(''); changeType(''); }} />
      </div>
    </div>
  );
}
