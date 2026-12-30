import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReleaseGovernanceGit } from '../../src/services/release-governance-git.js';
import { mapReleaseEvidence } from '../../src/services/map-release-evidence.js';
const mapVersionUrl = 'https://map.example.com/api/version';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const repository = 'inernoro/prd_agent';

describe('MAP 发布证据', () => {
  afterEach(() => vi.unstubAllGlobals());

  function remote(diff: string, included = true) {
    const run = vi.fn(async (args: string[]) => {
      const stdout: Record<string, string> = { 'rev-parse': head + '\n', diff, log: 'fix(cds): 主线恢复' };
      return { stdout: stdout[args[2]] || '', exitCode: args[2] === 'merge-base' && !included ? 1 : 0 };
    });
    return { git: new ReleaseGovernanceGit(() => '/repo', () => 'main', run), run };
  }

  it('比较整个发布区间，保留移出目录的删除路径，拒绝截断与非祖先', async () => {
    const { git, run } = remote('prd-admin/a.ts\0cds/b.ts\0');
    expect(await git.mainAdvance('project', base)).toMatchObject({ sha: head, paths: ['prd-admin/a.ts', 'cds/b.ts'] });
    expect(run.mock.calls.map(([args]) => args)).toContainEqual(
      ['-C', '/repo', 'diff', '--name-only', '--no-renames', '-z', base, head, '--']);
    await expect(remote('prd-admin/a.ts').git.mainAdvance('project', base)).rejects.toThrow();
    await expect(remote('', false).git.mainAdvance('project', base)).rejects.toThrow();
  });

  it('仅接受本仓库同 SHA 的 push 绿灯，保留可核对的脱敏记录', async () => {
    const records: Array<{ requestId: string }> = [];
    const sink = { recordImmediate: async (entry: { requestId: string }) => { records.push(entry); }, findRecent: async () => records };
    const state = { getProject: () => ({ githubRepoFullName: repository, githubInstallationId: 1 }) };
    const app = { getInstallationToken: async () => 'test-credential' };
    const branch = { projectId: 'demo', branch: 'main' } as never;
    const evidence = mapReleaseEvidence(state as never, remote('').git, () => app as never, sink as never, vi.fn());
    const run = { id: 9, head_branch: 'main', head_repository: { full_name: repository }, head_sha: head,
      status: 'completed', conclusion: 'success', event: 'push', path: '.github/workflows/ci.yml', updated_at: '2026-12-30T08:00:00Z' };
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    for (const patch of [{ event: 'workflow_dispatch' }, { head_sha: base }, { head_repository: { full_name: 'other/repo' } },
      { status: 'in_progress' }, { conclusion: 'failure' }, { path: '.github/workflows/other.yml' }, {}]) {
      fetcher.mockResolvedValueOnce(Response.json({ workflow_runs: [{ ...run, ...patch }] }));
      const result = await evidence.workflow(branch, head, 'ci.yml');
      expect(result.ok).toBe(!Object.keys(patch).length);
      expect(fetcher.mock.calls.at(-1)![0]).toContain('event=push');
    }
    fetcher.mockResolvedValueOnce(Response.json({ actualCommit: head, expectedCommit: base, commitMatch: 'mismatch' }));
    expect(await evidence.version('demo', base, mapVersionUrl)).toBe(false);
    fetcher.mockResolvedValueOnce(Response.json({ actualCommit: base, expectedCommit: base, commitMatch: 'match' }));
    expect(await evidence.version('demo', base, mapVersionUrl)).toBe(true);
    expect(fetcher.mock.calls.at(-1)![0]).toBe(mapVersionUrl);
    expect(records).toHaveLength(9);
    expect(JSON.stringify(records)).not.toContain('test-credential');
  });
});
