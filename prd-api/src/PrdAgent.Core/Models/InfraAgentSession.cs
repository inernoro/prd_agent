namespace PrdAgent.Core.Models;

/// <summary>
/// MAP 基础设施 Agent 会话。
/// 一条会话绑定一个 CDS 连接，后续阶段再绑定 CDS 运行实例。
/// </summary>
public class InfraAgentSession
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    public string UserId { get; set; } = string.Empty;

    public string ConnectionId { get; set; } = string.Empty;

    public string Partner { get; set; } = "cds";

    public string CdsProjectId { get; set; } = string.Empty;

    public string? CdsSessionId { get; set; }

    public DateTime? ProjectReviewUntil { get; set; }
    public string? ProjectRevision { get; set; }
    public string? ProjectCommit { get; set; }
    public string? ProjectPreviewPath { get; set; }
    // 只保存当前已审批提交中可预览的网页。工作区清空后不从可变的预览地址取稿。
    [System.Text.Json.Serialization.JsonIgnore]
    public ProjectApprovedPage[]? ProjectApprovedPages { get; set; }
    public InfraProjectRecovery? ProjectRecovery { get; set; }

    // 仅保存已经从对象存储读回、验签的当前草稿指针。密文、恢复凭据不进会话列表。
    [System.Text.Json.Serialization.JsonIgnore]
    public ProjectDraftCheckpoint? DraftCheckpoint { get; set; }
    // 分支同步可以在不新增对话轮次的情况下改变草稿。发起同步前先让旧指针失效。
    [System.Text.Json.Serialization.JsonIgnore]
    public string? DraftBaseToken { get; set; }

    // 仅旧版专用池重建后的第一条消息需要携带上下文。不会把历史内容存到会话元数据。
    public bool NeedsResumeContext { get; set; }

    public string? CdsWorkerId { get; set; }

    public string? CdsContainerName { get; set; }

    /// <summary>CDS 确认本会话实际使用的固定工作区镜像摘要，供同一任务续跑。</summary>
    public string? CdsWorkspaceImageDigest { get; set; }

    /// <summary>工作区启动是否已确认。旧会话无此字段，续跑时保守沿用原启动记录。</summary>
    public bool? CdsWorkspaceLaunchConfirmed { get; set; }

    public string TraceId { get; set; } = string.Empty;

    /// <summary>未认领预热会话的唯一键；认领或终止时清空，避免多副本重复创建。</summary>
    public string? PrewarmKey { get; set; }

    /// <summary>预热会话的硬过期时间；后台清理不依赖下一次用户请求。</summary>
    public DateTime? PrewarmExpiresAt { get; set; }

    /// <summary>原子认领该预热会话的根领域 Run，同时也是 TraceId 的权威来源。</summary>
    public string? PrewarmClaimedRunId { get; set; }

    public string? RuntimeProfileId { get; set; }

    public string? ModelBaseUrl { get; set; }

    public string? WorkspaceRoot { get; set; }

    public string? GitRepository { get; set; }

    public string? GitRef { get; set; }

    public string Runtime { get; set; } = InfraAgentRuntimes.ClaudeSdk;

    public string? RuntimeAdapter { get; set; }

    public string? CurrentRuntimeRunId { get; set; }

    /// <summary>当前已被 MAP 接纳但尚未投影终态的用户消息 ID；用于把 CDS 事件绑定到唯一一轮。</summary>
    public string? ActiveMessageId { get; set; }

    /// <summary>最近一次领取消息的时间。仅在该轮仍活跃时用于计时，首次启动时间保持不变。</summary>
    public DateTime? LastTurnStartedAt { get; set; }

    /// <summary>MAP 事件序号的数据库原子计数器；所有事件写入必须先从这里预留序号。</summary>
    public long EventSeq { get; set; }

    /// <summary>旧会话完成事件序号迁移后置为 true，避免从 0 与历史事件撞号。</summary>
    public bool EventSeqInitialized { get; set; }

    /// <summary>当前创建尝试的唯一标识，用于拒绝迟到回包覆盖后续尝试。</summary>
    public string? StartAttemptId { get; set; }

    /// <summary>停止租约所有者；只有持有者能提交 Failed/Stopped 终态。</summary>
    public string? StopLeaseOwner { get; set; }

    public DateTime? StopLeaseExpiresAt { get; set; }

    /// <summary>
    /// Durable cleanup ledger for one-shot sessions. A background worker keeps retrying until remote cleanup
    /// reaches Stopped; successful business output is not coupled to this operational lifecycle.
    /// </summary>
    public DateTime? CleanupRequestedAt { get; set; }

    public string? CleanupCdsSessionId { get; set; }

    public string? CleanupMessageId { get; set; }

    public int CleanupAttemptCount { get; set; }

    public DateTime? CleanupNextAttemptAt { get; set; }

    public string? CleanupLastError { get; set; }

    /// <summary>创建回包迟到或补偿失败时仍需回收的 CDS 会话身份。</summary>
    public List<string> PendingCdsSessionIds { get; set; } = [];

    public string? Model { get; set; }

    public double ResourceCpuCores { get; set; } = 2;

    public int ResourceMemoryMb { get; set; } = 4096;

    public int TimeoutSeconds { get; set; } = 900;

    public string NetworkPolicy { get; set; } = InfraAgentRuntimeNetworkPolicies.Restricted;

    public int AutoCleanupMinutes { get; set; } = 30;

    public string ToolPolicy { get; set; } = InfraAgentToolPolicies.ConfirmDangerous;

    public string? HookProfileId { get; set; }

    public string Title { get; set; } = string.Empty;

    /// <summary>调用方应用标识（CDS 观测台按 app 筛选用，如 md-to-ppt / infra-console）</summary>
    public string? ClientApp { get; set; }

    /// <summary>CDS 运行时工作负载类别；由业务适配器声明，CDS 负责校验。</summary>
    public string WorkloadKind { get; set; } = InfraAgentWorkloadKinds.General;

    /// <summary>运行时隔离要求；MAP 只声明，容器分配与强制执行归 CDS。</summary>
    public string IsolationMode { get; set; } = InfraAgentIsolationModes.SharedRuntime;

    public string Status { get; set; } = InfraAgentSessionStatuses.Idle;

    public bool IsArchived { get; set; }

    public bool ManualTakeoverEnabled { get; set; }

    public DateTime? ManualTakeoverAt { get; set; }

    public string? ManualTakeoverReason { get; set; }

    public string? LastError { get; set; }

    /// <summary>最后一轮成功投影的稳定消息身份；用于把一次性会话清理绑定到准确轮次。</summary>
    public string? LastCompletedMessageId { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    public DateTime? StartedAt { get; set; }

    public DateTime? StoppedAt { get; set; }
}

/// <summary>回收前先写入核验依据。Current 为空时只复核原请求，绝不重复部署。</summary>
public sealed class InfraProjectRecovery
{
    // 仅持有专用池这次回收的部署编号，不保存回包、密钥或地址。
    public string? DeploymentRunId { get; set; }
    public string Previous { get; set; } = string.Empty;
    public string Worker { get; set; } = string.Empty;
    public string Revision { get; set; } = string.Empty;
    // 仅用于在 CDS 重连后核对回收前的快照，不能替代当前会话的审批。
    public string? RevisionSessionId { get; set; }
    public string? Current { get; set; }
}

public static class InfraAgentRuntimes
{
    public const string ClaudeSdk = "claude-sdk";
    public const string OpenAiCompatible = "openai-compatible";
    public const string Codex = "codex";
    public const string OpenDesign = "open-design";
    public const string Custom = "custom";
}

public static class InfraAgentWorkloadKinds
{
    public const string General = "general";
    public const string RepositoryChange = "repository-change";
    public const string DesignArtifact = "design-artifact";
}

public static class InfraAgentIsolationModes
{
    public const string SharedRuntime = "shared-runtime";
    public const string SessionContainer = "session-container";
}

public static class InfraAgentSessionStatuses
{
    public const string Creating = "creating";
    public const string Running = "running";
    public const string Idle = "idle";
    public const string Stopping = "stopping";
    public const string Stopped = "stopped";
    public const string Failed = "failed";
}

public static class InfraAgentToolPolicies
{
    public const string ReadonlyAuto = "readonly-auto";
    public const string AutoAllowReadonly = "auto-allow-readonly";
    public const string ConfirmDangerous = "confirm-dangerous";
    public const string CodeWritableConfirm = "code-writable-confirm";
    public const string ManualAll = "manual-all";
    public const string DenyAll = "deny-all";

    public static string Normalize(string? policy)
    {
        var normalized = string.IsNullOrWhiteSpace(policy)
            ? null
            : policy.Trim().ToLowerInvariant();

        return normalized switch
        {
            ReadonlyAuto or AutoAllowReadonly or ConfirmDangerous or CodeWritableConfirm or ManualAll or DenyAll
                => normalized,
            _ => ConfirmDangerous
        };
    }

    public static bool ShouldExposeToolToRuntime(string? policy, string toolName)
    {
        var normalized = Normalize(policy);
        if (normalized == DenyAll) return false;

        if (normalized is ReadonlyAuto or AutoAllowReadonly)
        {
            return IsReadonlyTool(toolName);
        }

        if (normalized == CodeWritableConfirm)
        {
            return IsReadonlyTool(toolName) || IsCodeWritableTool(toolName);
        }

        if (IsCodeWritableTool(toolName))
        {
            return false;
        }

        return normalized is ConfirmDangerous or ManualAll;
    }

    public static bool AllowsToolInvocation(string? policy, string toolName)
    {
        var normalized = Normalize(policy);
        if (normalized == DenyAll) return false;
        if (IsReadonlyTool(toolName)) return true;
        if (IsCodeWritableTool(toolName)) return normalized == CodeWritableConfirm;
        return normalized is ConfirmDangerous or ManualAll;
    }

    public static bool IsReadonlyTool(string toolName) => toolName.Trim().ToLowerInvariant() switch
    {
        "echo" or
        "current_time" or
        "repo_list_files" or
        "repo_read_file" or
        "repo_search" or
        "repo_git_status" or
        "repo_git_diff" or
        "kb_list" or
        "kb_search" or
        "kb_read" or
        "kb_diff" or
        "cds_bridge_snapshot" => true,
        _ => false
    };

    public static bool IsCodeWritableTool(string toolName) => toolName.Trim().ToLowerInvariant() switch
    {
        "repo_write_file" or
        "repo_run_command" or
        "repo_create_pull_request" or
        "bash" or
        "edit" or
        "write" => true,
        _ => false
    };
}

public sealed record ProjectApprovedPage(string Path, string PreviewHtml);

public sealed record ProjectDraftCheckpoint(string Key, string Provider, string Epoch, string Revision,
    string ContentHash, int Bytes, DateTime SavedAt, string? Deployment, DateTime? TurnStartedAt);
