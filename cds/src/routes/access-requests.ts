/**
 * 被动授权(Passive Access Grant)— 最短路径,用户只点一次「批准」。
 *
 * 单份草稿走独立 draft-access-requests。经过人类审批后仅限指定目标，不签项目密钥。
 * 普通项目链路(用户只碰 1 处):
 *   1. Agent 需要权限时,直接 POST /api/projects/:id/access-requests 发起申请。
 *      **无需任何预置密钥**(免密 + 按项目限量防刷);接口当场返回一个一次性
 *      「轮询票据」(pollToken)只给发起方。
 *   2. 右下角弹「授权申请」→ 用户点**批准**(唯一动作)→ CDS 当场签发一把
 *      全权项目 AgentKey(授权密钥),明文临时挂在申请记录上。
 *   3. Agent 凭 pollToken 轮询 GET .../:reqId 取走授权密钥(一次性,取走即清空),
 *      之后凭它做接下来的所有事(含直接从 CDS 读项目环境变量)。
 *
 * 安全:
 *   - 发起是免密的,但**只能创建一条 pending 申请**——不读不写不签发。按项目设
 *     pending 上限挡刷量;真正的密钥签发 100% 由用户亲手点批准,免密发起泄漏顶多
 *     是右下角多几条待批申请(骚扰),绝不会泄露任何密钥。
 *   - pollToken 只在发起响应里返回一次,攻击者拿不到 → 取不走别人批准的密钥。
 *   - 授权密钥明文只交付发起方一次,操作员审批面板永远看不到。
 */

import { Router } from 'express';
import { closeAccessTask, registerTaskRequests, resolvePreview, taskLifetime, type DraftTargetResolver, type FeedbackTargetResolver } from './task-access.js';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import type { StateService } from '../services/state.js';
import type { AccessRequest, AccessInboxItem, AgentKey, GlobalAgentKey } from '../types.js';
import { isPreviewInstance } from '../services/preview-instance.js';
import { collaborationTarget } from '../services/device-collaboration.js';
import { deviceMetadata } from '../services/device-label.js';
import { maskSecrets } from '../services/secret-masker.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';
import { inspectAccessRecovery, principalRecoveryBlock, recoveryMessage } from '../services/access-recovery.js';
import { bootstrapTarget } from '../services/bootstrap-target.js';
import { PROJECT_CREDENTIAL_TTL_DAYS } from '../services/identity.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import { humanPrincipalId } from '../services/human-project-access.js';
import { hasActiveGrant } from '../services/identity.js';
import { accessRequestNotificationRecipient, findNotificationKey, keyNotificationRecipient } from '../services/key-notification-routing.js';
import type { NotificationKeyRef } from '../types.js';

export interface AccessRequestsRouterDeps {
  resolveDraftTarget?: DraftTargetResolver;
  resolveFeedbackTarget?: FeedbackTargetResolver;
  stateService: StateService;
  /**
   * CDS 鉴权模式。disabled 模式(本地 dev,全站无鉴权)下没有任何中间件会标记
   * cookie/github 身份,此时审批盒所在的 dashboard 用户「就是」操作员,审批必须
   * 放行;否则 approve/reject/list 会对所有人 403,本地 dev 用不了。
   */
  authMode?: 'disabled' | 'basic' | 'github';
  /** SSO can require login even when local and GitHub login are disabled. */
  isSsoEnabled?: () => boolean;
}

/** Audit retention: decided access requests disappear from list after 7d. */
const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 免密发起的防刷上限:同一项目最多这么多条待批申请。 */
const MAX_PENDING_PER_PROJECT = 10;
const BOOTSTRAP_PROJECT_ID = '__new_project__';

function newRequestId(): string {
  return randomBytes(6).toString('hex');
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Extract the poll token from the X-Poll-Token header ONLY.
 *
 * 故意不收 ?token= query —— URL 会被 HTTP 日志(req.originalUrl)和 activity 广播
 * (query)原样记录且不脱敏,把「能取走授权密钥的票据」泄进日志/订阅者,别人就能
 * 在批准后抢先取走密钥。header 名含 'token' 已被日志 redactor 脱敏,安全。
 */
function extractPollToken(req: import('express').Request): string {
  const h = req.headers['x-poll-token'];
  return typeof h === 'string' ? h : '';
}

/** Strip the authorization-key plaintext + poll-token hash before returning to operator UI. */
function publicView(r: AccessInboxItem, state: StateService) {
  const { issuedKeyPlaintext: _k, pollTokenHash: _t, designRecoveryKeyId: _d, notificationKey: _n, sourceCredentialId: _source, task, ...rest } = r;
  if (task) return { ...rest, task: { target: task.target, label: task.label, validUntil: task.validUntil } };
  const recipient = accessRequestNotificationRecipient(r, state);
  if (recipient !== undefined) rest.notificationAccountId = recipient;
  if (r.kind === 'bootstrap' && r.status === 'pending' && bootstrapTarget(r.requestedProject)) {
    return { ...rest, targetBound: true };
  }
  return rest;
}

export function isAccessRequestRecipient(item: AccessRequest, req: unknown, legacyAudience: boolean, state?: StateService): boolean {
  const account = accessRequestNotificationRecipient(item, state);
  if (account === undefined) return legacyAudience;
  if (typeof account !== 'string' || account !== verifiedHumanAccountId(req)) return false;
  if (!state || isHumanSystemOwner(req)) return true;
  if (!item.notificationKey) return true;
  if (item.notificationKey.kind !== 'project') return false;
  const principalId = humanPrincipalId(account);
  return state.getPrincipal(principalId)?.status === 'active' && hasActiveGrant(state.getProjectGrants(), principalId, item.notificationKey.projectId);
}

/** 从请求头里取出调用方出示的凭据明文（两种写法等价，与鉴权中间件同一口径）。 */
function presentedKey(req: { headers: Record<string, unknown> }): string {
  const header = req.headers['x-ai-access-key'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

function globalNotification(state: StateService, plaintext: string, projectId?: string): Pick<AccessRequest, 'notificationAccountId' | 'notificationKey'> {
  if (!plaintext.startsWith('cdsg_')) return {};
  const credential = state.findGlobalAgentKeyForAuth(plaintext);
  if (!credential || (projectId && credential.access.projects !== 'all' && !credential.access.projects.includes(projectId))) {
    return { notificationAccountId: null };
  }
  return notificationSource(state, { kind: 'global', id: credential.keyId });
}

function notificationSource(state: StateService, ref: NotificationKeyRef): Pick<AccessRequest, 'notificationAccountId' | 'notificationKey'> {
  const key = findNotificationKey(state, ref);
  if (!key || key.issuedByAccountId === undefined) return {};
  return { notificationAccountId: keyNotificationRecipient(key), notificationKey: ref };
}

export function createAccessRequestsRouter(deps: AccessRequestsRouterDeps): Router {
  const { stateService } = deps;
  const authDisabled = deps.authMode === 'disabled';
  const router = Router();
  router.use((_req, _res, next) => {
    stateService.expireBootstrapAccessRequests();
    next();
  });

  if (deps.resolveDraftTarget) registerTaskRequests(router, stateService, deps.resolveDraftTarget, MAX_PENDING_PER_PROJECT, deps.resolveFeedbackTarget);

  router.get('/projects/:id/access-status', (req, res) => {
    const project = stateService.getProject(req.params.id);
    const proof = project && inspectAccessRecovery(stateService, project.id, presentedKey(req));
    if (!proof) {
      res.status(401).json({ error: 'recovery_credential_required', message: '无法核对原访问凭据，未改变任何授权。' }); return;
    }
    const includeProjectPrincipal = req.query.include === 'project-principal';
    const device = req.query.include === 'device' && proof.kind === 'project' && proof.state === 'ready'
      ? project!.agentKeys?.find(k => k.id === proof.credentialId && k.issuedByCredentialId) : undefined;
    const parent = device && stateService.getUserCredentials().find(c => c.id === device.issuedByCredentialId);
    const deviceScope = parent?.memberScoped && parent.principalId === proof.principalId
      ? (parent.projectCollaboration && project!.agentKeyCollaboration && !project!.mirror ? 'collaboration' : 'preview')
      : undefined;
    if (includeProjectPrincipal || device) res.setHeader('Cache-Control', 'no-store');
    res.json({
      projectId: project!.id,
      state: proof.state,
      message: recoveryMessage(proof.state),
      ...(device ? { principalId: proof.principalId, sourceCredentialId: device.issuedByCredentialId } : {}),
      ...(deviceScope && device && proof.principalId ? {
        deviceScope,
        canConfirmCollaboration: deviceScope === 'preview' && Boolean(collaborationTarget(stateService, project!.id, device.id, proof.principalId)),
      } : {}),
      ...(includeProjectPrincipal && proof.kind === 'project' && proof.principalId
        ? { principalId: proof.principalId } : {}),
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  // Agent 通道:发起 / 轮询(免密,server.ts 已把这两个路径放行为 public)
  // ───────────────────────────────────────────────────────────────────────

  // 发起授权申请(免密 + 按项目限量)。返回一次性 pollToken。
  router.post('/projects/:id/access-requests', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `Project '${req.params.id}' does not exist.` });
      return;
    }
    if (stateService.countPendingAccessRequests(project.id) >= MAX_PENDING_PER_PROJECT) {
      res.status(429).json({
        error: 'too_many_pending',
        message: `项目 '${project.id}' 已有 ${MAX_PENDING_PER_PROJECT} 条待批授权申请,请先在 CDS 右下角处理。`,
      });
      return;
    }

    const body = (req.body || {}) as { agentName?: string; purpose?: string; designAccess?: unknown };
    const { designAccess } = body;
    if (designAccess !== undefined && designAccess !== 'read' && designAccess !== 'feedback' && designAccess !== 'publish') {
      res.status(400).json({ error: 'invalid_design_access', message: '请选择设计只读、实施反馈或稿件发布权限' });
      return;
    }
    if (designAccess && project.mirror) {
      res.status(409).json({ error: 'design_project_mirrored', message: '请在原 CDS 项目申请设计权限' });
      return;
    }
    const agentName = typeof body.agentName === 'string' && body.agentName.trim()
      ? body.agentName.trim().slice(0, 100) : 'AI Agent';
    const purpose = typeof body.purpose === 'string' && body.purpose.trim()
      ? maskSecrets(body.purpose.trim().slice(0, 500)) : designAccess ? '请求当前项目的设计访问权限。' : '请求项目访问权限。';

    // 这条路由是免鉴权的（鸡生蛋：还没凭据才来申请），所以主体身份只能在这里
    // 核对原身份：已知身份停用或项目撤权时只等待恢复，不能退成匿名申请。
    // 无凭据的首次接入保持兼容；已知项目密钥也保留原主体约束。
    const key = presentedKey(req);
    const proof = inspectAccessRecovery(stateService, project.id, key);
    if (!designAccess && proof?.design) {
      res.status(403).json({ error: 'design_key_scope', message: '设计凭据只能用于申请当前项目的设计权限' });
      return;
    }
    if (proof?.design?.revoked) {
      res.status(403).json({ error: 'design_key_revoked', message: '原设计凭据已吊销，无法续用原作者身份' });
      return;
    }
    if (key.startsWith('cdsu_') || key.startsWith('cdsp_')) {
      if (!proof || (proof.kind === 'user' && proof.state === 'credential-unusable')) {
        res.status(401).json({ error: 'recovery_credential_invalid', message: '原身份凭据已失效，不能改为匿名申请；请管理员恢复原身份。' }); return;
      }
      if (['account-disabled', 'project-access-revoked', 'access-update-pending'].includes(proof.state)) {
        res.status(proof.state === 'access-update-pending' ? 409 : 403)
          .json({ error: proof.state, message: recoveryMessage(proof.state) }); return;
      }
    }
    const principalId = proof?.principalId;
    const notification = proof?.credentialId ? notificationSource(stateService, proof.kind === 'project'
      ? { kind: 'project', projectId: project.id, id: proof.credentialId }
      : { kind: 'user', id: proof.credentialId }) : globalNotification(stateService, key, project.id);

    const pollToken = randomBytes(24).toString('base64url');
    const item: AccessRequest = {
      id: newRequestId(),
      kind: 'project',
      projectId: project.id,
      pollTokenHash: sha256(pollToken),
      ...deviceMetadata(req.body?.deviceLabel),
      agentName,
      purpose,
      status: 'pending',
      createdAt: new Date().toISOString(),
      ...notification,
      ...(proof?.kind === 'user' ? { sourceCredentialId: proof.credentialId } : {}),
      ...(principalId ? { principalId } : {}),
      ...(designAccess ? { designAccess } : {}),
      ...(designAccess && proof?.design ? { designRecoveryKeyId: proof.design.keyId } : {}),
    };
    stateService.addAccessRequest(item);
    cdsEventsBus.publish('access-request.created', {
      requestId: item.id, projectId: project.id, agentName, purpose, designAccess,
    });
    // 调用方允许用 slug 发起，但后续项目级操作必须使用真实 project.id。
    // 把解析结果随申请返回，避免 CLI 把别名写进 credentials.json 后 project_mismatch。
    res.status(201).json({ requestId: item.id, pollToken, status: 'pending', projectId: project.id, designAccess });
  });

  // 首次接入:免密申请一把一次性「只能创建项目」授权。批准后签发 create-only
  // cdsg_ key；它创建首个项目后会由 projects 路由自动吊销并换成项目级 key。
  router.post('/bootstrap-access-requests', (req, res) => {
    if (stateService.countPendingAccessRequests(BOOTSTRAP_PROJECT_ID) >= MAX_PENDING_PER_PROJECT) {
      res.status(429).json({
        error: 'too_many_pending',
        message: `已有 ${MAX_PENDING_PER_PROJECT} 条待批的新项目接入申请,请先在 CDS 右下角处理。`,
      });
      return;
    }
    const body = (req.body || {}) as { agentName?: string; purpose?: string; requestedProject?: unknown; waitSeconds?: number };
    const agentName = typeof body.agentName === 'string' && body.agentName.trim()
      ? body.agentName.trim().slice(0, 100) : 'AI Agent';
    const purpose = typeof body.purpose === 'string' && body.purpose.trim()
      ? maskSecrets(body.purpose.trim().slice(0, 500)) : '申请一次性创建新项目权限。';
    const target = bootstrapTarget(body.requestedProject);
    if (!target) {
      res.status(400).json({ error: 'bootstrap_target_required', message: '请让 Agent 提供1至60字符的项目名称和完整 Git 仓库，再提交接入申请；不需要复制密钥。' });
      return;
    }
    const pollToken = randomBytes(24).toString('base64url');
    const notification = globalNotification(stateService, presentedKey(req));
    const item: AccessRequest = {
      id: newRequestId(),
      kind: 'bootstrap',
      ...notification,
      expiresAt: new Date(Date.now() + Math.min(3600, Math.max(10, Number.isFinite(body.waitSeconds) ? body.waitSeconds! : 600)) * 1000).toISOString(),
      requestedProject: target,
      targetBound: true,
      projectId: BOOTSTRAP_PROJECT_ID,
      pollTokenHash: sha256(pollToken),
      ...deviceMetadata(req.body?.deviceLabel),
      agentName,
      purpose,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    stateService.addAccessRequest(item);
    cdsEventsBus.publish('access-request.created', {
      requestId: item.id,
      projectId: item.projectId,
      kind: item.kind,
      agentName,
      purpose,
    });
    res.status(201).json({ requestId: item.id, pollToken, status: 'pending' });
  });

  // 轮询授权结果(凭 pollToken)。批准后一次性交付授权密钥明文。
  router.get('/projects/:id/access-requests/:reqId', (req, res) => {
    // 用 getProject 把 slug/id 都解析成 project.id 再比对 —— 发起时存的是
    // project.id,调用方可能用 slug 轮询,直接字面比对会误判 404。
    const project = stateService.getProject(req.params.id);
    const item = stateService.getAccessRequest(req.params.reqId);
    if (!project || !item || item.draftTask || item.task || item.projectId !== project.id) {
      res.status(404).json({ error: 'request_not_found', message: `Access request '${req.params.reqId}' not found.` });
      return;
    }
    // 校验 pollToken(timing-safe)——只有发起方持有。
    const token = extractPollToken(req);
    const tokenHash = token ? sha256(token) : '';
    const ok = tokenHash.length === item.pollTokenHash.length
      && timingSafeEqual(Buffer.from(tokenHash, 'hex'), Buffer.from(item.pollTokenHash, 'hex'));
    if (!ok) {
      res.status(403).json({ error: 'poll_token_invalid', message: '轮询票据无效。' });
      return;
    }

    const blocked = item.principalId && item.status !== 'rejected'
      ? principalRecoveryBlock(stateService, item.principalId, project.id) : undefined;
    if (blocked) {
      res.json({ status: 'blocked', recoveryState: blocked, message: recoveryMessage(blocked) }); return;
    }

    if (item.status === 'pending') {
      res.json({ status: 'pending' });
      return;
    }
    if (item.status === 'rejected') {
      res.json({ status: 'rejected', rejectReason: item.rejectReason || null });
      return;
    }
    // approved
    if (item.issuedKeyPlaintext && !item.deliveredAt) {
      const authorizationKey = item.issuedKeyPlaintext;
      stateService.updateAccessRequest(item.id, { issuedKeyPlaintext: undefined, deliveredAt: new Date().toISOString() });
      res.json({ status: 'approved', authorizationKey, designAccess: item.designAccess });
      return;
    }
    res.json({ status: 'approved', delivered: true });
  });

  router.get('/bootstrap-access-requests/:reqId', (req, res) => {
    const item = stateService.getAccessRequest(req.params.reqId);
    if (!item || item.kind !== 'bootstrap' || item.projectId !== BOOTSTRAP_PROJECT_ID) {
      res.status(404).json({ error: 'request_not_found', message: `Access request '${req.params.reqId}' not found.` });
      return;
    }
    const token = extractPollToken(req);
    const tokenHash = token ? sha256(token) : '';
    const matches = tokenHash.length === item.pollTokenHash.length
      && timingSafeEqual(Buffer.from(tokenHash, 'hex'), Buffer.from(item.pollTokenHash, 'hex'));
    if (!matches) {
      res.status(403).json({ error: 'poll_token_invalid', message: '轮询票据无效。' });
      return;
    }
    if (item.status === 'expired' || item.status === 'cancelled') {
      res.json({ status: item.status, message: '申请已结束，未保留建项目权限。请重新运行接入命令。' });
      return;
    }
    if (item.status === 'pending') {
      res.json({ status: 'pending' });
      return;
    }
    if (item.status === 'rejected') {
      res.json({ status: 'rejected', rejectReason: item.rejectReason || null });
      return;
    }
    if (item.issuedKeyPlaintext && !item.deliveredAt) {
      const authorizationKey = item.issuedKeyPlaintext;
      stateService.updateAccessRequest(item.id, { issuedKeyPlaintext: undefined, deliveredAt: new Date().toISOString() });
      cdsEventsBus.publish('access-request.progress', { requestId: item.id, stage: 'delivered' });
      res.json({ status: 'approved', authorizationKey });
      return;
    }
    res.json({ status: 'approved', delivered: true });
  });

  // 发起者超时或中断时收回未使用的一次建项目权限；票据只认 header。
  router.delete('/bootstrap-access-requests/:reqId', (req, res) => {
    const item = stateService.getAccessRequest(req.params.reqId);
    if (!item || item.kind !== 'bootstrap') {
      res.status(404).json({ error: 'request_not_found' }); return;
    }
    const tokenHash = sha256(extractPollToken(req));
    if (tokenHash.length !== item.pollTokenHash.length
      || !timingSafeEqual(Buffer.from(tokenHash, 'hex'), Buffer.from(item.pollTokenHash, 'hex'))) {
      res.status(403).json({ error: 'poll_token_invalid' }); return;
    }
    if (item.createdProject) {
      res.status(409).json({ error: 'project_already_created', message: '项目已创建，未撤销项目权限。' }); return;
    }
    // 清理只终止仍在途的申请；原审批决定、终态时间与事件均保持。
    if (item.status !== 'pending' && item.status !== 'approved') {
      res.json({ cancelled: item.status === 'cancelled', status: item.status }); return;
    }
    if (item.issuedKeyId) stateService.revokeGlobalAgentKey(item.issuedKeyId);
    stateService.updateAccessRequest(item.id, {
      status: 'cancelled',
      issuedKeyPlaintext: undefined, decidedAt: new Date().toISOString(),
    });
    cdsEventsBus.publish('access-request.decided', { requestId: item.id, status: 'cancelled' });
    res.json({ cancelled: true });
  });

  // ───────────────────────────────────────────────────────────────────────
  // 操作员通道:列表 / 批准 / 拒绝(走全局中间件 cookie / 全权 key 鉴权)
  // ───────────────────────────────────────────────────────────────────────

  router.get('/access-requests', (req, res) => {
    // 列表是操作员审批盒的数据源,只给登录用户。机器密钥不得跨项目枚举别人的
    // 申请方/用途(信息泄露),与 approve/reject 的人类门槛保持一致。
    const inboxOnly = req.query.queue === 'mine';
    const all = req.query.queue === 'all';
    if (inboxOnly) {
      if (!verifiedHumanAccountId(req)) {
        res.status(403).json({ error: 'human_account_required', message: '请登录后查看自己的授权通知' });
        return;
      }
    } else if (!requireHumanOperator(req, res)) return;
    const decidedCount = stateService.listAccessRequests().filter((r) => r.status !== 'pending').length;
    if (decidedCount > 20) stateService.pruneAccessRequests(AUDIT_RETENTION_MS);
    const list = stateService.listAccessRequests()
      .filter(item => all || isAccessRequestRecipient(item, req, !inboxOnly, stateService))
      .map(item => ({
      ...publicView(item, stateService),
      ...(item.kind === 'bootstrap' && item.status === 'approved' && item.createdProject
        && stateService.isProjectRemovalConfirmed(item.createdProject.id) ? { receiptArchived: true, creationReceiptEnabled: false } : {}),
      ...(item.kind !== 'bootstrap' ? { projectName: stateService.getProject(item.projectId)?.name } : {}),
    }));
    res.json({ requests: list, pendingCount: list.filter((r) => r.status === 'pending').length });
  });

  function decider(req: import('express').Request): string {
    // github 模式身份在 cdsUser.githubLogin(不是 .login),否则审计里全是 'operator'、
    // 签发的 AgentKey.createdBy 也丢了「谁批的」。两个字段都读。
    const gh = (req as unknown as {
      cdsUser?: { login?: string; githubLogin?: string; username?: string };
    }).cdsUser;
    if (gh?.githubLogin) return gh.githubLogin;
    if (gh?.login) return gh.login;
    if (gh?.username) return gh.username;
    if ((req as unknown as { _cdsCookieAuth?: boolean })._cdsCookieAuth) return 'cookie';
    return 'operator';
  }

  // 授权审批必须是「登录的人」在 CDS 界面做的决定,不接受任何机器密钥
  // (static AI key / cdsg_ 全局 key / cdsp_ 项目 key)。否则审批端点不在
  // /projects/:id 下、不过 assertProjectAccess,项目 A 的 cdsp_ key 就能批准
  // 项目 B 的申请并签发 B 的全权密钥(跨项目越权)。这违背「人审批」模型。
  function requireHumanOperator(req: import('express').Request, res: import('express').Response): boolean {
    // disabled 模式全站无鉴权,dashboard 用户即操作员 → 放行(否则本地 dev 用不了)。
    if (authDisabled) return true;
    if (!isAuthenticatedHuman(req)) {
      res.status(403).json({
        error: 'human_approval_required',
        message: '授权审批必须由登录用户在 CDS 界面完成,机器密钥(API key)不可批准/拒绝授权申请。',
      });
      return false;
    }
    if (!isHumanSystemOwner(req)) {
      res.status(403).json({ error: 'system_owner_required', message: '请联系 CDS 系统管理员查看和处理授权申请。' });
      return false;
    }
    return true;
  }

  // 依据申请范围发放凭据，由原申请的轮询票据领取一次。
  // Local development has an open dashboard, with no human sessions. Only its
  // direct, same-origin loopback UI participates in the local operator convention.
  // A machine credential, proxy or public preview is never a dashboard decision.
  function canDecideTask(req: import('express').Request) {
    if (presentedKey(req) || req.get('x-poll-token') || '_aiSession' in req || 'cdsProjectKey' in req) return false;
    if (isHumanSystemOwner(req)) return true;
    if (!authDisabled || deps.isSsoEnabled?.() || isPreviewInstance() || isAuthenticatedHuman(req)) return false;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return false;
    if (Object.keys(req.headers).some(k => k.startsWith('x-forwarded-') || k === 'forwarded' || k === 'x-real-ip')) return false;
    const host = req.get('host');
    return !!host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)
      && req.get('origin') === req.protocol + '://' + host && req.get('sec-fetch-site') === 'same-origin';
  }

  router.post('/access-requests/:reqId/approve', (req, res) => {
    if (!requireHumanOperator(req, res)) return;
    const item = stateService.getAccessRequest(req.params.reqId);
    if (!item) {
      res.status(404).json({ error: 'request_not_found', message: `Access request '${req.params.reqId}' not found.` });
      return;
    }
    if (item.status !== 'pending') {
      res.status(409).json({ error: 'already_decided', message: `Access request already ${item.status}.` });
      return;
    }
    if (item.designAccess && (!authDisabled || deps.isSsoEnabled?.()) && !isHumanSystemOwner(req)) {
      res.status(403).json({ error: 'system_owner_required', message: '设计权限申请由 CDS 系统管理员批准' });
      return;
    }
    // Bootstrap requests issue a create-only key. Project requests may carry a design scope.
    const now = new Date();
    if (item.kind === 'bootstrap') {
      const target = bootstrapTarget(item.requestedProject);
      if (!target) {
        res.status(409).json({ error: 'bootstrap_target_required', message: '这条旧申请未绑定仓库，请让 Agent 更新接入技能并重新申请。' });
        return;
      }
      const plaintext = `cdsg_${randomBytes(32).toString('base64url')}`;
      const keyId = randomBytes(4).toString('hex');
      const decidedBy = decider(req);
      const approvedByAccountId = verifiedHumanAccountId(req);
      const keyEntry: GlobalAgentKey = {
        id: keyId,
        label: `一次性新项目接入 (申请 ${item.id} · ${item.agentName})`,
        hash: sha256(plaintext),
        scope: 'rw',
        access: { canCreateProjects: true, projects: [] },
        oneTime: true,
        issuedVia: 'access-request',
        accessRequestId: item.id,
        requesterAgentName: item.agentName,
        creationTarget: target,
        expiresAt: new Date(now.getTime() + 300_000).toISOString(),
        createdAt: now.toISOString(),
        issuer: isAuthenticatedHuman(req) ? 'user' : 'unknown',
        createdBy: decidedBy === 'cookie' || decidedBy === 'operator' ? undefined : decidedBy,
        issuedByAccountId: approvedByAccountId ?? null,
      };
      try {
        stateService.addGlobalAgentKey(keyEntry);
        stateService.updateAccessRequest(item.id, {
          status: 'approved',
          creationReceiptEnabled: true,
          targetBound: true,
          decidedAt: now.toISOString(),
          decidedBy,
          approvedByAccountId,
          issuedKeyId: keyId,
          issuedKeyPlaintext: plaintext,
        });
      } catch (err) {
        try { stateService.revokeGlobalAgentKey(keyId); } catch { /* best-effort */ }
        res.status(500).json({ error: 'state_save_failed', message: (err as Error).message });
        return;
      }
      cdsEventsBus.publish('access-request.decided', {
        requestId: item.id,
        projectId: item.projectId,
        kind: item.kind,
        status: 'approved',
        });
      res.json({ approved: true, requestId: item.id });
      return;
    }

    const project = stateService.getProject(item.projectId);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `Project '${item.projectId}' no longer exists.` });
      return;
    }
    if (item.draftTask || item.task) {
      if (!canDecideTask(req)) {
        res.status(403).json({ error: 'system_owner_required', message: '请系统管理员核对并批准这项任务。' });
        return;
      }
      const confirmed = item.task
        ? req.body?.taskKind === item.task.target.kind && req.body?.taskId === item.id
        : req.body?.draftBoardId === item.draftTask?.boardId;
      if (!deps.resolveDraftTarget || project.mirror || !confirmed) {
        res.status(409).json({ error: 'task_target_changed', message: '请刷新申请并核对本次任务的目标。' });
        return;
      }
      if (item.task && item.task.target.kind !== 'design-feedback') {
        try {
          if (resolvePreview(stateService, project.id, item.task.target).binding !== item.task.binding) {
            throw new Error('Task target changed');
          }
        } catch {
          res.status(409).json({ error: 'task_target_changed', message: '服务或读表授权已变化，请按当前目标重新发起。' });
          return;
        }
      }
      const expiresAt = new Date(Math.min(now.getTime() + taskLifetime(item.task),
        item.task?.validUntil ?? Infinity)).toISOString();
      stateService.updateAccessRequest(item.id, { status: 'approved', decidedAt: now.toISOString(),
        decidedBy: decider(req), approvedByAccountId: verifiedHumanAccountId(req), expiresAt });
      cdsEventsBus.publish('access-request.decided', {
        requestId: item.id, projectId: item.projectId, status: 'approved',
      });
      res.json({ approved: true, requestId: item.id, expiresAt });
      return;
    }
    if (item.designAccess && project.mirror) {
      res.status(409).json({ error: 'design_project_mirrored', message: '请在原 CDS 项目批准设计权限' });
      return;
    }
    const blocked = item.principalId && principalRecoveryBlock(stateService, item.principalId, project.id);
    if (blocked) {
      res.status(409).json({ error: blocked, message: recoveryMessage(blocked) }); return;
    }
    const sourceId = item.sourceCredentialId;
    if (sourceId) {
      const source = stateService.getUserCredentials().find(c => c.id === sourceId);
      if (!source || source.principalId !== item.principalId || source.revokedAt ||
          (source.projectIds && !source.projectIds.includes(project.id)) || Date.parse(source.expiresAt) <= Date.now()) {
        res.status(409).json({ error: 'device_unavailable', message: '提交申请的设备连接已失效，未签发新凭据。' }); return;
      }
    }
    const oldDesignKey = item.designRecoveryKeyId
      ? stateService.getAgentKeys(project.id).find(entry => entry.id === item.designRecoveryKeyId)
      : undefined;
    if (item.designRecoveryKeyId && (!oldDesignKey?.designAccess || oldDesignKey.revokedAt)) {
      const message = '原设计凭据已吊销或已不存在，请核对本次续接申请';
      stateService.updateAccessRequest(item.id, { status: 'rejected', decidedAt: now.toISOString(), decidedBy: decider(req), rejectReason: message });
      cdsEventsBus.publish('access-request.decided', {
        requestId: item.id, projectId: project.id, status: 'rejected',
      });
      res.status(409).json({ error: 'design_key_revoked', message });
      return;
    }
    const slugHead = project.slug.slice(0, 12).toLowerCase();
    const suffix = randomBytes(32).toString('base64url');
    const plaintext = `cdsp_${slugHead}_${suffix}`;
    const keyId = randomBytes(4).toString('hex');
    const decidedBy = decider(req);
    const approvedByAccountId = verifiedHumanAccountId(req);
    const keyEntry: AgentKey = {
      id: keyId,
      label: item.deviceLabel ? `${item.deviceLabel} · ${item.agentName}`.slice(0, 100) : `授权密钥 (申请 ${item.id} · ${item.agentName})`,
      ...(sourceId ? { issuedByCredentialId: sourceId } : {}),
      issuedVia: 'access-request',
      accessRequestId: item.id,
      requesterAgentName: item.agentName,
      hash: sha256(plaintext),
      scope: 'rw',
      ...(item.designAccess ? {
        designAccess: item.designAccess,
        designAccessRequestId: item.id,
        ...(oldDesignKey ? { designPublisherKeyId: oldDesignKey.designPublisherKeyId ?? oldDesignKey.id } : {}),
        expiresAt: new Date(now.getTime() + PROJECT_CREDENTIAL_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
        ...(item.principalId ? { principalId: item.principalId } : {}),
      } : {}),
      createdAt: now.toISOString(),
      issuer: isAuthenticatedHuman(req) ? 'user' : 'unknown',
      createdBy: decidedBy === 'cookie' || decidedBy === 'operator' ? undefined : decidedBy,
      issuedByAccountId: approvedByAccountId ?? null,
    };
    try {
      stateService.addAgentKey(project.id, keyEntry);
      // 批准 = 授权，不只是发一把钥匙。少了这一步，同一个主体丢了钥匙还得再申请
      // 一次，「批一次就够」只是句口号；而且 addProjectGrant 是集合语义，
      // 重复批准不会写第二行。
      if (item.principalId && !item.designAccess) {
        stateService.addProjectGrant({
          id: `pg_${randomBytes(6).toString('hex')}`,
          projectId: project.id,
          principalId: item.principalId,
          origin: 'approved',
          grantedAt: now.toISOString(),
          ...(typeof decidedBy === 'string' ? { grantedBy: decidedBy } : {}),
        });
        // 挂上主体就等于把它变成身份层凭据，到期策略必须一并生效：
        // findAgentKeyForAuth 刻意把「没有 expiresAt」判为存量永不过期的密钥，
        // 少了这一行，走批准这条路签出来的凭据会永久绕过 30 天闲置到期与用即续。
        keyEntry.principalId = item.principalId;
        keyEntry.expiresAt = new Date(
          now.getTime() + PROJECT_CREDENTIAL_TTL_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString();
      }
    } catch (err) {
      res.status(500).json({ error: 'state_save_failed', message: (err as Error).message });
      return;
    }
    try {
      stateService.updateAccessRequest(item.id, {
        status: 'approved',
        decidedAt: now.toISOString(),
        decidedBy,
        approvedByAccountId,
        issuedKeyId: keyId,
        issuedKeyPlaintext: plaintext,
      });
    } catch (err) {
      // 回滚刚签发的 key —— 否则申请仍 pending、项目里却多了一把游离 RW key,
      // 重试还会再签一把。best-effort 吊销保证不留可用的孤儿密钥。
      try { stateService.revokeAgentKey(project.id, keyId); } catch { /* best-effort */ }
      res.status(500).json({ error: 'state_save_failed', message: (err as Error).message });
      return;
    }
    cdsEventsBus.publish('access-request.decided', {
      requestId: item.id, projectId: project.id, status: 'approved',
    });
    res.json({ approved: true, requestId: item.id });
  });

  router.post('/access-requests/:reqId/revoke', (req, res) => {
    if (!canDecideTask(req)) {
      res.status(403).json({ error: 'system_owner_required', message: '请系统管理员收回任务授权。' });
      return;
    }
    const item = stateService.getAccessRequest(req.params.reqId);
    if ((!item?.draftTask && !item?.task) || item.status !== 'approved') {
      res.status(409).json({ error: 'task_unavailable', message: '此授权已不可用，请刷新列表。' });
      return;
    }
    closeAccessTask(stateService, item, decider(req));
    res.json({ cancelled: true });
  });

  router.post('/access-requests/:reqId/reject', (req, res) => {
    if (!requireHumanOperator(req, res)) return;
    const item = stateService.getAccessRequest(req.params.reqId);
    if (!item) {
      res.status(404).json({ error: 'request_not_found', message: `Access request '${req.params.reqId}' not found.` });
      return;
    }
    if (item.status !== 'pending') {
      res.status(409).json({ error: 'already_decided', message: `Access request already ${item.status}.` });
      return;
    }
    if ((item.draftTask || item.task) && !canDecideTask(req)) {
      res.status(403).json({ error: 'system_owner_required', message: '请系统管理员处理这项任务。' });
      return;
    }
    const body = (req.body || {}) as { reason?: string };
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 300) : undefined;
    stateService.updateAccessRequest(item.id, {
      status: 'rejected',
      decidedAt: new Date().toISOString(),
      decidedBy: decider(req),
      rejectReason: reason && maskSecrets(reason),
    });
    cdsEventsBus.publish('access-request.decided', {
      requestId: item.id, projectId: item.projectId, status: 'rejected',
    });
    res.json({ rejected: true, requestId: item.id });
  });

  return router;
}
