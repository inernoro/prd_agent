import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { queryRoute, stopRoute, type HealingEvidence } from '../shared/healing.js';

type Issue = { id: string; first: number; last: number; reported: number; count: number; observation?: string };
export interface ApiIncidentObserver {
  failure(req: Request, event: {
    method: string; route: string; status: number; at: number; code?: string; requestId?: string;
    stop?: HealingEvidence['stop'];
    target?: { projectId: string; branchId?: string };
  }): string | undefined;
  success(id: string, at: number): void;
}
const INTERVAL = 60_000;
const LIMIT = 256;

// Keep live capture and historical replay on the same closed vocabulary. Never copy the original object.
export function incidentFacts(method: unknown, route: unknown, status: unknown, value: unknown, counts: unknown):
  { code?: string; stop?: HealingEvidence['stop'] } {
  if (method === 'POST' && route === queryRoute && status === 503 && value === 'cds.operation.busy')
    return { code: value };
  if (method === 'POST' && route === stopRoute && status === 503 && counts && typeof counts === 'object') {
    const { confirmed, unconfirmed } = counts as Record<string, unknown>;
    if (typeof confirmed === 'number' && Number.isSafeInteger(confirmed) && confirmed >= 0 &&
      typeof unconfirmed === 'number' && Number.isSafeInteger(unconfirmed) && unconfirmed > 0 &&
      typeof value === 'string' && value === (confirmed ? 'branch_stop_partial' : 'branch_stop_unconfirmed')) {
      return { code: value, stop: { confirmed, unconfirmed } };
    }
  }
  return { code: ['backup_storage_unavailable', 'backup_storage_unwritable', 'backup_name_conflict'].find(item => item === value) };
}

export function isIncidentRoute(method: string, route: unknown): route is string {
  return /^(GET|HEAD|POST|DELETE|PUT|PATCH)$/.test(method) && typeof route === 'string'
    && /^\/[a-zA-Z0-9_/:.{}()-]{1,200}$/.test(route);
}

// Correlate in memory only. Persist a route template and an opaque correlation
// id, never URLs, error messages, query values, headers or request bodies.
export function createApiIncidentRecorder(store?: ServerEventLogSink | null, now = Date.now, observer?: ApiIncidentObserver) {
  const issues = new Map<string, Issue>();
  let windowStart = now(), emitted = 0, suppressed = 0;
  return (req: Request, res: Response) => {
    try {
      if ((!store && !observer) || res.locals.cdsSuppressRequestDetails || res.locals.cdsSuppressRequestBodyLog) return;
      const status = res.statusCode;
      const method = req.method, route = req.route?.path;
      const { code, stop } = incidentFacts(method, route, status, res.locals.cdsIncidentCode, res.locals.cdsIncidentStop);
      const failure = status >= 500 || (status === 409 && !!code);
      if (!failure && (issues.size === 0 || status < 200 || status >= 300)) return;
      if (!isIncidentRoute(method, route)) return;
      const t = now();
      const target = res.locals.cdsIncidentTarget;
      const key = createHash('sha256').update(JSON.stringify([method, route, target?.projectId, req.originalUrl])).digest('hex');
      let issue = issues.get(key);
      if (issue && t - issue.last > 24 * 3600_000) {
        issues.delete(key);
        issue = undefined;
      }
      if (!issue && !failure) return;
      if (t - windowStart >= INTERVAL) {
        emitted = 0;
        windowStart = t;
        if (suppressed) {
          store?.record({ category: 'system', severity: 'warn', source: 'api-incidents', action: 'api.request.throttled',
            message: '接口异常事件达到每分钟写入上限，部分记录已合并', details: { suppressed } });
          suppressed = 0;
        }
      }
      const id = res.locals.cdsRequestId;
      const requestId = typeof id === 'string' && /^[a-f0-9]{8}$/.test(id) ? id : undefined;
      if (failure) {
        if (!issue) {
          if (issues.size >= LIMIT) issues.delete(issues.keys().next().value!);
          issue = { id: randomUUID(), first: t, last: t, reported: -Infinity, count: 0 };
          issues.set(key, issue);
        }
        issue.count++;
        issue.last = t;
        // Capture every occurrence before either log throttle, independently of the log sink.
        try { issue.observation = observer?.failure(req, { method, route, status, code, stop, target, at: t, requestId }); }
        catch { /* keep the existing incident log even if a collector fails */ }
        if (t - issue.reported < INTERVAL) return;
      } else {
        issues.delete(key);
        try { if (issue?.observation) observer?.success(issue.observation, t); } catch { /* best effort */ }
      }
      if (!issue || !store) return;
      if (emitted >= 30) { suppressed++; return; }
      emitted++;
      const kind = !failure ? 'recovered' : Number.isFinite(issue.reported) ? 'repeated' : 'failed';
      issue.reported = t;
      store.record({
        category: 'system', source: 'api-incidents', action: 'api.request.' + kind,
        severity: kind === 'failed' ? 'error' : failure ? 'warn' : 'info',
        message: `${method} ${route} ${failure ? '异常' : '再次请求成功'} · HTTP ${status} · 累计失败 ${issue.count} 次`,
        requestId: requestId ?? null,
        operationId: issue.id, projectId: target?.projectId, branchId: target?.branchId,
        details: { method, route, status, code, ...(stop && { stop }), occurrences: issue.count,
          firstSeenAt: new Date(issue.first).toISOString(), lastFailureAt: new Date(issue.last).toISOString() },
      });
    } catch { /* An observation must never interfere with a response or the process. */ }
  };
}
