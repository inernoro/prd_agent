using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Authorization;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api;

public partial class WebPagesOpenApiController
{
    private IHostedSiteOptimizationService ChunkUploads =>
        HttpContext.RequestServices.GetRequiredService<IHostedSiteOptimizationService>();

    private string ChunkProvider =>
        HttpContext.RequestServices.GetRequiredService<IAssetStorageRuntimeInfo>().ProviderName;

    internal static bool CanStoreChunks(string provider, bool cds, bool development) =>
        cds ? provider == AssetStorageProviderResolver.CloudflareR2
            : provider == AssetStorageProviderResolver.TencentCos
              || (development && provider == AssetStorageProviderResolver.Local);

    private async Task<(HostedSite? Site, IActionResult? Denied)> CheckUploadTargetAsync(string? siteId)
    {
        if (siteId == null) return (null, null);
        var ct = HttpContext.RequestAborted;
        var site = await _sites.GetByIdAsync(siteId, GetBoundUserId(), ct);
        if (site == null || !await _sites.CanEditSiteAsync(site, GetBoundUserId(), ct))
            return (null, MissingSite());
        if (User.HasClaim(ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
            && await IsSiteExternallyAccessibleAsync(site, ct))
            return (null, StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                "当前客户端已开启防破坏保护（禁删除），已拦截覆盖公开或对外分享站点内容的操作。如需放行，请在智能体接入台调整该客户端权限。")));
        return (site, null);
    }

    public sealed class StartUploadRequest
    {
        public string? SiteId { get; init; }
        public string FileName { get; init; } = "";
        public long FileSize { get; init; }
        public string Sha256 { get; init; } = "";
        public string ClientRequestId { get; init; } = "";
        public string? Title { get; init; }
        public string? Description { get; init; }
        public string? Folder { get; init; }
        public List<string>? Tags { get; init; }
    }

    private IActionResult InvalidUpload(string message) =>
        BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, message));

    private IActionResult MissingUpload() =>
        NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传任务不存在、已过期或无权操作，请核对原客户端和上传标识"));

    private async Task<HostedSiteOptimizationSession?> FindUploadAsync(string uploadId)
    {
        if (!Guid.TryParseExact(uploadId, "N", out _)) return null;
        var userId = GetBoundUserId();
        var keyId = McpIdempotency.KeyIdOf(User);
        var deployment = DeploymentScope.Current;
        var provider = ChunkProvider;
        return await _db.HostedSiteOptimizationSessions
            .Find(s => s.Id == uploadId && s.OwnerUserId == userId && s.Mcp != null && s.Mcp.KeyId == keyId
                && s.Mcp.DeploymentSlug == deployment && s.Mcp.Provider == provider)
            .FirstOrDefaultAsync(HttpContext.RequestAborted);
    }

    [HttpPost("chunk-uploads")]
    [RequireScope(ScopeWrite)]
    [RequestSizeLimit(128 * 1024)]
    public async Task<IActionResult> StartChunkUpload([FromBody] StartUploadRequest request)
    {
        var userId = GetBoundUserId();
        var keyId = McpIdempotency.KeyIdOf(User);
        var provider = ChunkProvider;
        if (!CanStoreChunks(provider, DeploymentScope.Current != null,
                HttpContext.RequestServices.GetRequiredService<IWebHostEnvironment>().IsDevelopment()))
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR,
                "当前环境的存储配置不匹配，未开始上传。请联系管理员核对网页托管存储"));
        var uploadId = McpIdempotency.Fingerprint(DeploymentScope.ScopeIdempotencyKey($"hosted-upload:{provider}:{userId}"),
            McpIdempotency.ScopedByKey(User, request.ClientRequestId));
        if (uploadId == null || keyId == "unknown") return InvalidUpload("请使用 MAP 智能体密钥并提供 clientRequestId");
        if (string.IsNullOrWhiteSpace(request.FileName) || request.FileName.Length > 255
            || request.FileName.IndexOfAny(['/', '\\', '\0']) >= 0)
            return InvalidUpload("请传入不含路径的原文件名");
        if (request.Sha256 is not { Length: 64 } || !request.Sha256.All(Uri.IsHexDigit))
            return InvalidUpload("请提供原文件的 SHA-256 摘要（64 位十六进制）");
        if (request.SiteId != null && (string.IsNullOrWhiteSpace(request.SiteId)
            || request.Title != null || request.Description != null || request.Folder != null || request.Tags != null))
            return InvalidUpload("原址换版请指定有效的 siteId，标题、描述、文件夹和标签由原站保留");
        var error = ValidateMetadata(new PublishPageRequest { Title = request.Title, Description = request.Description,
            Folder = request.Folder, Tags = request.Tags });
        if (error != null) return InvalidUpload(error);

        var (target, denied) = await CheckUploadTargetAsync(request.SiteId);
        if (denied != null) return denied;
        var ct = HttpContext.RequestAborted;
        var session = await FindUploadAsync(uploadId);
        var reused = session != null;
        if (session == null)
        {
            // 会话按时清理，站点保存标识仍能识别上一次已成功但客户端丢失响应的请求。
            var previous = target != null
                ? (target.LastReuploadRef == uploadId ? target : null)
                : await _db.HostedSites.Find(s => s.OwnerUserId == userId && s.SourceRef == uploadId)
                    .FirstOrDefaultAsync(ct);
            if (previous != null)
                return Ok(ApiResponse<object>.Ok(new { uploadId, status = "saved", siteId = previous.Id, deduplicated = true }));
            try
            {
                session = await ChunkUploads.CreateUploadAsync(userId, new CreateHostedSiteOptimizationUploadRequest
                {
                    FileName = request.FileName, FileSize = request.FileSize, TargetSiteId = target?.Id,
                    Title = request.Title, Description = request.Description, Folder = request.Folder,
                    Tags = request.Tags ?? [],
                    Mcp = new HostedSiteMcpUpload(uploadId, keyId, request.Sha256.ToLowerInvariant(),
                        target == null ? null : HostedSiteService.EffectiveContentVersion(target),
                        provider, DeploymentScope.Current, DeploymentScope.CurrentDurable)
                }, ct);
            }
            catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
            {
                session = await FindUploadAsync(uploadId);
                if (session == null) return MissingUpload();
                reused = true;
            }
            catch (KeyNotFoundException) { return MissingSite(); }
            catch (InvalidOperationException e) { return InvalidUpload(e.Message); }
        }
        var fileName = HostedSiteUploadLimits.IsVideoFile(request.FileName)
            ? HostedSiteMediaPage.SanitizeFileName(request.FileName) : request.FileName;
        if (session.TargetSiteId != request.SiteId || session.SourceFileName != fileName
            || session.SourceFileSize != request.FileSize || session.Mcp?.Sha256 != request.Sha256.ToLowerInvariant())
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                "该 clientRequestId 已用于其他文件或站点，请核对原任务，新文件请使用新标识"));
        return await UploadStateAsync(session, includeTicket: false, reused);
    }

    private async Task<IActionResult> ChunkInfoAsync(string uploadId, string? siteId)
    {
        var session = await FindUploadAsync(uploadId);
        if (session == null || (siteId != null && session.TargetSiteId != siteId)) return MissingUpload();
        var (_, denied) = await CheckUploadTargetAsync(session.TargetSiteId);
        return denied ?? await UploadStateAsync(session, includeTicket: true);
    }

    private async Task<IActionResult> UploadStateAsync(HostedSiteOptimizationSession session, bool includeTicket, bool reused = false)
    {
        Response.Headers.CacheControl = "no-store";
        HostedSiteOptimizationUploadStatusResult state;
        try
        {
            state = await ChunkUploads.GetUploadStatusAsync(session.Id, GetBoundUserId(), HttpContext.RequestAborted);
        }
        catch (KeyNotFoundException) { return MissingUpload(); }
        if (state.Status == HostedSiteOptimizationStatuses.CleanupPending) return MissingUpload();
        string? token = null;
        DateTime? expiresAt = null;
        var uploading = state.Status == HostedSiteOptimizationStatuses.Uploading;
        if (uploading && session.ExpiresAt <= DateTime.UtcNow) return MissingUpload();
        if (uploading && includeTicket)
        {
            var apiKey = ApiKeyCredentialHeaders.Read(Request);
            if (apiKey?.StartsWith("sk-ak-", StringComparison.Ordinal) != true) return Unauthorized();
            var provider = HttpContext.RequestServices.GetRequiredService<IDataProtectionProvider>();
            (token, expiresAt) = McpHostedSiteUploadTicket.IssuePart(provider, apiKey, session.Id);
        }
        return Ok(ApiResponse<object>.Ok(new
        {
            uploadId = session.Id, state.Status, state.Stage, state.Error, session.TargetSiteId,
            storageProvider = session.Mcp!.Provider, sha256 = session.Mcp.Sha256,
            siteId = state.Review?.Site?.Id, deduplicated = reused,
            session.ChunkSize, state.TotalChunks, state.UploadedChunks, state.UploadedBytes, state.TotalBytes,
            uploadedChunkIndexes = uploading ? session.UploadedChunkIndexes.Order().ToArray() : null,
            sessionExpiresAt = session.ExpiresAt, uploadToken = token, expiresAt,
            uploadUrl = token == null ? null : Request.ResolveAbsoluteUrl(McpHostedSiteUploadTicket.PartPath(session.Id)),
            method = token == null ? null : "POST", contentType = token == null ? null : "application/octet-stream",
            instruction = uploading
                ? "传 uploadId 调 map_web_get_upload_info 获取或续签凭证。按 0 起始序号只补缺片。用 Authorization: Bearer <uploadToken>，向 uploadUrl?index=序号 发送原始分片及 Content-Length。收齐调用 map_web_complete_upload。"
                : "用同一 uploadId 查询至 saved 或 failed。保存成功后核对 siteId，勿再次建站。",
        }));
    }

    [HttpPost("chunk-uploads/{uploadId}/part")]
    [RequireScope(ScopeWrite)]
    [Consumes("application/octet-stream")]
    [RequestSizeLimit(HostedSiteUploadLimits.ChunkSize)]
    public async Task<IActionResult> UploadPart(string uploadId, [FromQuery] int? index)
    {
        var session = await FindUploadAsync(uploadId);
        if (session == null || session.ExpiresAt <= DateTime.UtcNow) return MissingUpload();
        if (session.Status != HostedSiteOptimizationStatuses.Uploading)
            return InvalidUpload("文件已提交，请查询原上传任务");
        if (index == null || index < 0 || index >= session.TotalChunks) return InvalidUpload("分片序号无效");
        var expected = Math.Min(session.ChunkSize, session.SourceFileSize - (long)index.Value * session.ChunkSize);
        if (Request.ContentLength != expected) return InvalidUpload("请按分片实际长度设置 Content-Length");
        var duplicate = session.UploadedChunkIndexes.Contains(index.Value);
        if (!duplicate)
        {
            var data = new byte[checked((int)expected)];
            try
            {
                await Request.Body.ReadExactlyAsync(data, HttpContext.RequestAborted);
                await ChunkUploads.UploadChunkAsync(uploadId, GetBoundUserId(), index.Value, data, HttpContext.RequestAborted);
            }
            catch (EndOfStreamException) { return InvalidUpload("分片不完整，请重新发送这一片"); }
            catch (KeyNotFoundException) { return MissingUpload(); }
            catch (InvalidOperationException e) { return InvalidUpload(e.Message); }
        }
        return Ok(ApiResponse<object>.Ok(new { uploadId, index, deduplicated = duplicate }));
    }

    [HttpPost("chunk-uploads/{uploadId}/complete")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> CompleteChunkUpload(string uploadId)
    {
        var session = await FindUploadAsync(uploadId);
        if (session == null) return MissingUpload();
        var (_, denied) = await CheckUploadTargetAsync(session.TargetSiteId);
        if (denied != null) return denied;
        if (session.Status == HostedSiteOptimizationStatuses.Uploading)
        {
            if (session.ExpiresAt <= DateTime.UtcNow) return MissingUpload();
            try { await ChunkUploads.QueueUploadAsync(uploadId, GetBoundUserId(), HttpContext.RequestAborted); }
            catch (KeyNotFoundException) { return MissingUpload(); }
            catch (InvalidOperationException e) { return InvalidUpload(e.Message); }
        }
        return await UploadStateAsync(session, includeTicket: false,
            reused: session.Status != HostedSiteOptimizationStatuses.Uploading);
    }
}
