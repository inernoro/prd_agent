/** Generated from one deployment's structured evidence, never from AI output or untrusted log text. */
export interface DeploymentPath {
  nodes: Array<{
    label: string;
    state: 'received' | 'observed' | 'blocked' | 'unknown' | 'not-started';
  }>;
  title: string;
  handler: string;
  evidence: string;
  impact: string;
  actions: string[];
  eventSeq?: number;
  service?: string;
  executor?: string;
}
