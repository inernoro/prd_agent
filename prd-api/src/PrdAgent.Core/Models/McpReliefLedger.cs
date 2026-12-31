using MongoDB.Bson.Serialization.Attributes;

namespace PrdAgent.Core.Models;

[BsonIgnoreExtraElements]
public sealed class McpReliefLedger
{
    public string Revision { get; set; } = Guid.NewGuid().ToString("N");
    // 有效记录与历史分开。历史滚动时，仍有效的临时额度不应被截掉。
    public List<McpReliefEvent> Active { get; set; } = new();
    [BsonIgnoreIfNull]
    public List<McpVoiceWriteGrant>? VoiceGrants { get; set; }
    public List<McpReliefEvent> History { get; set; } = new();
}

// 每个环境只允许绑定一台设备。这里只保存公钥，不能签发请求。
[BsonIgnoreExtraElements]
public sealed class McpVoiceWriteGrant
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string KeyId { get; set; } = "";
    public string OwnerUserId { get; set; } = "";
    public string OwnerName { get; set; } = "";
    public string? DeploymentSlug { get; set; }
    public string PublicKey { get; set; } = "";
    public DateTime GrantedAt { get; set; }
    public DateTime? ExpiresAt { get; set; }
}

[BsonIgnoreExtraElements]
public sealed class McpReliefEvent
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string? DeploymentSlug { get; set; }
    public string ActorUserId { get; set; } = "";
    public string ActorName { get; set; } = "";
    public DateTime At { get; set; }
    public string Action { get; set; } = "";
    public string Kind { get; set; } = "";
    public int? BaseLimit { get; set; }
    public int? Before { get; set; }
    public int? After { get; set; }
    public DateTime? ExpiresAt { get; set; }
    public string? Scope { get; set; }
    [BsonIgnoreIfNull]
    public string? VoiceGrantId { get; set; }
    public string? SourceLogId { get; set; }
}
