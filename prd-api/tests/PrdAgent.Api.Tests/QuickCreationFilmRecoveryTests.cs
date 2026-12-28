using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests;

public sealed class QuickCreationFilmRecoveryTests
{
    [Fact]
    public void ExpiryFollowsTheStoredCheckpointRatherThanTheLastPageView()
    {
        var run = new DesignArtifactRun();
        Assert.Null(QuickCreationFilmCheckpointStorage.ExpiresAt(run));
        var recorded = DateTime.UtcNow.AddHours(-4);
        run.BrowserFilmCheckpoint = new("saved", "sha", recorded, 4, 4, null);
        Assert.Equal(recorded.AddDays(1), QuickCreationFilmCheckpointStorage.ExpiresAt(run));
        run.BrowserFilmCheckpoint = run.BrowserFilmCheckpoint with { CapturedAt = recorded.AddDays(-1) };
        Assert.Null(QuickCreationFilmCheckpointStorage.ExpiresAt(run));
    }

    private static readonly DateTime Now = DateTime.UtcNow;
    private static DesignArtifactRun Committed() => new()
    {
        Id = "original", UserId = "owner", DeploymentSlug = DeploymentScope.Current,
        Runtime = DesignArtifactRuntimes.OpenDesign, Operation = DesignArtifactOperations.Generate,
        Status = RunStatuses.Running, ArtifactType = DesignArtifactTypes.CodeFilm,
        QuickCreation = new() { BrowserFilm = true },
        LeaseOwnerId = "worker", LeaseExpiresAt = Now.AddSeconds(-1),
        WorkspaceResultAssetKey = "original-result", WorkspaceResultSha256 = new string('a', 64),
    };

    [Fact]
    public void RecoveryRequiresTheSameExpiredOwnerAndUnmodifiedCommitEvenAfterReadingTheObject()
    {
        var expression = QuickCreationFilmRecovery.Match(Committed(), Now)!;
        var matches = expression.Compile();
        Assert.True(matches(Committed()));
        Action<DesignArtifactRun>[] races = [
            row => row.LeaseExpiresAt = Now.AddMinutes(2), row => row.LeaseOwnerId = null,
            row => row.CancelRequestedAt = Now, row => row.Status = RunStatuses.Cancelled,
            row => row.Status = RunStatuses.Done, row => row.Status = RunStatuses.Committing,
            row => row.WorkspaceResultAssetKey = null, row => row.WorkspacePendingResultAssetKey = "uploading",
            row => row.WorkspaceResultSha256 = null, row => row.QuickCreation!.BrowserFilm = false,
            row => row.QuickCreation = null, row => row.DeploymentSlug = "other-project::other-branch",
            row => row.ArtifactType = DesignArtifactTypes.WebPage, row => row.CleanupLeaseOwnerId = "cleanup",
            row => row.CleanupPending = true, row => row.CleanupStartedAt = Now,
            row => row.QuickCreationPublishedSiteId = "published", row => row.RetiredRevisionAdoptedAt = Now,
        ];
        foreach (var change in races)
        {
            var row = Committed();
            change(row);
            Assert.Null(QuickCreationFilmRecovery.Match(row, Now));
            Assert.False(matches(row));
        }
        var changed = Committed();
        changed.LeaseOwnerId = "new";
        Assert.False(matches(changed));
        changed = Committed();
        changed.UserId = "someone-else";
        Assert.False(matches(changed));
        changed = Committed();
        changed.QuickCreation!.Trial = true;
        Assert.False(matches(changed));
        Assert.NotNull(QuickCreationFilmRecovery.Match(changed, Now));
        changed = Committed();
        changed.WorkspaceResultSha256 = new string('b', 64);
        Assert.False(matches(changed));
        var registry = BsonSerializer.SerializerRegistry;
        var rendered = Builders<DesignArtifactRun>.Filter.Where(expression).Render(
            new RenderArgs<DesignArtifactRun>(registry.GetSerializer<DesignArtifactRun>(), registry)).ToString();
        Assert.Contains("CancelRequestedAt", rendered, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("WorkspaceResultSha256", rendered, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void PersistOnlyTheOwnersPendingPauseWhileTheSameWorkerIsStopping()
    {
        DesignArtifactRun Stopping()
        {
            var row = Committed();
            row.LeaseExpiresAt = Now.AddMinutes(1);
            row.CancelRequestedByUserId = row.UserId;
            row.CancelRequestedAt = Now;
            row.CodeFilmRuntimeSlot = "slot-A";
            return row;
        }
        var request = Stopping();
        var expression = QuickCreationFilmRecovery.PauseMatch(request, Now);
        var matches = expression.Compile();
        Assert.True(matches(Stopping()));
        Action<DesignArtifactRun>[] races =
        [
            row => row.Id = "another", row => row.DeploymentSlug = "another-branch",
            row => row.UserId = "other", row => row.CancelRequestedByUserId = "other",
            row => row.CancelRequestedAt = null, row => row.CancelRequestedAt = Now.AddSeconds(1),
            row => row.CodeFilmRuntimeSlot = "slot-B", row => row.LeaseOwnerId = "new",
            row => row.LeaseExpiresAt = Now, row => row.LeaseExpiresAt = null,
            row => row.Status = RunStatuses.Cancelled, row => row.Status = RunStatuses.Done,
            row => row.QuickCreation!.BrowserFilm = false, row => row.QuickCreation = null,
            row => row.ArtifactType = DesignArtifactTypes.WebPage, row => row.ProducedArtifactRevisionId = "result",
            row => row.ProducedArtifactSiteId = "published", row => row.RetiredRevisionAdoptedAt = Now,
            row => row.CleanupPending = true, row => row.CleanupStartedAt = Now,
        ];
        foreach (var change in races)
        {
            var row = Stopping();
            change(row);
            Assert.False(matches(row));
        }
        var registry = BsonSerializer.SerializerRegistry;
        var rendered = Builders<DesignArtifactRun>.Filter.Where(expression).Render(
            new RenderArgs<DesignArtifactRun>(registry.GetSerializer<DesignArtifactRun>(), registry)).ToString();
        Assert.Contains("CancelRequestedByUserId", rendered, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("LeaseExpiresAt", rendered, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("CodeFilmRuntimeSlot", rendered, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void PauseSnapshotMustPreserveCompletedScenesAndNarration()
    {
        var current = new QuickCreationFilmCheckpoint("saved", "sha", Now, 3, 4, null);
        Assert.True(QuickCreationFilmCheckpointStorage.KeepsProgress(null, 0, 1));
        Assert.True(QuickCreationFilmCheckpointStorage.KeepsProgress(current, 4, 4));
        Assert.True(QuickCreationFilmCheckpointStorage.KeepsProgress(current, 3, 4));
        Assert.False(QuickCreationFilmCheckpointStorage.KeepsProgress(current, 2, 5));
        Assert.False(QuickCreationFilmCheckpointStorage.KeepsProgress(current, 4, 3));
    }

    [Fact]
    public void NeverClaimInterruptedNarrationWasApplied()
    {
        var run = Committed();
        Assert.Null(QuickCreationFilmRecovery.NarrationWarning(run));
        run.QuickCreation!.Narration = new("profile", 1, "voice", "name", 1);
        Assert.Contains("原配音", QuickCreationFilmRecovery.NarrationWarning(run));
        run.QuickCreationNarrationMix = new() { Choice = run.QuickCreation.Narration };
        Assert.Null(QuickCreationFilmRecovery.NarrationWarning(run));
    }

    [Fact]
    public void DeliveryRepairProgressIsFilmOnly()
    {
        const string stage = "code_film_delivery_repair_requested";
        var film = new OpenDesignStageProgress(false, 42, true).Observe(stage, null, null);
        Assert.Equal(42, film?.Progress);
        Assert.Contains("补齐影片", film?.Phase);
        Assert.Null(new OpenDesignStageProgress(false, 42).Observe(stage, null, null));
    }
}
