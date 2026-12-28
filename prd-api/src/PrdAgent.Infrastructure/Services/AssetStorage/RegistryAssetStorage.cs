using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>
/// 装饰器：包裹真实的 IAssetStorage 实现，每次写入/删除操作自动登记到 asset_registry 集合。
/// 不修改 IAssetStorage 接口，不改任何调用点——纯 DI 层透明注入。
///
/// scope 自动推断规则：
///   domain=="logs" OR type=="log"                    → "log"
///   key 含 "icon/desktop/" 或 "icon/backups/head/"   → "system"
///   其余                                              → "user"
///
/// 注意：AI 生成的内容（scope="generated"）需要后续在具体 Worker 中通过
///       RegistryAssetStorage.OverrideNextScope("generated") 显式标记。
/// </summary>
public sealed class RegistryAssetStorage : IAssetStorage, IAssetStorageRuntimeInfo
{
    private readonly IAssetStorage _inner;
    private readonly IMongoCollection<AssetRegistryEntry> _registry;
    private readonly string _providerName;
    private readonly ILogger<RegistryAssetStorage> _logger;

    public string ProviderName => _providerName;
    public IDirectFilmStorage? DirectFilms => _inner.DirectFilms;
    public bool SupportsPrivateHostedVideoPreview => _inner.SupportsPrivateHostedVideoPreview;
    public Uri? SignHostedPreviewVideo(string key, DateTime sessionExpiresAt) =>
        _inner.SignHostedPreviewVideo(key, sessionExpiresAt);

    /// <summary>
    /// AsyncLocal 允许调用方在特定上下文中覆盖 scope（如 Worker 中标记 "generated"）。
    /// </summary>
    private static readonly AsyncLocal<string?> _scopeOverride = new();

    public RegistryAssetStorage(
        IAssetStorage inner,
        MongoDbContext db,
        string providerName,
        ILogger<RegistryAssetStorage> logger,
        string collectionName = "asset_registry")
    {
        _inner = inner;
        _registry = db.Database.GetCollection<AssetRegistryEntry>(collectionName);
        _providerName = providerName;
        _logger = logger;
        if (inner is TencentCosStorage cos) cos.VideoLogs = db.ApiRequestLogs;
        if (inner is CloudflareR2Storage r2) r2.VideoLogs = db.ApiRequestLogs;
    }

    /// <summary>
    /// 设置当前异步上下文的 scope 覆盖。在 using 块结束时自动还原。
    /// 用法：using (RegistryAssetStorage.ScopeAs("generated")) { ... 多次 SaveAsync ... }
    /// 也支持简单的一次性标记：RegistryAssetStorage.OverrideNextScope("generated");
    /// </summary>
    public static IDisposable ScopeAs(string scope)
    {
        _scopeOverride.Value = scope;
        return new ScopeRestorer();
    }

    /// <summary>
    /// 一次性标记：下一次 SaveAsync 使用后自动清除。
    /// </summary>
    public static void OverrideNextScope(string scope)
    {
        _scopeOverride.Value = $"once:{scope}";
    }

    private sealed class ScopeRestorer : IDisposable
    {
        public void Dispose() => _scopeOverride.Value = null;
    }

    public Task RecordFilmWriteAsync(FilmWrite write, int size) =>
        LogRegistryAsync("write", write.Key, write.Headers["x-cos-meta-sha256"], null, "web-hosting",
            write.Reference.StartsWith(FilmPosters.Prefix, StringComparison.Ordinal) ? "film-covers" : "video",
            write.Headers["content-type"], size);

    public async Task<StoredAsset> SaveFilmExportAsync(Stream file, string sha256, string fileName, CancellationToken ct)
    {
        var result = await _inner.SaveFilmExportAsync(file, sha256, fileName, ct);
        await LogRegistryAsync("write", null, result.Sha256, result.Url, "web-hosting", "video", result.Mime, result.SizeBytes);
        return result;
    }

    public async Task<StoredAsset> SaveAsync(byte[] bytes, string mime, CancellationToken ct, string? domain = null, string? type = null, string? fileName = null, string? extensionHint = null)
    {
        var result = await _inner.SaveAsync(bytes, mime, ct, domain, type, fileName, extensionHint);
        await LogRegistryAsync("write", null, result.Sha256, result.Url, domain, type, mime, result.SizeBytes);
        return result;
    }

    public string? TryBuildContentAddressedKey(
        byte[] bytes,
        string mime,
        string? domain = null,
        string? type = null,
        string? fileName = null,
        string? extensionHint = null) =>
        _inner.TryBuildContentAddressedKey(bytes, mime, domain, type, fileName, extensionHint);

    public async Task<(byte[] bytes, string mime)?> TryReadByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
    {
        return await _inner.TryReadByShaAsync(sha256, ct, domain, type);
    }

    public Task<AssetReadHandle?> TryOpenReadByShaAsync(
        string sha256,
        CancellationToken ct,
        string? domain = null,
        string? type = null)
    {
        return _inner.TryOpenReadByShaAsync(sha256, ct, domain, type);
    }

    public async Task DeleteByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
    {
        await _inner.DeleteByShaAsync(sha256, ct, domain, type);
        await LogRegistryAsync("delete", null, sha256, null, domain, type, null, 0);
    }

    public string? TryBuildUrlBySha(string sha256, string mime, string? domain = null, string? type = null)
    {
        return _inner.TryBuildUrlBySha(sha256, mime, domain, type);
    }

    public Task<AssetReadHandle?> TryOpenReadByKeyAsync(string key, CancellationToken ct)
        => _inner.TryOpenReadByKeyAsync(key, ct);

    public async Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct)
    {
        return await _inner.TryDownloadBytesAsync(key, ct);
    }

    public async Task<bool> ExistsAsync(string key, CancellationToken ct)
    {
        return await _inner.ExistsAsync(key, ct);
    }

    public async Task UploadToKeyAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
    {
        await _inner.UploadToKeyAsync(key, bytes, contentType, ct, cacheControl);
        if (IsIntegrationTestKey(key)) return;
        var url = _inner.BuildUrlForKey(key);
        await LogRegistryAsync("write", key, null, url, InferDomainFromKey(key), InferTypeFromKey(key), contentType, bytes.Length);
    }

    public async Task UploadStreamToKeyAsync(string key, Stream source, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        await _inner.UploadStreamToKeyAsync(key, source, length, contentType, ct, cacheControl);
        if (IsIntegrationTestKey(key)) return;
        await LogRegistryAsync("write", key, null, _inner.BuildUrlForKey(key),
            InferDomainFromKey(key), InferTypeFromKey(key), contentType, length);
    }

    public async Task<long> CopyVideoToKeyAsync(string sourceKey, string destinationKey, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        var copied = await _inner.CopyVideoToKeyAsync(sourceKey, destinationKey, length, contentType, ct, cacheControl);
        if (!IsIntegrationTestKey(destinationKey))
            await LogRegistryAsync("write", destinationKey, null, _inner.BuildUrlForKey(destinationKey),
                InferDomainFromKey(destinationKey), InferTypeFromKey(destinationKey), contentType, copied);
        return copied;
    }

    public string BuildUrlForKey(string key)
    {
        return _inner.BuildUrlForKey(key);
    }

    /// <summary>
    /// 必须显式转发给内层。
    ///
    /// 接口上那个默认实现会退回到本类的 <see cref="BuildUrlForKey"/>，而它只是把 key 原样
    /// 递给内层——**本站前缀就在这一步丢了**，跨站搬来的地址又会落在错误的对象路径上。
    /// 包装器不转发新方法是最典型的「建了一半」：编译过、测试过，只在真实跨站时才现形。
    /// </summary>
    public string BuildUrlForLogicalKey(string logicalKey)
    {
        return _inner.BuildUrlForLogicalKey(logicalKey);
    }

    public async Task DeleteByKeyAsync(string key, CancellationToken ct)
    {
        await _inner.DeleteByKeyAsync(key, ct);
        if (IsIntegrationTestKey(key)) return;
        await LogRegistryAsync("delete", key, null, null, InferDomainFromKey(key), InferTypeFromKey(key), null, 0);
    }

    public string BuildSiteKey(string siteId, string filePath)
    {
        return _inner.BuildSiteKey(siteId, filePath);
    }

    public string BuildScopedKey(string logicalRelativePath)
    {
        return _inner.BuildScopedKey(logicalRelativePath);
    }

    internal static bool IsIntegrationTestKey(string? key)
    {
        var normalized = (key ?? string.Empty)
            .Trim()
            .Replace('\\', '/')
            .TrimStart('/');
        return normalized.StartsWith("_it/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/_it/", StringComparison.OrdinalIgnoreCase);
    }

    // ========================== Registry ==========================

    private async Task LogRegistryAsync(string operation, string? key, string? sha256, string? url, string? domain, string? type, string? mime, long sizeBytes)
    {
        try
        {
            var scope = ConsumeOverrideOrInfer(domain, type, key);
            var entry = new AssetRegistryEntry
            {
                Operation = operation,
                Provider = _providerName,
                Key = key ?? string.Empty,
                Sha256 = sha256,
                Url = url ?? string.Empty,
                Domain = domain,
                Type = type,
                Mime = mime,
                SizeBytes = sizeBytes,
                Scope = scope,
            };
            await _registry.InsertOneAsync(entry, cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            // registry 登记失败不应影响主流程
            _logger.LogWarning(ex, "AssetRegistry log failed. op={Op} key={Key} sha={Sha}", operation, key, sha256);
        }
    }

    private static string ConsumeOverrideOrInfer(string? domain, string? type, string? key)
    {
        // 1. 显式覆盖
        var over = _scopeOverride.Value;
        if (!string.IsNullOrWhiteSpace(over))
        {
            if (over.StartsWith("once:", StringComparison.Ordinal))
            {
                // 一次性：用后清除
                _scopeOverride.Value = null;
                return over["once:".Length..];
            }
            // 持久性（ScopeAs）：不清除，由 Dispose 还原
            return over;
        }

        // 2. 自动推断
        var d = (domain ?? string.Empty).ToLowerInvariant();
        var t = (type ?? string.Empty).ToLowerInvariant();
        var k = (key ?? string.Empty).ToLowerInvariant();

        // log scope
        if (d == "logs" || t == "log") return "log";

        // system scope
        if (k.Contains("icon/desktop/") || k.Contains("icon/backups/head/")) return "system";

        // 默认 user（最安全的分类——宁可把 generated 误分为 user，也不把 user 误分为 system）
        return "user";
    }

    private static string? InferDomainFromKey(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        var parts = key.Trim('/').Split('/');
        // key 格式: {prefix?}/{domain}/{type}/{sha}.{ext} 或 {domain}/{type}/{sha}.{ext}
        // 或 web-hosting/sites/{siteId}/...  或 icon/desktop/...
        if (parts.Length >= 3)
        {
            var candidate = parts.Length >= 4 ? parts[^3] : parts[0];
            return candidate;
        }
        return null;
    }

    private static string? InferTypeFromKey(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        var parts = key.Trim('/').Split('/');
        if (parts.Length >= 3)
        {
            var candidate = parts.Length >= 4 ? parts[^2] : parts[1];
            return candidate;
        }
        return null;
    }
}
