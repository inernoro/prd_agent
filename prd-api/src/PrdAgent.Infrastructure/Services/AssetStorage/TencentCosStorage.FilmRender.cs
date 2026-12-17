using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Text.Json.Serialization;
using COSXML.Model.Object;
using Microsoft.Extensions.Logging;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

public enum FilmOutput { Probe, Cover, Video }

// 发给渲染器的只有一次写入所需的地址和签名头。对象名始终由 MAP 生成。
public sealed record FilmWrite(string Url, IReadOnlyDictionary<string, string> Headers,
    [property: JsonIgnore] string Key, [property: JsonIgnore] string Reference)
{
    public override string ToString() => "FilmWrite";
}

public interface IFilmRenderStorage : IDirectFilmStorage
{
    FilmWrite GrantWrite(FilmOutput output, string? siteId, int size, string sha256, string md5);
    string SignProbe(FilmWrite probe);
    Task RemoveProbeAsync(FilmWrite probe, CancellationToken ct);
    Task VerifyWriteAsync(FilmWrite write, CancellationToken ct);
    string SignCover(string siteId, string reference);
}

public static class FilmPosters
{
    public const string Prefix = "map-cover:";
    public static string? Resolve(this IDirectFilmStorage? storage, string? siteId, string? value)
    {
        if (value?.StartsWith(Prefix, StringComparison.Ordinal) != true) return value;
        return storage is IFilmRenderStorage cos && Guid.TryParseExact(siteId, "N", out _)
            && Guid.TryParseExact(value[Prefix.Length..], "N", out _) ? cos.SignCover(siteId, value) : null;
    }
}

public sealed partial class TencentCosStorage : IFilmRenderStorage
{
    private string CoverKey(string? siteId, string reference)
    {
        if (!Guid.TryParseExact(siteId, "N", out _) || !reference.StartsWith(FilmPosters.Prefix, StringComparison.Ordinal)
            || !Guid.TryParseExact(reference[FilmPosters.Prefix.Length..], "N", out var id))
            throw new ArgumentException("封面引用无效");
        return $"{_prefix}/web-hosting/film-covers/{siteId}/{id:N}.webp".TrimStart('/');
    }

    public string SignCover(string siteId, string reference) => SignFilmRead(CoverKey(siteId, reference), null);

    public FilmWrite GrantWrite(FilmOutput output, string? siteId, int size, string sha256, string md5)
    {
        ThrowIfDisposed();
        var type = output switch
        {
            FilmOutput.Probe when size == 32 => "application/octet-stream",
            FilmOutput.Cover when size is >= 24 and <= 96 * 1024 => "image/webp",
            FilmOutput.Video when size is >= 32 and <= 384 * 1024 * 1024 => "video/mp4",
            _ => throw new InvalidDataException("渲染结果大小不符"),
        };
        if (!Regex.IsMatch(sha256, @"\A[a-f0-9]{64}\z") || !Regex.IsMatch(md5, @"\A[a-f0-9]{32}\z"))
            throw new InvalidDataException("渲染结果摘要无效");

        var id = Guid.NewGuid().ToString("N");
        var reference = FilmPosters.Prefix + id;
        var key = output switch
        {
            FilmOutput.Cover => CoverKey(siteId, reference),
            FilmOutput.Probe => ProbePrefix + id,
            // 独立随机键避免重试、权限或过期租约覆盖已发布影片。保持已有下载键格式。
            _ => $"{_prefix}/web-hosting/video/{Base32LowerNoPadding(Convert.FromHexString(id))}.mp4".TrimStart('/'),
        };
        var host = FilmHost(key);
        var headers = new SortedDictionary<string, string>(StringComparer.Ordinal)
        {
            ["content-length"] = size.ToString(CultureInfo.InvariantCulture),
            ["content-md5"] = Convert.ToBase64String(Convert.FromHexString(md5)),
            ["content-type"] = type,
            ["host"] = host,
            ["x-cos-acl"] = "private",
            ["x-cos-forbid-overwrite"] = "true",
            ["x-cos-meta-sha256"] = sha256,
        };
        var canonical = string.Join("&", headers.Select(h => h.Key + "=" + Uri.EscapeDataString(h.Value)));
        var names = string.Join(";", headers.Keys);
        var url = SignFilmRequest(host, key, "put", "", "", names, canonical);
        headers.Remove("host"); // HTTP 客户端从已签名 URL 生成，不能改写。
        return new FilmWrite(url, headers, key, output == FilmOutput.Cover ? reference : key);
    }

    private string ProbePrefix => $"{_prefix}/web-hosting/film-probes/".TrimStart('/');
    private string ProbeKey(FilmWrite grant)
    {
        if (!grant.Key.StartsWith(ProbePrefix, StringComparison.Ordinal)
            || !Guid.TryParseExact(grant.Key[ProbePrefix.Length..], "N", out _))
            throw new ArgumentException("仅允许操作本次检查对象");
        return grant.Key;
    }

    public string SignProbe(FilmWrite probe) => SignFilmRead(ProbeKey(probe), null);

    public async Task RemoveProbeAsync(FilmWrite probe, CancellationToken ct)
    {
        var request = new DeleteObjectRequest(_bucket, ProbeKey(probe));
        var result = await Task.Run(() => _cos.DeleteObject(request), ct);
        if (result.httpCode is not (>= 200 and < 300) and not 404) throw new IOException("渲染自检清理失败");
    }

    public async Task VerifyWriteAsync(FilmWrite write, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var result = await Task.Run(() => _cos.HeadObject(new HeadObjectRequest(_bucket, write.Key)), ct);
        ct.ThrowIfCancellationRequested();
        var headers = result.responseHeaders;
        string? Header(string name) => headers?.FirstOrDefault(h =>
            string.Equals(h.Key, name, StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
        var matches = VerifyMetadata(write, result.httpCode, Header("Content-Length"), Header("Content-Type"),
            Header("ETag"), Header("x-cos-meta-sha256"));
        _logger.LogInformation("影片对象核验 sha={Sha} status={Status} request={Request} matched={Matched}",
            write.Headers["x-cos-meta-sha256"][..12], result.httpCode, Header("x-cos-request-id"), matches);
        if (!matches) throw new InvalidDataException("对象存储返回的文件信息与渲染结果不一致");
    }

    internal static bool VerifyMetadata(FilmWrite write, int status, string? length, string? type, string? etag, string? sha256)
        => status == 200 && length == write.Headers["content-length"] && type == write.Headers["content-type"]
            && sha256 == write.Headers["x-cos-meta-sha256"]
            && string.Equals(etag?.Trim('"'), Convert.ToHexString(Convert.FromBase64String(write.Headers["content-md5"])),
                StringComparison.OrdinalIgnoreCase);
}
