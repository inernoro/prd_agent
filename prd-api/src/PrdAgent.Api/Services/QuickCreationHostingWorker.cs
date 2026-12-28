using System.Linq.Expressions;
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
                    if (!await SaveBrowserFilmAsync(db, run, scope.ServiceProvider.GetRequiredService<IHostedSiteService>(),
                        broker, narration, logger, stoppingToken)) continue;
                    if (scope.ServiceProvider.GetService<QuickCreationFilmDelivery>() is { Enabled: true } delivery)
                        delivery.Schedule(run);
                }

                // 托管成功即重新读这部影片，赶在长时间导出占用渲染槽之前取帧。已发布的站点不等待封面。
                var needsCover = scopeFilter & Builders<DesignArtifactRun>.Filter.Where(CoverDue(DateTime.UtcNow));
                if (run != null) needsCover &= Builders<DesignArtifactRun>.Filter.Eq(row => row.Id, run.Id);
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

    private const int CoverRendererRevision = 1;

    internal static Expression<Func<DesignArtifactRun, bool>> CoverDue(DateTime now)
    {
        var retryAfter = now.AddMinutes(-5);
        var backoff = now.AddSeconds(-10);
        return row => row.QuickCreationPublishedSiteId != null
            // 同片导出持有有效租约时避免每十秒再次装载整包碰到 409。完成或租约到期即可补封面。
            && (row.BrowserFilmExport == null || row.BrowserFilmExport.Status != "running"
                || row.BrowserFilmExport.ExpiresAt == null || row.BrowserFilmExport.ExpiresAt <= now)
            && (row.BrowserFilmCover == null || (row.BrowserFilmCover.Result != "saved"
                && (row.BrowserFilmCover.Attempts < 3 || row.BrowserFilmCover.HttpStatus == 409
                    // 旧取帧器在空白父文档下退出会返回 422。仅给已经耗尽预算的老影片补一次。
                    || (row.BrowserFilmCover.Attempts == 3 && row.BrowserFilmCover.Result == "http_422"
                        && row.BrowserFilmCover.RendererRevision == null))
                && (row.BrowserFilmCover.HttpStatus == 409
                    ? row.BrowserFilmCover.At < backoff : row.BrowserFilmCover.At < retryAfter)));
    }

    // 在读取播放包和启动浏览器前登记。即使进程被终止，也不会在租约到期后无限重试。
    internal static async Task<QuickCreationCoverAttempt?> BeginCoverAsync(
        MongoDbContext db, DesignArtifactRun run, DateTime now, CancellationToken ct)
    {
        var attempt = new QuickCreationCoverAttempt
        {
            At = now, Attempts = (run.BrowserFilmCover?.Attempts ?? 0) + 1, Result = "rendering",
            RendererRevision = CoverRendererRevision,
        };
        var f = Builders<DesignArtifactRun>.Filter;
        var same = f.Where(row => row.Id == run.Id && row.UserId == run.UserId && row.Status == RunStatuses.Done
            && row.DeploymentSlug == run.DeploymentSlug && row.QuickCreationPublishedSiteId == run.QuickCreationPublishedSiteId
            && row.QuickCreation != null && row.QuickCreation.BrowserFilm && !row.QuickCreation.Trial);
        // 扫描到取得租约之间，另一实例或用户可能已经更新了封面。
        var previous = run.BrowserFilmCover == null ? f.Eq(row => row.BrowserFilmCover, null)
            : f.Eq(row => row.BrowserFilmCover!.Attempts, run.BrowserFilmCover.Attempts);
        var result = await db.DesignArtifactRuns.UpdateOneAsync(same & previous & f.Where(CoverDue(now)),
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCover, attempt), cancellationToken: ct);
        return result.ModifiedCount == 1 ? attempt : null;
    }

    private async Task SaveCoverAsync(MongoDbContext db, DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker,
        QuickCreationNarrationService narration, OpenDesignServiceArtifactExecutor renderer, CancellationToken ct)
    {
        var sourceRef = "code-film:" + run.Id;
        await using var lease = await VideoAssetMutationLease.AcquireAsync(db, sourceRef, ct);
        if (!renderer.CoverAvailable) return;
        var attempt = await BeginCoverAsync(db, run, DateTime.UtcNow, ct);
        if (attempt == null) return;
        var claimedAttempts = attempt.Attempts;
        attempt.Result = "";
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
                var cover = await renderer.CreateFilmCoverAsync(run, broker, narration, attempt, token);
                // 等待渲染槽位或分片就绪不消耗取帧次数，保留原租约时间以便条件更新。
                if (attempt.HttpStatus == 409) attempt.Attempts--;
                if (cover != null)
                {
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
        await db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == run.Id && row.UserId == run.UserId
            && row.BrowserFilmCover!.At == attempt.At && row.BrowserFilmCover.Attempts == claimedAttempts
            && row.BrowserFilmCover.Result == "rendering",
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
                var html = QuickCreationBrowserPlayback.BuildHostedHtml(current.Title ?? "视频", bytes);
                site = await sites.CreateFromHtmlIdempotentAsync(run.UserId, html, "index.html", current.Title, null, null,
                    [VideoTag], "quick-creation", sourceRef, CancellationToken.None);
            }

            var sourceLinked = await LinkVideoSourceAsync(db, current, site.Id, ct);
            await db.DesignArtifactRuns.UpdateOneAsync(unhosted,
                Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationPublishedAt, DateTime.UtcNow)
                    .Set(row => row.QuickCreationSourceLinkedAt, sourceLinked ? DateTime.UtcNow : (DateTime?)null)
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
    private static async Task<bool> LinkVideoSourceAsync(MongoDbContext db, DesignArtifactRun run, string siteId, CancellationToken ct)
    {
        if (run.QuickCreation?.Source is not { } source) return false;
        // Knowledge documents are linked by their store/entry identity on the run.
        // The hosted document group accepts only ids belonging to owned hosted sites.
        if (source.Kind == "kb-entry") return true;
        if (!await db.HostedSites.Find(site => site.Id == source.Id && site.OwnerUserId == run.UserId).AnyAsync(ct))
            return false;
        var collection = db.HostedDocumentGroups;
        var filters = Builders<HostedDocumentGroup>.Filter;
        var sourceGroup = filters.AnyEq(group => group.SiteIds, source.Id);
        for (var attempt = 0; attempt < 3; attempt++)
        {
            var group = await collection.Find(sourceGroup).FirstOrDefaultAsync(ct);
            if (group is { } existing)
            {
                if (existing.OwnerUserId != run.UserId) return false;
                if (existing.SiteIds.Contains(siteId)) return true;
                if (existing.SiteIds.Count >= 90) return false;
                try
                {
                    var updated = await collection.UpdateOneAsync(row => row.Id == existing.Id && row.Version == existing.Version,
                        Builders<HostedDocumentGroup>.Update.AddToSet(row => row.SiteIds, siteId)
                            .Inc(row => row.Version, 1).Set(row => row.UpdatedAt, DateTime.UtcNow), cancellationToken: ct);
                    if (updated.MatchedCount == 1) return true;
                }
                catch (MongoWriteException error) when (error.WriteError.Category == ServerErrorCategory.DuplicateKey)
                {
                    // A concurrent manual edit may have already attached this film.
                }
            }
            else
            {
                await collection.Indexes.CreateOneAsync(new CreateIndexModel<HostedDocumentGroup>(
                    Builders<HostedDocumentGroup>.IndexKeys.Ascending(row => row.SiteIds),
                    new CreateIndexOptions { Unique = true, Name = "ux_hosted_document_groups_member" }), cancellationToken: ct);
                try
                {
                    await collection.InsertOneAsync(new HostedDocumentGroup
                    { OwnerUserId = run.UserId, SiteIds = [source.Id, siteId], MainSiteId = source.Id }, cancellationToken: ct);
                    return true;
                }
                catch (MongoWriteException error) when (error.WriteError.Category == ServerErrorCategory.DuplicateKey)
                {
                    // Re-read a group added by a parallel film or manual association.
                }
            }
        }
        return false;
    }
}
