using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Infrastructure.Services;

/// <summary>
/// 网页托管 ZIP 的保守型优化器：只移除确定不参与浏览器运行的开发文件，并把可从包内
/// node_modules 精确找到的公共 CDN 依赖收敛到 vendor。任何不确定性都保留或阻断。
/// </summary>
public sealed partial class HostedSiteOptimizationService : IHostedSiteOptimizationService
{
    private const int UploadChunkSize = HostedSiteUploadLimits.ChunkSize;
    private const int MaxArchiveEntries = 20_000;
    private const long MaxUncompressedBytes = HostedSiteUploadLimits.MaxPackageBytes;
    private const long MaxOptimizationBytes = 200L * 1024 * 1024;
    private const long MaxScannedTextFileBytes = 8L * 1024 * 1024;
    private const long MaxScannedTextBytes = 32L * 1024 * 1024;
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(2);
    private static readonly TimeSpan WorkerLeaseLifetime = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan CleanupRetryDelay = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan WorkerLeaseHeartbeat = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan QueueStallThreshold = TimeSpan.FromMinutes(15);
    private const int QueueBacklogThreshold = 100;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    private static readonly HashSet<string> DevelopmentDirectoryNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", ".cache", ".parcel-cache", ".turbo", ".vite", "coverage",
        "screenshots", "test-results", "tests", "__tests__",
    };

    private static readonly HashSet<string> DevelopmentFileNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".DS_Store", "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
        "tsconfig.json", "vite.config.js", "vite.config.ts", "eslint.config.js",
    };

    private readonly MongoDbContext _db;
    private readonly IAssetStorage _storage;
    private readonly IHostedSiteService _hostedSites;
    private readonly ILogger<HostedSiteOptimizationService> _logger;

    public HostedSiteOptimizationService(
        MongoDbContext db,
        IAssetStorage storage,
        IHostedSiteService hostedSites,
        ILogger<HostedSiteOptimizationService> logger)
    {
        _db = db;
        _storage = storage;
        _hostedSites = hostedSites;
        _logger = logger;
    }

    public HostedSiteOptimizationAnalysis Analyze(byte[] zipBytes)
        => BuildOptimizedPackage(zipBytes).Analysis;

    public async Task<HostedSiteOptimizationSession> CreateUploadAsync(
        string userId,
        CreateHostedSiteOptimizationUploadRequest request,
        CancellationToken ct = default)
    {
        var session = CreateUploadSession(userId, request);
        if (session.TargetSiteId != null
            && await _hostedSites.GetByIdAsync(session.TargetSiteId, userId, ct) == null)
            throw new KeyNotFoundException("站点不存在");
        await _db.HostedSiteOptimizationSessions.InsertOneAsync(
            session,
            cancellationToken: CancellationToken.None);
        return session;
    }

    internal static HostedSiteOptimizationSession CreateUploadSession(
        string userId, CreateHostedSiteOptimizationUploadRequest request)
    {
        if (request.FileSize <= 0)
            throw new InvalidOperationException("请选择非空的 ZIP 或视频文件");
        var isVideo = HostedSiteUploadLimits.IsVideoFile(request.FileName);
        if (isVideo)
        {
            if (HostedSiteUploadLimits.ValidateSingleFileSize(request.FileSize, request.FileName) is { } error)
                throw new InvalidOperationException(error);
        }
        else if (!string.Equals(Path.GetExtension(request.FileName), ".zip", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("分片上传仅支持 ZIP 和视频，请选择相应文件");
        else if (!HostedSiteUploadLimits.IsWithinPackageLimit(request.FileSize))
            throw new InvalidOperationException("ZIP 文件不能超过 5000 MB，请缩小文件后再上传");

        var fileName = isVideo ? HostedSiteMediaPage.SanitizeFileName(request.FileName) : Path.GetFileName(request.FileName);
        var now = DateTime.UtcNow;
        return new HostedSiteOptimizationSession
        {
            Id = request.Mcp?.UploadId ?? Guid.NewGuid().ToString("N"),
            Mcp = request.Mcp,
            TemporaryStorageId = Guid.NewGuid().ToString("N"),
            OwnerUserId = userId,
            TargetSiteId = string.IsNullOrWhiteSpace(request.TargetSiteId) ? null : request.TargetSiteId.Trim(),
            SourceFileName = fileName,
            SourceFileSize = request.FileSize,
            ChunkSize = UploadChunkSize,
            TotalChunks = checked((int)((request.FileSize + UploadChunkSize - 1) / UploadChunkSize)),
            Status = HostedSiteOptimizationStatuses.Uploading,
            Title = string.IsNullOrWhiteSpace(request.Title) && string.IsNullOrWhiteSpace(request.TargetSiteId)
                ? Path.GetFileNameWithoutExtension(fileName)
                : request.Title?.Trim(),
            EntryFile = isVideo ? null : request.EntryFile,
            EntryIndex = isVideo ? null : request.EntryIndex,
            Description = request.Description?.Trim(),
            Folder = request.Folder?.Trim(),
            Tags = (request.Tags ?? new List<string>())
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x.Trim())
                .Distinct()
                .ToList(),
            CreatedAt = now,
            UpdatedAt = now,
            ExpiresAt = now.Add(SessionLifetime),
        };
    }

    public async Task UploadChunkAsync(
        string sessionId,
        string userId,
        int chunkIndex,
        byte[] chunkBytes,
        CancellationToken ct = default)
    {
        var session = await GetOwnedSessionAsync(sessionId, userId, ct);
        if (session.Status != HostedSiteOptimizationStatuses.Uploading)
            throw new InvalidOperationException("这个上传任务已经结束，请重新选择文件");
        if (chunkIndex < 0 || chunkIndex >= session.TotalChunks)
            throw new InvalidOperationException("分片序号无效，请重新上传");

        var expected = chunkIndex == session.TotalChunks - 1
            ? session.SourceFileSize - (long)session.ChunkSize * (session.TotalChunks - 1)
            : session.ChunkSize;
        if (chunkBytes.LongLength != expected)
            throw new InvalidOperationException("上传分片不完整，请重试当前文件");

        var key = BuildChunkKey(session, chunkIndex);
        await _storage.UploadToKeyAsync(
            key,
            chunkBytes,
            "application/octet-stream",
            CancellationToken.None,
            "private, no-store");
        var update = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
            x => x.Id == session.Id
                 && x.OwnerUserId == userId
                 && x.Status == HostedSiteOptimizationStatuses.Uploading,
            Builders<HostedSiteOptimizationSession>.Update
                .AddToSet(x => x.UploadedChunkIndexes, chunkIndex)
                .Set(x => x.UpdatedAt, DateTime.UtcNow)
                .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
            cancellationToken: CancellationToken.None);
        if (update.MatchedCount == 0)
        {
            // 状态已推进时，同一确定性分片键仍可能被 worker 使用，不能删除。
            // 但会话已取消或被清理后，这次晚到写入只能由当前请求收尾，否则对象会永久失去账本。
            var current = await _db.HostedSiteOptimizationSessions
                .Find(x => x.Id == session.Id && x.OwnerUserId == userId)
                .FirstOrDefaultAsync(CancellationToken.None);
            if (current == null || current.Status == HostedSiteOptimizationStatuses.CleanupPending)
                await TryDeleteAsync(key);
            throw new InvalidOperationException("这个上传任务已经结束，请重新选择文件");
        }
    }

    public async Task QueueUploadAsync(string sessionId, string userId, CancellationToken ct = default)
    {
        var session = await GetOwnedSessionAsync(sessionId, userId, ct);
        if (session.Status != HostedSiteOptimizationStatuses.Uploading)
        {
            if (IsUploadSubmitted(session.Status))
                return;
            throw new InvalidOperationException("这个上传任务已经结束，请重新选择文件");
        }
        if (session.UploadedChunkIndexes.Distinct().Count() != session.TotalChunks)
            throw new InvalidOperationException("文件尚未完整上传，请重试未完成的分片");

        var update = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
            x => x.Id == session.Id
                 && x.OwnerUserId == userId
                 && x.Status == HostedSiteOptimizationStatuses.Uploading,
            Builders<HostedSiteOptimizationSession>.Update
                .Set(x => x.Status, session.Mcp != null ? HostedSiteOptimizationStatuses.McpQueued
                    : HostedSiteUploadLimits.IsVideoFile(session.SourceFileName)
                    ? HostedSiteOptimizationStatuses.VideoQueued : HostedSiteOptimizationStatuses.ZipEntryQueued)
                .Set(x => x.UpdatedAt, DateTime.UtcNow)
                .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
            cancellationToken: CancellationToken.None);
        if (update.ModifiedCount != 1)
        {
            var current = await GetOwnedSessionAsync(sessionId, userId, ct);
            if (IsUploadSubmitted(current.Status))
                return;
            throw new InvalidOperationException("这个上传任务已经结束，请重新选择文件");
        }
    }

    public async Task<HostedSiteOptimizationUploadStatusResult> GetUploadStatusAsync(
        string sessionId,
        string userId,
        CancellationToken ct = default)
    {
        var session = await GetOwnedSessionAsync(sessionId, userId, ct);
        var recoveredSite = await TryRecoverCompletedSiteAsync(session, userId, ct);
        if (recoveredSite != null)
            session = await GetOwnedSessionAsync(sessionId, userId, ct);
        HostedSite? site = null;
        if (session.Status == HostedSiteOptimizationStatuses.Saved
            && !string.IsNullOrWhiteSpace(session.CompletedSiteId))
        {
            site = await _hostedSites.GetByIdAsync(session.CompletedSiteId, userId, ct);
        }

        HostedSiteOptimizationReviewResult? review = null;
        if (session.Status is HostedSiteOptimizationStatuses.AwaitingDecision
            or HostedSiteOptimizationStatuses.PreviewReady)
        {
            review = new HostedSiteOptimizationReviewResult
            {
                Outcome = "optimization-recommended",
                SessionId = session.Id,
                ExpiresAt = session.ExpiresAt,
                Analysis = session.Analysis,
            };
        }
        else if (session.Status == HostedSiteOptimizationStatuses.Saved && site != null)
        {
            review = new HostedSiteOptimizationReviewResult
            {
                Outcome = "saved",
                Site = site,
                Analysis = session.Analysis,
            };
        }

        var indexes = session.UploadedChunkIndexes
            .Distinct()
            .Where(x => x >= 0 && x < session.TotalChunks)
            .Order()
            .ToArray();
        var uploadedBytes = indexes.Sum(x => x == session.TotalChunks - 1
            ? session.SourceFileSize - (long)session.ChunkSize * (session.TotalChunks - 1)
            : session.ChunkSize);
        var status = GetUploadClientStatus(session.Status);
        return new HostedSiteOptimizationUploadStatusResult
        {
            SessionId = session.Id,
            Status = status,
            Stage = status == HostedSiteOptimizationStatuses.Analyzing && HostedSiteUploadLimits.IsVideoFile(session.SourceFileName)
                ? "正在合并视频分片并检查完整性" : StageFor(status),
            SessionExpiresAt = session.ExpiresAt,
            UploadedChunkIndexes = indexes,
            UploadedChunks = indexes.Length,
            TotalChunks = session.TotalChunks,
            UploadedBytes = uploadedBytes,
            TotalBytes = session.SourceFileSize,
            Error = session.Error,
            Review = review,
        };
    }

    public async Task<bool> ProcessNextQueuedAsync(CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        await FailExpiredWorkerSavesAsync(now);
        var leaseOwner = Guid.NewGuid().ToString("N");
        var session = await ClaimQueuedUploadAsync(now, leaseOwner);
        if (session == null) return false;
        var analyzingStatus = session.Status;

        using var leaseCancellation = new CancellationTokenSource();
        var leaseHeartbeat = RenewWorkerLeaseAsync(session.Id, leaseOwner, leaseCancellation.Token);
        try
        {
            await using var sourceStream = await DownloadChunksAsync(session);
            var analysis = BuildOptimizedPackage(sourceStream,
                preserveOriginal: session.Mcp != null || HostedSiteUploadLimits.IsVideoFile(session.SourceFileName)
                                  || session.EntryFile != null || session.EntryIndex != null).Analysis;
            if (analysis.Blocked)
                throw new InvalidOperationException(analysis.Error ?? "ZIP 文件无法通过安全检查，请重新导出后再试");

            if (analysis.Recommended)
            {
                // 自动优化的执行预算仍为 200MB；只有这一档会进入整包快照与确认流程。
                sourceStream.Position = 0;
                using var bufferedSource = new MemoryStream();
                await sourceStream.CopyToAsync(bufferedSource);
                var sourceBytes = bufferedSource.ToArray();
                session.SourceObjectKey = _storage.BuildSiteKey(StorageScope(session), "__source/source.zip");
                session.SourceSha256 = Convert.ToHexString(SHA256.HashData(sourceBytes)).ToLowerInvariant();
                var sourceRecorded = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.Status == analyzingStatus
                         && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.SourceObjectKey, session.SourceObjectKey)
                        .Set(x => x.SourceSha256, session.SourceSha256)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                    cancellationToken: CancellationToken.None);
                if (sourceRecorded.MatchedCount != 1) return true;
                await _storage.UploadToKeyAsync(
                    session.SourceObjectKey,
                    sourceBytes,
                    "application/zip",
                    CancellationToken.None,
                    "private, no-store");
                var transitioned = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.Status == analyzingStatus
                         && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.SourceObjectKey, session.SourceObjectKey)
                        .Set(x => x.SourceSha256, session.SourceSha256)
                        .Set(x => x.Analysis, analysis)
                        .Set(x => x.Status, HostedSiteOptimizationStatuses.AwaitingDecision)
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                    cancellationToken: CancellationToken.None);
                if (transitioned.ModifiedCount != 1) return true;
                await CleanupChunkFilesAsync(session);
                return true;
            }

            var saveClaim = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                x => x.Id == session.Id
                     && x.Status == analyzingStatus
                     && x.LeaseOwner == leaseOwner,
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.Analysis, analysis)
                    .Set(x => x.Status, HostedSiteOptimizationStatuses.Saving)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);
            if (saveClaim.ModifiedCount != 1) return true;

            var saved = await SaveUploadedSiteAsync(session, sourceStream);
            // 分片清理可能还要逐个访问数百个对象，先归还本地磁盘空间。
            await sourceStream.DisposeAsync();

            if (!await PersistSavedCompletionAsync(session.Id, session.OwnerUserId, saved.Id))
            {
                _logger.LogError(
                    "网页托管站点已保存但无法登记完成状态，保留分片供后续核对: {SessionId} {SiteId}",
                    session.Id,
                    saved.Id);
                return true;
            }
            await CleanupChunkFilesAsync(session);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "网页托管分片上传处理失败: {SessionId}", session.Id);
            var message = ex is InvalidOperationException
                ? ex.Message
                : "文件处理未完成，请重新上传；原文件和既有站点均未被修改";
            await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                x => x.Id == session.Id && x.LeaseOwner == leaseOwner,
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.Status, HostedSiteOptimizationStatuses.Failed)
                    .Set(x => x.Error, message)
                    .Set(x => x.LeaseOwner, null)
                    .Set(x => x.LeaseExpiresAt, null)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow)
                    .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                cancellationToken: CancellationToken.None);
        }
        finally
        {
            leaseCancellation.Cancel();
            try
            {
                await leaseHeartbeat;
            }
            catch (OperationCanceledException)
            {
                // 正常收尾：任务已经结束，不再续租。
            }
        }
        return true;
    }

    internal async Task<HostedSite> SaveUploadedSiteAsync(HostedSiteOptimizationSession session, Stream sourceStream)
    {
        sourceStream.Position = 0;
        var wrappedAssetType = HostedSiteUploadLimits.IsVideoFile(session.SourceFileName) ? "video" : null;
        if (string.IsNullOrWhiteSpace(session.TargetSiteId))
            return await _hostedSites.CreateFromZipAsync(
                session.OwnerUserId,
                sourceStream,
                session.Title,
                session.Description,
                session.Folder,
                session.Tags,
                wrappedAssetType: wrappedAssetType,
                ct: CancellationToken.None,
                sourceRef: session.Id,
                entryFile: session.EntryFile,
                entryIndex: session.EntryIndex);

        var saved = await _hostedSites.ReuploadAsync(
            session.TargetSiteId,
            session.OwnerUserId,
            sourceStream,
            wrappedAssetType != null ? Path.ChangeExtension(session.SourceFileName, ".zip") : session.SourceFileName,
            wrappedAssetType: wrappedAssetType,
            ct: CancellationToken.None,
            reuploadRef: session.Id,
            zipEntryFile: session.EntryFile,
            zipEntryIndex: session.EntryIndex,
            expectedVersion: session.Mcp?.TargetVersion);
        return await ApplyReuploadMetadataAsync(session, saved);
    }

    private async Task<HostedSite> ApplyReuploadMetadataAsync(HostedSiteOptimizationSession session, HostedSite saved)
    {
        // MCP 在原站只换文件，保留站点标题、标签、目录和原有分享设置。
        if (session.Mcp != null) return saved;
        // 单视频换文件只提交目标站点。默认空标签列表不能清空旧标签，恢复保存结果时也一样。
        if (HostedSiteUploadLimits.IsVideoFile(session.SourceFileName)
            && session.Title == null && session.Description == null && session.Folder == null && session.Tags.Count == 0)
            return saved;
        return await _hostedSites.UpdateAsync(
            saved.Id,
            session.OwnerUserId,
            session.Title,
            session.Description,
            session.Tags,
            session.Folder,
            coverImageUrl: null,
            ct: CancellationToken.None) ?? saved;
    }

    public async Task<HostedSiteOptimizationPreviewResult> PreparePreviewAsync(
        string sessionId,
        string userId,
        CancellationToken ct = default)
    {
        var session = await GetOwnedSessionAsync(sessionId, userId, ct);
        var recoveryNow = DateTime.UtcNow;
        if (session.Status == HostedSiteOptimizationStatuses.Previewing
            && (!session.LeaseExpiresAt.HasValue || session.LeaseExpiresAt <= recoveryNow))
        {
            var recoveryOwner = Guid.NewGuid().ToString("N");
            var recoveryFilter = Builders<HostedSiteOptimizationSession>.Filter.And(
                Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.Id, session.Id),
                Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.OwnerUserId, userId),
                Builders<HostedSiteOptimizationSession>.Filter.Eq(
                    x => x.Status, HostedSiteOptimizationStatuses.Previewing),
                Builders<HostedSiteOptimizationSession>.Filter.Or(
                    Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.LeaseExpiresAt, null),
                    Builders<HostedSiteOptimizationSession>.Filter.Lte(x => x.LeaseExpiresAt, recoveryNow)));
            var recoveryClaim = await _db.HostedSiteOptimizationSessions.FindOneAndUpdateAsync(
                recoveryFilter,
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.Status, HostedSiteOptimizationStatuses.CleanupPending)
                    .Set(x => x.LeaseOwner, recoveryOwner)
                    .Set(x => x.LeaseExpiresAt, recoveryNow.Add(WorkerLeaseLifetime))
                    .Set(x => x.UpdatedAt, recoveryNow),
                new FindOneAndUpdateOptions<HostedSiteOptimizationSession>
                {
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None);
            if (recoveryClaim == null)
            {
                session = await GetOwnedSessionAsync(sessionId, userId, CancellationToken.None);
            }
            else if (!await CleanupPreviewFilesAsync(recoveryClaim.PreviewFiles))
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.CleanupPending
                         && x.LeaseOwner == recoveryOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.ExpiresAt, recoveryNow),
                    cancellationToken: CancellationToken.None);
                throw new InvalidOperationException("上次预览中断，临时文件正在清理，请稍后重试");
            }
            else
            {
                var recovered = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.CleanupPending
                         && x.LeaseOwner == recoveryOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.Status, HostedSiteOptimizationStatuses.AwaitingDecision)
                        .Set(x => x.PreviewFiles, new List<HostedSiteFile>())
                        .Set(x => x.PreviewEntryFile, null)
                        .Set(x => x.PreviewAccessToken, string.Empty)
                        .Set(x => x.PreviewTotalSize, 0)
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.UpdatedAt, recoveryNow)
                        .Set(x => x.ExpiresAt, recoveryNow.Add(SessionLifetime)),
                    cancellationToken: CancellationToken.None);
                if (recovered.ModifiedCount != 1)
                    throw new InvalidOperationException("上次预览恢复状态已变化，请刷新后重试");
                session = await GetOwnedSessionAsync(sessionId, userId, CancellationToken.None);
            }
        }
        EnsureUsable(session);

        if (session.Status == HostedSiteOptimizationStatuses.PreviewReady
            && session.PreviewFiles.Count > 0
            && !string.IsNullOrWhiteSpace(session.PreviewEntryFile))
        {
            EnsurePrivateVideoPreview(session.PreviewFiles.Select(f => f.Path));
            if (string.IsNullOrWhiteSpace(session.PreviewAccessToken))
            {
                session.PreviewAccessToken = NewSecretToken();
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id && x.OwnerUserId == userId,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.PreviewAccessToken, session.PreviewAccessToken),
                    cancellationToken: CancellationToken.None);
            }
            return ToPreviewResult(session);
        }

        if (session.Status != HostedSiteOptimizationStatuses.AwaitingDecision)
            throw new InvalidOperationException("当前优化任务不能生成预览，请刷新后重试");

        session.ExpiresAt = DateTime.UtcNow.Add(SessionLifetime);
        session.UpdatedAt = DateTime.UtcNow;
        var leaseOwner = Guid.NewGuid().ToString("N");
        var previewClaim = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
            x => x.Id == session.Id
                 && x.OwnerUserId == userId
                 && x.Status == HostedSiteOptimizationStatuses.AwaitingDecision,
            Builders<HostedSiteOptimizationSession>.Update
                .Set(x => x.Status, HostedSiteOptimizationStatuses.Previewing)
                .Set(x => x.LeaseOwner, leaseOwner)
                .Set(x => x.LeaseExpiresAt, DateTime.UtcNow.Add(WorkerLeaseLifetime))
                .Set(x => x.ExpiresAt, session.ExpiresAt)
                .Set(x => x.UpdatedAt, session.UpdatedAt),
            cancellationToken: CancellationToken.None);
        if (previewClaim.ModifiedCount != 1)
            throw new InvalidOperationException("优化任务状态已变化，请刷新后查看最新结果");
        session.Status = HostedSiteOptimizationStatuses.Previewing;

        var uploaded = new List<HostedSiteFile>();
        using var leaseCancellation = new CancellationTokenSource();
        var leaseHeartbeat = RenewWorkerLeaseAsync(session.Id, leaseOwner, leaseCancellation.Token);
        try
        {
            var sourceBytes = await _storage.TryDownloadBytesAsync(
                                  session.SourceObjectKey, CancellationToken.None)
                              ?? throw new InvalidOperationException("临时源文件已经过期，请重新选择文件");
            var sourceSha = Convert.ToHexString(SHA256.HashData(sourceBytes)).ToLowerInvariant();
            if (!string.Equals(sourceSha, session.SourceSha256, StringComparison.Ordinal))
                throw new InvalidOperationException("临时源文件校验失败，请重新选择文件");

            var build = BuildOptimizedPackage(sourceBytes);
            if (build.Analysis.Blocked || !build.Analysis.Recommended || build.Files.Count == 0)
                throw new InvalidOperationException(build.Analysis.Error ?? "当前文件无法安全自动优化，请保留原文件");

            // 检查完整清单后再写首个临时对象，避免公开桶提前存放尚未确认的视频。
            EnsurePrivateVideoPreview(build.Files.Keys);
            foreach (var (path, bytes) in build.Files.OrderBy(x => x.Key, StringComparer.Ordinal))
            {
                var key = HostedSiteUploadLimits.IsVideoFile(path)
                    ? HostedPreviewVideo.AllocateKey(_storage, path)
                    : _storage.BuildSiteKey(StorageScope(session), $"__preview/{path}");
                var mime = MimeFor(path);
                var pendingFile = new HostedSiteFile
                {
                    Path = path,
                    CosKey = key,
                    Size = bytes.Length,
                    MimeType = mime,
                };
                uploaded.Add(pendingFile);
                var registered = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.Previewing
                         && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Push(x => x.PreviewFiles, pendingFile)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: CancellationToken.None);
                if (registered.ModifiedCount != 1)
                    throw new InvalidOperationException("优化任务状态已变化，未继续生成预览");
                await _storage.UploadToKeyAsync(
                    key,
                    bytes,
                    mime == "text/html" ? "text/html; charset=utf-8" : mime,
                    CancellationToken.None,
                    "private, no-store");
            }

            var totalSize = uploaded.Sum(x => x.Size);
            var manifestError = HostedSiteService.ValidateZipManifestSize(uploaded);
            if (manifestError != null)
                throw new InvalidOperationException(manifestError);

            session.PreviewFiles = uploaded;
            session.PreviewEntryFile = build.EntryFile;
            session.PreviewAccessToken = NewSecretToken();
            session.PreviewTotalSize = totalSize;
            session.Analysis = build.Analysis;
            session.UpdatedAt = DateTime.UtcNow;

            var completed = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                x => x.Id == session.Id
                     && x.OwnerUserId == userId
                     && x.Status == HostedSiteOptimizationStatuses.Previewing
                     && x.LeaseOwner == leaseOwner,
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.PreviewFiles, session.PreviewFiles)
                    .Set(x => x.PreviewEntryFile, session.PreviewEntryFile)
                    .Set(x => x.PreviewAccessToken, session.PreviewAccessToken)
                    .Set(x => x.PreviewTotalSize, session.PreviewTotalSize)
                    .Set(x => x.Analysis, session.Analysis)
                    .Set(x => x.Status, HostedSiteOptimizationStatuses.PreviewReady)
                    .Set(x => x.LeaseOwner, null)
                    .Set(x => x.LeaseExpiresAt, null)
                    .Set(x => x.UpdatedAt, session.UpdatedAt)
                    .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                cancellationToken: CancellationToken.None);
            if (completed.ModifiedCount != 1)
                throw new InvalidOperationException("优化任务状态已变化，未保存本次预览");
            session.Status = HostedSiteOptimizationStatuses.PreviewReady;
            return ToPreviewResult(session);
        }
        catch
        {
            var cleaned = await CleanupPreviewFilesAsync(uploaded);
            if (cleaned)
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.Previewing
                         && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.Status, HostedSiteOptimizationStatuses.AwaitingDecision)
                        .Set(x => x.PreviewFiles, new List<HostedSiteFile>())
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                    cancellationToken: CancellationToken.None);
            }
            else
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.Previewing
                         && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.Status, HostedSiteOptimizationStatuses.CleanupPending)
                        .Set(x => x.PreviewFiles, uploaded)
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow),
                    cancellationToken: CancellationToken.None);
            }
            throw;
        }
        finally
        {
            leaseCancellation.Cancel();
            try
            {
                await leaseHeartbeat;
            }
            catch (OperationCanceledException)
            {
                // 正常收尾：预览任务已经结束，不再续租。
            }
        }
    }

    public async Task<HostedSite> ConfirmAsync(
        string sessionId,
        string userId,
        string variant,
        CancellationToken ct = default)
    {
        var normalizedVariant = (variant ?? string.Empty).Trim().ToLowerInvariant();
        if (normalizedVariant is not ("original" or "optimized"))
            throw new InvalidOperationException("请选择保存原文件或优化版本");

        var session = await GetOwnedSessionAsync(sessionId, userId, ct);
        if (session.Status == HostedSiteOptimizationStatuses.Saved
            && !string.IsNullOrWhiteSpace(session.CompletedSiteId))
        {
            return await _hostedSites.GetByIdAsync(
                       session.CompletedSiteId, userId, CancellationToken.None)
                   ?? throw new InvalidOperationException("文件已经保存，但站点暂时无法读取，请刷新站点列表");
        }
        var recoveredSite = await TryRecoverCompletedSiteAsync(session, userId, ct);
        if (recoveredSite != null) return recoveredSite;
        EnsureUsable(session);
        if (normalizedVariant == "optimized"
            && (session.Status != HostedSiteOptimizationStatuses.PreviewReady || session.PreviewFiles.Count == 0))
            throw new InvalidOperationException("请先查看优化版本，再决定是否保存");

        var previousStatus = session.Status;
        var leaseOwner = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var claim = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
            x => x.Id == session.Id
                 && x.OwnerUserId == userId
                 && x.Status == previousStatus
                 && x.ExpiresAt > now,
            Builders<HostedSiteOptimizationSession>.Update
                .Set(x => x.Status, HostedSiteOptimizationStatuses.Saving)
                .Set(x => x.LeaseOwner, leaseOwner)
                .Set(x => x.LeaseExpiresAt, now.Add(WorkerLeaseLifetime))
                .Set(x => x.UpdatedAt, now)
                .Set(x => x.ExpiresAt, now.Add(SessionLifetime)),
            cancellationToken: CancellationToken.None);
        if (claim.ModifiedCount != 1)
            throw new InvalidOperationException("这个优化任务正在保存或已经过期，请刷新后重试");

        using var leaseCancellation = new CancellationTokenSource();
        var leaseHeartbeat = RenewWorkerLeaseAsync(session.Id, leaseOwner, leaseCancellation.Token);
        try
        {
            HostedSite saved;
            try
            {
                var zipBytes = normalizedVariant == "original"
                    ? await _storage.TryDownloadBytesAsync(session.SourceObjectKey, CancellationToken.None)
                    : await BuildZipFromPreviewAsync(session, CancellationToken.None);
                if (zipBytes == null || zipBytes.Length == 0)
                    throw new InvalidOperationException("临时文件已经过期，请重新选择文件");

                if (string.IsNullOrWhiteSpace(session.TargetSiteId))
                {
                    saved = await _hostedSites.CreateFromZipAsync(
                        userId,
                        zipBytes,
                        session.Title,
                        session.Description,
                        session.Folder,
                        session.Tags,
                        ct: CancellationToken.None,
                        sourceRef: session.Id);
                }
                else
                {
                    saved = await _hostedSites.ReuploadAsync(
                        session.TargetSiteId,
                        userId,
                        zipBytes,
                        session.SourceFileName,
                        ct: CancellationToken.None,
                        reuploadRef: session.Id);
                    var metadata = await _hostedSites.UpdateAsync(
                        saved.Id,
                        userId,
                        session.Title,
                        session.Description,
                        session.Tags,
                        session.Folder,
                        coverImageUrl: null,
                        ct: CancellationToken.None);
                    if (metadata != null) saved = metadata;
                }
            }
            catch
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id && x.OwnerUserId == userId && x.LeaseOwner == leaseOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.Status, previousStatus)
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow.Add(SessionLifetime)),
                    cancellationToken: CancellationToken.None);
                throw;
            }

            // 从这里开始正式站点已经保存成功，后续清理异常不能再把状态恢复成可确认，
            // 否则客户端重试会重复创建站点。先固化完成身份，再做不影响结果的清理。
            if (!await PersistSavedCompletionAsync(session.Id, userId, saved.Id))
            {
                _logger.LogError(
                    "网页托管站点已保存但无法登记确认结果，保留临时文件供恢复: {SessionId} {SiteId}",
                    session.Id,
                    saved.Id);
                throw new InvalidOperationException("站点已保存，正在登记结果，请刷新站点列表后重试");
            }

            session.Status = HostedSiteOptimizationStatuses.Saved;
            session.CompletedSiteId = saved.Id;

            if (await CleanupSessionFilesAsync(session))
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.OwnerUserId == userId
                         && x.Status == HostedSiteOptimizationStatuses.Saved,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.SourceObjectKey, string.Empty)
                        .Set(x => x.PreviewFiles, new List<HostedSiteFile>()),
                    cancellationToken: CancellationToken.None);
            }
            return saved;
        }
        finally
        {
            leaseCancellation.Cancel();
            try
            {
                await leaseHeartbeat;
            }
            catch (OperationCanceledException)
            {
                // 正常收尾：确认请求已经结束，不再续租。
            }
        }
    }

    // 预览与正式可能共库。普通网页会话沿用原行为，MCP 分片只能由同部署、同存储接手。
    // 仅过期清理允许同分支的新版本回收前一个版本遗留的临时对象。
    private FilterDefinition<HostedSiteOptimizationSession> CurrentStorage(bool cleanup = false)
    {
        var f = Builders<HostedSiteOptimizationSession>.Filter;
        var provider = (_storage as IAssetStorageRuntimeInfo)?.ProviderName ?? AssetStorageProviderResolver.Local;
        var deployment = cleanup
            ? f.Eq(x => x.Mcp!.DurableScope, DeploymentScope.CurrentDurable)
            : f.Eq(x => x.Mcp!.DeploymentSlug, DeploymentScope.Current);
        return f.Eq(x => x.Mcp, null) | (deployment & f.Eq(x => x.Mcp!.Provider, provider));
    }

    public async Task CancelAsync(string sessionId, string userId, CancellationToken ct = default)
    {
        var session = await _db.HostedSiteOptimizationSessions
            .Find(CurrentStorage() & Builders<HostedSiteOptimizationSession>.Filter
                .Where(x => x.Id == sessionId && x.OwnerUserId == userId))
            .FirstOrDefaultAsync(ct);
        if (session == null) return;
        if (GetUploadClientStatus(session.Status) is HostedSiteOptimizationStatuses.Analyzing
            or HostedSiteOptimizationStatuses.Previewing
            or HostedSiteOptimizationStatuses.Saving)
            throw new InvalidOperationException("文件正在后台处理，请等待当前步骤完成");

        var cleanupAfter = DateTime.UtcNow.Add(WorkerLeaseLifetime);
        var claim = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
            Builders<HostedSiteOptimizationSession>.Filter.And(
                Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.Id, session.Id),
                Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.OwnerUserId, userId),
                Builders<HostedSiteOptimizationSession>.Filter.Nin(
                    x => x.Status,
                    new[]
                    {
                        HostedSiteOptimizationStatuses.Analyzing,
                        HostedSiteOptimizationStatuses.ZipEntryAnalyzing,
                        HostedSiteOptimizationStatuses.VideoAnalyzing,
                        HostedSiteOptimizationStatuses.McpAnalyzing,
                        HostedSiteOptimizationStatuses.Previewing,
                        HostedSiteOptimizationStatuses.Saving,
                    })),
            Builders<HostedSiteOptimizationSession>.Update
                .Set(x => x.Status, HostedSiteOptimizationStatuses.CleanupPending)
                .Set(x => x.ExpiresAt, cleanupAfter)
                .Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);
        if (claim.MatchedCount == 0)
            throw new InvalidOperationException("文件正在后台处理，请等待当前步骤完成");

        // 保留取消墓碑一个完整租约周期。已经开始的分片写入即使晚于取消落盘，
        // 也仍有会话账本可供周期清理收敛，不会成为永久孤儿对象。
        session.Status = HostedSiteOptimizationStatuses.CleanupPending;
        session.ExpiresAt = cleanupAfter;
    }

    public async Task<HostedSiteOptimizationQueueHealth> GetQueueHealthAsync(CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var queued = await _db.HostedSiteOptimizationSessions
            .Find(CurrentStorage() & Builders<HostedSiteOptimizationSession>.Filter.Where(x => x.Status == HostedSiteOptimizationStatuses.Queued
                       || x.Status == HostedSiteOptimizationStatuses.ZipEntryQueued
                       || x.Status == HostedSiteOptimizationStatuses.VideoQueued
                       || x.Status == HostedSiteOptimizationStatuses.McpQueued))
            .SortBy(x => x.UpdatedAt)
            .Limit(QueueBacklogThreshold + 1)
            .ToListAsync(ct);
        var holders = await _db.HostedSiteOptimizationSessions
            .Find(CurrentStorage() & Builders<HostedSiteOptimizationSession>.Filter.Where(x => x.Status == HostedSiteOptimizationStatuses.Analyzing
                       || x.Status == HostedSiteOptimizationStatuses.ZipEntryAnalyzing
                       || x.Status == HostedSiteOptimizationStatuses.VideoAnalyzing
                       || x.Status == HostedSiteOptimizationStatuses.McpAnalyzing
                       || x.Status == HostedSiteOptimizationStatuses.Previewing
                       || x.Status == HostedSiteOptimizationStatuses.Saving))
            .SortBy(x => x.UpdatedAt)
            .Limit(100)
            .ToListAsync(ct);
        var oldestQueuedAt = queued.FirstOrDefault()?.UpdatedAt;
        var oldestAge = oldestQueuedAt.HasValue ? now - oldestQueuedAt.Value : (TimeSpan?)null;
        var expiredHolderCount = holders.Count(x => x.LeaseExpiresAt.HasValue && x.LeaseExpiresAt <= now);
        var healthy = IsQueueHealthy(queued.Count, oldestAge, expiredHolderCount);
        return new HostedSiteOptimizationQueueHealth
        {
            Healthy = healthy,
            QueuedCount = queued.Count,
            ActiveCount = holders.Count,
            ExpiredHolderCount = expiredHolderCount,
            OldestQueuedAt = oldestQueuedAt,
            HolderSessionIds = holders.Select(x => x.Id).ToList(),
            QueuedSessionIds = queued.Take(20).Select(x => x.Id).ToList(),
            Message = healthy
                ? "网页托管优化队列正常"
                : "网页托管优化队列积压或持有者租约异常，请检查后台任务",
        };
    }

    internal static bool IsQueueHealthy(int queuedCount, TimeSpan? oldestQueueAge, int expiredHolderCount)
        => queuedCount <= QueueBacklogThreshold
           && expiredHolderCount == 0
           && (!oldestQueueAge.HasValue || oldestQueueAge < QueueStallThreshold);

    public async Task<(int Selected, int Deleted)> CleanupExpiredAsync(CancellationToken ct = default)
    {
        var cleanupNow = DateTime.UtcNow;
        var expired = await _db.HostedSiteOptimizationSessions
            .Find(CurrentStorage(cleanup: true) & Builders<HostedSiteOptimizationSession>.Filter.Lte(x => x.ExpiresAt, cleanupNow))
            .Limit(20)
            .ToListAsync(ct);
        var cleanedCount = 0;
        foreach (var session in expired)
        {
            var cleanupOwner = Guid.NewGuid().ToString("N");
            var claimFilter = Builders<HostedSiteOptimizationSession>.Filter.And(
                Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.Id, session.Id),
                Builders<HostedSiteOptimizationSession>.Filter.Lte(x => x.ExpiresAt, cleanupNow));
            var claimed = await _db.HostedSiteOptimizationSessions.FindOneAndUpdateAsync(
                claimFilter,
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.Status, HostedSiteOptimizationStatuses.CleanupPending)
                    .Set(x => x.LeaseOwner, cleanupOwner)
                    .Set(x => x.LeaseExpiresAt, cleanupNow.Add(WorkerLeaseLifetime))
                    .Set(x => x.ExpiresAt, cleanupNow.Add(WorkerLeaseLifetime))
                    .Set(x => x.UpdatedAt, cleanupNow),
                new FindOneAndUpdateOptions<HostedSiteOptimizationSession>
                {
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None);
            if (claimed == null) continue;
            if (await CleanupSessionFilesAsync(claimed))
            {
                var deleted = await _db.HostedSiteOptimizationSessions.DeleteOneAsync(
                    x => x.Id == session.Id
                         && x.Status == HostedSiteOptimizationStatuses.CleanupPending
                         && x.LeaseOwner == cleanupOwner,
                    ct);
                if (deleted.DeletedCount == 1) cleanedCount++;
            }
            else
            {
                await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    x => x.Id == session.Id
                         && x.Status == HostedSiteOptimizationStatuses.CleanupPending
                         && x.LeaseOwner == cleanupOwner,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.ExpiresAt, cleanupNow.Add(CleanupRetryDelay)),
                    cancellationToken: CancellationToken.None);
            }
        }
        return (expired.Count, cleanedCount);
    }

    private async Task<HostedSiteOptimizationSession> GetOwnedSessionAsync(
        string sessionId,
        string userId,
        CancellationToken ct)
        => await _db.HostedSiteOptimizationSessions
               .Find(CurrentStorage() & Builders<HostedSiteOptimizationSession>.Filter
                   .Where(x => x.Id == sessionId && x.OwnerUserId == userId))
               .FirstOrDefaultAsync(ct)
           ?? throw new KeyNotFoundException("优化任务不存在或已经过期");

    private async Task<HostedSite?> TryRecoverCompletedSiteAsync(
        HostedSiteOptimizationSession session,
        string userId,
        CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(session.CompletedSiteId))
            return null;

        HostedSite? persisted;
        if (string.IsNullOrWhiteSpace(session.TargetSiteId))
        {
            if (session.Status is not (HostedSiteOptimizationStatuses.Saving or HostedSiteOptimizationStatuses.Failed))
                return null;
            persisted = await _db.HostedSites
                .Find(x => x.OwnerUserId == userId
                           && x.SourceType == "upload"
                           && x.SourceRef == session.Id)
                .SortByDescending(x => x.CreatedAt)
                .FirstOrDefaultAsync(ct);
        }
        else
        {
            if (session.Status is not (
                    HostedSiteOptimizationStatuses.Saving
                    or HostedSiteOptimizationStatuses.Failed
                    or HostedSiteOptimizationStatuses.AwaitingDecision
                    or HostedSiteOptimizationStatuses.PreviewReady))
                return null;
            var marker = await _db.HostedSites
                .Find(x => x.Id == session.TargetSiteId && x.LastReuploadRef == session.Id)
                .FirstOrDefaultAsync(ct);
            if (marker == null) return null;
            persisted = await _hostedSites.GetByIdAsync(marker.Id, userId, CancellationToken.None);
            if (persisted != null)
                persisted = await ApplyReuploadMetadataAsync(session, persisted);
        }
        if (persisted == null) return null;
        if (!await PersistSavedCompletionAsync(session.Id, userId, persisted.Id))
            throw new InvalidOperationException("站点已保存，正在恢复任务状态，请稍后重试");
        return await _hostedSites.GetByIdAsync(persisted.Id, userId, ct) ?? persisted;
    }

    private async Task<bool> PersistSavedCompletionAsync(string sessionId, string userId, string siteId)
    {
        for (var attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                var filter = Builders<HostedSiteOptimizationSession>.Filter.And(
                    Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.Id, sessionId),
                    Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.OwnerUserId, userId),
                    Builders<HostedSiteOptimizationSession>.Filter.In(
                        x => x.Status,
                        new[]
                        {
                            HostedSiteOptimizationStatuses.Saving,
                            HostedSiteOptimizationStatuses.Failed,
                            HostedSiteOptimizationStatuses.Saved,
                        }),
                    Builders<HostedSiteOptimizationSession>.Filter.Or(
                        Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.CompletedSiteId, null),
                        Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.CompletedSiteId, siteId)));
                var result = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                    filter,
                    Builders<HostedSiteOptimizationSession>.Update
                        .Set(x => x.CompletedSiteId, siteId)
                        .Set(x => x.Status, HostedSiteOptimizationStatuses.Saved)
                        .Set(x => x.Error, null)
                        .Set(x => x.LeaseOwner, null)
                        .Set(x => x.LeaseExpiresAt, null)
                        .Set(x => x.UpdatedAt, DateTime.UtcNow)
                        .Set(x => x.ExpiresAt, DateTime.UtcNow.AddMinutes(10)),
                    cancellationToken: CancellationToken.None);
                return result.MatchedCount == 1;
            }
            catch (Exception ex) when (attempt < 3)
            {
                _logger.LogWarning(
                    ex,
                    "网页托管完成状态登记失败，准备重试: {SessionId} {Attempt}",
                    sessionId,
                    attempt);
                await Task.Delay(TimeSpan.FromMilliseconds(50 * attempt), CancellationToken.None);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "网页托管完成状态登记连续失败: {SessionId}", sessionId);
                return false;
            }
        }
        return false;
    }

    private static void EnsureUsable(HostedSiteOptimizationSession session)
    {
        if (session.ExpiresAt <= DateTime.UtcNow)
            throw new InvalidOperationException("优化任务已经过期，请重新选择文件");
        if (session.Status == HostedSiteOptimizationStatuses.Saving)
            throw new InvalidOperationException("优化版本正在保存，请稍后查看结果");
        if (session.Status == HostedSiteOptimizationStatuses.Previewing)
            throw new InvalidOperationException("正在生成优化预览，请稍后再试");
        if (session.Status == HostedSiteOptimizationStatuses.CleanupPending)
            throw new InvalidOperationException("这个优化任务已经结束，请刷新站点列表查看结果");
        if (GetUploadClientStatus(session.Status) is HostedSiteOptimizationStatuses.Uploading
            or HostedSiteOptimizationStatuses.Queued
            or HostedSiteOptimizationStatuses.Analyzing)
            throw new InvalidOperationException("文件仍在后台分析，请稍后再试");
        if (session.Status == HostedSiteOptimizationStatuses.Failed)
            throw new InvalidOperationException(session.Error ?? "文件处理未完成，请重新上传");
    }

    private HostedSiteOptimizationPreviewResult ToPreviewResult(HostedSiteOptimizationSession session)
    {
        var entry = session.PreviewFiles.FirstOrDefault(
            x => string.Equals(x.Path, session.PreviewEntryFile, StringComparison.OrdinalIgnoreCase));
        if (entry == null) throw new InvalidOperationException("优化版本缺少入口文件，请重新优化");
        return new HostedSiteOptimizationPreviewResult
        {
            SessionId = session.Id,
            PreviewUrl = BuildPreviewProxyUrl(session, entry.Path),
            EntryFile = entry.Path,
            FileCount = session.PreviewFiles.Count,
            TotalSize = session.PreviewTotalSize,
            ExpiresAt = session.ExpiresAt,
            Analysis = session.Analysis,
        };
    }

    public async Task<HostedSiteOptimizationPreviewFileResult?> GetPreviewFileAsync(
        string sessionId,
        string accessToken,
        string filePath,
        CancellationToken ct = default)
    {
        var session = await _db.HostedSiteOptimizationSessions
            .Find(x => x.Id == sessionId
                       && x.Status == HostedSiteOptimizationStatuses.PreviewReady
                       && x.ExpiresAt > DateTime.UtcNow)
            .FirstOrDefaultAsync(ct);
        return session == null ? null : await ReadPreviewFileAsync(session, accessToken, filePath, ct);
    }

    internal async Task<HostedSiteOptimizationPreviewFileResult?> ReadPreviewFileAsync(
        HostedSiteOptimizationSession session, string accessToken, string filePath, CancellationToken ct)
    {
        if (!SecretEquals(session.PreviewAccessToken, accessToken)) return null;

        var normalized = NormalizePath(Uri.UnescapeDataString(filePath ?? string.Empty)).TrimStart('/');
        if (string.IsNullOrWhiteSpace(normalized) || IsUnsafePath(normalized)) return null;
        var file = session.PreviewFiles.FirstOrDefault(
            x => string.Equals(x.Path, normalized, StringComparison.Ordinal));
        if (file == null) return null;
        if (HostedSiteUploadLimits.IsVideoFile(file.Path))
        {
            var direct = PreviewVideoUrl(session, file);
            return direct == null ? null : new HostedSiteOptimizationPreviewFileResult
            {
                DirectVideoUrl = direct,
                MimeType = file.MimeType,
            };
        }

        var bytes = await _storage.TryDownloadBytesAsync(file.CosKey, ct);
        if (bytes != null)
            bytes = RewriteRootReferencesForPreview(
                bytes, file.MimeType, BuildPreviewProxyBase(session), normalized);
        Uri? mediaOrigin = null;
        if (bytes != null && file.MimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase)
            && session.PreviewFiles.FirstOrDefault(x => HostedSiteUploadLimits.IsVideoFile(x.Path)) is { } video
            && PreviewVideoUrl(session, video) is { } url)
            mediaOrigin = new Uri(url.GetLeftPart(UriPartial.Authority));
        return bytes == null
            ? null
            : new HostedSiteOptimizationPreviewFileResult
            {
                Bytes = bytes,
                MimeType = file.MimeType,
                MediaOrigin = mediaOrigin,
            };
    }

    internal void EnsurePrivateVideoPreview(IEnumerable<string> paths)
    {
        if (paths.Any(HostedSiteUploadLimits.IsVideoFile) && !_storage.SupportsPrivateHostedVideoPreview)
            throw new InvalidOperationException("当前环境无法私密预览视频。请选择「原样发布」，保存后再播放");
    }

    private Uri? PreviewVideoUrl(HostedSiteOptimizationSession session, HostedSiteFile file)
    {
        if (!_storage.SupportsPrivateHostedVideoPreview) return null;
        // 老预览的对象路径与源包共用目录，不得把该目录作为重定向目标发给浏览器。
        if (file.CosKey.StartsWith(_storage.BuildSiteKey(StorageScope(session), "__preview/"), StringComparison.Ordinal))
            return null;
        var uri = _storage.SignHostedPreviewVideo(file.CosKey, session.ExpiresAt);
        return uri is { IsAbsoluteUri: true, Scheme: "https", UserInfo: "" } ? uri : null;
    }

    internal static string BuildPreviewProxyUrl(HostedSiteOptimizationSession session, string filePath)
    {
        var escapedPath = string.Join("/", NormalizePath(filePath).Split('/').Select(Uri.EscapeDataString));
        return BuildPreviewProxyBase(session) + escapedPath;
    }

    private static string BuildPreviewProxyBase(HostedSiteOptimizationSession session)
        => $"/api/web-pages/optimization/{Uri.EscapeDataString(session.Id)}/preview-content/"
           + $"{Uri.EscapeDataString(session.PreviewAccessToken)}/";

    internal static byte[] RewriteRootReferencesForPreview(
        byte[] bytes,
        string mimeType,
        string proxyBase,
        string ownerPath)
    {
        if (!mimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase)
            && !mimeType.StartsWith("text/css", StringComparison.OrdinalIgnoreCase)
            && !mimeType.Contains("javascript", StringComparison.OrdinalIgnoreCase))
            return bytes;

        if (!TryDecodeUtf8(bytes, out var text)) return bytes;
        if (mimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase))
        {
            text = HtmlBaseHrefRegex().Replace(text, match =>
            {
                var href = match.Groups["path"].Value;
                if (IsIgnoredReference(href) || IsExternalReference(href)) return match.Value;
                var basePath = href.Split('?', '#')[0].Trim().Replace('\\', '/');
                if (string.IsNullOrWhiteSpace(basePath)) return match.Value;
                const string directoryMarker = "__preview_base__.html";
                var resolved = basePath.EndsWith("/", StringComparison.Ordinal)
                    ? ResolveReference(ownerPath, basePath + directoryMarker)
                    : ResolveReference(ownerPath, basePath);
                if (string.IsNullOrWhiteSpace(resolved)) return match.Value;
                if (resolved.EndsWith(directoryMarker, StringComparison.Ordinal))
                    resolved = resolved[..^directoryMarker.Length];
                var escaped = string.Join('/', resolved.Split('/').Select(Uri.EscapeDataString));
                var pathGroup = match.Groups["path"];
                var relativeIndex = pathGroup.Index - match.Index;
                return match.Value[..relativeIndex] + proxyBase + escaped
                       + match.Value[(relativeIndex + pathGroup.Length)..];
            });
            var htmlWithRewrittenBase = text;
            text = RewriteHtmlRootResourceReferences(
                htmlWithRewrittenBase,
                path => proxyBase + path.TrimStart('/'),
                skipBaseTag: true);
            text = RewriteHtmlEmbeddedRootReferences(
                text,
                path => proxyBase + path.TrimStart('/'));
        }
        else if (mimeType.StartsWith("text/css", StringComparison.OrdinalIgnoreCase))
        {
            text = Regex.Replace(
                text,
                "(?<prefix>(?:url\\(\\s*|@import\\s+)[\\\"']?)/(?!/)",
                match => match.Groups["prefix"].Value + proxyBase,
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        else
        {
            text = Regex.Replace(
                text,
                "(?<prefix>(?:from\\s+|import\\s*(?:\\(\\s*)?|require\\s*\\(\\s*|fetch\\s*\\(\\s*|new\\s+(?:Shared)?Worker\\s*\\(\\s*|navigator\\.serviceWorker\\.register\\s*\\(\\s*|importScripts\\s*\\(\\s*)[\\\"'])/(?!/)",
                match => match.Groups["prefix"].Value + proxyBase,
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        return Encoding.UTF8.GetBytes(text);
    }

    internal static byte[] RewriteRootReferencesForArtifact(byte[] bytes, string mimeType, string ownerPath)
    {
        if (!mimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase)
            && !mimeType.StartsWith("text/css", StringComparison.OrdinalIgnoreCase)
            && !mimeType.Contains("javascript", StringComparison.OrdinalIgnoreCase))
            return bytes;

        if (!TryDecodeUtf8(bytes, out var text)) return bytes;
        string Rewrite(Match match)
        {
            var target = match.Groups["path"].Value;
            return match.Groups["prefix"].Value + RelativeReference(ownerPath, target.TrimStart('/'));
        }

        if (mimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase))
        {
            text = RewriteHtmlRootResourceReferences(
                text,
                path => RelativeReference(ownerPath, path.TrimStart('/')),
                skipBaseTag: false);
            text = RewriteHtmlEmbeddedRootReferences(
                text,
                path => RelativeReference(ownerPath, path.TrimStart('/')));
        }
        else if (mimeType.StartsWith("text/css", StringComparison.OrdinalIgnoreCase))
        {
            text = Regex.Replace(
                text,
                "(?<prefix>(?:url\\(\\s*|@import\\s+)[\\\"']?)(?<path>/(?!/)[^\\)\\\"']*)",
                Rewrite,
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        else
        {
            text = Regex.Replace(
                text,
                "(?<prefix>(?:from\\s+|import\\s*(?:\\(\\s*)?|require\\s*\\(\\s*|fetch\\s*\\(\\s*|new\\s+(?:Shared)?Worker\\s*\\(\\s*|navigator\\.serviceWorker\\.register\\s*\\(\\s*|importScripts\\s*\\(\\s*)[\\\"'])(?<path>/(?!/)[^\\\"']*)",
                Rewrite,
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        return Encoding.UTF8.GetBytes(text);
    }

    private static string RewriteHtmlEmbeddedRootReferences(
        string html,
        Func<string, string> rewritePath)
    {
        html = HtmlSrcSetAttributeRegex().Replace(html, match =>
        {
            var paths = match.Groups["paths"];
            var rewritten = Regex.Replace(
                paths.Value,
                "(?<prefix>(?:^|,)\\s*)(?<path>/(?!/)[^\\s,]+)",
                candidate => candidate.Groups["prefix"].Value
                             + rewritePath(candidate.Groups["path"].Value),
                RegexOptions.CultureInvariant);
            var offset = paths.Index - match.Index;
            return match.Value[..offset] + rewritten + match.Value[(offset + paths.Length)..];
        });

        string RewriteCssBody(Match match)
        {
            var body = match.Groups["body"];
            var rewritten = Regex.Replace(
                body.Value,
                "(?<prefix>(?:url\\(\\s*|@import\\s+)[\\\"']?)(?<path>/(?!/)[^\\)\\\"']*)",
                reference => reference.Groups["prefix"].Value
                             + rewritePath(reference.Groups["path"].Value),
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            var offset = body.Index - match.Index;
            return match.Value[..offset] + rewritten + match.Value[(offset + body.Length)..];
        }

        html = HtmlStyleAttributeRegex().Replace(html, RewriteCssBody);
        return InlineStyleRegex().Replace(html, RewriteCssBody);
    }

    private static string RewriteHtmlRootResourceReferences(
        string html,
        Func<string, string> rewritePath,
        bool skipBaseTag)
    {
        return HtmlStartTagRegex().Replace(html, tag =>
        {
            if (skipBaseTag && HtmlBaseTagRegex().IsMatch(tag.Value)) return tag.Value;
            return HtmlResourceAttributeRegex().Replace(tag.Value, match =>
            {
                var path = match.Groups["path"];
                if (!path.Value.StartsWith('/') || path.Value.StartsWith("//", StringComparison.Ordinal))
                    return match.Value;
                var offset = path.Index - match.Index;
                return match.Value[..offset] + rewritePath(path.Value)
                       + match.Value[(offset + path.Length)..];
            });
        });
    }

    internal static bool SecretEquals(string expected, string supplied)
    {
        if (string.IsNullOrWhiteSpace(expected) || string.IsNullOrWhiteSpace(supplied)) return false;
        var expectedBytes = Encoding.UTF8.GetBytes(expected);
        var suppliedBytes = Encoding.UTF8.GetBytes(supplied);
        return expectedBytes.Length == suppliedBytes.Length
               && CryptographicOperations.FixedTimeEquals(expectedBytes, suppliedBytes);
    }

    private async Task<byte[]?> BuildZipFromPreviewAsync(
        HostedSiteOptimizationSession session,
        CancellationToken ct)
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var file in session.PreviewFiles.OrderBy(x => x.Path, StringComparer.Ordinal))
            {
                var bytes = await _storage.TryDownloadBytesAsync(file.CosKey, ct);
                if (bytes == null) return null;
                var entry = archive.CreateEntry(file.Path, CompressionLevel.Optimal);
                await using var stream = entry.Open();
                await stream.WriteAsync(bytes, ct);
            }
        }
        return output.ToArray();
    }

    internal Task<FileStream> DownloadChunksAsync(HostedSiteOptimizationSession session)
    {
        if (!HostedSiteUploadLimits.IsVideoFile(session.SourceFileName))
            return CreateTemporaryArchiveAsync(session.SourceFileSize, target => CopyChunksAsync(session, target));

        var title = string.IsNullOrWhiteSpace(session.Title)
            ? Path.GetFileNameWithoutExtension(session.SourceFileName) : session.Title;
        var html = HostedSiteMediaPage.BuildVideoWrapper(session.SourceFileName, title);
        return BuildMediaArchiveAsync(session.SourceFileName, html, session.SourceFileSize,
            target => CopyChunksAsync(session, target));
    }

    public static Task<FileStream> BuildMediaArchiveAsync(string assetName, string html, long size,
        Func<Stream, Task> copyAsset) => CreateTemporaryArchiveAsync(size, async stream =>
    {
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        await using (var page = archive.CreateEntry("index.html", CompressionLevel.Optimal).Open())
            await page.WriteAsync(Encoding.UTF8.GetBytes(html));
        await using var asset = archive.CreateEntry(assetName, CompressionLevel.NoCompression).Open();
        await copyAsset(asset);
    });

    // 和旧客户端的 ASP.NET 表单缓冲共用磁盘卷。不能只看可用空间，tmpfs 的容量也会算进去。
    internal static void CheckArchiveSpace(long size, string format, long available)
    {
        // .NET 8 在 Linux 上也会把 tmpfs 的文件系统编号映射为 udev。
        if (size > MaxOptimizationBytes &&
            (format.Equals("tmpfs", StringComparison.OrdinalIgnoreCase) ||
             format.Equals("udev", StringComparison.OrdinalIgnoreCase) ||
             format.Equals("ramfs", StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("大文件暂存服务不可用，文件尚未保存，请联系管理员或选择较小的文件");
        var reserve = size > MaxOptimizationBytes ? 1024L * 1024 * 1024 : 64L * 1024 * 1024;
        if (available < size + reserve)
            throw new InvalidOperationException("上传暂存空间不足，文件尚未保存，请稍后重试或缩小文件");
    }

    internal static async Task<FileStream> CreateTemporaryArchiveAsync(long size, Func<Stream, Task> write)
    {
        var directory = Environment.GetEnvironmentVariable("ASPNETCORE_TEMP") ?? Path.GetTempPath();
        var drive = new DriveInfo(directory);
        CheckArchiveSpace(size, drive.DriveFormat, drive.AvailableFreeSpace);
        var stream = new FileStream(Path.Combine(directory, $"hosted-site-{Guid.NewGuid():N}.zip"),
            FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 64 * 1024,
            FileOptions.Asynchronous | FileOptions.DeleteOnClose);
        try
        {
            // Linux 打开后立即解除目录项。即使进程意外退出，内核也会在句柄关闭时释放归档。
            if (OperatingSystem.IsLinux()) File.Delete(stream.Name);
            await write(stream);
            stream.Position = 0;
            return stream;
        }
        catch
        {
            await stream.DisposeAsync();
            throw;
        }
    }

    private async Task CopyChunksAsync(HostedSiteOptimizationSession session, Stream destination)
    {
        using var digest = session.Mcp == null ? null : IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long copied = 0;
        for (var index = 0; index < session.TotalChunks; index++)
        {
            var chunk = await _storage.TryDownloadBytesAsync(BuildChunkKey(session, index), CancellationToken.None)
                        ?? throw new InvalidOperationException("临时上传分片已经过期，请重新选择文件");
            if (chunk.LongLength != Math.Min(session.ChunkSize, session.SourceFileSize - copied))
                throw new InvalidOperationException("上传文件校验失败，请重新选择文件");
            digest?.AppendData(chunk);
            await destination.WriteAsync(chunk);
            copied += chunk.LongLength;
        }
        if (copied != session.SourceFileSize)
            throw new InvalidOperationException("上传文件校验失败，请重新选择文件");
        if (digest != null && !Convert.ToHexString(digest.GetHashAndReset())
                .Equals(session.Mcp!.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("文件内容与开始上传时不一致，请核对原文件后重新发起上传");
    }

    private async Task<bool> CleanupSessionFilesAsync(HostedSiteOptimizationSession session)
    {
        var cleaned = await TryDeleteAsync(session.SourceObjectKey);
        for (var index = 0; index < session.TotalChunks; index++)
            cleaned = await TryDeleteAsync(BuildChunkKey(session, index)) && cleaned;
        foreach (var file in session.PreviewFiles)
            cleaned = await TryDeleteAsync(file.CosKey) && cleaned;
        return cleaned;
    }

    private async Task<bool> CleanupPreviewFilesAsync(IEnumerable<HostedSiteFile> files)
    {
        var cleaned = true;
        foreach (var file in files)
            cleaned = await TryDeleteAsync(file.CosKey) && cleaned;
        return cleaned;
    }

    private async Task CleanupChunkFilesAsync(HostedSiteOptimizationSession session)
    {
        for (var index = 0; index < session.TotalChunks; index++)
            await TryDeleteAsync(BuildChunkKey(session, index));
    }

    private string BuildChunkKey(HostedSiteOptimizationSession session, int chunkIndex)
        => _storage.BuildSiteKey(StorageScope(session), $"__chunks/{chunkIndex:D6}.part");

    internal static string StorageScope(HostedSiteOptimizationSession session)
        => string.IsNullOrWhiteSpace(session.TemporaryStorageId) ? session.Id : session.TemporaryStorageId;

    private static string NewSecretToken()
        => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    private async Task RenewWorkerLeaseAsync(
        string sessionId,
        string leaseOwner,
        CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(WorkerLeaseHeartbeat);
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            var now = DateTime.UtcNow;
            var renewed = await _db.HostedSiteOptimizationSessions.UpdateOneAsync(
                Builders<HostedSiteOptimizationSession>.Filter.And(
                    Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.Id, sessionId),
                    Builders<HostedSiteOptimizationSession>.Filter.Eq(x => x.LeaseOwner, leaseOwner),
                    Builders<HostedSiteOptimizationSession>.Filter.In(
                        x => x.Status,
                        new[]
                        {
                            HostedSiteOptimizationStatuses.Analyzing,
                            HostedSiteOptimizationStatuses.ZipEntryAnalyzing,
                            HostedSiteOptimizationStatuses.VideoAnalyzing,
                            HostedSiteOptimizationStatuses.McpAnalyzing,
                            HostedSiteOptimizationStatuses.Previewing,
                            HostedSiteOptimizationStatuses.Saving,
                        })),
                Builders<HostedSiteOptimizationSession>.Update
                    .Set(x => x.LeaseExpiresAt, now.Add(WorkerLeaseLifetime))
                    .Set(x => x.UpdatedAt, now)
                    .Set(x => x.ExpiresAt, now.Add(SessionLifetime)),
                cancellationToken: CancellationToken.None);
            if (renewed.MatchedCount == 0) return;
        }
    }

    private async Task FailExpiredWorkerSavesAsync(DateTime now)
    {
        await _db.HostedSiteOptimizationSessions.UpdateManyAsync(
            Builders<HostedSiteOptimizationSession>.Filter.And(
                CurrentStorage(),
                Builders<HostedSiteOptimizationSession>.Filter.Eq(
                    x => x.Status, HostedSiteOptimizationStatuses.Saving),
                Builders<HostedSiteOptimizationSession>.Filter.Ne(x => x.LeaseOwner, null),
                Builders<HostedSiteOptimizationSession>.Filter.Lt(x => x.LeaseExpiresAt, now)),
            Builders<HostedSiteOptimizationSession>.Update
                .Set(x => x.Status, HostedSiteOptimizationStatuses.Failed)
                .Set(x => x.Error, "保存进程意外中断，请先刷新站点列表；如果未出现新站点，请重新上传")
                .Set(x => x.LeaseOwner, null)
                .Set(x => x.LeaseExpiresAt, null)
                .Set(x => x.UpdatedAt, now)
                .Set(x => x.ExpiresAt, now.Add(SessionLifetime)),
            cancellationToken: CancellationToken.None);
    }

    private Task<HostedSiteOptimizationSession> ClaimQueuedUploadAsync(DateTime now, string leaseOwner)
    {
        var filter = Builders<HostedSiteOptimizationSession>.Filter;
        var claimable = filter.In(x => x.Status,
                new[] { HostedSiteOptimizationStatuses.Queued, HostedSiteOptimizationStatuses.ZipEntryQueued,
                    HostedSiteOptimizationStatuses.VideoQueued, HostedSiteOptimizationStatuses.McpQueued })
            | (filter.In(x => x.Status,
                   new[] { HostedSiteOptimizationStatuses.Analyzing, HostedSiteOptimizationStatuses.ZipEntryAnalyzing,
                       HostedSiteOptimizationStatuses.VideoAnalyzing, HostedSiteOptimizationStatuses.McpAnalyzing })
               & (filter.Eq(x => x.LeaseExpiresAt, null) | filter.Lt(x => x.LeaseExpiresAt, now)));
        // Choose the analysis state in the same write that takes the lease, so older workers can still
        // recognize and recover their own jobs without being able to claim jobs with newer semantics.
        static BsonDocument ClaimStatus(string queued, string analyzing, BsonValue fallback)
            => new("$cond", new BsonArray
            {
                new BsonDocument("$in", new BsonArray
                {
                    $"${nameof(HostedSiteOptimizationSession.Status)}",
                    new BsonArray { queued, analyzing },
                }),
                analyzing, fallback,
            });
        var nextStatus = ClaimStatus(HostedSiteOptimizationStatuses.McpQueued, HostedSiteOptimizationStatuses.McpAnalyzing,
            ClaimStatus(HostedSiteOptimizationStatuses.VideoQueued, HostedSiteOptimizationStatuses.VideoAnalyzing,
                ClaimStatus(HostedSiteOptimizationStatuses.ZipEntryQueued, HostedSiteOptimizationStatuses.ZipEntryAnalyzing,
                    HostedSiteOptimizationStatuses.Analyzing)));
        var updates = new BsonDocument
        {
            { nameof(HostedSiteOptimizationSession.Status), nextStatus },
            { nameof(HostedSiteOptimizationSession.Error), BsonNull.Value },
            { nameof(HostedSiteOptimizationSession.LeaseOwner), leaseOwner },
            { nameof(HostedSiteOptimizationSession.LeaseExpiresAt), now.Add(WorkerLeaseLifetime) },
            { nameof(HostedSiteOptimizationSession.UpdatedAt), now },
            { nameof(HostedSiteOptimizationSession.ExpiresAt), now.Add(SessionLifetime) },
        };
        return _db.HostedSiteOptimizationSessions.FindOneAndUpdateAsync(
            claimable & CurrentStorage(),
            Builders<HostedSiteOptimizationSession>.Update.Pipeline(new BsonDocument[] { new("$set", updates) }),
            new FindOneAndUpdateOptions<HostedSiteOptimizationSession>
            {
                ReturnDocument = ReturnDocument.After,
                Sort = Builders<HostedSiteOptimizationSession>.Sort.Ascending(x => x.UpdatedAt),
            },
            CancellationToken.None);
    }

    private static string GetUploadClientStatus(string status) => status switch
    {
        HostedSiteOptimizationStatuses.ZipEntryQueued or HostedSiteOptimizationStatuses.VideoQueued
            or HostedSiteOptimizationStatuses.McpQueued
            => HostedSiteOptimizationStatuses.Queued,
        HostedSiteOptimizationStatuses.ZipEntryAnalyzing or HostedSiteOptimizationStatuses.VideoAnalyzing
            or HostedSiteOptimizationStatuses.McpAnalyzing
            => HostedSiteOptimizationStatuses.Analyzing,
        _ => status,
    };

    private static bool IsUploadSubmitted(string status) => GetUploadClientStatus(status) is
        HostedSiteOptimizationStatuses.Queued or HostedSiteOptimizationStatuses.Analyzing
        or HostedSiteOptimizationStatuses.AwaitingDecision or HostedSiteOptimizationStatuses.Previewing
        or HostedSiteOptimizationStatuses.PreviewReady or HostedSiteOptimizationStatuses.Saving
        or HostedSiteOptimizationStatuses.Saved;

    private static string StageFor(string status) => status switch
    {
        HostedSiteOptimizationStatuses.Uploading => "正在分片上传",
        HostedSiteOptimizationStatuses.Queued => "文件已送达，等待安全检查",
        HostedSiteOptimizationStatuses.Analyzing => "正在检查文件结构与可安全精简内容",
        HostedSiteOptimizationStatuses.Previewing => "正在生成优化预览",
        HostedSiteOptimizationStatuses.Saving => "检查完成，正在保存原文件",
        HostedSiteOptimizationStatuses.AwaitingDecision => "发现可安全精简的内容，等待确认",
        HostedSiteOptimizationStatuses.PreviewReady => "优化预览已经生成",
        HostedSiteOptimizationStatuses.Saved => "文件已保存",
        HostedSiteOptimizationStatuses.Failed => "文件处理未完成",
        _ => "正在收尾",
    };

    private async Task<bool> TryDeleteAsync(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return true;
        try
        {
            await _storage.DeleteByKeyAsync(key, CancellationToken.None);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "清理网页托管优化临时对象失败: {Key}", key);
            return false;
        }
    }

    private sealed class OptimizedBuild
    {
        public HostedSiteOptimizationAnalysis Analysis { get; init; } = new();
        public Dictionary<string, byte[]> Files { get; init; } = new(StringComparer.Ordinal);
        public string EntryFile { get; init; } = string.Empty;
    }

    private sealed record ArchiveFile(ZipArchiveEntry Entry, string LogicalPath);

    private OptimizedBuild BuildOptimizedPackage(byte[] zipBytes)
    {
        using var input = new MemoryStream(zipBytes, writable: false);
        return BuildOptimizedPackage(input);
    }

    internal HostedSiteOptimizationAnalysis Analyze(Stream input) => BuildOptimizedPackage(input).Analysis;

    private OptimizedBuild BuildOptimizedPackage(Stream input, bool preserveOriginal = false)
    {
        input.Position = 0;
        var analysis = new HostedSiteOptimizationAnalysis { OriginalArchiveBytes = input.Length };
        try
        {
            using var archive = new ZipArchive(input, ZipArchiveMode.Read, leaveOpen: true);
            analysis.OriginalEntries = archive.Entries.Count;
            if (archive.Entries.Count > MaxArchiveEntries)
                return Blocked(analysis, $"ZIP 文件超过 {MaxArchiveEntries} 项，请先在本地导出运行包");

            var rawNames = archive.Entries.Select(x => NormalizePath(x.FullName)).ToList();
            if (rawNames.Any(IsUnsafePath))
                return Blocked(analysis, "ZIP 包含不安全路径，未进行优化");
            if (rawNames.GroupBy(x => x, StringComparer.Ordinal).Any(x => x.Count() > 1))
                return Blocked(analysis, "ZIP 包含重复路径，无法确定应保留哪个文件");
            if (rawNames.Where(x => !string.IsNullOrEmpty(x))
                .GroupBy(x => x, StringComparer.OrdinalIgnoreCase).Any(x => x.Select(y => y).Distinct(StringComparer.Ordinal).Count() > 1))
                return Blocked(analysis, "ZIP 包含仅大小写不同的路径，跨平台发布可能覆盖文件");

            var prefix = DetectRootPrefix(archive.Entries);
            var files = archive.Entries
                .Where(x => !string.IsNullOrEmpty(x.Name))
                .Select(x => new ArchiveFile(x, StripRoot(NormalizePath(x.FullName), prefix)))
                .ToList();
            analysis.OriginalFiles = files.Count;
            foreach (var file in files)
                if (HostedSiteUploadLimits.ValidateSingleFileSize(file.Entry.Length, file.LogicalPath) is { } error)
                    return Blocked(analysis, error);
            analysis.OriginalUncompressedBytes = files.Sum(x => x.Entry.Length);
            if (analysis.OriginalUncompressedBytes > MaxUncompressedBytes)
                return Blocked(analysis, "ZIP 解压后超过 5000 MB，未进行优化");
            if (analysis.OriginalUncompressedBytes > MaxOptimizationBytes || input.Length > MaxOptimizationBytes)
            {
                analysis.Warnings.Add("文件解压后超过 200 MB，本次跳过自动优化并按原文件保存");
                return new OptimizedBuild { Analysis = analysis };
            }
            if (files.Any(x => x.Entry.CompressedLength > 0
                               && x.Entry.Length > 1024 * 1024
                               && x.Entry.Length / Math.Max(1d, x.Entry.CompressedLength) > 1000d))
                return Blocked(analysis, "ZIP 中存在异常压缩比文件，未进行优化");

            // 手选首页与目录模式保留原包，避免精简步骤移除用户要浏览的文件。
            if (preserveOriginal)
                return new OptimizedBuild { Analysis = analysis };

            // 精简需要将资源全部保留在内存中。含大二进制文件的站点直接走逐项流式保存。
            if (files.Any(file => HostedSiteService.IsLargeBinary(file.LogicalPath, file.Entry.Length)))
            {
                analysis.Warnings.Add("压缩包包含大文件，本次按原文件分块保存");
                return new OptimizedBuild { Analysis = analysis };
            }

            var byPath = files.ToDictionary(x => x.LogicalPath, StringComparer.Ordinal);
            var entryFile = SelectEntry(byPath.Keys);
            if (entryFile == null)
                return new OptimizedBuild { Analysis = analysis };

            // Files that are guaranteed to be removed must not consume the runtime scan budget.
            // Large exported prototypes commonly carry a complete node_modules tree; counting it
            // here would skip the very optimization that is meant to remove it.
            var runtimeTextEntries = files
                .Where(x => !IsNodeModules(x.LogicalPath)
                            && !IsDevelopmentFile(x.LogicalPath)
                            && IsScannedRuntimeText(x.LogicalPath))
                .ToList();
            if (runtimeTextEntries.Any(x => x.Entry.Length > MaxScannedTextFileBytes)
                || runtimeTextEntries.Sum(x => x.Entry.Length) > MaxScannedTextBytes)
            {
                analysis.Warnings.Add("运行文本规模过大，本次跳过自动优化并按原文件保存");
                return new OptimizedBuild { Analysis = analysis };
            }
            var preservePotentialRuntimeFiles = HasUnresolvedDynamicRuntimeLoading(runtimeTextEntries);
            if (preservePotentialRuntimeFiles)
                analysis.Warnings.Add("检测到无法静态确认的运行时加载，本次保留所有潜在依赖");

            var output = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            foreach (var file in files)
            {
                if (IsNodeModules(file.LogicalPath))
                {
                    analysis.NodeModulesFiles++;
                    if (!preservePotentialRuntimeFiles) continue;
                }
                else if (IsDevelopmentFile(file.LogicalPath))
                {
                    analysis.DevelopmentFiles++;
                    if (!preservePotentialRuntimeFiles) continue;
                }
                output[file.LogicalPath] = ReadEntry(file.Entry);
            }

            if (!output.ContainsKey(entryFile))
                return Blocked(analysis, "入口文件被识别为开发产物，未进行自动优化");

            var replacements = new Dictionary<string, string>(StringComparer.Ordinal);
            var pendingStyles = new Queue<(string SourcePath, string OutputPath)>();
            foreach (Match match in ExternalPackageUrlRegex().Matches(Encoding.UTF8.GetString(output[entryFile])))
            {
                var url = match.Value;
                var packageName = match.Groups["package"].Value;
                var packagePath = match.Groups["path"].Value;
                var sourcePath = $"node_modules/{packageName}/{packagePath}";
                if (!byPath.ContainsKey(sourcePath)) continue;
                var outputPath = $"vendor/{packageName}/{packagePath}";
                AddVendorFile(sourcePath, outputPath, byPath, output, pendingStyles);
                replacements[url] = RelativeReference(entryFile, outputPath);
                analysis.LocalizedDependencies++;
                AddPackageLicense(packageName, byPath, output, pendingStyles);
            }

            while (pendingStyles.Count > 0)
            {
                var (sourcePath, outputPath) = pendingStyles.Dequeue();
                var css = Encoding.UTF8.GetString(output[outputPath]);
                foreach (var reference in CssReferences(css))
                {
                    var value = reference.Trim().Trim('"', '\'');
                    if (IsIgnoredReference(value) || IsExternalReference(value)) continue;
                    var nestedSource = ResolveReference(sourcePath, value);
                    if (nestedSource == null || !byPath.ContainsKey(nestedSource)) continue;
                    var packageRoot = GetPackageRoot(sourcePath, "node_modules/");
                    if (packageRoot == null || !nestedSource.StartsWith($"{packageRoot}/", StringComparison.Ordinal))
                        continue;
                    var packageRelative = nestedSource[(packageRoot.Length + 1)..];
                    var vendorRoot = GetPackageRoot(outputPath, "vendor/");
                    if (vendorRoot == null) continue;
                    var nestedOutput = $"{vendorRoot}/{packageRelative}";
                    AddVendorFile(nestedSource, nestedOutput, byPath, output, pendingStyles);
                }
            }

            if (replacements.Count > 0)
            {
                var html = Encoding.UTF8.GetString(output[entryFile]);
                foreach (var (from, to) in replacements) html = html.Replace(from, to, StringComparison.Ordinal);
                output[entryFile] = Encoding.UTF8.GetBytes(html);
            }

            RestoreReferencedRuntimeFiles(byPath, output);
            if (!preservePotentialRuntimeFiles && HasUnresolvedDynamicRuntimeLoading(output))
            {
                analysis.Warnings.Add("依赖脚本包含无法静态确认的运行时加载，本次保留所有潜在依赖");
                foreach (var file in files)
                {
                    if ((IsNodeModules(file.LogicalPath) || IsDevelopmentFile(file.LogicalPath))
                        && !output.ContainsKey(file.LogicalPath))
                        output[file.LogicalPath] = ReadEntry(file.Entry);
                }
            }
            // 缺一张图或一份样式，页面多半还能看；拦下整包反而让人什么都传不上去。
            // 这里只放弃自动精简，照原包保存，并把缺的文件交给作者判断。
            var missing = FindMissingRuntimeReferences(output, includeScriptTemplates: false);
            if (missing.Count > 0)
            {
                analysis.Warnings.Add(
                    $"页面引用了 {missing.Count} 个包里没有的文件：{string.Join("、", missing.Take(3))}{(missing.Count > 3 ? " 等" : string.Empty)}");
                return new OptimizedBuild { Analysis = analysis };
            }

            foreach (var path in output.Keys.ToList())
                output[path] = RewriteRootReferencesForArtifact(output[path], MimeFor(path), path);

            analysis.OptimizedFiles = output.Count;
            analysis.OptimizedUncompressedBytes = output.Values.Sum(x => (long)x.Length);
            analysis.RemovedFiles = Math.Max(0, analysis.OriginalFiles - output.Count);
            analysis.SavedUncompressedBytes = Math.Max(0, analysis.OriginalUncompressedBytes - analysis.OptimizedUncompressedBytes);

            if (analysis.OriginalEntries > 5000)
                analysis.Reasons.Add($"原包共有 {analysis.OriginalEntries} 项，超过常规网页托管建议值 5000");
            if (analysis.NodeModulesFiles > 0)
                analysis.Reasons.Add($"检测到 {analysis.NodeModulesFiles} 个 node_modules 文件");
            if (analysis.DevelopmentFiles > 0)
                analysis.Reasons.Add($"检测到 {analysis.DevelopmentFiles} 个测试、缓存、锁文件或源码映射");
            if (analysis.LocalizedDependencies > 0)
                analysis.Reasons.Add($"可将 {analysis.LocalizedDependencies} 个外部依赖固定为包内 vendor 文件");

            var stillExternal = ExternalUrlRegex().Matches(Encoding.UTF8.GetString(output[entryFile])).Count;
            if (stillExternal > 0)
                analysis.Warnings.Add($"入口仍包含 {stillExternal} 个外部地址，预览时请确认网络依赖可用");

            var meaningfulSaving = analysis.RemovedFiles >= 100
                                   && analysis.OptimizedFiles <= analysis.OriginalFiles * 0.8;
            analysis.Recommended = meaningfulSaving
                                   || (analysis.OriginalEntries > 5000 && analysis.OptimizedFiles <= 5000);
            return new OptimizedBuild { Analysis = analysis, Files = output, EntryFile = entryFile };
        }
        catch (InvalidDataException)
        {
            return Blocked(analysis, "ZIP 文件无效或已损坏，请重新导出后再试");
        }
        catch (DecoderFallbackException)
        {
            return Blocked(analysis, "入口文件不是有效文本，无法安全分析");
        }
        catch (UriFormatException)
        {
            return Blocked(analysis, "ZIP 中包含无效的资源地址，无法安全分析");
        }
    }

    private static OptimizedBuild Blocked(HostedSiteOptimizationAnalysis analysis, string error)
    {
        analysis.Blocked = true;
        analysis.Error = error;
        return new OptimizedBuild { Analysis = analysis };
    }

    private static void AddVendorFile(
        string sourcePath,
        string outputPath,
        IReadOnlyDictionary<string, ArchiveFile> byPath,
        IDictionary<string, byte[]> output,
        Queue<(string SourcePath, string OutputPath)> pendingStyles)
    {
        if (output.ContainsKey(outputPath) || !byPath.TryGetValue(sourcePath, out var source)) return;
        output[outputPath] = ReadEntry(source.Entry);
        if (outputPath.EndsWith(".css", StringComparison.OrdinalIgnoreCase))
            pendingStyles.Enqueue((sourcePath, outputPath));
    }

    private static void AddPackageLicense(
        string packageName,
        IReadOnlyDictionary<string, ArchiveFile> byPath,
        IDictionary<string, byte[]> output,
        Queue<(string SourcePath, string OutputPath)> pendingStyles)
    {
        foreach (var candidate in new[] { "LICENSE", "LICENSE.md", "LICENSE.txt", "license", "license.md" })
        {
            var source = $"node_modules/{packageName}/{candidate}";
            if (!byPath.ContainsKey(source)) continue;
            AddVendorFile(source, $"vendor/{packageName}/{candidate}", byPath, output, pendingStyles);
            return;
        }
    }

    /// <param name="includeScriptTemplates">
    /// 脚本字符串里也会写 &lt;img src=...&gt;，那是运行时才拼出来的地址，不能拿来判定文件缺失；
    /// 但补回被精简的依赖时宁可多认几个，所以由调用方决定要不要算进来。
    /// </param>
    private static List<string> FindMissingRuntimeReferences(
        IReadOnlyDictionary<string, byte[]> output, bool includeScriptTemplates)
    {
        var missing = new List<string>();
        foreach (var (owner, bytes) in output)
        {
            var extension = Path.GetExtension(owner).ToLowerInvariant();
            if (!TryDecodeUtf8(bytes, out var text)) continue;
            if (extension is ".html" or ".htm")
                text = VisibleHtmlText(text);
            var htmlBase = extension is ".html" or ".htm"
                ? HtmlBaseHrefRegex().Match(WithoutScriptBodies(text)).Groups["path"].Value
                : null;
            foreach (var value in RuntimeReferences(extension, text, includeScriptTemplates))
            {
                var normalizedValue = value.Trim().Trim('"', '\'');
                if (IsIgnoredReference(normalizedValue) || IsExternalReference(normalizedValue)) continue;
                if (extension is ".js" or ".mjs"
                    && !normalizedValue.StartsWith('.') && !normalizedValue.StartsWith('/'))
                    continue;
                var resolved = extension is ".html" or ".htm"
                    ? ResolveHtmlReference(owner, normalizedValue, htmlBase)
                    : ResolveReference(owner, normalizedValue);
                if (resolved != null && !output.ContainsKey(resolved)) missing.Add(resolved);
            }
        }
        return missing.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
    }

    private static IEnumerable<string> RuntimeReferences(string extension, string text, bool includeScriptTemplates)
    {
        if (extension is ".html" or ".htm")
        {
            text = VisibleHtmlText(text);
            var markup = includeScriptTemplates ? text : WithoutScriptBodies(text);
            foreach (Match tag in HtmlResourceTagRegex().Matches(markup))
            {
                foreach (Match attribute in HtmlResourceAttributeRegex().Matches(tag.Value))
                    yield return attribute.Groups["path"].Value;
                foreach (Match attribute in HtmlSrcSetAttributeRegex().Matches(tag.Value))
                foreach (var candidate in attribute.Groups["paths"].Value.Split(','))
                {
                    var value = candidate.Trim().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
                        .FirstOrDefault();
                    if (!string.IsNullOrWhiteSpace(value)) yield return value;
                }
            }
            foreach (Match attribute in HtmlStyleAttributeRegex().Matches(markup))
            foreach (var reference in CssReferences(attribute.Groups["body"].Value))
                yield return reference;
            foreach (Match block in InlineStyleRegex().Matches(markup))
            foreach (var reference in CssReferences(block.Groups["body"].Value))
                yield return reference;
            foreach (Match block in InlineScriptRegex().Matches(text))
            foreach (Match match in JavaScriptImportRegex().Matches(block.Groups["body"].Value))
            {
                var value = match.Groups["path"].Value;
                if (value.StartsWith('.') || value.StartsWith('/')) yield return value;
            }
            foreach (var reference in ImportMapReferences(text))
                yield return reference;
            yield break;
        }
        if (extension == ".css")
        {
            foreach (var reference in CssReferences(text))
                yield return reference;
            yield break;
        }
        if (extension is not (".js" or ".mjs")) yield break;
        foreach (Match match in JavaScriptImportRegex().Matches(text))
            yield return match.Groups["path"].Value;
    }

    private static IEnumerable<string> CssReferences(string text)
    {
        foreach (Match match in CssUrlReferenceRegex().Matches(text))
            yield return match.Groups["path"].Value;
        foreach (Match match in CssImportReferenceRegex().Matches(text))
            yield return match.Groups["path"].Value;
    }

    private static IReadOnlyList<string> ImportMapReferences(string html)
    {
        var references = new List<string>();
        foreach (Match block in ImportMapScriptRegex().Matches(html))
        {
            try
            {
                using var document = JsonDocument.Parse(block.Groups["body"].Value);
                if (document.RootElement.ValueKind != JsonValueKind.Object) continue;
                AddImportMapTargets(document.RootElement, "imports", references);
                if (!document.RootElement.TryGetProperty("scopes", out var scopes)
                    || scopes.ValueKind != JsonValueKind.Object)
                    continue;
                foreach (var scope in scopes.EnumerateObject())
                {
                    if (scope.Value.ValueKind != JsonValueKind.Object) continue;
                    foreach (var mapping in scope.Value.EnumerateObject())
                    {
                        if (mapping.Value.ValueKind == JsonValueKind.String)
                            references.Add(mapping.Value.GetString()!);
                    }
                }
            }
            catch (JsonException)
            {
                // 浏览器同样会忽略无效 import map；不把无效 JSON 当作运行依赖。
            }
        }
        return references;
    }

    private static void AddImportMapTargets(
        JsonElement root,
        string propertyName,
        ICollection<string> references)
    {
        if (!root.TryGetProperty(propertyName, out var imports)
            || imports.ValueKind != JsonValueKind.Object)
            return;
        foreach (var mapping in imports.EnumerateObject())
        {
            if (mapping.Value.ValueKind == JsonValueKind.String)
                references.Add(mapping.Value.GetString()!);
        }
    }

    private static void RestoreReferencedRuntimeFiles(
        IReadOnlyDictionary<string, ArchiveFile> byPath,
        Dictionary<string, byte[]> output)
    {
        while (true)
        {
            var restorable = FindMissingRuntimeReferences(output, includeScriptTemplates: true)
                .Where(byPath.ContainsKey)
                .ToList();
            if (restorable.Count == 0) return;
            foreach (var path in restorable)
                output[path] = ReadEntry(byPath[path].Entry);
        }
    }

    private static bool HasUnresolvedDynamicRuntimeLoading(IEnumerable<ArchiveFile> runtimeTextEntries)
    {
        foreach (var file in runtimeTextEntries)
        {
            if (HasUnresolvedDynamicRuntimeLoading(file.LogicalPath, ReadEntry(file.Entry))) return true;
        }
        return false;
    }

    private static bool HasUnresolvedDynamicRuntimeLoading(IReadOnlyDictionary<string, byte[]> runtimeFiles)
    {
        var entries = runtimeFiles
            .Where(x => IsScannedRuntimeText(x.Key))
            .ToList();
        if (entries.Any(x => x.Value.LongLength > MaxScannedTextFileBytes)
            || entries.Sum(x => x.Value.LongLength) > MaxScannedTextBytes)
            return true;
        return entries.Any(x => HasUnresolvedDynamicRuntimeLoading(x.Key, x.Value));
    }

    private static bool HasUnresolvedDynamicRuntimeLoading(string path, byte[] bytes)
    {
        var extension = Path.GetExtension(path).ToLowerInvariant();
        if (extension is not (".html" or ".htm" or ".css" or ".js" or ".mjs")) return false;
        if (!TryDecodeUtf8(bytes, out var text)) return true;
        if (extension == ".css") return false;
        if (extension is ".html" or ".htm")
            text = VisibleHtmlText(text);
        var scripts = extension is ".html" or ".htm"
            ? InlineScriptRegex().Matches(text).Select(x => x.Groups["body"].Value)
            : new[] { text };
        return scripts.Any(script => DynamicRuntimeLoaderRegex().Matches(script).Count
                                     > StaticDynamicRuntimeReferenceRegex().Matches(script).Count);
    }

    private static string VisibleHtmlText(string text)
        => HtmlCommentRegex().Replace(text, string.Empty);

    // 去掉脚本正文、保留开头标签：外链脚本的 src 仍要检查。
    private static string WithoutScriptBodies(string text)
        => InlineScriptRegex().Replace(text, match =>
        {
            var body = match.Groups["body"];
            var start = body.Index - match.Index;
            return string.Concat(match.Value.AsSpan(0, start), match.Value.AsSpan(start + body.Length));
        });

    private static bool TryDecodeUtf8(byte[] bytes, out string text)
    {
        try
        {
            text = StrictUtf8.GetString(bytes);
            return true;
        }
        catch (DecoderFallbackException)
        {
            text = string.Empty;
            return false;
        }
    }

    private static byte[] ReadEntry(ZipArchiveEntry entry)
    {
        using var source = entry.Open();
        using var output = new MemoryStream(entry.Length > int.MaxValue ? 0 : (int)entry.Length);
        source.CopyTo(output);
        if (output.Length > MaxUncompressedBytes)
            throw new InvalidDataException("entry too large");
        return output.ToArray();
    }

    private static string? DetectRootPrefix(IEnumerable<ZipArchiveEntry> entries)
    {
        string? prefix = null;
        foreach (var entry in entries.Where(x => !string.IsNullOrEmpty(x.Name)))
        {
            var name = NormalizePath(entry.FullName);
            var slash = name.IndexOf('/');
            if (slash < 0) return null;
            var current = name[..(slash + 1)];
            if (prefix == null) prefix = current;
            else if (!string.Equals(prefix, current, StringComparison.Ordinal)) return null;
        }
        return prefix;
    }

    private static string StripRoot(string path, string? prefix)
        => !string.IsNullOrEmpty(prefix) && path.StartsWith(prefix, StringComparison.Ordinal)
            ? path[prefix.Length..]
            : path;

    private static string? SelectEntry(IEnumerable<string> paths)
    {
        var list = paths.ToList();
        return list.FirstOrDefault(x => x.Equals("index.html", StringComparison.OrdinalIgnoreCase))
               ?? list.FirstOrDefault(x => x.Equals("index.htm", StringComparison.OrdinalIgnoreCase))
               ?? list.FirstOrDefault(
                   x => HostedSiteService.GetMimeType(Path.GetExtension(x)) == "text/html");
    }

    private static bool IsNodeModules(string path)
        => path.Split('/').Any(x => x.Equals("node_modules", StringComparison.OrdinalIgnoreCase));

    private static bool IsDevelopmentFile(string path)
    {
        var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return parts.Any(DevelopmentDirectoryNames.Contains)
               || DevelopmentFileNames.Contains(parts.LastOrDefault() ?? string.Empty)
               || path.EndsWith(".map", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsScannedRuntimeText(string path)
        => Path.GetExtension(path).ToLowerInvariant() is ".html" or ".htm" or ".css" or ".js" or ".mjs";

    private static bool IsUnsafePath(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Contains('\0') || path.StartsWith('/')) return true;
        if (path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && path[2] == '/') return true;
        return path.Split('/').Any(x => x == "..");
    }

    private static string NormalizePath(string path) => path.Replace('\\', '/');

    private static string? GetPackageRoot(string path, string marker)
    {
        if (!path.StartsWith(marker, StringComparison.Ordinal)) return null;
        var remainder = path[marker.Length..];
        var segments = remainder.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length == 0) return null;
        var packageSegments = segments[0].StartsWith('@') ? 2 : 1;
        if (segments.Length < packageSegments) return null;
        return marker + string.Join('/', segments.Take(packageSegments));
    }

    private static string? ResolveReference(string owner, string value)
    {
        var path = value.Split('?', '#')[0].Trim();
        if (string.IsNullOrWhiteSpace(path)) return null;
        path = Uri.UnescapeDataString(path).Replace('\\', '/');
        var parts = new List<string>();
        if (!path.StartsWith('/'))
            parts.AddRange(owner.Split('/').SkipLast(1));
        foreach (var part in path.TrimStart('/').Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == ".") continue;
            if (part == "..")
            {
                if (parts.Count == 0) return null;
                parts.RemoveAt(parts.Count - 1);
            }
            else parts.Add(part);
        }
        return string.Join('/', parts);
    }

    private static string? ResolveHtmlReference(string owner, string value, string? baseHref)
    {
        if (string.IsNullOrWhiteSpace(baseHref)) return ResolveReference(owner, value);
        if (IsExternalReference(baseHref)) return null;

        var basePath = baseHref.Split('?', '#')[0].Trim().Replace('\\', '/');
        if (string.IsNullOrWhiteSpace(basePath)) return ResolveReference(owner, value);
        var baseOwner = basePath.EndsWith("/", StringComparison.Ordinal)
            ? ResolveReference(owner, basePath + "__base__.html")
            : ResolveReference(owner, basePath);
        return string.IsNullOrWhiteSpace(baseOwner)
            ? ResolveReference(owner, value)
            : ResolveReference(baseOwner, value);
    }

    private static string RelativeReference(string owner, string target)
    {
        var ownerSegments = owner.Split('/').SkipLast(1).ToArray();
        var targetSegments = target.Split('/');
        var common = 0;
        while (common < ownerSegments.Length && common < targetSegments.Length
               && ownerSegments[common] == targetSegments[common]) common++;
        var segments = Enumerable.Repeat("..", ownerSegments.Length - common)
            .Concat(targetSegments.Skip(common));
        var relative = string.Join('/', segments);
        return relative.StartsWith('.') ? relative : $"./{relative}";
    }

    private static bool IsExternalReference(string value)
        => UriSchemeRegex().IsMatch(value)
           || value.StartsWith("//", StringComparison.Ordinal);

    private static bool IsIgnoredReference(string value)
        => string.IsNullOrWhiteSpace(value)
           || value.StartsWith('#')
           || value.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
           || value.StartsWith("javascript:", StringComparison.OrdinalIgnoreCase)
           || value.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase)
           || value.StartsWith("tel:", StringComparison.OrdinalIgnoreCase);

    private static string MimeFor(string path)
        => HostedSiteService.GetMimeType(Path.GetExtension(path));

    [GeneratedRegex("https?://(?:unpkg\\.com/|cdn\\.jsdelivr\\.net/npm/)(?<package>@?[^@/\\s\\\"']+(?:/[^@/\\s\\\"']+)?)(?:@[^/\\s\\\"']+)?/(?<path>[^?#\\s\\\"']+)", RegexOptions.IgnoreCase)]
    private static partial Regex ExternalPackageUrlRegex();

    [GeneratedRegex("https?://[^\\s\\\"'<>]+", RegexOptions.IgnoreCase)]
    private static partial Regex ExternalUrlRegex();

    [GeneratedRegex("^[A-Za-z][A-Za-z0-9+.-]*:", RegexOptions.CultureInvariant)]
    private static partial Regex UriSchemeRegex();

    [GeneratedRegex("<base\\b[^>]*?href\\s*=\\s*(?:\\\"(?<path>[^\\\"]*)\\\"|'(?<path>[^']*)'|(?<path>[^\\s\\\"'=<>`]+))", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex HtmlBaseHrefRegex();

    [GeneratedRegex("<(?:a|area|script|link|img|source|video|audio|iframe|object|use|image)\\b[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex HtmlResourceTagRegex();

    [GeneratedRegex("<[A-Za-z][^>]*>", RegexOptions.CultureInvariant | RegexOptions.Singleline)]
    private static partial Regex HtmlStartTagRegex();

    [GeneratedRegex("^<\\s*base\\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex HtmlBaseTagRegex();

    [GeneratedRegex("<!--[\\s\\S]*?-->", RegexOptions.CultureInvariant)]
    private static partial Regex HtmlCommentRegex();

    [GeneratedRegex("\\b(?:src|href|poster|data)\\s*=\\s*(?:\\\"(?<path>[^\\\"]*)\\\"|'(?<path>[^']*)'|(?<path>[^\\s\\\"'=<>`]+))", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlResourceAttributeRegex();

    [GeneratedRegex("\\bsrcset\\s*=\\s*(?:\\\"(?<paths>[^\\\"]*)\\\"|'(?<paths>[^']*)'|(?<paths>[^\\s\\\"'=<>`]+))", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlSrcSetAttributeRegex();

    [GeneratedRegex("\\bstyle\\s*=\\s*(?:\\\"(?<body>[^\\\"]*)\\\"|'(?<body>[^']*)'|(?<body>[^\\s\\\"'=<>`]+))", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex HtmlStyleAttributeRegex();

    [GeneratedRegex("url\\(\\s*(?:[\\\"'](?<path>[^\\\"']+)[\\\"']|(?<path>[^\\s)]+))\\s*\\)", RegexOptions.IgnoreCase)]
    private static partial Regex CssUrlReferenceRegex();

    [GeneratedRegex("@import\\s+[\\\"'](?<path>[^\\\"']+)[\\\"']", RegexOptions.IgnoreCase)]
    private static partial Regex CssImportReferenceRegex();

    [GeneratedRegex("(?:from\\s+|import\\s*(?:\\(\\s*)?|require\\s*\\(\\s*|fetch\\s*\\(\\s*|new\\s+(?:Shared)?Worker\\s*\\(\\s*|navigator\\.serviceWorker\\.register\\s*\\(\\s*|importScripts\\s*\\(\\s*)[\\\"'](?<path>[^\\\"']+)[\\\"']", RegexOptions.IgnoreCase)]
    private static partial Regex JavaScriptImportRegex();

    [GeneratedRegex("<script\\b[^>]*>(?<body>[\\s\\S]*?)</script\\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex InlineScriptRegex();

    [GeneratedRegex("<script\\b(?=[^>]*\\btype\\s*=\\s*(?:\\\"importmap\\\"|'importmap'|importmap(?:\\s|>)))[^>]*>(?<body>[\\s\\S]*?)</script\\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex ImportMapScriptRegex();

    [GeneratedRegex("<style\\b[^>]*>(?<body>[\\s\\S]*?)</style\\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex InlineStyleRegex();

    [GeneratedRegex("(?:import\\s*\\(|require\\s*\\(|fetch\\s*\\(|new\\s+(?:Shared)?Worker\\s*\\(|navigator\\.serviceWorker\\.register\\s*\\(|importScripts\\s*\\()", RegexOptions.IgnoreCase)]
    private static partial Regex DynamicRuntimeLoaderRegex();

    [GeneratedRegex("(?:import\\s*\\(\\s*|require\\s*\\(\\s*|fetch\\s*\\(\\s*|new\\s+(?:Shared)?Worker\\s*\\(\\s*|navigator\\.serviceWorker\\.register\\s*\\(\\s*|importScripts\\s*\\(\\s*)[\\\"'][^\\\"']+[\\\"']", RegexOptions.IgnoreCase)]
    private static partial Regex StaticDynamicRuntimeReferenceRegex();
}
