using System.IO.Compression;
using System.Net;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Controllers.Api.MarketplaceSkills;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class MarketplaceArchiveReaderTests
{
    private readonly Mock<IAssetStorage> _storage = new(MockBehavior.Strict);
    private readonly Mock<IHttpClientFactory> _http = new(MockBehavior.Strict);
    private readonly Mock<ICacheManager> _cache = new();
    private readonly MarketplaceSkill _item = new() { Id = "a", ZipKey = "marketplace-skills/a/s.zip", Version = "1" };

    private MarketplaceArchiveReader Reader() => new(_storage.Object, _http.Object, _cache.Object,
        NullLogger<MarketplaceArchiveReader>.Instance, Mock.Of<IHostApplicationLifetime>());

    public MarketplaceArchiveReaderTests()
    {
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
        Assert.Equal(1, remote.Requests);
        _storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
    }
}
