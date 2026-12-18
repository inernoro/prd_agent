import { describe, expect, it, vi } from 'vitest';
import { EngineeringPlanningService } from '../../src/services/engineering-planning.js';
import type { EngineeringPlanningCommit } from '../../src/services/engineering-planning-store.js';
import type { PlanningGitHubObservation } from '../../src/services/engineering-planning-pull-requests.js';
import { planningPressure } from '../../src/services/planning-pressure.js';

const repository = 'owner/demo';
const headSha = '1'.repeat(40);
const now = new Date(0).toISOString();
const row = (projectId: string): EngineeringPlanningCommit => ({
  projectId, revision: 1, plans: [], proposals: [], decisions: [], debts: [], events: [],
  pullRequests: [{ number: 7, repository, url: 'https://github.com/owner/demo/pull/7', title: 'Demo', author: 'owner',
    openedAt: now, updatedAt: now, state: 'open', headSha, headBranch: 'demo',
    decisionRefs: [], debtRefs: [], observation: { action: 'opened' }, checks: {} }],
});
const event = (id: number): Extract<PlanningGitHubObservation, { type: 'check_run' }> => ({
  type: 'check_run', repository, numbers: [7], headSha, checkKey: 'check-' + id,
  check: { id, action: 'completed', state: 'pass' },
});
function fixture() {
  const history = [row('a'), row('b')];
  const read = vi.fn(async (projectId: string, after: number) =>
    history.filter(c => c.projectId === projectId && c.revision > after));
  const append = vi.fn(async (commit: EngineeringPlanningCommit) => {
    if (history.some(c => c.projectId === commit.projectId && c.revision === commit.revision)) return false;
    history.push(commit);
    return true;
  });
  const service = new EngineeringPlanningService({ read, append }, undefined, { repositoryFor: () => repository });
  return { history, read, append, service };
}

describe('工程规划 GitHub 并发回执', () => {
  it('同项目突发只读一次历史，每条有效检查独立写入，重复和旧提交不覆盖终态', async () => {
    const { service, read, history, append } = fixture();
    const checks = Array.from({ length: 65 }, (_, i) => event(i + 1));
    await Promise.all(checks.map(check => service.recordGithubObservation('a', check)));
    expect(read.mock.calls).toEqual([['a', 0]]);
    expect(append).toHaveBeenCalledTimes(65);
    expect(Object.keys(history.at(-1)!.pullRequests![0].checks)).toHaveLength(65);
    await Promise.all(checks.map(check => service.recordGithubObservation('a', check)));
    expect(read.mock.calls.at(-1)).toEqual(['a', 66]);
    expect(append).toHaveBeenCalledTimes(65);
    expect(planningPressure.pending).toBe(0);
  });

  it('首读被卡时隔离项目，后到的回调增量读取新提交，不把旧检查记到新提交', async () => {
    const { service, read, history } = fixture();
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    read.mockImplementationOnce(async () => { await wait; return [history[0]]; });
    const a = service.mergedPullRequests('a', [7]);
    const late = service.recordGithubObservation('a', event(2));
    await service.recordGithubObservation('b', event(3));
    expect(history.at(-1)?.projectId).toBe('b');
    expect(read.mock.calls.filter(([id]) => id === 'a')).toHaveLength(1);
    const external = row('a');
    external.revision = 2;
    external.pullRequests![0].headSha = '2'.repeat(40);
    history.push(external);
    resume();
    await Promise.all([a, late]);
    expect(history.at(-1)).toBe(external);
    expect(read.mock.calls.at(-1)).toEqual(['a', 1]);
  });

  it('跨进程抢到修订号后重新读取再写，单笔失败不吞掉后续观察', async () => {
    const { service, history, append, read } = fixture();
    append.mockImplementationOnce(async () => { history.push({ ...row('a'), revision: 2 }); return false; });
    append.mockImplementationOnce(async c => { history.push(c); throw new Error('lost reply'); });
    const results = await Promise.allSettled([1, 2].map(n => service.recordGithubObservation('a', event(n))));
    expect(results.map(x => x.status)).toEqual(['rejected', 'fulfilled']);
    expect(read.mock.calls).toEqual([['a', 0], ['a', 1], ['a', 2]]);
    expect(Object.keys(history.at(-1)!.pullRequests![0].checks)).toEqual(['check-1', 'check-2']);
    expect(planningPressure.pending).toBe(0);
  });

  it('同批写入期间外部推进 PR 提交，下一条检查不能基于旧状态直接忽略', async () => {
    const { service, append, history, read } = fixture();
    const next = '2'.repeat(40);
    append.mockImplementationOnce(async commit => {
      const update = row('a');
      update.revision = 3;
      update.pullRequests![0].headSha = next;
      history.push(commit, update);
      return true;
    });
    await Promise.all([service.recordGithubObservation('a', event(1)),
      service.recordGithubObservation('a', { ...event(2), headSha: next })]);
    expect(history.at(-1)?.revision).toBe(4);
    expect(history.at(-1)?.pullRequests![0].checks['check-2'].state).toBe('pass');
    expect(read.mock.calls).toEqual([['a', 0], ['a', 2]]);
  });

  it('首读失败不缓存错误，下一批重读，写入完成前不回成功', async () => {
    const { service, append, read } = fixture();
    read.mockRejectedValueOnce(new Error('busy'));
    await expect(service.recordGithubObservation('a', event(1))).rejects.toThrow('busy');
    let finish!: () => void;
    append.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(true); }));
    let done = false;
    const next = service.recordGithubObservation('a', event(1)).then(() => { done = true; });
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
    expect(done).toBe(false);
    finish();
    await next;
    expect(done).toBe(true);
    expect(planningPressure.pending).toBe(0);
  });
});

describe('工程规划的长历史恢复', () => {
  const merged = (projectId: string, revision: number) => {
    const data = row(projectId);
    data.revision = revision;
    Object.assign(data.pullRequests![0], { state: 'merged', mergedAt: now, mergeCommitSha: String(revision).padStart(40, '1') });
    return data;
  };
  it.each(['gap', 'other-project', 'cursor'])('第一次读取中断不发布不完整状态，允许从头重试 · %s', async fault => {
    const read = vi.fn(async () => [] as EngineeringPlanningCommit[]);
    let attempt = 0;
    const forEachRevision = vi.fn(async (id: string, after: number, through: number | undefined, visit: (commit: EngineeringPlanningCommit) => void) => {
      expect([id, after, through]).toEqual(['a', 0, undefined]);
      visit(merged('a', 1));
      if (++attempt === 1) {
        if (fault === 'cursor') throw new Error('cursor disconnected');
        visit(fault === 'gap' ? merged('a', 3) : merged('b', 2));
      } else visit(merged('a', 2));
    });
    const service = new EngineeringPlanningService({ read, append: vi.fn(), forEachRevision }, undefined, { repositoryFor: () => repository });
    await expect(service.mergedPullRequests('a', [7])).rejects.toThrow(fault === 'cursor' ? 'cursor disconnected' : 'Planning history is incomplete');
    const result = await service.mergedPullRequests('a', [7]);
    expect(result).toEqual([{ number: 7, mergedAt: now, commit: '1'.repeat(39) + '2' }]);
    expect(forEachRevision).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    await service.mergedPullRequests('a', [7]);
    expect(read).toHaveBeenCalledWith('a', 2);
  });

  it('首读中相同项目只建一个游标，其他项目可完成，后来请求仍核对增量', async () => {
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const forEachRevision = vi.fn(async (id: string, _after: number, _through: number | undefined, visit: (commit: EngineeringPlanningCommit) => void) => {
      visit(merged(id, 1));
      if (id === 'a') await pause;
    });
    const read = vi.fn(async (id: string, after: number) => [merged(id, after + 1)]);
    const service = new EngineeringPlanningService({ read, append: vi.fn(), forEachRevision }, undefined, { repositoryFor: () => repository });
    const first = service.mergedPullRequests('a', [7]);
    const later = service.mergedPullRequests('a', [7]);
    const other = await service.mergedPullRequests('b', [7]);
    expect(other[0]?.commit).toBe('1'.repeat(40));
    expect(forEachRevision).toHaveBeenCalledTimes(2);
    resume();
    expect((await first)[0]?.commit).toBe('1'.repeat(40));
    expect((await later)[0]?.commit).toBe('1'.repeat(39) + '2');
    expect(read.mock.calls).toEqual([['a', 1]]);
  });

  it('分页继续读取原版本，同一项目的新修订不被旧页覆盖', async () => {
    const history = [1, 2, 3].map(revision => {
      const commit = merged('a', revision);
      const time = new Date(revision * 1000).toISOString();
      commit.debts.push({
        id: 'item-' + revision, version: 1, projectId: 'a', title: '债务 ' + revision, createdAt: time,
        updatedAt: time, status: 'open', priority: 'mid', criteria: [], reopenCount: 0, hitCount: 0,
        source: { type: 'manual', ref: 'ref-' + revision },
      });
      return commit;
    });
    const read = vi.fn(async (_id: string, after: number) => history.slice(after));
    const forEachRevision = vi.fn(async (_id: string, after: number, through: number | undefined, visit: (commit: EngineeringPlanningCommit) => void) => {
      for (const commit of history.slice(after, through ?? 2)) visit(commit);
    });
    const service = new EngineeringPlanningService({ read, append: vi.fn(), forEachRevision }, () => new Date(now));
    const first = await service.debts('a', { limit: '1' });
    expect(first.items.map(item => item.id)).toEqual(['item-2']);
    const second = await service.debts('a', { limit: '1', cursor: first.nextCursor });
    expect(second.items.map(item => item.id)).toEqual(['item-1']);
    expect(second.nextCursor).toBeNull();
    expect((await service.debts('a', { limit: '1' })).items.map(item => item.id)).toEqual(['item-3']);
    expect(forEachRevision.mock.calls.map(args => args.slice(0, 3))).toEqual([['a', 0, undefined], ['a', 0, 2]]);
    expect(read.mock.calls).toEqual([['a', 2], ['a', 3]]);
  });
});
