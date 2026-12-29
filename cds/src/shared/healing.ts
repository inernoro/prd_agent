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

/** Only explicitly recognized reasons are suitable for comparison between branches. */
const deploymentReasons = new Map([
  ['cds.start.memory_timeout', {
    title: '启动等待内存超时',
    finding: '启动排队超时，末次检查时可用内存低于启动预算。',
    nextStep: '核对同一时段的主机可用内存、启动队列与预留额度。确认余量恢复后再部署。',
  }],
  ['deployment.artifact_conflict', {
    title: '部署制品冲突',
    finding: '候选镜像未通过目标提交或运行平台的一致性核验。',
    nextStep: '对照目标提交、镜像构建输入和执行器架构，核验镜像标签与发布结果。',
  }],
]);
export const deploymentReason = (code: string) => deploymentReasons.get(code);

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
  /** Read-only additions to the live view. They never create a queue entry or an attempt. */
  pastCount?: number;
  verifiedAt?: number;
}

export const pastOnly = (issue: HealingIssueSummary) => !!issue.pastCount && issue.count === issue.pastCount;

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

/** Keep the time series independent from the (intentionally short) evidence history. */
export const HEALING_SLOT_MS = 5_000;
export const HEALING_SLOTS = 720;
export const DAY_SLOT_MS = 60_000;
export const DAY_MINUTES = 1440;
export const TREND_BINS = 60;
export const DAY_TREND_MS = DAY_MINUTES * DAY_SLOT_MS / TREND_BINS;
export const dayCutoff = (at: number) => (Math.floor(at / DAY_SLOT_MS) + 1 - DAY_MINUTES) * DAY_SLOT_MS;
export const HEALING_LIVE_LIMIT = 256;
export const healingCutoff = (at: number) =>
  (Math.floor(at / HEALING_SLOT_MS) + 1 - HEALING_SLOTS) * HEALING_SLOT_MS;
/** Half an hour in the queue offsets one priority level. Retries keep their age. */
export const healingRank = (queuedAt: number, priority: HealingPriority) => queuedAt + priority * 30 * 60_000;
export type HealingSlot = [start: number, events: number];
export interface HealingLiveIssue extends HealingIssueSummary {
  activity: HealingSlot[];
  /** The server folds minute counters into the same 60 intervals shown in the trend. */
  dayActivity?: HealingSlot[];
  dayIncompleteBefore?: number;
  /** Older records may have lost evidence before the first counter was recorded. */
  incompleteBefore?: number;
  startedAt?: number;
  endedAt?: number;
  diagnosedAt?: number;
}

export interface HealingCoverage {
  checkedAt: number;
  projects: number;
  branches: number;
  jobs: number;
  tasks: { name: string; status: 'waiting' | 'running' | 'success' | 'attention' | 'failed'; finishedAt?: number }[];
  incidents: 'available' | 'limited' | 'disabled' | 'failed';
  /** A project's retained deployment ledger already filled up during this window. */
  deploymentLimit?: number;
  stale?: boolean;
}

export interface HealingLive {
  preview?: true;
  asOf: number;
  issues: HealingLiveIssue[];
  truncated: boolean;
  collector: HealingOverview['collector'];
  coverage?: HealingCoverage;
}

/** The diagnostic agent receives only a frozen evidence snapshot, never a StateService or shell. */
export type HealingTask = Readonly<Pick<HealingIssueSummary,
  'id' | 'source' | 'projectId' | 'branchId' | 'operation' | 'code' | 'priority' | 'count' |
  'firstSeenAt' | 'lastSeenAt' | 'lastSuccessAt'> & {
    attemptId: string;
    mode: 'diagnose-only';
    related?: Readonly<{ branches: number; occurrences: number }>;
    evidence: readonly Readonly<HealingEvidence>[];
  }>;
