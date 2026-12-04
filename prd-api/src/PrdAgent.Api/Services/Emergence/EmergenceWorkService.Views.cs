using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>一件作品现在到哪了。每次从它自己的任务、网页、画布、评审或条目读出来，不存</summary>
public sealed record EmergenceWorkView(
    string Id, string TreeId, string NodeId, string Kind, string Title,
    /* draft 要求已带入，未开始；running 生成中；review 等你确认；done 做好了；failed 需要处理；gone 做好过，后来被删了 */
    string State, string StateLabel, int? Progress, DateTime CreatedAt)
{
    public string? RunId { get; init; }
    public string? SiteId { get; init; }
    public string? EntryId { get; init; }
    public string? StoreId { get; init; }
    public string? StoreName { get; init; }
    public string? WorkspaceId { get; init; }
    public string? SubmissionId { get; init; }
    /// <summary>演示还在定大纲时，大纲任务的编号</summary>
    public string? OutlineRunId { get; init; }
    /// <summary>做出来的样子：海报画好的那张，网页、短片和演示托管时的封面。没有就是空</summary>
    public string? ImageUrl { get; init; }
    /// <summary>没有封面的网页和演示：页面本身，架子上拿它缩成小图</summary>
    public EmergencePage? Page { get; init; }
    /// <summary>短片来自哪个网页、哪一版</summary>
    public EmergenceUpstream? Upstream { get; init; }
    /// <summary>试一次：几件事和结果</summary>
    public List<EmergenceTrialRow>? Rows { get; init; }
    public DateTime? SettledAt { get; init; }
}

/// <summary>和网页托管列表取缩略图用的是同一组字段</summary>
public sealed record EmergencePage(string Id, string SiteUrl, string EntryFile, string? WrappedAssetType, string ContentShape, bool RequiresPreviewBridge);

public sealed record EmergenceUpstream(string? WorkId, string SiteId, string Title, DateTime? VersionAt);

/// <summary>接手页一打开就看到的内容</summary>
public sealed record EmergenceHandoffView(
    EmergenceWorkView Work, string NodeTitle, string? OriginTitle, int Rounds, string Description, string Task, string Audience,
    string? Unknown, List<EmergenceNote> Notes, List<EmergenceRef> Refs, string? LegacyGrounding, string Request);

public sealed partial class EmergenceWorkService
{
    private static readonly string[] RunKinds = { EmergenceWorkKind.Web, EmergenceWorkKind.Video, EmergenceWorkKind.Deck };

    public static string NameOf(string kind) => kind switch
    {
        EmergenceWorkKind.Web => "网页", EmergenceWorkKind.Video => "短片", EmergenceWorkKind.Deck => "演示", EmergenceWorkKind.Poster => "海报",
        EmergenceWorkKind.Plan => "方案", EmergenceWorkKind.Trial => "试一次", _ => "条目",
    };

    /// <summary>开始做了没有：有没有它自己的任务、画布上有没有画过、送没送评审、写没写过结果</summary>
    private async Task<bool> StartedAsync(EmergenceWork work) => work.Kind switch
    {
        EmergenceWorkKind.Trial => EmergenceTrials.Started(work),
        EmergenceWorkKind.Plan => await db.ReviewSubmissions.CountDocumentsAsync(x => x.EmergenceWorkId == work.Id, cancellationToken: CancellationToken.None) > 0,
        EmergenceWorkKind.Poster => work.WorkspaceId != null && await db.ImageGenRuns.CountDocumentsAsync(x => x.OwnerAdminId == work.OwnerId && x.WorkspaceId == work.WorkspaceId, cancellationToken: CancellationToken.None) > 0,
        EmergenceWorkKind.Deck => await db.MdToPptRuns.CountDocumentsAsync(x => x.EmergenceWorkId == work.Id, cancellationToken: CancellationToken.None) > 0,
        _ => (await RunsAsync(new[] { work.Id })).Count > 0,
    };

    // ── 找到它自己的任务 ──

    /// <summary>已经在做或做好的那一次。重复点开始时直接回到它</summary>
    public async Task<DesignArtifactRun?> CurrentRunAsync(string workId) =>
        (await RunsAsync(new[] { workId })).GetValueOrDefault(workId) is { } run && run.Status != RunStatuses.Error && run.Status != RunStatuses.Cancelled ? run : null;

    private async Task<Dictionary<string, DesignArtifactRun>> RunsAsync(IReadOnlyCollection<string> workIds)
    {
        if (workIds.Count == 0) return new();
        var runs = await db.DesignArtifactRuns.Find(Builders<DesignArtifactRun>.Filter.In(x => x.EmergenceWorkId, workIds))
            .Project<DesignArtifactRun>(Builders<DesignArtifactRun>.Projection
                .Include(x => x.Id).Include(x => x.EmergenceWorkId).Include(x => x.Status).Include(x => x.Progress)
                .Include(x => x.ArtifactSiteId).Include(x => x.ProducedArtifactSiteId).Include(x => x.QuickCreationPublishedSiteId).Include(x => x.CreatedAt).Include(x => x.UserId)
                .Include(x => x.QuickCreation!.Trial).Include(x => x.QuickCreation!.Source).Include(x => x.QuickCreation!.SourceVersionAt))
            .ToListAsync(CancellationToken.None);
        return runs.GroupBy(x => x.EmergenceWorkId!).ToDictionary(x => x.Key, x => Latest(x.ToList()));
    }

    /// <summary>
    /// 一件作品做过好几次时看哪一次：正在做的先看；没有在做的看最近做成的，
    /// 做好以后又改了一版没改成，原来那一版还在，不能说成没做成。
    /// </summary>
    public static DesignArtifactRun Latest(IReadOnlyCollection<DesignArtifactRun> runs)
    {
        var newest = runs.OrderByDescending(x => x.CreatedAt).ToList();
        return newest[0].Status is RunStatuses.Error or RunStatuses.Cancelled
            && newest.FirstOrDefault(x => x.Status == RunStatuses.Done && x.QuickCreation?.Trial != true) is { } made ? made : newest[0];
    }

    private static string? SiteOf(DesignArtifactRun run) => run.ArtifactSiteId ?? run.ProducedArtifactSiteId ?? run.QuickCreationPublishedSiteId;

    // ── 状态，只从它们自己的记录推出来 ──

    public static (string State, string Label) WebState(string? runStatus, int progress, bool produced, bool siteExists) => runStatus switch
    {
        RunStatuses.Done when siteExists => ("done", "已做好"),
        RunStatuses.Done when produced => ("gone", "网页已删除，可以重新做"),
        _ => RunState(runStatus, progress),
    };

    /// <summary>短片和演示自己留着成品，托管的那一份删掉也还能打开</summary>
    public static (string State, string Label) MadeState(string? runStatus, int progress, bool trial) =>
        runStatus == RunStatuses.Done ? trial ? ("review", "试看做好了，等你确认") : ("done", "已做好") : RunState(runStatus, progress);

    private static (string State, string Label) RunState(string? runStatus, int progress) => runStatus switch
    {
        null => ("draft", "要求已带入，未开始"),
        RunStatuses.Queued => ("running", "排队中"),
        RunStatuses.Running or RunStatuses.Committing => ("running", $"生成中 {Math.Clamp(progress, 0, 99)}%"),
        RunStatuses.Cancelled => ("failed", "已停下，可以接着做"),
        _ => ("failed", "没有做成，需要处理"),
    };

    /// <summary>演示还没开始生成时，看大纲到哪了</summary>
    public static (string State, string Label) OutlineState(string? outlineStatus) => outlineStatus switch
    {
        null => RunState(null, 0),
        "running" => ("running", "正在列大纲"),
        "done" => ("review", "大纲列好了，等你确认"),
        _ => ("failed", "大纲没有列成，需要处理"),
    };

    /// <summary>画过的图还在就是做好了；图都删了、画布也删了，说清楚</summary>
    public static (string State, string Label) PosterState(bool boardExists, bool drawing, bool hasImage, ImageGenRunStatus? last, bool everMade) =>
        !boardExists ? ("gone", "画布已删除，再点一次会另开一块")
        : drawing ? ("running", "正在画")
        : hasImage ? ("done", "已做好")
        : everMade ? ("gone", "画好的图已删除，可以重新画")
        : last == null ? RunState(null, 0)
        : last == ImageGenRunStatus.Cancelled ? ("failed", "已停下，可以接着画") : ("failed", "没有画成，需要处理");

    /// <summary>方案的状态就是评审的状态。排队的要有人打开评审页才会开始，照实说</summary>
    public static (string State, string Label) PlanState(string? reviewStatus, int? score, bool? passed) => reviewStatus switch
    {
        null => ("draft", "写好了，还没送评审"),
        ReviewStatuses.Queued => ("review", "已送评审，打开就开始"),
        ReviewStatuses.Running => ("running", "评审中"),
        // 没通过的还要用户改了再送，和「等你确认」一样提示
        ReviewStatuses.Done => (passed == false ? "review" : "done", $"评审{(passed == true ? "通过" : "没通过")}{(score is { } n ? $"，{n} 分" : string.Empty)}"),
        _ => ("failed", "评审没有完成，可以重来"),
    };

    // ── 读 ──

    public async Task<List<EmergenceWorkView>> ViewAsync(IReadOnlyCollection<EmergenceWork> works)
    {
        List<string> Ids(params string[] kinds) => works.Where(x => kinds.Contains(x.Kind)).Select(x => x.Id).ToList();
        var runs = await RunsAsync(Ids(RunKinds));
        var siteIds = runs.Values.SelectMany(x => new[] { SiteOf(x), x.QuickCreation?.Source is { Kind: "site" } source ? source.Id : null }).OfType<string>().Distinct().ToList();
        var sites = siteIds.Count == 0 ? new Dictionary<string, SiteRow>()
            : (await db.HostedSites.Find(Builders<HostedSite>.Filter.In(x => x.Id, siteIds)).Project<HostedSite>(Builders<HostedSite>.Projection.Include(x => x.Id).Include(x => x.Title).Include(x => x.ContentVersion).Include(x => x.CoverImageUrl)
                .Include(x => x.SiteUrl).Include(x => x.EntryFile).Include(x => x.WrappedAssetType).Include(x => x.Files)).ToListAsync(CancellationToken.None))
                .ToDictionary(x => x.Id, x => new SiteRow(x.Id, x.Title, x.ContentVersion) { Cover = x.CoverImageUrl, Page = PageOf(x) });
        var outlines = await OutlinesAsync(Ids(EmergenceWorkKind.Deck));
        var posters = await PostersAsync(works.Where(x => x.Kind == EmergenceWorkKind.Poster && x.WorkspaceId != null).ToList());
        var reviews = await ReviewsAsync(Ids(EmergenceWorkKind.Plan));
        var (entries, stores) = await EntriesAsync(works.Select(x => x.EntryId).OfType<string>().ToList());
        // 还没开始的短片，来自同一条方向做好的那张网页
        var webs = await UpstreamsAsync(works.Where(x => x.Kind == EmergenceWorkKind.Video && !runs.ContainsKey(x.Id)).ToList());

        // 正在重做的也显示原来那张，好过又变回图标
        string? CoverOf(DesignArtifactRun? run) => run != null && SiteOf(run) is { } made && sites.GetValueOrDefault(made)?.Cover is { Length: > 0 } cover ? cover : null;
        EmergencePage? PageFor(DesignArtifactRun? run) => run != null && CoverOf(run) == null && SiteOf(run) is { } made ? sites.GetValueOrDefault(made)?.Page : null;
        return works.OrderBy(x => x.CreatedAt).Select(work =>
        {
            EmergenceWorkView View((string State, string Label) at, int? progress = null) =>
                new(work.Id, work.TreeId, work.NodeId, work.Kind, work.Title, at.State, at.Label, progress, work.CreatedAt);
            var run = runs.GetValueOrDefault(work.Id);
            switch (work.Kind)
            {
                case EmergenceWorkKind.Knowledge:
                    var storeId = work.EntryId != null ? entries.GetValueOrDefault(work.EntryId) : null;
                    var storeName = storeId != null ? stores.GetValueOrDefault(storeId) : null;
                    return View(storeId == null ? ("gone", "条目已删除，再点一次会重新存") : ("done", $"已存入「{storeName}」"))
                        with { EntryId = storeId == null ? null : work.EntryId, StoreId = storeId, StoreName = storeName };
                case EmergenceWorkKind.Trial:
                    return View(EmergenceTrials.StateOf(work)) with { Rows = work.Rows, SettledAt = work.SettledAt };
                case EmergenceWorkKind.Plan:
                    var review = reviews.GetValueOrDefault(work.Id);
                    return View(PlanState(review?.Status, review?.Score, review?.Passed)) with { SubmissionId = review?.Id };
                case EmergenceWorkKind.Poster:
                    var poster = work.WorkspaceId == null ? null : posters.GetValueOrDefault(work.WorkspaceId);
                    return View(work.WorkspaceId == null ? RunState(null, 0) : PosterState(poster?.Exists == true, poster?.Drawing == true, poster?.ImageUrl != null, poster?.Last, poster?.EverMade == true))
                        with { WorkspaceId = poster?.Exists == true ? work.WorkspaceId : null, ImageUrl = poster?.ImageUrl };
                case EmergenceWorkKind.Deck:
                    var outline = outlines.GetValueOrDefault(work.Id);
                    if (run != null) return View(MadeState(run.Status, run.Progress, false), run.Progress) with { OutlineRunId = outline?.Status == "done" ? outline.Id : null, RunId = run.Id, SiteId = SiteOf(run) is { } deckSite && sites.ContainsKey(deckSite) ? deckSite : null, ImageUrl = CoverOf(run), Page = PageFor(run) };
                    return View(OutlineState(outline?.Status)) with { OutlineRunId = outline?.Id };
                case EmergenceWorkKind.Video:
                    var from = run == null ? webs.GetValueOrDefault(work.NodeId)
                        : run.QuickCreation?.Source is { Kind: "site" } source ? new EmergenceUpstream(sites.ContainsKey(source.Id) ? EmergenceHandoff.WorkId(work.NodeId, EmergenceWorkKind.Web) : null, source.Id, source.Title, run.QuickCreation.SourceVersionAt) : null;
                    return View(MadeState(run?.Status, run?.Progress ?? 0, run?.QuickCreation?.Trial == true), run?.Progress)
                        with { RunId = run?.Id, SiteId = run != null && SiteOf(run) is { } filmSite && sites.ContainsKey(filmSite) ? filmSite : null, Upstream = from, ImageUrl = CoverOf(run) };
                default:
                    var siteId = run == null ? null : SiteOf(run);
                    var web = WebState(run?.Status, run?.Progress ?? 0, siteId != null, siteId != null && sites.ContainsKey(siteId));
                    return View(web, run?.Progress) with { RunId = run?.Id, SiteId = web.State == "done" ? siteId : null, ImageUrl = CoverOf(run), Page = PageFor(run) };
            }
        }).ToList();
    }

    /// <summary>封面先用哪种：海报和页面一眼看得懂，短片的封面往往只是一帧，放最后</summary>
    private static readonly string[] CoverKinds = { EmergenceWorkKind.Poster, EmergenceWorkKind.Web, EmergenceWorkKind.Deck, EmergenceWorkKind.Video };

    /// <summary>一次涌现的封面用哪一件：看得到样子的里面按种类挑，同一种用最近做的</summary>
    public static EmergenceWorkView? CoverFor(IEnumerable<EmergenceWorkView> works) =>
        works.Where(x => x.ImageUrl != null || x.Page != null).OrderBy(x => Array.IndexOf(CoverKinds, x.Kind) is var at and >= 0 ? at : CoverKinds.Length).ThenByDescending(x => x.CreatedAt).FirstOrDefault();

    public static EmergencePage? PageOf(HostedSite site) => string.IsNullOrWhiteSpace(site.SiteUrl) ? null
        : new(site.Id, site.SiteUrl, site.EntryFile, site.WrappedAssetType, HostedSiteContentShapeRules.Resolve(site), site.RequiresPreviewBridge);

    private sealed record SiteRow(string Id, string Title, DateTime ContentVersion) { public string? Cover { get; init; } public EmergencePage? Page { get; init; } }
    private sealed record OutlineRow(string Id, string? WorkId, string Status, DateTime CreatedAt);
    private sealed record PosterRow(bool Exists, bool Drawing, string? ImageUrl, ImageGenRunStatus? Last, bool EverMade);
    private sealed record ReviewRow(string Id, string? WorkId, string Status, string? ResultId, bool? Passed) { public int? Score { get; init; } }

    /// <summary>同一条方向做好的网页，短片从它来</summary>
    public async Task<EmergenceUpstream?> UpstreamAsync(EmergenceWork video) => (await UpstreamsAsync(new[] { video })).GetValueOrDefault(video.NodeId);

    private async Task<Dictionary<string, EmergenceUpstream>> UpstreamsAsync(IReadOnlyCollection<EmergenceWork> videos)
    {
        var webs = videos.ToDictionary(x => EmergenceHandoff.WorkId(x.NodeId, EmergenceWorkKind.Web), x => x.NodeId);
        var runs = (await RunsAsync(webs.Keys)).Values.Where(x => x.Status == RunStatuses.Done && SiteOf(x) != null).ToDictionary(x => SiteOf(x)!, x => x.EmergenceWorkId!);
        if (runs.Count == 0) return new();
        var sites = await db.HostedSites.Find(Builders<HostedSite>.Filter.In(x => x.Id, runs.Keys)).Project(x => new SiteRow(x.Id, x.Title, x.ContentVersion)).ToListAsync(CancellationToken.None);
        return sites.ToDictionary(x => webs[runs[x.Id]], x => new EmergenceUpstream(runs[x.Id], x.Id, x.Title, x.ContentVersion));
    }

    private async Task<Dictionary<string, OutlineRow>> OutlinesAsync(IReadOnlyCollection<string> workIds) => workIds.Count == 0 ? new()
        : (await db.MdToPptRuns.Find(Builders<MdToPptRun>.Filter.In(x => x.EmergenceWorkId, workIds) & Builders<MdToPptRun>.Filter.Eq(x => x.Op, "outline"))
            .Project(x => new OutlineRow(x.Id, x.EmergenceWorkId, x.Status, x.CreatedAt)).ToListAsync(CancellationToken.None))
            .GroupBy(x => x.WorkId!).ToDictionary(x => x.Key, x => x.OrderByDescending(r => r.CreatedAt).First());

    private async Task<Dictionary<string, PosterRow>> PostersAsync(IReadOnlyCollection<EmergenceWork> works)
    {
        if (works.Count == 0) return new();
        var boards = works.Select(x => x.WorkspaceId!).ToList();
        var owners = works.Select(x => x.OwnerId).Distinct().ToList();
        var alive = (await db.ImageMasterWorkspaces.Find(Builders<ImageMasterWorkspace>.Filter.In(x => x.Id, boards)).Project(x => x.Id).ToListAsync(CancellationToken.None)).ToHashSet();
        var runs = (await db.ImageGenRuns.Find(Builders<ImageGenRun>.Filter.In(x => x.OwnerAdminId, owners) & Builders<ImageGenRun>.Filter.In(x => x.WorkspaceId, boards))
            .Project<ImageGenRun>(Builders<ImageGenRun>.Projection.Include(x => x.Id).Include(x => x.WorkspaceId).Include(x => x.Status).Include(x => x.CreatedAt).Include(x => x.AppCallerCode).Include(x => x.LogicalModelPublicId))
            .ToListAsync(CancellationToken.None)).Where(x => !ImageGenRunWorker.IsLayeringRun(x)).ToList();
        var runIds = runs.Select(x => x.Id).ToList();
        var drawn = (await db.ImageGenRunItems.Find(Builders<ImageGenRunItem>.Filter.In(x => x.RunId, runIds) & Builders<ImageGenRunItem>.Filter.Eq(x => x.Status, ImageGenRunItemStatus.Done))
            .Project(x => x.Url).ToListAsync(CancellationToken.None)).OfType<string>().ToHashSet();
        // 用户传上去的参考图也在这里，只认这几次画出来的
        var images = (await PicturesAsync(boards)).Where(x => Drawn(x, drawn)).ToLookup(x => x.WorkspaceId!, x => x.Url);
        return boards.ToDictionary(x => x, board =>
        {
            var mine = runs.Where(x => x.WorkspaceId == board).OrderByDescending(x => x.CreatedAt).ToList();
            return new PosterRow(alive.Contains(board), mine.Any(x => x.Status is ImageGenRunStatus.Queued or ImageGenRunStatus.ScopedQueued or ImageGenRunStatus.Running),
                images[board].FirstOrDefault(), mine.FirstOrDefault()?.Status, mine.Any(x => x.Status == ImageGenRunStatus.Completed));
        });
    }

    /// <summary>画布上的图，新的在前。只取认图要用的几项</summary>
    private Task<List<ImageAsset>> PicturesAsync(IEnumerable<string> boards) =>
        db.ImageAssets.Find(Builders<ImageAsset>.Filter.In(x => x.WorkspaceId, boards)).SortByDescending(x => x.CreatedAt).Project<ImageAsset>(Builders<ImageAsset>.Projection
            .Include(x => x.WorkspaceId).Include(x => x.Url).Include(x => x.OriginalUrl).Include(x => x.Sha256).Include(x => x.DisplaySha256).Include(x => x.OriginalSha256)).ToListAsync(CancellationToken.None);

    private static bool Drawn(ImageAsset asset, IReadOnlySet<string> urls) => urls.Contains(asset.Url) || asset.OriginalUrl != null && urls.Contains(asset.OriginalUrl);

    /// <summary>给的参考图里，有没有这块画布之前画出来的。有就是拿着图继续改；用户自己传的品牌图、风格图不算</summary>
    public static bool ContinuesDrawing(IEnumerable<string?> references, IEnumerable<ImageAsset> drawn)
    {
        var known = drawn.SelectMany(x => new[] { x.Sha256, x.DisplaySha256, x.OriginalSha256, x.Url, x.OriginalUrl }).Where(x => !string.IsNullOrWhiteSpace(x)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        return references.Any(x => !string.IsNullOrWhiteSpace(x) && known.Contains(x.Trim()));
    }

    private async Task<List<ImageAsset>> DrawnAsync(string boardId, string ownerId)
    {
        var runIds = await db.ImageGenRuns.Find(x => x.OwnerAdminId == ownerId && x.WorkspaceId == boardId).Project(x => x.Id).ToListAsync(CancellationToken.None);
        var urls = (await db.ImageGenRunItems.Find(Builders<ImageGenRunItem>.Filter.In(x => x.RunId, runIds) & Builders<ImageGenRunItem>.Filter.Eq(x => x.Status, ImageGenRunItemStatus.Done))
            .Project(x => x.Url).ToListAsync(CancellationToken.None)).OfType<string>().ToHashSet();
        return urls.Count == 0 ? new() : (await PicturesAsync(new[] { boardId })).Where(x => Drawn(x, urls)).ToList();
    }

    private async Task<Dictionary<string, ReviewRow>> ReviewsAsync(IReadOnlyCollection<string> workIds)
    {
        if (workIds.Count == 0) return new();
        var rows = await db.ReviewSubmissions.Find(Builders<ReviewSubmission>.Filter.In(x => x.EmergenceWorkId, workIds))
            .Project(x => new ReviewRow(x.Id, x.EmergenceWorkId, x.Status, x.ResultId, x.IsPassed)).ToListAsync(CancellationToken.None);
        var resultIds = rows.Select(x => x.ResultId).OfType<string>().ToList();
        var scores = resultIds.Count == 0 ? new Dictionary<string, int>()
            : (await db.ReviewResults.Find(Builders<ReviewResult>.Filter.In(x => x.Id, resultIds)).Project(x => new { x.Id, x.TotalScore }).ToListAsync(CancellationToken.None)).ToDictionary(x => x.Id, x => x.TotalScore);
        return rows.ToDictionary(x => x.WorkId!, x => x with { Score = x.ResultId != null && scores.TryGetValue(x.ResultId, out var n) ? n : null });
    }

    private async Task<(Dictionary<string, string> Entries, Dictionary<string, string> Stores)> EntriesAsync(IReadOnlyCollection<string> entryIds)
    {
        if (entryIds.Count == 0) return (new(), new());
        var entries = (await db.DocumentEntries.Find(Builders<DocumentEntry>.Filter.In(x => x.Id, entryIds)).Project(x => new { x.Id, x.StoreId }).ToListAsync(CancellationToken.None)).ToDictionary(x => x.Id, x => x.StoreId);
        var stores = await db.DocumentStores.Find(Builders<DocumentStore>.Filter.In(x => x.Id, entries.Values.Distinct())).Project(x => new { x.Id, x.Name }).ToListAsync(CancellationToken.None);
        return (entries, stores.ToDictionary(x => x.Id, x => x.Name));
    }

    public async Task<EmergenceHandoffView> HandoffAsync(EmergenceWork work, string readerId)
    {
        await RefreshDraftAsync(work);
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId).FirstOrDefaultAsync(CancellationToken.None);
        var nodes = tree == null ? new List<EmergenceNode>()
            : await db.EmergenceNodes.Find(x => x.TreeId == tree.Id && (x.Id == work.NodeId || x.NodeType == EmergenceNodeType.Seed)).ToListAsync(CancellationToken.None);
        var rounds = tree == null ? 0
            : (int)await db.EmergenceMessages.CountDocumentsAsync(x => x.TreeId == tree.Id && x.Role == EmergenceMessageRole.User, cancellationToken: CancellationToken.None);
        return new((await ViewAsync(new[] { work }))[0], nodes.FirstOrDefault(x => x.Id == work.NodeId)?.Title ?? work.Title,
            EmergenceTreeRules.Origin(nodes)?.Title, rounds, work.Description, work.Task, work.Audience, work.Unknown, work.Notes,
            tree == null ? EmergenceMaterialService.Redact(work.Refs, new Dictionary<string, LoadedMaterial>()) : await ReadableAsync(tree, readerId, work.Refs),
            work.LegacyGrounding, EmergenceHandoff.Request(work));
    }
}
