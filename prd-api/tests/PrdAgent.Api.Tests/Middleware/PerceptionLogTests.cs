using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Core.LlmGateway;
using Microsoft.AspNetCore.Http;
using PrdAgent.Core.Interfaces;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Middleware;

public sealed class PerceptionLogTests
{
    private const string QuotaTerminal =
        """{"_gateway_audit":"native-responses-terminal-usage","error":{"message":"Key limit exceeded (total limit). Does not reset.","code":403}}""";

    [Fact]
    public void OnlyTheBoundReaderCanSeeRouteEvidence()
    {
        var reader = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(reader)));
        Assert.True(LiteraryFailureHistory.Authorized(digest.ToLowerInvariant(), "Bearer " + reader));
        Assert.False(LiteraryFailureHistory.Authorized(null, "Bearer " + reader));
        Assert.False(LiteraryFailureHistory.Authorized(digest, "Bearer " + digest));
        Assert.False(LiteraryFailureHistory.Authorized(digest, "Bearer " + reader + " "));
        Assert.False(LiteraryFailureHistory.Authorized(new string('g', 64), "Bearer " + reader));
        Assert.False(LiteraryFailureHistory.Authorized(digest, ""));
    }

    [Fact]
    public void QuotaNeedsAStructuredRejectionNeverAnAnswerOrAnOrdinaryForbidden()
    {
        Assert.True(LiteraryFailureHistory.IsQuota(403, QuotaTerminal, "NATIVE_RESPONSES_UPSTREAM_FAILED"));
        Assert.True(LiteraryFailureHistory.IsQuota(429, null, GatewayBillingFailure.QuotaExceeded));
        Assert.False(LiteraryFailureHistory.IsQuota(403, QuotaTerminal, GatewayBillingFailure.AccountOverdue));
        Assert.False(LiteraryFailureHistory.IsQuota(200, QuotaTerminal, GatewayBillingFailure.QuotaExceeded));
        Assert.False(LiteraryFailureHistory.IsQuota(403, QuotaTerminal.Replace("Key limit exceeded", "Forbidden"), null));
        Assert.False(LiteraryFailureHistory.IsQuota(403, QuotaTerminal.Replace("_gateway_audit", "body"), null));
        Assert.False(LiteraryFailureHistory.IsQuota(403, QuotaTerminal.Replace("error", "prompt"), null));
        Assert.False(LiteraryFailureHistory.IsQuota(403, "Key limit exceeded", null));
        Assert.False(LiteraryFailureHistory.IsQuota(403, "{", null));
        Assert.False(LiteraryFailureHistory.IsQuota(403, "[]", null));
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task LastRejectionIsBoundToThePhysicalRouteAndSupersededBySuccess()
    {
        var client = new MongoClient("mongodb://127.0.0.1:27017/?serverSelectionTimeoutMS=3000");
        var dbName = "perception_" + Guid.NewGuid().ToString("N");
        var logs = client.GetDatabase(dbName).GetCollection<LlmRequestLog>("events");
        var now = DateTimeOffset.FromUnixTimeSeconds(1800000000);
        var route = new LiteraryModelRoute("logical", "p", "m", "Unavailable", true);
        LlmRequestLog Row(int age) => new()
        {
            StartedAt = now.AddSeconds(-age).UtcDateTime, TenantId = "tenant", SourceSystem = "map",
            PlatformId = route.Platform, Model = route.Model, LogicalModelPublicId = route.PublicId,
            StatusCode = 403, Status = "failed", AnswerText = QuotaTerminal,
            ProviderAttempts = [new LlmProviderAttempt
                { ReachedProvider = true, StatusCode = 403, PlatformId = route.Platform, Model = route.Model }]
        };
        Task<DateTimeOffset?> Read() =>
            LiteraryFailureHistory.LastQuotaAsync(logs, "tenant", route, now, CancellationToken.None);
        try
        {
            var otherTenant = Row(2);
            otherTenant.TenantId = "other";
            var otherPlatform = Row(3);
            otherPlatform.PlatformId = "other";
            var otherPool = Row(4);
            otherPool.LogicalModelPublicId = "other";
            var wrongSource = Row(5);
            wrongSource.SourceSystem = "other";
            var wrongAttempt = Row(6);
            wrongAttempt.ProviderAttempts![0].Model = "different";
            await logs.InsertManyAsync([otherTenant, otherPlatform, otherPool, wrongSource, Row(31 * 86400), Row(-1)]);
            Assert.Null(await Read());
            await logs.InsertOneAsync(Row(7));
            Assert.Equal(now.AddSeconds(-7), await Read());
            await logs.InsertOneAsync(wrongAttempt);
            Assert.Null(await Read());
            await logs.InsertOneAsync(Row(2));
            Assert.Equal(now.AddSeconds(-2), await Read());
            var success = Row(1);
            success.Status = "succeeded";
            success.StatusCode = 200;
            success.ProviderAttempts = null;
            await logs.InsertOneAsync(success);
            Assert.Null(await Read());

            var stream = Row(0);
            stream.AnswerText = "";
            stream.ProviderAttempts![0].Error = "opaque";
            stream.ProviderAttempts[0].BillingErrorCode = GatewayBillingFailure.QuotaExceeded;
            await logs.InsertOneAsync(stream);
            Assert.Equal(now, await Read());
        }
        finally { await client.DropDatabaseAsync(dbName); }
    }

    private static DefaultHttpContext LocalPoll()
    {
        var ctx = new DefaultHttpContext();
        ctx.Request.Method = "GET";
        ctx.Request.Scheme = "http";
        ctx.Request.Path = "/";
        ctx.Request.Host = new HostString("127.0.0.1", 31009);
        ctx.Request.Headers.UserAgent = "cds-uptime-monitor";
        ctx.Request.Headers["x-cds-poll"] = "true";
        return ctx;
    }

    [Theory]
    [InlineData("/api/v1/projects", false)]
    [InlineData("/api/visual-agent/stream", false)]
    [InlineData("/api/versioned", false)]
    [InlineData("/api/healthcare", false)]
    [InlineData("/metrics-v2", false)]
    [InlineData("/API/V", true)]
    [InlineData("/api/version/", true)]
    [InlineData("/health/ready", true)]
    [InlineData("/api/healthz/deep", true)]
    [InlineData("/api/healthz/perception/literary", true)]
    public void ProbeClassificationUsesSegmentsAndExactVersionPath(string path, bool expected)
        => Assert.Equal(expected, ApiFaultTrackingMiddleware.IsProbePath(path));

    [Theory]
    [InlineData(404)]
    [InlineData(503)]
    [InlineData(200)]
    public async Task RealCompletionLogsFeedOnlyTheBoundedPollCounter(int status)
    {
        var now = new DateTime(2026, 1, 9, 12, 0, 0, DateTimeKind.Utc);
        var tracker = new ApiFaultTracker(1, () => now);
        var logger = new RequestResponseLoggingMiddleware(ctx =>
        {
            ctx.Response.StatusCode = status;
            return Task.CompletedTask;
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, null!, null!, tracker);
        var pipeline = new ApiFaultTrackingMiddleware(logger.InvokeAsync, tracker);
        await pipeline.InvokeAsync(LocalPoll());
        var poll = tracker.ReadPollLog();
        Assert.Equal(1, poll.Count);
        Assert.Equal(status, poll.Status);
        Assert.Equal(now, poll.LastAt);
        Assert.True(poll.ElapsedMs >= 0);
        Assert.Equal(0, tracker.RequestsWithinWindow());
        now = now.AddMinutes(2);
        Assert.Equal(new ApiFaultTracker.PollLog(1, 0, null, null, null), tracker.ReadPollLog());
    }

    [Fact]
    public void LiterarySummaryHasOnlyTotalsAndCountsOnlyItsOwnRouteSegments()
    {
        var tracker = new ApiFaultTracker();
        var ctx = LocalPoll();
        ctx.Request.Path = "/api/literary-agent/workspaces/example";
        tracker.RecordSummary(ctx.Request, 200, 12);
        ctx.Request.Path = "/api/open/literary";
        tracker.RecordSummary(ctx.Request, 502, 2);
        ctx.Request.Path = "/api/open/literary-test";
        tracker.RecordSummary(ctx.Request, 502, 2);
        ctx.Request.Path = "/api/visual-agent/image-master/workspaces/doc/article/generate-markers";
        tracker.RecordSummary(ctx.Request, 200, 2);
        ctx.Request.Method = "POST";
        tracker.RecordSummary(ctx.Request, 200, 2);
        ctx.Request.Path = "/api/visual-agent/image-master/workspaces/doc/article/generate-markers/other";
        tracker.RecordSummary(ctx.Request, 500, 2);
        Assert.Equal(new ApiFaultTracker.LiteraryLog(3, 1), tracker.ReadLiteraryLog());
        Assert.Equal(0, tracker.ReadPollLog().Count);
    }

    [Fact]
    public async Task LookalikesRemainBusinessTrafficAndExceptionsStillEscape()
    {
        var tracker = new ApiFaultTracker();
        var pipeline = new ApiFaultTrackingMiddleware(_ => Task.CompletedTask, tracker);
        Action<HttpRequest>[] change = [
            r => r.Method = "POST", r => r.Path = "/api/v1", r => r.Host = new HostString("map.example"),
            r => r.QueryString = new QueryString("?q=1"), r => r.Headers.Remove("x-cds-poll"),
            r => r.Headers.UserAgent = "browser", r => r.PathBase = "/app",
        ];
        foreach (var mutate in change)
        {
            var ctx = LocalPoll();
            mutate(ctx.Request);
            await pipeline.InvokeAsync(ctx);
        }
        var preflight = LocalPoll();
        preflight.Request.Method = "OPTIONS";
        await pipeline.InvokeAsync(preflight);
        Assert.Equal(change.Length, tracker.RequestsWithinWindow());
        Assert.Equal(0, tracker.ReadPollLog().Count);
        var failing = new ApiFaultTrackingMiddleware(_ => throw new InvalidOperationException(), tracker);
        await Assert.ThrowsAsync<InvalidOperationException>(() => failing.InvokeAsync(LocalPoll()));
        Assert.Equal(1, tracker.CountWithinWindow());
    }

    [Fact]
    public async Task OnlyExactPreviewRevisionCanOpenAReadOnlyFocusAndReusedSamplesHaveOneTimestamp()
    {
        var sha = new string('a', 40);
        const string branch = "map::test";
        var scope = $"{branch}::revision::{sha}";
        Assert.Null(PerceptionHealth.Create(null, null, sha));
        Assert.Null(PerceptionHealth.Create(branch, branch, sha));
        Assert.Null(PerceptionHealth.Create(branch, scope, new string('b', 40)));
        Assert.Null(PerceptionHealth.Create("map::other", scope, sha));
        var clock = new FixedTime();
        var observer = Assert.IsType<PerceptionHealth>(PerceptionHealth.Create(branch, scope, sha, clock));
        var reads = 0;
        var first = new TaskCompletionSource<ModelCatalogContractProbeResult>();
        Task<ModelCatalogContractProbeResult> Read(CancellationToken _) { reads++; return first.Task; }
        var started = observer.ReadAsync(Read, default);
        Assert.Null(await observer.ReadAsync(Read, default));
        first.SetResult(new ModelCatalogContractProbeResult(1, 1, 2, "diagnostic", ["cause"])
            { LiteraryChat = new LiteraryChatAvailability(2, 1, 1, 0, true) });
        var one = await started;
        Assert.NotNull(one);
        Assert.Same(one, await observer.ReadAsync(Read, default));
        Assert.Equal(1, reads);
        Assert.DoesNotContain("diagnostic", System.Text.Json.JsonSerializer.Serialize(one));
        clock.Advance();
        var next = await observer.ReadAsync(Read, default);
        Assert.True(next?.CheckedAt > one.CheckedAt);
        Assert.Equal(2, reads);
    }

    private static ModelCatalogContractProbeResult Sample(string health = "Unavailable", string platform = "provider-A", bool isDefault = false)
    {
        var bad = health == "Unavailable";
        return new(bad ? 1 : 0, 1, 2, "internal", [])
        {
            LiteraryChat = new(2, bad ? 1 : 2, bad ? 1 : 0, bad ? 1 : 0, !(bad && isDefault)),
            LiteraryRoutes = [new("public-model", platform, "actual-model", health, bad, isDefault)],
        };
    }

    private static LLMStreamChunk Start(string platform = "provider-A", bool halfOpen = true, bool fallback = false)
        => new() { Type = "start", RouteReceipt = StreamRouteReceipt.Create("public-model", platform, "actual-model", halfOpen, fallback) };

    [Theory]
    [InlineData("provider-A", false, "confirmed")]
    [InlineData("provider-B", false, "failed")]
    [InlineData("provider-A", true, "fallback")]
    public void DefaultSelectionMustProveItsActualRoute(string platform, bool fallback, string expected)
    {
        var tracker = new LiteraryRecovery(new FixedTime());
        tracker.Observe(Sample());
        Assert.Null(tracker.Begin(""));
        tracker.Observe(Sample(isDefault: true));
        using var attempt = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin(""));
        attempt.Read(Start(platform, fallback: fallback));
        attempt.Read(new() { Type = "delta", Content = "test" });
        attempt.Read(new() { Type = "done" });
        attempt.Saved(1, 0);
        var receipt = tracker.Observe(Sample("Healthy", isDefault: true));
        Assert.Equal(expected, receipt?.Phase);
        Assert.Equal(expected == "confirmed" ? 1 : 0, receipt?.Markers);
    }

    [Fact]
    public void DefaultSelectionFollowsCurrentCatalogAfterAnotherWorkloadRestoredTheRoute()
    {
        var tracker = new LiteraryRecovery(new FixedTime());
        tracker.Observe(Sample(isDefault: true));
        tracker.Observe(Sample("Healthy"));
        Assert.Null(tracker.Begin(""));
        tracker.Observe(Sample("Healthy", isDefault: true));
        using var attempt = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin(""));
        attempt.Read(Start(halfOpen: false));
        attempt.Read(new() { Type = "delta", Content = "test" });
        attempt.Read(new() { Type = "done" });
        attempt.Saved(1, 0);
        Assert.Equal("confirmed", tracker.Observe(Sample("Healthy", isDefault: true))?.Phase);
    }

    [Fact]
    public void RecoveryRequiresTheSameHalfOpenRouteAndCompletedPersistedWork()
    {
        var clock = new FixedTime();
        var tracker = new LiteraryRecovery(clock);
        Assert.Null(tracker.Begin("public-model"));
        Assert.Equal("waiting", tracker.Observe(Sample())?.Phase);
        Assert.Null(tracker.Begin("default"));
        using var attempt = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin("public-model"));
        Assert.Null(tracker.Begin("public-model"));
        Assert.Equal("running", tracker.Observe(Sample("Healthy"))?.Phase);
        attempt.Read(Start());
        attempt.Read(new() { Type = "delta", Content = "private" });
        attempt.Read(new() { Type = "done" });
        Assert.Equal("running", tracker.Observe(Sample("Healthy"))?.Phase);
        attempt.Saved(1, 0);
        Assert.Equal("delivered", tracker.Observe(Sample("Healthy", "provider-B"))?.Phase);
        Assert.Equal("delivered", tracker.Observe(Sample("Degraded"))?.Phase);
        var proof = tracker.Observe(Sample("Healthy"));
        Assert.Equal("confirmed", proof?.Phase);
        Assert.Equal(1, proof?.Markers);
        Assert.DoesNotContain("provider-A", JsonSerializer.Serialize(new { proof, sample = Sample(), start = Start() }));
        Assert.Equal("waiting", tracker.Observe(Sample())?.Phase);
        Assert.Equal("waiting", tracker.Observe(Sample("Healthy"))?.Phase);
        Assert.Null(new LiteraryRecovery(clock).Observe(Sample("Healthy")));
    }

    [Fact]
    public void AnotherBusinessCanRepairTheRouteButOnlyNewLiteraryWorkConfirmsDelivery()
    {
        var tracker = new LiteraryRecovery(new FixedTime());
        Assert.Null(tracker.Observe(Sample("Healthy")));
        Assert.Null(tracker.Begin("public-model"));
        Assert.Equal("public-model", tracker.Observe(Sample())?.ModelCode);
        tracker.Observe(Sample("Healthy", "provider-B"));
        Assert.Null(tracker.Begin("public-model"));
        tracker.Observe(Sample("Degraded"));
        Assert.Null(tracker.Begin("public-model"));
        var healthy = tracker.Observe(Sample("Healthy"));
        Assert.Equal("waiting", healthy?.Phase);
        Assert.Null(tracker.Candidate(healthy));
        using var work = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin("public-model"));
        work.Read(Start(halfOpen: false));
        work.Read(new() { Type = "delta", Content = "result" });
        work.Read(new() { Type = "done" });
        work.Saved(1, 0);
        var proof = tracker.Observe(Sample("Healthy"));
        Assert.Equal("confirmed", proof?.Phase);
        Assert.Equal("public-model", proof?.ModelCode);
        Assert.Null(tracker.Begin("public-model"));
    }

    [Fact]
    public void LogicalCodeForTheRestrictedReaderMustBeAShortCatalogIdentifier()
    {
        Assert.Equal("model/published-1.2", LiteraryRecovery.DisplayCode("model/published-1.2"));
        foreach (var value in new[] { "a/b/c", "../path", "secret text", "https://other", "x\n", "", new string('x', 65) })
            Assert.Null(LiteraryRecovery.DisplayCode(value));
    }

    [Theory]
    [InlineData("other-route")]
    [InlineData("no-half-open")]
    [InlineData("provider-fallback")]
    [InlineData("local-fallback")]
    [InlineData("no-resolution")]
    [InlineData("empty")]
    [InlineData("error")]
    [InlineData("cutoff")]
    [InlineData("not-saved")]
    [InlineData("no-markers")]
    public void AHealthySelectorCannotBackfillMissingBusinessEvidence(string fault)
    {
        var tracker = new LiteraryRecovery(new FixedTime());
        tracker.Observe(Sample());
        using (var attempt = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin("public-model")))
        {
            if (fault != "no-resolution")
                attempt.Read(Start(fault == "other-route" ? "provider-B" : "provider-A",
                    fault != "no-half-open", fault == "provider-fallback"));
            if (fault != "empty") attempt.Read(new() { Type = "delta", Content = "private" });
            if (fault == "error") attempt.Read(new() { Type = "error" });
            if (fault != "cutoff") attempt.Read(new() { Type = "done" });
            if (fault != "not-saved") attempt.Saved(fault == "no-markers" ? 0 : 1, fault == "local-fallback" ? 1 : 0);
        }
        var result = tracker.Observe(Sample("Healthy"));
        Assert.Equal(fault.EndsWith("fallback", StringComparison.Ordinal) ? "fallback" : "failed", result?.Phase);
        Assert.Equal(0, result?.Markers);
    }

    [Fact]
    public void StaleOrAmbiguousObservationsCannotArmOrReassignAnAttempt()
    {
        var clock = new FixedTime();
        var tracker = new LiteraryRecovery(clock);
        tracker.Observe(Sample() with { LiteraryChat = new(2, 0, 2, 2, false) });
        Assert.Null(tracker.Begin("public-model"));
        tracker.Observe(Sample());
        for (var n = 0; n < 5; n++) clock.Advance();
        Assert.Null(tracker.Begin("public-model"));
        tracker.Observe(Sample());
        using var old = Assert.IsType<LiteraryRecovery.Attempt>(tracker.Begin("public-model"));
        Assert.Equal("waiting", tracker.Observe(Sample(platform: "provider-B"))?.Phase);
        old.Dispose();
        Assert.Equal("waiting", tracker.Observe(Sample("Healthy"))?.Phase);
    }

    private sealed class FixedTime : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance() => _now = _now.AddSeconds(13);
    }
}
