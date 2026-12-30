import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { Ellipsis, Heart, ImageOff, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useCreatorFilter } from '@/hooks/useCreatorFilter';
import { useInViewport } from '@/hooks/useInViewport';
import { useWaterfallColumns } from '@/hooks/useWaterfallColumns';
import { toast } from '@/lib/toast';
import { VideoShelf } from '@/pages/video-library/VideoShelf';
import { adminWithdrawSubmission, likeSubmission, listPublicSubmissions, unlikeSubmission, type SubmissionItem } from '@/services/real/submissions';
import { useAuthStore } from '@/stores/authStore';
import { CreatorFilterRow } from './CreatorFilterRow';
import { WorkImage } from './WorkImage';
import { useWorkPreview } from './useWorkPreview';
import { SubmissionDetailModal } from './SubmissionDetailModal';
import { distributeToColumns, getAspectRatio } from './waterfall';
import './showcase.css';

const PAGE_SIZE = 18;

/** 作品自己就是卡片：图完整露出来，名字、作者和点赞放在图下面。没有封面的文章直接露出标题。 */
function WorkCard({ item, onOpen, onLike, onWithdraw }: {
  item: SubmissionItem;
  onOpen: () => void;
  onLike: (liked: boolean) => Promise<void>;
  onWithdraw?: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [liking, setLiking] = useState(false);
  const [boxRef, inView] = useInViewport<HTMLDivElement>();
  const title = item.title || '未命名';
  const text = !item.coverUrl && item.contentType === 'literary';

  const like = async () => {
    if (liking) return;
    setLiking(true);
    try { await onLike(!item.likedByMe); } finally { setLiking(false); }
  };

  return (
    <article className="work-card group">
      <button type="button" className="work-card-open" onClick={onOpen} aria-label={`打开「${title}」`}>
        <div ref={boxRef} className="site-thumb" style={text ? undefined : { aspectRatio: getAspectRatio(item) }}>
          {text ? <p className="work-card-text">{title}</p>
            : !item.coverUrl ? <span className="work-card-missing"><ImageOff size={22} aria-hidden /></span>
              : inView && <WorkImage src={item.coverUrl} alt="" loading="lazy" decoding="async" data-loaded={loaded || undefined}
                onLoad={() => setLoaded(true)} />}
        </div>
        {!text && <h3 className="work-card-title">{title}</h3>}
      </button>
      <div className="work-card-meta">
        <PersonAvatar name={item.ownerUserName} file={item.ownerAvatarFileName} size={20} />
        <span className="min-w-0 flex-1 truncate">{item.ownerUserName}</span>
        <button type="button" className="work-card-like" aria-pressed={item.likedByMe} aria-label={item.likedByMe ? '取消点赞' : '点赞'} disabled={liking} onClick={() => void like()}>
          <Heart size={14} aria-hidden />{item.likeCount > 0 && item.likeCount}
        </button>
        {onWithdraw && <button type="button" className="grid size-11 shrink-0 place-items-center text-token-secondary md:hidden"
          aria-label={`更多操作「${title}」`} aria-haspopup="dialog" aria-expanded={actionsOpen} onClick={() => setActionsOpen(true)}>
          <Ellipsis size={18} aria-hidden />
        </button>}
      </div>
      {onWithdraw && actionsOpen && (
        <MobileBottomSheet open={actionsOpen} onClose={() => setActionsOpen(false)} title="作品操作">
          <div className="px-5 pb-4">
            <p className="mb-2 text-base font-semibold text-token-primary [overflow-wrap:anywhere]">{title}</p>
            <button type="button" className="min-h-12 w-full text-left text-[15px] font-medium text-[color:var(--accent-fg-danger)]"
              onClick={() => { setActionsOpen(false); onWithdraw(); }}>撤下作品</button>
          </div>
        </MobileBottomSheet>
      )}
      {onWithdraw && (
        <button type="button" className="work-card-withdraw" title="撤下这件作品" aria-label={`撤下「${title}」`} onClick={onWithdraw}>
          <X size={13} aria-hidden />
        </button>
      )}
    </article>
  );
}

/** 作品墙，首页和作品广场共用。分区和搜索由外面的页头决定。 */
export function ShowcaseGallery({ type, search = '', onShowAll }: {
  /** 空串是全部，其余是 visual / literary / video */
  type: string;
  search?: string;
  onShowAll: () => void;
}) {
  const isAdmin = useAuthStore((s) => s.user?.role === 'ADMIN');
  const [items, setItems] = useState<SubmissionItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selectedId, setSelectedId] = useWorkPreview('submission');
  const { creators, creatorsLoading, selectedCreatorId, selectedCreatorRef, fetchCreators, selectCreator, resetCreator } = useCreatorFilter();
  const requestRef = useRef(0);
  const keyword = search.trim();
  const videoOnly = type === 'video';

  const fetchItems = useCallback(async (skip: number) => {
    const request = ++requestRef.current;
    (skip ? setLoadingMore : setLoading)(true);
    const res = await listPublicSubmissions({
      contentType: type || undefined, ownerUserId: selectedCreatorRef.current || undefined, keyword: keyword || undefined, skip, limit: PAGE_SIZE,
    });
    if (requestRef.current !== request) return;
    setFailed(!res.success);
    if (res.success) {
      const page = res.data.items ?? [];
      setItems((prev) => (skip ? [...prev, ...page] : page));
      // 这一页空了就是到底了，否则总数对不上时会一直重新请求
      setTotal(page.length ? res.data.total ?? 0 : skip);
    }
    setLoading(false);
    setLoadingMore(false);
  }, [type, keyword, selectedCreatorRef]);

  useEffect(() => {
    resetCreator();
    if (!videoOnly) void fetchCreators(type);
  }, [type, videoOnly, resetCreator, fetchCreators]);

  useEffect(() => {
    if (videoOnly) { requestRef.current += 1; return; }
    void fetchItems(0);
  }, [videoOnly, fetchItems]);

  const patch = (id: string, likedByMe: boolean, likeCount: number) =>
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, likedByMe, likeCount } : item)));

  const like = async (item: SubmissionItem, liked: boolean) => {
    patch(item.id, liked, item.likeCount + (liked ? 1 : -1));
    const res = liked ? await likeSubmission(item.id) : await unlikeSubmission(item.id);
    if (res.success) { patch(item.id, res.data.likedByMe, res.data.count); return; }
    patch(item.id, item.likedByMe, item.likeCount);
    toast.error('这次没有点上', '请稍后再试');
  };

  const withdraw = async (item: SubmissionItem) => {
    if (!window.confirm(`撤下「${item.title}」（${item.ownerUserName}）？撤下后大家在作品广场就看不到它了。`)) return;
    const res = await adminWithdrawSubmission(item.id);
    if (!res.success) { toast.error(res.error?.message || '没有撤下，请稍后再试'); return; }
    setItems((prev) => prev.filter((other) => other.id !== item.id));
    setTotal((count) => count - 1);
    toast.success('已撤下');
  };

  const { columnCount, gap, ref: gridRef } = useWaterfallColumns();
  const columns = useMemo(() => distributeToColumns(items, columnCount), [items, columnCount]);

  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || loading || loadingMore || failed || items.length >= total) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) void fetchItems(items.length); }, { rootMargin: '300px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, loadingMore, failed, items.length, total, fetchItems]);

  const filtered = !!(type || selectedCreatorId || keyword);
  const wall = (cells: (column: number) => React.ReactNode) => (
    <div className="flex items-start" style={{ gap }}>
      {columns.map((_, index) => <div key={index} className="flex min-w-0 flex-1 flex-col" style={{ gap: gap + 8 }}>{cells(index)}</div>)}
    </div>
  );

  return (
    <div ref={gridRef} data-tour-id="showcase-gallery" className="flex min-w-0 flex-col gap-6">
      {!videoOnly && (creatorsLoading || creators.length > 0) && (
        <CreatorFilterRow creators={creators} selectedUserId={selectedCreatorId} loading={creatorsLoading}
          onSelect={(id) => { selectCreator(id); void fetchItems(0); }} />
      )}
      {(videoOnly || (!type && !selectedCreatorId)) && <VideoShelf scope="showcase" onShowAll={() => { selectCreator(null); onShowAll(); }} compact={!videoOnly} search={search} hideWhenEmpty={!videoOnly} />}
      {!videoOnly && (loading ? wall((column) => [0, 1, 2].map((row) => (
        <div key={row} className="site-thumb animate-pulse" style={{ aspectRatio: ['3/4', '16/10', '1/1'][(row + column) % 3] }} />
      ))) : failed && items.length === 0 ? (
        <EmptyState title="作品暂时没有读到" action={<Button variant="secondary" onClick={() => void fetchItems(0)}>重新读取</Button>} />
      ) : items.length === 0 ? (
        <EmptyState title={filtered ? '没有符合条件的作品' : '还没有人公开作品'}
          description={filtered ? undefined : '在视觉创作或文学创作里点「公开」，作品就会出现在这里。'}
          action={filtered ? <Button variant="secondary" onClick={() => { selectCreator(null); if (!type && !keyword) void fetchItems(0); else onShowAll(); }}>看全部作品</Button> : undefined} />
      ) : wall((column) => columns[column].map((item) => (
        <WorkCard key={item.id} item={item} onOpen={() => setSelectedId(item.id)} onLike={(liked) => like(item, liked)}
          onWithdraw={isAdmin ? () => void withdraw(item) : undefined} />
      ))))}
      <div ref={sentinelRef} className="h-1" />
      {loadingMore && <div className="flex justify-center py-4"><MapSpinner size={20} /></div>}
      <SubmissionDetailModal submissionId={selectedId} onClose={() => setSelectedId(null)} onLikeChanged={patch} />
    </div>
  );
}
