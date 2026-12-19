/* 控制台 A3 用到的接口契约。
 * 标「已有」的沿用现网接口，只补字段；标「新增」的需要后端按 B 编号实现（见交付说明的待办清单）。
 * 约定：所有接口返回 { success, data, error }；完整上游密钥永不下发，只给头尾指纹。 */

export type KeyStatus = 'ok' | 'missing' | 'unreadable';
export type VerifyState = 'ok' | 'err' | 'unreadable' | 'missing';

export type ConsoleModel = {
  id: string;
  name: string | null;
  modelName: string;
  provider: string;
  capabilities: string[];
  protocol: string | null;
  /** null 表示未定价 */
  price: { input?: number; output?: number | null; cachedInput?: number | null; perCall?: number } | null;
  priceSource: string;
  priceStaleDays: number;
  keyMode: 'inherit' | 'own';
  /** 新增（B1）：继承时是供应方密钥指纹，专属时是模型自己的指纹 */
  keyFingerprint: string | null;
  authority: 'gateway' | 'pending';
  enabled: boolean;
  /** 新增（B7）：近 7 天调用、成功率、P95 */
  calls7d: number;
  successRate: number | null;
  p95Ms: number | null;
  imageGen: boolean;
  publicModels: string[];
  alert: string | null;
};
export type ProviderGroup = { provider: string; letter: string; tone: 'a' | 'b'; modelCount: number; keyStatus: KeyStatus; lastCall: string | null; alert: string | null; hiddenCount: number };
export type ModelsResponse = { total: number; providers: number; enabled: number; unpriced: number; pending: number; disabled: number; syncedAt: string; groups: ProviderGroup[]; models: ConsoleModel[] };

export type ConsoleProvider = {
  id: string; name: string; letter: string; tone: 'a' | 'b'; host: string;
  /** 已有：keyFingerprint / keyStatus（GET /gw/platforms，仅配置写权限可见指纹） */
  keyFingerprint: string | null; keyStatus: KeyStatus; keyRecordedAt: string | null; keyRecordedBy: string | null;
  /** 新增（B6）：最近一次鉴权验证 */
  verify: { state: VerifyState; text: string; at: string | null; ms: number | null };
  models: number; ownKeyModels: number; calls24h: number | null; successRate24h: number | null; status: 'on' | 'err' | 'new';
  keyHistory: Array<{ fingerprint: string; from: string; to: string | null; note: string }>;
};

export type KeyCheckStep = { id: 'connect' | 'auth' | 'models' | 'invoke'; label: string; state: 'ok' | 'err' | 'skip'; result: string; reason?: string; next?: string };
/** 新增（B2）：只验证不保存。候选密钥只在服务端内存使用，不落库、不写日志 */
export type KeyCheckResponse = { passed: boolean; elapsedMs: number; candidateFingerprint: string; steps: KeyCheckStep[] };

export type RotationTestItem = { model: string; state: 'ok' | 'err'; ms: number | null; status: number; reason?: string };
/** 新增（B3）：替换后后台测试。默认范围 = 近 7 天调用量前 10 的受影响型号；不做回滚、不保留旧密钥 */
export type RotationTest = { id: string; scope: 'top' | 'all'; total: number; done: number; passed: number; failed: number; elapsedMs: number; costUsd: number; coverage: string; oldFingerprint: string; newFingerprint: string; finished: boolean; items: RotationTestItem[] };

export type ModelTestResult = { status: number; firstTokenMs: number; totalMs: number; tokens: number; costUsd: number; text: string; requestId: string; keyFingerprint: string; route: string };
export type ModelTestHistoryItem = { trigger: string; state: 'ok' | 'err'; ms: number; at: string; detail?: string };

export type OverviewResponse = {
  range: string;
  kpis: Array<{ key: string; label: string; value: string; unit?: string; delta: string; tone?: 'ok' | 'err' | 'warn'; series: number[] }>;
  traffic: Array<{ ok: number; err: number }>;
  todos: Array<{ tone: 'err' | 'warn'; title: string; desc: string; when: string; to: string }>;
  recent: Array<{ time: string; caller: string; model: string; ok: boolean; result: string; ms: string; cost: string }>;
  distribution: Record<'caller' | 'model' | 'identity' | 'key', Array<{ name: string; pct: number }>>;
  trust: { priced: number; unpriced: number; unreconciled: number };
  health: { latencyMs: number; version: string; upstreams: Array<{ name: string; ok: boolean }> };
};

export type ServiceKey = {
  id: string; name: string; prefix: string; client: string | null; env: string | null; source: string; uses: string[]; protocols: number; scopes: string[];
  team: string; lastUsed: string; expires: string; status: 'ok' | 'soon' | 'idle' | 'legacy'; rotation: string; cidr: string; rpm: string; creator: string; createdAt: string;
};
export type ServiceKeysResponse = { total: number; valid: number; external: number; attention: number; expired: number; coverage: Array<{ label: string; ok: boolean }>; keys: ServiceKey[] };

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init });
  const body = await res.json() as { success: boolean; data: T; error?: { message?: string } };
  if (!body.success) throw new Error(body.error?.message ?? '请求失败，请稍后重试');
  return body.data;
}

export const a3Api = {
  /** 已有 GET /gw/models，补 keyFingerprint、calls7d、successRate、p95Ms、publicModels（B1、B7） */
  models: () => call<ModelsResponse>('/gw/models?view=console'),
  /** 已有 GET /gw/platforms，补 verify、keyRecordedAt、keyHistory（B6、B9） */
  providers: () => call<ConsoleProvider[]>('/gw/platforms?view=console'),
  /** 新增 B2 */
  checkKey: (providerId: string, scenario: string) => call<KeyCheckResponse>(`/gw/platforms/${providerId}/api-key/check`, { method: 'POST', body: JSON.stringify({ scenario }) }),
  /** 已有 PUT /gw/platforms/{id}/api-key，返回新增的 rotationTestId（B3） */
  replaceKey: (providerId: string, scope: 'top' | 'all') => call<{ rotationTestId: string }>(`/gw/platforms/${providerId}/api-key`, { method: 'PUT', body: JSON.stringify({ testScope: scope }) }),
  /** 新增 B3：轮询进度 */
  rotationTest: (id: string) => call<RotationTest>(`/gw/key-rotation-tests/${id}`),
  /** 新增 B5 */
  testModel: (modelId: string, body: { via: 'public' | 'direct'; preset: string; message: string }) => call<ModelTestResult>(`/gw/models/${encodeURIComponent(modelId)}/tests`, { method: 'POST', body: JSON.stringify(body) }),
  modelTests: (modelId: string) => call<ModelTestHistoryItem[]>(`/gw/models/${encodeURIComponent(modelId)}/tests`),
  /** 新增 B8 */
  overview: (range: string) => call<OverviewResponse>(`/gw/overview/console?range=${range}`),
  /** 已有 GET /gw/service-keys，补 attention 判定与团队名（B8） */
  serviceKeys: () => call<ServiceKeysResponse>('/gw/service-keys?view=console'),
};

export function fmtPrice(p: ConsoleModel['price']): { text: string; per?: string } | null {
  if (!p) return null;
  if (p.perCall != null) return { text: `$${p.perCall.toFixed(2)}`, per: '次' };
  return { text: `$${(p.input ?? 0).toFixed(2)}`, per: p.output == null ? '—' : `$${p.output.toFixed(2)}` };
}
export function fmtCalls(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
