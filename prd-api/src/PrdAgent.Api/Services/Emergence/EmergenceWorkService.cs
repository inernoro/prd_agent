using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>一件作品现在到哪了。每次从它自己的任务、网页或条目读出来，不存</summary>
public sealed record EmergenceWorkView(
    string Id, string TreeId, string NodeId, string Kind, string Title,
    /* draft 要求已带入，未开始；running 生成中；done 做好了；failed 需要处理；gone 做好过，后来被删了 */
    string State, string StateLabel, int? Progress,
    string? RunId, string? SiteId, string? EntryId, string? StoreId, string? StoreName, DateTime CreatedAt);

/// <summary>接手页一打开就看到的内容</summary>
public sealed record EmergenceHandoffView(
    EmergenceWorkView Work, string NodeTitle, string? OriginTitle, int Rounds, string Description, string Task, string Audience,
    string? Unknown, List<EmergenceRef> Refs, string? LegacyGrounding, string Request);

public sealed class EmergenceWorkException(string message) : Exception(message);

/// <summary>把方向交给别的智能体，再把做出来的东西收回到这条方向下面</summary>
public sealed class EmergenceWorkService(
    MongoDbContext db, EmergenceMaterialService materials, EntryContentWriteService entryWriter, IUserService users, ILogger<EmergenceWorkService> logger)
{
    /// <summary>打开已有的，或者新建一件。同一条方向同一种作品连点多少次都是同一件</summary>
    public async Task<EmergenceWork> GetOrCreateAsync(EmergenceTree tree, EmergenceNode node, string kind)
    {
        var id = EmergenceHandoff.WorkId(node.Id, kind);
        var work = await db.EmergenceWorks.Find(x => x.Id == id).FirstOrDefaultAsync(CancellationToken.None);
        if (work == null)
        {
            work = Freeze(new EmergenceWork { Id = id, TreeId = tree.Id, NodeId = node.Id, OwnerId = tree.OwnerId, Kind = kind }, node);
            try { await db.EmergenceWorks.InsertOneAsync(work, cancellationToken: CancellationToken.None); }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            { work = await db.EmergenceWorks.Find(x => x.Id == id).SingleAsync(CancellationToken.None); }
        }
        else if (kind == EmergenceWorkKind.Web && (await LatestRunsAsync(new[] { work.Id })).Count == 0)
        {
            // 还没开始做，就用方向上最新的内容；一旦开始，之后改方向不影响它
            Freeze(work, node);
            await db.EmergenceWorks.ReplaceOneAsync(x => x.Id == id, work, cancellationToken: CancellationToken.None);
        }
        if (kind == EmergenceWorkKind.Knowledge) await EnsureEntryAsync(tree, work, node);
        return work;
    }

    private static EmergenceWork Freeze(EmergenceWork work, EmergenceNode node)
    {
        work.Title = node.Title;
        work.Description = node.Description;
        work.Task = string.IsNullOrWhiteSpace(node.Task) ? node.TechPlan ?? node.Description : node.Task;
        work.Audience = node.Audience ?? string.Empty;
        work.Unknown = string.IsNullOrWhiteSpace(node.Unknown)
            ? string.Join("；", node.BridgeAssumptions.Concat(node.MissingCapabilities)) is { Length: > 0 } legacy ? legacy : null
            : node.Unknown;
        work.Refs = node.Refs;
        work.LegacyGrounding = node.Refs.Count == 0 ? node.GroundingContent : null;
        work.UpdatedAt = DateTime.UtcNow;
        return work;
    }

    // ── 知识条目 ──

    private async Task EnsureEntryAsync(EmergenceTree tree, EmergenceWork work, EmergenceNode node)
    {
        var entryId = work.EntryId ?? work.Id;
        var existing = await db.DocumentEntries.Find(x => x.Id == entryId).FirstOrDefaultAsync(CancellationToken.None);
        if (existing != null && !string.IsNullOrEmpty(existing.DocumentId))
        {
            if (work.EntryId == null || work.StoreId != existing.StoreId) await BindEntryAsync(work, existing.Id, existing.StoreId);
            return;
        }
        var store = await DefaultStoreAsync(work);
        var (name, _) = await ActorAsync(work.OwnerId);
        if (existing == null)
        {
            // 条目被删过的，重新存一篇新的，不去动回收站里的那篇
            if (await db.DocumentEntriesIncludingTrash.CountDocumentsAsync(x => x.Id == entryId, cancellationToken: CancellationToken.None) > 0)
                entryId = Guid.NewGuid().ToString("N");
            Freeze(work, node);
            existing = new DocumentEntry
            {
                Id = entryId, StoreId = store.Id, Title = work.Title, Summary = EmergencePrompts.Clip(work.Description, 200),
                SourceType = DocumentSourceType.Upload, ContentType = "text/markdown",
                Metadata = new Dictionary<string, string>
                {
                    [EmergenceHandoff.EntryMetadata.WorkId] = work.Id,
                    [EmergenceHandoff.EntryMetadata.TreeId] = tree.Id,
                    [EmergenceHandoff.EntryMetadata.NodeId] = node.Id,
                },
                CreatedBy = work.OwnerId, CreatedByName = name, UpdatedBy = work.OwnerId, UpdatedByName = name, LastChangedAt = DateTime.UtcNow,
            };
            try
            {
                await db.DocumentEntries.InsertOneAsync(existing, cancellationToken: CancellationToken.None);
                await db.DocumentStores.UpdateOneAsync(x => x.Id == store.Id,
                    Builders<DocumentStore>.Update.Inc(x => x.DocumentCount, 1).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // 连点两次：另一次已经在写，用它的
                existing = await db.DocumentEntries.Find(x => x.Id == entryId).SingleAsync(CancellationToken.None);
                await BindEntryAsync(work, existing.Id, existing.StoreId);
                return;
            }
        }
        await entryWriter.WriteAsync(existing, store, EmergenceHandoff.EntryBody(work), work.OwnerId, name, DocumentVersionSource.Edit);
        work.EntryId = existing.Id; work.StoreId = store.Id;
        await db.EmergenceWorks.ReplaceOneAsync(x => x.Id == work.Id, work, cancellationToken: CancellationToken.None);
        logger.LogInformation("[emergence] direction saved as entry work={WorkId} entry={EntryId} store={StoreId}", work.Id, existing.Id, store.Id);
    }

    private async Task BindEntryAsync(EmergenceWork work, string entryId, string storeId)
    {
        work.EntryId = entryId; work.StoreId = storeId;
        await db.EmergenceWorks.UpdateOneAsync(x => x.Id == work.Id,
            Builders<EmergenceWork>.Update.Set(x => x.EntryId, entryId).Set(x => x.StoreId, storeId), cancellationToken: CancellationToken.None);
    }

    /// <summary>
    /// 一点就存，所以默认只存进只有自己看得到的库：上次自己选过的，或者材料所在的，
    /// 都没有就用「涌现的方向」。要给别人看，由用户打开条目换库。
    /// </summary>
    private async Task<DocumentStore> DefaultStoreAsync(EmergenceWork work)
    {
        var last = await db.EmergenceWorks.Find(x => x.OwnerId == work.OwnerId && x.Kind == EmergenceWorkKind.Knowledge && x.StoreId != null && x.Id != work.Id)
            .SortByDescending(x => x.UpdatedAt).FirstOrDefaultAsync(CancellationToken.None);
        var materialIds = work.Refs.Select(x => x.MaterialId).ToList();
        var materialStores = (await db.EmergenceMaterials.Find(x => x.TreeId == work.TreeId && materialIds.Contains(x.Id)).SortBy(x => x.Order)
            .ToListAsync(CancellationToken.None)).Select(x => x.StoreId);
        foreach (var id in new[] { last?.StoreId }.Concat(materialStores).OfType<string>().Distinct())
            if (await db.DocumentStores.Find(x => x.Id == id && x.OwnerId == work.OwnerId).FirstOrDefaultAsync(CancellationToken.None) is { } store
                && IsPrivate(store)) return store;

        var ownId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"document-store:emergence:{work.OwnerId}"))).ToLowerInvariant()[..32];
        // 这个库被用户扔进回收站了，不去动它，另建一个
        if (await db.DocumentStores.CountDocumentsAsync(x => x.Id == ownId, cancellationToken: CancellationToken.None) == 0
            && await db.DocumentStoresIncludingTrash.CountDocumentsAsync(x => x.Id == ownId, cancellationToken: CancellationToken.None) > 0)
            ownId = Guid.NewGuid().ToString("N");
        return await db.DocumentStores.FindOneAndUpdateAsync<DocumentStore>(x => x.Id == ownId,
            Builders<DocumentStore>.Update.SetOnInsert(x => x.Name, "涌现的方向").SetOnInsert(x => x.Description, "从涌现探索存下来的方向")
                .SetOnInsert(x => x.OwnerId, work.OwnerId).SetOnInsert(x => x.IsPublic, false)
                .SetOnInsert(x => x.CreatedAt, DateTime.UtcNow).Set(x => x.UpdatedAt, DateTime.UtcNow),
            new FindOneAndUpdateOptions<DocumentStore> { IsUpsert = true, ReturnDocument = ReturnDocument.After }, CancellationToken.None);
    }

    private static bool IsPrivate(DocumentStore store) =>
        !store.IsPublic && store.SharedTeamIds is not { Count: > 0 } && string.IsNullOrEmpty(store.PmProjectId)
        && string.IsNullOrEmpty(store.ProductKnowledgeRef) && string.IsNullOrEmpty(store.ShituCategoryRef) && string.IsNullOrEmpty(store.TemplateKey);

    /// <summary>条目换一个知识库。只换到自己的库，别人能不能看由那个库决定</summary>
    public async Task<EmergenceWork> ChangeStoreAsync(EmergenceWork work, string storeId)
    {
        var entry = work.EntryId == null ? null : await db.DocumentEntries.Find(x => x.Id == work.EntryId).FirstOrDefaultAsync(CancellationToken.None);
        if (entry == null) throw new EmergenceWorkException("这篇条目已经不在了，回到方向再存一次。");
        if (entry.StoreId == storeId) return work;
        var from = await db.DocumentStores.Find(x => x.Id == entry.StoreId && x.OwnerId == work.OwnerId).FirstOrDefaultAsync(CancellationToken.None);
        var to = await db.DocumentStores.Find(x => x.Id == storeId && x.OwnerId == work.OwnerId).FirstOrDefaultAsync(CancellationToken.None);
        if (from == null || to == null || !string.IsNullOrEmpty(to.TemplateKey)) throw new EmergenceWorkException("只能换到你自己建的知识库。");
        var moved = await db.DocumentEntries.UpdateOneAsync(x => x.Id == entry.Id && x.StoreId == from.Id,
            Builders<DocumentEntry>.Update.Set(x => x.StoreId, to.Id).Set(x => x.ParentId, null).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        if (moved.ModifiedCount == 0) throw new EmergenceWorkException("条目刚刚被改过，刷新后再换。");
        // 版本、划词评论和检索切块都记着所在的库，要跟着走
        await db.DocumentEntryVersions.UpdateManyAsync(x => x.EntryId == entry.Id, Builders<DocumentEntryVersion>.Update.Set(x => x.StoreId, to.Id), cancellationToken: CancellationToken.None);
        await db.DocumentInlineComments.UpdateManyAsync(x => x.EntryId == entry.Id, Builders<DocumentInlineComment>.Update.Set(x => x.StoreId, to.Id), cancellationToken: CancellationToken.None);
        await db.DocumentEmbeddings.UpdateManyAsync(x => x.EntryId == entry.Id, Builders<DocumentEmbedding>.Update.Set(x => x.StoreId, to.Id), cancellationToken: CancellationToken.None);
        await db.DocumentStores.UpdateOneAsync(x => x.Id == from.Id, Builders<DocumentStore>.Update.Inc(x => x.DocumentCount, -1).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        await db.DocumentStores.UpdateOneAsync(x => x.Id == to.Id, Builders<DocumentStore>.Update.Inc(x => x.DocumentCount, 1).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        work.StoreId = to.Id; work.UpdatedAt = DateTime.UtcNow;
        await db.EmergenceWorks.UpdateOneAsync(x => x.Id == work.Id,
            Builders<EmergenceWork>.Update.Set(x => x.StoreId, to.Id).Set(x => x.UpdatedAt, work.UpdatedAt), cancellationToken: CancellationToken.None);
        return work;
    }

    // ── 网页 ──

    /// <summary>
    /// 开始做网页：交代写进要求，材料只放原文，两份分开。材料按此刻的权限重新核对，
    /// 已经看不到的原文不带出去。
    /// </summary>
    public async Task<(EmergenceWork Work, DesignUploadedSource Source)> PrepareWebAsync(string workId, string userId)
    {
        var work = await db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId && x.Kind == EmergenceWorkKind.Web).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new EmergenceWorkException("从涌现带来的内容已经不在了，回到方向重新点一次「网页」。");
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId && x.OwnerId == userId).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new EmergenceWorkException("这次涌现已经被删除，方向带不过来了。");
        var readable = await ReadableAsync(tree, userId, work.Refs);
        if (work.Refs.Count > 0 && readable.All(x => x.Quote.Length == 0))
            throw new EmergenceWorkException("这条方向引用的原文，你现在都没有权限查看，不能用它们做网页。");
        return (work, EmergenceHandoff.Material(work, readable.Where(x => x.Quote.Length > 0).ToList()));
    }

    /// <summary>已经在做或做好的那一次。重复点开始时直接回到它</summary>
    public async Task<DesignArtifactRun?> CurrentRunAsync(string workId) =>
        (await LatestRunsAsync(new[] { workId })).GetValueOrDefault(workId) is { } run && run.Status != RunStatuses.Error && run.Status != RunStatuses.Cancelled ? run : null;

    private async Task<Dictionary<string, DesignArtifactRun>> LatestRunsAsync(IReadOnlyCollection<string> workIds)
    {
        if (workIds.Count == 0) return new();
        var runs = await db.DesignArtifactRuns.Find(Builders<DesignArtifactRun>.Filter.In(x => x.EmergenceWorkId, workIds))
            .Project<DesignArtifactRun>(Builders<DesignArtifactRun>.Projection
                .Include(x => x.Id).Include(x => x.EmergenceWorkId).Include(x => x.Status).Include(x => x.Progress)
                .Include(x => x.ArtifactSiteId).Include(x => x.ProducedArtifactSiteId).Include(x => x.CreatedAt).Include(x => x.UserId))
            .ToListAsync(CancellationToken.None);
        return runs.GroupBy(x => x.EmergenceWorkId!).ToDictionary(x => x.Key, x => x.OrderByDescending(r => r.CreatedAt).First());
    }

    // ── 读 ──

    public async Task<List<EmergenceWorkView>> ViewAsync(IReadOnlyCollection<EmergenceWork> works)
    {
        var runs = await LatestRunsAsync(works.Where(x => x.Kind == EmergenceWorkKind.Web).Select(x => x.Id).ToList());
        var siteIds = runs.Values.Select(SiteOf).OfType<string>().ToList();
        var sites = siteIds.Count == 0 ? new HashSet<string>()
            : (await db.HostedSites.Find(Builders<HostedSite>.Filter.In(x => x.Id, siteIds)).Project(x => x.Id).ToListAsync(CancellationToken.None)).ToHashSet();
        var entryIds = works.Select(x => x.EntryId).OfType<string>().ToList();
        var entries = entryIds.Count == 0 ? new Dictionary<string, string>()
            : (await db.DocumentEntries.Find(Builders<DocumentEntry>.Filter.In(x => x.Id, entryIds)).Project(x => new { x.Id, x.StoreId }).ToListAsync(CancellationToken.None))
                .ToDictionary(x => x.Id, x => x.StoreId);
        var storeIds = entries.Values.Distinct().ToList();
        var stores = storeIds.Count == 0 ? new Dictionary<string, string>()
            : (await db.DocumentStores.Find(Builders<DocumentStore>.Filter.In(x => x.Id, storeIds)).Project(x => new { x.Id, x.Name }).ToListAsync(CancellationToken.None))
                .ToDictionary(x => x.Id, x => x.Name);
        return works.OrderBy(x => x.CreatedAt).Select(work =>
        {
            if (work.Kind == EmergenceWorkKind.Knowledge)
            {
                var storeId = work.EntryId != null ? entries.GetValueOrDefault(work.EntryId) : null;
                var storeName = storeId != null ? stores.GetValueOrDefault(storeId) : null;
                return View(work, storeId == null ? "gone" : "done", storeId == null ? "条目已删除，再点一次会重新存" : $"已存入「{storeName}」", storeId: storeId, storeName: storeName);
            }
            var run = runs.GetValueOrDefault(work.Id);
            var siteId = run == null ? null : SiteOf(run);
            var (state, label) = WebState(run?.Status, run?.Progress ?? 0, siteId != null, siteId != null && sites.Contains(siteId));
            return View(work, state, label, run?.Progress, run?.Id, state == "done" ? siteId : null);
        }).ToList();

        static string? SiteOf(DesignArtifactRun run) => run.ArtifactSiteId ?? run.ProducedArtifactSiteId;
        static EmergenceWorkView View(EmergenceWork work, string state, string label, int? progress = null, string? runId = null, string? siteId = null,
            string? storeId = null, string? storeName = null) =>
            new(work.Id, work.TreeId, work.NodeId, work.Kind, work.Title, state, label, progress, runId, siteId, storeId == null ? null : work.EntryId, storeId, storeName, work.CreatedAt);
    }

    /// <summary>网页作品的状态只从生成任务和网页本身推出来</summary>
    public static (string State, string Label) WebState(string? runStatus, int progress, bool produced, bool siteExists) => runStatus switch
    {
        null => ("draft", "要求已带入，未开始"),
        RunStatuses.Queued => ("running", "排队中"),
        RunStatuses.Running or RunStatuses.Committing => ("running", $"生成中 {Math.Clamp(progress, 0, 99)}%"),
        RunStatuses.Done when siteExists => ("done", "已做好"),
        RunStatuses.Done when produced => ("gone", "网页已删除，可以重新做"),
        RunStatuses.Cancelled => ("failed", "已停下，可以接着做"),
        _ => ("failed", "没有做成，需要处理"),
    };

    public async Task<EmergenceHandoffView> HandoffAsync(EmergenceWork work, string readerId)
    {
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId).FirstOrDefaultAsync(CancellationToken.None);
        var nodes = tree == null ? new List<EmergenceNode>()
            : await db.EmergenceNodes.Find(x => x.TreeId == tree.Id && (x.Id == work.NodeId || x.NodeType == EmergenceNodeType.Seed)).ToListAsync(CancellationToken.None);
        var rounds = tree == null ? 0
            : (int)await db.EmergenceMessages.CountDocumentsAsync(x => x.TreeId == tree.Id && x.Role == EmergenceMessageRole.User, cancellationToken: CancellationToken.None);
        return new((await ViewAsync(new[] { work }))[0], nodes.FirstOrDefault(x => x.Id == work.NodeId)?.Title ?? work.Title,
            EmergenceTreeRules.Origin(nodes)?.Title, rounds, work.Description, work.Task, work.Audience, work.Unknown,
            tree == null ? EmergenceMaterialService.Redact(work.Refs, new Dictionary<string, LoadedMaterial>()) : await ReadableAsync(tree, readerId, work.Refs),
            work.LegacyGrounding, EmergenceHandoff.Request(work));
    }

    private async Task<List<EmergenceRef>> ReadableAsync(EmergenceTree tree, string readerId, List<EmergenceRef> refs)
    {
        if (refs.Count == 0) return refs;
        var loaded = await materials.LoadAsync(tree, readerId, includeRemoved: true, CancellationToken.None);
        return EmergenceMaterialService.Redact(refs, loaded.ToDictionary(x => x.Material.Id));
    }

    private async Task<(string Name, User? User)> ActorAsync(string userId)
    {
        var user = await users.GetByIdAsync(userId);
        return (string.IsNullOrWhiteSpace(user?.DisplayName) ? user?.Username ?? "未知用户" : user.DisplayName, user);
    }
}
