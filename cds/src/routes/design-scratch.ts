// 设计临时区接口。挂在 /api/projects/:projectId/design/scratch 下，访问判定和设计工作区共用同一个 resolveAccess。
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { decorateDesignPrototype, designPrototypeCsp } from '../services/design-prototype.js';
import type { DesignScratchService } from '../services/design-scratch.js';
import type { DesignActor } from '../services/design-workspace.js';
import { PlanningError, planningId, rejectPlanning } from '../services/engineering-planning-input.js';

const route = '/projects/:projectId/design/scratch';

export function createDesignScratchRouter(deps: {
  service: DesignScratchService;
  resolveProjectId?: (selector: string) => string | undefined;
  resolveAccess: (req: Request, projectId: string) => DesignActor | null | Promise<DesignActor | null>;
}): Router {
  const router = express.Router();
  const json = express.json({ limit: '16kb' });
  const failure = (error: unknown, res: Response) => {
    if (error instanceof PlanningError) res.status(error.status).json({ error: error.code, message: error.message });
    else res.status(503).json({ error: 'design_unavailable', message: '临时区暂不可用，请使用原请求编号重试' });
  };
  async function authorized(req: Request, res: Response, next: NextFunction) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const selector = planningId(req.params.projectId, 'projectId');
      const projectId = deps.resolveProjectId?.(selector) ?? selector;
      const actor = await deps.resolveAccess(req, projectId);
      if (!actor?.permissions.includes('read')) return rejectPlanning(404, 'design_not_found', '没有可访问的设计项目');
      res.locals.designScratch = { actor, projectId };
      next();
    } catch (error) { failure(error, res); }
  }
  const handle = (run: (req: Request, res: Response, projectId: string, actor: DesignActor) => unknown) =>
    async (req: Request, res: Response) => {
      const { projectId, actor } = res.locals.designScratch as { projectId: string; actor: DesignActor };
      try { await run(req, res, projectId, actor); } catch (error) { failure(error, res); }
    };

  router.get(route, authorized, handle(async (_req, res, projectId, actor) => res.json(await deps.service.list(projectId, actor))));
  router.post(route, authorized, json, handle(async (req, res, projectId, actor) =>
    res.status(201).json(await deps.service.create(projectId, actor, req.body))));
  router.get(`${route}/:itemId`, authorized, handle(async (req, res, projectId, actor) =>
    res.json(await deps.service.detail(projectId, actor, req.params.itemId))));
  router.post(`${route}/:itemId/edit`, authorized, express.json({ limit: '128kb' }), handle(async (req, res, projectId, actor) =>
    res.json(await deps.service.edit(projectId, actor, req.params.itemId, req.body))));
  router.post(`${route}/:itemId/versions`, authorized, express.json({ limit: '6mb' }), handle(async (req, res, projectId, actor) =>
    res.status(201).json(await deps.service.addVersion(projectId, actor, req.params.itemId, req.body))));
  router.post(`${route}/:itemId/comments`, authorized, json, handle(async (req, res, projectId, actor) =>
    res.status(201).json(await deps.service.comment(projectId, actor, req.params.itemId, req.body))));
  router.post(`${route}/:itemId/status`, authorized, json, handle(async (req, res, projectId, actor) =>
    res.json(await deps.service.setStatus(projectId, actor, req.params.itemId, req.body))));
  router.post(`${route}/:itemId/promote`, authorized, json, handle(async (req, res, projectId, actor) =>
    res.json(await deps.service.promote(projectId, actor, req.params.itemId, req.body))));
  router.get(`${route}/:itemId/versions/:number`, authorized, handle(async (req, res, projectId, actor) => {
    const number = /^[1-9][0-9]{0,4}$/.test(req.params.number) ? Number(req.params.number) : rejectPlanning(400, 'invalid_design', '请填写有效的稿件序号');
    const html = await deps.service.prototype(projectId, actor, req.params.itemId, number);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store, no-transform');
    res.setHeader('Content-Security-Policy', designPrototypeCsp);
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.send(req.query.theme === 'light' || req.query.theme === 'dark' ? decorateDesignPrototype(html.toString('utf8')) : html);
  }));
  router.use((error: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (!res.locals.designScratch || ![400, 413, 415].includes(error.status ?? 0)) return next(error);
    res.status(error.status!).json(error.status === 413
      ? { error: 'G-09', message: 'G-09 提交内容超过体积限制：原型不超过 3.8 MiB，想法不超过 2 万字' }
      : { error: 'invalid_design', message: '请提交有效的 JSON' });
  });
  return router;
}
