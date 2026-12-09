using System.Text.RegularExpressions;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 涌现探索 — 圈定材料、边问边攒原文、涌现出方向，再把方向交给别的智能体
/// </summary>
[ApiController]
[Route("api/emergence")]
[Authorize]
[AdminController("emergence-agent", AdminPermissionCatalog.EmergenceAgentUse)]
public class EmergenceController : ControllerBase
{
    private const int MaxUploadCharacters = 400_000;
    private static readonly JsonSerializerOptions SseJson = new(JsonSerializerDefaults.Web);

    private readonly MongoDbContext _db;
    private readonly EmergenceMaterialService _materials;
    private readonly EmergenceWorkService _works;
    private readonly EmergenceLensService _lenses;
    private readonly EmergenceRunSignal _signal;
    private readonly IKnowledgeEntryReader _knowledge;
    private readonly ILogger<EmergenceController> _logger;

    public EmergenceController(MongoDbContext db, EmergenceMaterialService materials, EmergenceWorkService works,
        EmergenceLensService lenses, EmergenceRunSignal signal, IKnowledgeEntryReader knowledge, ILogger<EmergenceController> logger)
    {
        _db = db;
        _materials = materials;
        _works = works;
        _lenses = lenses;
        _signal = signal;
        _knowledge = knowledge;
        _logger = logger;
    }

    private string GetUserId() => this.GetRequiredUserId();
    private static CancellationToken None => CancellationToken.None;

    private Task<EmergenceTree?> OwnTreeAsync(string treeId)
    {
        var userId = GetUserId();
        return _db.EmergenceTrees.Find(x => x.Id == treeId && x.OwnerId == userId).FirstOrDefaultAsync(None)!;
    }

    private NotFoundObjectResult TreeMissing() => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这次涌现不存在，或者你没有权限打开"));
    private BadRequestObjectResult Bad(string message) => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, message));

    // ─────────────────────────────────────────────
    // 一次涌现
    // ─────────────────────────────────────────────

    /// <summary>
    /// 新开一次涌现。带种子全文的（旧入口、从任务建议拿来的）当场建好原点；
    /// 不带的先圈材料、提问，等用户点涌现。
    /// </summary>
    [HttpPost("trees")]
    public async Task<IActionResult> CreateTree([FromBody] CreateEmergenceTreeRequest request)
    {
        var userId = GetUserId();
        var seed = request.SeedContent?.Trim() ?? string.Empty;
        var title = request.Title?.Trim();
        var tree = new EmergenceTree
        {
            Title = !string.IsNullOrEmpty(title) ? EmergencePrompts.Clip(title, 60) : EmergencePrompts.Clip(seed, 50),
            Description = request.Description?.Trim(),
            SeedContent = seed,
            SeedSourceType = seed.Length > 0 ? request.SeedSourceType ?? EmergenceSeedSourceType.Text : EmergenceSeedSourceType.Workbench,
            SeedSourceId = request.SeedSourceId,
            OwnerId = userId,
            InjectSystemCapabilities = request.InjectSystemCapabilities,
            NodeCount = seed.Length > 0 ? 1 : 0,
        };
        await _db.EmergenceTrees.InsertOneAsync(tree, cancellationToken: None);
        EmergenceNode? seedNode = null;
        if (seed.Length > 0)
        {
            seedNode = new EmergenceNode
            {
                TreeId = tree.Id, Title = tree.Title, Description = seed, GroundingContent = seed,
                GroundingType = request.SeedSourceType == EmergenceSeedSourceType.Document ? EmergenceGroundingType.Document : EmergenceGroundingType.UserInput,
                GroundingRef = request.SeedSourceId, NodeType = EmergenceNodeType.Seed,
                ValueScore = 5, DifficultyScore = 1, Status = EmergenceNodeStatus.Done,
            };
            await _db.EmergenceNodes.InsertOneAsync(seedNode, cancellationToken: None);
        }
        _logger.LogInformation("[emergence] tree created {TreeId} by {UserId}", tree.Id, userId);
        return Ok(ApiResponse<object>.Ok(new { tree, seedNode }));
    }

    /// <summary>最近的涌现：封面要用的都在这里，不用逐棵再查</summary>
    [HttpGet("trees")]
    public async Task<IActionResult> ListTrees([FromQuery] int page = 1, [FromQuery] int pageSize = 20, [FromQuery] string? q = null)
    {
        var userId = GetUserId();
        pageSize = Math.Clamp(pageSize, 1, 100);
        page = Math.Max(1, page);
        // 只开了头、什么都没留下的不算一次涌现
        var filter = Builders<EmergenceTree>.Filter.Eq(x => x.OwnerId, userId) & Builders<EmergenceTree>.Filter.Ne(x => x.Title, string.Empty);
        if (!string.IsNullOrWhiteSpace(q)) filter &= Builders<EmergenceTree>.Filter.In(x => x.Id, await FindTreesAsync(userId, q.Trim()));
        var total = await _db.EmergenceTrees.CountDocumentsAsync(filter);
        var trees = await _db.EmergenceTrees.Find(filter).SortByDescending(x => x.UpdatedAt).Skip((page - 1) * pageSize).Limit(pageSize)
            .Project<EmergenceTree>(Builders<EmergenceTree>.Projection.Exclude(x => x.SeedContent)).ToListAsync(None);
        var ids = trees.Select(x => x.Id).ToList();
        var nodes = (await _db.EmergenceNodes.Find(Builders<EmergenceNode>.Filter.In(x => x.TreeId, ids)).SortBy(x => x.CreatedAt).ToListAsync(None)).ToLookup(x => x.TreeId);
        // 封面写的是做出来的作品，只带过去、没开始做的不算
        var works = EmergenceWorkService.Listed(await _works.ViewAsync(await _db.EmergenceWorks.Find(Builders<EmergenceWork>.Filter.In(x => x.TreeId, ids)).ToListAsync(None)))
            .Where(x => x.State == "done" || x.Kind == EmergenceWorkKind.Plan && x.SubmissionId != null && x.State == "review").ToLookup(x => x.TreeId);
        // 封面用一句原文。权限收回以后，这里也不能再显示
        var covers = trees.ToDictionary(x => x.Id, x => nodes[x.Id].ToList() is var own && EmergenceTreeRules.Origin(own)?.Refs.FirstOrDefault() is { } first
            ? first : EmergenceTreeRules.Roots(nodes[x.Id].ToList()).SelectMany(d => d.Refs).FirstOrDefault());
        var readable = await _materials.ReadableAsync(userId, covers.Values.OfType<EmergenceRef>().Select(x => x.MaterialId).Distinct().ToList(), None);
        // 还没有方向的，封面写上次问的那句，没问过就写旧种子的第一句
        var early = trees.Where(x => EmergenceTreeRules.Roots(nodes[x.Id].ToList()).Count == 0).Select(x => x.Id).ToList();
        var asked = (await _db.EmergenceMessages.Find(x => early.Contains(x.TreeId) && x.Role == EmergenceMessageRole.User).SortBy(x => x.CreatedAt).ToListAsync(None)).ToLookup(x => x.TreeId, x => x.Text);
        var seeds = (await _db.EmergenceTrees.Find(x => early.Contains(x.Id)).Project(x => new { x.Id, x.SeedContent }).ToListAsync(None)).ToDictionary(x => x.Id, x => x.SeedContent);
        var placed = (await _db.EmergenceMaterials.Find(x => early.Contains(x.TreeId) && x.RemovedAt == null).Project(x => x.TreeId).ToListAsync(None)).ToLookup(x => x);
        return Ok(ApiResponse<object>.Ok(new
        {
            items = trees.Select(tree =>
            {
                var roots = EmergenceTreeRules.Roots(nodes[tree.Id].ToList());
                var shown = EmergenceWorkService.CoverFor(works[tree.Id]);
                var cover = covers[tree.Id] is { } quoted && readable.Contains(quoted.MaterialId) ? quoted.Quote : null;
                return new
                {
                    tree.Id, tree.Title, tree.Description, tree.NodeCount, tree.IsPublic, tree.CreatedAt, tree.UpdatedAt,
                    directions = roots.Count,
                    // 卡片上看得见里面是什么：原点和前几个方向的名字
                    origin = EmergenceTreeRules.Origin(nodes[tree.Id].ToList())?.Title,
                    heads = roots.Take(3).Select(x => x.Title),
                    quote = EmergencePrompts.Clip(cover ?? roots.FirstOrDefault()?.Description ?? asked[tree.Id].LastOrDefault()
                        ?? EmergenceSources.Split(seeds.GetValueOrDefault(tree.Id)).FirstOrDefault()
                        ?? (placed[tree.Id].Any() ? $"放好了 {placed[tree.Id].Count()} 份材料，还没有提问" : string.Empty), 60),
                    works = works[tree.Id].Select(x => x.Kind).Distinct(),
                    imageUrl = shown?.ImageUrl, page = shown?.Page,
                };
            }),
            total, page, pageSize,
        }));
    }

    /// <summary>记得哪个词就搜哪个词：这次的名字、方向和目标、问过的话</summary>
    private async Task<List<string>> FindTreesAsync(string userId, string q)
    {
        var word = new MongoDB.Bson.BsonRegularExpression(Regex.Escape(EmergencePrompts.Clip(q, 60).TrimEnd('…')), "i");
        var mine = await _db.EmergenceTrees.Find(x => x.OwnerId == userId).Project(x => new { x.Id, x.Title }).ToListAsync(None);
        var ids = mine.Select(x => x.Id).ToList();
        var nodes = Builders<EmergenceNode>.Filter;
        var messages = Builders<EmergenceMessage>.Filter;
        var found = mine.Where(x => x.Title.Contains(q, StringComparison.OrdinalIgnoreCase)).Select(x => x.Id)
            .Concat(await _db.EmergenceNodes.Find(nodes.In(x => x.TreeId, ids) & (nodes.Regex(x => x.Title, word) | nodes.Regex(x => x.Description, word))).Project(x => x.TreeId).ToListAsync(None))
            .Concat(await _db.EmergenceMessages.Find(messages.In(x => x.TreeId, ids) & messages.Eq(x => x.Role, EmergenceMessageRole.User) & messages.Regex(x => x.Text, word)).Project(x => x.TreeId).ToListAsync(None));
        return found.Distinct().ToList();
    }

    /// <summary>
    /// 一次涌现的全部。材料按读的人此刻的权限重新核对，看不到的材料，引用它的原文也不返回。
    /// 公开的树别人能看方向，看不到讨论和作品。
    /// </summary>
    [HttpGet("trees/{treeId}")]
    public async Task<IActionResult> GetTree(string treeId)
    {
        var userId = GetUserId();
        var tree = await _db.EmergenceTrees.Find(x => x.Id == treeId && (x.OwnerId == userId || x.IsPublic)).FirstOrDefaultAsync(None);
        if (tree == null) return TreeMissing();
        var own = tree.OwnerId == userId;
        var run = tree.ActiveRunId == null ? null : await EmergenceRunStore.ReadAsync(_db, tree.ActiveRunId, None);
        var loaded = await _materials.LoadAsync(tree, userId, includeRemoved: true, None);
        var byId = loaded.ToDictionary(x => x.Material.Id);
        var scope = loaded.Where(x => x.Material.RemovedAt == null).ToList();
        var reading = EmergenceSources.Plan(scope).Items.ToDictionary(x => x.Source.Material.Id, x => x.ReadCount);
        var nodes = await _db.EmergenceNodes.Find(x => x.TreeId == treeId).SortBy(x => x.CreatedAt).ToListAsync(None);
        foreach (var node in nodes)
        {
            node.Refs = EmergenceMaterialService.Redact(node.Refs, byId);
            if (node.GoalRef != null) node.GoalRef = EmergenceMaterialService.Redact(new[] { node.GoalRef }, byId)[0];
            if (node.Refs.Any(x => x.Quote.Length == 0)) { node.GroundingContent = string.Empty; node.GroundingRef = null; }
        }
        var cited = EmergenceTreeRules.Cited(nodes);
        var probes = own ? await _db.EmergenceProbes.Find(x => x.TreeId == treeId && x.State != EmergenceProbeState.Dropped).SortBy(x => x.CreatedAt).ToListAsync(None) : new List<EmergenceProbe>();
        // 最近一次追问没问成的，留在面板里说清原因，直到再问一次
        var lastProbe = own ? await _db.EmergenceRuns.Find(x => x.TreeId == treeId && x.Kind == EmergenceRunKind.Probe).SortByDescending(x => x.CreatedAt).FirstOrDefaultAsync(None) : null;
        var messages = own ? await _db.EmergenceMessages.Find(x => x.TreeId == treeId).SortBy(x => x.CreatedAt).ToListAsync(None) : new List<EmergenceMessage>();
        foreach (var message in messages) message.Refs = EmergenceMaterialService.Redact(message.Refs, byId);
        var works = own ? EmergenceWorkService.Listed(await _works.ViewAsync(await _db.EmergenceWorks.Find(x => x.TreeId == treeId).ToListAsync(None))) : new List<EmergenceWorkView>();
        return Ok(ApiResponse<object>.Ok(new
        {
            tree = new
            {
                tree.Id, tree.Title, tree.Description, tree.IsPublic, tree.Focus, tree.FedCount, tree.CreatedAt, tree.UpdatedAt,
                useSystem = tree.InjectSystemCapabilities,
                legacy = tree.SeedSourceType != EmergenceSeedSourceType.Workbench,
            },
            canEdit = own,
            /* 从上面继承来的要求和限制，只在这里算一次 */
            inherited = nodes.ToDictionary(x => x.Id, x => EmergenceTreeRules.Carried(nodes, x).Where(c => c.From != null)
                .Select(c => new { c.Note.Id, c.Note.Kind, c.Note.Text, fromId = c.From!.Id, fromTitle = c.From.NodeType == EmergenceNodeType.Seed ? "目标" : c.From.Title })),
            materials = scope.Select(x => MaterialDto(x, reading, cited)),
            nodes,
            messages,
            works,
            probes,
            probeFailed = lastProbe is { Status: RunStatuses.Error } failed ? new { failed.NodeId, failed.LensId, failed.Deck, failed.Notice } : null,
            run = run != null && EmergenceRunStore.IsActive(run) ? run : null,
        }));
    }

    private static object MaterialDto(LoadedMaterial x, IReadOnlyDictionary<string, int> reading, IReadOnlyCollection<EmergenceRef> cited) => new
    {
        x.Material.Id, x.Material.Kind, x.Title, x.StoreId, x.StoreName, x.EntryId,
        x.State, x.Message,
        paragraphs = x.Paragraphs.Count,
        // 一次读不完时，读到第几段要说出来
        readTo = reading.GetValueOrDefault(x.Material.Id),
        // 被目标或方向用到的是哪几段
        used = EmergenceSources.UsedParagraphs(x, cited),
    };

    [HttpPut("trees/{treeId}")]
    public async Task<IActionResult> UpdateTree(string treeId, [FromBody] UpdateEmergenceTreeRequest request)
    {
        var tree = await OwnTreeAsync(treeId);
        if (tree == null) return TreeMissing();
        // 原点是目标、想法还是点子，由人定；认不出的值不收，也不先改别的
        var drive = EmergenceDrive.Parse(request.Drive);
        if (request.Drive != null && drive == null) return Bad("原点只能是目标、想法或点子");
        var update = Builders<EmergenceTree>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow);
        if (request.UseSystem.HasValue) update = update.Set(x => x.InjectSystemCapabilities, request.UseSystem.Value);
        if (request.Focus != null) update = update.Set(x => x.Focus, EmergencePrompts.Clip(request.Focus.Trim(), 200));
        if (request.Goal?.Trim() is { Length: > 0 } goal)
        {
            goal = EmergencePrompts.Clip(goal.ReplaceLineEndings(" "), 60);
            update = update.Set(x => x.Title, goal);
            var origin = await _db.EmergenceNodes.Find(x => x.TreeId == treeId && x.NodeType == EmergenceNodeType.Seed).FirstOrDefaultAsync(None);
            if (origin != null)
            {
                // 目标取自某一段原文时，那一段就是目标的依据，不再算没人用；换了目标，上一次那段跟着撤掉
                EmergenceRef? taken = null;
                if (request.GoalFrom is { } from)
                {
                    var source = await _materials.FindAsync(tree, from.MaterialId ?? string.Empty, tree.OwnerId, None);
                    if (source is not { Readable: true } || EmergenceSources.Locate(source.Paragraphs, new EmergenceRef { Paragraph = from.Paragraph, Hash = from.Hash ?? string.Empty }) is not { } at) return Bad("这一段原文改过了，重新打开再选一次");
                    taken = EmergenceSources.ToRef(source, at);
                }
                EmergenceTreeRules.Retarget(origin, goal, taken);
                await _db.EmergenceNodes.UpdateOneAsync(x => x.Id == origin.Id,
                    Builders<EmergenceNode>.Update.Set(x => x.Title, origin.Title).Set(x => x.GoalRef, origin.GoalRef), cancellationToken: None);
            }
        }
        if (drive != null)
        {
            await _db.EmergenceNodes.UpdateOneAsync(x => x.TreeId == treeId && x.NodeType == EmergenceNodeType.Seed,
                Builders<EmergenceNode>.Update.Set(x => x.Drive, drive), cancellationToken: None);
        }
        await _db.EmergenceTrees.UpdateOneAsync(x => x.Id == treeId, update, cancellationToken: None);
        return Ok(ApiResponse<object>.Ok(new { updated = true }));
    }

    /// <summary>删除一次涌现。存进知识库的条目、做好的网页留着，它们已经是独立的东西</summary>
    [HttpDelete("trees/{treeId}")]
    public async Task<IActionResult> DeleteTree(string treeId)
    {
        var userId = GetUserId();
        var tree = await _db.EmergenceTrees.Find(x => x.Id == treeId && x.OwnerId == userId).FirstOrDefaultAsync(None);
        if (tree == null) return TreeMissing();
        // 正在写的先停下，别写完又落回一棵已经删掉的树
        if (tree.ActiveRunId != null && await EmergenceRunStore.ReadAsync(_db, tree.ActiveRunId, None) is { } run && EmergenceRunStore.IsActive(run))
            await EmergenceRunStore.FinishAsync(_db, run, RunStatuses.Cancelled, null);
        await _db.EmergenceTrees.DeleteOneAsync(x => x.Id == treeId && x.OwnerId == userId, None);
        await _db.EmergenceNodes.DeleteManyAsync(x => x.TreeId == treeId, None);
        await _db.EmergenceMaterials.DeleteManyAsync(x => x.TreeId == treeId, None);
        await _db.EmergenceMessages.DeleteManyAsync(x => x.TreeId == treeId, None);
        await _db.EmergenceProbes.DeleteManyAsync(x => x.TreeId == treeId, None);
        await _db.EmergenceWorks.DeleteManyAsync(x => x.TreeId == treeId, None);
        _logger.LogInformation("[emergence] tree deleted {TreeId} by {UserId}", treeId, userId);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>取消公开（将涌现树从公开状态撤回为私有）</summary>
    [HttpPost("trees/{treeId}/unpublish")]
    public async Task<IActionResult> UnpublishTree(string treeId, CancellationToken ct)
    {
        var userId = GetUserId();
        var tree = await _db.EmergenceTrees.Find(t => t.Id == treeId).FirstOrDefaultAsync(ct);
        if (tree == null) return TreeMissing();
        if (tree.OwnerId != userId)
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));
        await _db.EmergenceTrees.UpdateOneAsync(t => t.Id == treeId,
            Builders<EmergenceTree>.Update.Set(t => t.IsPublic, false).Set(t => t.UpdatedAt, DateTime.UtcNow), cancellationToken: None);
        _logger.LogInformation("[emergence] Tree unpublished: {TreeId} by {UserId}", treeId, userId);
        return Ok(ApiResponse<object>.Ok(new { id = treeId, isPublic = false }));
    }

    // ─────────────────────────────────────────────
    // 材料
    // ─────────────────────────────────────────────

    /// <summary>圈定知识库文章。可以一次给很多篇，读不到的逐篇说明，其余照常加入</summary>
    [HttpPost("trees/{treeId}/materials")]
    public async Task<IActionResult> AddMaterials(string treeId, [FromBody] AddEmergenceMaterialsRequest request)
    {
        var userId = GetUserId();
        var tree = await OwnTreeAsync(treeId);
        if (tree == null) return TreeMissing();
        var wanted = (request.EntryIds ?? new List<string>()).Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x.Trim()).Distinct().ToList();
        var stored = await _db.EmergenceMaterials.Find(x => x.TreeId == treeId).ToListAsync(None);
        var skipped = new List<string>();
        var order = stored.Count == 0 ? 0 : stored.Max(x => x.Order) + 1;
        var room = EmergenceMaterialService.MaxMaterials - stored.Count(x => x.RemovedAt == null);
        foreach (var entryId in wanted)
        {
            var had = stored.FirstOrDefault(x => x.EntryId == entryId);
            if (had is { RemovedAt: null }) continue;
            if (room <= 0) { skipped.Add($"一次最多放 {EmergenceMaterialService.MaxMaterials} 份，多出来的没有放进来"); break; }
            if (had != null)
            {
                await _db.EmergenceMaterials.UpdateOneAsync(x => x.Id == had.Id, Builders<EmergenceMaterial>.Update.Set(x => x.RemovedAt, null), cancellationToken: None);
                room--; continue;
            }
            try
            {
                var entry = await _knowledge.ReadEntryAsync(userId, entryId, None);
                if (EmergenceSources.Split(entry.Content).Count == 0) { skipped.Add($"《{entry.Title}》没有可以读的正文"); continue; }
                await _db.EmergenceMaterials.InsertOneAsync(new EmergenceMaterial
                {
                    TreeId = treeId, OwnerId = userId, Kind = EmergenceMaterialKind.Document, EntryId = entry.EntryId,
                    StoreId = entry.StoreId, StoreName = entry.StoreName, Title = EmergenceMaterialService.CleanTitle(entry.Title), Order = order++,
                }, cancellationToken: None);
                await NameAsync(treeId, EmergenceMaterialService.CleanTitle(entry.Title));
                room--;
            }
            catch (DesignKnowledgeSnapshotException ex) { skipped.Add(ex.Message); }
        }
        await TouchAsync(treeId);
        return Ok(ApiResponse<object>.Ok(new { skipped = skipped.Distinct() }));
    }

    /// <summary>放进一份文本。PDF 和 Word 的正文由知识库提取，先传进知识库再选</summary>
    [HttpPost("trees/{treeId}/uploads")]
    public async Task<IActionResult> AddUpload(string treeId, [FromBody] AddEmergenceUploadRequest request)
    {
        var userId = GetUserId();
        if (await OwnTreeAsync(treeId) == null) return TreeMissing();
        var title = string.IsNullOrWhiteSpace(request.Title) ? "上传的文本" : EmergencePrompts.Clip(request.Title.Trim(), 120);
        var text = request.Text ?? string.Empty;
        if (text.Length > MaxUploadCharacters) return Bad($"《{title}》超过 {MaxUploadCharacters / 10000} 万字，拆成几份再放进来");
        if (EmergenceSources.Split(text).Count == 0) return Bad($"《{title}》是空的，换一份再试");
        var stored = await _db.EmergenceMaterials.Find(x => x.TreeId == treeId).ToListAsync(None);
        if (stored.Count(x => x.RemovedAt == null) >= EmergenceMaterialService.MaxMaterials) return Bad($"一次最多放 {EmergenceMaterialService.MaxMaterials} 份材料");
        // 同一份文件再放一次，不变成两份
        if (stored.FirstOrDefault(x => x.Kind == EmergenceMaterialKind.Upload && x.Title == title && x.Body == text) is { } same)
            await _db.EmergenceMaterials.UpdateOneAsync(x => x.Id == same.Id, Builders<EmergenceMaterial>.Update.Set(x => x.RemovedAt, null), cancellationToken: None);
        else
            await _db.EmergenceMaterials.InsertOneAsync(new EmergenceMaterial
            {
                TreeId = treeId, OwnerId = userId, Kind = EmergenceMaterialKind.Upload, Title = title, Body = text,
                Order = stored.Count == 0 ? 0 : stored.Max(x => x.Order) + 1,
            }, cancellationToken: None);
        await NameAsync(treeId, title);
        await TouchAsync(treeId);
        return Ok(ApiResponse<object>.Ok(new { added = true }));
    }

    /// <summary>把一份材料移出范围。方向的依据还指着它的，不能拿走</summary>
    [HttpDelete("trees/{treeId}/materials/{materialId}")]
    public async Task<IActionResult> RemoveMaterial(string treeId, string materialId)
    {
        if (await OwnTreeAsync(treeId) == null) return TreeMissing();
        var nodes = await _db.EmergenceNodes.Find(x => x.TreeId == treeId).ToListAsync(None);
        if (EmergenceTreeRules.UserOf(nodes, materialId) is { } user)
            return Bad($"{user}正在用这份材料，不能移除。可以新开一次涌现。");
        // 讨论和追问里引用过的只是移出范围，旧引用仍点得开
        var cited = await _db.EmergenceProbes.CountDocumentsAsync(x => x.TreeId == treeId && x.Refs.Any(r => r.MaterialId == materialId), cancellationToken: None) > 0 || await _db.EmergenceMessages.CountDocumentsAsync(x => x.TreeId == treeId && x.Refs.Any(r => r.MaterialId == materialId), cancellationToken: None) > 0;
        if (cited)
            await _db.EmergenceMaterials.UpdateOneAsync(x => x.Id == materialId && x.TreeId == treeId, Builders<EmergenceMaterial>.Update.Set(x => x.RemovedAt, DateTime.UtcNow), cancellationToken: None);
        else await _db.EmergenceMaterials.DeleteOneAsync(x => x.Id == materialId && x.TreeId == treeId, None);
        await TouchAsync(treeId);
        return Ok(ApiResponse<object>.Ok(new { removed = true }));
    }

    /// <summary>打开一份原文的全部段落。每次都按读的人此刻的权限重新核对</summary>
    [HttpGet("trees/{treeId}/materials/{materialId}")]
    public async Task<IActionResult> ReadMaterial(string treeId, string materialId)
    {
        var userId = GetUserId();
        var tree = await _db.EmergenceTrees.Find(x => x.Id == treeId && (x.OwnerId == userId || x.IsPublic)).FirstOrDefaultAsync(None);
        if (tree == null) return TreeMissing();
        var material = await _materials.FindAsync(tree, materialId, userId, None);
        if (material == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这份材料已经不在了"));
        return Ok(ApiResponse<object>.Ok(new
        {
            id = material.Material.Id,
            kind = material.Material.Kind,
            title = material.Title,
            storeName = material.StoreName, storeId = material.StoreId, entryId = material.EntryId,
            state = material.State, message = material.Message,
            paragraphs = material.Paragraphs,
            // 引用里存着当时那一段的指纹，页面据此找到它现在在第几段，或者说明原文改过了
            hashes = material.Paragraphs.Select(EmergenceSources.Hash),
            // 标题照样显示，没有段号，也不能引用
            headings = material.Headings.Select(x => new { x.At, x.Text, hash = EmergenceSources.Hash(x.Text) }),
        }));
    }

    /// <summary>还没有名字的，先用放进来的第一份材料叫它，这样离开以后在历史里找得到</summary>
    private Task NameAsync(string treeId, string title) =>
        _db.EmergenceTrees.UpdateOneAsync(x => x.Id == treeId && x.Title == string.Empty, Builders<EmergenceTree>.Update.Set(x => x.Title, EmergencePrompts.Clip(title, 40)), cancellationToken: None);

    private Task TouchAsync(string treeId) =>
        _db.EmergenceTrees.UpdateOneAsync(x => x.Id == treeId, Builders<EmergenceTree>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: None);

    // ─────────────────────────────────────────────
    // 方向
    // ─────────────────────────────────────────────

    [HttpPut("nodes/{nodeId}")]
    public async Task<IActionResult> UpdateNode(string nodeId, [FromBody] UpdateEmergenceNodeRequest request)
    {
        var node = await _db.EmergenceNodes.Find(n => n.Id == nodeId).FirstOrDefaultAsync(None);
        if (node == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这条方向已经不在了"));
        if (await OwnTreeAsync(node.TreeId) == null) return TreeMissing();
        var changes = new List<UpdateDefinition<EmergenceNode>>();
        var set = Builders<EmergenceNode>.Update;
        if (request.Title != null) changes.Add(set.Set(n => n.Title, request.Title.Trim()));
        if (request.Description != null) changes.Add(set.Set(n => n.Description, request.Description.Trim()));
        if (request.Task != null) changes.Add(set.Set(n => n.Task, EmergencePrompts.Clip(request.Task.Trim(), 1000)));
        if (request.Audience != null) changes.Add(set.Set(n => n.Audience, EmergencePrompts.Clip(request.Audience.Trim(), 200)));
        if (request.Status is EmergenceNodeStatus.Idea or EmergenceNodeStatus.Planned or EmergenceNodeStatus.Building or EmergenceNodeStatus.Done)
            changes.Add(set.Set(n => n.Status, request.Status));
        if (request.PositionX.HasValue) changes.Add(set.Set(n => n.PositionX, request.PositionX.Value));
        if (request.PositionY.HasValue) changes.Add(set.Set(n => n.PositionY, request.PositionY.Value));
        if (request.Tags != null) changes.Add(set.Set(n => n.Tags, request.Tags));
        if (request.Kept.HasValue) changes.Add(set.Set(n => n.Kept, request.Kept.Value));
        var all = request.Main == null && request.AddNote == null ? new List<EmergenceNode>() : await _db.EmergenceNodes.Find(x => x.TreeId == node.TreeId).ToListAsync(None);
        if (request.Main is { } main && main != node.Main)
        {
            if (!EmergenceTreeRules.CanMove(all, node)) return Bad("这一条本来就在自己的位置上，不用升降");
            if (!main && EmergenceTreeRules.HasKids(all, nodeId)) return Bad("它下面还有往下拆的，收不回去");
            changes.Add(set.Set(n => n.Main, main));
            changes.Add(set.Set(n => n.Face, main ? EmergenceTreeRules.NextFace(all) : (int?)null));
        }
        if (request.RemoveNoteId != null) changes.Add(set.PullFilter(n => n.Notes, x => x.Id == request.RemoveNoteId));
        if (request.AddNote is { } add)
        {
            if (!EmergenceNoteKind.IsKept(add.Kind) || string.IsNullOrWhiteSpace(add.Text)) return Bad("先写下要一直带着的要求或限制");
            if (await KeepNoteAsync(all, node, add.Kind!, add.Text) is { } full) return Bad(full);
        }
        if (changes.Count > 0) await _db.EmergenceNodes.UpdateOneAsync(n => n.Id == nodeId, set.Combine(changes), cancellationToken: None);
        return Ok(ApiResponse<object>.Ok(new { updated = changes.Count > 0 || request.AddNote != null }));
    }

    /// <summary>把一句要求或限制留在方向上。已经带着的不重复记。返回没记下的原因</summary>
    private async Task<string?> KeepNoteAsync(List<EmergenceNode> nodes, EmergenceNode node, string kind, string text)
    {
        text = EmergencePrompts.Clip(text.ReplaceLineEndings(" ").Trim(), 200);
        if (EmergenceTreeRules.Carried(nodes, node).Any(x => x.Note.Text == text)) return null;
        if (node.Notes.Count >= EmergenceTreeRules.MaxNotes) return $"一条方向最多带 {EmergenceTreeRules.MaxNotes} 句，先去掉不用的";
        var filter = Builders<EmergenceNode>.Filter;
        await _db.EmergenceNodes.UpdateOneAsync(filter.Eq(x => x.Id, node.Id) & filter.Not(filter.ElemMatch(x => x.Notes, x => x.Text == text)),
            Builders<EmergenceNode>.Update.Push(x => x.Notes, new EmergenceNote { Kind = kind, Text = text }), cancellationToken: None);
        return null;
    }

    /// <summary>删除一条方向和它往下长的</summary>
    [HttpDelete("nodes/{nodeId}")]
    public async Task<IActionResult> DeleteNode(string nodeId)
    {
        var node = await _db.EmergenceNodes.Find(n => n.Id == nodeId).FirstOrDefaultAsync(None);
        if (node == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这条方向已经不在了"));
        if (node.NodeType == EmergenceNodeType.Seed) return Bad("原点不能删除");
        if (await OwnTreeAsync(node.TreeId) == null) return TreeMissing();
        var all = await _db.EmergenceNodes.Find(n => n.TreeId == node.TreeId).ToListAsync(None);
        var doomed = new HashSet<string> { nodeId };
        for (var grown = true; grown;)
        {
            grown = false;
            foreach (var child in all.Where(x => x.ParentId != null && doomed.Contains(x.ParentId))) grown |= doomed.Add(child.Id);
        }
        var result = await _db.EmergenceNodes.DeleteManyAsync(n => doomed.Contains(n.Id), None);
        await _db.EmergenceWorks.DeleteManyAsync(x => doomed.Contains(x.NodeId), None);
        await _db.EmergenceProbes.DeleteManyAsync(x => doomed.Contains(x.NodeId), None);
        await _db.EmergenceTrees.UpdateOneAsync(t => t.Id == node.TreeId,
            Builders<EmergenceTree>.Update.Inc(t => t.NodeCount, -(int)result.DeletedCount).Set(t => t.UpdatedAt, DateTime.UtcNow), cancellationToken: None);
        return Ok(ApiResponse<object>.Ok(new { deletedCount = result.DeletedCount }));
    }

    // ─────────────────────────────────────────────
    // 生成：提问、涌现、往下想、接起来、放开了想
    // ─────────────────────────────────────────────

    /// <summary>
    /// 开始一次生成，马上返回任务编号。任务在服务端跑，关掉页面也会写完。
    /// 已经有方向的树再涌现一次，另开一棵，原来的方向和作品不动。
    /// </summary>
    [HttpPost("trees/{treeId}/runs")]
    public async Task<IActionResult> CreateRun(string treeId, [FromBody] CreateEmergenceRunRequest request)
    {
        var userId = GetUserId();
        var tree = await OwnTreeAsync(treeId);
        if (tree == null) return TreeMissing();
        var kind = request.Kind ?? string.Empty;
        if (!EmergenceRunKind.All.Contains(kind)) return Bad("不认识这种生成方式，刷新页面再试");
        var prompt = request.Prompt?.Trim();
        if (prompt?.Length > 2000) return Bad("这句话太长了，控制在 2000 字以内");
        if (kind == EmergenceRunKind.Discuss && string.IsNullOrEmpty(prompt)) return Bad("先写下要问的话");

        if (request.PromptKind != null && !EmergenceNoteKind.IsKnown(request.PromptKind)) return Bad("不认识这句话的种类，刷新页面再试");

        var nodes = await _db.EmergenceNodes.Find(x => x.TreeId == treeId).SortBy(x => x.CreatedAt).ToListAsync(None);
        var expected = 0;
        switch (kind)
        {
            case EmergenceRunKind.Launch: expected = EmergenceTreeRules.LaunchDirections; break;
            case EmergenceRunKind.Explore:
                if (nodes.All(x => x.Id != request.NodeId || x.NodeType == EmergenceNodeType.Seed)) return Bad("要往下想的那一条已经不在了，刷新后再试");
                expected = string.IsNullOrEmpty(prompt) ? 3 : 2;
                break;
            case EmergenceRunKind.Root: expected = 1; break;
            case EmergenceRunKind.Combine:
                if (request.NodeIds is { Count: > 0 } chosen)
                {
                    chosen = chosen.Distinct().ToList();
                    if (chosen.Count < 2) return Bad("至少挑两条才能接起来");
                    if (chosen.Count > 6) return Bad("一次最多接 6 条，先少挑几条");
                    if (chosen.Any(id => nodes.All(x => x.Id != id || x.NodeType == EmergenceNodeType.Seed))) return Bad("挑的有一条已经不在了，刷新后再试");
                    request.NodeIds = chosen;
                    expected = 1;
                    break;
                }
                expected = Math.Min(4, EmergenceTreeRules.OpenPairs(nodes).Count);
                if (expected == 0) return Bad("相邻的方向都已经接起来了");
                break;
            case EmergenceRunKind.Dream: expected = 1; break;
            case EmergenceRunKind.Probe:
                if (nodes.All(x => x.Id != request.NodeId)) return Bad("要追问的那一条已经不在了，刷新后再试");
                if (request.LensId != null)
                {
                    // 问过的直接打开上次的结果，说过不算问题的重新摆出来，都不再调用模型
                    var had = await _db.EmergenceProbes.Find(x => x.Id == EmergenceProbes.IdOf(request.NodeId!, request.LensId)).FirstOrDefaultAsync(None);
                    if (had != null)
                    {
                        if (had.State == EmergenceProbeState.Dropped)
                            await _db.EmergenceProbes.UpdateOneAsync(x => x.Id == had.Id, Builders<EmergenceProbe>.Update.Set(x => x.State, EmergenceProbeState.Open), cancellationToken: None);
                        return Ok(ApiResponse<object>.Ok(new { run = (EmergenceRun?)null, treeId, probeId = had.Id }));
                    }
                    if ((await _lenses.ListAsync(userId)).All(x => x.Id != request.LensId)) return Bad("这张论点已经不在了，换一张再问");
                    expected = 1;
                    break;
                }
                var asked = (await _db.EmergenceProbes.Find(x => x.NodeId == request.NodeId).Project(x => x.Lens.Id).ToListAsync(None)).ToHashSet();
                var deck = (await _lenses.ListAsync(userId)).Where(x => x.Deck == request.Deck).ToList();
                if (deck.Count == 0) return Bad("这副牌已经不在了，换一副再问");
                expected = Math.Min(EmergenceProbes.MaxPerDeck, deck.Count(x => !asked.Contains(x.Id)));
                if (expected == 0) return Bad("这副牌每一张都问过它了，结果在右边");
                break;
        }

        var picked = new List<EmergenceRef>();
        if (kind == EmergenceRunKind.Launch)
        {
            var keep = (request.Picked ?? new List<string>()).ToHashSet(StringComparer.Ordinal);
            picked = (await _db.EmergenceMessages.Find(x => x.TreeId == treeId && x.Role == EmergenceMessageRole.Assistant).SortBy(x => x.CreatedAt).ToListAsync(None))
                .SelectMany(x => x.Refs).DistinctBy(x => x.Key).Where(x => keep.Contains(x.Key)).ToList();
            if (EmergenceTreeRules.HasDirections(nodes)) (tree, picked) = await ForkAsync(tree, picked);
            if (request.Focus != null)
                await _db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id, Builders<EmergenceTree>.Update.Set(x => x.Focus, EmergencePrompts.Clip(request.Focus.Trim(), 200)), cancellationToken: None);
        }

        var run = new EmergenceRun
        {
            TreeId = tree.Id, OwnerId = userId, Kind = kind, Prompt = string.IsNullOrEmpty(prompt) ? null : prompt,
            PromptKind = kind == EmergenceRunKind.Explore && !string.IsNullOrEmpty(prompt) ? request.PromptKind : null,
            NodeId = kind is EmergenceRunKind.Explore or EmergenceRunKind.Probe ? request.NodeId : null,
            NodeIds = kind == EmergenceRunKind.Combine ? request.NodeIds ?? new List<string>() : new List<string>(),
            LensId = kind == EmergenceRunKind.Probe ? request.LensId : null, Deck = kind == EmergenceRunKind.Probe && request.LensId == null ? request.Deck : null, Picked = picked, Expected = expected,
            EstimateSeconds = await EmergenceRunStore.EstimateSecondsAsync(_db, kind, None),
            TaskPermitId = TaskExecutionContext.Current?.PermitId, DeploymentSlug = DeploymentScope.Current,
        };
        if (!await EmergenceRunStore.TryStartAsync(_db, tree.Id, run))
            return Conflict(ApiResponse<object>.Fail("EMERGENCE_BUSY", "上一次还在写，等它写完，或者先点「停下」"));
        if (kind == EmergenceRunKind.Discuss)
        {
            await _db.EmergenceMessages.InsertOneAsync(new EmergenceMessage
            { TreeId = tree.Id, OwnerId = userId, Role = EmergenceMessageRole.User, Text = prompt!, RunId = run.Id }, cancellationToken: None);
            await NameAsync(tree.Id, prompt!);
        }
        // 要求和限制先留在方向上，再去长：这一次和以后往下拆的都带着
        if (EmergenceNoteKind.IsKept(run.PromptKind)) await KeepNoteAsync(nodes, nodes.First(x => x.Id == run.NodeId), run.PromptKind!, prompt!);
        _signal.Notify();
        return Ok(ApiResponse<object>.Ok(new { run, treeId = tree.Id }));
    }

    // ─────────────────────────────────────────────
    // 论点和追问
    // ─────────────────────────────────────────────

    /// <summary>第一篇材料：什么都没放时，点涌现就从这篇长方向。正文给前端放进范围，段落给首页那条河</summary>
    [HttpGet("sample")]
    public IActionResult Sample() =>
        Ok(ApiResponse<object>.Ok(new { title = EmergenceSample.Title, content = EmergenceSample.Content, paragraphs = EmergenceSources.Read(EmergenceSample.Content, EmergenceSample.Title).Paragraphs }));

    /// <summary>自己的论点排在前面，后面是内置的几副</summary>
    [HttpGet("lenses")]
    public async Task<IActionResult> ListLenses()
    {
        var userId = GetUserId();
        var items = await _lenses.ListAsync(userId);
        return Ok(ApiResponse<object>.Ok(new { items, pinned = await _lenses.PinsAsync(userId, items) }));
    }

    /// <summary>置顶哪几张：传整份，按先后</summary>
    [HttpPost("lenses/pins")]
    public async Task<IActionResult> PinLenses([FromBody] PinEmergenceLensesRequest request) =>
        await _lenses.SetPinsAsync(GetUserId(), request.LensIds ?? new()) is { } problem ? Bad(problem) : await ListLenses();

    /// <summary>放进自己的论点。文件在浏览器里拆，这里只收用户看过、留下的那些</summary>
    [HttpPost("lenses")]
    public async Task<IActionResult> AddLenses([FromBody] AddEmergenceLensesRequest request)
    {
        var cards = (request.Items ?? new()).Select(x => new EmergenceLens
        { Deck = x.Deck ?? string.Empty, Part = x.Part, Code = x.Code, Title = x.Title ?? string.Empty, Ask = x.Ask ?? string.Empty, Breaks = x.Breaks, See = x.See, Fix = x.Fix, Source = x.Source, ChosenKinds = x.Kinds }).ToList();
        return await _lenses.AddAsync(GetUserId(), cards) is { } problem ? Bad(problem) : await ListLenses();
    }

    /// <summary>改一张自己的牌属于哪几类推演</summary>
    [HttpPost("lenses/{lensId}/kinds")]
    public async Task<IActionResult> SetLensKinds(string lensId, [FromBody] SetEmergenceLensKindsRequest request) =>
        await _lenses.SetKindsAsync(GetUserId(), lensId, request.Kinds) is { } problem ? Bad(problem) : await ListLenses();

    /// <summary>去掉自己放进来的一副。问过的结果留着</summary>
    [HttpPost("lenses/remove-deck")]
    public async Task<IActionResult> RemoveLensDeck([FromBody] RemoveEmergenceDeckRequest request)
    {
        await _lenses.RemoveDeckAsync(GetUserId(), request.Deck ?? string.Empty);
        return await ListLenses();
    }

    /// <summary>问出来的问题怎么处理：firm 加固，grow 单独做一条，drop 不算问题</summary>
    [HttpPost("probes/{probeId}/settle")]
    public async Task<IActionResult> SettleProbe(string probeId, [FromBody] SettleEmergenceProbeRequest request)
    {
        var userId = GetUserId();
        var probe = await _db.EmergenceProbes.Find(x => x.Id == probeId && x.OwnerId == userId).FirstOrDefaultAsync(None);
        var tree = probe == null ? null : await OwnTreeAsync(probe.TreeId);
        if (probe == null || tree == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这次追问已经不在了，刷新后再看"));
        var state = request.How switch { "firm" => EmergenceProbeState.Firm, "grow" => EmergenceProbeState.Grown, "drop" => EmergenceProbeState.Dropped, _ => null };
        if (state == null) return Bad("不认识这种处理方式，刷新页面再试");
        if (probe.State != EmergenceProbeState.Open) return Ok(ApiResponse<object>.Ok(new { settled = false }));
        var nodes = await _db.EmergenceNodes.Find(x => x.TreeId == tree.Id).SortBy(x => x.CreatedAt).ToListAsync(None);
        var target = nodes.FirstOrDefault(x => x.Id == probe.NodeId);
        if (target == null) return Bad("它问的那一条已经不在了");
        // 先写要求再标成已加固：写不下时问题还在，不会标了金色却没有要求
        if (state == EmergenceProbeState.Firm && await KeepNoteAsync(nodes, target, EmergenceNoteKind.Must, probe.Fix) is { } full) return Bad(full);
        // 连点两次只算一次，不会长出两条
        var settled = await _db.EmergenceProbes.UpdateOneAsync(x => x.Id == probe.Id && x.State == EmergenceProbeState.Open, Builders<EmergenceProbe>.Update.Set(x => x.State, state), cancellationToken: None);
        string? nodeId = null;
        if (state == EmergenceProbeState.Grown && settled.ModifiedCount > 0)
        {
            var grown = EmergenceTreeRules.FromProbe(nodes, target, probe);
            await _db.EmergenceNodes.InsertOneAsync(grown, cancellationToken: None);
            await _db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id, Builders<EmergenceTree>.Update.Inc(x => x.NodeCount, 1), cancellationToken: None);
            // 被继续往下想的，就是主方向
            if (!target.Main && EmergenceTreeRules.CanMove(nodes, target))
                await _db.EmergenceNodes.UpdateOneAsync(x => x.Id == target.Id, Builders<EmergenceNode>.Update.Set(x => x.Main, true).Set(x => x.Face, target.Face ?? EmergenceTreeRules.NextFace(nodes)), cancellationToken: None);
            nodeId = grown.Id;
        }
        await TouchAsync(tree.Id);
        return Ok(ApiResponse<object>.Ok(new { settled = settled.ModifiedCount > 0, nodeId }));
    }

    /// <summary>带着同样的材料和讨论另开一棵。旧树的种子全文也跟过去，变成一份上传的材料</summary>
    private async Task<(EmergenceTree Tree, List<EmergenceRef> Picked)> ForkAsync(EmergenceTree from, List<EmergenceRef> picked)
    {
        var fork = new EmergenceTree
        {
            Title = from.Title, OwnerId = from.OwnerId, SeedSourceType = EmergenceSeedSourceType.Workbench,
            InjectSystemCapabilities = from.InjectSystemCapabilities,
        };
        var materials = await _db.EmergenceMaterials.Find(x => x.TreeId == from.Id).ToListAsync(None);
        if (from.SeedContent.Length > 0)
            materials.Insert(0, new EmergenceMaterial
            {
                Id = EmergenceMaterialKind.SeedId, OwnerId = from.OwnerId, Kind = EmergenceMaterialKind.Upload,
                Title = $"{from.Title}（原文）", Body = from.SeedContent, Order = -1,
            });
        var renamed = new Dictionary<string, string>();
        foreach (var material in materials)
        {
            var id = Guid.NewGuid().ToString("N");
            renamed[material.Id] = id;
            material.Id = id; material.TreeId = fork.Id;
        }
        var messages = await _db.EmergenceMessages.Find(x => x.TreeId == from.Id).SortBy(x => x.CreatedAt).ToListAsync(None);
        foreach (var message in messages)
        {
            message.Id = Guid.NewGuid().ToString("N"); message.TreeId = fork.Id; message.RunId = null;
            message.Refs = message.Refs.Select(Follow).ToList();
        }
        await _db.EmergenceTrees.InsertOneAsync(fork, cancellationToken: None);
        if (materials.Count > 0) await _db.EmergenceMaterials.InsertManyAsync(materials, cancellationToken: None);
        if (messages.Count > 0) await _db.EmergenceMessages.InsertManyAsync(messages, cancellationToken: None);
        return (fork, picked.Select(Follow).ToList());

        EmergenceRef Follow(EmergenceRef x) => new()
        {
            MaterialId = renamed.GetValueOrDefault(x.MaterialId, x.MaterialId), Paragraph = x.Paragraph,
            MaterialTitle = x.MaterialTitle, Quote = x.Quote, Hash = x.Hash,
        };
    }

    [HttpGet("runs/{runId}")]
    public async Task<IActionResult> GetRun(string runId)
    {
        var userId = GetUserId();
        var run = await EmergenceRunStore.ReadAsync(_db, runId, None);
        return run == null || run.OwnerId != userId
            ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这次生成已经不在了"))
            : Ok(ApiResponse<object>.Ok(new { run }));
    }

    /// <summary>停下。已经落位的留着，没写完的不出现</summary>
    [HttpPost("runs/{runId}/cancel")]
    public async Task<IActionResult> CancelRun(string runId)
    {
        var userId = GetUserId();
        var run = await _db.EmergenceRuns.Find(x => x.Id == runId && x.OwnerId == userId).FirstOrDefaultAsync(None);
        if (run == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这次生成已经不在了"));
        // 当场收尾。平台会同时收回执行器的写权限，它看到已经停了就退出，不会再落新的
        if (EmergenceRunStore.IsActive(run)) await EmergenceRunStore.FinishAsync(_db, run, RunStatuses.Cancelled, null);
        return Ok(ApiResponse<object>.Ok(new { cancelled = true }));
    }

    /// <summary>
    /// 接着看一次生成。每次推的是当前的完整样子，断线重连、换个页面再打开，接上就是最新的，不用补历史。
    /// </summary>
    [HttpGet("runs/{runId}/stream")]
    [Produces("text/event-stream")]
    public async Task StreamRun(string runId, CancellationToken ct)
    {
        var userId = GetUserId();
        Response.ContentType = "text/event-stream; charset=utf-8";
        Response.Headers.CacheControl = "no-cache, no-transform";
        Response.Headers["X-Accel-Buffering"] = "no";
        var seen = -1L;
        var quiet = DateTime.UtcNow;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var run = await EmergenceRunStore.ReadAsync(_db, runId, ct);
                if (run == null || run.OwnerId != userId)
                {
                    await WriteAsync("error", new { message = "这次生成已经不在了" });
                    return;
                }
                if (run.Revision != seen)
                {
                    seen = run.Revision;
                    quiet = DateTime.UtcNow;
                    await WriteAsync("snapshot", run);
                }
                if (!EmergenceRunStore.IsActive(run))
                {
                    await WriteAsync("done", new { run.Status, run.Notice });
                    return;
                }
                if (DateTime.UtcNow - quiet > TimeSpan.FromSeconds(10))
                {
                    quiet = DateTime.UtcNow;
                    await Response.WriteAsync(": keepalive\n\n", ct);
                    await Response.Body.FlushAsync(ct);
                }
                await Task.Delay(350, ct);
            }
        }
        catch (OperationCanceledException) { }
        catch (ObjectDisposedException) { }

        async Task WriteAsync(string name, object data)
        {
            await Response.WriteAsync($"event: {name}\ndata: {JsonSerializer.Serialize(data, SseJson)}\n\n", ct);
            await Response.Body.FlushAsync(ct);
        }
    }

    // ─────────────────────────────────────────────
    // 作品
    // ─────────────────────────────────────────────

    /// <summary>把一条方向做成一种作品。做过的返回原来那一件</summary>
    [HttpPost("nodes/{nodeId}/works")]
    public async Task<IActionResult> MakeWork(string nodeId, [FromBody] MakeEmergenceWorkRequest request)
    {
        if (!EmergenceWorkKind.CanMake(request.Kind)) return Bad(request.Kind == EmergenceWorkKind.Deck ? "演示不再新做了，做好的还能打开" : "还不能做成这一种");
        var node = await _db.EmergenceNodes.Find(x => x.Id == nodeId).FirstOrDefaultAsync(None);
        if (node == null || node.NodeType == EmergenceNodeType.Seed) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这条方向已经不在了"));
        var tree = await OwnTreeAsync(node.TreeId);
        if (tree == null) return TreeMissing();
        var work = await _works.GetOrCreateAsync(tree, node, request.Kind!);
        await TouchAsync(tree.Id);
        return Ok(ApiResponse<object>.Ok(new { work = (await _works.ViewAsync(new[] { work }))[0] }));
    }

    /// <summary>接手页按编号读交接内容。只给做这条方向的人</summary>
    [HttpGet("works/{workId}")]
    public async Task<IActionResult> GetWork(string workId)
    {
        var userId = GetUserId();
        return await HandoffAsync(await _db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId).FirstOrDefaultAsync(None));
    }

    /// <summary>从一张做好的网页、演示或托管的短片找回它来自哪条方向。不是从涌现来的返回空</summary>
    [HttpGet("works/by-site/{siteId}")]
    public async Task<IActionResult> GetWorkBySite(string siteId)
    {
        var userId = GetUserId();
        var run = await _db.DesignArtifactRuns.Find(x => x.UserId == userId && x.EmergenceWorkId != null
            && (x.ArtifactSiteId == siteId || x.ProducedArtifactSiteId == siteId || x.QuickCreationPublishedSiteId == siteId)).FirstOrDefaultAsync(None);
        var work = run == null ? null : await _db.EmergenceWorks.Find(x => x.Id == run.EmergenceWorkId && x.OwnerId == userId).FirstOrDefaultAsync(None);
        return work == null ? Ok(ApiResponse<object?>.Ok(null)) : await HandoffAsync(work);
    }

    /// <summary>从一篇存下来的条目找回它来自哪条方向。不是从涌现来的返回空</summary>
    [HttpGet("works/by-entry/{entryId}")]
    public async Task<IActionResult> GetWorkByEntry(string entryId)
    {
        var userId = GetUserId();
        var work = await _db.EmergenceWorks.Find(x => x.EntryId == entryId && x.OwnerId == userId && x.Kind == EmergenceWorkKind.Knowledge).FirstOrDefaultAsync(None);
        return work == null ? Ok(ApiResponse<object?>.Ok(null)) : await HandoffAsync(work);
    }

    private async Task<IActionResult> HandoffAsync(EmergenceWork? work) => work == null
        ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "从涌现带来的内容已经不在了，回到方向重新点一次"))
        : Ok(ApiResponse<object>.Ok(await _works.HandoffAsync(work, GetUserId())));

    /// <summary>试一次：写一件的结果，空是还没试。当场存下来</summary>
    [HttpPut("works/{workId}/trial")]
    public Task<IActionResult> MarkTrial(string workId, [FromBody] MarkEmergenceTrialRequest request) =>
        TrialAsync(workId, work => _works.MarkTrialAsync(work, request.RowId?.Trim() ?? string.Empty, request.Held, request.Finding));

    /// <summary>试一次：结果写回方向，有问题的成为限制，弄清了的成为要求</summary>
    [HttpPost("works/{workId}/trial/settle")]
    public Task<IActionResult> SettleTrial(string workId) => TrialAsync(workId, async work =>
    {
        await _works.SettleTrialAsync(work);
        await TouchAsync(work.TreeId);
    });

    private async Task<IActionResult> TrialAsync(string workId, Func<EmergenceWork, Task> change)
    {
        var userId = GetUserId();
        Task<EmergenceWork> Read() => _db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId && x.Kind == EmergenceWorkKind.Trial).FirstOrDefaultAsync(None);
        if (await Read() is not { } work) return await HandoffAsync(null);
        try { await change(work); }
        catch (EmergenceWorkException ex) { return Bad(ex.Message); }
        return Ok(ApiResponse<object>.Ok(new { work = (await _works.ViewAsync(new[] { await Read() }))[0] }));
    }

    /// <summary>方案现在的全文，送评审之前给用户看。只排不存</summary>
    [HttpPost("works/{workId}/plan")]
    public async Task<IActionResult> PreviewPlan(string workId, [FromBody] ReviewPlanHead? head)
    {
        try { return Ok(ApiResponse<object>.Ok(new { markdown = (await _works.PreparePlanAsync(workId, GetUserId(), Array.Empty<EmergenceHandoff.PlanCheck>(), head)).Markdown })); }
        catch (EmergenceWorkException ex) { return Bad(ex.Message); }
    }

    /// <summary>存下来的条目换一个知识库</summary>
    [HttpPut("works/{workId}/store")]
    public async Task<IActionResult> ChangeStore(string workId, [FromBody] ChangeEmergenceStoreRequest request)
    {
        var userId = GetUserId();
        var work = await _db.EmergenceWorks.Find(x => x.Id == workId && x.OwnerId == userId && x.Kind == EmergenceWorkKind.Knowledge).FirstOrDefaultAsync(None);
        if (work == null) return await HandoffAsync(null);
        try { return await HandoffAsync(await _works.ChangeStoreAsync(work, request.StoreId?.Trim() ?? string.Empty)); }
        catch (EmergenceWorkException ex) { return Bad(ex.Message); }
    }
}

// ── 请求模型 ──

public class CreateEmergenceTreeRequest
{
    public string? Title { get; set; }
    public string? Description { get; set; }
    /// <summary>旧入口的种子全文。空着就是先圈材料</summary>
    public string? SeedContent { get; set; }
    public string? SeedSourceType { get; set; }
    public string? SeedSourceId { get; set; }
    /// <summary>范围里带不带系统能力</summary>
    public bool InjectSystemCapabilities { get; set; }
}

public class UpdateEmergenceTreeRequest
{
    public bool? UseSystem { get; set; }
    public string? Focus { get; set; }
    /// <summary>改目标。空着不改</summary>
    public string? Goal { get; set; }
    /// <summary>目标取自哪一段原文</summary>
    public EmergenceParagraphRequest? GoalFrom { get; set; }
    /// <summary>原点是哪一种：goal / idea / spark。空着不改</summary>
    public string? Drive { get; set; }
}

public class AddEmergenceMaterialsRequest
{
    public List<string>? EntryIds { get; set; }
}

public class AddEmergenceUploadRequest
{
    public string? Title { get; set; }
    public string? Text { get; set; }
}

public class EmergenceLensRequest
{
    public string? Deck { get; set; }
    public string? Part { get; set; }
    public string? Code { get; set; }
    public string? Title { get; set; }
    public string? Ask { get; set; }
    public string? Breaks { get; set; }
    public string? See { get; set; }
    public string? Fix { get; set; }
    public string? Source { get; set; }
    /// <summary>放进来时就选好的类别；不给就按牌面自动归</summary>
    public List<string>? Kinds { get; set; }
}

public class AddEmergenceLensesRequest
{
    public List<EmergenceLensRequest>? Items { get; set; }
}

public class RemoveEmergenceDeckRequest
{
    public string? Deck { get; set; }
}

public class SetEmergenceLensKindsRequest
{
    public List<string>? Kinds { get; set; }
}

public class PinEmergenceLensesRequest
{
    public List<string>? LensIds { get; set; }
}

public class SettleEmergenceProbeRequest
{
    /// <summary>firm / grow / drop</summary>
    public string? How { get; set; }
}

public class EmergenceParagraphRequest
{
    public string? MaterialId { get; set; }
    public int Paragraph { get; set; }
    /// <summary>点的那一段的指纹。页面打开以后原文改过，也不会定成别的一段</summary>
    public string? Hash { get; set; }
}

public class EmergenceNoteRequest
{
    /// <summary>must 要求 / limit 限制</summary>
    public string? Kind { get; set; }
    public string? Text { get; set; }
}

public class UpdateEmergenceNodeRequest
{
    /// <summary>true 升为主方向，false 收回到上一级下面</summary>
    public bool? Main { get; set; }
    public EmergenceNoteRequest? AddNote { get; set; }
    public string? RemoveNoteId { get; set; }
    public string? Title { get; set; }
    public string? Description { get; set; }
    public string? Task { get; set; }
    public string? Audience { get; set; }
    public string? Status { get; set; }
    public double? PositionX { get; set; }
    public double? PositionY { get; set; }
    public List<string>? Tags { get; set; }
    /// <summary>收进或拿出「好想法」袋子</summary>
    public bool? Kept { get; set; }
}

public class CreateEmergenceRunRequest
{
    /// <summary>discuss / launch / explore / root / combine / dream</summary>
    public string? Kind { get; set; }
    /// <summary>提问，或者补的一句话</summary>
    public string? Prompt { get; set; }
    /// <summary>往下想时，这句话是 must 要求 / limit 限制 / idea 创意</summary>
    public string? PromptKind { get; set; }
    public string? NodeId { get; set; }
    /// <summary>追问用的那张论点</summary>
    public string? LensId { get; set; }
    /// <summary>追问用的整副，最多挑三张</summary>
    public string? Deck { get; set; }
    /// <summary>选择台上留下的原文，写成「材料编号:段号」</summary>
    public List<string>? Picked { get; set; }
    /// <summary>接起来时指定的那几条（至少两条）。不给就按相邻两两接</summary>
    public List<string>? NodeIds { get; set; }
    /// <summary>我要做什么</summary>
    public string? Focus { get; set; }
    /// <summary>同一次点击的重试用同一个值，不会跑两次</summary>
    public string? ClientRequestId { get; set; }
}

public class MarkEmergenceTrialRequest
{
    public string? RowId { get; set; }
    public bool? Held { get; set; }
    /// <summary>试出来怎样，或者答案是什么。空着不带就是没改</summary>
    public string? Finding { get; set; }
}

public class MakeEmergenceWorkRequest
{
    public string? Kind { get; set; }
}

public class ChangeEmergenceStoreRequest
{
    public string? StoreId { get; set; }
}
