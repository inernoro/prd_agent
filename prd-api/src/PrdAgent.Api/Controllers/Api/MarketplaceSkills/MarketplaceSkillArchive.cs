using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Amazon.Runtime;
using COSXML.CosException;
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

    internal static byte[] CheckArchive(MarketplaceSkill skill, byte[]? bytes, ArchiveReadEvidence? trace = null)
    {
        if (bytes is not { Length: > 0 and <= MaxBytes } || (skill.ZipSizeBytes > 0 && skill.ZipSizeBytes != bytes.Length))
            throw new InvalidDataException("Unexpected marketplace archive size");
        if (trace != null) trace.Stage = "archive";
        var parts = skill.ZipKey.Split('/');
        if (parts.Length == 4 && parts[2].Length == 64 && parts[2].All(Uri.IsHexDigit)
            && !Convert.ToHexString(SHA256.HashData(bytes)).Equals(parts[2], StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Marketplace archive digest mismatch");
        using var zip = new ZipArchive(new MemoryStream(bytes, writable: false), ZipArchiveMode.Read);
        if (zip.Entries.Count == 0) throw new InvalidDataException("Empty marketplace archive");
        return bytes;
    }

    internal const int TimeoutSeconds = 20;

    public static async Task<byte[]> ReadAsync(
        MarketplaceSkill item, IAssetStorage storage, IHttpClientFactory clients, CancellationToken ct,
        string requestId, Func<ApiRequestLog, Task> persist, ILogger? logger = null)
    {
        var uri = Validate(item);
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(TimeSpan.FromSeconds(TimeoutSeconds));
        var trace = new ArchiveReadEvidence(item, requestId);
        try
        {
            byte[]? bytes;
            // 只对当前桶使用 SDK。同步自其他站点的包不能用本站同名对象替代。
            if (uri == null || item.ZipUrl == storage.BuildUrlForKey(item.ZipKey))
            {
                // COS 的同步 GetObject 已经开始时，传入 token 不能中止 SDK 内部的等待。
                trace.Storage = storage.GetType().Name;
                bytes = await storage.TryDownloadBytesAsync(item.ZipKey, budget.Token).WaitAsync(budget.Token);
                trace.Bytes = bytes?.Length;
            }
            else
            {
                trace.Stage = "headers";
                trace.Host = uri.Host;
                using var client = clients.CreateClient("SafeOutbound");
                using var response = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, budget.Token);
                trace.Headers(response);
                logger?.LogInformation("技能包响应 skill={SkillId} host={Host} status={Status} headersMs={HeadersMs} bytes={Bytes} type={Type}",
                    item.Id, trace.Host, trace.Status, trace.HeadersMs, trace.Declared, trace.Type);
                if (response.StatusCode != HttpStatusCode.OK)
                {
                    trace.Stage = "http";
                    await trace.ReadErrorAsync(response.Content, budget.Token);
                    response.EnsureSuccessStatusCode();
                    throw new InvalidDataException("Unexpected marketplace archive response");
                }

                trace.Stage = "size";
                if (trace.Declared > MaxBytes) throw new InvalidDataException("Marketplace archive exceeds limit");
                trace.Stage = "body";
                await using var stream = await response.Content.ReadAsStreamAsync(budget.Token);
                using var output = new MemoryStream();
                var buffer = new byte[32 * 1024];
                int count;
                trace.Bytes = 0;
                while ((count = await stream.ReadAsync(buffer, budget.Token)) > 0)
                {
                    trace.Bytes += count;
                    if (trace.Bytes > MaxBytes) throw new InvalidDataException("Marketplace archive exceeds limit");
                    output.Write(buffer, 0, count);
                }
                bytes = output.ToArray();
            }

            trace.Stage = "size";
            trace.Inspect(bytes);
            var archive = CheckArchive(item, bytes, trace);
            trace.Stage = "complete";
            return archive;
        }
        catch (Exception ex)
        {
            trace.Failure = ex is OperationCanceledException ? ct.IsCancellationRequested ? "cancelled" : "timeout"
                : trace.Stage + "_failed";
            trace.ErrorType = ex.GetType().Name;
            logger?.LogWarning("技能包读取中断 skill={SkillId} host={Host} phase={Phase} status={Status} headersMs={HeadersMs} elapsedMs={Elapsed} reason={Reason}",
                item.Id, trace.Host, trace.Stage, trace.Status, trace.HeadersMs, trace.Elapsed, trace.ErrorType);
            // 保留审计中的原始异常类型。阅读器只需按已有的读包失败路径提示，不能换源重读。
            if (trace.Stage == "storage" && ex is CosClientException or CosServerException
                or AmazonServiceException or AmazonClientException or UnauthorizedAccessException or TimeoutException)
                throw new IOException("Marketplace archive storage read failed.", ex);
            throw;
        }
        finally
        {
            // 在返回给调用方（含异常映射）前完成一次落库。不存在响应时不伪造 HTTP 状态。
            await persist(trace.Record());
        }
    }
}

/// <summary>响应正文只提取对象存储的已知错误和关联号。不把包、文件名、未知文本或签名地址入库。</summary>
internal sealed class ArchiveReadEvidence(MarketplaceSkill skill, string requestId)
{
    private const int PrefixLimit = 4096;
    private readonly DateTime _started = DateTime.UtcNow;
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private string? _upstream, _code, _reason, _errorRead;
    private bool? _success;
    private int _inspected;
    public long Elapsed => _clock.ElapsedMilliseconds;
    public string Stage = "storage";
    public string? Storage, Host, Type, ErrorType, Failure;
    public int? Bytes, Status;
    public long? HeadersMs, Declared;

    public void Headers(HttpResponseMessage response)
    {
        HeadersMs = Elapsed;
        Status = (int)response.StatusCode;
        Declared = response.Content.Headers.ContentLength;
        var type = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant();
        Type = type is null or "application/zip" or "application/x-zip-compressed" or "application/octet-stream"
            or "application/json" or "text/plain" or "text/html" or "application/xml" or "text/xml" ? type : "other";
        foreach (var key in new[] { "X-Cos-Request-Id", "X-Amz-Request-Id", "X-Request-Id", "X-Correlation-Id", "traceparent" })
        {
            if (!response.Headers.TryGetValues(key, out var values) || values.FirstOrDefault() is not { Length: > 0 } id) continue;
            _upstream = SafeId(id);
            break;
        }
    }

    private static string SafeId(string id) =>
        Guid.TryParseExact(id, "D", out _) || Regex.IsMatch(id, "^[0-9a-fA-F_]{16,96}$")
            ? id : "sha256:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)));

    public async Task ReadErrorAsync(HttpContent content, CancellationToken ct)
    {
        // 已经收到失败状态，正文不可用时仍保留上游状态和本地失败阶段。
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(1));
        var data = new byte[PrefixLimit];
        try
        {
            await using var stream = await content.ReadAsStreamAsync(limit.Token);
            Bytes = await stream.ReadAtLeastAsync(data, PrefixLimit, false, limit.Token);
            Inspect(data.AsSpan(0, Bytes.Value));
        }
        catch (Exception ex) { _errorRead = ex.GetType().Name; }
    }

    public void Inspect(ReadOnlySpan<byte> body)
    {
        if (body.IsEmpty || body.StartsWith("PK"u8)) return;
        _inspected = Math.Min(body.Length, PrefixLimit);
        var text = Encoding.UTF8.GetString(body[.._inspected]);
        // 对象存储可能返回 XML、JSON 或网关错误页。只保留可识别的错误类别，未知正文不透传。
        _code = Regex.Match(text, @"(?i)\b(?:NoSuchKey|NoSuchBucket|AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId|RequestTimeTooSkewed|SlowDown|InvalidRequest|ServiceUnavailable|InternalError|RequestTimeout|BadGateway|GatewayTimeout)\b").Value;
        _reason = Regex.Match(text, @"(?i)\b(?:the specified key does not exist|the specified bucket does not exist|access denied|object not found|file not found|not found|bad gateway|service unavailable|gateway time[- ]?out|too many requests|upstream connect error|connection refused|request timed out)\b").Value;
        if (string.IsNullOrEmpty(_code)) _code = null;
        if (string.IsNullOrEmpty(_reason)) _reason = null;
        if (_upstream == null && Regex.Match(text, @"<RequestId>([A-Za-z0-9_./+=-]{1,128})</RequestId>") is { Success: true } match)
            _upstream = SafeId(match.Groups[1].Value);
        try
        {
            using var doc = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 12 });
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (doc.RootElement.TryGetProperty("success", out var flag) && flag.ValueKind is JsonValueKind.True or JsonValueKind.False)
                _success = flag.GetBoolean();
            if (doc.RootElement.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.Number && code.TryGetInt32(out int n) && n is >= 0 and <= 999999)
                _code = n.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        catch (JsonException) { /* 非 JSON 或超长响应只保留以上安全摘要。 */ }
    }

    public ApiRequestLog Record()
    {
        var path = $"/marketplace-skills/{skill.Id}/[archive]";
        var omitted = Bytes == null ? Status == null ? "no_response" : "unread_body"
            : _errorRead != null || Stage == "body" ? "incomplete_body"
            : _inspected == 0 ? "binary_omitted" : Declared > _inspected || _inspected == PrefixLimit ? "prefix_only" : "safe_summary";
        var snapshot = JsonSerializer.Serialize(new
        {
            auditVersion = 1, project = "prd-agent", skillId = skill.Id, releaseAt = skill.ContentUpdatedAt, attempt = 1,
            operation = "download-archive", provider = Storage ?? "SafeOutbound", stage = Stage, outcome = Failure ?? "success",
            responseReceived = Status != null || Bytes != null, httpStatus = Status, headersMs = HeadersMs,
            upstreamId = _upstream, upstreamCode = _code, upstreamReason = _reason, upstreamSuccess = _success,
            declaredBytes = Declared, observedBytes = Bytes, expectedBytes = skill.ZipSizeBytes,
            inspectedBytes = _inspected, omission = omitted, errorBodyReadFailure = _errorRead,
            archiveValid = Stage == "complete", errorType = ErrorType, recovery = Failure == null ? "use_verified" : "no_cache_no_retry",
            timeoutSeconds = MarketplaceSkillArchive.TimeoutSeconds, maxBytes = MarketplaceSkillArchive.MaxBytes,
            evidenceLimit = PrefixLimit, instance = Environment.MachineName,
            build = typeof(MarketplaceSkillArchive).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        });
        return new ApiRequestLog
        {
            Id = Guid.NewGuid().ToString("N"), RequestId = requestId, StartedAt = _started, EndedAt = DateTime.UtcNow,
            DurationMs = Elapsed, Method = Host == null ? "GetObject" : "GET", Path = path, TargetHost = Host,
            Protocol = Host == null ? "storage" : "https", AbsoluteUrl = Host == null ? null : $"https://{Host}{path}",
            Direction = "outbound", UserId = "system", ClientType = "server", AppId = "marketplace-skills", AppName = "技能市场",
            StatusCode = Status ?? 0, ResponseContentType = Type, ApiSummary = $"技能包读取/{Stage}",
            Status = Failure == null ? "completed" : Failure == "timeout" ? "timeout" : "failed", ErrorCode = Failure,
            ResponseBody = snapshot, ResponseBodyBytes = Bytes, ResponseBodyTruncated = Status != null || Bytes != null
        };
    }
}
