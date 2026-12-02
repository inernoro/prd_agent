using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationFilmCheckpointStorage(MongoDbContext db, IAssetStorage storage,
    IDataProtectionProvider protection, ILogger<QuickCreationFilmCheckpointStorage> logger)
{
    // Same serialized checkpoint limit and recovery window as OpenDesign.
    internal const int MaxSnapshotBytes = ((80 * 1024 * 1024 + 2) / 3) * 4 + 256 * 1024;
    private static readonly TimeSpan Retention = TimeSpan.FromDays(1);

    internal static QuickCreationFilmCheckpoint? Available(DesignArtifactRun run) =>
        run.BrowserFilmCheckpoint is { } checkpoint && checkpoint.CapturedAt > DateTime.UtcNow - Retention ? checkpoint : null;

    internal async Task<DesignArtifactRun?> FindParentAsync(DesignArtifactRun run, CancellationToken ct) =>
        await db.DesignArtifactRuns.Find(DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable)
            & Builders<DesignArtifactRun>.Filter.Where(row => row.Id == run.ResumeFilmFromRunId
                && row.UserId == run.UserId && row.QuickCreation != null && row.QuickCreation.BrowserFilm))
            .FirstOrDefaultAsync(ct);

    internal async Task SaveAsync(DesignArtifactRun run, byte[] bytes, string sha256,
        OpenDesignServiceArtifactExecutor.FilmProjectCheckpointSummary summary, DateTime capturedAt, CancellationToken ct)
    {
        if (run.BrowserFilmCheckpoint?.ContentSha256 == sha256) return;
        var encrypted = JsonSerializer.SerializeToUtf8Bytes(Protector(run).Protect(bytes));
        var saved = await DesignArtifactWorkspaceBroker.SaveWorkspaceMetadataAsync(storage, encrypted, "film-project.json", ct);
        if (string.IsNullOrEmpty(saved.Key)) throw new InvalidDataException("Film checkpoint storage returned no asset key");
        var entry = new QuickCreationFilmCheckpoint(saved.Key, sha256, capturedAt,
            summary.CompletedScenes, summary.NarrationClips, summary.IncompleteScene);
        var f = Builders<DesignArtifactRun>.Filter;
        var previous = await db.DesignArtifactRuns.FindOneAndUpdateAsync(
            f.Eq(row => row.Id, run.Id) & f.Eq(row => row.UserId, run.UserId) & f.Eq(row => row.DeploymentSlug, run.DeploymentSlug)
                & (f.Eq(row => row.BrowserFilmCheckpoint, null) | f.Lt(row => row.BrowserFilmCheckpoint!.CapturedAt, capturedAt)),
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCheckpoint, entry),
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.Before }, ct);
        if (previous is not null) run.BrowserFilmCheckpoint = entry;
        var obsolete = previous is null ? saved.Key : previous.BrowserFilmCheckpoint?.AssetKey;
        if (obsolete is not null) await DeleteAsync(obsolete, run.Id, ct);
    }

    internal async Task<byte[]?> ReadAsync(DesignArtifactRun run, CancellationToken ct)
    {
        if (Available(run) is not { } checkpoint) return null;
        var stored = await storage.TryDownloadBytesAsync(checkpoint.AssetKey, ct);
        if (stored is null) return null;
        // Earlier previews stored the protected payload as a raw binary object.
        var encrypted = checkpoint.AssetKey.EndsWith(".json", StringComparison.OrdinalIgnoreCase)
            ? JsonSerializer.Deserialize<byte[]>(stored) : stored;
        if (encrypted is null) return null;
        var bytes = Protector(run).Unprotect(encrypted);
        return bytes.Length <= MaxSnapshotBytes && string.Equals(Convert.ToHexString(SHA256.HashData(bytes)),
            checkpoint.ContentSha256, StringComparison.OrdinalIgnoreCase) ? bytes : null;
    }

    internal async Task PruneAsync(CancellationToken ct)
    {
        var cutoff = DateTime.UtcNow - Retention;
        var scope = DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable);
        var f = Builders<DesignArtifactRun>.Filter;
        var expired = await db.DesignArtifactRuns.Find(scope & f.Lt(row => row.BrowserFilmCheckpoint!.CapturedAt, cutoff))
            .SortBy(row => row.BrowserFilmCheckpoint!.CapturedAt).Limit(16).ToListAsync(ct);
        foreach (var row in expired)
        {
            if (row.BrowserFilmCheckpoint is not { } checkpoint || !await DeleteAsync(checkpoint.AssetKey, row.Id, ct)) continue;
            await db.DesignArtifactRuns.UpdateOneAsync(f.Eq(item => item.Id, row.Id) & f.Eq(item => item.BrowserFilmCheckpoint, checkpoint),
                Builders<DesignArtifactRun>.Update.Unset(item => item.BrowserFilmCheckpoint), cancellationToken: ct);
        }
    }

    private IDataProtector Protector(DesignArtifactRun run) =>
        protection.CreateProtector("map.quick-creation.film-project.v1", run.UserId, run.Id);

    private async Task<bool> DeleteAsync(string assetKey, string runId, CancellationToken ct)
    {
        try { await storage.DeleteByKeyAsync(assetKey, ct); return true; }
        catch (Exception error) when (!ct.IsCancellationRequested)
        {
            logger.LogWarning("清理影片恢复快照失败 run={RunId} error={ErrorType}", runId, error.GetType().Name);
            return false;
        }
    }
}
