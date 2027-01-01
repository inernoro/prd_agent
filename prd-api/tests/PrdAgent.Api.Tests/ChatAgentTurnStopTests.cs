using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.ChatAgent;
using Xunit;

namespace PrdAgent.Api.Tests;

public class ChatAgentTurnStopTests
{
    [Fact]
    public async Task StopWhileQueued_IsBoundToOneSessionAndOneTurn()
    {
        var queue = new InMemoryChatAgentTurnQueue();
        await queue.EnqueueAsync(new("s", "first"), default);
        await queue.EnqueueAsync(new("s", "next"), default);
        Assert.Null(queue.FindDispatch("another", "first"));
        var first = Assert.IsType<SidecarDispatchGate>(queue.FindDispatch("s", "first"));
        Assert.True(first.TryStopBeforeDispatch());
        Assert.True(first.TryStopBeforeDispatch());
        Assert.True(first.StopRequested);
        Assert.False(first.TryBeginDispatch());
        Assert.False(queue.FindDispatch("s", "next")!.StopRequested);
        queue.ReleaseDispatch("s", "first");
        queue.ReleaseDispatch("s", "next");
        Assert.Null(queue.FindDispatch("s", "first"));
        Assert.Null(queue.FindDispatch("s", "next"));
    }

    [Fact]
    public async Task CancelledEnqueue_LeavesNoStopHandle()
    {
        var queue = new InMemoryChatAgentTurnQueue();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            queue.EnqueueAsync(new("s", "bad"), new CancellationToken(true)).AsTask());
        Assert.Null(queue.FindDispatch("s", "bad"));
    }

    [Fact]
    public async Task DispatchInFlight_WaitsForAcknowledgement_OrWorkerCleanup()
    {
        foreach (var accepted in new[] { false, true })
        {
            var queue = new InMemoryChatAgentTurnQueue();
            await queue.EnqueueAsync(new("s", "turn"), default);
            var dispatch = queue.FindDispatch("s", "turn")!;
            Assert.True(dispatch.TryBeginDispatch());
            Assert.False(dispatch.TryStopBeforeDispatch());
            Assert.False(dispatch.Acceptance.IsCompleted);
            if (accepted) dispatch.FinishDispatch(accepted: true);
            queue.ReleaseDispatch("s", "turn");
            Assert.Equal(accepted, await dispatch.Acceptance.WaitAsync(TimeSpan.FromSeconds(2)));
        }
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData("queued")]
    [InlineData("preparing")]
    [InlineData("running")]
    public async Task OnlyOwnerCanStop_AndHistoryKeepsPartialText(string stage)
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = $"chat_turn_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, name);
        var queue = new InMemoryChatAgentTurnQueue();
        var runtime = new Mock<IChatAgentRuntime>(MockBehavior.Strict);
        var options = new Mock<IOptionsMonitor<ChatAgentOptions>>();
        options.SetupGet(x => x.CurrentValue).Returns(new ChatAgentOptions());
        var tools = new Mock<IAgentToolRegistry>();
        tools.Setup(x => x.Filter(It.IsAny<IEnumerable<string>?>())).Returns(Array.Empty<AgentToolDescriptor>());
        var service = new ChatAgentService(db, runtime.Object, tools.Object, queue,
            Mock.Of<IChatAgentOneOffRunRegistry>(), options.Object, NullLogger<ChatAgentService>.Instance);
        try
        {
            var session = await service.CreateSessionAsync("owner", null, null, default);
            var turn = await service.SendMessageAsync("owner", session.Id, "第一句", default);
            Assert.False(await service.StopTurnAsync("other", session.Id, turn.TurnId, default));
            Assert.False(await service.StopTurnAsync("owner", session.Id, "old", default));
            if (stage == "queued")
            {
                Assert.True(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            }
            else
            {
                runtime.Setup(x => x.RunStreamAsync(It.Is<SidecarRunRequest>(r => r.RunId == turn.TurnId && r.DispatchGate == queue.FindDispatch(session.Id, turn.TurnId)), default))
                    .Returns(StreamUntilStopped());
                runtime.Setup(x => x.CancelRunAsync(turn.TurnId, default)).ReturnsAsync(new SidecarCancelResult(true));
            }

            await service.RunTurnAsync(session.Id, turn.TurnId, default);
            runtime.Verify(x => x.CancelRunAsync(turn.TurnId, default), stage == "running" ? Times.Once() : Times.Never());
            var messages = await service.ListMessagesAsync("owner", session.Id, 10, default);
            var reply = Assert.Single(messages, m => m.Role == ChatAgentRoles.Assistant);
            Assert.Equal(ChatAgentMessageStatus.Stopped, reply.Status);
            Assert.Equal(stage == "running" ? "已生成的部分" : "", reply.Content);
            Assert.False(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            var next = await service.SendMessageAsync("owner", session.Id, "继续", default);
            Assert.NotEqual(turn.TurnId, next.TurnId);
            Assert.False(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            Assert.False(queue.FindDispatch(session.Id, next.TurnId)!.StopRequested);

            async IAsyncEnumerable<SidecarEvent> StreamUntilStopped()
            {
                var dispatch = queue.FindDispatch(session.Id, turn.TurnId)!;
                if (stage == "preparing")
                {
                    Assert.True(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
                    Assert.False(dispatch.TryBeginDispatch());
                    yield return new SidecarEvent { Type = SidecarEventType.Error, ErrorCode = "cancelled" };
                    yield break;
                }
                Assert.True(dispatch.TryBeginDispatch());
                dispatch.FinishDispatch(accepted: true);
                yield return new SidecarEvent { Type = SidecarEventType.TextDelta, Text = "已生成的部分" };
                Assert.True(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
                yield return new SidecarEvent { Type = SidecarEventType.Error, ErrorCode = "cancelled" };
            }
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(name);
        }
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task ConcurrentSendClaimsOnlyOneTurnAndRestoresToolCardsForItsOwner()
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = $"chat_claim_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, name);
        var queue = new InMemoryChatAgentTurnQueue();
        var runtime = new Mock<IChatAgentRuntime>();
        var options = new Mock<IOptionsMonitor<ChatAgentOptions>>();
        options.SetupGet(x => x.CurrentValue).Returns(new ChatAgentOptions());
        var tools = new Mock<IAgentToolRegistry>();
        tools.Setup(x => x.Filter(It.IsAny<IEnumerable<string>?>())).Returns(Array.Empty<AgentToolDescriptor>());
        var service = new ChatAgentService(db, runtime.Object, tools.Object, queue,
            Mock.Of<IChatAgentOneOffRunRegistry>(), options.Object, NullLogger<ChatAgentService>.Instance);
        try
        {
            var session = await service.CreateSessionAsync("owner", null, null, default);
            async Task<ChatAgentTurnAccepted?> SendAsync()
            {
                try { return await service.SendMessageAsync("owner", session.Id, "查一下资料", default); }
                catch (InvalidOperationException ex) when (ex.Message.Contains("还有一轮")) { return null; }
            }

            var turn = Assert.Single((await Task.WhenAll(SendAsync(), SendAsync())).OfType<ChatAgentTurnAccepted>());
            var loading = await service.ListMessagesAsync("owner", session.Id, 10, default);
            Assert.Equal(2, loading.Count);
            Assert.Equal(turn.Seq, loading[^1].ResumeAfterSeq);
            runtime.Setup(x => x.RunStreamAsync(It.IsAny<SidecarRunRequest>(), It.IsAny<CancellationToken>()))
                .Returns(Respond());
            await service.RunTurnAsync(session.Id, turn.TurnId, default);
            await service.SendMessageAsync("owner", session.Id, "继续上一个问题", default);
            var messages = await service.ListMessagesAsync("owner", session.Id, 10, default);
            Assert.Equal(4, messages.Count);
            Assert.Equal("已查阅", messages[1].Content);
            Assert.Null(messages[0].Tools);
            Assert.Null(messages[0].ResolvedModel);
            Assert.Equal("selected-model", messages[1].ResolvedModel?.Model);
            Assert.Equal("test-platform", messages[1].ResolvedModel?.Platform);
            var card = Assert.Single(messages[1].Tools!);
            Assert.Equal("kb_search", card.Tool);
            Assert.Equal("done", card.Status);
            Assert.Null(messages[3].Tools);
            Assert.Empty(await service.ListMessagesAsync("other", session.Id, 10, default));
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(name);
        }

        static async IAsyncEnumerable<SidecarEvent> Respond()
        {
            await Task.Yield();
            yield return new SidecarEvent { Type = SidecarEventType.Model, Model = "first-model" };
            yield return new SidecarEvent { Type = SidecarEventType.Model, Model = "selected-model", Platform = "test-platform" };
            yield return new SidecarEvent { Type = SidecarEventType.ToolUse, ToolName = "kb_search", ToolUseId = "id" };
            yield return new SidecarEvent { Type = SidecarEventType.ToolResult, ToolUseId = "id", Content = "{}" };
            yield return new SidecarEvent { Type = SidecarEventType.Done, FinalText = "已查阅" };
        }
    }
}
