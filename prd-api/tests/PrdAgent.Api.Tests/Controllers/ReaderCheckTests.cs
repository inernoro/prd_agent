using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class ReaderCheckTests
{
    [Fact]
    public void ReplacementUsesExactOffsetsAndCannotEditAnotherOccurrence()
    {
        const string text = "首批 37，第二批 37";
        Assert.Equal("首批 37，第二批 55", ReaderAnswer.Replace(text, text.LastIndexOf("37", StringComparison.Ordinal), "37", "55"));
        Assert.Null(ReaderAnswer.Replace(text, int.MaxValue, "37", "55"));
        Assert.Null(ReaderAnswer.Replace(text, 3, "36", "55"));
        Assert.Null(ReaderAnswer.Replace(text, -1, "37", "55"));
    }

    [Fact]
    public void UnsupportedIsDifferentFromInvalidResponse()
    {
        const string input = "暂停后对账。";
        Assert.False(ReaderAnswer.Parse("""{"supported":false,"answer":"未说明标准","quote":""}""", input, "m", default)!.Supported);
        Assert.Null(ReaderAnswer.Parse("""{"supported":true,"answer":"有","quote":"查余额"}""", input, "m", default));
        Assert.Null(ReaderAnswer.Parse("""{"supported":true,"answer":"有","quote":""}""", input, "m", default));
        var gap = ReaderAnswer.Parse("""{"supported":false,"answer":"","quote":""}""", input, "m", default)!;
        Assert.False(gap.Supported);
        Assert.Empty(gap.Quote);
        Assert.Contains("没有足够", gap.Answer);
        Assert.Null(ReaderAnswer.Parse("""{"supported":true,"answer":"","quote":""}""", input, "m", default));
        Assert.Null(ReaderAnswer.Parse("""{"answer":"","quote":""}""", input, "m", default));
        Assert.Null(ReaderAnswer.Parse("出错", input, "m", default));
    }

    [Fact]
    public void QuotesRestoreTheExactSourceWithoutChangingNumbersOrCrossingLines()
    {
        const string output = """{"supported":true,"answer":"需观察三十分钟","quote":"连续30分钟。"}""";
        Assert.Equal("连续 30 分钟。", ReaderAnswer.Parse(output, "观察时间为连续 30 分钟。结束", "m", default)!.Quote);
        Assert.Null(ReaderAnswer.Parse(output, "连续 3 0 分钟。", "m", default));
        Assert.Null(ReaderAnswer.Parse(output, "连续 30\n分钟。", "m", default));
        Assert.Null(ReaderAnswer.Parse(output, "连续 20 分钟。", "m", default));
        Assert.Null(ReaderAnswer.Parse(output.Replace("连续", ""), "连续 130 分钟。", "m", default));
    }

    [Theory]
    [InlineData("HostedSiteEditsController", AppCallerRegistry.Admin.WebHosting.Ask)]
    [InlineData("DocumentStoreController", AppCallerRegistry.DocumentStoreAgent.Reprocess.Generate)]
    public void OnlyExplicitRunAdmitsSingleCall(string controller, string code)
    {
        var policy = TaskAdmissionPolicies.Find("PrdAgent.Api.Controllers.Api." + controller, "RunReaderCheck")!;
        Assert.Equal(code, Assert.Single(policy.AppCallers));
        Assert.Equal(1, policy.InteractiveMaxCalls);
        Assert.Null(TaskAdmissionPolicies.Find("PrdAgent.Api.Controllers.Api." + controller, "SaveReaderCheck"));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task SavedQuestionsAreIsolatedAndTrialReadsOneSourceOnly()
    {
        var uri = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = "reader_test_" + Guid.NewGuid().ToString("N");
        var db = new MongoDbContext(uri, name);
        try
        {
            var requests = new List<GatewayRequest>();
            var llm = new Mock<ILlmGateway>();
            llm.Setup(x => x.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
                .Callback<GatewayRequest, CancellationToken>((req, _) => requests.Add(req))
                .Returns(() => Emit());
            var service = new ReaderCheckService(db, llm.Object, Mock.Of<ILLMRequestContextAccessor>(), NullLogger<ReaderCheckService>.Instance);
            var ct = CancellationToken.None;
            var question = new SaveReaderQuestion("如何确认停发？");
            await service.Save("alice", "doc/a", question, ct);
            await service.Save("alice", "doc/a", question, ct);
            await service.Save("bob", "doc/a", question, ct);
            await service.Save("alice", "web/a", question, ct);
            var all = await db.ReaderQuestions.Find(_ => true).ToListAsync();
            Assert.Equal(3, all.Count);
            var entry = all.Single(x => x.Scope == "doc/a" && x.UserId == "alice");
            await service.Remove("bob", "doc/a", entry.Id, ct);
            Assert.IsType<BadRequestObjectResult>(await service.Run("alice", "web/a", entry.Id, "caller", "内容", default, ct));
            Assert.Empty(requests);
            foreach (var version in new[] { "首稿", "改稿" })
                Assert.IsType<OkObjectResult>(await service.Run("alice", "doc/a", entry.Id, "caller", version + "核对流水", default, ct));
            Assert.Equal(2, requests.Count);
            Assert.All(requests, req => {
                Assert.Equal("alice", req.Context!.UserId);
                Assert.Equal(2, req.RequestBody!["messages"]!.AsArray().Count);
            });
            var last = requests[1].RequestBody!["messages"]![1]!["content"]!.GetValue<string>();
            Assert.Contains("改稿", last);
            Assert.DoesNotContain("首稿", last);
            await service.Remove("alice", "doc/a", entry.Id, ct);
            Assert.Equal(2, await db.ReaderQuestions.CountDocumentsAsync(_ => true));
        }
        finally { await db.Database.Client.DropDatabaseAsync(name); }
    }

    private static async IAsyncEnumerable<GatewayStreamChunk> Emit()
    {
        await Task.Yield();
        yield return GatewayStreamChunk.Text("""{"answer":"查看流水","quote":"核对流水","supported":true}""");
        yield return GatewayStreamChunk.Done("stop", null);
    }
}
