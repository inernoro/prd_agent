import express, { type Request, type Response, type Router } from 'express';
import { SpeedInputError, type SpeedService } from '../services/speed.js';
import type { MemoryPeriod, readMemoryProgress } from '../services/memory-progress.js';
import { isSpeedKind, type SpeedKind, type SpeedProject } from '../shared/speed.js';

export interface SpeedAccess { read: SpeedProject | null; write: boolean }

export function createSpeedRouter(deps: {
  service: SpeedService;
  /** 当前请求能看的项目。 */
  projects: (req: Request) => SpeedProject[];
  access: (req: Request, projectId: string) => SpeedAccess;
  /** 全局标准影响所有项目，只有系统所有者能改。 */
  canEditStandards: (req: Request) => boolean;
  host: (req: Request) => string;
  memory?: (projects: string[], includeHost: boolean, global: boolean, period: MemoryPeriod | 'now') => ReturnType<typeof readMemoryProgress>;
}): Router {
  const router = express.Router();
  const handle = (run: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try { await run(req, res); } catch (error) {
      if (error instanceof SpeedInputError) { res.status(error.status).json({ error: error.code, message: error.message }); return; }
      console.error('[speed]', error instanceof Error ? error.message : error);
      res.status(503).json({ error: 'speed_unavailable', message: '耗时数据暂时读不到，请稍后重试' });
    }
  };
  const project = (req: Request, write = false): { project: SpeedProject; write: boolean } => {
    const a = deps.access(req, String(req.params.projectId ?? ''));
    if (!a.read) throw new SpeedInputError(404, 'not_found', '没有可访问的项目');
    if (write && !a.write) throw new SpeedInputError(403, 'forbidden', '只有项目成员能改接口归类');
    return { project: a.read, write: a.write };
  };

  router.get('/speed', handle(async (req, res) => {
    const all = deps.projects(req);
    const only = typeof req.query.project === 'string' ? req.query.project : '';
    const picked = only ? all.filter(p => p.id === only) : all;
    if (only && !picked.length) throw new SpeedInputError(404, 'not_found', '没有可访问的项目');
    res.json(await deps.service.overview(picked, deps.canEditStandards(req)));
  }));
  router.get('/speed/memory', handle(async (req, res) => {
    const { project, period = '1h' } = req.query;
    if ((project !== undefined && (typeof project !== 'string' || !project))
        || (period !== 'now' && period !== '1h' && period !== '24h' && period !== '7d')) {
      throw new SpeedInputError(400, 'invalid_range', '请指定一个项目和有效时段');
    }
    const ids = deps.projects(req).filter(p => project === undefined || p.id === project).map(p => p.id);
    if (!ids.length) throw new SpeedInputError(404, 'not_found', '没有可访问的项目');
    if (!deps.memory) throw new SpeedInputError(503, 'unavailable', '内存采样尚未启用');
    res.json(await deps.memory(ids, deps.canEditStandards(req), project === undefined, period));
  }));
  router.put('/speed/standards', express.json({ limit: '2kb' }), handle(async (req, res) => {
    if (!deps.canEditStandards(req)) throw new SpeedInputError(403, 'forbidden', '标准对所有项目生效，只有系统管理员能改');
    res.json({ standards: await deps.service.setStandards(req.body) });
  }));
  router.get('/projects/:projectId/speed/overview', handle(async (req, res) => {
    const a = project(req);
    res.json(await deps.service.overview([a.project], deps.canEditStandards(req)));
  }));
  router.get('/projects/:projectId/speed/endpoint', handle(async (req, res) => {
    const a = project(req);
    res.json(await deps.service.detail(a.project, String(req.query.key ?? ''), a.write, deps.host(req)));
  }));
  router.get('/projects/:projectId/speed/report', handle(async (req, res) => {
    const rawSite = typeof req.query.site === 'string' && req.query.site ? req.query.site : undefined;
    const rawKind = typeof req.query.kind === 'string' && req.query.kind ? req.query.kind : undefined;
    if (rawKind && !isSpeedKind(rawKind)) throw new SpeedInputError(400, 'invalid_kind', '请指定有效的性能标准大类');
    const filter = (rawSite || rawKind) ? { ...(rawSite ? { site: rawSite } : {}), ...(rawKind ? { kind: rawKind as SpeedKind } : {}) } : undefined;
    if (req.query.format === 'json') {
      res.json(await deps.service.reportData(project(req).project, deps.host(req), filter));
      return;
    }
    res.type('text/plain; charset=utf-8').send(await deps.service.report(project(req).project, deps.host(req), filter));
  }));
  router.put('/projects/:projectId/speed/kind', express.json({ limit: '2kb' }), handle(async (req, res) => {
    await deps.service.setKind(project(req, true).project.id, req.body?.key, req.body?.kind);
    res.json({ ok: true });
  }));
  return router;
}
