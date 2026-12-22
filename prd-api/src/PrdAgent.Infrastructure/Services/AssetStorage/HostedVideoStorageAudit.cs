using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Amazon.Runtime;
using Amazon.S3.Model;
using COSXML.CosException;
using COSXML.Model;
using COSXML.Model.Object;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>每次 SDK 操作写一条出站请求日志。只保留对象指纹和白名单响应字段。</summary>
internal sealed class HostedVideoStorageAudit(
    IMongoCollection<ApiRequestLog>? logs, ILogger logger, string provider, string key)
{
    private readonly string _trace = Activity.Current?.TraceId.ToString() ?? Guid.NewGuid().ToString("N");
    private readonly string _fingerprint = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..24];
    private readonly string? _site = key.Split('/').FirstOrDefault(part => Guid.TryParseExact(part, "N", out _));

    internal async Task<T> SendAsync<T>(string operation, Func<Task<T>> send,
        CancellationToken ct, int? part = null) where T : class
    {
        var started = DateTime.UtcNow;
        T reply;
        try { reply = await send(); }
        catch (Exception ex)
        {
            await RecordAsync(operation, started, part, null, ex, ct.IsCancellationRequested);
            // HEAD 查询源对象没有正文，SDK 可能只给出 NotFound。写入阶段的 404 不能这样归类。
            if (ex is CosServerException { statusCode: 404 } cos && MissingSource(operation, cos.errorCode)
                || ex is AmazonServiceException { StatusCode: System.Net.HttpStatusCode.NotFound } s3
                   && MissingSource(operation, s3.ErrorCode))
                throw new HostedCopySourceMissingException(ex);
            throw;
        }
        var accepted = await RecordAsync(operation, started, part, reply, null, false);
        // 部分 COS SDK 对 HEAD 只返回结果，不抛异常。先保留响应审计，再与异常路径统一判定。
        if (operation == "head" && reply is (CosResult { httpCode: 404 }
            or AmazonWebServiceResponse { HttpStatusCode: System.Net.HttpStatusCode.NotFound }))
            throw new HostedCopySourceMissingException(new FileNotFoundException("查询源文件返回 404"));
        if (!accepted)
            throw new IOException("视频存储结果未能确认，请稍后重试");
        return reply;
    }

    private static bool MissingSource(string operation, string? code) => operation switch
    {
        "head" => code is null or "" or "NotFound" or "NoSuchKey",
        "copy" => code == "NoSuchKey",
        _ => false
    };

    private async Task<bool> RecordAsync(string operation, DateTime started, int? part,
        object? response, Exception? error, bool cancelled)
    {
        var cos = response as CosResult;
        var s3 = response as AmazonWebServiceResponse;
        var cosFailure = error as CosServerException;
        var s3Failure = error as AmazonServiceException;
        string? Header(string name) => cos?.responseHeaders?.FirstOrDefault(h =>
            h.Key.Equals(name, StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
        var status = cos?.httpCode ?? (int?)s3?.HttpStatusCode ?? cosFailure?.statusCode ?? (int?)s3Failure?.StatusCode;
        var size = s3?.ContentLength ?? (long.TryParse(Header("Content-Length"), out var length) ? length : (long?)null);
        var field = operation switch { "init" => "uploadId", "head" => "contentLength", "abort" => null, _ => "etag" };
        string? value = response switch
        {
            InitiateMultipartUploadResponse r => r.UploadId,
            InitMultipartUploadResult r => r.initMultipartUpload?.uploadId,
            UploadPartResponse r => r.ETag,
            UploadPartResult r => r.eTag,
            CompleteMultipartUploadResponse r => r.ETag,
            CompleteMultipartUploadResult r => r.completeResult?.eTag,
            CopyObjectResponse r => r.ETag,
            CopyObjectResult r => r.copyObject?.eTag,
            _ => null,
        };
        var state = field == null ? "unused" : response == null ? "missing" :
            field == "contentLength" ? size is > 0 ? "valid" : "invalid" :
            value == null ? "null" : value.Length == 0 ? "empty" : string.IsNullOrWhiteSpace(value) ? "blank" : "valid";
        var outcome = cancelled ? "cancelled" : error is TimeoutException or OperationCanceledException ? "timeout" :
            status is null or 0 ? "no_response" : error != null || status is < 200 or >= 300 ? "rejected" :
            state is "valid" or "unused" ? "complete" : "invalid_response";
        var ok = outcome == "complete";
        var row = JsonSerializer.SerializeToElement(new
        {
            resource = operation == "copy" ? "copy" : "mp4", status, outcome,
            elapsed = (int)(DateTime.UtcNow - started).TotalMilliseconds,
            requestId = Header("x-cos-request-id") ?? s3?.ResponseMetadata?.RequestId ?? cosFailure?.requestId ?? s3Failure?.RequestId,
            type = (Header("Content-Type") ?? (s3 as GetObjectMetadataResponse)?.Headers.ContentType)?.Split(';')[0],
            code = cosFailure?.errorCode ?? s3Failure?.ErrorCode ?? error?.GetType().Name,
            reason = cosFailure?.errorMessage ?? cosFailure?.statusMessage ?? s3Failure?.Message ?? cos?.httpMessage,
        });
        var receipt = FilmStorageAudit.ReadReceipt(row, _trace, "hosted-video") with
        {
            Method = operation switch { "init" or "complete" => "POST", "head" => "HEAD", "abort" => "DELETE", _ => "PUT" },
            Bytes = size,
        };
        var log = new ApiRequestLog
        {
            Id = Guid.NewGuid().ToString("N"), RequestId = _trace, SessionId = _site,
            AppName = "web-hosting", AppId = "web-hosting", ClientType = "server", Direction = "outbound", UserId = "system",
            Method = receipt.Method, Path = "/web-hosting/video/" + operation, TargetHost = provider,
            ApiSummary = "web-hosting.video." + operation, StartedAt = started, EndedAt = receipt.At,
            DurationMs = receipt.ElapsedMs, StatusCode = receipt.Status ?? 0, ResponseContentType = receipt.Type,
            Status = ok ? "completed" : outcome == "timeout" ? "timeout" : "failed",
            ErrorCode = ok ? null : receipt.Code ?? outcome,
            ResponseBody = JsonSerializer.Serialize(new
            {
                provider, operation, part, keyFingerprint = _fingerprint, receipt, received = receipt.Status.HasValue,
                field, state, fieldLength = value?.Length, retries = cos?.retryTimes,
                build = typeof(HostedVideoStorageAudit).Assembly.GetName().Version?.ToString(),
                instance = Environment.MachineName, evidenceLimit = 160, bodyOmitted = "metadata only",
                recovery = ok ? "proceed" : "reject",
            }),
        };
        if (logs != null)
            await FilmStorageAudit.TryRecordAsync(receipt, logger, token => logs.InsertOneAsync(log, cancellationToken: token));
        else
            logger.LogError("网页视频存储审计未配置 trace={Trace} operation={Operation}", _trace, operation);
        return ok;
    }
}
