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
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
                var queued = DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable)
                    & Builders<DesignArtifactRun>.Filter.Where(row => row.QuickCreationHostingStatus == Pending
                        && row.Status == RunStatuses.Done && row.QuickCreationPublishedAt == null
                        && row.QuickCreation != null && row.QuickCreation.BrowserFilm && !row.QuickCreation.Trial);
                var run = await db.DesignArtifactRuns.Find(queued).SortBy(row => row.CompletedAt).FirstOrDefaultAsync(stoppingToken);
                if (run == null) continue;
                await SaveBrowserFilmAsync(db, run, scope.ServiceProvider.GetRequiredService<IHostedSiteService>(),
                    scope.ServiceProvider.GetRequiredService<IDesignArtifactWorkspaceBroker>(),
                    scope.ServiceProvider.GetRequiredService<QuickCreationNarrationService>(), logger, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "快速创作成片自动保存扫描失败");
            }
        }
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
