import { describe, expect, it } from 'vitest';
import type { DesignScratchList, DesignScratchSummary } from '../../src/shared/design-scratch';
import { groupScratchWorks, presentFallbackNotice } from '../../web/src/pages/design-workspace/DesignScratchPresent';

const by = { id: 'a', label: '设计智能体' };
const work = (id: string, extra: Partial<DesignScratchSummary> = {}): DesignScratchSummary => ({
  id, title: id, status: 'open', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z', author: by,
  revision: 1, versions: [], excerpt: '', commentCount: 0, ...extra,
});

describe('作品展示的链接回退', () => {
  const shown = { id: 'TMP-0000BBBB', title: '首页方向' };
  const versions = [{ number: 1 }, { number: 2 }];
  it('链接点名的作品或稿件不在时写明现在放的是哪一份，不悄悄换', () => {
    expect(presentFallbackNotice({ itemId: 'TMP-0000AAAA', shown, versions })).toContain('TMP-0000AAAA');
    expect(presentFallbackNotice({ itemId: 'TMP-0000AAAA', shown, versions })).toContain('「首页方向」');
    expect(presentFallbackNotice({ itemId: shown.id, versionNumber: 7, shown, versions })).toBe('「首页方向」没有第 7 稿，现在放的是最新的第 2 稿。');
  });
  it('没点名、点名命中、或稿件还在加载时不提示', () => {
    expect(presentFallbackNotice({ shown, versions })).toBeUndefined();
    expect(presentFallbackNotice({ itemId: shown.id, versionNumber: 2, shown, versions })).toBeUndefined();
    expect(presentFallbackNotice({ itemId: shown.id, versionNumber: 7, shown })).toBeUndefined();
    expect(presentFallbackNotice({ itemId: 'TMP-0000AAAA' })).toBeUndefined();
  });
});

describe('作品展示的分组', () => {
  it('按项目登记的系统和模块顺序分组，没归属和归到已删除模块的放最后；收起的、还没有稿件的不展示', () => {
    const v = [{ number: 1, at: '2026-12-10T00:00:00.000Z', by, size: 10, sha256: 'x' }];
    const list: DesignScratchList = {
      projectId: 'p', permissions: { write: false, comment: false },
      systems: [{ id: 'console', name: 'CDS 控制台', modules: [{ id: 'branches', name: '分支列表' }, { id: 'release', name: '发布中心' }] }],
      items: [
        work('release-dialog', { versions: v, scope: { systemId: 'console', moduleId: 'release' } }),
        work('branch-table', { versions: v, scope: { systemId: 'console', moduleId: 'branches' } }),
        work('loose', { versions: v }),
        work('stale-module', { versions: v, scope: { systemId: 'console', moduleId: 'gone' } }),
        work('archived', { versions: v, status: 'archived', scope: { systemId: 'console', moduleId: 'branches' } }),
        work('idea-only', { scope: { systemId: 'console', moduleId: 'branches' } }),
      ],
    };
    expect(groupScratchWorks(list).map(group => [group.module ?? '未归入模块', group.items.map(item => item.id)])).toEqual([
      ['分支列表', ['branch-table']], ['发布中心', ['release-dialog']], ['未归入模块', ['loose', 'stale-module']],
    ]);
    expect(groupScratchWorks(undefined)).toEqual([]);
  });
});
