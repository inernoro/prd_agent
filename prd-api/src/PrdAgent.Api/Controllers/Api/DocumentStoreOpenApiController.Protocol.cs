using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Authorization;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 知识库开放协议（MAP-KBP v1）开放接口扩展：
/// 1. 协议能力与存储配额自发现
/// 2. 内容寻址秒传与大文件分片流式上传 + 短期上传票据
/// 3. 受控流式下载（防嗅探、脚本沙箱与范围读取）
/// 4. 血缘清单差异比对（sync-diff）与按血缘无损节点应用 + 失败关闭权限映射
/// 5. 双模安全检索（literal / semantic / hybrid）与自有单篇向量索引触发
/// </summary>
public partial class DocumentStoreOpenApiController
{
    // ======================================================================
    // 1. 协议能力与配额发现
    // ======================================================================

    [HttpGet("protocol")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetProtocolInfo(CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));
        var userId = GetBoundUserId();
        var desc = await _assetProtocol.DescribeProtocolAsync(userId, ct);
        return Ok(ApiResponse<object>.Ok(desc));
    }

    // ======================================================================
    // 2. 分片流式上传、秒传与受控下载
    // ======================================================================

    public sealed class OpenInitUploadRequest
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
        public string? LineageId { get; set; }
        public string? SourcePlatform { get; set; }
        public string? ClientRequestId { get; set; }
    }

    [HttpPost("stores/{storeId}/uploads")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> InitUpload(
        string storeId,
        [FromBody] OpenInitUploadRequest request,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var metaErr = McpInputBounds.Text(request?.FileName, McpInputBounds.TitleBytes, "fileName")
            ?? McpInputBounds.Text(request?.ContentType, McpInputBounds.FolderBytes, "contentType")
            ?? McpInputBounds.Text(request?.Title, McpInputBounds.TitleBytes, "title")
            ?? McpInputBounds.Text(request?.Summary, McpInputBounds.DescriptionBytes, "summary")
            ?? McpInputBounds.Tags(request?.Tags)
            ?? McpInputBounds.Text(request?.LineageId, McpInputBounds.TitleBytes, "lineageId")
            ?? McpInputBounds.Text(request?.SourcePlatform, McpInputBounds.FolderBytes, "sourcePlatform");
        if (metaErr != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, metaErr));

        var (userId, displayName) = await GetActorAsync(ct);
        var (store, error) = await LoadWritableStoreAsync(storeId, userId, ct);
        if (error != null) return error;

        var idempotency = BuildIdempotencyKey(request?.ClientRequestId);
        var outcome = await _assetProtocol.InitUploadAsync(new DocumentStoreAssetProtocolService.InitUploadInput(
            store!,
            userId,
            displayName,
            UserAvatarFileName: null,
            request?.FileName ?? string.Empty,
            request?.ContentType,
            request?.TotalBytes ?? 0,
            request?.Sha256,
            request?.PreferredChunkBytes,
            request?.ParentId,
            request?.Title,
            request?.Summary,
            request?.Tags,
            request?.LineageId,
            string.IsNullOrWhiteSpace(request?.SourcePlatform) ? "mcp" : request!.SourcePlatform,
            idempotency), ct);

        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus,
                ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INVALID_FORMAT, outcome.ErrorMessage ?? "初始化上传失败"));

        if (outcome.InstantMatched || outcome.Entry != null)
        {
            var e = outcome.Entry!;
            return Ok(ApiResponse<object>.Ok(new
            {
                instantMatched = outcome.InstantMatched,
                deduplicated = outcome.Deduplicated,
                status = DocumentStoreUploadSessionStatus.Completed,
                storeId = e.StoreId,
                entryId = e.Id,
                title = e.Title,
                attachmentId = outcome.Attachment?.AttachmentId,
                sha256 = outcome.Attachment?.Sha256,
                downloadUrl = Request.ResolveAbsoluteUrl($"/api/open/document-store/entries/{e.Id}/download"),
            }));
        }

        var session = outcome.Session!;
        string? uploadToken = null;
        DateTime? uploadTokenExpiresAt = null;
        var rawApiKey = ApiKeyCredentialHeaders.Read(Request);
        if (_uploadProtection != null && !string.IsNullOrWhiteSpace(rawApiKey) && rawApiKey.StartsWith("sk-ak-", StringComparison.Ordinal))
        {
            var issued = McpKbUploadTicket.Issue(_uploadProtection, rawApiKey, session.Id);
            uploadToken = issued.Token;
            uploadTokenExpiresAt = issued.ExpiresAt;
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            instantMatched = false,
            deduplicated = outcome.Deduplicated,
            sessionId = session.Id,
            storeId = session.StoreId,
            status = session.Status,
            fileName = session.FileName,
            mimeType = session.MimeType,
            totalBytes = session.TotalBytes,
            chunkSizeBytes = session.ChunkSizeBytes,
            totalChunks = session.TotalChunks,
            uploadedChunkIndexes = session.UploadedChunks.Select(c => c.Index).OrderBy(x => x).ToList(),
            uploadToken,
            uploadTokenExpiresAt,
            statusUrl = Request.ResolveAbsoluteUrl($"/api/open/document-store/uploads/{session.Id}"),
            chunkUrlTemplate = Request.ResolveAbsoluteUrl($"/api/open/document-store/uploads/{session.Id}/chunks/{{index}}"),
            completeUrl = Request.ResolveAbsoluteUrl($"/api/open/document-store/uploads/{session.Id}/complete"),
            instructions = "按 0..totalChunks-1 顺序向 chunkUrlTemplate 发送 HTTP PUT（Body 为该片原始二进制流并带 Content-Length，或 multipart/form-data 的 file 字段；Authorization 头携带 Bearer <uploadToken>）；全部完成后 POST completeUrl。",
        }));
    }

    [HttpGet("uploads/{sessionId}")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> GetUploadSession(string sessionId, CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var userId = GetBoundUserId();
        var s = await _assetProtocol.GetSessionForOwnerAsync(sessionId, userId, ct);
        if (s == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传会话不存在"));

        var uploaded = s.UploadedChunks.Select(c => c.Index).Distinct().OrderBy(x => x).ToList();
        var uploadedSet = uploaded.ToHashSet();
        int? nextChunk = Enumerable.Range(0, s.TotalChunks).Cast<int?>().FirstOrDefault(i => !uploadedSet.Contains(i!.Value));
        var receivedBytes = s.UploadedChunks
            .GroupBy(c => c.Index)
            .Select(g => g.First().SizeBytes)
            .Sum();

        return Ok(ApiResponse<object>.Ok(new
        {
            sessionId = s.Id,
            storeId = s.StoreId,
            status = s.Status,
            fileName = s.FileName,
            mimeType = s.MimeType,
            totalBytes = s.TotalBytes,
            receivedBytes,
            chunkSizeBytes = s.ChunkSizeBytes,
            totalChunks = s.TotalChunks,
            receivedChunks = uploaded.Count,
            uploadedChunkIndexes = uploaded,
            nextChunkIndex = nextChunk,
            resultEntryId = s.ResultEntryId,
            resultAttachmentId = s.ResultAttachmentId,
            actualSha256 = s.ActualSha256,
            failureCode = s.FailureCode,
            failureReason = s.FailureReason,
            expiresAt = s.ExpiresAt,
        }));
    }

    [HttpPut("uploads/{sessionId}/chunks/{index:int}")]
    [RequireScope(ScopeWrite)]
    [RequestSizeLimit(DocumentStoreAssetProtocolService.MaxChunkBytes + 256 * 1024)]
    public async Task<IActionResult> UploadChunk(
        string sessionId,
        int index,
        [FromHeader(Name = "X-Chunk-Sha256")] string? chunkSha256,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var userId = GetBoundUserId();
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
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分片请求必须提供明确的 Content-Length，或使用 multipart/form-data 的 file 字段"));
            stream = Request.Body;
            length = Request.ContentLength.Value;
        }

        var outcome = await _assetProtocol.UploadChunkAsync(sessionId, userId, index, stream, length, chunkSha256, ct);
        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus,
                ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INVALID_FORMAT, outcome.ErrorMessage ?? "分片上传失败"));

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

    [HttpPost("uploads/{sessionId}/complete")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> CompleteUpload(string sessionId, CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var userId = GetBoundUserId();
        var outcome = await _assetProtocol.CompleteUploadAsync(sessionId, userId, ct);
        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus,
                ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INTERNAL_ERROR, outcome.ErrorMessage ?? "定稿上传失败"));

        var entry = outcome.Entry!;
        return Ok(ApiResponse<object>.Ok(new
        {
            deduplicated = outcome.Deduplicated,
            storeId = entry.StoreId,
            entryId = entry.Id,
            title = entry.Title,
            attachmentId = outcome.Attachment?.AttachmentId,
            sha256 = outcome.Attachment?.Sha256,
            fileSize = entry.FileSize,
            contentType = entry.ContentType,
            downloadUrl = Request.ResolveAbsoluteUrl($"/api/open/document-store/entries/{entry.Id}/download"),
            updatedAt = McpRevision.Token(entry.UpdatedAt),
        }));
    }

    [HttpGet("entries/{entryId}/download")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> DownloadOpenEntryAttachment(string entryId, CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var userId = GetBoundUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync(ct);
        if (entry == null || entry.IsFolder)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !IsGenericStore(store) || !CanRead(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var outcome = await _assetProtocol.OpenEntryDownloadStreamAsync(entry, ct);
        if (!outcome.Success || outcome.Stream == null)
            return StatusCode(outcome.HttpStatus,
                ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.NOT_FOUND, outcome.ErrorMessage ?? "原始文件不可用"));

        DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(Response);
        return File(outcome.Stream, outcome.MimeType, outcome.SafeFileName, enableRangeProcessing: true);
    }

    // ======================================================================
    // 3. 血缘清单差异比对（sync-diff）与按血缘无损节点同步
    // ======================================================================

    public sealed class SyncDiffRequest
    {
        public string? SourcePlatform { get; set; }
        public List<DocumentStoreAssetProtocolService.SyncManifestNodeInput>? Nodes { get; set; }
    }

    [HttpPost("stores/{storeId}/sync-diff")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> SyncDiff(
        string storeId,
        [FromBody] SyncDiffRequest request,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var userId = GetBoundUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !IsGenericStore(store) || !CanRead(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        var sourceErr = McpInputBounds.Text(request?.SourcePlatform, McpInputBounds.FolderBytes, "sourcePlatform");
        if (sourceErr != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, sourceErr));

        var (diff, err) = await _assetProtocol.ComputeSyncDiffAsync(
            store, userId, request?.SourcePlatform, request?.Nodes, ct);
        if (err != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, err));

        return Ok(ApiResponse<object>.Ok(diff!));
    }

    public sealed class UpsertProtocolNodeBodyRequest
    {
        /// <summary>节点稳定血缘标识（允许包含路径斜杠，如 docs/arch/overview.md）。</summary>
        public string? LineageId { get; set; }
        public string? ParentLineageId { get; set; }
        public string? Kind { get; set; }
        public string? Title { get; set; }
        public string? Summary { get; set; }
        public string? Content { get; set; }
        public string? ContentType { get; set; }
        public List<string>? Tags { get; set; }
        public string? AttachmentId { get; set; }
        public string? AttachmentSha256 { get; set; }
        public string? SourcePlatform { get; set; }
        public string? ExpectedUpdatedAt { get; set; }
        public DocumentStoreAssetProtocolService.ExternalPermissionInput? PermissionMapping { get; set; }
    }

    [HttpPost("stores/{storeId}/nodes")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> UpsertProtocolNode(
        string storeId,
        [FromBody] UpsertProtocolNodeBodyRequest request,
        CancellationToken ct)
    {
        if (_assetProtocol == null)
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库开放协议服务未注册"));

        var metaErr = McpInputBounds.Text(request?.LineageId, McpInputBounds.TitleBytes, "lineageId")
            ?? McpInputBounds.Text(request?.Title, McpInputBounds.TitleBytes, "title")
            ?? McpInputBounds.Text(request?.Summary, McpInputBounds.DescriptionBytes, "summary")
            ?? McpInputBounds.Text(request?.ContentType, McpInputBounds.FolderBytes, "contentType")
            ?? McpInputBounds.Tags(request?.Tags)
            ?? McpInputBounds.Text(request?.SourcePlatform, McpInputBounds.FolderBytes, "sourcePlatform");
        if (metaErr != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, metaErr));

        var (userId, displayName) = await GetActorAsync(ct);
        var (store, error) = await LoadWritableStoreAsync(storeId, userId, ct);
        if (error != null) return error;

        var outcome = await _assetProtocol.UpsertProtocolNodeAsync(
            store!,
            request?.LineageId ?? string.Empty,
            new DocumentStoreAssetProtocolService.UpsertProtocolNodeRequest
            {
                ParentLineageId = request?.ParentLineageId,
                Kind = request?.Kind,
                Title = request?.Title,
                Summary = request?.Summary,
                Content = request?.Content,
                ContentType = request?.ContentType,
                Tags = request?.Tags,
                AttachmentId = request?.AttachmentId,
                AttachmentSha256 = request?.AttachmentSha256,
                SourcePlatform = request?.SourcePlatform,
                ExpectedUpdatedAt = request?.ExpectedUpdatedAt,
                PermissionMapping = request?.PermissionMapping,
            },
            userId,
            displayName,
            ct);

        if (!outcome.Success)
            return StatusCode(outcome.HttpStatus,
                ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.INVALID_FORMAT, outcome.ErrorMessage ?? "同步节点失败"));

        var e = outcome.Entry!;
        return Ok(ApiResponse<object>.Ok(new
        {
            created = outcome.Created,
            storeId = e.StoreId,
            entryId = e.Id,
            lineageId = request!.LineageId!.Trim(),
            isFolder = e.IsFolder,
            title = e.Title,
            attachmentId = e.AttachmentId,
            updatedAt = McpRevision.Token(e.UpdatedAt),
            permissionAudit = outcome.PermissionAudit,
        }));
    }

    // ======================================================================
    // 4. 双模安全检索（literal / semantic / hybrid）与自有单篇向量索引触发
    // ======================================================================

    public sealed class OpenKnowledgeSearchRequest
    {
        public string? Query { get; set; }
        /// <summary>可选：限定单个知识库 ID；省略则在当前密钥可读的全部通用知识库内检索。</summary>
        public string? StoreId { get; set; }
        /// <summary>literal（默认，字面全文匹配） / semantic（RAG 向量语义检索） / hybrid（混合去重）</summary>
        public string? Mode { get; set; }
        public int? Limit { get; set; }
    }

    public sealed record OpenSearchHitItem(
        string StoreId,
        string StoreName,
        string EntryId,
        string? LineageId,
        string Title,
        string Snippet,
        double Score,
        string MatchMode,
        string OpenPath);

    [HttpPost("search")]
    [RequireScope(ScopeRead, ScopeWrite)]
    public async Task<IActionResult> SearchOpenKnowledge(
        [FromBody] OpenKnowledgeSearchRequest request,
        CancellationToken ct)
    {
        var userId = GetBoundUserId();
        var query = (request?.Query ?? string.Empty).Trim();
        if (query.Length == 0 || query.Contains('\0') || query.Length > 2000)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "检索词长度须在 1–2000 字符之间"));

        var mode = (request?.Mode ?? "literal").Trim().ToLowerInvariant();
        if (mode is not ("literal" or "semantic" or "hybrid"))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "mode 仅支持 literal、semantic 或 hybrid"));

        var limit = Math.Clamp(request?.Limit ?? 10, 1, 50);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);

        // 1. 解析可读通用库作用域
        var readableStores = await ResolveReadableGenericStoresAsync(userId, myTeamIds, request?.StoreId, ct);
        if (!string.IsNullOrWhiteSpace(request?.StoreId) && readableStores.Count == 0)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "指定的知识库不存在或无访问权限"));

        if (readableStores.Count == 0)
        {
            return Ok(ApiResponse<object>.Ok(new
            {
                query,
                mode,
                total = 0,
                degradedReason = (string?)null,
                items = Array.Empty<OpenSearchHitItem>(),
            }));
        }

        if (mode == "semantic")
        {
            if (_knowledgeRetrieval == null)
                return StatusCode(503, ApiResponse<object>.Fail("KB_SEMANTIC_UNAVAILABLE", "语义检索服务未注册"));

            var semRes = await _knowledgeRetrieval.SearchAsync(query, request?.StoreId, userId, limit, ct);
            if (!semRes.Success)
                return BadRequest(ApiResponse<object>.Fail(semRes.ErrorCode ?? "KB_SEMANTIC_FAILED", semRes.Message ?? "语义检索未就绪"));

            var semItems = ParseSemanticHits(semRes.Content, readableStores);
            return Ok(ApiResponse<object>.Ok(new
            {
                query,
                mode = "semantic",
                total = semItems.Count,
                degradedReason = (string?)null,
                items = semItems,
            }));
        }

        // literal 或 hybrid：先执行数据库侧轻量投影字面全文检索，并在返回前二次核验最新可读权限与 UpdatedAt
        var literalItems = await RunSafeLiteralSearchAsync(query, userId, myTeamIds, readableStores, limit, ct);

        if (mode == "literal")
        {
            return Ok(ApiResponse<object>.Ok(new
            {
                query,
                mode = "literal",
                total = literalItems.Count,
                degradedReason = (string?)null,
                items = literalItems,
            }));
        }

        // hybrid 模式：合并语义检索；若当前没有向量模型或尚未建向量索引，显式留痕降级原因（绝不静默伪装）
        string? degradedReason = null;
        var semanticForHybrid = new List<OpenSearchHitItem>();
        if (_knowledgeRetrieval == null)
        {
            degradedReason = "语义检索服务未注册，本次仅返回字面全文检索结果";
        }
        else
        {
            var semRes = await _knowledgeRetrieval.SearchAsync(query, request?.StoreId, userId, limit, ct);
            if (!semRes.Success)
            {
                degradedReason = $"语义检索暂未生效（{semRes.ErrorCode}：{semRes.Message}），本次已回退为字面全文检索结果";
            }
            else
            {
                semanticForHybrid = ParseSemanticHits(semRes.Content, readableStores);
            }
        }

        var merged = new Dictionary<string, OpenSearchHitItem>(StringComparer.Ordinal);
        foreach (var lit in literalItems)
        {
            merged[lit.EntryId] = lit;
        }
        foreach (var sem in semanticForHybrid)
        {
            if (merged.TryGetValue(sem.EntryId, out var prev))
            {
                merged[sem.EntryId] = prev with
                {
                    MatchMode = "hybrid",
                    Score = Math.Round(prev.Score + sem.Score * 100, 3),
                    Snippet = string.IsNullOrWhiteSpace(prev.Snippet) ? sem.Snippet : prev.Snippet,
                };
            }
            else
            {
                merged[sem.EntryId] = sem;
            }
        }

        var finalItems = merged.Values
            .OrderByDescending(x => x.MatchMode == "hybrid" ? 1 : 0)
            .ThenByDescending(x => x.Score)
            .Take(limit)
            .ToList();

        return Ok(ApiResponse<object>.Ok(new
        {
            query,
            mode = "hybrid",
            total = finalItems.Count,
            degradedReason,
            items = finalItems,
        }));
    }

    [HttpPost("entries/{entryId}/index")]
    [RequireScope(ScopeWrite)]
    public async Task<IActionResult> IndexOpenEntry(string entryId, CancellationToken ct)
    {
        if (_knowledgeRetrieval == null)
            return StatusCode(503, ApiResponse<object>.Fail("KB_SEMANTIC_UNAVAILABLE", "语义检索服务未注册"));

        var userId = GetBoundUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync(ct);
        if (entry == null || entry.IsFolder)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var (store, err) = await LoadWritableStoreAsync(entry.StoreId, userId, ct);
        if (err != null || store == null)
            return err ?? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        var result = await _knowledgeRetrieval.IndexEntryAsync(entry.Id, userId, ct);
        if (!result.Success)
            return BadRequest(ApiResponse<object>.Fail(result.ErrorCode ?? "KB_INDEX_FAILED", result.Message ?? "建立语义索引失败"));

        object? payload = null;
        if (!string.IsNullOrWhiteSpace(result.Content))
        {
            try { payload = JsonSerializer.Deserialize<JsonElement>(result.Content); }
            catch { payload = result.Content; }
        }
        return Ok(ApiResponse<object>.Ok(payload ?? new { entryId = entry.Id, indexed = true }));
    }

    private async Task<Dictionary<string, DocumentStore>> ResolveReadableGenericStoresAsync(
        string userId,
        List<string> myTeamIds,
        string? explicitStoreId,
        CancellationToken ct)
    {
        var b = Builders<DocumentStore>.Filter;
        FilterDefinition<DocumentStore> filter;
        if (!string.IsNullOrWhiteSpace(explicitStoreId))
        {
            filter = b.Eq(s => s.Id, explicitStoreId.Trim());
        }
        else
        {
            filter = myTeamIds.Count > 0
                ? b.Or(b.Eq(s => s.OwnerId, userId), b.AnyIn(s => s.SharedTeamIds, myTeamIds))
                : b.Eq(s => s.OwnerId, userId);
        }

        var candidates = await _db.DocumentStores
            .Find(filter)
            .Limit(200)
            .ToListAsync(ct);

        var dict = new Dictionary<string, DocumentStore>(StringComparer.Ordinal);
        foreach (var s in candidates)
        {
            if (s.Trash != null) continue;
            if (!IsGenericStore(s)) continue;
            if (!CanRead(s, userId, myTeamIds)) continue;
            dict[s.Id] = s;
        }
        return dict;
    }

    private async Task<List<OpenSearchHitItem>> RunSafeLiteralSearchAsync(
        string query,
        string userId,
        List<string> myTeamIds,
        Dictionary<string, DocumentStore> stores,
        int limit,
        CancellationToken ct)
    {
        var writableIds = stores.Values.Where(s => s.OwnerId == userId).Select(s => s.Id).ToList();
        var scope = DocumentStoreController.SearchableEntries(stores.Keys.ToList(), writableIds);
        var terms = DocumentSearch.Terms(query, forAnswer: true);
        if (terms.Length == 0) terms = new[] { query };

        var rawHits = await DocumentSearch.FindAsync(_db, scope, terms, new HashSet<string>(), overview: false, ct);
        var ranked = DocumentSearch.Rank(rawHits, diversify: stores.Count > 1).Take(limit * 2).ToList();
        if (ranked.Count == 0) return new List<OpenSearchHitItem>();

        // 返回前二次复核当前可读权限与版本一致性，防止扫描窗口内撤权或移入回收站的数据外泄
        var freshTeams = await _teams.GetMyTeamIdsAsync(userId, ct);
        var freshStores = await ResolveReadableGenericStoresAsync(userId, freshTeams, null, ct);
        foreach (var kv in stores)
        {
            if (!freshStores.ContainsKey(kv.Key))
            {
                var single = await ResolveReadableGenericStoresAsync(userId, freshTeams, kv.Key, ct);
                foreach (var s in single) freshStores[s.Key] = s.Value;
            }
        }

        var selectedIds = ranked.Select(h => h.EntryId).Distinct().ToList();
        var freshEntries = (await _db.DocumentEntries
            .Find(Builders<DocumentEntry>.Filter.In(e => e.Id, selectedIds) & Builders<DocumentEntry>.Filter.Eq(e => e.IsFolder, false))
            .ToListAsync(ct))
            .ToDictionary(e => e.Id, StringComparer.Ordinal);

        var list = new List<OpenSearchHitItem>(limit);
        foreach (var hit in ranked)
        {
            if (!freshEntries.TryGetValue(hit.EntryId, out var entry)) continue;
            if (entry.Trash != null || entry.StoreId != hit.StoreId || entry.UpdatedAt != hit.UpdatedAt) continue;
            if (!freshStores.TryGetValue(entry.StoreId, out var store)) continue;

            list.Add(new OpenSearchHitItem(
                store.Id,
                store.Name,
                entry.Id,
                DocumentStoreAssetProtocolService.ReadEntryLineage(entry),
                entry.Title,
                hit.Excerpt,
                hit.Score,
                "literal",
                $"/document-store?store={Uri.EscapeDataString(store.Id)}&entry={Uri.EscapeDataString(entry.Id)}"));

            if (list.Count >= limit) break;
        }
        return list;
    }

    private static List<OpenSearchHitItem> ParseSemanticHits(string? json, Dictionary<string, DocumentStore> readableStores)
    {
        var results = new List<OpenSearchHitItem>();
        if (string.IsNullOrWhiteSpace(json)) return results;

        try
        {
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("items", out var itemsEl) || itemsEl.ValueKind != JsonValueKind.Array)
                return results;

            foreach (var item in itemsEl.EnumerateArray())
            {
                if (!item.TryGetProperty("entry", out var entryEl)) continue;
                var storeId = entryEl.TryGetProperty("storeId", out var sid) ? sid.GetString() : null;
                var entryId = entryEl.TryGetProperty("entryId", out var eid) ? eid.GetString() : null;
                if (string.IsNullOrEmpty(storeId) || string.IsNullOrEmpty(entryId)) continue;
                if (!readableStores.TryGetValue(storeId, out var store)) continue;

                var title = entryEl.TryGetProperty("title", out var t) ? t.GetString() ?? string.Empty : string.Empty;
                var snippet = item.TryGetProperty("snippet", out var sn) ? sn.GetString() ?? string.Empty : string.Empty;
                var score = item.TryGetProperty("score", out var sc) && sc.TryGetDouble(out var d) ? Math.Round(d, 4) : 0;

                results.Add(new OpenSearchHitItem(
                    store.Id,
                    store.Name,
                    entryId,
                    LineageId: null,
                    title,
                    snippet,
                    score,
                    "semantic",
                    $"/document-store?store={Uri.EscapeDataString(store.Id)}&entry={Uri.EscapeDataString(entryId)}"));
            }
        }
        catch
        {
            // 忽略反序列化异常，返回空列表
        }

        return results;
    }
}
