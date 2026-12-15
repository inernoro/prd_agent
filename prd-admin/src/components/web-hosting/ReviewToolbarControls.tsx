import { useId, useMemo } from 'react';
import { Eye, EyeOff, History } from 'lucide-react';
import { openReviewHistory, ReviewVersionBar } from './ReviewVersionBar';
import { ReviewDiscussionIcon } from './ReviewReaderChrome';
import type { HostedReview } from './useHostedReview';

export function ReviewBubbleToggle({ annotations, readerLayout = false, menu = false }: { annotations: HostedReview['annotations']; readerLayout?: boolean; menu?: boolean }) {
  const annotationCount = useMemo(() => annotations.threads.filter(thread => thread.anchor && !thread.parentId).length, [annotations.threads]);
  const showAll = annotations.hasHiddenPreviews;
  const bubbleAction = showAll ? '显示全部气泡' : '隐藏全部气泡';
  // 没有批注就不占位置：阅读页头原来会留一个灰掉的「批注 0」
  if (!annotationCount) return null;
  if (menu) return <button type="button" role="menuitem" className="share-topbar-btn"
    onClick={showAll ? annotations.showAllPreviews : annotations.hideAllPreviews}>
    {showAll ? <EyeOff size={15} /> : <Eye size={15} />}{bubbleAction}
  </button>;
  return <button type="button" className="review-tool review-bubble-toggle" aria-label={bubbleAction}
      title={bubbleAction} onClick={showAll ? annotations.showAllPreviews : annotations.hideAllPreviews}>
      {showAll ? <EyeOff size={15} /> : <Eye size={15} />}<span className="review-bubble-toggle-label">{readerLayout && annotations.allPreviewsHidden ? '批注已隐藏' : '批注'}</span>
      {(!readerLayout || !annotations.allPreviewsHidden) && <span className="review-count">{annotationCount}</span>}
    </button>;
}

/** 手机把低频操作移入更多。文件选择器和版本预览仍由常驻的 ReviewVersionBar 托管。 */
export function ReviewMobileMenuItems({ review }: { review: HostedReview }) {
  return <>
    {review.showVersionHistory && (
      <button type="button" role="menuitem" className="share-topbar-btn" disabled={review.uploading || review.loading}
        onClick={() => review.selected ? openReviewHistory(review) : void review.refresh()}>
        <History size={16} />{review.selected ? `历史版本 · ${review.selected.versionLabel}`
          : review.loading ? '正在读取历史版本…' : '重新加载历史版本'}
      </button>
    )}
    <ReviewBubbleToggle annotations={review.annotations} menu />
  </>;
}

export function ReviewToolbarControls({ review, canUpload, onOpen, expanded, count, showVersions = true, renderVersionPreview = true, showBubbleToggle = false, readerLayout = false }: {
  review: HostedReview; canUpload: boolean; onOpen: () => void; expanded: boolean; count?: number | null; showVersions?: boolean; renderVersionPreview?: boolean; showBubbleToggle?: boolean; readerLayout?: boolean;
}) {
  const countId = useId();
  return <div className="review-toolbar-controls">
    {showBubbleToggle && <ReviewBubbleToggle annotations={review.annotations} readerLayout={readerLayout} />}
    <button type="button" className={`review-tool review-annotate-trigger max-sm:min-h-11${expanded ? ' is-selected' : ''}`} onClick={onOpen}
      aria-label="批注与讨论" aria-describedby={count ? countId : undefined} aria-expanded={expanded} title={expanded ? '收起讨论' : '打开讨论'}>
      <ReviewDiscussionIcon count={count ?? 0} /><span>{showBubbleToggle || readerLayout ? '讨论' : '批注'}</span>
    </button>
    {!!count && <span id={countId} className="sr-only">{count} 条评论</span>}
    {showVersions && <ReviewVersionBar review={review} canUpload={canUpload} renderPreview={renderVersionPreview} />}
  </div>;
}
