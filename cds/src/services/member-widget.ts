import type { Request, Response } from 'express';
import type { RouteRecord } from '../forwarder/types.js';
import { verifyWidgetProof, widgetProofHeader } from '../forwarder/widget-proof.js';
import { branchEvents, type BranchEventEnvelope } from './branch-events.js';
import type { ClusterIdentityService } from './cluster-identity.js';
import type { DeploymentRunService } from './deployment-run.js';
import { branchDeliveryFacts } from './running-version.js';
import { maintenanceDispatchView } from './webhook-maintenance-retry.js';
import type { StateService } from './state.js';

/** A published preview may read its own delivery status. This never installs a user,
 * forwards a session or grants access to the management router. */
export function serveMemberWidget(req: Request, res: Response, cluster: ClusterIdentityService,
  state: StateService, runs: DeploymentRunService, routes?: () => RouteRecord[],
  alternateConsole?: { role: 'primary' | 'standby'; url: string }): boolean {
  const proof = req.get(widgetProofHeader);
  if (!proof || cluster.getConfig()?.role !== 'member') return false;
  const host = req.get('x-cds-source-host') || '';
  const id = req.get('x-cds-source-branch-id') || '';
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'GET' || req.get('x-cds-internal') !== '1' || req.get('x-cds-source-project-id')
      || !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')
      || !verifyWidgetProof(proof, host, id, req.url) || req.query.branch !== id) {
    res.sendStatus(403);
    return true;
  }
  const projectId = state.getBranch(id)?.projectId || 'default';
  const boundBranch = () => {
    const config = cluster.getConfig();
    const branch = state.getBranch(id);
    if (!branch || (branch.projectId || 'default') !== projectId || !state.getProject(projectId)
      || config?.role !== 'member' || !Object.values(config.projects).includes(projectId)
      || !routes?.().some(r => r.host === host && r.weight > 0 && r.branchId === id)) return;
    return branch;
  };
  const branch = boundBranch();
  if (!branch) { res.sendStatus(403); return true; }
  if (req.path === '/api/branches') {
    const { id, status, githubCommitSha, ciTargetSha, ciImageStatus, ciWorkflowConclusion,
      lastDeployDispatchStatus, lastDeployDispatchCommitSha, lastDeployDispatchAt } = branch;
    const { previewRuntime, previewDeployment, verifiedServingManifest, runningCommitSha, targetCommitSha } =
      branchDeliveryFacts(branch, state, runs);
    const failure = previewDeployment?.failure;
    res.json({ ...(alternateConsole && { alternateConsole }), branches: [{
      id, branch: branch.branch, projectId, status, githubCommitSha, ciTargetSha, ciImageStatus, ciWorkflowConclusion,
      lastDeployDispatchStatus, lastDeployDispatchCommitSha, lastDeployDispatchAt, ...maintenanceDispatchView(branch),
      runningCommitSha, targetCommitSha, verifiedServingManifest, previewRuntime,
      previewDeployment: previewDeployment && { ...previewDeployment,
        failure: failure && { code: failure.code, owner: failure.owner, retryable: failure.retryable } },
    }] });
    return true;
  }
  if (req.path !== '/api/branches/stream') { res.sendStatus(403); return true; }
  // Only notify the widget to refresh. Raw events can carry logs and environment changes.
  res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  const notify = () => {
    if (!boundBranch()) { res.end(); return; }
    res.write('event: snapshot\ndata: {}\n\n');
  };
  const onChange = (event: BranchEventEnvelope) => {
    const changed = event.type === 'branch.created' ? event.payload.branch.id : event.payload.branchId;
    if (changed === id && event.type !== 'branch.deploy-step') notify();
  };
  const heartbeat = setInterval(() => {
    if (!boundBranch()) res.end();
    else res.write(': keepalive\n\n');
  }, 15_000);
  heartbeat.unref();
  branchEvents.on('any', onChange);
  res.once('close', () => {
    clearInterval(heartbeat);
    branchEvents.off('any', onChange);
  });
  notify();
  return true;
}
