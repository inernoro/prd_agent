import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd(), '..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('CDS Wave 5 borderless surface, tight canvas edge-fit, and 375px mobile CTA guards', () => {
  it('tightens .cds-main edge margins and eliminates .dw-library-bar double top-padding dead void', () => {
    const indexCss = readRepo('cds/web/src/index.css');
    const libCss = readRepo('cds/web/src/pages/design-workspace/design-library-layout.css');

    expect(indexCss).toContain('--cds-main-px: 1.125rem');
    expect(indexCss).toContain('--cds-main-pt: 0.75rem');
    expect(indexCss).toMatch(/@media \(min-width: 1536px\)[\s\S]{0,120}--cds-main-px: 1\.375rem/);
    expect(indexCss).toMatch(/@media \(max-width: 767px\)[\s\S]{0,160}--cds-main-px: 0\.75rem/);
    expect(indexCss).toContain('.cds-borderless-main');
    expect(indexCss).toMatch(/\.cds-settings-rail\s*\{[\s\S]{0,200}border-right:\s*0/);

    expect(libCss).toContain('.cds-main:has(.dw-library-bar) { --cds-main-pt: 0px; }');
    const barRule = libCss.slice(libCss.indexOf('.dw-library-bar {'), libCss.indexOf('}', libCss.indexOf('.dw-library-bar {')));
    expect(barRule).toContain('top: 0;');
    expect(barRule).toContain('margin-block-start: 0;');
    expect(barRule).toContain('padding-block: 0.5rem 0.45rem');
    expect(barRule).not.toContain('calc(-1 * var(--cds-main-pt');
    expect(barRule).not.toContain('calc(var(--cds-main-pt)');
  });

  it('preserves primary mobile CTA via TopBar.mobilePrimary on Task Schedule and Reports pages', () => {
    const appShell = readRepo('cds/web/src/components/layout/AppShell.tsx');
    const tasks = readRepo('cds/web/src/pages/TaskSchedulePage.tsx');
    const reports = readRepo('cds/web/src/pages/ReportsPage.tsx');

    expect(appShell).toContain('mobilePrimary?: ReactNode');
    expect(appShell).toContain('cds-topbar-mobile-primary');
    expect(tasks).toContain('mobilePrimary={(');
    expect(reports).toContain('mobilePrimary={centerView === \'reports\' ? (');
  });

  it('applies Wave 5 borderless upgrades across Branches, Task Center, Reports, and System Settings without breaking core workflows', () => {
    const branches = readRepo('cds/web/src/pages/BranchListPage.tsx');
    const drawer = readRepo('cds/web/src/components/BranchDetailDrawer.tsx');
    const overviewPanel = readRepo('cds/web/src/components/branch/OverviewPanel.tsx');
    const taskSkeleton = readRepo('cds/web/src/components/skeletons/TaskScheduleSkeleton.tsx');
    const taskTable = readRepo('cds/web/src/pages/task-center/TaskTable.tsx');
    const runTable = readRepo('cds/web/src/pages/task-center/RunTable.tsx');
    const platformTasks = readRepo('cds/web/src/pages/task-center/PlatformTasks.tsx');
    const reports = readRepo('cds/web/src/pages/ReportsPage.tsx');
    const settingsPage = readRepo('cds/web/src/pages/CdsSettingsPage.tsx');
    const maintenance = readRepo('cds/web/src/pages/cds-settings/tabs/MaintenanceTab.tsx');
    const overviewTab = readRepo('cds/web/src/pages/cds-settings/tabs/OverviewTab.tsx');
    const disclosure = readRepo('cds/web/src/components/ui/disclosure-panel.tsx');

    // Branches + Drawer
    expect(branches).toContain('<Workspace fluid className="cds-borderless-main">');
    expect(branches).toContain('过滤名称 / 作者 / SHA / #PR');
    expect(branches).toContain("<span className={masterRailOpen ? 'hidden' : 'sm:hidden'}>批量</span>");
    expect(branches).toContain('cds-phase-bar');
    expect(drawer).not.toMatch(/cds-branch-detail-header[^"]*border-b/);
    expect(overviewPanel).toContain('正在读取扩展子域...');
    expect(overviewPanel).toContain('cds-bl-card');

    // Task Center
    expect(taskSkeleton).toContain('trailing?: ReactNode');
    expect(taskSkeleton).not.toMatch(/aria-label="任务中心分区"[^"]*border-b/);
    expect(taskTable).toContain("export const TASK_CARD = 'cds-bl-card min-w-0 overflow-hidden'");
    expect(taskTable).toContain("export const TASK_LINE = ''");
    expect(runTable).toContain('查看日志');
    expect(runTable).not.toContain('variant="outline" size="sm" aria-expanded={open}');
    expect(platformTasks).toContain('space-y-1');
    expect(platformTasks).toContain('rounded-lg px-2.5 py-2.5');
    expect(platformTasks).not.toContain('TASK_LINE');

    // Reports & Acceptance
    expect(reports).toContain('max-lg:flex-nowrap max-lg:overflow-x-auto');
    expect(reports).toContain('bg-warn-soft/75');
    expect(reports).toContain('ring-1 ring-primary/45');

    // System Settings
    expect(settingsPage).toContain("onOpenHistory={() => setActiveTab('update-history')}");
    expect(maintenance).toContain('查看自更新历史');
    expect(maintenance).not.toContain('下方有最近');
    expect(maintenance).toContain('line-clamp-2 break-words sm:line-clamp-none sm:truncate');
    expect(overviewTab).toContain('rounded-lg bg-ok-soft/75');
    expect(disclosure).toContain("variant = 'bordered'");
    expect(disclosure).toContain('cds-bl-card overflow-hidden');
    expect(settingsPage).toContain('<DisclosurePanel variant="borderless"');
    expect(maintenance).toContain('variant="borderless"');
  });

  it('syncs tight edge-breathing margins, borderless primitives, and mobilePrimary into CDS Design Spec and FW-CDS-UI templates', () => {
    const rules = readRepo('.design/cds-public-v3/rules.md');
    const charter = readRepo('.design/cds-public-v3/charter.json');
    const components = readRepo('.design/cds-public-v3/components.md');
    const profileCore = readRepo('cds/src/shared/builtin-framework-profiles-core.ts');
    const templateSvc = readRepo('cds/src/services/design-framework-template.ts');

    expect(rules).toContain('--cds-main-px: 1.125rem');
    expect(rules).toContain('TopBar.mobilePrimary');
    expect(charter).toContain('cds/web/src/styles/cds-borderless-surface.css');
    expect(components).toContain('TopBar.mobilePrimary');
    expect(profileCore).toContain('TopBar.mobilePrimary');
    expect(profileCore).toContain('--cds-main-px: 1.125rem');
    expect(templateSvc).toContain('padding: 0.75rem 1.125rem 2rem;');
    expect(templateSvc).toContain('.cds-bl-card {');
  });
});
