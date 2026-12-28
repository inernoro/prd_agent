using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

public partial class DocumentStoreController
{
    public sealed record KnowledgeQuery(string Query, string Scope, string? StoreId = null, int Page = 1,
        bool ForAnswer = false, string[]? PreviousEntryIds = null);

    public sealed record KnowledgeSource(string StoreId, string StoreName, string EntryId, string Title, string Excerpt);

    // 与单篇阅读同一个权限判据。只在可写的库中把未发布的写作草稿放入候选集。
    internal static FilterDefinition<DocumentEntry> SearchableEntries(List<string> readable, List<string> writable)
    {
        var f = Builders<DocumentEntry>.Filter;
        return f.In(e => e.StoreId, readable) & f.Ne(e => e.IsFolder, true)
            & f.Ne(e => e.SourceType, DocumentSourceType.GithubDirectory)
            & (f.In(e => e.StoreId, writable) | f.Where(e => e.Writing == null || e.Writing.Published != null));
    }

    private async Task<(Dictionary<string, DocumentStore> stores, List<string> writable)> SearchStoresAsync(
        string userId, List<string> teams, List<string>? restrictTo, CancellationToken ct)
    {
        var f = Builders<DocumentStore>.Filter;
        // 专项库与普通库共用下方 CanRead/CanWrite 校验，不把可见菜单当作权限。
        var candidate = restrictTo != null ? f.In(s => s.Id, restrictTo)
            : f.Eq(s => s.OwnerId, userId) | f.Eq(s => s.IsPublic, true) | f.AnyIn(s => s.SharedTeamIds, teams)
              | f.Ne(s => s.PmProjectId, null) | f.Ne(s => s.ProductKnowledgeRef, null) | f.Ne(s => s.ShituCategoryRef, null);
        var rows = await _db.DocumentStores.Find(candidate).Project(s => new DocumentStore
        {
            Id = s.Id, Name = s.Name, OwnerId = s.OwnerId, IsPublic = s.IsPublic,
            SharedTeamIds = s.SharedTeamIds, PmProjectId = s.PmProjectId, ProductKnowledgeRef = s.ProductKnowledgeRef,
            ShituCategoryRef = s.ShituCategoryRef
        }).ToListAsync(ct);
        var readable = new Dictionary<string, DocumentStore>();
        var writable = new List<string>();
        foreach (var store in rows)
        {
            ct.ThrowIfCancellationRequested();
            if (!await CanReadStoreAsync(store, userId, teams)) continue;
            readable[store.Id] = store;
            if (await CanWriteStoreAsync(store, userId, teams)) writable.Add(store.Id);
        }
        return (readable, writable);
    }

    [HttpPost("entries/search")]
    public async Task<IActionResult> SearchKnowledge([FromBody] KnowledgeQuery request, CancellationToken ct)
    {
        if (User.FindFirst("authType") != null) return Forbid();
        var userId = GetUserId();
        var query = request.Query?.Trim() ?? "";
        var all = request.Scope == "all";
        var pageSize = request.ForAnswer ? DocumentSearch.SourceLimit : 12;
        if ((!all && (request.Scope != "store" || string.IsNullOrWhiteSpace(request.StoreId)))
            || query.Length == 0 || query.Contains('\0') || query.Length > (request.ForAnswer ? 2000 : 120)
            || request.Page is < 1 or > 100000 || (request.ForAnswer && request.Page != 1))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请检查搜索范围、关键词长度或页码。"));

        Response.Headers.CacheControl = "private, no-store";
        var teams = await _teams.GetMyTeamIdsAsync(userId);
        var (stores, writable) = await SearchStoresAsync(userId, teams, all ? null : [request.StoreId!], ct);
        if (!all && stores.Count == 0) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可阅读的知识库。"));
        var scope = SearchableEntries(stores.Keys.ToList(), writable);
        var terms = DocumentSearch.Terms(query, request.ForAnswer);
        // 只有“这几篇、刚才提到的、那它呢”等指代式追问才带回上轮来源。
        // 新主题无命中时不能拿旧文档或随意挑的文档来回答。
        var otherSources = request.ForAnswer && DocumentSearch.RequestsOtherSources(query);
        var previousIds = request.ForAnswer && (otherSources || DocumentSearch.IsContinuation(query))
            ? (request.PreviousEntryIds ?? []).Take(DocumentSearch.SourceLimit).Where(id => !string.IsNullOrWhiteSpace(id)).Distinct().ToArray() : [];
        var previous = previousIds.ToHashSet();
        if (previous.Count > 0 && otherSources)
            scope &= Builders<DocumentEntry>.Filter.Nin(e => e.Id, previousIds);
        else if (previous.Count > 0 && DocumentSearch.RefersOnlyToPrevious(query))
            scope &= Builders<DocumentEntry>.Filter.In(e => e.Id, previousIds);
        var overview = request.ForAnswer && terms.Length == 0 && previous.Count == 0 && DocumentSearch.IsOverview(query);
        var hits = await DocumentSearch.FindAsync(_db, scope, terms, previous, overview, ct);
        if (request.ForAnswer) hits = DocumentSearch.Focused(hits, previous);
        var ranked = DocumentSearch.Rank(hits, all && request.ForAnswer);
        // 先按本轮相关度选出有效资料，多取一页候选以补足已移动、撤权或无正文的项。
        var selected = ranked
            .Skip((request.Page - 1) * pageSize).Take(request.ForAnswer ? pageSize * 2 : pageSize).ToList();
        var sources = new List<KnowledgeSource>();
        if (selected.Count > 0)
        {
            // 扫描期间可能发生移动、回收、撤权或编辑。返回片段前对入选项重新核对。
            var (current, canWrite) = await SearchStoresAsync(userId, await _teams.GetMyTeamIdsAsync(userId),
                selected.Select(x => x.StoreId).Distinct().ToList(), ct);
            var filter = SearchableEntries(current.Keys.ToList(), canWrite)
                & Builders<DocumentEntry>.Filter.In(e => e.Id, selected.Select(x => x.EntryId));
            var entries = (await _db.DocumentEntries.Find(filter)
                .Project(e => new DocumentEntry { Id = e.Id, StoreId = e.StoreId, Title = e.Title, UpdatedAt = e.UpdatedAt,
                    AttachmentId = e.AttachmentId, DocumentId = e.DocumentId }).ToListAsync(ct)).ToDictionary(e => e.Id);
            foreach (var match in selected)
            {
                if (!entries.TryGetValue(match.EntryId, out var entry) || match.StoreId != entry.StoreId
                    || match.UpdatedAt != entry.UpdatedAt || !current.TryGetValue(entry.StoreId, out var store)) continue;
                var excerpt = match.Excerpt;
                if (request.ForAnswer)
                {
                    ct.ThrowIfCancellationRequested();
                    var (_, content) = await LoadEntryMarkdownAsync(entry);
                    if (string.IsNullOrWhiteSpace(content)) continue;
                    excerpt = DocumentSearch.Excerpt(content, terms);
                }
                sources.Add(new KnowledgeSource(store.Id, store.Name, entry.Id, entry.Title, excerpt));
                if (sources.Count == pageSize) break;
            }
        }
        // 确定入选集合后，才按原编号排列保留的来源。若成员变动，前端不会沿用已错位的历史引用。
        if (previousIds.Length > 0 && !otherSources)
        {
            var order = previousIds.Select((id, i) => (id, i)).ToDictionary(x => x.id, x => x.i);
            sources = sources.OrderBy(x => order.GetValueOrDefault(x.EntryId, int.MaxValue)).ToList();
        }
        return Ok(ApiResponse<object>.Ok(new
        {
            items = sources, total = hits.Count, storeCount = stores.Count,
            hasMore = hits.Count > request.Page * pageSize
        }));
    }
}
