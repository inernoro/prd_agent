using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AgentTools.Tools;
using PrdAgent.Infrastructure.Services.DocumentStore;
using Xunit;

namespace PrdAgent.Api.Tests;

public class ChatAgentSaveNoteTests
{
    [Theory]
    [InlineData("owner", false, true)]
    [InlineData("reader", true, false)]
    [InlineData("reader", false, false)]
    [InlineData("member", false, true)]
    public async Task PublicReadingDoesNotGrantWrites(string user, bool isPublic, bool writable)
    {
        var store = new DocumentStore { OwnerId = "owner", IsPublic = isPublic, SharedTeamIds = new() { "team" } };
        var teams = user == "member" ? new List<string> { "team" } : new();
        var access = new DocumentStoreAccess(null!, () => throw new InvalidOperationException());
        Assert.Equal(writable, await access.CanWriteStoreAsync(store, user, teams));
        Assert.Equal(writable || isPublic, await access.CanReadStoreAsync(store, user, teams));
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task NoteKeepsTitleAndBodySeparateAndWritesOnlyToAWritableStore()
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = $"chat_note_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, name);
        const string title = "骑行清单";
        const string body = "集合点：青松桥\n人数：30 人\n总瓶数：60 瓶";
        var docs = new Mock<IDocumentService>(MockBehavior.Strict);
        docs.Setup(x => x.ParseAsync(body)).ReturnsAsync(() => new ParsedPrd { RawContent = body });
        docs.Setup(x => x.SaveAsync(It.Is<ParsedPrd>(p => p.Title == title && p.RawContent == body)))
            .ReturnsAsync((ParsedPrd p) => p);
        var teams = new Mock<ITeamService>(MockBehavior.Strict);
        teams.Setup(x => x.GetMyTeamIdsAsync("writer", It.IsAny<CancellationToken>())).ReturnsAsync(new List<string> { "ours" });
        using var services = new ServiceCollection().AddSingleton(docs.Object).AddSingleton(teams.Object).BuildServiceProvider();
        var tool = new ChatSaveNoteTool(db, services.GetRequiredService<IServiceScopeFactory>());
        var actor = new AgentToolInvocationContext { UserId = "writer" };
        Task<AgentToolInvokeResult> Save(string? storeId) => tool.InvokeAsync(
            JsonSerializer.SerializeToElement(new { title, content = body, storeId }), actor, default);
        try
        {
            var readOnly = new DocumentStore { OwnerId = "other", Name = "公开资料", IsPublic = true };
            var shared = new DocumentStore { OwnerId = "other", Name = "协作", SharedTeamIds = new() { "ours" } };
            await db.DocumentStores.InsertManyAsync(new[] { readOnly, shared });
            Assert.Equal("chat_store_not_found", (await Save(readOnly.Id)).ErrorCode);
            Assert.Empty(await db.DocumentEntries.Find(_ => true).ToListAsync());
            docs.VerifyNoOtherCalls();

            foreach (var target in new string?[] { null, shared.Id })
            {
                var result = await Save(target);
                Assert.True(result.Success);
                using var payload = JsonDocument.Parse(result.Content!);
                var card = payload.RootElement;
                var entryId = card.GetProperty("entryId").GetString();
                var entry = await db.DocumentEntries.Find(e => e.Id == entryId).SingleAsync();
                var store = await db.DocumentStores.Find(s => s.Id == entry.StoreId).SingleAsync();
                if (target is null) Assert.Equal(actor.UserId, store.OwnerId);
                else Assert.Equal(target, store.Id);
                Assert.Equal(1, store.DocumentCount);
                Assert.Equal(actor.UserId, entry.CreatedBy);
                Assert.Equal(title, entry.Title);
                Assert.Equal(entry.Title, card.GetProperty("title").GetString());
                Assert.Equal(body, entry.Summary);
                Assert.Equal("chat-note", entry.Metadata["kind"]);
                Assert.Equal($"/document-store?store={store.Id}&entry={entry.Id}", card.GetProperty("openPath").GetString());
            }
            docs.Verify(x => x.SaveAsync(It.IsAny<ParsedPrd>()), Times.Exactly(2));
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(name);
        }
    }
}
