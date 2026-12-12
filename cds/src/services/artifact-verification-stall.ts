import type { DeploymentRun } from '../types.js';

export const ARTIFACT_STALL_ALARM_MS = 5 * 60_000;
export const ARTIFACT_STALL_STOP_MS = 15 * 60_000;
export const ARTIFACT_STALL_FAILURE = 'deployment.artifact_verification_stalled';
export const ARTIFACT_STALL_COMPONENT_ID = 'deploy.artifact-verification-stalled';

export function isArtifactVerifierWait(reason: unknown): boolean {
  return reason === 'verification-unavailable' || reason === 'cache-budget';
}

/** Only a newly verified role or a return from waiting on upstream resets the clock. */
export function artifactVerificationStalledSince(run: { status: string; startedAt: string }
  & Partial<Pick<DeploymentRun, 'phase' | 'events'>>): number | undefined {
  if (run.status !== 'queued' || run.phase !== 'artifact-wait') return;
  let since = Date.parse(run.startedAt);
  let verifierWait = true;
  const verified = new Set<string>();
  for (const event of run.events ?? []) {
    if (event.phase !== 'artifact-wait' || !event.detail?.reason) continue;
    const nextWait = isArtifactVerifierWait(event.detail.reason);
    const { verifiedProfileIds } = event.detail;
    const before = verified.size;
    if (Array.isArray(verifiedProfileIds)) for (const id of verifiedProfileIds) {
      if (typeof id === 'string') verified.add(id);
    }
    if ((!verifierWait && nextWait) || verified.size > before) {
      const at = Date.parse(event.at);
      if (Number.isFinite(at)) since = Math.max(since, at);
    }
    verifierWait = nextWait;
  }
  return verifierWait && Number.isFinite(since) ? since : undefined;
}
