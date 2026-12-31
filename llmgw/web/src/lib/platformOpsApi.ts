// W4 专属前端 API 与纯函数工具集（独立于 api.ts，避免与并行分支冲突）。
// 复用 api.ts 已导出的会话令牌、滑动续期与 401 失效逻辑。
import {
  API_BASE,
  SESSION_EXPIRED_MESSAGE,
  applyRenewedToken,
  expireSession,
  getToken,
  isSessionExpired,
} from './api';
import type { ApiResponse } from './types';

async function opsRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    query?: Record<string, string | number | boolean | undefined | null>;
  } = {},
): Promise<ApiResponse<T>> {
  const method = options.method || 'GET';
  const parts: string[] = [];
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v === undefined || v === null || v === '') continue;
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
  }
  const qs = parts.length ? `?${parts.join('&')}` : '';
  const url = `${API_BASE}${path}${qs}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  if (token && isSessionExpired()) {
    expireSession('expired', token);
    return { success: false, data: null, error: { code: 'UNAUTHORIZED', message: SESSION_EXPIRED_MESSAGE } };
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    return {
      success: false,
      data: null,
      error: { code: 'NETWORK_ERROR', message: err instanceof Error ? err.message : '网络请求中断，请稍后重试' },
    };
  }

  applyRenewedToken(res, token);
  let payload: unknown = null;
  try {
    const text = await res.text();
    if (text) payload = JSON.parse(text);
  } catch {
    if (res.status !== 401) {
      return { success: false, data: null, error: { code: 'NETWORK_ERROR', message: '响应读取中断，请核对结果' } };
    }
  }

  const envelope = payload && typeof payload === 'object' && 'success' in (payload as Record<string, unknown>)
    ? (payload as ApiResponse<T>)
    : null;

  if (res.status === 401) {
    if (token) {
      expireSession('expired', token);
      return {
        success: false,
        data: null,
        error: { code: envelope?.error?.code || 'UNAUTHORIZED', message: envelope?.error?.message || SESSION_EXPIRED_MESSAGE },
      };
    }
    if (envelope) return envelope;
    return { success: false, data: null, error: { code: 'UNAUTHORIZED', message: '身份校验未通过，请重新登录' } };
  }

  if (envelope) return envelope;
  if (!res.ok) {
    return { success: false, data: null, error: { code: `HTTP_${res.status}`, message: `请求失败（${res.status}）` } };
  }
  return { success: true, data: payload as T, error: null };
}

// ───────────────────── #4 自动采集补价 & CDS 探测 ─────────────────────
export type CdsRuntimeItem = {
  id: string;
  implementationStatus?: string | null;
  selectable: boolean;
  reason?: string | null;
};

export type CollectorChannelStatus = {
  id: string;
  name: string;
  status: string;
  available: boolean;
  summary: string;
  detail?: string | null;
  entryCount?: number | null;
  updatedAt?: string | null;
};

export type PricingCollectorStatusResponse = {
  unpricedModelCount: number;
  cdsRuntime: {
    configured: boolean;
    host?: string | null;
    projectId?: string | null;
    reachable: boolean;
    providers: CdsRuntimeItem[];
    summary: string;
    integrationHint: string;
  };
  channels: CollectorChannelStatus[];
  coveredVendors: string[];
  checkedAt: string;
};

export type AutoPricingProposal = {
  modelId: string;
  modelName: string;
  displayName?: string | null;
  platformId?: string | null;
  platformName?: string | null;
  isMapModel: boolean;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  currency: string;
  source: string;
  sourceLabel: string;
  matchedKey: string;
  matchKind: 'exact' | 'alias' | 'family_prefix' | string;
  confidence: number;
  updatedAt: string;
};

export type AutoPricingUnmatched = {
  modelId: string;
  modelName: string;
  displayName?: string | null;
  platformId?: string | null;
  platformName?: string | null;
  reason: string;
};

export type AutoPricingCollectResponse = {
  scannedCount: number;
  matchedCount: number;
  unmatchedCount: number;
  channelUsed: string;
  openRouterStatus: string;
  openRouterCount: number;
  fallbackUsed: boolean;
  fallbackReason?: string | null;
  proposals: AutoPricingProposal[];
  unmatched: AutoPricingUnmatched[];
  collectedAt: string;
};

export type AutoPricingApplyResult = {
  updatedCount: number;
  skippedCount: number;
  updatedModelIds: string[];
  message: string;
};

export function getPricingCollectorStatus(): Promise<ApiResponse<PricingCollectorStatusResponse>> {
  return opsRequest('/models/pricing/collector-status');
}

export function runAutoPricingCollect(preferOffline = false): Promise<ApiResponse<AutoPricingCollectResponse>> {
  return opsRequest('/models/pricing/auto-collect', { method: 'POST', body: { preferOffline } });
}

export function applyAutoPricingProposals(
  items: Array<{
    modelId: string;
    modelName: string;
    platformId?: string | null;
    isMapModel?: boolean;
    inputPricePerMillion: number;
    outputPricePerMillion: number;
    currency: string;
    source: string;
    matchedKey: string;
  }>,
): Promise<ApiResponse<AutoPricingApplyResult>> {
  return opsRequest('/models/pricing/auto-apply', { method: 'POST', body: { items } });
}

// ───────────────────── #5 / #13 全量 MCP 操作台 ─────────────────────
export type McpRiskLevel = 'read' | 'safe_write' | 'high_risk';

export type McpToolMeta = {
  name: string;
  title: string;
  category: string;
  riskLevel: McpRiskLevel;
  description: string;
  inputSchema: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
  guideSteps: string[];
};

export type McpToolsResponse = {
  role: string;
  total: number;
  highRiskCount: number;
  tools: McpToolMeta[];
};

export type McpInterceptionPayload = {
  status: 'interception_required';
  riskLevel: 'high_risk';
  toolName: string;
  impactSummary: string;
  affectedTargets: string[];
  rollbackHint: string;
  confirmationToken: string;
  expiresAt: string;
};

export type McpExecutionResponse = {
  status: 'ok' | 'interception_required' | 'error';
  toolName: string;
  riskLevel: string;
  summary: string;
  data?: unknown;
  interception?: McpInterceptionPayload | null;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export function getMcpTools(): Promise<ApiResponse<McpToolsResponse>> {
  return opsRequest('/mcp/tools');
}

export function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  confirmationToken?: string,
): Promise<ApiResponse<McpExecutionResponse>> {
  return opsRequest('/mcp/execute', {
    method: 'POST',
    body: { toolName, arguments: args, confirmationToken },
  });
}

// ───────────────────── #13 平台 / 团队双层治理 ─────────────────────
export type ProviderQuotaSummary = {
  platformId: string;
  name: string;
  platformType: string;
  enabled: boolean;
  hasKey: boolean;
  modelCount: number;
  pocketGroupCount: number;
  totalPockets: number;
  healthyPockets: number;
  calls30d: number;
  failed30d: number;
  estimatedCostUsd30d: number;
};

export type PlatformServiceKeyPanorama = {
  id: string;
  name: string;
  keyPrefix: string;
  teamId?: string | null;
  teamName?: string | null;
  createdByUsername?: string | null;
  clientCode: string;
  environment: string;
  purpose: string;
  scopes: string[];
  appCallerCodes: string[];
  enabled: boolean;
  rotationState: string;
  rateLimitPerMinute?: number | null;
  monthlyBudgetUsd?: number | null;
  calls30d: number;
  failed30d: number;
  estimatedCostUsd30d: number;
  estimatedCostCny30d: number;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  createdAt?: string | null;
  riskFlags: string[];
};

export type PlatformGovernanceResponse = {
  tenantLimits: {
    monthlyBudgetUsd?: number | null;
    budgetReservationUsd?: number | null;
    rateLimitPerMinute?: number | null;
    spentUsd30d: number;
    spentCny30d: number;
    calls30d: number;
  };
  providerQuotas: ProviderQuotaSummary[];
  serviceKeys: PlatformServiceKeyPanorama[];
  totalKeys: number;
  activeKeys: number;
  highRiskKeys: number;
  generatedAt: string;
};

export type TeamGovernanceCard = {
  teamId: string;
  teamName: string;
  status: string;
  memberCount: number;
  keyCount: number;
  activeKeyCount: number;
  mcpKeyCount: number;
  monthlyBudgetUsd?: number | null;
  rateLimitPerMinute?: number | null;
  spentUsd30d: number;
  spentCny30d: number;
  calls30d: number;
  failed30d: number;
  utilizationPercent?: number | null;
  updatedAt?: string | null;
};

export type TeamKeyRequestItem = {
  id: string;
  teamId: string;
  teamName: string;
  requesterUsername: string;
  purpose: string;
  monthlyBudgetUsd?: number | null;
  rateLimitPerMinute: number;
  allowedModels: string[];
  allowTeamMcp: boolean;
  status: 'pending' | 'approved' | 'rejected' | string;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewNote?: string | null;
  issuedKeyId?: string | null;
  issuedKeyPrefix?: string | null;
  createdAt: string;
};

export type TeamGovernanceResponse = {
  teams: TeamGovernanceCard[];
  keyRequests: TeamKeyRequestItem[];
  pendingRequestCount: number;
  mcpEndpoint: {
    jsonRpcPath: string;
    transport: string;
    authHeader: string;
    requiredScope: string;
    supportedMethods: string[];
  };
  generatedAt: string;
};

export type ReviewTeamKeyResponse = {
  request: TeamKeyRequestItem;
  issuedKeyId?: string | null;
  issuedKeyPrefix?: string | null;
  issuedKeyPlaintext?: string | null;
  message: string;
};

export function getPlatformGovernance(): Promise<ApiResponse<PlatformGovernanceResponse>> {
  return opsRequest('/governance/platform');
}

export function getTeamGovernance(): Promise<ApiResponse<TeamGovernanceResponse>> {
  return opsRequest('/governance/teams');
}

export function createTeamKeyRequest(body: {
  teamId: string;
  purpose: string;
  monthlyBudgetUsd?: number | null;
  rateLimitPerMinute?: number;
  allowedModels?: string[];
  allowTeamMcp: boolean;
}): Promise<ApiResponse<TeamKeyRequestItem>> {
  return opsRequest('/governance/team-key-requests', { method: 'POST', body });
}

export function reviewTeamKeyRequest(
  id: string,
  body: { decision: 'approve' | 'reject'; note?: string; rateLimitPerMinute?: number; expiresInDays?: number },
): Promise<ApiResponse<ReviewTeamKeyResponse>> {
  return opsRequest(`/governance/team-key-requests/${encodeURIComponent(id)}/review`, { method: 'POST', body });
}

export function updateTeamBudget(
  teamId: string,
  body: { monthlyBudgetUsd?: number | null; rateLimitPerMinute?: number | null; notes?: string },
): Promise<ApiResponse<{ teamId: string; monthlyBudgetUsd?: number | null; rateLimitPerMinute?: number | null; updatedAt: string }>> {
  return opsRequest(`/governance/teams/${encodeURIComponent(teamId)}/budget`, { method: 'PATCH', body });
}

// ───────────────────── #14 不可篡改审计链与全链路轨迹 ─────────────────────
export type AuditTamperDetail = {
  id: string;
  sequence?: number | null;
  reason: string;
};

export type AuditChainIntegrityResponse = {
  verified: boolean;
  checkedCount: number;
  chainedCount: number;
  legacyUnchainedCount: number;
  pendingCount: number;
  tamperedIds: string[];
  tamperedDetails: AuditTamperDetail[];
  latestSequence: number;
  latestHash: string;
  verifiedAt: string;
};

export type AuditChainIndexItem = {
  id: string;
  chainStatus: 'sealed' | 'legacy' | 'pending' | 'tampered' | string;
  chainVersion?: string | null;
  chainSequence?: number | null;
  prevEntryHash?: string | null;
  payloadDigest?: string | null;
  entryHash?: string | null;
  chainOccurredAt?: string | null;
  verified?: boolean | null;
  verificationNote?: string | null;
};

export type AuditActorOption = {
  actor: string;
  displayName?: string | null;
  role?: string | null;
  lastActiveAt?: string | null;
  sources: string[];
};

export type UserTimelineItem = {
  id: string;
  category: 'auth' | 'config' | 'key' | 'mcp' | 'traffic' | string;
  source: string;
  timestamp: string;
  title: string;
  action?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  targetName?: string | null;
  success: boolean;
  reason?: string | null;
  remoteIp?: string | null;
  userAgent?: string | null;
  changesJson: string;
  chainStatus?: string | null;
  chainVersion?: string | null;
  chainSequence?: number | null;
  prevEntryHash?: string | null;
  payloadDigest?: string | null;
  entryHash?: string | null;
  chainVerified?: boolean | null;
  requestCount?: number | null;
  failedCount?: number | null;
  totalTokens?: number | null;
  estimatedCostUsd?: number | null;
  estimatedCostCny?: number | null;
  representativeRequestId?: string | null;
  appCallerCode?: string | null;
  model?: string | null;
  platformName?: string | null;
};

export type UserTimelineResponse = {
  actor: string;
  from: string;
  to: string;
  category: string;
  summary: {
    totalEvents: number;
    authCount: number;
    configCount: number;
    keyCount: number;
    mcpCount: number;
    trafficBuckets: number;
    trafficRequests: number;
    trafficFailed: number;
    trafficCostUsd: number;
    trafficCostCny: number;
  };
  items: UserTimelineItem[];
};

export function getAuditIntegrity(limit = 500): Promise<ApiResponse<AuditChainIntegrityResponse>> {
  return opsRequest('/audits/integrity', { query: { limit } });
}

export function getAuditChainIndex(ids: string[]): Promise<ApiResponse<AuditChainIndexItem[]>> {
  return opsRequest('/audits/chain-index', { query: { ids: ids.join(',') } });
}

export function getAuditActors(): Promise<ApiResponse<AuditActorOption[]>> {
  return opsRequest('/audits/actors');
}

export function getUserAuditTimeline(params: {
  actor?: string;
  from?: string;
  to?: string;
  category?: string;
}): Promise<ApiResponse<UserTimelineResponse>> {
  return opsRequest('/audits/user-timeline', { query: params });
}

// ───────────────────── 纯函数助手（供单测与 UI 复用）─────────────────────
export function formatHashShort(hash?: string | null): string {
  if (!hash) return '—';
  if (hash.length <= 12) return hash;
  return `${hash.slice(0, 6)}…${hash.slice(-4)}`;
}

export type McpMatchedPlan = {
  toolName: string;
  title: string;
  reason: string;
  args: Record<string, unknown>;
};

export function matchMcpIntent(query: string, availableTools: McpToolMeta[]): McpMatchedPlan[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const has = (name: string) => availableTools.find((t) => t.name === name);
  const plans: McpMatchedPlan[] = [];
  const push = (toolName: string, reason: string, args: Record<string, unknown> = {}) => {
    const meta = has(toolName);
    if (!meta || plans.some((p) => p.toolName === toolName)) return;
    plans.push({ toolName, title: meta.title, reason, args });
  };

  if (/费用|成本|花钱|突增|账单|预算|贵|超支|cost|spend/.test(q)) {
    push('gw_get_overview', '查看近期分币种费用与未定价调用总量', { range: /30|月/.test(q) ? '30d' : '24h' });
    push('gw_get_platform_governance', '定位高消费密钥与超预算项', {});
    push('gw_query_logs', '检索近期高耗时或异常消耗请求', { hours: 24, limit: 20 });
  }
  if (/补价|定价|价格|未定价|缺价|price|pricing|采集/.test(q)) {
    push('gw_collect_missing_pricing', '自动扫描未定价模型并生成含币种/来源的补价提案', { preferOffline: false });
  }
  if (/防中断|备用|容灾|单点|健康|演练|failover/.test(q)) {
    push('gw_check_failover_readiness', '检查公开模型是否存在单线路或未绑定风险', { onlyRisky: false });
    push('gw_list_platforms', '核对上游供应方启停与密钥就绪状态', { enabledOnly: false });
  }
  if (/审计|轨迹|谁改|谁动|成员|行为|篡改|哈希|audit|timeline/.test(q)) {
    if (/篡改|哈希|完整|校验|链/.test(q)) {
      push('gw_verify_audit_chain', '实时重算 SHA-256 哈希链验证账本完整性', { limit: 500 });
    }
    push('gw_query_user_audit_timeline', '聚合该成员的登录、配置、密钥、MCP 与 API 调用轨迹', { hours: 168, category: 'all' });
  }
  if (/撤销|停用|禁用|吊销|风险密钥|revoke/.test(q)) {
    push('gw_list_service_keys', '先核对目标密钥前缀、归属团队与状态', { onlyEnabled: true });
    push('gw_revoke_service_key', '高危操作：经二次确认卡后安全撤销目标密钥', { keyId: '', reason: '安全排查撤销' });
  } else if (/签发|创建密钥|新建密钥|发key|申请密钥|create.*key/.test(q)) {
    push('gw_get_team_governance', '查看团队 ID 与当前密钥配额', {});
    push('gw_create_service_key', '签发带限额的非通配团队密钥', { name: 'team-agent-key', teamId: '', rateLimitPerMinute: 60, allowMcp: true });
  }
  if (/切换默认|默认模型|switch.*default/.test(q)) {
    push('gw_list_logical_models', '先核对可选公开模型 ID 与线路数量', {});
    push('gw_switch_default_model', '高危操作：经二次确认卡后切换类型默认模型', { modelType: 'chat', targetLogicalModelId: '' });
  }
  if (/日志|报错|失败|错误|401|403|429|500|排障|error|log/.test(q)) {
    push('gw_query_logs', '检索最近失败的请求日志定位根因', { status: 'failed', hours: 24, limit: 20 });
  }
  if (plans.length === 0) {
    push('gw_get_overview', '默认先查看网关总览指标', { range: '24h' });
    push('gw_list_models', '列出模型清单辅助定位', { limit: 20 });
  }
  return plans.slice(0, 4);
}
