using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 读一次涌现圈定的材料。每次都按读的人此刻的权限重新读，不用上一次的结果：
/// 权限收回以后，引用过的原文也不再显示。
/// </summary>
public sealed class EmergenceMaterialService(MongoDbContext db, IKnowledgeEntryReader reader, ILogger<EmergenceMaterialService> logger)
{
    /// <summary>范围里最多几份。再多模型也读不完，用户也看不过来</summary>
    public const int MaxMaterials = 30;

    /// <summary>这次涌现涉及的全部材料，先后就是编号的先后。includeRemoved 时连移出范围的也读，用来核对旧引用</summary>
    public async Task<List<LoadedMaterial>> LoadAsync(EmergenceTree tree, string readerId, bool includeRemoved, CancellationToken ct)
    {
        var stored = await db.EmergenceMaterials.Find(x => x.TreeId == tree.Id).SortBy(x => x.Order).ToListAsync(ct);
        var all = Virtual(tree).Concat(includeRemoved ? stored : stored.Where(x => x.RemovedAt == null)).ToList();
        // 每篇要核对几次权限，一篇篇等会很慢
        return (await Task.WhenAll(all.Select(x => LoadOneAsync(tree, x, readerId, ct)))).ToList();
    }

    public async Task<LoadedMaterial?> FindAsync(EmergenceTree tree, string materialId, string readerId, CancellationToken ct)
    {
        var material = AllVirtual(tree).FirstOrDefault(x => x.Id == materialId)
            ?? await db.EmergenceMaterials.Find(x => x.Id == materialId && x.TreeId == tree.Id).FirstOrDefaultAsync(ct);
        return material == null ? null : await LoadOneAsync(tree, material, readerId, ct);
    }

    /// <summary>这些材料里，现在还能读的。自己库里的一次查完，别人的库逐篇核对</summary>
    public async Task<HashSet<string>> ReadableAsync(string readerId, IReadOnlyCollection<string> materialIds, CancellationToken ct)
    {
        var readable = materialIds.Where(x => x is EmergenceMaterialKind.SystemId or EmergenceMaterialKind.SeedId).ToHashSet();
        var stored = await db.EmergenceMaterials.Find(x => materialIds.Contains(x.Id) && x.OwnerId == readerId).ToListAsync(ct);
        readable.UnionWith(stored.Where(x => x.EntryId == null).Select(x => x.Id));
        var linked = stored.Where(x => x.EntryId != null).ToLookup(x => x.EntryId!, x => x.Id);
        var entryIds = linked.Select(x => x.Key).ToList();
        var entries = await db.DocumentEntries.Find(x => entryIds.Contains(x.Id)).Project(x => new { x.Id, x.StoreId }).ToListAsync(ct);
        var storeIds = entries.Select(x => x.StoreId).Distinct().ToList();
        var own = (await db.DocumentStores.Find(x => storeIds.Contains(x.Id) && x.OwnerId == readerId).Project(x => x.Id).ToListAsync(ct)).ToHashSet();
        var allowed = await Task.WhenAll(entries.Select(async entry =>
        {
            if (own.Contains(entry.StoreId)) return entry.Id;
            try { await reader.ReadEntryAsync(readerId, entry.Id, ct); return entry.Id; }
            catch (DesignKnowledgeSnapshotException) { return null; }
        }));
        readable.UnionWith(allowed.OfType<string>().SelectMany(x => linked[x]));
        return readable;
    }

    /// <summary>不落库的两种：系统能力，和旧涌现树的种子全文</summary>
    private static IEnumerable<EmergenceMaterial> Virtual(EmergenceTree tree) =>
        AllVirtual(tree).Where(x => x.Kind != EmergenceMaterialKind.System || tree.InjectSystemCapabilities);

    private static IEnumerable<EmergenceMaterial> AllVirtual(EmergenceTree tree)
    {
        yield return new EmergenceMaterial
        {
            Id = EmergenceMaterialKind.SystemId, TreeId = tree.Id, OwnerId = tree.OwnerId,
            Kind = EmergenceMaterialKind.System, Title = "系统能力", Order = -2,
        };
        if (!string.IsNullOrWhiteSpace(tree.SeedContent))
            yield return new EmergenceMaterial
            {
                Id = EmergenceMaterialKind.SeedId, TreeId = tree.Id, OwnerId = tree.OwnerId,
                Kind = EmergenceMaterialKind.Seed, Title = $"{tree.Title}（原文）", Order = -1,
            };
    }

    private async Task<LoadedMaterial> LoadOneAsync(EmergenceTree tree, EmergenceMaterial material, string readerId, CancellationToken ct)
    {
        switch (material.Kind)
        {
            case EmergenceMaterialKind.System:
                return new(material, SystemCapabilities.Paragraphs, EmergenceMaterialState.Ok);
            case EmergenceMaterialKind.Seed:
                return Ok(material, tree.SeedContent);
            case EmergenceMaterialKind.Upload:
                // 上传的文本没有别的权限可查，只给建这次涌现的人看
                return material.OwnerId == readerId ? Ok(material, material.Body) : Denied(material);
            default:
                try
                {
                    var entry = await reader.ReadEntryAsync(readerId, material.EntryId!, ct);
                    material.Title = CleanTitle(entry.Title); material.StoreId = entry.StoreId; material.StoreName = entry.StoreName;
                    return Ok(material, entry.Content);
                }
                catch (DesignKnowledgeSnapshotException ex)
                {
                    logger.LogInformation("[emergence] material unreadable tree={TreeId} material={MaterialId} code={Code}",
                        tree.Id, material.Id, ex.Code);
                    return ex.Code == ErrorCodes.NOT_FOUND ? Denied(material) : Empty(material);
                }
        }
    }

    /// <summary>上传进知识库的文件，名字带着后缀，显示和引用时去掉</summary>
    public static string CleanTitle(string title) =>
        System.Text.RegularExpressions.Regex.Replace(title.Trim(), @"(?<=.)\.(md|markdown|txt)$", string.Empty, System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    private static LoadedMaterial Ok(EmergenceMaterial material, string? body)
    {
        var (paragraphs, headings) = EmergenceSources.Read(body, material.Title);
        return paragraphs.Count == 0 ? Empty(material) : new(material, paragraphs, EmergenceMaterialState.Ok) { Headings = headings };
    }

    private static LoadedMaterial Denied(EmergenceMaterial material) =>
        new(material, Array.Empty<string>(), EmergenceMaterialState.Denied, "你没有权限查看这份材料，或者它已经被删除");

    private static LoadedMaterial Empty(EmergenceMaterial material) =>
        new(material, Array.Empty<string>(), EmergenceMaterialState.Empty, "这份材料没有可以读的正文");

    /// <summary>
    /// 读的人看不到的材料，引用它的原文也不给看，只留下「有这么一条依据」。
    /// 材料已经找不到的（旧数据），同样不给看。看得到的，段号按现在的原文重新认。
    /// </summary>
    public static List<EmergenceRef> Redact(IEnumerable<EmergenceRef> refs, IReadOnlyDictionary<string, LoadedMaterial> loaded) =>
        refs.Select(x => loaded.TryGetValue(x.MaterialId, out var source) && source.State != EmergenceMaterialState.Denied
            ? EmergenceSources.Follow(source, x)
            : new EmergenceRef { MaterialId = x.MaterialId, Paragraph = x.Paragraph, MaterialTitle = LoadedMaterial.HiddenTitle }).ToList();
}
