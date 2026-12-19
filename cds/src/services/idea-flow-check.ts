/**
 * 服务端门禁检查：在想法仓库的指定提交上跑 .claude/skills/idea-to-ready/scripts/idea_check.py。
 *
 * 为什么是同一份 Python 脚本：本地自查和 CDS 判定必须是一套判据，否则「本地全绿、CDS 不过」
 * 会让人去猜哪边对。为什么写入 CDS 的状态：脚本按 idea/idea.json 判指令和冻结范围，
 * 仓库里那份只是使用者的缓存，可能过期或被改过，服务端检查只认 CDS 自己的状态。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCheckOutput } from './idea-flow-domain.js';
import type { IdeaGate, IdeaSyncState } from '../shared/idea-flow.js';

const run = promisify(execFile);
const CHECKER = path.join('.claude', 'skills', 'idea-to-ready', 'scripts', 'idea_check.py');

/** 定位检查脚本：CDS 部署在仓库根或其子目录时都能找到。 */
export function resolveIdeaChecker(repoRoot: string): string | undefined {
  for (const base of [repoRoot, path.join(repoRoot, '..')]) {
    const candidate = path.join(base, CHECKER);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function runIdeaCheckAt(input: {
  sourceRoot: string; commit: string; gate: IdeaGate; sync: IdeaSyncState; checker: string;
  python?: string; timeoutMs?: number;
}) {
  if (!/^[0-9a-f]{40}$/i.test(input.commit)) throw new Error('需要完整的提交编号');
  const timeout = input.timeoutMs ?? 120_000;
  const workdir = await mkdtemp(path.join(os.tmpdir(), 'cds-idea-check-'));
  const checkout = path.join(workdir, 'repo');
  const git = (args: string[], cwd?: string) => run('git', ['-c', 'core.quotepath=off', ...args], { cwd, timeout, maxBuffer: 4 << 20 });
  try {
    // --shared 借用源仓库的对象库，不复制历史也不动源仓库的工作区和 worktree 列表。
    await git(['clone', '--quiet', '--shared', '--no-checkout', input.sourceRoot, checkout]);
    await git(['checkout', '--quiet', '--detach', input.commit], checkout);
    await mkdir(path.join(checkout, 'idea'), { recursive: true });
    await writeFile(path.join(checkout, 'idea', 'idea.json'), JSON.stringify(input.sync, null, 2) + '\n');
    let stdout = '';
    try {
      ({ stdout } = await run(input.python ?? 'python3', [input.checker, '--root', checkout, '--gate', input.gate, '--json'],
        { timeout, maxBuffer: 4 << 20 }));
    } catch (error) {
      // 退出码 1 表示有未过项，输出照样是完整 JSON；其余情况才是真失败。
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      if (failure.code !== 1 || !failure.stdout) {
        throw new Error(`检查脚本没有跑完${failure.stderr ? `：${failure.stderr.trim().split('\n').at(-1)}` : ''}`);
      }
      stdout = failure.stdout;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(stdout); } catch { throw new Error('检查脚本输出不是 JSON'); }
    return { ...parseCheckOutput(parsed), commit: input.commit.toLowerCase() };
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}
