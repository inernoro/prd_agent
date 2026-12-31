using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 用户实体
/// </summary>
[AppOwnership(AppNames.System, AppNames.SystemDisplay, IsPrimary = true)]
public class User
{
    /// <summary>
    /// 兼容字段：历史数据可能存在旧的 id 字段；当前系统以 <see cref="UserId"/> 作为 MongoDB 主键（_id）。
    /// </summary>
    public string? Id { get; set; }

    /// <summary>用户唯一标识（通过 IIdGenerator 生成）</summary>
    public string UserId { get; set; } = string.Empty;
    
    /// <summary>账号移除与恢复时作废此前会话。保留原 ID 和授权配置。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public DateTime? SessionValidFrom { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public AccountRemoval? Removal { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? AccountRevision { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public AccountAuditEvent? PendingAccountAudit { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? PendingAuditScope { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    [MongoDB.Bson.Serialization.Attributes.BsonIgnoreIfNull]
    public AccountDispatch? PendingAuditDispatch { get; set; }

    /// <summary>用户名（登录用）</summary>
    public string Username { get; set; } = string.Empty;
    
    /// <summary>密码哈希</summary>
    public string PasswordHash { get; set; } = string.Empty;
    
    /// <summary>显示名称</summary>
    public string DisplayName { get; set; } = string.Empty;
    
    /// <summary>用户角色</summary>
    public UserRole Role { get; set; } = UserRole.DEV;

    /// <summary>
    /// 管理后台权限用“系统角色”（RBAC-lite），与 <see cref="Role"/>（PM/DEV/QA/ADMIN 的业务语义）解耦。
    /// 为空时由服务端做兼容推断：ADMIN -> admin，其它 -> none。
    /// </summary>
    public string? SystemRoleKey { get; set; }

    /// <summary>
    /// 用户额外放行权限点（在 <see cref="SystemRoleKey"/> 的基础上叠加）。
    /// </summary>
    public List<string>? PermAllow { get; set; }

    /// <summary>
    /// 用户显式禁止权限点（最终从有效权限集合中剔除）。
    /// </summary>
    public List<string>? PermDeny { get; set; }

    /// <summary>
    /// 用户永久「不再提示」的小贴士 id 列表。
    /// 用户在教程卡片上点「🔕 不再提示」时追加;DailyTips/visible 过滤时排除。
    /// </summary>
    public List<string>? DismissedTipIds { get; set; }

    /// <summary>
    /// 用户已学会的小贴士。Tour 走完最后一步或点「我已学会」按钮时追加。
    /// 与 DismissedTipIds 语义不同:dismiss = 永久不感兴趣,learn = 已掌握,
    /// 当 tip 升级 Version 时 learned 用户会再次看到("内容已更新"),dismiss 用户不会。
    /// </summary>
    public List<UserLearnedTip>? LearnedTips { get; set; }

    /// <summary>用户主动点过「我已学会」，停止自动推荐新技巧。</summary>
    public bool DailyTipUpdatesMuted { get; set; }

    /// <summary>
    /// 用户类型：人类/机器人账号（默认人类）。
    /// 说明：机器人账号不允许通过 /auth/login 登录，仅作为群内“可见成员主体”与审计主体存在。
    /// </summary>
    public UserType UserType { get; set; } = UserType.Human;

    /// <summary>
    /// 机器人类型（仅当 <see cref="UserType"/> = Bot 时使用）
    /// </summary>
    public BotKind? BotKind { get; set; }
    
    /// <summary>账号状态</summary>
    public UserStatus Status { get; set; } = UserStatus.Active;
    
    /// <summary>创建时间</summary>
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    
    /// <summary>最后登录时间</summary>
    public DateTime? LastLoginAt { get; set; }

    /// <summary>
    /// 最后操作时间（最后活跃时间）：
    /// - 人类用户：任意“写请求”（POST/PUT/PATCH/DELETE）会 touch
    /// - 机器人用户：每次落库 AI 消息会 touch
    /// 说明：该字段用于“用户列表/管理后台”展示，避免机器人永远没有登录时间。
    /// </summary>
    public DateTime? LastActiveAt { get; set; }

    /// <summary>
    /// 头像文件名（仅文件名，不含路径/域名）。
    /// 客户端应使用“可配置的头像基础 URL”拼接展示（避免把域名写死在数据库/代码中）。
    /// </summary>
    public string? AvatarFileName { get; set; }

    /// <summary>
    /// 是否需要重置密码（首次登录时为 true，重置后变为 false）。
    /// 当此标志为 true 时，登录成功后前端应强制用户修改密码。
    /// </summary>
    public bool MustResetPassword { get; set; } = false;

    /// <summary>邮箱地址（用于教程邮件等通知场景）</summary>
    public string? Email { get; set; }

    /// <summary>米多星球 SSO 绑定主体类型（mobile / wework_userid / employeeNo）</summary>
    public string? MiduoSsoSubjectType { get; set; }

    /// <summary>米多星球 SSO 绑定主体哈希（归一化后加盐 SHA-256，不保存手机号明文）</summary>
    public string? MiduoSsoSubjectHash { get; set; }

    /// <summary>已验证手机号登录时绑定的米多星球用户 ID 摘要，按服务地址及应用隔离。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? MiduoSsoUserIdHash { get; set; }

    /// <summary>本站应急密码登录。与输错密码的临时锁定、星球登录互相独立。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public int EmergencyPasswordUses { get; set; }

    [System.Text.Json.Serialization.JsonIgnore]
    public string? EmergencyPasswordGeneration { get; set; }

    /// <summary>由其他管理员独立核验的临时授权，仅匹配星球用户 ID 摘要，不作为永久绑定。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? EmergencyPasswordIdentity { get; set; }

    [System.Text.Json.Serialization.JsonIgnore]
    public DateTime? EmergencyPasswordUntil { get; set; }

    [System.Text.Json.Serialization.JsonIgnore]
    public List<EmergencyPasswordEvent> EmergencyPasswordHistory { get; set; } = new();

    /// <summary>已验证企微提醒身份的密文，绑定本账号及SSO主体哈希，不向人员目录或登录响应暴露。</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? NotificationIdentityProtected { get; set; }

    /// <summary>米多星球 SSO 绑定主体脱敏展示值</summary>
    public string? MiduoSsoSubjectMasked { get; set; }

    /// <summary>米多星球 SSO 返回姓名快照，仅用于排查，不参与登录匹配</summary>
    public string? MiduoSsoDisplayNameSnapshot { get; set; }

    /// <summary>米多星球 SSO 绑定时间</summary>
    public DateTime? MiduoSsoBoundAt { get; set; }

    /// <summary>邮箱是否已验证</summary>
    public bool EmailVerified { get; set; }

    /// <summary>是否订阅教程邮件（默认订阅）</summary>
    public bool TutorialEmailOptIn { get; set; } = true;

    /// <summary>
    /// 个人公开页自我介绍（Markdown-lite；前端按纯文本渲染，最多 500 字）。
    /// </summary>
    public string? Bio { get; set; }

    /// <summary>
    /// 个人公开页背景主题 Key（如 "aurora"、"sunset"、"forest"、"ocean"、"minimal"、"violet"）。
    /// 前端负责渐变/图样的具体实现，后端只保存选择。
    /// </summary>
    public string? ProfileBackground { get; set; }
}

/// <summary>与次数在同一个用户文档中原子更新，仅保存操作类型、时间和内部关联信息。</summary>
public sealed record EmergencyPasswordEvent(string Action, DateTime At, string ActorId, string RequestId);
