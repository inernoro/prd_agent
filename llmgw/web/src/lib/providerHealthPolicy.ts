/*
  供应方状态与顶部异常提示判定规则（设计走查 D1，关联 A-23、A-25）：

  核心不变量：
  1. 绝不出现「密钥验证或最近调用异常（验证通过）」这类自相矛盾文案；每条提示只写**单一具体原因**与**时间**。
  2. 验证通过（verify.state === 'ok'）且近 24 小时无失败调用时，不出顶部提示、状态不标「调用异常」（显示「启用」）。
  3. 有 key-loop 概览（ov != null）时，24 小时调用健康以 ov 的 24 小时窗口聚合（calls24h / failed24h / lastCallStatus24h）为准，
     忽略 PlatformItem 上超过 24 小时的陈旧 recentCallStatus（如几周前某次请求失败、近 24 小时 0 调用且定时验证已通过的场景）。
  4. 优先级从高到低：
     (a) 已停用（!enabled）→ statusKind = 'off'，无提示；
     (b) 密文无法解密（keyStatus === 'unreadable' || verify.state === 'unreadable'）→ statusKind = 'err'，提示写明无法解密及时间；
     (c) 降级态（ov == null，key-loop 概览未返回）且 PlatformItem 记录最近一次调用失败 → statusKind = 'err'，提示只写最近一次调用失败时间与原因；
     (d) 最近一次密钥验证明确失败（verify.state === 'err'）→ statusKind = 'err'，提示只写验证失败时间、状态码/原因与受影响型号数；
     (e) 待认领 / 缺密钥 / 缺地址 → statusKind = 'pending'（归入列表「需处理」分段），但不标「调用异常」、不弹密钥失效横幅；
     (f) 近 24 小时最近一次业务调用失败（ov != null，calls24h > 0 && failed24h > 0 且最近一次为失败，且失败后未重新录入并通过新密钥验证）
         → statusKind = 'err'，提示只写「最近一次调用于 MM/DD HH:mm 失败（HTTP xxx / 原因），N 个型号受影响…」；
     (g) 其余 → statusKind = 'ok'（启用），无顶部异常提示。
*/
import type { KeyStatus, KeyVerification, ProviderKeyOverview } from './keyLoopTypes';
import type { PlatformItem } from './types';

export type ProviderStatusKind = 'ok' | 'err' | 'pending' | 'off';

export type ProviderHealthDecision = {
  statusKind: ProviderStatusKind;
  needsAttention: boolean;
  /** 非空表示该供应方可作为顶部异常横幅（[data-a3="notice-key"]）的唯一具体原因说明（不含供应方名称前缀） */
  alertMessage: string | null;
  /** 用于排序顶部提示优先级：1 = 无法解密，2 = 密钥验证失败，3 = 近 24h 最近一次调用失败，0 = 无提示 */
  alertPriority: 0 | 1 | 2 | 3;
};

const WINDOW_24H_MS = 24 * 3600_000;

const CALL_FAILURE_LABELS: Record<NonNullable<PlatformItem['recentCallStatus']>, string> = {
  quota_exhausted: '余额或额度不足',
  rate_limited: '请求限流',
  rejected: '请求被拒绝',
  service_error: '上游服务异常',
  succeeded: '调用成功',
  failed: '调用失败',
};

/** 精确到月/日 时:分（MM/DD HH:mm），用于异常横幅写明具体发生时刻 */
export function fmtMonthDayTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function isWithin24Hours(iso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return false;
  const age = nowMs - t;
  return age >= -300_000 && age <= WINDOW_24H_MS;
}

/** key-loop 概览尚未返回时的本地验证态兜底：沿用 PlatformItem 最近调用状态 */
export function buildFallbackVerification(
  p: Pick<PlatformItem, 'updatedAt' | 'recentCallStatus' | 'recentCallAt'>,
  keyStatus: KeyStatus,
): KeyVerification {
  if (keyStatus === 'unreadable') {
    return { state: 'unreadable', text: '密文无法解密', failureKind: 'crypto', httpStatus: null, at: p.updatedAt ?? null, elapsedMs: null, consecutiveFailures: 1, trigger: null };
  }
  if (keyStatus === 'missing') {
    return { state: 'missing', text: '未配置密钥', failureKind: null, httpStatus: null, at: null, elapsedMs: null, consecutiveFailures: 0, trigger: null };
  }
  if (p.recentCallStatus && p.recentCallStatus !== 'succeeded') {
    return { state: 'err', text: CALL_FAILURE_LABELS[p.recentCallStatus], failureKind: p.recentCallStatus, httpStatus: null, at: p.recentCallAt ?? null, elapsedMs: null, consecutiveFailures: 1, trigger: null };
  }
  if (p.recentCallStatus === 'succeeded') {
    return { state: 'ok', text: '近期调用正常', failureKind: null, httpStatus: 200, at: p.recentCallAt ?? null, elapsedMs: null, consecutiveFailures: 0, trigger: null };
  }
  return { state: 'unknown', text: '待自动验证', failureKind: null, httpStatus: null, at: null, elapsedMs: null, consecutiveFailures: 0, trigger: null };
}

export function evaluateProviderHealth(input: {
  platform: Pick<PlatformItem, 'enabled' | 'authority' | 'apiUrl' | 'recentCallStatus' | 'recentCallAt' | 'updatedAt'>;
  overview: Pick<ProviderKeyOverview, 'calls24h' | 'failed24h' | 'lastCallAt' | 'lastCallStatus24h' | 'lastCallHttpStatus24h' | 'keyRecordedAt'> | null;
  keyStatus: KeyStatus;
  verify: KeyVerification;
  inheritCount: number;
  nowMs?: number;
}): ProviderHealthDecision {
  const { platform: p, overview: ov, keyStatus, verify, inheritCount, nowMs = Date.now() } = input;

  if (!p.enabled) {
    return { statusKind: 'off', needsAttention: false, alertMessage: null, alertPriority: 0 };
  }

  if (keyStatus === 'unreadable' || verify.state === 'unreadable') {
    const when = fmtMonthDayTime(verify.at ?? p.updatedAt);
    return {
      statusKind: 'err',
      needsAttention: true,
      alertPriority: 1,
      alertMessage: ` 的通讯密钥当前无法解密${when ? `（检测于 ${when}）` : ''}，${inheritCount} 个型号受影响。重新录入后会先验证，再自动测试调用量最高的型号。`,
    };
  }

  // key-loop 概览不可用时的降级态：若 PlatformItem 记录最近一次调用失败，按调用失败文案（非密钥验证失败）提示
  if (ov == null && p.authority === 'llm_gateway' && keyStatus === 'ok' && p.apiUrl && p.recentCallStatus && p.recentCallStatus !== 'succeeded') {
    const when = fmtMonthDayTime(p.recentCallAt);
    const reasonLabel = CALL_FAILURE_LABELS[p.recentCallStatus];
    return {
      statusKind: 'err',
      needsAttention: true,
      alertPriority: 3,
      alertMessage: `${when ? ` 最近一次调用于 ${when} 失败` : ' 最近一次调用失败'}（${reasonLabel}），${inheritCount} 个型号受影响。替换后会先验证，再自动测试调用量最高的型号。`,
    };
  }

  if (verify.state === 'err') {
    const when = fmtMonthDayTime(verify.at);
    const codePrefix = verify.httpStatus ? `HTTP ${verify.httpStatus}` : null;
    const reasonText = verify.text && verify.text !== codePrefix ? verify.text : null;
    const detail = [codePrefix, reasonText].filter(Boolean).join(' · ') || '上游拒绝';
    return {
      statusKind: 'err',
      needsAttention: true,
      alertPriority: 2,
      alertMessage: `${when ? ` 的密钥于 ${when} 验证失败` : ' 的密钥验证失败'}（${detail}），${inheritCount} 个型号受影响。替换后会先验证，再自动测试调用量最高的型号。`,
    };
  }

  if (p.authority !== 'llm_gateway' || keyStatus === 'missing' || !p.apiUrl) {
    return { statusKind: 'pending', needsAttention: true, alertMessage: null, alertPriority: 0 };
  }

  // 近 24 小时最近一次业务调用失败判定（验证通过且近 24 小时无失败时绝不标异常）
  let recent24hFailed = false;
  let failedAtIso: string | null = null;
  let failedHttpStatus: number | null = null;

  if (ov != null && ov.calls24h > 0 && ov.failed24h > 0) {
    if (ov.lastCallStatus24h != null) {
      recent24hFailed = ov.lastCallStatus24h === 'failed';
      failedAtIso = ov.lastCallAt;
      failedHttpStatus = ov.lastCallHttpStatus24h ?? null;
    } else if (p.recentCallStatus && p.recentCallStatus !== 'succeeded' && isWithin24Hours(p.recentCallAt ?? ov.lastCallAt, nowMs)) {
      recent24hFailed = true;
      failedAtIso = p.recentCallAt ?? ov.lastCallAt;
    }
  }

  // 若用户在那次失败之后已经重新录入过新密钥且新密钥验证通过，不再拿旧密钥的失败记录报警
  if (recent24hFailed && ov?.keyRecordedAt && failedAtIso) {
    const recMs = Date.parse(ov.keyRecordedAt);
    const failMs = Date.parse(failedAtIso);
    if (Number.isFinite(recMs) && Number.isFinite(failMs) && recMs > failMs && verify.state === 'ok') {
      recent24hFailed = false;
    }
  }

  if (recent24hFailed) {
    const when = fmtMonthDayTime(failedAtIso);
    const statusLabel = failedHttpStatus != null
      ? `HTTP ${failedHttpStatus}`
      : (p.recentCallStatus && p.recentCallStatus !== 'succeeded' ? CALL_FAILURE_LABELS[p.recentCallStatus] : '上游返回错误');
    return {
      statusKind: 'err',
      needsAttention: true,
      alertPriority: 3,
      alertMessage: `${when ? ` 最近一次调用于 ${when} 失败` : ' 近 24 小时最近一次调用失败'}（${statusLabel}），${inheritCount} 个型号受影响。替换后会先验证，再自动测试调用量最高的型号。`,
    };
  }

  return { statusKind: 'ok', needsAttention: false, alertMessage: null, alertPriority: 0 };
}
