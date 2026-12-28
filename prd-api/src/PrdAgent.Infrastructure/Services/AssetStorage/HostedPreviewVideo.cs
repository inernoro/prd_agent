using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

internal static class HostedPreviewVideo
{
    // 直连 URL 会透露对象路径。每个视频独占一个随机目录，避免从路径推导出源包、分片或其他预览文件。
    private const string PathInSite = "__preview/video";

    internal static string AllocateKey(IAssetStorage storage, string path) =>
        storage.BuildSiteKey(Guid.NewGuid().ToString("N"), PathInSite + Path.GetExtension(path).ToLowerInvariant());

    internal static bool IsKey(string key, string prefix)
    {
        var root = $"{prefix}/web-hosting/sites/".TrimStart('/');
        if (!key.StartsWith(root, StringComparison.Ordinal) || key.Length <= root.Length + 32
            || !Guid.TryParseExact(key.AsSpan(root.Length, 32), "N", out _)) return false;
        var name = key[(root.Length + 32)..];
        return HostedSiteUploadLimits.IsVideoFile(name) && name == "/" + PathInSite + Path.GetExtension(name);
    }

    internal static DateTime? Expiry(string key, string prefix, DateTime sessionExpiresAt)
    {
        var now = DateTime.UtcNow;
        if (!IsKey(key, prefix) || sessionExpiresAt <= now.AddSeconds(1)) return null;
        var max = now.AddMinutes(5);
        return sessionExpiresAt < max ? sessionExpiresAt : max;
    }
}
