using System.IO.Compression;
using System.Net;
using System.Text.Json;
using Amazon.Runtime;
using Amazon.S3;
using COSXML.CosException;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Controllers.Api.MarketplaceSkills;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class MarketplaceArchiveReaderTests
{
    private readonly Mock<IAssetStorage> _storage = new(MockBehavior.Strict);
    private readonly Mock<IHttpClientFactory> _http = new(MockBehavior.Strict);
    private readonly Mock<ICacheManager> _cache = new();
    private readonly Mock<IMongoCollection<ApiRequestLog>> _logs = new();
    private readonly List<ApiRequestLog> _saved = new();
    private readonly MarketplaceSkill _item = new() { Id = "a", ZipKey = "marketplace-skills/a/s.zip", Version = "1" };

    private MarketplaceArchiveReader Reader() => new(_storage.Object, _http.Object, _cache.Object,
        NullLogger<MarketplaceArchiveReader>.Instance, Mock.Of<IHostApplicationLifetime>(), _logs.Object,
        Mock.Of<IHttpContextAccessor>());

    public MarketplaceArchiveReaderTests()
    {
        _logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), null, It.IsAny<CancellationToken>()))
            .Callback<ApiRequestLog, InsertOneOptions?, CancellationToken>((log, _, _) => _saved.Add(log)).Returns(Task.CompletedTask);
        var shared = new Dictionary<string, byte[]>();
        _cache.Setup(c => c.GetAsync<byte[]>(It.IsAny<string>())).ReturnsAsync((string key) => shared.GetValueOrDefault(key));
        _cache.Setup(c => c.SetAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<TimeSpan?>()))
            .Callback<string, byte[], TimeSpan?>((key, bytes, _) => shared[key] = bytes).Returns(Task.CompletedTask);
    }

    private static byte[] Pack(string text = "月报")
    {
        using var stream = new MemoryStream();
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Create, true))
        {
            using var writer = new StreamWriter(archive.CreateEntry("skill/SKILL.md", CompressionLevel.NoCompression).Open());
            writer.Write(text);
        }
        return stream.ToArray();
    }

    [Fact]
    public async Task Publish_PrimesOtherInstances_StillChecksVisibilityAndRelease()
    {
        var bytes = Pack();
        _item.ZipSizeBytes = bytes.Length;
        _item.ContentUpdatedAt = DateTime.UtcNow;
        using var publisher = Reader();
        await publisher.PrimeAsync(_item, bytes);
        using var reader = Reader();
        _item.UpdatedAt = DateTime.UtcNow.AddDays(1);
        Assert.Equal(bytes, await reader.ReadAsync(_item, default));
        _item.IsPublic = false;
        await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadAsync(_item, default));
        _item.IsPublic = true;
        _item.ZipUrl = "https://example.org/other";
        await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadAsync(_item, default));
        _item.ZipUrl = "";
        _item.ContentUpdatedAt = _item.ContentUpdatedAt.Value.AddSeconds(2);
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(Pack("进展"));
        Assert.Equal("进展", ReadingSkills.ReadGuide(await reader.ReadAsync(_item, default)));
        Assert.False(reader.RecentlyDegraded);
        _storage.VerifyAll();
        _http.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task SameBucket_OneColdRead_OneCallerCanLeave_WithoutInterruptingOthers()
    {
        _item.ZipUrl = "https://cdn.example.org/" + _item.ZipKey;
        _storage.Setup(x => x.BuildUrlForKey(_item.ZipKey)).Returns(_item.ZipUrl);
        var gate = new TaskCompletionSource<byte[]?>(TaskCreationOptions.RunContinuationsAsynchronously);
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).Returns(gate.Task);
        using var reader = Reader();
        using var cts = new CancellationTokenSource();
        var first = reader.ReadAsync(_item, cts.Token);
        var others = Enumerable.Range(0, 16).Select(_ => reader.ReadAsync(_item, default)).ToArray();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        var bytes = Pack();
        gate.SetResult(bytes);
        foreach (var zip in await Task.WhenAll(others)) Assert.Equal(bytes, zip);
        Assert.Equal(bytes, await reader.ReadAsync(_item, default));
        _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
        _http.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task SharedCacheOffline_StillReadsExactlyOnce()
    {
        _cache.Setup(c => c.GetAsync<byte[]>(It.IsAny<string>())).ThrowsAsync(new TimeoutException());
        _cache.Setup(c => c.SetAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<TimeSpan?>())).ThrowsAsync(new TimeoutException());
        var bytes = Pack();
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(bytes);
        using var reader = Reader();
        for (var i = 0; i < 3; i++) Assert.Equal(bytes, await reader.ReadAsync(_item, default));
        Assert.True(reader.RecentlyDegraded);
        _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task RejectsDamagedOrWrongRelease_DoesNotCacheFailuresOrRepeatSourceRequest()
    {
        var bytes = Pack();
        _storage.SetupSequence(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new byte[] { 1, 2, 3 }).ReturnsAsync(bytes).ReturnsAsync(bytes);
        using var reader = Reader();
        await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadAsync(_item, default));
        _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
        Assert.Equal(bytes, await reader.ReadAsync(_item, default));
        _item.ZipKey = $"marketplace-skills/a/{new string('a', 64)}/s.zip";
        await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadAsync(_item, default));
        _cache.Verify(c => c.SetAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<TimeSpan?>()), Times.Once);
    }

    private sealed class Remote(byte[] bytes, HttpStatusCode status) : HttpMessageHandler
    {
        public int Requests { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests++;
            return Task.FromResult(new HttpResponseMessage(status) { Content = new ByteArrayContent(bytes) });
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.OK)]
    [InlineData(HttpStatusCode.BadGateway)]
    [InlineData(HttpStatusCode.Redirect)]
    public async Task ForeignObject_UsesSafeClientOnce_PerRelease_IncludingHttpFailures(HttpStatusCode status)
    {
        var zip = Pack("目标");
        _item.ZipUrl = "https://cdn.example.org/" + _item.ZipKey;
        _storage.Setup(x => x.BuildUrlForKey(_item.ZipKey)).Returns("/local-assets/" + _item.ZipKey);
        var remote = new Remote(zip, status);
        _http.Setup(c => c.CreateClient("SafeOutbound")).Returns(() => new HttpClient(remote, false));
        using var reader = Reader();
        if (status == HttpStatusCode.OK)
        {
            using var next = Reader();
            foreach (var instance in new[] { reader, reader, next, next })
                Assert.Equal("目标", ReadingSkills.ReadGuide(await instance.ReadAsync(_item, default)));
        }
        else
        {
            var error = await Assert.ThrowsAsync<HttpRequestException>(() => reader.ReadAsync(_item, default));
            Assert.Equal(status, error.StatusCode);
        }
        var log = Assert.Single(_saved);
        Assert.Equal((int)status, log.StatusCode);
        Assert.Equal(status == HttpStatusCode.OK ? "completed" : "failed", log.Status);
        Assert.DoesNotContain("目标", log.ResponseBody);
        Assert.Equal(1, remote.Requests);
        _storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Theory]
    [InlineData(nameof(CosClientException))]
    [InlineData(nameof(CosServerException))]
    [InlineData(nameof(AmazonS3Exception))]
    [InlineData(nameof(AmazonClientException))]
    [InlineData(nameof(UnauthorizedAccessException))]
    [InlineData(nameof(TimeoutException))]
    public async Task SameBucket_ReportsOriginalStorageFailureAndReturnsReadableErrorOnce(string kind)
    {
        const string detail = "private-storage-detail";
        Exception cause = kind switch
        {
            nameof(CosClientException) => new CosClientException(1, detail),
            nameof(CosServerException) => new CosServerException(403, detail),
            nameof(AmazonS3Exception) => new AmazonS3Exception(detail),
            nameof(AmazonClientException) => new AmazonClientException(detail),
            nameof(UnauthorizedAccessException) => new UnauthorizedAccessException(detail),
            _ => new TimeoutException(detail)
        };
        _item.ZipUrl = "https://cdn.example.org/" + _item.ZipKey;
        _storage.Setup(x => x.BuildUrlForKey(_item.ZipKey)).Returns(_item.ZipUrl);
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).ThrowsAsync(cause);
        using var reader = Reader();
        var error = await Assert.ThrowsAsync<IOException>(() => reader.ReadAsync(_item, default));
        Assert.Same(cause, error.InnerException);
        Assert.DoesNotContain(detail, error.Message);
        var audit = Assert.Single(_saved);
        Assert.Equal("storage_failed", audit.ErrorCode);
        Assert.Contains($"\"errorType\":\"{kind}\"", audit.ResponseBody);
        Assert.DoesNotContain(detail, audit.ResponseBody);
        _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
        _cache.Verify(c => c.SetAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<TimeSpan?>()), Times.Never);
        _http.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task SameBucket_StopsWaitingEvenWhenTheRunningSdkIgnoresCancellation()
    {
        _item.ZipUrl = "https://cdn.example.org/" + _item.ZipKey;
        _storage.Setup(x => x.BuildUrlForKey(_item.ZipKey)).Returns(_item.ZipUrl);
        var gate = new TaskCompletionSource<byte[]?>(TaskCreationOptions.RunContinuationsAsynchronously);
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).Returns(gate.Task);
        using var ct = new CancellationTokenSource();
        var read = MarketplaceSkillArchive.ReadAsync(_item, _storage.Object, _http.Object, ct.Token, "bucket",
            log => { _saved.Add(log); return Task.CompletedTask; });
        ct.Cancel();
        try
        {
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => read.WaitAsync(TimeSpan.FromSeconds(2)));
            var receipt = Assert.Single(_saved);
            Assert.Equal("cancelled", receipt.ErrorCode);
            Assert.Contains("\"stage\":\"storage\"", receipt.ResponseBody);
            Assert.False(gate.Task.IsCompleted);
            _http.VerifyNoOtherCalls();
        }
        finally { gate.SetResult(Pack()); }
    }

    [Fact]
    public async Task AuditUnavailable_ReportsMissingEvidenceWithoutFetchingAgain()
    {
        _logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), null, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new TimeoutException());
        var zip = Pack();
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(zip);
        using var reader = Reader();
        Assert.Equal(zip, await reader.ReadAsync(_item, default));
        Assert.True(reader.RecentlyDegraded);
        Assert.Equal(zip, await reader.ReadAsync(_item, default));
        _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task AuditStalled_StopsWaitingWithoutRepeatingDownloadOrInsert()
    {
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        CancellationToken auditToken = default;
        _logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), null, It.IsAny<CancellationToken>()))
            .Returns((ApiRequestLog _, InsertOneOptions? _, CancellationToken ct) =>
            {
                auditToken = ct;
                return held.Task;
            });
        var zip = Pack();
        _storage.Setup(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(zip);
        using var reader = Reader();
        try
        {
            Assert.Equal(zip, await reader.ReadAsync(_item, default).WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.True(auditToken.IsCancellationRequested);
            Assert.False(held.Task.IsCompleted);
            Assert.True(reader.RecentlyDegraded);
            Assert.Equal(zip, await reader.ReadAsync(_item, default));
            _logs.Verify(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), null, It.IsAny<CancellationToken>()), Times.Once);
            _storage.Verify(x => x.TryDownloadBytesAsync(_item.ZipKey, It.IsAny<CancellationToken>()), Times.Once);
        }
        finally { held.SetResult(); }
    }

    private sealed class Origin(string response) : HttpMessageHandler
    {
        internal const string Trace = "6187c7f9-b607-4fd1-b039-2dfcebbb2c09";
        public int Requests { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests++;
            if (response == "offline") throw new HttpRequestException("private-host-detail");
            var result = new HttpResponseMessage(response == "gateway" ? HttpStatusCode.BadGateway : HttpStatusCode.OK);
            result.Headers.Add("X-Request-Id", Trace);
            result.Headers.TryAddWithoutValidation("Set-Cookie", "session=private-cookie");
            result.Content = response switch
            {
                "gateway" => new StringContent("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist. private-key</Message></Error>" + new string('a', 8000)),
                "business" => new StringContent("""{"code":403,"message":"Access denied","success":false,"nested":{"password":"private-data","email":"contact@example.org"}}"""),
                _ => new ByteArrayContent(Pack("private-content"))
            };
            return Task.FromResult(result);
        }
    }

    [Trait("Category", "Integration")]
    [Theory]
    [InlineData("zip", 200, "complete")]
    [InlineData("gateway", 502, "http")]
    [InlineData("business", 200, "archive")]
    [InlineData("offline", 0, "headers")]
    public async Task OriginAudit_RoundTripsThroughIsolatedRequestLog(string response, int expectedStatus, string stage)
    {
        var address = new MongoUrl(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
            ?? throw new InvalidOperationException("An isolated loopback MongoDB is required."));
        Assert.Equal("127.0.0.1", Assert.Single(address.Servers).Host);
        Assert.Null(address.Username);
        var dbName = "skill_archive_test_" + Guid.NewGuid().ToString("N");
        var db = new MongoDbContext(address.ToString(), dbName);
        var collection = db.ApiRequestLogs;
        try
        {
            var context = new DefaultHttpContext();
            context.Items["RequestId"] = "read-" + response;
            _item.ZipKey = "marketplace-skills/a/private-name.zip";
            _item.ZipUrl = "https://cdn.example.org/" + _item.ZipKey;
            _storage.Setup(x => x.BuildUrlForKey(_item.ZipKey)).Returns("/local/" + _item.ZipKey);
            // 和阅读入口一致，先从本次独立数据库读取公开发布记录。首连不占用审计写入的 1 秒预算。
            await db.MarketplaceSkills.InsertOneAsync(_item);
            var published = await db.MarketplaceSkills.Find(x => x.Id == _item.Id && x.IsPublic).SingleAsync();
            Assert.False(await collection.Find(x => x.RequestId == "read-" + response).AnyAsync());
            var source = new Origin(response);
            _http.Setup(x => x.CreateClient("SafeOutbound")).Returns(() => new HttpClient(source, false));
            using var reader = new MarketplaceArchiveReader(_storage.Object, _http.Object, _cache.Object,
                NullLogger<MarketplaceArchiveReader>.Instance, Mock.Of<IHostApplicationLifetime>(), collection,
                Mock.Of<IHttpContextAccessor>(x => x.HttpContext == context));
            if (response == "zip")
                Assert.Equal("private-content", ReadingSkills.ReadGuide(await reader.ReadAsync(published, default)));
            else if (response == "business")
                await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadAsync(published, default));
            else
                await Assert.ThrowsAsync<HttpRequestException>(() => reader.ReadAsync(published, default));
            Assert.Equal(1, source.Requests);
            var row = await collection.Find(x => x.RequestId == "read-" + response).SingleAsync();
            Assert.Equal(expectedStatus, row.StatusCode);
            Assert.Equal("outbound", row.Direction);
            Assert.DoesNotContain("private-", JsonSerializer.Serialize(row));
            Assert.DoesNotContain("contact@", row.ResponseBody);
            using var evidence = JsonDocument.Parse(row.ResponseBody!);
            var root = evidence.RootElement;
            Assert.Equal(expectedStatus != 0, root.GetProperty("responseReceived").GetBoolean());
            Assert.Equal(stage, root.GetProperty("stage").GetString());
            Assert.Equal(response == "zip", root.GetProperty("archiveValid").GetBoolean());
            if (response != "offline") Assert.Equal(Origin.Trace, root.GetProperty("upstreamId").GetString());
            if (response == "gateway")
            {
                Assert.Equal("NoSuchKey", root.GetProperty("upstreamCode").GetString());
                Assert.Equal("prefix_only", root.GetProperty("omission").GetString());
                Assert.Equal(4096, row.ResponseBodyBytes);
            }
            if (response == "business")
            {
                Assert.Equal("403", root.GetProperty("upstreamCode").GetString());
                Assert.Equal("Access denied", root.GetProperty("upstreamReason").GetString());
                Assert.False(root.GetProperty("upstreamSuccess").GetBoolean());
            }
        }
        finally { await db.Database.Client.DropDatabaseAsync(dbName); }
    }
}
