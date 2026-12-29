using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

/// <summary>复用部署已有的对象存储、密钥环和工作区元数据路径。缓存只保留已读回的密文。</summary>
public sealed class ProjectDraftStorage(IAssetStorage storage, IAssetStorageRuntimeInfo runtime,
    IDataProtectionProvider protection, ILogger<ProjectDraftStorage> logger) : IDisposable
{
    private const string Mime = "application/json";
    private const string FileName = "project-draft.json";
    private const int MaxStoredBytes = 12 * 1024 * 1024;
    private readonly MemoryCache _verified = new(new MemoryCacheOptions { SizeLimit = 8 * 1024 * 1024 });

    internal bool Available => runtime.ProviderName is "tencentCos" or "cloudflareR2";
    private IDataProtector Protector(string epoch, string revision) =>
        protection.CreateProtector("map.project-draft.v1", epoch, revision);

    private static string Fingerprint(byte[] data) => Convert.ToHexString(SHA256.HashData(data));
    private string? Key(byte[] data) => storage.TryBuildContentAddressedKey(data, Mime,
        AppDomainPaths.DomainWebHosting, AppDomainPaths.TypeMeta, FileName, ".json");

    private bool OwnsKey(ProjectDraftCheckpoint pointer)
    {
        if (!Available || pointer.Provider != runtime.ProviderName || pointer.Deployment != DeploymentScope.CurrentDurable)
            return false;
        // 从本实例的存储适配器获取真实前缀。不能用别的桶、部署或路径下的对象来恢复或清理。
        var sample = Key([0]);
        var offset = sample?.LastIndexOf("web-hosting/meta/", StringComparison.Ordinal) ?? -1;
        return offset >= 0 && pointer.Key.StartsWith(sample![..offset], StringComparison.Ordinal)
            && AssetStorageDeletePolicy.IsContentAddressedDesignWorkspaceMetadataKey(pointer.Key, sample[..offset]);
    }

    internal async Task<ProjectDraftCheckpoint> StoreAsync(string epoch, string revision, DateTime? turnStartedAt,
        byte[] data, CancellationToken ct)
    {
        if (!Available) throw new InvalidOperationException("未配置远程对象存储");
        var encrypted = JsonSerializer.SerializeToUtf8Bytes(Protector(epoch, revision).Protect(data));
        if (encrypted.Length > MaxStoredBytes || Key(encrypted) is not { Length: > 0 } key)
            throw new InvalidDataException("未能生成草稿存储标识");
        var asset = await storage.SaveAsync(encrypted, Mime, ct,
            AppDomainPaths.DomainWebHosting, AppDomainPaths.TypeMeta, FileName, ".json");
        if (asset.Key != key) throw new InvalidDataException("草稿写入位置不一致");
        var pointer = new ProjectDraftCheckpoint(key, runtime.ProviderName, epoch, revision,
            Fingerprint(encrypted), encrypted.Length, DateTime.UtcNow, DeploymentScope.CurrentDurable, turnStartedAt);
        try
        {
            // 在更新会话指针前实际取回文件。上传成功、读回失败时仍使用上一份已验证记录。
            var confirmed = await ReadAsync(pointer, bypassCache: true, ct);
            if (!data.AsSpan().SequenceEqual(confirmed)) throw new InvalidDataException("草稿读回不一致");
            return pointer;
        }
        catch
        {
            if (asset.CreatedNew == true) await ReleaseAsync(pointer);
            throw;
        }
    }

    // 打开对话只附带小型热副本。未命中时不在会话请求中拉取对象，也不延长原有缓存寿命。
    internal byte[]? TryReadOpeningCopy(ProjectDraftCheckpoint pointer)
    {
        if (pointer.Bytes is <= 0 or > 256 * 1024 || !OwnsKey(pointer)
            || !_verified.TryGetValue(pointer.Key, out byte[]? data) || data == null) return null;
        return Decode(pointer, data);
    }

    internal async Task<byte[]> ReadAsync(ProjectDraftCheckpoint pointer, bool bypassCache, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!OwnsKey(pointer) || pointer.Bytes is <= 0 or > MaxStoredBytes)
            throw new InvalidDataException("草稿存储不可用");
        byte[]? data = null;
        if (bypassCache) _verified.Remove(pointer.Key);
        else _verified.TryGetValue(pointer.Key, out data);
        var hit = data != null;
        data ??= await storage.TryDownloadBytesAsync(pointer.Key, ct);
        if (data == null) throw new InvalidDataException("草稿内容不完整");
        var plain = Decode(pointer, data);
        if (!hit) _verified.Set(pointer.Key, data, new MemoryCacheEntryOptions
            { Size = data.Length, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(3) });
        return plain;
    }

    private byte[] Decode(ProjectDraftCheckpoint pointer, byte[] data)
    {
        if (data.Length != pointer.Bytes || Fingerprint(data) != pointer.ContentHash || Key(data) != pointer.Key)
            throw new InvalidDataException("草稿内容不完整");
        return Protector(pointer.Epoch, pointer.Revision).Unprotect(
            JsonSerializer.Deserialize<byte[]>(data) ?? throw new InvalidDataException("无效草稿"));
    }

    internal async Task ReleaseAsync(ProjectDraftCheckpoint pointer)
    {
        _verified.Remove(pointer.Key);
        try
        {
            if (!OwnsKey(pointer)) return;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            await storage.DeleteByKeyAsync(pointer.Key, timeout.Token);
        }
        catch (Exception ex)
        {
            logger.LogWarning("清理旧项目草稿失败 revision={Revision} error={Error}", pointer.Revision, ex.GetType().Name);
        }
    }

    public void Dispose() => _verified.Dispose();
}
