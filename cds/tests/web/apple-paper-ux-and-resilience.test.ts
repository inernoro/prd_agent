import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const readFromCds = (relPath: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
const readFromRepo = (relPath: string) =>
  fs.readFileSync(path.resolve(process.cwd(), '..', relPath), 'utf8');

describe('CDS Apple 物理纸张悬浮、导航历史确定性、壳层自愈与画布交互契约（R-19 ~ R-22）', () => {
  it('R-22 演示模式 iframe 按帧 ID 绑定 key，进出演示走 replace，左上角返回确定直达列表页', () => {
    const canvas = readFromCds('web/src/pages/design-workspace/DesignBoardCanvas.tsx');
    const workspace = readFromCds('web/src/pages/DesignWorkspacePage.tsx');

    // Present iframe must key by frame.id so changing srcDoc never injects zombie browser history entries
    expect(canvas).toContain('<MemoBoardFrameIframe key={currentPresentFrame.id} frame={currentPresentFrame} interactive />');

    // Top-left Back always navigates deterministically to libraryPath and preserves return-card highlight
    expect(workspace).toContain('setLastReturnedSurfaceCard(`board:${boardId}`)');
    expect(workspace).toContain('rawNavigate(libraryPath)');

    // Entering/exiting Present uses replace=true instead of stacking Canvas -> Present -> Canvas loops
    const toggleMatches = workspace.match(/onTogglePresent=\{\(nextPresent, frameCode, nextSheetId, opts\) =>[\s\S]{0,650}?\}, true\)/g) ?? [];
    expect(toggleMatches.length).toBeGreaterThanOrEqual(3);
  });

  it('R-22 ShellChrome 对 /api/auth/status 瞬态故障执行退避重试与回焦/切页自愈，对 401/403 严格 fail-closed', () => {
    const shell = readFromCds('web/src/components/layout/AppShell.tsx');

    expect(shell).toContain("if (res.status === 401 || res.status === 403)");
    expect(shell).toContain("clearRailContour()");
    expect(shell).toContain("kind: 'transient' as const");
    expect(shell).toContain('authNeedsRecovery');
    expect(shell).toContain("window.addEventListener('online', recover)");
    expect(shell).toContain("window.addEventListener('focus', recover)");
    expect(shell).toContain("document.addEventListener('visibilitychange', recover)");
  });

  it('R-22 小地图具备实时视口指示框、统一坐标反算拖拽与比例保护；画布移动/缩放/排布支持 Ctrl+Z 撤销栈', () => {
    const canvas = readFromCds('web/src/pages/design-workspace/DesignBoardCanvas.tsx');
    const css = readFromCds('web/src/pages/design-workspace/design-board.css');

    // Live viewport indicator + pointer drag navigation
    expect(canvas).toContain('data-testid="board-minimap-viewport"');
    expect(canvas).toContain('syncMinimapViewportDom(nextX, nextY, clampedZ)');
    expect(canvas).toContain('onPointerDown={event => {');
    expect(canvas).toContain('onPointerMove={event => {');
    expect(canvas).toContain('const wx = (svgX - m.ox) / m.scale');
    expect(canvas).not.toContain('Math.max(8, f.width * scale)');

    // Geometry undo/redo stack + Ctrl+Z + floating Undo HUD + dock button + restorable viewport sizing
    expect(canvas).toContain('pushGeometryUndo');
    expect(canvas).toContain('handleUndoGeometry');
    expect(canvas).toContain('handleRedoGeometry');
    expect(canvas).toContain('buildViewportWidthPresets');
    expect(canvas).toContain('restoreFrameInitialSize');
    expect(canvas).toContain('frame-reset-size-btn-');
    expect(canvas).toContain('edit-modal-reset-size-btn');
    expect(canvas).toContain("event.code === 'KeyZ'");
    expect(canvas).toContain('target?.isContentEditable');
    expect(canvas).toContain('defaultLayout: snap.defaultLayout ?? snap.layoutMode');
    expect(canvas).toContain('restoredBoard.deviceHint = snap.deviceHint');
    expect(canvas).toContain('manualPos: Boolean(prev.manualPos)');
    expect(canvas).toContain('if (dragStateRef.current !== null || draggingFrame) return');
    expect(canvas).toContain('geometryHistoryRef');
    expect(canvas).toContain('geometryHistoryResetSeq');
    expect(canvas).toContain('hasBoardGeometryChange');
    expect(canvas).toContain('commitGeometryBoardUpdate');
    const workspace = readFromCds('web/src/pages/DesignWorkspacePage.tsx');
    expect(workspace).toContain('boardGeometryHistoryRef');
    expect(workspace).toContain('clearBoardGeometryHistory');
    expect(workspace).toContain('let cancelled = false');
    expect(canvas).toContain('savePreferredBoardLayout(snap.preferredLayout)');
    expect(canvas).toContain('evaluateBoardCameraVisibility');
    expect(canvas).toContain('data-testid="board-undo-toast"');
    expect(canvas).toContain('data-testid="board-dock-undo-btn"');
    expect(css).toContain('.db-minimap-viewport');
    expect(css).toContain('.db-undo-toast');
  });

  it('R-19 & R-20 浅色暖棉卡纸悬浮 + 深色 Apple HIG 四支柱（无四边发白）+ 数字序号去 Slug + 无框焦点弹窗', () => {
    const canvas = readFromCds('web/src/pages/design-workspace/DesignBoardCanvas.tsx');
    const allArtifacts = readFromCds('web/src/pages/design-workspace/BoardAllArtifactsView.tsx');
    const workspace = readFromCds('web/src/pages/DesignWorkspacePage.tsx');
    const css = readFromCds('web/src/pages/design-workspace/design-board.css');

    // Apple dual-theme physical paper elevation tokens
    expect(css).toContain('--db-canvas-bg: #eae6dc');
    expect(css).toContain('--db-canvas-bg: #151513');
    expect(css).toContain('--db-card-bg: #23221f');
    expect(css).toContain('--db-card-elev: #2c2a26');
    expect(css).toContain('--db-paper-grain:');
    expect(css).toContain('--db-frame-selected-shadow:');
    expect(css).toContain('inset 0 1px 0 rgba(255, 250, 242, 0.15)');

    // Human-first numeric index instead of raw slug, zero-shift selection (no db-frame-dot), icon-first inline toolbar
    expect(canvas).toContain('data-frame-code={frame.code}');
    expect(canvas).toContain('{frameOrderLabel}');
    expect(canvas).not.toContain('className="db-frame-dot"');
    expect(canvas).toContain('data-narrow-frame={isNarrowFrame');
    expect(canvas).toContain('db-frame-mini-btn--icon');
    expect(css).not.toContain('.db-frame-dot');
    expect(canvas).not.toContain('cdscli design draft sheet-list');
    expect(allArtifacts).toContain('className="db-all-frame-index"');
    expect(allArtifacts).toContain('sheet.frames.findIndex(sf => sf.id === frame.id)');
    expect(allArtifacts).not.toContain('<code>{frame.code}</code>');

    // Borderless focal-first modals for Sheet Manager, New Draft, and Publish Design
    expect(canvas).toContain('db-modal-paper');
    expect(canvas).toContain('db-dropzone--hero');
    expect(workspace).toContain('db-modal-paper');
    expect(workspace).toContain('db-dropzone--hero');
  });

  it('R-21 设计首页左侧筛选栏尺度与圆润度协同（232px / 36px 行高 / 14px 字号 / 16px 图标 / 11px 圆角）', () => {
    const layoutCss = readFromCds('web/src/pages/design-workspace/design-library-layout.css');
    const boardCss = readFromCds('web/src/pages/design-workspace/design-board.css');
    const library = readFromCds('web/src/pages/design-workspace/DesignLibrary.tsx');

    expect(layoutCss).toContain('grid-template-columns: 232px minmax(0, 1fr)');
    expect(layoutCss).toContain('column-gap: 24px');
    expect(boardCss).toContain('min-height: 2.55rem;');
    expect(boardCss).toContain('border-radius: 0.75rem;');
    expect(boardCss).toContain('font-size: 0.9375rem;');
    expect(library).toContain('<Bell size={16} className="db-rail-icon" />');
    expect(library).toContain('<Folder size={16} className="db-rail-icon" />');
  });

  it('R-19..R-22 已收敛进权威设计规范、无横线规则、工艺基准与 FW-CDS-UI 框架画像', () => {
    const rules = readFromRepo('.design/cds-public-v3/rules.md');
    const borderless = readFromCds('.claude/rules/borderless-surface.md');
    const craftsmanship = readFromRepo('.claude/rules/proactive-ui-craftsmanship.md');
    const framework = readFromCds('src/shared/builtin-framework-profiles-core.ts');

    for (const id of ['### R-19', '### R-20', '### R-21', '### R-22']) {
      expect(rules).toContain(id);
    }
    expect(borderless).toContain('R-19 ~ R-22');
    expect(craftsmanship).toContain('R-01..R-22');
    expect(framework).toContain("pin: '07'");
    expect(framework).toContain('R-01..R-22');
  });
});
