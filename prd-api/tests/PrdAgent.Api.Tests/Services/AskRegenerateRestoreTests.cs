using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

/// <summary>
/// 「重新生成」这一发失败之后，把 owner 的手写标记还回去——但不许还错人。
///
/// 这条路径的时间窗有 45 秒：期间清掉了 source 与版本戳两笔，只要有一个条件没盖住，
/// 另一个 editor 在这窗口里保存的手写题就会被这一笔悄悄改回 auto，从此失去
/// 「手写过的永不被自动覆盖」的保护——而他收到的回复是「保存成功」。
///
/// 判据直接从 <see cref="WebPageAskController.RestoreAskSourceFilter"/> 取，不在这里抄一份，
/// 否则改坏了生产代码这里照样绿。打的是真库，验的是「这一笔到底落不落下去」。
/// </summary>
[Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
public sealed class AskRegenerateRestoreTests
{
    [Theory]
    [InlineData(false, true)]
    [InlineData(null, false)]
    public async Task 未保存开启或继承关闭时_拒绝生成且不改题库保护(bool? siteEnabled, bool ownerEnabled)
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        var stamp = DateTime.UtcNow;
        var id = await SeedAsync(fixture, AskOpeningQuestions.SourceManual, stamp);
        await fixture.Db.HostedSites.UpdateOneAsync(s => s.Id == id,
            Builders<HostedSite>.Update.Set(s => s.AskEnabled, siteEnabled));
        await fixture.Db.UserPreferences.InsertOneAsync(new UserPreferences
        {
            UserId = "u1", WebPageAskEnabled = ownerEnabled,
        });
        var before = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        sites.Setup(s => s.GetByIdAsync(id, "u1", CancellationToken.None)).ReturnsAsync(before);
        sites.Setup(s => s.CanMaintainAskAsync(id, "u1", CancellationToken.None)).ReturnsAsync(true);
        var generator = new Mock<IAskOpeningQuestionGenerator>(MockBehavior.Strict);
        var controller = new WebPageAskController(
            sites.Object, Mock.Of<ISiteContentSnapshotService>(), Mock.Of<IAskQuotaService>(),
            generator.Object, Mock.Of<ILlmGateway>(), Mock.Of<ILLMRequestContextAccessor>(),
            fixture.Db, NullLogger<WebPageAskController>.Instance)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", "u1") }, "test")),
                },
            },
        };

        var result = await controller.RegenerateAskQuestions(id);

        var response = result.ShouldBeOfType<BadRequestObjectResult>().Value.ShouldBeOfType<ApiResponse<object>>();
        response.Error!.Code.ShouldBe("ASK_DISABLED");
        response.Error.Message.ShouldContain("保存");
        generator.VerifyNoOtherCalls();
        var after = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        after.AskEnabled.ShouldBe(before.AskEnabled);
        after.AskQuestionsSource.ShouldBe(before.AskQuestionsSource);
        after.AskQuestionsGeneratedFor.ShouldBe(before.AskQuestionsGeneratedFor);
        after.AskSuggestedQuestions.ShouldBe(before.AskSuggestedQuestions);
    }

    [Fact]
    public async Task 生成失败期间没人动过_还原照常落下去()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        // 重新生成清掉两笔之后的样子
        var id = await SeedAsync(fixture, source: AskOpeningQuestions.SourceAuto, stamp: null);

        var matched = await ApplyRestoreAsync(fixture, id, restoreTo: AskOpeningQuestions.SourceManual);

        matched.ShouldBe(1);
        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        stored.AskQuestionsSource.ShouldBe(AskOpeningQuestions.SourceManual);
    }

    [Fact]
    public async Task 期间另一个editor保存了手写题_这一笔必须停手()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        // SetAskConfigAsync 把 source 写成 manual，但**不动版本戳**——
        // 所以「戳仍为空」在这一刻依然成立，只靠它判就会误伤。
        var id = await SeedAsync(fixture, source: AskOpeningQuestions.SourceManual, stamp: null);

        var matched = await ApplyRestoreAsync(fixture, id, restoreTo: AskOpeningQuestions.SourceAuto);

        matched.ShouldBe(0);
        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        stored.AskQuestionsSource.ShouldBe(AskOpeningQuestions.SourceManual);
    }

    [Fact]
    public async Task 期间另一发已经写好并盖了戳_这一笔同样停手()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        var id = await SeedAsync(
            fixture, source: AskOpeningQuestions.SourceAuto, stamp: DateTime.UtcNow);

        var matched = await ApplyRestoreAsync(fixture, id, restoreTo: AskOpeningQuestions.SourceManual);

        matched.ShouldBe(0);
        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        stored.AskQuestionsSource.ShouldBe(AskOpeningQuestions.SourceAuto);
        stored.AskQuestionsGeneratedFor.ShouldNotBeNull();
    }

    [Fact]
    public async Task 读与清之间没人动过_开头那笔清除照常落下去()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        var stamp = DateTime.UtcNow;
        var id = await SeedAsync(fixture, source: AskOpeningQuestions.SourceManual, stamp: stamp);

        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        var matched = await ApplyResetAsync(
            fixture, id, stored.AskQuestionsSource, stored.AskQuestionsGeneratedFor,
            stored.AskConfigUpdatedAt);

        matched.ShouldBe(1);
    }

    [Fact]
    public async Task 读与清之间另一个editor改了来源_开头那笔必须停手()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        // 我读到的是 auto；别人在这个空隙里保存了手写题，库里已经是 manual
        var id = await SeedAsync(fixture, source: AskOpeningQuestions.SourceManual, stamp: null);

        var matched = await ApplyResetAsync(fixture, id, AskOpeningQuestions.SourceAuto, null, null);

        matched.ShouldBe(0);
        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        // 他刚写下的 manual 必须原样还在，没被这一笔改回 auto
        stored.AskQuestionsSource.ShouldBe(AskOpeningQuestions.SourceManual);
    }

    [Fact]
    public async Task 存量站点没有来源字段_照常放行()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        // 这个字段是本功能才加的，存量文档里压根没有；不能因此把老站点整类挡在门外
        var id = await SeedAsync(fixture, source: null, stamp: null);

        var matched = await ApplyResetAsync(fixture, id, null, null, null);

        matched.ShouldBe(1);
    }

    [Fact]
    public async Task 来源本来就是手写_别人又改了一版手写题_这一笔同样必须停手()
    {
        await using var fixture = await RestoreMongoFixture.CreateAsync();
        // 这一种是补修订号之前漏掉的：来源一直是 manual、版本戳一直为空，
        // 另一个 editor 只是把题换了一版。前两个字段一个都没变，光看它们判不出来。
        var readAt = DateTime.UtcNow.AddMinutes(-1);
        var id = await SeedAsync(
            fixture, source: AskOpeningQuestions.SourceManual, stamp: null, configAt: readAt);

        // 他保存了新一版手写题：SetAskConfigAsync 会推修订号，来源与戳都原样不动
        await fixture.Db.HostedSites.UpdateOneAsync(
            Builders<HostedSite>.Filter.Eq(s => s.Id, id),
            Builders<HostedSite>.Update
                .Set(s => s.AskSuggestedQuestions, new List<string> { "他刚写的新题" })
                .Set(s => s.AskConfigUpdatedAt, DateTime.UtcNow));

        var matched = await ApplyResetAsync(
            fixture, id, AskOpeningQuestions.SourceManual, null, readAt);

        matched.ShouldBe(0);
        var stored = await fixture.Db.HostedSites.Find(s => s.Id == id).SingleAsync();
        stored.AskQuestionsSource.ShouldBe(AskOpeningQuestions.SourceManual);
        stored.AskSuggestedQuestions.ShouldBe(new[] { "他刚写的新题" });
    }

    private static async Task<long> ApplyResetAsync(
        RestoreMongoFixture fixture, string siteId,
        string? expectedSource, DateTime? expectedStamp, DateTime? expectedConfigAt)
    {
        var result = await fixture.Db.HostedSites.UpdateOneAsync(
            WebPageAskController.ResetAskSourceFilter(
                siteId, expectedSource, expectedStamp, expectedConfigAt),
            Builders<HostedSite>.Update.Set(s => s.AskQuestionsSource, AskOpeningQuestions.SourceAuto));
        return result.MatchedCount;
    }

    private static async Task<long> ApplyRestoreAsync(
        RestoreMongoFixture fixture, string siteId, string restoreTo)
    {
        var result = await fixture.Db.HostedSites.UpdateOneAsync(
            WebPageAskController.RestoreAskSourceFilter(siteId),
            Builders<HostedSite>.Update.Set(s => s.AskQuestionsSource, restoreTo));
        return result.MatchedCount;
    }

    private static async Task<string> SeedAsync(
        RestoreMongoFixture fixture, string source, DateTime? stamp, DateTime? configAt = null)
    {
        var site = new HostedSite
        {
            OwnerUserId = "u1",
            Title = "站点",
            AskEnabled = true,
            AskQuestionsSource = source,
            AskQuestionsGeneratedFor = stamp,
            AskConfigUpdatedAt = configAt,
            AskSuggestedQuestions = new List<string> { "第一题" },
        };
        await fixture.Db.HostedSites.InsertOneAsync(site);
        return site.Id;
    }

    private sealed class RestoreMongoFixture : IAsyncDisposable
    {
        private readonly MongoClient _client;
        private readonly string _databaseName;

        private RestoreMongoFixture(MongoClient client, string connectionString, string databaseName)
        {
            _client = client;
            _databaseName = databaseName;
            Db = new MongoDbContext(connectionString, databaseName);
        }

        internal MongoDbContext Db { get; }

        internal static async Task<RestoreMongoFixture> CreateAsync()
        {
            var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                                   ?? "mongodb://127.0.0.1:27018";
            var settings = MongoClientSettings.FromConnectionString(connectionString);
            settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
            var client = new MongoClient(settings);
            await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));
            return new RestoreMongoFixture(
                client, connectionString, $"ask_restore_test_{Guid.NewGuid():N}");
        }

        public async ValueTask DisposeAsync() => await _client.DropDatabaseAsync(_databaseName);
    }
}
