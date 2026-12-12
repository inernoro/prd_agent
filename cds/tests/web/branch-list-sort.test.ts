import { describe, expect, it, vi } from 'vitest';
import { sortBranchList } from '../../web/src/pages/BranchListPage';

type Branch = Parameters<typeof sortBranchList>[0][number];

function branch(id: string, patch: Partial<Branch> = {}): Branch {
  return {
    id, branch: id, projectId: 'default', status: 'running', services: {},
    createdAt: '2026-01-01T00:00:00Z', ...patch,
  };
}

function failure(profileId: string): Branch['services'] {
  return { [profileId]: { profileId, containerName: profileId, hostPort: 80, status: 'error' } };
}

describe('sortBranchList', () => {
  it('保留主干、环境、在用服务失败、收藏、最近活动优先级和相同分值的输入顺序', () => {
    const input = Object.freeze([
      branch('stale', { services: failure('removed') }),
      branch('access', { lastAccessedAt: '2026-01-02', lastDeployAt: 'invalid' }),
      branch('push', { lastPushAt: '2026-01-03' }),
      branch('deploy', { lastDeployAt: '2026-01-04', lastPushAt: '2026-01-01' }),
      branch('favorite', { isFavorite: true }),
      branch('failed', { status: 'error' }),
      branch('extra', { services: failure('local'), extraProfiles: [{ id: 'local' }] }),
      branch('service', { services: failure('api'), isFavorite: true }),
      branch('stage'), branch('origin/dev'), branch('master'), branch(' refs/heads/MAIN '),
    ]);
    const ids = (profiles: Set<string> | null) => sortBranchList(input, null, profiles).map((b) => b.id);
    const pinned = [' refs/heads/MAIN ', 'master', 'origin/dev', 'stage'];
    const active = ['favorite', 'deploy', 'push', 'access'];
    expect(ids(new Set(['api']))).toEqual([...pinned, 'service', 'failed', 'extra', ...active, 'stale']);
    expect(ids(null)).toEqual([...pinned, 'service', 'stale', 'failed', 'extra', ...active]);
    expect(ids(new Set())).toEqual([...pinned, 'failed', 'extra', 'favorite', 'service', 'deploy', 'push', 'access', 'stale']);
  });

  it('只为命中标签的分支计算一次排序键，保留原对象引用', () => {
    let reads = 0;
    const input = Array.from({ length: 200 }, (_, i) => {
      const b = branch(String(i), { tags: i % 2 ? ['show'] : [], lastPushAt: new Date(1.8e12 + i * 7919 % 200).toISOString() });
      return Object.defineProperty(b, 'services', { get() { reads++; return {}; } });
    });
    const parse = vi.spyOn(Date, 'parse');
    try {
      const sorted = sortBranchList(input, 'show', null);
      expect(sorted).toHaveLength(100);
      expect(reads).toBe(100);
      // 每条只有创建和推送时间，缺失字段不调用 Date.parse。
      expect(parse.mock.calls.length).toBeLessThanOrEqual(200);
      expect(parse).not.toHaveBeenCalledWith('');
      for (const item of sorted) expect(item).toBe(input[Number(item.id)]);
    } finally {
      parse.mockRestore();
    }
  });
});
