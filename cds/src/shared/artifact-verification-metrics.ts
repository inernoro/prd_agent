export const ARTIFACT_VERIFICATION_SOURCE = 'artifact-verification';

export const ARTIFACT_VERIFICATION_STEPS = ['daemon', 'authorize', 'reserve', 'pull', 'receipt', 'inspect', 'compare'] as const;
export type ArtifactVerificationStep = (typeof ARTIFACT_VERIFICATION_STEPS)[number];

export const ARTIFACT_VERIFICATION_SIGNALS = [
  'deadline', 'pull-slot-limit', 'image-budget', 'pull-never-started', 'pull-reservation-pending', 'pull-result-unknown', 'receipt-unconfirmed', 'registry-no-credentials',
  'registry-manifest-unavailable', 'pending-fallback-rejected', 'registry-digest-rechecked',
] as const;
export type ArtifactVerificationSignal = (typeof ARTIFACT_VERIFICATION_SIGNALS)[number];

export const ARTIFACT_WAIT_REASONS = [
  'target-unresolved', 'image-unresolved', 'missing', 'access-denied',
  'verification-unavailable', 'revision-mismatch', 'platform-mismatch', 'cache-budget',
] as const;
export type ArtifactWaitReason = (typeof ARTIFACT_WAIT_REASONS)[number];

export const ARTIFACT_CONFLICTS = ['revision-missing', 'revision-different', 'scope-missing',
  'inputs-different', 'comparison-unavailable', 'platform-different'] as const;
/** Whitelisted evidence for the blocking service. Never include tags, paths or Docker/Git output. */
export interface ArtifactConflict {
  kind: (typeof ARTIFACT_CONFLICTS)[number];
  candidate: 'primary' | 'fallback' | 'pending-local';
  revision?: string;
  digest?: string;
}

export function readArtifactConflict(value: unknown): ArtifactConflict | undefined {
  const conflict = value as Partial<ArtifactConflict> | null;
  if (!conflict?.kind || !ARTIFACT_CONFLICTS.includes(conflict.kind)
    || !['primary', 'fallback', 'pending-local'].includes(conflict.candidate ?? '')) return;
  const { kind, candidate, revision, digest } = conflict;
  return { kind, candidate: candidate!,
    revision: typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision) ? revision : undefined,
    digest: typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : undefined };
}

export interface ArtifactVerificationProbe {
  stepsMs: Partial<Record<ArtifactVerificationStep, number>>;
  lastStep?: ArtifactVerificationStep;
  signals?: ArtifactVerificationSignal[];
  pullRequests: number;
  pullsSucceeded: number;
  reusedImages: number;
}

export interface ArtifactVerificationEventDetails extends Partial<ArtifactVerificationProbe> {
  conflict?: ArtifactConflict;
  runId: string;
  executorId: string;
  retry: boolean;
  requiredProfiles: number;
  checkpointedProfiles?: number;
  executionMs: number;
  elapsedSinceAcceptedMs: number;
  outcome: 'ready' | 'waiting' | 'interrupted';
  reason?: ArtifactWaitReason;
}
