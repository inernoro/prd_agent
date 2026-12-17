using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 个人公开页 — 聚合展示某用户在 8 个领域中标记为公开的资源。
///
/// 支持的领域：
/// - sites        网页站点 (hosted_sites, Visibility="public")
/// - skills       个人技能 (skills, Visibility="personal" AND IsPublic=true)
/// - documents    文档空间 (document_stores, IsPublic=true)
/// - prompts      文学提示词 (literary_prompts, IsPublic=true)
/// - workspaces   视觉创作工作空间 (image_master_workspaces, IsPublic=true)
/// - emergences   涌现树 (emergence_trees, IsPublic=true)
/// - workflows    工作流 (workflows, IsPublic=true)
///
/// 与点对点分享（ShareLink，/s/**）的区别：
/// - 点对点：用户主动生成链接发给特定对象，私密
/// - 公开页：对应"拖到 Dock 的 🌍 公开槽位"动作，放给所有人看
/// </summary>
[ApiController]
[AllowAnonymous]
[Route("api/public")]
public class PublicProfileController : ControllerBase
{
    private readonly MongoDbContext _db;
    private readonly IHostedSiteService _siteService;
    private readonly IAssetStorage? _storage;

    // 每个领域一次拉取上限，足够首屏展示；真正深度浏览由各自详情页承担
    private const int PerSectionLimit = 24;

    public PublicProfileController(MongoDbContext db, IHostedSiteService siteService, IAssetStorage? storage = null)
    {
        _db = db;
        _siteService = siteService;
        _storage = storage;
    }

    /// <summary>获取个人公开页聚合数据（用户信息 + 8 个领域的公开资源）</summary>
    [HttpGet("u/{username}")]
    public async Task<IActionResult> GetProfile(string username, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(username))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "用户名不能为空"));

        var user = await _db.Users
            .Find(x => x.Username == username && x.Status == UserStatus.Active)
            .FirstOrDefaultAsync(ct);

        if (user == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "用户不存在"));

        var uid = user.UserId;

        // 并行拉取 7 个领域的公开资源
        var sitesTask = _siteService.ListPublicByUserIdAsync(uid, PerSectionLimit, ct);
        var skillsTask = GetPublicSkillsAsync(uid, ct);
        var documentsTask = GetPublicDocumentStoresAsync(uid, ct);
        var promptsTask = GetPublicLiteraryPromptsAsync(uid, ct);
        var workspacesTask = GetPublicWorkspacesAsync(uid, ct);
        var emergencesTask = GetPublicEmergenceTreesAsync(uid, ct);
        var workflowsTask = GetPublicWorkflowsAsync(uid, ct);

        await Task.WhenAll(sitesTask, skillsTask, documentsTask, promptsTask,
                           workspacesTask, emergencesTask, workflowsTask);

        // 二次并行：补齐跨集合引用（workspace 封面图、文档空间主条目摘要）
        var workspaceAssetIds = workspacesTask.Result
            .Where(w => !string.IsNullOrWhiteSpace(w.CoverAssetId))
            .Select(w => w.CoverAssetId!)
            .Distinct()
            .ToList();
        // 没有 CoverAssetId 的 workspace，需要兜底查最近一张资产
        var workspaceIdsNeedingFallback = workspacesTask.Result
            .Where(w => string.IsNullOrWhiteSpace(w.CoverAssetId))
            .Select(w => w.Id)
            .Distinct()
            .ToList();
        var primaryEntryIds = documentsTask.Result
            .Where(d => !string.IsNullOrWhiteSpace(d.PrimaryEntryId))
            .Select(d => d.PrimaryEntryId!)
            .Distinct()
            .ToList();

        var assetsTask = workspaceAssetIds.Count > 0
            ? _db.ImageAssets.Find(Builders<ImageAsset>.Filter.In(x => x.Id, workspaceAssetIds)).ToListAsync(ct)
            : Task.FromResult(new List<ImageAsset>());
        // 兜底封面：按 workspaceId 取最新 1 张资产，用于 CoverAssetId 未设置的场景
        var fallbackAssetsTask = workspaceIdsNeedingFallback.Count > 0
            ? _db.ImageAssets
                .Find(Builders<ImageAsset>.Filter.In(x => x.WorkspaceId, workspaceIdsNeedingFallback!))
                .SortByDescending(x => x.CreatedAt)
                .ToListAsync(ct)
            : Task.FromResult(new List<ImageAsset>());
        var primaryEntriesTask = primaryEntryIds.Count > 0
            ? _db.DocumentEntries.Find(Builders<DocumentEntry>.Filter.In(x => x.Id, primaryEntryIds)).ToListAsync(ct)
            : Task.FromResult(new List<DocumentEntry>());

        await Task.WhenAll(assetsTask, fallbackAssetsTask, primaryEntriesTask);
        var assetMap = assetsTask.Result.ToDictionary(a => a.Id, a => a);
        // 每个 workspace 取最新 1 张作为兜底封面（按 CreatedAt desc 排序后，首次命中即最新）
        var workspaceFallbackCover = new Dictionary<string, ImageAsset>();
        foreach (var a in fallbackAssetsTask.Result)
        {
            if (string.IsNullOrWhiteSpace(a.WorkspaceId)) continue;
            if (!workspaceFallbackCover.ContainsKey(a.WorkspaceId!))
                workspaceFallbackCover[a.WorkspaceId!] = a;
        }
        var primaryMap = primaryEntriesTask.Result.ToDictionary(e => e.Id, e => e);

        var profile = new
        {
            user = new
            {
                username = user.Username,
                displayName = string.IsNullOrWhiteSpace(user.DisplayName) ? user.Username : user.DisplayName,
                avatarFileName = user.AvatarFileName,
                bio = user.Bio,
                profileBackground = user.ProfileBackground,
            },
            sites = new
            {
                items = sitesTask.Result.Select(s => new
                {
                    id = s.Id,
                    title = s.Title,
                    description = s.Description,
                    siteUrl = s.SiteUrl,
                    coverImageUrl = (_storage?.DirectFilms).Resolve(s.Id, s.CoverImageUrl),
                    tags = s.Tags,
                    viewCount = s.ViewCount,
                    publishedAt = s.PublishedAt,
                    updatedAt = s.UpdatedAt,
                    // 标记本站点是「PDF 包装站」，前端据此渲染 PDF 占位卡而不是
                    // 走嵌套 iframe（会被 Chrome 屏蔽，公开页同样会破图）。
                    // 严格匹配 wrapper 形状（HostedSiteService.IsPdfWrapperSite 同款逻辑），
                    // 避免误判"含 PDF 子文件的普通 ZIP 站"。
                    isPdfWrapper = HostedSiteService.IsPdfWrapperSite(s, out _),
                    totalSize = s.TotalSize,
                }).ToList(),
                total = sitesTask.Result.Count,
            },
            skills = new
            {
                items = skillsTask.Result.Select(s => new
                {
                    id = s.Id,
                    skillKey = s.SkillKey,
                    title = s.Title,
                    description = s.Description,
                    icon = s.Icon,
                    category = s.Category,
                    tags = s.Tags,
                    usageCount = s.UsageCount,
                    publishedAt = s.PublishedAt,
                    updatedAt = s.UpdatedAt,
                }).ToList(),
                total = skillsTask.Result.Count,
            },
            documents = new
            {
                items = documentsTask.Result.Select(d =>
                {
                    DocumentEntry? primary = null;
                    if (!string.IsNullOrWhiteSpace(d.PrimaryEntryId))
                        primaryMap.TryGetValue(d.PrimaryEntryId!, out primary);
                    return new
                    {
                        id = d.Id,
                        name = d.Name,
                        description = d.Description,
                        coverImageUrl = d.CoverImageUrl,
                        tags = d.Tags,
                        documentCount = d.DocumentCount,
                        viewCount = d.ViewCount,
                        updatedAt = d.UpdatedAt,
                        // 主条目预览：标题 + 摘要 / ContentIndex 截断
                        primaryEntry = primary == null ? null : new
                        {
                            title = primary.Title,
                            summary = TruncateForPreview(primary.Summary ?? primary.ContentIndex, 200),
                        },
                    };
                }).ToList(),
                total = documentsTask.Result.Count,
            },
            prompts = new
            {
                items = promptsTask.Result.Select(p => new
                {
                    id = p.Id,
                    title = p.Title,
                    scenarioType = p.ScenarioType,
                    forkCount = p.ForkCount,
                    updatedAt = p.UpdatedAt,
                    // 提示词预览：正文前 240 字
                    preview = TruncateForPreview(p.Content),
                }).ToList(),
                total = promptsTask.Result.Count,
            },
            workspaces = new
            {
                items = workspacesTask.Result.Select(w =>
                {
                    string? coverUrl = null;
                    int coverWidth = 0;
                    int coverHeight = 0;
                    if (!string.IsNullOrWhiteSpace(w.CoverAssetId) && assetMap.TryGetValue(w.CoverAssetId!, out var asset))
                    {
                        coverUrl = asset.Url ?? asset.OriginalUrl;
                        coverWidth = asset.Width;
                        coverHeight = asset.Height;
                    }
                    // 兜底：若 CoverAssetId 未设置，取该 workspace 最近一张资产作为封面
                    if (string.IsNullOrWhiteSpace(coverUrl) && workspaceFallbackCover.TryGetValue(w.Id, out var fallback))
                    {
                        coverUrl = fallback.Url ?? fallback.OriginalUrl;
                        coverWidth = fallback.Width;
                        coverHeight = fallback.Height;
                    }
                    return new
                    {
                        id = w.Id,
                        title = w.Title,
                        coverAssetId = w.CoverAssetId,
                        coverUrl,
                        coverWidth,
                        coverHeight,
                        publishedAt = w.PublishedAt,
                        updatedAt = w.UpdatedAt,
                    };
                }).ToList(),
                total = workspacesTask.Result.Count,
            },
            emergences = new
            {
                items = emergencesTask.Result.Select(e => new
                {
                    id = e.Id,
                    title = e.Title,
                    description = e.Description,
                    nodeCount = e.NodeCount,
                    updatedAt = e.UpdatedAt,
                    // 涌现种子预览：优先 SeedContent，截断 240 字
                    seedPreview = TruncateForPreview(e.SeedContent),
                }).ToList(),
                total = emergencesTask.Result.Count,
            },
            workflows = new
            {
                items = workflowsTask.Result.Select(w => new
                {
                    id = w.Id,
                    name = w.Name,
                    description = w.Description,
                    avatarUrl = w.AvatarUrl,
                    tags = w.Tags,
                    executionCount = w.ExecutionCount,
                    updatedAt = w.UpdatedAt,
                    // 工作流结构预览：节点数 + 前 5 个节点类型
                    nodeCount = w.Nodes?.Count ?? 0,
                    nodeTypes = w.Nodes?.Take(5).Select(n => n.NodeType).ToList() ?? new List<string>(),
                }).ToList(),
                total = workflowsTask.Result.Count,
            },
        };

        return Ok(ApiResponse<object>.Ok(profile));
    }

    /// <summary>截取字符串的前 N 个 Unicode code point，超出时追加省略号。</summary>
    private static string? TruncateForPreview(string? raw, int maxChars = 240)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var s = raw.Trim();
        if (s.Length <= maxChars) return s;
        return s[..maxChars] + "…";
    }

    // ─── 私有查询方法：统一按 UpdatedAt 倒序 + limit ───

    private async Task<List<Skill>> GetPublicSkillsAsync(string userId, CancellationToken ct)
    {
        // 个人技能发布到广场：Visibility == "personal" AND IsPublic=true AND OwnerUserId == userId
        var filter = Builders<Skill>.Filter.And(
            Builders<Skill>.Filter.Eq(x => x.Visibility, SkillVisibility.Personal),
            Builders<Skill>.Filter.Eq(x => x.IsPublic, true),
            Builders<Skill>.Filter.Eq(x => x.OwnerUserId, userId),
            Builders<Skill>.Filter.Eq(x => x.IsEnabled, true));

        return await _db.Skills.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }

    private async Task<List<DocumentStore>> GetPublicDocumentStoresAsync(string userId, CancellationToken ct)
    {
        var filter = Builders<DocumentStore>.Filter.And(
            Builders<DocumentStore>.Filter.Eq(x => x.OwnerId, userId),
            Builders<DocumentStore>.Filter.Eq(x => x.IsPublic, true));

        return await _db.DocumentStores.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }

    private async Task<List<LiteraryPrompt>> GetPublicLiteraryPromptsAsync(string userId, CancellationToken ct)
    {
        var filter = Builders<LiteraryPrompt>.Filter.And(
            Builders<LiteraryPrompt>.Filter.Eq(x => x.OwnerUserId, userId),
            Builders<LiteraryPrompt>.Filter.Eq(x => x.IsPublic, true));

        return await _db.LiteraryPrompts.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }

    private async Task<List<ImageMasterWorkspace>> GetPublicWorkspacesAsync(string userId, CancellationToken ct)
    {
        var filter = Builders<ImageMasterWorkspace>.Filter.And(
            Builders<ImageMasterWorkspace>.Filter.Eq(x => x.OwnerUserId, userId),
            Builders<ImageMasterWorkspace>.Filter.Eq(x => x.IsPublic, true));

        return await _db.ImageMasterWorkspaces.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }

    private async Task<List<EmergenceTree>> GetPublicEmergenceTreesAsync(string userId, CancellationToken ct)
    {
        var filter = Builders<EmergenceTree>.Filter.And(
            Builders<EmergenceTree>.Filter.Eq(x => x.OwnerId, userId),
            Builders<EmergenceTree>.Filter.Eq(x => x.IsPublic, true));

        return await _db.EmergenceTrees.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }

    private async Task<List<Workflow>> GetPublicWorkflowsAsync(string userId, CancellationToken ct)
    {
        // Workflow 同时支持 OwnerUserId 和 CreatedBy 两个字段做归属判定
        var filter = Builders<Workflow>.Filter.And(
            Builders<Workflow>.Filter.Eq(x => x.IsPublic, true),
            Builders<Workflow>.Filter.Or(
                Builders<Workflow>.Filter.Eq(x => x.OwnerUserId, userId),
                Builders<Workflow>.Filter.Eq(x => x.CreatedBy, userId)));

        return await _db.Workflows.Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(PerSectionLimit)
            .ToListAsync(ct);
    }
}
