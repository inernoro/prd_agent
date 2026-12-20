/** 感知进程只交给监控中心展示所需的结论。原始观测、接手人和历史留在进程侧。 */
export const perceptionStates = ['warn', 'failed', 'check', 'gap', 'verifying'] as const;
export type PerceptionState = typeof perceptionStates[number];

export interface PerceptionCase {
  id: string;
  projectId: string;
  environment: 'production';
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

export interface PerceptionView {
  generatedAt: number;
  expiresAt: number;
  cases: PerceptionCase[];
  buildFollowup?: {
    observed: number; pending: number; running: number; cancelled: number; failed: number;
    wait: number; artifact: number;
  };
  literary?: LiteraryView;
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
    id: string; opened: number; closed: number | null; taken: boolean; confirmedAt?: number | null;
    deliveries: Delivery[];
  };
}
export interface LiteraryView {
  issue?: 'access' | 'endpoint' | 'loss';
  feed: 'ok' | 'off' | 'missing' | 'partial' | 'invalid' | 'timeout' | 'stale';
  at: number;
  windowMs: number;
  lanes: LiteraryLane[];
}
export const perceptionActions = ['verify', 'business', 'monitor', 'investigated', 'incomplete'] as const;
export type PerceptionAction = typeof perceptionActions[number];
