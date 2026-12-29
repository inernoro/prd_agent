using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Configuration;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Infrastructure.Services;

public class HostedSiteService : IHostedSiteService
{
    public async Task PrepareReviewHistoryAssetsAsync(string siteId, string userId, CancellationToken ct = default, bool relocateCurrent = false)
    {
        var site = await GetByIdAsync(siteId, userId, ct) ?? throw new KeyNotFoundException("站点不存在");
        if (!await CanEditSiteAsync(site, userId, ct)) throw new UnauthorizedAccessException("无权整理站点历史资源");
        var prefix = _storage.BuildSiteKey(siteId, "index.html")[..^"index.html".Length];
        bool VersionDirectory(string path) => path.StartsWith(".versions/", StringComparison.Ordinal)
            && path.Length > 42 && path[42] == '/'
            && Guid.TryParseExact(path.Substring(10, 32), "N", out _);
        string? LogicalPath(string key)
        {
            if (!key.StartsWith(prefix, StringComparison.Ordinal)) return null;
            var path = key[prefix.Length..];
            if (VersionDirectory(path))
            {
                var end = path.IndexOf('/', ".versions/".Length);
                return end < 0 ? null : path[(end + 1)..];
            }
            return path;
        }
        bool Predictable(string key) => key.StartsWith(prefix, StringComparison.Ordinal)
            && !VersionDirectory(key[prefix.Length..]);
        var versions = await _db.HostedSiteRevisions.Find(r => r.SiteId == siteId
            && r.Status == HostedSiteRevisionStatuses.Published)
            .Project<HostedSiteRevision>(Builders<HostedSiteRevision>.Projection.Exclude(r => r.Html).Exclude(r => r.VerifiedFiles)).ToListAsync(ct);
        var assetSizes = site.Files.ToLookup(f => f.CosKey, f => f.Size, StringComparer.Ordinal);
        foreach (var revision in versions)
        {
            var capturedEntry = revision.PublishedEntryCosKey;
            if (capturedEntry == null && revision.PublishedContentVersion == EffectiveContentVersion(site))
            {
                var liveEntry = site.Files.FirstOrDefault(f => string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase))?.CosKey;
                if (liveEntry != null && (revision.PublishedAssetKeys ?? []).Contains(liveEntry)) capturedEntry = liveEntry;
            }
            var keys = (revision.PublishedAssetKeys ?? []).Append(capturedEntry ?? "")
                .Where(k => !string.IsNullOrEmpty(k)).Distinct(StringComparer.Ordinal).ToList();
            var canonicalEntry = capturedEntry == _storage.BuildSiteKey(siteId, revision.PublishedEntryFile ?? "index.html");
            if (!canonicalEntry && !keys.Any(Predictable)) continue;
            var root = ".versions/" + Guid.NewGuid().ToString("N");
            string? ArchivePath(string key) => canonicalEntry && key.StartsWith(prefix, StringComparison.Ordinal)
                ? key[prefix.Length..] : LogicalPath(key);
            var mapping = keys.Where(k => ArchivePath(k) != null).ToDictionary(k => k,
                k => _storage.BuildSiteKey(siteId, root + "/" + ArchivePath(k)), StringComparer.Ordinal);
            var archiveKeys = mapping.Values.ToArray();
            await ReservePublishKeysAsync(siteId, EffectiveContentVersion(site), archiveKeys, DateTime.UtcNow);
            var retainedCopy = false;
            try
            {
                foreach (var (oldKey, newKey) in mapping)
                {
                    var size = assetSizes[oldKey].FirstOrDefault();
                    if (CopyInStorage(oldKey, size))
                    {
                        await _storage.CopyVideoToKeyAsync(oldKey, newKey, size, GetMimeType(Path.GetExtension(oldKey)), ct, SiteCacheControl);
                        continue;
                    }
                    var bytes = await _storage.TryDownloadBytesAsync(oldKey, ct)
                        ?? throw new InvalidOperationException("旧版资源读取失败，暂不能对外分享或覆盖网页");
                    var mimeType = GetMimeType(Path.GetExtension(LogicalPath(oldKey)!));
                    if (mimeType == "text/html") mimeType = "text/html; charset=utf-8";
                    await _storage.UploadToKeyAsync(newKey, bytes, mimeType, ct, SiteCacheControl);
                }
                var oldEntry = revision.PublishedEntryCosKey;
                var newEntry = capturedEntry != null && mapping.TryGetValue(capturedEntry, out var mappedEntry) ? mappedEntry : capturedEntry;
                var changed = await _db.HostedSiteRevisions.UpdateOneAsync(r => r.Id == revision.Id
                    && r.SiteId == siteId && r.PublishedEntryCosKey == oldEntry,
                    Builders<HostedSiteRevision>.Update.Set(r => r.PublishedAssetKeys, keys.Select(k => mapping.GetValueOrDefault(k, k)).ToList())
                        .Set(r => r.PublishedEntryCosKey, newEntry)
                        .Set(r => r.PublishedEntryFile, revision.PublishedEntryFile ?? (revision.PublishedContentVersion == EffectiveContentVersion(site) ? site.EntryFile : null)), cancellationToken: ct);
                retainedCopy = changed.ModifiedCount == 1;
            }
            finally
            {
                // The existing durable ledger handles failures and ambiguous writes; referenced copies are protected.
                await ReleasePublishKeysAsync(siteId, archiveKeys, keepPending: !retainedCopy);
            }
        }
        // Move an active legacy entry to the identical retained copy before permitting a replacement.
        // The business version and publication time stay unchanged; a failed cleanup leaves V1 readable.
        site = await GetByIdAsync(siteId, userId, ct) ?? throw new KeyNotFoundException("站点不存在");
        if (relocateCurrent && site.Files.Any(f => f.CosKey == _storage.BuildSiteKey(siteId, f.Path)))
        {
            var version = EffectiveContentVersion(site);
            var snapshot = await _db.HostedSiteRevisions.Find(r => r.SiteId == siteId
                && r.Status == HostedSiteRevisionStatuses.Published && r.PublishedContentVersion == version)
                .Project<HostedSiteRevision>(Builders<HostedSiteRevision>.Projection.Exclude(r => r.Html).Exclude(r => r.VerifiedFiles))
                .FirstOrDefaultAsync(ct);
            if (snapshot == null) throw new InvalidOperationException("当前版本尚未完成归档，原网页未覆盖");
            {
                var byPath = (snapshot.PublishedAssetKeys ?? []).Where(k => LogicalPath(k) != null)
                    .GroupBy(k => LogicalPath(k)!, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
                var retainedEntry = snapshot.PublishedEntryCosKey
                    ?? throw new InvalidOperationException("当前版本入口尚未归档，请稍后重试");
                var files = site.Files.Select(f => new HostedSiteFile { Path = f.Path, Size = f.Size, MimeType = f.MimeType, IsZipHomepageAsset = f.IsZipHomepageAsset,
                    CosKey = string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase)
                        ? retainedEntry : byPath.GetValueOrDefault(f.Path, f.CosKey) }).ToList();
                if (files.Any(f => f.CosKey == _storage.BuildSiteKey(siteId, f.Path)))
                    throw new InvalidOperationException("当前版本尚未完整归档，请稍后重试");
                var entryKey = files.Single(f => string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase)).CosKey;
                var moved = await _db.HostedSites.UpdateOneAsync(BuildExpectedContentVersionFilter(siteId, version)
                    & Builders<HostedSite>.Filter.Eq(s => s.Files, site.Files),
                    Builders<HostedSite>.Update.Set(s => s.Files, files).Set(s => s.SiteUrl,
                        AppendBridgeVersion(AppendVersion(_storage.BuildUrlForKey(entryKey), version), site.SlideNavCompatVersion)), cancellationToken: ct);
                if (moved.ModifiedCount != 1) throw new InvalidOperationException("站点在归档期间发生变化，请刷新后重试");
                site.Files = files;
            }
        }
        // Reconstruct aliases from the retained paths too, so a crash after a reference update is recoverable.
        var retained = await _db.HostedSiteRevisions.Find(r => r.SiteId == siteId)
            .Project(r => r.PublishedAssetKeys).ToListAsync(ct);
        var active = site.Files.Select(f => f.CosKey).ToHashSet(StringComparer.Ordinal);
        // Scalar Mongo projections return null for legacy documents without this field.
        var aliases = retained.SelectMany(keys => keys ?? []).Select(LogicalPath).Where(p => !string.IsNullOrEmpty(p))
            .Select(p => _storage.BuildSiteKey(siteId, p!)).Where(k => !active.Contains(k)).Distinct(StringComparer.Ordinal).ToList();
        if (aliases.Count == 0) return;
        await _db.HostedSites.UpdateOneAsync(s => s.Id == siteId,
            Builders<HostedSite>.Update.AddToSetEach(s => s.PendingAssetCleanupKeys, aliases)
                .Set(s => s.AssetCleanupNextAttemptAt, DateTime.UtcNow), cancellationToken: ct);
        await TryRunHostedSiteAssetCleanupAsync(siteId, DateTime.UtcNow, ignoreSchedule: true, ct);
        var pending = await _db.HostedSites.Find(s => s.Id == siteId)
            .Project(s => s.PendingAssetCleanupKeys).FirstOrDefaultAsync(ct) ?? [];
        foreach (var key in pending.Intersect(aliases, StringComparer.Ordinal))
        {
            // Content replacement uses fresh immutable keys. A saved share may still own the
            // legacy alias: keep its bytes and cleanup ledger, without blocking replacement.
            // New external exposure must still pass the strict alias-retirement gate.
            if (relocateCurrent && await _db.HostedSites.Find(
                    Builders<HostedSite>.Filter.ElemMatch(s => s.Files, file => file.CosKey == key)).AnyAsync(ct))
                continue;
            throw new InvalidOperationException("旧版公开地址尚未完成清理，请稍后重试分享");
        }
    }

    private readonly MongoDbContext _db;
    private readonly IAssetStorage _storage;
    private readonly IShortLinkService _shortLinks;
    private readonly ISharePasswordService _sharePwd;
    private readonly ITeamService _teams;
    private readonly ITeamActivityService _teamActivity;
    private readonly IUploadProgressService _uploadProgress;
    private readonly IAskOpeningQuestionGenerator _askOpeners;
    private readonly ILogger<HostedSiteService> _logger;
    private readonly IConfiguration _configuration;

    // ZIP 上传与解压共用总量边界，防止入口已接受而发布阶段拒绝。
    private const long MaxExtractedSize = HostedSiteUploadLimits.MaxPackageBytes;
    // 现代原型导出会生成大量切片、字体和静态资源；5000 会拒绝体积很小但条目较多的正常包。
    // 文件数仍保留硬上限以避免用海量空条目消耗解析与对象存储资源；解压总量另由
    // MaxExtractedSize 独立限制，不能用提高文件数上限绕过 zip bomb 防护。
    public const int MaxZipFileCount = 20000;
    // MongoDB 单文档硬上限是 16MB。HostedSite 除 Files 外还有标题、分享、提问配置等字段，
    // 因此把文件清单单独限制在 12MB，至少预留 4MB 给其余字段。必须在任何对象上传前检查，
    // 否则创建会留下孤儿对象，重传会先覆盖线上文件、再因 DB 更新失败而破坏旧站点。
    internal const int MaxZipManifestBsonSize = 12 * 1024 * 1024;

    // 网页托管对象的 Cache-Control。配合 SiteUrl 上的 ?v={UpdatedAt.Ticks} 版本指纹形成
    // 「内容指纹缓存」：内容不变 → URL 不变 → 命中浏览器/CDN 缓存（满足"没更新就用缓存"）；
    // 重新上传 → UpdatedAt 变化 → ?v 变化 → URL 变化 → 击穿缓存拿到新内容。
    // max-age=3600 是兜底——万一某些 CDN 配置忽略查询串，最长 1 小时后也会回源刷新。
    private const string SiteCacheControl = "public, max-age=3600";

    // 给入口 URL 追加版本指纹。version 取站点的 ContentVersion：只在创建 / 重新上传
    // （内容真正变化）时改变；改标题、改可见性等元数据操作不动它。因此"没更新"的站点
    // URL 恒定可缓存，符合用户要求"没更新还要缓存"。
    public static string AppendVersion(string url, DateTime version)
    {
        if (string.IsNullOrWhiteSpace(url)) return url;
        var sep = url.Contains('?') ? '&' : '?';
        return $"{url}{sep}v={version.Ticks}";
    }

    public static string AppendBridgeVersion(string url, int bridgeVersion)
    {
        if (bridgeVersion <= 0 || string.IsNullOrWhiteSpace(url)) return url;
        var hashIndex = url.IndexOf('#');
        var hash = hashIndex >= 0 ? url[hashIndex..] : string.Empty;
        var head = hashIndex >= 0 ? url[..hashIndex] : url;
        head = Regex.Replace(head, @"([?&])_map_bridge=[^&#]*&?", "$1").TrimEnd('?', '&');
        return head + (head.Contains('?') ? "&" : "?") + "_map_bridge=" + bridgeVersion + hash;
    }

    private static readonly HashSet<string> BlockedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".exe", ".dll", ".sh", ".bat", ".cmd", ".ps1", ".msi", ".com", ".scr", ".pif",
        ".vbs", ".vbe", ".wsf", ".wsh", ".jar", ".class", ".py", ".rb", ".php",
    };

    private static readonly Dictionary<string, string> MimeMap = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html",
        [".htm"] = "text/html",
        [".css"] = "text/css",
        [".js"] = "application/javascript",
        [".mjs"] = "application/javascript",
        [".json"] = "application/json",
        [".xml"] = "application/xml",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".webp"] = "image/webp",
        [".avif"] = "image/avif",
        [".bmp"] = "image/bmp",
        [".ico"] = "image/x-icon",
        [".woff"] = "font/woff",
        [".woff2"] = "font/woff2",
        [".ttf"] = "font/ttf",
        [".otf"] = "font/otf",
        [".eot"] = "application/vnd.ms-fontobject",
        [".mp4"] = "video/mp4",
        [".webm"] = "video/webm",
        [".mp3"] = "audio/mpeg",
        [".wav"] = "audio/wav",
        [".pdf"] = "application/pdf",
        [".txt"] = "text/plain",
        [".md"] = "text/markdown",
        [".map"] = "application/json",
    };

    public HostedSiteService(
        MongoDbContext db,
        IAssetStorage storage,
        IShortLinkService shortLinks,
        ISharePasswordService sharePwd,
        ITeamService teams,
        ITeamActivityService teamActivity,
        IUploadProgressService uploadProgress,
        IAskOpeningQuestionGenerator askOpeners,
        ILogger<HostedSiteService> logger, IConfiguration? configuration = null)
    {
        _db = db;
        _storage = storage;
        _shortLinks = shortLinks;
        _sharePwd = sharePwd;
        _teams = teams;
        _teamActivity = teamActivity;
        _uploadProgress = uploadProgress;
        _askOpeners = askOpeners;
        _logger = logger;
        _configuration = configuration ?? new ConfigurationBuilder().Build();
    }

    /// <summary>
    /// 站点访问过滤：自己拥有的，或分享到「我所在团队」的。
    /// myTeamIds 为空时退化为纯 owner 过滤（个人路径零回退）。
    /// </summary>
    private static FilterDefinition<HostedSite> OwnerOrMemberFilter(string userId, List<string> myTeamIds)
    {
        var fb = Builders<HostedSite>.Filter;
        var owner = fb.Eq(x => x.OwnerUserId, userId);
        if (myTeamIds.Count == 0) return owner;
        return fb.Or(owner, fb.AnyIn(x => x.SharedTeamIds, myTeamIds));
    }

    /// <summary>
    /// 解析用户对单个站点的网页托管有效角色（owner/editor/viewer），返回 null 表示完全不可访问
    /// （既非站点创建者，也不在任何「站点已共享到」的团队里）。这是「能看到哪些站点」隔离铁律
    /// 与「在站点上能做什么」角色门控的统一入口：role==null ⇔ 不可见；role!=null 时交 WebHostingPermission.Can。
    /// </summary>
    private async Task<string?> ResolveSiteRoleAsync(HostedSite site, string userId, CancellationToken ct)
    {
        if (site.OwnerUserId == userId) return WebHostingRoles.Owner;
        if (site.SharedTeamIds is not { Count: > 0 }) return null;
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);

        // 站点挂在受限分组下时，分组所属团队那一路的角色按授权规则裁剪/升格
        // （其他共享团队的角色不受影响），解析逻辑见 WebPageGroupAccess。
        WebPageGroup? group = null;
        List<string>? myLabels = null;
        if (!string.IsNullOrWhiteSpace(site.GroupId))
        {
            group = await _db.WebPageGroups.Find(g => g.Id == site.GroupId).FirstOrDefaultAsync(ct);
            if (WebPageGroupAccess.IsRestricted(group))
            {
                var member = await _db.TeamMembers
                    .Find(m => m.TeamId == group!.TeamId && m.UserId == userId)
                    .FirstOrDefaultAsync(ct);
                myLabels = member?.Labels ?? new List<string>();
            }
        }
        return WebPageGroupAccess.ResolveSiteRoleWithGroup(
            isSiteOwner: false, site.SharedTeamIds, roles, group, userId, myLabels);
    }

    /// <summary>
    /// 计算这些团队里「对我不可见」的受限分组 ID（用于列表过滤）。
    /// 注意：列表过滤是分组粒度的近似 —— 站点同时共享给多个团队时，单站点的精确判定
    /// 以 ResolveSiteRoleAsync 为准（见 doc/debt 记录的已知边界）。
    /// </summary>
    private async Task<List<string>> GetInvisibleGroupIdsAsync(string userId, List<string> teamIds, CancellationToken ct)
    {
        if (teamIds.Count == 0) return new List<string>();
        var restricted = await _db.WebPageGroups
            .Find(g => teamIds.Contains(g.TeamId) && g.Visibility == WebPageGroupVisibility.Restricted)
            .ToListAsync(ct);
        if (restricted.Count == 0) return new List<string>();

        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        var memberTeamIds = restricted.Select(g => g.TeamId).Distinct().ToList();
        var members = await _db.TeamMembers
            .Find(m => memberTeamIds.Contains(m.TeamId) && m.UserId == userId)
            .ToListAsync(ct);
        var labelsByTeam = members.ToDictionary(m => m.TeamId, m => (IReadOnlyCollection<string>)(m.Labels ?? new List<string>()));

        var invisible = new List<string>();
        foreach (var g in restricted)
        {
            roles.TryGetValue(g.TeamId, out var spaceRole);
            labelsByTeam.TryGetValue(g.TeamId, out var labels);
            if (WebPageGroupAccess.ResolveGroupRole(spaceRole, g, userId, labels) == null)
                invisible.Add(g.Id);
        }
        return invisible;
    }

    // ─────────────────────────────────────────────
    // 创建
    // ─────────────────────────────────────────────

    public async Task<HostedSite> CreateFromHtmlAsync(
        string userId, byte[] htmlBytes, string fileName,
        string? title, string? description, string? folder, List<string>? tags,
        CancellationToken ct)
    {
        var siteId = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var rewritten = InjectSlideNavCompat(RewriteAbsolutePathsInHtml(htmlBytes, "index.html"));
        var cosKey = _storage.BuildSiteKey(siteId, "index.html");
        await _storage.UploadToKeyAsync(cosKey, rewritten, "text/html; charset=utf-8", CancellationToken.None, SiteCacheControl);

        var site = new HostedSite
        {
            Id = siteId,
            Title = title?.Trim() ?? Path.GetFileNameWithoutExtension(fileName),
            Description = description?.Trim(),
            SourceType = "upload",
            CosPrefix = $"web-hosting/sites/{siteId}/",
            EntryFile = "index.html",
            SiteUrl = AppendVersion(_storage.BuildUrlForKey(cosKey), now),
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            Files = new List<HostedSiteFile>
            {
                new() { Path = "index.html", CosKey = cosKey, Size = rewritten.Length, MimeType = "text/html" }
            },
            TotalSize = rewritten.Length,
            Tags = tags ?? new(),
            Folder = folder?.Trim(),
            OwnerUserId = userId,
            SlideNavCompatVersion = SlideNavVersion, // 上传即注入当前版垫片
            IsSlideDeck = DetectSlideDeck(rewritten),
        };

        await _db.HostedSites.InsertOneAsync(site, cancellationToken: ct);
        _logger.LogInformation("用户 {UserId} 上传托管站点 {SiteId}: {Title}, 1 个文件, {TotalSize} bytes",
            userId, siteId, site.Title, site.TotalSize);

        return AttachDerivedFields(site)!;
    }

    public byte[] PrepareHtmlForHosting(byte[] htmlBytes, string entryFile = "index.html") =>
        RewritePublishedEntryHtml(htmlBytes, entryFile);

    public async Task<HostedSite> CreateFromHtmlIdempotentAsync(
        string userId,
        byte[] htmlBytes,
        string fileName,
        string? title,
        string? description,
        string? folder,
        List<string>? tags,
        string sourceType,
        string sourceRef,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(userId)
            || string.IsNullOrWhiteSpace(sourceType)
            || string.IsNullOrWhiteSpace(sourceRef))
            throw new InvalidOperationException("幂等站点来源信息不完整");

        var normalizedSourceType = sourceType.Trim();
        var normalizedSourceRef = sourceRef.Trim();
        var siteId = BuildIdempotentHtmlSiteId(userId, normalizedSourceRef);
        var existing = await _db.HostedSites.Find(site => site.Id == siteId).FirstOrDefaultAsync(ct);
        if (existing != null)
        {
            EnsureIdempotentHtmlSiteOwner(existing, userId, normalizedSourceType, normalizedSourceRef);
            return AttachDerivedFields(existing)!;
        }

        var now = DateTime.UtcNow;
        var rewritten = PrepareHtmlForHosting(htmlBytes, "index.html");
        var cosKey = _storage.BuildSiteKey(siteId, "index.html");
        await _storage.UploadToKeyAsync(
            cosKey,
            rewritten,
            "text/html; charset=utf-8",
            CancellationToken.None,
            SiteCacheControl);

        var site = new HostedSite
        {
            Id = siteId,
            Title = title?.Trim() ?? Path.GetFileNameWithoutExtension(fileName),
            Description = description?.Trim(),
            SourceType = normalizedSourceType,
            SourceRef = normalizedSourceRef,
            CosPrefix = $"web-hosting/sites/{siteId}/",
            EntryFile = "index.html",
            SiteUrl = AppendVersion(_storage.BuildUrlForKey(cosKey), now),
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            Files =
            [
                new HostedSiteFile
                {
                    Path = "index.html",
                    CosKey = cosKey,
                    Size = rewritten.Length,
                    MimeType = "text/html",
                },
            ],
            TotalSize = rewritten.Length,
            Tags = tags ?? new List<string>(),
            Folder = folder?.Trim(),
            OwnerUserId = userId,
            SlideNavCompatVersion = SlideNavVersion,
            IsSlideDeck = DetectSlideDeck(rewritten),
        };

        try
        {
            await _db.HostedSites.InsertOneAsync(site, cancellationToken: ct);
            return AttachDerivedFields(site)!;
        }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            existing = await _db.HostedSites.Find(item => item.Id == siteId)
                .FirstOrDefaultAsync(CancellationToken.None);
            if (existing == null) throw;
            EnsureIdempotentHtmlSiteOwner(existing, userId, normalizedSourceType, normalizedSourceRef);
            return AttachDerivedFields(existing)!;
        }
    }

    internal static string BuildIdempotentHtmlSiteId(string userId, string sourceRef)
    {
        var bytes = System.Text.Encoding.UTF8.GetBytes($"{userId.Trim()}\n{sourceRef.Trim()}");
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()[..32];
    }

    private static void EnsureIdempotentHtmlSiteOwner(
        HostedSite site,
        string userId,
        string sourceType,
        string sourceRef)
    {
        if (!string.Equals(site.OwnerUserId, userId, StringComparison.Ordinal)
            || !string.Equals(site.SourceType, sourceType, StringComparison.Ordinal)
            || !string.Equals(site.SourceRef, sourceRef, StringComparison.Ordinal))
            throw new InvalidOperationException("幂等站点标识已被其他来源占用");
    }

    public async Task<HostedSite> CreateFromZipAsync(
        string userId, byte[] zipBytes,
        string? title, string? description, string? folder, List<string>? tags,
        string? wrappedAssetType = null,
        CancellationToken ct = default,
        string? uploadId = null,
        string? sourceRef = null)
    {
        using var stream = new MemoryStream(zipBytes, writable: false);
        return await CreateFromZipAsync(userId, stream, title, description, folder, tags,
            wrappedAssetType, ct, uploadId, sourceRef);
    }

    public async Task<HostedSite> CreateFromZipAsync(
        string userId, Stream zipStream,
        string? title, string? description, string? folder, List<string>? tags,
        string? wrappedAssetType = null,
        CancellationToken ct = default,
        string? uploadId = null,
        string? sourceRef = null,
        string? entryFile = null,
        int? entryIndex = null)
    {
        var siteId = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var result = await ExtractAndUploadZip(siteId, zipStream, uploadId, requestedEntry: entryFile, requestedEntryIndex: entryIndex);
        if (result.Error != null)
            throw new InvalidOperationException(result.Error);

        var cosPrefix = $"web-hosting/sites/{siteId}/";
        var siteUrl = AppendVersion(_storage.BuildUrlForKey(_storage.BuildSiteKey(siteId, result.EntryFile)), now);

        var site = new HostedSite
        {
            Id = siteId,
            Title = title?.Trim() ?? "未命名站点",
            Description = description?.Trim(),
            SourceType = "upload",
            SourceRef = sourceRef?.Trim(),
            CosPrefix = cosPrefix,
            EntryFile = result.EntryFile,
            SiteUrl = siteUrl,
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            Files = result.Files,
            TotalSize = result.TotalSize,
            Tags = tags ?? new(),
            Folder = folder?.Trim(),
            OwnerUserId = userId,
            WrappedAssetType = string.IsNullOrWhiteSpace(wrappedAssetType) ? null : wrappedAssetType.Trim().ToLowerInvariant(),
            SlideNavCompatVersion = SlideNavVersion, // 上传即注入当前版垫片（ZIP 内 HTML 条目已注入）
            IsSlideDeck = result.IsSlideDeck,
        };

        await _db.HostedSites.InsertOneAsync(site, cancellationToken: ct);
        _logger.LogInformation("用户 {UserId} 上传托管站点 {SiteId}: {Title}, {FileCount} 个文件, {TotalSize} bytes",
            userId, siteId, site.Title, result.Files.Count, result.TotalSize);

        return AttachDerivedFields(site)!;
    }

    public async Task<HostedSite> CreateFromContentAsync(
        string userId, string htmlContent,
        string? title, string? description,
        string sourceType, string? sourceRef,
        List<string>? tags, string? folder,
        CancellationToken ct,
        int? maxStoredBytes = null)
    {
        var siteId = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        // API/工作流/工作空间发布的页面同样要注入当前版翻页垫片（与 CreateFromHtml/Reupload 一致），
        // 否则这类站点要等下次服务重启的 backfill 才有 shim。
        var htmlBytes = InjectSlideNavCompat(RewriteAbsolutePathsInHtml(
            System.Text.Encoding.UTF8.GetBytes(htmlContent), "index.html"));

        // 上限按**变换之后**的字节判。只校验调用方给的那份，等于对外承诺 4MB 却存进去 4MB 多：
        // 重写绝对路径会让内容变长，注入的翻页垫片本身近 10KB。差额不大，但承诺就是承诺。
        if (maxStoredBytes is > 0 && htmlBytes.Length > maxStoredBytes.Value)
            throw new InvalidOperationException(
                $"页面处理后为 {htmlBytes.Length} 字节，超过 {maxStoredBytes.Value} 字节上限。"
                + "服务端会重写绝对路径并注入翻页兼容脚本，落盘体积比你提交的略大，请再精简一些。");

        var cosKey = _storage.BuildSiteKey(siteId, "index.html");
        await _storage.UploadToKeyAsync(cosKey, htmlBytes, "text/html; charset=utf-8", CancellationToken.None, SiteCacheControl);

        var site = new HostedSite
        {
            Id = siteId,
            Title = title?.Trim() ?? "未命名站点",
            Description = description?.Trim(),
            SourceType = sourceType ?? "api",
            SourceRef = sourceRef?.Trim(),
            CosPrefix = $"web-hosting/sites/{siteId}/",
            EntryFile = "index.html",
            SiteUrl = AppendVersion(_storage.BuildUrlForKey(cosKey), now),
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            Files = new List<HostedSiteFile>
            {
                new() { Path = "index.html", CosKey = cosKey, Size = htmlBytes.Length, MimeType = "text/html" }
            },
            TotalSize = htmlBytes.Length,
            IsSlideDeck = DetectSlideDeck(htmlBytes),
            Tags = tags ?? new(),
            Folder = folder?.Trim(),
            OwnerUserId = userId,
            SlideNavCompatVersion = SlideNavVersion, // 创建即注入当前版垫片
        };

        // 站点 id 是随机的，所以这条 insert 不会和任何人撞。
        //
        // 这里曾经有一整套「确定性 id + 占坑 + 租约 + 接手补传」，为的是让带 clientRequestId 的
        // 并发重试收敛到同一个站点。它连续三轮 review 都在长新洞（先传后插会互相覆盖 → 先插后传
        // 多出一段行在对象不在的窗口 → 接手没有围栏 → 有了围栏还是挡不住慢上传覆盖已收尾的对象），
        // 根因是「发布」要跨对象存储与 Mongo 两套系统做原子动作，而对象存储这层没有条件写入原语
        //（IAssetStorage 只有 Save/Read/Delete/UploadToKey，没有 copy/move，也没有 If-None-Match）。
        // 所以整套撤掉：**先后**两次重试仍由控制器按 SourceRef 查一次挡住（这是真实重试的常态），
        // **叠在一起**的两次会各建一个站 —— 多一个站是浪费，不是坏数据，比上面那些形态都安全。
        // 真要收敛得先让发布变成单一存储的原子动作，那是新的语义类别，见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md 边界 12。
        await _db.HostedSites.InsertOneAsync(site, cancellationToken: ct);

        _logger.LogInformation("用户 {UserId} 通过 {SourceType} 创建托管站点 {SiteId}: {Title}",
            userId, site.SourceType, siteId, site.Title);

        return AttachDerivedFields(site)!;
    }

    private static readonly string[] RequiredVerifiedGeneratedSitePaths =
    [
        "index.html",
        "manifest.json",
    ];

    // 生成附带的四份报告不是发布授权或完整性凭据，普通编辑也不要求伪造它们。
    // Broker 已按清单逐个核验全部文件；这里继续校验每个文件及入口安全策略。

    // 只扩展资源文件的保存，不扩大入口 HTML 的执行权限；SVG/HTML/XML 仍不允许作为附加文档。
    private static readonly HashSet<string> VerifiedGeneratedResourceExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".css", ".js", ".mjs", ".json", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
        ".woff", ".woff2", ".ttf", ".otf",
    };

    public async Task<HostedSite> CreateFromVerifiedFilesAsync(
        string userId,
        IReadOnlyList<HostedSiteVerifiedFile> files,
        string? title,
        string? description,
        string sourceType,
        string sourceRef,
        List<string>? tags,
        string? folder,
        string leaseOwnerId,
        CancellationToken ct = default)
    {
        if (!string.Equals(sourceType, "design-agent", StringComparison.Ordinal)
            || string.IsNullOrWhiteSpace(sourceRef))
            throw new InvalidOperationException("已验证文件包只允许由设计任务创建新站点");

        var ordered = ValidateVerifiedGeneratedFiles(files);
        var indexFile = ordered.Single(file => file.Path == "index.html");

        // 站点身份绑定 Run，而对象仍按发布尝试隔离。这样完成建站但尚未回写 Produced
        // 时可以认领原站，旧尝试的晚到上传/补偿也不会触碰新尝试的对象。
        var publishingRun = await _db.DesignArtifactRuns.Find(run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == sourceRef && run.UserId == userId
                && run.Status == RunStatuses.Committing && run.LeaseOwnerId == leaseOwnerId
                && run.LeaseExpiresAt > DateTime.UtcNow && run.CleanupLeaseOwnerId == null))
            .FirstOrDefaultAsync(ct);
        if (publishingRun == null)
            throw new InvalidOperationException("设计产物发布租约或补偿账本已变化，不能认领站点");
        // 兼容升级前已写入的随机站点身份，补偿账本是该 Run 已保留的发布意图。
        var siteId = !string.IsNullOrWhiteSpace(publishingRun.CleanupArtifactSiteId)
            ? publishingRun.CleanupArtifactSiteId
            : BuildIdempotentHtmlSiteId(userId, $"design-agent-files:{sourceRef}");
        var existing = await _db.HostedSites.Find(site => site.Id == siteId).FirstOrDefaultAsync(ct);
        if (existing != null)
        {
            await ValidateGeneratedSiteReplayAsync(existing, userId, sourceRef, leaseOwnerId, ordered, ct);
            return AttachDerivedFields(existing)!;
        }

        var publishAttemptId = Guid.NewGuid().ToString("N");
        var objectKeysByPath = ordered.ToDictionary(
            file => file.Path,
            file => _storage.BuildSiteKey(siteId, $".generated/{publishAttemptId}/{file.Path}"),
            StringComparer.Ordinal);
        var objectKeys = ordered
            .Select(file => objectKeysByPath[file.Path])
            .ToList();
        var plannedAt = DateTime.UtcNow;
        var cleanupPlan = await _db.DesignArtifactRuns.UpdateOneAsync(
            run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == sourceRef
                   && run.UserId == userId
                   && run.Status == RunStatuses.Committing
                   && run.LeaseOwnerId == leaseOwnerId
                   && run.LeaseExpiresAt > plannedAt
                   && !run.CleanupPending
                   && run.CleanupLeaseOwnerId == null),
            Builders<DesignArtifactRun>.Update
                .Set(run => run.CleanupPending, true)
                .Set(run => run.CleanupArtifactSiteId, siteId)
                .Set(run => run.CleanupPublishAttemptId, publishAttemptId)
                .Set(run => run.CleanupAssetKeys, objectKeys)
                .Set(run => run.CleanupSiteRecordDeleted, false)
                .Set(run => run.CleanupAttemptedAt, plannedAt)
                .Set(run => run.CleanupLastError, null),
            cancellationToken: CancellationToken.None);
        if (cleanupPlan.MatchedCount != 1)
            throw new InvalidOperationException("设计产物补偿计划登记失败，请重试");

        var hostedFiles = new List<HostedSiteFile>(ordered.Length);
        for (var index = 0; index < ordered.Length; index++)
        {
            var file = ordered[index];
            var key = objectKeys[index];
            ct.ThrowIfCancellationRequested();
            await _storage.UploadToKeyAsync(
                key,
                file.Content,
                file.MimeType,
                ct,
                SiteCacheControl);
            if (!await HasCurrentPublishFenceAsync(
                    sourceRef,
                    userId,
                    leaseOwnerId,
                    publishAttemptId,
                    CancellationToken.None))
            {
                await PersistAndTryCleanupLateGeneratedAssetAsync(
                    publishAttemptId,
                    userId,
                    key,
                    CancellationToken.None);
                throw new InvalidOperationException("设计产物发布租约已失效，已停止晚到写入");
            }
            hostedFiles.Add(new HostedSiteFile
            {
                Path = file.Path,
                CosKey = key,
                Size = file.Content.LongLength,
                MimeType = file.MimeType,
            });
        }

        var now = DateTime.UtcNow;
        var site = new HostedSite
        {
            Id = siteId,
            Title = title?.Trim() ?? "未命名站点",
            Description = description?.Trim(),
            SourceType = sourceType,
            SourceRef = sourceRef.Trim(),
            CosPrefix = $"web-hosting/sites/{siteId}/",
            EntryFile = "index.html",
            SiteUrl = AppendVersion(_storage.BuildUrlForKey(objectKeysByPath["index.html"]), now),
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            Files = hostedFiles,
            TotalSize = hostedFiles.Sum(file => file.Size),
            IsSlideDeck = DetectSlideDeck(indexFile.Content),
            Tags = tags ?? new(),
            Folder = folder?.Trim(),
            OwnerUserId = userId,
            SlideNavCompatVersion = SlideNavVersion,
        };

        if (!await HasCurrentPublishFenceAsync(sourceRef, userId, leaseOwnerId,
                publishAttemptId, CancellationToken.None))
            throw new InvalidOperationException("设计产物发布租约已失效，已停止站点提交");
        await _db.HostedSites.InsertOneAsync(site, cancellationToken: CancellationToken.None);
        if (!await HasCurrentPublishFenceAsync(
                sourceRef,
                userId,
                leaseOwnerId,
                publishAttemptId,
                CancellationToken.None))
        {
            await CompensateGeneratedSiteCoreAsync(site.Id, sourceRef, userId, null,
                CancellationToken.None, leaseOwnerId, publishAttemptId);
            throw new InvalidOperationException("设计产物发布租约已失效，站点将由当前任务恢复处理");
        }
        _logger.LogInformation(
            "用户 {UserId} 通过 {SourceType} 创建多资产托管站点 {SiteId}: {Title}, {FileCount} 个文件, {TotalSize} bytes",
            userId,
            site.SourceType,
            siteId,
            site.Title,
            site.Files.Count,
            site.TotalSize);
        return AttachDerivedFields(site)!;
    }

    private async Task ValidateGeneratedSiteReplayAsync(
        HostedSite site,
        string userId,
        string runId,
        string leaseOwnerId,
        IReadOnlyList<HostedSiteVerifiedFile> files,
        CancellationToken ct)
    {
        EnsureIdempotentHtmlSiteOwner(site, userId, "design-agent", runId);
        if (site.EntryFile != "index.html" || site.Files.Count != files.Count)
            throw new InvalidOperationException("设计任务已有站点与待发布文件包不一致，不能认领");
        foreach (var file in files)
        {
            var stored = site.Files.SingleOrDefault(item => item.Path == file.Path);
            if (stored == null || stored.Size != file.Content.LongLength
                || !string.Equals(stored.MimeType, file.MimeType, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("设计任务已有站点与待发布文件包不一致，不能认领");
            var bytes = await _storage.TryDownloadBytesAsync(stored.CosKey, ct);
            if (bytes == null || !SHA256.HashData(bytes).AsSpan().SequenceEqual(SHA256.HashData(file.Content)))
                throw new InvalidOperationException("设计任务已有站点的对象内容不一致，不能认领");
        }

        // 校验完外部对象后再确认租约和补偿账本，禁止越权或与清理任务并发认领。
        var now = DateTime.UtcNow;
        var claim = await _db.DesignArtifactRuns.Find(run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == runId && run.UserId == userId
                && run.Status == RunStatuses.Committing
                && run.LeaseOwnerId == leaseOwnerId && run.LeaseExpiresAt > now
                && run.CleanupPending && run.CleanupArtifactSiteId == site.Id
                && run.CleanupLeaseOwnerId == null))
            .FirstOrDefaultAsync(ct);
        if (claim == null || !claim.CleanupAssetKeys.OrderBy(key => key, StringComparer.Ordinal)
                .SequenceEqual(site.Files.Select(file => file.CosKey).OrderBy(key => key, StringComparer.Ordinal), StringComparer.Ordinal))
            throw new InvalidOperationException("设计产物发布租约或补偿账本已变化，不能认领站点");
    }

    private Task<bool> HasCurrentPublishFenceAsync(
        string runId,
        string userId,
        string leaseOwnerId,
        string publishAttemptId,
        CancellationToken ct) =>
        _db.DesignArtifactRuns.Find(run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == runId
                && run.UserId == userId
                && run.Status == RunStatuses.Committing
                && run.LeaseOwnerId == leaseOwnerId
                && run.LeaseExpiresAt > DateTime.UtcNow
                && run.CleanupPending
                && run.CleanupLeaseOwnerId == null
                && run.CleanupPublishAttemptId == publishAttemptId))
            .AnyAsync(ct);

    private async Task PersistAndTryCleanupLateGeneratedAssetAsync(
        string publishAttemptId,
        string userId,
        string objectKey,
        CancellationToken ct)
    {
        var keyFingerprint = Convert.ToHexString(SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(objectKey))).ToLowerInvariant();
        var taskId = $"orphan-asset-{publishAttemptId}-{keyFingerprint[..16]}";
        var now = DateTime.UtcNow;
        await _db.HostedSiteDeletionTasks.UpdateOneAsync(
            task => task.Id == taskId,
            Builders<HostedSiteDeletionTask>.Update
                .SetOnInsert(task => task.Id, taskId)
                .SetOnInsert(task => task.SiteId, taskId)
                .SetOnInsert(task => task.SiteOwnerUserId, userId)
                .SetOnInsert(task => task.RequestedByUserId, userId)
                .SetOnInsert(task => task.SiteTitle, "设计产物晚到对象")
                .SetOnInsert(task => task.SharedTeamIds, new List<string>())
                .SetOnInsert(task => task.ObjectKeys, new List<string> { objectKey })
                .SetOnInsert(task => task.RequestedAt, now)
                .SetOnInsert(task => task.SiteRecordDeletedAt, now)
                .SetOnInsert(task => task.NextAttemptAt, now)
                .SetOnInsert(task => task.AttemptCount, 0),
            new UpdateOptions { IsUpsert = true },
            ct);

        var cleanup = await TryRunHostedSiteDeletionAsync(taskId, now, ignoreSchedule: true, ct);
        if (!cleanup.Completed)
        {
            _logger.LogWarning(
                "设计产物晚到对象已进入持久清理队列: taskId={TaskId} attempt={AttemptCount}",
                taskId,
                cleanup.AttemptCount);
        }
    }

    // ─────────────────────────────────────────────
    // 重新上传
    // ─────────────────────────────────────────────

    public async Task<HostedSite> ReuploadAsync(
        string siteId, string userId,
        byte[] fileBytes, string fileName,
        string? wrappedAssetType = null,
        CancellationToken ct = default,
        string? uploadId = null,
        string? reuploadRef = null)
    {
        using var stream = new MemoryStream(fileBytes, writable: false);
        return await ReuploadCoreAsync(siteId, userId, stream, fileBytes, fileName,
            wrappedAssetType, ct, uploadId, reuploadRef);
    }

    public Task<HostedSite> ReuploadAsync(
        string siteId, string userId, Stream zipStream, string fileName,
        string? wrappedAssetType = null, CancellationToken ct = default,
        string? uploadId = null, string? reuploadRef = null, string? zipEntryFile = null, int? zipEntryIndex = null,
        DateTime? expectedVersion = null)
    {
        if (!string.Equals(Path.GetExtension(fileName), ".zip", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("流式上传仅支持 ZIP 文件");
        return ReuploadCoreAsync(siteId, userId, zipStream, null, fileName,
            wrappedAssetType, ct, uploadId, reuploadRef, zipEntryFile, zipEntryIndex, expectedVersion);
    }

    private async Task<HostedSite> ReuploadCoreAsync(
        string siteId, string userId,
        Stream zipStream, byte[]? fileBytes, string fileName,
        string? wrappedAssetType = null,
        CancellationToken ct = default,
        string? uploadId = null,
        string? reuploadRef = null,
        string? zipEntryFile = null,
        int? zipEntryIndex = null,
        DateTime? expectedVersion = null)
    {
        // 角色门控：editor / owner / 站点创建者可重传内容；viewer 与非成员一律拒绝
        var site = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null)
            throw new KeyNotFoundException("站点不存在");
        var role = await ResolveSiteRoleAsync(site, userId, ct);
        if (!WebHostingPermission.Can(role, WebHostingAction.Edit, site.OwnerUserId == userId))
            throw new KeyNotFoundException("站点不存在"); // 不可见/无编辑权一并按不存在处理，不泄露存在性

        var acceptedVersion = EffectiveContentVersion(site);
        if (expectedVersion.HasValue && acceptedVersion != expectedVersion.Value)
            throw new InvalidOperationException("上传期间原站已更新，请确认当前版本后重新上传");
        // Open API and optimization also call this common path without opening the review UI.
        await HostedSiteRevisionService.CaptureReviewSnapshotAsync(_db, _storage,
            new HostedSiteRevisionService(_db, this, _storage), site, userId, ct);
        await PrepareReviewHistoryAssetsAsync(siteId, userId, ct, relocateCurrent: true);
        site = await GetByIdAsync(siteId, userId, ct) ?? throw new KeyNotFoundException("站点不存在");
        if (EffectiveContentVersion(site) != acceptedVersion)
            throw new InvalidOperationException("站点在归档期间发生变化，请刷新后重试");

        // 先在内存里完整校验（ZIP 元数据校验 / HTML 直接可用）。校验通过后写入不可变版本目录，
        // 最后用 ContentVersion CAS 原子切换站点指针；旧版本在切换后进入持久清理账本。
        var oldFiles = site.Files ?? new List<HostedSiteFile>();

        var ext = Path.GetExtension(fileName).ToLowerInvariant();
        List<HostedSiteFile> siteFiles;
        string entryFile;
        long totalSize;
        var replacedIsSlideDeck = false;
        var versionRoot = $".versions/{Guid.NewGuid():N}";
        var expectedContentVersion = EffectiveContentVersion(site);
        string[] newKeys;

        if (ext == ".zip")
        {
            newKeys = GetValidatedZipPaths(zipStream, siteId, zipEntryFile, zipEntryIndex)
                .Select(path => _storage.BuildSiteKey(siteId, $"{versionRoot}/{path}"))
                .ToArray();
        }
        else if (ext is ".html" or ".htm")
        {
            var cosKey = _storage.BuildSiteKey(siteId, $"{versionRoot}/index.html");
            newKeys = [cosKey];
        }
        else
        {
            throw new InvalidOperationException("仅支持 .html/.htm/.zip 文件");
        }

        var publishStartedAt = DateTime.UtcNow;
        await ReservePublishKeysAsync(siteId, expectedContentVersion, newKeys, publishStartedAt);
        try
        {
            if (ext == ".zip")
            {
                var result = await ExtractAndUploadZip(siteId, zipStream, uploadId, versionRoot, zipEntryFile, zipEntryIndex);
                if (result.Error != null)
                    throw new InvalidOperationException(result.Error);
                siteFiles = result.Files;
                entryFile = result.EntryFile;
                totalSize = result.TotalSize;
                replacedIsSlideDeck = result.IsSlideDeck;
            }
            else
            {
                var rewritten = InjectSlideNavCompat(RewriteAbsolutePathsInHtml(fileBytes!, "index.html"));
                replacedIsSlideDeck = DetectSlideDeck(rewritten);
                await _storage.UploadToKeyAsync(
                    newKeys[0], rewritten, "text/html; charset=utf-8", CancellationToken.None, SiteCacheControl);
                siteFiles =
                [
                    new HostedSiteFile
                    {
                        Path = "index.html",
                        CosKey = newKeys[0],
                        Size = rewritten.Length,
                        MimeType = "text/html",
                    },
                ];
                entryFile = "index.html";
                totalSize = rewritten.Length;
            }
        }
        catch
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw;
        }

        // SiteUrl 指向新入口的真实不可变 key，并附 ContentVersion 版本指纹。
        var now = DateTime.UtcNow;
        var nextEntry = siteFiles.Single(file =>
            string.Equals(file.Path, entryFile, StringComparison.OrdinalIgnoreCase));
        var siteUrl = AppendVersion(_storage.BuildUrlForKey(nextEntry.CosKey), now);

        // wrappedAssetType 必须显式覆盖（包括清空）：
        // - 用户把 PDF 重传到原 HTML 站，应写入 "pdf" 让分享/缩略走 PDF 路径
        // - 用户把 HTML 重传覆盖原 PDF 包装站，应清空 marker，避免前端继续渲染 PDF 占位
        var normalizedType = string.IsNullOrWhiteSpace(wrappedAssetType)
            ? null : wrappedAssetType.Trim().ToLowerInvariant();
        var normalizedReuploadRef = string.IsNullOrWhiteSpace(reuploadRef)
            ? null : reuploadRef.Trim();

        var obsoleteKeys = ComputeObsoleteAssetKeys(oldFiles, siteFiles);
        var update = Builders<HostedSite>.Update
            .Set(x => x.EntryFile, entryFile)
            .Set(x => x.SiteUrl, siteUrl)
            .Set(x => x.Files, siteFiles)
            .Set(x => x.TotalSize, totalSize)
            .Set(x => x.WrappedAssetType, normalizedType)
            .Set(x => x.LastReuploadRef, normalizedReuploadRef)
            .Set(x => x.UpdatedAt, now)
            .Set(x => x.ContentVersion, now)
            .Set(x => x.PublishedRevisionId, null)
            .Set(x => x.SlideNavCompatVersion, SlideNavVersion) // 重传内容已注入当前版垫片
            // 换了内容就要重判形态：HTML 站换成 deck 要变、deck 换成普通页也要变回去
            .Set(x => x.IsSlideDeck, replacedIsSlideDeck)
            .AddToSetEach(x => x.PendingAssetCleanupKeys, obsoleteKeys)
            .Set(x => x.AssetCleanupNextAttemptAt, now);

        // 重传成不支持提问的形态（如 HTML 站换成视频）时，**不要**去改 AskEnabled。
        //
        // 能力已经被 AskAccessPolicy.IsAskOn 压住了——它先看 UnsupportedReason，
        // 不支持就一律 false，与开关无关。所以这里再写一次是多余的，而且有害：
        // AskEnabled 现在是三态，false 的含义是「owner 明确拒绝」。把系统强制的停用
        // 写成 false，就等于替 owner 做了一个他没做过的决定——之后重传回 HTML，
        // 形态恢复支持了，这个 false 却留在库里，提问永久关闭，而他从没关过。
        // 「系统当前不支持」和「主人不想开」是两件事，不能共用一个格子。

        var replaced = await _db.HostedSites.UpdateOneAsync(
            BuildExpectedContentVersionFilter(siteId, expectedContentVersion)
            & Builders<HostedSite>.Filter.All(x => x.AssetPublishInProgressKeys, newKeys),
            update,
            cancellationToken: ct);
        if (replaced.ModifiedCount != 1)
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw new InvalidOperationException("站点在重传期间已经发生变化，请刷新后重试");
        }
        await ReleasePublishKeysAsync(siteId, newKeys, keepPending: false);

        try { await TryRunHostedSiteAssetCleanupAsync(siteId, now, ignoreSchedule: true); }
        catch (Exception ex) { _logger.LogWarning(ex, "重传已切换到不可变对象，旧文件将由持久清理器重试: siteId={SiteId}", siteId); }

        var reloaded = (await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct))!;
        var askOwnerPreferences = await _db.UserPreferences
            .Find(p => p.UserId == reloaded.OwnerUserId)
            .FirstOrDefaultAsync(ct);

        // 正文换了，旧那批开场问题就是对着旧内容写的。ContentVersion 变了 →
        // NeedsGeneration 自然成立 → 重算一批。owner 手写过的（source=manual）不动。
        // 站点没单独表态时必须带上 owner 默认；否则个人全局开启的站点会被前置判据误判为关闭。
        _askOpeners.QueueEnsure(reloaded, askOwnerPreferences?.WebPageAskEnabled);

        return AttachDerivedFields(reloaded)!;
    }

    private const int MaxEditableEntryBytes = 2 * 1024 * 1024;

    public Task<HostedSiteEditableEntry> GetEditableEntryHtmlAsync(
        string siteId,
        string userId,
        CancellationToken ct = default) =>
        GetEntryHtmlAsync(siteId, userId, allowMarkdownWrapper: true, ct);

    public Task<HostedSiteEditableEntry> GetRevisionEntryHtmlAsync(
        string siteId,
        string userId,
        CancellationToken ct = default) =>
        GetEntryHtmlAsync(siteId, userId, allowMarkdownWrapper: true, ct);

    internal static bool IsRevisionReadableWrapper(string? wrappedAssetType) =>
        string.IsNullOrWhiteSpace(wrappedAssetType)
        || string.Equals(wrappedAssetType, "markdown", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 这个用户能不能编辑这个站点。与「谁建了那条分享链接」是两件事：后端明确允许团队
    /// 编辑者创建分享，所以拿 createdBy 当编辑权判据会把真正的站点主人挡在外面、又把
    /// 只建过链接的人放进来。
    ///
    /// 抽成公开的唯一判定源，是因为分享页要据此决定显不显示「站点编辑坞」，而那个结论
    /// 只有服务端算得出来。前端不许再用任何代理量自己推一遍——那正是判据分裂的起点，
    /// 同一个 DTO 的注释里已经为「提问入口」写过一次同样的话。
    /// </summary>
    public async Task<bool> CanEditSiteAsync(HostedSite site, string userId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(userId)) return false;
        var role = await ResolveSiteRoleAsync(site, userId, ct);
        return WebHostingPermission.Can(role, WebHostingAction.Edit, site.OwnerUserId == userId);
    }

    private async Task<HostedSiteEditableEntry> GetEntryHtmlAsync(
        string siteId,
        string userId,
        bool allowMarkdownWrapper,
        CancellationToken ct)
    {
        var site = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null)
            throw new KeyNotFoundException("站点不存在");

        if (!await CanEditSiteAsync(site, userId, ct))
            throw new KeyNotFoundException("站点不存在");

        if (!string.IsNullOrWhiteSpace(site.WrappedAssetType)
            && (!allowMarkdownWrapper || !IsRevisionReadableWrapper(site.WrappedAssetType)))
            throw new InvalidOperationException("PDF、视频包装站暂不支持直接微调，请先转换为普通 HTML 站点");

        var extension = Path.GetExtension(site.EntryFile).ToLowerInvariant();
        if (extension is not ".html" and not ".htm")
            throw new InvalidOperationException("该站点的入口不是 HTML，暂不支持直接微调");

        var entry = (site.Files ?? new List<HostedSiteFile>())
            .FirstOrDefault(x => string.Equals(x.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
        if (entry == null || string.IsNullOrWhiteSpace(entry.CosKey))
            throw new InvalidOperationException("站点入口文件缺失，请重新上传后再试");
        if (entry.Size > MaxEditableEntryBytes)
            throw new InvalidOperationException("站点入口 HTML 超过 2MB，暂不支持直接微调");

        var bytes = await _storage.TryDownloadBytesAsync(entry.CosKey, ct);
        if (bytes == null)
            throw new InvalidOperationException("站点入口文件读取失败，请稍后重试");
        if (bytes.Length > MaxEditableEntryBytes)
            throw new InvalidOperationException("站点入口 HTML 超过 2MB，暂不支持直接微调");

        var html = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF
            ? System.Text.Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3)
            : System.Text.Encoding.UTF8.GetString(bytes);
        if (string.IsNullOrWhiteSpace(html))
            throw new InvalidOperationException("站点入口 HTML 为空，请重新上传后再试");

        return new HostedSiteEditableEntry(site, html, EffectiveContentVersion(site));
    }

    public async Task<HostedSite> ReplaceEntryHtmlAsync(
        string siteId,
        string userId,
        string html,
        DateTime? expectedContentVersion = null,
        string? publishedRevisionId = null,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(html))
            throw new InvalidOperationException("待发布的 HTML 为空");

        var current = await GetEditableEntryHtmlAsync(siteId, userId, ct);
        if (expectedContentVersion.HasValue && current.ContentVersion != expectedContentVersion.Value)
            throw new InvalidOperationException("站点在草稿生成后已经发布过其他内容，请基于最新版本重新修改");

        var acceptedVersion = current.ContentVersion;
        await PrepareReviewHistoryAssetsAsync(siteId, userId, ct, relocateCurrent: true);
        current = await GetEditableEntryHtmlAsync(siteId, userId, ct);
        if (current.ContentVersion != acceptedVersion)
            throw new InvalidOperationException("站点在归档期间已经发布过其他内容，请刷新后重试");
        var site = current.Site;
        var bytes = System.Text.Encoding.UTF8.GetBytes(html);
        if (bytes.Length > MaxEditableEntryBytes)
            throw new InvalidOperationException("待发布的入口 HTML 超过 2MB");

        var entry = site.Files.First(x => string.Equals(x.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
        var rewritten = RewritePublishedEntryHtml(bytes, site.EntryFile);
        var isSlideDeck = DetectSlideDeck(rewritten);
        // Each publication gets its own directory; a current URL must not reveal the old archive directory.
        var now = DateTime.UtcNow;
        var root = ".versions/" + Guid.NewGuid().ToString("N");
        var removeGeneratedSidecars = HostedSiteContentShapeRules.IsSelfContainedHtml(site) && site.Files.Count > 1;
        var sources = removeGeneratedSidecars ? new List<HostedSiteFile> { entry } : site.Files;
        var updatedFiles = sources.Select(file => new HostedSiteFile { Path = file.Path,
            CosKey = _storage.BuildSiteKey(siteId, root + "/" + file.Path), Size = file.Size, MimeType = file.MimeType,
            IsZipHomepageAsset = file.IsZipHomepageAsset }).ToList();
        var nextEntry = updatedFiles.Single(file => string.Equals(file.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
        var nextEntryKey = nextEntry.CosKey;
        var newKeys = updatedFiles.Select(file => file.CosKey).ToArray();
        await ReservePublishKeysAsync(siteId, current.ContentVersion, newKeys, now);
        try
        {
            foreach (var file in updatedFiles)
            {
                var isEntry = ReferenceEquals(file, nextEntry);
                if (!isEntry && CopyInStorage(file.Path, file.Size))
                {
                    var origin = sources.Single(source => source.Path == file.Path);
                    file.Size = await _storage.CopyVideoToKeyAsync(origin.CosKey, file.CosKey, origin.Size,
                        GetMimeType(Path.GetExtension(file.Path)), ct, SiteCacheControl);
                    continue;
                }
                var content = isEntry ? rewritten : await _storage.TryDownloadBytesAsync(
                    sources.Single(source => source.Path == file.Path).CosKey, ct)
                    ?? throw new InvalidOperationException("网页资源读取失败，原版本未覆盖");
                file.Size = content.LongLength;
                if (isEntry) file.MimeType = "text/html; charset=utf-8";
                await _storage.UploadToKeyAsync(file.CosKey, content, file.MimeType, CancellationToken.None, SiteCacheControl);
            }
        }
        catch
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw;
        }
        var obsoleteKeys = ComputeObsoleteAssetKeys(site.Files, updatedFiles);
        var totalSize = updatedFiles.Sum(file => file.Size);
        var siteUrl = AppendVersion(_storage.BuildUrlForKey(nextEntryKey), now);

        var filter = Builders<HostedSite>.Filter.Eq(x => x.Id, siteId);
        {
            filter &= Builders<HostedSite>.Filter.Or(
                Builders<HostedSite>.Filter.Eq(x => x.ContentVersion, current.ContentVersion),
                Builders<HostedSite>.Filter.And(
                    Builders<HostedSite>.Filter.Eq(x => x.ContentVersion, default(DateTime)),
                    Builders<HostedSite>.Filter.Eq(x => x.CreatedAt, current.ContentVersion)));
        }

        var updates = new List<UpdateDefinition<HostedSite>>
        {
            Builders<HostedSite>.Update
            .Set(x => x.Files, updatedFiles)
            .Set(x => x.TotalSize, totalSize)
            .Set(x => x.SiteUrl, siteUrl)
            .Set(x => x.IsSlideDeck, isSlideDeck)
            .Set(x => x.SlideNavCompatVersion, SlideNavVersion)
            .Set(x => x.ContentVersion, now)
            .Set(x => x.PublishedRevisionId, publishedRevisionId)
            .Set(x => x.UpdatedAt, now),
        };
        if (obsoleteKeys.Count > 0)
        {
            updates.Add(Builders<HostedSite>.Update.AddToSetEach(x => x.PendingAssetCleanupKeys, obsoleteKeys));
            updates.Add(Builders<HostedSite>.Update.Set(x => x.AssetCleanupNextAttemptAt, now));
            updates.Add(Builders<HostedSite>.Update.Set(x => x.AssetCleanupLastErrorCode, null));
        }
        var update = Builders<HostedSite>.Update.Combine(updates);
        var result = await _db.HostedSites.UpdateOneAsync(filter, update, cancellationToken: CancellationToken.None);
        if (result.ModifiedCount == 0)
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw new InvalidOperationException("站点在发布时已经发生变化，请刷新后重试");
        }
        await ReleasePublishKeysAsync(siteId, newKeys, keepPending: false);

        if (obsoleteKeys.Count > 0)
        {
            try
            {
                await TryRunHostedSiteAssetCleanupAsync(siteId, now, ignoreSchedule: true);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "网页发布已切换到新入口，旧入口与随之作废的 sidecar 将由持久清理器重试: siteId={SiteId}", siteId);
            }
        }

        var reloaded = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new KeyNotFoundException("站点不存在");
        _askOpeners.QueueEnsure(reloaded);
        return AttachDerivedFields(reloaded)!;
    }

    public async Task<HostedSite> ReplaceWithVerifiedFilesAsync(
        string siteId,
        string userId,
        IReadOnlyList<HostedSiteVerifiedFile> files,
        DateTime expectedContentVersion,
        string publishedRevisionId,
        CancellationToken ct = default)
    {
        var current = await GetEditableEntryHtmlAsync(siteId, userId, ct);
        if (current.ContentVersion != expectedContentVersion)
            throw new InvalidOperationException("站点在草稿生成后已经发布过其他内容，请基于最新版本重新修改");
        var ordered = ValidateVerifiedGeneratedFiles(files);
        await PrepareReviewHistoryAssetsAsync(siteId, userId, ct, relocateCurrent: true);
        current = await GetEditableEntryHtmlAsync(siteId, userId, ct);
        if (current.ContentVersion != expectedContentVersion)
            throw new InvalidOperationException("站点在归档期间已经发布过其他内容，请刷新后重试");
        var indexFile = ordered.Single(file => file.Path == "index.html");
        if (!string.IsNullOrWhiteSpace(current.Site.PublishedRevisionId))
        {
            // 只追加服务器当前指针/版本确认的整包历史引用，不从调用方接收对象键。
            await _db.HostedSiteRevisions.UpdateOneAsync(
                revision => revision.Id == current.Site.PublishedRevisionId && revision.SiteId == siteId
                    && revision.Status == HostedSiteRevisionStatuses.Published
                    && revision.PublishedContentVersion == expectedContentVersion && revision.VerifiedFiles.Count > 0,
                Builders<HostedSiteRevision>.Update.AddToSetEach(revision => revision.PublishedAssetKeys,
                    current.Site.Files.Select(file => file.CosKey).Where(key => !string.IsNullOrWhiteSpace(key)).Distinct()),
                cancellationToken: CancellationToken.None);
        }
        var now = DateTime.UtcNow;
        var versionRoot = $".versions/{Guid.NewGuid():N}";
        var keysByPath = ordered.ToDictionary(
            file => file.Path,
            file => _storage.BuildSiteKey(siteId, $"{versionRoot}/{file.Path}"),
            StringComparer.Ordinal);
        var newKeys = keysByPath.Values.ToArray();
        await ReservePublishKeysAsync(siteId, expectedContentVersion, newKeys, now);
        try
        {
            foreach (var file in ordered)
            {
                await _storage.UploadToKeyAsync(
                    keysByPath[file.Path], file.Content, file.MimeType,
                    CancellationToken.None, SiteCacheControl);
            }
        }
        catch
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw;
        }

        var hostedFiles = ordered.Select(file => new HostedSiteFile
        {
            Path = file.Path,
            CosKey = keysByPath[file.Path],
            Size = file.Content.LongLength,
            MimeType = file.MimeType,
        }).ToList();
        var obsoleteKeys = ComputeObsoleteAssetKeys(current.Site.Files, hostedFiles);
        var filter = BuildExpectedContentVersionFilter(siteId, expectedContentVersion)
                     & Builders<HostedSite>.Filter.All(x => x.AssetPublishInProgressKeys, newKeys);
        var updates = new List<UpdateDefinition<HostedSite>>
        {
            Builders<HostedSite>.Update
                .Set(x => x.Files, hostedFiles)
                .Set(x => x.EntryFile, "index.html")
                .Set(x => x.TotalSize, hostedFiles.Sum(file => file.Size))
                .Set(x => x.SiteUrl, AppendVersion(_storage.BuildUrlForKey(keysByPath["index.html"]), now))
                .Set(x => x.IsSlideDeck, DetectSlideDeck(indexFile.Content))
                .Set(x => x.ContentVersion, now)
                .Set(x => x.PublishedRevisionId, publishedRevisionId)
                .Set(x => x.UpdatedAt, now)
        };
        if (obsoleteKeys.Count > 0)
        {
            updates.Add(Builders<HostedSite>.Update.AddToSetEach(x => x.PendingAssetCleanupKeys, obsoleteKeys));
            updates.Add(Builders<HostedSite>.Update.Set(x => x.AssetCleanupNextAttemptAt, now));
        }
        var switched = await _db.HostedSites.UpdateOneAsync(
            filter,
            Builders<HostedSite>.Update.Combine(updates),
            cancellationToken: CancellationToken.None);
        if (switched.ModifiedCount != 1)
        {
            await ReleasePublishKeysAsync(siteId, newKeys, keepPending: true);
            throw new InvalidOperationException("站点在发布时已经发生变化，请刷新后重试");
        }
        await ReleasePublishKeysAsync(siteId, newKeys, keepPending: false);
        try
        {
            await TryRunHostedSiteAssetCleanupAsync(siteId, now, ignoreSchedule: true);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "网页完整产物已发布，旧资产将由持久清理器重试: siteId={SiteId}", siteId);
        }
        var reloaded = await _db.HostedSites.Find(x => x.Id == siteId).FirstAsync(CancellationToken.None);
        _askOpeners.QueueEnsure(reloaded);
        return AttachDerivedFields(reloaded)!;
    }

    private static bool IsPackageAnnotationCandidate(HostedSite site) =>
        site.SourceType == "design-agent" && HostedSiteContentShapeRules.Resolve(site) == HostedSiteContentShapes.MultiFile;

    public async Task<string?> GetAnnotationReaderAsync(HostedSite site, CancellationToken ct = default)
    {
        // Keep normal ZIPs and declarative-only generated pages on their existing reading path.
        if (!IsPackageAnnotationCandidate(site)) return null;
        var entry = site.Files.SingleOrDefault(file => file.Path == site.EntryFile);
        var rootEntry = _storage.BuildSiteKey(site.Id, "index.html");
        var siteRoot = rootEntry[..(rootEntry.LastIndexOf('/') + 1)];
        if (entry == null || entry.Size is <= 0 or > MaxEditableEntryBytes
            || !entry.CosKey.StartsWith(siteRoot, StringComparison.Ordinal)
            || !Uri.TryCreate(site.SiteUrl, UriKind.Absolute, out var original) || original.Scheme != Uri.UriSchemeHttps)
            return null;

        // A sibling file keeps relative stylesheet, image and script URLs on the isolated content origin.
        var directory = entry.CosKey[..(entry.CosKey.LastIndexOf('/') + 1)];
        var suffix = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(entry.CosKey + HostedSiteAnnotationRuntime.Script)))[..24].ToLowerInvariant();
        var key = directory + ".map-review-" + suffix + ".html";
        var url = _storage.BuildUrlForKey(key);
        if (!Uri.TryCreate(url, UriKind.Absolute, out var reader) || reader.Scheme != Uri.UriSchemeHttps
            || reader.GetLeftPart(UriPartial.Authority) != original.GetLeftPart(UriPartial.Authority))
            return null;
        if (site.AnnotationReaderKey == key) return url;

        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, "hosted-annotation:" + site.Id, ct);
        var version = EffectiveContentVersion(site);
        var current = await _db.HostedSites.Find(BuildExpectedContentVersionFilter(site.Id, version)).FirstOrDefaultAsync(ct);
        if (current == null) return null;
        if (current.AnnotationReaderKey == key) return url;

        var bytes = await _storage.TryDownloadBytesAsync(entry.CosKey, ct);
        if (bytes == null || bytes.Length == 0 || bytes.Length > MaxEditableEntryBytes) return null;
        var html = Encoding.UTF8.GetString(bytes);
        var annotated = HostedSiteAnnotationRuntime.PrepareVerifiedPackageReader(html, site.Files.Select(file => file.Path).ToArray());
        if (annotated == null) return null;

        await ReservePublishKeysAsync(site.Id, version, [key], DateTime.UtcNow);
        var linked = false;
        try
        {
            await _storage.UploadToKeyAsync(key, Encoding.UTF8.GetBytes(annotated), "text/html; charset=utf-8", CancellationToken.None, "private, no-store");
            var update = Builders<HostedSite>.Update.Set(row => row.AnnotationReaderKey, key);
            if (current.AnnotationReaderKey is { } oldKey)
                update = update.AddToSet(row => row.PendingAssetCleanupKeys, oldKey);
            var result = await _db.HostedSites.UpdateOneAsync(BuildExpectedContentVersionFilter(site.Id, version),
                update, cancellationToken: CancellationToken.None);
            linked = result.MatchedCount == 1;
            return linked ? url : null;
        }
        finally
        {
            await ReleasePublishKeysAsync(site.Id, [key], keepPending: !linked);
        }
    }

    private async Task ReservePublishKeysAsync(
        string siteId,
        DateTime expectedContentVersion,
        IReadOnlyCollection<string> keys,
        DateTime now)
    {
        var result = await _db.HostedSites.UpdateOneAsync(
            BuildExpectedContentVersionFilter(siteId, expectedContentVersion),
            Builders<HostedSite>.Update
                .AddToSetEach(x => x.PendingAssetCleanupKeys, keys)
                .AddToSetEach(x => x.AssetPublishInProgressKeys, keys)
                .Set(x => x.AssetPublishLeaseExpiresAt, now.AddMinutes(5))
                .Set(x => x.AssetCleanupNextAttemptAt, now),
            cancellationToken: CancellationToken.None);
        if (result.MatchedCount != 1)
            throw new InvalidOperationException("站点在发布时已经发生变化，请刷新后重试");
    }

    private static FilterDefinition<HostedSite> BuildExpectedContentVersionFilter(
        string siteId,
        DateTime expectedContentVersion)
    {
        var fb = Builders<HostedSite>.Filter;
        return fb.Eq(x => x.Id, siteId)
               & fb.Or(
                   fb.Eq(x => x.ContentVersion, expectedContentVersion),
                   fb.And(
                       fb.Eq(x => x.ContentVersion, default(DateTime)),
                       fb.Eq(x => x.CreatedAt, expectedContentVersion)));
    }

    private Task ReleasePublishKeysAsync(
        string siteId,
        IReadOnlyCollection<string> keys,
        bool keepPending)
    {
        var updates = new List<UpdateDefinition<HostedSite>>
        {
            Builders<HostedSite>.Update.PullAll(x => x.AssetPublishInProgressKeys, keys),
        };
        if (!keepPending)
            updates.Add(Builders<HostedSite>.Update.PullAll(x => x.PendingAssetCleanupKeys, keys));
        return _db.HostedSites.UpdateOneAsync(
            x => x.Id == siteId,
            Builders<HostedSite>.Update.Combine(updates),
            cancellationToken: CancellationToken.None);
    }

    private async Task ReleaseBorrowedCurrentKeysAsync(
        string siteId,
        IReadOnlyCollection<string> keys)
    {
        var fb = Builders<HostedSite>.Filter;
        var stillCurrent = fb.Eq(x => x.Id, siteId);
        foreach (var key in keys)
            stillCurrent &= fb.ElemMatch(x => x.Files, file => file.CosKey == key);
        var releasedCurrent = await _db.HostedSites.UpdateOneAsync(
            stillCurrent,
            Builders<HostedSite>.Update
                .PullAll(x => x.AssetPublishInProgressKeys, keys)
                .PullAll(x => x.PendingAssetCleanupKeys, keys),
            cancellationToken: CancellationToken.None);
        if (releasedCurrent.MatchedCount == 0)
            await ReleasePublishKeysAsync(siteId, keys, keepPending: true);
    }

    internal static HostedSiteVerifiedFile[] ValidateVerifiedGeneratedFiles(
        IReadOnlyList<HostedSiteVerifiedFile> files)
    {
        ArgumentNullException.ThrowIfNull(files);
        if (files.Count < RequiredVerifiedGeneratedSitePaths.Length || files.Count > 100)
            throw new InvalidOperationException("设计产物文件数量不符合要求，请重新生成");
        var ordered = files.OrderBy(file => file.Path, StringComparer.Ordinal).ToArray();
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in ordered)
        {
            if (!DesignArtifactPublicPath.TryNormalize(file.Path, out var path)
                || !DesignArtifactPublicPath.IsWebPageWorkspaceOutput(path, includeInternalManifest: true)
                || !paths.Add(path))
                throw new InvalidOperationException("设计产物文件路径无效或重复，请重新生成");
        }
        foreach (var path in paths)
            for (var separator = path.IndexOf('/'); separator >= 0; separator = path.IndexOf('/', separator + 1))
                if (paths.Contains(path[..separator]))
                    throw new InvalidOperationException("设计产物文件与目录路径冲突，请重新生成");
        if (!RequiredVerifiedGeneratedSitePaths.All(required => ordered.Any(file => file.Path == required)))
            throw new InvalidOperationException("设计产物文件包不完整，请重新生成");

        long totalBytes = 0;
        var utf8 = new System.Text.UTF8Encoding(false, true);
        foreach (var file in ordered)
        {
            totalBytes += file.Content.LongLength;
            if (totalBytes > 6 * 1024 * 1024)
                throw new InvalidOperationException("设计产物文件包超过大小上限，请精简后重试");
            var actualHash = Convert.ToHexString(SHA256.HashData(file.Content)).ToLowerInvariant();
            if (file.Content.LongLength == 0 || !string.Equals(actualHash, file.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("设计产物文件校验失败，请重新生成");

            var extension = Path.GetExtension(file.Path);
            if (file.Path != "index.html" && file.Path != "manifest.json"
                && !VerifiedGeneratedResourceExtensions.Contains(extension))
                throw new InvalidOperationException("设计产物包含不能公开托管的文件类型，请重新生成");
            var expectedMime = GetMimeType(extension);
            if (!System.Net.Http.Headers.MediaTypeHeaderValue.TryParse(file.MimeType, out var declaredMime)
                || !(string.Equals(declaredMime.MediaType, expectedMime, StringComparison.OrdinalIgnoreCase)
                     || expectedMime == "application/javascript"
                     && string.Equals(declaredMime.MediaType, "text/javascript", StringComparison.OrdinalIgnoreCase))
                || declaredMime.Parameters.Any(parameter =>
                    !string.Equals(parameter.Name, "charset", StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(parameter.Value?.Trim('"'), "utf-8", StringComparison.OrdinalIgnoreCase))
                || declaredMime.Parameters.Count > 1)
                throw new InvalidOperationException("设计产物文件类型与内容声明不匹配，请重新生成");

            if (expectedMime.StartsWith("text/", StringComparison.Ordinal)
                || expectedMime is "application/javascript" or "application/json")
            {
                try
                {
                    var text = utf8.GetString(file.Content);
                    if (expectedMime == "application/json")
                    {
                        using var document = System.Text.Json.JsonDocument.Parse(text);
                    }
                }
                catch (Exception ex) when (ex is System.Text.DecoderFallbackException or System.Text.Json.JsonException)
                {
                    throw new InvalidOperationException("设计产物文本文件格式不正确，请重新生成");
                }
            }
        }
        var index = ordered.Single(file => file.Path == "index.html");
        if (!index.MimeType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("设计产物入口类型不正确，请重新生成");
        var indexHtml = System.Text.Encoding.UTF8.GetString(index.Content);
        var trustedPayload = HostedSiteRevisionRules.StripSingleTrustedSystemCspEnvelope(indexHtml);
        var interactiveHardened = HostedSiteRevisionRules.HardenVerifiedPackageHtml(
            trustedPayload,
            ordered.Select(file => file.Path).ToArray());
        if (!string.Equals(interactiveHardened, indexHtml, StringComparison.Ordinal))
        {
            var legacyStaticHardened = HostedSiteRevisionRules.HardenGeneratedHtml(trustedPayload);
            if (!string.Equals(legacyStaticHardened, indexHtml, StringComparison.Ordinal))
                throw new InvalidOperationException("设计产物入口与最终安全版本不一致，请重新生成");
        }
        return ordered;
    }

    /// <summary>
    /// 换版之后不再被站点引用的对象键。
    ///
    /// 判据只有一条：旧文件表里有、新文件表里没有。不要按「这次删没删 sidecar」去分支——
    /// 单文件站点每次发布也会换一个带版本号的新入口 key，旧入口同样成了孤儿；
    /// 漏掉它就等于每发布一次，就在对象存储里留下一份永远不会被回收的旧正文。
    /// 反过来，仍被新文件表引用的键（局部换入口时原样留下的 sidecar）一律不能排进回收队列。
    /// </summary>
    internal static List<string> ComputeObsoleteAssetKeys(
        IEnumerable<HostedSiteFile> previousFiles,
        IEnumerable<HostedSiteFile> nextFiles)
    {
        var retained = nextFiles
            .Select(file => file.CosKey)
            .Where(key => !string.IsNullOrWhiteSpace(key))
            .ToHashSet(StringComparer.Ordinal);
        return previousFiles
            .Select(file => file.CosKey)
            .Where(key => !string.IsNullOrWhiteSpace(key) && !retained.Contains(key))
            .Distinct(StringComparer.Ordinal)
            .ToList();
    }

    // ─────────────────────────────────────────────
    // 查询
    // ─────────────────────────────────────────────

    public async Task<HostedSite?> GetByIdAsync(string siteId, string userId, CancellationToken ct)
    {
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        var fb = Builders<HostedSite>.Filter;
        var filter = fb.And(fb.Eq(x => x.Id, siteId), OwnerOrMemberFilter(userId, myTeamIds));
        var site = await _db.HostedSites.Find(filter).FirstOrDefaultAsync(ct);
        if (site == null) return null;

        // 受限分组隔离：站点挂在我无权访问的受限分组下时，直查单站点同样不可见
        if (site.OwnerUserId != userId && !string.IsNullOrWhiteSpace(site.GroupId))
        {
            var role = await ResolveSiteRoleAsync(site, userId, ct);
            if (role == null) return null;
        }
        return AttachDerivedFields(site);
    }

    public async Task<(List<HostedSite> Items, long Total)> ListAsync(
        string userId, string? keyword, string? folder,
        string? tag, string? sourceType, string sort,
        int skip, int limit, string? scope, string? teamId, CancellationToken ct)
    {
        var fb = Builders<HostedSite>.Filter;
        FilterDefinition<HostedSite> filter;

        if (string.Equals(scope, "team", StringComparison.OrdinalIgnoreCase))
        {
            var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
            List<string> scopeTeamIds;
            if (!string.IsNullOrWhiteSpace(teamId))
            {
                // 团队作用域：必须是我所在的团队，且站点已分享到该团队
                if (!myTeamIds.Contains(teamId))
                    return (new List<HostedSite>(), 0);
                filter = fb.AnyEq(x => x.SharedTeamIds, teamId);
                scopeTeamIds = new List<string> { teamId };
            }
            else
            {
                // 团队聚合视图：不传 teamId = 我加入的所有团队的共享站点（知识库团队空间消费）
                if (myTeamIds.Count == 0)
                    return (new List<HostedSite>(), 0);
                filter = fb.AnyIn(x => x.SharedTeamIds, myTeamIds);
                scopeTeamIds = myTeamIds;
            }

            // 受限分组隔离：挂在「对我不可见的受限分组」下的站点不进列表（我自己创建的除外）
            var invisibleGroupIds = await GetInvisibleGroupIdsAsync(userId, scopeTeamIds, ct);
            if (invisibleGroupIds.Count > 0)
            {
                filter &= fb.Or(
                    fb.Eq(x => x.OwnerUserId, userId),
                    fb.Not(fb.In(x => x.GroupId, invisibleGroupIds.Cast<string?>())));
            }
        }
        else
        {
            // 个人作用域：与改动前字节一致
            filter = fb.Eq(x => x.OwnerUserId, userId);
        }

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var kw = keyword.Trim();
            filter &= fb.Or(
                fb.Regex(x => x.Title, new MongoDB.Bson.BsonRegularExpression(kw, "i")),
                fb.Regex(x => x.Description, new MongoDB.Bson.BsonRegularExpression(kw, "i"))
            );
        }

        if (!string.IsNullOrWhiteSpace(folder))
            filter &= fb.Eq(x => x.Folder, folder.Trim());
        if (!string.IsNullOrWhiteSpace(tag))
            filter &= fb.AnyEq(x => x.Tags, tag.Trim());
        if (!string.IsNullOrWhiteSpace(sourceType))
            filter &= fb.Eq(x => x.SourceType, sourceType.Trim());

        limit = Math.Clamp(limit, 1, 200);

        var sortDef = sort switch
        {
            "oldest" => Builders<HostedSite>.Sort.Ascending(x => x.CreatedAt),
            "title" => Builders<HostedSite>.Sort.Ascending(x => x.Title),
            "most-viewed" => Builders<HostedSite>.Sort.Descending(x => x.ViewCount),
            "largest" => Builders<HostedSite>.Sort.Descending(x => x.TotalSize),
            _ => Builders<HostedSite>.Sort.Descending(x => x.CreatedAt),
        };

        var total = await _db.HostedSites.CountDocumentsAsync(filter, cancellationToken: ct);
        var items = await _db.HostedSites.Find(filter)
            .Sort(sortDef).Skip(skip).Limit(limit)
            .ToListAsync(ct);

        return (AttachDerivedFields(items), total);
    }

    public async Task<List<string>> ListFoldersAsync(string userId, CancellationToken ct)
    {
        var sites = await _db.HostedSites.Find(x => x.OwnerUserId == userId && x.Folder != null)
            .Project(x => x.Folder)
            .ToListAsync(ct);

        return sites.Where(f => !string.IsNullOrWhiteSpace(f)).Distinct().OrderBy(f => f).ToList()!;
    }

    public async Task<List<TagCountResult>> ListTagsAsync(string userId, CancellationToken ct)
    {
        var tagLists = await _db.HostedSites.Find(x => x.OwnerUserId == userId)
            .Project(x => x.Tags)
            .ToListAsync(ct);

        return tagLists
            .SelectMany(t => t)
            .GroupBy(t => t)
            .Select(g => new TagCountResult { Tag = g.Key, Count = g.Count() })
            .OrderByDescending(x => x.Count)
            .ToList();
    }

    // ─────────────────────────────────────────────
    // 更新 / 删除
    // ─────────────────────────────────────────────

    public async Task<HostedSite?> UpdateAsync(
        string siteId, string userId,
        string? title, string? description,
        List<string>? tags, string? folder, string? coverImageUrl,
        CancellationToken ct, bool? showVersionHistory = null)
    {
        var ub = Builders<HostedSite>.Update;
        var updates = new List<UpdateDefinition<HostedSite>>();

        if (title != null) updates.Add(ub.Set(x => x.Title, title.Trim()));
        if (description != null) updates.Add(ub.Set(x => x.Description, description.Trim()));
        if (tags != null) updates.Add(ub.Set(x => x.Tags, tags));
        if (folder != null) updates.Add(ub.Set(x => x.Folder, folder.Trim()));
        if (coverImageUrl != null) updates.Add(ub.Set(x => x.CoverImageUrl, coverImageUrl.Trim()));
        if (showVersionHistory.HasValue) updates.Add(ub.Set(x => x.ShowVersionHistory, showVersionHistory.Value));

        if (updates.Count == 0) return null;

        updates.Add(ub.Set(x => x.UpdatedAt, DateTime.UtcNow));

        // 角色门控：editor / owner / 站点创建者可编辑元信息；viewer 与非成员拒绝
        var site = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null) return null;
        var role = await ResolveSiteRoleAsync(site, userId, ct);
        if (!WebHostingPermission.Can(role, WebHostingAction.Edit, site.OwnerUserId == userId))
            return null;

        var result = await _db.HostedSites.UpdateOneAsync(x => x.Id == siteId, ub.Combine(updates), cancellationToken: ct);
        if (result.MatchedCount == 0) return null;

        var updated = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (updated != null && updated.SharedTeamIds.Count > 0)
        {
            await _teamActivity.LogForTeamsAsync(
                updated.SharedTeamIds, TeamAppKey.WebHosting, userId,
                TeamActivityAction.SiteUpdated, "site", updated.Id, updated.Title, ct);
        }
        return AttachDerivedFields(updated);
    }

    public async Task<bool> ResumeNextPendingAssetCleanupAsync(
        DateTime? now = null,
        CancellationToken ct = default)
    {
        var outcome = await TryRunHostedSiteAssetCleanupAsync(
            null,
            now ?? DateTime.UtcNow,
            ignoreSchedule: false,
            ct);
        return outcome.Claimed;
    }

    internal async Task<(bool Claimed, bool Completed, int AttemptCount)> TryRunHostedSiteAssetCleanupAsync(
        string? siteId,
        DateTime now,
        bool ignoreSchedule,
        CancellationToken ct = default)
    {
        var leaseOwner = Guid.NewGuid().ToString("N");
        var fb = Builders<HostedSite>.Filter;
        var filter = fb.Exists("PendingAssetCleanupKeys.0", true)
                     & (fb.Eq(x => x.AssetCleanupLeaseExpiresAt, null)
                        | fb.Lte(x => x.AssetCleanupLeaseExpiresAt, now));
        if (!string.IsNullOrWhiteSpace(siteId)) filter &= fb.Eq(x => x.Id, siteId);
        if (!ignoreSchedule)
        {
            filter &= fb.Or(
                fb.Eq(x => x.AssetCleanupNextAttemptAt, null),
                fb.Lte(x => x.AssetCleanupNextAttemptAt, now));
        }

        var site = await _db.HostedSites.FindOneAndUpdateAsync(
            filter,
            Builders<HostedSite>.Update
                .Set(x => x.AssetCleanupLeaseOwnerId, leaseOwner)
                .Set(x => x.AssetCleanupLeaseExpiresAt, now.AddMinutes(2))
                .Inc(x => x.AssetCleanupAttemptCount, 1),
            new FindOneAndUpdateOptions<HostedSite, HostedSite>
            {
                Sort = Builders<HostedSite>.Sort.Ascending(x => x.AssetCleanupNextAttemptAt),
                ReturnDocument = ReturnDocument.After,
            },
            ct);
        if (site == null) return (false, false, 0);

        var referencedKeys = site.Files
            .Select(file => file.CosKey)
            .ToHashSet(StringComparer.Ordinal);
        if (site.AnnotationReaderKey is { } readerKey) referencedKeys.Add(readerKey);
        var activePublishKeys = site.AssetPublishLeaseExpiresAt > now
            ? site.AssetPublishInProgressKeys.ToHashSet(StringComparer.Ordinal)
            : new HashSet<string>(StringComparer.Ordinal);
        var candidates = site.PendingAssetCleanupKeys
            .Where(key => !string.IsNullOrWhiteSpace(key)
                          && !referencedKeys.Contains(key)
                          && !activePublishKeys.Contains(key))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        try
        {
            var cleanupKeys = new List<string>();
            var historicalKeys = new List<string>();
            var globallyReferencedKeys = new List<string>();
            foreach (var key in candidates)
            {
                var historical = await _db.HostedSiteRevisions.CountDocumentsAsync(
                    revision => revision.Status == HostedSiteRevisionStatuses.Published && revision.PublishedAssetKeys.Contains(key),
                    cancellationToken: CancellationToken.None) > 0;
                if (historical)
                {
                    historicalKeys.Add(key);
                    continue;
                }
                var globallyReferenced = await _db.HostedSites.CountDocumentsAsync(
                    Builders<HostedSite>.Filter.ElemMatch(x => x.Files, file => file.CosKey == key),
                    cancellationToken: CancellationToken.None) > 0;
                if (globallyReferenced)
                {
                    globallyReferencedKeys.Add(key);
                    continue;
                }
                await _storage.DeleteByKeyAsync(key, CancellationToken.None);
                cleanupKeys.Add(key);
            }
            var resolvedCurrentKeys = site.PendingAssetCleanupKeys
                .Where(referencedKeys.Contains)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            var hasActivePublishKeys = activePublishKeys.Count > 0;
            var hasDeferredKeys = globallyReferencedKeys.Count > 0 || hasActivePublishKeys;
            var deferredUntil = hasActivePublishKeys && site.AssetPublishLeaseExpiresAt.HasValue
                ? site.AssetPublishLeaseExpiresAt.Value
                : now.AddMinutes(5);
            if (globallyReferencedKeys.Count > 0 && deferredUntil < now.AddMinutes(5))
                deferredUntil = now.AddMinutes(5);
            var updates = new List<UpdateDefinition<HostedSite>>
            {
                Builders<HostedSite>.Update
                    .Set(x => x.AssetCleanupLeaseOwnerId, null)
                    .Set(x => x.AssetCleanupLeaseExpiresAt, null)
                    .Set(x => x.AssetCleanupLastErrorCode,
                        globallyReferencedKeys.Count > 0
                            ? "asset_still_referenced"
                            : hasActivePublishKeys ? "asset_publish_in_progress" : null)
                    .Set(x => x.AssetCleanupNextAttemptAt,
                        hasDeferredKeys ? deferredUntil : null),
            };
            var resolvedKeys = cleanupKeys.Concat(resolvedCurrentKeys).Concat(historicalKeys).Distinct(StringComparer.Ordinal).ToArray();
            if (resolvedKeys.Length > 0)
                updates.Add(Builders<HostedSite>.Update.PullAll(x => x.PendingAssetCleanupKeys, resolvedKeys));
            if (site.AssetPublishLeaseExpiresAt <= now && site.AssetPublishInProgressKeys.Count > 0)
                updates.Add(Builders<HostedSite>.Update.Set(x => x.AssetPublishInProgressKeys, new List<string>()));
            var completed = await _db.HostedSites.UpdateOneAsync(
                x => x.Id == site.Id && x.AssetCleanupLeaseOwnerId == leaseOwner,
                Builders<HostedSite>.Update.Combine(updates),
                cancellationToken: CancellationToken.None);
            if (completed.MatchedCount != 1)
                throw new InvalidOperationException("旧网页资产清理租约已失效");
            return (true, !hasDeferredKeys, site.AssetCleanupAttemptCount);
        }
        catch (Exception ex)
        {
            var retryAt = DateTime.UtcNow + HostedSiteDeletionRetryDelay(site.AssetCleanupAttemptCount);
            _logger.LogWarning(
                ex,
                "旧网页资产清理失败，已进入持久重试: siteId={SiteId} attempt={AttemptCount}",
                site.Id,
                site.AssetCleanupAttemptCount);
            await _db.HostedSites.UpdateOneAsync(
                x => x.Id == site.Id && x.AssetCleanupLeaseOwnerId == leaseOwner,
                Builders<HostedSite>.Update
                    .Set(x => x.AssetCleanupLastErrorCode, "asset_cleanup_failed")
                    .Set(x => x.AssetCleanupNextAttemptAt, retryAt)
                    .Set(x => x.AssetCleanupLeaseOwnerId, null)
                    .Set(x => x.AssetCleanupLeaseExpiresAt, null),
                cancellationToken: CancellationToken.None);
            return (true, false, site.AssetCleanupAttemptCount);
        }
    }

    public async Task<bool> DeleteAsync(string siteId, string userId, CancellationToken ct)
    {
        var existingTask = await _db.HostedSiteDeletionTasks
            .Find(x => x.Id == siteId && x.RequestedByUserId == userId)
            .FirstOrDefaultAsync(ct);
        if (existingTask != null)
        {
            var resumed = await TryRunHostedSiteDeletionAsync(siteId, DateTime.UtcNow, ignoreSchedule: true);
            if (resumed.Completed) return true;
            throw new HostedSiteDeletionPendingException(siteId, resumed.AttemptCount);
        }

        // 角色门控：删除只给文件夹所有者(owner)或站点创建者；editor 不能删别人的站点，viewer 全拒
        var site = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null) return false;
        var role = await ResolveSiteRoleAsync(site, userId, ct);
        if (!WebHostingPermission.Can(role, WebHostingAction.Delete, site.OwnerUserId == userId))
            return false;

        await PersistHostedSiteDeletionIntentAsync(site, userId, ct);
        var outcome = await TryRunHostedSiteDeletionAsync(siteId, DateTime.UtcNow, ignoreSchedule: true);
        if (outcome.Completed) return true;
        throw new HostedSiteDeletionPendingException(siteId, outcome.AttemptCount);
    }

    /// <summary>
    /// 后台恢复一条到期的站点删除任务。返回 true 表示本轮领取过任务（无论本次是否清理成功）。
    /// </summary>
    public async Task<bool> ResumeNextPendingDeletionAsync(
        DateTime? now = null,
        CancellationToken ct = default)
    {
        var attemptedAt = now ?? DateTime.UtcNow;
        var outcome = await TryRunHostedSiteDeletionAsync(null, attemptedAt, ignoreSchedule: false, ct);
        return outcome.Claimed;
    }

    private async Task PersistHostedSiteDeletionIntentAsync(
        HostedSite site,
        string requestedByUserId,
        CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var historicalKeys = await _db.HostedSiteRevisions.Find(revision => revision.SiteId == site.Id)
            .Project(revision => revision.PublishedAssetKeys).ToListAsync(ct);
        var objectKeys = site.Files
            .Select(x => x.CosKey?.Trim())
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Select(x => x!)
            .Concat(site.PendingAssetCleanupKeys ?? new List<string>())
            .Concat(site.AnnotationReaderKey is { } readerKey ? new[] { readerKey } : [])
            .Concat(historicalKeys.SelectMany(keys => keys ?? []))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        await _db.HostedSiteDeletionTasks.UpdateOneAsync(
            x => x.Id == site.Id,
            Builders<HostedSiteDeletionTask>.Update
                .SetOnInsert(x => x.Id, site.Id)
                .SetOnInsert(x => x.SiteId, site.Id)
                .SetOnInsert(x => x.SiteOwnerUserId, site.OwnerUserId)
                .SetOnInsert(x => x.RequestedByUserId, requestedByUserId)
                .SetOnInsert(x => x.SiteTitle, site.Title)
                .SetOnInsert(x => x.SharedTeamIds, site.SharedTeamIds)
                .SetOnInsert(x => x.ObjectKeys, objectKeys)
                .SetOnInsert(x => x.RequestedAt, now)
                .SetOnInsert(x => x.NextAttemptAt, now)
                .SetOnInsert(x => x.AttemptCount, 0),
            new UpdateOptions { IsUpsert = true },
            ct);
    }

    private async Task<(bool Claimed, bool Completed, int AttemptCount)> TryRunHostedSiteDeletionAsync(
        string? siteId,
        DateTime now,
        bool ignoreSchedule,
        CancellationToken ct = default)
    {
        var leaseOwner = Guid.NewGuid().ToString("N");
        var fb = Builders<HostedSiteDeletionTask>.Filter;
        var filter = fb.Or(
            fb.Eq(x => x.LeaseExpiresAt, null),
            fb.Lte(x => x.LeaseExpiresAt, now));
        if (!string.IsNullOrWhiteSpace(siteId)) filter &= fb.Eq(x => x.Id, siteId);
        if (!ignoreSchedule) filter &= fb.Lte(x => x.NextAttemptAt, now);

        var task = await _db.HostedSiteDeletionTasks.FindOneAndUpdateAsync(
            filter,
            Builders<HostedSiteDeletionTask>.Update
                .Set(x => x.LeaseOwnerId, leaseOwner)
                .Set(x => x.LeaseExpiresAt, now.AddMinutes(2))
                .Set(x => x.LastAttemptAt, now)
                .Inc(x => x.AttemptCount, 1),
            new FindOneAndUpdateOptions<HostedSiteDeletionTask>
            {
                Sort = Builders<HostedSiteDeletionTask>.Sort.Ascending(x => x.NextAttemptAt),
                ReturnDocument = ReturnDocument.After,
            },
            ct);
        if (task == null) return (false, false, 0);

        var failureCode = "site_record_cleanup_failed";
        try
        {
            await EnsureHostedSiteRecordDeletedAsync(task, leaseOwner);

            failureCode = "asset_cleanup_failed";
            foreach (var key in task.ObjectKeys)
            {
                // 历史 saved-share 可能仍引用原站对象。删除原站时只移除无人引用的对象；
                // 已被其他站点引用的 key 由最后一个引用者的删除任务负责回收。
                var stillReferenced = await _db.HostedSites.CountDocumentsAsync(
                    Builders<HostedSite>.Filter.ElemMatch(x => x.Files, file => file.CosKey == key),
                    cancellationToken: CancellationToken.None) > 0;
                if (!stillReferenced)
                    await _storage.DeleteByKeyAsync(key, CancellationToken.None);
            }

            failureCode = "cleanup_ledger_finalize_failed";
            var removed = await _db.HostedSiteDeletionTasks.DeleteOneAsync(
                x => x.Id == task.Id && x.LeaseOwnerId == leaseOwner,
                CancellationToken.None);
            if (removed.DeletedCount != 1)
                throw new InvalidOperationException("站点删除清理账本终态写入失败");

            if (task.SharedTeamIds.Count > 0)
            {
                try
                {
                    await _teamActivity.LogForTeamsAsync(
                        task.SharedTeamIds,
                        TeamAppKey.WebHosting,
                        task.RequestedByUserId,
                        TeamActivityAction.SiteDeleted,
                        "site",
                        task.SiteId,
                        task.SiteTitle,
                        CancellationToken.None);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "站点删除完成，但团队动态写入失败: siteId={SiteId}", task.SiteId);
                }
            }

            return (true, true, task.AttemptCount);
        }
        catch (Exception ex)
        {
            var retryAt = DateTime.UtcNow + HostedSiteDeletionRetryDelay(task.AttemptCount);
            _logger.LogWarning(
                ex,
                "站点文件清理失败，已进入持久重试: siteId={SiteId} attempt={AttemptCount} retryAt={RetryAt}",
                task.SiteId,
                task.AttemptCount,
                retryAt);
            await _db.HostedSiteDeletionTasks.UpdateOneAsync(
                x => x.Id == task.Id && x.LeaseOwnerId == leaseOwner,
                Builders<HostedSiteDeletionTask>.Update
                    .Set(x => x.LastErrorCode, failureCode)
                    .Set(x => x.NextAttemptAt, retryAt)
                    .Set(x => x.LeaseOwnerId, null)
                    .Set(x => x.LeaseExpiresAt, null),
                cancellationToken: CancellationToken.None);
            return (true, false, task.AttemptCount);
        }
    }

    /// <summary>
    /// 站点记录删除的原子围栏。
    /// </summary>
    /// <remarks>
    /// 内容版本与更新时间只挡得住「删除期间内容被改写」。借用与发布登记
    /// （<see cref="ReservePublishKeysAsync"/>）只写租约与两个键数组，**不碰**
    /// ContentVersion 与 UpdatedAt，所以「读站点」与「登记键」一交错，删除就会拿着
    /// 读取时那一刻的清单成功执行：发布方随后把对象传上去，站点已经没了，键也释放不掉，
    /// 那批对象既不在删除任务的清单里也没有人认领。
    ///
    /// 读取时本来就有一道租约判断，它是对的，缺的只是「与删除在同一次原子操作里成立」——
    /// 典型的 check-then-act。所以这里把那道判断原样并进围栏，判据逐字一致：
    /// 租约未过期 **且** 有发布中的键，才算「正在进行中」。
    ///
    /// 刻意不改键清单：借用场景里那批键恰恰是源站自己的当前文件，把它们并进删除清单
    /// 等于在别人读取途中删源文件。租约的语义是让删除**等**，不是让删除**跳过**这些键。
    ///
    /// <paramref name="now"/> 必须与读取时那道判断用同一个值：两者之间租约若恰好过期，
    /// 用旧值会判成「仍在进行中」从而推迟删除——偏向推迟是安全的那一侧。
    /// </remarks>
    internal static FilterDefinition<HostedSite> BuildHostedSiteDeletionFence(
        string siteId,
        string ownerUserId,
        DateTime contentVersion,
        DateTime updatedAt,
        DateTime now)
    {
        var fb = Builders<HostedSite>.Filter;
        return fb.Eq(x => x.Id, siteId)
               & fb.Eq(x => x.OwnerUserId, ownerUserId)
               & fb.Eq(x => x.ContentVersion, contentVersion)
               & fb.Eq(x => x.UpdatedAt, updatedAt)
               & fb.Or(
                   // 租约字段缺失或为空 = 从来没有人登记过
                   fb.Eq(x => x.AssetPublishLeaseExpiresAt, null),
                   fb.Lte(x => x.AssetPublishLeaseExpiresAt, now),
                   // 释放登记只清空键数组、不回拨租约时间戳，所以「键空了」也算不在进行中
                   fb.Size(x => x.AssetPublishInProgressKeys, 0),
                   fb.Exists(x => x.AssetPublishInProgressKeys, false));
    }

    private async Task EnsureHostedSiteRecordDeletedAsync(
        HostedSiteDeletionTask task,
        string leaseOwner)
    {
        if (task.SiteRecordDeletedAt != null) return;

        var current = await _db.HostedSites
            .Find(x => x.Id == task.SiteId && x.OwnerUserId == task.SiteOwnerUserId)
            .FirstOrDefaultAsync(CancellationToken.None);
        var fenceNow = DateTime.UtcNow;
        if (current != null)
        {
            if (current.AssetPublishLeaseExpiresAt > fenceNow
                && current.AssetPublishInProgressKeys.Count > 0)
                throw new InvalidOperationException("站点仍有内容操作进行中，将在租约结束后重试删除");

            var currentKeys = current.Files
                .Select(x => x.CosKey?.Trim())
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x!)
                .Concat(current.PendingAssetCleanupKeys ?? new List<string>())
                .Concat(current.AnnotationReaderKey is { } readerKey ? new[] { readerKey } : [])
                .Distinct(StringComparer.Ordinal)
                .ToList();
            var mergedKeys = task.ObjectKeys
                .Concat(currentKeys)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            var snapshot = await _db.HostedSiteDeletionTasks.UpdateOneAsync(
                x => x.Id == task.Id && x.LeaseOwnerId == leaseOwner,
                Builders<HostedSiteDeletionTask>.Update.Set(x => x.ObjectKeys, mergedKeys),
                cancellationToken: CancellationToken.None);
            if (snapshot.MatchedCount != 1)
                throw new InvalidOperationException("站点删除对象清单持久化失败");
            task.ObjectKeys = mergedKeys;

            var deleted = await _db.HostedSites.DeleteOneAsync(
                BuildHostedSiteDeletionFence(
                    task.SiteId,
                    task.SiteOwnerUserId,
                    current.ContentVersion,
                    current.UpdatedAt,
                    fenceNow),
                CancellationToken.None);
            if (deleted.DeletedCount != 1)
            {
                var stillExists = await _db.HostedSites
                    .Find(x => x.Id == task.SiteId && x.OwnerUserId == task.SiteOwnerUserId)
                    .AnyAsync(CancellationToken.None);
                if (stillExists)
                    throw new InvalidOperationException("站点内容在删除期间发生变化，将使用新快照重试");
            }
        }

        await _db.HostedSiteRevisions.DeleteManyAsync(
            x => x.SiteId == task.SiteId,
            CancellationToken.None);
        await _db.WebPageShareLinks.DeleteManyAsync(
            x => x.SiteId == task.SiteId,
            CancellationToken.None);

        var marked = await _db.HostedSiteDeletionTasks.UpdateOneAsync(
            x => x.Id == task.Id && x.LeaseOwnerId == leaseOwner,
            Builders<HostedSiteDeletionTask>.Update.Set(x => x.SiteRecordDeletedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);
        if (marked.MatchedCount != 1)
            throw new InvalidOperationException("站点删除墓碑状态写入失败");
        task.SiteRecordDeletedAt = DateTime.UtcNow;
    }

    private static TimeSpan HostedSiteDeletionRetryDelay(int attemptCount) =>
        TimeSpan.FromMinutes(Math.Min(60, Math.Pow(2, Math.Clamp(attemptCount - 1, 0, 6))));

    public async Task<bool> CompensateGeneratedSiteAsync(
        string? siteId,
        string runId,
        string userId,
        CancellationToken ct = default) =>
        await CompensateGeneratedSiteCoreAsync(siteId, runId, userId, null, ct);

    public Task<bool> CompensateGeneratedSiteWithLeaseAsync(
        string? siteId,
        string runId,
        string userId,
        string leaseOwnerId,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(leaseOwnerId))
            throw new ArgumentException("发布租约归属不能为空", nameof(leaseOwnerId));
        return CompensateGeneratedSiteCoreAsync(siteId, runId, userId, null, ct, leaseOwnerId);
    }

    public Task<bool> RecoverGeneratedSiteCleanupAsync(
        string runId,
        string userId,
        string leaseOwnerId,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(leaseOwnerId))
            throw new ArgumentException("恢复租约归属不能为空", nameof(leaseOwnerId));
        return CompensateGeneratedSiteCoreAsync(
            null, runId, userId, null, ct, leaseOwnerId, requireExpiredExecutionLease: true);
    }

    internal async Task<bool> CompensateGeneratedSiteCoreAsync(
        string? siteId,
        string runId,
        string userId,
        Func<Task>? afterPlanPersisted,
        CancellationToken ct,
        string? expectedLeaseOwnerId = null,
        string? expectedPublishAttemptId = null,
        bool requireExpiredExecutionLease = false)
    {
        var cleanupOwner = Guid.NewGuid().ToString("N");
        var claimedAt = DateTime.UtcNow;
        var runFb = Builders<DesignArtifactRun>.Filter;
        var cleanupClaimFilter = runFb.Eq(x => x.Id, runId)
                                 & runFb.Eq(x => x.UserId, userId)
                                 & runFb.In(x => x.Status, new[] { RunStatuses.Committing, RunStatuses.Error })
                                 & (runFb.Eq(x => x.CleanupLeaseExpiresAt, null)
                                    | runFb.Lte(x => x.CleanupLeaseExpiresAt, claimedAt));
        if (expectedLeaseOwnerId != null)
            cleanupClaimFilter &= runFb.Eq(x => x.LeaseOwnerId, expectedLeaseOwnerId);
        if (expectedPublishAttemptId != null)
            cleanupClaimFilter &= runFb.Eq(x => x.CleanupPublishAttemptId, expectedPublishAttemptId);
        if (requireExpiredExecutionLease)
            cleanupClaimFilter &= runFb.Eq(x => x.Status, RunStatuses.Committing)
                                  & runFb.Eq(x => x.Operation, DesignArtifactOperations.Generate)
                                  & runFb.Eq(x => x.CleanupPending, true)
                                  & (runFb.Ne(x => x.CleanupStartedAt, null)
                                     | runFb.Ne(x => x.CleanupLeaseOwnerId, null))
                                  & runFb.Ne(x => x.LeaseExpiresAt, null)
                                  & runFb.Lte(x => x.LeaseExpiresAt, claimedAt)
                                  & runFb.Eq(x => x.ProducedArtifactSiteId, null)
                                  & runFb.Eq(x => x.ProducedArtifactRevisionId, null);
        var run = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(
            Builders<DesignArtifactRun>.Filter.Eq(item => item.DeploymentSlug, DeploymentScope.Current) & (cleanupClaimFilter),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.CleanupPending, true)
                .Set(x => x.CleanupLeaseOwnerId, cleanupOwner)
                .Set(x => x.CleanupStartedAt, claimedAt)
                .Set(x => x.CleanupLeaseExpiresAt, claimedAt.AddMinutes(1)),
            new FindOneAndUpdateOptions<DesignArtifactRun, DesignArtifactRun> { ReturnDocument = ReturnDocument.After },
            ct);
        if (run == null)
        {
            var existing = await _db.DesignArtifactRuns
                .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId && x.UserId == userId))
                .FirstOrDefaultAsync(ct);
            if (existing != null
                && (existing.Status == RunStatuses.Committing || existing.Status == RunStatuses.Error)
                && existing.CleanupLeaseExpiresAt > claimedAt)
                throw new InvalidOperationException("设计产物清理正在由其他实例执行");
            return false;
        }

        try
        {
            var fb = Builders<HostedSite>.Filter;
            var ownershipFence = fb.Eq(x => x.OwnerUserId, userId)
                                 & fb.Eq(x => x.SourceType, "design-agent")
                                 & fb.Eq(x => x.SourceRef, runId)
                                 & fb.Eq(x => x.Visibility, "private")
                                 & fb.Eq(x => x.PublishedAt, null)
                                 & fb.Eq(x => x.PublishedRevisionId, null)
                                 & fb.Size(x => x.SharedTeamIds, 0);
            if (!string.IsNullOrWhiteSpace(siteId))
                ownershipFence &= fb.Eq(x => x.Id, siteId);

            var cleanupSiteId = run.CleanupArtifactSiteId;
            var cleanupKeys = run.CleanupAssetKeys ?? new List<string>();
            var siteRecordDeleted = run.CleanupSiteRecordDeleted;
            if (string.IsNullOrWhiteSpace(cleanupSiteId))
            {
                var candidate = await _db.HostedSites.Find(ownershipFence).FirstOrDefaultAsync(ct);
                if (candidate == null)
                {
                    await ClearGeneratedSiteCleanupPlanAsync(runId, userId, cleanupOwner, DateTime.UtcNow);
                    return false;
                }

                cleanupSiteId = candidate.Id;
                cleanupKeys = candidate.Files
                    .Select(x => x.CosKey)
                    .Where(x => !string.IsNullOrWhiteSpace(x))
                    .Distinct(StringComparer.Ordinal)
                    .ToList();
                var planWrite = await _db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId && x.UserId == userId && x.CleanupLeaseOwnerId == cleanupOwner),
                    Builders<DesignArtifactRun>.Update
                        .Set(x => x.CleanupPending, true)
                        .Set(x => x.CleanupArtifactSiteId, cleanupSiteId)
                        .Set(x => x.CleanupAssetKeys, cleanupKeys)
                        .Set(x => x.CleanupSiteRecordDeleted, false)
                        .Set(x => x.CleanupAttemptedAt, DateTime.UtcNow),
                    cancellationToken: CancellationToken.None);
                if (planWrite.ModifiedCount != 1)
                    throw new InvalidOperationException("设计产物清理计划持久化失败，将在下一轮重试");

                if (afterPlanPersisted != null)
                    await afterPlanPersisted();
            }

            if (!siteRecordDeleted)
            {
                var exactFence = ownershipFence & fb.Eq(x => x.Id, cleanupSiteId);
                // Run 账本只能删除它登记的那一包对象对应的站点，不能删除相同站点 ID
                // 被另一发布尝试写入的新版本。
                exactFence &= fb.Size(x => x.Files, cleanupKeys.Count);
                foreach (var key in cleanupKeys)
                    exactFence &= fb.ElemMatch(x => x.Files, file => file.CosKey == key);
                var deleted = await _db.HostedSites.DeleteOneAsync(exactFence, ct);
                if (deleted.DeletedCount != 1)
                {
                    var stillExists = await _db.HostedSites
                        .Find(x => x.Id == cleanupSiteId)
                        .AnyAsync(ct);
                    if (stillExists)
                    {
                        // 计划持久化后若站点已公开、分享或来源变化，视为用户已采用，绝不删除其对象。
                        await ClearGeneratedSiteCleanupPlanAsync(runId, userId, cleanupOwner, DateTime.UtcNow);
                        return false;
                    }
                }

                await _db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                         && x.UserId == userId
                         && x.CleanupArtifactSiteId == cleanupSiteId
                         && x.CleanupLeaseOwnerId == cleanupOwner),
                    Builders<DesignArtifactRun>.Update.Set(x => x.CleanupSiteRecordDeleted, true),
                    cancellationToken: CancellationToken.None);
            }

            foreach (var key in cleanupKeys)
                await _storage.DeleteByKeyAsync(key, CancellationToken.None);

            await _db.HostedSiteRevisions.DeleteManyAsync(x => x.SiteId == cleanupSiteId, ct);
            await _db.WebPageShareLinks.DeleteManyAsync(x => x.SiteId == cleanupSiteId, ct);
            await ClearGeneratedSiteCleanupPlanAsync(runId, userId, cleanupOwner, DateTime.UtcNow);
            return true;
        }
        finally
        {
            await _db.DesignArtifactRuns.UpdateOneAsync(
                x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId && x.CleanupLeaseOwnerId == cleanupOwner),
                Builders<DesignArtifactRun>.Update
                    .Set(x => x.CleanupLeaseOwnerId, null)
                    .Set(x => x.CleanupLeaseExpiresAt, null),
                cancellationToken: CancellationToken.None);
        }
    }

    private Task ClearGeneratedSiteCleanupPlanAsync(
        string runId,
        string userId,
        string cleanupOwner,
        DateTime attemptedAt) =>
        _db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId && x.UserId == userId && x.CleanupLeaseOwnerId == cleanupOwner),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.CleanupPending, false)
                .Set(x => x.CleanupStartedAt, null)
                .Set(x => x.CleanupArtifactSiteId, null)
                .Set(x => x.CleanupPublishAttemptId, null)
                .Set(x => x.CleanupAssetKeys, new List<string>())
                .Set(x => x.CleanupSiteRecordDeleted, false)
                .Set(x => x.CleanupAttemptedAt, attemptedAt)
                .Set(x => x.CleanupLastError, null),
            cancellationToken: CancellationToken.None);

    public async Task<long> BatchDeleteAsync(List<string> siteIds, string userId, CancellationToken ct)
    {
        // 角色门控：仅保留「文件夹所有者或站点创建者」可删除的站点；editor/viewer 删别人的会被静默跳过
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        var fb = Builders<HostedSite>.Filter;
        var candidates = await _db.HostedSites.Find(fb.In(x => x.Id, siteIds)).ToListAsync(ct);
        var sites = candidates.Where(s =>
        {
            var isOwner = s.OwnerUserId == userId;
            var role = WebHostingPermission.ResolveSiteRole(isOwner, s.SharedTeamIds, roles);
            return WebHostingPermission.Can(role, WebHostingAction.Delete, isOwner);
        }).ToList();

        var completedCount = 0;
        var pendingCount = 0;
        var lastPendingSiteId = string.Empty;
        var lastAttemptCount = 0;
        foreach (var site in sites)
        {
            try
            {
                if (await DeleteAsync(site.Id, userId, ct)) completedCount++;
            }
            catch (HostedSiteDeletionPendingException ex)
            {
                pendingCount++;
                lastPendingSiteId = ex.SiteId;
                lastAttemptCount = ex.AttemptCount;
            }
        }

        if (pendingCount > 0)
        {
            throw new HostedSiteDeletionPendingException(
                lastPendingSiteId,
                lastAttemptCount,
                completedCount,
                pendingCount);
        }

        return completedCount;
    }

    private static bool HasTeamPublishRole(IReadOnlyDictionary<string, string> roles, string teamId) =>
        roles.TryGetValue(teamId, out var role)
        && (role == WebHostingRoles.Owner || role == WebHostingRoles.Editor);

    /// <summary>
    /// 这个用户能不能把网页放进这个团队空间（owner / editor，viewer 与非成员不行）。
    ///
    /// 与 <see cref="SetSharedTeamsAsync"/> 共用同一条判据：生成任务把目标空间冻结进请求时，
    /// 必须在**用户还在场**的那一刻就用同一把尺子量一次，否则要么把校验推迟到用户已经离开、
    /// 只能静默落回个人空间，要么在两处各写一套，下一次只改好其中一个。
    /// </summary>
    public async Task<bool> CanPublishIntoTeamAsync(string userId, string teamId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(teamId)) return false;
        var forbidden = await GetTeamsNotPublishableAsync(userId, [teamId], ct);
        return forbidden.Count == 0;
    }

    /// <summary>
    /// 批量判定：成员关系（GetMyWebHostingTeamRolesAsync）对整批团队只加载一次，
    /// 每个团队仍走 <see cref="HasTeamPublishRole"/> 这一条判据——单个版本也由它实现，判据只有一处。
    /// </summary>
    public async Task<IReadOnlyList<string>> GetTeamsNotPublishableAsync(
        string userId, IReadOnlyCollection<string> teamIds, CancellationToken ct = default)
    {
        var requested = teamIds.Where(t => !string.IsNullOrWhiteSpace(t)).Distinct(StringComparer.Ordinal).ToList();
        if (requested.Count == 0) return [];
        if (string.IsNullOrWhiteSpace(userId)) return requested;
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        return requested.Where(t => !HasTeamPublishRole(roles, t)).ToList();
    }

    public async Task<HostedSite?> SetSharedTeamsAsync(string siteId, string userId, List<string> teamIds, CancellationToken ct)
        => AttachDerivedFields(await SetSharedTeamsCoreAsync(siteId, userId, teamIds, false, null, ct));

    public async Task<HostedSite?> SetSharedTeamsAndGroupAsync(string siteId, string userId, List<string> teamIds, string? groupId, CancellationToken ct = default)
        => AttachDerivedFields(await SetSharedTeamsCoreAsync(siteId, userId, teamIds, true, groupId, ct));

    private async Task<HostedSite?> SetSharedTeamsCoreAsync(string siteId, string userId, List<string> teamIds,
        bool updateGroup, string? groupId, CancellationToken ct)
    {
        // 只有 owner 能改「分享到哪些团队」（分享出去是所有权动作）
        var site = await _db.HostedSites.Find(x => x.Id == siteId && x.OwnerUserId == userId).FirstOrDefaultAsync(ct);
        if (site == null) return null;

        // 角色门控：要求「我在目标团队有网页托管编辑权限（owner/editor）」才能分享进去。
        // GetMyWebHostingTeamRolesAsync 仅返回我所属团队（已含成员校验），并解析出有效角色。
        // 关键：不能用 WebHostingPermission.Can(role, …, isSiteOwner) —— 上传者本身就是站点 owner，
        // isSiteOwner=true 会短路放行，导致只读 viewer 直调 API 把自己上传的站点分享进团队（越权）。
        //
        // 不再「静默剔除」越权团队：那样会返回 200 + 空/残缺 SharedTeamIds，前端只看 HTTP 成功，
        // 会误报「投放/移动成功」而站点实际仍在个人空间。改为：请求里只要含一个我无编辑权的团队，
        // 直接抛错让 controller 返回 403。空请求（取消全部分享/退出团队空间）属合法操作，不校验。
        var requested = teamIds.Where(t => !string.IsNullOrWhiteSpace(t)).Distinct().ToList();
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        // 仅对「新增的目标团队」做编辑权校验：保留已分享团队（即便我已被降级为 viewer）属合法 no-op，
        // 移除团队也始终允许（move 对话框仅改文件夹时会把当前团队原样回传，不应 403）。
        // 只有把站点投进一个我无编辑权的新团队才需要拦截。
        var newlyAdded = requested.Where(t => !site.SharedTeamIds.Contains(t)).ToList();
        var forbidden = newlyAdded.Where(t => !HasTeamPublishRole(roles, t)).ToList();
        if (forbidden.Count > 0)
            throw new UnauthorizedAccessException("无权将网页分享到部分团队：你在这些团队是只读或非成员角色");
        var sanitized = requested;
        var added = sanitized.Except(site.SharedTeamIds).ToList();

        if (updateGroup && groupId != null)
        {
            var group = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync(ct);
            if (group == null || !sanitized.Contains(group.TeamId))
                throw new ArgumentException("分组不存在或不属于目标团队");
            if (WebPageGroupAccess.IsRestricted(group)
                && (!roles.TryGetValue(group.TeamId, out var role) || role != WebHostingRoles.Owner))
                throw new UnauthorizedAccessException("受限分组的权限同步需要团队所有者操作");
        }

        var update = Builders<HostedSite>.Update
            .Set(x => x.SharedTeamIds, sanitized)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);
        if (updateGroup) update = update.Set(x => x.GroupId, groupId);

        await _db.HostedSites.UpdateOneAsync(
            x => x.Id == siteId && x.OwnerUserId == userId,
            update,
            cancellationToken: ct);

        if (added.Count > 0)
        {
            // 活动流是提交之后的尽力而为记录，不是这次归属的一部分。
            // 让它抛出去，会把一次**已经写进库**的归属报告成失败：
            // controller 那条路给用户 500，生成任务那条路把 DestinationApplyError 记上，
            // 于是终态事件告诉用户「网页留在个人空间」，而它其实已经在团队里了。
            // 所以吞掉——但不静默（predicate-and-wiring-discipline 形状 10），留一条日志。
            try
            {
                await _teamActivity.LogForTeamsAsync(
                    added, TeamAppKey.WebHosting, userId,
                    TeamActivityAction.SiteShared, "site", site.Id, site.Title, ct);
            }
            catch (Exception activityError)
            {
                _logger.LogWarning(
                    activityError,
                    "站点已归属团队，但团队活动流留痕失败 siteId={SiteId} teams={Teams}",
                    site.Id,
                    string.Join(",", added));
            }
        }

        site.SharedTeamIds = sanitized;
        if (updateGroup) site.GroupId = groupId;
        return site;
    }

    public async Task<HostedSite> CopyToTeamAsync(string siteId, string userId, string teamId, string? groupId, CancellationToken ct)
    {
        // 只能复制自己拥有的站点（「复用个人空间的网页」是所有权动作）
        var source = await _db.HostedSites.Find(x => x.Id == siteId && x.OwnerUserId == userId).FirstOrDefaultAsync(ct);
        if (source == null)
            throw new KeyNotFoundException("站点不存在或无权限");

        // 目标团队必须有网页托管编辑权限（与 SetSharedTeamsAsync 同款门控，viewer 不可投放）
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        if (!(roles.TryGetValue(teamId, out var role)
              && (role == WebHostingRoles.Owner || role == WebHostingRoles.Editor)))
            throw new UnauthorizedAccessException("无权将网页复制到该团队：你在该团队是只读或非成员角色");

        // 分组归属（可选）：必须是目标团队下的分组，防止跨团队挂靠
        if (!string.IsNullOrWhiteSpace(groupId))
        {
            var group = await _db.WebPageGroups.Find(g => g.Id == groupId && g.TeamId == teamId).FirstOrDefaultAsync(ct);
            if (group == null)
                throw new KeyNotFoundException("目标分组不存在或不属于该团队");

            // 受限分组：任何人（含团队编辑者）往里放内容都需分组级编辑权（与 SetSiteGroup 同款门控）
            if (WebPageGroupAccess.IsRestricted(group))
            {
                var member = await _db.TeamMembers
                    .Find(m => m.TeamId == group.TeamId && m.UserId == userId)
                    .FirstOrDefaultAsync(ct);
                var myLabels = member?.Labels ?? new List<string>();
                var myGroupRole = WebPageGroupAccess.ResolveGroupRole(role, group, userId, myLabels);
                if (myGroupRole != WebHostingRoles.Owner && myGroupRole != WebHostingRoles.Editor)
                    throw new UnauthorizedAccessException("你在该受限分组没有编辑权，无法将网页复制进去");
            }
        }

        // 物理复制 COS 文件：副本与原件彻底独立（删除/重传互不影响），
        // 与 SaveSharedSiteAsync 使用相同的独立对象生命周期。
        var newSiteId = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var newFiles = new List<HostedSiteFile>();
        long totalSize = 0;
        foreach (var f in source.Files)
        {
            var copied = await TryCopyTeamAssetAsync(f, newSiteId, ct);
            if (copied == null)
            {
                _logger.LogWarning("复制站点 {SiteId} 时源文件缺失，跳过: {CosKey}", siteId, f.CosKey);
                continue;
            }
            newFiles.Add(copied);
            totalSize += copied.Size;
        }
        if (newFiles.Count == 0)
            throw new InvalidOperationException("源站点文件已不可读，无法复制");
        if (!newFiles.Any(f => string.Equals(f.Path, source.EntryFile, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("源站点入口文件缺失，无法复制");

        var copy = new HostedSite
        {
            Id = newSiteId,
            Title = source.Title,
            Description = source.Description,
            SourceType = "team-copy",
            SourceRef = source.Id,
            CosPrefix = $"web-hosting/sites/{newSiteId}/",
            EntryFile = source.EntryFile,
            SiteUrl = AppendVersion(_storage.BuildUrlForKey(_storage.BuildSiteKey(newSiteId, source.EntryFile)), now),
            Files = newFiles,
            TotalSize = totalSize,
            Tags = source.Tags.ToList(),
            CoverImageUrl = await _storage.CopyAsync(source.Id, newSiteId, source.CoverImageUrl, ct),
            WrappedAssetType = source.WrappedAssetType,
            OwnerUserId = userId,
            SharedTeamIds = new List<string> { teamId },
            GroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId,
            CreatedAt = now,
            UpdatedAt = now,
            ContentVersion = now,
            SlideNavCompatVersion = source.SlideNavCompatVersion,
        };

        await _db.HostedSites.InsertOneAsync(copy, cancellationToken: ct);
        await _teamActivity.LogForTeamsAsync(
            new List<string> { teamId }, TeamAppKey.WebHosting, userId,
            TeamActivityAction.SiteShared, "site", copy.Id, copy.Title, ct);

        _logger.LogInformation("用户 {UserId} 将站点 {SourceId} 复制进团队 {TeamId} 为新站点 {NewId}（{FileCount} 个文件, {TotalSize} bytes）",
            userId, siteId, teamId, newSiteId, newFiles.Count, totalSize);
        return AttachDerivedFields(copy)!;
    }

    // ─────────────────────────────────────────────
    // 可见性
    // ─────────────────────────────────────────────

    /// <summary>
    /// 这个用户能不能改这个站点的可见性（设为公开 / 私有）：只有站点创建者能改，团队 owner / editor 都不行。
    /// 唯一判定源：<see cref="SetVisibilityAsync"/> 与发布前私有资料确认那道闸共用，闸在记录确认之前先问这里。
    /// </summary>
    public bool CanSetVisibility(HostedSite site, string userId)
        => site.OwnerUserId == userId;

    public async Task<HostedSite?> SetVisibilityAsync(string siteId, string userId, string visibility, CancellationToken ct)
    {
        var normalized = visibility?.Trim().ToLowerInvariant();
        if (normalized != "public" && normalized != "private")
            throw new ArgumentException("visibility 必须是 public 或 private");

        var site = await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null || !CanSetVisibility(site, userId)) return null;
        if (normalized == "public" && site.Visibility != "public") await PrepareReviewHistoryAssetsAsync(siteId, userId, ct);

        var now = DateTime.UtcNow;
        var update = Builders<HostedSite>.Update
            .Set(x => x.Visibility, normalized)
            .Set(x => x.UpdatedAt, now);

        if (normalized == "public" && site.PublishedAt == null)
            update = update.Set(x => x.PublishedAt, now);

        await _db.HostedSites.UpdateOneAsync(x => x.Id == siteId, update, cancellationToken: ct);
        return AttachDerivedFields(await _db.HostedSites.Find(x => x.Id == siteId).FirstOrDefaultAsync(ct));
    }

    public async Task<List<HostedSite>> ListPublicByUserIdAsync(string ownerUserId, int limit, CancellationToken ct)
    {
        if (limit <= 0 || limit > 200) limit = 60;
        return AttachDerivedFields(await _db.HostedSites
            .Find(x => x.OwnerUserId == ownerUserId && x.Visibility == "public")
            .Sort(Builders<HostedSite>.Sort.Descending(x => x.PublishedAt).Descending(x => x.UpdatedAt))
            .Limit(limit)
            .ToListAsync(ct));
    }

    public async Task<List<HostedSite>> ListAllByUserIdAsync(string ownerUserId, int limit, CancellationToken ct)
    {
        if (limit <= 0 || limit > 200) limit = 60;
        return AttachDerivedFields(await _db.HostedSites
            .Find(x => x.OwnerUserId == ownerUserId)
            .Sort(Builders<HostedSite>.Sort.Descending(x => x.UpdatedAt))
            .Limit(limit)
            .ToListAsync(ct));
    }

    // ─────────────────────────────────────────────
    // 分享
    // ─────────────────────────────────────────────

    /// <summary>无分享权限时给人读的那句话；分享服务与控制器预检共用，两处报同一句。</summary>
    public const string NoSharePermissionMessage = "包含无分享权限或非团队的站点";

    /// <summary>
    /// 这个用户能不能为这些站点建分享链接：每一个站点都要有 CreateShare 权限（站点创建者 / 团队 owner / editor），
    /// viewer、非成员、不存在的站点一律不行。唯一判定源：<see cref="CreateShareWithReuseInfoAsync"/> 与
    /// 发布前私有资料确认那道闸（核查接口与分享前的确认记录）共用。
    /// </summary>
    public async Task<bool> CanCreateShareAsync(IReadOnlyCollection<string> siteIds, string userId, CancellationToken ct = default)
    {
        if (siteIds.Count == 0) return false;
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId, ct);
        var fbShare = Builders<HostedSite>.Filter;
        var shareSites = await _db.HostedSites.Find(fbShare.In(x => x.Id, siteIds)).ToListAsync(ct);
        var sharableIds = shareSites.Where(s =>
        {
            var isOwner = s.OwnerUserId == userId;
            var role = WebHostingPermission.ResolveSiteRole(isOwner, s.SharedTeamIds, roles);
            return WebHostingPermission.Can(role, WebHostingAction.CreateShare, isOwner);
        }).Select(s => s.Id).ToHashSet();
        return siteIds.All(sharableIds.Contains);
    }

    public async Task<WebPageShareLink> CreateShareAsync(
        string userId, string displayName,
        string? siteId, List<string>? siteIds, string shareType,
        string? title, string? description,
        string? password, int expiresInDays,
        CancellationToken ct = default,
        string purpose = "share",
        bool forceNew = false,
        string visibility = "owner-only",
        bool allocateShortLink = false,
        List<string>? askSuggestedQuestions = null)
        => (await CreateShareWithReuseInfoAsync(userId, displayName, siteId, siteIds, shareType,
            title, description, password, expiresInDays, ct, purpose, forceNew, visibility,
            allocateShortLink, askSuggestedQuestions)).Link;

    /// <summary>
    /// 与 <see cref="CreateShareAsync"/> 同一条路径，另外告诉调用方**这次有没有真的写下什么**。
    ///
    /// 为什么透出的是「复用且一个字没改」而不是单纯的「复用了」：接入台的日额度是「先占坑、
    /// 幂等命中就退还」，判据是响应里的 deduplicated。而复用这条路**不是只读的** —— 它会把
    /// 有效期刷成本次所选、必要时改密码/标题，并往 RenewalHistory 里追一条续期审计。
    /// 把这些都报成「没有副作用」，等于让同一个键无限次续期、无限撑大那条审计数组而不扣额度。
    /// 所以只有 ups 为空（真的一个字段都没动）才算幂等命中。
    /// </summary>
    /// <summary>
    /// 复用一条分享链时，「有效期到底算不算变了」—— 唯一判定源。
    ///
    /// 这一步真正要回答的是：**这是同一次请求的重试，还是又一次新的请求？**
    /// 绝对时刻直接判等答不了（重试也差几毫秒，于是永远说「变了」）；只比「要的天数」也答不了
    /// （六天前建的 7 天链接遇上今天的「我要 7 天」，天数一样却明天就过期）。
    /// 没有请求键时，能分开这两件事的只有**时间距离**：重试是秒级的，新请求不是。
    ///
    /// 容差取五分钟：这个系统里的重试都在秒级，而差到分钟以上的那次，把有效期刷成本次所选
    /// 才是调用方要的。真正的解法是给这个工具一个 clientRequestId（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md 边界 7）。
    /// </summary>
    internal static bool ExpiryMeaningfullyChanged(DateTime? current, DateTime? requested)
    {
        if (current is null || requested is null) return current != requested; // 永久 ⇄ 有期限，是真的变了
        return (requested.Value - current.Value).Duration() > TimeSpan.FromMinutes(5);
    }

    public async Task<(WebPageShareLink Link, bool ReusedWithoutChange)> CreateShareWithReuseInfoAsync(
        string userId, string displayName,
        string? siteId, List<string>? siteIds, string shareType,
        string? title, string? description,
        string? password, int expiresInDays,
        CancellationToken ct = default,
        string purpose = "share",
        bool forceNew = false,
        string visibility = "owner-only",
        bool allocateShortLink = false,
        List<string>? askSuggestedQuestions = null)
        => await CreateShareCoreAsync(userId, displayName, siteId, siteIds, shareType, title, description,
            password, expiresInDays, ct, purpose, forceNew, visibility, allocateShortLink, askSuggestedQuestions);

    public async Task<WebPageShareLink> CreateCollectionShareAsync(string userId, string displayName,
        HostedCollectionSnapshot snapshot, string? title, string? description, string? password,
        int expiresInDays, string visibility, CancellationToken ct = default)
        => (await CreateShareCoreAsync(userId, displayName, null, snapshot.SiteIds, "collection", title, description,
            password, expiresInDays, ct, "share", true, visibility, false, null, snapshot)).Link;

    public async Task<WebPageShareLink> CreateFixedRevisionShareAsync(string userId, string displayName,
        string siteId, HostedSiteFixedRevision revision, string? title, string? description,
        string? password, TimeSpan validity, string visibility, CancellationToken ct = default)
        => (await CreateShareCoreAsync(userId, displayName, siteId, null, "single", title, description,
            password, 0, ct, "share", true, visibility, fixedRevision: revision, fixedValidity: validity)).Link;

    private async Task<(WebPageShareLink Link, bool ReusedWithoutChange)> CreateShareCoreAsync(
        string userId, string displayName,
        string? siteId, List<string>? siteIds, string shareType,
        string? title, string? description,
        string? password, int expiresInDays,
        CancellationToken ct = default,
        string purpose = "share",
        bool forceNew = false,
        string visibility = "owner-only",
        bool allocateShortLink = false,
        List<string>? askSuggestedQuestions = null, HostedCollectionSnapshot? collectionSnapshot = null,
        HostedSiteFixedRevision? fixedRevision = null, TimeSpan? fixedValidity = null)
    {
        // 开场问题保持三态：null（调用方没提这茬）不动存量值，非 null（含空数组）按用户本次所选落库。
        //
        // 这里限的是 MaxDisplay 而不是 MaxLibrary：分享挑的这份**就是面板要显示的那一份**，
        // 存得比能显示的多，多出来的到了面板一样看不见——又是一次静默丢弃。
        // 题库（候选池）才用 MaxLibrary，两者别搞混。
        var effAskQuestions = askSuggestedQuestions == null
            ? null
            : AskOpeningQuestions.Normalize(askSuggestedQuestions, AskOpeningQuestions.MaxDisplay);

        // 规范化 visibility 入参（白名单），缺省回退 owner-only
        var normalizedVisibility = visibility?.ToLowerInvariant() switch
        {
            "public" => "public",
            "logged-in" => "logged-in",
            _ => "owner-only",
        };
        var allIds = shareType == "collection" ? (siteIds ?? new()) : new List<string>();
        if (shareType != "collection")
        {
            if (string.IsNullOrWhiteSpace(siteId))
                throw new ArgumentException("单站点分享需提供 siteId");
            allIds = new List<string> { siteId };
        }

        if (allIds.Count == 0)
            throw new ArgumentException("至少选择一个站点");

        // 角色门控：editor / owner / 站点创建者可建分享链接；viewer 与非成员拒绝。
        // 所有目标站点都必须有 CreateShare 权限，否则整笔拒绝（与原「全部可访问才放行」一致）。
        if (!await CanCreateShareAsync(allIds, userId, ct))
            throw new UnauthorizedAccessException(NoSharePermissionMessage);
        if (normalizedVisibility != "owner-only" && fixedRevision == null)
            foreach (var target in allIds) await PrepareReviewHistoryAssetsAsync(target, userId, ct);

        // 复用优先（服务端唯一判定，不依赖前端列表/分页，杜绝"链接数 > 分页上限后去重失效"）：
        // 同用户 + 同站点/合集 + 同访问级别 + 未吊销的链接直接复用，避免无限创建；
        // 复用时把有效期刷新为本次所选窗口，保证返回链接的寿命恰好等于用户本次所选
        // （既不会因旧链接即将过期而"开盖即废"，也不会超出所选窗口而绕过有效期管控）。
        // Purpose 隔离：visit（站点访问便捷链）与 share（用户分享）是两个独立池，
        // 复用判定按 Purpose 严格分流——访问流程绝不会匹配/篡改用户主动创建的限期分享。
        // 旧记录无 Purpose 字段（Mongo 中缺字段），按 share 对待：Ne("visit") 能命中缺字段文档。
        var effShareType = shareType ?? "single";
        var effPurpose = string.IsNullOrWhiteSpace(purpose) ? "share" : purpose;
        var wantAccess = string.IsNullOrWhiteSpace(password) ? "public" : "password";
        var wantPassword = string.IsNullOrWhiteSpace(password) ? null : password.Trim();
        var nowUtc = DateTime.UtcNow;
        var newExpiresAt = fixedValidity is { } validity ? nowUtc.Add(validity)
            : expiresInDays > 0 ? nowUtc.AddDays(expiresInDays) : (DateTime?)null;
        // visit 链恒 public；其余按调用方传入的 visibility（已在方法开头 normalize）
        var effVisibility = effPurpose == "visit" ? "public" : normalizedVisibility;
        var cdsApproval = fixedRevision?.CdsApproval;
        if (cdsApproval != null)
        {
            var recorded = await _db.WebPageShareLinks.Find(row => row.Id == cdsApproval.Id).FirstOrDefaultAsync(ct);
            if (recorded != null) return (VerifyCdsShareReplay(recorded), true);
        }

        // forceNew=true（PR 2026-05-28 起，用户在分享面板显式点新建）：跳过复用直接新建。
        // visit 便捷链恒走复用路径（避免每次进入页面都创建一条便捷链污染列表）。
        WebPageShareLink? reusable = null;
        if (!forceNew || effPurpose == "visit")
        {
            var fb = Builders<WebPageShareLink>.Filter;
            var reuseFilter = fb.Eq(x => x.CreatedBy, userId)
                & fb.Eq(x => x.FixedRevision, null)
                & fb.Eq(x => x.IsRevoked, false)
                & fb.Eq(x => x.AccessLevel, wantAccess)
                // Visibility 必须进 reuse key（PR #685 Bugbot High / Codex P2）：
                // 否则请求 public 却复用到旧的 owner-only 链接，reuse 路径又不更新 Visibility，
                // 导致工作流自动分享(visibility=public)返回 owner-only token → 外部访问 403。
                // 空 Visibility（legacy）按 public 兼容，与 effVisibility=public 时一并匹配。
                & (effVisibility == "public"
                    ? (fb.Eq(x => x.Visibility, "public") | fb.Eq(x => x.Visibility, "") | fb.Eq(x => x.Visibility, (string?)null))
                    : fb.Eq(x => x.Visibility, effVisibility))
                & (effShareType == "collection"
                    ? fb.Eq(x => x.ShareType, "collection")
                    : fb.Eq(x => x.ShareType, effShareType) & fb.Eq(x => x.SiteId, siteId))
                & (effPurpose == "visit"
                    ? fb.Eq(x => x.Purpose, "visit")
                    : fb.Ne(x => x.Purpose, "visit"));
            if (effPurpose != "visit")
            {
                // 已过期的用户分享不得复用，否则覆盖 ExpiresAt 会"复活"旧 token，
                // 持有过期 URL 的人凭旧链接重新获得访问权——必须新建（换新 token）。
                // visit 便捷链例外：它的产品语义是公开永久，历史误写过期时间的旧 token
                // 要能在下一次访问动作中被原 token 自愈，而不是换新 token 让旧链接继续失效。
                reuseFilter &= (fb.Eq(x => x.ExpiresAt, (DateTime?)null) | fb.Gt(x => x.ExpiresAt, nowUtc));
            }

            var reuseCandidates = await _db.WebPageShareLinks.Find(reuseFilter)
                .SortByDescending(x => x.CreatedAt).ToListAsync(ct);

            if (effShareType == "collection")
            {
                var want = allIds.OrderBy(s => s).ToList();
                reusable = reuseCandidates.FirstOrDefault(s =>
                {
                    var have = (s.SiteIds ?? new List<string>()).OrderBy(v => v).ToList();
                    return have.Count == want.Count && have.SequenceEqual(want);
                });
            }
            else
            {
                reusable = reuseCandidates.FirstOrDefault();
            }
        }

        // 标题/描述在复用与新建两条路径上必须一致，且复用时也要刷新——
        // 否则站点改名或调用方传了新 title/description 后，ViewShareAsync 仍渲染旧值。
        var shareTitle = title?.Trim();
        if (string.IsNullOrWhiteSpace(shareTitle))
        {
            var firstSite = await _db.HostedSites.Find(x => x.Id == allIds[0])
                .Project(Builders<HostedSite>.Projection.Expression(s => s.Title))
                .FirstOrDefaultAsync(ct);
            // 不再加「{用户} 分享给你的」前缀，直接用站点名/合集名作为标题
            shareTitle = shareType == "collection"
                ? $"{allIds.Count} 个站点合集"
                : (firstSite ?? "站点");
        }
        var effDescription = description?.Trim();

        if (reusable is { } reuse)
        {
            // 复用时把有效期 + 密码 + 标题/描述刷新为本次请求/最新值（单链接模型下
            // "改密码=轮换"）：否则用户重设新密码却被静默丢弃、旧密码仍可用——既是展示
            // 错误也是安全隐患；标题/描述不刷新则站点改名后展示陈旧元数据。
            var ups = new List<UpdateDefinition<WebPageShareLink>>();
            // 保留 mutate 前的 ExpiresAt，供下方审计 RenewalHistory.OldExpiresAt 使用
            var oldExpiresAtForAudit = reuse.ExpiresAt;
            // 有效期这一步要回答的其实是：**这是同一次请求的重试，还是又一次新的请求？**
            //
            // 拿绝对时刻直接判等答不了：ExpiresAt = 当时那一刻 + 天数，同一个请求重试一次算出来
            // 必然差几毫秒，于是**永远**得出「变了」—— 幂等重试每次刷一遍有效期、追一条续期审计，
            // 并且把「这次没产生副作用」这个信号彻底废掉（网关据它退额度）。
            // 反过来只比「要的天数」也答不了：一条六天前建的 7 天链接，遇上今天这次「我要 7 天」，
            // 天数一样却被判成没变 —— 调用方以为拿到七天，实际那条明天就过期。
            //
            // 没有请求键的时候，能区分这两件事的只有**时间距离**：重试是秒级的，新请求不是。
            // 所以判据是「新算出来的到期时刻，和它现在的到期时刻差得远不远」——
            // 秒级的差算同一件事，几天的差就是又一次新请求。
            // 真正的解法是给这个工具一个 clientRequestId（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md 边界 7），
            // 那之前，这条时间距离是唯一说得清的判据。
            var expiryChanged = ExpiryMeaningfullyChanged(reuse.ExpiresAt, newExpiresAt);
            if (expiryChanged)
            {
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.ExpiresAt, newExpiresAt));
                reuse.ExpiresAt = newExpiresAt;
            }
            if (wantAccess == "password" && reuse.Password != wantPassword)
            {
                // 密码变更：明文（去重 + 展示给分享者）+ Hash/Salt（校验）一并刷新
                var h = _sharePwd.Hash(wantPassword!);
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.Password, wantPassword));
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.PasswordHash, h.Hash));
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.PasswordSalt, h.Salt));
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.RecentAttempts, new List<DateTime>()));
                reuse.Password = wantPassword;
                reuse.PasswordHash = h.Hash;
                reuse.PasswordSalt = h.Salt;
                reuse.RecentAttempts = new List<DateTime>();
            }
            if (reuse.Title != shareTitle)
            {
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.Title, shareTitle));
                reuse.Title = shareTitle;
            }
            if (reuse.Description != effDescription)
            {
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.Description, effDescription));
                reuse.Description = effDescription;
            }
            // 开场问题与标题/密码同理：用户这次挑了新的一组，却因为命中复用而被静默丢弃，
            // 就是"设了没生效"。null 表示本次调用没碰这个字段，保持原值不动。
            if (effAskQuestions != null && !AskQuestionsEqual(reuse.AskSuggestedQuestions, effAskQuestions))
            {
                ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.AskSuggestedQuestions, effAskQuestions));
                reuse.AskSuggestedQuestions = effAskQuestions;
            }
            // 复用即视为续期事件 —— 写一条审计记录，便于事后排查"为什么过期时间变了"
            // 审计跟着「有没有真的改」走，不跟着「算出来的时刻不一样」走 —— 否则每次幂等
            // 重试都往 RenewalHistory 里追一条，这个数组会被无限撑大。
            if (ups.Count > 0)
            {
                var renewEvent = new ShareRenewalEvent
                {
                    Action = "reused",
                    ByUserId = userId,
                    OldExpiresAt = oldExpiresAtForAudit,
                    // 记的是这条链接**现在**的到期时刻。没改有效期时它就等于旧值 ——
                    // 写 newExpiresAt 会在审计里留下一个从未生效过的时刻，比不记还误导。
                    NewExpiresAt = reuse.ExpiresAt,
                    Note = expiryChanged
                        ? $"create-share reused link, ExpiresAt {oldExpiresAtForAudit?.ToString("o") ?? "null"} -> {reuse.ExpiresAt?.ToString("o") ?? "null"}"
                        : "create-share reused link (metadata refreshed, expiry unchanged)",
                };
                ups.Add(Builders<WebPageShareLink>.Update.Push(x => x.RenewalHistory, renewEvent));
                reuse.RenewalHistory ??= new List<ShareRenewalEvent>();
                reuse.RenewalHistory.Add(renewEvent);
            }

            if (ups.Count > 0)
            {
                await _db.WebPageShareLinks.UpdateOneAsync(
                    x => x.Id == reuse.Id,
                    Builders<WebPageShareLink>.Update.Combine(ups),
                    cancellationToken: ct);
            }
            // 复用旧分享时若用户本次显式要数字短链、而旧链还没分配过 seq，则补分配
            // （AllocateAsync 幂等：已有则返回原 seq，不会重复占号）。
            if (allocateShortLink && reuse.Purpose != "visit" && reuse.ShortSeq <= 0)
                await TryAllocateShortSeqAsync(reuse, ct);
            _logger.LogInformation("用户 {UserId} 复用站点分享 {ShareId}, type={Type}",
                userId, reuse.Id, reuse.ShareType);
            // ups 为空 = 复用且一个字段都没动，这才是真正的幂等命中；
            // 只要写了（哪怕只是刷新有效期 + 追一条续期审计），这次就是有副作用的，额度照扣。
            return (reuse, ups.Count == 0);
        }

        // 新分享：同时写明文（去重 + 展示给分享者）和 Hash/Salt（校验主路径）
        // effVisibility 已在 reuse 块前声明（visit 恒 public，其余按 normalizedVisibility）
        var pwdHash = wantPassword != null ? (SharePasswordHash?)_sharePwd.Hash(wantPassword) : null;
        var share = new WebPageShareLink
        {
            CollectionSnapshot = collectionSnapshot,
            FixedRevision = fixedRevision,
            SiteId = shareType != "collection" ? siteId : null,
            SiteIds = allIds,
            ShareType = shareType ?? "single",
            Purpose = effPurpose,
            Title = shareTitle,
            Description = effDescription,
            AccessLevel = wantAccess,
            Password = fixedRevision == null ? wantPassword : null,
            PasswordHash = pwdHash?.Hash,
            PasswordSalt = pwdHash?.Salt,
            ExpiresAt = newExpiresAt,
            // 记下「要的是多少天」：下次同一个键重试时，判「是不是同一件事」比的是这个，
            // 不是算出来的绝对时刻（那个每次都不一样）。
            Visibility = effVisibility,
            // 保持 null（而不是 new List）当"没选过" —— 读取侧据此继承站点题库
            AskSuggestedQuestions = effAskQuestions,
            CreatedBy = userId,
            CreatedByName = displayName,
            RenewalHistory = new List<ShareRenewalEvent>
            {
                new()
                {
                    Action = "created",
                    ByUserId = userId,
                    NewExpiresAt = newExpiresAt,
                    Note = forceNew ? "force-new create" : "create",
                },
            },
        };

        if (cdsApproval != null) share.Id = cdsApproval.Id;
        try
        {
            await _db.WebPageShareLinks.InsertOneAsync(share, cancellationToken: ct);
        }
        catch (MongoWriteException ex) when (cdsApproval != null && ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            var recorded = await _db.WebPageShareLinks.Find(row => row.Id == cdsApproval.Id).FirstOrDefaultAsync(ct);
            if (recorded == null) throw;
            return (VerifyCdsShareReplay(recorded), true);
        }

        // 数字短链 /s/{seq} 改为「按需懒分配」（2026-06-11）：用户意图里没有短链就不强制
        // 生成，否则 short_links 集合被每条分享污染、管理员页面冒出几百条用户从没要过的短链。
        // 默认创建的分享 ShortSeq=0，对外只用不可枚举的 /s/wp/{token} 长链即可独立访问
        // （ViewShareAsync 直接按 token 查 WebPageShareLink，不依赖 short_links）。
        // 仅当调用方显式 allocateShortLink=true（用户在分享面板主动选「数字短链」或事后点
        // 「生成数字短链」）才分配 seq。
        // visit 便捷链恒不分配：/api/short-links/{seq} 匿名且可枚举，给 visit 链分配 seq
        // 会让攻击者枚举数字即可访问从未被主动分享的私有站点。
        if (effPurpose != "visit" && allocateShortLink)
            await TryAllocateShortSeqAsync(share, ct);

        _logger.LogInformation("用户 {UserId} 创建站点分享 {ShareId}, type={Type}, shortSeq={Seq}",
            userId, share.Id, share.ShareType, share.ShortSeq);

        return (share, false);

        WebPageShareLink VerifyCdsShareReplay(WebPageShareLink recorded)
        {
            if (recorded.CreatedBy != userId || recorded.SiteId != siteId || recorded.IsRevoked || recorded.ExpiresAt <= DateTime.UtcNow
                || recorded.AccessLevel != wantAccess || recorded.Visibility != effVisibility || recorded.FixedRevision?.CdsApproval != cdsApproval
                || recorded.FixedRevision?.RevisionId != fixedRevision?.RevisionId
                || recorded.FixedRevision?.PackageFingerprint != fixedRevision?.PackageFingerprint
                || (wantPassword != null && (recorded.PasswordHash == null || recorded.PasswordSalt == null
                    || !_sharePwd.Verify(wantPassword, recorded.PasswordHash, recorded.PasswordSalt))))
                throw new InvalidOperationException("这条 CDS 确认已变更或链接已失效");
            return recorded;
        }
    }

    /// <summary>
    /// 为指定分享按需分配统一短链 Seq（/s/{seq}），并回写 ShortSeq。
    /// AllocateAsync 幂等（同一 token 已有则返回原 seq）；失败不抛出，只记日志——
    /// 因为分享主路径不依赖 short_links，用户仍可用 /s/wp/{token} 长链访问。
    /// </summary>
    private async Task TryAllocateShortSeqAsync(WebPageShareLink share, CancellationToken ct)
    {
        try
        {
            var seq = await _shortLinks.AllocateAsync(ShortLinkTargetTypes.WebPage, share.Token, ct);
            await _db.WebPageShareLinks.UpdateOneAsync(
                x => x.Id == share.Id,
                Builders<WebPageShareLink>.Update.Set(x => x.ShortSeq, seq),
                cancellationToken: ct);
            share.ShortSeq = seq;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "为分享 {ShareId} 分配短链失败，将仅提供长链 /s/wp/{Token}", share.Id, share.Token);
        }
    }

    /// <summary>
    /// 事后为某条已存在的分享分配数字短链（用户在分享面板点「生成数字短链」时调用）。
    /// 返回分配后的 ShortSeq（&gt;0 成功）；找不到 / 无权 / visit 链返回 0 或抛权限异常。
    /// </summary>
    public async Task<long> EnsureShortLinkAsync(string userId, string shareId, CancellationToken ct = default)
    {
        var share = await _db.WebPageShareLinks.Find(x => x.Id == shareId).FirstOrDefaultAsync(ct);
        if (share == null)
            throw new KeyNotFoundException("分享不存在");
        if (share.CreatedBy != userId)
            throw new UnauthorizedAccessException("只能为自己创建的分享生成短链");
        if (share.Purpose == "visit")
            throw new InvalidOperationException("访问便捷链不支持数字短链");
        if (share.ShortSeq > 0)
            return share.ShortSeq; // 已有则幂等返回
        await TryAllocateShortSeqAsync(share, ct);
        return share.ShortSeq;
    }

    public async Task<List<WebPageShareLink>> ListSharesAsync(
        string userId, CancellationToken ct, bool includeRevoked = false, string? siteId = null)
    {
        // 排除 visit 便捷链（自动创建，非用户主动分享，不应污染分享管理列表）；
        // 时间过滤：未设过期 / 未过期 / 过期 ≤ 7 天（宽限期，允许续期，避免链接突然失效）；
        // 过期 > 7 天的链接保留 DB 行用于审计 (diagnostics)，但不返回给用户列表。
        //
        // 已撤销链接：默认仍然排除（既有调用方行为不变）。includeRevoked=true 时一并返回——
        // 撤销不可逆，可「哪条被撤了、什么时候撤的」是用户要查的历史，
        // 从列表里直接消失等于这段历史无处可查。撤销的链接不受 7 天宽限窗约束：
        // 它的时间锚点是 RevokedAt 不是 ExpiresAt，用过期窗去筛会把刚撤的也筛掉。
        var graceCutoff = ShareRenewPolicy.GraceCutoff(DateTime.UtcNow);
        var fb = Builders<WebPageShareLink>.Filter;
        var liveWindow = fb.Eq(x => x.IsRevoked, false)
            & (fb.Eq(x => x.ExpiresAt, (DateTime?)null) | fb.Gt(x => x.ExpiresAt, graceCutoff));
        var filter = fb.Eq(x => x.CreatedBy, userId)
            & fb.Ne(x => x.Purpose, "visit")
            & (includeRevoked
                ? liveWindow | fb.Eq(x => x.IsRevoked, true)
                : liveWindow);

        // 指定站点时把过滤下推到库里。下面那个 Limit(100) 是全局按时间排的：调用方想问
        // 「这个站点有没有活着的链接」，却只拿到最近 100 条里碰巧属于它的那些——一旦它的
        // 链接落在窗口外，调用方会判成「没有」，然后 forceNew 再建一条。表现是每次都多出
        // 一条重复链接，而卡片上还显示未分享。两个字段都要认（存量单站点分享只写 SiteId）。
        if (!string.IsNullOrWhiteSpace(siteId))
            filter &= fb.Eq(x => x.SiteId, siteId) | fb.AnyEq(x => x.SiteIds, siteId);

        var items = await _db.WebPageShareLinks
            .Find(filter)
            .SortByDescending(x => x.CreatedAt)
            .Limit(100)
            .ToListAsync(ct);

        // 异步刷新 UniqueIpCount 缓存（仅当 ViewCount 与缓存严重偏离时）
        // 不阻塞列表返回主路径；后续可独立做后台聚合任务
        await RefreshUniqueIpCacheAsync(items, ct);
        return items;
    }

    /// <summary>
    /// 对一批分享链接刷新 UniqueIpCount 缓存。
    /// 仅当 ViewCount > UniqueIpCount + 5（缓存严重落后）时才走聚合，避免对静态数据反复打 ShareViewLogs。
    /// </summary>
    private async Task RefreshUniqueIpCacheAsync(List<WebPageShareLink> shares, CancellationToken ct)
    {
        var stale = shares.Where(s => s.ViewCount > s.UniqueIpCount + 5 && s.ViewCount > 0).ToList();
        if (stale.Count == 0) return;

        foreach (var share in stale)
        {
            try
            {
                var fb = Builders<ShareViewLog>.Filter;
                var distinctIps = await _db.ShareViewLogs
                    .Distinct<string>("IpAddress",
                        fb.Eq(x => x.ShareId, share.Id) & fb.Ne(x => x.IpAddress, null),
                        cancellationToken: ct)
                    .ToListAsync(ct);
                var uniqueCount = distinctIps.Count(s => !string.IsNullOrWhiteSpace(s));
                if (uniqueCount != share.UniqueIpCount)
                {
                    await _db.WebPageShareLinks.UpdateOneAsync(
                        x => x.Id == share.Id,
                        Builders<WebPageShareLink>.Update.Set(x => x.UniqueIpCount, uniqueCount),
                        cancellationToken: ct);
                    share.UniqueIpCount = uniqueCount;
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "刷新 UniqueIpCount 失败: share={ShareId}", share.Id);
            }
        }
    }

    public async Task<Dictionary<string, string>> GetTitlesByIdsAsync(IEnumerable<string> siteIds, CancellationToken ct)
    {
        var ids = siteIds.Distinct().ToList();
        if (ids.Count == 0) return new Dictionary<string, string>();

        // 只投影 Id + Title：分享列表一次可能问 100 个站点，把整份 Files 清单拉回来纯属浪费
        var docs = await _db.HostedSites
            .Find(x => ids.Contains(x.Id))
            .Project(x => new { x.Id, x.Title })
            .ToListAsync(ct);

        return docs.ToDictionary(x => x.Id, x => x.Title ?? string.Empty);
    }

    public async Task<bool> RevokeShareAsync(string shareId, string userId, string? reason, CancellationToken ct)
    {
        // 盖上撤销时刻：分享管理面板的已撤销一层要显示「8 月 11 日撤销」。
        // 没有这个字段就只能拿 CreatedAt 顶替，那是创建时间不是撤销时间，会直接误导人。
        //
        // 过滤器必须带上「还没撤销」：这两个字段在面板上被当作**撤销这件事的历史记录**读，
        // 而 DELETE 会被重发——网关超时后客户端重试、两个标签页同时点撤销都算。原先的
        // 过滤器照样匹配一条已撤销的链接，于是第二次调用把撤销时刻改成"现在"，
        // 不带 reason 的那次还会把第一次写下的理由抹成 null。第一笔审计是唯一那笔，
        // 之后的重发只该是空操作。`$ne: true` 同时认得下缺这个字段的存量文档。
        var result = await _db.WebPageShareLinks.UpdateOneAsync(
            x => x.Id == shareId && x.CreatedBy == userId && x.IsRevoked != true,
            Builders<WebPageShareLink>.Update
                .Set(x => x.IsRevoked, true)
                .Set(x => x.RevokedAt, DateTime.UtcNow)
                .Set(x => x.RevokedReason, string.IsNullOrWhiteSpace(reason) ? null : reason.Trim()),
            cancellationToken: ct);
        if (result.MatchedCount > 0) return true;

        // 一条都没匹配上有两种可能：这条不是他的 / 不存在（该回 false，端点转 404），
        // 或者他已经撤销过了（该回 true——用户要的结果已经达成，重试不该看到报错）。
        // 分不清就会把「重试成功」显示成失败，用户以为没撤销掉，再点一次。
        return await _db.WebPageShareLinks
            .Find(x => x.Id == shareId && x.CreatedBy == userId)
            .AnyAsync(ct);
    }

    /// <summary>
    /// 分享 Visibility 校验（防盗：owner-only / logged-in / public）。
    /// 抽成独立方法供 ViewShareAsync + SaveSharedSiteAsync 共享，避免 /save 端点绕过 /view 防盗。
    /// 返回 null 表示通过；返回 tuple 时调用方应 short-circuit。
    /// owner-only 合集分享时按【每个目标站点】单独校验，避免跨团队成员越权拿到非己团队站点。
    /// </summary>
    private async Task<(string Error, int HttpStatus, string ErrorCode)?> EnforceShareVisibilityAsync(
        WebPageShareLink share, string? viewerUserId, CancellationToken ct)
    {
        if (share.CollectionId != null)
        {
            var collection = await _db.HostedCollections.Find(x => x.Id == share.CollectionId).FirstOrDefaultAsync(ct);
            if (!HostedCollectionRules.AllowsShare(collection, share))
                return ("此合集分享已停止，请联系分享者获取新链接", 404, "not_found");
        }

        if (share.CollectionSnapshot is { } collectionSnapshot) {
            var activeCollection = await _db.Database.GetCollection<HostedDocumentCollection>("hosted_document_collections")
                .Find(c => c.Id == collectionSnapshot.CollectionId && c.DissolvedAt == null).FirstOrDefaultAsync(ct);
            if (activeCollection == null || collectionSnapshot.ShareGeneration != activeCollection.ShareGeneration) return ("此合集分享已失效", 404, "not_found");
            if (!HostedCollectionPolicy.AudienceAllows(collectionSnapshot, viewerUserId, share.CreatedBy))
                return ("此链接仅限指定成员访问", 403, "visibility_denied");
        }

        // 旧记录 / visit 链 / 默认 public 都识别为可公开访问（不阻断历史链路）
        var effVisibility = string.IsNullOrEmpty(share.Visibility) ? "public" : share.Visibility;

        if (effVisibility == "owner-only")
        {
            if (string.IsNullOrEmpty(viewerUserId))
                return ("此链接仅限创建者访问，请登录后再试", 403, "visibility_denied");

            // 创建者本人直接通过
            if (viewerUserId == share.CreatedBy) return null;

            // 团队成员：每个目标站点都要单独验证（合集场景防跨团队越权）
            // 复制成新 list 再 Insert，避免原地 mutate share.SiteIds 污染下游读取（PR #685 Bugbot Low）
            var ownerCheckIds = new List<string>(share.SiteIds ?? new List<string>());
            if (share.SiteId != null && !ownerCheckIds.Contains(share.SiteId))
                ownerCheckIds.Insert(0, share.SiteId);
            var targetSites = await _db.HostedSites.Find(x => ownerCheckIds.Contains(x.Id)).ToListAsync(ct);
            var myRoles = await _teams.GetMyWebHostingTeamRolesAsync(viewerUserId, ct);
            var allAuthorized = targetSites.All(s =>
                s.OwnerUserId == viewerUserId
                || (s.SharedTeamIds ?? new List<string>()).Any(tid => myRoles.ContainsKey(tid)));

            if (!allAuthorized)
                return ("此链接含一个或多个你无权访问的站点", 403, "visibility_denied");
            return null;
        }

        if (effVisibility == "logged-in")
        {
            if (string.IsNullOrEmpty(viewerUserId))
                return ("此链接需要登录后访问", 403, "visibility_denied");
            return null;
        }

        // "public": 任何人通过；密码校验由 EnforceShareAccessAsync 单独处理
        return null;
    }

    /// <summary>
    /// 团队内部人判定：登录用户对分享指向的全部站点都具备成员关系
    /// （分享创建者本人 / 站点创建者 / 站点已共享到我所在的团队）。
    /// 合集分享按「全部站点」判定，防止混入他团队站点时被部分成员免密带过。
    /// </summary>
    private async Task<bool> IsTeamInsiderForShareAsync(WebPageShareLink share, string viewerUserId, CancellationToken ct)
    {
        if (share.CreatedBy == viewerUserId) return true;

        var targetIds = new List<string>(share.SiteIds ?? new List<string>());
        if (share.SiteId != null && !targetIds.Contains(share.SiteId))
            targetIds.Insert(0, share.SiteId);
        if (targetIds.Count == 0) return false;

        var sites = await _db.HostedSites.Find(x => targetIds.Contains(x.Id)).ToListAsync(ct);
        if (sites.Count == 0) return false;

        var myTeamIds = await _teams.GetMyTeamIdsAsync(viewerUserId, ct);
        return sites.All(s =>
            s.OwnerUserId == viewerUserId
            || (s.SharedTeamIds ?? new List<string>()).Any(myTeamIds.Contains));
    }

    /// <summary>
    /// 分享访问统一关卡：滑动窗口速率限制 + Hash 优先校验 + 持久化窗口状态。
    /// 返回 null 表示通过；返回 tuple 时调用方应直接 short-circuit 用对应 HttpStatus 回客户端。
    /// 不绑定 IP：容器反代下 IP 不可靠，NAT 局域网下会一锅端 —— 改按 shareLink 全局限速。
    /// 团队成员免密：登录用户若是分享目标站点的团队内部人（IsTeamInsiderForShareAsync），
    /// 视同内部访问直接放行密码门控；外部访客（未登录 / 非成员）仍需密码。
    /// </summary>
    private async Task<(string Error, int HttpStatus, int? RetryAfter)?> EnforceShareAccessAsync(
        WebPageShareLink share, string? password, string? viewerUserId, CancellationToken ct)
    {
        if (share.AccessLevel != "password") return null;

        if (!string.IsNullOrEmpty(viewerUserId) && await IsTeamInsiderForShareAsync(share, viewerUserId, ct))
            return null;

        var rl = _sharePwd.CheckRateLimit(share.RecentAttempts);
        if (!rl.Allowed)
        {
            // 即使被拒，也把过期条目清掉一并写回，避免列表无限膨胀
            await _db.WebPageShareLinks.UpdateOneAsync(
                x => x.Id == share.Id,
                Builders<WebPageShareLink>.Update.Set(x => x.RecentAttempts, rl.PrunedAttempts),
                cancellationToken: ct);
            var sec = (int)Math.Ceiling(rl.RetryAfter.TotalSeconds);
            return ($"尝试过于频繁，请 {sec} 秒后再试", 429, sec);
        }

        // 记录本次尝试时间戳（无论对错）—— 攻击者要破解就只能 10 次/分钟慢慢凿
        await _db.WebPageShareLinks.UpdateOneAsync(
            x => x.Id == share.Id,
            Builders<WebPageShareLink>.Update.Set(x => x.RecentAttempts, rl.PrunedAttempts),
            cancellationToken: ct);

        var provided = (password ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(provided))
            return ("需要提供正确的访问密码", 401, null);

        bool ok;
        if (!string.IsNullOrEmpty(share.PasswordHash) && !string.IsNullOrEmpty(share.PasswordSalt))
        {
            // 新分享：PBKDF2 + FixedTimeEquals
            ok = _sharePwd.Verify(provided, share.PasswordHash, share.PasswordSalt);
        }
        else
        {
            // 旧分享回退：明文恒时比对（避免按字符短路泄露前缀长度）
            ok = _sharePwd.ConstantTimeStringEquals(provided, share.Password ?? string.Empty);
        }

        if (!ok) return ("需要提供正确的访问密码", 401, null);

        // 密码正确：清空窗口让合法用户不被自己的历史失败拖累；攻击者一旦撞对就进去了，
        // 清空对安全性无伤
        if (rl.PrunedAttempts.Count > 0)
        {
            await _db.WebPageShareLinks.UpdateOneAsync(
                x => x.Id == share.Id,
                Builders<WebPageShareLink>.Update.Set(x => x.RecentAttempts, new List<DateTime>()),
                cancellationToken: ct);
        }
        return null;
    }

    public async Task<ShareViewResult?> ViewShareAsync(string token, string? password,
        string? viewerUserId = null, string? viewerName = null,
        string? ipAddress = null, string? userAgent = null,
        CancellationToken ct = default)
    {
        var share = await _db.WebPageShareLinks.Find(x => x.Token == token).FirstOrDefaultAsync(ct);
        if (share == null || share.IsRevoked)
            return new ShareViewResult { Error = "分享链接不存在或已失效", HttpStatus = 404, ErrorCode = "not_found" };

        if (ShouldRejectExpiredShare(share, DateTime.UtcNow))
            return new ShareViewResult { Error = "分享链接已过期", HttpStatus = 400, ErrorCode = "expired" };
        await HealVisitShareIfNeededAsync(share, ct);

        // Visibility 校验抽成共享方法 EnforceShareVisibilityAsync，
        // SaveSharedSiteAsync 等其他访问入口也走同一关卡（PR #685 Codex P2 反馈：
        // 不要让 /save 端点绕过 /view 的 owner-only 防盗）。
        var visGate = await EnforceShareVisibilityAsync(share, viewerUserId, ct);
        if (visGate is { } vg)
            return new ShareViewResult { Error = vg.Error, HttpStatus = vg.HttpStatus, ErrorCode = vg.ErrorCode };
        // "public" + 通过 visibility 校验后：下面 password gate 仍然生效

        var gate = await EnforceShareAccessAsync(share, password, viewerUserId, ct);
        if (gate is { } g)
            return new ShareViewResult { Error = g.Error, HttpStatus = g.HttpStatus, RetryAfterSeconds = g.RetryAfter, ErrorCode = g.HttpStatus == 429 ? "rate_limited" : "wrong_password" };
        if (share.FixedRevision is { } fixedRevision)
            return new ShareViewResult { RevisionId = fixedRevision.RevisionId, Title = share.Title,
                Description = share.Description, CreatedAt = share.CreatedAt, CreatedByName = share.CreatedByName };

        // 更新浏览量
        await _db.WebPageShareLinks.UpdateOneAsync(
            x => x.Id == share.Id,
            Builders<WebPageShareLink>.Update
                .Inc(x => x.ViewCount, 1)
                .Set(x => x.LastViewedAt, DateTime.UtcNow),
            cancellationToken: ct);

        // 记录观看日志
        try
        {
            var viewerAvatarFileName = !string.IsNullOrWhiteSpace(viewerUserId)
                ? await LookupAvatarFileNameAsync(viewerUserId, ct)
                : null;

            await _db.ShareViewLogs.InsertOneAsync(new ShareViewLog
            {
                ShareToken = token,
                ShareId = share.Id,
                ViewerUserId = viewerUserId,
                ViewerName = viewerName,
                ViewerAvatarFileName = viewerAvatarFileName,
                ShareOwnerUserId = share.CreatedBy,
                IpAddress = ipAddress,
                UserAgent = userAgent,
            }, cancellationToken: ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "记录分享观看日志失败: {ShareId}", share.Id);
        }

        var siteIds = share.SiteIds.Count > 0 ? share.SiteIds : new List<string>();
        if (share.SiteId != null && !siteIds.Contains(share.SiteId))
            siteIds.Insert(0, share.SiteId);

        var rawSites = await _db.HostedSites.Find(x => siteIds.Contains(x.Id)).ToListAsync(ct);
        var sites = new List<SharedSiteInfo>(rawSites.Count);
        foreach (var s in HostedCollectionRules.OrderedIds(siteIds, share.MainSiteId)
                     .Select(id => rawSites.FirstOrDefault(x => x.Id == id)).OfType<HostedSite>())
        {
            sites.Add(new SharedSiteInfo
            {
                Id = s.Id,
                Title = s.Title,
                Description = s.Description,
                SiteUrl = ResolveSharedEntryUrl(s),
                EntryFile = s.EntryFile,
                ContentShape = HostedSiteContentShapeRules.Resolve(s),
                PackageAnnotationCandidate = IsPackageAnnotationCandidate(s),
                RequiresPreviewBridge = s.RequiresPreviewBridge,
                ShowVersionHistory = s.ShowVersionHistory,
                ZipHomepageAssetPath = s.ZipHomepageAssetPath,
                TotalSize = s.TotalSize,
                // 入口那一份自己的大小。前端拿它判「取正文的代理装不装得下」——
                // 拿 TotalSize 近似只对单文件站成立，多文件站里入口超 2MB 的会漏（Codex 第四轮 P2）。
                // 路径比对要忽略大小写：Files 里的 Path 与 EntryFile 都来自上传时的相对路径，
                // 同一条链路上的大小写差异在别处已经按 OrdinalIgnoreCase 处理过。
                EntrySize = s.Files.FirstOrDefault(f =>
                    string.Equals(f.Path, s.EntryFile, StringComparison.OrdinalIgnoreCase))?.Size ?? 0,
                FileCount = s.Files.Count,
                PdfFilePaths = HostedSitePdfFiles.Paths(s),
                CoverImageUrl = _storage.DirectFilms.Resolve(s.Id, s.CoverImageUrl),
                PdfAssetUrl = TryBuildPdfAssetUrl(s, _storage),
                // 前端据此跳过「取正文」——包装站没有可读的 HTML 正文，问了必被拒
                WrappedAssetType = s.WrappedAssetType,
                // 编辑权只有服务端算得出来，走编辑端点那同一道角色门；匿名访问恒为 false。
                ViewerCanEdit = viewerUserId != null && await CanEditSiteAsync(s, viewerUserId, ct),
                ViewerIsOwner = viewerUserId != null && s.OwnerUserId == viewerUserId,
                IsCodeVideo = s.IsCodeVideo && s.SourceType == "quick-creation",
            });
        }

        await _db.HostedSites.UpdateManyAsync(
            x => siteIds.Contains(x.Id),
            Builders<HostedSite>.Update.Inc(x => x.ViewCount, 1),
            cancellationToken: ct);

        // 一期只有单站点分享暴露提问入口。
        //
        // 先按**分享类型**挡住合集：站点被删时不会从链接的 SiteIds 里摘掉，一条合集链接
        // 可能只剩一个存活站点；只按 sites.Count 判会让它突然变成「单站点分享」、
        // 把付费的提问入口暴露出来。类型是创建时定死的，不会随数据漂移。
        var isCollection = AskAccessPolicy.IsCollectionShare(share.ShareType);
        var askSite = !isCollection && sites.Count == 1
            ? rawSites.FirstOrDefault(s => s.Id == sites[0].Id)
            : null;
        var askOwnerPreferences = askSite is null
            ? null
            : await _db.UserPreferences
                .Find(p => p.UserId == askSite.OwnerUserId)
                .FirstOrDefaultAsync(ct);
        var exposeAsk = !isCollection
            && AskAccessPolicy.ShouldExposeAskOnShare(
                sites.Count,
                askSite is not null && AskAccessPolicy.IsAskOn(
                    askSite.AskEnabled,
                    askSite.WrappedAssetType,
                    askOwnerPreferences?.WebPageAskEnabled));

        // 兜底一次：本功能上线之前就已经开着提问的站点，既不会走「刚开启」也不会走「刚重传」，
        // 光靠那两个钩子它们永远是空题库。这里排一次，第一个访客看不到词条、下一个就有了。
        // 不会按访客数烧钱：生成器自己按站点去重，且算过一版正文就盖戳不再重算。
        if (exposeAsk && askSite != null)
            _askOpeners.QueueEnsure(askSite, askOwnerPreferences?.WebPageAskEnabled);

        var sourceCollection = share.CollectionId == null ? null
            : await _db.HostedCollections.Find(x => x.Id == share.CollectionId).FirstOrDefaultAsync(ct);
        return new ShareViewResult
        {
            DocumentCollectionId = share.CollectionSnapshot?.CollectionId,
            CollectionId = share.CollectionId,
            MainSiteId = sites.Any(x => x.Id == share.MainSiteId) ? share.MainSiteId : null,
            CollectionVersion = share.CollectionVersion,
            CollectionNeedsUpdate = viewerUserId == share.CreatedBy && sourceCollection != null && sourceCollection.Version != share.CollectionVersion,
            Title = sourceCollection?.Title ?? StripLegacySharePrefix(share.Title),
            Description = share.Description,
            ShareType = share.ShareType,
            CreatedAt = share.CreatedAt,
            CreatedBy = share.CreatedBy,
            CreatedByName = share.CreatedByName ?? await LookupDisplayNameAsync(share.CreatedBy, ct),
            Sites = sites,
            Ask = exposeAsk && askSite != null
                ? new ShareAskInfo
                {
                    SiteId = askSite.Id,
                    Enabled = true,
                    AllowAnonymous = askSite.AskAllowAnonymous,
                    Welcome = askSite.AskWelcome,
                    // 两层三态收敛的唯一发生地
                    OpeningQuestions = AskOpeningQuestions.Resolve(
                        share.AskSuggestedQuestions, askSite.AskSuggestedQuestions),
                }
                : null,
        };
    }

    // PDF 包装站识别：上传 .pdf 时控制器会把它打包成「index.html 壳子 + 原 PDF」
    // 的 ZIP，并在 site.WrappedAssetType 写入 "pdf" marker（见 WebPagesController.Upload）。
    // 壳子里的 `<iframe src="xxx.pdf">` 在被 ShareViewPage 的 sandbox iframe 二次嵌套时，
    // Chrome PDF Viewer 会被屏蔽（"此页面已被 Chrome 屏蔽"）。这里把真实 PDF 文件
    // 的 URL 暴露给前端，前端检测到后绕过壳子直接 iframe，让浏览器原生 PDF Viewer 接管。
    //
    // 只看 marker，不依赖 ZIP 文件形状——避免把"用户上传的 custom landing.html + report.pdf"
    // 这种 2 文件普通 ZIP 误判为包装站（Codex P2 反复抓到，PR #612）。
    /// <summary>
    /// 把不入库的派生字段挂到要交给前端的实体上。目前只有 PdfAssetUrl。
    ///
    /// 站内大预览要绕开依赖第三方 CDN 的 PDF.js 壳子、直接把原始 PDF 交给浏览器原生阅读器，
    /// 就必须拿到这个直链；而它此前只出现在分享视图的 SharedSiteInfo 上，站内列表压根收不到，
    /// 于是那条「绕开壳子」的分支永远走不到（predicate-and-wiring-discipline 形状 2）。
    ///
    /// **新增任何「把 HostedSite 交给前端」的路径都必须调它**，否则那条路径上的 PDF 站又会退回壳子。
    /// 守卫见 HostedSitePdfAssetWiringTests。
    /// </summary>
    internal HostedSite? AttachDerivedFields(HostedSite? site)
    {
        if (site is null) return null;
        PreparePreviewEntry(site, _storage);
        site.PdfFilePaths = HostedSitePdfFiles.Paths(site);
        site.ContentShape = HostedSiteContentShapeRules.Resolve(site);
        var version = EffectiveContentVersion(site);
        foreach (var file in site.Files ?? new List<HostedSiteFile>())
        {
            file.Url = string.IsNullOrWhiteSpace(file.CosKey)
                ? null
                : AppendBridgeVersion(AppendVersion(_storage.BuildUrlForKey(file.CosKey), version), site.SlideNavCompatVersion);
        }
        return site;
    }

    // 站点迁移后 Mongo 中可能仍是旧桶的域名，分享与登录预览须使用同一个存储入口。
    internal string ResolveSharedEntryUrl(HostedSite site)
    {
        if (site.WrappedAssetType != "video" && !site.Files.Any(f => HostedSiteUploadLimits.IsVideoFile(f.Path)))
            return site.SiteUrl;
        var entry = site.Files.FirstOrDefault(f => string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
        return string.IsNullOrWhiteSpace(entry?.CosKey) ? site.SiteUrl :
            AppendBridgeVersion(AppendVersion(_storage.BuildUrlForKey(entry.CosKey), EffectiveContentVersion(site)), site.SlideNavCompatVersion);
    }

    internal List<HostedSite> AttachDerivedFields(List<HostedSite> sites)
    {
        foreach (var s in sites) AttachDerivedFields(s);
        return sites;
    }

    // 调用方已完成阅读鉴权。关联预览与站内预览共用当前存储入口，不生成或返回整份文件清单。
    public static void PreparePreviewEntry(HostedSite site, IAssetStorage storage)
    {
        site.PdfAssetUrl = TryBuildPdfAssetUrl(site, storage);
        var entry = (site.Files ?? []).FirstOrDefault(f => string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
        if (!string.IsNullOrWhiteSpace(entry?.CosKey))
            site.SiteUrl = AppendBridgeVersion(AppendVersion(storage.BuildUrlForKey(entry.CosKey), EffectiveContentVersion(site)), site.SlideNavCompatVersion);
    }

    private static string? TryBuildPdfAssetUrl(HostedSite site, IAssetStorage storage)
        => IsPdfWrapperSite(site, out var pdf)
            ? AppendVersion(storage.BuildUrlForKey(pdf!.CosKey), EffectiveContentVersion(site))
            : null;

    // 计算缓存指纹用的内容版本：老文档无 ContentVersion（default）时回退到 CreatedAt
    // （创建后恒定不变）→ 保证 ?v 稳定、缓存命中。禁止回退到 UpdatedAt，那会被
    // 改标题 / 改可见性等元数据操作顶变，导致没改内容却击穿缓存。
    public static DateTime EffectiveContentVersion(HostedSite site)
        => site.ContentVersion == default ? site.CreatedAt : site.ContentVersion;

    internal static bool IsVisitShare(WebPageShareLink share)
        => string.Equals(share.Purpose, "visit", StringComparison.OrdinalIgnoreCase);

    internal static bool ShouldRejectExpiredShare(WebPageShareLink share, DateTime now)
        => !IsVisitShare(share) && share.ExpiresAt.HasValue && share.ExpiresAt.Value < now;

    private async Task HealVisitShareIfNeededAsync(WebPageShareLink share, CancellationToken ct)
    {
        if (!IsVisitShare(share)) return;

        var updates = new List<UpdateDefinition<WebPageShareLink>>();
        var oldExpiresAt = share.ExpiresAt;
        if (share.ExpiresAt.HasValue)
        {
            updates.Add(Builders<WebPageShareLink>.Update.Set(x => x.ExpiresAt, (DateTime?)null));
            share.ExpiresAt = null;
        }
        if (share.Visibility != "public")
        {
            updates.Add(Builders<WebPageShareLink>.Update.Set(x => x.Visibility, "public"));
            share.Visibility = "public";
        }
        if (updates.Count == 0) return;

        updates.Add(Builders<WebPageShareLink>.Update.Push(x => x.RenewalHistory, new ShareRenewalEvent
        {
            Action = "renewed",
            ByUserId = share.CreatedBy,
            OldExpiresAt = oldExpiresAt,
            NewExpiresAt = null,
            Note = "visit link auto-healed to permanent public access",
        }));

        await _db.WebPageShareLinks.UpdateOneAsync(
            x => x.Id == share.Id,
            Builders<WebPageShareLink>.Update.Combine(updates),
            cancellationToken: ct);
    }

    public static bool IsPdfWrapperSite(HostedSite site, out HostedSiteFile? pdf)
    {
        pdf = null;
        if (!string.Equals(site.WrappedAssetType, "pdf", StringComparison.OrdinalIgnoreCase)) return false;
        if (site.Files == null) return false;

        var candidate = site.Files.FirstOrDefault(f =>
            !string.IsNullOrEmpty(f.Path) &&
            !f.Path.Contains('/') &&
            f.Path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase));
        if (candidate == null || string.IsNullOrEmpty(candidate.CosKey)) return false;

        pdf = candidate;
        return true;
    }

    // 老数据回填：本 PR 引入 WrappedAssetType marker 之前，所有 PDF 包装站
    // marker 都是 null。这里扫描"形状疑似 PDF 包装站"的存量数据：
    //   - WrappedAssetType is null
    //   - EntryFile == "index.html"
    //   - 恰好 2 个文件，一个 index.html、一个根目录 .pdf
    // 然后下载 index.html，匹配 BuildPdfWrapper 模板独有的特征字符串，命中
    // 才回填 marker。特征字符串选了"浏览器不支持内嵌 PDF"——只有该模板会有，
    // 用户自己写的 landing.html 几乎不会撞。返回成功回填的站点数。
    private const string PdfWrapperSignature = "浏览器不支持内嵌 PDF";

    public async Task<int> BackfillPdfWrapperMarkersAsync(CancellationToken ct = default)
    {
        var fb = Builders<HostedSite>.Filter;
        // Mongo 的 {field: null} 同时匹配 null 与字段缺失，覆盖未升级的存量数据
        var filter = fb.And(
            fb.Eq(x => x.WrappedAssetType, (string?)null),
            fb.Eq(x => x.EntryFile, "index.html"),
            fb.Size(x => x.Files, 2));

        var candidates = await _db.HostedSites.Find(filter).ToListAsync(ct);
        var backfilled = 0;

        foreach (var site in candidates)
        {
            if (ct.IsCancellationRequested) break;

            var pdf = site.Files.FirstOrDefault(f =>
                !string.IsNullOrEmpty(f.Path) &&
                !f.Path.Contains('/') &&
                f.Path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase));
            var index = site.Files.FirstOrDefault(f =>
                string.Equals(f.Path, "index.html", StringComparison.OrdinalIgnoreCase));
            if (pdf == null || index == null || string.IsNullOrEmpty(index.CosKey)) continue;

            try
            {
                var bytes = await _storage.TryDownloadBytesAsync(index.CosKey, ct);
                if (bytes == null || bytes.Length == 0) continue;
                var html = System.Text.Encoding.UTF8.GetString(bytes);
                if (!html.Contains(PdfWrapperSignature, StringComparison.Ordinal)) continue;

                await _db.HostedSites.UpdateOneAsync(
                    x => x.Id == site.Id,
                    Builders<HostedSite>.Update
                        .Set(x => x.WrappedAssetType, "pdf"),
                    cancellationToken: ct);
                backfilled++;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "PDF wrapper marker 回填失败: site={SiteId}", site.Id);
            }
        }

        if (backfilled > 0 || candidates.Count > 0)
        {
            _logger.LogInformation("PDF wrapper marker 回填完成: candidates={Candidates} backfilled={Backfilled}",
                candidates.Count, backfilled);
        }
        return backfilled;
    }

    /// <summary>
    /// 存量站点回填「幻灯片翻页方向兼容垫片」：把 SlideNavCompatVersion &lt; 当前版本的站点
    /// 的 HTML 文件从 COS 拉回、重新注入当前版垫片、原地覆盖回 COS，并升级版本号。
    /// 让用户上传该功能之前的旧 PPT、以及垫片代码升级后的存量站点都自动获得最新垫片，
    /// 无需用户重新上传。注入保持在隔离的对象存储域名上（不改变 iframe 跨域隔离的安全模型）。
    /// 幂等：内容无变化不重写 COS；处理成功才升级版本号（下载瞬时失败则保持旧版下次重试）。
    /// 存量 saved-share 引用副本只升级版本号、不重写其指向原站的 COS key；
    /// 新 saved-share 已拥有独立对象，按普通站点原地回填。
    /// </summary>
    public async Task<int> BackfillSlideNavCompatAsync(CancellationToken ct = default)
    {
        var fb = Builders<HostedSite>.Filter;
        // 版本 < 当前的站点要升级；外加字段缺失的存量文档（$lt 不匹配缺失字段，需 Exists(false) 兜住）
        var filter = fb.Or(
            fb.Lt(x => x.SlideNavCompatVersion, SlideNavVersion),
            fb.Exists(x => x.SlideNavCompatVersion, false));

        var candidates = await _db.HostedSites.Find(filter).ToListAsync(ct);

        // 先处理原站(非 saved-share)、后处理副本：保证存量引用副本刷新 ?v= 时共享 COS 对象已是当前版，
        // 避免「副本先于原站被刷新 → 客户端/CDN 在窗口内把旧字节缓存到新版本号下，而原站后续重写
        // 不会再 bump 已标记当前版的副本」这一竞态（Codex P2 反馈）。
        candidates = candidates
            .OrderBy(s => string.Equals(s.SourceType, "saved-share", StringComparison.OrdinalIgnoreCase) ? 1 : 0)
            .ToList();
        var injectedSites = 0;

        foreach (var site in candidates)
        {
            if (ct.IsCancellationRequested) break;
            try
            {
                // 存量 saved-share 是引用副本：Files/SiteUrl/EntryFile 全部照搬原站（CosKey 指向 {originalId}），
                // 自身 Id 是新 GUID。绝不下载后回写 COS（避免跨租户写 + 按 savedId 重建 404）——共享对象由原站回填升级。
                // 这里只在「读取共享对象、确认它确实已含当前版 shim」之后，才给副本刷 ?v= + 标版本：检验地面真值
                // （直接比对对象字节），而非靠版本号 / 处理顺序推断。这样对任意回填顺序、原站 deferred / 下载失败都正确，
                // 杜绝「副本被提前标当前版后再不刷新」的整类竞态；确认不了就 defer（不标版本），下次启动重试。
                var isLegacySavedReference = string.Equals(
                                                 site.SourceType,
                                                 "saved-share",
                                                 StringComparison.OrdinalIgnoreCase)
                                             && !string.Equals(
                                                 site.CosPrefix,
                                                 $"web-hosting/sites/{site.Id}/",
                                                 StringComparison.Ordinal);
                if (isLegacySavedReference)
                {
                    var savedEntryKey = (site.Files ?? new List<HostedSiteFile>())
                        .FirstOrDefault(f => !string.IsNullOrEmpty(f.CosKey) &&
                            string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase))?.CosKey;
                    if (string.IsNullOrEmpty(savedEntryKey))
                    {
                        // 无 HTML 入口（纯 PDF/图片副本），无 shim 可享 → 直接标版本防重复扫描
                        await _db.HostedSites.UpdateOneAsync(x => x.Id == site.Id,
                            Builders<HostedSite>.Update.Set(x => x.SlideNavCompatVersion, SlideNavVersion),
                            cancellationToken: ct);
                        continue;
                    }
                    var sharedBytes = await _storage.TryDownloadBytesAsync(savedEntryKey, ct);
                    if (sharedBytes == null || sharedBytes.Length == 0)
                        continue; // 读不到共享对象（瞬时失败 / 原站未就绪）→ defer，保旧版本下次重试
                    var reinjected = InjectSlideNavCompat(sharedBytes);
                    if (reinjected.Length != sharedBytes.Length || !reinjected.SequenceEqual(sharedBytes))
                        continue; // 共享对象尚未被原站升级到当前版 → defer，等原站先升级，下次再刷副本
                    // 已确认共享对象含当前版 shim → 安全刷独立垫片缓存键。URL 取入口真实 CosKey（指向原站对象），
                    // 不动 UpdatedAt 以免被动回填重排用户收藏列表。
                    await _db.HostedSites.UpdateOneAsync(x => x.Id == site.Id && x.ContentVersion == site.ContentVersion
                            && x.PublishedRevisionId == site.PublishedRevisionId,
                        Builders<HostedSite>.Update
                            .Set(x => x.SlideNavCompatVersion, SlideNavVersion)
                            .Set(x => x.SiteUrl, AppendBridgeVersion(AppendVersion(_storage.BuildUrlForKey(savedEntryKey), EffectiveContentVersion(site)), SlideNavVersion)),
                        cancellationToken: ct);
                    continue;
                }

                var htmlFiles = (site.Files ?? new List<HostedSiteFile>())
                    .Where(f => !string.IsNullOrEmpty(f.CosKey) &&
                                string.Equals(f.MimeType, "text/html", StringComparison.OrdinalIgnoreCase))
                    .ToList();

                var anyChanged = false;
                var deferred = false;          // 有 HTML 下载失败/为空（可能瞬时）→ 本轮不升级版本，下次启动重试
                HostedSiteFile? entryHtml = null;
                foreach (var f in htmlFiles)
                {
                    var bytes = await _storage.TryDownloadBytesAsync(f.CosKey, ct);
                    if (bytes == null || bytes.Length == 0) { deferred = true; continue; }
                    if (string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase))
                        entryHtml = f;
                    var injected = InjectSlideNavCompat(bytes);
                    if (injected.Length == bytes.Length && injected.SequenceEqual(bytes))
                        continue; // 已是当前版垫片，无需重写
                    await _storage.UploadToKeyAsync(f.CosKey, injected, "text/html; charset=utf-8",
                        CancellationToken.None, SiteCacheControl);
                    anyChanged = true;
                }

                // 下载存在失败：保持旧版本号，下次启动重试，避免把「未真正处理」的站点永久排除在回填之外
                if (deferred) continue;

                // 垫片升级只更新独立缓存键，不改变业务版本、发布时间与发布版本指针。
                var update = Builders<HostedSite>.Update.Set(x => x.SlideNavCompatVersion, SlideNavVersion);
                // 即使另一实例已先写入相同脚本，旧桥接缓存键仍须升级。
                var entryKey = entryHtml?.CosKey ?? site.Files?.FirstOrDefault(f =>
                    string.Equals(f.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase))?.CosKey;
                if (!string.IsNullOrEmpty(entryKey))
                    update = update.Set(x => x.SiteUrl, AppendBridgeVersion(
                        AppendVersion(_storage.BuildUrlForKey(entryKey), EffectiveContentVersion(site)), SlideNavVersion));
                if (anyChanged) injectedSites++;
                await _db.HostedSites.UpdateOneAsync(x => x.Id == site.Id && x.ContentVersion == site.ContentVersion
                    && x.PublishedRevisionId == site.PublishedRevisionId, update, cancellationToken: ct);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "翻页垫片回填失败: site={SiteId}", site.Id);
            }
        }

        if (injectedSites > 0 || candidates.Count > 0)
        {
            _logger.LogInformation("翻页垫片回填完成: candidates={Candidates} injectedSites={Injected} version={Version}",
                candidates.Count, injectedSites, SlideNavVersion);
        }
        return injectedSites;
    }

    // ─────────────────────────────────────────────
    // 观看记录
    // ─────────────────────────────────────────────

    public async Task<List<ShareViewLog>> ListShareViewLogsAsync(
        string userId, string? shareToken, int limit = 100, CancellationToken ct = default)
    {
        var fb = Builders<ShareViewLog>.Filter;
        var filter = fb.Eq(x => x.ShareOwnerUserId, userId);
        if (!string.IsNullOrWhiteSpace(shareToken))
            filter &= fb.Eq(x => x.ShareToken, shareToken);

        return await _db.ShareViewLogs.Find(filter)
            .SortByDescending(x => x.ViewedAt)
            .Limit(Math.Clamp(limit, 1, 500))
            .ToListAsync(ct);
    }

    public async Task<List<ShareViewLog>> ListShareViewLogsForSiteAsync(
        string siteId, string userId, int limit = 50, CancellationToken ct = default)
    {
        // 仅站点 owner 可查；按站点的所有分享链接聚合日志
        var site = await _db.HostedSites.Find(x => x.Id == siteId && x.OwnerUserId == userId)
            .FirstOrDefaultAsync(ct);
        if (site == null) return new List<ShareViewLog>();

        var fbLink = Builders<WebPageShareLink>.Filter;
        var linkFilter = fbLink.Eq(x => x.CreatedBy, userId) &
            (fbLink.Eq(x => x.SiteId, siteId) | fbLink.AnyEq(x => x.SiteIds, siteId));
        var tokens = await _db.WebPageShareLinks.Find(linkFilter)
            .Project(x => x.Token).ToListAsync(ct);
        if (tokens.Count == 0) return new List<ShareViewLog>();

        var fbLog = Builders<ShareViewLog>.Filter;
        return await _db.ShareViewLogs
            .Find(fbLog.In(x => x.ShareToken, tokens))
            .SortByDescending(x => x.ViewedAt)
            .Limit(Math.Clamp(limit, 1, 500))
            .ToListAsync(ct);
    }

    // ─────────────────────────────────────────────
    // 续期 / 统计 / 诊断
    // ─────────────────────────────────────────────

    public async Task<RenewShareResult> RenewShareAsync(string shareId, string userId, int extendDays, CancellationToken ct = default)
    {
        if (extendDays <= 0 || extendDays > 365)
            return new RenewShareResult { Error = "续期天数必须在 1 到 365 之间" };

        var share = await _db.WebPageShareLinks.Find(x => x.Id == shareId && x.CreatedBy == userId)
            .FirstOrDefaultAsync(ct);
        if (share == null)
            return new RenewShareResult { Error = "分享不存在或无权操作" };
        if (share.IsRevoked)
            return new RenewShareResult { Error = "链接已撤销，无法续期" };
        if (share.FixedRevision != null)
            return new RenewShareResult { Error = "固定版本的期限需重新确认，请创建新的分享" };

        var now = DateTime.UtcNow;
        if (!ShareRenewPolicy.CanRenew(share.IsRevoked, share.ExpiresAt, now))
            return new RenewShareResult { Error = $"链接已过期超过 {ShareRenewPolicy.GraceDays} 天，请新建分享" };

        // 永久有效（没有 ExpiresAt）的链接：续期是个空动作，直接原样返回。
        //
        // 不能往下走：下面那行 basis 在 ExpiresAt 为 null 时取 now，于是「续期」会给一条
        // 本来永不过期的链接**盖上**一个 7 天后的期限——用户点的按钮写着「续期」，
        // 实际把永久变成了会过期，比不点还糟。做的事和说的相反，是最坏的一种。
        if (!share.ExpiresAt.HasValue)
            return new RenewShareResult { Ok = true, NewExpiresAt = null };

        // 续期基准：未过期时从当前 ExpiresAt 累加；过期 ≤ 7d 时以 now 为起点
        var basis = share.ExpiresAt.Value > now ? share.ExpiresAt.Value : now;
        var newExpiresAt = basis.AddDays(extendDays);

        var renewEvent = new ShareRenewalEvent
        {
            Action = "renewed",
            ByUserId = userId,
            OldExpiresAt = share.ExpiresAt,
            NewExpiresAt = newExpiresAt,
            Note = $"manual renew +{extendDays}d",
        };

        await _db.WebPageShareLinks.UpdateOneAsync(
            x => x.Id == shareId,
            Builders<WebPageShareLink>.Update
                .Set(x => x.ExpiresAt, newExpiresAt)
                .Push(x => x.RenewalHistory, renewEvent),
            cancellationToken: ct);

        _logger.LogInformation("用户 {UserId} 续期分享 {ShareId} 至 {ExpiresAt}", userId, shareId, newExpiresAt);
        return new RenewShareResult { Ok = true, NewExpiresAt = newExpiresAt };
    }

    public async Task<UpdateShareSettingsResult> UpdateShareSettingsAsync(
        string shareId, string userId, string? visibility, int? expiresInDays, CancellationToken ct = default)
    {
        // 白名单与 CreateShareAsync 同一份口径。这里不复用那边的 `_ => "owner-only"` 兜底：
        // 创建时缺省回退到最安全档是对的，改设置时把一个拼错的档位**静默降级**成 owner-only，
        // 用户会以为自己设成了「登录可见」，实际谁都打不开——宁可整笔拒绝。
        string? normalizedVisibility = null;
        if (visibility != null)
        {
            normalizedVisibility = visibility.ToLowerInvariant() switch
            {
                "public" => "public",
                "logged-in" => "logged-in",
                "owner-only" => "owner-only",
                _ => null,
            };
            if (normalizedVisibility == null)
                return new UpdateShareSettingsResult { Error = "可见性只能是 owner-only / logged-in / public" };
        }

        if (expiresInDays is < 0 or > 365)
            return new UpdateShareSettingsResult { Error = "有效期必须在 0（永久）到 365 天之间" };

        if (normalizedVisibility == null && expiresInDays == null)
            return new UpdateShareSettingsResult { Error = "没有要改的设置" };

        var share = await _db.WebPageShareLinks.Find(x => x.Id == shareId && x.CreatedBy == userId)
            .FirstOrDefaultAsync(ct);
        if (share == null)
            return new UpdateShareSettingsResult { Error = "分享不存在或无权操作" };
        if (share.FixedRevision != null)
            return new UpdateShareSettingsResult { Error = "固定版本的受众与期限需重新确认，请创建新的分享" };
        if (share.IsRevoked)
            return new UpdateShareSettingsResult { Error = "链接已撤销，无法修改，请重新分享" };

        var ups = new List<UpdateDefinition<WebPageShareLink>>();
        var effVisibility = normalizedVisibility ?? share.Visibility;
        if ((effVisibility == "public" && share.Visibility != "public")
            || (effVisibility == "logged-in" && share.Visibility == "owner-only"))
            foreach (var target in share.TargetSiteIds()) await PrepareReviewHistoryAssetsAsync(target, userId, ct);
        var effExpiresAt = share.ExpiresAt;

        if (normalizedVisibility != null && normalizedVisibility != share.Visibility)
            ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.Visibility, normalizedVisibility));

        if (expiresInDays != null)
        {
            // 重设而非累加：面板选「7 天」= 从现在起 7 天，0 = 永久。
            effExpiresAt = expiresInDays.Value > 0 ? DateTime.UtcNow.AddDays(expiresInDays.Value) : null;
            ups.Add(Builders<WebPageShareLink>.Update.Set(x => x.ExpiresAt, effExpiresAt));
            // 过期时间被谁改成什么，与续期走同一本账——排查「莫名其妙过期」时两类改动要在一处看得见
            ups.Add(Builders<WebPageShareLink>.Update.Push(x => x.RenewalHistory, new ShareRenewalEvent
            {
                Action = "reset",
                ByUserId = userId,
                OldExpiresAt = share.ExpiresAt,
                NewExpiresAt = effExpiresAt,
                Note = expiresInDays.Value > 0
                    ? $"panel reset expiry to +{expiresInDays.Value}d"
                    : "panel reset expiry to never",
            }));
        }

        if (ups.Count > 0)
        {
            await _db.WebPageShareLinks.UpdateOneAsync(
                x => x.Id == shareId,
                Builders<WebPageShareLink>.Update.Combine(ups),
                cancellationToken: ct);
            _logger.LogInformation("用户 {UserId} 改分享设置 {ShareId}: visibility={Visibility} expiresAt={ExpiresAt}",
                userId, shareId, effVisibility, effExpiresAt);
        }

        // ups 为空（选的就是当前值）也回 Ok：用户点了一下没变化不是错误，面板照常显示当前值。
        return new UpdateShareSettingsResult { Ok = true, Visibility = effVisibility, ExpiresAt = effExpiresAt };
    }

    /// <summary>数据抽屉一次最多取回多少条访问日志用于去重访客统计。</summary>
    private const int WindowLogSampleCap = 5000;

    public async Task<ShareAnalyticsResult> GetShareAnalyticsAsync(string userId, int rangeDays, string? siteId = null, CancellationToken ct = default)
    {
        if (rangeDays <= 0 || rangeDays > 365) rangeDays = 7;
        var now = DateTime.UtcNow;
        var rangeStart = now.Date.AddDays(-(rangeDays - 1));

        // 全量 shares（含已过期、不含 visit 链）
        var fbLink = Builders<WebPageShareLink>.Filter;
        var siteScopedFilter = string.IsNullOrEmpty(siteId)
            ? fbLink.Empty
            : (fbLink.Eq(x => x.SiteId, siteId) | fbLink.AnyEq(x => x.SiteIds, siteId));
        var allShares = await _db.WebPageShareLinks
            .Find(fbLink.Eq(x => x.CreatedBy, userId) & fbLink.Ne(x => x.Purpose, "visit") & siteScopedFilter)
            .ToListAsync(ct);

        var totalShares = allShares.Count;
        var activeShares = allShares.Count(s => !s.IsRevoked && (!s.ExpiresAt.HasValue || s.ExpiresAt.Value > now));
        var expiredShares = allShares.Count(s => s.ExpiresAt.HasValue && s.ExpiresAt.Value <= now);
        // 「续期即可复活」只对这一批成立：已撤销的和过期超出宽限窗的，续期端点会当场拒绝。
        var renewableExpiredShares = allShares.Count(s =>
            s.ExpiresAt.HasValue && s.ExpiresAt.Value <= now
            && ShareRenewPolicy.CanRenew(s.IsRevoked, s.ExpiresAt, now));

        var tokens = allShares.Select(s => s.Token).ToList();
        var shareSiteIds = string.IsNullOrWhiteSpace(siteId)
            ? allShares
                .SelectMany(s =>
                {
                    var ids = s.SiteIds.Count > 0 ? s.SiteIds : new List<string>();
                    if (!string.IsNullOrWhiteSpace(s.SiteId) && !ids.Contains(s.SiteId)) ids.Insert(0, s.SiteId);
                    return ids;
                })
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct()
                .ToList()
            : new List<string> { siteId };
        var fbLog = Builders<ShareViewLog>.Filter;
        var logFilter = tokens.Count == 0
            ? fbLog.Eq(x => x.ShareToken, "__none__")
            : fbLog.In(x => x.ShareToken, tokens) & fbLog.Gte(x => x.ViewedAt, rangeStart);
        var windowLogs = tokens.Count == 0
            ? new List<ShareViewLog>()
            : await _db.ShareViewLogs
                .Find(logFilter)
                .SortByDescending(x => x.ViewedAt)
                .Limit(WindowLogSampleCap)
                .ToListAsync(ct);
        // 命中上限时去重访客数只是下界：TotalViews 是无上限聚合出来的，两者人口不同，
        // 相除得到的「人均看了几次」会被显著高估。把这件事如实带给前端，由它决定不出那句。
        var visitorSampleCapped = windowLogs.Count >= WindowLogSampleCap;
        var recentLogs = windowLogs.Take(500).ToList();

        var tokenViewStats = tokens.Count == 0
            ? new List<ShareTokenViewAggregate>()
            : await _db.ShareViewLogs.Aggregate()
                .Match(logFilter)
                .Group(l => l.ShareToken, g => new ShareTokenViewAggregate
                {
                    Token = g.Key,
                    ViewCount = g.Count(),
                    LastViewedAt = g.Max(x => x.ViewedAt),
                })
                .ToListAsync(ct);
        var totalViews = tokenViewStats.Sum(s => s.ViewCount);
        var uniqueVisitors = windowLogs
            .Select(ViewerDedupeKey)
            .Where(k => !string.IsNullOrWhiteSpace(k))
            .Distinct()
            .Count();

        var viewerUserIds = windowLogs
            .Select(l => l.ViewerUserId)
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id!)
            .Distinct()
            .ToList();
        var viewerUsers = viewerUserIds.Count == 0
            ? new List<User>()
            : await _db.Users.Find(Builders<User>.Filter.In(u => u.UserId, viewerUserIds))
                .Project(Builders<User>.Projection.Expression(u => new User
                {
                    UserId = u.UserId,
                    Username = u.Username,
                    DisplayName = u.DisplayName,
                    AvatarFileName = u.AvatarFileName,
                }))
                .ToListAsync(ct);
        var viewerMap = viewerUsers.ToDictionary(u => u.UserId, u => u);

        // 时间线（脱敏 IP：前两段保留，后两段打码，避免泄露给非 admin；UI 不再把 IP 作为主指标）
        var shareByToken = allShares.ToDictionary(s => s.Token, s => s);
        var timeline = recentLogs.Take(100).Select(l => new ShareAnalyticsTimelineEntry
        {
            ViewedAt = l.ViewedAt,
            ShareToken = l.ShareToken,
            ShareTitle = StripLegacySharePrefix(shareByToken.TryGetValue(l.ShareToken, out var s) ? s.Title : null),
            ShareUrl = shareByToken.TryGetValue(l.ShareToken, out var s2) ? BuildSharePreviewPath(s2) : $"/s/wp/{l.ShareToken}",
            ViewerUserId = l.ViewerUserId,
            ViewerName = ResolveViewerName(l, viewerMap),
            ViewerAvatarFileName = ResolveViewerAvatar(l, viewerMap),
            IpAddress = MaskIp(l.IpAddress),
            UserAgent = l.UserAgent,
            ClientSummary = BuildClientSummary(l.UserAgent, l.IpAddress),
        }).ToList();

        var visitorsByToken = windowLogs
            .GroupBy(l => l.ShareToken)
            .ToDictionary(
                g => g.Key,
                g => g.GroupBy(ViewerDedupeKey)
                    .Select(vg =>
                    {
                        var latest = vg.OrderByDescending(x => x.ViewedAt).First();
                        return new ShareAnalyticsVisitorSummary
                        {
                            ViewerUserId = latest.ViewerUserId,
                            ViewerName = ResolveViewerName(latest, viewerMap),
                            ViewerAvatarFileName = ResolveViewerAvatar(latest, viewerMap),
                            ViewCount = vg.LongCount(),
                        };
                    })
                    .OrderByDescending(v => v.ViewCount)
                    .ThenBy(v => v.ViewerName == "匿名访客" ? 1 : 0)
                    .Take(5)
                    .ToList());
        var visitorCountsByToken = windowLogs
            .GroupBy(l => l.ShareToken)
            .ToDictionary(g => g.Key, g => g.Select(ViewerDedupeKey).Distinct().LongCount());
        var viewCountsByToken = tokenViewStats.ToDictionary(s => s.Token, s => s.ViewCount);
        var lastViewedAtByToken = tokenViewStats.ToDictionary(s => s.Token, s => s.LastViewedAt);

        var siteTitleMap = shareSiteIds.Count == 0
            ? new Dictionary<string, string>()
            : (await _db.HostedSites.Find(Builders<HostedSite>.Filter.In(s => s.Id, shareSiteIds))
                .Project(Builders<HostedSite>.Projection.Expression(s => new HostedSite
                {
                    Id = s.Id,
                    Title = s.Title,
                }))
                .ToListAsync(ct))
                .ToDictionary(s => s.Id, s => s.Title);

        var comments = shareSiteIds.Count == 0
            ? new List<HostedSiteComment>()
            : await _db.HostedSiteComments
                .Find(Builders<HostedSiteComment>.Filter.In(c => c.SiteId, shareSiteIds)
                    & Builders<HostedSiteComment>.Filter.Eq(c => c.IsDeleted, false)
                    & Builders<HostedSiteComment>.Filter.Gte(c => c.CreatedAt, rangeStart))
                .SortByDescending(c => c.CreatedAt)
                .Project(CommentMetadata)
                .ToListAsync(ct);

        // 日趋势与时段分布**一次聚合**出来，按「哪天的第几个小时」分桶，两张图各自求和。
        //
        // 原先趋势是每天一次 CountDocuments：7 天看不出来，端点却收 365 天——一次抽屉加载
        // 就是 365 次串行往返。而时段分布更糟，它是拿封顶 5000 条的样本在内存里数的：
        // 高流量账号看到的「几点最热」只反映最近那 5000 次访问，是被时间近因带偏的结论，
        // 界面上却写着「近 N 天」。两个问题同一个解——让数据库按全窗口分桶。
        //
        // 时区口径与 rangeStart 一致（UTC 自然日），与原先 date/nextDate 那对边界逐字相同。
        var bucketed = tokens.Count == 0
            ? new List<BsonDocument>()
            : await _db.ShareViewLogs.Aggregate()
                .Match(logFilter)
                .AppendStage<BsonDocument>(new BsonDocument("$group", new BsonDocument
                {
                    { "_id", new BsonDocument
                        {
                            { "d", new BsonDocument("$dateToString", new BsonDocument
                                {
                                    { "format", "%Y-%m-%d" },
                                    { "date", "$ViewedAt" },
                                    { "timezone", "UTC" },
                                }) },
                            { "h", new BsonDocument("$hour", new BsonDocument
                                {
                                    { "date", "$ViewedAt" },
                                    { "timezone", "UTC" },
                                }) },
                        } },
                    { "views", new BsonDocument("$sum", 1) },
                }))
                .ToListAsync(ct);

        var viewsByDay = new Dictionary<string, long>();
        var viewsByHour = new long[24];
        foreach (var doc in bucketed)
        {
            var id = doc["_id"].AsBsonDocument;
            var day = id["d"].AsString;
            var hour = id["h"].ToInt32();
            var count = doc["views"].ToInt64();
            viewsByDay[day] = viewsByDay.TryGetValue(day, out var prev) ? prev + count : count;
            if (hour >= 0 && hour < 24) viewsByHour[hour] += count;
        }

        var trend = new List<ShareAnalyticsTrendPoint>();
        for (var offset = 0; offset < rangeDays; offset++)
        {
            var date = rangeStart.Date.AddDays(offset);
            var nextDate = date.AddDays(1);
            var key = date.ToString("yyyy-MM-dd");
            trend.Add(new ShareAnalyticsTrendPoint
            {
                Date = key,
                // 没有访问的那天聚合里根本不会出现，要补 0——缺一天会让折线图少一个点、
                // 把两天连成一段，看上去像那天没统计而不是没人来。
                Views = viewsByDay.TryGetValue(key, out var dayViews) ? dayViews : 0,
                Comments = comments.LongCount(c => c.CreatedAt >= date && c.CreatedAt < nextDate),
            });
        }

        var hourly = Enumerable.Range(0, 24)
            .Select(hour => new ShareAnalyticsHourlyPoint
            {
                Hour = hour,
                Views = viewsByHour[hour],
            })
            .ToList();

        var topVisitors = windowLogs
            .GroupBy(ViewerDedupeKey)
            .Select(g =>
            {
                var latest = g.OrderByDescending(x => x.ViewedAt).First();
                return new ShareAnalyticsVisitorStats
                {
                    ViewerUserId = latest.ViewerUserId,
                    ViewerName = ResolveViewerName(latest, viewerMap),
                    ViewerAvatarFileName = ResolveViewerAvatar(latest, viewerMap),
                    ViewCount = g.LongCount(),
                    LastViewedAt = latest.ViewedAt,
                };
            })
            .OrderByDescending(v => v.ViewCount)
            .ThenByDescending(v => v.LastViewedAt)
            .Take(8)
            .ToList();

        var recentComments = comments.Take(20).Select(c => new ShareAnalyticsCommentEntry
        {
            Id = c.Id,
            SiteId = c.SiteId,
            SiteTitle = siteTitleMap.TryGetValue(c.SiteId, out var title) ? title : "网页",
            ShareToken = c.ShareToken,
            AuthorName = c.AuthorName,
            AuthorAvatarFileName = c.AuthorAvatarFileName,
            Content = TruncateComment(c.Content),
            CreatedAt = c.CreatedAt,
        }).ToList();

        // Top 链接（按当前时间窗 PV 排序，最多 10 条）
        var topLinks = allShares
            .Where(s => !s.IsRevoked)
            .OrderByDescending(s => viewCountsByToken.TryGetValue(s.Token, out var viewCount) ? viewCount : 0)
            .ThenByDescending(s => lastViewedAtByToken.TryGetValue(s.Token, out var lastViewedAt) ? lastViewedAt : DateTime.MinValue)
            .Take(10)
            .Select(s => new ShareAnalyticsLinkSummary
            {
                ShareId = s.Id,
                Token = s.Token,
                Title = StripLegacySharePrefix(s.Title),
                ShareUrl = BuildSharePreviewPath(s),
                ViewCount = viewCountsByToken.TryGetValue(s.Token, out var viewCount) ? viewCount : 0,
                UniqueIpCount = visitorCountsByToken.TryGetValue(s.Token, out var visitorCount) ? visitorCount : 0,
                LastViewedAt = lastViewedAtByToken.TryGetValue(s.Token, out var lastViewedAt) ? lastViewedAt : null,
                CreatedAt = s.CreatedAt,
                ExpiresAt = s.ExpiresAt,
                Visibility = s.Visibility ?? "owner-only",
                Visitors = visitorsByToken.TryGetValue(s.Token, out var visitors) ? visitors : new List<ShareAnalyticsVisitorSummary>(),
            })
            .ToList();

        return new ShareAnalyticsResult
        {
            TotalShares = totalShares,
            ActiveShares = activeShares,
            ExpiredShares = expiredShares,
            RenewableExpiredShares = renewableExpiredShares,
            TotalViews = totalViews,
            UniqueIpCount = uniqueVisitors,
            VisitorSampleCapped = visitorSampleCapped,
            CommentCount = comments.Count,
            Timeline = timeline,
            TopLinks = topLinks,
            Trend = trend,
            Hourly = hourly,
            TopVisitors = topVisitors,
            RecentComments = recentComments,
        };
    }

    /// <summary>
    /// 简单 IP 脱敏：v4 保留前两段 (a.b.*.*)，v6 截断为前 3 段。仅用于面向所有者的统计 UI。
    /// </summary>
    private static string? MaskIp(string? ip)
    {
        if (string.IsNullOrWhiteSpace(ip)) return ip;
        // 历史数据可能存了 IPv4-mapped IPv6（::ffff:1.2.3.4），先规整回点分十进制再脱敏
        if (ip.StartsWith("::ffff:", StringComparison.OrdinalIgnoreCase) && ip.Contains('.'))
            ip = ip["::ffff:".Length..];
        if (ip.Contains('.'))
        {
            var parts = ip.Split('.');
            return parts.Length >= 2 ? $"{parts[0]}.{parts[1]}.*.*" : ip;
        }
        if (ip.Contains(':'))
        {
            var parts = ip.Split(':');
            return parts.Length >= 3 ? $"{parts[0]}:{parts[1]}:{parts[2]}::*" : ip;
        }
        return ip;
    }

    // 历史遗留：旧分享链接的 Title 里 baked 了「{用户} 分享给你的「站点名」」/「… N 个站点合集」前缀。
    // 新链接已不再写入前缀；此处在展示侧剥掉旧前缀，老数据无需迁移即可干净显示。
    //
    // 只匹配后端当年生成的「精确两种形状」，避免误伤用户自定义标题：
    //   单站点： {名字} 分享给你的「{站点名}」  → 返回 站点名
    //   合集：   {名字} 分享给你的 {N} 个站点合集 → 返回 N 个站点合集
    // 形如「客户 分享给你的方案」这种普通标题（无「」、非合集格式）一律原样保留，不剥离。
    private static readonly Regex LegacySingleSharePrefix =
        new(@"^.+? 分享给你的「(?<t>.+)」$", RegexOptions.Compiled | RegexOptions.Singleline);
    private static readonly Regex LegacyCollectionSharePrefix =
        new(@"^.+? 分享给你的 (?<c>\d+ 个站点合集)$", RegexOptions.Compiled);

    private static string? StripLegacySharePrefix(string? title)
    {
        if (string.IsNullOrWhiteSpace(title)) return title;
        var single = LegacySingleSharePrefix.Match(title);
        if (single.Success) return single.Groups["t"].Value;
        var collection = LegacyCollectionSharePrefix.Match(title);
        if (collection.Success) return collection.Groups["c"].Value;
        return title;
    }

    public async Task<ShareDiagnosticsResult?> GetShareDiagnosticsAsync(string token, CancellationToken ct = default)
    {
        var share = await _db.WebPageShareLinks.Find(x => x.Token == token).FirstOrDefaultAsync(ct);
        if (share == null) return null;

        var recentViews = await _db.ShareViewLogs
            .Find(x => x.ShareId == share.Id)
            .SortByDescending(x => x.ViewedAt)
            .Limit(10)
            .ToListAsync(ct);

        var summary = BuildDiagnosticsSummary(share);

        return new ShareDiagnosticsResult
        {
            Token = share.Token,
            Id = share.Id,
            CreatedAt = share.CreatedAt,
            CreatedBy = share.CreatedBy,
            CreatedByName = share.CreatedByName,
            ExpiresAt = share.ExpiresAt,
            IsRevoked = share.IsRevoked,
            Visibility = share.Visibility ?? "owner-only",
            AccessLevel = share.AccessLevel,
            ViewCount = share.ViewCount,
            LastViewedAt = share.LastViewedAt,
            RenewalHistory = share.RenewalHistory ?? new List<ShareRenewalEvent>(),
            RecentViews = recentViews,
            DiagnosisSummary = summary,
        };
    }

    private static string BuildDiagnosticsSummary(WebPageShareLink share)
    {
        var now = DateTime.UtcNow;
        if (share.IsRevoked)
            return "链接已被创建者主动撤销，无法访问。";
        if (share.ExpiresAt.HasValue && share.ExpiresAt.Value < now)
        {
            var daysExpired = (now - share.ExpiresAt.Value).TotalDays;
            return daysExpired <= 7
                ? $"链接已过期 {daysExpired:F1} 天，仍在 7 天宽限期内，创建者可续期。"
                : $"链接已过期 {daysExpired:F1} 天，超出 7 天宽限期，须新建。";
        }
        if (share.Visibility == "owner-only")
            return "链接当前仅限创建者或所属团队成员访问。";
        if (share.Visibility == "logged-in")
            return "链接当前仅限登录用户访问。";
        return "链接当前可正常访问。";
    }

    public async Task<int> BackfillShareVisibilityAsync(CancellationToken ct = default)
    {
        // 操作性 backfill（非功能必需）：把仍是空 / 缺字段的存量分享显式写为 "public"。
        // 功能上 ViewShareAsync 已把空 Visibility 当 public 兼容；这里写实值让 admin diagnostics
        // 和列表 UI 不再展示"未设置"，纯粹清理。新建链接已显式赋值（owner-only/logged-in/public），
        // 不在过滤范围内；visit 链已写 "public"，也不需要重复。
        var cutoff = DateTime.UtcNow;
        var fb = Builders<WebPageShareLink>.Filter;
        var filter = fb.Lt(x => x.CreatedAt, cutoff)
            & fb.Ne(x => x.Purpose, "visit")
            & (fb.Eq(x => x.Visibility, "")
                | fb.Eq(x => x.Visibility, (string?)null)
                | fb.Exists(x => x.Visibility, false));

        var result = await _db.WebPageShareLinks.UpdateManyAsync(
            filter,
            Builders<WebPageShareLink>.Update.Set(x => x.Visibility, "public"),
            cancellationToken: ct);

        var modified = result.ModifiedCount;
        if (modified > 0)
        {
            _logger.LogInformation("BackfillShareVisibility: 把 {Count} 条空 Visibility 的存量分享显式写为 public（清理性 backfill）", modified);
        }
        return (int)modified;
    }

    // ─────────────────────────────────────────────
    // 用户名查找（兼容旧分享没有 CreatedByName 的情况）
    // ─────────────────────────────────────────────

    private async Task<string?> LookupDisplayNameAsync(string userId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(userId)) return null;
        var user = await _db.Users.Find(x => x.UserId == userId)
            .Project(Builders<User>.Projection.Expression(u => u.DisplayName))
            .FirstOrDefaultAsync(ct);
        return string.IsNullOrWhiteSpace(user) ? null : user;
    }

    private async Task<string?> LookupAvatarFileNameAsync(string userId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(userId)) return null;
        var avatar = await _db.Users.Find(x => x.UserId == userId)
            .Project(Builders<User>.Projection.Expression(u => u.AvatarFileName))
            .FirstOrDefaultAsync(ct);
        return string.IsNullOrWhiteSpace(avatar) ? null : avatar;
    }

    private static string BuildSharePreviewPath(WebPageShareLink share)
        => share.ShortSeq > 0 ? $"/s/{share.ShortSeq}" : $"/s/wp/{share.Token}";

    private static string ViewerDedupeKey(ShareViewLog log)
    {
        if (!string.IsNullOrWhiteSpace(log.ViewerUserId))
            return $"u:{log.ViewerUserId}";
        if (!string.IsNullOrWhiteSpace(log.IpAddress))
            return $"ip:{log.IpAddress}";
        if (!string.IsNullOrWhiteSpace(log.UserAgent))
            return $"ua:{log.UserAgent}";
        return "anonymous";
    }

    private static string ResolveViewerName(ShareViewLog log, IReadOnlyDictionary<string, User> viewerMap)
    {
        if (!string.IsNullOrWhiteSpace(log.ViewerUserId) && viewerMap.TryGetValue(log.ViewerUserId, out var user))
        {
            if (!string.IsNullOrWhiteSpace(user.DisplayName)) return user.DisplayName;
            if (!string.IsNullOrWhiteSpace(user.Username)) return user.Username;
        }
        if (!string.IsNullOrWhiteSpace(log.ViewerName)) return log.ViewerName;
        return "匿名访客";
    }

    private static string? ResolveViewerAvatar(ShareViewLog log, IReadOnlyDictionary<string, User> viewerMap)
    {
        if (!string.IsNullOrWhiteSpace(log.ViewerUserId)
            && viewerMap.TryGetValue(log.ViewerUserId, out var user)
            && !string.IsNullOrWhiteSpace(user.AvatarFileName))
            return user.AvatarFileName;
        return string.IsNullOrWhiteSpace(log.ViewerAvatarFileName) ? null : log.ViewerAvatarFileName;
    }

    private static string BuildClientSummary(string? userAgent, string? ipAddress)
    {
        var parts = new List<string>();
        var ua = userAgent ?? string.Empty;
        if (ua.Contains("Mobile", StringComparison.OrdinalIgnoreCase) ||
            ua.Contains("Android", StringComparison.OrdinalIgnoreCase) ||
            ua.Contains("iPhone", StringComparison.OrdinalIgnoreCase))
            parts.Add("移动端");
        else if (!string.IsNullOrWhiteSpace(ua))
            parts.Add("桌面端");

        var browser =
            ua.Contains("Edg/", StringComparison.OrdinalIgnoreCase) ? "Edge" :
            ua.Contains("Chrome/", StringComparison.OrdinalIgnoreCase) ? "Chrome" :
            ua.Contains("Safari/", StringComparison.OrdinalIgnoreCase) ? "Safari" :
            ua.Contains("Firefox/", StringComparison.OrdinalIgnoreCase) ? "Firefox" :
            null;
        if (browser != null) parts.Add(browser);

        var maskedIp = MaskIp(ipAddress);
        if (!string.IsNullOrWhiteSpace(maskedIp)) parts.Add(maskedIp);
        return parts.Count == 0 ? "未知来源" : string.Join(" · ", parts);
    }

    private static string TruncateComment(string? content)
    {
        var text = (content ?? string.Empty).Trim();
        return text.Length <= 80 ? text : text[..80] + "…";
    }

    // ─────────────────────────────────────────────
    // 保存分享站点
    // ─────────────────────────────────────────────

    public async Task<SaveSharedSiteResult> SaveSharedSiteAsync(
        string token, string? password, string userId, CancellationToken ct)
    {
        // 1. 验证分享链接
        var share = await _db.WebPageShareLinks.Find(x => x.Token == token).FirstOrDefaultAsync(ct);
        if (share == null || share.IsRevoked || share.FixedRevision != null)
            return new SaveSharedSiteResult { Error = "分享链接不存在或已失效", HttpStatus = 404 };

        if (share.ExpiresAt.HasValue && share.ExpiresAt.Value < DateTime.UtcNow)
            return new SaveSharedSiteResult { Error = "分享链接已过期", HttpStatus = 400 };

        // Visibility 校验（PR #685 Codex P2 反馈：/save 不能绕过 /view 的 owner-only 防盗）
        var visGate = await EnforceShareVisibilityAsync(share, userId, ct);
        if (visGate is { } vg)
            return new SaveSharedSiteResult { Error = vg.Error, HttpStatus = vg.HttpStatus };

        var gate = await EnforceShareAccessAsync(share, password, userId, ct);
        if (gate is { } g)
            return new SaveSharedSiteResult { Error = g.Error, HttpStatus = g.HttpStatus, RetryAfterSeconds = g.RetryAfter };

        // 2. 禁止保存自己的分享
        if (share.CreatedBy == userId)
            return new SaveSharedSiteResult { Error = "不能保存自己创建的分享", HttpStatus = 400 };

        // 3. 去重：检查是否已经保存过此分享
        var alreadyExists = await _db.HostedSites.CountDocumentsAsync(
            x => x.OwnerUserId == userId && x.SourceType == "saved-share" && x.SourceRef == token,
            cancellationToken: ct);

        if (alreadyExists > 0)
            return new SaveSharedSiteResult { AlreadySaved = true };

        // 3. 获取原始站点
        var siteIds = share.SiteIds.Count > 0 ? share.SiteIds : new List<string>();
        if (share.SiteId != null && !siteIds.Contains(share.SiteId))
            siteIds.Insert(0, share.SiteId);

        var originalSites = await _db.HostedSites.Find(x => siteIds.Contains(x.Id)).ToListAsync(ct);
        if (originalSites.Count == 0)
            return new SaveSharedSiteResult { Error = "分享的站点已被删除", HttpStatus = 404 };

        // 4. 为用户创建独立对象副本。保存后的生命周期不能继续依赖原站对象，
        // 否则原站发布或删除时会把副本仍引用的 key 一并清掉。
        var savedSites = new List<HostedSite>();
        var copiedKeys = new List<string>();
        var saveAttemptId = Guid.NewGuid().ToString("N");

        // 这个循环的每一次离开，都可能发生在「前面几个站点已经上传完对象」之后，而它们全都
        // 排在 InsertManyAsync 之前——也就是说此刻这些对象没有任何 HostedSite 认领，不做登记
        // 就再也没人知道它们存在。去重那一关看的是 HostedSite，插入没发生就不算数，于是用户
        // 每重试一次就多一批孤儿对象。所有离开共用同一个收尾，不许各写各的。
        //
        // 「离开」不止 return：finally 里释放借用围栏那一步（写 Mongo）抛出来的话，异常会
        // 直接穿过整个方法，一个 return 都不经过。所以循环外面还罩了一层 catch → 收尾 → 重抛，
        // 让「任何方式离开复制阶段都会收尾」成为结构上成立的事，而不是逐个出口数出来的。
        async Task DiscardCopiedObjectsAsync()
        {
            foreach (var key in copiedKeys)
            {
                await PersistAndTryCleanupLateGeneratedAssetAsync(
                    saveAttemptId,
                    userId,
                    key,
                    CancellationToken.None);
            }
        }

        try
        {
            foreach (var original in originalSites)
            {
                if (original.Files.Count(file =>
                        string.Equals(file.Path, original.EntryFile, StringComparison.OrdinalIgnoreCase)) != 1)
                {
                    await DiscardCopiedObjectsAsync();
                    return new SaveSharedSiteResult { Error = "分享源内容不完整，请联系分享者重新发布", HttpStatus = 409 };
                }
                var savedSiteId = Guid.NewGuid().ToString("N");
                var savedFiles = new List<HostedSiteFile>();
                var sourceKeys = original.Files
                    .Select(file => file.CosKey)
                    .Where(key => !string.IsNullOrWhiteSpace(key))
                    .Distinct(StringComparer.Ordinal)
                    .ToArray();
                try
                {
                    // 把当前源对象借用登记到原站的持久发布围栏。原站即使在复制期间完成发布，
                    // 其旧对象清理器也必须等本次复制释放围栏；进程崩溃则由租约到期自动解锁。
                    if (sourceKeys.Length > 0)
                    {
                        await ReservePublishKeysAsync(
                            original.Id,
                            EffectiveContentVersion(original),
                            sourceKeys,
                            DateTime.UtcNow);
                    }
                }
                catch (InvalidOperationException)
                {
                    await DiscardCopiedObjectsAsync();
                    return new SaveSharedSiteResult { Error = "分享内容正在变化，请刷新后重试", HttpStatus = 409 };
                }
                try
                {
                    foreach (var file in original.Files)
                    {
                        if (CopyInStorage(file.Path, file.Size))
                        {
                            var copied = await CopyAssetAsync(file, savedSiteId, ct);
                            copiedKeys.Add(copied.CosKey);
                            savedFiles.Add(copied);
                            continue;
                        }
                        var bytes = await _storage.TryDownloadBytesAsync(file.CosKey, ct)
                                    ?? throw new IOException("分享源文件暂时不可用");
                        var key = _storage.BuildSiteKey(savedSiteId, file.Path);
                        await _storage.UploadToKeyAsync(key, bytes, file.MimeType, ct, SiteCacheControl);
                        copiedKeys.Add(key);
                        savedFiles.Add(new HostedSiteFile
                        {
                            Path = file.Path,
                            CosKey = key,
                            Size = bytes.LongLength,
                            MimeType = file.MimeType,
                            IsZipHomepageAsset = file.IsZipHomepageAsset,
                        });
                    }
                }
                catch
                {
                    await DiscardCopiedObjectsAsync();
                    return new SaveSharedSiteResult { Error = "保存分享内容失败，请稍后重试", HttpStatus = 503 };
                }
                finally
                {
                    // 若对象仍是原站当前文件，可原子移除借用产生的 pending；若并发发布已经切换
                    // Files，则只释放 active，保留发布事务写入的 pending 让清理器重新裁决。
                    if (sourceKeys.Length > 0)
                        await ReleaseBorrowedCurrentKeysAsync(original.Id, sourceKeys);
                }
                var saved = new HostedSite
                {
                    Id = savedSiteId,
                    Title = original.Title,
                    Description = original.Description,
                    SourceType = "saved-share",
                    SourceRef = token,
                    CosPrefix = $"web-hosting/sites/{savedSiteId}/",
                    EntryFile = original.EntryFile,
                    SiteUrl = AppendVersion(
                        _storage.BuildUrlForKey(savedFiles.Single(file =>
                            string.Equals(file.Path, original.EntryFile, StringComparison.OrdinalIgnoreCase)).CosKey),
                        original.ContentVersion),
                    ContentVersion = original.ContentVersion,
                    Files = savedFiles,
                    TotalSize = savedFiles.Sum(file => file.Size),
                    Tags = original.Tags.ToList(),
                    Folder = original.Folder,
                    CoverImageUrl = await _storage.CopyAsync(original.Id, savedSiteId, original.CoverImageUrl, ct),
                    WrappedAssetType = original.WrappedAssetType,
                    IsSlideDeck = original.IsSlideDeck,
                    SlideNavCompatVersion = original.SlideNavCompatVersion,
                    OwnerUserId = userId,
                };
                savedSites.Add(saved);
            }
        }
        catch
        {
            try
            {
                await DiscardCopiedObjectsAsync();
            }
            catch (Exception cleanupError)
            {
                // 收尾自己也炸了就只记一笔：把它抛出去会盖掉真正有信息量的那个异常。
                _logger.LogWarning(cleanupError, "保存分享失败后清理已复制对象未完成: saveAttemptId={SaveAttemptId}", saveAttemptId);
            }
            throw;
        }

        try
        {
            await _db.HostedSites.InsertManyAsync(savedSites, cancellationToken: ct);
        }
        catch
        {
            var savedSiteIds = savedSites.Select(item => item.Id).ToArray();
            var insertedCopies = await _db.HostedSites
                .Find(site => savedSiteIds.Contains(site.Id))
                .ToListAsync(CancellationToken.None);
            var keysOwnedByInsertedCopies = insertedCopies
                .SelectMany(site => site.Files)
                .Select(file => file.CosKey)
                .ToHashSet(StringComparer.Ordinal);
            foreach (var insertedCopy in insertedCopies)
            {
                try
                {
                    await PersistHostedSiteDeletionIntentAsync(insertedCopy, userId, CancellationToken.None);
                    await TryRunHostedSiteDeletionAsync(
                        insertedCopy.Id,
                        DateTime.UtcNow,
                        ignoreSchedule: true,
                        CancellationToken.None);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "保存分享部分写入后的站点补偿已留在持久账本: siteId={SiteId}", insertedCopy.Id);
                }
            }
            foreach (var key in copiedKeys.Where(key => !keysOwnedByInsertedCopies.Contains(key)))
            {
                await PersistAndTryCleanupLateGeneratedAssetAsync(
                    saveAttemptId,
                    userId,
                    key,
                    CancellationToken.None);
            }
            return new SaveSharedSiteResult { Error = "保存分享内容失败，请稍后重试", HttpStatus = 503 };
        }
        _logger.LogInformation("用户 {UserId} 保存了分享 {Token} 的 {Count} 个站点",
            userId, token, savedSites.Count);

        return new SaveSharedSiteResult
        {
            Saved = true,
            Sites = savedSites.Select(site => AttachDerivedFields(site)!).ToList(),
        };
    }

    // ─────────────────────────────────────────────
    // 内部工具方法
    // ─────────────────────────────────────────────

    private sealed class ZipPlan
    {
        public string? Error;
        public List<(ZipArchiveEntry Entry, string RelativePath, string Mime)> Items = new();
        public string EntryFile = string.Empty;
        public string? GeneratedEntry;
        public string? MarkdownSource;
        public (string Path, string Mime)? AssetEntry;

        public IEnumerable<string> Paths => Items.Select(item => item.RelativePath)
            .Concat(GeneratedEntry == null ? Array.Empty<string>() : new[] { GeneratedEntry });
    }

    internal static string? ValidateZipFileCount(int fileCount)
        => fileCount > MaxZipFileCount
            ? $"ZIP 包含的文件数超过上限（{MaxZipFileCount}），请删除无用文件后再上传"
            : null;

    internal static string? ValidateZipManifestSize(IReadOnlyCollection<HostedSiteFile> files)
    {
        var filesDocument = new BsonDocument(
            nameof(HostedSite.Files),
            new BsonArray(files.Select(file => file.ToBsonDocument())));

        return filesDocument.ToBson().Length > MaxZipManifestBsonSize
            ? "ZIP 文件路径信息过多，无法安全保存。请缩短文件名和目录层级，或删除无用文件后再上传"
            : null;
    }

    /// <summary>
    /// ZIP 过滤/计数/限额逻辑的唯一来源（路径穿越、__MACOSX、黑名单后缀、文件数、
    /// 解压总大小、空文件处理、≥1 有效文件）。ValidateZip 与 ExtractAndUploadZip 都走它，
    /// 结构上保证「校验通过」⇔「上传阶段产出 ≥1 文件且不超限」，杜绝两份逻辑各自漂移。
    /// 返回的 Entry 仅在传入 archive 的生命周期内有效。
    /// </summary>
    private ZipPlan PlanZipEntries(ZipArchive archive, string siteId, string? requestedEntry = null, int? requestedEntryIndex = null)
    {
        var plan = new ZipPlan();

        var fileCountError = ValidateZipFileCount(archive.Entries.Count);
        if (fileCountError != null)
        {
            plan.Error = fileCountError;
            return plan;
        }

        var rootPrefix = DetectRootPrefix(archive);
        long totalSize = 0;

        foreach (var entry in archive.Entries)
        {
            var relativePath = entry.FullName.Replace('\\', '/');
            if (relativePath.Length == 0 || relativePath.EndsWith('/') || relativePath.StartsWith('/')
                || relativePath.StartsWith("../", StringComparison.Ordinal)
                || (relativePath.Length > 1 && char.IsAsciiLetter(relativePath[0]) && relativePath[1] == ':'))
                continue;
            if (!string.IsNullOrEmpty(rootPrefix) && relativePath.StartsWith(rootPrefix))
                relativePath = relativePath[rootPrefix.Length..];

            if (relativePath.Contains("..") || Path.IsPathRooted(relativePath))
                continue;
            if (relativePath.StartsWith('.') || relativePath.Contains("/__MACOSX/") || relativePath.StartsWith("__MACOSX/"))
                continue;

            var fileExt = Path.GetExtension(relativePath);
            if (BlockedExtensions.Contains(fileExt))
                continue;

            var singleFileError = HostedSiteUploadLimits.ValidateSingleFileSize(entry.Length, relativePath);
            if (singleFileError != null)
            {
                plan.Error = singleFileError;
                return plan;
            }
            if (entry.Length > MaxExtractedSize - totalSize)
            {
                plan.Error = HostedSiteUploadLimits.ValidateExtractedSize(MaxExtractedSize + 1);
                return plan;
            }
            totalSize += entry.Length;

            if (entry.Length == 0) continue;

            plan.Items.Add((entry, relativePath, GetMimeType(fileExt)));
        }

        if (plan.Items.Count == 0)
        {
            plan.Error = "ZIP 中没有有效文件";
            return plan;
        }

        if (requestedEntry == null && requestedEntryIndex == null)
        {
            plan.EntryFile = SelectEntryPath(plan.Items.Select(item => (item.RelativePath, item.Mime)).ToList()) ?? string.Empty;
        }
        else if (requestedEntryIndex != null || requestedEntry is { Length: > 0 })
        {
            var chosenEntry = requestedEntryIndex is int index && index >= 0 && index < archive.Entries.Count
                ? archive.Entries[index] : null;
            // 浏览器和 .NET 对 ZIP 文件名的解码可能不同，按中央目录位置定位手动选择。
            var chosen = plan.Items.FirstOrDefault(item => requestedEntryIndex != null
                ? ReferenceEquals(item.Entry, chosenEntry)
                : item.Entry.FullName == requestedEntry);
            if (chosen.Entry == null)
            {
                plan.Error = "选定的首页不在可发布文件中，请重新选择首页或使用文件目录";
                return plan;
            }
            if (plan.Items.Any(item => !ReferenceEquals(item.Entry, chosen.Entry)
                && string.Equals(item.RelativePath, chosen.RelativePath, StringComparison.Ordinal)))
            {
                plan.Error = "ZIP 中有多个文件使用同一首页路径，请整理压缩包后重试";
                return plan;
            }
            if (chosen.Mime == "text/html")
                plan.EntryFile = chosen.RelativePath;
            else if (Path.GetExtension(chosen.RelativePath).ToLowerInvariant() is ".md" or ".markdown")
                plan.MarkdownSource = chosen.RelativePath;
            else
                plan.AssetEntry = (chosen.RelativePath, chosen.Mime);
        }

        if (plan.EntryFile.Length == 0)
        {
            var stem = plan.MarkdownSource != null
                ? plan.MarkdownSource[..plan.MarkdownSource.LastIndexOf('.')] + "-map"
                : plan.AssetEntry != null ? "map-file" : "map-directory";
            var usedPaths = plan.Items.Select(item => item.RelativePath).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var name = stem + ".html";
            for (var suffix = 2; usedPaths.Contains(name); suffix++)
                name = $"{stem}-{suffix}.html";
            plan.EntryFile = plan.GeneratedEntry = name;
        }

        var plannedFiles = plan.Items.Select(item => new HostedSiteFile
        {
            Path = item.RelativePath,
            CosKey = _storage.BuildSiteKey(siteId, item.RelativePath),
            Size = item.Entry.Length,
            MimeType = item.Mime,
        }).ToList();
        if (plan.GeneratedEntry != null)
            plannedFiles.Add(new HostedSiteFile
            {
                Path = plan.GeneratedEntry,
                CosKey = _storage.BuildSiteKey(siteId, plan.GeneratedEntry),
                MimeType = "text/html",
            });
        plan.Error = ValidateZipManifestSize(plannedFiles);

        return plan;
    }

    /// <summary>
    /// 自动识别优先选择根 index.html、根 index.htm，其次选第一个 HTML。
    /// </summary>
    private static string? SelectEntryPath(IReadOnlyList<(string Path, string MimeType)> items)
        => items.FirstOrDefault(i => i.Path.Equals("index.html", StringComparison.OrdinalIgnoreCase)).Path
           ?? items.FirstOrDefault(i => i.Path.Equals("index.htm", StringComparison.OrdinalIgnoreCase)).Path
           ?? items.FirstOrDefault(i => i.MimeType == "text/html").Path;

    // HTML 需要注入翻页逻辑，Markdown 和其他文本资源需要生成预览。其余大文件按块原样写入。
    public static bool IsLargeBinary(string path, long size) =>
        size > StorageUploadParts.PartSize && IsBinaryAsset(path);

    private static bool IsBinaryAsset(string path)
    {
        var ext = Path.GetExtension(path).ToLowerInvariant();
        return ext is not (".markdown" or ".svg") && !IsZipTextAsset(GetMimeType(ext));
    }

    // 历史版本的资源可能已不在当前文件清单中。长度未知时交给存储端查询，不能假定是小文件。
    internal static bool CopyInStorage(string path, long size) =>
        HostedSiteUploadLimits.IsVideoFile(path)
        || ((size == 0 || size > StorageUploadParts.PartSize) && IsBinaryAsset(path));

    internal async Task<HostedSiteFile?> TryCopyTeamAssetAsync(HostedSiteFile file, string siteId, CancellationToken ct)
    {
        if (CopyInStorage(file.Path, file.Size))
        {
            try { return await CopyAssetAsync(file, siteId, ct); }
            catch (HostedCopySourceMissingException) { return null; }
        }
        var bytes = await _storage.TryDownloadBytesAsync(file.CosKey, ct);
        if (bytes == null) return null;
        var key = _storage.BuildSiteKey(siteId, file.Path);
        await _storage.UploadToKeyAsync(key, bytes, file.MimeType, CancellationToken.None, SiteCacheControl);
        return new HostedSiteFile { Path = file.Path, CosKey = key, Size = bytes.Length, MimeType = file.MimeType,
            IsZipHomepageAsset = file.IsZipHomepageAsset };
    }

    private async Task<HostedSiteFile> CopyAssetAsync(HostedSiteFile file, string siteId, CancellationToken ct)
    {
        var key = _storage.BuildSiteKey(siteId, file.Path);
        var mime = GetMimeType(Path.GetExtension(file.Path));
        var length = await _storage.CopyVideoToKeyAsync(file.CosKey, key, file.Size, mime, ct, SiteCacheControl);
        return new HostedSiteFile { Path = file.Path, CosKey = key, Size = length, MimeType = mime,
            IsZipHomepageAsset = file.IsZipHomepageAsset };
    }

    private async Task<ZipExtractResult> ExtractAndUploadZip(
        string siteId,
        Stream zipStream,
        string? uploadId = null,
        string? versionRoot = null,
        string? requestedEntry = null,
        int? requestedEntryIndex = null)
    {
        var isSlideDeck = false;

        try
        {
            zipStream.Position = 0;
            using var archive = new ZipArchive(zipStream, ZipArchiveMode.Read, leaveOpen: true);

            var plan = PlanZipEntries(archive, siteId, requestedEntry, requestedEntryIndex);
            if (plan.Error != null)
                return new ZipExtractResult { Error = plan.Error };

            var files = new List<HostedSiteFile>();
            long totalSize = 0;

            var totalCount = plan.Items.Count + (plan.GeneratedEntry == null ? 0 : 1);
            var doneCount = 0;
            var plannedEntry = plan.EntryFile;
            string? markdown = null;
            string? assetPreview = null;
            var truncatedAssetPreview = false;

            foreach (var (entry, relativePath, mimeType) in plan.Items)
            {

                await _uploadProgress.ReportAsync(uploadId, new UploadProgressSnapshot
                {
                    DoneFiles = doneCount,
                    TotalFiles = totalCount,
                    EntryFile = plannedEntry,
                    CurrentPath = relativePath,
                    CurrentSize = entry.Length,
                });

                using var entryStream = entry.Open();
                if (IsLargeBinary(relativePath, entry.Length))
                {
                    var path = string.IsNullOrWhiteSpace(versionRoot) ? relativePath : $"{versionRoot}/{relativePath}";
                    var key = _storage.BuildSiteKey(siteId, path);
                    await _storage.UploadStreamToKeyAsync(key, entryStream, entry.Length, mimeType,
                        CancellationToken.None, SiteCacheControl);
                    files.Add(new HostedSiteFile { Path = relativePath, CosKey = key, Size = entry.Length,
                        MimeType = mimeType, IsZipHomepageAsset = relativePath == plan.AssetEntry?.Path });
                    totalSize += entry.Length;
                    doneCount++;
                    continue;
                }
                var entryBytes = await ReadZipEntryAsync(entryStream, entry.Length);

                if (relativePath == plan.MarkdownSource)
                    markdown = Encoding.UTF8.GetString(entryBytes);
                if (relativePath == plan.AssetEntry?.Path && IsZipTextAsset(mimeType))
                {
                    const int previewByteLimit = 64 * 1024;
                    truncatedAssetPreview = entryBytes.Length > previewByteLimit;
                    assetPreview = Encoding.UTF8.GetString(entryBytes.AsSpan(0, Math.Min(entryBytes.Length, previewByteLimit)))
                        .TrimStart('\uFEFF');
                }
                if (mimeType == "text/html")
                {
                    entryBytes = InjectSlideNavCompat(RewriteAbsolutePathsInHtml(entryBytes, relativePath));
                    // 只认入口文件的签名：ZIP 里可能夹着别人的 deck 示例，那不代表这个站是幻灯片
                    if (string.Equals(relativePath, plannedEntry, StringComparison.OrdinalIgnoreCase))
                        isSlideDeck = DetectSlideDeck(entryBytes);
                }

                await UploadFile(relativePath, entryBytes, mimeType);
                doneCount++;
            }

            if (plan.GeneratedEntry != null)
            {
                var html = plan.AssetEntry is { } asset
                    ? RenderZipAssetEntry(asset.Path, asset.Mime, assetPreview, truncatedAssetPreview)
                    : markdown == null
                        ? RenderZipDirectory(files.Select(file => file.Path))
                        : WebFolderService.RenderMarkdownToHtml(markdown.TrimStart('\uFEFF'), Path.GetFileNameWithoutExtension(plan.MarkdownSource!));
                await UploadFile(plannedEntry, RewritePublishedEntryHtml(Encoding.UTF8.GetBytes(html), plannedEntry, bridgeOnly: true), "text/html");
            }

            return new ZipExtractResult { Files = files, EntryFile = plannedEntry, TotalSize = totalSize, IsSlideDeck = isSlideDeck };

            async Task UploadFile(string path, byte[] bytes, string mime)
            {
                var storagePath = string.IsNullOrWhiteSpace(versionRoot) ? path : $"{versionRoot}/{path}";
                var key = _storage.BuildSiteKey(siteId, storagePath);
                await _storage.UploadToKeyAsync(key, bytes,
                    mime == "text/html" ? "text/html; charset=utf-8" : mime, CancellationToken.None, SiteCacheControl);
                files.Add(new HostedSiteFile { Path = path, CosKey = key, Size = bytes.Length, MimeType = mime,
                    IsZipHomepageAsset = path == plan.AssetEntry?.Path });
                totalSize += bytes.Length;
            }
        }
        catch (InvalidDataException)
        {
            return new ZipExtractResult { Error = "无效的 ZIP 文件" };
        }
    }

    private static bool IsZipTextAsset(string mimeType)
        => mimeType.StartsWith("text/", StringComparison.Ordinal)
           || mimeType is "application/json" or "application/xml" or "application/javascript";

    private static string EncodeZipAssetUrl(string path)
        => "./" + WebUtility.HtmlEncode(string.Join('/', path.Split('/').Select(Uri.EscapeDataString)));

    internal static string RenderZipAssetEntry(string path, string mimeType, string? textPreview, bool truncated = false)
    {
        var title = WebUtility.HtmlEncode(Path.GetFileName(path));
        var url = EncodeZipAssetUrl(path);
        var preview = mimeType.Split('/')[0] switch
        {
            "image" => $"""<img src="{url}" alt="{title}">""",
            "video" => $"""<video src="{url}" controls preload="metadata"></video>""",
            "audio" => $"""<audio src="{url}" controls preload="metadata"></audio>""",
            _ => textPreview == null ? string.Empty : $"<pre>{WebUtility.HtmlEncode(textPreview)}</pre>",
        };
        var pdfLink = mimeType == "application/pdf"
            ? $"""<a href="{url}" target="_blank" rel="noopener noreferrer">打开 PDF</a> """
            : string.Empty;
        var previewNote = truncated ? "<p>仅显示文件开头，下载原文件可查看完整内容。</p>" : string.Empty;
        return $$"""
            <!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1"><title>{{title}}</title>
            <style>:root{color-scheme:light dark}body{max-width:56rem;margin:2rem auto;padding:0 1rem;font:1rem/1.65 system-ui,sans-serif}
            h1,pre{overflow-wrap:anywhere}pre{white-space:pre-wrap;padding:1rem;border:1px solid color-mix(in srgb,currentColor 24%,transparent);border-radius:.5rem}
            img,video,audio{display:block;max-width:100%}</style></head><body><main><h1>{{title}}</h1>
            <p>{{pdfLink}}<a href="{{url}}" download id="map-zip-original">下载原文件</a></p>{{previewNote}}{{preview}}</main>
            <script>(function () {
              if (window.parent === window) return;
              let context;
              window.addEventListener('message', function (event) {
                if (event.source === window.parent && event.data?.type === 'map-hosted-zip-original-init') context = event.data;
              });
              document.getElementById('map-zip-original').addEventListener('click', function (event) {
                if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || !context) return;
                event.preventDefault();
                window.parent.postMessage({type:'map-hosted-zip-original-download', siteId:context.siteId, nonce:context.nonce}, '*');
              });
              window.parent.postMessage({type:'map-hosted-pdf-ready'}, '*');
            })();</script></body></html>
            """;
    }

    internal static string RenderZipDirectory(IEnumerable<string> paths)
    {
        var html = new StringBuilder("""
            <!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1"><title>文件目录</title>
            <style>:root{color-scheme:light dark}body{max-width:48rem;margin:2rem auto;padding:0 1rem;font:1rem/1.65 system-ui,sans-serif}
            ul{padding-left:1.5rem}li,h2{overflow-wrap:anywhere}h2{font-size:1rem;margin-top:1.5rem}</style>
            </head><body><main><h1>文件目录</h1>
            """);
        var folders = paths.OrderBy(path => path, StringComparer.Ordinal)
            .GroupBy(path => path[..(path.LastIndexOf('/') + 1)])
            .OrderBy(folder => folder.Key, StringComparer.Ordinal);
        foreach (var folder in folders)
        {
            if (folder.Key.Length > 0) html.Append("<h2>").Append(WebUtility.HtmlEncode(folder.Key)).Append("</h2>");
            html.Append("<ul>");
            foreach (var path in folder)
            {
                html.Append("<li><a href=\"").Append(EncodeZipAssetUrl(path)).Append("\">")
                    .Append(WebUtility.HtmlEncode(path[folder.Key.Length..])).Append("</a></li>");
            }
            html.Append("</ul>");
        }
        return html.Append("</main></body></html>").ToString();
    }

    internal static async Task<byte[]> ReadZipEntryAsync(Stream input, long declaredLength)
    {
        var sizeError = HostedSiteUploadLimits.ValidateSingleFileSize(declaredLength);
        if (sizeError != null) throw new InvalidOperationException(sizeError);
        // 单个资源仍受 500MB 上限保护；只分配一次，不再同时持有 MemoryStream 与 ToArray 副本。
        var output = new byte[checked((int)declaredLength)];
        var offset = 0;
        while (offset < output.Length)
        {
            var read = await input.ReadAsync(output.AsMemory(offset));
            if (read == 0)
                throw new InvalidOperationException("ZIP 文件大小校验失败，请重新导出后再上传");
            offset += read;
        }
        if (await input.ReadAsync(new byte[1]) != 0)
            throw new InvalidOperationException("ZIP 文件大小校验失败，请重新导出后再上传");
        return output;
    }

    /// <summary>
    /// 纯元数据校验 ZIP（不解压内容、不写任何 COS）。与 ExtractAndUploadZip 共用
    /// PlanZipEntries，条件结构上一致。用于重传替换：先校验后写入，失败时零副作用。
    /// </summary>
    internal string? ValidateZip(string siteId, Stream zipStream, int? requestedEntryIndex = null)
    {
        try
        {
            zipStream.Position = 0;
            using var archive = new ZipArchive(zipStream, ZipArchiveMode.Read, leaveOpen: true);
            return PlanZipEntries(archive, siteId, requestedEntryIndex: requestedEntryIndex).Error;
        }
        catch (InvalidDataException)
        {
            return "无效的 ZIP 文件";
        }
    }

    // PlanZipEntries 现在要 siteId 才能算出每个条目的对象键（主干把站点隔离并进了这一层）。
    // 这里只取相对路径，但仍须把 siteId 透传下去，不能用空串糊过去——那会让键前缀失去站点作用域。
    private string[] GetValidatedZipPaths(Stream zipStream, string siteId, string? requestedEntry, int? requestedEntryIndex)
    {
        try
        {
            zipStream.Position = 0;
            using var archive = new ZipArchive(zipStream, ZipArchiveMode.Read, leaveOpen: true);
            var plan = PlanZipEntries(archive, siteId, requestedEntry, requestedEntryIndex);
            if (plan.Error != null)
                throw new InvalidOperationException(plan.Error);
            return plan.Paths.ToArray();
        }
        catch (InvalidDataException)
        {
            throw new InvalidOperationException("无效的 ZIP 文件，请重新打包后上传");
        }
    }

    private static string? DetectRootPrefix(ZipArchive archive)
    {
        string? commonPrefix = null;
        foreach (var entry in archive.Entries)
        {
            var path = entry.FullName.Replace('\\', '/');
            if (path.Length == 0 || path.EndsWith('/')) continue;
            var slashIdx = path.IndexOf('/');
            if (slashIdx < 0) return null;
            var prefix = path[..(slashIdx + 1)];
            if (commonPrefix == null) commonPrefix = prefix;
            else if (commonPrefix != prefix) return null;
        }
        return commonPrefix;
    }

    internal static string GetMimeType(string ext)
    {
        if (string.IsNullOrEmpty(ext)) return "application/octet-stream";
        return HostedSiteUploadLimits.VideoMimeType(ext)
            ?? (MimeMap.TryGetValue(ext, out var mime) ? mime : "application/octet-stream");
    }

    private static byte[] RewriteAbsolutePathsInHtml(byte[] htmlBytes, string entryFile)
    {
        var html = System.Text.Encoding.UTF8.GetString(htmlBytes);
        var depth = entryFile.Count(c => c == '/');
        var prefix = depth > 0 ? string.Concat(Enumerable.Repeat("../", depth)) : "./";
        html = Regex.Replace(html, """(?<attr>(?:src|href|action)\s*=\s*["'])\/(?!\/)""",
            m => m.Groups["attr"].Value + prefix,
            RegexOptions.IgnoreCase);
        return System.Text.Encoding.UTF8.GetBytes(html);
    }

    /// <summary>
    /// 发布入口的唯一重写路径。声明式安全产物仍执行相对路径改写，但绝不重新引入脚本。
    /// </summary>
    internal static byte[] RewritePublishedEntryHtml(byte[] htmlBytes, string entryFile) =>
        InjectSlideNavCompat(RewriteAbsolutePathsInHtml(htmlBytes, entryFile));

    internal static byte[] RewritePublishedEntryHtml(byte[] htmlBytes, string entryFile, bool bridgeOnly) =>
        InjectSlideNavCompat(RewriteAbsolutePathsInHtml(htmlBytes, entryFile), bridgeOnly);

    // ─────────────────────────────────────────────
    // 幻灯片翻页方向兼容垫片
    // ─────────────────────────────────────────────

    // 垫片版本号：垫片脚本逻辑每次实质修改都要 +1。上传时把站点 SlideNavCompatVersion
    // 标为此值；startup backfill 把 < 此值的存量站点重新注入升级（无需用户重传）。
    // v1：框架感知 + 合成左右键兜底（对忽略 isTrusted 的自定义 deck 无效）
    // v2：改「可靠驱动优先」，新增任意带 next()/prev() 的自定义元素（如 deck-stage）直驱
    // v3：分档 + 透明可控 —— 高可信自动开（角落提示条可关）、低可信(.slide≥2)仅邀请不劫持
    // v4：一律邀请式 —— 任何情况都不自动劫持键盘，必须用户点角落「开启」才生效（会话内记住）
    // v5：幻灯片判定后主动聚焦页面主体，避免新窗口/iframe 预览必须先点内容区才接收快捷键。
    // v6：所有托管 HTML 都在加载后尝试聚焦内部文档；幻灯片判断只决定是否启用翻页兼容 UI。
    private const int SlideNavVersion = 12;

    // 注入块起始标记。注入块形如 {marker}<script>...</script>，剥离时从 marker 找到其后
    // 第一个 </script> 一并删除，因此升级垫片版本时旧块会被整体替换而非被「幂等跳过」。
    private const string SlideNavMarker = "<!--map-slide-nav-compat-->";
    private const string SlideNavBridgeOnlyMarker = "<!--map-slide-nav-bridge-only-->";

    /// <summary>
    /// 给幻灯片类 HTML 注入翻页方向兼容垫片，让只认左右方向键的 PPT 导出页也能用
    /// 上下方向键 / 空格 / PageUp-Down / 滚轮 / 触摸滑动翻页（反之亦然）。
    ///
    /// 设计要点：
    /// - 跨域 iframe 无法从父页面拦截键盘，垫片必须随内容下发、在 iframe 内部运行。
    /// - 保守接管：运行时判定是幻灯片（reveal/Swiper/impress/slidev、带 next-prev 的自定义元素、
    ///   .slide ≥2、scroll-snap）才接管，普通滚动网页不碰。
    /// - 可靠驱动优先：调 deck 自身导航 API（规避合成事件 isTrusted=false 被忽略）。
    /// - 升级安全：先剥离任何旧版本注入块（从 marker 到其后第一个 &lt;/script&gt;），再插入当前版本，
    ///   因此垫片代码升级后重跑会把旧块换成新块，而不是被旧 marker 幂等跳过。
    /// - 上传路径即时注入；startup backfill 对存量站点补注入（HostedSiteBackfillService）。
    /// </summary>

    /// <summary>
    /// 扫入口 HTML 判断是不是一套幻灯片。只认真实签名（框架脚本名 / 约定类名），
    /// 只看前 200KB —— 签名都在 head 与首屏结构里，整页扫大文件不划算。
    /// 与前端 slideDeck.ts 是同一份签名表，改一处要同步改另一处。
    /// </summary>
    /// <summary>
    /// 各家幻灯框架在 HTML 里留下的痕迹。**唯一口径在前端 slideDeck.ts**，这里是它的
    /// 后端对应实现；两边由 slideDeckParity.test.ts 钉住，改一边不改另一边就会红。
    /// </summary>
    private static readonly System.Text.RegularExpressions.Regex[] SlideDeckSignatures =
    {
        // reveal.js：容器 class="reveal" + 内层 .slides，两者同时出现才算
        new(@"class\s*=\s*[""'][^""']*\breveal\b[^""']*[""'][\s\S]{0,4000}class\s*=\s*[""'][^""']*\bslides\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        new(@"\breveal(?:\.min)?\.js\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        new(@"\bReveal\.initialize\s*\(", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        // impress.js
        new(@"\bid\s*=\s*[""']impress[""']", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        new(@"\bimpress(?:\.min)?\.js\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        // remark / remarkjs
        new(@"\bremark\.create\s*\(", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
        // deck.js
        new(@"\bdeck(?:\.min)?\.js\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase),
    };

    private static bool DetectSlideDeck(byte[] htmlBytes)
    {
        if (htmlBytes.Length == 0) return false;
        var take = Math.Min(htmlBytes.Length, 200 * 1024);
        var head = System.Text.Encoding.UTF8.GetString(htmlBytes, 0, take);
        // 判据必须与阅读页那份**等价**：前端 slideDeck.ts 的 DECK_SIGNATURES 是唯一口径，
        // 这里是它在后端的对应实现（跨语言，没法共用一份代码，所以用守卫钉住两边一致：
        // prd-admin/src/components/web-hosting/slideDeckParity.test.ts）。
        //
        // 原先是裸子串匹配，两处对不上：
        //   - `class="reveal"` 单独就算 deck，而 reveal 是很常见的动画 class 名；
        //     前端刻意要求**同时**出现内层 .slides 容器才算。
        //   - 子串写死了双引号，`class='reveal'` 或 `class="a reveal b"` 都漏。
        // 后果是同一个页面：卡片标「幻灯片」，阅读页却当普通网页——两种说法都来自我们自己。
        return SlideDeckSignatures.Any(re => re.IsMatch(head));
    }

    private static byte[] InjectSlideNavCompat(byte[] htmlBytes, bool bridgeOnly = false)
    {
        var html = System.Text.Encoding.UTF8.GetString(htmlBytes);

        // 可信 OpenDesign 演示稿已经浏览器质检证明自带导航。托管层只保留父窗口桥接，
        // 不再叠加角落邀请条或键盘接管。标记随注入块一起移除，但先记住其语义，
        // 保证后续走普通二参规范化时仍不会恢复第二套 UI。
        bridgeOnly = bridgeOnly || html.Contains(SlideNavBridgeOnlyMarker, StringComparison.Ordinal);

        // 没有任何 HTML 结构信号（既无 </body> 也无 </html> 也无 <html）的内容不处理，
        // 避免把脚本塞进纯文本/JSON 等被误判为 text/html 的文件。
        if (html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase) < 0 &&
            html.LastIndexOf("</html>", StringComparison.OrdinalIgnoreCase) < 0 &&
            html.IndexOf("<html", StringComparison.OrdinalIgnoreCase) < 0)
            return htmlBytes;

        // 1) 剥离已有注入块（任何旧版本）：从 marker 到其后第一个 </script>
        var start = html.IndexOf(SlideNavMarker, StringComparison.Ordinal);
        if (start >= 0)
        {
            var close = html.IndexOf("</script>", start, StringComparison.OrdinalIgnoreCase);
            html = close >= 0
                ? html.Remove(start, (close + "</script>".Length) - start)
                : html.Remove(start, SlideNavMarker.Length); // 只有裸 marker 没脚本，删掉 marker
        }

        // 安全生成产物以声明式 HTML/CSS 为边界。严格 CSP 已禁止 script 时继续塞入垫片，
        // 即使浏览器不执行，也会破坏“产物不含可执行内容”的可审计合同。
        // 先剥离历史垫片再返回，保证曾被旧版本污染的页面下一次发布也能恢复干净。
        if (HasDeclarativeOnlyPolicy(html))
            return System.Text.Encoding.UTF8.GetBytes(HostedSiteAnnotationRuntime.Strip(html));

        // 2) 插入当前版本注入块（剥离后重新定位锚点）
        var bodyIdx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        var htmlIdx = html.LastIndexOf("</html>", StringComparison.OrdinalIgnoreCase);
        var compatScript = bridgeOnly ? SlideNavBridgeOnlyCompatScript : SlideNavCompatScript;
        string injected = bodyIdx >= 0
            ? html[..bodyIdx] + compatScript + html[bodyIdx..]
            : (htmlIdx >= 0 ? html[..htmlIdx] + compatScript + html[htmlIdx..]
                            : html + compatScript);

        return System.Text.Encoding.UTF8.GetBytes(HostedSiteAnnotationRuntime.Inject(injected));
    }

    public static bool HasDeclarativeOnlyPolicy(string html)
    {
        if (Regex.IsMatch(
                html,
                @"\bdata-map-artifact-mode\s*=\s*([""'])declarative-only\1",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            return true;

        foreach (Match meta in Regex.Matches(
                     html,
                     @"<meta\b[^>]*>",
                     RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
        {
            var tag = meta.Value;
            var httpEquiv = ReadQuotedAttribute(tag, "http-equiv");
            if (!string.Equals(httpEquiv, "content-security-policy", StringComparison.OrdinalIgnoreCase))
                continue;
            var content = ReadQuotedAttribute(tag, "content");
            if (string.IsNullOrWhiteSpace(content)) continue;

            string? defaultSource = null;
            string? scriptSource = null;
            foreach (var directive in content.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var parts = directive.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length == 0) continue;
                if (parts[0].Equals("default-src", StringComparison.OrdinalIgnoreCase))
                    defaultSource = string.Join(' ', parts.Skip(1));
                else if (parts[0].Equals("script-src", StringComparison.OrdinalIgnoreCase))
                    scriptSource = string.Join(' ', parts.Skip(1));
            }

            // script-src 会覆盖 default-src：只有唯一来源为 'none' 才能证明脚本被禁用。
            var effective = scriptSource ?? defaultSource;
            if (string.Equals(effective, "'none'", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static string? ReadQuotedAttribute(string tag, string attribute)
    {
        var match = Regex.Match(
            tag,
            $@"\b{Regex.Escape(attribute)}\s*=\s*([""'])(.*?)\1",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Singleline);
        return match.Success ? match.Groups[2].Value.Trim() : null;
    }

    // 注入的运行时脚本：自包含 IIFE，全部用单引号避免 C# verbatim 字符串的双引号转义。
    private static readonly string SlideNavBridgeOnlyCompatScript = SlideNavCompatScript
        .Replace(
            SlideNavMarker,
            SlideNavMarker + SlideNavBridgeOnlyMarker,
            StringComparison.Ordinal)
        .Replace(
            "  function decide(){\n    if (decided) return;",
            "  function decide(){\n    if (decided) return;\n    decided = true; driver = resolveDriver(); return;",
            StringComparison.Ordinal);

    private const string SlideNavCompatScript = SlideNavMarker + @"<script>
(function(){
  if (window.__mapSlideNavCompat) return;
  window.__mapSlideNavCompat = true;
  var SNAP_AXIS = null, scroller = null, driver = null;
  var bridgeDocumentId = null, revealBridgeBound = false;
  var navOn = false, decided = false, pill = null;
  // 记住用户对「本 deck」的选择（on/off）。用 sessionStorage（随标签页关闭清空，符合 no-localStorage 约定）
  var KEY = 'mapSlideNav:' + (location.pathname || '');
  function getPref(){ try { return sessionStorage.getItem(KEY); } catch(e){ return null; } }
  function setPref(v){ try { sessionStorage.setItem(KEY, v); } catch(e){} }
  function gcs(el, p){ try { return getComputedStyle(el)[p] || ''; } catch(e){ return ''; } }
  function findSnapScroller(){
    var cands = [document.scrollingElement, document.documentElement, document.body];
    var main = document.querySelector('.slides, .reveal .slides, .swiper-wrapper, [class*=slides], main, #app');
    if (main) cands.push(main);
    for (var i=0;i<cands.length;i++){
      var el = cands[i]; if (!el) continue;
      var st = gcs(el, 'scrollSnapType') || gcs(el, 'scroll-snap-type');
      if (st && /mandatory|proximity/.test(st)){
        scroller = el;
        SNAP_AXIS = /(^|\s)x(\s|$)|inline/.test(st) ? 'x' : ((/(^|\s)y(\s|$)|block/.test(st)) ? 'y' : null);
        return true;
      }
    }
    return false;
  }
  function snap(dir){
    if (!scroller) return;
    if ((SNAP_AXIS||'y') === 'x') scroller.scrollBy({ left: dir*scroller.clientWidth, behavior:'smooth' });
    else scroller.scrollBy({ top: dir*scroller.clientHeight, behavior:'smooth' });
  }
  // 自定义元素（标签含 '-'）且同时暴露 next()/prev() 方法 —— 覆盖 web component 类 deck
  function findDeckElement(){
    var all = document.getElementsByTagName('*');
    for (var i=0;i<all.length;i++){
      var el = all[i];
      if (el.tagName.indexOf('-') > 0 && typeof el.next === 'function' && typeof el.prev === 'function') return el;
    }
    return null;
  }
  // 「可靠驱动」= 高可信信号：直接调 deck 自身导航 API（规避合成事件 isTrusted=false 被忽略）
  function resolveDriver(){
    try {
      if (window.Reveal && typeof window.Reveal.next === 'function')
        return { next: function(){ window.Reveal.next(); }, prev: function(){ window.Reveal.prev(); } };
      var sw = document.querySelector('.swiper, .swiper-container');
      if (sw && sw.swiper)
        return { next: function(){ sw.swiper.slideNext(); }, prev: function(){ sw.swiper.slidePrev(); } };
      if (window.impress){ var im = window.impress(); if (im) return { next: function(){ im.next(); }, prev: function(){ im.prev(); } }; }
      var deck = findDeckElement();
      if (deck) return { next: function(){ deck.next(); }, prev: function(){ deck.prev(); } };
      if (findSnapScroller()) return { next: function(){ snap(1); }, prev: function(){ snap(-1); } };
    } catch(e){}
    return null;
  }
  function bridgeSlides(){
    return document.querySelectorAll('.reveal .slides > section, .swiper-slide, section.slide, [data-slide], .step, .slidev-page');
  }
  function bridgePosition(){
    var nodes = bridgeSlides(), total = nodes.length || 1, current = 0;
    try {
      if (window.Reveal && typeof window.Reveal.getIndices === 'function') current = window.Reveal.getIndices().h || 0;
      else {
        var active = document.querySelector('.swiper-slide-active, .reveal .slides > section.present, section.slide.active, [data-slide].active, .step.active, .slidev-page.active');
        if (active) current = Array.prototype.indexOf.call(nodes, active);
      }
    } catch(e){}
    return { cur: Math.max(0, current) + 1, total: Math.max(1, total) };
  }
  function bridgePost(type){
    if (!bridgeDocumentId || window.parent === window) return;
    var payload = { type:type, documentId:bridgeDocumentId };
    if (type === 'map-ppt-slide') {
      var position = bridgePosition(); payload.cur = position.cur; payload.total = position.total;
    }
    try { window.parent.postMessage(payload, '*'); } catch(e){}
  }
  function bridgeGoto(index){
    var target = Math.max(0, Math.floor(index));
    try {
      if (window.Reveal && typeof window.Reveal.slide === 'function') { window.Reveal.slide(target); return true; }
      var sw = document.querySelector('.swiper, .swiper-container');
      if (sw && sw.swiper && typeof sw.swiper.slideTo === 'function') { sw.swiper.slideTo(target); return true; }
      if (scroller) {
        if ((SNAP_AXIS||'y') === 'x') scroller.scrollTo({ left:target*scroller.clientWidth, behavior:'smooth' });
        else scroller.scrollTo({ top:target*scroller.clientHeight, behavior:'smooth' });
        return true;
      }
    } catch(e){}
    return false;
  }
  function bindBridge(){
    if (revealBridgeBound || !window.Reveal || typeof window.Reveal.on !== 'function') return;
    revealBridgeBound = true;
    try { window.Reveal.on('slidechanged', function(){ bridgePost('map-ppt-slide'); }); } catch(e){}
  }
  window.addEventListener('message', function(event){
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    var data = event.data;
    if (data.type === 'map-ppt-init') {
      if (typeof data.documentId !== 'string' || data.documentId.length < 1 || data.documentId.length > 128) return;
      bridgeDocumentId = data.documentId; driver = resolveDriver(); bindBridge();
      bridgePost('map-ppt-ready'); bridgePost('map-ppt-slide'); return;
    }
    if (!bridgeDocumentId) return;
    if (data.type === 'map-ppt-nav' && (data.dir === 'next' || data.dir === 'prev')) {
      if (!driver) driver = resolveDriver();
      if (driver) data.dir === 'next' ? driver.next() : driver.prev();
      setTimeout(function(){ bridgePost('map-ppt-slide'); }, 80);
    } else if (data.type === 'map-ppt-goto' && typeof data.h === 'number' && isFinite(data.h)) {
      bridgeGoto(data.h); setTimeout(function(){ bridgePost('map-ppt-slide'); }, 80);
    }
  }, false);
  window.addEventListener('hashchange', function(){ bridgePost('map-ppt-slide'); });
  // 低可信信号：仅靠 .slide 类元素 ≥2（最易误判，故只用于「邀请」不自动劫持）
  function looseSlides(){
    return document.querySelectorAll('.swiper-slide, .reveal .slides > section, section.slide, .slide, [data-slide], .step, .slidev-page').length >= 2;
  }
  var SYN = '__mapSyn';
  function synthArrow(dir){
    var ev = new KeyboardEvent('keydown', { key: dir>0?'ArrowRight':'ArrowLeft', code: dir>0?'ArrowRight':'ArrowLeft', keyCode: dir>0?39:37, which: dir>0?39:37, bubbles:true, cancelable:true });
    ev[SYN] = true;
    (document.activeElement || document.body || document).dispatchEvent(ev);
  }
  function inEditable(t){ return !!(t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)); }
  function focusDeck(){
    try {
      if (inEditable(document.activeElement)) return;
      var t = document.body || document.documentElement;
      if (!t) return;
      if (!t.hasAttribute('tabindex')) t.setAttribute('tabindex', '-1');
      if (typeof t.focus === 'function') t.focus({ preventScroll:true });
      if (typeof window.focus === 'function') window.focus();
    } catch(e){}
  }
  function bootFocus(){
    focusDeck();
    setTimeout(focusDeck, 80);
    setTimeout(focusDeck, 240);
  }
  function onKey(e){
    if (e[SYN] || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (inEditable(e.target)) return;
    var k = e.key;
    var isVert = (k === 'ArrowDown' || k === 'ArrowUp');
    var isSpace = (k === ' ' || k === 'Spacebar');
    var dir = (k === 'ArrowDown' || k === 'PageDown' || (isSpace && !e.shiftKey)) ? 1
            : ((k === 'ArrowUp' || k === 'PageUp' || (isSpace && e.shiftKey)) ? -1 : 0);
    if (!dir) return; // 左右键交给页面原生处理
    if (!driver) driver = resolveDriver();
    if (driver){ dir>0 ? driver.next() : driver.prev(); e.preventDefault(); e.stopPropagation(); return; }
    if (isVert) synthArrow(dir); // 无可靠驱动：仅上下键尽力合成，不抑制原生
  }
  var wheelLock = 0;
  function onWheel(e){
    if (!(scroller && SNAP_AXIS === 'x')) return;
    if (Date.now() < wheelLock) return;
    var dy = e.deltaY||0, dx = e.deltaX||0;
    if (Math.abs(dy) <= Math.abs(dx) || dy === 0) return;
    snap(dy > 0 ? 1 : -1); e.preventDefault(); wheelLock = Date.now() + 600;
  }
  var tsx=0, tsy=0;
  function onTouchStart(e){ var t=e.touches&&e.touches[0]; if (t){ tsx=t.clientX; tsy=t.clientY; } }
  function onTouchEnd(e){
    if (!(scroller && SNAP_AXIS === 'x')) return;
    var t = e.changedTouches && e.changedTouches[0]; if (!t) return;
    var dx = t.clientX - tsx, dy = t.clientY - tsy;
    if (Math.abs(dy) < 40 || Math.abs(dy) < Math.abs(dx)) return;
    snap(dy < 0 ? 1 : -1);
  }
  function bindNav(){
    if (navOn) return; navOn = true;
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('wheel', onWheel, { passive:false, capture:true });
    window.addEventListener('touchstart', onTouchStart, { passive:true });
    window.addEventListener('touchend', onTouchEnd, { passive:true });
  }
  function unbindNav(){
    if (!navOn) return; navOn = false;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('wheel', onWheel, true);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchend', onTouchEnd);
  }
  // ── 角落提示条（透明可控）：on=已开启可关，off=邀请开启 ──
  function mk(tag, css, txt){ var e=document.createElement(tag); if(css)e.setAttribute('style',css); if(txt!=null)e.textContent=txt; return e; }
  function removePill(){ if (pill && pill.parentNode) pill.parentNode.removeChild(pill); pill=null; }
  function renderPill(on){
    removePill();
    var box = mk('div', 'position:fixed;left:12px;bottom:12px;z-index:2147483000;display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:999px;font:500 12px/1.4 -apple-system,system-ui,sans-serif;background:rgba(20,20,28,0.74);color:#fff;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);box-shadow:0 4px 16px rgba(0,0,0,.3);opacity:1;transition:opacity .4s;user-select:none;');
    box.appendChild(mk('span', 'width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:'+(on?'#34d399':'#9ca3af')+';'));
    box.appendChild(mk('span', 'white-space:nowrap;', on ? '上下键翻页 已开启' : '幻灯片：上下键翻页?'));
    var btn = mk('button', 'border:none;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;white-space:nowrap;background:'+(on?'rgba(255,255,255,.16)':'rgba(52,211,153,.92)')+';color:'+(on?'#fff':'#06281d')+';', on ? '关闭' : '开启');
    btn.addEventListener('click', function(ev){ ev.stopPropagation(); ev.preventDefault(); if (on) disable(true); else enable(true); });
    box.appendChild(btn);
    (document.documentElement || document.body).appendChild(box);
    pill = box;
    setTimeout(function(){ if (pill === box) box.style.opacity = '0.32'; }, 4500);
    box.addEventListener('mouseenter', function(){ box.style.opacity = '1'; });
    box.addEventListener('mouseleave', function(){ box.style.opacity = '0.32'; });
  }
  function enable(remember){ if (!driver) driver = resolveDriver(); bindNav(); if (remember) setPref('on'); renderPill(true); }
  function disable(remember){ unbindNav(); if (remember) setPref('off'); renderPill(false); }
  // 决策：一律邀请式 —— 无论高/低可信都不自动劫持键盘，只弹角落邀请条，用户主动点「开启」才绑定。
  // 仅当用户本会话已对同一 deck 点过「开启」（sessionStorage='on'）才自动开。非幻灯片：什么都不做。
  function decide(){
    if (decided) return;
    driver = resolveDriver();
    if (!driver && !looseSlides()) return; // 还不像幻灯片：暂不决策，等异步 upgrade 后重试
    decided = true;
    if (getPref() === 'on') enable(false); // 本会话已主动开过 → 直接开
    else renderPill(false);                // 默认仅邀请，绝不自动劫持键盘
  }
  if (document.readyState !== 'loading') { bootFocus(); decide(); }
  document.addEventListener('DOMContentLoaded', function(){ bootFocus(); decide(); });
  window.addEventListener('load', function(){ bootFocus(); decide(); });
  // 框架/自定义元素可能异步 upgrade：未决策则重试
  var tries = 0;
  var timer = setInterval(function(){ if (!decided) decide(); if (decided || ++tries > 30) clearInterval(timer); }, 300);
})();
</script>";

    // ─────────────────────────────────────────────
    // 评论
    // ─────────────────────────────────────────────

    public async Task<HostedSite?> SetCommentsEnabledAsync(string siteId, string userId, bool enabled, CancellationToken ct = default)
    {
        var site = await _db.HostedSites.Find(s => s.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null) return null;

        // 仅 owner / editor 可改评论开关（viewer / 非成员不行）
        var role = site.OwnerUserId == userId ? "owner" : await ResolveSiteRoleAsync(site, userId, ct);
        if (role != "owner" && role != "editor") return null;

        await _db.HostedSites.UpdateOneAsync(
            s => s.Id == siteId,
            Builders<HostedSite>.Update
                .Set(s => s.CommentsEnabled, enabled)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

        site.CommentsEnabled = enabled;
        return AttachDerivedFields(site);
    }

    /// <summary>
    /// 两组开场问题是否等价。用于复用分享时判断"用户这次选的和链接上已有的是不是同一组"，
    /// 避免每次创建都写一次库。顺序敏感（用户排的顺序就是展示顺序，换序也算改动）。
    /// </summary>
    private static bool AskQuestionsEqual(List<string>? a, List<string>? b)
    {
        if (a == null || b == null) return ReferenceEquals(a, b);
        return a.Count == b.Count && a.SequenceEqual(b, StringComparer.Ordinal);
    }

    /// <summary>
    /// 这个用户能不能维护该站点的提问配置。与评论开关同一套角色门：仅 owner / editor。
    /// 提问要烧钱，viewer 更不能碰。
    ///
    /// 抽成唯一判定源，是因为「站点可见」与「可以在站点上写」是两件事，而
    /// <see cref="GetByIdAsync"/> 只答前者（owner 或任一共享团队的成员，含 viewer）。
    /// 拿它当写权限用过一次：提问配置读端点与「重新生成」端点都只判了可见性，
    /// 于是 viewer 能触发一次算在 owner 头上的模型调用、并覆盖掉 owner 手写的题库。
    /// </summary>
    public async Task<bool> CanMaintainAskAsync(string siteId, string userId, CancellationToken ct = default)
    {
        var site = await _db.HostedSites.Find(s => s.Id == siteId).FirstOrDefaultAsync(ct);
        return site != null && await CanMaintainAskAsync(site, userId, ct);
    }

    private async Task<bool> CanMaintainAskAsync(HostedSite site, string userId, CancellationToken ct)
    {
        var role = site.OwnerUserId == userId ? WebHostingRoles.Owner : await ResolveSiteRoleAsync(site, userId, ct);
        return role == WebHostingRoles.Owner || role == WebHostingRoles.Editor;
    }

    public async Task<HostedSite?> SetAskConfigAsync(
        string siteId, string userId, AskConfigUpdate update, CancellationToken ct = default)
    {
        var site = await _db.HostedSites.Find(s => s.Id == siteId).FirstOrDefaultAsync(ct);
        if (site == null) return null;

        if (!await CanMaintainAskAsync(site, userId, ct)) return null;

        // SuggestedQuestions 为 null = 「这次没动题库」，整个题库字段连同 source 一起不写。
        //
        // 为什么必须能表达「不写」而不是每次都写一遍：打开设置抽屉会顺手排一次后台生成，
        // 而抽屉里那份题是**打开那一刻**读到的旧值（多半是空）。owner 在抽屉里只改了个
        // 无关开关就保存，如果无条件回写，他手上那份旧值会盖掉这期间生成好的题；更糟的是
        // 下面的 ownerEdited 会把「旧值 ≠ 新生成的值」判成「他动过手」，从此钉成 manual，
        // 自动生成再也不会补回来。前端因此只在用户真的编辑过题库时才带上这个字段。
        var questions = update.SuggestedQuestions == null
            ? null
            : AskOpeningQuestions.Normalize(update.SuggestedQuestions);
        // owner 提交的题库与库里那份不一样 = 他动过手，此后自动生成不再覆盖它。
        // 相同就保持原样（多半是他只改了别的开关，把面板上原样回显的那份又提交了一遍）——
        // 每次保存都判 manual 的话，自动生成第一次写完就永远不会再更新了。
        var ownerEdited = questions != null
            && !questions.SequenceEqual(site.AskSuggestedQuestions ?? new List<string>(), StringComparer.Ordinal);
        var questionsSource = ownerEdited ? "manual" : site.AskQuestionsSource;
        var dailyLimit = update.DailyLimit < 0 ? 0 : update.DailyLimit;
        // 欢迎语要落库、而且随**每一次公开分享视图**返回，不设上限的话一段几 MB 的粘贴
        // 既能撑爆这次更新，也会让之后每个访客都多下载一遍。截断而不是拒绝：
        // 这是展示文案，不是语义参数，截短不会让功能行为变错。
        var welcome = string.IsNullOrWhiteSpace(update.Welcome)
            ? null
            : AskAccessPolicy.TrimWelcome(update.Welcome);

        var updateDef = Builders<HostedSite>.Update
            .Set(s => s.AskWelcome, welcome)
            .Set(s => s.AskAllowAnonymous, update.AllowAnonymous)
            .Set(s => s.AskDailyLimit, dailyLimit)
            .Set(s => s.AskConfigUpdatedAt, DateTime.UtcNow)
            .Set(s => s.AskConfigUpdatedBy, userId)
            .Set(s => s.UpdatedAt, DateTime.UtcNow);
        if (update.Enabled.HasValue)
            updateDef = updateDef.Set(s => s.AskEnabled, update.Enabled.Value);
        if (update.AiReplyEnabled.HasValue)
            updateDef = updateDef.Set(s => s.AiReplyEnabled, update.AiReplyEnabled.Value);
        if (questions != null)
        {
            updateDef = updateDef
                .Set(s => s.AskSuggestedQuestions, questions)
                .Set(s => s.AskQuestionsSource, questionsSource);
        }

        await _db.HostedSites.UpdateOneAsync(s => s.Id == siteId, updateDef, cancellationToken: ct);

        if (update.Enabled.HasValue)
            site.AskEnabled = update.Enabled.Value;
        if (update.AiReplyEnabled.HasValue)
            site.AiReplyEnabled = update.AiReplyEnabled.Value;
        site.AskWelcome = welcome;
        if (questions != null)
        {
            site.AskSuggestedQuestions = questions;
            site.AskQuestionsSource = questionsSource;
        }
        site.AskAllowAnonymous = update.AllowAnonymous;
        site.AskDailyLimit = dailyLimit;
        site.AskConfigUpdatedAt = DateTime.UtcNow;
        site.AskConfigUpdatedBy = userId;

        // 打开提问的那一刻才排生成：AskEnabled 默认关闭，给每个上传都跑一遍模型是纯浪费。
        // 排队立刻返回，owner 不用为这几句题多等；他下次打开设置面板就能看见。
        var ownerDefaultAskEnabled = update.Enabled.HasValue
            ? null
            : (await _db.UserPreferences
                .Find(p => p.UserId == site.OwnerUserId)
                .FirstOrDefaultAsync(ct))?.WebPageAskEnabled;
        _askOpeners.QueueEnsure(site, ownerDefaultAskEnabled);

        return AttachDerivedFields(site);
    }

    public async Task<SiteCommentsResult?> ListCommentsBySiteAsync(string siteId, string viewerUserId, CancellationToken ct = default)
    {
        // GetByIdAsync 已封装 "owner 本人 / 团队成员" 访问校验
        var site = await GetByIdAsync(siteId, viewerUserId, ct);
        if (site == null) return null;

        var comments = await LoadCommentDtosAsync(site, viewerUserId, ct);
        return new SiteCommentsResult
        {
            SiteId = site.Id,
            CommentsEnabled = site.CommentsEnabled,
            AiReplyEnabled = site.AiReplyEnabled,
            CanComment = !string.IsNullOrWhiteSpace(viewerUserId) && site.CommentsEnabled,
            Comments = comments,
        };
    }

    public async Task<SiteCommentsResult> ListCommentsByShareAsync(string token, string? password, string? viewerUserId, CancellationToken ct = default, string? siteId = null)
    {
        var access = await ResolveShareSiteAsync(token, siteId, password, viewerUserId, ct);
        if (access.Error != null)
            return new SiteCommentsResult { Error = access.Error, HttpStatus = access.HttpStatus, ErrorCode = access.ErrorCode, RetryAfterSeconds = access.RetryAfterSeconds };
        var site = access.Site;
        if (site == null)
            return new SiteCommentsResult { Error = "分享内无可评论站点", HttpStatus = 404, ErrorCode = "not_found" };

        var comments = await LoadCommentDtosAsync(site, viewerUserId, ct, maskUserId: true);
        return new SiteCommentsResult
        {
            SiteId = site.Id,
            CommentsEnabled = site.CommentsEnabled,
            AiReplyEnabled = site.AiReplyEnabled,
            // 公开分享下发表评论必须登录（viewerUserId 非空）且站点开启评论
            CanComment = !string.IsNullOrWhiteSpace(viewerUserId) && site.CommentsEnabled,
            Comments = comments,
        };
    }

    public async Task<AddCommentResult> AddCommentBySiteAsync(
        string siteId, string authorUserId, string authorName, string? avatarFileName,
        string content, CancellationToken ct = default, HostedSiteCommentAnchor? anchor = null, string? parentId = null,
        string? revisionId = null, string? expectedContentVersion = null, string? clientId = null, IReadOnlyList<HostedSiteCommentFile>? attachments = null)
    {
        var site = await GetByIdAsync(siteId, authorUserId, ct);
        if (site == null)
            return new AddCommentResult { Error = "站点不存在或无权访问", HttpStatus = 404, ErrorCode = "not_found" };

        return await InsertCommentAsync(site, authorUserId, authorName, avatarFileName, content, shareToken: null,
            ipAddress: null, ct, anchor, parentId, revisionId, expectedContentVersion, clientId, attachments);
    }

    public async Task<AddCommentResult> AddCommentByShareAsync(
        string token, string? password,
        string authorUserId, string authorName, string? avatarFileName,
        string content, string? ipAddress, CancellationToken ct = default, HostedSiteCommentAnchor? anchor = null, string? parentId = null,
        string? revisionId = null, string? expectedContentVersion = null, string? siteId = null, string? clientId = null, IReadOnlyList<HostedSiteCommentFile>? attachments = null)
    {
        if (string.IsNullOrWhiteSpace(authorUserId))
            return new AddCommentResult { Error = "请登录后发表评论", HttpStatus = 401, ErrorCode = "UNAUTHORIZED" };

        var access = await ResolveShareSiteAsync(token, siteId, password, authorUserId, ct);
        if (access.Error != null)
            return new AddCommentResult { Error = access.Error, HttpStatus = access.HttpStatus, ErrorCode = access.ErrorCode, RetryAfterSeconds = access.RetryAfterSeconds };
        if (access.Site == null)
            return new AddCommentResult { Error = "分享内无可评论站点", HttpStatus = 404, ErrorCode = "not_found" };

        return await InsertCommentAsync(access.Site, authorUserId, authorName, avatarFileName, content, shareToken: token,
            ipAddress, ct, anchor, parentId, revisionId, expectedContentVersion, clientId, attachments);
    }

    public async Task<AddCommentResult> SetCommentResolvedBySiteAsync(string siteId, string commentId, string userId,
        bool resolved, CancellationToken ct = default)
    {
        var site = await GetByIdAsync(siteId, userId, ct);
        if (site == null)
            return new AddCommentResult { Error = "站点不存在或无权访问", HttpStatus = 404, ErrorCode = "not_found" };
        return await SetCommentResolvedAsync(site, commentId, userId, resolved, ct);
    }

    public async Task<AddCommentResult> SetCommentResolvedByShareAsync(string token, string? password,
        string commentId, string userId, bool resolved, CancellationToken ct = default, string? siteId = null)
    {
        var access = await ResolveShareSiteAsync(token, siteId, password, userId, ct);
        if (access.Error != null)
            return new AddCommentResult { Error = access.Error, HttpStatus = access.HttpStatus,
                ErrorCode = access.ErrorCode, RetryAfterSeconds = access.RetryAfterSeconds };
        if (access.Site == null)
            return new AddCommentResult { Error = "分享内无可评论站点", HttpStatus = 404, ErrorCode = "not_found" };
        return await SetCommentResolvedAsync(access.Site, commentId, userId, resolved, ct, maskUserId: true);
    }

    private async Task<AddCommentResult> SetCommentResolvedAsync(HostedSite site, string commentId, string userId,
        bool resolved, CancellationToken ct, bool maskUserId = false)
    {
        if (!site.CommentsEnabled)
            return new AddCommentResult { Error = "该站点已关闭评论", HttpStatus = 403, ErrorCode = "COMMENTS_DISABLED" };
        var comment = await _db.HostedSiteComments
            .Find(c => c.Id == commentId && c.SiteId == site.Id && !c.IsDeleted).Project(CommentMetadata).FirstOrDefaultAsync(ct);
        if (comment == null || !HostedSiteCommentRules.CanResolve(comment, site, userId)
            || !HostedSiteCommentRules.CanViewReviewVersion(HostedSiteCommentRules.StoredVersion(comment), EffectiveContentVersion(site), await CanEditSiteAsync(site, userId, ct)))
            return new AddCommentResult { Error = "讨论不存在或无权修改", HttpStatus = 404, ErrorCode = "not_found" };
        if (!comment.IsAi && string.IsNullOrWhiteSpace(comment.AuthorAvatarFileName))
            comment.AuthorAvatarFileName = await LookupAvatarFileNameAsync(comment.AuthorUserId, ct);
        var update = Builders<HostedSiteComment>.Update.Set(c => c.IsResolved, resolved).Set(c => c.UpdatedAt, DateTime.UtcNow);
        var changed = await _db.HostedSiteComments.UpdateOneAsync(
            c => c.Id == commentId && c.SiteId == site.Id && !c.IsDeleted, update, cancellationToken: CancellationToken.None);
        if (changed.MatchedCount == 0)
            return new AddCommentResult { Error = "讨论已删除", HttpStatus = 404, ErrorCode = "not_found" };
        comment.IsResolved = resolved;
        return new AddCommentResult { Comment = ToCommentDto(comment, site, userId, maskUserId) };
    }

    public async Task<bool> DeleteCommentAsync(string commentId, string userId, CancellationToken ct = default)
    {
        var comment = await _db.HostedSiteComments.Find(c => c.Id == commentId && !c.IsDeleted).Project(CommentMetadata).FirstOrDefaultAsync(ct);
        if (comment == null) return false;

        var site = await _db.HostedSites.Find(s => s.Id == comment.SiteId).FirstOrDefaultAsync(ct);
        if (site == null || (comment.AuthorUserId != userId && site.OwnerUserId != userId)) return false;
        var deletion = Builders<HostedSiteComment>.Update.Set(c => c.IsDeleted, true).Set(c => c.UpdatedAt, DateTime.UtcNow)
            .Unset(c => c.AiReplyDueAt);
        // 先关闭根讨论，再清理回复。回复落库后也会复查根讨论，覆盖两次写入之间的并发窗口。
        await _db.HostedSiteComments.UpdateOneAsync(
            c => c.Id == commentId && c.SiteId == comment.SiteId, deletion, cancellationToken: CancellationToken.None);
        if (string.IsNullOrEmpty(comment.ParentId))
            await _db.HostedSiteComments.UpdateManyAsync(
                c => c.ParentId == commentId && c.SiteId == comment.SiteId, deletion, cancellationToken: CancellationToken.None);
        return true;
    }

    // ── 评论内部辅助 ──

    private async Task<AddCommentResult> InsertCommentAsync(
        HostedSite site, string authorUserId, string authorName, string? avatarFileName,
        string content, string? shareToken, string? ipAddress, CancellationToken ct, HostedSiteCommentAnchor? anchor,
        string? parentId, string? revisionId, string? expectedContentVersion, string? clientId, IReadOnlyList<HostedSiteCommentFile>? attachments)
    {
        if (!site.CommentsEnabled)
            return new AddCommentResult { Error = "该站点已关闭评论", HttpStatus = 403, ErrorCode = "COMMENTS_DISABLED" };

        var trimmed = (content ?? string.Empty).Trim();
        if (trimmed.Length == 0 && (attachments == null || attachments.Count == 0))
            return new AddCommentResult { Error = "评论内容不能为空", HttpStatus = 400, ErrorCode = "invalid" };
        if (trimmed.Length > 2000)
            return new AddCommentResult { Error = "评论内容不能超过 2000 字", HttpStatus = 400, ErrorCode = "invalid" };

        if (!HostedSiteCommentRules.IsValidAnchor(anchor))
            return new AddCommentResult { Error = "批注定位信息无效或过长", HttpStatus = 400, ErrorCode = "invalid" };

        string? submissionId = null;
        if (clientId != null)
        {
            if (!Guid.TryParseExact(clientId, "D", out var submission))
                return new AddCommentResult { Error = "发送标识无效，请重新输入后发送", HttpStatus = 400, ErrorCode = "INVALID_CLIENT_ID" };
            // MongoDB 的 _id 已有唯一约束。使用服务器按站点和作者生成的标识，避免新索引上线前的并发重复。
            submissionId = HostedSiteCommentRules.SubmissionId(site.Id, authorUserId, submission);
            var replay = await ReadCommentSubmissionAsync(site, authorUserId, submissionId, trimmed, anchor,
                parentId, revisionId, expectedContentVersion, attachments, shareToken != null, ct);
            if (replay != null) return replay;
        }

        string? contentVersion = HostedSiteCommentRules.VersionKey(EffectiveContentVersion(site));
        string? commentRevisionId = site.PublishedRevisionId;
        if (parentId != null)
        {
            if (string.IsNullOrWhiteSpace(parentId) || parentId.Length > 80 || anchor != null)
                return new AddCommentResult { Error = "回复必须关联有效讨论且不能另设批注位置", HttpStatus = 400, ErrorCode = "invalid" };
            var parent = await _db.HostedSiteComments.Find(c => c.Id == parentId && c.SiteId == site.Id).Project(CommentMetadata).FirstOrDefaultAsync(ct);
            if (!HostedSiteCommentRules.CanReplyTo(parent, site.Id))
                return new AddCommentResult { Error = "原讨论不存在或已删除", HttpStatus = 404, ErrorCode = "not_found" };
            contentVersion = HostedSiteCommentRules.StoredVersion(parent!);
            commentRevisionId = parent!.RevisionId;
        }
        else
        {
            HostedSiteRevision? revision;
            if (revisionId != null)
            {
                if (string.IsNullOrWhiteSpace(revisionId) || revisionId.Length > 200)
                    return new AddCommentResult { Error = "版本不存在", HttpStatus = 404, ErrorCode = "not_found" };
                revision = await _db.HostedSiteRevisions.Find(r => r.Id == revisionId && r.SiteId == site.Id)
                    .FirstOrDefaultAsync(ct);
                if (!HostedSiteCommentRules.IsPublishedVersion(revision, site.Id))
                    return new AddCommentResult { Error = "版本不存在或尚未发布", HttpStatus = 404, ErrorCode = "not_found" };
                contentVersion = HostedSiteCommentRules.VersionKey(revision!.PublishedContentVersion!.Value);
                commentRevisionId = revision.Id;
            }
            else
            {
                var activeVersion = EffectiveContentVersion(site);
                revision = await _db.HostedSiteRevisions.Find(r => r.SiteId == site.Id
                    && r.Status == HostedSiteRevisionStatuses.Published && r.PublishedContentVersion == activeVersion)
                    .FirstOrDefaultAsync(ct);
                commentRevisionId = revision?.Id;
            }
            if (!HostedSiteCommentRules.MatchesExpectedVersion(expectedContentVersion, contentVersion))
                return new AddCommentResult { Error = "正在查看的版本已变化，请刷新或重新选择版本后发表", HttpStatus = 409, ErrorCode = "CONTENT_VERSION_CHANGED" };
        }

        if (!HostedSiteCommentRules.CanViewReviewVersion(contentVersion, EffectiveContentVersion(site),
            await CanEditSiteAsync(site, authorUserId, ct)))
            return new AddCommentResult { Error = "当前权限不提供历史讨论", HttpStatus = 404, ErrorCode = "not_found" };

        var comment = new HostedSiteComment
        {
            Anchor = anchor,
            ParentId = parentId,
            ContentVersion = contentVersion,
            RevisionId = commentRevisionId,
            SiteId = site.Id,
            ShareToken = shareToken,
            AuthorUserId = authorUserId,
            AuthorName = string.IsNullOrWhiteSpace(authorName) ? "用户" : authorName,
            AuthorAvatarFileName = avatarFileName,
            Content = trimmed,
            Attachments = attachments?.ToList() ?? new(),
            AiReplyStatus = parentId == null && site.AiReplyEnabled && trimmed.Length > 0
                && contentVersion == HostedSiteCommentRules.VersionKey(EffectiveContentVersion(site)) ? "pending" : null,
            IpAddress = ipAddress,
        };
        if (comment.AiReplyStatus != null)
        {
            try
            {
                comment.AiReplyDeployment = TaskPermitDeployment.Resolve(_configuration);
                comment.AiReplyDueAt = comment.CreatedAt;
            }
            catch (InvalidOperationException)
            {
                // A missing deployment identity must never prevent the human comment.
                comment.AiReplyStatus = "failed";
            }
        }
        if (submissionId != null) comment.Id = submissionId;
        try
        {
            await _db.HostedSiteComments.InsertOneAsync(comment, cancellationToken: CancellationToken.None);
        }
        catch (MongoWriteException error) when (submissionId != null && error.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            var replay = await ReadCommentSubmissionAsync(site, authorUserId, submissionId, trimmed, anchor,
                parentId, revisionId, expectedContentVersion, attachments, shareToken != null, CancellationToken.None);
            if (replay != null) return replay;
            throw;
        }
        if (parentId != null)
        {
            var parentStillExists = await _db.HostedSiteComments.Find(c => c.Id == parentId
                && c.SiteId == site.Id && !c.IsDeleted && c.ParentId == null).AnyAsync(CancellationToken.None);
            if (!parentStillExists)
            {
                await _db.HostedSiteComments.UpdateOneAsync(c => c.Id == comment.Id,
                    Builders<HostedSiteComment>.Update.Set(c => c.IsDeleted, true), cancellationToken: CancellationToken.None);
                return new AddCommentResult { Error = "原讨论已删除，回复未发表", HttpStatus = 404, ErrorCode = "not_found" };
            }
        }

        // 通知站点 owner：有人评论了你的站点。自评不通知；Key 幂等保证每条评论只产生一条系统通知（用户要求「1 次」）。
        // best-effort + CancellationToken.None：通知失败不得影响评论本身，也不随客户端断开取消（server-authority）。
        if (!string.IsNullOrWhiteSpace(site.OwnerUserId) && site.OwnerUserId != authorUserId)
        {
            try
            {
                var preview = trimmed.Length > 40 ? trimmed[..40] + "…" : trimmed;
                await _db.AdminNotifications.InsertOneAsync(new AdminNotification
                {
                    Key = $"hosted-comment:{comment.Id}",
                    TargetUserId = site.OwnerUserId,
                    Title = $"{comment.AuthorName} 评论了你的站点「{site.Title}」",
                    Message = preview,
                    Level = "info",
                    Source = "web-hosting",
                    ActionLabel = "查看",
                    ActionUrl = "/web-pages",
                    ActionKind = "navigate",
                }, cancellationToken: CancellationToken.None);
            }
            catch
            {
                // 通知是 best-effort，失败静默（评论已落库成功）
            }
        }

        return new AddCommentResult
        {
            Comment = ToCommentDto(comment, site, authorUserId, maskUserId: shareToken != null),
        };
    }

    private async Task<AddCommentResult?> ReadCommentSubmissionAsync(HostedSite site, string authorUserId, string submissionId,
        string content, HostedSiteCommentAnchor? anchor, string? parentId, string? revisionId, string? expectedContentVersion,
        IReadOnlyList<HostedSiteCommentFile>? attachments, bool maskUserId, CancellationToken ct)
    {
        var saved = await _db.HostedSiteComments.Find(c => c.Id == submissionId && c.SiteId == site.Id
            && c.AuthorUserId == authorUserId).Project(CommentMetadata).FirstOrDefaultAsync(ct);
        if (saved == null) return null;
        if (saved.IsDeleted || !HostedSiteCommentRules.CanViewReviewVersion(HostedSiteCommentRules.StoredVersion(saved),
            EffectiveContentVersion(site), await CanEditSiteAsync(site, authorUserId, ct)))
            return new AddCommentResult { Error = "原评论已删除或没有继续查看的权限", HttpStatus = 404, ErrorCode = "not_found" };
        if (!HostedSiteCommentRules.MatchesSubmission(saved, content, anchor, parentId, revisionId, expectedContentVersion)
            || !saved.Attachments.Select(x => (x.Name, x.Sha256)).SequenceEqual((attachments ?? Array.Empty<HostedSiteCommentFile>()).Select(x => (x.Name, x.Sha256))))
            return new AddCommentResult { Error = "本次发送标识已用于另一条内容，请编辑草稿后发送", HttpStatus = 409, ErrorCode = "CLIENT_ID_REUSED" };
        if (saved.ParentId != null && !await _db.HostedSiteComments.Find(c => c.Id == saved.ParentId && c.SiteId == site.Id
            && !c.IsDeleted && c.ParentId == null).AnyAsync(ct))
            return new AddCommentResult { Error = "原讨论已删除，回复未发表", HttpStatus = 404, ErrorCode = "not_found" };
        return new AddCommentResult { Comment = ToCommentDto(saved, site, authorUserId, maskUserId) };
    }

    public static readonly ProjectionDefinition<HostedSiteComment, HostedSiteComment> CommentMetadata =
        new BsonDocumentProjectionDefinition<HostedSiteComment, HostedSiteComment>(new BsonDocument("Attachments.Data", 0));

    private static HostedSiteCommentDto ToCommentDto(HostedSiteComment comment, HostedSite site,
        string? viewerUserId, bool maskUserId = false) => new()
    {
        Id = comment.Id,
        SiteId = comment.SiteId,
        Content = comment.Content,
        Attachments = comment.Attachments.Select((x, index) => new HostedSiteCommentFileDto(index, x.Name, x.Length)).ToArray(),
        IsAi = comment.IsAi,
        AiReplyStatus = comment.AiReplyStatus,
        Anchor = comment.Anchor,
        ParentId = comment.ParentId,
        ContentVersion = HostedSiteCommentRules.StoredVersion(comment),
        RevisionId = comment.RevisionId,
        IsResolved = comment.IsResolved,
        CanResolve = site.CommentsEnabled && HostedSiteCommentRules.CanResolve(comment, site, viewerUserId),
        AuthorUserId = maskUserId ? string.Empty : comment.AuthorUserId,
        IsMine = !string.IsNullOrEmpty(viewerUserId) && viewerUserId == comment.AuthorUserId,
        AuthorName = comment.AuthorName,
        AuthorAvatarFileName = comment.AuthorAvatarFileName,
        CreatedAt = comment.CreatedAt,
        CanDelete = !string.IsNullOrWhiteSpace(viewerUserId)
            && (site.OwnerUserId == viewerUserId || comment.AuthorUserId == viewerUserId),
    };

    private async Task<List<HostedSiteCommentDto>> LoadCommentDtosAsync(HostedSite site, string? viewerUserId, CancellationToken ct, bool maskUserId = false)
    {
        var comments = await _db.HostedSiteComments
            .Find(c => c.SiteId == site.Id && !c.IsDeleted)
            .SortByDescending(c => c.CreatedAt)
            .Limit(500)
            .Project(CommentMetadata)
            .ToListAsync(ct);

        // 最近 500 条里可能只有旧讨论的新回复，补齐其根讨论，避免用户看到无主回复。
        var present = comments.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        var missingParents = comments.Where(c => !string.IsNullOrEmpty(c.ParentId) && !present.Contains(c.ParentId))
            .Select(c => c.ParentId!).Distinct().ToList();
        if (missingParents.Count > 0)
        {
            var roots = await _db.HostedSiteComments.Find(c => c.SiteId == site.Id && !c.IsDeleted
                && missingParents.Contains(c.Id) && c.ParentId == null).Project(CommentMetadata).ToListAsync(ct);
            comments.AddRange(roots);
        }
        var canViewHistory = !string.IsNullOrEmpty(viewerUserId) && await CanEditSiteAsync(site, viewerUserId, ct);
        if (!canViewHistory) comments = comments.Where(c => HostedSiteCommentRules.CanViewReviewVersion(
            HostedSiteCommentRules.StoredVersion(c), EffectiveContentVersion(site), false)).ToList();
        var rootIds = comments.Where(c => string.IsNullOrEmpty(c.ParentId)).Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        var visible = comments.Where(c => string.IsNullOrEmpty(c.ParentId) || rootIds.Contains(c.ParentId)).ToList();
        var missingAvatars = visible.Where(c => !c.IsAi && string.IsNullOrWhiteSpace(c.AuthorAvatarFileName)
            && !string.IsNullOrWhiteSpace(c.AuthorUserId)).ToList();
        if (missingAvatars.Count > 0)
        {
            var authorIds = missingAvatars.Select(c => c.AuthorUserId).Distinct().ToArray();
            var authors = await _db.Users.Find(Builders<User>.Filter.In(u => u.UserId, authorIds))
                .Project(u => new { u.UserId, u.AvatarFileName }).ToListAsync(ct);
            var avatars = authors.ToDictionary(u => u.UserId, u => u.AvatarFileName);
            foreach (var comment in missingAvatars)
                if (avatars.TryGetValue(comment.AuthorUserId, out var avatar))
                    comment.AuthorAvatarFileName = avatar;
        }
        return visible.Select(c => ToCommentDto(c, site, viewerUserId, maskUserId)).ToList();
    }

    /// <summary>
    /// 经分享链接解析出一个可读取正文的站点。门禁**完全复用** ResolveShareForCommentAsync
    /// （撤销 / 过期 / 可见性 / 密码 + 滑动窗口限流），不另写一套判定，避免两份判据日后漂移。
    /// </summary>
    public async Task<ShareSiteResolveResult> ResolveCollectionShareAsync(string token, string? password, string? viewerUserId, CancellationToken ct = default)
    {
        var (_, share, err) = await ResolveShareForCommentAsync(token, password, viewerUserId, ct);
        return err is { } e ? new ShareSiteResolveResult { Error = e.Error, HttpStatus = e.HttpStatus, ErrorCode = e.ErrorCode, RetryAfterSeconds = e.RetryAfter }
            : new ShareSiteResolveResult { Share = share };
    }

    public async Task<ShareSiteResolveResult> ResolveShareSiteAsync(
        string token, string? siteId, string? password, string? viewerUserId, CancellationToken ct = default)
        => await ResolveShareSiteCoreAsync(token, siteId, password, viewerUserId, ct);

    public async Task<ShareSiteResolveResult> ResolveFixedRevisionShareAsync(string token, string revisionId,
        string? password, string? viewerUserId, string? proof, CancellationToken ct = default)
        => await ResolveShareSiteCoreAsync(token, null, password, viewerUserId, ct, revisionId, proof);

    public static string FixedRevisionAccessProof(WebPageShareLink share)
        => Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
        {
            share.Id, share.SiteId, RevisionId = share.FixedRevision?.RevisionId,
            PackageFingerprint = share.FixedRevision?.PackageFingerprint,
            share.AccessLevel, share.Visibility, Password = share.PasswordHash ?? share.Password, share.PasswordSalt,
        })));

    private async Task<ShareSiteResolveResult> ResolveShareSiteCoreAsync(
        string token, string? siteId, string? password, string? viewerUserId, CancellationToken ct,
        string? revisionId = null, string? proof = null)
    {
        var (sites, share, err) = await ResolveShareForCommentAsync(token, password, viewerUserId, ct, revisionId, proof);
        if (err is { } e)
            return new ShareSiteResolveResult
            {
                Error = e.Error,
                HttpStatus = e.HttpStatus,
                ErrorCode = e.ErrorCode,
                RetryAfterSeconds = e.RetryAfter,
            };

        if (sites.Count == 0)
            return new ShareSiteResolveResult { Error = "分享链接没有可访问的站点", HttpStatus = 404, ErrorCode = "not_found" };

        // siteId 为空取首站点；指定时必须在本分享的站点集合内，否则等同不存在
        // （不能让持有任意分享 token 的人拿它去读别人的站点）。
        var site = string.IsNullOrWhiteSpace(siteId)
            ? sites[0]
            : sites.FirstOrDefault(s => s.Id == siteId);

        if (site == null)
            return new ShareSiteResolveResult { Error = "站点不属于该分享链接", HttpStatus = 404, ErrorCode = "not_found" };

        site.SiteUrl = ResolveSharedEntryUrl(site);
        return new ShareSiteResolveResult { Site = site, Share = share };
    }

    /// <summary>
    /// 评论专用分享门禁：撤销 / 过期 / 可见性 / 密码。复用 EnforceShareVisibilityAsync（与 ViewShareAsync 同款）；
    /// 密码仅校验不动滑动窗口（防爆破由 view 端点承担）。通过后内联解析分享目标站点。
    /// </summary>
    private async Task<(List<HostedSite> Sites, WebPageShareLink? Share, (string Error, int HttpStatus, string ErrorCode, int? RetryAfter)? Err)>
        ResolveShareForCommentAsync(string token, string? password, string? viewerUserId, CancellationToken ct,
            string? revisionId = null, string? proof = null)
    {
        var empty = new List<HostedSite>();
        var share = await _db.WebPageShareLinks.Find(x => x.Token == token).FirstOrDefaultAsync(ct);
        if (share == null || share.IsRevoked || share.FixedRevision?.RevisionId != revisionId)
            return (empty, null, ("分享链接不存在", 404, "not_found", null));

        // 过期判定必须走 ShouldRejectExpiredShare，与 ViewShareAsync 同一把尺子。
        //
        // 这里原本是裸的 ExpiresAt 比较，漏掉了 visit 链接的豁免：历史遗留的 Purpose="visit"
        // 链接带着一个早已过去的 ExpiresAt，ViewShareAsync 会放行并顺手治好它，
        // 而这条路径直接判过期。后果是同一条链接「页面打得开、正文代理和提问却说已过期」——
        // 判据抄成两份之后各自漂移的典型（predicate-and-wiring-discipline 形状 3）。
        if (ShouldRejectExpiredShare(share, DateTime.UtcNow))
            return (empty, null, ("分享链接已过期", 400, "expired", null));

        // 与 ViewShareAsync 一样顺手治愈：不然每次访问都要再走一遍豁免分支
        await HealVisitShareIfNeededAsync(share, ct);

        var visForbid = await EnforceShareVisibilityAsync(share, viewerUserId, ct);
        if (visForbid is { } vf)
            return (empty, null, (vf.Error, vf.HttpStatus, vf.ErrorCode, null));

        // 密码门控：复用 ViewShareAsync 同款 EnforceShareAccessAsync —— 它内置滑动窗口速率限制
        // （10 次/分钟）+ 持久化 RecentAttempts + 恒时比对。直接手写比对会绕过防爆破（Codex P1）。
        if (proof != null)
        {
            if (share.FixedRevision == null || !CryptographicOperations.FixedTimeEquals(
                System.Text.Encoding.ASCII.GetBytes(FixedRevisionAccessProof(share)),
                System.Text.Encoding.ASCII.GetBytes(proof)))
                return (empty, null, ("分享链接已更新，请重新进入", 404, "not_found", null));
        }
        else
        {
            var gate = await EnforceShareAccessAsync(share, password, viewerUserId, ct);
            if (gate is { } g)
            {
                var code = g.HttpStatus == 429 ? "rate_limited" : "UNAUTHORIZED";
                return (empty, null, (g.Error, g.HttpStatus, code, g.RetryAfter));
            }
        }

        var siteIds = new List<string>(share.SiteIds ?? new List<string>());
        if (share.SiteId != null && !siteIds.Contains(share.SiteId))
            siteIds.Insert(0, share.SiteId);
        var fetched = await _db.HostedSites.Find(x => siteIds.Contains(x.Id)).ToListAsync(ct);
        // Mongo Find 不保证返回顺序 == siteIds 顺序；调用方取 sites[0] 作为"分享首站点"挂评论，
        // 必须按 share 定义的 siteIds 顺序重排，否则多站点合集分享会把评论挂到错误站点（Cursor medium）。
        var byId = fetched.ToDictionary(s => s.Id);
        var sites = siteIds.Where(byId.ContainsKey).Select(id => byId[id]).ToList();
        return (sites, share, null);
    }

    private sealed class ZipExtractResult
    {
        /// <summary>入口 HTML 是不是一套幻灯片（只看入口，不看包里其它 HTML）</summary>
        public bool IsSlideDeck { get; set; }

        public List<HostedSiteFile> Files { get; set; } = new();
        public string EntryFile { get; set; } = "index.html";
        public long TotalSize { get; set; }
        public string? Error { get; set; }
    }

    private sealed class ShareTokenViewAggregate
    {
        public string Token { get; set; } = string.Empty;
        public long ViewCount { get; set; }
        public DateTime LastViewedAt { get; set; }
    }
}
