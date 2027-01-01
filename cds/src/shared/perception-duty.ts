/** 感知进程只交给监控中心展示所需的结论。原始观测、接手人和历史留在进程侧。 */
export const perceptionStates = ['warn', 'failed', 'check', 'gap', 'verifying'] as const;
export type PerceptionState = typeof perceptionStates[number];

export interface PerceptionCase {
  id: string;
  projectId: string;
  environment: 'production' | 'isolated';
  targetIds: string[];
  state: PerceptionState;
  title: string;
  evidence: string;
  action: string;
  openedAt: number;
  observedAt: number;
  sampledAt?: number;
  recheckedAt?: number;
  bursts?: { at: number; count: number }[];
  unmatched?: number;
  trail?: {
    firstState: PerceptionState;
    firstEvidence: string;
    firstFailureAt?: number;
    firstBlockedAt?: number;
    takenAt?: number;
    reviewedAt?: number;
  };
  taken: boolean;
  work: 'business' | 'monitor' | 'verify' | null;
  review?: 'tested' | 'investigated' | 'incomplete' | null;
  facts: { label: string; value: string }[];
}

export const inspectionStates = ['current', 'overdue', 'disabled', 'unsubscribed', 'missing'] as const;
export interface InspectionCoverage {
  kind: 'core' | 'models';
  state: typeof inspectionStates[number];
  checked: number;
  skipped: number;
  failed: number;
  unknown: number;
  completedAt: number;
  readbackSkipped: boolean;
  noticeFailed: boolean;
}

export interface PerceptionView {
  isolated?: true;
  generatedAt: number;
  expiresAt: number;
  cases: PerceptionCase[];
  inspectionCoverage?: InspectionCoverage[];
  buildFollowup?: {
    observed: number; pending: number; running: number; cancelled: number; failed: number;
    wait: number; artifact: number;
  };
  literary?: LiteraryView;
  admission?: StartQueue;
  canRespond?: boolean;
}

export const journeySteps = ['request', 'route', 'firstToken', 'stream', 'save', 'verify', 'readback'] as const;
export type JourneyStep = typeof journeySteps[number];
export const journeyReasons = ['ok', 'interrupted', 'model_error', 'empty', 'fallback', 'conflict', 'write_error',
  'read_error', 'superseded', 'missing', 'version_mismatch', 'content_mismatch', 'output_mismatch'] as const;
export type LiteraryEvent = {
  task: number; at: number; stage: JourneyStep; outcome: 'ok' | 'fail' | 'unknown'; reason: typeof journeyReasons[number];
};
export type Delivery = {
  role: 'primary' | 'backup'; kind: 'alert' | 'recovery';
  status: 'pending' | 'sending' | 'accepted' | 'received' | 'failed' | 'cancelled';
  acceptedAt: number | null; receivedAt: number | null;
};
export interface LiteraryLane {
  signal: 'literary.creation' | 'literary.draft' | 'literary.probe' | 'literary.probe-draft';
  origin: 'business' | 'probe';
  flow: 'creation' | 'draft';
  tasks: number;
  complete: number;
  pending: number;
  stages: { stage: JourneyStep; ok: number; fail: number; unknown: number }[];
  events: LiteraryEvent[];
  last: null | {
    id: string; opened: number; closed: number | null; taken: boolean; takenAt?: number | null;
    firstConfirmedAt?: number | null; confirmedAt?: number | null;
    deliveries: Delivery[];
  };
}
export interface LiteraryView {
  activity?: LiteraryActivity;
  issue?: 'access' | 'endpoint' | 'audit' | 'loss';
  feed: 'ok' | 'off' | 'missing' | 'partial' | 'invalid' | 'timeout' | 'stale';
  at: number;
  windowMs: number;
  lanes: LiteraryLane[];
}
export const perceptionActions = ['verify', 'business', 'monitor', 'investigated', 'incomplete'] as const;
export type PerceptionAction = typeof perceptionActions[number];

/** Optional detail for the full-screen view. Task numbers are local ledger ordinals. */
export interface ActivityTask {
  task: number;
  signal: LiteraryLane['signal'];
  complete: boolean;
  incident?: string;
  gapAt?: number;
  samples: [number, JourneyStep, LiteraryEvent['outcome'], LiteraryEvent['reason']][];
}
export const readerIssues = ['access', 'loss', 'missing', 'timeout', 'endpoint', 'invalid', 'audit'] as const;
export interface ReaderRecovery {
  opened: number;
  issue: typeof readerIssues[number];
  last: number;
  attempts: number;
  retry: number | null;
  first: number | null;
  closed: number | null;
}
export interface LiteraryActivity {
  tasks: ActivityTask[];
  runs: ReaderRecovery[];
}

export const previewRoles = ['api', 'admin', 'llmgw', 'llmgw-serve', 'design-opendesign', 'llmgw-web', 'other'] as const;
export type PreviewRole = typeof previewRoles[number];
export type StartAction = { stage: 'unknown' } | {
  at: number; sha: string; stage: 'dispatch' | 'accepted' | 'observe' | 'verified' | 'handoff';
  total: number; running: number; passes: number;
};
export type StartResult = {
  since: number; first: number; confirmedAt: number; last: number; ended: number;
  outcome: 'memory' | 'running' | 'failed' | 'cancelled';
  reason?: 'artifact';
  waitingSince?: number; deadlineAt?: number; firstErrorAt?: number;
};
export type PreviewCooling = {
  at: number; idleSeconds: number; outcome: 'no-candidate' | 'cooled' | 'failed';
  eligible: number; busy: number; protected: number; recent: number; unknown: number; unobserved: number;
};
export interface StartQueue {
  others?: StartQueue[];
  recent?: StartResult;
  cooling?: PreviewCooling;
  failedReservedMB?: number;
  at: number; state: 'observed' | 'confirmed' | 'clear' | 'gap';
  starts: number; operations: number; unknown: number;
  roles: PreviewRole[]; history: [number, number | null, number][];
  available?: number | null; requested?: number; headroom?: number; reserved?: number;
  required?: number; first?: number; since?: number; confirmedAt?: number; slots?: number;
  waitingSince?: number; deadlineAt?: number; rechecking?: boolean;
  initial?: { first: number; confirmedAt: number; clearAt: number };
  waiting?: { at: number; roles: PreviewRole[]; need: number }[];
  action?: StartAction;
}
