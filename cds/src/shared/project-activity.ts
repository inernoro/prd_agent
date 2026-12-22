/** Browser-safe project summaries. Never return raw jobs, release targets, probe URLs or report sharing data. */
export type ProjectArea = 'release-center' | 'task-schedule' | 'reports' | 'status' | 'improvements';
export interface ProjectActivity {
  projectId: string;
  monitors?: Array<{ id: string; name: string; status: string; availability24h: number | null; avgLatencyMs24h: number | null; degraded: boolean }> | null;
  targets?: Array<{ id: string; name: string; environment?: string; isEnabled: boolean }>;
  releases?: Array<{ id: string; targetId: string; status: string; commitSha: string; startedAt: string }>;
  jobs?: Array<{ id: string; name: string; enabled: boolean; nextRunAt?: string | null; lastRunStatus?: string }>;
  runs?: Array<{ id: string; jobId: string; status: string; queuedAt: string; durationMs?: number }>;
  reports?: Array<{ id: string; title: string; format: 'html' | 'md'; verdict?: string | null; branch?: string | null; updatedAt: string }>;
}
