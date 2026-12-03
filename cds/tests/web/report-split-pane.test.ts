/**
 * 报告目录与正文之间的拖拽分栏。
 *
 * 原来的拖拽区只有 4px 宽、透明、贴在目录内侧，用户看着两栏之间的空隙以为不能拖。
 * 而且拖动监听挂在 window 上，指针一进正文的沙箱 iframe 就收不到事件，往右拖会中途断掉。
 * 真实拖拽由 scripts/reports-workflow-smoke.mjs 的 report-split-drag 在浏览器里验；这里守宽度换算与接线。
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { REPORT_NAV_WIDTH, ReportSplitPane, clampReportNavWidth } from '../../web/src/components/reports/ReportSplitPane';

const page = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/ReportsPage.tsx'), 'utf8');

describe('报告目录宽度', () => {
  it('夹在上下限之间，窄窗口里给正文留出位置，坏值回到默认', () => {
    expect(clampReportNavWidth(5)).toBe(REPORT_NAV_WIDTH.min);
    expect(clampReportNavWidth(500)).toBe(REPORT_NAV_WIDTH.max);
    expect(clampReportNavWidth(40, 60)).toBe(34);
    expect(clampReportNavWidth(40, 10), '容器再窄也不低于下限').toBe(REPORT_NAV_WIDTH.min);
    expect(clampReportNavWidth(Number('abc'))).toBe(REPORT_NAV_WIDTH.initial);
  });

  it('有目录才有分隔条，且能被键盘与读屏识别', () => {
    const html = renderToStaticMarkup(createElement(ReportSplitPane, { list: createElement('aside'), children: createElement('main') }));
    expect(html).toContain('role="separator"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-valuenow="26"');
    expect(renderToStaticMarkup(createElement(ReportSplitPane, { list: null, children: createElement('main') }))).not.toContain('separator');
    expect(renderToStaticMarkup(createElement(ReportSplitPane, { reading: false, list: createElement('aside'), children: null })), '没在读报告就没有可拖的线').not.toContain('separator');
  });

  it('报告页真的用上了分栏，搜索没有命中时目录仍在', () => {
    expect(page).toContain("list={state.status === 'ok' && (!selected || allReports.length > 0) ?");
    expect(page).toContain('lg:w-[var(--report-nav-width)]');
  });
});
