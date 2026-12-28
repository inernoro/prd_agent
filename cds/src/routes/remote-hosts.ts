/**
 * 远程主机管理路由（系统级，2026-05-06）
 *
 * shared 基础设施服务（如 claude-sdk sidecar）部署到的目标 SSH 主机。
 * SSH 凭据通过 sealToken 加密存储，明文不出库。
 *
 * 端点：
 *   GET    /api/cds-system/remote-hosts                           列表（不含密文）
 *   GET    /api/cds-system/remote-hosts/:id                       详情（不含密文）
 *   POST   /api/cds-system/remote-hosts                           创建
 *   PATCH  /api/cds-system/remote-hosts/:id                       更新（含可选重置私钥）
 *   DELETE /api/cds-system/remote-hosts/:id                       删除
 *   POST   /api/cds-system/remote-hosts/:id/test                  连接测试（真实 SSH echo）
 *   POST   /api/cds-system/remote-hosts/:id/deploy-sidecar        部署 sidecar，返回 deployment id
 *   GET    /api/cds-system/remote-hosts/:id/instance              当前实例（最新成功部署，主系统消费）
 *   GET    /api/cds-system/remote-hosts/:id/deployments           历史部署
 *   GET    /api/service-deployments/:id                           详情（含完整 logs）
 *   GET    /api/service-deployments/:id/stream                    SSE 流式日志（断线续传 afterSeq）
 *
 * 详见 doc/plan.cds-shared-service-extension.md。
 *
 * 命名规范：路径走 `/api/cds-system/*` 前缀（系统级），符合
 * .claude/rules/scope-naming.md §3。
 */
import { preserveServingRuntime, runtimeRef } from '../services/service-runtime.js';
import { prepareServiceReplacement, reserveServiceReplacements, replacementLaunchEntry, preserveReplacementNames, commitServiceReplacements } from '../services/service-replacement.js';
import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { worktreePathActivity } from '../services/worktree-path-activity.js';
import { setTimeout as delay } from 'node:timers/promises';

import type { StateService } from '../services/state.js';
import type { ContainerService } from '../services/container.js';
import type { BranchEntry, BuildProfile, Project, ServiceDeployment, ServiceState } from '../types.js';
import type { CdsConfig } from '../types.js';
import type { IShellExecutor } from '../types.js';
import {
  RemoteHostService,
  type RemoteHostInput,
} from '../services/sidecar/remote-host-service.js';
import {
  SidecarDeployer,
  isSafeDockerImage,
  isSafeEnvKey,
  type SidecarSpec,
} from '../services/sidecar/sidecar-deployer.js';
import { CdsPairingService } from '../services/connection/pairing-service.js';
import { trustedClusterIdentity } from '../services/cluster-identity-context.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';
import { buildPreviewUrlForProject } from '../services/comment-template.js';
import {
  AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION,
  findAgentRuntimeProviderDefinition,
  isAgentRuntimeProviderIsolationReady,
  listAgentRuntimeProviderDefinitions,
  normalizeAgentIsolationMode,
  normalizeAgentWorkloadKind,
  type AgentIsolationMode,
  type AgentWorkloadKind,
} from '../services/agent-runtime-provider-registry.js';
import {
  AgentWorkspaceRuntimeError,
  AgentWorkspaceSessionRuntime,
  OPEN_DESIGN_IMAGE,
  normalizeAgentWorkspaceModelBaseUrl,
  normalizeWorkspaceTransfer,
  type WorkspaceTransferRequest,
} from '../services/agent-workspace-session-runtime.js';
import { OpenDesignWorkspaceVersions } from '../services/open-design-workspace-versions.js';
import type { ServerEventLogSink } from '../services/server-event-log-store.js';
import { isHumanSystemOwner } from '../services/human-auth.js';

const AGENT_WORKSPACE_STOP_RETRY_DELAYS_MS = [0, 250, 750] as const;

export interface RemoteHostsRouterDeps {
  stateService: StateService;
  containerService?: Pick<ContainerService, 'runService' | 'waitForReadiness' | 'inspectOwnedRuntime' | 'connectReplacementPeer' | 'removeOwnedRuntime' | 'cleanupUnusedReplacementNetworks' | 'getLogs' | 'getEnv'>;
  config?: Pick<CdsConfig, 'portStart'>;
  shell?: IShellExecutor;
  agentWorkspaceSessionRuntime?: AgentWorkspaceSessionRuntime;
  refreshMapConnectionOrigin?: (req: Request, projectId: string) => Promise<string | null>;
  registerResourceShutdown?: (close: () => Promise<void>) => void;
  serverEventLogStore?: ServerEventLogSink | null;
}

export function createRemoteHostsRouter(deps: RemoteHostsRouterDeps): Router {
  const service = new RemoteHostService(deps.stateService);
  const deployer = new SidecarDeployer(deps.stateService);
  const pairing = new CdsPairingService(
    deps.stateService,
    () => '',
    () => '',
    () => '',
  );
  const router = Router();
  const agentSessionRouterInstanceId = crypto.randomUUID();
  const agentSessionLimits = {
    host: readPositiveIntegerEnv('CDS_AGENT_SESSION_HOST_LIMIT', 16),
    project: readPositiveIntegerEnv('CDS_AGENT_SESSION_PROJECT_LIMIT', 8),
    principal: readPositiveIntegerEnv('CDS_AGENT_SESSION_PRINCIPAL_LIMIT', 4),
  };
  const agentWorkspaceSessionRuntime = deps.agentWorkspaceSessionRuntime
    ?? (deps.shell ? new AgentWorkspaceSessionRuntime(deps.shell, {
      // systemd PrivateTmp 下的 /tmp 只对 CDS 可见，不能作为宿主 Docker 的 bind 源。
      // 复用构建缓存所在的数据根，保持宿主路径一致且不依赖启动工作目录。
      serverEventLogStore: deps.serverEventLogStore,
      rootDir: process.env.CDS_AGENT_WORKSPACE_ROOT
        || path.join(path.dirname(deps.stateService.getCacheBase()), 'agent-workspaces'),
    }) : undefined);
  const workspaceVersions = agentWorkspaceSessionRuntime
    ? new OpenDesignWorkspaceVersions(
        deps.stateService,
        agentWorkspaceSessionRuntime.configuredImage ?? OPEN_DESIGN_IMAGE,
        (image) => agentWorkspaceSessionRuntime.verifyVersion(image),
      )
    : null;
  function pairedMapOrigin(req: Request, projectId: string): string | null {
    const cluster = trustedClusterIdentity(req);
    if (cluster) return cluster.mapConnectionOrigin?.projectId === projectId ? cluster.mapConnectionOrigin.origin : null;
    const origins = new Set(deps.stateService.getActiveCdsConnections()
      .filter(connection => connection.projectId === projectId && connection.partnerKind === 'map')
      .map(connection => safeOrigin(connection.partnerBaseUrl))
      .filter((origin): origin is string => origin !== null));
    return origins.size === 1 ? origins.values().next().value ?? null : null;
  }
  if (agentWorkspaceSessionRuntime && typeof agentWorkspaceSessionRuntime.closeCapabilityProbes === 'function') {
    deps.registerResourceShutdown?.(() => agentWorkspaceSessionRuntime.closeCapabilityProbes());
  }
  const persistedRecoverableReservations = deps.stateService.listAgentSessionReservations()
    .filter((reservation) => reservation.item.resourceCleanupPending === true
      || (reservation.item.status !== 'stopped' && reservation.item.status !== 'failed'));
  // One process owns one recovery promise. Creation, replay convergence and exact stop all
  // observe this same barrier, so no request can interpret an in-progress/failed reaper as success.
  const agentSessionRecoveryPromise = (async (): Promise<void> => {
    let runtimeRecoveryError: SanitizedAgentWorkspaceRuntimeError | null = null;
    const requiresPersistedOpenDesignRecovery = persistedRecoverableReservations
      .some((reservation) => reservation.item.runtime === 'open-design');
    const shouldBootstrapRuntime = Boolean(
      agentWorkspaceSessionRuntime
      && (!deps.agentWorkspaceSessionRuntime || requiresPersistedOpenDesignRecovery),
    );
    if (agentWorkspaceSessionRuntime && shouldBootstrapRuntime) {
      try {
        await agentWorkspaceSessionRuntime.bootstrapAndVerify();
      } catch (error) {
        runtimeRecoveryError = sanitizeAgentWorkspaceRuntimeError(error, []);
      }
    } else if (!agentWorkspaceSessionRuntime && requiresPersistedOpenDesignRecovery) {
      runtimeRecoveryError = {
        code: 'workspace_cleanup_unavailable',
        message: 'OpenDesign cleanup runtime is unavailable during CDS restart recovery',
        retryable: true,
      };
    }
    for (const reservation of persistedRecoverableReservations) {
      const isOpenDesign = reservation.item.runtime === 'open-design';
      const cleanupError = isOpenDesign ? runtimeRecoveryError : null;
      const updatedAt = new Date().toISOString();
      deps.stateService.upsertAgentSessionReservation({
        ...reservation,
        routerInstanceId: agentSessionRouterInstanceId,
        updatedAt,
        item: {
          ...reservation.item,
          status: 'failed',
          updatedAt,
          resourceCleanupPending: Boolean(cleanupError),
          recoveryError: cleanupError ?? {
            code: 'agent_session_interrupted_by_cds_restart',
            message: 'agent session creation was interrupted by a CDS restart and its resources were reclaimed',
            retryable: false,
          },
        },
      });
    }
    await deps.stateService.flush();
  })();
  const instanceDiscoveryCache = new Map<string, {
    expiresAt: number;
    payload: { projectId: string } & ProjectRuntimeInstancesResponse;
  }>();
  const instanceDiscoveryCacheTtlMs = Math.max(
    0,
    Number.parseInt(process.env.CDS_INSTANCE_DISCOVERY_CACHE_MS || '2000', 10) || 0,
  );
  const instanceDiscoveryBuckets = new Map<string, { resetAt: number; count: number }>();
  const instanceDiscoverySoftQps = Math.max(
    1,
    Number.parseInt(process.env.CDS_INSTANCE_DISCOVERY_SOFT_QPS || '1', 10) || 1,
  );
  const instanceDiscoverySoftBurst = Math.max(
    instanceDiscoverySoftQps,
    Number.parseInt(process.env.CDS_INSTANCE_DISCOVERY_SOFT_BURST || '3', 10) || 3,
  );
  const recordAgentRequestHistory = (session: CdsAgentSession): void => {
    try {
      persistAgentSession(session);
      const summary = toAgentRequestSummary(session);
      const finishedAt = session.stoppedAt ?? session.updatedAt ?? new Date().toISOString();
      deps.stateService.recordAgentRequest({
        sessionId: session.id,
        projectId: session.projectId,
        principalKey: session.principalKey,
        title: session.title,
        clientUser: session.clientUser,
        clientApp: session.clientApp,
        runtime: session.runtime,
        runtimeImage: session.runtimeImage ?? null,
        model: session.model,
        status: session.status,
        createdAt: session.createdAt,
        finishedAt,
        durationMs: (summary.durationMs as number) ?? 0,
        eventCount: session.events.length,
        requestPreview: (summary.requestPreview as string | null) ?? null,
        responsePreview: (summary.responsePreview as string | null) ?? null,
      });
    } catch { /* 历史落盘失败不影响主链路 */ }
  };
  function persistAgentSession(session: CdsAgentSession): void {
    if (!session.clientRequestId) return;
    deps.stateService.upsertAgentSessionReservation({
      id: session.id,
      routerInstanceId: session.routerInstanceId,
      projectId: session.projectId,
      principalKey: session.principalKey,
      clientRequestId: session.clientRequestId,
      item: toCdsAgentSessionView(session),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    });
  }
  const releaseAgentSessionReservation = async (session: CdsAgentSession): Promise<void> => {
    cdsAgentSessionSecrets.delete(session.id);
    cdsAgentSessions.delete(session.id);
    if (session.clientRequestId) deps.stateService.removeAgentSessionReservation(session.id);
    await deps.stateService.flush();
  };

  router.get('/cds-system/remote-hosts', (_req, res) => {
    res.json({ hosts: service.list() });
  });

  router.get('/cds-system/remote-hosts/:id', (req, res) => {
    const host = service.get(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    res.json({ host });
  });

  router.post('/cds-system/remote-hosts', (req, res) => {
    const body = req.body as Partial<RemoteHostInput>;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'body must be an object' });
      return;
    }
    const required = ['name', 'host', 'sshUser'] as const;
    for (const key of required) {
      const v = body[key];
      if (typeof v !== 'string' || !v.trim()) {
        res.status(400).json({ error: `${key} is required` });
        return;
      }
    }
    // 凭据三选一（粘私钥 / 填密码 / 让 CDS 生成密钥对）。具体的「只能选一种」
    // 判定在 RemoteHostService.create 里，这里只挡住「一种都没给」。
    const hasCredential = Boolean(
      (typeof body.sshPrivateKey === 'string' && body.sshPrivateKey.trim())
      || (typeof body.sshPassword === 'string' && body.sshPassword.trim())
      || body.generateKeyPair === true,
    );
    if (!hasCredential) {
      res.status(400).json({ error: 'sshPrivateKey, sshPassword or generateKeyPair is required' });
      return;
    }
    if (body.sshPort !== undefined) {
      const port = Number(body.sshPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ error: 'sshPort must be an integer in [1, 65535]' });
        return;
      }
      body.sshPort = port;
    }
    if (body.tags !== undefined && !Array.isArray(body.tags)) {
      res.status(400).json({ error: 'tags must be an array of strings' });
      return;
    }
    try {
      const created = service.create(body as RemoteHostInput);
      res.status(201).json({ host: created });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  router.patch('/cds-system/remote-hosts/:id', (req, res) => {
    const id = req.params.id;
    const existing = service.getRaw(id);
    if (!existing) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Parameters<RemoteHostService['update']>[1] = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.host === 'string') patch.host = body.host;
    if (typeof body.sshUser === 'string') patch.sshUser = body.sshUser;
    if (body.sshPort !== undefined) {
      const port = Number(body.sshPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ error: 'sshPort must be an integer in [1, 65535]' });
        return;
      }
      patch.sshPort = port;
    }
    if (Array.isArray(body.tags)) {
      patch.tags = (body.tags as unknown[]).map(String);
    }
    if (typeof body.isEnabled === 'boolean') patch.isEnabled = body.isEnabled;
    if (typeof body.sshPrivateKey === 'string' && body.sshPrivateKey.trim()) {
      patch.sshPrivateKey = body.sshPrivateKey;
    }
    if (typeof body.sshPassword === 'string' && body.sshPassword.trim()) {
      patch.sshPassword = body.sshPassword;
    }
    if (body.sshPassphrase !== undefined) {
      if (body.sshPassphrase === '' || body.sshPassphrase === null) {
        patch.clearPassphrase = true;
      } else if (typeof body.sshPassphrase === 'string') {
        patch.sshPassphrase = body.sshPassphrase;
      }
    }
    try {
      const updated = service.update(id, patch);
      res.json({ host: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.delete('/cds-system/remote-hosts/:id', (req, res) => {
    // 拒绝删除仍被 shared-service 项目引用的主机（保护性检查）。
    const projects = deps.stateService.getProjects().filter(p => p.kind === 'shared-service');
    const inUse = projects.find(p => (p.targetHostIds || []).includes(req.params.id));
    if (inUse) {
      res.status(409).json({
        error: `host is still referenced by shared-service project '${inUse.name}'`,
        projectId: inUse.id,
      });
      return;
    }
    const ok = service.remove(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    res.status(204).end();
  });

  /**
   * 真实 SSH 连接测试 —— `ssh ... echo cds-connect-ok`。
   * 不影响任何容器；用于在录入 / 修改主机后立即验证凭据。
   * 结果同时写到 host.lastTestedAt / lastTestOk / lastTestError 供 UI 展示。
   */
  router.post('/cds-system/remote-hosts/:id/test', async (req, res) => {
    const host = service.getRaw(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    const result = await deployer.testConnection(host);
    const updated = service.recordTestResult(req.params.id, result.ok, result.message);
    res.json({ ok: result.ok, message: result.message, host: updated });
  });

  /**
   * 部署 sidecar 到该主机。立即返回 deployment id；前端通过 SSE
   * `/api/service-deployments/:id/stream` 拉流式日志。
   *
   * 每个 host 同时只允许一个 active deployment（pending/connecting/installing/
   * verifying/registering），防止并发 docker run 撞名。
   */
  router.post('/cds-system/remote-hosts/:id/deploy-sidecar', (req, res) => {
    const host = service.getRaw(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    if (!host.isEnabled) {
      res.status(409).json({ error: `host '${host.name}' is disabled` });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.image !== 'string' || !body.image.trim()) {
      res.status(400).json({ error: 'image is required (e.g. "prdagent/claude-sidecar:v0.2")' });
      return;
    }
    // 拒绝含 shell 元字符的 image —— 防止 SSH 命令注入（PR #529 Bugbot HIGH）
    const trimmedImage = body.image.trim();
    if (!isSafeDockerImage(trimmedImage)) {
      res.status(400).json({
        error: 'invalid image reference: only [a-zA-Z0-9._-/:@] characters allowed',
      });
      return;
    }
    const port = body.port === undefined ? 7400 : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).json({ error: 'port must be an integer in [1, 65535]' });
      return;
    }
    if (body.env !== undefined && (typeof body.env !== 'object' || body.env === null || Array.isArray(body.env))) {
      res.status(400).json({ error: 'env must be a plain object of string→string' });
      return;
    }
    // 逐键校验 env：value 必须是字符串、key 必须符合 POSIX env name 规范
    // [A-Za-z_][A-Za-z0-9_]*。否则下游 shellQuote 调 v.replace 会 TypeError，
    // 或者 docker 拿到 `-e 'KEY WITH SPACE'='val'` 这种非法语法（PR #529 Bugbot
    // MEDIUM 两连）。HTTP 202 已发后再爆只能落 SSE 日志，体验差，路由层卡掉。
    if (body.env) {
      for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
        if (!isSafeEnvKey(k)) {
          res.status(400).json({
            error: `env key '${k.slice(0, 32)}' invalid: must match [A-Za-z_][A-Za-z0-9_]* (1-128 chars)`,
          });
          return;
        }
        if (typeof v !== 'string') {
          res.status(400).json({
            error: `env.${k} must be a string (got ${v === null ? 'null' : typeof v})`,
          });
          return;
        }
      }
    }

    const active = deps.stateService.getServiceDeployments().find(
      d => d.hostId === host.id && isActiveStatus(d.status),
    );
    if (active) {
      res.status(409).json({
        error: 'host already has an active deployment',
        deploymentId: active.id,
        status: active.status,
      });
      return;
    }

    const spec: SidecarSpec = {
      image: trimmedImage,
      port,
      slug: deriveContainerSlug(host.name, host.id),
      env: (body.env as Record<string, string>) || {},
      releaseTag: typeof body.releaseTag === 'string' ? body.releaseTag : undefined,
    };

    const deployment = deployer.beginDeployment(host, spec);

    // 异步执行；不阻塞 HTTP 响应。失败已被 runDeployment 内部 try/catch 兜住。
    void deployer.runDeployment(host, spec, deployment.id);

    res.status(202).json({
      deploymentId: deployment.id,
      status: deployment.status,
      streamUrl: `/api/service-deployments/${deployment.id}/stream`,
    });
  });

  /**
   * 当前实例 —— 主系统消费的核心 API。返回该 host 上"最新成功"的 sidecar
   * 部署，包含 host:port 信息供 ClaudeSidecarRouter 路由。
   *
   * 没有任何 running deployment → 返回 { instance: null, lastFailed?: ... }。
   */
  router.get('/cds-system/remote-hosts/:id/instance', (req, res) => {
    const host = service.getRaw(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    const all = deps.stateService
      .getServiceDeployments()
      .filter(d => d.hostId === host.id)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
    const running = all.find(d => d.status === 'running');

    if (!running) {
      const lastFailed = all.find(d => d.status === 'failed');
      res.json({ instance: null, lastFailed: lastFailed?.id });
      return;
    }

    res.json({
      instance: {
        deploymentId: running.id,
        host: host.host,
        port: extractPortFromLogs(running) ?? 7400,
        healthy: running.containerHealthOk !== false,
        version: running.releaseTag,
        deployedAt: running.startedAt,
        tags: host.tags,
        hostName: host.name,
      },
    });
  });

  router.get('/cds-system/remote-hosts/:id/deployments', (req, res) => {
    const host = service.getRaw(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'remote host not found' });
      return;
    }
    const items = deps.stateService
      .getServiceDeployments()
      .filter(d => d.hostId === host.id)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .map(stripLogs);
    res.json({ deployments: items });
  });

  // ── ServiceDeployment 详情 + SSE 流式 ──────────────────────────

  router.get('/service-deployments/:id', (req, res) => {
    const dep = deps.stateService.getServiceDeployment(req.params.id);
    if (!dep) {
      res.status(404).json({ error: 'deployment not found' });
      return;
    }
    res.json({ deployment: dep });
  });

  router.get('/service-deployments/:id/stream', async (req, res) => {
    const id = req.params.id;
    const initial = deps.stateService.getServiceDeployment(id);
    if (!initial) {
      res.status(404).json({ error: 'deployment not found' });
      return;
    }
    const afterSeq = Math.max(0, Number(req.query.afterSeq || 0));

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let lastEmittedLogIdx = afterSeq;
    let lastEmittedStatusKey: string | null = null;
    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    // 初始快照（如果 afterSeq 之后已有日志，直接补齐）
    flush(initial);
    if (isTerminal(initial.status)) {
      send('done', { status: initial.status, finishedAt: initial.finishedAt });
      res.end();
      return;
    }

    // 轮询 + 心跳：每 500ms 拉一次 deployment 看 seq；每 15s 发心跳防 idle 超时。
    let lastHeartbeat = Date.now();
    while (!closed) {
      await delay(500);
      if (closed) break;
      const dep = deps.stateService.getServiceDeployment(id);
      if (!dep) {
        send('error', { message: 'deployment vanished' });
        break;
      }
      flush(dep);
      if (isTerminal(dep.status)) {
        send('done', { status: dep.status, finishedAt: dep.finishedAt });
        break;
      }
      if (Date.now() - lastHeartbeat > 15_000) {
        res.write(': keepalive\n\n');
        lastHeartbeat = Date.now();
      }
    }
    res.end();

    function flush(dep: ServiceDeployment) {
      // 仅在 status 实际变化时才发 snapshot —— 否则 500ms 一次轮询会反复
      // 推同样的 status 事件，几分钟的部署积下几百条噪音（PR #529 Bugbot LOW）。
      // 用 status/phase/message/seq 4 字段拼 key 做幂等判断。
      const statusKey = `${dep.status}|${dep.phase ?? ''}|${dep.message ?? ''}|${dep.seq ?? 0}`;
      if (statusKey !== lastEmittedStatusKey) {
        send('status', {
          status: dep.status,
          phase: dep.phase,
          message: dep.message,
          seq: dep.seq,
        });
        lastEmittedStatusKey = statusKey;
      }
      // 发增量 logs
      while (lastEmittedLogIdx < dep.logs.length) {
        const entry = dep.logs[lastEmittedLogIdx];
        lastEmittedLogIdx += 1;
        send('log', { seq: lastEmittedLogIdx, ...entry });
      }
    }
  });

  /**
   * Project 级实例发现（spec.cds.map-pairing-protocol.md §3.2 instanceDiscoveryUrl）。
   *
   * 主系统消费这个端点拿到一个 project（绑 partner 的 shared-service Project）下
   * 所有 host 上跑的 sidecar 实例。聚合 ServiceDeployment.status='running'，按
   * (hostId, latest startedAt) 去重，每个 host 只保留最新一条。
   *
   * 路径放在 cds-system-connections.ts 也合理，但部署逻辑都在 remote-hosts 这里，
   * 实例发现逻辑本质是"按 projectId 聚合 host 实例"，归在本文件更内聚。
   */
  router.get('/projects/:id/instances', (req, res) => {
    const projectId = req.params.id;
    const token = extractBearerToken(req.headers.authorization);
    const connection = pairing.authenticateLongToken(token);
    if (!connection) {
      res.status(401).json({ error: { code: 'invalid_long_token', message: 'invalid connection token' } });
      return;
    }
    if (connection.projectId !== projectId) {
      res.status(403).json({ error: { code: 'project_mismatch', message: 'connection token cannot access this project' } });
      return;
    }
    if (!connection.scopes.includes('instance:read')) {
      res.status(403).json({ error: { code: 'scope_denied', message: 'connection token lacks instance:read' } });
      return;
    }

    const project = deps.stateService.getProject(projectId);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }

    const now = Date.now();
    const cached = instanceDiscoveryCache.get(projectId);
    const bucketKey = `${projectId}:${crypto.createHash('sha256').update(token || '').digest('hex').slice(0, 12)}`;
    const bucket = instanceDiscoveryBuckets.get(bucketKey);
    const nextBucket = !bucket || bucket.resetAt <= now
      ? { resetAt: now + 1000, count: 1 }
      : { resetAt: bucket.resetAt, count: bucket.count + 1 };
    instanceDiscoveryBuckets.set(bucketKey, nextBucket);
    if (
      cached &&
      req.query.fresh !== '1' &&
      nextBucket.count > instanceDiscoverySoftBurst
    ) {
      res.setHeader('X-CDS-Cache', cached.expiresAt > now ? 'hit' : 'stale');
      res.setHeader('X-CDS-RateLimit', 'soft');
      res.setHeader('Retry-After', '1');
      res.json(cached.payload);
      return;
    }
    if (instanceDiscoveryCacheTtlMs > 0 && cached && cached.expiresAt > now && req.query.fresh !== '1') {
      res.setHeader('X-CDS-Cache', 'hit');
      res.setHeader('Retry-After', '1');
      res.json(cached.payload);
      return;
    }

    const { instances, discovery, capacity } = collectProjectRuntimeInstances(deps.stateService, service, project);
    const payload = { projectId, instances, discovery, capacity };
    if (instanceDiscoveryCacheTtlMs > 0) {
      instanceDiscoveryCache.set(projectId, {
        expiresAt: now + instanceDiscoveryCacheTtlMs,
        payload,
      });
      res.setHeader('X-CDS-Cache', 'miss');
    }
    res.json(payload);
  });

  router.get('/projects/:id/runtime-capacity', (req, res) => {
    const projectId = req.params.id;
    const token = extractBearerToken(req.headers.authorization);
    const connection = pairing.authenticateLongToken(token);
    if (!connection) {
      res.status(401).json({ error: { code: 'invalid_long_token', message: 'invalid connection token' } });
      return;
    }
    if (connection.projectId !== projectId) {
      res.status(403).json({ error: { code: 'project_mismatch', message: 'connection token cannot access this project' } });
      return;
    }
    if (!connection.scopes.includes('instance:read')) {
      res.status(403).json({ error: { code: 'scope_denied', message: 'connection token lacks instance:read' } });
      return;
    }
    const project = deps.stateService.getProject(projectId);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }

    const instancesResponse = collectProjectRuntimeInstances(deps.stateService, service, project);
    res.json({ projectId, ...instancesResponse });
  });

  router.post('/projects/:id/runtime-capacity/reconcile', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.id, pairing, ['shared-service:deploy']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }

    const project = deps.stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }
    if (project.kind !== 'shared-service') {
      res.status(409).json({
        error: {
          code: 'runtime_capacity_requires_shared_service_project',
          message: 'CDS-managed official SDK runtime capacity must be reconciled inside a shared-service project, not an application project.',
        },
      });
      return;
    }

    const hostPort = parseOptionalHostPort(req.body?.hostPort);
    if (hostPort === null) {
      res.status(400).json({
        error: {
          code: 'invalid_host_port',
          message: 'hostPort must be an integer in [1, 65535] when provided',
        },
      });
      return;
    }

    try {
      const result = reconcileCdsManagedRuntimeCapacity(deps.stateService, service, project, {
        apply: req.body?.apply === true,
        liveApply: req.body?.liveApply === true,
        force: req.body?.force === true,
        hostPort,
        now: new Date().toISOString(),
        containerService: deps.containerService,
        portStart: deps.config?.portStart,
      });
      res.json({ projectId: project.id, ...(await result) });
    } catch (err) {
      res.status(409).json({
        error: {
          code: 'runtime_capacity_reconcile_failed',
          message: (err as Error).message,
        },
      });
    }
  });

  router.post('/projects/:id/agent-runtime-version', async (req, res) => {
    if (!isHumanSystemOwner(req)) {
      res.status(403).json({ error: { code: 'scope_denied', message: 'CDS 系统所有者才能切换工作区版本' } });
      return;
    }
    const project = deps.stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'CDS 项目不存在' } });
      return;
    }
    const origin = pairedMapOrigin(req, project.id);
    if (!workspaceVersions || !origin || project.mirror) {
      res.status(409).json({ error: { code: 'workspace_version_unavailable', message: '当前项目没有可单独切换版本的 MAP 工作区连接' } });
      return;
    }
    const { action, expectedImage, image } = req.body ?? {};
    if (typeof expectedImage !== 'string' || (action !== 'rollback' && (action !== 'activate' || typeof image !== 'string'))) {
      res.status(400).json({ error: { code: 'workspace_version_request_invalid', message: '请刷新项目状态并提供候选镜像摘要' } });
      return;
    }
    try {
      const change = action === 'rollback' ? { action, expectedImage } : { action, expectedImage, image };
      res.json(await workspaceVersions.change(project.id, origin, change, async () => {
        const currentOrigin = trustedClusterIdentity(req)
          ? await deps.refreshMapConnectionOrigin?.(req, project.id)
          : pairedMapOrigin(req, project.id);
        return currentOrigin === origin && !deps.stateService.getProject(project.id)?.mirror;
      }));
    } catch (error) {
      const failure = sanitizeAgentWorkspaceRuntimeError(error, []);
      const status = failure.code === 'workspace_version_image_invalid' ? 422 : failure.retryable ? 503 : 409;
      res.status(status).json({ error: failure });
    }
  });

  router.get('/projects/:id/agent-runtime-providers', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.id, pairing, ['instance:read']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }

    const project = deps.stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }

    const origin = safeOrigin(auth.partnerBaseUrl) ?? pairedMapOrigin(req, project.id);
    const activeImage = origin ? workspaceVersions?.view(project.id, origin).activeImage : undefined;
    const workspaceCapability = agentWorkspaceSessionRuntime
      ? await agentWorkspaceSessionRuntime.capability(false, activeImage)
      : {
          available: false,
          resourcePolicyEnforcedPerSession: false,
          reason: 'Agent workspace session runtime is not injected on this CDS node',
        };
    const items = listAgentRuntimeProviderDefinitions().map((provider) => {
      const transportReady = provider.id === 'fake'
        || (provider.id === 'open-design'
          ? workspaceCapability.available
          : resolveCdsManagedRuntimeTransport(deps.stateService, project, provider.id) !== null);
      const healthy = provider.implementationStatus === 'available' && transportReady;
      const resourcePolicyEnforcedPerSession = provider.id === 'open-design'
        ? AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION
          && workspaceCapability.resourcePolicyEnforcedPerSession
        : AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION;
      const isolationReady = isAgentRuntimeProviderIsolationReady(
        provider,
        resourcePolicyEnforcedPerSession,
      );
      return {
        ...provider,
        configured: provider.implementationStatus === 'available' && transportReady,
        healthy,
        selectable: provider.productEligible && healthy && isolationReady,
        isolationOwnedBy: 'cds-remote-agent',
        resourcePolicyEnforcedPerSession,
        verificationPending: provider.id === 'open-design'
          && workspaceCapability.verificationPending === true,
        reason: provider.reason
          || (!healthy
            ? (provider.id === 'open-design' && workspaceCapability.reason)
              || 'CDS 中尚无可用的运行时容器或传输适配器'
            : !isolationReady
              ? 'CDS 尚未按会话强制容器资源与清理策略'
              : null),
      };
    });
    res.json({
      projectId: project.id,
      defaultRuntime: 'claude-sdk',
      runtimeOwnedBy: 'cds-remote-agent',
      isolationOwnedBy: 'cds-remote-agent',
      items,
    });
  });

  router.post('/projects/:id/agent-sessions', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.id, pairing, ['shared-service:deploy']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }

    const project = deps.stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }

    const parsedClientRequestId = parseAgentClientRequestId(req.body?.clientRequestId);
    if (!parsedClientRequestId.ok) {
      res.status(400).json({ error: parsedClientRequestId.error });
      return;
    }
    const clientRequestId = parsedClientRequestId.value;
    const stableSessionId = clientRequestId
      ? buildStableAgentSessionId(req.params.id, auth.principalKey, clientRequestId)
      : null;
    const replayExistingSession = async (): Promise<boolean> => {
      if (!stableSessionId) return false;
      const existing = cdsAgentSessions.get(stableSessionId);
      const persisted = existing
        ? null
        : deps.stateService.listAgentSessionReservations()
          .find((reservation) => reservation.id === stableSessionId);
      if (!existing && !persisted) return false;
      const identity = existing ?? persisted!;
      if (
        identity.projectId !== req.params.id
        || identity.principalKey !== auth.principalKey
        || identity.clientRequestId !== clientRequestId
      ) {
        res.status(409).json({
          error: {
            code: 'client_request_id_collision',
            message: 'clientRequestId resolved to an occupied agent session identity',
          },
        });
        return true;
      }
      const item = existing ? toCdsAgentSessionView(existing) : persisted!.item;
      const creationFailure = item.creationFailure;
      if (
        item.status === 'failed'
        && creationFailure
        && typeof creationFailure === 'object'
      ) {
        const error = creationFailure as Record<string, unknown>;
        res.status(error.retryable === false ? 409 : 503).json({
          item,
          error,
          idempotentReplay: true,
          recovered: !existing,
        });
        return true;
      }
      if (item.status === 'creating') {
        const inFlight = existing ? cdsAgentSessionCreations.get(stableSessionId) : undefined;
        const reservationWrite = cdsAgentSessionReservationWrites.get(stableSessionId);
        const durable = reservationWrite ? await reservationWrite : true;
        if (inFlight && (item.runtime !== 'open-design' || !durable)) {
          const outcome = await inFlight;
          const replayBody = outcome.status === 201
            ? {
                ...outcome.body,
                idempotentReplay: true,
                recovered: false,
              }
            : {
                ...outcome.body,
                idempotentReplay: true,
              };
          res.status(outcome.status === 201 ? 200 : outcome.status).json(replayBody);
          return true;
        }
        res.status(202).json({
          item,
          idempotentReplay: true,
          pending: true,
          recovered: !existing,
        });
        return true;
      }
      res.status(200).json({
        item,
        idempotentReplay: true,
        recovered: !existing,
      });
      return true;
    };
    if (await replayExistingSession()) {
      return;
    }

    const now = new Date().toISOString();
    const requestedRuntime = typeof req.body?.runtime === 'string' ? req.body.runtime : 'fake';
    const provider = findAgentRuntimeProviderDefinition(requestedRuntime);
    if (!provider) {
      res.status(400).json({
        error: {
          code: 'runtime_provider_unknown',
          message: 'unknown Agent runtime provider',
          availableRuntimes: listAgentRuntimeProviderDefinitions().map((item) => item.id),
        },
      });
      return;
    }
    const runtime = provider.id;
    if (runtime === 'open-design' && !clientRequestId) {
      res.status(400).json({ error: {
        code: 'agent_session_client_request_id_required',
        message: 'OpenDesign session creation requires a stable clientRequestId',
      } });
      return;
    }
    const workloadKind = normalizeAgentWorkloadKind(req.body?.workloadKind);
    if (!provider.workloadKinds.includes(workloadKind)) {
      res.status(422).json({
        error: {
          code: 'workload_not_supported',
          message: `${runtime} does not support workload ${workloadKind}`,
          workloadKind,
          supportedWorkloadKinds: provider.workloadKinds,
        },
      });
      return;
    }
    const isolationMode = normalizeAgentIsolationMode(req.body?.isolationMode, provider);
    if (provider.implementationStatus !== 'available') {
      res.status(409).json({
        error: {
          code: 'runtime_provider_not_ready',
          message: provider.reason || `${runtime} runtime provider is not ready`,
          runtime,
          workloadKind,
          requiredIsolationMode: provider.requiredIsolationMode,
          executionOwner: provider.executionOwner,
        },
      });
      return;
    }
    if (!provider.supportedIsolationModes.includes(isolationMode)) {
      res.status(409).json({
        error: {
          code: 'isolation_mode_not_available',
          message: `${isolationMode} isolation is not implemented for ${runtime}`,
          runtime,
          requestedIsolationMode: isolationMode,
          supportedIsolationModes: provider.supportedIsolationModes,
          isolationOwnedBy: 'cds-remote-agent',
        },
      });
      return;
    }
    if (runtime === 'open-design' && !agentWorkspaceSessionRuntime) {
      res.status(409).json({
        error: {
          code: 'resource_policy_not_enforced',
          message: 'session-container isolation cannot start until per-session resource policy is enforced',
          runtime,
          requestedIsolationMode: isolationMode,
          isolationOwnedBy: 'cds-remote-agent',
          resourcePolicyEnforcedPerSession: false,
        },
      });
      return;
    }
    let modelBaseUrl = typeof req.body?.modelBaseUrl === 'string' ? req.body.modelBaseUrl : null;
    const modelProtocol = typeof req.body?.modelProtocol === 'string' ? req.body.modelProtocol : null;
    const modelApiKey = typeof req.body?.modelApiKey === 'string' && req.body.modelApiKey.length > 0
      ? req.body.modelApiKey
      : null;
    const workspaceRoot = typeof req.body?.workspaceRoot === 'string' ? req.body.workspaceRoot : null;
    const gitRepository = typeof req.body?.gitRepository === 'string' ? req.body.gitRepository : null;
    const gitRef = typeof req.body?.gitRef === 'string' ? req.body.gitRef : null;
    const hasModelApiKey = Boolean(modelApiKey);
    const resourcePolicy = normalizeAgentResourcePolicy(req.body?.resourcePolicy);
    let workspaceTransfer: WorkspaceTransferRequest | null = null;
    let workspaceOrigin: string | null = null;
    if (runtime === 'open-design') {
      try {
        workspaceTransfer = normalizeWorkspaceTransfer(req.body?.workspaceTransfer);
      } catch (error) {
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [
          modelApiKey,
          typeof req.body?.workspaceTransfer?.transferToken === 'string'
            ? req.body.workspaceTransfer.transferToken
            : null,
        ]);
        res.status(422).json({ error: runtimeError });
        return;
      }
      // SSRF 门（Codex P1，2026-09-15）：workspaceTransfer 的两个 URL 会让 CDS 自己发起服务端
      // GET / POST，所以它们必须钉死在**已验证的 MAP 连接来源**上。此前这条检查挂在
      // `auth.partnerBaseUrl` 为真的前提下，而 authenticateProjectRequest 有三条鉴权路径根本
      // 不带 partnerBaseUrl（项目级 Agent Key、全局 Key、仪表盘 cookie）——它们一进来整条检查
      // 就被跳过，调用方可以把 URL 指向 http://127.0.0.1 或任意内网地址，让 CDS 代打
      //（判据与接线纪律 形状 1：判据比它该管的范围窄）。没有已验证来源就不许建 OpenDesign 会话。
      const partnerOrigin = safeOrigin(auth.partnerBaseUrl);
      if (!partnerOrigin) {
        res.status(403).json({
          error: {
            code: 'partner_origin_required',
            message: 'OpenDesign sessions require an authenticated MAP connection origin',
            runtime,
          },
        });
        return;
      }
      if (
        safeOrigin(workspaceTransfer.inputPackageUrl) !== partnerOrigin
        || safeOrigin(workspaceTransfer.resultCommitUrl) !== partnerOrigin
      ) {
        res.status(422).json({
          error: {
            code: 'workspace_transfer_origin_mismatch',
            message: 'workspace transfer URLs must use the authenticated MAP connection origin',
            runtime,
          },
        });
        return;
      }
      if (!modelBaseUrl || modelProtocol !== 'openai' || !modelApiKey || typeof req.body?.model !== 'string' || !req.body.model.trim()) {
        res.status(422).json({
          error: {
            code: 'model_authority_required',
            message: 'OpenDesign requires MAP-owned modelBaseUrl, modelProtocol=openai, modelApiKey, and model',
            runtime,
          },
        });
        return;
      }
      try {
        modelBaseUrl = normalizeAgentWorkspaceModelBaseUrl(modelBaseUrl);
      } catch (error) {
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [
          modelApiKey,
          workspaceTransfer.transferToken,
        ]);
        res.status(422).json({ error: runtimeError });
        return;
      }
      if (resourcePolicy.networkPolicy !== 'egress-only') {
        res.status(422).json({
          error: {
            code: 'resource_policy_not_enforced',
            message: 'OpenDesign session containers require networkPolicy=egress-only',
            runtime,
          },
        });
        return;
      }
      workspaceOrigin = partnerOrigin;
    }
    const continuingRun = workspaceTransfer?.continuingRun;
    const previousImageDigest = workspaceTransfer?.previousImageDigest;
    const admittedImage = workspaceOrigin ? workspaceVersions?.view(project.id, workspaceOrigin).activeImage : undefined;
    const selectImage = workspaceVersions && workspaceOrigin && typeof continuingRun === 'boolean'
      ? (mapRunId: string) => workspaceVersions.pin(project.id, workspaceOrigin, mapRunId, {
          continuing: continuingRun,
          admittedImage,
          previousImageDigest,
        })
      : undefined;
    const runtimeSource = runtime === 'fake' ? 'fake-runtime' : `${runtime}-runtime`;
    const workerId = runtime === 'fake'
      ? `fake-worker-${req.params.id}`
      : `${runtime}-worker-${req.params.id}`;
    let containerName = runtime === 'fake'
      ? `cds-agent-fake-${req.params.id}`
      : (process.env.CDS_AGENT_CONTAINER_NAME
        || process.env.CLAUDE_SIDECAR_CONTAINER_NAME
        || `${runtime}-sidecar-${req.params.id}`);
    const capacityError = findAgentSessionCapacityError(
      cdsAgentSessions.values(),
      {
        routerInstanceId: agentSessionRouterInstanceId,
        projectId: req.params.id,
        principalKey: auth.principalKey,
      },
      agentSessionLimits,
      (candidate) => candidate.runtime === 'open-design'
        && typeof agentWorkspaceSessionRuntime?.has === 'function'
        && agentWorkspaceSessionRuntime.has(candidate.id),
    );
    if (capacityError) {
      res.status(429).json({ error: capacityError });
      return;
    }
    const session: CdsAgentSession = {
      id: stableSessionId ?? `cds-agent-${crypto.randomUUID().replace(/-/g, '')}`,
      routerInstanceId: agentSessionRouterInstanceId,
      projectId: req.params.id,
      principalKey: auth.principalKey,
      clientRequestId,
      title: typeof req.body?.title === 'string' ? req.body.title.slice(0, 200) : null,
      clientUser: typeof req.body?.clientUser === 'string' ? req.body.clientUser.slice(0, 120) : null,
      clientApp: typeof req.body?.clientApp === 'string' ? req.body.clientApp.slice(0, 120) : null,
      runtime,
      workspaceOrigin,
      providerId: provider.id,
      workloadKind,
      isolationMode,
      model: typeof req.body?.model === 'string' ? req.body.model : null,
      modelBaseUrl,
      modelProtocol,
      workspaceRoot,
      gitRepository,
      gitRef,
      hasModelApiKey,
      runtimeProfileId: typeof req.body?.runtimeProfileId === 'string' ? req.body.runtimeProfileId : null,
      resourcePolicy,
      status: 'creating',
      workerId,
      containerName,
      toolPolicy: typeof req.body?.toolPolicy === 'string' ? req.body.toolPolicy : 'confirm-dangerous',
      createdAt: now,
      updatedAt: now,
      events: [],
      messages: [],
      messageRequests: new Map(),
      logs: [],
      workspaceTransfer: workspaceTransfer
        ? {
            schemaVersion: workspaceTransfer.schemaVersion,
            inputSha256: workspaceTransfer.inputSha256,
            baseRevision: workspaceTransfer.baseRevision,
            maxInputBytes: workspaceTransfer.maxInputBytes,
            maxOutputBytes: workspaceTransfer.maxOutputBytes,
            allowedOutputPaths: [...workspaceTransfer.allowedOutputPaths],
          }
        : null,
    };
    let resolveCreationOutcome!: (outcome: CdsAgentSessionCreationOutcome) => void;
    const creationOutcomePromise = new Promise<CdsAgentSessionCreationOutcome>((resolve) => {
      resolveCreationOutcome = resolve;
    });
    let resolveReservationWrite!: (durable: boolean) => void;
    const reservationWrite = new Promise<boolean>((resolve) => { resolveReservationWrite = resolve; });
    let creationAccepted = false;
    const respondCreation = async (status: number, body: Record<string, unknown>): Promise<void> => {
      // Once accepted, the reservation is the response channel. Even a clean startup failure
      // must remain queryable/replayable; deleting it would permit a retry to allocate twice.
      if (creationAccepted && status >= 400 && session.status !== 'stopped' && session.status !== 'stopping') {
        session.status = 'failed';
        const failure = body.error as SanitizedAgentWorkspaceRuntimeError;
        session.creationFailure = { ...failure, retryable: failure.retryable ?? status >= 500 };
        session.updatedAt = new Date().toISOString();
        cdsAgentSessionSecrets.delete(session.id);
        pushCdsAgentEvent(session, 'error', session.creationFailure);
        try {
          persistAgentSession(session);
          recordAgentRequestHistory(session);
          await deps.stateService.flush();
        } catch { /* keep the in-memory terminal outcome; startup recovery owns the durable reservation */ }
      }
      resolveCreationOutcome({ status, body });
      if (cdsAgentSessionCreations.get(session.id) === creationOutcomePromise) {
        cdsAgentSessionCreations.delete(session.id);
      }
      if (!creationAccepted) res.status(status).json(body);
    };
    // 会话名额与 in-flight promise 必须在第一次 await 前原子预占。Node 的同步区间
    // 不会交错；重放只观察同一身份，不能创建第二个 runtime，且落盘前不能提前受理。
    cdsAgentSessions.set(session.id, session);
    cdsAgentSessionCreations.set(session.id, creationOutcomePromise);
    cdsAgentSessionReservationWrites.set(session.id, reservationWrite);
    try {
      persistAgentSession(session);
      await deps.stateService.flush();
      resolveReservationWrite(true);
    } catch {
      resolveReservationWrite(false);
      cdsAgentSessions.delete(session.id);
      try {
        if (session.clientRequestId) deps.stateService.removeAgentSessionReservation(session.id);
        await deps.stateService.flush();
      } catch { /* retain the persistence failure as the primary error */ }
      await respondCreation(503, {
        error: {
          code: 'agent_session_reservation_persist_failed',
          message: 'agent session reservation could not be persisted',
          retryable: true,
        },
      });
      return;
    } finally {
      cdsAgentSessionReservationWrites.delete(session.id);
    }
    const creationWasCancelled = (): boolean => (
      session.status === 'stopping'
      || session.status === 'stopped'
      || session.status === 'failed'
    );
    const finishCancelledCreation = async (): Promise<void> => {
      try {
        if (runtime === 'open-design' && agentWorkspaceSessionRuntime) {
          await agentWorkspaceSessionRuntime.stop(session.id, 'session_creation_cancelled');
          if (
            typeof agentWorkspaceSessionRuntime.has === 'function'
            && agentWorkspaceSessionRuntime.has(session.id)
          ) {
            throw new AgentWorkspaceRuntimeError(
              'workspace_cleanup_incomplete',
              'cancelled Agent session still owns runtime resources',
              true,
            );
          }
        }
        session.resourceCleanupPending = false;
        if (session.status !== 'failed') {
          session.status = 'stopped';
          session.stoppedAt = session.stoppedAt ?? new Date().toISOString();
        }
        session.updatedAt = new Date().toISOString();
        persistAgentSession(session);
        await deps.stateService.flush();
        await respondCreation(session.status === 'failed' ? 502 : 409, {
          item: toCdsAgentSessionView(session),
          error: {
            code: 'agent_session_creation_cancelled',
            message: 'agent session creation was cancelled before the runtime became ready',
            retryable: false,
          },
        });
      } catch (error) {
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [modelApiKey, workspaceTransfer?.transferToken]);
        session.status = 'failed';
        session.resourceCleanupPending = true;
        session.updatedAt = new Date().toISOString();
        cdsAgentSessionSecrets.delete(session.id);
        pushCdsAgentEvent(session, 'error', runtimeError);
        persistAgentSession(session);
        recordAgentRequestHistory(session);
        await deps.stateService.flush().catch(() => undefined);
        await respondCreation(502, { item: toCdsAgentSessionView(session), error: runtimeError });
      }
    };

    const runCreation = async (): Promise<void> => {
    // The durable creating reservation above is visible before this first asynchronous check.
    // Concurrent retries therefore replay the same stable session instead of creating a second
    // runtime resource, and MAP can recover the attempt through the filtered GET route.
    try {
      await agentSessionRecoveryPromise;
    } catch {
      if (!creationAccepted) await releaseAgentSessionReservation(session).catch(() => undefined);
      await respondCreation(503, {
        error: {
          code: 'agent_session_recovery_persist_failed',
          message: 'agent session recovery state could not be persisted',
          retryable: true,
        },
      });
      return;
    }
    let workspaceCapability: Awaited<ReturnType<AgentWorkspaceSessionRuntime['capability']>> | null = null;
    try {
      workspaceCapability = runtime === 'open-design' && agentWorkspaceSessionRuntime && !selectImage
        ? await agentWorkspaceSessionRuntime.capability()
        : null;
    } catch {
      if (!creationAccepted) await releaseAgentSessionReservation(session).catch(() => undefined);
      await respondCreation(503, {
        error: {
          code: 'agent_runtime_capability_failed',
          message: 'agent runtime capability validation failed',
          retryable: true,
        },
      });
      return;
    }
    if (creationWasCancelled()) {
      await finishCancelledCreation();
      return;
    }
    const resourcePolicyEnforcedPerSession = runtime === 'open-design'
      ? Boolean(
          agentWorkspaceSessionRuntime
          && (selectImage || (workspaceCapability?.available && workspaceCapability.resourcePolicyEnforcedPerSession))
          && AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION,
        )
      : AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION;
    if (isolationMode === 'session-container' && !resourcePolicyEnforcedPerSession) {
      if (!creationAccepted) await releaseAgentSessionReservation(session).catch(() => undefined);
      await respondCreation(409, {
        error: {
          code: 'resource_policy_not_enforced',
          message: workspaceCapability?.reason
            || 'session-container isolation cannot start until per-session resource policy is enforced',
          runtime,
          requestedIsolationMode: isolationMode,
          isolationOwnedBy: 'cds-remote-agent',
          resourcePolicyEnforcedPerSession,
        },
      });
      return;
    }
    if (modelApiKey || workspaceTransfer) {
      cdsAgentSessionSecrets.set(session.id, {
        ...(modelApiKey ? { modelApiKey } : {}),
        ...(workspaceTransfer ? { transferToken: workspaceTransfer.transferToken } : {}),
      });
    }
    if (runtime === 'open-design' && workspaceTransfer && agentWorkspaceSessionRuntime) {
      try {
        const allocated = await agentWorkspaceSessionRuntime.create(
          session.id,
          workspaceTransfer,
          resourcePolicy,
          (stage, detail) => {
            if (creationWasCancelled()) return;
            pushCdsAgentEvent(session, 'status', { status: 'creating', reason: stage, ...detail });
          },
          (error) => settleAgentWorkspaceSessionCleanup(session, error, (settledSession) => {
            persistAgentSession(settledSession);
            recordAgentRequestHistory(settledSession);
          }),
          selectImage,
        );
        if (creationWasCancelled()) {
          await finishCancelledCreation();
          return;
        }
        containerName = allocated.containerName;
        session.containerName = allocated.containerName;
        session.runtimeImage = allocated.image;
        session.workspaceRoot = '/workspace';
        session.updatedAt = new Date().toISOString();
      } catch (error) {
        if (creationWasCancelled()) {
          await finishCancelledCreation();
          return;
        }
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [
          modelApiKey,
          workspaceTransfer.transferToken,
        ]);
        session.status = 'failed';
        session.creationFailure = runtimeError;
        session.updatedAt = new Date().toISOString();
        const runtimeRetainsSession = typeof agentWorkspaceSessionRuntime.has === 'function'
          && agentWorkspaceSessionRuntime.has(session.id);
        const cleanupFailed = runtimeError.code === 'workspace_cleanup_failed';
        session.resourceCleanupPending = cleanupFailed || runtimeRetainsSession;
        const exitCode = typeof runtimeError.details?.exitCode === 'number'
          ? runtimeError.details.exitCode
          : undefined;
        deps.serverEventLogStore?.record({
          category: 'container',
          severity: 'error',
          source: 'agent-workspace-session-runtime',
          action: 'agent-workspace-session.create.failed',
          message: 'OpenDesign workspace session creation failed',
          projectId: session.projectId,
          status: 'failed',
          exitCode,
          error: {
            code: runtimeError.code,
            message: 'OpenDesign workspace session creation failed',
          },
          details: {
            ...(runtimeError.details || {}),
            sessionId: session.id,
            runtime,
            code: runtimeError.code,
            retryable: runtimeError.retryable,
            resourceCleanupPending: session.resourceCleanupPending,
          },
        });
        if (session.resourceCleanupPending) {
          pushCdsAgentEvent(session, 'error', runtimeError);
          pushCdsAgentEvent(session, 'log', {
            level: 'error',
            message: runtimeError.message,
            source: 'agent-workspace-session-runtime',
          });
          session.logs.push(`[${session.updatedAt}] OpenDesign workspace creation failed with incomplete resource cleanup code=${runtimeError.code}`);
          persistAgentSession(session);
          recordAgentRequestHistory(session);
          await deps.stateService.flush().catch(() => undefined);
        } else if (!creationAccepted) {
          await releaseAgentSessionReservation(session).catch(() => undefined);
        }
        await respondCreation(runtimeError.retryable ? 503 : 409, {
          error: runtimeError,
          ...(session.resourceCleanupPending ? { item: toCdsAgentSessionView(session) } : {}),
        });
        return;
      }
    }
    pushCdsAgentEvent(session, 'log', {
      level: 'info',
      message: `session created runtime=${runtime} workload=${workloadKind} isolation=${isolationMode} model=${session.model ?? 'unset'} baseUrl=${modelBaseUrl ?? 'unset'} credential=${hasModelApiKey ? 'configured' : 'missing'} cpu=${resourcePolicy.cpuCores} memory=${resourcePolicy.memoryMb}MB timeout=${resourcePolicy.timeoutSeconds}s network=${resourcePolicy.networkPolicy}`,
      source: runtimeSource,
    });
    session.logs.push(`[${now}] session created runtime=${runtime} provider=${provider.id} workload=${workloadKind} isolation=${isolationMode} owner=${provider.executionOwner} worker=${workerId} container=${containerName} model=${session.model ?? 'unset'} baseUrl=${modelBaseUrl ?? 'unset'} credential=${hasModelApiKey ? 'configured' : 'missing'} cpu=${resourcePolicy.cpuCores} memory=${resourcePolicy.memoryMb}MB timeout=${resourcePolicy.timeoutSeconds}s network=${resourcePolicy.networkPolicy} cleanup=${resourcePolicy.autoCleanupMinutes}m resourcePolicyEnforcedPerSession=${resourcePolicyEnforcedPerSession}`);
    session.updatedAt = new Date().toISOString();
    // Persist a ready snapshot without changing the live object. GET, replay, messages and
    // events must continue to observe Creating until this durability barrier has succeeded.
    persistAgentSession({ ...session, status: 'running' });
    try {
      await deps.stateService.flush();
    } catch (persistError) {
      // A live runtime without a durable running snapshot must never fall back to an ownerless
      // Creating ledger. Synchronously compensate the runtime, then retain a replayable failed
      // outcome even when the backing store remains unavailable.
      let cleanupFailure: SanitizedAgentWorkspaceRuntimeError | null = null;
      try {
        if (runtime === 'open-design' && agentWorkspaceSessionRuntime) {
          await agentWorkspaceSessionRuntime.stop(session.id, 'final_state_persist_failed');
          if (
            typeof agentWorkspaceSessionRuntime.has === 'function'
            && agentWorkspaceSessionRuntime.has(session.id)
          ) {
            throw new AgentWorkspaceRuntimeError(
              'workspace_cleanup_incomplete',
              'OpenDesign runtime remained allocated after final state persistence failed',
              true,
            );
          }
        }
      } catch (cleanupError) {
        const sanitizedCleanupFailure = sanitizeAgentWorkspaceRuntimeError(cleanupError, [
          modelApiKey,
          workspaceTransfer?.transferToken,
        ]);
        cleanupFailure = { ...sanitizedCleanupFailure, retryable: true };
      }
      const finalPersistFailure: SanitizedAgentWorkspaceRuntimeError = cleanupFailure ?? {
        code: 'agent_session_final_persist_failed',
        message: 'agent session runtime was cleaned because its durable final state could not be persisted',
        retryable: true,
        details: {
          persistenceError: persistError instanceof Error ? persistError.name : 'unknown',
        },
      };
      session.status = 'failed';
      session.resourceCleanupPending = cleanupFailure !== null;
      session.creationFailure = finalPersistFailure;
      session.updatedAt = new Date().toISOString();
      cdsAgentSessionSecrets.delete(session.id);
      pushCdsAgentEvent(session, 'error', finalPersistFailure);
      session.logs.push(`[${session.updatedAt}] final session persistence failed; runtime cleanup pending=${session.resourceCleanupPending}`);
      try {
        persistAgentSession(session);
        recordAgentRequestHistory(session);
        await deps.stateService.flush();
      } catch { /* in-memory failed outcome remains authoritative for same-process replay */ }
      await respondCreation(503, {
        item: toCdsAgentSessionView(session),
        error: finalPersistFailure,
      });
      return;
    }
    if (creationWasCancelled()) {
      await finishCancelledCreation();
      return;
    }
    session.status = 'running';
    pushCdsAgentEvent(session, 'status', {
      status: 'running',
      reason: 'session_created',
      runtime,
      model: session.model,
      modelBaseUrl,
      modelProtocol,
      workspaceRoot,
      gitRepository,
      gitRef,
      runtimeProfileId: session.runtimeProfileId,
      modelCredential: hasModelApiKey ? 'configured' : 'missing',
      resourcePolicy,
      workloadKind,
      isolationMode,
      executionOwner: provider.executionOwner,
      resourcePolicyEnforcedPerSession,
    });
    await respondCreation(201, { item: toCdsAgentSessionView(session) });
    };
    if (runtime === 'open-design') {
      creationAccepted = true;
      res.status(202).json({ item: toCdsAgentSessionView(session), pending: true });
      // HTTP disconnect is not cancellation. Stop owns cancellation and waits for the same
      // creation outcome; the existing startup reaper settles persisted work after a restart.
      void runCreation().catch(async (error) => {
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [modelApiKey, workspaceTransfer?.transferToken]);
        let cleanupFailed = false;
        try {
          await agentWorkspaceSessionRuntime?.stop(session.id, 'background_creation_failed');
        } catch { cleanupFailed = true; }
        session.resourceCleanupPending = cleanupFailed || Boolean(
          typeof agentWorkspaceSessionRuntime?.has === 'function' && agentWorkspaceSessionRuntime.has(session.id),
        );
        await respondCreation(503, { item: toCdsAgentSessionView(session), error: runtimeError });
      });
    } else {
      await runCreation();
    }
  });

  router.get('/projects/:id/agent-sessions', (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.id, pairing, ['instance:read']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const parsedClientRequestId = parseAgentClientRequestId(req.query.clientRequestId);
    if (!parsedClientRequestId.ok) {
      res.status(400).json({ error: parsedClientRequestId.error });
      return;
    }
    const clientRequestId = parsedClientRequestId.value;
    const sessionsById = new Map<string, Record<string, unknown>>();
    for (const reservation of deps.stateService.listAgentSessionReservations()) {
      if (reservation.projectId !== req.params.id) continue;
      if (reservation.principalKey !== auth.principalKey) continue;
      if (clientRequestId && reservation.clientRequestId !== clientRequestId) continue;
      sessionsById.set(reservation.id, reservation.item);
    }
    for (const session of cdsAgentSessions.values()) {
      if (session.projectId !== req.params.id) continue;
      if (session.principalKey !== auth.principalKey) continue;
      if (clientRequestId && session.clientRequestId !== clientRequestId) continue;
      sessionsById.set(session.id, toCdsAgentSessionView(session));
    }
    const sessions = Array.from(sessionsById.values())
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    res.json({ items: sessions });
  });

  router.get('/projects/:projectId/agent-sessions/:sessionId', (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['instance:read']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getOwnedCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    if (!session) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    const project = deps.stateService.getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }
    res.json({ item: toCdsAgentSessionView(session) });
  });

  router.post('/projects/:projectId/agent-sessions/:sessionId/messages', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['deployment:stream']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getOwnedCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    if (!session) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    const project = deps.stateService.getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: { code: 'project_not_found', message: 'project not found' } });
      return;
    }

    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!content) {
      res.status(400).json({ error: { code: 'content_required', message: 'message content is required' } });
      return;
    }
    const parsedClientMessageId = parseAgentClientMessageId(req.body?.clientMessageId);
    if (!parsedClientMessageId.ok) {
      res.status(400).json({ error: parsedClientMessageId.error });
      return;
    }
    const clientMessageId = parsedClientMessageId.value;
    if (clientMessageId) {
      const prior = session.messageRequests.get(clientMessageId);
      if (prior) {
        if (prior.content !== content) {
          res.status(409).json({
            error: {
              code: 'client_message_id_conflict',
              message: 'clientMessageId was already used with different content',
            },
          });
          return;
        }
        res.status(202).json({
          item: toCdsAgentSessionView(session),
          accepted: prior.accepted,
          ...(prior.error ? { error: prior.error } : {}),
          replayed: true,
        });
        return;
      }
    }
    if (session.status === 'creating' || session.status === 'stopped' || session.status === 'failed' || session.status === 'stopping') {
      res.status(409).json({
        error: {
          code: `session_${session.status}`,
          message: `agent session is ${session.status} and cannot accept new messages`,
        },
      });
      return;
    }
    if (session.activeRunId) {
      res.status(409).json({ error: { code: 'session_busy', message: 'agent session already has a running task' } });
      return;
    }

    const now = new Date().toISOString();
    if (clientMessageId) {
      session.messageRequests.set(clientMessageId, { content, accepted: true });
    }
    session.activeClientMessageId = clientMessageId || undefined;
    session.messages.push({ role: 'user', content, createdAt: now, clientMessageId: clientMessageId || undefined });
    pushCdsAgentEvent(session, 'status', { status: 'running', reason: 'message_received' });
    pushCdsAgentEvent(session, 'log', {
      level: 'info',
      message: `message accepted chars=${content.length}`,
      source: session.runtime === 'fake' ? 'fake-runtime' : `${session.runtime}-runtime`,
    });

    if (session.runtime === 'open-design') {
      const secrets = cdsAgentSessionSecrets.get(session.id);
      if (
        !agentWorkspaceSessionRuntime
        || !secrets?.modelApiKey
        || !secrets.transferToken
        || !session.modelBaseUrl
        || session.modelProtocol !== 'openai'
        || !session.model
      ) {
        const unavailable = {
          code: 'open_design_session_contract_missing',
          message: 'OpenDesign session is missing its MAP-owned model or workspace transfer authority',
          runtime: session.runtime,
          retryable: false,
        };
        session.status = 'failed';
        if (clientMessageId) {
          session.messageRequests.set(clientMessageId, { content, accepted: false, error: unavailable });
        }
        pushCdsAgentEvent(session, 'error', unavailable);
        recordAgentRequestHistory(session);
        session.activeClientMessageId = undefined;
        res.status(202).json({ item: toCdsAgentSessionView(session), accepted: false, error: unavailable });
        return;
      }
      const runId = `${session.id}-design-${session.events.length + 1}`;
      const controller = new AbortController();
      session.activeRunId = runId;
      session.activeRunAbortController = controller;
      session.status = 'running';
      void agentWorkspaceSessionRuntime.execute(
        session.id,
        content,
        {
          baseUrl: session.modelBaseUrl,
          protocol: 'openai',
          apiKey: secrets.modelApiKey,
          model: session.model,
        },
        secrets.transferToken,
        controller.signal,
        (stage, detail) => {
          if (session.status === 'stopped' || session.status === 'stopping') return;
          const { status: runtimeStatus, ...stageDetail } = detail || {};
          pushCdsAgentEvent(session, 'status', {
            ...stageDetail,
            status: 'running',
            reason: stage,
            ...(typeof runtimeStatus === 'string' ? { runtimeStatus } : {}),
          });
          pushCdsAgentEvent(session, 'text_delta', { text: designStageSummary(stage, detail) });
        },
      ).then((result) => {
        if (session.status === 'stopped' || session.status === 'stopping' || session.activeRunId !== runId) return;
        session.status = 'idle';
        session.messages.push({
          role: 'assistant',
          content: `Design artifact committed as ${result.artifactRef}`,
          createdAt: new Date().toISOString(),
        });
        pushCdsAgentEvent(session, 'done', {
          artifactRef: result.artifactRef,
          resultSha256: result.resultSha256,
          files: result.files,
          openDesignRunId: result.openDesignRunId,
        });
        recordAgentRequestHistory(session);
      }).catch(async (error) => {
        if (
          session.status === 'stopped'
          || session.status === 'stopping'
          || session.activeRunId !== runId
        ) return;
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [
          secrets.modelApiKey,
          secrets.transferToken,
        ]);
        const runtimeMessagePreview = runtimeError.message.slice(0, 2048);
        session.status = 'stopping';
        session.resourceCleanupPending = true;
        pushCdsAgentEvent(session, 'error', runtimeError);
        pushCdsAgentEvent(session, 'log', {
          level: 'warn',
          message: runtimeError.message,
          source: 'open-design-runtime',
        });
        session.logs.push(`[${new Date().toISOString()}] OpenDesign workspace execution failed code=${runtimeError.code} message=${runtimeMessagePreview}`);
        deps.serverEventLogStore?.record({
          category: 'container',
          severity: 'error',
          source: 'agent-workspace-session-runtime',
          action: 'agent-workspace-session.execute.failed',
          message: 'OpenDesign workspace execution failed',
          projectId: session.projectId,
          status: 'failed',
          error: {
            code: runtimeError.code,
            message: 'OpenDesign workspace execution failed',
          },
          details: {
            ...(runtimeError.details || {}),
            sessionId: session.id,
            runtime: session.runtime,
            code: runtimeError.code,
            retryable: runtimeError.retryable,
            runtimeMessagePreview,
          },
        });
        try {
          await agentWorkspaceSessionRuntime.stop(session.id, 'execution_failed');
          if (session.activeRunId !== runId) return;
          if (
            typeof agentWorkspaceSessionRuntime.has === 'function'
            && agentWorkspaceSessionRuntime.has(session.id)
          ) {
            throw new AgentWorkspaceRuntimeError(
              'workspace_cleanup_incomplete',
              'OpenDesign session cleanup returned before all runtime resources were released',
              true,
            );
          }
          session.resourceCleanupPending = false;
          session.status = 'failed';
          session.updatedAt = new Date().toISOString();
          cdsAgentSessionSecrets.delete(session.id);
          pushCdsAgentEvent(session, 'status', {
            status: 'failed',
            reason: 'execution_failed_resources_cleaned',
          });
          session.logs.push(`[${session.updatedAt}] OpenDesign session resources cleaned after execution failure`);
        } catch (cleanupError) {
          if (session.activeRunId !== runId) return;
          const sanitizedCleanupError = sanitizeAgentWorkspaceRuntimeError(cleanupError, [
            secrets.modelApiKey,
            secrets.transferToken,
          ]);
          session.status = 'failed';
          session.updatedAt = new Date().toISOString();
          cdsAgentSessionSecrets.delete(session.id);
          pushCdsAgentEvent(session, 'error', sanitizedCleanupError);
          pushCdsAgentEvent(session, 'log', {
            level: 'error',
            message: sanitizedCleanupError.message,
            source: 'agent-workspace-session-runtime',
          });
          session.logs.push(`[${session.updatedAt}] OpenDesign resource cleanup failed code=${sanitizedCleanupError.code} message=${sanitizedCleanupError.message.slice(0, 2048)}`);
          deps.serverEventLogStore?.record({
            category: 'container',
            severity: 'error',
            source: 'agent-workspace-session-runtime',
            action: 'agent-workspace-session.cleanup.failed',
            message: 'OpenDesign workspace cleanup failed after execution failure',
            projectId: session.projectId,
            status: 'failed',
            error: {
              code: sanitizedCleanupError.code,
              message: 'OpenDesign workspace cleanup failed after execution failure',
            },
            details: {
              ...(sanitizedCleanupError.details || {}),
              sessionId: session.id,
              runtime: session.runtime,
              code: sanitizedCleanupError.code,
              retryable: sanitizedCleanupError.retryable,
            },
          });
        }
        recordAgentRequestHistory(session);
      }).finally(() => {
        if (session.activeRunId === runId) {
          session.activeRunId = undefined;
          session.activeRunAbortController = undefined;
          session.activeClientMessageId = undefined;
        }
      });
      res.status(202).json({
        item: toCdsAgentSessionView(session),
        accepted: true,
        runtimeOwnedBy: 'cds-agent-workspace-session',
      });
      return;
    }

    if (session.runtime === 'claude-sdk') {
      const transport = resolveCdsManagedRuntimeTransport(deps.stateService, project, session.runtime);
      if (transport) {
        session.status = 'running';
        startCdsManagedOfficialSdkTransport(session, content, transport, () => recordAgentRequestHistory(session));
        session.updatedAt = new Date().toISOString();
        res.status(202).json({
          item: toCdsAgentSessionView(session),
          accepted: true,
          runtimeOwnedBy: 'cds-managed-runtime',
          transport: toCdsManagedRuntimeTransportView(transport),
        });
        return;
      }

      const unavailable = buildCdsManagedRuntimeUnavailable(session);
      if (clientMessageId) {
        session.messageRequests.set(clientMessageId, { content, accepted: false, error: unavailable });
      }
      session.status = 'failed';
      session.updatedAt = new Date().toISOString();
      pushCdsAgentEvent(session, 'error', unavailable);
      pushCdsAgentEvent(session, 'log', {
        level: 'warn',
        message: unavailable.message,
        source: `${session.runtime}-runtime`,
      });
      session.logs.push(`[${session.updatedAt}] runtime unavailable runtime=${session.runtime} owner=cds-managed-runtime reason=${unavailable.code}`);
      recordAgentRequestHistory(session);
      session.activeClientMessageId = undefined;
      res.status(202).json({
        item: toCdsAgentSessionView(session),
        accepted: false,
        runtimeOwnedBy: 'cds-managed-runtime',
        error: unavailable,
      });
      return;
    }
    if (session.runtime !== 'fake') {
      const unavailable = {
        code: 'runtime_not_implemented',
        message: `${session.runtime} runtime is not wired to a CDS-managed transport yet`,
        runtime: session.runtime,
        runtimeProfileId: session.runtimeProfileId,
        retryable: false,
      };
      if (clientMessageId) {
        session.messageRequests.set(clientMessageId, { content, accepted: false, error: unavailable });
      }
      session.status = 'failed';
      session.updatedAt = new Date().toISOString();
      pushCdsAgentEvent(session, 'error', unavailable);
      pushCdsAgentEvent(session, 'log', {
        level: 'warn',
        message: unavailable.message,
        source: `${session.runtime}-runtime`,
      });
      recordAgentRequestHistory(session);
      session.activeClientMessageId = undefined;
      res.status(202).json({
        item: toCdsAgentSessionView(session),
        accepted: false,
        runtimeOwnedBy: 'unavailable',
        error: unavailable,
      });
      return;
    }

    const approvalId = `approval-${session.events.length + 1}`;
    const needsApproval = session.toolPolicy === 'confirm-dangerous';
    pushCdsAgentEvent(session, 'tool_call', {
      approvalId,
      toolName: needsApproval ? 'shell.inspect' : 'fake_runtime.inspect',
      status: needsApproval ? 'waiting' : 'auto_allowed',
      riskLevel: needsApproval ? 'dangerous' : 'readonly',
      input: {
        promptLength: content.length,
        commandPreview: needsApproval ? 'inspect prompt in isolated fake runtime' : undefined,
      },
    });
    if (!needsApproval) {
      pushCdsAgentEvent(session, 'tool_result', {
        approvalId,
        toolName: 'fake_runtime.inspect',
        status: 'completed',
        content: 'fake runtime inspected the prompt',
      });
    }

    const answer = `Fake runtime received: ${content}`;
    for (const part of splitText(answer)) {
      pushCdsAgentEvent(session, 'text_delta', { text: part });
    }
    pushCdsAgentEvent(session, 'done', { finalText: answer });
    session.messages.push({ role: 'assistant', content: answer, createdAt: new Date().toISOString() });
    session.logs.push(`[${new Date().toISOString()}] message processed chars=${content.length}`);
    session.updatedAt = new Date().toISOString();
    if (session.status === 'running') session.status = 'idle';
    recordAgentRequestHistory(session);
    session.activeClientMessageId = undefined;
    res.status(202).json({ item: toCdsAgentSessionView(session), accepted: true });
  });

  router.get('/projects/:projectId/agent-sessions/:sessionId/stream', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['deployment:stream']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getObservableCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    if (!session) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    const requestedAfterSeq = Number(req.query.afterSeq || 0);
    let afterSeq = Number.isSafeInteger(requestedAfterSeq) && requestedAfterSeq >= 0
      ? requestedAfterSeq
      : 0;
    const follow = req.query.follow === 'true' || req.query.follow === '1';
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let disconnected = false;
    res.once('close', () => {
      disconnected = true;
      wakeCdsAgentStreamWaiters(session.id);
    });

    // 先按 afterSeq 回放，再保持连接等待本轮异步运行产生的新事件。OpenDesign 的
    // /messages 会在 202 后继续执行；旧实现只抓一次数组快照，导致稍后到达的 done/error
    // 永远无法进入 MAP，最终由上层在 15 分钟后误判超时。
    while (!disconnected) {
      const events = session.events.filter((event) => event.seq > afterSeq);
      for (const event of events) {
        if (disconnected || res.writableEnded) break;
        res.write(`id: ${event.seq}\n`);
        res.write(`event: ${event.type}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        afterSeq = event.seq;
      }

      if (disconnected || !follow || isCdsAgentStreamTerminal(session)) break;

      const eventArrived = await waitForCdsAgentEvent(session, afterSeq, 15_000);
      if (!eventArrived && !disconnected && !res.writableEnded) {
        res.write('event: keepalive\n');
        res.write(`data: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
      }
    }

    if (!disconnected && !res.writableEnded) res.end();
  });

  router.post('/projects/:projectId/agent-sessions/:sessionId/tool-approvals/:approvalId', (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['deployment:stream']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getOwnedCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    if (!session) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    const decision = req.body?.decision === 'deny' ? 'denied' : 'allowed';
    pushCdsAgentEvent(session, 'tool_result', {
      approvalId: req.params.approvalId,
      status: decision,
    });
    res.json({ ok: true, decision });
  });

  router.post('/projects/:projectId/agent-sessions/:sessionId/stop', async (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['shared-service:deploy']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getOwnedCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    let persistedReservation = session
      ? undefined
      : deps.stateService.listAgentSessionReservations().find((reservation) => (
          reservation.id === req.params.sessionId
          && reservation.projectId === req.params.projectId
          && reservation.principalKey === auth.principalKey
        ));
    if (!session && !persistedReservation) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    if (!session && persistedReservation) {
      try {
        await agentSessionRecoveryPromise;
      } catch {
        res.status(503).json({
          item: persistedReservation.item,
          error: {
            code: 'agent_session_recovery_persist_failed',
            message: 'agent session recovery state could not be persisted',
            retryable: true,
          },
        });
        return;
      }
      persistedReservation = deps.stateService.listAgentSessionReservations().find((reservation) => (
        reservation.id === req.params.sessionId
        && reservation.projectId === req.params.projectId
        && reservation.principalKey === auth.principalKey
      ));
      if (!persistedReservation) {
        res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
        return;
      }
      const persistedItem = persistedReservation.item;
      // resourceCleanupPending 这里**不能**提前返回。启动恢复一个进程只跑一次
      // （agentSessionRecoveryPromise 在路由构造时创建），它若因为 Docker 还没就绪这类
      // 瞬时原因 bootstrap 失败，就会把所有 OpenDesign 预约持久化成 pending；此处一旦
      // 提前返回，之后每次 stop 都到不了下面真正的 agentWorkspaceSessionRuntime.stop，
      // 而恢复又永远不会重跑——响应写着 retryable，重试却可证明是空转，容器一直占着容量，
      // 只有重启 CDS 才解得开。所以这条路径直接落到下面的真实清理尝试：
      // 成功就把 pending 清掉并回 200，仍然失败才回 503（那时候它才是一句真话）。
      // stop() 走 docker 不依赖 bootstrap 状态，因此 Docker 恢复后这条重试是真能成功的。
      //
      // 幂等回放必须排除 pending：pending 意味着资源没被证明清干净，
      // 这时回 200 idempotentReplay 等于拿一条谎言把孤儿容器盖过去。
      if (persistedItem.status === 'stopped' && persistedItem.resourceCleanupPending !== true) {
        res.json({ item: persistedItem, idempotentReplay: true });
        return;
      }
      const updatedAt = new Date().toISOString();
      try {
        if (persistedItem.runtime === 'open-design') {
          if (!agentWorkspaceSessionRuntime) {
            throw new AgentWorkspaceRuntimeError(
              'workspace_cleanup_unavailable',
              'OpenDesign cleanup runtime is unavailable; retry stop after runtime recovery',
              true,
            );
          }
          await agentWorkspaceSessionRuntime.stop(req.params.sessionId, 'persisted_session_stop_requested');
          if (
            typeof agentWorkspaceSessionRuntime.has === 'function'
            && agentWorkspaceSessionRuntime.has(req.params.sessionId)
          ) {
            throw new AgentWorkspaceRuntimeError(
              'workspace_cleanup_incomplete',
              'OpenDesign persisted session resources are still present',
              true,
            );
          }
        }
        const stoppedItem = {
          ...persistedItem,
          status: 'stopped',
          updatedAt,
          stoppedAt: updatedAt,
          resourceCleanupPending: false,
        };
        deps.stateService.upsertAgentSessionReservation({
          ...persistedReservation,
          routerInstanceId: agentSessionRouterInstanceId,
          updatedAt,
          item: stoppedItem,
        });
        await deps.stateService.flush();
        res.json({ item: stoppedItem, recovered: true });
      } catch (error) {
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, []);
        const retryableError = { ...runtimeError, retryable: true };
        const failedItem = {
          ...persistedItem,
          status: 'failed',
          updatedAt,
          resourceCleanupPending: true,
          recoveryError: retryableError,
        };
        deps.stateService.upsertAgentSessionReservation({
          ...persistedReservation,
          routerInstanceId: agentSessionRouterInstanceId,
          updatedAt,
          item: failedItem,
        });
        await deps.stateService.flush().catch(() => undefined);
        res.status(503).json({ item: failedItem, error: retryableError, recovered: true });
      }
      return;
    }
    const liveSession = session!;
    const creationOutcome = cdsAgentSessionCreations.get(liveSession.id);
    liveSession.status = 'stopping';
    liveSession.updatedAt = new Date().toISOString();
    liveSession.activeRunAbortController?.abort();
    liveSession.activeRunAbortController = undefined;
    liveSession.activeRunId = undefined;
    pushCdsAgentEvent(liveSession, 'status', { status: 'stopping', reason: 'session_stop_requested' });
    liveSession.logs.push(`[${liveSession.updatedAt}] session stopping`);
    persistAgentSession(liveSession);
    try {
      await deps.stateService.flush();
    } catch {
      res.status(503).json({
        item: toCdsAgentSessionView(liveSession),
        error: {
          code: 'agent_session_stop_reservation_persist_failed',
          message: 'agent session stop intent could not be persisted',
          retryable: true,
        },
      });
      return;
    }
    if (liveSession.runtime === 'open-design' && agentWorkspaceSessionRuntime) {
      try {
        let lastCleanupError: unknown;
        for (const retryDelayMs of AGENT_WORKSPACE_STOP_RETRY_DELAYS_MS) {
          if (retryDelayMs > 0) await delay(retryDelayMs);
          try {
            await agentWorkspaceSessionRuntime.stop(liveSession.id, 'session_stop_requested');
            if (
              typeof agentWorkspaceSessionRuntime.has === 'function'
              && agentWorkspaceSessionRuntime.has(liveSession.id)
            ) {
              throw new AgentWorkspaceRuntimeError(
                'workspace_cleanup_incomplete',
                'OpenDesign session cleanup returned before all runtime resources were released',
                true,
              );
            }
            lastCleanupError = undefined;
            break;
          } catch (error) {
            lastCleanupError = error;
            const retryableError = sanitizeAgentWorkspaceRuntimeError(error, [
              cdsAgentSessionSecrets.get(liveSession.id)?.modelApiKey,
              cdsAgentSessionSecrets.get(liveSession.id)?.transferToken,
            ]);
            if (
              retryableError.retryable !== true
              || typeof agentWorkspaceSessionRuntime.has !== 'function'
              || !agentWorkspaceSessionRuntime.has(liveSession.id)
            ) break;
          }
        }
        if (lastCleanupError) throw lastCleanupError;
        if (creationOutcome) await creationOutcome;
        liveSession.resourceCleanupPending = false;
      } catch (error) {
        const secrets = cdsAgentSessionSecrets.get(liveSession.id);
        const runtimeError = sanitizeAgentWorkspaceRuntimeError(error, [
          secrets?.modelApiKey,
          secrets?.transferToken,
        ]);
        liveSession.status = 'failed';
        liveSession.resourceCleanupPending = true;
        liveSession.updatedAt = new Date().toISOString();
        cdsAgentSessionSecrets.delete(liveSession.id);
        pushCdsAgentEvent(liveSession, 'error', runtimeError);
        recordAgentRequestHistory(liveSession);
        await deps.stateService.flush().catch(() => undefined);
        res.status(runtimeError.retryable ? 503 : 502).json({ item: toCdsAgentSessionView(liveSession), error: runtimeError });
        return;
      }
    } else if (creationOutcome) {
      await creationOutcome;
    }
    liveSession.status = 'stopped';
    liveSession.updatedAt = new Date().toISOString();
    liveSession.stoppedAt = liveSession.updatedAt;
    cdsAgentSessionSecrets.delete(liveSession.id);
    pushCdsAgentEvent(liveSession, 'status', { status: 'stopped', reason: 'session_stopped' });
    pushCdsAgentEvent(liveSession, 'log', {
      level: 'info',
      message: 'session stopped',
      source: liveSession.runtime === 'fake' ? 'fake-runtime' : `${liveSession.runtime}-runtime`,
    });
    liveSession.logs.push(`[${liveSession.updatedAt}] session stopped`);
    recordAgentRequestHistory(liveSession);
    try {
      await deps.stateService.flush();
    } catch {
      liveSession.status = 'failed';
      liveSession.resourceCleanupPending = true;
      liveSession.updatedAt = new Date().toISOString();
      persistAgentSession(liveSession);
      res.status(503).json({
        item: toCdsAgentSessionView(liveSession),
        error: {
          code: 'agent_session_stop_persist_failed',
          message: 'runtime cleanup completed but stopped state could not be persisted',
          retryable: true,
        },
      });
      return;
    }
    res.json({ item: toCdsAgentSessionView(liveSession) });
  });

  // ── Agent 请求观测台（2026-06-11 用户信任诉求）──────────────────
  // 聚合列表：live 会话（内存 Map）+ 持久历史合并，newest-first，
  // 支持 user/app/q/status 筛选。详情走既有 per-session /stream（收发全文都在事件里）。
  router.get('/projects/:id/agent-requests', (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.id, pairing, ['instance:read']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '100'), 10) || 100, 1), 300);
    const fUser = typeof req.query.user === 'string' ? req.query.user.trim().toLowerCase() : '';
    const fApp = typeof req.query.app === 'string' ? req.query.app.trim().toLowerCase() : '';
    const fQ = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const fStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const isAdminPrincipal = isAgentAdminPrincipal(auth.principalKey);

    const liveSummaries = Array.from(cdsAgentSessions.values())
      .filter(sess => (
        sess.projectId === req.params.id
        && (isAdminPrincipal || sess.principalKey === auth.principalKey)
      ))
      .map(toAgentRequestSummary);
    const liveIds = new Set(liveSummaries.map(x => x.sessionId as string));
    const history = deps.stateService.listAgentRequests()
      .filter(r => (
        r.projectId === req.params.id
        && !liveIds.has(r.sessionId)
        && (isAdminPrincipal || r.principalKey === auth.principalKey)
      ))
      .map(({ principalKey: _principalKey, ...r }) => ({ ...r, live: false } as Record<string, unknown>));

    const match = (item: Record<string, unknown>): boolean => {
      const sv = (k: string) => String(item[k] ?? '').toLowerCase();
      if (fUser && !sv('clientUser').includes(fUser)) return false;
      if (fApp && !sv('clientApp').includes(fApp)) return false;
      if (fStatus && sv('status') !== fStatus) return false;
      if (fQ) {
        const hay = [sv('title'), sv('model'), sv('requestPreview'), sv('responsePreview'), sv('sessionId')].join(' ');
        if (!hay.includes(fQ)) return false;
      }
      return true;
    };

    const items = [...liveSummaries, ...history]
      .filter(match)
      .sort((a, b) => Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt)))
      .slice(0, limit);
    // 筛选项字典（下拉用）：当前可见的 user/app 去重
    const all = [...liveSummaries, ...history];
    const users = Array.from(new Set(all.map(x => x.clientUser).filter(Boolean))) as string[];
    const apps = Array.from(new Set(all.map(x => x.clientApp).filter(Boolean))) as string[];
    const origin = pairedMapOrigin(req, req.params.id);
    const version = origin ? workspaceVersions?.view(req.params.id, origin) : undefined;
    const workspaceVersion = version ? {
      ...version,
      canUpdate: version.canUpdate && isHumanSystemOwner(req) && !deps.stateService.getProject(req.params.id)?.mirror,
      drainingCount: [...cdsAgentSessions.values()].filter(session =>
        session.routerInstanceId === agentSessionRouterInstanceId
        && session.projectId === req.params.id
        && session.workspaceOrigin === origin
        && session.runtimeImage && session.runtimeImage !== version.activeImage
        && (session.resourceCleanupPending || (session.status !== 'stopped' && session.status !== 'failed')),
      ).length,
    } : null;
    res.json({ items, users, apps, liveCount: liveSummaries.length, historyCount: history.length, workspaceVersion });
  });

  router.get('/projects/:projectId/agent-sessions/:sessionId/logs', (req, res) => {
    const auth = authenticateProjectRequest(req as any, req.params.projectId, pairing, ['instance:read']);
    if (!auth.ok) {
      res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      return;
    }
    const session = getOwnedCdsAgentSession(req.params.projectId, req.params.sessionId, auth.principalKey);
    if (!session) {
      res.status(404).json({ error: { code: 'session_not_found', message: 'agent session not found' } });
      return;
    }
    res.json({ logs: session.logs.join('\n'), item: toCdsAgentSessionView(session) });
  });

  return router;
}

// ── 工具 ──────────────────────────────────────────

export function resolvePreviewRootDomain(): string {
  const direct = process.env.CDS_PREVIEW_DOMAIN
    || process.env.PREVIEW_DOMAIN
    || process.env.CDS_MAIN_DOMAIN
    || process.env.MAIN_DOMAIN
    || process.env.CDS_DASHBOARD_DOMAIN
    || process.env.DASHBOARD_DOMAIN;
  if (direct?.trim()) return direct.trim();
  const roots = (process.env.CDS_ROOT_DOMAINS || process.env.ROOT_DOMAINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return roots[0] || '';
}

export function shouldIncludeBranchServicesInInstanceDiscovery(
  project: Pick<Project, 'kind'> | null | undefined,
): boolean {
  // Source-mode shared-service projects, such as the CDS-managed runtime pool,
  // run as normal branch services rather than ServiceDeployment records. Keep
  // regular git/manual projects out of this path so MAP does not mistake
  // business branch services for CDS-managed Agent runtime capacity.
  return project?.kind === 'shared-service';
}

export function isRuntimeBranchService(profileId: string, profileName?: string, containerName?: string): boolean {
  const text = [profileId, profileName, containerName].filter(Boolean).join(' ').toLowerCase();
  if (!text.trim()) return false;
  if (/\b(admin|web|frontend|ui|dashboard)\b/.test(text.replace(/[-_]/g, ' '))) return false;
  return /\b(api|sidecar|runtime|worker|agent)\b/.test(text.replace(/[-_]/g, ' '));
}

interface ProjectRuntimeDiscovery {
  projectKind: string;
  deploymentCount: number;
  runningDeploymentCount: number;
  disabledHostDeploymentCount: number;
  branchCount: number;
  runningBranchCount: number;
  runningBranchServiceCount: number;
  runtimeBranchServiceCount: number;
  skippedBranchServiceCount: number;
  previewRootConfigured: boolean;
}

interface ProjectRuntimeInstancesResponse {
  instances: Array<Record<string, unknown>>;
  discovery: ProjectRuntimeDiscovery;
  capacity: Record<string, unknown>;
}

const CDS_MANAGED_RUNTIME_PROFILE_ID_PREFIX = 'claude-agent-sdk-runtime';
const CDS_MANAGED_RUNTIME_BRANCH_NAME = 'cds-managed-runtime';
const CDS_MANAGED_RUNTIME_CONTAINER_NAME_PREFIX = 'cds-claude-agent-sdk-runtime';

interface CdsManagedRuntimeReconcileOptions {
  apply: boolean;
  liveApply: boolean;
  force?: boolean;
  hostPort?: number;
  now: string;
  containerService?: Pick<ContainerService, 'runService' | 'waitForReadiness' | 'inspectOwnedRuntime' | 'connectReplacementPeer' | 'removeOwnedRuntime' | 'cleanupUnusedReplacementNetworks' | 'getLogs' | 'getEnv'>;
  portStart?: number;
}

function collectProjectRuntimeInstances(
  stateService: StateService,
  service: RemoteHostService,
  project: Project,
): ProjectRuntimeInstancesResponse {
  const latest = stateService.getLatestDeploymentsByProject(project.id);
  const instances: Array<Record<string, unknown>> = [];
  const discovery: ProjectRuntimeDiscovery = {
    projectKind: project.kind || 'unknown',
    deploymentCount: latest.length,
    runningDeploymentCount: 0,
    disabledHostDeploymentCount: 0,
    branchCount: 0,
    runningBranchCount: 0,
    runningBranchServiceCount: 0,
    runtimeBranchServiceCount: 0,
    skippedBranchServiceCount: 0,
    previewRootConfigured: false,
  };

  for (const dep of latest) {
    if (dep.status !== 'running') continue;
    discovery.runningDeploymentCount += 1;
    const host = service.getRaw(dep.hostId);
    if (!host || !host.isEnabled) {
      discovery.disabledHostDeploymentCount += 1;
      continue;
    }
    instances.push({
      deploymentId: dep.id,
      serviceKind: 'operator-fallback-deployment',
      capacityRole: 'operator-fallback',
      host: host.host,
      port: extractPortFromLogs(dep) ?? 7400,
      healthy: dep.containerHealthOk !== false,
      version: dep.releaseTag,
      deployedAt: dep.startedAt,
      tags: host.tags,
      hostName: host.name,
      hostId: host.id,
    });
  }

  if (shouldIncludeBranchServicesInInstanceDiscovery(project)) {
    const previewRoot = resolvePreviewRootDomain();
    discovery.previewRootConfigured = Boolean(previewRoot);
    const branches = stateService.getBranchesForProject(project.id);
    discovery.branchCount = branches.length;
    for (const branch of branches) {
      if (branch.status !== 'running') continue;
      discovery.runningBranchCount += 1;
      for (const serviceState of Object.values(branch.services || {})) {
        if (serviceState.status !== 'running') continue;
        discovery.runningBranchServiceCount += 1;
        const profile = stateService.getBuildProfile(serviceState.profileId);
        if (!isRuntimeBranchService(serviceState.profileId, profile?.name, serviceState.containerName)) {
          discovery.skippedBranchServiceCount += 1;
          continue;
        }
        discovery.runtimeBranchServiceCount += 1;
        const preview = buildPreviewUrlForProject(previewRoot, branch.branch, project, project.id);
        const previewSlug = preview.previewSlug;
        const baseUrl = preview.url || undefined;
        const officialSdkRuntime = isOfficialSdkRuntimeService('claude-sdk', serviceState, profile);
        instances.push({
          deploymentId: `branch:${branch.id}:${serviceState.profileId}`,
          profileId: serviceState.profileId,
          branchId: branch.id,
          branch: branch.branch,
          serviceKind: 'branch-service',
          capacityRole: officialSdkRuntime ? 'product-runtime' : 'runtime-service',
          runtimeOwnedBy: 'cds-managed-runtime',
          runtimeAdapter: officialSdkRuntime ? 'claude-agent-sdk' : 'unknown',
          loopOwner: officialSdkRuntime ? 'claude-agent-sdk' : 'unknown',
          projectKind: project.kind,
          host: serviceState.containerName,
          port: serviceState.hostPort,
          baseUrl,
          healthy: true,
          version: branch.githubCommitSha,
          deployedAt: branch.lastDeployAt || branch.createdAt,
          tags: ['system', 'default', 'cds-sidecar', `profile:${serviceState.profileId}`, `branch:${branch.branch}`],
          hostName: profile?.name || serviceState.profileId,
          hostId: branch.id,
        });
      }
    }
  }

  return {
    instances,
    discovery,
    capacity: buildCdsManagedRuntimeCapacity(project, instances, discovery, service.list()),
  };
}

async function reconcileCdsManagedRuntimeCapacity(
  stateService: StateService,
  service: RemoteHostService,
  project: Project,
  options: CdsManagedRuntimeReconcileOptions,
): Promise<Record<string, unknown>> {
  const before = collectProjectRuntimeInstances(stateService, service, project);
  const alreadyAvailable = before.capacity.status === 'available';
  const shouldSkipApply = alreadyAvailable && !options.force;
  const planned = planCdsManagedRuntimeCapacity(stateService, project, {
    hostPort: options.hostPort,
    liveApply: options.liveApply,
    alreadyAvailable: shouldSkipApply,
  });

  if (!options.apply || shouldSkipApply) {
    return {
      requirement: 'CDS_MANAGED_RUNTIME_CAPACITY',
      applied: false,
      status: shouldSkipApply ? 'available' : 'planned',
      runtimeOwnedBy: 'cds-managed-runtime',
      loopOwner: 'claude-agent-sdk',
      productPathOnly: true,
      fallbackScope: 'operator-debug-only',
      plan: planned,
      capacity: before.capacity,
      nextAction: shouldSkipApply
        ? 'CDS-managed official SDK runtime capacity already exists; continue with R1/S1/S2/S3.'
        : 'Apply this CDS-managed runtime reconcile plan with liveApply=true to start the CDS-managed container; do not ask product users for SSH/env/image.',
    };
  }

  const profileId = buildCdsManagedRuntimeProfileId(project.id);
  const containerName = buildCdsManagedRuntimeContainerName(project.id);
  const profile = buildCdsManagedRuntimeProfile(project.id);
  const worktreePath = resolveCdsManagedRuntimeWorktreePath();
  const existingProfile = stateService.getBuildProfile(profileId);
  let profileChange: 'created' | 'updated' | 'unchanged' = 'created';
  if (existingProfile) {
    if (existingProfile.projectId !== project.id) {
      throw new Error(`runtime profile ${profileId} belongs to project ${existingProfile.projectId}`);
    }
    stateService.updateBuildProfile(profileId, profile);
    profileChange = 'updated';
  } else {
    stateService.addBuildProfile(profile);
  }

  const branch = stateService.findBranchByProjectAndName(project.id, CDS_MANAGED_RUNTIME_BRANCH_NAME);
  const existingService = branch?.services?.[profileId];
  if (options.liveApply && existingService) preserveServingRuntime(existingService);
  const hostPort = options.hostPort
    || existingService?.hostPort
    || (options.liveApply && options.portStart ? stateService.allocatePort(options.portStart) : 0);
  const hostPortReady = !options.liveApply && hostPort ? await probeCdsManagedRuntimeHostPort(hostPort) : false;
  const initialServiceStatus = hostPortReady ? 'running' : 'starting';
  const initialBranchStatus = existingService?.servingRuntime && options.liveApply ? 'building' : hostPortReady ? 'running' : 'idle';
  const serviceState: ServiceState = {
    ...existingService,
    profileId,
    containerName,
    hostPort,
    status: initialServiceStatus,
  };
  let branchChange: 'created' | 'updated' = 'created';
  let serviceChange: 'created' | 'updated' = 'created';
  const managedBranch = await worktreePathActivity.withClaim([worktreePath, ...(branch?.worktreePath ? [branch.worktreePath] : [])], async () => {
    if (branch) {
      branch.services = branch.services || {};
      serviceChange = branch.services[profileId] ? 'updated' : 'created';
      branch.services[profileId] = serviceState;
      branch.status = initialBranchStatus;
      stateService.setBranchWorktreePath(branch.id, worktreePath);
      branch.lastAccessedAt = options.now;
      branch.lastDeployAt = options.now;
      branchChange = 'updated';
      return branch;
    } else {
      const managedBranch: BranchEntry = {
        id: `${slugifyRuntimeSegment(project.id)}-${CDS_MANAGED_RUNTIME_BRANCH_NAME}`,
        projectId: project.id,
        branch: CDS_MANAGED_RUNTIME_BRANCH_NAME,
        worktreePath,
        status: initialBranchStatus,
        services: {
          [profileId]: serviceState,
        },
        createdAt: options.now,
        lastAccessedAt: options.now,
        lastDeployAt: options.now,
        githubCommitSha: 'cds-managed-runtime',
      };
      stateService.addBranch(managedBranch);
      return managedBranch;
    }
  });
  stateService.save();

  let liveApply: Record<string, unknown> = {
    requested: options.liveApply,
    attempted: false,
    status: options.liveApply ? 'not_started' : 'not_requested',
  };
  if (options.liveApply) {
    liveApply = await startCdsManagedRuntimeContainer(
      stateService,
      project,
      managedBranch,
      profile,
      serviceState,
      options,
    );
  }

  const after = collectProjectRuntimeInstances(stateService, service, project);
  return {
    requirement: 'CDS_MANAGED_RUNTIME_CAPACITY',
    applied: true,
    status: after.capacity.status === 'available' ? 'available' : 'starting',
    runtimeOwnedBy: 'cds-managed-runtime',
    loopOwner: 'claude-agent-sdk',
    productPathOnly: true,
    fallbackScope: 'operator-debug-only',
    changes: {
      profile: profileChange,
      branch: branchChange,
      service: serviceChange,
    },
    profileId,
    branch: CDS_MANAGED_RUNTIME_BRANCH_NAME,
    containerName,
    liveApply,
    capacity: after.capacity,
    nextAction: after.capacity.status === 'available'
      ? 'CDS-managed official SDK runtime capacity is available; continue with R1/S1/S2/S3.'
      : 'CDS accepted the managed runtime profile and branch-service record, but live capacity is not available yet; inspect liveApply status and continue CDS container start without SSH/env/image handoff.',
  };
}

function planCdsManagedRuntimeCapacity(
  stateService: StateService,
  project: Project,
  options: { hostPort?: number; liveApply: boolean; alreadyAvailable: boolean },
): Array<Record<string, unknown>> {
  if (options.alreadyAvailable) {
    return [{ step: 'verify-capacity', state: 'already_available' }];
  }
  const profileId = buildCdsManagedRuntimeProfileId(project.id);
  const profile = stateService.getBuildProfile(profileId);
  const branch = stateService.findBranchByProjectAndName(project.id, CDS_MANAGED_RUNTIME_BRANCH_NAME);
  const liveApplyState = options.liveApply ? 'start_container' : 'not_requested';
  return [
    {
      step: 'ensure-build-profile',
      profileId,
      state: profile ? 'update_existing' : 'create',
      runtimeOwnedBy: 'cds-managed-runtime',
      loopOwner: 'claude-agent-sdk',
    },
    {
      step: 'ensure-branch-service',
      branch: CDS_MANAGED_RUNTIME_BRANCH_NAME,
      state: branch ? 'update_existing' : 'create',
      targetServiceStatus: options.hostPort && !options.liveApply ? 'running' : 'starting',
    },
    {
      step: 'start-cds-managed-container',
      state: liveApplyState,
      runtimeOwnedBy: 'cds-managed-runtime',
      fallbackScope: 'operator-debug-only',
    },
    {
      step: 'verify-product-capacity',
      expectedRequirement: 'CDS_MANAGED_RUNTIME_CAPACITY',
      expectedCapacityRole: 'product-runtime',
      fallbackScope: 'operator-debug-only',
    },
  ];
}

async function startCdsManagedRuntimeContainer(
  stateService: StateService,
  project: Project,
  branch: BranchEntry,
  profile: BuildProfile,
  serviceState: ServiceState,
  options: CdsManagedRuntimeReconcileOptions,
): Promise<Record<string, unknown>> {
  if (!options.containerService) {
    serviceState.status = 'starting';
    branch.status = 'idle';
    stateService.save();
    return {
      requested: true,
      attempted: false,
      status: 'missing_container_service',
      message: 'CDS container service is not injected into the runtime capacity reconciler.',
      fallbackScope: 'operator-debug-only',
    };
  }
  if (!serviceState.hostPort || serviceState.hostPort <= 0) {
    serviceState.status = 'starting';
    branch.status = 'idle';
    stateService.save();
    return {
      requested: true,
      attempted: false,
      status: 'missing_host_port',
      message: 'CDS could not allocate a host port for the managed runtime container.',
      fallbackScope: 'operator-debug-only',
    };
  }

  const logs: string[] = [];
  const startedAt = Date.now();
  const isCurrent = () => stateService.getBranch(branch.id) === branch && branch.services[profile.id] === serviceState
    && !['stopped', 'stopping'].includes(branch.status) && !['stopped', 'stopping'].includes(serviceState.status);
  const assertCurrent = () => { if (!isCurrent()) throw new Error('服务更新已由较新的操作接管'); };
  assertCurrent();
  preserveServingRuntime(serviceState);
  reserveServiceReplacements({ entry: branch, profileIds: [profile.id], state: stateService, portStart: serviceState.hostPort });
  serviceState.status = 'building';
  branch.status = 'building';
  branch.lastDeployAt = options.now;
  stateService.save();

  try {
    const target = await prepareServiceReplacement({ entry: branch, service: serviceState, profile, state: stateService,
      container: options.containerService, portStart: serviceState.hostPort, assertCurrent });
    if (target !== serviceState) {
      serviceState.pendingRuntime = runtimeRef(target);
      stateService.save([{ kind: 'branches', id: branch.id }]); await stateService.flush(branch.projectId);
    }
    await options.containerService.runService(
      replacementLaunchEntry(branch),
      profile,
      target,
      (chunk) => {
        logs.push(...chunk.split('\n').map(line => line.trim()).filter(Boolean).slice(-20));
        if (logs.length > 20) logs.splice(0, logs.length - 20);
      },
      stateService.getCustomEnv(project.id),
      { preserveContainerNames: preserveReplacementNames(branch, target), assertCurrent, readinessFollows: true,
        onRuntimeCreated: target !== serviceState ? async runtime => {
          assertCurrent();
          serviceState.pendingRuntime = runtimeRef(runtime); stateService.save([{ kind: 'branches', id: branch.id }]); await stateService.flush(branch.projectId);
          assertCurrent();
        } : undefined },
    );
    assertCurrent();
    if (target !== serviceState) { Object.assign(serviceState, target); serviceState.pendingRuntime = undefined; }

    serviceState.status = 'starting';
    branch.status = 'starting';
    stateService.save();

    const ready = await options.containerService.waitForReadiness(
      serviceState.hostPort,
      profile.readinessProbe,
      (info) => {
        logs.push(`readiness ${info.stage} ${info.attempt}/${info.max} ${info.ok ? 'ok' : info.error || 'failed'}`);
        if (logs.length > 20) logs.splice(0, logs.length - 20);
      },
      (chunk) => {
        logs.push(...chunk.split('\n').map(line => line.trim()).filter(Boolean).slice(-20));
        if (logs.length > 20) logs.splice(0, logs.length - 20);
      },
      serviceState.containerName,
    );

    assertCurrent();
    if (!ready) {
      serviceState.status = 'error';
      serviceState.errorMessage = 'CDS-managed official SDK runtime readiness probe failed';
      branch.status = 'error';
      branch.errorMessage = serviceState.errorMessage;
      stateService.save();
      return {
        requested: true,
        attempted: true,
        status: 'readiness_failed',
        hostPort: serviceState.hostPort,
        durationMs: Date.now() - startedAt,
        logs,
        fallbackScope: 'operator-debug-only',
      };
    }

    serviceState.status = 'running';
    serviceState.errorMessage = undefined;
    await commitServiceReplacements({ entry: branch, profileIds: [profile.id], state: stateService, container: options.containerService, assertCurrent,
      onCleanupUnconfirmed: error => logs.push(`旧容器暂时没有回收，已原样保留：${error.message}`) });
    branch.status = 'running';
    branch.errorMessage = undefined;
    branch.lastAccessedAt = new Date().toISOString();
    branch.lastDeployAt = branch.lastAccessedAt;
    stateService.save();
    return {
      requested: true,
      attempted: true,
      status: 'running',
      hostPort: serviceState.hostPort,
      durationMs: Date.now() - startedAt,
      logs,
      fallbackScope: 'operator-debug-only',
    };
  } catch (err) {
    if (!isCurrent()) return { requested: true, attempted: true, status: 'superseded',
      durationMs: Date.now() - startedAt, fallbackScope: 'operator-debug-only' };
    const message = (err as Error).message;
    serviceState.status = 'error';
    serviceState.errorMessage = message;
    branch.status = 'error';
    branch.errorMessage = message;
    stateService.save();
    return {
      requested: true,
      attempted: true,
      status: 'start_failed',
      hostPort: serviceState.hostPort,
      durationMs: Date.now() - startedAt,
      error: message,
      logs,
      fallbackScope: 'operator-debug-only',
    };
  }
}

function buildCdsManagedRuntimeProfileId(projectId: string): string {
  return `${CDS_MANAGED_RUNTIME_PROFILE_ID_PREFIX}-${slugifyRuntimeSegment(projectId)}`;
}

function buildCdsManagedRuntimeContainerName(projectId: string): string {
  return `${CDS_MANAGED_RUNTIME_CONTAINER_NAME_PREFIX}-${slugifyRuntimeSegment(projectId)}`;
}

async function probeCdsManagedRuntimeHostPort(hostPort: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  try {
    const response = await fetch(`http://127.0.0.1:${hostPort}/readyz`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function buildCdsManagedRuntimeProfile(projectId: string): BuildProfile {
  return {
    id: buildCdsManagedRuntimeProfileId(projectId),
    projectId,
    name: 'Claude Agent SDK Runtime',
    dockerImage: 'python:3.12-slim',
    workDir: 'claude-sdk-sidecar',
    containerWorkDir: '/app',
    command: 'apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* && python -m pip install --no-cache-dir -r requirements.txt && uvicorn app.main:app --host 0.0.0.0 --port 7400 --no-server-header',
    containerPort: 7400,
    env: {
      SIDECAR_AGENT_ADAPTER: 'claude-agent-sdk',
      SIDECAR_RUNTIME_OWNER: 'cds-managed-runtime',
      SIDECAR_LOOP_OWNER: 'claude-agent-sdk',
      SIDECAR_PROVIDER_KEY_MODE: 'runtime-profile-or-env',
      SIDECAR_TOKEN: process.env.CDS_MANAGED_RUNTIME_SIDECAR_TOKEN
        || process.env.CLAUDE_SIDECAR_TOKEN
        || 'dev-skip',
    },
    readinessProbe: {
      path: '/readyz',
      timeoutSeconds: 30,
      intervalSeconds: 1,
    },
  };
}

function resolveCdsManagedRuntimeWorktreePath(): string {
  const cwd = process.cwd();
  return path.basename(cwd) === 'cds' ? path.dirname(cwd) : cwd;
}

function parseOptionalHostPort(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function slugifyRuntimeSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase() || 'shared-service';
}

function buildCdsManagedRuntimeCapacity(
  project: Project,
  instances: Array<Record<string, unknown>>,
  discovery: ProjectRuntimeDiscovery,
  remoteHosts: Array<{ isEnabled?: boolean }>,
): Record<string, unknown> {
  const productRuntimeInstances = instances.filter(instance =>
    instance.capacityRole === 'product-runtime'
    && instance.runtimeOwnedBy === 'cds-managed-runtime'
    && instance.runtimeAdapter === 'claude-agent-sdk'
    && instance.loopOwner === 'claude-agent-sdk'
    && instance.healthy !== false);
  const legacyFallbackInstances = instances.filter(instance =>
    instance.capacityRole === 'operator-fallback');
  const enabledFallbackHostCount = remoteHosts.filter(host => host.isEnabled !== false).length;
  const available = project.kind === 'shared-service' && productRuntimeInstances.length > 0;

  return {
    requirement: 'CDS_MANAGED_RUNTIME_CAPACITY',
    status: available ? 'available' : 'missing',
    runtimeOwnedBy: 'cds-managed-runtime',
    loopOwner: 'claude-agent-sdk',
    productPath: {
      projectKind: project.kind,
      runningOfficialSdkRuntimeCount: productRuntimeInstances.length,
      branchRuntimeServiceCount: discovery.runtimeBranchServiceCount,
      runningBranchServiceCount: discovery.runningBranchServiceCount,
      previewRootConfigured: discovery.previewRootConfigured,
    },
    legacyFallback: {
      runningDeploymentCount: discovery.runningDeploymentCount,
      enabledRemoteHostCount: enabledFallbackHostCount,
      runningFallbackInstanceCount: legacyFallbackInstances.length,
      scope: 'operator-debug-only',
    },
    nextAction: available
      ? 'CDS-managed runtime capacity is available; continue with R1/S1/S2/S3.'
      : 'Provision or start a CDS-managed official SDK runtime/container/sandbox inside the shared-service project; do not ask product users for SSH/env/image.',
  };
}

type CdsAgentSessionStatus = 'creating' | 'running' | 'idle' | 'stopping' | 'stopped' | 'failed';
type CdsAgentEventType = 'status' | 'runtime_init' | 'text_delta' | 'thinking' | 'tool_call' | 'tool_result' | 'log' | 'error' | 'done' | 'hook' | 'usage';

interface CdsAgentResourcePolicy {
  cpuCores: number;
  memoryMb: number;
  timeoutSeconds: number;
  networkPolicy: 'restricted' | 'egress-only' | 'open';
  autoCleanupMinutes: number;
}

interface CdsAgentEvent {
  seq: number;
  type: CdsAgentEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface CdsAgentSession {
  id: string;
  routerInstanceId: string;
  projectId: string;
  principalKey: string;
  clientRequestId: string | null;
  /** 请求标签（2026-06-11 观测台）：调用方自述的标题/用户/应用，用于列表与筛选 */
  title: string | null;
  clientUser: string | null;
  clientApp: string | null;
  runtime: string;
  runtimeImage?: string;
  workspaceOrigin: string | null;
  providerId: string;
  workloadKind: AgentWorkloadKind;
  isolationMode: AgentIsolationMode;
  model: string | null;
  modelBaseUrl: string | null;
  modelProtocol: string | null;
  workspaceRoot: string | null;
  gitRepository: string | null;
  gitRef: string | null;
  hasModelApiKey: boolean;
  runtimeProfileId: string | null;
  resourcePolicy: CdsAgentResourcePolicy;
  status: CdsAgentSessionStatus;
  workerId: string;
  containerName: string;
  toolPolicy: string;
  createdAt: string;
  updatedAt: string;
  stoppedAt?: string;
  activeRunId?: string;
  activeClientMessageId?: string;
  activeRunAbortController?: AbortController;
  resourceCleanupPending?: boolean;
  creationFailure?: SanitizedAgentWorkspaceRuntimeError;
  events: CdsAgentEvent[];
  messages: Array<{ role: string; content: string; createdAt: string; clientMessageId?: string }>;
  messageRequests: Map<string, {
    content: string;
    accepted: boolean;
    error?: Record<string, unknown>;
  }>;
  logs: string[];
  workspaceTransfer: {
    schemaVersion: string;
    inputSha256: string;
    baseRevision: string;
    maxInputBytes: number;
    maxOutputBytes: number;
    allowedOutputPaths: string[];
  } | null;
}

interface CdsAgentSessionCreationOutcome {
  status: number;
  body: Record<string, unknown>;
}

const cdsAgentSessions = new Map<string, CdsAgentSession>();
const cdsAgentSessionSecrets = new Map<string, { modelApiKey?: string; transferToken?: string }>();
const cdsAgentStreamWaiters = new Map<string, Set<() => void>>();
const cdsAgentSessionCreations = new Map<string, Promise<CdsAgentSessionCreationOutcome>>();
const cdsAgentSessionReservationWrites = new Map<string, Promise<boolean>>();

const AGENT_CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

function parseAgentClientRequestId(value: unknown):
  | { ok: true; value: string | null }
  | { ok: false; error: { code: string; message: string } } {
  if (value === undefined) return { ok: true, value: null };
  if (
    typeof value !== 'string'
    || value !== value.trim()
    || !AGENT_CLIENT_REQUEST_ID_PATTERN.test(value)
  ) {
    return {
      ok: false,
      error: {
        code: 'client_request_id_invalid',
        message: 'clientRequestId must be 8-128 characters using letters, numbers, dot, underscore, colon, or hyphen',
      },
    };
  }
  return { ok: true, value };
}

function parseAgentClientMessageId(value: unknown):
  | { ok: true; value: string | null }
  | { ok: false; error: { code: string; message: string } } {
  if (value === undefined) return { ok: true, value: null };
  if (
    typeof value !== 'string'
    || value !== value.trim()
    || !AGENT_CLIENT_REQUEST_ID_PATTERN.test(value)
  ) {
    return {
      ok: false,
      error: {
        code: 'client_message_id_invalid',
        message: 'clientMessageId must be 8-128 characters using letters, numbers, dot, underscore, colon, or hyphen',
      },
    };
  }
  return { ok: true, value };
}

function buildStableAgentSessionId(
  projectId: string,
  principalKey: string,
  clientRequestId: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([projectId, principalKey, clientRequestId]))
    .digest('hex')
    .slice(0, 32);
  return `cds-agent-${digest}`;
}

interface CdsManagedRuntimeTransport {
  source: 'cds-branch-service';
  runtimeOwnedBy: 'cds-managed-runtime';
  baseUrl: string;
  authToken?: string;
  authTokenSource?: 'build-profile-env';
  projectId: string;
  projectKind: string;
  branchId: string;
  branch: string;
  profileId: string;
  profileName: string;
  containerName: string;
  hostPort: number;
  runtimeAdapter: 'claude-agent-sdk';
  loopOwner: 'claude-agent-sdk';
}

interface CdsManagedRuntimeResult {
  accepted: boolean;
  error?: Record<string, unknown>;
}

function authenticateProjectRequest(
  req: {
    headers: { authorization?: string | string[] | undefined };
    _cdsBasicHumanAuth?: boolean;
    cdsUser?: { isSystemOwner?: boolean; authProvider?: string };
    cdsSession?: unknown;
    _aiSession?: unknown;
    cdsProjectKey?: { projectId: string; keyId: string };
  },
  projectId: string,
  pairing: CdsPairingService,
  requiredScopes: string[],
): { ok: true; partnerBaseUrl?: string; principalKey: string } | { ok: false; status: number; code: string; message: string } {
  // [#746 obs-auth] 仪表盘系统所有者放行。原始账号 cookie 与持久化本地/GitHub
  // 会话统一走共享 owner 判据；普通本地账号不得获得跨项目 admin 等价权限。
  if (isHumanSystemOwner(req)) {
    return { ok: true, principalKey: 'cookie-admin' };
  }
  // server.ts also stamps scoped connection tokens as AI sessions. Preserve that
  // authenticated token and recheck project/scopes below; it is never an admin key.
  const aiSession = req._aiSession as { id?: unknown; token?: unknown } | undefined;
  const isConnectionSession = typeof aiSession?.id === 'string'
    && aiSession.id.startsWith('cds-connection:');
  // 其余 AI 会话分两种(server.ts resolveAiSession):
  //  - 全局超级密钥(AI_ACCESS_KEY):有 `_aiSession`、无 `cdsProjectKey` → admin 等价,放行。
  //  - 项目级 Agent Key(cdsp_*):同时带 `_aiSession` 和 `cdsProjectKey={projectId,keyId}`,
  //    只能访问自己被授权的那个项目。绝不能把它当 admin 等价 —— 否则给项目 A 签的 key 改下
  //    URL 里的 projectId 就能列/控制项目 B 的 Agent 会话(跨租户越权,Codex P1)。
  if (req._aiSession && !isConnectionSession) {
    const projectKey = req.cdsProjectKey;
    if (!projectKey) {
      const bearer = extractBearerToken(req.headers.authorization);
      return {
        ok: true,
        principalKey: bearer
          ? `global-agent:${crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 20)}`
          : 'global-agent',
      };
    }
    if (projectKey.projectId === projectId) {
      return { ok: true, principalKey: `project-key:${projectKey.keyId}` };
    }
    return {
      ok: false,
      status: 403,
      code: 'project_mismatch',
      message: 'project-scoped key cannot access another project',
    };
  }
  const token = isConnectionSession
    ? (typeof aiSession?.token === 'string' ? aiSession.token : undefined)
    : extractBearerToken(req.headers.authorization);
  const cluster = trustedClusterIdentity(req);
  const connection = cluster ? cluster.mapConnection : pairing.authenticateLongToken(token);
  if (!connection) {
    return { ok: false, status: 401, code: 'invalid_long_token', message: 'invalid connection token' };
  }
  if (connection.projectId !== projectId) {
    return { ok: false, status: 403, code: 'project_mismatch', message: 'connection token cannot access this project' };
  }
  const missing = requiredScopes.find((scope) => !connection.scopes.includes(scope));
  if (missing) {
    return { ok: false, status: 403, code: 'scope_denied', message: `connection token lacks ${missing}` };
  }
  return {
    ok: true,
    partnerBaseUrl: connection.partnerBaseUrl,
    principalKey: `connection:${connection.id}`,
  };
}

/** 取 URL 的 origin；空值或非法 URL 一律返回 null，绝不退回「比不出来就放行」。 */
function safeOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function getCdsAgentSession(projectId: string, sessionId: string): CdsAgentSession | undefined {
  const session = cdsAgentSessions.get(sessionId);
  if (!session || session.projectId !== projectId) return undefined;
  return session;
}

function getOwnedCdsAgentSession(
  projectId: string,
  sessionId: string,
  principalKey: string,
): CdsAgentSession | undefined {
  const session = getCdsAgentSession(projectId, sessionId);
  return session?.principalKey === principalKey ? session : undefined;
}

function isAgentAdminPrincipal(principalKey: string): boolean {
  return principalKey === 'cookie-admin'
    || principalKey === 'global-agent'
    || principalKey.startsWith('global-agent:');
}

// The existing operator list expands this read-only stream. Mutation routes must
// continue to use exact ownership, including when the reader is an administrator.
function getObservableCdsAgentSession(
  projectId: string,
  sessionId: string,
  principalKey: string,
): CdsAgentSession | undefined {
  const session = getCdsAgentSession(projectId, sessionId);
  return session && (session.principalKey === principalKey || isAgentAdminPrincipal(principalKey))
    ? session
    : undefined;
}

function toAgentWorkspaceRuntimeError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
} {
  if (error instanceof AgentWorkspaceRuntimeError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    code: 'agent_workspace_runtime_failed',
    message: error instanceof Error ? error.message : 'Agent workspace runtime failed',
    retryable: false,
  };
}

type SanitizedAgentWorkspaceRuntimeError = ReturnType<typeof toAgentWorkspaceRuntimeError>;

function sanitizeAgentWorkspaceRuntimeError(
  error: unknown,
  credentials: Array<string | null | undefined>,
): SanitizedAgentWorkspaceRuntimeError {
  const runtimeError = toAgentWorkspaceRuntimeError(error);
  const secrets = credentials
    .filter((credential): credential is string => typeof credential === 'string' && credential.length > 0)
    .sort((left, right) => right.length - left.length);
  const sanitized = redactAgentRuntimeValue(runtimeError, secrets);
  return sanitized as SanitizedAgentWorkspaceRuntimeError;
}

const AGENT_CREDENTIAL_FIELD_PATTERN = /(authorization|api[-_]?key|token|secret|password|credential)/i;

function redactAgentRuntimeValue(
  value: unknown,
  secrets: string[],
  key = '',
  depth = 0,
): unknown {
  if (depth > 8) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (AGENT_CREDENTIAL_FIELD_PATTERN.test(key)) return '***[masked]***';
  if (typeof value === 'string') {
    let redacted = secrets.reduce(
      (current, secret) => current.split(secret).join('***[masked]***'),
      value,
    );
    redacted = redacted.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer ***[masked]***');
    redacted = redacted.replace(
      /((?:authorization|api[-_]?key|token|secret|password|credential)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1***[masked]***',
    );
    return redacted;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactAgentRuntimeValue(entry, secrets, '', depth + 1));
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        redactAgentRuntimeValue(entryValue, secrets, entryKey, depth + 1),
      ]),
    );
  }
  return value;
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] || '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function findAgentSessionCapacityError(
  sessions: Iterable<CdsAgentSession>,
  scope: { routerInstanceId: string; projectId: string; principalKey: string },
  limits: { host: number; project: number; principal: number },
  runtimeRetainsSession: (session: CdsAgentSession) => boolean = () => false,
): Record<string, unknown> | null {
  const active = Array.from(sessions).filter(
    (session) => session.routerInstanceId === scope.routerInstanceId
      && session.status !== 'stopped'
      && (
        session.status !== 'failed'
        || session.resourceCleanupPending === true
        || runtimeRetainsSession(session)
      ),
  );
  const checks = [
    {
      dimension: 'host',
      count: active.length,
      limit: limits.host,
      code: 'agent_session_host_limit_exceeded',
    },
    {
      dimension: 'project',
      count: active.filter((session) => session.projectId === scope.projectId).length,
      limit: limits.project,
      code: 'agent_session_project_limit_exceeded',
    },
    {
      dimension: 'principal',
      count: active.filter((session) => session.principalKey === scope.principalKey).length,
      limit: limits.principal,
      code: 'agent_session_principal_limit_exceeded',
    },
  ];
  const exceeded = checks.find((check) => check.count >= check.limit);
  if (!exceeded) return null;
  return {
    code: exceeded.code,
    message: `active agent session ${exceeded.dimension} limit reached`,
    retryable: true,
    dimension: exceeded.dimension,
    limit: exceeded.limit,
    activeCount: exceeded.count,
  };
}

function designStageSummary(stage: string, detail?: Record<string, unknown>): string {
  if (stage === 'open_design_running' && typeof detail?.elapsedSeconds === 'number') {
    return `OpenDesign 正在修改共享工作区，已运行 ${detail.elapsedSeconds} 秒。`;
  }
  const summaries: Record<string, string> = {
    open_design_importing: 'OpenDesign 正在接入已准备的工作区。',
    open_design_run_starting: 'OpenDesign 正在启动本次设计任务。',
    open_design_running: 'OpenDesign 正在修改共享工作区。',
    open_design_reviewing: 'OpenDesign 正在逐项复查页面约束与知识事实。',
    open_design_quality_repairing: 'CDS 已发现可修复的质量问题，OpenDesign 正在定向修正。',
    workspace_collecting: 'CDS 正在校验生成文件与安全边界。',
    workspace_committing: 'CDS 正在向 MAP 提交已校验的结果。',
  };
  return summaries[stage] || '隔离设计会话正在继续处理。';
}

function settleAgentWorkspaceSessionCleanup(
  session: CdsAgentSession,
  error: unknown,
  recordHistory: (session: CdsAgentSession) => void,
): void {
  if (session.status === 'stopped') return;
  session.activeRunAbortController?.abort();
  session.activeRunAbortController = undefined;
  session.activeRunId = undefined;
  const secrets = cdsAgentSessionSecrets.get(session.id);
  const runtimeError = error
    ? sanitizeAgentWorkspaceRuntimeError(error, [secrets?.modelApiKey, secrets?.transferToken])
    : null;
  session.status = runtimeError ? 'failed' : 'stopped';
  session.resourceCleanupPending = runtimeError !== null;
  session.updatedAt = new Date().toISOString();
  if (!runtimeError) session.stoppedAt = session.updatedAt;
  cdsAgentSessionSecrets.delete(session.id);
  if (runtimeError) {
    pushCdsAgentEvent(session, 'error', runtimeError);
    session.logs.push(`[${session.updatedAt}] session cleanup failed code=${runtimeError.code}`);
  } else {
    pushCdsAgentEvent(session, 'status', { status: 'stopped', reason: 'runtime_cleanup_completed' });
    session.logs.push(`[${session.updatedAt}] session stopped after runtime cleanup completed`);
  }
  recordHistory(session);
}

function pushCdsAgentEvent(
  session: CdsAgentSession,
  type: CdsAgentEventType,
  payload: Record<string, unknown>,
): CdsAgentEvent {
  const sessionSecrets = cdsAgentSessionSecrets.get(session.id);
  const safePayload = type === 'error' || type === 'log'
    ? redactAgentRuntimeValue(payload, [
        sessionSecrets?.modelApiKey,
        sessionSecrets?.transferToken,
      ].filter((secret): secret is string => typeof secret === 'string' && secret.length > 0)) as Record<string, unknown>
    : payload;
  const correlatedPayload = session.activeClientMessageId && safePayload.clientMessageId === undefined
    ? { ...safePayload, clientMessageId: session.activeClientMessageId }
    : safePayload;
  const event = {
    seq: session.events.length + 1,
    type,
    payload: correlatedPayload,
    createdAt: new Date().toISOString(),
  };
  session.events.push(event);
  session.updatedAt = event.createdAt;
  wakeCdsAgentStreamWaiters(session.id);
  // 观测台实时流（2026-06-11）：结构性节点发布到全局总线（status/done/error/tool_*），
  // text_delta/thinking 不逐 token 发（防总线洪水）——前端列表只需状态翻转与收发节点。
  if (type === 'status' || type === 'done' || type === 'error' || type === 'tool_call' || type === 'tool_result') {
    publishAgentActivity(session, type, correlatedPayload);
  }
  return event;
}

function isCdsAgentStreamTerminal(session: CdsAgentSession): boolean {
  return session.status === 'idle' || session.status === 'stopped' || session.status === 'failed';
}

function wakeCdsAgentStreamWaiters(sessionId: string): void {
  const waiters = cdsAgentStreamWaiters.get(sessionId);
  if (!waiters) return;
  cdsAgentStreamWaiters.delete(sessionId);
  for (const wake of waiters) wake();
}

function waitForCdsAgentEvent(
  session: CdsAgentSession,
  afterSeq: number,
  timeoutMs: number,
): Promise<boolean> {
  if (session.events.some((event) => event.seq > afterSeq)) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const waiters = cdsAgentStreamWaiters.get(session.id) ?? new Set<() => void>();
    const finish = (eventArrived: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters.delete(wake);
      if (waiters.size === 0 && cdsAgentStreamWaiters.get(session.id) === waiters) {
        cdsAgentStreamWaiters.delete(session.id);
      }
      resolve(eventArrived);
    };
    const wake = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    waiters.add(wake);
    cdsAgentStreamWaiters.set(session.id, waiters);

    // 二次检查覆盖未来若这里变成可重入调用时的竞态，确保“检查后、订阅前”不丢唤醒。
    if (session.events.some((event) => event.seq > afterSeq)) finish(true);
  });
}

/** 向全局事件总线发布 agent 会话活动（观测台实时行内更新用） */
function publishAgentActivity(
  session: CdsAgentSession,
  eventType: string,
  payload: Record<string, unknown>,
): void {
  try {
    const preview = typeof payload.finalText === 'string'
      ? (payload.finalText as string).slice(0, 200)
      : typeof payload.message === 'string'
        ? (payload.message as string).slice(0, 200)
        : null;
    cdsEventsBus.publish('agent-session.activity', {
      projectId: session.projectId,
      sessionId: session.id,
      eventType,
      status: session.status,
      title: session.title,
      clientUser: session.clientUser,
      clientApp: session.clientApp,
      model: session.model,
      preview,
      eventCount: session.events.length,
      updatedAt: session.updatedAt,
    });
  } catch { /* 总线发布失败不影响主链路 */ }
}

/** 请求摘要（观测台列表行）：收发预览 + 耗时 + 事件数，live 与历史共用同形 */
function toAgentRequestSummary(session: CdsAgentSession): Record<string, unknown> {
  const firstUser = session.messages.find(m => m.role === 'user');
  let responsePreview: string | null = null;
  for (let i = session.events.length - 1; i >= 0; i--) {
    const ev = session.events[i];
    if (ev.type === 'done' && typeof ev.payload.finalText === 'string') {
      responsePreview = (ev.payload.finalText as string).slice(0, 2000);
      break;
    }
    if (ev.type === 'error' && typeof ev.payload.message === 'string' && responsePreview === null) {
      responsePreview = `[error] ${(ev.payload.message as string).slice(0, 500)}`;
    }
  }
  const finished = session.stoppedAt ?? session.updatedAt;
  const durationMs = Math.max(0, Date.parse(finished) - Date.parse(session.createdAt)) || 0;
  return {
    sessionId: session.id,
    projectId: session.projectId,
    title: session.title,
    clientUser: session.clientUser,
    clientApp: session.clientApp,
    runtime: session.runtime,
    runtimeImage: session.runtimeImage ?? null,
    model: session.model,
    status: session.status,
    createdAt: session.createdAt,
    finishedAt: session.status === 'stopped' || session.status === 'failed' ? finished : null,
    durationMs,
    eventCount: session.events.length,
    requestPreview: firstUser ? firstUser.content.slice(0, 2000) : null,
    responsePreview,
    live: cdsAgentSessions.has(session.id),
  };
}

function toCdsAgentSessionView(session: CdsAgentSession): Record<string, unknown> {
  return {
    id: session.id,
    projectId: session.projectId,
    clientRequestId: session.clientRequestId,
    title: session.title,
    clientUser: session.clientUser,
    clientApp: session.clientApp,
    runtime: session.runtime,
    runtimeImage: session.runtimeImage ?? null,
    providerId: session.providerId,
    workloadKind: session.workloadKind,
    isolation: {
      mode: session.isolationMode,
      ownedBy: 'cds-remote-agent',
      resourcePolicyEnforcedPerSession: AGENT_RESOURCE_POLICY_ENFORCED_PER_SESSION,
      boundary: session.isolationMode === 'shared-runtime'
        ? 'shared-container-session-boundary'
        : 'dedicated-session-container',
    },
    model: session.model,
    modelBaseUrl: session.modelBaseUrl,
    modelProtocol: session.modelProtocol,
    workspaceRoot: session.workspaceRoot,
    gitRepository: session.gitRepository,
    gitRef: session.gitRef,
    hasModelApiKey: session.hasModelApiKey,
    runtimeProfileId: session.runtimeProfileId,
    workspaceTransfer: session.workspaceTransfer,
    resourcePolicy: session.resourcePolicy,
    status: session.status,
    workerId: session.workerId,
    containerName: session.containerName,
    toolPolicy: session.toolPolicy,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    stoppedAt: session.stoppedAt ?? null,
    resourceCleanupPending: session.resourceCleanupPending === true,
    creationFailure: session.creationFailure ?? null,
    eventCount: session.events.length,
  };
}

function resolveCdsManagedRuntimeTransport(
  stateService: StateService,
  project: Project,
  runtime: string,
): CdsManagedRuntimeTransport | null {
  if (project.kind !== 'shared-service') return null;
  const branches = stateService.getBranchesForProject(project.id);
  const candidates: CdsManagedRuntimeTransport[] = [];
  for (const branch of branches) {
    if (branch.status !== 'running') continue;
    for (const serviceState of Object.values(branch.services || {})) {
      if (serviceState.status !== 'running') continue;
      const profile = stateService.getBuildProfile(serviceState.profileId);
      if (!isOfficialSdkRuntimeService(runtime, serviceState, profile)) continue;
      const baseUrl = resolveCdsManagedRuntimeBaseUrl(project, branch, serviceState);
      if (!baseUrl) continue;
      const token = normalizeOptionalString(profile?.env?.SIDECAR_TOKEN);
      candidates.push({
        source: 'cds-branch-service',
        runtimeOwnedBy: 'cds-managed-runtime',
        baseUrl,
        authToken: token || undefined,
        authTokenSource: token ? 'build-profile-env' : undefined,
        projectId: project.id,
        projectKind: project.kind,
        branchId: branch.id,
        branch: branch.branch,
        profileId: serviceState.profileId,
        profileName: profile?.name || serviceState.profileId,
        containerName: serviceState.containerName,
        hostPort: serviceState.hostPort,
        runtimeAdapter: 'claude-agent-sdk',
        loopOwner: 'claude-agent-sdk',
      });
    }
  }
  candidates.sort((a, b) => scoreCdsManagedRuntimeTransport(b) - scoreCdsManagedRuntimeTransport(a));
  return candidates[0] || null;
}

function scoreCdsManagedRuntimeTransport(transport: CdsManagedRuntimeTransport): number {
  let score = 0;
  if (transport.profileId === buildCdsManagedRuntimeProfileId(transport.projectId)) score += 100;
  if (transport.profileId === CDS_MANAGED_RUNTIME_PROFILE_ID_PREFIX) score += 75;
  if (transport.branch === CDS_MANAGED_RUNTIME_BRANCH_NAME) score += 50;
  if (transport.containerName === buildCdsManagedRuntimeContainerName(transport.projectId)) score += 20;
  if (transport.containerName === CDS_MANAGED_RUNTIME_CONTAINER_NAME_PREFIX) score += 10;
  if (transport.authToken) score += 1;
  return score;
}

function isOfficialSdkRuntimeService(
  runtime: string,
  serviceState: ServiceState,
  profile?: BuildProfile,
): boolean {
  if (runtime !== 'claude-sdk') return false;
  const text = [
    serviceState.profileId,
    serviceState.containerName,
    profile?.name,
    profile?.workDir,
    profile?.dockerImage,
    profile?.command,
    profile?.env?.SIDECAR_AGENT_ADAPTER,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text.trim()) return false;
  if (profile?.env?.SIDECAR_AGENT_ADAPTER === 'legacy-sidecar') return false;
  if (text.includes('claude-agent-sdk') || text.includes('claude-sdk-sidecar')) return true;
  return text.includes('claude') && (text.includes('agent') || text.includes('sidecar') || text.includes('runtime'));
}

function resolveCdsManagedRuntimeBaseUrl(
  project: Project,
  branch: BranchEntry,
  serviceState: ServiceState,
): string | null {
  if (Number.isInteger(serviceState.hostPort) && serviceState.hostPort > 0) {
    return `http://127.0.0.1:${serviceState.hostPort}`;
  }
  const previewRoot = resolvePreviewRootDomain();
  if (!previewRoot) return null;
  return buildPreviewUrlForProject(previewRoot, branch.branch, project, project.id).url || null;
}

function toCdsManagedRuntimeTransportView(transport: CdsManagedRuntimeTransport): Record<string, unknown> {
  return {
    source: transport.source,
    runtimeOwnedBy: transport.runtimeOwnedBy,
    baseUrl: transport.baseUrl,
    projectId: transport.projectId,
    projectKind: transport.projectKind,
    branchId: transport.branchId,
    branch: transport.branch,
    profileId: transport.profileId,
    profileName: transport.profileName,
    containerName: transport.containerName,
    hostPort: transport.hostPort,
    runtimeAdapter: transport.runtimeAdapter,
    loopOwner: transport.loopOwner,
    auth: transport.authToken ? { configured: true, source: transport.authTokenSource } : { configured: false },
  };
}

function startCdsManagedOfficialSdkTransport(
  session: CdsAgentSession,
  content: string,
  transport: CdsManagedRuntimeTransport,
  onTerminal?: () => void,
): void {
  const runId = `${session.id}-${session.events.length + 1}`;
  session.activeRunId = runId;
  void Promise.resolve()
    .then(() => runCdsManagedOfficialSdkTransport(session, content, transport, runId))
    .then(() => {
      if (session.status === 'idle' || session.status === 'failed') onTerminal?.();
    })
    .catch((err) => {
      if (session.status === 'stopped') return;
      const error = {
        code: 'cds_managed_runtime_transport_background_failed',
        message: err instanceof Error ? err.message : String(err),
        runtime: session.runtime,
        runtimeProfileId: session.runtimeProfileId,
        transport: toCdsManagedRuntimeTransportView(transport),
        retryable: true,
      };
      session.status = 'failed';
      session.updatedAt = new Date().toISOString();
      pushCdsAgentEvent(session, 'error', error);
      session.logs.push(`[${session.updatedAt}] runtime transport background failed owner=cds-managed-runtime`);
      onTerminal?.();
    });
}

async function runCdsManagedOfficialSdkTransport(
  session: CdsAgentSession,
  content: string,
  transport: CdsManagedRuntimeTransport,
  runId: string,
): Promise<CdsManagedRuntimeResult> {
  if (session.status === 'stopped' || session.activeRunId !== runId) {
    return {
      accepted: false,
      error: {
        code: 'cds_managed_runtime_transport_cancelled_before_start',
        message: 'CDS-managed runtime transport was cancelled before it started',
        runtime: session.runtime,
        runtimeProfileId: session.runtimeProfileId,
        transport: toCdsManagedRuntimeTransportView(transport),
        retryable: false,
      },
    };
  }
  const timeoutMs = Math.max(1_000, session.resourcePolicy.timeoutSeconds * 1_000);
  const controller = new AbortController();
  session.activeRunAbortController = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `${transport.baseUrl.replace(/\/+$/, '')}/v1/agent/run`;
  const requestBody = {
    runId,
    model: session.model || 'claude-sonnet-4-20250514',
    messages: session.messages.map((message) => ({ role: message.role, content: message.content })),
    runtimeAdapter: 'claude-agent-sdk',
    mapSessionId: session.id,
    traceId: session.id,
    maxTurns: resolveAgentMaxTurns(content),
    timeoutSeconds: session.resourcePolicy.timeoutSeconds,
    baseUrl: session.modelBaseUrl || undefined,
    apiKey: cdsAgentSessionSecrets.get(session.id)?.modelApiKey || undefined,
    protocol: session.modelProtocol || undefined,
    workspaceRoot: session.workspaceRoot || undefined,
    gitRepository: session.gitRepository || undefined,
    gitRef: session.gitRef || undefined,
    systemPrompt: [
      'You are running as a CDS-managed Claude SDK runtime.',
      'MAP is only the control-plane client; CDS owns runtime/container/sandbox execution.',
    ].join(' '),
  };

  pushCdsAgentEvent(session, 'log', {
    level: 'info',
    message: `dispatching run to CDS-managed official SDK runtime profile=${transport.profileId} branch=${transport.branch}`,
    source: 'cds-managed-runtime-transport',
  });
  session.logs.push(`[${new Date().toISOString()}] dispatch runtime=${session.runtime} owner=cds-managed-runtime transport=${transport.source} profile=${transport.profileId} branch=${transport.branch}`);

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (transport.authToken) headers.Authorization = `Bearer ${transport.authToken}`;
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      const error = {
        code: 'cds_managed_runtime_transport_http_error',
        message: `CDS-managed runtime returned HTTP ${response.status}`,
        status: response.status,
        runtime: session.runtime,
        runtimeProfileId: session.runtimeProfileId,
        transport: toCdsManagedRuntimeTransportView(transport),
        body: body.slice(0, 800),
        retryable: response.status >= 500,
      };
      session.status = 'failed';
      pushCdsAgentEvent(session, 'error', error);
      session.logs.push(`[${new Date().toISOString()}] runtime transport http error status=${response.status} owner=cds-managed-runtime`);
      return { accepted: false, error };
    }

    const result = response.body
      ? await ingestOfficialSdkSseStream(session, response.body, transport)
      : ingestOfficialSdkSse(session, await response.text(), transport);
    session.updatedAt = new Date().toISOString();
    return result;
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    const stoppedDuringRun = (
      (session.status as CdsAgentSessionStatus) === 'stopping'
      || (session.status as CdsAgentSessionStatus) === 'stopped'
    );
    if (aborted && stoppedDuringRun) {
      const error = {
        code: 'cds_managed_runtime_transport_aborted',
        message: 'CDS-managed runtime transport aborted because session was stopped',
        runtime: session.runtime,
        runtimeProfileId: session.runtimeProfileId,
        transport: toCdsManagedRuntimeTransportView(transport),
        retryable: false,
      };
      pushCdsAgentEvent(session, 'log', {
        level: 'info',
        code: error.code,
        message: error.message,
        source: 'cds-managed-runtime-transport',
      });
      session.logs.push(`[${new Date().toISOString()}] runtime transport aborted owner=cds-managed-runtime reason=session_stopped`);
      return { accepted: false, error };
    }
    const error = {
      code: aborted ? 'cds_managed_runtime_transport_timeout' : 'cds_managed_runtime_transport_failed',
      message: aborted
        ? `CDS-managed runtime transport timed out after ${session.resourcePolicy.timeoutSeconds}s`
        : (err as Error).message,
      runtime: session.runtime,
      runtimeProfileId: session.runtimeProfileId,
      transport: toCdsManagedRuntimeTransportView(transport),
      retryable: true,
    };
    session.status = 'failed';
    pushCdsAgentEvent(session, 'error', error);
    session.logs.push(`[${new Date().toISOString()}] runtime transport failed owner=cds-managed-runtime reason=${error.code}`);
    return { accepted: false, error };
  } finally {
    if (session.activeRunId === runId) {
      session.activeRunId = undefined;
      session.activeRunAbortController = undefined;
      session.activeClientMessageId = undefined;
    }
    clearTimeout(timer);
  }
}

function ingestOfficialSdkSse(
  session: CdsAgentSession,
  body: string,
  transport: CdsManagedRuntimeTransport,
): CdsManagedRuntimeResult {
  const state: OfficialSdkSseIngestState = { finalText: '', accepted: false, terminalSeen: false };
  for (const frame of parseSseFrames(body)) {
    const terminal = ingestOfficialSdkSseFrame(session, frame, transport, state);
    if (terminal) return terminal;
  }
  return finishOfficialSdkSseIngest(session, transport, state);
}

async function ingestOfficialSdkSseStream(
  session: CdsAgentSession,
  stream: ReadableStream<Uint8Array>,
  transport: CdsManagedRuntimeTransport,
): Promise<CdsManagedRuntimeResult> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const state: OfficialSdkSseIngestState = { finalText: '', accepted: false, terminalSeen: false };
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const chunk = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      if (chunk) {
        const terminal = ingestOfficialSdkSseFrame(session, parseSseFrameChunk(chunk), transport, state);
        if (terminal) {
          await reader.cancel();
          return terminal;
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }

  buffer += decoder.decode();
  const finalChunk = buffer.trim();
  if (finalChunk) {
    const terminal = ingestOfficialSdkSseFrame(session, parseSseFrameChunk(finalChunk), transport, state);
    if (terminal) return terminal;
  }

  return finishOfficialSdkSseIngest(session, transport, state);
}

interface OfficialSdkSseIngestState {
  finalText: string;
  accepted: boolean;
  terminalSeen: boolean;
}

function ingestOfficialSdkSseFrame(
  session: CdsAgentSession,
  frame: { event?: string; data: string[] },
  transport: CdsManagedRuntimeTransport,
  state: OfficialSdkSseIngestState,
): CdsManagedRuntimeResult | null {
  const rawData = frame.data.join('\n').trim();
  if (!rawData) return null;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawData) as Record<string, unknown>;
  } catch {
    pushCdsAgentEvent(session, 'log', {
      level: 'warn',
      message: `ignored malformed runtime SSE event=${frame.event || 'message'}`,
      source: 'cds-managed-runtime-transport',
    });
    return null;
  }

  const sidecarType = normalizeOptionalString(payload.type) || frame.event || 'log';
  state.accepted = true;
  if (session.status === 'stopped') return null;
  if (sidecarType === 'runtime_init') {
    pushCdsAgentEvent(session, 'runtime_init', {
      message: payload.message,
      content: payload.content,
      runtimeAdapter: 'claude-agent-sdk',
      loopOwner: 'claude-agent-sdk',
      runtimeOwnedBy: 'cds-managed-runtime',
      transport: toCdsManagedRuntimeTransportView(transport),
    });
    return null;
  }
  if (sidecarType === 'thinking') {
    // 推理模型的思考内容：透传给 MAP/前端展示，消除"首字慢/思考期间空白"。
    const text = normalizeOptionalString(payload.text) || '';
    if (text) pushCdsAgentEvent(session, 'thinking', { text });
    return null;
  }
  if (sidecarType === 'text_delta') {
    const text = normalizeOptionalString(payload.text) || '';
    if (text) state.finalText += text;
    pushCdsAgentEvent(session, 'text_delta', { text });
    return null;
  }
  if (sidecarType === 'tool_call') {
    pushCdsAgentEvent(session, 'tool_call', {
      approvalId: normalizeOptionalString(payload.tool_use_id),
      toolName: normalizeOptionalString(payload.tool_name),
      input: payload.tool_input,
      content: payload.content,
      status: 'waiting',
      source: 'claude-agent-sdk',
    });
    return null;
  }
  if (sidecarType === 'tool_result') {
    pushCdsAgentEvent(session, 'tool_result', {
      approvalId: normalizeOptionalString(payload.tool_use_id),
      toolName: normalizeOptionalString(payload.tool_name),
      content: payload.content,
      status: 'completed',
      source: 'claude-agent-sdk',
    });
    return null;
  }
  if (sidecarType === 'usage') {
    pushCdsAgentEvent(session, 'usage', {
      inputTokens: payload.input_tokens,
      outputTokens: payload.output_tokens,
      content: payload.content,
      source: 'claude-agent-sdk',
    });
    return null;
  }
  if (sidecarType === 'done') {
    state.terminalSeen = true;
    const doneText = normalizeOptionalString(payload.final_text) || state.finalText;
    pushCdsAgentEvent(session, 'done', {
      finalText: doneText,
      inputTokens: payload.input_tokens,
      outputTokens: payload.output_tokens,
      content: payload.content,
    });
    session.messages.push({ role: 'assistant', content: doneText, createdAt: new Date().toISOString() });
    session.status = 'idle';
    session.logs.push(`[${new Date().toISOString()}] runtime done owner=cds-managed-runtime loopOwner=claude-agent-sdk`);
    return null;
  }
  if (sidecarType === 'error') {
    state.terminalSeen = true;
    const code = normalizeOptionalString(payload.error_code) || 'cds_managed_runtime_error';
    const error = {
      code,
      message: normalizeOptionalString(payload.message) || 'CDS-managed official SDK runtime returned an error',
      content: payload.content,
      runtime: session.runtime,
      runtimeProfileId: session.runtimeProfileId,
      transport: toCdsManagedRuntimeTransportView(transport),
      retryable: code !== 'claude_agent_sdk_result_error',
    };
    session.status = 'failed';
    pushCdsAgentEvent(session, 'error', error);
    return { accepted: false, error };
  }

  pushCdsAgentEvent(session, 'log', {
    level: 'info',
    message: `runtime event ${sidecarType}`,
    source: 'claude-agent-sdk',
    payload,
  });
  return null;
}

function finishOfficialSdkSseIngest(
  session: CdsAgentSession,
  transport: CdsManagedRuntimeTransport,
  state: OfficialSdkSseIngestState,
): CdsManagedRuntimeResult {
  if (session.status === 'stopped') return { accepted: true };
  if (!state.accepted) {
    const error = {
      code: 'cds_managed_runtime_empty_stream',
      message: 'CDS-managed official SDK runtime returned no SSE events',
      runtime: session.runtime,
      runtimeProfileId: session.runtimeProfileId,
      transport: toCdsManagedRuntimeTransportView(transport),
      retryable: true,
    };
    session.status = 'failed';
    pushCdsAgentEvent(session, 'error', error);
    return { accepted: false, error };
  }

  if (!state.terminalSeen) {
    const error = {
      code: 'cds_managed_runtime_missing_terminal_event',
      message: 'CDS-managed official SDK runtime stream ended without a terminal done/error event',
      runtime: session.runtime,
      runtimeProfileId: session.runtimeProfileId,
      transport: toCdsManagedRuntimeTransportView(transport),
      retryable: true,
    };
    session.status = 'failed';
    pushCdsAgentEvent(session, 'error', error);
    return { accepted: false, error };
  }

  if (session.status === 'running') session.status = 'idle';
  return { accepted: true };
}

function parseSseFrames(body: string): Array<{ event?: string; data: string[] }> {
  const normalized = body.replace(/\r\n/g, '\n');
  const chunks = normalized.split(/\n\n+/).map((chunk) => chunk.trim()).filter(Boolean);
  return chunks.map((chunk) => {
    return parseSseFrameChunk(chunk);
  });
}

function parseSseFrameChunk(chunk: string): { event?: string; data: string[] } {
  const frame: { event?: string; data: string[] } = { data: [] };
  for (const line of chunk.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      frame.event = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      frame.data.push(line.slice('data:'.length).trimStart());
    }
  }
  return frame;
}

function buildCdsManagedRuntimeUnavailable(session: CdsAgentSession): Record<string, unknown> {
  return {
    code: 'cds_managed_runtime_unavailable',
    message: `${session.runtime} runtime is owned by CDS, but no CDS-managed runtime/container/sandbox execution path is available yet`,
    runtime: session.runtime,
    runtimeProfileId: session.runtimeProfileId,
    mapRole: 'control-plane-client',
    cdsRole: 'runtime-container-sandbox-manager',
    fallbackScope: 'operator-debug-only',
    retryable: true,
    nextActions: [
      'restore or create a CDS-managed runtime project/profile/container',
      'route /agent-sessions execution to the CDS-managed official SDK runtime',
      'keep SSH, image, and env handoff as operator/debug fallback only',
    ],
  };
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeAgentResourcePolicy(value: unknown): CdsAgentResourcePolicy {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    cpuCores: clampNumber(raw.cpuCores, 2, 0.25, 8),
    memoryMb: Math.round(clampNumber(raw.memoryMb, 4096, 512, 32768)),
    timeoutSeconds: Math.round(clampNumber(raw.timeoutSeconds, 900, 30, 7200)),
    networkPolicy: normalizeAgentNetworkPolicy(raw.networkPolicy),
    autoCleanupMinutes: Math.round(clampNumber(raw.autoCleanupMinutes, 30, 5, 1440)),
  };
}

function normalizeAgentNetworkPolicy(value: unknown): CdsAgentResourcePolicy['networkPolicy'] {
  return value === 'egress-only' || value === 'open' || value === 'restricted' ? value : 'restricted';
}

function resolveAgentMaxTurns(content: string): number {
  const text = content || '';
  return (
    text.includes('创建 PR')
    || text.includes('提交 PR')
    || /create pr/i.test(text)
    || /pull request/i.test(text)
    || text.includes('巡检')
    || text.includes('修复')
    || /review/i.test(text)
  ) ? 40 : 18;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function splitText(value: string): string[] {
  const parts: string[] = [];
  for (let i = 0; i < value.length; i += 12) {
    parts.push(value.slice(i, i + 12));
  }
  return parts;
}

function extractBearerToken(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : undefined;
}

/**
 * 派生容器 slug。规则（PR #529 Bugbot MEDIUM 修复）：
 *
 *   1. 小写 + 非 [a-z0-9-] 替换成 `-`
 *   2. 折叠连续 `-` → 单个 `-`
 *   3. 去掉首尾 `-`
 *   4. 截到 22 字（留出空间给 host.id 后缀）
 *   5. **始终**追加 host.id 前 8 字 —— 这样两个名字只差一个被 strip 的字符
 *      （`test!` vs `test@`，都 sanitize 成 `test`）也不会撞同一个容器名，
 *      避免第二次 deploy 静默 `docker rm -f` 第一台 host 的容器
 *   6. 整体 sanitize 后空串 → 退化成 `host-{id前8}`
 *
 * 输出符合 `isSafeContainerSlug`（仅 [a-z0-9-]，不以 `-` 开头/结尾，无 `--`）。
 */
export function deriveContainerSlug(name: string, hostId: string): string {
  const idSuffix = hostId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8);
  // 注意 slice 必须在 trim 之后再做一次 trailing-`-` 清理 —— 否则像
  // `my-production-sandbox-server` 这种 28 字名字 slice(0, 22) 会卡在
  // `my-production-sandbox-` 留下尾部 `-`，与后面的 `-${idSuffix}` 拼成
  // `--`，被 isSafeContainerSlug reject 导致部署直接 throw。
  // （PR #529 Bugbot MEDIUM）
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 22)
    .replace(/-+$/g, '');
  if (!base) return idSuffix ? `host-${idSuffix}` : 'sidecar';
  return idSuffix ? `${base}-${idSuffix}` : base;
}

function isActiveStatus(status: ServiceDeployment['status']): boolean {
  return ['pending', 'connecting', 'installing', 'verifying', 'registering'].includes(status);
}

function isTerminal(status: ServiceDeployment['status']): boolean {
  return status === 'running' || status === 'failed';
}

function stripLogs(d: ServiceDeployment): Omit<ServiceDeployment, 'logs'> & { logCount: number } {
  const { logs, ...rest } = d;
  return { ...rest, logCount: logs.length };
}

/**
 * 从部署日志反推容器对外端口 —— v1 用日志里 docker run 的 -p X:X 串。
 * 后续可以把 port 直接写到 ServiceDeployment 字段，省掉这段反向解析。
 */
function extractPortFromLogs(d: ServiceDeployment): number | null {
  const re = /-p\s+(\d+):\d+/;
  for (let i = d.logs.length - 1; i >= 0; i--) {
    const match = d.logs[i].message.match(re);
    if (match) return Number(match[1]);
  }
  return null;
}
