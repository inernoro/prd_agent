import { MicroReplace } from '@/components/context-ask/MicroReplace';
import { RewritePortalHost } from '@/components/context-ask/RewriteSurface';
import { PublishedPreviewFrame } from './PublishedPreviewFrame';
import { useSiteTextEdit } from '@/components/context-ask/SiteMicroReplace';
import { ReviewHistoryHint, ReviewReaderTabs, useReviewReaderWidth, type ReviewHistoryHintValue } from './ReviewReaderChrome';
import { ReaderResizeHandle, useReaderSidebar } from '@/components/context-ask/ReaderSidebar';
import { ReviewSidebarResizeHandle, useReviewSidebarWidth } from './ReviewSidebarResizeHandle';
import RelatedDocumentsBar from './RelatedDocumentsBar';
import { useHostedSiteWindow } from './useHostedSiteWindow';
import { useHostedPdfDownload, HostedPdfDownloadStatus } from './useHostedPdfDownload';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useId } from 'react';
import { shouldCloseOnEscape } from '@/lib/escapeLayering';
import { createPortal } from 'react-dom';
import { X, ExternalLink, FileWarning, Settings2 } from 'lucide-react';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import type { HostedSite } from '../../services/real/webPages';
import { getSite, getHostedInformationDelivery, getSiteAskConfig, setSiteCommentsEnabled } from '../../services/real/webPages';
import CommentsSection from './CommentsSection';
import { withAnnotationRuntime } from './useHostedAnnotations';
import { useHostedPackageReader } from './useHostedPackageReader';
import { AnnotationModeBar } from './AnnotationModeBar';
import { useHostedReview } from './useHostedReview';
import { ReviewMobileMenuItems, ReviewToolbarControls } from './ReviewToolbarControls';
import { ReviewUploadMenuItem, ReviewVersionBar } from './ReviewVersionBar';
import { AnnotationBubble } from './AnnotationBubble';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useResolvedThemeMode } from '@/stores/mobileThemeStore';
import { ShareMoreMenu } from './SharePageControls';
import AskPanelInline from './ask/AskPanelInline';
import AskConfigDrawer from './ask/AskConfigDrawer';
import { AskHeaderButton, enableSiteAsk, siteSupportsAsk } from './ask/AskHeaderButton';
import { resolveSitePreviewSource, supportsNativePdfViewer } from './sitePreviewSource';
import { directPreviewSandbox, SRCDOC_PREVIEW_SANDBOX, canUseSrcDocPreview, shouldFetchPreviewHtml, withPreviewBase } from './previewHtml';
import { useSitePreviewHtml } from './useSitePreviewHtml';

const SiteSettingsDialog = lazy(() => import('./SiteSettingsDialog'));

/** 多久之后提示「加载较慢」。只影响提示，不影响是否判定失败。 */
const SLOW_HINT_MS = 8000;

/**
 * 最多等多久服务端代理把入口正文取回来。到点就先挂直链——代理慢不该换成一屏空白。
 * 与 ShareViewPage 的 PREVIEW_MASK_TIMEOUT_MS 取同一个量级，理由相同。
 */
const SRCDOC_WAIT_MS = 1500;

interface Props {
  site: HostedSite;
  onClose: () => void;
  onNavigateRelated?: (id: string) => void;
  onSiteVersionChanged?: (site: HostedSite) => void;
  /** 评论开关变更后回传给父组件，避免关闭再打开时从 stale site.commentsEnabled 重新初始化 */
  onCommentsEnabledChange?: (siteId: string, enabled: boolean) => void;
  /** 提问开关同理：只改弹窗内的 state，关掉再打开会从 stale site.askEnabled 退回旧值 */
  onAskEnabledChange?: (siteId: string, enabled: boolean) => void;
  /** 是否可改「允许访客评论」开关（仅 owner/editor）。viewer 角色只读评论、不显示开关 */
  canToggleComments?: boolean;
  initialCommentsOpen?: boolean;
}

/**
 * 站点预览模态框 —— 在 iframe 中加载站点入口 URL，右侧可展开评论面板
 * 遵循 frontend-modal.md 三硬约束: inline style 高度 + createPortal + min-h-0
 */
export default function SitePreviewModal({
  site: originalSite,
  onClose,
  onNavigateRelated,
  onCommentsEnabledChange,
  onAskEnabledChange,
  canToggleComments = true,
  initialCommentsOpen = false,
  onSiteVersionChanged,
}: Props) {
  const viewportMobile = useIsMobile();
  const theme = useResolvedThemeMode();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [rewriteHost, setRewriteHost] = useState<HTMLDivElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const readerWidth = useReviewReaderWidth(dialogRef);
  const isMobile = readerWidth < 768;
  const sideBySide = readerWidth >= 1024;
  const documentPanelId = useId(), discussionPanelId = useId();
  const siteWindow = useHostedSiteWindow();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const review = useHostedReview(iframeRef, originalSite,
    originalSite.wrappedAssetType ? null : { mode: 'site', siteId: originalSite.id },
    () => setRightPanel('comments'), onSiteVersionChanged, { dualColumn: true, pinOpensDiscussion: isMobile });
  const pdfDownload = useHostedPdfDownload(review.historical ? null : { ...originalSite, ...review.liveSite }, undefined, iframeRef);
  const site = { ...originalSite, ...review.site };
  const isInformationDelivery = originalSite.sourceType === 'information-delivery' && !review.historical;
  const [deliveryLink, setDeliveryLink] = useState<{ siteId: string; path?: string }>();
  useEffect(() => {
    if (!isInformationDelivery) return;
    let active = true;
    void getHostedInformationDelivery(originalSite.id).then((res) => {
      if (active) setDeliveryLink({ siteId: originalSite.id, path: res.success ? res.data.readerPath : undefined });
    });
    return () => { active = false; };
  }, [isInformationDelivery, originalSite.id]);
  const annotations = review.annotations;
  const commentCount = annotations.threads.filter(thread => !thread.parentId).length;
  const [historyHint, setHistoryHint] = useState<ReviewHistoryHintValue | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [loading, setLoading] = useState(true);
  /** 只在 iframe 真的 onError 时为 true —— 不由超时推断（见下方 effect 注释） */
  const [errored, setErrored] = useState(false);
  /** 加载偏慢：只挂一条角标提示，不遮挡已经绘制出来的内容 */
  const [slow, setSlow] = useState(false);
  // 右侧面板同一时刻只开一个：评论与提问互斥，两个都塞进来会把 iframe 挤成窄条
  const [rightPanel, setRightPanel] = useState<'none' | 'comments' | 'ask'>(initialCommentsOpen ? 'comments' : 'none');
  useEffect(() => {
    if (review.historical) setRightPanel(panel => panel === 'ask' ? 'none' : panel);
  }, [review.historical]);
  const showComments = rightPanel === 'comments';
  const reviewSidebar = useReviewSidebarWidth(readerWidth);
  const askSidebar = useReaderSidebar(readerWidth);
  const setShowComments = (next: boolean | ((v: boolean) => boolean)) => {
    const want = typeof next === 'function' ? next(rightPanel === 'comments') : next;
    setRightPanel(want ? 'comments' : 'none');
  };
  /** 提问设置抽屉（owner/editor 才有入口） */
  const [showAskConfig, setShowAskConfig] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  /** 提问面板打开过至少一次；之后常驻挂载，切走只藏不卸（见渲染处注释） */
  const [askEverOpened, setAskEverOpened] = useState(false);
  /** 站点提问开关的本地镜像：配置抽屉保存后即时回填，不必等父级刷新列表 */
  // 三态：站点未表态时先按系统默认关闭展示，再读取 owner 自己的全局默认。
  // 站点明确设置过 true / false 时优先，不让个人默认覆盖单站点选择。
  const [askEnabled, setAskEnabled] = useState(site.askEnabled === true);
  const textEdit = useSiteTextEdit(review, canToggleComments && !site.wrappedAssetType, () => {
    setAskEverOpened(true);
    setRightPanel(current => current === 'comments' ? 'none' : current);
  }, isMobile ? () => setRightPanel(panel => panel === 'ask' ? 'none' : panel) : undefined);
  const [commentsEnabled, setCommentsEnabled] = useState(site.commentsEnabled !== false);
  const [togglingComments, setTogglingComments] = useState(false);

  useEffect(() => {
    if (site.askEnabled != null) return;
    let alive = true;
    void getSiteAskConfig(site.id).then((res) => {
      if (alive && res.success) setAskEnabled(res.data.enabled);
    });
    return () => { alive = false; };
  }, [site.askEnabled, site.id]);
  // 能不能把 PDF 直接丢给浏览器原生阅读器，问的是**浏览器有没有这个能力**，
  // 既不是弹窗多大，也不是视口宽度——768px 断点会把 iPad、横屏手机、平板 WebView
  // 一并算成桌面，它们照样白屏。判据见 supportsNativePdfViewer。
  const previewSource = resolveSitePreviewSource(site, { nativePdfViewer: supportsNativePdfViewer() });
  const packageReader = useHostedPackageReader(review.historical ? null : site);
  // 直链 iframe 在 Chrome 里存在「只绘制空白」的已知形态，可靠路径是服务端代理取回正文走 srcDoc
  // （分享页 PR #1356 已这么修）。取不回就如实退回直链，见 useSitePreviewHtml。
  // PDF 直连路径不参与：那是交给浏览器原生阅读器的静态资源，没有 HTML 正文可取。
  const { srcDoc: currentSrcDoc, settled: currentHtmlSettled, error: previewError, retry: retryPreviewHtml } = useSitePreviewHtml(
    previewSource.usingNativePdfViewer ? null : { ...originalSite, ...review.liveSite },
    true,
  );
  const historicalLoading = review.historical && review.loading;
  const historicalRevisionId = review.historical ? review.selected?.id : null;
  const historyHtml = review.preview?.html;
  const srcDoc = review.historical
    ? (historyHtml && site.contentShape === 'self-contained-html' && shouldFetchPreviewHtml(site) && canUseSrcDocPreview(historyHtml) ? withPreviewBase(historyHtml, new URL(review.previewBaseUrl || site.siteUrl, window.location.href).href) : null)
    : currentSrcDoc;
  const managedCodeVideo = !review.historical && originalSite.isCodeVideo === true && originalSite.sourceType === 'quick-creation';
  const needsPlayerHtml = managedCodeVideo && !currentSrcDoc;
  /**
   * 渲染路径**只决定一次**，定了就不再变。
   *
   * 等窗口（SRCDOC_WAIT_MS）内拿到正文就走 srcDoc；超时或取不回就挂直链，之后**迟到的正文一律丢弃**。
   * 换文档 = 整页重载，PPT 翻到第几页、表单里敲的字全部清零——「可能更好的预览」不值一次当面重载
   * （与 ShareViewPage 的取舍一致）。这里必须是latch，不能写成 `srcDoc && !超时` 这种会翻回去的表达式。
   */
  const [renderMode, setRenderMode] = useState<'waiting' | 'srcdoc' | 'direct'>('waiting');
  const [renderUrl, setRenderUrl] = useState(site.siteUrl);
  const currentPreviewFetchable = shouldFetchPreviewHtml({ ...originalSite, ...review.liveSite });
  useEffect(() => {
    if (review.historical || managedCodeVideo) return;
    // 迟到的元数据可能令内联正文失效。只退出失效路径，已加载的直链不重置或重载。
    if (!currentPreviewFetchable && renderMode === 'srcdoc') { setRenderMode('direct'); return; }
    if (renderMode !== 'waiting') return;
    if (srcDoc) { setRenderMode('srcdoc'); return; }
    if (currentHtmlSettled) setRenderMode('direct');
  }, [renderMode, srcDoc, currentHtmlSettled, review.historical, currentPreviewFetchable, managedCodeVideo]);
  const useSrcDoc = review.historical || managedCodeVideo ? !!srcDoc : renderMode === 'srcdoc' && currentPreviewFetchable;
  const previewFrameKey = `${review.historical ? review.selected?.id : 'live'}:${useSrcDoc ? 'srcdoc' : 'direct'}`;
  const previewFrameSrc = historicalLoading || useSrcDoc || managedCodeVideo || packageReader.pending || (review.historical && !site.siteUrl)
    ? undefined : packageReader.url || previewSource.src;
  const previewFrameSrcDoc = !historicalLoading && useSrcDoc && srcDoc ? pdfDownload.decorateHtml(withAnnotationRuntime(srcDoc, review.publication?.top)) : undefined;

  // 地址和历史选择只负责重新选源，加载状态由下方实际 iframe 输入统一管理。
  useEffect(() => {
    setRenderUrl(site.siteUrl);
    setRenderMode('waiting');
    if (review.historical || managedCodeVideo) return;
    const timer = window.setTimeout(() => setRenderMode((mode) => (mode === 'waiting' ? 'direct' : mode)), SRCDOC_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [site.siteUrl, historicalRevisionId, review.historical, managedCodeVideo]);

  const focusPreviewFrame = () => {
    const frame = iframeRef.current;
    if (!frame) return;
    // PPT/幻灯片类托管页的快捷键通常绑在 iframe 内部 window 上。
    // 仅在用户尚未操作工具栏时交给预览，迟到的加载不能抢走菜单或输入框焦点。
    const focusIfIdle = () => {
      const active = document.activeElement;
      if (active === document.body || active === dialogRef.current || active === frame) frame.focus();
    };
    requestAnimationFrame(focusIfIdle);
    window.setTimeout(focusIfIdle, 80);
  };

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const dialog = dialogRef.current;
    window.requestAnimationFrame(() => {
      const preferred = dialog?.querySelector<HTMLElement>('[data-dialog-initial-focus="true"]');
      (preferred ?? dialog)?.focus();
    });

    const handleKey = (e: KeyboardEvent) => {
      // 浮层里的评论、提问设置等会开自己的 Radix 弹窗，那些弹窗按 Escape 时已在捕获阶段
      // 处理掉了。判据与 ShareSiteEditDock 共用。
      if (shouldCloseOnEscape(e)) {
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;

      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.getClientRects().length > 0);
      if (focusable.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      // 确认或撤回会卸载当前按钮，此时焦点可能短暂退回 body。
      if (document.activeElement === dialog || document.activeElement === document.body) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      previouslyFocused?.focus();
    };
  }, []);

  // 加载慢 ≠ 加载失败。
  //
  // iframe 的 load 事件要等**所有子资源**结算才触发；托管的 AI 生成页普遍外链 Google Fonts 等
  // 三方域名，这些域名在部分网络里是「挂起」而不是快速失败——页面正文其实早就画出来了，
  // load 却迟迟不来。旧实现「10s 没 load 就判 errored」会把一层错误遮罩盖在**已经渲染好的页面**上，
  // 用户看到的就是「无法预览」。判据必须换成真正能证明失败的信号：iframe onError。
  // 超时只降级为一条非阻断的角标提示，绝不遮挡内容。
  // 参见 .claude/rules/predicate-and-wiring-discipline.md 形状 1（判据比它该管的范围窄）。
  useLayoutEffect(() => {
    // 在浏览器可能触发 load 前重置；同 key/src/srcDoc 的元数据更新不会重新遮住正文。
    setLoading(true);
    setErrored(false);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_HINT_MS);
    return () => clearTimeout(timer);
  }, [previewFrameKey, previewFrameSrc, previewFrameSrcDoc]);

  const handleOpenExternal = () => {
    // 历史快照也走鉴权阅读页，内联快照没有可外开的原始 URL。
    void siteWindow.open(originalSite.id, review.historical ? review.selected?.id : undefined);
  };

  const handleToggleCommentsEnabled = async () => {
    if (togglingComments) return;
    const next = !commentsEnabled;
    setTogglingComments(true);
    const res = await setSiteCommentsEnabled(site.id, next);
    if (res.success) {
      setCommentsEnabled(next);
      // 回传父组件，更新其持有的 site 快照（修复关闭再打开开关回退到旧值）
      onCommentsEnabledChange?.(site.id, next);
    }
    setTogglingComments(false);
  };

  const modal = (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--modal-overlay)] sm:p-4"
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="site-preview-dialog-title"
        tabIndex={-1}
        className="review-workbench review-b-surface relative isolate flex flex-col overflow-hidden md:rounded-3xl"
        data-theme={theme}
        data-review-layout={isMobile ? 'mobile' : 'desktop'}
        style={{ width: viewportMobile ? '100vw' : '90vw', height: viewportMobile ? '100dvh' : '90dvh', maxWidth: '1400px', boxShadow: 'var(--paper-lift-3)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="hosted-preview-toolbar review-reader-toolbar">
          <div className="review-reader-title">
            <div className="review-reader-identity">
              <h3 id="site-preview-dialog-title" className="review-reader-identity-line"><span>{site.title}</span></h3>
              {site.description && <span className="review-reader-source">{site.description}</span>}
            </div>
            {/* 关联紧跟标题：这篇有视频、关联了哪些文档和合集，是在说这篇文档本身，不和右侧的工具按钮挤在一起 */}
            <RelatedDocumentsBar siteId={originalSite.id} variant="toolbar" reviewReader collectionNavigation
              onNavigate={onNavigateRelated ? item => onNavigateRelated(item.id) : undefined} />
          </div>
          {!originalSite.wrappedAssetType && <ReviewVersionBar review={review} canUpload={canToggleComments} readerToolbar mobileMenu={isMobile} readerStage={iframeRef} inputRef={replaceInputRef} />}
          {isMobile && <ReviewReaderTabs discussion={showComments} count={commentCount} asking={rightPanel === 'ask'}
            documentId={documentPanelId} discussionId={discussionPanelId} onChange={setShowComments} />}
          <div className="review-reader-actions">
            {review.showVersionHistory && !isMobile && historyHint && !review.historical && <ReviewHistoryHint value={historyHint} onOpen={id => review.setVersionPreview({ id })} />}
            {siteSupportsAsk(originalSite.wrappedAssetType) && <AskHeaderButton on={askEnabled} active={rightPanel === 'ask'}
              canEnable={canToggleComments} disabled={review.historical}
              onOpen={() => { setAskEverOpened(true); setRightPanel(rightPanel === 'ask' ? 'none' : 'ask'); }}
              onEnable={async () => {
                const failure = await enableSiteAsk(site.id);
                if (!failure) { setAskEnabled(true); onAskEnabledChange?.(site.id, true); }
                return failure;
              }} />}
            {!isMobile && <ReviewToolbarControls review={review} canUpload={canToggleComments} onOpen={() => setShowComments(value => !value)}
              expanded={showComments} count={commentCount} showVersions={false} showBubbleToggle={!originalSite.wrappedAssetType} readerLayout />}
            <ShareMoreMenu adaptive>
              {textEdit.menu}
              {isMobile && !originalSite.wrappedAssetType && <ReviewMobileMenuItems review={review} />}
              {review.showVersionHistory && isMobile && historyHint && !review.historical && <ReviewHistoryHint menu value={historyHint} onOpen={id => review.setVersionPreview({ id })} />}
              {canToggleComments && !originalSite.wrappedAssetType && <ReviewUploadMenuItem review={review} inputRef={replaceInputRef} />}
              {canToggleComments && <button type="button" role="menuitem" className="share-topbar-btn" onClick={() => setShowAskConfig(true)}>
                <Settings2 size={16} />提问设置
              </button>}
              {canToggleComments && <button type="button" role="menuitem" className="share-topbar-btn" onClick={() => setShowSettings(true)}>
                <Settings2 size={16} />设置
              </button>}
              <button type="button" role="menuitem" className="share-topbar-btn" onClick={handleOpenExternal}
                disabled={siteWindow.opening || review.loading}>
                <ExternalLink size={16} />{siteWindow.opening ? '正在打开…' : '新窗口打开'}
              </button>
            </ShareMoreMenu>
            <button type="button" onClick={onClose} className="share-topbar-btn share-topbar-icon" title="关闭" aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Chromium 在嵌套滚动层仍可能把圆角外的点击交给 iframe，主体和弹窗共用同一圆角。 */}
        <div
          className="relative flex-1 min-h-0 flex overflow-hidden sm:[clip-path:inset(0_round_0_0_var(--radius-dialog)_var(--radius-dialog))]"
          style={{ flexDirection: isMobile ? 'column' : 'row' }}
        >
          {/* iframe 容器（底色用面板深色，避免站点白底加载瞬间在暗色后台里突兀闪白） */}
          <div id={documentPanelId} role={isMobile ? 'tabpanel' : undefined} aria-labelledby={isMobile ? `${documentPanelId}-tab` : undefined}
            aria-hidden={isMobile && !textEdit.editing && rightPanel !== 'none' ? true : undefined}
            className="review-document-stage flex-1 min-w-0 min-h-0 relative" style={{ background: 'var(--review-b-paper)' }}>
            {isInformationDelivery ? <section className="flex h-full flex-col items-start justify-center gap-4 p-6 sm:p-12">
              <h4 className="text-lg font-semibold">已归档成品</h4>
              {deliveryLink?.siteId !== originalSite.id ? <p role="status">正在读取归档入口</p>
                : deliveryLink.path ? <>
                  <p className="text-sm text-token-secondary">打开后可查看教程、可用媒体和原文依据。</p>
                  <a className="rounded-lg border border-token-default px-4 py-2 text-sm font-semibold hover-bg-soft"
                    href={deliveryLink.path}>打开已归档成品</a>
                </> : <p role="alert">归档入口已失效或暂时无法读取</p>}
            </section> : <>
            {/* loading 遮罩只在「还没到慢提示阈值」时盖住——超过阈值就让位给 iframe，
                因为此时页面大概率已经画出来了，只是 load 事件还没来。 */}
            {!managedCodeVideo && !review.publication && (historicalLoading || (loading && !slow)
              || (!review.historical && !managedCodeVideo && renderMode === 'waiting' && currentPreviewFetchable)) && (
              <div className="absolute inset-0 flex items-center justify-center bg-token-nested">
                <MapSectionLoader text="正在加载站点…" />
              </div>
            )}
            {/* 真失败（onError）才铺满遮罩 */}
            {!needsPlayerHtml && errored && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-token-nested gap-3">
                <FileWarning className="w-12 h-12 text-amber-400/70" />
                <p className="text-sm text-token-secondary">站点加载失败</p>
                <button
                  onClick={handleOpenExternal}
                  disabled={!previewSource.src}
                  title={previewSource.src ? '新窗口打开' : '该历史快照仅支持页内预览'}
                  className="px-4 py-2 rounded-lg button-primary text-sm"
                >
                  在新窗口打开
                </button>
              </div>
            )}
            {/* 加载慢：角标提示，不遮挡内容。措辞只说「较慢」，不谎报「失败」。 */}
            {!managedCodeVideo && loading && slow && !errored && (
              <div className="absolute left-3 bottom-3 z-10 flex items-center gap-2 rounded-lg border border-token-subtle bg-token-card px-3 py-1.5 text-[12px] text-token-secondary shadow-lg backdrop-blur-sm">
                <MapSpinner size={14} />
                <span>加载较慢，内容可能仍在陆续显示</span>
                <button onClick={handleOpenExternal} disabled={!previewSource.src} title={previewSource.src ? '新窗口打开' : '该历史快照仅支持页内预览'} className="text-blue-400 hover:text-blue-300">
                  新窗口打开
                </button>
              </div>
            )}
            <AnnotationModeBar annotations={annotations} onCancel={() => setRightPanel('comments')} />
            <HostedPdfDownloadStatus status={pdfDownload.status} />
            {needsPlayerHtml && currentHtmlSettled ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-token-nested" role="status">
                <p className="m-0 text-sm text-token-secondary">{previewError || '播放器未能加载，请重新打开。'}</p>
                <button type="button" className="rounded-lg border border-token-subtle px-4 py-2 text-sm" onClick={retryPreviewHtml}>重新打开</button>
              </div>
            ) : <PublishedPreviewFrame
              key={site.id}
              film={managedCodeVideo ? site : undefined}
              publicationUrl={review.publication?.siteUrl}
              pending={!managedCodeVideo && (renderUrl !== site.siteUrl || renderMode === 'waiting' || packageReader.pending)}
              ref={iframeRef}
              // waiting 与 direct 都已加载同一个原地址，结束等待不能重建文档、清空用户输入。
              frameKey={previewFrameKey}
              src={previewFrameSrc}
              srcDoc={previewFrameSrcDoc}
              className="w-full h-full"
              tabIndex={-1}
              onLoad={() => {
                pdfDownload.notifyFrame();
                if (previewFrameSrc || previewFrameSrcDoc) annotations.notifyFrame();
                // iframe 成功加载：清 loading 同时清 errored
                // 修复"超时已置 errored，但站点随后加载成功，错误遮罩却一直盖住"（Cursor medium）
                setLoading(false);
                setErrored(false);
                // 影片由封面把焦点交给内层播放器，不能再聚焦外层容器。
                if (!managedCodeVideo && rightPanel === 'none') focusPreviewFrame();
              }}
              onError={() => {
                setLoading(false);
                setErrored(true);
              }}
              // 直连 PDF 时不加 sandbox：文档是浏览器原生 PDF 阅读器接管的静态资源，不是用户上传的可执行 HTML，
              // 而 sandbox 会在部分 Chrome 版本里把内置阅读器一起屏蔽掉（"此页面已被 Chrome 屏蔽"）。
              // 跨域这一层隔离仍在（PDF 来自托管域名，拿不到 MAP 的同源能力）。
              sandbox={previewSource.usingNativePdfViewer
                ? undefined
                : `${useSrcDoc ? SRCDOC_PREVIEW_SANDBOX : directPreviewSandbox(previewSource.src)} allow-modals`}
              title={site.title}
            />}
            <AnnotationBubble annotations={annotations} onRewrite={textEdit.onRewrite} hidden={showComments || isMobile} />
            </>}
          </div>

          {/* 评论面板 */}
          {(
            <aside
              id={discussionPanelId} role={isMobile ? 'tabpanel' : undefined} aria-labelledby={isMobile ? `${discussionPanelId}-tab` : undefined}
              style={{ display: showComments ? 'flex' : 'none', position: sideBySide ? 'relative' : 'absolute',
                width: isMobile ? '100%' : reviewSidebar.width, ...(sideBySide ? {} : { top: 0, bottom: 0, right: 0, zIndex: 3 }) }}
              className="review-sidebar min-h-0 flex-col shrink-0"
            >
              {!isMobile && <ReviewSidebarResizeHandle {...reviewSidebar} />}
              <div
                className="flex-1 min-h-0 overflow-hidden"
                style={{ overscrollBehavior: 'contain' }}
              >
                {/* key 随开关变化，强制刷新评论区的 commentsEnabled 态；
                    onStateLoaded 用服务端权威值回填开关，消除"开关 ON 但面板显示已关闭"的 stale 偏差（Cursor medium） */}
                <CommentsSection
                  splitLayout
                  readerLayout
                  visible={showComments}
                  key={`${site.id}:${commentsEnabled}`}
                  mode="site"
                  siteId={site.id}
                  annotations={annotations}
                  review={originalSite.wrappedAssetType ? undefined : review}
                  onPickElement={sideBySide ? undefined : () => setRightPanel('none')}
                  onHistoryHint={setHistoryHint}
                  onClose={!isMobile ? () => setRightPanel('none') : undefined}
                  onLocateAnchor={isMobile ? focus => { setRightPanel('none'); requestAnimationFrame(focus); } : undefined}
                  headerActions={canToggleComments && <button type="button" role="switch" aria-label="允许访客评论" aria-checked={commentsEnabled}
                    onClick={handleToggleCommentsEnabled} disabled={togglingComments} className="review-permission-switch" title="允许访客评论与批注">
                    <span>允许评论</span><i aria-hidden="true" /></button>}
                  onStateLoaded={(serverEnabled) => {
                    if (serverEnabled !== commentsEnabled) {
                      setCommentsEnabled(serverEnabled);
                      onCommentsEnabledChange?.(site.id, serverEnabled);
                    }
                  }}
                />
              </div>
            </aside>
          )}

          {/* 提问面板：与评论共用右侧 aside 位置，互斥切换 */}
          {/* 与 AskWidget 同理：打开过就常驻挂载，切走只藏不卸。
              卸载会销毁 useAskStream 的对话与 sessionId，切到评论再切回来就是空的；
              流式输出中途切走还会让那次请求无人认领地跑完。 */}
          {askEverOpened && (
            <aside
              data-ask-visible={!textEdit.editing && rightPanel === 'ask' && !review.historical || undefined}
              className={isMobile ? 'absolute inset-0 z-20 flex min-h-0 w-full flex-col' : 'flex min-h-0 flex-col reader-ask-width sm:shrink-0'}
              style={{
                position: isMobile ? 'absolute' : 'relative', width: isMobile ? '100%' : askSidebar.width,
                background: 'var(--ask-edit-background, var(--dialog-surface))',
                display: !textEdit.editing && rightPanel === 'ask' && !review.historical ? 'flex' : 'none',
              }}
            >
              {!isMobile && <ReaderResizeHandle {...askSidebar} />}
              {!askEnabled && textEdit.edit ? <div className="micro-standalone">
                <MicroReplace key={site.id} {...textEdit.edit} onDismiss={() => setRightPanel('none')} />
              </div> : <AskPanelInline hidden={textEdit.editing || rightPanel !== 'ask' || review.historical} siteId={site.id} title={site.title}
                canEditSite={canToggleComments && !site.wrappedAssetType && !review.historical}
                edit={textEdit.edit} />}
            </aside>
          )}

        </div>
        {/* 改写期间提问侧栏会被隐藏，浮层必须在侧栏外、对话框内。 */}
        <div ref={setRewriteHost} className="contents" />
      </div>

      {showSettings && canToggleComments && <Suspense fallback={<MapSectionLoader text="正在打开设置…" />}>
        <SiteSettingsDialog siteId={site.id} siteTitle={site.title} onClose={() => setShowSettings(false)} onSaved={async () => {
          const result = await getSite(site.id);
          if (!result.success) throw new Error('设置已保存，页面刷新失败，请重试或重新打开网页。');
          setCommentsEnabled(result.data.commentsEnabled !== false);
          onSiteVersionChanged?.(result.data);
        }} />
      </Suspense>}
      {showAskConfig && (
        <AskConfigDrawer
          siteId={site.id}
          siteTitle={site.title}
          onClose={() => setShowAskConfig(false)}
          onSaved={(cfg) => {
            setAskEnabled(cfg.enabled);
            // 同步父组件持有的 site 快照 + 列表，避免关闭再开时退回旧值（与评论开关同一处理）
            onAskEnabledChange?.(site.id, cfg.enabled);
          }}
        />
      )}
    </div>
  );

  return createPortal(<RewritePortalHost.Provider value={rewriteHost}>{modal}</RewritePortalHost.Provider>, document.body);
}
