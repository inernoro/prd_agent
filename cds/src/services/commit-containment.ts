import type { IShellExecutor } from '../types.js';

/**
 * 已部署的提交包含某个合并提交吗？用来回答「合并了，但上线了没有」。
 * 返回 undefined 表示比不出来，调用方不能当成没上线。
 */
export function createCommitContainment(shell: Pick<IShellExecutor, 'exec'>, cwd: string) {
  // 两个提交的包含关系不会变，比过就记住。
  const known = new Map<string, boolean>();
  return async (commit: string, deployed: string, mergedAt: string): Promise<boolean | undefined> => {
    if (![commit, deployed].every(value => /^[a-f0-9]{40}$/.test(value))) return undefined;
    const key = commit + deployed, cached = known.get(key);
    if (cached !== undefined) return cached;
    const git = async (args: string) => shell.exec(`git ${args}`, { cwd, timeout: 3000 }).catch(() => undefined);
    const relation = await git(`merge-base --is-ancestor ${commit} ${deployed}`);
    let included = relation?.exitCode === 0 ? true : relation?.exitCode === 1 ? false : undefined;
    if (included === undefined && relation) {
      // 部署的提交比合并还早，一定没包含它；浅克隆也能这样判断。
      const date = await git(`show -s --format=%cI ${deployed}`);
      if (date?.exitCode === 0 && Date.parse(date.stdout.trim()) < Date.parse(mergedAt)) included = false;
    }
    if (included === undefined && relation) {
      // 刚合并、还没更新时，本地没有那个提交。已部署提交的历史是完整的，没有它就是没包含它。
      const [shallow, present, base] = await Promise.all([git('rev-parse --is-shallow-repository'), git(`cat-file -t ${commit}`), git(`cat-file -t ${deployed}`)]);
      if (shallow?.exitCode === 0 && shallow.stdout.trim() === 'false' && present && present.exitCode !== 0 && base?.stdout.trim() === 'commit') included = false;
    }
    if (included === undefined) return undefined;
    if (known.size > 500) known.clear();
    known.set(key, included);
    return included;
  };
}
