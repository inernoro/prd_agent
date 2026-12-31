// 独立 API 客户端：JWT 存 localStorage（超长登录期诉求：关浏览器再打开仍保持登录；
// 撤销由服务端每请求校验 SecurityVersion / 成员版本兜底，详见 sessionStore 注释）。
// 服务端滑动续期会通过 X-Gw-Token 响应头换发新 token，本文件在每次响应里自动接住。
// base 优先走 import.meta.env.VITE_LLMGW_API_BASE；未配置时按运行路径选择 /gw 或 /llmgw/gw。
//
// 后端端点约定（后端另做，stub 即可）：
//   POST  {BASE}/auth/login        body { username, password } → { success, data: { token, ... } }
//   GET   {BASE}/logs              query 见 LogsListParams       → { success, data: LogsListData }
//   GET   {BASE}/logs/meta                                       → { success, data: LogsMeta }
//   GET   {BASE}/logs/timeseries   query { from, to, model?, status? } → { success, data: TimeseriesData }
//   GET   {BASE}/logs/sessions     query { from, to, page, pageSize }  → { success, data: SessionsData }
//   GET   {BASE}/logs/:id                                        → { success, data: LlmLogDetail }
//
// 列表数据形状与 /gw 控制台 API 对齐；密钥字段只返回 hasKey，不返回明文或密文。

import type {
  AccountProfile,
  ConsumptionAlertFeed,
  RateRelief,
  ConsumptionAlertAction,
  ApiResponse,
  SystemGatewaySettings,
  SystemGatewayTestResult,
  UpdateSystemSettingsRequest,
  UpdateSystemSettingsResult,
  ChangePasswordRequest,
  ChangePasswordResult,
  LoginRequest,
  LoginResult,
  MapSsoRequest,
  LogsListData,
  LogsListParams,
  LogsMeta,
  LogsSummaryData,
  TenantOverviewData,
  SpendOverview,
  SpendAlert,
  ProtocolCoverageData,
  TimeseriesData,
  SessionsData,
  LlmLogDetail,
  LogTraceData,
  PoolsData,
  PlatformsData,
  ModelsData,
  CallTraceData,
  LogicalModelsData,
  LogicalModelUsageData,
  LogicalModelItem,
  ModelOfferingItem,
  CreateLogicalModelRequest,
  UpdateLogicalModelRequest,
  CreateModelOfferingRequest,
  UpdateModelOfferingRequest,
  GatewayAppCallersData,
  GatewayAppCaller,
  CreateGatewayAppCallerRequest,
  UpdateGatewayAppCallerRequest,
  BulkUpdateGatewayAppCallersRequest,
  BulkUpdateGatewayAppCallersResult,
  OperationAuditsData,
  PlatformItem,
  PlatformDeleteBlockers,
  ModelDeleteBlockers,
  ExchangeDeleteBlockers,
  LogicalModelDeleteResult,
  AppCallerDeleteResult,
  UpdatePlatformRequest,
  ModelItem,
  CreatePlatformRequest,
  CreateModelRequest,
  CreateModelResult,
  UpdateModelImageSizeControlRequest,
  UpdateModelRequest,
  ModelPoolUsageData,
  ParameterCapabilitiesMetaData,
  ExchangesData,
  ExchangeItem,
  ExchangeMetaData,
  ImageLayeringCapabilityStatus,
  CreateExchangeRequest,
  UpdateExchangeRequest,
  KeyHealthData,
  BulkRotateApiKeysRequest,
  BulkRotateApiKeysResult,
  BulkUpdateModelCapabilitiesRequest,
  BulkUpdateModelCapabilitiesResult,
  ConfigAuthorityReportData,
  BulkClaimConfigAuthorityRequest,
  BulkClaimConfigAuthorityResult,
  ServiceKeyItem,
  CreateServiceKeyRequest,
  CreatedServiceKey,
  CostReconciliationSummary,
  CostReconciliationImportRequest,
  CostReconciliationItem,
  TenantGovernanceData,
  UpdateTenantGovernanceRequest,
  LegacyKeyCutoverData,
  OrganizationData,
  CreatedTenant,
  CreatedTeam,
  TeamDeleteBlockers,
  TenantDeleteBlockers,
  TeamUpdateResult,
  CreateMemberRequest,
  CreatedMember,
  UpdateMemberRequest,
  PromptPolicyData,
  PromptPolicyDraft,
  PromptPolicyPreview,
  PromptPolicyVersion,
  AvailableTenant,
  ProviderPresetsData,
  PlatformTestResult,
  UpstreamModelsData,
  CatalogEntriesData,
  CatalogEntryItem,
  UpsertCatalogEntryRequest,
  ImportUpstreamModelEntry,
  ImportUpstreamModelsResult,
  ImageGenConfigsData,
  ImageGenConfigItem,
  UpsertImageGenConfigRequest,
} from './types';
import { getDefaultApiBase } from './runtimeBase';
import { setPlatformMapHome } from './mapNavigation';

const TOKEN_KEY = 'llmgw.token';
const USER_KEY = 'llmgw.user';
const TENANT_KEY = 'llmgw.tenant';
// 首登强制改密标记。
const MCP_KEY = 'llmgw.mustChangePwd';
// 会话到期时间（后端签发的 expiresAt），用于主动过期而不是干等下一次 401。
const EXPIRES_KEY = 'llmgw.expiresAt';
const MAP_NATURAL_EXPIRY_KEY = 'llmgw.mapNaturalExpiry';
const SESSION_KEYS = [TOKEN_KEY, USER_KEY, TENANT_KEY, MCP_KEY, EXPIRES_KEY];
// 滑动续期：服务端在会话被自动延长时用这两个响应头下发新 token 与新的到期时间
// （见 GwSessionHeaders）。到期时间必须跟着换，否则主动过期定时器会按旧时间把人踢下线。
const RENEWED_TOKEN_HEADER = 'X-Gw-Token';
const RENEWED_EXPIRES_HEADER = 'X-Gw-Token-Expires-At';
const mapSsoExchanges = new Map<string, Promise<ApiResponse<LoginResult>>>();

// 匿名端点：这些接口本来就允许未登录调用，它们返回 401 表示「这次凭据不对」，
// 不代表「当前会话过期」，不得据此清会话或把用户踢去登录页。
const ANONYMOUS_PATHS = ['/auth/login', '/auth/map-sso', '/healthz'];

export const SESSION_EXPIRED_MESSAGE = '登录已失效，请重新登录';

/**
 * 会话失效原因：
 *  - expired：token 过期或被服务端拒绝；
 *  - revoked：服务端返回 TENANT_SESSION_INVALID，即成员关系/角色被改动或管理员强制重新登录。
 */
export type SessionExpiredReason = 'expired' | 'revoked';

/** 服务端「会话被作废」的错误码（console-api 租户门返回，见 Program.cs 的 TenantAccess 中间件）。 */
const REVOKED_ERROR_CODES = new Set(['TENANT_SESSION_INVALID', 'TENANT_ACCESS_DENIED']);

/** 失效事件带上「失效的是哪个 token」，跨标签页广播时用来区分自己是不是同一个会话。 */
export type SessionExpiredEvent = { reason: SessionExpiredReason; token: string | null };

type SessionExpiredListener = (event: SessionExpiredEvent) => void;

type SessionRenewedListener = () => void;

const sessionRenewedListeners = new Set<SessionRenewedListener>();

/**
 * 订阅「会话被服务端滑动续期」事件。AuthProvider 借此按新的到期时间重排主动过期定时器，
 * 否则定时器还按签发时的旧时间点排着，续期等于白续。
 */
export function onSessionRenewed(listener: SessionRenewedListener): () => void {
  sessionRenewedListeners.add(listener);
  return () => {
    sessionRenewedListeners.delete(listener);
  };
}

const sessionExpiredListeners = new Set<SessionExpiredListener>();
/** 同一次失效只广播一次，避免并发请求同时 401 时把订阅者刷屏。 */
let sessionExpiredNotified = false;

/**
 * 订阅「会话已失效」事件。AuthProvider 借此把 authed 翻成 false，
 * 路由守卫随即把用户送回登录页——不再停留在「登录已失效，请重新登录」的死页面上。
 */
export function onSessionExpired(listener: SessionExpiredListener): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

/**
 * 清会话并广播失效事件（幂等：会话已空时不重复广播）。
 *
 * failedToken：本次失败请求当时用的 token。若它与当前 token 不一致，说明会话已经轮换过
 * （典型场景：改密换发新 token，而用旧 token 发出的并发请求此刻才回来报 401），
 * 这种迟到的 401 不能拿来作废已经生效的新会话。
 */
export function expireSession(reason: SessionExpiredReason = 'expired', failedToken?: string | null) {
  const token = getToken();
  // 显式传了「本次失败请求用的 token」就必须与当前会话严格一致才作废。
  // 注意 failedToken 为 null（请求发出时本标签页还没登录）同样算不一致：
  // 会话现在共享 localStorage，别的标签页刚登录成功的会话不能被这条 401 清掉。
  if (failedToken !== undefined && token !== failedToken) return;
  // 仅当本地记录的 expiresAt 确实已到期时才视为自然过期；若到期前收到服务端 401（如管理员 ForceExpire 提升 TokenVersion），
  // 属于主动撤销，不得写入自动续签标记，避免强制下线被无感重登绕过。
  const wasMapNaturalExpiry = reason === 'expired' && !!token && isSessionExpired() && getStoredUser()?.identityProvider === 'map';
  clearSession();
  if (wasMapNaturalExpiry) {
    try { sessionStore.setItem(MAP_NATURAL_EXPIRY_KEY, '1'); } catch { /* 存储不可用时忽略 */ }
  }
  if (!token || sessionExpiredNotified) return;
  sessionExpiredNotified = true;
  for (const listener of [...sessionExpiredListeners]) listener({ reason, token });
}

/**
 * 接管「别的标签页刚建立的会话」时必须重置失效闩。
 *
 * sessionExpiredNotified 是模块级的，只在本标签页登录 / 改密 / 导入快照时清零。
 * 若本标签页此前已经历过一次失效（闩=true），随后 A 标签页登录、本标签页靠 storage 事件
 * 变回已登录，闩仍是 true —— 等这个新会话将来撞 401，expireSession 会清掉存储却不再广播，
 * React 状态就永远停在「已登录但没有 token」，只能刷新页面才能恢复。
 */
export function adoptStoredSession(): void {
  sessionExpiredNotified = false;
}

export type SessionSnapshot = {
  token: string;
  user: { username?: string; displayName?: string; identityProvider?: string } | null;
  tenant: import('./types').TenantSession | null;
  mustChangePassword: boolean;
  expiresAt: string | null;
};

export const API_BASE = (import.meta.env.VITE_LLMGW_API_BASE || getDefaultApiBase()).replace(/\/$/, '');

/**
 * 会话存储走 localStorage：关掉浏览器再打开仍然保持登录（sessionStorage 做不到，
 * 一关标签页就得重登，正是「一下就过期」的主因之一）。
 * 安全性不靠前端存储兜底：token 有 7 天硬过期，且每个已鉴权请求都会在服务端重新校验
 * 用户 SecurityVersion / 成员版本 / 租户状态，改密、禁用、踢出成员会立即让旧 token 失效。
 */
const sessionStore: Storage = localStorage;

/**
 * 老会话（存在 sessionStorage 里）平滑迁移，避免本次升级把在线用户踢下线。
 * 搬完必须把 sessionStorage 里的原件删干净：留着的话，登出/401 清掉 localStorage 后
 * 同一个标签页一刷新又会把旧 token 迁回来，等于登出失效、还可能卡在过期 token 的登录循环里。
 */
(function migrateLegacySessionStorage() {
  try {
    const hasLegacy = sessionStorage.getItem(TOKEN_KEY) !== null;
    if (!hasLegacy) return;
    const alreadyMigrated = sessionStore.getItem(TOKEN_KEY) !== null;
    for (const key of SESSION_KEYS) {
      const value = sessionStorage.getItem(key);
      if (!alreadyMigrated && value !== null) sessionStore.setItem(key, value);
      sessionStorage.removeItem(key);
    }
  } catch {
    /* 存储不可用（隐私模式等）时忽略，走重新登录 */
  }
})();

export function getToken(): string | null {
  return sessionStore.getItem(TOKEN_KEY);
}

export function getStoredUser(): { username?: string; displayName?: string; identityProvider?: string } | null {
  const raw = sessionStore.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function getStoredTenant(): import('./types').TenantSession | null {
  const raw = sessionStore.getItem(TENANT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function getSessionExpiresAt(): number | null {
  const raw = sessionStore.getItem(EXPIRES_KEY);
  if (!raw) return null;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : null;
}

/** 本地判定会话是否已过期（后端仍是权威，这里只用于主动登出与快照交接）。 */
export function isSessionExpired(now: number = Date.now()): boolean {
  const expiresAt = getSessionExpiresAt();
  return expiresAt !== null && now >= expiresAt;
}

function writeExpiresAt(expiresAt?: string | null) {
  if (expiresAt) sessionStore.setItem(EXPIRES_KEY, expiresAt);
  else sessionStore.removeItem(EXPIRES_KEY);
}

export function setSession(result: LoginResult) {
  sessionExpiredNotified = false;
  try { sessionStore.removeItem(MAP_NATURAL_EXPIRY_KEY); } catch { /* 存储不可用时忽略 */ }
  sessionStore.setItem(TOKEN_KEY, result.token);
  sessionStore.setItem(
    USER_KEY,
    JSON.stringify({
      username: result.username ?? undefined,
      displayName: result.displayName ?? undefined,
      identityProvider: result.identityProvider ?? undefined,
    }),
  );
  if (result.tenant) sessionStore.setItem(TENANT_KEY, JSON.stringify(result.tenant));
  else sessionStore.removeItem(TENANT_KEY);
  if (result.mustChangePassword) sessionStore.setItem(MCP_KEY, '1');
  else sessionStore.removeItem(MCP_KEY);
  writeExpiresAt(result.expiresAt);
}

// 改密成功后，用重新签发的 token 替换会话并清除强制改密标记。
export function applyChangePasswordResult(result: ChangePasswordResult) {
  sessionExpiredNotified = false;
  sessionStore.setItem(TOKEN_KEY, result.token);
  writeExpiresAt(result.expiresAt);
  sessionStore.setItem(
    USER_KEY,
    JSON.stringify({
      username: result.username ?? undefined,
      displayName: result.displayName ?? undefined,
      identityProvider: result.identityProvider ?? undefined,
    }),
  );
  if (result.tenant) sessionStore.setItem(TENANT_KEY, JSON.stringify(result.tenant));
  sessionStore.removeItem(MCP_KEY);
}

export function clearSession() {
  // 仅在清理真实在用会话（主动登出、强制下线等）时同步清除跨标签页共享的自然过期标记；
  // 兄弟标签页收到 BroadcastChannel expired 广播做二次幂等清理时本地 token 已空，保留首标签页刚写下的自然过期标记。
  const hadActiveToken = sessionStore.getItem(TOKEN_KEY) !== null;
  if (hadActiveToken) {
    try { sessionStore.removeItem(MAP_NATURAL_EXPIRY_KEY); } catch { /* 存储不可用时忽略 */ }
  }
  for (const key of SESSION_KEYS) {
    sessionStore.removeItem(key);
    // 双保险：迁移逻辑已删过 sessionStorage 原件，这里再清一次，
    // 保证登出后没有任何一处残留能把会话「复活」。
    try {
      sessionStorage.removeItem(key);
    } catch {
      /* 存储不可用时忽略 */
    }
  }
}

export function exportSessionSnapshot(): SessionSnapshot | null {
  const token = getToken();
  // 已过期的会话不再交接给新标签页，否则新标签页会先「假登录」再被 401 踢出，白闪一下。
  if (!token || isSessionExpired()) return null;
  return {
    token,
    user: getStoredUser(),
    tenant: getStoredTenant(),
    mustChangePassword: mustChangePassword(),
    expiresAt: sessionStore.getItem(EXPIRES_KEY),
  };
}

/** 导入其他标签页的会话快照；快照已过期则拒绝导入，返回 false。 */
export function importSessionSnapshot(snapshot: SessionSnapshot): boolean {
  if (snapshot.expiresAt) {
    const ts = Date.parse(snapshot.expiresAt);
    if (Number.isFinite(ts) && Date.now() >= ts) return false;
  }
  sessionExpiredNotified = false;
  try { sessionStore.removeItem(MAP_NATURAL_EXPIRY_KEY); } catch { /* 存储不可用时忽略 */ }
  sessionStore.setItem(TOKEN_KEY, snapshot.token);
  writeExpiresAt(snapshot.expiresAt);
  if (snapshot.user) sessionStore.setItem(USER_KEY, JSON.stringify(snapshot.user));
  else sessionStore.removeItem(USER_KEY);
  if (snapshot.tenant) sessionStore.setItem(TENANT_KEY, JSON.stringify(snapshot.tenant));
  else sessionStore.removeItem(TENANT_KEY);
  if (snapshot.mustChangePassword) sessionStore.setItem(MCP_KEY, '1');
  else sessionStore.removeItem(MCP_KEY);
  return true;
}

export function isAuthed(): boolean {
  return !!getToken() && !isSessionExpired();
}

export function mustChangePassword(): boolean {
  return sessionStore.getItem(MCP_KEY) === '1';
}

/**
 * 接住服务端滑动续期换发的新 token。
 *
 * 只替换「发起本次请求的那一把 token」：请求在途期间用户可能已登出、或换了另一个账号登录
 * （会话现在存 localStorage，跨标签页共享，这种交叉更容易发生）。此时本地存的是新账号的
 * token，若无条件覆盖，就会让新账号的用户/租户信息配上旧账号的凭据。本地 token 已经不是
 * 请求时那把（含已登出为空）时一律跳过，最坏结果只是这次不续期。
 */
export function applyRenewedToken(res: Response, requestToken: string | null): void {
  const renewed = res.headers.get(RENEWED_TOKEN_HEADER);
  if (!renewed || !requestToken) return;
  try {
    if (sessionStore.getItem(TOKEN_KEY) !== requestToken) return;
    sessionStore.setItem(TOKEN_KEY, renewed);
    // 到期时间必须跟着新 token 走：留着旧的，主动过期定时器会在旧时间点把已经续过期的
    // 会话踢下线（新 token 明明还有效），用户看到的就是「刚用着就掉登录」。
    const renewedExpiresAt = res.headers.get(RENEWED_EXPIRES_HEADER);
    if (renewedExpiresAt) writeExpiresAt(renewedExpiresAt);
    for (const listener of [...sessionRenewedListeners]) listener();
  } catch {
    /* 存储不可用时忽略：本次请求已成功，下次再续 */
  }
}

type RequestOptions = {
  method?: string;
  /** 原始对象（本函数内部会 JSON.stringify，调用方禁止再序列化）。 */
  body?: unknown;
  query?: Record<string, string | number | undefined | null>;
};

function buildQuery(query?: RequestOptions['query']): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

const PREVIEW_CHECK_UNAVAILABLE_CODE = 'PREVIEW_SESSION_CHECK_UNAVAILABLE';

async function apiRequest<T>(path: string, options: RequestOptions = {}, retryAttempt = 0): Promise<ApiResponse<T>> {
  const url = `${API_BASE}${path}${buildQuery(options.query)}`;
  const method = options.method || 'GET';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  const anonymous = ANONYMOUS_PATHS.some((p) => path === p || path.startsWith(`${p}?`));
  if (token) headers.Authorization = `Bearer ${token}`;

  // token 已到期就不再发这一枪：直接失效并让守卫接管，省掉一次注定 401 的往返。
  if (token && !anonymous && isSessionExpired()) {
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
  } catch (e) {
    return {
      success: false,
      data: null,
      error: { code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : '网络请求失败' },
    };
  }

  // 滑动续期：服务端换发了新 token 就地替换，用户无感继续用（无需重登、无需轮询）。
  // 401 的处理仍走下面 expireSession 那条唯一路径（它自带「只作废本次请求那把 token」的判断）。
  applyRenewedToken(res, token);


  let payload: unknown = null;
  let text = '';
  try { text = await res.text(); }
  catch (error) {
    // 响应头不证明业务写入结果；正文中断与 fetch 失败遵守同一返回契约。
    // 已知 401 仍由下方唯一会话失效路径处理，不因正文不可读留下旧会话。
    if (res.status !== 401) return { success: false, data: null, error: { code: 'NETWORK_ERROR', message: error instanceof Error ? error.message : '响应读取中断，请核对结果' } };
  }
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  const envelope = payload && typeof payload === 'object' && 'success' in (payload as Record<string, unknown>)
    ? (payload as ApiResponse<T>)
    : null;

  // 预览源站滚动部署或瞬时抖动导致在线会话核验返回 503 时，不清空本地登录态；只读请求自动退避重试一次。
  if (
    res.status === 503
    && envelope?.error?.code === PREVIEW_CHECK_UNAVAILABLE_CODE
    && retryAttempt < 1
    && (method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD')
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return apiRequest<T>(path, options, retryAttempt + 1);
  }

  if (res.status === 401) {
    // 带着会话去调业务接口却被 401 → 会话确实失效：清会话 + 广播，路由守卫会把用户送回登录页。
    // 匿名接口（登录 / 一键登录）的 401 只是这次凭据不对，保留服务端原文，别误伤已有会话。
    if (token && !anonymous) {
      const code = envelope?.error?.code || 'UNAUTHORIZED';
      expireSession(REVOKED_ERROR_CODES.has(code) ? 'revoked' : 'expired', token);
      return {
        success: false,
        data: null,
        error: { code, message: envelope?.error?.message || SESSION_EXPIRED_MESSAGE },
      };
    }
    if (envelope) return envelope;
    return { success: false, data: null, error: { code: 'UNAUTHORIZED', message: '身份校验未通过，请重新登录' } };
  }

  // 优先认后端的 { success, data, error } 信封；否则按 HTTP 状态包装。
  if (envelope) return envelope;

  if (!res.ok) {
    return {
      success: false,
      data: null,
      error: { code: `HTTP_${res.status}`, message: `请求失败（${res.status}）` },
    };
  }

  return { success: true, data: payload as T, error: null };
}

// ── 鉴权 ──
export function login(req: LoginRequest): Promise<ApiResponse<LoginResult>> {
  return apiRequest<LoginResult>('/auth/login', { method: 'POST', body: req });
}

export function exchangeMapSso(req: MapSsoRequest): Promise<ApiResponse<LoginResult>> {
  const existing = mapSsoExchanges.get(req.code);
  if (existing) return existing;

  const exchange = apiRequest<LoginResult>('/auth/map-sso', { method: 'POST', body: req });
  mapSsoExchanges.set(req.code, exchange);
  return exchange;
}

export function changePassword(req: ChangePasswordRequest): Promise<ApiResponse<ChangePasswordResult>> {
  return apiRequest<ChangePasswordResult>('/auth/change-password', { method: 'POST', body: req });
}

export function getAccountProfile(): Promise<ApiResponse<AccountProfile>> {
  return apiRequest<AccountProfile>('/auth/account');
}

// ── 日志 ──
export function getLogs(params: LogsListParams): Promise<ApiResponse<LogsListData>> {
  return apiRequest<LogsListData>('/logs', { query: { ...params } });
}

export type SpeechRateAccount = { username: string; displayName: string; key: string };
export type SpeechRateGrant = { id: string; username: string; displayName: string; expiresAt: string; multiplier: number };
export function getSpeechRate(account?: string) {
  return apiRequest<{ matches: SpeechRateAccount[]; active: SpeechRateGrant[] }>('/logs/consumption-alerts/speech-rate', { query: { account } });
}
export function startSpeechRate(user: SpeechRateAccount, multiplier: number, minutes: number, reason: string) {
  return apiRequest<{ updated: boolean }>('/logs/consumption-alerts/speech-rate', {
    method: 'POST', body: { key: user.key, username: user.username, multiplier, minutes, reason },
  });
}
export function endSpeechRate(id: string) {
  return apiRequest<{ updated: boolean }>(`/logs/consumption-alerts/speech-rate/${encodeURIComponent(id)}/restore`, { method: 'POST', body: {} });
}

export function getConsumptionAlerts(alertId?: string): Promise<ApiResponse<ConsumptionAlertFeed>> {
  return apiRequest<ConsumptionAlertFeed>('/logs/consumption-alerts', { query: { limit: 10, alertId } });
}

export function grantRateRelief(alertId: string, scope: RateRelief['scope'], reason: string, durationMinutes = 15) {
  return apiRequest<RateRelief>('/logs/consumption-alerts/rate-relief', {
    method: 'POST', body: { alertId, scope, reason, durationMinutes },
  });
}

export function restoreRateLimit(id: string) {
  return apiRequest<{ restored: boolean }>(`/logs/consumption-alerts/rate-relief/${encodeURIComponent(id)}/restore`, {
    method: 'POST', body: { reason: '管理员从请求预警提前恢复限流' },
  });
}

export function resolveConsumptionAlert(id: string, action: ConsumptionAlertAction): Promise<ApiResponse<{ updated: boolean }>> {
  return apiRequest<{ updated: boolean }>(`/logs/consumption-alerts/${encodeURIComponent(id)}/resolution`, {
    method: 'POST',
    body: action,
  });
}

type HealthData = {
  status: string;
  commit?: string | null;
  time?: string | null;
  /** 平台下发的 MAP 主入口；缺省表示平台没说，前端退回本地推算（见 mapNavigation）。 */
  mapHomeUrl?: string | null;
};

export function getHealth(): Promise<ApiResponse<HealthData>> {
  // 在这里而不是在页面里喂 mapNavigation：健康检查已经是 LoginPage / HomePage 的
  // 启动动作，顺路把权威地址收下即可，页面一行都不用改（也就不会碰跨模块源码契约）。
  return apiRequest<HealthData>('/healthz').then((res) => {
    if (res.success) setPlatformMapHome(res.data?.mapHomeUrl);
    return res;
  });
}

export function getLogsMeta(): Promise<ApiResponse<LogsMeta>> {
  return apiRequest<LogsMeta>('/logs/meta');
}

export function getLogsSummary(params: LogsListParams): Promise<ApiResponse<LogsSummaryData>> {
  return apiRequest<LogsSummaryData>('/logs/summary', { query: { ...params } });
}

export function getSpendOverview(): Promise<ApiResponse<SpendOverview>> {
  return apiRequest<SpendOverview>('/spend');
}

export function setDailySpendAlert(body: Pick<SpendAlert, 'enabled' | 'thresholdUsd'>): Promise<ApiResponse<SpendAlert>> {
  return apiRequest<SpendAlert>('/spend/alert', { method: 'PUT', body });
}

export function getTenantOverview(params: { from: string; to: string }): Promise<ApiResponse<TenantOverviewData>> {
  return apiRequest<TenantOverviewData>('/overview', { query: params });
}

export function getProtocolCoverage(params?: { releaseCommit?: string; sinceHours?: number }): Promise<ApiResponse<ProtocolCoverageData>> {
  return apiRequest<ProtocolCoverageData>('/protocol-coverage', {
    query: { releaseCommit: params?.releaseCommit, sinceHours: params?.sinceHours },
  });
}

export function getLogsTimeseries(params: LogsListParams): Promise<ApiResponse<TimeseriesData>> {
  return apiRequest<TimeseriesData>('/logs/timeseries', { query: { ...params } });
}

export function getLogsSessions(params: LogsListParams): Promise<ApiResponse<SessionsData>> {
  return apiRequest<SessionsData>('/logs/sessions', { query: { ...params } });
}

export function getLogTrace(reference: string, anchorId?: string, page = 1): Promise<ApiResponse<LogTraceData>> {
  const query = new URLSearchParams({ reference, page: String(page) });
  if (anchorId) query.set('anchorId', anchorId);
  return apiRequest<LogTraceData>(`/logs/trace?${query}`);
}

export function getLogDetail(id: string): Promise<ApiResponse<LlmLogDetail>> {
  return apiRequest<LlmLogDetail>(`/logs/${encodeURIComponent(id)}`);
}

// ── 配置面（只读）──
export function getPools(modelType?: string, sinceHours = 168): Promise<ApiResponse<PoolsData>> {
  return apiRequest<PoolsData>('/pools', { query: { modelType, sinceHours } });
}
export function getPlatforms(): Promise<ApiResponse<PlatformsData>> {
  return apiRequest<PlatformsData>('/platforms');
}
export function createPlatform(req: CreatePlatformRequest): Promise<ApiResponse<PlatformItem>> {
  return apiRequest<PlatformItem>('/platforms', { method: 'POST', body: req });
}
export function getProviderPresets(): Promise<ApiResponse<ProviderPresetsData>> {
  return apiRequest<ProviderPresetsData>('/provider-presets');
}
export function testPlatformConnection(id: string): Promise<ApiResponse<PlatformTestResult>> {
  return apiRequest<PlatformTestResult>(`/platforms/${id}/test`, { method: 'POST' });
}
export type ModelAdvisoryCatalog = {
  status: 'fresh' | 'unknown';
  lastSuccessfulCheckAt?: string;
  models: Array<{ modelId: string; suggestedCapabilities: string[] }>;
};

export function getModelAdvisoryCatalog(id: string): Promise<ApiResponse<ModelAdvisoryCatalog>> {
  return apiRequest<ModelAdvisoryCatalog>(`/platforms/${encodeURIComponent(id)}/model-advisory-catalog`);
}

export function getUpstreamModels(id: string): Promise<ApiResponse<UpstreamModelsData>> {
  return apiRequest<UpstreamModelsData>(`/platforms/${id}/upstream-models`);
}
export function importUpstreamModels(id: string, models: ImportUpstreamModelEntry[], options?: { publishToWhitelist?: boolean }): Promise<ApiResponse<ImportUpstreamModelsResult>> {
  return apiRequest<ImportUpstreamModelsResult>(`/platforms/${id}/models/import`, { method: 'POST', body: { models, ...options } });
}
export function getModels(params?: { platformId?: string; enabled?: boolean }): Promise<ApiResponse<ModelsData>> {
  return apiRequest<ModelsData>('/models', {
    query: { platformId: params?.platformId, enabled: params?.enabled === undefined ? undefined : String(params.enabled) },
  });
}
export function createModel(req: CreateModelRequest): Promise<ApiResponse<CreateModelResult>> {
  return apiRequest<CreateModelResult>('/models', { method: 'POST', body: req });
}
/** 改一条已有模型（含价格四档与币种）。syncPoolIds 里的模型池会一并更新为新价格。 */
export function updateModel(id: string, req: UpdateModelRequest): Promise<ApiResponse<ModelItem>> {
  return apiRequest<ModelItem>(`/models/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
/** 这条模型被哪些模型池引用，各自是继承档案价还是用了自己的覆盖价。 */
export function getModelPoolUsage(id: string): Promise<ApiResponse<ModelPoolUsageData>> {
  return apiRequest<ModelPoolUsageData>(`/models/${encodeURIComponent(id)}/pool-usage`);
}
export function updateModelImageSizeControl(id: string, req: UpdateModelImageSizeControlRequest): Promise<ApiResponse<ModelItem>> {
  return apiRequest<ModelItem>(`/models/${encodeURIComponent(id)}/image-size-control`, { method: 'PUT', body: req });
}
/**
 * 一个对外模型的调用全貌。
 *
 * 列表能说清「有几条线路」，说不清「现在发一个请求会落到谁」——而后者才是人要的那份心安，
 * 尤其在「只给 appCallerCode、不点名模型」这条路上，调用方连自己会用到哪个模型都不知道。
 */
export function getCallTrace(id: string): Promise<ApiResponse<CallTraceData>> {
  return apiRequest<CallTraceData>(`/logical-models/${encodeURIComponent(id)}/call-trace`);
}

export function getLogicalModels(params?: { modelType?: string; enabled?: boolean }): Promise<ApiResponse<LogicalModelsData>> {
  return apiRequest<LogicalModelsData>('/logical-models', {
    query: { modelType: params?.modelType, enabled: params?.enabled === undefined ? undefined : String(params.enabled) },
  });
}
export function getLogicalModelUsage(days = 30): Promise<ApiResponse<LogicalModelUsageData>> {
  return apiRequest<LogicalModelUsageData>('/logical-models/usage', { query: { days: String(days) } });
}
export function createLogicalModel(req: CreateLogicalModelRequest): Promise<ApiResponse<LogicalModelItem>> {
  return apiRequest<LogicalModelItem>('/logical-models', { method: 'POST', body: req });
}
export function updateLogicalModel(id: string, req: UpdateLogicalModelRequest): Promise<ApiResponse<LogicalModelItem>> {
  return apiRequest<LogicalModelItem>(`/logical-models/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function batchReplaceLogicalModelUpstream(
  req: import('./types').BatchReplaceUpstreamRequest,
): Promise<ApiResponse<import('./types').BatchReplaceUpstreamResult>> {
  return apiRequest<import('./types').BatchReplaceUpstreamResult>('/logical-models/batch-replace-upstream', {
    method: 'POST',
    body: req,
  });
}
export function createModelOffering(logicalModelId: string, req: CreateModelOfferingRequest): Promise<ApiResponse<ModelOfferingItem>> {
  return apiRequest<ModelOfferingItem>(`/logical-models/${encodeURIComponent(logicalModelId)}/offerings`, { method: 'POST', body: req });
}
export function updateModelOffering(logicalModelId: string, offeringId: string, req: UpdateModelOfferingRequest): Promise<ApiResponse<ModelOfferingItem>> {
  return apiRequest<ModelOfferingItem>(
    `/logical-models/${encodeURIComponent(logicalModelId)}/offerings/${encodeURIComponent(offeringId)}`,
    { method: 'PUT', body: req },
  );
}
export function deleteModelOffering(logicalModelId: string, offeringId: string): Promise<ApiResponse<{ logicalModelId: string; offeringId: string; removed: boolean }>> {
  return apiRequest<{ logicalModelId: string; offeringId: string; removed: boolean }>(
    `/logical-models/${encodeURIComponent(logicalModelId)}/offerings/${encodeURIComponent(offeringId)}`,
    { method: 'DELETE' },
  );
}
export function setLogicalModelEnabled(id: string, enabled: boolean): Promise<ApiResponse<LogicalModelItem>> {
  return apiRequest<LogicalModelItem>(`/logical-models/${encodeURIComponent(id)}/enabled`, { method: 'PUT', body: { enabled } });
}
export function setModelOfferingEnabled(logicalModelId: string, offeringId: string, enabled: boolean): Promise<ApiResponse<ModelOfferingItem>> {
  return apiRequest<ModelOfferingItem>(
    `/logical-models/${encodeURIComponent(logicalModelId)}/offerings/${encodeURIComponent(offeringId)}/enabled`,
    { method: 'PUT', body: { enabled } },
  );
}
/**
 * 手动恢复一条被熔断摘掉的线路。
 *
 * 语义不是「直接判它健康」，是「立刻给它进半开的资格」：下一条真实业务请求去验证，
 * 成功才回到健康。所以它省掉的是冷却期的等待，不会凭空造一次付费探测。
 * 返回的不是线路对象（后端只回 offeringId 与 halfOpenPending），所以调用方要自己重拉列表。
 */
export function recoverModelOffering(logicalModelId: string, offeringId: string): Promise<ApiResponse<{ offeringId: string; halfOpenPending: boolean }>> {
  return apiRequest<{ offeringId: string; halfOpenPending: boolean }>(
    `/logical-models/${encodeURIComponent(logicalModelId)}/offerings/${encodeURIComponent(offeringId)}/recover`,
    { method: 'POST' },
  );
}
export function getParameterCapabilitiesMeta(): Promise<ApiResponse<ParameterCapabilitiesMetaData>> {
  return apiRequest<ParameterCapabilitiesMetaData>('/parameter-capabilities/meta');
}
export function getExchanges(params?: { enabled?: boolean }): Promise<ApiResponse<ExchangesData>> {
  return apiRequest<ExchangesData>('/exchanges', {
    query: { enabled: params?.enabled === undefined ? undefined : String(params.enabled) },
  });
}
export function getImageLayeringCapability(): Promise<ApiResponse<ImageLayeringCapabilityStatus>> {
  return apiRequest<ImageLayeringCapabilityStatus>('/capabilities/image-layering');
}
export function installImageLayeringCapability(apiKey: string): Promise<ApiResponse<ImageLayeringCapabilityStatus>> {
  return apiRequest<ImageLayeringCapabilityStatus>('/capabilities/image-layering/install', {
    method: 'POST',
    body: { apiKey },
  });
}
export function getKeyHealth(): Promise<ApiResponse<KeyHealthData>> {
  return apiRequest<KeyHealthData>('/key-health');
}
export function getConfigAuthorityReport(): Promise<ApiResponse<ConfigAuthorityReportData>> {
  return apiRequest<ConfigAuthorityReportData>('/config-authority/report');
}
export function bulkClaimConfigAuthority(req: BulkClaimConfigAuthorityRequest): Promise<ApiResponse<BulkClaimConfigAuthorityResult>> {
  return apiRequest<BulkClaimConfigAuthorityResult>('/config-authority/bulk-claim', { method: 'POST', body: req });
}
export function getGatewayAppCallers(params?: {
  id?: string;
  page?: number;
  pageSize?: number;
  status?: string;
  sourceSystem?: string;
  ingressProtocol?: string;
  requestType?: string;
  modelPoolId?: string;
  drift?: string;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}): Promise<ApiResponse<GatewayAppCallersData>> {
  return apiRequest<GatewayAppCallersData>('/app-callers', {
    query: {
      id: params?.id,
      page: params?.page,
      pageSize: params?.pageSize,
      status: params?.status,
      sourceSystem: params?.sourceSystem,
      ingressProtocol: params?.ingressProtocol,
      requestType: params?.requestType,
      modelPoolId: params?.modelPoolId,
      drift: params?.drift,
      search: params?.search,
      sortBy: params?.sortBy,
      sortDir: params?.sortDir,
    },
  });
}
export function updateGatewayAppCaller(id: string, req: UpdateGatewayAppCallerRequest): Promise<ApiResponse<GatewayAppCaller>> {
  return apiRequest<GatewayAppCaller>(`/app-callers/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function createGatewayAppCaller(req: CreateGatewayAppCallerRequest): Promise<ApiResponse<GatewayAppCaller>> {
  return apiRequest<GatewayAppCaller>('/app-callers', { method: 'POST', body: req });
}

/** 调用用途码草案的一帧。后端边推边吐，等待期屏幕一直在变（规则 #6）。 */
export type IntentDraftFrame =
  | { type: 'stage'; stage: string; text: string }
  | { type: 'delta'; text: string }
  | { type: 'error'; code: string; message: string }
  | {
      type: 'result';
      ok: boolean;
      app: string;
      feature: string;
      requestType: 'chat' | 'vision';
      reason: string;
      appCallerCode: string;
      model: string;
    };

/**
 * 把用户那句「我想做什么」交给网关自己的模型推成两段码，SSE 逐帧回调。
 *
 * 不走 apiRequest：那条路径把响应当 JSON 一次性读完，拿不到流。这里手写 fetch + reader，
 * 但鉴权头、base 与它保持同一套来源，避免出现第二份会话逻辑。
 */
export async function draftAppCallerIntent(
  intent: string,
  onFrame: (frame: IntentDraftFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const token = getToken();
  const response = await fetch(`${API_BASE}/app-callers/draft`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ intent }),
    signal,
  });
  // 手写 fetch 也要接住滑动续期：这一页可能是用户唯一在用的端点，漏接就等于他一边在用、
  // 一边被本地那个还按旧到期时间走的计时器踢下线。
  applyRenewedToken(response, token);
  if (!response.ok || !response.body) {
    onFrame({ type: 'error', code: 'INTENT_DRAFT_UNAVAILABLE', message: `推导服务返回 ${response.status}，已退回本地关键词判定。` });
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE 以空行分帧；最后一段可能是半帧，留在 buffer 里等下一次读取补齐。
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const line = chunk.split('\n').find((item) => item.startsWith('data:'));
      if (!line) continue;
      try {
        onFrame(JSON.parse(line.slice(5).trim()) as IntentDraftFrame);
      } catch {
        /* 半帧或心跳，跳过 */
      }
    }
  }
}
export function bulkUpdateGatewayAppCallers(req: BulkUpdateGatewayAppCallersRequest): Promise<ApiResponse<BulkUpdateGatewayAppCallersResult>> {
  return apiRequest<BulkUpdateGatewayAppCallersResult>('/app-callers/bulk-governance', { method: 'POST', body: req });
}
export function getServiceKeys(): Promise<ApiResponse<ServiceKeyItem[]>> {
  return apiRequest<ServiceKeyItem[]>('/service-keys');
}
export function createServiceKey(req: CreateServiceKeyRequest): Promise<ApiResponse<CreatedServiceKey>> {
  return apiRequest<CreatedServiceKey>('/service-keys', { method: 'POST', body: req });
}
export function revokeServiceKey(id: string): Promise<ApiResponse<{ id: string; revoked: boolean }>> {
  return apiRequest<{ id: string; revoked: boolean }>(`/service-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export function confirmServiceKeyClientCutover(id: string, expectedSuccessorKeyId: string): Promise<ApiResponse<{ id: string; successorKeyId: string; rotationState: string }>> {
  return apiRequest<{ id: string; successorKeyId: string; rotationState: string }>(`/service-keys/${encodeURIComponent(id)}/rotation/client-cutover`, { method: 'POST', body: { expectedSuccessorKeyId } });
}
export function getCostReconciliations(params?: { from?: string; to?: string }): Promise<ApiResponse<CostReconciliationSummary>> {
  return apiRequest<CostReconciliationSummary>('/cost-reconciliations', { query: params });
}
export function importCostReconciliation(req: CostReconciliationImportRequest): Promise<ApiResponse<CostReconciliationItem>> {
  return apiRequest<CostReconciliationItem>('/cost-reconciliations/import', { method: 'POST', body: req });
}
export function getTenantGovernance(): Promise<ApiResponse<TenantGovernanceData>> {
  return apiRequest<TenantGovernanceData>('/tenant-governance');
}
export function updateTenantGovernance(req: UpdateTenantGovernanceRequest): Promise<ApiResponse<TenantGovernanceData>> {
  return apiRequest<TenantGovernanceData>('/tenant-governance', { method: 'PUT', body: req });
}
export function getLegacyKeyCutover(): Promise<ApiResponse<LegacyKeyCutoverData>> {
  return apiRequest<LegacyKeyCutoverData>('/legacy-key-cutover');
}
export function updateLegacyKeyCutover(req: {
  expectedPolicyRevision: number;
  status: 'observing' | 'ready' | 'revoked';
  deadlineAt: string;
  allowedAppCallerCodes: string[];
  successorServiceKeyIds: string[];
  requiredSuccessorObservations: number;
}): Promise<ApiResponse<{ id: string; status: string; deadlineAt: string; observed: number; required: number; policyRevision: number }>> {
  return apiRequest('/legacy-key-cutover', { method: 'PUT', body: req });
}
export function getOrganization(): Promise<ApiResponse<OrganizationData>> {
  return apiRequest<OrganizationData>('/organization');
}
export function createTenant(req: { name: string; slug: string }): Promise<ApiResponse<CreatedTenant>> {
  return apiRequest<CreatedTenant>('/tenants', { method: 'POST', body: req });
}
export function createTeam(req: { name: string }): Promise<ApiResponse<CreatedTeam>> {
  return apiRequest<CreatedTeam>('/teams', { method: 'POST', body: req });
}
export function createMember(req: CreateMemberRequest): Promise<ApiResponse<CreatedMember>> {
  return apiRequest<CreatedMember>('/members', { method: 'POST', body: req });
}
export function updateMember(id: string, req: UpdateMemberRequest): Promise<ApiResponse<{ id: string; role: string; status: string; teamIds: string[]; version: number }>> {
  return apiRequest(`/members/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function invalidateMemberSessions(id: string): Promise<ApiResponse<{ id: string; userId: string; version: number; invalidated: boolean }>> {
  return apiRequest(`/members/${encodeURIComponent(id)}/invalidate-sessions`, { method: 'POST' });
}
export function switchTenant(tenantId: string): Promise<ApiResponse<LoginResult>> {
  return apiRequest<LoginResult>('/auth/switch-tenant', { method: 'POST', body: { tenantId } });
}
export function getAvailableTenants(): Promise<ApiResponse<AvailableTenant[]>> {
  return apiRequest<AvailableTenant[]>('/auth/tenants');
}
export function getOperationAudits(params?: {
  page?: number;
  pageSize?: number;
  action?: string;
  targetType?: string;
  actor?: string;
  success?: boolean;
  search?: string;
  sinceHours?: number;
  includeSystem?: boolean;
}): Promise<ApiResponse<OperationAuditsData>> {
  return apiRequest<OperationAuditsData>('/audits', {
    query: {
      page: params?.page,
      pageSize: params?.pageSize,
      action: params?.action,
      targetType: params?.targetType,
      actor: params?.actor,
      success: params?.success === undefined ? undefined : String(params.success),
      search: params?.search,
      sinceHours: params?.sinceHours,
      includeSystem: params?.includeSystem === undefined ? undefined : String(params.includeSystem),
    },
  });
}

export function getPromptPolicy(appCallerId: string): Promise<ApiResponse<PromptPolicyData>> {
  return apiRequest<PromptPolicyData>(`/app-callers/${encodeURIComponent(appCallerId)}/prompt-policy`);
}
export function previewPromptPolicy(appCallerId: string, body: PromptPolicyDraft & { sampleSystemPrompt: string }): Promise<ApiResponse<PromptPolicyPreview>> {
  return apiRequest<PromptPolicyPreview>(`/app-callers/${encodeURIComponent(appCallerId)}/prompt-policy/preview`, { method: 'POST', body });
}
export function savePromptPolicy(appCallerId: string, body: PromptPolicyDraft): Promise<ApiResponse<PromptPolicyVersion>> {
  return apiRequest<PromptPolicyVersion>(`/app-callers/${encodeURIComponent(appCallerId)}/prompt-policy`, { method: 'PUT', body });
}
export function rollbackPromptPolicy(appCallerId: string, expectedVersion: number, targetVersion: number): Promise<ApiResponse<PromptPolicyVersion>> {
  return apiRequest<PromptPolicyVersion>(`/app-callers/${encodeURIComponent(appCallerId)}/prompt-policy/rollback`, { method: 'POST', body: { expectedVersion, targetVersion } });
}

// ── 配置面（可写）——布尔开关，写入共享 Mongo 后 MAP 立即生效 ──
export function setPlatformEnabled(id: string, enabled: boolean): Promise<ApiResponse<PlatformItem>> {
  return apiRequest<PlatformItem>(`/platforms/${encodeURIComponent(id)}/enabled`, { method: 'PUT', body: { enabled } });
}
export function claimPlatformToGateway(id: string): Promise<ApiResponse<PlatformItem>> {
  return apiRequest<PlatformItem>(`/platforms/${encodeURIComponent(id)}/claim`, { method: 'PUT' });
}
export function deletePlatformApiKey(id: string): Promise<ApiResponse<PlatformItem>> {
  return apiRequest<PlatformItem>(`/platforms/${encodeURIComponent(id)}/api-key`, { method: 'DELETE' });
}
/** 删除逻辑模型。名下 offering 是从属子项，跟着一起删，返回删除条数。 */
export function deleteLogicalModel(id: string): Promise<ApiResponse<LogicalModelDeleteResult>> {
  return apiRequest<LogicalModelDeleteResult>(`/logical-models/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** 删除 appCaller 登记。删除后该 code 再来调用会被当成未注册拒绝。 */
/** 删除 appCaller。名下的提示词策略版本是从属子项，跟着一起删，条数在返回里。 */
export function deleteAppCaller(id: string): Promise<ApiResponse<AppCallerDeleteResult>> {
  return apiRequest<AppCallerDeleteResult>(`/app-callers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** 删除交换所。仍被池成员引用时返回 409 + EXCHANGE_IN_USE。 */
export function deleteExchange(id: string): Promise<ApiResponse<ExchangeDeleteBlockers>> {
  return apiRequest<ExchangeDeleteBlockers>(`/exchanges/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** 删除团队。仍被成员/密钥/appCaller 引用时返回 409 + TEAM_IN_USE。 */
export function deleteTeam(id: string): Promise<ApiResponse<TeamDeleteBlockers>> {
  return apiRequest<TeamDeleteBlockers>(`/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** 删除成员关系。不能删自己，不能删掉最后一个活跃 owner。 */
export function deleteMember(id: string): Promise<ApiResponse<unknown>> {
  return apiRequest<unknown>(`/members/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** 删除当前租户。刻意只删空租户，剩余内容会原样列在返回体里。 */
export function deleteTenant(id: string): Promise<ApiResponse<TenantDeleteBlockers>> {
  return apiRequest<TenantDeleteBlockers>(`/tenants/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/**
 * 改团队名。后端一直有这个端点，前端此前没有入口——团队能建不能改名。
 * 注意返回体里**没有** name：后端只回 id + updated + 三个连带影响计数，
 * 所以调用方要报新名字得用自己传进去的那个，不能读 data.name（那是 undefined）。
 */
export function updateTeam(id: string, name: string): Promise<ApiResponse<TeamUpdateResult>> {
  return apiRequest<TeamUpdateResult>(`/teams/${encodeURIComponent(id)}`, { method: 'PUT', body: { name } });
}
/** 编辑上游（名称/类型/地址/并发/备注）。密钥不在这里改，走 rotatePlatformApiKeyWithTest。 */
export function updatePlatform(id: string, req: UpdatePlatformRequest): Promise<ApiResponse<PlatformItem>> {
  return apiRequest<PlatformItem>(`/platforms/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
/** 删除模型。被池引用时返回 409 + MODEL_IN_USE，data 里带占用的池名。 */
export function deleteModel(id: string): Promise<ApiResponse<ModelDeleteBlockers>> {
  return apiRequest<ModelDeleteBlockers>(`/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/**
 * 删除整条上游。被引用时后端返回 409 + PLATFORM_IN_USE，
 * data 里带占用清单（哪些模型、哪些池还挂着），照着摘干净才能删。
 */
export function deletePlatform(id: string, cleanupUnusedModels = true): Promise<ApiResponse<PlatformDeleteBlockers>> {
  return apiRequest<PlatformDeleteBlockers>(`/platforms/${encodeURIComponent(id)}`, { method: 'DELETE', query: { cleanupUnusedModels: String(cleanupUnusedModels) } });
}
export function setModelEnabled(id: string, enabled: boolean): Promise<ApiResponse<ModelItem>> {
  return apiRequest<ModelItem>(`/models/${encodeURIComponent(id)}/enabled`, { method: 'PUT', body: { enabled } });
}
export function claimModelToGateway(id: string): Promise<ApiResponse<ModelItem>> {
  return apiRequest<ModelItem>(`/models/${encodeURIComponent(id)}/claim`, { method: 'PUT' });
}
export function deleteModelApiKey(id: string): Promise<ApiResponse<ModelItem>> {
  return apiRequest<ModelItem>(`/models/${encodeURIComponent(id)}/api-key`, { method: 'DELETE' });
}
export function bulkUpdateModelCapabilities(req: BulkUpdateModelCapabilitiesRequest): Promise<ApiResponse<BulkUpdateModelCapabilitiesResult>> {
  return apiRequest<BulkUpdateModelCapabilitiesResult>('/models/capabilities/bulk-update', { method: 'POST', body: req });
}
export function claimExchangeToGateway(id: string): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>(`/exchanges/${encodeURIComponent(id)}/claim`, { method: 'PUT' });
}
export function getExchangeMeta(): Promise<ApiResponse<ExchangeMetaData>> {
  return apiRequest<ExchangeMetaData>('/exchanges/meta');
}
export function createExchange(req: CreateExchangeRequest): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>('/exchanges', { method: 'POST', body: req });
}
export function updateExchange(id: string, req: UpdateExchangeRequest): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>(`/exchanges/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function updateExchangeProxy(id: string, req: import('./types').UpdateExchangeProxyRequest): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>(`/exchanges/${encodeURIComponent(id)}/proxy`, { method: 'PUT', body: req });
}
export function rotateExchangeApiKey(id: string, apiKey: string): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>(`/exchanges/${encodeURIComponent(id)}/api-key`, { method: 'PUT', body: { apiKey } });
}
export function deleteExchangeApiKey(id: string): Promise<ApiResponse<ExchangeItem>> {
  return apiRequest<ExchangeItem>(`/exchanges/${encodeURIComponent(id)}/api-key`, { method: 'DELETE' });
}
export function bulkRotateApiKeys(req: BulkRotateApiKeysRequest): Promise<ApiResponse<BulkRotateApiKeysResult>> {
  return apiRequest<BulkRotateApiKeysResult>('/api-keys/bulk-rotate', { method: 'POST', body: req });
}

// ── 服务网关设置：系统级功能（当前是 Quickstart 的一句话推导）用哪个模型 ──
// 地址、appCaller、密钥都由后端自管，这里只读展示、只写模型选择。
/**
 * `query` 只筛逻辑模型清单（第 201 条之后的模型靠它才够得着），不影响其它任何字段。
 * 不传就是不筛。
 */
export function getSystemSettings(query?: string): Promise<ApiResponse<SystemGatewaySettings>> {
  const q = (query ?? '').trim();
  return apiRequest<SystemGatewaySettings>(q ? `/system-settings?q=${encodeURIComponent(q)}` : '/system-settings');
}
export function saveSystemSettings(req: UpdateSystemSettingsRequest): Promise<ApiResponse<UpdateSystemSettingsResult>> {
  return apiRequest<UpdateSystemSettingsResult>('/system-settings', { method: 'PUT', body: req });
}
export function testSystemSettings(): Promise<ApiResponse<SystemGatewayTestResult>> {
  return apiRequest<SystemGatewayTestResult>('/system-settings/test', { method: 'POST' });
}

// ── 模型名录补登 ──────────────────────────────────────────────────────────────
// 「这个模型是什么」（算哪几种用途、能不能吃图）。补完立刻生效：上游清单那一屏
// 每次请求都现查这张表，不经过任何缓存，所以刷新一下就能看见那一行从「名录外」翻成「名录内」。
export function getCatalogEntries(): Promise<ApiResponse<CatalogEntriesData>> {
  return apiRequest<CatalogEntriesData>('/catalog-entries');
}
export function createCatalogEntry(req: UpsertCatalogEntryRequest): Promise<ApiResponse<CatalogEntryItem>> {
  return apiRequest<CatalogEntryItem>('/catalog-entries', { method: 'POST', body: req });
}
export function updateCatalogEntry(id: string, req: UpsertCatalogEntryRequest): Promise<ApiResponse<CatalogEntryItem>> {
  return apiRequest<CatalogEntryItem>(`/catalog-entries/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function deleteCatalogEntry(id: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return apiRequest<{ deleted: boolean }>(`/catalog-entries/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ── 生图模型契约 ──────────────────────────────────────────────────────────────
export function getImageGenConfigs(): Promise<ApiResponse<ImageGenConfigsData>> {
  return apiRequest<ImageGenConfigsData>('/imagegen-configs');
}
export function createImageGenConfig(req: UpsertImageGenConfigRequest): Promise<ApiResponse<ImageGenConfigItem>> {
  return apiRequest<ImageGenConfigItem>('/imagegen-configs', { method: 'POST', body: req });
}
export function updateImageGenConfig(id: string, req: UpsertImageGenConfigRequest): Promise<ApiResponse<ImageGenConfigItem>> {
  return apiRequest<ImageGenConfigItem>(`/imagegen-configs/${encodeURIComponent(id)}`, { method: 'PUT', body: req });
}
export function deleteImageGenConfig(id: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return apiRequest<{ deleted: boolean }>(`/imagegen-configs/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function getUpstreamProxy(): Promise<ApiResponse<import('./types').UpstreamProxyView>> {
  return apiRequest('/upstream-proxy');
}
export function saveUpstreamProxy(body: import('./types').UpstreamProxyDraft): Promise<ApiResponse<import('./types').UpstreamProxyView>> {
  return apiRequest('/upstream-proxy', { method: 'PUT', body });
}
export function testUpstreamNetwork(kind: 'platform' | 'exchange', id: string, samples = 3): Promise<ApiResponse<import('./types').UpstreamNetworkTestResult>> {
  return apiRequest(`/upstreams/${kind}/${encodeURIComponent(id)}/network-test`, { method: 'POST', body: { samples } });
}

// 稳定模型升级：动作返回服务端最新状态；检查和验证只由用户显式提交，轮询只读详情。
export function getModelUpgrade(logicalModelId: string): Promise<ApiResponse<import('./types').ModelUpgradeView>> {
  return apiRequest<import('./types').ModelUpgradeView>(`/model-upgrades/${encodeURIComponent(logicalModelId)}`);
}
export function saveModelUpgradePolicy(logicalModelId: string, body: import('./types').UpdateModelUpgradePolicyRequest): Promise<ApiResponse<import('./types').ModelUpgradeView>> {
  return apiRequest<import('./types').ModelUpgradeView>(`/model-upgrades/${encodeURIComponent(logicalModelId)}`, { method: 'PUT', body });
}
export function runModelUpgradeAction(logicalModelId: string, action: import('./types').ModelUpgradeAction, body: import('./types').ModelUpgradeActionRequest): Promise<ApiResponse<import('./types').ModelUpgradeView>> {
  return apiRequest<import('./types').ModelUpgradeView>(`/model-upgrades/${encodeURIComponent(logicalModelId)}/${action}`, { method: 'POST', body });
}

export function checkLogicalModelDeletion(id: string): Promise<ApiResponse<{ canDelete: boolean; reasons: string[]; offerings: number }>> {
  return apiRequest(`/logical-models/${encodeURIComponent(id)}/delete-check`);
}

export type ModelBindingProbeView = { requestId: string; status: string; message: string; offeringId?: string; upstreamModelId?: string; outputUrl?: string | null; httpStatus?: number | null; failureKind?: string | null; updatedAt?: string | null };
export function getModelBindingProbe(logicalId: string, offeringId: string, requestId?: string): Promise<ApiResponse<ModelBindingProbeView>> {
  return apiRequest(`/logical-models/${encodeURIComponent(logicalId)}/offerings/${encodeURIComponent(offeringId)}/test${requestId ? `/${encodeURIComponent(requestId)}` : ''}`);
}
export function startModelBindingProbe(logicalId: string, offeringId: string, body: { clientRequestId: string; appCallerCode: string; maxCostUsd: number }): Promise<ApiResponse<ModelBindingProbeView>> {
  return apiRequest(`/logical-models/${encodeURIComponent(logicalId)}/offerings/${encodeURIComponent(offeringId)}/test`, { method: 'POST', body });
}

// ── 上游密钥闭环（控制台 A3，设计稿 DSN-7D11579A；契约见 ./keyLoopTypes.ts）────────────
// 完整上游密钥只在「验证」「保存」两次请求里从浏览器发给服务端；响应只回头尾指纹。
const keyTargetPath = (type: import('./keyLoopTypes').KeyTargetType) => (type === 'platform' ? 'platforms' : type === 'model' ? 'models' : 'exchanges');

export function getProviderKeyOverview(): Promise<ApiResponse<import('./keyLoopTypes').ProviderKeyOverviewData>> {
  return apiRequest('/key-loop/providers');
}
/** 「验证全部密钥」：立即对指定（缺省为全部）供应方做一次连接与鉴权验证，不产生模型调用费用 */
export function verifyProviderKeys(platformIds?: string[]): Promise<ApiResponse<import('./keyLoopTypes').ProviderKeyOverviewData>> {
  return apiRequest('/key-loop/providers/verify', { method: 'POST', body: { platformIds: platformIds ?? null } });
}
export function getModelKeyUsage(): Promise<ApiResponse<import('./keyLoopTypes').ModelKeyUsageData>> {
  return apiRequest('/key-loop/models');
}
export function getExchangeKeyOverview(): Promise<ApiResponse<import('./keyLoopTypes').ExchangeKeyOverviewData>> {
  return apiRequest('/key-loop/exchanges');
}
export function getModelChanges(modelId: string): Promise<ApiResponse<{ items: import('./keyLoopTypes').ModelChangeEntry[] }>> {
  return apiRequest(`/key-loop/models/${encodeURIComponent(modelId)}/changes`);
}
/** 查询密钥验证与型号测试落库的第三方上游脱敏响应证据（仅 ConfigWrite 角色可读） */
export function getKeyLoopEvidence(params: { correlationId?: string; requestId?: string; limit?: number }): Promise<ApiResponse<{ items: import('./keyLoopTypes').UpstreamEvidenceItem[] }>> {
  return apiRequest('/key-loop/evidence', { query: params });
}
/** 保存前四步验证（只验证不保存）；useStoredKey=true 时用当前保存的密钥 */
export function checkApiKey(type: import('./keyLoopTypes').KeyTargetType, id: string, body: import('./keyLoopTypes').KeyCheckRequest): Promise<ApiResponse<import('./keyLoopTypes').KeyCheckResult>> {
  return apiRequest(`/${keyTargetPath(type)}/${encodeURIComponent(id)}/api-key/check`, { method: 'POST', body });
}
/** 保存密钥并（可选）开始自动测试；testScope 缺省等同原「更新密钥」行为 */
export function rotatePlatformApiKeyWithTest(id: string, body: import('./keyLoopTypes').RotateKeyRequest): Promise<ApiResponse<import('./keyLoopTypes').RotateKeyResult<PlatformItem>>> {
  return apiRequest(`/platforms/${encodeURIComponent(id)}/api-key`, { method: 'PUT', body });
}
export function rotateModelApiKeyWithTest(id: string, body: import('./keyLoopTypes').RotateKeyRequest): Promise<ApiResponse<import('./keyLoopTypes').RotateKeyResult<ModelItem>>> {
  return apiRequest(`/models/${encodeURIComponent(id)}/api-key`, { method: 'PUT', body });
}
export function rotateExchangeApiKeyWithTest(id: string, body: import('./keyLoopTypes').RotateKeyRequest): Promise<ApiResponse<import('./keyLoopTypes').RotateKeyResult<ExchangeItem>>> {
  return apiRequest(`/exchanges/${encodeURIComponent(id)}/api-key`, { method: 'PUT', body });
}
export function getRotationTest(id: string): Promise<ApiResponse<import('./keyLoopTypes').RotationTest>> {
  return apiRequest(`/key-rotation-tests/${encodeURIComponent(id)}`);
}
export function listRotationTests(params: { targetType?: import('./keyLoopTypes').KeyTargetType; targetId?: string; limit?: number }): Promise<ApiResponse<{ items: import('./keyLoopTypes').RotationTest[] }>> {
  return apiRequest('/key-rotation-tests', { query: params });
}
export function startRotationTest(body: import('./keyLoopTypes').StartRotationTestRequest): Promise<ApiResponse<{ rotationTestId: string }>> {
  return apiRequest('/key-rotation-tests', { method: 'POST', body });
}
export function getModelTests(modelId: string): Promise<ApiResponse<import('./keyLoopTypes').ModelTestsData>> {
  return apiRequest(`/models/${encodeURIComponent(modelId)}/tests`);
}
export function setModelProbe(modelId: string, enabled: boolean): Promise<ApiResponse<import('./keyLoopTypes').ProbeSettings>> {
  return apiRequest(`/models/${encodeURIComponent(modelId)}/probe`, { method: 'PUT', body: { enabled } });
}
/**
 * 运行一次型号测试：SSE 逐帧回调（start / delta / done / error）。
 * 与 draftAppCallerIntent 同一套鉴权头与 base；不走 apiRequest，因为它一次性读完响应拿不到流。
 */
export async function runModelTest(
  modelId: string,
  body: import('./keyLoopTypes').ModelTestRequest,
  onFrame: (frame: import('./keyLoopTypes').ModelTestFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const token = getToken();
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/models/${encodeURIComponent(modelId)}/tests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    onFrame({ type: 'error', code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : '网络请求失败，请稍后重试' });
    return;
  }
  applyRenewedToken(response, token);
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !response.body || !contentType.includes('text/event-stream')) {
    let message = `测试服务返回 ${response.status}，请稍后重试`;
    try {
      const payload = JSON.parse(await response.text()) as { error?: { code?: string; message?: string } };
      if (payload?.error?.message) message = payload.error.message;
      onFrame({ type: 'error', code: payload?.error?.code ?? 'MODEL_TEST_UNAVAILABLE', message });
    } catch {
      onFrame({ type: 'error', code: 'MODEL_TEST_UNAVAILABLE', message });
    }
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const line = chunk.split('\n').find((item) => item.startsWith('data:'));
      if (!line) continue;
      try {
        onFrame(JSON.parse(line.slice(5).trim()) as import('./keyLoopTypes').ModelTestFrame);
      } catch {
        /* 半帧或心跳，跳过 */
      }
    }
  }
}

// ───────────────────────────── 概览控制台 A3（B8 / F12）─────────────────────────────
export function getOverviewConsole(
  range: import('./overviewConsoleTypes').OverviewConsoleRange = '24h',
): Promise<ApiResponse<import('./overviewConsoleTypes').OverviewConsoleResponse>> {
  return apiRequest('/overview/console', { query: { range } });
}

export function getOverviewBucketDetail(
  from: string,
  to: string,
): Promise<ApiResponse<import('./overviewConsoleTypes').OverviewBucketDetail>> {
  return apiRequest('/overview/console/bucket-detail', { query: { from, to } });
}

// ───────────────────── 方案 A：多额度口袋组与 Bark 告警中心 ─────────────────────
export async function getPocketGroups(platformId?: string): Promise<ApiResponse<{ items: import('./types').PocketGroupItem[] }>> {
  return apiRequest('/pocket-groups', { query: { platformId } });
}

export async function createPocketGroup(body: import('./types').UpsertPocketGroupRequest): Promise<ApiResponse<import('./types').PocketGroupItem>> {
  return apiRequest('/pocket-groups', { method: 'POST', body });
}

export async function updatePocketGroup(id: string, body: import('./types').UpsertPocketGroupRequest): Promise<ApiResponse<import('./types').PocketGroupItem>> {
  return apiRequest(`/pocket-groups/${encodeURIComponent(id)}`, { method: 'PUT', body });
}

export async function recoverPocketSlot(id: string, slot: number): Promise<ApiResponse<import('./types').RecoverPocketSlotResult>> {
  return apiRequest(`/pocket-groups/${encodeURIComponent(id)}/pockets/${slot}/recover`, { method: 'POST' });
}

export async function deletePocketGroup(id: string): Promise<ApiResponse<{ deleted: boolean; id: string }>> {
  return apiRequest(`/pocket-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function getBarkAlertSettings(): Promise<ApiResponse<import('./types').BarkAlertSettings>> {
  return apiRequest('/bark-alerts');
}

export async function saveBarkAlertSettings(body: import('./types').SaveBarkAlertSettingsRequest): Promise<ApiResponse<import('./types').BarkAlertSettings>> {
  return apiRequest('/bark-alerts', { method: 'PUT', body });
}

export async function testBarkAlert(body: { kind: 'pocket_switch' | 'all_unavailable' | 'refill_recovered' | 'caller_anomaly'; deviceId?: string }): Promise<ApiResponse<import('./types').TestBarkAlertResult>> {
  return apiRequest('/bark-alerts/test', { method: 'POST', body });
}

export async function getFailoverReadiness(): Promise<ApiResponse<import('./types').FailoverReadinessResponse>> {
  return apiRequest('/governance/failover-readiness');
}

export async function runFailoverDrill(body?: { callerCode?: string }): Promise<ApiResponse<import('./types').FailoverDrillResult>> {
  return apiRequest('/governance/failover-drill', { method: 'POST', body: body ?? {} });
}

export async function getUnpricedModels(): Promise<ApiResponse<import('./types').UnpricedModelsResponse>> {
  return apiRequest('/usage/unpriced-models');
}

export async function applyReferencePrices(items: import('./types').ApplyReferencePriceItem[]): Promise<ApiResponse<import('./types').ApplyReferencePricesResult>> {
  return apiRequest('/usage/apply-reference-prices', { method: 'POST', body: { items } });
}
