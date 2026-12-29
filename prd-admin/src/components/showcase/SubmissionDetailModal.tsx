import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Eye, ChevronLeft, ChevronRight, FileText, Wand2,
  ImageIcon, Palette, Brush, Layers, Sparkles, Maximize,
  Droplets, ImagePlus, Ellipsis, Check,
} from 'lucide-react';
import { HeartLikeButton } from '@/components/effects/HeartLikeButton';
import { glassPanel } from '@/lib/glassStyles';
import { resolveAvatarUrl } from '@/lib/avatar';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { ImageLightbox } from '@/components/ui/ImageLightbox';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';
import { MobileWorkImages } from './MobileWorkImages';
import { WorkImage } from './WorkImage';
import { submissionAssets } from './submissionMedia';
import { Tabs } from '@/components/ui/Tabs';
import { useIsMobile } from '@/hooks/useBreakpoint';
import {
  getSubmissionDetail,
  likeSubmission,
  unlikeSubmission,
  forkWatermarkFromSubmission,
  type SubmissionDetail,
} from '@/services/real/submissions';
import { MarketplaceWatermarkCard } from '@/components/config-management/MarketplaceWatermarkCard';
import type { MarketplaceCardContext } from '@/components/config-management/ConfigManagementDialogBase';
import { Markdown } from '@/components/markdown/Markdown';
import { MapSectionLoader } from '@/components/ui/VideoLoader';

interface SubmissionDetailModalProps {
  submissionId: string | null;
  onClose: () => void;
  onLikeChanged?: (id: string, likedByMe: boolean, count: number) => void;
}

export function SubmissionDetailModal({ submissionId, onClose, onLikeChanged }: SubmissionDetailModalProps) {
  const isMobile = useIsMobile();
  const [detail, setDetail] = useState<SubmissionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState('');
  const lastPhoto = useRef<{ submission: string; index: number } | null>(null);
  const [selectedAssetIndex, setSelectedAssetIndex] = useState(0);
  const [liked, setLiked] = useState(false);
  const [likeCount, setLikeCount] = useState(0);
  const [liking, setLiking] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const reading = useRef<HTMLDivElement | null>(null);
  const offsets = useRef<Record<string, number>>({});
  const [selectedTab, setRightTab] = useState('');
  useHistoryBackedView({
    param: 'workPhoto',
    rememberPushedEntry: isMobile,
    value: expanded ? '1' : null,
    onExit: () => setExpanded(''),
    onRestore: value => {
      // 历史只放开关。仅还原本次查看的同一件作品里真正放大过的图。
      const photo = lastPhoto.current;
      if (!isMobile || value !== '1' || !photo || photo.submission !== submissionId) return false;
      const url = detail?.relatedAssets[photo.index]?.url;
      if (!url) return false;
      setMoreOpen(false);
      setSelectedAssetIndex(photo.index);
      setRightTab('image');
      setExpanded(url);
    },
  });
  const [wmForkingId, setWmForkingId] = useState<string | null>(null);
  const watermarkForkCtx: MarketplaceCardContext = {
    saving: false,
    forkingId: wmForkingId,
    onFork: async (id, forkFn) => {
      setWmForkingId(id);
      try { await forkFn(); } finally { setWmForkingId(null); }
    },
  };

  useEffect(() => {
    setDetail(null);
    setMoreOpen(false);
    offsets.current = {};
    lastPhoto.current = null;
    setError('');
    setExpanded('');
    setLoading(true);
    setSelectedAssetIndex(0);
    if (!submissionId) return;
    let active = true;
    const unavailable = '作品暂时无法打开，请稍后重试';
    getSubmissionDetail(submissionId).then((res) => {
      if (!active) return;
      if (!res.success) {
        setError(res.error?.code === 'NOT_FOUND' || res.error?.code === 'PERMISSION_DENIED'
          ? '作品已下架或当前账号无权查看' : unavailable);
        return;
      }
      const work = res.data;
      setDetail({ ...work, relatedAssets: submissionAssets(work) });
      setRightTab('');
      setLiked(work.submission.likedByMe);
      setLikeCount(work.submission.likeCount);
    }).catch(() => { if (active) setError(unavailable); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [submissionId, attempt]);

  useEffect(() => {
    if (!submissionId || expanded || moreOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') setSelectedAssetIndex((i) => Math.max(0, i - 1));
      else if (e.key === 'ArrowRight' && detail?.relatedAssets.length)
        setSelectedAssetIndex((i) => Math.min(detail.relatedAssets.length - 1, i + 1));
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [submissionId, onClose, detail, expanded, moreOpen]);

  const handleLike = useCallback(async () => {
    if (liking || !submissionId) return;
    setLiking(true);
    const newLiked = !liked;
    setLiked(newLiked);
    setLikeCount((c) => c + (newLiked ? 1 : -1));
    try {
      const res = newLiked ? await likeSubmission(submissionId) : await unlikeSubmission(submissionId);
      if (res.success) {
        setLiked(res.data.likedByMe);
        setLikeCount(res.data.count);
        onLikeChanged?.(submissionId, res.data.likedByMe, res.data.count);
      }
    } catch {
      setLiked(!newLiked);
      setLikeCount((c) => c + (newLiked ? -1 : 1));
    } finally {
      setLiking(false);
    }
  }, [liking, liked, submissionId, onLikeChanged]);

  const attachReading = useCallback((node: HTMLDivElement | null) => {
    if (node && isMobile) node.scrollTop = offsets.current[selectedTab] ?? 0;
    reading.current = node;
  }, [isMobile, selectedTab]);

  if (!submissionId) return null;

  const sub = detail?.submission;
  const assets = detail?.relatedAssets ?? [];
  const selectedAsset = assets[selectedAssetIndex] ?? null;
  const isLiterary = sub?.contentType === 'literary';
  const genInfo = detail?.generationInfo;
  const mainImageUrl = selectedAsset?.url || sub?.coverUrl || '';
  const avatarUrl = sub ? resolveAvatarUrl({ avatarFileName: sub.ownerAvatarFileName }) : '';
  const promptText = selectedAsset?.prompt || genInfo?.promptText || sub?.prompt;
  const hasArticle = isLiterary && !!detail?.articleContent?.trim();
  const mobileTabs = [
    ...(hasArticle ? [{ value: 'article', label: '正文' }] : []),
    ...(assets.length ? [{ value: 'image', label: isLiterary ? '配图' : '作品' }] : []),
    { value: 'prompts', label: '提示词' },
    { value: 'refImage', label: '参考图' },
    { value: 'watermark', label: '水印' },
  ];
  const rightTab = selectedTab && (isMobile || selectedTab !== 'image')
    ? selectedTab : isMobile ? mobileTabs[0].value : 'prompts';

  const mainView = mobileTabs[0];
  const alternate = rightTab === 'article' ? mobileTabs.find(tab => tab.value === 'image')
    : rightTab !== mainView.value ? mainView : undefined;
  const switchView = (key: string) => {
    offsets.current[rightTab] = reading.current?.scrollTop ?? 0;
    setRightTab(key);
    setMoreOpen(false);
  };

  return createPortal(
    <div
      role="dialog" aria-modal="true" aria-label="作品详情" data-mobile-work={isMobile || undefined}
      className="fixed inset-0 z-[200] flex items-center justify-center max-md:z-[1900]"
      style={{ background: 'rgba(0, 0, 0, 0.88)', backdropFilter: 'blur(8px)' }}
      onClick={onClose}
    >
      {/* 关闭按钮 */}
      {!isMobile && <button
        type="button" aria-label="关闭作品"
        onClick={(event) => { event.stopPropagation(); onClose(); }}
        className="absolute top-4 right-4 z-10 h-10 w-10 rounded-full flex items-center justify-center transition-colors duration-200 hover-bg-soft"
        style={glassPanel}
      >
        <X size={20} className="text-token-primary" />
      </button>}

      {/* 主内容 */}
      <div
        className="relative w-full max-w-[1400px] overflow-hidden flex flex-col md:w-[96vw] md:rounded-2xl"
        style={{
          ...(isMobile ? { background: 'var(--bg-paper, var(--bg-base))', paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' } : glassPanel),
          height: isMobile ? '100dvh' : 'min(90vh, 820px)',
          maxHeight: isMobile ? undefined : 'calc(100vh - 32px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {isMobile && (
          <header className="flex shrink-0 items-center gap-1 px-2 py-1 text-token-primary">
            <button type="button" aria-label="关闭作品" onClick={onClose} className="grid size-11 shrink-0 place-items-center rounded-full hover-bg-soft">
              <ChevronLeft size={22} />
            </button>
            <h2 className="m-0 min-w-0 flex-1 line-clamp-2 text-[17px] leading-snug font-semibold [overflow-wrap:anywhere]">{sub?.title || '作品详情'}</h2>
            {detail && alternate && (
              <button type="button" className="min-h-11 min-w-11 shrink-0 text-sm font-semibold text-token-primary active:opacity-60"
                aria-label={alternate.label} onClick={() => switchView(alternate.value)}>
                {alternate.label}{alternate.value === 'image' && <span className="ml-1 font-medium tabular-nums text-token-secondary">{assets.length}</span>}
              </button>
            )}
            {detail && <button type="button" aria-label="作品更多" aria-haspopup="dialog" aria-expanded={moreOpen}
              onClick={() => setMoreOpen(true)} className="grid size-11 shrink-0 place-items-center"><Ellipsis size={20} /></button>}
            <MobileBottomSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="作品信息">
              <div className="px-5 pb-4">
                <p className="pb-3 text-sm leading-relaxed text-token-secondary [overflow-wrap:anywhere]">{sub?.title}</p>
                {mobileTabs.map(tab => (
                  <button type="button" key={tab.value} className="flex min-h-12 w-full items-center justify-between text-[15px] text-token-primary"
                    aria-pressed={rightTab === tab.value} onClick={() => switchView(tab.value)}>
                    {tab.label}{rightTab === tab.value && <Check size={16} />}
                  </button>
                ))}
              </div>
            </MobileBottomSheet>
          </header>
        )}
        {expanded && <ImageLightbox images={isMobile && selectedAsset ? assets.map(asset => asset.url) : [expanded]}
          index={isMobile && selectedAsset ? selectedAssetIndex : 0} onClose={() => setExpanded('')}
          onIndexChange={isMobile ? index => {
            const url = assets[index]?.url;
            if (!url) return;
            lastPhoto.current = { submission: submissionId, index };
            setSelectedAssetIndex(index);
            setExpanded(url);
          } : undefined} />}
        {loading ? (
          <div className="flex-1 flex items-center justify-center">
            <MapSectionLoader />
          </div>
        ) : detail ? (
          // 手机上先看图、再看信息，上下排；宽屏左右排
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">

            {/* ═══ 左侧缩略图列表 — 更宽 + 上下阴影渐隐 ═══ */}
            {!isMobile && assets.length > 1 && (
              <div
                className="hidden shrink-0 relative border-r border-r-token-subtle md:block"
                style={{ width: 120, background: 'var(--nested-block-bg)' }}
              >
                {/* 顶部阴影渐隐 */}
                <div
                  className="absolute top-0 left-0 right-0 z-10 pointer-events-none"
                  style={{
                    height: 40,
                    background: 'linear-gradient(to bottom, rgba(0,0,0,0.6), transparent)',
                  }}
                />
                {/* 底部阴影渐隐 */}
                <div
                  className="absolute bottom-0 left-0 right-0 z-10 pointer-events-none"
                  style={{
                    height: 40,
                    background: 'linear-gradient(to top, rgba(0,0,0,0.6), transparent)',
                  }}
                />
                <div
                  className="h-full overflow-y-auto py-4 px-3 flex flex-col gap-2.5"
                  style={{ scrollbarWidth: 'none' }}
                >
                  {assets.map((asset, i) => (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => setSelectedAssetIndex(i)}
                      className="shrink-0 rounded-xl overflow-hidden transition-all duration-200"
                      style={{
                        width: 94,
                        height: 94,
                        border: i === selectedAssetIndex
                          ? '2.5px solid var(--accent-primary, #D97757)'
                          : '2px solid var(--border-subtle)',
                        opacity: i === selectedAssetIndex ? 1 : 0.55,
                        boxShadow: i === selectedAssetIndex ? '0 0 16px rgba(200, 98, 58,0.35)' : 'none',
                        transform: i === selectedAssetIndex ? 'scale(1.04)' : 'scale(1)',
                      }}
                    >
                      <WorkImage
                        src={asset.url}
                        alt=""
                        className="w-full h-full object-cover"
                        loading="lazy"
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* ═══ 中间主图预览 ═══ */}
            {!isMobile && <div className="min-w-0 flex flex-col relative md:flex-1"
              style={{ background: 'rgba(0,0,0,0.3)' }}
            >
              <div className="flex-1 min-h-0 flex items-center justify-center p-3 md:p-6">
                {mainImageUrl ? (
                  <WorkImage
                    primary src={mainImageUrl}
                    alt={sub?.title || ''}
                    className="max-w-full max-h-full object-contain rounded-lg"
                    style={{
                      boxShadow: '0 8px 40px rgba(0,0,0,0.4)',
                      transition: 'opacity 0.3s',
                    }}
                  />
                ) : (
                  <div
                    className="w-64 h-64 rounded-xl flex items-center justify-center bg-token-nested"

                  >
                    <ImageIcon size={48} style={{ color: 'var(--text-muted)' }} />
                  </div>
                )}
              </div>

              {/* 导航箭头 */}
              {assets.length > 1 && (
                <>
                  <button
                    className="absolute left-3 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full flex items-center justify-center transition-colors duration-200 hover-bg-soft"
                    style={glassPanel}
                    onClick={() => setSelectedAssetIndex((i) => Math.max(0, i - 1))}
                    disabled={selectedAssetIndex === 0}
                  >
                    <ChevronLeft size={20} style={{ color: 'white', opacity: selectedAssetIndex === 0 ? 0.3 : 1 }} />
                  </button>
                  <button
                    className="absolute right-3 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full flex items-center justify-center transition-colors duration-200 hover-bg-soft"
                    style={glassPanel}
                    onClick={() => setSelectedAssetIndex((i) => Math.min(assets.length - 1, i + 1))}
                    disabled={selectedAssetIndex === assets.length - 1}
                  >
                    <ChevronRight size={20} style={{ color: 'white', opacity: selectedAssetIndex === assets.length - 1 ? 0.3 : 1 }} />
                  </button>
                  <div
                    className="absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full text-xs font-medium"
                    style={{ ...glassPanel, color: 'white' }}
                  >
                    {selectedAssetIndex + 1} / {assets.length}
                  </div>
                </>
              )}
            </div>}

            {/* ═══ 右侧信息面板 ═══ */}
            <div
              className="flex min-h-0 flex-1 flex-col overflow-hidden md:w-[380px] md:flex-none"
            >
              {/* 作者信息 + 统计 */}
              <div className="shrink-0 px-5 pt-5 pb-3 md:border-b md:border-b-token-subtle max-md:px-4 max-md:pt-0 max-md:pb-1">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3 min-w-0">
                    <PersonAvatar file={sub?.ownerAvatarFileName} name={sub?.ownerUserName || ''} size={isMobile ? 32 : 40} />
                    <div className="min-w-0">
                      <div className="text-sm font-medium truncate max-md:text-[15px] max-md:font-semibold" style={{ color: 'var(--text-primary, #fff)' }}>
                        {sub?.ownerUserName}
                      </div>
                      <div className="text-xs mt-0.5 max-md:text-[13px]" style={{ color: 'var(--text-muted, var(--text-muted))' }}>
                        {sub?.createdAt ? new Date(sub.createdAt).toLocaleDateString('zh-CN') : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="flex items-center gap-1 text-xs max-md:text-[13px]" style={{ color: 'var(--text-muted)' }}>
                      <Eye size={13} />
                      {sub?.viewCount ?? 0}
                    </span>
                    <div className="flex items-center gap-1">
                      <HeartLikeButton
                        size={isMobile ? 44 : 36}
                        liked={liked}
                        heartColor="#F43F5E"
                        onClick={handleLike}
                        disabled={liking}
                      />
                      <span
                        className="text-xs"
                        style={{ color: liked ? '#F43F5E' : 'var(--text-muted)' }}
                      >
                        {likeCount}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 内容区域：右上角 = 输入物 tabs + 右下角 = 输出物 */}
              <div className="flex-1 min-h-0 flex flex-col">
                {/* ── 右上角：输入配方 Tabs（正文 | 提示词 | 参考图 | 水印） ── */}
                {!isMobile && <div className="shrink-0 px-5 pt-3 pb-1">
                  <Tabs
                    items={[
                      ...(isLiterary ? [{ key: 'article', label: '正文', icon: <FileText size={12} /> }] : []),
                      { key: 'prompts', label: '提示词', icon: <Wand2 size={12} /> },
                      { key: 'refImage', label: '参考图', icon: <ImagePlus size={12} /> },
                      { key: 'watermark', label: '水印', icon: <Droplets size={12} /> },
                    ]}
                    activeKey={rightTab}
                    onChange={setRightTab}
                  />
                </div>}

                <div key={rightTab} ref={attachReading} data-work-content={rightTab}
                  className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-3 max-md:px-4 max-md:pb-12 max-md:pt-2 [overflow-wrap:anywhere]">
                  {isMobile && rightTab === 'image' && (
                    <MobileWorkImages key={submissionId} assets={assets} title={sub?.title || '作品'} index={selectedAssetIndex} promptText={promptText}
                      onChange={setSelectedAssetIndex} onExpand={url => {
                        lastPhoto.current = { submission: submissionId, index: selectedAssetIndex };
                        setExpanded(url);
                      }} />
                  )}
                  {/* ── 正文 Tab（仅文学创作） ── */}
                  {rightTab === 'article' && isLiterary && (
                    <div className="text-sm leading-relaxed arena-markdown max-md:text-base max-md:text-[color:var(--text-primary)]! max-md:font-normal max-md:leading-[1.85] max-md:[&_pre]:overflow-x-auto max-md:[&_img]:max-w-full" style={{ color: 'var(--text-secondary, var(--text-secondary))' }}>
                      <Markdown>
                        {detail.articleContent || '暂无文章内容'}
                      </Markdown>
                    </div>
                  )}

                  {/* ── 提示词 Tab ── */}
                  {rightTab === 'prompts' && (
                    <div className="space-y-4">
                      {/* 当前图片的提示词 */}
                      <div>
                        <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]! flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                          <Wand2 size={12} />
                          提示词
                        </div>
                        <div
                          className="text-sm leading-relaxed rounded-xl p-3.5 bg-token-nested border border-token-subtle"
                          style={{ color: 'var(--text-secondary, var(--text-secondary))' }}
                        >
                          {promptText || '无提示词'}
                        </div>
                      </div>

                      {/* 风格提示词 */}
                      {genInfo?.stylePrompt && (
                        <div>
                          <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]! flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                            <Palette size={12} />
                            风格提示词
                          </div>
                          <div
                            className="text-sm leading-relaxed rounded-xl p-3.5"
                            style={{
                              color: 'var(--text-secondary, rgba(255,255,255,0.7))',
                              background: 'rgba(200, 98, 58,0.06)',
                              border: '1px solid rgba(200, 98, 58,0.15)',
                            }}
                          >
                            {genInfo.stylePrompt}
                          </div>
                        </div>
                      )}

                      {/* 系统提示词 */}
                      {genInfo?.systemPromptName && (
                        <div>
                          <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]! flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                            <FileText size={12} />
                            系统提示词
                          </div>
                          <div
                            className="rounded-xl p-3.5 bg-token-nested border border-token-subtle"

                          >
                            <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-primary)' }}>
                              {genInfo.systemPromptName}
                            </div>
                            {genInfo.systemPromptContent && (
                              <div className="text-xs leading-relaxed line-clamp-6" style={{ color: 'var(--text-muted)' }}>
                                {genInfo.systemPromptContent}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {/* 生成参数标签 */}
                      {genInfo && (genInfo.modelName || genInfo.size) && (
                        <div>
                          <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]! flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                            <Sparkles size={12} />
                            生成参数
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {genInfo.modelName && (
                              <InfoBadge icon={<Palette size={11} />} label={genInfo.modelName} />
                            )}
                            {genInfo.size && (
                              <InfoBadge icon={<Maximize size={11} />} label={genInfo.size} />
                            )}
                          </div>
                        </div>
                      )}

                      {/* 文学创作：每张图的提示词列表 */}
                      {isLiterary && assets.length > 0 && (
                        <div>
                          <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]!" style={{ color: 'var(--text-muted)' }}>
                            各配图提示词
                          </div>
                          <div className="space-y-2">
                            {assets.map((asset, i) => (
                              <div
                                key={asset.id}
                                className="rounded-xl p-3 cursor-pointer transition-all duration-200"
                                style={{
                                  background: i === selectedAssetIndex ? 'rgba(200, 98, 58,0.1)' : 'var(--nested-block-bg)',
                                  border: i === selectedAssetIndex ? '1px solid rgba(200, 98, 58,0.3)' : '1px solid var(--border-subtle)',
                                }}
                                onClick={() => { setSelectedAssetIndex(i); if (isMobile) switchView('image'); }}
                              >
                                <div className="flex items-start gap-2">
                                  <WorkImage src={asset.url} alt="" className="w-10 h-10 rounded-md object-cover shrink-0" />
                                  <div className="min-w-0 flex-1">
                                    {asset.originalMarkerText && (
                                      <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-primary)' }}>{asset.originalMarkerText}</div>
                                    )}
                                    <div className="text-xs line-clamp-2" style={{ color: 'var(--text-muted)' }}>{asset.prompt || '无提示词'}</div>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── 参考图 Tab ── */}
                  {rightTab === 'refImage' && (
                    <div className="space-y-4">
                      {genInfo?.hasReferenceImage ? (
                        <>
                          <div className="flex flex-wrap gap-2 mb-3">
                            <InfoBadge
                              icon={<Layers size={11} />}
                              label={`图生图${genInfo.referenceImageCount && genInfo.referenceImageCount > 1 ? ` (${genInfo.referenceImageCount}张)` : ''}`}
                              accent
                            />
                            {genInfo.hasInpainting && (
                              <InfoBadge icon={<Brush size={11} />} label="涂抹重绘" accent />
                            )}
                            {genInfo.referenceImageConfigName && (
                              <InfoBadge icon={<FileText size={11} />} label={genInfo.referenceImageConfigName} />
                            )}
                          </div>

                          {/* 单图初始化 */}
                          {genInfo.initImageUrl && (
                            <div>
                              <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]!" style={{ color: 'var(--text-muted)' }}>初始参考图</div>
                              <WorkImage
                                src={genInfo.initImageUrl}
                                alt="参考图"
                                className="w-full rounded-xl object-contain bg-token-nested border border-token-subtle"
                                style={{ maxHeight: 200 }}
                              />
                            </div>
                          )}

                          {/* 多图引用 */}
                          {genInfo.imageRefs && genInfo.imageRefs.length > 0 && (
                            <div>
                              <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]!" style={{ color: 'var(--text-muted)' }}>参考图列表</div>
                              <div className="grid grid-cols-2 gap-2">
                                {genInfo.imageRefs.map((ref, i) => (
                                  <div key={ref.refId || i} className="rounded-xl overflow-hidden border border-token-subtle" >
                                    {ref.url && (
                                      <WorkImage src={ref.url} alt={ref.label || ''} className="w-full aspect-square object-cover" />
                                    )}
                                    {(ref.label || ref.role) && (
                                      <div className="px-2 py-1.5 text-[11px] bg-token-nested" style={{ color: 'var(--text-muted)' }}>
                                        {ref.label || ref.role}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="flex flex-col items-center justify-center py-8 gap-2" style={{ color: 'var(--text-muted, var(--text-muted))' }}>
                          <ImagePlus size={32} style={{ opacity: 0.3 }} />
                          <span className="text-xs">未使用参考图</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── 水印 Tab ── */}
                  {rightTab === 'watermark' && (
                    <div>
                      {genInfo?.watermarkConfigId ? (
                        <MarketplaceWatermarkCard
                          config={{
                            id: genInfo.watermarkConfigId,
                            name: genInfo.watermarkName || '水印配置',
                            text: genInfo.watermarkText || '',
                            fontKey: genInfo.watermarkFontKey || 'default',
                            fontSizePx: genInfo.watermarkFontSizePx ?? 0,
                            opacity: genInfo.watermarkOpacity,
                            anchor: genInfo.watermarkAnchor,
                            offsetX: genInfo.watermarkOffsetX,
                            offsetY: genInfo.watermarkOffsetY,
                            positionMode: genInfo.watermarkPositionMode,
                            iconEnabled: genInfo.watermarkIconEnabled,
                            borderEnabled: genInfo.watermarkBorderEnabled,
                            backgroundEnabled: genInfo.watermarkBackgroundEnabled,
                            roundedBackgroundEnabled: genInfo.watermarkRoundedBackgroundEnabled,
                            previewUrl: genInfo.watermarkPreviewUrl,
                            forkCount: genInfo.watermarkForkCount ?? 0,
                            createdAt: sub?.createdAt || '',
                            ownerUserId: sub?.ownerUserId || '',
                            ownerUserName: genInfo.watermarkOwnerUserName || sub?.ownerUserName || '',
                            ownerUserAvatar: genInfo.watermarkOwnerAvatarFileName
                              ? resolveAvatarUrl({ avatarFileName: genInfo.watermarkOwnerAvatarFileName })
                              : avatarUrl,
                          }}
                          ctx={watermarkForkCtx}
                          onFork={async () => {
                            if (!submissionId) return false;
                            const res = await forkWatermarkFromSubmission(submissionId);
                            return res.success;
                          }}
                        />
                      ) : (
                        <div className="flex flex-col items-center justify-center py-8 gap-2" style={{ color: 'var(--text-muted, var(--text-muted))' }}>
                          <Droplets size={32} style={{ opacity: 0.3 }} />
                          <span className="text-xs">未使用水印</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* ── 右下角：输出物（同项目作品扇形列表） ── */}
                {!isMobile && assets.length > 1 && (
                  <div className="shrink-0 px-5 pb-4 pt-2 border-t border-t-token-subtle" >
                    <div className="text-xs font-medium mb-2 max-md:text-sm max-md:font-semibold max-md:text-[color:var(--text-primary)]!" style={{ color: 'var(--text-muted)' }}>
                      同项目作品 ({assets.length})
                    </div>
                    <div
                      className="relative"
                      style={{
                        maskImage: 'linear-gradient(to right, #000 calc(100% - 32px), transparent)',
                        WebkitMaskImage: 'linear-gradient(to right, #000 calc(100% - 32px), transparent)',
                      }}
                    >
                      <div className="flex gap-1.5 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
                        {assets.map((asset, i) => (
                          <button
                            key={asset.id}
                            type="button"
                            onClick={() => setSelectedAssetIndex(i)}
                            className="shrink-0 rounded-lg overflow-hidden transition-all duration-200"
                            style={{
                              width: 48,
                              height: 48,
                              border: i === selectedAssetIndex
                                ? '2px solid var(--accent-primary, #D97757)'
                                : '2px solid transparent',
                              opacity: i === selectedAssetIndex ? 1 : 0.6,
                              transform: i === selectedAssetIndex ? 'translateY(-2px)' : 'none',
                            }}
                          >
                            <WorkImage src={asset.url} alt="" className="w-full h-full object-cover" loading="lazy" />
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div role="status" className="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-center text-sm text-token-secondary">
            {error}
            <button type="button" className="min-h-11 px-4 font-medium text-token-primary" onClick={() => setAttempt((n) => n + 1)}>重新打开</button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** 参数小标签 */
function InfoBadge({ icon, label, accent }: { icon: React.ReactNode; label: string; accent?: boolean }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium"
      style={{
        background: accent ? 'rgba(200, 98, 58,0.12)' : 'var(--nested-block-bg)',
        border: accent ? '1px solid rgba(200, 98, 58,0.25)' : '1px solid var(--border-subtle)',
        color: accent ? 'var(--accent-primary, #D97757)' : 'var(--text-secondary, var(--text-secondary))',
      }}
    >
      {icon}
      {label}
    </span>
  );
}
