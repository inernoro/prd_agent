import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import type { AccessInboxItem, DraftAccessRequest, DraftTask } from '../types.js';
import type { StateService } from '../services/state.js';
import type { DesignActor } from '../services/design-workspace.js';
import { PlanningError, rejectPlanning } from '../services/engineering-planning-input.js';
import { normalizeDraftTopicKey } from '../shared/design-board.js';
import { maskSecrets } from '../services/secret-masker.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';

export type DraftTargetResolver = (projectId: string, topicKey: string, title: string) => Promise<DraftTask>;
const route = '/projects/:id/draft-access-requests';
const ttl = 24 * 60 * 60 * 1000;

// Both proofs must survive a retry. The initial instance credential is shared and
// cannot by itself identify a workspace, recover a task, or approve a request.
function proof(req: Request): string | undefined {
  const session = (req as Request & { _aiSession?: { id: string; token: string } })._aiSession;
  const token = req.get('x-poll-token');
  if (session?.id !== 'static' || !session.token || !token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return;
  return createHash('sha256').update(JSON.stringify([session.token, token])).digest('hex');
}

function matches(item: AccessInboxItem | undefined, hash: string | undefined, projectId: string): item is DraftAccessRequest {
  return Boolean(item?.draftTask && hash && item.projectId === projectId && item.pollTokenHash.length === hash.length
    && timingSafeEqual(Buffer.from(item.pollTokenHash), Buffer.from(hash)));
}

function receipt(res: Response, item: DraftAccessRequest, code = 200) {
  res.set('Cache-Control', 'no-store').status(code).json({
    requestId: item.id, projectId: item.projectId, status: item.status, expiresAt: item.expiresAt,
    ...(item.status === 'approved' && { boardId: item.draftTask!.boardId }),
  });
}

export function closeDraftTask(state: StateService, item: AccessInboxItem, by: string) {
  if (!item.draftTask) throw new Error('Expected a draft authorization');
  const now = new Date().toISOString();
  state.updateAccessRequest(item.id, { status: 'cancelled', decidedAt: item.decidedAt ?? now, closedAt: now, closedBy: by });
  cdsEventsBus.publish('access-request.decided', { requestId: item.id, projectId: item.projectId, status: 'cancelled' });
}

export function registerDraftRequests(router: Router, state: StateService, resolve: DraftTargetResolver, limit: number) {
  // Separate endpoint so older servers cannot turn an unknown task into a full project grant.
  router.post(route, async (req, res) => {
    const project = state.getProject(req.params.id);
    const hash = proof(req);
    if (!hash || !project || project.mirror) {
      res.status(403).json({ error: 'draft_access_unavailable', message: '请核对原站点和项目，未提交申请。' });
      return;
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const topicKey = normalizeDraftTopicKey(req.body?.topicKey);
    const purpose = typeof req.body?.purpose === 'string' && req.body.purpose.trim()
      ? maskSecrets(req.body.purpose.trim().slice(0, 240)) : '创建或续改草稿，供项目成员查看和讨论。';
    if (!title || title.length > 180 || !topicKey || maskSecrets(title + ' ' + topicKey) !== title + ' ' + topicKey || /[\x00-\x1f\x7f]/.test(title + topicKey)) {
      res.status(400).json({ error: 'invalid_draft_target', message: '请提供清晰的草稿名称和主题。' });
      return;
    }
    const replayOrFull = () => {
      const prior = state.listAccessRequests().find(r => matches(r, hash, project.id));
      if (prior) {
        if (prior.draftTask?.topicKey !== topicKey || prior.draftTask.title !== title || prior.purpose !== purpose) {
          res.status(409).json({ error: 'draft_target_changed', message: '已提交的草稿目标不能更换。' });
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
      const draftTask = await resolve(project.id, topicKey, title);
      if (replayOrFull()) return;
      const item: DraftAccessRequest = {
        id: randomBytes(6).toString('hex'), kind: 'project', projectId: project.id, draftTask,
        agentName: '设计助手', purpose,
        pollTokenHash: hash, status: 'pending', createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + ttl).toISOString(),
      };
      state.addDraftAccessRequest(item);
      cdsEventsBus.publish('access-request.created', { requestId: item.id, projectId: item.projectId });
      receipt(res, item, 201);
    } catch (e) {
      if (e instanceof PlanningError) res.status(e.status).json({ error: e.code, message: e.message });
      else res.status(503).json({ error: 'draft_access_unconfirmed', message: '暂时无法核对草稿，请稍后继续原任务。' });
    }
  });

  const status = (req: Request, res: Response) => {
    const project = state.getProject(req.params.id);
    const item = state.getAccessRequest(req.params.reqId);
    if (!project || project.mirror || !matches(item, proof(req), project.id)) {
      res.status(403).json({ error: 'draft_task_unavailable', message: '无法核对原申请，已停止操作。' });
      return;
    }
    if (req.method === 'POST' && (item.status === 'pending' || item.status === 'approved')) {
      closeDraftTask(state, item, 'agent');
    } else if (item.status === 'approved' && !item.deliveredAt) {
      state.updateAccessRequest(item.id, { deliveredAt: new Date().toISOString() });
    }
    receipt(res, item);
  };
  router.get(route + '/:reqId', status);
  router.post(route + '/:reqId/finish', status);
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
  if (!actions.has(req.method + ' ' + path) || req.query.version !== undefined
    || (req.params.boardId && req.params.boardId !== item.draftTask.boardId)) {
    return rejectPlanning(403, 'draft_task_scope', '本次授权只允许查看和编辑指定草稿。');
  }
  return { kind: 'agent', id: 'draft-' + item.id, label: item.agentName, permissions: ['read'],
    draftTask: item.draftTask, checkDraftGrant: check };
}
