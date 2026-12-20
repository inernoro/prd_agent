import express, { type Request, type Response, type Router } from 'express';
import type { IdeaFlowService } from '../services/idea-flow.js';
import { IdeaError, ideaRef, rejectIdea, type IdeaRequestActor } from '../services/idea-flow-domain.js';
import type { IdeaConnectStatus } from '../shared/idea-flow.js';

const route = '/projects/:projectId/ideas';

/** 把请求路径归一成路由模板；项目凭据的权限判定和 Activity 标签都按它认。 */
export function normalizedIdeaPath(value: unknown): string | undefined {
  const path = String(value ?? '').split('?')[0].replace(/^\/_cds\/api\//i, '/api/').replace(/\/+$/, '');
  const match = path.match(/^\/api\/projects\/[^/]+\/ideas(?:\/(commands|[^/]+)(\/sync|\/drafts|\/connect)?)?$/i);
  if (!match) return undefined;
  if (!match[1]) return '/api/projects/:projectId/ideas';
  if (match[1].toLowerCase() === 'commands' && !match[2]) return '/api/projects/:projectId/ideas/commands';
  return '/api/projects/:projectId/ideas/:ideaId' + (match[2] ? match[2].toLowerCase() : '');
}

export function createIdeaFlowRouter(deps: {
  service: IdeaFlowService;
  resolveAccess: (req: Request, projectId: string) => IdeaRequestActor | null | Promise<IdeaRequestActor | null>;
  /** 读出带这个想法编号的最近一条授权申请；没有授权申请服务的实例不提供，接入进度只显示会话数。 */
  connectRequest?: (req: Request, projectId: string, ideaId: string) => Pick<IdeaConnectStatus, 'request' | 'canApprove'>;
}): Router {
  const router = express.Router();
  function handler(run: (req: Request, res: Response, projectId: string, actor: IdeaRequestActor) => unknown) {
    return async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      try {
        const projectId = ideaRef(req.params.projectId, 'projectId');
        const actor = await deps.resolveAccess(req, projectId);
        if (!actor?.permissions.includes('read')) rejectIdea(404, 'not_found', '没有可访问的项目');
        await run(req, res, projectId, actor);
      } catch (error) {
        if (error instanceof IdeaError) {
          res.status(error.status).json({ error: error.code, message: error.message, ...(error.extra ?? {}) });
          return;
        }
        res.status(503).json({ error: 'ideas_unavailable', message: '想法流程暂时无法读取或保存，请稍后用原请求编号重试' });
      }
    };
  }
  router.get(route, handler(async (_req, res, projectId, actor) => res.json(await deps.service.board(projectId, actor))));
  router.post(`${route}/commands`, express.json({ limit: '256kb' }), handler(async (req, res, projectId, actor) => {
    const receipt = await deps.service.command(projectId, actor, req.body);
    res.status(receipt.reused ? 200 : 201).json(receipt);
  }));
  // 推草稿单独一个入口：一张草稿最多 512 KiB，命令入口的 256 KiB 装不下；内容仍走同一套命令和请求回执。
  router.post(`${route}/:ideaId/drafts`, express.json({ limit: '2mb' }), handler(async (req, res, projectId, actor) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const receipt = await deps.service.command(projectId, actor, { ...body, type: 'idea.draft', ideaId: ideaRef(req.params.ideaId, 'ideaId') });
    res.status(receipt.reused ? 200 : 201).json(receipt);
  }));
  router.get(`${route}/:ideaId`, handler(async (req, res, projectId) =>
    res.json(await deps.service.detail(projectId, ideaRef(req.params.ideaId, 'ideaId'), { board: true }))));
  // 新建想法后的接入进度：页面每隔几秒读一次，依次点亮「等批准 → 已连上 → 第 1 个会话」。
  router.get(`${route}/:ideaId/connect`, handler(async (req, res, projectId) => {
    const ideaId = ideaRef(req.params.ideaId, 'ideaId');
    const { idea } = await deps.service.detail(projectId, ideaId);
    const found = deps.connectRequest?.(req, projectId, ideaId) ?? { request: null, canApprove: false };
    const status: IdeaConnectStatus = { ...found, sessions: idea.events.filter(row => row.kind === 'session').length };
    res.json(status);
  }));
  router.get(`${route}/:ideaId/sync`, handler(async (req, res, projectId) =>
    res.json((await deps.service.detail(projectId, ideaRef(req.params.ideaId, 'ideaId'))).sync)));
  return router;
}
