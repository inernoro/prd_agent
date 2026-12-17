using System.Globalization;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using COSXML.CosException;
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

// 仅供核验和审计，禁止将响应头集合、对象键或 SDK 异常写入任务。
public sealed record FilmHead(string Outcome, int? Status = null, string? RequestId = null,
    string? Code = null, string? Reason = null, int? Bytes = null, string? Type = null)
{
    public bool Verified => Status == 200 && Outcome == "verified";
}

public interface IFilmRenderStorage : IDirectFilmStorage
{
    FilmWrite GrantWrite(FilmOutput output, string? siteId, int size, string sha256, string md5);
    string SignProbe(FilmWrite probe);
    Task RemoveProbeAsync(FilmWrite probe, CancellationToken ct);
    Task<FilmHead> InspectWriteAsync(FilmWrite write, CancellationToken ct);
    string SignCover(string siteId, string reference);
    Task<string> CopyCoverAsync(string fromSite, string siteId, string reference, CancellationToken ct);
}

public static class FilmPosters
{
    public const string Prefix = "map-cover:";
    public static async Task<string?> CopyAsync(this IAssetStorage storage, string source, string destination, string? value, CancellationToken ct)
    {
        if (value?.StartsWith(Prefix, StringComparison.Ordinal) != true) return value;
        if (storage.DirectFilms is not IFilmRenderStorage cos) throw new IOException("封面存储暂不可用");
        return await cos.CopyCoverAsync(source, destination, value, ct);
    }

    public static string? Resolve(this IDirectFilmStorage? storage, string? siteId, string? value)
    {
        if (value?.StartsWith(Prefix, StringComparison.Ordinal) != true) return value;
        return storage is IFilmRenderStorage cos && Guid.TryParseExact(siteId, "N", out _)
            && Guid.TryParseExact(value[Prefix.Length..], "N", out _) ? cos.SignCover(siteId, value) : null;
    }
}

// 影片读写记录随任务保存。复制和配对并不属于某次创作，使用现有出站请求日志。
public static class FilmStorageAudit
{
    public static FilmStorageReceipt ReadReceipt(JsonElement row, string trace, string version)
    {
        // 服务端再次限定格式，不落原始请求、签名、对象地址和文件内容。
        string? Safe(string name, string pattern)
        {
            if (!row.TryGetProperty(name, out var field) || field.ValueKind != JsonValueKind.String) return null;
            var text = field.GetString()!;
            return text.Length <= 160 && Regex.IsMatch(text, @"\A" + pattern + @"\z") ? text : null;
        }
        int? Number(string name, int min, int max) => row.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number
            && v.TryGetInt32(out var value) && value >= min && value <= max ? value : null;
        var reason = Safe("reason", @"[\p{L}\d ,.!'-]+");
        if (reason != null && Regex.IsMatch(reason, @"(?i)credential|secret|token|[a-z0-9]{24}")) reason = null;
        var resource = Safe("resource", "(?:frames|audio|poster|mp4|cover|probe|copy)") ?? throw new InvalidDataException();
        return new(trace, version, DateTime.UtcNow, resource, resource is "mp4" or "cover" ? "PUT" : "GET",
            Number("status", 100, 599), Safe("requestId", "[-a-zA-Z0-9_+/]{1,100}={0,2}"), Safe("code", "[a-zA-Z][a-zA-Z0-9._-]{0,63}"),
            reason, Number("bytes", 0, int.MaxValue), Safe("type", @"[a-z0-9.+-]+/[a-z0-9.+-]+"),
            Number("elapsed", 0, 3600000) ?? 0, Safe("outcome", "[a-z_]{1,24}") ?? "invalid");
    }

    public static async Task SaveAsync(IMongoCollection<ApiRequestLog> logs, FilmStorageReceipt receipt, ILogger logger,
        string? source = null, string? destination = null)
    {
        var ok = receipt.Outcome is "complete" or "verified";
        var id = Guid.NewGuid().ToString("N");
        var log = new ApiRequestLog
        {
            Id = id, RequestId = receipt.Trace, AppName = "quick-creation", AppId = "quick-creation",
            ClientType = "server", Direction = "outbound", UserId = "system", Method = receipt.Method,
            Path = "/film/" + receipt.Resource, TargetHost = "tencent-cos", ApiSummary = "film." + receipt.Resource,
            StartedAt = receipt.At.AddMilliseconds(-receipt.ElapsedMs), EndedAt = receipt.At, DurationMs = receipt.ElapsedMs,
            StatusCode = receipt.Status ?? 0, Status = ok ? "completed" : receipt.Outcome == "timeout" ? "timeout" : "failed",
            ErrorCode = ok ? null : receipt.Code ?? receipt.Outcome, ResponseContentType = receipt.Type,
            ResponseBody = JsonSerializer.Serialize(new
            {
                provider = "tencent-cos", source, destination, receipt, received = receipt.Status.HasValue,
                instance = Environment.MachineName, build = typeof(FilmStorageAudit).Assembly.GetName().Version?.ToString(),
                bodyOmitted = "metadata only", evidenceLimit = 160, recovery = ok ? "proceed" : "reject",
            }),
        };
        await TryRecordAsync(receipt, logger, token => logs.InsertOneAsync(log, cancellationToken: token));
    }

    // COS 已经返回结果，记录失败必须告警，但不能让调用方重复执行文件操作。
    public static async Task TryRecordAsync(FilmStorageReceipt receipt, ILogger logger, Func<CancellationToken, Task> persist)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try
        {
            await persist(deadline.Token).WaitAsync(deadline.Token);
        }
        catch (Exception e)
        {
            logger.LogError("影片存储审计写入失败 trace={Trace} method={Method} resource={Resource} outcome={Outcome} status={Status} request={Request} failure={Type}",
                receipt.Trace, receipt.Method, receipt.Resource, receipt.Outcome, receipt.Status, receipt.RequestId, e.GetType().Name);
        }
    }
}

public sealed partial class TencentCosStorage : IFilmRenderStorage
{
    public IMongoCollection<ApiRequestLog>? FilmAudit { private get; init; }

    private async Task ControlCallAsync(string trace, Func<COSXML.Model.CosResult> send,
        CancellationToken ct, string? source = null, string? destination = null)
    {
        var logs = FilmAudit ?? throw new InvalidOperationException("缺少影片存储审计配置");
        var copy = destination != null;
        var start = System.Diagnostics.Stopwatch.StartNew();
        COSXML.Model.CosResult? result = null;
        Exception? failure = null;
        try { result = await Task.Run(send, ct); }
        catch (Exception error) { failure = error; }
        var server = failure as CosServerException;
        string? Header(string name) => result?.responseHeaders?.FirstOrDefault(h =>
            string.Equals(h.Key, name, StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
        var status = result?.httpCode ?? server?.statusCode;
        var matched = copy ? status == 200 && result is CopyObjectResult copied && !string.IsNullOrWhiteSpace(copied.copyObject?.eTag)
            : status is (>= 200 and < 300) or 404;
        var outcome = matched ? "complete" : status == 200 ? "missing_etag" : server != null || result != null ? "rejected"
            : ct.IsCancellationRequested ? "cancelled" : failure is TimeoutException or OperationCanceledException ? "timeout" : "no_response";
        var row = JsonSerializer.SerializeToElement(new
        {
            resource = copy ? "copy" : "probe", status, outcome, elapsed = (int)start.ElapsedMilliseconds,
            requestId = server?.requestId ?? Header("x-cos-request-id"), type = Header("Content-Type")?.Split(';')[0],
            code = server?.errorCode ?? failure?.GetType().Name, reason = server?.errorMessage ?? server?.statusMessage ?? result?.httpMessage,
            bytes = int.TryParse(Header("Content-Length"), out var size) ? (int?)size : null,
        });
        var receipt = FilmStorageAudit.ReadReceipt(row, trace, "control") with { Method = copy ? "PUT" : "DELETE" };
        await FilmStorageAudit.SaveAsync(logs, receipt, _logger, source, destination);
        ct.ThrowIfCancellationRequested();
        if (!matched) throw new IOException(copy ? "封面复制未成功" : "渲染自检清理失败");
    }

    private string CoverKey(string? siteId, string reference)
    {
        if (!Guid.TryParseExact(siteId, "N", out _) || !reference.StartsWith(FilmPosters.Prefix, StringComparison.Ordinal)
            || !Guid.TryParseExact(reference[FilmPosters.Prefix.Length..], "N", out var id))
            throw new ArgumentException("封面引用无效");
        return $"{_prefix}/web-hosting/film-covers/{siteId}/{id:N}.webp".TrimStart('/');
    }

    public string SignCover(string siteId, string reference) => SignFilmRead(CoverKey(siteId, reference), null);

    public async Task<string> CopyCoverAsync(string fromSite, string siteId, string reference, CancellationToken ct)
    {
        var copy = FilmPosters.Prefix + Guid.NewGuid().ToString("N");
        var source = CoverKey(fromSite, reference);
        var target = CoverKey(siteId, copy);
        var prefix = _bucket.LastIndexOf('-');
        if (prefix <= 0 || fromSite == siteId) throw new InvalidDataException("封面复制目标不正确");
        var request = new CopyObjectRequest(_bucket, target);
        request.SetCopySource(new COSXML.Model.Tag.CopySourceStruct(_bucket[(prefix+1)..], _bucket[..prefix], _region, source));
        request.SetCosACL("private");
        await ControlCallAsync(Guid.NewGuid().ToString("N"), () => _cos.CopyObject(request), ct, fromSite, siteId);
        return copy;
    }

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
        await ControlCallAsync(probe.Headers["x-cos-meta-sha256"], () => _cos.DeleteObject(request), ct);
    }

    public async Task<FilmHead> InspectWriteAsync(FilmWrite write, CancellationToken ct)
    {
        try
        {
            var result = await Task.Run(() => _cos.HeadObject(new HeadObjectRequest(_bucket, write.Key)), ct);
            var headers = result.responseHeaders;
            string? Header(string name) => headers?.FirstOrDefault(h =>
                string.Equals(h.Key, name, StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
            return InspectMetadata(write, result.httpCode, Header("x-cos-request-id"), Header("Content-Length"),
                Header("Content-Type"), Header("ETag"), Header("x-cos-meta-sha256"));
        }
        catch (CosServerException ex)
        {
            // 只携带通用错误字段，记录时还会经过与渲染器回执相同的白名单。
            return new("rejected", ex.statusCode, ex.requestId, ex.errorCode, ex.errorMessage ?? ex.statusMessage);
        }
        catch (Exception e) when (e is OperationCanceledException or TimeoutException)
        {
            return new(ct.IsCancellationRequested ? "cancelled" : "timeout");
        }
        catch (Exception e)
        {
            return new("no_response", Code: e.GetType().Name);
        }
    }

    internal static bool VerifyMetadata(FilmWrite write, int status, string? length, string? type, string? etag, string? sha256)
        => InspectMetadata(write, status, null, length, type, etag, sha256).Verified;

    internal static FilmHead InspectMetadata(FilmWrite write, int status, string? requestId,
        string? length, string? type, string? etag, string? sha256)
    {
        var failures = new List<string>();
        void Check(string field, string? actual, string expected, StringComparison comparison = StringComparison.Ordinal)
        {
            if (!string.Equals(actual, expected, comparison))
                failures.Add(field + (actual == null ? " missing" : actual.Length == 0 ? " empty" : " mismatch"));
        }
        Check("length", length, write.Headers["content-length"]);
        Check("type", type, write.Headers["content-type"]);
        Check("sha256", sha256, write.Headers["x-cos-meta-sha256"]);
        Check("etag", etag?.Trim('"'), Convert.ToHexString(Convert.FromBase64String(write.Headers["content-md5"])),
            StringComparison.OrdinalIgnoreCase);
        return new(status != 200 ? "rejected" : failures.Count == 0 ? "verified" : "mismatch",
            status, requestId, Reason: failures.Count == 0 ? null : string.Join(", ", failures),
            Bytes: int.TryParse(length, NumberStyles.None, CultureInfo.InvariantCulture, out var count) ? count : null, Type: type);
    }
}
