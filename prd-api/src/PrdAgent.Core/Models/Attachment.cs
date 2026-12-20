using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 附件实体
/// </summary>
[AppOwnership(AppNames.PrdAgent, AppNames.PrdAgentDisplay, IsPrimary = true)]
public class Attachment
{
    /// <summary>附件唯一标识</summary>
    public string AttachmentId { get; set; } = Guid.NewGuid().ToString();
    
    /// <summary>关联的消息ID</summary>
    public string? MessageId { get; set; }
    
    /// <summary>上传者用户ID</summary>
    public string UploaderId { get; set; } = string.Empty;
    
    /// <summary>原始文件名</summary>
    public string FileName { get; set; } = string.Empty;
    
    /// <summary>MIME类型</summary>
    public string MimeType { get; set; } = string.Empty;
    
    /// <summary>文件大小（字节）</summary>
    public long Size { get; set; }
    
    /// <summary>文件访问URL</summary>
    public string Url { get; set; } = string.Empty;

    /// <summary>
    /// 可安全回收的对象存储 Key。仅由服务端为受控临时资产写入；历史和普通业务附件为空。
    /// </summary>
    public string? StorageKey { get; set; }
    
    /// <summary>缩略图URL（仅图片）</summary>
    public string? ThumbnailUrl { get; set; }
    
    /// <summary>附件类型</summary>
    public AttachmentType Type { get; set; } = AttachmentType.Image;
    
    /// <summary>上传时间</summary>
    public DateTime UploadedAt { get; set; } = DateTime.UtcNow;

    /// <summary>从文件中提取的纯文本内容（PDF/Word/Excel/PPT 等）</summary>
    public string? ExtractedText { get; set; }

    /// <summary>快捷创作接收的原稿、知识库副本或图片类型。</summary>
    public string? QuickCreationKind { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public QuickCreationProject? QuickCreationProject { get; set; }
    [System.Text.Json.Serialization.JsonIgnore]
    public QuickCreationGitHubSource? QuickCreationGitHub { get; set; }
    public string? QuickCreationReadError { get; set; }
}

/// <summary>用户主动导入的一份只读稿件。版本为 Git 文件对象 ID，和项目的分支提交、写入授权无关。</summary>
public sealed record QuickCreationGitHubSource(string Owner, string Repo, string Branch, string Path, string Sha);
