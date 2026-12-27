using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Authorization;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 知识库开放协议（MAP-KBP v1）可控分享开放接口：
/// 支持按整库或单篇创建带访问门槛、提取码哈希与防下载控制的分享链接，以及查询和即时撤销。
/// </summary>
public partial class DocumentStoreOpenApiController
{
    public sealed class OpenCreateShareRequest
    {
        /// <summary>可选：仅分享单篇文档条目 ID；省略或为空则分享整个知识库。</summary>
        public string? EntryId { get; set; }
        public string? Title { get; set; }
        public string? Description { get; set; }
        /// <summary>访问门槛：authenticated（默认安全档，仅登录用户）/ team（仅共享团队）/ public（匿名公开）</summary>
        public string? AccessLevel { get; set; }
        /// <summary>可选提取码（4–32 字符，服务端慢哈希存储）</summary>
        public string? AccessCode { get; set; }
        /// <summary>是否允许访客下载原始附件（默认 true；false 时仅允许在线阅读正文）</summary>
        public bool? AllowDownload { get; set; }
        /// <summary>有效期天数（0 表示永久，1–365 表示天数；省略默认 7 天）</summary>
        public int? ExpiresInDays { get; set; }
        /// <summary>当 accessLevel=public 时，必须由用户确认后显式传 true；否则拒绝匿名公开。</summary>
        public bool ConfirmedPublicExposure { get; set; }
        public string? ClientRequestId { get; set; }
    }

    [HttpPost("stores/{storeId}/shares")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> CreateOpenShare(
        string storeId,
        [FromBody] OpenCreateShareRequest request,
        CancellationToken ct)
    {
        var (userId, displayName) = await GetActorAsync(ct);
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        if (store == null || !IsGenericStore(store))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));
        if (store.OwnerId != userId)
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有知识库创建者本人可以创建对外分享链接"));

        var rawLevel = string.IsNullOrWhiteSpace(request?.AccessLevel)
            ? DocumentStoreShareAccessLevels.Authenticated
            : request!.AccessLevel!.Trim().ToLowerInvariant();
        if (!DocumentStoreShareAccessLevels.IsValid(rawLevel))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "accessLevel 仅支持 authenticated、team 或 public"));

        if (rawLevel == DocumentStoreShareAccessLevels.Public && !(request?.ConfirmedPublicExposure ?? false))
        {
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("CONFIRMATION_REQUIRED",
                    "创建匿名公开（public）知识库分享前，需取得用户明确授权并传 confirmedPublicExposure=true；默认建议使用 authenticated 或加设提取码。"));
        }

        var metaErr = McpInputBounds.Text(request?.Title, McpInputBounds.TitleBytes, "title")
            ?? McpInputBounds.Text(request?.Description, McpInputBounds.DescriptionBytes, "description");
        if (metaErr != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, metaErr));

        if (!string.IsNullOrWhiteSpace(request?.AccessCode) && request!.AccessCode!.Trim().Length is < 4 or > 32)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "提取码长度须在 4–32 个字符之间"));

        var days = request?.ExpiresInDays ?? 7;
        if (days is < 0 or > 365)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "expiresInDays 须在 0（永久）或 1–365 天之间"));

        string? entryId = null;
        string? entryTitle = null;
        if (!string.IsNullOrWhiteSpace(request?.EntryId))
        {
            var entry = await _db.DocumentEntries
                .Find(e => e.Id == request!.EntryId!.Trim() && e.StoreId == storeId)
                .FirstOrDefaultAsync(ct);
            if (entry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "要分享的文档条目不存在或不属于该知识库"));
            if (entry.IsFolder)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "目录不支持单独分享"));
            entryId = entry.Id;
            entryTitle = entry.Title;
        }

        var deterministicId = DeterministicId($"kb-share:{storeId}", BuildIdempotencyKey(request?.ClientRequestId));
        if (deterministicId != null)
        {
            var existed = await _db.DocumentStoreShareLinks
                .Find(l => l.Id == deterministicId && l.StoreId == storeId && l.CreatedBy == userId)
                .FirstOrDefaultAsync(ct);
            if (existed != null)
                return Ok(ApiResponse<object>.Ok(ToOpenShareDto(existed, deduplicated: true)));
        }

        var nowUtc = DateTime.UtcNow;
        var link = new DocumentStoreShareLink
        {
            StoreId = storeId,
            StoreName = store.Name,
            EntryId = entryId,
            EntryTitle = entryTitle,
            Title = string.IsNullOrWhiteSpace(request?.Title) ? (entryTitle ?? store.Name) : request!.Title!.Trim(),
            Description = string.IsNullOrWhiteSpace(request?.Description) ? null : request!.Description!.Trim(),
            AccessLevel = DocumentStoreShareAccessLevels.Normalize(rawLevel),
            AllowDownload = request?.AllowDownload ?? true,
            CreatedBy = userId,
            CreatedByName = displayName,
            CreatedAt = nowUtc,
            ExpiresAt = days == 0 ? null : nowUtc.AddDays(days),
        };
        if (deterministicId != null) link.Id = deterministicId;
        if (!string.IsNullOrWhiteSpace(request?.AccessCode))
            link.SetAccessCode(request!.AccessCode);

        try
        {
            await _db.DocumentStoreShareLinks.InsertOneAsync(link, cancellationToken: CancellationToken.None);
        }
        catch (MongoWriteException mw) when (mw.WriteError?.Category == ServerErrorCategory.DuplicateKey && deterministicId != null)
        {
            var raced = await _db.DocumentStoreShareLinks
                .Find(l => l.Id == deterministicId && l.StoreId == storeId && l.CreatedBy == userId)
                .FirstOrDefaultAsync(ct);
            if (raced == null) throw;
            return Ok(ApiResponse<object>.Ok(ToOpenShareDto(raced, deduplicated: true)));
        }

        return Ok(ApiResponse<object>.Ok(ToOpenShareDto(link, deduplicated: false)));
    }

    [HttpGet("stores/{storeId}/shares")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> ListOpenShares(string storeId, CancellationToken ct)
    {
        var userId = GetBoundUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        if (store == null || !IsGenericStore(store) || store.OwnerId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在或无分享管理权限"));

        var links = await _db.DocumentStoreShareLinks
            .Find(l => l.StoreId == storeId)
            .SortByDescending(l => l.CreatedAt)
            .Limit(100)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            storeId,
            items = links.Select(l => ToOpenShareDto(l, deduplicated: false)).ToList(),
        }));
    }

    [HttpPost("shares/{shareId}/revoke")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> RevokeOpenShare(string shareId, CancellationToken ct)
    {
        var userId = GetBoundUserId();
        var link = await _db.DocumentStoreShareLinks.Find(l => l.Id == shareId).FirstOrDefaultAsync(ct);
        if (link == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在"));
        if (link.CreatedBy != userId)
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只能撤销本人创建的分享链接"));

        await _db.DocumentStoreShareLinks.UpdateOneAsync(
            l => l.Id == shareId,
            Builders<DocumentStoreShareLink>.Update.Set(l => l.IsRevoked, true),
            cancellationToken: CancellationToken.None);

        return Ok(ApiResponse<object>.Ok(new
        {
            shareId = link.Id,
            revoked = true,
        }));
    }

    private object ToOpenShareDto(DocumentStoreShareLink link, bool deduplicated)
    {
        var shareUrl = Request.ResolveAbsoluteUrl($"/s/lib/{Uri.EscapeDataString(link.Token)}");
        var isExpired = link.ExpiresAt.HasValue && link.ExpiresAt.Value <= DateTime.UtcNow;
        return new
        {
            shareId = link.Id,
            token = link.Token,
            shareUrl,
            storeId = link.StoreId,
            entryId = link.EntryId,
            scope = string.IsNullOrEmpty(link.EntryId) ? "store" : "entry",
            title = link.Title ?? link.EntryTitle ?? link.StoreName,
            accessLevel = DocumentStoreShareAccessLevels.Normalize(link.AccessLevel),
            hasAccessCode = link.HasAccessCode,
            allowDownload = link.AllowDownload,
            expiresAt = link.ExpiresAt,
            isPermanent = !link.ExpiresAt.HasValue,
            isRevoked = link.IsRevoked,
            status = link.IsRevoked ? "revoked" : isExpired ? "expired" : "active",
            viewCount = link.ViewCount,
            createdAt = link.CreatedAt,
            deduplicated,
        };
    }
}
