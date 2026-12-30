using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Security;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class ImageGenRunTerminalPersistenceTests
{
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(ImageGenRunStatus.Queued, false)]
    [InlineData(ImageGenRunStatus.ScopedQueued, false)]
    [InlineData(ImageGenRunStatus.ScopedQueued, true)]
    public async Task CancellingPendingRunImmediatelyPersistsTerminalState(
        ImageGenRunStatus pendingStatus,
        bool cancelWasAlreadyRequested)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(pendingStatus, failed: 0);
        run.CancelRequested = cancelWasAlreadyRequested;
        await fixture.Db.ImageGenRuns.InsertOneAsync(run);

        var result = await ImageGenRunCancellation.RequestAsync(
            fixture.Db,
            fixture.RunStore,
            run.Id,
            run.OwnerAdminId,
            run.AppKey,
            CancellationToken.None);

        Assert.True(result.Found);
        Assert.True(result.BecameTerminal);
        var persisted = await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.True(persisted.CancelRequested);
        Assert.Equal(ImageGenRunStatus.Cancelled, persisted.Status);
        Assert.NotNull(persisted.EndedAt);

        var events = await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 10);
        var runDone = Assert.Single(events);
        using var payload = JsonDocument.Parse(runDone.PayloadJson);
        Assert.Equal("runDone", payload.RootElement.GetProperty("type").GetString());
        Assert.Equal("Cancelled", payload.RootElement.GetProperty("status").GetString());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(ImageGenRunStatus.Queued)]
    [InlineData(ImageGenRunStatus.ScopedQueued)]
    [InlineData(ImageGenRunStatus.Running)]
    public async Task CancellingAdmittedRunPersistsTerminalOnceAndRejectsRevokedWorker(ImageGenRunStatus status)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(status, failed: 0);
        run.WorkspaceId = "synthetic-workspace";
        run.ErrorCode = "stale-error"; run.ErrorMessage = "stale-message";
        var (coordinator, lease) = await fixture.SaveAuthorizedRunAsync(run);
        await using var executionLease = lease;
        var results = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => ImageGenRunCancellation.RequestAsync(
            fixture.Db, fixture.RunStore, run.Id, run.OwnerAdminId, run.AppKey, default)));
        Assert.All(results, result => Assert.True(result.Found));
        Assert.Single(results, result => result.BecameTerminal);
        var persisted = await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.True(persisted.CancelRequested);
        Assert.Equal(ImageGenRunStatus.Cancelled, persisted.Status);
        Assert.NotNull(persisted.EndedAt);
        Assert.Null(persisted.ErrorCode); Assert.Null(persisted.ErrorMessage);
        Assert.False(await coordinator.ValidateAsync(lease.Proof, false, default));
        using (TaskExecutionContext.Enter(lease.Identity))
            foreach (var lateStatus in new[] { ImageGenRunStatus.Completed, ImageGenRunStatus.Failed })
            {
                var error = await Assert.ThrowsAsync<TaskExecutionAdmissionException>(() =>
                    fixture.Worker.PersistTerminalStateAsync(run, run, lateStatus, default));
                Assert.Equal("TASK_EXECUTION_LEASE_INVALID", error.Code);
            }
        var events = await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 20);
        using var payload = JsonDocument.Parse(Assert.Single(events).PayloadJson);
        Assert.Equal("runDone", payload.RootElement.GetProperty("type").GetString());
        Assert.Equal("Cancelled", payload.RootElement.GetProperty("status").GetString());
        Assert.Equal(run.Total, payload.RootElement.GetProperty("total").GetInt32());
        Assert.Equal(run.Done, payload.RootElement.GetProperty("done").GetInt32());
        Assert.Equal(run.Failed, payload.RootElement.GetProperty("failed").GetInt32());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(ImageGenRunStatus.Completed)]
    [InlineData(ImageGenRunStatus.Failed)]
    [InlineData(ImageGenRunStatus.Cancelled)]
    public async Task CancellingExistingTerminalRunPreservesResultAndLease(ImageGenRunStatus status)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(status, failed: status == ImageGenRunStatus.Failed ? 1 : 0);
        run.EndedAt = DateTime.UtcNow.AddMinutes(-1);
        run.ErrorCode = "original-code"; run.ErrorMessage = "original-message";
        var (coordinator, lease) = await fixture.SaveAuthorizedRunAsync(run);
        await using var executionLease = lease;
        var result = await ImageGenRunCancellation.RequestAsync(fixture.Db, fixture.RunStore,
            run.Id, run.OwnerAdminId, run.AppKey, default);
        Assert.True(result.Found); Assert.False(result.BecameTerminal);
        var persisted = await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.Equal(status, persisted.Status); Assert.Equal(run.ErrorCode, persisted.ErrorCode);
        Assert.Equal(run.EndedAt!.Value.ToUniversalTime().Ticks / TimeSpan.TicksPerMillisecond,
            persisted.EndedAt!.Value.ToUniversalTime().Ticks / TimeSpan.TicksPerMillisecond);
        Assert.True(await coordinator.ValidateAsync(lease.Proof, false, default));
        Assert.Empty(await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 20));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task UnownedImageCancellationDoesNotRevokeOrPublish(bool wrongOwner)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Running, 0);
        var (coordinator, lease) = await fixture.SaveAuthorizedRunAsync(run);
        await using var executionLease = lease;
        var result = await ImageGenRunCancellation.RequestAsync(fixture.Db, fixture.RunStore, run.Id,
            wrongOwner ? "other-owner" : run.OwnerAdminId, wrongOwner ? run.AppKey : "other-app", default);
        Assert.False(result.Found); Assert.False(result.BecameTerminal);
        Assert.True(await coordinator.ValidateAsync(lease.Proof, false, default));
        Assert.Equal(ImageGenRunStatus.Running, (await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync()).Status);
        Assert.Empty(await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 20));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(ImageGenRunStatus.Completed)]
    [InlineData(ImageGenRunStatus.Failed)]
    public async Task LateUnscopedWorkerCannotPublishFalseTerminalAfterQueuedCancellation(ImageGenRunStatus lateStatus)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Queued, 0);
        await fixture.Db.ImageGenRuns.InsertOneAsync(run);
        Assert.True((await ImageGenRunCancellation.RequestAsync(fixture.Db, fixture.RunStore,
            run.Id, run.OwnerAdminId, run.AppKey, default)).BecameTerminal);
        await fixture.Worker.PersistTerminalStateAsync(run, run, lateStatus, default);
        Assert.Equal(ImageGenRunStatus.Cancelled, (await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync()).Status);
        var events = await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 20);
        using var payload = JsonDocument.Parse(Assert.Single(events).PayloadJson);
        Assert.Equal("Cancelled", payload.RootElement.GetProperty("status").GetString());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("owner")]
    [InlineData("app")]
    [InlineData("workspace")]
    [InlineData("permit")]
    public async Task StaleWorkerCannotFinalizeChangedImageRunIdentity(string changed)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Running, 0); run.WorkspaceId = "original-workspace";
        var (_, lease) = await fixture.SaveAuthorizedRunAsync(run);
        await using var executionLease = lease;
        var update = changed switch
        {
            "owner" => Builders<ImageGenRun>.Update.Set(x => x.OwnerAdminId, "new-owner"),
            "app" => Builders<ImageGenRun>.Update.Set(x => x.AppKey, "new-app"),
            "workspace" => Builders<ImageGenRun>.Update.Set(x => x.WorkspaceId, "new-workspace"),
            _ => Builders<ImageGenRun>.Update.Set(x => x.TaskPermitId, "new-permit-generation"),
        };
        await fixture.Db.ImageGenRuns.UpdateOneAsync(x => x.Id == run.Id, update);
        using (TaskExecutionContext.Enter(lease.Identity))
            await fixture.Worker.PersistTerminalStateAsync(run, run, ImageGenRunStatus.Completed, default);
        Assert.Equal(ImageGenRunStatus.Running, (await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync()).Status);
        Assert.Empty(await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 20));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task CancellationWatcherPropagatesPersistedRequestToUpstreamToken()
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Running, failed: 0);
        run.CancelRequested = false;
        await fixture.Db.ImageGenRuns.InsertOneAsync(run);

        using var upstreamCancellation = new CancellationTokenSource();
        var watch = fixture.Worker.WatchRunCancellationAsync(
            run.Id,
            upstreamCancellation,
            CancellationToken.None,
            TimeSpan.FromMilliseconds(10));

        await fixture.Db.ImageGenRuns.UpdateOneAsync(
            x => x.Id == run.Id,
            Builders<ImageGenRun>.Update.Set(x => x.CancelRequested, true));

        await watch.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(upstreamCancellation.IsCancellationRequested);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task RejectedItemPersistsSameReasonToRunAndRunDoneEvent()
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Running, failed: 1);
        await fixture.Db.ImageGenRuns.InsertOneAsync(run);
        await fixture.Db.ImageGenRunItems.InsertOneAsync(new ImageGenRunItem
        {
            Id = $"{run.Id}:0:0",
            RunId = run.Id,
            OwnerAdminId = run.OwnerAdminId,
            Status = ImageGenRunItemStatus.Error,
            ErrorCode = ErrorCodes.IMAGE_GEN_REQUEST_REJECTED,
            ErrorMessage = "模型没有根据这次描述和参考图生成图片，请调整需求，或更换你有权使用的参考图后重试。",
        });

        await fixture.Worker.PersistTerminalStateAsync(run, run, ImageGenRunStatus.Failed, CancellationToken.None);

        var persisted = await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.Equal(ImageGenRunStatus.Failed, persisted.Status);
        Assert.Equal(ErrorCodes.IMAGE_GEN_REQUEST_REJECTED, persisted.ErrorCode);
        Assert.Contains("调整需求", persisted.ErrorMessage);
        Assert.DoesNotContain("IMAGE_RECITATION", persisted.ErrorMessage, StringComparison.OrdinalIgnoreCase);

        var events = await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 10);
        var runDone = Assert.Single(events);
        using var payload = JsonDocument.Parse(runDone.PayloadJson);
        Assert.Equal("runDone", payload.RootElement.GetProperty("type").GetString());
        Assert.Equal("Failed", payload.RootElement.GetProperty("status").GetString());
        Assert.Equal(ErrorCodes.IMAGE_GEN_REQUEST_REJECTED, payload.RootElement.GetProperty("errorCode").GetString());
        Assert.Contains("调整需求", payload.RootElement.GetProperty("errorMessage").GetString());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(ImageGenRunStatus.Completed)]
    [InlineData(ImageGenRunStatus.Cancelled)]
    public async Task NonFailedTerminalStateClearsStaleReasonFromRunAndEvent(ImageGenRunStatus status)
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var run = NewRun(ImageGenRunStatus.Running, failed: 0);
        run.ErrorCode = ErrorCodes.IMAGE_GEN_REQUEST_REJECTED;
        run.ErrorMessage = "旧错误";
        await fixture.Db.ImageGenRuns.InsertOneAsync(run);

        await fixture.Worker.PersistTerminalStateAsync(run, run, status, CancellationToken.None);

        var persisted = await fixture.Db.ImageGenRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.Equal(status, persisted.Status);
        Assert.Null(persisted.ErrorCode);
        Assert.Null(persisted.ErrorMessage);

        var events = await fixture.RunStore.GetEventsAsync(RunKinds.ImageGen, run.Id, 0, 10);
        using var payload = JsonDocument.Parse(Assert.Single(events).PayloadJson);
        Assert.Equal(JsonValueKind.Null, payload.RootElement.GetProperty("errorCode").ValueKind);
        Assert.Equal(JsonValueKind.Null, payload.RootElement.GetProperty("errorMessage").ValueKind);
    }

    private const string Branch = "test-project::test-branch";
    private const string Scope = Branch + "::revision::test-commit";
    private static readonly string ReadToken = Guid.NewGuid().ToString("N");

    [Fact]
    public void DeliveryReaderRequiresPreviewRevisionAndOwnToken()
    {
        Assert.Null(ImageDeliveryMonitor.Create(null, null, ReadToken));
        Assert.Null(ImageDeliveryMonitor.Create(Branch, null, ReadToken));
        Assert.Null(ImageDeliveryMonitor.Create(Branch, "elsewhere::revision::other", ReadToken));
        Assert.Null(ImageDeliveryMonitor.Create(Branch, Scope, "short"));
        var reader = Assert.IsType<ImageDeliveryMonitor>(ImageDeliveryMonitor.Create(Branch, Scope, ReadToken));
        Assert.False(reader.Authorized(""));
        Assert.False(reader.Authorized("Bearer " + Guid.NewGuid().ToString("N")));
        Assert.True(reader.Authorized("Bearer " + ReadToken));
    }

    [Fact]
    public void TemporaryDeliveryAccessExpiresWithoutReloadAndCannotBeRenewedByRestart()
    {
        const string until = "1800000000000";
        var end = DateTimeOffset.FromUnixTimeMilliseconds(1800000000000);
        var reader = ImageDeliveryMonitor.Create(Branch, Scope, ReadToken, until)!;
        Assert.True(reader.Authorized("Bearer " + ReadToken, end.AddMilliseconds(-1)));
        Assert.False(reader.Authorized("Bearer " + ReadToken, end));
        var restarted = ImageDeliveryMonitor.Create(Branch, Scope, ReadToken, until)!;
        Assert.False(restarted.Authorized("Bearer " + ReadToken, end.AddMinutes(1)));
        foreach (var bad in new[] { "", " ", "-1", "0", "1800000.00", "abc", "999999999999999999" })
            Assert.Null(ImageDeliveryMonitor.Create(Branch, Scope, ReadToken, bad));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DeliveryWindowReadsOnlyCommittedScopedRunsAndKeepsPrivateFieldsOut()
    {
        await using var fixture = await MongoFixture.CreateAsync();
        var monitor = ImageDeliveryMonitor.Create(Branch, Scope, ReadToken)!;
        var visual = AppCallerRegistry.VisualAgent.Image.Text2Img;
        var illustration = AppCallerRegistry.LiteraryAgent.Illustration.Text2Img;
        async Task<ImageGenRun> Finish(string caller, string? error, string? scope)
        {
            var run = NewRun(ImageGenRunStatus.Running, error == null ? 0 : 1);
            run.DeploymentSlug = scope;
            run.AppCallerCode = caller;
            await fixture.Db.ImageGenRuns.InsertOneAsync(run);
            if (error != null)
                await fixture.Db.ImageGenRunItems.InsertOneAsync(new ImageGenRunItem
                {
                    Id = $"{run.Id}:0:0", RunId = run.Id, OwnerAdminId = run.OwnerAdminId,
                    Status = ImageGenRunItemStatus.Error, ErrorCode = error, ErrorMessage = "private-detail"
                });
            var status = error == null ? ImageGenRunStatus.Completed : ImageGenRunStatus.Failed;
            Assert.True(await fixture.Worker.PersistTerminalStateAsync(run, run, status, default));
            return run;
        }

        var failure = await Finish(visual, GatewayBillingFailure.InsufficientBalance, Scope);
        await Finish(visual, null, Scope);
        await Finish(illustration, ErrorCodes.RATE_LIMITED, Scope);
        await Finish(visual, ErrorCodes.IMAGE_GEN_TIMEOUT, null);
        await Finish(visual, ErrorCodes.IMAGE_GEN_TIMEOUT, Scope + "-other");
        await Finish("other-business", null, Scope);
        foreach (var status in new[] { ImageGenRunStatus.Running, ImageGenRunStatus.Cancelled, ImageGenRunStatus.Completed })
        {
            var run = NewRun(status, 0);
            run.DeploymentSlug = Scope;
            run.AppCallerCode = visual;
            run.EndedAt = status == ImageGenRunStatus.Completed ? DateTime.UtcNow.AddMinutes(-7) : DateTime.UtcNow;
            await fixture.Db.ImageGenRuns.InsertOneAsync(run);
        }
        var now = DateTimeOffset.UtcNow.AddSeconds(3);
        async Task<string> Read() => JsonSerializer.Serialize(await monitor.ReadAsync(fixture.Db.ImageGenRuns, now, default));
        var snapshot = await Read();
        Assert.Equal(snapshot, await Read());
        foreach (var secret in new[] { ReadToken, failure.Id, failure.OwnerAdminId, "private-detail", Branch })
            Assert.DoesNotContain(secret, snapshot);
        using var doc = JsonDocument.Parse(snapshot);
        var checks = doc.RootElement.GetProperty("checks");
        JsonElement Results(string id) => checks.GetProperty(id)[0].GetProperty("finalWindow").GetProperty("results");
        var results = Results("visual-image.text2img");
        Assert.Equal(2, results.GetArrayLength());
        var failed = results.EnumerateArray().Single(r => r.GetProperty("outcome").GetString() == "failed");
        var done = results.EnumerateArray().Single(r => r.GetProperty("outcome").GetString() == "delivered");
        Assert.Equal("billing", failed.GetProperty("block").GetString());
        Assert.Equal("business", done.GetProperty("route").GetString());
        Assert.Equal(done.GetProperty("userKey").GetString(), failed.GetProperty("userKey").GetString());
        Assert.NotEqual(done.GetProperty("id").GetString(), failed.GetProperty("id").GetString());
        var other = Assert.Single(Results("literary-image.text2img").EnumerateArray());
        Assert.False(other.TryGetProperty("block", out _));
        Assert.Equal("request_limit", other.GetProperty("reason").GetString());
    }

    [Fact]
    public void IncompleteOrOverloadedWindowsCannotClaimSuccessfulDelivery()
    {
        var reader = ImageDeliveryMonitor.Create(Branch, Scope, ReadToken)!;
        var row = new ImageDeliveryMonitor.Terminal("r", "u", AppCallerRegistry.VisualAgent.Image.Text2Img,
            DateTime.UtcNow, ImageGenRunStatus.Completed, null, 2, 1, 0);
        var end = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Assert.Null(reader.Describe([row], end));
        Assert.Null(reader.Describe(Enumerable.Repeat(row with { Done = 2 }, 2001).ToList(), end));
    }

    private static ImageGenRun NewRun(ImageGenRunStatus status, int failed) => new()
    {
        Id = Guid.NewGuid().ToString("N"),
        OwnerAdminId = "terminal-persistence-test",
        Status = status,
        Total = 1,
        Done = failed == 0 ? 1 : 0,
        Failed = failed,
        AppKey = "literary-agent",
    };

    private sealed class MongoFixture : IAsyncDisposable
    {
        private readonly MongoClient _client;
        private readonly ServiceProvider _services;
        private readonly string _databaseName;
        private readonly string _connectionString;

        private MongoFixture(MongoClient client, string connectionString, string databaseName)
        {
            _client = client;
            _databaseName = databaseName;
            _connectionString = connectionString;
            Db = new MongoDbContext(connectionString, databaseName);
            RunStore = new InMemoryRunEventStore();
            _services = new ServiceCollection().BuildServiceProvider();
            Worker = new ImageGenRunWorker(
                Db,
                _services.GetRequiredService<IServiceScopeFactory>(),
                RunStore,
                NullLogger<ImageGenRunWorker>.Instance,
                new LLMRequestContextAccessor(),
                new ConfigurationBuilder().Build());
        }

        internal MongoDbContext Db { get; }
        internal InMemoryRunEventStore RunStore { get; }
        internal ImageGenRunWorker Worker { get; }

        internal async Task<(TaskExecutionCoordinator Coordinator, TaskExecutionLease Lease)> SaveAuthorizedRunAsync(ImageGenRun run)
        {
            var coordinator = new TaskExecutionCoordinator(new LlmGatewayDataContext(_connectionString, _databaseName));
            var key = Guid.NewGuid().ToString("N");
            var permit = new GatewayTaskPermitRecord
            {
                Id = TaskExecutionCoordinator.BusinessId(GatewayTenantDefaults.InternalTenantId, run.OwnerAdminId, "image-cancel-fixture", key),
                TenantId = GatewayTenantDefaults.InternalTenantId, ActorUserId = run.OwnerAdminId, SubjectUserIds = [run.OwnerAdminId],
                ExecutionContractVersion = TaskExecutionCoordinator.ContractVersion,
                BusinessKeyHash = TaskExecutionCoordinator.Fingerprint(key), RequestFingerprint = TaskExecutionCoordinator.Fingerprint("synthetic-image"),
                TriggerCredentialId = "synthetic-session", Origin = TaskExecutionOrigins.Interactive,
                SourceDeployment = "synthetic-deployment", SourceTask = "image-cancel-fixture",
                AllowedAppCallerCodes = [AppCallerRegistry.VisualAgent.Image.Text2Img], MaxRuns = 2, MaxCalls = 4,
                ExpiresAt = DateTime.UtcNow.AddHours(1),
            };
            await coordinator.RegisterAsync(permit, false, default);
            run.TaskPermitId = permit.Id;
            await Db.ImageGenRuns.InsertOneAsync(run);
            return (coordinator, await coordinator.AcquireAsync(permit.Id, run.Id, default));
        }

        internal static async Task<MongoFixture> CreateAsync()
        {
            var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                                   ?? "mongodb://127.0.0.1:27017";
            var settings = MongoClientSettings.FromConnectionString(connectionString);
            settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
            var client = new MongoClient(settings);
            await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));
            return new MongoFixture(client, connectionString, $"image_run_terminal_{Guid.NewGuid():N}");
        }

        public async ValueTask DisposeAsync()
        {
            await _client.DropDatabaseAsync(_databaseName);
            await _services.DisposeAsync();
        }
    }
}
