using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Json;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 管理后台 - 用户管理控制器
/// </summary>
[ApiController]
[Route("api/users")]
[Authorize]
[AdminController("users", AdminPermissionCatalog.UsersRead, WritePermission = AdminPermissionCatalog.UsersWrite)]
public class UsersController : ControllerBase
{
    private readonly IDeploymentLoginPolicies _policies;
    private readonly MongoDbContext _db;
    private readonly ILogger<UsersController> _logger;
    private readonly ILoginAttemptService _loginAttemptService;
    private readonly IConfiguration _cfg;
    private readonly IAssetStorage _assetStorage;
    private readonly IIdGenerator _idGenerator;
    private readonly ProfileAvatarGenerationCleanupService _avatarGenerationCleanup;
    private static readonly Regex UsernameRegex = new(@"^[a-zA-Z0-9_]+$", RegexOptions.Compiled);
    private const long MaxAvatarUploadBytes = 5 * 1024 * 1024; // 5MB：头像应很小

    public UsersController(
        MongoDbContext db,
        ILogger<UsersController> logger,
        ILoginAttemptService loginAttemptService,
        IConfiguration cfg,
        IAssetStorage assetStorage,
        IIdGenerator idGenerator,
        ProfileAvatarGenerationCleanupService avatarGenerationCleanup,
        IDeploymentLoginPolicies policies)
    {
        _db = db;
        _policies = policies;
        _logger = logger;
        _loginAttemptService = loginAttemptService;
        _cfg = cfg;
        _assetStorage = assetStorage;
        _idGenerator = idGenerator;
        _avatarGenerationCleanup = avatarGenerationCleanup;
    }

    private string GetAdminId() => this.GetRequiredUserId();

    private static (bool ok, string? error) ValidateUsername(string username)
    {
        if (string.IsNullOrWhiteSpace(username))
            return (false, "用户名不能为空");
        if (username.Length < 4 || username.Length > 32)
            return (false, "用户名长度需在4-32字符之间");
        if (!UsernameRegex.IsMatch(username))
            return (false, "用户名只能包含字母、数字和下划线");
        return (true, null);
    }

    private static (bool ok, string? error) ValidateAvatarFileName(string? avatarFileName)
    {
        if (string.IsNullOrWhiteSpace(avatarFileName)) return (true, null); // 允许清空
        var t = avatarFileName.Trim();
        if (t.Length > 120) return (false, "头像文件名过长");
        // 仅允许文件名，不允许路径/协议/查询串等
        if (t.Contains('/') || t.Contains('\\')) return (false, "头像文件名不允许包含路径分隔符");
        if (t.Contains("..")) return (false, "头像文件名不合法");
        if (!Regex.IsMatch(t, @"^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")) return (false, "头像文件名不合法（仅允许字母数字及 . _ -）");
        return (true, null);
    }

    private static string? NormalizeAvatarImageExt(string? extOrDotExt)
    {
        var ext = (extOrDotExt ?? string.Empty).Trim().ToLowerInvariant();
        if (ext.StartsWith('.')) ext = ext[1..];
        if (string.IsNullOrWhiteSpace(ext)) return null;
        if (ext == "jpeg") ext = "jpg";
        return ext is "png" or "jpg" or "gif" or "webp" ? ext : null;
    }

    private static string? GuessAvatarImageExtFromMime(string? mime)
    {
        var m = (mime ?? string.Empty).Trim().ToLowerInvariant();
        if (m == "image/png") return "png";
        if (m == "image/jpeg") return "jpg";
        if (m == "image/gif") return "gif";
        if (m == "image/webp") return "webp";
        return null;
    }

    private static string GuessAvatarMimeFromExt(string ext)
    {
        var e = (ext ?? string.Empty).Trim().ToLowerInvariant();
        return e switch
        {
            "png" => "image/png",
            "jpg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            _ => "application/octet-stream"
        };
    }

    private static string NormalizeMiduoSubjectType(string? subjectType)
    {
        var t = (subjectType ?? string.Empty).Trim();
        return t is "wework_userid" or "employeeNo" ? t : "mobile";
    }

    private static string NormalizeMiduoSubjectValue(string subjectType, string value)
    {
        var v = (value ?? string.Empty).Trim();
        return subjectType == "mobile" ? new string(v.Where(char.IsDigit).ToArray()) : v;
    }

    private static string HashMiduoSubject(string appCode, string subjectType, string value)
    {
        var normalized = NormalizeMiduoSubjectValue(subjectType, value);
        var material = $"miduo-planet\n{appCode.Trim().ToUpperInvariant()}\n{subjectType}\n{normalized}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(material));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static string MaskMiduoSubject(string subjectType, string value)
    {
        var normalized = NormalizeMiduoSubjectValue(subjectType, value);
        if (subjectType != "mobile") return normalized.Length <= 4 ? normalized : $"{normalized[..2]}***{normalized[^2..]}";
        if (normalized.Length < 7) return normalized;
        return $"{normalized[..3]}****{normalized[^4..]}";
    }

    private static bool IsTruthy(string? value)
    {
        return string.Equals(value, "1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "true", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "yes", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "on", StringComparison.OrdinalIgnoreCase);
    }

    private static string? NormalizeAbsoluteHttpUrl(string? value, bool trimTrailingSlash)
    {
        var raw = (value ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(raw) || raw.StartsWith('/')) return null;

        var withScheme = raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                ? raw
                : $"https://{raw}";
        if (!Uri.TryCreate(withScheme, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https")
            || string.IsNullOrWhiteSpace(uri.Host))
        {
            return null;
        }

        var normalized = uri.ToString();
        return trimTrailingSlash ? normalized.TrimEnd('/') : normalized;
    }

    private string? BuildAvatarUrl(User user)
        => AvatarUrlBuilder.Build(_cfg, user);

    private async Task<string?> GetConfiguredMiduoAppCodeAsync(CancellationToken ct)
    {
        var settings = await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(ct);
        var fromDb = settings?.MiduoSsoAppCode;
        if (!string.IsNullOrWhiteSpace(fromDb)) return fromDb.Trim();
        var fromEnv = _cfg["MiduoSso:AppCode"] ?? _cfg["MIDUO_SSO_APP_CODE"] ?? _cfg["MiduoPlanetSso:AppCode"] ?? _cfg["MIDUO_PLANET_SSO_APP_CODE"];
        return string.IsNullOrWhiteSpace(fromEnv) ? null : fromEnv.Trim();
    }

    /// <summary>
    /// 获取用户列表
    /// </summary>
    [HttpGet]
    public async Task<IActionResult> GetUsers(
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 20,
        [FromQuery] string? role = null,
        [FromQuery] string? status = null,
        [FromQuery] string? search = null)
    {
        var filter = Builders<User>.Filter.Empty;

        if (!string.IsNullOrEmpty(role) && Enum.TryParse<UserRole>(role, true, out var r))
        {
            filter &= Builders<User>.Filter.Eq(u => u.Role, r);
        }

        if (!string.IsNullOrEmpty(status) && Enum.TryParse<UserStatus>(status, true, out var s))
        {
            filter &= Builders<User>.Filter.Eq(u => u.Status, s);
        }

        if (!string.IsNullOrEmpty(search))
        {
            filter &= Builders<User>.Filter.Or(
                Builders<User>.Filter.Regex(u => u.Username, new MongoDB.Bson.BsonRegularExpression(search, "i")),
                Builders<User>.Filter.Regex(u => u.DisplayName, new MongoDB.Bson.BsonRegularExpression(search, "i"))
            );
        }

        var total = await _db.Users.CountDocumentsAsync(filter);
        var users = await _db.Users.Find(filter)
            .SortByDescending(u => u.CreatedAt)
            .Skip((page - 1) * pageSize)
            .Limit(pageSize)
            .ToListAsync();

        var userIds = users.Select(u => u.UserId).ToList();
        var thirtyDaysAgo = DateTime.UtcNow.AddDays(-30);

        // 批量查询统计信息（并行）
        var groupCountsTask = _db.GroupMembers.Aggregate()
            .Match(Builders<GroupMember>.Filter.In(m => m.UserId, userIds))
            .Group(m => m.UserId, g => new { UserId = g.Key, Count = g.Count() })
            .ToListAsync();

        var runCountsTask = _db.ImageGenRuns.Aggregate()
            .Match(Builders<ImageGenRun>.Filter.And(
                Builders<ImageGenRun>.Filter.In(r => r.OwnerAdminId, userIds),
                Builders<ImageGenRun>.Filter.Gte(r => r.CreatedAt, thirtyDaysAgo)))
            .Group(r => r.OwnerAdminId, g => new { UserId = g.Key, Count = g.Count() })
            .ToListAsync();

        var imageCountsTask = _db.ImageGenRunItems.Aggregate()
            .Match(Builders<ImageGenRunItem>.Filter.And(
                Builders<ImageGenRunItem>.Filter.In(i => i.OwnerAdminId, userIds),
                Builders<ImageGenRunItem>.Filter.Gte(i => i.CreatedAt, thirtyDaysAgo)))
            .Group(i => i.OwnerAdminId, g => new { UserId = g.Key, Count = g.Count() })
            .ToListAsync();

        var defectCountsTask = _db.DefectReports.Aggregate()
            .Match(Builders<DefectReport>.Filter.And(
                Builders<DefectReport>.Filter.Eq(d => d.IsDeleted, false),
                Builders<DefectReport>.Filter.Gte(d => d.CreatedAt, thirtyDaysAgo),
                Builders<DefectReport>.Filter.Or(
                    Builders<DefectReport>.Filter.In(d => d.AssigneeId, userIds),
                    Builders<DefectReport>.Filter.In(d => d.ReporterId, userIds))))
            .ToListAsync();

        await Task.WhenAll(groupCountsTask, runCountsTask, imageCountsTask, defectCountsTask);

        var groupCountMap = (await groupCountsTask).ToDictionary(x => x.UserId, x => x.Count);
        var runCountMap = (await runCountsTask).ToDictionary(x => x.UserId, x => x.Count);
        var imageCountMap = (await imageCountsTask).ToDictionary(x => x.UserId, x => x.Count);

        // 缺陷统计需要按用户汇总（一个缺陷可能同时与 AssigneeId 和 ReporterId 关联）
        var defectReports = await defectCountsTask;
        var defectCountMap = new Dictionary<string, int>();
        foreach (var d in defectReports)
        {
            if (d.AssigneeId != null && userIds.Contains(d.AssigneeId))
                defectCountMap[d.AssigneeId] = defectCountMap.GetValueOrDefault(d.AssigneeId) + 1;
            if (d.ReporterId != null && userIds.Contains(d.ReporterId) && d.ReporterId != d.AssigneeId)
                defectCountMap[d.ReporterId] = defectCountMap.GetValueOrDefault(d.ReporterId) + 1;
        }

        var items = await Task.WhenAll(users.Select(async u =>
        {
            var remaining = await _loginAttemptService.GetLockoutRemainingSecondsAsync(u.Username);
            return new UserListItem
            {
                UserId = u.UserId,
                Username = u.Username,
                DisplayName = u.DisplayName,
                Role = u.Role.ToString(),
                Status = u.Status.ToString(),
                UserType = u.UserType.ToString(),
                BotKind = u.UserType == UserType.Bot ? u.BotKind?.ToString() : null,
                AvatarFileName = u.AvatarFileName,
                AvatarUrl = BuildAvatarUrl(u),
                CreatedAt = u.CreatedAt,
                LastLoginAt = u.LastLoginAt,
                LastActiveAt = u.LastActiveAt,
                IsLocked = remaining > 0,
                LockoutRemainingSeconds = remaining,
                SystemRoleKey = u.SystemRoleKey,
                EmergencyPasswordRemaining = EmergencyPasswordLogin.Eligible(u) ? EmergencyPasswordLogin.Remaining(u) : null,
                MiduoSsoSubjectType = u.MiduoSsoSubjectType,
                MiduoSsoSubjectMasked = u.MiduoSsoSubjectMasked,
                MiduoSsoDisplayNameSnapshot = u.MiduoSsoDisplayNameSnapshot,
                MiduoSsoBoundAt = u.MiduoSsoBoundAt,
                GroupCount = groupCountMap.GetValueOrDefault(u.UserId),
                TotalRunCount = runCountMap.GetValueOrDefault(u.UserId),
                TotalImageCount = imageCountMap.GetValueOrDefault(u.UserId),
                DefectCount = defectCountMap.GetValueOrDefault(u.UserId),
            };
        }));

        var response = new UserListResponse
        {
            Items = items.ToList(),
            Total = total,
            Page = page,
            PageSize = pageSize
        };

        return Ok(ApiResponse<UserListResponse>.Ok(response));
    }

    /// <summary>
    /// 获取单个用户
    /// </summary>
    [HttpGet("{userId}")]
    public async Task<IActionResult> GetUser(string userId)
    {
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        var remaining = await _loginAttemptService.GetLockoutRemainingSecondsAsync(user.Username);
        var response = new UserDetailResponse
        {
            UserId = user.UserId,
            Username = user.Username,
            DisplayName = user.DisplayName,
            Role = user.Role.ToString(),
            Status = user.Status.ToString(),
            UserType = user.UserType.ToString(),
            BotKind = user.UserType == UserType.Bot ? user.BotKind?.ToString() : null,
            AvatarFileName = user.AvatarFileName,
            AvatarUrl = BuildAvatarUrl(user),
            CreatedAt = user.CreatedAt,
            LastLoginAt = user.LastLoginAt,
            LastActiveAt = user.LastActiveAt,
            IsLocked = remaining > 0,
            LockoutRemainingSeconds = remaining,
            MiduoSsoSubjectType = user.MiduoSsoSubjectType,
            MiduoSsoSubjectMasked = user.MiduoSsoSubjectMasked,
            MiduoSsoDisplayNameSnapshot = user.MiduoSsoDisplayNameSnapshot,
            MiduoSsoBoundAt = user.MiduoSsoBoundAt
        };

        return Ok(ApiResponse<UserDetailResponse>.Ok(response));
    }

    /// <summary>
    /// 获取用户简要资料（用于卡片悬浮展示）
    /// </summary>
    [HttpGet("{userId}/profile")]
    public async Task<IActionResult> GetUserProfile(string userId, CancellationToken ct)
    {
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync(ct);

        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        // 查询用户加入的群组（通过 GroupMembers 集合）
        var memberGroups = await _db.GroupMembers
            .Find(m => m.UserId == userId)
            .ToListAsync(ct);

        var groupIds = memberGroups.Select(m => m.GroupId).ToList();
        var groups = new List<UserProfileGroupItem>();
        if (groupIds.Count > 0)
        {
            // 获取群组基本信息
            var groupDocs = await _db.Groups.Find(g => groupIds.Contains(g.GroupId)).ToListAsync(ct);

            // 统计每个群组的成员数
            var memberCounts = await _db.GroupMembers.Aggregate()
                .Match(Builders<GroupMember>.Filter.In(m => m.GroupId, groupIds))
                .Group(m => m.GroupId, g => new { GroupId = g.Key, Count = g.Count() })
                .ToListAsync(ct);
            var countMap = memberCounts.ToDictionary(x => x.GroupId, x => x.Count);

            groups = groupDocs.Select(g => new UserProfileGroupItem
            {
                GroupId = g.GroupId,
                Name = g.GroupName ?? g.GroupId,
                MemberCount = countMap.GetValueOrDefault(g.GroupId, 0)
            }).ToList();
        }

        // 查询用户使用的 Agent 统计（按 appKey 分组，最近30天）- 从 ImageGenRuns 获取
        var thirtyDaysAgo = DateTime.UtcNow.AddDays(-30);
        var agentUsageFilter = Builders<ImageGenRun>.Filter.And(
            Builders<ImageGenRun>.Filter.Eq(r => r.OwnerAdminId, userId),
            Builders<ImageGenRun>.Filter.Gte(r => r.CreatedAt, thirtyDaysAgo),
            Builders<ImageGenRun>.Filter.Ne(r => r.AppKey, null)
        );

        var agentStats = await _db.ImageGenRuns.Aggregate()
            .Match(agentUsageFilter)
            .Group(r => r.AppKey, g => new
            {
                AppKey = g.Key,
                Count = g.Count()
            })
            .SortByDescending(x => x.Count)
            .Limit(5)
            .ToListAsync(ct);

        var agentUsage = agentStats
            .Where(x => !string.IsNullOrEmpty(x.AppKey))
            .Select(x => new UserProfileAgentUsageItem
            {
                AppKey = x.AppKey!,
                UsageCount = x.Count
            })
            .ToList();

        // 统计生图任务总数（最近30天）
        var runCountFilter = Builders<ImageGenRun>.Filter.And(
            Builders<ImageGenRun>.Filter.Eq(r => r.OwnerAdminId, userId),
            Builders<ImageGenRun>.Filter.Gte(r => r.CreatedAt, thirtyDaysAgo)
        );
        var totalRunCount = (int)await _db.ImageGenRuns.CountDocumentsAsync(runCountFilter, cancellationToken: ct);

        // 统计生成的图片总数（最近30天）
        var imageCountFilter = Builders<ImageGenRunItem>.Filter.And(
            Builders<ImageGenRunItem>.Filter.Eq(i => i.OwnerAdminId, userId),
            Builders<ImageGenRunItem>.Filter.Gte(i => i.CreatedAt, thirtyDaysAgo)
        );
        var totalImageCount = (int)await _db.ImageGenRunItems.CountDocumentsAsync(imageCountFilter, cancellationToken: ct);

        // 统计缺陷数（最近30天）- 收到的（被指派给我）和提交的（我报告的）
        var defectReceivedFilter = Builders<DefectReport>.Filter.And(
            Builders<DefectReport>.Filter.Eq(d => d.AssigneeId, userId),
            Builders<DefectReport>.Filter.Eq(d => d.IsDeleted, false),
            Builders<DefectReport>.Filter.Gte(d => d.CreatedAt, thirtyDaysAgo)
        );
        var defectReceivedCount = (int)await _db.DefectReports.CountDocumentsAsync(defectReceivedFilter, cancellationToken: ct);

        var defectSubmittedFilter = Builders<DefectReport>.Filter.And(
            Builders<DefectReport>.Filter.Eq(d => d.ReporterId, userId),
            Builders<DefectReport>.Filter.Eq(d => d.IsDeleted, false),
            Builders<DefectReport>.Filter.Gte(d => d.CreatedAt, thirtyDaysAgo)
        );
        var defectSubmittedCount = (int)await _db.DefectReports.CountDocumentsAsync(defectSubmittedFilter, cancellationToken: ct);

        var remaining = await _loginAttemptService.GetLockoutRemainingSecondsAsync(user.Username);

        var profile = new UserProfileResponse
        {
            UserId = user.UserId,
            Username = user.Username,
            DisplayName = user.DisplayName,
            Role = user.Role.ToString(),
            Status = user.Status.ToString(),
            UserType = user.UserType.ToString(),
            BotKind = user.UserType == UserType.Bot ? user.BotKind?.ToString() : null,
            AvatarFileName = user.AvatarFileName,
            AvatarUrl = BuildAvatarUrl(user),
            CreatedAt = user.CreatedAt,
            LastLoginAt = user.LastLoginAt,
            LastActiveAt = user.LastActiveAt,
            IsLocked = remaining > 0,
            Groups = groups,
            AgentUsage = agentUsage,
            TotalImageCount = totalImageCount,
            TotalRunCount = totalRunCount,
            DefectStats = (defectReceivedCount > 0 || defectSubmittedCount > 0)
                ? new UserProfileDefectStats
                {
                    ReceivedCount = defectReceivedCount,
                    SubmittedCount = defectSubmittedCount
                }
                : null
        };

        return Ok(ApiResponse<UserProfileResponse>.Ok(profile));
    }

    /// <summary>
    /// 更新用户头像（仅保存"头像文件名"，不保存域名/完整URL）
    /// </summary>
    [HttpPut("{userId}/avatar")]
    public async Task<IActionResult> UpdateUserAvatar(string userId, [FromBody] UpdateAvatarRequest request, CancellationToken ct)
    {
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync(ct);
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        var fileName = (request?.AvatarFileName ?? string.Empty).Trim();
        fileName = string.IsNullOrWhiteSpace(fileName) ? null : fileName.ToLowerInvariant();

        var (ok2, err2) = ValidateAvatarFileName(fileName);
        if (!ok2) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, err2 ?? "头像文件名不合法"));

        User? previousUser;
        await using (var avatarMutationLease = await VideoAssetMutationLease.AcquireAsync(
                         _db,
                         ProfileAvatarObjectCleanupPolicy.BuildUserMutationLeaseKey(userId),
                         ct))
        {
            if (!string.IsNullOrWhiteSpace(fileName))
            {
                var objectKey = $"{AvatarUrlBuilder.AvatarPathPrefix}/{fileName}";
                bool avatarExists;
                try
                {
                    avatarExists = await _assetStorage.ExistsAsync(objectKey, ct);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Admin avatar object validation failed. userId={UserId}", userId);
                    return StatusCode(
                        StatusCodes.Status503ServiceUnavailable,
                        ApiResponse<object>.Fail(
                            "AVATAR_STORAGE_UNAVAILABLE",
                            "头像存储暂时不可用，原头像未变更，请稍后重试"));
                }

                if (!avatarExists)
                {
                    return NotFound(ApiResponse<object>.Fail(
                        "AVATAR_NOT_FOUND",
                        "头像文件不存在，原头像未变更，请重新上传后再试"));
                }
            }

            previousUser = await _db.Users.FindOneAndUpdateAsync<User, User>(
                u => u.UserId == userId,
                Builders<User>.Update.Set(u => u.AvatarFileName, fileName),
                new FindOneAndUpdateOptions<User, User> { ReturnDocument = ReturnDocument.Before },
                ct);
        }
        if (previousUser == null)
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        await _avatarGenerationCleanup.TrackAndTryDeleteSupersededAvatarAsync(
            userId,
            previousUser.AvatarFileName,
            fileName,
            CancellationToken.None);

        return Ok(ApiResponse<UserAvatarUpdateResponse>.Ok(new UserAvatarUpdateResponse
        {
            UserId = userId,
            AvatarFileName = fileName,
            UpdatedAt = DateTime.UtcNow
        }));
    }

    /// <summary>
    /// 上传并更新用户头像（上传图片 -> 覆盖写 COS -> 更新 users.avatarFileName）
    /// 约束：
    /// - 仅支持图片：png/jpg/gif/webp
    /// - 头像文件名固定为 {username}.{ext}（全小写）
    /// </summary>
    [HttpPost("{userId}/avatar/upload")]
    [RequestSizeLimit(MaxAvatarUploadBytes)]
    [ProducesResponseType(typeof(ApiResponse<UserAvatarUploadResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> UploadUserAvatar([FromRoute] string userId, [FromForm] IFormFile file, CancellationToken ct)
    {
        var uid = (userId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(uid))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "userId 不能为空"));

        var user = await _db.Users.Find(u => u.UserId == uid).FirstOrDefaultAsync(ct);
        if (user == null)
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));

        if (file == null || file.Length <= 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "file 不能为空"));
        if (file.Length > MaxAvatarUploadBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_TOO_LARGE, "文件过大"));

        // 仅图片：优先从文件名扩展名推断，其次从 MIME 推断
        var ext = NormalizeAvatarImageExt(Path.GetExtension(file.FileName ?? string.Empty));
        var mime = (file.ContentType ?? string.Empty).Trim();
        if (ext == null)
        {
            ext = GuessAvatarImageExtFromMime(mime);
        }
        if (ext == null)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持图片格式：png/jpg/gif/webp"));
        }

        // 如果 MIME 不可信/为空，回填为与 ext 匹配的标准值
        if (string.IsNullOrWhiteSpace(mime) || mime == "application/octet-stream")
        {
            mime = GuessAvatarMimeFromExt(ext);
        }
        // 再次兜底：要求 MIME 必须是 image/*
        if (!mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持图片上传"));
        }

        // 固定文件名策略：{username}.{ext}
        var usernameLower = (user.Username ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(usernameLower))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "用户数据异常：username 为空"));

        var avatarFileName = $"{usernameLower}.{ext}".ToLowerInvariant();
        var (ok, err) = ValidateAvatarFileName(avatarFileName);
        if (!ok)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, err ?? "头像文件名不合法"));

        byte[] bytes;
        await using (var ms = new MemoryStream())
        {
            await file.CopyToAsync(ms, ct);
            bytes = ms.ToArray();
        }
        if (bytes.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "file 内容为空"));

        var objectKey = $"{AvatarUrlBuilder.AvatarPathPrefix}/{avatarFileName}".ToLowerInvariant();

        var now = DateTime.UtcNow;
        User? previousUser;
        await using (var avatarMutationLease = await VideoAssetMutationLease.AcquireAsync(
                         _db,
                         ProfileAvatarObjectCleanupPolicy.BuildUserMutationLeaseKey(uid),
                         ct))
        {
            await _assetStorage.UploadToKeyAsync(objectKey, bytes, mime, ct);
            previousUser = await _db.Users.FindOneAndUpdateAsync<User, User>(
                u => u.UserId == uid,
                Builders<User>.Update.Set(u => u.AvatarFileName, avatarFileName),
                new FindOneAndUpdateOptions<User, User> { ReturnDocument = ReturnDocument.Before },
                ct);
        }
        if (previousUser == null)
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        await _avatarGenerationCleanup.TrackAndTryDeleteSupersededAvatarAsync(
            uid,
            previousUser.AvatarFileName,
            avatarFileName,
            CancellationToken.None);

        user.AvatarFileName = avatarFileName;
        var avatarUrl = AvatarUrlBuilder.BuildFresh(_cfg, user);

        _logger.LogInformation("Admin uploaded user avatar. userId={UserId} file={File} size={Size}",
            uid, avatarFileName, bytes.Length);

        return Ok(ApiResponse<UserAvatarUploadResponse>.Ok(new UserAvatarUploadResponse
        {
            UserId = uid,
            AvatarFileName = avatarFileName,
            AvatarUrl = avatarUrl,
            UpdatedAt = now
        }));
    }

    /// <summary>
    /// 创建用户（管理员）
    /// </summary>
    [HttpPost]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CreateUser([FromBody] AdminCreateUserRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cached = await _db.AdminIdempotencyRecords
                .Find(x => x.OwnerAdminId == adminId && x.Scope == "admin_users_create" && x.IdempotencyKey == idemKey)
                .FirstOrDefaultAsync(ct);
            if (cached != null && !string.IsNullOrWhiteSpace(cached.PayloadJson))
            {
                try
                {
                    var payload = JsonSerializer.Deserialize<JsonElement>(cached.PayloadJson);
                    return Ok(ApiResponse<object>.Ok(payload));
                }
                catch
                {
                    // ignore：幂等记录损坏时，降级为正常处理
                }
            }
        }

        var username = (request?.Username ?? string.Empty).Trim();
        var (uOk, uErr) = ValidateUsername(username);
        if (!uOk) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, uErr ?? "用户名不合法"));

        var displayName = (request?.DisplayName ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(displayName)) displayName = username;
        if (displayName.Length > 50)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "显示名称不能超过50字符"));

        var roleRaw = (request?.Role ?? string.Empty).Trim();
        if (!Enum.TryParse<UserRole>(roleRaw, ignoreCase: true, out var role))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "role 不合法（PM/DEV/QA/ADMIN）"));

        var password = request?.Password ?? string.Empty;
        if (string.IsNullOrWhiteSpace(password))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "密码不能为空"));

        // 管理后台创建用户：不强制复杂度规则（避免与“用户名只能字母数字下划线”产生误导/冲突）
        // 仅保留非空与最大长度保护
        if (password.Length > 128)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "密码长度不能超过128位"));

        var existed = await _db.Users.Find(u => u.Username == username).Limit(1).FirstOrDefaultAsync(ct);
        if (existed != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.USERNAME_EXISTS, "用户名已存在"));

        var miduoSubjectType = NormalizeMiduoSubjectType(request?.MiduoSsoSubjectType);
        var miduoSubjectValue = NormalizeMiduoSubjectValue(miduoSubjectType, request?.MiduoSsoSubjectValue ?? string.Empty);
        var miduoAppCode = await GetConfiguredMiduoAppCodeAsync(ct);
        if (!string.IsNullOrWhiteSpace(miduoSubjectValue) && string.IsNullOrWhiteSpace(miduoAppCode))
            return BadRequest(ApiResponse<object>.Fail("MIDUO_SSO_NOT_CONFIGURED", "请先配置米多星球 SSO appCode"));
        var miduoSubjectHash = !string.IsNullOrWhiteSpace(miduoSubjectValue)
            ? HashMiduoSubject(miduoAppCode!, miduoSubjectType, miduoSubjectValue)
            : null;
        if (!string.IsNullOrWhiteSpace(miduoSubjectHash))
        {
            var occupied = await _db.Users
                .Find(u => u.MiduoSsoSubjectType == miduoSubjectType && u.MiduoSsoSubjectHash == miduoSubjectHash)
                .Limit(1)
                .FirstOrDefaultAsync(ct);
            if (occupied != null)
            {
                return BadRequest(ApiResponse<object>.Fail("SSO_BINDING_EXISTS", $"该米多星球绑定值已绑定到用户 {occupied.Username}"));
            }
        }

        var user = new User
        {
            UserId = await _idGenerator.GenerateIdAsync("user"),
            Username = username,
            DisplayName = displayName,
            Role = role,
            Status = UserStatus.Active,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword(password),
            CreatedAt = DateTime.UtcNow,
            MustResetPassword = true  // 首次登录需要重置密码
        };
        if (!string.IsNullOrWhiteSpace(miduoSubjectValue))
        {
            user.MiduoSsoSubjectType = miduoSubjectType;
            user.MiduoSsoSubjectHash = miduoSubjectHash;
            user.MiduoSsoSubjectMasked = MaskMiduoSubject(miduoSubjectType, miduoSubjectValue);
            user.MiduoSsoDisplayNameSnapshot = displayName;
            user.MiduoSsoBoundAt = DateTime.UtcNow;
        }

        try
        {
            await _db.Users.InsertOneAsync(user, cancellationToken: ct);
        }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.USERNAME_EXISTS, "用户名已存在"));
        }

        _logger.LogWarning("Admin created user: username={Username}, role={Role}", user.Username, user.Role);

        var payload2 = new AdminCreateUserResponse
        {
            UserId = user.UserId,
            Username = user.Username,
            DisplayName = user.DisplayName,
            Role = user.Role.ToString(),
            Status = user.Status.ToString(),
            CreatedAt = user.CreatedAt
        };

        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var rec = new AdminIdempotencyRecord
            {
                Id = Guid.NewGuid().ToString("N"),
                OwnerAdminId = adminId,
                Scope = "admin_users_create",
                IdempotencyKey = idemKey,
                PayloadJson = JsonSerializer.Serialize(payload2),
                CreatedAt = DateTime.UtcNow
            };
            try
            {
                await _db.AdminIdempotencyRecords.InsertOneAsync(rec, cancellationToken: ct);
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // ignore：并发写入同一 idemKey，保持幂等
            }
        }

        return Ok(ApiResponse<object>.Ok(payload2));
    }

    /// <summary>
    /// 批量创建用户（管理员）
    /// </summary>
    [HttpPost("bulk")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    public async Task<IActionResult> BulkCreateUsers([FromBody] AdminBulkCreateUsersRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();
        var idemKey = (Request.Headers["Idempotency-Key"].ToString() ?? string.Empty).Trim();
        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var cached = await _db.AdminIdempotencyRecords
                .Find(x => x.OwnerAdminId == adminId && x.Scope == "admin_users_bulk_create" && x.IdempotencyKey == idemKey)
                .FirstOrDefaultAsync(ct);
            if (cached != null && !string.IsNullOrWhiteSpace(cached.PayloadJson))
            {
                try
                {
                    var payload = JsonSerializer.Deserialize<JsonElement>(cached.PayloadJson);
                    return Ok(ApiResponse<object>.Ok(payload));
                }
                catch
                {
                    // ignore
                }
            }
        }

        var items = request?.Items ?? new List<AdminBulkCreateUserItem>();
        if (items.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "items 不能为空"));
        if (items.Count > 200)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "批量创建数量过大（上限 200）"));

        var failed = new List<AdminBulkCreateUserError>();
        var valid = new List<(string username, string displayName, UserRole role, string password)>();

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var it in items)
        {
            var username = (it?.Username ?? string.Empty).Trim();
            var (uOk, uErr) = ValidateUsername(username);
            if (!uOk)
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = uErr ?? "用户名不合法" });
                continue;
            }

            if (!seen.Add(username))
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "用户名重复" });
                continue;
            }

            var displayName = (it?.DisplayName ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(displayName)) displayName = username;
            if (displayName.Length > 50)
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "显示名称不能超过50字符" });
                continue;
            }

            var roleRaw = (it?.Role ?? string.Empty).Trim();
            if (!Enum.TryParse<UserRole>(roleRaw, ignoreCase: true, out var role))
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "role 不合法（PM/DEV/QA/ADMIN）" });
                continue;
            }

            var password = it?.Password ?? string.Empty;
            if (string.IsNullOrWhiteSpace(password))
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "密码不能为空" });
                continue;
            }
            if (password.Length > 128)
            {
                failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "密码长度不能超过128位" });
                continue;
            }

            valid.Add((username, displayName, role, password));
        }

        // 已存在用户名（一次性查询）
        var validUsernames = valid.Select(x => x.username).ToArray();
        var existedUsernames = await _db.Users
            .Find(u => validUsernames.Contains(u.Username))
            .Project(u => u.Username)
            .ToListAsync(ct);

        var existedSet = new HashSet<string>(existedUsernames, StringComparer.Ordinal);
        foreach (var un in existedSet)
        {
            failed.Add(new AdminBulkCreateUserError { Username = un, Code = ErrorCodes.USERNAME_EXISTS, Message = "用户名已存在" });
        }

        var toCreate = valid.Where(x => !existedSet.Contains(x.username)).ToList();
        var docs = new List<User>();
        foreach (var x in toCreate)
        {
            docs.Add(new User
            {
                UserId = await _idGenerator.GenerateIdAsync("user"),
                Username = x.username,
                DisplayName = x.displayName,
                Role = x.role,
                Status = UserStatus.Active,
                PasswordHash = BCrypt.Net.BCrypt.HashPassword(x.password),
                CreatedAt = DateTime.UtcNow,
                MustResetPassword = true  // 首次登录需要重置密码
            });
        }

        if (docs.Count > 0)
        {
            try
            {
                await _db.Users.InsertManyAsync(docs, new InsertManyOptions { IsOrdered = false }, ct);
            }
            catch (MongoBulkWriteException<User> ex)
            {
                // 处理并发导致的重复用户名
                foreach (var we in ex.WriteErrors)
                {
                    if (we.Category != ServerErrorCategory.DuplicateKey) continue;
                    if (we.Index < 0 || we.Index >= docs.Count) continue;
                    var username = docs[we.Index].Username;
                    failed.Add(new AdminBulkCreateUserError { Username = username, Code = ErrorCodes.USERNAME_EXISTS, Message = "用户名已存在" });
                }

                // 从成功列表中剔除失败的重复项
                var dupSet = new HashSet<string>(
                    failed.Where(x => x.Code == ErrorCodes.USERNAME_EXISTS).Select(x => x.Username),
                    StringComparer.Ordinal);
                docs = docs.Where(d => !dupSet.Contains(d.Username)).ToList();
            }
        }

        var createdItems = docs.Select(u => new AdminCreateUserResponse
        {
            UserId = u.UserId,
            Username = u.Username,
            DisplayName = u.DisplayName,
            Role = u.Role.ToString(),
            Status = u.Status.ToString(),
            CreatedAt = u.CreatedAt
        }).ToList();

        var payload2 = new AdminBulkCreateUsersResponse
        {
            RequestedCount = items.Count,
            CreatedCount = createdItems.Count,
            FailedCount = failed.Count,
            CreatedItems = createdItems,
            FailedItems = failed
        };

        _logger.LogWarning(
            "Admin bulk created users: requested={Requested} created={Created} failed={Failed}",
            payload2.RequestedCount,
            payload2.CreatedCount,
            payload2.FailedCount);

        if (!string.IsNullOrWhiteSpace(idemKey))
        {
            var rec = new AdminIdempotencyRecord
            {
                Id = Guid.NewGuid().ToString("N"),
                OwnerAdminId = adminId,
                Scope = "admin_users_bulk_create",
                IdempotencyKey = idemKey,
                PayloadJson = JsonSerializer.Serialize(payload2),
                CreatedAt = DateTime.UtcNow
            };
            try
            {
                await _db.AdminIdempotencyRecords.InsertOneAsync(rec, cancellationToken: ct);
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // ignore
            }
        }

        return Ok(ApiResponse<object>.Ok(payload2));
    }

    public sealed record EmergencyApproval(string PlanetUserId);

    /// <summary>独立核验星球用户 ID 后限时授权，不修改正式绑定或密码错误锁定。</summary>
    [HttpPost("{userId}/emergency-password/unlock")]
    public async Task<IActionResult> UnlockEmergencyPassword(string userId, [FromBody] EmergencyApproval approval, CancellationToken ct)
    {
        if (User.FindFirstValue("clientType") != "admin" || User.FindFirstValue("authType") == "agent-apikey")
            return Forbid();
        var actor = GetAdminId();
        var requestId = HttpContext.Items["RequestId"]?.ToString() ?? HttpContext.TraceIdentifier;
        var settings = await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(ct);
        var url = new[] { settings?.MiduoSsoBaseUrl, _cfg["MiduoSso:BaseUrl"], _cfg["MIDUO_SSO_BASE_URL"],
            _cfg["MiduoPlanetSso:BaseUrl"], _cfg["MIDUO_PLANET_SSO_BASE_URL"] }.FirstOrDefault(v => !string.IsNullOrWhiteSpace(v));
        var hash = MiduoPlanetIdentity.IdentityHash(approval.PlanetUserId, NormalizeAbsoluteHttpUrl(url, true),
            await GetConfiguredMiduoAppCodeAsync(ct));
        var account = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var policy = await _policies.ReadAsync(ct);
        if (hash == null || account == null || !policy.PasswordDisabled(settings) || !policy.Allows(DeploymentLoginPolicies.Planet)
            || !await EmergencyPasswordLogin.CanUseAsync(HttpContext, account, ct)
            || await _db.Users.Find(x => x.MiduoSsoUserIdHash == hash
                || (x.UserId != userId && x.EmergencyPasswordIdentity == hash && x.EmergencyPasswordUntil > DateTime.UtcNow)).AnyAsync(ct)
            || !await EmergencyPasswordLogin.UnlockAsync(_db.Users, account, hash, actor, requestId, ct))
            return Conflict(ApiResponse<object>.Fail("EMERGENCY_UNLOCK_DENIED", "未授权，请核对星球用户 ID、账号权限、登录策略及剩余次数。"));
        _logger.LogInformation("Emergency password unlocked. actor={Actor} userId={UserId} requestId={RequestId}", actor, userId, requestId);
        return Ok(ApiResponse<bool>.Ok(true));
    }

    /// <summary>
    /// 解除登录锁定（管理员）
    /// </summary>
    [HttpPost("{userId}/unlock")]
    [ProducesResponseType(typeof(ApiResponse<UnlockUserResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> UnlockUser(string userId)
    {
        var uid = (userId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(uid))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "userId 不能为空"));
        }

        var user = await _db.Users.Find(u => u.UserId == uid).FirstOrDefaultAsync();
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        await _loginAttemptService.UnlockAsync(user.Username);
        _logger.LogInformation("Admin unlocked user login lockout: userId={UserId}, username={Username}", uid, user.Username);

        return Ok(ApiResponse<UnlockUserResponse>.Ok(new UnlockUserResponse
        {
            UserId = uid,
            Username = user.Username,
            UnlockedAt = DateTime.UtcNow
        }));
    }

    /// <summary>
    /// 更新用户状态
    /// </summary>
    [HttpPut("{userId}/status")]
    public async Task<IActionResult> UpdateStatus(string userId, [FromBody] UpdateStatusRequest request)
    {
        var result = await _db.Users.UpdateOneAsync(
            u => u.UserId == userId,
            Builders<User>.Update.Set(u => u.Status, request.Status));

        if (result.MatchedCount == 0)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        _logger.LogInformation("User {UserId} status updated to {Status}", userId, request.Status);

        var response = new UserStatusUpdateResponse
        {
            UserId = userId,
            Status = request.Status.ToString()
        };

        return Ok(ApiResponse<UserStatusUpdateResponse>.Ok(response));
    }

    /// <summary>
    /// 更新用户角色
    /// </summary>
    [HttpPut("{userId}/role")]
    public async Task<IActionResult> UpdateRole(string userId, [FromBody] UpdateRoleRequest request)
    {
        var result = await _db.Users.UpdateOneAsync(
            u => u.UserId == userId,
            Builders<User>.Update.Set(u => u.Role, request.Role));

        if (result.MatchedCount == 0)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        _logger.LogInformation("User {UserId} role updated to {Role}", userId, request.Role);

        var response = new UserRoleUpdateResponse
        {
            UserId = userId,
            Role = request.Role.ToString()
        };

        return Ok(ApiResponse<UserRoleUpdateResponse>.Ok(response));
    }

    /// <summary>
    /// 修改用户密码（管理员）—— 管理员可设置任意密码，用户下次登录时须强制重置
    /// </summary>
    [HttpPut("{userId}/password")]
    public async Task<IActionResult> UpdatePassword(string userId, [FromBody] UpdatePasswordRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Password))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "密码不能为空"));
        }

        var passwordHash = BCrypt.Net.BCrypt.HashPassword(request.Password);
        var result = await _db.Users.UpdateOneAsync(
            u => u.UserId == userId,
            Builders<User>.Update
                .Set(u => u.PasswordHash, passwordHash)
                .Set(u => u.MustResetPassword, true));

        if (result.MatchedCount == 0)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        _logger.LogInformation("Admin updated user {UserId} password, mustResetPassword set to true", userId);

        var response = new UserPasswordUpdateResponse
        {
            UserId = userId,
            UpdatedAt = DateTime.UtcNow
        };

        return Ok(ApiResponse<UserPasswordUpdateResponse>.Ok(response));
    }

    /// <summary>
    /// 修改用户显示名称（仅 Human；用于管理后台修正姓名展示）
    /// </summary>
    [HttpPut("{userId}/display-name")]
    public async Task<IActionResult> UpdateDisplayName(string userId, [FromBody] UpdateDisplayNameRequest request, CancellationToken ct)
    {
        var uid = (userId ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(uid))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "userId 不能为空"));
        }

        var user = await _db.Users.Find(u => u.UserId == uid).FirstOrDefaultAsync(ct);
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        // 仅允许修改人类用户姓名（机器人账号为系统内置/服务账号，避免误改）
        if (user.UserType != UserType.Human)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅人类用户允许修改姓名"));
        }

        var name = (request?.DisplayName ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(name))
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "姓名不能为空"));
        }
        if (name.Length > 50)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "姓名不能超过50字符"));
        }

        await _db.Users.UpdateOneAsync(u => u.UserId == uid, Builders<User>.Update.Set(u => u.DisplayName, name), cancellationToken: ct);
        _logger.LogInformation("User {UserId} displayName updated by admin", uid);

        // 级联更新所有冗余姓名快照字段（周报域）：用户改名后保持各处展示一致
        // 使用 CancellationToken.None，避免客户端断开导致级联中断（server-authority 原则）
        var cascadeCt = CancellationToken.None;

        var teamLeaderUpdate = await _db.ReportTeams.UpdateManyAsync(
            Builders<ReportTeam>.Filter.Eq(t => t.LeaderUserId, uid),
            Builders<ReportTeam>.Update.Set(t => t.LeaderName, name).Set(t => t.UpdatedAt, DateTime.UtcNow),
            cancellationToken: cascadeCt);

        var teamMemberUpdate = await _db.ReportTeamMembers.UpdateManyAsync(
            Builders<ReportTeamMember>.Filter.Eq(m => m.UserId, uid),
            Builders<ReportTeamMember>.Update.Set(m => m.UserName, name),
            cancellationToken: cascadeCt);

        var reportAuthorUpdate = await _db.WeeklyReports.UpdateManyAsync(
            Builders<WeeklyReport>.Filter.Eq(r => r.UserId, uid),
            Builders<WeeklyReport>.Update.Set(r => r.UserName, name),
            cancellationToken: cascadeCt);

        var reportReviewerUpdate = await _db.WeeklyReports.UpdateManyAsync(
            Builders<WeeklyReport>.Filter.Eq(r => r.ReviewedBy, uid),
            Builders<WeeklyReport>.Update.Set(r => r.ReviewedByName, name),
            cancellationToken: cascadeCt);

        var reportReturnerUpdate = await _db.WeeklyReports.UpdateManyAsync(
            Builders<WeeklyReport>.Filter.Eq(r => r.ReturnedBy, uid),
            Builders<WeeklyReport>.Update.Set(r => r.ReturnedByName, name),
            cancellationToken: cascadeCt);

        var dailyLogUpdate = await _db.ReportDailyLogs.UpdateManyAsync(
            Builders<ReportDailyLog>.Filter.Eq(d => d.UserId, uid),
            Builders<ReportDailyLog>.Update.Set(d => d.UserName, name),
            cancellationToken: cascadeCt);

        var likeUpdate = await _db.ReportLikes.UpdateManyAsync(
            Builders<ReportLike>.Filter.Eq(l => l.UserId, uid),
            Builders<ReportLike>.Update.Set(l => l.UserName, name),
            cancellationToken: cascadeCt);

        var viewUpdate = await _db.ReportViewEvents.UpdateManyAsync(
            Builders<ReportViewEvent>.Filter.Eq(v => v.UserId, uid),
            Builders<ReportViewEvent>.Update.Set(v => v.UserName, name),
            cancellationToken: cascadeCt);

        _logger.LogInformation(
            "User {UserId} displayName cascade: teamLeader={TL}, teamMember={TM}, reportAuthor={RA}, reviewer={RV}, returner={RT}, dailyLog={DL}, like={LK}, view={VW}",
            uid,
            teamLeaderUpdate.ModifiedCount, teamMemberUpdate.ModifiedCount,
            reportAuthorUpdate.ModifiedCount, reportReviewerUpdate.ModifiedCount,
            reportReturnerUpdate.ModifiedCount, dailyLogUpdate.ModifiedCount,
            likeUpdate.ModifiedCount, viewUpdate.ModifiedCount);

        return Ok(ApiResponse<UserDisplayNameUpdateResponse>.Ok(new UserDisplayNameUpdateResponse
        {
            UserId = uid,
            DisplayName = name,
            UpdatedAt = DateTime.UtcNow
        }));
    }

    /// <summary>
    /// 一次性回填所有周报域的冗余姓名快照字段，将其对齐到 User 表当前 DisplayName。
    /// 用于历史数据修复 —— 早期改名未触发级联导致快照与 User 表不一致。
    /// </summary>
    [HttpPost("backfill-display-names")]
    public async Task<IActionResult> BackfillDisplayNames(CancellationToken ct)
    {
        var users = await _db.Users.Find(_ => true).ToListAsync(ct);
        long teamLeaderModified = 0;
        long teamMemberModified = 0;
        long reportAuthorModified = 0;
        long reportReviewerModified = 0;
        long reportReturnerModified = 0;
        long dailyLogModified = 0;
        long likeModified = 0;
        long viewModified = 0;

        foreach (var u in users)
        {
            var name = (u.DisplayName ?? string.Empty).Trim();
            if (string.IsNullOrWhiteSpace(name)) continue;
            var uid = u.UserId;

            teamLeaderModified += (await _db.ReportTeams.UpdateManyAsync(
                Builders<ReportTeam>.Filter.And(
                    Builders<ReportTeam>.Filter.Eq(t => t.LeaderUserId, uid),
                    Builders<ReportTeam>.Filter.Ne(t => t.LeaderName, name)),
                Builders<ReportTeam>.Update.Set(t => t.LeaderName, name).Set(t => t.UpdatedAt, DateTime.UtcNow),
                cancellationToken: ct)).ModifiedCount;

            teamMemberModified += (await _db.ReportTeamMembers.UpdateManyAsync(
                Builders<ReportTeamMember>.Filter.And(
                    Builders<ReportTeamMember>.Filter.Eq(m => m.UserId, uid),
                    Builders<ReportTeamMember>.Filter.Ne(m => m.UserName, name)),
                Builders<ReportTeamMember>.Update.Set(m => m.UserName, name),
                cancellationToken: ct)).ModifiedCount;

            reportAuthorModified += (await _db.WeeklyReports.UpdateManyAsync(
                Builders<WeeklyReport>.Filter.And(
                    Builders<WeeklyReport>.Filter.Eq(r => r.UserId, uid),
                    Builders<WeeklyReport>.Filter.Ne(r => r.UserName, name)),
                Builders<WeeklyReport>.Update.Set(r => r.UserName, name),
                cancellationToken: ct)).ModifiedCount;

            reportReviewerModified += (await _db.WeeklyReports.UpdateManyAsync(
                Builders<WeeklyReport>.Filter.And(
                    Builders<WeeklyReport>.Filter.Eq(r => r.ReviewedBy, uid),
                    Builders<WeeklyReport>.Filter.Ne(r => r.ReviewedByName, name)),
                Builders<WeeklyReport>.Update.Set(r => r.ReviewedByName, name),
                cancellationToken: ct)).ModifiedCount;

            reportReturnerModified += (await _db.WeeklyReports.UpdateManyAsync(
                Builders<WeeklyReport>.Filter.And(
                    Builders<WeeklyReport>.Filter.Eq(r => r.ReturnedBy, uid),
                    Builders<WeeklyReport>.Filter.Ne(r => r.ReturnedByName, name)),
                Builders<WeeklyReport>.Update.Set(r => r.ReturnedByName, name),
                cancellationToken: ct)).ModifiedCount;

            dailyLogModified += (await _db.ReportDailyLogs.UpdateManyAsync(
                Builders<ReportDailyLog>.Filter.And(
                    Builders<ReportDailyLog>.Filter.Eq(d => d.UserId, uid),
                    Builders<ReportDailyLog>.Filter.Ne(d => d.UserName, name)),
                Builders<ReportDailyLog>.Update.Set(d => d.UserName, name),
                cancellationToken: ct)).ModifiedCount;

            likeModified += (await _db.ReportLikes.UpdateManyAsync(
                Builders<ReportLike>.Filter.And(
                    Builders<ReportLike>.Filter.Eq(l => l.UserId, uid),
                    Builders<ReportLike>.Filter.Ne(l => l.UserName, name)),
                Builders<ReportLike>.Update.Set(l => l.UserName, name),
                cancellationToken: ct)).ModifiedCount;

            viewModified += (await _db.ReportViewEvents.UpdateManyAsync(
                Builders<ReportViewEvent>.Filter.And(
                    Builders<ReportViewEvent>.Filter.Eq(v => v.UserId, uid),
                    Builders<ReportViewEvent>.Filter.Ne(v => v.UserName, name)),
                Builders<ReportViewEvent>.Update.Set(v => v.UserName, name),
                cancellationToken: ct)).ModifiedCount;
        }

        _logger.LogWarning(
            "BackfillDisplayNames executed: users={U} teamLeader={TL} teamMember={TM} reportAuthor={RA} reviewer={RV} returner={RT} dailyLog={DL} like={LK} view={VW}",
            users.Count, teamLeaderModified, teamMemberModified,
            reportAuthorModified, reportReviewerModified, reportReturnerModified,
            dailyLogModified, likeModified, viewModified);

        return Ok(ApiResponse<object>.Ok(new
        {
            scannedUsers = users.Count,
            teamLeaderModified,
            teamMemberModified,
            reportAuthorModified,
            reportReviewerModified,
            reportReturnerModified,
            dailyLogModified,
            likeModified,
            viewModified,
        }));
    }

    /// <summary>
    /// 生成邀请码
    /// </summary>
    [HttpPost("invite-codes")]
    public async Task<IActionResult> GenerateInviteCode([FromBody] GenerateInviteCodeRequest request)
    {
        var adminId = User.FindFirst("sub")?.Value ?? "system";
        var codes = new List<string>();

        for (int i = 0; i < request.Count; i++)
        {
            var code = $"PRD-{Guid.NewGuid().ToString("N")[..8].ToUpper()}";
            await _db.InviteCodes.InsertOneAsync(new InviteCode
            {
                Code = code,
                CreatorId = adminId,
                ExpiresAt = request.ExpiresInDays.HasValue 
                    ? DateTime.UtcNow.AddDays(request.ExpiresInDays.Value) 
                    : null
            });
            codes.Add(code);
        }

        var response = new InviteCodeGenerateResponse { Codes = codes };
        return Ok(ApiResponse<InviteCodeGenerateResponse>.Ok(response));
    }

    /// <summary>
    /// 显式重建系统用户（默认关闭，仅供受控运维恢复）
    /// </summary>
    [HttpPost("initialize")]
    [ProducesResponseType(typeof(ApiResponse<InitializeUsersResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> InitializeUsers(CancellationToken ct)
    {
        var adminId = GetAdminId();
        if (!IsTruthy(_cfg["MAP_ALLOW_USER_REINITIALIZATION"]))
        {
            _logger.LogWarning("Admin {AdminId} attempted disabled user reinitialization", adminId);
            return StatusCode(
                StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED,
                    "用户重新初始化默认关闭。如确需执行，请由运维临时启用破窗开关并在完成后立即关闭。"));
        }

        InitialAdminCredentials credentials;
        try
        {
            // 必须先验证部署凭据，再进行任何删除，避免缺配置时留下空用户库。
            credentials = InitialAdminCredentials.Resolve(_cfg);
        }
        catch (InvalidOperationException ex)
        {
            _logger.LogWarning(ex, "Admin {AdminId} attempted user initialization without valid bootstrap credentials", adminId);
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }

        _logger.LogWarning("Admin {AdminId} is initializing users (will delete all existing users)", adminId);

        // 1. 删除所有用户
        var deleteResult = await _db.Users.DeleteManyAsync(_ => true, ct);
        _logger.LogInformation("Deleted {Count} users", deleteResult.DeletedCount);

        // 2. 创建部署环境指定的管理员账号
        var adminUser = new User
        {
            UserId = await _idGenerator.GenerateIdAsync("user"),
            Username = credentials.Username,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword(credentials.Password),
            DisplayName = "管理员",
            Role = UserRole.ADMIN,
            Status = UserStatus.Active,
            UserType = UserType.Human,
            CreatedAt = DateTime.UtcNow
        };
        await _db.Users.InsertOneAsync(adminUser, cancellationToken: ct);
        _logger.LogInformation("Created admin user: {UserId}", adminUser.UserId);

        // 3. 创建三个机器人账号（使用独立的 robot 序列）
        var botUsers = new List<User>();
        
        var botPm = new User
        {
            UserId = await _idGenerator.GenerateIdAsync("robot"),
            Username = "bot_pm",
            DisplayName = "产品经理机器人",
            Role = UserRole.PM,
            Status = UserStatus.Active,
            UserType = UserType.Bot,
            BotKind = BotKind.PM,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword($"bot-secret-{Guid.NewGuid():N}"),
            CreatedAt = DateTime.UtcNow
        };
        botUsers.Add(botPm);

        var botDev = new User
        {
            UserId = await _idGenerator.GenerateIdAsync("robot"),
            Username = "bot_dev",
            DisplayName = "开发机器人",
            Role = UserRole.DEV,
            Status = UserStatus.Active,
            UserType = UserType.Bot,
            BotKind = BotKind.DEV,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword($"bot-secret-{Guid.NewGuid():N}"),
            CreatedAt = DateTime.UtcNow
        };
        botUsers.Add(botDev);

        var botQa = new User
        {
            UserId = await _idGenerator.GenerateIdAsync("robot"),
            Username = "bot_qa",
            DisplayName = "测试机器人",
            Role = UserRole.QA,
            Status = UserStatus.Active,
            UserType = UserType.Bot,
            BotKind = BotKind.QA,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword($"bot-secret-{Guid.NewGuid():N}"),
            CreatedAt = DateTime.UtcNow
        };
        botUsers.Add(botQa);

        await _db.Users.InsertManyAsync(botUsers, cancellationToken: ct);
        _logger.LogInformation("Created {Count} bot users", botUsers.Count);

        var response = new InitializeUsersResponse
        {
            DeletedCount = deleteResult.DeletedCount,
            AdminUserId = adminUser.UserId,
            AdminUsername = adminUser.Username,
            BotUserIds = botUsers.Select(b => b.UserId).ToList()
        };

        return Ok(ApiResponse<InitializeUsersResponse>.Ok(response));
    }

    // 展示配置独立保存，浏览器不能指定部署或修改企业凭据。
    [HttpPut("login-page")]
    public async Task<IActionResult> UpdateLoginPage([FromBody] UpdateLoginPageRequest request, CancellationToken ct)
    {
        if (request.Page is null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请先填写登录页设置。"));
        if (DeploymentLoginPolicies.Validate(request.Page, request.PasswordLoginDisabled) is { } error)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));

        var actor = GetAdminId();
        await using var change = request.PasswordLoginDisabled ? await _policies.TryLockSignInChangeAsync(ct) : null;
        if (request.PasswordLoginDisabled)
        {
            if (change is null) return LoginSettingsBusy();
            var settings = await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(ct);
            if (!MiduoPlanetSsoController.ResolveOptions(settings, _cfg, new()).Enabled)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                    "请先完成企业登录接入，再关闭常规密码登录，以便用户重新验证身份。"));
        }

        request.Page.Title = request.Page.Title.Trim();
        request.Page.Notice = request.Page.Notice.Trim();
        await _policies.SaveAsync(request.Page, request.PasswordLoginDisabled, actor, ct);
        _logger.LogInformation("Login page updated. deployment={Deployment} actor={Actor} methods={Methods} passwordDisabled={Disabled}",
            _policies.Deployment, actor, request.Page.MethodOrder, request.PasswordLoginDisabled);
        return Ok(ApiResponse<UpdateLoginPageRequest>.Ok(request));
    }

    private IActionResult LoginSettingsBusy() => Conflict(ApiResponse<object>.Fail(
        "LOGIN_SETTINGS_BUSY", "正在保存其他登录设置，本次未保存。请稍后刷新页面重试。"));

    private async Task<List<string>> AvailableMethodsAsync(AppSettings? settings, DeploymentLoginPolicy policy, CancellationToken ct)
    {
        var methods = new List<string>();
        var login = HttpContext.RequestServices.GetRequiredService<MapLoginSettings>();
        var matches = login.Matches(Request);
        if (matches && login.PasskeyEnabled) methods.Add(MapLoginSettings.Passkey);
        if (matches && await HttpContext.RequestServices.GetRequiredService<GoogleLoginClient>().IsConfiguredAsync(policy, ct))
            methods.Add(MapLoginSettings.Google);
        if (MiduoPlanetSsoController.ResolveOptions(settings, _cfg, new()).Enabled)
            methods.Add(DeploymentLoginPolicies.Planet);
        if (HttpContext.RequestServices.GetRequiredService<CdsSsoSettings>().IsForRequest(Request))
            methods.Add(DeploymentLoginPolicies.Cds);
        return methods;
    }

    [HttpGet("miduo-sso/config")]
    [ResponseCache(Location = ResponseCacheLocation.None, NoStore = true)]
    [ProducesResponseType(typeof(ApiResponse<MiduoSsoConfigResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> GetMiduoSsoConfig(CancellationToken ct)
    {
        var settings = await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(ct);
        var envEnabled = IsTruthy(_cfg["MiduoSso:Enabled"] ?? _cfg["MIDUO_SSO_ENABLED"] ?? _cfg["MiduoPlanetSso:Enabled"] ?? _cfg["MIDUO_PLANET_SSO_ENABLED"]);
        var policy = await _policies.ReadAsync(ct);
        var response = new MiduoSsoConfigResponse
        {
            Deployment = _policies.Deployment,
            LoginPage = policy.Page,
            AvailableMethods = await AvailableMethodsAsync(settings, policy, ct),
            Enabled = settings?.MiduoSsoEnabled ?? envEnabled,
            BaseUrl = settings?.MiduoSsoBaseUrl ?? string.Empty,
            AppCode = settings?.MiduoSsoAppCode ?? string.Empty,
            HasAppSecret = !string.IsNullOrWhiteSpace(settings?.MiduoSsoAppSecret),
            RedirectUri = settings?.MiduoSsoRedirectUri ?? string.Empty,
            Label = MiduoPlanetSsoController.ResolveOptions(settings, _cfg, policy).Label,
            SubjectType = NormalizeMiduoSubjectType(settings?.MiduoSsoSubjectType),
            PasswordLoginDisabled = policy.PasswordDisabled(settings),
            PasswordLoginBreakGlassEnabled = IsTruthy(_cfg["MAP_PASSWORD_LOGIN_BREAK_GLASS"])
                || IsTruthy(_cfg["PASSWORD_LOGIN_BREAK_GLASS"])
                || IsTruthy(_cfg["MIDUO_SSO_PASSWORD_LOGIN_BREAK_GLASS"])
        };
        return Ok(ApiResponse<MiduoSsoConfigResponse>.Ok(response));
    }

    [HttpPut("miduo-sso/config")]
    [ProducesResponseType(typeof(ApiResponse<MiduoSsoConfigResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> UpdateMiduoSsoConfig([FromBody] UpdateMiduoSsoConfigRequest request, CancellationToken ct)
    {
        var baseUrl = NormalizeAbsoluteHttpUrl(request.BaseUrl, trimTrailingSlash: true);
        var appCode = (request.AppCode ?? string.Empty).Trim();
        var appSecret = (request.AppSecret ?? string.Empty).Trim();
        var redirectUri = NormalizeAbsoluteHttpUrl(request.RedirectUri, trimTrailingSlash: false);
        var label = string.IsNullOrWhiteSpace(request.Label) ? "米多星球" : request.Label.Trim();
        var subjectType = NormalizeMiduoSubjectType(request.SubjectType);

        if (request.Enabled)
        {
            if (string.IsNullOrWhiteSpace(baseUrl))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "Base URL 必须是有效的 http(s) 地址"));
            if (string.IsNullOrWhiteSpace(appCode))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "appCode 不能为空"));
            if (string.IsNullOrWhiteSpace(redirectUri))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "回调地址必须是有效的 http(s) 地址"));
        }
        await using var change = await _policies.TryLockSignInChangeAsync(ct);
        if (change is null) return LoginSettingsBusy();
        var existing = await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(ct);
        var policy = await _policies.ReadAsync(ct);
        if (request.PasswordLoginDisabled is { } disabled && disabled != policy.PasswordDisabled(existing))
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "密码策略已移到登录页设置，请刷新后在登录页中修改。"));
        if (!request.Enabled && await _policies.WouldDisableRequiredEnterpriseAsync(existing, ct))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                "部分部署或默认设置已关闭常规密码登录。请先恢复密码登录，再停用共享企业接入。若只想隐藏本站入口，请在「登录页」中允许常规密码登录并取消勾选企业登录。"));

        var secretToSave = !string.IsNullOrWhiteSpace(appSecret)
            ? appSecret
            : existing?.MiduoSsoAppSecret;
        if (request.Enabled && string.IsNullOrWhiteSpace(secretToSave))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "appSecret 不能为空"));

        var update = Builders<AppSettings>.Update
            .Set(x => x.MiduoSsoEnabled, request.Enabled)
            .Set(x => x.MiduoSsoBaseUrl, baseUrl ?? string.Empty)
            .Set(x => x.MiduoSsoAppCode, appCode)
            .Set(x => x.MiduoSsoAppSecret, secretToSave)
            .Set(x => x.MiduoSsoRedirectUri, redirectUri ?? string.Empty)
            .Set(x => x.MiduoSsoLabel, label)
            .Set(x => x.MiduoSsoSubjectType, subjectType)
            .Set(x => x.UpdatedAt, DateTime.UtcNow)
            .SetOnInsert(x => x.Id, "global");

        await _db.AppSettings.UpdateOneAsync(x => x.Id == "global", update, new UpdateOptions { IsUpsert = true }, ct);
        return await GetMiduoSsoConfig(ct);
    }

    [HttpPost("miduo-sso/bindings/import")]
    [ProducesResponseType(typeof(ApiResponse<MiduoSsoBindingImportResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> ImportMiduoSsoBindings([FromBody] ImportMiduoSsoBindingsRequest request, CancellationToken ct)
    {
        var appCode = await GetConfiguredMiduoAppCodeAsync(ct);
        if (string.IsNullOrWhiteSpace(appCode))
            return BadRequest(ApiResponse<object>.Fail("MIDUO_SSO_NOT_CONFIGURED", "请先配置米多星球 SSO appCode"));

        var subjectType = NormalizeMiduoSubjectType(request.SubjectType);
        var lines = (request.Text ?? string.Empty)
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Take(500)
            .ToList();
        if (lines.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "导入内容不能为空"));

        var response = new MiduoSsoBindingImportResponse { RequestedCount = lines.Count };
        var seenUsernames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenHashes = new HashSet<string>(StringComparer.Ordinal);

        foreach (var raw in lines)
        {
            var parts = Regex.Split(raw.Trim(), @"[\t,，\s]+").Where(x => !string.IsNullOrWhiteSpace(x)).ToArray();
            if (parts.Length < 2)
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Code = ErrorCodes.INVALID_FORMAT, Message = "每行至少需要：用户名 手机号" });
                continue;
            }

            var username = parts[0].Trim();
            var subjectValue = parts[^1].Trim();
            var displayName = parts.Length >= 3 ? string.Join("", parts.Skip(1).Take(parts.Length - 2)) : null;
            if (!seenUsernames.Add(username))
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "用户名在导入内容中重复" });
                continue;
            }

            var normalized = NormalizeMiduoSubjectValue(subjectType, subjectValue);
            if (string.IsNullOrWhiteSpace(normalized))
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "绑定值为空" });
                continue;
            }

            var hash = HashMiduoSubject(appCode, subjectType, normalized);
            if (!seenHashes.Add(hash))
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username, Code = ErrorCodes.INVALID_FORMAT, Message = "绑定值在导入内容中重复" });
                continue;
            }

            var user = await _db.Users.Find(u => u.Username == username).FirstOrDefaultAsync(ct);
            if (user == null)
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username, Code = "USER_NOT_FOUND", Message = "用户不存在" });
                continue;
            }

            var occupied = await _db.Users
                .Find(u => u.UserId != user.UserId && u.MiduoSsoSubjectType == subjectType && u.MiduoSsoSubjectHash == hash)
                .Limit(1)
                .FirstOrDefaultAsync(ct);
            if (occupied != null)
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username, Code = "SSO_BINDING_EXISTS", Message = $"该绑定值已绑定到用户 {occupied.Username}" });
                continue;
            }

            var update = Builders<User>.Update
                .Set(u => u.MiduoSsoSubjectType, subjectType)
                .Set(u => u.MiduoSsoSubjectHash, hash)
                .Set(u => u.MiduoSsoSubjectMasked, MaskMiduoSubject(subjectType, normalized))
                .Set(u => u.MiduoSsoDisplayNameSnapshot, string.IsNullOrWhiteSpace(displayName) ? user.DisplayName : displayName)
                .Set(u => u.MiduoSsoBoundAt, DateTime.UtcNow);
            // 换绑时同时吊销旧身份。重复导入同一手机号保留已验证的用户 ID。
            if (user.MiduoSsoSubjectType != subjectType || user.MiduoSsoSubjectHash != hash)
                update = update.Unset(u => u.MiduoSsoUserIdHash)
                    .Unset(u => u.EmergencyPasswordIdentity).Unset(u => u.EmergencyPasswordUntil)
                    .Unset(u => u.EmergencyPasswordGeneration);
            var result = await _db.Users.UpdateOneAsync(
                u => u.UserId == user.UserId && u.MiduoSsoSubjectType == user.MiduoSsoSubjectType
                    && u.MiduoSsoSubjectHash == user.MiduoSsoSubjectHash, update, cancellationToken: ct);
            if (result.MatchedCount != 1)
            {
                response.FailedItems.Add(new MiduoSsoBindingImportError { Line = raw, Username = username,
                    Code = "SSO_BINDING_CHANGED", Message = "绑定已变更，请核对后重试" });
                continue;
            }

            response.ImportedItems.Add(new MiduoSsoBindingImportItem
            {
                Username = username,
                DisplayName = string.IsNullOrWhiteSpace(displayName) ? user.DisplayName : displayName,
                SubjectMasked = MaskMiduoSubject(subjectType, normalized)
            });
        }

        response.ImportedCount = response.ImportedItems.Count;
        response.FailedCount = response.FailedItems.Count;
        _logger.LogWarning("Admin imported Miduo SSO bindings: requested={Requested} imported={Imported} failed={Failed}",
            response.RequestedCount, response.ImportedCount, response.FailedCount);
        return Ok(ApiResponse<MiduoSsoBindingImportResponse>.Ok(response));
    }

    /// <summary>
    /// 批量删除用户
    /// </summary>
    [HttpPost("bulk-delete")]
    [ProducesResponseType(typeof(ApiResponse<BulkDeleteUsersResponse>), StatusCodes.Status200OK)]
    public async Task<IActionResult> BulkDeleteUsers([FromBody] BulkDeleteUsersRequest request, CancellationToken ct)
    {
        var adminId = GetAdminId();

        if (request.UserIds == null || request.UserIds.Count == 0)
            return BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "请至少选择一个用户"));

        if (request.UserIds.Count > 200)
            return BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "单次最多删除 200 个用户"));

        // Prevent deleting self
        if (request.UserIds.Contains(adminId))
            return BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "不能删除自己"));

        _logger.LogWarning("Admin {AdminId} is bulk deleting {Count} users: {UserIds}", adminId, request.UserIds.Count, string.Join(",", request.UserIds));

        var filter = Builders<User>.Filter.In(u => u.UserId, request.UserIds);
        var deleteResult = await _db.Users.DeleteManyAsync(filter, ct);

        _logger.LogInformation("Bulk deleted {Count} users", deleteResult.DeletedCount);

        return Ok(ApiResponse<BulkDeleteUsersResponse>.Ok(new BulkDeleteUsersResponse
        {
            RequestedCount = request.UserIds.Count,
            DeletedCount = deleteResult.DeletedCount,
        }));
    }
}

public class UpdateStatusRequest
{
    public UserStatus Status { get; set; }
}

public class UpdateRoleRequest
{
    public UserRole Role { get; set; }
}

public class GenerateInviteCodeRequest
{
    public int Count { get; set; } = 1;
    public int? ExpiresInDays { get; set; }
}

public class UpdatePasswordRequest
{
    public string Password { get; set; } = string.Empty;
}

public class UpdateDisplayNameRequest
{
    public string DisplayName { get; set; } = string.Empty;
}

public class UpdateAvatarRequest
{
    public string? AvatarFileName { get; set; }
}

public class AdminCreateUserRequest
{
    public string Username { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
    /// <summary>PM/DEV/QA/ADMIN</summary>
    public string Role { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
    public string? MiduoSsoSubjectType { get; set; }
    public string? MiduoSsoSubjectValue { get; set; }
}

public class AdminBulkCreateUsersRequest
{
    public List<AdminBulkCreateUserItem> Items { get; set; } = new();
}

public class AdminBulkCreateUserItem
{
    public string Username { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
    /// <summary>PM/DEV/QA/ADMIN</summary>
    public string Role { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
}

public class BulkDeleteUsersRequest
{
    public List<string> UserIds { get; set; } = new();
}

public class BulkDeleteUsersResponse
{
    public int RequestedCount { get; set; }
    public long DeletedCount { get; set; }
}

public sealed class UpdateLoginPageRequest
{
    public required LoginPageSettings Page { get; set; }
    public required bool PasswordLoginDisabled { get; set; }
}

public class MiduoSsoConfigResponse
{
    public string Deployment { get; set; } = "";
    public LoginPageSettings? LoginPage { get; set; }
    public List<string> AvailableMethods { get; set; } = new();
    public bool Enabled { get; set; }
    public string BaseUrl { get; set; } = string.Empty;
    public string AppCode { get; set; } = string.Empty;
    public bool HasAppSecret { get; set; }
    public string RedirectUri { get; set; } = string.Empty;
    public string Label { get; set; } = string.Empty;
    public string SubjectType { get; set; } = "mobile";
    public bool PasswordLoginDisabled { get; set; }
    public bool PasswordLoginBreakGlassEnabled { get; set; }
}

public class UpdateMiduoSsoConfigRequest
{
    public bool Enabled { get; set; }
    public string? BaseUrl { get; set; }
    public string? AppCode { get; set; }
    public string? AppSecret { get; set; }
    public string? RedirectUri { get; set; }
    public string? Label { get; set; }
    public string? SubjectType { get; set; }
    public bool? PasswordLoginDisabled { get; set; }
}

public class ImportMiduoSsoBindingsRequest
{
    public string? SubjectType { get; set; }
    public string Text { get; set; } = string.Empty;
}

public class MiduoSsoBindingImportResponse
{
    public int RequestedCount { get; set; }
    public int ImportedCount { get; set; }
    public int FailedCount { get; set; }
    public List<MiduoSsoBindingImportItem> ImportedItems { get; set; } = new();
    public List<MiduoSsoBindingImportError> FailedItems { get; set; } = new();
}

public class MiduoSsoBindingImportItem
{
    public string Username { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string SubjectMasked { get; set; } = string.Empty;
}

public class MiduoSsoBindingImportError
{
    public string Line { get; set; } = string.Empty;
    public string? Username { get; set; }
    public string Code { get; set; } = string.Empty;
    public string Message { get; set; } = string.Empty;
}
