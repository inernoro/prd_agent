using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using Xunit;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Microsoft.Extensions.Logging.Abstractions;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace PrdAgent.Api.Tests.Controllers;

public class HostedSiteReviewVersionAccessTests
{
    [Fact]
    [Trait("Category", "Integration")]
    public async Task RelatedTeamAndGroupSync_NeverExposesRestrictedSiteWhileActivityIsPending()
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite();
            await db.HostedSites.InsertOneAsync(site);
            await db.WebPageGroups.InsertOneAsync(new WebPageGroup {
                Id = "restricted", TeamId = "team", Visibility = WebPageGroupVisibility.Restricted,
            });
            var teams = new Mock<ITeamService>(MockBehavior.Strict);
            teams.Setup(t => t.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync(new List<string> { "team" });
            teams.Setup(t => t.GetMyWebHostingTeamRolesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string user, CancellationToken _) => new Dictionary<string, string> { ["team"] = user == "owner" ? "owner" : "viewer" });
            var logging = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var activity = new Mock<ITeamActivityService>(MockBehavior.Strict);
            activity.Setup(a => a.LogForTeamsAsync(It.IsAny<IEnumerable<string>>(), It.IsAny<string>(), "owner",
                It.IsAny<string>(), "site", "site", It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .Returns(async () => { logging.TrySetResult(true); await release.Task; throw new IOException("activity unavailable"); });
            var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
            storage.Setup(s => s.BuildUrlForKey("current.html")).Returns("https://assets.example/current.html");
            var service = new HostedSiteService(db, storage.Object, null!, null!, teams.Object, activity.Object, null!, null!, NullLogger<HostedSiteService>.Instance);
            Assert.Null(await service.GetByIdAsync("site", "viewer", CancellationToken.None));
            var syncing = service.SetSharedTeamsAndGroupAsync("site", "owner", new() { "team" }, "restricted");
            try
            {
                await logging.Task.WaitAsync(TimeSpan.FromSeconds(10));
                var saved = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
                Assert.Equal(new[] { "team" }, saved.SharedTeamIds);
                Assert.Equal("restricted", saved.GroupId);
                Assert.Null(await service.GetByIdAsync("site", "viewer", CancellationToken.None));
            }
            finally { release.TrySetResult(true); }
            var result = await syncing;
            Assert.Equal("restricted", result!.GroupId);
            Assert.Null(await service.GetByIdAsync("site", "viewer", CancellationToken.None));
            var cleared = await service.SetSharedTeamsAndGroupAsync("site", "owner", new(), null);
            Assert.Empty(cleared!.SharedTeamIds);
            Assert.Null(cleared.GroupId);
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData("editor")]
    [InlineData("viewer")]
    public async Task RelatedRestrictedGroupSync_RejectsNonOwnerBeforeAnyMembershipWrite(string role)
    {
        await WithReviewDb(async db =>
        {
            await db.HostedSites.InsertOneAsync(ReviewSite());
            await db.WebPageGroups.InsertOneAsync(new WebPageGroup { Id = "restricted", TeamId = "team", Visibility = WebPageGroupVisibility.Restricted });
            var teams = new Mock<ITeamService>(MockBehavior.Strict);
            teams.Setup(t => t.GetMyWebHostingTeamRolesAsync("owner", It.IsAny<CancellationToken>()))
                .ReturnsAsync(new Dictionary<string, string> { ["team"] = role });
            var service = new HostedSiteService(db, null!, null!, null!, teams.Object, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            await Assert.ThrowsAsync<UnauthorizedAccessException>(() => service.SetSharedTeamsAndGroupAsync("site", "owner", new() { "team" }, "restricted"));
            var saved = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
            Assert.Empty(saved.SharedTeamIds);
            Assert.Null(saved.GroupId);
        });
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task RelatedDocuments_PreserveSavedOrderAndAppendAutomaticReferences()
    {
        await WithReviewDb(async db =>
        {
            var documents = new[] { ReviewSite(), ReviewSite(), ReviewSite() };
            documents[1].Id = "second"; documents[2].Id = "automatic";
            await db.HostedSites.InsertManyAsync(documents);
            await db.HostedDocumentGroups.InsertOneAsync(new HostedDocumentGroup {
                OwnerUserId = "owner", SiteIds = new() { "second", "site" }, MainSiteId = "site",
            });
            await db.HostedSiteComments.InsertOneAsync(new HostedSiteComment {
                SiteId = "second", AuthorUserId = "owner", AuthorName = "作者",
                Content = "/web-pages?openSite=site /web-pages?openSite=automatic",
                ContentVersion = HostedSiteCommentRules.VersionKey(documents[1].ContentVersion),
            });
            var service = new Mock<IHostedSiteService>(MockBehavior.Strict);
            service.Setup(s => s.GetByIdAsync(It.IsAny<string>(), "owner", It.IsAny<CancellationToken>()))
                .ReturnsAsync((string id, string _, CancellationToken __) => documents.FirstOrDefault(site => site.Id == id));
            service.Setup(s => s.CanEditSiteAsync(It.IsAny<HostedSite>(), "owner", It.IsAny<CancellationToken>())).ReturnsAsync(true);
            using var provider = new ServiceCollection().AddSingleton<IConfiguration>(new ConfigurationBuilder().Build()).BuildServiceProvider();
            var controller = ReviewController(service.Object, db, new Mock<IAssetStorage>(MockBehavior.Strict).Object, "owner");
            controller.HttpContext.RequestServices = provider;
            controller.HttpContext.Request.Host = new HostString("map.example.test");
            var response = Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(await controller.GetRelatedDocuments("site")).Value);
            using var json = JsonDocument.Parse(JsonSerializer.Serialize(response.Data));
            var items = json.RootElement.GetProperty("items").EnumerateArray().ToList();
            Assert.Equal(new[] { "second", "site", "automatic" }, items.Select(x => x.GetProperty("Id").GetString()));
            Assert.Equal("site", json.RootElement.GetProperty("mainSiteId").GetString());
            Assert.False(items[2].GetProperty("isManual").GetBoolean());
        });
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task RelatedDocuments_SelfAndUnreadableReferencesDoNotBecomeRelated()
    {
        await WithReviewDb(async db =>
        {
            var current = ReviewSite();
            var hidden = ReviewSite();
            hidden.Id = "hidden";
            hidden.OwnerUserId = "other-user";
            await db.HostedSites.InsertManyAsync([current, hidden]);
            await db.HostedDocumentGroups.InsertOneAsync(new HostedDocumentGroup
            {
                OwnerUserId = "owner", SiteIds = ["site", "site"], MainSiteId = "site",
            });
            await db.HostedSiteComments.InsertOneAsync(new HostedSiteComment
            {
                SiteId = "site", AuthorUserId = "owner", Content = "/web-pages?openSite=site /web-pages?openSite=hidden",
                ContentVersion = HostedSiteCommentRules.VersionKey(current.ContentVersion),
            });
            var service = new Mock<IHostedSiteService>(MockBehavior.Strict);
            service.Setup(s => s.GetByIdAsync(It.IsAny<string>(), "owner", It.IsAny<CancellationToken>()))
                .ReturnsAsync((string id, string _, CancellationToken __) => id == "site" ? current : null);
            service.Setup(s => s.CanEditSiteAsync(current, "owner", It.IsAny<CancellationToken>())).ReturnsAsync(true);
            using var provider = new ServiceCollection().AddSingleton<IConfiguration>(new ConfigurationBuilder().Build()).BuildServiceProvider();
            var controller = ReviewController(service.Object, db, new Mock<IAssetStorage>(MockBehavior.Strict).Object, "owner");
            controller.HttpContext.RequestServices = provider;
            controller.HttpContext.Request.Host = new HostString("map.example.test");

            var detail = Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(await controller.GetRelatedDocuments("site")).Value);
            using var detailJson = JsonDocument.Parse(JsonSerializer.Serialize(detail.Data));
            var item = Assert.Single(detailJson.RootElement.GetProperty("items").EnumerateArray());
            Assert.Equal("site", item.GetProperty("Id").GetString());
            Assert.False(item.GetProperty("isMain").GetBoolean());

            var summary = Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(await controller.RelatedSummaries("site")).Value);
            using var summaryJson = JsonDocument.Parse(JsonSerializer.Serialize(summary.Data));
            var document = summaryJson.RootElement.GetProperty("items").GetProperty("site");
            Assert.Equal(0, document.GetProperty("count").GetInt32());
            Assert.False(document.GetProperty("isMain").GetBoolean());

            var candidates = Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(await controller.RelatedCandidates("site", null)).Value);
            using var candidatesJson = JsonDocument.Parse(JsonSerializer.Serialize(candidates.Data));
            Assert.Empty(candidatesJson.RootElement.GetProperty("items").EnumerateArray());
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(null)]
    [InlineData("other-reader")]
    [InlineData("team-reader")]
    public async Task RelatedDocuments_ExistingSharePreviewsManualVideoWithoutNewShareOrAccountRights(string? viewer)
    {
        await WithReviewDb(async db =>
        {
            HostedSite Member(string id)
            {
                var site = ReviewSite();
                site.Id = site.Title = id;
                site.Files[0].CosKey = id + ".html";
                return site;
            }
            var page = Member("page");
            page.SharedTeamIds = ["team"];
            var video = Member("video");
            video.WrappedAssetType = "video";
            var film = Member("film");
            film.SourceType = "quick-creation";
            film.SourceRef = "code-film:demo";
            var differentOwner = Member("different-owner");
            differentOwner.OwnerUserId = "someone-else";
            var sensitive = Member("protected");
            sensitive.PublishedRevisionId = "missing-published-pointer";
            await db.HostedSites.InsertManyAsync([page, video, film, differentOwner, sensitive, Member("mentioned"), Member("new-film")]);
            await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink {
                Token = "existing", SiteId = page.Id, CreatedBy = "owner", Visibility = "public",
                AccessLevel = "password", Password = "reading",
            });
            await db.HostedDocumentGroups.InsertOneAsync(new HostedDocumentGroup {
                OwnerUserId = "owner", SiteIds = ["page", "video", "film", "protected"], MainSiteId = "page",
            });
            await db.HostedSiteComments.InsertManyAsync(new[] { page, film }.Select(site => new HostedSiteComment {
                SiteId = site.Id, AuthorUserId = "owner", AuthorName = "作者", Content = "/web-pages?openSite=mentioned",
                ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion),
            }));
            var teams = new Mock<ITeamService>(MockBehavior.Strict);
            teams.Setup(x => x.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string user, CancellationToken _) => user == "team-reader" ? new List<string> { "team" } : new List<string>());
            teams.Setup(x => x.GetMyWebHostingTeamRolesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string user, CancellationToken _) => user == "team-reader"
                    ? new Dictionary<string, string> { ["team"] = "viewer" } : new Dictionary<string, string>());
            var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns((string key) => "/local-assets/" + key);
            var bytes = QuickCreationBrowserPlayback.BuildHostedHtml("讲解", """{"version":1,"aac":"AUDIO","scenes":[]}"""u8.ToArray());
            storage.Setup(s => s.TryOpenReadByKeyAsync("film.html", It.IsAny<CancellationToken>()))
                .ReturnsAsync(() => new AssetReadHandle(new MemoryStream(bytes), "text/html", bytes.Length));
            var service = new HostedSiteService(db, storage.Object, null!, new SharePasswordService(), teams.Object, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            using var provider = new ServiceCollection().AddSingleton<IConfiguration>(new ConfigurationBuilder().Build()).BuildServiceProvider();
            var controller = new WebPagesController(service, null!, null!, db, teams.Object, null!,
                new HostedSitePrivateSourceGate(new MongoHostedSitePrivateSourceStore(db)), storage.Object)
            { ControllerContext = ReviewController(service, db, storage.Object, viewer).ControllerContext };
            controller.HttpContext.RequestServices = provider;
            controller.Request.Host = new HostString("map.example.test");
            using var body = new MemoryStream();
            controller.Response.Body = body;
            JsonElement Data(IActionResult result) => JsonSerializer.SerializeToElement(
                Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(result).Value).Data, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            async Task<IActionResult> Open(string id, string password = "reading") =>
                await controller.GetShareSiteContent("existing", id, password, "page");

            if (viewer != "team-reader")
            {
                Assert.IsType<UnauthorizedObjectResult>(await controller.GetShareRelatedDocuments("existing", "page", null));
                Assert.IsType<UnauthorizedObjectResult>(await Open("film", "wrong"));
            }
            else Assert.IsType<OkObjectResult>(await controller.GetShareRelatedDocuments("existing", "page", null));
            // 旧版只建立导航关系。更新前发出的单页分享在作者确认前仍只展示原网页。
            Assert.Single(Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").EnumerateArray());
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            if (viewer == "team-reader")
            {
                Assert.Single(Data(await controller.GetRelatedDocuments("page")).GetProperty("items").EnumerateArray());
                Assert.IsType<NotFoundObjectResult>(await controller.GetSiteContent("film", true, "page"));
            }
            var owner = ReviewController(service, db, storage.Object, "owner");
            owner.HttpContext.RequestServices = provider;
            owner.Request.Host = controller.Request.Host;
            var old = Data(await owner.GetRelatedDocuments("page"));
            Assert.True(old.GetProperty("readerPreviewPending").GetBoolean());
            List<string> ids = ["page", "video", "film", "protected"];
            if (viewer != null)
                Assert.IsType<NotFoundObjectResult>(await controller.SaveRelatedDocuments("page", new(ids, "page", 1, true)));
            var unchanged = Data(await owner.SaveRelatedDocuments("page", new(ids, "page", 1)));
            Assert.True(unchanged.GetProperty("readerPreviewPending").GetBoolean());
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            Assert.IsType<ConflictObjectResult>(await owner.SaveRelatedDocuments("page", new(ids, "page", 1, true)));
            var confirmed = Data(await owner.SaveRelatedDocuments("page", new(ids, "page", 2, true)));
            Assert.False(confirmed.GetProperty("readerPreviewPending").GetBoolean());

            // 自动加入的影片不在已确认名单中。即使名单里混入别人的成员，仍要核对所有者。
            await db.HostedDocumentGroups.UpdateOneAsync(x => x.MainSiteId == "page", Builders<HostedDocumentGroup>.Update
                .AddToSetEach(x => x.SiteIds, new[] { "different-owner", "new-film" })
                .AddToSet(x => x.ReaderPreviewSiteIds, "different-owner"));
            var data = Data(await controller.GetShareRelatedDocuments("existing", "page", "reading"));
            Assert.False(data.GetProperty("canManage").GetBoolean());
            var items = data.GetProperty("items").EnumerateArray().ToList();
            Assert.Equal(new[] { "page", "video", "film" }, items.Select(x => x.GetProperty("id").GetString()));
            foreach (var item in items.Skip(1))
            {
                Assert.True(item.GetProperty("isVideo").GetBoolean());
                Assert.False(item.GetProperty("canEditTags").GetBoolean());
                Assert.Empty(item.GetProperty("mentions").EnumerateArray());
                var preview = item.GetProperty("preview");
                Assert.True(preview.GetProperty("useShareAccess").GetBoolean());
                Assert.Equal("page", preview.GetProperty("relatedFromSiteId").GetString());
                var id = item.GetProperty("id").GetString();
                Assert.StartsWith("/local-assets/" + id + ".html", preview.GetProperty("siteUrl").GetString());
                Assert.Equal("/s/wp/existing?siteId=" + id, item.GetProperty("href").GetString());
            }
            // 仅可从有效的原网页进入，原有分享范围及关联目标的独立权限均不变。
            Assert.IsType<NotFoundObjectResult>(await controller.GetShareSiteContent("existing", "film", "reading"));
            Assert.IsType<NotFoundObjectResult>(await controller.GetShareRelatedDocuments("existing", "film", "reading"));
            foreach (var id in new[] { "different-owner", "new-film", "mentioned", "protected", "page", "missing" })
                Assert.IsType<NotFoundObjectResult>(await Open(id));
            Assert.IsType<EmptyResult>(await Open("film"));
            using (var result = JsonDocument.Parse(body.ToArray()))
                Assert.Contains("AUDIO", result.RootElement.GetProperty("data").GetProperty("html").GetString());
            Assert.Equal(1, await db.WebPageShareLinks.CountDocumentsAsync(_ => true));
            if (viewer != null)
            {
                Assert.Null(await service.GetByIdAsync("film", viewer, CancellationToken.None));
                Assert.IsType<NotFoundObjectResult>(await controller.GetSiteContent("film", false, "page"));
                if (viewer == "team-reader")
                {
                    var summary = Data(await controller.RelatedSummaries("page,film")).GetProperty("items");
                    Assert.Equal(2, summary.GetProperty("page").GetProperty("count").GetInt32());
                    Assert.Equal("page", summary.GetProperty("page").GetProperty("video").GetProperty("relatedFromSiteId").GetString());
                    Assert.False(summary.TryGetProperty("film", out _));
                    Assert.Equal(3, Data(await controller.GetRelatedDocuments("page")).GetProperty("items").GetArrayLength());
                    Assert.IsType<EmptyResult>(await controller.GetSiteContent("film", true, "page"));
                }
                else Assert.IsType<NotFoundObjectResult>(await controller.GetSiteContent("film", true, "page"));
            }
            await db.WebPageShareLinks.UpdateOneAsync(x => x.Token == "existing", Builders<WebPageShareLink>.Update.Set(x => x.ShareType, "collection"));
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            Assert.Single(Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").EnumerateArray());
            await db.WebPageShareLinks.UpdateOneAsync(x => x.Token == "existing", Builders<WebPageShareLink>.Update
                .Set(x => x.ShareType, "single").Set(x => x.ExpiresAt, DateTime.UtcNow.AddHours(-1)));
            Assert.IsType<BadRequestObjectResult>(await Open("film"));
            await db.WebPageShareLinks.UpdateOneAsync(x => x.Token == "existing", Builders<WebPageShareLink>.Update
                .Set(x => x.ExpiresAt, null).Set(x => x.IsRevoked, true));
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            await db.WebPageShareLinks.UpdateOneAsync(x => x.Token == "existing", Builders<WebPageShareLink>.Update.Set(x => x.IsRevoked, false));
            await db.HostedDocumentGroups.DeleteOneAsync(x => x.MainSiteId == "page");
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            Assert.Single(Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").EnumerateArray());

            // 新版明确保存后，已发出的原分享立即生效。旧客户端移除再添加也不能恢复已移除的授权。
            Assert.IsType<OkObjectResult>(await owner.SaveRelatedDocuments("page", new(ids, "page", 0, true)));
            Assert.Equal(3, Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").GetArrayLength());
            Assert.IsType<OkObjectResult>(await owner.SaveRelatedDocuments("page", new(["page", "video"], "page", 1)));
            Assert.IsType<OkObjectResult>(await owner.SaveRelatedDocuments("page", new(ids, "page", 2)));
            Assert.IsType<NotFoundObjectResult>(await Open("film"));
            Assert.Equal(2, Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").GetArrayLength());
            Assert.IsType<OkObjectResult>(await owner.SaveRelatedDocuments("page", new(ids, "page", 3, false)));
            Assert.Single(Data(await controller.GetShareRelatedDocuments("existing", "page", "reading")).GetProperty("items").EnumerateArray());
        });
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task CollectionDiscussionResolution_UsesSelectedMemberAndPreservesShareBoundary()
    {
        await WithReviewDb(async db =>
        {
            var documents = new[] { ReviewSite(), ReviewSite(), ReviewSite() };
            documents[1].Id = "second"; documents[2].Id = "outside";
            await db.HostedSites.InsertManyAsync(documents);
            await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink {
                Token = "collection", ShareType = "collection", SiteIds = new() { "site", "second" },
                CreatedBy = "owner", Visibility = "public",
            });
            await db.HostedSiteComments.InsertManyAsync(documents.Select(site => new HostedSiteComment {
                Id = "thread-" + site.Id, SiteId = site.Id, AuthorUserId = "owner", Content = "discussion",
                ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion),
            }));
            var service = new HostedSiteService(db, null!, null!, null!, null!, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            var controller = ReviewController(service, db, new Mock<IAssetStorage>(MockBehavior.Strict).Object, "owner");
            foreach (var id in new[] { "site", "second" })
            {
                Assert.IsType<OkObjectResult>(await controller.SetShareCommentResolved("collection", "thread-" + id, null,
                    new SetCommentResolvedRequest { Resolved = true }, id));
                Assert.True((await db.HostedSiteComments.Find(c => c.Id == "thread-" + id).FirstAsync()).IsResolved);
                Assert.IsType<OkObjectResult>(await controller.SetShareCommentResolved("collection", "thread-" + id, null,
                    new SetCommentResolvedRequest { Resolved = false }, id));
                Assert.False((await db.HostedSiteComments.Find(c => c.Id == "thread-" + id).FirstAsync()).IsResolved);
            }
            // 即使是所有者，也不能借合集 token 修改不在合集中的文档或另一成员的讨论。
            Assert.Equal(404, (await service.SetCommentResolvedByShareAsync("collection", null, "thread-outside", "owner", true, siteId: "outside")).HttpStatus);
            Assert.Equal(404, (await service.SetCommentResolvedByShareAsync("collection", null, "thread-second", "owner", true, siteId: "site")).HttpStatus);
            Assert.False((await db.HostedSiteComments.Find(c => c.Id == "thread-outside").FirstAsync()).IsResolved);
            // 不传目标的旧客户端仍操作首份文档；撤销分享后不能再修改。
            Assert.Null((await service.SetCommentResolvedByShareAsync("collection", null, "thread-site", "owner", true)).Error);
            await db.WebPageShareLinks.UpdateOneAsync(s => s.Token == "collection", Builders<WebPageShareLink>.Update.Set(s => s.IsRevoked, true));
            Assert.Equal(404, (await service.SetCommentResolvedByShareAsync("collection", null, "thread-second", "owner", true, siteId: "second")).HttpStatus);
            Assert.False((await db.HostedSiteComments.Find(c => c.Id == "thread-second").FirstAsync()).IsResolved);
        });
    }

    [Theory]
    [InlineData("create-zip", null, false)]
    [InlineData("create-zip", null, true)]
    [InlineData("create-zip", "目录/report.md", false)]
    [InlineData("replace-zip", null, false)]
    [InlineData("replace-html", null, false)]
    public async Task CommittedUpload_ReturnsPublishedSiteWithoutPostCommitSnapshotWork(string operation, string? entryFile, bool directory)
    {
        var published = ReviewSite();
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        if (operation == "create-zip")
            sites.Setup(x => x.CreateFromZipAsync("owner", It.IsAny<Stream>(), "page", null, null,
                It.IsAny<List<string>>(), null, It.IsAny<CancellationToken>(), "upload", null, directory ? string.Empty : entryFile, null)).ReturnsAsync(published);
        else if (operation == "replace-zip")
            sites.Setup(x => x.ReuploadAsync("site", "owner", It.IsAny<Stream>(), "page.zip", null,
                It.IsAny<CancellationToken>(), "upload", null, null, null, null)).ReturnsAsync(published);
        else
            sites.Setup(x => x.ReuploadAsync("site", "owner", It.IsAny<byte[]>(), "page.html", null,
                It.IsAny<CancellationToken>(), "upload", null)).ReturnsAsync(published);
        var progress = new Mock<IUploadProgressService>(MockBehavior.Strict);
        progress.Setup(x => x.CompleteAsync("upload", It.IsAny<CancellationToken>())).Returns(Task.CompletedTask);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        var controller = new WebPagesController(sites.Object, null!, progress.Object,
            new MongoDbContext("mongodb://127.0.0.1:27018", "unused_upload_test"), null!, null!, assetStorage: storage.Object)
        { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", "owner") }, "test")) } } };
        using var bytes = new MemoryStream(new byte[] { 1 });
        var file = new FormFile(bytes, 0, 1, "file", operation == "replace-html" ? "page.html" : "page.zip");
        var result = operation == "create-zip"
            ? await controller.Upload(file, null, null, null, null, "upload", entryFile, directory)
            : await controller.Reupload("site", file, "upload");
        Assert.Same(published, Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(result).Value).Data);
        sites.VerifyAll(); sites.VerifyNoOtherCalls(); storage.VerifyNoOtherCalls();
        progress.Verify(x => x.CompleteAsync("upload", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData("entry")]
    [InlineData("package")]
    [InlineData("reupload")]
    [InlineData("reupload-no-snapshot")]
    [InlineData("stream-no-snapshot")]
    [InlineData("reupload-missing-history")]
    [InlineData("reupload-null-history")]
    [InlineData("reupload-saved-share")]
    [InlineData("stream-saved-share")]
    [InlineData("reupload-no-snapshot-cleanup-fails")]
    [InlineData("legacy-ai-invalid-zip")]
    public async Task ExistingShare_AiAndPackagePublicationRetireTheLegacyEntry(string mode)
    {
        await WithReviewDb(async db =>
        {
            const string prefix = "web-hosting/sites/site/";
            var site = ReviewSite(); site.Files[0].CosKey = prefix + "index.html"; site.PublishedRevisionId = "baseline";
            if (mode == "legacy-ai-invalid-zip") site.Files[0].CosKey = prefix + "index.v11111111111141118111111111111111.html";
            site.Files.Add(new HostedSiteFile { Path = "style.css", CosKey = prefix + "style.css", Size = 12, MimeType = "text/css" });
            await db.HostedSites.InsertOneAsync(site);
            await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink { Token = "existing", SiteId = "site", Visibility = "public" });
            const string privateHtml = "<!doctype html><html><head><link rel='stylesheet' href='style.css'></head><body><h1>private V1</h1></body></html>";
            var baseline = ReviewRevision("baseline", site.ContentVersion);
            baseline.Html = privateHtml; baseline.PublishedEntryCosKey = site.Files[0].CosKey;
            baseline.PublishedAssetKeys = site.Files.Select(f => f.CosKey).ToList();
            baseline.CapturedContentShape = HostedSiteContentShapes.MultiFile;
            if (!mode.Contains("no-snapshot")) await db.HostedSiteRevisions.InsertOneAsync(baseline);
            if (mode.Contains("history"))
            {
                var legacy = ReviewRevision("legacy-without-manifest", site.ContentVersion.AddDays(-1));
                legacy.PublishedEntryCosKey = null;
                await db.HostedSiteRevisions.InsertOneAsync(legacy);
                var raw = db.HostedSiteRevisions.Database.GetCollection<MongoDB.Bson.BsonDocument>("hosted_site_revisions");
                var update = mode.Contains("missing")
                    ? Builders<MongoDB.Bson.BsonDocument>.Update.Unset("PublishedAssetKeys")
                    : Builders<MongoDB.Bson.BsonDocument>.Update.Set("PublishedAssetKeys", MongoDB.Bson.BsonNull.Value);
                await raw.UpdateOneAsync(Builders<MongoDB.Bson.BsonDocument>.Filter.Eq("_id", legacy.Id), update);
            }
            var borrowed = mode.Contains("saved-share");
            if (borrowed)
            {
                // Production legacy saves borrow the original alias, including its relative assets.
                await db.HostedSites.InsertOneAsync(new HostedSite {
                    Id = "saved", OwnerUserId = "reader", SourceType = "saved-share", EntryFile = "index.html",
                    SiteUrl = "https://assets.example/" + prefix + "index.html",
                    Files = site.Files.Select(file => new HostedSiteFile {
                        Path = file.Path, CosKey = file.CosKey, Size = file.Size, MimeType = file.MimeType,
                    }).ToList(),
                });
                await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink {
                    Token = "saved-link", SiteId = "saved", CreatedBy = "reader", Visibility = "public",
                });
            }
            const string html = "<!doctype html><html><body><h1>sanitized V2</h1></body></html>";
            var bytes = System.Text.Encoding.UTF8.GetBytes(html);
            var draft = new HostedSiteRevision { Id = "draft", SiteId = "site", CreatedByUserId = "owner", Status = HostedSiteRevisionStatuses.Draft,
                BasedOnContentVersion = site.ContentVersion, Source = HostedSiteRevisionSources.AiEdit, Html = html };
            if (mode == "package")
            {
                draft.Html = HostedSiteRevisionRules.HardenGeneratedHtml(html);
                draft.VerifiedFiles = new[] { "index.html", "manifest.json" }.Select(path => {
                    var content = System.Text.Encoding.UTF8.GetBytes(path == "index.html" ? draft.Html : "{}");
                    return new HostedSiteRevisionFile { Path = path, Content = content,
                        Sha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(content)).ToLowerInvariant(),
                        MimeType = path == "index.html" ? "text/html" : "application/json" };
                }).ToList();
            }
            await db.HostedSiteRevisions.InsertOneAsync(draft);
            var objects = new Dictionary<string, byte[]> { [site.Files[0].CosKey] = System.Text.Encoding.UTF8.GetBytes(privateHtml), [prefix + "style.css"] = System.Text.Encoding.UTF8.GetBytes("h1{color:red}") };
            var storage = new Mock<IAssetStorage>();
            storage.Setup(x => x.BuildSiteKey("site", It.IsAny<string>())).Returns((string _, string path) => prefix + path);
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns((string key) => "https://assets.example/" + key);
            storage.Setup(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string key, CancellationToken _) => objects.GetValueOrDefault(key));
            storage.Setup(x => x.UploadToKeyAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<CancellationToken>(), It.IsAny<string>()))
                .Returns((string key, byte[] content, string _, CancellationToken __, string ___) => { objects[key] = content; return Task.CompletedTask; });
            storage.Setup(x => x.DeleteByKeyAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .Returns((string key, CancellationToken _) => {
                    if (mode.EndsWith("cleanup-fails")) return Task.FromException(new IOException("storage deletion unavailable"));
                    objects.Remove(key); return Task.CompletedTask;
                });
            var teams = new Mock<ITeamService>();
            teams.Setup(x => x.GetMyTeamIdsAsync("owner", It.IsAny<CancellationToken>())).ReturnsAsync(new List<string>());
            var sites = new HostedSiteService(db, storage.Object, null!, null!, teams.Object, null!, Mock.Of<IUploadProgressService>(), Mock.Of<IAskOpeningQuestionGenerator>(), NullLogger<HostedSiteService>.Instance);
            var revisions = new HostedSiteRevisionService(db, sites, storage.Object);
            if (mode == "legacy-ai-invalid-zip")
            {
                using var invalid = new MemoryStream();
                using (var zip = new System.IO.Compression.ZipArchive(invalid, System.IO.Compression.ZipArchiveMode.Create, true))
                    zip.CreateEntry("readme.txt");
                await Assert.ThrowsAsync<InvalidOperationException>(() => sites.ReuploadAsync("site", "owner", invalid.ToArray(), "invalid.zip"));
                var unchanged = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
                var savedEntry = unchanged.Files.Single(f => f.Path == "index.html").CosKey;
                var savedCss = unchanged.Files.Single(f => f.Path == "style.css").CosKey;
                Assert.StartsWith(prefix + ".versions/", savedEntry);
                Assert.Equal(privateHtml, System.Text.Encoding.UTF8.GetString(objects[savedEntry]));
                Assert.Equal("h1{color:red}", System.Text.Encoding.UTF8.GetString(objects[savedCss]));
                Assert.Equal(storage.Object.BuildUrlForKey(savedCss), new Uri(new Uri(unchanged.SiteUrl), "style.css").AbsoluteUri);
                Assert.Equal(storage.Object.BuildUrlForKey(savedEntry), unchanged.SiteUrl.Split('?')[0]);
                Assert.False(objects.ContainsKey(prefix + "style.css"));
                Assert.Equal(site.ContentVersion, unchanged.ContentVersion);
                return;
            }
            if (mode.EndsWith("cleanup-fails"))
            {
                await Assert.ThrowsAsync<InvalidOperationException>(() => sites.ReuploadAsync("site", "owner", bytes, "index.html"));
                var unchanged = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
                Assert.Equal(site.ContentVersion, unchanged.ContentVersion);
                Assert.All(objects.Values, value => Assert.DoesNotContain("sanitized V2", System.Text.Encoding.UTF8.GetString(value)));
                Assert.True(await db.HostedSiteRevisions.Find(r => r.SiteId == "site" && r.PublishedContentVersion == site.ContentVersion).AnyAsync());
                await Assert.ThrowsAsync<InvalidOperationException>(() => sites.PrepareReviewHistoryAssetsAsync("site", "owner"));
                return;
            }
            HostedSite published;
            if (mode.StartsWith("stream"))
            {
                using var zip = new MemoryStream();
                using (var archive = new System.IO.Compression.ZipArchive(zip, System.IO.Compression.ZipArchiveMode.Create, true))
                using (var target = archive.CreateEntry("index.html").Open()) await target.WriteAsync(bytes);
                zip.Position = 0;
                published = await sites.ReuploadAsync("site", "owner", zip, "new.zip");
            }
            else published = mode.StartsWith("reupload")
                ? await sites.ReuploadAsync("site", "owner", bytes, "index.html", null)
                : (await revisions.PublishAsync("site", "draft", "owner")).Site;
            Assert.Equal(borrowed, objects.ContainsKey(prefix + "index.html"));
            Assert.Contains("sanitized V2", System.Text.Encoding.UTF8.GetString(objects[published.Files[0].CosKey]));
            var saved = await db.HostedSiteRevisions.Find(r => r.SiteId == "site" && r.PublishedContentVersion == site.ContentVersion).FirstAsync();
            var savedEntryKey = saved.PublishedEntryCosKey!;
            Assert.Contains("private V1", System.Text.Encoding.UTF8.GetString(objects[savedEntryKey]));
            Assert.StartsWith(prefix + ".versions/", savedEntryKey);
            if (mode == "reupload-no-snapshot")
            {
                Assert.False(published.ShowVersionHistory);
                var enabled = await sites.UpdateAsync("site", "owner", null, null, null, null, null, CancellationToken.None, showVersionHistory: true);
                Assert.NotNull(enabled);
                Assert.True(enabled.ShowVersionHistory);
                var disabled = await sites.UpdateAsync("site", "owner", null, null, null, null, null, CancellationToken.None, showVersionHistory: false);
                Assert.NotNull(disabled);
                Assert.False(disabled.ShowVersionHistory);
                Assert.Equal(published.ContentVersion, disabled.ContentVersion);
                Assert.Equal(published.SiteUrl, disabled.SiteUrl);
                var preserved = await db.HostedSiteRevisions.Find(r => r.Id == saved.Id).SingleAsync();
                Assert.Equal(savedEntryKey, preserved.PublishedEntryCosKey);
                Assert.Contains("private V1", System.Text.Encoding.UTF8.GetString(objects[preserved.PublishedEntryCosKey!]));
            }
            var oldDirectory = savedEntryKey[..(savedEntryKey.LastIndexOf('/') + 1)];
            Assert.False(published.Files[0].CosKey.StartsWith(oldDirectory, StringComparison.Ordinal));
            if (mode == "entry")
            {
                var publishedEntry = published.Files.Single(f => f.Path == "index.html");
                Assert.Equal("text/html; charset=utf-8", publishedEntry.MimeType);
                storage.Verify(x => x.UploadToKeyAsync(publishedEntry.CosKey, It.IsAny<byte[]>(), "text/html; charset=utf-8", It.IsAny<CancellationToken>(), It.IsAny<string>()), Times.Once);
                var css = published.Files.Single(f => f.Path == "style.css");
                Assert.Equal("h1{color:red}", System.Text.Encoding.UTF8.GetString(objects[css.CosKey]));
                Assert.False(css.CosKey.StartsWith(oldDirectory, StringComparison.Ordinal));
            }
            Assert.True(await db.WebPageShareLinks.Find(s => s.Token == "existing" && !s.IsRevoked).AnyAsync());
            var currentShare = await sites.ResolveShareSiteAsync("existing", null, null, null);
            Assert.Null(currentShare.Error);
            Assert.Equal(published.Files[0].CosKey, currentShare.Site!.Files[0].CosKey);
            if (borrowed)
            {
                // A cleanup retry must neither delete the saved bytes nor rewrite its share target.
                await sites.ResumeNextPendingAssetCleanupAsync(DateTime.UtcNow.AddMinutes(6), CancellationToken.None);
                var savedShare = await sites.ResolveShareSiteAsync("saved-link", null, null, null);
                Assert.Null(savedShare.Error);
                Assert.Equal(prefix + "index.html", savedShare.Site!.Files[0].CosKey);
                Assert.Equal(privateHtml, System.Text.Encoding.UTF8.GetString(objects[savedShare.Site.Files[0].CosKey]));
                Assert.Equal("h1{color:red}", System.Text.Encoding.UTF8.GetString(objects[prefix + "style.css"]));
                storage.Verify(x => x.DeleteByKeyAsync(prefix + "index.html", It.IsAny<CancellationToken>()), Times.Never);
                storage.Verify(x => x.DeleteByKeyAsync(prefix + "style.css", It.IsAny<CancellationToken>()), Times.Never);
                var pending = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
                Assert.Contains(prefix + "index.html", pending.PendingAssetCleanupKeys);
                Assert.Equal("asset_still_referenced", pending.AssetCleanupLastErrorCode);
                // Replacement is not permission to expose guessable historical aliases to new audiences.
                await Assert.ThrowsAsync<InvalidOperationException>(() => sites.PrepareReviewHistoryAssetsAsync("site", "owner"));
            }
            var controller = ReviewController(sites, db, storage.Object, null);
            Assert.IsType<NotFoundObjectResult>(await controller.PreviewSharedReviewVersion("existing", "baseline", null));
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task RetainedHistory_MovesGuessableAssetsAndBlocksSharingWhenCleanupFails(bool failDelete, bool relocateCurrent)
    {
        await WithReviewDb(async db =>
        {
            const string prefix = "web-hosting/sites/site/";
            var site = ReviewSite();
            site.Files[0].CosKey = relocateCurrent ? prefix + "index.html" : prefix + ".versions/11111111111141118111111111111111/index.html";
            if (relocateCurrent) site.EntryFile = "INDEX.HTML";
            var legacyEntry = prefix + (relocateCurrent ? "v1/index.html" : "index.html");
            var legacyStyle = prefix + (relocateCurrent ? "v1/style.css" : "style.css");
            await db.HostedSites.InsertOneAsync(site);
            var old = ReviewRevision("old", site.ContentVersion.AddDays(-1));
            old.PublishedEntryCosKey = legacyEntry;
            old.PublishedEntryFile = relocateCurrent ? "v1/index.html" : "index.html";
            old.PublishedAssetKeys = new() { legacyEntry, legacyStyle };
            old.CapturedContentShape = HostedSiteContentShapes.MultiFile;
            await db.HostedSiteRevisions.InsertOneAsync(old);
            var current = ReviewRevision("current", site.ContentVersion);
            current.PublishedEntryCosKey = site.Files[0].CosKey;
            current.PublishedAssetKeys = new() { site.Files[0].CosKey };
            if (relocateCurrent) current.PublishedEntryCosKey = null;
            await db.HostedSiteRevisions.InsertOneAsync(current);
            const string legacyHtml = "<link rel='stylesheet' href='style.css'><h1>旧版中文 private V1</h1>";
            var objects = new Dictionary<string, byte[]> {
                [legacyEntry] = System.Text.Encoding.UTF8.GetBytes(legacyHtml),
                [legacyStyle] = System.Text.Encoding.UTF8.GetBytes("h1{color:red}"),
                [site.Files[0].CosKey] = System.Text.Encoding.UTF8.GetBytes("<h1>public V2</h1>"),
            };
            var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
            storage.Setup(x => x.BuildSiteKey("site", It.IsAny<string>())).Returns((string _, string path) => prefix + path);
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns((string key) => "https://assets.example/" + key);
            storage.Setup(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((string key, CancellationToken _) => objects.GetValueOrDefault(key));
            storage.Setup(x => x.UploadToKeyAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<CancellationToken>(), It.IsAny<string>()))
                .Returns((string key, byte[] bytes, string _, CancellationToken __, string ___) => { objects[key] = bytes; return Task.CompletedTask; });
            storage.Setup(x => x.DeleteByKeyAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .Returns((string key, CancellationToken _) => {
                    if (failDelete && key == legacyEntry) throw new IOException("cleanup offline");
                    objects.Remove(key); return Task.CompletedTask;
                });
            var teams = new Mock<ITeamService>();
            teams.Setup(x => x.GetMyTeamIdsAsync("owner", It.IsAny<CancellationToken>())).ReturnsAsync(new List<string>());
            var sites = new HostedSiteService(db, storage.Object, null!, null!, teams.Object, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            if (failDelete)
            {
                await Assert.ThrowsAsync<InvalidOperationException>(() => sites.CreateShareWithReuseInfoAsync(
                    "owner", "Owner", "site", null, "single", null, null, null, 7, visibility: "public", forceNew: true));
                Assert.Equal(0, await db.WebPageShareLinks.CountDocumentsAsync(_ => true));
                var controller = ReviewController(sites, db, storage.Object, "owner");
                var refused = Assert.IsType<ConflictObjectResult>(await controller.CreateShare(new CreateWebPageShareRequest { SiteId = "site", ShareType = "single", Visibility = "public" }));
                Assert.Contains("清理", Assert.IsType<ApiResponse<object>>(refused.Value).Error!.Message);
                Assert.IsType<ConflictObjectResult>(await controller.SetVisibility("site", new SetVisibilityRequest { Visibility = "public" }));
                await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink { Id = "owner-share", CreatedBy = "owner", SiteId = "site", Visibility = "owner-only" });
                Assert.IsType<ConflictObjectResult>(await controller.UpdateShareSettings("owner-share", new UpdateShareSettingsRequest { Visibility = "public" }));
                Assert.Equal("owner-only", (await db.WebPageShareLinks.Find(s => s.Id == "owner-share").FirstAsync()).Visibility);
            }
            else await sites.PrepareReviewHistoryAssetsAsync("site", "owner", relocateCurrent: relocateCurrent);
            var archived = await db.HostedSiteRevisions.Find(r => r.Id == "old").FirstAsync();
            Assert.StartsWith(prefix + ".versions/", archived.PublishedEntryCosKey);
            Assert.All(archived.PublishedAssetKeys, key => Assert.StartsWith(prefix + ".versions/", key));
            Assert.Contains("private V1", System.Text.Encoding.UTF8.GetString(objects[archived.PublishedEntryCosKey!]));
            Assert.Equal(System.Text.Encoding.UTF8.GetBytes(legacyHtml), objects[archived.PublishedEntryCosKey!]);
            storage.Verify(x => x.UploadToKeyAsync(archived.PublishedEntryCosKey!, It.IsAny<byte[]>(), "text/html; charset=utf-8",
                It.IsAny<CancellationToken>(), It.IsAny<string>()), Times.Once);
            Assert.Contains(archived.PublishedAssetKeys, key => key.EndsWith("/style.css") && objects.ContainsKey(key));
            var immutableEntry = archived.PublishedEntryCosKey;
            var stale = ReviewSite(); stale.ContentVersion = old.PublishedContentVersion!.Value;
            stale.Files[0].CosKey = legacyEntry;
            var revisions = new HostedSiteRevisionService(db, sites, storage.Object);
            await revisions.EnsureCurrentSnapshotAsync("site", "owner", new HostedSiteEditableEntry(stale, legacyHtml, stale.ContentVersion));
            var afterStale = await db.HostedSiteRevisions.Find(r => r.Id == "old").FirstAsync();
            Assert.Equal(immutableEntry, afterStale.PublishedEntryCosKey);
            Assert.DoesNotContain(legacyEntry, afterStale.PublishedAssetKeys);
            Assert.Equal(failDelete, objects.ContainsKey(legacyEntry));
            var live = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
            Assert.Contains("public V2", System.Text.Encoding.UTF8.GetString(objects[live.Files[0].CosKey]));
            Assert.Equal(site.ContentVersion, live.ContentVersion);
            Assert.StartsWith(prefix + ".versions/", live.Files[0].CosKey);
            if (relocateCurrent) Assert.False(objects.ContainsKey(prefix + "index.html"));
            if (failDelete)
            {
                var pending = await db.HostedSites.Find(s => s.Id == "site").FirstAsync();
                Assert.Contains(legacyEntry, pending.PendingAssetCleanupKeys);
            }
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData("viewer", false)]
    [InlineData("editor", true)]
    public async Task TeamMember_CannotBypassHistoryScopeThroughSiteRoutes(string role, bool editor)
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite(); site.SharedTeamIds = new() { "team" };
            await db.HostedSites.InsertOneAsync(site);
            await db.HostedSiteRevisions.InsertManyAsync(new[] { ReviewRevision("old", site.ContentVersion.AddDays(-1)), ReviewRevision("current", site.ContentVersion) });
            await db.HostedSiteComments.InsertManyAsync(new[] {
                new HostedSiteComment { Id = "old-comment", SiteId = site.Id, AuthorUserId = "member", Content = "removed secret", ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion.AddDays(-1)) },
                new HostedSiteComment { Id = "current-comment", SiteId = site.Id, Content = "safe", ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion) },
            });
            var teams = new Mock<ITeamService>(MockBehavior.Strict);
            teams.Setup(x => x.GetMyTeamIdsAsync("member", It.IsAny<CancellationToken>())).ReturnsAsync(new List<string> { "team" });
            teams.Setup(x => x.GetMyWebHostingTeamRolesAsync("member", It.IsAny<CancellationToken>())).ReturnsAsync(new Dictionary<string, string> { ["team"] = role });
            var storage = new Mock<IAssetStorage>();
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns((string key) => "https://assets.example/" + key);
            var sites = new HostedSiteService(db, storage.Object, null!, null!, teams.Object, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            var controller = ReviewController(sites, db, storage.Object, "member");
            var list = Assert.IsType<OkObjectResult>(await controller.ListReviewVersions(site.Id));
            var json = JsonSerializer.Serialize(Assert.IsType<ApiResponse<object>>(list.Value).Data);
            Assert.Contains("current", json);
            Assert.Equal(editor, json.Contains("\"Id\":\"old\""));
            Assert.Equal(editor ? 200 : 404, Assert.IsAssignableFrom<ObjectResult>(await controller.PreviewReviewVersion(site.Id, "old")).StatusCode);
            Assert.IsType<OkObjectResult>(await controller.PreviewReviewVersion(site.Id, "current"));
            var comments = await sites.ListCommentsBySiteAsync(site.Id, "member");
            Assert.NotNull(comments);
            Assert.Equal(editor, comments.Comments.Any(c => c.Content.Contains("secret")));
            Assert.Contains(comments.Comments, c => c.Id == "current-comment");
            var root = await sites.AddCommentBySiteAsync(site.Id, "member", "member", null, "history root", revisionId: "old");
            Assert.Equal(editor ? 200 : 404, root.HttpStatus);
            var reply = await sites.AddCommentBySiteAsync(site.Id, "member", "member", null, "history reply", parentId: "old-comment");
            Assert.Equal(editor ? 200 : 404, reply.HttpStatus);
            var resolve = await sites.SetCommentResolvedBySiteAsync(site.Id, "old-comment", "member", true);
            Assert.Equal(editor ? 200 : 404, resolve.HttpStatus);
            var current = await sites.AddCommentBySiteAsync(site.Id, "member", "member", null, "current remains writable", revisionId: "current");
            Assert.Equal(200, current.HttpStatus);
            teams.VerifyAll();
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(null, false)]
    [InlineData("outsider", false)]
    [InlineData("owner", true)]
    public async Task ShareHistoryAndComments_RequireIndependentSiteEditPermission(string? viewer, bool editor)
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite();
            await db.HostedSites.InsertOneAsync(site);
            await db.WebPageShareLinks.InsertOneAsync(new WebPageShareLink { Token = "share", SiteId = site.Id, Visibility = "public" });
            await db.HostedSiteRevisions.InsertManyAsync(new[] { ReviewRevision("old", site.ContentVersion.AddDays(-1)), ReviewRevision("current", site.ContentVersion) });
            await db.HostedSiteComments.InsertManyAsync(new[] {
                new HostedSiteComment { Id = "old-comment", SiteId = site.Id, AuthorUserId = "outsider", Content = "removed secret", ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion.AddDays(-1)) },
                new HostedSiteComment { Id = "current-comment", SiteId = site.Id, Content = "safe", ContentVersion = HostedSiteCommentRules.VersionKey(site.ContentVersion) },
            });
            var sites = new HostedSiteService(db, null!, null!, null!, null!, null!, null!, null!, NullLogger<HostedSiteService>.Instance);
            var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns((string key) => "https://assets.example/" + key);
            var controller = ReviewController(sites, db, storage.Object, viewer);
            var list = Assert.IsType<OkObjectResult>(await controller.ListSharedReviewVersions("share", null));
            var json = JsonSerializer.Serialize(Assert.IsType<ApiResponse<object>>(list.Value).Data);
            Assert.Contains("current", json);
            Assert.Equal(editor, json.Contains("\"Id\":\"old\""));
            var old = await controller.PreviewSharedReviewVersion("share", "old", null);
            Assert.Equal(editor ? 200 : 404, Assert.IsAssignableFrom<ObjectResult>(old).StatusCode);
            var comments = await sites.ListCommentsByShareAsync("share", null, viewer);
            Assert.Equal(editor, comments.Comments.Any(c => c.Content.Contains("secret")));
            Assert.Contains(comments.Comments, c => c.Id == "current-comment");
            if (viewer == "outsider")
            {
                var root = await sites.AddCommentByShareAsync("share", null, viewer, viewer, null, "new thread", null, revisionId: "old");
                Assert.Equal(404, root.HttpStatus);
                var write = await sites.AddCommentByShareAsync("share", null, viewer, viewer, null, "reply", null, parentId: "old-comment");
                Assert.Equal(404, write.HttpStatus);
                var resolve = await sites.SetCommentResolvedByShareAsync("share", null, "old-comment", viewer, true);
                Assert.Equal(404, resolve.HttpStatus);
            }
            storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
        });
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task SavedHistory_RemainsAvailableWithoutDownloadingCurrentEntry()
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite();
            await db.HostedSiteRevisions.InsertOneAsync(ReviewRevision("old", site.ContentVersion.AddDays(-1)));
            var sites = new Mock<IHostedSiteService>();
            sites.Setup(x => x.GetByIdAsync(site.Id, "owner", It.IsAny<CancellationToken>())).ReturnsAsync(site);
            sites.Setup(x => x.CanEditSiteAsync(It.IsAny<HostedSite>(), "owner", It.IsAny<CancellationToken>())).ReturnsAsync(true);
            var storage = new Mock<IAssetStorage>();
            storage.Setup(x => x.TryDownloadBytesAsync("current.html", It.IsAny<CancellationToken>())).ThrowsAsync(new IOException("offline"));
            storage.Setup(x => x.BuildUrlForKey(It.IsAny<string>())).Returns("https://assets.example/old.html");
            var controller = ReviewController(sites.Object, db, storage.Object, "owner");
            var result = Assert.IsType<OkObjectResult>(await controller.ListReviewVersions(site.Id));
            Assert.Contains("old", JsonSerializer.Serialize(Assert.IsType<ApiResponse<object>>(result.Value).Data));
            storage.Verify(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
        });
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(null)]
    [InlineData("outsider")]
    [InlineData("owner")]
    public async Task ShareVersionRead_ProjectsUnrecordedCurrentWithoutWritingSnapshots(string? viewer)
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite();
            var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
            sites.Setup(x => x.ResolveShareSiteAsync("share", null, null, viewer, It.IsAny<CancellationToken>())).ReturnsAsync(new ShareSiteResolveResult { Site = site });
            if (viewer != null) sites.Setup(x => x.CanEditSiteAsync(site, viewer, It.IsAny<CancellationToken>())).ReturnsAsync(viewer == "owner");
            var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
            var controller = ReviewController(sites.Object, db, storage.Object, viewer);
            var response = Assert.IsType<OkObjectResult>(await controller.ListSharedReviewVersions("share", null));
            var json = JsonSerializer.Serialize(Assert.IsType<ApiResponse<object>>(response.Value).Data);
            Assert.Contains("\"Id\":\"\"", json);
            Assert.Contains("\"IsCurrent\":true", json);
            Assert.Contains(site.SiteUrl, json);
            Assert.Equal(0, await db.HostedSiteRevisions.CountDocumentsAsync(_ => true));
            storage.VerifyNoOtherCalls();
        });
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task ConcurrentSnapshots_WithEquivalentMongoPrecision_CreateOneBaseline()
    {
        await WithReviewDb(async db =>
        {
            var site = ReviewSite();
            var revisions = new HostedSiteRevisionService(db, Mock.Of<IHostedSiteService>());
            var results = await Task.WhenAll(Enumerable.Range(1, 16).Select(offset => revisions.EnsureCurrentSnapshotAsync(site.Id, "owner",
                new HostedSiteEditableEntry(site, "<h1>same publication</h1>", site.ContentVersion.AddTicks(offset)))));
            Assert.Single(results.Select(r => r.Id).Distinct());
            Assert.Equal(1, await db.HostedSiteRevisions.CountDocumentsAsync(r => r.SiteId == site.Id));
        });
    }

    private static HostedSite ReviewSite() => new() { Id = "site", OwnerUserId = "owner", CommentsEnabled = true,
        ContentVersion = new DateTime(2026, 11, 4, 0, 0, 0, DateTimeKind.Utc), EntryFile = "index.html", SiteUrl = "https://assets.example/current.html",
        Files = new() { new HostedSiteFile { Path = "index.html", CosKey = "current.html", Size = 20 } } };
    private static HostedSiteRevision ReviewRevision(string id, DateTime version) => new() { Id = id, SiteId = "site", CreatedByUserId = "owner",
        Status = HostedSiteRevisionStatuses.Published, PublishedContentVersion = version, PublishedEntryCosKey = id + ".html",
        PublishedEntryFile = "index.html", CapturedContentShape = HostedSiteContentShapes.SelfContainedHtml, Html = "<h1>" + id + "</h1>" };
    private static WebPagesController ReviewController(IHostedSiteService sites, MongoDbContext db, IAssetStorage storage, string? viewer) => new(sites, null!, null!, db, null!, null!, assetStorage: storage)
    { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext {
        User = viewer == null ? new ClaimsPrincipal() : new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", viewer) }, "test")) } } };
    private static async Task WithReviewDb(Func<MongoDbContext, Task> run)
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27018";
        var database = "hosted_review_test_" + Guid.NewGuid().ToString("N");
        var client = new MongoClient(connection);
        try { await run(new MongoDbContext(connection, database)); }
        finally { await client.DropDatabaseAsync(database); }
    }
    [Theory]
    [InlineData(401, "UNAUTHORIZED")]
    [InlineData(403, "VISIBILITY_DENIED")]
    [InlineData(404, "not_found")]
    [InlineData(400, "expired")]
    [InlineData(429, "rate_limited")]
    public async Task SharedVersionMetadataAndPreview_ApplyShareGateBeforeAnyRevisionLookup(int status, string code)
    {
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        sites.Setup(s => s.ResolveShareSiteAsync("share", null, "pw", null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ShareSiteResolveResult
            {
                Error = "分享访问被拒绝", HttpStatus = status, ErrorCode = code, RetryAfterSeconds = status == 429 ? 12 : null,
            });
        // 空数据库依赖刻意使“在门禁之前查询历史版本”的回归直接失败。
        var controller = new WebPagesController(sites.Object, null!, null!, null!, null!, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() },
        };
        var list = Assert.IsAssignableFrom<ObjectResult>(await controller.ListSharedReviewVersions("share", "pw"));
        var preview = Assert.IsAssignableFrom<ObjectResult>(await controller.PreviewSharedReviewVersion("share", "private-draft", "pw"));
        Assert.Equal(status, list.StatusCode);
        Assert.Equal(status, preview.StatusCode);
        sites.VerifyAll();
        if (status == 429) Assert.Equal("12", controller.Response.Headers["Retry-After"].ToString());
    }
}
