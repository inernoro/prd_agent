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
}
