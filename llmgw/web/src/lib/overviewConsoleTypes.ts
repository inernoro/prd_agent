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
  fromIso?: string;
  toIso?: string;
};

export type OverviewBucketCost = {
  currency: string;
  amount: number;
  pricedRequests: number;
};

export type OverviewBucketRankItem = {
  key: string;
  label: string;
  requests: number;
  failed: number;
  costUsd?: number | null;
  costCny?: number | null;
};

export type OverviewBucketStatusCode = {
  code: string;
  label: string;
  count: number;
};

export type OverviewBucketDetail = {
  from: string;
  to: string;
  totalRequests: number;
  succeededRequests: number;
  failedRequests: number;
  otherRequests: number;
  costs: OverviewBucketCost[];
  topCallers: OverviewBucketRankItem[];
  topModels: OverviewBucketRankItem[];
  failureReasons: OverviewBucketStatusCode[];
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
  callerCode?: string | null;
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
  code?: string | null;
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

export type OverviewAnomalyBanner = {
  clusterKey: string;
  callerCode: string;
  callerDisplayName: string;
  causeCode: string;
  shortLabel: string;
  ownerLabel: string;
  ownerTone: 'err' | 'warn' | 'neutral' | string;
  failureCount: number;
  windowMinutes: number;
  failureRatePercent: number;
  headline: string;
  detail: string;
  logsHref: string;
  actionLabel?: string | null;
  actionTo?: string | null;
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
  anomalyBanner?: OverviewAnomalyBanner | null;
};
