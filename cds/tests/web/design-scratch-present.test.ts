import { describe, expect, it } from 'vitest';
import type { DesignScratchList, DesignScratchSummary } from '../../src/shared/design-scratch';
import { groupScratchWorks } from '../../web/src/pages/design-workspace/DesignScratchPresent';

const by = { id: 'a', label: '设计智能体' };
const work = (id: string, extra: Partial<DesignScratchSummary> = {}): DesignScratchSummary => ({
  id, title: id, status: 'open', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z', author: by,
  revision: 1, versions: [], excerpt: '', commentCount: 0, ...extra,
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
