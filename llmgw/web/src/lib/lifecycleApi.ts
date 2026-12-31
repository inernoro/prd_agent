import { API_BASE, applyRenewedToken, expireSession, getToken, SESSION_EXPIRED_MESSAGE } from './api';
import type { ApiResponse } from './types';

export type LifecycleEntityType =
  | 'logical_model'
  | 'offering'
  | 'model'
  | 'platform'
  | 'exchange'
  | 'service_key'
  | 'team';

export interface DeletePreviewBlocker {
  code: string;
  category: string;
  title: string;
  count: number;
  items: string[];
  autoDetachable: boolean;
  requiresReplacement: boolean;
  hardBlocked: boolean;
}

export interface DeleteReplacementCandidate {
  id: string;
  publicId: string;
  name: string;
  modelType: string;
  catalogTier: string;
}

export interface DeletePreviewResult {
  entityType: LifecycleEntityType;
  id: string;
  name: string;
  subtitle: string;
  modelType?: string | null;
  canDirectDelete: boolean;
  canOneClickUnbind: boolean;
  hardBlocked: boolean;
  blockers: DeletePreviewBlocker[];
  replacementCandidates: DeleteReplacementCandidate[];
}

export interface UnbindAndDeleteRequest {
  entityType: LifecycleEntityType;
  id: string;
  replacementLogicalModelId?: string | null;
  detachAll?: boolean;
  forceDisable?: boolean;
}

export interface UnbindAndDeleteResult {
  deleted: boolean;
  entityType: LifecycleEntityType;
  id: string;
  replacementLogicalModelId?: string | null;
  detachedSummary: string[];
}

export type CleanupDisabledScope = 'offerings' | 'models' | 'all';

export interface DisabledOfferingCandidate {
  offeringId: string;
  logicalModelId: string;
  logicalModelName: string;
  logicalModelPublicId: string;
  targetKind: string;
  targetId: string;
  targetName: string;
  providerName?: string | null;
  upstreamModelId?: string | null;
  hasUsableAlternative: boolean;
  hasInFlightJobs: boolean;
  safe: boolean;
  reason: string;
}

export interface DisabledModelCandidate {
  modelId: string;
  name: string;
  modelName: string;
  platformId?: string | null;
  platformName?: string | null;
  offeringCount: number;
  poolCount: number;
  unreferenced: boolean;
  hasInFlightJobs: boolean;
  safe: boolean;
  reason: string;
}

export interface CleanupDisabledPreview {
  scope: CleanupDisabledScope;
  offerings: DisabledOfferingCandidate[];
  models: DisabledModelCandidate[];
  summary: {
    totalDisabledOfferings: number;
    safeOfferingCount: number;
    totalDisabledModels: number;
    unreferencedModelCount: number;
    safeModelCount: number;
  };
}

export interface CleanupDisabledRequest {
  scope?: CleanupDisabledScope;
  offeringIds?: string[];
  modelIds?: string[];
  includeAllDisabled?: boolean;
  unbindReferencedModels?: boolean;
}

export interface CleanupDisabledResult {
  deletedOfferings: number;
  deletedModels: number;
  detachedOfferings: number;
  detachedPoolRefs: number;
  skipped: string[];
  message: string;
}

export interface PinnedSyncCandidate {
  key: string;
  platformId: string;
  platformName: string;
  modelId: string;
  physicalModelDocId?: string | null;
  suggestedPublicId: string;
  displayName: string;
  modelType: string;
  capabilities: string[];
  isFlagship: boolean;
  recommendedRank: number;
  reason: string;
  hasPricing: boolean;
  inputPricePerMillion?: number | null;
  outputPricePerMillion?: number | null;
  publishedAtEpoch?: number | null;
  source: string;
}

export interface PinnedSyncPreview {
  autoSyncEnabled: boolean;
  intervalHours: number;
  lastScanAt?: string | null;
  lastSuccessAt?: string | null;
  lastApplyAt?: string | null;
  totalCandidates: number;
  flagshipCount: number;
  scannedPlatforms: number;
  warnings: string[];
  candidates: PinnedSyncCandidate[];
}

export interface PinnedSyncApplyRequest {
  keys?: string[];
  syncAll?: boolean;
  syncAllFlagship?: boolean;
}

export interface PinnedSyncApplyResult {
  createdLogicalModels: number;
  createdPhysicalModels: number;
  createdOfferings: number;
  skippedExisting: number;
  syncedPublicIds: string[];
  errors: string[];
  message: string;
}

async function lifecycleRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined | null> } = {},
): Promise<ApiResponse<T>> {
  const method = options.method ?? 'GET';
  const queryParts: string[] = [];
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v === undefined || v === null || v === '') continue;
      queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
  }
  const url = `${API_BASE}${path}${queryParts.length ? `?${queryParts.join('&')}` : ''}`;
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    return {
      success: false,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '网络连接中断，请稍后重试' },
    };
  }

  applyRenewedToken(res, token);

  let json: ApiResponse<T> | null = null;
  try {
    json = (await res.json()) as ApiResponse<T>;
  } catch {
    json = null;
  }

  if (res.status === 401) {
    const code = json && !json.success ? json.error?.code : undefined;
    expireSession(code === 'TENANT_SESSION_INVALID' || code === 'TENANT_ACCESS_DENIED' ? 'revoked' : 'expired', token);
    return {
      success: false,
      data: null,
      error: { code: code || 'UNAUTHORIZED', message: (json && !json.success ? json.error?.message : '') || SESSION_EXPIRED_MESSAGE },
    };
  }

  if (json && typeof json === 'object' && 'success' in json) {
    return json;
  }

  return {
    success: false,
    data: null,
    error: { code: `HTTP_${res.status}`, message: `请求失败（HTTP ${res.status}）` },
  };
}

export function previewDelete(entityType: LifecycleEntityType, id: string) {
  return lifecycleRequest<DeletePreviewResult>('/lifecycle/delete-preview', {
    query: { entityType, id },
  });
}

export function unbindAndDelete(body: UnbindAndDeleteRequest) {
  return lifecycleRequest<UnbindAndDeleteResult>('/lifecycle/unbind-and-delete', {
    method: 'POST',
    body,
  });
}

export function previewCleanupDisabled(scope: CleanupDisabledScope = 'all') {
  return lifecycleRequest<CleanupDisabledPreview>('/lifecycle/cleanup-disabled/preview', {
    query: { scope },
  });
}

export function applyCleanupDisabled(body: CleanupDisabledRequest) {
  return lifecycleRequest<CleanupDisabledResult>('/lifecycle/cleanup-disabled', {
    method: 'POST',
    body,
  });
}

export function previewPinnedModelSync(refresh = false) {
  return lifecycleRequest<PinnedSyncPreview>('/logical-models/pinned-sync/preview', {
    query: refresh ? { refresh: 'true' } : undefined,
  });
}

export function applyPinnedModelSync(body: PinnedSyncApplyRequest) {
  return lifecycleRequest<PinnedSyncApplyResult>('/logical-models/pinned-sync/apply', {
    method: 'POST',
    body,
  });
}

/** 线路徽章语义色唯一真源：主=绿(is-ok)，备/轮换=紫蓝(is-acc)，已停用=弱灰(is-muted)，熔断/异常=红(is-err)，兜底=琥珀(is-warn)。 */
export function resolveRouteBadgeClass(
  health: 'live' | 'standby' | 'disabled' | 'blocked' | 'down',
  isZeroStandby = false,
): string {
  if (health === 'disabled') return 'a3-tag is-muted';
  if (health === 'down' || health === 'blocked') return 'a3-tag is-err';
  if (isZeroStandby) return 'a3-tag is-warn';
  if (health === 'live') return 'a3-tag is-ok';
  return 'a3-tag is-acc';
}

export function formatRelativeTimeZh(iso?: string | null): string {
  if (!iso) return '尚未巡检';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '尚未巡检';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}
