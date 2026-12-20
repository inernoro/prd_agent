import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createArtifactReceiptCheck } from '../../src/services/artifact-workflow-receipts.js';
import { refreshArtifactWaiters, registerArtifactWaitRefresher, wakeArtifactWaitersAfterWorkflow } from '../../src/services/artifact-admission-wait.js';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { beginSelfUpdateDrain, endSelfUpdateDrain } from '../../src/services/deploy-drain.js';
import type { BranchEntry } from '../../src/types.js';
import type { ArtifactAdmission } from '../../src/services/artifact-admission.js';
import type { DeploymentInputSnapshot } from '../../src/services/deployment-input.js';

const sha = 'a'.repeat(40), repository = 'inernoro/prd_agent';
const repo = { full_name: repository };
const completed = { id: 42, run_attempt: 1, head_sha: sha, head_branch: 'feature/test', status: 'completed', conclusion: 'success',
  repository: repo, head_repository: repo, path: '.github/workflows/cds-prebuilt.yml' };

function fixture() {
  const coordinator = new BranchOperationCoordinator();
  const branch: BranchEntry = { id: 'b', projectId: 'p', branch: 'feature/test', worktreePath: '/tmp/b', status: 'running', createdAt: '', services: {} };
  const project = { id: 'p', slug: 'sample', name: 'Sample', kind: 'git' as const, createdAt: '', updatedAt: '',
    githubRepoFullName: repository, githubInstallationId: 9 };
  const state = { getBranch: (id: string) => ({ ...branch, id }), getProject: () => project };
  const missing = { state: 'waiting' as const, reason: 'missing' as const, profileIds: ['api'], targetCommitSha: sha, checkedAt: '2026-12-11', artifacts: [] };
  const input: DeploymentInputSnapshot = { profiles: [{ id: 'api', name: 'API', prebuiltImage: true, workDir: '.', command: '', containerPort: 3000,
    dockerImage: `ghcr.io/${repository}/cds-preview:sha-${sha}` }], targetCommitSha: sha, ciTargetSha: undefined,
    configuredEnv: {}, profileOverrides: undefined, artifactAdmission: missing };
  const queue = (id: string) => {
    const decision = coordinator.begin({ branchId: id, projectId: 'p', kind: 'deploy', trigger: 'manual', commitSha: sha,
      commitPinned: true, configHash: 'cfg' }, { waitForArtifacts: true });
    coordinator.rememberDeploymentInput(decision.operationId, decision.generation, input);
    return decision.operationId;
  };
  const first = queue('b');
  const runs: unknown[] = [completed];
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ workflow_runs: runs })));
  const getInstallationToken = vi.fn(async (_id: number, _signal: AbortSignal) => 'private-test-token');
  const audit = { record: vi.fn(), recordImmediate: vi.fn(async () => {}) };
  const check = createArtifactReceiptCheck({ coordinator, state, audit, getInstallationToken, fetchImpl: fetchImpl as typeof fetch });
  const claimed: string[] = [];
  const inspect = vi.fn(async (): Promise<ArtifactAdmission> => missing);
  registerArtifactWaitRefresher(coordinator, async keys => {
    const ready = await refreshArtifactWaiters({ coordinator, targetKeys: keys, getBranch: state.getBranch,
      containerService: { inspectDeploymentArtifacts: inspect } });
    claimed.push(...ready.map(item => item.operationId));
  });
  return { check, state, coordinator, branch, project, first, queue, runs, inspect, claimed, fetchImpl, getInstallationToken, audit };
}

describe('手工部署无 Webhook 时只读查证构建回执', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { endSelfUpdateDrain(); vi.useRealTimers(); });

  it.each(['platform-mismatch', 'revision-mismatch'] as const)('重启后 %s 不被重复回执唤醒，只有新一次构建可提前复核', async reason => {
    const f = fixture(), [{ pending, input }] = f.coordinator.getArtifactWaiters();
    const restored = { ...input.artifactAdmission!, reason, conflictWait: { since: Date.now(), checks: 1,
      nextAt: Date.now() + 120_000, receipt: 'https://github.com/inernoro/prd_agent/actions/runs/42' } };
    f.coordinator.updateArtifactWaiter(pending, restored);
    await refreshArtifactWaiters({ coordinator: f.coordinator, getBranch: f.state.getBranch,
      containerService: { inspectDeploymentArtifacts: f.inspect } });
    wakeArtifactWaitersAfterWorkflow(f.coordinator, f.state, { action: 'completed', installation: { id: 9 }, repository: repo, workflow_run: completed });
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.inspect).not.toHaveBeenCalled();
    f.runs[0] = { ...completed, run_attempt: 2 };
    f.inspect.mockResolvedValueOnce({ ...restored, state: 'ready' });
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.inspect).toHaveBeenCalledTimes(1); expect(f.claimed).toEqual([f.first]);
  });

  it('没有分支 CI 缓存仍按精确目标查询，同一回执与 webhook 去重，只有完整准入通过才可领取', async () => {
    const f = fixture();
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.getInstallationToken).toHaveBeenCalledWith(9, expect.any(AbortSignal));
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.audit.recordImmediate.mock.calls)).not.toContain('private-test-token');
    expect(f.inspect).toHaveBeenCalledTimes(1); expect(f.claimed).toEqual([]);
    wakeArtifactWaitersAfterWorkflow(f.coordinator, f.state, { action: 'completed', installation: { id: 9 }, repository: repo, workflow_run: completed });
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.inspect).toHaveBeenCalledTimes(1); expect(f.claimed).toEqual([]);
    f.runs[0] = { ...completed, run_attempt: 2 };
    f.inspect.mockImplementationOnce(async () => ({ ...f.coordinator.getArtifactWaiters()[0].input.artifactAdmission!, state: 'ready' }));
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.inspect).toHaveBeenCalledTimes(2); expect(f.claimed).toEqual([f.first]);
  });

  it.each([{ head_sha: sha.slice(0, 7) }, { head_branch: 'elsewhere' }, { head_repository: { full_name: 'fork/repo' } },
    { repository: undefined }, { conclusion: 'cancelled' }, { status: 'in_progress' }, { path: '.github/workflows/branch-image.yml' },
    { id: 0 }, { run_attempt: 0 }])('不完整或不匹配的回执不重拉镜像 %o', async patch => {
    const f = fixture();
    f.runs[0] = { ...completed, ...patch };
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.inspect).not.toHaveBeenCalled(); expect(f.claimed).toEqual([]);
  });

  it.each(['stop', 'drain', 'branch', 'project', 'installation'] as const)('网络等待期间发生 %s，旧回执不能领取', async action => {
    const f = fixture();
    f.fetchImpl.mockImplementationOnce(async () => {
      if (action === 'stop') f.coordinator.cancelBranch('b', 'stop');
      if (action === 'drain') beginSelfUpdateDrain(Date.now());
      if (action === 'branch') f.branch.branch = 'other';
      if (action === 'project') f.branch.projectId = 'other';
      if (action === 'installation') f.project.githubInstallationId++;
      return new Response(JSON.stringify({ workflow_runs: [completed] }));
    });
    await f.check(); await vi.advanceTimersByTimeAsync(1);
    expect(f.inspect).not.toHaveBeenCalled(); expect(f.claimed).toEqual([]);
  });

  it('凭据提供方忽略取消时仍释放轮询，迟到的凭据不会发起查询或唤醒部署', async () => {
    const f = fixture();
    let finish!: (token: string) => void;
    f.getInstallationToken.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    const first = f.check();
    const signal = f.getInstallationToken.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signal.aborted).toBe(true);
    await first;
    finish('late-token');
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.claimed).toEqual([]);
    await f.check();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.getInstallationToken).toHaveBeenCalledTimes(2);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.inspect).toHaveBeenCalledTimes(1);
  });

  it('凭据请求超时主动取消，其他等待项照常核验', async () => {
    const f = fixture();
    f.queue('another');
    const cancelled = vi.fn();
    f.getInstallationToken.mockImplementationOnce((_id, signal) => new Promise<string>((_, reject) => {
      signal.addEventListener('abort', () => { cancelled(); reject(signal.reason); }, { once: true });
    }));
    const check = f.check();
    await vi.advanceTimersByTimeAsync(5_001);
    await check;
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(f.getInstallationToken.mock.calls[1][1].aborted).toBe(false);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.inspect).toHaveBeenCalledTimes(1);
    expect(f.claimed).toEqual([]);
  });

  it('每轮最多六项，不与下一轮重叠，凭据失败不发未授权请求', async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) f.queue('extra-' + i);
    f.getInstallationToken.mockRejectedValue(new Error('token unavailable'));
    await Promise.all([f.check(), f.check()]);
    expect(f.getInstallationToken).toHaveBeenCalledTimes(6);
    expect(f.fetchImpl).not.toHaveBeenCalled(); expect(f.inspect).not.toHaveBeenCalled();
  });
});
