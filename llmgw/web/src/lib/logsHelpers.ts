// OpenRouter 风格日志视图的自包含工具/注册表（移植自 prd-admin llmLogsView.helpers + protocolRegistry）。
// 注册表模式：列定义/时间段/指标/协议色集中一处，禁组件内 switch 硬编码。

import type { LlmLogListItem, RequestSpend, RouterTrace } from './types';

export const DASH = '—';

export const MODEL_FALLBACK_LABEL = '模型/模型池回退';
export const MODEL_FALLBACK_SCOPE = '模型解析回退记录；线路备用见路由尝试';

/** Nullable model-resolution flag; provider-route attempts are a separate fact. */
export function formatModelFallback(value?: boolean | null): string {
  return value == null ? '未记录' : value ? '是' : '否';
}

/** 测试流量用途的人话短标签：密钥验证 / 型号测试 */
export function requestPurposeLabel(purpose?: string | null): string | null {
  if (purpose === 'key-verification') return '密钥验证';
  if (purpose === 'model-test') return '型号测试';
  return null;
}

// ── 数值/时间格式化 ──
export function computeTokPerSec(outputTokens?: number | null, durationMs?: number | null): number | null {
  if (outputTokens == null || durationMs == null || durationMs <= 0) return null;
  const v = (outputTokens / durationMs) * 1000;
  if (!isFinite(v) || v <= 0) return null;
  return Math.round(v * 10) / 10;
}

export function fmtMs(ms?: number | null): string {
  if (ms == null || !isFinite(ms)) return DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

export function fmtCompact(n?: number | null): string {
  if (n == null) return DASH;
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}m`;
}

const CURRENCY_SYMBOL: Record<string, string> = { USD: '$', CNY: '¥', EUR: '€' };

/** 去掉小数尾部无意义的 0；带指数的科学计数法原样返回，避免裁掉指数位。 */
function trimZeros(text: string): string {
  if (text.includes('e') || text.includes('E')) return text;
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/**
 * 费用格式：符号前缀 + 有效位截断，而不是定长 8 位小数。
 * `USD 0.00509750`(14 字符) → `$0.005098`(9 字符)——列宽直接省一半，且小数位不再淹没量级。
 */
export function fmtCost(value?: number | null, currency?: string | null): string {
  if (value == null || !isFinite(value)) return DASH;
  const code = currency?.trim().toUpperCase() || '';
  const symbol = CURRENCY_SYMBOL[code] ?? (code ? `${code} ` : '');
  const abs = Math.abs(value);
  let amount: string;
  if (abs === 0) amount = '0';
  else if (abs >= 1) amount = value.toFixed(2);
  else if (abs >= 0.01) amount = trimZeros(value.toFixed(4));
  else {
    // 小额：保留 4 位有效数字，去掉尾部无意义的 0（0.00509750 → 0.005098）。
    // toPrecision 在极小值（如 1e-10）下会输出科学计数法 1.000e-10，
    // 此时绝不能裁尾零——那会把指数的 0 也吃掉，1.000e-10 变成 1.000e-1，金额差 9 个数量级。
    amount = trimZeros(value.toPrecision(4));
  }
  return `${symbol}${amount}`;
}

export function costKindLabel(kind?: string | null, provider?: string | null): string {
  switch (kind) {
    case 'provider_actual': return '供应商实际';
    case 'official_baseline_estimate':
      return provider?.toLowerCase().includes('apiyi')
        ? 'OpenAI 官方基准价估算，经 APIYI 调用'
        : '官方基准价估算';
    case 'provider_policy_estimate': return '供应商策略估算';
    case 'no_usage': return '无可计价用量';
    case 'unpriced': return '未计价';
    default: return '金额性质未知';
  }
}

/**
 * 金额列表和概览卡只需要一眼可扫的短标签；完整供应商语义仍由
 * `costKindLabel` 提供给 title 与审计详情，避免长说明抢过金额本身。
 */
export function costKindBadgeLabel(kind?: string | null, provider?: string | null): string {
  if (kind === 'official_baseline_estimate') return '官方基准价估算';
  return costKindLabel(kind, provider);
}

export function spendEvidence(spend?: RequestSpend | null) {
  if (!spend) return null;
  let label: string;
  switch (spend.source) {
    case 'reference': label = '公开价估算'; break;
    case 'channel_reference': label = '模型参考价'; break;
    case 'speech_reference':
      label = spend.reason && /(每小时|分钟)/.test(spend.reason) ? '按时长估算' : '按字符估算';
      break;
    case 'speech_pending': label = '待核对用量'; break;
    case 'reference_upper': label = '按较高价估算'; break;
    case 'reported': label = '上游金额'; break;
    case 'snapshot': label = '请求时估算'; break;
    case 'no_usage': label = '无可计价用量'; break;
    case 'currency': label = '原币单列'; break;
    case 'tier': label = '待补档位价'; break;
    case 'usage_conflict': label = '用量待核对'; break;
    default: label = '待补价';
  }
  const unit = spend.usd != null ? 'USD' : 'CNY';
  const value = spend.usd ?? spend.cny;
  const schedule = spend.source === 'speech_reference'
    ? (spend.usd != null ? 'OpenAI 语音参考价' : '豆包语音按量价')
    : spend.usd == null && spend.cny != null
      ? '厂商公开价'
      : 'OpenAI Standard';
  return {
    label,
    title: [spend.reason, spend.referenceDate && schedule + ' · ' + spend.referenceDate,
      value != null ? value.toLocaleString('en-US', { maximumFractionDigits: 12 }) + ' ' + unit : null]
      .filter(Boolean).join(' · '),
    amount: value == null ? null : fmtCost(value, unit),
  };
}

export function fmtShortTime(iso?: string | null): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return DASH;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDate(iso?: string | null): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return DASH;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ── 时间范围段控 ──
export interface TimeRangePreset {
  key: string;
  label: string;
  days: number;
}
export const TIME_RANGE_PRESETS: TimeRangePreset[] = [
  { key: '1d', label: '今天', days: 1 },
  { key: '7d', label: '近 7 天', days: 7 },
  { key: '30d', label: '近 30 天', days: 30 },
];

export function rangeFromPreset(days: number, now = Date.now()): { from: string; to: string } {
  const to = new Date(now);
  const from = new Date(now - days * 24 * 60 * 60 * 1000);
  return { from: from.toISOString(), to: to.toISOString() };
}

// ── 状态徽章配色（走 token 变量值）──
export function statusBadgeStyle(
  status?: string | null,
  statusCode?: number | null,
): { label: string; color: string; bg: string; quiet?: boolean } {
  const code = statusCode ?? 0;
  // 成功是绝大多数行的常态，给它一枚亮绿底 chip 等于让整屏最刺眼的东西恰好是
  // 「一切正常」。风格调性原则 4 说得很直白：只有异常才配拥有视觉噪音。
  // 成功保留文字（用户仍要能读到 200），但降成一句普通小字，不占底色。
  if (status === 'succeeded' || (code >= 200 && code < 300))
    return { label: code ? String(code) : '成功', color: 'var(--text-muted)', bg: 'transparent', quiet: true };
  if (status === 'failed' || code >= 400)
    return { label: code ? String(code) : '失败', color: 'var(--err)', bg: 'var(--err-bg)' };
  if (status === 'unknown') return { label: '结果未知', color: 'var(--warn)', bg: 'var(--warn-bg)' };
  if (status === 'running') return { label: '进行中', color: 'var(--info)', bg: 'var(--info-bg)' };
  if (status === 'cancelled') return { label: '已取消', color: 'var(--text-muted)', bg: 'rgba(148,163,184,0.15)' };
  return { label: status || DASH, color: 'var(--text-muted)', bg: 'rgba(148,163,184,0.15)' };
}

/**
 * 模型列要显示的短名：去掉厂商命名空间前缀（`deepseek-ai/DeepSeek-V4-Fast` → `DeepSeek-V4-Fast`）。
 *
 * 由来：这一列宽 158px，而一整屏的模型往往同属一个命名空间，于是每一行都被截成
 * `deepseek-ai/Dee…`——**截断点落在公共前缀里，整列的信息量归零**，光看列表分不出
 * 任何两行。Provider 已经单独成列，厂商信息不必在模型列再占一次位置。
 * 完整标识不丢：hover 卡片的标题与单元格 title 仍给全量 slug。
 */
export function shortModelName(raw?: string | null): string {
  if (!raw) return DASH;
  const slash = raw.lastIndexOf('/');
  if (slash < 0 || slash === raw.length - 1) return raw;
  return raw.slice(slash + 1);
}

/** 日志的型号来自这次解析的上游，公开标识只用于回查路由，不从业务名猜测型号。 */
export function upstreamModelName(item: Pick<LlmLogListItem, 'model' | 'provider'> & { routerTrace?: RouterTrace | null }): string {
  if (item.provider === 'gateway-auth') return '';
  const actual = item.routerTrace?.actualModel?.trim() || item.model?.trim();
  return actual && actual !== DASH ? actual : '';
}

/** 从日志出发必须保留型号的来源，避免配置中同名的公开路由遮住实际型号。 */
export function requestModelQuery(model: string, item?: Pick<LlmLogListItem, 'logicalModelId' | 'platformId' | 'offeringId'>) {
  const query = new URLSearchParams({ model, modelSource: 'request' });
  if (item?.logicalModelId) query.set('logicalModelId', item.logicalModelId);
  if (item?.logicalModelId && item.offeringId) query.set('requestOfferingId', item.offeringId);
  if (item?.platformId) query.set('platformId', item.platformId);
  return query;
}

/**
 * App 列/抽屉里显示的 App 名。
 *
 * 2026-08-14 去掉了这里原有的 `G-` 前缀：它是纯展示层凭空加的两个字符，
 * 后端 appCallerCode 里没有、`appDetailsHref` 也用原始 code，既没有文档解释
 * 也没有契约断言依赖它。代价却很实在——App 列本就放不下
 * `product-agent.marketing-consult::chat`，前缀再白占两格；更糟的是同一个 App
 * 在不同渲染点有的带前缀有的不带（业务请求视图带、会话视图不带），
 * 而实体图标的颜色是按名字哈希出来的，于是同一个 App 在两处是两种颜色。
 *
 * 这段逻辑此前在 6 个文件里各抄了一遍（判据分裂）。展示名的口径收敛到这里，
 * 以后要改前缀/大小写/截断只动一处。
 */
export function appDisplayName(item: {
  appCallerCode?: string | null;
  appCallerCodeDisplayName?: string | null;
  appCallerTitle?: string | null;
}): string {
  const code = item.appCallerCode?.trim();
  const displayName = [item.appCallerCodeDisplayName, item.appCallerTitle]
    .map(value => value?.trim())
    .find(value => value && value.toLowerCase() !== code?.toLowerCase());
  return displayName || code || '未知调用方';
}

// ── 仅注册后端有真实数据来源的视图 ──
export type LogsSubTab = 'generations' | 'upstream' | 'sessions';
export const LOGS_SUBTABS: { key: LogsSubTab; label: string }[] = [
  { key: 'generations', label: '业务请求' },
  { key: 'upstream', label: '上游调用' },
  { key: 'sessions', label: '会话' },
];

// ── 列定义（注册表）──
export interface ColumnDef {
  key: string;
  label: string;
  width: string;
  align?: 'left' | 'right' | 'center';
  tip?: string;
  tipIcon?: 'i' | '?';
  required?: boolean;
  defaultVisible?: boolean;
}

export const GENERATIONS_COLUMNS: ColumnDef[] = [
  // 任务与单条共用列宽。供应商已与模型图标联合展示，默认省略独立供应商列（列设置仍可按需恢复）；
  // 最小列宽总和收敛至 928px 以内，确保 1280/1440/1920 桌面均无横滚且状态列与齿轮设置零碰擦。
  { key: 'date', label: '时间', width: 'minmax(92px, 0.92fr)', required: true },
  { key: 'generation', label: '请求 ID', width: 'minmax(140px, 1.4fr)', defaultVisible: false },
  { key: 'app', label: '调用方', width: 'minmax(152px, 2.2fr)', tip: '点击查看 appCaller 摘要与治理入口' },
  { key: 'model', label: '模型', width: 'minmax(162px, 2.25fr)' },
  { key: 'provider', label: '供应商', width: 'minmax(88px, 0.95fr)', defaultVisible: false },
  { key: 'input', label: '输入', width: 'minmax(56px, 0.68fr)' },
  { key: 'output', label: '输出', width: 'minmax(58px, 0.72fr)' },
  {
    key: 'cost',
    label: '金额',
    width: 'minmax(84px, 0.95fr)',
    tip: '默认按公开价估算（有上游回报金额时优先显示上游金额）；仅未计价、无用量或待核对行会单独标出，悬停或点开详情可查看完整计价口径。',
    tipIcon: '?',
  },
  { key: 'usage', label: '用途', width: 'minmax(80px, 0.84fr)', defaultVisible: false },
  { key: 'speed', label: '速度 / 耗时', width: 'minmax(82px, 0.92fr)' },
  { key: 'finish', label: '结束原因', width: 'minmax(84px, 0.88fr)', defaultVisible: false },
  { key: 'user', label: '客户端用户', width: 'minmax(112px, 1.2fr)', defaultVisible: false },
  { key: 'status', label: '状态', width: 'minmax(74px, 0.76fr)', align: 'right', required: true },
];

export const UPSTREAM_COLUMNS: ColumnDef[] = [
  { key: 'date', label: '时间', width: '1.4fr', required: true },
  { key: 'operation', label: '操作', width: '1fr', required: true, tip: '区分业务提交、状态查询、下载、取消与探活' },
  { key: 'model', label: '模型', width: '1.6fr' },
  { key: 'provider', label: '最终 Provider', width: '1.3fr' },
  { key: 'genId', label: '请求 ID', width: '1.8fr' },
  { key: 'status', label: '状态', width: '0.8fr', align: 'center' },
  { key: 'attempts', label: '尝试次数', width: '0.8fr', align: 'center', tip: '未记录每次重试历史，仅有最终回退标记' },
  { key: 'fallback', label: MODEL_FALLBACK_LABEL, width: '0.9fr', tip: MODEL_FALLBACK_SCOPE },
  { key: 'latency', label: '耗时', width: '0.9fr', align: 'right' },
];

export const SESSIONS_COLUMNS: ColumnDef[] = [
  { key: 'date', label: '时间', width: '1.6fr', required: true },
  { key: 'sessionId', label: '会话 ID', width: '1.8fr' },
  { key: 'app', label: '应用', width: '1.4fr' },
  { key: 'primaryModel', label: '主要模型', width: '1.5fr' },
  { key: 'primaryProvider', label: '主要 Provider', width: '1.3fr' },
  { key: 'supporting', label: '辅助模型', width: '1.6fr' },
  { key: 'requests', label: '请求数', width: '0.8fr', align: 'right' },
];

export type LogTableDensity = 'compact' | 'balanced' | 'comfortable';

export type LogTablePreferences = {
  visibleKeys: string[];
  order: string[];
  density: LogTableDensity;
};

export const LOG_TABLE_DENSITIES: Array<{
  key: LogTableDensity;
  label: string;
  description: string;
  rowHeight: number;
}> = [
  { key: 'compact', label: '紧凑', description: '同屏查看更多请求', rowHeight: 40 },
  { key: 'balanced', label: '均衡', description: '信息密度与可读性平衡', rowHeight: 46 },
  { key: 'comfortable', label: '舒适', description: '增加行间距，便于阅读', rowHeight: 54 },
];

export function defaultLogTablePreferences(columns: ColumnDef[]): LogTablePreferences {
  const keys = columns.map((column) => column.key);
  const visibleKeys = columns
    .filter((column) => column.defaultVisible !== false)
    .map((column) => column.key);
  return { visibleKeys, order: keys, density: 'balanced' };
}

export function normalizeLogTablePreferences(
  columns: ColumnDef[],
  value?: Partial<LogTablePreferences> | null,
): LogTablePreferences {
  const keys = columns.map((column) => column.key);
  const keySet = new Set(keys);
  const requiredKeys = columns.filter((column) => column.required).map((column) => column.key);
  const ordered = (value?.order ?? []).filter((key) => keySet.has(key));
  const order = [...ordered, ...keys.filter((key) => !ordered.includes(key))];
  const requestedVisible = (value?.visibleKeys ?? defaultLogTablePreferences(columns).visibleKeys)
    .filter((key) => keySet.has(key));
  const visibleKeys = Array.from(new Set([...requestedVisible, ...requiredKeys]));
  const density = LOG_TABLE_DENSITIES.some((item) => item.key === value?.density)
    ? value!.density as LogTableDensity
    : 'balanced';
  return { visibleKeys, order, density };
}

export function resolveLogTableColumns(columns: ColumnDef[], preferences: LogTablePreferences): ColumnDef[] {
  const byKey = new Map(columns.map((column) => [column.key, column]));
  return preferences.order
    .filter((key) => preferences.visibleKeys.includes(key))
    .map((key) => byKey.get(key))
    .filter((column): column is ColumnDef => Boolean(column));
}

export type LogViewportTier = 'wide' | 'compact' | 'tight' | 'narrow';

/** 中窄视口下默认收起的次级列，避免 1120/900px 窗口里金额与状态列被挤出或被设置齿轮遮挡。 */
export function tierDefaultHiddenColumnKeys(tableKey: LogsSubTab, tier: LogViewportTier): string[] {
  if (tableKey === 'generations') {
    if (tier === 'narrow') return ['status', 'input', 'output', 'provider', 'speed'];
    if (tier === 'tight') return ['input', 'output', 'provider', 'speed'];
    if (tier === 'compact') return ['input', 'output'];
    return [];
  }
  if (tier === 'narrow' && tableKey !== 'sessions') return ['status'];
  return [];
}

/** 结合当前视口档位与用户在齿轮中手动显露的列，给出表格与设置面板共用的有效可见偏好。 */
export function effectiveLogTablePreferences(
  preferences: LogTablePreferences,
  tableKey: LogsSubTab,
  tier: LogViewportTier,
  tierRevealedKeys: string[],
): LogTablePreferences {
  const revealed = new Set(tierRevealedKeys);
  const hidden = new Set(
    tierDefaultHiddenColumnKeys(tableKey, tier).filter((key) => !revealed.has(key)),
  );
  if (hidden.size === 0) return preferences;
  return {
    ...preferences,
    visibleKeys: preferences.visibleKeys.filter((key) => !hidden.has(key)),
  };
}

/**
 * 将用户在齿轮面板中的增量变更同步到持久化偏好与当前档位显露集合：
 * - 在中窄屏重新勾选被档位默认隐藏的列时，立即显露该列并保留持久化；
 * - 取消勾选其它列时，不误删当前档位未展开列的宽屏持久化状态。
 */
export function applyResponsiveLogTablePreferenceChange(
  columns: ColumnDef[],
  persisted: LogTablePreferences,
  effectiveBefore: LogTablePreferences,
  nextFromSettings: LogTablePreferences,
  tableKey: LogsSubTab,
  tier: LogViewportTier,
  tierRevealedKeys: string[],
): { persisted: LogTablePreferences; tierRevealedKeys: string[] } {
  const tierOverrideable = new Set(tierDefaultHiddenColumnKeys(tableKey, tier));
  const beforeSet = new Set(effectiveBefore.visibleKeys);
  const afterSet = new Set(nextFromSettings.visibleKeys);
  const added = nextFromSettings.visibleKeys.filter((key) => !beforeSet.has(key));
  const removed = effectiveBefore.visibleKeys.filter((key) => !afterSet.has(key));

  const nextRevealed = new Set(tierRevealedKeys);
  for (const key of added) {
    if (tierOverrideable.has(key)) nextRevealed.add(key);
  }
  for (const key of removed) {
    nextRevealed.delete(key);
  }

  const nextPersistedVisible = new Set(persisted.visibleKeys);
  for (const key of added) nextPersistedVisible.add(key);
  for (const key of removed) nextPersistedVisible.delete(key);

  return {
    persisted: normalizeLogTablePreferences(columns, {
      ...nextFromSettings,
      visibleKeys: Array.from(nextPersistedVisible),
    }),
    tierRevealedKeys: Array.from(nextRevealed),
  };
}

/**
 * 计算日志筛选浮层的视口与内容区安全坐标（fixed）：
 * 桌面端右缘对齐整个操作组并严格钳制在可见内容区内，防止 900–1120px 展开侧栏时左侧越界或被 .lg-console-content 裁切；
 * 移动端（< 768px）占满安全边距内视口宽度。
 */
export function computeLogsFilterPanelPosition(opts: {
  triggerBottom: number;
  anchorRight: number;
  viewportWidth: number;
  viewportHeight: number;
  contentLeft?: number;
  contentRight?: number;
  margin?: number;
  maxWidth?: number;
}): { top: number; left: number; width: number; maxHeight: number } {
  const margin = opts.margin ?? 12;
  const maxWidth = opts.maxWidth ?? 720;
  const vw = Math.max(280, opts.viewportWidth || 1024);
  const vh = Math.max(320, opts.viewportHeight || 768);
  const isDesktop = vw >= 768;
  const safeLeft = isDesktop && opts.contentLeft != null
    ? Math.max(margin, Math.round(opts.contentLeft) + 8)
    : margin;
  const safeRight = isDesktop && opts.contentRight != null
    ? Math.min(vw - margin, Math.round(opts.contentRight) - 8)
    : vw - margin;
  const availableWidth = Math.max(240, safeRight - safeLeft);
  const width = Math.min(maxWidth, availableWidth);
  const targetRight = isDesktop
    ? Math.min(safeRight, Math.max(safeLeft + width, Math.round(opts.anchorRight)))
    : safeRight;
  const left = Math.round(Math.max(safeLeft, Math.min(targetRight - width, safeRight - width)));
  const top = Math.round(Math.max(margin, Math.min(opts.triggerBottom + 8, vh - 200)));
  const maxHeight = Math.max(180, Math.min(Math.round(vh * 0.65), vh - top - margin));
  return { top, left, width, maxHeight };
}

export function userLabel(it: LlmLogListItem): string {
  return (it.displayName || it.username || it.userId || DASH) as string;
}

// ── 协议 chip 注册表 ──
export interface ProtocolMeta {
  label: string;
  color: string;
  bg: string;
}

const PROTOCOL_REGISTRY: Record<string, ProtocolMeta> = {
  openai: { label: 'OpenAI', color: '#34d399', bg: 'rgba(52,211,153,0.14)' },
  claude: { label: 'Claude', color: '#c084fc', bg: 'rgba(192,132,252,0.16)' },
  exchange: { label: 'Exchange', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  gemini: { label: 'Gemini', color: '#60a5fa', bg: 'rgba(96,165,250,0.16)' },
  'gemini-native': { label: 'Gemini', color: '#60a5fa', bg: 'rgba(96,165,250,0.16)' },
};

const PROTOCOL_FALLBACK: ProtocolMeta = { label: '', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };

export function getProtocolMeta(protocol?: string | null): ProtocolMeta | null {
  if (!protocol || !protocol.trim()) return null;
  const key = protocol.trim().toLowerCase();
  const hit = PROTOCOL_REGISTRY[key];
  if (hit) return hit;
  return { ...PROTOCOL_FALLBACK, label: protocol.trim() };
}

// ── 请求生命周期派生（治"不知道没发送还是没收到"）──
export interface LifecycleInfo {
  key: string;
  label: string;
  color: string;
  bg: string;
  pulse?: boolean;
}

const SENT_NO_FIRSTBYTE_SECONDS = 20;

export function deriveLifecycle(it: {
  status?: string | null;
  startedAt?: string | null;
  firstByteAt?: string | null;
  endedAt?: string | null;
}): LifecycleInfo {
  const status = it.status || '';
  if (status === 'unknown') return { key: 'unknown', label: '结果未知', color: 'var(--warn)', bg: 'var(--warn-bg)' };
  if (status === 'succeeded') return { key: 'completed', label: '已完成', color: '#34d399', bg: 'rgba(52,211,153,0.15)' };
  if (status === 'failed') return { key: 'failed', label: '失败', color: '#f87171', bg: 'rgba(248,113,113,0.15)' };
  if (status === 'cancelled') return { key: 'cancelled', label: '已取消', color: '#94a3b8', bg: 'rgba(148,163,184,0.15)' };
  // blackhole = 日志写入失败：请求仍照常发起，但完整结果未被可靠记录。标"记录降级"而非"未发出"。
  if (status === 'blackhole') return { key: 'blackhole', label: '记录降级', color: '#fb7185', bg: 'rgba(251,113,133,0.18)' };
  if (status === 'running') {
    if (it.firstByteAt) return { key: 'receiving', label: '接收中', color: '#60a5fa', bg: 'rgba(96,165,250,0.16)', pulse: true };
    const startedMs = it.startedAt ? Date.parse(it.startedAt) : NaN;
    const elapsedSec = isNaN(startedMs) ? 0 : (Date.now() - startedMs) / 1000;
    if (elapsedSec >= SENT_NO_FIRSTBYTE_SECONDS)
      return { key: 'sent-no-response', label: '已发·等响应', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)', pulse: true };
    return { key: 'sending', label: '发送中', color: '#a5b4fc', bg: 'rgba(165,180,252,0.16)', pulse: true };
  }
  return { key: status || 'unknown', label: status || DASH, color: '#94a3b8', bg: 'rgba(148,163,184,0.14)' };
}

/** 仅根据网关记录的错误码给出处置建议，不能从 HTTP 429 推断限流范围。 */
export function gatewayRejection(item: Pick<LlmLogListItem, 'provider' | 'error' | 'statusCode'>) {
  if (item.provider !== 'gateway-auth' || item.statusCode !== 429) return null;
  switch (item.error) {
    case 'APP_CALLER_RATE_LIMITED':
    case 'TENANT_RATE_LIMITED':
    case 'GATEWAY_SAFETY_LIMITED':
    case 'AUTOMATIC_CONSUMPTION_LIMITED':
      return { label: '已限流', hint: '请求频率超过网关上限。请在请求预警中核对限流范围和恢复时间，管理员可临时放开。' };
    case 'TASK_PERMIT_EXHAUSTED':
      return { label: '任务受限', hint: '任务执行次数已达上限或授权已失效。请核对任务范围和授权，放开请求频率无法恢复此任务。' };
    case 'GATEWAY_KEY_RATE_LIMITED':
      return { label: '密钥限流', hint: '已达到服务密钥的请求频率上限。请核对密钥配置，调用方和租户放开不影响此限制。' };
    case 'GATEWAY_REQUEST_REJECTED':
      return { label: '429', hint: '网关已拒绝请求，原记录未细分原因。请核对同一时间的预警和任务授权。' };
    default: return null;
  }
}

/** 请求详情抽屉用：将网关准入阶段（gateway-auth）的机器拦截码翻译为普通人可读的中文原因与下一步动作。 */
export function describeGatewayAuthDetail(item: Pick<LlmLogListItem, 'provider' | 'error' | 'statusCode'>): string | null {
  if (item.provider !== 'gateway-auth') return null;
  const from429 = gatewayRejection(item);
  if (from429) return from429.hint;
  const code = (item.error || '').trim();
  switch (code) {
    case 'TASK_EXECUTION_LEASE_INVALID':
      return '网关准入保护拦截（未发往上游、0 计费）：所属后台任务已完成、已取消，或 45 秒执行租约已到期；通常由远程执行器在任务收尾后的残留重试触发。若任务非预期中断，请从原业务入口重新发起。';
    case 'TASK_PERMIT_REQUIRED':
    case 'TASK_PERMIT_INVALID':
    case 'TASK_PERMIT_MISMATCH':
    case 'TASK_PERMIT_RUN_DENIED':
    case 'TASK_PERMIT_CALLER_DENIED':
    case 'TASK_PERMIT_SUBJECT_DENIED':
    case 'TASK_PERMIT_SCOPE_DENIED':
    case 'TASK_PERMIT_DEPLOYMENT_DENIED':
    case 'GATEWAY_INVOCATION_NOT_AUTHORIZED':
      return '网关任务许可拦截（未发往上游、0 计费）：当前任务的执行许可已过期、跨环境不匹配或超出授权调用方范围；请从正常业务入口重新发起任务。';
    case 'GATEWAY_RUNTIME_TASK_BUDGET_EXCEEDED':
    case 'TASK_BUDGET_POLICY_REQUIRED':
    case 'GATEWAY_TASK_BUDGET_PHYSICAL_ADMISSION_REQUIRED':
      return '网关任务预算保护拦截（未发往上游、0 计费）：单次任务金额已触达预算上限或缺少金额预占；请核对任务预算设置。';
    case 'APP_CALLER_NOT_FOUND':
      return '网关路由拦截（HTTP 404）：该调用方编码尚未登记，请先在「调用方」或接入向导中核对调用方配置。';
    case 'MULTIPART_REF_NOT_FOUND':
      return '网关参数拦截（HTTP 404）：请求引用的分片或临时附件已过期或不存在，请重新上传后重试。';
    default:
      if (item.statusCode === 404) {
        return '网关路由拦截（HTTP 404，未发往上游）：请求的接口路径、公开模型标识或绑定目标不存在；请核对调用方绑定的模型池与模型名。';
      }
      if (item.statusCode === 401 || item.statusCode === 403) {
        return '网关鉴权拦截（未发往上游、0 计费）：接入密钥或短期运行凭据已失效、已撤销或无权访问当前调用方与模型。';
      }
      return null;
  }
}
