using PrdAgent.Core.Attributes;
using PrdAgent.Core.Interfaces;

namespace PrdAgent.Core.Models;

/// <summary>
/// 网关传输路径观测标记常量（S2）。SSOT，禁止在别处裸写字符串。
/// </summary>
public static class GatewayTransports
{
    /// <summary>经独立网关 serving（/gw/v1/*）执行；网关引擎未收到传输标记时同样按此记录。</summary>
    public const string Http = "http";
    /// <summary>管理侧只读供应商探测（如刷新 /models），不属于用户生成请求。</summary>
    public const string AdminProbe = "admin-probe";
    /// <summary>绕开网关池调度的直连（ModelLab/Arena 锁定 platform+model、ModelDomainService 兜底直连）。</summary>
    public const string Direct = "direct";
}

/// <summary>
/// 单条网关日志所代表的上游操作。RequestType 表示能力，Operation 表示这次 HTTP 调用在异步任务中的角色。
/// </summary>
public static class GatewayOperations
{
    public const string Invoke = "invoke";
    public const string Submit = "submit";
    public const string Status = "status";
    public const string Download = "download";
    public const string Cancel = "cancel";
    public const string Probe = "probe";

    public static string Resolve(
        string? requestType,
        string? httpMethod,
        string? path,
        string? declaredOperation = null,
        bool? isHealthProbe = null)
    {
        if (isHealthProbe == true) return Probe;

        var method = httpMethod?.Trim().ToUpperInvariant();
        var isVideo = string.Equals(requestType, ModelTypes.VideoGen, StringComparison.OrdinalIgnoreCase);
        if (!isVideo) return Invoke;

        var declared = declaredOperation?.Trim().ToLowerInvariant();
        if (declared == Status && method == "GET") return Status;
        if (declared == Download && method == "GET") return Download;
        if (declared == Cancel && method == "DELETE") return Cancel;
        if (declared == Submit && method == "POST") return Submit;
        if (declared == Invoke && method == "POST") return Invoke;

        if (method == "DELETE") return Cancel;
        if (method == "GET")
            return path?.Contains("/content", StringComparison.OrdinalIgnoreCase) == true
                ? Download
                : Status;
        return method == "POST" ? Submit : Invoke;
    }

    public static bool IsBusiness(string? operation)
        => operation is Invoke or Submit;

    public static bool CountsPricePerCall(string? operation)
        => IsBusiness(operation);
}

/// <summary>
/// 大模型请求日志（用于调试与监控；注意：不得存储 PRD 原文与敏感信息）
/// </summary>
[AppOwnership(AppNames.Llm, AppNames.LlmDisplay, IsPrimary = true)]
public class LlmRequestLog
{
    public string Id { get; set; } = Guid.NewGuid().ToString();

    /// <summary>服务端解析的租户边界；所有查询和费用聚合必须以此为首要过滤条件。</summary>
    public string TenantId { get; set; } = string.Empty;
    public string? TeamId { get; set; }
    /// <summary>服务端鉴权解析出的工作负载身份。不得写入密钥明文或 KeyHash。</summary>
    public string? ServiceKeyId { get; set; }
    public string? ClientCode { get; set; }
    public string? Environment { get; set; }
    public string? ServiceKeyPrefix { get; set; }

    // 关联/定位
    public string RequestId { get; set; } = string.Empty;
    /// <summary>
    /// 产生本条请求日志的发布 commit。用于发布 gate 只接受同一 commit 的运行证据。
    /// </summary>
    public string? ReleaseCommit { get; set; }
    public string? GroupId { get; set; }
    public string? SessionId { get; set; }
    public string? RunId { get; set; }
    /// <summary>来自网关核验后的任务事实，不存储许可密钥或用户输入。</summary>
    public string? TaskPermitId { get; set; }
    public string? TaskLeaseRunId { get; set; }
    public long? TaskLeaseFence { get; set; }
    public string? ExecutionOrigin { get; set; }
    public string? TriggerCredentialId { get; set; }
    public string? TriggerActorUserId { get; set; }
    public string? SourceDeployment { get; set; }
    public string? SourceTask { get; set; }

    /// <summary>一次用户动作或异步任务的稳定关联 ID；同一任务的 submit/status/download 共用。</summary>
    public string? LogicalRequestId { get; set; }
    /// <summary>供应商异步任务 ID；与每次 HTTP 往返的 ProviderRequestId 分开。</summary>
    public string? ProviderTaskId { get; set; }
    /// <summary>serving 写入实例。缺失时不能按日志年龄推断进程已经死亡。</summary>
    public string? WriterInstanceId { get; set; }
    public string? LifecycleReason { get; set; }
    public DateTime? LifecycleReconciledAt { get; set; }
    public string? UserId { get; set; }
    public string? ViewRole { get; set; }

    // 本次调用类型/用途（用于追溯"这次请求是做什么的"）
    // - RequestType: 推理/意图/识图/生图/unknown/...
    // - AppCallerCode: 业务侧用途标识（如 prd-agent-desktop.chat.sendmessage::chat）
    // - AppCallerCodeDisplayName: 中文显示名（日志写入时从 AppCallerRegistry 获取，自包含）
    public string? RequestType { get; set; }
    /// <summary>本条物理调用的角色：invoke/submit/status/download/cancel/probe。</summary>
    public string? Operation { get; set; }
    public string? AppCallerCode { get; set; }
    /// <summary>
    /// AppCallerCode 的中文显示名（日志写入时一次性保存，确保日志自包含）
    /// </summary>
    public string? AppCallerCodeDisplayName { get; set; }

    /// <summary>
    /// GW 入口侧传入的调用方展示标题。被动注册 appCaller 时用于解释来源，不覆盖 MAP 注册表显示名。
    /// </summary>
    public string? AppCallerTitle { get; set; }

    /// <summary>
    /// 调用来源系统：map / external / console / workflow 等。
    /// </summary>
    public string? SourceSystem { get; set; }

    /// <summary>
    /// 入口协议：gw-native / openai-compatible / claude-compatible / gemini-compatible。
    /// </summary>
    public string? IngressProtocol { get; set; }

    // Provider / 模型信息
    /// <summary>调用方选择的稳定逻辑模型标识。</summary>
    public string? LogicalModelId { get; set; }
    public string? LogicalModelPublicId { get; set; }
    /// <summary>网关实际命中的上游 Offering。</summary>
    public string? OfferingId { get; set; }
    public string? OfferingTargetKind { get; set; }
    public string Provider { get; set; } = string.Empty; // Claude/OpenAI/...
    public string Model { get; set; } = string.Empty;
    public string? ApiBase { get; set; }
    public string? Path { get; set; }
    /// <summary>
    /// 外部请求 HTTP Method（GET/POST/...），用于管理后台回放/复制 curl。
    /// </summary>
    public string? HttpMethod { get; set; }

    // 平台信息（来自 LLMPlatform）
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }

    /// <summary>
    /// 本次调用使用的协议（解析阶段算定：池条目 Protocol > 模型 Protocol > 平台 PlatformType）。
    /// 仅追加字段，存量日志为 null，老查询不受影响。
    /// </summary>
    public string? Protocol { get; set; }

    /// <summary>
    /// 协议/模型解析的来源说明（用于调试，记录最终命中的协议层级与原因）。
    /// 仅追加字段，存量日志为 null。
    /// </summary>
    public string? ResolutionReason { get; set; }

    /// <summary>
    /// 本次调用的网关传输路径（观测标记，S2）：
    /// - "http"：经独立网关 serving（/gw/v1/*）执行
    /// - "admin-probe"：管理侧只读供应商探测（如刷新 /models），不属于用户生成请求
    /// - "direct"：绕开网关池调度的直连；全量迁移发布前业务生成路径不得出现
    /// 存量日志可能为 null，或是已退场的 "inproc" / "shadow"（MAP 进程内直连与影子比对时期写入）。
    /// 用于日志页/排障辨识请求走了哪条传输通道。
    /// </summary>
    public string? GatewayTransport { get; set; }

    /// <summary>
    /// GW 路由模型策略：auto / pool / pinned。
    /// </summary>
    public string? ModelPolicy { get; set; }

    /// <summary>
    /// 请求显式指定的 GW 模型池 ID。与实际命中的 ModelGroupId 分开记录，便于排查 pool 策略是否被改写。
    /// </summary>
    public string? ModelPoolId { get; set; }

    /// <summary>
    /// 入口/Provider 参数策略：default-drop / strict-require。
    /// </summary>
    public string? ParameterPolicy { get; set; }

    /// <summary>提示词策略只记录不可逆元数据，禁止保存策略正文。</summary>
    public string? PromptPolicyId { get; set; }
    public int? PromptPolicyVersion { get; set; }
    public string? PromptPolicyHash { get; set; }

    /// <summary>
    /// 入口适配器或 Provider adapter 丢弃的参数名。
    /// </summary>
    public List<string>? DroppedParameters { get; set; }

    // 模型池信息（来自 ModelGroup）
    /// <summary>
    /// 模型解析类型（0=直连单模型, 1=默认模型池, 2=专属模型池）
    /// </summary>
    public ModelResolutionType? ModelResolutionType { get; set; }
    /// <summary>使用的模型池ID</summary>
    public string? ModelGroupId { get; set; }
    /// <summary>使用的模型池名称</summary>
    public string? ModelGroupName { get; set; }

    // 请求（密钥已隐藏；正文按后端策略可能为摘要/占位符）
    public Dictionary<string, string>? RequestHeadersRedacted { get; set; }
    public string RequestBodyRedacted { get; set; } = string.Empty;
    public string? RequestBodyHash { get; set; }
    /// <summary>
    /// requestBodyRedacted 原始字符数（落库前，未截断）
    /// </summary>
    public int? RequestBodyChars { get; set; }
    /// <summary>
    /// 是否对 requestBodyRedacted 做过截断（落库时为了控制体积）
    /// </summary>
    public bool? RequestBodyTruncated { get; set; }
    public int? SystemPromptChars { get; set; }
    public string? SystemPromptHash { get; set; }
    /// <summary>
    /// 实际发送给模型的 system prompt（用于管理员调试；可能为空；超长会被截断）
    /// </summary>
    public string? SystemPromptText { get; set; }
    public int? MessageCount { get; set; }

    // 文档元信息（不落盘 PRD 原文）
    public int? DocumentChars { get; set; }
    public string? DocumentHash { get; set; }

    /// <summary>
    /// 用户提示词字符数（本次请求 messages 中所有 user 内容长度总和；不含 system prompt）
    /// </summary>
    public int? UserPromptChars { get; set; }

    /// <summary>
    /// Token 统计来源：
    /// - reported：上游 Provider 返回 usage
    /// - estimated：本系统估算（如上游未返回 usage）
    /// - missing：未上报/未知
    /// </summary>
    public string? TokenUsageSource { get; set; }
    /// <summary>上游回执实际返回的服务档位。历史请求及未回报时为空。</summary>
    public string? ServiceTier { get; set; }

    /// <summary>
    /// 生图成功张数（文本模型不使用该字段）
    /// </summary>
    public int? ImageSuccessCount { get; set; }

    // 交互内容（仅脱敏 token/密钥；PRD 正文不落盘由上游保证）
    // - QuestionText/AnswerText 用于管理后台快速查看
    // - 单条上限 200k 字符（超出会被截断；并记录 hash/长度用于对照）
    public string? QuestionText { get; set; }
    public string? AnswerText { get; set; }
    /// <summary>
    /// AI 思考过程文本（DeepSeek reasoning_content / &lt;think&gt; 标签内容），与 AnswerText 分开存储。
    /// </summary>
    public string? ThinkingText { get; set; }
    public int? AnswerTextChars { get; set; }
    public string? AnswerTextHash { get; set; }

    // 响应（不再记录 rawSSE）
    public int? StatusCode { get; set; }
    public Dictionary<string, string>? ResponseHeaders { get; set; }

    /// <summary>
    /// 函数调用（tool_calls）——OpenAI 形状的 tool_calls 序列化 JSON（协议保真观测：
    /// 网关把上游 tool_calls / Claude tool_use 归一为 OpenAI 形状后落盘，供日志页可视化。
    /// 与 AnswerText 同款截断；无函数调用为 null）。
    /// </summary>
    public string? ResponseToolCalls { get; set; }
    /// <summary>函数调用条数（&gt;0 时日志列表显示「函数调用」chip）。</summary>
    public int? ToolCallCount { get; set; }

    /// <summary>完成原因（上游 finish_reason / stop_reason：stop/length/tool_calls 等；存量日志为 null）。</summary>
    public string? FinishReason { get; set; }

    /// <summary>本次请求是否流式（来自请求体 stream 字段；存量日志为 null）。</summary>
    public bool? IsStreaming { get; set; }
    public int? AssembledTextChars { get; set; } // 保留：用于摘要统计（与 AnswerTextChars 一致）
    public string? AssembledTextHash { get; set; } // 保留：用于摘要统计（与 AnswerTextHash 一致）
    public string? Error { get; set; }

    // usage/cache
    public int? InputTokens { get; set; }
    public int? OutputTokens { get; set; }
    /// <summary>输出 token 中的推理 token；已包含在 OutputTokens 内，不重复计费。</summary>
    public int? ReasoningTokens { get; set; }
    public int? CacheCreationInputTokens { get; set; }
    public int? CacheReadInputTokens { get; set; }
    /// <summary>缓存创建 token 是否已包含在 InputTokens 中。</summary>
    public bool? CacheCreationCountedInsideInput { get; set; }

    // 成本快照（来自 GW 模型池成员价格配置；按请求完成时的 token 用量计算）
    public decimal? InputPricePerMillion { get; set; }
    public decimal? OutputPricePerMillion { get; set; }
    public decimal? CachedInputPricePerMillion { get; set; }
    public decimal? CacheWritePricePerMillion { get; set; }
    public decimal? PricePerCall { get; set; }
    /// <summary>本次实际路由的计价方式。缺少价格快照时保持未知。</summary>
    public string? BillingMode { get; set; }
    public string? PriceCurrency { get; set; }
    /// <summary>价格来源：upstream / admin / migrated；空表示这份价格没有来源可考。</summary>
    public string? PriceSource { get; set; }
    /// <summary>价格观测时间，用于事后判断这笔账是按多久以前的价算的。</summary>
    public DateTime? PriceObservedAt { get; set; }
    public decimal? EstimatedInputCost { get; set; }
    public decimal? EstimatedOutputCost { get; set; }
    /// <summary>缓存命中输入部分的成本；没有缓存或没有缓存价时为 null。</summary>
    public decimal? EstimatedCacheReadCost { get; set; }
    /// <summary>写入缓存部分的成本；Anthropic 一类协议才有。</summary>
    public decimal? EstimatedCacheWriteCost { get; set; }
    public decimal? EstimatedCallCost { get; set; }
    public decimal? EstimatedCost { get; set; }
    public string? EstimatedCostCurrency { get; set; }
    public decimal? EstimatedCostUsd { get; set; }
    /// <summary>
    /// 这次调用到底算没算出钱：<c>priced</c> 算出来了 / <c>unpriced</c> 缺价算不出 /
    /// <c>stale_currency</c> 价格不是 USD 口径，不敢记账 / <c>no_usage</c> 上游没给 token 用量。
    ///
    /// 存在的理由是限额：算不出钱的调用如果静默当成零成本，限额就是个摆设。
    /// 这个字段让「没算出来」变成可数、可看、可拦的事实。
    /// </summary>
    public string? CostStatus { get; set; }
    /// <summary>算不出钱时的人话原因，直接给控制台显示。</summary>
    public string? CostUnpricedReason { get; set; }
    /// <summary>金额证据性质，取值见 GatewayCostKind。</summary>
    public string? CostKind { get; set; }
    /// <summary>请求开始时价格字段的不可逆 SHA-256 快照，用于证明 estimated 的复算口径。</summary>
    public string? PriceSnapshotHash { get; set; }
    /// <summary>供应商响应头返回的请求标识，用于关联 provider actual；不接受客户端自报。</summary>
    public string? ProviderRequestId { get; set; }
    public decimal? ProviderReportedCost { get; set; }
    public string? ProviderCostCurrency { get; set; }
    public string? FxSnapshotId { get; set; }
    public string? ReconciliationStatus { get; set; }
    public decimal? ReconciliationDelta { get; set; }

    // Exchange 中继信息
    /// <summary>是否为 Exchange 中继请求</summary>
    public bool? IsExchange { get; set; }
    /// <summary>Exchange 配置 ID</summary>
    public string? ExchangeId { get; set; }
    /// <summary>Exchange 显示名称（自包含）</summary>
    public string? ExchangeName { get; set; }
    /// <summary>Exchange 转换器类型</summary>
    public string? ExchangeTransformerType { get; set; }

    /// <summary>
    /// 上游尝试链快照。当前至少记录最终发送尝试；发生 fallback 时可记录原池不可用候选。
    /// 后续真实 provider retry/fallback 可继续追加到同一结构。
    /// </summary>
    public List<LlmProviderAttempt>? ProviderAttempts { get; set; }

    // 健康探活标记
    /// <summary>是否为健康探活请求（后台自动发送，非用户触发）</summary>
    public bool? IsHealthProbe { get; set; }

    // 模型降级/回退信息
    /// <summary>是否发生了模型降级（期望模型与实际模型不一致，或模型池回退）</summary>
    public bool? IsFallback { get; set; }
    /// <summary>降级原因（如：模型池中所有模型不可用，回退到直连模型）</summary>
    public string? FallbackReason { get; set; }
    /// <summary>期望使用的模型名称</summary>
    public string? ExpectedModel { get; set; }

    // 图片引用（用于管理后台日志页展示参考图 COS URL，不存 base64）
    /// <summary>
    /// 本次请求涉及的图片引用列表（参考图、蒙版等），仅存元数据和 COS URL
    /// </summary>
    public List<LlmImageReference>? ImageReferences { get; set; }

    // ===== 新版图片日志（简化架构：前端传 URL → 直写日志，无需 UploadArtifact 中转） =====
    /// <summary>输入参考图列表（COS URL 来自前端上传）</summary>
    public List<LlmLogImage>? InputImages { get; set; }
    /// <summary>生成结果图列表（COS URL 来自生图结果）</summary>
    public List<LlmLogImage>? OutputImages { get; set; }
    /// <summary>响应图片异步持久化状态：pending / stored / failed / queue_full。</summary>
    public string? OutputImageCaptureStatus { get; set; }
    /// <summary>响应图片异步持久化失败原因；不包含图片正文。</summary>
    public string? OutputImageCaptureError { get; set; }
    public DateTime? OutputImageCapturedAt { get; set; }

    // 时序
    public DateTime StartedAt { get; set; } = DateTime.UtcNow;
    public DateTime? FirstByteAt { get; set; }
    public DateTime? EndedAt { get; set; }
    public long? DurationMs { get; set; }

    // 状态
    public string Status { get; set; } = "running"; // running/succeeded/failed/cancelled
}

/// <summary>
/// LLM 请求日志中的图片引用（不存 base64，仅存 COS URL 和元数据）
/// </summary>
public class LlmImageReference
{
    public string? Sha256 { get; set; }
    public string? CosUrl { get; set; }
    public string? Label { get; set; }
    public string? MimeType { get; set; }
    public long? SizeBytes { get; set; }
}

public class LlmProviderAttempt
{
    /// <summary>终态型号和线路必须取自同一次已触达的发送。后续轮询、未发送的候选都不算换线。</summary>
    public static LlmProviderAttempt? LastRoutedSend(List<LlmProviderAttempt>? attempts)
    {
        var sent = attempts?.LastOrDefault(a => a.Stage == "send" && a.ReachedProvider == true);
        return sent?.ProviderOfferingId is null ? null : sent;
    }

    public string? AttemptId { get; set; }
    public string? ProviderRequestId { get; set; }
    public string? ProviderTaskId { get; set; }
    public int? InputTokens { get; set; }
    public int? OutputTokens { get; set; }
    public decimal? ProviderReportedCost { get; set; }
    public string? ProviderCostCurrency { get; set; }

    public int Order { get; set; }
    public string Stage { get; set; } = "send";
    public string? Provider { get; set; }
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }
    public string? Model { get; set; }
    /// <summary>仅供终态写入使用，避免首选线路与最终触达线路混用。只保留来源站点，不携带认证、请求体或参数。</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnore, System.Text.Json.Serialization.JsonIgnore]
    public (string Origin, string? TargetKind, bool IsExchange, string? Exchange, string? Name, string? Transformer)? RawRoute { get; set; }
    /// <summary>本次触达上游的线路快照。缺字段表示历史记录或不适用，空串表示此次发送没有线路 ID。</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnoreIfNull]
    public string? ProviderOfferingId { get; set; }
    /// <summary>本次实际发送的语音计费资源。缺字段表示历史记录或不适用，空串表示已检查但未能确认。</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnoreIfNull]
    public string? SpeechBillingResourceId { get; set; }
    /// <summary>与本次发送对应的语音线路。重试换线时不能沿用首次选择。</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnoreIfNull]
    public string? SpeechOfferingId { get; set; }
    public string? ModelGroupId { get; set; }
    public string? ModelGroupName { get; set; }
    public string? Protocol { get; set; }
    public string? Transport { get; set; }
    public bool? ReachedProvider { get; set; }
    public string Status { get; set; } = "selected";
    public string? Reason { get; set; }
    public int? StatusCode { get; set; }
    public long? DurationMs { get; set; }
    public string? Error { get; set; }
    public DateTime? EndedAt { get; set; }
}

/// <summary>
/// 日志中的图片记录（输入参考图 / 输出生成图），仅存 COS URL
/// </summary>
public class LlmLogImage
{
    /// <summary>COS 地址（展示用，有水印时为水印版）</summary>
    public string Url { get; set; } = string.Empty;
    /// <summary>原图 COS 地址（无水印）</summary>
    public string? OriginalUrl { get; set; }
    /// <summary>标签（如"手绘草图"、"参考图"、"生成结果"）</summary>
    public string? Label { get; set; }
    public string? Sha256 { get; set; }
    public string? MimeType { get; set; }
    public long? SizeBytes { get; set; }
}
