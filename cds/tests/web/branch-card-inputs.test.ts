import { describe, expect, it } from 'vitest';
import { cardProfileFilter, createBranchResourceLookup, indexBranchActivity, reuseBranchSnapshot, trackBranchSnapshot } from '../../web/src/pages/BranchListPage';
import { reduceBranchListState } from '../../web/src/lib/branch-list-state';

type Branch = Parameters<ReturnType<typeof createBranchResourceLookup>>[0];
const config = {
  previewMode: 'multi' as const, config: {}, infraServices: [],
  buildProfiles: [{ id: 'api', name: 'API' }],
};

function branch(index: number): Branch {
  const id = 'feature-' + index;
  return {
    id, branch: id, projectId: 'project', status: 'running', createdAt: '2026-01-01',
    services: { api: { profileId: 'api', containerName: id, hostPort: 9000 + index, status: 'running' } },
  };
}

describe('分支卡片事件增量更新', () => {
  it('项目构建配置晚到，只有包含配置外服务的卡片需要新的筛选条件', () => {
    const cards = Array.from({ length: 48 }, (_, i) => branch(i));
    const before = cards.map(b => cardProfileFilter(b, null));
    const allowed = new Set(['api']);
    cards[1].services.api.status = 'error'; // 在用服务仍需显示异常
    cards[17].services.retired = { ...cards[1].services.api, profileId: 'removed' };
    const after = cards.map(b => cardProfileFilter(b, allowed));
    expect(after.filter((value, index) => value !== before[index])).toEqual([allowed]);
    expect(after[17]).toBe(allowed);
    // 构建配置真的为空时保留空集合，让服务失败判定照常排除已删条目。
    const empty = new Set<string>();
    expect(cardProfileFilter(cards[1], empty)).toBe(empty);
    expect(cardProfileFilter(cards[2], empty)).toBeNull();
    cards[2].services.api.errorMessage = '已删除的服务留下的旧故障';
    expect(cardProfileFilter(cards[2], empty)).toBe(empty);
    expect(cardProfileFilter(cards[17], new Set(['api', 'removed']))).toBeNull();
    expect(cardProfileFilter({ services: {} }, empty)).toBeNull();
  });

  it('补读只复用全部字段一致的卡片，尊重新增、删除、顺序与项目变化', () => {
    const previous = [branch(0), branch(1), branch(2), branch(3)];
    expect(reuseBranchSnapshot(previous, structuredClone(previous))).toBe(previous);
    const incoming = [branch(1), branch(0), branch(2), branch(4)];
    incoming[1].services.api.hostPort++;
    incoming[2].projectId = 'other';
    const next = reuseBranchSnapshot(previous, incoming);
    expect(next).toEqual(incoming);
    expect(next[0]).toBe(previous[1]);
    expect(next[1]).toBe(incoming[1]);
    expect(next[2]).toBe(incoming[2]);
    expect(reuseBranchSnapshot(previous, [])).toEqual([]);
  });

  it.each([false, true])('190 张卡片中只替换 20 个变化的资源数组，服务端提供资源为 %s', (provided) => {
    const lookup = createBranchResourceLookup(config);
    const branches = Array.from({ length: 190 }, (_, i) => {
      const b = branch(i);
      return provided ? { ...b, resources: lookup(b) } : b;
    });
    const before = branches.map(lookup);
    let state = { branches, lastKnownGoodBranches: branches };
    for (let i = 0; i < 20; i++) {
      const b = branch(i);
      b.services.api.hostPort += 1000;
      const update = provided ? { ...b, resources: lookup(b) } : b;
      state = reduceBranchListState(state, { type: 'sseBranchUpsert', branch: update, projectId: 'project' }).state;
    }
    const after = state.branches.map(lookup);
    expect(after.filter((resources, i) => resources !== before[i])).toHaveLength(20);
    expect(after.map((resources) => resources[0].port)).toEqual(branches.map((_, i) => 9000 + i + (i < 20 ? 1000 : 0)));
    if (provided) expect(after[0]).toBe(state.branches[0].resources);
  });

  it('配置切换时重新推导资源，空数组也遵循原有回退规则', () => {
    const b = { ...branch(0), resources: [] };
    const oldLookup = createBranchResourceLookup(config);
    const newLookup = createBranchResourceLookup({ ...config, buildProfiles: [{ id: 'api', name: 'Other' }] });
    expect(oldLookup(b)[0].serviceName).toBe('API');
    expect(newLookup(b)[0].serviceName).toBe('Other');
  });

  it('活动按分支和标签去重，保留最近五条 AI 记录', () => {
    const events = Array.from({ length: 8 }, (_, id) => ({
      id, ts: '', path: '/', method: 'GET', status: 200, duration: 20, branchId: 'a',
      branchTags: ['a', 'b', 'b'], source: id === 1 ? 'user' as const : 'ai' as const,
    }));
    const indexed = indexBranchActivity(events);
    for (const id of ['a', 'b', '']) {
      expect(indexed.get(id)?.map((e) => e.id)).toEqual([0, 2, 3, 4, 5]);
    }
    expect(indexed.has('unknown')).toBe(false);
  });
});

describe('HTTP 补读与推送交错', () => {
  const projectId = 'project';
  it('慢快照到来时保留 20 个端口更新和新增，同时补入其余分支的最新字段', () => {
    const read = trackBranchSnapshot(projectId);
    const rows = Array.from({ length: 190 }, (_, i) => branch(i));
    for (let i = 0; i < 20; i++) {
      const updated = branch(i);
      updated.services.api.hostPort += 1000;
      read.accept({ type: 'sseBranchUpsert', branch: updated, projectId });
    }
    read.accept({ type: 'sseBranchUpsert', branch: branch(191), projectId });
    read.accept({ type: 'sseBranchPatch', branchId: rows[0].id, projectId, patch: { status: 'stopped' } });
    rows[30].services.api.hostPort = 12001;
    const result = read.apply(rows);
    expect(result).toHaveLength(191);
    expect(result[0].id).toBe(branch(191).id);
    expect(result[1].status).toBe('stopped');
    expect(result.slice(1, 21).map(b => b.services.api.hostPort)).toEqual(Array.from({ length: 20 }, (_, i) => 10000 + i));
    expect(result[31]).toBe(rows[30]);
    expect(read.apply(rows)).toEqual(result);
    expect(trackBranchSnapshot(projectId).apply(rows)).toBe(rows);
  });

  it('删除后晚到的局部状态不能复活卡片，重新创建不继承旧字段，其他项目不影响当前项目', () => {
    const read = trackBranchSnapshot(projectId);
    const rows = [branch(1), branch(2), branch(3)];
    for (const { id } of rows.slice(0, 2)) {
      read.accept({ type: 'sseBranchRemove', branchId: id, projectId });
      read.accept({ type: 'sseBranchPatch', branchId: id, projectId, patch: { status: 'stopped' } });
    }
    rows[1].stateFlushFailed = true;
    read.accept({ type: 'sseBranchUpsert', branch: branch(2), projectId });
    read.accept({ type: 'sseBranchRemove', branchId: rows[2].id, projectId: 'other' });
    expect(read.apply(rows)).toEqual([branch(2), branch(3)]);
  });
});
