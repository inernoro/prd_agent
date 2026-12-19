using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api;

public partial class WebPagesController
{
    private readonly IAssetStorage? _reviewStorage;

    // 只返回已发布内容的标识，不查历史、不下载 HTML。沿用站点和分享各自的访问检查。
    [HttpGet("{siteId}/revisions/current")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> CurrentReviewVersion(string siteId, CancellationToken ct)
        => CurrentVersionKey(await _siteService.GetByIdAsync(siteId, GetUserId(), ct));

    [AllowAnonymous]
    [HttpGet("shares/view/{token}/revisions/current")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> CurrentSharedReviewVersion(string token, [FromQuery] string? password,
        [FromQuery] string? siteId, CancellationToken ct)
    {
        var viewer = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var access = await _siteService.ResolveShareSiteAsync(token, siteId, password, viewer, ct);
        if (access.Error != null)
            return MapCommentError(access.Error, access.HttpStatus, access.ErrorCode, access.RetryAfterSeconds);
        return CurrentVersionKey(access.Site);
    }

    private IActionResult CurrentVersionKey(HostedSite? site) => site == null
        ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "网页不存在，请重新打开链接。"))
        : Ok(ApiResponse<object>.Ok(new
        {
            contentVersionKey = HostedSiteCommentRules.VersionKey(HostedSiteService.EffectiveContentVersion(site)),
        }));

    [HttpGet("{siteId}/revisions")]
    public async Task<IActionResult> ListReviewVersions(string siteId)
    {
        var site = await _siteService.GetByIdAsync(siteId, GetUserId(), CancellationToken.None);
        return site == null ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"))
            : await ListReviewVersionsCoreAsync(site, await _siteService.CanEditSiteAsync(site, GetUserId(), CancellationToken.None));
    }

    [HttpGet("{siteId}/revisions/{revisionId}/preview")]
    public async Task<IActionResult> PreviewReviewVersion(string siteId, string revisionId)
    {
        var site = await _siteService.GetByIdAsync(siteId, GetUserId(), CancellationToken.None);
        return site == null ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"))
            : await PreviewReviewVersionCoreAsync(site, revisionId, await _siteService.CanEditSiteAsync(site, GetUserId(), CancellationToken.None));
    }

    [AllowAnonymous]
    [HttpGet("shares/view/{token}/revisions")]
    public async Task<IActionResult> ListSharedReviewVersions(string token, [FromQuery] string? password, [FromQuery] string? siteId = null)
    {
        var viewer = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var access = await _siteService.ResolveShareSiteAsync(token, siteId, password, viewer, CancellationToken.None);
        if (access.Error != null)
            return MapCommentError(access.Error, access.HttpStatus, access.ErrorCode, access.RetryAfterSeconds);
        return access.Site == null ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享内无站点"))
            : await ListReviewVersionsCoreAsync(access.Site, !string.IsNullOrEmpty(viewer) && await _siteService.CanEditSiteAsync(access.Site, viewer, CancellationToken.None));
    }

    [AllowAnonymous]
    [HttpGet("shares/view/{token}/revisions/{revisionId}/preview")]
    public async Task<IActionResult> PreviewSharedReviewVersion(string token, string revisionId, [FromQuery] string? password, [FromQuery] string? siteId = null)
    {
        var viewer = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var access = await _siteService.ResolveShareSiteAsync(token, siteId, password, viewer, CancellationToken.None);
        if (access.Error != null)
            return MapCommentError(access.Error, access.HttpStatus, access.ErrorCode, access.RetryAfterSeconds);
        return access.Site == null ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享内无站点"))
            : await PreviewReviewVersionCoreAsync(access.Site, revisionId, !string.IsNullOrEmpty(viewer) && await _siteService.CanEditSiteAsync(access.Site, viewer, CancellationToken.None));
    }

    [AllowAnonymous]
    [HttpPost("shares/view/{token}/revisions/{revisionId}/access")]
    public async Task<IActionResult> OpenFixedRevisionShare(string token, string revisionId,
        [FromBody] FixedRevisionShareAccessRequest request, [FromServices] HostedSitePreviewAccessService tickets,
        [FromServices] IHostedSiteRevisionService revisions)
    {
        var ct = HttpContext.RequestAborted;
        var viewer = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var access = await _siteService.ResolveFixedRevisionShareAsync(token, revisionId, request.Password, viewer, null, ct);
        if (access.Error != null)
            return MapCommentError(access.Error, access.HttpStatus, access.ErrorCode, access.RetryAfterSeconds);
        if (access.Site == null || access.Share?.FixedRevision is not { } fixedRevision)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享的固定版本不存在"));
        var entry = await revisions.GetFixedShareFileAsync(access, "index.html", ct);
        if (entry == null || !HostedSitePreviewAccessService.HasValidContentHash(entry))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享的固定版本不可读取"));
        var issued = tickets.IssueFixedShare(access.Site.Id, fixedRevision, viewer, token,
            HostedSiteService.FixedRevisionAccessProof(access.Share), access.Share.ExpiresAt);
        if (issued.ExpiresAt <= DateTime.UtcNow)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接已失效"));
        Response.Headers.CacheControl = "private, no-store, max-age=0";
        Response.Headers["Referrer-Policy"] = "no-referrer";
        return Ok(ApiResponse<object>.Ok(new {
            revisionId, previewUrl = $"{Request.PathBase}/{HostedSitePreviewFilesController.RoutePrefix}/shared/{Uri.EscapeDataString(issued.Ticket)}/index.html",
            access.Share.Title, access.Share.CreatedAt, expiresAt = issued.ExpiresAt,
        }));
    }

    private async Task<IActionResult> ListReviewVersionsCoreAsync(HostedSite site, bool canViewHistory)
    {
        // Reads never create or backfill snapshots; replacement paths capture the current publication.
        var published = Builders<HostedSiteRevision>.Filter.Eq(r => r.SiteId, site.Id)
            & Builders<HostedSiteRevision>.Filter.Eq(r => r.Status, HostedSiteRevisionStatuses.Published)
            & Builders<HostedSiteRevision>.Filter.Ne(r => r.PublishedContentVersion, null);
        var filter = canViewHistory ? published : published & Builders<HostedSiteRevision>.Filter.Eq(
            r => r.PublishedContentVersion, HostedSiteService.EffectiveContentVersion(site));
        var total = await _db.HostedSiteRevisions.CountDocumentsAsync(published, cancellationToken: CancellationToken.None);
        var items = await _db.HostedSiteRevisions.Find(filter)
            .Project<HostedSiteRevision>(Builders<HostedSiteRevision>.Projection.Exclude(r => r.Html).Exclude(r => r.VerifiedFiles).Exclude(r => r.PublishedAssetKeys).Exclude(r => r.TextChange))
            .SortByDescending(r => r.PublishedContentVersion).ThenByDescending(r => r.Id).Limit(100)
            .ToListAsync(CancellationToken.None);
        // A baseline records who archived the publication, which can differ from its author.
        var authorIds = canViewHistory ? items.Where(item => item.Source != HostedSiteRevisionSources.Baseline)
            .Select(item => item.CreatedByUserId).Where(id => !string.IsNullOrWhiteSpace(id)).Distinct().ToArray() : [];
        var authors = authorIds.Length == 0 ? [] : await _db.Users.Find(user => authorIds.Contains(user.UserId))
            .Project(user => new { user.UserId, user.DisplayName, user.Username })
            .ToListAsync(CancellationToken.None);
        var authorNames = authors.ToDictionary(user => user.UserId,
            user => string.IsNullOrWhiteSpace(user.DisplayName) ? user.Username : user.DisplayName);
        var result = items.Select((item, index) => ReviewVersionDto(item, site, total - index) with
        {
            HistoryRestricted = !canViewHistory,
            AuthorName = item.Source == HostedSiteRevisionSources.Baseline || string.IsNullOrWhiteSpace(item.CreatedByUserId)
                ? null : authorNames.GetValueOrDefault(item.CreatedByUserId),
            RestoredFromRevisionId = canViewHistory ? item.RollbackTargetRevisionId : null,
        }).ToList();
        if (!items.Any(item => item.PublishedContentVersion == HostedSiteService.EffectiveContentVersion(site)))
        {
            // The live publication has no immutable revision ID until it is captured before replacement.
            var version = HostedSiteService.EffectiveContentVersion(site);
            result.Insert(0, new ReviewVersionSummary("", site.Id, "V" + (total + 1), HostedSiteCommentRules.VersionKey(version),
                version, true, !string.IsNullOrWhiteSpace(site.SiteUrl), site.EntryFile,
                HostedSiteContentShapeRules.Resolve(site), site.SiteUrl, !canViewHistory));
        }
        return Ok(ApiResponse<object>.Ok(result));
    }

    private async Task<IActionResult> PreviewReviewVersionCoreAsync(HostedSite site, string revisionId, bool canViewHistory)
    {
        var item = await _db.HostedSiteRevisions.Find(r => r.Id == revisionId && r.SiteId == site.Id
            && r.Status == HostedSiteRevisionStatuses.Published && r.PublishedContentVersion != null
            && (canViewHistory || r.PublishedContentVersion == HostedSiteService.EffectiveContentVersion(site)))
            .FirstOrDefaultAsync(CancellationToken.None);
        if (item == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本不存在或尚未发布"));
        var number = await _db.HostedSiteRevisions.CountDocumentsAsync(r => r.SiteId == site.Id
            && r.Status == HostedSiteRevisionStatuses.Published && r.PublishedContentVersion != null
            && r.PublishedContentVersion <= item.PublishedContentVersion,
            cancellationToken: CancellationToken.None);
        var dto = ReviewVersionDto(item, site, number);
        if (!dto.CanPreview)
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.HOSTED_SITE_HISTORY_UNAVAILABLE, "这份旧版本未保留完整资源，无法可靠预览"));
        var html = string.IsNullOrWhiteSpace(item.Html) || HostedSiteService.HasDeclarativeOnlyPolicy(item.Html)
            ? item.Html : HostedSiteAnnotationRuntime.Inject(item.Html);
        return Ok(ApiResponse<object>.Ok(new { revision = dto, html, siteUrl = dto.SiteUrl }));
    }

    private ReviewVersionSummary ReviewVersionDto(HostedSiteRevision item, HostedSite site, long number)
    {
        var key = item.PublishedEntryCosKey;
        var current = item.PublishedContentVersion == HostedSiteService.EffectiveContentVersion(site);
        var usesLivePublication = current && !string.IsNullOrWhiteSpace(site.SiteUrl);
        var siteUrl = usesLivePublication ? site.SiteUrl
            : !string.IsNullOrWhiteSpace(key) && _reviewStorage != null
            ? HostedSiteService.AppendBridgeVersion(HostedSiteService.AppendVersion(_reviewStorage.BuildUrlForKey(key), item.PublishedContentVersion!.Value), site.SlideNavCompatVersion)
            : current ? site.SiteUrl : null;
        var entryFile = usesLivePublication ? site.EntryFile : item.PublishedEntryFile ?? "index.html";
        var contentShape = usesLivePublication ? HostedSiteContentShapeRules.Resolve(site)
            : item.CapturedContentShape ?? HostedSiteContentShapes.MultiFile;
        return new ReviewVersionSummary(item.Id, site.Id, "V" + number,
            HostedSiteCommentRules.VersionKey(item.PublishedContentVersion!.Value), item.PublishedAt, current,
            !string.IsNullOrWhiteSpace(siteUrl) || item.CapturedContentShape == HostedSiteContentShapes.SelfContainedHtml,
            entryFile, contentShape, siteUrl);
    }

    private sealed record ReviewVersionSummary(string Id, string SiteId, string VersionLabel, string ContentVersionKey,
        DateTime? PublishedAt, bool IsCurrent, bool CanPreview, string EntryFile, string ContentShape, string? SiteUrl,
        bool HistoryRestricted = false, string? AuthorName = null, string? RestoredFromRevisionId = null);
}

public sealed record FixedRevisionShareAccessRequest(string? Password);
