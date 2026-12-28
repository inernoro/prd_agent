import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, History, Upload, RefreshCw } from 'lucide-react';
import { AnchoredMenu } from '@/components/ui/AnchoredMenu';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { HostedReview } from './useHostedReview';
import { ReviewVersionPreview, type ReviewHistoryPlacement } from './ReviewVersionPreview';

const versionDate = (value: string) => new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export function openReviewHistory(review: HostedReview) {
  const next = review.versions.find(version => !version.isCurrent)
    ?? review.selected ?? review.versions.find(version => version.isCurrent);
  if (next) review.setVersionPreview({ id: next.id });
}

/**
 * 阅读页头「⋯」里的替换 / 上传新版本。文件框由 ReviewVersionBar 持续挂载，避免菜单关闭后收不到文件。
 * 菜单和版本栏共用同一个 inputRef。
 */
export function ReviewUploadMenuItem({ review, inputRef }: { review: HostedReview; inputRef: RefObject<HTMLInputElement> }) {
  return <button type="button" role="menuitem" className="share-topbar-btn" disabled={review.loading || review.uploading}
    onClick={() => inputRef.current?.click()}>
    {review.uploading ? <MapSpinner size={15} /> : <Upload size={15} />}{review.showVersionHistory ? '上传新版本' : '替换内容'}
  </button>;
}

export function ReviewVersionBar({ review, canUpload, renderPreview = true, readerToolbar = false, readerStage, inputRef, mobileMenu }: {
  review: HostedReview; canUpload: boolean; renderPreview?: boolean; readerToolbar?: boolean; readerStage?: RefObject<HTMLElement>;
  /** 传了就由页头「⋯」里的 ReviewUploadMenuItem 打开文件框，页头不再单独放「替换内容」按钮 */
  inputRef?: RefObject<HTMLInputElement>;
  /** 版本入口收进菜单时，定位及关闭后的焦点都交给常驻的菜单按钮。 */
  mobileMenu?: RefObject<HTMLButtonElement>;
}) {
  const ownInput = useRef<HTMLInputElement>(null);
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const input = inputRef ?? ownInput, trigger = mobileMenu ?? ownTrigger, list = useRef<HTMLDivElement>(null);
  const historyPosition = useRef<{ x: number; y: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [historyUpload, setHistoryUpload] = useState(false);
  const [replacementFailed, setReplacementFailed] = useState(false);
  const busy = review.loading || review.uploading;
  const directHistory = readerToolbar && !!review.selected;
  const expanded = directHistory ? !!review.versionPreview : open;
  const restoredFrom = readerToolbar && review.selected?.restoredFromRevisionId
    ? review.versions.find(version => version.id === review.selected?.restoredFromRevisionId)
    : undefined;
  const selectedLabel = review.selected?.versionLabel;
  useEffect(() => {
    if (open) list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }, [open]);
  useEffect(() => { if (!review.versionPreview) setHistoryUpload(false); }, [review.versionPreview]);
  const uploadInput = canUpload && <input ref={input} type="file" accept=".html,.htm,.zip" className="sr-only" tabIndex={-1} aria-hidden="true"
    aria-label={review.showVersionHistory ? '上传新版本文件' : '替换内容文件'} onChange={event => {
      const file = event.target.files?.[0]; event.target.value = '';
      if (!file) return;
      const fromHistory = readerToolbar && !!review.versionPreview;
      if (!review.showVersionHistory) setReplacementFailed(false);
      setHistoryUpload(fromHistory);
      void review.upload(file).then(success => {
        if (success && fromHistory) review.setVersionPreview(null);
        if (!success && !review.showVersionHistory) setReplacementFailed(true);
      });
    }} />;
  // 空闲时页头会隐藏状态栏，文件框须保留在状态栏外供更多菜单使用。
  if (!review.showVersionHistory && inputRef) return canUpload ? <>
    {uploadInput}
    <div className="review-version-control" data-idle={review.uploading || replacementFailed ? undefined : ''}>
      {review.uploading && <span className="review-replace-status" role="status"><MapSpinner size={14} />正在替换内容…</span>}
      {replacementFailed && <span className="review-version-error" role="alert">{review.error || '替换未完成，请重试。'}</span>}
    </div>
  </> : null;
  if (!review.showVersionHistory) return canUpload ? <div className="review-version-control">
    <button type="button" className="review-tool max-sm:min-h-11" onClick={() => input.current?.click()} disabled={busy}>
      {review.uploading ? <MapSpinner size={14} /> : <Upload size={14} />}{review.uploading ? '正在替换…' : '替换内容'}
    </button>
    {uploadInput}
    {replacementFailed && <span className="review-version-error" role="alert">{review.error || '替换未完成，请重试。'}</span>}
  </div> : null;
  return <div className="review-version-control" onKeyDownCapture={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
  }}>
    {!mobileMenu && <button ref={trigger} type="button" className="review-tool review-version-trigger max-sm:min-h-11" aria-label={`网页版本：${selectedLabel ?? '加载中'}`}
      aria-haspopup={directHistory ? 'dialog' : 'listbox'} aria-expanded={expanded}
      onClick={() => {
        if (!directHistory) setOpen(value => !value);
        else if (!review.uploading) {
          if (review.versionPreview) review.setVersionPreview(null);
          else openReviewHistory(review);
        }
      }} title="查看历史版本">
      {busy ? <MapSpinner size={14} /> : <History size={14} />}
      {review.selected && <span className="review-version-reading">正在阅读</span>}
      <strong>{selectedLabel ?? '版本'}</strong>
      {review.selected && <span className={`review-version-state${review.historical ? '' : ' is-current'}`}>{review.historical
        ? '历史版' : restoredFrom ? `由 ${restoredFrom.versionLabel} 恢复` : readerToolbar ? '当前版本' : '当前版'}</span>}
      {review.selected?.publishedAt && <time className="review-version-date" dateTime={review.selected.publishedAt}>{versionDate(review.selected.publishedAt)}</time>}
      <ChevronDown size={12} className={expanded ? 'review-chevron-open' : ''} />
    </button>}
    <AnchoredMenu open={open && !directHistory} onClose={() => setOpen(false)} anchorRef={trigger} minWidth={260} className={`review-popover review-version-popover${trigger.current?.closest('.surface-tone-dark') ? ' surface-tone-dark' : ''}`} style={{ width: 280, maxWidth: 'calc(100vw - 16px)', maxHeight: 'min(420px, calc(100dvh - 88px))', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 2147483647 }}>
      <div className="review-popover-heading"><strong>网页版本</strong>{review.versions.some(version => version.historyRestricted) && <p>当前权限仅开放当前版本</p>}</div>
      <div ref={list} role="listbox" aria-label="网页版本" className="review-version-list" onKeyDown={event => {
        if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        const index = options.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }}>
        {!review.versions.length && <p className="review-menu-empty">{review.error ? '暂时无法读取版本记录' : '正在读取版本记录…'}</p>}
        {review.versions.map(version => <button key={version.id} type="button" role="option" aria-selected={review.selected?.id === version.id}
          disabled={busy || (!version.canPreview && !version.isCurrent)} className="review-version-option" onClick={() => {
            if (version.isCurrent) void review.selectVersion(version.id); else review.setVersionPreview({ id: version.id });
            setOpen(false); trigger.current?.focus();
          }}>
          <span className="review-timeline-dot" />
          <span className="review-version-copy"><span><strong>{version.versionLabel}</strong><span>{version.isCurrent ? '当前发布' : '历史版本'}</span></span>
            <time dateTime={version.publishedAt ?? undefined}>{version.publishedAt ? versionDate(version.publishedAt) : ''}</time>
            {!version.canPreview && !version.isCurrent && <small>原文不可预览</small>}</span>
          {review.selected?.id === version.id && <Check size={15} />}
        </button>)}
      </div>
      {canUpload && <div className="review-menu-footer"><button type="button" className="review-upload-action" onClick={() => input.current?.click()} disabled={busy}>
        {review.uploading ? <MapSpinner size={15} /> : <Upload size={15} />}{review.uploading ? '正在保存新版本…' : '上传新版本'}
        <span>HTML / ZIP</span>
      </button></div>}
      {review.error && <div role="alert" className="review-version-error"><span>{review.error}</span><button type="button" aria-label="重试加载版本" onClick={() => void review.refresh()}><RefreshCw size={14} /></button></div>}
    </AnchoredMenu>
    {readerToolbar && directHistory && !review.versionPreview && review.error && <span className="review-version-error" role="alert">{review.error}</span>}
    {uploadInput}
    {renderPreview && <ReviewVersionPreviewHost review={review} canRestore={canUpload}
      placement={readerToolbar ? { trigger, stage: readerStage, lastPosition: historyPosition } : undefined}
      uploadError={historyUpload ? review.error : null} uploading={historyUpload && review.uploading}
      onUpload={canUpload ? () => input.current?.click() : undefined} onReturnFocus={event => {
      const button = trigger.current;
      if (button?.isConnected) { event.preventDefault(); button.focus({ preventScroll: true }); }
    }} />}
  </div>;
}

/** A reader with responsive copies of its toolbar owns this host only once. */
export function ReviewVersionPreviewHost({ review, canRestore, placement, onUpload, uploadError, uploading, onClose, onReturnFocus }: {
  review: HostedReview; canRestore: boolean; placement?: ReviewHistoryPlacement; onUpload?: () => void; uploadError?: string | null; uploading?: boolean;
  onClose?: () => void; onReturnFocus?: (event: Event) => void;
}) {
  const target = review.versionPreview;
  return target && review.source && review.liveSite ? <ReviewVersionPreview key={review.liveSite.id} versionId={target.id} commentId={target.commentId} site={review.liveSite} source={review.source}
    placement={placement} onUpload={onUpload} uploadError={uploadError} uploading={uploading}
    versions={review.versions} onVersionChange={id => review.setVersionPreview({ id })} canRestore={canRestore} restoring={review.uploading}
    restoreError={review.restoreError} onRestore={key => review.restoreVersion(target.id, key)} onClose={onClose ?? (() => review.setVersionPreview(null))} onReturnFocus={onReturnFocus} /> : null;
}
