// GET  /api/cds-system/operator/ops — 列已注册 ops
// POST /api/cds-system/operator/run — 执行 op,SSE 流式返回日志 + 最终结果
//
// 2026-05-28:用户反馈"不希望在前端 agent 和 SSH agent 之间反复 bounce"。
// 本路由提供 CDS Dashboard 一键自助修复运维问题的能力,替代外部 SSH。

import crypto from 'node:crypto';
import { RESTORE_LOGS } from '../services/release-log-repair.js';
import path from 'node:path';
import { json, Router, type Request, type Response, type RequestHandler } from 'express';
import type { StateService } from '../services/state.js';
import type { AgentKeyAccess, IShellExecutor } from '../types.js';
import type { ServerEventLogSink } from '../services/server-event-log-store.js';
import { operatorOpRegistry, type OperatorOpContext } from '../services/operator-console.js';
import { resolveActorFromRequest } from '../services/actor-resolver.js';
import { operatorApprovalService, OperatorQueueFull, type PendingRequest } from '../services/operator-approval.js';
import { isAuthenticatedHuman, isHumanSystemOwner } from '../services/human-auth.js';
import { trustedClusterIdentity } from '../services/cluster-identity-context.js';
import { isMaintenanceOp, maintenanceArgs, isDatabaseOp, SQLSERVER_PREVIEW, SQLSERVER_UPGRADE, sqlServerUpgradeArgs, sqlServerPreviewArgs, messages, noRequestReceipt, operatorReceipt, unreadableReceipt } from '../services/operator-receipt.js';
import { assertProjectAccess } from './projects.js';
import { PUBLISHED_INDEX, indexRequestKeys } from '../services/mongo-index-approval.js';

import { isSensitiveKey, looksLikeSecretBearingValue, maskCommandSecrets, maskSecrets } from '../services/secret-masker.js';

// Keep the original execution binding private. Only a human administrator sees this review copy.
function reviewText(text: string): string {
  const masked = maskSecrets(maskCommandSecrets(text))
    .replace(/(\b(?:password|passwd|pwd|token|secret|api[_-]?key)\b["']?\s*(?:[:=]\s*|\s+))("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1***');
  return looksLikeSecretBearingValue(masked) ? '***[masked]***' : masked;
}

function reviewValue(value: unknown, depth = 0, parent = ''): unknown {
  if (depth > 32) return '***[masked]***';
  if (typeof value === 'string') return reviewText(value);
  if (Array.isArray(value)) return value.map(item => reviewValue(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !(depth === 1 && parent === 'databaseTarget' && key === 'binding'))
    .map(([key, item]) => [key, isSensitiveKey(key) ? '***' : reviewValue(item, depth + 1, key)]));
  return value;
}

function reviewItem(req: PendingRequest) {
  const { id, opId, opDanger, opName, requestedBy, requestedAt, requestedFromIp, status, purpose } = req;
  return { id, opId, opDanger, opName, requestedBy, requestedAt, requestedFromIp, status,
    purpose: purpose && reviewText(purpose), args: reviewValue(req.args),
    reuseNotice: operatorApprovalService.reuseNotice(req) };
}

type OperatorCaller = Request & {
  cdsSession?: { id?: string };
  cdsUser?: { id?: string };
  _aiSession?: { id: string; token?: string };
  cdsProjectKey?: { projectId: string; keyId: string };
  cdsAccess?: { access: AgentKeyAccess; keyId: string };
  cdsLegacyMachineAuth?: true;
};

// Bind to the identity authenticated by server.ts. Never reselect a different
// header, an unverified cookie or a shared IP for receipt access or auto-approval.
function callerKeyFor(req: OperatorCaller): string | null {
  const cluster = trustedClusterIdentity(req);
  let raw: string | undefined;
  if (cluster) {
    // Peer sessions intentionally transport no token. Namespace trusted IDs,
    // and do not group distinct static credentials under the shared "static" ID.
    const actor = cluster.user?.id ? ['account', cluster.user.id]
      : cluster.projectKey ? ['project', cluster.projectKey.projectId, cluster.projectKey.keyId]
      : cluster.access ? ['global', cluster.access.keyId]
      : cluster.aiSession?.id && !['static', 'legacy-machine'].includes(cluster.aiSession.id)
        ? ['session', cluster.aiSession.id] : null;
    if (actor) raw = JSON.stringify([cluster.clusterId, cluster.authorityNodeId, ...actor]);
  } else if (isAuthenticatedHuman(req)) {
    raw = req.cdsSession?.id || (req.cdsUser?.id && JSON.stringify(['account', req.cdsUser.id]));
  } else if (req.cdsLegacyMachineAuth) {
    raw = req.get('x-cds-token');
  } else if (req._aiSession?.token) {
    raw = req._aiSession.token;
  } else if (req.cdsProjectKey?.keyId) {
    raw = JSON.stringify(['project', req.cdsProjectKey.projectId, req.cdsProjectKey.keyId]);
  } else if (req.cdsAccess?.keyId) {
    raw = JSON.stringify(['global', req.cdsAccess.keyId]);
  }
  return raw ? crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) : null;
}

function canRequestMaintenance(req: OperatorCaller): boolean {
  // Only the local system Agent and human owners may propose these owner-only maintenance actions.
  return isHumanSystemOwner(req) || (!trustedClusterIdentity(req) && !req.cdsProjectKey && !req.cdsAccess &&
    req._aiSession?.id === 'static' && Boolean(req._aiSession.token));
}

// Parse only this POST after caller authentication. The control plane's ordinary JSON limit
// still applies to every other action, including those submitted by a system owner.
export function isOperatorSubmission(method: string, path: string): boolean {
  return method === 'POST' && /^\/api\/cds-system\/operator\/request\/?$/i.test(path);
}

export function isProjectMongoApprovalRoute(method: string, path: string): boolean {
  return isOperatorSubmission(method, path) || (method === 'GET'
    && /^\/api\/cds-system\/operator\/(?:capabilities|mine|requests\/[a-z0-9_-]+)\/?$/i.test(path));
}

const ordinaryJson = json();
const recoveryJson = json({
  limit: '516kb', // 512 KiB for the verified batch plus a small envelope
  verify(_req, res, bytes) {
    (res as Response).locals.largeOperatorRequest = bytes.length > 100 * 1024;
  },
});
const parseSubmission: RequestHandler = (req, res, next) => {
  const parse = canRequestMaintenance(req) ? recoveryJson : ordinaryJson;
  parse(req, res, (error?: { status?: number }) => {
    const oversized = error?.status === 413 || (res.locals.largeOperatorRequest && req.body?.opId !== RESTORE_LOGS);
    if (!error && !oversized) return next();
    res.status(oversized ? 413 : 400).json({ ok: false, error: 'invalid_request',
      receipt: noRequestReceipt('invalid_request') });
  });
};

function agentCapabilities(req: OperatorCaller) {
  const access = req.cdsAccess?.access;
  const createOnly = access?.canCreateProjects && Array.isArray(access.projects) && !access.projects.length;
  return operatorOpRegistry.list().map(({ id, name, danger }) => {
    const requiresProjectKey = isDatabaseOp(id);
    const requiredArgs = isMaintenanceOp(id) ? [...maintenanceArgs[id]]
      : id === SQLSERVER_UPGRADE ? [...sqlServerUpgradeArgs]
      : id === SQLSERVER_PREVIEW ? [...sqlServerPreviewArgs]
      : requiresProjectKey ? ['projectId', 'branchId', 'resourceId', id === 'database.sql' ? 'sql' : 'write']
      : id === PUBLISHED_INDEX ? [...indexRequestKeys]
      : id === RESTORE_LOGS ? ['projectId', 'windows'] : id === 'shell.run' ? ['command'] : [];
    return { id, name: name.split(/[（(]/, 1)[0].trim(), danger, requiredArgs, optionalArgs: [], requiresProjectKey,
      requestable: !createOnly && (![RESTORE_LOGS, PUBLISHED_INDEX].includes(id) || canRequestMaintenance(req)) && (!requiresProjectKey || !!req.cdsProjectKey || isHumanSystemOwner(req)) };
  });
}

export function createOperatorConsoleRouter(deps: {
  stateService: StateService;
  shell: IShellExecutor;
  repoRoot: string;
  hostSessionCookies?: boolean;
  serverEventLogStore?: ServerEventLogSink | null;
}): Router {
  // 初始化审批服务(单例)
  operatorApprovalService.init({
    shell: deps.shell,
    stateService: deps.stateService,
    repoRoot: deps.repoRoot,
    serverEventLogStore: deps.serverEventLogStore,
    storagePath: path.join(path.dirname(deps.stateService.getCacheBase()), 'operator-approvals.json'),
  });

  const router = Router();

  router.use('/cds-system/operator', (req: OperatorCaller, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.locals.cdsSuppressRequestBodyLog = true;
    const key = req.cdsProjectKey;
    // A single-project global credential also carries cdsProjectKey. Its existing
    // authorization is independent of collaboration between local project keys.
    if (key && !req.cdsAccess && deps.stateService.getProject(key.projectId)?.agentKeyCollaboration) {
      if (isAuthenticatedHuman(req) || req.cdsLegacyMachineAuth || trustedClusterIdentity(req)) {
        res.status(403).json({ ok: false, error: 'forbidden', receipt: unreadableReceipt('forbidden') });
        return;
      }
      res.locals.operatorScope = { projectId: key.projectId, opId: 'database.mongo' };
    }
    next();
  });

  // ── 人类鉴权门 ────────────────────────────────────────────────────
  // Cursor Bugbot(PR #684, High)+ Codex(P1×2):operator console 能执行 root
  // `shell.run`、审批/拒绝请求。此前只靠全局中间件(放行 AI access key / 项目级
  // cdsp_ key),导致 *任何* 认证调用方(含 AI、含 project key)都能:
  //   1. POST /operator/run 直接以 root 跑任意 shell
  //   2. POST /operator/request 自己发请求,再 POST /approve 自审自批,绕过弹窗
  //   3. GET /operator/ops 读到 destructive op 的 confirmText token
  // 修复:这些"管理员动作"必须由已登录的系统管理员执行。普通成员、AI / project key 一律
  // 403。`/operator/request`(AI 发起待批)与 `/operator/requests/:id`(查自己请求
  // 状态)保持对 AI 开放 —— 这正是"AI 请求 → 人类审批"流程的入口。
  const requireHuman = (req: Request, res: Response, next: () => void): void => {
    if (isHumanSystemOwner(req)) { next(); return; }
    res.status(403).json({
      ok: false,
      error: 'human_owner_required',
      message: '该运维操作只允许已登录的 CDS 系统管理员执行，普通账号、AI 与项目级密钥均无权操作。',
    });
  };

  const requireCaller = (req: Request, res: Response, next: () => void) => {
    const callerKey = callerKeyFor(req);
    if (!callerKey) {
      res.status(401).json({ ok: false, error: 'unauthorized', receipt: noRequestReceipt('unauthorized') });
      return;
    }
    res.locals.operatorCallerKey = callerKey;
    next();
  };

  router.get('/cds-system/operator/capabilities', requireCaller, (req, res) => {
    const scope = res.locals.operatorScope;
    res.json({ ok: true, ops: agentCapabilities(req).filter(op => !scope || op.id === scope.opId) });
  });

  router.get('/cds-system/operator/mine', requireCaller, (req, res) => {
    const limit = Number(req.query.limit);
    const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
    res.json({ ok: true, receipts: operatorApprovalService.listReceipts(res.locals.operatorCallerKey, count, res.locals.operatorScope) });
  });

  router.get('/cds-system/operator/ops', requireHuman, (_req, res) => {
    res.json({
      ok: true,
      ops: operatorOpRegistry.list(),
    });
  });

  // ── 弹窗审批流(AI 发起) ────────────────────────────────────────
  router.post('/cds-system/operator/request', requireCaller, parseSubmission, async (req, res) => {
    const { opId, args } = (req.body ?? {}) as { opId?: string; args?: Record<string, unknown> };
    const invalid = (error: string) => {
      res.status(400).json({ ok: false, error, receipt: noRequestReceipt('invalid_request', opId) });
    };
    if (!opId || typeof opId !== 'string') return invalid('opId 必填');
    if (res.locals.operatorScope && opId !== res.locals.operatorScope.opId) {
      res.status(403).json({ ok: false, error: 'forbidden', message: '项目协作凭据只能申请本项目的 MongoDB 结构化写入。' });
      return;
    }
    const purpose = req.body?.purpose;
    if (isMaintenanceOp(opId) && purpose === undefined) return invalid('请说明这次预览库变更的目的、依据和影响。');
    if (purpose !== undefined && (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 300 ||
        /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(purpose) || reviewText(purpose) !== purpose)) {
      return invalid('请用 1 至 300 字说明本次目的，不要包含凭据或换行。');
    }
    if (args !== undefined && (!args || Array.isArray(args) || typeof args !== 'object')) return invalid('args 必须为 JSON object。');
    if ([RESTORE_LOGS, PUBLISHED_INDEX].includes(opId) && !canRequestMaintenance(req)) {
      res.status(403).json({ ok: false, error: 'forbidden', receipt: unreadableReceipt('forbidden') });
      return;
    }
    if (opId === 'shell.run' && (typeof args?.command !== 'string' || !args.command.trim())) {
      return invalid('args.command 不能为空');
    }
    if (isDatabaseOp(opId)) {
      const caller: OperatorCaller = req;
      if (!isHumanSystemOwner(req) && !caller.cdsProjectKey) {
        const error = 'database_project_key_required';
        res.status(403).json({ ok: false, error, message: messages[error], receipt: noRequestReceipt(error, opId) });
        return;
      }
      if (typeof args?.projectId !== 'string' || !args.projectId || typeof args.branchId !== 'string' ||
          typeof args.resourceId !== 'string' || !args.resourceId) return invalid('必须提供匹配的项目、分支和数据库资源。');
      const mismatch = assertProjectAccess(caller, args.projectId);
      if (mismatch) {
        res.status(mismatch.status).json({ ok: false, ...mismatch.body, receipt: noRequestReceipt('project_mismatch', opId) });
        return;
      }
      const branch = deps.stateService.getBranch(args.branchId);
      if (!branch || branch.projectId !== args.projectId) return invalid('必须提供匹配的项目、分支和数据库资源。');
      if (opId === 'database.mongo' && (!args.write || typeof args.write !== 'object' || Array.isArray(args.write) || JSON.stringify(args.write).length > 100_000)) {
        return invalid('MongoDB write 必须为 JSON object 且不能超过 100KB。');
      }
      if (opId === 'database.sql' && (typeof args.sql !== 'string' || !args.sql.trim() || args.sql.length > 100_000)) {
        return invalid('SQL 必须为非空文本且不能超过 100KB。');
      }
    }
    const actor =
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.githubLogin ||
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.login ||
      (req as { cdsUser?: { username?: string } }).cdsUser?.username ||
      'ai';
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress;
    const callerKey = res.locals.operatorCallerKey;
    let pending;
    try {
      pending = await operatorApprovalService.submitRequest({ opId, args, actor, ip, callerKey, purpose: purpose?.trim() });
    } catch (error) {
      if (!(error instanceof OperatorQueueFull)) throw error;
      res.status(429).json({ ok: false, error: 'operator_queue_full', message: messages.operator_queue_full,
        receipt: noRequestReceipt('operator_queue_full', opId) });
      return;
    }
    res.status(pending.status === 'pending' ? 202 : 200).json({
      ok: ['pending', 'approved', 'completed'].includes(pending.status),
      request: pending, receipt: operatorReceipt(pending),
    });
  });

  router.post('/cds-system/operator/requests/:id/approve', requireHuman, (req, res) => {
    const scope = (req.body ?? {}).scope === 'session' ? 'session' : 'once';
    const approver =
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.githubLogin ||
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.login ||
      (req as { cdsUser?: { username?: string } }).cdsUser?.username ||
      resolveActorFromRequest(req) ||
      'admin';
    const updated = operatorApprovalService.approve({ requestId: req.params.id, scope, approver });
    if (!updated) {
      res.status(404).json({ ok: false, error: 'request not found 或已审批' });
      return;
    }
    res.json({ ok: true, request: updated, receipt: operatorReceipt(updated) });
  });

  router.post('/cds-system/operator/requests/:id/reject', requireHuman, (req, res) => {
    const approver =
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.githubLogin ||
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.login ||
      (req as { cdsUser?: { username?: string } }).cdsUser?.username ||
      resolveActorFromRequest(req) ||
      'admin';
    const updated = operatorApprovalService.reject({ requestId: req.params.id, approver });
    if (!updated) {
      res.status(404).json({ ok: false, error: 'request not found 或已审批' });
      return;
    }
    res.json({ ok: true, request: updated, receipt: operatorReceipt(updated) });
  });

  // Cursor Bugbot(PR #684, Medium):该端点返回 PendingRequest,内含 result.details
  // (shell.run 的完整 stdout/stderr)、args(实际 shell 命令)、执行 logs。原来无
  // 任何校验,任意认证调用方(含 project-scoped cdsp_ key)凭 id 即可读任意请求的
  // 系统级敏感数据。改为「人类管理员 OR 本请求发起方」:AI 发起方仍能轮询自己请求
  // 的状态(callerKey 匹配),但读不到别人的;人类管理员可读全部。
  router.get('/cds-system/operator/requests/:id', (req, res) => {
    const owner = isHumanSystemOwner(req);
    const callerKey = callerKeyFor(req);
    if (!callerKey && !owner) {
      res.status(401).json({ ok: false, error: 'unauthorized', receipt: unreadableReceipt('unauthorized') });
      return;
    }
    const r = operatorApprovalService.get(req.params.id);
    const scope = res.locals.operatorScope;
    if (!r || (scope && (r.callerKey !== callerKey || r.opId !== scope.opId || r.args?.projectId !== scope.projectId))) {
      res.status(404).json({ ok: false, error: 'not found', receipt: unreadableReceipt('request_not_found') });
      return;
    }
    const owns = r.callerKey && r.callerKey === callerKey;
    if (!owner && !owns) {
      res.status(403).json({ ok: false, error: 'forbidden', message: messages.forbidden, receipt: unreadableReceipt('forbidden') });
      return;
    }
    res.json({ ok: true, request: r, receipt: operatorReceipt(r) });
  });

  router.get('/cds-system/operator/requests', requireHuman, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.query.view === 'inbox') {
      const grants = operatorApprovalService.activeGrants().map(g => ({ ...g, purpose: g.purpose && reviewText(g.purpose) }));
      res.json({ ok: true, pending: operatorApprovalService.listPending().map(reviewItem),
        alerts: operatorApprovalService.listAlerts(), ...(grants.length ? { grants } : {}) });
      return;
    }
    res.json({
      ok: true,
      pending: operatorApprovalService.listPending(),
      recent: operatorApprovalService.listRecent(20),
      sessions: operatorApprovalService.listSessions(),
    });
  });

  router.post('/cds-system/operator/grants/:id/revoke', requireHuman, (req, res) => {
    try {
      const revoked = operatorApprovalService.revokeGrant(req.params.id, resolveActorFromRequest(req) || 'admin');
      if (!revoked) { res.status(404).json({ error: '该授权已失效或不存在，请刷新信息中心。' }); return; }
      res.json({ ok: true, revoked });
    } catch {
      res.status(503).json({ error: '未能保存撤销结果，授权可能仍然有效，请重试。' });
    }
  });

  router.post('/cds-system/operator/run', requireHuman, async (req: Request, res: Response) => {
    const { opId, confirmText, args } = (req.body ?? {}) as {
      opId?: string;
      confirmText?: string;
      args?: Record<string, unknown>;
    };
    const actor =
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.githubLogin ||
      (req as { cdsUser?: { githubLogin?: string; login?: string; username?: string } }).cdsUser?.login ||
      (req as { cdsUser?: { username?: string } }).cdsUser?.username ||
      resolveActorFromRequest(req) ||
      'unknown';

    if (!opId || typeof opId !== 'string') {
      res.status(400).json({ ok: false, error: 'opId is required' });
      return;
    }
    if (isMaintenanceOp(opId) || opId === RESTORE_LOGS || opId === SQLSERVER_PREVIEW || opId === SQLSERVER_UPGRADE || opId === PUBLISHED_INDEX) {
      res.status(403).json({ ok: false, error: 'separate_approval_required' });
      return;
    }
    const op = operatorOpRegistry.get(opId);
    if (!op) {
      res.status(404).json({ ok: false, error: `op '${opId}' not found` });
      return;
    }
    // 二次确认 token
    // 2026-05-28 SECURITY:不在错误响应里回显期望的 confirmText —— 否则
    // 调用方一次 400 拿到 token 立刻重发就跳过了"二次确认"。confirmText
    // 是带外协议,只在 op 注册表里可见,客户端必须显式知道才能传。
    if (op.confirmText && confirmText !== op.confirmText) {
      res.status(400).json({
        ok: false,
        error: 'confirmation required',
        hint: '该操作为 destructive,客户端必须传正确的 confirmText 字段。具体值由 op 注册表定义,不再随响应回显。',
      });
      return;
    }

    // SSE 头
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    });
    if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
      (res as { flushHeaders: () => void }).flushHeaders();
    }
    let alive = true;
    req.on('close', () => { alive = false; });
    const send = (event: string, data: unknown): void => {
      if (!alive) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
      catch { alive = false; }
    };
    const log = (level: 'info' | 'warning' | 'error', message: string): void => {
      send('log', { level, message, ts: new Date().toISOString() });
    };

    const database = isDatabaseOp(op.id);
    const startedAt = Date.now();
    deps.serverEventLogStore?.record({
      category: 'system',
      severity: 'info',
      source: 'operator-console',
      action: 'operator.op.started',
      message: `operator op started: ${op.id} by ${actor}`,
      details: { opId: op.id, danger: op.danger, actor, ...(!database && { args }) },
    });
    send('started', { opId: op.id, name: op.name, danger: op.danger, actor, startedAt: new Date(startedAt).toISOString() });

    const ctx: OperatorOpContext = {
      shell: deps.shell,
      stateService: deps.stateService,
      repoRoot: deps.repoRoot,
      serverEventLogStore: deps.serverEventLogStore,
      actor,
      log,
    };

    try {
      let result: { summary: string; details?: Record<string, unknown> };
      if (op.id === 'shell.run') {
        // 特例:shell.run 由 router 层处理(需要 body.command)
        const command = String((args ?? {}).command || '').trim();
        if (!command) throw new Error('args.command 不能为空');
        log('warning', `执行 shell: ${command.slice(0, 200)}`);
        const r = await deps.shell.exec(command, { timeout: 60_000 });
        log('info', `exit=${r.exitCode}`);
        result = {
          summary: `shell 命令完成 (exit=${r.exitCode})`,
          details: { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr },
        };
      } else {
        result = await op.run(ctx, op.prepareArgs ? await op.prepareArgs(args) : args);
      }
      const durationMs = Date.now() - startedAt;
      send('done', { opId: op.id, durationMs, ...result });
      // 2026-05-28:把 op 的 details(含 shell.run 的 stdout/stderr)也存进
      // server-event-log,这样即便 SSE 流被中间层切断,客户端仍能从
      // /api/server-events 拉回完整产出。stdout/stderr 单字段截断到 32KB
      // 避免单 event 巨大撑爆 log store。
      const truncate = (s: unknown, limit = 32_000): unknown => {
        if (typeof s !== 'string') return s;
        return s.length <= limit ? s : `${s.slice(0, limit)}\n... [truncated ${s.length - limit} chars]`;
      };
      const summary = database ? messages.completed : result.summary;
      const safeDetails = !database && result.details
        ? Object.fromEntries(
            Object.entries(result.details).map(([k, v]) => [k, truncate(v)]),
          )
        : undefined;
      deps.serverEventLogStore?.record({
        category: 'system',
        severity: 'info',
        source: 'operator-console',
        action: 'operator.op.completed',
        message: `operator op completed: ${op.id} (${durationMs}ms) — ${summary}`,
        details: { opId: op.id, durationMs, summary, actor, ...(safeDetails ? { output: safeDetails } : {}) },
      });
    } catch (err) {
      const message = database ? messages.execution_failed : (err as Error).message || String(err);
      log('error', message);
      send('failed', { opId: op.id, error: message });
      deps.serverEventLogStore?.record({
        category: 'system',
        severity: 'error',
        source: 'operator-console',
        action: 'operator.op.failed',
        message: `operator op failed: ${op.id} — ${message}`,
        details: { opId: op.id, actor, error: message },
        error: { message },
      });
    } finally {
      try { res.end(); } catch { /* tolerate */ }
    }
  });

  return router;
}
