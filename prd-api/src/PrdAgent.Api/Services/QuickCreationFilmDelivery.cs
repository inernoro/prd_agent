using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

// 在请求之前或旧片首次打开时异步生成一次分发副本。请求线程只校验业务权限、排队、签发地址。
// 单读者及有界队列限制冷片迁移开销。队列仅存身份，重启或异常后可按不可变版本重新生成。
public sealed class QuickCreationFilmDelivery(
    IServiceScopeFactory scopes, IAssetStorage storage, IMemoryCache cache, ILogger<QuickCreationFilmDelivery> logger)
    : BackgroundService
{
    private sealed record Job(string Id, string User, string Version, bool SiteOnly = false);
    private readonly Channel<Job> _jobs = Channel.CreateBounded<Job>(new BoundedChannelOptions(24) { SingleReader = true });
    private readonly ConcurrentDictionary<string, byte> _pending = new();
    internal bool Enabled => storage.DirectFilms != null;

    internal static string Version(DesignArtifactRun run)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(new[] { "film-v1", DeploymentScope.CurrentDurable,
            run.DeploymentSlug, run.UserId, run.Id, run.WorkspaceBaseRevision, run.WorkspaceResultSha256,
            run.WorkspaceResultAssetKey, run.QuickCreationNarrationMix?.Revision, run.QuickCreationNarrationMix?.AssetKey,
            run.QuickCreation?.TemplateId });
        return Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
    }

    internal string Schedule(DesignArtifactRun run)
    {
        var version = Version(run);
        if (run.BrowserFilmDeliveryVersion == version) return "ready";
        return Schedule(new Job(run.Id, run.UserId, version));
    }

    private string Schedule(Job job)
    {
        var version = job.Version;
        if (cache.TryGetValue("film-delivery:" + version, out string? state)) return state!;
        if (_pending.TryAdd(version, 0) && !_jobs.Writer.TryWrite(job))
        {
            _pending.TryRemove(version, out _);
            return "busy";
        }
        return "preparing";
    }

    // 调用方必须先独立完成站点、分享或作品的访问校验。签名每次重新生成，不缓存。
    internal object Access(DesignArtifactRun run, string? cover, string? requested, bool hosted)
    {
        return Grant(Schedule(run), Version(run), run, run.QuickCreationPublishedSiteId, cover, requested, hosted);
    }

    // 站点落库与任务回写分两步。没有双向关联时只能使用已授权站点自己的快照，不从 SourceRef 查其他作品。
    internal object? AccessSavedSite(HostedSite site, string? requested)
    {
        if (SnapshotKey(site) == null) return null;
        var job = new Job(site.Id, site.OwnerUserId, SnapshotVersion(site), SiteOnly: true);
        return Grant(Schedule(job), job.Version, null, site.Id, site.CoverImageUrl, requested, hosted: true);
    }

    internal static string SnapshotVersion(HostedSite site)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(new { kind = "hosted-film-v1", DeploymentScope.CurrentDurable,
            site.OwnerUserId, site.Id, site.SourceRef, site.PublishedRevisionId,
            // 统一使用 MongoDB 保存的毫秒精度，避免刚保存的对象与后台回读结果不一致。
            created = site.CreatedAt.Ticks / TimeSpan.TicksPerMillisecond,
            content = site.ContentVersion.Ticks / TimeSpan.TicksPerMillisecond });
        return Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
    }

    private string? SnapshotKey(HostedSite site)
    {
        if (site.SourceType != "quick-creation" || !site.IsCodeVideo || string.IsNullOrEmpty(site.OwnerUserId)
            || !Guid.TryParseExact(site.Id, "N", out _) || site.EntryFile != "index.html") return null;
        var key = storage.BuildSiteKey(site.Id, site.EntryFile);
        return site.Files.Any(f => f.Path == site.EntryFile && f.CosKey == key
            && f.Size <= DesignArtifactWorkspaceBroker.MaxCodeFilmOutputBytes) ? key : null;
    }

    private object Grant(string state, string version, DesignArtifactRun? run, string? siteId, string? cover, string? requested, bool hosted)
    {
        if (state != "ready") return new { state };
        var cos = storage.DirectFilms ?? throw new InvalidOperationException("未配置成片直连");
        var poster = cover?.StartsWith(FilmPosters.Prefix, StringComparison.Ordinal) == true
            ? cos.Resolve(siteId, cover) : null;
        var part = requested == "opus" ? FilmPart.Opus : FilmPart.Aac;
        return new
        {
            state, codec = part == FilmPart.Opus ? "opus" : "aac",
            scenesUrl = cos.SignPart(version, FilmPart.Scenes), audioUrl = cos.SignPart(version, part),
            posterUrl = poster,
            shell = PlaybackShell(run, poster == null ? cover : QuickCreationBrowserPlayback.PosterMarker, hosted)
        };
    }

    // 托管历史片须按模板识别内嵌字幕。创作页和本机导出沿用播放包自身的字幕策略。
    internal static string PlaybackShell(DesignArtifactRun? run, string? cover, bool hosted)
        => QuickCreationBrowserPlayback.DirectShell(cover, run?.BrowserFilmCover?.Scene > 1,
            hosted && !QuickCreationCatalog.ShowCaptionsByDefault(run?.QuickCreation?.TemplateId));

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (storage.DirectFilms is not { } cos) return;
        await foreach (var job in _jobs.Reader.ReadAllAsync(stoppingToken))
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            deadline.CancelAfter(TimeSpan.FromMinutes(3));
            var ct = deadline.Token;
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                var services = scope.ServiceProvider;
                var db = services.GetRequiredService<MongoDbContext>();
                if (job.SiteOnly)
                {
                    var site = await db.HostedSites.Find(s => s.Id == job.Id && s.OwnerUserId == job.User).FirstOrDefaultAsync(ct);
                    if (site == null || SnapshotVersion(site) != job.Version || SnapshotKey(site) is not { } key)
                        throw new InvalidDataException("托管影片已变更");
                    await SaveAsync(cos, job.Version, ExtractSaved(await storage.TryDownloadBytesAsync(key, ct)), ct);
                    cache.Set("film-delivery:" + job.Version, "ready", TimeSpan.FromHours(12));
                    continue;
                }
                var owned = DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable)
                    & Builders<DesignArtifactRun>.Filter.Where(row => row.Id == job.Id && row.UserId == job.User
                        && row.Status == RunStatuses.Done && row.ArtifactType == DesignArtifactTypes.CodeFilm
                        && row.QuickCreation != null && row.QuickCreation.BrowserFilm);
                var run = await db.DesignArtifactRuns.Find(owned).FirstOrDefaultAsync(ct);
                if (run == null || Version(run) != job.Version || run.BrowserFilmDeliveryVersion == job.Version) continue;

                byte[] bundle;
                try
                {
                    bundle = await services.GetRequiredService<QuickCreationNarrationService>()
                        .ReadPlaybackAsync(run, services.GetRequiredService<IDesignArtifactWorkspaceBroker>(), ct);
                }
                catch (Exception) when (!ct.IsCancellationRequested && run.QuickCreationPublishedSiteId != null
                    && !run.QuickCreationHostedNarrationOverride)
                {
                    // 老片的工作区可能已归档。仅从本人这部已绑定的托管影片中取数据，不沿用其中的脚本。
                    var site = await db.HostedSites.Find(s => s.Id == run.QuickCreationPublishedSiteId
                        && s.OwnerUserId == job.User && s.SourceRef == "code-film:" + job.Id).FirstOrDefaultAsync(ct);
                    if (site == null || SnapshotKey(site) is not { } key) throw;
                    bundle = ExtractSaved(await storage.TryDownloadBytesAsync(key, ct));
                }
                await SaveAsync(cos, job.Version, bundle, ct);
                // 旧任务即使晚于换配音完成，也不能发布给新版。
                var f = Builders<DesignArtifactRun>.Filter;
                var current = owned & f.Eq(r => r.WorkspaceResultSha256, run.WorkspaceResultSha256)
                    & f.Eq(r => r.WorkspaceResultAssetKey, run.WorkspaceResultAssetKey)
                    & (run.QuickCreationNarrationMix == null ? f.Eq(r => r.QuickCreationNarrationMix, null)
                        : f.Eq(r => r.QuickCreationNarrationMix!.Revision, run.QuickCreationNarrationMix.Revision));
                await db.DesignArtifactRuns.UpdateOneAsync(current,
                    Builders<DesignArtifactRun>.Update.Set(r => r.BrowserFilmDeliveryVersion, job.Version), cancellationToken: ct);
                logger.LogInformation("COS 成片副本就绪 run={RunId} version={Version}", job.Id, job.Version[..12]);
            }
            catch (Exception e) when (!stoppingToken.IsCancellationRequested)
            {
                cache.Set("film-delivery:" + job.Version, "failed", TimeSpan.FromSeconds(15));
                logger.LogWarning("COS 成片副本准备失败 run={RunId} type={Error}", job.Id, e.GetType().Name);
            }
            finally { _pending.TryRemove(job.Version, out _); }
        }
    }

    internal static byte[] ExtractSaved(byte[]? html)
    {
        const string marker = "<script type=\"application/json\" id=\"film\">";
        var tag = Encoding.UTF8.GetBytes(HtmlEncoder.Default.Encode(marker));
        var bytes = html.AsSpan();
        var offset = bytes.IndexOf(tag);
        if (offset < 0) throw new InvalidDataException("找不到已保存的影片数据");
        var from = bytes[(offset + tag.Length)..];
        var length = from.IndexOf("&lt;/script&gt;"u8);
        if (length <= 0) throw new InvalidDataException("原影片数据不完整");
        return Encoding.UTF8.GetBytes(WebUtility.HtmlDecode(Encoding.UTF8.GetString(from[..length])));
    }

    internal static async Task SaveAsync(IDirectFilmStorage cos, string version, byte[] bundle, CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(bundle);
        var film = doc.RootElement;
        if (film.GetProperty("version").GetInt32() != 1 || film.GetProperty("scenes").GetArrayLength() == 0)
            throw new InvalidDataException("影片缺少画面");
        using var frames = new MemoryStream();
        using (var writer = new Utf8JsonWriter(frames))
        {
            writer.WriteStartObject();
            foreach (var prop in film.EnumerateObject())
                if (!prop.NameEquals("aac") && !prop.NameEquals("opus")) prop.WriteTo(writer);
            writer.WriteEndObject();
        }
        await cos.SavePartAsync(version, FilmPart.Scenes, frames.ToArray(), ct);
        await cos.SavePartAsync(version, FilmPart.Aac, film.GetProperty("aac").GetBytesFromBase64(), ct);
        await cos.SavePartAsync(version, FilmPart.Opus, film.GetProperty("opus").GetBytesFromBase64(), ct);
    }
}
