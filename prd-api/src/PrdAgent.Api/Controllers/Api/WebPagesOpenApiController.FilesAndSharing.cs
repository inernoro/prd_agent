using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Authorization;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

public partial class WebPagesOpenApiController
{
    // 仓库内 Nginx 请求上限为 30 MiB；预留 1 MiB 给 multipart 边界和元数据。
    // 解包后的资源限制仍由 HostedSiteUploadLimits 约束，不能当作直传容量发布给客户端。
    internal const long MaxDirectUploadFileBytes = 29L * 1024 * 1024;
    private const long MaxUploadRequestSize = MaxDirectUploadFileBytes + 1024 * 1024;

    /// <summary>MCP 取得受限上传凭证；原文件由客户端直接 multipart 上传，不经过模型转写。</summary>
    [HttpGet("upload-info")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> GetUploadInfo([FromQuery] string? siteId = null)
    {
        if (siteId != null)
        {
            var site = await _sites.GetByIdAsync(siteId, GetBoundUserId(), CancellationToken.None);
            if (site == null || !await _sites.CanEditSiteAsync(site, GetBoundUserId(), CancellationToken.None))
                return MissingSite();
            if (User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
                && await IsSiteExternallyAccessibleAsync(site, CancellationToken.None))
            {
                return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "当前客户端已开启防破坏保护（禁删除），已拦截覆盖公开或对外分享站点内容的操作。如需放行，请在智能体接入台调整该客户端权限。"));
            }
        }
        var apiKey = PrdAgent.Api.Authentication.ApiKeyCredentialHeaders.Read(Request) ?? string.Empty;
        if (!apiKey.StartsWith("sk-ak-", StringComparison.Ordinal))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_CREDENTIALS, "请通过已连接的 MAP 智能体密钥获取上传凭证"));
        var protection = HttpContext.RequestServices.GetService<IDataProtectionProvider>();
        if (protection == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "上传凭证服务暂不可用，请稍后重试"));
        var (token, expiresAt) = McpHostedSiteUploadTicket.Issue(protection, apiKey, siteId);
        Response.Headers.CacheControl = "no-store";
        return Ok(ApiResponse<object>.Ok(new
        {
            uploadUrl = Request.ResolveAbsoluteUrl(siteId == null
                ? "/api/open/web-pages/upload" : $"/api/open/web-pages/pages/{Uri.EscapeDataString(siteId)}/reupload"),
            method = "POST",
            contentType = "multipart/form-data",
            fileField = "file",
            uploadToken = token,
            expiresAt,
            authorization = "Authorization: Bearer <uploadToken>",
            maxPackageBytes = MaxDirectUploadFileBytes,
            maxSingleFileBytes = MaxDirectUploadFileBytes,
            maxExpandedPackageBytes = HostedSiteUploadLimits.MaxPackageBytes,
            maxExtractedFileBytes = HostedSiteUploadLimits.MaxSingleFileBytes,
            supportedExtensions = new[] { ".html", ".htm", ".zip", ".md", ".markdown", ".pdf", ".mp4", ".m4v", ".webm", ".mov", ".ogg", ".ogv" }
                .Concat(WebPagesController.ImageExtensions).OrderBy(x => x, StringComparer.Ordinal).ToList(),
            fields = siteId == null ? new[] { "file", "title", "description", "folder", "tags", "uploadId", "clientRequestId" }
                : new[] { "file", "uploadId", "clientRequestId" },
            instruction = "将原始文件作为 file 字段上传，直传文件最多 29 MiB；更大的文件请使用网页托管的分片上传。不要把 ZIP 重写成单页，不要把文件转为 base64。凭证仅用于本次指定上传路径，十分钟内有效；原密钥撤销或权限变化后立即失效。上传成功后读回 siteId 和文件清单核验。",
        }));
    }

    [HttpPost("upload")]
    [RequireScope(ScopeWrite)]
    [RequestSizeLimit(MaxUploadRequestSize)]
    [RequestFormLimits(MultipartBodyLengthLimit = MaxDirectUploadFileBytes)]
    public Task<IActionResult> UploadFile(IFormFile file, [FromForm] string? title,
        [FromForm] string? description, [FromForm] string? folder, [FromForm] string? tags,
        [FromForm] string? uploadId, [FromForm] string? clientRequestId)
        => StoreUploadedFileAsync(file, null, title, description, folder, tags, uploadId, clientRequestId);

    [HttpPost("pages/{siteId}/reupload")]
    [RequireScope(ScopeWrite)]
    [RequestSizeLimit(MaxUploadRequestSize)]
    [RequestFormLimits(MultipartBodyLengthLimit = MaxDirectUploadFileBytes)]
    public Task<IActionResult> ReuploadFile(string siteId, IFormFile file,
        [FromForm] string? uploadId, [FromForm] string? clientRequestId)
        => StoreUploadedFileAsync(file, siteId, null, null, null, null, uploadId, clientRequestId);

    private async Task<IActionResult> StoreUploadedFileAsync(IFormFile? file, string? siteId,
        string? title, string? description, string? folder, string? tags, string? uploadId, string? clientRequestId)
    {
        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在 file 字段上传原始文件"));
        var extension = Path.GetExtension(file.FileName).ToLowerInvariant();
        var error = ValidateUploadedFile(file.Length, extension);
        var metadata = new PublishPageRequest { Title = title, Description = description, Folder = folder,
            Tags = tags?.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList() };
        error ??= ValidateMetadata(metadata);
        if (error != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
        var userId = GetBoundUserId();
        var sourceRef = BuildSourceRef(clientRequestId);
        if (siteId != null)
        {
            var target = await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
            if (target == null || !await _sites.CanEditSiteAsync(target, userId, CancellationToken.None)) return MissingSite();
            if (User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
                && await IsSiteExternallyAccessibleAsync(target, CancellationToken.None))
            {
                return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "当前客户端已开启防破坏保护（禁删除），已拦截覆盖公开或对外分享站点内容的操作。如需放行，请在智能体接入台调整该客户端权限。"));
            }
            if (sourceRef != null && target.LastReuploadRef == sourceRef)
                return Ok(ApiResponse<object>.Ok(SiteDto(target, deduplicated: true)));
        }
        var progressId = ScopedUploadId(uploadId);
        try
        {
            if (siteId == null && sourceRef != null)
            {
                var previous = await _db.HostedSites.Find(s => s.OwnerUserId == userId && s.SourceRef == sourceRef)
                    .FirstOrDefaultAsync(CancellationToken.None);
                if (previous != null) return Ok(ApiResponse<object>.Ok(SiteDto(previous, deduplicated: true)));
            }
            HostedSite site;
            if (extension == ".zip")
            {
                using var input = file.OpenReadStream();
                site = siteId == null
                    ? await _sites.CreateFromZipAsync(userId, input, title, description, folder, metadata.Tags,
                        ct: CancellationToken.None, uploadId: progressId, sourceRef: sourceRef)
                    : await _sites.ReuploadAsync(siteId, userId, input, file.FileName,
                        ct: CancellationToken.None, uploadId: progressId, reuploadRef: sourceRef);
            }
            else
            {
                using var input = file.OpenReadStream();
                using var bytes = new MemoryStream();
                await input.CopyToAsync(bytes, CancellationToken.None);
                var content = bytes.ToArray();
                var uploadName = file.FileName;
                var wrappedType = WebPagesController.WrappedUploadType(extension);
                if (wrappedType != null)
                {
                    content = WebPagesController.BuildWrapperZip(file.FileName, content, extension, title);
                    uploadName = Path.ChangeExtension(file.FileName, ".zip");
                }
                site = siteId != null
                    ? await _sites.ReuploadAsync(siteId, userId, content, uploadName, wrappedType,
                        ct: CancellationToken.None, uploadId: progressId, reuploadRef: sourceRef)
                    : wrappedType != null
                        ? await _sites.CreateFromZipAsync(userId, content,
                            string.IsNullOrWhiteSpace(title) ? Path.GetFileNameWithoutExtension(file.FileName) : title,
                            description, folder, metadata.Tags, wrappedType,
                            ct: CancellationToken.None, uploadId: progressId, sourceRef: sourceRef)
                        : sourceRef != null
                            ? await _sites.CreateFromHtmlIdempotentAsync(userId, content, file.FileName, title,
                                description, folder, metadata.Tags, "api", sourceRef, CancellationToken.None)
                            : await _sites.CreateFromHtmlAsync(userId, content, file.FileName, title,
                                description, folder, metadata.Tags, CancellationToken.None);
            }
            return Ok(ApiResponse<object>.Ok(SiteDto(site)));
        }
        catch (KeyNotFoundException) { return MissingSite(); }
        catch (UnauthorizedAccessException) { return MissingSite(); }
        catch (InvalidOperationException ex)
        { return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message)); }
        finally { if (_uploadProgress != null) await _uploadProgress.CompleteAsync(progressId, CancellationToken.None); }
    }

    internal static string? ValidateUploadedFile(long bytes, string extension)
    {
        if (bytes <= 0) return "文件不能为空";
        if (extension is not ".zip" and not ".html" and not ".htm" && !WebPagesController.IsWrappedUploadExtension(extension))
            return "请上传 HTML、ZIP、图片、PDF、Markdown 或支持的视频文件";
        if (bytes > MaxDirectUploadFileBytes)
            return "直传文件不能超过 29 MiB，请使用网页托管的分片上传";
        return WebPagesController.ValidateUploadSize(bytes, extension);
    }

    private string? ScopedUploadId(string? id)
        => string.IsNullOrWhiteSpace(id) ? null : "mcp-upload:" + Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes(GetBoundUserId() + ":" + id))).ToLowerInvariant();

    [HttpGet("upload-progress/{uploadId}")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetUploadProgress(string uploadId)
        => Ok(ApiResponse<object>.Ok(new { progress = _uploadProgress == null ? null
            : await _uploadProgress.GetAsync(ScopedUploadId(uploadId)!, CancellationToken.None) }));

    [HttpGet("pages/{siteId}")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetPage(string siteId, [FromQuery] int offset = 0, [FromQuery] int limit = 200)
    {
        if (offset < 0 || limit is < 1 or > 1000)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "offset 不能为负数，limit 必须在 1-1000 之间"));
        var site = await _sites.GetByIdAsync(siteId, GetBoundUserId(), CancellationToken.None);
        return site == null ? MissingSite() : Ok(ApiResponse<object>.Ok(SiteDto(site, offset: offset, limit: limit)));
    }

    [HttpGet("pages/{siteId}/content")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetPageContent(string siteId)
    {
        try
        {
            // 源码读取复用编辑入口的权限与 2MB 上限；不新建无界对象下载通道。
            var entry = await _sites.GetEditableEntryHtmlAsync(siteId, GetBoundUserId(), CancellationToken.None);
            return Ok(ApiResponse<object>.Ok(new { siteId, html = entry.Html, contentVersion = entry.ContentVersion }));
        }
        catch (KeyNotFoundException) { return MissingSite(); }
        catch (InvalidOperationException ex) { return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message)); }
    }

    [HttpPatch("pages/{siteId}")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> UpdatePage(string siteId, [FromBody] PublishPageRequest request)
    {
        var error = ValidateMetadata(request);
        if (error != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
        var target = await _sites.GetByIdAsync(siteId, GetBoundUserId(), CancellationToken.None);
        if (target == null || !await _sites.CanEditSiteAsync(target, GetBoundUserId(), CancellationToken.None)) return MissingSite();
        if (User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
            && await IsSiteExternallyAccessibleAsync(target, CancellationToken.None))
        {
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                ErrorCodes.PERMISSION_DENIED,
                "当前客户端已开启防破坏保护（禁删除），已拦截修改公开或对外分享站点资料的操作。如需放行，请在智能体接入台调整该客户端权限。"));
        }
        var site = await _sites.UpdateAsync(siteId, GetBoundUserId(), request.Title, request.Description,
            request.Tags, request.Folder, null, CancellationToken.None);
        return site == null ? MissingSite() : Ok(ApiResponse<object>.Ok(SiteDto(site)));
    }

    [HttpGet("pages/{siteId}/settings")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetPageSettings(string siteId, CancellationToken ct)
    {
        var userId = GetBoundUserId();
        var site = await _sites.GetByIdAsync(siteId, userId, ct);
        if (site == null || !await _sites.CanEditSiteAsync(site, userId, ct)) return MissingSite();
        var externalAccess = await IsSiteExternallyAccessibleAsync(site, ct);
        var isReadOnly = User.HasClaim(Authentication.ApiKeyAuthenticationHandler.ReadOnlyClaim, "1");
        var blockDestructive = User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1");
        var canWrite = !isReadOnly && User.FindAll("scope").Any(claim => string.Equals(claim.Value, ScopeWrite, StringComparison.OrdinalIgnoreCase));
        return Ok(ApiResponse<object>.Ok(new
        {
            siteId, title = site.Title, visibility = site.Visibility, site.CommentsEnabled, externalAccess,
            canWrite, canPublish = canWrite, canSetVisibility = canWrite && !blockDestructive && _sites.CanSetVisibility(site, userId),
            canUpdateContent = canWrite && !(blockDestructive && externalAccess),
            requiresExposureConfirmation = false,
            clientSettingsUrl = Request.ResolveAbsoluteUrl("/mcp-console"),
        }));
    }

    [HttpGet("organization")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetPageOrganization([FromQuery] int limit = 50, CancellationToken ct = default)
    {
        var userId = GetBoundUserId();
        var folders = await _sites.ListFoldersAsync(userId, ct);
        if (_webFolders != null)
        {
            var configuredFolders = await _webFolders.ListAsync(userId, ct);
            folders = configuredFolders.Select(folder => folder.Name).Concat(folders)
                .DistinctBy(WebFolderName.Canonicalize).ToList();
        }
        var tags = await _sites.ListTagsAsync(userId, ct);
        limit = Math.Clamp(limit, 1, 100);
        return Ok(ApiResponse<object>.Ok(new
        {
            folders = folders.Take(limit).ToList(), tags = tags.Take(limit).ToList(),
            folderCount = folders.Count, tagCount = tags.Count,
        }));
    }

    public sealed class PageCommentsRequest
    {
        public bool? Enabled { get; set; }
    }

    [HttpPatch("pages/{siteId}/comments-enabled")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> SetPageCommentsEnabled(string siteId, [FromBody] PageCommentsRequest request, CancellationToken ct)
    {
        if (request.Enabled is not bool enabled)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请指定 enabled=true 或 false"));
        var userId = GetBoundUserId();
        var blockDestructive = User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1");
        if (enabled || blockDestructive)
        {
            var site = await _sites.GetByIdAsync(siteId, userId, ct);
            if (site == null || !await _sites.CanEditSiteAsync(site, userId, ct)) return MissingSite();
            if (blockDestructive && await IsSiteExternallyAccessibleAsync(site, ct))
            {
                return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "当前客户端已开启防破坏保护（禁删除），已拦截修改公开或对外分享站点评论开关的操作。如需放行，请在智能体接入台调整该客户端权限。"));
            }
        }
        var updated = await _sites.SetCommentsEnabledAsync(siteId, userId, enabled, ct);
        return updated == null ? MissingSite() : Ok(ApiResponse<object>.Ok(new { siteId, updated.CommentsEnabled }));
    }

    public class VisibilityRequest
    {
        public string? Visibility { get; set; }
        public string? ConfirmedPrivateSourceFingerprint { get; set; }
    }

    [HttpPatch("pages/{siteId}/visibility")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> SetPageVisibility(string siteId, [FromBody] VisibilityRequest request)
    {
        var visibility = request.Visibility?.Trim().ToLowerInvariant();
        if (visibility is not "private" and not "public")
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "visibility 只能是 private 或 public"));
        var fingerprintError = ValidatePrivateSourceFingerprint(request.ConfirmedPrivateSourceFingerprint);
        if (fingerprintError != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, fingerprintError));
        var userId = GetBoundUserId();
        var site = await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
        if (site == null || !_sites.CanSetVisibility(site, userId)) return MissingSite();
        if (visibility == "public" && site.Visibility != "public")
        {
            var refusal = await EnforcePrivateSourcesAsync([site], HostedSitePrivateSourceActions.SitePublic,
                request.ConfirmedPrivateSourceFingerprint);
            if (refusal != null) return refusal;
        }
        var updated = await _sites.SetVisibilityAsync(siteId, userId, visibility, CancellationToken.None);
        return updated == null ? MissingSite() : Ok(ApiResponse<object>.Ok(SiteDto(updated)));
    }

    [HttpGet("pages/{siteId}/private-sources")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> InspectPagePrivateSources(string siteId)
    {
        var userId = GetBoundUserId();
        if (!await _sites.CanCreateShareAsync([siteId], userId, CancellationToken.None)) return MissingSite();
        var site = await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
        if (site == null) return MissingSite();
        if (_privateSources == null) return PrivateSourceServiceUnavailable();
        var report = await _privateSources.InspectSitesAsync([site], CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(HostedSitePrivateSourceResponses.ToDto(report, report.HasPrivateSources)));
    }

    [HttpGet("shares")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> ListPageShares([FromQuery] string? siteId = null)
    {
        var items = await _sites.ListSharesAsync(GetBoundUserId(), CancellationToken.None, includeRevoked: true, siteId: siteId);
        return Ok(ApiResponse<object>.Ok(new { items = items.Select(ShareDto).ToList() }));
    }

    public sealed class ShareSettingsRequest : VisibilityRequest
    {
        public int? ExpiresInDays { get; set; }
    }

    [HttpPatch("shares/{shareId}")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> UpdatePageShare(string shareId, [FromBody] ShareSettingsRequest request)
    {
        var error = ValidateShareSettings(request.Visibility, request.ExpiresInDays)
            ?? ValidatePrivateSourceFingerprint(request.ConfirmedPrivateSourceFingerprint);
        if (error != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
        var userId = GetBoundUserId();
        var share = await _db.WebPageShareLinks.Find(s => s.Id == shareId && s.CreatedBy == userId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (share == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享不存在或无权操作"));
        var visibility = NormalizeShareVisibility(request.Visibility);
        var external = IsExternallyAccessibleShare(share, visibility);
        if (User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1"))
        {
            if (visibility != null && !string.Equals(visibility, share.Visibility, StringComparison.OrdinalIgnoreCase))
            {
                return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "当前客户端已开启防破坏保护（禁删除），已拦截修改分享公开可见性操作。如需放行，请在智能体接入台调整该客户端权限。"));
            }
            if (external && request.ExpiresInDays != null)
            {
                return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "当前客户端已开启防破坏保护（禁删除），已拦截延长或取消对外分享有效期的操作。如需放行，请在智能体接入台调整该客户端权限。"));
            }
        }
        // 放宽范围或延续对外暴露时，均重新核查当前线上内容引用的私有资料。
        if (!share.IsRevoked && external
            && (visibility != null && visibility != share.Visibility || request.ExpiresInDays != null))
        {
            var refusal = await EnforceSharePrivateSourcesAsync(share, request.ConfirmedPrivateSourceFingerprint);
            if (refusal != null) return refusal;
        }
        var result = await _sites.UpdateShareSettingsAsync(shareId, userId, visibility, request.ExpiresInDays, CancellationToken.None);
        return result.Ok ? Ok(ApiResponse<object>.Ok(new { shareId, visibility = result.Visibility, expiresAt = result.ExpiresAt,
            shareUrl = Request.ResolveAbsoluteUrl($"/s/wp/{share.Token}") }))
            : BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, result.Error ?? "分享修改失败，请刷新后重试"));
    }

    public sealed class RenewPageShareRequest
    {
        public int ExtendDays { get; set; }
        public string? ConfirmedPrivateSourceFingerprint { get; set; }
    }

    [HttpPost("shares/{shareId}/renew")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> RenewPageShare(string shareId, [FromBody] RenewPageShareRequest request)
    {
        if (request.ExtendDays is < 1 or > 365)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "extendDays 必须在 1 到 365 天之间；设永久请修改分享设置"));
        var fingerprintError = ValidatePrivateSourceFingerprint(request.ConfirmedPrivateSourceFingerprint);
        if (fingerprintError != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, fingerprintError));
        var userId = GetBoundUserId();
        var share = await _db.WebPageShareLinks.Find(s => s.Id == shareId && s.CreatedBy == userId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (share == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享不存在或无权操作"));
        if (User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
            && IsExternallyAccessibleShare(share))
        {
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                ErrorCodes.PERMISSION_DENIED,
                "当前客户端已开启防破坏保护（禁删除），已拦截延长对外分享有效期的操作。如需放行，请在智能体接入台调整该客户端权限。"));
        }
        if (!share.IsRevoked && IsExternallyAccessibleShare(share))
        {
            var refusal = await EnforceSharePrivateSourcesAsync(share, request.ConfirmedPrivateSourceFingerprint);
            if (refusal != null) return refusal;
        }
        var result = await _sites.RenewShareAsync(shareId, userId, request.ExtendDays, CancellationToken.None);
        return result.Ok ? Ok(ApiResponse<object>.Ok(new { shareId, expiresAt = result.NewExpiresAt }))
            : BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, result.Error ?? "续期失败，请刷新后重试"));
    }

    public sealed class RevokeShareRequest { public string? Reason { get; set; } }

    [HttpPost("shares/{shareId}/revoke")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> RevokePageShare(string shareId, [FromBody] RevokeShareRequest? request)
    {
        var error = McpInputBounds.Text(request?.Reason, McpInputBounds.DescriptionBytes, "reason");
        if (error != null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
        var revoked = await _sites.RevokeShareAsync(shareId, GetBoundUserId(), request?.Reason, CancellationToken.None);
        return revoked ? Ok(ApiResponse<object>.Ok(new { shareId, revoked = true }))
            : NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或无权操作"));
    }

    [HttpDelete("pages/{siteId}")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> DeletePage(string siteId, CancellationToken ct)
    {
        try
        {
            var deleted = await _sites.DeleteAsync(siteId, GetBoundUserId(), ct);
            return deleted
                ? Ok(ApiResponse<object>.Ok(new { deleted = true, cleanupPending = false }))
                : MissingSite();
        }
        catch (HostedSiteDeletionPendingException ex)
        {
            return StatusCode(StatusCodes.Status202Accepted, ApiResponse<object>.Ok(new
            {
                deleted = false,
                cleanupPending = true,
                retryAutomatic = true,
                attemptCount = ex.AttemptCount,
            }));
        }
    }

    internal static string? NormalizeShareVisibility(string? visibility) => visibility?.Trim().ToLowerInvariant();
    internal static bool IsExternalVisibility(string? visibility) => visibility is "public" or "logged-in";
    internal static string? ValidateShareSettings(string? visibility, int? days)
    {
        var normalized = NormalizeShareVisibility(visibility);
        if (normalized != null && normalized is not "owner-only" and not "logged-in" and not "public")
            return "visibility 只能是 owner-only、logged-in 或 public";
        if (days is < 0 or > 365) return "expiresInDays 必须在 0（永久）到 365 天之间";
        return null;
    }

    private async Task<IActionResult?> EnforceSharePrivateSourcesAsync(WebPageShareLink share, string? fingerprint)
    {
        var sites = new List<HostedSite>();
        foreach (var id in share.TargetSiteIds())
        {
            var site = await _sites.GetByIdAsync(id, GetBoundUserId(), CancellationToken.None);
            if (site == null) return MissingSite();
            sites.Add(site);
        }
        return await EnforcePrivateSourcesAsync(sites, HostedSitePrivateSourceActions.ShareWiden, fingerprint);
    }

    internal static string? ValidatePrivateSourceFingerprint(string? fingerprint)
        => fingerprint == null || System.Text.RegularExpressions.Regex.IsMatch(fingerprint, @"\Apsc1:[a-f0-9]{64}\z")
            ? null : "私有资料确认指纹格式无效，请重新核查当前资料后再确认";

    private async Task<IActionResult?> EnforcePrivateSourcesAsync(IReadOnlyList<HostedSite> sites, string action, string? fingerprint)
    {
        if (_privateSources == null) return PrivateSourceServiceUnavailable();
        var decision = await _privateSources.EnforceForSitesAsync(sites, action, GetBoundUserId(), fingerprint, CancellationToken.None);
        if (decision.Allowed) return null;
        var response = ApiResponse<object>.Fail(decision.ErrorCode, decision.Message);
        response.Data = HostedSitePrivateSourceResponses.ToDto(decision.Report, requiresConfirmation: true);
        return Conflict(response);
    }

    private IActionResult PrivateSourceServiceUnavailable() => StatusCode(503,
        ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "私有资料核查暂不可用，请稍后重试公开或分享"));
    private IActionResult MissingSite() => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "网页不存在或无权操作"));

    private object ShareDto(WebPageShareLink share) => new
    {
        shareId = share.Id, siteIds = share.TargetSiteIds(), title = share.Title,
        visibility = share.Visibility, expiresAt = share.ExpiresAt, revoked = share.IsRevoked,
        shareUrl = Request.ResolveAbsoluteUrl($"/s/wp/{share.Token}"),
    };

    private object SiteDto(HostedSite site, bool deduplicated = false, int offset = 0, int limit = 200) => new
    {
        siteId = site.Id, title = site.Title, description = site.Description,
        url = Request.ResolveAbsoluteUrl(site.SiteUrl), visibility = site.Visibility,
        managementUrl = BuildSiteManagementUrl(site.Id),
        folder = site.Folder, tags = site.Tags, entryFile = site.EntryFile, contentVersion = site.ContentVersion,
        commentsEnabled = site.CommentsEnabled,
        wrappedAssetType = site.WrappedAssetType, fileCount = site.Files.Count, totalSize = site.TotalSize, deduplicated,
        filesOffset = offset, filesHasMore = offset + limit < site.Files.Count,
        files = site.Files.Skip(offset).Take(limit).Select(f => new { path = f.Path, size = f.Size, mimeType = f.MimeType,
            url = f.Url == null ? null : Request.ResolveAbsoluteUrl(f.Url) }).ToList(),
    };
}
