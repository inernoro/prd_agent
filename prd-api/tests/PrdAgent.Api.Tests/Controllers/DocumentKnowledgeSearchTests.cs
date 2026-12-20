using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

[Trait("Category", "Integration")]
public class DocumentKnowledgeSearchTests
{
    private static DocumentStoreController Controller(MongoDbContext db, string user, params string[] teams)
    {
        var team = new Mock<ITeamService>();
        team.Setup(t => t.GetMyTeamIdsAsync(user, It.IsAny<CancellationToken>())).ReturnsAsync(teams.ToList());
        var documents = new Mock<IDocumentService>();
        documents.Setup(x => x.GetByIdAsync(It.IsAny<string>())).Returns((string id) =>
            db.Documents.Find(d => d.Id == id).FirstOrDefaultAsync()!);
        var controller = new DocumentStoreController(db,
            assetStorage: null!, fileContentExtractor: null!, documentService: documents.Object, runEventStore: null!,
            urlValidator: null!, httpClientFactory: null!, teams: team.Object, teamActivity: null!, mentions: null!,
            versions: new PrdAgent.Infrastructure.Services.DocumentStore.DocumentVersionService(db),
            adminPermissions: null!, shortLinks: null!, hostedSites: null!, gateway: null!, llmRequestContext: null!,
            config: null!, assetNormalizer: null!, liveTranscriptionRelay: null!, documentAssetCleanup: null!,
            entryContentWriter: null!, githubConnections: null!, logger: NullLogger<DocumentStoreController>.Instance);
        controller.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", user) }, "test")) } };
        return controller;
    }

    private static JsonElement Data(IActionResult result)
        => JsonSerializer.SerializeToElement(((OkObjectResult)result).Value).GetProperty("Data");

    private static MongoDbContext Database() => new(
        Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
        ?? throw new InvalidOperationException("Explicit isolated MONGODB_TEST_CONNECTION required"),
        "document_search_test_" + Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task EntireLibraryFiltersInvisibleSourcesBeforeRankingAndUsesCurrentContent()
    {
        var db = Database();
        try
        {
            await db.DocumentStores.InsertManyAsync([
                new() { Id = "private", OwnerId = "owner" },
                new() { Id = "public", OwnerId = "owner", IsPublic = true },
                new() { Id = "team", OwnerId = "owner", SharedTeamIds = ["one"] },
                new() { Id = "mine", OwnerId = "reader" }
            ]);
            await db.Documents.InsertManyAsync([
                new() { Id = "slots", RawContent = new string('文', 41000) + "青竹市集可以报名 37 人。" },
                new() { Id = "place", RawContent = "青竹市集集合地点在北门。" },
                new() { Id = "other", RawContent = "青竹市集其他安排。" },
                new() { Id = "draft", RawContent = "青竹市集未发布的草稿。" }
            ]);
            await db.Attachments.InsertOneAsync(new Attachment { AttachmentId = "old", ExtractedText = "青竹市集发餐时间是 12 点。" });
            await db.DocumentEntries.InsertManyAsync([
                new() { Id = "a", Title = "报名", StoreId = "mine", DocumentId = "slots", AttachmentId = "old" },
                new() { Id = "b", Title = "集合", StoreId = "public", DocumentId = "place" },
                new() { Id = "c", Title = "午餐", StoreId = "team", AttachmentId = "old" },
                new() { Id = "d", Title = "私有", StoreId = "private", DocumentId = "other" },
                new() { Id = "e", Title = "草稿", StoreId = "public", DocumentId = "draft", Writing = new() },
                new() { Id = "f", Title = "青竹市集目录", StoreId = "team", IsFolder = true }
            ]);
            await db.DocumentEntriesIncludingTrash.InsertOneAsync(new DocumentEntry {
                StoreId = "public", Title = "青竹市集垃圾箱", Trash = new() });
            var user = Controller(db, "reader", "one");
            async Task<JsonElement> Query(string query, bool forAnswer = false) =>
                Data(await user.SearchKnowledge(new(query, "all", ForAnswer: forAnswer, PreviousEntryIds: ["d","e"]), default));
            var matches = (await Query("青竹市集")).GetProperty("items").EnumerateArray().ToArray();
            matches.Length.ShouldBe(3);
            matches.Select(x => x.GetProperty("EntryId").GetString()).Order().ShouldBe(new[] { "a","b","c" });
            matches.Single(x => x.GetProperty("EntryId").GetString() == "a").GetProperty("Excerpt").GetString()!.ShouldContain("37");
            (await Query("发餐")).GetProperty("total").GetInt32().ShouldBe(1);
            (await Query(".*")).GetProperty("total").GetInt32().ShouldBe(0);
            var context = (await Query("青竹市集有多少人，几点发餐，在哪里集合？", true)).GetProperty("items");
            context.GetArrayLength().ShouldBe(3);
            var excerpts = string.Join(" ", context.EnumerateArray().Select(x => x.GetProperty("Excerpt").GetString()));
            excerpts.ShouldContain("37");
            excerpts.ShouldContain("北门");
            excerpts.ShouldNotContain("草稿");
            (await user.SearchKnowledge(new("青竹", "store", "private"), default)).ShouldBeOfType<NotFoundObjectResult>();
            Data(await user.SearchKnowledge(new("青竹", "store", "mine"), default)).GetProperty("total").GetInt32().ShouldBe(1);
            async Task<JsonElement> Next(string query) =>
                Data(await user.SearchKnowledge(new(query, "all", ForAnswer: true, PreviousEntryIds: ["b", "c", "d", "e"]), default));
            var follow = (await Next("这两篇提到几点发餐？")).GetProperty("items").EnumerateArray();
            follow.Select(x => x.GetProperty("EntryId").GetString()).ShouldBe(new[] { "b","c" });
            (await Next("那么这两篇呢？")).GetProperty("items").GetArrayLength().ShouldBe(2);
            // 即使其他文档完全匹配问题，限定在上轮来源的追问也不能带入它。
            var limited = (await Next("这几篇中，哪一篇提到了报名？")).GetProperty("items").EnumerateArray();
            limited.Select(x => x.GetProperty("EntryId").GetString()).ShouldBe(new[] { "b", "c" });
            var broaden = (await Next("那还有其他文档提到了报名吗？")).GetProperty("items").EnumerateArray();
            broaden.Select(x => x.GetProperty("EntryId").GetString()).ShouldContain("a");
            (await Next("如何观测金星凌日？")).GetProperty("items").GetArrayLength().ShouldBe(0);
            (await Next("？？？")).GetProperty("items").GetArrayLength().ShouldBe(0);
            (await Next("总结知识库内容")).GetProperty("items").GetArrayLength().ShouldBe(3);
            await db.DocumentStores.UpdateOneAsync(s => s.Id == "team", Builders<DocumentStore>.Update.Set(s => s.SharedTeamIds, []));
            (await Query("青竹市集", true)).GetProperty("items").GetArrayLength().ShouldBe(2);
            (await Next("那么这两篇呢？")).GetProperty("items").GetArrayLength().ShouldBe(1);
        }
        finally { await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName); }
    }

    [Fact]
    public async Task FullCitationListDoesNotBlockNewSources()
    {
        var db = Database();
        try
        {
            await db.DocumentStores.InsertManyAsync([
                new() { Id = "mine", OwnerId = "reader" },
                new() { Id = "other", OwnerId = "writer", IsPublic = true },
                new() { Id = "private", OwnerId = "writer" }
            ]);
            var previous = Enumerable.Range(1, DocumentSearch.SourceLimit).Select(n => $"old-{n}").ToArray();
            var docs = previous.Select(id => new ParsedPrd { Id = id, RawContent = "前期安排：报名后在北门签到。" }).ToList();
            docs.AddRange([
                new() { Id = "signup", RawContent = "报名入口在东门。" },
                new() { Id = "distractor", RawContent = "其他资料提到了茶点。" },
                new() { Id = "bus", RawContent = "接驳车在南门等候。" },
                new() { Id = "hidden", RawContent = "报名、接驳车、保密安排。" }
            ]);
            await db.Documents.InsertManyAsync(docs);
            await db.DocumentEntries.InsertManyAsync(docs.Select(doc => new DocumentEntry
            {
                Id = doc.Id, Title = doc.Id, DocumentId = doc.Id,
                StoreId = doc.Id switch { "hidden" => "private", "bus" => "other", _ => "mine" }
            }));
            var user = Controller(db, "reader");
            async Task<string[]> Next(string query, string scope = "all")
            {
                var response = await user.SearchKnowledge(new(query, scope, "mine", ForAnswer: true,
                    PreviousEntryIds: previous), default);
                var ids = Data(response).GetProperty("items").EnumerateArray()
                    .Select(e => e.GetProperty("EntryId").GetString()!).ToArray();
                ids.Length.ShouldBeLessThanOrEqualTo(DocumentSearch.SourceLimit);
                ids.ShouldNotContain("hidden");
                return ids;
            }

            (await Next("这几篇中哪篇提到了报名？")).ShouldBe(previous);
            (await Next("第 2 篇有接驳车吗？")).ShouldBe(previous);
            (await Next("那还有其他文档提到了报名吗？")).ShouldBe(new[] { "signup" });
            (await Next("那还有其他文档提到了报名吗？", "store")).ShouldBe(new[] { "signup" });
            (await Next("那还有其他资料提到入场费吗？")).ShouldBeEmpty();
            var expanded = await Next("那接驳车呢？");
            expanded.Last().ShouldBe("bus");
            expanded.Take(expanded.Length - 1).ShouldBe(previous.Intersect(expanded).ToArray());
            (await Next("那接驳车呢？", "store")).ShouldNotContain("bus");
            (await Next("这几篇之外还有哪些文档提到了保密安排？")).ShouldBeEmpty();
        }
        finally { await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName); }
    }

    [Fact]
    public async Task PrivateMemoryIgnoresOldAnswersAfterRemovalOrOptOut()
    {
        var db = Database();
        try
        {
            var user = Controller(db, "reader");
            var other = Controller(db, "other");
            var learned = Data(await user.ChangeAskMemory(new(0, "learn", "我习惯用表格。"), default));
            var id = learned.GetProperty("Items")[0].GetProperty("Id").GetString();
            Data(await other.ReadAskMemory(default)).GetProperty("Items").GetArrayLength().ShouldBe(0);
            await user.ChangeAskMemory(new(1, "remove", Id: id), default);
            Data(await user.ChangeAskMemory(new(1, "learn", "我习惯用表格。"), default))
                .GetProperty("Items").GetArrayLength().ShouldBe(0);
            await user.ChangeAskMemory(new(2, "enable", Enabled: false), default);
            var disabled = Data(await user.ChangeAskMemory(new(3, "learn", "我习惯用表格。"), default));
            disabled.GetProperty("Enabled").GetBoolean().ShouldBeFalse();
            disabled.GetProperty("Items").GetArrayLength().ShouldBe(0);
            (await user.ChangeAskMemory(new(1, "enable", Enabled: true), default)).ShouldBeOfType<ConflictObjectResult>();
            await user.ChangeAskMemory(new(3, "enable", Enabled: true), default);
            await user.ChangeAskMemory(new(4, "learn", "我是活动负责人。"), default);
            Data(await user.ChangeAskMemory(new(5, "clear"), default)).GetProperty("Items").GetArrayLength().ShouldBe(0);
            user.HttpContext.User.AddIdentity(new ClaimsIdentity([new Claim("authType", "agent-apikey")], "delegated"));
            (await user.ReadAskMemory(default)).ShouldBeOfType<ForbidResult>();
            (await user.SearchKnowledge(new("青竹", "all"), default)).ShouldBeOfType<ForbidResult>();
        }
        finally { await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName); }
    }
}
