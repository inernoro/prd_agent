/* 控制台 A3 概览页前后端契约（B8 / F12）。
 * 与 GET /gw/overview/console?range=24h|7d|30d 对齐。 */

export type OverviewConsoleRange = '24h' | '7d' | '30d';

export type OverviewKpiItem = {
  key: 'req' | 'succ' | 'p95' | 'ids' | 'tok' | 'cost' | string;
  label: string;
  value: string;
  unit?: string | null;
  delta: string;
  tone?: 'ok' | 'err' | 'warn' | null;
  series: number[];
};

export type OverviewTrafficBucket = {
  label: string;
  ok: number;
  err: number;
};

export type OverviewTodoItem = {
  tone: 'err' | 'warn';
  title: string;
  desc: string;
  when: string;
  to: string;
};

export type OverviewRecentItem = {
  id: string;
  requestId: string;
  startedAt: string;
  time: string;
  caller: string;
  model: string;
  ok: boolean;
  result: string;
  ms: string;
  cost: string;
};

export type OverviewDistDimension = 'caller' | 'model' | 'identity' | 'key';

export type OverviewDistItem = {
  name: string;
  pct: number;
};

export type OverviewDistribution = Record<OverviewDistDimension, OverviewDistItem[]>;

export type OverviewTrustSummary = {
  priced: number;
  unpriced: number;
  unreconciled: number;
};

export type OverviewUpstreamHealth = {
  id: string;
  name: string;
  ok: boolean;
};

export type OverviewHealthSummary = {
  statusText: string;
  ok: boolean;
  latencyMs: number;
  version: string;
  upstreams: OverviewUpstreamHealth[];
};

export type OverviewConsoleResponse = {
  range: OverviewConsoleRange;
  tenantName: string;
  from: string;
  to: string;
  axisLabels: string[];
  canReadRecentRequests: boolean;
  kpis: OverviewKpiItem[];
  traffic: OverviewTrafficBucket[];
  todos: OverviewTodoItem[];
  recent: OverviewRecentItem[];
  distribution: OverviewDistribution;
  trust: OverviewTrustSummary;
  health: OverviewHealthSummary;
};
