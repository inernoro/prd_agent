import express, { type Request, type Response, type Router } from 'express';
import { PerfInputError, type PerfActor, type PerfService, type PerfTarget } from '../services/perf.js';
import { buildPerfTimeline, summarizePerf } from '../shared/perf.js';

export type PerfPermission = 'read' | 'write' | 'approve';
export type PerfAccess = PerfActor & { permissions: PerfPermission[] };

const route = '/projects/:projectId/perf';

export function createPerfRouter(deps: {
  service: PerfService;
  resolveAccess: (req: Request, projectId: string) => PerfAccess | null;
  /** 可访问的项目（平台总面板），只含当前请求能读的项目。 */
  listProjects: (req: Request) => { id: string; name: string }[];
  /** 由 CDS 解析分支预览入口；调用方只能给分支名。 */
  resolveTarget: (projectId: string, branch: string | undefined) => PerfTarget | { error: string };
  /** 项目可选复测的分支（已就绪、有公开入口）。 */
  listTargets: (projectId: string) => { branch: string; isDefault: boolean }[];
}): Router {
  const router = express.Router();
  function handler(permission: PerfPermission, run: (req: Request, res: Response, projectId: string, actor: PerfAccess) => unknown) {
    return async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      try {
        const projectId = String(req.params.projectId ?? '');
        if (!/^[A-Za-z0-9._-]{1,120}$/.test(projectId)) throw new PerfInputError(404, 'not_found', '没有可访问的项目');
        const actor = deps.resolveAccess(req, projectId);
        if (!actor) throw new PerfInputError(404, 'not_found', '没有可访问的项目');
        if (!actor.permissions.includes(permission)) {
          throw new PerfInputError(403, 'forbidden', permission === 'approve' ? '这项操作需要项目成员本人确认，智能体不能代办' : '当前凭据没有写入权限');
        }
        await run(req, res, projectId, actor);
      } catch (error) {
        if (error instanceof PerfInputError) { res.status(error.status).json({ error: error.code, message: error.message }); return; }
        console.error('[perf]', error instanceof Error ? error.message : error);
        res.status(503).json({ error: 'perf_unavailable', message: '性能记录暂时无法读取或保存，请稍后重试' });
      }
    };
  }
  const actorOf = (a: PerfAccess): PerfActor => ({ kind: a.kind, id: a.id, label: a.label });

  router.get('/perf/platform', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const projects = deps.listProjects(req);
      const overviews = await Promise.all(projects.map(async p => ({ name: p.name, overview: await deps.service.overview(p.id) })));
      const timeline = buildPerfTimeline(overviews, Date.now());
      res.json({ projects: overviews.map(o => summarizePerf(o.name, o.overview)), ...(timeline ? { timeline } : {}) });
    } catch (error) {
      console.error('[perf]', error instanceof Error ? error.message : error);
      res.status(503).json({ error: 'perf_unavailable', message: '性能记录暂时无法读取，请稍后重试' });
    }
  });
  router.get(route, handler('read', async (_req, res, projectId, actor) => {
    const overview = await deps.service.overview(projectId);
    res.json({ ...overview, job: deps.service.job(projectId) ?? null, targets: deps.listTargets(projectId),
      monitorStatus: await deps.service.monitorStatus(projectId, overview) ?? null,
      trafficStatus: await deps.service.trafficStatus(projectId, overview), permissions: actor.permissions });
  }));
  router.post(`${route}/snapshots`, express.json({ limit: '2mb' }), handler('write', async (req, res, projectId, actor) => {
    res.status(201).json(await deps.service.upload(projectId, req.body, actorOf(actor)));
  }));
  router.post(`${route}/rulings`, express.json({ limit: '8kb' }), handler('approve', async (req, res, projectId, actor) => {
    res.status(201).json(await deps.service.rule(projectId, req.body, actorOf(actor)));
  }));
  router.post(`${route}/rounds`, express.json({ limit: '32kb' }), handler('write', async (req, res, projectId, actor) => {
    res.status(201).json(await deps.service.addRound(projectId, req.body, actorOf(actor)));
  }));
  router.put(`${route}/monitor`, express.json({ limit: '2kb' }), handler('approve', async (req, res, projectId, actor) => {
    res.json(await deps.service.setMonitor(projectId, req.body, actorOf(actor)));
  }));
  router.get(`${route}/remeasure`, handler('read', (_req, res, projectId) => {
    res.json({ job: deps.service.job(projectId) ?? null });
  }));
  router.post(`${route}/remeasure`, express.json({ limit: '4kb' }), handler('write', async (req, res, projectId, actor) => {
    const branch = typeof req.body?.branch === 'string' ? req.body.branch.trim().slice(0, 200) : undefined;
    const target = deps.resolveTarget(projectId, branch || undefined);
    if ('error' in target) throw new PerfInputError(400, 'no_target', target.error);
    res.status(202).json({ job: await deps.service.remeasure(projectId, target, actorOf(actor)) });
  }));
  router.post(`${route}/remeasure/cancel`, handler('write', (_req, res, projectId) => {
    res.json({ job: deps.service.cancel(projectId) ?? null });
  }));
  return router;
}
