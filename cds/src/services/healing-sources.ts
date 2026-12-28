import type { DeploymentRun, ScheduledJobRun } from '../types.js';
import type { ApiIncidentObserver } from './api-incidents.js';
import { deploymentDiagnosticCode } from './deployment-failure-classifier.js';
import type { HealingService } from './healing.js';
import type { StateService } from './state.js';

// This is the only adapter that sees request paths. Only a route *template*,
// server-resolved IDs and a digest discriminator may cross into the queue.
export function healingSources(service: HealingService, state: Pick<StateService, 'getBranch' | 'getProject'>, now = Date.now) {
  const http: ApiIncidentObserver = {
    failure(req, { target, method, route, code, at, requestId, status }) {
      const path = req.originalUrl.split('?', 1)[0].replace(/^\/_cds(?=\/api\/)/, '');
      if (/^\/api\/(?:healing|client-events|client-performance|cds-system\/diagnostics\/browser-evidence)(?:\/|$)/i.test(path)) return;
      const match = /^\/api\/(branches|projects)\/([^/]{1,512})(?:\/|$)/.exec(path);
      let projectId = target?.projectId ?? null;
      let branchId = target?.branchId;
      if (!projectId && match) {
        const id = decodeURIComponent(match[2]);
        if (match[1] === 'branches') {
          const branch = state.getBranch(id);
          if (branch) { projectId = branch.projectId || 'default'; branchId = branch.id; }
        } else projectId = state.getProject(id)?.id ?? null;
      }
      if (!projectId && !match) {
        const candidate = req.query?.projectId ?? req.query?.project;
        if (typeof candidate === 'string' && candidate.length <= 160) projectId = state.getProject(candidate)?.id ?? null;
      }
      const resource = branchId && route.includes('/resources/:resourceId/')
        ? /\/resources\/([^/]{1,512})\//.exec(path)?.[1] : undefined;
      const poll = req.headers['x-cds-poll'] === 'true';
      return service.capture({
        source: 'http', projectId, branchId, operation: method + ' ' + route,
        code: code ?? 'http_' + status, target: resource ? decodeURIComponent(resource) : undefined,
        priority: code === 'backup_storage_unwritable' ? 1 : poll ? 3 : 2,
        noisy: poll && !code, evidence: { at, status, requestId },
      });
    },
    success(id, at) { service.success(id, at); },
  };
  return {
    http,
    job(run: ScheduledJobRun) {
      const code = ['execution', 'timeout', 'missed', 'interrupted', 'artifact-invalid'].find(k => k === run.failureKind);
      service.capture({ source: 'job', projectId: run.projectId, operation: '计划任务',
        code: code ?? 'execution', target: run.jobId, priority: 2,
        evidence: { at: now(), runId: /^sjr_[a-f0-9]{16}$/.test(run.id) ? run.id : undefined } });
    },
    deployment(run: DeploymentRun) {
      const code = deploymentDiagnosticCode(run.failure?.code);
      service.capture({ source: 'deployment', projectId: run.projectId, branchId: run.branchId,
        operation: '分支部署', code, target: run.failure?.serviceId,
        priority: code === 'cds.state.persist' ? 0 : 2,
        evidence: { at: now(), runId: /^dr_[a-f0-9]{24}$/.test(run.id) ? run.id : undefined,
          commit: run.commitSha && /^[a-f0-9]{7,64}$/.test(run.commitSha) ? run.commitSha.slice(0, 12) : undefined } });
    },
    platform(id: string) {
      if (!/^[a-z][a-z-]{1,60}$/.test(id)) return;
      service.capture({ source: 'platform', projectId: null, operation: id, code: 'task_failed',
        priority: id === 'infra-backup' ? 1 : 2, evidence: { at: now() } });
    },
  };
}
