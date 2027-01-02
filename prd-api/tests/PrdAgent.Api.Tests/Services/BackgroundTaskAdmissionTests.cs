using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Infrastructure.Security;
using PrdAgent.Infrastructure.Services.ChatAgent;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class BackgroundTaskAdmissionTests
{
    [Fact]
    public async Task Rollback_OnlyResumesNewClaimsAfterLegacyWorkerStartup()
    {
        var temp = Directory.CreateTempSubdirectory();
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var gate = Path.Combine(temp.FullName, "map-restore-pending");
            using (await ChatAgentService.BeginRelayClaimAsync(temp.FullName, deadline.Token))
            {
                File.WriteAllText(gate, "");
                temp.GetFiles("map-claim-*").Length.ShouldBe(1);
            }
            temp.GetFiles("map-claim-*").ShouldBeEmpty();
            var next = ChatAgentService.BeginRelayClaimAsync(temp.FullName, deadline.Token);
            next.IsCompleted.ShouldBeFalse();
            File.Delete(gate);
            using var resumed = await next;
            temp.GetFiles("map-claim-*").Length.ShouldBe(1);
        }
        finally { temp.Delete(true); }
    }

    [Fact]
    public void Handoff_LegacyAndPermanentTurnsDoNotClaimRelayOwnership()
    {
        var session = new PrdAgent.Core.Models.ChatAgentSession { RunningTurnId = "queued" };
        session.ToBsonDocument().Contains("RunningTurnRelayId").ShouldBeFalse();
        session.RunningTurnRelayId = "maprelay-0123456789abcdef";
        var document = session.ToBsonDocument();
        document["RunningTurnRelayId"].AsString.ShouldBe(session.RunningTurnRelayId);
        document["RunningTurnId"].AsString.ShouldBe("queued");
    }

    [Fact]
    public void ReleaseRelay_DoesNotClaimSharedRunsOrReconcileTheActiveServersTurns()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        config["Deployment:ReleaseRelay"] = "true";
        var registry = new BackgroundTaskAdmissionRegistry(config);
        registry.Check(typeof(ChatRunWorker)).Allowed.ShouldBeFalse();
        registry.Check(typeof(ImageGenRunWorker)).Allowed.ShouldBeFalse();
        registry.Check(typeof(ChatAgentTurnWorker)).Allowed.ShouldBeTrue();
        registry.Check(typeof(InfraAgentRuntimeWorker)).Allowed.ShouldBeTrue();

        config["Deployment:ReleaseRelay"] = "false";
        registry.Check(typeof(ChatRunWorker)).Allowed.ShouldBeTrue();
    }

    [Fact]
    public async Task Handoff_WaitsForRelayAndReleasesOnExitWithoutSuppressingRestarts()
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            Task recovery;
            var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
            config["Deployment:ReleaseRelay"] = "true";
            config["Deployment:HandoffDirectory"] = directory.FullName;
            using var provider = new ServiceCollection().AddSingleton<IConfiguration>(config).BuildServiceProvider();
            ChatAgentTurnWorker Create() => new(provider.GetRequiredService<IServiceScopeFactory>(),
                new InMemoryChatAgentTurnQueue(), NullLogger<ChatAgentTurnWorker>.Instance);
            using (var relay = Create())
            {
                await relay.StartAsync(deadline.Token);
                using var conflicting = Create();
                await Should.ThrowAsync<IOException>(async () => await conflicting.StartAsync(deadline.Token));
                recovery = ChatAgentTurnWorker.WaitForHandoffAsync(directory.FullName, deadline.Token);
                await relay.StopAsync(deadline.Token);
                recovery.IsCompleted.ShouldBeFalse();
            }
            await recovery;
            ChatAgentTurnWorker.WaitForHandoffAsync(directory.FullName, deadline.Token).IsCompletedSuccessfully.ShouldBeTrue();
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public void LogArchiveWorker_IsRegisteredAsMaintenance()
    {
        var registry = new BackgroundTaskAdmissionRegistry(Configuration());
        var state = registry.Check(typeof(LogArchiveWorker));
        state.Kind.ShouldBe(BackgroundTaskKind.Maintenance);
        state.Allowed.ShouldBeTrue();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void QuickCreationCompletionWorkers_ProcessUserQueuedWork(bool preview)
    {
        var registry = new BackgroundTaskAdmissionRegistry(Configuration(grant: false, preview: preview));
        var state = registry.Check(typeof(QuickCreationExportWorker));
        state.Kind.ShouldBe(BackgroundTaskKind.UserRunConsumer);
        state.Allowed.ShouldBeTrue();
        var hosting = registry.Check(typeof(QuickCreationHostingWorker));
        hosting.Kind.ShouldBe(BackgroundTaskKind.UserRunConsumer);
        hosting.Allowed.ShouldBeTrue();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task UnregisteredService_ExecuteIsBlocked_ForTypeAndFactoryRegistration(bool factory)
    {
        var probe = new Probe();
        using var host = new HostBuilder().ConfigureServices(services =>
        {
            services.AddSingleton<IConfiguration>(Configuration());
            services.AddSingleton(probe);
            if (factory) services.AddHostedService(sp => new UnknownWorker(sp.GetRequiredService<Probe>()));
            else services.AddHostedService<UnknownWorker>();
            services.EnforceBackgroundTaskAdmission();
        }).Build();
        await host.StartAsync();
        probe.UnknownCalls.ShouldBe(0);
        var state = host.Services.GetRequiredService<BackgroundTaskAdmissionRegistry>().Snapshot().Single();
        state.Kind.ShouldBe(BackgroundTaskKind.Unregistered);
        state.Allowed.ShouldBeFalse();
        state.Reason.ShouldContain("未登记");
        await host.StopAsync();
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task UserRunConsumerStillExecutes_WhenAutomaticServiceIsDenied(bool grant, bool preview)
    {
        var config = Configuration(grant, preview);
        var probe = new Probe();
        using var host = TestHost(config, probe);
        await host.StartAsync();
        await probe.UserStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        probe.UserCalls.ShouldBe(1);
        probe.UserSource.ShouldBeNull();
        probe.AutomaticCalls.ShouldBe(grant && !preview ? 1 : 0);
        var state = host.Services.GetRequiredService<BackgroundTaskAdmissionRegistry>().Snapshot()
            .Single(x => x.Service.EndsWith(nameof(AutomaticWorker), StringComparison.Ordinal));
        state.Allowed.ShouldBe(grant && !preview);
        await host.StopAsync();
        probe.UserStopped.ShouldBeTrue();
    }

    [Fact]
    public void TapdPreviewCheckUsesOnlyItsBranchAndModelState()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CDS_PROJECT_ID"] = "prd-agent",
            ["VITE_GIT_BRANCH"] = "codex/tapd-test",
            ["TapdBugAgent:ModelAdvisory:Enabled"] = "true",
            [TapdBugAgentService.ModelPublicIdKey] = "tapd-test-model",
        }).Build();
        var registry = new BackgroundTaskAdmissionRegistry(config);

        registry.Check(typeof(TapdModelAdvisoryWorker)).Allowed.ShouldBeTrue();
        registry.Check(typeof(WorkflowScheduleWorker)).Allowed.ShouldBeFalse();
        var first = TapdModelAdvisoryWorker.StateId(config);
        first.ShouldEndWith("prd-agent::codex/tapd-test:tapd-test-model");
        config[TapdBugAgentService.ModelPublicIdKey] = "other-test-model";
        TapdModelAdvisoryWorker.StateId(config).ShouldNotBe(first);
        config["VITE_GIT_BRANCH"] = "main";
        registry.Check(typeof(TapdModelAdvisoryWorker)).Allowed.ShouldBeFalse();
        TapdModelAdvisoryWorker.StateId(config).ShouldBe(PrdAgent.Core.Models.AppCallerRegistry.TapdBugAgent.Extract.Chat);
    }

    [Fact]
    public async Task AuthorizedAutomaticOrigin_FlowsIntoWorkerAndDoesNotLeakToOtherWork()
    {
        var probe = new Probe();
        using var host = TestHost(Configuration(grant: true), probe);
        await host.StartAsync();
        await probe.AutomaticStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await probe.UserStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        probe.AutomaticSource!.ShouldContain(nameof(AutomaticWorker));
        probe.UserSource.ShouldBeNull();
        AutomaticTaskExecutionContext.SourceDeployment.ShouldBeNull();
        await host.StopAsync();
    }

    [Fact]
    public async Task GuardPreservesHostedServiceStartupAwaiting()
    {
        var probe = new Probe();
        var config = Configuration();
        using var host = new HostBuilder().ConfigureServices(services =>
        {
            services.AddSingleton<IConfiguration>(config);
            services.AddSingleton(probe);
            services.AddHostedService<AwaitedStartupWorker>();
            services.EnforceBackgroundTaskAdmission();
            services.AddSingleton(new BackgroundTaskAdmissionRegistry(config, new Dictionary<Type, BackgroundTaskKind>
            {
                [typeof(AwaitedStartupWorker)] = BackgroundTaskKind.Maintenance,
            }));
        }).Build();
        await host.StartAsync();
        probe.UserCalls.ShouldBe(1);
        await host.StopAsync();
    }

    [Fact]
    public void ExistingBusinessPolicies_CoverAutomaticServicesBeyondWeeklyReports()
    {
        var registry = new BackgroundTaskAdmissionRegistry(Configuration());
        foreach (var type in new[]
                 {
                     typeof(WorkflowScheduleWorker), typeof(EmailChannelWorker), typeof(TutorialEmailWorker),
                     typeof(DocumentSyncWorker), typeof(PrdAgent.Api.Services.PeerSync.PeerSyncScheduleWorker),
                     typeof(PrdAgent.Api.Services.ReportAgent.ReportAutoGenerateWorker),
                     typeof(PrdAgent.Api.Services.ProductAgent.ProductInitiationAutoIssueWorker),
                     typeof(PrdAgent.Api.Services.ProductAgent.ProductClaimWebhookWorker),
                     typeof(PrdAgent.Api.Services.ProductAgent.ProductAnnouncementSyncWorker),
                     typeof(PrdAgent.Api.Services.ProductAgent.ProductScheduledNotificationWorker),
                 })
        {
            var state = registry.Check(type);
            state.Kind.ShouldBe(BackgroundTaskKind.SharedAutomatic);
            state.Allowed.ShouldBeFalse();
            new BackgroundTaskAdmissionRegistry(Configuration(grant: true)).Check(type).Allowed.ShouldBeTrue();
            new BackgroundTaskAdmissionRegistry(Configuration(grant: true, preview: true)).Check(type).Allowed.ShouldBeFalse();
        }
        registry.Check(typeof(ChatRunWorker)).Allowed.ShouldBeTrue();
        registry.Check(typeof(WorkflowRunWorker)).Allowed.ShouldBeTrue();
        registry.Check(typeof(TranscriptRunWorker)).Allowed.ShouldBeTrue();
        registry.Check(typeof(PrdAgent.Api.Services.Speech.SpeechRunWorker)).Kind.ShouldBe(BackgroundTaskKind.UserRunConsumer);
        registry.Check(typeof(PrdAgent.Api.Services.Speech.SpeechRunWorker)).Allowed.ShouldBeTrue();
        new BackgroundTaskAdmissionRegistry(Configuration(preview: true))
            .Check(typeof(PrdAgent.Api.Services.Speech.SpeechRunWorker)).Allowed.ShouldBeTrue();
    }

    [Fact]
    public void ConsumptionNotification_HasStableDedupKeyAndExplainsPreUpstreamBlock()
    {
        var alert = new BsonDocument
        {
            ["_id"] = "window-key", ["Kind"] = "blocked", ["AppCallerCode"] = "workflow.generate::chat",
            ["Origin"] = "automatic", ["Count"] = 21L, ["Limit"] = 20, ["WindowSeconds"] = 60,
            ["RequestId"] = "request-1", ["SourceDeployment"] = "deployment-1",
            ["Prompt"] = "secret prompt should never be copied",
        };
        var first = LlmGatewayIncidentWatchdog.BuildConsumptionNotification(alert)!;
        var second = LlmGatewayIncidentWatchdog.BuildConsumptionNotification(alert)!;
        first.Id.ShouldBe(second.Id);
        first.Key.ShouldBe(second.Key);
        var message = first.Message!;
        message.ShouldContain("发送上游之前拒绝");
        message.ShouldContain("自动任务");
        message.ShouldNotContain("secret prompt");
        first.ActionUrl!.ShouldContain("request-1");
        first.ActionLabel.ShouldBe("处理限流");
        first.ActionUrl!.ShouldContain("&alertId=" + Uri.EscapeDataString(alert["_id"].AsString));
        first.Title!.ShouldContain("已限流");
        alert["Scope"] = "tenant";
        alert["AppCallerCode"] = "$tenant";
        var tenant = LlmGatewayIncidentWatchdog.BuildConsumptionNotification(alert)!;
        tenant.Title!.ShouldContain("租户总量");
        tenant.Message!.ShouldNotContain("$tenant");
    }

    private static IConfiguration Configuration(bool grant = false, bool preview = false)
        => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            [DeploymentAuthority.DeploymentIdentityKey] = "prd-agent:test",
            [DeploymentAuthority.SharedScheduledWorkEnabledKey] = grant.ToString(),
            ["CDS_PROJECT_ID"] = preview ? "test-preview" : null,
        }).Build();

    private static IHost TestHost(IConfiguration config, Probe probe)
        => new HostBuilder().ConfigureServices(services =>
        {
            services.AddSingleton<IConfiguration>(config);
            services.AddSingleton(probe);
            services.AddHostedService<AutomaticWorker>();
            services.AddHostedService<UserWorker>();
            services.EnforceBackgroundTaskAdmission();
            services.AddSingleton(new BackgroundTaskAdmissionRegistry(config, new Dictionary<Type, BackgroundTaskKind>
            {
                [typeof(AutomaticWorker)] = BackgroundTaskKind.SharedAutomatic,
                [typeof(UserWorker)] = BackgroundTaskKind.UserRunConsumer,
            }));
        }).Build();

    public sealed class Probe
    {
        public int UnknownCalls;
        public int AutomaticCalls;
        public int UserCalls;
        public string? AutomaticSource;
        public string? UserSource;
        public bool UserStopped;
        public TaskCompletionSource AutomaticStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource UserStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    public sealed class UnknownWorker(Probe probe) : BackgroundService
    {
        protected override Task ExecuteAsync(CancellationToken stoppingToken)
        {
            Interlocked.Increment(ref probe.UnknownCalls);
            return Task.CompletedTask;
        }
    }

    public sealed class AwaitedStartupWorker(Probe probe) : IHostedService
    {
        public async Task StartAsync(CancellationToken cancellationToken)
        {
            await Task.Delay(20, cancellationToken);
            probe.UserCalls++;
        }
        public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }

    public sealed class AutomaticWorker(Probe probe) : BackgroundService
    {
        protected override async Task ExecuteAsync(CancellationToken stoppingToken)
        {
            Interlocked.Increment(ref probe.AutomaticCalls);
            probe.AutomaticSource = AutomaticTaskExecutionContext.SourceDeployment;
            probe.AutomaticStarted.TrySetResult();
            await Task.Delay(Timeout.Infinite, stoppingToken);
        }
    }

    public sealed class UserWorker(Probe probe) : BackgroundService
    {
        protected override async Task ExecuteAsync(CancellationToken stoppingToken)
        {
            Interlocked.Increment(ref probe.UserCalls);
            probe.UserSource = AutomaticTaskExecutionContext.SourceDeployment;
            probe.UserStarted.TrySetResult();
            await Task.Delay(Timeout.Infinite, stoppingToken);
        }

        public override async Task StopAsync(CancellationToken cancellationToken)
        {
            probe.UserStopped = true;
            await base.StopAsync(cancellationToken);
        }
    }
}
