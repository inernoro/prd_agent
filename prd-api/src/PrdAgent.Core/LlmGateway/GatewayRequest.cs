using System.Text.Json;
using System.Text.Json.Nodes;
using MongoDB.Bson;
using MongoDB.Bson.Serialization.Attributes;
using PrdAgent.Core.Models;

namespace PrdAgent.Core.LlmGateway;

/// <summary>
/// LLM Gateway 统一请求模型
/// 所有大模型调用都必须通过此结构传入
/// </summary>
public class GatewayRequest
{
    /// <summary>
    /// 应用调用标识（必填）
    /// 用于确定模型池绑定、权限控制、日志分类
    /// 例如: "visual-agent.image.vision::generation"
    /// </summary>
    public required string AppCallerCode { get; init; }

    /// <summary>
    /// 模型类型（必填）
    /// chat / vision / generation / intent / embedding / rerank / long-context / code
    /// </summary>
    public required string ModelType { get; init; }

    /// <summary>
    /// 期望的模型名称（可选）
    /// 仅作为调度提示，实际使用的模型由调度器决定
    /// 会记录在日志中用于分析期望与实际的差异
    /// 如果不提供，会自动从 RequestBody["model"] 中提取
    /// </summary>
    public string? ExpectedModel { get; init; }

    /// <summary>
    /// 精确锁定的平台 ID。与 <see cref="PinnedModelId"/> 同时提供时，Resolver 只允许命中该平台该模型。
    /// 用于 ModelLab/Arena 等“选 A 必须测 A”的场景，避免绕过网关日志、配额和 transport 观测。
    /// </summary>
    public string? PinnedPlatformId { get; init; }

    /// <summary>
    /// 精确锁定的模型 ID/名称。与 <see cref="PinnedPlatformId"/> 同时提供时禁止默认池重排。
    /// </summary>
    public string? PinnedModelId { get; init; }

    /// <summary>
    /// 请求体（JSON 格式）
    /// Gateway 会自动替换其中的 "model" 字段
    /// </summary>
    public JsonObject? RequestBody { get; init; }

    /// <summary>
    /// 获取有效的期望模型名称
    /// 优先级：ExpectedModel > RequestBody["model"] > RequestBodyRaw["model"]
    /// </summary>
    public string? GetEffectiveExpectedModel()
    {
        // 1. 显式指定的 ExpectedModel 优先
        if (!string.IsNullOrWhiteSpace(ExpectedModel))
            return ExpectedModel.Trim();

        // 2. 从 RequestBody 提取
        if (RequestBody != null &&
            RequestBody.TryGetPropertyValue("model", out var modelNode) &&
            modelNode != null)
        {
            var model = modelNode.GetValue<string>();
            if (!string.IsNullOrWhiteSpace(model))
                return model.Trim();
        }

        // 3. 从 RequestBodyRaw 提取
        if (!string.IsNullOrWhiteSpace(RequestBodyRaw))
        {
            try
            {
                var parsed = JsonNode.Parse(RequestBodyRaw);
                if (parsed is JsonObject obj &&
                    obj.TryGetPropertyValue("model", out var rawModelNode) &&
                    rawModelNode != null)
                {
                    var model = rawModelNode.GetValue<string>();
                    if (!string.IsNullOrWhiteSpace(model))
                        return model.Trim();
                }
            }
            catch
            {
                // 解析失败忽略
            }
        }

        return null;
    }

    /// <summary>
    /// 请求体原始 JSON 字符串（与 RequestBody 二选一）
    /// 如果同时提供，优先使用 RequestBody
    /// </summary>
    public string? RequestBodyRaw { get; init; }

    /// <summary>
    /// 是否启用流式响应
    /// </summary>
    public bool Stream { get; init; } = false;

    /// <summary>
    /// 是否启用 Prompt Cache（仅部分平台支持）
    /// </summary>
    public bool EnablePromptCache { get; init; } = false;

    /// <summary>
    /// 请求超时（秒）
    /// 默认 120 秒，图片生成建议 600 秒
    /// </summary>
    public int TimeoutSeconds { get; init; } = 120;

    /// <summary>
    /// 是否在流式响应中包含思考过程（reasoning_content）
    /// 默认 false（过滤思考内容，仅记录日志）
    /// 设为 true 时，适配器按实际上游协议请求推理输出，并将思考块作为 GatewayChunkType.Thinking 传递给调用方。
    /// 业务层不应在 RequestBody 中手写 include_reasoning 或 OpenRouter reasoning 扩展。
    /// 注意：Intent 模型类型强制 IncludeThinking=false，无论此值如何设置。
    /// </summary>
    public bool IncludeThinking { get; init; } = false;

    /// <summary>流式转发上游已经返回的思考内容，不请求额外推理或要求模型具备该能力。</summary>
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)]
    public bool ForwardAvailableThinking { get; init; }

    /// <summary>
    /// 额外的请求上下文（可选）
    /// 用于日志记录的补充信息
    /// </summary>
    public GatewayRequestContext? Context { get; init; }

    /// <summary>
    /// 获取有效的请求体 JsonObject
    /// </summary>
    public JsonObject GetEffectiveRequestBody()
    {
        if (RequestBody != null)
            return RequestBody;

        if (!string.IsNullOrWhiteSpace(RequestBodyRaw))
        {
            try
            {
                var parsed = JsonNode.Parse(RequestBodyRaw);
                if (parsed is JsonObject obj)
                    return obj;
            }
            catch
            {
                // 解析失败返回空对象
            }
        }

        return new JsonObject();
    }
}

/// <summary>
/// 请求上下文（用于日志和追踪）
/// </summary>
public class GatewayRequestContext
{
    /// <summary>网关核验后写入的任务准入与触发来源，禁止相信请求自报值。</summary>
    public string? TaskPermitId { get; set; }
    public string? TaskLeaseRunId { get; set; }
    public string? TaskLeaseOwnerHash { get; set; }
    public long? TaskLeaseFence { get; set; }
    public string? ExecutionOrigin { get; set; }
    public string? TriggerCredentialId { get; set; }
    public string? TriggerActorUserId { get; set; }
    public string? SourceDeployment { get; set; }
    public string? SourceTask { get; set; }

    /// <summary>
    /// 仅由 serving 的已验证会话或 service key 上下文写入。入口适配器不得信任请求自报值。
    /// </summary>
    public string? TenantId { get; set; }

    public string? TeamId { get; set; }

    /// <summary>以下工作负载身份字段只允许 serving 从已验证密钥写入。</summary>
    public string? ServiceKeyId { get; set; }
    public string? ClientCode { get; set; }
    public string? Environment { get; set; }
    public string? ServiceKeyPrefix { get; set; }

    /// <summary>
    /// 请求 ID（用于关联日志）
    /// </summary>
    public string? RequestId { get; init; }

    /// <summary>
    /// 会话 ID
    /// </summary>
    public string? SessionId { get; init; }

    /// <summary>
    /// MAP 业务运行 ID。用于从 GW 请求日志反查到业务 run。
    /// </summary>
    public string? RunId { get; set; }

    /// <summary>
    /// 一次用户动作或异步任务的稳定关联 ID。同一任务的 submit/status/download 必须共用。
    /// </summary>
    public string? LogicalRequestId { get; set; }

    /// <summary>
    /// 供应商异步任务 ID。不得与每次 HTTP 往返的 RequestId 混用。
    /// </summary>
    public string? ProviderTaskId { get; init; }

    /// <summary>
    /// 用户组 ID
    /// </summary>
    public string? GroupId { get; init; }

    /// <summary>
    /// 用户 ID
    /// </summary>
    public string? UserId { get; set; }

    /// <summary>
    /// 仅由 MAP 的受信任务绑定流程写入的任务预算作用域。Serving 必须结合已验证租户、
    /// 用户、run 与 appCaller 再校验，不能把这个字段本身当作授权。
    /// </summary>
    public string? TaskBudgetScopeId { get; init; }

    /// <summary>
    /// 查看角色
    /// </summary>
    public string? ViewRole { get; init; }

    /// <summary>
    /// 文档字符数
    /// </summary>
    public int? DocumentChars { get; init; }

    /// <summary>
    /// 文档哈希
    /// </summary>
    public string? DocumentHash { get; init; }

    /// <summary>
    /// 问题文本（用于日志摘要）
    /// </summary>
    public string? QuestionText { get; init; }

    /// <summary>
    /// 系统提示词字符数
    /// </summary>
    public int? SystemPromptChars { get; init; }

    /// <summary>
    /// 系统提示词文本（用于日志）
    /// </summary>
    public string? SystemPromptText { get; init; }

    /// <summary>已应用的提示词策略元数据。正文与字符数不进入日志，只传 id/version/hash。</summary>
    public string? PromptPolicyId { get; set; }
    public int? PromptPolicyVersion { get; set; }
    public string? PromptPolicyHash { get; set; }

    /// <summary>
    /// 图片引用列表（参考图 COS URL 等元数据，用于日志页展示）
    /// </summary>
    public List<LlmImageReference>? ImageReferences { get; init; }

    /// <summary>
    /// 网关传输路径观测标记（S2）：http / direct / admin-probe。
    /// MAP 侧 HttpLlmGatewayClient 置 "http" 后随请求体过线，serving 端 OpenContextScope
    /// 将其注入 LlmRequestContext，供 serving 的 LlmGateway 权威标注该条日志的传输通道。
    /// 为 null 时 serving 端 LlmGateway 同样按 http 记录。
    /// </summary>
    public string? GatewayTransport { get; init; }

    /// <summary>
    /// 调用来源系统。目标协议路由中用于区分 map / external / console / workflow 等来源。
    /// </summary>
    public string? SourceSystem { get; init; }

    /// <summary>
    /// 入口协议。典型值：gw-native / openai-compatible / claude-compatible / gemini-compatible。
    /// </summary>
    public string? IngressProtocol { get; init; }

    /// <summary>
    /// 调用方展示标题。用于 GW 被动注册 appCaller 时给控制台一个可读名称。
    /// </summary>
    public string? AppCallerTitle { get; init; }

    /// <summary>
    /// 模型策略。典型值：auto / pool / pinned。
    /// </summary>
    public string? ModelPolicy { get; init; }

    /// <summary>
    /// 显式指定的 GW 模型池 ID。仅在 ModelPolicy=pool 时作为本次请求的池选择键。
    /// </summary>
    public string? ModelPoolId { get; init; }

    /// <summary>
    /// 参数策略。典型值：default-drop / strict-require。
    /// </summary>
    public string? ParameterPolicy { get; init; }

    /// <summary>
    /// 被入口适配器丢弃的参数名。目标态会进入 router metadata 和控制台详情。
    /// </summary>
    public List<string>? DroppedParameters { get; init; }

    /// <summary>
    /// 是否为模型池健康探活请求。探活也必须走网关，但日志需要明确区分，避免被误认为用户流量。
    /// </summary>
    public bool? IsHealthProbe { get; init; }

    /// <summary>
    /// 调用方显式授权在指定模型版本已停用/退场/不可用时，仅在同 ModelType 内自动回退到推荐/默认模型。
    /// </summary>
    public bool? AllowVersionFallback { get; set; }

    /// <summary>
    /// 运行时签发许可强制禁用全部版本回退（含管理员配置的继任目标与 auto 回退），
    /// 仅由 serving 鉴权层按 VerifiedRuntimeGrant 写入。
    /// </summary>
    public bool? ForbidVersionFallback { get; set; }

    /// <summary>
    /// 返回一份把 <see cref="GatewayTransport"/> 覆盖为指定值的副本（其余字段原样拷贝）。
    /// <paramref name="source"/> 为 null 时新建一个仅含传输标记的最小上下文。
    /// 用于 http 模式过线前给请求体的 Context 打上 "http" 传输标记（S2 观测）。
    /// </summary>
    public static GatewayRequestContext WithTransport(GatewayRequestContext? source, string transport)
        => Copy(source, source?.RequestId, transport);

    /// <summary>返回一份使用服务端确定 requestId 的副本，其余字段保持不变。</summary>
    public static GatewayRequestContext WithRequestId(GatewayRequestContext? source, string requestId)
        => Copy(source, requestId, source?.GatewayTransport);

    private static GatewayRequestContext Copy(GatewayRequestContext? source, string? requestId, string? transport)
        => new()
        {
            TenantId = source?.TenantId,
            TeamId = source?.TeamId,
            ServiceKeyId = source?.ServiceKeyId,
            ClientCode = source?.ClientCode,
            Environment = source?.Environment,
            ServiceKeyPrefix = source?.ServiceKeyPrefix,
            RequestId = requestId,
            SessionId = source?.SessionId,
            RunId = source?.RunId,
            LogicalRequestId = source?.LogicalRequestId,
            ProviderTaskId = source?.ProviderTaskId,
            GroupId = source?.GroupId,
            UserId = source?.UserId,
            TaskBudgetScopeId = source?.TaskBudgetScopeId,
            ViewRole = source?.ViewRole,
            DocumentChars = source?.DocumentChars,
            DocumentHash = source?.DocumentHash,
            QuestionText = source?.QuestionText,
            SystemPromptChars = source?.SystemPromptChars,
            SystemPromptText = source?.SystemPromptText,
            PromptPolicyId = source?.PromptPolicyId,
            PromptPolicyVersion = source?.PromptPolicyVersion,
            PromptPolicyHash = source?.PromptPolicyHash,
            ImageReferences = source?.ImageReferences,
            GatewayTransport = transport,
            TaskPermitId = source?.TaskPermitId,
            TaskLeaseRunId = source?.TaskLeaseRunId,
            TaskLeaseOwnerHash = source?.TaskLeaseOwnerHash,
            TaskLeaseFence = source?.TaskLeaseFence,
            ExecutionOrigin = source?.ExecutionOrigin,
            TriggerCredentialId = source?.TriggerCredentialId,
            TriggerActorUserId = source?.TriggerActorUserId,
            SourceDeployment = source?.SourceDeployment,
            SourceTask = source?.SourceTask,
            SourceSystem = source?.SourceSystem,
            IngressProtocol = source?.IngressProtocol,
            AppCallerTitle = source?.AppCallerTitle,
            ModelPolicy = source?.ModelPolicy,
            ModelPoolId = source?.ModelPoolId,
            ParameterPolicy = source?.ParameterPolicy,
            DroppedParameters = source?.DroppedParameters,
            IsHealthProbe = source?.IsHealthProbe,
            AllowVersionFallback = source?.AllowVersionFallback,
            ForbidVersionFallback = source?.ForbidVersionFallback,
        };
}

/// <summary>
/// GW 入口层统一 IR。外部 OpenAI / Claude / Gemini 形状先转换为该结构，再交给 router。
/// 当前用于 serving 入口和测试表达协议边界；后续 router 迁移会逐步直接消费它。
/// </summary>
public sealed class GatewayIngressRequest
{
    public required string RequestId { get; init; }
    public string SourceSystem { get; set; } = "external";
    public required string IngressProtocol { get; init; }
    public required string AppCallerCode { get; init; }
    public string? AppCallerTitle { get; init; }
    public required string RequestType { get; init; }
    public string ModelPolicy { get; init; } = "auto";
    public string? ModelPoolId { get; init; }
    public string ParameterPolicy { get; init; } = "default-drop";
    public string? ExpectedModel { get; init; }
    public string? PinnedPlatformId { get; init; }
    public string? PinnedModelId { get; init; }
    public JsonObject RequestBody { get; init; } = new();
    public List<string> DroppedParameters { get; init; } = new();
    public GatewayRequestContext? Context { get; set; }

    public GatewayRequest ToGatewayRequest(bool stream, int timeoutSeconds = 600, bool includeThinking = true)
    {
        return new GatewayRequest
        {
            AppCallerCode = AppCallerCode,
            ModelType = RequestType,
            ExpectedModel = string.Equals(ModelPolicy, "pool", StringComparison.OrdinalIgnoreCase)
                              && !string.IsNullOrWhiteSpace(ModelPoolId)
                ? ModelPoolId
                : ExpectedModel,
            PinnedPlatformId = PinnedPlatformId,
            PinnedModelId = PinnedModelId,
            RequestBody = RequestBody,
            Stream = stream,
            IncludeThinking = includeThinking,
            TimeoutSeconds = timeoutSeconds,
            Context = new GatewayRequestContext
            {
                TenantId = Context?.TenantId,
                TeamId = Context?.TeamId,
                ServiceKeyId = Context?.ServiceKeyId,
                ClientCode = Context?.ClientCode,
                Environment = Context?.Environment,
                ServiceKeyPrefix = Context?.ServiceKeyPrefix,
                RequestId = Context?.RequestId ?? RequestId,
                SessionId = Context?.SessionId,
                RunId = Context?.RunId,
                TaskPermitId = Context?.TaskPermitId,
                TaskLeaseRunId = Context?.TaskLeaseRunId,
                TaskLeaseOwnerHash = Context?.TaskLeaseOwnerHash,
                TaskLeaseFence = Context?.TaskLeaseFence,
                ExecutionOrigin = Context?.ExecutionOrigin,
                TriggerCredentialId = Context?.TriggerCredentialId,
                TriggerActorUserId = Context?.TriggerActorUserId,
                SourceDeployment = Context?.SourceDeployment,
                SourceTask = Context?.SourceTask,
                LogicalRequestId = Context?.LogicalRequestId,
                ProviderTaskId = Context?.ProviderTaskId,
                GroupId = Context?.GroupId,
                UserId = Context?.UserId,
                ViewRole = Context?.ViewRole,
                DocumentChars = Context?.DocumentChars,
                DocumentHash = Context?.DocumentHash,
                QuestionText = Context?.QuestionText,
                SystemPromptChars = Context?.SystemPromptChars,
                SystemPromptText = Context?.SystemPromptText,
                PromptPolicyId = Context?.PromptPolicyId,
                PromptPolicyVersion = Context?.PromptPolicyVersion,
                PromptPolicyHash = Context?.PromptPolicyHash,
                ImageReferences = Context?.ImageReferences,
                GatewayTransport = GatewayTransports.Http,
                SourceSystem = SourceSystem,
                IngressProtocol = IngressProtocol,
                AppCallerTitle = AppCallerTitle,
                ModelPolicy = ModelPolicy,
                ModelPoolId = ModelPoolId,
                ParameterPolicy = ParameterPolicy,
                DroppedParameters = DroppedParameters,
                IsHealthProbe = Context?.IsHealthProbe,
                AllowVersionFallback = Context?.AllowVersionFallback,
                ForbidVersionFallback = Context?.ForbidVersionFallback,
            },
        };
    }
}

/// <summary>
/// LLM Gateway 自有 appCaller 注册记录，写入 llm_gateway.llmgw_app_callers。
/// 它不是 MAP 的 LLMAppCaller；目标态由 GW 控制台维护这里的状态、池绑定和治理策略。
/// </summary>
public sealed class GatewayAppCallerRecord
{
    // 由网关配置面按调用方保存，不接受业务请求传入的上游选择。
    public string? DedicatedModelId { get; set; }
    public string? DedicatedPublicId { get; set; }
    public string? DedicatedPlatformId { get; set; }
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TenantId { get; set; } = string.Empty;
    public string? TeamId { get; set; }
    public string AppCallerCode { get; set; } = string.Empty;
    public string RequestType { get; set; } = string.Empty;
    public string SourceSystem { get; set; } = "external";
    /// <summary>
    /// 是否由网关控制台自己托管的系统 appCaller（Quickstart 用途码推导等内部调用）。
    ///
    /// 三态，不要收敛成 bool：true = 系统托管；false = 明确属于用户；null = 存量文档还
    /// 没有这个字段，此时由 console-api 按 SourceSystem 等特征兜底判定
    /// （见 llmgw/console-api/Program.cs 的 callerIsOurs），读方不替它下结论。
    /// 写方是弱类型 BsonDocument，这里是同一份数据的强类型读法——两边必须同时改。
    /// </summary>
    public bool? SystemManaged { get; set; }
    public string IngressProtocol { get; set; } = string.Empty;
    public List<string> ObservedIngressProtocols { get; set; } = new();
    public string? Title { get; set; }
    public string Status { get; set; } = "discovered";
    /// <summary>
    /// 旧版单池绑定。新配置写入时同步为默认池，供滚动发布期间的旧实例兼容读取。
    /// </summary>
    public string? ModelPoolId { get; set; }
    /// <summary>
    /// AppCaller 允许向 MAP 展示和接受选择的模型池有序集合。
    /// 非空表示启用严格模型池契约；空集合继续使用旧版单池兼容语义。
    /// </summary>
    public List<string> AllowedModelPoolIds { get; set; } = new();
    /// <summary>调用方未明确选择模型池时使用的默认池，必须属于 AllowedModelPoolIds。</summary>
    public string? DefaultModelPoolId { get; set; }
    /// <summary>是否允许所选模型池失败后按 AllowedModelPoolIds 顺序跨池调度，默认禁止。</summary>
    public bool AllowCrossPoolFallback { get; set; }
    public string? ModelPolicy { get; set; }
    public string? ParameterPolicy { get; set; }
    public string? LastObservedModelPoolId { get; set; }
    public string? LastObservedModelPolicy { get; set; }
    public string? LastObservedParameterPolicy { get; set; }
    public List<string> ObservedModelPoolIds { get; set; } = new();
    public List<string> ObservedModelPolicies { get; set; } = new();
    public List<string> ObservedParameterPolicies { get; set; } = new();
    public string? LastObservedRequestId { get; set; }
    public string? LastObservedSessionId { get; set; }
    public string? LastObservedRunId { get; set; }
    public string? Owner { get; set; }
    [BsonRepresentation(BsonType.Decimal128)]
    public decimal? MonthlyBudgetUsd { get; set; }
    /// <summary>
    /// 单次请求的保守预算预占额。配置月预算时必须同时配置本字段；未配置则 fail-closed，
    /// 避免价格证据缺失时把并发请求全部放行。
    /// </summary>
    [BsonRepresentation(BsonType.Decimal128)]
    public decimal? BudgetReservationUsd { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public string? Notes { get; set; }
    public long TotalSeen { get; set; }
    public DateTime FirstSeenAt { get; set; } = DateTime.UtcNow;
    public DateTime LastSeenAt { get; set; } = DateTime.UtcNow;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>
    /// 收容本类未声明的字段。这个集合由两个写方共同维护：网关控制台直接以文档形式
    /// 写入自己的标记（例如它自己签发凭据时盖的托管标记），而本类是 MAP 侧的强类型视图。
    /// 没有这个收容位时，控制台每新增一个字段，MAP 侧启动阶段的整表读取就会抛格式异常
    /// 并把进程带崩——已经真实发生过一次。
    ///
    /// 用收容而不是「忽略未知字段」是有意的：去重逻辑会把原始文档整份归档，注释承诺
    /// 「保留每一份源文档」。忽略会让归档静默缺字段，承诺当场落空；收容则原样往返。
    /// </summary>
    [BsonExtraElements]
    public BsonDocument? ExtraElements { get; set; }
}

/// <summary>
/// 原始 HTTP 请求（用于图片生成等复杂场景）
/// Gateway 负责：模型调度 + model 字段替换 + HTTP 发送 + 日志 + 健康管理
/// 调用方负责：构建请求体（业务逻辑如尺寸适配、水印等）
/// </summary>
public class GatewayRawRequest
{
    /// <summary>
    /// 图片生成的协议无关请求。仅用于 Offering 故障切换时按下一上游的 wire adapter 重新构建请求，
    /// 避免把 OpenAI images body 原样发送给 Google generateContent 或 Exchange。
    /// </summary>
    public GatewayCanonicalImageRequest? CanonicalImageRequest { get; init; }

    /// <summary>
    /// 跨进程 compute-then-send 时必须保持的逻辑模型公开标识。
    /// serving 重新解析凭据后若未命中同一个逻辑模型，必须硬失败，禁止退回旧模型池。
    /// 该字段只由已完成预解析的受信任 MAP 到 Serving 调用链写入。
    /// </summary>
    public string? RequiredLogicalModelPublicId { get; init; }

    /// <summary>
    /// 跨进程异步任务恢复时锁定提交成功的 Offering。该值只用于网关内部精确恢复，
    /// 不携带凭据，也不能由公开兼容端点直接指定。
    /// </summary>
    public string? RequiredOfferingId { get; init; }

    /// <summary>
    /// 应用调用标识（必填）
    /// </summary>
    public required string AppCallerCode { get; init; }

    /// <summary>
    /// 模型类型（必填）：generation / vision / chat / intent
    /// </summary>
    public required string ModelType { get; init; }

    /// <summary>
    /// 自定义 endpoint 路径（如 "/v1/images/generations"）
    /// 如果不指定，使用平台默认的 endpoint
    /// </summary>
    public string? EndpointPath { get; init; }

    /// <summary>
    /// 期望使用的模型名称（可选）。
    /// 逻辑模型调用传公开标识；旧直连/模型池调用传第一次解析得到的实际模型。
    /// Gateway 在内部 Resolve 时直接透传，防止跨进程二次 Resolve 丢失用户选择。
    /// </summary>
    public string? ExpectedModel { get; init; }

    /// <summary>
    /// 精确锁定的平台 ID。与 <see cref="PinnedModelId"/> 同时提供时，raw 调用也只走该平台该模型。
    /// </summary>
    public string? PinnedPlatformId { get; init; }

    /// <summary>
    /// 精确锁定的模型 ID/名称。用于跨进程 raw 调用保持“选 A 用 A”。
    /// </summary>
    public string? PinnedModelId { get; init; }

    /// <summary>
    /// 请求体（JSON 格式）
    /// Gateway 会替换其中的 "model" 字段为实际调度的模型
    /// </summary>
    public JsonObject? RequestBody { get; init; }

    /// <summary>
    /// 是否为 multipart/form-data 请求（如 img2img）
    /// </summary>
    public bool IsMultipart { get; init; }

    /// <summary>
    /// multipart 表单数据（如果 IsMultipart = true）
    /// Gateway 会在其中添加 "model" 字段
    /// </summary>
    public Dictionary<string, object>? MultipartFields { get; init; }

    /// <summary>
    /// multipart 文件数据
    /// Key: 字段名, Value: (文件名, 内容, MIME类型)
    /// </summary>
    public Dictionary<string, (string FileName, byte[] Content, string MimeType)>? MultipartFiles { get; init; }

    /// <summary>
    /// multipart 文件的"对象存储引用"形态（网关物理独立后跨 HTTP 边界用）。
    /// 大负载（音/视频 ASR 输入，数 MB~数十 MB）禁止 base64 内联进 JSON——
    /// prd-api 先把字节存进共享对象存储拿 RefKey，/gw/raw 只传引用，网关再从同一存储拉取拼 multipart。
    /// 进程内调用仍走 MultipartFiles（字节直传）；本字段仅在 http 模式填充。
    /// 详见 doc/design.platform.llm-gateway.physical-isolation.md §3.1。
    /// </summary>
    public Dictionary<string, MultipartFileRef>? MultipartFileRefs { get; init; }

    /// <summary>
    /// HTTP 方法（默认 POST）
    /// </summary>
    public string HttpMethod { get; init; } = "POST";

    /// <summary>
    /// 额外的请求头
    /// </summary>
    public Dictionary<string, string>? ExtraHeaders { get; init; }

    /// <summary>
    /// 请求超时（秒），图片生成建议 600
    /// </summary>
    public int TimeoutSeconds { get; init; } = 120;

    /// <summary>
    /// 强制把响应体当二进制读取（按字节）。
    /// 用于下游返回二进制但 Content-Type 标注不可靠的端点
    /// （如 OpenRouter 视频下载 /videos/{id}/content 实际回 mp4 却标 application/json）。
    /// </summary>
    public bool ExpectBinaryResponse { get; init; }

    /// <summary>
    /// 请求上下文（用于日志）
    /// </summary>
    public GatewayRequestContext? Context { get; init; }
}

public sealed class GatewayCanonicalImageRequest
{
    public string Prompt { get; init; } = string.Empty;
    public int Count { get; init; } = 1;
    public string? Size { get; init; }
    public string? ResponseFormat { get; init; }
    public string? Quality { get; init; }
    public List<string> Images { get; init; } = new();
    public string? MaskBase64 { get; init; }
}

/// <summary>
/// 运行时 profile 上游连通性测试请求。它是受 X-Gateway-Key 保护的内部 M2M 契约：
/// MAP 负责读取/解密用户保存的 profile，llmgw-serve 负责真正触达上游并写网关日志。
/// </summary>
public sealed class GatewayUpstreamProfileTestRequest
{
    public required string AppCallerCode { get; init; }
    public required string Protocol { get; init; }
    public required string BaseUrl { get; init; }
    public required string Model { get; init; }
    public required string ApiKey { get; init; }
    public string? ProfileId { get; init; }
    public string? ProfileName { get; init; }
    public string? UserId { get; init; }
    public string? RequestId { get; init; }
    public GatewayRequestContext? Context { get; init; }
    public int TimeoutSeconds { get; init; } = 30;
}

/// <summary>
/// multipart 文件的对象存储引用（网关物理独立 HTTP 边界用，避免大负载 base64 内联）。
/// 具名 DTO 替代 ValueTuple+byte[]，可干净 JSON 序列化。详见 design.platform.llm-gateway.physical-isolation.md §3.1。
/// </summary>
public sealed class MultipartFileRef
{
    /// <summary>对象存储中的引用键（prd-api 上传后产生，网关据此拉取字节）。</summary>
    public string RefKey { get; init; } = string.Empty;
    public string FileName { get; init; } = string.Empty;
    public string MimeType { get; init; } = string.Empty;
    public long SizeBytes { get; init; }
    public string Sha256 { get; init; } = string.Empty;
    public string? Url { get; init; }
}

/// <summary>
/// 原始 HTTP 响应
/// </summary>
public class GatewayRawResponse
{
    // 仅由 HTTP 客户端在 serving 明确拒绝发送时填入。上游 JSON 不能声明可重试。
    [System.Text.Json.Serialization.JsonIgnore]
    public DateTime? RejectedUntilUtc { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public bool PersonalRateWindow { get; init; }

    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; init; }

    /// <summary>
    /// HTTP 状态码
    /// </summary>
    public int StatusCode { get; init; }

    /// <summary>
    /// 响应内容（原始字符串，文本响应用）
    /// </summary>
    public string? Content { get; init; }

    /// <summary>
    /// 二进制响应内容（TTS 音频等二进制响应用）
    /// </summary>
    public byte[]? BinaryContent { get; init; }

    /// <summary>
    /// 响应的 Content-Type
    /// </summary>
    public string? ContentType { get; init; }

    /// <summary>
    /// 响应头
    /// </summary>
    public Dictionary<string, string>? ResponseHeaders { get; init; }

    /// <summary>
    /// 错误码
    /// </summary>
    public string? ErrorCode { get; init; }

    /// <summary>
    /// 错误消息
    /// </summary>
    public string? ErrorMessage { get; init; }

    /// <summary>
    /// 模型调度信息
    /// </summary>
    public GatewayModelResolution? Resolution { get; init; }

    /// <summary>
    /// 请求耗时（毫秒）
    /// </summary>
    public long DurationMs { get; init; }

    /// <summary>
    /// 日志 ID
    /// </summary>
    public string? LogId { get; init; }

    /// <summary>原生 Responses 的终态用量；缺失或全零不得解释为免费。</summary>
    public GatewayTokenUsage? TokenUsage { get; init; }

    public static GatewayRawResponse Fail(string errorCode, string errorMessage, int statusCode = 500)
    {
        return new GatewayRawResponse
        {
            Success = false,
            ErrorCode = errorCode,
            ErrorMessage = errorMessage,
            StatusCode = statusCode
        };
    }
}

/// <summary>
/// 图片参考项（用于多图 Vision 生图）
/// </summary>
public class ImageRefItem
{
    public int RefId { get; init; }
    public string Label { get; init; } = string.Empty;
    public string Role { get; init; } = string.Empty;
    public string Base64 { get; init; } = string.Empty;
    public string MimeType { get; init; } = "image/png";
    public string? Sha256 { get; init; }
    public string? CosUrl { get; init; }
}
