using PrdAgent.Core.Models;

namespace PrdAgent.Api.Json;

/// <summary>
/// 用户列表响应
/// </summary>
public class UserListResponse
{
    public List<UserListItem> Items { get; set; } = new();
    public long Total { get; set; }
    public int Page { get; set; }
    public int PageSize { get; set; }
}

/// <summary>
/// 用户列表项
/// </summary>
public class UserListItem
{
    public int? EmergencyPasswordRemaining { get; set; }
    public string UserId { get; set; } = string.Empty;
    public string Username { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    /// <summary>用户类型：Human/Bot</summary>
    public string UserType { get; set; } = string.Empty;
    /// <summary>机器人类型（仅当 UserType=Bot 时有值）：PM/DEV/QA</summary>
    public string? BotKind { get; set; }
    /// <summary>头像文件名（仅文件名，不含路径/域名）</summary>
    public string? AvatarFileName { get; set; }
    /// <summary>头像可直接渲染的 URL（服务端拼好）</summary>
    public string? AvatarUrl { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime? LastLoginAt { get; set; }
    public DateTime? LastActiveAt { get; set; }
    /// <summary>是否处于登录锁定期（由 LoginAttemptService 动态计算）</summary>
    public bool IsLocked { get; set; }
    /// <summary>剩余锁定秒数（0 表示未锁定）</summary>
    public int LockoutRemainingSeconds { get; set; }
    /// <summary>系统角色 key（用于权限管理）</summary>
    public string? SystemRoleKey { get; set; }
    /// <summary>米多星球 SSO 绑定类型</summary>
    public string? MiduoSsoSubjectType { get; set; }
    /// <summary>米多星球 SSO 绑定脱敏展示值</summary>
    public string? MiduoSsoSubjectMasked { get; set; }
    /// <summary>米多星球 SSO 绑定姓名快照</summary>
    public string? MiduoSsoDisplayNameSnapshot { get; set; }
    /// <summary>米多星球 SSO 绑定时间</summary>
    public DateTime? MiduoSsoBoundAt { get; set; }

    // ── 统计信息（批量查询，用于列表展示） ──

    /// <summary>加入的群组数量</summary>
    public int GroupCount { get; set; }
    /// <summary>生图任务总数（最近30天）</summary>
    public int TotalRunCount { get; set; }
    /// <summary>生成的图片总数（最近30天）</summary>
    public int TotalImageCount { get; set; }
    /// <summary>缺陷总数：收到+提交（最近30天）</summary>
    public int DefectCount { get; set; }
}

/// <summary>
/// 用户详情响应
/// </summary>
public class UserDetailResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Username { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    /// <summary>用户类型：Human/Bot</summary>
    public string UserType { get; set; } = string.Empty;
    /// <summary>机器人类型（仅当 UserType=Bot 时有值）：PM/DEV/QA</summary>
    public string? BotKind { get; set; }
    /// <summary>头像文件名（仅文件名，不含路径/域名）</summary>
    public string? AvatarFileName { get; set; }
    /// <summary>头像可直接渲染的 URL（服务端拼好）</summary>
    public string? AvatarUrl { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime? LastLoginAt { get; set; }
    public DateTime? LastActiveAt { get; set; }
    public bool IsLocked { get; set; }
    public int LockoutRemainingSeconds { get; set; }
    public string? MiduoSsoSubjectType { get; set; }
    public string? MiduoSsoSubjectMasked { get; set; }
    public string? MiduoSsoDisplayNameSnapshot { get; set; }
    public DateTime? MiduoSsoBoundAt { get; set; }
}

/// <summary>
/// 用户简要资料响应（用于卡片悬浮展示）
/// </summary>
public class UserProfileResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Username { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    public string UserType { get; set; } = string.Empty;
    public string? BotKind { get; set; }
    public string? AvatarFileName { get; set; }
    public string? AvatarUrl { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime? LastLoginAt { get; set; }
    public DateTime? LastActiveAt { get; set; }
    public bool IsLocked { get; set; }
    /// <summary>用户加入的群组列表</summary>
    public List<UserProfileGroupItem> Groups { get; set; } = new();
    /// <summary>用户使用的 Agent 统计（最近30天）</summary>
    public List<UserProfileAgentUsageItem> AgentUsage { get; set; } = new();
    /// <summary>生成的图片总数（最近30天）</summary>
    public int TotalImageCount { get; set; }
    /// <summary>生图任务总数（最近30天）</summary>
    public int TotalRunCount { get; set; }
    /// <summary>缺陷统计（最近30天）</summary>
    public UserProfileDefectStats? DefectStats { get; set; }
}

/// <summary>
/// 用户简要资料 - 群组项
/// </summary>
public class UserProfileGroupItem
{
    public string GroupId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public int MemberCount { get; set; }
}

/// <summary>
/// 用户简要资料 - Agent 使用统计项
/// </summary>
public class UserProfileAgentUsageItem
{
    public string AppKey { get; set; } = string.Empty;
    public int UsageCount { get; set; }
}

/// <summary>
/// 用户简要资料 - 缺陷统计项
/// </summary>
public class UserProfileDefectStats
{
    /// <summary>收到的缺陷数（被指派给我的）</summary>
    public int ReceivedCount { get; set; }
    /// <summary>提交的缺陷数（我报告的）</summary>
    public int SubmittedCount { get; set; }
}

/// <summary>
/// 用户头像更新响应
/// </summary>
public class UserAvatarUpdateResponse
{
    public string UserId { get; set; } = string.Empty;
    public string? AvatarFileName { get; set; }
    public DateTime UpdatedAt { get; set; }
}

/// <summary>
/// 用户头像上传响应（上传文件并更新 users.avatarFileName 后返回）
/// </summary>
public class UserAvatarUploadResponse
{
    public string UserId { get; set; } = string.Empty;
    public string? AvatarFileName { get; set; }
    public string? AvatarUrl { get; set; }
    public DateTime UpdatedAt { get; set; }
}

/// <summary>
/// 用户状态更新响应
/// </summary>
public class UserStatusUpdateResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
}

/// <summary>
/// 用户角色更新响应
/// </summary>
public class UserRoleUpdateResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
}

/// <summary>
/// 用户密码更新响应
/// </summary>
public class UserPasswordUpdateResponse
{
    public string UserId { get; set; } = string.Empty;
    public DateTime UpdatedAt { get; set; }
}

/// <summary>
/// 用户显示名称更新响应
/// </summary>
public class UserDisplayNameUpdateResponse
{
    public string UserId { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public DateTime UpdatedAt { get; set; }
}

/// <summary>
/// 管理端解锁用户响应
/// </summary>
public class UnlockUserResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Username { get; set; } = string.Empty;
    public DateTime UnlockedAt { get; set; }
}

/// <summary>
/// 邀请码生成响应
/// </summary>
public class InviteCodeGenerateResponse
{
    public List<string> Codes { get; set; } = new();
}

/// <summary>
/// 初始化用户响应
/// </summary>
public class InitializeUsersResponse
{
    public long DeletedCount { get; set; }
    public string AdminUserId { get; set; } = string.Empty;
    public string AdminUsername { get; set; } = string.Empty;
    public List<string> BotUserIds { get; set; } = new();
}

/// <summary>
/// 管理端创建用户响应
/// </summary>
public class AdminCreateUserResponse
{
    public string UserId { get; set; } = string.Empty;
    public string Username { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    public DateTime CreatedAt { get; set; }
}

/// <summary>
/// 批量创建用户响应
/// </summary>
public class AdminBulkCreateUsersResponse
{
    public int RequestedCount { get; set; }
    public int CreatedCount { get; set; }
    public int FailedCount { get; set; }
    public List<AdminCreateUserResponse> CreatedItems { get; set; } = new();
    public List<AdminBulkCreateUserError> FailedItems { get; set; } = new();
}

/// <summary>
/// 批量创建用户 - 失败项
/// </summary>
public class AdminBulkCreateUserError
{
    public string Username { get; set; } = string.Empty;
    public string Code { get; set; } = string.Empty;
    public string Message { get; set; } = string.Empty;
}

/// <summary>
/// 健康检查响应
/// </summary>
public class HealthCheckResponse
{
    public string Status { get; set; } = string.Empty;
    public string Version { get; set; } = string.Empty;
    public DateTime Timestamp { get; set; }
}

/// <summary>
/// 对象存储业务就绪检查响应
/// </summary>
public class AssetStorageReadinessResponse
{
    public string Status { get; set; } = string.Empty;
    public string Provider { get; set; } = string.Empty;
    public string? ExpectedProvider { get; set; }
    public string? ErrorCode { get; set; }
    public string? ErrorMessage { get; set; }
    public bool WriteVerified { get; set; }
    public bool InternalReadVerified { get; set; }
    public bool PublicReadVerified { get; set; }
    public bool CleanupVerified { get; set; }
    public long ProbeBytes { get; set; }
    public DateTime CheckedAt { get; set; }
    public long DurationMs { get; set; }
}

/// <summary>
/// 应用业务依赖就绪检查响应。错误仅暴露稳定错误码，不返回连接信息或底层异常。
/// </summary>
public class ApplicationReadinessResponse
{
    public string Status { get; set; } = string.Empty;
    public string? ErrorCode { get; set; }
    public string Provider { get; set; } = string.Empty;
    public string? ExpectedProvider { get; set; }
    public bool WriteVerified { get; set; }
    public bool InternalReadVerified { get; set; }
    public bool PublicReadVerified { get; set; }
    public bool CleanupVerified { get; set; }
    public long ProbeBytes { get; set; }
    public List<ApplicationReadinessComponent> Components { get; set; } = [];

    /// <summary>
    /// 启动巡检确认不存在的关键人工索引（集合.索引名）。只读附加信息，不影响 Status；
    /// 巡检还没跑完时为 null。清单见 RequiredMongoIndexCatalog。
    /// </summary>
    public List<string>? MissingIndexes { get; set; }

    /// <summary>启动巡检列不出索引（权限不足或连不上）、结论未知的那几条。</summary>
    public List<string>? UnverifiedIndexes { get; set; }

    /// <summary>上面两项来自哪一刻的巡检；DBA 补建索引后要重启才会刷新。</summary>
    public DateTime? IndexesCheckedAt { get; set; }

    public DateTime CheckedAt { get; set; }
    public long DurationMs { get; set; }
}

public class ApplicationReadinessComponent
{
    public string Name { get; set; } = string.Empty;
    public bool Ready { get; set; }
    public string? ErrorCode { get; set; }
}

/// <summary>
/// 流式错误事件
/// </summary>
public class StreamErrorEvent
{
    public string Type { get; set; } = "error";
    public string ErrorCode { get; set; } = string.Empty;
    public string ErrorMessage { get; set; } = string.Empty;
}
