// OpenRouter 风格大模型日志页 —— 自包含工具/注册表（不依赖 LlmLogsPage 内部）。
// 注册表模式（frontend-architecture.md）：列定义/时间段/指标卡集中一处，禁组件内 switch。

import type { LlmRequestLogListItem } from '@/types/admin';

export const DASH = '—';

/** tok/s = outputTokens / durationMs * 1000；不可算返回 null */
export function computeTokPerSec(outputTokens?: number | null, durationMs?: number | null): number | null {
  if (outputTokens == null || durationMs == null || durationMs <= 0) return null;
  const v = (outputTokens / durationMs) * 1000;
  if (!isFinite(v) || v <= 0) return null;
  return Math.round(v * 10) / 10;
}

/** 首字延时 ms = firstByteAt - startedAt */
export function computeTtfbMs(startedAt?: string | null, firstByteAt?: string | null): number | null {
  if (!startedAt || !firstByteAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(firstByteAt);
  if (isNaN(a) || isNaN(b) || b < a) return null;
  return b - a;
}

/** 紧凑毫秒/秒 */
export function fmtMs(ms?: number | null): string {
  if (ms == null || !isFinite(ms)) return DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

/** 紧凑数字（token 数）：1.2k / 12k */
export function fmtCompact(n?: number | null): string {
  if (n == null) return DASH;
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}m`;
}

/** 本地短时间 MM-DD HH:mm */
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

// ── 时间范围段控（写 from/to 到查询）──
export interface TimeRangePreset { key: string; label: string; days: number; }
export const TIME_RANGE_PRESETS: TimeRangePreset[] = [
  { key: '1d', label: '今天', days: 1 },
  { key: '7d', label: '近 7 天', days: 7 },
  { key: '30d', label: '近 30 天', days: 30 },
];

export function rangeFromPreset(days: number): { from: string; to: string } {
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  return { from: from.toISOString(), to: to.toISOString() };
}

// ── 状态徽章配色 ──
export function statusBadgeStyle(status?: string | null, statusCode?: number | null): { label: string; color: string; bg: string } {
  const code = statusCode ?? 0;
  if (status === 'succeeded' || (code >= 200 && code < 300)) return { label: code ? String(code) : '成功', color: 'var(--semantic-success-text)', bg: 'var(--semantic-success-soft)' };
  if (status === 'failed' || code >= 400) return { label: code ? String(code) : '失败', color: 'var(--semantic-danger-text)', bg: 'var(--semantic-danger-soft)' };
  if (status === 'running') return { label: '进行中', color: 'var(--semantic-info-text)', bg: 'var(--semantic-info-soft)' };
  if (status === 'cancelled') return { label: '已取消', color: 'var(--text-muted)', bg: 'var(--nested-block-bg)' };
  return { label: status || DASH, color: 'var(--text-muted)', bg: 'var(--nested-block-bg)' };
}

// ── 子 tab ──
export type LogsSubTab = 'generations' | 'upstream' | 'sessions' | 'apps';
export const LOGS_SUBTABS: { key: LogsSubTab; label: string }[] = [
  { key: 'generations', label: '每次调用' },
  { key: 'upstream', label: '上游请求' },
  { key: 'sessions', label: '会话' },
  { key: 'apps', label: '按应用' },
];

// ── 成功率配色（注册表：低于 80% 橙、低于 50% 红，否则绿）──
// frontend-architecture.md 注册表模式：着色逻辑集中一处，禁组件内散落阈值判断。
export interface SuccessRateStyle { color: string; bg: string }
const SUCCESS_RATE_THRESHOLDS: { max: number; color: string; bg: string }[] = [
  { max: 0.5, color: 'var(--semantic-danger-text)', bg: 'var(--semantic-danger-soft)' },
  { max: 0.8, color: 'var(--semantic-warning-text)', bg: 'var(--semantic-warning-soft)' },
  { max: Infinity, color: 'var(--semantic-success-text)', bg: 'var(--semantic-success-soft)' },
];

export function successRateStyle(rate?: number | null): SuccessRateStyle {
  const r = rate == null || !isFinite(rate) ? 1 : rate;
  const hit = SUCCESS_RATE_THRESHOLDS.find((t) => r < t.max) ?? SUCCESS_RATE_THRESHOLDS[SUCCESS_RATE_THRESHOLDS.length - 1];
  return { color: hit.color, bg: hit.bg };
}

/** 成功率 0-1 → 百分比文案 */
export function fmtRate(rate?: number | null): string {
  if (rate == null || !isFinite(rate)) return DASH;
  return `${(rate * 100).toFixed(rate >= 0.995 || rate <= 0.005 ? 0 : 1)}%`;
}

// ── 列定义（注册表）。render 返回字符串或 {chip} 由组件解释 ──
export interface ColumnDef {
  key: string;
  label: string;
  /** flex 基准宽度（用 minmax 网格） */
  width: string;
  align?: 'left' | 'right' | 'center';
  /** 列头 tooltip（对「—」列注明原因） */
  tip?: string;
}

// 每次调用
export const GENERATIONS_COLUMNS: ColumnDef[] = [
  { key: 'date', label: '时间', width: '1.4fr' },
  { key: 'latency', label: '耗时', width: '0.8fr' },
  { key: 'model', label: '模型', width: '1.6fr' },
  { key: 'provider', label: '平台', width: '1.2fr' },
  { key: 'app', label: '应用', width: '1.8fr' },
  { key: 'input', label: '输入', width: '0.7fr', align: 'right' },
  { key: 'output', label: '输出', width: '0.7fr', align: 'right' },
  { key: 'usage', label: '类型', width: '0.9fr', tip: '对话、识图、生图等' },
  { key: 'speed', label: '速度', width: '0.8fr', align: 'right', tip: '每秒输出多少 token' },
  { key: 'finish', label: '结束原因', width: '0.8fr', tip: '旧日志没有记录时显示 —' },
  { key: 'user', label: '谁用的', width: '1.1fr' },
  { key: 'stream', label: '流式', width: '0.6fr', align: 'center', tip: '旧日志没有记录时显示 —' },
];

// 上游请求
export const UPSTREAM_COLUMNS: ColumnDef[] = [
  { key: 'date', label: '时间', width: '1.4fr' },
  { key: 'model', label: '模型', width: '1.6fr' },
  { key: 'provider', label: '最终平台', width: '1.3fr' },
  { key: 'genId', label: '请求编号', width: '1.8fr' },
  { key: 'status', label: '状态', width: '0.8fr', align: 'center' },
  { key: 'fallback', label: '是否降级', width: '0.9fr' },
  { key: 'latency', label: '耗时', width: '0.9fr', align: 'right' },
];

// 会话
export const SESSIONS_COLUMNS: ColumnDef[] = [
  { key: 'date', label: '时间', width: '1.6fr' },
  { key: 'sessionId', label: '会话编号', width: '1.8fr' },
  { key: 'app', label: '应用', width: '1.4fr' },
  { key: 'primaryModel', label: '主要模型', width: '1.5fr' },
  { key: 'primaryProvider', label: '主要平台', width: '1.3fr' },
  { key: 'supporting', label: '其他模型', width: '1.6fr' },
  { key: 'requests', label: '次数', width: '0.8fr', align: 'right' },
];

export function userLabel(it: LlmRequestLogListItem): string {
  return (it.displayName || it.username || it.userId || DASH) as string;
}

// ── 请求生命周期派生（治"不知道没发送还是没收到"）──
// 纯读侧派生：从 status/startedAt/firstByteAt/endedAt 组合出可视阶段，区分
// "已发送但还没收到首字"(sent-no-response) 与 "正在接收"(receiving)。
// 注：blackhole = StartAsync 写日志失败（请求仍照常发起，结果未被可靠记录），标"记录降级"而非"未发出"。
export interface LifecycleInfo { key: string; label: string; color: string; bg: string; pulse?: boolean }

/** 阈值：已发送但超过该秒数仍无首字 → 标记"等待响应"（疑似没收到） */
const SENT_NO_FIRSTBYTE_SECONDS = 20;

export function deriveLifecycle(it: { status?: string | null; startedAt?: string | null; firstByteAt?: string | null; endedAt?: string | null }): LifecycleInfo {
  const status = it.status || '';
  if (status === 'succeeded') return { key: 'completed', label: '已完成', color: 'var(--semantic-success-text)', bg: 'var(--semantic-success-soft)' };
  if (status === 'failed') return { key: 'failed', label: '失败', color: 'var(--semantic-danger-text)', bg: 'var(--semantic-danger-soft)' };
  if (status === 'cancelled') return { key: 'cancelled', label: '已取消', color: 'var(--text-muted)', bg: 'var(--nested-block-bg)' };
  // blackhole = 日志写入失败：请求仍照常发起，但完整结果未被可靠记录。
  // 注意标签不能写"未发出"——该调用很可能成功了，只是这条日志没落库；标"记录降级"才如实。
  if (status === 'blackhole') return { key: 'blackhole', label: '记录降级', color: 'var(--semantic-danger-text)', bg: 'var(--semantic-danger-soft)' };
  // running 态：靠 firstByteAt 区分"已收首字 / 已发未收"
  if (status === 'running') {
    if (it.firstByteAt) return { key: 'receiving', label: '接收中', color: 'var(--semantic-info-text)', bg: 'var(--semantic-info-soft)', pulse: true };
    const startedMs = it.startedAt ? Date.parse(it.startedAt) : NaN;
    const elapsedSec = isNaN(startedMs) ? 0 : (Date.now() - startedMs) / 1000;
    if (elapsedSec >= SENT_NO_FIRSTBYTE_SECONDS) return { key: 'sent-no-response', label: '已发·等响应', color: 'var(--semantic-warning-text)', bg: 'var(--semantic-warning-soft)', pulse: true };
    return { key: 'sending', label: '发送中', color: 'var(--semantic-info-text)', bg: 'var(--semantic-info-soft)', pulse: true };
  }
  return { key: status || 'unknown', label: status || DASH, color: 'var(--text-muted)', bg: 'var(--nested-block-bg)' };
}

// ── 手机端核心列（mobile-first-density.md：只留核心信息，列用 fr 撑满视口、不横滚）──
// 手机寸土寸金：每个表只保留「这一行是什么 + 一个关键指标」。
export const GENERATIONS_COLUMNS_MOBILE: ColumnDef[] = [
  { key: 'model', label: '模型', width: '2fr' },
  { key: 'output', label: '输出', width: '0.7fr', align: 'right' },
  { key: 'speed', label: '速度', width: '0.8fr', align: 'right' },
];

export const UPSTREAM_COLUMNS_MOBILE: ColumnDef[] = [
  { key: 'model', label: '模型', width: '2fr' },
  { key: 'status', label: '状态', width: '0.9fr', align: 'center' },
  { key: 'latency', label: '耗时', width: '1fr', align: 'right' },
];

export const SESSIONS_COLUMNS_MOBILE: ColumnDef[] = [
  { key: 'primaryModel', label: '模型', width: '2fr' },
  { key: 'app', label: '应用', width: '1.4fr' },
  { key: 'requests', label: '次数', width: '0.7fr', align: 'right' },
];

// 应用聚合矩阵列：每行 = 一个应用前缀 + 类型。直接回应「按应用看混在一张表的日志」。
export const APP_SUMMARY_COLUMNS: ColumnDef[] = [
  { key: 'app', label: '应用', width: '2fr' },
  { key: 'type', label: '类型', width: '1.1fr' },
  { key: 'requests', label: '请求数', width: '0.9fr', align: 'right' },
  { key: 'successRate', label: '成功率', width: '1fr', align: 'right', tip: '成功数 / 请求数（低于 80% 橙、低于 50% 红）' },
  { key: 'failCount', label: '失败', width: '0.8fr', align: 'right' },
  { key: 'median', label: '中位时延', width: '1fr', align: 'right', tip: '该应用 + 类型请求耗时中位数' },
];

// 手机端：只留「应用 + 成功率 + 中位时延」三核心列（mobile-first-density.md）。
export const APP_SUMMARY_COLUMNS_MOBILE: ColumnDef[] = [
  { key: 'app', label: '应用', width: '1.6fr' },
  { key: 'successRate', label: '成功率', width: '0.9fr', align: 'right' },
  { key: 'median', label: '时延', width: '0.9fr', align: 'right' },
];
