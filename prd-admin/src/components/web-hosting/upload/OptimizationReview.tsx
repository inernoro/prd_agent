import { useState } from 'react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { confirmSiteOptimization, prepareSiteOptimizationPreview } from '@/services';
import type { HostedSite, HostedSiteOptimizationPreviewResult, HostedSiteOptimizationReviewResult } from '@/services/real/webPages';
import { DIRECT_PREVIEW_SANDBOX } from '../previewHtml';
import { fmtBytes } from '../uploadProgress';

/** 压缩包里有大量用不上的文件时，让作者选原样发布还是精简后发布；精简版必须先看过效果。 */
export function OptimizationReview({ review, onSaved, onCancel }: {
  review: HostedSiteOptimizationReviewResult;
  onSaved: (site: HostedSite) => void;
  onCancel: () => void;
}) {
  const [preview, setPreview] = useState<HostedSiteOptimizationPreviewResult | null>(null);
  const [busy, setBusy] = useState<'preview' | 'original' | 'optimized' | null>(null);
  const [error, setError] = useState('');
  const analysis = review.analysis;
  const sessionId = review.sessionId;

  const run = async (kind: NonNullable<typeof busy>, failed: string) => {
    if (!sessionId) return;
    setBusy(kind);
    setError('');
    try {
      if (kind === 'preview') {
        const res = await prepareSiteOptimizationPreview(sessionId);
        if (res.success) setPreview(res.data); else setError(res.error?.message || failed);
      } else {
        const res = await confirmSiteOptimization(sessionId, kind);
        if (res.success) onSaved(res.data); else setError(res.error?.message || failed);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : failed);
    } finally {
      setBusy(null);
    }
  };
  const action = (kind: NonNullable<typeof busy>, label: string, failed: string, variant: 'primary' | 'secondary') => (
    <Button variant={variant} disabled={busy !== null} onClick={() => { void run(kind, failed); }}>
      {busy === kind && <MapSpinner size={14} />}{label}
    </Button>
  );

  return (
    <div className="flex min-h-0 flex-col gap-4">
      {preview ? (
        <>
          <p className="text-[14px] text-token-secondary">这是精简后的样子，还没有保存。点一点页面，没问题再用它。</p>
          <iframe title="精简后的预览" src={preview.previewUrl} sandbox={DIRECT_PREVIEW_SANDBOX} className="w-full rounded-[12px] border-0 bg-white" style={{ height: 'min(46dvh, 420px)' }} />
          <p className="text-[13px] text-token-muted">
            {preview.analysis.originalFiles.toLocaleString()} 个文件变成 {preview.fileCount.toLocaleString()} 个，少了 {fmtBytes(preview.analysis.savedUncompressedBytes)}。
            {preview.analysis.warnings.join('；')}
          </p>
        </>
      ) : (
        <>
          <p className="text-[14px] leading-relaxed text-token-secondary">
            包里 {(analysis?.originalFiles ?? 0).toLocaleString()} 个文件，大约只有 {(analysis?.optimizedFiles ?? 0).toLocaleString()} 个会用到。精简后打开更快，能少 {fmtBytes(analysis?.savedUncompressedBytes ?? 0)}。
          </p>
          {!!analysis?.reasons.length && <p className="text-[13px] text-token-muted">{analysis.reasons.join('；')}</p>}
        </>
      )}
      {error && <p role="alert" className="text-[13px]" style={{ color: 'var(--semantic-danger-text)' }}>{error}。原文件还在，可以再试。</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {preview ? (
          <>
            <Button variant="ghost" disabled={busy !== null} onClick={() => setPreview(null)}>返回</Button>
            {action('optimized', '用精简版', '没有保存', 'primary')}
          </>
        ) : (
          <>
            <Button variant="ghost" className="mr-auto" disabled={busy !== null} onClick={onCancel}>不传了</Button>
            {action('original', '原样发布', '没有保存', 'secondary')}
            {action('preview', '看精简后的样子', '没有生成预览', 'primary')}
          </>
        )}
      </div>
    </div>
  );
}
