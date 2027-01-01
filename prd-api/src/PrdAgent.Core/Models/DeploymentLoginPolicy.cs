namespace PrdAgent.Core.Models;

/// <summary>只在对应部署生效，独立于共享的企业接入凭据和账号绑定。</summary>
public sealed class DeploymentLoginPolicy
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public LoginPageSettings? Page { get; set; }
    public bool? PasswordLoginDisabled { get; set; }
    public DateTime UpdatedAt { get; set; }
    public string UpdatedBy { get; set; } = "";
    public string? AuditRevision { get; set; }
    public AccountAuditEvent? PendingLoginAudit { get; set; }

    public bool Allows(string method) => Page is null || Page.MethodOrder.Contains(method, StringComparer.Ordinal);
    public DateTime? Version(AppSettings? legacy) =>
        UpdatedAt > (legacy?.UpdatedAt ?? DateTime.MinValue) ? UpdatedAt : legacy?.UpdatedAt;
    public bool PasswordDisabled(AppSettings? legacy) => PasswordLoginDisabled ?? legacy?.PasswordLoginDisabled ?? false;
}

// 唯一允许发给匿名登录页的配置。顺序只在当前服务端已接入的方式内生效。
public sealed class LoginPageSettings
{
    public string Title { get; set; } = "";
    public string Notice { get; set; } = "";
    public Dictionary<string, string> MethodLabels { get; set; } = new();
    public required string[] MethodOrder { get; set; }
}
