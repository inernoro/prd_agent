using System.Diagnostics;
using System.Net;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api.MarketplaceSkills;

/// <summary>只接受服务端发布记录。先检查可见性和对象归属，命中缓存也不跳过。</summary>
internal static class MarketplaceSkillArchive
{
    public const int MaxBytes = 20 * 1024 * 1024;

    public static Uri? Validate(MarketplaceSkill item)
    {
        var key = item.ZipKey;
        if (!item.IsPublic || item.ZipSizeBytes is < 0 or > MaxBytes || string.IsNullOrEmpty(key)
            || !key.StartsWith($"marketplace-skills/{item.Id}/", StringComparison.Ordinal)
            || key.Contains('\\') || key.Any(char.IsControl) || key.Split('/').Any(part => part is "" or "." or ".."))
            throw new InvalidDataException("Invalid marketplace archive");

        // 只有站内相对路径可以直接按 key 取对象。公开地址必须与发布记录匹配，不能使用 PreviewUrl。
        if (string.IsNullOrEmpty(item.ZipUrl) || item.ZipUrl.StartsWith('/') && !item.ZipUrl.StartsWith("//", StringComparison.Ordinal))
            return null;
        if (!Uri.TryCreate(item.ZipUrl, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps
            || !uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0
            || !Uri.UnescapeDataString(uri.AbsolutePath).EndsWith("/" + key, StringComparison.Ordinal))
            throw new InvalidDataException("Mismatched marketplace archive");
        return uri;
    }

    public static byte[] CheckLength(MarketplaceSkill item, byte[]? bytes)
    {
        if (bytes is not { Length: > 0 and <= MaxBytes } || (item.ZipSizeBytes > 0 && item.ZipSizeBytes != bytes.Length))
            throw new InvalidDataException("Unexpected marketplace archive size");
        return bytes;
    }

    public static async Task<byte[]> ReadAsync(
        MarketplaceSkill item, IAssetStorage storage, IHttpClientFactory clients, CancellationToken ct,
        ILogger? logger = null)
    {
        var uri = Validate(item);
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(TimeSpan.FromSeconds(20));
        var clock = Stopwatch.StartNew();
        var phase = "storage";
        int? status = null;
        long? headersMs = null;
        try
        {
            // 只有对象存储生成的地址与本次发布一致时才走本桶。同步自别站的技能不能拿本站同名对象代替。
            if (uri == null || item.ZipUrl == storage.BuildUrlForKey(item.ZipKey))
                return CheckLength(item, await storage.TryDownloadBytesAsync(item.ZipKey, budget.Token));

            phase = "headers";
            using var client = clients.CreateClient("SafeOutbound");
            using var response = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, budget.Token);
            status = (int)response.StatusCode;
            headersMs = clock.ElapsedMilliseconds;
            logger?.LogInformation("技能包响应 skill={SkillId} host={Host} status={Status} headersMs={HeadersMs} bytes={Bytes} type={Type}",
                item.Id, uri.Host, status, headersMs, response.Content.Headers.ContentLength, response.Content.Headers.ContentType?.MediaType);
            response.EnsureSuccessStatusCode();
            if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentLength is > MaxBytes)
                throw new InvalidDataException("Unexpected marketplace archive response");

            phase = "body";
            // 分块响应也有相同上限，不依据不可信 Content-Length 预分配。
            await using var stream = await response.Content.ReadAsStreamAsync(budget.Token);
            using var output = new MemoryStream();
            var buffer = new byte[32 * 1024];
            int count;
            while ((count = await stream.ReadAsync(buffer, budget.Token)) > 0)
            {
                if (output.Length + count > MaxBytes)
                    throw new InvalidDataException("Marketplace archive exceeds limit");
                output.Write(buffer, 0, count);
            }
            phase = "size";
            return CheckLength(item, output.ToArray());
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            logger?.LogWarning("技能包读取中断 skill={SkillId} host={Host} phase={Phase} status={Status} headersMs={HeadersMs} elapsedMs={Elapsed} reason={Reason}",
                item.Id, uri?.Host, phase, status, headersMs, clock.ElapsedMilliseconds, ex.GetBaseException().GetType().Name);
            throw;
        }
    }
}
