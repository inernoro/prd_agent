using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using MongoDB.Driver.Linq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

public sealed class EmergenceWorkException(string message) : Exception(message);

/// <summary>把方向交给别的智能体，再把做出来的东西收回到这条方向下面</summary>
public sealed partial class EmergenceWorkService(
    MongoDbContext db, EmergenceMaterialService materials, EntryContentWriteService entryWriter, IUserService users, ILogger<EmergenceWorkService> logger,
    PrdAgent.Infrastructure.Services.AssetStorage.IAssetStorage? filmStorage = null)
{
    /// <summary>打开已有的，或者新建一件。同一条方向同一种作品连点多少次都是同一件</summary>
    public async Task<EmergenceWork> GetOrCreateAsync(EmergenceTree tree, EmergenceNode node, string kind)
    {
        var id = EmergenceHandoff.WorkId(node.Id, kind);
        var work = await db.EmergenceWorks.Find(x => x.Id == id).FirstOrDefaultAsync(CancellationToken.None);
        var source = await SourceAsync(tree.Id, node.Id);
        if (work == null)
        {
            work = Freeze(new EmergenceWork { Id = id, TreeId = tree.Id, NodeId = node.Id, OwnerId = tree.OwnerId, Kind = kind }, source!);
            try { await db.EmergenceWorks.InsertOneAsync(work, cancellationToken: CancellationToken.None); }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            { work = await db.EmergenceWorks.Find(x => x.Id == id).SingleAsync(CancellationToken.None); }
        }
        else await RefreshDraftAsync(work, source);
        if (kind == EmergenceWorkKind.Knowledge) await EnsureEntryAsync(tree, work, source!);
        if (kind == EmergenceWorkKind.Poster) await EnsureWorkspaceAsync(work);
        return work;
    }

    /// <summary>还没开始做，就用方向上最新的内容；一旦开始，之后改方向不影响它</summary>
    public async Task RefreshDraftAsync(EmergenceWork work, WorkSource? source = null)
    {
        if (work.Kind == EmergenceWorkKind.Knowledge || await StartedAsync(work)) return;
        source ??= await SourceAsync(work.TreeId, work.NodeId);
        if (source == null) return;
        var update = Builders<EmergenceWork>.Update;
        Freeze(work, source);
        // 只写交接内容：同时在写「指向谁」和试一次结果的，不被盖掉
        var filter = Builders<EmergenceWork>.Filter.Eq(x => x.Id, work.Id);
        if (work.Kind == EmergenceWorkKind.Trial)
            filter &= Builders<EmergenceWork>.Filter.Eq(x => x.SettledAt, null) & Builders<EmergenceWork>.Filter.Not(Builders<EmergenceWork>.Filter.ElemMatch(x => x.Rows, x => x.Held != null));
        await db.EmergenceWorks.UpdateOneAsync(filter, update.Combine(
            update.Set(x => x.Notes, work.Notes), update.Set(x => x.Title, work.Title), update.Set(x => x.Description, work.Description), update.Set(x => x.Task, work.Task),
            update.Set(x => x.Audience, work.Audience), update.Set(x => x.Unknown, work.Unknown), update.Set(x => x.Refs, work.Refs),
            update.Set(x => x.LegacyGrounding, work.LegacyGrounding), update.Set(x => x.Rows, work.Rows), update.Set(x => x.UpdatedAt, work.UpdatedAt)), cancellationToken: CancellationToken.None);
    }

    /// <summary>交接内容从哪来：方向自己、一直带着的话、问过它的、试过它的</summary>
    public sealed record WorkSource(EmergenceNode Node, string? Goal, List<EmergenceNote> Notes, List<EmergenceProbe> Probes, EmergenceWork? Trial)
    {
        /// <summary>目标是从哪几段原文来的</summary>
        public List<EmergenceRef> GoalRefs { get; init; } = new();
    }

    public async Task<WorkSource?> SourceAsync(string treeId, string nodeId)
    {
        var nodes = await db.EmergenceNodes.Find(x => x.TreeId == treeId).ToListAsync(CancellationToken.None);
        if (nodes.FirstOrDefault(x => x.Id == nodeId) is not { } node) return null;
        var trialId = EmergenceHandoff.WorkId(nodeId, EmergenceWorkKind.Trial);
        return new(node, EmergenceTreeRules.Origin(nodes)?.Title, EmergenceTreeRules.Carried(nodes, node).Select(x => x.Note).ToList(),
            await db.EmergenceProbes.Find(x => x.TreeId == treeId && x.NodeId == nodeId).SortBy(x => x.CreatedAt).ToListAsync(CancellationToken.None),
            await db.EmergenceWorks.Find(x => x.Id == trialId).FirstOrDefaultAsync(CancellationToken.None))
        { GoalRefs = EmergenceTreeRules.Origin(nodes) is { } origin ? EmergenceTreeRules.Cited(new[] { origin }) : new() };
    }

    public static EmergenceWork Freeze(EmergenceWork work, WorkSource source)
    {
        var node = source.Node;
        work.Notes = source.Notes;
        work.Title = node.Title;
        work.Description = node.Description;
        work.Task = string.IsNullOrWhiteSpace(node.Task) ? node.TechPlan ?? node.Description : node.Task;
        work.Audience = node.Audience ?? string.Empty;
        work.Unknown = EmergenceTrials.StillUnknown(node, source.Trial);
        work.Refs = node.Refs;
        work.LegacyGrounding = node.Refs.Count == 0 ? node.GroundingContent : null;
        if (work.Kind == EmergenceWorkKind.Trial) work.Rows = EmergenceTrials.Rows(node, source.Probes);
        work.UpdatedAt = DateTime.UtcNow;
        return work;
    }

    // ── 试一次 ──

    /// <summary>写一件的结果。马上存，试一半关掉也在</summary>
    public async Task MarkTrialAsync(EmergenceWork work, string rowId, bool? held, string? finding)
    {
        var filter = Builders<EmergenceWork>.Filter;
        var change = Builders<EmergenceWork>.Update.Set(x => x.Rows.FirstMatchingElement().Held, held).Set(x => x.UpdatedAt, DateTime.UtcNow);
        // 没带这句话就是没动它：点错了再点回来，写过的还在
        if (finding != null) change = change.Set(x => x.Rows.FirstMatchingElement().Finding, EmergencePrompts.Clip(finding.ReplaceLineEndings(" ").Trim(), EmergenceTrials.MaxFinding));
        var done = await db.EmergenceWorks.UpdateOneAsync(
            filter.Eq(x => x.Id, work.Id) & filter.Eq(x => x.SettledAt, null) & filter.ElemMatch(x => x.Rows, x => x.Id == rowId),
            change, cancellationToken: CancellationToken.None);
        if (done.MatchedCount == 0) throw new EmergenceWorkException(work.SettledAt != null ? "结果已经写回方向了，不能再改。" : "这件事已经不在清单里了，关掉再打开看看。");
    }

    /// <summary>把结果写回方向。没写完不能写回；有问题的成为限制，弄清了的成为要求，写不下时一条都不写</summary>
    public async Task SettleTrialAsync(EmergenceWork work)
    {
        if (work.SettledAt != null) return;
        if (work.Rows.Count == 0 || work.Rows.Any(x => x.Open))
            throw new EmergenceWorkException(work.Rows.Count(x => x.Held == null) is > 0 and var left ? $"还有 {left} 件没写结果，写完再写回方向。" : $"还有 {work.Rows.Count(x => x.Open)} 件没写试出来怎样，补一句话再写回方向。");
        var source = await SourceAsync(work.TreeId, work.NodeId) ?? throw new EmergenceWorkException("这条方向已经不在了。");
        var found = EmergenceTrials.NotesOf(work).Where(x => source.Notes.All(n => n.Text != x.Text)).ToList();
        if (source.Node.Notes.Count + found.Count > EmergenceTreeRules.MaxNotes)
            throw new EmergenceWorkException($"这条方向已经带着 {source.Node.Notes.Count} 句话，一条方向最多带 {EmergenceTreeRules.MaxNotes} 句。先去掉 {source.Node.Notes.Count + found.Count - EmergenceTreeRules.MaxNotes} 句不用的，再写回。");
        // 先写这几句再标成写过：中间断了，再点一次不会重复写，也不会标了写过却没有写上
        foreach (var note in found)
            await db.EmergenceNodes.UpdateOneAsync(Builders<EmergenceNode>.Filter.Eq(x => x.Id, work.NodeId) & Builders<EmergenceNode>.Filter.Not(Builders<EmergenceNode>.Filter.ElemMatch(x => x.Notes, x => x.Text == note.Text)),
                Builders<EmergenceNode>.Update.Push(x => x.Notes, note), cancellationToken: CancellationToken.None);
        var now = DateTime.UtcNow;
        await db.EmergenceWorks.UpdateOneAsync(x => x.Id == work.Id && x.SettledAt == null, Builders<EmergenceWork>.Update.Set(x => x.SettledAt, now).Set(x => x.UpdatedAt, now), cancellationToken: CancellationToken.None);
    }

    // ── 海报 ──

    /// <summary>
    /// 一张海报一块画布，编号由作品算出来，连点两次也只有一块。画布被用户删掉以后，再点会另开一块。
    /// 画好以后不自动投稿：内容来自用户自己的材料，要不要公开由用户点。
    /// </summary>
    private async Task EnsureWorkspaceAsync(EmergenceWork work)
    {
        if (work.WorkspaceId != null && await db.ImageMasterWorkspaces.CountDocumentsAsync(x => x.Id == work.WorkspaceId, cancellationToken: CancellationToken.None) > 0) return;
        var id = work.WorkspaceId == null ? work.Id : Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var assetsHash = Guid.NewGuid().ToString("N");
        var board = new ImageMasterWorkspace
        {
            Id = id, OwnerUserId = work.OwnerId, Title = EmergencePrompts.Clip(work.Title, 40), ScenarioType = "image-gen", EmergenceWorkId = work.Id, SuppressAutoSubmit = true,
            AssetsHash = assetsHash, CanvasHash = string.Empty, ContentHash = LiteraryWorkspaceHash.ComputeContentHash(string.Empty, assetsHash),
            CreatedAt = now, UpdatedAt = now, LastOpenedAt = now,
        };
        try { await db.ImageMasterWorkspaces.InsertOneAsync(board, cancellationToken: CancellationToken.None); }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey) { }
        work.WorkspaceId = id;
        await db.EmergenceWorks.UpdateOneAsync(x => x.Id == work.Id, Builders<EmergenceWork>.Update.Set(x => x.WorkspaceId, id), cancellationToken: CancellationToken.None);
    }

    /// <summary>
    /// 画海报时真正交给模型的话：用户写的，加上能写上去的原文，加上哪些话不能出现。
    /// 拿着这块画布之前画的图继续改时，要说的已经在图里，不再接一遍，返回空。
    /// </summary>
    public async Task<string?> PosterPromptAsync(string workId, string userId, string prompt, string boardId, IReadOnlyCollection<string?> references)
    {
        if (await db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId && x.Kind == EmergenceWorkKind.Poster).FirstOrDefaultAsync(CancellationToken.None) is not { } work) return null;
        if (references.Count > 0 && ContinuesDrawing(references, await DrawnAsync(boardId, userId))) return null;
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId && x.OwnerId == userId).FirstOrDefaultAsync(CancellationToken.None);
        var refs = tree == null ? new List<EmergenceRef>() : (await ReadableAsync(tree, userId, work.Refs)).Where(x => x.Quote.Length > 0).ToList();
        return prompt + EmergenceHandoff.PosterFacts(refs) + EmergenceHandoff.Guard(work);
    }

    // ── 知识条目 ──

    private async Task EnsureEntryAsync(EmergenceTree tree, EmergenceWork work, WorkSource source)
    {
        var node = source.Node;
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
            {
                // 连点时另一次可能刚刚存好，那一篇不是被删的
                if (await db.DocumentEntries.Find(x => x.Id == entryId).FirstOrDefaultAsync(CancellationToken.None) is { } saved) { await BindEntryAsync(work, saved.Id, saved.StoreId); return; }
                entryId = Guid.NewGuid().ToString("N");
            }
            Freeze(work, source);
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
    /// 一点就存，所以默认只存进只有自己看得到的库：上次自己选过的，没有就用「涌现的方向」。
    /// 不放进材料所在的库，免得下次选整库时，把自己写的当成原始材料。要给别人看，由用户打开条目换库。
    /// </summary>
    private async Task<DocumentStore> DefaultStoreAsync(EmergenceWork work)
    {
        var last = await db.EmergenceWorks.Find(x => x.OwnerId == work.OwnerId && x.Kind == EmergenceWorkKind.Knowledge && x.StoreId != null && x.Id != work.Id)
            .SortByDescending(x => x.UpdatedAt).FirstOrDefaultAsync(CancellationToken.None);
        if (last != null && await db.DocumentStores.Find(x => x.Id == last.StoreId && x.OwnerId == work.OwnerId).FirstOrDefaultAsync(CancellationToken.None) is { } store
            && IsPrivate(store)) return store;

        var ownId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"document-store:emergence:{work.OwnerId}"))).ToLowerInvariant()[..32];
        // 这个库被用户扔进回收站了，不去动它，另建一个
        if (await db.DocumentStores.CountDocumentsAsync(x => x.Id == ownId, cancellationToken: CancellationToken.None) == 0
            && await db.DocumentStoresIncludingTrash.CountDocumentsAsync(x => x.Id == ownId, cancellationToken: CancellationToken.None) > 0)
            ownId = Guid.NewGuid().ToString("N");
        // 第一次存就连点时，几个请求会同时建这个库，没抢到的用抢到的那一个
        if (await db.DocumentStores.Find(x => x.Id == ownId).FirstOrDefaultAsync(CancellationToken.None) is { } own) return own;
        var now = DateTime.UtcNow;
        var fresh = new DocumentStore { Id = ownId, Name = "涌现的方向", Description = "从涌现探索存下来的方向", OwnerId = work.OwnerId, IsPublic = false, CreatedAt = now, UpdatedAt = now };
        try { await db.DocumentStores.InsertOneAsync(fresh, cancellationToken: CancellationToken.None); return fresh; }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        { return await db.DocumentStores.Find(x => x.Id == ownId).SingleAsync(CancellationToken.None); }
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

    // ── 交出去 ──

    /// <summary>
    /// 开始做：交代写进要求，材料只放原文，两份分开。材料按此刻的权限重新核对，
    /// 已经看不到的原文不带出去。
    /// </summary>
    public async Task<(EmergenceWork Work, DesignUploadedSource Source)> PrepareAsync(string workId, string userId, string kind)
    {
        var name = NameOf(kind);
        var work = await db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId && x.Kind == kind).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new EmergenceWorkException($"从涌现带来的内容已经不在了，回到方向重新点一次「{name}」。");
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId && x.OwnerId == userId).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new EmergenceWorkException("这次涌现已经被删除，方向带不过来了。");
        var loaded = work.Refs.Count == 0
            ? new List<LoadedMaterial>()
            : await materials.LoadAsync(tree, userId, includeRemoved: true, CancellationToken.None);
        var readable = work.Refs.Count == 0 ? work.Refs : EmergenceMaterialService.Redact(work.Refs, loaded.ToDictionary(x => x.Material.Id));
        if (work.Refs.Count > 0 && readable.All(x => x.Quote.Length == 0))
            throw new EmergenceWorkException($"这条方向引用的原文，你现在都没有权限查看，不能用它们做{name}。");
        return (work, EmergenceHandoff.Material(work, readable.Where(x => x.Quote.Length > 0).ToList(), loaded));
    }

    /// <summary>送评审的方案全文，和这次是第几版。没送之前每次都按方向上最新的内容重排</summary>
    public async Task<(EmergenceWork Work, string Markdown, int Version)> PreparePlanAsync(string workId, string userId, IReadOnlyList<EmergenceHandoff.PlanCheck> checks, ReviewPlanHead? head)
    {
        var (work, _) = await PrepareAsync(workId, userId, EmergenceWorkKind.Plan);
        var source = await SourceAsync(work.TreeId, work.NodeId) ?? throw new EmergenceWorkException("这条方向已经不在了。");
        Freeze(work, source);
        var tree = await db.EmergenceTrees.Find(x => x.Id == work.TreeId).SingleAsync(CancellationToken.None);
        var sent = await db.ReviewSubmissions.Find(x => x.EmergenceWorkId == workId && x.SubmitterId == userId).FirstOrDefaultAsync(CancellationToken.None);
        var version = EmergenceHandoff.NextVersion(sent);
        var (author, _) = await ActorAsync(userId);
        // 日期写给国内的人看
        return (work, EmergenceHandoff.PlanBody(work, source.Goal, await ReadableAsync(tree, userId, work.Refs), source.Probes, source.Trial, checks,
            new(head ?? new ReviewPlanHead(), author, version, DateTime.UtcNow.AddHours(8)), source.GoalRefs), version);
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
