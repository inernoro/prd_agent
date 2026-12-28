using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Api.Services.ModelLeaderboard;
using PrdAgent.Infrastructure.Security;
using Xunit;
using Reading = PrdAgent.Api.Services.ModelLeaderboard.ModelLeaderboardMonitor.Reading;

namespace PrdAgent.Api.Tests.Services;

public class ModelLeaderboardMonitorTests
{
    private static readonly DateTime Now = new(2026, 12, 18, 10, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void OnlyCurrentCatalogAndVisibleSnapshotCount()
    {
        var coverage = ModelLeaderboardMonitor.Measure(new[] {
            new Reading("code", Now.AddDays(-20), null, null),
            new Reading("code", Now.AddHours(-1), null, null),
            new Reading("retired", Now.AddYears(-1), null, null),
            new Reading("text", Now.AddDays(-3), null, "branch"),
            new Reading("text", Now, null, "other"),
            new Reading("text", Now, null, null),
        }, new[] { "code", "text" }, "branch", Now);

        Assert.Equal(2, coverage.Total);
        Assert.Equal(0, coverage.Missing);
        Assert.Equal(1, coverage.Stale);
        Assert.Equal(1, coverage.FetchOverdue);
        Assert.Equal(72, coverage.AgeHours(Now));
    }

    [Fact]
    public void MissingCannotBeMaskedBySuccessfulSubsetOrAnotherDeployment()
    {
        var coverage = ModelLeaderboardMonitor.Measure(new[] {
            new Reading("code", Now, null, "preview"), new Reading("text", Now, null, null)
        }, new[] { "code", "text" }, null, Now);
        Assert.Equal(1, coverage.Missing);
        Assert.True(coverage.AgeHours(Now) > 48);
        Assert.True(ModelLeaderboardMonitor.Measure([], ["code"], null, Now).AgeHours(Now) > 48);
    }

    [Fact]
    public void OldPublicationIsDifferentFromFailedFetchAndBoundaryIsExact()
    {
        var coverage = ModelLeaderboardMonitor.Measure(new[] {
            new Reading("code", Now, Now.AddDays(-2).AddSeconds(-1), null),
            new Reading("text", Now.AddDays(-2), null, null)
        }, new[] { "code", "text" }, null, Now);
        Assert.Equal(1, coverage.Stale);
        Assert.Equal(0, coverage.FetchOverdue);
        Assert.Equal(48, coverage.AgeHours(Now));
        Assert.True(coverage.AgeHours(Now.AddSeconds(1)) > 48);
    }

    [Fact]
    public void DefaultHealthSerializerExposesTheDocumentedObservationFields()
    {
        var payload = new Dictionary<string, object>
        {
            ["coverage"] = new ModelLeaderboardMonitor.Coverage(11, 2, 3, 1, Now.AddDays(-3)),
            ["sync"] = new ModelLeaderboardMonitor.Round("completed", Now, Now.AddMinutes(1), 6, 2, 3, 0),
        };
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(payload));
        var coverage = doc.RootElement.GetProperty("coverage");
        Assert.Equal(11, coverage.GetProperty("total").GetInt32());
        Assert.Equal(2, coverage.GetProperty("missing").GetInt32());
        Assert.Equal(3, coverage.GetProperty("stale").GetInt32());
        Assert.Equal(1, coverage.GetProperty("fetchOverdue").GetInt32());
        Assert.Equal(Now.AddDays(-3), coverage.GetProperty("oldestAt").GetDateTime());
        var sync = doc.RootElement.GetProperty("sync");
        Assert.Equal("completed", sync.GetProperty("phase").GetString());
        Assert.Equal(Now, sync.GetProperty("startedAt").GetDateTime());
        Assert.Equal(Now.AddMinutes(1), sync.GetProperty("endedAt").GetDateTime());
        Assert.Equal(6, sync.GetProperty("succeeded").GetInt32());
        Assert.Equal(2, sync.GetProperty("sourceFailures").GetInt32());
        Assert.Equal(3, sync.GetProperty("storageFailures").GetInt32());
        Assert.Equal(0, sync.GetProperty("otherFailures").GetInt32());
    }

    [Fact]
    public void InactiveReplicaIsDifferentFromAWorkerThatHasNotRunYet()
    {
        var monitor = new ModelLeaderboardMonitor();
        Assert.Equal("unobserved", monitor.Latest.Phase);
        monitor.Inactive();
        Assert.Equal(new ModelLeaderboardMonitor.Round("inactive", null), monitor.Latest);
    }

    [Fact]
    public async Task StartupAdmissionCanDeclineBeforeTheWorkerIsCreated()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            [DeploymentAuthority.DeploymentIdentityKey] = "prd-agent:test",
            [DeploymentAuthority.SharedScheduledWorkEnabledKey] = "false",
        }).Build();
        using var host = new HostBuilder().ConfigureServices(services =>
        {
            services.AddSingleton<IConfiguration>(config);
            services.AddSingleton<ModelLeaderboardMonitor>();
            services.AddHostedService<ModelLeaderboardSyncWorker>();
            services.EnforceBackgroundTaskAdmission();
        }).Build();
        var monitor = host.Services.GetRequiredService<ModelLeaderboardMonitor>();
        Assert.Equal("unobserved", monitor.Latest.Phase);
        await host.StartAsync();
        var decision = Assert.Single(host.Services.GetRequiredService<BackgroundTaskAdmissionRegistry>().Snapshot());
        Assert.False(decision.Allowed);
        Assert.Equal(new ModelLeaderboardMonitor.Round("inactive", null), monitor.Latest);
        await host.StopAsync();
    }

    [Fact]
    public void AssociationFailuresAreSpecificToTheFailedAgentBoardAndLatestRound()
    {
        var monitor = new ModelLeaderboardMonitor();
        var invalid = new ModelLeaderboardSyncService.BoardResult("agent", false, 0,
            ModelLeaderboardSyncService.SyncErrorCodes.MarkupChanged, "private")
        {
            Association = HuggingFaceLeaderboardFetcher.AssociationIssue.PublicationMismatch
        };
        monitor.Begin(Now);
        monitor.End([invalid], Now.AddMinutes(1));
        var json = JsonSerializer.Serialize(monitor.Latest);
        Assert.Equal(1, monitor.Latest.SourceFailures);
        Assert.Contains("\"agentSourceIssue\":\"publication_mismatch\"", json);
        Assert.DoesNotContain("private", json);
        monitor.Begin(Now.AddDays(1));
        Assert.Null(monitor.Latest.AgentSourceIssue);
        monitor.End([invalid with { Association = HuggingFaceLeaderboardFetcher.AssociationIssue.MissingModel }],
            Now.AddDays(1).AddMinutes(1));
        Assert.Equal("missing_model_association", monitor.Latest.AgentSourceIssue);
        monitor.End([invalid with { Board = "code" }, invalid with { Ok = true },
            invalid with { ErrorCode = ModelLeaderboardSyncService.SyncErrorCodes.StoreFailed }],
            Now.AddDays(1).AddMinutes(2));
        Assert.DoesNotContain("agentSourceIssue", JsonSerializer.Serialize(monitor.Latest));
        Assert.Equal(HuggingFaceLeaderboardFetcher.AssociationIssue.None,
            HuggingFaceLeaderboardFetcher.IssueOf(new InvalidOperationException("官方榜单与分项发布日期不同")));
    }

    [Fact]
    public void RoundExposesOnlyObservedCategorizedResults()
    {
        var monitor = new ModelLeaderboardMonitor();
        Assert.Equal("unobserved", monitor.Latest.Phase);
        monitor.Begin(Now);
        Assert.Equal("running", monitor.Latest.Phase);
        monitor.End([
            new("a", true, 1, null, null),
            new("b", false, 0, "arena_unreachable", "private"),
            new("c", false, 0, "store_failed", "private"),
            new("d", false, 0, "unknown", "private"),
        ], Now.AddMinutes(1));
        Assert.Equal(new ModelLeaderboardMonitor.Round("completed", Now, Now.AddMinutes(1), 1, 1, 1, 1), monitor.Latest);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(monitor.Latest));
        monitor.Begin(Now.AddDays(1));
        monitor.Failed(Now.AddDays(1).AddMinutes(1));
        Assert.Equal(1, monitor.Latest.OtherFailures);
        Assert.Equal(0, monitor.Latest.StorageFailures);
    }
}
