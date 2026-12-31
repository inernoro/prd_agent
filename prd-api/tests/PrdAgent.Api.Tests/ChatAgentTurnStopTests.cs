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
        Assert.False(queue.TryStopQueued("another", "first"));
        Assert.True(queue.TryStopQueued("s", "first"));
        Assert.True(queue.TryStopQueued("s", "first"));
        Assert.True(queue.TakeStopRequest("s", "first"));
        Assert.False(queue.TakeStopRequest("s", "next"));
        Assert.False(queue.TryStopQueued("s", "first"));
        Assert.False(queue.TryStopQueued("s", "next"));
    }

    [Fact]
    public async Task CancelledEnqueue_LeavesNoStopHandle()
    {
        var queue = new InMemoryChatAgentTurnQueue();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            queue.EnqueueAsync(new("s", "bad"), new CancellationToken(true)).AsTask());
        Assert.False(queue.TryStopQueued("s", "bad"));
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OnlyOwnerCanStop_AndHistoryKeepsPartialText(bool queued)
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = $"chat_turn_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, name);
        var queue = new InMemoryChatAgentTurnQueue();
        var runtime = new Mock<IClaudeSidecarRouter>(MockBehavior.Strict);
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
            if (queued)
            {
                Assert.True(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            }
            else
            {
                runtime.Setup(x => x.RunStreamAsync(It.Is<SidecarRunRequest>(r => r.RunId == turn.TurnId), default))
                    .Returns(StreamUntilStopped());
                runtime.Setup(x => x.CancelRunAsync(turn.TurnId, default)).ReturnsAsync(new SidecarCancelResult(true));
            }

            await service.RunTurnAsync(session.Id, turn.TurnId, default);
            runtime.Verify(x => x.CancelRunAsync(turn.TurnId, default), queued ? Times.Never() : Times.Once());
            var messages = await service.ListMessagesAsync("owner", session.Id, 10, default);
            var reply = Assert.Single(messages, m => m.Role == ChatAgentRoles.Assistant);
            Assert.Equal(ChatAgentMessageStatus.Stopped, reply.Status);
            Assert.Equal(queued ? "" : "已生成的部分", reply.Content);
            Assert.False(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            var next = await service.SendMessageAsync("owner", session.Id, "继续", default);
            Assert.NotEqual(turn.TurnId, next.TurnId);
            Assert.False(await service.StopTurnAsync("owner", session.Id, turn.TurnId, default));
            Assert.False(queue.TakeStopRequest(session.Id, next.TurnId));

            async IAsyncEnumerable<SidecarEvent> StreamUntilStopped()
            {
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
}
