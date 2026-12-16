// GET /api/cds-events  — 单一实时事件通道(SSE)
// POST /api/self-refresh — 任务化刷新(202 + jobId)
//
// 2026-05-28 目标:
//   - 浏览器只订阅这一条 SSE,不再各组件分别订阅 self-status/stream / branches/stream
//   - 事件类型严格遵循目标文档:self.status / self.refresh.{started,done,failed} /
//     self.update.{started,step,done,failed} / heartbeat
//   - POST /api/self-refresh 立刻 202 返回 jobId,git fetch 在后台跑,进度走事件流

import { Router, type Request, type Response } from 'express';
import { isAuthenticatedHuman, isHumanSystemOwner } from '../services/human-auth.js';
import { isAccessRequestRecipient } from './access-requests.js';
import { selfStatusCache, type RefreshTrigger } from '../services/self-status-cache.js';
import { cdsEventsBus, type CdsEventEnvelope } from '../services/cds-events-bus.js';
import type { StateService } from '../services/state.js';
import { ACCOUNT_NOTIFICATION_SCOPE } from '../services/key-notification-routing.js';
import { isScopedHuman } from '../services/human-project-access.js';

export interface CdsEventOptions {
  stateService?: StateService;
  authDisabled?: boolean;
  canNotifySession?: (req: Request) => Promise<boolean>;
}

export function createCdsEventsRouter(options: CdsEventOptions = {}): Router {
  const router = Router();

  /**
   * GET /api/cds-events — 单一 SSE 通道
   *
   * 连接后:
   *   1. 立即发一个 `self.status` 事件(当前 snapshot,可能是 cached / lastKnownGood)
   *   2. 后续 bus 的所有事件原样转发(self.refresh.*, self.update.*, self.status)
   *   3. 每 25s 一条 heartbeat,避免 nginx 60s 闲置 timeout
   *   4. 首个客户端连上 + 缓存未跑过完整 refresh → 入队一次"启动 refresh"
   *
   * 鉴权:复用 server.ts 顶层的 auth middleware(本路由挂在 /api 之下)
   * 出错:永不返回 4xx/5xx,即使 snapshot 抛错也只是不发 self.status 而已
   */
  router.get('/cds-events', (req: Request, res: Response) => {
    const personal = req.query.scope === ACCOUNT_NOTIFICATION_SCOPE;
    if ((personal && !isAuthenticatedHuman(req)) || (!personal && isScopedHuman(req))) {
      res.status(403).json({ error: 'account_notification_scope_required' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      // 2026-05-28: Connection: close (原 keep-alive) — 跟 nginx 反代场景里
      // upstream keepalive pool 的 stale-socket race 解耦。SSE 流自身的生命周期
      // 跟 keep-alive 池无关:连接是为了流而不是为了复用。改 close 后 nginx
      // 不会把这条 SSE socket 加进 cds_master upstream 池,根除"下条请求拿到
      // 已 FIN 的 socket → recv RST → 400/502"的 root cause。
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    });
    if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
      (res as { flushHeaders: () => void }).flushHeaders();
    }

    subscribe(req, res, options, personal, false);
  });

  /**
   * POST /api/self-refresh — 任务化刷新
   *
   * Body 可选:{ trigger?: 'manual' | ... }(默认 manual)
   *
   * 返回:
   *   - 202 Accepted + { jobId, status: 'queued' | 'running', trigger, startedAt }
   *   - 已有 refresh 在跑 → 仍返 202,jobId/状态指向当前 job(同 id,等价于"已合并到当前请求")
   *   - cache 未初始化 → 200 + { ok: false, degraded: true, reason: 'cache_not_initialized' }
   *
   * 进度/结果走 GET /api/cds-events:
   *   self.refresh.started → self.refresh.done | self.refresh.failed
   */
  router.post('/self-refresh', (req: Request, res: Response) => {
    if (!selfStatusCache.isInitialized()) {
      // 不到这一步不开 cache,所以应该不会命中。但兜底降级。
      res.status(200).json({
        ok: false,
        degraded: true,
        reason: 'cache_not_initialized',
        message: 'self-status cache is not initialized yet',
        data: null,
        lastKnownGood: null,
      });
      return;
    }
    // 校验 trigger(只接受合法值,默认 manual)
    const allowed: RefreshTrigger[] = ['manual', 'webhook', 'startup', 'schedule', 'stream-subscribe'];
    const reqBody = (req.body ?? {}) as { trigger?: string };
    const triggerInput = typeof reqBody.trigger === 'string' ? reqBody.trigger as RefreshTrigger : 'manual';
    const trigger: RefreshTrigger = allowed.includes(triggerInput) ? triggerInput : 'manual';

    const job = selfStatusCache.enqueueRefresh(trigger);
    res.status(202).json({
      ok: true,
      jobId: job.jobId,
      trigger: job.trigger,
      status: job.status,
      startedAt: job.startedAt,
    });
  });

  return router;
}

// Only the explicitly opted-in owner console can carry the global feed.
// Share filtering, session revalidation, heartbeats and teardown with /cds-events.
export function subscribeOwnerCdsEvents(req: Request, res: Response, options: CdsEventOptions): void {
  if (!isHumanSystemOwner(req) || isScopedHuman(req) || 'cdsProjectKey' in req ||
      '_cdsSourceProject' in req || req.query.scope !== undefined) return;
  subscribe(req, res, options, false, true);
}

function subscribe(req: Request, res: Response, options: CdsEventOptions, personal: boolean, combined: boolean): void {
  // Codex review(PR #684, P2):本通道转发的全是 CDS 系统级 / 跨项目事件
  // (self.status 全局健康、operator.request.*、pending-import.*、
  // project.config.changed 等,含 projectId / agentName / summary)。顶层中间件
  // 放行 project-scoped cdsp_ key,导致某项目的 key 连上来就能收到别的项目 +
  // 全局事件,绕过项目隔离。这里按连接的鉴权范围过滤:
  //   - 人类 cookie / 全局 AI key(无 cdsProjectKey)→ 看全部(运维面板)
  //   - project-scoped key → 只看 data.projectId 命中自己项目的事件 + heartbeat,
  //     全局事件(self.*/operator.*/infra.* 等无 projectId 的)一律不转发
  const projectScope = (req as { cdsProjectKey?: { projectId: string } }).cdsProjectKey?.projectId;
  const envelopeAllowed = (env: CdsEventEnvelope): boolean => {
    // Approval payloads may contain cross-project SQL, results and shell output.
    // Only the verified human who can approve may receive this broadcast.
    // Agents retain their caller-bound request polling endpoint.
    if (env.type.startsWith('operator.request.') && !isHumanSystemOwner(req)) return false;
    if (env.type.startsWith('access-request.')) {
      const data = env.data as { requestId?: string } | null | undefined;
      const item = data?.requestId ? options.stateService?.getAccessRequest(data.requestId) : undefined;
      const legacyAudience = !personal && (options.authDisabled === true || isAuthenticatedHuman(req));
      if (item) return isAccessRequestRecipient(item, req, legacyAudience, options.stateService);
      return legacyAudience && env.type === 'access-request.progress' && !data?.requestId;
    }
    if (personal) return env.type === 'heartbeat';
    if (!projectScope) return true;
    if (env.type === 'heartbeat') return true;
    const pid = (env.data as { projectId?: string } | null | undefined)?.projectId;
    return typeof pid === 'string' && pid === projectScope;
  };

  let alive = true;
  const write = (envelope: CdsEventEnvelope): boolean => {
    if (!alive) return false;
    try {
      res.write(`event: ${combined ? 'cds.global' : envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`);
      return true;
    } catch {
      alive = false;
      return false;
    }
  };

  // 1) 立即发当前 snapshot(self.status)。snapshot 可能是空的 EMPTY,无碍。
  //    project-scoped key 不发 —— self.status 是全局 CDS 健康,不属于单项目。
  try {
    if (!projectScope && !personal) {
      const snapshot = selfStatusCache.getSnapshot();
      write({
        type: 'self.status',
        ts: new Date().toISOString(),
        data: snapshot,
      });
    }
  } catch (err) {
    // 失败也不挂连接 — 客户端会等下一条事件
    // eslint-disable-next-line no-console
    console.warn('[cds-events] initial snapshot push failed:', (err as Error).message);
  }

  // 2) 订阅 bus(project-scoped key 只放行命中自己项目的事件)
  const unsubscribe = cdsEventsBus.subscribe((envelope) => {
    if (!envelopeAllowed(envelope)) return;
    if (envelope.type.startsWith('access-request.') && envelope.data && typeof envelope.data === 'object') {
      const { pendingCount: _total, ...data } = envelope.data as Record<string, unknown>;
      if (options.canNotifySession) {
        void options.canNotifySession(req).then(allowed => { if (allowed && envelopeAllowed(envelope)) write({ ...envelope, data }); }).catch(() => {});
      } else write({ ...envelope, data });
    } else write(envelope);
  });

  // 3) heartbeat — 每 25s 一条,带服务端 ts。前端用它做 SSE 连接健康判断。
  const heartbeat = setInterval(() => {
    if (!alive) {
      clearInterval(heartbeat);
      return;
    }
    const ok = write({
      type: 'heartbeat',
      ts: new Date().toISOString(),
      data: personal ? {} : {
        subscribers: cdsEventsBus.listenerCount(),
        cacheRefreshAt: selfStatusCache.getSnapshot().lastRefreshAt,
      },
    });
    if (!ok) {
      clearInterval(heartbeat);
      unsubscribe();
    }
  }, 25_000);

  // 4) 客户端断开清理
  req.on('close', () => {
    alive = false;
    clearInterval(heartbeat);
    unsubscribe();
    try { res.end(); } catch { /* tolerate */ }
  });

  // 5) 首个客户端连上 + cache 未跑过完整 refresh → 触发一次。
  //    多客户端连上时由 cache 内部 dedupe(同 trigger 5s 内不重跑),无害。
  if (!personal) {
    const snapshot = selfStatusCache.getSnapshot();
    if (!snapshot.lastRefreshAt || snapshot.lastRefreshTrigger === 'startup') {
      selfStatusCache.enqueueRefresh('stream-subscribe', { dedupeWindowMs: 5_000 });
    }
  }
}
