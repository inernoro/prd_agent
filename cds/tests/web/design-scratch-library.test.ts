import { describe, expect, it } from 'vitest';
import type { DesignScratchSummary } from '../../src/shared/design-scratch';
import { scratchHref, scratchInLibrary } from '../../web/src/pages/design-workspace/DesignScratchCard';

const by = { id: 'a', label: '设计智能体' };
const work = (id: string, extra: Partial<DesignScratchSummary> = {}): DesignScratchSummary => ({
  id, title: id, status: 'open', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z', author: by,
  revision: 1, versions: [], excerpt: '', commentCount: 0, ...extra,
});
const query = { search: '', status: '', system: '', module: '', group: '', tag: '', framework: '' };
const items = [
  work('branch-table', { title: '分支列表：表格', scope: { systemId: 'console', moduleId: 'branches' } }),
  work('release-dialog', { title: '发布确认弹窗', scope: { systemId: 'console', moduleId: 'release' } }),
  work('loose', { title: '通知中心随手记', excerpt: '还没想好铃铛放哪' }),
  work('archived', { status: 'archived', scope: { systemId: 'console', moduleId: 'branches' } }),
];
const ids = (rows: DesignScratchSummary[]) => rows.map(row => row.id);

describe('稿件库里的临时稿', () => {
  it('全部状态和「临时稿」筛选会带上临时稿，收起的不显示；正式稿的状态筛选不带', () => {
    expect(ids(scratchInLibrary(items, query))).toEqual(['branch-table', 'release-dialog', 'loose']);
    expect(ids(scratchInLibrary(items, { ...query, status: 'scratch' }))).toEqual(['branch-table', 'release-dialog', 'loose']);
    for (const status of ['attention', 'review', 'failed', 'draft', 'passed']) expect(scratchInLibrary(items, { ...query, status })).toEqual([]);
  });

  it('模块筛选与搜索同样管临时稿；标签、框架这类正式稿属性的筛选不带临时稿', () => {
    expect(ids(scratchInLibrary(items, { ...query, system: 'console', module: 'branches' }))).toEqual(['branch-table']);
    expect(ids(scratchInLibrary(items, { ...query, system: 'console' }))).toEqual(['branch-table', 'release-dialog']);
    expect(ids(scratchInLibrary(items, { ...query, search: '铃铛' }))).toEqual(['loose']);
    expect(scratchInLibrary(items, { ...query, tag: '评审' })).toEqual([]);
    expect(scratchInLibrary(items, { ...query, framework: 'FW-CDS-UI' })).toEqual([]);
  });

  it('临时稿地址只有项目和编号，可以直接发给别人', () => {
    expect(scratchHref('prd-agent', 'TMP-1A2B3C4D', 2)).toBe('/design?project=prd-agent&scratch=TMP-1A2B3C4D&v=2');
  });
});
