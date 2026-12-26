/*
  上游密钥闭环（设计稿 DSN-7D11579A · llmgw/console-a3 · 后端待办 B1–B7、B9）前后端契约。

  约定：
  - 所有接口返回 { success, data, error }（与 api.ts 的 ApiResponse 一致），字段 camelCase；
  - 完整上游密钥永不下发浏览器，只给头尾指纹（GwApiKeyCrypto.Fingerprint，如 sk-proj-…7Q2f）；
    指纹只对有配置写权限（ConfigWrite）的角色返回，其余角色得到 null；
  - 候选密钥只在服务端内存里使用：不落库、不写日志、不进审计（审计只记指纹）；
  - 每一次真实上游调用都持久化脱敏证据（.claude/rules/external-response-audit.md），
    测试流量在请求记录里标为「密钥验证」（requestPurpose = 'key-verification'）或「型号测试」（'model-test'），
    不计入调用方预算、限额和用量统计；
  - 不做额外回滚、不保留旧密钥：未通过的线路交给公开模型现有的路由策略（优先级与故障切换）。
*/

export type KeyTargetType = 'platform' | 'model' | 'exchange';
export type KeyStatus = 'ok' | 'missing' | 'unreadable';
/** ok 验证通过；err 上游拒绝或调用失败；unreadable 密文解不开；missing 未配置；unknown 还没有验证记录 */
export type VerifyState = 'ok' | 'err' | 'unreadable' | 'missing' | 'unknown';

/** 最近一次鉴权验证（B6：每 30 分钟一次，只做连接与鉴权，不产生模型调用费用） */
export type KeyVerification = {
  state: VerifyState;
  /** 人话结论，例如「验证通过」「上游拒绝（403）」 */
  text: string;
  failureKind: string | null;
  httpStatus: number | null;
  at: string | null;
  elapsedMs: number | null;
  consecutiveFailures: number;
  trigger: 'schedule' | 'manual' | 'rotation' | null;
};

/** 轮换记录：只记录换过哪把密钥，不回滚、不保留旧密钥（B9，来源为操作审计，只含指纹） */
export type KeyHistoryEntry = {
  action: 'set' | 'rotate' | 'delete';
  fingerprint: string | null;
  previousFingerprint: string | null;
  at: string;
  actor: string | null;
  rotationTestId: string | null;
  /** 例如「测试 10 个型号，9 个通过」；没有测试时为 null */
  testSummary: string | null;
};

export type VerificationSchedule = { enabled: boolean; intervalMinutes: number; notifyAfterFailures: number; notify: string };

/** GET /gw/key-loop/providers 的单项（B1、B6、B7、B9） */
export type ProviderKeyOverview = {
  platformId: string;
  keyStatus: KeyStatus;
  keyFingerprint: string | null;
  keyRecordedAt: string | null;
  keyRecordedBy: string | null;
  verification: KeyVerification;
  modelCount: number;
  enabledModelCount: number;
  /** 继承供应方密钥的型号数（替换供应方密钥会影响到的型号） */
  inheritModelCount: number;
  ownKeyModelCount: number;
  calls24h: number;
  failed24h: number;
  successRate24h: number | null;
  lastCallAt: string | null;
  lastCallStatus24h?: string | null;
  lastCallHttpStatus24h?: number | null;
  keyHistory: KeyHistoryEntry[];
  verificationSchedule: VerificationSchedule;
};
export type ProviderKeyOverviewData = { items: ProviderKeyOverview[]; revealFingerprint: boolean; generatedAt: string };

/** GET /gw/key-loop/models 的单项（B1、B7） */
export type ModelKeyUsage = {
  modelId: string;
  keyMode: 'inherit' | 'own';
  /** 继承时是供应方密钥指纹，专属时是型号自己的指纹 */
  keyFingerprint: string | null;
  keyStatus: KeyStatus;
  calls7d: number;
  failed7d: number;
  successRate7d: number | null;
  p95Ms7d: number | null;
  /** 近 14 天按天统计，最后一项是今天（UTC+8 日界） */
  daily: Array<{ date: string; calls: number; failed: number }>;
  lastCallAt: string | null;
  topCallers: Array<{ name: string; calls: number; pct: number }>;
  /** 引用这个型号的公开模型 */
  publicModels: Array<{ id: string; publicId: string; enabled: boolean }>;
  /** 近 1 小时调用异常的人话说明（例如「近 1 小时 12 次失败（403）」），正常为 null */
  alert: string | null;
  probe: { enabled: boolean; intervalMinutes: number };
};
export type ModelKeyUsageData = { items: ModelKeyUsage[]; revealFingerprint: boolean; generatedAt: string };

/** GET /gw/key-loop/exchanges 的单项（F15：转接上游复用同一套指纹与验证） */
export type ExchangeKeyOverview = {
  exchangeId: string;
  keyStatus: KeyStatus;
  keyFingerprint: string | null;
  keyRecordedAt: string | null;
  keyRecordedBy: string | null;
  verification: KeyVerification;
  keyHistory: KeyHistoryEntry[];
};
export type ExchangeKeyOverviewData = { items: ExchangeKeyOverview[]; revealFingerprint: boolean; generatedAt: string };

/** 型号「变更记录」分页：来自操作审计，只含指纹 */
export type ModelChangeEntry = { action: string; summary: string; actor: string | null; at: string; success: boolean };

// ── 保存前四步验证（B2）─────────────────────────────────────────────

export type KeyCheckStepId = 'connect' | 'auth' | 'models' | 'invoke';
export type KeyCheckStep = {
  id: KeyCheckStepId;
  /** 连接上游 / 鉴权与额度 / 读取型号列表 / 试调用 */
  label: string;
  state: 'ok' | 'err' | 'skip' | 'warn';
  /** 结果短句，例如「182 ms」「覆盖 119 / 119 个启用型号」「401」「已跳过」 */
  result: string;
  elapsedMs: number | null;
  httpStatus: number | null;
  /** 失败原因（人话，不含上游原文） */
  reason: string | null;
  /** 下一步怎么做 */
  next: string | null;
};
export type ScopeEstimate = {
  count: number;
  /** 近 7 天这些型号占受影响型号调用量的百分比；没有调用数据时为 null */
  coveragePct: number | null;
  estSeconds: number;
  estCostUsd: number | null;
  modelNames: string[];
};
/** 保存后自动测试的范围估算：top = 近 7 天调用量前 10 的受影响启用型号；all = 全部受影响启用型号 */
export type RotationPlan = { top: ScopeEstimate; all: ScopeEstimate };
export type KeyCheckResult = {
  checkId: string;
  passed: boolean;
  elapsedMs: number;
  candidateFingerprint: string;
  steps: KeyCheckStep[];
  plan: RotationPlan | null;
};
/** POST /gw/{platforms|models|exchanges}/{id}/api-key/check 请求体；useStoredKey=true 时用当前保存的密钥（「测试」按钮） */
export type KeyCheckRequest = { apiKey?: string; useStoredKey?: boolean };

// ── 替换后自动测试（B3、B4）──────────────────────────────────────────

export type TestScope = 'top' | 'all';
export type RotationTestItem = {
  modelId: string;
  modelName: string;
  displayName: string | null;
  state: 'pending' | 'running' | 'ok' | 'err';
  httpStatus: number | null;
  elapsedMs: number | null;
  costUsd: number | null;
  failureKind: string | null;
  /** 人话原因（不含上游原文） */
  reason: string | null;
  next: string | null;
  requestId: string | null;
};
export type RotationTest = {
  id: string;
  targetType: KeyTargetType;
  targetId: string;
  targetName: string;
  scope: 'top' | 'all' | 'models';
  trigger: 'rotation' | 'manual';
  status: 'queued' | 'running' | 'finished' | 'failed';
  total: number;
  done: number;
  passed: number;
  failed: number;
  elapsedMs: number;
  costUsd: number | null;
  /** 例如「近 7 天调用量前 10 的型号，占调用的 92%」 */
  coverage: string;
  oldFingerprint: string | null;
  newFingerprint: string | null;
  actor: string | null;
  startedAt: string;
  finishedAt: string | null;
  items: RotationTestItem[];
};
/** PUT /gw/{platforms|models}/{id}/api-key 新增可选 testScope；缺省时保持原行为（不测试） */
export type RotateKeyRequest = { apiKey: string; testScope?: TestScope | 'none' };
export type RotateKeyResult<T> = T & { rotationTestId?: string | null };
/** POST /gw/key-rotation-tests：用当前保存的密钥发起测试（「测试全部启用型号」「重新测试」） */
export type StartRotationTestRequest = { targetType: KeyTargetType; targetId: string; scope: 'top' | 'all' | 'models'; modelIds?: string[] };

// ── 型号测试（B5、B6）────────────────────────────────────────────────

export type ModelTestVia = 'public' | 'direct';
export type ModelTestPreset = 'minimal' | 'stream' | 'tools' | 'vision' | 'custom';
export type ModelTestRequest = { via: ModelTestVia; preset: ModelTestPreset; message: string };
export type ModelTestResult = {
  id: string;
  requestId: string;
  state: 'ok' | 'err';
  httpStatus: number | null;
  firstTokenMs: number | null;
  totalMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  text: string;
  keyFingerprint: string | null;
  /** 例如「gpt-5.5 → OpenAI」或「直连 OpenAI」 */
  route: string;
  via: ModelTestVia;
  preset: ModelTestPreset;
  failureKind: string | null;
  reason: string | null;
  at: string;
};
/** POST /gw/models/{id}/tests 以 SSE 返回，每帧 data: <json> */
export type ModelTestFrame =
  | { type: 'start'; requestId: string; route: string; keyFingerprint: string | null }
  | { type: 'delta'; text: string }
  | { type: 'done'; result: ModelTestResult }
  | { type: 'error'; code: string; message: string; result?: ModelTestResult | null };
export type ModelTestHistoryItem = {
  id: string;
  trigger: 'manual' | 'rotation' | 'probe' | 'check';
  state: 'ok' | 'err';
  httpStatus: number | null;
  totalMs: number | null;
  at: string;
  requestId: string | null;
  via: ModelTestVia | null;
  detail: string | null;
};
export type ProbeSettings = {
  enabled: boolean;
  intervalMinutes: number;
  notifyAfterFailures: number;
  notify: string;
  estMonthlyCostUsd: number | null;
  lastRunAt: string | null;
  lastState: 'ok' | 'err' | null;
};
export type ModelTestsData = {
  items: ModelTestHistoryItem[];
  probe: ProbeSettings;
  /** 每种预设的预计调用次数与费用（未定价时 costUsd 为 null） */
  estimates: Record<ModelTestPreset, { calls: number; costUsd: number | null }>;
  retentionDays: number;
};

/** 第三方上游调用脱敏响应证据（GET /gw/key-loop/evidence，对应 external-response-audit 契约） */
export type UpstreamEvidenceItem = {
  id: string;
  correlationId: string;
  requestId: string;
  targetType: string;
  targetId: string;
  service: string;
  operation: string;
  attempt: number;
  method: string;
  redactedUrl: string;
  keyFingerprint: string | null;
  startedAt: string;
  endedAt: string;
  elapsedMs: number;
  receivedResponse: boolean;
  failureStage: string | null;
  httpStatus: number | null;
  contentType: string | null;
  upstreamRequestId: string | null;
  upstreamErrorCode: string | null;
  upstreamErrorType: string | null;
  redactedUpstreamReason: string | null;
  safeHeaders: Record<string, string>;
  bodySnapshot: string | null;
  originalBytes: number;
  truncated: boolean;
  truncateReason: string | null;
  parseSucceeded: boolean;
  fieldStates: Record<string, string>;
  failureKind: string | null;
  localConclusion: string;
  recoveryNextStep: string | null;
};
