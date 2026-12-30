using System.Text.RegularExpressions;

namespace PrdAgent.LlmGw.ProactiveGovernance;

/// <summary>
/// 统一白话失败诊断结果：同时驱动概览异常雷达、请求记录列表/抽屉、以及 Bark 调用方异常聚合提醒，
/// 确保全站三处口径 100% 一致。
/// </summary>
public sealed record FailureDiagnosis(
    string Code,
    string ShortLabel,
    string OwnerCode,
    string OwnerLabel,
    string OwnerTone,
    string WhatHappened,
    string Explanation,
    string? ActionLabel,
    string? ActionTo,
    bool CountsAsAnomaly,
    bool IsBusinessInputError);

public sealed record AnomalySample(
    DateTime StartedAtUtc,
    string CallerCode,
    string CallerDisplayName,
    bool IsFailed,
    string? Provider,
    int? StatusCode,
    string? Error,
    bool IsFallback);

public sealed record AnomalyCluster(
    string ClusterKey,
    string CallerCode,
    string CallerDisplayName,
    string CauseCode,
    string ShortLabel,
    string OwnerCode,
    string OwnerLabel,
    string OwnerTone,
    int FailureCount,
    int TotalCalls,
    double FailureRatePercent,
    int WindowMinutes,
    bool AnyFallback,
    string Headline,
    string Detail,
    string LogsHref,
    string? ActionLabel,
    string? ActionTo,
    DateTime LatestAtUtc);

public sealed record ReferencePriceMatch(
    decimal InputPricePerMillion,
    decimal OutputPricePerMillion,
    string SourceLabel);

/// <summary>
/// 主动治理纯策略：白话失败归因词典、短窗口同类异常聚合、以及主流型号参考价匹配。
/// 零外部 I/O，供 console-api 与 xUnit 单测直接调用。
/// </summary>
public static class FailureDiagnosisPolicy
{
    private static readonly Regex ModelNotFoundRegex = new(
        @"(?i)(model.*not.?found|does not exist|model_not_found|deprecated|decommissioned|unknown model|no such model)",
        RegexOptions.Compiled);

    private static readonly Regex AuthKeyRegex = new(
        @"(?i)(invalid_api_key|incorrect api key|invalid api key|authentication_error|unauthori[sz]ed|api key.*expired|invalid_authentication)",
        RegexOptions.Compiled);

    private static readonly Regex QuotaRegex = new(
        @"(?i)(insufficient_quota|insufficient_balance|quota_exceeded|credit balance is too low|billing_hard_limit|out of credits|arrears|余额不足|欠费)",
        RegexOptions.Compiled);

    private static readonly Regex RateLimitRegex = new(
        @"(?i)(rate.?limit|too many requests|requests per minute|tokens per minute|\b(?:rpm|tpm)\s*(?:limit|exceeded|quota)|throttl|overloaded|concurrency limit|限流)",
        RegexOptions.Compiled);

    private static readonly Regex ContextLengthRegex = new(
        @"(?i)(context_length|maximum context|too many tokens|token limit exceeded|input.*too long|exceeds.*context|prompt is too long|context window|max_tokens.*exceed)",
        RegexOptions.Compiled);

    private static readonly Regex ContentSafetyRegex = new(
        @"(?i)(content_filter|content_policy|safety|moderation|sensitive|inappropriate|审核|敏感|内容安全)",
        RegexOptions.Compiled);

    private static readonly Regex Upstream5xxRegex = new(
        @"(?i)(timeout|timed out|bad gateway|service unavailable|internal server error|connection refused|reset by peer|\bhttp\s*(?:502|503|504)\b|\b(?:502|503|504)\s+(?:bad gateway|service unavailable|gateway timeout|error))",
        RegexOptions.Compiled);

    public static FailureDiagnosis Classify(
        string? provider,
        int? statusCode,
        string? error,
        bool isFallback = false)
    {
        var prov = (provider ?? string.Empty).Trim().ToLowerInvariant();
        var err = (error ?? string.Empty).Trim();
        var isGatewayAuth = prov == "gateway-auth";

        if (isGatewayAuth)
        {
            if (string.Equals(err, "TASK_EXECUTION_LEASE_INVALID", StringComparison.OrdinalIgnoreCase)
                || err.StartsWith("TASK_PERMIT_", StringComparison.OrdinalIgnoreCase)
                || string.Equals(err, "GATEWAY_INVOCATION_NOT_AUTHORIZED", StringComparison.OrdinalIgnoreCase))
            {
                return new FailureDiagnosis(
                    Code: "lease_cancelled",
                    ShortLabel: "任务已取消，已拦截",
                    OwnerCode: "protection",
                    OwnerLabel: "正常保护",
                    OwnerTone: "neutral",
                    WhatHappened: "这个后台任务已被取消或到期，网关在门口拦下了多余请求",
                    Explanation: "这是正常的防浪费保护（未发往上游、0ms、费用 $0），通常不需要你处理。",
                    ActionLabel: null,
                    ActionTo: null,
                    CountsAsAnomaly: false,
                    IsBusinessInputError: false);
            }

            if (statusCode == 429 || err.Contains("RATE_LIMITED", StringComparison.OrdinalIgnoreCase)
                || string.Equals(err, "AUTOMATIC_CONSUMPTION_LIMITED", StringComparison.OrdinalIgnoreCase))
            {
                return new FailureDiagnosis(
                    Code: "gateway_rate_limit",
                    ShortLabel: "触发网关限流",
                    OwnerCode: "protection",
                    OwnerLabel: "正常保护",
                    OwnerTone: "warn",
                    WhatHappened: "这个调用方的请求频率触发了网关保护上限",
                    Explanation: "属于防刷保护拦截（未发往上游、0 计费）；如确属正常业务高峰，可在请求记录顶部临时放开限流。",
                    ActionLabel: "去请求记录放开",
                    ActionTo: "/logs?status=failed",
                    CountsAsAnomaly: true,
                    IsBusinessInputError: false);
            }

            if (statusCode == 404 || string.Equals(err, "APP_CALLER_NOT_FOUND", StringComparison.OrdinalIgnoreCase))
            {
                return new FailureDiagnosis(
                    Code: "caller_unregistered",
                    ShortLabel: "调用方未登记",
                    OwnerCode: "config",
                    OwnerLabel: "我方配置",
                    OwnerTone: "err",
                    WhatHappened: "这个调用方标识还没有在网关里登记，或绑定的公开模型不存在",
                    Explanation: "请求在门口即被拦下（0 上游耗时、0 计费），请去调用方页面补登记或检查业务端拼写。",
                    ActionLabel: "去检查调用方",
                    ActionTo: "/app-callers",
                    CountsAsAnomaly: true,
                    IsBusinessInputError: false);
            }

            if (err.Contains("BUDGET", StringComparison.OrdinalIgnoreCase))
            {
                return new FailureDiagnosis(
                    Code: "budget_exceeded",
                    ShortLabel: "触发预算上限",
                    OwnerCode: "protection",
                    OwnerLabel: "正常保护",
                    OwnerTone: "warn",
                    WhatHappened: "当前租户或任务的预算额度已触达上限",
                    Explanation: "网关已按预算护栏拦截后续调用，避免超支；如需继续调用请到预算与用量调整上限。",
                    ActionLabel: "去调整预算上限",
                    ActionTo: "/usage",
                    CountsAsAnomaly: true,
                    IsBusinessInputError: false);
            }

            if (statusCode is 401 or 403)
            {
                return new FailureDiagnosis(
                    Code: "gateway_auth_failed",
                    ShortLabel: "接入密钥无效",
                    OwnerCode: "config",
                    OwnerLabel: "我方配置",
                    OwnerTone: "err",
                    WhatHappened: "调用方携带的网关接入密钥无效、已撤销或无权调用该模型",
                    Explanation: "请核对业务方配置的接入密钥是否已停用，或到接入密钥页面核对权限范围。",
                    ActionLabel: "去核对接入密钥",
                    ActionTo: "/service-keys",
                    CountsAsAnomaly: true,
                    IsBusinessInputError: false);
            }
        }

        if (QuotaRegex.IsMatch(err) || statusCode == 402)
        {
            return new FailureDiagnosis(
                Code: "quota_exhausted",
                ShortLabel: "上游余额用完",
                OwnerCode: "config",
                OwnerLabel: "我方配置",
                OwnerTone: "err",
                WhatHappened: "这个上游账号的余额已用完",
                Explanation: "请尽快安排充值，或为该上游加上备用密钥，下次用完时就会自动无感切换不中断业务。",
                ActionLabel: "去上游加备用密钥",
                ActionTo: "/platforms",
                CountsAsAnomaly: true,
                IsBusinessInputError: false);
        }

        if (statusCode == 401 || AuthKeyRegex.IsMatch(err))
        {
            return new FailureDiagnosis(
                Code: "invalid_api_key",
                ShortLabel: "上游密钥失效",
                OwnerCode: "config",
                OwnerLabel: "我方配置",
                OwnerTone: "err",
                WhatHappened: "这个上游配置的 API 密钥已经失效或被撤销",
                Explanation: "去上游页面把新的密钥贴进去，保存后系统会自动测通确认可用。",
                ActionLabel: "去替换这把密钥",
                ActionTo: "/platforms",
                CountsAsAnomaly: true,
                IsBusinessInputError: false);
        }

        if (statusCode == 404 || ModelNotFoundRegex.IsMatch(err))
        {
            return new FailureDiagnosis(
                Code: "model_not_found",
                ShortLabel: "模型已下线",
                OwnerCode: "config",
                OwnerLabel: "我方配置",
                OwnerTone: "err",
                WhatHappened: "上游已经下线或找不到这个型号",
                Explanation: "属于模型配置过期导致（不是网关故障，也不会扣费）；去公开模型里换成一个在用型号即可恢复。",
                ActionLabel: "去换成在用型号",
                ActionTo: "/logical-models",
                CountsAsAnomaly: true,
                IsBusinessInputError: false);
        }

        if (statusCode == 429 || RateLimitRegex.IsMatch(err))
        {
            var shortLabel = isFallback ? "上游太忙（已切备用）" : "上游太忙限流";
            return new FailureDiagnosis(
                Code: "upstream_rate_limit",
                ShortLabel: shortLabel,
                OwnerCode: "upstream",
                OwnerLabel: "上游限流",
                OwnerTone: "err",
                WhatHappened: "上游服务商此刻太忙（并发限流），不是余额用完",
                Explanation: "网关会自动把后续请求分流到备用线路；如果频繁发生，建议去公开模型调低这条线路的权重。",
                ActionLabel: "去调低线路权重",
                ActionTo: "/logical-models",
                CountsAsAnomaly: true,
                IsBusinessInputError: false);
        }

        if (ContextLengthRegex.IsMatch(err))
        {
            return new FailureDiagnosis(
                Code: "context_too_long",
                ShortLabel: "字数超出上限",
                OwnerCode: "input",
                OwnerLabel: "输入太长",
                OwnerTone: "warn",
                WhatHappened: "传进来的内容太长，超过了这个模型的字数上限",
                Explanation: "网关和上游本身都正常。给这个业务换一个支持长文的模型，或提醒业务方分段发送。",
                ActionLabel: "去换大上下文模型",
                ActionTo: "/logical-models",
                CountsAsAnomaly: true,
                IsBusinessInputError: true);
        }

        if (ContentSafetyRegex.IsMatch(err))
        {
            return new FailureDiagnosis(
                Code: "content_blocked",
                ShortLabel: "触发内容审核",
                OwnerCode: "input",
                OwnerLabel: "输入受限",
                OwnerTone: "warn",
                WhatHappened: "本次输入或生成内容触发了上游安全审核",
                Explanation: "属于单次内容被上游安全策略拦截，网关和路由配置正常，无需修改配置。",
                ActionLabel: null,
                ActionTo: null,
                CountsAsAnomaly: true,
                IsBusinessInputError: true);
        }

        if (statusCode >= 500 || Upstream5xxRegex.IsMatch(err))
        {
            return new FailureDiagnosis(
                Code: "upstream_error_5xx",
                ShortLabel: "上游服务故障",
                OwnerCode: "upstream",
                OwnerLabel: "上游故障",
                OwnerTone: "err",
                WhatHappened: "上游服务商临时报错或响应超时",
                Explanation: "属于上游临时抖动，配了备用线路会自动接管；如果持续发生，可去公开模型临时停用该线路。",
                ActionLabel: "去查看模型线路",
                ActionTo: "/logical-models",
                CountsAsAnomaly: true,
                IsBusinessInputError: false);
        }

        if (statusCode == 400)
        {
            return new FailureDiagnosis(
                Code: "bad_request_400",
                ShortLabel: "请求参数被拒",
                OwnerCode: "input",
                OwnerLabel: "输入参数",
                OwnerTone: "warn",
                WhatHappened: "上游拒绝了本次请求参数（HTTP 400）",
                Explanation: "通常由模型不支持某项参数或输入格式不符合要求引起，可展开下方技术详情查看具体字段。",
                ActionLabel: null,
                ActionTo: null,
                CountsAsAnomaly: true,
                IsBusinessInputError: true);
        }

        return new FailureDiagnosis(
            Code: "unknown_failure",
            ShortLabel: statusCode.HasValue ? $"调用失败 ({statusCode.Value})" : "调用失败",
            OwnerCode: "upstream",
            OwnerLabel: "待排查",
            OwnerTone: "err",
            WhatHappened: statusCode.HasValue ? $"请求返回 HTTP {statusCode.Value} 失败" : "请求未能完成",
            Explanation: "展开下方技术详情可查看上游原始返回内容与请求标识。",
            ActionLabel: null,
            ActionTo: null,
            CountsAsAnomaly: true,
            IsBusinessInputError: false);
    }

    /// <summary>
    /// 流式无上限聚合器：按「调用方 + 根因」实时累加短窗口内全部样本，避免大流量租户截断未排序游标。
    /// </summary>
    public sealed class StreamingAnomalyWindow
    {
        private readonly DateTime _nowUtc;
        private readonly DateTime _cutoffUtc;
        private readonly int _windowMinutes;
        private readonly int _minFailures;
        private readonly double _minFailureRatePercent;
        private readonly bool _includeBusinessInput;

        private readonly Dictionary<string, int> _totalByCaller = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, (
            string CallerCode,
            string DisplayName,
            FailureDiagnosis Diag,
            int Count,
            bool AnyFallback,
            DateTime LatestAt)> _groups = new(StringComparer.OrdinalIgnoreCase);

        public StreamingAnomalyWindow(
            DateTime nowUtc,
            int windowMinutes = 10,
            int minFailures = 5,
            double minFailureRatePercent = 15,
            bool includeBusinessInput = false)
        {
            _nowUtc = nowUtc;
            _windowMinutes = Math.Clamp(windowMinutes, 1, 120);
            _cutoffUtc = nowUtc.AddMinutes(-_windowMinutes);
            _minFailures = Math.Max(2, minFailures);
            _minFailureRatePercent = Math.Clamp(minFailureRatePercent, 1, 100);
            _includeBusinessInput = includeBusinessInput;
        }

        public void Add(AnomalySample s)
        {
            if (s.StartedAtUtc < _cutoffUtc || s.StartedAtUtc > _nowUtc.AddMinutes(1)) return;
            var callerKey = NormalizeCaller(s.CallerCode);
            _totalByCaller[callerKey] = _totalByCaller.GetValueOrDefault(callerKey, 0) + 1;

            if (!s.IsFailed) return;
            var diag = Classify(s.Provider, s.StatusCode, s.Error, s.IsFallback);
            if (!diag.CountsAsAnomaly) return;
            if (!_includeBusinessInput && diag.IsBusinessInputError) return;

            var displayName = string.IsNullOrWhiteSpace(s.CallerDisplayName) ? callerKey : s.CallerDisplayName.Trim();
            var clusterKey = $"{callerKey.ToLowerInvariant()}|{diag.Code}";

            if (_groups.TryGetValue(clusterKey, out var cur))
            {
                _groups[clusterKey] = (
                    cur.CallerCode,
                    cur.DisplayName,
                    cur.Diag,
                    cur.Count + 1,
                    cur.AnyFallback || s.IsFallback,
                    s.StartedAtUtc > cur.LatestAt ? s.StartedAtUtc : cur.LatestAt);
            }
            else
            {
                _groups[clusterKey] = (callerKey, displayName, diag, 1, s.IsFallback, s.StartedAtUtc);
            }
        }

        public List<AnomalyCluster> Build()
        {
            var results = new List<AnomalyCluster>();
            foreach (var (clusterKey, g) in _groups)
            {
                var callerTotal = Math.Max(g.Count, _totalByCaller.GetValueOrDefault(g.CallerCode, g.Count));
                var failRate = Math.Round(g.Count * 100.0 / callerTotal, 1, MidpointRounding.AwayFromZero);
                if (g.Count < _minFailures || failRate < _minFailureRatePercent) continue;

                var fallbackSuffix = g.AnyFallback ? "，已自动切到备用线路" : string.Empty;
                var headline = $"「{g.DisplayName}」近 {_windowMinutes} 分钟连续失败 {g.Count} 次（{g.Diag.ShortLabel}）{fallbackSuffix}";
                var detail = $"{g.Diag.WhatHappened}。失败占比 {failRate:0.#}%（{g.Count}/{callerTotal}）。";
                var logsHref = g.CallerCode == "未声明调用方"
                    ? "/logs?status=failed"
                    : $"/logs?status=failed&appCallerCode={Uri.EscapeDataString(g.CallerCode)}";

                results.Add(new AnomalyCluster(
                    ClusterKey: clusterKey,
                    CallerCode: g.CallerCode,
                    CallerDisplayName: g.DisplayName,
                    CauseCode: g.Diag.Code,
                    ShortLabel: g.Diag.ShortLabel,
                    OwnerCode: g.Diag.OwnerCode,
                    OwnerLabel: g.Diag.OwnerLabel,
                    OwnerTone: g.Diag.OwnerTone,
                    FailureCount: g.Count,
                    TotalCalls: callerTotal,
                    FailureRatePercent: failRate,
                    WindowMinutes: _windowMinutes,
                    AnyFallback: g.AnyFallback,
                    Headline: headline,
                    Detail: detail,
                    LogsHref: logsHref,
                    ActionLabel: g.Diag.ActionLabel,
                    ActionTo: g.Diag.ActionTo,
                    LatestAtUtc: g.LatestAt));
            }

            return results
                .OrderBy(r => r.OwnerTone == "err" ? 0 : 1)
                .ThenByDescending(r => r.FailureCount)
                .ThenByDescending(r => r.FailureRatePercent)
                .ToList();
        }
    }

    /// <summary>
    /// 按「调用方 + 根因类别」聚合短窗口内持续高频失败，自动过滤零星单次抖动与正常保护拦截。
    /// </summary>
    public static List<AnomalyCluster> AggregateAnomalies(
        IEnumerable<AnomalySample> samples,
        DateTime nowUtc,
        int windowMinutes = 10,
        int minFailures = 5,
        double minFailureRatePercent = 15,
        bool includeBusinessInput = false)
    {
        var acc = new StreamingAnomalyWindow(nowUtc, windowMinutes, minFailures, minFailureRatePercent, includeBusinessInput);
        foreach (var s in samples) acc.Add(s);
        return acc.Build();
    }

    private static string NormalizeCaller(string? raw)
        => string.IsNullOrWhiteSpace(raw) ? "未声明调用方" : raw.Trim();
}

/// <summary>
/// 主流模型官方 USD/1M Token 参考单价表（供「一键补齐单价」填充默认值，用户可按代理折扣微调后保存）。
/// </summary>
public static class ReferencePricingCatalog
{
    private static readonly (string Prefix, decimal InputUsd, decimal OutputUsd, string Source)[] Rules =
    [
        // OpenAI (含新一代 Astra/Sol/Image 与语音/向量模型；更长前缀必须排在短前缀前)
        ("gpt-6.3-astra", 8.00m, 40.00m, "OpenAI 官方参考价"),
        ("gpt-6.2-sol", 2.00m, 10.00m, "OpenAI 官方参考价"),
        ("gpt-6.1-sol", 2.00m, 10.00m, "OpenAI 官方参考价"),
        ("gpt-5.6-sol", 5.00m, 30.00m, "OpenAI 官方参考价"),
        ("gpt-image-2.6", 8.00m, 30.00m, "OpenAI 官方参考价"),
        ("gpt-image-2.5", 8.00m, 30.00m, "OpenAI 官方参考价"),
        ("gpt-image-1", 10.00m, 40.00m, "OpenAI 官方参考价"),
        ("gpt-5-nano", 0.05m, 0.40m, "OpenAI 官方参考价"),
        ("gpt-5-mini", 0.25m, 2.00m, "OpenAI 官方参考价"),
        ("gpt-5", 1.25m, 10.00m, "OpenAI 官方参考价"),
        ("gpt-4.1-nano", 0.10m, 0.40m, "OpenAI 官方参考价"),
        ("gpt-4.1-mini", 0.40m, 1.60m, "OpenAI 官方参考价"),
        ("gpt-4.1", 2.00m, 8.00m, "OpenAI 官方参考价"),
        ("gpt-4o-mini-tts", 0.60m, 12.00m, "OpenAI 官方参考价"),
        ("gpt-4o-mini-transcribe", 3.00m, 5.00m, "OpenAI 官方参考价"),
        ("gpt-4o-transcribe", 6.00m, 10.00m, "OpenAI 官方参考价"),
        ("gpt-4o-mini", 0.15m, 0.60m, "OpenAI 官方参考价"),
        ("gpt-4o", 2.50m, 10.00m, "OpenAI 官方参考价"),
        ("o4-mini", 1.10m, 4.40m, "OpenAI 官方参考价"),
        ("o3-mini", 1.10m, 4.40m, "OpenAI 官方参考价"),
        ("o3", 2.00m, 8.00m, "OpenAI 官方参考价"),
        ("o1-mini", 1.10m, 4.40m, "OpenAI 官方参考价"),
        ("o1", 15.00m, 60.00m, "OpenAI 官方参考价"),
        ("text-embedding-3-large", 0.13m, 0.00m, "OpenAI 官方参考价"),
        ("text-embedding-3-small", 0.02m, 0.00m, "OpenAI 官方参考价"),
        ("text-embedding-ada-002", 0.10m, 0.00m, "OpenAI 官方参考价"),
        // Anthropic Claude
        ("claude-opus-4", 15.00m, 75.00m, "Anthropic 官方参考价"),
        ("claude-sonnet-4", 3.00m, 15.00m, "Anthropic 官方参考价"),
        ("claude-3-7-sonnet", 3.00m, 15.00m, "Anthropic 官方参考价"),
        ("claude-3-5-sonnet", 3.00m, 15.00m, "Anthropic 官方参考价"),
        ("claude-3-5-haiku", 0.80m, 4.00m, "Anthropic 官方参考价"),
        ("claude-haiku-4", 1.00m, 5.00m, "Anthropic 官方参考价"),
        // Google Gemini
        ("gemini-2.5-pro", 1.25m, 10.00m, "Google 官方参考价"),
        ("gemini-2.5-flash-lite", 0.10m, 0.40m, "Google 官方参考价"),
        ("gemini-2.5-flash", 0.30m, 2.50m, "Google 官方参考价"),
        ("gemini-2.0-flash", 0.10m, 0.40m, "Google 官方参考价"),
        // DeepSeek
        ("deepseek-v4.1-flash", 0.30m, 1.20m, "DeepSeek 官方参考价"),
        ("deepseek-v4-pro", 1.32m, 3.96m, "DeepSeek 官方参考价"),
        ("deepseek-flash", 0.30m, 1.20m, "DeepSeek 官方参考价"),
        ("deepseek-reasoner", 0.55m, 2.19m, "DeepSeek 官方参考价"),
        ("deepseek-r1", 0.55m, 2.19m, "DeepSeek 官方参考价"),
        ("deepseek-chat", 0.27m, 1.10m, "DeepSeek 官方参考价"),
        ("deepseek-v3", 0.27m, 1.10m, "DeepSeek 官方参考价"),
        // Qwen / 阿里云百炼（美元折算参考价，原币人民币见日志自动单列核算）
        ("qwen-vl-max", 0.22m, 0.56m, "阿里云百炼参考价"),
        ("qwen-vl-plus", 0.11m, 0.28m, "阿里云百炼参考价"),
        ("qwen-max", 1.60m, 6.40m, "通义千问参考价"),
        ("qwen-plus", 0.40m, 1.20m, "通义千问参考价"),
        ("qwen-turbo", 0.05m, 0.20m, "通义千问参考价"),
        ("qwen3", 0.40m, 1.20m, "通义千问参考价"),
        // Doubao / 火山方舟（美元折算参考价，原币人民币已由网关日志自动按官方阶梯价单列核算）
        ("doubao-seed-2-0-pro", 0.45m, 2.25m, "火山方舟 2.0 参考价"),
        ("doubao-seed-2-0-code", 0.45m, 2.25m, "火山方舟 2.0 参考价"),
        ("doubao-seed-2-0-lite", 0.085m, 0.50m, "火山方舟 2.0 参考价"),
        ("doubao-seed-2-0-mini", 0.03m, 0.28m, "火山方舟 2.0 参考价"),
        ("doubao-seed-1-6-flash", 0.02m, 0.21m, "火山方舟 1.6 参考价"),
        ("doubao-seed-1-6", 0.11m, 1.12m, "火山方舟 1.6 参考价"),
        ("doubao-1-5-vision", 0.42m, 1.25m, "火山方舟 1.5 视觉参考价"),
        ("doubao-1-5-pro", 0.11m, 0.28m, "火山方舟 1.5 参考价"),
        ("doubao-1-5-lite", 0.04m, 0.085m, "火山方舟 1.5 参考价"),
        ("doubao-tts", 0.80m, 1.60m, "豆包语音估算参考价"),
        ("doubao-seed-tts", 0.80m, 1.60m, "豆包语音估算参考价"),
    ];

    public static ReferencePriceMatch? TryMatch(string? rawModelName)
    {
        if (string.IsNullOrWhiteSpace(rawModelName)) return null;
        var clean = rawModelName.Trim().ToLowerInvariant();
        // 剥离常见代理前缀（如 openai/gpt-4.1、anthropic/claude-sonnet-4）
        var slashIdx = clean.LastIndexOf('/');
        if (slashIdx >= 0 && slashIdx < clean.Length - 1)
            clean = clean[(slashIdx + 1)..];

        foreach (var (prefix, inputUsd, outputUsd, source) in Rules)
        {
            if (clean.StartsWith(prefix, StringComparison.Ordinal))
                return new ReferencePriceMatch(inputUsd, outputUsd, source);
        }
        return null;
    }
}
