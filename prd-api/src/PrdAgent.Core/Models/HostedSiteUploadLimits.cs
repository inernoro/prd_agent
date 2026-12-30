namespace PrdAgent.Core.Models;

/// <summary>托管包的容量边界；不放宽优化、文本扫描和文件清单预算。</summary>
public static class HostedSiteUploadLimits
{
    public const int ChunkSize = 2 * 1024 * 1024;
    public const long MaxPackageBytes = 5000L * 1024 * 1024;
    public const long MaxSingleFileBytes = 500L * 1024 * 1024;
    public const long MaxVideoFileBytes = 2L * 1024 * 1024 * 1024;

    public static string? VideoMimeType(string? fileName) => Path.GetExtension(fileName)?.ToLowerInvariant() switch
    {
        ".mp4" or ".m4v" => "video/mp4",
        ".webm" => "video/webm",
        ".mov" => "video/quicktime",
        ".ogg" or ".ogv" => "video/ogg",
        _ => null,
    };

    public static bool IsVideoFile(string? fileName) => VideoMimeType(fileName) != null;

    public static string? ValidateSingleFileSize(long bytes, string? fileName = null)
    {
        if (IsVideoFile(fileName))
            return bytes < 0 || bytes > MaxVideoFileBytes
                ? "单个视频不能超过 2 GB，请压缩视频后再上传"
                : null;
        return bytes < 0 || bytes > MaxSingleFileBytes
            ? "单个文件不能超过 500 MB，请拆分大文件后再上传"
            : null;
    }

    public static string? ValidateExtractedSize(long bytes) =>
        bytes < 0 || bytes > MaxPackageBytes
            ? "解压后总大小超过限制 (5000MB)"
            : null;

    public static bool IsWithinPackageLimit(long bytes) => bytes > 0 && bytes <= MaxPackageBytes;
}
