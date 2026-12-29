using MongoDB.Bson.Serialization.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>作者手动建立的关联。作者确认的成员可随当前网页只读预览，不改变独立分享、评论或编辑权限。</summary>
[BsonIgnoreExtraElements]
public class HostedDocumentGroup
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string OwnerUserId { get; set; } = string.Empty;
    public List<string> SiteIds { get; set; } = new();
    // 仅作者确认过的这批成员互相开放预览。旧记录、自动追加的影片默认不继承。
    public List<string> ReaderPreviewSiteIds { get; set; } = new();
    public string MainSiteId { get; set; } = string.Empty;
    public long Version { get; set; } = 1;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
