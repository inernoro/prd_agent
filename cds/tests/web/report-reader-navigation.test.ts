/**
 * 阅读报告时的返回路径与头部主次。
 *
 * 原来打开报告不改网址：浏览器后退直接离开验收中心，刷新丢掉正在读的报告，面包屑的「验收中心」也点不动。
 * 真实路径由 scripts/reports-workflow-smoke.mjs 的 report-return-paths 在浏览器里验；这里守组件行为和接线。
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { Crumb } from '../../web/src/components/layout/AppShell';
import { ClassificationSummary } from '../../web/src/components/ReportClassification';
import type { AcceptanceReport } from '../../web/src/lib/api';

const { MemoryRouter } = createRequire(path.resolve('web/package.json'))('react-router-dom');
const page = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/ReportsPage.tsx'), 'utf8');
const crumb = (items: Parameters<typeof Crumb>[0]['items']) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Crumb, { items })));
const summary = (classification?: AcceptanceReport['classification']) => renderToStaticMarkup(createElement(MemoryRouter, null,
  createElement(ClassificationSummary, { report: { id: 'r', classification } as AcceptanceReport })));

describe('报告返回路径', () => {
  it('同页上级渲染成可点按钮，最后一级在阅读时也能点回去，没有动作的当前层不是按钮', () => {
    const reading = crumb([{ label: 'CDS', href: '/project-list' }, { label: '验收中心', onSelect: () => {} }, { label: '网页托管', onSelect: () => {} }]);
    expect(reading.match(/<button/g)).toHaveLength(2);
    const listing = crumb([{ label: 'CDS', href: '/project-list' }, { label: '验收中心' }]);
    expect(listing).not.toContain('<button');
    expect(listing).toContain('cds-crumb-active');
  });

  it('打开报告写进网址并与界面同一次提交，有来路才后退', () => {
    const open = page.slice(page.indexOf('const openReport ='), page.indexOf('const leaveReportUrl ='));
    expect(open).toContain('startTransition(() => setSelected(report))');
    expect(open).toContain('state: { reportFromList: true }');
    expect(page).toContain('if (openedFromList) navigate(-1);');
  });
});

describe('报告头部主次', () => {
  it('没填的分类不占位，填了哪项才显示哪项', () => {
    expect(summary()).toContain('未分类');
    for (const noise of ['系统待确认', '环境待确认', '类别：']) expect(summary()).not.toContain(noise);
    const filled = summary({ categories: [], primarySystem: 'map', relatedSystems: ['llmgw'], environments: ['production'] });
    expect(filled).toContain('MAP（关联 LLMGW）'); expect(filled).toContain('正式'); expect(filled).not.toContain('未分类');
  });

  it('对外公开和写入 PR 只剩图标后必须先确认', () => {
    for (const name of ['function ShareControl(', 'function PushToPrControl(']) {
      const body = page.slice(page.indexOf(name), page.indexOf('\n}\n', page.indexOf(name)));
      expect(body).toContain('<ConfirmAction'); expect(body).toContain('destructive={false}');
    }
  });
});
