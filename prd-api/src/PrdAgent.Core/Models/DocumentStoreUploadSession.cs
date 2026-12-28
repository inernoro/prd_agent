namespace PrdAgent.Core.Models;

/// <summary>
/// 知识库开放协议（MAP-KBP）分片上传会话。
/// 分片实体直接流式写入对象存储临时路径，会话元数据用于配额预占、断点续传查询与幂等定稿。
/// </summary>
public class DocumentStoreUploadSession
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    public string StoreId { get; set; } = string.Empty;

    public string OwnerUserId { get; set; } = string.Empty;

    public string? OwnerDisplayName { get; set; }

    public string? OwnerAvatarFileName { get; set; }

    public string? ParentId { get; set; }

    /// <summary>开放协议稳定血缘标识（可选，非空时定稿按血缘幂等绑定节点）。</summary>
    public string? LineageId { get; set; }

    /// <summary>外部来源平台标识（如 local-workspace / mcp / third-party）。</summary>
    public string? SourcePlatform { get; set; }

    public string FileName { get; set; } = string.Empty;

    public string? Title { get; set; }

    public string? Summary { get; set; }

    public List<string> Tags { get; set; } = new();

    public string MimeType { get; set; } = "application/octet-stream";

    public long TotalBytes { get; set; }

    /// <summary>客户端声明的整文件 SHA-256（小写十六进制，可选；提供时定稿强制核对）。</summary>
    public string? ExpectedSha256 { get; set; }

    public int ChunkSizeBytes { get; set; }

    public int TotalChunks { get; set; }

    public List<DocumentStoreUploadedChunk> UploadedChunks { get; set; } = new();

    /// <summary>状态：uploading / completing / completed / aborted / failed</summary>
    public string Status { get; set; } = DocumentStoreUploadSessionStatus.Uploading;

    /// <summary>定稿抢占租约标识，防止并发 complete 重复合并。</summary>
    public string? CompletionLeaseId { get; set; }

    public DateTime? CompletionLeaseUntil { get; set; }

    public string? ResultEntryId { get; set; }

    public string? ResultAttachmentId { get; set; }

    public string? ActualSha256 { get; set; }

    public string? FailureCode { get; set; }

    public string? FailureReason { get; set; }

    /// <summary>调用方幂等指纹（绑定主体与 clientRequestId）。</summary>
    public string? IdempotencyKey { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    public DateTime ExpiresAt { get; set; } = DateTime.UtcNow.AddHours(2);
}

public class DocumentStoreUploadedChunk
{
    public int Index { get; set; }

    public long SizeBytes { get; set; }

    public string Sha256 { get; set; } = string.Empty;

    public string StorageKey { get; set; } = string.Empty;

    public DateTime UploadedAt { get; set; } = DateTime.UtcNow;
}

public static class DocumentStoreUploadSessionStatus
{
    public const string Uploading = "uploading";
    public const string Completing = "completing";
    public const string Completed = "completed";
    public const string Aborted = "aborted";
    public const string Failed = "failed";
}
