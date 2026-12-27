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
}
