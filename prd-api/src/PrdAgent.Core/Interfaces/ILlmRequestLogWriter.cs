using PrdAgent.Core.Models;

namespace PrdAgent.Core.Interfaces;

public static class LlmRequestLogContextItems
{
    public const string LifecycleStarted = "llmgw.request-log.lifecycle-started";
}

public record LlmLogStart(
    string RequestId,
    string Provider,
    string Model,
    string? ApiBase,
    string? Path,
    string? HttpMethod,
    Dictionary<string, string>? RequestHeadersRedacted,
    string RequestBodyRedacted,
    string? RequestBodyHash,
    string? QuestionText,
    int? SystemPromptChars,
    string? SystemPromptHash,
    string? SystemPromptText,
    int? MessageCount,
    string? GroupId,
    string? SessionId,
    string? UserId,
    string? ViewRole,
    int? DocumentChars,
    string? DocumentHash,
    int? UserPromptChars,
    DateTime StartedAt,
    string? RequestType = null,
    string? AppCallerCode = null,
    string? PlatformId = null,
    string? PlatformName = null,
    /// <summary>本次调用使用的协议（池条目 Protocol > 模型 Protocol > 平台 PlatformType）</summary>
    string? Protocol = null,
    /// <summary>协议/模型解析来源说明（调试用）</summary>
    string? ResolutionReason = null,
    /// <summary>模型解析类型（0=直连单模型, 1=默认模型池, 2=专属模型池）</summary>
    ModelResolutionType? ModelResolutionType = null,
    string? ModelGroupId = null,
    string? ModelGroupName = null,
    // Exchange 中继信息
    bool? IsExchange = null,
    string? ExchangeId = null,
    string? ExchangeName = null,
    string? ExchangeTransformerType = null,
    List<LlmProviderAttempt>? ProviderAttempts = null,
    // 图片引用（参考图 COS URL，用于日志页展示）
    List<LlmImageReference>? ImageReferences = null,
    // 模型降级信息
    bool? IsFallback = null,
    string? FallbackReason = null,
    string? ExpectedModel = null,
    // 健康探活标记
    bool? IsHealthProbe = null,
    /// <summary>本次请求是否流式（来自请求体 stream 字段）</summary>
    bool? IsStreaming = null,
    /// <summary>
    /// 网关传输路径观测标记（S2）：http / direct / admin-probe。
    /// 由构建日志的位置权威标注；为 null 时写入器兜底为调用上下文的 GatewayTransport（默认 direct）。
    /// </summary>
    string? GatewayTransport = null,
    /// <summary>入口/Provider 参数策略：default-drop / strict-require。</summary>
    string? ParameterPolicy = null,
    /// <summary>入口适配器或 Provider adapter 丢弃的参数名。</summary>
    List<string>? DroppedParameters = null,
    /// <summary>调用来源系统：map / external / console / workflow 等。</summary>
    string? SourceSystem = null,
    /// <summary>入口协议：gw-native / openai-compatible / claude-compatible / gemini-compatible。</summary>
    string? IngressProtocol = null,
    /// <summary>调用方展示标题，优先来自 GW 入口上下文。</summary>
    string? AppCallerTitle = null,
    /// <summary>模型策略：auto / pool / pinned。</summary>
    string? ModelPolicy = null,
    /// <summary>显式指定的 GW 模型池 ID。</summary>
    string? ModelPoolId = null,
    decimal? InputPricePerMillion = null,
    decimal? OutputPricePerMillion = null,
    /// <summary>缓存命中输入单价快照。</summary>
    decimal? CachedInputPricePerMillion = null,
    /// <summary>写入缓存输入单价快照。</summary>
    decimal? CacheWritePricePerMillion = null,
    decimal? PricePerCall = null,
    string? PriceCurrency = null,
    /// <summary>价格来源：upstream / admin / migrated。</summary>
    string? PriceSource = null,
    /// <summary>价格观测时间。</summary>
    DateTime? PriceObservedAt = null,
    /// <summary>产生本条请求日志的发布 commit；为空时写入器从 GIT_COMMIT 兜底。</summary>
    string? ReleaseCommit = null,
    /// <summary>MAP 业务运行 ID，用于把 GW 请求日志反查到业务 run。</summary>
    string? RunId = null,
    string? TenantId = null,
    string? TeamId = null,
    string? ServiceKeyId = null,
    string? ClientCode = null,
    string? Environment = null,
    string? ServiceKeyPrefix = null,
    string? PromptPolicyId = null,
    int? PromptPolicyVersion = null,
    string? PromptPolicyHash = null,
    string? LogicalModelId = null,
    string? LogicalModelPublicId = null,
    string? OfferingId = null,
    string? OfferingTargetKind = null,
    string? Operation = null,
    string? LogicalRequestId = null,
    string? ProviderTaskId = null,
    string? TaskPermitId = null,
    string? TaskLeaseRunId = null,
    long? TaskLeaseFence = null,
    string? ExecutionOrigin = null,
    string? TriggerCredentialId = null,
    string? TriggerActorUserId = null,
    string? SourceDeployment = null,
    string? SourceTask = null);

public record LlmLogDone(
    int? StatusCode,
    Dictionary<string, string>? ResponseHeaders,
    int? InputTokens,
    int? OutputTokens,
    int? CacheCreationInputTokens,
    int? CacheReadInputTokens,
    string? TokenUsageSource,
    int? ImageSuccessCount,
    string? AnswerText,
    /// <summary>AI 思考过程文本（reasoning_content / &lt;think&gt; 标签内容）</summary>
    string? ThinkingText,
    int? AssembledTextChars,
    string? AssembledTextHash,
    string Status,
    DateTime EndedAt,
    long? DurationMs,
    /// <summary>函数调用（tool_calls）OpenAI 形状序列化 JSON；无则 null</summary>
    string? ResponseToolCalls = null,
    /// <summary>函数调用条数</summary>
    int? ToolCallCount = null,
    /// <summary>完成原因（上游 finish_reason / stop_reason）</summary>
    string? FinishReason = null,
    decimal? EstimatedInputCost = null,
    decimal? EstimatedOutputCost = null,
    /// <summary>缓存命中输入部分的成本。</summary>
    decimal? EstimatedCacheReadCost = null,
    /// <summary>写入缓存部分的成本（Anthropic 一类协议）。</summary>
    decimal? EstimatedCacheWriteCost = null,
    decimal? EstimatedCallCost = null,
    decimal? EstimatedCost = null,
    string? EstimatedCostCurrency = null,
    decimal? EstimatedCostUsd = null,
    /// <summary>这次调用算没算出钱：priced / unpriced / stale_currency / no_usage。</summary>
    string? CostStatus = null,
    /// <summary>算不出钱时的人话原因。</summary>
    string? CostUnpricedReason = null,
    List<LlmProviderAttempt>? ProviderAttempts = null,
    string? Provider = null,
    string? Model = null,
    string? ApiBase = null,
    string? Path = null,
    string? PlatformId = null,
    string? PlatformName = null,
    string? Protocol = null,
    string? ResolutionReason = null,
    ModelResolutionType? ModelResolutionType = null,
    string? ModelGroupId = null,
    string? ModelGroupName = null,
    decimal? ProviderReportedCost = null,
    string? ProviderCostCurrency = null,
    List<LlmLogImagePayload>? OutputImagePayloads = null,
    int? ReasoningTokens = null,
    bool? CacheCreationCountedInsideInput = null,
    string? CostKind = null,
    string? ProviderTaskId = null,
    string? ServiceTier = null);

public sealed record LlmLogImagePayload(
    string? Base64Data,
    string? SourceUrl,
    string MimeType);

/// <summary>失败时仅附加已发送请求的上游身份，未发送时保留原始错误行为。</summary>
public readonly record struct LlmLogError(string Error, int? StatusCode, string? Provider = null, string? Model = null);

public interface ILlmRequestLogWriter
{
    Task<string?> StartAsync(LlmLogStart start, CancellationToken ct = default);
    /// <summary>
    /// 在异步供应商返回任务 ID 后补齐提交日志的任务关联。
    /// 已存在的业务逻辑请求 ID 必须保留，仅在缺失时使用 fallbackLogicalRequestId。
    /// </summary>
    Task BindProviderTaskAsync(
        string logId,
        string providerTaskId,
        string? fallbackLogicalRequestId = null,
        CancellationToken ct = default)
        => Task.CompletedTask;
    void MarkFirstByte(string logId, DateTime at);
    void MarkDone(string logId, LlmLogDone done);
    void MarkError(string logId, string error, int? statusCode = null);
    void MarkError(string logId, LlmLogError failure) => MarkError(logId, failure.Error, failure.StatusCode);
}
