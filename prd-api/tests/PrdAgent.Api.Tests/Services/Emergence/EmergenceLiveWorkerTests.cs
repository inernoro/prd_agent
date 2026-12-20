using System.Text.Json;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public sealed class EmergenceLiveWorkerTests
{
    private const string Grouped = """{"groups":[{"title":"验票","indices":[2]},{"title":"改期","indices":[1]}]}""";
    private const string Directions = """
        {"directions":[{"title":"选场","detail":"查看剩余名额"},{"title":"确认","detail":"核对时间"},{"title":"候补","detail":"通知下一人"}]}
        """;

    private static (EmergenceLiveRoom Room, LiveWork Job) Begin(bool take = false)
    {
        var room = new EmergenceLiveRoom { OwnerId = "guest-owner", Seed = "门店活动", SourceTitle = "活动报名" };
        room.Post("host", "0", "private-only", "build", false);
        room.Post("author", "1", "允许改期", "build", true);
        room.Post("guest-user", "2", "如何验票", "teach", true);
        if (take)
        {
            room.React("guest-user", "3", room.Ideas[1].Id, "note", "需要候补");
            room.React("somebody", "4", room.Ideas[1].Id, "take", "先看余量");
        }
        return (room, room.Claim(DateTime.UtcNow)!);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void UsesExistingChatContractAndOnlyNumberedPublicInputs(bool take)
    {
        var (room, job) = Begin(take);
        var request = EmergenceLiveWorker.BuildRequest(room, job);
        Assert.Equal(AppCallerRegistry.EmergenceExplorer.Explore.Chat, request.AppCallerCode);
        Assert.True(request.Stream);
        Assert.True(request.IncludeThinking);
        Assert.Equal(job.RequestId, request.Context?.RunId);
        Assert.Equal(take ? "somebody" : "guest-user", request.Context?.UserId);
        Assert.False(request.RequestBody!.ContainsKey("temperature"));
        var prompt = request.RequestBody["messages"]![1]!["content"]!.GetValue<string>();
        using var data = JsonDocument.Parse(prompt);
        var ideas = data.RootElement.GetProperty("ideas");
        Assert.Equal(take ? 1 : 2, ideas.GetArrayLength());
        Assert.Equal(1, ideas[0].GetProperty("n").GetInt32());
        Assert.Equal("允许改期", ideas[0].GetProperty("text").GetString());
        Assert.Equal(take ? "先看余量" : "", data.RootElement.GetProperty("requirement").GetString());
        Assert.DoesNotContain("private-only", prompt);
        Assert.DoesNotContain("guest-user", prompt);
        Assert.DoesNotContain(room.OwnerId, prompt);
        foreach (var idea in room.Ideas) Assert.DoesNotContain(idea.Id, prompt);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void OnlyUsesCurrentPublicBatchOrTakerPermitAndNeverExposesIt(bool take)
    {
        var (room, job) = Begin(take);
        room.Ideas[0].TaskPermitId = "permit-private";
        room.Ideas[^1].TaskPermitId = "permit-public";
        if (take) room.CurrentTake()!.TaskPermitId = "permit-take";
        room.Post("late", "5", "新想法", "teach", true);
        room.Ideas[^1].TaskPermitId = "permit-late";
        var source = EmergenceLiveWorker.Source(room, job);
        Assert.Equal(take ? "somebody" : "guest-user", source.Actor);
        Assert.Equal(take ? "permit-take" : "permit-public", source.Permit);
        Assert.DoesNotContain("permit-", JsonSerializer.Serialize(room.View("somebody", false)));
        Assert.DoesNotContain("permit-", JsonSerializer.Serialize(room.View("", true)));
        room.Interrupt();
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Source(room, job));
    }

    [Fact]
    public void UsesTheFrozenOrderAndPreservesConcurrentPosts()
    {
        var (room, job) = Begin();
        room.Post("late", "3", "另外一条", "teach", true);
        EmergenceLiveWorker.Apply(room, job, Grouped);
        Assert.Empty(room.Groups);
        Assert.True(room.HasWork);
        var next = room.Claim(DateTime.UtcNow)!;
        Assert.False(EmergenceLiveWorker.Owns(room, job, DateTime.UtcNow));
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, job, Grouped));
        EmergenceLiveWorker.Apply(room, next, Grouped.Replace("[2]", "[2,3]"));
        Assert.Equal(new[] { room.Ideas[2].Id, room.Ideas[3].Id }, room.Groups[0].IdeaIds);
        Assert.Equal(room.Ideas[1].Id, Assert.Single(room.Groups[1].IdeaIds));
    }

    [Theory]
    [InlineData("""{"groups":[{"title":"误分","indices":[1,1]}]}""")]
    [InlineData("""{"groups":[{"title":"缺项","indices":[1]}]}""")]
    [InlineData("""{"groups":[{"title":"越界","indices":[1,3]}]}""")]
    [InlineData("""{"groups":[{"title":"错型","indices":["1",2]}]}""")]
    [InlineData("""{"groups":[{"title":"   ","indices":[1,2]}]}""")]
    [InlineData("""{"groups":[{"title":"甲","indices":[1,2],"actor":"伪造"}]}""")]
    [InlineData("""{"groups":[],"groups":[{"title":"甲","indices":[1,2]}]}""")]
    [InlineData(Directions)]
    public void RefusesUntrustedGroupingWithoutInventingAReplacement(string json)
    {
        var (room, job) = Begin();
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, job, json));
        Assert.Empty(room.Groups);
        Assert.Equal(0, room.ClassifiedCount);
        Assert.True(EmergenceLiveWorker.Owns(room, job, DateTime.UtcNow));
    }

    [Fact]
    public void SavingDoesNotAcceptAnotherModelResultEvenAfterLeaseExpiry()
    {
        var (room, job) = Begin(true);
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, job, Directions.Replace("候补", "确认")));
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, job, Grouped));
        Assert.Null(room.CurrentTake()!.TreeId);
        EmergenceLiveWorker.Apply(room, job, Directions);
        var treeId = room.CurrentTake()!.TreeId;
        Assert.NotNull(treeId);
        Assert.Equal(3, room.CurrentTake()!.Directions.Count);
        Assert.True(room.Execution!.Saving);
        room.Execution.Heartbeat = DateTime.UtcNow - EmergenceLiveRoom.Lease - TimeSpan.FromSeconds(10);
        room.Interrupt();
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, job, Directions));
        Assert.Equal(treeId, room.CurrentTake()!.TreeId);
        Assert.Null(room.Claim(DateTime.UtcNow));
    }

    private static async IAsyncEnumerable<GatewayStreamChunk> Chunks(params GatewayStreamChunk[] values)
    {
        await Task.Yield();
        foreach (var chunk in values) yield return chunk;
    }

    [Fact]
    public async Task ForwardsLivePhasesOnlyAndRequiresACompleteSuccessfulStream()
    {
        var (room, job) = Begin();
        var progress = new List<string>();
        Task<bool> Show(string phase) { progress.Add(phase); return Task.FromResult(true); }
        var text = GatewayStreamChunk.Text(Grouped);
        var result = await EmergenceLiveWorker.ReadAnswerAsync(Chunks(
            GatewayStreamChunk.Start(new GatewayModelResolution { ActualModel = "model-A", ActualPlatformName = "platform-A" }),
            GatewayStreamChunk.Thinking("private-analysis"), text, GatewayStreamChunk.Done("stop", null)), job, Show, default);
        Assert.Equal(Grouped, result);
        Assert.Contains("model-A · platform-A", progress.First());
        Assert.Contains("核对", progress.Last());
        Assert.All(progress, s => Assert.DoesNotContain("private-analysis", s));
        var throttle = new GatewayStreamChunk { Type = GatewayChunkType.Error, ErrorCode = "AUTOMATIC_CONSUMPTION_LIMITED", RetryAfterSeconds = 318 };
        var delays = new List<int>();
        await Assert.ThrowsAsync<InvalidDataException>(() => EmergenceLiveWorker.ReadAnswerAsync(
            Chunks(throttle), job, Show, default, onRateLimit: delays.Add));
        Assert.Equal(318, Assert.Single(delays));
        foreach (var reason in new[] { "length", "max_tokens" })
        {
            var codes = new List<string>();
            await Assert.ThrowsAsync<InvalidDataException>(() => EmergenceLiveWorker.ReadAnswerAsync(
                Chunks(text, GatewayStreamChunk.Done(reason, null)), job, Show, default, codes.Add));
            Assert.Equal("OUTPUT_LENGTH", Assert.Single(codes));
        }
        foreach (var stream in new[] { Chunks(text), Chunks(text, GatewayStreamChunk.Fail("error")),
                     Chunks(text, GatewayStreamChunk.Done("length", null)) })
            await Assert.ThrowsAsync<InvalidDataException>(() => EmergenceLiveWorker.ReadAnswerAsync(stream, job, Show, default));
        Assert.Null(await EmergenceLiveWorker.ReadAnswerAsync(Chunks(text), job, _ => Task.FromResult(false), default));
        room.Execution!.Heartbeat = DateTime.UtcNow - EmergenceLiveRoom.Lease - TimeSpan.FromSeconds(1);
        Assert.False(EmergenceLiveWorker.Owns(room, job, DateTime.UtcNow));
    }
}
