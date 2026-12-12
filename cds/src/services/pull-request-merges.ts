/**
 * 这些 PR 合并了没有。先看 GitHub 通知留下的记录；没有记录（通知来之前就合并了、漏收了）再去 GitHub 查。
 * 查不到就不返回那一条，调用方必须当成「没查到」，不能说成还没合并。
 */
export type PullRequestMerge = { state: 'merged'; mergedAt: string; commit?: string } | { state: 'open' };
type Read = (projectId: string, number: number) => Promise<{ state: 'open' | 'merged' | 'closed' | 'unknown'; mergedAt?: string; mergeCommitSha?: string }>;

const retryMs = 5 * 60_000, waitMs = 3_000, capacity = 500;

export function createPullRequestMerges(deps: {
  recorded: (projectId: string, numbers: readonly number[]) => Promise<Array<{ number: number; mergedAt: string; commit?: string }>>;
  read: Read; now?: () => number; waitMs?: number;
}) {
  const now = deps.now ?? Date.now;
  // 合并是不会反悔的事实，查到就一直记着；其他结果只记几分钟。
  const known = new Map<string, { value?: PullRequestMerge; until: number }>();
  const running = new Map<string, Promise<void>>();

  function lookup(key: string, projectId: string, number: number): Promise<void> {
    const current = running.get(key);
    if (current) return current;
    const job = deps.read(projectId, number).then(row => {
      if (row.state === 'unknown') throw new Error('GitHub 没有给出状态');
      const value: PullRequestMerge = row.state === 'merged' && row.mergedAt
        ? { state: 'merged', mergedAt: row.mergedAt, ...(row.mergeCommitSha ? { commit: row.mergeCommitSha } : {}) } : { state: 'open' };
      known.set(key, { value, until: value.state === 'merged' ? Infinity : now() + retryMs });
    }).catch(() => { known.set(key, { until: now() + retryMs }); }).finally(() => { running.delete(key); });
    running.set(key, job);
    return job;
  }

  return async (projectId: string, numbers: readonly number[]): Promise<Map<number, PullRequestMerge>> => {
    const result = new Map<number, PullRequestMerge>();
    for (const { number, ...row } of await deps.recorded(projectId, numbers).catch(() => [])) result.set(number, { state: 'merged', ...row });
    // 有合并记录但没有合并提交的，也要查一次，否则比不出上线没有。
    const missing = numbers.filter(number => { const row = result.get(number); return !row || row.state === 'merged' && !row.commit; });
    if (known.size > capacity) known.clear();
    const key = (number: number) => `${projectId}#${number}`;
    const jobs = missing.filter(number => { const row = known.get(key(number)); return !row || row.until <= now(); }).map(number => lookup(key(number), projectId, number));
    if (jobs.length) {
      // 页面不等 GitHub：超过几秒先按没查到返回，查到以后下次读取就有了。
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(jobs), new Promise(resolve => { timer = setTimeout(resolve, deps.waitMs ?? waitMs); })]);
      clearTimeout(timer);
    }
    for (const number of missing) {
      const value = known.get(key(number))?.value;
      if (value && (value.state === 'merged' || !result.has(number))) result.set(number, value);
    }
    return result;
  };
}
