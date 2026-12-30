/**
 * CDS 阶段二全站真实移动端改造回归守卫（对应标杆 BRD-F7D9AE 01/03/04/05/06/07 与 M-01~M-11）。
 * 锁定关键移动端防回归不变量，同时确保桌面端双栏/宽屏契约不被破坏。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel: string): string => readFileSync(path.join(WEB_SRC, rel), 'utf8');

describe('CDS 阶段二移动端真实页面改造不变量', () => {
  it('共享样式提供 .cds-hscroll-clean 隐藏窄屏横向滚动条噪音', () => {
    const css = read('styles/cds-borderless-surface.css');
    expect(css).toContain('.cds-hscroll-clean');
    expect(css).toContain('scrollbar-width: none');
  });

  it('MongoDB 工作台窄屏改分段切换（默认查询与结果），替换裸文本三角为 Lucide 箭头', () => {
    const drawer = read('components/BranchDetailDrawer.tsx');
    expect(drawer).toContain("useState<'console' | 'tree'>('console')");
    expect(drawer).toContain('aria-label="MongoDB 视图切换"');
    expect(drawer).not.toContain("{activeDatabase ? '▾' : '▸'}");
    expect(drawer).toContain('<ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />');
  });

  it('设计工作台窄屏默认收折关注/系统左轨，并将卡片网格收敛为单列图文卡', () => {
    const library = read('pages/design-workspace/DesignLibrary.tsx');
    expect(library).toContain('className="db-rail-section db-rail-collapsible" data-testid="rail-attention-section"');
    expect(library).toContain('className="db-rail-section db-rail-collapsible" data-testid="rail-systems-section"');
    expect(library).toContain('目录与动态');

    const css = read('pages/design-workspace/design-library-layout.css');
    const mobileBlock = css.slice(css.indexOf('@media (max-width: 639px)'));
    expect(mobileBlock).toContain('.dw-card-grid { grid-template-columns: minmax(0, 1fr);');
    expect(mobileBlock).toContain('flex-direction: row;');

    const v18Css = read('pages/design-workspace/design-v18.css');
    expect(v18Css).not.toContain('.dw-card-grid { grid-template-columns: repeat(2,');
  });

  it('发布中心窄屏单行可滑页签、索引告警可折叠、卡片列表仅首张待发环境用实心主按钮', () => {
    const nav = read('components/skeletons/ReleaseCenterSkeleton.tsx');
    expect(nav).toContain('cds-hscroll-clean');
    expect(nav).toContain('flex-nowrap');
    expect(nav).toContain('overflow-x-auto');

    const reminder = read('pages/release-center/PendingIndexReminder.tsx');
    expect(reminder).toContain('mobileExpanded');
    expect(reminder).toContain('aria-expanded={mobileExpanded}');

    const fleet = read('pages/release-center/FleetMatrix.tsx');
    expect(fleet).toContain('allowSolidPrimary={env.id === firstActionableId}');
  });

  it('性能页手机首屏改横向紧凑 Hero，报告中心隐藏横向滚动条并收敛行内菜单尺寸', () => {
    const perfCss = read('pages/perf/perf.css');
    const mobilePerf = perfCss.slice(perfCss.indexOf('@media (max-width: 767px)'));
    expect(mobilePerf).toContain('.sp-hero { grid-template-columns: 6.75rem minmax(0, 1fr);');

    const reports = read('pages/ReportsPage.tsx');
    expect(reports).toContain('cds-hscroll-clean flex min-w-0 items-center gap-1 max-lg:w-full');
    expect(reports).toContain('className="cds-touch-target h-8 w-8 text-muted-foreground');
  });

  it('项目页与分支页在窄屏收敛冗余视图切换，审查与规划与系统设置收敛窄屏对齐、骨架轮廓与防误触', () => {
    const branch = read('pages/BranchListPage.tsx');
    expect(branch).toContain('aria-label="即时过滤当前分支列表"');
    expect(branch).toContain('data-testid="mobile-branch-filter-toggle"');
    expect(branch).toContain('className="hidden h-8 shrink-0 items-center gap-0.5 rounded-md border-0 bg-[hsl(var(--surface-sunken))] p-0.5 text-xs sm:inline-flex"');

    const indexCss = read('index.css');
    const mobileProject = indexCss.slice(indexCss.indexOf('@media (max-width: 640px)'));
    expect(mobileProject).toContain('.cds-project-view-switch { display: none; }');

    const reviewPage = read('pages/CodeReviewsPage.tsx');
    expect(reviewPage).toContain('className="cr-page-header cr-list-header"');
    const reviewSkeleton = read('components/skeletons/CodeReviewsSkeleton.tsx');
    expect(reviewSkeleton).toContain('className="cr-page-header cr-list-header"');
    const reviewCss = read('pages/code-reviews/review-design.css');
    expect(reviewCss).toContain('.cr-page-header.cr-list-header > div:first-child');
    expect(reviewCss).not.toContain('.cr-stack > .cr-page-header > div:first-child');
    expect(reviewCss).toContain('.cr-page-actions .cr-skeleton-control, .cr-filters > .cr-end.cr-skeleton-control { height: 2.352941rem; }');

    const planCss = read('pages/engineering-planning/planning-workspace-layout.css');
    expect(planCss).toContain('margin-left: auto;');

    const settingsCss = read('pages/cds-settings/settings-directory.css');
    expect(settingsCss).toContain('.cds-settings-mobile-directory select');

    const maint = read('pages/cds-settings/tabs/MaintenanceTab.tsx');
    expect(maint).toContain('max-sm:flex-col max-sm:items-stretch max-sm:gap-3');
    expect(maint).toContain('cds-touch-target inline-flex min-h-8 items-center rounded-md');
  });
});
