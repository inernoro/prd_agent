import { useSmartBack } from '@/hooks/useSmartBack';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Search,
  Sparkles,
  Eye,
  ImageOff,
  TrendingUp,
  Flame,
  Film,
  X,
} from 'lucide-react';
import {
  listPublicSubmissions,
  likeSubmission,
  unlikeSubmission,
  type SubmissionItem,
} from '@/services/real/submissions';
import { SubmissionDetailModal } from '@/components/showcase/SubmissionDetailModal';
import { LiteraryCard } from '@/components/showcase/LiteraryCard';
import { CreatorFilterRow } from '@/components/showcase/CreatorFilterRow';
import { HeartLikeButton } from '@/components/effects/HeartLikeButton';
import { resolveAvatarUrl, DEFAULT_AVATAR_FALLBACK } from '@/lib/avatar';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useWaterfallColumns } from '@/hooks/useWaterfallColumns';
import { useInViewport } from '@/hooks/useInViewport';
import { useCreatorFilter } from '@/hooks/useCreatorFilter';
import { distributeToColumns, getAspectRatio } from '@/components/showcase/waterfall';
import { VideoShelf } from '@/pages/video-library/VideoShelf';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';

// ── Constants ──

const TABS = [
  { key: '', label: '全部', icon: Sparkles },
  { key: 'visual', label: '视觉创作', icon: Eye },
  { key: 'literary', label: '文学创作', icon: TrendingUp },
  { key: 'video', label: '视频', icon: Film },
] as const;

const PAGE_SIZE = 18;

// ── Unified Visual Card (NotebookLM style) ──

function MasonryCard({
  item,
  onLikeToggle,
  onClick,
}: {
  item: SubmissionItem;
  onLikeToggle: (id: string, liked: boolean) => Promise<void>;
  onClick: () => void;
}) {
  const [imgLoaded, setImgLoaded] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [liked, setLiked] = useState(item.likedByMe);
  const [likeCount, setLikeCount] = useState(item.likeCount);
  const [liking, setLiking] = useState(false);

  useEffect(() => { setLiked(item.likedByMe); }, [item.likedByMe]);
  useEffect(() => { setLikeCount(item.likeCount); }, [item.likeCount]);

  const [boxRef, inView] = useInViewport<HTMLDivElement>();
  const avatarUrl = resolveAvatarUrl({ avatarFileName: item.ownerAvatarFileName });
  const hasCover = !!item.coverUrl && !imgError;

  const handleLike = async () => {
    if (liking) return;
    setLiking(true);
    const newLiked = !liked;
    setLiked(newLiked);
    setLikeCount((c) => c + (newLiked ? 1 : -1));
    try {
      await onLikeToggle(item.id, newLiked);
    } catch {
      setLiked(!newLiked);
      setLikeCount((c) => c + (newLiked ? -1 : 1));
    } finally {
      setLiking(false);
    }
  };

  return (
    <div
      className="group cursor-pointer"
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); }
      }}
    >
      {/* Card — natural aspect ratio for waterfall layout */}
      <div
        ref={boxRef}
        className="surface-tone-dark relative w-full overflow-hidden rounded-xl transition-all duration-300 group-hover:shadow-xl group-hover:shadow-black/30 group-hover:scale-[1.02]"
        data-surface-tone="dark"
        style={{
          aspectRatio: getAspectRatio(item),
          background: hasCover ? '#0a0a0f' : 'rgba(255,255,255,0.03)',
        }}
      >
        {/* Cover image — only requested once the card nears the viewport */}
        {item.coverUrl && !imgError && inView && (
          <img
            src={item.coverUrl}
            alt={item.title}
            className="absolute inset-0 w-full h-full object-cover transition-transform duration-700 group-hover:scale-[1.06]"
            style={{ opacity: imgLoaded ? 1 : 0, transition: 'opacity 0.5s ease' }}
            loading="lazy"
            decoding="async"
            onLoad={() => setImgLoaded(true)}
            onError={() => { setImgError(true); setImgLoaded(true); }}
          />
        )}

        {/* Error state */}
        {imgError && (
          <div className="absolute inset-0 flex items-center justify-center">
            <ImageOff size={28} style={{ color: 'rgba(255,255,255,0.08)' }} />
          </div>
        )}

        {/* Bottom gradient */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: 'linear-gradient(180deg, rgba(0,0,0,0.02) 0%, rgba(0,0,0,0.12) 35%, rgba(0,0,0,0.72) 100%)',
          }}
        />

        {/* Content — all at bottom */}
        <div className="absolute inset-0 z-10 flex flex-col justify-end p-3.5 gap-2">
          {/* Source: avatar + name */}
          <div className="flex items-center gap-2">
            <img
              src={avatarUrl}
              alt={item.ownerUserName}
              className="w-5 h-5 rounded-full shrink-0 object-cover ring-1 ring-white/20"
              onError={(e) => { (e.target as HTMLImageElement).src = DEFAULT_AVATAR_FALLBACK; }}
            />
            <span className="text-[11px] font-medium truncate drop-shadow" style={{ color: 'rgba(255,255,255,0.8)' }}>
              {item.ownerUserName}
            </span>
          </div>

          {/* Title */}
          <h3
            className="text-[15px] font-bold leading-snug line-clamp-2 drop-shadow-lg"
            style={{ color: '#fff', textShadow: '0 1px 6px rgba(0,0,0,0.5)' }}
          >
            {item.title || '未命名'}
          </h3>

          {/* Bottom: date + stats */}
          <div className="flex items-center gap-2">
            <span className="text-[10px] drop-shadow" style={{ color: 'var(--text-on-media-muted)' }}>
              {new Date(item.activityAt ?? item.createdAt).toLocaleDateString()}
            </span>
            <div className="flex-1" />
            {item.viewCount > 0 && (
              <span className="flex items-center gap-0.5 text-[10px] drop-shadow" style={{ color: 'var(--text-on-media-muted)' }}>
                <Eye size={10} />
                {item.viewCount >= 10000 ? `${(item.viewCount / 10000).toFixed(1)}万` : item.viewCount}
              </span>
            )}
            <div
              className="flex items-center gap-0.5"
              style={{ color: liked ? '#F43F5E' : 'var(--text-on-media-muted)' }}
              onClick={(e) => e.stopPropagation()}
            >
              <HeartLikeButton
                size={18}
                liked={liked}
                heartColor="#F43F5E"
                disabled={liking}
                onClick={handleLike}
              />
              {likeCount > 0 && <span className="text-[10px] drop-shadow">{likeCount}</span>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── (SkeletonGrid no longer needed — inline skeletons used instead) ──

// ── Main Page ──

export default function PortfolioShowcasePage() {
  const navigate = useNavigate();
  // 智能返回：弹栈回真正的上一页；直达无历史时兜底回首页
  const goBack = useSmartBack('/');
  const { isMobile } = useBreakpoint();
  const [params, setParams] = useSearchParams();
  const activeTab = TABS.find(tab => tab.key === params.get('type'))?.key ?? '';
  const videoOnly = activeTab === 'video';
  const [items, setItems] = useState<SubmissionItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [scrollY, setScrollY] = useState(0);
  const {
    creators,
    creatorsLoading,
    selectedCreatorId,
    selectedCreatorRef,
    fetchCreators,
    selectCreator,
    resetCreator,
  } = useCreatorFilter();
  const fetchIdRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Track scroll for parallax hero
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handler = () => setScrollY(el.scrollTop);
    el.addEventListener('scroll', handler, { passive: true });
    return () => el.removeEventListener('scroll', handler);
  }, []);

  const fetchItems = useCallback(async (contentType: string, skip: number, append: boolean) => {
    const myFetchId = ++fetchIdRef.current;
    if (append) setLoadingMore(true);
    else setLoading(true);

    try {
      const res = await listPublicSubmissions({
        contentType: contentType || undefined,
        ownerUserId: selectedCreatorRef.current || undefined,
        skip,
        limit: PAGE_SIZE,
      });
      if (fetchIdRef.current !== myFetchId) return;
      if (res.success) {
        setItems((prev) => (append ? [...prev, ...(res.data.items ?? [])] : res.data.items ?? []));
        setTotal(res.data.total ?? 0);
      }
    } finally {
      if (fetchIdRef.current === myFetchId) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [selectedCreatorRef]);

  useEffect(() => {
    setItems([]);
    resetCreator();
    if (videoOnly) {
      ++fetchIdRef.current;
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    fetchItems(activeTab, 0, false);
    fetchCreators(activeTab);
  }, [activeTab, videoOnly, resetCreator, fetchItems, fetchCreators]);

  const handleTabChange = (tab: string) => {
    setParams(tab ? { type: tab } : {}, { replace: true });
  };

  const handleSelectCreator = (userId: string | null) => {
    selectCreator(userId);
    setItems([]);
    fetchItems(activeTab, 0, false);
  };

  const handleLikeToggle = async (id: string, liked: boolean) => {
    const res = liked ? await likeSubmission(id) : await unlikeSubmission(id);
    if (res.success) {
      setItems((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, likedByMe: res.data.likedByMe, likeCount: res.data.count }
            : item,
        ),
      );
    } else {
      throw new Error(res.error?.message || '操作失败');
    }
  };

  const handleDetailLikeChanged = (id: string, likedByMe: boolean, count: number) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, likedByMe, likeCount: count } : item)),
    );
  };

  const hasMore = items.length < total;

  // Waterfall column count — driven by actual container content width (ultrawide-aware)
  const { columnCount, gap, ref: gridRef } = useWaterfallColumns();
  const columns = useMemo(() => distributeToColumns(items, columnCount), [items, columnCount]);

  // Infinite scroll sentinel
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const root = scrollRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !loading && !loadingMore && items.length < total) {
          fetchItems(activeTab, items.length, true);
        }
      },
      { root, rootMargin: '300px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, loadingMore, items.length, total, activeTab, fetchItems]);

  const heroOpacity = Math.max(0, 1 - scrollY / 300);
  const heroScale = 1 + scrollY * 0.0003;

  return (
    <div className="fixed inset-0 flex flex-col surface-tone-dark" data-surface-tone="dark" style={{ background: '#0a0a0f' }}>
      {/* Decorative aurora glow behind the whole page (so it isn't dead-black below the hero) */}
      <div
        className="absolute inset-0 overflow-hidden pointer-events-none"
        style={{ zIndex: 0, opacity: 0.55 }}
        aria-hidden
      >
        <div className="showcase-aurora" />
      </div>

      {/* ── Floating top bar ── */}
      <div
        className="absolute top-0 left-0 right-0 z-50 flex items-center justify-between transition-all duration-500"
        style={{
          padding: isMobile ? '12px 16px' : '16px 32px',
          background: scrollY > 80
            ? 'rgba(10,10,15,0.85)'
            : 'transparent',
          backdropFilter: scrollY > 80 ? 'blur(20px) saturate(1.5)' : 'none',
          borderBottom: scrollY > 80 ? '1px solid rgba(255,255,255,0.06)' : '1px solid transparent',
        }}
      >
        {/* Left: Back button + Title */}
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-tour-id="showcase-back"
            onClick={goBack}
            className="w-9 h-9 rounded-xl flex items-center justify-center transition-all duration-200 hover:scale-105"
            style={{
              background: 'rgba(255,255,255,0.08)',
              border: '1px solid rgba(255,255,255,0.1)',
            }}
          >
            <ArrowLeft size={16} style={{ color: 'rgba(255,255,255,0.8)' }} />
          </button>
          <div
            className="text-[15px] font-semibold tracking-wide transition-opacity duration-300"
            style={{
              color: '#fff',
              opacity: scrollY > 120 ? 1 : 0,
            }}
          >
            作品广场
          </div>
        </div>

        {/* Right: 本页教程入口 + Search */}
        <div className="flex items-center gap-2">
        <TipsEntryButton compact />
        <div className="relative" style={{ width: isMobile ? 160 : 240 }}>
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none transition-colors duration-200"
            style={{ color: searchFocused ? 'rgba(129,140,248,0.8)' : 'rgba(255,255,255,0.3)' }}
          />
          <input
            type="text"
            data-tour-id="showcase-search"
            placeholder="搜索作品..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            className="w-full h-8 pl-8 pr-3 rounded-lg text-[12px] outline-none transition-all duration-200"
            style={{
              background: searchFocused ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.06)',
              border: searchFocused ? '1px solid rgba(129,140,248,0.4)' : '1px solid rgba(255,255,255,0.08)',
              color: '#fff',
            }}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2"
            >
              <X size={12} style={{ color: 'rgba(255,255,255,0.4)' }} />
            </button>
          )}
        </div>
        </div>
      </div>

      {/* ── Scrollable content ── */}
      <div ref={scrollRef} className="flex-1 overflow-auto relative z-10">
        {/* ── Hero Section ── */}
        <div
          className="relative overflow-hidden"
          style={{ height: isMobile ? 280 : 380 }}
        >
          {/* Animated gradient background */}
          <div
            className="absolute inset-0"
            style={{
              opacity: heroOpacity,
              transform: `scale(${heroScale})`,
              transition: 'transform 0.1s linear',
            }}
          >
            {/* Multi-layer animated aurora orbs */}
            <div className="showcase-aurora" style={{ opacity: 0.9 }} />

            {/* Animated floating particles effect via CSS */}
            <div className="absolute inset-0" style={{
              backgroundImage: `
                radial-gradient(1.5px 1.5px at 10% 20%, rgba(255,255,255,0.15), transparent),
                radial-gradient(1px 1px at 30% 60%, rgba(255,255,255,0.1), transparent),
                radial-gradient(1.5px 1.5px at 50% 30%, rgba(255,255,255,0.12), transparent),
                radial-gradient(1px 1px at 70% 70%, rgba(255,255,255,0.08), transparent),
                radial-gradient(1.5px 1.5px at 90% 40%, rgba(255,255,255,0.1), transparent),
                radial-gradient(1px 1px at 15% 80%, rgba(255,255,255,0.06), transparent),
                radial-gradient(1.5px 1.5px at 85% 15%, rgba(255,255,255,0.08), transparent)
              `,
            }} />

            {/* Mesh grid lines */}
            <div className="absolute inset-0 opacity-[0.03]" style={{
              backgroundImage: `
                linear-gradient(rgba(255,255,255,0.5) 1px, transparent 1px),
                linear-gradient(90deg, rgba(255,255,255,0.5) 1px, transparent 1px)
              `,
              backgroundSize: '60px 60px',
            }} />
          </div>

          {/* Bottom gradient fade */}
          <div
            className="absolute bottom-0 left-0 right-0 h-32 pointer-events-none"
            style={{
              background: 'linear-gradient(180deg, transparent 0%, #0a0a0f 100%)',
            }}
          />

          {/* Hero text content */}
          <div
            className="absolute inset-0 flex flex-col items-center justify-center z-10"
            style={{
              opacity: heroOpacity,
              transform: `translateY(${-scrollY * 0.3}px)`,
            }}
          >
            {/* Glowing accent badge */}
            <div
              className="flex items-center gap-2 px-4 py-1.5 rounded-full mb-5"
              style={{
                background: 'rgba(129,140,248,0.1)',
                border: '1px solid rgba(129,140,248,0.2)',
                boxShadow: '0 0 20px rgba(129,140,248,0.1)',
              }}
            >
              <Sparkles size={13} style={{ color: '#818CF8' }} />
              <span className="text-[11px] font-medium tracking-wider" style={{ color: '#A5B4FC' }}>
                PORTFOLIO SHOWCASE
              </span>
            </div>

            <h1
              data-tour-id="showcase-hero-title"
              className="font-bold tracking-tight text-center"
              style={{
                fontSize: isMobile ? 32 : 48,
                lineHeight: 1.1,
                color: '#fff',
                textShadow: '0 2px 20px rgba(0,0,0,0.3)',
              }}
            >
              <span style={{
                background: 'linear-gradient(135deg, #fff 0%, #c7d2fe 40%, #818cf8 70%, #a78bfa 100%)',
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
              }}>
                作品广场
              </span>
            </h1>
            <p
              className="mt-3 text-center max-w-md"
              style={{
                fontSize: isMobile ? 13 : 15,
                color: 'var(--text-on-media-muted)',
                lineHeight: 1.6,
              }}
            >
              探索由 AI 驱动的创意作品，发现无限灵感
            </p>

            {/* Stats row */}
            {total > 0 && (
              <div className="flex items-center gap-6 mt-6">
                <div className="flex items-center gap-2">
                  <div className="w-1.5 h-1.5 rounded-full" style={{ background: '#818CF8', boxShadow: '0 0 6px #818CF8' }} />
                  <span className="text-[12px]" style={{ color: 'var(--text-on-media-muted)' }}>
                    {total} 件作品
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-1.5 h-1.5 rounded-full" style={{ background: '#34D399', boxShadow: '0 0 6px #34D399' }} />
                  <span className="text-[12px]" style={{ color: 'var(--text-on-media-muted)' }}>
                    持续更新中
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ── Filter bar (sticky) ── */}
        <div
          className="sticky top-0 z-40"
          style={{
            background: 'rgba(10,10,15,0.8)',
            backdropFilter: 'blur(20px) saturate(1.5)',
            borderBottom: '1px solid rgba(255,255,255,0.06)',
          }}
        >
          <div
            className="flex items-center justify-between"
            style={{ padding: isMobile ? '12px 16px' : '14px 48px' }}
          >
            {/* Tabs */}
            <div data-tour-id="showcase-tabs" className="flex min-w-0 flex-wrap items-center gap-1.5" role="tablist">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => handleTabChange(tab.key)}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-full text-[12px] font-medium transition-all duration-300"
                    style={{
                      background: isActive
                        ? 'linear-gradient(135deg, rgba(99,102,241,0.2) 0%, rgba(168,85,247,0.15) 100%)'
                        : 'transparent',
                      color: isActive ? '#A5B4FC' : 'rgba(255,255,255,0.4)',
                      border: isActive ? '1px solid rgba(99,102,241,0.3)' : '1px solid transparent',
                      boxShadow: isActive ? '0 0 15px rgba(99,102,241,0.1)' : 'none',
                    }}
                  >
                    <Icon size={13} />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Sort indicator */}
            <div data-tour-id="showcase-sort" className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: 'rgba(255,255,255,0.62)' }}>
              {videoOnly ? <span>已发布</span> : <><Flame size={12} /><span>最受欢迎</span></>}
            </div>
          </div>

          {/* Creator avatar filter row */}
          {!videoOnly && (creatorsLoading || creators.length > 0) && (
            <div style={{ padding: isMobile ? '0 16px 12px' : '0 48px 14px' }}>
              <CreatorFilterRow
                creators={creators}
                selectedUserId={selectedCreatorId}
                onSelect={handleSelectCreator}
                loading={creatorsLoading}
              />
            </div>
          )}
        </div>

        {/* ── Gallery content ── */}
        <div data-tour-id="showcase-gallery" ref={gridRef} style={{ padding: isMobile ? '20px 12px 80px' : '32px 48px 80px' }}>
          {(videoOnly || (!activeTab && !selectedCreatorId)) && (
            <div className="mb-8"><VideoShelf scope="showcase" compact={!videoOnly} search={searchQuery} /></div>
          )}
          {/* Loading skeleton — waterfall */}
          {!videoOnly && loading && (
            <div style={{ display: 'flex', gap, alignItems: 'flex-start' }}>
              {Array.from({ length: columnCount }).map((_, col) => (
                <div key={col} style={{ flex: 1, display: 'flex', flexDirection: 'column', gap }}>
                  {Array.from({ length: 3 }).map((_, i) => (
                    <div
                      key={i}
                      className="animate-pulse rounded-xl"
                      style={{
                        aspectRatio: ['3/4', '16/10', '1/1'][i % 3],
                        background: 'rgba(255,255,255,0.03)',
                      }}
                    />
                  ))}
                </div>
              ))}
            </div>
          )}

          {/* Waterfall layout */}
          {!videoOnly && !loading && items.length > 0 && (
            <>
              <div style={{ display: 'flex', gap, alignItems: 'flex-start' }}>
                {columns.map((col, colIdx) => (
                  <div key={colIdx} style={{ flex: 1, display: 'flex', flexDirection: 'column', gap }}>
                    {col.map((item) => (
                      item.contentType === 'literary' ? (
                        <LiteraryCard
                          key={item.id}
                          item={item}
                          onLikeToggle={handleLikeToggle}
                          onClick={() => setSelectedId(item.id)}
                        />
                      ) : (
                        <MasonryCard
                          key={item.id}
                          item={item}
                          onLikeToggle={handleLikeToggle}
                          onClick={() => setSelectedId(item.id)}
                        />
                      )
                    ))}
                  </div>
                ))}
              </div>

              {/* Infinite scroll sentinel + loading indicator */}
              <div ref={sentinelRef} className="h-1" />
              {loadingMore && (
                <div className="flex justify-center py-8">
                  <MapSpinner size={20} />
                </div>
              )}
              {!hasMore && items.length > 0 && (
                <div className="flex justify-center py-8">
                  <span className="text-[11px]" style={{ color: 'rgba(255,255,255,0.62)' }}>
                    已展示全部作品
                  </span>
                </div>
              )}
            </>
          )}

          {/* Empty state */}
          {!videoOnly && !loading && items.length === 0 && (
            (activeTab || selectedCreatorId) ? (
              <div className="flex flex-col items-center justify-center py-32 gap-4">
                <div
                  className="w-20 h-20 rounded-2xl flex items-center justify-center"
                  style={{
                    background: 'rgba(129,140,248,0.08)',
                    border: '1px solid rgba(129,140,248,0.15)',
                  }}
                >
                  <Sparkles size={32} style={{ color: 'rgba(129,140,248,0.4)' }} />
                </div>
                <p className="text-[15px]" style={{ color: 'rgba(255,255,255,0.62)' }}>
                  没有符合条件的作品
                </p>
                <button
                  type="button"
                  onClick={() => activeTab ? handleTabChange('') : handleSelectCreator(null)}
                  className="mt-2 px-6 py-2.5 rounded-full text-[13px] font-medium transition-all duration-200 hover:scale-105"
                  style={{
                    background: 'rgba(255,255,255,0.08)',
                    color: 'rgba(255,255,255,0.7)',
                    border: '1px solid rgba(255,255,255,0.12)',
                  }}
                >
                  查看全部作品
                </button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-32 gap-4">
                <div
                  className="w-20 h-20 rounded-2xl flex items-center justify-center"
                  style={{
                    background: 'rgba(129,140,248,0.08)',
                    border: '1px solid rgba(129,140,248,0.15)',
                  }}
                >
                  <Sparkles size={32} style={{ color: 'rgba(129,140,248,0.4)' }} />
                </div>
                <p className="text-[15px]" style={{ color: 'rgba(255,255,255,0.62)' }}>
                  暂无作品，创作第一件作品吧
                </p>
                <button
                  type="button"
                  onClick={() => navigate('/')}
                  className="mt-2 px-6 py-2.5 rounded-full text-[13px] font-medium transition-all duration-200 hover:scale-105"
                  style={{
                    background: 'linear-gradient(135deg, #6366F1, #8B5CF6)',
                    color: '#fff',
                    boxShadow: '0 4px 20px rgba(99,102,241,0.3)',
                  }}
                >
                  开始创作
                </button>
              </div>
            )
          )}
        </div>
      </div>

      {/* ── Detail modal ── */}
      <SubmissionDetailModal
        submissionId={selectedId}
        onClose={() => setSelectedId(null)}
        onLikeChanged={handleDetailLikeChanged}
      />
    </div>
  );
}
