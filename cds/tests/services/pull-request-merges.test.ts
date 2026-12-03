import { describe, expect, it, vi } from 'vitest';
import { createPullRequestMerges } from '../../src/services/pull-request-merges.js';

const commit = 'a'.repeat(40), mergedAt = '2026-12-03T07:31:02Z';
const merged = { state: 'merged' as const, mergedAt, mergeCommitSha: commit };

describe('PR 合并了没有', () => {
  it('收到过通知的直接用，没收到的去 GitHub 查一次并记住', async () => {
    const read = vi.fn(async () => merged);
    const lookup = createPullRequestMerges({ recorded: async () => [{ number: 1, mergedAt, commit }], read });
    expect([...await lookup('p', [1, 2])]).toEqual([[1, { state: 'merged', mergedAt, commit }], [2, { state: 'merged', mergedAt, commit }]]);
    await lookup('p', [1, 2]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('p', 2);
  });

  it('有合并通知但没有合并提交，补查一次；补查失败仍算已合并', async () => {
    const recorded = async () => [{ number: 1, mergedAt }];
    expect((await createPullRequestMerges({ recorded, read: async () => merged })('p', [1])).get(1)).toEqual({ state: 'merged', mergedAt, commit });
    expect((await createPullRequestMerges({ recorded, read: async () => { throw new Error('403'); } })('p', [1])).get(1)).toEqual({ state: 'merged', mergedAt });
  });

  it('没合并的隔几分钟再查，查不到的不给结论', async () => {
    let now = 0;
    const read = vi.fn(async (_project: string, number: number) => { if (number === 2) throw new Error('403'); return number === 3 ? { state: 'unknown' as const } : { state: 'open' as const }; });
    const lookup = createPullRequestMerges({ recorded: async () => [], read, now: () => now });
    expect([...await lookup('p', [1, 2, 3])]).toEqual([[1, { state: 'open' }]]);
    now += 60_000;
    await lookup('p', [1, 2, 3]);
    expect(read).toHaveBeenCalledTimes(3);
    now += 5 * 60_000;
    read.mockImplementation(async () => merged);
    expect((await lookup('p', [1, 2, 3])).size).toBe(3);
    expect(read).toHaveBeenCalledTimes(6);
  });

  it('GitHub 慢时页面不等：先不给结论，查到以后下次就有；同时读取只查一次', async () => {
    let finish: (row: typeof merged) => void = () => undefined;
    const read = vi.fn(() => new Promise<typeof merged>(resolve => { finish = resolve; }));
    const lookup = createPullRequestMerges({ recorded: async () => [], read, waitMs: 5 });
    const [first, second] = await Promise.all([lookup('p', [7]), lookup('p', [7])]);
    expect([first.size, second.size]).toEqual([0, 0]);
    expect(read).toHaveBeenCalledTimes(1);
    finish(merged);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect((await lookup('p', [7])).get(7)).toMatchObject({ state: 'merged' });
  });
});
