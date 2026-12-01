using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationHostingWorker(IServiceScopeFactory scopes, ILogger<QuickCreationHostingWorker> logger) : BackgroundService
{
    internal const string Pending = "pending";
    internal const string Failed = "failed";
    internal const string VideoTag = "代码视频";

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var nextCheckpointPrune = DateTime.UtcNow.AddMinutes(10);
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                if (DateTime.UtcNow >= nextCheckpointPrune)
                {
                    nextCheckpointPrune = DateTime.UtcNow.AddMinutes(10);
                    await scope.ServiceProvider.GetRequiredService<QuickCreationFilmCheckpointStorage>().PruneAsync(stoppingToken);
                }
                var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
                var scopeFilter = DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable)
                    & Builders<DesignArtifactRun>.Filter.Where(row => row.Status == RunStatuses.Done
                        && row.QuickCreation != null && row.QuickCreation.BrowserFilm && !row.QuickCreation.Trial);
                var queued = scopeFilter & Builders<DesignArtifactRun>.Filter.Where(row => row.QuickCreationHostingStatus == Pending
                    && row.QuickCreationPublishedAt == null);
                var run = await db.DesignArtifactRuns.Find(queued).SortBy(row => row.CompletedAt).FirstOrDefaultAsync(stoppingToken);
                var broker = scope.ServiceProvider.GetRequiredService<IDesignArtifactWorkspaceBroker>();
                var narration = scope.ServiceProvider.GetRequiredService<QuickCreationNarrationService>();
                if (run != null)
                {
                    await SaveBrowserFilmAsync(db, run, scope.ServiceProvider.GetRequiredService<IHostedSiteService>(),
                        broker, narration, logger, stoppingToken);
                    continue;
                }

                var retryAfter = DateTime.UtcNow.AddMinutes(-5);
                var needsCover = scopeFilter & Builders<DesignArtifactRun>.Filter.Where(row => row.QuickCreationPublishedSiteId != null
                    && (row.BrowserFilmCover == null || (row.BrowserFilmCover.Result != "saved"
                        && row.BrowserFilmCover.Attempts < 3 && row.BrowserFilmCover.At < retryAfter)));
                var cover = await db.DesignArtifactRuns.Find(needsCover).SortByDescending(row => row.CompletedAt).FirstOrDefaultAsync(stoppingToken);
                if (cover != null) await SaveCoverAsync(db, cover, broker, narration,
                    scope.ServiceProvider.GetRequiredService<OpenDesignServiceArtifactExecutor>(), stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "快速创作成片自动保存扫描失败");
            }
        }
    }

    private async Task SaveCoverAsync(MongoDbContext db, DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker,
        QuickCreationNarrationService narration, OpenDesignServiceArtifactExecutor renderer, CancellationToken ct)
    {
        var sourceRef = "code-film:" + run.Id;
        await using var lease = await VideoAssetMutationLease.AcquireAsync(db, sourceRef, ct);
        var attempt = new QuickCreationCoverAttempt { At = DateTime.UtcNow, Attempts = (run.BrowserFilmCover?.Attempts ?? 0) + 1 };
        var siteFilter = Builders<HostedSite>.Filter.Where(site => site.Id == run.QuickCreationPublishedSiteId
            && site.OwnerUserId == run.UserId && site.SourceRef == sourceRef);
        var site = await db.HostedSites.Find(siteFilter).FirstOrDefaultAsync(ct);
        if (site == null) attempt.Result = "site_unavailable";
        else if (!string.IsNullOrWhiteSpace(site.CoverImageUrl)) attempt.Result = "saved";
        else
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(45));
            try
            {
                var token = deadline.Token;
                var bytes = await narration.ReadPlaybackAsync(run, broker, token);
                using var bundle = JsonDocument.Parse(bytes);
                var coverTimes = SelectCoverTimes(bundle.RootElement.GetProperty("scenes"));
                var hasOpeningCover = bundle.RootElement.TryGetProperty("openingCover", out var opening) && opening.ValueKind == JsonValueKind.True;
                var image = hasOpeningCover ? await renderer.RenderFilmCoverAsync(run.CodeFilmRuntimeSlot, bytes, [0], attempt, token) : null;
                image ??= await renderer.RenderFilmCoverAsync(run.CodeFilmRuntimeSlot, bytes, coverTimes, attempt, token);
                if (image != null)
                {
                    var cover = "data:image/webp;base64," + Convert.ToBase64String(image);
                    var missing = siteFilter & Builders<HostedSite>.Filter.In(row => row.CoverImageUrl, new string?[] { null, "" });
                    await db.HostedSites.UpdateOneAsync(missing, Builders<HostedSite>.Update.Set(row => row.CoverImageUrl, cover), cancellationToken: token);
                    attempt.Result = "saved";
                }
            }
            catch (Exception error) when (!ct.IsCancellationRequested)
            {
                if (string.IsNullOrEmpty(attempt.Result)) attempt.Result = error is OperationCanceledException ? "timeout" : "unavailable";
                logger.LogWarning("快速创作封面未保存 runId={RunId} kind={ErrorType}", run.Id, error.GetType().Name);
            }
        }
        await db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == run.Id && row.UserId == run.UserId,
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCover, attempt), cancellationToken: ct);
    }

    internal static double[] SelectCoverTimes(JsonElement scenes)
    {
        var times = new List<double>(5);
        var start = 0.0;
        foreach (var scene in scenes.EnumerateArray().Take(2))
        {
            var duration = scene.GetProperty("durationSec").GetDouble();
            if (times.Count == 0) times.Add(start + duration * .35);
            times.Add(start + duration * .62);
            times.Add(start + duration * .88);
            start += duration;
        }
        return times.ToArray();
    }

    internal static double[] SelectCoverTimes(JsonElement scenes, int sceneIndex)
    {
        if (sceneIndex < 1 || sceneIndex > scenes.GetArrayLength()) return [];
        var start = 0.0;
        for (var index = 0; index < sceneIndex - 1; index++) start += scenes[index].GetProperty("durationSec").GetDouble();
        var duration = scenes[sceneIndex - 1].GetProperty("durationSec").GetDouble();
        return [start + duration * .35, start + duration * .62, start + duration * .88];
    }

    internal static async Task<bool> SaveBrowserFilmAsync(MongoDbContext db, DesignArtifactRun run, IHostedSiteService sites,
        IDesignArtifactWorkspaceBroker broker, QuickCreationNarrationService narration, ILogger logger, CancellationToken ct)
    {
        var sourceRef = "code-film:" + run.Id;
        await using var lease = await VideoAssetMutationLease.AcquireAsync(db, sourceRef, ct);
        var sameRun = Builders<DesignArtifactRun>.Filter.Where(row => row.Id == run.Id && row.UserId == run.UserId
            && row.DeploymentSlug == run.DeploymentSlug && row.Status == RunStatuses.Done
            && row.QuickCreation != null && row.QuickCreation.BrowserFilm && !row.QuickCreation.Trial);
        var current = await db.DesignArtifactRuns.Find(sameRun).FirstOrDefaultAsync(ct);
        if (current == null) return false;
        if (current.QuickCreationPublishedAt.HasValue) return true;
        var unhosted = sameRun & Builders<DesignArtifactRun>.Filter.Eq(row => row.QuickCreationPublishedAt, null);
        try
        {
            var site = await db.HostedSites.Find(row => row.OwnerUserId == run.UserId && row.SourceRef == sourceRef)
                .FirstOrDefaultAsync(ct);
            if (site == null)
            {
                var bytes = await narration.ReadPlaybackAsync(current, broker, ct);
                var html = QuickCreationBrowserPlayback.BuildHostedHtml(current.Title, bytes);
                site = await sites.CreateFromHtmlIdempotentAsync(run.UserId, html, "index.html", current.Title, null, null,
                    [VideoTag], "quick-creation", sourceRef, CancellationToken.None);
            }

            await db.DesignArtifactRuns.UpdateOneAsync(unhosted,
                Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationPublishedAt, DateTime.UtcNow)
                    .Set(row => row.QuickCreationPublishedSiteId, site.Id)
                    .Max(row => row.QuickCreationVideoHomeAt, current.CompletedAt ?? DateTime.UtcNow)
                    .Set(row => row.QuickCreationHostingStatus, null), cancellationToken: CancellationToken.None);
            return true;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            logger.LogWarning(ex, "快速创作成片保存失败 runId={RunId}", run.Id);
            await db.DesignArtifactRuns.UpdateOneAsync(unhosted,
                Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationHostingStatus, Failed),
                cancellationToken: CancellationToken.None);
            return false;
        }
    }
}
