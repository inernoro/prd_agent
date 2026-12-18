using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests;

public sealed class DesignArtifactWorkspaceBrokerSecurityTests
{
    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task LocalDelivery_OnlyRecoversExactCompletedPackageAfterStorageRecreation()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        const string id = "run-delivery";
        var workspace = await fixture.PrepareAsync(id, delivery: true);
        var original = BuildResult(id, workspace.BaseRevision, "当天十六点前关闭", withCourse: true);
        await fixture.Broker.CommitResultAsync(id, workspace.TransferToken, original, default);
        var saved = await fixture.Db.DesignArtifactRuns.Find(x => x.Id == id).SingleAsync();
        fixture.Storage.MissingKey = saved.WorkspaceResultAssetKey;
        await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Broker.ReadDeliveryResultAsync(saved));
        saved.Status = RunStatuses.Done;
        var result = await fixture.Broker.ReadDeliveryResultAsync(saved);
        Assert.Contains("当天十六点前关闭", result.IndexHtml);
        Assert.DoesNotContain(Convert.ToBase64String(original), JsonSerializer.Serialize(saved));
        fixture.Storage.Replacement = [1, 2, 3];
        await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Broker.ReadDeliveryResultAsync(saved));
        fixture.Storage.Replacement = null;
        saved.WorkspaceResultSha256 = new string('0', 64);
        await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Broker.ReadDeliveryResultAsync(saved));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task PrepareCasFailureDoesNotWriteUnownedInputObject()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var now = DateTime.UtcNow;
        var run = new DesignArtifactRun
        {
            Id = "prepare-cas-lost",
            UserId = "user-1",
            Status = RunStatuses.Running,
            LeaseOwnerId = "worker-old",
            LeaseExpiresAt = now.AddSeconds(-1),
            Instruction = "生成页面",
            KnowledgeReferences = [],
        };
        await fixture.Db.DesignArtifactRuns.InsertOneAsync(run);
        var objectsBeforePrepare = fixture.AssetObjectCount;

        await Assert.ThrowsAsync<DesignArtifactRunLeaseLostException>(() =>
            fixture.Broker.PrepareAsync(run, null, CancellationToken.None));

        Assert.Equal(objectsBeforePrepare, fixture.AssetObjectCount);
        var persisted = await fixture.Db.DesignArtifactRuns.Find(item => item.Id == run.Id).SingleAsync();
        Assert.Null(persisted.WorkspaceInputAssetKey);
        Assert.Null(persisted.WorkspaceInputSha256);
    }

    [Theory]
    [InlineData("assets/a?download=1")]
    [InlineData("assets/a#fragment")]
    [InlineData("assets/%2e%2e/index.html")]
    [InlineData("assets/NUL.txt")]
    [InlineData("assets/a.")]
    [InlineData("other.html")]
    [Trait("Category", TestCategories.Integration)]
    public async Task BrokerRejectsEveryLifecycleUnsafePublicPath(string path)
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = $"unsafe-path-{Guid.NewGuid():N}";
        var workspace = await fixture.PrepareAsync(runId);
        var package = BuildResultWithAssetPath(runId, workspace.BaseRevision, path);

        await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            package,
            CancellationToken.None));

        var persisted = await fixture.Db.DesignArtifactRuns.Find(item => item.Id == runId).SingleAsync();
        Assert.Null(persisted.WorkspaceResultAssetKey);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task RuntimeTicketCannotReadOrCommitAnotherRun()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var first = await fixture.PrepareAsync("run-ticket-a");
        var second = await fixture.PrepareAsync("run-ticket-b");
        var result = BuildResult("run-ticket-b", second.BaseRevision, "合法结果");

        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.ReadInputPackageAsync("run-ticket-b", first.TransferToken, CancellationToken.None));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.CommitResultAsync("run-ticket-b", first.TransferToken, result, CancellationToken.None));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task ResultCommitAcceptsExactReplayAndRejectsChangedReplay()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var workspace = await fixture.PrepareAsync("run-replay");
        var original = BuildResult("run-replay", workspace.BaseRevision, "第一份结果");
        var changed = BuildResult("run-replay", workspace.BaseRevision, "被替换的结果");
        var objectsBeforeCommit = fixture.AssetObjectCount;

        var first = await fixture.Broker.CommitResultAsync(
            "run-replay",
            workspace.TransferToken,
            original,
            CancellationToken.None);
        var replay = await fixture.Broker.CommitResultAsync(
            "run-replay",
            workspace.TransferToken,
            original,
            CancellationToken.None);
        var rejected = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fixture.Broker.CommitResultAsync(
                "run-replay",
                workspace.TransferToken,
                changed,
                CancellationToken.None));

        Assert.False(first.Idempotent);
        Assert.True(replay.Idempotent);
        Assert.Equal(first.ResultSha256, replay.ResultSha256);
        Assert.Contains("已经提交过不同结果", rejected.Message, StringComparison.Ordinal);
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);
        var persisted = await fixture.Db.DesignArtifactRuns
            .Find(run => run.Id == "run-replay")
            .FirstAsync();
        Assert.Equal(first.ResultSha256, persisted.WorkspaceResultSha256);
        Assert.Matches("^[a-f0-9]{64}$", persisted.WorkspaceManifestSha256 ?? string.Empty);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task ConcurrentDifferentResultLosesReservationBeforeObjectWrite()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var workspace = await fixture.PrepareAsync("run-concurrent-result");
        var firstPackage = BuildResult("run-concurrent-result", workspace.BaseRevision, "获胜结果");
        var competingPackage = BuildResult("run-concurrent-result", workspace.BaseRevision, "竞争结果");
        var objectsBeforeCommit = fixture.AssetObjectCount;
        fixture.Storage.BlockNextSave();

        var winningCommit = fixture.Broker.CommitResultAsync(
            "run-concurrent-result",
            workspace.TransferToken,
            firstPackage,
            CancellationToken.None);
        await fixture.Storage.WaitUntilBlockedAsync();

        var rejected = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fixture.Broker.CommitResultAsync(
                "run-concurrent-result",
                workspace.TransferToken,
                competingPackage,
                CancellationToken.None));
        Assert.Contains("已经提交过不同结果", rejected.Message, StringComparison.Ordinal);
        Assert.Equal(1, fixture.Storage.BlockedSaveAttempts);

        fixture.Storage.ReleaseBlockedSave();
        var committed = await winningCommit;

        Assert.False(committed.Idempotent);
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);
        var persisted = await fixture.Db.DesignArtifactRuns
            .Find(run => run.Id == "run-concurrent-result")
            .FirstAsync();
        Assert.Equal(committed.ResultSha256, persisted.WorkspaceResultSha256);
        Assert.NotNull(persisted.WorkspaceResultAssetKey);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    [Trait("Category", TestCategories.Integration)]
    public async Task ResultWrittenWhileRunBecomesInactiveIsDeletedAndReservationReleased(bool terminal)
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = terminal ? "run-terminal-during-save" : "run-lease-expired-during-save";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "不应接纳的晚到结果");
        var objectsBeforeCommit = fixture.AssetObjectCount;
        fixture.Storage.BlockNextSave();

        var committing = fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            result,
            CancellationToken.None);
        await fixture.Storage.WaitUntilBlockedAsync();
        var revoke = terminal
            ? Builders<DesignArtifactRun>.Update
                .Set(run => run.Status, RunStatuses.Error)
                .Set(run => run.LeaseExpiresAt, null)
            : Builders<DesignArtifactRun>.Update
                .Set(run => run.LeaseExpiresAt, DateTime.UtcNow.AddSeconds(-1));
        await fixture.Db.DesignArtifactRuns.UpdateOneAsync(run => run.Id == runId, revoke);

        fixture.Storage.ReleaseBlockedSave();
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => committing);

        Assert.Equal(objectsBeforeCommit, fixture.AssetObjectCount);
        Assert.Single(fixture.Storage.DeletedKeys);
        var persisted = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(persisted.WorkspaceResultAssetKey);
        Assert.Null(persisted.WorkspaceResultSha256);
        Assert.Null(persisted.WorkspaceManifestSha256);
        Assert.Null(persisted.WorkspacePendingResultAssetKey);
        Assert.Null(persisted.WorkspacePendingResultAttemptId);
        Assert.Null(persisted.WorkspacePendingResultWriteState);
        Assert.Null(persisted.WorkspaceRejectedResultAssetKey);
        Assert.Null(persisted.WorkspaceRejectedResultCleanupAttemptedAt);
        Assert.Null(persisted.WorkspaceRejectedResultCleanupError);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task FailedLateResultDeletionIsRecoveredFromPersistedRunState()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = "run-late-result-cleanup-recovery";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "需要恢复器回收的晚到结果");
        var objectsBeforeCommit = fixture.AssetObjectCount;
        fixture.Storage.BlockNextSave();
        fixture.Storage.FailNextDeletes(1);

        var committing = fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            result,
            CancellationToken.None);
        await fixture.Storage.WaitUntilBlockedAsync();
        await fixture.Db.DesignArtifactRuns.UpdateOneAsync(
            run => run.Id == runId,
            Builders<DesignArtifactRun>.Update
                .Set(run => run.Status, RunStatuses.Error)
                .Set(run => run.LeaseExpiresAt, null));

        fixture.Storage.ReleaseBlockedSave();
        await Assert.ThrowsAsync<IOException>(() => committing);

        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);
        var pending = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(pending.WorkspaceResultAssetKey);
        Assert.NotNull(pending.WorkspaceResultSha256);
        Assert.Matches("^[a-f0-9]{64}$", pending.WorkspaceManifestSha256 ?? string.Empty);
        Assert.NotNull(pending.WorkspacePendingResultAssetKey);
        Assert.NotNull(pending.WorkspacePendingResultAttemptId);
        Assert.Equal(DesignWorkspaceResultWriteStates.Stored, pending.WorkspacePendingResultWriteState);
        Assert.Null(pending.WorkspaceRejectedResultAssetKey);
        Assert.NotNull(pending.WorkspaceRejectedResultCleanupAttemptedAt);
        Assert.Contains("模拟对象删除失败", pending.WorkspaceRejectedResultCleanupError ?? string.Empty, StringComparison.Ordinal);

        var recovered = await HostedSiteEditRunWorker.RecoverRejectedWorkspaceResultsAsync(
            fixture.Db,
            fixture.Storage,
            DateTime.UtcNow,
            CancellationToken.None);

        Assert.Equal(1, recovered);
        Assert.Equal(objectsBeforeCommit, fixture.AssetObjectCount);
        var cleaned = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(cleaned.WorkspaceResultAssetKey);
        Assert.Null(cleaned.WorkspaceResultSha256);
        Assert.Null(cleaned.WorkspaceManifestSha256);
        Assert.Null(cleaned.WorkspacePendingResultAssetKey);
        Assert.Null(cleaned.WorkspacePendingResultAttemptId);
        Assert.Null(cleaned.WorkspacePendingResultWriteState);
        Assert.Null(cleaned.WorkspaceRejectedResultAssetKey);
        Assert.Null(cleaned.WorkspaceRejectedResultCleanupAttemptedAt);
        Assert.Null(cleaned.WorkspaceRejectedResultCleanupError);
        Assert.Equal(2, fixture.Storage.DeletedKeys.Count);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task ProcessExitAfterInnerSaveIsRecoveredFromPrePersistedExactKey()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = "run-crash-after-inner-save";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "对象已保存但终态尚未提交");
        var objectsBeforeCommit = fixture.AssetObjectCount;
        fixture.Storage.BlockAfterNextInnerSave();

        var abandonedCommit = fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            result,
            CancellationToken.None);
        await fixture.Storage.WaitUntilInnerSaveCompletedAsync();

        var pending = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Equal(DesignWorkspaceResultWriteStates.Writing, pending.WorkspacePendingResultWriteState);
        Assert.Equal(DesignArtifactWorkspaceBroker.CurrentProcessEpoch, pending.WorkspacePendingResultProcessEpoch);
        Assert.False(string.IsNullOrWhiteSpace(pending.WorkspacePendingResultAssetKey));
        Assert.False(string.IsNullOrWhiteSpace(pending.WorkspacePendingResultAttemptId));
        Assert.True(await fixture.Storage.ExistsAsync(pending.WorkspacePendingResultAssetKey!, CancellationToken.None));
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);

        var prematureRecovery = await HostedSiteEditRunWorker.RecoverRejectedWorkspaceResultsAsync(
            fixture.Db,
            fixture.Storage,
            DateTime.UtcNow.AddMinutes(2),
            CancellationToken.None);
        Assert.Equal(0, prematureRecovery);
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);

        await fixture.Db.DesignArtifactRuns.UpdateOneAsync(
            run => run.Id == runId,
            Builders<DesignArtifactRun>.Update.Set(run => run.LeaseExpiresAt, DateTime.UtcNow.AddSeconds(-1)));
        var sameProcessRecovery = await HostedSiteEditRunWorker.RecoverRejectedWorkspaceResultsAsync(
            fixture.Db,
            fixture.Storage,
            DateTime.UtcNow.AddDays(1),
            CancellationToken.None);
        Assert.Equal(0, sameProcessRecovery);
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);

        var recovered = await HostedSiteEditRunWorker.RecoverRejectedWorkspaceResultsAsync(
            fixture.Db,
            fixture.Storage,
            DateTime.UtcNow.AddDays(1),
            CancellationToken.None,
            processEpoch: "simulated-new-process-epoch");

        Assert.Equal(1, recovered);
        Assert.Equal(objectsBeforeCommit, fixture.AssetObjectCount);
        var cleaned = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(cleaned.WorkspaceResultAssetKey);
        Assert.Null(cleaned.WorkspaceResultSha256);
        Assert.Null(cleaned.WorkspaceManifestSha256);
        Assert.Null(cleaned.WorkspacePendingResultAssetKey);
        Assert.Null(cleaned.WorkspacePendingResultAttemptId);
        Assert.Null(cleaned.WorkspacePendingResultProcessEpoch);

        fixture.Storage.ReleaseAfterInnerSave();
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => abandonedCommit);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task StaleRecoverySnapshotCannotDeleteResultAdoptedByWinningCommit()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = "run-stale-recovery-vs-winner";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "最终获胜对象");
        fixture.Storage.BlockAfterNextInnerSave();

        var winningCommit = fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            result,
            CancellationToken.None);
        await fixture.Storage.WaitUntilInnerSaveCompletedAsync();
        var stalePending = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();

        fixture.Storage.ReleaseAfterInnerSave();
        var committed = await winningCommit;
        var objectsAfterCommit = fixture.AssetObjectCount;

        var recovered = await DesignArtifactWorkspaceBroker.RecoverPendingWorkspaceResultAsync(
            fixture.Db,
            fixture.Storage,
            stalePending,
            DateTime.UtcNow.AddMinutes(1),
            CancellationToken.None);

        Assert.False(recovered);
        Assert.Equal(objectsAfterCommit, fixture.AssetObjectCount);
        Assert.Empty(fixture.Storage.DeletedKeys);
        var winner = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Equal(committed.ResultSha256, winner.WorkspaceResultSha256);
        Assert.False(string.IsNullOrWhiteSpace(winner.WorkspaceResultAssetKey));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task SaveFailureAfterObjectWriteKeepsExactRecoverableIntentUntilDeleteSucceeds()
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = "run-save-failed-after-write";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "保存后报告失败");
        var objectsBeforeCommit = fixture.AssetObjectCount;
        fixture.Storage.ThrowAfterNextInnerSave();
        fixture.Storage.FailNextDeletes(1);

        var error = await Assert.ThrowsAsync<IOException>(() => fixture.Broker.CommitResultAsync(
            runId,
            workspace.TransferToken,
            result,
            CancellationToken.None));
        Assert.Contains("模拟保存响应丢失", error.Message, StringComparison.Ordinal);

        var pending = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Equal(DesignWorkspaceResultWriteStates.SaveFailed, pending.WorkspacePendingResultWriteState);
        Assert.False(string.IsNullOrWhiteSpace(pending.WorkspacePendingResultAssetKey));
        Assert.False(string.IsNullOrWhiteSpace(pending.WorkspacePendingResultAttemptId));
        Assert.Equal(objectsBeforeCommit + 1, fixture.AssetObjectCount);
        Assert.NotNull(pending.WorkspaceRejectedResultCleanupAttemptedAt);

        var recovered = await HostedSiteEditRunWorker.RecoverRejectedWorkspaceResultsAsync(
            fixture.Db,
            fixture.Storage,
            DateTime.UtcNow,
            CancellationToken.None);

        Assert.Equal(1, recovered);
        Assert.Equal(objectsBeforeCommit, fixture.AssetObjectCount);
        var cleaned = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(cleaned.WorkspaceResultSha256);
        Assert.Null(cleaned.WorkspaceManifestSha256);
        Assert.Null(cleaned.WorkspacePendingResultAssetKey);
        Assert.Null(cleaned.WorkspacePendingResultAttemptId);
        Assert.Null(cleaned.WorkspacePendingResultWriteState);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    [Trait("Category", TestCategories.Integration)]
    public async Task ExactReplayCannotBypassRevocationAfterResultWasCommitted(bool terminal)
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var runId = terminal ? "run-replay-terminal" : "run-replay-expired-lease";
        var workspace = await fixture.PrepareAsync(runId);
        var result = BuildResult(runId, workspace.BaseRevision, "已提交结果");
        await fixture.Broker.CommitResultAsync(runId, workspace.TransferToken, result, CancellationToken.None);
        var objectsAfterCommit = fixture.AssetObjectCount;
        var revoke = terminal
            ? Builders<DesignArtifactRun>.Update
                .Set(run => run.Status, RunStatuses.Error)
                .Set(run => run.LeaseExpiresAt, null)
            : Builders<DesignArtifactRun>.Update
                .Set(run => run.LeaseExpiresAt, DateTime.UtcNow.AddSeconds(-1));
        await fixture.Db.DesignArtifactRuns.UpdateOneAsync(run => run.Id == runId, revoke);

        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.CommitResultAsync(runId, workspace.TransferToken, result, CancellationToken.None));

        Assert.Equal(objectsAfterCommit, fixture.AssetObjectCount);
        var persisted = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.NotNull(persisted.WorkspaceResultAssetKey);
        Assert.NotNull(persisted.WorkspaceResultSha256);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    [Trait("Category", TestCategories.Integration)]
    public async Task RevokedOrExpiredRunCannotReadInputOrCommitLateResult(bool terminal)
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        var workspace = await fixture.PrepareAsync(terminal ? "run-terminal" : "run-expired-lease");
        var runId = terminal ? "run-terminal" : "run-expired-lease";
        var update = terminal
            ? Builders<DesignArtifactRun>.Update
                .Set(run => run.Status, RunStatuses.Error)
                .Set(run => run.LeaseExpiresAt, null)
            : Builders<DesignArtifactRun>.Update
                .Set(run => run.LeaseExpiresAt, DateTime.UtcNow.AddSeconds(-1));
        await fixture.Db.DesignArtifactRuns.UpdateOneAsync(run => run.Id == runId, update);
        var result = BuildResult(runId, workspace.BaseRevision, "过期结果");

        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.ReadInputPackageAsync(runId, workspace.TransferToken, CancellationToken.None));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.CommitResultAsync(runId, workspace.TransferToken, result, CancellationToken.None));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.ValidateModelTicketAsync(runId, workspace.ModelToken, CancellationToken.None));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            fixture.Broker.ReserveModelCallAsync(runId, workspace.ModelToken, CancellationToken.None));
        var persisted = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Null(persisted.WorkspaceResultAssetKey);
        Assert.Null(persisted.WorkspaceResultSha256);
        Assert.Null(persisted.WorkspaceRejectedResultAssetKey);
        Assert.Equal(0, persisted.RuntimeModelCallCount);
    }

    [Theory]
    [InlineData(36)]
    [InlineData(72)]
    [InlineData(96)]
    [Trait("Category", TestCategories.Integration)]
    public async Task LegacyCallLimitDoesNotBlockAtomicAuditCounting(int legacyLimit)
    {
        await using var fixture = await BrokerFixture.CreateAsync();
        const string runId = "run-model-audit-count";
        var workspace = await fixture.PrepareAsync(runId);
        // 真实旧文档仍可能留有已取消的上限；不迁移业务数据，也不能让它继续拦截请求。
        var raw = fixture.Db.DesignArtifactRuns.Database.GetCollection<BsonDocument>(fixture.Db.DesignArtifactRuns.CollectionNamespace.CollectionName);
        await raw.UpdateOneAsync(
            Builders<BsonDocument>.Filter.Eq("_id", runId),
            Builders<BsonDocument>.Update
                .Set("RuntimeModelCallLimit", legacyLimit)
                .Set("RuntimeModelCallCount", 120));
        var reservations = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ =>
            fixture.Broker.ReserveModelCallAsync(runId, workspace.ModelToken, CancellationToken.None)));

        Assert.Equal(Enumerable.Range(121, 8), reservations.Select(run => run.RuntimeModelCallCount).OrderBy(count => count));
        var persisted = await fixture.Db.DesignArtifactRuns.Find(run => run.Id == runId).FirstAsync();
        Assert.Equal(128, persisted.RuntimeModelCallCount);
    }

    private static byte[] BuildResult(string runId, string baseRevision, string body, bool withCourse = false)
    {
        var html = Encoding.UTF8.GetBytes($"<!doctype html><html><body>{body}</body></html>");
        var htmlFile = new DesignWorkspaceFile(
            "index.html",
            Convert.ToBase64String(html),
            Hash(html),
            html.LongLength,
            "text/html");
        var files = new List<DesignWorkspaceFile> { htmlFile };
        if (withCourse)
        {
            var json = """{"chapters":[{"title":"时限","narration":"当天关闭","steps":["按时关闭"],"basis":["原文"],"practice":{"question":"几时？","answer":"当天十六点前"}}],"openQuestions":[],"appliedCorrections":[]}""";
            files.Add(DesignArtifactWorkspaceContract.ToFile(InformationDeliveryTemplates.CoursePath, "application/json", Encoding.UTF8.GetBytes(json)));
        }
        var manifestFiles = files.Select(file => new DesignArtifactManifestFile(file.Path, file.Sha256, file.Size, file.MediaType)).ToArray();
        var manifestValue = new DesignArtifactManifest(
            DesignArtifactWorkspaceBroker.ManifestSchemaVersion,
            DesignArtifactWorkspaceContract.ComputePublicArtifactRevision(manifestFiles),
            "index.html",
            manifestFiles);
        var manifest = JsonSerializer.SerializeToUtf8Bytes(
            manifestValue,
            DesignArtifactWorkspaceContract.JsonOptions);
        var manifestFile = new DesignWorkspaceFile(
            "manifest.json",
            Convert.ToBase64String(manifest),
            Hash(manifest),
            manifest.LongLength,
            "application/json");
        return JsonSerializer.SerializeToUtf8Bytes(
            new DesignWorkspacePackage(
                DesignArtifactWorkspaceBroker.SchemaVersion,
                runId,
                baseRevision,
                [.. files, manifestFile]),
            DesignArtifactWorkspaceContract.JsonOptions);
    }

    private static byte[] BuildResultWithAssetPath(string runId, string baseRevision, string assetPath)
    {
        var html = Encoding.UTF8.GetBytes("<!doctype html><html><body>path-check</body></html>");
        var asset = Encoding.UTF8.GetBytes("body{}");
        var htmlFile = new DesignWorkspaceFile(
            "index.html",
            Convert.ToBase64String(html),
            Hash(html),
            html.LongLength,
            "text/html");
        var assetFile = new DesignWorkspaceFile(
            assetPath,
            Convert.ToBase64String(asset),
            Hash(asset),
            asset.LongLength,
            "text/css");
        var manifestFiles = new[]
        {
            new DesignArtifactManifestFile(htmlFile.Path, htmlFile.Sha256, htmlFile.Size, htmlFile.MediaType),
            new DesignArtifactManifestFile(assetFile.Path, assetFile.Sha256, assetFile.Size, assetFile.MediaType),
        };
        var manifest = JsonSerializer.SerializeToUtf8Bytes(
            new DesignArtifactManifest(
                DesignArtifactWorkspaceBroker.ManifestSchemaVersion,
                DesignArtifactWorkspaceContract.ComputePublicArtifactRevision(manifestFiles),
                "index.html",
                manifestFiles),
            DesignArtifactWorkspaceContract.JsonOptions);
        var manifestFile = new DesignWorkspaceFile(
            "manifest.json",
            Convert.ToBase64String(manifest),
            Hash(manifest),
            manifest.LongLength,
            "application/json");
        return JsonSerializer.SerializeToUtf8Bytes(
            new DesignWorkspacePackage(
                DesignArtifactWorkspaceBroker.SchemaVersion,
                runId,
                baseRevision,
                [htmlFile, assetFile, manifestFile]),
            DesignArtifactWorkspaceContract.JsonOptions);
    }

    private static string Hash(byte[] content) =>
        Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();

    private sealed class BrokerFixture : IAsyncDisposable
    {
        private readonly MongoClient _client;
        private readonly string _databaseName;
        private readonly string _assetRoot;
        private readonly string _keyRoot;

        private BrokerFixture(
            MongoClient client,
            string connectionString,
            string databaseName,
            string assetRoot,
            string keyRoot)
        {
            _client = client;
            _databaseName = databaseName;
            _assetRoot = assetRoot;
            _keyRoot = keyRoot;
            Db = new MongoDbContext(connectionString, databaseName);
            Storage = new BlockingAssetStorage(new LocalAssetStorage(assetRoot));
            var grants = new Mock<IDesignArtifactGatewayGrantService>();
            grants.Setup(service => service.IssueAsync(
                    It.IsAny<DesignArtifactRun>(),
                    It.IsAny<DateTime>(),
                    It.IsAny<CancellationToken>()))
                .ReturnsAsync((DesignArtifactRun run, DateTime expiresAt, CancellationToken _) =>
                    new DesignArtifactGatewayGrant(
                        $"grant-{run.Id}",
                        "http://gateway/gw/v1",
                        "runtime-grant-secret",
                        "default-chat-curated",
                        AppCallerRegistry.Admin.WebHosting.GenerateHtml,
                        expiresAt));
            Broker = new DesignArtifactWorkspaceBroker(
                Db,
                Storage,
                DataProtectionProvider.Create(new DirectoryInfo(keyRoot)),
                new ConfigurationBuilder()
                    .AddInMemoryCollection(new Dictionary<string, string?>
                    {
                        ["DesignArtifactRuntime:PublicBaseUrl"] = "https://map.example.test",
                    })
                    .Build(),
                grants.Object);
        }

        internal MongoDbContext Db { get; }
        internal DesignArtifactWorkspaceBroker Broker { get; }
        internal BlockingAssetStorage Storage { get; }
        internal int AssetObjectCount => Directory.GetFiles(_assetRoot, "*", SearchOption.AllDirectories).Length;

        internal static async Task<BrokerFixture> CreateAsync()
        {
            var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                                   ?? "mongodb://127.0.0.1:27017";
            var settings = MongoClientSettings.FromConnectionString(connectionString);
            settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
            var client = new MongoClient(settings);
            await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));
            var databaseName = $"design_workspace_broker_test_{Guid.NewGuid():N}";
            var assetRoot = Path.Combine(Path.GetTempPath(), $"design-workspace-assets-{Guid.NewGuid():N}");
            var keyRoot = Path.Combine(Path.GetTempPath(), $"design-workspace-keys-{Guid.NewGuid():N}");
            Directory.CreateDirectory(assetRoot);
            Directory.CreateDirectory(keyRoot);
            return new BrokerFixture(client, connectionString, databaseName, assetRoot, keyRoot);
        }

        internal async Task<PreparedDesignArtifactWorkspace> PrepareAsync(string runId, bool delivery = false)
        {
            var now = DateTime.UtcNow;
            var run = new DesignArtifactRun
            {
                Id = runId,
                UserId = "user-1",
                Status = RunStatuses.Running,
                LeaseOwnerId = "worker-1",
                LeaseExpiresAt = now.AddMinutes(5),
                DeliveryTemplateId = delivery ? "team-tutorial" : null,
                DeliveryCorrectionsClosedAt = delivery ? now : null,
                Instruction = "生成页面",
                KnowledgeReferences = [],
            };
            await Db.DesignArtifactRuns.InsertOneAsync(run);
            return await Broker.PrepareAsync(run, null, CancellationToken.None);
        }

        public async ValueTask DisposeAsync()
        {
            await _client.DropDatabaseAsync(_databaseName);
            if (Directory.Exists(_assetRoot)) Directory.Delete(_assetRoot, recursive: true);
            if (Directory.Exists(_keyRoot)) Directory.Delete(_keyRoot, recursive: true);
        }
    }

    internal sealed class BlockingAssetStorage(IAssetStorage inner) : IAssetStorage, IAssetStorageRuntimeInfo
    {
        public string ProviderName => "local";
        public string? MissingKey { get; set; }
        public byte[]? Replacement { get; set; }

        private TaskCompletionSource? _saveStarted;
        private TaskCompletionSource? _releaseSave;
        private TaskCompletionSource? _innerSaveCompleted;
        private TaskCompletionSource? _releaseAfterInnerSave;
        private bool _throwAfterInnerSave;
        private int _remainingDeleteFailures;

        internal int BlockedSaveAttempts { get; private set; }
        internal List<string> DeletedKeys { get; } = [];

        internal void BlockNextSave()
        {
            _saveStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _releaseSave = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            BlockedSaveAttempts = 0;
        }

        internal Task WaitUntilBlockedAsync() => _saveStarted?.Task
            ?? throw new InvalidOperationException("尚未启用存储阻塞");

        internal void ReleaseBlockedSave() => _releaseSave?.TrySetResult();

        internal void BlockAfterNextInnerSave()
        {
            _innerSaveCompleted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _releaseAfterInnerSave = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        internal Task WaitUntilInnerSaveCompletedAsync() => _innerSaveCompleted?.Task
            ?? throw new InvalidOperationException("尚未启用内层保存后阻塞");

        internal void ReleaseAfterInnerSave() => _releaseAfterInnerSave?.TrySetResult();

        internal void ThrowAfterNextInnerSave() => _throwAfterInnerSave = true;

        internal void FailNextDeletes(int count) => _remainingDeleteFailures = count;

        public async Task<StoredAsset> SaveAsync(
            byte[] bytes,
            string mime,
            CancellationToken ct,
            string? domain = null,
            string? type = null,
            string? fileName = null,
            string? extensionHint = null)
        {
            if (_saveStarted != null && _releaseSave != null)
            {
                BlockedSaveAttempts++;
                _saveStarted.TrySetResult();
                await _releaseSave.Task.WaitAsync(ct);
            }
            var stored = await inner.SaveAsync(bytes, mime, ct, domain, type, fileName, extensionHint);
            if (_innerSaveCompleted != null && _releaseAfterInnerSave != null)
            {
                _innerSaveCompleted.TrySetResult();
                await _releaseAfterInnerSave.Task.WaitAsync(ct);
                _innerSaveCompleted = null;
                _releaseAfterInnerSave = null;
            }
            if (_throwAfterInnerSave)
            {
                _throwAfterInnerSave = false;
                throw new IOException("模拟保存响应丢失");
            }
            return stored;
        }

        public string? TryBuildContentAddressedKey(
            byte[] bytes,
            string mime,
            string? domain = null,
            string? type = null,
            string? fileName = null,
            string? extensionHint = null) =>
            inner.TryBuildContentAddressedKey(bytes, mime, domain, type, fileName, extensionHint);

        public Task<(byte[] bytes, string mime)?> TryReadByShaAsync(
            string sha256,
            CancellationToken ct,
            string? domain = null,
            string? type = null) => inner.TryReadByShaAsync(sha256, ct, domain, type);

        public Task<AssetReadHandle?> TryOpenReadByShaAsync(
            string sha256,
            CancellationToken ct,
            string? domain = null,
            string? type = null) => inner.TryOpenReadByShaAsync(sha256, ct, domain, type);

        public Task DeleteByShaAsync(
            string sha256,
            CancellationToken ct,
            string? domain = null,
            string? type = null) => inner.DeleteByShaAsync(sha256, ct, domain, type);

        public string? TryBuildUrlBySha(
            string sha256,
            string mime,
            string? domain = null,
            string? type = null) => inner.TryBuildUrlBySha(sha256, mime, domain, type);

        public Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct) =>
            key == MissingKey ? Task.FromResult(Replacement) : inner.TryDownloadBytesAsync(key, ct);

        public Task<bool> ExistsAsync(string key, CancellationToken ct) => inner.ExistsAsync(key, ct);

        public Task UploadToKeyAsync(
            string key,
            byte[] bytes,
            string? contentType,
            CancellationToken ct,
            string? cacheControl = null) => inner.UploadToKeyAsync(key, bytes, contentType, ct, cacheControl);

        public string BuildUrlForKey(string key) => inner.BuildUrlForKey(key);

        public string BuildUrlForLogicalKey(string logicalKey) => inner.BuildUrlForLogicalKey(logicalKey);

        public async Task DeleteByKeyAsync(string key, CancellationToken ct)
        {
            DeletedKeys.Add(key);
            if (Interlocked.Decrement(ref _remainingDeleteFailures) >= 0)
                throw new IOException("模拟对象删除失败");
            await inner.DeleteByKeyAsync(key, ct);
        }

        public string BuildSiteKey(string siteId, string filePath) => inner.BuildSiteKey(siteId, filePath);
    }
}
