import { FolderArtwork } from '@/components/design/FolderArtwork';
import { AssetSourceFilter } from '@/components/workspace/AssetSourceFilter';
import { WorkspaceSearch } from '@/components/workspace/Workspace';
import { useEffect, useState, useMemo } from 'react';
import { Image, FolderOpen } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { SitePreview } from '@/components/SitePreview';
import { getMobileAssets } from '@/services';
import type { AssetCategory, MobileAssetItem } from '@/services/contracts/mobile';
import { SegmentPills } from '@/components/design/SegmentPills';
import { ASSET_CATEGORIES, ASSET_CATEGORY_REGISTRY, isAudioAsset } from '@/lib/assetCategories';
import { AudioAssetPlayer } from '@/components/assets/AudioAssetPlayer';

/* ── Tab 定义 ── */
type AssetTab = 'all' | AssetCategory;

const TABS: { key: AssetTab; label: string; icon: typeof Image }[] = [
  { key: 'all',        label: '全部', icon: FolderOpen },
  ...ASSET_CATEGORIES.map((key) => ({ key, label: ASSET_CATEGORY_REGISTRY[key].label, icon: ASSET_CATEGORY_REGISTRY[key].icon })),
];

/**
 * 移动端「资产」页 — 聚合用户所有产出物，支持分类过滤。
 *
 * 数据来自 GET /api/mobile/assets 聚合 API。
 */
export default function MobileAssetsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = TABS.find((tab) => tab.key === searchParams.get('tab'))?.key ?? 'all';
  const setActiveTab = (tab: AssetTab) => {
    setSourceFilter('');
    const next = new URLSearchParams(searchParams);
    if (tab === 'all') next.delete('tab'); else next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };
  const [loading, setLoading] = useState(true);
  const [assets, setAssets] = useState<MobileAssetItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [sourceFilter, setSourceFilter] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getMobileAssets({ category: activeTab === 'all' ? undefined : activeTab, limit: 50 })
      .then((res) => {
        if (cancelled) return;
        if (res.success) setAssets(res.data.items ?? []);
        else setError(res.error?.message || '资产加载失败，请重试。');
      })
      .catch(() => { if (!cancelled) setError('资产加载失败，请重试。'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, retry]);

  const filtered = useMemo(() => {
    return assets.filter(a => (activeTab === 'all' || a.type === activeTab) && (!sourceFilter || (a.source || '未标注来源') === sourceFilter) && `${a.title} ${a.summary || ''} ${a.source || ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  }, [assets, activeTab, sourceFilter, query]);

  return (
    <div className="flex h-full min-h-0 flex-col pt-2">
      <div className="no-scrollbar shrink-0 overflow-x-auto pb-2" style={{ overscrollBehavior: 'contain' }}>
        <SegmentPills ariaLabel="资源类型" value={activeTab} onChange={setActiveTab}
          options={TABS.map(({ key, label, icon: Icon }) => ({ value: key, label, icon: <Icon size={14} /> }))} />
      </div>

      <div className="pb-2 map-workspace workspace-mobile-toolbar"><WorkspaceSearch value={query} onChange={setQuery} placeholder="搜索已载入资源" /><AssetSourceFilter compact items={assets} value={sourceFilter} onChange={setSourceFilter} /></div>
      {/* ── 内容区 ── */}
      <div className="flex-1 min-h-0 overflow-auto pb-8" style={{ overscrollBehavior: 'contain' }}>
        {loading ? (
          <MapSectionLoader />
        ) : error ? (
          <div role="alert" className="flex flex-col items-center gap-3 py-8 text-token-secondary">
            <p>{error}</p>
            <button type="button" onClick={() => setRetry((value) => value + 1)}>重新加载</button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-40 gap-2">
            <FolderArtwork empty />
            {(query || sourceFilter) && <button type="button" className="ws-link" onClick={()=>{setQuery('');setSourceFilter('');}}>清除筛选</button>}
            <div className="text-[14px] text-token-secondary">
              {query || sourceFilter ? '没有匹配的资源' : activeTab === 'all' ? '还没有任何资产' : '该分类下暂无内容'}
            </div>
            <div className="text-[13px] text-token-muted">
              使用 Agent 创作后，产出物会自动出现在这里
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-x-3 gap-y-5 pt-2">
            {filtered.map((asset) => {
              const meta = ASSET_CATEGORY_REGISTRY[asset.type] ?? ASSET_CATEGORY_REGISTRY.attachment;
              const AssetIcon = meta.icon;
              const audio = isAudioAsset(asset);
              const size = asset.sizeBytes > 1024 * 1024 ? `${(asset.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : `${(asset.sizeBytes / 1024).toFixed(0)} KB`;
              return (
                <div key={asset.id} className={`min-w-0${audio ? ' col-span-2' : ''}`}>
                  <div className={`flex w-full items-center justify-center overflow-hidden rounded-lg bg-token-nested${audio ? ' py-5' : ' aspect-[4/3]'}`}>
                    {asset.thumbnailUrl ? <img src={asset.thumbnailUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
                      : asset.type === 'webpage' && asset.url ? <SitePreview url={asset.url} className="h-full w-full" />
                        : <AssetIcon size={28} strokeWidth={1.6} className="text-token-muted" />}
                  </div>
                  <div className="mt-2 truncate text-[14px] font-medium text-token-primary">{asset.title}</div>
                  <div className="text-[12px] text-token-muted">{meta.label}{asset.sizeBytes > 0 && ` · ${size}`}</div>
                  {audio && (
                    <div className="mt-2 space-y-2 text-[13px] leading-relaxed text-token-secondary">
                      {asset.source && <p>{asset.source}</p>}
                      {asset.summary && <p>{asset.summary}</p>}
                      {asset.url && <AudioAssetPlayer url={asset.url} title={asset.title} />}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
