using PrdAgent.Api.Tests.Gateway;
using PrdAgent.Infrastructure.Security;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.LlmGatewayHost;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

[CollectionDefinition("Design deployment environment", DisableParallelization = true)]
public sealed class DesignDeploymentEnvironmentCollection;

/// <summary>只在显式 loopback 独立 Mongo 上写随机合成库，不读取应用连接或调用模型。</summary>
[Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
[Collection("Design deployment environment")]
public sealed class DesignArtifactDeploymentIsolationTests : IAsyncLifetime
{
    private const string CurrentScope = "project-a::branch-a::revision::revision-a";
    private readonly Dictionary<string, string?> _previousEnvironment = new();
    private MongoDbContext _db = null!;
    private LlmGatewayDataContext _gateway = null!;
    private readonly InMemoryRunEventStore _events = new();
    private readonly InMemoryRunQueue _queue = new();
    private string _databaseName = "";
    private string _connection = "";
    private static DateTime Now => new(DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond * TimeSpan.TicksPerMillisecond, DateTimeKind.Utc);

    [DesignScopeMongoFact]
    public async Task OwnerAndSharedPreviewsCanPlayALongFilmWithoutRaisingTheWebPageLimit()
    {
        const string key = "web-hosting/site/index.html";
        var site = new HostedSite
        {
            Id = "site", OwnerUserId = "viewer", Title = "长片 \"演示\"",
            SourceType = "quick-creation", SourceRef = "code-film:" + Guid.NewGuid().ToString("N"),
            SiteUrl = "/local-assets/" + key, EntryFile = "index.html", CoverImageUrl = "data:image/webp;base64,UklGRg==",
            Files = [new HostedSiteFile { Path = "index.html", CosKey = key, Size = 1 }]
        };
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        sites.Setup(s => s.GetByIdAsync("site", "viewer", It.IsAny<CancellationToken>())).ReturnsAsync(site);
        sites.Setup(s => s.ResolveShareSiteAsync("share", "site", null, "viewer", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ShareSiteResolveResult { Site = site });
        var saved = QuickCreationBrowserPlayback.BuildHostedHtml("长片", """{"version":1,"aac":"AUDIO","opus":"保留音轨","scenes":[]}"""u8.ToArray());
        // 用合成音轨复现线上实际文件大小。不要让单元测试把用户影片复制进仓库。
        var bytes = new byte[25_420_389];
        var offset = saved.AsSpan().IndexOf("AUDIO"u8);
        Assert.True(offset > 0);
        saved.AsSpan(0, offset).CopyTo(bytes);
        bytes.AsSpan(offset, bytes.Length - saved.Length).Fill((byte)'A');
        saved.AsSpan(offset).CopyTo(bytes.AsSpan(bytes.Length - saved.Length + offset));
        var parts = QuickCreationBrowserPlayback.HostedPreviewParts(bytes, site.CoverImageUrl, false, false);
        Assert.Equal(5, parts.Length);
        Assert.True(System.Runtime.InteropServices.MemoryMarshal.TryGetArray(parts[2], out var data));
        Assert.Same(bytes, data.Array);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(s => s.TryOpenReadByKeyAsync(key, It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => new AssetReadHandle(new MemoryStream(bytes), "text/html", bytes.Length));
        var controller = new WebPagesController(sites.Object, null!, null!, _db, null!,
            new Mock<IHttpClientFactory>(MockBehavior.Strict).Object, assetStorage: storage.Object);
        foreach (var shared in new[] { false, true })
        {
            using var body = new MemoryStream();
            var context = new DefaultHttpContext();
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "viewer")], "test"));
            context.Response.Body = body;
            controller.ControllerContext = new ControllerContext { HttpContext = context };
            Assert.IsType<EmptyResult>(shared ? await controller.GetShareSiteContent("share", "site", null)
                : await controller.GetSiteContent("site", preview: true));
            using var result = JsonDocument.Parse(body.GetBuffer().AsMemory(0, (int)body.Length));
            Assert.True(result.RootElement.GetProperty("success").GetBoolean());
            var payload = result.RootElement.GetProperty("data");
            Assert.Equal(site.Title, payload.GetProperty("title").GetString());
            var html = payload.GetProperty("html").GetString()!;
            Assert.True(html.Length >= bytes.Length);
            Assert.True(html.Contains("AUDIO") && html.Contains("play-film"));
            Assert.True(html.Contains(site.CoverImageUrl));
            Assert.True(html.EndsWith("</iframe></body></html>", StringComparison.Ordinal));
        }
        Assert.IsType<BadRequestObjectResult>(await controller.GetSiteContent("site"));
        site.SourceType = "upload";
        Assert.IsType<BadRequestObjectResult>(await controller.GetSiteContent("site", preview: true));
        Assert.Equal(1, WebPagesController.FilmPreviewReads.CurrentCount);
    }

    public async Task InitializeAsync()
    {
        _connection = Environment.GetEnvironmentVariable("DESIGN_RUN_MONGO_TEST_CONNECTION") ?? "";
        var url = new MongoUrl(_connection);
        Assert.Single(url.Servers);
        Assert.Equal("127.0.0.1", url.Server.Host);
        Assert.Equal(27389, url.Server.Port);
        Assert.Null(url.Username);
        _databaseName = $"design_scope_synthetic_{Guid.NewGuid():N}";
        _db = new MongoDbContext(_connection, _databaseName);
        _gateway = new LlmGatewayDataContext(_connection, _databaseName);
        Assert.Empty(await (await _db.Database.ListCollectionNamesAsync()).ToListAsync());
        foreach (var (name, value) in new[] { ("CDS_PROJECT_ID", "project-a"), ("VITE_GIT_BRANCH", "branch-a"), ("GIT_COMMIT", "revision-a") })
        {
            _previousEnvironment[name] = Environment.GetEnvironmentVariable(name);
            Environment.SetEnvironmentVariable(name, value);
        }
        Assert.Equal(CurrentScope, DeploymentScope.Current);
    }

    [DesignScopeMongoFact]
    public async Task QuickCreationQueue_OnlyContinuousIdleNotifiesEligibleAdminsOnce()
    {
        var audience = new Mock<IAdminNotificationAudience>();
        audience.Setup(a => a.CanReceiveAdminAsync("enabled", It.IsAny<CancellationToken>())).ReturnsAsync(true);
        using var provider = new ServiceCollection()
            .AddSingleton(_db)
            .AddSingleton<IConfiguration>(new ConfigurationBuilder().Build())
            .AddSingleton(audience.Object)
            .AddSingleton(new AdminNotificationEventService(_db, new AdminPushDispatchSignal(), NullLogger<AdminNotificationEventService>.Instance))
            .BuildServiceProvider();
        foreach (var id in new[] { "enabled", "no-permission" })
            await _db.Users.InsertOneAsync(new User { UserId = id, Username = id, Role = UserRole.ADMIN });
        var watch = new QuickCreationQueueWatch();
        var at = Now;
        async Task Scan(int seconds, params Uri[] slots)
            => await watch.CheckAsync(provider, slots, at.AddSeconds(seconds), NullLogger.Instance, default);
        var pending = Run("preview", RunStatuses.Queued);
        pending.ArtifactType = DesignArtifactTypes.CodeFilm;
        pending.QuickCreation = new();
        await InsertAsync(pending, CurrentScope);
        for (var i = 0; i <= 75; i += 15) await Scan(i);
        Assert.Empty(await _db.AdminNotifications.Find(_ => true).ToListAsync());

        Environment.SetEnvironmentVariable("CDS_PROJECT_ID", null);
        pending.Id = "pending";
        await InsertAsync(pending, null);
        var web = Run("web", RunStatuses.Committing);
        web.ArtifactType = DesignArtifactTypes.WebPage;
        await InsertAsync(web, null);
        for (var i = 90; i <= 165; i += 15) await Scan(i);
        // 网页仍在占用共享执行器。启用独立视频槽后，才开始计算连续空闲时间。
        var video = new Uri("http://film.invalid/");
        for (var i = 180; i <= 225; i += 15) await Scan(i, video);
        Assert.Empty(await _db.AdminNotifications.Find(_ => true).ToListAsync());
        await Scan(240, video);
        await Scan(255, video);
        var alert = Assert.Single(await _db.AdminNotifications.Find(_ => true).ToListAsync());
        Assert.Equal("enabled", alert.TargetUserId);
        Assert.Equal(AdminNotificationSections.Admin, alert.Section);
        Assert.Contains("排队异常", alert.Title);
        await _db.DesignArtifactRuns.UpdateOneAsync(r => r.Id == pending.Id,
            Builders<DesignArtifactRun>.Update.Set(r => r.CancelRequestedAt, at));
        for (var i = 270; i <= 345; i += 15) await Scan(i, video);
        audience.Verify(a => a.CanReceiveAdminAsync("enabled", It.IsAny<CancellationToken>()), Times.Once);
    }

    [DesignScopeMongoFact]
    public async Task QuickCreationCover_InterruptedRenderConsumesAnAttemptAndCannotOverwriteUserCover()
    {
        var original = Run("cover", RunStatuses.Done);
        original.QuickCreation = new() { BrowserFilm = true };
        original.QuickCreationPublishedSiteId = "published";
        await InsertAsync(original, CurrentScope);
        var now = Now;
        var first = await Read(original.Id);
        for (var index = 1; index <= 3; index++)
        {
            var current = await Read(original.Id);
            var attempt = await QuickCreationHostingWorker.BeginCoverAsync(_db, current, now, default);
            Assert.Equal(index, attempt?.Attempts);
            // 故意不写结束结果，模拟进程在生成封面时被中止。
            Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, await Read(original.Id), now.AddMinutes(4), default));
            now = now.AddMinutes(31);
            Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, first, now, default));
        }
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, await Read(original.Id), now, default));
        await _db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == original.Id,
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCover,
                new QuickCreationCoverAttempt { Attempts = 1, At = Now, Result = "saved", Scene = 3 }));
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, await Read(original.Id), now, default));
        Assert.Equal(3, (await Read(original.Id)).BrowserFilmCover?.Scene);
    }

    [DesignScopeMongoFact]
    public async Task FilmCopyEvidenceLinksBothSitesAndNeverSavesPrivateCosParameters()
    {
        var source = Guid.NewGuid().ToString("N");
        var destination = Guid.NewGuid().ToString("N");
        var trace = Guid.NewGuid().ToString("N");
        var fact = FilmStorageAudit.ReadReceipt(JsonSerializer.SerializeToElement(new
        {
            resource = "copy", status = 403, outcome = "rejected", code = "AccessDenied", requestId = "cos-128",
            reason = "https://private/access?q-signature=hidden", elapsed = 44,
        }), trace, "control") with { Method = "PUT" };
        await FilmStorageAudit.SaveAsync(_db.ApiRequestLogs, fact, NullLogger.Instance, source, destination);
        var saved = await _db.ApiRequestLogs.Find(x => x.RequestId == trace).SingleAsync();
        Assert.Equal("outbound", saved.Direction);
        Assert.Equal(403, saved.StatusCode);
        Assert.Equal("AccessDenied", saved.ErrorCode);
        Assert.Contains(source, saved.ResponseBody);
        Assert.Contains(destination, saved.ResponseBody);
        Assert.Contains("cos-128", saved.ResponseBody);
        Assert.DoesNotContain("private", saved.ResponseBody);
    }

    [DesignScopeMongoFact]
    public async Task FilmCopiesHaveIndependentCoversAndOnlyTheOwnerGetsAnAssetThumbnail()
    {
        var original = Guid.NewGuid().ToString("N");
        var siteId = Guid.NewGuid().ToString("N");
        var cover = FilmPosters.Prefix + Guid.NewGuid().ToString("N");
        var copy = FilmPosters.Prefix + Guid.NewGuid().ToString("N");
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        var cos = new Mock<IFilmRenderStorage>(MockBehavior.Strict);
        storage.SetupGet(s => s.DirectFilms).Returns(cos.Object);
        cos.Setup(s => s.CopyCoverAsync(original, siteId, cover, default)).ReturnsAsync(copy);
        cos.Setup(s => s.SignCover(siteId, copy)).Returns("https://example.invalid/copied.webp");
        var reference = await storage.Object.CopyAsync(original, siteId, cover, default);
        Assert.Equal(copy, reference);
        Assert.Equal("legacy", await storage.Object.CopyAsync(original, siteId, "legacy", default));
        var asset = new HostedSite { Id = siteId, OwnerUserId = "viewer", CoverImageUrl = reference };
        await _db.HostedSites.InsertOneAsync(asset);
        var provider = new PrdAgent.Infrastructure.Services.Assets.WebPageAssetProvider(_db, storage.Object);
        Assert.Empty(await provider.GetAssetsAsync("other", 8, default));
        var item = Assert.Single(await provider.GetAssetsAsync("viewer", 8, default));
        Assert.Equal("https://example.invalid/copied.webp", item.ThumbnailUrl);
        Assert.Equal(copy, (await _db.HostedSites.Find(x => x.Id == siteId).SingleAsync()).CoverImageUrl);
    }

    [DesignScopeMongoFact]
    public async Task PreparingCoverKeepsTheLeaseTimeAndDoesNotSpendTheLastRepairAttempt()
    {
        var run = Run("preparing-cover", RunStatuses.Done);
        run.QuickCreation = new() { BrowserFilm = true };
        run.QuickCreationPublishedSiteId = "published";
        run.BrowserFilmCover = new() { Attempts = 3, Result = "source_preparing", HttpStatus = 409, At = Now };
        await InsertAsync(run, CurrentScope);
        var current = await Read(run.Id);
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, current, Now.AddSeconds(9), default));
        var claimed = await QuickCreationHostingWorker.BeginCoverAsync(_db, current, Now.AddSeconds(11), default);
        Assert.Equal(4, claimed?.Attempts);
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, current, Now.AddSeconds(12), default));
    }

    [DesignScopeMongoFact]
    public async Task Legacy422GetsOneRepairOnlyAndNewFailuresRemainBounded()
    {
        var run = Run("old-cover", RunStatuses.Done);
        run.QuickCreation = new() { BrowserFilm = true };
        run.QuickCreationPublishedSiteId = "old-site";
        run.BrowserFilmCover = new() { Attempts = 3, Result = "http_422", At = Now.AddHours(-1) };
        await InsertAsync(run, CurrentScope);
        var now = Now;
        var stale = await Read(run.Id);
        var attempt = await QuickCreationHostingWorker.BeginCoverAsync(_db, stale, now, default);
        Assert.Equal(4, attempt?.Attempts);
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, stale, now.AddHours(1), default));
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, await Read(run.Id), now.AddHours(1), default));
        await _db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == run.Id,
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCover,
                new QuickCreationCoverAttempt { Attempts = 3, Result = "http_422", At = now, RendererRevision = 1 }));
        Assert.Null(await QuickCreationHostingWorker.BeginCoverAsync(_db, await Read(run.Id), now.AddHours(1), default));
    }

    [DesignScopeMongoFact]
    public async Task NewCollection_IsInvisibleToLegacyWorkers_AndDoesNotStampDeserializedHistory()
    {
        Assert.Equal("design_artifact_runs_v2", _db.DesignArtifactRuns.CollectionNamespace.CollectionName);
        var run = Run("new-run", RunStatuses.Queued);
        await InsertAsync(run, CurrentScope);
        Assert.Empty(await _db.Database.GetCollection<DesignArtifactRun>("design_artifact_runs")
            .Find(item => item.Status == RunStatuses.Queued).ToListAsync());
        var old = new BsonDocument { { "_id", "legacy-missing-scope" }, { "UserId", "owner" } };
        var read = MongoDB.Bson.Serialization.BsonSerializer.Deserialize<DesignArtifactRun>(old).ToBsonDocument();
        Assert.True(!read.TryGetValue("DeploymentSlug", out var scope) || scope.IsBsonNull);
    }

    [DesignScopeMongoTheory]
    [InlineData("project-b::branch-a::revision::revision-a")]
    [InlineData("project-a::branch-b::revision::revision-a")]
    [InlineData("project-a::branch-a::revision::revision-b")]
    [InlineData(null)]
    public async Task ClaimAndLeaseWrites_RejectForeignDeployment(string? otherScope)
    {
        var now = Now;
        var queued = Run("foreign-queued", RunStatuses.Queued);
        await InsertAsync(queued, otherScope);
        Assert.Null(await HostedSiteEditRunWorker.TryClaimAsync(_db, queued.Id, "worker", now, TimeSpan.FromMinutes(2), default));

        var active = Run("foreign-active", RunStatuses.Running);
        active.LeaseOwnerId = "worker";
        active.LeaseExpiresAt = now.AddMinutes(2);
        await InsertAsync(active, otherScope);
        Assert.False(await HostedSiteEditRunWorker.RenewLeaseAsync(_db, active.Id, "worker", now, TimeSpan.FromMinutes(2), default));
        Assert.False(await HostedSiteEditRunWorker.PersistPhaseAsync(_db, active.Id, "worker", 50, "异部署不得写入", now, default));
        Assert.False(await HostedSiteEditRunWorker.BeginCommitAsync(_db, active.Id, "worker", now, TimeSpan.FromMinutes(2), default));

        active.Id = "foreign-committing";
        active.Status = RunStatuses.Committing;
        await InsertAsync(active, otherScope);
        Assert.False(await HostedSiteEditRunWorker.CompleteRunAsync(_db, active.Id, "worker", "site", "revision", "完成", now, default));

        var owned = Run("owned-queued", RunStatuses.Queued);
        await InsertAsync(owned, CurrentScope);
        Assert.NotNull(await HostedSiteEditRunWorker.TryClaimAsync(_db, owned.Id, "worker", now, TimeSpan.FromMinutes(2), default));
        Assert.True(await HostedSiteEditRunWorker.RenewLeaseAsync(_db, owned.Id, "worker", now, TimeSpan.FromMinutes(2), default));
    }

    // 同项目同分支、另一个 revision 的「运行中且租约早已到期」任务不再属于「异部署、不许碰」：
    // 那正是分支重新部署后留下的孤儿（#135），由 RetiredRevision_* 用例单独约束。
    // 这里只保留真正的异部署——别的项目、别的分支——它们无论租约如何都原样不动。
    [DesignScopeMongoTheory]
    [InlineData("project-b::branch-a::revision::revision-a")]
    [InlineData("project-a::branch-b::revision::revision-a")]
    [InlineData("project-a::branch-b")]
    [InlineData("project-b::branch-a")]
    public async Task Recovery_RequeuesOnlyOwnedRuns_AndLeavesForeignExecutionAndCleanupUnchanged(string otherScope)
    {
        var now = Now;
        foreach (var scope in new[] { CurrentScope, otherScope })
        {
            var prefix = scope == CurrentScope ? "owned" : "foreign";
            await InsertAsync(Run($"{prefix}-queued", RunStatuses.Queued), scope);
            var active = Run($"{prefix}-active", RunStatuses.Running);
            active.LeaseOwnerId = "retired-worker";
            active.LeaseExpiresAt = now.AddMinutes(-1);
            await InsertAsync(active, scope);
            var rejected = Run($"{prefix}-rejected", RunStatuses.Error);
            rejected.WorkspaceRejectedResultAssetKey = $"{prefix}-object";
            await InsertAsync(rejected, scope);
        }
        var before = await Raw("foreign-active");
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(item => item.DeleteByKeyAsync("owned-object", CancellationToken.None)).Returns(Task.CompletedTask);
        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, now, default, workspaceStorage: storage.Object);
        Assert.Equal("owned-queued", await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Equal(before, await Raw("foreign-active"));
        Assert.Equal(RunStatuses.Error, (await Read("owned-active")).Status);
        Assert.Equal("foreign-object", (await Read("foreign-rejected")).WorkspaceRejectedResultAssetKey);
        Assert.Null((await Read("owned-rejected")).WorkspaceRejectedResultAssetKey);
        storage.Verify(item => item.DeleteByKeyAsync("owned-object", CancellationToken.None), Times.Once);
        storage.VerifyNoOtherCalls();
    }

    // ───────────── 分支重新部署后上一版留下的孤儿任务（#135） ─────────────

    private const string RetiredScope = "project-a::branch-a::revision::revision-retired";

    [DesignScopeMongoFact]
    public async Task QuickCreationPausedPreview_RestoreCanOutlastTheRuntimeProbe()
    {
        var run = Run("slow-cloud-preview", RunStatuses.Cancelled);
        run.CancelRequestedAt = Now;
        run.CancelRequestedByUserId = run.UserId;
        var payload = Encoding.UTF8.GetBytes("saved film");
        var provider = new EphemeralDataProtectionProvider();
        var encrypted = provider.CreateProtector("map.quick-creation.film-project.v1", run.UserId, run.Id).Protect(payload);
        run.BrowserFilmCheckpoint = new("checkpoint.bin", HashBytes(payload), Now, 1, 0, 2);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(x => x.TryDownloadBytesAsync("checkpoint.bin", It.IsAny<CancellationToken>()))
            .Returns(async (string _, CancellationToken token) =>
            {
                // 模拟超过八秒探测窗口的大草稿下载。不延长探测或持有客户端已取消的请求。
                await Task.Delay(TimeSpan.FromSeconds(8.5), token);
                return encrypted;
            });
        var checkpoints = new QuickCreationFilmCheckpointStorage(_db, storage.Object, provider,
            NullLogger<QuickCreationFilmCheckpointStorage>.Instance);
        var bodies = new List<string>();
        var urls = new List<string>();
        using var handler = new SequenceHttpMessageHandler(new Queue<(int, string)>([
            (404, "{}"), (404, """{"error":{"code":"checkpoint_not_retained"}}"""),
            (204, ""), (200, """{"scenes":[{"index":1,"status":"drawn"}]}""")
        ]), bodies, urls, []);
        using var client = new HttpClient(handler);
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(x => x.CreateClient(It.IsAny<string>())).Returns(client);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            [OpenDesignTransportResolver.BaseUrlKey] = "http://design-opendesign:8093",
            [OpenDesignTransportResolver.ApiKeyKey] = "test-only-design-service",
        }).Build();
        var executor = new OpenDesignServiceArtifactExecutor(factory.Object, Mock.Of<IDesignArtifactWorkspaceBroker>(),
            Mock.Of<IDesignArtifactGatewayGrantService>(), config, NullLogger<OpenDesignServiceArtifactExecutor>.Instance, checkpoints);

        var progress = await executor.ReadFilmSceneProgressAsync(run, CancellationToken.None);

        Assert.NotNull(progress);
        Assert.Equal("drawn", Assert.Single(progress).Status);
        Assert.Equal("saved film", bodies[2]);
        Assert.Equal(urls[0], urls[3]);
    }

    private DesignArtifactsController QuickCreationController()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DesignRuntime:QuickCreation:Enabled"] = "true",
            ["DesignRuntime:QuickCreation:BrowserFilmEnabled"] = "true",
        }).Build();
        return WithUser(new DesignArtifactsController(
            _db, _events, _queue, Mock.Of<IDesignArtifactProviderCatalog>(), Mock.Of<IDesignKnowledgeSnapshotResolver>(),
            _gateway, new DesignArtifactCancellationCoordinator(_db, Lifecycle(), _events), config, Mock.Of<IHostedSiteService>()));
    }

    [DesignScopeMongoTheory]
    [InlineData("valid", true)]
    [InlineData("valid-archive-only", true)]
    [InlineData("deleted", false)]
    [InlineData("deleted-archive-only", false)]
    [InlineData("another-user", false)]
    [InlineData("another-run", false)]
    public async Task QuickCreationFilm_HostingMustStillMatchWithoutRecreatingRemovedSites(string scenario, bool live)
    {
        var run = Run("film", RunStatuses.Done);
        run.ArtifactType = DesignArtifactTypes.CodeFilm;
        run.QuickCreation = new() { BrowserFilm = true, TemplateId = "sketchnote", Source = new("site", "source", "原文") };
        run.QuickCreationPublishedSiteId = "host";
        run.QuickCreationPublishedAt = run.QuickCreationSourceLinkedAt = Now;
        var onHome = !scenario.EndsWith("-archive-only", StringComparison.Ordinal);
        if (onHome) run.QuickCreationVideoHomeAt = Now;
        await InsertAsync(run, CurrentScope);
        var deleted = scenario.StartsWith("deleted", StringComparison.Ordinal);
        if (!deleted)
            await _db.HostedSites.InsertOneAsync(new HostedSite
            {
                Id = "host", OwnerUserId = scenario == "another-user" ? "other" : run.UserId,
                SourceRef = scenario == "another-run" ? "code-film:different" : "code-film:film",
                CoverImageUrl = scenario == "another-run" ? "/wrong-cover.jpg" : null
            });

        var controller = QuickCreationController();
        await using var services = new ServiceCollection().AddMemoryCache().BuildServiceProvider();
        controller.HttpContext.RequestServices = services;
        static JsonElement Data(IActionResult response) => JsonSerializer.SerializeToElement(
            Assert.IsType<OkObjectResult>(response).Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");

        var detail = Data(await controller.GetQuickCreationRun(run.Id, default));
        Assert.Equal("done", detail.GetProperty("status").GetString());
        Assert.EndsWith("/film-bundle", detail.GetProperty("bundleUrl").GetString());
        Assert.Equal(onHome ? JsonValueKind.Object : JsonValueKind.Null, detail.GetProperty("videoHome").ValueKind);
        var publish = detail.GetProperty("publish");
        Assert.Equal(live ? "done" : "unavailable", publish.GetProperty("status").GetString());
        Assert.Equal(live ? "host" : null, publish.GetProperty("siteId").GetString());
        var works = Data(await controller.ListQuickCreationWorks(default));
        var expectedPublication = onHome || live ? "done" : "none";
        Assert.Equal(expectedPublication, works.GetProperty("items")[0].GetProperty("publishStatus").GetString());
        Assert.Null(works.GetProperty("items")[0].GetProperty("posterUrl").GetString());
        var assets = Data(await controller.ListQuickCreationAssets("mine", Mock.Of<ITeamService>(), default, "video"));
        Assert.Equal(expectedPublication, assets.GetProperty("items")[0].GetProperty("publishStatus").GetString());
        Assert.Equal(live ? "host" : null, assets.GetProperty("items")[0].GetProperty("siteId").GetString());
        var jobs = Data(await controller.GetQuickCreationSourceJobs("site", "source", null, default));
        var job = jobs.GetProperty("items").GetProperty("source");
        Assert.Equal(live, job.GetProperty("linked").GetBoolean());
        Assert.Equal(live ? "host" : null, job.GetProperty("siteId").GetString());
        Assert.Equal("host", (await Read(run.Id)).QuickCreationPublishedSiteId);
        if (deleted) Assert.Equal(0, await _db.HostedSites.CountDocumentsAsync(FilterDefinition<HostedSite>.Empty));
    }

    [DesignScopeMongoFact]
    public async Task QuickCreationQueue_ClaimBetweenEnqueueAndReplyDoesNotPutTheRunBehindItself()
    {
        var submitted = Run("submitted", RunStatuses.Queued);
        await InsertAsync(submitted, CurrentScope);
        var receipt = await Read(submitted.Id);
        await _db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == submitted.Id,
            Builders<DesignArtifactRun>.Update.Set(row => row.Status, RunStatuses.Running));
        await InsertAsync(Run("other", RunStatuses.Running), CurrentScope);
        await InsertAsync(Run("another-deployment", RunStatuses.Running), RetiredScope);
        var peers = await _db.DesignArtifactRuns.Find(DesignArtifactsController.QuickQueuePeers(receipt))
            .Project(row => row.Id).ToListAsync();
        Assert.Equal("other", Assert.Single(peers));
    }

    [DesignScopeMongoTheory]
    [InlineData(RunStatuses.Cancelled, false, false)]
    [InlineData(RunStatuses.Error, false, false)]
    [InlineData(RunStatuses.Done, false, false)]
    [InlineData(RunStatuses.Done, true, true)]
    public async Task QuickCreationResume_OnlyCompletedTrialCountsAsApproved(string parentStatus, bool trial, bool approved)
    {
        var parent = Run("original", parentStatus);
        parent.ArtifactType = DesignArtifactTypes.CodeFilm;
        parent.QuickCreation = new QuickCreationInput { BrowserFilm = true, Trial = trial, TemplateId = "sketchnote" };
        var child = Run("resuming", RunStatuses.Queued);
        child.Operation = DesignArtifactOperations.Generate;
        child.ArtifactType = parent.ArtifactType;
        child.Runtime = DesignArtifactRuntimes.OpenDesign;
        child.RetryOfRunId = child.ResumeFilmFromRunId = parent.Id;
        child.QuickCreation = parent.QuickCreation.ApproveTrial();
        await InsertAsync(parent, CurrentScope);
        await InsertAsync(child, CurrentScope);
        var controller = QuickCreationController();
        await using var services = new ServiceCollection().AddMemoryCache().BuildServiceProvider();
        controller.HttpContext.RequestServices = services;
        var response = Assert.IsType<OkObjectResult>(await controller.GetQuickCreationRun(child.Id, default));
        var data = JsonSerializer.SerializeToElement(response.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");
        Assert.Equal(parent.Id, data.GetProperty("recoveryFromRunId").GetString());
        if (approved) Assert.Equal("approved", data.GetProperty("trial").GetProperty("status").GetString());
        else Assert.Equal(JsonValueKind.Null, data.GetProperty("trial").ValueKind);

        // 暂停后从暂停点再次续做，试看来源必须能追溯，普通暂停仍不能冒充已确认。
        await _db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == child.Id,
            Builders<DesignArtifactRun>.Update.Set(row => row.Status, RunStatuses.Cancelled));
        var resumed = Run("resumed-again", RunStatuses.Queued);
        resumed.Operation = child.Operation;
        resumed.ArtifactType = child.ArtifactType;
        resumed.Runtime = child.Runtime;
        resumed.QuickCreation = child.QuickCreation;
        resumed.RetryOfRunId = resumed.ResumeFilmFromRunId = child.Id;
        await InsertAsync(resumed, CurrentScope);
        var again = Assert.IsType<OkObjectResult>(await controller.GetQuickCreationRun(resumed.Id, default));
        var next = JsonSerializer.SerializeToElement(again.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");
        Assert.Equal(child.Id, next.GetProperty("recoveryFromRunId").GetString());
        if (approved) Assert.Equal("approved", next.GetProperty("trial").GetProperty("status").GetString());
        else Assert.Equal(JsonValueKind.Null, next.GetProperty("trial").ValueKind);
    }

    [DesignScopeMongoTheory]
    [InlineData(DesignArtifactTypes.CodeFilm, DesignArtifactTypes.WebPage)]
    [InlineData(DesignArtifactTypes.WebPage, DesignArtifactTypes.CodeFilm)]
    public async Task QuickCreationPause_SharedWorkerAndPrivateDraftSurviveAQueueCancellation(string kind, string otherKind)
    {
        var run = Run("queued-quick", RunStatuses.Queued);
        run.Operation = DesignArtifactOperations.Generate;
        run.ArtifactType = kind;
        run.Runtime = DesignArtifactRuntimes.OpenDesign;
        run.QuickCreation = new QuickCreationInput { Ask = "把第二幕换成水彩", TemplateId = "sketchnote", BrowserFilm = kind == DesignArtifactTypes.CodeFilm };
        var busy = OrphanedGeneration("another-user");
        busy.UserId = "other";
        busy.Title = "别人的稿件";
        busy.ArtifactType = otherKind;
        busy.LeaseExpiresAt = Now.AddMinutes(3);
        busy.ExecutionStartedAt = Now.AddMinutes(-1);
        await InsertAsync(busy, CurrentScope);
        await InsertAsync(run, CurrentScope);
        var controller = QuickCreationController();
        await using var services = new ServiceCollection().AddMemoryCache().BuildServiceProvider();
        controller.HttpContext.RequestServices = services;
        async Task<JsonElement> ReadPayload()
        {
            var response = Assert.IsType<OkObjectResult>(await controller.GetQuickCreationRun(run.Id, CancellationToken.None));
            return JsonSerializer.SerializeToElement(response.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");
        }
        var pending = await ReadPayload();
        Assert.True(pending.GetProperty("canPause").GetBoolean());
        var queue = pending.GetProperty("queue");
        Assert.True(queue.GetProperty("shared").GetBoolean());
        Assert.Equal(1, queue.GetProperty("running").GetInt32());
        Assert.Equal(0, queue.GetProperty("runningItems").GetArrayLength());
        Assert.Equal(JsonValueKind.Null, queue.GetProperty("startInSec").ValueKind);
        Assert.IsType<NotFoundObjectResult>(await controller.CancelRun(busy.Id));
        Assert.IsType<OkObjectResult>(await controller.CancelRun(run.Id));
        var paused = await ReadPayload();
        Assert.Equal("paused", paused.GetProperty("status").GetString());
        Assert.False(paused.GetProperty("canPause").GetBoolean());
        Assert.Equal(run.QuickCreation.Ask, paused.GetProperty("ask").GetString());
        Assert.Equal("requeue", paused.GetProperty("failure").GetProperty("actions")[0].GetString());
        Assert.Equal("queued", paused.GetProperty("pause").GetProperty("from").GetString());
        Assert.True(paused.GetProperty("canAddNotes").GetBoolean());
        var note = new QuickCreationNoteRequest(Guid.NewGuid().ToString("N"), "突出日落时的光线");
        Assert.IsType<OkObjectResult>(await controller.AddQuickCreationNote(run.Id, note, default));
        Assert.IsType<OkObjectResult>(await controller.AddQuickCreationNote(run.Id, note, default));
        var retained = await Read(run.Id);
        Assert.Equal(RunStatuses.Cancelled, retained.Status);
        Assert.Equal(note.Text, Assert.Single(retained.QuickCreationNotes).Text);
        var continuation = Run("continued-quick", RunStatuses.Queued);
        continuation.RetryOfRunId = run.Id;
        continuation.QuickCreation = run.QuickCreation;
        await InsertAsync(continuation, CurrentScope);
        Assert.IsType<ConflictObjectResult>(await controller.AddQuickCreationNote(run.Id,
            new QuickCreationNoteRequest(Guid.NewGuid().ToString("N"), "不要写回旧任务"), default));
        Assert.Single((await Read(run.Id)).QuickCreationNotes);
        Assert.Equal(RunStatuses.Running, (await Read(busy.Id)).Status);
    }

    [DesignScopeMongoTheory]
    [InlineData(DesignArtifactTypes.CodeFilm)]
    [InlineData(DesignArtifactTypes.WebPage)]
    public async Task QuickCreationPause_RunningTaskWaitsForWorkerAcknowledgement(string kind)
    {
        var run = OrphanedGeneration("my-active-quick");
        run.ArtifactType = kind;
        run.LeaseExpiresAt = Now.AddMinutes(5);
        run.QuickCreation = new QuickCreationInput { Ask = "保留开场" };
        await InsertAsync(run, CurrentScope);
        var controller = ProductionWiredGenerationController();
        Assert.IsType<OkObjectResult>(await controller.CancelRun(run.Id));
        var stopping = await Read(run.Id);
        Assert.Equal(RunStatuses.Running, stopping.Status);
        Assert.NotNull(stopping.CancelRequestedAt);
        Assert.Equal(run.UserId, stopping.CancelRequestedByUserId);
        Assert.False(DesignArtifactsController.CanRecoverQuickRun(stopping));
        Assert.Equal("保留开场", stopping.QuickCreation!.Ask);
    }

    [DesignScopeMongoTheory]
    [InlineData(DesignArtifactTypes.CodeFilm)]
    [InlineData(DesignArtifactTypes.WebPage)]
    public async Task QuickCreationPause_RevokedExecutionAcknowledgesStopBeforeLeaseExpiry(string kind)
    {
        var run = Run("quick-pause-worker", RunStatuses.Queued);
        run.ArtifactType = kind;
        run.Operation = DesignArtifactOperations.Generate;
        run.Runtime = DesignArtifactRuntimes.OpenDesign;
        run.Instruction = "介绍骑行路线";
        run.QuickCreation = new QuickCreationInput { Ask = "保留开场" };
        var coordinator = new TaskExecutionCoordinator(_gateway);
        var tenant = GatewayTenantDefaults.InternalTenantId;
        var admission = await coordinator.RegisterAsync(new GatewayTaskPermitRecord
        {
            Id = TaskExecutionCoordinator.BusinessId(tenant, run.UserId, "quick-pause", run.Id),
            TenantId = tenant, ActorUserId = run.UserId, SubjectUserIds = [run.UserId],
            ExecutionContractVersion = TaskExecutionCoordinator.ContractVersion,
            BusinessKeyHash = TaskExecutionCoordinator.Fingerprint(run.Id),
            RequestFingerprint = TaskExecutionCoordinator.Fingerprint(run.Instruction),
            Origin = TaskExecutionOrigins.Interactive, TriggerCredentialId = "synthetic-session",
            SourceDeployment = CurrentScope, SourceTask = "quick-pause", MaxRuns = 1, MaxCalls = 1,
            AllowedAppCallerCodes = [AppCallerRegistry.Admin.WebHosting.GenerateHtml],
            CreatedAt = Now, ExpiresAt = Now.AddMinutes(15),
        }, false, default);
        run.TaskPermitId = admission.Permit.Id;
        await InsertAsync(run, CurrentScope);
        var started = new TaskCompletionSource<PrdAgent.Core.Security.TaskExecutionLeaseProof>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<DesignArtifactExecutorChunk> WaitForPause(
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            started.SetResult(PrdAgent.Core.Security.TaskExecutionContext.Current!.Lease!);
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            yield break;
        }
        var executor = new Mock<IDesignArtifactExecutor>();
        executor.SetupGet(x => x.Runtime).Returns(run.Runtime);
        executor.Setup(x => x.Supports(kind, run.Operation)).Returns(true);
        executor.Setup(x => x.ExecuteAsync(It.IsAny<DesignArtifactRun>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .Returns((DesignArtifactRun _, string? _, CancellationToken ct) => WaitForPause(ct));
        var lifecycle = Lifecycle();
        using var services = new ServiceCollection()
            .AddSingleton(_db).AddSingleton<IDesignArtifactLifecycleService>(lifecycle)
            .AddSingleton<IWebPageDesignArtifactLifecycleAdapter>(new WebPageDesignArtifactLifecycleAdapter(
                _db, lifecycle, Mock.Of<IDesignArtifactWorkspaceBroker>(), NullLogger<WebPageDesignArtifactLifecycleAdapter>.Instance))
            .AddSingleton(Mock.Of<IHostedSiteService>()).AddSingleton(Mock.Of<IHostedSiteRevisionService>())
            .AddSingleton(Mock.Of<IActivityActionRecorder>()).AddSingleton(Mock.Of<IDesignKnowledgeSnapshotResolver>())
            .AddSingleton(_gateway).AddSingleton<IConfiguration>(new ConfigurationBuilder().Build())
            .AddSingleton(executor.Object).BuildServiceProvider();
        using var worker = new HostedSiteEditRunWorker(services.GetRequiredService<IServiceScopeFactory>(),
            _queue, _events, NullLogger<HostedSiteEditRunWorker>.Instance, coordinator);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var processing = worker.ProcessAsync(run.Id, limit.Token);
        var first = await Task.WhenAny(started.Task, processing).WaitAsync(limit.Token);
        if (first == processing) await processing;
        var lease = await started.Task.WaitAsync(limit.Token);
        Assert.True(await coordinator.ValidateAsync(lease, false, default));
        Assert.IsType<OkObjectResult>(await ProductionWiredGenerationController().CancelRun(run.Id));
        Assert.False(await coordinator.ValidateAsync(lease, false, default));
        await processing.WaitAsync(limit.Token);
        var paused = await Read(run.Id);
        Assert.True(DesignArtifactsController.UserPaused(paused));
        Assert.Null(paused.LeaseExpiresAt);
        Assert.Null(paused.ProducedArtifactSiteId);
        Assert.Equal("保留开场", paused.QuickCreation!.Ask);
        Assert.False(await coordinator.ValidateAsync(lease, false, default));
    }

    /// <summary>上一版 revision 的执行方已经退出：租约早已到期、没人续租、结果也没落定。</summary>
    private static DesignArtifactRun OrphanedGeneration(string id, bool publicLifecycle = false)
    {
        var run = Run(id, RunStatuses.Running);
        run.ArtifactType = DesignArtifactTypes.WebPage;
        run.Operation = DesignArtifactOperations.Generate;
        run.Runtime = DesignArtifactRuntimes.OpenDesign;
        run.LeaseOwnerId = "retired-worker:lease";
        run.LeaseExpiresAt = Now.AddMinutes(-3);
        run.Progress = 40;
        run.Phase = "正在生成页面";
        if (publicLifecycle)
        {
            run.ContractVersion = DesignArtifactContractVersions.Current;
            run.LifecycleVersion = 3;
        }
        return run;
    }

    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RetiredRevision_OrphanedRun_IsSettledAsFailedWithTheRedeployReason(bool publicLifecycle)
    {
        var orphan = OrphanedGeneration("orphan-running", publicLifecycle);
        await InsertAsync(orphan, RetiredScope);
        var adapter = new Mock<IWebPageDesignArtifactLifecycleAdapter>(MockBehavior.Strict);
        adapter.Setup(item => item.FailAsync(
                orphan.Id,
                WebPageDesignArtifactLifecycleAdapter.InterruptedFailureCode,
                It.Is<DesignArtifactLifecycleLeaseAuthority>(lease => lease.Recovery
                                                                      && lease.LeaseOwnerId == orphan.LeaseOwnerId),
                CancellationToken.None))
            // 真实 adapter 在这一步把公共生命周期推进到 error；桩只做同一件状态写入。
            .Returns(() => _db.DesignArtifactRuns.UpdateOneAsync(
                item => item.Id == orphan.Id,
                Builders<DesignArtifactRun>.Update.Set(item => item.Status, RunStatuses.Error)));

        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(
            _db, _queue, _events, Now, default, publicLifecycle: adapter.Object, lifecycle: Lifecycle());

        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Error, settled.Status);
        Assert.Equal(HostedSiteEditRunWorker.RedeployInterruptedMessage, settled.Error);
        Assert.Equal(HostedSiteEditRunWorker.RedeployInterruptedMessage, settled.Phase);
        Assert.Null(settled.LeaseExpiresAt);
        // 接管之后归本 revision 管：此后的读写、恢复都按本部署作用域走。
        Assert.Equal(CurrentScope, settled.DeploymentSlug);
        Assert.Equal(publicLifecycle ? 1 : 0, adapter.Invocations.Count);
        var terminal = (await _events.GetEventsAsync(RunKinds.DesignArtifact, orphan.Id, 0, 100)).Last();
        Assert.Equal("error", terminal.EventName);
        Assert.Contains("分支重新部署", terminal.PayloadJson);

        // 查询接口与任务记录同口径：它现在说「失败」，不再说「在跑」。
        var read = Assert.IsType<OkObjectResult>(await GenerationController().GetRun(orphan.Id));
        Assert.Contains(RunStatuses.Error, System.Text.Json.JsonSerializer.Serialize(read.Value));
    }

    [DesignScopeMongoTheory]
    [InlineData("lease-still-held")]
    [InlineData("lease-just-lapsed")]
    public async Task RetiredRevision_RunStillWithinItsLeaseOrGrace_IsLeftToItsOwnWorker(string shape)
    {
        // 滚动部署时上一版容器可能还活着并在续租；刚到期的也给它一段余量，不抢在它自己收尾之前。
        var run = OrphanedGeneration(shape);
        run.LeaseExpiresAt = shape == "lease-still-held"
            ? Now.AddMinutes(1)
            : Now - HostedSiteEditRunWorker.RetiredRevisionAdoptionGrace + TimeSpan.FromSeconds(5);
        await InsertAsync(run, RetiredScope);
        var before = await Raw(run.Id);

        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        Assert.Equal(before, await Raw(run.Id));
    }

    [DesignScopeMongoTheory]
    [InlineData("workspace-result-committed")]
    [InlineData("workspace-result-writing")]
    [InlineData("revision-already-written")]
    [InlineData("committing")]
    [InlineData("queued")]
    public async Task RetiredRevision_RunWhoseResultHasLanded_IsNeverMisjudgedAsFailed(string shape)
    {
        // 「结果已落定却没交付」另有台账（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.open-design.md），本修复只收「执行方丢了任务」这一类。
        var run = OrphanedGeneration(shape);
        switch (shape)
        {
            case "workspace-result-committed":
                run.WorkspaceResultAssetKey = "web-hosting/results/committed.zip";
                break;
            case "workspace-result-writing":
                run.WorkspacePendingResultAssetKey = "web-hosting/results/writing.zip";
                break;
            case "revision-already-written":
                await _db.HostedSiteRevisions.InsertOneAsync(new HostedSiteRevision
                {
                    Id = "landed-revision", SiteId = "landed-site", SourceRunId = run.Id,
                });
                break;
            case "committing":
                run.Status = RunStatuses.Committing;
                break;
            case "queued":
                run.Status = RunStatuses.Queued;
                run.LeaseOwnerId = null;
                run.LeaseExpiresAt = null;
                break;
        }
        await InsertAsync(run, RetiredScope);
        var before = await Raw(run.Id);

        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        // 已写成托管版本的只多一个「不予接管」的记号，其余字段逐字不变。
        var after = await Raw(run.Id);
        const string skipped = nameof(DesignArtifactRun.RetiredRevisionSkippedAt);
        if (shape == "revision-already-written")
        {
            Assert.False(after[skipped].IsBsonNull);
            after[skipped] = BsonNull.Value;
        }
        Assert.Equal(before, after);
    }

    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RetiredRevision_StopOnAnOrphanedRun_SettlesItInsteadOfAnsweringNotFound(bool publicLifecycle)
    {
        var orphan = OrphanedGeneration("orphan-stop", publicLifecycle);
        await InsertAsync(orphan, RetiredScope);

        var result = await ProductionWiredGenerationController().CancelRun(orphan.Id);

        var ok = Assert.IsType<OkObjectResult>(result);
        Assert.Contains(RunStatuses.Cancelled, System.Text.Json.JsonSerializer.Serialize(ok.Value));
        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Cancelled, settled.Status);
        Assert.NotNull(settled.CancelledAt);
        Assert.Equal(CurrentScope, settled.DeploymentSlug);
        Assert.Equal("cancelled", (await _events.GetEventsAsync(RunKinds.DesignArtifact, orphan.Id, 0, 100)).Last().EventName);
    }

    [DesignScopeMongoFact]
    public async Task RetiredRevision_StopOnAnOrphanedEditRun_IsAcceptedAndSettledInsteadOfNotFound()
    {
        // 修改面板的停止走同一个协调器：同一类孤儿不许一边回 404、一边查询说在跑。
        var orphan = OrphanedGeneration("orphan-edit-stop");
        orphan.Operation = DesignArtifactOperations.Edit;
        orphan.TargetSiteId = "site";
        orphan.SourceSurface = DesignArtifactSourceSurfaces.WebHosting;
        await InsertAsync(orphan, RetiredScope);

        Assert.IsType<OkObjectResult>(await EditController().CancelRun("site", orphan.Id));
        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Cancelled, settled.Status);
        Assert.Equal(CurrentScope, settled.DeploymentSlug);
    }

    [DesignScopeMongoFact]
    public async Task RetiredRevision_StopRecordedBeforeTheLeaseLapsed_IsSettledByRecovery()
    {
        // 停止意图登记在前、执行方随后退出：恢复器接管后按「已取消」收尾，而不是记成失败。
        var orphan = OrphanedGeneration("orphan-stop-then-recover");
        orphan.CancelRequestedAt = Now.AddMinutes(-2);
        orphan.CancelRequestedByUserId = "owner";
        await InsertAsync(orphan, RetiredScope);

        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        Assert.Equal(RunStatuses.Cancelled, (await Read(orphan.Id)).Status);
    }

    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RetiredRevision_StopOnAnOrphanedRunWithoutALease_SettlesAtOnce(bool publicLifecycle)
    {
        // 判据接纳「没有租约、很久没更新」的旧任务；接管后停止必须当场收敛，不能因为缺租约干等下一轮。
        var orphan = OrphanedGeneration("orphan-stop-no-lease", publicLifecycle);
        orphan.LeaseOwnerId = null;
        orphan.LeaseExpiresAt = null;
        await InsertAsync(orphan, RetiredScope);

        var ok = Assert.IsType<OkObjectResult>(await ProductionWiredGenerationController().CancelRun(orphan.Id));

        Assert.Contains(RunStatuses.Cancelled, System.Text.Json.JsonSerializer.Serialize(ok.Value));
        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Cancelled, settled.Status);
        Assert.Equal(CurrentScope, settled.DeploymentSlug);
    }

    [DesignScopeMongoFact]
    public async Task RetiredRevision_AdoptedInOnePassAndSettledInALaterOne_KeepsTheRedeployReason()
    {
        // 接管与终结可能不在同一轮（例如本轮待终结的任务超过批量上限）：原因记在任务上，不随那一轮的内存状态丢失。
        var orphan = OrphanedGeneration("orphan-adopted-earlier");
        await InsertAsync(orphan, RetiredScope);
        Assert.NotNull(await HostedSiteEditRunWorker.TryAdoptRetiredRevisionRunAsync(_db, await Read(orphan.Id), Now, default));

        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Error, settled.Status);
        Assert.Equal(HostedSiteEditRunWorker.RedeployInterruptedMessage, settled.Error);
    }

    [DesignScopeMongoFact]
    public async Task RetiredRevision_StopThatLosesTheAdoptionRace_StillStopsTheRunNowOwnedHere()
    {
        // 停止接口读到上一版那份之后、接管之前，恢复器抢先把它接管到了本版本：
        // 停止不能拿过期的那份判成「其他部署」，而要照常停下本版本名下的它。
        var orphan = OrphanedGeneration("orphan-adopted-concurrently");
        await InsertAsync(orphan, RetiredScope);
        Assert.NotNull(await HostedSiteEditRunWorker.TryAdoptRetiredRevisionRunAsync(_db, await Read(orphan.Id), Now, default));

        var resolved = await new DesignArtifactCancellationCoordinator(_db, Lifecycle(), _events)
            .AdoptFromRetiredRevisionOrExplainAsync(orphan.Id, "owner", default);

        Assert.NotNull(resolved);
        Assert.Equal(CurrentScope, resolved!.DeploymentSlug);
    }

    [DesignScopeMongoFact]
    public async Task RetiredRevision_LandedRowsBeyondTheBatch_DoNotStarveAGenuineOrphan()
    {
        // 结果已写成托管版本的旧任务不会被接管；它们再多也不能占满批次，让排在后面的真孤儿永远轮不到。
        for (var i = 0; i < 101; i++)
        {
            var landed = OrphanedGeneration($"landed-{i:D3}");
            await InsertAsync(landed, RetiredScope);
            await _db.HostedSiteRevisions.InsertOneAsync(new HostedSiteRevision
            {
                Id = $"landed-revision-{i:D3}", SiteId = "landed-site", SourceRunId = landed.Id,
            });
        }
        var orphan = OrphanedGeneration("zz-genuine-orphan");
        await InsertAsync(orphan, RetiredScope);

        // 每轮只读有限的一批；已落定的被记下后不再被选中，真孤儿在有限轮数内一定轮得到。
        for (var pass = 0; pass < 3; pass++)
            await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);

        var settled = await Read(orphan.Id);
        Assert.Equal(RunStatuses.Error, settled.Status);
        Assert.Equal(HostedSiteEditRunWorker.RedeployInterruptedMessage, settled.Error);
        foreach (var id in new[] { "landed-000", "landed-100" })
        {
            var landed = await Read(id);
            Assert.Equal(RetiredScope, landed.DeploymentSlug);
            Assert.Equal(RunStatuses.Running, landed.Status);
            Assert.NotNull(landed.RetiredRevisionSkippedAt);
        }
    }

    [DesignScopeMongoTheory]
    [InlineData(RetiredScope, DesignArtifactCancellationUnavailableException.RetiredRevisionCode)]
    [InlineData("project-a::branch-b::revision::revision-a", DesignArtifactCancellationUnavailableException.OtherDeploymentCode)]
    [InlineData("project-b::branch-a::revision::revision-a", DesignArtifactCancellationUnavailableException.OtherDeploymentCode)]
    public async Task StopOnARunThisRevisionCannotTouch_ExplainsWhyInsteadOfAnsweringNotFound(string scope, string code)
    {
        var run = OrphanedGeneration("not-mine-to-stop");
        run.LeaseExpiresAt = Now.AddMinutes(1);
        await InsertAsync(run, scope);
        var before = await Raw(run.Id);
        var controller = ProductionWiredGenerationController();

        // 查询看得到它……
        Assert.IsType<OkObjectResult>(await controller.GetRun(run.Id));
        // ……停止就不许说「不存在」。
        var conflict = Assert.IsType<ConflictObjectResult>(await controller.CancelRun(run.Id));
        Assert.Contains(code, System.Text.Json.JsonSerializer.Serialize(conflict.Value));
        Assert.Equal(before, await Raw(run.Id));
    }

    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SavedDeliveryTurn_AdoptsOnlyExpiredSameBranchCheckpointWithoutMintingPermit(bool correctionsClosed)
    {
        var now = Now;
        DesignArtifactRun Ready(string id, DateTime until) => new()
        {
            Id = id, UserId = "author", Status = RunStatuses.Running, LeaseOwnerId = "original-worker",
            LeaseExpiresAt = until, DeliverySessionContainers = true, DeliveryTemplateId = "team-tutorial",
            DeliveryRuntimeSessionId = "original-session", WorkspaceResultAssetKey = "committed-package",
            WorkspaceResultSha256 = "package-sha", WorkspaceBaseRevision = "original-base", TaskPermitId = "original-permit",
        };
        var expired = Ready("expired-same-branch", now.AddMinutes(-2));
        if (correctionsClosed)
        {
            expired.DeliveryCorrectionsClosedAt = now.AddMinutes(-3);
            expired.DeliveryTurnRevision = expired.DeliveryAppliedRevision = expired.DeliveryCorrectionRevision = 1;
        }
        var live = Ready("live-same-branch", now.AddMinutes(1));
        var sibling = Ready("expired-sibling", now.AddMinutes(-3));
        await InsertAsync(expired, RetiredScope);
        await InsertAsync(live, RetiredScope);
        await InsertAsync(sibling, "project-a::branch-ab::revision::revision-b");
        var liveBefore = await Raw(live.Id);
        var siblingBefore = await Raw(sibling.Id);

        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, now, default);
        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, now, default);

        var adopted = await Read(expired.Id);
        Assert.Equal(CurrentScope, adopted.DeploymentSlug);
        Assert.Equal(RunStatuses.Queued, adopted.Status);
        Assert.Null(adopted.LeaseOwnerId);
        Assert.Equal(expired.WorkspaceResultAssetKey, adopted.WorkspaceResultAssetKey);
        Assert.Equal(expired.WorkspaceResultSha256, adopted.WorkspaceResultSha256);
        Assert.Equal(expired.WorkspaceBaseRevision, adopted.WorkspaceBaseRevision);
        Assert.Equal(expired.TaskPermitId, adopted.TaskPermitId);
        Assert.Equal(expired.DeliveryRuntimeSessionId, adopted.DeliveryRuntimeSessionId);
        Assert.Equal(expired.DeliveryCorrectionsClosedAt, adopted.DeliveryCorrectionsClosedAt);
        Assert.Equal(expired.DeliveryAppliedRevision, adopted.DeliveryAppliedRevision);
        Assert.Equal(expired.Id, await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Equal(liveBefore, await Raw(live.Id));
        Assert.Equal(siblingBefore, await Raw(sibling.Id));
    }

    [DesignScopeMongoFact]
    public async Task FailedDeliveryWithACommittedPackage_RecoversExactlyOnceInTheSameBranch()
    {
        DesignArtifactRun Failed(string id) => new()
        {
            Id = id, UserId = "author", Status = RunStatuses.Error, Progress = 85,
            CompletedAt = Now.AddMinutes(-2), Error = "CDS stop rejected", DeliverySessionContainers = true,
            DeliveryTemplateId = "team-tutorial", DeliveryRuntimeSessionId = "original-session",
            WorkspaceResultAssetKey = "committed-package", WorkspaceResultSha256 = "package-sha",
            WorkspaceBaseRevision = "original-base", TaskPermitId = "original-permit", RuntimeModelCallCount = 42,
        };
        var original = Failed("saved-after-failed-stop");
        var alreadyRetried = Failed("already-recovered-once");
        alreadyRetried.DeliverySavedResultRecoveryAttemptedAt = Now.AddMinutes(-3);
        var cancelled = Failed("cancelled-after-result");
        cancelled.CancelRequestedAt = Now.AddMinutes(-3);
        var cleanup = Failed("cleanup-in-progress");
        cleanup.CleanupStartedAt = Now.AddSeconds(-15);
        cleanup.CleanupLeaseOwnerId = "cleanup-worker";
        var sibling = Failed("saved-in-sibling-branch");
        foreach (var sameBranch in new[] { original, alreadyRetried, cancelled, cleanup })
            await InsertAsync(sameBranch, RetiredScope);
        await InsertAsync(sibling, "project-a::branch-ab::revision::revision-b");

        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, Now, default);
        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, Now, default);

        var recovered = await Read(original.Id);
        Assert.Equal(RunStatuses.Queued, recovered.Status);
        Assert.Equal(CurrentScope, recovered.DeploymentSlug);
        Assert.NotNull(recovered.DeliverySavedResultRecoveryAttemptedAt);
        Assert.Null(recovered.CompletedAt);
        Assert.Null(recovered.Error);
        Assert.Equal(original.WorkspaceResultSha256, recovered.WorkspaceResultSha256);
        Assert.Equal(original.TaskPermitId, recovered.TaskPermitId);
        Assert.Equal(original.RuntimeModelCallCount, recovered.RuntimeModelCallCount);
        Assert.Equal(original.Progress, recovered.Progress);
        Assert.Equal(original.Id, await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        foreach (var untouched in new[] { alreadyRetried, cancelled, cleanup, sibling })
            Assert.Equal(RunStatuses.Error, (await Read(untouched.Id)).Status);
    }

    [DesignScopeMongoFact]
    public async Task OpenDesignOverview_ReadsOnlyOwnedBranchHistory_AndLinksOnlyCommittedDelivery()
    {
        var waiting = Run("owner-reserved", RunStatuses.Done);
        waiting.Runtime = DesignArtifactRuntimes.OpenDesign;
        waiting.DeliveryOriginStoreId = "author-started-here";
        waiting.DeliveryArchive = new InformationDeliveryArchive { StoreId = "reserved-only" };
        await InsertAsync(waiting, RetiredScope);

        var committed = Run("owner-committed", RunStatuses.Done);
        committed.Runtime = DesignArtifactRuntimes.OpenDesign;
        committed.DeliveryArchive = new InformationDeliveryArchive { StoreId = "ready-store", ArtifactId = "artifact" };
        await InsertAsync(committed, CurrentScope);

        var otherBranch = Run("wrong-branch", RunStatuses.Done);
        otherBranch.Runtime = DesignArtifactRuntimes.OpenDesign;
        await InsertAsync(otherBranch, "project-a::branch-ab::revision::revision-a");
        var otherOwner = Run("wrong-owner", RunStatuses.Done);
        otherOwner.UserId = "another-user";
        otherOwner.Runtime = DesignArtifactRuntimes.OpenDesign;
        await InsertAsync(otherOwner, CurrentScope);

        var controller = GenerationController();
        var response = Assert.IsType<OkObjectResult>(await controller.ListOpenDesignRuns(waiting.Id, default));
        var json = System.Text.Json.JsonSerializer.Serialize(response.Value);
        Assert.Contains(waiting.Id, json);
        Assert.Contains(committed.Id, json);
        Assert.Contains("author-started-here", json);
        Assert.Contains("ready-store", json);
        Assert.DoesNotContain("reserved-only", json);
        Assert.DoesNotContain(otherBranch.Id, json);
        Assert.DoesNotContain(otherOwner.Id, json);
        var foreignResponse = Assert.IsType<OkObjectResult>(await controller.ListOpenDesignRuns(otherOwner.Id, default));
        Assert.DoesNotContain(otherOwner.Id, System.Text.Json.JsonSerializer.Serialize(foreignResponse.Value));
    }

    [DesignScopeMongoTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RunningDelivery_ExposesOnlyTheDraftVersionForRefreshFallback(bool informationDelivery)
    {
        var run = Run("live-preview", RunStatuses.Running);
        run.DeliveryTemplateId = informationDelivery ? "team-tutorial" : null;
        run.LatestPreviewRevision = 7;
        run.LatestPreviewHtml = "<html>private draft content</html>";
        await InsertAsync(run, CurrentScope);

        var response = Assert.IsType<OkObjectResult>(await GenerationController().GetRun(run.Id));
        var serialized = JsonSerializer.SerializeToElement(response.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var data = serialized.GetProperty("data");
        Assert.Equal(JsonValueKind.Null, data.GetProperty("previewHtml").ValueKind);
        var revision = data.GetProperty("previewRevision");
        if (informationDelivery) Assert.Equal(7, revision.GetInt32());
        else Assert.Equal(JsonValueKind.Null, revision.ValueKind);
    }

    [DesignScopeMongoFact]
    public async Task LegacyHistory_RemainsReadableThroughAllPublicReads_ButCannotCancelOrAdvanceLifecycle()
    {
        var legacy = _db.Database.GetCollection<DesignArtifactRun>("design_artifact_runs");
        var done = Run("legacy-done", RunStatuses.Error);
        done.ContractVersion = DesignArtifactContractVersions.Current;
        done.LifecycleEvents = [new() { RunId = done.Id, Sequence = 1, Type = "error", Authoritative = true }];
        done.CompletedAt = Now;
        await legacy.InsertOneAsync(done);
        var queued = Run("legacy-queued", RunStatuses.Queued);
        queued.ContractVersion = DesignArtifactContractVersions.Current;
        await legacy.InsertOneAsync(queued);
        var before = await legacy.Find(item => item.Id == queued.Id).FirstAsync();
        var generation = GenerationController();
        Assert.IsType<OkObjectResult>(await generation.GetRun(done.Id));
        Assert.IsType<OkObjectResult>(await generation.GetContract(done.Id));
        Assert.IsType<OkObjectResult>(await generation.GetContractEvents(done.Id));
        Assert.IsType<OkObjectResult>(await generation.GetEvidence(done.Id));
        await generation.StreamRun(done.Id);
        Assert.Contains("event: error", await ReadResponse(generation));
        Assert.IsType<NotFoundObjectResult>(await generation.CancelRun(queued.Id));
        Assert.Null(await new DesignArtifactCancellationCoordinator(_db, Lifecycle()).RequestAsync(queued.Id, "owner"));
        var exception = await Assert.ThrowsAsync<DesignArtifactLifecycleException>(() => Lifecycle().AppendEventAsync(
            new AppendDesignArtifactEventRequest(queued.Id, "owner", DesignArtifactLifecycleEventTypes.Phase, "不应写入", 1)));
        Assert.Equal(DesignArtifactLifecycleErrorCodes.NotFound, exception.Code);
        Assert.Equal(before.ToBsonDocument(), (await legacy.Find(item => item.Id == queued.Id).FirstAsync()).ToBsonDocument());

        done.Id = "legacy-edit-done";
        done.Operation = DesignArtifactOperations.Edit;
        done.TargetSiteId = "site";
        await legacy.InsertOneAsync(done);
        queued.Id = "legacy-edit-queued";
        queued.Operation = DesignArtifactOperations.Edit;
        queued.TargetSiteId = "site";
        await legacy.InsertOneAsync(queued);
        var edit = EditController();
        Assert.IsType<OkObjectResult>(await edit.GetRun("site", done.Id));
        await edit.StreamRun("site", done.Id);
        Assert.Contains("event: error", await ReadResponse(edit));
        Assert.IsType<NotFoundObjectResult>(await edit.CancelRun("site", queued.Id));
    }

    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SharedWorkspaceObject_ReferencedByForeignOrLegacyHistory_IsNeverDeleted(bool legacyReference)
    {
        var pending = Run("pending", RunStatuses.Error);
        pending.WorkspacePendingResultAssetKey = "shared-object";
        pending.WorkspacePendingResultAttemptId = "attempt";
        pending.WorkspacePendingResultWriteState = DesignWorkspaceResultWriteStates.Stored;
        await InsertAsync(pending, CurrentScope);
        var winner = Run("winner", RunStatuses.Done);
        winner.WorkspaceResultAssetKey = "shared-object";
        if (legacyReference)
            await _db.Database.GetCollection<DesignArtifactRun>("design_artifact_runs").InsertOneAsync(winner);
        else
            await InsertAsync(winner, "project-b::branch-a::revision::revision-a");
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        Assert.True(await DesignArtifactWorkspaceBroker.RecoverPendingWorkspaceResultAsync(_db, storage.Object, pending, Now, default));
        Assert.Null((await Read(pending.Id)).WorkspacePendingResultAssetKey);
        storage.VerifyNoOtherCalls();
    }

    [DesignScopeMongoFact]
    public async Task AllThreeCreationEntrypoints_FreezeCurrentScopeInTheNewCollection()
    {
        var provider = new Mock<IDesignArtifactProviderCatalog>();
        provider.Setup(item => item.FindAsync("owner", DesignArtifactRuntimes.OpenDesign, CancellationToken.None))
            .ReturnsAsync(new DesignArtifactProviderCapability(
                DesignArtifactRuntimes.OpenDesign, "测试执行器", DesignArtifactAdapterKinds.RemoteAgent,
                DesignArtifactExecutionOwners.CdsRemoteAgent, DesignArtifactIsolationModes.SessionContainer,
                [DesignArtifactTypes.WebPage], [DesignArtifactOperations.Generate, DesignArtifactOperations.Edit],
                [DesignArtifactSourceSurfaces.WebHosting], true, true, true, null));
        var knowledge = new Mock<IDesignKnowledgeSnapshotResolver>();
        knowledge.Setup(item => item.ResolveWorkspaceForRunAsync(
                "owner",
                It.IsAny<IReadOnlyList<DesignKnowledgeReferenceIdentity>>(),
                CancellationToken.None))
            .ReturnsAsync(new DesignKnowledgeWorkspaceSnapshot(
                [new DesignKnowledgeSnapshot
                {
                    EntryId = "entry",
                    StoreId = "store",
                    ContentHash = new string('a', 64),
                }],
                new DesignKnowledgeOriginalSnapshot()));
        var generation = WithUser(new DesignArtifactsController(
            _db, _events, _queue, provider.Object, knowledge.Object, _gateway,
            new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
        Assert.IsType<AcceptedResult>(await generation.CreateRun(new CreateDesignArtifactRunRequest {
            ArtifactType = DesignArtifactTypes.WebPage, Instruction = "生成测试网页",
            KnowledgeReferences = [new() { EntryId = "entry", StoreId = "store" }] }));
        var sites = new Mock<IHostedSiteService>();
        sites.Setup(item => item.GetEditableEntryHtmlAsync("site", "owner", CancellationToken.None))
            .ReturnsAsync(new HostedSiteEditableEntry(new HostedSite { Id = "site", OwnerUserId = "owner",
                Files = [new() { Path = "index.html", CosKey = "site/index.html", MimeType = "text/html" }] },
                "<!doctype html><html><body>测试</body></html>", Now));
        var edit = WithUser(new HostedSiteEditsController(sites.Object, Mock.Of<IHostedSiteRevisionService>(),
            _events, _queue, _db, NullLogger<HostedSiteEditsController>.Instance, provider.Object, knowledge.Object,
            Mock.Of<IWebPageDesignArtifactLifecycleAdapter>(), new DesignArtifactCancellationCoordinator(_db, Lifecycle()),
            new ConfigurationBuilder().Build()));
        Assert.IsType<AcceptedResult>(await edit.CreateRun("site", new CreateHostedSiteEditRunRequest { Instruction = "修改测试网页" }));
        await Lifecycle().CreateSessionAsync(new CreateDesignArtifactSessionRequest(
            "lifecycle-created", "owner", DesignArtifactTypes.HtmlPpt, DesignArtifactOperations.Generate,
            DesignArtifactSourceSurfaces.HtmlPpt, DesignArtifactRuntimes.HtmlPptPipeline,
            new DesignArtifactWorkspaceRef { WorkspaceId = "workspace", Kind = DesignArtifactWorkspaceKinds.AdapterOwned,
                BaseRevision = "base", Adapter = "html-ppt" },
            new DesignArtifactVersionBoundary { BaseContentHash = new string('b', 64) },
            new DesignArtifactCapabilitySnapshot {
                CapabilityId = "html-ppt.v1", ArtifactType = DesignArtifactTypes.HtmlPpt,
                Runtime = DesignArtifactRuntimes.HtmlPptPipeline, Adapter = "html-ppt",
                WorkspaceKind = DesignArtifactWorkspaceKinds.AdapterOwned,
                SecurityProfile = DesignArtifactSecurityProfiles.HtmlPptInteractive,
                Operations = [DesignArtifactOperations.Generate], SourceSurfaces = [DesignArtifactSourceSurfaces.HtmlPpt] }));
        var runs = await _db.DesignArtifactRuns.Find(FilterDefinition<DesignArtifactRun>.Empty).ToListAsync();
        Assert.Equal(3, runs.Count);
        Assert.All(runs, run => Assert.Equal(CurrentScope, run.DeploymentSlug));
        Assert.Empty(await _db.Database.GetCollection<DesignArtifactRun>("design_artifact_runs")
            .Find(FilterDefinition<DesignArtifactRun>.Empty).ToListAsync());
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRequeue_OnlyAdoptsUnclaimedSameBranchIntentAndPreservesPermit()
    {
        const string previous = "project-a::branch-a::revision::revision-old";
        const string other = "project-a::branch-b::revision::revision-old";
        foreach (var id in new [] { "resume", "waiting", "other", "claimed" })
        {
            var run = Run(id, RunStatuses.Queued);
            run.DeliverySessionContainers = true;
            run.DeliveryTemplateId = "team-tutorial";
            run.TaskPermitId = "author-permit";
            run.DeliveryCorrectionRevision = 1;
            if (id == "waiting") run.DeliveryWaitingSince = Now;
            if (id == "claimed") run.LeaseOwnerId = "still-active";
            await InsertAsync(run, id == "other" ? other : previous);
        }
        await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);
        Assert.Equal("resume", await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Equal(CurrentScope, (await Read("resume")).DeploymentSlug);
        Assert.Equal("author-permit", (await Read("resume")).TaskPermitId);
        Assert.Equal(previous, (await Read("waiting")).DeploymentSlug);
        Assert.Equal(previous, (await Read("claimed")).DeploymentSlug);
        Assert.Equal(other, (await Read("other")).DeploymentSlug);
    }

    [DesignScopeMongoTheory]
    [InlineData("local", false, false, true)]
    [InlineData("local", true, false, false)]
    [InlineData("local", false, true, false)]
    [InlineData("remote", false, false, false)]
    public async Task DeliveryCheckpoint_RequiresExactLocalCopyWhenStorageIsMissing(
        string provider, bool corruptPrimary, bool wrongRun, bool shouldRecover)
    {
        const string html = "<!doctype html><html><body>等待作者确认</body></html>";
        var run = Run("draft", RunStatuses.Queued);
        var bytes = BuildTrustedResultPackage(wrongRun ? "different" : run.Id, "base", html);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliverySessionContainers = true;
        run.DeliveryWaitingSince = Now;
        run.DeliveryCheckpoint = new("saved", HashBytes(bytes), "base", "input", 0, CurrentScope, Now);
        run.LocalDeliveryResultPackage = bytes;
        await InsertAsync(run, CurrentScope);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.As<IAssetStorageRuntimeInfo>().SetupGet(s => s.ProviderName).Returns(provider);
        storage.Setup(s => s.TryDownloadBytesAsync("saved", It.IsAny<CancellationToken>()))
            .ReturnsAsync(corruptPrimary ? new byte[] { 1, 2 } : null);
        var broker = new DesignArtifactWorkspaceBroker(_db, storage.Object,
            new EphemeralDataProtectionProvider(), new ConfigurationBuilder().Build(), Mock.Of<IDesignArtifactGatewayGrantService>());
        var saved = await Read(run.Id);
        if (shouldRecover)
        {
            Assert.Equal(html, (await broker.ReadDeliveryCheckpointAsync(saved)).IndexHtml);
            await _db.DesignArtifactRuns.UpdateOneAsync(item => item.Id == run.Id,
                Builders<DesignArtifactRun>.Update.Set(item => item.Status, RunStatuses.Running)
                    .Set(item => item.DeliveryWaitingSince, null)
                    .Set(item => item.LeaseOwnerId, "worker").Set(item => item.LeaseExpiresAt, Now.AddMinutes(2)));
            Assert.True(await DesignArtifactWorkspaceBroker.PersistPreparedWorkspaceAsync(
                _db, run.Id, "worker", "next-input", "next-sha", "next-base", Now.AddMinutes(2), Now, default, 1));
            Assert.Equal(html, (await broker.ReadDeliveryCheckpointAsync(await Read(run.Id))).IndexHtml);
        }
        else
            await Assert.ThrowsAsync<InvalidOperationException>(() => broker.ReadDeliveryCheckpointAsync(saved));
    }

    [DesignScopeMongoTheory]
    [InlineData(false, "frozen-owner")]
    [InlineData(true, "replacement")]
    [InlineData(true, "frozen-owner")]
    public async Task DeliveryCorrection_WaitingSessionRequiresOriginalRuntimeBeforeAdmission(bool enabled, string connection)
    {
        var store = new DocumentStore { Id = "writable-store", OwnerId = "owner" };
        await _db.DocumentStores.InsertOneAsync(store);
        var knowledge = new Mock<IDesignKnowledgeSnapshotResolver>();
        knowledge.Setup(s => s.CanWriteDeliveryStoreAsync("owner", It.IsAny<DocumentStore>(), It.IsAny<CancellationToken>())).ReturnsAsync(true);
        var provider = new Mock<IDesignArtifactProviderCatalog>();
        provider.Setup(s => s.FindAsync("owner", DesignArtifactRuntimes.OpenDesign, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new DesignArtifactProviderCapability(
                DesignArtifactRuntimes.OpenDesign, "OpenDesign", DesignArtifactAdapterKinds.RemoteAgent,
                DesignArtifactExecutionOwners.CdsRemoteAgent, DesignArtifactIsolationModes.SessionContainer,
                [DesignArtifactTypes.WebPage], [DesignArtifactOperations.Generate], [DesignArtifactSourceSurfaces.WebHosting],
                true, enabled, enabled, "Agent workspace startup recovery failed: 任务执行繁忙，请稍后重试。", connection));
        var controller = WithUser(new DesignArtifactsController(
            _db, _events, _queue, provider.Object, knowledge.Object, _gateway,
            new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
        ((ClaimsIdentity)controller.User.Identity!).AddClaim(new("permissions", AdminPermissionCatalog.Super));
        using var services = new ServiceCollection().AddSingleton(
            new PrdAgent.Api.Services.BackgroundTasks.TaskAdmissionService(_gateway, new ConfigurationBuilder().Build())).BuildServiceProvider();
        var action = nameof(DesignArtifactsController.AddDeliveryCorrection);
        var descriptor = new Microsoft.AspNetCore.Mvc.Controllers.ControllerActionDescriptor {
            ControllerTypeInfo = System.Reflection.IntrospectionExtensions.GetTypeInfo(typeof(DesignArtifactsController)),
            ActionName = action, MethodInfo = typeof(DesignArtifactsController).GetMethod(action)! };
        controller.HttpContext.RequestServices = services;
        controller.HttpContext.SetEndpoint(new Endpoint(_ => Task.CompletedTask, new EndpointMetadataCollection(descriptor), action));
        var run = Run("waiting-session", RunStatuses.Queued);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliveryOriginStoreId = store.Id;
        run.RuntimeConnectionId = "frozen-owner";
        run.DeliverySessionContainers = true;
        run.DeliveryRuntimeSessionId = "previous-session";
        run.DeliveryWaitingSince = Now;
        run.DeliveryCheckpoint = new("original", "package", "base", "input", 0, CurrentScope, Now);
        run.TaskPermitId = "previous-permit";
        await InsertAsync(run, CurrentScope);
        var before = await Raw(run.Id);
        var request = new InformationDeliveryCorrectionRequest(Guid.NewGuid().ToString("D"), 0, "恰好 200 条也要分包");
        controller.Request.Method = "POST";
        controller.Request.Path = "/api/design-artifacts/information-delivery/runs/" + run.Id + "/corrections";
        controller.Request.Headers["Idempotency-Key"] = Guid.NewGuid().ToString("D");
        if (enabled && connection == run.RuntimeConnectionId)
        {
            Assert.IsType<OkObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
            Assert.IsType<OkObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
            var continued = await Read(run.Id);
            Assert.Null(continued.DeliveryWaitingSince);
            Assert.Equal(run.DeliveryCheckpoint!.PackageSha256, continued.DeliveryCheckpoint!.PackageSha256);
            Assert.Equal(1, continued.DeliveryCorrectionRevision);
            Assert.Single(continued.DeliveryCorrections!);
            Assert.NotEqual(run.TaskPermitId, continued.TaskPermitId);
            // 第二次回复在等待认领时到达。它应与第一条一起交给新许可，不能占着下一轮。
            var nextHttp = new DefaultHttpContext { User = controller.User, RequestServices = services };
            nextHttp.SetEndpoint(controller.HttpContext.GetEndpoint());
            nextHttp.Request.Path = controller.Request.Path;
            nextHttp.Request.Method = "POST";
            nextHttp.Request.Headers["Idempotency-Key"] = Guid.NewGuid().ToString("D");
            controller.ControllerContext.HttpContext = nextHttp;
            var again = new InformationDeliveryCorrectionRequest(Guid.NewGuid().ToString("D"), 1, "使用五章。");
            Assert.IsType<OkObjectResult>(await controller.AddDeliveryCorrection(run.Id, again, default));
            var combined = await Read(run.Id);
            Assert.Equal(2, combined.DeliveryCorrectionRevision);
            Assert.Equal(2, combined.DeliveryCorrections!.Count);
            Assert.Null(combined.DeliveryNextPermitId);
            Assert.NotEqual(continued.TaskPermitId, combined.TaskPermitId);
            Assert.Equal(run.Id, await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
            Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
            provider.Verify(s => s.FindAsync("owner", DesignArtifactRuntimes.OpenDesign, It.IsAny<CancellationToken>()), Times.Once);
            return;
        }
        var conflict = Assert.IsType<ConflictObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
        var response = JsonSerializer.Serialize(conflict.Value);
        Assert.Contains("RUNTIME_NOT_READY", response);
        Assert.DoesNotContain("startup recovery", response);
        Assert.Equal(before, await Raw(run.Id));
        provider.Verify(s => s.FindAsync("owner", DesignArtifactRuntimes.OpenDesign, It.IsAny<CancellationToken>()), Times.Once);
    }

    [DesignScopeMongoFact]
    public async Task DeliveryCorrection_LimitsPendingBatchWithoutBlockingTheNextAnswer()
    {
        var store = new DocumentStore { Id = "writable-store", OwnerId = "owner" };
        await _db.DocumentStores.InsertOneAsync(store);
        var knowledge = new Mock<IDesignKnowledgeSnapshotResolver>();
        knowledge.Setup(s => s.CanWriteDeliveryStoreAsync("owner", It.IsAny<DocumentStore>(), It.IsAny<CancellationToken>())).ReturnsAsync(true);
        var controller = WithUser(new DesignArtifactsController(
            _db, _events, _queue, Mock.Of<IDesignArtifactProviderCatalog>(), knowledge.Object, _gateway,
            new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
        ((ClaimsIdentity)controller.User.Identity!).AddClaim(new("permissions", AdminPermissionCatalog.Super));
        var run = Run("ninth-answer", RunStatuses.Running);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliveryOriginStoreId = store.Id;
        run.DeliveryCorrections = Enumerable.Range(1, 8)
            .Select(i => new InformationDeliveryCorrection(Guid.NewGuid().ToString("D"), i, $"补答 {i}", Now)).ToList();
        run.DeliveryCorrectionRevision = 8;
        await InsertAsync(run, CurrentScope);
        var request = new InformationDeliveryCorrectionRequest(Guid.NewGuid().ToString("D"), 8, "超时须书面批准");
        Assert.IsType<ConflictObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
        await _db.DesignArtifactRuns.UpdateOneAsync(r => r.Id == run.Id, Builders<DesignArtifactRun>.Update.Set(r => r.DeliveryAppliedRevision, 8));
        Assert.IsType<OkObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
        Assert.IsType<OkObjectResult>(await controller.AddDeliveryCorrection(run.Id, request, default));
        var saved = await Read(run.Id);
        Assert.Equal(9, saved.DeliveryCorrections!.Count);
        Assert.Equal(9, saved.DeliveryCorrectionRevision);
        Assert.Equal(8, saved.DeliveryAppliedRevision);
    }

    [DesignScopeMongoFact]
    public async Task DeliveryCorrection_RequiresWritePermissionEvenWithoutSessionContainers()
    {
        var run = Run("revoked", RunStatuses.Running);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliveryOriginStoreId = "private-store";
        await InsertAsync(run, CurrentScope);
        var response = await GenerationController().AddDeliveryCorrection(run.Id,
            new(Guid.NewGuid().ToString("D"), 0, "由审核人逐包确认"), CancellationToken.None);
        Assert.Equal(403, Assert.IsType<ObjectResult>(response).StatusCode);
        Assert.Equal(0, (await Read(run.Id)).DeliveryCorrectionRevision);
    }

    [DesignScopeMongoFact]
    public async Task DeliveryAdmission_ChecksPrivateWritableStoreBeforeAttachmentsOrModel()
    {
        var teams = new Mock<ITeamService>();
        teams.Setup(t => t.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync(new List<string>());
        var knowledge = new DesignKnowledgeSnapshotResolver(_db, teams.Object, Mock.Of<IAdminPermissionService>());
        var controller = WithUser(new DesignArtifactsController(
            _db, _events, _queue, Mock.Of<IDesignArtifactProviderCatalog>(), knowledge, _gateway,
            new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
        ((ClaimsIdentity)controller.User.Identity!).AddClaim(new("permissions", AdminPermissionCatalog.Super));
        var store = new DocumentStore { Id = "published-store", OwnerId = "owner", IsPublic = true };
        await _db.DocumentStores.InsertOneAsync(store);
        var request = new CreateDesignArtifactRunRequest {
            ArtifactType = DesignArtifactTypes.WebPage,
            DeliveryTemplateId = "team-tutorial", DeliveryTemplateVersion = "1", DeliveryOriginStoreId = store.Id,
            DeliveryRequestId = Guid.NewGuid().ToString("D"), AttachmentIds = ["unread"],
        };
        Assert.Contains("DELIVERY_PUBLIC_STORE", JsonSerializer.Serialize(Assert.IsType<ConflictObjectResult>(
            await controller.CreateRun(request)).Value));
        await _db.DocumentStores.UpdateOneAsync(s => s.Id == store.Id,
            Builders<DocumentStore>.Update.Set(s => s.OwnerId, "another").Set(s => s.IsPublic, false));
        Assert.IsType<NotFoundObjectResult>(await controller.CreateRun(request));
        Assert.Empty(await _db.DesignArtifactRuns.Find(FilterDefinition<DesignArtifactRun>.Empty).ToListAsync());
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRequest_RecoversAfterBranchUpgradeWithoutCrossingBranchesOrOwners()
    {
        var request = Guid.NewGuid();
        var key = DesignArtifactsController.DeliveryRunId("owner", request);
        var run = Run(key, RunStatuses.Queued);
        run.DeliveryTemplateId = "team-tutorial";
        await InsertAsync(run, CurrentScope);
        var controller = GenerationController();
        async Task<string> Lookup() => JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(
            await controller.FindInformationDeliveryRequest(request, CancellationToken.None)).Value);
        Assert.Contains(key, await Lookup());

        Environment.SetEnvironmentVariable("GIT_COMMIT", "revision-b");
        Assert.Equal(key, DesignArtifactsController.DeliveryRunId("owner", request));
        Assert.Contains(key, await Lookup());
        Assert.Equal(CurrentScope, (await Read(key)).DeploymentSlug);
        Assert.NotEqual(key, DesignArtifactsController.DeliveryRunId("other", request));
        Environment.SetEnvironmentVariable("VITE_GIT_BRANCH", "branch-b");
        Assert.NotEqual(key, DesignArtifactsController.DeliveryRunId("owner", request));
        Assert.DoesNotContain(key, await Lookup());
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRequest_FindsAlreadyAcceptedLegacyRevisionOnlyOnItsOriginalBranch()
    {
        var request = Guid.NewGuid();
        var legacy = JsonSerializer.SerializeToUtf8Bytes(new { Scope = CurrentScope, User = "owner", Request = request });
        var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(legacy)).ToLowerInvariant()[..32];
        var run = Run(key, RunStatuses.Done);
        run.DeliveryTemplateId = "team-tutorial";
        await InsertAsync(run, CurrentScope);
        Environment.SetEnvironmentVariable("GIT_COMMIT", "revision-b");
        var controller = GenerationController();
        async Task<string> Lookup() => JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(
            await controller.FindInformationDeliveryRequest(request, CancellationToken.None)).Value);
        Assert.Contains(key, await Lookup());
        Environment.SetEnvironmentVariable("CDS_PROJECT_ID", "project-b");
        Assert.DoesNotContain(key, await Lookup());
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRequest_QueuedLegacyReceiptSurvivesWorkerAdoptionTwice()
    {
        var request = Guid.NewGuid();
        var legacy = JsonSerializer.SerializeToUtf8Bytes(new { Scope = CurrentScope, User = "owner", Request = request });
        var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(legacy)).ToLowerInvariant()[..32];
        var run = Run(key, RunStatuses.Queued);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliverySessionContainers = true;
        run.TaskPermitId = "original-permit";
        await InsertAsync(run, CurrentScope);

        foreach (var revision in new[] { "revision-b", "revision-c" })
        {
            Environment.SetEnvironmentVariable("GIT_COMMIT", revision);
            await HostedSiteEditRunWorker.RecoverInterruptedRunsAsync(_db, _queue, _events, Now, default);
            Assert.Equal(DeploymentScope.Current, (await Read(key)).DeploymentSlug);
            Assert.Equal("original-permit", (await Read(key)).TaskPermitId);
            var receipt = await GenerationController().FindInformationDeliveryRequest(request, CancellationToken.None);
            Assert.Contains(key, JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(receipt).Value));
            Assert.Equal(key, await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
            Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        }
    }

    private DesignArtifactLifecycleService Lifecycle() => new(_db, _events);
    private DesignArtifactsController GenerationController() => WithUser(new DesignArtifactsController(
        _db, _events, _queue, Mock.Of<IDesignArtifactProviderCatalog>(), Mock.Of<IDesignKnowledgeSnapshotResolver>(),
        _gateway, new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
    /// <summary>与生产 DI 相同的装配：取消协调器拿得到事件存储，执行方已不在时就地收敛。</summary>
    private DesignArtifactsController ProductionWiredGenerationController() => WithUser(new DesignArtifactsController(
        _db, _events, _queue, Mock.Of<IDesignArtifactProviderCatalog>(), Mock.Of<IDesignKnowledgeSnapshotResolver>(),
        _gateway, new DesignArtifactCancellationCoordinator(_db, Lifecycle(), _events), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()));
    private HostedSiteEditsController EditController() => WithUser(new HostedSiteEditsController(
        Mock.Of<IHostedSiteService>(), Mock.Of<IHostedSiteRevisionService>(), _events, _queue, _db,
        NullLogger<HostedSiteEditsController>.Instance, Mock.Of<IDesignArtifactProviderCatalog>(),
        Mock.Of<IDesignKnowledgeSnapshotResolver>(), Mock.Of<IWebPageDesignArtifactLifecycleAdapter>(),
        new DesignArtifactCancellationCoordinator(_db, Lifecycle()), new ConfigurationBuilder().Build()));
    private static T WithUser<T>(T controller) where T : ControllerBase
    {
        controller.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test")) } };
        controller.Response.Body = new MemoryStream();
        return controller;
    }
    private static async Task<string> ReadResponse(ControllerBase controller)
    {
        controller.Response.Body.Position = 0;
        return await new StreamReader(controller.Response.Body, leaveOpen: true).ReadToEndAsync();
    }
    /// <summary>
    /// 上传已确认、随后那次「写完了」的状态落盘失败时，预约不该被永久钉在本代进程上
    /// （Codex P2，2026-09-15）。
    ///
    /// 恢复器按设计拒收「writing + 本代进程」的预约——那是为了不去删一份可能还在上传的对象。
    /// 但上传确认返回之后状态写失败时，这条保护就把唯一能收拾残局的动作也挡掉了：租约过期
    /// 也没人收得走，对象和预约一起留到进程重启（concurrency-gate-discipline：账本要周期收敛，
    /// 不能只靠重启）。调用方手里有「这一次上传确实收工了」的事实，据此放行。
    /// </summary>
    [DesignScopeMongoTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WritingReservation_IsRecoverableWhenTheWriterKnowsItFinished(bool writerFinished)
    {
        // run 必须是「活着且握着租约」的真实形状：提交正是在这个状态下发生的。
        // 上一版用已终态的 run，绕开了活跃窗口那道闸，于是这条用例绿得毫无意义。
        var pending = Run("writing-stranded", RunStatuses.Running);
        pending.LeaseOwnerId = "worker-a";
        pending.LeaseExpiresAt = Now.AddMinutes(5);
        pending.RuntimeTicketExpiresAt = Now.AddMinutes(5);
        pending.WorkspacePendingResultAssetKey = "stranded-object";
        pending.WorkspacePendingResultAttemptId = "attempt";
        pending.WorkspacePendingResultWriteState = DesignWorkspaceResultWriteStates.Writing;
        pending.WorkspacePendingResultProcessEpoch = DesignArtifactWorkspaceBroker.CurrentProcessEpoch;
        await InsertAsync(pending, CurrentScope);

        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        if (writerFinished)
        {
            storage.Setup(item => item.ExistsAsync("stranded-object", It.IsAny<CancellationToken>())).ReturnsAsync(true);
            storage.Setup(item => item.DeleteByKeyAsync("stranded-object", It.IsAny<CancellationToken>()))
                .Returns(Task.CompletedTask);
        }

        var recovered = await DesignArtifactWorkspaceBroker.RecoverPendingWorkspaceResultAsync(
            _db, storage.Object, pending, Now, default, writerFinished: writerFinished);

        // companion：不带这个事实时保护仍然成立——否则上面那一半会把「保护被削掉」也判成通过。
        Assert.Equal(writerFinished, recovered);
        storage.VerifyAll();
        var after = await Read(pending.Id);
        Assert.Equal(writerFinished ? null : "stranded-object", after.WorkspacePendingResultAssetKey);
    }

    [DesignScopeMongoFact]
    public async Task ServedModel_IsWrittenOnlyWhenItChanges_AndOnlyOnARunningRunOfThisDeployment()
    {
        var running = Run("served-running", RunStatuses.Running);
        var foreign = Run("served-foreign", RunStatuses.Running);
        var done = Run("served-done", RunStatuses.Done);
        await InsertAsync(running, CurrentScope);
        await InsertAsync(foreign, "project-b::branch-a::revision::revision-a");
        await InsertAsync(done, CurrentScope);
        var broker = new DesignArtifactWorkspaceBroker(
            _db,
            new Mock<IAssetStorage>(MockBehavior.Strict).Object,
            new Microsoft.AspNetCore.DataProtection.EphemeralDataProtectionProvider(),
            new ConfigurationBuilder().Build(),
            Mock.Of<IDesignArtifactGatewayGrantService>());

        Assert.True(await broker.RecordServedModelAsync(running.Id, "gpt-served", null, default));
        // 同一个模型的后续调用一条都不写：这就是「每次调用最多一次、不是每个分片一次」。
        Assert.False(await broker.RecordServedModelAsync(running.Id, "gpt-served", null, default));
        Assert.True(await broker.RecordServedModelAsync(running.Id, "gpt-served-2", null, default));
        Assert.False(await broker.RecordServedModelAsync(foreign.Id, "gpt-served", null, default));
        Assert.False(await broker.RecordServedModelAsync(done.Id, "gpt-served", null, default));

        Assert.Equal("gpt-served-2", (await Read(running.Id)).ResolvedModel);
        Assert.Null((await Read(foreign.Id)).ResolvedModel);
        Assert.Null((await Read(done.Id)).ResolvedModel);
    }

    [DesignScopeMongoFact]
    public async Task RuntimeGrant_IssueAuthorizeObserveAndRevoke_UsesOneRunScopedCredential()
    {
        var run = Run("grant-lifecycle", RunStatuses.Running);
        run.Operation = DesignArtifactOperations.Generate;
        run.LlmRequestPolicy = new DesignArtifactLlmRequestPolicy
        {
            Model = "default-chat-curated",
            ModelPoolId = "pool-chat-premium",
        };
        await InsertAsync(run, CurrentScope);
        await _gateway.Database.GetCollection<BsonDocument>("llmgw_tenants").InsertOneAsync(new BsonDocument
        {
            { "_id", GatewayTenantDefaults.InternalTenantId },
            { "Status", "active" },
        });
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmGateway:ServeBaseUrl"] = "http://gateway",
            ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
        }).Build();
        var environment = new Mock<IHostEnvironment>();
        environment.SetupGet(item => item.EnvironmentName).Returns("Production");
        run.TaskPermitId = Guid.NewGuid().ToString("N");
        var permit = new GatewayTaskPermitRecord
        {
            Id = run.TaskPermitId,
            TenantId = GatewayTenantDefaults.InternalTenantId,
            ActorUserId = run.UserId,
            TriggerCredentialId = "synthetic-session",
            Origin = TaskExecutionOrigins.Interactive,
            SourceDeployment = TaskPermitDeployment.Resolve(configuration),
            SourceTask = "design-grant-fixture",
            AllowedAppCallerCodes = [AppCallerRegistry.Admin.WebHosting.GenerateHtml],
            MaxCalls = 256,
            MaxRuns = 1,
            CreatedAt = Now.AddMinutes(-1),
            ExpiresAt = Now.AddMinutes(15),
        };
        await _gateway.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
            .InsertOneAsync(PlatformExecutionFixture.Prepare(permit));
        var authorizer = new TaskExecutionAuthorizer(_gateway, configuration);
        var service = new DesignArtifactGatewayGrantService(_gateway, _db, configuration, environment.Object, authorizer);

        using var execution = PrdAgent.Core.Security.TaskExecutionContext.Enter(PlatformExecutionFixture.Identity(permit.Id, run.Id));
        var issued = await service.IssueAsync(run, Now.AddMinutes(15), default);
        var stored = await _gateway.Database.GetCollection<GatewayRuntimeGrantRecord>("llmgw_runtime_grants")
            .Find(item => item.Id == issued.Id)
            .SingleAsync();
        var expectedHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(issued.ApiKey)))
            .ToLowerInvariant();

        Assert.Equal("http://gateway/gw/v1", issued.BaseUrl);
        Assert.Equal("default-chat-curated", issued.Model);
        Assert.Equal("pool-chat-premium", stored.ModelPoolId);
        Assert.Equal(run.TaskPermitId, stored.TaskPermitId);
        Assert.Equal(256, stored.MaxCalls);
        var admitted = await _gateway.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
            .Find(item => item.Id == permit.Id).SingleAsync();
        Assert.Equal([run.Id], admitted.BoundRunIds);
        Assert.Equal(0, admitted.CallCount);
        Assert.Equal(AppCallerRegistry.Admin.WebHosting.GenerateHtml, issued.AppCallerCode);
        Assert.Equal(expectedHash, stored.KeyHash);
        Assert.Equal(expectedHash[..12], stored.KeyPrefix);
        Assert.DoesNotContain(issued.ApiKey, stored.ToBsonDocument().ToJson(), StringComparison.Ordinal);

        var authorization = await new GatewayScopedKeyAuthorizer(_gateway).AuthorizeAsync(
            issued.ApiKey,
            "unrelated-legacy-key",
            "map",
            issued.AppCallerCode,
            "gw-native",
            "invoke",
            null,
            default,
            requestPath: "/gw/v1/responses");
        Assert.True(authorization.Allowed);
        Assert.Equal(run.Id, authorization.RuntimeGrant?.RunId);
        Assert.Equal(run.UserId, authorization.RuntimeGrant?.UserId);

        var admission = await new GatewayRuntimeGrantCallCounter(_gateway).TryReserveAsync(
            stored,
            new GatewayRuntimeGrantCallRequest("observe-request", 1, 1),
            default);
        Assert.True(admission.Allowed);
        var usage = await service.ObserveAsync(issued.Id, run, default);
        Assert.Equal(1, usage.CallCount);
        Assert.Equal(1, (await Read(run.Id)).RuntimeModelCallCount);

        await service.RevokeAsync(issued.Id, default);
        Assert.Equal(0, await _gateway.Database.GetCollection<GatewayRuntimeGrantRecord>("llmgw_runtime_grants")
            .CountDocumentsAsync(item => item.Id == issued.Id));
    }

    [DesignScopeMongoFact]
    public void RuntimeResultEnvelope_AllowsBase64ExpansionButKeepsPublishedFilesWithinSixMiB()
    {
        var validHtml = "<!doctype html><html><body>" + new string('a', 5 * 1024 * 1024) + "</body></html>";
        var valid = BuildTrustedResultPackage("large-valid", "base", validHtml);
        Assert.True(valid.LongLength > DesignArtifactWorkspaceBroker.MaxPublicOutputBytes);
        Assert.True(valid.LongLength < DesignArtifactWorkspaceBroker.MaxOutputBytes);
        Assert.Equal(
            validHtml,
            DesignArtifactWorkspaceContract.ParseAndValidateResult(
                valid, "large-valid", "base", DesignArtifactWorkspaceBroker.MaxOutputBytes).IndexHtml);

        var oversizedPublicHtml = "<!doctype html><html><body>" + new string('b', 6 * 1024 * 1024) + "</body></html>";
        var oversizedPublic = BuildTrustedResultPackage("large-public", "base", oversizedPublicHtml);
        Assert.Throws<InvalidOperationException>(() => DesignArtifactWorkspaceContract.ParseAndValidateResult(
            oversizedPublic, "large-public", "base", DesignArtifactWorkspaceBroker.MaxOutputBytes));

        Assert.Throws<InvalidOperationException>(() => DesignArtifactWorkspaceContract.ParseAndValidateResult(
            new byte[checked((int)DesignArtifactWorkspaceBroker.MaxOutputBytes + 1)],
            "too-large-envelope",
            "base",
            DesignArtifactWorkspaceBroker.MaxOutputBytes));
    }

    private static byte[] BuildTrustedResultPackage(string runId, string baseRevision, string html, string? course = null)
    {
        var htmlBytes = Encoding.UTF8.GetBytes(html);
        var htmlFile = new DesignWorkspaceFile(
            "index.html",
            Convert.ToBase64String(htmlBytes),
            HashBytes(htmlBytes),
            htmlBytes.LongLength,
            "text/html");
        var returned = new List<DesignWorkspaceFile> { htmlFile };
        if (course != null)
            returned.Add(DesignArtifactWorkspaceContract.ToFile(InformationDeliveryTemplates.CoursePath,
                "application/json", Encoding.UTF8.GetBytes(course)));
        var manifestFiles = returned.Select(f => new DesignArtifactManifestFile(f.Path, f.Sha256, f.Size, f.MediaType)).ToArray();
        var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(
            new DesignArtifactManifest(
                DesignArtifactWorkspaceBroker.ManifestSchemaVersion,
                DesignArtifactWorkspaceContract.ComputePublicArtifactRevision(manifestFiles),
                "index.html",
                manifestFiles),
            DesignArtifactWorkspaceContract.JsonOptions);
        var manifestFile = new DesignWorkspaceFile(
            "manifest.json",
            Convert.ToBase64String(manifestBytes),
            HashBytes(manifestBytes),
            manifestBytes.LongLength,
            "application/json");
        return JsonSerializer.SerializeToUtf8Bytes(
            new DesignWorkspacePackage(
                DesignArtifactWorkspaceBroker.SchemaVersion,
                runId,
                baseRevision,
                [.. returned, manifestFile]),
            DesignArtifactWorkspaceContract.JsonOptions);
    }

    private static void AssertCompletionRuntimePackage(string path)
    {
        Assert.True(File.Exists(path), $"missing runtime completion package: {path}");
        var bytes = File.ReadAllBytes(path);
        Assert.True(bytes.LongLength > DesignArtifactWorkspaceBroker.MaxPublicOutputBytes);
        Assert.True(bytes.LongLength < DesignArtifactWorkspaceBroker.MaxOutputBytes);
        var package = JsonSerializer.Deserialize<DesignWorkspacePackage>(
            bytes,
            DesignArtifactWorkspaceContract.JsonOptions);
        Assert.NotNull(package);
        var parsed = DesignArtifactWorkspaceContract.ParseAndValidateResult(
            bytes,
            package!.RunId,
            package.BaseRevision,
            DesignArtifactWorkspaceBroker.MaxOutputBytes);
        Assert.InRange(
            parsed.Files.Sum(file => file.Size),
            1,
            DesignArtifactWorkspaceBroker.MaxPublicOutputBytes);
        Assert.Contains(parsed.Files, file => file.Path == "index.html");
        Assert.Contains(parsed.Files, file => file.Path == "manifest.json");
        Assert.Contains(parsed.Files, file => file.Path.StartsWith("assets/quality/", StringComparison.Ordinal)
                                             && string.Equals(file.MediaType, "image/png", StringComparison.Ordinal));
    }

    private static string HashBytes(byte[] content)
        => Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();

    [DesignScopeMongoTheory]
    [InlineData(true, true, 2, null, "session")]
    [InlineData(true, false, 1, null, "session")]
    [InlineData(false, true, 1, null, "session")]
    [InlineData(true, true, 2, null, "scoped")]
    [InlineData(true, true, 1, "scope", "scoped")]
    [InlineData(true, true, 1, "revoked-key", "scoped")]
    [InlineData(true, true, 2, null, "super")]
    [InlineData(true, true, 2, null, "root")]
    [InlineData(true, true, 1, AdminPermissionCatalog.DocumentStoreWrite, "session")]
    [InlineData(true, true, 1, AdminPermissionCatalog.WebPagesWrite, "session")]
    [InlineData(true, true, 1, AdminPermissionCatalog.Access, "session")]
    [InlineData(true, true, 1, null, "session", "unavailable")]
    [InlineData(true, true, 1, null, "session", "duplicate")]
    [InlineData(true, true, 1, null, "session", "policy")]
    [InlineData(true, true, 1, null, "session", "project-changed")]
    [InlineData(true, true, 1, null, "session", "provider-changed")]
    [InlineData(true, true, 1, null, "session", "offline")]
    [InlineData(true, true, 1, null, "session", "provider-unverified")]
    [InlineData(true, true, 1, null, "session", "retry-duplicate")]
    [InlineData(true, true, 1, null, "session", "retry-policy")]
    [InlineData(true, true, 1, null, "session", "session-changed")]
    [InlineData(true, true, 1, null, "session", "contradictory")]
    [InlineData(true, true, 2, null, "session", "pending-ready")]
    public Task DeliveryRestart_FirstTurnKeepsOnePaidLeaseAndRevokesStaleTickets(
        bool reclaimed, bool canStillWrite, int expectedStarts, string? revoked, string actor, string? availability = null) =>
        ExerciseDeliveryWorkspaceAsync(reclaimed, canStillWrite, expectedStarts, revoked, actor, availability);

    [DesignScopeMongoTheory]
    [InlineData(true)]
    [InlineData(false)]
    public Task DeliveryOutlineRepair_WiresBothWorkspacesToOnePaidAttemptEvenOnAnotherMismatch(bool corrected) =>
        ExerciseDeliveryWorkspaceAsync(false, true, 2, null, "session", null, corrected);

    private async Task ExerciseDeliveryWorkspaceAsync(bool reclaimed, bool canStillWrite,
        int expectedStarts, string? revoked, string actor, string? availability, bool? corrected = null)
    {
        // 本机协议测试，只检验工作区边界和文件交接。以下单测夹具不调用模型，也不作真实业务验收。
        var connection = DesignArtifactProviderCatalogTests.BuildConnection();
        var run = Run("delivery-restart", RunStatuses.Queued);
        run.Runtime = DesignArtifactRuntimes.OpenDesign;
        run.RuntimeConnectionId = connection.Id;
        run.Instruction = corrected.HasValue
            ? InformationDeliveryTemplates.Find("team-tutorial", "1")!.BuildInstructions("使用两章，按准备、核对来教。")
            : "请核对资料";
        run.DeliverySessionContainers = true;
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliveryTemplateVersion = "1";
        if (actor == "root")
            run.UserId = AdminPermissionCatalog.RootUserId;
        else
            await _db.Users.InsertOneAsync(new User
            {
                UserId = run.UserId, Username = run.UserId, Role = UserRole.ADMIN,
                PermAllow = actor is "scoped" or "super" ? [AdminPermissionCatalog.Super]
                    : [AdminPermissionCatalog.Access, AdminPermissionCatalog.WebPagesWrite, AdminPermissionCatalog.DocumentStoreWrite],
            });
        var scoped = actor == "scoped";
        var originalKey = new AgentApiKey
        {
            OwnerUserId = run.UserId, Scopes = ["document-store:write", "web-pages:write"]
        };
        if (scoped) await _db.AgentApiKeys.InsertOneAsync(originalKey);
        run.DeliveryOriginStoreId = "writable-store";
        await _db.DocumentStores.InsertOneAsync(new DocumentStore { Id = run.DeliveryOriginStoreId, OwnerId = run.UserId });
        var coordinator = new TaskExecutionCoordinator(_gateway);
        var tenant = GatewayTenantDefaults.InternalTenantId;
        var admission = await coordinator.RegisterAsync(new GatewayTaskPermitRecord
        {
            Id = TaskExecutionCoordinator.BusinessId(tenant, run.UserId, "delivery-restart", run.Id),
            TenantId = tenant, ActorUserId = run.UserId, SubjectUserIds = [run.UserId],
            ExecutionContractVersion = TaskExecutionCoordinator.ContractVersion,
            BusinessKeyHash = TaskExecutionCoordinator.Fingerprint(run.Id),
            RequestFingerprint = TaskExecutionCoordinator.Fingerprint(run.Instruction),
            Origin = scoped ? TaskExecutionOrigins.Agent : TaskExecutionOrigins.Interactive,
            TriggerCredentialId = scoped ? "agent-apikey:" + originalKey.Id : "session:test",
            SourceDeployment = CurrentScope, SourceTask = "delivery-restart", MaxRuns = 1, MaxCalls = 20,
            AllowedAppCallerCodes = [AppCallerRegistry.Admin.WebHosting.GenerateHtml],
            CreatedAt = Now, ExpiresAt = Now.AddMinutes(15),
        }, false, default);
        run.TaskPermitId = admission.Permit.Id;
        // Exercise the public contract and failure codes in the readiness scenarios.
        // Keep the legacy path for existing tasks in the authorization scenarios.
        if (availability != null || corrected.HasValue)
        {
            run.ArtifactType = DesignArtifactTypes.WebPage;
            run.Operation = DesignArtifactOperations.Generate;
            run.SourceSurface = DesignArtifactSourceSurfaces.KnowledgeBase;
            DesignArtifactBriefFactory.Freeze(run, currentHtml: null);
            WebPageDesignArtifactLifecycleAdapter.InitializeNewRun(run, new DesignArtifactProviderCapability(
                DesignArtifactRuntimes.OpenDesign, "OpenDesign", DesignArtifactAdapterKinds.RemoteAgent,
                DesignArtifactExecutionOwners.CdsRemoteAgent, DesignArtifactIsolationModes.SessionContainer,
                [DesignArtifactTypes.WebPage], [DesignArtifactOperations.Generate],
                [DesignArtifactSourceSurfaces.KnowledgeBase], true, true, true, null, connection.Id), currentHtml: null);
        }
        await InsertAsync(run, CurrentScope);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DesignArtifactRuntime:PublicBaseUrl"] = "https://map.test"
        }).Build();
        var knowledge = new Mock<IDesignKnowledgeSnapshotResolver>();
        knowledge.Setup(x => x.CanWriteDeliveryStoreAsync(run.UserId, It.IsAny<DocumentStore>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(canStillWrite);
        var connections = new Mock<IInfraConnectionService>();
        var lookups = 0;
        connections.Setup(x => x.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => availability == "offline" && ++lookups > 1 ? [] : new[] { connection }.ToList());
        var root = Directory.CreateTempSubdirectory("delivery-restart-");
        try
        {
            var broker = new DesignArtifactWorkspaceBroker(_db, new LocalAssetStorage(root.FullName),
                new EphemeralDataProtectionProvider(), config, Mock.Of<IDesignArtifactGatewayGrantService>(),
                knowledge: knowledge.Object, taskExecutions: coordinator,
                permissions: new AdminPermissionService(_db, Mock.Of<ISystemRoleCacheService>()), gatewayData: _gateway);
            var sessions = new Mock<IInfraAgentSessionService>();
            var provider = DesignArtifactProviderCatalogTests.BuildOpenDesignRuntime(availability != "policy");
            var providerReads = 0;
            sessions.Setup(x => x.ListRuntimeProvidersAsync(run.UserId, connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
                .ReturnsAsync(() =>
                {
                    providerReads++;
                    if (availability == "retry-duplicate" && providerReads > 1) return [provider, provider];
                    if (availability == "retry-policy" && providerReads > 1) return [provider with { ResourcePolicyEnforcedPerSession = false }];
                    if (availability == "provider-changed") return [provider with { VerifiedProjectId = "other" }];
                    if (availability == "provider-unverified") return [provider with { VerifiedProjectId = null }];
                    if (availability == "duplicate") return [provider, provider];
                    if (availability == "unavailable") return [provider with { Healthy = false }];
                    if (availability == "contradictory") return [provider with { Reason = "CDS 正在维护" }];
                    if (availability == "pending-ready" && providerReads == 1)
                        return [provider with { VerificationPending = true, Selectable = false }];
                    return [provider];
                });
            var launches = new List<InfraAgentManagedLaunchRequest>();
            var proofs = new List<TaskExecutionLeaseProof>();
            var inputs = new List<byte[]>();
            var modelCounts = new List<int>();
            var oldOwner = "";
            var rejectedOldCredentials = false;
            InfraAgentSessionView Session(string id) => DesignArtifactProviderCatalogTests.BuildSession() with
            {
                Id = id, CdsSessionId = "cds-" + id, TraceId = run.Id, UserId = run.UserId, Status = InfraAgentSessionStatuses.Idle,
                CdsProjectId = availability == "project-changed" || availability == "session-changed" && id == "session-1"
                    ? "different-cds-project" : connection.ProjectId
            };
            var created = 0;
            sessions.Setup(x => x.CreateAsync(run.UserId, It.IsAny<CreateInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync(() => Session("session-" + created++) with { Status = InfraAgentSessionStatuses.Creating });
            sessions.Setup(x => x.StartAsync(run.UserId, It.IsAny<string>(), It.IsAny<StartInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()))
                .Returns(async (string _, string id, StartInfraAgentSessionRequest request, CancellationToken ct) =>
                {
                    if (id == "session-1" && availability is "retry-duplicate" or "retry-policy")
                        throw new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed, "workspace verifying", 502, 409);
                    var launch = request.ManagedLaunch!;
                    launches.Add(launch);
                    if (launches.Count == 2 && actor == "session")
                    {
                        // Revocation between ticket creation and the input GET must protect the bytes too.
                        await _db.Users.UpdateOneAsync(x => x.UserId == run.UserId,
                            Builders<User>.Update.Set(x => x.PermDeny, new List<string> { AdminPermissionCatalog.DocumentStoreWrite }),
                            cancellationToken: ct);
                        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
                            broker.ReadInputPackageAsync(run.Id, launch.WorkspaceTransfer.TransferToken, ct));
                        await _db.Users.UpdateOneAsync(x => x.UserId == run.UserId,
                            Builders<User>.Update.Unset(x => x.PermDeny), cancellationToken: ct);
                    }
                    inputs.Add(await broker.ReadInputPackageAsync(run.Id, launch.WorkspaceTransfer.TransferToken, ct));
                    proofs.Add((await broker.RestoreExecutionAsync(run.Id, launch.ModelApiKey, ct)).Lease!);
                    var active = await broker.ReserveModelCallAsync(run.Id, launch.ModelApiKey, ct);
                    if (launches.Count == 1) oldOwner = active.LeaseOwnerId!;
                    if (launches.Count == 2)
                    {
                        Assert.NotEqual(oldOwner, active.LeaseOwnerId);
                        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
                            broker.ReadInputPackageAsync(run.Id, launches[0].WorkspaceTransfer.TransferToken, ct));
                        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
                            broker.ValidatePreviewAsync(run.Id, launches[0].WorkspaceTransfer.TransferToken, ct));
                        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
                            broker.CommitResultAsync(run.Id, launches[0].WorkspaceTransfer.TransferToken, [], ct));
                        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
                            broker.ReserveModelCallAsync(run.Id, launches[0].ModelApiKey, ct));
                        await Assert.ThrowsAsync<TaskExecutionAdmissionException>(() =>
                            broker.RestoreExecutionAsync(run.Id, launches[0].ModelApiKey, ct));
                        Assert.False(await broker.RecordServedModelAsync(run.Id, "stale", null, oldOwner, ct));
                        Assert.True(await broker.RecordServedModelAsync(run.Id, "active", null, active.LeaseOwnerId, ct));
                        rejectedOldCredentials = true;
                    }
                    // The original author stays active and owns the same store. Only an
                    // effective permission is removed after the first dispatch.
                    if (launches.Count == 1 && revoked == "scope")
                        await _db.AgentApiKeys.UpdateOneAsync(x => x.Id == originalKey.Id,
                            Builders<AgentApiKey>.Update.Set(x => x.Scopes, new List<string> { "web-pages:write" }), cancellationToken: ct);
                    else if (launches.Count == 1 && revoked == "revoked-key")
                        await _db.AgentApiKeys.UpdateOneAsync(x => x.Id == originalKey.Id,
                            Builders<AgentApiKey>.Update.Set(x => x.IsActive, false), cancellationToken: ct);
                    else if (launches.Count == 1 && revoked != null)
                        await _db.Users.UpdateOneAsync(x => x.UserId == run.UserId,
                            Builders<User>.Update.Set(x => x.PermDeny, new List<string> { revoked }), cancellationToken: ct);
                    modelCounts.Add(active.RuntimeModelCallCount);
                    return Session(id);
                });
            sessions.Setup(x => x.ListEventsAsync(run.UserId, It.IsAny<string>(), 0, It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync([]);
            sessions.Setup(x => x.SendMessageAsync(run.UserId, It.IsAny<string>(), It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()))
                .Returns(async (string _, string id, SendInfraAgentMessageRequest _, CancellationToken ct) =>
                {
                    if (corrected.HasValue)
                    {
                        var active = await Read(run.Id);
                        string[] names = corrected.Value && id == "session-1" ? ["准备", "核对"] : ["准备"];
                        var course = JsonSerializer.Serialize(new {
                            chapters = names.Select(title => new {
                                title, narration = "逐包核对。", steps = new[] { "逐包核对" }, basis = new[] { "单测说明" },
                                practice = new { question = "如何核对？", answer = "逐包核对。" }
                            }), openQuestions = Array.Empty<string>()
                        });
                        var html = "<!doctype html><html><head><title>协议单测</title></head><body>"
                            + string.Concat(names.Select(name => $"<h2>{name}</h2><p>逐包核对。</p>")) + "</body></html>";
                        // 与真实运行器返回的包一致，manifest 记录的是已经写入安全策略的入口。
                        html = HostedSiteRevisionRules.HardenVerifiedPackageHtml(html, ["index.html", InformationDeliveryTemplates.CoursePath, "manifest.json"]);
                        var bytes = BuildTrustedResultPackage(run.Id, active.WorkspaceBaseRevision!, html, course);
                        await broker.CommitResultAsync(run.Id, launches[^1].WorkspaceTransfer.TransferToken, bytes, ct);
                    }
                    return Session(id);
                });
            sessions.Setup(x => x.ListPersistedEventsAsync(run.UserId, It.IsAny<string>(), 0, It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string _, string id, long _, int _, CancellationToken _) =>
                    corrected.HasValue ? [new InfraAgentEventView("done", id, 1, run.Id, InfraAgentEventTypes.Done,
                        "{}", Now, Session(id).CdsSessionId)] :
                    [new InfraAgentEventView("loss", id, 1, run.Id, InfraAgentEventTypes.Error,
                        """{"code":"cds_session_lost"}""", Now, Session(id).CdsSessionId)]);
            sessions.Setup(x => x.StopAsync(run.UserId, It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string _, string id, CancellationToken _) => Session(id) with
                    { Status = InfraAgentSessionStatuses.Stopped, RequiresCdsRestartVerification = reclaimed });
            var remote = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object, broker,
                config, NullLogger<OpenDesignRemoteArtifactExecutor>.Instance, _db);
            var lifecycle = Lifecycle();
            using var services = new ServiceCollection().AddSingleton(_db).AddSingleton<IDesignArtifactLifecycleService>(lifecycle)
                .AddSingleton<IWebPageDesignArtifactLifecycleAdapter>(new WebPageDesignArtifactLifecycleAdapter(
                    _db, lifecycle, broker, NullLogger<WebPageDesignArtifactLifecycleAdapter>.Instance))
                .AddSingleton(Mock.Of<IHostedSiteService>()).AddSingleton(Mock.Of<IHostedSiteRevisionService>())
                .AddSingleton(Mock.Of<IActivityActionRecorder>()).AddSingleton(knowledge.Object).AddSingleton(remote)
                .BuildServiceProvider();
            using var worker = new HostedSiteEditRunWorker(services.GetRequiredService<IServiceScopeFactory>(),
                _queue, _events, NullLogger<HostedSiteEditRunWorker>.Instance, coordinator);
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await worker.ProcessAsync(run.Id, limit.Token);
            var result = await Read(run.Id);
            Assert.True(launches.Count == expectedStarts, $"starts={launches.Count} error={result.Error}");
            if (corrected.HasValue)
            {
                Assert.True(result.Status == (corrected.Value ? RunStatuses.Done : RunStatuses.Error),
                    $"status={result.Status} error={result.Error}");
                Assert.Equal(corrected.Value, result.DeliveryCorrectionsClosedAt.HasValue);
                Assert.Equal(0, result.DeliveryTurnRevision);
                Assert.Equal(0, result.DeliveryCorrectionRevision);
                Assert.Equal("session-0", result.DeliveryOutlineRepair!.SessionId);
                Assert.Null(result.DeliveryWorkspaceRestart);
                Assert.Equal(run.TaskPermitId, result.TaskPermitId);
                Assert.Equal(2, proofs.Count);
                Assert.Single(proofs.Distinct());
                Assert.Equal(new[] { 1, 2 }, modelCounts);
                Assert.True(rejectedOldCredentials);
                Assert.Equal(2, created);
                sessions.Verify(x => x.StopAsync(run.UserId, It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Exactly(2));
                Assert.NotEqual(launches[0].WorkspaceTransfer.InputSha256, launches[1].WorkspaceTransfer.InputSha256);
                var input = JsonSerializer.Deserialize<DesignWorkspacePackage>(inputs[1], DesignArtifactWorkspaceContract.JsonOptions)!;
                Assert.Contains(input.Files, f => f.Path == "current/index.html");
                Assert.Contains(input.Files, f => f.Path == "current/assets/delivery.json");
                return;
            }
            Assert.Equal(RunStatuses.Error, result.Status); // 第二次中断也必须停止，不允许无限重跑。
            // Key changes invalidate the original execution permit before rotation. A role-only
            // change leaves that permit live and is caught before a new workspace gets any input.
            var keyRevoked = scoped && revoked != null;
            Assert.Equal(reclaimed && !keyRevoked, result.DeliveryWorkspaceRestart != null);
            if (keyRevoked)
                Assert.False(await coordinator.ValidateAsync(proofs.Single(), beforeDispatch: false, default));
            if (availability != null)
                Assert.Equal(availability switch { "project-changed" or "offline" => 0, "pending-ready" or "retry-duplicate" or "retry-policy" => 2, _ => 1 }, providerReads);
            if (availability != null && expectedStarts == 1)
                Assert.Equal(availability is "project-changed" or "session-changed"
                    ? "workspace_restart_identity_changed" : "workspace_restart_unverified", result.LifecycleFailureCode);
            sessions.Verify(x => x.SendMessageAsync(run.UserId, It.IsAny<string>(),
                It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()), Times.Exactly(expectedStarts));
            Assert.Equal(expectedStarts, proofs.Count);
            Assert.Single(proofs.Distinct());
            Assert.Equal(Enumerable.Range(1, expectedStarts), modelCounts);
            Assert.Equal(run.TaskPermitId, result.TaskPermitId);
            Assert.Equal(0, result.DeliveryTurnRevision);
            Assert.Null(result.DeliveryCheckpoint);
            Assert.Equal(availability is "session-changed" or "retry-duplicate" or "retry-policy" ? 2 : expectedStarts, created);
            sessions.Verify(x => x.StopAsync(run.UserId, It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Exactly(created));
            if (expectedStarts == 2)
            {
                Assert.Equal(inputs[0], inputs[1]);
                Assert.Equal(launches[0].WorkspaceTransfer.InputSha256, launches[1].WorkspaceTransfer.InputSha256);
                Assert.NotEqual(launches[0].WorkspaceTransfer.TransferToken, launches[1].WorkspaceTransfer.TransferToken);
                Assert.NotEqual(launches[0].ModelApiKey, launches[1].ModelApiKey);
                Assert.True(rejectedOldCredentials);
                Assert.Equal("active", result.ResolvedModel);
            }
        }
        finally { root.Delete(true); }
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRestart_RotatesOwnerOnceWithoutOverwritingNewDecisionsOrPaidBudget()
    {
        var now = Now;
        var deadline = now.AddMinutes(6);
        var run = DeliveryInterrupted(now);
        await InsertAsync(run, CurrentScope);
        // 断线后、取得停止回执前到达的作者补答必须留给它原有的许可。
        await _db.DesignArtifactRuns.UpdateOneAsync(x => x.Id == run.Id, Builders<DesignArtifactRun>.Update
            .Set(x => x.DeliveryNextPermitId, "author-permit")
            .Set(x => x.DeliveryCorrectionRevision, 2)
            .Set(x => x.RuntimeModelCallCount, 16));
        var claims = await Task.WhenAll(new[] { "new-a", "new-b" }.Select(owner =>
            HostedSiteEditRunWorker.TryRotateInterruptedDeliveryAsync(_db, run, "session", deadline, owner, now, "project-1")));
        var current = Assert.Single(claims.OfType<DesignArtifactRun>());
        Assert.Contains(current.LeaseOwnerId, new[] { "new-a", "new-b" });
        Assert.Equal("first-permit", current.TaskPermitId);
        Assert.Equal("author-permit", current.DeliveryNextPermitId);
        Assert.Equal(2, current.DeliveryCorrectionRevision);
        Assert.Equal(1, current.DeliveryTurnRevision);
        Assert.Equal(16, current.RuntimeModelCallCount);
        Assert.Equal(deadline, current.RuntimeTicketExpiresAt);
        Assert.True(current.RuntimeTicketExpiresAt < run.RuntimeTicketExpiresAt);
        Assert.Equal(run.WorkspaceInputSha256, current.WorkspaceInputSha256);
        Assert.Equal(run.WorkspaceInputAssetKey, current.WorkspaceInputAssetKey);
        Assert.Equal(run.DeliveryCheckpoint, current.DeliveryCheckpoint);
        Assert.Equal(deadline, current.DeliveryWorkspaceRestart!.Deadline);
        Assert.Equal("project-1", current.DeliveryWorkspaceRestart.CdsProjectId);
        Assert.Equal("session", current.DeliveryWorkspaceRestart.SessionId);
        Assert.Equal(1, current.DeliveryWorkspaceRestart.TurnRevision);
        Assert.Null(await HostedSiteEditRunWorker.TryRotateInterruptedDeliveryAsync(
            _db, current, "session", deadline, "third", now, "project-1"));
        var stale = DesignArtifactWorkspaceBroker.BuildActiveWorkspaceFilter(run.Id, "expired-worker", now);
        Assert.False(await _db.DesignArtifactRuns.Find(stale).AnyAsync());
    }

    [DesignScopeMongoFact]
    public async Task DeliveryRestart_CannotStealChangedCancelledExpiredOrSavedWork()
    {
        var now = Now;
        var index = 0;
        foreach (var mutate in new Action<DesignArtifactRun>[]
        {
            x => x.WorkspaceResultAssetKey = "saved", x => x.WorkspacePendingResultAssetKey = "writing",
            x => x.WorkspacePendingResultAttemptId = "writing", x => x.WorkspaceRejectedResultAssetKey = "rejected",
            x => x.LeaseOwnerId = "another", x => x.LeaseExpiresAt = now, x => x.RuntimeTicketExpiresAt = now,
            x => x.Status = RunStatuses.Error, x => x.DeliveryRuntimeSessionId = "next",
            x => x.CancelRequestedAt = now, x => x.DeliveryWaitingSince = now, x => x.TaskPermitId = "new",
            x => x.WorkspaceInputSha256 = "changed", x => x.RuntimeConnectionId = "different",
            x => x.DeliveryTurnRevision++, x => x.UserId = "another", x => x.DeploymentSlug = "another",
            x => x.DeliverySessionContainers = false
        })
        {
            var run = DeliveryInterrupted(now);
            run.Id += ++index;
            var changed = DeliveryInterrupted(now);
            changed.Id = run.Id;
            mutate(changed);
            await InsertAsync(changed, changed.DeploymentSlug);
            Assert.Null(await HostedSiteEditRunWorker.TryRotateInterruptedDeliveryAsync(
                _db, run, "session", now.AddMinutes(3), "next-owner", now, "project-1"));
            Assert.Null((await Read(run.Id)).DeliveryWorkspaceRestart);
        }
        var active = DeliveryInterrupted(now);
        await InsertAsync(active, CurrentScope);
        Assert.Null(await HostedSiteEditRunWorker.TryRotateInterruptedDeliveryAsync(
            _db, active, "session", now, "next-owner", now, "project-1"));
    }

    private static DesignArtifactRun DeliveryWithReturnedCourse(DateTime now)
    {
        var run = DeliveryInterrupted(now);
        run.WorkspaceResultAssetKey = "returned-package";
        run.WorkspaceResultSha256 = new string('e', 64);
        run.WorkspaceManifestSha256 = new string('f', 64);
        run.DeliveryCorrections = [new("answer", 1, "作者已补答", now.AddMinutes(-1))];
        return run;
    }

    [DesignScopeMongoFact]
    public async Task DeliveryOutlineRepair_RechecksCommittedReplacementEvenAfterLosingLocalDisk()
    {
        const string html = "<!doctype html><html><body>第二次结果</body></html>";
        var run = DeliveryWithReturnedCourse(Now);
        run.DeliveryCheckpoint = new("old", new string('9', 64), "previous", "input", 1, CurrentScope, Now);
        run.LocalDeliveryResultPackage = BuildTrustedResultPackage(run.Id, run.WorkspaceBaseRevision!, html);
        run.WorkspaceResultSha256 = HashBytes(run.LocalDeliveryResultPackage);
        await InsertAsync(run, CurrentScope);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.As<IAssetStorageRuntimeInfo>().SetupGet(s => s.ProviderName).Returns("local");
        storage.Setup(s => s.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync((byte[]?)null);
        var broker = new DesignArtifactWorkspaceBroker(_db, storage.Object,
            new EphemeralDataProtectionProvider(), new ConfigurationBuilder().Build(), Mock.Of<IDesignArtifactGatewayGrantService>());
        await Assert.ThrowsAsync<InvalidOperationException>(() => broker.ReadDeliveryResultAsync(run));
        await Assert.ThrowsAsync<InvalidOperationException>(() => broker.ReadDeliveryCheckpointAsync(run));
        Assert.Equal(html, (await broker.ReadResultAsync(run.Id, default)).IndexHtml);
        await _db.DesignArtifactRuns.UpdateOneAsync(r => r.Id == run.Id,
            Builders<DesignArtifactRun>.Update.Set(r => r.WorkspaceResultSha256, new string('3', 64)));
        await Assert.ThrowsAsync<InvalidOperationException>(() => broker.ReadResultAsync(run.Id, default));
    }

    [DesignScopeMongoTheory]
    [InlineData("active")]
    [InlineData("crashed")]
    [InlineData("failed")]
    public async Task DeliveryOutlineRepair_HonorsAnAnswerArrivingBeforeTheSecondInput(string when)
    {
        var now = Now;
        var run = DeliveryWithReturnedCourse(now);
        var completed = new DeliveryWorkspaceCompletion("session", "project-1", now.AddMinutes(3));
        await InsertAsync(run, CurrentScope);
        var current = (await HostedSiteEditRunWorker.TryStageOutlineRepairAsync(_db, run, completed, "new", now))!;
        await _db.DesignArtifactRuns.UpdateOneAsync(r => r.Id == run.Id, Builders<DesignArtifactRun>.Update
            .Push(r => r.DeliveryCorrections, new InformationDeliveryCorrection("later", 2, "改为三章。", now))
            .Set(r => r.DeliveryCorrectionRevision, 2).Set(r => r.DeliveryNextPermitId, "next"));
        Assert.False(await DesignArtifactWorkspaceBroker.PersistPreparedWorkspaceAsync(
            _db, current.Id, current.LeaseOwnerId, "second", "next-input", "next-base",
            completed.Deadline, now, default, 1, preserveDeliveryUsage: true));
        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, now, default);
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        if (when != "active")
        {
            if (when == "failed")
                await _db.DesignArtifactRuns.UpdateOneAsync(r => r.Id == run.Id, Builders<DesignArtifactRun>.Update
                    .Set(r => r.Status, RunStatuses.Error).Set(r => r.CompletedAt, now).Set(r => r.Error, "执行环境暂时不可用"));
            await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, current.LeaseExpiresAt!.Value.AddSeconds(2), default);
        }
        else
        {
            var f = Builders<DesignArtifactRun>.Filter;
            Assert.False(await HostedSiteEditRunWorker.QueueNewerOutlineAnswerAsync(_db, _queue,
                f.Eq(r => r.LeaseOwnerId, "old"), now, default));
            var owner = f.Where(r => r.Id == current.Id && r.LeaseOwnerId == current.LeaseOwnerId);
            Assert.True(await HostedSiteEditRunWorker.QueueNewerOutlineAnswerAsync(_db, _queue, owner, now, default));
        }
        var updated = await Read(run.Id);
        Assert.Equal(RunStatuses.Queued, updated.Status);
        Assert.Equal("next", updated.TaskPermitId);
        Assert.Null(updated.DeliveryNextPermitId);
        Assert.Null(updated.LeaseOwnerId);
        Assert.Equal(current.DeliveryCheckpoint, updated.DeliveryCheckpoint);
        Assert.Equal(2, updated.DeliveryCorrectionRevision);
        Assert.Equal("改为三章。", updated.DeliveryCorrections!.Last().Text);
        Assert.Null(updated.Error);
        Assert.Null(updated.CompletedAt);
        await HostedSiteEditRunWorker.RecoverSavedDeliveryTurnsAsync(_db, _queue, now.AddMinutes(10), default);
        Assert.Equal(run.Id, await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
        Assert.Null(await _queue.DequeueAsync(RunKinds.DesignArtifact, TimeSpan.Zero));
    }

    [DesignScopeMongoFact]
    public async Task DeliveryOutlineRepair_TakesOneLeaseAndKeepsTheOriginalTimeUsageAndAnswers()
    {
        var now = Now;
        var run = DeliveryWithReturnedCourse(now);
        var completed = new DeliveryWorkspaceCompletion("session", "project-1", now.AddMinutes(6));
        await InsertAsync(run, CurrentScope);
        var claims = await Task.WhenAll(new[] { "new-a", "new-b" }.Select(owner =>
            HostedSiteEditRunWorker.TryStageOutlineRepairAsync(_db, run, completed, owner, now)));
        var current = Assert.Single(claims.OfType<DesignArtifactRun>());
        Assert.Equal("returned-package", current.DeliveryCheckpoint!.AssetKey);
        Assert.Equal(run.WorkspaceResultSha256, current.DeliveryCheckpoint.PackageSha256);
        Assert.Equal(run.TaskPermitId, current.TaskPermitId);
        Assert.Equal(run.DeliveryCorrectionRevision, current.DeliveryCorrectionRevision);
        Assert.Equal("answer", Assert.Single(current.DeliveryCorrections!).Id);
        Assert.Equal(run.RuntimeModelCallCount, current.RuntimeModelCallCount);
        Assert.Equal(completed.Deadline, current.RuntimeTicketExpiresAt);
        Assert.Equal(completed.Deadline, current.DeliveryOutlineRepair!.Deadline);
        Assert.Equal(run.DeliveryTurnRevision, current.DeliveryAppliedRevision);
        Assert.Null(current.DeliveryWorkspaceRestart);
        Assert.Null(current.WorkspaceResultAssetKey);
        Assert.Null(current.WorkspaceInputAssetKey);
        Assert.Null(current.DeliveryRuntimeSessionId);
        Assert.Null(current.DeliveryCorrectionsClosedAt);
        Assert.False(await _db.DesignArtifactRuns.Find(DesignArtifactWorkspaceBroker.BuildActiveWorkspaceFilter(
            run.Id, run.LeaseOwnerId, now)).AnyAsync());
        Assert.True(await DesignArtifactWorkspaceBroker.PersistPreparedWorkspaceAsync(
            _db, current.Id, current.LeaseOwnerId, "second", "next-input", "next-base",
            completed.Deadline, now, default, 1, preserveDeliveryUsage: true));
        Assert.Equal(15, (await Read(run.Id)).RuntimeModelCallCount);
    }

    [DesignScopeMongoFact]
    public async Task DeliveryOutlineRepair_DoesNotReplaceAnotherReplyOrResumeWithoutFreshAuthority()
    {
        var now = Now;
        var completed = new DeliveryWorkspaceCompletion("session", "project-1", now.AddMinutes(6));
        var index = 0;
        foreach (var alter in new Action<DesignArtifactRun>[]
        {
            x => x.DeliveryCorrectionRevision++, x => x.DeliveryNextPermitId = "next", x => x.DeliveryTurnRevision++,
            x => x.DeliveryRuntimeSessionId = "other", x => x.DeliveryCorrectionsClosedAt = now,
            x => x.CancelRequestedAt = now, x => x.Status = RunStatuses.Done, x => x.LeaseOwnerId = "new",
            x => x.TaskPermitId = "another", x => x.LeaseExpiresAt = now, x => x.RuntimeTicketExpiresAt = now,
            x => x.WorkspaceResultAssetKey = null, x => x.WorkspaceInputSha256 = "changed",
            x => x.WorkspaceResultSha256 = "changed", x => x.WorkspacePendingResultAttemptId = "uploading",
            x => x.UserId = "other", x => x.RuntimeConnectionId = "other", x => x.DeploymentSlug = "other",
            x => x.DeliveryWorkspaceRestart = new("previous", 1, now, completed.Deadline, "project-1"),
            x => x.DeliveryOutlineRepair = new("previous", 1, now, completed.Deadline, "project-1"),
        })
        {
            var run = DeliveryWithReturnedCourse(now);
            run.Id += ++index;
            var changed = DeliveryWithReturnedCourse(now);
            changed.Id = run.Id;
            alter(changed);
            await InsertAsync(changed, changed.DeploymentSlug);
            Assert.Null(await HostedSiteEditRunWorker.TryStageOutlineRepairAsync(_db, run, completed, "next", now));
        }
        var active = DeliveryWithReturnedCourse(now);
        await InsertAsync(active, CurrentScope);
        Assert.Null(await HostedSiteEditRunWorker.TryStageOutlineRepairAsync(_db, active, completed with { Deadline = now }, "next", now));
        Assert.Null(await HostedSiteEditRunWorker.TryStageOutlineRepairAsync(_db, active, completed with { SessionId = "other" }, "next", now));
    }

    private static DesignArtifactRun DeliveryInterrupted(DateTime now)
    {
        var run = Run("interrupted", RunStatuses.Running);
        run.DeploymentSlug = CurrentScope;
        run.Runtime = DesignArtifactRuntimes.OpenDesign;
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliverySessionContainers = true;
        run.DeliveryRuntimeSessionId = "session";
        run.DeliveryCorrectionRevision = run.DeliveryTurnRevision = 1;
        run.DeliveryCheckpoint = new("original", "package", "base", "input", 0, CurrentScope, now);
        run.RuntimeConnectionId = "connection";
        run.TaskPermitId = "first-permit";
        run.LeaseOwnerId = "expired-worker";
        run.LeaseExpiresAt = now.AddSeconds(40);
        run.RuntimeTicketExpiresAt = now.AddMinutes(9);
        run.WorkspaceInputAssetKey = "input-1";
        run.WorkspaceInputSha256 = new string('a', 64);
        run.WorkspaceBaseRevision = "revision";
        run.RuntimeModelCallCount = 15;
        return run;
    }

    private static DesignArtifactRun Run(string id, string status) => new()
    {
        Id = id, UserId = "owner", Status = status, CreatedAt = Now.AddMinutes(-10), UpdatedAt = Now.AddMinutes(-5),
    };
    private Task InsertAsync(DesignArtifactRun run, string? scope)
    {
        var document = run.ToBsonDocument();
        document["DeploymentSlug"] = scope == null ? BsonNull.Value : scope;
        return _db.Database.GetCollection<BsonDocument>(_db.DesignArtifactRuns.CollectionNamespace.CollectionName).InsertOneAsync(document);
    }
    private Task<DesignArtifactRun> Read(string id) => _db.DesignArtifactRuns.Find(item => item.Id == id).FirstAsync();
    private Task<BsonDocument> Raw(string id) => _db.Database.GetCollection<BsonDocument>(
        _db.DesignArtifactRuns.CollectionNamespace.CollectionName).Find(new BsonDocument("_id", id)).FirstAsync();
    public async Task DisposeAsync()
    {
        foreach (var (name, value) in _previousEnvironment) Environment.SetEnvironmentVariable(name, value);
        if (_databaseName.StartsWith("design_scope_synthetic_", StringComparison.Ordinal))
            await new MongoClient(_connection).DropDatabaseAsync(_databaseName);
    }
}

public sealed class DesignScopeMongoFactAttribute : FactAttribute
{
    public DesignScopeMongoFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("DESIGN_RUN_MONGO_TEST_CONNECTION")))
            Skip = "需要独立 Mongo 127.0.0.1:27389 与显式 DESIGN_RUN_MONGO_TEST_CONNECTION；不连接应用 Mongo。";
    }
}
public sealed class DesignScopeMongoTheoryAttribute : TheoryAttribute
{
    public DesignScopeMongoTheoryAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("DESIGN_RUN_MONGO_TEST_CONNECTION")))
            Skip = "需要独立 Mongo 127.0.0.1:27389 与显式 DESIGN_RUN_MONGO_TEST_CONNECTION；不连接应用 Mongo。";
    }
}
