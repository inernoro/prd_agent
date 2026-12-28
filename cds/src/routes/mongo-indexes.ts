// 待建索引（替代人手动用 mongosh 跑 scripts/mongodb-indexes.js）
//
//   GET  /api/branches/:id/index-plan            → 比对清单与库里实际索引，列出待建项（只读）
//   POST /api/branches/:id/index-plan/apply      → 人点确定：body { ids: string[], revision: string }，后台逐条建
//   GET  /api/index-apply-jobs/:jobId            → 执行进度
//   GET  /api/branches/:id/index-apply-audits    → 这条分支的执行审计
//   GET  /api/projects/:projectId/index-plan-summaries → 发布页提醒用：各分支最近一次比对摘要
//
// 不进部署链路、不和任何容器启动绑定，见 services/mongo-index-catalog.ts 顶部说明。

import { Router, type Request } from 'express';
import type { StateService } from '../services/state.js';
import type { DbProbeExec } from '../services/db-probe.js';
import { resolveActorFromRequest } from '../services/actor-resolver.js';
import {
  getIndexApplyJob, IndexApplyRejected, planBranchIndexes, startIndexApply,
} from '../services/mongo-index-catalog.js';

export interface MongoIndexRouterDeps {
  stateService: StateService;
  repoRoot: string;
  assertProjectAccess: (req: Request, projectId: string) => { status: number; body: unknown } | null;
  exec?: DbProbeExec;
}

function actorOf(req: Request): string {
  const u = (req as Request & { cdsUser?: { username?: string; githubLogin?: string; login?: string } }).cdsUser;
  return u?.username || u?.githubLogin || u?.login || resolveActorFromRequest(req);
}

export function createMongoIndexRouter(deps: MongoIndexRouterDeps): Router {
  const router = Router();
  const svc = { stateService: deps.stateService, repoRoot: deps.repoRoot, exec: deps.exec };

  const branchGuard = (req: Request, res: import('express').Response) => {
    const branch = deps.stateService.getBranch(req.params.id);
    if (!branch) { res.status(404).json({ error: `分支不存在: ${req.params.id}` }); return null; }
    const access = deps.assertProjectAccess(req, branch.projectId);
    if (access) { res.status(access.status).json(access.body); return null; }
    return branch;
  };

  router.get('/branches/:id/index-plan', async (req, res) => {
    const branch = branchGuard(req, res);
    if (!branch) return;
    try {
      res.json(await planBranchIndexes(svc, branch.id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(/不存在|没有索引清单/.test(message) ? 404 : 503).json({ error: message });
    }
  });

  router.post('/branches/:id/index-plan/apply', async (req, res) => {
    const branch = branchGuard(req, res);
    if (!branch) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === 'string') : [];
    try {
      const job = await startIndexApply(svc, branch.id, ids, actorOf(req), req.body?.revision);
      res.status(202).json(job);
    } catch (err) {
      if (err instanceof IndexApplyRejected) { res.status(err.status).json({ error: err.message }); return; }
      res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/index-apply-jobs/:jobId', (req, res) => {
    const job = getIndexApplyJob(req.params.jobId)
      ?? deps.stateService.listIndexApplyAudits().find((j) => j.id === req.params.jobId);
    if (!job) { res.status(404).json({ error: '执行记录不存在' }); return; }
    const access = deps.assertProjectAccess(req, job.projectId);
    if (access) { res.status(access.status).json(access.body); return; }
    res.json(job);
  });

  router.get('/branches/:id/index-apply-audits', (req, res) => {
    const branch = branchGuard(req, res);
    if (!branch) return;
    res.json({ audits: deps.stateService.listIndexApplyAudits(branch.id).slice(0, 20) });
  });

  router.get('/projects/:projectId/index-plan-summaries', (req, res) => {
    const access = deps.assertProjectAccess(req, req.params.projectId);
    if (access) { res.status(access.status).json(access.body); return; }
    res.json({ summaries: deps.stateService.listIndexPlanSummaries(req.params.projectId) });
  });

  return router;
}
