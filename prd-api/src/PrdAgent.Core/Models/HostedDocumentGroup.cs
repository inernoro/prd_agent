using MongoDB.Bson.Serialization.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>作者手动建立的关联。同一作者的成员随当前网页只读预览，不改变独立分享、评论或编辑权限。</summary>
[BsonIgnoreExtraElements]
public class HostedDocumentGroup
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string OwnerUserId { get; set; } = string.Empty;
    public List<string> SiteIds { get; set; } = new();
    public string MainSiteId { get; set; } = string.Empty;
    public long Version { get; set; } = 1;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
