import { Router } from 'express';
import type { StateService } from '../services/state.js';
import type { UptimeMonitorService } from '../services/uptime-monitor.js';
import { effectiveVerdict } from '../services/acceptance-overview.js';
import { canHumanAccessProject, supportsHumanProjectGrant } from '../services/human-project-access.js';
import { isAuthenticatedHuman } from '../services/human-auth.js';
import type { ProjectActivity } from '../shared/project-activity.js';

export function createProjectActivityRouter(deps: {
  stateService: StateService;
  uptimeMonitor?: Partial<Pick<UptimeMonitorService, 'getSummary'>> | null;
}): Router {
  const router = Router();
  const state = deps.stateService;
  router.get('/projects/:id/activity/:area', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const project = state.getProject(req.params.id);
    if (!isAuthenticatedHuman(req) || !supportsHumanProjectGrant(project) || !canHumanAccessProject(req, state, project.id)) {
      res.status(403).json({ error: '没有该项目的查看权限' });
      return;
    }
    const { area } = req.params;
    const projectId = project.id;
    const result: ProjectActivity = { projectId };
    const overview = area === 'improvements';
    if (overview || area === 'status') {
      result.monitors = deps.uptimeMonitor?.getSummary?.(1).targets
        .filter(target => target.projectId === projectId)
        .map(({ id, name, status, availability24h, avgLatencyMs24h, degraded }) =>
          ({ id, name, status, availability24h, avgLatencyMs24h, degraded })) ?? null;
    }
    if (overview || area === 'release-center') {
      result.targets = state.getReleaseTargets(projectId).map(({ id, name, environment, isEnabled }) =>
        ({ id, name, environment, isEnabled }));
      result.releases = state.getReleaseRuns({ projectId }).slice(0, 100)
        .map(({ releaseId, targetId, status, commitSha, startedAt }) => ({ id: releaseId, targetId, status, commitSha, startedAt }));
    }
    if (overview || area === 'task-schedule') {
      result.jobs = state.listScheduledJobs(projectId).map(({ id, name, enabled, nextRunAt, lastRunStatus }) =>
        ({ id, name, enabled, nextRunAt, lastRunStatus }));
      if (!overview) result.runs = state.listScheduledJobRuns({ projectId, limit: 100 })
        .map(({ id, jobId, status, queuedAt, durationMs }) => ({ id, jobId, status, queuedAt, durationMs }));
    }
    if (overview || area === 'reports') {
      result.reports = state.listAcceptanceReports(projectId).filter(report => report.projectId === projectId && report.reportType !== 'code-review')
        .slice(0, 100).map(report => ({
          id: report.id, title: report.title, format: report.format, verdict: effectiveVerdict(report),
          branch: report.branch, updatedAt: report.updatedAt,
        }));
    }
    if (Object.keys(result).length === 1) { res.sendStatus(404); return; }
    res.json(result);
  });
  return router;
}
