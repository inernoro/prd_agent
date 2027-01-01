import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_SRC = path.resolve(__dirname, '../../web/src');
const read = (rel: string) => readFileSync(path.join(WEB_SRC, rel), 'utf8');

describe('4 个同类设计页大小窗口顶栏统一收口与 375 P0 防回归守卫', () => {
  it('正式设计稿预览页：面包屑去重「设计」、375 状态胶囊安全截断不冲框、960 保留复制提示词语义', () => {
    const pageTsx = read('pages/DesignWorkspacePage.tsx');
    expect(pageTsx).toContain("parent && parent.name !== '设计'");

    const controlCss = read('pages/design-workspace/design-control.css');
    expect(controlCss).toContain('max-width: 100%; overflow: hidden;');
    expect(controlCss).toContain('@media (max-width: 520px) { .dw-ctl .dw-ctl-live { display: none; } }');

    const v18Css = read('pages/design-workspace/design-v18.css');
    expect(v18Css).toContain("content: '提示词'");
    expect(v18Css).not.toContain('.dw-head--v18:has(.dw-ctl) .dw-draft-actions .dw-copy-build { width: 34px;');
  });

  it('正式稿大屏全屏（openLarge）：桌面安全内边距防压盖，375 禁止自动藏栏并确保首帧等比缩放入框零溢出', () => {
    const pageTsx = read('pages/DesignWorkspacePage.tsx');
    expect(pageTsx).toContain('window.innerWidth < 768');
    expect(pageTsx).toContain('(pointer: coarse)');

    const canvasTsx = read('pages/design-workspace/DesignCanvas.tsx');
    expect(canvasTsx).toContain('const fallbackScale =');
    expect(canvasTsx).toContain('(window.innerWidth - 32) / width');

    const designCss = read('pages/design-workspace/design.css');
    expect(designCss).toContain('padding: 6.875rem calc(0.75rem + var(--dw-panel)) 5.25rem 0.75rem;');
    expect(designCss).toMatch(/@media \(max-width: 767px\)[\s\S]*\.dw-stage\[data-idle\] > :is\(header, \.dw-canvas-tools, \.dw-strip\)[\s\S]*opacity: 1 !important;/);
    expect(designCss).toContain('.dw-stage .dw-fit {\n    overflow: auto;\n    scrollbar-width: none;');
    expect(designCss).toContain('flex-wrap: nowrap;');
  });

  it('设计框架详情页：统一标题行与右侧控件为 2rem 等高基线，消除 44px 橙砖与 375 页签横向溢出', () => {
    const fwTsx = read('pages/design-workspace/DesignFramework.tsx');
    expect(fwTsx).toContain('className="fw2-tabs dw-tabrow dw-tablinks" data-cds-scroll-fade="true"');

    const fwCss = read('pages/design-workspace/design-framework-v2.css');
    expect(fwCss).not.toContain('.fw2-head-title .fw-adopt-open { min-height: 44px; }');
    expect(fwCss).toContain('.fw2-head-title .fw-adopt-open {\n  height: 2rem;\n  min-height: 2rem;');
    expect(fwCss).toMatch(/\.fw2-shell \.fw2-title-switcher \{[\s\S]*height: 2rem;[\s\S]*min-height: 2rem;/);
    expect(fwCss).toMatch(/@media \(max-width: 767px\)[\s\S]*\.fw2-shell \.fw2-tabs \{[\s\S]*overflow-x: auto;[\s\S]*scrollbar-width: none;/);
  });

  it('全屏 5 画板框架工作台：桌面三段单行 3rem 顶栏 + 375 手机默认单板、单行顶栏与贴底 Bottom Sheet 零溢出', () => {
    const fwTsx = read('pages/design-workspace/DesignFramework.tsx');
    expect(fwTsx).toContain('data-testid="canvas-mobile-topbar"');
    expect(fwTsx).toContain('data-testid="canvas-mobile-sheet"');
    expect(fwTsx).toContain('data-testid="canvas-fw-switcher"');
    expect(fwTsx).toContain('data-testid="canvas-more-tools"');
    expect(fwTsx).toContain("window.innerWidth < 768 ? 'single' : 'board'");

    const fwCss = read('pages/design-workspace/design-framework-v2.css');
    expect(fwCss).toContain('grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);');
    expect(fwCss).toContain('.fw2-studio-bar--mobile');
    expect(fwCss).toContain('.fw2-mobile-sheet-overlay');
    expect(fwCss).toContain('.fw2-mobile-sheet');
    expect(fwCss).toContain('.fw2-studio-stage[data-mobile-single=\'true\']');
    expect(fwCss).toMatch(/\.fw2-more-popover\s*\{[\s\S]*z-index:\s*60;/);
  });

  it('设计草稿页：桌面右上角主按钮对称收敛为「演示 / 退出演示」（导出收进 ...），单击画框激活交互且不改写 scrolling 属性', () => {
    const boardTsx = read('pages/design-workspace/DesignBoardCanvas.tsx');
    const boardCss = read('pages/design-workspace/design-board.css');
    const sharedTs = readFileSync(path.resolve(__dirname, '../../src/shared/design-board.ts'), 'utf8');

    // Desktop Canvas & All-Artifacts topbar: Present is the sole primary CTA, Export lives inside '...' popover
    expect(boardTsx).toMatch(
      /data-testid="board-more-tools-popover"[\s\S]*?data-testid="board-open-export-btn"[\s\S]*?<\/details>\s*<button[\s\S]*?className="db-u-btn db-u-btn--primary"\s*data-testid="board-open-present-btn"/,
    );
    // Desktop Present topbar: primary exit CTA explicitly reads 「退出演示」
    expect(boardTsx).toMatch(
      /data-testid="present-exit-btn"[\s\S]*?<span>退出演示<\/span>/,
    );
    // '...' overflow menu stays mounted on all desktop widths so Export is always reachable
    expect(boardCss).toMatch(/\.db-topbar-more-menu\s*\{\s*position:\s*relative;\s*display:\s*inline-flex;\s*\}/);
    // Iframe keeps strict sandbox="allow-scripts" without mutating legacy scrolling attribute on interactive toggle
    expect(boardTsx).toContain('sandbox="allow-scripts"');
    expect(boardTsx).not.toContain("scrolling={interactive ? 'auto' : 'no'}");
    expect(sharedTs).toContain('scrollbar-width:none');
  });

  it('项目级零历史新会话工程化能力链路（AGENTS -> 规则 -> 框架 -> 技能）完整接线', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const agents = readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
    const craftRule = readFileSync(path.join(repoRoot, '.claude/rules/proactive-ui-craftsmanship.md'), 'utf8');
    const lensRule = readFileSync(path.join(repoRoot, '.claude/rules/miduo-review-lens.md'), 'utf8');
    const cdsRules = readFileSync(path.join(repoRoot, '.design/cds-public-v3/rules.md'), 'utf8');
    const contrastSkill = readFileSync(path.join(repoRoot, '.claude/skills/cds-contrast/SKILL.md'), 'utf8');

    expect(agents).toContain('.claude/rules/proactive-ui-craftsmanship.md');
    expect(craftRule).toContain('纯图标按钮 6 项硬白名单');
    expect(craftRule).toContain('375×812');
    expect(craftRule).toContain('960×720');
    expect(craftRule).toContain('.webm');
    expect(craftRule).toContain('修一处必扫同类');
    expect(lensRule).toContain('动效录屏自验');
    expect(lensRule).toContain('修一扫同类免提醒');
    expect(cdsRules).toContain('### R-16');
    expect(cdsRules).toContain('### R-17');
    expect(cdsRules).toContain('### R-18');
    expect(contrastSkill).toContain('四视口全检');
    // 盲测断点 1 & 二阶断点守卫：既有页面改版评审首轮默认直出线上 CDS BRD-* 可视化对照，独立 worktree 复用原授权主工作区发稿不降级本地 HTML
    expect(craftRule).toContain('UI 改版评审默认首轮直出线上可视化对照');
    expect(craftRule).toContain('跳过对照直接改码');
    expect(craftRule).toContain('missing_workspace_credential');
    expect(contrastSkill).toContain('既有页面全面体检与改版拍板（默认直出）');
    expect(contrastSkill).toContain('跳过对照直接改码');
    expect(contrastSkill).toContain('missing_workspace_credential');
    expect(contrastSkill).toContain('严禁偷懒降级为本地离线');
    expect(contrastSkill).toContain('--workspace-credential design draft list');
    expect(contrastSkill).toContain('绝对路径');
    expect(contrastSkill).toContain('.cds/active-draft.json');
    expect(contrastSkill).toContain('实例级环境凭据');
    expect(contrastSkill).toContain('严禁在含凭据的工作目录里执行');
    expect(contrastSkill).toContain('design board list / create / put-frame');
    expect(contrastSkill).toContain('cdscli update');

    // 凋零计划（生生不息）与 /game-over 协同及冷启动/安全回收边界守卫
    const sunsetRule = readFileSync(path.join(repoRoot, '.claude/rules/sunset-and-continuity.md'), 'utf8');
    const sunsetSkill = readFileSync(path.join(repoRoot, '.claude/skills/sunset-plan/SKILL.md'), 'utf8');
    const gameOverSkill = readFileSync(path.join(repoRoot, '.claude/skills/game-over/SKILL.md'), 'utf8');
    expect(agents).toContain('.claude/rules/sunset-and-continuity.md');
    expect(agents).toContain('.claude/skills/sunset-plan/SKILL.md');
    expect(sunsetRule).toContain('允许一切过程归零，但不让每一次成长归零');
    expect(sunsetRule).toContain('--remember-reader');
    expect(sunsetRule).toContain('missing_workspace_credential');
    expect(sunsetRule).toContain('严禁在含凭据的工作目录里执行');
    expect(sunsetRule).toContain('HUB_WINDOW_REQUIRED');
    expect(sunsetRule).toContain('SUPERVISING');
    expect(sunsetSkill).toContain('name: sunset-plan');
    expect(sunsetSkill).toContain('万物皆有生命周期');
    expect(sunsetSkill).toContain('价值与载体分离');
    expect(sunsetSkill).toContain('让经验成为能力');
    expect(sunsetSkill).toContain('主动凋零，持续更新');
    expect(sunsetSkill).toContain('越用越轻，越用越强');
    expect(sunsetSkill).toContain('半年以后，这个东西还有存在的必要吗？');
    expect(sunsetSkill).toContain('绝不仅凭时间或低频自动删除');
    expect(gameOverSkill).toContain('sunset-plan');
  });
});
