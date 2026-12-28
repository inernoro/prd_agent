using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

[AppOwnership(AppNames.VisualAgent, AppNames.VisualAgentDisplay, IsPrimary = true)]
[AppOwnership(AppNames.LiteraryAgent, AppNames.LiteraryAgentDisplay)]
public class ImageAsset
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string OwnerUserId { get; set; } = string.Empty;
    /// <summary>
    /// 归属的视觉创作 WorkspaceId（用于共享场景下的可见性与归档）。
    /// 为空表示历史数据或非 workspace 场景。
    /// </summary>
    public string? WorkspaceId { get; set; }
    public string Sha256 { get; set; } = string.Empty;
    public string Mime { get; set; } = "image/png";
    public int Width { get; set; } = 0;
    public int Height { get; set; } = 0;
    public long SizeBytes { get; set; } = 0;
    public string Url { get; set; } = string.Empty;
    /// <summary>Url 对应展示对象的 SHA256；启用水印时与 OriginalSha256 不同。</summary>
    public string? DisplaySha256 { get; set; }
    /// <summary>画板显示副本。下载、编辑及生成仍使用 Url 和 Sha256 指向的上传原件。</summary>
    public string? CanvasPreviewUrl { get; set; }
    public string? CanvasPreviewSha256 { get; set; }
    public string? Prompt { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>文章配图场景：该图片在文章中的插入位置索引(0-based)</summary>
    public int? ArticleInsertionIndex { get; set; }
    /// <summary>明确绑定配图流程的版本；这种资产不能参与旧数据的位置猜测回填。</summary>
    public int? ArticleWorkflowVersion { get; set; }

    /// <summary>文章配图场景：原始提示词标记文本(如"温馨的咖啡厅场景")</summary>
    public string? OriginalMarkerText { get; set; }

    /// <summary>
    /// 原图 URL（无水印）。用于作为参考图时避免水印叠加。
    /// 若无水印配置则与 Url 相同或为空。
    /// </summary>
    public string? OriginalUrl { get; set; }

    /// <summary>
    /// 原图 SHA256。用于参考图查询时定位无水印版本。
    /// </summary>
    public string? OriginalSha256 { get; set; }

    // ===== 多图组合功能：VLM 图片描述 =====

    /// <summary>
    /// VLM 生成的图片描述（用于多图组合时的语义理解）。
    /// 最大 500 字符。
    /// </summary>
    public string? Description { get; set; }

    /// <summary>
    /// 描述提取时间（UTC）。
    /// </summary>
    public DateTime? DescriptionExtractedAt { get; set; }

    /// <summary>
    /// 提取描述时使用的模型标识（如 gpt-5.6-sol、claude-3-5-sonnet）。
    /// </summary>
    public string? DescriptionModelId { get; set; }
}
