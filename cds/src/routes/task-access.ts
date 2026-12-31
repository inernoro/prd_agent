import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response, Router } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { isTrunkBranch } from '../services/branch-protection.js';
import { isRemoteExecutorOwned } from '../services/executor-ownership.js';
import { isPreviewInstance } from '../services/preview-instance.js';
import { previewReadGrants } from '../services/sqlserver-preview.js';
import { webReadMinutes } from '../shared/sqlserver-web-read.js';
import type { AccessInboxItem, TaskAccessRequest, DraftTask, TaskTarget, ResolvedTask } from '../types.js';
import type { StateService } from '../services/state.js';
import type { DesignActor } from '../services/design-workspace.js';
import { PlanningError, rejectPlanning } from '../services/engineering-planning-input.js';
import { normalizeDraftTopicKey } from '../shared/design-board.js';
import { deviceHeader } from '../services/device-label.js';
import { maskSecrets } from '../services/secret-masker.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';

export type DraftTargetResolver = (projectId: string, topicKey: string, title: string) => Promise<DraftTask>;
export type FeedbackTargetResolver = (projectId: string, designId: string, version: number) => Promise<{ label: string; binding: string }>;
const route = '/projects/:id/draft-access-requests';
const taskRoute = '/projects/:id/task-access-requests';
const ttl = 24 * 60 * 60 * 1000;

// Both proofs must survive a retry. The initial instance credential is shared and
// cannot by itself identify a workspace, recover a task, or approve a request.
function proof(req: Request): string | undefined {
  const session = (req as Request & { _aiSession?: { id: string; token: string } })._aiSession;
  const token = req.get('x-poll-token');
  if (session?.id !== 'static' || !session.token || !token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return;
  return createHash('sha256').update(JSON.stringify([session.token, token])).digest('hex');
}

function matches(item: AccessInboxItem | undefined, hash: string | undefined, projectId: string): item is TaskAccessRequest {
  return Boolean((item?.draftTask || item?.task) && hash && item.projectId === projectId && item.pollTokenHash.length === hash.length
    && timingSafeEqual(Buffer.from(item.pollTokenHash), Buffer.from(hash)));
}

function receipt(res: Response, item: TaskAccessRequest, code = 200) {
  res.set('Cache-Control', 'no-store').status(code).json({
    requestId: item.id, projectId: item.projectId, status: item.status, expiresAt: item.expiresAt,
    ...(item.status === 'approved' && item.draftTask && { boardId: item.draftTask.boardId }),
    ...(item.status === 'approved' && item.task && { target: item.task.target }),
  });
}

export function closeAccessTask(state: StateService, item: AccessInboxItem, by: string) {
  if (!item.draftTask && !item.task) throw new Error('Expected a task authorization');
  const now = new Date().toISOString();
  state.updateAccessRequest(item.id, { status: 'cancelled', decidedAt: item.decidedAt ?? now, closedAt: now, closedBy: by });
  cdsEventsBus.publish('access-request.decided', { requestId: item.id, projectId: item.projectId, status: 'cancelled' });
}

/** Never silently fall back to unrelated instance permissions for a task operation. */
export function restrictTaskRoute(req: Request, res: Response, next: NextFunction) {
  if (req.get('x-cds-task-request') === undefined) return next();
  const endpoint = /^\/(?:branches\/[^/]+\/(?:container-logs|resources\/[^/]+\/data\/sqlserver-sample)|projects\/[^/]+\/design\/feedback)$/;
  if (req.method !== 'POST' || !endpoint.test(req.path) || req.get('x-cds-draft-request') !== undefined
      || !/^[a-f0-9]{12}$/.test(req.get('x-cds-task-request') || '') || !proof(req)) {
    res.status(403).json({ error: 'task_scope', message: '本次任务凭证仅适用于获批操作。' });
    return;
  }
  next();
}

function invalidTarget(): never {
  return rejectPlanning(400, 'invalid_task_target', '请指定一个预览服务、一张已授权的预览表或一版设计稿。');
}

function parseTarget(raw: unknown): TaskTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalidTarget();
  const body = raw as Record<string, unknown>;
  const exact = (...keys: string[]) => isDeepStrictEqual(Object.keys(body).sort(), ['kind', ...keys].sort());
  const id = (key: string) => {
    const v = body[key];
    if (typeof v !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(v) || maskSecrets(v) !== v) return invalidTarget();
    return v;
  };
  const kind = body.kind;
  if (kind === 'preview-logs' && exact('branchId', 'profileId')) {
    return { kind, branchId: id('branchId'), profileId: id('profileId') };
  }
  if (kind === 'table-read' && exact('branchId', 'resourceId', 'database', 'table', 'minutes')) {
    const minutes = webReadMinutes.find(n => n === body.minutes);
    const resourceId = id('resourceId'), database = id('database'), table = id('table');
    if (!minutes || !resourceId.startsWith('infra:') || !/^dbo\.[A-Za-z_][A-Za-z_0-9]{0,127}$/.test(table)) return invalidTarget();
    return { kind, branchId: id('branchId'), resourceId, database, table, minutes };
  }
  if (kind === 'design-feedback' && exact('designId', 'version') && typeof body.version === 'number'
      && Number.isSafeInteger(body.version) && body.version > 0) {
    return { kind, designId: id('designId'), version: body.version };
  }
  return invalidTarget();
}

export function taskLifetime(task?: ResolvedTask) {
  return task?.target.kind === 'table-read' ? task.target.minutes * 60_000
    : task?.target.kind === 'preview-logs' ? 30 * 60_000 : ttl;
}

export function resolvePreview(state: StateService, projectId: string, target: Exclude<TaskTarget, { kind: 'design-feedback' }>): ResolvedTask {
  const project = state.getProject(projectId);
  const branch = state.getBranch(target.branchId);
  if (!project || project.mirror || !branch || branch.projectId !== projectId || !branch.branch
      || isPreviewInstance() || branch.archive || branch.mirror || branch.deleting || isRemoteExecutorOwned(branch.executorId)
      || isTrunkBranch(branch, project) || /\b(prod|production|main|master)\b/i.test(branch.branch)) {
    return rejectPlanning(403, 'preview_required', '仅支持原站点上本项目的非主干预览分支。');
  }
  const label = maskSecrets(branch.branch);
  const digest = (identity: unknown) => createHash('sha256').update(JSON.stringify([projectId, branch.id, branch.branch,
    branch.createdAt, branch.executorId, identity])).digest('hex');
  if (target.kind === 'preview-logs') {
    const service = branch.services[target.profileId];
    if (!service?.containerName || service.profileId !== target.profileId || !service.containerId) {
      return rejectPlanning(409, 'service_unavailable', '无法确定该预览服务的当前容器，请核对部署状态。');
    }
    return { target, label, binding: digest([service.profileId, service.containerName, service.containerId]) };
  }
  const grants = previewReadGrants(state, branch, target.resourceId).filter(g =>
    g.database === target.database && g.tables.includes(target.table));
  if (grants.length !== 1 || !grants[0].resource || !grants[0].guid) {
    return rejectPlanning(403, 'preview_table_unavailable', '没有匹配的预览库读表授权。未发起数据库变更或扩大访问范围。');
  }
  return { target, label, binding: digest(grants[0]), validUntil: grants[0].expiresAt };
}

// Revalidate the grant and the live runtime both before and after asynchronous work.
export function taskCheck(req: Request, state: StateService, projectId: string, kind: TaskTarget['kind']) {
  const id = req.get('x-cds-task-request') || '';
  const hash = proof(req);
  return () => {
    const item = state.getAccessRequest(id);
    const project = state.getProject(projectId);
    if (!project || project.mirror || !matches(item, hash, projectId) || !item.task || item.task.target.kind !== kind
        || item.status !== 'approved' || !(Date.parse(item.expiresAt || '') > Date.now())) {
      return rejectPlanning(403, 'task_unavailable', '本次授权未生效、已到期或已收回。');
    }
    const { target, binding } = item.task;
    if (target.kind !== 'design-feedback' && resolvePreview(state, projectId, target).binding !== binding) {
      return rejectPlanning(409, 'task_target_changed', '预览目标或原授权已变化，本次操作已停止。');
    }
    return { id, target, binding };
  };
}

export function feedbackTaskActor(req: Request, state: StateService, projectId: string): DesignActor {
  const check = taskCheck(req, state, projectId, 'design-feedback');
  const { id, target, binding } = check();
  if (req.method !== 'POST' || req.route?.path !== '/projects/:projectId/design/feedback' || target.kind !== 'design-feedback') {
    return rejectPlanning(403, 'feedback_task_scope', '本次授权只允许给指定版本提交或回复反馈。');
  }
  return { kind: 'agent', id: 'feedback-' + id, label: '实施助手', permissions: ['read'], feedback: true,
    feedbackTask: { designId: target.designId, version: target.version, binding, check } };
}

export function registerTaskRequests(router: Router, state: StateService, resolve: DraftTargetResolver, limit: number,
  resolveFeedback?: FeedbackTargetResolver) {
  // Separate endpoint so older servers cannot turn an unknown task into a full project grant.
  const submit = (draft: boolean) => async (req: Request, res: Response) => {
    const project = state.getProject(req.params.id);
    const hash = proof(req);
    if (!hash || !project || project.mirror) {
      res.status(403).json({ error: draft ? 'draft_access_unavailable' : 'task_access_unavailable', message: '请核对原站点和项目，未提交申请。' });
      return;
    }
    let target: TaskTarget | undefined;
    if (!draft) {
      try {
        if (!req.body || Object.keys(req.body).some(k => !['target', 'purpose'].includes(k))) invalidTarget();
        target = parseTarget(req.body.target);
      } catch {
        res.status(400).json({ error: 'invalid_task_target', message: '请核对任务类型和具体目标。' });
        return;
      }
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const topicKey = normalizeDraftTopicKey(req.body?.topicKey);
    const purpose = typeof req.body?.purpose === 'string' && req.body.purpose.trim()
      ? maskSecrets(req.body.purpose.trim().slice(0, 240)) : draft ? '创建或续改草稿，供项目成员查看和讨论。' : '';
    if (!purpose || (draft && (!title || title.length > 180 || !topicKey || maskSecrets(title + ' ' + topicKey) !== title + ' ' + topicKey || /[\x00-\x1f\x7f]/.test(title + topicKey)))) {
      res.status(400).json({ error: 'invalid_task_description', message: '请说明任务目的，并明确操作对象。' });
      return;
    }
    const replayOrFull = () => {
      const prior = state.listAccessRequests().find(r => matches(r, hash, project.id));
      if (prior) {
        if (prior.purpose !== purpose || (draft
          ? prior.draftTask?.topicKey !== topicKey || prior.draftTask?.title !== title
          : !isDeepStrictEqual(prior.task?.target, target))) {
          res.status(409).json({ error: draft ? 'draft_target_changed' : 'task_target_changed', message: '已提交的任务目标不能更换。' });
        } else receipt(res, prior);
        return true;
      }
      if (state.countPendingAccessRequests(project.id) >= limit) {
        res.status(429).json({ error: 'too_many_pending', message: '待审申请已满，请先处理已有申请。' });
        return true;
      }
      return false;
    };
    if (replayOrFull()) return;
    try {
      const common = {
        id: randomBytes(6).toString('hex'), kind: 'project' as const, projectId: project.id, purpose,
        ...deviceHeader(req.get('x-cds-device-label')),
        pollTokenHash: hash, status: 'pending' as const, createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + ttl).toISOString(),
      };
      let item: TaskAccessRequest;
      if (target) {
        if (project.id !== req.params.id) return invalidTarget();
        const task: ResolvedTask = target.kind === 'design-feedback'
          ? { target, ...await (resolveFeedback ?? invalidTarget)(project.id, target.designId, target.version) }
          : resolvePreview(state, project.id, target);
        task.label = maskSecrets(task.label);
        item = { ...common, task, agentName: target.kind === 'design-feedback' ? '实施助手' : '预览助手',
          expiresAt: new Date(Math.min(Date.now() + ttl, task.validUntil ?? Infinity)).toISOString() };
      } else {
        item = { ...common, agentName: '设计助手', draftTask: await resolve(project.id, topicKey!, title) };
      }
      if (replayOrFull()) return;
      state.addTaskAccessRequest(item);
      cdsEventsBus.publish('access-request.created', { requestId: item.id, projectId: item.projectId });
      receipt(res, item, 201);
    } catch (e) {
      if (e instanceof PlanningError) res.status(e.status).json({ error: e.code, message: e.message });
      else res.status(503).json({ error: draft ? 'draft_access_unconfirmed' : 'task_access_unconfirmed', message: '暂时无法核对目标，请稍后继续原任务。' });
    }
  };
  router.post(route, submit(true));
  router.post(taskRoute, submit(false));

  const status = (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const project = state.getProject(req.params.id);
    const item = state.getAccessRequest(req.params.reqId);
    if (!project || project.mirror || !matches(item, proof(req), project.id)
        || Boolean(item.draftTask) !== req.route.path.startsWith(route + '/')) {
      res.status(403).json({ error: req.route.path.startsWith(route + '/') ? 'draft_task_unavailable' : 'task_unavailable', message: '无法核对原申请，已停止操作。' });
      return;
    }
    if (req.method === 'POST' && (item.status === 'pending' || item.status === 'approved')) {
      closeAccessTask(state, item, 'agent');
    } else if (item.status === 'approved' && !item.deliveredAt) {
      state.updateAccessRequest(item.id, { deliveredAt: new Date().toISOString() });
    }
    receipt(res, item);
  };
  router.get(route + '/:reqId', status);
  router.post(route + '/:reqId/finish', status);
  router.get(taskRoute + '/:reqId', status);
  router.post(taskRoute + '/:reqId/finish', status);
}

// Only admit routes whose complete effect is confined to the selected draft.
// In particular the project catalog, MCP dispatch, sharing and promotion stay out.
const actions = new Set([
  'POST /boards', 'GET /boards/:boardId', 'GET /boards/:boardId/sheets',
  'POST /boards/:boardId/sheets', 'PUT /boards/:boardId/sheets/:sheetId',
  'POST /boards/:boardId/frames', 'PUT /boards/:boardId/frames', 'POST /boards/:boardId/notes',
]);

export function draftTaskActor(req: Request, state: StateService, projectId: string): DesignActor {
  const id = req.get('x-cds-draft-request') || '';
  const hash = proof(req);
  const check = () => {
    const project = state.getProject(projectId);
    const item = state.getAccessRequest(id);
    if (!project || project.mirror || !matches(item, hash, projectId) || item.status !== 'approved'
      || !(Date.parse(item.expiresAt || '') > Date.now())) {
      return rejectPlanning(403, 'draft_task_unavailable', '本次草稿授权未生效或已结束，已停止操作。');
    }
    return item;
  };
  const item = check();
  const path = req.route?.path?.replace(/^\/projects\/:projectId\/design/, '');
  if (!item.draftTask || !actions.has(req.method + ' ' + path) || req.query.version !== undefined
    || (req.params.boardId && req.params.boardId !== item.draftTask.boardId)) {
    return rejectPlanning(403, 'draft_task_scope', '本次授权只允许查看和编辑指定草稿。');
  }
  return { kind: 'agent', id: 'draft-' + item.id, label: item.agentName, permissions: ['read'],
    draftTask: item.draftTask, checkDraftGrant: check };
}
