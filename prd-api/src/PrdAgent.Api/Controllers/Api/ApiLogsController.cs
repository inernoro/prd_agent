using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Attributes;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using System.Text.RegularExpressions;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 管理后台 - 系统 API 请求日志（用户发起的请求）
/// </summary>
[ApiController]
[Route("api/logs/api")]
[Authorize]
[AdminController("logs", AdminPermissionCatalog.LogsRead)]
public class ApiLogsController : ControllerBase
{
    private readonly MongoDbContext _db;

    private readonly PrdAgent.Infrastructure.Services.LogArchiveService _archives;
    private readonly IConfiguration _config;
    private readonly ILogger<ApiLogsController>? _logger;
    private readonly IDataProtectionProvider? _protection;
    private readonly ICacheManager? _cache;

    public ApiLogsController(MongoDbContext db, PrdAgent.Infrastructure.Services.LogArchiveService archives, IConfiguration config,
        ILogger<ApiLogsController>? logger = null, IDataProtectionProvider? protection = null, ICacheManager? cache = null)
    {
        _db = db;
        _archives = archives;
        _config = config;
        _logger = logger;
        _protection = protection;
        _cache = cache;
    }

    private sealed class MetaUser
    {
        public string UserId { get; init; } = string.Empty;
        public string? Username { get; init; }
    }

    /// <summary>
    /// 应用名称 → 中文显示名映射（AppNames 常量 + 客户端上报的 appName）
    /// </summary>
    private static readonly Dictionary<string, string> AppDisplayNames = new(StringComparer.OrdinalIgnoreCase)
    {
        [AppNames.PrdAgent] = AppNames.PrdAgentDisplay,
        [AppNames.VisualAgent] = AppNames.VisualAgentDisplay,
        [AppNames.LiteraryAgent] = AppNames.LiteraryAgentDisplay,
        [AppNames.ModelLab] = AppNames.ModelLabDisplay,
        [AppNames.OpenPlatform] = AppNames.OpenPlatformDisplay,
        [AppNames.Desktop] = AppNames.DesktopDisplay,
        [AppNames.System] = AppNames.SystemDisplay,
        [AppNames.Watermark] = AppNames.WatermarkDisplay,
        [AppNames.Llm] = AppNames.LlmDisplay,
        [AppNames.ReportAgent] = AppNames.ReportAgentDisplay,
        // 客户端上报的 appName（来自 X-App-Name header / JWT claim）
        ["ai-toolbox"] = "AI 百宝箱",
        ["arena-agent"] = "AI 竞技场",
        ["defect-agent"] = "缺陷管理",
        ["lab-agent"] = "模型实验室",
        ["video-agent"] = "视频生成",
        ["open-platform-agent"] = "开放平台",
        ["workflow-agent"] = "工作流引擎",
        ["shortcuts-agent"] = "快捷指令",
    };

    private static string Truncate(string? s, int maxChars)
    {
        var raw = (s ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(raw)) return string.Empty;
        if (raw.Length <= maxChars) return raw;
        var end = char.IsHighSurrogate(raw[maxChars - 1]) ? maxChars - 1 : maxChars;
        return raw[..end] + "…";
    }

    private async Task<IActionResult> WithQueryBudget(Func<CancellationToken, Task<IActionResult>> query)
    {
        var aborted = HttpContext?.RequestAborted ?? CancellationToken.None;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(aborted);
        deadline.CancelAfter(ApiLogQueries.RequestLimit);
        try { return await query(deadline.Token); }
        catch (ApiLogQueries.HistoryExpiredException)
        {
            return Conflict(ApiResponse<object>.Fail("LOG_HISTORY_EXPIRED", "日志查询已失效，请重新查询并从第一页查看。"));
        }
        catch (MongoExecutionTimeoutException) { return QueryTimedOut(); }
        catch (OperationCanceledException) when (!aborted.IsCancellationRequested) { return QueryTimedOut(); }
    }

    private IActionResult QueryTimedOut() => StatusCode(503,
        ApiResponse<object>.Fail("QUERY_TIMEOUT", "日志查询超时，请缩小日期范围或增加筛选条件后重试。"));

    [HttpGet("meta")]
    public Task<IActionResult> Meta([FromQuery] bool filtersOnly = false) => WithQueryBudget(async ct =>
    {
        var meta = await ApiLogQueries.MetadataAsync(_db.ApiRequestLogs, ct, filtersOnly);
        string[] Values(string field) => !meta.TryGetValue(field, out var values) ? [] : values.AsBsonArray
            .Where(x => x.IsString && !string.IsNullOrWhiteSpace(x.AsString)).Select(x => x.AsString.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.OrdinalIgnoreCase).ToArray();

        var clientTypes = Values("ClientType");
        var methods = new[] { "GET", "POST", "PUT", "PATCH", "DELETE" };
        var rawUserIds = Values("UserId");

        List<MetaUser> users = rawUserIds.Length == 0 ? [] : await _db.Users.Find(u => rawUserIds.Contains(u.UserId))
            .Project(u => new MetaUser { UserId = u.UserId, Username = u.Username })
            .ToListAsync(ct);

        var knownUserIds = new HashSet<string>(users.Select(x => x.UserId), StringComparer.OrdinalIgnoreCase);
        foreach (var uid in rawUserIds)
        {
            if (!knownUserIds.Contains(uid))
            {
                users.Add(new MetaUser { UserId = uid });
            }
        }
        users = users
            .OrderBy(x => x.Username ?? string.Empty, StringComparer.OrdinalIgnoreCase)
            .ThenBy(x => x.UserId, StringComparer.OrdinalIgnoreCase)
            .ToList();

        // 获取 appNames 并映射中文显示名
        var rawAppNames = Values("AppName");
        var appNames = rawAppNames.Select(name => new
        {
            value = name,
            displayName = AppDisplayNames.TryGetValue(name, out var display) ? display : name
        }).OrderBy(x => x.displayName, StringComparer.OrdinalIgnoreCase).ToArray();

        var directions = Values("Direction");
        var statuses = Values("Status");

        return Ok(ApiResponse<object>.Ok(new { clientTypes, methods, users, appNames, directions, statuses }));
    });

    /// <summary>
    /// 噪声路径列表（excludeNoise=true 时排除）
    /// </summary>
    private static readonly string[] NoisePaths = new[]
    {
        "/api/v1/auth/refresh",
        "/api/logs/llm",
        "/api/logs/llm/meta",
        "/api/logs/api",
        "/api/logs/api/meta",
        "/api/logs/archives",
        "/api/logs/archives/policy",
    };

    [HttpGet]
    public Task<IActionResult> List(
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 30,
        [FromQuery] DateTime? from = null,
        [FromQuery] DateTime? to = null,
        [FromQuery] string? userId = null,
        [FromQuery] string? method = null,
        [FromQuery] string? path = null,
        [FromQuery] int? statusCode = null,
        [FromQuery] string? requestId = null,
        [FromQuery] string? clientType = null,
        [FromQuery] string? clientId = null,
        [FromQuery] string? groupId = null,
        [FromQuery] string? sessionId = null,
        [FromQuery] string? appName = null,
        [FromQuery] string? direction = null,
        [FromQuery] string? status = null,
        [FromQuery] bool excludeNoise = false,
        [FromQuery] bool excludeRunning = false,
        [FromQuery] string? phase = null,
        [FromQuery] string? previewKey = null,
        [FromQuery] string? historyKey = null) => WithQueryBudget(async ct =>
    {
        page = Math.Max(1, page);
        pageSize = Math.Clamp(pageSize, 10, 200);

        // 系统日志只看进行中时，下方历史区显式请求空页。
        if (status == "__none__")
            return Ok(ApiResponse<object>.Ok(new { items = Array.Empty<object>(), total = 0L, page, pageSize }));

        var filter = Builders<ApiRequestLog>.Filter.Empty;
        if (!string.IsNullOrWhiteSpace(userId)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.UserId, userId);
        if (!string.IsNullOrWhiteSpace(method)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.Method, method.ToUpperInvariant());
        if (!string.IsNullOrWhiteSpace(path)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.Path, path);
        if (statusCode.HasValue) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.StatusCode, statusCode.Value);
        if (!string.IsNullOrWhiteSpace(requestId)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.RequestId, requestId);
        if (!string.IsNullOrWhiteSpace(clientType)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.ClientType, clientType);
        if (!string.IsNullOrWhiteSpace(clientId)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.ClientId, clientId);
        if (!string.IsNullOrWhiteSpace(groupId)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.GroupId, groupId);
        if (!string.IsNullOrWhiteSpace(appName)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.AppName, appName);
        if (!string.IsNullOrWhiteSpace(sessionId)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.SessionId, sessionId);
        if (!string.IsNullOrWhiteSpace(direction)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.Direction, direction);
        if (!string.IsNullOrWhiteSpace(status)) filter &= Builders<ApiRequestLog>.Filter.Eq(x => x.Status, status);
        if (excludeNoise) filter &= Builders<ApiRequestLog>.Filter.Nin(x => x.Path, NoisePaths);
        if (excludeRunning) filter &= Builders<ApiRequestLog>.Filter.Ne(x => x.Status, "running");

        // 仅按日期、状态、请求方式等过滤仍可能命中大部分历史。
        var targeted = new[] { requestId, sessionId, groupId, clientId, userId, path, appName }
            .Any(value => !string.IsNullOrWhiteSpace(value));
        var range = new ApiLogQueries.TimeRange(from, to);
        var logs = _db.ApiRequestLogs;
        ApiLogQueries.HistoryPage? history = null;
        if (historyKey != null)
        {
            if (status == "running" || phase != null || !Guid.TryParseExact(historyKey, "N", out _))
                throw new ApiLogQueries.HistoryExpiredException();
            history = await ApiLogQueries.ContinueAsync(logs, filter, range, targeted, page, pageSize,
                this.GetRequiredUserId(), historyKey, ct);
        }
        else if (page == 1 && status != "running")
        {
            var resume = _protection == null ? null : new ApiLogQueries.ResumeCache(_protection, HttpContext,
                cache: _cache, project: _config["CDS_PROJECT_ID"]);
            if (phase == "page")
                history = await ApiLogQueries.FirstPageAsync(logs, filter, range, targeted, pageSize, this.GetRequiredUserId(), ct,
                    previousKey: previewKey, excludeRunning: excludeRunning, resume: resume);
            else if (phase == "total")
                history = await ApiLogQueries.TotalAsync(logs, filter, range, targeted, pageSize, previewKey,
                    this.GetRequiredUserId(), ct, resume);
        }
        (List<ApiRequestLog> rawItems, long? total) = history != null
            ? (history.Items, history.Total)
            : await ApiLogQueries.PageAsync(logs, filter, status == "running", page, pageSize, ct, targeted, range);

        IActionResult Result(object items) => history == null
            ? Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize }))
            : Ok(ApiResponse<object>.Ok(new
            {
                items, total, page, pageSize, hasMore = total.HasValue ? total > (long)page * pageSize : history.PreviewHasMore,
                history.PreviewKey, history.ReplacePage, history.HistoryKey
            }));

        // 批量解析用户名（避免 N+1 查询）
        if (rawItems.Count == 0)
            return Result(Array.Empty<object>());
        var listUserIds = rawItems.Select(x => x.UserId).Where(x => !string.IsNullOrWhiteSpace(x)).Distinct().ToArray();
        var listUsers = await _db.Users.Find(u => listUserIds.Contains(u.UserId))
            .Project(u => new { u.UserId, u.Username })
            .ToListAsync(ct);
        var userNameMap = listUsers.ToDictionary(u => u.UserId, u => u.Username, StringComparer.OrdinalIgnoreCase);

        var items = rawItems.Select(x => new
        {
            x.Id,
            x.RequestId,
            x.StartedAt,
            x.EndedAt,
            x.DurationMs,
            x.UserId,
            username = userNameMap.TryGetValue(x.UserId, out var uname) ? uname : null,
            x.GroupId,
            x.SessionId,
            x.Method,
            x.Path,
            x.Query,
            x.AbsoluteUrl,
            x.StatusCode,
            x.RequestContentType,
            x.ResponseContentType,
            x.ApiSummary,
            x.ErrorCode,
            x.ClientType,
            x.ClientId,
            x.AppId,
            x.AppName,
            x.ClientIp,
            userAgentPreview = Truncate(Regex.Replace(x.UserAgent ?? string.Empty, @"\s+", " ").Trim(), 180),
            x.IsEventStream,
            requestBodyPreview = Truncate(x.RequestBody, 800),
            curlPreview = Truncate(ApiLogReplay.Curl(x), 800),
            x.RequestBodyTruncated,
            x.Direction,
            x.Status
            // 注意：responseBody 只在 Detail 接口返回，避免列表循环增长
        }).ToList();

        return Result(items);
    });

    private async Task<(ApiRequestLog? Log, IActionResult? Error)> ReadLogAsync(string id)
    {
        try
        {
            var raw = await _archives.HydrateAsync(PrdAgent.Api.Services.InstanceIdentity.Get(_config), "api", id, HttpContext.RequestAborted);
            return (raw == null ? null : MongoDB.Bson.Serialization.BsonSerializer.Deserialize<ApiRequestLog>(raw), null);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger?.LogWarning("Log detail read failed; type {Type}", ex.GetType().Name);
            return (null, StatusCode(503, ApiResponse<object>.Fail("LOG_ARCHIVE_UNAVAILABLE",
                "日志原文暂时无法回读，请稍后重试或联系管理员检查冷库；已保存的日志仍保留。")));
        }
    }

    [HttpGet("{id}")]
    public async Task<IActionResult> Detail(string id)
    {
        var (log, error) = await ReadLogAsync(id);
        if (error != null) return error;
        if (log == null) return NotFound(ApiResponse<object>.Fail("NOT_FOUND", "日志不存在"));

        // 解析用户名
        string? username = null;
        if (!string.IsNullOrWhiteSpace(log.UserId))
        {
            var user = await _db.Users.Find(u => u.UserId == log.UserId)
                .Project(u => new { u.Username })
                .FirstOrDefaultAsync();
            username = user?.Username;
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            log.Id,
            log.RequestId,
            log.EmergencyLoginRequestId,
            log.StartedAt,
            log.EndedAt,
            log.DurationMs,
            log.Method,
            log.Path,
            log.Query,
            log.AbsoluteUrl,
            log.Protocol,
            log.RequestContentType,
            log.ResponseContentType,
            log.StatusCode,
            log.ApiSummary,
            log.ErrorCode,
            log.UserId,
            username,
            log.GroupId,
            log.SessionId,
            log.ClientIp,
            log.UserAgent,
            log.ClientType,
            log.ClientId,
            log.AppId,
            log.AppName,
            log.RequestBody,
            log.RequestBodyTruncated,
            curl = ApiLogReplay.Curl(log),
            log.IsEventStream,
            log.Direction,
            log.Status,
            log.ResponseBody,
            log.ResponseBodyTruncated,
            log.ResponseBodyBytes,
            log.TargetHost
        }));
    }
}
