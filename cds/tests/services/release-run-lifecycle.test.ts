import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReleaseService,
  RELEASE_HEARTBEAT_STALE_MS,
  assertReleaseRunTransition,
  canTransitionReleaseRun,
  classifyReleaseFailure,
  isReleaseRunInFlight,
  isReleaseRunTerminal,
  type ReleaseServiceOptions,
  type ReleaseSshExecRequest,
  type ReleaseSshExecutor,
} from '../../src/services/release-service.js';
import { ReleaseGovernanceService } from '../../src/services/release-governance.js';
import { ReleaseOrderService } from '../../src/services/release-order-service.js';
import { openLocalReleaseOrderStore } from '../../src/services/release-order-store.js';
import { ReleaseGovernanceGit } from '../../src/services/release-governance-git.js';
import { StateService } from '../../src/services/state.js';
import type { ReleaseRun, ReleaseRunStatus, ReleaseTarget } from '../../src/types.js';

/**
 * CDS 发布系统阶段一（止血）回归。
 *
 * 病根：发布执行体是一个不受管的内存 Promise（`void this.runRelease(...)`）。
 * CDS 自更新或重启把它连同进程一起抹掉，ReleaseRun 永远停在 running；而在途守卫
 * 会因此拒绝该目标的一切新发布，且当时既没有取消、没有执行超时、也没有心跳收割
 * ——这个发布目标从此发不出去，只能改库。自更新是 CDS 的日常操作，不是理论风险。
 *
 * 本套件把「不再卡死」钉成回归：心跳 / 中断收敛 / 执行超时 / 取消 / 状态机 / 结构化失败。
 */

const DEPLOY_COMMAND = "CDS_LOCAL_PROD_DIR='/opt/app-prod/current' '/opt/cds/current/scripts/local-prod-release.sh'";

/** 真正的发布命令（含注入的 CDS_RELEASE_ID 环境变量）；其余都是预检探测。 */
function isDeployCommand(command: string): boolean {
  return command.includes('CDS_RELEASE_ID=');
}

/** 一直挂着直到被中止 —— 模拟远端脚本卡死 / 长静默构建阶段。 */
function hangUntilAborted(req: ReleaseSshExecRequest): Promise<string> {
  return new Promise<string>((_resolve, reject) => {
    const fail = () => reject(req.signal.reason instanceof Error
      ? req.signal.reason
      : new Error(String(req.signal.reason)));
    if (req.signal.aborted) return fail();
    req.signal.addEventListener('abort', fail, { once: true });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor 超时：期望的状态一直没有出现');
}

describe('ReleaseService 阶段一止血', () => {
  let stateDir: string;
  let stateService: StateService;
  let healthServer: http.Server;
  let healthUrl: string;
  const services: ReleaseService[] = [];

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-release-run-'));
    stateService = new StateService(path.join(stateDir, 'state.json'));
    stateService.load();
    stateService.addProject({ id: 'p1', slug: 'p1', name: 'P1' } as never);
    stateService.addBranch({
      id: 'b1',
      projectId: 'p1',
      branch: 'main',
      worktreePath: '/tmp/b1',
      services: {},
      status: 'running',
      pinnedCommit: 'a'.repeat(40),
      createdAt: '2026-07-28T00:00:00.000Z',
    } as never);
    stateService.addRemoteHost({
      id: 'host-prod',
      name: '生产主机',
      host: '127.0.0.1',
      sshPort: 22,
      sshUser: 'deploy',
      // 无 CDS_SECRET_KEY 时 sealToken 是 no-op，明文即可被 unsealToken 读回。
      sshPrivateKeyEncrypted: 'PLAINTEXT-TEST-KEY',
      sshPrivateKeyFingerprint: 'deadbeefdeadbeef',
      tags: [],
      isEnabled: true,
      createdAt: '2026-07-28T00:00:00.000Z',
    } as never);

    healthServer = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
    healthUrl = `http://127.0.0.1:${(healthServer.address() as AddressInfo).port}/healthz`;
    stateService.upsertReleaseTarget(releaseTarget(healthUrl));
  });

  afterEach(async () => {
    // 把仍在途的执行体收掉，避免挂起的 Promise 与心跳定时器泄漏到下一个用例。
    for (const service of services.splice(0)) {
      for (const run of stateService.getReleaseRuns()) {
        if (isReleaseRunInFlight(run)) service.cancelRelease(run.releaseId, 'test-teardown');
      }
    }
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    await stateService.flush();
    if (fs.existsSync(stateDir)) fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function releaseTarget(healthcheckUrl: string): ReleaseTarget {
    return {
      id: 'target-prod',
      projectId: 'p1',
      name: '生产站点',
      type: 'ssh',
      createdAt: '2026-07-28T00:00:00.000Z',
      isEnabled: true,
      ssh: {
        host: '127.0.0.1',
        port: 22,
        user: 'deploy',
        privateKeyRef: 'host-prod',
        appPath: '/opt/app-prod/current',
        deployCommand: DEPLOY_COMMAND,
        healthcheckUrl,
      },
    };
  }

  function createService(
    deployHandler: (req: ReleaseSshExecRequest) => Promise<string>,
    options: ReleaseServiceOptions = {},
  ): { service: ReleaseService; calls: ReleaseSshExecRequest[] } {
    const calls: ReleaseSshExecRequest[] = [];
    const sshExecutor: ReleaseSshExecutor = async (req) => {
      calls.push(req);
      if (!isDeployCommand(req.command)) return 'cds-release-connect-ok';
      return deployHandler(req);
    };
    const service = new ReleaseService(stateService, { sshExecutor, ...options });
    services.push(service);
    return { service, calls };
  }

  function seedRun(overrides: Partial<ReleaseRun> & { releaseId: string; status: ReleaseRunStatus }): ReleaseRun {
    const startedAt = overrides.startedAt || new Date().toISOString();
    return stateService.addReleaseRun({
      projectId: 'p1',
      branchId: 'b1',
      commitSha: 'a'.repeat(40),
      artifact: { type: 'branch-preview', commitSha: 'a'.repeat(40), branchId: 'b1', branchName: 'main' },
      targetId: 'target-prod',
      planId: 'p1:ssh-script',
      startedAt,
      logs: [],
      seq: 0,
      ...overrides,
    });
  }

  function start(service: ReleaseService): Promise<ReleaseRun> {
    return service.startRelease({
      branchId: 'b1',
      targetId: 'target-prod',
      operator: 'tester',
      previewUrl: 'https://preview.example.test',
    });
  }

  it.each(['发布', '回滚'])('%s 在保存期间被取消或换目标时不派发执行器', async action => {
    const { service, calls } = createService(async () => 'unused');
    const target = releaseTarget(healthUrl);
    target.ssh!.rollbackCommand = './rollback.sh';
    stateService.upsertReleaseTarget(target);
    seedRun({ releaseId: 'previous', status: 'success' });
    seedRun({ releaseId: 'current', status: 'success', previousReleaseId: 'previous' });
    let runId = '';
    service.onRunStarted(run => { runId = run.releaseId; });
    const flush = stateService.flush.bind(stateService);
    const gate = vi.spyOn(stateService, 'flush').mockImplementation(async id => {
      if (!runId) return flush(id);
      expect(id).toBe('p1');
      if (action === '回滚') expect(service.cancelRelease(runId, 'tester').ok).toBe(true);
      else stateService.upsertReleaseTarget({ ...target, ssh: { ...target.ssh!, host: 'changed.invalid' } });
    });
    try {
      const outcome = action === '回滚' ? service.startRollback('current', 'tester', 'previous') : start(service);
      await expect(outcome).rejects.toThrow(/状态已变更|配置已变化/);
      expect(runId).toBeTruthy();
      expect(calls.filter(req => isDeployCommand(req.command) || req.command.includes('./rollback.sh'))).toEqual([]);
    } finally { gate.mockRestore(); }
  });

  it.each([
    ['发布', false], ['发布', true], ['回滚', false], ['回滚', true],
  ] as const)('%s 记录已关联、仍在落盘时取消，是否一起停为 %s', async (action, alsoRunning) => {
    const { service, calls } = createService(async () => 'deployed');
    const target = releaseTarget(healthUrl);
    target.ssh!.rollbackCommand = './rollback.sh';
    stateService.upsertReleaseTarget(target);
    const sha = 'a'.repeat(40);
    seedRun({ releaseId: 'previous', status: 'success', startedAt: '2026-01-01T00:00:00Z' });
    seedRun({ releaseId: 'current', status: 'success', previousReleaseId: 'previous', commitSha: 'b'.repeat(40),
      artifact: { type: 'branch-preview', commitSha: 'b'.repeat(40), branchId: 'b1', branchName: 'main', previewUrl: 'https://preview.example.test' } });
    const store = openLocalReleaseOrderStore(path.join(stateDir, 'orders.json'));
    const orders = new ReleaseOrderService(stateService, store, service, undefined);
    const advance = vi.spyOn(orders, 'advance');
    const cancel = vi.spyOn(service, 'cancelRelease');
    let resume = () => {};
    const saved = new Promise<void>(resolve => { resume = resolve; });
    const flush = stateService.flush.bind(stateService);
    let saving = false;
    service.onRunStarted(() => {
      vi.spyOn(stateService, 'flush').mockImplementationOnce(async id => {
        saving = true;
        await saved;
        return flush(id);
      });
    });
    try {
      const order = action === '回滚'
        ? await orders.createRollback({ targetId: target.id, commitSha: sha, operator: 'tester' })
        : await orders.create({ projectId: 'p1', commitSha: sha, waves: [[target.id]], observeMin: 0, trigger: 'manual', operator: 'tester' });
      const current = () => orders.get(order.id).waves[0].items[0];
      await waitFor(() => saving || !!current().error);
      expect(current().error).toBeUndefined();
      expect(current().runId).toBeTruthy();
      expect(current().state).toBe('starting');
      await orders.cancel(order.id, 'user:2:wu', alsoRunning);
      expect(current().state).toBe(alsoRunning ? 'cancelled' : 'starting');
      resume();
      await advance.mock.results[0].value;
      await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(current().runId!)!.status));
      expect(cancel).toHaveBeenCalledTimes(alsoRunning ? 1 : 0);
      if (alsoRunning) expect(cancel).toHaveBeenCalledWith(current().runId, 'user:2:wu');
      expect(calls.filter(req => isDeployCommand(req.command) || req.command.includes('./rollback.sh'))).toHaveLength(alsoRunning ? 0 : 1);
    } finally {
      resume();
      await orders.stop();
      await store.close();
    }
  });

  it('生产入口已有 503 时允许发布，并保留故障证据', async () => {
    seedRun({ releaseId: 'rel_previous', status: 'success' });
    healthServer.removeAllListeners('request');
    healthServer.on('request', (_req, res) => { res.writeHead(503); res.end('unavailable'); });
    const { service, calls } = createService(async () => 'deployed');
    const run = await start(service);
    const stored = stateService.getReleasePreflight(run.preflightId!);
    expect(stored?.checks.find((check) => check.id === 'healthcheck')).toMatchObject({
      status: 'warn', blocking: false, message: expect.stringContaining('HTTP 503'),
    });
    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status));
    expect(calls.filter((call) => isDeployCommand(call.command))).toHaveLength(1);
    expect(stateService.getReleaseRun(run.releaseId)?.status).toBe('failed');
  });

  it('强制发布只对受支持的正式目标生效并固定具体版本', async () => {
    const { service } = createService(async () => 'deployed');
    await expect(service.startRelease({
      branchId: 'b1', targetId: 'target-prod', expectedCommitSha: 'a'.repeat(40), forceReason: '修复依赖',
    })).rejects.toThrow('支持此模式的生产目标');
    const target = releaseTarget(healthUrl);
    stateService.upsertReleaseTarget({ ...target, environment: 'production', ssh: {
      ...target.ssh!, deployCommand: './exec_dep.sh --commit "$CDS_COMMIT_SHA"',
    } });
    await expect(service.startRelease({
      branchId: 'b1', targetId: 'target-prod', forceReason: '修复依赖',
    })).rejects.toThrow('完整提交 SHA');
    expect(stateService.getReleaseRuns()).toHaveLength(0);
  });

  it.each(['hotfix/share', 'codex/hotfix-share-prod'])('审批服务不可用时在预检前拒绝热修 %s', async (branch) => {
    stateService.addBranch({ ...stateService.getBranch('b1')!, id: 'hotfix-test', branch });
    stateService.upsertReleaseTarget({ ...releaseTarget(healthUrl), environment: 'production' });
    const { service, calls } = createService(async () => 'deployed');
    await expect(service.startRelease({ branchId: 'hotfix-test', targetId: 'target-prod', expectedCommitSha: 'a'.repeat(40) }))
      .rejects.toThrow('生产热修需要人工确认');
    expect(calls).toHaveLength(0);
    expect(stateService.getReleaseRuns()).toHaveLength(0);
  });

  it('普通热修入口再次读取同提交 CI，旧预检通过后 CI 转红也不允许部署', async () => {
    const sha = 'a'.repeat(40);
    const reviewer = 'user:reviewer:Reviewer';
    const operator = 'ai:key:hotfix-test';
    const branch = { ...stateService.getBranch('b1')!, id: 'hotfix-test', branch: 'hotfix/share' };
    stateService.addBranch(branch);
    stateService.upsertReleaseTarget({ ...releaseTarget(healthUrl), environment: 'production' });
    const git = new ReleaseGovernanceGit(() => stateDir, () => 'main');
    vi.spyOn(git, 'inspect').mockResolvedValue({ projectId: 'p1', candidateSha: sha, mainSha: sha,
      checkedAt: new Date().toISOString(), status: 'clean', changedPaths: [], conflicts: [], includesBaseline: true });
    const governance = new ReleaseGovernanceService(stateService, git);
    const approval = await governance.request({ targetId: 'target-prod', branchId: branch.id, kind: 'single', actor: operator,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: '修复生产分享导航点击问题' });
    await governance.decide(approval.id, 'approved', reviewer, '已核对版本与范围');
    const verifyProjectCI = vi.fn().mockResolvedValueOnce({ ok: true, message: 'CI 通过' })
      .mockResolvedValueOnce({ ok: false, message: '同提交最新 CI 失败' });
    const { service, calls } = createService(async () => 'deployed', { governance, verifyProjectCI });
    const input = { branchId: branch.id, targetId: 'target-prod', operator,
      previewUrl: 'https://preview.example.test', expectedCommitSha: sha, authorizationId: approval.id };
    const preflight = await service.preflight(input);
    expect(preflight.ok).toBe(true);
    await expect(service.startRelease({ ...input, preflightId: preflight.preflightId }))
      .rejects.toThrow('同提交最新 CI 失败');
    expect(verifyProjectCI).toHaveBeenCalledTimes(2);
    expect(verifyProjectCI).toHaveBeenLastCalledWith(expect.objectContaining({ branch: branch.branch }), sha, { mode: 'project-script' });
    expect(calls.some(call => isDeployCommand(call.command))).toBe(false);
    expect(stateService.getReleaseRuns()).toHaveLength(0);
    const normal = await service.startRelease({ ...input, branchId: 'b1', authorizationId: undefined });
    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(normal.releaseId)!.status));
    expect(normal.governance).toBeUndefined();
    expect(calls.filter(call => isDeployCommand(call.command))).toHaveLength(1);
  });

  it.each([
    { branchName: 'main', event: undefined, retryMessage: '等待该提交的 Branch Image 完成' },
    { branchName: 'hotfix/recovery', event: undefined, retryMessage: '等待该提交的 Branch Image 完成' },
    { branchName: 'codex/hotfix-recovery', event: undefined, retryMessage: '等待该提交的 Branch Image 完成' },
    { branchName: 'feature/recovery', event: 'workflow_dispatch', retryMessage: '为同一提交构建完整镜像组' },
  ])('强制热修从 $branchName 验证完整镜像并记录回滚回执', async ({ branchName, event, retryMessage }) => {
    stateService.updateProject('p1', { githubRepoFullName: 'owner/map' });
    const target = releaseTarget(healthUrl);
    const reviewer = 'user:reviewer:Reviewer';
    const operator = 'ai:key:hotfix-test';
    const main = stateService.getBranch('b1')!;
    const branch = branchName === 'main' ? main : { ...main, id: 'force-source', branch: branchName };
    if (branch !== main) stateService.addBranch(branch);
    stateService.upsertReleaseTarget({ ...target, environment: 'production', ssh: {
      ...target.ssh!, deployCommand: './exec_dep.sh --commit "$CDS_COMMIT_SHA"',
    } });
    const sha = 'a'.repeat(40);
    const git = new ReleaseGovernanceGit(() => stateDir, () => 'main');
    vi.spyOn(git, 'inspect').mockResolvedValue({ projectId: 'p1', candidateSha: sha, mainSha: sha,
      checkedAt: new Date().toISOString(), status: 'clean', changedPaths: [], conflicts: [], includesBaseline: true });
    const governance = new ReleaseGovernanceService(stateService, git);
    const approval = await governance.request({ targetId: 'target-prod', branchId: branch.id, kind: 'single', actor: operator, productionHotfix: true,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: '恢复外部依赖中断后的业务' });
    await governance.decide(approval.id, 'approved', reviewer, '已核对版本与范围');
    const dispatched: string[] = [];
    const readiness: string[] = [];
    let completeBundle = false;
    const service = new ReleaseService(stateService, {
      governance,
      verifyProjectCI: async (_branch, _sha, strategy, actualEvent) => ({
        ok: strategy.ciWorkflowFile !== 'branch-image.yml' || (actualEvent === event && completeBundle),
        message: '构建状态已核对',
      }),
      sshExecutor: async (req) => {
        if (req.command.includes('CDS_REPO_ORIGIN=')) return 'CDS_REPO_ORIGIN=https://github.com/owner/map.git\n';
        if (req.command.includes('label=com.docker.compose.service=llmgw-serve')) {
          readiness.push(req.command);
          return '{"status":503,"components":["scenario-capability"]}';
        }
        if (!isDeployCommand(req.command)) return 'ok';
        expect(req.beforeExec).toBeTypeOf('function');
        req.beforeExec?.();
        dispatched.push(req.command);
        req.onOutput('warn', 'CDS_RELEASE_ROLL');
        req.onOutput('info', 'CDS_RELEASE_ROLLBACK=ver');
        req.onOutput('warn', 'BACK=started\r');
        req.onOutput('warn', '\n');
        req.onOutput('info', 'ified');
        throw new Error('入口版本不一致');
      },
    });
    services.push(service);
    const input = {
      branchId: branch.id, targetId: 'target-prod', previewUrl: 'https://preview.example.test',
      expectedCommitSha: sha, forceReason: '恢复外部依赖中断后的业务', operator, authorizationId: approval.id,
    };
    await expect(service.startRelease(input)).rejects.toThrow(retryMessage);
    expect(dispatched).toHaveLength(0);
    readiness.length = 0;
    completeBundle = true;
    const run = await service.startRelease(input);
    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status));
    expect(dispatched).toHaveLength(1);
    expect(readiness).toHaveLength(1);
    expect(readiness[0]).toContain('http://127.0.0.1:8091/gw/v1/readyz');
    expect(readiness[0]).not.toContain(new URL(healthUrl).host);
    expect(stateService.getReleasePreflight(run.preflightId!)?.checks).toContainEqual(expect.objectContaining({
      id: 'map-readiness', status: 'warn', blocking: false, message: expect.stringContaining('scenario-capability'),
    }));
    expect(dispatched[0]).toContain("CDS_RELEASE_FORCE_EXTERNAL='1'");
    expect(stateService.getReleaseRun(run.releaseId)).toMatchObject({
      productionHotfix: true, governance: { approvedBy: reviewer, authorizationId: approval.id },
      forceReason: '恢复外部依赖中断后的业务', status: 'failed',
      autoRestoreStartedAt: expect.any(String), autoRestoredAt: expect.any(String),
    });
  });

  // ── 版本钳制 expectedCommitSha（「原样提升」成立的前提） ────────────────

  describe('expectedCommitSha 版本钳制', () => {
    it('与分支当前 commit 不一致时 fail-closed，且不建 ReleaseRun', async () => {
      const { service, calls } = createService(async () => 'deployed');
      await expect(service.startRelease({
        branchId: 'b1',
        targetId: 'target-prod',
        operator: 'tester',
        previewUrl: 'https://preview.example.test',
        expectedCommitSha: 'c'.repeat(40),
      })).rejects.toThrow(/已前进到|不一致/);
      expect(stateService.getReleaseRuns({ targetId: 'target-prod' })).toHaveLength(0);
      expect(calls.filter(call => isDeployCommand(call.command))).toHaveLength(0);
    });

    it('一致时正常放行', async () => {
      const { service } = createService(async () => 'deployed');
      const run = await service.startRelease({
        branchId: 'b1',
        targetId: 'target-prod',
        operator: 'tester',
        previewUrl: 'https://preview.example.test',
        expectedCommitSha: 'a'.repeat(40),
      });
      expect(run.commitSha).toBe('a'.repeat(40));
    });

    it('不传时行为与现状完全一致（存量路径零回归）', async () => {
      const { service } = createService(async () => 'deployed');
      const run = await start(service);
      expect(run.releaseId).toMatch(/^rel_/);
      expect(run.commitSha).toBe('a'.repeat(40));
    });
  });

  // ── 中断收敛（本阶段最重要的一件事） ────────────────────────────────────

  it('CDS 发布中途重启：心跳过期的 run 收敛为失败，该发布目标可以再次发布', async () => {
    const stale = new Date(Date.now() - RELEASE_HEARTBEAT_STALE_MS - 60_000).toISOString();
    seedRun({ releaseId: 'rel_zombie', status: 'running', startedAt: stale, heartbeatAt: stale });

    // 修复前：在途守卫看到这条永远停在 running 的 run，拒绝一切新发布 —— 目标被永久锁死。
    const { service } = createService(async () => 'deployed');
    const run = await start(service);
    expect(run.releaseId).not.toBe('rel_zombie');

    const zombie = stateService.getReleaseRun('rel_zombie')!;
    expect(zombie.status).toBe('failed');
    expect(zombie.finishedAt).toBeTruthy();
    expect(zombie.failure?.code).toBe('release.interrupted');
    expect(zombie.failure?.owner).toBe('cds');
    expect(zombie.failure?.retryable).toBe(true);
    expect(zombie.failure?.suggestedAction).toBeTruthy();
    expect(zombie.errorMessage).toContain('CDS 重启导致执行体丢失');
  });

  it('reconcileInterruptedReleases 只收心跳过期的非终态 run', () => {
    const stale = new Date(Date.now() - RELEASE_HEARTBEAT_STALE_MS - 1_000).toISOString();
    const fresh = new Date().toISOString();
    seedRun({ releaseId: 'rel_stale', status: 'running', startedAt: stale, heartbeatAt: stale });
    seedRun({ releaseId: 'rel_fresh', status: 'running', startedAt: fresh, heartbeatAt: fresh });
    seedRun({ releaseId: 'rel_done', status: 'success', startedAt: stale, heartbeatAt: stale });
    seedRun({ releaseId: 'rel_rollback', status: 'rollback_running', startedAt: stale, heartbeatAt: stale });
    // 存量 run 没有 heartbeatAt：按 startedAt 判定，同样要被收掉。
    seedRun({ releaseId: 'rel_legacy', status: 'healthchecking', startedAt: stale });

    const { service } = createService(async () => 'deployed');
    expect(service.reconcileInterruptedReleases()).toEqual({ reconciled: 3 });

    expect(stateService.getReleaseRun('rel_stale')?.status).toBe('failed');
    expect(stateService.getReleaseRun('rel_legacy')?.status).toBe('failed');
    // 回滚 run 收敛到回滚侧的终态，不会串到 failed。
    expect(stateService.getReleaseRun('rel_rollback')?.status).toBe('rollback_failed');
    expect(stateService.getReleaseRun('rel_fresh')?.status).toBe('running');
    expect(stateService.getReleaseRun('rel_done')?.status).toBe('success');

    // 幂等：再收一轮没有可收的了。
    expect(service.reconcileInterruptedReleases()).toEqual({ reconciled: 0 });
  });

  it('状态怪异的存量 run 也能被收割器终态化，不会把目标永久锁死', async () => {
    const stale = new Date(Date.now() - RELEASE_HEARTBEAT_STALE_MS - 60_000).toISOString();
    // 未登记状态（例如已删除的历史状态 prechecking）没有合法转移边；收割器是
    // 「目标发不出去」的最后一道闸，遇到这种记录必须强制终态化而不是放弃。
    seedRun({ releaseId: 'rel_legacy_status', status: 'prechecking' as ReleaseRunStatus, startedAt: stale, heartbeatAt: stale });

    const { service } = createService(async () => 'deployed');
    expect(service.reconcileInterruptedReleases()).toEqual({ reconciled: 1 });
    expect(stateService.getReleaseRun('rel_legacy_status')?.status).toBe('failed');

    // 目标已释放，可以再次发布。
    const run = await start(service);
    await waitFor(() => stateService.getReleaseRun(run.releaseId)!.status === 'success');
  });

  // ── 心跳（与收割是一对闭环，缺一边就误杀慢发布） ────────────────────────

  it('SSH 长静默阶段持续打心跳，慢发布不会被收割器误杀', async () => {
    const { service } = createService(hangUntilAborted, { heartbeatIntervalMs: 15 });
    const run = await start(service);

    await waitFor(() => {
      const current = stateService.getReleaseRun(run.releaseId)!;
      return Boolean(current.heartbeatAt && current.heartbeatAt > current.startedAt);
    });

    const beating = stateService.getReleaseRun(run.releaseId)!;
    expect(beating.status).toBe('running');
    // 心跳新鲜 → 收割器不动它（这正是「长静默阶段必须打点」的意义）。
    expect(service.reconcileInterruptedReleases()).toEqual({ reconciled: 0 });
  });

  // ── 执行超时 ────────────────────────────────────────────────────────────

  it('远端脚本挂住超过执行超时：run 判失败并释放目标', async () => {
    const { service, calls } = createService(hangUntilAborted, { execTimeoutMs: 60 });
    const run = await start(service);

    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status));

    const timedOut = stateService.getReleaseRun(run.releaseId)!;
    expect(timedOut.status).toBe('failed');
    expect(timedOut.errorMessage).toContain('发布命令执行超时');
    expect(timedOut.failure?.code).toBe('release.exec.timeout');
    expect(timedOut.failure?.owner).toBe('unknown');
    expect(timedOut.failure?.retryable).toBe(true);
    // 超时必须真的中止在跑的 SSH，而不是只改一条记录。
    expect(calls.some((call) => isDeployCommand(call.command) && call.signal.aborted)).toBe(true);
    // 目标已释放：可以再次发布。
    expect(stateService.getReleaseRuns({ targetId: 'target-prod' }).some(isReleaseRunInFlight)).toBe(false);
  });

  // ── 取消 ────────────────────────────────────────────────────────────────

  it('cancelRelease 终止在途发布、释放目标，并且幂等', async () => {
    const { service, calls } = createService(hangUntilAborted);
    const run = await start(service);
    await waitFor(() => calls.some((call) => isDeployCommand(call.command)));

    expect(service.cancelRelease(run.releaseId, 'alice')).toEqual({ ok: true });

    const cancelled = stateService.getReleaseRun(run.releaseId)!;
    expect(cancelled.status).toBe('failed');
    expect(cancelled.finishedAt).toBeTruthy();
    expect(cancelled.errorMessage).toContain('发布已被 alice 取消');
    expect(cancelled.failure?.code).toBe('release.cancelled');
    expect(calls.find((call) => isDeployCommand(call.command))!.signal.aborted).toBe(true);
    expect(stateService.getReleaseRuns({ targetId: 'target-prod' }).some(isReleaseRunInFlight)).toBe(false);

    // 幂等：对已终态的 run 再取消不抛异常、不改状态。
    expect(service.cancelRelease(run.releaseId, 'alice')).toEqual({ ok: true });
    expect(stateService.getReleaseRun(run.releaseId)!.status).toBe('failed');

    // 被取消的执行体随后抛出的中止异常不得把 run 二次改写。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stateService.getReleaseRun(run.releaseId)!.failure?.code).toBe('release.cancelled');
  });

  it('取消归因不被残留日志带偏（确定事实不走文本推断）', async () => {
    // 发布过程中脚本先往 stderr 吐了一行含 ECONNREFUSED 的噪声，随后用户取消。
    // 归因若按日志文本推断，会把一次人为取消误标成「目标主机不可达」。
    const { service } = createService(async (req) => {
      req.onOutput('warn', 'curl: (7) Failed to connect: ECONNREFUSED 10.0.0.9:6379\n');
      return hangUntilAborted(req);
    });
    const run = await start(service);
    await waitFor(() => (stateService.getReleaseRun(run.releaseId)!.logs || [])
      .some((log) => log.message.includes('ECONNREFUSED')));

    service.cancelRelease(run.releaseId, 'alice');
    expect(stateService.getReleaseRun(run.releaseId)!.failure?.code).toBe('release.cancelled');
  });

  it('cancelRelease 对不存在的 run 返回失败原因而不是抛异常', () => {
    const { service } = createService(async () => 'deployed');
    expect(service.cancelRelease('rel_nope', 'alice')).toEqual({
      ok: false,
      reason: 'ReleaseRun not found: rel_nope',
    });
  });

  // ── 状态机 ──────────────────────────────────────────────────────────────

  it('非法状态转移被拒绝，合法链路放行', () => {
    expect(canTransitionReleaseRun('queued', 'running')).toBe(true);
    expect(canTransitionReleaseRun('running', 'healthchecking')).toBe(true);
    expect(canTransitionReleaseRun('healthchecking', 'success')).toBe(true);
    expect(canTransitionReleaseRun('rollback_running', 'rollback_success')).toBe(true);

    // 跳步、回头、终态复活一律拒绝。
    expect(() => assertReleaseRunTransition('queued', 'success')).toThrow(/Invalid ReleaseRun transition/);
    expect(() => assertReleaseRunTransition('healthchecking', 'running')).toThrow(/Invalid ReleaseRun transition/);
    expect(() => assertReleaseRunTransition('failed', 'running')).toThrow(/Invalid ReleaseRun transition/);
    expect(() => assertReleaseRunTransition('success', 'failed')).toThrow(/Invalid ReleaseRun transition/);
    // 回滚 run 不得跨到发布侧终态。
    expect(() => assertReleaseRunTransition('rollback_running', 'success')).toThrow(/Invalid ReleaseRun transition/);
  });

  it('终态判定与在途判定互为取反', () => {
    expect(isReleaseRunTerminal('success')).toBe(true);
    expect(isReleaseRunTerminal('failed')).toBe(true);
    expect(isReleaseRunTerminal('rollback_success')).toBe(true);
    expect(isReleaseRunTerminal('rollback_failed')).toBe(true);
    for (const status of ['queued', 'running', 'healthchecking', 'rollback_running'] as ReleaseRunStatus[]) {
      expect(isReleaseRunTerminal(status), status).toBe(false);
      expect(isReleaseRunInFlight({ status }), status).toBe(true);
    }
  });

  it('已终态的 run 不会被在跑的执行体复活（状态机断言接在真实写入路径上）', async () => {
    // 取消发生在 SSH 命令已经发出之后：命令随后正常返回，执行体接着想推进到
    // healthchecking → success。没有转移断言时，一条已经终态化的 run 会被
    // 悄悄改回在途再改成成功，在途守卫和审计记录同时失真。
    let cancel: () => void = () => {};
    const { service } = createService(async () => {
      cancel();
      return 'deployed';
    });
    const run = await start(service);
    cancel = () => { service.cancelRelease(run.releaseId, 'alice'); };

    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const final = stateService.getReleaseRun(run.releaseId)!;
    expect(final.status).toBe('failed');
    expect(final.failure?.code).toBe('release.cancelled');
  });

  it('成功发布走完 queued → running → healthchecking → success', async () => {
    const { service } = createService(async () => 'deployed');
    const run = await start(service);
    await waitFor(() => stateService.getReleaseRun(run.releaseId)!.status === 'success');

    const done = stateService.getReleaseRun(run.releaseId)!;
    expect(done.finishedAt).toBeTruthy();
    expect(done.heartbeatAt).toBeTruthy();
    expect(done.failure).toBeUndefined();
  });

  // ── 结构化失败 ──────────────────────────────────────────────────────────

  it('SSH 不通时给出 owner / 是否可重试 / 建议动作', async () => {
    const { service } = createService(async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.9:22');
    });
    const run = await start(service);
    await waitFor(() => isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status));

    const failed = stateService.getReleaseRun(run.releaseId)!;
    expect(failed.failure?.code).toBe('release.ssh.unreachable');
    expect(failed.failure?.owner).toBe('unknown');
    expect(failed.failure?.retryable).toBe(true);
    expect(failed.failure?.suggestedAction).toContain('SSH 端口');
    expect(failed.failure?.evidenceRefs).toContain(`release-run:${run.releaseId}`);
  });

  it('脚本非零退出与健康探测失败各自归因，不再只有一个字符串', () => {
    const scriptExit = classifyReleaseFailure({
      message: 'ssh exec exit=1 stderr=dotnet build failed',
      phase: 'deploy',
    });
    // Exit 1 alone neither proves a compiler error nor identifies a responsible party.
    expect(scriptExit.code).toBe('runtime.process.crashed');
    expect(scriptExit.owner).toBe('unknown');
    expect(scriptExit.retryable).toBe(false);
    expect(scriptExit.suggestedAction).toBeTruthy();

    const healthcheck = classifyReleaseFailure({
      message: 'healthcheck HTTP 502',
      phase: 'healthcheck',
    });
    expect(healthcheck.code).toBe('release.healthcheck.failed');
    expect(healthcheck.owner).toBe('unknown');
    expect(healthcheck.retryable).toBe(true);
    expect(healthcheck.suggestedAction).toBeTruthy();

    // 委派给分支侧分类器：编译错误照样能被认出来，不用在发布侧复制那 12 条规则。
    const compile = classifyReleaseFailure({
      message: 'ssh exec exit=1',
      phase: 'deploy',
      logText: 'Program.cs(12,5): error CS1002: ; expected',
    });
    expect(compile.code).toBe('build.compile.csharp');
    expect(compile.owner).toBe('code');
  });
  // ── 取消后的收尾必须完整（Codex PR #1273 第四十轮 P1） ──────────────────
  //
  // 病根：cancelRelease 一边 abort 一边**立刻摘牌 + 把 run 打成终态**。可执行体
  // 不一定听 abort —— 最终入口探测就是普通 HTTP 请求，取消时它还在飞。于是目标
  // 被判为空闲，下一次发布马上放行；等那个老探测失败，runRelease 仍会走自动恢复，
  // 用 SSH 把「上一版本」推上去，正好盖掉刚开始的新发布。

  it('取消后执行体还没退出时，同一目标不许开始新发布', async () => {
    // 模拟「不听 abort 的执行体」：只有测试放闸才结束，abort 对它无效。
    let releaseGate: (() => void) | null = null;
    const stuck = new Promise<string>((resolve) => { releaseGate = () => resolve('done'); });
    const { service } = createService(() => stuck);

    const run = await start(service);
    await waitFor(() => stateService.getReleaseRun(run.releaseId)?.status === 'running');

    service.cancelRelease(run.releaseId, 'tester');
    // run 立刻是终态（用户看到「已取消」是对的）……
    expect(isReleaseRunTerminal(stateService.getReleaseRun(run.releaseId)!.status)).toBe(true);
    // ……但执行体还在飞，目标必须继续被占着。
    await expect(start(service)).rejects.toThrow(/执行体尚未退出/);

    // 执行体真的退出后，目标才释放。
    releaseGate!();
    await waitFor(() => {
      try { return true; } finally { /* 等 finally 摘牌 */ }
    });
    await new Promise((r) => setTimeout(r, 20));
    const next = await start(service);
    expect(next.releaseId).not.toBe(run.releaseId);
  });

  it('取消之后不再执行自动恢复：不许把上一版本 SSH 推回去盖掉别人', async () => {
    // 健康检查服务器两段行为：部署命令跑完之前照常 200（预检要用），部署之后
    // 挂住不答，直到测试放闸再返回 500 —— 精确复刻「取消时探测还在飞，之后才失败」。
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    let holding = false;
    let probeGate: (() => void) | null = null;
    const probeHeld = new Promise<void>((resolve) => { probeGate = () => resolve(); });
    healthServer = http.createServer((_req, res) => {
      if (!holding) { res.writeHead(200); res.end('ok'); return; }
      void probeHeld.then(() => { res.writeHead(500); res.end('down'); });
    });
    await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(healthServer.address() as AddressInfo).port}/healthz`;
    stateService.upsertReleaseTarget(releaseTarget(url));

    // 有一个可回滚的上一版本 —— 没有它自动恢复本来就不触发，测不出问题。
    seedRun({
      releaseId: 'rel_prev_ok',
      status: 'success',
      startedAt: new Date(Date.now() - 3_600_000).toISOString(),
      executionSnapshot: {
        mode: 'generated-compose',
        scriptSha256: 'x'.repeat(64),
        summary: 'prev',
        strategy: 'compose',
      },
    } as never);

    const { service, calls } = createService(async () => { holding = true; return 'deployed'; });
    const run = await start(service);
    expect(stateService.getReleaseRun(run.releaseId)?.previousReleaseId).toBe('rel_prev_ok');
    await waitFor(() => stateService.getReleaseRun(run.releaseId)?.status === 'healthchecking');
    expect(calls.filter((c) => isDeployCommand(c.command)).length).toBe(1);

    service.cancelRelease(run.releaseId, 'tester');
    probeGate!();
    await new Promise((r) => setTimeout(r, 300));

    // 事故值：自动恢复照跑，calls 里会多出第二条部署命令（把上一版本推回去）。
    expect(calls.filter((c) => isDeployCommand(c.command)).length).toBe(1);
    const logs = stateService.getReleaseRun(run.releaseId)?.logs ?? [];
    expect(logs.some((l) => String(l.message).includes('跳过自动恢复'))).toBe(true);
  }, 20_000);
});
