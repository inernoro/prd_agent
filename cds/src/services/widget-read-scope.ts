import type { RouteRecord } from '../forwarder/types.js';
import type { StateService } from './state.js';

// These are the three reads performed by the preview widget. Never use a
// service hostname to grant a new write, log, account or management permission.
export function widgetReadKind(method: string | undefined, url: string) {
  if (method !== 'GET') return;
  const path = url.split('?', 1)[0];
  if (path === '/api/branches' || path === '/api/branches/stream') return 'branch';
  if (path === '/api/build-profiles') return 'project';
}

/** Lookup starts at the exact published hostname. Query parameters can only
 * narrow that authority, never select a project. Replicas must agree. */
export function widgetReadScope(
  host: string, kind: 'branch' | 'project', query: Record<string, unknown>,
  sourceBranch: string, sourceProject: string, routes: RouteRecord[] | undefined,
  state: Pick<StateService, 'getBranch' | 'getProject'>,
) {
  if (!host) return;
  const active = routes?.filter(route => route.host.toLowerCase() === host && route.weight > 0);
  // Only the standalone worker can identify an entry without a publisher.
  const id = active ? active[0]?.branchId : sourceBranch;
  if (!id || active?.some(route => route.branchId !== id) || (sourceBranch && sourceBranch !== id)) return;
  const branch = state.getBranch(id);
  if (!branch || branch.id !== id || branch.archive || branch.deleting || branch.mirror) return;
  const projectId = branch.projectId || 'default';
  const project = state.getProject(projectId);
  if (!project || project.id !== projectId || project.mirror || (sourceProject && sourceProject !== project.id)) return;
  if (kind === 'branch' && query.branch !== id) return;
  if ((kind === 'project' || query.project !== undefined) && query.project !== project.id) return;
  if (kind === 'project' && query.branch !== undefined && query.branch !== id) return;
  return { projectId: project.id, projectSlug: project.slug || project.id };
}
