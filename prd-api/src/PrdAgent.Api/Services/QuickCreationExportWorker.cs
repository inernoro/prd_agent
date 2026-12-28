using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationExportWorker(IServiceScopeFactory scopes, IHttpClientFactory http,
    IConfiguration config, ILogger<QuickCreationExportWorker> logger) : BackgroundService
{
    // 与 OpenDesign browser-film-export 的受管渲染边界一致。
    internal const int MaximumBrowserFilmSeconds = 690;
    internal const int CaptionPolicyVersion = 1;
    private const int MaxExportBytes = 384 * 1024 * 1024;
    private static readonly TimeSpan LeaseTime = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan Poll = TimeSpan.FromSeconds(4);
    private readonly SemaphoreSlim _queuedSignal = new(0, 1);

    internal static FilterDefinition<DesignArtifactRun> Scope
        => DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable);

    internal static bool NeedsCaptionRefresh(DesignArtifactRun run) =>
        run.BrowserFilmExport is { Status: "done", CaptionPolicyVersion: < CaptionPolicyVersion }
        && !QuickCreationCatalog.ShowCaptionsByDefault(run.QuickCreation?.TemplateId);

    internal void NotifyQueuedExport(string runId)
    {
        logger.LogInformation("Browser film export notified run={RunId}", runId);
        try { _queuedSignal.Release(); }
        catch (SemaphoreFullException) { /* One pending wake is sufficient. */ }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("Browser film export worker ready");
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                await _queuedSignal.WaitAsync(Poll, stoppingToken);
                await ProcessNextAsync(stoppingToken);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
    }

    internal async Task ProcessNextAsync(CancellationToken stoppingToken)
    {
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
            var now = DateTime.UtcNow;
            var claim = Guid.NewGuid().ToString("N");
            var filter = Builders<DesignArtifactRun>.Filter;
            var updates = Builders<DesignArtifactRun>.Update;
            var eligible = Scope & (filter.Eq(row => row.BrowserFilmExport!.Status, "queued")
                | (filter.Eq(row => row.BrowserFilmExport!.Status, "running")
                   & filter.Lte(row => row.BrowserFilmExport!.ExpiresAt, now)));
            using var claimDeadline = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            claimDeadline.CancelAfter(TimeSpan.FromSeconds(20));
            var run = await db.DesignArtifactRuns.Find(eligible)
                .SortBy(row => row.BrowserFilmExport!.QueuedAt).Limit(1).FirstOrDefaultAsync(claimDeadline.Token);
            if (run == null) return;
            var sameRun = filter.Eq(row => row.Id, run.Id)
                & filter.Eq(row => row.BrowserFilmExport!.QueuedAt, run.BrowserFilmExport!.QueuedAt)
                & filter.Eq(row => row.BrowserFilmExport!.Lease, run.BrowserFilmExport.Lease);
            var interrupted = run.BrowserFilmExport.Interruptions + (run.BrowserFilmExport.Status == "running" ? 1 : 0);
            var renderer = scope.ServiceProvider.GetService<CdsFilmRenderer>();
            if (interrupted >= 2 || renderer is { Enabled: true, Ready: false })
            {
                var unavailable = renderer is { Enabled: true } && now - run.BrowserFilmExport.QueuedAt > LeaseTime
                    && renderer.OfflineFor(LeaseTime);
                if (interrupted >= 2 || unavailable)
                    await db.DesignArtifactRuns.UpdateOneAsync(sameRun & eligible,
                        updates.Set(row => row.BrowserFilmExport!.Status, "failed")
                            .Set(row => row.BrowserFilmExport!.Lease, null)
                            .Set(row => row.BrowserFilmExport!.ExpiresAt, null)
                            .Set(row => row.BrowserFilmExport!.Error, "视频导出服务连接中断，原片已保留，请稍后重新导出。"),
                        cancellationToken: claimDeadline.Token);
                return;
            }
            var claimed = await db.DesignArtifactRuns.UpdateOneAsync(sameRun & eligible,
                updates.Set(row => row.BrowserFilmExport!.Status, "running")
                    .Set(row => row.BrowserFilmExport!.Interruptions, interrupted)
                    .Set(row => row.BrowserFilmExport!.Lease, claim)
                    .Set(row => row.BrowserFilmExport!.ExpiresAt, now.Add(LeaseTime)), cancellationToken: claimDeadline.Token);
            if (claimed.ModifiedCount != 1) return;
            logger.LogInformation("Browser film export claimed run={RunId}", run.Id);
            var owned = Scope & filter.Eq(row => row.Id, run.Id) & filter.Eq(row => row.BrowserFilmExport!.Lease, claim);
            using var active = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            // 在最后一次确认的租约到期前停止。续租瞬时失败时仍可在有效期内重试。
            void ProtectLease(DateTime since)
            {
                var left = since.Add(LeaseTime) - DateTime.UtcNow - TimeSpan.FromSeconds(10);
                active.CancelAfter(left > TimeSpan.Zero ? left : TimeSpan.Zero);
            }
            ProtectLease(now);
            var renew = RenewAsync();
            var attempt = new QuickCreationExportAttempt { Id = claim };
            try
            {
                var key = await ExportAsync(run, scope.ServiceProvider, attempt, active.Token);
                await FinishAsync(key == null ? "queued" : "done", key, null);
            }
            catch (Exception) when (active.IsCancellationRequested)
            {
                attempt.Outcome = stoppingToken.IsCancellationRequested ? "shutdown" : "lease_interrupted";
                await FinishAsync("queued", null, null);
                return;
            }
            catch (IOException) when (renderer is { Enabled: true } && attempt.Outcome == "dispatch")
            {
                attempt.Outcome = "disconnected";
                interrupted++;
                await FinishAsync(interrupted < 2 ? "queued" : "failed", null,
                    interrupted < 2 ? null : "视频导出服务连接中断，原片已保留，请稍后重新导出。");
            }
            catch (Exception error)
            {
                logger.LogWarning("Browser film export failed run={RunId} kind={ErrorType}", run.Id, error.GetType().Name);
                await FinishAsync("failed", null, attempt.ResponseStage switch
                {
                    "read" or "source_failed" => "暂时无法读取影片的画面或配音，原片已保留，请稍后重试导出。",
                    "write" or "storage_verify" => "成片未能保存到存储服务，原片已保留，请稍后重试导出。",
                    _ => "云端导出没有完成，播放网页仍保留，可以重试。",
                });
            }

            finally
            {
                await active.CancelAsync();
                await renew;
            }

            async Task RenewAsync()
            {
                try
                {
                    using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
                    while (await timer.WaitForNextTickAsync(active.Token))
                    {
                        using var limit = CancellationTokenSource.CreateLinkedTokenSource(active.Token);
                        limit.CancelAfter(TimeSpan.FromSeconds(15));
                        var since = DateTime.UtcNow;
                        try
                        {
                            var result = await db.DesignArtifactRuns.UpdateOneAsync(owned,
                                updates.Set(row => row.BrowserFilmExport!.ExpiresAt, since.Add(LeaseTime)),
                                cancellationToken: limit.Token);
                            if (result.MatchedCount == 0) { await active.CancelAsync(); break; }
                            ProtectLease(since);
                        }
                        catch (Exception ex) when (!active.IsCancellationRequested)
                        {
                            logger.LogWarning("Browser film export lease retry run={RunId} kind={Type}", run.Id, ex.GetType().Name);
                        }
                    }
                }
                catch (OperationCanceledException) when (active.IsCancellationRequested) { }
                catch (Exception ex)
                {
                    logger.LogWarning("Browser film export lease interrupted run={RunId} kind={Type}", run.Id, ex.GetType().Name);
                    await active.CancelAsync();
                }
            }

            async Task FinishAsync(string state, string? key, string? error)
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                var change = updates.Set(row => row.BrowserFilmExport!.Status, state)
                    .Set(row => row.BrowserFilmExport!.Interruptions, interrupted)
                    .Set(row => row.BrowserFilmExport!.AssetKey, key)
                    .Set(row => row.BrowserFilmExport!.CaptionPolicyVersion, key is null ? 0 : CaptionPolicyVersion)
                    .Set(row => row.BrowserFilmExport!.Error, error)
                    .Set(row => row.BrowserFilmExport!.Lease, null)
                    .Set(row => row.BrowserFilmExport!.ExpiresAt, null);
                if (attempt.StartedAt != default)
                {
                    attempt.EndedAt = DateTime.UtcNow;
                    change = updates.Combine(change,
                        updates.PushEach(row => row.BrowserFilmExportAttempts, new[] { attempt }, slice: -100),
                        updates.Inc(row => row.BrowserFilmExportAttemptCount, 1L));
                }
                await db.DesignArtifactRuns.UpdateOneAsync(owned, change, cancellationToken: deadline.Token);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            return;
        }
        catch (Exception error)
        {
            logger.LogWarning("Browser film export polling failed kind={ErrorType}", error.GetType().Name);
        }
    }

    private async Task<string?> ExportAsync(DesignArtifactRun run, IServiceProvider scope,
        QuickCreationExportAttempt attempt, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(46));
        var token = deadline.Token;
        var selectedCover = run.BrowserFilmCover?.Scene > 1 && run.QuickCreationPublishedSiteId is { } siteId
            ? await scope.GetRequiredService<MongoDbContext>().HostedSites
                .Find(site => site.Id == siteId && site.OwnerUserId == run.UserId && site.SourceRef == "code-film:" + run.Id)
                .Project(site => site.CoverImageUrl).FirstOrDefaultAsync(token)
            : null;
        var renderer = scope.GetService<CdsFilmRenderer>();
        attempt.StartedAt = DateTime.UtcNow;
        attempt.Outcome = "dispatch";
        if (renderer is { Enabled: true })
        {
            var result = await renderer.RenderAsync(run, selectedCover, null, token);
            attempt.HttpStatus = result.Status;
            attempt.ResponseStage = result.Stage;
            if (result.Status == 409)
            {
                attempt.Outcome = "busy";
                return null;
            }
            if (result.Reference == null)
            {
                attempt.Outcome = "rejected";
                attempt.ResponseFrame = result.Frame;
                attempt.ResponseCode = "export_failed";
                throw new InvalidOperationException("专用渲染器未完成导出");
            }
            attempt.MediaType = "video/mp4";
            attempt.ContentBytes = result.Size;
            attempt.ContentSha256 = result.Sha256;
            attempt.Outcome = "stored";
            return result.Reference;
        }

        // 未配置专用渲染器的环境继续支持原来的同机导出。
        var broker = scope.GetRequiredService<IDesignArtifactWorkspaceBroker>();
        var storage = scope.GetRequiredService<IAssetStorage>();
        var narration = scope.GetRequiredService<QuickCreationNarrationService>();
        var bytes = await narration.ReadPlaybackAsync(run, broker, token);
        using var response = await RequestLocalAsync(run, bytes, selectedCover, token);
        attempt.HttpStatus = (int)response.StatusCode;
        attempt.MediaType = response.Content.Headers.ContentType?.MediaType switch
        {
            null => null,
            "video/mp4" => "video/mp4",
            "application/json" => "application/json",
            _ => "other",
        };
        attempt.ContentBytes = response.Content.Headers.ContentLength;
        if (!response.IsSuccessStatusCode)
        {
            attempt.Outcome = "rejected";
            attempt.ResponseCode = await ReadResponseCodeAsync(response.Content, attempt, token);
            if (response.StatusCode == HttpStatusCode.Conflict)
            {
                attempt.Outcome = "busy";
                return null;
            }
            throw new InvalidOperationException("Cloud export refused the request");
        }
        attempt.Outcome = "invalid_mp4";
        if (attempt.MediaType != "video/mp4" || attempt.ContentBytes is not (>= 32 and <= MaxExportBytes))
            throw new InvalidOperationException("Cloud export did not return a complete MP4");
        await using var content = await response.Content.ReadAsStreamAsync(token);
        await using var spool = content.CanSeek ? null : new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()),
            FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, FileOptions.Asynchronous | FileOptions.DeleteOnClose);
        if (spool != null)
        {
            var block = new byte[65536];
            int count;
            while ((count = await content.ReadAsync(block, token)) > 0)
            {
                if (spool.Position + count > attempt.ContentBytes) throw new InvalidDataException();
                await spool.WriteAsync(block.AsMemory(0, count), token);
            }
            spool.Position = 0;
        }
        var file = spool ?? content;
        var header = new byte[32];
        await file.ReadExactlyAsync(header, token);
        if (file.Length != attempt.ContentBytes || !header.AsSpan(4, 4).SequenceEqual("ftyp"u8))
            throw new InvalidOperationException("Cloud export file is incomplete");
        file.Position = 0;
        attempt.ContentSha256 = Convert.ToHexString(await SHA256.HashDataAsync(file, token)).ToLowerInvariant();
        file.Position = 0;
        attempt.Outcome = "storage_failed";
        var saved = await storage.SaveFilmExportAsync(file, attempt.ContentSha256, run.Id + ".mp4", token);
        var key = saved.Key ?? throw new InvalidOperationException("Cloud export did not report a storage key");
        attempt.Outcome = "stored";
        return key;
    }

    private async Task<HttpResponseMessage> RequestLocalAsync(DesignArtifactRun run, byte[] bytes, string? selectedCover, CancellationToken token)
    {
        using var bundle = JsonDocument.Parse(bytes);
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(config, run.CodeFilmRuntimeSlot);
        // 已校验的成片包自带画面、音轨和时间轴。原槽撤下后，只用当前项目的直连服务导出，
        // 不改变作品绑定，也不在原槽繁忙或拒绝请求时换线路。
        if (transport.Problem != null && run.Status == RunStatuses.Done && run.ArtifactType == DesignArtifactTypes.CodeFilm
            && run.Runtime == DesignArtifactRuntimes.OpenDesign && run.QuickCreation is { BrowserFilm: true, Trial: false }
            && Uri.TryCreate(run.CodeFilmRuntimeSlot, UriKind.Absolute, out var original))
        {
            var project = OpenDesignTransportResolver.Resolve(config);
            if (project is { Transport: OpenDesignTransport.Service, Problem: null, BaseUrl: not null }
                && Uri.Compare(project.BaseUrl, original, UriComponents.SchemeAndServer, UriFormat.UriEscaped, StringComparison.OrdinalIgnoreCase) != 0)
                transport = project;
        }
        if (transport.BaseUrl == null || transport.ApiKey == null || transport.Problem != null)
            throw new InvalidOperationException("Cloud film export service is unavailable");
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(transport.BaseUrl, "/v1/film-exports"))
        {
            Content = JsonContent.Create(new { html = QuickCreationBrowserPlayback.RenderSandbox(bytes, selectedCover, captureOnly: true, useSelectedCover: true),
                aac = bundle.RootElement.GetProperty("aac").GetString(), durationSec = bundle.RootElement.GetProperty("durationSec").GetDouble() },
                options: QuickCreationBrowserPlayback.CompactJsonOptions),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", transport.ApiKey);
        using var client = http.CreateClient(OpenDesignTransportServiceCollectionExtensions.ServiceHttpClientName);
        client.Timeout = Timeout.InfiniteTimeSpan;
        return await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
    }

    private static async Task<string> ReadResponseCodeAsync(HttpContent content, QuickCreationExportAttempt attempt, CancellationToken ct)
    {
        if (content.Headers.ContentType?.MediaType != "application/json") return "non_json";
        using var stream = await content.ReadAsStreamAsync(ct);
        var buffer = new byte[4097];
        var size = await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken: ct);
        if (size == buffer.Length) return "body_too_large";
        try
        {
            using var json = JsonDocument.Parse(buffer.AsMemory(0, size));
            if (json.RootElement.ValueKind != JsonValueKind.Object
                || !json.RootElement.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object
                || !error.TryGetProperty("code", out var code) || code.ValueKind != JsonValueKind.String)
                return "missing_code";
            if (code.GetString() == "export_failed" && error.TryGetProperty("details", out var details)
                && details.ValueKind == JsonValueKind.Object && details.TryGetProperty("stage", out var stage)
                && stage.ValueKind == JsonValueKind.String && stage.GetString() is
                    ("initialize" or "renderer_ready" or "capture_frame" or "encode_frame" or "finish_encoder" or "verify_tracks" or "worker_stopped"))
            {
                attempt.ResponseStage = stage.GetString();
                if (details.TryGetProperty("frame", out var frame) && frame.ValueKind == JsonValueKind.Number
                    && frame.TryGetInt32(out var index) && index is >= 0 and <= 16_560)
                    attempt.ResponseFrame = index;
            }
            return code.GetString() switch
            {
                "export_busy" => "export_busy",
                "export_unavailable" => "export_unavailable",
                "export_failed" => "export_failed",
                "unauthorized" => "unauthorized",
                "api_key_not_configured" => "api_key_not_configured",
                _ => "unrecognized_code",
            };
        }
        catch (JsonException) { return "invalid_json"; }
    }
}
