using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationHostingWorker(IServiceScopeFactory scopes, IHttpClientFactory http,
    IConfiguration configuration, ILogger<QuickCreationHostingWorker> logger) : BackgroundService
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
                if (cover != null) await SaveCoverAsync(db, cover, broker, narration, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "快速创作成片自动保存扫描失败");
            }
        }
    }

    private async Task SaveCoverAsync(MongoDbContext db, DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker,
        QuickCreationNarrationService narration, CancellationToken ct)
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
                var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(configuration, run.CodeFilmRuntimeSlot);
                if (transport.BaseUrl == null || transport.ApiKey == null || transport.Problem != null)
                    throw new InvalidOperationException("Cloud cover service is unavailable");
                var bytes = await narration.ReadPlaybackAsync(run, broker, token);
                using var bundle = JsonDocument.Parse(bytes);
                var coverTimes = SelectCoverTimes(bundle.RootElement.GetProperty("scenes"));
                using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(transport.BaseUrl, "/v1/film-covers"))
                {
                    Content = JsonContent.Create(new { html = QuickCreationBrowserPlayback.RenderSandbox(bytes), coverTimes },
                        options: QuickCreationBrowserPlayback.CompactJsonOptions),
                };
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", transport.ApiKey);
                using var client = http.CreateClient(OpenDesignTransportServiceCollectionExtensions.ServiceHttpClientName);
                client.Timeout = Timeout.InfiniteTimeSpan;
                using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
                attempt.HttpStatus = (int)response.StatusCode;
                attempt.Result = response.IsSuccessStatusCode ? "invalid_image" : $"http_{attempt.HttpStatus}";
                if (response.Content.Headers.ContentLength is not > 96 * 1024)
                {
                    await using var stream = await response.Content.ReadAsStreamAsync(token);
                    var buffer = new byte[96 * 1024 + 1];
                    var length = await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken: token);
                    if (length < buffer.Length) attempt.ContentSha256 = Convert.ToHexString(SHA256.HashData(buffer.AsSpan(0, length))).ToLowerInvariant();
                    if (response.IsSuccessStatusCode && response.Content.Headers.ContentType?.MediaType == "image/webp"
                        && length >= 24 && length < buffer.Length && buffer.AsSpan(0, 4).SequenceEqual("RIFF"u8) && buffer.AsSpan(8, 4).SequenceEqual("WEBP"u8))
                    {
                        var cover = "data:image/webp;base64," + Convert.ToBase64String(buffer, 0, length);
                        var missing = siteFilter & Builders<HostedSite>.Filter.In(row => row.CoverImageUrl, new string?[] { null, "" });
                        await db.HostedSites.UpdateOneAsync(missing, Builders<HostedSite>.Update.Set(row => row.CoverImageUrl, cover), cancellationToken: token);
                        attempt.Result = "saved";
                    }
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
