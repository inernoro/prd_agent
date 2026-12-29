import { useEffect, useState } from 'react';
import { Play } from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useAuthStore } from '@/stores/authStore';
import { getRelatedDocuments, type RelatedDocument, type RelatedDocumentSource, type RelatedSummary } from '@/services/real/relatedDocuments';
import { PublishedPreviewFrame } from './PublishedPreviewFrame';
import { directPreviewSandbox, SRCDOC_PREVIEW_SANDBOX } from './previewHtml';
import { resolveSitePreviewSource, supportsNativePdfViewer } from './sitePreviewSource';
import { useSitePreviewHtml } from './useSitePreviewHtml';

type Props = { siteId: string; targetId: string; source?: RelatedDocumentSource };

// 卡片和列表都要保留来源网页。只有拥有独立阅读权的站点才走完整阅读器。
export function RelatedVideoPin({ siteId, video, onNavigate, list }: {
  siteId: string; video: NonNullable<RelatedSummary['video']>; onNavigate: (id: string) => void; list?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-no-drag data-site-card-video title={`看视频：${video.title}`} aria-label={`看视频：${video.title}`}
      className={list ? 'site-list__video-pin' : 'inline-flex h-5 items-center gap-1 rounded-[var(--radius-tag)] px-1.5 text-[11px] font-medium backdrop-blur-md'}
      style={list ? undefined : { color: 'var(--text-primary)', background: 'var(--scrim-badge-bg)', border: '1px solid var(--scrim-badge-border)' }}
      onClick={() => video.relatedFromSiteId === siteId ? setOpen(true) : onNavigate(video.id)}>
      <Play size={10} fill="currentColor" />视频
    </button>
    {open && <RelatedPreviewDialog siteId={siteId} target={video} onClose={() => setOpen(false)} />}
  </>;
}

export function RelatedPreviewDialog({ siteId, target, source, onClose }: Omit<Props, 'targetId'> & {
  target: Pick<RelatedDocument, 'id' | 'title'>; onClose: () => void;
}) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}
    title={<span className="max-w-[min(100vw-100px,1050px)] truncate">{target.title}</span>}
    zIndex={1000} maxWidth={1400} contentClassName="related-preview-dialog" contentStyle={{ maxHeight: 'var(--related-preview-height)' }}
    content={<RelatedPreview key={target.id} siteId={siteId} targetId={target.id} source={source} />} />;
}

// 入口只是导航提示。每次打开都用原分享或账号重新读取关联，不能用卡片保存的旧地址播放。
export function RelatedPreview({ siteId, targetId, source }: Props) {
  const token = source?.token;
  const password = source?.password;
  const viewer = useAuthStore(state => state.token);
  const [result, setResult] = useState<{ item?: RelatedDocument; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setResult(undefined);
    void getRelatedDocuments(siteId, { token, password }).then(response => {
      if (!alive) return;
      const item = response.success && response.data.items.find(x => x.id === targetId && x.isManual && x.id !== siteId);
      if (item && item.preview) setResult({ item });
      else setResult({ error: response.error?.message || '关联已解除或当前无法查看此内容。' });
    }).catch(() => { if (alive) setResult({ error: '关联内容加载失败，请检查网络后重试。' }); });
    return () => { alive = false; };
  }, [siteId, targetId, token, password, viewer, attempt]);

  const item = result?.item;
  const preview = item?.preview;
  const site = item && preview && { ...preview, title: item.title, shareAccess: preview.useShareAccess && token ? { token, password } : undefined };
  const direct = site && resolveSitePreviewSource({ siteUrl: site.siteUrl, pdfAssetUrl: site.pdfAssetUrl }, { nativePdfViewer: supportsNativePdfViewer() });
  const nativePdf = direct?.usingNativePdfViewer;
  const { srcDoc, settled, error, proxyUnavailable } = useSitePreviewHtml(nativePdf ? null : site ?? null, !!site);
  const useDirect = proxyUnavailable && !site?.isCodeVideo && !!direct?.src;
  const message = result?.error || (!useDirect && error) || (site && settled && !srcDoc && (site.isCodeVideo || !direct?.src) ? '无法加载关联内容。' : null);
  return <div className="relative flex h-full min-h-0 flex-1 flex-col items-center justify-center overflow-hidden text-sm text-token-primary">
    {message ? <div role="alert" className="p-4 text-center">{message}
      <button type="button" className="ml-2 underline" onClick={() => setAttempt(n => n + 1)}>重新加载</button>
    </div> : !site || !settled ? <div role="status" className="flex items-center gap-2"><MapSpinner size={16} />正在打开关联内容…</div>
      : <>
        {useDirect && <p role="status" className="m-0 shrink-0 py-1 text-xs text-token-secondary">未能读取正文，已切换至原网页预览。</p>}
        <PublishedPreviewFrame frameKey={site.id} pending={false} title={site.title}
          film={site.isCodeVideo ? site : undefined}
          src={srcDoc ? undefined : direct?.src} srcDoc={srcDoc || undefined}
          // 与站内预览一致，只让原生 PDF 阅读器接管 PDF 直链。HTML 包装页仍需隔离。
          sandbox={nativePdf ? undefined : srcDoc ? SRCDOC_PREVIEW_SANDBOX : directPreviewSandbox(site.siteUrl)}
          className="block h-full min-h-0 w-full flex-1 border-0" referrerPolicy="no-referrer" allow="fullscreen" allowFullScreen />
      </>}
  </div>;
}
