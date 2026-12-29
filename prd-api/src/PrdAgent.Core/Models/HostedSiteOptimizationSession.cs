using MongoDB.Bson.Serialization.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 网页托管 ZIP 和视频分片上传会话。只有建议精简的 ZIP 需要等待用户确认。
/// </summary>
[BsonIgnoreExtraElements]
public class HostedSiteOptimizationSession
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TemporaryStorageId { get; set; } = string.Empty;
    public string OwnerUserId { get; set; } = string.Empty;
    public string? TargetSiteId { get; set; }
    [BsonIgnoreIfNull]
    public HostedSiteMcpUpload? Mcp { get; set; }
    public string? EntryFile { get; set; }
    public int? EntryIndex { get; set; }
    public string SourceFileName { get; set; } = string.Empty;
    public string SourceObjectKey { get; set; } = string.Empty;
    public string SourceSha256 { get; set; } = string.Empty;
    public string Status { get; set; } = HostedSiteOptimizationStatuses.AwaitingDecision;
    public string? Error { get; set; }
    public string? CompletedSiteId { get; set; }
    public long SourceFileSize { get; set; }
    public int ChunkSize { get; set; }
    public int TotalChunks { get; set; }
    public List<int> UploadedChunkIndexes { get; set; } = new();
    public string? Title { get; set; }
    public string? Description { get; set; }
    public string? Folder { get; set; }
    public List<string> Tags { get; set; } = new();
    public HostedSiteOptimizationAnalysis Analysis { get; set; } = new();
    public List<HostedSiteFile> PreviewFiles { get; set; } = new();
    public string? PreviewEntryFile { get; set; }
    public string PreviewAccessToken { get; set; } = string.Empty;
    public long PreviewTotalSize { get; set; }
    public string? LeaseOwner { get; set; }
    public DateTime? LeaseExpiresAt { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public DateTime ExpiresAt { get; set; } = DateTime.UtcNow.AddHours(2);
}

public static class HostedSiteOptimizationStatuses
{
    public const string Uploading = "uploading";
    public const string Queued = "queued";
    public const string Analyzing = "analyzing";
    // Older workers only recognize the original queue states and cannot read ZIP entry choices.
    public const string ZipEntryQueued = "zip-entry-queued";
    public const string ZipEntryAnalyzing = "zip-entry-analyzing";
    // 旧 worker 只会按 ZIP 解析源分片，不能认领原始视频或接管其过期租约。
    public const string VideoQueued = "video-queued";
    public const string VideoAnalyzing = "video-analyzing";
    // 旧 worker 不检查整文件摘要，不能领取 MCP 的队列或过期租约。
    public const string McpQueued = "mcp-queued";
    public const string McpAnalyzing = "mcp-analyzing";
    public const string AwaitingDecision = "awaiting-decision";
    public const string Previewing = "previewing";
    public const string PreviewReady = "preview-ready";
    public const string Saving = "saving";
    public const string Saved = "saved";
    public const string Failed = "failed";
    public const string CleanupPending = "cleanup-pending";
}

public sealed record HostedSiteMcpUpload(
    string UploadId, string KeyId, string Sha256, DateTime? TargetVersion,
    string Provider, string? DeploymentSlug, string? DurableScope);

public class CreateHostedSiteOptimizationUploadRequest
{
    // 只允许开放接口在鉴权后设置，网页端请求不能指定会话 ID 或其他客户端。
    [System.Text.Json.Serialization.JsonIgnore]
    public HostedSiteMcpUpload? Mcp { get; init; }
    public string FileName { get; set; } = string.Empty;
    public long FileSize { get; set; }
    public string? TargetSiteId { get; set; }
    /// <summary>null 自动识别，空字符串打开目录，其他值为 ZIP 内的完整原始路径。</summary>
    public string? EntryFile { get; set; }
    /// <summary>手动选择的 ZIP 中央目录序号，从零开始。</summary>
    public int? EntryIndex { get; set; }
    public string? Title { get; set; }
    public string? Description { get; set; }
    public string? Folder { get; set; }
    public List<string> Tags { get; set; } = new();
}

public class HostedSiteOptimizationUploadCreatedResult
{
    public string SessionId { get; set; } = string.Empty;
    public int ChunkSize { get; set; }
    public int TotalChunks { get; set; }
    public DateTime ExpiresAt { get; set; }
}

public class HostedSiteOptimizationUploadStatusResult
{
    public string SessionId { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    public string Stage { get; set; } = string.Empty;
    // 仅供 MCP 续传响应使用，和计数、字节数取自同一份上传状态，不扩展网页轮询响应。
    [System.Text.Json.Serialization.JsonIgnore]
    public int[] UploadedChunkIndexes { get; init; } = [];
    [System.Text.Json.Serialization.JsonIgnore]
    public DateTime SessionExpiresAt { get; init; }
    public int UploadedChunks { get; set; }
    public int TotalChunks { get; set; }
    public long UploadedBytes { get; set; }
    public long TotalBytes { get; set; }
    public string? Error { get; set; }
    public HostedSiteOptimizationReviewResult? Review { get; set; }
}

public class HostedSiteOptimizationAnalysis
{
    public bool Blocked { get; set; }
    public string? Error { get; set; }
    public bool Recommended { get; set; }
    public int OriginalEntries { get; set; }
    public int OriginalFiles { get; set; }
    public long OriginalArchiveBytes { get; set; }
    public long OriginalUncompressedBytes { get; set; }
    public int OptimizedFiles { get; set; }
    public long OptimizedUncompressedBytes { get; set; }
    public int RemovedFiles { get; set; }
    public long SavedUncompressedBytes { get; set; }
    public int NodeModulesFiles { get; set; }
    public int DevelopmentFiles { get; set; }
    public int LocalizedDependencies { get; set; }
    public List<string> Reasons { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
}

public class HostedSiteOptimizationReviewResult
{
    public string Outcome { get; set; } = "saved";
    public HostedSite? Site { get; set; }
    public string? SessionId { get; set; }
    public DateTime? ExpiresAt { get; set; }
    public HostedSiteOptimizationAnalysis? Analysis { get; set; }
}

public class HostedSiteOptimizationPreviewResult
{
    public string SessionId { get; set; } = string.Empty;
    public string PreviewUrl { get; set; } = string.Empty;
    public string EntryFile { get; set; } = string.Empty;
    public int FileCount { get; set; }
    public long TotalSize { get; set; }
    public DateTime ExpiresAt { get; set; }
    public HostedSiteOptimizationAnalysis Analysis { get; set; } = new();
}

public class HostedSiteOptimizationPreviewFileResult
{
    public byte[] Bytes { get; set; } = Array.Empty<byte>();
    public string MimeType { get; set; } = "application/octet-stream";
    /// <summary>仅视频请求有短时签名地址，此时不读取对象正文。</summary>
    public Uri? DirectVideoUrl { get; init; }
    /// <summary>HTML 响应中 media-src 可额外放行的对象存储源。</summary>
    public Uri? MediaOrigin { get; init; }
}

public class HostedSiteOptimizationQueueHealth
{
    public bool Healthy { get; set; }
    public int QueuedCount { get; set; }
    public int ActiveCount { get; set; }
    public int ExpiredHolderCount { get; set; }
    public DateTime? OldestQueuedAt { get; set; }
    public List<string> HolderSessionIds { get; set; } = new();
    public List<string> QueuedSessionIds { get; set; } = new();
    public string Message { get; set; } = string.Empty;
}

public class ConfirmHostedSiteOptimizationRequest
{
    /// <summary>optimized 或 original。</summary>
    public string Variant { get; set; } = "optimized";
}
