using System.Security.Cryptography;
using Amazon;
using Amazon.S3;
using Amazon.S3.Model;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>
/// Cloudflare R2 资产存储（S3 兼容 API）。
/// 复用 TencentCosStorage 的 key 组织体系（domain/type/sha.ext）。
/// </summary>
public sealed class CloudflareR2Storage : IAssetStorage, IDisposable
{
    private readonly string _bucket;
    private readonly string _publicBaseUrl;
    private readonly string _prefix;
    private readonly ILogger<CloudflareR2Storage> _logger;
    private readonly bool _enableSafeDelete;
    private readonly string[] _safeDeleteAllowPrefixes;

    private readonly AmazonS3Client _s3;
    internal IMongoCollection<ApiRequestLog>? VideoLogs { private get; set; }
    private bool _disposed;

    public CloudflareR2Storage(
        string accountId,
        string accessKeyId,
        string secretAccessKey,
        string bucket,
        string? publicBaseUrl,
        string? prefix,
        string? endpoint,
        bool enableSafeDelete,
        IEnumerable<string>? safeDeleteAllowPrefixes,
        ILogger<CloudflareR2Storage> logger)
    {
        var aid = (accountId ?? string.Empty).Trim();
        var akid = (accessKeyId ?? string.Empty).Trim();
        var sk = (secretAccessKey ?? string.Empty).Trim();
        _bucket = (bucket ?? string.Empty).Trim();
        _logger = logger;

        if (string.IsNullOrWhiteSpace(aid)) throw new ArgumentException("R2:AccountId 不能为空", nameof(accountId));
        if (string.IsNullOrWhiteSpace(akid)) throw new ArgumentException("R2:AccessKeyId 不能为空", nameof(accessKeyId));
        if (string.IsNullOrWhiteSpace(sk)) throw new ArgumentException("R2:SecretAccessKey 不能为空", nameof(secretAccessKey));
        if (string.IsNullOrWhiteSpace(_bucket)) throw new ArgumentException("R2:Bucket 不能为空", nameof(bucket));

        _prefix = NormalizePrefix(prefix);

        // publicBaseUrl 必须配置（R2 无默认公开域名）
        var rawUrl = (publicBaseUrl ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(rawUrl))
        {
            // 降级为 r2.dev 子域名（需要在 Cloudflare 控制台开启）
            _publicBaseUrl = $"https://{_bucket}.{aid}.r2.dev";
            _logger.LogWarning("R2_PUBLIC_BASE_URL 未设置，降级为 r2.dev 子域名：{Url}（需在 Cloudflare 控制台开启公开访问）", _publicBaseUrl);
        }
        else
        {
            if (!rawUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !rawUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                rawUrl = "https://" + rawUrl;
            _publicBaseUrl = rawUrl.TrimEnd('/');
        }

        _enableSafeDelete = enableSafeDelete;
        _safeDeleteAllowPrefixes = NormalizeSafeDeleteAllowPrefixes(safeDeleteAllowPrefixes, _prefix);

        // R2 S3 兼容 endpoint: https://{accountId}.r2.cloudflarestorage.com
        _s3 = new AmazonS3Client(akid, sk, CreateClientConfig(aid, endpoint));
    }

    public void Dispose()
    {
        _disposed = true;
        _s3.Dispose();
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

        // 去重
        var existed = await ExistsAsync(key, ct).ConfigureAwait(false);
        if (!existed)
        {
            await UploadBytesInternalAsync(key, bytes, safeMime, ct).ConfigureAwait(false);
        }

        var url = BuildPublicUrl(key);
        return new StoredAsset(sha, url, bytes.LongLength, safeMime, key) { CreatedNew = !existed };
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
        if (string.IsNullOrWhiteSpace(sha) || sha.Length < 16) return null;

        var d = string.IsNullOrWhiteSpace(domain) ? null : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? null : AppDomainPaths.NormType(type);

        var exts = CandidateExtensions(d, t);
        foreach (var ext in exts)
        {
            if (!string.IsNullOrWhiteSpace(d) && !string.IsNullOrWhiteSpace(t))
            {
                var key = BuildObjectKey(d!, t!, sha, ext);
                var bytes = await TryDownloadBytesAsync(key, ct).ConfigureAwait(false);
                if (bytes != null && bytes.Length > 0) return (bytes, ExtToMime(ext));
            }
        }
        return null;
    }

    public async Task DeleteByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
    {
        ThrowIfDisposed();
        var sha = (sha256 ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(sha) || sha.Length < 16) return;

        var d = string.IsNullOrWhiteSpace(domain) ? null : AppDomainPaths.NormDomain(domain);
        var t = string.IsNullOrWhiteSpace(type) ? null : AppDomainPaths.NormType(type);

        var exts = CandidateExtensions(d, t);
        foreach (var ext in exts)
        {
            try
            {
                if (!string.IsNullOrWhiteSpace(d) && !string.IsNullOrWhiteSpace(t))
                {
                    var key = BuildObjectKey(d!, t!, sha, ext);
                    await DeleteByKeyAsync(key, ct).ConfigureAwait(false);
                }
            }
            catch (Exception ex)
            {
                if (ext == "mp4"
                    && string.Equals(d, AppDomainPaths.DomainVideoAgent, StringComparison.Ordinal)
                    && string.Equals(t, AppDomainPaths.TypeVideo, StringComparison.Ordinal))
                {
                    throw;
                }
                _logger.LogWarning(ex, "R2 deleteBySha failed. sha={Sha}", sha);
            }
        }
    }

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

    // 当前 R2 桶直接提供已发布网页。签名不能阻止同一对象通过公开域名读取，故不提供私密视频预览。
    public bool SupportsPrivateHostedVideoPreview => false;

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

    public async Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        try
        {
            var resp = await _s3.GetObjectAsync(_bucket, k, ct).ConfigureAwait(false);
            await using var stream = resp.ResponseStream;
            using var ms = new MemoryStream();
            await stream.CopyToAsync(ms, ct).ConfigureAwait(false);
            return ms.ToArray();
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    public async Task<AssetReadHandle?> TryOpenReadByKeyAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        try
        {
            var resp = await _s3.GetObjectAsync(_bucket, k, ct).ConfigureAwait(false);
            var mime = string.IsNullOrWhiteSpace(resp.Headers?.ContentType)
                ? "application/octet-stream"
                : resp.Headers.ContentType;
            long? length = resp.ContentLength > 0 ? resp.ContentLength : null;
            return new AssetReadHandle(new S3ResponseOwnedStream(resp), mime, length);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    private sealed class S3ResponseOwnedStream : Stream
    {
        private readonly GetObjectResponse _response;
        private readonly Stream _inner;

        public S3ResponseOwnedStream(GetObjectResponse response)
        {
            _response = response;
            _inner = response.ResponseStream;
        }

        public override bool CanRead => _inner.CanRead;
        public override bool CanSeek => _inner.CanSeek;
        public override bool CanWrite => false;
        public override long Length => _response.ContentLength > 0 ? _response.ContentLength : _inner.Length;
        public override long Position
        {
            get => _inner.Position;
            set => _inner.Position = value;
        }

        public override void Flush() => _inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, count);
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
            => _inner.ReadAsync(buffer, offset, count, cancellationToken);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            => _inner.ReadAsync(buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => _inner.Seek(offset, origin);
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _inner.Dispose();
                _response.Dispose();
            }
            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            await _inner.DisposeAsync().ConfigureAwait(false);
            _response.Dispose();
            await base.DisposeAsync().ConfigureAwait(false);
        }
    }

    public async Task<bool> ExistsAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        try
        {
            await _s3.GetObjectMetadataAsync(_bucket, k, ct).ConfigureAwait(false);
            return true;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return false;
        }
    }

    public async Task UploadToKeyAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        await UploadBytesInternalAsync(NormalizeKey(key), bytes, contentType, ct, cacheControl).ConfigureAwait(false);
    }

    public async Task UploadStreamToKeyAsync(string key, Stream source, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);
        var init = new InitiateMultipartUploadRequest
        {
            BucketName = _bucket, Key = k, ContentType = NormalizeSignedContentType(contentType),
        };
        if (!string.IsNullOrWhiteSpace(cacheControl)) init.Headers.CacheControl = cacheControl.Trim();
        var audit = new HostedVideoStorageAudit(VideoLogs, _logger, "cloudflare-r2", k);
        var started = await audit.SendAsync("init", () => _s3.InitiateMultipartUploadAsync(init, ct), ct);
        var uploadId = started.UploadId;
        try
        {
            var parts = new List<PartETag>();
            await StorageUploadParts.WriteAsync(source, length, async (number, bytes, token) =>
            {
                using var input = new MemoryStream(bytes, writable: false);
                var part = await audit.SendAsync("part", () => _s3.UploadPartAsync(new UploadPartRequest
                {
                    BucketName = _bucket, Key = k, UploadId = uploadId, PartNumber = number,
                    InputStream = input, PartSize = bytes.Length, UseChunkEncoding = false,
                    DisablePayloadSigning = false, DisableDefaultChecksumValidation = true,
                }, token), token, number);
                parts.Add(new PartETag(number, part.ETag));
            }, ct);
            await audit.SendAsync("complete", () => _s3.CompleteMultipartUploadAsync(new CompleteMultipartUploadRequest
            {
                BucketName = _bucket, Key = k, UploadId = uploadId, PartETags = parts,
            }, ct), ct);
        }
        catch
        {
            try
            {
                await audit.SendAsync("abort", () =>
                    _s3.AbortMultipartUploadAsync(_bucket, k, uploadId, CancellationToken.None), CancellationToken.None);
            }
            catch (Exception ex) { _logger.LogWarning("清理视频分片失败 {Error}", ex.GetType().Name); }
            throw;
        }
    }

    internal CopyObjectRequest BuildVideoCopyRequest(string sourceKey, string destinationKey,
        string contentType, string? cacheControl)
    {
        // SDK 对源对象路径做 URL 编码，输入必须保持原始 key。
        var request = new CopyObjectRequest
        {
            SourceBucket = _bucket, SourceKey = NormalizeKey(sourceKey),
            DestinationBucket = _bucket, DestinationKey = NormalizeKey(destinationKey),
            MetadataDirective = S3MetadataDirective.REPLACE,
            ContentType = NormalizeSignedContentType(contentType),
        };
        if (!string.IsNullOrWhiteSpace(cacheControl)) request.Headers.CacheControl = cacheControl.Trim();
        // AWSSDK.S3 3.x 默认给 CopyObject 加 COPY 标签指令，R2 不支持对象标签。
        ((Amazon.Runtime.Internal.IAmazonWebServiceRequest)request).AddBeforeRequestHandler((_, args) =>
        {
            if (args is Amazon.Runtime.WebServiceRequestEventArgs sending)
                sending.Headers.Remove("x-amz-tagging-directive");
        });
        return request;
    }

    public async Task<long> CopyVideoToKeyAsync(string sourceKey, string destinationKey, long length, string contentType,
        CancellationToken ct, string? cacheControl = null)
    {
        ThrowIfDisposed();
        var request = BuildVideoCopyRequest(sourceKey, destinationKey, contentType, cacheControl);
        var audit = new HostedVideoStorageAudit(VideoLogs, _logger, "cloudflare-r2", destinationKey);
        if (length == 0)
            length = (await audit.SendAsync("head", () =>
                _s3.GetObjectMetadataAsync(_bucket, request.SourceKey, ct), ct)).ContentLength;
        if (length <= 0) throw new IOException("视频源文件不可用，请检查原文件后重试");
        await audit.SendAsync("copy", () => _s3.CopyObjectAsync(request, ct), ct);
        return length;
    }

    public string BuildUrlForKey(string key)
    {
        return BuildPublicUrl(NormalizeKey(key));
    }

    /// <summary>
    /// 逻辑 key 套上**本桶**的前缀再拼地址。跨站搬来的 key 带的是源站前缀，
    /// 调用方已经剥掉，这里补本站那一份（DS31）。
    /// </summary>
    public string BuildUrlForLogicalKey(string logicalKey)
    {
        var k = NormalizeKey(logicalKey);
        return BuildPublicUrl(string.IsNullOrWhiteSpace(_prefix) ? k : $"{_prefix}/{k}");
    }

    public async Task DeleteByKeyAsync(string key, CancellationToken ct)
    {
        ThrowIfDisposed();
        var k = NormalizeKey(key);

        if (!IsSafeDeleteAllowed(k, out var reason))
        {
            _logger.LogWarning("R2 delete blocked. bucket={Bucket} key={Key} reason={Reason}", _bucket, k, reason);
            throw new InvalidOperationException("R2 删除被安全策略拦截：仅允许受保护的单对象键，或启用受控删除并命中白名单前缀");
        }

        try
        {
            await _s3.DeleteObjectAsync(_bucket, k, ct).ConfigureAwait(false);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            // ignore
        }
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

    // ========================== Private ==========================

    private async Task UploadBytesInternalAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
    {
        if (bytes == null || bytes.Length == 0) throw new ArgumentException("bytes empty", nameof(bytes));
        var putReq = CreatePutObjectRequest(_bucket, key, bytes, contentType, cacheControl);
        try
        {
            await _s3.PutObjectAsync(putReq, ct).ConfigureAwait(false);
        }
        finally
        {
            putReq.InputStream.Dispose();
        }
    }

    internal static AmazonS3Config CreateClientConfig(string accountId, string? endpoint)
    {
        var ep = (endpoint ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(ep))
            ep = $"https://{accountId}.r2.cloudflarestorage.com";

        return new AmazonS3Config
        {
            ServiceURL = ep,
            ForcePathStyle = true,
            AuthenticationRegion = "auto",
            Timeout = TimeSpan.FromSeconds(120),
        };
    }

    internal static PutObjectRequest CreatePutObjectRequest(
        string bucket,
        string key,
        byte[] bytes,
        string? contentType,
        string? cacheControl)
    {
        var request = new PutObjectRequest
        {
            BucketName = bucket,
            Key = key,
            InputStream = new MemoryStream(bytes, writable: false),
            // MediaRecorder 会产出 audio/mp4;codecs=mp4a.40.2。R2 的 S3 兼容端点
            // 会重写这类带参数的 Content-Type，导致服务端验签所见 header 与 SDK
            // 签名输入不一致。对象类型只需要规范 media type；编码信息由容器自身携带。
            ContentType = NormalizeSignedContentType(contentType),
            // R2 的 S3 兼容端点对真实录音大小的 UNSIGNED-PAYLOAD 请求会偶发返回
            // SignatureDoesNotMatch。固定使用带 Content-Length 的完整 SigV4 payload
            // 签名，并禁用 aws-chunked，避免小探针成功而实际音频归档失败。
            DisablePayloadSigning = false,
            DisableDefaultChecksumValidation = true,
            UseChunkEncoding = false,
        };
        request.Headers.ContentLength = bytes.LongLength;
        var cc = (cacheControl ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(cc)) request.Headers.CacheControl = cc;
        return request;
    }

    internal static string NormalizeSignedContentType(string? contentType)
    {
        var trimmed = (contentType ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
            return "application/octet-stream";
        var parameterIndex = trimmed.IndexOf(';');
        return (parameterIndex >= 0 ? trimmed[..parameterIndex] : trimmed).Trim().ToLowerInvariant();
    }

    private string BuildPublicUrl(string key)
    {
        var parts = key.Split('/', StringSplitOptions.RemoveEmptyEntries);
        for (var i = 0; i < parts.Length; i++)
            parts[i] = Uri.EscapeDataString(parts[i]);
        return $"{_publicBaseUrl}/{string.Join('/', parts)}";
    }

    private string BuildObjectKey(string domain, string type, string sha, string ext)
    {
        var d = AppDomainPaths.NormDomain(domain);
        var t = AppDomainPaths.NormType(type);
        var s = (sha ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("sha empty", nameof(sha));
        var e = (ext ?? string.Empty).Trim().TrimStart('.').ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(e)) e = "png";

        var sid = Sha256HexToBase32Lower128(s);
        var rel = $"{d}/{t}/{sid}.{e}";
        if (string.IsNullOrWhiteSpace(_prefix)) return rel;
        return $"{_prefix}/{rel}";
    }

    private static string NormalizeKey(string key)
    {
        var k = (key ?? string.Empty).Trim().TrimStart('/');
        if (string.IsNullOrWhiteSpace(k)) throw new ArgumentException("key empty", nameof(key));
        return k;
    }

    private static string NormalizePrefix(string? prefix)
    {
        var p = (prefix ?? string.Empty).Trim().Trim('/');
        if (p.EndsWith("/assets", StringComparison.OrdinalIgnoreCase))
            p = p[..^"/assets".Length].TrimEnd('/');
        if (string.Equals(p, "assets", StringComparison.OrdinalIgnoreCase))
            p = string.Empty;
        return p.ToLowerInvariant();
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
        var bytes = Convert.FromHexString(s);
        if (bytes.Length != 32) throw new ArgumentException("sha256 hex must be 32 bytes", nameof(shaHex));
        return Base32LowerNoPadding(bytes.AsSpan(0, 16));
    }

    private static string Base32LowerNoPadding(ReadOnlySpan<byte> data)
    {
        const string alphabet = "abcdefghijklmnopqrstuvwxyz234567";
        if (data.IsEmpty) return string.Empty;
        var outputLen = (data.Length * 8 + 4) / 5;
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
            // 兜底 .bin（不再用 .png）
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
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "wav" => "audio/wav",
            "aac" => "audio/aac",
            "ogg" => "audio/ogg",
            "flac" => "audio/flac",
            "weba" => "audio/webm",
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
        if (_disposed) throw new ObjectDisposedException(nameof(CloudflareR2Storage));
    }

    // ========================== 安全删除（与 TencentCosStorage 同等策略） ==========================

    private bool IsSafeDeleteAllowed(string normalizedKey, out string reason)
    {
        if (IsItTestKey(normalizedKey)) { reason = "_it"; return true; }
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
        if (!_enableSafeDelete) { reason = "disabled"; return false; }
        if (_safeDeleteAllowPrefixes.Length == 0) { reason = "empty_allowlist"; return false; }

        var rel = StripConfiguredPrefix(normalizedKey, _prefix);
        foreach (var p in _safeDeleteAllowPrefixes)
        {
            if (rel.StartsWith(p + "/", StringComparison.Ordinal)) { reason = "whitelist"; return true; }
        }
        reason = "not_whitelisted";
        return false;
    }

    private static bool IsItTestKey(string key)
    {
        var k = (key ?? string.Empty).Trim().Replace('\\', '/');
        return k.StartsWith("_it/", StringComparison.OrdinalIgnoreCase) ||
               k.Contains("/_it/", StringComparison.OrdinalIgnoreCase);
    }

    private static string StripConfiguredPrefix(string key, string prefix)
    {
        var k = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var p = (prefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (string.IsNullOrWhiteSpace(p)) return k;
        var pre = p + "/";
        if (k.StartsWith(pre, StringComparison.OrdinalIgnoreCase)) return k[pre.Length..];
        return k;
    }

    private static string[] NormalizeSafeDeleteAllowPrefixes(IEnumerable<string>? allowPrefixes, string prefix)
    {
        if (allowPrefixes == null) return Array.Empty<string>();
        var list = new List<string>();
        foreach (var raw in allowPrefixes)
        {
            var s = (raw ?? string.Empty).Trim().Replace('\\', '/').Trim().Trim('/');
            if (string.IsNullOrWhiteSpace(s)) continue;
            s = StripConfiguredPrefix(s, prefix).Trim().Trim('/');
            if (string.IsNullOrWhiteSpace(s)) continue;
            var parts = s.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length != 2) continue;
            try
            {
                var d = AppDomainPaths.NormDomain(parts[0]);
                var t = AppDomainPaths.NormType(parts[1]);
                list.Add($"{d}/{t}");
            }
            catch { /* ignore invalid */ }
        }
        return list.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToArray();
    }
}
