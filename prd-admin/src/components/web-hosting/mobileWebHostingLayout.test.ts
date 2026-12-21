import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const previewSource = readFileSync(path.resolve(__dirname, 'SitePreviewModal.tsx'), 'utf8');
const shareSource = readFileSync(path.resolve(__dirname, '../../pages/ShareViewPage.tsx'), 'utf8');
const reviewStyles = readFileSync(path.resolve(__dirname, '../../styles/hosted-review-workbench.css'), 'utf8');
const editPanelSource = readFileSync(path.resolve(__dirname, 'SiteEditPanel.tsx'), 'utf8')
  + readFileSync(path.resolve(__dirname, 'workbench/useSiteEditSession.ts'), 'utf8');
const uploadSource = readFileSync(new URL('./upload/UploadSiteDialog.tsx', import.meta.url), 'utf8');
const pageSource = readFileSync(path.resolve(__dirname, '../../pages/WebPagesPage.tsx'), 'utf8');
const cardSource = readFileSync(path.resolve(__dirname, 'SiteCard.tsx'), 'utf8');
const cardActionsSource = readFileSync(path.resolve(__dirname, 'SiteCardActions.tsx'), 'utf8');
const appShellSource = readFileSync(path.resolve(__dirname, '../../layouts/AppShell.tsx'), 'utf8');
const changelogBellSource = readFileSync(path.resolve(__dirname, '../changelog/ChangelogBell.tsx'), 'utf8');
const readerSource = readFileSync(new URL('../doc-browser/DocBrowser.tsx', import.meta.url), 'utf8');
const dialogSource = readFileSync(path.resolve(__dirname, '../ui/Dialog.tsx'), 'utf8');

describe('mobile web hosting layout', () => {
  it('手机卡片允许原生滑动，桌面保留拖放', () => {
    expect(cardSource).toContain('const canDrag = !phone && canDragSiteCard(c)');
    expect(cardSource).toContain("phone ? '' : 'touch-none'");
  });

  it('keeps preview and share headers on one line with or without contextual controls', () => {
    const toolbar = reviewStyles.match(/\[data-review-layout="mobile"\] \.review-reader-toolbar \{([^}]*)\}/)?.[1];
    expect(toolbar).toContain('display: flex');
    expect(toolbar).toContain('flex-wrap: nowrap');
    expect(toolbar).toContain('height: calc(48px + env(safe-area-inset-top, 0px))');
    const title = reviewStyles.match(/\.review-reader-identity-line > span \{([^}]*)\}/)?.[1];
    expect(title).toContain('white-space: nowrap');
    expect(title).toContain('text-overflow: ellipsis');
    expect(reviewStyles).not.toMatch(/\.review-reader-identity-line > span:first-child \{[^}]*(?:white-space: normal|line-clamp: 2)/);
    for (const source of [previewSource, shareSource]) {
      expect(source).toContain('<ReviewReaderTabs discussion={showComments}');
      expect(source).toContain('mobileMenu={isMobile}');
      expect(source).toContain('<ReviewMobileMenuItems review={review} />');
    }
  });

  it('keeps the replacement file input outside the collapsed status row', () => {
    const versionBar = readFileSync(new URL('./ReviewVersionBar.tsx', import.meta.url), 'utf8');
    expect(versionBar).toContain('type="file" accept=".html,.htm,.zip" className="sr-only" tabIndex={-1}');
    expect(versionBar).toMatch(/inputRef\) return canUpload \? <>\s*\{uploadInput\}\s*<div className="review-version-control" data-idle=/);
  });

  it('keeps preview actions together and tucks secondary actions into the menu on narrow screens', () => {
    expect(previewSource).toContain('review-reader-toolbar');
    expect(previewSource).toContain('review-reader-actions');
    expect(previewSource).toContain('<ShareMoreMenu adaptive>');
    expect(reviewStyles).toMatch(/\.review-reader-actions,\s*[^{}]*\.share-topbar-actions \{[^}]*flex-wrap: nowrap/);
  });

  it('gives every preview-header action at least a 44px touch target', () => {
    expect(previewSource).toContain('<ReviewToolbarControls');
    expect(reviewStyles).toMatch(/\.related-trigger\s*\{[^}]*min-width:\s*44px; min-height:\s*44px/);
    expect(reviewStyles).toMatch(/\.share-more-menu\[data-theme\] \.share-topbar-btn\s*\{ min-height:\s*44px/);
    // 2026-12-07：不允许在网页详情里修改网页，「帮我修改」只留在列表的更多菜单
    expect(previewSource).not.toContain('帮我修改');
    expect(previewSource).toContain('<AskHeaderButton');
  });

  it('keeps the functional page controls at least 44px on mobile', () => {
    expect(cardSource).toContain('max-sm:right-[-4px] max-sm:top-[-4px] max-sm:h-11 max-sm:w-11');
    expect(cardActionsSource).toContain('max-sm:h-11 max-sm:min-h-11');
    expect(cardActionsSource).toContain('max-sm:w-11 max-sm:min-w-11');
    expect(editPanelSource).not.toContain('aria-label="页面修改执行器"');
    expect(pageSource).toContain('className="min-h-11 w-full pl-9');
    expect(pageSource).toContain('className="h-11 px-3 rounded-lg');
    expect(appShellSource).toContain("gridTemplateColumns: '44px minmax(0, 1fr) 92px'");
    expect(appShellSource.match(/className="(?:relative )?h-11 w-11 shrink-0/g)?.length).toBeGreaterThanOrEqual(2);
    expect(changelogBellSource).toContain("compact ? 'h-11 w-11 shrink-0'");
  });

  it('stacks version titles above their actions instead of squeezing them on mobile', () => {
    expect(editPanelSource).toContain('flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between');
    expect(editPanelSource).toContain('w-full shrink-0 items-center gap-1 overflow-x-auto sm:w-auto');
  });

  it('uses one scroll owner for compose, progress, preview and history on mobile', () => {
    expect(editPanelSource).toContain('className="flex-1 min-h-0 overflow-y-auto"');
    expect(editPanelSource).toMatch(/ref=\{composeRef\}[\s\S]{0,220}className="scroll-mt-2/);
    expect(editPanelSource).not.toContain('ref={composeRef} className="shrink-0');
  });

  it('switches the mobile reader between full-width document and discussion panels', () => {
    expect(previewSource).toContain('relative flex-1 min-h-0 flex overflow-hidden');
    expect(previewSource).toContain('<ReviewReaderTabs');
    expect(previewSource).toContain("aria-hidden={isMobile && rightPanel !== 'none' ? true : undefined}");
    expect(previewSource).toContain("width: isMobile ? '100%' : reviewSidebar.width");
    expect(previewSource).toContain('!isMobile && <ReviewSidebarResizeHandle');
    const askStyles = readFileSync(path.resolve(__dirname, '../context-ask/contextAsk.css'), 'utf8');
    expect(previewSource).toContain("isMobile ? 'absolute inset-0 z-20 flex min-h-0 w-full flex-col'");
    expect(previewSource).toContain('reader-ask-width');
    expect(askStyles).toMatch(/\.reader-ask-width, \.reader-ask-room\s*\{[^}]*--reader-width: clamp\(380px, 30vw, 440px\)/);
    expect(previewSource).not.toContain('sm:w-[440px]');
    expect(previewSource).toContain("background: 'var(--ask-edit-background, var(--dialog-surface))'");
    expect(previewSource).not.toContain("background: 'var(--panel-solid, var(--bg-elevated))'");
  });

  it('keeps both mobile readers on one header line with the same visible ask action', () => {
    const askButton = readFileSync(new URL('./ask/AskHeaderButton.tsx', import.meta.url), 'utf8');
    const header = readerSource.split('className="mobile-reader-bar')[1]?.split('</header>')[0];
    expect(header).toContain('min-w-0 flex-1 truncate ');
    expect(header).toContain('{askAction}');
    expect(readerSource).toContain('reader-ask inline-grid h-11 min-w-11');
    expect(readerSource).toContain('<span>提问</span>');
    expect(askButton).toContain("aria-label={on ? '提问'");
  });

  it('reserves room below both articles only in mobile previews with a CDS control', () => {
    const globals = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8');
    expect(readerSource).toContain('mobile-reading-content');
    expect(globals).toMatch(/body:has\(> #cds-v13-widget\) \.mobile-reading-content,\s*body:has\(> #cds-v13-widget\) \.review-workbench\[data-review-layout="mobile"\] \.review-document-stage\s*\{[^}]*margin-block-end: calc\(58px \+ env\(safe-area-inset-bottom/);
    expect(globals).toMatch(/:has\(\.review-workbench\[role="dialog"\]\[data-review-layout="mobile"\]\) \.mobile-dock \{[^}]*visibility: hidden/);
  });

  it('only shows the article behind an empty mobile edit thread, keeping the composer opaque', () => {
    for (const source of [previewSource, shareSource]) expect(source).toContain('data-ask-visible=');
    expect(reviewStyles).toMatch(/\[data-review-layout="mobile"\]:has\(\[data-ask-visible\] \[data-edit-empty\]\)\s*\{[^}]*--ask-edit-background: transparent/);
    expect(reviewStyles).toMatch(/\[data-edit-empty\] \+ \.micro-edit\s*\{[^}]*background: var\(--dialog-surface\)/);
    expect(reviewStyles).toMatch(/\.review-document-stage\[aria-hidden="true"\]\s*\{[^}]*visibility: var\(--ask-paper-visibility, hidden\);[^}]*pointer-events: none/);
  });

  it('restores the original two-column mobile cards without shrinking menu touch targets', () => {
    expect(pageSource).toContain("isMobile ? 'repeat(2, minmax(0, 1fr))'");
    expect(pageSource).not.toContain("isMobile ? 'minmax(0, 1fr)'");
    expect(cardActionsSource).toContain('max-sm:w-11 max-sm:min-w-11');
    expect(cardActionsSource).toContain('max-sm:h-11 max-sm:min-h-11');
    expect(cardSource).toContain('[@media(hover:none)]:block');
    expect(cardSource).toContain("label: '帮我修改'");
    expect(cardSource).not.toContain('data-site-version-actions');
  });

  it('keeps generation directly discoverable on touch navigation without hiding upload', () => {
    expect(pageSource).toContain('<MobileFab onClick={openQuickCreation} icon={Sparkles} label="生成" tourId="webpages-mobile-generate" />');
    expect(pageSource).toContain('data-tour-id="webpages-mobile-upload"');
    expect(pageSource).toContain('aria-label="上传网页"');
    expect(pageSource).toContain('className="h-11 w-11 rounded-lg inline-flex items-center justify-center shrink-0"');
    expect(pageSource).not.toContain('aria-label="网页托管快捷操作"');
    expect(uploadSource).toContain('data-tour-id="webpages-knowledge-generate"');
    expect(uploadSource).toContain('onClick={onGenerate}');
    expect(dialogSource).toContain('zIndex: zIndex ?? 100');
  });

  it('exposes the preview surface as a labelled modal with keyboard focus containment', () => {
    expect(previewSource).toContain('role="dialog"');
    expect(previewSource).toContain('aria-modal="true"');
    expect(previewSource).toContain('aria-labelledby="site-preview-dialog-title"');
    expect(previewSource).toContain("e.key !== 'Tab'");
    expect(previewSource).toContain('previouslyFocused?.focus()');
  });
});

describe('网页卡片菜单在浅色下不透底', () => {
  it('浅色菜单底用实底，不用只有几个百分点不透明的输入框底色', () => {
    const toolbar = readFileSync(path.resolve(__dirname, 'web-hosting-toolbar.css'), 'utf8');
    const light = toolbar.match(/\[data-theme='light'\] \.surface-popover\.web-hosting-card-menu \{([^}]*)\}/)?.[1] ?? '';
    expect(light).toContain('background: var(--panel-solid)');
    expect(light).not.toContain('--bg-input');
  });
});
