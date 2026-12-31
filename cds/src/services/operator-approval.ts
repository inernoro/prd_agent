// 运维操作审批管理 — 弹窗式 ai-initiated flow
//
// 2026-05-28 用户反馈:不希望进 UI 一个个点 op,要 AI 发起 + 全局弹窗 +
// 一键允许本次或本 session 所有同类请求。
//
// 数据模型:
//   - PendingRequest: 一次具体的 op 请求 (id, opId, args, requestedBy, status, result)
//   - SessionApproval: 同一 caller(access key 哈希)+ 同一 opId + 同一 args 在 7 天内
//     自动通过。**SECURITY 2026-05-28 Cursor PR #684 High 级反馈:**
//     原 session key 只有 (callerKey, opId),用户批 `shell.run dmesg|head` 等于授权
//     7 天任意 root 命令。修法:session key 加 argsHash(sha256 of canonical JSON),
//     不同命令必须重新批,7 天 TTL 保留(用户明确要求)。
//
// 流程:
//   1. AI POST /operator/request {opId, args} → 检查 session 自动通过 → 直接 run
//                                              → 否则创建 pending,返 202 + requestId
//                                                  并 bus.publish 'operator.request.created'
//   2. 系统所有者在页面订阅 operator.request.*，断线后从 inbox 补读
//   3. 用户点「允许本次」→ POST /operator/requests/:id/approve {scope:'once'}
//      用户点「允许 session」→ POST /operator/requests/:id/approve {scope:'session'}
//      用户点「拒绝」→ POST /operator/requests/:id/reject
//   4. backend 执行 op,bus.publish 'operator.request.completed'/'failed'
//   5. Agent 通过 GET /operator/requests/:id 或 GET /operator/mine 回读脱敏结果

import crypto from 'node:crypto';
import { operatorReview } from '../shared/operator-review.js';
import { RESTORE_LOGS, prepareLogRestore, forgetLogRestore, ReleaseLogWriteUnconfirmed } from './release-log-repair.js';
import fs from 'node:fs';
import path from 'node:path';
import { cdsEventsBus } from './cds-events-bus.js';
import { HostStatsIncomplete, operatorOpRegistry, type OperatorOpContext } from './operator-console.js';
import { PUBLISHED_INDEX, prepareIndexRequest } from './mongo-index-approval.js';
import type { IShellExecutor } from '../types.js';
import type { StateService } from './state.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { isDatabaseOp, isMaintenanceOp, DatabaseApprovalError, interruptedMessage, messages, operatorReceipt, type ExecutionReason, type PreflightReason } from './operator-receipt.js';
export { DatabaseApprovalError } from './operator-receipt.js';

/**
 * 把 args 对象哈希成稳定字符串,用于 session key 第三段。
 * 用 sorted-key JSON 保证 {a:1,b:2} 与 {b:2,a:1} 同哈希。
 * undefined / null args 哈希为常量(便于无参 op 复用)。
 */
function argsHashFor(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return 'no-args';
  // 数组 replacer 是递归字段白名单，会把嵌套 write 的 action/filter 等字段丢掉。
  // 对每层对象排序，数组保留顺序，确保批准绑定实际完整参数。
  const canonical = JSON.stringify(args, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function onceOnly(req: PendingRequest): boolean {
  return operatorReview(req.opId, req.args).once;
}

export class UnsupportedDatabaseApproval extends Error {
  constructor() { super(messages.database_engine_unsupported); }
}
export class OperatorQueueFull extends Error {}

export type RequestStatus =
  | 'pending'        // 等待审批
  | 'approved'       // 已批,在跑
  | 'completed'      // 跑完成功
  | 'failed'         // 跑完失败
  | 'rejected'       // 预检未受理或审批者拒绝
  | 'expired';       // 24 小时未审批

export interface PendingRequest {
  id: string;
  opId: string;
  opName: string;
  opDanger: 'safe' | 'sensitive' | 'destructive';
  args?: Record<string, unknown>;
  /** Non-executable note, separate from the exact grant binding. */
  purpose?: string;
  requestedBy: string;     // actor
  requestedFromIp?: string;
  requestedAt: string;
  callerKey: string;       // hash for session lookup
  status: RequestStatus;
  approvedBy?: string;
  approvedAt?: string;
  approvedScope?: 'once' | 'session';
  rejectedAt?: string;
  preflightReason?: PreflightReason;
  executionReason?: ExecutionReason;
  /** Legacy host samples did not record command success. */
  hostProbesChecked?: true;
  startedAt?: string;
  finishedAt?: string;
  result?: { summary: string; details?: Record<string, unknown> };
  error?: string;
  logs: Array<{ ts: string; level: 'info' | 'warning' | 'error'; message: string }>;
}

interface SessionApproval {
  grantId: string;
  requestId?: string;
  requestedBy?: string;
  reviewTitle?: string;
  purpose?: string;
  autoApprovals?: number;
  callerKey: string;
  opId: string;
  /** 2026-05-28 SECURITY:args 内容哈希。同 op 不同 args 不复用同一 session */
  argsHash: string;
  approvedBy: string;
  approvedAt: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // 7 天 — 用户授权后该 (caller, op, args) 组合可用 7 天免重复确认
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000; // 跨自更新保留一天，避免部署窗口把审批通道切断
const REQUEST_HISTORY_MAX = 200;

interface PersistedOperatorApprovalState {
  version: 1;
  requests: PendingRequest[];
  sessions: SessionApproval[];
}

export class OperatorApprovalService {
  private requests = new Map<string, PendingRequest>();
  private sessions = new Map<string, SessionApproval>(); // key: `${callerKey}::${opId}::${argsHash}`
  private shell: IShellExecutor | null = null;
  private stateService: StateService | null = null;
  private repoRoot: string = '';
  private logStore: ServerEventLogSink | null = null;
  private storagePath: string | null = null;

  init(opts: {
    shell: IShellExecutor;
    stateService: StateService;
    repoRoot: string;
    serverEventLogStore?: ServerEventLogSink | null;
    storagePath?: string | null;
  }): void {
    this.shell = opts.shell;
    this.stateService = opts.stateService;
    this.repoRoot = opts.repoRoot;
    this.logStore = opts.serverEventLogStore ?? null;
    const nextStoragePath = opts.storagePath?.trim() || null;
    if (this.storagePath !== nextStoragePath) {
      this.storagePath = nextStoragePath;
      this.restore();
    }
  }

  /**
   * pending 只证明进入待批队列。SSE 为刷新提示，无投递回执。
   * 已有精确授权可直接进入 approved，预检未受理用 preflightReason 区分人工拒绝。
   */
  async submitRequest(opts: {
    opId: string;
    args?: Record<string, unknown>;
    actor: string;
    purpose?: string;
    ip?: string;
    callerKey: string;
  }): Promise<PendingRequest> {
    const op = operatorOpRegistry.get(opts.opId);
    if (!op) {
      const req: PendingRequest = {
        id: this.genId(),
        opId: 'unknown',
        opName: '未注册的运维操作',
        opDanger: 'safe',
        args: opts.args,
        requestedBy: opts.actor,
        requestedFromIp: opts.ip,
        requestedAt: new Date().toISOString(),
        callerKey: opts.callerKey,
        status: 'rejected',
        error: messages.unknown_operation,
        logs: [],
      };
      return this.block(req, 'unknown_operation');
    }

    const req: PendingRequest = {
      id: this.genId(),
      opId: op.id,
      opName: op.name,
      opDanger: op.danger,
      purpose: opts.purpose,
      args: opts.args,
      requestedBy: opts.actor,
      requestedFromIp: opts.ip,
      requestedAt: new Date().toISOString(),
      callerKey: opts.callerKey,
      status: 'pending',
      logs: [],
    };
    try {
      if (op.id === RESTORE_LOGS) {
        if (!this.stateService) throw new Error('state not initialized');
        req.args = prepareLogRestore(this.stateService, opts.args);
      } else if (op.id === PUBLISHED_INDEX) {
        if (!this.stateService) throw new Error('state not initialized');
        req.args = await prepareIndexRequest({ stateService: this.stateService, repoRoot: this.repoRoot }, opts.args);
      } else if (op.prepareArgs) req.args = await op.prepareArgs(opts.args);
    } catch (error) {
      return this.block(req, error instanceof DatabaseApprovalError ? error.code
        : error instanceof UnsupportedDatabaseApproval ? 'database_engine_unsupported' : 'preflight_failed');
    }
    // Only share a pending preview maintenance request after rechecking the full
    // server-resolved target. This neither reuses a decision nor extends its TTL.
    const argsHash = argsHashFor(req.args);
    const maintenance = isMaintenanceOp(req.opId);
    if (maintenance || operatorReview(req.opId, req.args).read) {
      const pending = this.listPending().find(item => item.opId === req.opId && item.callerKey === req.callerKey
        && (!maintenance || item.purpose === req.purpose)
        && argsHashFor(item.args) === argsHash && this.get(item.id)?.status === 'pending');
      if (pending) return pending;
    }
    try { this.persist(req); }
    catch (error) {
      if (req.opId === RESTORE_LOGS) forgetLogRestore(req.args);
      throw error;
    }

    // 检查 session 自动通过 — 2026-05-28 session key 加 argsHash,防止
    // "批一条 dmesg 等于授权 7 天任意 root 命令" 的 High 级漏洞。
    const sessionKey = `${opts.callerKey}::${op.id}::${argsHash}`;
    const session = this.sessions.get(sessionKey);
    if (!onceOnly(req) && session && session.expiresAt > Date.now()) {
      req.status = 'approved';
      req.approvedBy = session.approvedBy;
      req.approvedAt = new Date().toISOString();
      req.approvedScope = 'session';
      // Count approvals, not successful executions. Pre-upgrade grants have no reliable baseline.
      if (session.autoApprovals !== undefined) session.autoApprovals++;
      this.persist(req);
      this.logEvent('operator.request.auto-approved', req, `session approved by ${session.approvedBy}`);
      // 异步执行
      void this.executeRequest(req);
      return req;
    }

    publishOperatorEvent('operator.request.created', { requestId: req.id, request: req });
    this.logEvent('operator.request.created', req, `AI 请求执行 op ${op.id}`);
    // 设 expire 计时器
    setTimeout(() => this.maybeExpire(req.id), REQUEST_TTL_MS + 500).unref?.();
    return req;
  }

  approve(opts: {
    requestId: string;
    scope: 'once' | 'session';
    approver: string;
  }): PendingRequest | null {
    const req = this.get(opts.requestId);
    if (!req || req.status !== 'pending') return null;
    req.status = 'approved';
    req.approvedBy = opts.approver;
    req.approvedAt = new Date().toISOString();
    req.approvedScope = onceOnly(req) ? 'once' : opts.scope;
    if (req.approvedScope === 'session') {
      // 2026-05-28:session 绑定到具体 args(High 级修复)。
      // 用户授权"7 天"= 只对**这条**(caller, op, args) 组合免重复确认,
      // 不再是"对这个 op 任何 args 都免确认"。
      const argsHash = argsHashFor(req.args);
      const sessionKey = `${req.callerKey}::${req.opId}::${argsHash}`;
      this.sessions.set(sessionKey, {
        grantId: crypto.randomUUID(), requestId: req.id, requestedBy: req.requestedBy,
        reviewTitle: operatorReview(req.opId, req.args).title, purpose: req.purpose, autoApprovals: 0,
        callerKey: req.callerKey,
        opId: req.opId,
        argsHash,
        approvedBy: opts.approver,
        approvedAt: req.approvedAt,
        expiresAt: Date.now() + SESSION_TTL_MS,
      });
    }
    this.persist(req);
    this.logEvent('operator.request.approved', req, `${opts.approver} 已允许(${req.approvedScope})`);
    publishOperatorEvent('operator.request.approved', { request: req });
    void this.executeRequest(req);
    return req;
  }

  reject(opts: { requestId: string; approver: string }): PendingRequest | null {
    const req = this.get(opts.requestId);
    if (!req || req.status !== 'pending') return null;
    if (req.opId === RESTORE_LOGS) forgetLogRestore(req.args);
    req.status = 'rejected';
    req.rejectedAt = new Date().toISOString();
    req.approvedBy = opts.approver;
    this.persist(req);
    this.logEvent('operator.request.rejected', req, `${opts.approver} 拒绝`);
    publishOperatorEvent('operator.request.rejected', { request: req });
    return req;
  }

  get(requestId: string): PendingRequest | null {
    const req = this.requests.get(requestId);
    // The event loop may lag past the timer deadline. Never approve a stale request.
    if (req?.status === 'pending' && Date.parse(req.requestedAt) + REQUEST_TTL_MS <= Date.now()) this.maybeExpire(requestId);
    return req ?? null;
  }

  listReceipts(callerKey: string, limit: number, scope?: { projectId: string; opId: string }) {
    if (!callerKey) return [];
    return [...this.requests.values()].reverse()
      .filter(req => req.callerKey === callerKey && (!scope ||
        (req.opId === scope.opId && req.args?.projectId === scope.projectId)))
      .map(req => operatorReceipt(this.get(req.id)!))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  listPending(): PendingRequest[] {
    return [...this.requests.values()]
      .filter((r) => r.status === 'pending')
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  // Owner-only inbox. Never copy SQL, command lines, output or driver errors into an alert.
  listAlerts() {
    const since = Date.now() - REQUEST_TTL_MS;
    return [...this.requests.values()].flatMap(req => {
      const { status, code, message, updatedAt: eventAt } = operatorReceipt(req);
      // Keep the five existing inbox labels, with a specific safe explanation for each code.
      const reason = status === 'not_accepted'
        ? (code === 'database_engine_unsupported' || code === 'unknown_operation' ? code : 'preflight_failed')
        : status === 'expired' ? 'expired'
        : status === 'failed' || status === 'unknown' ? 'execution_failed' : null;
      if (!reason || !(Date.parse(eventAt) >= since)) return [];
      const projectId = isDatabaseOp(req.opId) ? req.args?.projectId : undefined;
      const projectName = typeof projectId === 'string' ? this.stateService?.getProject?.(projectId)?.name : undefined;
      return [{ id: req.id, requestedAt: req.requestedAt, eventAt, projectName, reason,
        opName: operatorOpRegistry.get(req.opId)?.name ?? '未注册的运维操作', message }];
    }).sort((a, b) => b.eventAt.localeCompare(a.eventAt)).slice(0, 20);
  }

  listRecent(limit = 20): PendingRequest[] {
    return [...this.requests.values()]
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
      .slice(0, limit);
  }

  /** Explain an actual miss without comparing different identities or disclosing the old arguments. */
  reuseNotice(req: PendingRequest): string {
    if (onceOnly(req)) return '这类变更逐次核对，只允许本次。';
    const hash = argsHashFor(req.args);
    const matches = [...this.sessions.values()].filter(s => s.callerKey === req.callerKey && s.opId === req.opId);
    if (matches.some(s => s.argsHash === hash && s.expiresAt > Date.now())) {
      return '本申请早于现有授权，不会自动补执行。请核对是否重复提交。';
    }
    if (matches.some(s => s.argsHash === hash && s.expiresAt <= Date.now())) return '相同操作的 7 天授权已到期。';
    if (matches.some(s => s.argsHash !== hash && s.expiresAt > Date.now())) {
      return req.opId === 'shell.run' ? '已有授权的命令或参数与本次不同。' : '本次目标或参数与已有授权不同。';
    }
    // The persisted list is newest-first, while live requests append in submission order.
    // Choose by decision time, including when approvals arrived out of submission order.
    const previous = [...this.requests.values()]
      .filter(r => r.approvedScope && r.opId === req.opId && r.callerKey === req.callerKey && argsHashFor(r.args) === hash)
      .sort((a, b) => (b.approvedAt ?? b.requestedAt).localeCompare(a.approvedAt ?? a.requestedAt)
        || b.requestedAt.localeCompare(a.requestedAt) || b.id.localeCompare(a.id))[0];
    if (previous?.approvedScope === 'once') return '上次只允许执行一次。';
    if (previous?.approvedScope === 'session') return '此前匹配的授权已失效或被撤销。';
    return '当前发起凭据没有匹配的有效授权。';
  }

  activeGrants() {
    return this.listSessions().map(s => ({
      id: s.grantId, requestId: s.requestId, requestedBy: s.requestedBy,
      opName: s.reviewTitle ?? operatorOpRegistry.get(s.opId)?.name ?? s.opId,
      purpose: s.purpose, autoApprovals: s.autoApprovals,
      approvedAt: s.approvedAt, expiresAt: s.expiresAt,
    }));
  }

  revokeGrant(id: string, actor: string): boolean {
    for (const [key, session] of this.sessions) {
      if (session.grantId !== id || session.expiresAt <= Date.now()) continue;
      this.sessions.delete(key);
      try { this.persistAll(true); } catch (error) {
        this.sessions.set(key, session);
        throw error;
      }
      this.logStore?.record({ category: 'system', severity: 'info', source: 'operator-approval',
        action: 'operator.approval.revoked', message: '撤销运维操作授权',
        details: { actor, opId: session.opId, requestId: session.requestId, grantId: id } });
      return true;
    }
    return false;
  }

  listSessions(): SessionApproval[] {
    const now = Date.now();
    return [...this.sessions.values()].filter((s) => s.expiresAt > now);
  }

  /**
   * 2026-05-28:撤销同一 caller+op 下**所有 argsHash** 变体的 session。
   * 这是"用户主动撤销 op 全部授权"的语义,与按精确 args 撤销不同。
   * 返回删了几条。
   */
  revokeSession(callerKey: string, opId: string): boolean {
    const prefix = `${callerKey}::${opId}::`;
    let deleted = 0;
    for (const key of [...this.sessions.keys()]) {
      if (key.startsWith(prefix)) {
        this.sessions.delete(key);
        deleted += 1;
      }
    }
    if (deleted > 0) this.persistAll();
    return deleted > 0;
  }

  // ── 内部 ──────────────────────────────────────────────────────────

  private async executeRequest(req: PendingRequest): Promise<void> {
    if (!this.shell || !this.stateService) {
      req.status = 'failed';
      req.error = 'approval service not initialized';
      this.persist(req);
      publishOperatorEvent('operator.request.failed', { request: req });
      return;
    }
    const op = operatorOpRegistry.get(req.opId);
    if (!op) {
      req.status = 'failed';
      req.error = `op '${req.opId}' missing at execute time`;
      this.persist(req);
      publishOperatorEvent('operator.request.failed', { request: req });
      return;
    }
    req.startedAt = new Date().toISOString();
    const log = (level: 'info' | 'warning' | 'error', message: string): void => {
      const line = { ts: new Date().toISOString(), level, message };
      req.logs.push(line);
      // 限长
      if (req.logs.length > 200) req.logs.splice(0, req.logs.length - 200);
      this.persist(req);
      publishOperatorEvent('operator.request.log', { requestId: req.id, line });
    };
    const ctx: OperatorOpContext = {
      shell: this.shell,
      stateService: this.stateService,
      repoRoot: this.repoRoot,
      serverEventLogStore: this.logStore,
      actor: req.opId === PUBLISHED_INDEX ? req.approvedBy || '' : req.requestedBy,
      log,
    };
    try {
      let result: { summary: string; details?: Record<string, unknown> };
      if (req.opId === 'shell.run') {
        const command = String((req.args ?? {}).command || '').trim();
        if (!command) throw new Error('args.command 不能为空');
        log('warning', `执行 shell: ${command.slice(0, 200)}`);
        const r = await this.shell.exec(command, { timeout: 60_000 });
        log('info', `exit=${r.exitCode}`);
        result = {
          summary: `shell 命令完成 (exit=${r.exitCode})`,
          details: { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr },
        };
        if (r.exitCode !== 0) {
          req.result = result;
          req.executionReason = 'shell_exit_nonzero';
          throw new Error(messages.shell_exit_nonzero);
        }
      } else {
        result = await op.run(ctx, req.args);
        if (req.opId === 'host.stats') req.hostProbesChecked = true;
      }
      req.status = 'completed';
      req.result = result;
      req.finishedAt = new Date().toISOString();
      this.persist(req);
      this.logEvent('operator.request.completed', req, result.summary);
      publishOperatorEvent('operator.request.completed', { request: req });
    } catch (err) {
      req.status = 'failed';
      if (err instanceof HostStatsIncomplete && req.opId === 'host.stats') {
        req.hostProbesChecked = true;
        req.executionReason = 'host_stats_incomplete';
        req.result = { summary: err.message, details: err.samples };
      }
      if (err instanceof ReleaseLogWriteUnconfirmed) req.executionReason = 'execution_unknown';
      else if (req.opId === RESTORE_LOGS) req.executionReason = 'release_log_snapshot_changed';
      if (err instanceof DatabaseApprovalError) req.executionReason = err.code;
      req.error = req.executionReason ? messages[req.executionReason] : messages.execution_failed;
      req.finishedAt = new Date().toISOString();
      this.persist(req);
      this.logEvent('operator.request.failed', req, req.error);
      publishOperatorEvent('operator.request.failed', { request: req });
    }
  }

  private block(req: PendingRequest, reason: PreflightReason): PendingRequest {
    req.status = 'rejected';
    req.rejectedAt = new Date().toISOString();
    req.preflightReason = reason;
    req.error ||= messages[reason];
    // There is no executable request to approve. Persist only the verified project association.
    req.args = isDatabaseOp(req.opId) && typeof req.args?.projectId === 'string'
      ? { projectId: req.args.projectId } : undefined;
    this.persist(req);
    publishOperatorEvent('operator.request.rejected', { requestId: req.id, reason });
    this.logEvent('operator.request.rejected', req, messages[reason]);
    return req;
  }

  private persist(req: PendingRequest): void {
    // 已受理请求优先。预检拒绝和其他终态均不能挤掉正在待批或执行的记录。
    if (!this.requests.has(req.id) && this.requests.size >= REQUEST_HISTORY_MAX) {
      const oldest = [...this.requests.values()]
        .filter(item => item.status !== 'pending' && item.status !== 'approved')
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
      if (!oldest) throw new OperatorQueueFull();
      this.requests.delete(oldest.id);
    }
    this.requests.set(req.id, req);
    this.persistAll();
  }

  private maybeExpire(requestId: string): void {
    const req = this.requests.get(requestId);
    if (req && req.status === 'pending') {
      if (req.opId === RESTORE_LOGS) forgetLogRestore(req.args);
      req.status = 'expired';
      req.finishedAt = new Date().toISOString();
      this.persist(req);
      this.logEvent('operator.request.expired', req, messages.expired);
      publishOperatorEvent('operator.request.rejected', { request: req });
    }
  }

  private genId(): string {
    return `req-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  }

  private restore(): void {
    for (const previous of this.requests.values()) {
      if (previous.opId === RESTORE_LOGS) forgetLogRestore(previous.args);
    }
    this.requests.clear();
    this.sessions.clear();
    if (!this.storagePath || !fs.existsSync(this.storagePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as Partial<PersistedOperatorApprovalState>;
      const now = Date.now();
      for (const req of Array.isArray(parsed.requests) ? parsed.requests : []) {
        if (!req || typeof req.id !== 'string' || typeof req.requestedAt !== 'string') continue;
        if (req.status === 'approved') {
          req.status = 'failed';
          req.executionReason = 'execution_unknown';
          req.error = interruptedMessage;
          req.finishedAt = new Date(now).toISOString();
        }
        if (req.status === 'pending' && req.opId === RESTORE_LOGS) {
          // No import bytes are written to the inbox. Never approve a stale digest after restart.
          req.error = messages.release_log_source_expired;
          req.status = 'expired';
          req.finishedAt = new Date(now).toISOString();
        }
        if (req.status === 'pending') {
          const expiresAt = new Date(req.requestedAt).getTime() + REQUEST_TTL_MS;
          if (!Number.isFinite(expiresAt) || expiresAt <= now) {
            req.status = 'expired';
            if (Number.isFinite(expiresAt)) req.finishedAt = new Date(expiresAt).toISOString();
          } else {
            setTimeout(() => this.maybeExpire(req.id), expiresAt - now + 500).unref?.();
          }
        }
        this.requests.set(req.id, req);
      }
      for (const session of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
        if (!session || typeof session.callerKey !== 'string' || typeof session.opId !== 'string') continue;
        if (!Number.isFinite(session.expiresAt) || session.expiresAt <= now) continue;
        session.grantId ||= crypto.randomUUID();
        this.sessions.set(`${session.callerKey}::${session.opId}::${session.argsHash}`, session);
      }
      this.persistAll();
    } catch (err) {
      this.logStore?.record({
        category: 'system', severity: 'error', source: 'operator-approval',
        action: 'operator.approval.restore.failed',
        message: '运维审批状态恢复失败，已从空状态启动',
        error: { message: (err as Error).message },
      });
    }
  }

  private persistAll(requireSave = false): void {
    if (!this.storagePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true, mode: 0o700 });
      const state: PersistedOperatorApprovalState = {
        version: 1,
        requests: [...this.requests.values()]
          .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
          .slice(0, REQUEST_HISTORY_MAX),
        sessions: [...this.sessions.values()].filter((session) => session.expiresAt > Date.now()),
      };
      const tempPath = `${this.storagePath}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tempPath, 0o600);
      fs.renameSync(tempPath, this.storagePath);
      fs.chmodSync(this.storagePath, 0o600);
    } catch (err) {
      this.logStore?.record({
        category: 'system', severity: 'error', source: 'operator-approval',
        action: 'operator.approval.persist.failed',
        message: '运维审批状态持久化失败',
        error: { message: (err as Error).message },
      });
      if (requireSave) throw err;
    }
  }

  private logEvent(action: string, req: PendingRequest, message: string): void {
    this.logStore?.record({
      category: 'system',
      severity: action.includes('failed') || action.includes('rejected') ? 'warn' : 'info',
      source: 'operator-approval',
      action,
      message,
      details: { requestId: req.id, opId: req.preflightReason === 'unknown_operation' ? 'unknown' : req.opId,
        actor: req.requestedBy, status: req.status, preflightReason: req.preflightReason,
        ...(req.opId === RESTORE_LOGS && req.args ? { importDigest: argsHashFor(req.args) } : {}) },
    });
  }
}

function publishOperatorEvent(
  type:
    | 'operator.request.created'
    | 'operator.request.approved'
    | 'operator.request.rejected'
    | 'operator.request.log'
    | 'operator.request.completed'
    | 'operator.request.failed',
  data: Record<string, unknown>,
): void {
  cdsEventsBus.publish(type, data);
}

export const operatorApprovalService = new OperatorApprovalService();
