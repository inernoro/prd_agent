import { ReleaseComparisonReader } from '../services/release-comparison.js';
import { ReleaseBatchService } from '../services/release-batch-service.js';
import { projectResourceNamespace } from '../services/preview-slug.js';
import crypto from 'node:crypto';
import { DEFAULT_RELEASE_SCRIPT_FILE, DEFAULT_RELEASE_CI_WORKFLOW_FILE } from '../domain/release-script-contract.js';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { StateService } from '../services/state.js';
import type { CdsConfig, IShellExecutor, ReleaseStrategy, ReleaseTarget, RemoteHost } from '../types.js';
import { ReleaseService, ReleaseNotStartedError, isReleaseRunTerminal } from '../services/release-service.js';
import { readReleaseHealthSnapshot } from '../services/release-health-snapshot.js';
import {
  discoverReleaseStrategies,
  releaseProjectIdentity,
  validateReleaseStrategy,
} from '../services/release-strategy.js';
import { releaseEvents, type ReleaseEventEnvelope } from '../services/release-events.js';
import { resolveActorFromRequest } from '../services/actor-resolver.js';
import { resolveReleaseActorFromRequest } from '../services/release-actor.js';
import {
  ReleaseTargetHistoryStore,
  recordReleaseTargetUpsert,
} from '../services/release-target-history.js';
import { ReleaseCommitClock } from '../services/release-commit-clock.js';
import {
  ReleaseCommitRailReader,
  type ReleaseCommitRail,
  type ReleaseTargetCommitPosition,
} from '../services/release-commit-rail.js';
import {
  groupReleaseTargetsByEnvironment,
  normalizeReleaseEnvironment,
  type ReleaseEnvironment,
} from '../services/release-environment.js';
import { computeReleaseDora, clampDoraWindowDays, DEFAULT_DORA_WINDOW_DAYS } from '../services/release-dora.js';
import { isSuccessfulReleaseRun, KEEP_SUCCESSFUL_RELEASE_RUNS } from '../services/release-retention.js';
import { buildReleaseLogSnapshot } from '../services/release-log-buffer.js';
import type { ReleaseEnvironmentNote, ReleaseOrderStore } from '../services/release-order-store.js';
import { assertProjectAccess } from './projects.js';

export interface ReleasesRouterDeps {
  /** 环境简称和归组存在这里；没给就不保存这两项。 */
  orderStore?: ReleaseOrderStore;
  /** 与发布中心总览共用一份提交台账；同一个文件只能有一个写入者。 */
  commitClock?: ReleaseCommitClock;
  history?: ReleaseTargetHistoryStore;
  stateService: StateService;
  shell?: IShellExecutor;
  /**
   * repoRoot 只用来定位两个旁路台账文件（变更历史 / commit 时间），故意做成可选：
   * 既有单测只传 worktreeBase，加成必填会把它们全部编译红，而这两个台账缺了
   * 也只是「历史空着」，不影响发布本身。
   */
  config?: Pick<CdsConfig, 'worktreeBase'> & Partial<Pick<CdsConfig, 'repoRoot'>>;
  /**
   * 发布服务实例。**生产必须传**，且必须与注入定时调度器的是同一个。
   *
   * 「目标忙不忙」的判据一半在共享 state（终态 run），另一半只在实例内存里
   * （inFlight：已终态但健康探测仍在收尾的那段 settling）。两个实例各有各的
   * inFlight，于是路由侧正在收尾的发布对调度器不可见 —— isTargetBusy 与
   * startRelease 的双重闸门同时放行，旧发布的收尾逻辑会覆盖掉新发布的结果
   * （Codex review P1，2026-07-29）。
   *
   * 只在单测 / 嵌入式用法里省略，此时自建一个实例即可（进程内只有它一个消费者）。
   */
  releaseService?: ReleaseService;
}

export function createReleasesRouter(deps: ReleasesRouterDeps): Router {
  const router = Router();
  const service = deps.releaseService ?? new ReleaseService(deps.stateService);
  // 没有 repoRoot（单测 / 嵌入式用法）就只在内存里跑，绝不回落到 process.cwd()：
  // 那是别人的目录，往里写审计流水会让每次跑测试都在开发者仓库里留一份垃圾。
  // 生产走 server.ts 传进来的完整 CdsConfig，repoRoot 必然有值。
  const batches = new ReleaseBatchService(deps.stateService, service);
  const replyStartError = (req: Request, res: Response, error: unknown): void => {
    res.status(409).json({ error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ReleaseNotStartedError ? { releaseOutcome: 'not-started', requestId: req.get('X-CDS-Request-Id') } : {}),
    });
  };
  const stateRoot = deps.config?.repoRoot;
  const history = deps.history ?? new ReleaseTargetHistoryStore({
    storePath: stateRoot ? path.join(stateRoot, '.cds', 'release-target-history.json') : undefined,
    logger: { warn: (m) => console.warn(m) },
  });
  const commitClock = deps.commitClock ?? new ReleaseCommitClock({
    shell: deps.shell,
    storePath: stateRoot ? path.join(stateRoot, '.cds', 'release-commit-times.json') : undefined,
    logger: { warn: (m) => console.warn(m) },
  });

  /** 项目主 clone 的路径。取不到（旧项目 / 无 repoRoot）就是 undefined，绝不回落到 cwd。 */
  const projectRepoRoot = (projectId: string): string | undefined => {
    try {
      const root = deps.stateService.getProjectSourceRoot(projectId, stateRoot || '');
      return root && root.trim() ? root.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * 主干流水轴 + 各环境落点。只读本地 ref、带 TTL 缓存、绝不 fetch，
   * 理由见 release-commit-rail.ts 顶部（打开发布中心是纯读动作）。
   */
  const comparisonReader = new ReleaseComparisonReader(projectRepoRoot, deps.shell);
  const commitRail = new ReleaseCommitRailReader({ repoRootResolver: projectRepoRoot, shell: deps.shell });

  /**
   * 发布发起后把本次 commit 的元信息（时间 / 说明 / 作者）记下来。
   * 时间是 DORA 变更前置时间的唯一来源，说明是发布时间线上「这次发的是什么」。
   *
   * 尽力而为：worktree 已回收 / git 不可用一律静默跳过，绝不能让一条统计口径
   * 的旁路动作把「发布已经启动」这个既成事实变成 500。分支 worktree 被回收后
   * 再试一次项目主 clone —— 那里通常仍然有这个 commit。
   */
  const rememberCommitTime = (run: { projectId: string; commitSha: string; branchId: string }): void => {
    try {
      const branch = deps.stateService.getBranch(run.branchId);
      void commitClock.remember(run.projectId, run.commitSha, branch?.worktreePath, projectRepoRoot(run.projectId)).catch(() => {});
    } catch { /* 统计旁路，不影响发布 */ }
  };

  // 挂到服务层而不是逐个路由处理器里调：定时发布不经过本路由，只在 handler 里记的话
  // 自动发布的 commit 永远进不了台账，DORA 只统计人手点的那些（Codex review P2）。
  // 路由与调度器共用同一个 ReleaseService 实例，所以挂一次两边都覆盖。
  service.onRunStarted(rememberCommitTime);
  const noteDisplay = (target: ReleaseTarget, body: Record<string, unknown>): void => {
    const fields = parseDisplayFields(body);
    if (Object.keys(fields).length) deps.orderStore?.patchEnvironment(target, fields);
  };

  const batchProject = (req: Request, res: Response): string | false => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : requestProjectKey(req)?.projectId;
    if (!projectId) { res.status(400).json({ error: '请选择项目' }); return false; }
    if (rejectProjectMismatch(req, res, projectId)) return false;
    return projectId;
  };
  router.get('/releases/batches/accepted-versions', (req, res) => {
    const projectId = batchProject(req, res);
    if (projectId) res.json({ versions: batches.acceptedVersions(projectId) });
  });
  router.get('/releases/batches', (req, res) => {
    const projectId = batchProject(req, res);
    if (projectId) res.json({ batches: deps.stateService.getReleaseBatches(projectId) });
  });
  router.post('/releases/batches', async (req, res) => {
    const body = req.body || {};
    if (typeof body.projectId !== 'string' || !body.projectId.trim()) { res.status(400).json({ error: '请选择项目' }); return; }
    if (rejectProjectMismatch(req, res, body.projectId) || rejectUnscopedAiMutation(req, res)) return;
    if (typeof body.versionId !== 'string' || typeof body.reportId !== 'string' || !Array.isArray(body.targetIds)
      || !body.targetIds.every((id: unknown) => typeof id === 'string')) { res.status(400).json({ error: '请选择验收版本和有序目标' }); return; }
    try {
      res.status(201).json({ batch: await batches.create({ projectId: body.projectId, versionId: body.versionId,
        reportId: body.reportId, targetIds: body.targetIds, idempotencyKey: body.idempotencyKey, operator: resolveReleaseActorFromRequest(req) }) });
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  router.get('/releases/batches/:id', (req, res) => {
    const batch = deps.stateService.getReleaseBatch(req.params.id);
    if (!batch) { res.status(404).json({ error: '批次不存在' }); return; }
    if (rejectProjectMismatch(req, res, batch.projectId)) return;
    res.json({ batch });
  });
  const batchAction = (action: 'preflight' | 'start' | 'cancel' | 'refresh' | 'retry' | 'rollback') => async (req: Request, res: Response) => {
    const batch = deps.stateService.getReleaseBatch(req.params.id);
    if (!batch) { res.status(404).json({ error: '批次不存在' }); return; }
    if (rejectProjectMismatch(req, res, batch.projectId) || rejectUnscopedAiMutation(req, res)) return;
    try {
      const result = action === 'preflight' ? await batches.preflight(batch.id)
        : action === 'cancel' ? await batches.cancel(batch.id, resolveReleaseActorFromRequest(req))
        : action === 'refresh' ? await batches.refresh(batch.id)
        : await batches.start(batch.id, req.body?.idempotencyKey, action === 'start' ? undefined : req.params.targetId, action === 'rollback', resolveReleaseActorFromRequest(req));
      res.status(action === 'start' || action === 'retry' || action === 'rollback' ? 202 : 200).json({ batch: result });
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  };
  router.post('/releases/batches/:id/preflight', batchAction('preflight'));
  router.post('/releases/batches/:id/start', batchAction('start'));
  router.post('/releases/batches/:id/cancel', batchAction('cancel'));
  router.post('/releases/batches/:id/refresh', batchAction('refresh'));
  router.post('/releases/batches/:id/targets/:targetId/retry', batchAction('retry'));
  router.post('/releases/batches/:id/targets/:targetId/rollback', batchAction('rollback'));

  router.post('/releases/projects/:projectId/discover', (req, res) => {
    const projectId = req.params.projectId;
    if (rejectProjectMismatch(req, res, projectId)) return;
    const project = deps.stateService.getProject(projectId);
    if (!project) {
      res.status(404).json({ error: `project not found: ${projectId}` });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const requestedBranchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
    const branches = deps.stateService.getBranchesForProject(projectId);
    const branch = requestedBranchId
      ? branches.find((candidate) => candidate.id === requestedBranchId)
      : branches.find((candidate) => candidate.branch === project.gitDefaultBranch && candidate.status === 'running')
        || branches.find((candidate) => candidate.status === 'running')
        || branches[0];
    if (!branch) {
      res.status(409).json({ error: '项目还没有可检测的分支，请先完成一次分支部署' });
      return;
    }
    res.json(discoverReleaseStrategies(project, branch));
  });

  router.get('/releases/targets', (req, res) => {
    const projectId = resolveReadableProjectId(req, res);
    if (projectId === false) return;
    if (projectId) service.ensureDefaultPlans(projectId);
    const provisionedTargets = deps.stateService.getReleaseTargets(projectId, { includeArchived: true });
    const targets = provisionedTargets.filter((target) => target.lifecycle !== 'archived');
    const archivedTargets = provisionedTargets.filter((target) => target.lifecycle === 'archived');
    // RemoteHost 无 projectId 归属（系统级资源）。项目级调用方只能看到本项目发布目标
    // 实际引用（ssh.privateKeyRef）的主机——与 rejectPrivateKeyRefMismatch 同款归属口径，
    // 避免泄露其他项目的 SSH 主机。无项目语境（系统级调用）时才返回全部。
    const referencedHostIds = projectId
      ? new Set(provisionedTargets.map((t) => t.ssh?.privateKeyRef).filter((ref): ref is string => !!ref))
      : null;
    res.json({
      targets,
      archivedTargets,
      plans: deps.stateService.getReleasePlans(projectId),
      remoteHosts: deps.stateService.getRemoteHosts()
        .filter((host) => referencedHostIds === null || referencedHostIds.has(host.id))
        .map((host) => ({
        id: host.id,
        name: host.name,
        host: host.host,
        sshPort: host.sshPort,
        sshUser: host.sshUser,
        fingerprint: host.sshPrivateKeyFingerprint,
        isEnabled: host.isEnabled,
      })),
    });
  });

  router.post('/releases/targets', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const access = rejectProjectMismatch(req, res, typeof body.projectId === 'string' ? body.projectId : undefined);
    if (access) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const strategy = parseReleaseStrategy(body);
    const strategyValidation = validateReleaseStrategy(strategy);
    if (strategyValidation) {
      res.status(400).json({ error: strategyValidation });
      return;
    }
    const validation = validateSshTargetBody(body, false);
    if (validation) {
      res.status(400).json({ error: validation });
      return;
    }
    if (rejectPrivateKeyRefMismatch(
      req,
      res,
      deps.stateService,
      String(body.projectId).trim(),
      String(body.privateKeyRef).trim(),
    )) return;
    const project = deps.stateService.getProject(String(body.projectId).trim());
    if (!project) {
      res.status(404).json({ error: `project not found: ${String(body.projectId).trim()}` });
      return;
    }
    const now = new Date().toISOString();
    const target: ReleaseTarget = {
      id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `rt_${crypto.randomBytes(6).toString('hex')}`,
      projectId: String(body.projectId).trim(),
      name: String(body.name).trim(),
      type: 'ssh',
      createdAt: now,
      updatedAt: now,
      createdBy: resolveActorFromRequest(req),
      isEnabled: body.isEnabled !== false,
      lifecycle: 'active',
      environment: normalizeReleaseEnvironment(body.environment),
      governance: { required: true, enabledAt: now, enabledBy: resolveReleaseActorFromRequest(req) },
      isCanonical: body.isCanonical !== false,
      projectIdentity: releaseProjectIdentity(project),
      strategy,
      ssh: {
        host: String(body.host).trim(),
        port: Number(body.port || 22),
        user: String(body.user).trim(),
        privateKeyRef: String(body.privateKeyRef).trim(),
        appPath: String(body.appPath).trim(),
        deployCommand: strategy.mode === 'existing-script' ? strategy.command!.trim() : '',
        rollbackCommand: strategy.mode === 'existing-script' && typeof body.rollbackCommand === 'string'
          ? body.rollbackCommand.trim()
          : '',
        healthcheckUrl: String(body.healthcheckUrl).trim(),
      },
    };
    try {
      service.ensureDefaultPlans(target.projectId);
      const saved = recordReleaseTargetUpsert(
        { state: deps.stateService, history },
        target,
        { actor: resolveActorFromRequest(req) },
      );
      noteDisplay(saved, body);
      res.status(201).json({ target: saved });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  router.post('/releases/targets/local-prod', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
    if (rejectProjectMismatch(req, res, projectId || undefined)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const validation = validateLocalProdTargetBody(body);
    if (validation) {
      res.status(400).json({ error: validation });
      return;
    }
    const project = deps.stateService.getProject(projectId);
    if (!project) {
      res.status(404).json({ error: `project not found: ${projectId}` });
      return;
    }
    const remoteHost = resolveLocalProdRemoteHost(deps.stateService, body);
    if ('error' in remoteHost) {
      res.status(400).json({ error: remoteHost.error });
      return;
    }
    if (rejectPrivateKeyRefMismatch(req, res, deps.stateService, project.id, remoteHost.host.id)) return;

    const domain = normalizeDomain(String(body.domain));
    const webPort = Number(body.webPort || 13000);
    const healthPath = normalizePath(typeof body.healthPath === 'string' ? body.healthPath : '/api/health');
    const healthcheckUrl = typeof body.healthcheckUrl === 'string' && body.healthcheckUrl.trim()
      ? body.healthcheckUrl.trim()
      : `https://${domain}${healthPath}`;
    const appPath = typeof body.appPath === 'string' && body.appPath.trim()
      ? body.appPath.trim()
      : `/opt/${projectResourceNamespace(project)}-prod`;
    const releaseScriptPath = typeof body.releaseScriptPath === 'string' && body.releaseScriptPath.trim()
      ? body.releaseScriptPath.trim()
      : path.resolve(process.cwd(), 'scripts/local-prod-release.sh');
    const worktreeRoot = typeof body.worktreeRoot === 'string' && body.worktreeRoot.trim()
      ? body.worktreeRoot.trim()
      : deps.config?.worktreeBase || path.resolve(process.cwd(), '..', '.cds-worktrees');
    const composeProject = shellSafeName(`${projectResourceNamespace(project)}-prod`);
    const allowedBranch = typeof body.allowedBranch === 'string' && body.allowedBranch.trim()
      ? body.allowedBranch.trim()
      : project.gitDefaultBranch || 'main';
    const deployCommand = [
      `CDS_LOCAL_PROD_DOMAIN=${shellQuote(domain)}`,
      `CDS_LOCAL_PROD_PORT=${shellQuote(String(webPort))}`,
      `CDS_LOCAL_PROD_HEALTH_URL=${shellQuote(healthcheckUrl)}`,
      `CDS_LOCAL_PROD_DIR=${shellQuote(appPath)}`,
      `CDS_LOCAL_PROD_COMPOSE_PROJECT=${shellQuote(composeProject)}`,
      `CDS_LOCAL_PROD_PROJECT_SLUG=${shellQuote(projectResourceNamespace(project))}`,
      `CDS_LOCAL_PROD_ALLOWED_BRANCH=${shellQuote(allowedBranch)}`,
      `CDS_WORKTREE_ROOT=${shellQuote(worktreeRoot)}`,
      shellQuote(releaseScriptPath),
    ].join(' ');
    const now = new Date().toISOString();
    const target: ReleaseTarget = {
      id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `rt_${crypto.randomBytes(6).toString('hex')}`,
      projectId: project.id,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : `${domain} 本机生产`,
      type: 'ssh',
      createdAt: now,
      updatedAt: now,
      createdBy: resolveActorFromRequest(req),
      isEnabled: body.isEnabled !== false,
      lifecycle: 'active',
      environment: 'production',
      governance: { required: true, enabledAt: now, enabledBy: resolveReleaseActorFromRequest(req) },
      isCanonical: body.isCanonical !== false,
      projectIdentity: releaseProjectIdentity(project),
      strategy: {
        mode: 'existing-script',
        command: deployCommand,
        detectedFrom: ['cds/scripts/local-prod-release.sh'],
      },
      ssh: {
        host: remoteHost.host.host,
        port: remoteHost.host.sshPort || 22,
        user: remoteHost.host.sshUser,
        privateKeyRef: remoteHost.host.id,
        appPath,
        deployCommand,
        rollbackCommand: '',
        healthcheckUrl,
      },
    };
    try {
      service.ensureDefaultPlans(target.projectId);
      res.status(201).json({
        target: recordReleaseTargetUpsert(
          { state: deps.stateService, history },
          target,
          { actor: resolveActorFromRequest(req) },
        ),
      });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  router.patch('/releases/targets/:id', (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const mergedBody = {
      projectId: existing.projectId,
      name: existing.name,
      host: existing.ssh?.host,
      port: existing.ssh?.port,
      user: existing.ssh?.user,
      privateKeyRef: existing.ssh?.privateKeyRef,
      appPath: existing.ssh?.appPath,
      deployCommand: existing.ssh?.deployCommand,
      rollbackCommand: existing.ssh?.rollbackCommand,
      healthcheckUrl: existing.ssh?.healthcheckUrl,
      isEnabled: existing.isEnabled,
      strategy: existing.strategy,
      environment: existing.environment,
      isCanonical: existing.isCanonical,
      ...body,
    };
    const strategy = parseReleaseStrategy(mergedBody);
    const strategyValidation = validateReleaseStrategy(strategy);
    if (strategyValidation) {
      res.status(400).json({ error: strategyValidation });
      return;
    }
    const validation = validateSshTargetBody(mergedBody, true);
    if (validation) {
      res.status(400).json({ error: validation });
      return;
    }
    if (rejectProjectMismatch(req, res, typeof mergedBody.projectId === 'string' ? mergedBody.projectId : undefined)) return;
    const projectId = String(mergedBody.projectId).trim();
    const project = deps.stateService.getProject(projectId);
    if (!project) {
      res.status(404).json({ error: `project not found: ${projectId}` });
      return;
    }
    if (rejectPrivateKeyRefMismatch(
      req,
      res,
      deps.stateService,
      projectId,
      String(mergedBody.privateKeyRef).trim(),
    )) return;
    const updated: ReleaseTarget = {
      ...existing,
      projectId,
      name: String(mergedBody.name).trim(),
      isEnabled: mergedBody.isEnabled !== false,
      environment: normalizeReleaseEnvironment(mergedBody.environment),
      isCanonical: mergedBody.isCanonical !== false,
      projectIdentity: releaseProjectIdentity(project),
      strategy,
      ssh: {
        host: String(mergedBody.host).trim(),
        port: Number(mergedBody.port || 22),
        user: String(mergedBody.user).trim(),
        privateKeyRef: String(mergedBody.privateKeyRef).trim(),
        appPath: String(mergedBody.appPath).trim(),
        deployCommand: strategy.mode === 'existing-script' ? strategy.command!.trim() : '',
        rollbackCommand: strategy.mode === 'existing-script' && typeof mergedBody.rollbackCommand === 'string'
          ? mergedBody.rollbackCommand.trim()
          : '',
        healthcheckUrl: String(mergedBody.healthcheckUrl).trim(),
      },
    };
    try {
      const saved = recordReleaseTargetUpsert(
        { state: deps.stateService, history },
        updated,
        { actor: resolveActorFromRequest(req) },
      );
      noteDisplay(saved, body);
      res.json({ target: saved });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  /**
   * 目标配置变更历史。用来回答「健康检查地址是谁、什么时候改成现在这个值的」。
   * 归档路由已有的 archivedBy / archiveReason 只覆盖归档一件事，这里覆盖全部字段。
   */
  router.get('/releases/targets/:id/changes', (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    const limit = Number(req.query.limit);
    res.json({ changes: history.list(req.params.id, Number.isFinite(limit) ? limit : undefined) });
  });

  /**
   * 远端发布现场：读回 current / previous 指向的真实版本并与 CDS 台账比对。
   * 纯只读 —— 巡检每 5 分钟自己跑一轮，这个端点是「我现在就想看一眼」的入口。
   */
  router.get('/releases/targets/:id/remote-state', async (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    try {
      res.json(await service.readRemoteReleaseState(existing));
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /**
   * 只读磁盘诊断：发布死在磁盘护栏时，让用户/Agent 直接看到目标机
   * 「空间被什么吃掉了」（df + docker df + 热点目录 du），不必再猜。
   * 命令固定且只许读（守卫测试钉死），所以按读操作对待，不走 AI mutation 闸。
   */
  router.get('/releases/targets/:id/disk-diagnosis', async (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    try {
      res.json({ output: await service.diskDiagnosis(existing) });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /**
   * 回收远端超期产物。这是往生产机器上 rm -rf 的写操作，比任何配置类端点都危险，
   * 所以 rejectUnscopedAiMutation 必须在（无 scope 的 AI key 不许碰）。
   * dryRun 是默认建议路径：先看回收计划，再决定要不要真删。
   */
  router.post('/releases/targets/:id/reclaim', async (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const maxRemovals = Number(body.maxRemovals);
    try {
      res.json(await service.reclaimRemoteReleaseArtifacts(existing, {
        dryRun: body.dryRun === true,
        ...(Number.isFinite(maxRemovals) ? { maxRemovals } : {}),
      }));
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.delete('/releases/targets/:id', (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const runs = deps.stateService.getReleaseRuns({ targetId: req.params.id });
    if (runs.length > 0) {
      res.status(409).json({ error: 'target has release runs and cannot be deleted' });
      return;
    }
    if (!deps.stateService.removeReleaseTarget(req.params.id)) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    // 目标没了，它那桶变更历史也必须清掉：每桶自身有条数上限，但桶的数量没有，
    // 只删目标不删桶就是另一种无界增长。
    history.forget(req.params.id);
    res.status(204).end();
  });

  router.post('/releases/targets/:id/archive', (req, res) => {
    const existing = deps.stateService.getReleaseTarget(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'release target not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 8) {
      res.status(400).json({ error: 'archive reason must contain at least 8 characters' });
      return;
    }
    const actor = resolveActorFromRequest(req);
    const archived = recordReleaseTargetUpsert(
      { state: deps.stateService, history },
      {
        ...existing,
        lifecycle: 'archived',
        isEnabled: false,
        isCanonical: false,
        archivedAt: new Date().toISOString(),
        archivedBy: actor,
        archiveReason: reason,
      },
      { actor, reason },
    );
    res.json({ target: archived });
  });

  router.post('/releases/branches/:branchId/preflight', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.targetId !== 'string' || !body.targetId.trim()) {
      res.status(400).json({ error: 'targetId is required' });
      return;
    }
    if (rejectBranchAndTargetMismatch(req, res, deps.stateService, req.params.branchId, body.targetId.trim())) return;
    try {
      const result = await service.preflight({
        branchId: req.params.branchId,
        targetId: body.targetId.trim(),
        previewUrl: typeof body.previewUrl === 'string' ? body.previewUrl : '',
        operator: resolveReleaseActorFromRequest(req),
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/releases/branches/:branchId/runs', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.targetId !== 'string' || !body.targetId.trim()) {
      res.status(400).json({ error: 'targetId is required' });
      return;
    }
    if (rejectBranchAndTargetMismatch(req, res, deps.stateService, req.params.branchId, body.targetId.trim())) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    if (body.forceReason !== undefined && typeof body.forceReason !== 'string') {
      res.status(400).json({ error: '强制发布原因必须为文本' });
      return;
    }
    try {
      const run = await service.startRelease({
        authorizationId: typeof body.authorizationId === 'string' ? body.authorizationId : undefined,
        branchId: req.params.branchId,
        targetId: body.targetId.trim(),
        previewUrl: typeof body.previewUrl === 'string' ? body.previewUrl : '',
        operator: resolveReleaseActorFromRequest(req),
        forceReason: typeof body.forceReason === 'string' ? body.forceReason : undefined,
        preflightId: typeof body.preflightId === 'string' ? body.preflightId : undefined,
        // 跨轨道契约：概览页的手动「提升」按钮必须带上它，否则「把 A 环境正在跑的那一版
        // 原样发到 B」在分支已前进时会静默发出另一个版本（见 ReleaseStartInput 注释）。
        // 不传时行为与历史完全一致。
        ...(typeof body.expectedCommitSha === 'string' && body.expectedCommitSha.trim()
          ? { expectedCommitSha: body.expectedCommitSha.trim() }
          : {}),
      });
      res.status(202).json({ run, streamUrl: `/api/releases/runs/${run.releaseId}/stream` });
    } catch (err) {
      replyStartError(req, res, err);
    }
  });

  router.get('/releases/runs', (req, res) => {
    const projectId = resolveReadableProjectId(req, res);
    if (projectId === false) return;
    res.json({
      runs: deps.stateService.getReleaseRuns({
        projectId,
        targetId: typeof req.query.targetId === 'string' ? req.query.targetId : undefined,
        branchId: typeof req.query.branchId === 'string' ? req.query.branchId : undefined,
      }),
    });
  });

  router.get('/releases/runs/:id', (req, res) => {
    const run = deps.stateService.getReleaseRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'release run not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, run.projectId)) return;
    res.json({ run });
  });

  router.post('/releases/runs/:id/rollback', async (req, res) => {
    const existing = deps.stateService.getReleaseRun(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'ReleaseRun not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    if (existing.batchId) { replyStartError(req, res, new ReleaseNotStartedError('此记录属于发布批次，请在批次中恢复该目标原版本')); return; }
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const targetReleaseId = typeof body.targetReleaseId === 'string' && body.targetReleaseId.trim()
        ? body.targetReleaseId.trim()
        : undefined;
      if (targetReleaseId) {
        const targetRun = deps.stateService.getReleaseRun(targetReleaseId);
        if (!targetRun) {
          res.status(404).json({ error: 'rollback target release run not found' });
          return;
        }
        if (rejectProjectMismatch(req, res, targetRun.projectId)) return;
      }
      const run = await service.startRollback(req.params.id, resolveReleaseActorFromRequest(req), targetReleaseId, undefined,
        typeof body.authorizationId === 'string' ? body.authorizationId : undefined);
      res.status(202).json({ run, streamUrl: `/api/releases/runs/${run.releaseId}/stream` });
    } catch (err) {
      replyStartError(req, res, err);
    }
  });

  router.post('/releases/runs/:id/retry', async (req, res) => {
    const source = deps.stateService.getReleaseRun(req.params.id);
    if (!source) {
      res.status(404).json({ error: 'ReleaseRun not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, source.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    if (source.batchId) { replyStartError(req, res, new ReleaseNotStartedError('此记录属于发布批次，请在批次中重试失败目标以保留固定版本')); return; }

    if (!source.commitSha?.trim()) {
      replyStartError(req, res, new ReleaseNotStartedError('原发布记录缺少可确认的来源版本，不能重发；请重新选择明确的分支版本。'));
      return;
    }
    try {
      const run = await service.startRelease({
        branchId: source.branchId,
        targetId: source.targetId,
        previewUrl: source.artifact?.previewUrl || '',
        expectedCommitSha: source.commitSha,
        retryHotfix: Boolean(source.productionHotfix || source.forceReason),
        authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : undefined,
        operator: resolveReleaseActorFromRequest(req),
      });
      res.status(202).json({ run, streamUrl: `/api/releases/runs/${run.releaseId}/stream` });
    } catch (err) {
      replyStartError(req, res, err);
    }
  });

  /**
   * 取消一次在途发布。
   *
   * 终态语义选「幂等成功」而不是 409，三条理由：
   *   1. 取消表达的是「让它停下」这个意图，run 已经停了就等于意图已达成，
   *      把它判成冲突会逼调用方去区分「取消失败」和「本来就停了」两种噪声；
   *   2. 终态判定的 SSOT 在 release-service（RELEASE_STATUS_TERMINAL + cancelRelease
   *      自身已对终态 run 幂等返回 ok），路由再判一次冲突就会在两处复制状态机；
   *   3. 前端与 AI 都可能重试（网络抖动 / 用户连点），幂等才让重试安全。
   * 是否真的掐断了执行体由响应体的 cancelled / alreadyTerminal 如实告知，信息不丢。
   */
  router.post('/releases/runs/:id/cancel', (req, res) => {
    const existing = deps.stateService.getReleaseRun(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'ReleaseRun not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, existing.projectId)) return;
    if (rejectUnscopedAiMutation(req, res)) return;
    const alreadyTerminal = isReleaseRunTerminal(existing.status);
    let result;
    try {
      result = service.cancelRelease(req.params.id, resolveActorFromRequest(req));
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
      return;
    }
    if (!result.ok) {
      res.status(409).json({ error: result.reason || '取消发布失败' });
      return;
    }
    res.json({
      run: deps.stateService.getReleaseRun(req.params.id) || existing,
      cancelled: !alreadyTerminal,
      alreadyTerminal,
    });
  });

  router.get('/releases/runs/:id/stream', (req, res) => {
    const run = deps.stateService.getReleaseRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'release run not found' });
      return;
    }
    if (rejectProjectMismatch(req, res, run.projectId)) return;
    // 与分支部署流（routes/deployment-runs.ts）同一口径：显式 afterSeq 优先，没给才回落到
    // Last-Event-ID。这个回落不是锦上添花 —— EventSource 断线自动重连时只会带这个请求头，
    // 不会替调用方补 query，此前没有它的时候每次重连都从 seq 0 重放整份日志。
    const afterSeq = clampSeq(req.query.afterSeq ?? req.headers['last-event-id']);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    });
    // id 行必须排在 event/data 之前：浏览器逐行解析，分发事件时读的是当前缓冲里的 id。
    const send = (event: string, data: unknown, id?: number): void => {
      const idLine = id === undefined ? '' : `id: ${id}\n`;
      try { res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ }
    };
    let lastSentSeq = afterSeq;
    const handler = (envelope: ReleaseEventEnvelope): void => {
      if (!envelope?.payload || envelope.payload.releaseId !== req.params.id) return;
      if (envelope.type === 'release.log') {
        const seq = envelope.payload.log.seq;
        // 断点续传的语义闸：客户端已经拿到 seq 及以前的日志，重连后不该再收一遍。
        if (seq <= lastSentSeq) return;
        lastSentSeq = seq;
        send(envelope.type, envelope.payload, seq);
        return;
      }
      // 状态事件刻意不走上面那道 seq 闸：seq 只在追加日志时自增，状态变更（含步骤推进
      // 复用的 release.status）根本不动它，按 seq 过滤会把状态更新整批丢掉。
      // 仍带 id，取当前 seq，保证断点不会因为收到一条状态事件而倒退。
      send(envelope.type, envelope.payload, envelope.payload.run.seq);
    };
    // 先注册再取快照：两步之间是纯同步的，中间不可能插入事件；反过来先发快照会在
    // 两步之间丢掉真实发生的日志 —— 重复可以靠 id 去重，丢失无法补救。
    releaseEvents.on('any', handler);
    const latestRun = deps.stateService.getReleaseRun(req.params.id) || run;
    // 快照必须带截断语义：日志有上限（RELEASE_MAX_LOGS）后，客户端拿着旧 afterSeq 重连时
    // 它要的那一段可能已经被丢掉了。只发 filter 出来的 logs 等于让客户端以为自己收全了，
    // 静默缺一段 —— 与分支侧 deployment-runs 的 getEventsAfter 同口径，truncated 必须如实说。
    send('snapshot', { run: latestRun, ...buildReleaseLogSnapshot(latestRun, afterSeq) });
    lastSentSeq = Math.max(lastSentSeq, latestRun.seq);
    const keepalive = setInterval(() => {
      try { res.write(':keepalive\n\n'); } catch { /* ignore */ }
    }, 10_000);
    req.on('close', () => {
      clearInterval(keepalive);
      releaseEvents.off('any', handler);
    });
  });

  router.get('/releases/center', async (req, res) => {
    const projectId = resolveReadableProjectId(req, res);
    if (projectId === false) return;
    if (projectId) service.ensureDefaultPlans(projectId);
    const targets = deps.stateService.getReleaseTargets(projectId);
    const runs = deps.stateService.getReleaseRuns(projectId ? { projectId } : {});
    const governanceState = deps.stateService.getReleaseGovernance?.();
    const doraWindowDays = clampDoraWindowDays(req.query.doraDays ?? DEFAULT_DORA_WINDOW_DAYS);
    const resolveCommitAt = (run: { projectId: string; commitSha: string }): string | undefined =>
      commitClock.get(run.projectId, run.commitSha);

    // 每个目标「当前跑着哪个 commit」——流水轴定位与跨环境提升都以它为输入。
    const currentCommitByTarget = new Map<string, string>();
    for (const target of targets) {
      const current = runs.find((run) => run.targetId === target.id && isSuccessfulReleaseRun(run));
      currentCommitByTarget.set(target.id, current?.commitSha || '');
    }
    // 流水轴是「一个项目一条主干」，没有项目语境就画不出来。系统级调用时若
    // 恰好所有目标同属一个项目，仍然可以画——否则如实给不可用原因，不硬凑。
    const railProjectId = projectId || singleProjectIdOf(targets);
    const mainBranch = railProjectId ? deps.stateService.getProject(railProjectId)?.gitDefaultBranch : undefined;
    const rail = await commitRail.read({
      projectId: railProjectId || '',
      branch: mainBranch,
      headSha: railProjectId && mainBranch
        ? deps.stateService.getBranchesForProject(railProjectId).find((branch) => branch.branch === mainBranch)?.githubCommitSha
        : undefined,
      targets: targets
        .filter((target) => !railProjectId || target.projectId === railProjectId)
        .map((target) => ({ targetId: target.id, commitSha: currentCommitByTarget.get(target.id) || '' })),
    });

    const rows = await Promise.all(targets.map(async (target) => {
      const targetRuns = runs.filter((run) => run.targetId === target.id);
      // 成功判定与保留策略共用 isSuccessfulReleaseRun：两边一旦分裂，UI 上还看得见的
      // 版本会被淘汰器当成可删的，点下去直接「没有可回滚的上一版本」。
      const successfulRuns = targetRuns.filter(isSuccessfulReleaseRun);
      const current = successfulRuns[0];
      const latest = targetRuns[0];
      const latestIsSuccessful = latest ? isSuccessfulReleaseRun(latest) : false;
      const rollbackDefaultReleaseId = latestIsSuccessful && latest
        ? deps.stateService.getLatestSuccessfulReleaseRun(target.id, latest.releaseId)?.releaseId || ''
        : successfulRuns[0]?.releaseId || '';
      // 读存活监控的快照，不在这里打生产。理由见 release-health-snapshot.ts 顶部：
      // 「打开发布中心」是纯读动作，不该按目标数放大成一串对生产的外呼。
      const health = readReleaseHealthSnapshot(target);
      return {
        target,
        currentVersion: current?.releaseId || '',
        currentCommit: current?.commitSha || '',
        latestRun: latest,
        lastReleasedAt: current?.finishedAt || current?.startedAt || '',
        health,
        healthStatus: health.status,
        lastOperator: current?.operator || '',
        currentRun: current,
        conflictCheck: governanceState?.checks?.[target.id],
        mergeBack: Object.values(governanceState?.mergeBacks || {}).find(record => record.targetId === target.id && record.sourceSha === current?.commitSha),
        comparison: await comparisonReader.read(target.projectId, rail.rail.nodes[0]?.sha || '', current?.commitSha || ''),
        canRollback: Boolean(rollbackDefaultReleaseId),
        // 下拉给出的版本数必须 = 保留策略保住的成功 run 数，不许再拍一个字面量。
        successfulRuns: successfulRuns.slice(0, KEEP_SUCCESSFUL_RELEASE_RUNS),
        rollbackDefaultReleaseId,
        // 发布 ETA 的传输面。少了这一行，采样照常在攒、前端却恒为 undefined，
        // 发布中心永远显示「正在积累历史耗时数据」——功能全链路建好却不可见。
        releaseEstimate: deps.stateService.getReleaseEstimate(target.id),
        // 该环境在主干流水轴上的落点（落后 / 领先 / 在不在轴上）。
        // 算不出时 rail 那边给的是 null + reason，这里原样透传，绝不补 0。
        commitPosition: rail.positions[target.id] as ReleaseTargetCommitPosition | undefined,
        // 「近 30 天发布 8 次 / 失败 3 次」那一格。同一份已在手的 runs 按 targetId
        // 再聚合一次，零新增外呼；顶层 dora 仍是全项目聚合，两者不互相替代。
        dora: computeReleaseDora(targetRuns, {
          windowDays: doraWindowDays,
          targetId: target.id,
          resolveCommitAt,
        }),
      };
    }));

    // 跨环境提升：某个环境正跑着比我更新的一版时，「提升」= 把那一版原样发到这里。
    // ahead 必须由后端直算（rev-list A..B），禁止前端拿两个 behindCount 相减——
    // 相减只在严格线性历史下成立，一旦分叉就给出一个无声的错数。
    // 没有更新的一版时整个字段缺省，前端据此隐藏提升按钮。
    // 「来源那一版还是不是它所在分支的 tip」。不是的话提升点下去必然被版本钳制拒绝，
    // 前端据此把按钮置灰并说明原因，而不是让用户点了才知道。
    const resolveBranchTip = (releaseId: string): string | undefined => {
      const sourceRun = deps.stateService.getReleaseRun(releaseId);
      if (!sourceRun) return undefined;
      const branch = deps.stateService.getBranch(sourceRun.branchId);
      if (!branch) return undefined;
      return branch.pinnedCommit || branch.githubCommitSha || undefined;
    };
    const rowsWithPromotion = await Promise.all(rows.map(async (row) => {
      const promotion = await resolvePromotionCandidate(row, rows, commitRail, resolveBranchTip);
      return promotion ? { ...row, promotion } : row;
    }));
    // DORA 四项的传输面。少了这一行，聚合照常能算、前端却恒为 undefined，
    // 发布中心永远显示「暂无指标」——同 releaseEstimate 那次的静默退化。
    // 刻意挂在 center 而不是新开端点：这个 handler 手里已经有全量 runs，
    // 零新增外呼、零新 API label，也保证指标和它下面那张发布记录表同源。
    const dora = computeReleaseDora(runs, {
      windowDays: doraWindowDays,
      resolveCommitAt,
    });
    const visibleRuns = runs.slice(0, 50);
    res.json({
      rows: rowsWithPromotion,
      plans: deps.stateService.getReleasePlans(projectId),
      runs: visibleRuns,
      dora,
      // 本次响应里出现过的每个 sha 的提交说明。按 sha 而不是塞进每个 run：
      // ReleaseRun 是持久化状态，不该被展示字段污染；多个 run 共用一个 sha 时也天然去重。
      // 台账里没有的 sha 直接不出现在 map 里，前端退化成只显示 short sha。
      commitMeta: buildCommitMetaMap(commitClock, rows, visibleRuns),
      // 顶部主干流水轴。不可用时 nodes 为空 + unavailableReason 说人话，前端隐藏整条轴。
      commitRail: rail.rail as ReleaseCommitRail,
      // 左栏按环境分组（已排好序），前端不再自己归一 environment。
      environments: groupReleaseTargetsByEnvironment(targets),
    });
  });

  return router;
}

/**
 * 一次发布所用 commit 的展示元信息。key 是完整 sha，缺席即「台账里没有」，
 * 前端退化成只显示 short sha —— 绝不拿 branchName / operator 之类顶替。
 */
export interface ReleaseCommitMeta {
  sha: string;
  subject?: string;
  authorName?: string;
  committedAt?: string;
}

/** 「另一个环境跑着更新的一版，可以原样提升过来」。 */
export interface ReleasePromotionCandidate {
  fromTargetId: string;
  fromTargetName: string;
  fromEnvironment: ReleaseEnvironment;
  commitSha: string;
  releaseId: string;
  /** 对方比我新几个提交。本环境从未发布过时为 null（无从比较，但确实可提升）。 */
  aheadCount: number | null;
  fromHealthStatus: string;
  fromReleasedAt: string;
  /**
   * 这次提升现在能不能真的执行。
   *
   * startRelease 恒按分支**当前** commit 建 artifact，再拿 expectedCommitSha 做
   * fail-closed 钳制（见 ReleaseStartInput.expectedCommitSha）。所以只有当来源环境
   * 跑的那一版仍然是该分支的 tip 时，「原样提升」才可能成功；分支一旦前进，
   * 按钮照常亮着、点下去必然报「分支已前进…已拒绝发布」。
   *
   * 与其让用户点了才知道，不如提前说清楚（Codex review P1，2026-07-29）。
   * 钳制本身是对的，不能为了让按钮可用就把它拿掉——那会把一次「提升已验证版本」
   * 变成一次静默发布未验证版本。
   */
  executable: boolean;
  /** executable=false 时的人话原因。 */
  blockedReason?: string;
}

/** center 行里 promotion 判定用得到的那几个字段。刻意窄，不把整行形状焊死。 */
interface PromotionRowLike {
  target: ReleaseTarget;
  currentVersion: string;
  currentCommit: string;
  healthStatus: string;
  lastReleasedAt?: string;
}

/** 单次 promotion 判定最多探几个候选环境，避免目标一多就 N² 起 git 进程。 */
const MAX_PROMOTION_PROBES = 6;

/**
 * 所有目标是否同属一个项目。系统级调用（无 project 参数）时用它兜一手：
 * 只有一个项目就照样能画流水轴，多项目则如实说画不出来，不硬挑一个。
 */
function singleProjectIdOf(targets: ReadonlyArray<ReleaseTarget>): string | undefined {
  const ids = new Set(targets.map((target) => target.projectId).filter(Boolean));
  return ids.size === 1 ? [...ids][0] : undefined;
}

function buildCommitMetaMap(
  clock: ReleaseCommitClock,
  rows: ReadonlyArray<{ target: ReleaseTarget; currentCommit: string; latestRun?: { commitSha: string }; successfulRuns?: ReadonlyArray<{ commitSha: string }> }>,
  runs: ReadonlyArray<{ projectId: string; commitSha: string }>,
): Record<string, ReleaseCommitMeta> {
  const wanted = new Map<string, string>(); // sha -> projectId
  const want = (projectId: string, sha: string): void => {
    if (projectId && sha && !wanted.has(sha)) wanted.set(sha, projectId);
  };
  for (const run of runs) want(run.projectId, run.commitSha);
  for (const row of rows) {
    want(row.target.projectId, row.currentCommit);
    if (row.latestRun) want(row.target.projectId, row.latestRun.commitSha);
    for (const run of row.successfulRuns || []) want(row.target.projectId, run.commitSha);
  }

  const meta: Record<string, ReleaseCommitMeta> = {};
  for (const [sha, projectId] of wanted) {
    const entry = clock.getMeta(projectId, sha);
    if (!entry) continue;
    meta[sha] = {
      sha,
      ...(entry.subject ? { subject: entry.subject } : {}),
      ...(entry.author ? { authorName: entry.author } : {}),
      ...(entry.at ? { committedAt: entry.at } : {}),
    };
  }
  return meta;
}

/**
 * 找出「哪个环境跑着比我更新的一版」。
 *
 * 只认同项目、不同环境、有成功版本、且健康不是 failed 的候选：把一个已知挂掉的
 * 版本推荐去提升，是在教用户把故障扩散到下一个环境。健康 unknown 仍然算候选 ——
 * 存活监控可能压根没开，把 unknown 排除等于整个功能对多数部署不可见。
 */
export async function resolvePromotionCandidate(
  row: PromotionRowLike,
  rows: ReadonlyArray<PromotionRowLike>,
  rail: ReleaseCommitRailReader,
  /**
   * 「这个 releaseId 用的分支，现在的 tip 是哪个 commit」。缺省视为可执行
   * （单测 / 老调用方零回归），生产由路由注入。
   */
  resolveBranchTip?: (releaseId: string) => string | undefined,
): Promise<ReleasePromotionCandidate | undefined> {
  const myEnvironment = normalizeReleaseEnvironment(row.target.environment);
  const candidates = rows
    .filter((other) => other.target.id !== row.target.id)
    .filter((other) => other.target.projectId === row.target.projectId)
    .filter((other) => normalizeReleaseEnvironment(other.target.environment) !== myEnvironment)
    .filter((other) => other.currentCommit && other.currentVersion)
    .filter((other) => other.healthStatus !== 'failed')
    .filter((other) => other.currentCommit !== row.currentCommit)
    .sort((a, b) => String(b.lastReleasedAt || '').localeCompare(String(a.lastReleasedAt || '')))
    .slice(0, MAX_PROMOTION_PROBES);

  for (const other of candidates) {
    // 本环境从未发布过：对方那一版**一定**比「什么都没有」新，但没有可比较的起点，
    // 所以 aheadCount 如实给 null，而不是编一个数出来。
    const aheadCount = row.currentCommit
      ? await rail.countCommitsBetween(row.target.projectId, row.currentCommit, other.currentCommit)
      : null;
    if (row.currentCommit && (aheadCount === null || aheadCount <= 0)) continue;
    if (row.currentCommit) {
      // 「对方领先我 N 个提交」还不足以说它是升级版本：两条分叉的分支互相都领先对方，
      // `rev-list a..b` 两个方向都是正数。只有反向为 0 —— 我这一版是对方的祖先 ——
      // 才是真正的「同一条线上往前走」。否则把一个无关分叉标成可晋升，
      // 用户点一下就把生产切到另一条线上（Codex review P1，2026-07-29）。
      const behindCount = await rail.countCommitsBetween(
        row.target.projectId,
        other.currentCommit,
        row.currentCommit,
      );
      // null = 算不出来（仓库读不到 / commit 不在本地）。此时宁可不推荐：
      // 建议用户把生产切过去，是本页面里后果最重的一个动作。
      if (behindCount === null || behindCount > 0) continue;
    }
    const tip = resolveBranchTip?.(other.currentVersion);
    // tip 取不到（分支已回收 / 未注入解析器）时按可执行处理：这里的职责是
    // 「已知不可执行时提前说」，不是替发布链路再判一次；真判定仍在 startRelease。
    const executable = !tip || tip === other.currentCommit;
    return {
      fromTargetId: other.target.id,
      fromTargetName: other.target.name,
      fromEnvironment: normalizeReleaseEnvironment(other.target.environment),
      commitSha: other.currentCommit,
      releaseId: other.currentVersion,
      aheadCount,
      fromHealthStatus: other.healthStatus,
      fromReleasedAt: other.lastReleasedAt || '',
      executable,
      ...(executable ? {} : {
        blockedReason: `该分支已前进到 ${(tip || '').slice(0, 7)}，无法再原样提升 ${other.currentCommit.slice(0, 7)}`
          + '（发布恒按分支当前版本构建，版本钳制会拒绝不一致的发布）。',
      }),
    };
  }
  return undefined;
}

/**
 * SSE 续传游标解析。
 *
 * 必须容错到「任何脏值都退回 0」：Last-Event-ID 是客户端可控的裸字符串，代理也可能
 * 把它变成数组。放任 NaN 流进 `log.seq > afterSeq` 会让比较恒 false，快照静默变空 ——
 * 表现是「重连后一条日志都没有」，而不是报错。
 */
function clampSeq(value: unknown): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const parsed = Number(typeof raw === 'string' ? raw.trim() : raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
}

function requestProjectKey(req: Request): { projectId: string; keyId: string } | undefined {
  return (req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey;
}

export function rejectProjectMismatch(req: Request, res: Response, projectId: string | undefined): boolean {
  const mismatch = assertProjectAccess(req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }, projectId);
  if (!mismatch) return false;
  res.status(mismatch.status).json(mismatch.body);
  return true;
}

/**
 * 全局 AI key 不得写入或执行项目发布。
 *
 * 除配置类端点外，执行类端点（发起发布 / 回滚 / 重试 / 取消）同样必须过这道门：
 * 它们能直接改动生产，权限不该比改一行发布目标配置还松。
 */
export function rejectUnscopedAiMutation(req: Request, res: Response): boolean {
  const authenticatedUser = (req as Request & { cdsUser?: { id?: string } }).cdsUser;
  if (authenticatedUser?.id || requestProjectKey(req)) return false;
  // trigger / impersonate 都是调用方声明，不能覆盖凭据类型而绕过项目作用域。
  const hasAiCredential = Boolean(req.headers['x-ai-access-key'] || req.headers['x-cds-ai-token']);
  const actor = resolveActorFromRequest(req);
  if (!hasAiCredential && actor !== 'ai' && !actor.startsWith('ai:')) return false;
  res.status(403).json({
    error: 'project_key_required',
    message: 'AI 操作项目发布必须使用项目级 Agent Key，禁止用全局 AI key 配置或执行项目发布。',
  });
  return true;
}

function rejectPrivateKeyRefMismatch(
  req: Request,
  res: Response,
  stateService: StateService,
  projectId: string,
  privateKeyRef: string,
): boolean {
  const projectKey = requestProjectKey(req);
  if (!projectKey) return false;
  if (projectKey.projectId !== projectId) return false;
  const alreadyProvisionedForProject = stateService
    .getReleaseTargets(projectId, { includeArchived: true })
    .some((target) => target.ssh?.privateKeyRef === privateKeyRef);
  if (alreadyProvisionedForProject) return false;

  res.status(403).json({
    error: 'remote_host_scope',
    projectId,
    keyId: projectKey.keyId,
    message: '项目级 key 不能引入未由本项目发布目标使用过的服务器凭据，请先用系统权限创建发布目标。',
  });
  return true;
}

function resolveReadableProjectId(req: Request, res: Response): string | undefined | false {
  const queryProject = typeof req.query.project === 'string' ? req.query.project : undefined;
  const projectKey = requestProjectKey(req);
  const projectId = queryProject || projectKey?.projectId;
  if (rejectProjectMismatch(req, res, projectId)) return false;
  return projectId;
}

function rejectBranchAndTargetMismatch(
  req: Request,
  res: Response,
  stateService: StateService,
  branchId: string,
  targetId: string,
): boolean {
  const branch = stateService.getBranch(branchId);
  const target = stateService.getReleaseTarget(targetId);
  if (rejectProjectMismatch(req, res, branch?.projectId)) return true;
  if (rejectProjectMismatch(req, res, target?.projectId)) return true;
  return false;
}

function validateSshTargetBody(body: Record<string, unknown>, allowExisting: boolean): string | null {
  const required = ['projectId', 'name', 'host', 'user', 'privateKeyRef', 'appPath', 'healthcheckUrl'];
  for (const key of required) {
    if (typeof body[key] !== 'string' || !String(body[key]).trim()) {
      return `${key} is required`;
    }
  }
  const port = Number(body.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'port must be an integer in [1, 65535]';
  const appPath = path.posix.normalize(String(body.appPath).trim());
  if (!path.posix.isAbsolute(appPath) || appPath === '/') return 'appPath must be an absolute project directory, not filesystem root';
  try {
    const url = new URL(String(body.healthcheckUrl));
    if (!['http:', 'https:'].includes(url.protocol)) return 'healthcheckUrl must be http or https';
  } catch {
    return 'healthcheckUrl must be a valid URL';
  }
  if (!allowExisting && typeof body.id === 'string' && body.id && !/^[A-Za-z0-9_-]{2,80}$/.test(body.id)) {
    return 'id must match [A-Za-z0-9_-]{2,80}';
  }
  return null;
}

/** 只影响显示的字段：简称和归到内部还是客户。没传就不动原值。存在发布单存储里，不进发布目标本身。 */
function parseDisplayFields(body: Record<string, unknown>): Pick<ReleaseEnvironmentNote, 'shortName' | 'audience'> {
  return {
    ...(typeof body.shortName === 'string' ? { shortName: body.shortName.trim().slice(0, 6) || undefined } : {}),
    ...(body.audience === 'internal' || body.audience === 'customer' ? { audience: body.audience } : {}),
  };
}

function parseReleaseStrategy(body: Record<string, unknown>): ReleaseStrategy {
  const raw = body.strategy && typeof body.strategy === 'object'
    ? body.strategy as Record<string, unknown>
    : {};
  const mode = raw.mode === 'project-script' || raw.mode === 'managed-script' || raw.mode === 'generated-compose' || raw.mode === 'generated-static' || raw.mode === 'existing-script'
    ? raw.mode
    : typeof body.deployCommand === 'string' && body.deployCommand.trim() ? 'existing-script' : 'project-script';
  const ciWorkflowFile = typeof raw.ciWorkflowFile === 'string' && raw.ciWorkflowFile.trim() ? raw.ciWorkflowFile.trim() : DEFAULT_RELEASE_CI_WORKFLOW_FILE;
  if (mode === 'project-script') return { mode, ciWorkflowFile, scriptFile: typeof raw.scriptFile === 'string' && raw.scriptFile.trim() ? raw.scriptFile.trim() : DEFAULT_RELEASE_SCRIPT_FILE };
  if (mode === 'managed-script') return { mode, ciWorkflowFile, script: typeof raw.script === 'string' ? raw.script : '' };
  if (mode === 'generated-compose') {
    return {
      mode,
      composeFile: typeof raw.composeFile === 'string' ? raw.composeFile.trim() : '',
      composeProject: typeof raw.composeProject === 'string' ? raw.composeProject.trim() : '',
      detectedFrom: stringArray(raw.detectedFrom),
    };
  }
  if (mode === 'generated-static') {
    return {
      mode,
      buildCommand: typeof raw.buildCommand === 'string' ? raw.buildCommand.trim() : '',
      artifactDirectory: typeof raw.artifactDirectory === 'string' ? raw.artifactDirectory.trim() : '',
      publicDirectory: typeof raw.publicDirectory === 'string' ? raw.publicDirectory.trim() : '',
      detectedFrom: stringArray(raw.detectedFrom),
    };
  }
  const command = typeof raw.command === 'string'
    ? raw.command.trim()
    : typeof body.deployCommand === 'string'
      ? body.deployCommand.trim()
      : '';
  return { mode, command, detectedFrom: stringArray(raw.detectedFrom) };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
  return values.length > 0 ? values : undefined;
}

function validateLocalProdTargetBody(body: Record<string, unknown>): string | null {
  if (typeof body.projectId !== 'string' || !body.projectId.trim()) return 'projectId is required';
  if (typeof body.domain !== 'string' || !body.domain.trim()) return 'domain is required';
  const domain = normalizeDomain(String(body.domain));
  if (!/^[a-z0-9.-]+$/i.test(domain) || domain.includes('..') || domain.startsWith('.') || domain.endsWith('.')) {
    return 'domain must be a hostname';
  }
  const webPort = Number(body.webPort || 13000);
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    return 'webPort must be an integer in [1, 65535]';
  }
  if (typeof body.id === 'string' && body.id && !/^[A-Za-z0-9_-]{2,80}$/.test(body.id)) {
    return 'id must match [A-Za-z0-9_-]{2,80}';
  }
  if (typeof body.healthcheckUrl === 'string' && body.healthcheckUrl.trim()) {
    try {
      const url = new URL(body.healthcheckUrl.trim());
      if (!['http:', 'https:'].includes(url.protocol)) return 'healthcheckUrl must be http or https';
    } catch {
      return 'healthcheckUrl must be a valid URL';
    }
  }
  return null;
}

function resolveLocalProdRemoteHost(
  stateService: StateService,
  body: Record<string, unknown>,
): { host: RemoteHost } | { error: string } {
  const privateKeyRef = typeof body.privateKeyRef === 'string' ? body.privateKeyRef.trim() : '';
  if (privateKeyRef) {
    const host = stateService.getRemoteHost(privateKeyRef);
    if (!host) return { error: `remote host not found: ${privateKeyRef}` };
    if (!host.isEnabled) return { error: `remote host is disabled: ${privateKeyRef}` };
    return { host };
  }
  const enabledHosts = stateService.getRemoteHosts().filter((host) => host.isEnabled);
  if (enabledHosts.length === 1) return { host: enabledHosts[0] };
  if (enabledHosts.length === 0) return { error: 'no enabled remote host' };
  return { error: 'privateKeyRef is required when multiple remote hosts are enabled' };
}

function normalizeDomain(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] || trimmed.toLowerCase();
  }
}

function normalizePath(value: string): string {
  const trimmed = value.trim() || '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function shellSafeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'app-prod';
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
