// 统一白话失败归因词典（与后端 FailureDiagnosisPolicy.cs 保持完全一致）。
// 目标：让没配过网关的新人在 3 秒内看懂「发生了什么 / 是谁的问题 / 点哪里修」。

export type FailureDiagnosisResult = {
  code: string;
  shortLabel: string;
  ownerCode: 'config' | 'upstream' | 'input' | 'protection';
  ownerLabel: string;
  ownerTone: 'err' | 'warn' | 'neutral';
  whatHappened: string;
  explanation: string;
  actionLabel?: string;
  actionTo?: string;
};

const MODEL_NOT_FOUND_RE = /(model.*not.?found|does not exist|model_not_found|deprecated|decommissioned|unknown model|no such model)/i;
const AUTH_KEY_RE = /(invalid_api_key|incorrect api key|invalid api key|authentication_error|unauthori[sz]ed|api key.*expired|invalid_authentication)/i;
const QUOTA_RE = /(insufficient_quota|insufficient_balance|quota_exceeded|credit balance is too low|billing_hard_limit|out of credits|arrears|余额不足|欠费)/i;
const RATE_LIMIT_RE = /(rate.?limit|too many requests|requests per minute|tokens per minute|\b(?:rpm|tpm)\s*(?:limit|exceeded|quota)|throttl|overloaded|concurrency limit|限流)/i;
const CONTEXT_LENGTH_RE = /(context_length|maximum context|too many tokens|token limit exceeded|input.*too long|exceeds.*context|prompt is too long|context window|max_tokens.*exceed)/i;
const CONTENT_SAFETY_RE = /(content_filter|content_policy|safety|moderation|sensitive|inappropriate|审核|敏感|内容安全)/i;
const UPSTREAM_5XX_RE = /(timeout|timed out|bad gateway|service unavailable|internal server error|connection refused|reset by peer|\bhttp\s*(?:502|503|504)\b|\b(?:502|503|504)\s+(?:bad gateway|service unavailable|gateway timeout|error))/i;

export function diagnoseFailure(item: {
  provider?: string | null;
  statusCode?: number | null;
  error?: string | null;
  isFallback?: boolean | null;
}): FailureDiagnosisResult {
  const prov = (item.provider ?? '').trim().toLowerCase();
  const err = (item.error ?? '').trim();
  const code = item.statusCode ?? null;
  const isGatewayAuth = prov === 'gateway-auth';

  if (isGatewayAuth) {
    if (
      err.toUpperCase() === 'TASK_EXECUTION_LEASE_INVALID'
      || err.toUpperCase().startsWith('TASK_PERMIT_')
      || err.toUpperCase() === 'GATEWAY_INVOCATION_NOT_AUTHORIZED'
    ) {
      return {
        code: 'lease_cancelled',
        shortLabel: '任务已取消，已拦截',
        ownerCode: 'protection',
        ownerLabel: '正常保护',
        ownerTone: 'neutral',
        whatHappened: '这个后台任务已被取消或到期，网关在门口拦下了多余请求',
        explanation: '这是正常的防浪费保护（未发往上游、耗时 0ms、费用 $0），通常不需要你处理。',
      };
    }

    if (
      code === 429
      || err.toUpperCase().includes('RATE_LIMITED')
      || err.toUpperCase() === 'AUTOMATIC_CONSUMPTION_LIMITED'
    ) {
      return {
        code: 'gateway_rate_limit',
        shortLabel: '触发网关限流',
        ownerCode: 'protection',
        ownerLabel: '正常保护',
        ownerTone: 'warn',
        whatHappened: '这个调用方的请求频率触发了网关保护上限',
        explanation: '属于防刷保护拦截（未发往上游、0 计费）；如确属正常业务高峰，可在请求记录顶部临时放开限流。',
        actionLabel: '去请求记录放开',
        actionTo: '/logs?status=failed',
      };
    }

    if (code === 404 || err.toUpperCase() === 'APP_CALLER_NOT_FOUND') {
      return {
        code: 'caller_unregistered',
        shortLabel: '调用方未登记',
        ownerCode: 'config',
        ownerLabel: '我方配置',
        ownerTone: 'err',
        whatHappened: '这个调用方标识还没有在网关里登记，或绑定的公开模型不存在',
        explanation: '请求在门口即被拦下（0 上游耗时、0 计费），请去调用方页面补登记或检查业务端拼写。',
        actionLabel: '去检查调用方',
        actionTo: '/app-callers',
      };
    }

    if (err.toUpperCase().includes('BUDGET')) {
      return {
        code: 'budget_exceeded',
        shortLabel: '触发预算上限',
        ownerCode: 'protection',
        ownerLabel: '正常保护',
        ownerTone: 'warn',
        whatHappened: '当前租户或任务的预算额度已触达上限',
        explanation: '网关已按预算护栏拦截后续调用，避免超支；如需继续调用请到预算与用量调整上限。',
        actionLabel: '去调整预算上限',
        actionTo: '/usage',
      };
    }

    if (code === 401 || code === 403) {
      return {
        code: 'gateway_auth_failed',
        shortLabel: '接入密钥无效',
        ownerCode: 'config',
        ownerLabel: '我方配置',
        ownerTone: 'err',
        whatHappened: '调用方携带的网关接入密钥无效、已撤销或无权调用该模型',
        explanation: '请核对业务方配置的接入密钥是否已停用，或到接入密钥页面核对权限范围。',
        actionLabel: '去核对接入密钥',
        actionTo: '/service-keys',
      };
    }
  }

  if (QUOTA_RE.test(err) || code === 402) {
    return {
      code: 'quota_exhausted',
      shortLabel: '上游余额用完',
      ownerCode: 'config',
      ownerLabel: '我方配置',
      ownerTone: 'err',
      whatHappened: '这个上游账号的余额已用完',
      explanation: '请尽快安排充值，或为该上游加上备用密钥，下次用完时就会自动无感切换不中断业务。',
      actionLabel: '去上游加备用密钥',
      actionTo: '/platforms',
    };
  }

  if (code === 401 || AUTH_KEY_RE.test(err)) {
    return {
      code: 'invalid_api_key',
      shortLabel: '上游密钥失效',
      ownerCode: 'config',
      ownerLabel: '我方配置',
      ownerTone: 'err',
      whatHappened: '这个上游配置的 API 密钥已经失效或被撤销',
      explanation: '去上游页面把新的密钥贴进去，保存后系统会自动测通确认可用。',
      actionLabel: '去替换这把密钥',
      actionTo: '/platforms',
    };
  }

  if (code === 404 || MODEL_NOT_FOUND_RE.test(err)) {
    return {
      code: 'model_not_found',
      shortLabel: '模型已下线',
      ownerCode: 'config',
      ownerLabel: '我方配置',
      ownerTone: 'err',
      whatHappened: '上游已经下线或找不到这个型号',
      explanation: '属于模型配置过期导致（不是网关故障，也不会扣费）；去公开模型里换成一个在用型号即可恢复。',
      actionLabel: '去换成在用型号',
      actionTo: '/logical-models',
    };
  }

  if (code === 429 || RATE_LIMIT_RE.test(err)) {
    return {
      code: 'upstream_rate_limit',
      shortLabel: item.isFallback ? '上游太忙（已切备用）' : '上游太忙限流',
      ownerCode: 'upstream',
      ownerLabel: '上游限流',
      ownerTone: 'err',
      whatHappened: '上游服务商此刻太忙（并发限流），不是余额用完',
      explanation: '网关会自动把后续请求分流到备用线路；如果频繁发生，建议去公开模型调低这条线路的权重。',
      actionLabel: '去调低线路权重',
      actionTo: '/logical-models',
    };
  }

  if (CONTEXT_LENGTH_RE.test(err)) {
    return {
      code: 'context_too_long',
      shortLabel: '字数超出上限',
      ownerCode: 'input',
      ownerLabel: '输入太长',
      ownerTone: 'warn',
      whatHappened: '传进来的内容太长，超过了这个模型的字数上限',
      explanation: '网关和上游本身都正常。给这个业务换一个支持长文的模型，或提醒业务方分段发送。',
      actionLabel: '去换大上下文模型',
      actionTo: '/logical-models',
    };
  }

  if (CONTENT_SAFETY_RE.test(err)) {
    return {
      code: 'content_blocked',
      shortLabel: '触发内容审核',
      ownerCode: 'input',
      ownerLabel: '输入受限',
      ownerTone: 'warn',
      whatHappened: '本次输入或生成内容触发了上游安全审核',
      explanation: '属于单次内容被上游安全策略拦截，网关和路由配置正常，无需修改配置。',
    };
  }

  if ((code != null && code >= 500) || UPSTREAM_5XX_RE.test(err)) {
    return {
      code: 'upstream_error_5xx',
      shortLabel: '上游服务故障',
      ownerCode: 'upstream',
      ownerLabel: '上游故障',
      ownerTone: 'err',
      whatHappened: '上游服务商临时报错或响应超时',
      explanation: '属于上游临时抖动，配了备用线路会自动接管；如果持续发生，可去公开模型临时停用该线路。',
      actionLabel: '去查看模型线路',
      actionTo: '/logical-models',
    };
  }

  if (code === 400) {
    return {
      code: 'bad_request_400',
      shortLabel: '请求参数被拒',
      ownerCode: 'input',
      ownerLabel: '输入参数',
      ownerTone: 'warn',
      whatHappened: '上游拒绝了本次请求参数（HTTP 400）',
      explanation: '通常由模型不支持某项参数或输入格式不符合要求引起，可展开下方技术详情查看具体字段。',
    };
  }

  return {
    code: 'unknown_failure',
    shortLabel: code != null ? `调用失败 (${code})` : '调用失败',
    ownerCode: 'upstream',
    ownerLabel: '待排查',
    ownerTone: 'err',
    whatHappened: code != null ? `请求返回 HTTP ${code} 失败` : '请求未能完成',
    explanation: '展开下方技术详情可查看上游原始返回内容与请求标识。',
  };
}
