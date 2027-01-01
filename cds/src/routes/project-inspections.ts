import { createHash } from 'node:crypto';
import { Router } from 'express';
import type { Project } from '../types.js';
import { parseProjectInspection, type ProjectInspection } from '../services/project-inspections.js';
import { assertUnscopedAdmin } from '../services/unscoped-admin-guard.js';
import { projectScopeOf } from './uptime.js';
import { assertProjectAccess } from './projects.js';

// 停用、改接收人和部分回填都可能不改变完成时间。用该项目的整条计划比对，不锁住其他计划。
function inspectionVersion(projectId: string, inspection: ProjectInspection): string {
  return createHash('sha256').update(JSON.stringify([projectId, inspection])).digest('hex');
}

export function createProjectInspectionsRouter(store: {
  getProject(id: string): Project | undefined;
  save(projectId: string, inspections: ProjectInspection[]): void;
}): Router {
  const router = Router();
  router.get('/projects/:id/inspection-checks', (req, res) => {
    const project = store.getProject(String(req.params.id));
    const denied = assertProjectAccess(req as Parameters<typeof assertProjectAccess>[0], project?.id || String(req.params.id));
    if (denied) { res.status(denied.status).json(denied.body); return; }
    if (!project) { res.status(404).json({ message: '项目不存在' }); return; }
    const inspections = project.monitoringInspections ?? [];
    const versions = Object.fromEntries(inspections.map(row => [row.id, inspectionVersion(project.id, row)]));
    res.json({ projectId: project.id, inspections, versions });
  });
  router.put('/projects/:id/inspection-checks/:inspectionId', (req, res) => {
    const project = store.getProject(String(req.params.id)), scope = projectScopeOf(req);
    const accessDenied = assertProjectAccess(req as Parameters<typeof assertProjectAccess>[0], project?.id || String(req.params.id));
    if (accessDenied) { res.status(accessDenied.status).json(accessDenied.body); return; }
    if (!scope) { const denied = assertUnscopedAdmin(req as Parameters<typeof assertUnscopedAdmin>[0]); if (denied) { res.status(denied.status).json(denied.body); return; } }
    if (!project) { res.status(404).json({ message: '项目不存在' }); return; }
    try {
      const actor = scope ? `project:${scope}` : (req as unknown as { cdsUser?: { username?: string } }).cdsUser?.username || 'admin-api';
      const id = String(req.params.inspectionId);
      const entries = project.monitoringInspections ?? [], previous = entries.find(i => i.id === id);
      // 旧调用方沿用原请求结构。巡检桥接使用独立包裹，旧服务器无法将其当成无条件写入。
      const conditional = req.body?.inspection !== undefined || req.body?.expectedVersion !== undefined;
      if (conditional && (!previous?.enabled || req.body.expectedVersion !== inspectionVersion(project.id, previous))) {
        res.status(409).json({ message: '巡检计划已停用或变更，本次未写入，请重新读取并核对。' });
        return;
      }
      const next = parseProjectInspection(id, conditional ? req.body.inspection : req.body, actor);
      if (previous?.lastCompletedAt && (!next.lastCompletedAt || Date.parse(next.lastCompletedAt) < Date.parse(previous.lastCompletedAt))) { res.status(409).json({ message: '不能用旧巡检覆盖较新的检查结果' }); return; }
      if (!previous && entries.length >= 50) { res.status(409).json({ message: '项目巡检计划数量已达上限' }); return; }
      next.registeredAt = previous?.registeredAt || next.registeredAt;
      store.save(project.id, [...entries.filter(i => i.id !== next.id), next]);
      res.json({ inspection: next });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
  });
  return router;
}
