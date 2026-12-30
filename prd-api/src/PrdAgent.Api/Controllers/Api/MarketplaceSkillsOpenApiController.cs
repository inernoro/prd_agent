using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using PrdAgent.Api.Mcp;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Authorization;
using PrdAgent.Api.Controllers.Api.MarketplaceSkills;
using PrdAgent.Api.Controllers.Api.OfficialSkills;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Infrastructure.Services.MarketplaceSkills;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 海鲜市场技能开放接口 —— 专供外部 AI / Agent 调用。
///
/// 鉴权分层（2026-07-28 起）：
/// - **读取匿名**：列表、详情、标签、下载（fork）都不需要凭据。技能是公开内容，
///   把它挡在 API Key 后面等于要求客户先注册才能拿技能，与「CDS 作为中介、
///   客户接不进 MAP」的定位直接冲突。查询只返回 `IsPublic == true` 的条目。
/// - **写入要凭据**：上传需 scope `marketplace.skills:write`；
///   收藏/取消收藏需 `marketplace.skills:read` —— 它们要绑定到具体用户，不是「读技能」。
///
/// 与 <see cref="MarketplaceSkillsController"/> 的区别：
/// - 本 Controller 是 AI 友好的简化版，只走 AgentApiKey 鉴权
/// - 上传接口去掉了封面图 / 托管站点绑定等偏 UI 的参数，便于 curl / SDK 调用
/// </summary>
[ApiController]
[Route("api/open/marketplace/skills")]
[Authorize(AuthenticationSchemes = "ApiKey")]
public class MarketplaceSkillsOpenApiController : ControllerBase
{
    public const string ScopeRead = "marketplace.skills:read";
    public const string ScopeWrite = "marketplace.skills:write";

    private const long MaxZipBytes = 20L * 1024 * 1024;
    private const int DescriptionMaxChars = 200;
    private const int TitleMaxChars = 80;
    private const int MaxTagsPerItem = 10;
    private const int MaxTagLength = 20;

    private readonly MongoDbContext _db;
    private readonly IAssetStorage _assetStorage;
    private readonly SkillZipMetadataExtractor _zipExtractor;
    private readonly IConfiguration _config;
    private readonly ILogger<MarketplaceSkillsOpenApiController> _logger;
    private readonly IMemoryCache _cache;
    private readonly MarketplaceArchiveReader _archives;

    public MarketplaceSkillsOpenApiController(
        MongoDbContext db,
        IAssetStorage assetStorage,
        SkillZipMetadataExtractor zipExtractor,
        IConfiguration config,
        ILogger<MarketplaceSkillsOpenApiController> logger,
        IMemoryCache cache,
        MarketplaceArchiveReader archives)
    {
        _db = db;
        _config = config;
        _assetStorage = assetStorage;
        _zipExtractor = zipExtractor;
        _logger = logger;
        _cache = cache;
        _archives = archives;
    }

    // ======================================================================
    // 列表 / 查询
    // ======================================================================

    [HttpGet]
    [AllowAnonymous]
    public async Task<IActionResult> List(
        [FromQuery] string? keyword,
        [FromQuery] string? sort,
        [FromQuery] string? tag,
        [FromQuery] int limit,
        CancellationToken ct)
    {
        var userId = await TryGetBoundUserIdAsync();
        var builder = Builders<MarketplaceSkill>.Filter;
        var filter = builder.Eq(x => x.IsPublic, true);

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var escaped = Regex.Escape(keyword.Trim());
            var regex = new BsonRegularExpression(escaped, "i");
            filter = builder.And(filter, builder.Or(
                builder.Regex(x => x.Title, regex),
                builder.Regex(x => x.Description, regex)));
        }
        if (!string.IsNullOrWhiteSpace(tag))
            filter = builder.And(filter, builder.AnyEq(x => x.Tags, tag.Trim()));

        var query = _db.MarketplaceSkills.Find(filter);
        query = sort switch
        {
            "new" => query.SortByDescending(x => x.CreatedAt),
            _ => query.SortByDescending(x => x.DownloadCount).ThenByDescending(x => x.CreatedAt)
        };

        var resolvedLimit = limit is > 0 and <= 200 ? limit : 50;

        // 官方条目（findmapskills + 目录技能，按 keyword/tag 过滤）置顶，从 DB 少查对应条数
        // Open API（AI）：无搜索词时不注入目录技能，避免 list/分页/轮询被官方占满 budget、
        // 翻不到社区技能；只有 keyword/tag 命中时官方才出现（保证可被搜到）。findmapskills 仍 bootstrap。
        var officialDtos = OfficialMarketplaceSkillInjector.BuildAllDtos(Request, _config, userId, keyword, tag, includeCatalogWhenUnfiltered: false);
        // 官方条目本身也要服从 limit：只把 DB 查询减到 0 是不够的，官方 DTO 仍会被整批插进去。
        // 例如 ?tag=分析&limit=1 命中十条官方条目时会返回十条，既违背调用方的 limit，
        // 也把 AI 的响应体积撑大。先裁官方，再算 DB 还能取几条。
        if (officialDtos.Count > resolvedLimit)
            officialDtos = officialDtos.Take(resolvedLimit).ToList();
        var dbLimit = Math.Max(resolvedLimit - officialDtos.Count, 0);

        var items = dbLimit > 0
            ? await query.Limit(dbLimit).ToListAsync(ct)
            : new List<MarketplaceSkill>();
        var dtos = items.Select(s => ToDto(s, userId)).Cast<object>().ToList();

        dtos.InsertRange(0, officialDtos);

        return Ok(ApiResponse<object>.Ok(new { items = dtos }));
    }

    [HttpGet("{id}")]
    [AllowAnonymous]
    public async Task<IActionResult> GetById(string id, CancellationToken ct)
    {
        var userId = await TryGetBoundUserIdAsync();

        // 官方虚拟条目：按 id 解析具体技能，内存构造 DTO，不查 DB
        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
        {
            var dto = OfficialMarketplaceSkillInjector.BuildDtoById(id, Request, _config, userId);
            if (dto == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "官方技能不存在"));
            return Ok(ApiResponse<object>.Ok(new { item = dto }));
        }

        var skill = await _db.MarketplaceSkills.Find(x => x.Id == id && x.IsPublic).FirstOrDefaultAsync(ct);
        if (skill == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在或已下架"));
        return Ok(ApiResponse<object>.Ok(new { item = ToDto(skill, userId) }));
    }

    [HttpGet("tags")]
    [AllowAnonymous]
    public async Task<IActionResult> Tags(CancellationToken ct)
    {
        var allTags = await _db.MarketplaceSkills
            .Find(x => x.IsPublic)
            .Project(x => x.Tags)
            .ToListAsync(ct);

        // 必须并上官方目录（含角色套装）的 tag：只汇总数据库的话，「套装」这类
        // 套装专属标签在标签发现里永远查不到，而按它筛列表又确实能筛出套装。
        var distinct = allTags
            .SelectMany(x => x ?? new List<string>())
            .Concat(OfficialSkillCatalog.DiscoverableTags())
            .Where(t => !string.IsNullOrWhiteSpace(t))
            .Select(t => t.Trim())
            .GroupBy(t => t)
            .OrderByDescending(g => g.Count())
            .Take(50)
            .Select(g => new { tag = g.Key, count = g.Count() })
            .ToList();

        return Ok(ApiResponse<object>.Ok(new { tags = distinct }));
    }

    // ======================================================================
    // 下载 / Fork（计数 +1 + 返回 zip 下载 URL）
    // ======================================================================

    [HttpPost("{id}/fork")]
    [AllowAnonymous]
    public async Task<IActionResult> Fork(string id, CancellationToken ct)
    {
        var userId = await TryGetBoundUserIdAsync();

        // 官方虚拟条目：返回官方下载 URL（按 id 解析具体技能），不 +1 count、不查 DB
        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
        {
            var resp = OfficialMarketplaceSkillInjector.BuildForkResponseById(id, Request, _config, userId);
            if (resp == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "官方技能不存在"));
            return Ok(ApiResponse<object>.Ok(resp));
        }

        var skill = await _db.MarketplaceSkills.Find(x => x.Id == id && x.IsPublic).FirstOrDefaultAsync(ct);
        if (skill == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在或已下架"));

        // 窗口内重复调用不再计数：端点匿名后，裸的 Inc 等于把热度排序开放给任何人刷。
        if (SkillDownloadCounter.ShouldCount(_cache, HttpContext, id, userId))
        {
            await _db.MarketplaceSkills.UpdateOneAsync(
                x => x.Id == id,
                Builders<MarketplaceSkill>.Update
                    .Inc(x => x.DownloadCount, 1)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow),
                cancellationToken: ct);

            skill.DownloadCount += 1;
            skill.UpdatedAt = DateTime.UtcNow;
        }
        return Ok(ApiResponse<object>.Ok(new
        {
            downloadUrl = BuildPublicDownloadUrl(skill.Id),
            fileName = skill.OriginalFileName,
            item = ToDto(skill, userId)
        }));
    }

    [HttpGet("{id}/download")]
    [AllowAnonymous]
    public async Task<IActionResult> Download(string id, CancellationToken ct)
    {
        if (!SkillProjectUsage.TryReadProjectName(Request, out var projectName))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, SkillProjectUsage.InvalidProjectMessage));

        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "官方技能请使用 fork 返回的官方下载地址"));

        var skill = await _db.MarketplaceSkills
            .Find(x => x.Id == id && x.IsPublic)
            .FirstOrDefaultAsync(ct);
        if (skill == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在或已下架"));

        byte[] bytes;
        try
        {
            bytes = await _archives.ReadAsync(skill, ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning("[OpenApi] MarketplaceSkill 读取失败 id={SkillId} reason={Reason}", skill.Id, ex.GetType().Name);
            return StatusCode(StatusCodes.Status502BadGateway,
                ApiResponse<object>.Fail("SKILL_ARCHIVE_UNAVAILABLE", "技能包暂时不可下载，请稍后重试"));
        }

        await SkillProjectUsage.RecordAsync(_db, skill.Id, projectName, skill.Version);
        Response.Headers.Append("Vary", SkillProjectUsage.ProjectHeader);
        if (projectName.Length > 0) Response.Headers.CacheControl = "no-store";
        return File(bytes, "application/zip", SanitizeFileName(skill.OriginalFileName));
    }

    // ======================================================================
    // 上传（简化版，不含封面/预览 URL；需要这些的请走 UI 上传）
    // ======================================================================

    private bool IsBlockDestructive() =>
        User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1");

    private IActionResult BlockDestructiveResponse() =>
        StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
            ErrorCodes.PERMISSION_DENIED,
            "当前客户端已开启防破坏保护（禁删除），已拦截公开发布、覆盖或删除海鲜市场技能包的操作。如需放行，请在智能体接入台调整该客户端权限。"));

    [HttpGet("upload-info")]
    [RequireScope(ScopeWrite)]
    public IActionResult UploadInfo([FromServices] IDataProtectionProvider provider)
    {
        if (IsBlockDestructive()) return BlockDestructiveResponse();
        return McpHostedSiteUploadTicket.UploadInfo(this, provider, "/api/open/marketplace/skills/upload", MaxZipBytes,
            ["file", "title", "description", "tagsJson", "slug", "version", "replaceMode"],
            "上传用户确认公开的 ZIP，移除凭据与私有文件。同 slug 默认更新，replaceMode=always-new 则新建。");
    }

    [HttpPost("upload")]
    [RequireScope(ScopeWrite)]
    [RequestSizeLimit(MaxZipBytes + 512 * 1024)]
    public async Task<IActionResult> Upload(
        [FromForm] IFormFile file,
        [FromForm] string? title,
        [FromForm] string? description,
        [FromForm] string? iconEmoji,
        [FromForm] string? tagsJson,
        // === 2026-05-01 新增:幂等覆盖支持 ===
        // slug:同一用户用同一 slug 反复上传时走 upsert,避免市场堆积重复条目。
        //   优先级:form 显式 > SKILL.md frontmatter `name` > 空(走 always-new)
        // version:语义化版本号,只用于展示。
        //   优先级:form 显式 > SKILL.md frontmatter `version` > 旧版本 patch++
        // replaceMode:覆盖策略
        //   - "auto" (默认): slug 命中已有条目 → 覆盖;否则 insert
        //   - "always-new": 永远 insert(保留历史所有版本)
        //   - "strict": slug 命中已有条目 → 200 OK 但 replaced=true 提示;
        //               没命中也 insert
        [FromForm] string? slug,
        [FromForm] string? version,
        [FromForm] string? replaceMode,
        CancellationToken ct)
    {
        if (IsBlockDestructive()) return BlockDestructiveResponse();
        var userId = GetBoundUserId();

        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail("INVALID_FILE", "请上传 zip 技能包"));
        if (file.Length > MaxZipBytes)
            return BadRequest(ApiResponse<object>.Fail("FILE_TOO_LARGE", $"文件大小不能超过 {MaxZipBytes / 1024 / 1024}MB"));

        var ext = Path.GetExtension(file.FileName).ToLowerInvariant();
        if (ext != ".zip")
            return BadRequest(ApiResponse<object>.Fail("INVALID_FILE", "仅支持 .zip 格式的技能包"));

        using var ms = new MemoryStream();
        await file.CopyToAsync(ms, ct);
        var bytes = ms.ToArray();

        var meta = _zipExtractor.Extract(bytes);
        if (!string.IsNullOrEmpty(meta.Error))
            return BadRequest(ApiResponse<object>.Fail("INVALID_FILE", $"压缩包解析失败: {meta.Error}"));

        // ── slug 解析(决定 upsert key)──
        // 用户显式 form > SKILL.md frontmatter `name` > 空
        var rawSlug = !string.IsNullOrWhiteSpace(slug) ? slug : meta.FrontmatterName;
        var finalSlug = string.IsNullOrWhiteSpace(rawSlug) ? null : NormalizeSlug(rawSlug);

        // ── 决定走 upsert 还是 insert ──
        // 命中策略(2026-05-01,处理"老条目没 Slug"的迁移场景):
        //   1. 优先按 (ownerUserId, Slug) 严格匹配 — 这是 v1.1+ 上传的条目都会命中
        //   2. 若没命中,且 caller 提供了 title,fallback 按 (ownerUserId, Title) 命中
        //      这一步专为旧 v1.0 时代的条目设计:它们 Slug=null,但 Title 一致就该被覆盖
        //      回写时把 Slug 字段补上,后续上传走严格路径
        // mode=always-new 跳过整个 upsert
        var mode = (replaceMode ?? "auto").Trim().ToLowerInvariant();
        MarketplaceSkill? existing = null;
        if (mode != "always-new")
        {
            if (!string.IsNullOrEmpty(finalSlug))
            {
                existing = await _db.MarketplaceSkills
                    .Find(x => x.OwnerUserId == userId && x.Slug == finalSlug)
                    .FirstOrDefaultAsync(ct);
            }

            // Title fallback:slug 没命中,但调用方传了 title 或 zip 文件名兜底,
            // 看是否有同 owner + 同 title 但 slug 仍为 null 的旧条目。
            if (existing == null && !string.IsNullOrWhiteSpace(title))
            {
                var trimmedTitle = title.Trim();
                existing = await _db.MarketplaceSkills
                    .Find(x => x.OwnerUserId == userId
                            && (x.Slug == null || x.Slug == "")
                            && x.Title == trimmedTitle)
                    .FirstOrDefaultAsync(ct);
            }
        }

        var id = existing?.Id ?? Guid.NewGuid().ToString("N");
        var safeName = SanitizeFileName(file.FileName);
        // 覆盖发布先写独立对象，正在下载的请求仍可用旧记录里的 ZipKey 取到对应版本。
        var key = existing == null
            ? $"marketplace-skills/{id}/{safeName}"
            : $"marketplace-skills/{id}/{Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()}/{safeName}";
        try
        {
            await _assetStorage.UploadToKeyAsync(key, bytes, "application/zip", ct);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[OpenApi] MarketplaceSkill 上传对象存储失败 userId={UserId} key={Key}", userId, key);
            return StatusCode(500, ApiResponse<object>.Fail("UPLOAD_FAILED", "上传到存储失败，请稍后重试"));
        }
        var zipUrl = _assetStorage.BuildUrlForKey(key);

        var finalTitle = TrimChars(
            string.IsNullOrWhiteSpace(title) ? (existing?.Title ?? Path.GetFileNameWithoutExtension(file.FileName)) : title.Trim(),
            TitleMaxChars);
        if (string.IsNullOrWhiteSpace(finalTitle)) finalTitle = "未命名技能";

        var finalDescription = TrimChars(
            string.IsNullOrWhiteSpace(description) ? (existing?.Description ?? finalTitle) : description.Trim(),
            DescriptionMaxChars);

        var tags = string.IsNullOrWhiteSpace(tagsJson) && existing != null
            ? existing.Tags
            : ParseTags(tagsJson);
        // 字段仅为旧客户端兼容保留。视觉标识由前端 SVG 图标体系负责，
        // 新建和幂等覆盖都主动清理历史字符值。
        var finalIcon = string.Empty;

        // ── version 解析 ──
        // form > frontmatter > 已有版本 patch++ > "1.0.0"
        var finalVersion = !string.IsNullOrWhiteSpace(version) ? version!.Trim()
                         : !string.IsNullOrWhiteSpace(meta.FrontmatterVersion) ? meta.FrontmatterVersion!.Trim()
                         : BumpPatchVersion(existing?.Version);

        // 作者快照(覆盖时保留原作者快照,用 owner 兜底)
        var author = existing == null
            ? await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync(ct)
            : null;
        var authorName = existing?.AuthorName ?? author?.DisplayName ?? author?.Username ?? "未知用户";
        var authorAvatar = existing?.AuthorAvatar ?? author?.AvatarFileName;

        if (existing == null)
        {
            var skill = new MarketplaceSkill
            {
                Id = id,
                Title = finalTitle,
                Description = finalDescription,
                IconEmoji = finalIcon,
                Tags = tags,
                OwnerUserId = userId,
                AuthorName = authorName,
                AuthorAvatar = authorAvatar,
                ZipKey = key,
                ZipUrl = zipUrl,
                ZipSizeBytes = bytes.LongLength,
                OriginalFileName = file.FileName,
                HasSkillMd = meta.HasSkillMd,
                SkillMdPreview = meta.SkillMdPreview,
                ManifestVersion = meta.ManifestVersion,
                EntryPoint = meta.EntryPoint,
                Slug = finalSlug,
                Version = finalVersion,
                IsPublic = true,
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow
            };
            await _db.MarketplaceSkills.InsertOneAsync(skill, cancellationToken: ct);
            await _archives.PrimeAsync(skill, bytes);
            return Ok(ApiResponse<object>.Ok(new
            {
                item = ToDto(skill, userId),
                replaced = false,
                slug = finalSlug,
                version = finalVersion,
            }));
        }

        // ── 覆盖路径(strict 模式仍走更新,但 response 标记需要用户确认)──
        // 注意旧 ZipKey 不立即删:让 CDN 缓存自然过期 + 后续 GC 任务清理。
        // 这里保留 CreatedAt / DownloadCount / FavoritedByUserIds / OwnerUserId 不变。
        var update = Builders<MarketplaceSkill>.Update
            .Set(x => x.Title, finalTitle)
            .Set(x => x.Description, finalDescription)
            .Set(x => x.IconEmoji, finalIcon)
            .Set(x => x.Tags, tags)
            .Set(x => x.ZipKey, key)
            .Set(x => x.ZipUrl, zipUrl)
            .Set(x => x.ZipSizeBytes, bytes.LongLength)
            .Set(x => x.OriginalFileName, file.FileName)
            .Set(x => x.HasSkillMd, meta.HasSkillMd)
            .Set(x => x.SkillMdPreview, meta.SkillMdPreview)
            .Set(x => x.ManifestVersion, meta.ManifestVersion)
            .Set(x => x.EntryPoint, meta.EntryPoint)
            .Set(x => x.Slug, finalSlug)
            .Set(x => x.Version, finalVersion)
            .Set(x => x.ContentUpdatedAt, DateTime.UtcNow)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);
        await _db.MarketplaceSkills.UpdateOneAsync(x => x.Id == existing.Id, update, cancellationToken: ct);

        var refreshed = await _db.MarketplaceSkills.Find(x => x.Id == existing.Id).FirstOrDefaultAsync(ct);
        if (refreshed?.ZipKey == key && refreshed.ZipUrl == zipUrl)
            await _archives.PrimeAsync(refreshed, bytes);
        return Ok(ApiResponse<object>.Ok(new
        {
            item = ToDto(refreshed!, userId),
            replaced = true,
            slug = finalSlug,
            version = finalVersion,
            previousVersion = existing.Version,
        }));
    }

    /// <summary>把任意输入归一化成稳定 slug:小写 + 只保留 [a-z0-9-]。</summary>
    private static string NormalizeSlug(string raw)
    {
        var sb = new System.Text.StringBuilder(raw.Length);
        foreach (var ch in raw.Trim().ToLowerInvariant())
        {
            if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-')
                sb.Append(ch);
            else if (ch == '_' || ch == ' ' || ch == '.')
                sb.Append('-');
            // 其它字符直接丢弃(中文 / 标点 / emoji)
        }
        var s = sb.ToString().Trim('-');
        // 合并连续 -
        while (s.Contains("--")) s = s.Replace("--", "-");
        return string.IsNullOrEmpty(s) ? "skill" : s[..Math.Min(s.Length, 60)];
    }

    /// <summary>1.2.3 → 1.2.4;非法 / 空 → "1.0.0"。</summary>
    private static string BumpPatchVersion(string? prev)
    {
        if (string.IsNullOrWhiteSpace(prev)) return "1.0.0";
        var parts = prev.Trim().Split('.');
        if (parts.Length != 3) return "1.0.0";
        if (!int.TryParse(parts[0], out var major)) return "1.0.0";
        if (!int.TryParse(parts[1], out var minor)) return "1.0.0";
        if (!int.TryParse(parts[2], out var patch)) return "1.0.0";
        return $"{major}.{minor}.{patch + 1}";
    }

    // ======================================================================
    // 删除（仅作者，2026-05-01 新增）
    // 让 AI 上传错时能自助清理,无需用户去 UI 操作。
    // ======================================================================

    [HttpDelete("{id}")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        if (IsBlockDestructive()) return BlockDestructiveResponse();
        var userId = GetBoundUserId();

        // 官方虚拟条目不允许删除
        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
            return BadRequest(ApiResponse<object>.Fail("CANNOT_DELETE_OFFICIAL", "官方条目不可删除"));

        var skill = await _db.MarketplaceSkills.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (skill == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在"));
        if (skill.OwnerUserId != userId)
            return StatusCode(403, ApiResponse<object>.Fail("PERMISSION_DENIED", "仅作者可删除"));

        try { await _assetStorage.DeleteByKeyAsync(skill.ZipKey, ct); }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[OpenApi] MarketplaceSkill 删除对象存储 zip 失败 key={Key}", skill.ZipKey);
        }

        if (!string.IsNullOrWhiteSpace(skill.CoverImageKey))
        {
            try { await _assetStorage.DeleteByKeyAsync(skill.CoverImageKey!, ct); }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[OpenApi] MarketplaceSkill 删除封面失败 key={Key}", skill.CoverImageKey);
            }
        }

        await _db.MarketplaceSkills.DeleteOneAsync(x => x.Id == id, ct);
        return Ok(ApiResponse<object>.Ok(new { id, deleted = true }));
    }

    // ======================================================================
    // 收藏 / 取消收藏
    // ======================================================================

    [HttpPost("{id}/favorite")]
    [RequireScope(ScopeRead)]
    public async Task<IActionResult> Favorite(string id, CancellationToken ct)
    {
        var userId = GetBoundUserId();

        // 官方虚拟条目：幂等 no-op（按 id 解析具体技能）
        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
            return Ok(ApiResponse<object>.Ok(new { item = OfficialMarketplaceSkillInjector.BuildDtoById(id, Request, _config, userId) }));

        var result = await _db.MarketplaceSkills.UpdateOneAsync(
            x => x.Id == id && x.IsPublic,
            Builders<MarketplaceSkill>.Update
                .AddToSet(x => x.FavoritedByUserIds, userId)
                .Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);
        if (result.MatchedCount == 0)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在或已下架"));
        var skill = await _db.MarketplaceSkills.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        return Ok(ApiResponse<object>.Ok(new { item = ToDto(skill!, userId) }));
    }

    [HttpPost("{id}/unfavorite")]
    [RequireScope(ScopeRead)]
    public async Task<IActionResult> Unfavorite(string id, CancellationToken ct)
    {
        var userId = GetBoundUserId();

        // 官方虚拟条目：同上幂等 no-op（按 id 解析具体技能）
        if (OfficialMarketplaceSkillInjector.IsOfficialId(id))
            return Ok(ApiResponse<object>.Ok(new { item = OfficialMarketplaceSkillInjector.BuildDtoById(id, Request, _config, userId) }));

        var result = await _db.MarketplaceSkills.UpdateOneAsync(
            x => x.Id == id,
            Builders<MarketplaceSkill>.Update
                .Pull(x => x.FavoritedByUserIds, userId)
                .Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);
        if (result.MatchedCount == 0)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "技能不存在"));
        var skill = await _db.MarketplaceSkills.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        return Ok(ApiResponse<object>.Ok(new { item = ToDto(skill!, userId) }));
    }

    // ======================================================================
    // Helpers
    // ======================================================================

    /// <summary>
    /// 从 AgentApiKey 鉴权结果中取得绑定用户。
    /// 失败直接抛 <see cref="UnauthorizedAccessException"/>，由 ExceptionMiddleware 转 401。
    /// </summary>
    /// <summary>写路径用：这些端点仍要求凭据，没有绑定用户就是异常。</summary>
    private string GetBoundUserId()
    {
        var id = User.FindFirst("boundUserId")?.Value;
        if (string.IsNullOrWhiteSpace(id))
            throw new UnauthorizedAccessException("Missing boundUserId claim");
        return id;
    }

    /// <summary>
    /// 读路径用：匿名调用没有 boundUserId，返回空串。
    /// 影响的只有 `isFavoritedByCurrentUser` 这类「跟我有关」的字段，匿名时恒为 false。
    ///
    /// 为什么还要手动 AuthenticateAsync：读端点标了 [AllowAnonymous]，ApiKey 这个
    /// 非默认 scheme 就不会自动跑，于是**带着 Key 的 AI 客户端也会被当成匿名**，
    /// 收藏状态静默变成 false。带了 Authorization 头就补跑一次认证，避免这个退化；
    /// 认证失败不报错——读取本来就允许匿名。
    /// </summary>
    private async Task<string> TryGetBoundUserIdAsync()
    {
        var id = User.FindFirst("boundUserId")?.Value;
        if (!string.IsNullOrWhiteSpace(id)) return id;
        if (!Request.Headers.ContainsKey("Authorization")) return string.Empty;
        var result = await HttpContext.AuthenticateAsync("ApiKey");
        return result.Succeeded
            ? result.Principal?.FindFirst("boundUserId")?.Value ?? string.Empty
            : string.Empty;
    }

    private static List<string> ParseTags(string? tagsJson)
    {
        if (string.IsNullOrWhiteSpace(tagsJson)) return new List<string>();
        try
        {
            var parsed = JsonSerializer.Deserialize<List<string>>(tagsJson);
            if (parsed == null) return new List<string>();
            return parsed
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .Select(t => TrimChars(t.Trim(), MaxTagLength))
                .Where(t => !string.IsNullOrEmpty(t))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Take(MaxTagsPerItem)
                .ToList();
        }
        catch { return new List<string>(); }
    }

    private static string SanitizeFileName(string name)
    {
        var cleaned = Regex.Replace(name ?? string.Empty, "[^A-Za-z0-9._-]", "_");
        if (string.IsNullOrEmpty(cleaned)) cleaned = "skill.zip";
        if (cleaned.Length > 100) cleaned = cleaned[..100];
        return cleaned;
    }

    private static string TrimChars(string s, int maxLen)
    {
        if (string.IsNullOrEmpty(s)) return string.Empty;
        return s.Length <= maxLen ? s : s[..maxLen];
    }

    /// <summary>
    /// 这条地址是要交到外部智能体手里、由它自己去下载的，所以必须是**外部可达**的那个来源。
    ///
    /// 不能用 Request.Scheme / Request.Host：MCP 网关调这个端点时走的是回环
    /// （127.0.0.1:5000），于是 fork 的 downloadUrl 与列表里的 zipUrl 会变成
    /// http://127.0.0.1:5000/... —— 远端的 Claude / Codex 一个字节也下不下来，
    /// 而这条地址的全部意义就是「能下载」。
    /// ResolveExternalBaseUrl 只在这一跳凭进程内令牌自证是网关续跳时才采信转发头，
    /// 直连时照旧取被 nginx 清洗过的 Request.Host。
    /// </summary>
    private string BuildPublicDownloadUrl(string id)
    {
        var pathBase = Request.PathBase.HasValue ? Request.PathBase.Value : string.Empty;
        return $"{Request.ResolveExternalBaseUrl()}{pathBase}/api/open/marketplace/skills/{Uri.EscapeDataString(id)}/download";
    }

    private object ToDto(MarketplaceSkill s, string currentUserId)
    {
        return new
        {
            s.Id,
            s.Title,
            s.Description,
            iconEmoji = string.Empty,
            coverImageUrl = s.CoverImageUrl,
            previewUrl = s.PreviewUrl,
            tags = s.Tags ?? new List<string>(),
            zipUrl = BuildPublicDownloadUrl(s.Id),
            zipSizeBytes = s.ZipSizeBytes,
            originalFileName = s.OriginalFileName,
            hasSkillMd = s.HasSkillMd,
            downloadCount = s.DownloadCount,
            favoriteCount = s.FavoritedByUserIds?.Count ?? 0,
            isFavoritedByCurrentUser = s.FavoritedByUserIds?.Contains(currentUserId) ?? false,
            ownerUserId = s.OwnerUserId,
            ownerUserName = string.IsNullOrWhiteSpace(s.AuthorName) ? "未知用户" : s.AuthorName,
            // 2026-05-01:幂等覆盖与版本展示字段
            slug = s.Slug,
            version = s.Version,
            createdAt = s.CreatedAt,
            updatedAt = s.UpdatedAt,
            contentUpdatedAt = s.ContentUpdatedAt
        };
    }
}
