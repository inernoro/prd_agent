/**
 * 极速版（CI 预构建）单元测试。
 *
 * 覆盖:
 *  - 纯函数:resolveImageTemplate / slugifyBranchForImage（container.ts）
 *  - 纯函数:resolveActiveDeployModeId / branchUsesPrebuiltMode（deploy-runtime.ts）
 *  - resolveEffectiveProfile 在 express 模式下:prebuiltImage + containerPort + 镜像模板解析
 *  - classifyDeployRuntime 把 express 归类为 release
 *  - dispatcher:push 在极速版分支 → ci-image-waiting（不部署、置 waiting）
 *  - dispatcher:workflow_run.completed（branch-image.yml）→ ready+deployRequest / failed
 *  - dispatcher:非预构建工作流（ci.yml）/ SHA 不匹配 → ack 不动作
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import type { IShellExecutor, CdsConfig, BuildProfile, BranchEntry } from '../../src/types.js';
import { GitHubAppClient } from '../../src/services/github-app-client.js';
import { GitHubWebhookDispatcher } from '../../src/services/github-webhook-dispatcher.js';
import { resolveImageTemplate, slugifyBranchForImage, resolveEffectiveProfile, normalizeFallbackImages } from '../../src/services/container.js';
import { preparePrebuiltImageClaim } from '../../src/services/prebuilt-image-claim.js';
import {
  resolveActiveDeployModeId,
  branchUsesPrebuiltMode,
  classifyDeployRuntime,
  applyDefaultDeployModesToBranch,
} from '../../src/services/deploy-runtime.js';

const FULL_SHA = 'deadbeef00112233445566778899aabbccddeeff';

function expressApiProfile(): BuildProfile {
  return {
    id: 'api',
    projectId: 'p1',
    name: 'API',
    dockerImage: 'mcr.microsoft.com/dotnet/sdk:8.0',
    workDir: 'prd-api',
    command: 'dotnet run',
    containerPort: 5000,
    deployModes: {
      express: {
        label: '极速版（CI 预构建）',
        // 运行期 DeployModeOverride 字段是 dockerImage（compose-parser 把 yaml 的 image 映射到此）
        dockerImage: 'ghcr.io/inernoro/prd_agent/prdagent-server:sha-${CDS_COMMIT_SHA}',
        prebuilt: true,
        containerPort: 8080,
      },
    },
  };
}

function branchWithEnv(activeDeployMode: string): BranchEntry {
  return {
    id: 'p1-feature', projectId: 'p1', branch: 'feature', worktreePath: '/tmp/wt/p1-feature',
    status: 'running', services: {}, createdAt: '2026-12-01T00:00:00Z',
    profileOverrides: { api: { activeDeployMode, env: { KEEP: 'yes' } } },
  };
}

describe('极速版 — 纯函数', () => {
  it('resolveImageTemplate 替换 CDS_COMMIT_SHA / CDS_BRANCH_SLUG', () => {
    const branch = { githubCommitSha: FULL_SHA, branch: 'feat/Cool Thing' } as BranchEntry;
    expect(
      resolveImageTemplate('ghcr.io/x/api:sha-${CDS_COMMIT_SHA}', branch),
    ).toBe(`ghcr.io/x/api:sha-${FULL_SHA}`);
    // slug 对齐 docker/metadata-action:保留大小写,空格(非法)→ '-'。
    expect(
      resolveImageTemplate('ghcr.io/x/api:branch-${CDS_BRANCH_SLUG}', branch),
    ).toBe('ghcr.io/x/api:branch-feat-Cool-Thing');
  });

  it('resolveImageTemplate 无模板变量原样返回', () => {
    expect(resolveImageTemplate('node:20-slim', undefined)).toBe('node:20-slim');
  });

  it('resolveImageTemplate 优先用 ciTargetSha（CI 就绪 SHA）而非 githubCommitSha（Bugbot High）', () => {
    const OLD = 'aaaaaaaa00112233445566778899aabbccddeeff';
    // docs-only push 把 githubCommitSha 推进到 NEW,但 ciTargetSha 仍是 CI 就绪的 OLD。
    const branch = { githubCommitSha: FULL_SHA, ciTargetSha: OLD, branch: 'feature' } as BranchEntry;
    expect(resolveImageTemplate('ghcr.io/x/api:sha-${CDS_COMMIT_SHA}', branch)).toBe(`ghcr.io/x/api:sha-${OLD}`);
    // ciTargetSha 未设时退回 githubCommitSha。
    const noTarget = { githubCommitSha: FULL_SHA, branch: 'feature' } as BranchEntry;
    expect(resolveImageTemplate('ghcr.io/x/api:sha-${CDS_COMMIT_SHA}', noTarget)).toBe(`ghcr.io/x/api:sha-${FULL_SHA}`);
  });

  it('slugifyBranchForImage 对齐 docker/metadata-action(保留大小写/下划线/点, / 与空格→ -)', () => {
    expect(slugifyBranchForImage('my/branch')).toBe('my-branch');
    expect(slugifyBranchForImage('Codex/fix')).toBe('Codex-fix');
    expect(slugifyBranchForImage('release/v1.2')).toBe('release-v1.2');
    expect(slugifyBranchForImage('Feature/Foo_Bar')).toBe('Feature-Foo_Bar');
    expect(slugifyBranchForImage('--main')).toBe('main'); // 去前导 '-'(Docker tag 不能以 '-' 开头)
  });

  it('resolveActiveDeployModeId 优先级 分支override > 基线 > 项目默认', () => {
    const p = expressApiProfile();
    expect(resolveActiveDeployModeId(p, undefined, { api: 'express' })).toBe('express');
    const branch = { profileOverrides: { api: { activeDeployMode: 'dev' } } } as unknown as BranchEntry;
    expect(resolveActiveDeployModeId(p, branch, { api: 'express' })).toBe('dev');
  });

  it('branchUsesPrebuiltMode 命中 prebuilt 模式', () => {
    const p = expressApiProfile();
    expect(branchUsesPrebuiltMode([p], undefined, { api: 'express' })).toBe(true);
    expect(branchUsesPrebuiltMode([p], undefined, { api: 'dev' })).toBe(false);
    expect(branchUsesPrebuiltMode([p], undefined, undefined)).toBe(false);
  });

  it('applyDefaultDeployModesToBranch 把已有分支(原 dev)对齐到项目默认 express（强制对齐核心）', () => {
    const p = expressApiProfile();
    const branch = { profileOverrides: { api: { activeDeployMode: 'dev' } } } as unknown as BranchEntry;
    applyDefaultDeployModesToBranch(branch, { api: 'express' }, [p]);
    expect(branch.profileOverrides!.api.activeDeployMode).toBe('express');
  });

  it('applyDefaultDeployModesToBranch 拒绝失效默认模式，不能悄悄使用源码基线', () => {
    const branch = {} as BranchEntry;
    expect(() => applyDefaultDeployModesToBranch(branch, { api: 'removed-express' }, [expressApiProfile()]))
      .toThrow(/项目默认模式.*已不存在/);
    expect(branch.profileOverrides).toBeUndefined();
  });

  it('applyDefaultDeployModesToBranch 整批先校验，后项失效时前项也不修改', () => {
    const api = expressApiProfile();
    const worker = { ...api, id: 'worker' };
    const branch = branchWithEnv('dev');
    const before = structuredClone(branch);
    let error: unknown;
    try { applyDefaultDeployModesToBranch(branch, { api: 'express', worker: 'removed-express' }, [api, worker]); }
    catch (caught) { error = caught; }
    expect(branch).toEqual(before);
    expect(error).toMatchObject({ code: 'invalid_default_deploy_mode' });
  });

  it.each(['toString', 'constructor'])('applyDefaultDeployModesToBranch 不把继承属性 %s 当有效模式', mode => {
    const branch = {} as BranchEntry;
    expect(() => applyDefaultDeployModesToBranch(branch, { api: mode }, [expressApiProfile()]))
      .toThrow(/项目默认模式.*已不存在/);
    expect(branch.profileOverrides).toBeUndefined();
  });

  it('applyDefaultDeployModesToBranch 允许同名的自有模式对象，删除 Profile 的旧默认不阻断', () => {
    const profile = { ...expressApiProfile(), deployModes: { constructor: { label: '同名模式', prebuilt: true } } };
    const branch = {} as BranchEntry;
    applyDefaultDeployModesToBranch(branch, { api: 'constructor', removedProfile: 'old' }, [profile]);
    expect(branch.profileOverrides).toEqual({ api: { activeDeployMode: 'constructor' } });
  });

  it.each([undefined, null, ''])('applyDefaultDeployModesToBranch 保留已有空默认语义: %s', mode => {
    const branch = branchWithEnv('express');
    applyDefaultDeployModesToBranch(branch, { api: mode } as Record<string, string>, [expressApiProfile()]);
    expect(branch.profileOverrides?.api).toEqual({ activeDeployMode: '', env: { KEEP: 'yes' } });
  });

  it('classifyDeployRuntime 把 express 归类为 release', () => {
    expect(classifyDeployRuntime('express', '极速版（CI 预构建）')).toBe('release');
    expect(classifyDeployRuntime('dev', '开发模式')).toBe('source');
  });

  it('preparePrebuiltImageClaim 拒绝非 40 位 SHA', () => {
    const plan = preparePrebuiltImageClaim({} as BranchEntry, [expressApiProfile()], {
      commitSha: 'deadbeef',
      nowIso: '2026-07-07T00:00:00.000Z',
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe('invalid_commit_sha');
  });

  it('preparePrebuiltImageClaim 拒绝非 prebuilt 分支', () => {
    const profile = expressApiProfile();
    const branch = {
      id: 'p1-feature',
      branch: 'feature',
      profileOverrides: { api: { activeDeployMode: 'dev' } },
    } as unknown as BranchEntry;
    const plan = preparePrebuiltImageClaim(branch, [profile], {
      commitSha: FULL_SHA,
      nowIso: '2026-07-07T00:00:00.000Z',
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe('branch_not_prebuilt');
  });

  it('preparePrebuiltImageClaim 将已成功的 prebuilt 镜像认领为当前 ciTargetSha', () => {
    const oldSha = 'aaaaaaaa00112233445566778899aabbccddeeff';
    const branch = {
      id: 'p1-feature',
      branch: 'feature',
      githubCommitSha: oldSha,
      ciImageStatus: 'ready',
      ciTargetSha: oldSha,
      profileOverrides: { api: { activeDeployMode: 'express' } },
    } as unknown as BranchEntry;

    const plan = preparePrebuiltImageClaim(branch, [expressApiProfile()], {
      commitSha: FULL_SHA,
      workflowRunUrl: 'https://github.com/inernoro/prd_agent/actions/runs/123',
      nowIso: '2026-07-07T00:00:00.000Z',
    });

    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.patch).toMatchObject({
        githubCommitSha: FULL_SHA,
        ciImageStatus: 'ready',
        ciTargetSha: FULL_SHA,
        ciWorkflowConclusion: 'success',
        ciWorkflowRunUrl: 'https://github.com/inernoro/prd_agent/actions/runs/123',
        ciWaitingSince: '',
        ciImageError: '',
      });
      expect(plan.previous.ciTargetSha).toBe(oldSha);
      expect(plan.noChange).toBe(false);
    }
  });

  it('resolveEffectiveProfile 在 express 下应用 prebuilt + containerPort + 镜像模板', () => {
    const p = expressApiProfile();
    const branch = {
      id: 'p1-main',
      branch: 'main',
      githubCommitSha: FULL_SHA,
      profileOverrides: { api: { activeDeployMode: 'express' } },
    } as unknown as BranchEntry;
    const eff = resolveEffectiveProfile(p, branch);
    expect(eff.prebuiltImage).toBe(true);
    expect(eff.containerPort).toBe(8080);
    expect(eff.dockerImage).toBe(`ghcr.io/inernoro/prd_agent/prdagent-server:sha-${FULL_SHA}`);
    // 关键：express 无 command 时不继承 baseline 源码命令,置空 → 用镜像 ENTRYPOINT。
    expect(eff.command || '').toBe('');
  });

  it('resolveEffectiveProfile 带 fallbackImage 有序回退链时逐元素解析模板（Codex P1）', () => {
    const p = expressApiProfile();
    p.deployModes!.express.fallbackImage = [
      'ghcr.io/inernoro/prd_agent/prdagent-server:branch-${CDS_BRANCH_SLUG}',
      'ghcr.io/inernoro/prd_agent/prdagent-server:branch-main',
    ];
    const branch = {
      id: 'p1-main', branch: 'Feat/Cool', githubCommitSha: FULL_SHA,
      profileOverrides: { api: { activeDeployMode: 'express' } },
    } as unknown as BranchEntry;
    const eff = resolveEffectiveProfile(p, branch);
    expect(eff.dockerImage).toBe(`ghcr.io/inernoro/prd_agent/prdagent-server:sha-${FULL_SHA}`);
    // 回退链逐元素解析:① 本分支 tag(branch-Feat-Cool,保留大小写,保住本分支已有改动) ② 固定 branch-main。
    expect(eff.fallbackImage).toEqual([
      'ghcr.io/inernoro/prd_agent/prdagent-server:branch-Feat-Cool',
      'ghcr.io/inernoro/prd_agent/prdagent-server:branch-main',
    ]);
  });

  it('normalizeFallbackImages 把 string|string[]|undefined 规整为去空去重数组', () => {
    expect(normalizeFallbackImages(undefined)).toEqual([]);
    expect(normalizeFallbackImages('a:1')).toEqual(['a:1']);
    expect(normalizeFallbackImages(['a:1', ' ', 'b:2'])).toEqual(['a:1', 'b:2']);
  });
});

// ── dispatcher 集成 ───────────────────────────────────────────────────

class MockShell implements IShellExecutor {
  async exec() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}
class MockWorktree extends WorktreeService {
  override async create() { /* no-op */ }
}

function buildConfig(): CdsConfig {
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
  };
}

describe('极速版 — dispatcher', () => {
  let tmp: string;
  let stateService: StateService;
  let dispatcher: GitHubWebhookDispatcher;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-ciexpress-'));
    stateService = new StateService(path.join(tmp, 'state.json'), tmp);
    stateService.load();
    stateService.addProject({
      id: 'p1',
      slug: 'proj',
      name: 'Proj',
      kind: 'git',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      githubRepoFullName: 'octocat/repo',
      githubInstallationId: 42,
      defaultDeployModes: { api: 'express' },
    });
    stateService.addBuildProfile(expressApiProfile());
    const shell = new MockShell();
    dispatcher = new GitHubWebhookDispatcher({
      stateService,
      worktreeService: new MockWorktree(shell),
      shell,
      config: buildConfig(),
    });
  });

  async function pushOnce(sha = FULL_SHA) {
    return dispatcher.handle('push', {
      ref: 'refs/heads/feature',
      after: sha,
      repository: { id: 1, full_name: 'octocat/repo' },
    });
  }

  describe('推送缺失时核对已接入预览分支', () => {
    const next = 'b'.repeat(40);
    const makeReceipt = () => ({
      action: 'completed', repository: { full_name: 'octocat/repo' }, installation: { id: 42 },
      workflow_run: {
        id: 156, run_attempt: 1, head_branch: 'feature', head_sha: next, event: 'push',
        status: 'completed', conclusion: 'success', path: '.github/workflows/branch-image.yml',
        actor: { login: 'publisher', type: 'User' }, head_repository: { full_name: 'octocat/repo' },
        created_at: new Date().toISOString(),
      },
    });
    const tip = () => ({
      sha: next, parents: [{ sha: FULL_SHA }], commit: { message: 'Update cycling page' },
      files: [{ filename: 'prd-admin/public/map-first-project.html', status: 'modified' }],
    });

    async function setup(data: unknown = tip(), status = 200, headers?: Headers) {
      const { branchId } = await pushOnce();
      const branch = stateService.getBranch(branchId!)!;
      stateService.updateBranchGithubMeta(branch.id, { ciImageStatus: 'ready', ciWorkflowConclusion: 'success' });
      const fetchImpl = vi.fn(async () => ({
        status, ok: status === 200, statusText: '', ...(headers && { headers }), json: async () => data, text: async () => JSON.stringify(data),
      }));
      const githubApp = new GitHubAppClient({ appId: '1', privateKey: '', fetchImpl });
      vi.spyOn(githubApp, 'getInstallationToken').mockResolvedValue('test-only');
      const shell = new MockShell();
      const record = vi.fn();
      const runPushRules = vi.fn(async () => 1);
      const receiver = new GitHubWebhookDispatcher({
        stateService, shell, worktreeService: new MockWorktree(shell), config: buildConfig(), githubApp,
        runPushRules, serverEventLogStore: { record },
      });
      return { branch, receiver, fetchImpl, record, runPushRules, githubApp };
    }

    it('只有构建成功回执也能补认单次续改，重复回执和迟到的 push 都不再部署或退回等待', async () => {
      const { branch, receiver, fetchImpl, record, runPushRules } = await setup();
      const receipt = makeReceipt();
      const result = await receiver.handle('workflow_run', receipt);
      expect(result.deployRequest).toEqual({ branchId: branch.id, commitSha: next });
      expect(branch).toMatchObject({ githubCommitSha: next, ciTargetSha: next, ciImageStatus: 'ready',
        ciRunTiming: { targetSha: next, runId: receipt.workflow_run.id }, githubSenderLogin: 'publisher' });
      expect(fetchImpl).toHaveBeenCalledWith('https://api.github.com/repos/octocat/repo/commits/refs%2Fheads%2Ffeature?per_page=100',
        expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }));
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        branchId: branch.id, details: expect.objectContaining({ decision: 'verified', actualSha: next, status: 200 }),
      }));
      expect(runPushRules).not.toHaveBeenCalled();
      expect((await receiver.handle('workflow_run', receipt)).deployRequest).toBeUndefined();
      expect((await pushOnce(next)).deployRequest).toBeUndefined();
      expect(branch.ciImageStatus).toBe('ready');
      expect(fetchImpl).toHaveBeenCalledOnce();
    });

    it.each([
      ['GitHub 分支已前进', { ...tip(), sha: 'c'.repeat(40) }, 'not-tip'],
      ['父版本不是本地上次记录', { ...tip(), parents: [{ sha: 'c'.repeat(40) }] }, 'not-direct-child'],
      ['合并提交', { ...tip(), parents: [{ sha: FULL_SHA }, { sha: next }] }, 'incomplete'],
      ['文件清单可能被分页截断', { ...tip(), files: Array(100).fill(tip().files[0]) }, 'incomplete'],
      ['提交信息要求跳过', { ...tip(), commit: { message: 'changes [skip ci]' } }, 'skip-marker'],
      ['纯文档变更', { ...tip(), files: [{ filename: 'README.md' }] }, 'docs-only'],
      ['GitHub 没返回改动', { ...tip(), files: [] }, 'incomplete'],
    ])('%s 时不按构建成功直接部署', async (_, data, decision) => {
      const { branch, receiver, record } = await setup(data);
      expect((await receiver.handle('workflow_run', makeReceipt())).deployRequest).toBeUndefined();
      expect(branch).toMatchObject({ githubCommitSha: FULL_SHA, ciTargetSha: FULL_SHA, ciImageStatus: 'ready' });
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ decision }) }));
    });

    it.each([
      ['来自 fork', { head_repository: { full_name: 'fork/repo' } }],
      ['来自 PR', { event: 'pull_request' }],
      ['跨分支', { head_branch: 'another' }],
      ['机器人推送', { actor: { login: 'ci[bot]', type: 'Bot' } }],
      ['构建失败', { conclusion: 'failure' }],
      ['重跑旧任务', { run_attempt: 2 }],
      ['无明确工作流文件', { path: undefined, name: 'Branch Image' }],
    ])('%s 时不查询也不改目标版本', async (_, override) => {
      const { branch, receiver, fetchImpl } = await setup();
      const receipt = makeReceipt();
      Object.assign(receipt.workflow_run, override);
      expect((await receiver.handle('workflow_run', receipt)).deployRequest).toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(branch.githubCommitSha).toBe(FULL_SHA);
    });

    it('试算、不同安装、暂停、关闭推送、固定版本和主干均不主动认领', async () => {
      const { branch, receiver, fetchImpl } = await setup();
      const receipt = makeReceipt();
      await receiver.handle('workflow_run', receipt, { dryRun: true });
      await receiver.handle('workflow_run', { ...receipt, installation: { id: 43 } });
      stateService.setProjectPaused('p1', true);
      await receiver.handle('workflow_run', receipt);
      stateService.setProjectPaused('p1', false);
      stateService.getProject('p1')!.githubEventPolicy = { push: false };
      await receiver.handle('workflow_run', receipt);
      stateService.getProject('p1')!.githubEventPolicy = {};
      stateService.updateProject('p1', { githubAutoDeploy: false });
      await receiver.handle('workflow_run', receipt);
      stateService.updateProject('p1', { githubAutoDeploy: true });
      branch.pinnedCommit = FULL_SHA;
      await receiver.handle('workflow_run', receipt);
      branch.pinnedCommit = undefined;
      stateService.updateProject('p1', { gitDefaultBranch: 'feature' });
      await receiver.handle('workflow_run', receipt);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(branch.ciTargetSha).toBe(FULL_SHA);
    });

    it('漏收推送时与正常推送遵循相同策略，显式启用优先于旧开关', async () => {
      const { branch, receiver } = await setup();
      stateService.updateProject('p1', { githubAutoDeploy: false });
      stateService.getProject('p1')!.githubEventPolicy = { push: true };
      const receipt = await receiver.handle('workflow_run', makeReceipt());
      expect(receipt.deployRequest).toEqual({ branchId: branch.id, commitSha: next });
    });

    it('只认本项目的改动范围，移出范围的重命名也要计入原路径', async () => {
      const { branch, receiver } = await setup();
      stateService.updateBuildProfile('api', { buildScope: ['prd-api/**'] });
      expect((await receiver.handle('workflow_run', makeReceipt())).deployRequest).toBeUndefined();
      const renamed = await setup({ ...tip(), files: [{
        filename: 'prd-admin/index.html', previous_filename: 'prd-api/index.html', status: 'renamed',
      }] });
      expect((await renamed.receiver.handle('workflow_run', makeReceipt())).deployRequest).toEqual({ branchId: branch.id, commitSha: next });
    });

    it('上游拒绝后记录脱敏响应，原 push 迟到时仍能按原规则认领缓存', async () => {
      const { receiver, record, branch } = await setup({ message: 'sensitive payload' }, 403);
      expect((await receiver.handle('workflow_run', makeReceipt())).deployRequest).toBeUndefined();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ status: 403, decision: 'http', upstreamError: 'other' }) }));
      expect(JSON.stringify(record.mock.calls)).not.toMatch(/sensitive payload|test-only/);
      expect((await receiver.handle('push', { ref: 'refs/heads/feature', after: next,
        repository: { id: 1, full_name: 'octocat/repo' } })).deployRequest).toEqual({ branchId: branch.id, commitSha: next });
    });

    it('GitHub 拒绝读取时能定位具体请求，既不回显补丁也不改变部署目标', async () => {
      const denial = { message: 'Resource not accessible by integration', privateDetails: 'do-not-log' };
      const headers = new Headers({
        'x-github-request-id': 'ABCD:1234', 'content-type': 'application/json; charset=utf-8',
        'set-cookie': 'do-not-log',
      });
      const { branch, receiver, record } = await setup(denial, 403, headers);
      expect((await receiver.handle('workflow_run', makeReceipt())).deployRequest).toBeUndefined();
      expect(record.mock.calls[0][0]).toMatchObject({
        projectId: 'p1', branchId: branch.id, requestId: 'workflow-run-156-1',
        details: { status: 403, decision: 'http', upstreamId: 'ABCD:1234',
          upstreamError: 'Resource not accessible by integration',
          audit: { received: true, contentType: 'application/json', parsed: true, durationMs: expect.any(Number) } },
      });
      expect(JSON.stringify(record.mock.calls)).not.toContain('do-not-log');
      expect(branch.ciTargetSha).toBe(FULL_SHA);
    });

    it('响应缺项与超时能区分，旧预览保持可用', async () => {
      const { branch, receiver, fetchImpl, record } = await setup({ ...tip(), files: [{ filename: '  ' }] });
      await receiver.handle('workflow_run', makeReceipt());
      fetchImpl.mockRejectedValueOnce(new DOMException('do-not-log', 'TimeoutError'));
      await receiver.handle('workflow_run', makeReceipt());
      expect(record.mock.calls[0][0].details).toMatchObject({
        decision: 'incomplete', audit: { received: true, parsed: true, invalidField: 'files.filename', invalidValue: 'blank:2' },
      });
      expect(record.mock.calls[1][0].details).toMatchObject({ decision: 'timeout', audit: { received: false } });
      expect(JSON.stringify(record.mock.calls)).not.toContain('do-not-log');
      expect(branch).toMatchObject({ ciTargetSha: FULL_SHA, ciImageStatus: 'ready' });
    });

    it('网络和响应解析失败均保持原版本并留下不同原因', async () => {
      const { branch, receiver, fetchImpl, record } = await setup();
      fetchImpl.mockRejectedValueOnce(new Error('private payload'));
      await receiver.handle('workflow_run', makeReceipt());
      fetchImpl.mockResolvedValueOnce({ status: 200, ok: true, statusText: '',
        json: async () => { throw new Error('private payload'); }, text: async () => 'private payload' });
      await receiver.handle('workflow_run', makeReceipt());
      expect(record.mock.calls.map(([entry]) => entry.details.decision)).toEqual(['network', 'invalid-json']);
      expect(JSON.stringify(record.mock.calls)).not.toContain('private payload');
      expect(branch.ciTargetSha).toBe(FULL_SHA);
    });

    it('核对中暂停项目，不会派发旧请求', async () => {
      const { receiver, branch, fetchImpl } = await setup();
      const pending = receiver.handle('workflow_run', makeReceipt());
      stateService.setProjectPaused('p1', true);
      expect((await pending).deployRequest).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(branch.ciTargetSha).toBe(FULL_SHA);
    });

    it('同仓两项目只读一次分支头，对各自范围分别作决定', async () => {
      const { branch, receiver, fetchImpl } = await setup();
      stateService.addProject({ ...stateService.getProject('p1')!, id: 'p2', name: 'Other', slug: 'other' });
      stateService.addBuildProfile({ ...expressApiProfile(), id: 'other-api', projectId: 'p2', buildScope: ['prd-api/**'] });
      const other = { ...branch, projectId: 'p2', id: 'p2-feature',
        profileOverrides: { 'other-api': { activeDeployMode: 'express' } } };
      stateService.addBranch(other);
      const result = await receiver.handle('workflow_run', makeReceipt());
      expect(result.deployRequest).toEqual({ branchId: branch.id, commitSha: next });
      expect(result.fanout?.[0].deployRequest).toBeUndefined();
      expect(other.ciTargetSha).toBe(FULL_SHA);
      expect(fetchImpl).toHaveBeenCalledOnce();
    });

    it('并发重复通知只派发一次', async () => {
      const { receiver } = await setup();
      const results = await Promise.all([receiver.handle('workflow_run', makeReceipt()), receiver.handle('workflow_run', makeReceipt())]);
      expect(results.filter(result => result.deployRequest)).toHaveLength(1);
    });

    it('远程查询间收到更新 push，不会覆盖新目标', async () => {
      const { receiver, branch } = await setup();
      const pending = receiver.handle('workflow_run', makeReceipt());
      const newer = 'c'.repeat(40);
      await pushOnce(newer);
      expect((await pending).deployRequest).toBeUndefined();
      expect(branch).toMatchObject({ githubCommitSha: newer, ciTargetSha: newer, ciImageStatus: 'waiting' });
    });

    it.each([false, true])('工作流核验期间允许文档更新，仅由更新的代码接管部署（新代码 %s）', async hasNewerCode => {
      const { branch, receiver, githubApp } = await setup();
      let release!: () => void;
      const held = new Promise<'exists'>(resolve => { release = () => resolve('exists'); });
      const check = vi.spyOn(githubApp, 'workflowFileExists').mockReturnValueOnce(held).mockResolvedValue('exists');
      const push = (after: string, file: string) => receiver.handle('push', {
        ref: 'refs/heads/feature', after, repository: { id: 1, full_name: 'octocat/repo' },
        commits: [{ id: after, modified: [file] }],
      });
      const pending = push(next, 'prd-admin/page.ts');
      expect(check).toHaveBeenCalledTimes(1);
      const target = hasNewerCode ? 'c'.repeat(40) : next;
      if (hasNewerCode) expect((await push(target, 'prd-admin/page.ts')).action).toBe('ci-image-waiting');
      const docs = 'd'.repeat(40);
      expect((await push(docs, 'README.md')).action).toBe('ignored-doc-only');
      release();
      expect((await pending).action).toBe(hasNewerCode ? 'ignored-event' : 'ci-image-waiting');
      const receipt = makeReceipt();
      receipt.workflow_run.head_sha = target;
      expect((await receiver.handle('workflow_run', receipt)).deployRequest)
        .toEqual({ branchId: branch.id, commitSha: target });
      expect(branch).toMatchObject({ githubCommitSha: docs, ciTargetSha: target, ciImageStatus: 'ready' });
    });

    it('收到 push 校验工作流期间到达的回执也能被认领', async () => {
      const { receiver, branch } = await setup();
      const pending = receiver.handle('push', {
        ref: 'refs/heads/feature', after: next, repository: { id: 1, full_name: 'octocat/repo' },
      });
      const results = await Promise.all([pending, receiver.handle('workflow_run', makeReceipt())]);
      expect(results.filter(result => result.deployRequest)).toHaveLength(1);
      expect(branch).toMatchObject({ githubCommitSha: next, ciTargetSha: next, ciImageStatus: 'ready' });
    });
  });

  it('归档期间新push与迟到CI完成都不自动重新部署', async () => {
    const pushed = await pushOnce();
    const branch = stateService.getBranch(pushed.branchId!)!;
    branch.archive = { archivedAt: new Date().toISOString(), retireAt: '2026-12-09T00:00:00Z', reason: 'manual', actor: 'user' };
    const completed = await dispatcher.handle('workflow_run', { action: 'completed',
      workflow_run: { id: 90, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' } });
    expect(completed.deployRequest).toBeUndefined();
    const next = await pushOnce('a'.repeat(40)); expect(next.deployRequest).toBeUndefined();
    expect(branch.archive).toBeTruthy(); expect(branch.ciTargetSha).toBe(FULL_SHA);
  });

  it.each(['2099-01-01T00:00:00Z', '2000-01-01T00:00:00Z'])('GitHub删除归档分支时保留数据，由生命周期决定到期回收：%s', async retireAt => {
    const pushed = await pushOnce(), branch = stateService.getBranch(pushed.branchId!)!;
    stateService.getProject('p1')!.githubEventPolicy = { delete: true };
    branch.archive = { archivedAt: new Date().toISOString(), retireAt, reason: 'manual', actor: 'user' };
    const deleted = await dispatcher.handle('delete', { ref: 'feature', ref_type: 'branch', repository: { full_name: 'octocat/repo' } });
    expect(deleted.action).toBe('ignored-event'); expect(deleted.branchDeleteRequest).toBeUndefined();
    expect(deleted.stopRequest).toBeUndefined(); expect(deleted.tombstoneRequest).toBeUndefined();
    expect(stateService.getBranch(branch.id)?.archive?.retireAt).toBe(retireAt);
  });

  it.each([false, true])('失效项目默认模式在新 webhook 分支创建前拒绝，dryRun=%s', async dryRun => {
    stateService.getProject('p1')!.defaultDeployModes = { api: 'removed-express' };
    const create = vi.spyOn(MockWorktree.prototype, 'create');
    try {
      const result = await dispatcher.handle('push', { ref: 'refs/heads/feature', after: FULL_SHA, repository: { id: 1, full_name: 'octocat/repo' } }, { dryRun });
      expect(result).toMatchObject({ action: 'project-dispatch-failed', message: expect.stringMatching(/项目默认模式.*已不存在/) });
      expect(result.deployRequest).toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(stateService.getAllBranches()).toEqual([]);
    } finally { create.mockRestore(); }
  });

  it('新 webhook 分支发布到 State 前已冻结项目默认，建 worktree 中途改默认不产生半分支', async () => {
    stateService.updateBuildProfile('api', {cacheMounts:[{kind:'bind',hostPath:'/owned/fixture-config',containerPath:'/fixture-config',readOnly:true}]});
    const create = vi.spyOn(MockWorktree.prototype, 'create').mockImplementationOnce(async () => {
      stateService.getProject('p1')!.defaultDeployModes = { api: 'removed-express' };
    });
    const originalAdd = stateService.addBranch.bind(stateService);
    const add = vi.spyOn(stateService, 'addBranch').mockImplementation(entry => {
      expect(entry.profileOverrides?.api?.activeDeployMode).toBe('express');
      originalAdd(entry);
    });
    try {
      const result = await pushOnce();
      expect(result.action).toBe('ci-image-waiting');
      expect(create).toHaveBeenCalledOnce();
      expect(stateService.getAllBranches()).toHaveLength(1);
      expect(stateService.getAllBranches()[0].profileOverrides?.api?.activeDeployMode).toBe('express');
    } finally { create.mockRestore(); add.mockRestore(); }
  });

  it('push 在极速版分支 → ci-image-waiting,不返回 deployRequest,置 waiting', async () => {
    const result = await pushOnce();
    expect(result.action).toBe('ci-image-waiting');
    expect(result.deployRequest).toBeUndefined();
    const branch = stateService.getBranch(result.branchId!);
    expect(branch?.ciImageStatus).toBe('waiting');
    expect(branch?.ciTargetSha).toBe(FULL_SHA);
    // 极速版 override 已回填到新分支
    expect(branch?.profileOverrides?.api?.activeDeployMode).toBe('express');
  });

  // 入口校验（debt.cds.removed-branch-pages #7，2026-07-09）
  it('入口校验：仓库缺 branch-image.yml → 不进 waiting，直接归因 failed', async () => {
    const shell = new MockShell();
    const dispatcherWithApp = new GitHubWebhookDispatcher({
      stateService,
      worktreeService: new MockWorktree(shell),
      shell,
      config: buildConfig(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      githubApp: { workflowFileExists: async () => 'missing' } as any,
    });
    const result = await dispatcherWithApp.handle('push', {
      ref: 'refs/heads/feature',
      after: FULL_SHA,
      repository: { id: 1, full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-workflow-missing');
    expect(result.deployRequest).toBeUndefined();
    const branch = stateService.getBranch(result.branchId!);
    expect(branch?.ciImageStatus).toBe('failed');
    expect(branch?.ciImageError).toContain('branch-image.yml');
    expect(branch?.ciWaitingSince).toBeFalsy();
  });

  it('入口校验：contents API 异常（unknown）→ fail-open 照旧 waiting', async () => {
    const shell = new MockShell();
    const dispatcherWithApp = new GitHubWebhookDispatcher({
      stateService,
      worktreeService: new MockWorktree(shell),
      shell,
      config: buildConfig(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      githubApp: { workflowFileExists: async () => 'unknown' } as any,
    });
    const result = await dispatcherWithApp.handle('push', {
      ref: 'refs/heads/feature',
      after: FULL_SHA,
      repository: { id: 1, full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-waiting');
    expect(stateService.getBranch(result.branchId!)?.ciImageStatus).toBe('waiting');
  });

  it('极速版构建中回执更新同分支与提交的进度和计时，但不派发部署', async () => {
    const pushed = await pushOnce();
    const run = { id: 93, status: 'in_progress', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA,
      head_branch: 'feature', created_at: '2026-12-07T00:00:00Z', run_started_at: '2026-12-07T00:00:05Z' };
    const repository = { full_name: 'octocat/repo' };
    await dispatcher.handle('workflow_run', { action: 'in_progress', workflow_run: { ...run, head_branch: 'other' }, repository });
    expect(stateService.getBranch(pushed.branchId!)?.ciRunTiming).toBeUndefined();
    const progress = await dispatcher.handle('workflow_run', { action: 'in_progress', workflow_run: run, repository });
    expect(progress.deployRequest).toBeUndefined();
    expect(stateService.getBranch(pushed.branchId!)).toMatchObject({ ciImageStatus: 'waiting', ciDiagnosis: { code: 'building' },
      ciRunTiming: { targetSha: FULL_SHA, runId: 93, queuedAt: run.created_at, startedAt: run.run_started_at } });
    const done = await dispatcher.handle('workflow_run', { action: 'completed', workflow_run: { ...run, status: 'completed', conclusion: 'success' }, repository });
    expect(done.deployRequest).toEqual({ branchId: pushed.branchId, commitSha: FULL_SHA });
    expect(stateService.getBranch(pushed.branchId!)?.ciRunTiming).toMatchObject({ startedAt: run.run_started_at, receivedAt: expect.any(String) });
  });

  it('workflow_run(branch-image.yml, success) → ci-image-ready + deployRequest', async () => {
    const pushed = await pushOnce();
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 1,
        name: 'Branch Image',
        path: '.github/workflows/branch-image.yml',
        head_sha: FULL_SHA,
        conclusion: 'success',
        html_url: 'https://github.com/octocat/repo/actions/runs/1',
      },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-ready');
    expect(result.deployRequest).toEqual({ branchId: pushed.branchId, commitSha: FULL_SHA });
    const ready = stateService.getBranch(pushed.branchId!);
    expect(ready?.ciImageStatus).toBe('ready');
    // ciTargetSha 必须与 head_sha 一致,否则 check_run 闸门会卡（Bugbot: CI ready omits target SHA）。
    expect(ready?.ciTargetSha).toBe(FULL_SHA);
  });

  it('docs-only 跳过的 commit 不被 workflow_run 自动部署（Codex P2: don\'t fallback-deploy docs-only CI runs）', async () => {
    const pushed = await pushOnce();
    // 先让 FULL_SHA 就绪并部署。
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 80, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('ready');
    // docs-only push 到 NEW:分支是 ready(非 waiting),只刷新 githubCommitSha,
    // 不推进 ciTargetSha(仍 FULL_SHA),显式不部署。
    const NEW = 'eeee5555ffff6666aaaa7777bbbb8888cccc9999';
    const doc = await dispatcher.handle('push', {
      ref: 'refs/heads/feature', after: NEW, repository: { id: 1, full_name: 'octocat/repo' },
      commits: [{ id: NEW, added: [], removed: [], modified: ['README.md'] }],
    });
    expect(doc.action).toBe('ignored-doc-only');
    expect(stateService.getBranch(pushed.branchId!)?.ciTargetSha).toBe(FULL_SHA);
    // NEW 的 CI 完成 → 不应自动部署(docs-only 已显式跳过),strict matcher 落空 → ack/缓存。
    const wf = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 81, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: NEW, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(wf.action).toBe('workflow-acknowledged');
    expect(wf.deployRequest).toBeUndefined();
    // 分支仍指向旧的就绪 SHA,未被 NEW 顶替部署。
    expect(stateService.getBranch(pushed.branchId!)?.ciTargetSha).toBe(FULL_SHA);
  });

  it('分支已切回非极速版 → workflow_run 完成不再被认领自动重部署（Codex P2: re-check mode before consuming CI completions）', async () => {
    const pushed = await pushOnce(); // waiting, express
    // 用户把 override 从 express 切回 dev（CI 字段可能还残留）。
    stateService.setBranchProfileOverride(pushed.branchId!, 'api', { activeDeployMode: 'dev' } as any);
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 90, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('workflow-acknowledged');
    expect(result.deployRequest).toBeUndefined();
  });

  it('workflow_run(branch-image.yml, failure) → ci-image-failed,无 deployRequest', async () => {
    const pushed = await pushOnce();
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 2,
        name: 'Branch Image',
        path: '.github/workflows/branch-image.yml',
        head_sha: FULL_SHA,
        conclusion: 'failure',
        html_url: 'https://github.com/octocat/repo/actions/runs/2',
      },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-failed');
    expect(result.deployRequest).toBeUndefined();
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('failed');
  });

  it('workflow_run 来自非预构建工作流(ci.yml) → ack 不触发部署', async () => {
    await pushOnce();
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 3,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        head_sha: FULL_SHA,
        conclusion: 'success',
      },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('workflow-acknowledged');
    expect(result.deployRequest).toBeUndefined();
  });

  it('workflow_run head_sha 不匹配任何等待分支 → ack', async () => {
    await pushOnce();
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 4,
        name: 'Branch Image',
        path: '.github/workflows/branch-image.yml',
        head_sha: 'ffffffffffffffffffffffffffffffffffffffff',
        conclusion: 'success',
      },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('workflow-acknowledged');
    expect(result.deployRequest).toBeUndefined();
  });

  it('CI 失败后 re-run 同 SHA 成功 → failed 恢复 ready + deployRequest（Codex review）', async () => {
    const pushed = await pushOnce();
    // 第一次失败
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 10, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, conclusion: 'failure' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('failed');
    // re-run 同 SHA 成功 → 应恢复 ready + 部署（不需再 push）
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 11, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-ready');
    expect(result.deployRequest).toEqual({ branchId: pushed.branchId, commitSha: FULL_SHA });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('ready');
  });

  it('workflow_run head_branch 与等待分支不符 → ack（不误派给同 SHA 的别的分支，Bugbot/Codex review）', async () => {
    await pushOnce(); // 分支名 feature
    const result = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 12, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'other-branch', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('workflow-acknowledged');
    expect(result.deployRequest).toBeUndefined();
  });

  it('dry-run push 在极速版分支 → ci-image-waiting,不返回 deployRequest（Bugbot: dry-run ignores express wait path）', async () => {
    // 先真实建分支（已有 express override）。
    await pushOnce();
    const result = await dispatcher.handle(
      'push',
      { ref: 'refs/heads/feature', after: FULL_SHA, repository: { id: 1, full_name: 'octocat/repo' } },
      { dryRun: true },
    );
    expect(result.action).toBe('ci-image-waiting');
    expect(result.deployRequest).toBeUndefined();
  });

  it('dry-run push 新建极速版分支(项目默认 express) → ci-image-waiting,不返回 deployRequest', async () => {
    // 全新分支,dry-run 不落盘;项目 defaultDeployModes={api:express} → 应模拟出极速版。
    const result = await dispatcher.handle(
      'push',
      { ref: 'refs/heads/brand-new', after: FULL_SHA, repository: { id: 1, full_name: 'octocat/repo' } },
      { dryRun: true },
    );
    expect(result.action).toBe('ci-image-waiting');
    expect(result.deployRequest).toBeUndefined();
    // dry-run 不应真的建分支
    expect(stateService.getBranch('proj-brand-new')).toBeUndefined();
  });

  it('docs-only push 不动 CI 状态,保护正在构建的代码 commit（Bugbot: CI ready without image builds — 防孤儿）', async () => {
    const pushed = await pushOnce(); // waiting, ciTargetSha=FULL_SHA(代码 commit,CI 构建中)
    const NEW_SHA = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const result = await dispatcher.handle('push', {
      ref: 'refs/heads/feature',
      after: NEW_SHA,
      repository: { id: 1, full_name: 'octocat/repo' },
      commits: [{ id: NEW_SHA, added: [], removed: [], modified: ['README.md'] }],
    });
    expect(result.action).toBe('ignored-doc-only');
    const branch = stateService.getBranch(pushed.branchId!);
    // path-filter 下 docs commit 不产镜像 → ciTargetSha 必须**保持**在代码 commit(FULL_SHA),
    // 否则会把正在构建的代码 commit 顶成孤儿;只刷新展示用 githubCommitSha。
    expect(branch?.ciImageStatus).toBe('waiting');
    expect(branch?.ciTargetSha).toBe(FULL_SHA);
    expect(branch?.githubCommitSha).toBe(NEW_SHA);
  });

  it('workflow_run 抢先到达(分支未 stamp waiting) → 缓存,后续 push 认领直接 ready+deploy（Bugbot/Codex P2: 不丢早到的 completion）', async () => {
    // 模拟 push webhook 延迟:先收到 branch-image.yml 成功的 workflow_run。
    const early = await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 20,
        name: 'Branch Image',
        path: '.github/workflows/branch-image.yml',
        head_sha: FULL_SHA,
        head_branch: 'feature',
        conclusion: 'success',
        html_url: 'https://github.com/octocat/repo/actions/runs/20',
      },
      repository: { full_name: 'octocat/repo' },
    });
    expect(early.action).toBe('workflow-acknowledged'); // 暂无分支,已缓存
    expect(early.deployRequest).toBeUndefined();

    // 稍后 push 到达,建分支(极速版) → 应认领缓存的成功结果,直接 ready+deploy,不置 waiting。
    const pushed = await pushOnce();
    expect(pushed.action).toBe('ci-image-ready');
    expect(pushed.deployRequest).toEqual({ branchId: pushed.branchId, commitSha: FULL_SHA });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('ready');
  });

  it('workflow_run 抢先到达且失败 → 后续 push 认领为 failed,不置 waiting 苦等', async () => {
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 21,
        name: 'Branch Image',
        path: '.github/workflows/branch-image.yml',
        head_sha: FULL_SHA,
        head_branch: 'feature',
        conclusion: 'failure',
        html_url: 'https://github.com/octocat/repo/actions/runs/21',
      },
      repository: { full_name: 'octocat/repo' },
    });
    const pushed = await pushOnce();
    expect(pushed.action).toBe('ci-image-failed');
    expect(pushed.deployRequest).toBeUndefined();
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('failed');
  });

  it('同一 SHA 两分支各跑 CI 早到 → 缓存按 head_branch 分键,各自认领不互相吞（Bugbot: shared CI cache single consume）', async () => {
    // 两分支 feature / feature-2 指向同一 commit,GitHub 各发一条带不同 head_branch 的 run。
    for (const br of ['feature', 'feature-2']) {
      const r = await dispatcher.handle('workflow_run', {
        action: 'completed',
        workflow_run: {
          id: br === 'feature' ? 30 : 31,
          name: 'Branch Image',
          path: '.github/workflows/branch-image.yml',
          head_sha: FULL_SHA,
          head_branch: br,
          conclusion: 'success',
          html_url: `https://github.com/octocat/repo/actions/${br}`,
        },
        repository: { full_name: 'octocat/repo' },
      });
      expect(r.action).toBe('workflow-acknowledged'); // 都先缓存
    }
    // 两次 push 各自认领自己的缓存 → 都 ready+deploy,互不吞噬。
    const p1 = await dispatcher.handle('push', {
      ref: 'refs/heads/feature', after: FULL_SHA, repository: { id: 1, full_name: 'octocat/repo' },
    });
    const p2 = await dispatcher.handle('push', {
      ref: 'refs/heads/feature-2', after: FULL_SHA, repository: { id: 1, full_name: 'octocat/repo' },
    });
    expect(p1.action).toBe('ci-image-ready');
    expect(p2.action).toBe('ci-image-ready');
    expect(p1.branchId).not.toBe(p2.branchId);
    expect(stateService.getBranch(p1.branchId!)?.ciImageStatus).toBe('ready');
    expect(stateService.getBranch(p2.branchId!)?.ciImageStatus).toBe('ready');
  });

  it('docs-only push 不认领 docs SHA 的缓存,继续等待代码 commit（path-filter:docs 不产镜像）', async () => {
    const pushed = await pushOnce(); // waiting, ciTargetSha=FULL_SHA(代码 commit)
    const NEW_SHA = 'bbbb2222cccc3333dddd4444eeee5555ffff6666';
    // 假设有一条 NEW_SHA 的 workflow_run 早到并缓存(实际 path-filter 下 docs commit 不会产生
    // 有意义的镜像,这里只验证 docs-only push 不会去认领它、不会顶掉代码 commit 的等待)。
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: {
        id: 40, name: 'Branch Image', path: '.github/workflows/branch-image.yml',
        head_sha: NEW_SHA, head_branch: 'feature', conclusion: 'success',
        html_url: 'https://github.com/octocat/repo/actions/runs/40',
      },
      repository: { full_name: 'octocat/repo' },
    });
    const result = await dispatcher.handle('push', {
      ref: 'refs/heads/feature',
      after: NEW_SHA,
      repository: { id: 1, full_name: 'octocat/repo' },
      commits: [{ id: NEW_SHA, added: [], removed: [], modified: ['README.md'] }],
    });
    // docs-only → 不部署、不认领缓存;仍等待代码 commit FULL_SHA。
    expect(result.action).toBe('ignored-doc-only');
    expect(result.deployRequest).toBeUndefined();
    const branch = stateService.getBranch(pushed.branchId!);
    expect(branch?.ciImageStatus).toBe('waiting');
    expect(branch?.ciTargetSha).toBe(FULL_SHA);
  });

  it('check_run 重跑在极速版 waiting 分支不返回 deployRequest（Bugbot: check run skips CI wait）', async () => {
    const pushed = await pushOnce(); // express, ciImageStatus=waiting
    const result = await dispatcher.handle('check_run', {
      action: 'rerequested',
      check_run: { external_id: pushed.branchId, head_sha: FULL_SHA },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-waiting');
    expect(result.deployRequest).toBeUndefined();
  });

  it('check_run 重跑在极速版 ready 分支放行部署', async () => {
    const pushed = await pushOnce();
    // 让 CI 成功 → ready
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 50, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('ready');
    const result = await dispatcher.handle('check_run', {
      action: 'rerequested',
      check_run: { external_id: pushed.branchId, head_sha: FULL_SHA },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('check-run-requeued');
    expect(result.deployRequest).toEqual({ branchId: pushed.branchId, commitSha: FULL_SHA });
  });

  it('check_run 重跑:ready 的是别的 commit → 仍不放行（Bugbot: check run ignores CI target SHA）', async () => {
    const pushed = await pushOnce(); // ciTargetSha=FULL_SHA
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 60, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'success' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(stateService.getBranch(pushed.branchId!)?.ciImageStatus).toBe('ready');
    // check_run 携带另一个 commit B → ready(针对 A) 不应放行 B 的预构建部署。
    const OTHER_SHA = 'cccc3333dddd4444eeee5555ffff6666aaaa7777';
    const result = await dispatcher.handle('check_run', {
      action: 'rerequested',
      check_run: { external_id: pushed.branchId, head_sha: OTHER_SHA },
      repository: { full_name: 'octocat/repo' },
    });
    expect(result.action).toBe('ci-image-waiting');
    expect(result.deployRequest).toBeUndefined();
    expect(stateService.getBranch(pushed.branchId!)?.githubCommitSha).toBe(FULL_SHA);
  });

  it('新 push 重置 waiting 时清掉旧 ciWorkflowRunUrl（Bugbot: stale CI run link on wait）', async () => {
    const pushed = await pushOnce();
    // 先让上一轮失败并留下 run url。
    await dispatcher.handle('workflow_run', {
      action: 'completed',
      workflow_run: { id: 70, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: FULL_SHA, head_branch: 'feature', conclusion: 'failure', html_url: 'https://github.com/octocat/repo/actions/runs/70' },
      repository: { full_name: 'octocat/repo' },
    });
    expect(stateService.getBranch(pushed.branchId!)?.ciWorkflowRunUrl).toBe('https://github.com/octocat/repo/actions/runs/70');
    // 新 push 同分支新 commit → 重置 waiting,应清掉旧 run url。
    const NEW_SHA = 'dddd4444eeee5555ffff6666aaaa7777bbbb8888';
    await dispatcher.handle('push', { ref: 'refs/heads/feature', after: NEW_SHA, repository: { id: 1, full_name: 'octocat/repo' } });
    const branch = stateService.getBranch(pushed.branchId!);
    expect(branch?.ciImageStatus).toBe('waiting');
    expect(branch?.ciTargetSha).toBe(NEW_SHA);
    // 清空写空串而非 undefined：SSE 下发整 branch、JSON 丢 undefined，'' 才能让客户端
    // merge 真正覆盖旧链接（PR #922 Bugbot/Codex P2）。两者都 falsy，UI 同样隐藏「查看构建」。
    expect(branch?.ciWorkflowRunUrl).toBe('');
  });
});
