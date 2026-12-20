/** The public projection deliberately excludes raw exceptions, URLs, credentials and lease secrets. */
export const HEALING_SOURCES = ['http', 'browser', 'job', 'deployment', 'platform'] as const;
export type HealingSource = typeof HEALING_SOURCES[number];
export const HEALING_STATES = ['watching', 'queued', 'diagnosing', 'diagnosed', 'needs-human'] as const;
export type HealingState = typeof HEALING_STATES[number];
export type HealingPriority = 0 | 1 | 2 | 3;
export const BROWSER_FAILURES = ['render', 'script', 'promise', 'network', 'gateway'] as const;
export type BrowserFailure = typeof BROWSER_FAILURES[number];
export const BROWSER_AREAS = ['projects', 'branches', 'branch-detail', 'status', 'design', 'deployments', 'settings', 'other'] as const;
export type BrowserArea = typeof BROWSER_AREAS[number];

export interface HealingEvidence {
  at: number;
  requestId?: string;
  status?: number;
  runId?: string;
  commit?: string;
}

export interface HealingDiagnosis {
  finding: string;
  evidence: string;
  nextStep: string;
  /** A proposed area to investigate, never authorization to perform a change. */
  area: 'storage' | 'application' | 'infrastructure' | 'client' | 'unknown';
}

export interface HealingAttempt {
  id: string;
  number: number;
  startedAt: number;
  heartbeatAt: number;
  endedAt?: number;
  status: 'running' | 'expired' | 'failed' | 'completed';
  agent: string;
  observedCount: number;
  diagnosis?: HealingDiagnosis;
}

export interface HealingIssueSummary {
  id: string;
  source: HealingSource;
  projectId: string | null;
  branchId?: string;
  operation: string;
  code: string;
  priority: HealingPriority;
  state: HealingState;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastSuccessAt?: number;
  /** The next eligible start, or the active lease deadline. */
  nextAt?: number;
  queuedAt?: number;
  attempts: number;
  lastRequestId?: string;
}

export interface HealingIssue extends HealingIssueSummary {
  evidence: HealingEvidence[];
  history: HealingAttempt[];
}

export interface HealingOverview {
  preview?: true;
  issues: HealingIssueSummary[];
  matching: number;
  page: number;
  pageSize: number;
  totals: { events: number; bySource: Record<HealingSource, number>; byState: Record<HealingState, number> };
  collector: { pending: number; dropped: number; degraded: boolean; paused: boolean };
}

/** The diagnostic agent receives only a frozen evidence snapshot, never a StateService or shell. */
export type HealingTask = Readonly<Pick<HealingIssueSummary,
  'id' | 'source' | 'projectId' | 'branchId' | 'operation' | 'code' | 'priority' | 'count' |
  'firstSeenAt' | 'lastSeenAt' | 'lastSuccessAt'> & {
    attemptId: string;
    mode: 'diagnose-only';
    evidence: readonly Readonly<HealingEvidence>[];
  }>;
