namespace PrdAgent.Core.Interfaces;

/// <summary>
/// Claude Agent SDK Sidecar 路由器：负责选实例、流式调 sidecar 的
/// `/v1/agent/run`、把 SSE 事件解析回业务可用的 <see cref="SidecarEvent"/>。
/// 对 prd-api 业务层屏蔽"本地 / 同 compose / 跨服务器 sandbox"三种部署形态的差异，
/// 由 appsettings 的 `ClaudeSdkExecutor:Sidecars` 配置决定。
/// </summary>
public interface IClaudeSidecarRouter
{
    /// <summary>是否启用了至少一个 sidecar 实例。</summary>
    bool IsConfigured { get; }

    /// <summary>当前实例总数（含不健康）。</summary>
    int InstanceCount { get; }

    /// <summary>已通过最近一次健康检查的实例数。</summary>
    int HealthyCount { get; }

    /// <summary>Current known blockers without probing remote /readyz.</summary>
    IReadOnlyList<string> Blockers { get; }

    /// <summary>Current recommended recovery actions without probing remote /readyz.</summary>
    IReadOnlyList<string> NextActions { get; }

    /// <summary>
    /// 流式执行一次 agent run。调用方应在 await foreach 中消费事件，
    /// 直到收到 <c>done</c> 或 <c>error</c> 类型的事件。
    /// </summary>
    /// <param name="request">运行请求</param>
    /// <param name="ct">取消令牌（取消时会向 sidecar 发 cancel 请求）</param>
    IAsyncEnumerable<SidecarEvent> RunStreamAsync(
        SidecarRunRequest request,
        CancellationToken ct);

    /// <summary>
    /// Best-effort cancellation for a previously dispatched run.
    /// Implementations may broadcast to multiple sidecar instances when the owning instance is unknown.
    /// </summary>
    Task<SidecarCancelResult> CancelRunAsync(string runId, CancellationToken ct);

    /// <summary>
    /// Runtime pool diagnostics for UI/runbook checks. Does not include secrets.
    /// </summary>
    Task<SidecarPoolDiagnostics> GetDiagnosticsAsync(CancellationToken ct);
}

/// <summary>Sidecar 协议事件类型，与 Python sidecar 的 SidecarEvent.type 一一对应。</summary>
public enum SidecarEventType
{
    Unknown = 0,
    TextDelta,
    Thinking,
    ToolUse,
    ToolResult,
    Usage,
    RuntimeInit,
    Done,
    Error,
    Keepalive,
    Model,
}

/// <summary>sidecar SSE 事件载荷</summary>
public sealed class SidecarEvent
{
    public SidecarEventType Type { get; init; } = SidecarEventType.Unknown;
    public string? RawType { get; init; }
    public string? Model { get; init; }
    public string? Platform { get; init; }
    public string? Text { get; init; }
    public string? ToolName { get; init; }
    public string? ToolUseId { get; init; }
    public System.Text.Json.JsonElement? ToolInput { get; init; }
    public string? Content { get; init; }

    /// <summary>
    /// 工具结果是成是败。null 表示运行时没给出这个信息（旧版本运行时），
    /// 消费方此时不得默认当成功——那正是「失败的工具显示成完成」的来源。
    /// </summary>
    public bool? IsError { get; init; }

    public string? FinalText { get; init; }
    public long? InputTokens { get; init; }
    public long? OutputTokens { get; init; }
    public string? ErrorCode { get; init; }
    public string? Message { get; init; }
    public int? Turn { get; init; }
    public string? SidecarName { get; init; }
}

/// <summary>
/// 一轮任务从本地准备到运行时接单的交接。派发前可以直接拦截；POST 已发出时，
/// 停止方等接单结果再发送取消，避免运行时尚未登记该轮次就返回找不到。
/// </summary>
public sealed class SidecarDispatchGate
{
    private const int Preparing = 0, Stopped = 1, Sending = 2;
    private int _state;
    private readonly TaskCompletionSource<bool> _accepted = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public bool StopRequested => Volatile.Read(ref _state) == Stopped;
    public bool TryStopBeforeDispatch() => Interlocked.CompareExchange(ref _state, Stopped, Preparing) != Sending;
    public bool TryBeginDispatch() => Interlocked.CompareExchange(ref _state, Sending, Preparing) == Preparing;
    public Task<bool> Acceptance => _accepted.Task;
    public void FinishDispatch(bool accepted) => _accepted.TrySetResult(accepted);
}

/// <summary>调用 sidecar 的运行请求；序列化时由 router 负责，业务层不直接拼 JSON。</summary>
public sealed class SidecarRunRequest
{
    /// <summary>仅本进程传递，不进入任务凭据或网络载荷。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public SidecarDispatchGate? DispatchGate { get; init; }

    /// <summary>服务端业务归属；不能通过请求 JSON 设置，也不构成执行授权。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? SubjectUserId { get; init; }

    public string RunId { get; init; } = string.Empty;
    /// <summary>服务端任务准入签发的业务编号；与 sidecar 工具回调 RunId 独立。</summary>
    public string? GatewayRunId { get; init; }
    public string Model { get; init; } = "claude-opus-4-5";
    public string SystemPrompt { get; init; } = string.Empty;
    public List<SidecarChatMessage> Messages { get; init; } = new();
    public List<SidecarToolDef> Tools { get; init; } = new();
    public int MaxTokens { get; init; } = 4096;
    public int MaxTurns { get; init; } = 10;
    public int TimeoutSeconds { get; init; } = 600;

    /// <summary>sidecar 反向调主服务的 base URL，跨服务器时不能用 127.0.0.1。</summary>
    public string? CallbackBaseUrl { get; init; }

    /// <summary>本次 run 临时签发的 sk-ak-* AgentApiKey 明文，sidecar 用它调主服务。</summary>
    public string? AgentApiKey { get; init; }

    /// <summary>用于在主服务侧关联日志、限流、计费的应用主体标识。</summary>
    public string? AppCallerCode { get; init; }

    /// <summary>路由提示：匹配 sidecar 实例的 Tags。</summary>
    public string? SidecarTag { get; init; }

    /// <summary>会话粘性 key：相同 key 落到同一 sidecar 实例。</summary>
    public string? StickyKey { get; init; }

    /// <summary>
    /// 上游切换：命名 profile（cc-switch 风格），sidecar 根据 profiles.yaml 解析 baseUrl + apiKey。
    /// 与 BaseUrl/ApiKey 互斥；profile 优先。
    /// </summary>
    public string? Profile { get; init; }

    /// <summary>per-request 直接覆盖 Anthropic-compatible 端点 URL（如 DeepSeek / Kimi / GLM / 自建网关）。</summary>
    public string? BaseUrl { get; init; }

    /// <summary>per-request 直接覆盖 API key；与 BaseUrl 一起用，跳过 sidecar 默认 env。</summary>
    public string? ApiKey { get; init; }

    /// <summary>上游协议：anthropic 或 openai-compatible。为空时 sidecar 默认按 anthropic 兼容处理。</summary>
    public string? Protocol { get; init; }

    /// <summary>Optional sidecar runtime adapter selector, for example claude-agent-sdk.</summary>
    public string? RuntimeAdapter { get; init; }

    /// <summary>MAP session id for cross-system tracing. Not a secret.</summary>
    public string? MapSessionId { get; init; }

    /// <summary>MAP trace id for event/SDK trace correlation. Not a secret.</summary>
    public string? TraceId { get; init; }

    /// <summary>Per-run workspace root inside the sidecar container. Falls back to AGENT_WORKSPACE_ROOT.</summary>
    public string? WorkspaceRoot { get; init; }

    /// <summary>Repository identity for diagnostics and future workspace preparation.</summary>
    public string? GitRepository { get; init; }

    /// <summary>Git ref/branch for diagnostics and future workspace preparation.</summary>
    public string? GitRef { get; init; }

    /// <summary>
    /// per-request 覆盖运行时自带的内置工具（Read/Grep/Glob 之类）。
    /// null = 沿用 sidecar 进程级默认（历史调用方行为不变）；
    /// 空数组 = 一个内置工具都不开。通用对话走空数组，避免聊天顺带带上仓库读取能力。
    /// </summary>
    public IReadOnlyList<string>? BuiltinTools { get; init; }
}

public sealed class SidecarChatMessage
{
    public string Role { get; init; } = "user";
    public string Content { get; init; } = string.Empty;
}

public sealed class SidecarToolDef
{
    public string Name { get; init; } = string.Empty;
    public string Description { get; init; } = string.Empty;
    public System.Text.Json.JsonElement InputSchema { get; init; }
}

public sealed record SidecarCancelResult(
    bool Cancelled,
    string? Reason = null,
    string? SidecarName = null
);

public sealed record SidecarPoolDiagnostics(
    bool IsConfigured,
    int InstanceCount,
    int HealthyCount,
    IReadOnlyList<SidecarInstanceDiagnostics> Instances,
    DateTime? RegistryLastRefreshedAt = null,
    string? RegistryLastRefreshError = null,
    IReadOnlyList<string>? Blockers = null,
    IReadOnlyList<string>? NextActions = null,
    string? DesiredRuntimeAdapter = null,
    string? RuntimeTransport = null,
    SidecarDiscoveryMetrics? DiscoveryMetrics = null,
    SidecarRuntimeProfileDiagnostics? DefaultRuntimeProfile = null,
    SidecarCommercialReadinessDiagnostics? CommercialReadiness = null,
    SidecarRuntimeProfileRepairPlan? RuntimeProfileRepairPlan = null,
    SidecarNextCyclePlan? NextCyclePlan = null,
    IReadOnlyList<SidecarDebugCommand>? DebugCommands = null,
    SidecarExecutionPanel? ExecutionPanel = null,
    /// <summary>
    /// 是否存在可用的 Lite 只读审查降级路径（走现有 LLM Gateway）。
    /// 为 true 时即便官方 SDK pool 未就绪 / R1 未闭合，用户仍可发起只读审查任务。
    /// </summary>
    bool LiteReviewAvailable = false
);

public sealed record SidecarRuntimeProfileDiagnostics(
    string Id,
    string Name,
    string Runtime,
    string Protocol,
    string Model,
    bool HasApiKey,
    bool IsDefault,
    bool CompatibleWithDesiredRuntimeAdapter,
    string? Warning = null,
    string? CompatibilityReasonCode = null,
    string? CompatibilityReason = null,
    IReadOnlyList<string>? CompatibilityNextActions = null
);

public sealed record SidecarCommercialReadinessDiagnostics(
    string Overall,
    int Passed,
    int Total,
    IReadOnlyList<SidecarCommercialReadinessGate> Gates,
    IReadOnlyList<string> Pending
);

public sealed record SidecarCommercialReadinessGate(
    string Code,
    string Label,
    string Status,
    string Message,
    IReadOnlyList<string>? NextActions = null,
    string? ReasonCode = null
);

public sealed record SidecarRuntimeProfileRepairPlan(
    string Gate,
    string State,
    SidecarRuntimeProfileDiagnostics? CurrentProfile,
    string TargetTemplateId,
    string TargetProtocol,
    string TargetBaseUrl,
    string TargetModel,
    bool TargetIsDefaultRecommended,
    IReadOnlyList<string> NextActions
);

public sealed record SidecarNextCyclePlan(
    string Cycle,
    string State,
    IReadOnlyList<SidecarNextCyclePlanItem> Items,
    IReadOnlyList<string> StopConditions
);

public sealed record SidecarNextCyclePlanItem(
    int Order,
    string Code,
    string Title,
    string Goal,
    string Evidence,
    string Status,
    string? BlockedBy = null,
    IReadOnlyList<string>? NextActions = null
);

public sealed record SidecarDebugCommand(
    string Code,
    string Label,
    string Command,
    string Purpose,
    string Status,
    string? BlockedBy = null
);

public sealed record SidecarExecutionPanel(
    string Status,
    bool CommercialComplete,
    string CurrentBlockingGate,
    string BlockingReason,
    string DeploymentAdvice,
    string NextCommand,
    string NextCommandCode,
    string NextCommandSafety,
    IReadOnlyList<SidecarExecutionRunbookStep> Runbook,
    IReadOnlyDictionary<string, int> GateCounts,
    int StepIndex,
    int StepTotal,
    int PassedSteps,
    int PendingSteps,
    SidecarExecutionPanelStep? CurrentStep,
    IReadOnlyList<SidecarExecutionPanelStep> Timeline,
    IReadOnlyList<SidecarExecutionTask> TaskBoard,
    string NextStepEta,
    string TimeSinkAdvice
);

public sealed record SidecarExecutionPanelStep(
    int Order,
    string Code,
    string Title,
    string Status,
    string? BlockedBy = null
);

public sealed record SidecarExecutionTask(
    int Order,
    string Code,
    string Title,
    string Status,
    string NextAction,
    string EstimatedDuration,
    string Evidence
);

public sealed record SidecarExecutionRunbookStep(
    int Order,
    string Code,
    string Title,
    string CommandCode,
    string Safety,
    string Status,
    string? BlockedBy = null,
    SidecarCommandApplyManifest? ApplyManifest = null
);

public sealed record SidecarCommandApplyManifest(
    string Safety,
    string Method,
    string Endpoint,
    IReadOnlyList<string> RequiredEnv,
    IReadOnlyList<SidecarCommandApplyPrecondition> Preconditions,
    string ExpectedPostCheck,
    string? LocalPreflightCommand = null,
    IReadOnlyList<string>? ReportFields = null,
    IReadOnlyList<string>? OptionalEnv = null
);

public sealed record SidecarCommandApplyPrecondition(
    string Code,
    string? Expected,
    string? Actual,
    bool Passed
);

public sealed record SidecarWorkspacePreparationDiagnostics(
    bool? AutoGitWorkspace = null,
    string? WorkspacesRoot = null,
    bool? WorkspacesRootExists = null,
    bool? GitInstalled = null,
    IReadOnlyList<string>? SupportedRepositoryHosts = null,
    IReadOnlyList<string>? SupportedRepositoryFormats = null,
    bool? PrivateRepositoryAuthConfigured = null,
    string? WorkspaceLock = null
);

public sealed record SidecarDiscoveryMetrics(
    int? TotalConnections = null,
    int? ActiveCdsConnections = null,
    int? UsableConnections = null,
    int? TokenFailures = null,
    int? EndpointFailures = null,
    int? EmptyEndpoints = null,
    int? EndpointsWithInstances = null,
    string? ProjectKind = null,
    int? DeploymentCount = null,
    int? RunningDeploymentCount = null,
    int? DisabledHostDeploymentCount = null,
    int? BranchCount = null,
    int? RunningBranchCount = null,
    int? RunningBranchServiceCount = null,
    int? RuntimeBranchServiceCount = null,
    int? SkippedBranchServiceCount = null,
    bool? PreviewRootConfigured = null
);

public sealed record SidecarInstanceDiagnostics(
    string Name,
    string BaseUrl,
    string Source,
    IReadOnlyList<string> Tags,
    bool TokenConfigured,
    bool HealthRegistryHealthy,
    int? HttpStatus,
    bool? Ready,
    bool? AnthropicKeyConfigured,
    bool? ProviderKeyRequiredForReady,
    bool? SidecarTokenConfigured,
    string? AgentAdapter,
    string? AdapterDiagnosticsJson,
    string? Error,
    IReadOnlyList<string>? ReadyzBlockers = null,
    IReadOnlyList<string>? ReadyzNextActions = null,
    string? LoopOwner = null,
    bool? SdkLoopEnabled = null,
    string? LegacyLoopImport = null,
    string? MapRole = null,
    string? CdsRole = null,
    string? ClaudeCliPath = null,
    bool? ClaudeCliBundled = null,
    SidecarWorkspacePreparationDiagnostics? WorkspacePreparation = null
);
