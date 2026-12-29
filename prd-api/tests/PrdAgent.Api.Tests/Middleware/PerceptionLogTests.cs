using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Middleware;

public sealed class PerceptionLogTests
{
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
        Assert.Equal(new ApiFaultTracker.LiteraryLog(2, 1), tracker.ReadLiteraryLog());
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

    private sealed class FixedTime : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance() => _now = _now.AddSeconds(13);
    }
}
