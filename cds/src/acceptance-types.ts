/** 结构化验收合同；业务结论与线上报告交付验证分开记录。 */
export type AcceptanceEnvironment = 'production' | 'cds';
export type AcceptanceResultStatus = 'pass' | 'fail' | 'blocked' | 'not-run' | 'judging' | 'returned';

export type AcceptanceQuestionStandard = { min?: number; max?: number; maxDifferentPercent?: number };
export type AcceptanceComparison = 'design' | 'last' | 'production';
export interface AcceptanceJudgeType {
  id: string;
  name: string;
  skill: string;
  evidence: 'equal' | 'number' | 'review';
  description: string;
  owner: string;
  version: number;
}
export interface AcceptanceAssertion {
  id: string;
  description: string;
  type?: string;
  scoring?: AcceptanceJudgeType['evidence'];
  expected?: string | number;
  standard?: AcceptanceQuestionStandard;
}

export interface AcceptanceCase {
  caseId: string;
  title: string;
  module: string;
  criticality: 'core' | 'standard';
  environments: AcceptanceEnvironment[];
  breadcrumb: string[];
  entryPath: string;
  preconditions: string[];
  inputs: Array<{ name: string; value: string }>;
  steps: Array<{ id: string; action: string; expected: string }>;
  assertions: AcceptanceAssertion[];
  evidenceRequired: boolean;
  cleanup: 'required' | 'none';
  cleanupInstructions: string;
  owner: string;
  wayId?: string;
  wayVersion?: number;
  designId?: string;
  version?: number;
  screenId?: string;
  slot?: string;
  ruleIds?: string[];
  coveredQuestionIds?: string[];
  versus?: AcceptanceComparison;
  wrongVersion?: number;
  programCase?: import('./shared/design-handoff.js').DesignHandoffCase;
  smokeEnvironment?: import('./shared/design-workspace.js').DesignSmokeEnvironment;
}

export interface AcceptanceTemplate {
  id: string;
  projectId: string;
  title: string;
  description: string;
  version: number;
  cases: AcceptanceCase[];
  createdAt: string;
  designWay?: import('./shared/design-questions.js').DesignQuestionWay;
  judgeTypes?: AcceptanceJudgeType[];
}

export interface AcceptanceEvidence {
  kind: 'image' | 'artifact' | 'trace';
  url?: string;
  caption: string;
  assertionId?: string;
  commit?: string;
  text?: string;
  value?: number;
  marks?: Array<{ x: number; y: number; w: number; h: number }>;
}

export interface AcceptanceSubmission {
  submissionId: string;
  status: AcceptanceResultStatus;
  actual: string;
  assertions: Array<{ id: string; passed?: boolean; actual: string }>;
  evidence: AcceptanceEvidence[];
  cleanup: { status: 'pass' | 'fail' | 'not-required'; details: string };
}

export interface AcceptanceAttempt extends AcceptanceSubmission {
  submittedAt: string;
  submittedBy?: string;
  submittedByLabel?: string;
  judgedBy?: string;
  judgedByLabel?: string;
  judgedAt?: string;
  judgeNote?: string;
  comparisonReview?: { capturedBy: string; kind?: 'visual' };
}

export interface AcceptanceCaseResult extends AcceptanceAttempt {
  caseId: string;
  attempts: AcceptanceAttempt[];
  flaky: boolean;
  events?: Array<{ type: 'return' | 'reask' | 'judge' | 'versus'; by: string; at: string; note: string; requestId?: string }>;
  from?: { version: number; taskId: string };
  versus?: AcceptanceComparison;
}

export interface AcceptanceSummary {
  planned: number;
  executed: number;
  pass: number;
  fail: number;
  blocked: number;
  notRun: number;
  flaky: number;
  judging?: number;
  returned?: number;
  /** 仅业务结论；不能据此声称报告已归档、verify-open 或允许发布。 */
  gate: 'pass' | 'fail';
}

export interface AcceptanceTask {
  id: string;
  projectId: string;
  templateId: string;
  templateVersion: number;
  title: string;
  environment: AcceptanceEnvironment;
  observedVersion?: string;
  designId?: string;
  version?: number;
  upgradeId?: string;
  commit?: string;
  scope?: 'all' | 'changed';
  startedBy?: string;
  startedByLabel?: string;
  ways?: import('./shared/design-questions.js').DesignQuestionWay[];
  carried?: Record<string, { version: number; taskId: string }>;
  carryFrom?: { taskId: string; runId: string; version: number; items: string[] };
  replay?: { id: string; startedAt: string; finishedAt?: string; requested: number; remaining?: number; problem?: string };
  templateSnapshot: AcceptanceTemplate;
  cases: AcceptanceCase[];
  results: Record<string, AcceptanceCaseResult>;
  status: 'pending' | 'running' | 'completed' | 'cancelled';
  lease?: { agentName: string; expiresAt: string; generation: number };
  summary: AcceptanceSummary;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  report?: { id: string; url: string; verification: 'pending' };
}

/** 持久层内部字段；任何 API/SSE 读取均不得暴露。 */
export interface StoredAcceptanceTask extends AcceptanceTask {
  leaseTokenHash?: string;
  leaseActorId?: string;
  leaseGeneration: number;
}

export interface DesignAcceptanceTaskInput {
  id: string;
  projectId: string;
  designId: string;
  version: number;
  upgradeId: string;
  commit: string;
  scope: 'all' | 'changed';
  cases: AcceptanceCase[];
  ways?: AcceptanceTask['ways'];
  carryFrom?: AcceptanceTask['carryFrom'];
  title: string;
  actorId: string;
  actorLabel?: string;
}

export interface DesignProgramAnswer {
  caseId: string;
  sourceId: string;
  assertions: AcceptanceSubmission['assertions'];
  evidence: AcceptanceEvidence[];
  from?: AcceptanceCaseResult['from'];
  versus?: AcceptanceComparison;
  comparisonReview?: AcceptanceAttempt['comparisonReview'];
}

export interface AcceptanceReportSource {
  title: string;
  format: 'md';
  content: string;
  sourceId: string;
  verdict: 'pass' | 'conditional' | 'fail';
  defectCounts: { p0: number; p1: number };
  evidence: AcceptanceEvidence[];
  verification: 'pending';
}
