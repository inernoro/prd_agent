using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class HostedSiteVideoPlaybackTests
{
    // 仅本地构造 URL，测试不用真实凭据，也不得读取、写入任何远程对象。
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PublishedPageUsesStorageUrlsButOnlyPrivatePreviewsCanRedirect(bool r2)
    {
        using IDisposable provider = r2
            ? new CloudflareR2Storage("test-account", "test-id", "test-secret", "media",
                "https://media.example.org", "data", null, false, null, NullLogger<CloudflareR2Storage>.Instance)
            : new TencentCosStorage("media-123456", "ap-guangzhou", "test-id", "test-secret",
                "https://media.example.org", "data", null, false, null, NullLogger<TencentCosStorage>.Instance);
        var storage = (IAssetStorage)provider;
        const string name = "演示 #1.MP4";
        var site = Guid.NewGuid().ToString("N");
        var html = HostedSiteMediaPage.BuildVideoWrapper(name, "预览");
        var encoded = Uri.EscapeDataString(name);
        Assert.Contains($"<source src=\"{encoded}\" type=\"video/mp4\"", html);
        var entry = new Uri(storage.BuildUrlForKey(storage.BuildSiteKey(site, "index.html")) + "?v=1");
        Assert.Equal(storage.BuildUrlForKey(storage.BuildSiteKey(site, name)), new Uri(entry, encoded).AbsoluteUri);

        var key = HostedPreviewVideo.AllocateKey(storage, name);
        Assert.True(AssetStorageDeletePolicy.IsHostedSiteOptimizationTemporaryKey(key, "data"));
        Assert.NotEqual(key, HostedPreviewVideo.AllocateKey(storage, name));
        var expiry = DateTime.UtcNow.AddSeconds(90);
        var service = new HostedSiteOptimizationService(null!, storage, null!,
            NullLogger<HostedSiteOptimizationService>.Instance);
        service.EnsurePrivateVideoPreview(["index.html", "logo.svg"]);
        if (r2)
        {
            var error = Assert.Throws<InvalidOperationException>(() =>
                service.EnsurePrivateVideoPreview(["index.html", "assets/" + name]));
            Assert.Contains("原样发布", error.Message);
            Assert.Null(storage.SignHostedPreviewVideo(key, expiry));
            // 即使曾经产生过预览且令牌有效，也不得暴露公开桶内的临时对象路径。
            var session = new HostedSiteOptimizationSession
            {
                PreviewAccessToken = "access", ExpiresAt = expiry,
                PreviewFiles = [new() { Path = name, CosKey = key, MimeType = "video/mp4" }],
            };
            Assert.Null(await service.ReadPreviewFileAsync(session, "access", name, default));
            return;
        }
        service.EnsurePrivateVideoPreview(["index.html", name]);
        var url = Assert.IsType<Uri>(storage.SignHostedPreviewVideo(key, expiry));
        Assert.Equal("https", url.Scheme);
        Assert.EndsWith("/" + key, url.AbsolutePath);
        var query = QueryHelpers.ParseQuery(url.Query);
        Assert.Equal("media-123456.cos.ap-guangzhou.myqcloud.com", url.Host);
        Assert.Equal("host", query["q-header-list"].ToString());
        Assert.True(query.ContainsKey("q-signature"));
        Assert.Equal(new DateTimeOffset(expiry).ToUnixTimeSeconds(),
            long.Parse(query["q-sign-time"].ToString().Split(';')[1]));
        Assert.Null(storage.SignHostedPreviewVideo(key, DateTime.UtcNow.AddSeconds(-1)));
        Assert.Null(storage.SignHostedPreviewVideo(storage.BuildSiteKey(site, "__source/source.zip"), expiry));
        Assert.Null(storage.SignHostedPreviewVideo(storage.BuildSiteKey(site, name), expiry));
        Assert.Null(storage.SignHostedPreviewVideo(key.Replace("data/", "other/"), expiry));
    }

    [Fact]
    public async Task PrivatePreviewChecksTokenAndManifestBeforeReturningAnEmpty307()
    {
        var session = new HostedSiteOptimizationSession
        {
            TemporaryStorageId = Guid.NewGuid().ToString("N"),
            PreviewAccessToken = "test-access",
            Status = HostedSiteOptimizationStatuses.PreviewReady,
            PreviewFiles =
            [
                new() { Path = "index.html", CosKey = "entry", MimeType = "text/html" },
                new() { Path = "assets/demo.webm", CosKey = "isolated-key", MimeType = "video/webm" },
            ],
        };
        var video = session.PreviewFiles[1];
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        var service = new HostedSiteOptimizationService(null!, storage.Object, null!,
            NullLogger<HostedSiteOptimizationService>.Instance);
        var token = session.PreviewAccessToken;
        Assert.Null(await service.ReadPreviewFileAsync(session, "wrong", video.Path, default));
        Assert.Null(await service.ReadPreviewFileAsync(session, token, "other.webm", default));
        Assert.Null(await service.ReadPreviewFileAsync(session, token, "../assets/demo.webm", default));
        storage.VerifyNoOtherCalls();

        const string target = "https://storage.example.org/file?signature=synthetic";
        storage.SetupGet(x => x.SupportsPrivateHostedVideoPreview).Returns(true);
        storage.Setup(x => x.BuildSiteKey(session.TemporaryStorageId, "__preview/")).Returns("private/__preview/");
        storage.Setup(x => x.SignHostedPreviewVideo("isolated-key", session.ExpiresAt)).Returns(new Uri(target));
        storage.Setup(x => x.TryDownloadBytesAsync("entry", default))
            .ReturnsAsync(Encoding.UTF8.GetBytes("<video src=\"assets/demo.webm\"></video>"));
        var optimization = new Mock<IHostedSiteOptimizationService>();
        optimization.Setup(x => x.GetPreviewFileAsync(session.Id, token, It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .Returns((string _, string access, string path, CancellationToken ct) =>
                service.ReadPreviewFileAsync(session, access, path, ct));
        var controller = new WebPagesController(null!, optimization.Object, null!, null!, null!, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() },
        };
        controller.Request.Headers.Range = "bytes=500000-";
        var redirect = await controller.GetOptimizationPreviewFile(session.Id, token, video.Path);
        Assert.Equal(307, Assert.IsType<StatusCodeResult>(redirect).StatusCode);
        Assert.Equal(target, controller.Response.Headers.Location.ToString());
        Assert.Equal("private, no-store", controller.Response.Headers.CacheControl.ToString());
        Assert.Equal("no-referrer", controller.Response.Headers["Referrer-Policy"].ToString());
        storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);

        controller.ControllerContext.HttpContext = new DefaultHttpContext();
        var entry = await controller.GetOptimizationPreviewFile(session.Id, token, "index.html");
        Assert.IsType<FileContentResult>(entry);
        var policy = controller.Response.Headers.ContentSecurityPolicy.ToString();
        Assert.Contains("media-src 'self' data: blob: https://storage.example.org;", policy);
        Assert.Contains("connect-src 'self';", policy);
        Assert.DoesNotContain("signature=", policy);
        Assert.False(controller.Response.Headers.ContainsKey("Location"));

        storage.Setup(x => x.SignHostedPreviewVideo("isolated-key", session.ExpiresAt)).Returns((Uri?)null);
        Assert.Null(await service.ReadPreviewFileAsync(session, token, video.Path, default));
        video.CosKey = "private/__preview/video.webm";
        Assert.Null(await service.ReadPreviewFileAsync(session, token, video.Path, default));
    }
}
