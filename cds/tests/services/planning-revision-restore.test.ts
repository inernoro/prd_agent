import { describe, expect, it, vi } from 'vitest';
import { MongoEngineeringPlanningStore, type EngineeringPlanningCommit } from '../../src/services/engineering-planning-store.js';
import { EngineeringPlanningService } from '../../src/services/engineering-planning.js';

const projectId = 'example';
const repository = 'owner/project';
const headSha = 'a'.repeat(40);
const at = new Date(0).toISOString();
const pr = (number: number, version: number, repo = repository) => ({
  number, repository: repo, title: 'PR ' + number, url: 'https://github.com/' + repo + '/pull/' + number,
  state: 'open' as const, headSha, headBranch: 'feature', author: 'user', openedAt: at, updatedAt: at,
  observation: { action: 'opened' }, decisionRefs: [], debtRefs: [],
  checks: { test: { id: version, action: 'completed', state: 'pass' as const } },
});
const commit = (revision: number, ...pullRequests: ReturnType<typeof pr>[]): EngineeringPlanningCommit => ({
  projectId, revision, debts: [], plans: [], decisions: [], proposals: [], events: [], pullRequests,
});

function fixture(history: EngineeringPlanningCommit[]) {
  const reads: number[][] = [];
  const scans: number[] = [];
  const fault = { transform: (row: EngineeringPlanningCommit): EngineeringPlanningCommit | undefined => row };
  const store = new MongoEngineeringPlanningStore('mongodb://127.0.0.1:27017', 'test');
  const collection = {
    find: vi.fn((filter, { projection }) => {
      expect(filter.projectId).toBe(projectId);
      const ids = filter.revision.$in as number[] | undefined;
      const after = filter.revision.$gt;
      const through = filter.revision.$lte;
      const rows = history.filter(r => ids ? ids.includes(r.revision) : r.revision > after && (through === undefined || r.revision <= through));
      if (ids) {
        reads.push(ids);
        expect(projection.pullRequests).toBe(1);
      } else if (projection['pullRequests.number']) {
        scans.push(rows.length);
        expect(projection['pullRequests.repository']).toBe(1);
        expect(projection.pullRequests).toBeUndefined();
        expect(projection['assets.base64']).toBeUndefined();
      }
      return {
        sort() { return this; },
        batchSize(size: number) { expect(size).toBe(32); return this; },
        toArray: async () => { expect(after).toBeGreaterThan(0); return rows; },
        async *[Symbol.asyncIterator]() {
          for (const row of rows) {
            if (ids) {
              const value = fault.transform(row);
              if (value) yield value;
            } else if (projection['pullRequests.number']) {
              yield { ...row, pullRequests: row.pullRequests?.map(({ number, repository }) => ({ number, repository })) };
            } else yield row;
          }
        },
      };
    }),
  };
  Object.assign(store, { collection: async () => collection });
  const service = new EngineeringPlanningService(store, () => new Date(at), { repositoryFor: () => repository });
  return { store, service, scans, reads, fault };
}

describe('工程规划的历史快照', () => {
  it('按仓库与编号取最后状态，保留首见顺序、同版本的多个 PR 和历史上界', async () => {
    const { store, reads, scans } = fixture([
      commit(1, pr(2, 1), pr(1, 1)), commit(2, pr(1, 2), pr(2, 2, 'other/repo')),
      commit(3, pr(2, 3, 'OWNER/PROJECT'), pr(2, 4)), commit(4, pr(1, 5)),
    ]);
    const applied: number[] = [];
    const snapshots = await store.scanPlanning(projectId, 3, row => {
      expect(row.pullRequests).toBeUndefined();
      applied.push(row.revision);
    });
    expect(applied).toEqual([1, 2, 3]);
    expect([...snapshots.values()]).toEqual([pr(2, 4), pr(1, 2), pr(2, 2, 'other/repo')]);
    expect(scans).toEqual([3]);
    expect(reads).toEqual([[2, 3]]);
  });

  it('大量旧检查只回读每个 PR 的末版，回读使用有上限的批次', async () => {
    const { store, reads } = fixture(Array.from({ length: 2050 }, (_, i) => commit(i + 1, pr(i % 301 + 1, i + 1))));
    const snapshots = await store.scanPlanning(projectId, undefined, () => {});
    expect(snapshots.size).toBe(301);
    expect(reads.flat()).toEqual(Array.from({ length: 301 }, (_, i) => 1750 + i));
    expect(Math.max(...reads.map(batch => batch.length))).toBeLessThanOrEqual(128);
  });

  it('没有 PR 的修订照常应用，全部其他字段保留且无需回读', async () => {
    const row = { ...commit(1), reportedDuplicatePairs: ['pair'], duplicateBaselineRevision: 0 };
    const { store, reads } = fixture([row]);
    const apply = vi.fn();
    const snapshots = await store.scanPlanning(projectId, undefined, apply);
    expect(apply).toHaveBeenCalledWith({ ...row, pullRequests: undefined });
    expect(snapshots.size).toBe(0);
    expect(reads).toEqual([]);
  });

  it.each(['missing', 'wrong project', 'wrong key', 'cursor error'] as const)('回读失败时不发布残缺缓存，下次全新恢复 %s', async mode => {
    const { service, fault, scans } = fixture([commit(1, pr(1, 1)), commit(2, pr(1, 2))]);
    fault.transform = row => {
      if (mode === 'cursor error') throw new Error('interrupted');
      if (mode === 'wrong project') return { ...row, projectId: 'other' };
      if (mode === 'wrong key') return commit(row.revision, pr(9, 2));
      return undefined;
    };
    await expect(service.debts(projectId)).rejects.toThrow();
    fault.transform = row => row;
    await expect(service.debts(projectId)).resolves.toBeDefined();
    expect(scans).toEqual([2, 2]);
  });

  it('修订不连续时保留原来的拒绝语义', async () => {
    const { service, reads } = fixture([commit(2, pr(2, 1))]);
    await expect(service.debts(projectId)).rejects.toThrow('Planning history is incomplete');
    expect(reads).toEqual([]);
  });

  it('拉取快照期间的新提交不会混入旧版本，后续增量能看到新检查', async () => {
    const history = [commit(1, pr(7, 1))];
    const { service, store, reads, fault } = fixture(history);
    const later = { ...pr(7, 2), checks: { ...pr(7, 2).checks, second: pr(7, 2).checks.test } };
    fault.transform = row => { history.push(commit(2, later)); return row; };
    const append = vi.spyOn(store, 'append').mockResolvedValue(true);
    await service.debts(projectId);
    await service.recordGithubObservation(projectId, { type: 'check_run', repository, headSha, numbers: [7],
      checkKey: 'third', check: { id: 3, action: 'completed', state: 'pass' } });
    expect(reads).toEqual([[1]]);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ revision: 3,
      pullRequests: [expect.objectContaining({ checks: { ...later.checks, third: pr(7, 3).checks.test } })] }));
  });
});
