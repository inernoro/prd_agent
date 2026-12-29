using PrdAgent.Core.Models;
using System.Text.Json.Serialization;

namespace PrdAgent.Core.Interfaces;

public sealed record ProjectFileChange(string Path, string Diff, string? PreviewHtml = null);
public sealed record ProjectApproval(string Revision);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ProjectBaseSync([property: JsonRequired] string Revision);
public sealed record ProjectRecycleResult(string Previous, string Current, string Revision, ProjectDraftView? Draft = null);
public sealed record ProjectPreviewStatus(string Commit, string? PreviewUrl, bool Unavailable = false, string? Stage = null);
public sealed record ProjectDraftView(string Branch, string Base, string Revision, ProjectFileChange[] Files,
    string? Commit, string? PreviewUrl, string? Warning,
    string[]? Executors = null, string? Executor = null, string? Model = null, string? ExecutionId = null,
    string? ExecutionStatus = null, string? SdkVersion = null, string? Container = null,
    bool VolumeMounted = false, bool CanRecycle = false, bool Recovering = false, bool CanSyncBase = false,
    ProjectApprovedPage[]? ApprovedPages = null, bool VerifyPreview = false,
    bool WorkspaceUnavailable = false, string? WakeUrl = null,
    DateTime? SavedAt = null, bool FromCheckpoint = false);

public interface IInfraAgentSessionService
{
    Task SetProjectPoolAccessAsync(string userId, string id, string? key, CancellationToken ct);
    Task<ProjectDraftView> SyncProjectBaseAsync(string userId, string id, ProjectBaseSync request, CancellationToken ct);
    Task<ProjectRecycleResult?> RecycleProjectAsync(string userId, string id, ProjectApproval request, CancellationToken ct, bool checkOnly = false);
    Task<ProjectPreviewStatus> CheckProjectPreviewAsync(string userId, string id, string commit, CancellationToken ct);
    Task<ProjectDraftView?> ProjectDraftAsync(string userId, string id, ProjectApproval? approval, CancellationToken ct);
    // 仅用于交互查看。提交、取稿等操作必须使用实时核验的 ProjectDraftAsync。
    Task<ProjectDraftView?> InspectProjectDraftAsync(string userId, string id, CancellationToken ct);
    Task<ProjectDraftView?> OpenProjectDraftAsync(string userId, string id, CancellationToken ct);
    Task<byte[]> DownloadProjectDraftAsync(string userId, string id, string revision, CancellationToken ct);

    Task<List<InfraAgentSessionView>> ListAsync(string userId, int limit, CancellationToken ct);

    Task<List<InfraAgentSessionView>> ListArchivedAsync(string userId, int limit, CancellationToken ct);

    Task<InfraAgentSessionView?> RestoreAsync(string userId, string id, CancellationToken ct);

    Task<List<InfraAgentRuntimeProviderView>> ListRuntimeProvidersAsync(
        string userId,
        string connectionId,
        CancellationToken ct);

    Task<InfraAgentSlaDashboardView> GetSlaDashboardAsync(string userId, int days, CancellationToken ct);

    Task<InfraAgentScheduleDashboardView> GetScheduleDashboardAsync(string userId, int days, CancellationToken ct);

    Task<InfraAgentGovernanceDashboardView> GetGovernanceDashboardAsync(string userId, CancellationToken ct);

    Task<InfraAgentSessionView> CreateAsync(string userId, CreateInfraAgentSessionRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> StartAsync(string userId, string id, StartInfraAgentSessionRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> GetAsync(string userId, string id, CancellationToken ct);
    Task<(InfraAgentSessionView? Session, ProjectDraftView? SavedDraft)> OpenProjectSessionAsync(
        string userId, string id, CancellationToken ct);

    Task<int> RecoverExpiredPrewarmsAsync(CancellationToken ct);

    Task<InfraAgentSessionView?> SendMessageAsync(string userId, string id, SendInfraAgentMessageRequest request, CancellationToken ct);

    /// <summary>
    /// 把一组文本文件注入到该 agent 会话的工作区（path 1 文件注入接缝）。
    /// v1 复用 CDS 现成的 POST /projects/:id/files（写进项目分支 worktree），不改边车镜像。
    /// 返回是否成功写入。
    /// </summary>
    Task<bool> InjectWorkspaceFilesAsync(string userId, string id, IReadOnlyList<InfraAgentWorkspaceFileInput> files, CancellationToken ct);

    Task RunRuntimeJobAsync(string userId, string id, string messageId, string content, CancellationToken ct);

    /// <summary>
    /// Persistently records that a completed one-shot session must be reclaimed.
    /// The background cleanup worker owns remote stop retries so artifact delivery never waits on CDS cleanup.
    /// </summary>
    Task<InfraAgentSessionView?> ScheduleStopAsync(
        string userId,
        string id,
        string expectedCdsSessionId,
        string expectedMessageId,
        CancellationToken ct);

    /// <summary>Reclaims a bounded batch of persisted cleanup requests whose stop lease is available.</summary>
    Task<int> RecoverPendingStopsAsync(CancellationToken ct);

    Task<InfraAgentSessionView?> StopAsync(string userId, string id, CancellationToken ct);

    Task<InfraAgentSessionView?> ArchiveAsync(string userId, string id, CancellationToken ct);

    Task<InfraAgentSessionView?> CollectArtifactsAsync(string userId, string id, CancellationToken ct);

    Task<InfraAgentTraceBundleView?> GetTraceBundleAsync(string userId, string id, CancellationToken ct);

    Task<InfraAgentSessionView?> RunReadonlyChecksAsync(string userId, string id, CancellationToken ct);

    Task<InfraAgentSessionView?> CaptureBrowserSnapshotAsync(string userId, string id, BrowserSnapshotRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> RunBrowserActionAsync(string userId, string id, BrowserActionRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> RequestToolApprovalAsync(string userId, string id, CreateToolApprovalRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> SetManualTakeoverAsync(string userId, string id, ManualTakeoverRequest request, CancellationToken ct);

    Task<InfraAgentSessionView?> AddManualInputAsync(string userId, string id, ManualInputRequest request, CancellationToken ct);

    Task<List<InfraAgentEventView>> ListEventsAsync(string userId, string sessionId, long afterSeq, int limit, CancellationToken ct);

    /// <summary>
    /// 只读取已经由后台 runtime worker 落库的事件，不再主动连接 CDS SSE。
    /// 供同属服务器权威任务的上层 worker 消费，避免多个读取者并发抢占同一远程流。
    /// </summary>
    Task<List<InfraAgentEventView>> ListPersistedEventsAsync(
        string userId,
        string sessionId,
        long afterSeq,
        int limit,
        CancellationToken ct);

    Task<List<InfraAgentMessageView>> ListMessagesAsync(string userId, string sessionId, int limit, CancellationToken ct);

    Task<string?> GetLogsAsync(string userId, string sessionId, CancellationToken ct);

    Task<InfraAgentSessionView?> ApproveToolAsync(string userId, string sessionId, string approvalId, ToolApprovalRequest request, CancellationToken ct);
}

public interface IInfraAgentRuntimeJobQueue
{
    ValueTask EnqueueAsync(InfraAgentRuntimeJob job, CancellationToken ct);

    IAsyncEnumerable<InfraAgentRuntimeJob> DequeueAsync(CancellationToken ct);
}

public sealed record InfraAgentRuntimeJob(
    string UserId,
    string SessionId,
    string MessageId,
    string Content,
    DateTime EnqueuedAt
)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public string? TaskPermitId { get; init; }
}

/// <summary>注入到 agent 工作区的单个文本文件。Path 为相对路径（如 input.md）。</summary>
public sealed record InfraAgentWorkspaceFileInput(string Path, string Content);

public record CreateInfraAgentSessionRequest(
    string ConnectionId,
    string? Runtime,
    string? Model,
    string? Title,
    string? ToolPolicy,
    string? HookProfileId,
    string? RuntimeProfileId = null,
    string? TraceId = null,
    string? WorkspaceRoot = null,
    string? GitRepository = null,
    string? GitRef = null,
    string? ClientApp = null,
    string? WorkloadKind = null,
    string? IsolationMode = null,
    string? PrewarmKey = null,
    DateTime? PrewarmExpiresAt = null,
    int? AutoCleanupMinutes = null
);

public record StartInfraAgentSessionRequest(
    string? Runtime,
    string? Model,
    InfraAgentManagedLaunchRequest? ManagedLaunch = null
);

/// <summary>
/// MAP 为单次 CDS 会话计算好的启动参数。该对象只在 Create/Start 调用栈内存在，
/// model key 与 transfer token 均不得写入 InfraAgentSession 或运行日志。
/// </summary>
public sealed record InfraAgentManagedLaunchRequest(
    string ModelBaseUrl,
    string ModelProtocol,
    string ModelApiKey,
    InfraAgentWorkspaceTransferRequest WorkspaceTransfer
);

public sealed record InfraAgentWorkspaceTransferRequest(
    [property: JsonPropertyName("schemaVersion")] string SchemaVersion,
    [property: JsonPropertyName("inputPackageUrl")] string InputPackageUrl,
    [property: JsonPropertyName("inputSha256")] string InputSha256,
    [property: JsonPropertyName("resultCommitUrl")] string ResultCommitUrl,
    [property: JsonPropertyName("transferToken")] string TransferToken,
    [property: JsonPropertyName("baseRevision")] string BaseRevision,
    [property: JsonPropertyName("maxInputBytes")] long MaxInputBytes,
    [property: JsonPropertyName("maxOutputBytes")] long MaxOutputBytes,
    [property: JsonPropertyName("allowedOutputPaths")] IReadOnlyList<string> AllowedOutputPaths,
    [property: JsonPropertyName("maxPublicOutputBytes")] long? MaxPublicOutputBytes = null,
    [property: JsonPropertyName("continuingRun")] bool ContinuingRun = false,
    [property: JsonPropertyName("previousImageDigest"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? PreviousImageDigest = null
);

public record SendInfraAgentMessageRequest(
    string Content,
    string? Executor = null
);

public record ManualTakeoverRequest(
    bool Enabled,
    string? Reason
);

public record ManualInputRequest(
    string Content
);

public record BrowserSnapshotRequest(
    string? BranchId,
    string? Description
);

public record BrowserActionRequest(
    string? BranchId,
    string Action,
    System.Text.Json.JsonElement? Params,
    string? Description
);

public record CreateToolApprovalRequest(
    string ToolName,
    string? ArgsSummary,
    string? Risk
);

public record ToolApprovalRequest(
    string Decision
);

public record InfraAgentSessionView(
    string Id,
    string UserId,
    string ConnectionId,
    string Partner,
    string CdsProjectId,
    string? CdsSessionId,
    string? CdsWorkerId,
    string? CdsContainerName,
    string TraceId,
    string Runtime,
    string? RuntimeAdapter,
    string? CurrentRuntimeRunId,
    string? Model,
    string? WorkspaceRoot,
    string? GitRepository,
    string? GitRef,
    double ResourceCpuCores,
    int ResourceMemoryMb,
    int TimeoutSeconds,
    string NetworkPolicy,
    int AutoCleanupMinutes,
    string ToolPolicy,
    string? HookProfileId,
    string Title,
    string Status,
    bool IsArchived,
    bool ManualTakeoverEnabled,
    DateTime? ManualTakeoverAt,
    string? ManualTakeoverReason,
    string? LastError,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    DateTime? StartedAt,
    DateTime? StoppedAt,
    string? RuntimeProfileId = null,
    string? ModelBaseUrl = null,
    string WorkloadKind = "general",
    string IsolationMode = "shared-runtime",
    string? ClientApp = null,
    DateTime? ActiveTurnStartedAt = null
);

public record InfraAgentRuntimeProviderView(
    string Id,
    string Label,
    string AdapterKind,
    string ExecutionOwner,
    string ImplementationStatus,
    bool ProductEligible,
    IReadOnlyList<string> WorkloadKinds,
    IReadOnlyList<string> SupportedIsolationModes,
    string RequiredIsolationMode,
    string RuntimeProtocol,
    bool Configured,
    bool Healthy,
    bool Selectable,
    string IsolationOwnedBy,
    bool ResourcePolicyEnforcedPerSession,
    string? Reason,
    bool VerificationPending = false,
    string? GitRepository = null,
    string? GitRef = null
);

public record InfraAgentEventView(
    string Id,
    string SessionId,
    long Seq,
    string TraceId,
    string Type,
    string PayloadJson,
    DateTime CreatedAt,
    string? CdsSourceSessionId = null,
    long? CdsSeq = null
);

public record InfraAgentMessageView(
    string Id,
    string SessionId,
    string Role,
    string Content,
    string Status,
    DateTime CreatedAt,
    string? CdsSourceSessionId = null,
    string? ReplyToMessageId = null
);

public record InfraAgentSlaDashboardView(
    string SchemaVersion,
    DateTime GeneratedAt,
    int WindowDays,
    DateTime WindowStart,
    DateTime WindowEnd,
    InfraAgentSlaSummaryView Summary,
    IReadOnlyList<InfraAgentSlaStatusCountView> StatusCounts,
    IReadOnlyList<InfraAgentSlaRuntimeBreakdownView> RuntimeBreakdown,
    IReadOnlyList<InfraAgentSlaDailyPointView> Daily
);

public record InfraAgentSlaSummaryView(
    int SessionCount,
    int RunningCount,
    int CompletedCount,
    int FailedCount,
    int TimeoutCount,
    double FailureRate,
    double TimeoutRate,
    double? AverageDurationSeconds,
    int EventCount,
    int ToolEventCount,
    int ErrorEventCount,
    long InputTokens,
    long OutputTokens,
    long TotalTokens,
    bool TokenUsageObserved,
    decimal? EstimatedCostUsd
);

public record InfraAgentSlaStatusCountView(
    string Status,
    int Count
);

public record InfraAgentSlaRuntimeBreakdownView(
    string Runtime,
    string RuntimeAdapter,
    int SessionCount,
    int FailedCount,
    int TimeoutCount,
    double FailureRate,
    double TimeoutRate,
    double? AverageDurationSeconds,
    long TotalTokens,
    bool TokenUsageObserved
);

public record InfraAgentSlaDailyPointView(
    DateTime Date,
    int SessionCount,
    int FailedCount,
    int TimeoutCount,
    long TotalTokens
);

public record InfraAgentScheduleDashboardView(
    string SchemaVersion,
    DateTime GeneratedAt,
    int WindowDays,
    InfraAgentScheduleSummaryView Summary,
    IReadOnlyList<InfraAgentWorkflowTemplateView> Workflows,
    IReadOnlyList<InfraAgentScheduleView> Schedules,
    IReadOnlyList<InfraAgentScheduledExecutionView> RecentExecutions,
    InfraAgentKnowledgeGovernanceView KnowledgeGovernance
);

public record InfraAgentScheduleSummaryView(
    int WorkflowCount,
    int CdsAgentNodeCount,
    int CronScheduleCount,
    int EnabledCronScheduleCount,
    int DueSoonScheduleCount,
    int RecentExecutionCount,
    int FailedRecentExecutionCount,
    int KnowledgeReadonlyWorkflowCount
);

public record InfraAgentWorkflowTemplateView(
    string WorkflowId,
    string Name,
    string? Description,
    IReadOnlyList<string> Tags,
    int CdsAgentNodeCount,
    bool HasKnowledgeReadonlyTools,
    bool HasNotifyNode,
    string WorkflowPath
);

public record InfraAgentScheduleView(
    string Id,
    string WorkflowId,
    string WorkflowName,
    string Name,
    string Mode,
    string? CronExpression,
    string Timezone,
    bool IsEnabled,
    DateTime? NextRunAt,
    DateTime? LastTriggeredAt,
    long TriggerCount,
    string State,
    string WorkflowPath
);

public record InfraAgentScheduledExecutionView(
    string Id,
    string WorkflowId,
    string WorkflowName,
    string TraceId,
    string Status,
    string TriggerType,
    DateTime CreatedAt,
    long? DurationMs,
    int CdsAgentNodeCount,
    string? CdsAgentSessionId,
    string? CdsAgentTraceId,
    string? WorkbenchPath,
    string WorkflowPath
);

public record InfraAgentKnowledgeGovernanceView(
    IReadOnlyList<string> ReadonlyTools,
    int WorkflowCount,
    int ScheduleCount,
    string Boundary
);

public record InfraAgentGovernanceDashboardView(
    string SchemaVersion,
    DateTime GeneratedAt,
    InfraAgentGovernanceSubjectView Subject,
    InfraAgentGovernanceSummaryView Summary,
    IReadOnlyList<InfraAgentGovernanceScopeView> Scopes,
    IReadOnlyList<InfraAgentGovernanceGateView> Gates,
    IReadOnlyList<string> NextActions,
    IReadOnlyList<InfraAgentGovernanceOwnerPolicyView>? OwnerPolicies = null
);

public record InfraAgentGovernanceSubjectView(
    string UserId,
    IReadOnlyList<string> TeamIds,
    int TeamCount
);

public record InfraAgentGovernanceSummaryView(
    int OwnedWorkflowCount,
    int OwnedKnowledgeBaseCount,
    int PublicKnowledgeBaseCount,
    int RuntimeProfileCount,
    int OwnedRuntimeProfileCount,
    bool DefaultRuntimeProfileOwned,
    int WritablePolicySessionCount,
    int WaitingApprovalExecutionCount,
    int PassedGateCount,
    int TotalGateCount,
    int TeamSharedRuntimeProfileCount = 0
);

public record InfraAgentGovernanceScopeView(
    string Area,
    string State,
    string Isolation,
    string Evidence,
    string Risk,
    string NextAction
);

public record InfraAgentGovernanceGateView(
    string Code,
    string Label,
    string Status,
    string Evidence,
    string NextAction
);

public record InfraAgentGovernanceOwnerPolicyView(
    string Area,
    string Label,
    string State,
    string Owner,
    string Subject,
    string Evidence,
    string Risk,
    string NextAction,
    string Path
);

public record InfraAgentTraceBundleView(
    string SchemaVersion,
    DateTime ExportedAt,
    InfraAgentSessionView Session,
    InfraAgentTraceMetricsView Metrics,
    IReadOnlyDictionary<string, int> EventTypeCounts,
    IReadOnlyList<InfraAgentMessageView> Messages,
    IReadOnlyList<InfraAgentTraceEventView> Events,
    IReadOnlyList<InfraAgentTraceArtifactView> Artifacts,
    string Logs,
    InfraAgentTraceReplayView Replay
);

public record InfraAgentTraceMetricsView(
    int MessageCount,
    int EventCount,
    long LastEventSeq,
    int ArtifactCount,
    int LogLineCount,
    double? ElapsedSeconds,
    DateTime? TimeoutAt,
    bool TimedOut
);

public record InfraAgentTraceEventView(
    string Id,
    long Seq,
    string TraceId,
    string Type,
    System.Text.Json.JsonElement Payload,
    DateTime CreatedAt
);

public record InfraAgentTraceArtifactView(
    string Id,
    string Title,
    string Kind,
    string Summary,
    string Body,
    long? EventSeq
);

public record InfraAgentTraceReplayView(
    string WorkbenchPath,
    string EventsApiPath,
    long EventsCursor,
    bool EventsTruncated
);

public static class InfraAgentSessionErrorCodes
{
    public const string ConnectionIdRequired = "connection_id_required";
    public const string ConnectionNotFound = "connection_not_found";
    public const string CdsProjectNotFound = "cds_project_not_found";
    public const string ConnectionNotActive = "connection_not_active";
    public const string SessionNotFound = "session_not_found";
    public const string TokenUnavailable = "token_unavailable";
    public const string CdsRequestFailed = "cds_request_failed";
    public const string SessionCreationPending = "session_creation_pending";
    public const string MessageContentRequired = "message_content_required";
    public const string HookFailed = "hook_failed";
    public const string RuntimeProfileInvalid = "runtime_profile_invalid";
    public const string RuntimeProfileIncompatible = "runtime_profile_incompatible";
    public const string RuntimeUnavailable = "runtime_unavailable";
    public const string SessionStillRunning = "session_still_running";
    public const string MessageDispatchPending = "message_dispatch_pending";
    public const string ManualTakeoverEnabled = "manual_takeover_enabled";
    public const string ManualTakeoverRequired = "manual_takeover_required";
}

public class InfraAgentSessionException : Exception
{
    public string ErrorCode { get; }
    public int HttpStatus { get; }

    /// <summary>
    /// CDS 那一侧真正返回的状态码；不是转发 CDS 响应时为 null。
    ///
    /// 单独留一个字段而不是让调用方去解析 Message：状态码在抛出点本来就是个数字，
    /// 拼进句子之后再匹配关键字，等于把已有的状态降级成自由文本
    ///（`external-cause-first.md` 第四节）。而 HttpStatus 恒为 502，分不出「路由不存在」
    /// 与「连不上」——前者要升级 CDS，后者要修连接，给用户的下一步完全不同。
    /// </summary>
    public int? UpstreamStatus { get; }

    public InfraAgentSessionException(
        string errorCode,
        string message,
        int httpStatus = 400,
        int? upstreamStatus = null)
        : base(message)
    {
        ErrorCode = errorCode;
        HttpStatus = httpStatus;
        UpstreamStatus = upstreamStatus;
    }
}
