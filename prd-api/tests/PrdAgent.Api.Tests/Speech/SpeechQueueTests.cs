using System.Net;
using System.Net.Http.Headers;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGatewayHost;
using Xunit;

namespace PrdAgent.Api.Tests.Speech;

public sealed class SpeechQueueTests
{
    private static readonly DateTime Now = new(2026, 12, 22, 18, 43, 27, DateTimeKind.Utc);
    private const string Caller = AppCallerRegistry.McpSpeech.Synthesize;

    [Theory]
    [InlineData(false, true, false)]
    [InlineData(true, true, false)]
    [InlineData(false, false, false)]
    [InlineData(true, false, true)]
    public async Task ParkWritesInsideTheLifecycleGuardBeforeReturningUnsentLease(bool retry, bool canRelease, bool timeout)
    {
        var run = new SpeechRun { TaskPermitId = "test-permit" };
        var proof = new TaskExecutionLeaseProof(run.TaskPermitId, run.Id, "test-worker", 1);
        var coordinator = new Mock<ITaskExecutionCoordinator>();
        var inner = new Mock<IMongoCollection<SpeechRun>>();
        var live = true;
        var states = new List<string>();
        var serializer = BsonSerializer.LookupSerializer<SpeechRun>();
        inner.SetupGet(c => c.DocumentSerializer).Returns(serializer);
        inner.Setup(c => c.UpdateOneAsync(It.IsAny<FilterDefinition<SpeechRun>>(), It.IsAny<UpdateDefinition<SpeechRun>>(),
                It.IsAny<UpdateOptions>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<SpeechRun>, UpdateDefinition<SpeechRun>, UpdateOptions, CancellationToken>((_, change, _, _) =>
            {
                var ops = change.Render(new RenderArgs<SpeechRun>(serializer, BsonSerializer.SerializerRegistry)).AsBsonDocument;
                states.Add(ops["$set"]["Status"].AsString);
                Assert.Equal(retry && states.Count == 1, ops.Contains("$inc"));
            })
            .ReturnsAsync(new UpdateResult.Acknowledged(1, 1, null));
        coordinator.Setup(c => c.ValidateAsync(proof, false, It.IsAny<CancellationToken>())).ReturnsAsync(() => live);
        coordinator.Setup(c => c.TryReleaseForRetryAsync(proof, It.IsAny<CancellationToken>())).ReturnsAsync(() =>
        {
            states.Add("release");
            if (timeout) throw new TimeoutException();
            live = !canRelease;
            return canRelease;
        });
        var guarded = TaskLifecycleMongoCollection<SpeechRun>.Wrap(inner.Object, () => coordinator.Object,
            Mock.Of<IMongoDatabase>(), "tenant");
        await using var lease = new TaskExecutionLease(coordinator.Object, proof);
        using var execution = TaskExecutionContext.Enter(lease.Identity);
        await SpeechGenerationService.ParkAsync(guarded, run, "worker", "排队", Now, lease, retry, NullLogger.Instance);
        await lease.DisposeAsync();
        if (timeout) coordinator.Verify(c => c.CompleteAsync(proof, It.IsAny<CancellationToken>()), Times.Never);
        Assert.Equal(canRelease || timeout ? new[] { SpeechRunStatus.Queued, "release" }
            : new[] { SpeechRunStatus.Queued, "release", SpeechRunStatus.Unknown }, states);
    }

    [Theory]
    [InlineData(null, false)]
    [InlineData("previous", true)]
    public void DelayedVoiceSwapMustStillMatchCurrentVoiceAndIdleFilm(string? revision, bool trial)
    {
        var run = new DesignArtifactRun
        {
            QuickCreation = new() { BrowserFilm = true, Trial = trial },
            QuickCreationNarrationMix = revision == null ? null : new() { Revision = revision }
        };
        var filter = DesignArtifactsController.NarrationSaveFilter(run).Render(
            new RenderArgs<DesignArtifactRun>(BsonSerializer.LookupSerializer<DesignArtifactRun>(), BsonSerializer.SerializerRegistry));
        Assert.Equal(BsonValue.Create(revision) ?? BsonNull.Value, filter["QuickCreationNarrationMix.Revision"]);
        Assert.Equal(new BsonArray { "queued", "running" }, filter["BrowserFilmExport.Status"]["$nin"].AsBsonArray);
        Assert.Equal(RunStatuses.Done, filter["Status"].AsString);
        Assert.True(filter.Contains("QuickCreation.Trial"));
    }

    [Fact]
    public void SpeechWaitHonorsActiveTenantReliefOnly()
    {
        var filter = SpeechRequestRate.ActiveRelief("tenant", null, Now);
        Assert.Equal("tenant", filter["TenantId"].AsString);
        var slot = Assert.Single(filter["_id"]["$in"].AsBsonArray);
        Assert.Equal("", slot["Caller"].AsString);
        Assert.True(filter["RestoredAt"].IsBsonNull);
        Assert.Equal(Now, filter["ExpiresAt"]["$gt"].ToUniversalTime());
        var caller = SpeechRequestRate.ActiveRelief("tenant", Caller, Now);
        Assert.Equal(Caller.ToUpperInvariant(), caller["_id"]["$in"][1]["Caller"].AsString);
    }

    [Fact]
    public void OneBatchCannotOccupyEveryWorker()
    {
        var slots = new SpeechWorkerSlots();
        Assert.True(slots.TryTake("a"));
        Assert.True(slots.TryTake("a"));
        Assert.False(slots.TryTake("a"));
        Assert.Equal(["a"], slots.FullOwners());
        Assert.True(slots.TryTake("b"));
        slots.Release("a");
        Assert.Empty(slots.FullOwners());
        Assert.True(slots.TryTake("a"));
    }

    [Fact]
    public void OnlyValidatedSpeechOwnersReceiveIndependentWindows()
    {
        var auth = new GatewayKeyAuthorization(true, true, 200, "", "", TenantId: "t", LegacySharedKey: true, ClientCode: "map-internal");
        var http = new DefaultHttpContext();
        http.Request.Headers["X-Gateway-User-Id"] = "other";
        GatewayMinimumRequestIdentity Identity() => GatewayMinimumRequestIdentity.Resolve(http, auth, "map", "gw-native");
        Assert.Null(Identity().SpeechKey("t", Caller, "tts"));
        var permit = new GatewayTaskPermitRecord { TenantId = "t", ActorUserId = "a", SubjectUserIds = ["a", "b"], Origin = "agent" };
        http.Items[GatewayTaskAdmission.HttpContextPermitKey] = permit;
        Assert.Null(Identity().SpeechKey("t", Caller, "tts"));
        http.Items[GatewayTaskAdmission.HttpContextSubjectKey] = "other";
        Assert.Null(Identity().SpeechKey("t", Caller, "tts"));
        http.Items[GatewayTaskAdmission.HttpContextSubjectKey] = "a";
        var a = Identity();
        Assert.True(a.Automatic);
        Assert.Equal(SpeechRequestRate.UserKey("t", "a"), a.SpeechKey("t", Caller, "tts"));
        Assert.Null(a.SpeechKey("t", Caller, "chat"));
        Assert.Null(a.SpeechKey("t", "video-agent.audio::tts", "tts"));
        http.Items[GatewayTaskAdmission.HttpContextSubjectKey] = "b";
        var b = Identity();
        Assert.NotEqual(a.SpeechKey("t", Caller, "tts"), b.SpeechKey("t", Caller, "tts"));
        permit.TenantId = "different";
        Assert.Null(Identity().SpeechKey("t", Caller, "tts"));
    }

    [Fact]
    public void SimultaneousWindowsWaitForTheLastResetAndReopenOnBoost()
    {
        BsonDocument Window(int seconds, int count, int limit) => new()
        {
            ["WindowStart"] = SpeechRequestRate.Start(Now, seconds), ["WindowSeconds"] = seconds,
            ["Count"] = count, ["BaseLimit"] = limit
        };
        BsonDocument[] windows = [Window(60, 17, 20), Window(3600, 100, 100), Window(86400, 320, 500)];
        Assert.Null(SpeechQueue.Next([windows[0]], Now, 1));
        Assert.Equal(Now.Date.AddHours(19), SpeechQueue.Next(windows, Now, 1));
        Assert.Null(SpeechQueue.Next(windows, Now, 2));
        Assert.Null(SpeechQueue.Next(windows, Now.Date.AddHours(19), 1));
        windows[2]["Count"] = 500;
        Assert.Equal(Now.Date.AddDays(1), SpeechQueue.Next(windows, Now, 1));
    }

    [Fact]
    public void TemporaryBoostIsSpecificToAccountAndEnvironmentAndCanOnlyExtendExistingLimits()
    {
        var user = SpeechRequestRate.UserKey("tenant", "owner");
        string Id(string env, string key) => SpeechRequestRate.BoostId("tenant", env, key);
        Assert.NotEqual(Id("map", user), Id("preview|dev", user));
        Assert.NotEqual(Id("map", user), Id("map", SpeechRequestRate.UserKey("tenant", "other")));
        Assert.True(SpeechRequestRate.ValidGrant(5, 120));
        Assert.False(SpeechRequestRate.ValidGrant(50, 60));
        Assert.False(SpeechRequestRate.ValidGrant(2, 1440));
        var slot = new BsonDocument { ["ExpiresAt"] = Now.AddHours(1), ["Multiplier"] = 5 };
        Assert.Equal(500, SpeechRequestRate.Limit(100, SpeechRequestRate.Multiplier(slot, Now)));
        Assert.Equal(1, SpeechRequestRate.Multiplier(slot, Now.AddHours(1)));
        slot["RestoredAt"] = Now;
        Assert.Equal(1, SpeechRequestRate.Multiplier(slot, Now));
        Assert.Equal(100, SpeechRequestRate.Limit(100, 1234));
    }

    [Theory]
    [InlineData(403, "TASK_EXECUTION_LEASE_INVALID")]
    [InlineData(403, "TASK_PERMIT_INVALID")]
    [InlineData(503, "TASK_ADMISSION_UNAVAILABLE")]
    public void OnlyExplicitSpeechAdmissionDenialsAreUnsent(int status, string code)
    {
        using var http = new HttpResponseMessage((HttpStatusCode)status);
        var body = System.Text.Json.JsonSerializer.Serialize(new { error = new { code, message = "未发出" } });
        var denied = Assert.IsType<GatewayRawResponse>(HttpLlmGatewayClient.ReadSpeechRejection(http, body));
        Assert.Equal(code, denied.ErrorCode);
        Assert.True(SpeechGenerationService.WasNotSent(denied));
        Assert.Null(SpeechQueue.RetryAt(denied, Now, 0));
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body.Replace(code, "GATEWAY_HTTP_ERROR")));
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body.Insert(1, "\"statusCode\":503,")));
        http.StatusCode = HttpStatusCode.BadGateway;
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body));
    }

    [Fact]
    public void RetryOnlyWhenGatewayConfirmsRejectionBeforeUpstream()
    {
        using var http = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
        const string body = """{"error":{"code":"AUTOMATIC_CONSUMPTION_LIMITED","windowStart":"2026-12-22T18:00:00Z"}}""";
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body));
        http.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(45));
        http.Headers.Add("X-LLMGW-Safety-Scope", "speech-user");
        var start = DateTime.UtcNow;
        var denied = Assert.IsType<GatewayRawResponse>(HttpLlmGatewayClient.ReadSpeechRejection(http, body));
        Assert.True(denied.PersonalRateWindow);
        // Serving 原生 JSON 对推断的匿名成员保留 PascalCase，显式 RPM 字段用 camelCase。
        Assert.NotNull(HttpLlmGatewayClient.ReadSpeechRejection(http, body.Replace("windowStart", "WindowStart")));
        Assert.True(SpeechGenerationService.WasNotSent(denied));
        Assert.InRange(SpeechQueue.RetryAt(denied, start, 0)!.Value, start.AddSeconds(45), DateTime.UtcNow.AddSeconds(45));
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, "unknown"));
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body.Replace("AUTOMATIC_CONSUMPTION_LIMITED", "BUDGET_EXHAUSTED")));
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body.Insert(1, "\"statusCode\":429,")));
        http.StatusCode = HttpStatusCode.BadGateway;
        Assert.Null(HttpLlmGatewayClient.ReadSpeechRejection(http, body));
        Assert.Null(SpeechQueue.RetryAt(new() { StatusCode = 429, ErrorCode = "UPSTREAM_429" }, Now, 0));
        Assert.Null(SpeechQueue.RetryAt(new() { StatusCode = 504, ErrorCode = "TIMEOUT" }, Now, 0));
        var busy = new GatewayRawResponse { StatusCode = 429, ErrorCode = "PROVIDER_CONCURRENCY_EXHAUSTED" };
        Assert.Equal(Now.AddSeconds(2), SpeechQueue.RetryAt(busy, Now, 0));
        Assert.Null(SpeechQueue.RetryAt(busy, Now, 5));
    }
}
