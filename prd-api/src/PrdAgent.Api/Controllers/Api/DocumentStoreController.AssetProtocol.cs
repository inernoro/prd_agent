using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 文档空间（网页端）分片流式上传与协议配额入口。
/// 与开放协议（DocumentStoreOpenApiController）共用 DocumentStoreAssetProtocolService 同一套安全闸门。
/// </summary>
public partial class DocumentStoreController
{
    public sealed class WebInitUploadSessionRequest
    {
        public string? FileName { get; set; }
        public string? ContentType { get; set; }
        public long TotalBytes { get; set; }
        public string? Sha256 { get; set; }
        public int? PreferredChunkBytes { get; set; }
        public string? ParentId { get; set; }
        public string? Title { get; set; }
        public string? Summary { get; set; }
        public List<string>? Tags { get; set; }
        public string? ClientRequestId { get; set; }
    }

    [HttpGet("protocol")]
    public async Task<IActionResult> GetWebProtocolInfo(CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库资产协议服务未就绪"));
        var userId = GetUserId();
        var desc = await _assetProtocol.DescribeProtocolAsync(userId, ct);
        return Ok(ApiResponse<object>.Ok(desc));
    }

    [HttpPost("stores/{storeId}/upload-sessions")]
    public async Task<IActionResult> InitWebUploadSession(
        string storeId,
        [FromBody] WebInitUploadSessionRequest request,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库资产协议服务未就绪"));

        var (userId, userName, avatarFileName) = await GetActorWithAvatarAsync();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在或无写入权限"));

        var idempotency = string.IsNullOrWhiteSpace(request?.ClientRequestId)
            ? null
            : DocumentStoreAssetProtocolService.DeterministicHexId("web-kb-upload", $"{userId}:{storeId}:{request.ClientRequestId.Trim()}");

        var outcome = await _assetProtocol.InitUploadAsync(new DocumentStoreAssetProtocolService.InitUploadInput(
            store,
            userId,
            userName,
            avatarFileName,
            request?.FileName ?? string.Empty,
            request?.ContentType,
            request?.TotalBytes ?? 0,
            request?.Sha256,
            request?.PreferredChunkBytes,
            request?.ParentId,
            request?.Title,
            request?.Summary,
            request?.Tags,
            LineageId: null,
            SourcePlatform: "web",
            IdempotencyKey: idempotency), ct);

        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus, ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INVALID_FORMAT, outcome.ErrorMessage ?? "初始化上传失败"));

        if (outcome.InstantMatched || outcome.Entry != null)
        {
            return Ok(ApiResponse<object>.Ok(new
            {
                instantMatched = outcome.InstantMatched,
                deduplicated = outcome.Deduplicated,
                status = DocumentStoreUploadSessionStatus.Completed,
                entry = outcome.Entry,
                attachmentId = outcome.Attachment?.AttachmentId,
            }));
        }

        var s = outcome.Session!;
        return Ok(ApiResponse<object>.Ok(new
        {
            instantMatched = false,
            deduplicated = outcome.Deduplicated,
            sessionId = s.Id,
            storeId = s.StoreId,
            fileName = s.FileName,
            mimeType = s.MimeType,
            totalBytes = s.TotalBytes,
            chunkSizeBytes = s.ChunkSizeBytes,
            totalChunks = s.TotalChunks,
            uploadedChunkIndexes = s.UploadedChunks.Select(c => c.Index).OrderBy(x => x).ToList(),
            expiresAt = s.ExpiresAt,
        }));
    }

    [HttpGet("upload-sessions/{sessionId}")]
    public async Task<IActionResult> GetWebUploadSession(string sessionId, CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库资产协议服务未就绪"));

        var userId = GetUserId();
        var s = await _assetProtocol.GetSessionForOwnerAsync(sessionId, userId, ct);
        if (s == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传会话不存在"));

        var uploaded = s.UploadedChunks.Select(c => c.Index).Distinct().OrderBy(x => x).ToList();
        var uploadedSet = uploaded.ToHashSet();
        int? nextChunk = Enumerable.Range(0, s.TotalChunks).Cast<int?>().FirstOrDefault(i => !uploadedSet.Contains(i!.Value));

        return Ok(ApiResponse<object>.Ok(new
        {
            sessionId = s.Id,
            storeId = s.StoreId,
            status = s.Status,
            fileName = s.FileName,
            totalBytes = s.TotalBytes,
            chunkSizeBytes = s.ChunkSizeBytes,
            totalChunks = s.TotalChunks,
            receivedChunks = uploaded.Count,
            uploadedChunkIndexes = uploaded,
            nextChunkIndex = nextChunk,
            resultEntryId = s.ResultEntryId,
            resultAttachmentId = s.ResultAttachmentId,
            expiresAt = s.ExpiresAt,
        }));
    }

    [HttpPut("upload-sessions/{sessionId}/chunks/{index:int}")]
    [RequestSizeLimit(DocumentStoreAssetProtocolService.MaxChunkBytes + 256 * 1024)]
    public async Task<IActionResult> UploadWebChunk(
        string sessionId,
        int index,
        [FromHeader(Name = "X-Chunk-Sha256")] string? chunkSha256,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库资产协议服务未就绪"));

        var userId = GetUserId();
        Stream stream;
        long length;

        if (Request.HasFormContentType && Request.Form.Files.Count > 0)
        {
            var file = Request.Form.Files[0];
            stream = file.OpenReadStream();
            length = file.Length;
        }
        else
        {
            if (!Request.ContentLength.HasValue || Request.ContentLength.Value <= 0)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分片请求必须携带明确的 Content-Length"));
            stream = Request.Body;
            length = Request.ContentLength.Value;
        }

        var outcome = await _assetProtocol.UploadChunkAsync(sessionId, userId, index, stream, length, chunkSha256, ct);
        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus, ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INVALID_FORMAT, outcome.ErrorMessage ?? "分片上传失败"));

        return Ok(ApiResponse<object>.Ok(new
        {
            sessionId,
            index,
            sha256 = outcome.Chunk!.Sha256,
            sizeBytes = outcome.Chunk.SizeBytes,
            receivedChunks = outcome.ReceivedChunks,
            totalChunks = outcome.TotalChunks,
        }));
    }

    [HttpPost("upload-sessions/{sessionId}/complete")]
    public async Task<IActionResult> CompleteWebUploadSession(string sessionId, CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库资产协议服务未就绪"));

        var userId = GetUserId();
        var outcome = await _assetProtocol.CompleteUploadAsync(sessionId, userId, ct);
        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus, ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INTERNAL_ERROR, outcome.ErrorMessage ?? "完成上传失败"));

        return Ok(ApiResponse<object>.Ok(new
        {
            deduplicated = outcome.Deduplicated,
            entry = outcome.Entry,
            attachmentId = outcome.Attachment?.AttachmentId,
            sha256 = outcome.Attachment?.Sha256,
        }));
    }

    // ======================================================================
    // 短时单条受控分享附件下载票据（解决受限分享下浏览器原生 <img>/<video>/<iframe>/<a> 无法携带 Bearer/提取码的问题）
    // ======================================================================

    private const string ShareDownloadTicketPurpose = "MAP.DocumentStore.ShareDownloadTicket.v1";
    private static readonly TimeSpan ShareDownloadTicketLifetime = TimeSpan.FromMinutes(15);

    internal sealed record ShareDownloadTicketPayload(
        string ShareId,
        string Token,
        string EntryId,
        string? ViewerUserId,
        string AccessLevel,
        string? AccessCodeHash);

    internal static string IssueShareDownloadTicket(
        IDataProtectionProvider provider,
        DocumentStoreShareLink link,
        string entryId,
        string? viewerUserId,
        TimeSpan? lifetime = null)
    {
        var protector = provider.CreateProtector(ShareDownloadTicketPurpose).ToTimeLimitedDataProtector();
        var payload = new ShareDownloadTicketPayload(
            link.Id,
            link.Token,
            entryId,
            string.IsNullOrWhiteSpace(viewerUserId) ? null : viewerUserId.Trim(),
            DocumentStoreShareAccessLevels.Normalize(link.AccessLevel),
            string.IsNullOrWhiteSpace(link.AccessCodeHash) ? null : link.AccessCodeHash);
        var json = JsonSerializer.Serialize(payload);
        return protector.Protect(json, lifetime ?? ShareDownloadTicketLifetime);
    }

    internal static ShareDownloadTicketPayload? TryUnprotectShareDownloadTicket(
        IDataProtectionProvider provider,
        string rawTicket)
    {
        if (string.IsNullOrWhiteSpace(rawTicket)) return null;
        try
        {
            var protector = provider.CreateProtector(ShareDownloadTicketPurpose).ToTimeLimitedDataProtector();
            var json = protector.Unprotect(rawTicket.Trim());
            return JsonSerializer.Deserialize<ShareDownloadTicketPayload>(json);
        }
        catch (CryptographicException)
        {
            return null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private async Task<(DocumentStoreShareLink? Link, DocumentStore? Store, IActionResult? Error)> EvaluateShareDownloadTicketAsync(
        string token,
        string entryId,
        string rawTicket)
    {
        var protector = _dataProtectionProvider ?? HttpContext?.RequestServices?.GetService<IDataProtectionProvider>();
        if (protector == null)
        {
            return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                ApiResponse<object>.Fail("SHARE_DOWNLOAD_TICKET_INVALID", "下载票据服务未就绪，请刷新页面重试")));
        }

        var ticket = TryUnprotectShareDownloadTicket(protector, rawTicket);
        if (ticket == null
            || !string.Equals(ticket.Token, token, StringComparison.Ordinal)
            || !string.Equals(ticket.EntryId, entryId, StringComparison.Ordinal))
        {
            return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                ApiResponse<object>.Fail("SHARE_DOWNLOAD_TICKET_INVALID", "附件下载凭证已过期或无效，请刷新页面后重试")));
        }

        var link = await _db.DocumentStoreShareLinks.Find(l => l.Token == token).FirstOrDefaultAsync();
        if (link == null || link.IsRevoked || !string.Equals(link.Id, ticket.ShareId, StringComparison.Ordinal))
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销")));

        if (link.ExpiresAt.HasValue && link.ExpiresAt.Value < DateTime.UtcNow)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接已过期")));

        var store = await _db.DocumentStores.Find(s => s.Id == link.StoreId).FirstOrDefaultAsync();
        if (store == null || store.Trash != null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "关联知识库已删除")));

        // 实时复核分享门槛、提取码哈希与团队成员身份，防止改权/改码/移出团队后旧票据继续下载
        var currentLevel = DocumentStoreShareAccessLevels.Normalize(link.AccessLevel);
        if (!string.Equals(currentLevel, ticket.AccessLevel, StringComparison.Ordinal))
        {
            return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                ApiResponse<object>.Fail("SHARE_DOWNLOAD_TICKET_INVALID", "分享访问权限已变更，请刷新页面重新验证")));
        }

        var currentCodeHash = string.IsNullOrWhiteSpace(link.AccessCodeHash) ? null : link.AccessCodeHash;
        if (!string.Equals(currentCodeHash, ticket.AccessCodeHash, StringComparison.Ordinal))
        {
            return (null, null, StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("SHARE_CODE_REQUIRED", "分享提取码已变更，请刷新页面重新输入提取码")));
        }

        if (currentLevel == DocumentStoreShareAccessLevels.Authenticated && string.IsNullOrWhiteSpace(ticket.ViewerUserId))
        {
            return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                ApiResponse<object>.Fail("SHARE_LOGIN_REQUIRED", "该分享仅限登录用户访问，请先登录账号")));
        }

        if (currentLevel == DocumentStoreShareAccessLevels.Team)
        {
            if (string.IsNullOrWhiteSpace(ticket.ViewerUserId))
            {
                return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                    ApiResponse<object>.Fail("SHARE_LOGIN_REQUIRED", "该分享仅限团队成员访问，请先登录账号")));
            }
            if (store.OwnerId != ticket.ViewerUserId)
            {
                var viewerTeams = await _teams.GetMyTeamIdsAsync(ticket.ViewerUserId);
                var inTeam = store.SharedTeamIds != null && store.SharedTeamIds.Any(viewerTeams.Contains);
                if (!inTeam)
                {
                    return (null, null, StatusCode(StatusCodes.Status403Forbidden,
                        ApiResponse<object>.Fail("SHARE_TEAM_RESTRICTED", "当前账号已不在授权团队中，无法下载附件")));
                }
            }
        }

        return (link, store, null);
    }
}
