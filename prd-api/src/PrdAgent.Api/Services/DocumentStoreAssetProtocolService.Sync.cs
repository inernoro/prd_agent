using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Api.Mcp;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>
/// 知识库开放协议（MAP-KBP v1）第二部分：
/// 协议能力自发现、血缘清单增量比对（sync-diff）、按血缘无损节点同步与失败关闭（Fail-Closed）外部权限映射。
/// </summary>
public sealed partial class DocumentStoreAssetProtocolService
{
    public const int MaxSyncDiffNodes = 1000;

    public sealed record ProtocolDescriptor(
        string ProtocolVersion,
        int DefaultChunkBytes,
        int MinChunkBytes,
        int MaxChunkBytes,
        long MaxFileBytes,
        long MaxInlineExtractBytes,
        QuotaSnapshot Quota,
        ProtocolFeatures Features,
        IReadOnlyList<string> SupportedAssetFamilies);

    public sealed record ProtocolFeatures(
        bool CasInstantUpload,
        bool ChunkedStreamingUpload,
        bool RangeStreamingDownload,
        bool ManifestSyncDiff,
        bool FailClosedPermissionMapping,
        bool ControlledSharing,
        bool LiteralFullTextSearch,
        bool SemanticRagSearchAvailable,
        string? ActiveEmbeddingModel);

    public async Task<ProtocolDescriptor> DescribeProtocolAsync(string userId, CancellationToken ct)
    {
        var quota = await GetQuotaSnapshotAsync(userId, ct);
        // 遵守无根之木禁令：运行时真实向统一模型网关探测知识库查询调用方是否绑有可用 embedding 模型，不硬编码
        var embeddingModel = await _embeddingService.ResolveActiveModelAsync(
            AppCallerRegistry.Admin.KnowledgeBase.Query, ct);
        var semanticReady = !string.IsNullOrWhiteSpace(embeddingModel);

        return new ProtocolDescriptor(
            ProtocolVersion,
            DefaultChunkBytes,
            MinChunkBytes,
            MaxChunkBytes,
            MaxFileBytes,
            MaxExtractableBytes,
            quota,
            new ProtocolFeatures(
                CasInstantUpload: true,
                ChunkedStreamingUpload: true,
                RangeStreamingDownload: true,
                ManifestSyncDiff: true,
                FailClosedPermissionMapping: true,
                ControlledSharing: true,
                LiteralFullTextSearch: true,
                SemanticRagSearchAvailable: semanticReady,
                ActiveEmbeddingModel: embeddingModel),
            new[]
            {
                "document (pdf, docx, xlsx, pptx, md, txt, rtf, epub)",
                "structured-data (csv, tsv, json, jsonl, xml, yaml, parquet)",
                "image (png, jpeg, gif, webp, svg, bmp, ico, avif)",
                "audio-video (mp3, wav, m4a, aac, ogg, flac, opus, mp4, webm, mov, mkv)",
                "archive-and-design (zip, tar, gz, 7z, drawio, xmind, binary-stream)",
            });
    }

    // ======================================================================
    // 血缘清单差异比对（Sync Diff）—— 外部平台或本地目录免盲目全量重传
    // ======================================================================

    public sealed class SyncManifestNodeInput
    {
        public string? LineageId { get; set; }
        public string? ParentLineageId { get; set; }
        /// <summary>folder / document / asset</summary>
        public string? Kind { get; set; }
        public string? Title { get; set; }
        public string? ContentSha256 { get; set; }
        public string? AttachmentSha256 { get; set; }
        public long? FileSize { get; set; }
        public string? MimeType { get; set; }
        /// <summary>客户端上次从本站同步时拿到的 updatedAt 版本令牌（可选，用于检测双端并发修改冲突）。</summary>
        public string? BaseUpdatedAt { get; set; }
    }

    public sealed record SyncDiffItemResult(
        string LineageId,
        string Action,
        string Reason,
        string? ExistingEntryId,
        string? CurrentUpdatedAt,
        bool SameUserAttachmentReusable);

    public sealed record SyncDiffResponse(
        string StoreId,
        string? SourcePlatform,
        int TotalSubmitted,
        int SkipCount,
        int CreateCount,
        int UpdateContentOrMetaCount,
        int UploadAttachmentCount,
        int ConflictCount,
        IReadOnlyList<SyncDiffItemResult> Items,
        IReadOnlyList<string> RemoteOnlyLineageIds);

    public async Task<(SyncDiffResponse? Result, string? ValidationError)> ComputeSyncDiffAsync(
        DocumentStore store,
        string userId,
        string? sourcePlatform,
        IReadOnlyList<SyncManifestNodeInput>? nodes,
        CancellationToken ct)
    {
        if (nodes == null || nodes.Count == 0)
            return (null, "nodes 清单不能为空");
        if (nodes.Count > MaxSyncDiffNodes)
            return (null, $"单次 sync-diff 最多提交 {MaxSyncDiffNodes} 个节点，请分批比对");

        var seenLineages = new HashSet<string>(StringComparer.Ordinal);
        foreach (var n in nodes)
        {
            var lid = n.LineageId?.Trim();
            if (string.IsNullOrWhiteSpace(lid) || lid.Length > 512)
                return (null, "每个节点必须提供 1–512 字符的稳定 lineageId");
            if (!seenLineages.Add(lid))
                return (null, $"清单中存在重复的 lineageId：{lid}");
        }

        var existingEntries = await _db.DocumentEntries
            .Find(e => e.StoreId == store.Id)
            .ToListAsync(ct);

        var entryByLineage = new Dictionary<string, DocumentEntry>(StringComparer.Ordinal);
        foreach (var e in existingEntries)
        {
            var lid = ReadEntryLineage(e);
            if (!string.IsNullOrEmpty(lid) && !entryByLineage.ContainsKey(lid))
                entryByLineage[lid] = e;
        }

        // 批量预查现有条目的附件摘要与本人可秒传附件集合，避免 N+1 查询
        var existingAttIds = existingEntries
            .Where(e => !string.IsNullOrEmpty(e.AttachmentId))
            .Select(e => e.AttachmentId!)
            .Distinct()
            .ToList();
        var existingAttShaById = new Dictionary<string, string>(StringComparer.Ordinal);
        if (existingAttIds.Count > 0)
        {
            var atts = await _db.Attachments
                .Find(Builders<Attachment>.Filter.In(a => a.AttachmentId, existingAttIds))
                .Project(a => new { a.AttachmentId, a.Sha256 })
                .ToListAsync(ct);
            foreach (var a in atts)
            {
                if (!string.IsNullOrEmpty(a.Sha256))
                    existingAttShaById[a.AttachmentId] = a.Sha256.ToLowerInvariant();
            }
        }

        var incomingAttHashes = nodes
            .Select(n => n.AttachmentSha256?.Trim().ToLowerInvariant())
            .Where(h => !string.IsNullOrEmpty(h) && Hex64Regex.IsMatch(h))
            .Cast<string>()
            .Distinct()
            .ToList();

        var reusableUserHashes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (incomingAttHashes.Count > 0)
        {
            var ownedMatches = await _db.Attachments
                .Find(Builders<Attachment>.Filter.Eq(a => a.UploaderId, userId)
                      & Builders<Attachment>.Filter.In(a => a.Sha256, incomingAttHashes))
                .Project(a => new { a.Sha256, a.StorageKey })
                .ToListAsync(ct);
            foreach (var m in ownedMatches)
            {
                if (!string.IsNullOrEmpty(m.Sha256) && !string.IsNullOrEmpty(m.StorageKey))
                    reusableUserHashes.Add(m.Sha256);
            }
        }

        // 预读现有条目的正文哈希（若 metadata 未缓存则从 ParsedPrd 补算一次）
        var docIdsToLoad = existingEntries
            .Where(e => !e.IsFolder && !string.IsNullOrEmpty(e.DocumentId)
                        && (e.Metadata == null || !e.Metadata.ContainsKey(MetaContentSha256)))
            .Select(e => e.DocumentId!)
            .Distinct()
            .ToList();
        var docHashByDocId = new Dictionary<string, string>(StringComparer.Ordinal);
        if (docIdsToLoad.Count > 0)
        {
            var docs = await _db.Documents
                .Find(Builders<ParsedPrd>.Filter.In(d => d.Id, docIdsToLoad))
                .Project(d => new { d.Id, d.RawContent })
                .ToListAsync(ct);
            foreach (var d in docs)
            {
                docHashByDocId[d.Id] = ComputeNormalizedSha256(d.RawContent ?? string.Empty);
            }
        }

        var items = new List<SyncDiffItemResult>(nodes.Count);
        int skipCount = 0, createCount = 0, updateMetaCount = 0, uploadAttCount = 0, conflictCount = 0;

        foreach (var n in nodes)
        {
            var lid = n.LineageId!.Trim();
            var isFolder = string.Equals(n.Kind, "folder", StringComparison.OrdinalIgnoreCase);
            var reqAttSha = string.IsNullOrWhiteSpace(n.AttachmentSha256) ? null : n.AttachmentSha256.Trim().ToLowerInvariant();
            var reqContentSha = string.IsNullOrWhiteSpace(n.ContentSha256) ? null : n.ContentSha256.Trim().ToLowerInvariant();
            var canInstantReuse = reqAttSha != null && reusableUserHashes.Contains(reqAttSha);

            if (!entryByLineage.TryGetValue(lid, out var existing))
            {
                if (!isFolder && reqAttSha != null && !canInstantReuse)
                {
                    uploadAttCount++;
                    items.Add(new SyncDiffItemResult(lid, "upload_attachment", "新资产节点，需先执行分片上传", null, null, false));
                }
                else
                {
                    createCount++;
                    items.Add(new SyncDiffItemResult(lid, "create",
                        canInstantReuse ? "新节点（命中本人已有附件哈希，可直接秒传建节点）" : "新目录或文档节点",
                        null, null, canInstantReuse));
                }
                continue;
            }

            var currentToken = McpRevision.Token(existing.UpdatedAt);
            if (!string.IsNullOrWhiteSpace(n.BaseUpdatedAt)
                && McpRevision.Check(n.BaseUpdatedAt, existing.UpdatedAt) == RevisionCheck.Mismatch)
            {
                conflictCount++;
                items.Add(new SyncDiffItemResult(lid, "conflict", "云端节点在基准版本之后已被修改", existing.Id, currentToken, canInstantReuse));
                continue;
            }

            var existingParentLineage = ResolveParentLineage(existing, existingEntries);
            var reqParentLineage = string.IsNullOrWhiteSpace(n.ParentLineageId) ? null : n.ParentLineageId.Trim();
            var parentMatches = string.Equals(existingParentLineage ?? string.Empty, reqParentLineage ?? string.Empty, StringComparison.Ordinal);
            var titleMatches = string.IsNullOrWhiteSpace(n.Title)
                || string.Equals(existing.Title, n.Title.Trim(), StringComparison.Ordinal);

            if (isFolder)
            {
                if (existing.IsFolder && parentMatches && titleMatches)
                {
                    skipCount++;
                    items.Add(new SyncDiffItemResult(lid, "skip", "目录未变化", existing.Id, currentToken, false));
                }
                else
                {
                    updateMetaCount++;
                    items.Add(new SyncDiffItemResult(lid, "update_meta_or_content", "目录名称或层级变化", existing.Id, currentToken, false));
                }
                continue;
            }

            var existingAttSha = existing.Metadata?.GetValueOrDefault(MetaAttachmentSha256)
                ?? (existing.AttachmentId != null ? existingAttShaById.GetValueOrDefault(existing.AttachmentId) : null);
            var existingContentSha = existing.Metadata?.GetValueOrDefault(MetaContentSha256)
                ?? existing.Metadata?.GetValueOrDefault("peerSourceContentHash")
                ?? (existing.DocumentId != null ? docHashByDocId.GetValueOrDefault(existing.DocumentId) : null);

            if (reqAttSha != null && !string.Equals(reqAttSha, existingAttSha, StringComparison.OrdinalIgnoreCase))
            {
                if (canInstantReuse)
                {
                    updateMetaCount++;
                    items.Add(new SyncDiffItemResult(lid, "update_meta_or_content",
                        "附件版本已变更，但命中本人已有资产哈希，可直接调用节点同步绑定秒传",
                        existing.Id, currentToken, true));
                }
                else
                {
                    uploadAttCount++;
                    items.Add(new SyncDiffItemResult(lid, "upload_attachment", "附件哈希已变更，需上传新分片", existing.Id, currentToken, false));
                }
                continue;
            }

            var contentMatches = reqContentSha == null
                || string.Equals(reqContentSha, existingContentSha, StringComparison.OrdinalIgnoreCase);

            if (parentMatches && titleMatches && contentMatches)
            {
                skipCount++;
                items.Add(new SyncDiffItemResult(lid, "skip", "血缘、正文与附件摘要均一致", existing.Id, currentToken, canInstantReuse));
            }
            else
            {
                updateMetaCount++;
                items.Add(new SyncDiffItemResult(lid, "update_meta_or_content", "标题、目录层级或正文已更新", existing.Id, currentToken, canInstantReuse));
            }
        }

        var normalizedPlatform = string.IsNullOrWhiteSpace(sourcePlatform) ? null : sourcePlatform.Trim();
        var remoteOnly = existingEntries
            .Where(e =>
            {
                var lid = ReadEntryLineage(e);
                if (string.IsNullOrEmpty(lid) || seenLineages.Contains(lid)) return false;
                if (normalizedPlatform == null) return true;
                var entryPlatform = e.Metadata?.GetValueOrDefault(MetaSourcePlatform);
                return string.Equals(entryPlatform, normalizedPlatform, StringComparison.Ordinal);
            })
            .Select(e => ReadEntryLineage(e)!)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(x => x, StringComparer.Ordinal)
            .ToList();

        return (new SyncDiffResponse(
            store.Id,
            normalizedPlatform,
            nodes.Count,
            skipCount,
            createCount,
            updateMetaCount,
            uploadAttCount,
            conflictCount,
            items,
            remoteOnly), null);
    }

    // ======================================================================
    // 按血缘无损节点应用 + 失败关闭（Fail-Closed）权限映射
    // ======================================================================

    public sealed class ExternalPermissionInput
    {
        /// <summary>private（默认） / team / group / authenticated / public</summary>
        public string? Visibility { get; set; }
        /// <summary>外部团队名称或团队 ID 列表</summary>
        public List<string>? TeamIdentifiers { get; set; }
        /// <summary>外部协作者邮箱列表（仅匹配当前用户可管理的内部团队成员归属，不直接暴露给未知个人）</summary>
        public List<string>? PrincipalEmails { get; set; }
        /// <summary>仅当外部明确要求公开且经用户确认时为 true；缺少此项一律失败关闭保持私有。</summary>
        public bool ConfirmedPublicExposure { get; set; }
    }

    public sealed record PermissionMappingAudit(
        string RequestedVisibility,
        string AppliedVisibility,
        bool FailClosedDowngraded,
        string? DowngradeReason,
        IReadOnlyList<string> MappedTeamIds,
        IReadOnlyList<string> UnmappedPrincipals);

    public sealed class UpsertProtocolNodeRequest
    {
        public string? ParentLineageId { get; set; }
        /// <summary>folder / document / asset</summary>
        public string? Kind { get; set; }
        public string? Title { get; set; }
        public string? Summary { get; set; }
        public string? Content { get; set; }
        public string? ContentType { get; set; }
        public List<string>? Tags { get; set; }
        /// <summary>已完成分片上传的附件 ID，或留空由 AttachmentSha256 在本人资产内秒传绑定。</summary>
        public string? AttachmentId { get; set; }
        public string? AttachmentSha256 { get; set; }
        public string? SourcePlatform { get; set; }
        public string? ExpectedUpdatedAt { get; set; }
        public ExternalPermissionInput? PermissionMapping { get; set; }
    }

    public sealed record UpsertProtocolNodeOutcome(
        bool Success,
        int HttpStatus,
        string? ErrorCode,
        string? ErrorMessage,
        bool Created,
        DocumentEntry? Entry,
        PermissionMappingAudit? PermissionAudit);

    public async Task<UpsertProtocolNodeOutcome> UpsertProtocolNodeAsync(
        DocumentStore store,
        string lineageId,
        UpsertProtocolNodeRequest req,
        string userId,
        string? userDisplayName,
        CancellationToken ct)
    {
        var cleanLineage = (lineageId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(cleanLineage) || cleanLineage.Length > 512)
            return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "lineageId 长度必须在 1–512 字符之间", false, null, null);

        if (string.IsNullOrWhiteSpace(req?.Title))
            return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "节点 title 不能为空", false, null, null);

        var kind = (req.Kind ?? "document").Trim().ToLowerInvariant();
        if (kind is not ("folder" or "document" or "asset"))
            return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "kind 仅支持 folder、document 或 asset", false, null, null);

        if (!string.IsNullOrEmpty(req.Content) && req.Content.Length > 200_000)
            return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "单篇正文不能超过 200000 字", false, null, null);

        string? resolvedParentId = null;
        if (!string.IsNullOrWhiteSpace(req.ParentLineageId))
        {
            var parentEntry = await FindEntryByLineageAsync(store.Id, req.ParentLineageId.Trim(), req.SourcePlatform, ct);
            if (parentEntry == null || !parentEntry.IsFolder)
                return new UpsertProtocolNodeOutcome(false, 400, "PARENT_LINEAGE_NOT_FOUND",
                    $"父目录血缘「{req.ParentLineageId}」不存在或不是文件夹，请先按父前子后顺序同步目录节点", false, null, null);
            resolvedParentId = parentEntry.Id;
        }

        // 解析附件绑定（仅允许绑定当前用户自己上传的附件，阻断跨用户通过 attachmentId 或 sha256 越权挂接他人附件）
        Attachment? boundAttachment = null;
        if (!kind.Equals("folder", StringComparison.Ordinal))
        {
            if (!string.IsNullOrWhiteSpace(req.AttachmentId))
            {
                boundAttachment = await _db.Attachments
                    .Find(a => a.AttachmentId == req.AttachmentId.Trim() && a.UploaderId == userId)
                    .FirstOrDefaultAsync(ct);
                if (boundAttachment == null)
                    return new UpsertProtocolNodeOutcome(false, 404, "ATTACHMENT_NOT_OWNED",
                        "指定的 attachmentId 不存在或不属于当前用户", false, null, null);
            }
            else if (!string.IsNullOrWhiteSpace(req.AttachmentSha256))
            {
                var sha = req.AttachmentSha256.Trim().ToLowerInvariant();
                if (!Hex64Regex.IsMatch(sha))
                    return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "attachmentSha256 必须是 64 位十六进制字符串", false, null, null);

                var candidate = await _db.Attachments
                    .Find(a => a.UploaderId == userId && a.Sha256 == sha)
                    .SortByDescending(a => a.UploadedAt)
                    .FirstOrDefaultAsync(ct);
                if (candidate == null || string.IsNullOrWhiteSpace(candidate.StorageKey)
                    || !await _assetStorage.ExistsAsync(candidate.StorageKey, ct))
                {
                    return new UpsertProtocolNodeOutcome(false, 404, "ATTACHMENT_HASH_NOT_FOUND",
                        "当前用户资产中未找到该 SHA-256 对应的已存文件，请先走分片上传通道上传实体", false, null, null);
                }
                boundAttachment = candidate;
            }
        }

        // 执行失败关闭（Fail-Closed）权限映射
        PermissionMappingAudit? permAudit = null;
        if (req.PermissionMapping != null)
        {
            permAudit = await ApplyFailClosedPermissionMappingAsync(store, userId, req.PermissionMapping, ct);
        }

        var existing = await FindEntryByLineageAsync(store.Id, cleanLineage, req.SourcePlatform, ct);
        var now = DateTime.UtcNow;

        if (existing != null && !string.IsNullOrWhiteSpace(req.ExpectedUpdatedAt))
        {
            var check = McpRevision.Check(req.ExpectedUpdatedAt, existing.UpdatedAt);
            if (check == RevisionCheck.Unparsable)
                return new UpsertProtocolNodeOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "expectedUpdatedAt 版本令牌格式无效", false, null, permAudit);
            if (check == RevisionCheck.Mismatch)
                return new UpsertProtocolNodeOutcome(false, 409, "ENTRY_CHANGED_SINCE_READ",
                    "云端节点在基准版本之后已被修改，未覆盖对方内容，请先重新读取或比对", false, null, permAudit);
        }

        if (kind == "folder")
        {
            if (existing != null)
            {
                if (!existing.IsFolder)
                    return new UpsertProtocolNodeOutcome(false, 409, "KIND_MISMATCH", "该 lineageId 已存在且不是文件夹，禁止跨类型覆盖", false, null, permAudit);

                var updatedFolder = await _db.DocumentEntries.FindOneAndUpdateAsync<DocumentEntry>(
                    e => e.Id == existing.Id && e.StoreId == store.Id,
                    Builders<DocumentEntry>.Update
                        .Set(e => e.Title, req.Title.Trim())
                        .Set(e => e.ParentId, resolvedParentId)
                        .Set(e => e.UpdatedBy, userId)
                        .Set(e => e.UpdatedByName, userDisplayName)
                        .Set(e => e.UpdatedAt, now),
                    new FindOneAndUpdateOptions<DocumentEntry> { ReturnDocument = ReturnDocument.After },
                    CancellationToken.None);
                return new UpsertProtocolNodeOutcome(true, 200, null, null, false, updatedFolder ?? existing, permAudit);
            }

            var folderMeta = BuildProtocolMetadata(null, cleanLineage, req.SourcePlatform, null, null);
            var folder = new DocumentEntry
            {
                StoreId = store.Id,
                ParentId = resolvedParentId,
                IsFolder = true,
                Title = req.Title.Trim(),
                Summary = req.Summary?.Trim(),
                SourceType = DocumentSourceType.Upload,
                ContentType = "application/x-directory",
                Tags = req.Tags ?? new List<string>(),
                Metadata = folderMeta,
                CreatedBy = userId,
                CreatedByName = userDisplayName,
                UpdatedBy = userId,
                UpdatedByName = userDisplayName,
                CreatedAt = now,
                UpdatedAt = now,
                LastChangedAt = now,
            };
            await _db.DocumentEntries.InsertOneAsync(folder, cancellationToken: CancellationToken.None);
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == store.Id,
                Builders<DocumentStore>.Update.Inc(s => s.DocumentCount, 1).Set(s => s.UpdatedAt, now),
                cancellationToken: CancellationToken.None);
            return new UpsertProtocolNodeOutcome(true, 200, null, null, true, folder, permAudit);
        }

        // 文档或资产节点
        var bodyText = req.Content ?? boundAttachment?.ExtractedText;
        var contentSha = !string.IsNullOrEmpty(req.Content) ? ComputeNormalizedSha256(req.Content) : null;
        var attSha = boundAttachment?.Sha256;
        var resolvedMime = !string.IsNullOrWhiteSpace(req.ContentType)
            ? req.ContentType.Trim()
            : boundAttachment?.MimeType ?? "text/markdown";

        if (existing != null)
        {
            if (existing.IsFolder)
                return new UpsertProtocolNodeOutcome(false, 409, "KIND_MISMATCH", "该 lineageId 已存在且是文件夹，禁止用文件覆盖目录", false, null, permAudit);

            var mergedMeta = BuildProtocolMetadata(existing.Metadata, cleanLineage, req.SourcePlatform, contentSha, attSha);
            var attachmentReplaced = boundAttachment != null
                && !string.Equals(existing.AttachmentId, boundAttachment.AttachmentId, StringComparison.Ordinal);

            if (!string.IsNullOrEmpty(req.Content))
            {
                var writeRes = await _entryContentWriter.WriteAsync(
                    existing,
                    store,
                    req.Content,
                    userId,
                    userDisplayName,
                    DocumentVersionSource.Edit,
                    contentTypeOverride: resolvedMime,
                    expectedUpdatedAt: existing.UpdatedAt,
                    derivedStateMetadataKey: "kbpDerivedState");

                if (writeRes.Conflicted)
                    return new UpsertProtocolNodeOutcome(false, 409, "ENTRY_CHANGED_SINCE_READ", "写入期间节点发生并发更新，请重读后重试", false, null, permAudit);
            }

            string? replacedDocId = null;
            string? replacedContentIndex = null;
            string? replacedAutoSummary = null;
            if (string.IsNullOrEmpty(req.Content) && attachmentReplaced)
            {
                if (!string.IsNullOrWhiteSpace(boundAttachment!.ExtractedText))
                {
                    var extracted = boundAttachment.ExtractedText;
                    var parsed = await _documentService.ParseAsync(extracted);
                    parsed.Title = req.Title.Trim();
                    await _documentService.SaveAsync(parsed);
                    replacedDocId = parsed.Id;
                    replacedContentIndex = extracted.Length > 2000 ? extracted[..2000].Trim() : extracted.Trim();
                    replacedAutoSummary = extracted.Length > 200 ? extracted[..200].Trim() : extracted.Trim();
                }
            }

            var upd = Builders<DocumentEntry>.Update
                .Set(e => e.Title, req.Title.Trim())
                .Set(e => e.ParentId, resolvedParentId)
                .Set(e => e.ContentType, resolvedMime)
                .Set(e => e.Metadata, mergedMeta)
                .Set(e => e.UpdatedBy, userId)
                .Set(e => e.UpdatedByName, userDisplayName)
                .Set(e => e.UpdatedAt, DateTime.UtcNow);
            if (req.Summary != null)
            {
                upd = upd.Set(e => e.Summary, req.Summary.Trim());
            }
            else if (string.IsNullOrEmpty(req.Content) && attachmentReplaced)
            {
                upd = upd.Set(e => e.Summary, replacedAutoSummary);
            }
            if (req.Tags != null) upd = upd.Set(e => e.Tags, req.Tags);
            if (boundAttachment != null)
            {
                upd = upd
                    .Set(e => e.AttachmentId, boundAttachment.AttachmentId)
                    .Set(e => e.FileSize, boundAttachment.Size);
            }
            if (string.IsNullOrEmpty(req.Content) && attachmentReplaced)
            {
                upd = upd
                    .Set(e => e.DocumentId, replacedDocId)
                    .Set(e => e.ContentIndex, replacedContentIndex);
            }

            var reloaded = await _db.DocumentEntries.FindOneAndUpdateAsync<DocumentEntry>(
                e => e.Id == existing.Id && e.StoreId == store.Id,
                upd,
                new FindOneAndUpdateOptions<DocumentEntry> { ReturnDocument = ReturnDocument.After },
                CancellationToken.None);
            return new UpsertProtocolNodeOutcome(true, 200, null, null, false, reloaded ?? existing, permAudit);
        }

        // 新建文档或资产节点
        string? newDocId = null;
        if (!string.IsNullOrWhiteSpace(bodyText))
        {
            var parsed = await _documentService.ParseAsync(bodyText);
            parsed.Title = req.Title.Trim();
            await _documentService.SaveAsync(parsed);
            newDocId = parsed.Id;
        }

        var newEntry = new DocumentEntry
        {
            StoreId = store.Id,
            ParentId = resolvedParentId,
            IsFolder = false,
            Title = req.Title.Trim(),
            Summary = !string.IsNullOrWhiteSpace(req.Summary)
                ? req.Summary.Trim()
                : (bodyText?.Length > 200 ? bodyText[..200].Trim() : bodyText?.Trim()),
            DocumentId = newDocId,
            AttachmentId = boundAttachment?.AttachmentId,
            SourceType = DocumentSourceType.Upload,
            ContentType = resolvedMime,
            FileSize = boundAttachment?.Size ?? (req.Content != null ? Encoding.UTF8.GetByteCount(req.Content) : 0),
            Tags = req.Tags ?? new List<string>(),
            Metadata = BuildProtocolMetadata(null, cleanLineage, req.SourcePlatform, contentSha, attSha),
            ContentIndex = bodyText?.Length > 2000 ? bodyText[..2000].Trim() : bodyText?.Trim(),
            CreatedBy = userId,
            CreatedByName = userDisplayName,
            UpdatedBy = userId,
            UpdatedByName = userDisplayName,
            CreatedAt = now,
            UpdatedAt = now,
            LastChangedAt = now,
        };

        await _db.DocumentEntries.InsertOneAsync(newEntry, cancellationToken: CancellationToken.None);
        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == store.Id,
            Builders<DocumentStore>.Update.Inc(s => s.DocumentCount, 1).Set(s => s.UpdatedAt, now),
            cancellationToken: CancellationToken.None);

        if (!string.IsNullOrWhiteSpace(req.Content))
        {
            await _mentions.ResyncDocumentMentionsAsync(store.Id, newEntry.Id, req.Content);
        }

        return new UpsertProtocolNodeOutcome(true, 200, null, null, true, newEntry, permAudit);
    }

    /// <summary>
    /// 失败关闭（Fail-Closed）权限映射：
    /// 1. 仅可映射到当前用户自己所属的内部团队（防枚举他人团队 ID 投毒）。
    /// 2. 未命中的团队名/邮箱一律不放宽权限，记录到 UnmappedPrincipals。
    /// 3. 请求 public 但未传 ConfirmedPublicExposure=true 时，强制保持私有并标注降级原因。
    /// </summary>
    public async Task<PermissionMappingAudit> ApplyFailClosedPermissionMappingAsync(
        DocumentStore store,
        string ownerUserId,
        ExternalPermissionInput input,
        CancellationToken ct)
    {
        var requested = (input.Visibility ?? "private").Trim().ToLowerInvariant();
        var unmapped = new List<string>();
        var mappedTeamIds = new HashSet<string>(StringComparer.Ordinal);

        if (requested is "team" or "group")
        {
            var myTeamIds = await _teams.GetMyTeamIdsAsync(ownerUserId, ct);
            var myTeams = myTeamIds.Count == 0
                ? new List<Team>()
                : await _db.Teams.Find(Builders<Team>.Filter.In(t => t.Id, myTeamIds)).ToListAsync(ct);

            foreach (var rawTeam in input.TeamIdentifiers ?? Enumerable.Empty<string>())
            {
                var token = rawTeam?.Trim();
                if (string.IsNullOrEmpty(token)) continue;
                var hit = myTeams.FirstOrDefault(t =>
                    string.Equals(t.Id, token, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(t.Name, token, StringComparison.OrdinalIgnoreCase));
                if (hit != null) mappedTeamIds.Add(hit.Id);
                else unmapped.Add($"team:{token}");
            }

            foreach (var rawEmail in input.PrincipalEmails ?? Enumerable.Empty<string>())
            {
                var email = rawEmail?.Trim();
                if (string.IsNullOrEmpty(email)) continue;
                unmapped.Add($"email:{email}（个人邮箱不自动放大为整库共享，请改用团队标识或单篇受控分享链）");
            }

            if (mappedTeamIds.Count > 0)
            {
                var unionTeams = store.SharedTeamIds.Union(mappedTeamIds, StringComparer.Ordinal).ToList();
                await _db.DocumentStores.UpdateOneAsync(
                    s => s.Id == store.Id && s.OwnerId == ownerUserId,
                    Builders<DocumentStore>.Update
                        .Set(s => s.SharedTeamIds, unionTeams)
                        .Set(s => s.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: CancellationToken.None);
                store.SharedTeamIds = unionTeams;
                return new PermissionMappingAudit(requested, "team", unmapped.Count > 0,
                    unmapped.Count > 0 ? "部分外部主体未匹配到您所属的内部团队，未匹配项已按最小权限忽略" : null,
                    mappedTeamIds.ToList(), unmapped);
            }

            return new PermissionMappingAudit(requested, "private", true,
                "外部团队或主体均未匹配到您所属的内部团队，已失败关闭保持私有",
                Array.Empty<string>(), unmapped);
        }

        if (requested == "public")
        {
            if (!input.ConfirmedPublicExposure)
            {
                return new PermissionMappingAudit(requested, store.IsPublic ? "public" : "private", !store.IsPublic,
                    "外部请求公开，但缺少 confirmedPublicExposure=true 显式确认，已失败关闭保持当前私有边界",
                    Array.Empty<string>(), unmapped);
            }

            if (!store.IsPublic)
            {
                await _db.DocumentStores.UpdateOneAsync(
                    s => s.Id == store.Id && s.OwnerId == ownerUserId,
                    Builders<DocumentStore>.Update
                        .Set(s => s.IsPublic, true)
                        .Set(s => s.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: CancellationToken.None);
                store.IsPublic = true;
            }
            return new PermissionMappingAudit(requested, "public", false, null, Array.Empty<string>(), unmapped);
        }

        if (requested == "authenticated")
        {
            return new PermissionMappingAudit(requested, "private", true,
                "知识库本体不支持全站默认公开给所有登录用户，已保持库私有；如需仅登录用户可读，请创建 accessLevel=authenticated 的受控分享链",
                Array.Empty<string>(), unmapped);
        }

        var unknownVisibility = requested != "private";
        return new PermissionMappingAudit(requested, "private", unknownVisibility,
            unknownVisibility ? $"未识别的外部可见性「{requested}」，已失败关闭降为 private" : null,
            Array.Empty<string>(), unmapped);
    }

    internal static string? ReadEntryLineage(DocumentEntry entry)
    {
        if (entry.Metadata == null) return null;
        if (entry.Metadata.TryGetValue(MetaLineageId, out var kbp) && !string.IsNullOrWhiteSpace(kbp))
            return kbp;
        if (entry.Metadata.TryGetValue("syncLineageId", out var sync) && !string.IsNullOrWhiteSpace(sync))
            return sync;
        if (entry.Metadata.TryGetValue(DocumentStorePublisherPolicy.SourceIdKey, out var pub) && !string.IsNullOrWhiteSpace(pub))
            return pub;
        return null;
    }

    private static string? ResolveParentLineage(DocumentEntry entry, IReadOnlyList<DocumentEntry> allEntries)
    {
        if (string.IsNullOrEmpty(entry.ParentId)) return null;
        var parent = allEntries.FirstOrDefault(x => x.Id == entry.ParentId);
        return parent == null ? null : ReadEntryLineage(parent);
    }

    private async Task<DocumentEntry?> FindEntryByLineageAsync(
        string storeId,
        string lineageId,
        string? sourcePlatform,
        CancellationToken ct)
    {
        var b = Builders<DocumentEntry>.Filter;
        var lineageFilter = b.Or(
            b.Eq($"Metadata.{MetaLineageId}", lineageId),
            b.Eq("Metadata.syncLineageId", lineageId));
        var candidates = await _db.DocumentEntries
            .Find(b.And(b.Eq(e => e.StoreId, storeId), lineageFilter))
            .ToListAsync(ct);
        if (candidates.Count == 0) return null;
        if (!string.IsNullOrWhiteSpace(sourcePlatform))
        {
            var exact = candidates.FirstOrDefault(c =>
                c.Metadata != null
                && c.Metadata.TryGetValue(MetaSourcePlatform, out var sp)
                && string.Equals(sp, sourcePlatform.Trim(), StringComparison.Ordinal));
            if (exact != null) return exact;
        }
        return candidates[0];
    }

    private static Dictionary<string, string> BuildProtocolMetadata(
        Dictionary<string, string>? baseMeta,
        string lineageId,
        string? sourcePlatform,
        string? contentSha256,
        string? attachmentSha256)
    {
        var meta = baseMeta != null
            ? new Dictionary<string, string>(baseMeta)
            : new Dictionary<string, string>();
        meta[MetaLineageId] = lineageId;
        meta["syncLineageId"] = lineageId;
        if (!string.IsNullOrWhiteSpace(sourcePlatform))
            meta[MetaSourcePlatform] = sourcePlatform.Trim();
        if (!string.IsNullOrWhiteSpace(contentSha256))
        {
            meta[MetaContentSha256] = contentSha256;
            meta["peerSourceContentHash"] = contentSha256;
        }
        if (!string.IsNullOrWhiteSpace(attachmentSha256))
            meta[MetaAttachmentSha256] = attachmentSha256;
        return meta;
    }

    public static string ComputeNormalizedSha256(string content)
    {
        var normalized = (content ?? string.Empty).Replace("\r\n", "\n");
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(normalized));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }
}
