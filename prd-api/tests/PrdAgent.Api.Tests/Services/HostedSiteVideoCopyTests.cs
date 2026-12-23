using System.Net;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using COSXML.CosException;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class HostedSiteVideoCopyTests
{
    private const string Source = "data/web-hosting/sites/0123456789abcdef0123456789abcdef/示例 #1.mp4";
    private const string Destination = "data/web-hosting/sites/0123456789abcdef0123456789abcdef/.versions/saved/示例 #1.mp4";
    private const string Cache = "public, max-age=3600";

    [Fact]
    public async Task CopyRequests_KeepMimeAndCacheAndEncodeSourceOnce()
    {
        using var cos = new TencentCosStorage("demo-media-123456", "ap-guangzhou", "test-id", "test-key",
            "https://assets.example.org", "data", null, false, null, NullLogger<TencentCosStorage>.Instance);
        var request = cos.BuildVideoCopyRequest(Source, Destination, "video/mp4", Cache);
        var headers = request.GetRequestHeaders();
        var escaped = string.Join("/", Source.Split('/').Select(Uri.EscapeDataString));
        Assert.Equal($"demo-media-123456.cos.ap-guangzhou.myqcloud.com/{escaped}", headers["x-cos-copy-source"]);
        Assert.Equal("Replaced", headers["x-cos-metadata-directive"]);
        Assert.Equal("video/mp4", headers["Content-Type"]);
        Assert.Equal(Cache, headers["Cache-Control"]);
        Assert.Equal("/" + Destination, request.RequestPath);

        using var r2 = new CloudflareR2Storage("test-account", "test-id", "test-key", "demo-media",
            "https://assets.example.org", "data", null, false, null, NullLogger<CloudflareR2Storage>.Instance);
        var copy = r2.BuildVideoCopyRequest(Source, Destination, "video/mp4", Cache);
        Assert.Equal("demo-media", copy.SourceBucket);
        Assert.Equal(copy.SourceBucket, copy.DestinationBucket);
        Assert.Equal(Source, copy.SourceKey);
        Assert.Equal(Destination, copy.DestinationKey);
        Assert.Equal("video/mp4", copy.ContentType);
        Assert.Equal(S3MetadataDirective.REPLACE, copy.MetadataDirective);
        Assert.Equal(Cache, copy.Headers.CacheControl);
        var transport = new CopyTransport();
        var config = CloudflareR2Storage.CreateClientConfig("test-account", "https://example.invalid");
        config.HttpClientFactory = new StubFactory(transport);
        config.MaxErrorRetry = 0;
        using var client = new AmazonS3Client("test-id", "test-key", config);
        await client.CopyObjectAsync(copy);
        Assert.Equal("demo-media/" + escaped, transport.Headers["x-amz-copy-source"].TrimStart('/'));
        Assert.Equal("REPLACE", transport.Headers["x-amz-metadata-directive"]);
        Assert.DoesNotContain("x-amz-tagging-directive", transport.Headers.Keys);
    }

    private sealed class StubFactory(HttpMessageHandler handler) : Amazon.Runtime.HttpClientFactory
    {
        public override bool UseSDKHttpClientCaching(IClientConfig clientConfig) => false;
        public override HttpClient CreateHttpClient(IClientConfig clientConfig) => new(handler);
    }

    private sealed class CopyTransport : HttpMessageHandler
    {
        public Dictionary<string, string> Headers { get; } = new(StringComparer.OrdinalIgnoreCase);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            foreach (var header in request.Headers.Where(h => h.Key.StartsWith("x-amz-copy-")
                || h.Key.EndsWith("-directive")))
                Headers[header.Key] = string.Join(",", header.Value);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("<CopyObjectResult><ETag>copy-receipt</ETag></CopyObjectResult>"),
            });
        }
    }

    [Fact]
    public async Task LocalCopy_ResolvesLegacySizeAndPreservesExistingTargetOnMismatch()
    {
        var dir = Directory.CreateTempSubdirectory("hosted-video-copy-");
        try
        {
            IAssetStorage storage = new LocalAssetStorage(dir.FullName);
            await Assert.ThrowsAsync<HostedCopySourceMissingException>(() =>
                storage.CopyVideoToKeyAsync(Source, Destination, 0, "video/mp4", CancellationToken.None));
            byte[] original = [0, 1, 2, 3, 255];
            await storage.UploadToKeyAsync(Source, original, "video/mp4", CancellationToken.None);
            Assert.Equal(original.LongLength,
                await storage.CopyVideoToKeyAsync(Source, Destination, 0, "video/mp4", CancellationToken.None));
            await storage.UploadToKeyAsync(Source, [9], "video/mp4", CancellationToken.None);
            await Assert.ThrowsAsync<IOException>(() =>
                storage.CopyVideoToKeyAsync(Source, Destination, original.LongLength, "video/mp4", CancellationToken.None));
            Assert.Equal(original, await storage.TryDownloadBytesAsync(Destination, CancellationToken.None));
            Assert.Empty(dir.GetFiles("*.partial", SearchOption.AllDirectories));
        }
        finally { dir.Delete(recursive: true); }
    }

    [Theory]
    [InlineData("old.png", 0, true)]
    [InlineData("docs/old.pdf", 0, true)]
    [InlineData("old.mp4", 0, true)]
    [InlineData("old.html", 0, false)]
    [InlineData("old.js", 0, false)]
    [InlineData("old.png", 1024, false)]
    [InlineData("old.png", StorageUploadParts.PartSize + 1, true)]
    public void ArchiveCopy_UnknownBinarySizeDoesNotTriggerBufferedDownload(string key, long size, bool copy)
        => Assert.Equal(copy, HostedSiteService.CopyInStorage(key, size));

    [Theory]
    [InlineData("head", false, "", 404, true)]
    [InlineData("head", true, "", 404, true)]
    [InlineData("head", false, "NotFound", 404, true)]
    [InlineData("head", true, "NotFound", 404, true)]
    [InlineData("head", false, "NoSuchBucket", 404, false)]
    [InlineData("head", false, "NotFound", 403, false)]
    [InlineData("copy", false, "NotFound", 404, false)]
    [InlineData("copy", false, "NoSuchKey", 404, true)]
    [InlineData("head", true, "NoSuchKey", 404, true)]
    [InlineData("copy", false, "NoSuchBucket", 404, false)]
    [InlineData("copy", true, "AccessDenied", 403, false)]
    [InlineData("copy", false, "Timeout", 408, false)]
    public async Task TeamCopy_OnlySkipsConfirmedMissingObjects(
        string operation, bool cos, string code, int status, bool missing)
    {
        Exception failure = cos
            ? new CosServerException(status, code) { errorCode = code }
            : new AmazonS3Exception(code, ErrorType.Sender, code, "test", (HttpStatusCode)status);
        var audit = new HostedVideoStorageAudit(null, NullLogger.Instance, "test", Destination);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        const string path = "demo.mp4";
        storage.Setup(x => x.BuildSiteKey("copy", path)).Returns(Destination);
        storage.Setup(x => x.CopyVideoToKeyAsync(Source, Destination, 0, "video/mp4", default, It.IsAny<string>()))
            .Returns(async () =>
            {
                await audit.SendAsync(operation, () => Task.FromException<CopyObjectResponse>(failure), default);
                return 1L;
            });
        var service = new HostedSiteService(null!, storage.Object, null!, null!, null!, null!, null!, null!,
            NullLogger<HostedSiteService>.Instance);
        var file = new HostedSiteFile { Path = path, CosKey = Source, MimeType = "video/mp4" };
        if (missing)
            Assert.Null(await service.TryCopyTeamAssetAsync(file, "copy", default));
        else
            Assert.Same(failure, await Record.ExceptionAsync(() => service.TryCopyTeamAssetAsync(file, "copy", default)));
        storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Theory]
    [InlineData("head", 404, true)]
    [InlineData("head", 403, false)]
    [InlineData("head", 500, false)]
    [InlineData("copy", 404, false)]
    public async Task Audit_OnlyTreatsReturnedHead404AsMissing(string operation, int status, bool missing)
    {
        var audit = new HostedVideoStorageAudit(null, NullLogger.Instance, "test", Destination);
        var cos = new COSXML.Model.Object.HeadObjectResult { httpCode = status };
        var r2 = new GetObjectMetadataResponse { HttpStatusCode = (HttpStatusCode)status };
        foreach (var reply in new object[] { cos, r2 })
        {
            var failure = await Record.ExceptionAsync(() => audit.SendAsync(operation, () => Task.FromResult(reply), default));
            if (missing) Assert.IsType<HostedCopySourceMissingException>(failure);
            else Assert.IsType<IOException>(failure);
        }
    }

    [Fact]
    public async Task Audit_RecordsProviderReceiptMissingEtagAndTimeoutWithoutKeysOrUploadIds()
    {
        var entries = new List<ApiRequestLog>();
        var logs = new Mock<IMongoCollection<ApiRequestLog>>();
        logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), It.IsAny<InsertOneOptions>(), It.IsAny<CancellationToken>()))
            .Callback<ApiRequestLog, InsertOneOptions, CancellationToken>((entry, _, _) => entries.Add(entry))
            .Returns(Task.CompletedTask);
        var audit = new HostedVideoStorageAudit(logs.Object, NullLogger.Instance, "cloudflare-r2", Destination);
        var response = new InitiateMultipartUploadResponse
        {
            HttpStatusCode = HttpStatusCode.OK, UploadId = "never-log-upload-id",
            ResponseMetadata = new ResponseMetadata { RequestId = "storage-request-1" },
        };
        await audit.SendAsync("init", () => Task.FromResult(response), CancellationToken.None);
        await Assert.ThrowsAsync<IOException>(() => audit.SendAsync("copy",
            () => Task.FromResult(new CopyObjectResponse { HttpStatusCode = HttpStatusCode.OK }), CancellationToken.None));
        await Assert.ThrowsAsync<TimeoutException>(() => audit.SendAsync("part",
            () => Task.FromException<UploadPartResponse>(new TimeoutException("never-log-timeout-body")), CancellationToken.None, 3));
        Assert.Equal(3, entries.Count);
        Assert.Equal("completed", entries[0].Status);
        Assert.Contains("storage-request-1", entries[0].ResponseBody);
        Assert.Equal("invalid_response", entries[1].ErrorCode);
        Assert.Equal("timeout", entries[2].Status);
        Assert.Contains("\"part\":3", entries[2].ResponseBody);
        Assert.All(entries, entry =>
        {
            Assert.Equal(entries[0].RequestId, entry.RequestId);
            Assert.Equal("0123456789abcdef0123456789abcdef", entry.SessionId);
            Assert.DoesNotContain("never-log", entry.ResponseBody);
            Assert.DoesNotContain("web-hosting/sites/", entry.ResponseBody);
        });
    }
}
