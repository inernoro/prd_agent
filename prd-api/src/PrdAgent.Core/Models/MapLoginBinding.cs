namespace PrdAgent.Core.Models;

/// <summary>登录凭据只能指向已有用户。Id 是站点、提供方和凭据标识的摘要，靠 Mongo 主键排他绑定。</summary>
public sealed class MapLoginBinding
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string BindingId { get; set; } = Guid.NewGuid().ToString("N");
    public string Origin { get; set; } = "";
    public string UserId { get; set; } = "";
    public string Provider { get; set; } = "";
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? LastUsedAt { get; set; }
    public string? MaskedEmail { get; set; }
    public byte[]? CredentialId { get; set; }
    public byte[]? PublicKey { get; set; }
    public byte[]? UserHandle { get; set; }
    public long SignatureCounter { get; set; }
}
