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

/** This is a verification hold, not a failed migration or permission to replay it. */
export const sqlServerUpgradeReview = {
  code: 'sqlserver_upgrade_unknown',
  title: 'SQL Server 预览库升级结果待核实',
  finding: '本次部署未能确认原库升级的结果。迁移可能已经执行。',
  nextStep: '请先在原项目按部署提交只读核对原申请、备份、迁移历史、原样本和表授权。核实前请勿重新部署、重复申请或重放迁移。',
} as const;

/** Only explicitly recognized reasons are suitable for comparison between branches. */
const deploymentReasons = new Map<string, { title: string; finding: string; nextStep: string }>([
  [sqlServerUpgradeReview.code, sqlServerUpgradeReview],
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
export const stopRoute = '/branches/:id/stop';
export const queryRoute = '/branches/:id/resources/:resourceId/data/mongo/command';
/** Fixed instructions only. Neither request text nor a deployment log is a work order. */
export const investigations = {
  branch_stop_partial: {
    title: '部分服务停止未确认',
    finding: '本次停止已有部分结果，仍有服务或副本未确认。不能根据 503 判定整组都没停。',
    nextStep: '按本次操作逐项核对回执和之后的部署。保留未确认状态，不重放停止请求。',
  },
  'runtime.network.unconfirmed': {
    title: '旧服务主网络未确认',
    finding: '旧服务的主网络无法唯一确定，CDS 保留了原入口。',
    nextStep: '在隔离环境对照运行记录、容器归属和网络别名。归属不明时保留旧入口，禁止猜选网络。',
  },
  'cds.operation.busy': {
    title: '任务执行繁忙',
    finding: '执行请求因繁忙被拒绝。该信号不能证明数据库不可用或应用故障。',
    nextStep: '对照同项目受影响的查询和部署，核对拒绝阶段。不要重放命令、调整资源策略或提高并发。',
  },
} as const;
export const deploymentReason = (code: string) => code === 'runtime.network.unconfirmed' || code === 'cds.operation.busy'
  ? investigations[code] : deploymentReasons.get(code);
export type InvestigationCode = keyof typeof investigations;
export type ReviewProgress = 'diagnosing' | 'reproduced' | 'verifying' | 'verified' | 'submitting';
export interface HealingSubmission {
  sha: string;
  proof: { reproduction: string; fix: string; assertions: number };
}
export interface HealingProposal extends HealingSubmission { number: number }
export interface InvestigationStatus {
  stage: ReviewProgress | 'queued' | 'submitted' | 'needs-human';
  pr?: HealingProposal;
}

export interface HealingEvidence {
  at: number;
  requestId?: string;
  status?: number;
  runId?: string;
  commit?: string;
  stop?: { confirmed: number; unconfirmed: number };
  /** Aggregate from the separate investigation queue, never a copy of request details. */
  scope?: { occurrences: number; branches: number; deployments: number };
}

export interface HealingDiagnosis {
  finding: string;
  evidence: string;
  nextStep: string;
  /** A proposed area to investigate, never authorization to perform a change. */
  area: 'storage' | 'application' | 'infrastructure' | 'client' | 'unknown';
  proposal?: HealingProposal;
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
  progress?: ReviewProgress;
  submission?: HealingSubmission;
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
  investigation?: InvestigationStatus;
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
