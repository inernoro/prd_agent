using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using COSXML.Model.Object;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

public enum FilmPart { Scenes, Aac, Opus }

public interface IDirectFilmStorage
{
    Task SavePartAsync(string version, FilmPart part, byte[] data, CancellationToken ct);
    string SignPart(string version, FilmPart part);
    string SignExport(string savedKey, string title);
}

// 签名入口只接受服务端生成的播放版本或本桶导出键。URL 不落库，不经日志返回。
public sealed partial class TencentCosStorage : IDirectFilmStorage
{
    public IDirectFilmStorage DirectFilms => this;
    private readonly Func<string, string, string> _filmSigningKey;

    private string PartKey(string version, FilmPart part)
    {
        if (!Regex.IsMatch(version, @"\A[a-f0-9]{64}\z")) throw new ArgumentException("影片版本无效");
        var name = part switch { FilmPart.Scenes => "scenes.json", FilmPart.Aac => "narration.m4a",
            FilmPart.Opus => "narration.webm", _ => throw new ArgumentOutOfRangeException(nameof(part)) };
        return $"{_prefix}/web-hosting/film-playback/{version}/{name}".TrimStart('/');
    }

    public async Task SavePartAsync(string version, FilmPart part, byte[] data, CancellationToken ct)
    {
        var request = new PutObjectRequest(_bucket, PartKey(version, part), data);
        request.SetCosACL("private");
        request.SetRequestHeader("Cache-Control", "private, no-store");
        request.SetRequestHeader("Content-Type", part switch
        {
            FilmPart.Aac => "audio/mp4", FilmPart.Opus => "audio/webm", _ => "application/json"
        });
        await Task.Run(() => _cos.PutObject(request), ct);
    }

    public string SignPart(string version, FilmPart part) => SignFilmRead(PartKey(version, part), null);
    public string SignExport(string savedKey, string title)
    {
        var dir = $"{_prefix}/web-hosting/video/".TrimStart('/');
        if (!savedKey.StartsWith(dir, StringComparison.Ordinal)
            || !Regex.IsMatch(savedKey[dir.Length..], @"\A[a-z2-7]{26}\.mp4\z"))
            throw new ArgumentException("导出文件与存储空间不匹配");
        var name = new string(title.Where(c => !char.IsControl(c) && !char.IsSurrogate(c)
            && !"/\\:*?\"<>|".Contains(c)).Take(64).ToArray()).Trim().Trim('.');
        return SignFilmRead(savedKey, (name.Length == 0 ? "视频" : name) + ".mp4");
    }

    // COS GET 规范签名。只签固定 Host 和经过校验的对象路径，下载文件名及缓存策略也在签名内。
    // SDK 5.4.51 GenerateSignURL 在当前运行环境会返回 SignatureDoesNotMatch。
    private string FilmHost(string key)
    {
        ThrowIfDisposed();
        var host = $"{_bucket}.cos.{_region}.myqcloud.com".ToLowerInvariant();
        if (!Regex.IsMatch(host, @"\A[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com\z")
            || !Regex.IsMatch(key, @"\A[a-zA-Z0-9._/-]+\z") || key.Split('/').Any(s => s is "" or "." or ".."))
            throw new InvalidOperationException("影片存储配置不正确");
        return host;
    }

    public bool SupportsPrivateHostedVideoPreview => true;

    public Uri? SignHostedPreviewVideo(string key, DateTime sessionExpiresAt) =>
        HostedPreviewVideo.Expiry(key, _prefix, sessionExpiresAt) is { } expires
            ? new Uri(SignFilmRead(key, null, expires))
            : null;

    private string SignFilmRead(string key, string? filename, DateTime? expiresAt = null)
    {
        var host = FilmHost(key);
        var names = "response-cache-control";
        var query = names + "=" + Uri.EscapeDataString("private, no-store");
        if (filename != null)
        {
            names += ";response-content-disposition";
            var disposition = "attachment; filename=\"film.mp4\"; filename*=UTF-8''" + Uri.EscapeDataString(filename);
            query += "&response-content-disposition=" + Uri.EscapeDataString(disposition);
        }

        return SignFilmRequest(host, key, "get", names, query, "host", "host=" + host, expiresAt);
    }

    private string SignFilmRequest(string host, string key, string method, string names, string query,
        string headerNames, string headers, DateTime? expiresAt = null)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var end = expiresAt is { } expiry ? new DateTimeOffset(expiry).ToUnixTimeSeconds() : now + 300;
        var time = FormattableString.Invariant($"{now - 30};{end}");
        var canonical = $"{method}\n/{key}\n{query}\n{headers}\n";
        var digest = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        var signature = _filmSigningKey(time, digest);
        return $"https://{host}/{key}?q-sign-algorithm=sha1&q-ak={_filmAccessId}&q-sign-time={time}&q-key-time={time}"
            + $"&q-header-list={Uri.EscapeDataString(headerNames)}&q-url-param-list={Uri.EscapeDataString(names)}&q-signature={signature}"
            + (query.Length == 0 ? "" : "&" + query);
    }

    private readonly string _filmAccessId;
    private static string Mac(string key, string input) =>
        Convert.ToHexString(HMACSHA1.HashData(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(input))).ToLowerInvariant();
}
