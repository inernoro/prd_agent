/**
 * 定时发布（scheduled-job 的 release 动作）行为套件。
 *
 * 这条链路的危险不在「跑不起来」，而在四种**不会报错**的静默错误：
 *   1. 动作在持久化往返中被白名单静默过滤掉，任务变成零动作（见 persistence 用例）；
 *   2. 「点一下测试」变成往生产真发一次版（见 check-target 用例）；
 *   3. promote 在分支已前进时发出一个从未在源环境验证过的版本（见 expectedCommitSha 用例）；
 *   4. 目标忙 / 版本没变被记成 failed，把连续失败计数推向自动停用（见 skip 用例）。
 * 每条都配了反向断言：把判据改掉用例必须变红，否则它是空跑的绿灯。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MapMainEvidence } from '../../src/services/map-main-release.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import {
  RELEASE_JOB_FAILURE_DISABLE_THRESHOLD,
  ScheduledJobService,
  scheduledReleaseOperator,
  type ScheduledJobReleasePort,
} from '../../src/services/scheduled-job-service.js';
import type { ReleasePreflightResult, ReleaseStartInput, ReleaseTargetBusyState } from '../../src/services/release-service.js';
import type { CdsEventType } from '../../src/services/cds-events-bus.js';
import type { ReleaseRun, ReleaseRunStatus, ScheduledJob, ScheduledJobTarget } from '../../src/types.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

interface ReleaseStub extends ScheduledJobReleasePort {
  calls: {
    preflight: ReleaseStartInput[];
    startRelease: ReleaseStartInput[];
    startRollback: Array<{ releaseId: string; operator?: string }>;
    cancelRelease: string[];
  };
  busy: ReleaseTargetBusyState;
  preflightResult: ReleasePreflightResult;
  startReleaseError?: Error;
  /** 每次 getRun 返回的状态序列；用尽后停在最后一个。 */
  runStatuses: ReleaseRunStatus[];
  runOverrides: Partial<ReleaseRun>;
  startRollbackFailures: number;
}

function makeReleaseStub(): ReleaseStub {
  const stub: ReleaseStub = {
    calls: { preflight: [], startRelease: [], startRollback: [], cancelRelease: [] },
    busy: { busy: false },
    preflightResult: { ok: true, checks: [{ id: 'branch', label: '分支部署成功', status: 'pass', blocking: false }] },
    runStatuses: ['success'],
    runOverrides: {},
    startRollbackFailures: 0,
    isTargetBusy: () => stub.busy,
    preflight: async (input) => { stub.calls.preflight.push(input); return stub.preflightResult; },
    startRelease: async (input) => {
      stub.calls.startRelease.push(input);
      if (stub.startReleaseError) throw stub.startReleaseError;
      return currentRun(stub);
    },
    startRollback: async (releaseId, operator) => {
      stub.calls.startRollback.push({ releaseId, operator });
      if (stub.startRollbackFailures > 0) {
        stub.startRollbackFailures -= 1;
        throw new Error('该发布目标上一次发布（rel_x）已停止但执行体尚未退出，请稍候再发起回滚');
      }
      return { ...currentRun(stub), releaseId: 'rel_rollback' };
    },
    getRun: () => {
      if (stub.runStatuses.length > 1) stub.runStatuses.shift();
      return currentRun(stub);
    },
  };
  return stub;
}

function currentRun(stub: ReleaseStub): ReleaseRun {
  return {
    releaseId: 'rel_test',
    projectId: 'demo',
    branchId: 'b1',
    commitSha: COMMIT_A,
    artifact: { type: 'branch-preview', commitSha: COMMIT_A, branchId: 'b1', branchName: 'main', previewUrl: 'https://preview.test' },
    targetId: 'target-prod',
    planId: 'demo:ssh-script',
    status: stub.runStatuses[0],
    startedAt: '2026-07-29T00:00:00.000Z',
    logs: [],
    seq: 0,
    ...stub.runOverrides,
  };
}

describe('定时发布 · release 动作', () => {
  let tmpDir: string;
  let stateService: StateService;
  let release: ReleaseStub;
  let events: Array<{ type: CdsEventType; data: any }>;
  let service: ScheduledJobService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-sched-release-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    stateService.load();
    stateService.addProject({ id: 'demo', slug: 'demo', name: 'Demo', kind: 'git', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as never);
    stateService.addBranch({
      id: 'b1', projectId: 'demo', branch: 'main', worktreePath: '/tmp/b1', services: {},
      status: 'running', pinnedCommit: COMMIT_A, createdAt: '2026-07-28T00:00:00.000Z',
    } as never);
    stateService.upsertReleaseTarget({
      id: 'target-prod', projectId: 'demo', name: '生产站点', type: 'ssh',
      createdAt: '2026-07-28T00:00:00.000Z', isEnabled: true,
      ssh: { host: '127.0.0.1', port: 22, user: 'deploy', privateKeyRef: 'h1', appPath: '/opt/app', deployCommand: './deploy.sh', healthcheckUrl: 'https://prod.test' },
    } as never);
    stateService.upsertReleaseTarget({
      id: 'target-staging', projectId: 'demo', name: '预发环境', type: 'ssh',
      createdAt: '2026-07-28T00:00:00.000Z', isEnabled: true,
      ssh: { host: '127.0.0.1', port: 22, user: 'deploy', privateKeyRef: 'h1', appPath: '/opt/app', deployCommand: './deploy.sh', healthcheckUrl: 'https://staging.test' },
    } as never);

    release = makeReleaseStub();
    events = [];
    service = new ScheduledJobService({
      stateService,
      shell: new MockShellExecutor(),
      config: { masterPort: 9900, repoRoot: tmpDir },
      release,
      publishEvent: (type, data) => { events.push({ type, data: data as any }); },
      releasePollIntervalMs: 1,
      rollbackRetryIntervalMs: 1,
      sleep: async () => { /* 测试里不真睡 */ },
    });
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function seedSuccessfulRun(targetId: string, commitSha: string, releaseId: string): ReleaseRun {
    return stateService.addReleaseRun({
      releaseId,
      projectId: 'demo',
      branchId: 'b1',
      commitSha,
      artifact: { type: 'branch-preview', commitSha, branchId: 'b1', branchName: 'main', previewUrl: 'https://preview.test' },
      targetId,
      planId: 'demo:ssh-script',
      status: 'success',
      startedAt: new Date(Date.parse('2026-07-29T00:00:00.000Z') + releaseId.length * 1000).toISOString(),
      logs: [],
      seq: 0,
    });
  }

  function makeJob(target: ScheduledJobTarget, overrides: Partial<ScheduledJob> = {}): ScheduledJob {
    const job = service.normalizeJob({
      id: 'job_release',
      projectId: 'demo',
      name: '每日发布',
      enabled: true,
      schedule: { type: 'daily', timeOfDay: '02:00', timezone: 'Asia/Shanghai' },
      actions: [{ ...target, id: 'action_1', name: '发布到生产' }],
      timeoutSeconds: 3600,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    });
    stateService.upsertScheduledJob(job);
    return job;
  }

  const branchTarget = (extra: Partial<Extract<ScheduledJobTarget, { type: 'release' }>> = {}): ScheduledJobTarget => ({
    type: 'release',
    targetId: 'target-prod',
    source: { kind: 'branch', branchId: 'b1' },
    ...extra,
  });

  describe('MAP 主线累计核对', () => {
    const action = { type: 'release', source: { kind: 'branch', branchId: 'b1' }, targetId: 'target-prod' } as const;
    const schedule = { type: 'interval', intervalMinutes: 5 } as const;
    const head = 'c'.repeat(40);
    const repository = 'inernoro/prd_agent';
    const tip = { sha: head, paths: ['prd-admin/src/mobile.ts', 'cds/src/server.ts'], message: '只修复 CDS 检查' };
    const deploy = vi.fn(async () => {});
    const version = vi.fn(async () => true);
    const git = { mainAdvance: vi.fn(async () => tip), includes: vi.fn(async () => true) };
    const workflow = vi.fn(async (_branch: unknown, _sha: string, file: string) => ({ ok: true, message: file, runId: 123 }));
    const evidence: MapMainEvidence = { git, version, workflow, deployPreview: deploy };
    const branch = () => stateService.getBranch('b1')!;
    const target = () => stateService.getReleaseTarget('target-prod')!;
    const runtime = (sha: string) => {
      branch().services = { web: { status: 'running', deployedImage: 'web:sha-' + sha, profileId: 'web' } } as never;
    };
    const tick = async () => {
      const job = stateService.getScheduledJob('job_release')!;
      await service.tick(new Date(job.nextRunAt!));
      return stateService.getScheduledJob(job.id)!.lastScheduledRun;
    };

    beforeEach(() => {
      vi.clearAllMocks();
      Object.assign(stateService.getProject('demo')!, { gitDefaultBranch: 'main', githubRepoFullName: repository,
        githubInstallationId: 3, githubAutoDeploy: true });
      Object.assign(branch(), { pinnedCommit: undefined, githubCommitSha: COMMIT_B, githubRepoFullName: repository,
        githubInstallationId: 3, ciImageStatus: 'ready', ciTargetSha: COMMIT_B });
      runtime(COMMIT_B);
      Object.assign(target(), { environment: 'production', isCanonical: true, projectIdentity: { repository } });
      target().ssh!.healthcheckUrl = 'https://map.example.com/api/version';
      const profiles = [{ id: 'web', buildScope: ['prd-admin/**'], activeDeployMode: 'ci', deployModes: { ci: { prebuilt: true } } }];
      vi.spyOn(stateService, 'getBuildProfilesForProject').mockReturnValue(profiles as never);
      vi.spyOn(stateService, 'getEffectiveProfilesForBranch').mockReturnValue(profiles as never);
      vi.spyOn(stateService, 'getPreviewModeFor').mockReturnValue('multi');
      seedSuccessfulRun('target-prod', COMMIT_A, 'rel_formal');
      service = new ScheduledJobService({
        stateService, shell: new MockShellExecutor(), release, mapMain: evidence,
        publishEvent: (type, data) => { events.push({ type, data }); },
        config: { masterPort: 9900, repoRoot: tmpDir, previewDomain: 'preview.test' }, releasePollIntervalMs: 1,
      });
      makeJob(action, { schedule });
    });

    it('MAP 改动时主线红灯，后续仅 CDS 修复后绿灯，先跟进预览再发布一次同 SHA', async () => {
      workflow.mockResolvedValueOnce({ ok: false, message: 'ci.yml failed', runId: 42 });
      await tick();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
      await tick();
      expect(git.mainAdvance).toHaveBeenCalledWith('demo', COMMIT_A);
      expect(workflow.mock.calls.slice(-3).map(([, sha, file]) => [sha, file]))
        .toEqual(['ci.yml', 'branch-image.yml', 'web-latest-pages.yml'].map(file => [head, file]));
      expect(deploy).toHaveBeenCalledWith('b1', head);
      expect(branch().githubCommitSha).toBe(head);
      expect(branch().ciWorkflowRunUrl).toBe('https://github.com/inernoro/prd_agent/actions/runs/123');
      await tick();
      expect(release.calls.startRelease).toHaveLength(0);
      expect(deploy).toHaveBeenCalledTimes(1);
      branch().lastDeployDispatchAt = '2026-01-01T00:00:00Z';
      runtime(head);
      await tick();
      expect(release.calls.startRelease).toHaveLength(1);
      const input = release.calls.startRelease[0];
      expect(input).toMatchObject({ branchId: 'b1', expectedCommitSha: head, operator: scheduledReleaseOperator('job_release') });
      expect(input.assertDispatchAllowed).not.toThrow();
      branch().pinnedCommit = COMMIT_B;
      expect(input.assertDispatchAllowed).toThrow();
      branch().pinnedCommit = undefined;
      seedSuccessfulRun('target-prod', head, 'rel_formal_new');
      await tick();
      expect(release.calls.startRelease).toHaveLength(1);
    });

    const diskFailure = () => {
      const baseline = stateService.getReleaseRun('rel_formal')!;
      baseline.finishedAt = '2026-07-29T00:01:00.000Z';
      return stateService.addReleaseRun({
        ...baseline, releaseId: 'rel_disk', previousReleaseId: baseline.releaseId, commitSha: COMMIT_B,
        artifact: { ...baseline.artifact, commitSha: COMMIT_B }, status: 'failed',
        startedAt: '2026-07-29T00:02:00.000Z', finishedAt: '2026-07-29T00:03:00.000Z',
        failure: { phase: 'deploy', code: 'runtime.process.crashed', retryable: false,
          owner: 'unknown', summary: 'ssh exec exit=1', evidenceRefs: [] },
        logs: [{ level: 'info', phase: 'deploy', at: '2026-07-29T00:02:15.000Z', seq: 1,
          message: 'ERROR: production release requires at least 4096MB free on /; available=3805MB target=.' }],
      });
    };

    it('磁盘拦截后从线上成功版计算差异，待新提交预览就绪再走完整预检，保留原失败记录', async () => {
      const failed = diskFailure();
      await tick();
      expect(git.mainAdvance).toHaveBeenCalledWith('demo', COMMIT_A);
      expect(git.includes).toHaveBeenCalledWith('demo', COMMIT_A, COMMIT_B);
      expect(git.includes).toHaveBeenCalledWith('demo', COMMIT_B, head);
      expect(version).toHaveBeenCalledWith('demo', COMMIT_A, 'https://map.example.com/api/version');
      expect(deploy).toHaveBeenCalledWith('b1', head);
      expect(release.calls.startRelease).toHaveLength(0);
      branch().lastDeployDispatchAt = '2026-01-01T00:00:00Z';
      runtime(head);
      await tick();
      expect(release.calls.startRelease).toHaveLength(1);
      const input = release.calls.startRelease[0];
      expect(input).toMatchObject({ recoveryDiskMb: 4096, expectedCommitSha: head });
      expect(input.assertDispatchAllowed).not.toThrow();
      expect(failed.status).toBe('failed');
      failed.previousReleaseId = 'wrong';
      expect(input.assertDispatchAllowed).toThrow();
      failed.previousReleaseId = 'rel_formal';
      stateService.addReleaseRun({ ...failed, releaseId: 'rel_intervening', status: 'running',
        startedAt: '2026-07-29T00:04:00.000Z', finishedAt: undefined });
      expect(input.assertDispatchAllowed).toThrow();
    });

    it('不重发磁盘失败的原提交，不跨分叉、红灯、版本不符、审批或预览未就绪自动发布', async () => {
      diskFailure();
      git.mainAdvance.mockResolvedValueOnce({ ...tip, sha: COMMIT_B });
      await tick();
      git.includes.mockResolvedValueOnce(false);
      await tick();
      workflow.mockResolvedValueOnce({ ok: false, message: 'ci.yml failed', runId: 42 });
      await tick();
      version.mockResolvedValueOnce(false);
      await tick();
      expect(deploy).not.toHaveBeenCalled();
      Object.assign(branch(), { githubCommitSha: head, ciTargetSha: head });
      runtime(head);
      target().governance = { required: true, enabledAt: '2026-12-01', enabledBy: 'owner' };
      await tick();
      expect(release.calls.preflight.at(-1)).toMatchObject({ recoveryDiskMb: 4096 });
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('失败原因、回滚、时序、分支或前序回执无法确认时不自动恢复', async () => {
      const failed = diskFailure();
      const original = { ...failed };
      const cases: Partial<ReleaseRun>[] = [
        { previousReleaseId: undefined }, { previousReleaseId: 'other' }, { logs: [] }, { failure: undefined },
        { rollbackOf: 'rel_formal' }, { autoRestoreStartedAt: failed.startedAt }, { status: 'rollback_failed' },
        { branchId: 'other' }, { batchId: 'batch' }, { artifact: { ...failed.artifact, commitSha: COMMIT_A } },
        { finishedAt: undefined }, { startedAt: '2026-07-29T00:00:30.000Z' },
      ];
      for (const change of cases) {
        Object.assign(failed, change);
        await tick();
        for (const key of Object.keys(change) as (keyof ReleaseRun)[]) Object.assign(failed, { [key]: original[key] });
      }
      expect(git.mainAdvance).not.toHaveBeenCalled();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('仅 CDS 净改动、已撤销或提交要求跳过时不推进预览', async () => {
      for (const change of [{ paths: ['cds/src/server.ts'] }, { paths: ['prd-admin/README.md'] }, { paths: [] }, { message: '[skip cds]' }]) {
        git.mainAdvance.mockResolvedValueOnce({ ...tip, ...change });
        await tick();
      }
      expect(workflow).not.toHaveBeenCalled();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('B 镜像构建失败时 A 仍在运行，后续主线 C 全绿时可恢复，失败的预览派发也能再试', async () => {
      runtime(COMMIT_A);
      branch().ciImageStatus = 'failed';
      deploy.mockRejectedValueOnce(new Error('503'));
      await tick();
      expect(deploy).toHaveBeenCalledWith('b1', head);
      expect(branch().lastDeployDispatchStatus).toBe('failed');
      await tick();
      expect(deploy).toHaveBeenCalledTimes(2);
      expect(branch().lastDeployDispatchStatus).toBe('accepted');
      branch().lastDeploymentRunId = 'deploy';
      const run = { branchId: 'b1', projectId: 'demo', status: 'building', commitSha: head };
      vi.spyOn(stateService, 'getDeploymentRun').mockImplementation(() => run as never);
      branch().lastDeployDispatchAt = '2026-01-01T00:00:00Z';
      await tick();
      expect(deploy).toHaveBeenCalledTimes(2);
      run.status = 'failed';
      branch().status = 'error';
      await tick();
      expect(deploy).toHaveBeenCalledTimes(3);
      expect(release.calls.startRelease).toHaveLength(0);
      run.status = 'running';
      branch().status = 'running';
      branch().lastDeployDispatchAt = '2026-01-01T00:00:00Z';
      runtime(head);
      await tick();
      expect(release.calls.startRelease).toHaveLength(1);
      expect(release.calls.startRelease[0].expectedCommitSha).toBe(head);
    });

    it('文档推进展示提交但保留旧 CI 目标时，独立核实祖先，拒绝分叉后再同步预览', async () => {
      branch().githubCommitSha = head;
      runtime(COMMIT_A);
      git.includes.mockResolvedValueOnce(false);
      await tick();
      expect(git.includes).toHaveBeenCalledWith('demo', COMMIT_B, head);
      expect(deploy).not.toHaveBeenCalled();
      await tick();
      expect(git.includes).toHaveBeenCalledWith('demo', COMMIT_A, head);
      expect(deploy).toHaveBeenCalledWith('b1', head);
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('上次部署失败后新提交第一次派发又遭拒绝，旧记录仍可证明是同分支的可恢复失败', async () => {
      branch().status = 'error';
      branch().services = {};
      branch().lastDeploymentRunId = 'failed-b';
      vi.spyOn(stateService, 'getDeploymentRun').mockReturnValue({
        branchId: 'b1', projectId: 'demo', status: 'failed', commitSha: COMMIT_B,
      } as never);
      deploy.mockRejectedValueOnce(new Error('503'));
      await tick();
      expect(branch().githubCommitSha).toBe(head);
      expect(branch().lastDeployDispatchStatus).toBe('failed');
      await tick();
      expect(git.includes).toHaveBeenCalledWith('demo', COMMIT_B, head);
      expect(deploy).toHaveBeenCalledTimes(2);
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('人工确认规则先恢复预览，再通知审批人，始终不自动发正式', async () => {
      makeJob({ ...action, requireApproval: true }, { schedule });
      await tick();
      expect(deploy).toHaveBeenCalledWith('b1', head);
      expect(events).toHaveLength(0);
      runtime(head);
      branch().lastDeployDispatchAt = '2026-01-01T00:00:00Z';
      await tick();
      expect(events).toContainEqual({ type: 'release.schedule.approval-required', data: expect.objectContaining({ commitSha: head }) });
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('试跑、人工触发、正式版本不符、预览分叉或核对期间主线前进均不发', async () => {
      await service.checkTarget(action, 30);
      await service.runJob('job_release', 'manual');
      makeJob({ ...action, dryRun: true }, { schedule });
      await tick();
      makeJob(action, { schedule });
      version.mockResolvedValueOnce(false);
      await tick();
      git.includes.mockResolvedValueOnce(false);
      await tick();
      git.mainAdvance.mockResolvedValueOnce(tip).mockResolvedValueOnce({ ...tip, sha: 'd'.repeat(40) });
      await tick();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('未声明环境的旧正式目标与缺少仓库快照的旧项目都不能退回普通定时发布', async () => {
      delete target().environment;
      expect((await tick())?.status).toBe('skipped');
      delete target().projectIdentity;
      expect((await tick())?.status).toBe('skipped');
      target().environment = 'production';
      expect((await tick())?.status).toBe('skipped');
      expect(version).not.toHaveBeenCalled();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('以正式目标为准，拒绝不合规探针、核对期间的目标变更', async () => {
      for (const bad of ['invalid', 'http://map.example.com/api/version', 'https://map.example.com/',
        'https://user@map.example.com/api/version', 'https://map.example.com/api/version?branch=other']) {
        target().ssh!.healthcheckUrl = bad;
        await tick();
      }
      expect(version).not.toHaveBeenCalled();
      target().ssh!.healthcheckUrl = 'https://production.example.com/api/version';
      version.mockImplementationOnce(async () => {
        target().ssh!.healthcheckUrl = 'https://changed.example.com/api/version';
        return true;
      });
      await tick();
      expect(version).toHaveBeenCalledWith('demo', COMMIT_A, 'https://production.example.com/api/version');
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });

    it('目标级审批预检失败时记为失败并通知，不能以跳过清零', async () => {
      Object.assign(branch(), { githubCommitSha: head, ciTargetSha: head });
      runtime(head);
      target().governance = { required: true, enabledAt: '2026-12-01', enabledBy: 'owner' };
      release.preflightResult = { ok: false, checks: [{ id: 'branch', label: '预览', status: 'fail', message: '未通过', blocking: true }] };
      expect((await tick())?.status).toBe('failed');
      expect(events).toContainEqual({ type: 'release.schedule.approval-required', data: expect.objectContaining({ commitSha: head }) });
      expect(release.calls.startRelease).toHaveLength(0);
      expect(stateService.getScheduledJob('job_release')?.actions?.[0]).not.toHaveProperty('requireApproval', true);
    });

    it('预览已对齐也尊重目标审批、规则停用、失败与回滚', async () => {
      Object.assign(branch(), { githubCommitSha: head, ciTargetSha: head });
      runtime(head);
      target().governance = { required: true, enabledAt: '2026-12-01', enabledBy: 'owner' };
      await tick();
      target().governance = undefined;
      const baseline = stateService.getReleaseRun('rel_formal')!;
      baseline.rollbackOf = 'rel_previous';
      await tick();
      baseline.rollbackOf = undefined;
      baseline.status = 'failed';
      await tick();
      baseline.status = 'success';
      version.mockImplementationOnce(async () => {
        stateService.upsertScheduledJob({ ...stateService.getScheduledJob('job_release')!, enabled: false });
        return true;
      });
      await tick();
      expect(deploy).not.toHaveBeenCalled();
      expect(release.calls.startRelease).toHaveLength(0);
    });
  });

  describe('正常发布', () => {
    it('发起发布并等到终态，run 回写 releaseId 与发布状态', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      makeJob(branchTarget());
      const run = await service.runJob('job_release', 'manual');

      expect(release.calls.startRelease).toHaveLength(1);
      expect(release.calls.startRelease[0]).toMatchObject({ branchId: 'b1', targetId: 'target-prod' });
      // 分支来源刻意不钳制版本（语义就是「发这个分支的最新版」）。
      expect(release.calls.startRelease[0].expectedCommitSha).toBeUndefined();
      expect(release.calls.startRelease[0].operator).toBe(scheduledReleaseOperator('job_release'));
      expect(run.status).toBe('success');
      expect(run.releaseId).toBe('rel_test');
      expect(run.releaseStatus).toBe('success');
    });

    it('startRelease 抛错时任务失败并保留原文', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.startReleaseError = new Error('发布前检查未通过: 上线地址可访问');
      makeJob(branchTarget());
      const run = await service.runJob('job_release', 'manual');
      expect(run.status).toBe('failed');
      expect(run.error).toContain('上线地址可访问');
    });

    it('发布终态为 failed 时任务失败', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.runStatuses = ['failed'];
      release.runOverrides = { errorMessage: '门禁未通过：gateway_route_self_test 401' };
      makeJob(branchTarget());
      const run = await service.runJob('job_release', 'manual');
      expect(run.status).toBe('failed');
      expect(run.error).toContain('gateway_route_self_test');
      expect(run.releaseStatus).toBe('failed');
    });
  });

  describe('跳过语义（skipped，不是 failed）', () => {
    it('目标忙时不发布，记 skipped 并写明原因', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.busy = { busy: true, kind: 'in-flight', releaseId: 'rel_busy', reason: '该发布目标已有进行中的发布（rel_busy，状态 running）' };
      makeJob(branchTarget());
      const run = await service.runJob('job_release', 'manual');

      expect(release.calls.startRelease).toHaveLength(0);
      expect(run.status).toBe('skipped');
      expect(run.error).toBeUndefined();
      expect(run.log).toContain('rel_busy');
    });

    it('反向断言：判据说不忙时必须真的发布（防止用例空跑）', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.busy = { busy: false };
      makeJob(branchTarget());
      const run = await service.runJob('job_release', 'manual');
      expect(release.calls.startRelease).toHaveLength(1);
      expect(run.status).toBe('success');
    });

    it('skipWhenUnchanged 且目标已在该版本时零调用并 skipped', async () => {
      seedSuccessfulRun('target-prod', COMMIT_A, 'rel_seed');
      makeJob(branchTarget({ skipWhenUnchanged: true }));
      const run = await service.runJob('job_release', 'manual');

      expect(release.calls.startRelease).toHaveLength(0);
      expect(run.status).toBe('skipped');
      expect(run.log).toContain(COMMIT_A);
    });

    it('反向断言：版本不同则照常发布', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      makeJob(branchTarget({ skipWhenUnchanged: true }));
      const run = await service.runJob('job_release', 'manual');
      expect(release.calls.startRelease).toHaveLength(1);
      expect(run.status).toBe('success');
    });
  });

  describe('多动作整单语义', () => {
    it('release 被跳过时后续 http 动作零调用且整单 skipped', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.busy = { busy: true, reason: '目标正忙' };
      let httpCalls = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => { httpCalls += 1; return new Response('ok', { status: 200 }); }) as typeof fetch;
      try {
        makeJob(branchTarget(), {
          actions: [
            { ...(branchTarget() as any), id: 'action_1', name: '发布到生产' },
            { type: 'http', method: 'POST', url: 'https://hook.test/notify', id: 'action_2', name: '通知' },
          ],
        });
        const run = await service.runJob('job_release', 'manual');
        expect(run.status).toBe('skipped');
        expect(httpCalls).toBe(0);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('release 失败时后续 http 动作零调用且整单 failed', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.runStatuses = ['failed'];
      let httpCalls = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => { httpCalls += 1; return new Response('ok', { status: 200 }); }) as typeof fetch;
      try {
        makeJob(branchTarget(), {
          actions: [
            { ...(branchTarget() as any), id: 'action_1', name: '发布到生产' },
            { type: 'http', method: 'POST', url: 'https://hook.test/notify', id: 'action_2', name: '通知' },
          ],
        });
        const run = await service.runJob('job_release', 'manual');
        expect(run.status).toBe('failed');
        expect(httpCalls).toBe(0);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it('等待超时只记账，绝不取消别人的发布', async () => {
    seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
    release.runStatuses = ['running'];
    makeJob(branchTarget(), { timeoutSeconds: 1 });
    const run = await service.runJob('job_release', 'manual');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('rel_test');
    expect(run.error).toContain('发布中心');
    expect(release.calls.cancelRelease).toHaveLength(0);
  });

  describe('试运行（安全红线）', () => {
    it('checkTarget 只跑预检，绝不发布', async () => {
      const result = await service.checkTarget(branchTarget(), 60);
      expect(release.calls.preflight).toHaveLength(1);
      expect(release.calls.startRelease).toHaveLength(0);
      expect(result.log.split('\n')[0]).toContain('未发布');
      expect(result.ok).toBe(true);
    });

    it('预检不通过时试运行如实报失败', async () => {
      release.preflightResult = {
        ok: false,
        checks: [{ id: 'healthcheck', label: '上线地址可访问', status: 'fail', blocking: true, message: '连接超时' }],
      };
      const result = await service.checkTarget(branchTarget(), 60);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('上线地址可访问');
      expect(release.calls.startRelease).toHaveLength(0);
    });
  });

  describe('promote 来源解析', () => {
    it('取源环境最新一次成功 run，并把 commit 作为 expectedCommitSha 传出', async () => {
      seedSuccessfulRun('target-staging', COMMIT_B, 'rel_old');
      seedSuccessfulRun('target-staging', COMMIT_A, 'rel_newer_one');
      makeJob({ type: 'release', targetId: 'target-prod', source: { kind: 'promote', fromTargetId: 'target-staging' } });

      const run = await service.runJob('job_release', 'manual');
      expect(run.status).toBe('success');
      expect(release.calls.startRelease).toHaveLength(1);
      // rel_newer_one 的 startedAt 更晚（种子函数按 id 长度递增），它才是「正在跑的那一版」。
      expect(release.calls.startRelease[0].expectedCommitSha).toBe(COMMIT_A);
      expect(release.calls.startRelease[0].previewUrl).toBe('https://preview.test');
    });

    it('源环境没有成功版本时直接失败，绝不退化成发分支最新', async () => {
      makeJob({ type: 'release', targetId: 'target-prod', source: { kind: 'promote', fromTargetId: 'target-staging' } });
      const run = await service.runJob('job_release', 'manual');
      expect(run.status).toBe('failed');
      expect(run.error).toContain('尚无成功版本');
      expect(release.calls.startRelease).toHaveLength(0);
    });
  });

  describe('失败自动回滚', () => {
    beforeEach(() => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.runStatuses = ['failed'];
    });

    it('rollbackOnFailure 且未自动恢复过时发起回滚', async () => {
      makeJob(branchTarget({ rollbackOnFailure: true }));
      const run = await service.runJob('job_release', 'manual');
      expect(release.calls.startRollback).toHaveLength(1);
      expect(run.log).toContain('rel_rollback');
    });

    it('发布侧已自动恢复过时不重复回滚', async () => {
      release.runOverrides = { autoRestoredAt: '2026-07-29T01:00:00.000Z' };
      makeJob(branchTarget({ rollbackOnFailure: true }));
      const run = await service.runJob('job_release', 'manual');
      expect(release.calls.startRollback).toHaveLength(0);
      expect(run.log).toContain('跳过重复回滚');
    });

    it('撞上 settling 时退避重试，最终成功', async () => {
      release.startRollbackFailures = 2;
      makeJob(branchTarget({ rollbackOnFailure: true }));
      const run = await service.runJob('job_release', 'manual');
      expect(release.calls.startRollback).toHaveLength(3);
      expect(run.log).toContain('已发起自动回滚');
    });
  });

  describe('人工确认与自动停用', () => {
    it('requireApproval 的规则永不自动发布，只跑预检并发一条待确认通知', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      makeJob(branchTarget({ requireApproval: true }));
      const run = await service.runJob('job_release', 'manual');

      expect(release.calls.startRelease).toHaveLength(0);
      expect(release.calls.preflight).toHaveLength(1);
      expect(run.status).toBe('skipped');
      expect(events.map((e) => e.type)).toContain('release.schedule.approval-required');
      const notice = events.find((e) => e.type === 'release.schedule.approval-required')!;
      expect(notice.data.targetId).toBe('target-prod');
      expect(notice.data.projectId).toBe('demo');
    });

    it('连续失败达阈值后自动停用规则并发通知', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.startReleaseError = new Error('SSH 连接失败');
      makeJob(branchTarget());

      for (let i = 0; i < RELEASE_JOB_FAILURE_DISABLE_THRESHOLD; i += 1) {
        const run = await service.runJob('job_release', 'manual');
        expect(run.status).toBe('failed');
      }

      const job = stateService.getScheduledJob('job_release')!;
      expect(job.enabled).toBe(false);
      expect(job.consecutiveFailureCount).toBe(RELEASE_JOB_FAILURE_DISABLE_THRESHOLD);
      expect(job.autoDisabledReason).toContain('自动停用');
      // 停用后不能还排着下一次运行，否则「自动停用」等于没停。
      expect(job.nextRunAt).toBeNull();
      expect(events.map((e) => e.type)).toContain('release.schedule.disabled');
    });

    it('中途成功会清零连续失败计数，规则不会被误关', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.startReleaseError = new Error('SSH 连接失败');
      makeJob(branchTarget());
      await service.runJob('job_release', 'manual');
      expect(stateService.getScheduledJob('job_release')!.consecutiveFailureCount).toBe(1);

      release.startReleaseError = undefined;
      await service.runJob('job_release', 'manual');
      const job = stateService.getScheduledJob('job_release')!;
      expect(job.consecutiveFailureCount).toBe(0);
      expect(job.enabled).toBe(true);
    });

    it('跳过不算失败，不会把规则推向自动停用', async () => {
      seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
      release.busy = { busy: true, reason: '目标正忙' };
      makeJob(branchTarget());
      for (let i = 0; i < RELEASE_JOB_FAILURE_DISABLE_THRESHOLD + 1; i += 1) {
        await service.runJob('job_release', 'manual');
      }
      const job = stateService.getScheduledJob('job_release')!;
      expect(job.enabled).toBe(true);
      expect(job.consecutiveFailureCount).toBe(0);
    });
  });

  it('release 动作经 normalizeJob → 落库 → 读回后仍在（白名单静默丢失守卫）', async () => {
    makeJob(branchTarget({ rollbackOnFailure: true, skipWhenUnchanged: true }));
    const reloaded = stateService.listScheduledJobs('demo').find((job) => job.id === 'job_release')!;
    expect(reloaded.actions).toHaveLength(1);
    const action = reloaded.actions![0];
    expect(action.type).toBe('release');
    if (action.type !== 'release') throw new Error('release 动作被静默过滤掉了');
    expect(action.targetId).toBe('target-prod');
    expect(action.source).toEqual({ kind: 'branch', branchId: 'b1' });
    expect(action.rollbackOnFailure).toBe(true);
    expect(action.skipWhenUnchanged).toBe(true);
    expect(action.name).toBe('发布到生产');
  });

  it('release 动作强制零重试（一次生产部署失败不自动重放）', async () => {
    seedSuccessfulRun('target-prod', COMMIT_B, 'rel_seed');
    release.startReleaseError = new Error('SSH 连接失败');
    makeJob(branchTarget(), { retryCount: 5 });
    await service.runJob('job_release', 'manual');
    expect(release.calls.startRelease).toHaveLength(1);
  });
});
