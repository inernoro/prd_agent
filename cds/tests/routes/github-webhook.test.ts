import { SelfUpdateDeferredError, unresolvedWebhookDispatches } from '../../src/services/webhook-maintenance-retry.js';
/**
 * Integration tests for the /api/github/webhook receiver.
 *
 * Mounts the webhook router on a minimal Express app with the same
 * raw-body middleware production uses, then fires synthetic webhook
 * payloads through it. HTTP plumbing only — the dispatcher's own
 * behaviour is covered by github-webhook-dispatcher.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHmac, randomUUID } from 'node:crypto';
import { StateService } from '../../src/services/state.js';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { registerArtifactWaitRefresher, refreshArtifactWaiters, requestArtifactWaitRefresh } from '../../src/services/artifact-admission-wait.js';
import { createProjectsRouter } from '../../src/routes/projects.js';
import { WorktreeService } from '../../src/services/worktree.js';
import type { IShellExecutor, CdsConfig } from '../../src/types.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { getHttpFixtureTrace, listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';
import {
  createGithubWebhookRouter,
  type GitHubWebhookRouterDeps,
  __resetWebhookDedupForTests,
} from '../../src/routes/github-webhook.js';

class MockShell implements IShellExecutor {
  async exec() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

class MockWorktree extends WorktreeService {
  override async create() { /* no-op */ }
}

async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const send = () => {
      const addr = server.address() as { port: number } | null;
      if (!addr) {
        reject(new Error('test server is not listening'));
        return;
      }
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: urlPath,
          method,
          // 每例都会重建临时 server，不复用上一例正在关闭的空闲连接。
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            ...headers,
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (c: Buffer) => (raw += c.toString()));
          res.on('end', () => {
            const fixture = getHttpFixtureTrace(server);
            if (!fixture || res.headers['x-cds-fixture-id'] !== fixture.id
              || res.headers['x-cds-fixture-pid'] !== String(fixture.pid)) {
              reject(new Error('HTTP 测试响应不属于当前夹具，请检查监听地址及响应身份'));
              return;
            }
            try {
              resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null, headers: res.headers });
            } catch {
              resolve({ status: res.statusCode!, body: raw, headers: res.headers });
            }
          });
        },
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    };
    if (server.listening) {
      send();
    } else {
      server.once('listening', send);
    }
  });
}

function buildConfig(overrides?: Partial<CdsConfig>): CdsConfig {
  return {
    repoRoot: '/tmp/repo',
    worktreeBase: '/tmp/wt',
    masterPort: 9900,
    workerPort: 5500,
    dockerNetwork: 'cds',
    portStart: 10001,
    sharedEnv: {},
    jwt: { secret: 'x'.repeat(32), issuer: 'cds' },
    mode: 'standalone',
    executorPort: 9901,
    githubApp: {
      appId: '12345',
      privateKey: 'unused-for-webhook',
      webhookSecret: 'whsec-test',
    },
    ...overrides,
  };
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('GitHub webhook route', () => {
  let tmp: string;
  let stateService: StateService;
  let server: http.Server;
  let deployCalls: Array<{ branchId: string; commitSha: string }>;

  function startServer(
    configOverrides?: Partial<CdsConfig>,
    dispatchOverride?: (branchId: string, commitSha: string) => Promise<void>,
    branchOperationCoordinator?: BranchOperationCoordinator,
    githubApp: GitHubWebhookRouterDeps['githubApp'] = null,
  ): http.Server {
    const app = express();
    // Same verify hook production uses — stashes rawBody on the request.
    app.use(express.json({
      verify: (req, _res, buf) => {
        (req as { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    const shell = new MockShell();
    const worktree = new MockWorktree(shell);
    deployCalls = [];
    const config = buildConfig(configOverrides);
    app.use('/api', createGithubWebhookRouter({
      stateService,
      branchOperationCoordinator,
      worktreeService: worktree,
      shell,
      config,
      githubApp,
      dispatchDeploy: dispatchOverride || (async (branchId, commitSha) => {
        deployCalls.push({ branchId, commitSha });
      }),
    }));
    return listenLoopbackFixture(app);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-webhook-'));
    stateService = new StateService(path.join(tmp, 'state.json'), tmp);
    stateService.load();
    __resetWebhookDedupForTests();
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it.each([
    ['inernoro/prd_agent', 'cds-preview', 'cds-prebuilt.yml'],
    ['octocat/repo', 'api', 'branch-image.yml'],
  ])('仅验签通过、项目与完整目标一致的 %s 构建成功回执唤醒原手工操作', async (repository, component, workflow) => {
    const sha = 'b'.repeat(40), owner = repository.split('/')[0];
    const coordinator = new BranchOperationCoordinator();
    stateService.setGithubAppWhitelistOwners([owner]);
    stateService.addProject({ id: 'p', slug: 'sample', name: 'Sample', kind: 'git', createdAt: '', updatedAt: '',
      githubRepoFullName: repository, githubInstallationId: 42, githubAutoDeploy: false });
    stateService.addBranch({ id: 'branch', projectId: 'p', branch: 'feature/test', status: 'running', createdAt: '',
      services: {}, worktreePath: tmp });
    server = startServer(undefined, undefined, coordinator);
    const run = { id: 42, path: `.github/workflows/${workflow}`, status: 'completed', conclusion: 'success',
      head_branch: 'feature/test', head_sha: sha, head_repository: { full_name: repository } };
    const send = async (fields: Record<string, unknown> = {}, repo = repository, installation = 42, key = 'whsec-test') => {
      const body = JSON.stringify({ action: 'completed', repository: { full_name: repo }, installation: { id: installation },
        workflow_run: { ...run, ...fields } });
      return request(server, 'POST', '/api/github/webhook', body, { 'X-GitHub-Event': 'workflow_run',
        'X-GitHub-Delivery': randomUUID(), 'X-Hub-Signature-256': sign(key, body) });
    };
    // 回执先于受理，不得凭空创建任何部署。
    expect((await send()).status).toBe(200);
    expect(coordinator.getArtifactWaiters()).toEqual([]);
    const decision = coordinator.begin({ branchId: 'branch', projectId: 'p', kind: 'deploy',
      trigger: 'manual', commitSha: sha, commitPinned: true, configHash: 'cfg' }, { waitForArtifacts: true });
    const waiting = { state: 'waiting' as const, reason: 'missing' as const, targetCommitSha: sha,
      profileIds: ['api'], checkedAt: '2026-12-11', artifacts: [] };
    coordinator.rememberDeploymentInput(decision.operationId, decision.generation, {
      profiles: [{ id: 'api', projectId: 'p', name: 'API', workDir: '.', command: '', containerPort: 3000, prebuiltImage: true,
        dockerImage: `ghcr.io/${repository}/${component}:sha-\${CDS_COMMIT_SHA}` }],
      profileOverrides: undefined, ciTargetSha: sha, targetCommitSha: sha, configuredEnv: {}, artifactAdmission: waiting });
    const retries: boolean[] = [], claimed: string[] = [];
    registerArtifactWaitRefresher(coordinator, async targetKeys => {
      const ready = await refreshArtifactWaiters({ coordinator, targetKeys, getBranch: id => stateService.getBranch(id),
        containerService: { inspectDeploymentArtifacts: async (_profiles, _sha, _assert, options) => {
          retries.push(!!options?.retry);
          return options?.retry ? waiting : { ...waiting, state: 'ready' };
        } } });
      claimed.push(...ready.map(item => item.operationId));
    });
    await requestArtifactWaitRefresh(coordinator);
    expect((await send({}, repository, 42, 'wrong')).status).toBe(401);
    stateService.setGithubAppWhitelistOwners(['unrelated']);
    expect((await send()).body.action).toBe('ignored-github-owner-not-allowed');
    stateService.setGithubAppWhitelistOwners([owner]);
    await send({ head_branch: 'other' });
    await send({ head_sha: sha.slice(0, 7) });
    await send({ head_sha: 'c'.repeat(40) });
    await send({ conclusion: 'failure' });
    await send({ path: '.github/workflows/checks.yml' });
    await send({ head_repository: { full_name: 'fork/repo' } });
    await send({}, repository, 91);
    await send({ head_repository: { full_name: `${owner}/other` } }, `${owner}/other`);
    if (component === 'cds-preview') await send({ path: '.github/workflows/branch-image.yml' });
    expect(retries).toEqual([true]); expect(claimed).toEqual([]);
    expect((await send()).status).toBe(200);
    await vi.waitFor(() => expect(claimed).toEqual([decision.operationId]));
    await send();
    expect(retries).toEqual([true, false]); expect(deployCalls).toEqual([]);
    expect(stateService.getBranch('branch')?.status).toBe('running');
  });

  it('returns 503 when GitHub App is not configured', async () => {
    server = startServer({ githubApp: undefined });
    const res = await request(server, 'POST', '/api/github/webhook', '{}', {
      'X-GitHub-Event': 'ping',
    });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('not_configured');
  });

  it('rejects requests without a signature header', async () => {
    server = startServer();
    const res = await request(server, 'POST', '/api/github/webhook', '{}', {
      'X-GitHub-Event': 'ping',
    });
    expect(res.status).toBe(401);
  });

  it('rejects requests with an invalid signature', async () => {
    server = startServer();
    const body = '{"zen":"wrong"}';
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'ping',
      'X-Hub-Signature-256': sign('different-secret', body),
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_signature');
  });

  it('accepts a valid ping', async () => {
    server = startServer();
    const body = '{"zen":"Non-blocking is better than blocking."}';
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'ping',
      'X-Hub-Signature-256': sign('whsec-test', body),
      'X-GitHub-Delivery': 'delivery-abc',
    });
    expect(res.status).toBe(200);
    expect(res.body.action).toBe('ignored-ping');
    expect(res.body.deployDispatched).toBe(false);
    expect(res.body.delivery).toBe('delivery-abc');
  });

  it('dispatches a deploy when push matches a linked project', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pX',
      slug: 'sample',
      name: 'Sample',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    const save = vi.spyOn(stateService, 'save');
    server = startServer();
    const payload = {
      ref: 'refs/heads/feature-x',
      after: 'deadbeef01234567890abcdef1234567890abcde',
      repository: { id: 1, full_name: 'octocat/repo' },
      installation: { id: 42 },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200);
    expect(res.body.action).toBe('branch-created');
    expect(res.body.branchId).toBe('sample-feature-x');
    expect(res.body.deployDispatched).toBe(true);

    expect(deployCalls).toEqual([{ branchId: 'sample-feature-x', commitSha: 'deadbeef01234567890abcdef1234567890abcde' }]);
    // JSON 存储会忽略 hints。单独核对派发中、已接收和响应结束后的投递历史。
    const dispatch = [{ kind: 'branches', id: res.body.branchId }, { kind: 'global' }];
    expect(save.mock.calls.slice(-3).map(([hints]) => hints)).toEqual([dispatch, dispatch, [{ kind: 'webhookDeliveries' }]]);
  });

  it('filters a signed dependabot push before branch creation and deploy dispatch', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pBot',
      slug: 'sample',
      name: 'Sample',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    server = startServer();
    const payload = {
      ref: 'refs/heads/dependabot/npm_and_yarn/react-19',
      after: 'deadbeef01234567890abcdef1234567890abcde',
      repository: { id: 1, full_name: 'octocat/repo' },
      installation: { id: 42 },
      sender: { login: 'dependabot[bot]', type: 'Bot' },
    };
    const body = JSON.stringify(payload);

    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });

    expect(res.status).toBe(200);
    expect(res.body.action).toBe('ignored-bot-push');
    expect(res.body.deployDispatched).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(deployCalls).toHaveLength(0);
    expect(stateService.findBranchByProjectAndName('pBot', payload.ref.replace('refs/heads/', ''))).toBeUndefined();
  });

  it('surfaces deploy dispatch failures and marks the branch failed', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pDispatch',
      slug: 'dispatch',
      name: 'Dispatch',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    const save = vi.spyOn(stateService, 'save');
    server = startServer(undefined, async () => {
      throw new Error('source-project-unresolved');
    });
    const payload = {
      ref: 'refs/heads/feature-dispatch',
      after: 'badc0ffee1234567890abcdef1234567890abcde',
      repository: { id: 1, full_name: 'octocat/repo' },
      installation: { id: 42 },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200);
    expect(res.body.deployDispatched).toBe(false);
    expect(res.body.deployDispatchError).toContain('source-project-unresolved');

    const branch = stateService.getBranch('dispatch-feature-dispatch');
    expect(branch?.status).toBe('error');
    expect(branch?.errorMessage).toContain('Webhook 部署未启动');
    const logs = stateService.getLogs('dispatch-feature-dispatch');
    const latestLog = logs[logs.length - 1];
    expect(latestLog?.status).toBe('error');
    expect(latestLog?.events[latestLog.events.length - 1]?.title).toBe('Webhook 部署未启动');
    expect(stateService.getActivityLogs('pDispatch')[0]).toMatchObject({ type: 'deploy-failed', branchId: branch!.id });
    const dispatch = [{ kind: 'branches', id: branch!.id }, { kind: 'global' }];
    expect(save.mock.calls.slice(-3).map(([hints]) => hints)).toEqual([
      dispatch, [...dispatch, { kind: 'activityLogs' }], [{ kind: 'webhookDeliveries' }],
    ]);
  });

  it.each([
    { sameSha: false, late: 'failure', phase: '新轮次完成' },
    { sameSha: false, late: 'success', phase: '新轮次完成' },
    { sameSha: false, late: 'deferred', phase: '新轮次完成' },
    { sameSha: true, late: 'failure', phase: '新轮次完成' },
    { sameSha: true, late: 'success', phase: '新轮次完成' },
    { sameSha: true, late: 'deferred', phase: '新轮次完成' },
    { sameSha: true, late: 'failure', phase: '新轮次在途' },
    { sameSha: true, late: 'deferred', phase: '旧补发落盘中' },
  ])('派发回包迟到不改写新轮次（$phase, sameSha=$sameSha, late=$late）', async ({ sameSha, late, phase }) => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({ id: 'p', slug: 'sample', name: 'Sample', kind: 'git', createdAt: '', updatedAt: '',
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    const oldSha = 'a'.repeat(40), newSha = sameSha ? oldSha : 'b'.repeat(40);
    const createCheckRun = vi.fn(async () => ({ id: 1 }));
    let release!: () => void;
    let statusWhilePending: string | undefined;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const dispatch = vi.fn(async () => {
      if (dispatch.mock.calls.length === 1) {
        if (phase === '旧补发落盘中') vi.spyOn(stateService, 'flush').mockReturnValueOnce(hold);
        else await hold;
        if (late === 'failure') throw new Error('older failure');
        if (late === 'deferred') throw new SelfUpdateDeferredError('draining');
      } else if (phase === '新轮次在途') {
        release();
        await older;
        statusWhilePending = stateService.getBranch('sample-feature')?.lastDeployDispatchStatus;
      } else if (late === 'success') {
        throw new Error('current failure');
      }
    });
    server = startServer(undefined, dispatch, undefined, { createCheckRun } as unknown as GitHubWebhookRouterDeps['githubApp']);
    const push = (sha: string, id: string) => {
      const body = JSON.stringify({ ref: 'refs/heads/feature', after: sha, repository: { full_name: 'octocat/repo' }, installation: { id: 42 } });
      return request(server, 'POST', '/api/github/webhook', body, {
        'X-GitHub-Event': 'push', 'X-GitHub-Delivery': id, 'X-Hub-Signature-256': sign('whsec-test', body),
      });
    };
    const older = push(oldSha, 'older');
    try {
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      if (phase === '旧补发落盘中') expect(stateService.getBranch('sample-feature')?.maintenanceDeferredDeploy).toBeDefined();
      // 同一提交超过 30 秒去重期，可合法地开始下一轮派发。
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31_000);
      const current = await push(newSha, 'current');
      expect(dispatch).toHaveBeenCalledTimes(2);
      if (phase === '新轮次在途') expect(statusWhilePending).toBe('dispatching');
      expect(current.body.deployDispatched).toBe(late !== 'success');
      const branch = stateService.getBranch('sample-feature')!;
      const expected = late === 'success' ? 'failed' : 'accepted';
      expect(branch.lastDeployDispatchStatus).toBe(expected);
      const before = structuredClone(branch);
      release();
      const previous = await older;
      expect(previous.body.deployDispatched).toBe(late === 'success');
      expect(stateService.getBranch(branch.id)).toEqual(before);
      expect(unresolvedWebhookDispatches([branch])).toBe(expected === 'failed' ? 1 : 0);
      const delivery = stateService.getGithubWebhookDeliveries(2).find(d => d.deliveryId === 'older');
      expect(delivery?.dispatchAction).toBe(late === 'success' ? 'deploy' : late === 'failure' ? 'error' : 'skipped');
      if (late === 'deferred') expect(delivery?.dispatchReason).toContain('未安排补发');
      // 不同提交的失败仍归原提交。相同提交已被重新接收时不能补写一个过期红灯。
      const failedSha = late === 'success' ? newSha : late === 'failure' && !sameSha ? oldSha : undefined;
      expect(createCheckRun).toHaveBeenCalledTimes(failedSha ? 1 : 0);
      if (failedSha) expect(createCheckRun).toHaveBeenCalledWith(42, 'octocat', 'repo', expect.objectContaining({ headSha: failedSha }));
    } finally {
      release();
      vi.useRealTimers();
      await older;
    }
  });

  it('PR 评论在响应结束后才返回时，只补写该分支的评论编号', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({ id: 'p', slug: 'sample', name: 'Sample', kind: 'git', createdAt: '', updatedAt: '',
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    const id = 'sample-feature';
    stateService.addBranch({ id, projectId: 'p', branch: 'feature', status: 'running', createdAt: '',
      services: {}, worktreePath: tmp });
    let complete!: (result: { id: number; htmlUrl: string }) => void;
    const comment = new Promise<{ id: number; htmlUrl: string }>(resolve => { complete = resolve; });
    const createIssueComment = vi.fn(() => comment);
    server = startServer(undefined, undefined, undefined, { createIssueComment } as unknown as GitHubWebhookRouterDeps['githubApp']);
    const body = JSON.stringify({ action: 'opened', repository: { full_name: 'octocat/repo' }, installation: { id: 42 },
      pull_request: { number: 99, head: { ref: 'feature', sha: 'a'.repeat(40) }, base: { ref: 'main' } } });
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.body.action).toBe('pr-comment-posted');
    expect(createIssueComment).toHaveBeenCalledOnce();
    expect(stateService.getBranch(id)?.githubPreviewCommentId).toBeUndefined();
    await stateService.flush();
    const save = vi.spyOn(stateService, 'save');
    complete({ id: 123, htmlUrl: 'https://github.com/octocat/repo/pull/99#issuecomment-123' });
    await comment;
    expect(stateService.getBranch(id)?.githubPreviewCommentId).toBe(123);
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith([{ kind: 'branches', id }]);
  });

  it('fills missing project installation id from the first matching push', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pAuto',
      slug: 'auto',
      name: 'Auto Linked',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubAutoDeploy: true,
    });
    server = startServer();
    const payload = {
      ref: 'refs/heads/main',
      after: 'abc1234567890abcdef1234567890abcdef12345',
      repository: { id: 1, full_name: 'octocat/repo' },
      installation: { id: 99 },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200);
    expect(res.body.action).toBe('branch-created');
    expect(stateService.getProject('pAuto')?.githubInstallationId).toBe(99);
  });

  it('silently ignores push to unlinked repo (no deploy)', async () => {
    stateService.setGithubAppWhitelistOwners(['some-other']);
    server = startServer();
    const payload = {
      ref: 'refs/heads/main',
      after: 'abc1234567890abcdef1234567890abcdef12345',
      repository: { full_name: 'some-other/repo' },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200);
    expect(res.body.action).toBe('ignored-no-project');
    expect(res.body.deployDispatched).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(deployCalls).toHaveLength(0);
  });

  it('ack-and-skip (200 + suppress-activity header) for unsubscribed noise events', async () => {
    server = startServer();
    // check_suite / pull_request_review / status are common culprits when the
    // GitHub App is subscribed to "all events" — none actionable by CDS, should
    // bypass the dispatcher entirely.
    // 注:workflow_run 自 2026-06-23 起被极速版（CI 预构建）消费,已不在噪音清单。
    for (const noiseEvent of ['check_suite', 'pull_request_review', 'status', 'star']) {
      const body = JSON.stringify({ repository: { full_name: 'octocat/repo' } });
      const res = await request(server, 'POST', '/api/github/webhook', body, {
        'X-GitHub-Event': noiseEvent,
        'X-Hub-Signature-256': sign('whsec-test', body),
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.action).toBe('ignored-unsubscribed');
      expect(res.body.event).toBe(noiseEvent);
      expect(res.headers['x-cds-suppress-activity']).toBe('1');
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(deployCalls).toHaveLength(0);
  });

  // 2026-09-08 宿主过载复盘：噪声投递不再落投递日志——此前每条都 state 全量 save。
  it('cheap-acks noise without recording a delivery: unsupported events and inert check_run/workflow_run actions', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    server = startServer();
    const before = stateService.getGithubWebhookDeliveries(100).length;
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['workflow_job', { action: 'completed', repository: { full_name: 'octocat/repo' } }, 'ignored-unsubscribed'],
      ['check_suite', { action: 'completed', repository: { full_name: 'octocat/repo' } }, 'ignored-unsubscribed'],
      ['check_run', { action: 'created', check_run: { external_id: 'x', head_sha: 'a'.repeat(40) }, repository: { full_name: 'octocat/repo' } }, 'ignored-noise'],
      ['check_run', { action: 'completed', check_run: { external_id: 'x', head_sha: 'a'.repeat(40) }, repository: { full_name: 'octocat/repo' } }, 'ignored-noise'],
      ['workflow_run', { action: 'in_progress', workflow_run: { id: 1 }, repository: { full_name: 'octocat/repo' } }, 'ignored-noise'],
    ];
    for (const [event, payload, expectedAction] of cases) {
      const body = JSON.stringify(payload);
      const res = await request(server, 'POST', '/api/github/webhook', body, {
        'X-GitHub-Event': event,
        'X-Hub-Signature-256': sign('whsec-test', body),
      });
      expect(res.status, event).toBe(200);
      expect(res.body.action, event).toBe(expectedAction);
      expect(res.headers['x-cds-suppress-activity']).toBe('1');
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(stateService.getGithubWebhookDeliveries(100).length).toBe(before);
    expect(deployCalls).toHaveLength(0);
  });

  /**
   * Codex 四轮 P2：廉价 ack 不写 HTTP 日志，这些请求就从「按日志统计 webhook 耗时」
   * 的口径里整个消失；只看那个口径，改前改后对比会把「不再观测」读成「不再耗时」。
   * 所以被压掉的请求仍花掉的 master 时间必须在内存里如实记账，度量尺据此对齐口径。
   */
  it('accounts for the master time cheap-acked noise still costs', async () => {
    const { getWebhookNoiseStats } = await import('../../src/routes/github-webhook.js');
    stateService.setGithubAppWhitelistOwners(['octocat']);
    server = startServer();
    // 让 handler 内每次读时钟都前进，被压掉的请求耗时必然为正（真实环境常是个位数毫秒）
    const realNow = Date.now.bind(Date);
    let tick = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (tick += 3));
    try {
      const baseline = getWebhookNoiseStats()?.suppressedDurationMs ?? 0;
      for (const event of ['workflow_job', 'check_suite', 'status']) {
        const body = JSON.stringify({ action: 'completed', repository: { full_name: 'octocat/repo' } });
        const res = await request(server, 'POST', '/api/github/webhook', body, {
          'X-GitHub-Event': event,
          'X-Hub-Signature-256': sign('whsec-test', body),
        });
        expect(res.status, event).toBe(200);
      }
      const stats = getWebhookNoiseStats();
      expect(stats?.suppressedTotal).toBeGreaterThanOrEqual(3);
      expect(stats!.suppressedDurationMs).toBeGreaterThan(baseline);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns 200 (ok:false) — NOT 500 — when the dispatcher throws', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    // Wire a worktree mock that explodes so handlePush throws synchronously
    // inside the dispatcher. Before the fix, the route surfaced this as a
    // 500, which made GitHub retry the delivery — a real user hit this and
    // the retry storm rebuilt the app in a loop.
    stateService.addProject({
      id: 'pY',
      slug: 'boom',
      name: 'Boom',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });

    const app = express();
    app.use(express.json({
      verify: (req, _res, buf) => {
        (req as { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    const shell = new MockShell();
    class BoomWorktree extends WorktreeService {
      override async create(): Promise<void> { throw new Error('simulated git worktree failure'); }
    }
    const worktree = new BoomWorktree(shell);
    deployCalls = [];
    app.use('/api', createGithubWebhookRouter({
      stateService,
      worktreeService: worktree,
      shell,
      config: buildConfig(),
      githubApp: null,
      dispatchDeploy: async (b, s) => { deployCalls.push({ branchId: b, commitSha: s }); },
    }));
    server = listenLoopbackFixture(app);

    const payload = {
      ref: 'refs/heads/unknown-branch',
      after: 'feedface01234567890abcdef1234567890abcde',
      repository: { full_name: 'octocat/repo' },
      installation: { id: 42 },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    // Critical: 200 (not 500) so GitHub doesn't retry the delivery.
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('dispatch_error');
    expect(res.body.event).toBe('push');
    expect(res.body.message).toContain('simulated git worktree failure');
    // No deploy should have been dispatched.
    await new Promise((r) => setTimeout(r, 20));
    expect(deployCalls).toHaveLength(0);
  });

  it('自更新拒绝派发持久化排队，返回已接收且不将分支伪装成部署失败', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({ id: 'pZ', slug: 'sample', name: 'Sample', kind: 'git', createdAt: '', updatedAt: '',
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    const save = vi.spyOn(stateService, 'save');
    server = startServer(undefined, async () => { throw new SelfUpdateDeferredError('draining'); });
    const body = JSON.stringify({ ref: 'refs/heads/feature-deferred', after: 'a'.repeat(40), repository: { full_name: 'octocat/repo' }, installation: { id: 42 } });
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200); expect(stateService.getGithubWebhookDeliveries(1)[0].dispatchAction, JSON.stringify(res.body)).toBe('skipped');
    expect(stateService.getGithubWebhookDeliveries(1)[0].dispatchReason).toContain('自动补发');
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8'));
    const savedBranch = Object.values(saved.branches)[0] as any;
    expect(savedBranch.maintenanceDeferredDeploy).toMatchObject({ commitSha: 'a'.repeat(40), attempts: 0 });
    expect(savedBranch.status).not.toBe('error');
    expect(save.mock.calls.at(-2)?.[0]).toEqual([{ kind: 'branches', id: savedBranch.id }]);
  });

  it('补发队列落盘失败不谎报排队成功，也不抛出异步未处理异常', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({ id: 'pZ', slug: 'sample', name: 'Sample', kind: 'git', createdAt: '', updatedAt: '',
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    server = startServer(undefined, async () => { throw new SelfUpdateDeferredError('draining'); });
    const body = JSON.stringify({ ref: 'refs/heads/feature-deferred', after: 'a'.repeat(40), repository: { full_name: 'octocat/repo' }, installation: { id: 42 } });
    const save = vi.spyOn(stateService, 'save');
    const flush = vi.spyOn(stateService, 'flush').mockRejectedValueOnce(new Error('store unavailable'));
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sign('whsec-test', body),
    });
    flush.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.deployDispatchError).toContain('保存失败');
    expect(stateService.getAllBranches()[0].maintenanceDeferredDeploy).toBeUndefined();
    const deferred = [{ kind: 'branches', id: res.body.branchId }];
    expect(save.mock.calls.slice(-3, -1).map(([hints]) => hints)).toEqual([deferred, deferred]);
  });

  it('dedups repeated (branchId, sha) deploy dispatches within the window', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pZ',
      slug: 'sample',
      name: 'Sample',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    server = startServer();

    const payload = {
      ref: 'refs/heads/feature-dedup',
      after: 'cafef00d1234567890abcdef1234567890abcdef',
      repository: { full_name: 'octocat/repo' },
      installation: { id: 42 },
    };
    const body = JSON.stringify(payload);
    const headers = {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    };

    // First delivery — dispatches.
    const res1 = await request(server, 'POST', '/api/github/webhook', body, headers);
    expect(res1.status).toBe(200);
    expect(res1.body.deployDispatched).toBe(true);
    expect(res1.body.deployDedupSkipped).toBeUndefined();

    // Immediate second delivery (GitHub retry or check_run.rerequested)
    // — same branch + same SHA — should be deduped, no extra dispatch.
    const res2 = await request(server, 'POST', '/api/github/webhook', body, headers);
    expect(res2.status).toBe(200);
    expect(res2.body.deployDispatched).toBe(false);
    expect(res2.body.deployDedupSkipped).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    // Only the first delivery reached the deploy dispatcher.
    expect(deployCalls).toHaveLength(1);
    expect(deployCalls[0].commitSha).toBe(payload.after);
  });

  it('filters webhook delivery logs by branchId without leaking unscoped deliveries', async () => {
    stateService.recordGithubWebhookDelivery({
      id: 'exact',
      receivedAt: new Date().toISOString(),
      durationMs: 1,
      event: 'push',
      signatureValid: true,
      dispatchAction: 'deploy',
      branchId: 'proj-feat',
      repoFullName: 'octocat/repo',
      ref: 'refs/heads/feat',
    });
    stateService.recordGithubWebhookDelivery({
      id: 'noise-without-branch',
      receivedAt: new Date().toISOString(),
      durationMs: 1,
      event: 'workflow_job',
      signatureValid: true,
      dispatchAction: 'ignored',
    });
    server = startServer();

    const res = await request(
      server,
      'GET',
      '/api/cds-system/github/webhook-deliveries?branchId=proj-feat&limit=10',
      '{}',
    );

    expect(res.status).toBe(200);
    expect(res.body.deliveries.map((item: { id: string }) => item.id)).toEqual(['exact']);
    expect(res.body.filteredTotal).toBe(1);
  });

  it('matches deliveries whose ref is a bare branch name against a refs/heads query', async () => {
    // Regression for the "日志永远只有一条" bug: push deliveries carry a full
    // `refs/heads/<branch>` ref AND a stamped branchId, but pull_request /
    // check_run / issue_comment deliveries carry a bare `head.ref` and no
    // branchId. The frontend always queries with `ref=refs/heads/<branch>` +
    // repoFullName, so a bare-ref delivery must still be associated to the
    // branch via the normalized ref + repo fallback.
    stateService.recordGithubWebhookDelivery({
      id: 'push-stamped',
      receivedAt: new Date(Date.now() - 2000).toISOString(),
      durationMs: 1,
      event: 'push',
      signatureValid: true,
      dispatchAction: 'deploy',
      branchId: 'proj-feat',
      repoFullName: 'octocat/repo',
      ref: 'refs/heads/feat',
    });
    stateService.recordGithubWebhookDelivery({
      id: 'pr-bare-ref',
      receivedAt: new Date(Date.now() - 1000).toISOString(),
      durationMs: 1,
      event: 'pull_request',
      signatureValid: true,
      dispatchAction: 'skipped',
      // bare branch name (pull_request.head.ref form), no branchId stamped
      repoFullName: 'octocat/repo',
      ref: 'feat',
    });
    stateService.recordGithubWebhookDelivery({
      id: 'other-branch',
      receivedAt: new Date().toISOString(),
      durationMs: 1,
      event: 'pull_request',
      signatureValid: true,
      dispatchAction: 'skipped',
      repoFullName: 'octocat/repo',
      ref: 'other',
    });
    server = startServer();

    const res = await request(
      server,
      'GET',
      '/api/cds-system/github/webhook-deliveries?branchId=proj-feat&repoFullName=octocat%2Frepo&ref=refs%2Fheads%2Ffeat&limit=10',
      '{}',
    );

    expect(res.status).toBe(200);
    const ids = res.body.deliveries.map((item: { id: string }) => item.id).sort();
    expect(ids).toEqual(['pr-bare-ref', 'push-stamped']);
    expect(res.body.filteredTotal).toBe(2);
  });

  it('records and skips a valid GitHub webhook from a non-allowed owner', async () => {
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'pBlocked',
      slug: 'blocked',
      name: 'Blocked',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'stranger/repo',
      githubInstallationId: 77,
    });
    server = startServer();
    const payload = {
      ref: 'refs/heads/main',
      after: 'abc1234567890abcdef1234567890abcdef12345',
      repository: { full_name: 'stranger/repo' },
      installation: { id: 77 },
    };
    const body = JSON.stringify(payload);
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'X-GitHub-Event': 'push',
      'X-Hub-Signature-256': sign('whsec-test', body),
    });
    expect(res.status).toBe(200);
    expect(res.body.action).toBe('ignored-github-owner-not-allowed');
    await new Promise((r) => setTimeout(r, 20));
    expect(deployCalls).toHaveLength(0);
    const [delivery] = stateService.getGithubWebhookDeliveries(1);
    expect(delivery.githubOwner).toBe('stranger');
    expect(delivery.githubWhitelistDecision).toBe('blocked');
    expect(delivery.dispatchAction).toBe('ignored');
  });
});

describe('POST /api/projects/:id/github/link', () => {
  let tmp: string;
  let stateService: StateService;
  let server: http.Server;

  function startServer(): http.Server {
    const app = express();
    app.use(express.json({
      verify: (req, _res, buf) => {
        (req as { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    /*
     * 生产上鉴权中间件会把「这把钥匙绑在哪个项目」盖到 req 上；这个测试只挂了
     * 路由，所以用一个测试头模拟那一步。不模拟的话 assertProjectAccess 走的是
     * 「bootstrap / cookie，无作用域」那一档，永远放行——用例就测不到越权。
     */
    app.use((req, _res, next) => {
      const bound = req.headers['x-test-project-key'];
      if (typeof bound === 'string' && bound) {
        (req as { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey = {
          projectId: bound,
          keyId: 'k-test',
        };
      }
      next();
    });
    const shell = new MockShell();
    const worktree = new MockWorktree(shell);
    app.use('/api', createGithubWebhookRouter({
      stateService,
      worktreeService: worktree,
      shell,
      config: buildConfig(),
      githubApp: null,
      dispatchDeploy: async () => {},
    }));
    app.use('/api', createProjectsRouter({ stateService, shell }));
    return listenLoopbackFixture(app);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-link-'));
    stateService = new StateService(path.join(tmp, 'state.json'), tmp);
    stateService.load();
    stateService.setGithubAppWhitelistOwners(['octocat']);
    stateService.addProject({
      id: 'p1',
      slug: 'sample',
      name: 'Sample',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('validates installationId + repoFullName', async () => {
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42 }),
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation');
  });

  it('rejects malformed repoFullName', async () => {
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'not-a-repo' }),
    );
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('repoFullName');
  });

  it('links a project', async () => {
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
    );
    expect(res.status).toBe(200);
    const project = stateService.getProject('p1')!;
    expect(project.githubRepoFullName).toBe('octocat/repo');
    expect(project.githubInstallationId).toBe(42);
    expect(project.githubAutoDeploy).toBe(true);
  });

  it('绑定返回当前版本，随后旧页面不能覆盖并发修改', async () => {
    server = startServer();
    const linked = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }));
    expect(linked.status).toBe(200);
    const version = linked.body.project.identityVersion;
    expect(version).toBe(stateService.getProject('p1')!.identityHistory!.at(-1)!.id);
    expect(version).toBeTruthy();
    const concurrent = await request(server, 'PUT', '/api/projects/p1',
      JSON.stringify({ name: '另一处修改', expectedIdentityVersion: version }));
    expect(concurrent.status).toBe(200);
    expect(concurrent.body.project.identityVersion).not.toBe(version);
    const stale = await request(server, 'PUT', '/api/projects/p1',
      JSON.stringify({ name: '旧页面覆盖', expectedIdentityVersion: version }));
    expect(stale.status).toBe(409);
    expect(stateService.getProject('p1')!.name).toBe('另一处修改');
  });

  it('显式 Git 地址保持时，绑定与解绑仍留存真实操作者、前后关联并推进版本', async () => {
    stateService.updateProject('p1', { gitRepoUrl: 'https://example.test/explicit.git' });
    const before = structuredClone(stateService.getProject('p1')!);
    server = startServer();
    const payload = JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo', actor: 'spoofed-user' });
    const linked = await request(server, 'POST', '/api/projects/p1/github/link', payload, { 'x-test-project-key': 'p1' });
    expect(linked.status).toBe(200);
    expect(linked.body.project.identityVersion).not.toBe(before.identityHistory!.at(-1)!.id);
    const bound = stateService.getProject('p1')!.identityHistory!.at(-1)!;
    expect(bound.before?.repository).toBe('https://example.test/explicit.git');
    expect(bound.after.repository).toBe(bound.before?.repository);
    expect(bound.before?.githubRepository).toBeUndefined();
    expect(bound.after.githubRepository).toBe('octocat/repo');
    expect(bound.actor).toBe('agent:k-test');
    expect(bound.requestId).toBeTruthy();
    const count = stateService.getProject('p1')!.identityHistory!.length;
    await request(server, 'POST', '/api/projects/p1/github/link', payload, { 'x-test-project-key': 'p1' });
    expect(stateService.getProject('p1')!.identityHistory).toHaveLength(count);
    const removed = await request(server, 'DELETE', '/api/projects/p1/github/link', '', { 'x-test-project-key': 'p1' });
    expect(removed.status).toBe(200);
    const unbound = stateService.getProject('p1')!.identityHistory!.at(-1)!;
    expect(unbound.id).not.toBe(bound.id);
    expect(unbound.before?.githubRepository).toBe('octocat/repo');
    expect(unbound.after.githubRepository).toBeUndefined();
    expect(unbound.actor).toBe('agent:k-test');
    expect(unbound.requestId).not.toBe(bound.requestId);
    expect(stateService.getProject('p1')!.gitRepoUrl).toBe(before.gitRepoUrl);
    expect(removed.body.ok).toBe(true);
    expect(removed.body.project.identityVersion).toBe(unbound.id);
    expect(removed.body.project.identityHistory).toBeUndefined();
    expect(removed.body.project.githubRepoFullName).toBeUndefined();
    const nextSave = await request(server, 'PUT', '/api/projects/p1', JSON.stringify({
      name: '解绑后保存', expectedIdentityVersion: removed.body.project.identityVersion,
    }), { 'x-test-project-key': 'p1' });
    expect(nextSave.status).toBe(200);
    expect(nextSave.body.project.name).toBe('解绑后保存');
    const lastVersion = nextSave.body.project.identityVersion;
    await stateService.flush();
    const restarted = new StateService(path.join(tmp, 'state.json'));
    restarted.load();
    expect(restarted.getProject('p1')!.identityHistory!.at(-1)!.id).toBe(lastVersion);
  });

  it('同项目机器凭据绑定仓库只返回版本摘要，不返回完整设置记录', async () => {
    stateService.updateProject('p1', { name: '更新后的名称' }, { actor: 'user:history-owner', requestId: 'history-request' });
    server = startServer();
    const linked = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }), { 'x-test-project-key': 'p1' });
    expect(linked.status).toBe(200);
    expect(linked.body.project.identityVersion).toBe(stateService.getProject('p1')!.identityHistory!.at(-1)!.id);
    expect(linked.body.project).not.toHaveProperty('identityHistory');
    expect(JSON.stringify(linked.body)).not.toContain('history-owner');
    expect(JSON.stringify(linked.body)).not.toContain('history-request');
    expect(stateService.getProject('p1')!.identityHistory).toHaveLength(3);
  });

  it('绑一个已被别的项目绑走的仓库：默认拦住，并回兄弟项目名', async () => {
    stateService.addProject({
      id: 'p2', slug: 'other', name: 'Other', kind: 'git',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42,
    });
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
    );
    expect(res.status).toBe(409);
    // 带上「划没划范围」，确认弹窗才能按分档说话，不一律吓成「每次全部重建」
    expect(res.body.siblings).toEqual([{ id: 'p2', name: 'Other', scoped: false }]);
    expect(res.body.siblingCount).toBe(1);
  });

  it('已划范围的兄弟标 scoped，确认文案据此分档', async () => {
    stateService.addProject({
      id: 'p2', slug: 'other', name: 'Other', kind: 'git',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42,
    });
    stateService.addBuildProfile({
      id: 'p2-app', projectId: 'p2', name: 'app', dockerImage: 'node:22', workDir: '.',
      containerPort: 3000, hostPortPreference: 0, buildCommand: 'echo build',
      buildScope: ['other/**'],
    } as never);
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
    );
    expect(res.body.siblings).toEqual([{ id: 'p2', name: 'Other', scoped: true }]);
  });

  it('机器凭据看不到兄弟项目的 id 与名字，只知道有几个', async () => {
    // 建项目那条路径上刚修过同一个泄露；同一份判断的第二处不能漏（Codex 第四轮）。
    stateService.addProject({
      id: 'p2', slug: 'other', name: 'Other', kind: 'git',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42,
    });
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
      { 'X-AI-Access-Key': 'cdsp_someprojectkey' },
    );
    expect(res.status).toBe(409);
    expect(res.body.siblings).toEqual([]);
    expect(res.body.siblingCount).toBe(1);
    expect(res.body.message).not.toContain('Other');
  });

  it('带 allowShared 才放行，两个项目共用同一个仓库', async () => {
    stateService.addProject({
      id: 'p2', slug: 'other', name: 'Other', kind: 'git',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo', githubInstallationId: 42,
    });
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo', allowShared: true }),
    );
    expect(res.status).toBe(200);
    expect(stateService.findProjectsByRepoFullName('octocat/repo').map((p) => p.id).sort())
      .toEqual(['p1', 'p2']);
  });

  it('只授权了别的项目的 key 不能绑本项目的仓库 —— allowShared 也不行', async () => {
    /*
     * 这个 router 单独挂载，鉴权中间件只认出调用方是谁，没判目标项目。于是一把
     * 只授权了 p2 的项目级 key 能 POST 到 p1 把 p1 的仓库改掉；本 PR 新加的
     * allowShared 让它连「已被别人绑走」那道拦截也绕过（Codex 第九轮 P1）。
     */
    const res = await request(server = startServer(), 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo', allowShared: true }),
      { 'X-Test-Project-Key': 'p2' },
    );
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('project_mismatch');
    // 关键是**没改成**，不只是回了 403
    expect(stateService.getProject('p1')!.githubRepoFullName).toBeUndefined();
  });

  it('解绑同样要判目标项目 —— 别只堵一半', async () => {
    stateService.updateProject('p1', {
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    const res = await request(server = startServer(), 'DELETE', '/api/projects/p1/github/link', '',
      { 'X-Test-Project-Key': 'p2' },
    );
    expect(res.status).toBe(403);
    expect(stateService.getProject('p1')!.githubRepoFullName).toBe('octocat/repo');
  });

  it('解绑请求只命中自有 IPv4 夹具，拒绝同端口竞争', async () => {
    stateService.updateProject('p1', { githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    server = startServer();
    let intendedArrivals = 0;
    let foreignArrivals = 0;
    server.prependListener('request', () => { intendedArrivals++; });
    const foreignId = randomUUID();
    const competing = http.createServer((_req, res) => {
      foreignArrivals++;
      res.setHeader('x-cds-fixture-id', foreignId);
      res.writeHead(404).end('owned competing fixture');
    });
    try {
      if (!server.listening) await new Promise<void>((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const listener = server.address() as { port: number };
      const collision = await new Promise<string>((resolve) => {
        competing.once('error', (error: NodeJS.ErrnoException) => resolve(error.code || 'unknown'));
        competing.listen(listener.port, '127.0.0.1', () => resolve('listening'));
      });
      const res = await request(server, 'DELETE', '/api/projects/p1/github/link', '',
        { 'X-Test-Project-Key': 'p2' });
      expect(res.status, JSON.stringify({ listener: server.address(), collision, intendedArrivals,
        foreignArrivals, responseFixture: res.headers['x-cds-fixture-id'] })).toBe(403);
      expect(stateService.getProject('p1')!.githubRepoFullName).toBe('octocat/repo');
      expect(collision).toBe('EADDRINUSE');
      const trace = getHttpFixtureTrace(server)!;
      expect(res.headers['x-cds-fixture-id']).toBe(trace.id);
      expect(res.headers['x-cds-fixture-pid']).toBe(String(trace.pid));
      expect(trace.arrivals).toHaveLength(1);
      expect(trace.arrivals[0]).toMatchObject({ localAddress: '127.0.0.1', status: 403 });
      expect(intendedArrivals).toBe(1);
      expect(foreignArrivals).toBe(0);
    } finally {
      if (competing.listening) await new Promise<void>((resolve) => competing.close(() => resolve()));
    }
  });

  it('完整接收解绑响应后，身份不属本夹具就拒收业务结果', async () => {
    stateService.updateProject('p1', { githubRepoFullName: 'octocat/repo', githubInstallationId: 42 });
    server = startServer();
    server.prependListener('request', (_req, res) => {
      const setHeader = res.setHeader.bind(res);
      vi.spyOn(res, 'setHeader').mockImplementation((name, value) =>
        setHeader(name, name.toLowerCase() === 'x-cds-fixture-id' ? randomUUID() : value));
    });
    await expect(request(server, 'DELETE', '/api/projects/p1/github/link', '',
      { 'X-Test-Project-Key': 'p2' })).rejects.toThrow('HTTP 测试响应不属于当前夹具');
    expect(getHttpFixtureTrace(server)!.arrivals[0]).toMatchObject({ status: 403 });
    expect(stateService.getProject('p1')!.githubRepoFullName).toBe('octocat/repo');
  });

  it('授权的就是本项目时照常放行', async () => {
    const res = await request(server = startServer(), 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
      { 'X-Test-Project-Key': 'p1' },
    );
    expect(res.status).toBe(200);
    expect(stateService.getProject('p1')!.githubRepoFullName).toBe('octocat/repo');
  });

  it('rejects linking a repo whose owner is not whitelisted', async () => {
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'stranger/repo' }),
    );
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('github_owner_not_allowed');
  });

  it('rejects a duplicate link', async () => {
    stateService.addProject({
      id: 'p2',
      slug: 'other',
      name: 'Other',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
    });
    server = startServer();
    const res = await request(server, 'POST', '/api/projects/p1/github/link',
      JSON.stringify({ installationId: 42, repoFullName: 'octocat/repo' }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('already_linked');
  });

  it('DELETE clears the link', async () => {
    stateService.updateProject('p1', {
      githubInstallationId: 42,
      githubRepoFullName: 'octocat/repo',
      githubAutoDeploy: true,
    });
    server = startServer();
    const res = await request(server, 'DELETE', '/api/projects/p1/github/link', '');
    expect(res.status).toBe(200);
    const project = stateService.getProject('p1')!;
    expect(project.githubRepoFullName).toBeUndefined();
    expect(project.githubInstallationId).toBeUndefined();
  });
});

describe('GitHub webhook route · 一仓多项目分发', () => {
  let tmp: string;
  let stateService: StateService;
  let server: http.Server;
  let deployCalls: Array<{ branchId: string; commitSha: string }>;

  const REPO = 'octocat/monorepo';
  const SHA = 'abc123def456789012345678901234567890aaaa';

  function startServer(dispatch?: GitHubWebhookRouterDeps['dispatchDeploy']): http.Server {
    const app = express();
    app.use(express.json({
      verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf; },
    }));
    const shell = new MockShell();
    const worktree = new MockWorktree(shell);
    deployCalls = [];
    app.use('/api', createGithubWebhookRouter({
      stateService,
      worktreeService: worktree,
      shell,
      config: buildConfig(),
      githubApp: null,
      dispatchDeploy: async (branchId, commitSha) => {
        deployCalls.push({ branchId, commitSha });
        await dispatch?.(branchId, commitSha);
      },
    }));
    return listenLoopbackFixture(app);
  }

  function addProject(id: string, slug: string, name: string): void {
    stateService.addProject({
      id, slug, name, kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: REPO,
      githubInstallationId: 42,
    });
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-webhook-fanout-'));
    stateService = new StateService(path.join(tmp, 'state.json'), tmp);
    stateService.load();
    __resetWebhookDedupForTests();
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await flushAllJsonStateStores();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * 这是本次改动最容易静默退化的一处：dispatcher 会为第二个项目产出 deployRequest，
   * 但如果路由只看主结果、不遍历 fanout，第二个项目就会「分支建好了、却没人替它
   * 部署」——页面上看得见分支、永远是 idle，没有任何报错。
   */
  it('同仓库两个项目各自的部署都被真的派发出去', async () => {
    addProject('p-main', 'main-proj', '主项目');
    addProject('p-self', 'self-proj', '自托管项目');
    server = startServer();

    const body = JSON.stringify({
      ref: 'refs/heads/feature/x',
      after: SHA,
      repository: { id: 1, full_name: REPO },
      commits: [{ added: [], modified: ['src/app.ts'], removed: [] }],
    });
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'x-github-event': 'push',
      'x-github-delivery': 'd-fanout-1',
      'x-hub-signature-256': sign('whsec-test', body),
    });

    expect(res.status).toBe(200);
    expect(deployCalls).toHaveLength(2);
    const dispatched = deployCalls.map((c) => c.branchId).sort();
    expect(dispatched.some((id) => id.includes('main-proj'))).toBe(true);
    expect(dispatched.some((id) => id.includes('self-proj'))).toBe(true);
    expect(deployCalls.every((c) => c.commitSha === SHA)).toBe(true);

    // 响应体要能看出发生了多项目分发，否则投递记录里这件事不可观测
    expect(res.body.fanoutProjects).toBe(1);
    expect(res.body.fanoutDeployDispatched).toBe(1);
  });

  it.each([true, false])('主项目回包乱序时，兄弟项目只跳过已经被取代的派发（新回包先到=%s）', async newerFirst => {
    addProject('p-main', 'main-proj', '主项目');
    addProject('p-self', 'self-proj', '自托管项目');
    const newerSha = 'b'.repeat(40);
    let releaseOld!: () => void, releaseNew!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const newGate = new Promise<void>(resolve => { releaseNew = resolve; });
    server = startServer(async (_, sha) => {
      if (deployCalls.length <= 2) await (sha === SHA ? oldGate : newGate);
    });
    const push = (sha: string) => {
      const body = JSON.stringify({ ref: 'refs/heads/feature', after: sha, repository: { id: 1, full_name: REPO } });
      return request(server, 'POST', '/api/github/webhook', body, {
        'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sign('whsec-test', body),
      });
    };
    const older = push(SHA);
    let newer: ReturnType<typeof push> | undefined;
    try {
      await vi.waitFor(() => expect(deployCalls).toHaveLength(1));
      newer = push(newerSha);
      await vi.waitFor(() => expect(deployCalls).toHaveLength(2));
      if (newerFirst) { releaseNew(); await newer; }
      releaseOld();
      const previous = await older;
      releaseNew();
      const current = await newer;
      expect(previous.body.fanoutDeployDispatched).toBe(newerFirst ? undefined : 1);
      expect(current.body.fanoutDeployDispatched).toBe(1);
      expect(deployCalls).toHaveLength(newerFirst ? 3 : 4);
      const branches = stateService.getAllBranches();
      expect(branches).toHaveLength(2);
      for (const branch of branches) {
        expect(deployCalls.filter(d => d.branchId === branch.id && d.commitSha === newerSha)).toHaveLength(1);
        expect(branch.lastDeployDispatchCommitSha).toBe(newerSha);
        expect(branch.lastDeployDispatchStatus).toBe('accepted');
      }
    } finally {
      releaseOld(); releaseNew();
      await Promise.all([older, newer]);
    }
  });

  it('单项目仓库：只派发一次，且响应体不出现 fanout 字段', async () => {
    addProject('p-main', 'main-proj', '主项目');
    server = startServer();

    const body = JSON.stringify({
      ref: 'refs/heads/feature/y',
      after: SHA,
      repository: { id: 1, full_name: REPO },
      commits: [{ added: [], modified: ['src/app.ts'], removed: [] }],
    });
    const res = await request(server, 'POST', '/api/github/webhook', body, {
      'x-github-event': 'push',
      'x-github-delivery': 'd-fanout-2',
      'x-hub-signature-256': sign('whsec-test', body),
    });

    expect(res.status).toBe(200);
    expect(deployCalls).toHaveLength(1);
    expect(res.body.fanoutProjects).toBeUndefined();
    expect(res.body.fanoutDeployDispatched).toBeUndefined();
  });
});
