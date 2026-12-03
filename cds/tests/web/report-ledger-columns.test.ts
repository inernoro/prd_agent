/**
 * 清单列宽与边界的守卫。
 *
 * 2026-09-15 用户圈出来的问题：标题列吃掉全部富余，中间空一大块。那时的解法是表格定宽；
 * 2026-12-03 清单改为「同一张清单的两种宽度」，不再是表格，列宽写在 REPORTS_LEDGER.row 里，正文与骨架共用。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPORTS_LEDGER } from '../../web/src/components/skeletons/ReportsSkeleton';

const read = (file: string): string => readFileSync(resolve(__dirname, '../..', 'web/src', file), 'utf8');
const page = read('pages/ReportsPage.tsx'), skeleton = read('components/skeletons/ReportsSkeleton.tsx');
const columns = (compact: boolean): string[] => REPORTS_LEDGER.row(compact).match(/lg:grid-cols-\[([^\]]+)\]/)![1].split('_');

describe('两种宽度各有明确的列', () => {
  it('整页七列：只有标题吃富余，其余列都有上限', () => {
    const wide = columns(false);
    expect(wide).toHaveLength(7);
    expect(wide.filter((width) => width === 'minmax(0,1fr)')).toEqual(['minmax(0,1fr)']);
    expect(wide[1]).toBe('minmax(0,1fr)');
  });
  it('收窄后只剩图标、标题和操作', () => {
    expect(columns(true)).toHaveLength(3);
  });
  it('正文与骨架用同一份布局，等待与就绪之间不跳', () => {
    for (const source of [page, skeleton]) expect(source).toContain('REPORTS_LEDGER.row(');
  });
});

describe('没有多余的边界', () => {
  it('行、工具栏和外壳都不画线、不画框、不垫底色条', () => {
    for (const layout of [REPORTS_LEDGER.shell, REPORTS_LEDGER.heading(false), REPORTS_LEDGER.heading(true), REPORTS_LEDGER.row(false), REPORTS_LEDGER.row(true)]) {
      expect(layout).not.toMatch(/(^|\s|:)border(-|\s|$)|rounded|surface-sunken/);
    }
  });
  it('清单贴边铺满，概况与巡检仍是普通页面', () => {
    expect(page).toContain("const ledgerShell = centerView === 'reports' && !showOverview;");
    expect(page).toContain("ledgerShell ? 'cds-workspace--fill cds-workspace--bleed'");
  });
});

describe('只有一张清单', () => {
  it('清单没到时不渲染空分栏，加载占位不会被压成半屏', () => {
    // 2026-12-03 线上构建被 loading-continuity 拦下：空分栏占掉一半高度，占位到正文跳了 446px。
    expect(page).toContain("{state.status === 'ok' || selected ? <ReportSplitPane");
  });
  it('打开报告不换组件：目录、抽屉和整页清单是同一个实例', () => {
    expect(page.match(/<ReportsHome\b/g)).toHaveLength(1);
    expect(page).not.toContain('function ReportList(');
  });
});
