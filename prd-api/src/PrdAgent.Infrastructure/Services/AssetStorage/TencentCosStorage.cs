using System.Security.Cryptography;
using System.Net.Http;
using COSXML;
using COSXML.Auth;
using COSXML.CosException;
using COSXML.Model.Object;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>
/// 腾讯云 COS 资产存储（生命周期集中管理：初始化/上传/下载/删除/存在性检查/URL 构建）。
/// </summary>
public sealed partial class TencentCosStorage : IAssetStorage, IDisposable
{
    private readonly string _bucket;
    private readonly string _region;
    private readonly string _publicBaseUrl;
    private readonly string _prefix;
    private readonly ILogger<TencentCosStorage> _logger;
    private readonly bool _enableSafeDelete;
    private readonly string[] _safeDeleteAllowPrefixes;

    private readonly CosXmlServer _cos;
    internal IMongoCollection<ApiRequestLog>? VideoLogs { private get; set; }
    private bool _disposed;

    public TencentCosStorage(
        string bucket,
        string region,
        string secretId,
        string secretKey,
        string? publicBaseUrl,
        string? prefix,
        string? tempDir,
        bool enableSafeDelete,
        IEnumerable<string>? safeDeleteAllowPrefixes,
        ILogger<TencentCosStorage> logger)
    {
        _bucket = (bucket ?? string.Empty).Trim();
        _region = (region ?? string.Empty).Trim();
        var sid = (secretId ?? string.Empty).Trim();
        var sk = (secretKey ?? string.Empty).Trim();
        _logger = logger;

        if (string.IsNullOrWhiteSpace(_bucket)) throw new ArgumentException("TencentCos:Bucket 不能为空", nameof(bucket));
        if (string.IsNullOrWhiteSpace(_region)) throw new ArgumentException("TencentCos:Region 不能为空", nameof(region));
        if (string.IsNullOrWhiteSpace(sid)) throw new ArgumentException("TencentCos:SecretId 不能为空", nameof(secretId));
        if (string.IsNullOrWhiteSpace(sk)) throw new ArgumentException("TencentCos:SecretKey 不能为空", nameof(secretKey));

        _prefix = NormalizePrefix(prefix);
        _publicBaseUrl = NormalizePublicBaseUrl(publicBaseUrl, _bucket, _region);
        // 重要：COS 上传/下载必须支持“纯内存流”模式（不依赖本地目录/临时文件）。
        // tempDir 参数仅用于兼容历史配置，不再强制创建/使用。

        _enableSafeDelete = enableSafeDelete;
        _safeDeleteAllowPrefixes = NormalizeSafeDeleteAllowPrefixes(safeDeleteAllowPrefixes, _prefix);

        var config = new CosXmlConfig.Builder()
            .IsHttps(true)
            .SetRegion(_region)
            .SetConnectionTimeoutMs(60_000)   // 连接超时 60s（默认 45s）
            .SetReadWriteTimeoutMs(120_000)    // 读写超时 120s（默认 45s），避免大图上传超时
            .Build();

        // 这里使用长期密钥（非 STS 临时密钥）；durationSecond 对签名有效期参数意义不大，给一个合理值即可。
        var credentialProvider = new DefaultQCloudCredentialProvider(sid, sk, 600);
        _cos = new CosXmlServer(config, credentialProvider);
        _filmAccessId = sid;
        _filmSigningKey = (time, digest) => Mac(Mac(sk, time), $"sha1\n{time}\n{digest}\n");
    }

    public void Dispose()
    {
        _disposed = true;
        // CosXmlServer 当前版本未提供显式 Dispose；标记即可，避免后续使用。
    }

    /// <summary>
    /// 上传 bytes 到指定 key（可选设置 Content-Type）。
    /// </summary>
    public async Task UploadBytesAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        if (bytes == null || bytes.Length == 0) throw new ArgumentException("bytes empty", nameof(bytes));

        await using var ms = new MemoryStream(bytes, writable: false);
        var req = new PutObjectRequest(_bucket, k, ms);
        if (cacheControl == "private, no-store" && HostedPreviewVideo.IsKey(k, _prefix))
            req.SetCosACL("private");
        TrySetContentType(req, contentType);
        TrySetHeader(req, "Cache-Control", cacheControl);
        ct.ThrowIfCancellationRequested();
        await Task.Run(() => _cos.PutObject(req), ct).ConfigureAwait(false);
    }

    /// <summary>
    /// 下载指定 key 的 bytes（不存在返回 null）。\n    /// </summary>
    public async Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        try
        {
            // 使用 SDK 的 GetObjectBytes* API：直接拿到 bytes，避免 GetObjectRequest 的落盘行为差异
            var req = new GetObjectBytesRequest(_bucket, k);
            ct.ThrowIfCancellationRequested();
            var result = await Task.Run(() => _cos.GetObject(req), ct).ConfigureAwait(false);

            // 兼容：某些 SDK 版本 GetObject 在 404/403 时不抛异常，而是通过 result.httpCode 表达
            var httpCode =
                TryGetIntMember(result, "httpCode") ??
                TryGetIntMember(result, "HttpCode") ??
                TryGetIntMember(result, "statusCode") ??
                TryGetIntMember(result, "StatusCode");
            if (httpCode is < 200 or >= 300)
            {
                // 404：视为不存在；其它：视为不可用（避免把底层实现细节抛到上层业务）
                return null;
            }

            var bytes = TryGetBytesFromResult(result);
            if (bytes != null && bytes.Length > 0) return bytes;

            // Fallback：使用 SDK 内的 GetObjectUrl 生成（可能带签名的）URL，再用标准 HTTPS GET 取回 bytes
            // - 原因：该版本 SDK 的 GetObject/GetObjectBytesResult 在某些环境下无法把内容落盘/回填到 result.content
            // - 仍然复用 SDK 的签名逻辑，避免自己实现 COS 签名算法
            var url = TryBuildObjectUrl(k);
            if (!string.IsNullOrWhiteSpace(url))
            {
                using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
                using var resp = await http.GetAsync(url, ct).ConfigureAwait(false);
                if (resp.IsSuccessStatusCode)
                {
                    var body = await resp.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
                    if (body.Length > 0) return body;
                }
            }

            // Fallback：尝试从 request 内部字段拿到签名后的 URL（某些版本只写入私有字段 requestUrlWithSign）
            var signedUrl = (TryGetStringMember(req, "RequestURLWithSign") ?? TryGetStringMember(req, "requestUrlWithSign") ?? string.Empty).Trim();
            if (!string.IsNullOrWhiteSpace(signedUrl) &&
                (signedUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                 signedUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            {
                using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
                using var resp = await http.GetAsync(signedUrl, ct).ConfigureAwait(false);
                if (resp.IsSuccessStatusCode)
                {
                    var body = await resp.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
                    if (body.Length > 0) return body;
                }
            }

            // Fallback：尝试用 GetObjectRequest(bucket,key) 拿响应流（某些版本 bytes 结果不返回 content）
            var streamBytes = await TryDownloadByGetObjectStreamAsync(k, ct).ConfigureAwait(false);
            if (streamBytes != null && streamBytes.Length > 0) return streamBytes;

            var rdesc = DescribeObjectForDebug(result);
            var qdesc = DescribeObjectForDebug(req);
            _logger.LogWarning("COS download returned empty. bucket={Bucket} key={Key} request={Request} result={Result}", _bucket, k, qdesc, rdesc);
            return null;
        }
        catch (CosServerException ex) when (LooksLikeNotFound(ex))
        {
            return null;
        }
        catch (CosClientException ex)
        {
            _logger.LogWarning(ex, "COS download client error: bucket={Bucket} key={Key}", _bucket, k);
            throw;
        }
        catch (CosServerException ex)
        {
            _logger.LogWarning(ex, "COS download server error: bucket={Bucket} key={Key}", _bucket, k);
            throw;
        }
    }

    private string? TryBuildObjectUrl(string key)
    {
        try
        {
            var t = _cos.GetType();
            var methods = t.GetMethods()
                .Where(m => string.Equals(m.Name, "GetObjectUrl", StringComparison.Ordinal))
                .ToArray();

            foreach (var m in methods)
            {
                var ps = m.GetParameters();
                var args = new object?[ps.Length];
                var stringCount = 0;
                var ok = true;
                for (var i = 0; i < ps.Length; i++)
                {
                    var pt = ps[i].ParameterType;
                    if (pt == typeof(string))
                    {
                        args[i] = stringCount == 0 ? _bucket : key;
                        stringCount++;
                    }
                    else if (pt == typeof(int))
                    {
                        args[i] = 600;
                    }
                    else if (pt == typeof(long))
                    {
                        args[i] = 600L;
                    }
                    else if (pt == typeof(bool))
                    {
                        args[i] = true;
                    }
                    else if (pt == typeof(DateTime))
                    {
                        args[i] = DateTime.UtcNow.AddMinutes(10);
                    }
                    else if (pt == typeof(TimeSpan))
                    {
                        args[i] = TimeSpan.FromMinutes(10);
                    }
                    else if (pt.IsEnum)
                    {
                        args[i] = Activator.CreateInstance(pt);
                    }
                    else
                    {
                        ok = false;
                        break;
                    }
                }
                if (!ok || stringCount < 2) continue;

                var v = m.Invoke(_cos, args);
                var url = v switch
                {
                    string s => s,
                    Uri u => u.ToString(),
                    _ => null
                };
                url = (url ?? string.Empty).Trim();
                if (!string.IsNullOrWhiteSpace(url)) return url;
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    private async Task<byte[]?> TryDownloadByGetObjectStreamAsync(string key, CancellationToken ct)
    {
        try
        {
            var ctor = typeof(GetObjectRequest).GetConstructor(new[] { typeof(string), typeof(string) });
            if (ctor == null) return null;

            var req = (GetObjectRequest)ctor.Invoke(new object[] { _bucket, key });
            ct.ThrowIfCancellationRequested();
            var result = await Task.Run(() => _cos.GetObject(req), ct).ConfigureAwait(false);
            var stream = TryGetStreamFromResult(result);
            if (stream == null) return null;

            await using (stream.ConfigureAwait(false))
            {
                using var ms = new MemoryStream(capacity: 1024 * 1024);
                await stream.CopyToAsync(ms, ct).ConfigureAwait(false);
                return ms.ToArray();
            }
        }
        catch (CosServerException ex) when (LooksLikeNotFound(ex))
        {
            return null;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// 删除对象（不存在也视为成功）。\n    /// </summary>
    public async Task DeleteAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);

        // ===========================
        // 安全护栏（强约束，禁止移除）
        // ===========================
        // 重要说明：
        // - COS 的“目录”是对象 Key 的前缀，不是真目录；
        // - 任何“删除目录”的实现，本质上都是枚举前缀后批量 DeleteObject，风险极高；
        // - 默认只允许 `_it/` 测试对象和 AssetStorageDeletePolicy 能验证归属形态的单个业务对象。
        //
        // 严禁：
        // - 实现“按前缀批量删除”（等价于删目录）
        // - 放开删除到生产 `assets/` 前缀
        //
        // 更宽的生产删除必须引入多重保护（显式开关、白名单前缀、审计日志、强限流、二次确认、最小权限密钥）。
        if (!IsSafeDeleteAllowed(k, out var reason))
        {
            _logger.LogWarning(
                "COS delete blocked. bucket={Bucket} key={Key} enableSafeDelete={EnableSafeDelete} reason={Reason} allowPrefixes={AllowPrefixes}",
                _bucket,
                k,
                _enableSafeDelete,
                reason,
                _safeDeleteAllowPrefixes);
            throw new InvalidOperationException("COS 删除被安全策略拦截：仅允许受保护的单对象键，或启用受控删除并命中白名单前缀");
        }

        try
        {
            _logger.LogInformation(
                "COS delete allowed. bucket={Bucket} key={Key} enableSafeDelete={EnableSafeDelete} reason={Reason}",
                _bucket,
                k,
                _enableSafeDelete,
                reason);
            var req = new DeleteObjectRequest(_bucket, k);
            ct.ThrowIfCancellationRequested();
            await Task.Run(() => _cos.DeleteObject(req), ct).ConfigureAwait(false);
        }
        catch (CosServerException ex) when (LooksLikeNotFound(ex))
        {
            // ignore
        }
    }

    /// <summary>
    /// 判断对象是否存在。\n    /// </summary>
    public async Task<bool> ExistsAsync(string key, CancellationToken ct)
        => await ProbeExistsAsync(key, ct).ConfigureAwait(false) == true;

    private async Task<bool?> ProbeExistsAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        try
        {
            var req = new HeadObjectRequest(_bucket, k);
            ct.ThrowIfCancellationRequested();
            var result = await Task.Run(() => _cos.HeadObject(req), ct).ConfigureAwait(false);

            // SDK 某些版本对 404/403 不一定抛异常，而是通过 result.httpCode 表达。
            // 这里以 2xx 为“存在”，其余一律视为“不存在/不可用”，避免误判导致跳过上传（最终 URL 404）。
            var httpCode =
                TryGetIntMember(result, "httpCode") ??
                TryGetIntMember(result, "HttpCode") ??
                TryGetIntMember(result, "statusCode") ??
                TryGetIntMember(result, "StatusCode");

            if (httpCode is >= 200 and < 300) return true;
            return httpCode == 404 ? false : null;
        }
        catch (CosServerException ex) when (LooksLikeNotFound(ex))
        {
            return false;
        }
    }

    /// <summary>
    /// 构建对外可访问的稳定 URL（不带签名）。\n    /// </summary>
    public string BuildPublicUrl(string key)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        return $"{_publicBaseUrl}/{EscapeKeyPath(k)}";
    }

    public async Task<StoredAsset> SaveAsync(byte[] bytes, string mime, CancellationToken ct, string? domain = null, string? type = null, string? fileName = null, string? extensionHint = null)
    {
        ThrowIfDisposed();
        if (bytes == null || bytes.Length == 0) throw new ArgumentException("bytes empty");

        var safeMime = string.IsNullOrWhiteSpace(mime) ? "application/octet-stream" : mime.Trim();
        var ext = ResolveExtension(extensionHint, fileName, safeMime);
        var sha = Sha256Hex(bytes);
        var d = string.IsNullOrWhiteSpace(domain) ? AppDomainPaths.DomainVisualAgent : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? AppDomainPaths.TypeImg : AppDomainPaths.NormType(type);
        var key = BuildObjectKey(d, t, sha, ext);

        // 去重：存在则不重复上传（即使重复上传也不会影响正确性，但浪费带宽）
        var existed = await ProbeExistsAsync(key, ct).ConfigureAwait(false);
        if (existed != true)
        {
            await UploadBytesAsync(key, bytes, safeMime, ct).ConfigureAwait(false);
        }

        var url = BuildPublicUrl(key);
        return new StoredAsset(sha, url, bytes.LongLength, safeMime, key) { CreatedNew = existed.HasValue ? !existed.Value : null };
    }

    public async Task<StoredAsset> SaveFilmExportAsync(Stream file, string sha256, string fileName, CancellationToken ct)
    {
        ThrowIfDisposed();
        var size = file.Length;
        var key = BuildObjectKey("web-hosting", "video", sha256, ".mp4");
        var existed = await ProbeExistsAsync(key, ct);
        if (existed != true)
        {
            file.Position = 0;
            var request = new PutObjectRequest(_bucket, key, file);
            request.SetCosACL("private");
            TrySetContentType(request, "video/mp4");
            await Task.Run(() => _cos.PutObject(request), ct);
        }
        return new StoredAsset(sha256, BuildPublicUrl(key), size, "video/mp4", key) { CreatedNew = !existed };
    }

    public async Task<AssetReadHandle?> TryOpenReadByKeyAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        var ext = Path.GetExtension(k).ToLowerInvariant();
        var safeFileName = string.IsNullOrWhiteSpace(ext) || ext.Length > 12 ? "object.bin" : $"object{ext}";
        var mime = ext switch
        {
            ".mp4" => "video/mp4",
            ".pdf" => "application/pdf",
            ".zip" => "application/zip",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".webp" => "image/webp",
            ".txt" => "text/plain; charset=utf-8",
            ".md" => "text/markdown; charset=utf-8",
            ".json" => "application/json",
            _ => "application/octet-stream",
        };
        var dir = Directory.CreateTempSubdirectory("map-export-");
        try
        {
            var request = new GetObjectRequest(_bucket, k, dir.FullName, safeFileName);
            await Task.Run(() => _cos.GetObject(request), ct);
            ct.ThrowIfCancellationRequested();
            var fullPath = Path.Combine(dir.FullName, safeFileName);
            if (!File.Exists(fullPath)) return null;
            var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read,
                FileShare.Read | FileShare.Delete, 65536, FileOptions.Asynchronous | FileOptions.SequentialScan | FileOptions.DeleteOnClose);
            return new AssetReadHandle(stream, mime, stream.Length);
        }
        catch (CosServerException ex) when (LooksLikeNotFound(ex))
        {
            return null;
        }
        finally
        {
            // Linux/macOS 立即移除目录项，已打开的只读句柄在响应结束时释放。
            try { dir.Delete(recursive: true); } catch (IOException) { }
        }
    }

    public string? TryBuildContentAddressedKey(
        byte[] bytes,
        string mime,
        string? domain = null,
        string? type = null,
        string? fileName = null,
        string? extensionHint = null)
    {
        ThrowIfDisposed();
        if (bytes == null || bytes.Length == 0) return null;
        var safeMime = string.IsNullOrWhiteSpace(mime) ? "application/octet-stream" : mime.Trim();
        var ext = ResolveExtension(extensionHint, fileName, safeMime);
        var sha = Sha256Hex(bytes);
        var d = string.IsNullOrWhiteSpace(domain) ? AppDomainPaths.DomainVisualAgent : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? AppDomainPaths.TypeImg : AppDomainPaths.NormType(type);
        return BuildObjectKey(d, t, sha, ext);
    }

    public async Task<(byte[] bytes, string mime)?> TryReadByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
    {
        ThrowIfDisposed();
        var sha = (sha256 ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(sha)) return null;
        if (sha.Length < 16) return null;

        var d = string.IsNullOrWhiteSpace(domain) ? null : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? null : AppDomainPaths.NormType(type);

        // 视频域只探测成片扩展，避免对其他安全护栏路径发起无效请求。
        var exts = string.Equals(d, AppDomainPaths.DomainVideoAgent, StringComparison.Ordinal)
                   && string.Equals(t, AppDomainPaths.TypeVideo, StringComparison.Ordinal)
            ? new[] { "mp4" }
            : new[] { "png", "jpg", "jpeg", "webp", "gif", "ttf", "otf", "woff", "woff2", "txt" };
        foreach (var ext in exts)
        {
            // 1) 新规则（domain/type）
            if (!string.IsNullOrWhiteSpace(d) && !string.IsNullOrWhiteSpace(t))
            {
                var keyNew = BuildObjectKey(d!, t!, sha, ext);
                var bytesNew = await TryDownloadBytesAsync(keyNew, ct).ConfigureAwait(false);
                if (bytesNew != null && bytesNew.Length > 0) return (bytesNew, ExtToMime(ext));
            }

            // 新系统：不做历史 key 兼容
        }
        return null;
    }

    public async Task DeleteByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
    {
        ThrowIfDisposed();
        var sha = (sha256 ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(sha)) return;
        if (sha.Length < 16) return;

        var d = string.IsNullOrWhiteSpace(domain) ? null : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? null : AppDomainPaths.NormType(type);

        var exts = CandidateExtensions(d, t);
        foreach (var ext in exts)
        {
            try
            {
                if (!string.IsNullOrWhiteSpace(d) && !string.IsNullOrWhiteSpace(t))
                {
                    var keyNew = BuildObjectKey(d!, t!, sha, ext);
                    await DeleteAsync(keyNew, ct).ConfigureAwait(false);
                }
                // 新系统：不做历史 key 兼容
            }
            catch (Exception ex)
            {
                if (ext == "mp4"
                    && string.Equals(d, AppDomainPaths.DomainVideoAgent, StringComparison.Ordinal)
                    && string.Equals(t, AppDomainPaths.TypeVideo, StringComparison.Ordinal))
                {
                    throw;
                }
                // DeleteAsync 可能被安全护栏拦截；这里不抛出以免影响上层业务（上层会决定是否降级）。
                _logger.LogWarning(ex, "COS deleteBySha failed. sha={Sha}", sha);
            }
        }
    }

    /// <summary>
    /// 按 sha256 和 mime 类型构建公开访问 URL（不下载文件）。
    /// </summary>
    public string? TryBuildUrlBySha(string sha256, string mime, string? domain = null, string? type = null)
    {
        if (_disposed) return null;
        var sha = (sha256 ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(sha) || sha.Length < 16) return null;

        var d = string.IsNullOrWhiteSpace(domain) ? AppDomainPaths.DomainVisualAgent : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? AppDomainPaths.TypeImg : AppDomainPaths.NormType(type);
        var ext = MimeToExt(mime);
        var key = BuildObjectKey(d, t, sha, ext);
        return BuildPublicUrl(key);
    }

    private static string[] CandidateExtensions(string? domain, string? type)
    {
        if (string.Equals(domain, AppDomainPaths.DomainVideoAgent, StringComparison.Ordinal)
            && string.Equals(type, AppDomainPaths.TypeVideo, StringComparison.Ordinal))
            return ["mp4"];
        if (string.Equals(domain, AppDomainPaths.DomainVisualAgent, StringComparison.Ordinal)
            && string.Equals(type, AppDomainPaths.TypeImg, StringComparison.Ordinal))
            return ["png", "jpg", "jpeg", "webp", "gif"];
        return ["png", "jpg", "jpeg", "webp", "gif", "ttf", "otf", "woff", "woff2", "txt"];
    }

    public async Task UploadToKeyAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
    {
        await UploadBytesAsync(key, bytes, contentType, ct, cacheControl).ConfigureAwait(false);
    }

    public async Task UploadStreamToKeyAsync(string key, Stream source, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        var init = new InitMultipartUploadRequest(_bucket, k);
        var audit = new HostedVideoStorageAudit(VideoLogs, _logger, "tencent-cos", k);
        TrySetContentType(init, contentType);
        TrySetHeader(init, "Cache-Control", cacheControl);
        var started = await audit.SendAsync("init", () => Task.Run(() => _cos.InitMultipartUpload(init), ct), ct);
        var uploadId = started.initMultipartUpload.uploadId;
        try
        {
            var complete = new CompleteMultipartUploadRequest(_bucket, k, uploadId);
            await StorageUploadParts.WriteAsync(source, length, async (number, bytes, token) =>
            {
                var request = new UploadPartRequest(_bucket, k, number, uploadId, bytes);
                var part = await audit.SendAsync("part", () => Task.Run(() => _cos.UploadPart(request), token), token, number);
                complete.SetPartNumberAndETag(number, part.eTag);
            }, ct);
            await audit.SendAsync("complete", () => Task.Run(() => _cos.CompleteMultiUpload(complete), ct), ct);
        }
        catch
        {
            try
            {
                await audit.SendAsync("abort", () => Task.Run(() =>
                    _cos.AbortMultiUpload(new AbortMultipartUploadRequest(_bucket, k, uploadId))), CancellationToken.None);
            }
            catch (Exception ex) { _logger.LogWarning("清理视频分片失败 {Error}", ex.GetType().Name); }
            throw;
        }
    }

    internal CopyObjectRequest BuildVideoCopyRequest(string sourceKey, string destinationKey,
        string contentType, string? cacheControl)
    {
        var separator = _bucket.LastIndexOf('-');
        if (separator <= 0 || separator == _bucket.Length - 1)
            throw new InvalidDataException("视频存储配置不完整，请联系管理员检查存储配置");
        var request = new CopyObjectRequest(_bucket, NormalizeKey(destinationKey));
        // CopySourceStruct 负责转义源文件名，包括空格、中文和 #。
        request.SetCopySource(new COSXML.Model.Tag.CopySourceStruct(
            _bucket[(separator + 1)..], _bucket[..separator], _region, NormalizeKey(sourceKey)));
        request.SetCopyMetaDataDirective(COSXML.Common.CosMetaDataDirective.Replaced);
        request.SetRequestHeader("Content-Type", contentType);
        if (!string.IsNullOrWhiteSpace(cacheControl)) request.SetRequestHeader("Cache-Control", cacheControl.Trim());
        return request;
    }

    public async Task<long> CopyVideoToKeyAsync(string sourceKey, string destinationKey, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        var request = BuildVideoCopyRequest(sourceKey, destinationKey, contentType, cacheControl);
        var audit = new HostedVideoStorageAudit(VideoLogs, _logger, "tencent-cos", destinationKey);
        if (length == 0)
        {
            var metadata = await audit.SendAsync("head", () => Task.Run(() =>
                _cos.HeadObject(new HeadObjectRequest(_bucket, NormalizeKey(sourceKey))), ct), ct);
            var size = metadata.responseHeaders?.FirstOrDefault(h =>
                h.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
            if (metadata.httpCode != 200 || !long.TryParse(size, out length))
                throw new IOException("视频源文件信息读取失败，请稍后重试");
        }
        if (length <= 0) throw new IOException("视频源文件不可用，请检查原文件后重试");
        await audit.SendAsync("copy", () => Task.Run(() => _cos.CopyObject(request), ct), ct);
        return length;
    }

    public string BuildUrlForKey(string key)
    {
        return BuildPublicUrl(key);
    }

    /// <summary>
    /// 逻辑 key 套上**本桶**的前缀再拼地址。跨站搬来的 key 带的是源站前缀，
    /// 调用方已经剥掉，这里补本站那一份（DS31）。
    /// </summary>
    public string BuildUrlForLogicalKey(string logicalKey)
    {
        var k = (logicalKey ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        return BuildPublicUrl(string.IsNullOrWhiteSpace(_prefix) ? k : $"{_prefix}/{k}");
    }

    public async Task DeleteByKeyAsync(string key, CancellationToken ct)
    {
        await DeleteAsync(key, ct).ConfigureAwait(false);
    }

    public string BuildSiteKey(string siteId, string filePath)
    {
        var sid = (siteId ?? string.Empty).Trim();
        var fp = (filePath ?? string.Empty).Trim().TrimStart('/');
        if (string.IsNullOrWhiteSpace(sid)) throw new ArgumentException("siteId empty", nameof(siteId));
        if (string.IsNullOrWhiteSpace(fp)) throw new ArgumentException("filePath empty", nameof(filePath));
        var rel = $"web-hosting/sites/{sid}/{fp}";
        if (string.IsNullOrWhiteSpace(_prefix)) return rel;
        return $"{_prefix}/{rel}";
    }

    public string BuildScopedKey(string logicalRelativePath)
    {
        var rel = (logicalRelativePath ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        if (string.IsNullOrWhiteSpace(rel)) throw new ArgumentException("logicalRelativePath empty", nameof(logicalRelativePath));
        return string.IsNullOrWhiteSpace(_prefix) ? rel : $"{_prefix}/{rel}";
    }

    private static bool LooksLikeNotFound(CosServerException ex)
    {
        // SDK 版本差异较大：避免引用不确定的 statusCode 属性名，退化为字符串判断，确保可编译/可运行。
        var msg = ex?.Message ?? string.Empty;
        if (msg.Contains("404", StringComparison.OrdinalIgnoreCase)) return true;
        if (msg.Contains("NoSuchKey", StringComparison.OrdinalIgnoreCase)) return true;
        if (msg.Contains("NotFound", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static string NormalizePrefix(string? prefix)
    {
        var p = (prefix ?? string.Empty).Trim();
        p = p.Trim('/');

        // 兼容历史配置：以前默认给的是 data/assets，现在统一把 Prefix 视为“根前缀”
        // 生产对象统一放到 {prefix}/assets/... 下，避免出现 data/assets/assets/... 的重复层级。
        if (p.EndsWith("/assets", StringComparison.OrdinalIgnoreCase))
        {
            p = p[..^"/assets".Length].TrimEnd('/');
        }
        if (string.Equals(p, "assets", StringComparison.OrdinalIgnoreCase))
        {
            p = string.Empty;
        }
        return p.ToLowerInvariant();
    }

    private static string NormalizePublicBaseUrl(string? publicBaseUrl, string bucket, string region)
    {
        var raw = (publicBaseUrl ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(raw))
        {
            // 默认 COS 访问域名：bucket.cos.region.myqcloud.com
            return $"https://{bucket}.cos.{region}.myqcloud.com";
        }

        if (!raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            raw = "https://" + raw;
        }
        return raw.TrimEnd('/');
    }

    private static void TrySetContentType(object request, string? contentType)
        => TrySetHeader(request, "Content-Type", contentType);

    private static void TrySetHeader(object request, string headerName, string? headerValue)
    {
        var value = (headerValue ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(value)) return;
        try
        {
            var t = request.GetType();
            var mi = t.GetMethods()
                .FirstOrDefault(m =>
                    string.Equals(m.Name, "SetRequestHeader", StringComparison.Ordinal) &&
                    m.GetParameters().Length == 2 &&
                    m.GetParameters()[0].ParameterType == typeof(string) &&
                    m.GetParameters()[1].ParameterType == typeof(string));
            if (mi != null)
            {
                mi.Invoke(request, new object[] { headerName, value });
            }
        }
        catch
        {
            // ignore：不同 SDK 版本可能不支持设置 header（不影响上传正确性）
        }
    }

    private string BuildObjectKey(string domain, string type, string sha, string ext)
    {
        var d = AppDomainPaths.NormDomain(domain);
        var t = AppDomainPaths.NormType(type);
        var s = (sha ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("sha empty", nameof(sha));
        var e = (ext ?? string.Empty).Trim().TrimStart('.').ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(e)) e = "png";

        // 规则：key 必须全小写且“仅由 domain/type/sha/ext 决定”
        // - 新系统：不做历史兼容；为显著缩短文件名，使用 sha256 的前 16 字节（128-bit）做标识，再 base32 编码（小写、无 padding）
        // - 说明：128-bit 仍是“极低碰撞概率”；若你要求数学意义上的“绝对不可能重复”，必须使用完整 sha256 或引入中心化分配/校验机制
        var sid = Sha256HexToBase32Lower128(s);
        var rel = $"{d}/{t}/{sid}.{e}";
        if (string.IsNullOrWhiteSpace(_prefix)) return rel;
        return $"{_prefix}/{rel}";
    }

    private static string NormalizeKey(string key)
    {
        var k = (key ?? string.Empty).Trim();
        k = k.TrimStart('/'); // COS object key 不需要以 / 开头
        if (string.IsNullOrWhiteSpace(k)) throw new ArgumentException("key empty", nameof(key));
        return k;
    }

    private static string EscapeKeyPath(string key)
    {
        // key 允许包含 /，需要按 path segment 编码
        var parts = key.Split('/', StringSplitOptions.RemoveEmptyEntries);
        for (var i = 0; i < parts.Length; i++)
        {
            parts[i] = Uri.EscapeDataString(parts[i]);
        }
        return string.Join('/', parts);
    }

    private static string Sha256Hex(byte[] bytes)
    {
        using var sha = SHA256.Create();
        var h = sha.ComputeHash(bytes);
        return Convert.ToHexString(h).ToLowerInvariant();
    }

    private static string Sha256HexToBase32Lower128(string shaHex)
    {
        var s = (shaHex ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("sha empty", nameof(shaHex));
        byte[] bytes;
        try
        {
            bytes = Convert.FromHexString(s);
        }
        catch (Exception ex)
        {
            throw new ArgumentException("sha hex invalid", nameof(shaHex), ex);
        }
        if (bytes.Length != 32) throw new ArgumentException("sha256 hex must be 32 bytes", nameof(shaHex));

        // 取前 16 字节（128-bit）：base32 长度为 ceil(128/5)=26
        return Base32LowerNoPadding(bytes.AsSpan(0, 16));
    }

    private static string Base32LowerNoPadding(ReadOnlySpan<byte> data)
    {
        // RFC4648 base32 alphabet, lower-cased: a-z2-7
        const string alphabet = "abcdefghijklmnopqrstuvwxyz234567";
        if (data.IsEmpty) return string.Empty;
        var outputLen = (data.Length * 8 + 4) / 5; // ceil(bits/5)
        var sb = new System.Text.StringBuilder(outputLen);
        var buffer = 0;
        var bitsLeft = 0;
        for (var i = 0; i < data.Length; i++)
        {
            buffer = (buffer << 8) | data[i];
            bitsLeft += 8;
            while (bitsLeft >= 5)
            {
                var idx = (buffer >> (bitsLeft - 5)) & 31;
                bitsLeft -= 5;
                sb.Append(alphabet[idx]);
            }
        }
        if (bitsLeft > 0)
        {
            var idx = (buffer << (5 - bitsLeft)) & 31;
            sb.Append(alphabet[idx]);
        }
        return sb.ToString();
    }

    /// <summary>
    /// 决定存储扩展名。优先级：extensionHint > fileName 后缀 > mime 反推 > .bin
    /// 知识库需要存任何文件类型，"未知 mime → png" 是错误的兜底
    /// （音视频会被 CDN 按图片处理，跨域 CORS 崩溃）。
    /// </summary>
    private static string ResolveExtension(string? extensionHint, string? fileName, string mime)
    {
        if (!string.IsNullOrWhiteSpace(extensionHint))
        {
            var clean = SanitizeExt(extensionHint);
            if (clean != null) return clean;
        }
        if (!string.IsNullOrWhiteSpace(fileName))
        {
            var fromFile = System.IO.Path.GetExtension(fileName);
            var clean = SanitizeExt(fromFile);
            if (clean != null) return clean;
        }
        return MimeToExt(mime);
    }

    private static string? SanitizeExt(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var s = raw.Trim().TrimStart('.').ToLowerInvariant();
        if (s.Length == 0 || s.Length > 8) return null;
        foreach (var c in s)
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) return null;
        return s;
    }

    private static string MimeToExt(string mime)
    {
        var m = (mime ?? string.Empty).Trim().ToLowerInvariant();
        var semi = m.IndexOf(';');
        if (semi > 0) m = m[..semi].Trim();

        return m switch
        {
            // 图片
            "image/jpeg" or "image/jpg" => "jpg",
            "image/webp" => "webp",
            "image/gif" => "gif",
            "image/svg+xml" => "svg",
            "image/png" => "png",
            // 字体
            "font/ttf" or "application/x-font-ttf" or "application/font-sfnt" => "ttf",
            "font/otf" or "application/x-font-opentype" => "otf",
            "font/woff" or "application/font-woff" => "woff",
            "font/woff2" or "application/font-woff2" => "woff2",
            // 文本/文档
            "text/plain" => "txt",
            "text/markdown" => "md",
            "text/html" => "html",
            "text/csv" => "csv",
            "application/json" => "json",
            "application/pdf" => "pdf",
            "application/xml" or "text/xml" => "xml",
            // 音频
            "audio/mpeg" or "audio/mp3" => "mp3",
            "audio/mp4" or "audio/m4a" or "audio/x-m4a" => "m4a",
            "audio/wav" or "audio/wave" or "audio/x-wav" => "wav",
            "audio/aac" => "aac",
            "audio/ogg" or "audio/vorbis" => "ogg",
            "audio/flac" or "audio/x-flac" => "flac",
            "audio/webm" => "weba",
            // 视频
            "video/mp4" => "mp4",
            "video/x-m4v" => "m4v",
            "video/webm" => "webm",
            "video/quicktime" => "mov",
            "video/x-matroska" => "mkv",
            "video/x-msvideo" => "avi",
            // 兜底 .bin（不再用 .png，避免知识库存音视频/zip/docx 被 CDN 按图片处理）
            _ => "bin"
        };
    }

    private static string ExtToMime(string ext)
    {
        return (ext ?? string.Empty).Trim().ToLowerInvariant() switch
        {
            "jpg" or "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "ttf" => "font/ttf",
            "otf" => "font/otf",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "txt" => "text/plain; charset=utf-8",
            "md" => "text/markdown; charset=utf-8",
            "html" or "htm" => "text/html; charset=utf-8",
            "csv" => "text/csv; charset=utf-8",
            "json" => "application/json; charset=utf-8",
            "pdf" => "application/pdf",
            "xml" => "application/xml; charset=utf-8",
            // 音频
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "wav" => "audio/wav",
            "aac" => "audio/aac",
            "ogg" => "audio/ogg",
            "flac" => "audio/flac",
            "weba" => "audio/webm",
            // 视频
            "mp4" => "video/mp4",
            "m4v" => "video/x-m4v",
            "webm" => "video/webm",
            "mov" => "video/quicktime",
            "mkv" => "video/x-matroska",
            "avi" => "video/x-msvideo",
            "bin" => "application/octet-stream",
            _ => "application/octet-stream"
        };
    }

    private void ThrowIfDisposed()
    {
        if (_disposed) throw new ObjectDisposedException(nameof(TencentCosStorage));
    }

    private static bool IsItTestKey(string key)
    {
        var k = (key ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(k)) return false;
        k = k.Replace('\\', '/');
        return k.StartsWith("_it/", StringComparison.OrdinalIgnoreCase) ||
               k.Contains("/_it/", StringComparison.OrdinalIgnoreCase);
    }

    private bool IsSafeDeleteAllowed(string normalizedKey, out string reason)
    {
        // 1) 永久强约束：始终允许 _it 测试目录
        if (IsItTestKey(normalizedKey))
        {
            reason = "_it";
            return true;
        }

        // 自服务头像使用用户哈希和内容哈希组成的单对象键；只允许精确删除该形态，
        // 不允许删除头像目录、旧式文件名或任何前缀集合。
        if (AssetStorageDeletePolicy.IsVersionedUserAvatarKey(normalizedKey, _prefix))
        {
            reason = "superseded_avatar";
            return true;
        }

        if (AssetStorageDeletePolicy.IsContentAddressedGeneratedVideoKey(normalizedKey, _prefix))
        {
            reason = "owned_generated_video";
            return true;
        }

        if (AssetStorageDeletePolicy.IsContentAddressedGeneratedImageKey(normalizedKey, _prefix))
        {
            reason = "owned_generated_image";
            return true;
        }

        if (AssetStorageDeletePolicy.IsContentAddressedDesignWorkspaceMetadataKey(normalizedKey, _prefix))
        {
            reason = "owned_design_workspace_metadata";
            return true;
        }

        if (AssetStorageDeletePolicy.IsHostedSiteFileKey(normalizedKey, _prefix))
        {
            reason = "owned_hosted_site_file";
            return true;
        }

        if (AssetStorageDeletePolicy.IsHostedSiteOptimizationTemporaryKey(normalizedKey, _prefix))
        {
            reason = "owned_hosted_site_optimization_temp";
            return true;
        }

        if (AssetStorageDeletePolicy.IsDocumentStoreUploadTemporaryKey(normalizedKey, _prefix))
        {
            reason = "owned_document_store_upload_temp";
            return true;
        }

        // 2) 受控删除：默认关闭；开启后仅允许 domain/type 白名单前缀
        if (!_enableSafeDelete)
        {
            reason = "disabled";
            return false;
        }

        if (_safeDeleteAllowPrefixes.Length == 0)
        {
            reason = "empty_allowlist";
            return false;
        }

        // key 可能包含配置 _prefix（例如 data/...）；白名单使用“业务 domain/type”（不带 prefix）
        var rel = StripConfiguredPrefix(normalizedKey, _prefix);
        foreach (var p in _safeDeleteAllowPrefixes)
        {
            if (rel.StartsWith(p + "/", StringComparison.Ordinal)) // 必须是前缀目录，避免等值误删
            {
                reason = "whitelist";
                return true;
            }
        }

        reason = "not_whitelisted";
        return false;
    }

    private static string StripConfiguredPrefix(string key, string prefix)
    {
        var k = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var p = (prefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (string.IsNullOrWhiteSpace(p)) return k;
        var pre = p + "/";
        if (k.StartsWith(pre, StringComparison.OrdinalIgnoreCase))
        {
            return k.Substring(pre.Length);
        }
        return k;
    }

    private static string[] NormalizeSafeDeleteAllowPrefixes(IEnumerable<string>? allowPrefixes, string prefix)
    {
        if (allowPrefixes == null) return Array.Empty<string>();
        var list = new List<string>();
        foreach (var raw in allowPrefixes)
        {
            var s = (raw ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(s)) continue;
            s = s.Replace('\\', '/').Trim().Trim('/');
            if (string.IsNullOrWhiteSpace(s)) continue;

            // 允许用户把配置写成 {prefix}/domain/type（我们会自动剥离 prefix）
            s = StripConfiguredPrefix(s, prefix).Trim().Trim('/');
            if (string.IsNullOrWhiteSpace(s)) continue;

            // 仅允许 domain/type 两段（全小写，避免过宽前缀）
            var parts = s.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length != 2) continue;
            try
            {
                var d = AppDomainPaths.NormDomain(parts[0]);
                var t = AppDomainPaths.NormType(parts[1]);
                list.Add($"{d}/{t}");
            }
            catch
            {
                // ignore invalid
            }
        }
        return list
            .Distinct(StringComparer.Ordinal)
            .OrderBy(x => x, StringComparer.Ordinal)
            .ToArray();
    }


    private static byte[]? TryGetBytesFromResult(object? result)
    {
        if (result == null) return null;
        try
        {
            var t = result.GetType();

            foreach (var p in t.GetProperties())
            {
                if (p.PropertyType != typeof(byte[])) continue;
                if (p.GetValue(result) is byte[] b && b.Length > 0) return b;
            }
            foreach (var f in t.GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic))
            {
                if (f.FieldType != typeof(byte[])) continue;
                if (f.GetValue(result) is byte[] b && b.Length > 0) return b;
            }

            // 常见：无参方法直接返回 byte[]
            foreach (var m in t.GetMethods(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic))
            {
                if (m.GetParameters().Length != 0) continue;
                if (m.ReturnType != typeof(byte[])) continue;
                var v = m.Invoke(result, Array.Empty<object>());
                if (v is byte[] b && b.Length > 0) return b;
            }

            // 兼容：List<byte> / IEnumerable<byte>
            foreach (var p in t.GetProperties())
            {
                if (!typeof(System.Collections.IEnumerable).IsAssignableFrom(p.PropertyType)) continue;
                if (p.PropertyType == typeof(string)) continue;
                var v = p.GetValue(result);
                if (v is IEnumerable<byte> eb)
                {
                    var arr = eb as byte[] ?? eb.ToArray();
                    if (arr.Length > 0) return arr;
                }
            }

            var s = TryGetStreamFromResult(result);
            if (s != null)
            {
                using var ms = new MemoryStream(capacity: 1024 * 1024);
                s.CopyTo(ms);
                return ms.ToArray();
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    private static string DescribeObjectForDebug(object? obj)
    {
        if (obj == null) return "<null>";
        try
        {
            var t = obj.GetType();
            string extra = string.Empty;
            try
            {
                var pUrl = t.GetProperty("RequestURLWithSign");
                if (pUrl != null && pUrl.PropertyType == typeof(string))
                {
                    var url = (pUrl.GetValue(obj) as string) ?? string.Empty;
                    url = url.Trim();
                    if (!string.IsNullOrWhiteSpace(url))
                    {
                        var head = url.Length <= 80 ? url : url[..80] + "...";
                        extra = $" urlHead={head}";
                    }
                    else
                    {
                        extra = " urlHead=<empty>";
                    }
                }
            }
            catch
            {
                // ignore
            }
            var props = t.GetProperties()
                .Select(p => $"{p.Name}:{p.PropertyType.Name}")
                .Take(20);
            var fields = t.GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic)
                .Select(f => $"{f.Name}:{f.FieldType.Name}")
                .Take(20);
            return $"{t.FullName}{extra} props=[{string.Join(",", props)}] fields=[{string.Join(",", fields)}]";
        }
        catch
        {
            return obj.GetType().FullName ?? obj.GetType().Name;
        }
    }

    private static string? TryGetStringMember(object instance, string name)
    {
        try
        {
            var t = instance.GetType();
            var p = t.GetProperty(name);
            if (p != null && p.PropertyType == typeof(string))
            {
                return p.GetValue(instance) as string;
            }

            var f = t.GetField(name, System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic);
            if (f != null && f.FieldType == typeof(string))
            {
                return f.GetValue(instance) as string;
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    private static int? TryGetIntMember(object? instance, string name)
    {
        if (instance == null) return null;
        try
        {
            var t = instance.GetType();
            var p = t.GetProperty(name);
            if (p != null && (p.PropertyType == typeof(int) || p.PropertyType == typeof(int?)))
            {
                var v = p.GetValue(instance);
                return v is int i ? i : v as int?;
            }

            var f = t.GetField(name, System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic);
            if (f != null && (f.FieldType == typeof(int) || f.FieldType == typeof(int?)))
            {
                var v = f.GetValue(instance);
                return v is int i ? i : v as int?;
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    private static Stream? TryGetStreamFromResult(object? result)
    {
        if (result == null) return null;
        try
        {
            var t = result.GetType();

            // 常见：提供 GetResponseStream() 方法
            var mi = t.GetMethod("GetResponseStream", Type.EmptyTypes);
            if (mi != null && typeof(Stream).IsAssignableFrom(mi.ReturnType))
            {
                var v = mi.Invoke(result, Array.Empty<object>());
                if (v is Stream s1) return s1;
            }

            var props = t.GetProperties();
            foreach (var p in props)
            {
                if (!typeof(Stream).IsAssignableFrom(p.PropertyType)) continue;
                var v = p.GetValue(result);
                if (v is Stream s) return s;
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }
}
