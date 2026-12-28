/** Bounded, account-free read models. Times are epoch milliseconds. */
export const opsPeriods = {
  '1h': { label: '1 小时', minutes: 60, bucket: 1 },
  '24h': { label: '24 小时', minutes: 1440, bucket: 10 },
  '7d': { label: '7 天', minutes: 10080, bucket: 60 },
  '30d': { label: '30 天', minutes: 43200, bucket: 240 },
} as const;
export type OpsPeriod = keyof typeof opsPeriods;
export type OpsKind = 'build' | 'deploy' | 'release' | 'update';
export interface OpsEvent {
  id: string;
  kind: OpsKind;
  at: number;
  end?: number;
  status: 'ok' | 'failed' | 'active' | 'cancelled' | 'rollback' | 'unknown';
  sha?: string;
  from?: string;
  project?: string;
  /** Only set when a confirmed change can be used as a comparison boundary. */
  effective?: number;
  note?: string;
}
/** Supplementary counters have no synthetic zero before collection starts.
 * Each window keeps the worst sampled value, except for available bytes (minimum).
 * Rates are interval deltas, never lifetime counters. */
export const signalKeys = [
  'cpuPressure','ioPressure','memoryPressure','freeRam','swapUsed','diskUsed','diskFree',
  'readRate','writeRate','rxRate','txRate','rss','heap','buffers','backupTransfers','processCpu',
  'requests','streams','requestRate','serverErrors','aborts',
] as const;
export type SignalKey = typeof signalKeys[number];
export type OpsSignals = Partial<Record<SignalKey,number|null>>;
export const minSignals: ReadonlySet<SignalKey> = new Set(['freeRam','diskFree']);
/** One source sample, never combine the maxima of different samples into a diagnosis. */
export interface ServiceLoad {
  project: string;
  branchId: string;
  service: string;
  cpuPercent: number;
  memUsedMB: number;
}
export interface LoadContext {
  at: number;
  spanMs: number;
  actions: Array<{ name: string; busyMs: number; active: number; completed: number; failed: number; aborted: number }>;
  containers?: { at: number; cpu: ServiceLoad; memory: ServiceLoad };
}
export interface OpsPoint extends OpsSignals {
  context?: LoadContext;
  at: number;
  load: number;
  cpu: number | null;
  memory: number;
  lag: number | null;
  running: number;
  queued: number;
}
export interface OpsBucket extends OpsPoint {
  count: number;
  peak: number;
}
export interface OpsTrend {
  from: number; to: number; bucketMs: number;
  persistence: 'stored' | 'local' | 'unavailable';
  points: OpsBucket[];
  latest?: OpsPoint;
}
export interface OpsEvents {
  from: number; to: number;
  persisted: boolean;
  truncated: boolean;
  events: OpsEvent[];
}
export const pageLabels = {
  projects: '项目列表', branches: '分支列表', 'branch-detail': '分支详情', design: '设计', 'system-logs': '系统日志',
} as const;
export type OpsRoute = keyof typeof pageLabels;
export interface OpsVisit {
  at: number; sha: string; route: OpsRoute;
  origin: 'navigation' | 'route' | 'action';
  phase: 'ready' | 'error' | 'abandoned';
  ms: number;
}
export interface OpsVisits {
  from: number; to: number; truncated: boolean; excluded: number;
  rows: OpsVisit[];
}
