using System.Net;
using System.Security.Cryptography;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using MongoDB.Driver.Core.Servers;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Infrastructure.Services.VisualAgent;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Models.Requests;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models.MultiImage;

namespace PrdAgent.Api.Controllers.Api;

[ApiController]
[Route("api/visual-agent/image-master")]
[Authorize]
[AdminController("visual-agent", AdminPermissionCatalog.VisualAgentUse)]
public class ImageMasterController : ControllerBase
{
    /// <summary>
    /// 视觉创作 Agent 的应用标识（用于水印等功能的隔离）
    /// </summary>
    private const string AppKey = "visual-agent";

    private readonly MongoDbContext _db;
    private readonly Services.LiterarySignals? _signals;
    private readonly IAssetStorage _assetStorage;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ICacheManager _cache;
    private readonly ILogger<ImageMasterController> _logger;
    private readonly IModelDomainService _modelDomain;
    private readonly ILlmGateway _gateway;
    private readonly ILLMRequestContextAccessor _llmRequestContext;
    private readonly IImageDescriptionService _imageDescriptionService;
    private readonly PrdAgent.Api.Services.IVisualModelPolicyService _visualModels;
    private readonly PrdAgent.Api.Services.ImageMasterWorkspaceDeletionService _workspaceDeletion;

    private static readonly TimeSpan IdemExpiry = TimeSpan.FromMinutes(30);
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private static string Sha256Hex(string s)
    {
        var bytes = Encoding.UTF8.GetBytes(s ?? string.Empty);
        var hash = SHA256.HashData(bytes);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static string ComputeContentHash(string? canvasHash, string? assetsHash)
    {
        var ch = (canvasHash ?? string.Empty).Trim();
        var ah = (assetsHash ?? string.Empty).Trim();
        return Sha256Hex($"{ch}|{ah}");
    }

    public ImageMasterController(
        MongoDbContext db,
        IAssetStorage assetStorage,
        IHttpClientFactory httpClientFactory,
        ICacheManager cache,
        ILogger<ImageMasterController> logger,
        IModelDomainService modelDomain,
        ILlmGateway gateway,
        ILLMRequestContextAccessor llmRequestContext,
        IImageDescriptionService imageDescriptionService,
        PrdAgent.Api.Services.IVisualModelPolicyService visualModels,
        Services.LiterarySignals? signals = null)
    {
        _db = db;
        _signals = signals;
        _assetStorage = assetStorage;
        _httpClientFactory = httpClientFactory;
        _cache = cache;
        _logger = logger;
        _modelDomain = modelDomain;
        _gateway = gateway;
        _llmRequestContext = llmRequestContext;
        _imageDescriptionService = imageDescriptionService;
        _visualModels = visualModels;
        _workspaceDeletion = new PrdAgent.Api.Services.ImageMasterWorkspaceDeletionService(db, assetStorage, logger);
    }

    private string GetAdminId() => this.GetRequiredUserId();

    // 记录已删除，客户端断开后也要分别检查原件与副本，避免其中一个回收失败影响另一个。
    private async Task CleanupDeletedAssetFilesAsync(ImageAsset asset)
    {
        var shas = new[] { asset.Sha256, asset.CanvasPreviewSha256 };
        foreach (var sha in shas.OfType<string>().Distinct(StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                if (await _workspaceDeletion.TryDeleteUnreferencedGeneratedImageAsync(sha, CancellationToken.None))
                    _logger.LogInformation("ImageMaster deleted asset file. assetId={AssetId} sha={Sha}", asset.Id, sha);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "ImageMaster delete asset file failed: assetId={AssetId} sha={Sha}", asset.Id, sha);
            }
        }
    }

    private async Task<ImageMasterWorkspace?> GetWorkspaceIfAllowedAsync(string workspaceId, string adminId, CancellationToken ct)
    {
        var wid = (workspaceId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return null;
        var ws = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        if (ws == null) return null;
        if (ws.OwnerUserId == adminId) return ws;
        if (ws.MemberUserIds != null && ws.MemberUserIds.Contains(adminId)) return ws;
        return new ImageMasterWorkspace { Id = ws.Id, OwnerUserId = "__FORBIDDEN__" };
    }

    private static List<string> NormalizeMemberIds(IEnumerable<string>? raw, string ownerId)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        if (raw != null)
        {
            foreach (var x in raw)
            {
                var s = (x ?? string.Empty).Trim();
                if (string.IsNullOrWhiteSpace(s)) continue;
                if (s == ownerId) continue;
                set.Add(s);
            }
        }
        return set.ToList();
    }

    private async Task<(bool ok, string? message)> ValidateAdminUsersAsync(IEnumerable<string> userIds, CancellationToken ct)
    {
        var ids = userIds.Distinct().ToList();
        if (ids.Count == 0) return (true, null);
        var users = await _db.Users.Find(x => ids.Contains(x.UserId)).ToListAsync(ct);
        var found = users.Select(x => x.UserId).ToHashSet();
        var missing = ids.Where(x => !found.Contains(x)).ToList();
        if (missing.Count > 0) return (false, $"成员不存在：{string.Join(",", missing.Take(5))}");
        var nonAdmin = users.Where(x => x.Role != UserRole.ADMIN).Select(x => x.UserId).ToList();
        if (nonAdmin.Count > 0) return (false, $"成员不是 ADMIN：{string.Join(",", nonAdmin.Take(5))}");
        return (true, null);
    }

    [HttpPost("sessions")]
    public async Task<IActionResult> CreateSession([FromBody] CreateSessionRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:sessions:create:{adminId}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        var title = (request?.Title ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(title)) title = "高级视觉创作";
        if (title.Length > 40) title = title[..40].Trim();

        var now = DateTime.UtcNow;
        var s = new ImageMasterSession
        {
            Id = Guid.NewGuid().ToString("N"),
            OwnerUserId = adminId,
            Title = title,
            CreatedAt = now,
            UpdatedAt = now
        };
        await _db.ImageMasterSessions.InsertOneAsync(s, cancellationToken: ct);

        var payload = new { session = s };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:sessions:create:{adminId}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    // ---------------------------
    // Workspace（视觉创作 Agent）
    // ---------------------------

    [HttpGet("workspaces")]
    public async Task<IActionResult> ListWorkspaces([FromQuery] int limit = 20, [FromQuery] int skip = 0, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        limit = Math.Clamp(limit, 1, 50);
        skip = Math.Max(skip, 0);
        var filter = Builders<ImageMasterWorkspace>.Filter.Or(
            Builders<ImageMasterWorkspace>.Filter.Eq(x => x.OwnerUserId, adminId),
            Builders<ImageMasterWorkspace>.Filter.AnyEq(x => x.MemberUserIds, adminId)
        );
        var items = await _db.ImageMasterWorkspaces
            .Find(filter)
            .SortByDescending(x => x.UpdatedAt)
            .Skip(skip)
            .Limit(limit + 1)
            .ToListAsync(ct);

        var hasMore = items.Count > limit;
        if (hasMore) items = items.Take(limit).ToList();

        // Hydrate cover assets (avoid N+1 on client)
        var coverIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var ws in items)
        {
            var single = (ws.CoverAssetId ?? string.Empty).Trim();
            if (!string.IsNullOrWhiteSpace(single)) coverIds.Add(single);
            if (ws.CoverAssetIds != null)
            {
                foreach (var cid in ws.CoverAssetIds)
                {
                    var s = (cid ?? string.Empty).Trim();
                    if (!string.IsNullOrWhiteSpace(s)) coverIds.Add(s);
                }
            }
        }

        Dictionary<string, ImageAsset> coverMap = new(StringComparer.Ordinal);
        if (coverIds.Count > 0)
        {
            var covers = await _db.ImageAssets.Find(x => x.WorkspaceId != null && coverIds.Contains(x.Id)).ToListAsync(ct);
            foreach (var a in covers)
            {
                if (!string.IsNullOrWhiteSpace(a.Id)) coverMap[a.Id] = a;
            }
        }

        var dto = items.Select(ws =>
        {
            var coverAssets = new List<object>();
            var coverIdsOrdered = (ws.CoverAssetIds ?? new List<string>())
                .Select(x => (x ?? string.Empty).Trim())
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Take(6)
                .ToList();
            if (coverIdsOrdered.Count == 0)
            {
                var single = (ws.CoverAssetId ?? string.Empty).Trim();
                if (!string.IsNullOrWhiteSpace(single)) coverIdsOrdered.Add(single);
            }

            foreach (var cid in coverIdsOrdered)
            {
                if (coverMap.TryGetValue(cid, out var a))
                {
                    coverAssets.Add(new { id = a.Id, url = a.CanvasPreviewUrl ?? a.Url, width = a.Width, height = a.Height });
                }
            }

            var contentHash = (ws.ContentHash ?? string.Empty).Trim();
            var coverHash = (ws.CoverHash ?? string.Empty).Trim();
            var coverStale = !string.IsNullOrWhiteSpace(contentHash) && !string.Equals(contentHash, coverHash, StringComparison.Ordinal);

            return new
            {
                id = ws.Id,
                ownerUserId = ws.OwnerUserId,
                title = ws.Title,
                scenarioType = ws.ScenarioType,
                memberUserIds = ws.MemberUserIds ?? new List<string>(),
                coverAssetId = ws.CoverAssetId,
                coverAssetIds = ws.CoverAssetIds ?? new List<string>(),
                coverAssets,
                canvasHash = ws.CanvasHash,
                assetsHash = ws.AssetsHash,
                contentHash = ws.ContentHash,
                coverHash = ws.CoverHash,
                coverStale,
                coverUpdatedAt = ws.CoverUpdatedAt,
                createdAt = ws.CreatedAt,
                updatedAt = ws.UpdatedAt,
                lastOpenedAt = ws.LastOpenedAt,
                articleContent = ws.ArticleContent,
                articleContentWithMarkers = ws.ArticleContentWithMarkers,
                articleWorkflow = ws.ArticleWorkflow,
                folderName = ws.FolderName
            };
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new { items = dto, hasMore }));
    }

    [HttpPost("workspaces")]
    public async Task<IActionResult> CreateWorkspace([FromBody] CreateWorkspaceRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:create:{adminId}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null)
            {
                PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
                return Ok(ApiResponse<object>.Ok(cached));
            }
        }

        var title = (request?.Title ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(title)) title = "未命名";
        if (title.Length > 40) title = title[..40].Trim();

        var scenarioType = (request?.ScenarioType ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(scenarioType)) scenarioType = "image-gen";

        var now = DateTime.UtcNow;
        var assetsHash = Guid.NewGuid().ToString("N");
        var canvasHash = string.Empty;
        var contentHash = ComputeContentHash(canvasHash, assetsHash);
        var ws = new ImageMasterWorkspace
        {
            Id = Guid.NewGuid().ToString("N"),
            OwnerUserId = adminId,
            Title = title,
            ScenarioType = scenarioType,
            MemberUserIds = new List<string>(),
            AssetsHash = assetsHash,
            CanvasHash = canvasHash,
            ContentHash = contentHash,
            CreatedAt = now,
            UpdatedAt = now,
            LastOpenedAt = now
        };
        await _db.ImageMasterWorkspaces.InsertOneAsync(ws, cancellationToken: ct);
        var payload = new { workspace = ws };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:create:{adminId}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }
        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpPut("workspaces/{id}")]
    public async Task<IActionResult> UpdateWorkspace(string id, [FromBody] UpdateWorkspaceRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId != adminId) return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:update:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        var title = (request?.Title ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(title) && title.Length > 40) title = title[..40].Trim();
        var memberIds = request?.MemberUserIds != null ? NormalizeMemberIds(request.MemberUserIds, ws.OwnerUserId) : ws.MemberUserIds ?? new List<string>();
        if (request?.MemberUserIds != null)
        {
            var chk = await ValidateAdminUsersAsync(memberIds, ct);
            if (!chk.ok) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, chk.message ?? "成员无效"));
        }
        var coverAssetId = (request?.CoverAssetId ?? string.Empty).Trim();
        if (coverAssetId.Length > 0 && coverAssetId.Length > 64) coverAssetId = coverAssetId[..64];

        var now = DateTime.UtcNow;
        var update = Builders<ImageMasterWorkspace>.Update
            .Set(x => x.UpdatedAt, now)
            .Set(x => x.MemberUserIds, memberIds);
        if (!string.IsNullOrWhiteSpace(title)) update = update.Set(x => x.Title, title);
        if (request?.CoverAssetId != null) update = update.Set(x => x.CoverAssetId, string.IsNullOrWhiteSpace(coverAssetId) ? null : coverAssetId);
        if (!string.IsNullOrWhiteSpace(request?.ScenarioType)) update = update.Set(x => x.ScenarioType, request.ScenarioType);
        if (request?.FolderName != null) update = update.Set(x => x.FolderName, string.IsNullOrWhiteSpace(request.FolderName) ? null : request.FolderName.Trim());
        if (request?.SelectedPromptId != null)
        {
            var pid = request.SelectedPromptId.Trim();
            update = update.Set(x => x.SelectedPromptId, string.IsNullOrEmpty(pid) ? null : pid);
        }
        if (request?.StylePrompt != null)
        {
            var sp = request.StylePrompt.Trim();
            if (sp.Length > 500) sp = sp[..500];
            update = update.Set(x => x.StylePrompt, string.IsNullOrEmpty(sp) ? null : sp);
        }
        if (request?.SuppressAutoSubmit is { } suppressAutoSubmit)
        {
            update = update.Set(x => x.SuppressAutoSubmit, suppressAutoSubmit);
            if (suppressAutoSubmit) update = update.Set(x => x.IsPublic, false);
        }

        // 文章配图场景：若更新了 articleContent，触发"提交型修改"逻辑（version++、旧流程进历史、清标记；旧图不删，进历史配图）。
        // 判据与写入都与文学页 PUT 共用 LiteraryIllustrationArchive：清空也算换稿，写入以读到的方案版本为条件。
        if (PrdAgent.Api.Services.LiteraryIllustrationArchive.IsContentChange(ws, request?.ArticleContent))
        {
            var outcome = await PrdAgent.Api.Services.LiteraryIllustrationArchive.WriteContentResetAsync(
                _db, ws, request!.ArticleContent!, update, PrdAgent.Api.Services.LiteraryArchiveReason.WebContent, ct);
            if (outcome == PrdAgent.Api.Services.LiteraryIllustrationArchive.ContentResetOutcome.WorkspaceGone)
                return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 在保存过程中被删除了"));
            if (outcome == PrdAgent.Api.Services.LiteraryIllustrationArchive.ContentResetOutcome.KeptChanging)
                return Conflict(ApiResponse<object>.Fail("WORKSPACE_CONTENT_CHANGED", "这篇文章正被别处连续修改，正文没有保存，请刷新后再试。"));
        }
        else
        {
            await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, update, cancellationToken: ct);
        }
        if (request?.SuppressAutoSubmit == true)
        {
            // 先保存关闭意图，再撤回已有投稿；刷新和随后完成的自动投稿都读取同一份意图。
            await _db.Submissions.UpdateManyAsync(
                x => x.WorkspaceId == wid && x.OwnerUserId == adminId && x.ContentType == "visual" && x.IsPublic,
                Builders<Submission>.Update.Set(x => x.IsPublic, false).Set(x => x.UpdatedAt, now),
                cancellationToken: CancellationToken.None);
        }
        var next = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        var payload = new { workspace = next };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:update:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }
        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpPost("workspaces/{id}/generate-title")]
    public async Task<IActionResult> GenerateWorkspaceTitle(string id, [FromBody] GenerateWorkspaceTitleRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var prompt = (request?.Prompt ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(prompt)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "prompt 不能为空"));

        var ws = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId != adminId) return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        try
        {
            var title = await _modelDomain.SuggestWorkspaceTitleAsync(prompt, ct);
            if (!string.IsNullOrWhiteSpace(title))
            {
                if (title.Length > 20) title = title[..20];
                var update = Builders<ImageMasterWorkspace>.Update
                    .Set(x => x.Title, title)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow);
                await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, update, cancellationToken: ct);
            }
            return Ok(ApiResponse<object>.Ok(new { title }));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to generate workspace title for {WorkspaceId}", wid);
            return Ok(ApiResponse<object>.Ok(new { title = ws.Title }));
        }
    }

    /// <summary>取消公开（将 workspace 从广场撤回为私有）</summary>
    [HttpPost("workspaces/{id}/unpublish")]
    public async Task<IActionResult> UnpublishWorkspace(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId != adminId) return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var update = Builders<ImageMasterWorkspace>.Update
            .Set(x => x.IsPublic, false)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);
        await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, update, cancellationToken: ct);

        _logger.LogInformation("[imageMaster] Workspace unpublished: {WorkspaceId} by {AdminId}", wid, adminId);
        return Ok(ApiResponse<object>.Ok(new { id = wid, isPublic = false }));
    }

    [HttpDelete("workspaces/{id}")]
    public async Task<IActionResult> DeleteWorkspace(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await _db.ImageMasterWorkspaces.Find(x => x.Id == wid).FirstOrDefaultAsync(ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId != adminId) return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:delete:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null)
            {
                PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
                return Ok(ApiResponse<object>.Ok(cached));
            }
        }

        var deletion = await _workspaceDeletion.DeleteAsync(wid, CancellationToken.None);
        if (deletion.HasActiveGeneration)
        {
            return Conflict(ApiResponse<object>.Fail(
                ErrorCodes.WORKSPACE_GENERATION_ACTIVE,
                "该项目仍有图片正在生成，请先取消任务并等待状态结束后再删除"));
        }

        var payload = new { deleted = true };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:delete:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }
        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpGet("sessions")]
    public async Task<IActionResult> ListSessions([FromQuery] int limit = 20, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        limit = Math.Clamp(limit, 1, 50);
        var items = await _db.ImageMasterSessions
            .Find(x => x.OwnerUserId == adminId)
            .SortByDescending(x => x.UpdatedAt)
            .Limit(limit)
            .ToListAsync(ct);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    [HttpGet("sessions/{id}")]
    public async Task<IActionResult> GetSession(string id, [FromQuery] int messageLimit = 200, [FromQuery] int assetLimit = 80, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        var sid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(sid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var session = await _db.ImageMasterSessions.Find(x => x.Id == sid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (session == null) return NotFound(ApiResponse<object>.Fail("SESSION_NOT_FOUND", "会话不存在"));

        messageLimit = Math.Clamp(messageLimit, 1, 500);
        assetLimit = Math.Clamp(assetLimit, 1, 200);

        var messages = await _db.ImageMasterMessages
            .Find(x => x.SessionId == sid && x.OwnerUserId == adminId)
            .SortBy(x => x.CreatedAt)
            .Limit(messageLimit)
            .ToListAsync(ct);

        var assets = await _db.ImageAssets
            .Find(x => x.OwnerUserId == adminId)
            .SortByDescending(x => x.CreatedAt)
            .Limit(assetLimit)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { session, messages, assets }));
    }

    [HttpPost("sessions/{id}/messages")]
    public async Task<IActionResult> AddMessage(string id, [FromBody] AddMessageRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var sid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(sid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "sessionId 不能为空"));

        var role = (request?.Role ?? "User").Trim();
        if (role != "User" && role != "Assistant") role = "User";
        var content = (request?.Content ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(content)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "content 不能为空"));
        if (content.Length > 64 * 1024) content = content[..(64 * 1024)];

        var session = await _db.ImageMasterSessions.Find(x => x.Id == sid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (session == null) return NotFound(ApiResponse<object>.Fail("SESSION_NOT_FOUND", "会话不存在"));

        var m = new ImageMasterMessage
        {
            Id = Guid.NewGuid().ToString("N"),
            SessionId = sid,
            OwnerUserId = adminId,
            Role = role,
            Content = content,
            CreatedAt = DateTime.UtcNow
        };
        await _db.ImageMasterMessages.InsertOneAsync(m, cancellationToken: ct);
        await _db.ImageMasterSessions.UpdateOneAsync(
            x => x.Id == sid,
            Builders<ImageMasterSession>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { message = m }));
    }

    [HttpGet("sessions/{id}/canvas")]
    public async Task<IActionResult> GetCanvas(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var sid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(sid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var session = await _db.ImageMasterSessions.Find(x => x.Id == sid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (session == null) return NotFound(ApiResponse<object>.Fail("SESSION_NOT_FOUND", "会话不存在"));

        var canvas = await _db.ImageMasterCanvases
            .Find(x => x.SessionId == sid && x.OwnerUserId == adminId)
            .SortByDescending(x => x.UpdatedAt)
            .ThenByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(ct);
        if (canvas == null)
        {
            return Ok(ApiResponse<object>.Ok(new { canvas = (object?)null }));
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            canvas = new
            {
                id = canvas.Id,
                sessionId = canvas.SessionId,
                schemaVersion = canvas.SchemaVersion,
                payloadJson = canvas.PayloadJson,
                createdAt = canvas.CreatedAt,
                updatedAt = canvas.UpdatedAt
            }
        }));
    }

    [HttpPut("sessions/{id}/canvas")]
    public async Task<IActionResult> SaveCanvas(string id, [FromBody] SaveCanvasRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var sid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(sid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var session = await _db.ImageMasterSessions.Find(x => x.Id == sid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (session == null) return NotFound(ApiResponse<object>.Fail("SESSION_NOT_FOUND", "会话不存在"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:sessions:canvas:save:{adminId}:{sid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        var schemaVersion = request?.SchemaVersion ?? 1;
        if (schemaVersion < 1 || schemaVersion > 1000) schemaVersion = 1;

        var payloadJson = (request?.PayloadJson ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(payloadJson))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "payloadJson 不能为空"));
        }
        // 保护：避免异常大 JSON 打爆 Mongo（画布状态应远小于图片）
        if (Encoding.UTF8.GetByteCount(payloadJson) > 512 * 1024)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "画布数据过大（上限 512KB）"));
        }

        // 基础校验：必须是合法 JSON
        try
        {
            _ = JsonDocument.Parse(payloadJson);
        }
        catch
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "payloadJson 必须是合法 JSON"));
        }

        var now = DateTime.UtcNow;
        var update = Builders<ImageMasterCanvas>.Update
            .Set(x => x.SchemaVersion, schemaVersion)
            .Set(x => x.PayloadJson, payloadJson)
            .Set(x => x.UpdatedAt, now)
            .SetOnInsert(x => x.Id, Guid.NewGuid().ToString("N"))
            .SetOnInsert(x => x.OwnerUserId, adminId)
            .SetOnInsert(x => x.SessionId, sid)
            .SetOnInsert(x => x.CreatedAt, now);

        // 不依赖“唯一索引”：先取最新记录并按 Id 更新；不存在则插入
        var existed = await _db.ImageMasterCanvases
            .Find(x => x.OwnerUserId == adminId && x.SessionId == sid)
            .SortByDescending(x => x.UpdatedAt)
            .ThenByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(ct);

        ImageMasterCanvas? res;
        if (existed != null)
        {
            await _db.ImageMasterCanvases.UpdateOneAsync(
                x => x.Id == existed.Id,
                update,
                cancellationToken: ct);
            res = await _db.ImageMasterCanvases.Find(x => x.Id == existed.Id).FirstOrDefaultAsync(ct);
        }
        else
        {
            var doc = new ImageMasterCanvas
            {
                Id = Guid.NewGuid().ToString("N"),
                OwnerUserId = adminId,
                SessionId = sid,
                SchemaVersion = schemaVersion,
                PayloadJson = payloadJson,
                CreatedAt = now,
                UpdatedAt = now
            };
            await _db.ImageMasterCanvases.InsertOneAsync(doc, cancellationToken: ct);
            res = doc;
        }

        if (res == null)
        {
            return StatusCode(StatusCodes.Status500InternalServerError,
                ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "保存画布失败（数据库未返回结果）"));
        }

        // 更新会话更新时间，便于列表排序
        await _db.ImageMasterSessions.UpdateOneAsync(
            x => x.Id == sid && x.OwnerUserId == adminId,
            Builders<ImageMasterSession>.Update.Set(x => x.UpdatedAt, now),
            cancellationToken: ct);

        var payload = new
        {
            canvas = new
            {
                id = res.Id,
                sessionId = res.SessionId,
                schemaVersion = res.SchemaVersion,
                payloadJson = res.PayloadJson,
                createdAt = res.CreatedAt,
                updatedAt = res.UpdatedAt
            }
        };

        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:sessions:canvas:save:{adminId}:{sid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpGet("workspaces/{id}/detail")]
    public async Task<IActionResult> GetWorkspaceDetail(string id, [FromQuery] int messageLimit = 200, [FromQuery] int assetLimit = 80, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        messageLimit = Math.Clamp(messageLimit, 1, 500);
        assetLimit = Math.Clamp(assetLimit, 1, 200);

        // 取最新的 messageLimit 条（降序取 limit+1 以判断 hasMore，再反转为升序）
        var rawMessages = await _db.ImageMasterMessages
            .Find(x => x.WorkspaceId == wid)
            .SortByDescending(x => x.CreatedAt)
            .Limit(messageLimit + 1)
            .ToListAsync(ct);
        var hasMoreMessages = rawMessages.Count > messageLimit;
        if (hasMoreMessages) rawMessages.RemoveAt(rawMessages.Count - 1);
        rawMessages.Reverse(); // 返回升序
        var messages = rawMessages;

        // 文章配图场景：只返回当前版本的图片，隐藏重新生成的旧版本
        List<ImageAsset> assets;
        if (PrdAgent.Api.Services.LiteraryIllustrationHistory.ShowsCurrentOnly(ws))
        {
            assets = await PrdAgent.Api.Services.LiteraryIllustrationHistory.LoadCurrentForDetailAsync(_db, ws, ct);
        }
        else
        {
            assets = await _db.ImageAssets
                .Find(x => x.WorkspaceId == wid)
                .SortByDescending(x => x.CreatedAt)
                .Limit(assetLimit)
                .ToListAsync(ct);
        }

        var canvas = await ReadWorkspaceCanvasWithPendingRunsAsync(wid, adminId, ct);

        // best-effort：更新 lastOpenedAt + 每用户「最近打开」台账（首页继续上次）
        try
        {
            var now = DateTime.UtcNow;
            await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, Builders<ImageMasterWorkspace>.Update.Set(x => x.LastOpenedAt, now), cancellationToken: ct);
        }
        catch
        {
            // ignore
        }
        // 共享集合里的文章配图工作区属于 literary-agent。若仍写成 visual-agent，
        // 首页会为同一实体保留两条脚印，并生成一个打开后立即弹回首页的错误入口。
        var recentTarget = Services.ImageMasterWorkspacePresentation.Resolve(wid, ws.ScenarioType);
        await RecentOpenTracker.TouchAsync(_db, adminId, recentTarget.AgentKey, wid);

        ImageMasterViewport? viewport = null;
        try
        {
            if (ws.ViewportByUserId != null && ws.ViewportByUserId.TryGetValue(adminId, out var v))
            {
                viewport = v;
            }
        }
        catch
        {
            // ignore
        }

        // 唤醒逻辑：检测 running 状态的 marker，同步 run 的真实状态
        // 后端是状态的唯一来源，前端只是观察者
        await TrySyncRunningMarkersAsync(ws, ct);

        // 兜底：旧数据中 markers 存在但 assetIdByMarkerIndex 为空，通过 prompt 文本匹配修复关联
        await TryBackfillMarkerAssetsAsync(ws, assets, ct);

        return Ok(ApiResponse<object>.Ok(new { workspace = ws, messages, assets, canvas, viewport, hasMoreMessages }));
    }

    [HttpPut("workspaces/{id}/viewport")]
    public async Task<IActionResult> SaveWorkspaceViewport(string id, [FromBody] SaveViewportRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:viewport:save:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        // validate
        var z = request?.Z ?? double.NaN;
        var x = request?.X ?? double.NaN;
        var y = request?.Y ?? double.NaN;
        if (!double.IsFinite(z) || !double.IsFinite(x) || !double.IsFinite(y))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "viewport 参数无效"));
        }
        // 同前端 clamp：0.05 ~ 3
        if (z < 0.05) z = 0.05;
        if (z > 3) z = 3;

        var now = DateTime.UtcNow;
        var vp = new ImageMasterViewport { Z = z, X = x, Y = y, UpdatedAt = now };

        // 仅写入 UI 偏好：不更新 workspace.UpdatedAt，避免列表排序抖动
        var update = Builders<ImageMasterWorkspace>.Update
            .Set($"viewportByUserId.{adminId}", vp)
            .Set(x => x.LastOpenedAt, now);

        await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, update, cancellationToken: ct);

        var payload = new { viewport = vp };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:viewport:save:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpPost("workspaces/{id}/messages")]
    public async Task<IActionResult> AddWorkspaceMessage(string id, [FromBody] AddMessageRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var role = (request?.Role ?? "User").Trim();
        if (role != "User" && role != "Assistant") role = "User";
        var content = (request?.Content ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(content)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "content 不能为空"));
        if (content.Length > 64 * 1024) content = content[..(64 * 1024)];

        var m = new ImageMasterMessage
        {
            Id = Guid.NewGuid().ToString("N"),
            WorkspaceId = wid,
            OwnerUserId = adminId,
            Role = role,
            Content = content,
            CreatedAt = DateTime.UtcNow
        };
        await _db.ImageMasterMessages.InsertOneAsync(m, cancellationToken: ct);
        await _db.ImageMasterWorkspaces.UpdateOneAsync(
            x => x.Id == wid,
            Builders<ImageMasterWorkspace>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { message = m }));
    }

    /// <summary>
    /// 分页加载历史消息（向上滚动加载更早的消息）
    /// before: 游标，取 CreatedAt 小于此值的消息；不传则取最新的
    /// limit: 每页条数，默认 50，范围 1-200
    /// 返回按 CreatedAt 升序排列 + hasMore 标记
    /// </summary>
    [HttpGet("workspaces/{id}/messages")]
    public async Task<IActionResult> ListWorkspaceMessages(
        string id,
        [FromQuery] string? before = null,
        [FromQuery] int limit = 50,
        CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__")
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        limit = Math.Clamp(limit, 1, 200);

        // 构建过滤条件
        var fb = Builders<ImageMasterMessage>.Filter;
        var filter = fb.Eq(x => x.WorkspaceId, wid);

        if (!string.IsNullOrWhiteSpace(before) && DateTime.TryParse(before, null, System.Globalization.DateTimeStyles.RoundtripKind, out var beforeDt))
        {
            filter = fb.And(filter, fb.Lt(x => x.CreatedAt, beforeDt));
        }

        // 取 limit+1 条以判断 hasMore
        var items = await _db.ImageMasterMessages
            .Find(filter)
            .SortByDescending(x => x.CreatedAt)
            .Limit(limit + 1)
            .ToListAsync(ct);

        var hasMore = items.Count > limit;
        if (hasMore) items.RemoveAt(items.Count - 1);

        // 返回时按时间升序（前端期望从早到晚）
        items.Reverse();

        return Ok(ApiResponse<object>.Ok(new { messages = items, hasMore }));
    }

    [HttpGet("workspaces/{id}/canvas")]
    public async Task<IActionResult> GetWorkspaceCanvas(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var canvas = await ReadWorkspaceCanvasWithPendingRunsAsync(wid, adminId, ct);
        if (canvas == null) return Ok(ApiResponse<object>.Ok(new { canvas = (object?)null }));

        return Ok(ApiResponse<object>.Ok(new
        {
            canvas = new
            {
                id = canvas.Id,
                workspaceId = canvas.WorkspaceId,
                schemaVersion = canvas.SchemaVersion,
                payloadJson = canvas.PayloadJson,
                createdAt = canvas.CreatedAt,
                updatedAt = canvas.UpdatedAt
            }
        }));
    }

    // 画布快照可能来自另一页的较早保存。后台运行台账补齐缺失占位，不改存储快照、
    // 不新建任务；详情与单独读取画布必须使用同一兜底，刷新不能把在途任务藏起来。
    private async Task<ImageMasterCanvas?> ReadWorkspaceCanvasWithPendingRunsAsync(string wid, string adminId, CancellationToken ct)
    {
        var canvas = await _db.ImageMasterCanvases.Find(x => x.WorkspaceId == wid)
            .SortByDescending(x => x.UpdatedAt).ThenByDescending(x => x.CreatedAt).FirstOrDefaultAsync(ct);
        var runs = await _db.ImageGenRuns.Find(x => x.WorkspaceId == wid && x.OwnerAdminId == adminId
                && (x.Status == ImageGenRunStatus.Queued || x.Status == ImageGenRunStatus.ScopedQueued || x.Status == ImageGenRunStatus.Running))
            .SortByDescending(x => x.CreatedAt)
            .Project(x => new ImageGenRun { Id = x.Id, TargetCanvasKey = x.TargetCanvasKey, Items = x.Items,
                AppCallerCode = x.AppCallerCode, LogicalModelPublicId = x.LogicalModelPublicId })
            .ToListAsync(ct);
        if (runs.Count == 0) return canvas;
        JsonObject root;
        try { root = string.IsNullOrWhiteSpace(canvas?.PayloadJson)
            ? new JsonObject { ["schemaVersion"] = 1, ["elements"] = new JsonArray() }
            : JsonNode.Parse(canvas.PayloadJson) as JsonObject ?? new JsonObject(); }
        catch (JsonException) { return canvas; }
        if (root["schemaVersion"] is not JsonValue schema || !schema.TryGetValue<int>(out var version)
            || version != 1 || root["elements"] is not JsonArray elements) return canvas;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var changed = false;
        foreach (var run in runs)
        {
            var key = (run.TargetCanvasKey ?? "").Trim();
            if (key.Length == 0 || Services.ImageGenRunWorker.IsLayeringRun(run) || !seen.Add(key)) continue;
            var target = elements.OfType<JsonObject>().FirstOrDefault(x => ReadCanvasStr(x, "id") == key || ReadCanvasStr(x, "key") == key);
            if (target == null)
            {
                target = new JsonObject { ["id"] = key, ["kind"] = "image", ["status"] = "running",
                    ["name"] = run.Items?.FirstOrDefault()?.DisplayPrompt ?? "图片生成", ["x"] = 0, ["y"] = 0, ["w"] = 512, ["h"] = 512 };
                elements.Add(target);
            }
            else if (ReadCanvasStr(target, "status") != "running" || !string.IsNullOrWhiteSpace(ReadCanvasStr(target, "src"))) continue;
            target["runId"] = run.Id;
            changed = true;
        }
        if (!changed) return canvas;
        canvas ??= new ImageMasterCanvas { WorkspaceId = wid, OwnerUserId = adminId };
        canvas.PayloadJson = root.ToJsonString(JsonOptions);
        return canvas;
    }

    [HttpPut("workspaces/{id}/canvas")]
    public async Task<IActionResult> SaveWorkspaceCanvas(string id, [FromBody] SaveCanvasRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:canvas:save:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        var schemaVersion = request?.SchemaVersion ?? 1;
        if (schemaVersion < 1 || schemaVersion > 1000) schemaVersion = 1;

        var payloadJson = (request?.PayloadJson ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(payloadJson))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "payloadJson 不能为空"));
        }
        if (Encoding.UTF8.GetByteCount(payloadJson) > 512 * 1024)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "画布数据过大（上限 512KB）"));
        }
        try
        {
            _ = JsonDocument.Parse(payloadJson);
        }
        catch
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "payloadJson 必须是合法 JSON"));
        }

        var now = DateTime.UtcNow;
        var newCanvasHash = Sha256Hex(payloadJson);
        var assetsHash = (ws.AssetsHash ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(assetsHash))
        {
            assetsHash = Guid.NewGuid().ToString("N");
            await _db.ImageMasterWorkspaces.UpdateOneAsync(
                x => x.Id == wid,
                Builders<ImageMasterWorkspace>.Update.Set(x => x.AssetsHash, assetsHash),
                cancellationToken: ct);
        }
        // 不依赖“唯一索引”：先取最新记录并按 Id 更新；不存在则插入
        var existed = await _db.ImageMasterCanvases
            .Find(x => x.WorkspaceId == wid)
            .SortByDescending(x => x.UpdatedAt)
            .ThenByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(ct);

        ImageMasterCanvas? res;
        if (existed != null)
        {
            var update = Builders<ImageMasterCanvas>.Update
                .Set(x => x.SchemaVersion, schemaVersion)
                .Set(x => x.PayloadJson, payloadJson)
                .Set(x => x.UpdatedAt, now);

            await _db.ImageMasterCanvases.UpdateOneAsync(x => x.Id == existed.Id, update, cancellationToken: ct);
            res = await _db.ImageMasterCanvases.Find(x => x.Id == existed.Id).FirstOrDefaultAsync(ct);
        }
        else
        {
            var doc = new ImageMasterCanvas
            {
                Id = Guid.NewGuid().ToString("N"),
                OwnerUserId = ws.OwnerUserId,
                WorkspaceId = wid,
                SchemaVersion = schemaVersion,
                PayloadJson = payloadJson,
                CreatedAt = now,
                UpdatedAt = now
            };
            await _db.ImageMasterCanvases.InsertOneAsync(doc, cancellationToken: ct);
            res = doc;
        }

        if (res == null)
        {
            return StatusCode(StatusCodes.Status500InternalServerError,
                ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "保存画布失败（数据库未返回结果）"));
        }

        // 真实画布变更才更新 contentHash（避免“无变化也刷新封面”）
        var updateWs = Builders<ImageMasterWorkspace>.Update.Set(x => x.UpdatedAt, now);
        if (!string.Equals((ws.CanvasHash ?? string.Empty).Trim(), newCanvasHash, StringComparison.Ordinal))
        {
            var newContentHash = ComputeContentHash(newCanvasHash, assetsHash);
            updateWs = updateWs
                .Set(x => x.CanvasHash, newCanvasHash)
                .Set(x => x.ContentHash, newContentHash);
        }
        await _db.ImageMasterWorkspaces.UpdateOneAsync(x => x.Id == wid, updateWs, cancellationToken: ct);

        var payload = new
        {
            canvas = new
            {
                id = res.Id,
                workspaceId = res.WorkspaceId,
                schemaVersion = res.SchemaVersion,
                payloadJson = res.PayloadJson,
                createdAt = res.CreatedAt,
                updatedAt = res.UpdatedAt
            }
        };

        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:canvas:save:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    private static string ReadCanvasStr(JsonObject o, string key)
    {
        var v = o[key];
        if (v is JsonValue jv && jv.TryGetValue<string>(out var s)) return (s ?? string.Empty).Trim();
        return string.Empty;
    }

    /// <summary>
    /// 画布对账兜底：扫描画布上仍停在 running / 无图 error 的占位元素，按 image_gen_runs 的 TargetCanvasKey
    /// 反查真实结果，修复"后端已生成或已失败、但画布占位卡死"的状态。
    /// 关键：按"画布元素 id == run.TargetCanvasKey"匹配，不依赖前端持久化 runId，
    /// 因此能拯救历史上 runId 未落库的孤儿占位。dryRun=true 时只报告不落库。
    /// </summary>
    [HttpPost("workspaces/{id}/canvas/reconcile")]
    public async Task<IActionResult> ReconcileWorkspaceCanvas(string id, [FromQuery] bool dryRun = false, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        // OCC 重试：对账期间 Worker 可能也在写画布
        for (var attempt = 0; attempt < 3; attempt++)
        {
            var canvas = await _db.ImageMasterCanvases
                .Find(x => x.WorkspaceId == wid)
                .SortByDescending(x => x.UpdatedAt).ThenByDescending(x => x.CreatedAt)
                .FirstOrDefaultAsync(ct);
            if (canvas == null || string.IsNullOrWhiteSpace((canvas.PayloadJson ?? string.Empty).Trim()))
                return Ok(ApiResponse<object>.Ok(new { reconciled = Array.Empty<object>(), updated = false, dryRun }));

            JsonNode? root;
            try { root = JsonNode.Parse(canvas.PayloadJson); } catch { return Ok(ApiResponse<object>.Ok(new { reconciled = Array.Empty<object>(), updated = false, dryRun })); }
            var elements = root?["elements"] as JsonArray;
            if (elements == null) return Ok(ApiResponse<object>.Ok(new { reconciled = Array.Empty<object>(), updated = false, dryRun }));

            var report = new List<object>();
            var mutated = false;

            foreach (var n in elements)
            {
                if (n is not JsonObject o) continue;
                var status = ReadCanvasStr(o, "status");
                var hasSrc = !string.IsNullOrWhiteSpace(ReadCanvasStr(o, "src"));
                // 卡死占位：running，或 error 但没图（error 也可能其实后端已成功）
                var isStuck = status == "running" || (status == "error" && !hasSrc);
                if (!isStuck) continue;

                var key = ReadCanvasStr(o, "id");
                if (string.IsNullOrWhiteSpace(key)) key = ReadCanvasStr(o, "key");
                if (string.IsNullOrWhiteSpace(key)) continue;

                // 对账查询同样按部署作用域过滤（Codex P2 R5）：同一 workspace 在两个分支预览
                // 各建过 run 时，不过滤会把兄弟部署的结果/失败写回本分支画布。
                var reconcileScope = PrdAgent.Core.Models.DeploymentScope.Current;
                var run = await _db.ImageGenRuns
                    .Find(x => x.OwnerAdminId == adminId && x.WorkspaceId == wid && x.TargetCanvasKey == key
                        && x.DeploymentSlug == reconcileScope)
                    .SortByDescending(x => x.CreatedAt)
                    .FirstOrDefaultAsync(ct);
                if (run == null) { report.Add(new { key, action = "no-run" }); continue; }

                if (run.Status == ImageGenRunStatus.Completed)
                {
                    var item = await _db.ImageGenRunItems
                        .Find(x => x.RunId == run.Id && x.OwnerAdminId == adminId && x.Status == ImageGenRunItemStatus.Done && x.Url != null && x.Url != "")
                        .SortBy(x => x.ItemIndex).ThenBy(x => x.ImageIndex)
                        .FirstOrDefaultAsync(ct);
                    if (item != null && !string.IsNullOrWhiteSpace(item.Url))
                    {
                        var asset = await _db.ImageAssets
                            .Find(x => x.WorkspaceId == wid && (x.Url == item.Url || x.OriginalUrl == item.Url))
                            .FirstOrDefaultAsync(ct);
                        o["kind"] = "image";
                        o["status"] = "done";
                        o["syncStatus"] = "synced";
                        o["syncError"] = null;
                        o["src"] = item.Url;
                        if (asset != null)
                        {
                            o["assetId"] = asset.Id;
                            o["sha256"] = asset.Sha256;
                            if (!string.IsNullOrWhiteSpace(asset.OriginalUrl)) o["originalSrc"] = asset.OriginalUrl;
                            if (!string.IsNullOrWhiteSpace(asset.OriginalSha256)) o["originalSha256"] = asset.OriginalSha256;
                        }
                        if (!string.IsNullOrWhiteSpace(item.Prompt)) o["prompt"] = item.Prompt;
                        mutated = true;
                        report.Add(new
                        {
                            key,
                            action = "recovered",
                            runId = run.Id,
                            src = item.Url,
                            assetId = asset?.Id,
                            sha256 = asset?.Sha256,
                            originalSrc = asset?.OriginalUrl,
                            originalSha256 = asset?.OriginalSha256,
                            prompt = item.Prompt
                        });
                    }
                    else
                    {
                        if (status != "error") { o["status"] = "error"; o["errorMessage"] = "生成完成但无图片数据"; mutated = true; }
                        report.Add(new { key, action = "marked-error", runId = run.Id, errorMessage = "生成完成但无图片数据" });
                    }
                }
                else if (run.Status is ImageGenRunStatus.Failed or ImageGenRunStatus.Cancelled)
                {
                    var failItem = await _db.ImageGenRunItems
                        .Find(x => x.RunId == run.Id && x.OwnerAdminId == adminId && x.ErrorMessage != null && x.ErrorMessage != "")
                        .FirstOrDefaultAsync(ct);
                    var msg = run.Status == ImageGenRunStatus.Cancelled
                        ? "已取消"
                        : (string.IsNullOrWhiteSpace(failItem?.ErrorMessage) ? "生成失败" : failItem!.ErrorMessage!);
                    if (status != "error") { o["status"] = "error"; o["errorMessage"] = msg; o["syncStatus"] = "failed"; mutated = true; }
                    report.Add(new { key, action = status == "error" ? "already-error" : "marked-error", runId = run.Id, runStatus = run.Status.ToString(), errorMessage = msg });
                }
                else
                {
                    // Queued / Running：后端仍在处理，保留占位
                    report.Add(new { key, action = "in-progress", runId = run.Id, runStatus = run.Status.ToString() });
                }
            }

            if (!mutated || dryRun)
                return Ok(ApiResponse<object>.Ok(new { reconciled = report, updated = false, dryRun }));

            var newJson = root!.ToJsonString(new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
            var nowTs = DateTime.UtcNow;
            var updRes = await _db.ImageMasterCanvases.UpdateOneAsync(
                x => x.Id == canvas.Id && x.UpdatedAt == canvas.UpdatedAt,
                Builders<ImageMasterCanvas>.Update.Set(x => x.PayloadJson, newJson).Set(x => x.UpdatedAt, nowTs),
                cancellationToken: ct);
            if (updRes.ModifiedCount > 0)
                return Ok(ApiResponse<object>.Ok(new { reconciled = report, updated = true, dryRun = false }));
            // OCC 冲突 → 重试整轮
        }

        return Ok(ApiResponse<object>.Ok(new { reconciled = Array.Empty<object>(), updated = false, conflict = true }));
    }

    private const int MaxWorkspaceFileBytes = 15 * 1024 * 1024;

    // 本地文件单独走 multipart，避免在浏览器、请求体、服务端同时构造整张图的 Base64。
    [HttpPost("workspaces/{id}/assets/file")]
    [RequestSizeLimit(MaxWorkspaceFileBytes + 64 * 1024)]
    public Task<IActionResult> UploadWorkspaceFile(string id, IFormFile file, [FromForm] string? prompt,
        [FromForm] int? width, [FromForm] int? height, CancellationToken ct)
        => SaveWorkspaceAssetAsync(id, new UploadAssetRequest { Prompt = prompt, Width = width, Height = height }, file, ct);

    [HttpPost("workspaces/{id}/assets")]
    public Task<IActionResult> UploadWorkspaceAsset(string id, [FromBody] UploadAssetRequest request, CancellationToken ct)
        => SaveWorkspaceAssetAsync(id, request, null, ct);

    private async Task<IActionResult> SaveWorkspaceAssetAsync(string id, UploadAssetRequest request, IFormFile? file, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:assets:upload:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        byte[] bytes;
        string mime;
        if (file != null)
        {
            if (file.Length == 0)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "图片为空，请重新选择"));
            if (file.Length > MaxWorkspaceFileBytes)
                return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "原图超过 15 MB，请裁剪后再上传"));
            mime = file.ContentType.Split(';')[0].Trim().ToLowerInvariant();
            bytes = new byte[(int)file.Length];
            await using var stream = file.OpenReadStream();
            await stream.ReadExactlyAsync(bytes, ct);
        }
        else if (!string.IsNullOrWhiteSpace(request?.SourceUrl))
        {
            var src = request!.SourceUrl!.Trim();
            if (!TryValidateExternalImageUrl(src, out var uri))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "sourceUrl 无效或不安全"));
            }
            (bytes, mime) = await DownloadExternalAsync(uri!, ct);
        }
        else
        {
            var raw = (request?.Data ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(raw))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "data/sourceUrl 不能为空"));
            }
            if (!TryDecodeDataUrlOrBase64(raw, out mime, out bytes))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "data 格式无效"));
            }
        }

        if (bytes.LongLength > MaxWorkspaceFileBytes)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "图片过大（上限 15MB）"));
        }
        if (!mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持图片"));
        }

        var stored = await _assetStorage.SaveAsync(bytes, mime, ct, domain: AppDomainPaths.DomainVisualAgent, type: AppDomainPaths.TypeImg);

        var asset = new ImageAsset
        {
            Id = Guid.NewGuid().ToString("N"),
            OwnerUserId = adminId,
            WorkspaceId = wid,
            Sha256 = stored.Sha256,
            Mime = stored.Mime,
            SizeBytes = stored.SizeBytes,
            Url = stored.Url,
            Prompt = (request?.Prompt ?? string.Empty).Trim(),
            CreatedAt = DateTime.UtcNow,
            ArticleInsertionIndex = request?.ArticleInsertionIndex,
            OriginalMarkerText = string.IsNullOrWhiteSpace(request?.OriginalMarkerText) ? null : request!.OriginalMarkerText!.Trim(),
        };
        if (asset.Prompt != null && asset.Prompt.Length > 300) asset.Prompt = asset.Prompt[..300].Trim();
        asset.OriginalMarkerText = PrdAgent.Core.Services.LiteraryMcpWorkflow.ClampOriginalMarkerText(asset.OriginalMarkerText);
        if (file == null)
        {
            if (request?.Width is > 0 and < 20000) asset.Width = request.Width.Value;
            if (request?.Height is > 0 and < 20000) asset.Height = request.Height.Value;
        }
        else
        {
            // 读不到文件头或不生成副本的格式沿用前端校验过的尺寸，长截图按总像素判断。
            if (request?.Width is > 0 && request.Height is > 0 &&
                (long)request.Width.Value * request.Height.Value <= CanvasPreview.MaxPixels)
            {
                asset.Width = request.Width.Value;
                asset.Height = request.Height.Value;
            }
            try
            {
                var preview = await CanvasPreview.PrepareAsync(asset, bytes, ct);
                if (preview != null)
                {
                    var copy = await _assetStorage.SaveAsync(preview.Bytes, preview.Mime, ct,
                        domain: AppDomainPaths.DomainVisualAgent, type: AppDomainPaths.TypeImg);
                    asset.CanvasPreviewUrl = copy.Url;
                    asset.CanvasPreviewSha256 = copy.Sha256;
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // 副本缺失仍可用原件，不要把成功的原图上传标成失败。
                _logger.LogWarning(ex, "画板预览生成失败，使用原图 {AssetId}", asset.Id);
            }
        }

        // 文章配图：同一位置重新上传不再删除旧图（用户要能在「历史配图」里找回）。
        // 新图盖上当前版本号，「当前挂哪张」由指针 + 版本判定，导出/投稿不会再被旧图打乱顺序。
        if (asset.ArticleInsertionIndex.HasValue)
        {
            var idx = asset.ArticleInsertionIndex.Value;
            if (idx < 0) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "articleInsertionIndex 无效"));
            if (ws.ArticleWorkflow != null)
            {
                await PrdAgent.Api.Services.LiteraryIllustrationArchive.StampUnversionedAsync(_db, wid, ws.ArticleWorkflow.Version);
                asset.ArticleWorkflowVersion = ws.ArticleWorkflow.Version;
            }
        }

        try
        {
            await _db.ImageAssets.InsertOneAsync(asset, cancellationToken: ct);
        }
        catch
        {
            throw;
        }

        // Fire-and-forget: 异步提取图片描述（用于多图组合功能）
        _ = _imageDescriptionService.ExtractDescriptionAsync(asset.Id);

        // 资产变化：更新 assetsHash/contentHash（不改封面）
        var now = DateTime.UtcNow;
        var newAssetsHash = Guid.NewGuid().ToString("N");
        var canvasHash = (ws.CanvasHash ?? string.Empty).Trim();
        var newContentHash = ComputeContentHash(canvasHash, newAssetsHash);
        await _db.ImageMasterWorkspaces.UpdateOneAsync(
            x => x.Id == wid,
            Builders<ImageMasterWorkspace>.Update
                .Set(x => x.UpdatedAt, now)
                .Set(x => x.AssetsHash, newAssetsHash)
                .Set(x => x.ContentHash, newContentHash),
            cancellationToken: ct);

        // 文章配图：写入/推进 workflow（doneCount/phase），用于前端恢复进度与禁止跳未来。
        // 定向写入这一个标记，不再整份覆盖 ArticleWorkflow（会抹掉并发中其它标记的任务状态与指针）。
        if (asset.ArticleInsertionIndex.HasValue)
        {
            var idx = asset.ArticleInsertionIndex.Value;
            if (ws.ArticleWorkflow != null)
            {
                // 挂不上 = 存图期间配图方案换了版本：图留在历史里，但不能报成「已挂到正文」
                if (!await PrdAgent.Api.Services.LiteraryMarkerWrites.PointMarkerAsync(_db, wid, ws.ArticleWorkflow.Version, idx, asset.Id))
                    return Conflict(ApiResponse<object>.Fail("WORKSPACE_CONTENT_CHANGED",
                        "保存图片期间这篇文章的配图方案已更新，这张图没有挂到正文上（已留在历史配图里）。请刷新后重试。"));
            }
            else
            {
                var wf = new ArticleIllustrationWorkflow
                {
                    AssetIdByMarkerIndex = new Dictionary<string, string>(StringComparer.Ordinal) { [idx.ToString()] = asset.Id },
                    DoneImageCount = 1,
                    ExpectedImageCount = 0,
                    UpdatedAt = DateTime.UtcNow,
                };
                await _db.ImageMasterWorkspaces.UpdateOneAsync(
                    x => x.Id == wid && x.ArticleWorkflow == null,
                    Builders<ImageMasterWorkspace>.Update.Set(x => x.ArticleWorkflow, wf),
                    cancellationToken: ct);
            }
        }

        // 初始封面：仅在完全没有封面时，设置第一张（避免空白；不会覆盖后续 refresh/手动选择）
        await _db.ImageMasterWorkspaces.UpdateOneAsync(
            x => x.Id == wid && (x.CoverAssetId == null) && (x.CoverAssetIds == null || x.CoverAssetIds.Count == 0),
            Builders<ImageMasterWorkspace>.Update
                .Set(x => x.CoverAssetId, asset.Id)
                .Set(x => x.CoverAssetIds, new List<string> { asset.Id })
                .Set(x => x.CoverHash, newContentHash)
                .Set(x => x.CoverUpdatedAt, now),
            cancellationToken: ct);

        var payload = new { asset };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:assets:upload:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }
        return Ok(ApiResponse<object>.Ok(payload));
    }

    /// <summary>
    /// ImageMaster：创建“可断线继续”的生图任务 runId。
    /// - 后台执行：生图 -> 落 COS -> 写入 workspace 资产 -> 回填画布元素（TargetKey）
    /// - 前端即使关闭页面，任务也会继续；下次打开 workspace 会从服务器恢复结果
    /// </summary>
    [HttpPost("workspaces/{id}/image-gen/runs")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> CreateWorkspaceImageGenRun(string id, [FromBody] CreateWorkspaceImageGenRunRequest request, CancellationToken ct)
    {
        var traceId = HttpContext.TraceIdentifier;
        try
        {
            var adminId = GetAdminId();

            // === [DEBUG] Log incoming request body from frontend ===
            var imageRefsDebug = request?.ImageRefs != null && request.ImageRefs.Count > 0
                ? string.Join(", ", request.ImageRefs.Select(r =>
                    $"@img{r.RefId}:{r.Label}(sha={r.AssetSha256?[..Math.Min(8, r.AssetSha256?.Length ?? 0)]}...)"))
                : "(none)";
            _logger.LogInformation(
                "[CreateWorkspaceImageGenRun] Incoming Request:\n" +
                "  TraceId: {TraceId}\n" +
                "  WorkspaceId: {WorkspaceId}\n" +
                "  AdminId: {AdminId}\n" +
                "  Prompt: {Prompt}\n" +
                "  TargetKey: {TargetKey}\n" +
                "  ConfigModelId: {ConfigModelId}\n" +
                "  PlatformId: {PlatformId}\n" +
                "  ModelId: {ModelId}\n" +
                "  Size: {Size}\n" +
                "  InitImageAssetSha256: {InitSha}\n" +
                "  ImageRefs Count: {ImageRefsCount}\n" +
                "  ImageRefs: {ImageRefs}",
                traceId,
                id,
                adminId,
                request?.Prompt,
                request?.TargetKey,
                request?.ConfigModelId,
                request?.PlatformId,
                request?.ModelId,
                request?.Size,
                request?.InitImageAssetSha256,
                request?.ImageRefs?.Count ?? 0,
                imageRefsDebug);

            var wid = (id ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

            var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
            if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
            if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

            var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
            if (idemKey.Length > 200) idemKey = idemKey[..200];
            // 幂等键按部署作用域隔离：前端确定性键（imRun_{workspaceId}_{key}）在共享 Mongo 下
            // 会跨分支预览撞车（Codex P1），预览侧加 "{scope}::" 前缀；生产原样（兼容存量）。
            idemKey = DeploymentScope.ScopeIdempotencyKey(idemKey);
            if (!string.IsNullOrWhiteSpace(idemKey))
            {
                var existed = await _db.ImageGenRuns.Find(x => x.OwnerAdminId == adminId && x.IdempotencyKey == idemKey).FirstOrDefaultAsync(ct);
                if (existed != null)
                {
                    PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
                    return Ok(ApiResponse<object>.Ok(new { runId = existed.Id }));
                }
            }

            var prompt = (request?.Prompt ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(prompt)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "prompt 不能为空"));

            // 剥离前端追加的生图意图前缀（该前缀仅用于 LLM 调用，不应存入展示字段）
            const string imageGenPrefix = "Generate an image based on the following description:\n";
            var displayPrompt = prompt.StartsWith(imageGenPrefix, StringComparison.Ordinal)
                ? prompt[imageGenPrefix.Length..].Trim()
                : prompt;

            // 语义分层：MAP 只认 LLMGW 发布的通用能力标识，不感知上游平台与具体模型。
            // 这个判定必须**最先**算出来：既要在模型必填校验之前（否则分层请求会先被
            // 「必须提供模型」挡掉），也要在风格提示词拼接之前——分层的 prompt 是拆法指令，
            // 把画风要求拼进去等于让模型去「按这个风格重画」，不是拆图。
            var isLayering = string.Equals(
                (request?.Operation ?? string.Empty).Trim(), "layering", StringComparison.OrdinalIgnoreCase);

            // 风格统一：若 workspace 设置了 StylePrompt，自动拼接到用户 prompt 后面
            var stylePrompt = isLayering ? string.Empty : (ws.StylePrompt ?? string.Empty).Trim();
            if (!string.IsNullOrWhiteSpace(stylePrompt))
            {
                prompt = $"{prompt}\n\n风格要求：{stylePrompt}";
                _logger.LogInformation("[CreateWorkspaceImageGenRun] StylePrompt applied: {StylePrompt}", stylePrompt);
            }

            // 从涌现带来的海报：把能写上去的原文和不能出现的话接在后面，只给模型看。要不要接，由涌现那边看参考图是不是这块画布画的。
            var emergencePrompt = isLayering || ws.EmergenceWorkId == null ? null
                : await HttpContext.RequestServices.GetRequiredService<PrdAgent.Api.Services.Emergence.EmergenceWorkService>().PosterPromptAsync(ws.EmergenceWorkId, adminId, prompt, wid,
                    (request?.ImageRefs ?? []).SelectMany(x => new[] { x.AssetSha256, x.Url }).Append(request?.InitImageAssetSha256).Where(x => !string.IsNullOrWhiteSpace(x)).ToList());

            var targetKey = (request?.TargetKey ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(targetKey)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "targetKey 不能为空"));

            // 模型：configModelId 或 platformId+modelId
            var cfgModelId = (request?.ConfigModelId ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(cfgModelId)) cfgModelId = null;
            var platformId = (request?.PlatformId ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(platformId)) platformId = null;
            var modelId = (request?.ModelId ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(modelId)) modelId = null;
            if (!isLayering)
            {
                var policy = await _visualModels.ReadAsync(ct);
                var selected = policy.Select(modelId);
                if (selected is null || !string.IsNullOrWhiteSpace(cfgModelId)
                    || (!string.IsNullOrWhiteSpace(platformId) && platformId != "logical-model"))
                    return BadRequest(ApiResponse<object>.Fail("VISUAL_MODEL_NOT_ALLOWED",
                        "当前模型未开放或默认模型尚未配置，请重新选择或联系管理员。"));
                modelId = selected;
                platformId = "logical-model";
                cfgModelId = null;
            }

            var size = string.IsNullOrWhiteSpace(request?.Size) ? "1024x1024" : request!.Size!.Trim();
            var responseFormat = string.IsNullOrWhiteSpace(request?.ResponseFormat) ? "url" : request!.ResponseFormat!.Trim();

            // 首帧引用：允许任意已落盘的 sha（不强制必须属于当前 workspace 的 ImageAssets 记录）
            var initSha = (request?.InitImageAssetSha256 ?? string.Empty).Trim().ToLowerInvariant();
            if (!string.IsNullOrWhiteSpace(initSha))
            {
                if (initSha.Length != 64 || !Regex.IsMatch(initSha, "^[0-9a-f]{64}$"))
                {
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "initImageAssetSha256 格式不正确"));
                }
                var found = await _assetStorage.TryReadByShaAsync(initSha, ct, domain: AppDomainPaths.DomainVisualAgent, type: AppDomainPaths.TypeImg);
                if (found == null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "参考图文件不存在或不可用"));
            }
            else
            {
                initSha = null;
            }

            var submittedImageRefCount = request?.ImageRefs?.Count > 0
                ? request.ImageRefs.Count
                : string.IsNullOrWhiteSpace(initSha) ? 0 : 1;
            var referenceValidation = ImageReferenceContract.ValidateDeclared(
                request?.ExpectedImageRefCount,
                submittedImageRefCount,
                !string.IsNullOrWhiteSpace(request?.MaskBase64));
            if (!referenceValidation.IsValid)
            {
                var message = referenceValidation.ErrorCode == ImageReferenceContract.RequiredCountCode
                    ? "请求缺少参考图数量声明，这次没有生成。请刷新页面后重新提交。"
                    : $"参考图没有完整传到生成任务：应有 {referenceValidation.ExpectedCount} 张，实际收到 {referenceValidation.SubmittedCount} 张。这次没有生成，请重新选择参考图后再试。";
                return BadRequest(ApiResponse<object>.Fail(
                    referenceValidation.ErrorCode ?? ImageReferenceContract.IncompleteCode,
                    message));
            }

            // 关键：先把”占位元素”写入画布（服务端写入，避免前端关闭导致元素不存在）
            // 使用 displayPrompt（不含生图意图前缀），避免前缀泄漏到 UI 展示
            //
            // 分层不走这条。这个占位写入是按 targetKey 找到那个元素、把它就地改成
            // kind=generator / status=running——单图生成时 targetKey 就是那张待生成的图，
            // 改它天经地义；但分层的 targetKey 是**原图**，改它等于把用户的原图变成一个
            // 转圈的占位符。本 PR 已经关掉了分层的完成态回填（那条同样按 targetKey 找，
            // 会把原图替换成某个图层），于是这一笔再没人撤销：页签在防抖落盘前关掉，
            // 原图就永久以「running 的 generator」存在库里（Codex PR #1363 P1）。
            // 分层的占位卡由前端自己按 {groupId}_layer_N 建，原图必须原封不动。
            if (!isLayering)
            {
                await UpsertWorkspaceCanvasPlaceholderAsync(
                    workspaceId: wid,
                    ownerUserId: ws.OwnerUserId,
                    targetKey: targetKey,
                    prompt: displayPrompt,
                    x: request?.X,
                    y: request?.Y,
                    w: request?.W,
                    h: request?.H,
                    ct: ct);
            }

            // 转换多图引用（新架构）
            List<PrdAgent.Core.Models.MultiImage.ImageRefInput>? imageRefs = null;
            if (request?.ImageRefs != null && request.ImageRefs.Count > 0)
            {
                imageRefs = request.ImageRefs.Select(dto => new PrdAgent.Core.Models.MultiImage.ImageRefInput
                {
                    RefId = dto.RefId,
                    AssetSha256 = (dto.AssetSha256 ?? string.Empty).Trim().ToLowerInvariant(),
                    Url = dto.Url ?? string.Empty,
                    Label = dto.Label ?? string.Empty,
                    Role = dto.Role
                }).ToList();
            }

            // 显式清掉 picker 传来的平台/模型，交给 Gateway 按逻辑模型解析。
            if (isLayering)
            {
                cfgModelId = null;
                platformId = null;
                modelId = null;
            }
            var layerCount = isLayering ? Math.Clamp(request?.LayerCount ?? 4, 1, 10) : 1;

            var run = new ImageGenRun
            {
                TaskPermitId = TaskExecutionContext.Current?.PermitId,
                OwnerAdminId = adminId,
                Status = ImageGenRunStatus.ScopedQueued,
                DeploymentSlug = DeploymentScope.Current,
                ConfigModelId = cfgModelId,
                PlatformId = platformId,
                ModelId = modelId,
                LogicalModelPublicId = string.Equals(platformId, "logical-model", StringComparison.OrdinalIgnoreCase)
                    ? modelId
                    // 分层的 platformId 已在上面清空，所以只会落到这一支；能力标识由网关发布，MAP 不感知上游。
                    : isLayering ? PrdAgent.Core.Models.GatewayCapabilityIds.ImageLayering : null,
                // 用户选择模型池时只保存池身份，交给 Gateway 做池内调度；逻辑模型仍携带稳定 PublicId。
                // 兼容旧 picker 的 platformId + modelId 仍记为 DirectModel。
                ModelResolutionType = isLayering || string.Equals(platformId, "logical-model", StringComparison.OrdinalIgnoreCase)
                    ? PrdAgent.Core.Models.ModelResolutionType.LogicalModel
                    : string.Equals(platformId, "model-pool", StringComparison.OrdinalIgnoreCase)
                        ? null
                        : PrdAgent.Core.Models.ModelResolutionType.DirectModel,
                Size = size,
                ResponseFormat = responseFormat,
                MaxConcurrency = 1,
                Items = new List<ImageGenRunPlanItem> { new() { Prompt = emergencePrompt ?? prompt, DisplayPrompt = emergencePrompt == null ? null : displayPrompt, Count = layerCount, Size = null } },
                Total = layerCount,
                Done = 0,
                Failed = 0,
                CancelRequested = false,
                LastSeq = 0,
                IdempotencyKey = string.IsNullOrWhiteSpace(idemKey) ? null : idemKey,
                CreatedAt = DateTime.UtcNow,
                AppCallerCode = isLayering
                    ? AppCallerRegistry.VisualAgent.Image.Layering
                    : AppCallerRegistry.VisualAgent.Image.Text2Img, // 默认文生图，Worker 会根据参考图动态调整
                AppKey = AppKey, // 硬编码视觉创作的应用标识
                WorkspaceId = wid,
                TargetCanvasKey = targetKey,
                InitImageAssetSha256 = initSha,
                ImageRefs = imageRefs, // 多图引用（新架构）
                ExpectedImageRefCount = referenceValidation.ExpectedCount,
                MaskBase64 = string.IsNullOrWhiteSpace(request?.MaskBase64) ? null : request!.MaskBase64!.Trim(),
                TargetX = request?.X,
                TargetY = request?.Y,
                TargetW = request?.W,
                TargetH = request?.H,
            };

            try
            {
                await _db.ImageGenRuns.InsertOneAsync(run, cancellationToken: ct);
            }
            catch (MongoWriteException mw) when (mw.WriteError?.Category == ServerErrorCategory.DuplicateKey && !string.IsNullOrWhiteSpace(idemKey))
            {
                var existed = await _db.ImageGenRuns.Find(x => x.OwnerAdminId == adminId && x.IdempotencyKey == idemKey).FirstOrDefaultAsync(ct);
                if (existed != null)
                {
                    PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
                    return Ok(ApiResponse<object>.Ok(new { runId = existed.Id }));
                }
                throw;
            }

            // 服务器权威性：后端自动保存 User 消息到 image_master_messages
            // 分层除外：它的 prompt 是一句内部英文指令（Decompose this image into...），
            // 且没有生图前缀，清洗兜底原样保留 —— 刷新工作区就会在可见对话里冒出一张
            // 看不懂的英文卡片。Worker 侧的 SaveWorkspaceMessageAsync 早就为此对分层
            // 直接返回 null，这条创建路径漏了同一个判断（Codex PR #1363 P2）。
            if (!isLayering)
            {
            try
            {
                // 优先使用前端传入的完整用户消息（含标签/引用）。
                // 缺失时禁止直接存模型层 prompt（含生图前缀 + 【引用图片】文字块 + 文件名），
                // 走清洗兜底：只保留用户可读文本 + @imgN 引用标记（前端渲染为视觉 chip）。
                var userMsgContent = !string.IsNullOrWhiteSpace(request?.UserMessageContent)
                    ? request!.UserMessageContent!.Trim()
                    : BuildFallbackUserMessageContent(prompt);
                var userMsg = new ImageMasterMessage
                {
                    Id = Guid.NewGuid().ToString("N"),
                    WorkspaceId = wid,
                    OwnerUserId = adminId,
                    Role = "User",
                    Content = userMsgContent.Length > 64 * 1024 ? userMsgContent[..(64 * 1024)] : userMsgContent,
                    CreatedAt = DateTime.UtcNow
                };
                await _db.ImageMasterMessages.InsertOneAsync(userMsg, cancellationToken: ct);
                await _db.ImageMasterWorkspaces.UpdateOneAsync(
                    x => x.Id == wid,
                    Builders<ImageMasterWorkspace>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: ct);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[CreateWorkspaceImageGenRun] 保存 User 消息失败: workspace={WorkspaceId}", wid);
            }
            }

            return Ok(ApiResponse<object>.Ok(new { runId = run.Id }));
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "ImageMaster CreateWorkspaceImageGenRun failed: trace={TraceId}", traceId);
            return StatusCode(StatusCodes.Status500InternalServerError,
                ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, $"创建生图任务失败（traceId={traceId}）"));
        }
    }

    /// <summary>
    /// UserMessageContent 缺失时的兜底：从模型层 prompt 中剥离生图意图前缀与
    /// 【引用图片（按顺序）】文字块（含 "- @imgN: 文件名" 行），避免把模型 prompt
    /// 泄漏进 image_master_messages 的可见消息。引用块中的 @imgN 序号以内联标记补回，
    /// 由前端渲染为视觉 chip；清洗后无内容则存空字符串。不影响真正发给模型的 prompt。
    /// </summary>
    private static string BuildFallbackUserMessageContent(string? prompt)
    {
        var s = prompt ?? string.Empty;
        if (string.IsNullOrWhiteSpace(s)) return string.Empty;

        // 1. 剥离生图意图前缀（防御性循环：历史内容可能叠加多层）
        var prefixRe = new Regex(@"^\s*Generate an image based on the following description:\s*", RegexOptions.IgnoreCase);
        for (var i = 0; i < 5 && prefixRe.IsMatch(s); i++)
        {
            s = prefixRe.Replace(s, string.Empty, 1);
        }

        // 2+3. 收集并剥离【引用图片…】块：块头 + 紧随其后的连续 "- @imgN: 文件名" 行。
        // 只剥真实生成块（Codex P2，与前端 parseVisualMessageDisplay 同口径）——
        // 集成方 prompt 里用户手写的 "- @img1: 保持面部不变" 普通列表行不在块头
        // 之后，整行保留（指令文字不丢，@imgN 由前端就地渲染 chip）。
        var refIds = new List<int>();
        {
            var headerRe = new Regex(@"【[^】]*引用图片[^】]*】");
            var refLineRe = new Regex(@"^\s*-\s*@?img(\d+)\s*[:：].*$", RegexOptions.IgnoreCase);
            var lines = s.Split('\n');
            var kept = new List<string>(lines.Length);
            var inBlock = false;
            foreach (var line in lines)
            {
                if (headerRe.IsMatch(line))
                {
                    inBlock = true;
                    // 块头可能与正文同行（历史拼接）：剥块头标记，保留同行其余文字
                    var rest = headerRe.Replace(line, " ").Trim();
                    if (rest.Length > 0) kept.Add(rest);
                    continue;
                }
                var m = refLineRe.Match(line);
                if (inBlock && m.Success)
                {
                    if (int.TryParse(m.Groups[1].Value, out var id) && id > 0 && !refIds.Contains(id)) refIds.Add(id);
                    continue; // 块内引用行整行剥离（文件名绝不进展示）
                }
                inBlock = false; // 任何非引用行（含空行）终结当前块
                kept.Add(line);
            }
            s = string.Join("\n", kept);
        }

        // 4. 折叠空白
        s = Regex.Replace(s, @"[ \t]{2,}", " ");
        s = Regex.Replace(s, @"\n{3,}", "\n\n").Trim();

        // 5. 正文中未内联出现的引用序号以 @imgN 标记补回（(?!\d) 防 @img1 命中 @img12）
        var missing = refIds
            .Where(id => !Regex.IsMatch(s, $@"@img{id}(?!\d)", RegexOptions.IgnoreCase))
            .Select(id => $"@img{id}")
            .ToList();
        if (missing.Count > 0)
        {
            var markers = string.Join(" ", missing);
            s = string.IsNullOrEmpty(s) ? markers : $"{markers} {s}";
        }
        return s;
    }

    private async Task UpsertWorkspaceCanvasPlaceholderAsync(
        string workspaceId,
        string ownerUserId,
        string targetKey,
        string prompt,
        double? x,
        double? y,
        double? w,
        double? h,
        CancellationToken ct)
    {
        var canvas = await _db.ImageMasterCanvases
            .Find(x2 => x2.WorkspaceId == workspaceId)
            .SortByDescending(x2 => x2.UpdatedAt)
            .ThenByDescending(x2 => x2.CreatedAt)
            .FirstOrDefaultAsync(ct);
        var payload = (canvas?.PayloadJson ?? string.Empty).Trim();

        // 兼容历史脏数据：避免 payloadJson 非法导致 500（CreateRun 会先写占位）
        JsonNode root;
        if (string.IsNullOrWhiteSpace(payload))
        {
            root = new JsonObject { ["schemaVersion"] = 1, ["elements"] = new JsonArray() };
        }
        else
        {
            try
            {
                root = JsonNode.Parse(payload) ?? new JsonObject { ["schemaVersion"] = 1, ["elements"] = new JsonArray() };
            }
            catch
            {
                root = new JsonObject { ["schemaVersion"] = 1, ["elements"] = new JsonArray() };
            }
        }

        // root 必须是 object；否则重置为默认结构
        if (root is not JsonObject)
        {
            root = new JsonObject { ["schemaVersion"] = 1, ["elements"] = new JsonArray() };
        }

        var elements = root["elements"] as JsonArray ?? new JsonArray();
        root["elements"] = elements;

        JsonObject? target = null;
        foreach (var n in elements)
        {
            var o = n as JsonObject;
            if (o == null) continue;
            // 前端持久化契约使用 id；历史服务端占位曾使用 key。两者都识别，
            // 避免刷新时生成一个前端无法恢复的 key-only 重复节点。
            var k = (o["id"]?.GetValue<string>() ?? o["key"]?.GetValue<string>() ?? string.Empty).Trim();
            if (string.Equals(k, targetKey, StringComparison.Ordinal))
            {
                target = o;
                break;
            }
        }
        if (target == null)
        {
            target = new JsonObject { ["id"] = targetKey };
            elements.Add(target);
        }

        // running 占位必须使用前端可恢复的 image 形状；generator 是画布工具节点，
        // 其恢复逻辑会被视为静态节点，不能展示生成进度。
        target["kind"] = "image";
        target["status"] = "running";
        target["name"] = prompt ?? "";
        if (x.HasValue) target["x"] = x.Value;
        if (y.HasValue) target["y"] = y.Value;
        if (w.HasValue) target["w"] = w.Value;
        if (h.HasValue) target["h"] = h.Value;

        var json = root.ToJsonString(JsonOptions);
        var now = DateTime.UtcNow;
        if (canvas == null)
        {
            var doc = new ImageMasterCanvas
            {
                Id = Guid.NewGuid().ToString("N"),
                OwnerUserId = ownerUserId,
                WorkspaceId = workspaceId,
                SchemaVersion = 1,
                PayloadJson = json,
                CreatedAt = now,
                UpdatedAt = now
            };
            await _db.ImageMasterCanvases.InsertOneAsync(doc, cancellationToken: ct);
        }
        else
        {
            await _db.ImageMasterCanvases.UpdateOneAsync(
                x2 => x2.Id == canvas.Id,
                Builders<ImageMasterCanvas>.Update.Set(x2 => x2.PayloadJson, json).Set(x2 => x2.UpdatedAt, now),
                cancellationToken: ct);
        }
    }

    [HttpDelete("workspaces/{id}/assets/{assetId}")]
    public async Task<IActionResult> DeleteWorkspaceAsset(string id, string assetId, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        var aid = (assetId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid) || string.IsNullOrWhiteSpace(aid))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id/assetId 不能为空"));
        }

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var asset = await _db.ImageAssets.Find(x => x.Id == aid && x.WorkspaceId == wid).FirstOrDefaultAsync(ct);
        if (asset == null) return NotFound(ApiResponse<object>.Fail("ASSET_NOT_FOUND", "资产不存在"));

        await _db.ImageAssets.DeleteOneAsync(x => x.Id == aid && x.WorkspaceId == wid, ct);

        await CleanupDeletedAssetFilesAsync(asset);

        // 资产变化：更新 assetsHash/contentHash；同时保证封面引用不指向已删除资产（不做“刷新”，仅做一致性修复）
        var now = DateTime.UtcNow;
        var newAssetsHash = Guid.NewGuid().ToString("N");
        var canvasHash = (ws.CanvasHash ?? string.Empty).Trim();
        var newContentHash = ComputeContentHash(canvasHash, newAssetsHash);

        var nextCoverIds = (ws.CoverAssetIds ?? new List<string>())
            .Where(x => !string.IsNullOrWhiteSpace(x) && !string.Equals(x.Trim(), aid, StringComparison.Ordinal))
            .Select(x => x.Trim())
            .Take(6)
            .ToList();
        var nextCoverId = string.Equals((ws.CoverAssetId ?? string.Empty).Trim(), aid, StringComparison.Ordinal)
            ? nextCoverIds.FirstOrDefault()
            : ws.CoverAssetId;

        await _db.ImageMasterWorkspaces.UpdateOneAsync(
            x => x.Id == wid,
            Builders<ImageMasterWorkspace>.Update
                .Set(x => x.UpdatedAt, now)
                .Set(x => x.AssetsHash, newAssetsHash)
                .Set(x => x.ContentHash, newContentHash)
                .Set(x => x.CoverAssetIds, nextCoverIds)
                .Set(x => x.CoverAssetId, string.IsNullOrWhiteSpace(nextCoverId) ? null : nextCoverId),
            cancellationToken: ct);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    [HttpPost("workspaces/{id}/cover/refresh")]
    public async Task<IActionResult> RefreshWorkspaceCover(string id, [FromQuery] int limit = 6, CancellationToken ct = default)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        limit = Math.Clamp(limit, 1, 6);
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:cover:refresh:{adminId}:{wid}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        var contentHash = (ws.ContentHash ?? string.Empty).Trim();
        var coverHash = (ws.CoverHash ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(contentHash)
            && string.Equals(contentHash, coverHash, StringComparison.Ordinal)
            && ws.CoverAssetIds != null
            && ws.CoverAssetIds.Count > 0)
        {
            var payloadNoop = new
            {
                workspace = new
                {
                    id = ws.Id,
                    coverAssetId = ws.CoverAssetId,
                    coverAssetIds = ws.CoverAssetIds ?? new List<string>(),
                    contentHash = ws.ContentHash,
                    coverHash = ws.CoverHash,
                    coverStale = false,
                    coverUpdatedAt = ws.CoverUpdatedAt
                }
            };
            if (!string.IsNullOrWhiteSpace(idemKey))
            {
                var cacheKey = $"imageMaster:workspaces:cover:refresh:{adminId}:{wid}:{idemKey}";
                await _cache.SetAsync(cacheKey, payloadNoop, IdemExpiry);
            }
            return Ok(ApiResponse<object>.Ok(payloadNoop));
        }

        var assets = await _db.ImageAssets
            .Find(x => x.WorkspaceId == wid)
            .SortByDescending(x => x.CreatedAt)
            .Limit(limit)
            .ToListAsync(ct);

        var ids = assets.Select(x => x.Id).Where(x => !string.IsNullOrWhiteSpace(x)).Take(limit).ToList();
        var now = DateTime.UtcNow;

        await _db.ImageMasterWorkspaces.UpdateOneAsync(
            x => x.Id == wid,
            Builders<ImageMasterWorkspace>.Update
                .Set(x => x.CoverAssetIds, ids)
                .Set(x => x.CoverAssetId, ids.FirstOrDefault())
                .Set(x => x.CoverHash, string.IsNullOrWhiteSpace(contentHash) ? null : contentHash)
                .Set(x => x.CoverUpdatedAt, now),
            cancellationToken: ct);

        var coverAssets = assets.Select(a => new { id = a.Id, url = a.Url, width = a.Width, height = a.Height }).ToList();
        var payload = new
        {
            workspace = new
            {
                id = wid,
                coverAssetId = ids.FirstOrDefault(),
                coverAssetIds = ids,
                coverAssets,
                contentHash = ws.ContentHash,
                coverHash = string.IsNullOrWhiteSpace(contentHash) ? null : contentHash,
                coverStale = false,
                coverUpdatedAt = now
            }
        };

        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:workspaces:cover:refresh:{adminId}:{wid}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpPost("assets")]
    public async Task<IActionResult> UploadAsset([FromBody] UploadAssetRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:assets:upload:{adminId}:{idemKey}";
            var cached = await _cache.GetAsync<object>(cacheKey);
            if (cached != null) return Ok(ApiResponse<object>.Ok(cached));
        }

        // 1) bytes from dataUrl/base64 OR from sourceUrl
        byte[] bytes;
        string mime;
        if (!string.IsNullOrWhiteSpace(request?.SourceUrl))
        {
            var src = request!.SourceUrl!.Trim();
            if (!TryValidateExternalImageUrl(src, out var uri))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "sourceUrl 无效或不安全"));
            }

            (bytes, mime) = await DownloadExternalAsync(uri!, ct);
        }
        else
        {
            var raw = (request?.Data ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(raw))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "data/sourceUrl 不能为空"));
            }
            if (!TryDecodeDataUrlOrBase64(raw, out mime, out bytes))
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "data 格式无效"));
            }
        }

        // 2) size limit (avoid memory abuse)
        if (bytes.LongLength > 15 * 1024 * 1024)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "图片过大（上限 15MB）"));
        }
        if (!mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持图片"));
        }

        // 3) store file (sha de-dupe at storage level) and upsert meta
        var stored = await _assetStorage.SaveAsync(bytes, mime, ct, domain: AppDomainPaths.DomainVisualAgent, type: AppDomainPaths.TypeImg);

        var asset = new ImageAsset
        {
            Id = Guid.NewGuid().ToString("N"),
            OwnerUserId = adminId,
            Sha256 = stored.Sha256,
            Mime = stored.Mime,
            SizeBytes = stored.SizeBytes,
            Url = stored.Url,
            Prompt = (request?.Prompt ?? string.Empty).Trim(),
            CreatedAt = DateTime.UtcNow
        };
        if (asset.Prompt != null && asset.Prompt.Length > 300) asset.Prompt = asset.Prompt[..300].Trim();
        if (request?.Width is > 0 and < 20000) asset.Width = request.Width!.Value;
        if (request?.Height is > 0 and < 20000) asset.Height = request.Height!.Value;

        await _db.ImageAssets.InsertOneAsync(asset, cancellationToken: ct);

        // Fire-and-forget: 异步提取图片描述（用于多图组合功能）
        _ = _imageDescriptionService.ExtractDescriptionAsync(asset.Id);

        var payload = new { asset };
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cacheKey = $"imageMaster:assets:upload:{adminId}:{idemKey}";
            await _cache.SetAsync(cacheKey, payload, IdemExpiry);
        }

        return Ok(ApiResponse<object>.Ok(payload));
    }

    [HttpGet("assets/{id}")]
    public async Task<IActionResult> GetAsset(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var aid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(aid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));
        var asset = await _db.ImageAssets.Find(x => x.Id == aid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (asset == null) return NotFound(ApiResponse<object>.Fail("ASSET_NOT_FOUND", "资产不存在"));
        return Ok(ApiResponse<object>.Ok(new { asset }));
    }

    /// <summary>
    /// 手动触发图片描述提取（用于多图组合功能）
    /// </summary>
    [HttpPost("assets/{id}/describe")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> DescribeAsset(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var aid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(aid))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));
        }

        var asset = await _db.ImageAssets.Find(x => x.Id == aid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (asset == null)
        {
            return NotFound(ApiResponse<object>.Fail("ASSET_NOT_FOUND", "资产不存在"));
        }

        try
        {
            var description = await _imageDescriptionService.ExtractDescriptionSyncAsync(aid, ct);
            if (string.IsNullOrWhiteSpace(description))
            {
                return StatusCode(StatusCodes.Status502BadGateway, ApiResponse<object>.Fail(ErrorCodes.LLM_ERROR, "描述提取失败"));
            }

            // 重新查询以获取更新后的资产
            asset = await _db.ImageAssets.Find(x => x.Id == aid).FirstOrDefaultAsync(ct);
            return Ok(ApiResponse<object>.Ok(new
            {
                description = asset?.Description,
                extractedAt = asset?.DescriptionExtractedAt,
                modelId = asset?.DescriptionModelId
            }));
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to extract description for asset {AssetId}", aid);
            return StatusCode(StatusCodes.Status502BadGateway, ApiResponse<object>.Fail(ErrorCodes.LLM_ERROR, "描述提取失败"));
        }
    }

    [HttpDelete("assets/{id}")]
    public async Task<IActionResult> DeleteAsset(string id, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var aid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(aid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var asset = await _db.ImageAssets.Find(x => x.Id == aid && x.OwnerUserId == adminId).FirstOrDefaultAsync(ct);
        if (asset == null) return NotFound(ApiResponse<object>.Fail("ASSET_NOT_FOUND", "资产不存在"));

        await _db.ImageAssets.DeleteOneAsync(x => x.Id == aid && x.OwnerUserId == adminId, ct);

        await CleanupDeletedAssetFilesAsync(asset);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    [HttpGet("assets/file/{name}")]
    [AllowAnonymous] // 仅图片文件读取，不返回敏感信息；但依赖 sha 不可猜测（64 hex）
    public async Task<IActionResult> GetAssetFile(string name, CancellationToken ct)
    {
        var n = (name ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(n)) return NotFound();
        var dot = n.IndexOf('.');
        var sha = dot > 0 ? n[..dot] : n;
        if (sha.Length != 64) return NotFound();

        // 按优先级尝试多个 domain/type 组合
        // 注意：本地存储（ASSETS_PROVIDER=local）下，知识库/CDS 传图都经此接口读取。
        // 必须覆盖 assets/img（DocumentStoreAssetNormalizer 默认域）与 cds/img
        // （知识库单独传图 POST /document-store/stores/{id}/images 的存储域），
        // 否则本地模式返回的 URL 会 404（Codex P2）。
        var searchPaths = new (string domain, string type)[]
        {
            (AppDomainPaths.DomainVisualAgent, AppDomainPaths.TypeImg),
            (AppDomainPaths.DomainLiteraryAgent, AppDomainPaths.TypeImg),
            (AppDomainPaths.DomainDefectAgent, AppDomainPaths.TypeLog),
            (AppDomainPaths.DomainAssets, AppDomainPaths.TypeImg),
            (AppDomainPaths.DomainCds, AppDomainPaths.TypeImg),
        };

        foreach (var (domain, type) in searchPaths)
        {
            var found = await _assetStorage.TryReadByShaAsync(sha, ct, domain: domain, type: type);
            if (found != null)
            {
                return File(found.Value.bytes, found.Value.mime);
            }
        }

        return NotFound();
    }

    private static bool TryDecodeDataUrlOrBase64(string raw, out string mime, out byte[] bytes)
    {
        mime = "image/png";
        bytes = Array.Empty<byte>();
        var s = (raw ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(s)) return false;
        if (s.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
        {
            var comma = s.IndexOf(',');
            if (comma < 0) return false;
            var header = s.Substring(5, comma - 5);
            var payload = s[(comma + 1)..];
            var semi = header.IndexOf(';');
            var ct = semi >= 0 ? header[..semi] : header;
            if (!string.IsNullOrWhiteSpace(ct)) mime = ct.Trim();
            s = payload.Trim();
        }
        try
        {
            bytes = Convert.FromBase64String(s);
            return bytes.Length > 0;
        }
        catch
        {
            return false;
        }
    }

    private static bool TryValidateExternalImageUrl(string raw, out Uri? uri)
    {
        uri = null;
        if (!Uri.TryCreate((raw ?? string.Empty).Trim(), UriKind.Absolute, out var u)) return false;
        if (!string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return false;
        if (string.IsNullOrWhiteSpace(u.Host)) return false;
        if (string.Equals(u.Host, "localhost", StringComparison.OrdinalIgnoreCase)) return false;
        if (IPAddress.TryParse(u.Host, out var ip))
        {
            if (IPAddress.IsLoopback(ip)) return false;
        }
        uri = u;
        return true;
    }

    private async Task<(byte[] bytes, string mime)> DownloadExternalAsync(Uri uri, CancellationToken ct)
    {
        var http = _httpClientFactory.CreateClient("LoggedHttpClient");
        http.Timeout = TimeSpan.FromSeconds(60);
        http.DefaultRequestHeaders.Remove("Authorization");
        using var req = new HttpRequestMessage(HttpMethod.Get, uri);
        using var resp = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
        if (!resp.IsSuccessStatusCode)
        {
            _logger.LogWarning("ImageMaster download failed: HTTP {Status} host={Host}", (int)resp.StatusCode, uri.Host);
            throw new InvalidOperationException("下载失败");
        }
        var mime = resp.Content.Headers.ContentType?.MediaType ?? "image/png";
        await using var stream = await resp.Content.ReadAsStreamAsync(ct);
        using var ms = new MemoryStream(capacity: 1024 * 1024);
        await stream.CopyToAsync(ms, ct);
        return (ms.ToArray(), mime);
    }

    // ---------------------------
    // 文章配图场景专用接口
    // ---------------------------

    /// <summary>
    /// 文章配图场景：调用 LLM 在文章中插入配图提示词标记（流式返回）
    /// </summary>
    [HttpPost("workspaces/{id}/article/generate-markers")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    public async Task GenerateArticleMarkers(string id, [FromBody] PrdAgent.Api.Models.Requests.GenerateArticleMarkersRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid))
        {
            await WriteJsonResponseAsync(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"), StatusCodes.Status400BadRequest, ct);
            return;
        }

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null)
        {
            await WriteJsonResponseAsync(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"), StatusCodes.Status404NotFound, ct);
            return;
        }
        if (ws.OwnerUserId == "__FORBIDDEN__")
        {
            await WriteJsonResponseAsync(ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"), StatusCodes.Status403Forbidden, ct);
            return;
        }

        var articleContent = request?.ArticleContent ?? string.Empty;
        if (string.IsNullOrWhiteSpace(articleContent))
        {
            await WriteJsonResponseAsync(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "articleContent 不能为空"), StatusCodes.Status400BadRequest, ct);
            return;
        }

        var userInstruction = (request?.UserInstruction ?? string.Empty).Trim();
        var insertionMode = (request?.InsertionMode ?? "anchor").Trim().ToLowerInvariant();
        var isAnchorMode = insertionMode == "anchor";

        // 锚点模式下 userInstruction 可为空（系统自动提供格式约束）；legacy 模式仍需用户提供
        if (!isAnchorMode && string.IsNullOrWhiteSpace(userInstruction))
        {
            await WriteJsonResponseAsync(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "userInstruction 不能为空"), StatusCodes.Status400BadRequest, ct);
            return;
        }

        // 设置 SSE 响应头
        Response.ContentType = "text/event-stream";
        Response.Headers.Append("Cache-Control", "no-cache");
        Response.Headers.Append("X-Accel-Buffering", "no");

        try
        {
            var userAnchors = isAnchorMode && request?.PositionStrategy is not ("per-h1" or "per-h2")
                ? new PrdAgent.Core.Services.ArticleIllustrationAnchors(articleContent)
                : null;
            var hasUserAnchors = userAnchors is { Count: > 0 };

            if (isAnchorMode && request?.PositionStrategy == "user-anchor" && !hasUserAnchors)
            {
                var missingAnchors = JsonSerializer.Serialize(new
                {
                    type = "error",
                    code = "ARTICLE_ANCHORS_REQUIRED",
                    message = "正文还没有配图锚点。请先在想配图的段落添加锚点，再生成配图标记。"
                }, JsonOptions);
                await Response.WriteAsync($"data: {missingAnchors}\n\n", ct);
                return;
            }

            if (hasUserAnchors && PrdAgent.Core.Services.ArticleMarkerExtractor.Extract(articleContent).Count > 0)
            {
                var conflictData = JsonSerializer.Serialize(new
                {
                    type = "error",
                    code = "ARTICLE_ANCHORS_CONFLICT",
                    message = "正文已有配图提示词。请移除旧的配图提示词标记，再按锚点生成。"
                }, JsonOptions);
                await Response.WriteAsync($"data: {conflictData}\n\n", ct);
                return;
            }

            // 先给浏览器一个用户可见阶段事件，再进入模型解析。模型首 token 可能受排队、
            // 冷启动影响；不能让用户在此期间只看到静止加载或仅收到不可见心跳。
            var preparingData = JsonSerializer.Serialize(new
            {
                type = "progress",
                stage = "preparing",
                message = hasUserAnchors ? $"已确认 {userAnchors!.Count} 个锚点，正在为每个锚点生成提示词" : "正在准备文章配图标记"
            }, JsonOptions);
            await Response.WriteAsync($"data: {preparingData}\n\n", ct);
            await Response.Body.FlushAsync(ct);

            using var observation = _signals?.Begin(User, adminId, ws, creation: true);
            var appCallerCode = AppCallerRegistry.LiteraryAgent.Content.Chat;
            // 用户指定的模型作为 expectedModel 提示 Gateway 调度
            var userModelId = (request?.ModelId ?? string.Empty).Trim();
            var llmClient = _gateway.CreateClient(appCallerCode, "chat", includeThinking: true,
                expectedModel: string.IsNullOrWhiteSpace(userModelId) ? null : userModelId);
            var requestId = Guid.NewGuid().ToString("N");
            using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
                RequestId: requestId,
                GroupId: null,
                SessionId: wid,
                UserId: adminId,
                ViewRole: "ADMIN",
                DocumentChars: articleContent.Length,
                DocumentHash: Sha256Hex(articleContent),
                SystemPromptRedacted: "[LITERARY_ARTICLE_MARKERS]",
                RequestType: "chat",
                AppCallerCode: appCallerCode));

            // 调用主模型 LLM
            var client = llmClient;
            // Anchor 模式：自动包裹用户提示词，注入输出格式约束（用户旧提示词无需修改）
            var systemPrompt = isAnchorMode
                ? PrdAgent.Infrastructure.Prompts.Templates.ArticleIllustrationPrompt.WrapForAnchorMode(userInstruction, hasUserAnchors)
                : userInstruction;
            var userPrompt = userAnchors?.ModelArticle ?? articleContent;

            var messages = new List<LLMMessage>
            {
                new() { Role = "user", Content = userPrompt }
            };

            // 服务器权威性设计：LLM 调用使用 CancellationToken.None，确保客户端被动断开不会中断处理
            // 只有显式取消 API 才能中断任务
            var fullResponse = new StringBuilder();
            var clientDisconnected = false;
            var modelCompleted = false;

            // Anchor 模式：增量解析状态
            string? pendingAnchor = null;
            var lineBuffer = string.Empty;
            var anchorInsertions = new List<PrdAgent.Core.Services.AnchorInsertion>();

            var promptsByAnchor = new Dictionary<string, PrdAgent.Core.Services.AnchorInsertion>(StringComparer.Ordinal);

            async Task ParseMarkerLineAsync(string line)
            {
                var parsed = PrdAgent.Core.Services.AnchorInsertionParser.TryParseLine(
                    line, ref pendingAnchor, anchorInsertions.Count);
                if (parsed == null) return;
                if (hasUserAnchors)
                {
                    if (!userAnchors!.TryAddPrompt(promptsByAnchor, parsed)) return;
                }
                else
                {
                    anchorInsertions.Add(parsed);
                }

                if (clientDisconnected) return;
                try
                {
                    var markerData = JsonSerializer.Serialize(new
                    {
                        type = "marker",
                        index = parsed.Index,
                        text = parsed.MarkerText,
                        size = parsed.Size,
                        anchor = parsed.AnchorText
                    }, JsonOptions);
                    await Response.WriteAsync($"data: {markerData}\n\n");
                    await Response.Body.FlushAsync();
                }
                catch (OperationCanceledException) { clientDisconnected = true; }
                catch (ObjectDisposedException) { clientDisconnected = true; }
                catch (Exception ex) when (ex.InnerException is OperationCanceledException) { clientDisconnected = true; }
            }

            var preview = HttpContext.RequestServices?.GetService<PrdAgent.Api.Services.PerceptionHealth>();
            using var evidence = preview?.Recovery.Begin(userModelId);
            await foreach (var chunk in client.StreamGenerateAsync(systemPrompt, messages, false, CancellationToken.None))
            {
                observation?.Observe(chunk);
                evidence?.Read(chunk);
                // 思考过程：实时推送给前端展示
                if (chunk.Type == "thinking" && !string.IsNullOrEmpty(chunk.Content))
                {
                    if (!clientDisconnected)
                    {
                        try
                        {
                            var thinkingData = JsonSerializer.Serialize(new
                            {
                                type = "thinking",
                                text = chunk.Content
                            }, JsonOptions);
                            await Response.WriteAsync($"data: {thinkingData}\n\n");
                            await Response.Body.FlushAsync();
                        }
                        catch (OperationCanceledException) { clientDisconnected = true; }
                        catch (ObjectDisposedException) { clientDisconnected = true; }
                        catch (Exception ex) when (ex.InnerException is OperationCanceledException) { clientDisconnected = true; }
                    }
                    continue;
                }

                if (chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
                {
                    if (isAnchorMode)
                    {
                        // Anchor 模式：增量解析 @AFTER + [插图] 对，发现 marker 立即推送
                        // 同时透传 delta 给前端，消除 thinking→marker 之间的视觉停顿
                        if (!clientDisconnected)
                        {
                            try
                            {
                                var deltaData = JsonSerializer.Serialize(new { type = "delta", text = chunk.Content }, JsonOptions);
                                await Response.WriteAsync($"data: {deltaData}\n\n");
                                await Response.Body.FlushAsync();
                            }
                            catch (OperationCanceledException) { clientDisconnected = true; }
                            catch (ObjectDisposedException) { clientDisconnected = true; }
                            catch (Exception ex) when (ex.InnerException is OperationCanceledException) { clientDisconnected = true; }
                        }

                        lineBuffer += chunk.Content;
                        if (lineBuffer.Contains('\n'))
                        {
                            var lines = lineBuffer.Split('\n');
                            lineBuffer = lines[^1]; // 保留最后一个不完整的行

                            for (int li = 0; li < lines.Length - 1; li++)
                            {
                                await ParseMarkerLineAsync(lines[li]);
                            }
                        }
                    }
                    else
                    {
                        // Legacy 模式：保存并透传完整文章。
                        fullResponse.Append(chunk.Content);
                        if (!clientDisconnected)
                        {
                            try
                            {
                                var eventData = JsonSerializer.Serialize(new { type = "delta", text = chunk.Content }, JsonOptions);
                                await Response.WriteAsync($"data: {eventData}\n\n");
                                await Response.Body.FlushAsync();
                            }
                            catch (OperationCanceledException)
                            {
                                clientDisconnected = true;
                                _logger.LogDebug("GenerateArticleMarkers: 客户端已断开，继续处理 LLM 响应");
                            }
                            catch (ObjectDisposedException)
                            {
                                clientDisconnected = true;
                                _logger.LogDebug("GenerateArticleMarkers: 连接已关闭，继续处理 LLM 响应");
                            }
                            catch (Exception ex) when (ex.InnerException is OperationCanceledException)
                            {
                                clientDisconnected = true;
                                _logger.LogDebug("GenerateArticleMarkers: 客户端已断开（内部取消），继续处理 LLM 响应");
                            }
                        }
                    }
                }
                else if (chunk.Type == "done")
                {
                    modelCompleted = true;
                }
                else if (chunk.Type == "error")
                {
                    if (hasUserAnchors && chunk.ErrorCode is ("TIMEOUT" or "NETWORK_ERROR" or "UPSTREAM_OUTCOME_UNKNOWN"))
                    {
                        _logger.LogWarning("GenerateArticleMarkers: using source text for missing prompts after {Code}, workspace {WorkspaceId}, request {RequestId}",
                            chunk.ErrorCode, wid, requestId);
                        break;
                    }
                    observation?.StreamFailed();
                    if (!clientDisconnected)
                    {
                        try
                        {
                            var errorData = JsonSerializer.Serialize(new
                            {
                                type = "error",
                                code = chunk.ErrorCode,
                                message = "写作模型暂时无法生成配图标记。请检查模型设置，或稍后重试。"
                            }, JsonOptions);
                            await Response.WriteAsync($"data: {errorData}\n\n");
                            await Response.Body.FlushAsync();
                        }
                        catch { /* 客户端已断开，忽略 */ }
                    }
                    return;
                }
            }

            // 用户锚点只在收到完成事件后接受末尾没有换行的一条，避免保留中断时截断的描述。
            if (isAnchorMode && (!hasUserAnchors || modelCompleted) && !string.IsNullOrWhiteSpace(lineBuffer))
            {
                await ParseMarkerLineAsync(lineBuffer);
            }

            // 通知前端 LLM 流已结束，正在进行后处理（保存数据等）
            if (!clientDisconnected)
            {
                try
                {
                    var finalizingData = JsonSerializer.Serialize(new { type = "finalizing" }, JsonOptions);
                    await Response.WriteAsync($"data: {finalizingData}\n\n");
                    await Response.Body.FlushAsync();
                }
                catch { clientDisconnected = true; }
            }

            // 生成最终的带标记文章内容
            string generatedContent;
            var fallbackCount = 0;
            List<PrdAgent.Core.Services.ArticleMarker> extractedMarkers;

            if (hasUserAnchors)
            {
                (generatedContent, fallbackCount) = userAnchors!.Apply(promptsByAnchor);
                extractedMarkers = PrdAgent.Core.Services.ArticleMarkerExtractor.Extract(generatedContent);
                if (extractedMarkers.Count != userAnchors.Count)
                {
                    observation?.StreamFailed(empty: true);
                    _logger.LogError("GenerateArticleMarkers: rendered {MarkerCount} markers for {AnchorCount} user anchors, workspace {WorkspaceId}, request {RequestId}",
                        extractedMarkers.Count, userAnchors.Count, wid, requestId);
                    if (!clientDisconnected)
                    {
                        var missingData = JsonSerializer.Serialize(new
                        {
                            type = "error",
                            code = "ARTICLE_ANCHOR_COUNT_MISMATCH",
                            message = "配图标记数量与锚点不一致，本次结果未保存。请刷新后重新生成。"
                        }, JsonOptions);
                        await Response.WriteAsync($"data: {missingData}\n\n");
                        await Response.Body.FlushAsync();
                    }
                    return;
                }
            }
            else if (isAnchorMode)
            {
                // Anchor 模式：将锚点指令应用到原始文章
                var mergeResult = PrdAgent.Core.Services.AnchorInsertionService.Apply(articleContent, anchorInsertions);
                generatedContent = mergeResult.MergedContent;
                extractedMarkers = PrdAgent.Core.Services.ArticleMarkerExtractor.Extract(generatedContent);

                if (mergeResult.UnmatchedAnchors.Count > 0)
                {
                    _logger.LogWarning("GenerateArticleMarkers anchor mode: {UnmatchedCount}/{TotalCount} anchors unmatched for workspace {WorkspaceId}. Unmatched: {Unmatched}",
                        mergeResult.UnmatchedAnchors.Count, mergeResult.TotalCount, wid,
                        string.Join(" | ", mergeResult.UnmatchedAnchors.Select(a => a.Length > 40 ? a[..40] + "..." : a)));
                }

                _logger.LogInformation("GenerateArticleMarkers anchor mode completed for workspace {WorkspaceId}: {Matched}/{Total} anchors matched, {MarkerCount} markers extracted",
                    wid, mergeResult.MatchedCount, mergeResult.TotalCount, extractedMarkers.Count);
            }
            else
            {
                // Legacy 模式：LLM 输出即为带标记的文章
                generatedContent = fullResponse.ToString();
                extractedMarkers = PrdAgent.Core.Services.ArticleMarkerExtractor.Extract(generatedContent);
            }

            observation?.StreamEnded(modelCompleted, fallbackCount > 0, clientDisconnected,
                string.IsNullOrWhiteSpace(generatedContent) || (isAnchorMode && extractedMarkers.Count == 0));

            // 保存生成的内容到 workspace，并触发"提交型修改"逻辑（version++、清后续、清旧配图）
            var now = DateTime.UtcNow;

            // 当前配图方案存进历史：记下那一刻真正挂在正文上的图与换下原因（与另外两处换稿共用）
            var replanAssets = await PrdAgent.Api.Services.LiteraryIllustrationHistory.LoadAssetsAsync(_db, wid, CancellationToken.None);
            var history = PrdAgent.Api.Services.LiteraryIllustrationArchive.ArchiveCurrent(
                ws, replanAssets, now, PrdAgent.Api.Services.LiteraryArchiveReason.Replan);

            var newWorkflow = new ArticleIllustrationWorkflow
            {
                Version = (ws.ArticleWorkflow?.Version ?? 0) + 1,
                Phase = 2, // MarkersGenerated
                Markers = extractedMarkers.Select(m => new ArticleIllustrationMarker
                {
                    Index = m.Index,
                    Text = m.Text,
                    DraftText = isAnchorMode ? m.Text.Trim() : null,
                    Status = isAnchorMode ? "parsed" : null,
                    PlanItem = isAnchorMode ? new ArticleIllustrationPlanItem { Prompt = m.Text.Trim(), Size = "1024x1024" } : null
                }).ToList(),
                ExpectedImageCount = extractedMarkers.Count,
                DoneImageCount = 0,
                AssetIdByMarkerIndex = new Dictionary<string, string>(),
                UpdatedAt = now
            };

            // 服务器权威性设计：数据库更新使用 CancellationToken.None
            // 以开始时读到的方案版本为条件：大模型生成这段时间里文章被重写 / 换稿过，新方案与历史就不是从这一版算出来的，
            // 只按 id 写会撞成同一个版本号、把对方整个盖掉（对方排队中的生图任务还会按撞号的版本挂到无关的标记上）。
            var replanResult = await _db.ImageMasterWorkspaces.UpdateOneAsync(
                PrdAgent.Api.Services.LiteraryIllustrationArchive.SameWorkflowAs(ws),
                Builders<ImageMasterWorkspace>.Update
                    .Set(x => x.ArticleContent, articleContent)
                    .Set(x => x.ArticleContentWithMarkers, generatedContent)
                    .Set(x => x.ArticleWorkflow, newWorkflow)
                    .Set(x => x.ArticleWorkflowHistory, history)
                    .Set(x => x.UpdatedAt, now),
                cancellationToken: CancellationToken.None);
            if (replanResult.MatchedCount == 0)
            {
                observation?.NotSaved(conflict: true);
                _logger.LogWarning("GenerateArticleMarkers discarded for workspace {WorkspaceId}: workflow changed from version {Version} during generation",
                    wid, ws.ArticleWorkflow?.Version ?? 0);
                if (!clientDisconnected)
                {
                    try
                    {
                        var staleData = JsonSerializer.Serialize(new { type = "error", message = "生成期间这篇文章被改过（可能是智能体重写了正文），这次生成的标记没有保存，请刷新后重新生成。" }, JsonOptions);
                        await Response.WriteAsync($"data: {staleData}\n\n");
                        await Response.Body.FlushAsync();
                    }
                    catch { /* 客户端已断开 */ }
                }
                return;
            }
            observation?.Saved(newWorkflow.Version, articleContent, generatedContent);
            // 重置 images 进度。旧配图不再删除：落库成功后盖上旧版本号归入「历史配图」。
            await PrdAgent.Api.Services.LiteraryIllustrationArchive.StampUnversionedAsync(_db, wid, ws.ArticleWorkflow?.Version ?? 0);

            evidence?.Saved(extractedMarkers.Count, fallbackCount);
            _logger.LogInformation("GenerateArticleMarkers completed for workspace {WorkspaceId}, request {RequestId}, mode {Mode}, markers {MarkerCount}, source fallbacks {FallbackCount}, clientDisconnected {ClientDisconnected}",
                wid, requestId, insertionMode, extractedMarkers.Count, fallbackCount, clientDisconnected);

            // 发送完成事件（如果客户端仍连接）
            if (!clientDisconnected)
            {
                try
                {
                    var doneData = JsonSerializer.Serialize(new
                    {
                        type = "done",
                        fullText = generatedContent,
                        mode = insertionMode,
                        markerCount = extractedMarkers.Count,
                        message = fallbackCount > 0 ? $"其中 {fallbackCount} 条提示词根据锚点附近的原文补齐。生成配图前可以先查看或修改。" : null
                    }, JsonOptions);
                    await Response.WriteAsync($"data: {doneData}\n\n");
                    await Response.Body.FlushAsync();
                }
                catch
                {
                    // 客户端已断开，但数据已保存，任务完成
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "GenerateArticleMarkers failed for workspace {WorkspaceId}", wid);
            try
            {
                var errorData = JsonSerializer.Serialize(new { type = "error", message = "生成失败" }, JsonOptions);
                await Response.WriteAsync($"data: {errorData}\n\n");
                await Response.Body.FlushAsync();
            }
            catch
            {
                // 客户端已断开，忽略
            }
        }
    }

    /// <summary>
    /// 文章配图场景：提取所有 [[...]] 标记并返回位置信息
    /// </summary>
    [HttpPost("workspaces/{id}/article/extract-markers")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> ExtractArticleMarkers(string id, [FromBody] PrdAgent.Api.Models.Requests.ExtractArticleMarkersRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var content = (request?.ArticleContentWithMarkers ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(content)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "articleContentWithMarkers 不能为空"));

        var markers = PrdAgent.Core.Services.ArticleMarkerExtractor.Extract(content);
        var dto = markers.Select(m => new
        {
            index = m.Index,
            text = m.Text,
            startPos = m.StartPos,
            endPos = m.EndPos
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new { markers = dto }));
    }

    /// <summary>
    /// 文章配图场景：导出文章（替换 [[...]] 为实际图片 CDN URL）
    /// </summary>
    [HttpPost("workspaces/{id}/article/export")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> ExportArticle(string id, [FromBody] PrdAgent.Api.Models.Requests.ExportArticleRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        // 只取「当前每个标记挂的那张」：历史配图现在会保留在工作区里，按 index 顺序逐个替换
        // 会让同一位置的旧图、重新生成的图各占一个标记，整篇错位。
        var allAssets = await _db.ImageAssets
            .Find(x => x.WorkspaceId == wid)
            .ToListAsync(ct);
        // 不在查询里按插入位置筛：放回到某个标记上的早期图可能没记位置，指针仍指着它
        var current = PrdAgent.Core.Services.LiteraryMcpWorkflow.SelectCurrent(ws, allAssets);
        var assets = current.OrderBy(kv => kv.Key).Select(kv => kv.Value).ToList();

        var content = ws.ArticleContentWithMarkers ?? ws.ArticleContent ?? string.Empty;
        if (string.IsNullOrWhiteSpace(content)) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "文章内容为空"));

        // 按标记序号替换为图片链接（第二张先完成也不会占第一张的位置）
        var exportedContent = PrdAgent.Core.Services.LiteraryMcpWorkflow.Render(content,
            current.ToDictionary(kv => kv.Key, kv => kv.Value.Url), allowRelative: true);

        var exportFormat = (request?.ExportFormat ?? "markdown").Trim().ToLowerInvariant();
        return Ok(ApiResponse<object>.Ok(new
        {
            content = exportedContent,
            format = exportFormat,
            assetCount = assets.Count
        }));
    }

    /// <summary>
    /// 文章配图场景：保存单条 marker 的编辑状态（用户修改提示词/生图状态变化时）
    /// </summary>
    [HttpPatch("workspaces/{id}/article/markers/{markerIndex}")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> UpdateArticleMarker(
        string id, 
        int markerIndex, 
        [FromBody] UpdateMarkerRequest request, 
        CancellationToken ct)
    {
        var adminId = GetAdminId();
        var wid = (id ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(wid)) 
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "id 不能为空"));

        var ws = await GetWorkspaceIfAllowedAsync(wid, adminId, ct);
        if (ws == null) return NotFound(ApiResponse<object>.Fail("WORKSPACE_NOT_FOUND", "Workspace 不存在"));
        if (ws.OwnerUserId == "__FORBIDDEN__") 
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限"));

        var wf = ws.ArticleWorkflow;
        if (wf == null || wf.Markers == null || markerIndex < 0 || markerIndex >= wf.Markers.Count)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "markerIndex 无效"));

        var marker = wf.Markers[markerIndex];

        // 定向写这一个标记，且要求配图流程还是读到的那一版。以前整份 ArticleWorkflow 写回：
        // 页面上几秒前的快照会抹掉智能体（MCP）任务刚认领的 runId、Worker 刚写入的图片指针。
        var fields = new Dictionary<string, object?>();
        if (request.DraftText != null) { marker.DraftText = request.DraftText; fields["draftText"] = request.DraftText; }
        if (request.Status != null) { marker.Status = request.Status; fields["status"] = request.Status; }
        if (request.RunId != null) { marker.RunId = request.RunId; fields["runId"] = request.RunId; }
        if (request.GenerationRequestId != null) { marker.GenerationRequestId = request.GenerationRequestId; fields["generationRequestId"] = request.GenerationRequestId; }
        if (request.ErrorMessage != null) { marker.ErrorMessage = request.ErrorMessage; fields["errorMessage"] = request.ErrorMessage; }
        if (request.Url != null) { marker.Url = request.Url; fields["url"] = request.Url; }  // 保存图片 URL
        ArticleIllustrationPlanItem? planItem = null;
        if (request.PlanItem != null)
        {
            // 保存意图解析结果
            planItem = new ArticleIllustrationPlanItem
            {
                Prompt = request.PlanItem.Prompt,
                Count = request.PlanItem.Count,
                Size = request.PlanItem.Size
            };
            marker.PlanItem = planItem;
        }
        marker.UpdatedAt = DateTime.UtcNow;

        var written = await PrdAgent.Api.Services.LiteraryMarkerWrites.PatchMarkerAsync(
            _db, wid, wf.Version, marker.Index, fields, planItem);
        if (!written)
            return Conflict(ApiResponse<object>.Fail("WORKSPACE_CONTENT_CHANGED", "配图方案已经更新（可能是正文被改过或重新规划了标记），请刷新后再操作。"));

        return Ok(ApiResponse<object>.Ok(new { marker }));
    }

    /// <summary>
    /// 唤醒逻辑：检测卡住的 marker 状态，自动修正。
    /// 后端是状态的唯一来源，当检测到不一致时自动修正。
    /// 场景：前端刷新时丢失 SSE 事件，或后端重启导致状态未同步。
    /// </summary>
    private async Task TrySyncRunningMarkersAsync(ImageMasterWorkspace ws, CancellationToken ct)
    {
        try
        {
            var wf = ws.ArticleWorkflow;
            if (wf?.Markers == null || wf.Markers.Count == 0) return;
            var snapshotAt = wf.UpdatedAt;

            var now = DateTime.UtcNow;
            var needUpdate = false;

            // 1. 检测 parsing 状态超时（超过 5 分钟认为卡住）
            var parsingMarkers = wf.Markers
                .Where(m => m.Status == "parsing")
                .ToList();

            foreach (var marker in parsingMarkers)
            {
                // 如果 UpdatedAt 为空（历史数据），使用 workflow 的 UpdatedAt 或直接视为超时
                var markerTime = marker.UpdatedAt ?? wf.UpdatedAt;
                var elapsed = now - markerTime;
                if (elapsed > TimeSpan.FromMinutes(5))
                {
                    marker.Status = "error";
                    marker.ErrorMessage = "意图解析超时，请重试";
                    marker.UpdatedAt = now;
                    needUpdate = true;
                    _logger?.LogInformation(
                        "Auto-corrected stuck parsing marker: workspace={WorkspaceId}, index={Index}, elapsed={Elapsed}min",
                        ws.Id, marker.Index, elapsed.TotalMinutes);
                }
            }

            // 2. 检测 running 状态的 marker，同步 run 的真实状态
            var runningMarkers = wf.Markers
                .Where(m => m.Status == "running" && !string.IsNullOrEmpty(m.RunId))
                .ToList();

            if (runningMarkers.Count == 0 && !needUpdate)
            {
                return;
            }

            if (runningMarkers.Count == 0)
            {
                // 只有 parsing 超时的更新
                wf.UpdatedAt = now;
                await _db.ImageMasterWorkspaces.UpdateOneAsync(
                    x => x.Id == ws.Id && x.ArticleWorkflow!.Version == wf.Version
                        && x.ArticleWorkflow.UpdatedAt == snapshotAt,
                    Builders<ImageMasterWorkspace>.Update
                        .Set(x => x.ArticleWorkflow, wf)
                        .Set(x => x.UpdatedAt, now),
                    cancellationToken: ct);
                return;
            }

            // 批量查询这些 run 的状态
            var runIds = runningMarkers.Select(m => m.RunId!).Distinct().ToList();
            var runs = await _db.ImageGenRuns
                .Find(r => runIds.Contains(r.Id))
                .ToListAsync(ct);

            var runById = runs.ToDictionary(r => r.Id);

            foreach (var marker in runningMarkers)
            {
                if (!runById.TryGetValue(marker.RunId!, out var run)) continue;

                // Run 已完成
                if (run.Status == ImageGenRunStatus.Completed)
                {
                    // 从 run items 获取 url
                    var item = await _db.ImageGenRunItems
                        .Find(i => i.RunId == run.Id && i.Status == ImageGenRunItemStatus.Done)
                        .FirstOrDefaultAsync(ct);
                    
                    marker.Status = "done";
                    marker.Url = item?.Url ?? marker.Url; // 优先使用 run item 的 url
                    marker.ErrorMessage = null;
                    marker.UpdatedAt = now;
                    needUpdate = true;
                }
                // Run 失败或取消
                else if (run.Status == ImageGenRunStatus.Failed || run.Status == ImageGenRunStatus.Cancelled)
                {
                    var item = await _db.ImageGenRunItems
                        .Find(i => i.RunId == run.Id)
                        .FirstOrDefaultAsync(ct);
                    
                    marker.Status = "error";
                    marker.ErrorMessage = item?.ErrorMessage ?? (run.Status == ImageGenRunStatus.Cancelled ? "任务已取消" : "生图失败");
                    marker.UpdatedAt = now;
                    needUpdate = true;
                }
                // Run 还在运行，但超时（超过 10 分钟认为卡住）
                else if (run.Status == ImageGenRunStatus.Running
                         || run.Status == ImageGenRunStatus.Queued
                         || run.Status == ImageGenRunStatus.ScopedQueued)
                {
                    var elapsed = now - run.CreatedAt;
                    if (elapsed > TimeSpan.FromMinutes(10))
                    {
                        marker.Status = "error";
                        marker.ErrorMessage = "生图任务超时，请重试";
                        marker.UpdatedAt = now;
                        needUpdate = true;
                    }
                }
            }

            // 如果有状态变更，更新数据库
            if (needUpdate)
            {
                wf.UpdatedAt = now;
                await _db.ImageMasterWorkspaces.UpdateOneAsync(
                    x => x.Id == ws.Id && x.ArticleWorkflow!.Version == wf.Version
                        && x.ArticleWorkflow.UpdatedAt == snapshotAt,
                    Builders<ImageMasterWorkspace>.Update
                        .Set(x => x.ArticleWorkflow, wf)
                        .Set(x => x.UpdatedAt, now),
                    cancellationToken: ct);
            }
        }
        catch (Exception ex)
        {
            // 唤醒逻辑是 best-effort，不应影响主流程
            _logger?.LogWarning(ex, "TrySyncRunningMarkersAsync failed for workspace {WorkspaceId}", ws.Id);
        }
    }

    /// <summary>
    /// 兜底回填：旧数据中 markers 已存在但 assetIdByMarkerIndex 为空时，
    /// 取最新 N 个 assets（N=marker 数量）按创建时间正序与 markers 按 index 顺序匹配。
    /// 旧版本生图后 prompt 经 LLM 重写，与 marker text 无直接文本关系，故只能按时间顺序。
    /// </summary>
    private async Task TryBackfillMarkerAssetsAsync(ImageMasterWorkspace ws, List<ImageAsset> assets, CancellationToken ct)
    {
        try
        {
            var wf = ws.ArticleWorkflow;
            if (wf?.Markers == null || wf.Markers.Count == 0) return;
            var snapshotAt = wf.UpdatedAt;
            if (ws.ScenarioType != "article-illustration") return;

            var recovered = PrdAgent.Core.Services.LiteraryMcpWorkflow.RecoverVersionedAssets(ws, assets);
            var hasMapping = wf.AssetIdByMarkerIndex?.Values.Any(v => !string.IsNullOrWhiteSpace(v)) ?? false;
            if (hasMapping && !recovered) return;
            if (assets.Count == 0) return;
            if (!recovered && !wf.Markers.Any(m => string.IsNullOrEmpty(m.Status) || m.Status == "idle")) return;

            var markerCount = wf.Markers.Count;
            var candidateAssets = assets
                .Where(a => !hasMapping && !a.ArticleWorkflowVersion.HasValue)
                .OrderByDescending(a => a.CreatedAt)
                .Take(markerCount)
                .OrderBy(a => a.CreatedAt)
                .ToList();

            if (candidateAssets.Count == 0 && !recovered) return;

            wf.AssetIdByMarkerIndex ??= new Dictionary<string, string>(StringComparer.Ordinal);
            var needUpdate = recovered;

            for (var i = 0; i < Math.Min(wf.Markers.Count, candidateAssets.Count); i++)
            {
                var marker = wf.Markers[i];
                var asset = candidateAssets[i];

                wf.AssetIdByMarkerIndex[marker.Index.ToString()] = asset.Id;
                marker.Status = "done";
                marker.AssetId = asset.Id;
                marker.Url = asset.Url;
                marker.ErrorMessage = null;
                marker.UpdatedAt = DateTime.UtcNow;
                needUpdate = true;
            }

            if (needUpdate)
            {
                wf.DoneImageCount = wf.AssetIdByMarkerIndex.Values
                    .Where(v => !string.IsNullOrWhiteSpace(v)).Distinct().Count();
                wf.UpdatedAt = DateTime.UtcNow;

                await _db.ImageMasterWorkspaces.UpdateOneAsync(
                    x => x.Id == ws.Id && x.ArticleWorkflow!.Version == wf.Version
                        && x.ArticleWorkflow.UpdatedAt == snapshotAt,
                    Builders<ImageMasterWorkspace>.Update
                        .Set(x => x.ArticleWorkflow, wf)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: ct);

                _logger?.LogInformation(
                    "Backfilled {Count} marker-asset associations for workspace {WorkspaceId}",
                    wf.AssetIdByMarkerIndex.Count, ws.Id);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "TryBackfillMarkerAssetsAsync failed for workspace {WorkspaceId}", ws.Id);
        }
    }

    private async Task WriteJsonResponseAsync(object data, int statusCode, CancellationToken ct)
    {
        Response.StatusCode = statusCode;
        Response.ContentType = "application/json";
        await Response.WriteAsync(JsonSerializer.Serialize(data, JsonOptions), ct);
    }

    // ────────────────────────────────────────────
    // 手绘板 AI 对话（SSE 流式）
    // ────────────────────────────────────────────

    /// <summary>
    /// 手绘板 AI 助手：流式对话（SSE）
    /// 用于辅助用户绘制草图 / 生成字符画
    /// </summary>
    [HttpPost("drawing-board/chat")]
    [Produces("text/event-stream")]
    public async Task DrawingBoardChat([FromBody] DrawingBoardChatRequest request, CancellationToken ct)
    {
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.Connection = "keep-alive";

        const string systemPrompt = """
            你是一位专业的手绘助手和字符画艺术家。用户正在使用手绘画板创建草图/字符画，作为 AI 图片生成的参考底图。

            你的职责：
            1. 当用户描述想要的画面时，生成对应的字符画（ASCII art），用 ```ascii 代码块包裹
            2. 提供绘画建议和构图指导
            3. 帮助用户理清想法，将模糊的描述转化为具体的视觉方案

            字符画规范：
            - 使用等宽字符组成图案，尽量使用简单字符（/ \ | - _ = + * . : 空格）
            - 宽度控制在 40-70 字符，高度控制在 15-35 行
            - 重点表达主体轮廓和空间关系，不需要过度细节
            - 如果用户要求修改，只输出修改后的完整字符画

            请用简洁、友好的中文回答。当用户的描述足够清晰时，优先生成字符画而非长篇解释。
            """;

        var messages = new JsonArray
        {
            new JsonObject { ["role"] = "system", ["content"] = systemPrompt }
        };

        if (request.Messages is { Count: > 0 })
        {
            foreach (var msg in request.Messages)
            {
                if (string.IsNullOrWhiteSpace(msg.Content)) continue;
                messages.Add(new JsonObject
                {
                    ["role"] = msg.Role?.ToLowerInvariant() switch { "assistant" => "assistant", _ => "user" },
                    ["content"] = msg.Content
                });
            }
        }

        var gatewayRequest = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.VisualAgent.DrawingBoard.Chat,
            ModelType = "chat",
            Stream = true,
            RequestBody = new JsonObject
            {
                ["messages"] = messages,
                ["temperature"] = 0.8,
                ["max_tokens"] = 4000
            },
            Context = new GatewayRequestContext { UserId = GetAdminId() }
        };

        try
        {
            await foreach (var chunk in _gateway.StreamAsync(gatewayRequest, CancellationToken.None))
            {
                if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
                {
                    var data = JsonSerializer.Serialize(new { type = "text", content = chunk.Content });
                    try
                    {
                        await Response.WriteAsync($"data: {data}\n\n", ct);
                        await Response.Body.FlushAsync(ct);
                    }
                    catch (OperationCanceledException) { /* 客户端断开，继续处理 */ }
                    catch (ObjectDisposedException) { }
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    var data = JsonSerializer.Serialize(new { type = "error", content = chunk.Error ?? "未知错误" });
                    try
                    {
                        await Response.WriteAsync($"data: {data}\n\n", ct);
                        await Response.Body.FlushAsync(ct);
                    }
                    catch { }
                }
            }

            try
            {
                await Response.WriteAsync("data: [DONE]\n\n", ct);
                await Response.Body.FlushAsync(ct);
            }
            catch { }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Drawing board chat streaming error");
            var errData = JsonSerializer.Serialize(new { type = "error", content = $"对话失败: {ex.Message}" });
            try
            {
                await Response.WriteAsync($"data: {errData}\n\n", ct);
                await Response.Body.FlushAsync(ct);
            }
            catch { }
        }
    }
}

public class CreateWorkspaceImageGenRunRequest
{
    /// <summary>
    /// generate（默认，文生图/图生图）或 layering（语义分层）。
    ///
    /// 分层此前只有同步端点，而模型本身要二三十秒，实测稳定撞上边缘网关的 30 秒超时——
    /// 用户永远拿不到结果。走这条异步 run 后，提交立即返回任务号，产物由 Worker 落库，
    /// 与 HTTP 连接的存活时间脱钩。
    /// </summary>
    public string? Operation { get; set; }

    /// <summary>分层要拆成几层（1-10，仅 Operation=layering 时有意义）。</summary>
    public int? LayerCount { get; set; }

    public string Prompt { get; set; } = string.Empty;
    public string TargetKey { get; set; } = string.Empty;
    public double? X { get; set; }
    public double? Y { get; set; }
    public double? W { get; set; }
    public double? H { get; set; }

    public string? ConfigModelId { get; set; }
    public string? PlatformId { get; set; }
    public string? ModelId { get; set; }
    public string? Size { get; set; }
    public string? ResponseFormat { get; set; } // url | b64_json

    /// <summary>
    /// 单图场景向后兼容（被 ImageRefs 取代）
    /// </summary>
    public string? InitImageAssetSha256 { get; set; }

    /// <summary>
    /// 多图引用列表（新架构）。
    /// 前端传递 @imgN 对应的图片列表。
    /// 示例：[{"refId": 1, "assetSha256": "abc...", "url": "...", "label": "风格图"}]
    /// </summary>
    public List<ImageRefInputDto>? ImageRefs { get; set; }

    /// <summary>
    /// 用户在入口明确选择的参考图数量。必须与最终提交的 ImageRefs 数量一致；
    /// 用于阻止任何入口把图生图静默降级成文生图或少图生成。
    /// </summary>
    public int? ExpectedImageRefCount { get; set; }

    /// <summary>
    /// 可选：局部重绘蒙版（base64 data URI）。白色 = 重绘区域，黑色 = 保持。
    /// </summary>
    public string? MaskBase64 { get; set; }

    /// <summary>
    /// 可选：用户消息内容（用于 image_master_messages 中的 User 消息持久化）。
    /// 由前端传入完整的用户操作描述（含标签如 [局部重绘]@img1 prompt），
    /// 后端原样存储到消息记录中。若为空则使用 Prompt 作为消息内容。
    /// </summary>
    public string? UserMessageContent { get; set; }
}

/// <summary>
/// 图片引用输入 DTO
/// </summary>
public class ImageRefInputDto
{
    /// <summary>
    /// 引用 ID，对应前端的 @img1, @img2 中的数字
    /// </summary>
    public int RefId { get; set; }

    /// <summary>
    /// 图片资产 SHA256（用于从 COS 读取原图）
    /// </summary>
    public string AssetSha256 { get; set; } = string.Empty;

    /// <summary>
    /// 图片 URL（展示用，或作为 AssetSha256 的备用）
    /// </summary>
    public string Url { get; set; } = string.Empty;

    /// <summary>
    /// 用户给图片的标签/描述
    /// </summary>
    public string Label { get; set; } = string.Empty;

    /// <summary>
    /// 可选：图片角色
    /// </summary>
    public string? Role { get; set; }
}

public class CreateSessionRequest
{
    public string? Title { get; set; }
}

public class AddMessageRequest
{
    public string? Role { get; set; }
    public string? Content { get; set; }
}

public class CreateWorkspaceRequest
{
    public string? Title { get; set; }
    public string? ScenarioType { get; set; }
}

public class UpdateWorkspaceRequest
{
    /// <summary>关闭自动投稿时同时撤回本工作区已有的视觉投稿。</summary>
    public bool? SuppressAutoSubmit { get; set; }
    public string? Title { get; set; }
    public List<string>? MemberUserIds { get; set; }
    public string? CoverAssetId { get; set; }
    public string? ArticleContent { get; set; }
    public string? ScenarioType { get; set; }
    public string? FolderName { get; set; }
    /// <summary>文章配图场景：用户选择的系统提示词 ID（传 "" 空字符串表示清除选择）</summary>
    public string? SelectedPromptId { get; set; }
    /// <summary>风格统一提示词（传 "" 空字符串表示清除）</summary>
    public string? StylePrompt { get; set; }
}

public class GenerateWorkspaceTitleRequest
{
    public string? Prompt { get; set; }
}

public class UploadAssetRequest
{
    public string? Data { get; set; } // dataURL/base64
    public string? SourceUrl { get; set; } // re-host external url
    public string? Prompt { get; set; }
    public int? Width { get; set; }
    public int? Height { get; set; }

    // 文章配图场景（可选）：用于导出时替换 [插图] 标记
    public int? ArticleInsertionIndex { get; set; }
    public string? OriginalMarkerText { get; set; }
}

public class SaveCanvasRequest
{
    public int? SchemaVersion { get; set; }
    public string? PayloadJson { get; set; }
}

public class SaveViewportRequest
{
    public double? Z { get; set; }
    public double? X { get; set; }
    public double? Y { get; set; }
}

public class DrawingBoardChatRequest
{
    public List<DrawingBoardChatMessage>? Messages { get; set; }
}

public class DrawingBoardChatMessage
{
    public string? Role { get; set; }
    public string Content { get; set; } = string.Empty;
}
