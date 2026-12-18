using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Infrastructure.Database;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class HostedSiteContentTests
{
    private static readonly JsonSerializerOptions WebJson = new(JsonSerializerDefaults.Web);
    private static WebPagesController Controller(IHostedSiteService sites, IAssetStorage storage, IHttpClientFactory factory)
    {
        var controller = new WebPagesController(sites, null!, null!, null!, null!, factory, assetStorage: storage);
        controller.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() };
        controller.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.NameIdentifier, "viewer") }, "test"));
        controller.Request.Host = new HostString("untrusted-host.example");
        return controller;
    }
    private static HostedSite Site(string url, string key) => new() { Id = "site", Title = "模版文档", SiteUrl = url, EntryFile = "index.html", Files = new() { new() { Path = "index.html", CosKey = key, Size = 1 } } };
    private static Mock<IHostedSiteService> Sites(HostedSite? site)
    {
        var mock = new Mock<IHostedSiteService>(MockBehavior.Strict);
        mock.Setup(s => s.GetByIdAsync("site", "viewer", It.IsAny<CancellationToken>())).ReturnsAsync(site);
        return mock;
    }

    [Theory]
    [InlineData("/api/web-pages/s/content", "?preview=true", true)]
    [InlineData("/api/web-pages/s/content", "?preview=false", false)]
    [InlineData("/api/web-pages/s/content", "", false)]
    [InlineData("/api/web-pages/shares/view/link/content", "?siteId=s", true)]
    [InlineData("/api/web-pages/shares/view/link/content/other", "", false)]
    public void PreviewStreamsAreNotRebufferedInTheRequestLogger(string path, string query, bool preview)
    {
        var request = new DefaultHttpContext().Request;
        request.Path = path;
        request.QueryString = new QueryString(query);
        request.Method = "GET";
        Assert.Equal(preview, PrdAgent.Api.Middleware.RequestResponseLoggingMiddleware.IsHostedPreview(request));
        request.Method = "POST";
        Assert.False(PrdAgent.Api.Middleware.RequestResponseLoggingMiddleware.IsHostedPreview(request));
    }

    [Fact]
    public async Task DeclaredOversizeFilmRejectedBeforeStreamRead()
    {
        var site = Site("https://assets.example/index.html", "index.html");
        site.SourceType = "quick-creation";
        site.SourceRef = "code-film:demo";
        var stream = new UnseekableContent(1024);
        using var client = new HttpClient(new ContentHandler(stream, 80L * 1024 * 1024 + 1));
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(client);
        var result = await Controller(Sites(site).Object, new Mock<IAssetStorage>(MockBehavior.Strict).Object,
            factory.Object).GetSiteContent("site", preview: true);
        Assert.Contains("80 MB", JsonSerializer.Serialize(Assert.IsType<BadRequestObjectResult>(result).Value, WebJson));
        Assert.Equal(0, stream.BytesRead);
    }

    [Fact]
    public async Task LocalEntryReadsActualBodyWithoutResolvingARequestHost()
    {
        var dir = Path.Combine(Path.GetTempPath(), "hosted-content-" + Guid.NewGuid().ToString("N"));
        try {
            var storage = new LocalAssetStorage(dir);
            const string key = "web-hosting/sites/entry/index.html";
            await storage.UploadToKeyAsync(key, Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes("<h1>已保存正文</h1>")).ToArray(), "text/html", CancellationToken.None);
            var factory = new Mock<IHttpClientFactory>(); factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(new HttpClient());
            // MongoDbContext only creates a collection handle here; this read path must not contact Mongo.
            var registered = new RegistryAssetStorage(storage, new MongoDbContext("mongodb://127.0.0.1:27018", "unused_content_test"), "local", NullLogger<RegistryAssetStorage>.Instance);
            var result = Assert.IsType<OkObjectResult>(await Controller(Sites(Site(storage.BuildUrlForKey(key), key)).Object, registered, factory.Object).GetSiteContent("site"));
            var data = JsonSerializer.SerializeToElement(result.Value, WebJson).GetProperty("data");
            Assert.Equal("<h1>已保存正文</h1>", data.GetProperty("html").GetString());
            factory.Verify(f => f.CreateClient(It.IsAny<string>()), Times.Never);
        } finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Theory]
    [InlineData(16 * 1024 * 1024, true)]
    [InlineData(16 * 1024 * 1024 + 1, false)]
    public async Task LocalEntryUsesActualStreamSizeInsteadOfTrustingSmallMetadata(int size, bool allowed)
    {
        var dir = Path.Combine(Path.GetTempPath(), "hosted-content-" + Guid.NewGuid().ToString("N"));
        try {
            var storage = new LocalAssetStorage(dir); const string key = "web-hosting/sites/entry/index.html";
            await storage.UploadToKeyAsync(key, new byte[size], "text/html", CancellationToken.None);
            var factory = new Mock<IHttpClientFactory>(); factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(new HttpClient());
            var result = await Controller(Sites(Site(storage.BuildUrlForKey(key), key)).Object, storage, factory.Object).GetSiteContent("site");
            if (allowed) Assert.IsType<OkObjectResult>(result);
            else Assert.Contains("16MB", JsonSerializer.Serialize(Assert.IsType<BadRequestObjectResult>(result).Value, WebJson));
        } finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task ALocalFileDoesNotBypassTheExistingSiteReadPermission()
    {
        var controller = Controller(Sites(null).Object, new Mock<IAssetStorage>(MockBehavior.Strict).Object, new Mock<IHttpClientFactory>(MockBehavior.Strict).Object);
        Assert.IsType<NotFoundObjectResult>(await controller.GetSiteContent("site"));
    }

    [Theory]
    [InlineData("v2", true, false)]
    [InlineData("v1", false, false)]
    [InlineData("v2", false, true)]
    public async Task CoursePreviewUsesTheRequestedPublicationAndPreservesRawHtml(
        string directoryVersion, bool embedded, bool directoryUnavailable)
    {
        const string html = """<!doctype html><html><head><base href="review/"></head><body><script src="app.js"></script></body></html>""";
        const string directory = """{"chapters":[{"title":"目录</script>"}],"lessons":[]}""";
        var htmlBytes = Encoding.UTF8.GetBytes(html);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        const string scope = "web-hosting/sites/site/";
        const string entryKey = scope + ".versions/v2/index.html";
        var directoryKey = $"{scope}.versions/{directoryVersion}/review/course.json";
        storage.Setup(s => s.BuildSiteKey("site", "__course_directory_scope__"))
            .Returns(scope + "__course_directory_scope__");
        var download = storage.Setup(s => s.TryDownloadBytesAsync(directoryKey, It.IsAny<CancellationToken>()));
        if (directoryUnavailable)
            download.ThrowsAsync(new UnauthorizedAccessException());
        else
            download.ReturnsAsync(Encoding.UTF8.GetBytes(directory));
        storage.Setup(s => s.TryOpenReadByKeyAsync(entryKey, It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => new AssetReadHandle(new MemoryStream(htmlBytes), "text/html", htmlBytes.LongLength));
        var site = Site("/local-assets/" + entryKey, entryKey);
        site.Files.Add(new HostedSiteFile { Path = "review/course.json", CosKey = directoryKey, Size = Encoding.UTF8.GetByteCount(directory) });
        site.Files.Add(new HostedSiteFile { Path = "downloads/tutorial-package.json" });
        var sites = Sites(site);
        sites.Setup(s => s.ResolveShareSiteAsync("share", "site", null, "viewer", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ShareSiteResolveResult { Site = site });
        var controller = Controller(sites.Object, storage.Object, new Mock<IHttpClientFactory>(MockBehavior.Strict).Object);

        string ReadHtml(IActionResult result) =>
            JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(result).Value, WebJson)
                .GetProperty("data").GetProperty("html").GetString()!;

        Assert.Equal(html, ReadHtml(await controller.GetSiteContent("site")));
        var sharedHtml = ReadHtml(await controller.GetShareSiteContent("share", "site", null));
        var ownedHtml = ReadHtml(await controller.GetSiteContent("site", preview: true));
        Assert.Equal(sharedHtml, ownedHtml);
        if (!embedded)
        {
            Assert.Equal(html, sharedHtml);
            storage.Verify(s => s.TryDownloadBytesAsync(directoryKey, It.IsAny<CancellationToken>()),
                directoryUnavailable ? Times.Exactly(2) : Times.Never());
            return;
        }

        Assert.Contains("<head><script data-map-course-directory>", sharedHtml);
        Assert.Contains("atob('" + Convert.ToBase64String(Encoding.UTF8.GetBytes(directory)) + "')", sharedHtml);
        Assert.DoesNotContain("目录</script>", sharedHtml);
        Assert.Contains("""<script src="app.js"></script>""", sharedHtml);
    }

    [Theory]
    [InlineData(null)]
    [InlineData(1L)]
    public async Task RemoteUnknownOrIncorrectLengthStillStopsAtTheSameSixteenMegabyteLimit(long? length)
    {
        var stream = new UnseekableContent(17 * 1024 * 1024);
        using var client = new HttpClient(new ContentHandler(stream, length));
        var factory = new Mock<IHttpClientFactory>(); factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(client);
        var result = Assert.IsType<BadRequestObjectResult>(await Controller(Sites(Site("https://assets.example/index.html", "index.html")).Object, new Mock<IAssetStorage>(MockBehavior.Strict).Object, factory.Object).GetSiteContent("site"));
        Assert.Contains("16MB", JsonSerializer.Serialize(result.Value, WebJson));
        Assert.InRange(stream.BytesRead, 16 * 1024 * 1024, 16 * 1024 * 1024 + 8192);
    }
    private async Task<IActionResult> ReadRemote(int size, long? length)
    {
        using var client = new HttpClient(new ContentHandler(new UnseekableContent(size), length));
        var factory = new Mock<IHttpClientFactory>(); factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(client);
        return await Controller(Sites(Site("https://assets.example/index.html", "index.html")).Object, new Mock<IAssetStorage>(MockBehavior.Strict).Object, factory.Object).GetSiteContent("site");
    }

    [Theory]
    [InlineData(3L * 1024 * 1024)]
    [InlineData(null)]
    public async Task LargeEntryWaitsForAReadSlotAndTellsTheUserWhenAllAreBusy(long? declared)
    {
        var originalWait = WebPagesController.LargeSiteHtmlWait;
        var taken = 0;
        try {
            WebPagesController.LargeSiteHtmlWait = TimeSpan.FromMilliseconds(50);
            while (WebPagesController.LargeSiteHtmlReads.Wait(0)) taken++;
            var busy = await ReadRemote(3 * 1024 * 1024, declared);
            var rejected = Assert.IsType<ObjectResult>(busy);
            Assert.Equal(StatusCodes.Status429TooManyRequests, rejected.StatusCode);
            var error = Assert.IsType<ApiResponse<object>>(rejected.Value).Error!;
            Assert.Equal(ErrorCodes.RATE_LIMITED, error.Code);
            Assert.Contains("稍后重试", error.Message);
            // 不超过 2MB 的入口与放宽上限前一样，不占大文件名额，名额满了也照常打开。
            Assert.IsType<OkObjectResult>(await ReadRemote(1024 * 1024, 1024 * 1024));
        } finally {
            WebPagesController.LargeSiteHtmlReads.Release(taken);
            WebPagesController.LargeSiteHtmlWait = originalWait;
        }
    }

    [Theory]
    [InlineData(12 * 1024 * 1024, true)]
    [InlineData(17 * 1024 * 1024, false)]
    public async Task LargeEntryReturnsItsReadSlotWhetherItSucceedsOrIsRejected(int size, bool allowed)
    {
        var before = WebPagesController.LargeSiteHtmlReads.CurrentCount;
        var result = await ReadRemote(size, null);
        if (allowed) Assert.IsType<OkObjectResult>(result); else Assert.IsType<BadRequestObjectResult>(result);
        Assert.Equal(before, WebPagesController.LargeSiteHtmlReads.CurrentCount);
    }

    private sealed class ContentHandler(Stream stream, long? length) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var content = new StreamContent(stream);
            content.Headers.ContentLength = length;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        }
    }
    private sealed class UnseekableContent(int size) : Stream
    {
        public int BytesRead { get; private set; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => BytesRead; set => throw new NotSupportedException(); }
        public override int Read(byte[] buffer, int offset, int count) { var read = Math.Min(count, size - BytesRead); Array.Fill(buffer, (byte)'x', offset, read); BytesRead += read; return read; }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) { ct.ThrowIfCancellationRequested(); var read = Math.Min(buffer.Length, size - BytesRead); buffer.Span[..read].Fill((byte)'x'); BytesRead += read; return ValueTask.FromResult(read); }
        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
