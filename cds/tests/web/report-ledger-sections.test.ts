/**
 * 验收中心首页的分区与筛选。
 *
 * 用户拒收时的现场：监控自动写的告警没有结论却排在最前，把验收报告挤出首屏；清单上方还叠着一整行切换；
 * 筛选散成「分类筛选」「筛选」「项目」和九个类型页签四处；概况页底下又重复一遍同样的清单。
 * 真实操作由 scripts/reports-workflow-smoke.mjs 的 ledger-sections 在浏览器里验；这里守接线。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { classificationLabels } from '../../web/src/components/ReportClassification';

const page = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/ReportsPage.tsx'), 'utf8');

describe('验收报告与监控告警分开', () => {
  it('清单、项目计数与阅读目录都从同一份分区结果出发', () => {
    expect(page).toContain('allReports.filter((r) => Boolean(r.monitorEvent) === eventsSection)');
    const filtered = page.slice(page.indexOf('const projectFilteredReports ='), page.indexOf('}, [sectionReports, activeProjectFilter]);'));
    expect(filtered).not.toContain('allReports');
  });

  it('监控目标的深链直接落在告警里', () => {
    expect(page).toContain("searchParams.get('view') === 'events' || Boolean(monitorTarget)");
  });
});

describe('一个筛选入口，一份清单', () => {
  it('清单上方不再有任何一行：概况和巡检在顶栏，告警是页签末尾一格', () => {
    expect(page).not.toContain('验收中心分区');
    const topbar = page.slice(page.indexOf('<PaletteHint />'), page.indexOf('<Workspace fluid'));
    for (const entry of ["setSection('overview')", "changeCenterView('templates')"]) expect(topbar).toContain(entry);
    expect(page).toContain("onClick={() => onSectionChange('events')}");
  });

  it('概况页不再重复清单', () => {
    expect(page).toContain('{showOverview ? null : <section id="reports-ledger"');
  });

  it('类型、范围、分类都在同一张面板里，生效的条件能逐个去掉', () => {
    expect(page.match(/<LedgerFilterPanel\b/g)).toHaveLength(1);
    expect(page).not.toContain('<summary className="cursor-pointer text-sm">分类筛选');
    expect(classificationLabels({ categories: ['result'], systems: ['map'], environments: ['production'] }).map((item) => item.label))
      .toEqual(['类别：功能结果', '系统：MAP', '环境：正式']);
  });
});
