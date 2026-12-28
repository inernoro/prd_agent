using PrdAgent.Core.Models;

namespace PrdAgent.Core.LlmGateway;

/// <summary>
/// 模型调度执行器接口
/// 用于单元测试时可以 Mock 模型池数据
/// </summary>
public interface IModelResolver
{
    /// <summary>
    /// 解析模型调度结果
    /// </summary>
    /// <param name="appCallerCode">应用调用标识</param>
    /// <param name="modelType">模型类型</param>
    /// <param name="expectedModel">期望模型名（可选，用于日志记录）</param>
    /// <param name="ct">取消令牌</param>
    /// <returns>调度结果</returns>
    Task<ModelResolutionResult> ResolveAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default);

    /// <summary>只读候选元信息，不认领半开租约；未支持时失败关闭。</summary>
    Task<ModelResolutionResult> ResolveMetadataAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
        => Task.FromResult(ModelResolutionResult.NotFound(
            expectedModel, "当前模型调度器不支持只读模型元信息",
            GatewayRouteFailure.OfferingUnresolvable, "resolver-capability", appCallerCode));

    /// <summary>
    /// 按已经持久化的 Offering ID 恢复精确路由。用于异步任务在提交成功后继续轮询或下载，
    /// 禁止重新进入负载均衡而命中另一个上游。
    /// </summary>
    Task<ModelResolutionResult> ResolveOfferingAsync(
        string appCallerCode,
        string modelType,
        string offeringId,
        CancellationToken ct = default)
        => Task.FromResult(ModelResolutionResult.NotFound(
            offeringId,
            "当前模型调度器不支持按 Offering 恢复路由",
            GatewayRouteFailure.OfferingUnresolvable,
            "resolver-capability",
            appCallerCode,
            offeringId: offeringId));

    /// <summary>
    /// 获取指定 AppCallerCode 的可用模型池列表
    /// </summary>
    Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
        string appCallerCode,
        string modelType,
        CancellationToken ct = default);

    /// <summary>
    /// 记录模型调用成功
    /// </summary>
    Task RecordSuccessAsync(ModelResolutionResult resolution, CancellationToken ct = default);

    /// <summary>
    /// 记录模型调用失败
    /// </summary>
    Task RecordFailureAsync(ModelResolutionResult resolution, CancellationToken ct = default);

    /// <summary>
    /// 记录确定性不可用故障。用于模型不存在、能力不匹配、凭据失效等重试不会自行恢复的配置问题，
    /// 立即将对应上游移出调度，避免后续用户重复遇到同一错误。
    /// </summary>
    Task RecordUnavailableAsync(ModelResolutionResult resolution, CancellationToken ct = default);

    /// <summary>当次请求内某口袋命中计费/余额不足时，将其标为耗尽并按财务充值计划返回下次自动恢复时间。</summary>
    Task<DateTime?> MarkPocketExhaustedAsync(
        string tenantId,
        string pocketGroupId,
        int slot,
        string errorCode,
        string reason,
        CancellationToken ct = default,
        string? expectedKeyFingerprint = null,
        string? expectedKeyVersion = null)
        => Task.FromResult<DateTime?>(null);

    /// <summary>到达财务充值时间的回血试探调用成功后，将口袋状态正式切回 ready（核验凭据版本/密钥指纹与耗尽态），返回本次原子更新是否实际命中恢复。</summary>
    Task<bool> MarkPocketRecoveredAsync(
        string tenantId,
        string pocketGroupId,
        int slot,
        CancellationToken ct = default,
        string? expectedKeyFingerprint = null,
        string? expectedKeyVersion = null)
        => Task.FromResult(false);

    /// <summary>为异步任务（如视频生成）绑定提交成功时实际使用的口袋，供后续状态查询与下载精确回到原账号密钥。</summary>
    Task BindAsyncTaskPocketAsync(
        string tenantId,
        string providerTaskId,
        string? offeringId,
        string pocketGroupId,
        int pocketSlot,
        string? pocketKeyFingerprint,
        CancellationToken ct = default,
        string? pocketKeyIdentityHash = null)
        => Task.CompletedTask;

    /// <summary>记录线路近期平均耗时（供最低延迟优先策略排序），默认空操作。</summary>
    Task RecordOfferingLatencyAsync(
        string? offeringId,
        long durationMs,
        CancellationToken ct = default)
        => Task.CompletedTask;
}

/// <summary>
/// 模型调度结果
/// </summary>
public class ModelResolutionResult
{
    [System.Text.Json.Serialization.JsonIgnore]
    public global::PrdAgent.GatewayTransport.ResolvedUpstreamProxy? UpstreamProxy { get; set; }

    /// <summary>调用方选择的逻辑模型 ID；旧池路径为空。</summary>
    public string? LogicalModelId { get; init; }

    /// <summary>调用方稳定使用的逻辑模型公开标识。</summary>
    public string? LogicalModelPublicId { get; init; }

    /// <summary>仅从已授权逻辑模型配置读取，供严格请求身份校验。</summary>
    public List<string> AcceptedModelAliases { get; set; } = new();

    /// <summary>本次实际命中的 Offering ID。</summary>
    public string? OfferingId { get; init; }

    /// <summary>Offering 指向的目标类型：model / exchange。</summary>
    public string? OfferingTargetKind { get; init; }

    /// <summary>Offering 级每分钟请求上限；null/0 表示不启用。</summary>
    public int? OfferingRateLimitPerMinute { get; init; }

    /// <summary>Offering 级最大并发；与平台、底层模型并发分别计数。</summary>
    public int? OfferingMaxConcurrency { get; init; }

    /// <summary>Offering 级 endpoint path 覆盖；为空时由协议适配器生成。</summary>
    public string? OfferingEndpointPath { get; init; }

    /// <summary>
    /// 调度是否成功
    /// </summary>
    public bool Success { get; init; }

    /// <summary>
    /// 错误消息（调度失败时）
    /// </summary>
    public string? ErrorMessage { get; init; }

    /// <summary>
    /// 结构化失败原因（<see cref="GatewayRouteFailure"/> 常量之一）。
    /// 应用层按它选用户文案与告警级别，禁止再对 <see cref="ErrorMessage"/> 做字符串匹配猜原因。
    /// </summary>
    public string? FailureCode { get; init; }

    /// <summary>失败发生在解析的哪一阶段（appcaller-registry / logical-model / offering / pool / pinned ...）。</summary>
    public string? FailureStage { get; init; }

    /// <summary>失败上下文：appCaller。管理员日志据此点名，不进用户文案。</summary>
    public string? FailureAppCallerCode { get; init; }

    /// <summary>失败上下文：逻辑模型 PublicId。</summary>
    public string? FailureLogicalModelPublicId { get; init; }

    /// <summary>失败上下文：Offering ID。</summary>
    public string? FailureOfferingId { get; init; }

    /// <summary>失败上下文：模型池 ID 或用户选择的池身份。</summary>
    public string? FailureModelPoolId { get; init; }

    /// <summary>面向普通用户的失败文案（结果 + 恢复动作），由结构化原因推导。</summary>
    public string UserFacingFailureMessage => GatewayRouteFailure.UserMessage(FailureCode);

    /// <summary>管理员定位串：点名 appCaller、逻辑模型、Offering、池与失败阶段。</summary>
    public string AdminFailureDiagnostic =>
        $"code={FailureCode ?? "UNCLASSIFIED"}, stage={FailureStage ?? "unknown"}, "
        + $"appCaller={FailureAppCallerCode ?? "-"}, logicalModel={FailureLogicalModelPublicId ?? "-"}, "
        + $"offering={FailureOfferingId ?? "-"}, pool={FailureModelPoolId ?? "-"}; "
        + GatewayRouteFailure.AdminHint(FailureCode);

    /// <summary>
    /// 调度类型
    /// DedicatedPool: 专属模型池
    /// DefaultPool: 默认模型池
    /// Legacy: 传统配置 (IsImageGen 等)
    /// NotFound: 未找到可用模型
    /// </summary>
    public string ResolutionType { get; init; } = "NotFound";

    /// <summary>
    /// 期望的模型名称（调用方传入）
    /// </summary>
    public string? ExpectedModel { get; init; }

    /// <summary>
    /// 实际使用的模型名称
    /// </summary>
    public string? ActualModel { get; init; }

    /// <summary>
    /// 实际使用的平台 ID
    /// </summary>
    public string? ActualPlatformId { get; init; }

    /// <summary>
    /// 实际使用的平台名称
    /// </summary>
    public string? ActualPlatformName { get; init; }

    /// <summary>
    /// 平台类型（openai, claude 等）
    /// </summary>
    public string? PlatformType { get; init; }

    /// <summary>
    /// 本次调用使用的协议（最终保证有值）。
    /// 解析优先级：池条目 Protocol > 模型 Protocol > 平台 PlatformType。
    /// P1 协议下沉：存量数据 Protocol 均为 null，最终落到 PlatformType，路由结果与改动前一致。
    /// </summary>
    public string Protocol { get; init; } = string.Empty;

    /// <summary>
    /// 协议/模型解析来源说明（调试用，记录最终命中的协议层级与原因）。
    /// </summary>
    public string? ResolutionReason { get; init; }

    /// <summary>
    /// API URL
    /// </summary>
    public string? ApiUrl { get; init; }

    /// <summary>
    /// API Key（已解密）
    /// </summary>
    public string? ApiKey { get; set; }

    /// <summary>命中的上游额度口袋组 ID（三口袋按序接力模式）。</summary>
    public string? PocketGroupId { get; set; }

    /// <summary>命中的上游额度口袋组名称。</summary>
    public string? PocketGroupName { get; set; }

    /// <summary>当前使用的口袋槽位（1=主力，2=超限，3=兜底）。</summary>
    public int? PocketSlot { get; set; }

    /// <summary>当前使用的口袋密钥安全指纹（展示脱敏摘要）。</summary>
    public string? PocketKeyFingerprint { get; set; }

    /// <summary>当前使用的口袋独立凭据版本令牌（每次换密钥即刷新，防止短密钥展示指纹碰撞导致旧请求误写回新密钥状态）。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? PocketKeyVersion { get; set; }

    /// <summary>当前口袋是否处于到达财务充值时间后的自动回血试探态。</summary>
    public bool PocketIsRefillTrial { get; set; }

    /// <summary>同一口袋组内按序待命的后备口袋（仅在当前口袋触发计费/余额不足时当次请求内无感切换；5xx 宕机不试同上游口袋）。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public List<GatewayResolvedPocket>? BackupPockets { get; set; }

    /// <summary>
    /// 模型池 ID
    /// </summary>
    public string? ModelGroupId { get; init; }

    /// <summary>
    /// 模型池名称
    /// </summary>
    public string? ModelGroupName { get; init; }

    /// <summary>
    /// 模型池代码
    /// </summary>
    public string? ModelGroupCode { get; init; }

    /// <summary>
    /// 模型在池中的优先级
    /// </summary>
    public int? ModelPriority { get; init; }

    /// <summary>
    /// 模型健康状态
    /// </summary>
    public string? HealthStatus { get; init; }

    /// <summary>
    /// 当前解析模型允许的最大输出 Token 数。
    /// null 表示模型/池未声明上限，Gateway 保持调用方请求值不变。
    /// </summary>
    public int? MaxTokens { get; init; }

    /// <summary>平台级跨实例最大并发；null/0 表示不启用平台并发门。</summary>
    public int? PlatformMaxConcurrency { get; init; }

    /// <summary>模型级跨实例最大并发；null/0 表示不启用模型并发门。</summary>
    public int? ModelMaxConcurrency { get; init; }

    /// <summary>
    /// 是否支持函数调用（function_calling 能力）。
    /// null = 未知（能力未分类，best-effort 放行）；true = 支持；false = 明确不支持（带 tools 时网关熔断报错，不骗用户）。
    /// 池路径优先读取 ModelGroupItem.Capabilities 快照；旧池成员无快照时可由解析阶段匹配的 LLMModel 能力兜底。
    /// </summary>
    public bool? SupportsFunctionCalling { get; init; }

    /// <summary>是否支持视觉输入。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsVision { get; init; }

    /// <summary>是否支持图片生成。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsImageGeneration { get; init; }

    /// <summary>是否支持 thinking/reasoning 输出。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsThinking { get; init; }

    /// <summary>是否支持结构化输出（json_schema/json_object/response_format）。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsStructuredOutput { get; init; }

    /// <summary>是否支持 token logprobs/top_logprobs。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsLogprobs { get; init; }

    /// <summary>是否支持并行工具调用（parallel_tool_calls）。false 表示明确不支持，null 表示未知。</summary>
    public bool? SupportsParallelToolCalls { get; init; }

    /// <summary>
    /// 字段级参数能力矩阵。key 为请求参数名（如 seed/stop），value=false 表示明确不支持，缺失表示未知。
    /// </summary>
    public Dictionary<string, bool>? ParameterCapabilities { get; init; }

    /// <summary>输入 Token 单价快照（币种由 PriceCurrency 指定，单位为每百万 Token）。</summary>
    public decimal? InputPricePerMillion { get; init; }

    /// <summary>输出 Token 单价快照（币种由 PriceCurrency 指定，单位为每百万 Token）。</summary>
    public decimal? OutputPricePerMillion { get; init; }

    /// <summary>缓存命中输入 Token 单价快照（每百万 Token）。null 表示没配，计价时按输入全价算。</summary>
    public decimal? CachedInputPricePerMillion { get; init; }

    /// <summary>写入缓存输入 Token 单价快照（每百万 Token）。null 表示没配，计价时按输入全价算。</summary>
    public decimal? CacheWritePricePerMillion { get; init; }

    /// <summary>每次调用固定费用快照（币种由 PriceCurrency 指定）。</summary>
    public decimal? PricePerCall { get; init; }

    /// <summary>价格币种。计价口径是 USD；非 USD 的存量价格不记账，判为 stale_currency。</summary>
    public string? PriceCurrency { get; init; }

    /// <summary>价格来源：upstream / admin / migrated。空表示存量数据，没有来源可考。</summary>
    public string? PriceSource { get; init; }

    /// <summary>价格观测时间，用于判断这份价格是不是已经陈旧。</summary>
    public DateTime? PriceObservedAt { get; init; }

    // ========== Exchange 中继信息 ==========

    /// <summary>是否为 Exchange 中继模型</summary>
    public bool IsExchange { get; init; }

    /// <summary>Exchange 配置 ID</summary>
    public string? ExchangeId { get; init; }

    /// <summary>Exchange 显示名称（自包含，用于日志）</summary>
    public string? ExchangeName { get; init; }

    /// <summary>Exchange 转换器类型（如 "fal-image-edit"）</summary>
    public string? ExchangeTransformerType { get; init; }

    /// <summary>Exchange 认证方案（如 "Bearer", "Key", "XApiKey"）</summary>
    public string? ExchangeAuthScheme { get; init; }

    /// <summary>Exchange 转换器配置</summary>
    public Dictionary<string, object>? ExchangeTransformerConfig { get; init; }

    /// <summary>
    /// 是否匹配期望
    /// </summary>
    public bool MatchedExpectation =>
        string.IsNullOrWhiteSpace(ExpectedModel) ||
        string.Equals(ExpectedModel, ActualModel, StringComparison.OrdinalIgnoreCase);

    // ========== 降级/回退信息 ==========

    /// <summary>
    /// 是否发生了降级/回退
    /// </summary>
    public bool IsFallback { get; init; }

    /// <summary>
    /// 降级原因描述
    /// </summary>
    public string? FallbackReason { get; init; }

    /// <summary>
    /// 原始配置的模型池 ID（降级前）
    /// </summary>
    public string? OriginalPoolId { get; init; }

    /// <summary>
    /// 原始配置的模型池名称（降级前）
    /// </summary>
    public string? OriginalPoolName { get; init; }

    /// <summary>
    /// 原始配置的模型列表（包含健康状态）
    /// </summary>
    public List<OriginalModelInfo>? OriginalModels { get; init; }

    /// <summary>
    /// 同一次解析阶段预计算出的后续可重试候选。
    /// 发送阶段只能消费这里的结果，不能在失败后再次调用 resolver，避免“算/发”混在一起。
    /// </summary>
    public List<ModelResolutionResult>? RetryCandidates { get; set; }

    /// <summary>
    /// 转换为 GatewayModelResolution（用于响应）
    /// </summary>
    public GatewayModelResolution ToGatewayResolution(IReadOnlyList<GatewayBillingAlert>? billingAlerts = null)
    {
        return new GatewayModelResolution
        {
            BillingAlerts = billingAlerts ?? [],
            LogicalModelId = LogicalModelId,
            LogicalModelPublicId = LogicalModelPublicId,
            AcceptedModelAliases = [.. AcceptedModelAliases],
            OfferingId = OfferingId,
            OfferingTargetKind = OfferingTargetKind,
            OfferingRateLimitPerMinute = OfferingRateLimitPerMinute,
            OfferingMaxConcurrency = OfferingMaxConcurrency,
            OfferingEndpointPath = OfferingEndpointPath,
            Success = Success,
            ErrorMessage = ErrorMessage,
            FailureCode = FailureCode,
            FailureStage = FailureStage,
            FailureAppCallerCode = FailureAppCallerCode,
            FailureLogicalModelPublicId = FailureLogicalModelPublicId,
            FailureOfferingId = FailureOfferingId,
            FailureModelPoolId = FailureModelPoolId,
            ResolutionType = ResolutionType,
            ExpectedModel = ExpectedModel,
            ActualModel = ActualModel ?? string.Empty,
            ActualPlatformId = ActualPlatformId ?? string.Empty,
            ActualPlatformName = ActualPlatformName,
            PlatformType = PlatformType,
            Protocol = Protocol,
            ResolutionReason = ResolutionReason,
            ApiUrl = ApiUrl,
            ModelGroupId = ModelGroupId,
            ModelGroupName = ModelGroupName,
            ModelGroupCode = ModelGroupCode,
            ModelPriority = ModelPriority,
            HealthStatus = HealthStatus,
            MaxTokens = MaxTokens,
            PlatformMaxConcurrency = PlatformMaxConcurrency,
            ModelMaxConcurrency = ModelMaxConcurrency,
            SupportsFunctionCalling = SupportsFunctionCalling,
            SupportsVision = SupportsVision,
            SupportsImageGeneration = SupportsImageGeneration,
            SupportsThinking = SupportsThinking,
            SupportsStructuredOutput = SupportsStructuredOutput,
            SupportsLogprobs = SupportsLogprobs,
            SupportsParallelToolCalls = SupportsParallelToolCalls,
            ParameterCapabilities = ParameterCapabilities,
            InputPricePerMillion = InputPricePerMillion,
            OutputPricePerMillion = OutputPricePerMillion,
            CachedInputPricePerMillion = CachedInputPricePerMillion,
            CacheWritePricePerMillion = CacheWritePricePerMillion,
            PricePerCall = PricePerCall,
            PriceCurrency = PriceCurrency,
            PriceSource = PriceSource,
            PriceObservedAt = PriceObservedAt,
            // 降级信息
            IsFallback = IsFallback,
            FallbackReason = FallbackReason,
            OriginalPoolId = OriginalPoolId,
            OriginalPoolName = OriginalPoolName,
            OriginalModels = OriginalModels?.Select(m => new OriginalModelDto
            {
                ModelId = m.ModelId,
                PlatformId = m.PlatformId,
                HealthStatus = m.HealthStatus,
                IsAvailable = m.IsAvailable,
                ConsecutiveFailures = m.ConsecutiveFailures
            }).ToList(),
            // Exchange 中继信息
            IsExchange = IsExchange,
            ExchangeId = ExchangeId,
            ExchangeName = ExchangeName,
            ExchangeTransformerType = ExchangeTransformerType,
            SpeechRouteContract = Services.DoubaoSpeech.RouteContract(
                ExchangeTransformerType, ExchangeTransformerConfig, ExchangeAuthScheme, ApiUrl),
            // 发送阶段所需字段（compute-then-send 原则）
            ApiKey = ApiKey,
            UpstreamProxy = UpstreamProxy,
            ExchangeAuthScheme = ExchangeAuthScheme,
            ExchangeTransformerConfig = ExchangeTransformerConfig,
            RetryCandidates = RetryCandidates,
            PocketGroupId = PocketGroupId,
            PocketGroupName = PocketGroupName,
            PocketSlot = PocketSlot,
            PocketKeyFingerprint = PocketKeyFingerprint,
            PocketKeyVersion = PocketKeyVersion,
            PocketIsRefillTrial = PocketIsRefillTrial,
            BackupPockets = BackupPockets is { Count: > 0 } ? [.. BackupPockets] : null
        };
    }

    /// <summary>
    /// 构造一条失败解析。
    ///
    /// <paramref name="failureCode"/> **没有默认值，编译期必填**（<see cref="GatewayRouteFailure"/> 常量之一）。
    /// 之前它是可选参数 + 一条源码守卫；但源码守卫只能按字面量匹配，
    /// 一旦调用方改成传变量（例如「空池 vs 全熔断」那处按情况算出来的码）守卫就误报，
    /// 而放宽守卫又会让「真的忘了带」重新溜过去。把它变成必填参数，
    /// 由编译器兜底：漏一处直接编译不过，比任何源码扫描都硬。
    /// </summary>
    public static ModelResolutionResult NotFound(
        string? expectedModel,
        string message,
        string failureCode,
        string? stage = null,
        string? appCallerCode = null,
        string? logicalModelPublicId = null,
        string? offeringId = null,
        string? modelPoolId = null)
    {
        return new ModelResolutionResult
        {
            Success = false,
            ResolutionType = "NotFound",
            ExpectedModel = expectedModel,
            ErrorMessage = message,
            FailureCode = failureCode,
            FailureStage = stage,
            FailureAppCallerCode = appCallerCode,
            FailureLogicalModelPublicId = logicalModelPublicId,
            FailureOfferingId = offeringId,
            FailureModelPoolId = modelPoolId
        };
    }

    /// <summary>
    /// 计算本次调用使用的协议（P1 协议下沉）。
    /// 优先级：池条目 Protocol > 模型级 Protocol > 平台 PlatformType（兜底，保证有值）。
    /// platformType 已经是字符串（LLMPlatform.PlatformType 为 string，默认 "openai"），
    /// 这里不做大小写归一化，保持与既有把 PlatformType 当字符串透传的逻辑完全一致，
    /// 从而保证存量数据（Protocol 全为 null）的路由结果与改动前零差异。
    /// 同时回传命中的层级原因，供日志调试。
    /// </summary>
    private static (string Protocol, string Reason) ResolveProtocol(
        string? itemProtocol, string? modelProtocol, string? platformType)
    {
        if (!string.IsNullOrWhiteSpace(itemProtocol))
            return (itemProtocol, "protocol-from-pool-item");
        if (!string.IsNullOrWhiteSpace(modelProtocol))
            return (modelProtocol, "protocol-from-model");
        return (platformType ?? string.Empty, "protocol-from-platform-type");
    }

    public static ModelResolutionResult FromPool(
        string resolutionType,
        string? expectedModel,
        ModelGroupItem model,
        ModelGroup group,
        LLMPlatform platform,
        string? apiKey,
        LLMModel? modelConfig = null,
        string? logicalModelId = null,
        string? logicalModelPublicId = null,
        string? offeringId = null,
        string? offeringTargetKind = null,
        int? offeringMaxConcurrency = null,
        int? offeringRateLimitPerMinute = null,
        string? offeringEndpointPath = null)
    {
        // P1 协议下沉：池条目 Protocol > 模型 Protocol > 平台 PlatformType。
        // 旧池成员可能没有能力快照；解析阶段可传入匹配到的 LLMModel，只补协议/能力元数据，
        // 不参与选路、不覆盖池成员价格和 MaxTokens，避免发送阶段二次 resolve。
        var (protocol, reason) = ResolveProtocol(model.Protocol, modelConfig?.Protocol, platform.PlatformType);
        return new ModelResolutionResult
        {
            LogicalModelId = logicalModelId,
            LogicalModelPublicId = logicalModelPublicId,
            OfferingId = offeringId,
            OfferingTargetKind = offeringTargetKind,
            OfferingMaxConcurrency = offeringMaxConcurrency,
            OfferingRateLimitPerMinute = offeringRateLimitPerMinute,
            OfferingEndpointPath = offeringEndpointPath,
            Success = true,
            ResolutionType = resolutionType,
            ExpectedModel = expectedModel,
            ActualModel = model.ModelId,
            ActualPlatformId = model.PlatformId,
            ActualPlatformName = platform.Name,
            PlatformType = platform.PlatformType,
            Protocol = protocol,
            ResolutionReason = reason,
            ApiUrl = platform.ApiUrl,
            ApiKey = apiKey,
            ModelGroupId = logicalModelId is null ? group.Id : null,
            ModelGroupName = logicalModelId is null ? group.Name : null,
            ModelGroupCode = logicalModelId is null ? group.Code : null,
            ModelPriority = model.Priority,
            HealthStatus = model.HealthStatus.ToString(),
            MaxTokens = model.MaxTokens,
            PlatformMaxConcurrency = platform.MaxConcurrency,
            ModelMaxConcurrency = modelConfig?.MaxConcurrency,
            SupportsFunctionCalling = FunctionCallingCapability(model, modelConfig),
            SupportsVision = VisionCapability(model, modelConfig),
            SupportsImageGeneration = ImageGenerationCapability(model, modelConfig),
            SupportsThinking = ThinkingCapability(model, modelConfig),
            SupportsStructuredOutput = StructuredOutputCapability(model, modelConfig),
            SupportsLogprobs = LogprobsCapability(model, modelConfig),
            SupportsParallelToolCalls = ParallelToolCallsCapability(model, modelConfig),
            ParameterCapabilities = ExtractParameterCapabilities(EffectiveCapabilities(model, modelConfig)),
            InputPricePerMillion = model.InputPricePerMillion,
            OutputPricePerMillion = model.OutputPricePerMillion,
            CachedInputPricePerMillion = model.CachedInputPricePerMillion,
            CacheWritePricePerMillion = model.CacheWritePricePerMillion,
            PricePerCall = model.PricePerCall,
            PriceCurrency = NormalizeModelPoolPriceCurrency(model.PriceCurrency),
            PriceSource = model.PriceSource,
            PriceObservedAt = model.PriceObservedAt
        };
    }

    public static ModelResolutionResult FromExchangePool(
        string resolutionType,
        string? expectedModel,
        ModelGroupItem model,
        ModelGroup group,
        ModelExchange exchange,
        string? apiKey,
        string? logicalModelId = null,
        string? logicalModelPublicId = null,
        string? offeringId = null,
        string? offeringTargetKind = null,
        int? offeringMaxConcurrency = null,
        int? offeringRateLimitPerMinute = null,
        string? offeringEndpointPath = null)
    {
        return new ModelResolutionResult
        {
            LogicalModelId = logicalModelId,
            LogicalModelPublicId = logicalModelPublicId,
            OfferingId = offeringId,
            OfferingTargetKind = offeringTargetKind,
            OfferingMaxConcurrency = offeringMaxConcurrency,
            OfferingRateLimitPerMinute = offeringRateLimitPerMinute,
            OfferingEndpointPath = offeringEndpointPath,
            Success = true,
            ResolutionType = resolutionType,
            ExpectedModel = expectedModel,
            ActualModel = model.ModelId,
            ActualPlatformId = model.PlatformId,
            ActualPlatformName = $"Exchange:{exchange.Name}",
            PlatformType = "exchange",
            // Exchange 中继：改动前 PlatformType 固定为 "exchange"，协议链以 null 模型级参与，
            // 池条目 Protocol 优先，否则落到 "exchange"，保持与既有行为一致。
            Protocol = string.IsNullOrWhiteSpace(model.Protocol) ? "exchange" : model.Protocol,
            ResolutionReason = string.IsNullOrWhiteSpace(model.Protocol)
                ? "protocol-from-platform-type"
                : "protocol-from-pool-item",
            ApiUrl = exchange.TargetUrl,
            ApiKey = apiKey,
            ModelGroupId = logicalModelId is null ? group.Id : null,
            ModelGroupName = logicalModelId is null ? group.Name : null,
            ModelGroupCode = logicalModelId is null ? group.Code : null,
            ModelPriority = model.Priority,
            HealthStatus = model.HealthStatus.ToString(),
            MaxTokens = model.MaxTokens,
            // Exchange 特有
            IsExchange = true,
            ExchangeId = exchange.Id,
            ExchangeName = exchange.Name,
            ExchangeTransformerType = exchange.TransformerType,
            ExchangeAuthScheme = exchange.TargetAuthScheme,
            ExchangeTransformerConfig = exchange.TransformerConfig,
            SupportsFunctionCalling = FunctionCallingCapability(model),
            SupportsVision = VisionCapability(model),
            SupportsImageGeneration = ImageGenerationCapability(model),
            SupportsThinking = ThinkingCapability(model),
            SupportsStructuredOutput = StructuredOutputCapability(model),
            SupportsLogprobs = LogprobsCapability(model),
            SupportsParallelToolCalls = ParallelToolCallsCapability(model),
            ParameterCapabilities = ExtractExchangePoolParameterCapabilities(model.Capabilities),
            InputPricePerMillion = model.InputPricePerMillion,
            OutputPricePerMillion = model.OutputPricePerMillion,
            CachedInputPricePerMillion = model.CachedInputPricePerMillion,
            CacheWritePricePerMillion = model.CacheWritePricePerMillion,
            PricePerCall = model.PricePerCall,
            PriceCurrency = NormalizeModelPoolPriceCurrency(model.PriceCurrency),
            PriceSource = model.PriceSource,
            PriceObservedAt = model.PriceObservedAt
        };
    }

    public static ModelResolutionResult FromLegacy(
        string? expectedModel,
        LLMModel model,
        LLMPlatform platform,
        string? apiKey)
    {
        // P1 协议下沉：直连模型有真实 LLMModel 对象，模型级 Protocol 参与链；
        // 存量数据 Protocol 为 null → 落到 platform.PlatformType（向后兼容零差异）。
        var (protocol, reason) = ResolveProtocol(null, model.Protocol, platform.PlatformType);
        return new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "Legacy",
            ExpectedModel = expectedModel,
            ActualModel = model.ModelName,
            ActualPlatformId = model.PlatformId ?? string.Empty,
            ActualPlatformName = platform.Name,
            PlatformType = platform.PlatformType,
            Protocol = protocol,
            ResolutionReason = reason,
            ApiUrl = model.ApiUrl ?? platform.ApiUrl,
            ApiKey = apiKey,
            HealthStatus = "Healthy",
            MaxTokens = model.MaxTokens,
            PlatformMaxConcurrency = platform.MaxConcurrency,
            ModelMaxConcurrency = model.MaxConcurrency,
            // 直连/Legacy 路径持有真实 LLMModel，可读 function_calling 能力供 G4 软门使用
            SupportsFunctionCalling = FunctionCallingCapability(model),
            SupportsVision = VisionCapability(model),
            SupportsImageGeneration = ImageGenerationCapability(model),
            SupportsThinking = ThinkingCapability(model),
            SupportsStructuredOutput = StructuredOutputCapability(model),
            SupportsLogprobs = LogprobsCapability(model),
            SupportsParallelToolCalls = ParallelToolCallsCapability(model),
            ParameterCapabilities = ExtractParameterCapabilities(model.Capabilities)
        };
    }

    public static ModelResolutionResult FromPinned(
        string? expectedModel,
        LLMModel model,
        LLMPlatform platform,
        string? apiKey)
    {
        var result = FromLegacy(expectedModel, model, platform, apiKey);
        return new ModelResolutionResult
        {
            Success = result.Success,
            ResolutionType = "PinnedModel",
            ExpectedModel = result.ExpectedModel,
            ActualModel = result.ActualModel,
            ActualPlatformId = result.ActualPlatformId,
            ActualPlatformName = result.ActualPlatformName,
            PlatformType = result.PlatformType,
            Protocol = result.Protocol,
            ResolutionReason = result.ResolutionReason,
            ApiUrl = result.ApiUrl,
            ApiKey = result.ApiKey,
            HealthStatus = result.HealthStatus,
            MaxTokens = result.MaxTokens,
            PlatformMaxConcurrency = result.PlatformMaxConcurrency,
            ModelMaxConcurrency = result.ModelMaxConcurrency,
            SupportsFunctionCalling = result.SupportsFunctionCalling,
            SupportsVision = result.SupportsVision,
            SupportsImageGeneration = result.SupportsImageGeneration,
            SupportsThinking = result.SupportsThinking,
            SupportsStructuredOutput = result.SupportsStructuredOutput,
            SupportsLogprobs = result.SupportsLogprobs,
            SupportsParallelToolCalls = result.SupportsParallelToolCalls,
            ParameterCapabilities = result.ParameterCapabilities,
            InputPricePerMillion = result.InputPricePerMillion,
            OutputPricePerMillion = result.OutputPricePerMillion,
            CachedInputPricePerMillion = result.CachedInputPricePerMillion,
            CacheWritePricePerMillion = result.CacheWritePricePerMillion,
            PricePerCall = result.PricePerCall,
            PriceCurrency = result.PriceCurrency,
            PriceSource = result.PriceSource,
            PriceObservedAt = result.PriceObservedAt
        };
    }

    private const string DefaultModelPoolPriceCurrency = "CNY";

    private static string NormalizeModelPoolPriceCurrency(string? currency)
    {
        var normalized = currency?.Trim().ToUpperInvariant();
        return normalized is "CNY" or "USD" ? normalized : DefaultModelPoolPriceCurrency;
    }

    public static ModelResolutionResult FromLegacyConfig(
        string? expectedModel,
        string resolutionType,
        string provider,
        string model,
        string? apiUrl,
        string? apiKey)
    {
        var protocol = string.Equals(provider, "Claude", StringComparison.OrdinalIgnoreCase)
            || string.Equals(provider, "Anthropic", StringComparison.OrdinalIgnoreCase)
            ? "anthropic"
            : "openai";

        return new ModelResolutionResult
        {
            Success = true,
            ResolutionType = resolutionType,
            ExpectedModel = expectedModel,
            ActualModel = model,
            ActualPlatformId = resolutionType,
            ActualPlatformName = provider,
            PlatformType = protocol,
            Protocol = protocol,
            ResolutionReason = "protocol-from-legacy-config",
            ApiUrl = apiUrl,
            ApiKey = apiKey,
            HealthStatus = "Healthy"
        };
    }

    /// <summary>
    /// 从模型能力描述符读 function_calling：无该条目返回 null（未知/未分类），有则返回其 Value。
    /// </summary>
    private static bool? FunctionCallingCapability(LLMModel model)
    {
        var cap = model.Capabilities?.FirstOrDefault(c =>
            string.Equals(c.Type, "function_calling", StringComparison.OrdinalIgnoreCase));
        return cap?.Value;
    }

    private static bool? FunctionCallingCapability(ModelGroupItem model)
    {
        return CapabilityValue(model.Capabilities, "function_calling", "tool_calling", "tools");
    }

    private static bool? FunctionCallingCapability(ModelGroupItem model, LLMModel? modelConfig)
        => CapabilityValue(EffectiveCapabilities(model, modelConfig), "function_calling", "tool_calling", "tools");

    private static bool? VisionCapability(LLMModel model)
        => model.IsVision || CapabilityValue(model.Capabilities, "vision", "image_input", "multimodal") == true
            ? true
            : CapabilityValue(model.Capabilities, "vision", "image_input", "multimodal");

    private static bool? VisionCapability(ModelGroupItem model)
        => model.IsVision || CapabilityValue(model.Capabilities, "vision", "image_input", "multimodal") == true
            ? true
            : CapabilityValue(model.Capabilities, "vision", "image_input", "multimodal");

    private static bool? VisionCapability(ModelGroupItem model, LLMModel? modelConfig)
    {
        var capabilities = EffectiveCapabilities(model, modelConfig);
        return model.IsVision || modelConfig?.IsVision == true || CapabilityValue(capabilities, "vision", "image_input", "multimodal") == true
            ? true
            : CapabilityValue(capabilities, "vision", "image_input", "multimodal");
    }

    private static bool? ImageGenerationCapability(LLMModel model)
        => model.IsImageGen || CapabilityValue(model.Capabilities, "image_generation", "text_to_image", "image") == true
            ? true
            : CapabilityValue(model.Capabilities, "image_generation", "text_to_image", "image");

    private static bool? ImageGenerationCapability(ModelGroupItem model)
        => model.IsImageGen || CapabilityValue(model.Capabilities, "image_generation", "text_to_image", "image") == true
            ? true
            : CapabilityValue(model.Capabilities, "image_generation", "text_to_image", "image");

    private static bool? ImageGenerationCapability(ModelGroupItem model, LLMModel? modelConfig)
    {
        var capabilities = EffectiveCapabilities(model, modelConfig);
        return model.IsImageGen || modelConfig?.IsImageGen == true || CapabilityValue(capabilities, "image_generation", "text_to_image", "image") == true
            ? true
            : CapabilityValue(capabilities, "image_generation", "text_to_image", "image");
    }

    private static bool? ThinkingCapability(LLMModel model)
        => CapabilityValue(model.Capabilities, "thinking", "reasoning");

    private static bool? ThinkingCapability(ModelGroupItem model)
        => CapabilityValue(model.Capabilities, "thinking", "reasoning");

    private static bool? ThinkingCapability(ModelGroupItem model, LLMModel? modelConfig)
        => CapabilityValue(EffectiveCapabilities(model, modelConfig), "thinking", "reasoning");

    private static bool? StructuredOutputCapability(LLMModel model)
        => CapabilityValue(model.Capabilities, "structured_output", "json_schema", "json_mode", "response_format");

    private static bool? StructuredOutputCapability(ModelGroupItem model)
        => CapabilityValue(model.Capabilities, "structured_output", "json_schema", "json_mode", "response_format");

    private static bool? StructuredOutputCapability(ModelGroupItem model, LLMModel? modelConfig)
        => CapabilityValue(EffectiveCapabilities(model, modelConfig), "structured_output", "json_schema", "json_mode", "response_format");

    private static bool? LogprobsCapability(LLMModel model)
        => CapabilityValue(model.Capabilities, "logprobs", "top_logprobs", "token_logprobs");

    private static bool? LogprobsCapability(ModelGroupItem model)
        => CapabilityValue(model.Capabilities, "logprobs", "top_logprobs", "token_logprobs");

    private static bool? LogprobsCapability(ModelGroupItem model, LLMModel? modelConfig)
        => CapabilityValue(EffectiveCapabilities(model, modelConfig), "logprobs", "top_logprobs", "token_logprobs");

    private static bool? ParallelToolCallsCapability(LLMModel model)
        => CapabilityValue(model.Capabilities, "parallel_tool_calls", "parallel_tools", "parallel_function_calling");

    private static bool? ParallelToolCallsCapability(ModelGroupItem model)
        => CapabilityValue(model.Capabilities, "parallel_tool_calls", "parallel_tools", "parallel_function_calling");

    private static bool? ParallelToolCallsCapability(ModelGroupItem model, LLMModel? modelConfig)
        => CapabilityValue(EffectiveCapabilities(model, modelConfig), "parallel_tool_calls", "parallel_tools", "parallel_function_calling");

    private static IEnumerable<LLMModelCapability>? EffectiveCapabilities(ModelGroupItem model, LLMModel? modelConfig)
    {
        // 上游模型能力是最终事实。池成员仍可补充普通能力，但只要已解析到真实模型配置，
        // image_size 保留命名空间就只从该模型读取；模型切回 inherit 后也不能让旧池快照回流。
        var merged = new Dictionary<string, LLMModelCapability>(StringComparer.OrdinalIgnoreCase);
        foreach (var capability in modelConfig?.Capabilities ?? [])
        {
            if (!string.IsNullOrWhiteSpace(capability.Type)) merged[capability.Type] = capability;
        }
        foreach (var capability in model.Capabilities ?? [])
        {
            if (modelConfig is not null
                && ImageSizeControlCapabilities.IsSizeControlCapability(capability.Type))
                continue;
            if (!string.IsNullOrWhiteSpace(capability.Type)) merged[capability.Type] = capability;
        }
        return merged.Count == 0 ? null : merged.Values;
    }

    private static bool? CapabilityValue(IEnumerable<LLMModelCapability>? capabilities, params string[] types)
    {
        if (capabilities is null) return null;
        var wanted = new HashSet<string>(types, StringComparer.OrdinalIgnoreCase);
        var cap = capabilities.FirstOrDefault(c => wanted.Contains(c.Type));
        return cap?.Value;
    }

    private static Dictionary<string, bool>? ExtractParameterCapabilities(IEnumerable<LLMModelCapability>? capabilities)
    {
        if (capabilities is null) return null;
        var result = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        foreach (var capability in capabilities)
        {
            var parameterName = ParameterCapabilityName(capability.Type);
            if (parameterName is null) continue;
            result[parameterName] = capability.Value;
        }
        return result.Count == 0 ? null : result;
    }

    private static Dictionary<string, bool>? ExtractExchangePoolParameterCapabilities(
        IEnumerable<LLMModelCapability>? capabilities)
        => ExtractParameterCapabilities(capabilities?.Where(capability =>
            !ImageSizeControlCapabilities.IsSizeControlCapability(capability.Type)));

    private static string? ParameterCapabilityName(string? type)
        => ParameterCapabilityTypes.GetParameterName(type);
}

/// <summary>
/// 模型调度执行计划（用于测试断言）
/// </summary>
public class ModelResolutionPlan
{
    /// <summary>
    /// 输入：AppCallerCode
    /// </summary>
    public string AppCallerCode { get; init; } = string.Empty;

    /// <summary>
    /// 输入：ModelType
    /// </summary>
    public string ModelType { get; init; } = string.Empty;

    /// <summary>
    /// 输入：ExpectedModel
    /// </summary>
    public string? ExpectedModel { get; init; }

    /// <summary>
    /// 第一步：是否找到 AppCaller 配置
    /// </summary>
    public bool FoundAppCaller { get; init; }

    /// <summary>
    /// 第一步：AppCaller 绑定的模型池 ID 列表
    /// </summary>
    public List<string> DedicatedPoolIds { get; init; } = new();

    /// <summary>
    /// 第二步：是否找到专属模型池
    /// </summary>
    public bool FoundDedicatedPools { get; init; }

    /// <summary>
    /// 第二步：专属模型池数量
    /// </summary>
    public int DedicatedPoolCount { get; init; }

    /// <summary>
    /// 第三步（回退）：是否找到默认模型池
    /// </summary>
    public bool FoundDefaultPools { get; init; }

    /// <summary>
    /// 第三步（回退）：默认模型池数量
    /// </summary>
    public int DefaultPoolCount { get; init; }

    /// <summary>
    /// 第四步（回退）：是否找到传统配置模型
    /// </summary>
    public bool FoundLegacyModel { get; init; }

    /// <summary>
    /// 最终选择的调度类型
    /// </summary>
    public string FinalResolutionType { get; init; } = string.Empty;

    /// <summary>
    /// 最终选择的模型池 ID
    /// </summary>
    public string? FinalModelGroupId { get; init; }

    /// <summary>
    /// 最终选择的模型 ID
    /// </summary>
    public string? FinalModelId { get; init; }

    /// <summary>
    /// 最终选择的平台 ID
    /// </summary>
    public string? FinalPlatformId { get; init; }

    /// <summary>
    /// 选择该模型的原因
    /// </summary>
    public string SelectionReason { get; init; } = string.Empty;
}

/// <summary>同一额度口袋组内已解密的后备口袋快照（仅在进程内发送链路消费，不序列化出境）。</summary>
public sealed record GatewayResolvedPocket(
    int Slot,
    string? Label,
    string ApiKey,
    string? KeyFingerprint,
    bool IsRefillTrial,
    string? KeyVersion = null);

/// <summary>
/// 原始配置的模型信息（用于展示降级前的状态）
/// </summary>
public class OriginalModelInfo
{
    /// <summary>模型 ID</summary>
    public string ModelId { get; init; } = string.Empty;

    /// <summary>平台 ID</summary>
    public string PlatformId { get; init; } = string.Empty;

    /// <summary>健康状态</summary>
    public string HealthStatus { get; init; } = string.Empty;

    /// <summary>是否可用</summary>
    public bool IsAvailable { get; init; }

    /// <summary>连续失败次数</summary>
    public int ConsecutiveFailures { get; init; }
}
