using System.Text.Json.Serialization;
using MongoDB.Bson.Serialization.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 涌现树 — 反向自洽涌现探索的根容器。
/// 每棵树从一个"种子文档/方案/对话"出发，通过探索和涌现不断生长。
/// </summary>
public class EmergenceTree
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>树的标题（由种子内容自动提取或用户输入）</summary>
    public string Title { get; set; } = string.Empty;

    public string? Description { get; set; }

    /// <summary>种子节点的原始输入（标题/一段文字/URL）</summary>
    public string SeedContent { get; set; } = string.Empty;

    /// <summary>种子来源类型：document / conversation / text / url</summary>
    public string SeedSourceType { get; set; } = EmergenceSeedSourceType.Text;

    /// <summary>种子关联的源文档 ID（ParsedPrd / DocumentEntry 等），可选</summary>
    public string? SeedSourceId { get; set; }

    public string OwnerId { get; set; } = string.Empty;

    /// <summary>节点总数（反规范化缓存）</summary>
    public int NodeCount { get; set; }

    /// <summary>树的最大深度</summary>
    public int MaxDepth { get; set; }

    public bool IsPublic { get; set; }

    /// <summary>
    /// 是否注入本系统能力作为辅助上下文。
    /// true = 种子内容 + 系统注册表（分析本系统时开启）
    /// false = 纯粹基于种子内容涌现（分析外部系统/通用场景）
    /// </summary>
    public bool InjectSystemCapabilities { get; set; }

    /// <summary>给画布看的目标摘要。旧画布只保存了这一份。</summary>
    public string? Focus { get; set; }

    /// <summary>开始涌现时提交的原文。只供生成使用，不随公开画布返回。</summary>
    [JsonIgnore]
    public string? OriginalFocus { get; set; }

    [JsonIgnore, BsonIgnore]
    public string? GenerationFocus => OriginalFocus ?? Focus;

    /// <summary>只供画布主人核对断线前的那次提交。</summary>
    [JsonIgnore]
    public string? LaunchRequestId { get; set; }

    /// <summary>汇成原点用了几段引用过的原文，和选择台上勾的一致。直接涌现为 0</summary>
    public int FedCount { get; set; }

    /// <summary>正在跑的那次生成。一棵树同时只跑一次</summary>
    public string? ActiveRunId { get; set; }

    /// <summary>开始占位的时间，普通编辑不续期。只在任务记录尚未写入时使用。</summary>
    [JsonIgnore]
    public DateTime? ActiveRunReservedAt { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>种子来源类型常量</summary>
public static class EmergenceSeedSourceType
{
    public const string Text = "text";
    public const string Document = "document";
    public const string Conversation = "conversation";
    public const string Url = "url";
    /// <summary>涌现工作台：材料另存，可以有很多份，SeedContent 为空</summary>
    public const string Workbench = "workbench";
}
