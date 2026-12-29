using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api.MarketplaceSkills;

/// <summary>
/// 预览与阅读问答读取同一个已发布版本。跨站同步来的公开包不一定在本站的存储桶里。
/// 调用者只能提供经过可见性检查的市场记录，不能传入下载地址、文件内容或本地路径。
/// </summary>
internal static class MarketplaceSkillArchive
{
    public const int MaxBytes = 20 * 1024 * 1024;

    public static async Task<byte[]> ReadAsync(
        MarketplaceSkill item, IAssetStorage storage, IHttpClientFactory clients, CancellationToken ct)
    {
        var key = item.ZipKey;
        if (!item.IsPublic || item.ZipSizeBytes is < 0 or > MaxBytes || string.IsNullOrEmpty(key)
            || !key.StartsWith($"marketplace-skills/{item.Id}/", StringComparison.Ordinal)
            || key.Contains('\\') || key.Split('/').Any(part => part is "" or "." or ".."))
            throw new InvalidDataException("Invalid marketplace archive");

        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(TimeSpan.FromSeconds(20));
        byte[]? bytes;
        if (Uri.TryCreate(item.ZipUrl, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps)
        {
            // ZipUrl 是服务端发布时写入的对象地址，不能使用作者可编辑的 PreviewUrl。
            // SafeOutbound 在建立连接时排除内网地址，禁止跟随重定向。缓冲上限也覆盖分块响应。
            if (!uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0
                || !uri.AbsolutePath.EndsWith("/" + key, StringComparison.Ordinal))
                throw new InvalidDataException("Mismatched marketplace archive");
            using var client = clients.CreateClient("SafeOutbound");
            client.MaxResponseContentBufferSize = MaxBytes;
            using var response = await client.GetAsync(uri, budget.Token);
            response.EnsureSuccessStatusCode();
            bytes = await response.Content.ReadAsByteArrayAsync(budget.Token);
        }
        else
        {
            // 本地存储只有本站相对路径，直接使用受限 key，不自请求 HTTP。
            bytes = await storage.TryDownloadBytesAsync(key, budget.Token);
        }
        if (bytes is not { Length: > 0 and <= MaxBytes } || (item.ZipSizeBytes > 0 && item.ZipSizeBytes != bytes.Length))
            throw new InvalidDataException("Unexpected marketplace archive size");
        return bytes;
    }
}
