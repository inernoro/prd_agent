import { createWebhookBranchCleanup } from '../services/webhook-branch-cleanup.js';
import { notifyDispatch, SelfUpdateDeferredError } from '../services/webhook-maintenance-retry.js';
/**
 * GitHub webhook receiver + GitHub App integration endpoints.
 *
 * Mounted at /api so the public webhook URL is
 * `https://<cds>/api/github/webhook`. Relies on a raw-body middleware
 * installed in `server.ts` (before `express.json()`) that writes the
 * unparsed body to `req.rawBody` — we need the exact bytes GitHub
 * signed, not the re-serialized JSON.
 *
 * Endpoints:
 *   POST /api/github/webhook
 *     GitHub-facing webhook receiver. Verifies signature, dispatches
 *     the event, and optionally kicks off a branch deploy.
 *
 *   GET /api/github/app
 *     Whether the GitHub App is configured + the install URL.
 *
 *   GET /api/github/installations
 *     List installations (used by the Settings page for linking).
 *
 *   GET /api/github/installations/:id/repos
 *     List repos accessible to an installation.
 *
 *   POST /api/projects/:id/github/link
 *     Link a project to an (installationId, repoFullName) pair.
 *
 *   DELETE /api/projects/:id/github/link
 *     Remove the link.
 */

import { Router, type Request, type Response as ExpressResponse } from 'express';
import { randomUUID } from 'node:crypto';
import {
  WEBHOOK_SUPPORTED_EVENTS,
  WebhookNoiseCounter,
  classifyWebhookNoise,
  type WebhookNoiseStats,
} from '../services/github-webhook-noise.js';
import { wakeArtifactWaitersAfterWorkflow } from '../services/artifact-admission-wait.js';
import type { BranchOperationCoordinator } from '../services/branch-operation-coordinator.js';
import type { StateService } from '../services/state.js';
import { projectIdentityResponse, projectIdentityActorFromRequest } from '../services/project-identity-history.js';
import type { GithubWebhookDelivery, GithubAppWhitelistSettings } from '../types.js';
import type { WorktreeService } from '../services/worktree.js';
import type { IShellExecutor, CdsConfig, OperationLog } from '../types.js';
import type { ServerEventLogSink } from '../services/server-event-log-store.js';
import {
  GitHubAppClient,
  buildInstallUrl,
  verifyWebhookSignature,
} from '../services/github-app-client.js';
import {
  GitHubWebhookDispatcher,
  type WebhookDispatchResult,
  type GitHubWorkflowRunEvent,
} from '../services/github-webhook-dispatcher.js';
import {
  evaluateGitHubOwner,
  ownerFromRepoFullName,
  summarizeGithubOwners,
} from '../services/github-app-whitelist.js';
import {
  DEFAULT_TEMPLATE_BODY,
  buildDashboardUrl,
  buildPreviewUrlForProject,
  buildTemplateVariables,
  renderTemplate,
} from '../services/comment-template.js';
import { broadcastSelfStatus } from './branches.js';
import { CheckRunRunner } from '../services/check-run-runner.js';
import { isMachineCaller } from '../services/machine-caller.js';
// 授权判据与 projects 路由共用同一处：这个路由改的是**项目**（绑/解绑仓库），
// 判「这把钥匙能不能碰这个项目」的逻辑抄第二份，就是这个 PR 反复栽的那个跟头。
import { assertProjectAccess } from './projects.js';
import { resolveProjectScope } from '../services/project-scope.js';
import type { PlanningGithubObserver } from '../services/engineering-planning-pull-requests.js';

export interface GitHubWebhookRouterDeps {
  stateService: StateService;
  branchOperationCoordinator?: BranchOperationCoordinator;
  /** Receives repository facts only after the existing signature and owner gates. */
  observePlanningGithubEvent?: PlanningGithubObserver;
  /**
   * 发布中心「自动发布规则」的触发钩子，由 server 接 ScheduledJobService.runPushRules。
   * 不接就等于整条规则链路静默失效，所以 tests/services 有一条接线守卫盯着。
   */
  runPushRules?: (ctx: {
    projectId: string;
    branch: string;
    event: 'push' | 'pr-open';
    changedPaths: string[];
    /** 本次 push 的 commit。路径过滤按它判，发布也必须钉在它上面。 */
    commitSha?: string;
  }) => Promise<number>;
  worktreeService: WorktreeService;
  shell: IShellExecutor;
  config: CdsConfig;
  /** Optional override for tests — production sets it from the App config. */
  githubApp?: GitHubAppClient | null;
  /**
   * Internal deploy dispatcher. Called after a successful webhook to
   * trigger `POST /api/branches/:id/deploy` without re-implementing the
   * full deploy pipeline. In production this is a localhost HTTP call
   * with the X-CDS-Internal header that bypasses cookie auth. Injected
   * so tests can observe without spinning a full Express server.
   */
  dispatchDeploy?: (branchId: string, commitSha: string) => Promise<void>;
  /** Optional persistent diagnostics sink. Used for webhook lifecycle breadcrumbs beyond the in-state ring buffer. */
  serverEventLogStore?: ServerEventLogSink | null;
}

/**
 * Build a request type so we can type `req.rawBody` without augmenting
 * the Express global.
 */
type RawBodyRequest = Request & { rawBody?: Buffer };

/**
 * Events the dispatcher actively reacts to (creates/refreshes branches,
 * posts comments, runs slash commands, etc.). Anything outside this set
 * is routed through a cheap ack path that skips the dispatcher entirely
 * — avoids running parse/validate work for events CDS can't action.
 *
 * Kept in sync with the switch in GitHubWebhookDispatcher.handle().
 */
// 事件清单与噪声判定的唯一定义在 services/github-webhook-noise.ts（2026-09-08 收敛），
// 路由只引用，避免「清单一份、dispatcher 一份」各自漂移。
const SUPPORTED_EVENTS = WEBHOOK_SUPPORTED_EVENTS;

// Only this router can attest to a signed no-op. Request headers, activity
// suppression and the more general HTTP-log filter are not audit permissions.
const countedCiAcks = new WeakSet<ExpressResponse>();
export function isCountedCiAck(res: ExpressResponse): boolean {
  return res.statusCode === 200 && countedCiAcks.has(res);
}

/**
 * Deploy dispatch dedup window. When a GitHub App is subscribed to
 * many events (or GitHub retries a delivery because we returned a
 * non-2xx), the SAME (branchId, commitSha) can arrive as a push AND
 * as a check_run.rerequested within seconds. Without dedup the build
 * fires twice back-to-back, tearing down containers the first build
 * just started. We remember recent dispatches and skip duplicates
 * within the window. Slash commands (`/cds redeploy`) bypass this
 * because they go through a separate code path.
 */
const DEPLOY_DEDUP_WINDOW_MS = 30_000;
const recentDeployDispatches = new Map<string, number>();

function shouldSkipDuplicateDispatch(state: StateService, branchId: string, commitSha: string, eventName: string): boolean {
  const key = `${branchId}:${commitSha}`;
  const now = Date.now();
  // 重启会清空内存表。保留原有短窗口，之后仅拦截在途任务和运行版本的重复推送。
  // 用户在 GitHub 主动重跑已结束的检查仍可发起新部署。
  const branch = state.getBranch(branchId);
  if (branch?.lastDeployDispatchStatus === 'accepted' && branch.lastDeployDispatchCommitSha === commitSha) {
    if (now - Date.parse(branch.lastDeployDispatchAt ?? '') < DEPLOY_DEDUP_WINDOW_MS) return true;
    const run = branch.lastDeploymentRunId && state.getDeploymentRun(branch.lastDeploymentRunId);
    if (run && !run.profileId && run.projectId === branch.projectId && run.branchId === branchId
      && run.commitSha === commitSha && run.status !== 'failed' && run.status !== 'cancelled'
      && (run.status !== 'running' || (eventName === 'push' && branch.status === 'running' && branch.githubCommitSha === commitSha))) return true;
  }
  // Tidy stale entries so the map doesn't grow unbounded on a chatty
  // install (one entry per push over the service's lifetime).
  for (const [k, ts] of recentDeployDispatches) {
    if (now - ts > DEPLOY_DEDUP_WINDOW_MS * 2) {
      recentDeployDispatches.delete(k);
    }
  }
  const prev = recentDeployDispatches.get(key);
  if (prev && now - prev < DEPLOY_DEDUP_WINDOW_MS) return true;
  recentDeployDispatches.set(key, now);
  return false;
}

/** Test-only: reset dedup state between cases so they don't leak. */
export function __resetWebhookDedupForTests(): void {
  recentDeployDispatches.clear();
  cdsHostBranchCache = null;
}

/**
 * CDS 进程当前 checkout 的分支(用于判断 push 事件是否影响"我"的 self-status)。
 *
 * 启动后基本不变(self-update 切分支会重启进程),所以只在第一次 push 时探测,
 * 之后命中内存缓存。失败 → null,broadcast 简单跳过(对 GlobalUpdateBadge 无副作用,
 * 用户最多看到角标稍微滞后一点)。
 */
let cdsHostBranchCache: string | null = null;

/**
 * 噪声计数器（2026-09-08）：被廉价 ack 的投递只在内存计数，按需聚合上报。
 * 路由创建时接上 serverEventLogStore；healthz / perf-health 通过
 * getWebhookNoiseStats 读数。
 */
let activeNoiseCounter: WebhookNoiseCounter | null = null;
export function getWebhookNoiseStats(): WebhookNoiseStats | null {
  return activeNoiseCounter ? activeNoiseCounter.stats() : null;
}
async function getCdsHostBranch(
  shell: IShellExecutor,
  repoRoot: string,
): Promise<string | null> {
  if (cdsHostBranchCache !== null) return cdsHostBranchCache;
  try {
    const r = await shell.exec('git rev-parse --abbrev-ref HEAD', {
      cwd: repoRoot,
      timeout: 5_000,
    });
    if (r.exitCode === 0) {
      const branch = r.stdout.trim();
      if (branch) {
        cdsHostBranchCache = branch;
        return branch;
      }
    }
  } catch {
    /* 探测失败容忍 — 见函数 doc */
  }
  return null;
}

export function createGithubWebhookRouter(deps: GitHubWebhookRouterDeps): Router {
  const router = Router();
  const {
    stateService,
    worktreeService,
    shell,
    config,
    githubApp,
    dispatchDeploy,
    serverEventLogStore,
    runPushRules,
  } = deps;

  const dispatchCleanup = createWebhookBranchCleanup(
    stateService, serverEventLogStore,
    id => defaultLocalhostStop(config, stateService, id),
    (id, revision) => defaultLocalhostBranchDelete(config, stateService, id, revision),
  );

  const dispatcher = new GitHubWebhookDispatcher({
    stateService,
    worktreeService,
    shell,
    config,
    githubApp: githubApp || undefined,
    serverEventLogStore,
    runPushRules,
  });

  async function observePlanning(eventName: string, payload: unknown, deliveryId?: string) {
    try {
      await deps.observePlanningGithubEvent?.(eventName, payload, deliveryId);
    } catch (error) {
      console.warn(`[webhook] 工程规划 PR 同步失败 (${deliveryId || eventName}):`, (error as Error).message);
    }
  }

  // 2026-07-23: 部署派发失败时向 GitHub 写一个已完结的 failure check run。
  // 派发失败发生在部署路由的 ensureOpen 之前，此前 GitHub 上该 commit 连
  // "CDS Deploy" 条目都没有——push 后彻底静默，用户以为 CDS 没收到。
  const checkRunRunner = githubApp
    ? new CheckRunRunner({ stateService, githubApp, config })
    : undefined;

  const noiseCounter = new WebhookNoiseCounter({
    report: ({ suppressed, durationMs, byEvent }) => {
      serverEventLogStore?.record({
        category: 'system',
        severity: 'info',
        source: 'github-webhook',
        action: 'github.webhook.noise-suppressed',
        // 带上这批仍然花掉的 master 时间：廉价 ack 不写 HTTP 日志，
        // 光看日志口径会把「不再观测」误读成「不再耗时」。
        message: `已廉价 ack ${suppressed} 条 CI 噪声投递（不落投递日志 / 不写事件 / 不记 HTTP 日志），这批仍占用 master ${Math.round(durationMs)} ms`,
        details: { suppressed, durationMs, byEvent },
      });
    },
  });
  activeNoiseCounter = noiseCounter;

  // ── POST /api/github/webhook ───────────────────────────────────────
  router.post('/github/webhook', async (req: RawBodyRequest, res) => {
    // 2026-05-07 webhook 投递日志(用户反馈"需要看到每次 hook 详情"):
    // closure 变量 + res.on('finish') 监听响应完成事件。各响应路径(早退/成功/异常)
    // 不需要重新缩进 handler body,只在关键点更新 outcome,最后统一 record。
    // record 调用包 try/catch,失败绝不影响 webhook 主链路 / GitHub 重试。
    const startedAt = Date.now();
    const recordId = randomUUID();
    const headerEvent = req.headers['x-github-event'] as string | undefined;
    const headerDelivery = req.headers['x-github-delivery'] as string | undefined;
    const outcome: {
      signatureValid: boolean;
      dispatchAction: GithubWebhookDelivery['dispatchAction'];
      dispatchReason?: string;
      repoFullName?: string;
      ref?: string;
      commitSha?: string;
      commitMessage?: string;
      actor?: string;
      actorAvatarUrl?: string;
      githubOwner?: string;
      githubWhitelistDecision?: GithubWebhookDelivery['githubWhitelistDecision'];
      githubWhitelistCommentPosted?: boolean;
      branchId?: string;
      deployDispatched?: boolean;
      deployDispatchError?: string;
      deployDedupSkipped?: boolean;
      selfStatusBroadcast?: boolean;
      payloadSnippet?: string;
      error?: string;
      /** 廉价 ack：不落投递日志、不写服务器事件、不记 HTTP 日志，只进噪声计数器 */
      cheapAck?: boolean;
    } = {
      signatureValid: false,
      dispatchAction: 'error',
      dispatchReason: 'init',
      githubWhitelistDecision: 'not-evaluated',
    };
    res.on('finish', () => {
      if (outcome.cheapAck) return;
      try {
        const delivery: GithubWebhookDelivery = {
          id: recordId,
          receivedAt: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          deliveryId: headerDelivery,
          event: headerEvent || 'unknown',
          ...outcome,
        };
        stateService.recordGithubWebhookDelivery(delivery);
        serverEventLogStore?.record({
          category: 'system',
          severity: outcome.dispatchAction === 'error' ? 'error' : 'info',
          source: 'github-webhook',
          action: 'github.webhook.delivery',
          message: `${delivery.event}: ${delivery.dispatchAction}${delivery.dispatchReason ? ` - ${delivery.dispatchReason}` : ''}`,
          projectId: outcome.branchId ? stateService.getBranch(outcome.branchId)?.projectId : undefined,
          branchId: outcome.branchId,
          details: {
            id: delivery.id,
            deliveryId: delivery.deliveryId,
            event: delivery.event,
            repoFullName: delivery.repoFullName,
            ref: delivery.ref,
            commitSha: delivery.commitSha,
            actor: delivery.actor,
            signatureValid: delivery.signatureValid,
            dispatchAction: delivery.dispatchAction,
            dispatchReason: delivery.dispatchReason,
            deployDispatched: delivery.deployDispatched,
            deployDedupSkipped: delivery.deployDedupSkipped,
            durationMs: delivery.durationMs,
          },
          error: delivery.error ? { message: delivery.error } : undefined,
        });
      } catch (recErr) {
        // eslint-disable-next-line no-console
        console.warn('[webhook] record delivery failed:', (recErr as Error).message);
      }
    });

    const githubAppConfig = config.githubApp;
    if (!githubAppConfig) {
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'not_configured';
      res.status(503).json({
        error: 'not_configured',
        message: 'GitHub App webhook not configured (CDS_GITHUB_APP_ID et al. missing).',
      });
      return;
    }

    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    const eventName = req.headers['x-github-event'] as string | undefined;
    const deliveryId = req.headers['x-github-delivery'] as string | undefined;

    if (!eventName) {
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'missing X-GitHub-Event header';
      res.status(400).json({ error: 'missing_event_header' });
      return;
    }
    const rawBody = req.rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'missing raw body (route mount order broken)';
      res.status(400).json({
        error: 'missing_raw_body',
        message: 'Raw body unavailable — webhook route must be mounted before express.json().',
      });
      return;
    }

    const verified = verifyWebhookSignature(rawBody, signature, githubAppConfig.webhookSecret);
    outcome.signatureValid = verified;
    if (!verified) {
      // eslint-disable-next-line no-console
      console.warn(`[webhook] signature verification failed (delivery=${deliveryId || '?'})`);
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'HMAC 验签失败';
      res.status(401).json({ error: 'invalid_signature' });
      return;
    }

    // Stash the event name on res.locals so the activity middleware can
    // render a finer-grained label (e.g. "GitHub Webhook · push" vs
    // "GitHub Webhook · check_run"). Must come before any early-return
    // below so the label is set even on noise-filtered events.
    (res.locals as { cdsGithubEvent?: string }).cdsGithubEvent = eventName;

    // ── Noise filter ─────────────────────────────────────────────────
    // If a user subscribes the GitHub App to "all events", a single
    // push can flood CDS with check_suite / workflow_run / status /
    // pull_request_review / ... deliveries. We don't act on any of
    // those, so short-circuit before the dispatcher and tell the
    // activity stream to skip the entry so the operator's monitor
    // isn't drowned out. Signature verification runs first, so this
    // path still requires a valid HMAC.
    if (!SUPPORTED_EVENTS.has(eventName)) {
      outcome.dispatchAction = 'ignored';
      outcome.dispatchReason = `event '${eventName}' 不在 CDS 处理范围(只处理 push / pull_request / check_run / workflow_run / delete / issue_comment / release 等类),已 ack 不动作`;
      // 2026-09-08：噪声只计数，不落任何一层日志（此前每条都 state 全量 save +
      // 服务器事件 + 离机审计 + HTTP 日志，8678 条/12h 占 master 一成时间）。
      outcome.cheapAck = true;
      noiseCounter.note(eventName, undefined, Date.now() - startedAt);
      // Inside the verified, unsupported-event return only. If any of these
      // events acquires a handler it automatically gets ordinary audit again.
      if (eventName === 'workflow_job' || eventName === 'check_suite' || eventName === 'status') {
        countedCiAcks.add(res);
      }
      res.locals.cdsSkipHttpLog = true;
      res.setHeader('X-CDS-Suppress-Activity', '1');
      res.json({
        ok: true,
        event: eventName,
        delivery: deliveryId,
        action: 'ignored-unsubscribed',
        message: `Event '${eventName}' not handled by CDS; acknowledged without dispatch.`,
      });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf-8'));
    } catch (err) {
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'invalid JSON body';
      outcome.error = (err as Error).message;
      res.status(400).json({ error: 'invalid_json', message: (err as Error).message });
      return;
    }

    // 从 payload 抽取展示字段 — 各 event 形态不同,缺字段时不抛错
    try {
      const p = payload as {
        repository?: { full_name?: string };
        installation?: { account?: { login?: string } };
        ref?: string;
        head_commit?: { id?: string; message?: string };
        workflow_run?: GitHubWorkflowRunEvent['workflow_run'];
        after?: string;
        pull_request?: { head?: { sha?: string; ref?: string }; title?: string };
        sender?: { login?: string; avatar_url?: string };
      };
      outcome.repoFullName = p.repository?.full_name;
      outcome.githubOwner = ownerFromRepoFullName(p.repository?.full_name) || p.installation?.account?.login;
      const run = eventName === 'workflow_run' ? p.workflow_run : undefined;
      outcome.ref = p.ref || p.pull_request?.head?.ref || (run?.head_branch ? `refs/heads/${run.head_branch}` : undefined);
      const sha = p.head_commit?.id || p.after || p.pull_request?.head?.sha || run?.head_sha;
      outcome.commitSha = sha ? sha.slice(0, 7) : undefined;
      outcome.commitMessage = (p.head_commit?.message || p.pull_request?.title || '').slice(0, 200);
      outcome.actor = p.sender?.login;
      outcome.actorAvatarUrl = p.sender?.avatar_url;
      // payload 截断到 4KB(详情面板可展开)
      const payloadStr = JSON.stringify(payload);
      outcome.payloadSnippet = payloadStr.length > 4096 ? payloadStr.slice(0, 4096) + '…[truncated]' : payloadStr;
    } catch { /* swallow — 抽字段失败不阻断 */ }

    // 受支持的事件里也有大半是不触发动作的 action（check_run.created/completed、
    // workflow_run.requested/in_progress …），与 dispatcher 的判定同源，同样廉价 ack。
    const noiseVerdict = classifyWebhookNoise(eventName, payload);
    if (noiseVerdict.noise) {
      if (eventName === 'check_run' && deps.observePlanningGithubEvent && outcome.repoFullName
        && evaluateGitHubOwner({ repoFullName: outcome.repoFullName, owner: outcome.githubOwner }, stateService.getGithubAppWhitelist()).allowed) {
        await observePlanning(eventName, payload, deliveryId);
      }
      outcome.dispatchAction = 'ignored';
      outcome.dispatchReason = noiseVerdict.reason || 'noise';
      outcome.cheapAck = true;
      noiseCounter.note(eventName, String((payload as { action?: unknown })?.action || ''), Date.now() - startedAt);
      res.locals.cdsSkipHttpLog = true;
      res.setHeader('X-CDS-Suppress-Activity', '1');
      res.json({
        ok: true,
        event: eventName,
        delivery: deliveryId,
        action: 'ignored-noise',
        message: noiseVerdict.reason,
      });
      return;
    }

    if (eventName !== 'ping') {
      const whitelistDecision = evaluateGitHubOwner(
        { repoFullName: outcome.repoFullName, owner: outcome.githubOwner },
        stateService.getGithubAppWhitelist(),
      );
      outcome.githubOwner = whitelistDecision.owner || outcome.githubOwner;
      outcome.githubWhitelistDecision = whitelistDecision.allowed ? 'allowed' : 'blocked';
      if (!whitelistDecision.allowed) {
        outcome.dispatchAction = 'ignored';
        outcome.dispatchReason = whitelistDecision.reason;
        outcome.githubWhitelistCommentPosted = await maybePostWhitelistBlockedComment(
          githubApp || undefined,
          payload,
          whitelistDecision.owner,
          whitelistDecision.reason,
        );
        res.json({
          ok: true,
          event: eventName,
          delivery: deliveryId,
          action: 'ignored-github-owner-not-allowed',
          owner: whitelistDecision.owner,
          message: whitelistDecision.reason,
          commentPosted: outcome.githubWhitelistCommentPosted,
        });
        return;
      }
    }

    if (deps.observePlanningGithubEvent && (eventName === 'pull_request' || eventName === 'check_run')) {
      await observePlanning(eventName, payload, deliveryId);
    }

    let result: WebhookDispatchResult;
    try {
      result = await dispatcher.handle(eventName, payload);
    } catch (err) {
      // Return 200 on dispatcher failure so GitHub DOES NOT retry the
      // delivery. A retry storm (5xx → GitHub re-POSTs every few
      // minutes for up to 8 hours) was visibly rebuilding the user's
      // app in a loop. The error is still recorded server-side so an
      // operator can grep it. Also persist the error body as a 200 so
      // the Dashboard activity entry surfaces the failure clearly.
      // eslint-disable-next-line no-console
      console.error(
        `[webhook] dispatch error event=${eventName} delivery=${deliveryId || '?'}:`,
        err,
      );
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'dispatcher 抛错';
      outcome.error = (err as Error).message;
      res.status(200).json({
        ok: false,
        event: eventName,
        delivery: deliveryId,
        error: 'dispatch_error',
        message: (err as Error).message,
      });
      return;
    }

    if (eventName === 'workflow_run' && deps.branchOperationCoordinator && config.mode !== 'executor') {
      try {
        wakeArtifactWaitersAfterWorkflow(deps.branchOperationCoordinator, stateService, payload as GitHubWorkflowRunEvent);
      } catch {
        // 提前复核异常时仍保留原巡检和 dispatcher 已返回的正常部署请求。
        console.warn(`[webhook] 镜像等待复核调度失败，等待巡检 (delivery=${deliveryId || '?'})`);
      }
    }

    /*
     * 逐项目分发时某个项目抛了错：dispatcher 已把它兜成一条结果、其余项目照常跑完
     * （见 runPerProject）。但**失败必须仍然看得见**——这条响应契约的本意是「不回
     * 500 让 GitHub 重投，同时把失败摆出来」，只保住前一半就是把契约削弱了。
     *
     * 只记下失败，**不能就此返回**（2026-09-02 Codex P1，同一处第二次栽）：没炸的
     * 那些项目已经把 deployRequest / 停容器 / 删分支的请求算出来了，早退等于把它们
     * 的载荷丢在这儿——分支建好了却没人部署、容器该停没人停，而响应里还把它们计进
     * `handled`。第一次是路由只消费主结果，这次是错误分支绕过了那几个循环，形状同
     * 一个（predicate-and-wiring-discipline 形状 2：链路只建一半）。
     * 所以照常跑完全部派发，最后再用失败的形状回包。
     */
    const failedResults = [result, ...(result.fanout || [])]
      .filter((r) => r.action === 'project-dispatch-failed');
    const dispatchFailureReason = failedResults.map((r) => r.message).join('；');

    // dispatcher 返回 → 决定 outcome.dispatchAction
    outcome.branchId = result.branchId || result.deployRequest?.branchId;
    if (result.deployRequest) {
      outcome.dispatchAction = 'deploy';
      outcome.dispatchReason = `deploy ${result.deployRequest.branchId}@${result.deployRequest.commitSha.slice(0, 7)}`;
    } else if (result.action === 'branch-created') {
      outcome.dispatchAction = 'branch-created';
      outcome.dispatchReason = result.message || 'branch created';
    } else if (result.action === 'ignored-event' || result.action === 'ignored-ping') {
      outcome.dispatchAction = 'ignored';
      outcome.dispatchReason = result.message || result.action;
    } else {
      outcome.dispatchAction = 'skipped';
      outcome.dispatchReason = result.message || result.action || '无 deploy / 无 stop';
    }

    // 有项目炸了就把投递记录写成 error —— 放在判定链之后，否则会被上面的分支覆盖掉。
    if (failedResults.length > 0) {
      outcome.dispatchAction = 'error';
      outcome.dispatchReason = 'dispatcher 抛错';
      outcome.error = dispatchFailureReason;
    }

    // Kick off the deploy asynchronously. The webhook response is sent
    // back to GitHub within the GitHub 10s timeout regardless of how
    // long the build takes.
    //
    // Dedup by (branchId, commitSha) within a short window: the same
    // SHA can legitimately arrive twice — once as a `push`, once as a
    // `check_run.rerequested` piggy-backed on our own check-run PATCH,
    // plus any GitHub retries. Building twice tears down the first
    // build's containers mid-flight and doubles the user's wait. The
    // /cds redeploy slash command doesn't go through this branch (it
    // posts directly from runSlashCommand), so explicit redeploys are
    // unaffected.
    let deployDedupSkipped = false;
    let deployQueued = false;
    // 一仓多项目分发（2026-09-01）：同一个仓库下每个被波及的项目都会各自产生一条
    // deployRequest。派发逻辑因此抽成一个函数、对主结果与 fanout 一视同仁 —— 少了
    // 这一层循环，第二个项目就会「分支建好了、却没人替它部署」，那是比收不到事件
    // 更难发现的一种半接线（predicate-and-wiring-discipline 形状 2）。
    let fanoutDeployDispatched = 0;
    let fanoutDeployFailed = 0;
    let fanoutDeployQueued = 0;
    const runDeployDispatch = async (
      request: { branchId: string; commitSha: string },
      isPrimary: boolean,
    ): Promise<void> => {
      const reportQueued = () => {
        if (!isPrimary) { fanoutDeployQueued += 1; return; }
        deployQueued = true;
        outcome.deployDispatched = false;
        if (failedResults.length === 0) {
          outcome.dispatchAction = 'queued';
          outcome.dispatchReason = 'CDS 自更新中，部署已排队，结束后自动补发（最多 3 次/30 分钟）';
        }
      };
      const existing = stateService.getBranch(request.branchId);
      if (existing?.maintenanceDeferredDeploy?.commitSha === request.commitSha
        && existing.lastDeployDispatchCommitSha === request.commitSha) {
        if (isPrimary) deployDedupSkipped = outcome.deployDedupSkipped = true;
        reportQueued();
        return;
      }
      if (shouldSkipDuplicateDispatch(stateService, request.branchId, request.commitSha, eventName)) {
        // outcome.* 描述的是**主结果**这一条链路；fanout 的成败另计，绝不覆盖它，
        // 否则第二个项目的一次去重会把主项目的投递记录写成「跳过」。
        if (isPrimary) {
          deployDedupSkipped = true;
          outcome.deployDispatched = false;
          outcome.deployDedupSkipped = true;
        }
        // eslint-disable-next-line no-console
        console.log(
          `[webhook] skip duplicate deploy dispatch branch=${request.branchId} sha=${request.commitSha.slice(0, 7)}`,
        );
      } else {
        // Use the injected dispatcher for tests; default to a localhost HTTP
        // call to this same CDS instance.
        const dispatcherFn = dispatchDeploy || defaultLocalhostDeploy(config, stateService);
        try {
          markWebhookDeployDispatch(stateService, request.branchId, request.commitSha, 'dispatching');
          await dispatcherFn(request.branchId, request.commitSha);
          markWebhookDeployDispatch(stateService, request.branchId, request.commitSha, 'accepted');
          if (isPrimary) outcome.deployDispatched = true;
          else fanoutDeployDispatched += 1;
        } catch (err) {
          if (err instanceof SelfUpdateDeferredError) {
            const branch = stateService.getBranch(request.branchId);
            if (branch && branch.lastDeployDispatchCommitSha === request.commitSha && branch.lastDeployDispatchStatus === 'dispatching') {
              const pending = { commitSha: request.commitSha, createdAt: new Date().toISOString(), attempts: 0 };
              branch.maintenanceDeferredDeploy = pending;
              branch.lastDeployDispatchStatus = 'queued';
              branch.lastDeployDispatchError = undefined;
              try {
                stateService.save([{ kind: 'branches', id: request.branchId }]);
                await stateService.flush(branch.projectId);
              } catch {
                const reason = '自更新补发队列保存失败，请在更新结束后手动重试部署';
                if (branch.maintenanceDeferredDeploy === pending) {
                  branch.maintenanceDeferredDeploy = undefined;
                  branch.lastDeployDispatchStatus = 'failed';
                  branch.lastDeployDispatchError = reason;
                  try { stateService.save([{ kind: 'branches', id: request.branchId }]); } catch { /* 保留内存诊断，不把异步异常抛出 Express。 */ }
                  notifyDispatch(branch);
                }
                if (isPrimary) { outcome.deployDispatched = false; outcome.dispatchAction = 'error'; outcome.deployDispatchError = reason; outcome.dispatchReason = reason; }
                else fanoutDeployFailed += 1;
                return;
              }
              if (branch.maintenanceDeferredDeploy === pending) notifyDispatch(branch);
              reportQueued();
            } else if (isPrimary && failedResults.length === 0) {
              outcome.dispatchAction = 'skipped';
              outcome.dispatchReason = '原部署请求已被取代';
            }
            return;
          }
          const message = (err as Error).message;
          if (isPrimary) {
            outcome.deployDispatched = false;
            outcome.deployDispatchError = message;
            outcome.dispatchAction = 'error';
            outcome.dispatchReason = `部署派发失败: ${message}`;
            outcome.error = message;
          } else {
            fanoutDeployFailed += 1;
          }
          markWebhookDeployDispatchFailed(stateService, request.branchId, request.commitSha, message);
          // 把派发失败写成 GitHub 上的红灯（fire-and-forget，绝不阻塞 webhook
          // 10s 响应窗口）。没有这一步，push 后 PR Checks 面板上什么都不出现。
          if (checkRunRunner) {
            const failedBranch = stateService.getBranch(request.branchId);
            if (failedBranch) {
              void checkRunRunner.concludeWithoutDeploy(failedBranch, {
                conclusion: 'failure',
                title: 'Deploy dispatch failed',
                summary: `Webhook 部署未启动: ${message}\n\n部署请求未能到达 CDS 部署端点，构建从未开始。修复后可 push 新 commit 或在 PR 评论 \`/cds redeploy\` 重试。`,
                // 钉住本次被派发的 commit：派发调用挂起期间新 push 可能已刷新
                // entry.githubCommitSha，红灯必须留在真正派发失败的 sha 上
                // （新 push 会触发自己的部署与 check run）（Codex P2）。
                headSha: request.commitSha,
              }).catch(() => { /* best-effort */ });
            }
          }
          // eslint-disable-next-line no-console
          console.error(
            `[webhook] deploy dispatch failed for branch=${request.branchId}:`,
            message,
          );
        }
      }
    };

    if (result.deployRequest) await runDeployDispatch(result.deployRequest, true);
    for (const extra of result.fanout || []) {
      if (extra.deployRequest) await runDeployDispatch(extra.deployRequest, false);
    }

    // PR opened/reopened → post (or refresh) the preview-URL bot comment.
    // PR closed → stop the branch's containers.
    // Fire-and-forget; failures log to stderr, never bubble to the
    // webhook response (GitHub only cares we returned 200 in time).
    if (result.action === 'pr-comment-posted' && result.branchId && githubApp) {
      void postOrUpdatePrComment(
        stateService,
        githubApp,
        config,
        result.branchId,
        payload as { pull_request?: { number: number; html_url?: string; title?: string } },
      ).catch((err) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[webhook] PR comment failed for branch=${result.branchId}:`,
          (err as Error).message,
        );
      });
    }
    /*
     * 清理类副作用必须对**每一条**结果都跑一遍（2026-09-02 Codex P1）。
     *
     * 部署那条早就按 fanout 逐条派发了，停容器 / 墓碑 / 删分支这三条却只读主结果。
     * 一仓多项目之后这就是：第二个项目的容器没人停、分支条目没人删，而且没有任何
     * 报错——dispatcher 把请求算出来了，路由把它丢了。分发器单测只断言载荷，
     * 断不到这一层，所以配套的用例钉在路由上。
     */
    // PR closed → 写一条分支墓碑（previewSlug 为键），让过期分支预览页能区分
    // "已合并到主分支"（引导切主分支）与"已放弃"（跳 PR/commit）。先于 stop/delete
    // 落库即可：墓碑独立于 branch entry，分支随后被删也不受影响。
    const runTombstone = (r: WebhookDispatchResult): void => {
      if (!r.tombstoneRequest) return;
      const tr = r.tombstoneRequest;
      try {
        const tombProject = stateService.getProject(tr.projectId);
        const previewSlug = buildPreviewUrlForProject(null, tr.branch, tombProject, tr.projectId).previewSlug;
        if (previewSlug) {
          stateService.recordRemovedBranch({
            previewSlug,
            branch: tr.branch,
            projectId: tr.projectId,
            reason: tr.reason,
            prNumber: tr.prNumber,
            prUrl: tr.prUrl,
            mergeCommitSha: tr.mergeCommitSha,
            baseRef: tr.baseRef,
            defaultBranch: stateService.getDefaultBranchFor(tr.projectId),
            // 别名/分支 id 兜底匹配键（自定义子域访问 gone 页时 previewSlug 主键查不到）。
            branchId: tr.branchId,
            aliases: tr.aliases,
            removedAt: new Date().toISOString(),
          });
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[webhook] record branch tombstone failed for branch=${tr.branchId}:`,
          (err as Error).message,
        );
      }
    };

    // 主结果与 fanout 同等对待——少了这一步，第二个项目就是「收得到事件、没人替它清理」。
    for (const r of [result, ...(result.fanout || [])]) {
      runTombstone(r);
      if (r.stopRequest) {
        dispatchCleanup(r.stopRequest.branchId, {
          webhookEvent: eventName, deliveryId, dispatchAction: r.action, dispatchReason: r.message,
        }, r.branchDeleteRequest?.branchId === r.stopRequest.branchId);
      }
    }

    // Slash commands — run the command + post a reply comment on the PR.
    // Route-layer handles it so all GitHub API calls sit together, and
    // the dispatcher stays pure (easy to unit-test).
    if (result.slashCommand && githubApp) {
      const sc = result.slashCommand;
      const repoFullName = (payload as { repository?: { full_name: string } })?.repository?.full_name || '';
      void runSlashCommand(
        stateService,
        githubApp,
        config,
        repoFullName,
        sc,
        dispatchDeploy,
      ).catch((err) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[webhook] slash command failed for '${sc.command}':`,
          (err as Error).message,
        );
      });
    }

    // Actions that are pure "received but nothing to do" — same UX as
    // the noise filter above. Keeps the activity stream focused on
    // events that actually moved state.
    if (result.action === 'ignored-event' || result.action === 'ignored-ping') {
      res.setHeader('X-CDS-Suppress-Activity', '1');
    }

    // 2026-05-05:push 命中 CDS 自身当前分支 → 主动 broadcast self-status
    // 给所有 GlobalUpdateBadge SSE 客户端,前端无需轮询即可感知"有新 commit"。
    //
    // 仅当 push 事件 且 ref 解析出的分支等于 CDS 当前分支时才 broadcast,
    // 避免任意分支 push 都触发(无意义的网络/git fetch)。这里等待一次轻量
    // git branch 查询,是为了把 selfStatusBroadcast 精确写入 webhook
    // 投递日志,让用户能区分"左下角更新提示"和"部署派发"两条链路。
    if (eventName === 'push') {
      const pushRef = (payload as { ref?: string })?.ref || '';
      const pushedBranch = pushRef.startsWith('refs/heads/')
        ? pushRef.slice('refs/heads/'.length)
        : '';
      if (pushedBranch) {
        await getCdsHostBranch(shell, config.repoRoot).then((hostBranch) => {
          if (hostBranch && hostBranch === pushedBranch) {
            outcome.selfStatusBroadcast = true;
            return broadcastSelfStatus();
          }
          return undefined;
        }).catch((err) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[webhook] broadcastSelfStatus 失败 (push branch=${pushedBranch}):`,
            (err as Error).message,
          );
        });
      }
    }

    // 派发全部跑完了，这时候才轮到「这次投递整体算成功还是失败」。
    if (failedResults.length > 0) {
      res.status(200).json({
        ok: false,
        event: eventName,
        delivery: deliveryId,
        error: 'dispatch_error',
        message: dispatchFailureReason,
        // 没炸的那些项目已经处理完了，别让调用方以为整条投递都没生效
        handled: [result, ...(result.fanout || [])].length - failedResults.length,
        deployDispatched: Boolean(outcome.deployDispatched),
        deployQueued: deployQueued || undefined,
        fanoutDeployDispatched: fanoutDeployDispatched || undefined,
        fanoutDeployQueued: fanoutDeployQueued || undefined,
        fanoutDeployFailed: fanoutDeployFailed || undefined,
      });
      return;
    }

    res.json({
      ok: true,
      event: eventName,
      delivery: deliveryId,
      action: result.action,
      message: result.message,
      branchId: result.branchId,
      deployDispatched: Boolean(outcome.deployDispatched),
      deployQueued: deployQueued || undefined,
      deployDispatchError: outcome.deployDispatchError,
      deployDedupSkipped: deployDedupSkipped || undefined,
      stopDispatched: Boolean(result.stopRequest),
      slashCommand: result.slashCommand?.command,
      // 一仓多项目：同一次 push 分发到的其它项目。没有 fanout 时这几项不出现，
      // 单项目仓库的响应体与启用前逐字节一致。
      fanoutProjects: result.fanout?.length || undefined,
      fanoutDeployDispatched: fanoutDeployDispatched || undefined,
      fanoutDeployQueued: fanoutDeployQueued || undefined,
      fanoutDeployFailed: fanoutDeployFailed || undefined,
      fanoutActions: result.fanout?.length ? result.fanout.map((item) => item.action) : undefined,
    });
  });

  // ── GET /api/github/app ────────────────────────────────────────────
  router.get('/github/app', (_req, res) => {
    const ghApp = config.githubApp;
    if (!ghApp) {
      res.json({ configured: false });
      return;
    }
    res.json({
      configured: true,
      appId: ghApp.appId,
      appSlug: ghApp.appSlug || null,
      installUrl: buildInstallUrl(ghApp.appSlug),
      publicBaseUrl: config.publicBaseUrl || null,
      webhookUrl: config.publicBaseUrl ? `${config.publicBaseUrl.replace(/\/$/, '')}/api/github/webhook` : null,
    });
  });

  router.get('/cds-system/github/app-whitelist', (_req, res) => {
    const deliveries = stateService.getGithubWebhookDeliveries(200);
    const projects = stateService.getState().projects || [];
    res.json({
      ...stateService.getGithubAppWhitelist(),
      ownerSuggestions: summarizeGithubOwners(deliveries, projects),
    });
  });

  router.put('/cds-system/github/app-whitelist', (req, res) => {
    const body = (req.body || {}) as Partial<GithubAppWhitelistSettings>;
    if (!Array.isArray(body.allowedOwners)) {
      res.status(400).json({ error: 'validation', message: 'allowedOwners 必须是字符串数组' });
      return;
    }
    const invalid = body.allowedOwners.find((owner) => {
      const raw = typeof owner === 'string' ? owner.trim().replace(/^@/, '') : '';
      return !raw || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(raw);
    });
    if (invalid !== undefined) {
      res.status(400).json({
        error: 'validation',
        message: `GitHub owner '${String(invalid)}' 格式不正确`,
      });
      return;
    }
    const settings = stateService.setGithubAppWhitelistOwners(body.allowedOwners);
    res.json({ ...settings, message: 'GitHub App 白名单已更新' });
  });

  // ── GET /api/github/installations ──────────────────────────────────
  router.get('/github/installations', async (_req, res) => {
    if (!githubApp) {
      res.status(503).json({ error: 'not_configured' });
      return;
    }
    try {
      const whitelist = stateService.getGithubAppWhitelist();
      const installations = (await githubApp.listInstallations()).filter((inst) =>
        evaluateGitHubOwner({ owner: inst.account.login }, whitelist).allowed,
      );
      res.json({ installations });
    } catch (err) {
      res.status(500).json({
        error: 'list_installations_failed',
        message: (err as Error).message,
      });
    }
  });

  // ── GET /api/github/installations/:id/repos ────────────────────────
  router.get('/github/installations/:id/repos', async (req, res) => {
    if (!githubApp) {
      res.status(503).json({ error: 'not_configured' });
      return;
    }
    const installationId = parseInt(req.params.id, 10);
    if (!Number.isFinite(installationId)) {
      res.status(400).json({ error: 'invalid_installation_id' });
      return;
    }
    try {
      const whitelist = stateService.getGithubAppWhitelist();
      const repos = (await githubApp.listInstallationRepos(installationId)).filter((repo) =>
        evaluateGitHubOwner({ repoFullName: repo.fullName }, whitelist).allowed,
      );
      res.json({ repos });
    } catch (err) {
      res.status(500).json({
        error: 'list_repos_failed',
        message: (err as Error).message,
      });
    }
  });

  // ── POST /api/projects/:id/github/link ─────────────────────────────
  router.post('/projects/:id/github/link', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    /*
     * 这条路由改的是**目标项目**，所以必须先问「这把钥匙能不能碰它」
     * （2026-09-02 Codex P1）。这个 router 是单独挂载的，鉴权中间件只认出了
     * 调用方是谁，没有做目标项目的授权——于是一把只授权了 A 项目的 `cdsp_` key
     * 可以 POST 到 B 项目把 B 的仓库改掉。本 PR 新加的 `allowShared` 让它连
     * 「已被别人绑走」这道拦截也一并绕过，等于把原有的洞开大了。
     */
    const denied = assertProjectAccess(req as never, project.id);
    if (denied) {
      res.status(denied.status).json(denied.body);
      return;
    }
    const body = (req.body || {}) as Partial<{
      installationId: number;
      repoFullName: string;
      autoDeploy: boolean;
      /** 显式确认「多个项目共用这个仓库」。不带则遇到已绑定一律拦住。 */
      allowShared: boolean;
    }>;
    const installationId = typeof body.installationId === 'number' ? body.installationId : NaN;
    const repoFullName = typeof body.repoFullName === 'string' ? body.repoFullName.trim() : '';
    if (!Number.isFinite(installationId) || !repoFullName) {
      res.status(400).json({
        error: 'validation',
        message: 'installationId (number) 和 repoFullName (string) 都是必填项',
      });
      return;
    }
    // Strict allow-list: GitHub owner/repo names use ASCII alnum plus
    // a handful of safe punctuation. Previous looser regex let through
    // shell/JS meta-characters (single quotes, backticks) which were
    // picked up by the client-side onclick handler and caused XSS.
    // Matches what GitHub itself accepts + what our client-side chip
    // renderer will accept. Caught by Cursor Bugbot #450 round 5.
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoFullName)) {
      res.status(400).json({
        error: 'validation',
        field: 'repoFullName',
        message: 'repoFullName 必须是 "owner/repo" 格式,仅允许字母/数字/点/下划线/短横线',
      });
      return;
    }
    const whitelistDecision = evaluateGitHubOwner(
      { repoFullName },
      stateService.getGithubAppWhitelist(),
    );
    if (!whitelistDecision.allowed) {
      res.status(403).json({
        error: 'github_owner_not_allowed',
        owner: whitelistDecision.owner,
        message: `${whitelistDecision.reason}。请先到 CDS 系统设置 -> GitHub App 白名单加入该组织。`,
      });
      return;
    }
    // 一个仓库喂多个项目（2026-09-02）：默认仍然拦住，因为绝大多数「已被绑定」
    // 都是填错了仓库地址，静默放行等于把误操作变成两个项目抢同一条 push。
    // 但这条路必须走得通 —— 本仓库正是 llmgw / prdagent / cds 三块共处一个 repo。
    // 所以要的是**显式说一声**：带上 allowShared 才放行，并把已在用的项目名回给
    // 调用方，让界面能问「你是要加入，还是填错了」。
    const alreadyLinked = stateService
      .findProjectsByRepoFullName(repoFullName)
      .filter((p) => p.id !== project.id);
    const allowShared = body.allowShared === true;
    if (alreadyLinked.length > 0 && !allowShared) {
      // 机器凭据只知道「被占了、几个」，不给 id 与名字（2026-09-02 Codex P2）：
      // 建项目那条路径上刚修过同一个泄露，这里是同一份判断的第二处——抄两份、
      // 只改一处，是这个 PR 反复栽的那个跟头。
      const machine = isMachineCaller(req);
      res.status(409).json({
        error: 'already_linked',
        message: machine
          ? `${repoFullName} 已经绑定到另外 ${alreadyLinked.length} 个项目`
          : `${repoFullName} 已经绑定到项目 ${alreadyLinked.map((p) => p.name).join('、')}`,
        siblings: machine ? [] : alreadyLinked.map((p) => ({
          id: p.id,
          name: p.name,
          // 已经划了范围的兄弟不会每次推送都重建 —— 确认弹窗要按这个分档说话，
          // 否则在用户拍板的那一刻夸大了后果（2026-09-02 Codex P2）。
          scoped: resolveProjectScope(stateService.getBuildProfilesForProject(p.id)).length > 0,
        })),
        siblingCount: alreadyLinked.length,
        nextStep: '确认要让多个项目共用这个仓库，就带上 allowShared 再试一次；'
          + '推送会按各项目声明的构建范围分发，没声明范围的项目每次推送都会重建。',
      });
      return;
    }
    const autoDeploy = body.autoDeploy === undefined ? true : Boolean(body.autoDeploy);
    stateService.updateProject(project.id, {
      githubInstallationId: installationId,
      githubRepoFullName: repoFullName,
      githubAutoDeploy: autoDeploy,
      githubLinkedAt: new Date().toISOString(),
    }, projectIdentityActorFromRequest(req));
    const updated = stateService.getProject(project.id)!;
    res.json({ project: projectIdentityResponse(updated) });
  });

  // ── POST /api/github/webhook/self-test ─────────────────────────────
  //
  // Synthetic webhook dispatcher — lets the admin exercise the event
  // handler path WITHOUT depending on GitHub actually delivering a
  // webhook. Critical for diagnosing "is slash command flow broken, or
  // is the App just not subscribed to issue_comment?"
  //
  // Request body: { eventName, payload } — same shape GitHub sends.
  // No HMAC verification (auth sits at the outer /api middleware).
  //
  // Returns the dispatcher result + whether deploy/stop/comment
  // actions were triggered. Safe to invoke from Settings UI.
  router.post('/github/webhook/self-test', async (req, res) => {
    if (!config.githubApp) {
      res.status(503).json({ error: 'not_configured', message: 'GitHub App 未配置' });
      return;
    }
    const body = (req.body || {}) as {
      eventName?: string;
      payload?: unknown;
    };
    const eventName = typeof body.eventName === 'string' ? body.eventName : '';
    if (!eventName) {
      res.status(400).json({ error: 'missing_event', message: 'eventName (e.g. "push", "issue_comment") is required' });
      return;
    }
    const payload = body.payload ?? {};
    let result;
    try {
      // dryRun=true: dispatcher parses events & returns what WOULD
      // happen but skips every state mutation (addBranch / worktree
      // create / updateProject / save). This is safe for diagnosing
      // slash commands / signature chain without corrupting state.
      // Caught by Cursor Bugbot #450 round 3.
      result = await dispatcher.handle(eventName, payload, { dryRun: true });
    } catch (err) {
      // Don't leak the stack trace to the client — file paths, module
      // versions, and internal structure help post-auth attackers.
      // Log it server-side for operator access.
      // eslint-disable-next-line no-console
      console.warn(`[webhook/self-test] dispatch error: ${(err as Error).stack || (err as Error).message}`);
      res.status(500).json({
        error: 'dispatch_error',
        message: (err as Error).message,
      });
      return;
    }
    // Neither the dispatcher mutations NOR the post-dispatch
    // side-effects (deploy / stop / PR comment) fire in self-test.
    res.json({
      ok: true,
      event: eventName,
      dryRun: true,
      dispatcherResult: result,
      sideEffectsSimulated: {
        deployDispatch: Boolean(result.deployRequest),
        stopDispatch: Boolean(result.stopRequest),
        prComment: result.action === 'pr-comment-posted',
        slashCommand: result.slashCommand?.command,
      },
    });
  });

  // ── DELETE /api/projects/:id/github/link ───────────────────────────
  router.delete('/projects/:id/github/link', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    // 解绑同样是改目标项目 —— 两条一起判，别只堵一半（同上）
    const denied = assertProjectAccess(req as never, project.id);
    if (denied) {
      res.status(denied.status).json(denied.body);
      return;
    }
    stateService.updateProject(project.id, {
      githubInstallationId: undefined,
      githubRepoFullName: undefined,
      githubAutoDeploy: undefined,
      githubLinkedAt: undefined,
    }, projectIdentityActorFromRequest(req));
    res.json({ ok: true, project: projectIdentityResponse(stateService.getProject(project.id)!) });
  });

  // ── GET /api/cds-system/github/webhook-deliveries ───────────────────
  // 列出最近 N 条 GitHub webhook 投递日志(2026-05-07 用户反馈"需要看到")。
  // ring buffer 上限 200,默认返回 50。倒序(最新在前)。
  router.get('/cds-system/github/webhook-deliveries', (req, res) => {
    // 2026-05-14: 支持 offset / limit 翻页 + buffer 上限提升到 1000。
    // 默认 limit 50，最大 1000；offset 跳过 N 条最新条目读更老的。
    const rawLimit = parseInt((req.query.limit as string) || '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 1000)) : 50;
    const rawOffset = parseInt((req.query.offset as string) || '0', 10);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
    const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
    const repoFullName = typeof req.query.repoFullName === 'string' ? req.query.repoFullName : '';
    const ref = typeof req.query.ref === 'string' ? req.query.ref : '';
    // 2026-06-21: ref 比较必须两端归一化。push 投递的 item.ref 是完整
    // `refs/heads/<branch>`，而 pull_request / check_run / issue_comment 等投递
    // 的 item.ref 是 `pull_request.head.ref`(裸分支名)。前端固定传
    // `refs/heads/<branch>`，旧逻辑只在「item.ref 恰好等于完整 ref」时命中，
    // 导致裸名投递(以及其它没被 dispatcher 打上 branchId 的投递)全部漏掉——
    // 用户表现为「日志永远只有一条」(只剩那条被打了 branchId 的 push)。
    // 旧的 `item.ref === refs/heads/${ref}` 兜底分支因为前端已传完整 ref，
    // 实际比较的是 `refs/heads/refs/heads/<branch>`，永远不成立(死代码)。
    const branchNameOf = (raw?: string): string =>
      (raw || '').replace(/^refs\/heads\//, '');
    const refBranch = branchNameOf(ref);
    // 翻页 + 过滤组合下，简单稳妥的实现：把全量倒序拿出来做过滤、再切窗口；
    // 翻页是用户偶发动作，全量也就 1000 条，O(N) 完全够用。
    const all = stateService.getGithubWebhookDeliveries(1000);
    const filtered = all.filter((item) => {
      const refMatches = !ref || branchNameOf(item.ref) === refBranch;
      const repoMatches = !repoFullName || item.repoFullName === repoFullName;
      if (branchId) {
        if (item.branchId) return item.branchId === branchId;
        // Fallback matching only makes sense when the caller provided
        // repo/ref as extra evidence. A bare branchId query must not return
        // every delivery that simply lacks branchId.
        return Boolean(repoFullName || ref) && repoMatches && refMatches;
      }
      if (!repoMatches) return false;
      if (!refMatches) return false;
      return true;
    });
    const window = filtered.slice(offset, offset + limit);
    const totalAll = (stateService.getState().githubWebhookDeliveries || []).length;
    res.json({
      deliveries: window,
      total: totalAll,
      filteredTotal: filtered.length,
      hasMore: offset + window.length < filtered.length,
      offset,
      limit,
      bufferMax: 1000,
    });
  });

  return router;
}

/**
 * Default deploy dispatcher — does an internal POST to
 * `http://localhost:<masterPort>/api/branches/:id/deploy` with the
 * `X-CDS-Internal: 1` header so it passes any cookie auth middleware.
 * The response body is an SSE stream; we don't read it (deploy events
 * are logged server-side anyway).
 */
function sourceHeadersForBranch(stateService: StateService, branchId: string): Record<string, string> {
  const branch = stateService.getBranch(branchId);
  const headers: Record<string, string> = {
    'X-CDS-Source-Branch-Id': branchId,
  };
  if (branch?.projectId) {
    headers['X-CDS-Source-Project-Id'] = branch.projectId;
  }
  return headers;
}

async function responseErrorSummary(res: Response): Promise<string> {
  let body = '';
  try {
    body = await res.text();
  } catch {
    body = '';
  }
  if (!body) return `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(body) as { error?: string; message?: string; reason?: string };
    const detail = parsed.message || parsed.reason || parsed.error;
    if (detail) return `HTTP ${res.status}: ${detail}`;
  } catch {
    // fall back to the raw body below
  }
  return `HTTP ${res.status}: ${body.slice(0, 240)}`;
}

function drainResponseBody(res: Response): void {
  if (res.body && typeof (res.body as any).getReader === 'function') {
    const reader = (res.body as any).getReader();
    (async () => {
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        /* ignore */
      }
    })();
  }
}

function markWebhookDeployDispatch(
  stateService: StateService,
  branchId: string,
  commitSha: string,
  status: 'dispatching' | 'accepted' | 'failed',
  message?: string,
): void {
  const branch = stateService.getBranch(branchId);
  if (!branch || (status !== 'dispatching' && (branch.lastDeployDispatchCommitSha !== commitSha
    || branch.lastDeployDispatchStatus !== 'dispatching'))) return;
  const ts = new Date().toISOString();
  // 2026-06-23：一次「全新」的 webhook 派发（dispatching）重置重试预算——
  // 钉首次派发时间（age 锚点）+ 归零重试计数，让新 commit 拿到干净的 N 次额度。
  // accepted/failed 是同一轮派发的终态，不动这两个字段。
  if (status === 'dispatching') {
    branch.maintenanceDeferredDeploy = undefined;
    branch.deployDispatchFirstAt = ts;
    branch.deployDispatchRetryCount = 0;
  }
  branch.lastDeployDispatchAt = ts;
  branch.lastDeployDispatchCommitSha = commitSha;
  branch.lastDeployDispatchSource = 'webhook';
  branch.lastDeployDispatchStatus = status;
  branch.lastDeployDispatchError = status === 'failed' ? message : undefined;
  const title = status === 'failed'
    ? 'Webhook 部署派发失败'
    : status === 'accepted'
      ? 'Webhook 部署请求已被部署端点接收'
      : 'Webhook 正在派发部署请求';
  stateService.appendLog(branchId, {
    type: 'build',
    startedAt: ts,
    finishedAt: status === 'dispatching' ? undefined : ts,
    status: status === 'failed' ? 'error' : status === 'accepted' ? 'completed' : 'running',
    events: [{
      step: 'webhook-dispatch',
      status: status === 'failed' ? 'error' : status === 'accepted' ? 'done' : 'running',
      title,
      log: message,
      detail: { commitSha, source: 'webhook', dispatchStatus: status },
      timestamp: ts,
    }],
  });
  // appendLog 写入全局 logs；即使部署端点在两次派发记录之间触发 flush，也要各自持久化。
  stateService.save([{ kind: 'branches', id: branchId }, { kind: 'global' }]);
}

function markWebhookDeployDispatchFailed(stateService: StateService, branchId: string, commitSha: string, message: string): void {
  const branch = stateService.getBranch(branchId);
  if (!branch || branch.lastDeployDispatchCommitSha !== commitSha || branch.lastDeployDispatchStatus !== 'dispatching') return;
  const ts = new Date().toISOString();
  branch.status = 'error';
  branch.errorMessage = `Webhook 部署未启动: ${message}`;
  branch.lastDeployDispatchAt = ts;
  branch.lastDeployDispatchSource = 'webhook';
  branch.lastDeployDispatchStatus = 'failed';
  branch.lastDeployDispatchError = message;
  const opLog: OperationLog = {
    type: 'build',
    startedAt: ts,
    finishedAt: ts,
    status: 'error',
    events: [{
      step: 'webhook-dispatch',
      status: 'error',
      title: 'Webhook 部署未启动',
      log: message,
      timestamp: ts,
    }],
  };
  stateService.appendLog(branchId, opLog);
  stateService.appendActivityLog(branch.projectId || 'default', {
    type: 'deploy-failed',
    branchId,
    branchName: branch.branch,
    actor: 'system:webhook',
    note: `Webhook 部署未启动: ${message.slice(0, 180)}`,
  });
  stateService.save([{ kind: 'branches', id: branchId }, { kind: 'global' }, { kind: 'activityLogs' }]);
}

export function defaultLocalhostDeploy(config: CdsConfig, stateService: StateService): (branchId: string, commitSha: string) => Promise<void> {
  return async (branchId, commitSha) => {
    const url = `http://127.0.0.1:${config.masterPort}/api/branches/${encodeURIComponent(branchId)}/deploy`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CDS-Internal': '1',
        // 2026-05-07 用户反馈"项目活动日志看不出 user 还是 webhook":
        // 内部 HTTP 自调时带 X-CDS-Trigger,actor-resolver 据此返回
        // 'system:webhook',前端 chip 区分手动 vs 自动。
        'X-CDS-Trigger': 'webhook',
        ...sourceHeadersForBranch(stateService, branchId),
      },
      // Pass the triggering commit SHA so the deploy route can stamp it
      // authoritatively instead of racing against concurrent pushes
      // that may have updated the branch entry between dispatch and
      // the route's own re-read. The deploy route falls back to
      // `entry.githubCommitSha` when body.commitSha is missing.
      body: JSON.stringify({ commitSha }),
    });
    if (!res.ok) {
      const body = await res.clone().json().catch(() => null) as { error?: string } | null;
      if (res.status === 503 && body?.error === 'self_update_draining') throw new SelfUpdateDeferredError('CDS 自更新中');
      throw new Error(`POST /api/branches/${branchId}/deploy -> ${await responseErrorSummary(res)}`);
    }
    // Drain the SSE stream so Node doesn't complain about unhandled
    // socket errors. We don't care about the events here — the deploy
    // route already persists logs and updates branch state.
    drainResponseBody(res);
  };
}

/**
 * DELETE /api/branches/:id —— 2026-05-07 GitHub branch 被远端删除时调,
 * 收到停止完成回执、复核分支身份后才发出，保留删除流直到实际终态。
 */
async function defaultLocalhostBranchDelete(config: CdsConfig, stateService: StateService, branchId: string, revision: string): Promise<void> {
  const url = `http://127.0.0.1:${config.masterPort}/api/branches/${encodeURIComponent(branchId)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'X-CDS-Internal': '1',
      'X-CDS-Trigger': 'webhook',
      'X-CDS-Cleanup-Revision': revision,
      ...sourceHeadersForBranch(stateService, branchId),
    },
  });
  // 404 = entry 已经被别的路径(手动操作 / 上一次 webhook)清掉了,幂等 OK
  if (!res.ok && res.status !== 404) {
    throw new Error(`DELETE /api/branches/${branchId} -> ${await responseErrorSummary(res)}`);
  }
  if (res.status === 404) { drainResponseBody(res); return; }
  // DELETE 的结果在 SSE 终态，HTTP 200 仅表示已接收请求。
  const body = (await res.text()).replace(/\r\n/g, '\n');
  // 只接受完整帧。连接在半个 complete 中断时不可当作已完成。
  const terminal = body.split(/\n\n+/).slice(0, -1).filter(frame => /^event: *(error|complete) *$/m.test(frame));
  if (terminal.some(frame => /^event: *error *$/m.test(frame))) {
    throw new Error('分支删除返回错误事件，请查看删除操作日志');
  }
  const payload = terminal[0]?.match(/^data: *(.*)$/m)?.[1];
  if (!payload || typeof JSON.parse(payload)?.message !== 'string') {
    throw new Error('分支删除缺少有效终态，请核对分支状态');
  }
}

async function defaultLocalhostStop(config: CdsConfig, stateService: StateService, branchId: string): Promise<void> {
  const url = `http://127.0.0.1:${config.masterPort}/api/branches/${encodeURIComponent(branchId)}/stop`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CDS-Internal': '1',
      'X-CDS-Trigger': 'webhook',
      ...sourceHeadersForBranch(stateService, branchId),
    },
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`POST /api/branches/${branchId}/stop -> ${await responseErrorSummary(res)}`);
  }
  // 停服接口在状态落盘后发送 JSON。空响应、HTML 和仅返回已受理的响应都不能触发删除。
  const receipt = await res.json().catch(() => null) as { message?: unknown; error?: unknown } | null;
  if (res.status !== 200 || receipt?.error || typeof receipt?.message !== 'string') {
    throw new Error('分支停止缺少完成回执，请检查服务状态');
  }
}

/**
 * Post or refresh the preview-URL bot comment on a PR.
 *
 * First call for a branch creates the comment + stores its id on the
 * branch (`githubPreviewCommentId`). Subsequent calls (e.g. triggered
 * by a re-open) PATCH the same comment so the PR thread stays quiet.
 *
 * When the stored comment id fails to update (404 = user deleted it),
 * we transparently recreate it.
 */
async function postOrUpdatePrComment(
  stateService: StateService,
  githubApp: GitHubAppClient,
  config: CdsConfig,
  branchId: string,
  payload: { pull_request?: { number: number; html_url?: string; title?: string } },
): Promise<void> {
  const branch = stateService.getBranch(branchId);
  if (!branch) return;
  const repoFullName = branch.githubRepoFullName;
  const instId = branch.githubInstallationId;
  const prNumber = branch.githubPrNumber || payload.pull_request?.number;
  if (!repoFullName || !instId || !prNumber) return;
  const parts = repoFullName.split('/');
  if (parts.length !== 2) return;
  const [owner, repo] = parts;

  // Build the comment body by rendering the user-editable template
  // from state (services/comment-template.ts). When no template has
  // been saved we fall back to DEFAULT_TEMPLATE_BODY, which is
  // byte-equivalent to the pre-customisation hard-coded markdown +
  // a new "PR Review" deeplink line.
  //
  // All the dynamic bits (branch, SHA, preview URL, dashboard URL,
  // PR review deeplink) go through buildTemplateVariables so the
  // settings-panel preview and the live render stay in lock-step.
  const host = config.previewDomain || config.rootDomains?.[0];
  // 走 v3 公式（tail-prefix-projectSlug）需要分支原名 + 项目 slug，
  // 不能再传 entry id（那是内部存储 key）。详见 preview-slug.ts 头部注释。
  const project = branch.projectId ? stateService.getProject(branch.projectId) : undefined;
  const previewUrl = buildPreviewUrlForProject(host, branch.branch, project, branch.projectId).url;
  const dashboardUrl = buildDashboardUrl(config.publicBaseUrl, branchId);
  // 走 per-project 模板：项目自己的优先，未设回退到旧 state.commentTemplate。
  const settings = stateService.getCommentTemplateFor(branch.projectId);
  const templateBody = settings?.body && settings.body.length > 0 ? settings.body : DEFAULT_TEMPLATE_BODY;
  const vars = buildTemplateVariables({
    branch: branch.branch,
    commitSha: branch.githubCommitSha || '',
    previewUrl,
    dashboardUrl,
    repoFullName,
    prNumber,
    prUrl: payload.pull_request?.html_url || '',
  });
  const body = renderTemplate(templateBody, vars);

  if (branch.githubPreviewCommentId) {
    try {
      await githubApp.updateIssueComment(instId, owner, repo, branch.githubPreviewCommentId, body);
      return;
    } catch (err) {
      // Fall through to recreate if PATCH fails (user deleted the comment)
      // eslint-disable-next-line no-console
      console.warn(
        `[webhook] PR comment PATCH failed (id=${branch.githubPreviewCommentId}), will recreate:`,
        (err as Error).message,
      );
    }
  }

  const result = await githubApp.createIssueComment(instId, owner, repo, prNumber, body);
  stateService.updateBranchGithubMeta(branchId, {
    githubPreviewCommentId: result.id,
  });
  stateService.save([{ kind: 'branches', id: branchId }]);
}

/**
 * Execute a `/cds <cmd>` slash command received via issue_comment on a
 * PR. Dispatches the command and posts a reply comment on the PR so
 * the user (or collaborator) sees a confirmation in the thread.
 */
async function runSlashCommand(
  stateService: StateService,
  githubApp: GitHubAppClient,
  config: CdsConfig,
  repoFullName: string,
  sc: {
    command: 'redeploy' | 'stop' | 'logs' | 'help' | 'unknown';
    branchId?: string;
    prNumber: number;
    commentId: number;
    arg?: string;
    commenter: string;
  },
  dispatchDeploy?: (branchId: string, commitSha: string) => Promise<void>,
): Promise<void> {
  const parts = repoFullName.split('/');
  if (parts.length !== 2) return;
  const [owner, repo] = parts;

  // Any command other than `help` needs a CDS branch to target. If we
  // can't resolve one, reply with a hint instead of silently failing.
  const project = stateService.findProjectByRepoFullName(repoFullName);
  const instId = project?.githubInstallationId;
  if (!instId) return;

  const postReply = (body: string) =>
    githubApp.createIssueComment(instId, owner, repo, sc.prNumber, body).catch((err) => {
      // eslint-disable-next-line no-console
      console.warn(`[slash] reply comment failed: ${(err as Error).message}`);
    });

  if (sc.command === 'help' || sc.command === 'unknown') {
    const unknownLine = sc.command === 'unknown' ? `未知命令 \`${sc.arg}\` — 列一下支持的:\n\n` : '';
    await postReply(
      '## CDS Slash Commands\n\n' +
      unknownLine +
      '| 命令 | 说明 |\n' +
      '|------|------|\n' +
      '| `/cds redeploy` | 强制触发一次新部署(适用于代码没变但想重跑构建) |\n' +
      '| `/cds stop` | 停掉这个 PR 分支的预览容器 |\n' +
      '| `/cds logs` | 回复一段最近 40 条部署日志尾部 |\n' +
      '| `/cds help` | 显示本帮助 |\n\n' +
      '<sub>@' + sc.commenter + ' 输入命令即可,无需引号。push 到分支也会自动触发 redeploy。</sub>',
    );
    return;
  }

  if (!sc.branchId) {
    await postReply(
      `@${sc.commenter} 这个 PR 的分支 CDS 还没跟踪到,无法执行 \`/cds ${sc.command}\`。` +
      `通常等一次 push 触发 webhook 后就能跟踪到; 或者手动推一次空 commit 再试。`,
    );
    return;
  }

  const branch = stateService.getBranch(sc.branchId);
  if (!branch) {
    await postReply(`@${sc.commenter} CDS 分支 \`${sc.branchId}\` 不存在或已被删除。`);
    return;
  }

  if (sc.command === 'redeploy') {
    const dispatcherFn = dispatchDeploy || defaultLocalhostDeploy(config, stateService);
    // We pass whatever SHA is currently on the branch entry. For a
    // pure /cds redeploy without a preceding push, this may be stale
    // or empty — the deploy route then falls back to `git rev-parse
    // HEAD` on the worktree.
    const sha = branch.githubCommitSha || '';
    await postReply(
      `@${sc.commenter} 已排队重新部署 \`${sc.branchId}\`${sha ? ` @ ${sha.slice(0, 7)}` : ''}。` +
      `进度见 Checks 面板的 "CDS Deploy" 条目。`,
    );
    dispatcherFn(sc.branchId, sha).catch((err) => {
      // eslint-disable-next-line no-console
      console.warn(`[slash] redeploy dispatch failed: ${(err as Error).message}`);
    });
    return;
  }

  if (sc.command === 'stop') {
    await postReply(`@${sc.commenter} 正在停止 \`${sc.branchId}\` 的预览容器…`);
    try {
      await defaultLocalhostStop(config, stateService, sc.branchId);
      await postReply(`@${sc.commenter} 预览容器已停。push 或 \`/cds redeploy\` 可重新启动。`);
    } catch (err) {
      await postReply(`@${sc.commenter} 停止失败: ${(err as Error).message}`);
    }
    return;
  }

  if (sc.command === 'logs') {
    // Pull the latest deploy's last 40 events — same data the
    // check-run tail shows, but surfaced inline for quick diagnosis.
    const logs = stateService.getLogs?.(sc.branchId) || stateService.getState().logs?.[sc.branchId] || [];
    const latest = logs.length > 0 ? logs[logs.length - 1] : null;
    if (!latest) {
      await postReply(`@${sc.commenter} 分支 \`${sc.branchId}\` 暂无部署日志。`);
      return;
    }
    const events = (latest.events || []).slice(-40);
    const rendered = events.map((ev) => `[${ev.status || '?'}] ${ev.step}: ${ev.title || ''}`).join('\n');
    const tail = rendered.slice(-8000);
    await postReply(
      `@${sc.commenter} \`${sc.branchId}\` 最近 ${events.length} 条部署事件:\n\n` +
      '```\n' + tail + '\n```\n\n' +
      `<sub>完整日志: ${(config.publicBaseUrl || '').replace(/\/$/, '')}/branch-panel?id=${encodeURIComponent(sc.branchId)}</sub>`,
    );
    return;
  }
}

async function maybePostWhitelistBlockedComment(
  githubApp: GitHubAppClient | undefined,
  payload: unknown,
  owner: string | undefined,
  reason: string,
): Promise<boolean> {
  if (!githubApp) return false;
  const event = payload as {
    action?: string;
    installation?: { id?: number };
    repository?: { full_name?: string };
    issue?: { number?: number; pull_request?: { url?: string; html_url?: string } };
    comment?: { body?: string; user?: { login?: string } };
  };
  if (event.action !== 'created') return false;
  if (!event.issue?.pull_request || !event.issue.number) return false;
  const body = event.comment?.body || '';
  if (!/^\/cds(?:\s|$)/i.test(body.trim())) return false;
  const repoFullName = event.repository?.full_name || '';
  const parts = repoFullName.split('/');
  const instId = event.installation?.id;
  if (parts.length !== 2 || !instId) return false;
  const [repoOwner, repo] = parts;
  const commenter = event.comment?.user?.login || 'user';
  const blockedOwner = owner || ownerFromRepoFullName(repoFullName) || 'unknown';
  try {
    await githubApp.createIssueComment(
      instId,
      repoOwner,
      repo,
      event.issue.number,
      `@${commenter} CDS 已收到这条命令,但仓库 owner \`${blockedOwner}\` 不在当前 CDS GitHub App 白名单中,所以没有执行。\n\n` +
        `管理员需要在 CDS 系统设置 -> GitHub App 白名单中加入该组织后,webhook 才会触发部署或命令。\n\n` +
        `<sub>拦截原因: ${reason}</sub>`,
    );
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[webhook] whitelist block comment failed: ${(err as Error).message}`);
    return false;
  }
}
