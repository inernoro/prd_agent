using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationFilmDeliveryTests
{
    private static TencentCosStorage Storage() => new("film-1234567890", "ap-shanghai",
        "signing-test", "test-secret", "https://unrelated.invalid", "test", null, false, null,
        NullLogger<TencentCosStorage>.Instance);

    [Fact]
    public async Task HostStartsTheSameFilmDeliveryQueueThatReceivesPlaybackRequests()
    {
        using var storage = Storage();
        using var host = new HostBuilder().ConfigureServices(services =>
        {
            services.AddMemoryCache();
            services.AddSingleton<IAssetStorage>(storage);
            services.AddSingleton<QuickCreationFilmDelivery>();
            services.AddHostedService(sp => sp.GetRequiredService<QuickCreationFilmDelivery>());
            services.EnforceBackgroundTaskAdmission();
        }).Build();
        await host.StartAsync();
        try
        {
            var queue = host.Services.GetRequiredService<QuickCreationFilmDelivery>();
            var registry = host.Services.GetRequiredService<BackgroundTaskAdmissionRegistry>();
            var admission = Assert.Single(registry.Snapshot(), s => s.Service == typeof(QuickCreationFilmDelivery).FullName);
            Assert.Equal(BackgroundTaskKind.UserRunConsumer, admission.Kind);
            Assert.True(admission.Allowed);
            Assert.NotNull(queue.ExecuteTask);
            Assert.False(queue.ExecuteTask.IsCompleted);
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public void LinksUsePrivateOriginExpireInFiveMinutesAndCarryAValidAttachmentName()
    {
        using var cos = Storage();
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var path = cos.TryBuildContentAddressedKey([0,1,2], "video/mp4", "web-hosting", "video", "test.mp4", ".mp4");
        var url = new Uri(cos.SignExport(path!, "月报/测试\r\n"));
        Assert.Equal("https", url.Scheme);
        Assert.Equal("film-1234567890.cos.ap-shanghai.myqcloud.com", url.Host);
        Assert.Equal("/" + path, url.AbsolutePath);
        var query = QueryHelpers.ParseQuery(url.Query);
        Assert.InRange(long.Parse(query["q-sign-time"].ToString().Split(';')[1]), now + 300, now + 305);
        Assert.Equal("private, no-store", query["response-cache-control"].ToString());
        Assert.Equal("response-cache-control;response-content-disposition", query["q-url-param-list"].ToString());
        Assert.EndsWith("UTF-8''月报测试.mp4", Uri.UnescapeDataString(query["response-content-disposition"].ToString()));
        Assert.DoesNotContain("test-secret", url.AbsoluteUri);
        var scene = new Uri(cos.SignPart(new string('a',64), FilmPart.Scenes));
        Assert.EndsWith("/scenes.json", scene.AbsolutePath);
        Assert.DoesNotContain("attachment", scene.Query);
        Assert.NotEqual(QueryHelpers.ParseQuery(scene.Query)["q-signature"].ToString(), query["q-signature"].ToString());
    }

    [Fact]
    public void OutputPermissionsArePrivateBoundToTheBytesAndNeverAcceptAnExternalKey()
    {
        using var cos = Storage();
        var site = Guid.NewGuid().ToString("N");
        var sha = new string('e', 64);
        var md5 = new string('a', 32);
        var export = cos.GrantWrite(FilmOutput.Video, null, 120000, sha, md5);
        Assert.NotEqual(export.Key, cos.GrantWrite(FilmOutput.Video, null, 120000, sha, md5).Key);
        Assert.EndsWith(".mp4", export.Key);
        Assert.Equal(new Uri(export.Url).AbsolutePath, new Uri(cos.SignExport(export.Reference,"影片")).AbsolutePath);
        Assert.Equal("private", export.Headers["x-cos-acl"]);
        Assert.Equal("true", export.Headers["x-cos-forbid-overwrite"]);
        var grant = QueryHelpers.ParseQuery(new Uri(export.Url).Query);
        Assert.Equal("content-length;content-md5;content-type;host;x-cos-acl;x-cos-forbid-overwrite;x-cos-meta-sha256",
            grant["q-header-list"].ToString());
        Assert.DoesNotContain("test-secret", export.Url);
        Assert.DoesNotContain("q-signature", export.ToString());
        Assert.Throws<ArgumentException>(() => cos.SignProbe(export));
        var poster = cos.GrantWrite(FilmOutput.Cover, site, 245, sha, md5);
        Assert.DoesNotContain("?", poster.Reference);
        Assert.Equal(new Uri(poster.Url).AbsolutePath, new Uri(cos.Resolve(site, poster.Reference)!).AbsolutePath);
        Assert.NotEqual(new Uri(poster.Url).AbsolutePath, new Uri(cos.Resolve(Guid.NewGuid().ToString("N"), poster.Reference)!).AbsolutePath);
        Assert.Null(cos.Resolve(site, "map-cover:../video"));
        Assert.Equal("data:image/webp;base64,x", cos.Resolve(site, "data:image/webp;base64,x"));
        Assert.Throws<ArgumentException>(() => cos.GrantWrite(FilmOutput.Cover, "../path", 245, sha, md5));
        Assert.Throws<InvalidDataException>(() => cos.GrantWrite(FilmOutput.Cover, site, 96 * 1024 + 1, sha, md5));
        Assert.Throws<InvalidDataException>(() => cos.GrantWrite(FilmOutput.Video, site, 384 * 1024 * 1024 + 1, sha, md5));
        Assert.Throws<InvalidDataException>(() => cos.GrantWrite(FilmOutput.Video, site, 120000, "bad", md5));
        Assert.True(TencentCosStorage.VerifyMetadata(export, 200, "120000", "video/mp4", '"' + md5 + '"', sha));
        Assert.False(TencentCosStorage.VerifyMetadata(export, 200, "120001", "video/mp4", md5, sha));
        Assert.False(TencentCosStorage.VerifyMetadata(export, 200, "120000", "image/webp", md5, sha));
        Assert.False(TencentCosStorage.VerifyMetadata(export, 200, "120000", "video/mp4", new string('0', 32), sha));
        Assert.False(TencentCosStorage.VerifyMetadata(export, 200, "120000", "video/mp4", md5, null));
        Assert.False(TencentCosStorage.VerifyMetadata(export, 403, "120000", "video/mp4", md5, sha));
    }

    [Fact]
    public void RejectsArbitraryStoragePaths()
    {
        using var cos = Storage();
        Assert.Throws<ArgumentException>(() => cos.SignPart("../a", FilmPart.Aac));
        Assert.Throws<ArgumentException>(() => cos.SignExport("other/web-hosting/video/" + new string('a',26) + ".mp4", "x"));
        Assert.Throws<ArgumentException>(() => cos.SignExport("test/web-hosting/video/../../other.mp4", "x"));
    }

    [Fact]
    public async Task OldHostedFilmCanBeSplitWithoutReplayingArchivedShell()
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(new { version = 1, scenes = new[] { new { durationSec = 3 } },
            aac = "AQI=", opus = "AwQ=", captions = new[] { new { text = "甲 & 乙" } } });
        var hosted = QuickCreationBrowserPlayback.BuildHostedHtml("影片", data);
        var bytes = QuickCreationFilmDelivery.ExtractSaved(hosted);
        var capture = new Parts();
        await QuickCreationFilmDelivery.SaveAsync(capture, "test", bytes, CancellationToken.None);
        Assert.Equal(new byte[] { 1, 2 }, capture.Saved[FilmPart.Aac]);
        Assert.Equal(new byte[] { 3, 4 }, capture.Saved[FilmPart.Opus]);
        using var frames = JsonDocument.Parse(capture.Saved[FilmPart.Scenes]);
        Assert.False(frames.RootElement.TryGetProperty("aac", out _));
        Assert.False(frames.RootElement.TryGetProperty("opus", out _));
        Assert.Equal("甲 & 乙", frames.RootElement.GetProperty("captions")[0].GetProperty("text").GetString());
        Assert.Throws<InvalidDataException>(() => QuickCreationFilmDelivery.ExtractSaved(Encoding.UTF8.GetBytes("<html></html>")));
    }

    [Fact]
    public void VoiceChangeInvalidatesVersionAndDifferentOwnersNeverShareAPlaybackPath()
    {
        var run = new DesignArtifactRun { Id = "one", UserId = "owner" };
        var before = QuickCreationFilmDelivery.Version(run);
        run.BrowserFilmDeliveryVersion = before;
        Assert.Equal(before, QuickCreationFilmDelivery.Version(run));
        run.QuickCreationNarrationMix = new QuickCreationNarrationMix { Revision = "two" };
        var after = QuickCreationFilmDelivery.Version(run);
        Assert.NotEqual(before, after);
        run.UserId = "another";
        Assert.NotEqual(after, QuickCreationFilmDelivery.Version(run));
    }

    [Fact]
    public void DirectPlaybackKeepsOwnerAndHostedCaptionPolicies()
    {
        var run = new DesignArtifactRun { QuickCreation = new QuickCreationInput { TemplateId = "sketchnote" } };
        var owner = QuickCreationFilmDelivery.PlaybackShell(run, null, hosted: false);
        Assert.Contains("film.captionSource ?? (false || film.defaultCaptions===false", owner);
        var hosted = QuickCreationFilmDelivery.PlaybackShell(run, null, hosted: true);
        Assert.Contains("film.captionSource ?? (true || film.defaultCaptions===false", hosted);
    }

    [Fact]
    public void UnboundPreviewUsesOnlyTheAuthorizedSitesOwnVersionedEntry()
    {
        using var cos = Storage();
        using var cache = new Microsoft.Extensions.Caching.Memory.MemoryCache(new Microsoft.Extensions.Caching.Memory.MemoryCacheOptions());
        using var delivery = new QuickCreationFilmDelivery(null!, cos, cache, NullLogger<QuickCreationFilmDelivery>.Instance);
        var site = new HostedSite { OwnerUserId = "owner", SourceType = "quick-creation", SourceRef = "code-film:old", EntryFile = "index.html" };
        var entry = new HostedSiteFile { Path = site.EntryFile, CosKey = cos.BuildSiteKey(site.Id, site.EntryFile) };
        site.Files.Add(entry);
        var storedAt = new DateTime(2026, 12, 17, 1, 0, 0, DateTimeKind.Utc);
        site.CreatedAt = site.ContentVersion = storedAt.AddTicks(319);
        var version = QuickCreationFilmDelivery.SnapshotVersion(site);
        site.CreatedAt = site.ContentVersion = storedAt;
        Assert.Equal(version, QuickCreationFilmDelivery.SnapshotVersion(site));
        var waiting = JsonSerializer.SerializeToElement(delivery.AccessSavedSite(site, "aac"));
        Assert.Equal("preparing", waiting.GetProperty("state").GetString());
        site.ContentVersion = storedAt.AddMilliseconds(1);
        Assert.NotEqual(version, QuickCreationFilmDelivery.SnapshotVersion(site));
        entry.CosKey = cos.BuildSiteKey(Guid.NewGuid().ToString("N"), site.EntryFile);
        Assert.Null(delivery.AccessSavedSite(site, "aac"));
        entry.CosKey = cos.BuildSiteKey(site.Id, site.EntryFile);
        entry.Size = DesignArtifactWorkspaceBroker.MaxCodeFilmOutputBytes + 1;
        Assert.Null(delivery.AccessSavedSite(site, "aac"));
        site.Files.Clear();
        Assert.Null(delivery.AccessSavedSite(site, "aac"));
    }

    private sealed class Parts : IDirectFilmStorage
    {
        public Dictionary<FilmPart, byte[]> Saved { get; } = new();
        public Task SavePartAsync(string version, FilmPart part, byte[] data, CancellationToken ct)
        {
            Saved.Add(part, data);
            return Task.CompletedTask;
        }
        public string SignPart(string version, FilmPart part) => throw new NotSupportedException();
        public string SignExport(string savedKey, string title) => throw new NotSupportedException();
    }
}
