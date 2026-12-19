import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveIdeaChecker, runIdeaCheckAt } from '../../src/services/idea-flow-check.js';
import type { IdeaSyncState } from '../../src/shared/idea-flow.js';

// 服务端门禁检查走真实的 git 和 Python：在临时想法仓库上装骨架、提交，再让 CDS 按提交检查。
const repoRoot = path.resolve(process.cwd(), '..');
const checker = resolveIdeaChecker(repoRoot);
const installer = path.join(repoRoot, '.claude/skills/idea-to-ready/scripts/install_skeleton.py');
const hasPython = (() => { try { execFileSync('python3', ['--version']); return true; } catch { return false; } })();

const sync = (over: Partial<IdeaSyncState> = {}): IdeaSyncState => ({
  idea: 'IDEA-001', name: '补货助手', phase: 'start', status: 'normal', score: null, budget: null,
  closingRequired: false, directives: [], missing: [], syncedAt: new Date(0).toISOString(), ...over,
});

let dir: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'idea-repo-'));
  git('init', '-q', '-b', 'main');
  execFileSync('python3', [installer, '--root', dir]);
  git('add', '-A');
  git('commit', '-q', '-m', 'skeleton');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasPython || !checker)('服务端在指定提交上跑本地同一份检查脚本', () => {
  it('骨架刚装好：基础检查通过，立项门不过，结果带提交编号', async () => {
    const commit = git('rev-parse', 'HEAD');
    const result = await runIdeaCheckAt({ sourceRoot: dir, commit, gate: 'start', sync: sync(), checker: checker! });
    expect(result.commit).toBe(commit);
    const byId = Object.fromEntries(result.items.map(row => [row.id, row.status]));
    expect(byId).toMatchObject({ 'base.scope': 'pass', 'base.materials': 'pass', 'start.brief': 'fail', 'start.owner': 'pending' });
  });

  it('只认 CDS 下发的状态：仓库里没有的未回报指令照样拦下', async () => {
    const commit = git('rev-parse', 'HEAD');
    const result = await runIdeaCheckAt({ sourceRoot: dir, commit, gate: 'start', checker: checker!,
      sync: sync({ directives: [{ id: 'D1', type: '提醒', text: '先写不做什么', issuedAt: new Date(0).toISOString(), active: true }] }) });
    expect(result.items.find(row => row.id === 'base.directives')).toMatchObject({ status: 'fail', detail: expect.stringContaining('先写不做什么') });
  });

  it('检查的是指定提交而不是工作区：提交之后的越界文件不影响旧提交的结果', async () => {
    const before = git('rev-parse', 'HEAD');
    writeFileSync(path.join(dir, '白皮书.md'), '知识库');
    git('add', '-A');
    git('commit', '-q', '-m', 'oops');
    const after = git('rev-parse', 'HEAD');
    const scope = async (commit: string) => (await runIdeaCheckAt({ sourceRoot: dir, commit, gate: 'start', sync: sync(), checker: checker! }))
      .items.find(row => row.id === 'base.scope')?.status;
    expect(await scope(before)).toBe('pass');
    expect(await scope(after)).toBe('fail');
    // 源仓库原样未动。
    expect(git('status', '--porcelain')).toBe('');
    expect(readFileSync(path.join(dir, 'idea/idea.json'), 'utf8')).toContain('"phase": "start"');
  });

  it('提交编号不完整直接拒绝', async () => {
    await expect(runIdeaCheckAt({ sourceRoot: dir, commit: 'abc', gate: 'start', sync: sync(), checker: checker! })).rejects.toThrow('完整的提交编号');
  });
});
