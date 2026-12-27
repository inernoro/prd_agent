using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using DocStoreServices = PrdAgent.Infrastructure.Services.DocumentStore;

namespace PrdAgent.Api.Services;

/// <summary>
/// 知识库开放协议（MAP-KBP v1）资产与传输核心服务。
/// 网页端与开放接口（含 MCP）共用同一套配额隔离、魔数校验、同户哈希秒传、流式分片落盘与安全流式下载逻辑。
/// </summary>
public sealed partial class DocumentStoreAssetProtocolService
{
    public const string ProtocolVersion = "map-kbp/1.0";
    public const int DefaultChunkBytes = 8 * 1024 * 1024;
    public const int MinChunkBytes = 64 * 1024;
    public const int MaxChunkBytes = 16 * 1024 * 1024;
    public const long MaxExtractableBytes = 20L * 1024 * 1024;
    public const long MaxLegacyByteFallbackBytes = 32L * 1024 * 1024;
    public const long DefaultMaxFileBytes = 2L * 1024 * 1024 * 1024;
    public const long DefaultUserQuotaBytes = 10L * 1024 * 1024 * 1024;
    public const int DefaultMaxConcurrentSessions = 3;

    public const string MetaLineageId = "kbpLineageId";
    public const string MetaSourcePlatform = "kbpSourcePlatform";
    public const string MetaAttachmentSha256 = "kbpAttachmentSha256";
    public const string MetaContentSha256 = "kbpContentSha256";

    private static readonly Regex Hex64Regex = new("^[0-9a-f]{64}$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(2);
    private static readonly TimeSpan CompletionLeaseDuration = TimeSpan.FromMinutes(10);

    private static readonly HashSet<string> ActiveScriptMimes = new(StringComparer.OrdinalIgnoreCase)
    {
        "text/html",
        "application/xhtml+xml",
        "image/svg+xml",
        "text/xml",
        "application/xml",
        "text/javascript",
        "application/javascript",
        "application/x-javascript",
    };

    private readonly MongoDbContext _db;
    private readonly IAssetStorage _assetStorage;
    private readonly IFileContentExtractor _fileContentExtractor;
    private readonly IDocumentService _documentService;
    private readonly EntryContentWriteService _entryContentWriter;
    private readonly DocStoreServices.MentionService _mentions;
    private readonly IEmbeddingService _embeddingService;
    private readonly ITeamService _teams;
    private readonly ISafeOutboundUrlValidator _urlValidator;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IConfiguration _config;
    private readonly ILogger<DocumentStoreAssetProtocolService> _logger;

    public DocumentStoreAssetProtocolService(
        MongoDbContext db,
        IAssetStorage assetStorage,
        IFileContentExtractor fileContentExtractor,
        IDocumentService documentService,
        EntryContentWriteService entryContentWriter,
        DocStoreServices.MentionService mentions,
        IEmbeddingService embeddingService,
        ITeamService teams,
        ISafeOutboundUrlValidator urlValidator,
        IHttpClientFactory httpClientFactory,
        IConfiguration config,
        ILogger<DocumentStoreAssetProtocolService> logger)
    {
        _db = db;
        _assetStorage = assetStorage;
        _fileContentExtractor = fileContentExtractor;
        _documentService = documentService;
        _entryContentWriter = entryContentWriter;
        _mentions = mentions;
        _embeddingService = embeddingService;
        _teams = teams;
        _urlValidator = urlValidator;
        _httpClientFactory = httpClientFactory;
        _config = config;
        _logger = logger;
    }

    public long MaxFileBytes => Math.Max(1024 * 1024, _config.GetValue("KnowledgeBaseProtocol:MaxFileBytes", DefaultMaxFileBytes));
    public long UserQuotaBytes => Math.Max(MaxFileBytes, _config.GetValue("KnowledgeBaseProtocol:UserQuotaBytes", DefaultUserQuotaBytes));
    public int MaxConcurrentSessions => Math.Clamp(_config.GetValue("KnowledgeBaseProtocol:MaxConcurrentUploadSessions", DefaultMaxConcurrentSessions), 1, 20);

    public sealed record QuotaSnapshot(
        long UsedBytes,
        long ReservedInFlightBytes,
        long QuotaBytes,
        long RemainingBytes,
        int ActiveSessions,
        int MaxConcurrentSessions);

    public async Task<QuotaSnapshot> GetQuotaSnapshotAsync(string userId, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var ownedStoreIds = await _db.DocumentStores
            .Find(s => s.OwnerId == userId)
            .Project(s => s.Id)
            .ToListAsync(ct);

        long usedBytes = 0;
        if (ownedStoreIds.Count > 0)
        {
            var agg = await _db.DocumentEntries.Aggregate()
                .Match(Builders<DocumentEntry>.Filter.In(e => e.StoreId, ownedStoreIds)
                       & Builders<DocumentEntry>.Filter.Gt(e => e.FileSize, 0))
                .Group(new BsonDocument
                {
                    { "_id", BsonNull.Value },
                    { "total", new BsonDocument("$sum", "$FileSize") },
                })
                .FirstOrDefaultAsync(ct);
            if (agg != null && agg.TryGetValue("total", out var totalVal) && totalVal.IsNumeric)
                usedBytes = totalVal.ToInt64();
        }

        var activeFilter = Builders<DocumentStoreUploadSession>.Filter.Eq(s => s.OwnerUserId, userId)
            & Builders<DocumentStoreUploadSession>.Filter.In(s => s.Status, new[]
            {
                DocumentStoreUploadSessionStatus.Uploading,
                DocumentStoreUploadSessionStatus.Completing,
            })
            & Builders<DocumentStoreUploadSession>.Filter.Gt(s => s.ExpiresAt, now);

        var activeSessions = await _db.DocumentStoreUploadSessions
            .Find(activeFilter)
            .Project(s => new { s.Id, s.TotalBytes })
            .ToListAsync(ct);

        var reservedBytes = activeSessions.Sum(s => Math.Max(0L, s.TotalBytes));
        var quota = UserQuotaBytes;
        var remaining = Math.Max(0L, quota - usedBytes - reservedBytes);
        return new QuotaSnapshot(usedBytes, reservedBytes, quota, remaining, activeSessions.Count, MaxConcurrentSessions);
    }

    public static string SanitizeFileName(string? rawFileName)
    {
        var cleaned = (rawFileName ?? string.Empty).Replace('\\', '/').Trim();
        var leaf = Path.GetFileName(cleaned);
        if (string.IsNullOrWhiteSpace(leaf)) return string.Empty;
        var sb = new StringBuilder(leaf.Length);
        foreach (var ch in leaf)
        {
            if (char.IsControl(ch) || ch is '/' or '\\' or '\0') continue;
            sb.Append(ch);
        }
        var result = sb.ToString().Trim();
        if (result is "." or "..") return string.Empty;
        return result.Length > 200 ? result[..200] : result;
    }

    public static string InferAndNormalizeMime(string? declaredMime, string fileName)
    {
        var ext = Path.GetExtension(fileName ?? string.Empty).ToLowerInvariant();
        var byExt = ext switch
        {
            ".pdf" => "application/pdf",
            ".md" or ".markdown" => "text/markdown",
            ".txt" or ".log" => "text/plain",
            ".rtf" => "application/rtf",
            ".epub" => "application/epub+zip",
            ".csv" => "text/csv",
            ".tsv" => "text/tab-separated-values",
            ".json" => "application/json",
            ".jsonl" or ".ndjson" => "application/x-ndjson",
            ".xml" => "application/xml",
            ".yaml" or ".yml" => "application/x-yaml",
            ".parquet" => "application/vnd.apache.parquet",
            ".html" or ".htm" => "text/html",
            ".doc" => "application/msword",
            ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xls" => "application/vnd.ms-excel",
            ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".ppt" => "application/vnd.ms-powerpoint",
            ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".svg" => "image/svg+xml",
            ".bmp" => "image/bmp",
            ".ico" => "image/x-icon",
            ".avif" => "image/avif",
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            ".m4a" => "audio/mp4",
            ".aac" => "audio/aac",
            ".ogg" => "audio/ogg",
            ".flac" => "audio/flac",
            ".opus" => "audio/opus",
            ".mp4" => "video/mp4",
            ".webm" => "video/webm",
            ".mov" => "video/quicktime",
            ".mkv" => "video/x-matroska",
            ".zip" => "application/zip",
            ".tar" => "application/x-tar",
            ".gz" or ".tgz" => "application/gzip",
            ".7z" => "application/x-7z-compressed",
            ".drawio" => "application/vnd.jgraph.mxfile",
            ".xmind" => "application/vnd.xmind.workbook",
            _ => null,
        };

        var trimmed = (declaredMime ?? string.Empty).Split(';')[0].Trim().ToLowerInvariant();
        if (!string.IsNullOrEmpty(byExt))
            return byExt;
        if (string.IsNullOrWhiteSpace(trimmed) || !trimmed.Contains('/'))
            return "application/octet-stream";
        return trimmed;
    }

    public static bool IsActiveScriptMime(string? mime)
        => !string.IsNullOrWhiteSpace(mime) && ActiveScriptMimes.Contains(mime.Split(';')[0].Trim());

    /// <summary>
    /// 首个分片魔数校验：声明为特定结构化格式（PDF / PNG / JPEG / GIF / WebP / ZIP-Office / GZIP / 7z）时，
    /// 文件头必须与真实魔数一致，防止伪造后缀或上传损坏空壳。
    /// </summary>
    public static string? ValidateFirstChunkMagicBytes(ReadOnlySpan<byte> header, string mime, string fileName)
    {
        if (header.Length == 0)
            return "文件内容为空";

        var ext = Path.GetExtension(fileName ?? string.Empty).ToLowerInvariant();
        if (mime == "application/pdf")
        {
            if (header.Length < 5 || !header[..5].SequenceEqual("%PDF-"u8))
                return "文件头不是有效的 PDF 格式（缺少 %PDF- 标识）";
        }
        else if (mime == "image/png")
        {
            if (header.Length < 8 || !header[..8].SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }))
                return "文件头不是有效的 PNG 图片";
        }
        else if (mime == "image/jpeg")
        {
            if (header.Length < 3 || header[0] != 0xFF || header[1] != 0xD8 || header[2] != 0xFF)
                return "文件头不是有效的 JPEG 图片";
        }
        else if (mime == "image/gif")
        {
            if (header.Length < 6 || (!header[..6].SequenceEqual("GIF87a"u8) && !header[..6].SequenceEqual("GIF89a"u8)))
                return "文件头不是有效的 GIF 图片";
        }
        else if (mime == "image/webp")
        {
            if (header.Length < 12 || !header[..4].SequenceEqual("RIFF"u8) || !header.Slice(8, 4).SequenceEqual("WEBP"u8))
                return "文件头不是有效的 WebP 图片";
        }
        else if (mime == "application/zip"
                 || ext is ".docx" or ".xlsx" or ".pptx" or ".epub" or ".xmind")
        {
            if (header.Length < 4
                || header[0] != 0x50 || header[1] != 0x4B
                || !((header[2] == 0x03 && header[3] == 0x04) || (header[2] == 0x05 && header[3] == 0x06)))
                return "文件头不是有效的 ZIP / Office 容器格式";
        }
        else if (mime == "application/gzip")
        {
            if (header.Length < 2 || header[0] != 0x1F || header[1] != 0x8B)
                return "文件头不是有效的 GZIP 归档格式";
        }
        else if (mime == "application/x-7z-compressed")
        {
            if (header.Length < 6 || !header[..6].SequenceEqual(new byte[] { 0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C }))
                return "文件头不是有效的 7z 归档格式";
        }

        return null;
    }

    public sealed record InitUploadInput(
        DocumentStore Store,
        string UserId,
        string? UserDisplayName,
        string? UserAvatarFileName,
        string FileName,
        string? ContentType,
        long TotalBytes,
        string? Sha256,
        int? PreferredChunkBytes,
        string? ParentId,
        string? Title,
        string? Summary,
        List<string>? Tags,
        string? LineageId,
        string? SourcePlatform,
        string? IdempotencyKey);

    public sealed record InitUploadOutcome(
        bool Success,
        int HttpStatus,
        string? ErrorCode,
        string? ErrorMessage,
        bool InstantMatched,
        bool Deduplicated,
        DocumentStoreUploadSession? Session,
        DocumentEntry? Entry,
        Attachment? Attachment);

    public async Task<InitUploadOutcome> InitUploadAsync(InitUploadInput input, CancellationToken ct)
    {
        var safeFileName = SanitizeFileName(input.FileName);
        if (string.IsNullOrWhiteSpace(safeFileName))
            return FailInit(400, ErrorCodes.INVALID_FORMAT, "文件名不能为空或包含非法路径字符");

        if (input.TotalBytes <= 0)
            return FailInit(400, ErrorCodes.INVALID_FORMAT, "文件大小必须大于 0 字节");

        if (input.TotalBytes > MaxFileBytes)
            return FailInit(400, "FILE_TOO_LARGE",
                $"文件体积（{FormatBytes(input.TotalBytes)}）超过单文件上限（{FormatBytes(MaxFileBytes)}）");

        string? normalizedSha = null;
        if (!string.IsNullOrWhiteSpace(input.Sha256))
        {
            var candidate = input.Sha256.Trim().ToLowerInvariant();
            if (!Hex64Regex.IsMatch(candidate))
                return FailInit(400, ErrorCodes.INVALID_FORMAT, "sha256 必须是 64 位十六进制字符串");
            normalizedSha = candidate;
        }

        if (!string.IsNullOrWhiteSpace(input.ParentId))
        {
            var parent = await _db.DocumentEntries.Find(e => e.Id == input.ParentId).FirstOrDefaultAsync(ct);
            if (parent == null || parent.StoreId != input.Store.Id || !parent.IsFolder)
                return FailInit(400, ErrorCodes.INVALID_FORMAT, "parentId 必须是当前知识库内已存在的文件夹");
        }

        // 1. 幂等会话复用（重试同一个 clientRequestId 时不重复占槽或重复创建条目）
        if (!string.IsNullOrWhiteSpace(input.IdempotencyKey))
        {
            var existingSession = await _db.DocumentStoreUploadSessions
                .Find(s => s.OwnerUserId == input.UserId && s.IdempotencyKey == input.IdempotencyKey)
                .FirstOrDefaultAsync(ct);
            if (existingSession != null)
            {
                if (existingSession.Status == DocumentStoreUploadSessionStatus.Completed
                    && !string.IsNullOrEmpty(existingSession.ResultEntryId))
                {
                    var doneEntry = await _db.DocumentEntries
                        .Find(e => e.Id == existingSession.ResultEntryId)
                        .FirstOrDefaultAsync(ct);
                    var doneAtt = string.IsNullOrEmpty(existingSession.ResultAttachmentId)
                        ? null
                        : await _db.Attachments.Find(a => a.AttachmentId == existingSession.ResultAttachmentId).FirstOrDefaultAsync(ct);
                    if (doneEntry != null)
                        return new InitUploadOutcome(true, 200, null, null, false, true, existingSession, doneEntry, doneAtt);
                }
                if (existingSession.Status is DocumentStoreUploadSessionStatus.Uploading or DocumentStoreUploadSessionStatus.Completing
                    && existingSession.ExpiresAt > DateTime.UtcNow)
                {
                    return new InitUploadOutcome(true, 200, null, null, false, true, existingSession, null, null);
                }
            }
        }

        var mime = InferAndNormalizeMime(input.ContentType, safeFileName);
        var quota = await GetQuotaSnapshotAsync(input.UserId, ct);

        // 2. 同用户安全秒传（严禁跨用户匹配，仅复用当前用户自己上传且底层存储确认完好的资产）
        if (normalizedSha != null)
        {
            if (input.TotalBytes > quota.RemainingBytes)
                return FailInit(429, "STORAGE_QUOTA_EXCEEDED",
                    $"知识库存储配额不足：本次需要 {FormatBytes(input.TotalBytes)}，剩余可用 {FormatBytes(quota.RemainingBytes)}（总额度 {FormatBytes(quota.QuotaBytes)}）");

            var sameOwnerCandidate = await _db.Attachments
                .Find(a => a.UploaderId == input.UserId && a.Sha256 == normalizedSha && a.Size == input.TotalBytes)
                .SortByDescending(a => a.UploadedAt)
                .FirstOrDefaultAsync(ct);

            if (sameOwnerCandidate != null
                && !string.IsNullOrWhiteSpace(sameOwnerCandidate.StorageKey)
                && await _assetStorage.ExistsAsync(sameOwnerCandidate.StorageKey, ct))
            {
                var (entry, clonedAtt) = await CreateOrUpsertAssetEntryAsync(
                    input.Store,
                    input.UserId,
                    input.UserDisplayName,
                    input.UserAvatarFileName,
                    safeFileName,
                    mime,
                    input.TotalBytes,
                    normalizedSha,
                    sameOwnerCandidate.StorageKey,
                    sameOwnerCandidate.Url,
                    sameOwnerCandidate.ExtractedText,
                    input.ParentId,
                    input.Title,
                    input.Summary,
                    input.Tags,
                    input.LineageId,
                    input.SourcePlatform,
                    deterministicSeed: input.IdempotencyKey);

                return new InitUploadOutcome(true, 200, null, null, true, false, null, entry, clonedAtt);
            }
        }

        // 3. 配额与并发会话把关（防单个用户的海量上传任务挤占共享资源）
        if (quota.ActiveSessions >= quota.MaxConcurrentSessions)
            return FailInit(429, "UPLOAD_CONCURRENCY_EXCEEDED",
                $"当前已有 {quota.ActiveSessions} 个进行中的分片上传会话（上限 {quota.MaxConcurrentSessions} 个），请先完成或取消已有上传后再试");

        if (input.TotalBytes > quota.RemainingBytes)
            return FailInit(429, "STORAGE_QUOTA_EXCEEDED",
                $"知识库存储配额不足：本次需要 {FormatBytes(input.TotalBytes)}，剩余可用 {FormatBytes(quota.RemainingBytes)}（总额度 {FormatBytes(quota.QuotaBytes)}）");

        var chunkSize = input.PreferredChunkBytes.HasValue
            ? Math.Clamp(input.PreferredChunkBytes.Value, MinChunkBytes, MaxChunkBytes)
            : DefaultChunkBytes;
        var totalChunks = (int)((input.TotalBytes + chunkSize - 1) / chunkSize);

        var now = DateTime.UtcNow;
        var session = new DocumentStoreUploadSession
        {
            StoreId = input.Store.Id,
            OwnerUserId = input.UserId,
            OwnerDisplayName = input.UserDisplayName,
            OwnerAvatarFileName = input.UserAvatarFileName,
            ParentId = string.IsNullOrWhiteSpace(input.ParentId) ? null : input.ParentId,
            LineageId = string.IsNullOrWhiteSpace(input.LineageId) ? null : input.LineageId.Trim(),
            SourcePlatform = string.IsNullOrWhiteSpace(input.SourcePlatform) ? null : input.SourcePlatform.Trim(),
            FileName = safeFileName,
            Title = string.IsNullOrWhiteSpace(input.Title) ? null : input.Title.Trim(),
            Summary = string.IsNullOrWhiteSpace(input.Summary) ? null : input.Summary.Trim(),
            Tags = input.Tags ?? new List<string>(),
            MimeType = mime,
            TotalBytes = input.TotalBytes,
            ExpectedSha256 = normalizedSha,
            ChunkSizeBytes = chunkSize,
            TotalChunks = totalChunks,
            Status = DocumentStoreUploadSessionStatus.Uploading,
            IdempotencyKey = input.IdempotencyKey,
            CreatedAt = now,
            UpdatedAt = now,
            ExpiresAt = now.Add(SessionLifetime),
        };

        await _db.DocumentStoreUploadSessions.InsertOneAsync(session, cancellationToken: CancellationToken.None);
        return new InitUploadOutcome(true, 200, null, null, false, false, session, null, null);
    }

    private static InitUploadOutcome FailInit(int status, string code, string message)
        => new(false, status, code, message, false, false, null, null, null);

    public async Task<DocumentStoreUploadSession?> GetSessionForOwnerAsync(string sessionId, string userId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(userId))
            return null;
        return await _db.DocumentStoreUploadSessions
            .Find(s => s.Id == sessionId && s.OwnerUserId == userId)
            .FirstOrDefaultAsync(ct);
    }

    public sealed record UploadChunkOutcome(
        bool Success,
        int HttpStatus,
        string? ErrorCode,
        string? ErrorMessage,
        DocumentStoreUploadedChunk? Chunk,
        int ReceivedChunks,
        int TotalChunks);

    public async Task<UploadChunkOutcome> UploadChunkAsync(
        string sessionId,
        string userId,
        int chunkIndex,
        Stream bodyStream,
        long contentLength,
        string? expectedChunkSha256,
        CancellationToken ct)
    {
        var session = await GetSessionForOwnerAsync(sessionId, userId, ct);
        if (session == null)
            return new UploadChunkOutcome(false, 404, ErrorCodes.NOT_FOUND, "上传会话不存在", null, 0, 0);

        if (session.Status == DocumentStoreUploadSessionStatus.Completed)
            return new UploadChunkOutcome(false, 409, "SESSION_ALREADY_COMPLETED", "该上传会话已完成定稿", null, session.TotalChunks, session.TotalChunks);

        if (session.Status != DocumentStoreUploadSessionStatus.Uploading)
            return new UploadChunkOutcome(false, 409, "SESSION_NOT_UPLOADING", $"当前会话状态为 {session.Status}，无法继续上传分片", null, session.UploadedChunks.Count, session.TotalChunks);

        if (session.ExpiresAt <= DateTime.UtcNow)
            return new UploadChunkOutcome(false, 410, "SESSION_EXPIRED", "上传会话已过期，请重新初始化上传", null, session.UploadedChunks.Count, session.TotalChunks);

        if (chunkIndex < 0 || chunkIndex >= session.TotalChunks)
            return new UploadChunkOutcome(false, 400, ErrorCodes.INVALID_FORMAT,
                $"分片序号超出范围：有效范围为 0..{session.TotalChunks - 1}", null, session.UploadedChunks.Count, session.TotalChunks);

        var expectedSize = ExpectedChunkLength(session.TotalBytes, session.ChunkSizeBytes, session.TotalChunks, chunkIndex);
        if (contentLength != expectedSize)
            return new UploadChunkOutcome(false, 400, "CHUNK_SIZE_MISMATCH",
                $"第 {chunkIndex} 片长度应为 {expectedSize} 字节，实际收到 {contentLength} 字节", null, session.UploadedChunks.Count, session.TotalChunks);

        string? normalizedChunkSha = null;
        if (!string.IsNullOrWhiteSpace(expectedChunkSha256))
        {
            var c = expectedChunkSha256.Trim().ToLowerInvariant();
            if (!Hex64Regex.IsMatch(c))
                return new UploadChunkOutcome(false, 400, ErrorCodes.INVALID_FORMAT, "分片 sha256 必须是 64 位十六进制字符串", null, session.UploadedChunks.Count, session.TotalChunks);
            normalizedChunkSha = c;
        }

        // 首分片先预读前 32 字节校验真实魔数，拦截伪造后缀或损坏空壳文件，且无需加载整个分片进内存。
        var headerLen = (int)Math.Min(32L, expectedSize);
        var headerBuf = new byte[headerLen];
        var headerRead = await bodyStream.ReadAtLeastAsync(headerBuf, headerLen, throwOnEndOfStream: false, cancellationToken: ct);
        if (headerRead < headerLen)
            return new UploadChunkOutcome(false, 400, "CHUNK_SIZE_MISMATCH", "分片流提前结束，字节数不足", null, session.UploadedChunks.Count, session.TotalChunks);

        if (chunkIndex == 0)
        {
            var magicErr = ValidateFirstChunkMagicBytes(headerBuf.AsSpan(0, headerRead), session.MimeType, session.FileName);
            if (magicErr != null)
                return new UploadChunkOutcome(false, 400, ErrorCodes.INVALID_FORMAT, magicErr, null, session.UploadedChunks.Count, session.TotalChunks);
        }

        var chunkStorageKey = _assetStorage.BuildScopedKey($"document-store/uploads/{session.Id}/__chunks/{chunkIndex:D6}.part");
        using var incrementalHash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        await using var hashingStream = new PrependAndHashReadStream(headerBuf, headerRead, bodyStream, expectedSize, incrementalHash);

        await _assetStorage.UploadStreamToKeyAsync(chunkStorageKey, hashingStream, expectedSize, "application/octet-stream", ct);
        var actualChunkSha = Convert.ToHexString(incrementalHash.GetHashAndReset()).ToLowerInvariant();

        if (normalizedChunkSha != null && !string.Equals(actualChunkSha, normalizedChunkSha, StringComparison.Ordinal))
        {
            await SafeDeleteTempKeyAsync(chunkStorageKey);
            return new UploadChunkOutcome(false, 400, "CHUNK_SHA256_MISMATCH",
                $"第 {chunkIndex} 片内容摘要不匹配（期望 {normalizedChunkSha}，实际 {actualChunkSha}）", null, session.UploadedChunks.Count, session.TotalChunks);
        }

        var now = DateTime.UtcNow;
        var chunkMeta = new DocumentStoreUploadedChunk
        {
            Index = chunkIndex,
            SizeBytes = expectedSize,
            Sha256 = actualChunkSha,
            StorageKey = chunkStorageKey,
            UploadedAt = now,
        };

        // 原子移除同序号旧记录并写入新记录，同时续期会话有效期
        await _db.DocumentStoreUploadSessions.UpdateOneAsync(
            s => s.Id == session.Id && s.OwnerUserId == userId,
            Builders<DocumentStoreUploadSession>.Update
                .PullFilter(s => s.UploadedChunks, c => c.Index == chunkIndex),
            cancellationToken: CancellationToken.None);

        var updated = await _db.DocumentStoreUploadSessions.FindOneAndUpdateAsync<DocumentStoreUploadSession>(
            s => s.Id == session.Id && s.OwnerUserId == userId && s.Status == DocumentStoreUploadSessionStatus.Uploading,
            Builders<DocumentStoreUploadSession>.Update
                .Push(s => s.UploadedChunks, chunkMeta)
                .Set(s => s.UpdatedAt, now)
                .Set(s => s.ExpiresAt, now.Add(SessionLifetime)),
            new FindOneAndUpdateOptions<DocumentStoreUploadSession> { ReturnDocument = ReturnDocument.After },
            CancellationToken.None);

        var receivedCount = updated?.UploadedChunks.Select(c => c.Index).Distinct().Count() ?? (session.UploadedChunks.Count + 1);
        return new UploadChunkOutcome(true, 200, null, null, chunkMeta, receivedCount, session.TotalChunks);
    }

    public static long ExpectedChunkLength(long totalBytes, int chunkSizeBytes, int totalChunks, int chunkIndex)
    {
        if (chunkIndex < totalChunks - 1) return chunkSizeBytes;
        return totalBytes - (long)(totalChunks - 1) * chunkSizeBytes;
    }

    public sealed record CompleteUploadOutcome(
        bool Success,
        int HttpStatus,
        string? ErrorCode,
        string? ErrorMessage,
        bool Deduplicated,
        DocumentEntry? Entry,
        Attachment? Attachment);

    public async Task<CompleteUploadOutcome> CompleteUploadAsync(string sessionId, string userId, CancellationToken ct)
    {
        var existing = await GetSessionForOwnerAsync(sessionId, userId, ct);
        if (existing == null)
            return new CompleteUploadOutcome(false, 404, ErrorCodes.NOT_FOUND, "上传会话不存在", false, null, null);

        if (existing.Status == DocumentStoreUploadSessionStatus.Completed && !string.IsNullOrEmpty(existing.ResultEntryId))
        {
            var entry = await _db.DocumentEntries.Find(e => e.Id == existing.ResultEntryId).FirstOrDefaultAsync(ct);
            var att = string.IsNullOrEmpty(existing.ResultAttachmentId)
                ? null
                : await _db.Attachments.Find(a => a.AttachmentId == existing.ResultAttachmentId).FirstOrDefaultAsync(ct);
            if (entry != null)
                return new CompleteUploadOutcome(true, 200, null, null, true, entry, att);
        }

        var orderedChunks = existing.UploadedChunks
            .GroupBy(c => c.Index)
            .Select(g => g.OrderByDescending(x => x.UploadedAt).First())
            .OrderBy(c => c.Index)
            .ToList();

        if (orderedChunks.Count < existing.TotalChunks
            || orderedChunks.Where((c, idx) => c.Index != idx).Any())
        {
            var have = orderedChunks.Select(c => c.Index).ToHashSet();
            var missing = Enumerable.Range(0, existing.TotalChunks).Where(i => !have.Contains(i)).Take(10).ToList();
            return new CompleteUploadOutcome(false, 400, "INCOMPLETE_CHUNKS",
                $"仍有分片未上传完成（缺少分片：{string.Join(",", missing)}）", false, null, null);
        }

        // 单分片快速预检：第 0 片的摘要即整文件摘要，在合并写正式对象前即可当场拦截摘要不符
        if (existing.TotalChunks == 1
            && !string.IsNullOrEmpty(existing.ExpectedSha256)
            && !string.Equals(orderedChunks[0].Sha256, existing.ExpectedSha256, StringComparison.OrdinalIgnoreCase))
        {
            return new CompleteUploadOutcome(false, 400, "SHA256_MISMATCH",
                $"文件整体 SHA-256 校验失败（期望 {existing.ExpectedSha256}，实际 {orderedChunks[0].Sha256}）", false, null, null);
        }

        // 原子抢占 completing 租约（防并发重复 complete）
        var now = DateTime.UtcNow;
        var leaseId = Guid.NewGuid().ToString("N");
        var claimFilter = Builders<DocumentStoreUploadSession>.Filter.Eq(s => s.Id, sessionId)
            & Builders<DocumentStoreUploadSession>.Filter.Eq(s => s.OwnerUserId, userId)
            & (Builders<DocumentStoreUploadSession>.Filter.Eq(s => s.Status, DocumentStoreUploadSessionStatus.Uploading)
               | (Builders<DocumentStoreUploadSession>.Filter.Eq(s => s.Status, DocumentStoreUploadSessionStatus.Completing)
                  & Builders<DocumentStoreUploadSession>.Filter.Lt(s => s.CompletionLeaseUntil, now)));

        var claimed = await _db.DocumentStoreUploadSessions.FindOneAndUpdateAsync(
            claimFilter,
            Builders<DocumentStoreUploadSession>.Update
                .Set(s => s.Status, DocumentStoreUploadSessionStatus.Completing)
                .Set(s => s.CompletionLeaseId, leaseId)
                .Set(s => s.CompletionLeaseUntil, now.Add(CompletionLeaseDuration))
                .Set(s => s.UpdatedAt, now),
            new FindOneAndUpdateOptions<DocumentStoreUploadSession> { ReturnDocument = ReturnDocument.After },
            CancellationToken.None);

        if (claimed == null)
            return new CompleteUploadOutcome(false, 409, "COMPLETION_IN_PROGRESS", "该会话正在执行定稿，请稍后查询结果", false, null, null);

        var store = await _db.DocumentStores.Find(s => s.Id == claimed.StoreId).FirstOrDefaultAsync(CancellationToken.None);
        if (store == null)
        {
            await MarkSessionFailedAsync(claimed.Id, leaseId, "STORE_DELETED", "目标知识库已不存在");
            await CleanupSessionChunksAsync(orderedChunks);
            return new CompleteUploadOutcome(false, 404, ErrorCodes.NOT_FOUND, "目标知识库已不存在", false, null, null);
        }

        var safeExt = NormalizeSafeExtension(claimed.FileName);
        var finalStorageKey = _assetStorage.BuildScopedKey($"document-store/assets/{claimed.Id}{safeExt}");
        var captureForExtraction = ShouldExtractText(claimed.MimeType, claimed.TotalBytes);

        using var fullHasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        using var extractBuffer = captureForExtraction ? new MemoryStream((int)claimed.TotalBytes) : null;

        try
        {
            await using (var concatStream = new ConcatenatedChunkReadStream(
                _assetStorage, orderedChunks, claimed.TotalBytes, fullHasher, extractBuffer))
            {
                await _assetStorage.UploadStreamToKeyAsync(
                    finalStorageKey,
                    concatStream,
                    claimed.TotalBytes,
                    claimed.MimeType,
                    CancellationToken.None);
            }

            var actualSha = Convert.ToHexString(fullHasher.GetHashAndReset()).ToLowerInvariant();
            if (!string.IsNullOrEmpty(claimed.ExpectedSha256)
                && !string.Equals(actualSha, claimed.ExpectedSha256, StringComparison.OrdinalIgnoreCase))
            {
                await MarkSessionFailedAsync(claimed.Id, leaseId, "SHA256_MISMATCH",
                    $"整文件 SHA-256 校验失败（期望 {claimed.ExpectedSha256}，实际 {actualSha}）");
                await CleanupSessionChunksAsync(orderedChunks);
                return new CompleteUploadOutcome(false, 400, "SHA256_MISMATCH",
                    $"整文件 SHA-256 校验失败（期望 {claimed.ExpectedSha256}，实际 {actualSha}）", false, null, null);
            }

            string? extractedText = null;
            if (extractBuffer != null)
            {
                var rawBytes = extractBuffer.ToArray();
                extractedText = TryExtractTextSafely(rawBytes, claimed.MimeType, claimed.FileName);
            }

            var storageUrl = _assetStorage.BuildUrlForKey(finalStorageKey);
            var (entry, attachment) = await CreateOrUpsertAssetEntryAsync(
                store,
                claimed.OwnerUserId,
                claimed.OwnerDisplayName,
                claimed.OwnerAvatarFileName,
                claimed.FileName,
                claimed.MimeType,
                claimed.TotalBytes,
                actualSha,
                finalStorageKey,
                storageUrl,
                extractedText,
                claimed.ParentId,
                claimed.Title,
                claimed.Summary,
                claimed.Tags,
                claimed.LineageId,
                claimed.SourcePlatform,
                deterministicSeed: $"session:{claimed.Id}");

            await _db.DocumentStoreUploadSessions.UpdateOneAsync(
                s => s.Id == claimed.Id && s.CompletionLeaseId == leaseId,
                Builders<DocumentStoreUploadSession>.Update
                    .Set(s => s.Status, DocumentStoreUploadSessionStatus.Completed)
                    .Set(s => s.ActualSha256, actualSha)
                    .Set(s => s.ResultEntryId, entry.Id)
                    .Set(s => s.ResultAttachmentId, attachment.AttachmentId)
                    .Set(s => s.UpdatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);

            await CleanupSessionChunksAsync(orderedChunks);
            return new CompleteUploadOutcome(true, 200, null, null, false, entry, attachment);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[kb-protocol] 定稿分片上传失败 session={SessionId}", claimed.Id);
            await _db.DocumentStoreUploadSessions.UpdateOneAsync(
                s => s.Id == claimed.Id && s.CompletionLeaseId == leaseId,
                Builders<DocumentStoreUploadSession>.Update
                    .Set(s => s.Status, DocumentStoreUploadSessionStatus.Uploading)
                    .Set(s => s.CompletionLeaseId, null)
                    .Set(s => s.CompletionLeaseUntil, null)
                    .Set(s => s.UpdatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);
            return new CompleteUploadOutcome(false, 500, ErrorCodes.INTERNAL_ERROR, "合并上传分片失败，请稍后重试定稿", false, null, null);
        }
    }

    private bool ShouldExtractText(string mime, long totalBytes)
    {
        if (totalBytes <= 0 || totalBytes > MaxExtractableBytes) return false;
        if (_fileContentExtractor.IsSupported(mime)) return true;
        return mime.StartsWith("text/", StringComparison.OrdinalIgnoreCase)
               || mime is "application/json" or "application/x-ndjson" or "application/xml" or "application/x-yaml";
    }

    private string? TryExtractTextSafely(byte[] bytes, string mime, string fileName)
    {
        try
        {
            if (_fileContentExtractor.IsSupported(mime))
                return _fileContentExtractor.Extract(bytes, mime, fileName);
            if (mime.StartsWith("text/", StringComparison.OrdinalIgnoreCase)
                || mime is "application/json" or "application/x-ndjson" or "application/xml" or "application/x-yaml")
                return Encoding.UTF8.GetString(bytes);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[kb-protocol] 文本提取降级为纯附件 fileName={FileName} mime={Mime}", fileName, mime);
        }
        return null;
    }

    private async Task<(DocumentEntry Entry, Attachment Attachment)> CreateOrUpsertAssetEntryAsync(
        DocumentStore store,
        string userId,
        string? userName,
        string? avatarFileName,
        string fileName,
        string mime,
        long totalBytes,
        string sha256,
        string storageKey,
        string storageUrl,
        string? extractedText,
        string? parentId,
        string? explicitTitle,
        string? explicitSummary,
        List<string>? tags,
        string? lineageId,
        string? sourcePlatform,
        string? deterministicSeed)
    {
        var attId = string.IsNullOrWhiteSpace(deterministicSeed)
            ? Guid.NewGuid().ToString("N")
            : DeterministicHexId("kbp-att", $"{store.Id}:{deterministicSeed}");

        var attachment = new Attachment
        {
            AttachmentId = attId,
            UploaderId = userId,
            FileName = fileName,
            MimeType = mime,
            Size = totalBytes,
            Url = storageUrl,
            StorageKey = storageKey,
            Sha256 = sha256,
            Type = AttachmentType.Document,
            UploadedAt = DateTime.UtcNow,
            ExtractedText = extractedText?.Length > 50000 ? extractedText[..50000] : extractedText,
        };

        await _db.Attachments.ReplaceOneAsync(
            a => a.AttachmentId == attachment.AttachmentId,
            attachment,
            new ReplaceOptions { IsUpsert = true },
            CancellationToken.None);

        string? documentId = null;
        if (!string.IsNullOrWhiteSpace(extractedText))
        {
            var parsed = await _documentService.ParseAsync(extractedText);
            parsed.Title = Path.GetFileNameWithoutExtension(fileName);
            await _documentService.SaveAsync(parsed);
            documentId = parsed.Id;
        }

        var resolvedTitle = string.IsNullOrWhiteSpace(explicitTitle) ? fileName : explicitTitle.Trim();
        var resolvedSummary = !string.IsNullOrWhiteSpace(explicitSummary)
            ? explicitSummary.Trim()
            : (extractedText?.Length > 200 ? extractedText[..200].Trim() : extractedText?.Trim());
        var contentIndex = extractedText?.Length > 2000 ? extractedText[..2000].Trim() : extractedText?.Trim();
        var now = DateTime.UtcNow;

        // 若携带开放协议 lineageId，优先在该知识库内按血缘幂等对齐既有条目
        DocumentEntry? existingByLineage = null;
        if (!string.IsNullOrWhiteSpace(lineageId))
        {
            existingByLineage = await FindEntryByLineageAsync(store.Id, lineageId.Trim(), sourcePlatform, CancellationToken.None);
        }

        if (existingByLineage != null)
        {
            var meta = new Dictionary<string, string>(existingByLineage.Metadata)
            {
                [MetaLineageId] = lineageId!.Trim(),
                [MetaAttachmentSha256] = sha256,
            };
            if (!string.IsNullOrWhiteSpace(sourcePlatform))
                meta[MetaSourcePlatform] = sourcePlatform.Trim();

            var upd = Builders<DocumentEntry>.Update
                .Set(e => e.AttachmentId, attachment.AttachmentId)
                .Set(e => e.Title, resolvedTitle)
                .Set(e => e.ContentType, mime)
                .Set(e => e.FileSize, totalBytes)
                .Set(e => e.ParentId, string.IsNullOrWhiteSpace(parentId) ? existingByLineage.ParentId : parentId)
                .Set(e => e.Metadata, meta)
                .Set(e => e.UpdatedBy, userId)
                .Set(e => e.UpdatedByName, userName)
                .Set(e => e.UpdatedAt, now)
                .Set(e => e.LastChangedAt, now);
            if (documentId != null) upd = upd.Set(e => e.DocumentId, documentId);
            if (resolvedSummary != null) upd = upd.Set(e => e.Summary, resolvedSummary);
            if (contentIndex != null) upd = upd.Set(e => e.ContentIndex, contentIndex);
            if (tags is { Count: > 0 }) upd = upd.Set(e => e.Tags, tags);

            var updatedEntry = await _db.DocumentEntries.FindOneAndUpdateAsync<DocumentEntry>(
                e => e.Id == existingByLineage.Id && e.StoreId == store.Id,
                upd,
                new FindOneAndUpdateOptions<DocumentEntry> { ReturnDocument = ReturnDocument.After },
                CancellationToken.None);
            return (updatedEntry ?? existingByLineage, attachment);
        }

        var entryId = string.IsNullOrWhiteSpace(deterministicSeed)
            ? Guid.NewGuid().ToString("N")
            : DeterministicHexId("kbp-entry", $"{store.Id}:{deterministicSeed}");

        var metadata = new Dictionary<string, string>
        {
            [MetaAttachmentSha256] = sha256,
        };
        if (!string.IsNullOrWhiteSpace(lineageId))
        {
            metadata[MetaLineageId] = lineageId.Trim();
            metadata["syncLineageId"] = lineageId.Trim();
        }
        if (!string.IsNullOrWhiteSpace(sourcePlatform))
            metadata[MetaSourcePlatform] = sourcePlatform.Trim();

        var entry = new DocumentEntry
        {
            Id = entryId,
            StoreId = store.Id,
            ParentId = string.IsNullOrWhiteSpace(parentId) ? null : parentId,
            AttachmentId = attachment.AttachmentId,
            DocumentId = documentId,
            Title = resolvedTitle,
            Summary = resolvedSummary,
            SourceType = DocumentSourceType.Upload,
            ContentType = mime,
            FileSize = totalBytes,
            Tags = tags ?? new List<string>(),
            Metadata = metadata,
            ContentIndex = contentIndex,
            CreatedBy = userId,
            CreatedByName = userName,
            CreatedByAvatarFileName = avatarFileName,
            UpdatedBy = userId,
            UpdatedByName = userName,
            CreatedAt = now,
            UpdatedAt = now,
            LastChangedAt = now,
        };

        var upsertRes = await _db.DocumentEntries.ReplaceOneAsync(
            e => e.Id == entry.Id,
            entry,
            new ReplaceOptions { IsUpsert = true },
            CancellationToken.None);

        if (upsertRes.UpsertedId != null)
        {
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == store.Id,
                Builders<DocumentStore>.Update
                    .Inc(s => s.DocumentCount, 1)
                    .Set(s => s.UpdatedAt, now),
                cancellationToken: CancellationToken.None);
        }

        return (entry, attachment);
    }

    // ======================================================================
    // 安全流式下载（零整文件 byte[] 内存分配 + 防嗅探与脚本沙箱头）
    // ======================================================================

    public sealed record SafeDownloadOutcome(
        bool Success,
        int HttpStatus,
        string? ErrorCode,
        string? ErrorMessage,
        Stream? Stream,
        string MimeType,
        string SafeFileName,
        long? ContentLength);

    public async Task<SafeDownloadOutcome> OpenEntryDownloadStreamAsync(DocumentEntry entry, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(entry.AttachmentId))
            return new SafeDownloadOutcome(false, 404, ErrorCodes.NOT_FOUND, "该文档没有可下载的原始文件", null, string.Empty, string.Empty, null);

        var attachment = await _db.Attachments
            .Find(item => item.AttachmentId == entry.AttachmentId)
            .FirstOrDefaultAsync(ct);
        if (attachment == null)
            return new SafeDownloadOutcome(false, 404, ErrorCodes.NOT_FOUND, "该文档没有可下载的原始文件", null, string.Empty, string.Empty, null);

        var safeFileName = SanitizeFileName(attachment.FileName);
        if (string.IsNullOrWhiteSpace(safeFileName)) safeFileName = "document.bin";

        var rawMime = string.IsNullOrWhiteSpace(attachment.MimeType)
            ? InferAndNormalizeMime(null, safeFileName)
            : attachment.MimeType;
        // 活跃脚本类型（HTML / SVG / XML / JS）下载时统一降为不可内联执行的二进制流或配合强制附件沙箱头
        var responseMime = IsActiveScriptMime(rawMime) ? "application/octet-stream" : rawMime;

        var storageKey = !string.IsNullOrWhiteSpace(attachment.StorageKey)
            ? attachment.StorageKey
            : TryExtractLocalAssetKey(attachment.Url);

        if (!string.IsNullOrWhiteSpace(storageKey))
        {
            var handle = await _assetStorage.TryOpenReadByKeyAsync(storageKey, ct);
            if (handle != null)
            {
                return new SafeDownloadOutcome(
                    true, 200, null, null,
                    handle.Content,
                    responseMime,
                    safeFileName,
                    handle.Length ?? (attachment.Size > 0 ? attachment.Size : null));
            }

            // 仅对不超过安全内存上限的兼容测试替身回退到字节读取；超大文件绝不读入托管内存
            if (attachment.Size > MaxLegacyByteFallbackBytes)
            {
                return new SafeDownloadOutcome(
                    false, 503, "STREAM_READ_REQUIRED",
                    "当前底层存储未启用大文件顺序流读取，已拒绝将超大文件整块载入内存",
                    null, string.Empty, string.Empty, null);
            }

            var fallbackBytes = await _assetStorage.TryDownloadBytesAsync(storageKey, ct);
            if (fallbackBytes is { Length: > 0 })
            {
                return new SafeDownloadOutcome(
                    true, 200, null, null,
                    new MemoryStream(fallbackBytes, writable: false),
                    responseMime,
                    safeFileName,
                    fallbackBytes.LongLength);
            }
        }
        else if (!string.IsNullOrWhiteSpace(attachment.Url))
        {
            if (attachment.Size > MaxLegacyByteFallbackBytes)
            {
                return new SafeDownloadOutcome(
                    false, 503, "STREAM_READ_REQUIRED",
                    "历史外链大文件未登记对象存储键，已拒绝整块载入服务端内存",
                    null, string.Empty, string.Empty, null);
            }

            try
            {
                var safeUri = await _urlValidator.EnsureSafeHttpUrlAsync(attachment.Url, "文档附件地址", ct);
                var client = _httpClientFactory.CreateClient("SafeOutbound");
                var response = await client.GetAsync(safeUri, HttpCompletionOption.ResponseHeadersRead, ct);
                if (!response.IsSuccessStatusCode)
                {
                    response.Dispose();
                }
                else
                {
                    var len = response.Content.Headers.ContentLength;
                    if (len.HasValue && len.Value > MaxLegacyByteFallbackBytes)
                    {
                        response.Dispose();
                        return new SafeDownloadOutcome(
                            false, 503, "STREAM_READ_REQUIRED",
                            "远端附件超出安全代理内存上限",
                            null, string.Empty, string.Empty, null);
                    }
                    var netStream = await response.Content.ReadAsStreamAsync(ct);
                    return new SafeDownloadOutcome(
                        true, 200, null, null,
                        new ResponseOwnedStream(response, netStream),
                        responseMime,
                        safeFileName,
                        len);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[kb-protocol] 历史附件外链流式下载失败 entry={EntryId}", entry.Id);
            }
        }

        return new SafeDownloadOutcome(
            false, 404, "ASSET_NOT_FOUND",
            "原始文件已不可用，请重新上传该文件后再下载",
            null, string.Empty, string.Empty, null);
    }

    public static void ApplySafeDownloadHeaders(HttpResponse response)
    {
        response.Headers["X-Content-Type-Options"] = "nosniff";
        response.Headers["Content-Security-Policy"] = "sandbox";
        response.Headers["Cache-Control"] = "private, no-store";
    }

    private static string? TryExtractLocalAssetKey(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        string path;
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri))
            path = uri.AbsolutePath;
        else
            path = url.Split('?', '#')[0];

        const string prefix = "/local-assets/";
        if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return null;
        var raw = path[prefix.Length..];
        var segments = raw.Split('/', StringSplitOptions.RemoveEmptyEntries)
            .Select(Uri.UnescapeDataString)
            .ToArray();
        return segments.Length == 0 ? null : string.Join('/', segments);
    }

    private static string NormalizeSafeExtension(string fileName)
    {
        var ext = Path.GetExtension(fileName ?? string.Empty).ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(ext) || ext.Length > 12 || !Regex.IsMatch(ext, @"^\.[a-z0-9]+$"))
            return ".bin";
        return ext;
    }

    internal static string DeterministicHexId(string scope, string key)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes($"{scope}\0{key}"));
        return Convert.ToHexString(bytes)[..32].ToLowerInvariant();
    }

    private static string FormatBytes(long bytes)
    {
        if (bytes >= 1024L * 1024 * 1024) return $"{bytes / (1024.0 * 1024 * 1024):F2} GiB";
        if (bytes >= 1024L * 1024) return $"{bytes / (1024.0 * 1024):F2} MiB";
        if (bytes >= 1024L) return $"{bytes / 1024.0:F1} KiB";
        return $"{bytes} B";
    }

    private Task MarkSessionFailedAsync(string sessionId, string leaseId, string code, string reason)
        => _db.DocumentStoreUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId && s.CompletionLeaseId == leaseId,
            Builders<DocumentStoreUploadSession>.Update
                .Set(s => s.Status, DocumentStoreUploadSessionStatus.Failed)
                .Set(s => s.FailureCode, code)
                .Set(s => s.FailureReason, reason)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);

    private async Task CleanupSessionChunksAsync(IEnumerable<DocumentStoreUploadedChunk> chunks)
    {
        foreach (var chunk in chunks)
        {
            await SafeDeleteTempKeyAsync(chunk.StorageKey);
        }
    }

    private async Task SafeDeleteTempKeyAsync(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        try
        {
            await _assetStorage.DeleteByKeyAsync(key, CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "[kb-protocol] 清理临时分片失败（忽略，不影响正式资产） key={Key}", key);
        }
    }

    /// <summary>将预读的魔数头与剩余请求流无缝拼接，并在顺序读取过程中增量计算 SHA-256。</summary>
    private sealed class PrependAndHashReadStream : Stream
    {
        private readonly byte[] _prefix;
        private readonly int _prefixLength;
        private readonly Stream _tail;
        private readonly long _expectedTotal;
        private readonly IncrementalHash _hasher;
        private int _prefixOffset;
        private long _totalRead;

        public PrependAndHashReadStream(byte[] prefix, int prefixLength, Stream tail, long expectedTotal, IncrementalHash hasher)
        {
            _prefix = prefix;
            _prefixLength = prefixLength;
            _tail = tail;
            _expectedTotal = expectedTotal;
            _hasher = hasher;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _expectedTotal;
        public override long Position { get => _totalRead; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count)
            => ReadAsync(buffer.AsMemory(offset, count), CancellationToken.None).AsTask().GetAwaiter().GetResult();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (buffer.Length == 0) return 0;
            if (_prefixOffset < _prefixLength)
            {
                var copy = Math.Min(buffer.Length, _prefixLength - _prefixOffset);
                _prefix.AsMemory(_prefixOffset, copy).CopyTo(buffer);
                _hasher.AppendData(buffer.Span[..copy]);
                _prefixOffset += copy;
                _totalRead += copy;
                return copy;
            }

            var read = await _tail.ReadAsync(buffer, cancellationToken);
            if (read > 0)
            {
                _hasher.AppendData(buffer.Span[..read]);
                _totalRead += read;
            }
            return read;
        }
    }

    /// <summary>按分片顺序流式拼接对象存储中的分片，全程零全文件内存缓冲（仅可选对 <=20MB 可抽取文档镜像一份）。</summary>
    private sealed class ConcatenatedChunkReadStream : Stream
    {
        private readonly IAssetStorage _storage;
        private readonly IReadOnlyList<DocumentStoreUploadedChunk> _chunks;
        private readonly long _totalBytes;
        private readonly IncrementalHash _fullHasher;
        private readonly MemoryStream? _extractMirror;
        private int _chunkCursor = -1;
        private Stream? _currentStream;
        private long _totalRead;

        public ConcatenatedChunkReadStream(
            IAssetStorage storage,
            IReadOnlyList<DocumentStoreUploadedChunk> chunks,
            long totalBytes,
            IncrementalHash fullHasher,
            MemoryStream? extractMirror)
        {
            _storage = storage;
            _chunks = chunks;
            _totalBytes = totalBytes;
            _fullHasher = fullHasher;
            _extractMirror = extractMirror;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _totalBytes;
        public override long Position { get => _totalRead; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count)
            => ReadAsync(buffer.AsMemory(offset, count), CancellationToken.None).AsTask().GetAwaiter().GetResult();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (buffer.Length == 0) return 0;

            while (true)
            {
                if (_currentStream == null)
                {
                    _chunkCursor++;
                    if (_chunkCursor >= _chunks.Count)
                        return 0;

                    var chunk = _chunks[_chunkCursor];
                    var handle = await _storage.TryOpenReadByKeyAsync(chunk.StorageKey, cancellationToken);
                    if (handle != null)
                    {
                        _currentStream = handle.Content;
                    }
                    else
                    {
                        var bytes = await _storage.TryDownloadBytesAsync(chunk.StorageKey, cancellationToken)
                            ?? throw new FileNotFoundException($"找不到已上传的第 {chunk.Index} 个分片对象");
                        _currentStream = new MemoryStream(bytes, writable: false);
                    }
                }

                var read = await _currentStream.ReadAsync(buffer, cancellationToken);
                if (read > 0)
                {
                    _fullHasher.AppendData(buffer.Span[..read]);
                    _extractMirror?.Write(buffer.Span[..read]);
                    _totalRead += read;
                    return read;
                }

                await _currentStream.DisposeAsync();
                _currentStream = null;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _currentStream?.Dispose();
                _currentStream = null;
            }
            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            if (_currentStream != null)
            {
                await _currentStream.DisposeAsync();
                _currentStream = null;
            }
            await base.DisposeAsync();
        }
    }

    private sealed class ResponseOwnedStream : Stream
    {
        private readonly HttpResponseMessage _response;
        private readonly Stream _inner;

        public ResponseOwnedStream(HttpResponseMessage response, Stream inner)
        {
            _response = response;
            _inner = inner;
        }

        public override bool CanRead => _inner.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => _inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, count);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            => _inner.ReadAsync(buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _inner.Dispose();
                _response.Dispose();
            }
            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            await _inner.DisposeAsync();
            _response.Dispose();
            await base.DisposeAsync();
        }
    }
}
