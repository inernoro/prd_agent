using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using PrdAgent.Api.Mcp;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Authentication;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.DefectAgent;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 管理后台 - 缺陷管理 Agent
/// </summary>
[ApiController]
[Route("api/defect-agent")]
[Authorize]
[AdminController("defect-agent", AdminPermissionCatalog.DefectAgentUse)]
public class DefectAgentController : ControllerBase
{
    public const string AgentFixScope = "defect-agent:use";
    public const string AgentShareScope = "defect-agent:share";

    internal const int AutomationMaxDiffLines = 200;
    internal const int AutomationMaxMinutesPerDefect = 10;

    private const string AppKey = "defect-agent";
    private const string DefectResolveSkillName = "map-agent";
    private const string DefectResolveSkillMinVersion = "2.0.0";
    private const string CommitInfoStructuredKey = "提交信息";
    private const string SuggestedAutomationKeyName = "缺陷处理 Agent 授权";
    private const string DefectAcceptanceStoreName = "缺陷修复验收报告";
    private readonly MongoDbContext _db;
    private readonly ILlmGateway _gateway;
    private readonly ILogger<DefectAgentController> _logger;
    private readonly IAssetStorage _assetStorage;
    private readonly ICacheManager _cache;
    private readonly DefectWebhookService _webhookService;
    private readonly IOpenPlatformService _openPlatformService;
    private readonly ILLMRequestContextAccessor _llmRequestContext;
    private readonly IAgentApiKeyService _agentApiKeyService;
    private readonly IConfiguration _config;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly PrdAgent.Api.Services.DefectAgent.DefectPolishService _polishService;
    private readonly AdminPushDispatchSignal _adminPushDispatchSignal;
    private readonly HistoricalAssetUrlResolver _historicalAssets;
    private static readonly TimeSpan ClientBindingTtl = TimeSpan.FromDays(3);

    public DefectAgentController(
        MongoDbContext db,
        ILlmGateway gateway,
        ILogger<DefectAgentController> logger,
        IAssetStorage assetStorage,
        ICacheManager cache,
        DefectWebhookService webhookService,
        IOpenPlatformService openPlatformService,
        ILLMRequestContextAccessor llmRequestContext,
        IAgentApiKeyService agentApiKeyService,
        IConfiguration config,
        IHttpClientFactory httpClientFactory,
        PrdAgent.Api.Services.DefectAgent.DefectPolishService polishService,
        AdminPushDispatchSignal adminPushDispatchSignal,
        HistoricalAssetUrlResolver historicalAssets)
    {
        _db = db;
        _gateway = gateway;
        _logger = logger;
        _assetStorage = assetStorage;
        _cache = cache;
        _webhookService = webhookService;
        _openPlatformService = openPlatformService;
        _llmRequestContext = llmRequestContext;
        _agentApiKeyService = agentApiKeyService;
        _config = config;
        _httpClientFactory = httpClientFactory;
        _polishService = polishService;
        _adminPushDispatchSignal = adminPushDispatchSignal;
        _historicalAssets = historicalAssets;
    }

    private string GetUserId()
    {
        var userId = this.GetUserIdOrNull() ?? User.FindFirst("boundUserId")?.Value;
        if (string.IsNullOrWhiteSpace(userId))
        {
            throw new UnauthorizedAccessException("未登录或 API Key 未绑定用户");
        }
        return userId;
    }

    private string? GetUsername()
        => User.FindFirst("name")?.Value
           ?? User.FindFirst(ClaimTypes.Name)?.Value;

    /// <summary>
    /// 解析真实的外部 BaseUrl：X-Forwarded-Host/Proto > Origin > Request.Host
    /// Docker/反向代理场景下避免返回容器内部地址
    /// </summary>
    private string ResolveBaseUrl()
    {
        var forwardedHost = Request.Headers["X-Forwarded-Host"].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(forwardedHost))
        {
            var scheme = Request.Headers["X-Forwarded-Proto"].FirstOrDefault() ?? "https";
            return $"{scheme}://{forwardedHost.Split(',')[0].Trim()}";
        }

        var origin = Request.Headers.Origin.FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(origin))
            return origin.TrimEnd('/');

        return $"{Request.Scheme}://{Request.Host}";
    }

    private bool HasManagePermission()
    {
        if (Middleware.AdminPermissionMiddleware.HasDefectManagementGrant(HttpContext)) return true;
        if (string.Equals(User.FindFirst(AiAccessKeyAuthenticationHandler.ClaimTypeIsAiSuperAccess)?.Value, "1", StringComparison.Ordinal))
            return true;

        var permissions = User.FindAll("permissions").Select(c => c.Value).ToList();
        return permissions.Contains(AdminPermissionCatalog.DefectAgentManage)
               || permissions.Contains(AdminPermissionCatalog.Super);
    }

    private bool IsAiAccessRequest()
        => string.Equals(User.FindFirst(AiAccessKeyAuthenticationHandler.ClaimTypeIsAiSuperAccess)?.Value, "1", StringComparison.Ordinal);

    // 仅用于署名。普通接入凭证始终受本人对象权限限制，绝不能继承 AI 超级权限。
    private string? ConnectedClientName => User.HasClaim("authType", "agent-apikey")
        ? User.FindFirst("appName")?.Value : null;

    internal static string? ResolveAutomationAgentIdentifier(string? agentApiKeyId, string? appId)
    {
        if (!string.IsNullOrWhiteSpace(agentApiKeyId))
            return agentApiKeyId.Trim();
        if (!string.IsNullOrWhiteSpace(appId))
            return appId.Trim();
        return null;
    }

    private async Task<DefectReport?> FindDefectByIdOrNoAsync(string idOrNo, CancellationToken ct)
    {
        var key = idOrNo.Trim();
        return await _db.DefectReports
            .Find(x => x.Id == key || x.DefectNo == key)
            .FirstOrDefaultAsync(ct);
    }

    private static string? GetUnreadRoleForUser(DefectReport defect, string userId)
    {
        if (defect.ReporterId == userId) return DefectUnreadBy.Reporter;
        if (!string.IsNullOrEmpty(defect.AssigneeId) && defect.AssigneeId == userId) return DefectUnreadBy.Assignee;
        return null;
    }

    private static string? GetOppositeUnreadRole(DefectReport defect, string userId)
    {
        if (defect.ReporterId == userId)
            return string.IsNullOrEmpty(defect.AssigneeId) ? null : DefectUnreadBy.Assignee;
        if (!string.IsNullOrEmpty(defect.AssigneeId) && defect.AssigneeId == userId)
            return DefectUnreadBy.Reporter;
        return null;
    }

    private static List<NotificationAttachment>? BuildNotificationAttachments(DefectReport defect)
    {
        if (defect.Attachments.Count == 0) return null;

        var attachments = defect.Attachments
            .Where(x => !string.IsNullOrWhiteSpace(x.Url))
            .Select(x => new NotificationAttachment
            {
                Name = x.FileName,
                Url = x.ThumbnailUrl ?? x.Url,
                SizeBytes = x.FileSize,
                MimeType = x.MimeType,
            })
            .ToList();

        return attachments.Count == 0 ? null : attachments;
    }

    private string? GetSessionKey()
        => User.FindFirst("sessionKey")?.Value;

    private string? GetClientType()
        => User.FindFirst("clientType")?.Value;

    private async Task<string?> ResolveBoundClientIdAsync(CancellationToken ct)
    {
        var userId = GetUserId();
        var clientType = GetClientType() ?? "unknown";
        var sessionKey = GetSessionKey();
        var headerClientId = (Request.Headers["X-Client-Id"].ToString() ?? "").Trim();
        var clientId = string.IsNullOrWhiteSpace(headerClientId) ? sessionKey : headerClientId;
        if (string.IsNullOrWhiteSpace(clientId)) return null;

        if (!string.IsNullOrWhiteSpace(userId) &&
            !string.IsNullOrWhiteSpace(clientType) &&
            !string.IsNullOrWhiteSpace(sessionKey))
        {
            var key = CacheKeys.ForAuthClientBinding(userId, clientType, sessionKey);
            try
            {
                var bound = await _cache.GetAsync<string>(key);
                if (!string.IsNullOrWhiteSpace(bound))
                {
                    return string.Equals(bound, clientId, StringComparison.Ordinal) ? clientId : null;
                }

                await _cache.SetAsync(key, clientId, ClientBindingTtl);
            }
            catch
            {
                // 绑定缓存不可用时，退化为仅使用 clientId
            }
        }

        return clientId;
    }

    #region 模板管理

    /// <summary>
    /// 获取模板列表（个人模板 + 收到的分享 + 内置默认模板兜底）
    /// </summary>
    [HttpGet("templates")]
    public async Task<IActionResult> ListTemplates(CancellationToken ct)
    {
        var userId = GetUserId();

        // 获取自己创建的模板 + 分享给自己的模板
        var items = await _db.DefectTemplates
            .Find(x => x.CreatedBy == userId || (x.SharedWith != null && x.SharedWith.Contains(userId)))
            .SortByDescending(x => x.IsDefault)
            .ThenByDescending(x => x.CreatedAt)
            .ToListAsync(ct);

        // 如果用户没有任何模板，补充内置默认模板，避免"无模板"的空白体验
        if (items.Count == 0)
        {
            items.Add(CreateBuiltInTemplate());
        }

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 获取默认模板
    /// </summary>
    [HttpGet("templates/default")]
    public async Task<IActionResult> GetDefaultTemplate(CancellationToken ct)
    {
        var template = await _db.DefectTemplates
            .Find(x => x.IsDefault)
            .FirstOrDefaultAsync(ct);

        if (template == null)
        {
            // 返回系统内置默认模板
            template = CreateBuiltInTemplate();
        }

        return Ok(ApiResponse<object>.Ok(new { template }));
    }

    /// <summary>
    /// 创建模板（个人模板）
    /// </summary>
    [HttpPost("templates")]
    public async Task<IActionResult> CreateTemplate([FromBody] CreateTemplateRequest request, CancellationToken ct)
    {
        var userId = GetUserId();

        if (string.IsNullOrWhiteSpace(request.Name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "模板名称不能为空"));

        // 如果设为默认，取消其他默认模板
        if (request.IsDefault)
        {
            await _db.DefectTemplates.UpdateManyAsync(
                x => x.IsDefault,
                Builders<DefectTemplate>.Update.Set(x => x.IsDefault, false),
                cancellationToken: ct);
        }

        var template = new DefectTemplate
        {
            Id = Guid.NewGuid().ToString("N"),
            Name = request.Name.Trim(),
            Description = request.Description?.Trim(),
            ExampleContent = request.ExampleContent?.Trim(),
            RequiredFields = request.RequiredFields ?? CreateDefaultFields(),
            AiSystemPrompt = request.AiSystemPrompt?.Trim(),
            IsDefault = request.IsDefault,
            CreatedBy = userId,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        await _db.DefectTemplates.InsertOneAsync(template, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Template created: {TemplateId} by {UserId}", AppKey, template.Id, userId);

        return Ok(ApiResponse<object>.Ok(new { template }));
    }

    /// <summary>
    /// 更新模板（只能更新自己的模板）
    /// </summary>
    [HttpPut("templates/{id}")]
    public async Task<IActionResult> UpdateTemplate(string id, [FromBody] UpdateTemplateRequest request, CancellationToken ct)
    {
        var userId = GetUserId();

        var template = await _db.DefectTemplates.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (template == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "模板不存在"));

        if (template.CreatedBy != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只能修改自己创建的模板"));

        if (!string.IsNullOrWhiteSpace(request.Name))
            template.Name = request.Name.Trim();
        if (request.Description != null)
            template.Description = request.Description.Trim();
        if (request.ExampleContent != null)
            template.ExampleContent = request.ExampleContent.Trim();
        if (request.RequiredFields != null)
            template.RequiredFields = request.RequiredFields;
        if (request.AiSystemPrompt != null)
            template.AiSystemPrompt = request.AiSystemPrompt.Trim();
        if (request.IsDefault.HasValue)
        {
            if (request.IsDefault.Value)
            {
                // 取消其他默认模板
                await _db.DefectTemplates.UpdateManyAsync(
                    x => x.IsDefault && x.Id != id,
                    Builders<DefectTemplate>.Update.Set(x => x.IsDefault, false),
                    cancellationToken: ct);
            }
            template.IsDefault = request.IsDefault.Value;
        }

        template.UpdatedAt = DateTime.UtcNow;

        await _db.DefectTemplates.ReplaceOneAsync(x => x.Id == id, template, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { template }));
    }

    /// <summary>
    /// 删除模板（只能删除自己的模板）
    /// </summary>
    [HttpDelete("templates/{id}")]
    public async Task<IActionResult> DeleteTemplate(string id, CancellationToken ct)
    {
        var userId = GetUserId();

        var template = await _db.DefectTemplates.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (template == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "模板不存在"));

        if (template.CreatedBy != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只能删除自己创建的模板"));

        await _db.DefectTemplates.DeleteOneAsync(x => x.Id == id, ct);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    #endregion

    #region 缺陷管理

    /// <summary>
    /// 获取缺陷列表
    ///
    /// 历史契约漂移修复（2026-04-18）：前端/桌面端契约使用 filter+limit+offset，旧后端却只认 mine+page+pageSize。
    /// 参数错位导致前端 `filter=assigned|submitted` 与 `limit=100` 全部被静默丢弃，用户无论如何最多只能看到默认 pageSize=20 条。
    /// 本次新增对 filter / limit / offset 的直接支持，保留 mine / page / pageSize 兼容旧调用方。
    /// </summary>
    [HttpGet("defects")]
    public async Task<IActionResult> ListDefects(
        [FromQuery] string? status,
        [FromQuery] string? severity,
        [FromQuery] string? assigneeId,
        [FromQuery] string? folderId,
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] bool? mine,
        [FromQuery] string? filter,
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 20,
        [FromQuery] int? limit = null,
        [FromQuery] int? offset = null,
        CancellationToken ct = default)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>();

        // 默认排除已删除的缺陷
        filters.Add(filterBuilder.Eq(x => x.IsDeleted, false));

        // filter 字符串语义（与前端契约一致）：
        // - submitted：仅我提交的
        // - assigned：仅派给我的（排除已驳回）
        // - all：我提交的 ∪ 派给我的（排除已驳回）
        // - completed / rejected：保留字段，仅在 status 未显式指定时兜底
        var normalizedFilter = (filter ?? string.Empty).Trim().ToLowerInvariant();
        var scopeByFilter = normalizedFilter switch
        {
            "submitted" => "submitted",
            "assigned" => "assigned",
            "all" => "all",
            _ => string.Empty
        };

        // 非管理员强制"我相关"范围；管理员则按 mine / filter 控制
        var forceMineScope = !isAdmin || mine == true || scopeByFilter is "submitted" or "assigned" or "all";
        if (forceMineScope)
        {
            var scope = scopeByFilter;
            // 兼容 mine=true 与非管理员默认行为：未显式指定则回退到 "all"
            if (string.IsNullOrEmpty(scope)) scope = "all";

            switch (scope)
            {
                case "submitted":
                    filters.Add(filterBuilder.Eq(x => x.ReporterId, userId));
                    break;
                case "assigned":
                    filters.Add(filterBuilder.And(
                        filterBuilder.Eq(x => x.AssigneeId, userId),
                        filterBuilder.Ne(x => x.Status, DefectStatus.Rejected)
                    ));
                    break;
                default:
                    filters.Add(filterBuilder.Or(
                        filterBuilder.Eq(x => x.ReporterId, userId),
                        filterBuilder.And(
                            filterBuilder.Eq(x => x.AssigneeId, userId),
                            filterBuilder.Ne(x => x.Status, DefectStatus.Rejected)
                        )
                    ));
                    break;
            }
        }

        // completed / rejected 作为 status 的语义简写（仅在 status 未显式指定时生效）
        if (string.IsNullOrWhiteSpace(status))
        {
            if (normalizedFilter == "completed")
                filters.Add(filterBuilder.Eq(x => x.Status, DefectStatus.Closed));
            else if (normalizedFilter == "rejected")
                filters.Add(filterBuilder.Eq(x => x.Status, DefectStatus.Rejected));
        }

        if (!string.IsNullOrWhiteSpace(status))
            filters.Add(filterBuilder.Eq(x => x.Status, status));

        if (!string.IsNullOrWhiteSpace(severity))
            filters.Add(filterBuilder.Eq(x => x.Severity, severity));

        if (!string.IsNullOrWhiteSpace(assigneeId))
            filters.Add(filterBuilder.Eq(x => x.AssigneeId, assigneeId));

        // 文件夹筛选：folderId=root 表示只看根目录（未分类），其他值表示特定文件夹
        if (!string.IsNullOrWhiteSpace(folderId))
        {
            if (folderId == "root")
                filters.Add(filterBuilder.Eq(x => x.FolderId, (string?)null));
            else
                filters.Add(filterBuilder.Eq(x => x.FolderId, folderId));
        }

        if (!string.IsNullOrWhiteSpace(projectId))
            filters.Add(filterBuilder.Eq(x => x.ProjectId, projectId));

        if (!string.IsNullOrWhiteSpace(teamId))
            filters.Add(filterBuilder.Eq(x => x.TeamId, teamId));

        var filterExpr = filters.Count > 0
            ? filterBuilder.And(filters)
            : FilterDefinition<DefectReport>.Empty;

        // 分页参数归一：limit/offset 优先于 page/pageSize。上限 500 防止单次拉取过大。
        const int MaxPageSize = 500;
        var effectivePageSize = Math.Clamp(limit ?? pageSize, 1, MaxPageSize);
        var effectiveSkip = offset.HasValue
            ? Math.Max(0, offset.Value)
            : Math.Max(0, (page - 1) * effectivePageSize);
        var effectivePage = offset.HasValue
            ? (effectivePageSize > 0 ? (effectiveSkip / effectivePageSize) + 1 : 1)
            : Math.Max(1, page);

        var total = await _db.DefectReports.CountDocumentsAsync(filterExpr, cancellationToken: ct);
        var items = await _db.DefectReports
            .Find(filterExpr)
            .SortByDescending(x => x.CreatedAt)
            .Skip(effectiveSkip)
            .Limit(effectivePageSize)
            .ToListAsync(ct);

        await _historicalAssets.ResolveAttachmentsForReadAsync(items, ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            items,
            total,
            page = effectivePage,
            pageSize = effectivePageSize,
            // 兼容前端契约字段
            limit = effectivePageSize,
            offset = effectiveSkip,
        }));
    }

    /// <summary>
    /// 获取缺陷详情
    /// </summary>
    [HttpGet("defects/{id}")]
    public async Task<IActionResult> GetDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 权限检查：只能查看自己提交的、分配给自己的，或管理员可查看全部
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限查看此缺陷"));

        // 每用户「最近打开」台账（首页继续上次）
        await RecentOpenTracker.TouchAsync(_db, userId, "defect-agent", defect.Id);

        // 获取对话消息
        var messages = await _db.DefectMessages
            .Find(x => x.DefectId == id)
            .SortBy(x => x.Seq)
            .ToListAsync(ct);

        await _historicalAssets.ResolveAttachmentsForReadAsync(new[] { defect }, ct);
        return Ok(ApiResponse<object>.Ok(new { defect, messages }));
    }

    /// <summary>
    /// 创建缺陷（草稿）
    /// </summary>
    [HttpPost("defects")]
    public async Task<IActionResult> CreateDefect([FromBody] CreateDefectRequest request, CancellationToken ct)
    {
        var userId = GetUserId();

        var requestId = DefectSubmissionPersistence.RequestId("create", userId, request.ClientRequestId);
        var fingerprint = DefectSubmissionPersistence.PayloadFingerprint(new
        {
            request.TemplateId, request.Title, request.Content, request.AssigneeUserId,
            request.Severity, request.Priority, request.ProjectId, request.TeamId
        });
        if (requestId != null)
        {
            var recovered = await _db.DefectReports.Find(x => x.Id == requestId).FirstOrDefaultAsync(ct);
            if (recovered != null)
                return recovered.CreationFingerprint == fingerprint
                    ? Ok(ApiResponse<object>.Ok(new { defect = recovered }))
                    : Conflict(ApiResponse<object>.Fail("IDEMPOTENCY_CONFLICT", "本次创建请求已用于另一份内容，请恢复原草稿后保存修改"));
        }
        if (request.Severity != null && !DefectSeverity.All.Contains(request.Severity)
            || request.Priority != null && !DefectPriority.All.Contains(request.Priority))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "严重程度或优先级无效"));

        // 查询报告人信息
        var reporter = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var reporterAvatarFileName = reporter?.AvatarFileName;
        var reporterName = reporter?.DisplayName ?? reporter?.Username ?? GetUsername() ?? "未知用户";

        // 生成缺陷编号
        var defectNo = await GenerateDefectNo(ct);

        var content = request.Content?.Trim() ?? string.Empty;
        var title = DefectTitleNormalizer.NormalizeTitle(request.Title, content);

        // 查询指派用户信息
        string? assigneeId = null;
        string? assigneeAvatarFileName = null;
        string? assigneeName = null;
        if (!string.IsNullOrEmpty(request.AssigneeUserId))
        {
            var assignee = await _db.Users.Find(x => x.UserId == request.AssigneeUserId).FirstOrDefaultAsync(ct);
            if (assignee != null)
            {
                assigneeId = assignee.UserId;
                assigneeAvatarFileName = assignee.AvatarFileName;
                assigneeName = assignee.DisplayName ?? assignee.Username;
            }
        }

        // 解析项目信息
        string? projectIdVal = null;
        string? projectNameVal = null;
        if (!string.IsNullOrEmpty(request.ProjectId))
        {
            var project = await _db.DefectProjects.Find(x => x.Id == request.ProjectId).FirstOrDefaultAsync(ct);
            if (project != null)
            {
                projectIdVal = project.Id;
                projectNameVal = project.Name;
            }
        }

        // 解析团队信息
        string? teamIdVal = null;
        string? teamNameVal = null;
        if (!string.IsNullOrEmpty(request.TeamId))
        {
            var team = await _db.ReportTeams.Find(x => x.Id == request.TeamId).FirstOrDefaultAsync(ct);
            if (team != null)
            {
                teamIdVal = team.Id;
                teamNameVal = team.Name;
            }
        }

        var defect = new DefectReport
        {
            Id = requestId ?? Guid.NewGuid().ToString("N"),
            CreationFingerprint = requestId == null ? null : fingerprint,
            DefectNo = defectNo,
            TemplateId = request.TemplateId,
            Title = title,
            RawContent = content,
            Status = DefectStatus.Draft,
            Severity = request.Severity ?? DefectSeverity.Major,
            Priority = request.Priority ?? DefectPriority.Medium,
            ReporterId = userId,
            ReporterAvatarFileName = reporterAvatarFileName,
            ReporterName = reporterName,
            AssigneeId = assigneeId,
            AssigneeAvatarFileName = assigneeAvatarFileName,
            AssigneeName = assigneeName,
            ProjectId = projectIdVal,
            ProjectName = projectNameVal,
            TeamId = teamIdVal,
            TeamName = teamNameVal,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        defect = await DefectSubmissionPersistence.CreateOrRecoverAsync(_db.DefectReports, defect, ct);
        if (requestId != null && defect.CreationFingerprint != fingerprint)
            return Conflict(ApiResponse<object>.Fail("IDEMPOTENCY_CONFLICT", "本次创建请求已用于另一份内容，请恢复原草稿后保存修改"));

        _logger.LogInformation("[{AppKey}] Defect created: {DefectNo} by {UserId}", AppKey, defectNo, userId);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 更新缺陷（带版本历史）
    /// </summary>
    [HttpPut("defects/{id}")]
    public async Task<IActionResult> UpdateDefect(string id, [FromBody] UpdateDefectRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var reporter = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var userName = reporter?.DisplayName ?? reporter?.Username ?? GetUsername() ?? "未知用户";

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 只有报告人可以编辑草稿/待补充状态的缺陷
        if (defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限编辑此缺陷"));

        if (defect.Status != DefectStatus.Draft && defect.Status != DefectStatus.Awaiting)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能编辑草稿或待补充状态的缺陷"));

        if (request.Severity != null && !DefectSeverity.All.Contains(request.Severity)
            || request.Priority != null && !DefectPriority.All.Contains(request.Priority))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "严重程度或优先级无效"));

        var update = Builders<DefectReport>.Update.Set(x => x.UpdatedAt, DateTime.UtcNow)
            .Inc(x => x.EditRevision, 1);
        var hasChanges = request.Title != null && request.Title.Trim() != defect.Title
            || request.Content != null && request.Content.Trim() != defect.RawContent;
        if (hasChanges)
        {
            update = update.Push(x => x.Versions, new DefectVersion
            {
                Version = defect.Version,
                Title = defect.Title,
                RawContent = defect.RawContent,
                StructuredData = defect.StructuredData?.ToDictionary(x => x.Key, x => x.Value),
                ModifiedBy = userId,
                ModifiedByName = userName,
                ModifiedAt = DateTime.UtcNow,
                ChangeNote = request.ChangeNote
            }).Inc(x => x.Version, 1);
        }
        if (request.Title != null)
            update = update.Set(x => x.Title, DefectTitleNormalizer.NormalizeTitle(request.Title, request.Content ?? defect.RawContent));
        if (request.Content != null)
            update = update.Set(x => x.RawContent, request.Content.Trim());
        if (request.StructuredData != null)
            update = update.Set(x => x.StructuredData, request.StructuredData);
        if (request.TemplateId != null)
            update = update.Set(x => x.TemplateId, string.IsNullOrWhiteSpace(request.TemplateId) ? null : request.TemplateId);
        if (request.Severity != null)
            update = update.Set(x => x.Severity, request.Severity);
        if (request.Priority != null)
            update = update.Set(x => x.Priority, request.Priority);
        if (request.AssigneeUserId != null)
        {
            var assignee = string.IsNullOrWhiteSpace(request.AssigneeUserId) ? null
                : await _db.Users.Find(x => x.UserId == request.AssigneeUserId).FirstOrDefaultAsync(ct);
            update = update.Set(x => x.AssigneeId, assignee?.UserId)
                .Set(x => x.AssigneeAvatarFileName, assignee?.AvatarFileName)
                .Set(x => x.AssigneeName, assignee?.DisplayName ?? assignee?.Username);
        }
        if (request.ProjectId != null)
        {
            var project = string.IsNullOrWhiteSpace(request.ProjectId) ? null
                : await _db.DefectProjects.Find(x => x.Id == request.ProjectId).FirstOrDefaultAsync(ct);
            update = update.Set(x => x.ProjectId, project?.Id).Set(x => x.ProjectName, project?.Name);
        }
        if (request.TeamId != null)
        {
            var team = string.IsNullOrWhiteSpace(request.TeamId) ? null
                : await _db.ReportTeams.Find(x => x.Id == request.TeamId).FirstOrDefaultAsync(ct);
            update = update.Set(x => x.TeamId, team?.Id).Set(x => x.TeamName, team?.Name);
        }
        var saved = await DefectSubmissionPersistence.UpdateDraftAsync(_db.DefectReports, defect, update, ct);
        if (saved == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "草稿状态或内容已改变，请重新加载后保存"));
        defect = saved;

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 修改缺陷严重程度（报告人、受理人或管理员均可操作）
    /// </summary>
    [HttpPatch("defects/{id}/severity")]
    public async Task<IActionResult> UpdateDefectSeverity(string id, [FromBody] UpdateSeverityRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限修改严重程度"));

        var validSeverities = DefectSeverity.All;
        if (string.IsNullOrWhiteSpace(request.Severity) || !validSeverities.Contains(request.Severity))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "无效的严重程度"));

        defect.Severity = request.Severity;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateFieldsAsync(_db.DefectReports, defect.Id,
            Builders<DefectReport>.Update.Set(x => x.Severity, defect.Severity)
            .Set(x => x.UpdatedAt, defect.UpdatedAt)
            .Inc(x => x.EditRevision, 1), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 删除缺陷（软删除，移入回收站）
    /// </summary>
    [HttpDelete("defects/{id}")]
    public async Task<IActionResult> DeleteDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 权限检查：提交者、被指派人或管理员可删除
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限删除此缺陷"));

        if (defect.IsDeleted)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "缺陷已在回收站中"));

        // 软删除
        var update = Builders<DefectReport>.Update
            .Set(x => x.IsDeleted, true)
            .Set(x => x.DeletedAt, DateTime.UtcNow)
            .Set(x => x.DeletedBy, userId);

        await _db.DefectReports.UpdateOneAsync(x => x.Id == id, update, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Defect soft deleted: {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>
    /// 获取回收站列表
    /// </summary>
    [HttpGet("defects/trash")]
    public async Task<IActionResult> ListDeletedDefects(
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 20,
        CancellationToken ct = default)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>
        {
            filterBuilder.Eq(x => x.IsDeleted, true)
        };

        // 非管理员只能看到自己删除的
        if (!isAdmin)
        {
            filters.Add(filterBuilder.Or(
                filterBuilder.Eq(x => x.ReporterId, userId),
                filterBuilder.Eq(x => x.AssigneeId, userId)
            ));
        }

        var filter = filterBuilder.And(filters);

        var total = await _db.DefectReports.CountDocumentsAsync(filter, cancellationToken: ct);
        var items = await _db.DefectReports
            .Find(filter)
            .SortByDescending(x => x.DeletedAt)
            .Skip((page - 1) * pageSize)
            .Limit(pageSize)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize }));
    }

    /// <summary>
    /// 从回收站恢复缺陷
    /// </summary>
    [HttpPost("defects/{id}/restore")]
    public async Task<IActionResult> RestoreDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 权限检查
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限恢复此缺陷"));

        if (!defect.IsDeleted)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "缺陷不在回收站中"));

        // 恢复
        var update = Builders<DefectReport>.Update
            .Set(x => x.IsDeleted, false)
            .Set(x => x.DeletedAt, (DateTime?)null)
            .Set(x => x.DeletedBy, (string?)null)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);

        await _db.DefectReports.UpdateOneAsync(x => x.Id == id, update, cancellationToken: ct);

        // 重新获取更新后的缺陷
        defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);

        _logger.LogInformation("[{AppKey}] Defect restored: {DefectNo} by {UserId}", AppKey, defect?.DefectNo, userId);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 永久删除缺陷（从回收站彻底删除）
    /// </summary>
    [HttpDelete("defects/{id}/permanent")]
    public async Task<IActionResult> PermanentDeleteDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 权限检查
        if (!isAdmin && defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限永久删除此缺陷"));

        if (!defect.IsDeleted)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能永久删除回收站中的缺陷"));

        // 永久删除关联的消息和缺陷
        await _db.DefectMessages.DeleteManyAsync(x => x.DefectId == id, ct);
        await _db.DefectReports.DeleteOneAsync(x => x.Id == id, ct);

        // 数据审计：清理分享链接中对此缺陷的引用
        await _db.DefectShareLinks.UpdateManyAsync(
            x => x.DefectIds.Contains(id),
            Builders<DefectShareLink>.Update.Pull(x => x.DefectIds, id),
            cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Defect permanently deleted: {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    #endregion

    #region 缺陷状态操作

    /// <summary>
    /// 提交缺陷（触发 AI 审核）
    /// </summary>
    [HttpPost("defects/{id}/submit")]
    public async Task<IActionResult> SubmitDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限提交此缺陷"));

        if (defect.Status != DefectStatus.Draft && defect.Status != DefectStatus.Awaiting)
            return defect.Status == DefectStatus.Submitted || defect.SubmittedAt != null
                ? Ok(ApiResponse<object>.Ok(new { defect }))
                : BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能提交草稿或待补充状态的缺陷"));

        if (string.IsNullOrWhiteSpace(defect.RawContent))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "缺陷描述不能为空"));

        // Mongo 原子认领提交；只有状态迁移赢家执行采集及通知，重放不回退后续状态。
        var submitted = await DefectSubmissionPersistence.TrySubmitAsync(_db.DefectReports, defect, ct);
        if (submitted == null)
        {
            var current = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
            if (current != null && (current.Status == DefectStatus.Submitted || current.SubmittedAt != null)
                && current.Status != DefectStatus.Draft && current.Status != DefectStatus.Awaiting)
                return Ok(ApiResponse<object>.Ok(new { defect = current }));
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "草稿已改变，请保存最新内容后重试提交"));
        }
        defect = submitted;
        var existingAttachmentIds = defect.Attachments.Select(x => x.Id).ToHashSet();
        var clientId = await ResolveBoundClientIdAsync(ct);
        await CollectUserApiLogsAsync(defect, userId, clientId, ct);
        var collected = defect.Attachments.Where(x => !existingAttachmentIds.Contains(x.Id)).ToList();
        if (collected.Count > 0)
            await _db.DefectReports.UpdateOneAsync(x => x.Id == id,
                Builders<DefectReport>.Update.PushEach(x => x.Attachments, collected), cancellationToken: ct);
        defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct) ?? defect;

        _logger.LogInformation("[{AppKey}] Defect submitted: {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        // 给 assignee 发送通知
        if (!string.IsNullOrEmpty(defect.AssigneeId))
        {
            var notificationKey = $"defect-submitted:{defect.Id}";
            var existingNotification = await _db.AdminNotifications
                .Find(x => x.Key == notificationKey)
                .FirstOrDefaultAsync(ct);

            if (existingNotification == null)
            {
                var reporterName = defect.ReporterName ?? "某用户";
                var titlePreview = !string.IsNullOrWhiteSpace(defect.Title)
                    ? (defect.Title.Length > 30 ? defect.Title[..30] + "..." : defect.Title)
                    : "无标题";

                var notification = new AdminNotification
                {
                    Key = notificationKey,
                    TargetUserId = defect.AssigneeId,
                    Title = $"收到新缺陷：{defect.DefectNo}",
                    Message = $"{reporterName} 给你提交了一个缺陷：{titlePreview}",
                    Level = defect.Severity == DefectSeverity.Critical ? "error" :
                            defect.Severity == DefectSeverity.Major ? "warning" : "info",
                    ActionLabel = "查看详情",
                    ActionUrl = $"/defect-agent?id={defect.Id}",
                    Source = "defect-agent",
                    Attachments = BuildNotificationAttachments(defect),
                    ExpiresAt = DateTime.UtcNow.AddDays(7)
                };

                await _db.AdminNotifications.InsertOneAsync(notification, cancellationToken: ct);
                _adminPushDispatchSignal.NotifyPending();
                _logger.LogInformation("[{AppKey}] Notification sent to assignee {AssigneeId} for defect {DefectNo}",
                    AppKey, defect.AssigneeId, defect.DefectNo);
            }
        }

        // 发送 webhook 通知
        _ = _webhookService.NotifyAsync(defect, DefectEventType.Submitted);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 指派处理人（需要管理权限）
    /// </summary>
    [HttpPost("defects/{id}/assign")]
    public async Task<IActionResult> AssignDefect(string id, [FromBody] AssignDefectRequest request, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限指派缺陷"));

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (defect.Status != DefectStatus.Submitted && defect.Status != DefectStatus.Assigned)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能指派已提交或已指派状态的缺陷"));

        // 查找被指派人
        var assignee = await _db.Users.Find(x => x.UserId == request.AssigneeId).FirstOrDefaultAsync(ct);
        if (assignee == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "被指派人不存在"));

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.AssigneeId = request.AssigneeId;
        defect.AssigneeAvatarFileName = assignee.AvatarFileName;
        defect.AssigneeName = assignee.DisplayName ?? assignee.Username;
        defect.Status = DefectStatus.Assigned;
        defect.AssignedAt = DateTime.UtcNow;
        defect.ReporterUnread = false;
        defect.AssigneeUnread = true;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.AssigneeId, defect.AssigneeId)
            .Set(x => x.AssigneeAvatarFileName, defect.AssigneeAvatarFileName)
            .Set(x => x.AssigneeName, defect.AssigneeName)
            .Set(x => x.Status, defect.Status)
            .Set(x => x.AssignedAt, defect.AssignedAt)
            .Set(x => x.ReporterUnread, defect.ReporterUnread)
            .Set(x => x.AssigneeUnread, defect.AssigneeUnread)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _logger.LogInformation("[{AppKey}] Defect assigned: {DefectNo} to {AssigneeId}", AppKey, defect.DefectNo, request.AssigneeId);

        _ = _webhookService.NotifyAsync(defect, DefectEventType.Assigned);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 开始处理
    /// </summary>
    [HttpPost("defects/{id}/process")]
    public async Task<IActionResult> ProcessDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 只有被指派人可以开始处理
        if (defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有被指派人可以开始处理"));

        if (defect.Status != DefectStatus.Assigned)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能处理已指派状态的缺陷"));

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Processing;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 标记解决 → 进入待验收状态
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("defects/{id}/resolve")]
    public async Task<IActionResult> ResolveDefect(string id, [FromBody] ResolveDefectRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 允许任何可见用户标记完成
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限标记完成"));

        // 获取操作者信息
        var resolver = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var resolverName = resolver?.DisplayName ?? resolver?.Username ?? GetUsername() ?? "未知用户";

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Verifying;
        defect.Resolution = request.Resolution?.Trim();
        defect.ResolvedById = userId;
        defect.ResolvedByAvatarFileName = resolver?.AvatarFileName;
        defect.ResolvedByName = resolverName;
        defect.ResolvedAt = DateTime.UtcNow;
        var resolvedByAgent = IsAiAccessRequest() || ConnectedClientName != null;
        if (resolvedByAgent)
        {
            defect.IsAiResolved = true;
            defect.ResolvedByAgentName = ConnectedClientName ?? request.AgentName?.Trim() ?? resolverName;
        }
        defect.ReporterUnread = true;
        defect.UpdatedAt = DateTime.UtcNow;

        var stateUpdate = Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.Resolution, defect.Resolution)
            .Set(x => x.ResolvedById, defect.ResolvedById)
            .Set(x => x.ResolvedByAvatarFileName, defect.ResolvedByAvatarFileName)
            .Set(x => x.ResolvedByName, defect.ResolvedByName)
            .Set(x => x.ResolvedAt, defect.ResolvedAt)
            .Set(x => x.ReporterUnread, defect.ReporterUnread)
            .Set(x => x.UpdatedAt, defect.UpdatedAt);
        if (resolvedByAgent)
            stateUpdate = stateUpdate.Set(x => x.IsAiResolved, defect.IsAiResolved)
                .Set(x => x.ResolvedByAgentName, defect.ResolvedByAgentName);
        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot, stateUpdate, ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _logger.LogInformation("[{AppKey}] Defect resolved (verifying): {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        // 站内通知：缺陷解决后通知「提交缺陷的人」（报告人），点击一键跳到该缺陷本身，而非缺陷智能体首页。
        // 仅当「报告人本人交互式标记完成」时跳过自我通知；外部 Agent 通过 AgentApiKey 解决时，
        // 即便该 key 绑定到报告人（GetUserId 解析成报告人），真实操作者仍是 Agent，报告人必须收到通知
        // ——否则「每日缺陷」自动化解决流程（走 resolve 端点）会漏掉报告人提醒。
        if (!string.IsNullOrEmpty(defect.ReporterId) && (defect.ReporterId != userId || IsAiAccessRequest()))
        {
            var resolutionText = string.IsNullOrWhiteSpace(defect.Resolution) ? null : defect.Resolution!.Trim();
            var defectLabel = string.IsNullOrWhiteSpace(defect.Title) ? (defect.DefectNo ?? "缺陷") : defect.Title!.Trim();
            // AI/Agent 解决时展示 Agent 名，而非绑定 key 的用户名，避免报告人看到「自己处理了自己的缺陷」。
            var resolverDisplay = defect.IsAiResolved && !string.IsNullOrWhiteSpace(defect.ResolvedByAgentName)
                ? defect.ResolvedByAgentName!.Trim()
                : resolverName;
            var reporterNotifyKey = $"defect-resolved:{defect.Id}";
            // 去重：同一缺陷若再次进入解决流程（验收不通过后重修），替换旧的待验收提醒，避免堆叠。
            await _db.AdminNotifications.DeleteManyAsync(x => x.Key == reporterNotifyKey, CancellationToken.None);
            var reporterNotification = new AdminNotification
            {
                Key = reporterNotifyKey,
                TargetUserId = defect.ReporterId,
                Title = "缺陷已解决，待你验收",
                Message = resolutionText == null
                    ? $"你提交的缺陷「{defectLabel}」已由 {resolverDisplay} 处理完成，请前往验收。"
                    : $"你提交的缺陷「{defectLabel}」已由 {resolverDisplay} 处理完成：{resolutionText}",
                Level = "success",
                ActionLabel = "查看并验收",
                ActionUrl = $"/defect-agent?id={defect.Id}",
                ActionKind = "navigate",
                Source = "defect-agent",
                Attachments = BuildNotificationAttachments(defect),
                ExpiresAt = DateTime.UtcNow.AddDays(7),
            };
            await _db.AdminNotifications.InsertOneAsync(reporterNotification, cancellationToken: CancellationToken.None);
            _adminPushDispatchSignal.NotifyPending();
        }

        // 发送 webhook 通知
        _ = _webhookService.NotifyAsync(defect, DefectEventType.Resolved);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 验收通过 → 关闭缺陷
    /// </summary>
    [HttpPost("defects/{id}/verify-pass")]
    public async Task<IActionResult> VerifyPass(string id, CancellationToken ct)
    {
        var userId = GetUserId();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 仅报告人或管理员可验收
        if (!HasManagePermission() && defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有报告人可以验收"));

        if (defect.Status != DefectStatus.Verifying)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能验收待验收状态的缺陷"));

        var verifier = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var verifierName = verifier?.DisplayName ?? verifier?.Username ?? GetUsername() ?? "未知用户";

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Closed;
        defect.VerifiedById = userId;
        defect.VerifiedByName = verifierName;
        defect.VerifiedAt = DateTime.UtcNow;
        defect.ClosedAt = DateTime.UtcNow;
        defect.AssigneeUnread = true;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.VerifiedById, defect.VerifiedById)
            .Set(x => x.VerifiedByName, defect.VerifiedByName)
            .Set(x => x.VerifiedAt, defect.VerifiedAt)
            .Set(x => x.ClosedAt, defect.ClosedAt)
            .Set(x => x.AssigneeUnread, defect.AssigneeUnread)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _logger.LogInformation("[{AppKey}] Defect verify-pass: {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        _ = _webhookService.NotifyAsync(defect, DefectEventType.Closed);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 验收不通过 → 打回处理中
    /// </summary>
    [HttpPost("defects/{id}/verify-fail")]
    public async Task<IActionResult> VerifyFail(string id, [FromBody] VerifyFailRequest request, CancellationToken ct)
    {
        var userId = GetUserId();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (!HasManagePermission() && defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有报告人可以验收"));

        if (defect.Status != DefectStatus.Verifying)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能验收待验收状态的缺陷"));

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Processing;
        defect.VerifyFailReason = request.Reason?.Trim();
        defect.AssigneeUnread = true;
        defect.UpdatedAt = DateTime.UtcNow;
        // 清除验收字段
        defect.VerifiedById = null;
        defect.VerifiedByName = null;
        defect.VerifiedAt = null;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.VerifyFailReason, defect.VerifyFailReason)
            .Set(x => x.AssigneeUnread, defect.AssigneeUnread)
            .Set(x => x.UpdatedAt, defect.UpdatedAt)
            .Set(x => x.VerifiedById, defect.VerifiedById)
            .Set(x => x.VerifiedByName, defect.VerifiedByName)
            .Set(x => x.VerifiedAt, defect.VerifiedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _logger.LogInformation("[{AppKey}] Defect verify-fail: {DefectNo} by {UserId}", AppKey, defect.DefectNo, userId);

        _ = _webhookService.NotifyAsync(defect, DefectEventType.VerifyFailed);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 拒绝缺陷
    /// </summary>
    [HttpPost("defects/{id}/reject")]
    public async Task<IActionResult> RejectDefect(string id, [FromBody] RejectDefectRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 报告人不能驳回自己提交的缺陷（应使用撤销操作）
        if (defect.ReporterId == userId && !isAdmin)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "不能驳回自己提交的缺陷，如需取消请使用关闭功能"));

        // 允许受理人或管理员拒绝
        if (!isAdmin && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限拒绝"));

        if (string.IsNullOrWhiteSpace(request.Reason))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "拒绝原因不能为空"));

        var rejector = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var rejectorName = rejector?.DisplayName ?? rejector?.Username ?? GetUsername() ?? "未知用户";

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Rejected;
        defect.RejectReason = request.Reason.Trim();
        defect.RejectedById = userId;
        defect.RejectedByAvatarFileName = rejector?.AvatarFileName;
        defect.RejectedByName = rejectorName;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.RejectReason, defect.RejectReason)
            .Set(x => x.RejectedById, defect.RejectedById)
            .Set(x => x.RejectedByAvatarFileName, defect.RejectedByAvatarFileName)
            .Set(x => x.RejectedByName, defect.RejectedByName)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 关闭缺陷
    /// </summary>
    [HttpPost("defects/{id}/close")]
    public async Task<IActionResult> CloseDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 允许可见用户关闭
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限关闭缺陷"));

        // 只能关闭 verifying / resolved / rejected 状态的缺陷
        var closableStatuses = new[] { DefectStatus.Verifying, DefectStatus.Resolved, DefectStatus.Rejected };
        if (!closableStatuses.Contains(defect.Status))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能关闭待验收/已解决/已拒绝状态的缺陷"));

        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = DefectStatus.Closed;
        defect.ClosedAt = DateTime.UtcNow;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.ClosedAt, defect.ClosedAt)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _ = _webhookService.NotifyAsync(defect, DefectEventType.Closed);

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 重新打开缺陷
    /// </summary>
    [HttpPost("defects/{id}/reopen")]
    public async Task<IActionResult> ReopenDefect(string id, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 报告人或管理员可以重新打开
        if (!isAdmin && defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限重新打开此缺陷"));

        var reopenableStatuses = new[] { DefectStatus.Rejected, DefectStatus.Resolved, DefectStatus.Closed, DefectStatus.Verifying };
        if (!reopenableStatuses.Contains(defect.Status))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能重新打开已拒绝/已解决/已关闭/待验收状态的缺陷"));

        // 如果有指派人，回到已指派状态；否则回到已提交状态
        var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
        defect.Status = string.IsNullOrEmpty(defect.AssigneeId) ? DefectStatus.Submitted : DefectStatus.Assigned;
        defect.Resolution = null;
        defect.RejectReason = null;
        defect.ResolvedAt = null;
        defect.ResolvedById = null;
        defect.ResolvedByAvatarFileName = null;
        defect.ResolvedByName = null;
        defect.RejectedById = null;
        defect.RejectedByAvatarFileName = null;
        defect.RejectedByName = null;
        defect.VerifiedById = null;
        defect.VerifiedByName = null;
        defect.VerifiedAt = null;
        defect.VerifyFailReason = null;
        defect.ClosedAt = null;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
            Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
            .Set(x => x.Resolution, defect.Resolution)
            .Set(x => x.RejectReason, defect.RejectReason)
            .Set(x => x.ResolvedAt, defect.ResolvedAt)
            .Set(x => x.ResolvedById, defect.ResolvedById)
            .Set(x => x.ResolvedByAvatarFileName, defect.ResolvedByAvatarFileName)
            .Set(x => x.ResolvedByName, defect.ResolvedByName)
            .Set(x => x.RejectedById, defect.RejectedById)
            .Set(x => x.RejectedByAvatarFileName, defect.RejectedByAvatarFileName)
            .Set(x => x.RejectedByName, defect.RejectedByName)
            .Set(x => x.VerifiedById, defect.VerifiedById)
            .Set(x => x.VerifiedByName, defect.VerifiedByName)
            .Set(x => x.VerifiedAt, defect.VerifiedAt)
            .Set(x => x.VerifyFailReason, defect.VerifyFailReason)
            .Set(x => x.ClosedAt, defect.ClosedAt)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    #endregion

    #region 对话消息

    /// <summary>
    /// 获取对话消息
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("defects/{id}/messages")]
    [HttpGet("defects/{id}/conversation")]
    public async Task<IActionResult> GetMessages(string id, [FromQuery] int? afterSeq, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限查看此缺陷的消息"));

        var filter = Builders<DefectMessage>.Filter.Eq(x => x.DefectId, defect.Id);
        if (afterSeq.HasValue)
            filter &= Builders<DefectMessage>.Filter.Gt(x => x.Seq, afterSeq.Value);

        var messages = await _db.DefectMessages
            .Find(filter)
            .SortBy(x => x.Seq)
            .ToListAsync(ct);

        UpdateDefinition<DefectReport>? readUpdate = null;
        if (defect.ReporterId == userId && defect.ReporterUnread)
        {
            readUpdate = Builders<DefectReport>.Update.Set(x => x.ReporterUnread, false);
        }
        else if (defect.AssigneeId == userId && defect.AssigneeUnread)
        {
            readUpdate = Builders<DefectReport>.Update.Set(x => x.AssigneeUnread, false);
        }
        if (readUpdate != null)
        {
            await DefectSubmissionPersistence.UpdateFieldsAsync(_db.DefectReports, defect.Id,
                readUpdate.Set(x => x.UpdatedAt, DateTime.UtcNow), ct);
        }

        return Ok(ApiResponse<object>.Ok(new { messages }));
    }

    /// <summary>
    /// 发送消息
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("defects/{id}/messages")]
    [HttpPost("defects/{id}/conversation")]
    public async Task<IActionResult> SendMessage(string id, [FromBody] DefectSendMessageRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限发送消息"));

        var content = request.Content?.Trim() ?? string.Empty;
        var hasAttachments = request.AttachmentIds != null && request.AttachmentIds.Count > 0;
        if (string.IsNullOrWhiteSpace(content) && !hasAttachments)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "消息内容不能为空"));

        // 获取发送者信息
        var sender = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var isAiAccess = IsAiAccessRequest() || ConnectedClientName != null;
        var agentName = ConnectedClientName ?? request.AgentName?.Trim();
        var senderName = isAiAccess && !string.IsNullOrWhiteSpace(agentName)
            ? agentName
            : sender?.DisplayName ?? sender?.Username ?? GetUsername() ?? "未知用户";
        var avatarFileName = sender?.AvatarFileName;

        // 获取当前最大 seq
        var maxSeq = await _db.DefectMessages
            .Find(x => x.DefectId == defect.Id)
            .SortByDescending(x => x.Seq)
            .Project(x => x.Seq)
            .FirstOrDefaultAsync(ct);

        var message = new DefectMessage
        {
            Id = Guid.NewGuid().ToString("N"),
            DefectId = defect.Id,
            Seq = maxSeq + 1,
            Role = DefectMessageRole.User,
            UserId = userId,
            UserName = senderName,
            AvatarFileName = avatarFileName,
            Content = content,
            Source = isAiAccess ? DefectMessageSource.Ai : DefectMessageSource.Human,
            AgentName = isAiAccess ? senderName : null,
            AttachmentIds = request.AttachmentIds,
            CreatedAt = DateTime.UtcNow
        };

        await _db.DefectMessages.InsertOneAsync(message, cancellationToken: ct);

        var shouldUpdateDefect = false;

        // 注意：不要把评论追加到 RawContent，评论单独存储在 DefectMessages 表中

        if (defect.ReporterId == userId)
        {
            defect.ReporterUnread = false;
            defect.AssigneeUnread = true;
            defect.LastCommentBy = DefectUnreadBy.Reporter;
            shouldUpdateDefect = true;
        }
        else if (!string.IsNullOrEmpty(defect.AssigneeId) && defect.AssigneeId == userId)
        {
            defect.AssigneeUnread = false;
            defect.ReporterUnread = true;
            defect.LastCommentBy = DefectUnreadBy.Assignee;
            shouldUpdateDefect = true;
        }

        if (shouldUpdateDefect)
        {
            defect.UpdatedAt = DateTime.UtcNow;
            var persisted = await DefectSubmissionPersistence.UpdateFieldsAsync(_db.DefectReports, defect.Id,
                Builders<DefectReport>.Update.Set(x => x.ReporterUnread, defect.ReporterUnread)
                .Set(x => x.AssigneeUnread, defect.AssigneeUnread)
                .Set(x => x.LastCommentBy, defect.LastCommentBy)
                .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
            if (persisted == null)
                return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
            defect = persisted;
        }

        return Ok(ApiResponse<object>.Ok(new { message, defect }));
    }

    #endregion

    #region 附件上传

    private const long MaxAttachmentBytes = 10 * 1024 * 1024; // 10MB

    /// <summary>
    /// 获取当前缺陷专用的短时附件上传凭证
    /// </summary>
    [HttpGet("defects/{id}/upload-info")]
    [Authorize(AuthenticationSchemes = "ApiKey")]
    public IActionResult AttachmentUploadInfo(string id, [FromServices] IDataProtectionProvider provider) =>
        McpHostedSiteUploadTicket.UploadInfo(this, provider, $"/api/defect-agent/defects/{Uri.EscapeDataString(id)}/attachments",
            MaxAttachmentBytes, ["file", "description", "clientRequestId"], "上传原始附件，重试请复用 clientRequestId。");

    [HttpPost("defects/{id}/attachments")]
    [RequestSizeLimit(MaxAttachmentBytes + 64 * 1024)]
    public async Task<IActionResult> AddAttachment(string id, [FromForm] IFormFile file, [FromForm] string? description, CancellationToken ct, [FromForm] string? clientRequestId = null)
    {
        var userId = GetUserId();
        clientRequestId = string.IsNullOrWhiteSpace(clientRequestId) ? null : clientRequestId.Trim();
        if (clientRequestId?.Length > 256)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "附件请求标识最长256个字符"));


        if (file == null || file.Length <= 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "文件不能为空"));

        if (file.Length > MaxAttachmentBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, ApiResponse<object>.Fail(ErrorCodes.ATTACHMENT_TOO_LARGE, "文件过大，最大 10MB"));

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        var isAdmin = HasManagePermission();
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限添加附件"));

        // 读取文件内容
        byte[] bytes;
        await using (var ms = new MemoryStream())
        {
            await file.CopyToAsync(ms, ct);
            bytes = ms.ToArray();
        }

        var attachmentId = DefectSubmissionPersistence.RequestId($"attachment:{id}", userId, clientRequestId)
            ?? Guid.NewGuid().ToString("N");
        var mime = file.ContentType ?? "application/octet-stream";
        var fingerprint = DefectSubmissionPersistence.PayloadFingerprint(new
        {
            file.FileName, MimeType = mime, Description = string.IsNullOrWhiteSpace(description) ? null : description.Trim(),
            ContentHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes))
        });
        var existing = defect.Attachments.FirstOrDefault(x => x.Id == attachmentId);
        if (existing != null)
            return existing.RequestFingerprint == fingerprint
                ? Ok(ApiResponse<object>.Ok(new { attachment = existing, defect }))
                : Conflict(ApiResponse<object>.Fail("IDEMPOTENCY_CONFLICT", "本次附件请求已用于另一文件，请重新选择文件"));

        StoredAsset stored;
        try
        {
            stored = await _assetStorage.SaveAsync(bytes, mime, ct, domain: AppDomainPaths.DomainDefectAgent,
                type: "img", fileName: file.FileName);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[{AppKey}] Attachment storage failed for defect {DefectId}", AppKey, id);
            return StatusCode(StatusCodes.Status503ServiceUnavailable,
                ApiResponse<object>.Fail("ATTACHMENT_STORAGE_FAILED", "附件暂时无法保存，已保留草稿，请重试"));
        }
        var attachment = new DefectAttachment
        {
            Id = attachmentId,
            ClientRequestId = clientRequestId,
            RequestFingerprint = fingerprint,
            FileName = file.FileName ?? "unknown",
            FileSize = file.Length,
            MimeType = mime,
            Url = stored.Url,
            Description = string.IsNullOrWhiteSpace(description) ? null : description.Trim(),
            UploadedAt = DateTime.UtcNow
        };
        defect = await DefectSubmissionPersistence.AppendAttachmentAsync(_db.DefectReports, id, attachment, ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        attachment = defect.Attachments.First(x => x.Id == attachmentId);
        if (attachment.RequestFingerprint != fingerprint)
            return Conflict(ApiResponse<object>.Fail("IDEMPOTENCY_CONFLICT", "本次附件请求已用于另一文件，请重新选择文件"));

        return Ok(ApiResponse<object>.Ok(new { attachment, defect }));
    }

    /// <summary>
    /// 删除附件
    /// </summary>
    [HttpDelete("defects/{defectId}/attachments/{attachmentId}")]
    public async Task<IActionResult> DeleteAttachment(string defectId, string attachmentId, CancellationToken ct)
    {
        var userId = GetUserId();

        var defect = await _db.DefectReports.Find(x => x.Id == defectId).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        if (defect.ReporterId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限删除附件"));

        var attachment = defect.Attachments.FirstOrDefault(a => a.Id == attachmentId);
        if (attachment == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "附件不存在"));

        await _db.DefectReports.UpdateOneAsync(x => x.Id == defectId,
            Builders<DefectReport>.Update.PullFilter(x => x.Attachments, x => x.Id == attachmentId)
                .Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>
    /// 通过缺陷附件 ID 代理下载图片（解决前端跨域 CORS 问题）。
    /// 仅允许下载当前用户可访问的缺陷的附件。
    /// </summary>
    [HttpGet("defects/{defectId}/attachments/{attachmentId}/proxy")]
    public async Task<IActionResult> ProxyAttachment(string defectId, string attachmentId, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == defectId && !x.IsDeleted).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound();

        // 权限校验：管理员或本人相关缺陷
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403);

        var attachment = defect.Attachments.FirstOrDefault(a => a.Id == attachmentId);
        if (attachment == null || string.IsNullOrEmpty(attachment.Url))
            return NotFound();

        try
        {
            var client = _httpClientFactory.CreateClient();
            client.Timeout = TimeSpan.FromSeconds(15);
            var url = await _historicalAssets.ResolveAttachmentUrlAsync(attachment, ct);
            var stream = await client.GetStreamAsync(url, ct);
            return File(stream, attachment.MimeType ?? "application/octet-stream", attachment.FileName);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to proxy attachment {AttachmentId} for defect {DefectId}", attachmentId, defectId);
            return StatusCode(502);
        }
    }

    #endregion

    #region 日志预览

    /// <summary>
    /// 预览将要采集的 API 日志（供用户提交前查看）
    /// </summary>
    [HttpGet("logs/preview")]
    public async Task<IActionResult> PreviewApiLogs(CancellationToken ct)
    {
        var userId = GetUserId();
        var clientId = await ResolveBoundClientIdAsync(ct);
        if (string.IsNullOrWhiteSpace(clientId))
        {
            return Ok(ApiResponse<object>.Ok(new { totalCount = 0, errorCount = 0, items = Array.Empty<object>() }));
        }

        // 查询用户最近 10 分钟内的请求日志（最多 20 条）
        var tenMinutesAgo = DateTime.UtcNow.AddMinutes(-10);
        var recentLogs = await _db.ApiRequestLogs
            .Find(x => x.UserId == userId && x.ClientId == clientId && x.StartedAt >= tenMinutesAgo)
            .SortByDescending(x => x.StartedAt)
            .Limit(20)
            .Project(x => new { x.StartedAt, x.Method, x.Path, x.StatusCode, x.DurationMs, x.ErrorCode, x.ApiSummary })
            .ToListAsync(ct);

        // 过滤错误日志
        var errorLogs = recentLogs.Where(x => x.StatusCode >= 400).ToList();

        // 简化返回的日志信息（不暴露敏感数据）
        // 转换为本地时间显示（UTC+8 北京时间）
        var localTimeZone = TimeZoneInfo.FindSystemTimeZoneById("Asia/Shanghai");
        var requestLogItems = recentLogs.Select(log => new
        {
            time = TimeZoneInfo.ConvertTimeFromUtc(log.StartedAt, localTimeZone).ToString("MM-dd HH:mm:ss"),
            method = log.Method,
            path = log.Path,
            statusCode = log.StatusCode,
            durationMs = log.DurationMs ?? 0,
            hasError = log.StatusCode >= 400,
            errorCode = log.ErrorCode,
            apiSummary = log.ApiSummary
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new
        {
            totalCount = recentLogs.Count,
            errorCount = errorLogs.Count,
            items = requestLogItems
        }));
    }

    #endregion

    #region 统计

    /// <summary>
    /// 获取缺陷统计
    /// </summary>
    [HttpGet("stats")]
    public async Task<IActionResult> GetStats(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>();
        filters.Add(filterBuilder.Eq(x => x.IsDeleted, false));

        if (!isAdmin)
        {
            filters.Add(filterBuilder.Or(
                filterBuilder.Eq(x => x.ReporterId, userId),
                filterBuilder.Eq(x => x.AssigneeId, userId)
            ));
        }

        if (!string.IsNullOrWhiteSpace(projectId))
            filters.Add(filterBuilder.Eq(x => x.ProjectId, projectId));
        if (!string.IsNullOrWhiteSpace(teamId))
            filters.Add(filterBuilder.Eq(x => x.TeamId, teamId));

        var baseFilter = filterBuilder.And(filters);

        var total = await _db.DefectReports.CountDocumentsAsync(baseFilter, cancellationToken: ct);

        var statusCounts = new Dictionary<string, long>();
        foreach (var status in DefectStatus.All)
        {
            var count = await _db.DefectReports.CountDocumentsAsync(
                baseFilter & filterBuilder.Eq(x => x.Status, status),
                cancellationToken: ct);
            statusCounts[status] = count;
        }

        var severityCounts = new Dictionary<string, long>();
        foreach (var severity in DefectSeverity.All)
        {
            var count = await _db.DefectReports.CountDocumentsAsync(
                baseFilter & filterBuilder.Eq(x => x.Severity, severity),
                cancellationToken: ct);
            severityCounts[severity] = count;
        }

        return Ok(ApiResponse<object>.Ok(new { total, statusCounts, severityCounts }));
    }

    /// <summary>
    /// 统计概览（支持按团队/项目/时间段过滤）
    /// </summary>
    [HttpGet("stats/overview")]
    public async Task<IActionResult> GetStatsOverview(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] DateTime? from,
        [FromQuery] DateTime? to,
        CancellationToken ct)
    {
        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>();
        filters.Add(filterBuilder.Eq(x => x.IsDeleted, false));

        if (!string.IsNullOrWhiteSpace(projectId))
            filters.Add(filterBuilder.Eq(x => x.ProjectId, projectId));
        if (!string.IsNullOrWhiteSpace(teamId))
            filters.Add(filterBuilder.Eq(x => x.TeamId, teamId));
        if (from.HasValue)
            filters.Add(filterBuilder.Gte(x => x.CreatedAt, from.Value));
        if (to.HasValue)
            filters.Add(filterBuilder.Lte(x => x.CreatedAt, to.Value));

        var baseFilter = filterBuilder.And(filters);
        var allDefects = await _db.DefectReports.Find(baseFilter).ToListAsync(ct);

        var total = allDefects.Count;
        var statusCounts = allDefects.GroupBy(d => d.Status).ToDictionary(g => g.Key, g => g.Count());
        var severityCounts = allDefects.GroupBy(d => d.Severity ?? "unknown").ToDictionary(g => g.Key, g => g.Count());

        // 平均处理时长（从 submittedAt 到 resolvedAt）
        var resolvedDefects = allDefects.Where(d => d.ResolvedAt.HasValue && d.SubmittedAt.HasValue).ToList();
        var avgResolutionHours = resolvedDefects.Count > 0
            ? resolvedDefects.Average(d => (d.ResolvedAt!.Value - d.SubmittedAt!.Value).TotalHours)
            : 0;

        // 本周新增
        var weekStart = DateTime.UtcNow.Date.AddDays(-(int)DateTime.UtcNow.DayOfWeek);
        var thisWeekCount = allDefects.Count(d => d.CreatedAt >= weekStart);

        // 未解决数
        var openStatuses = new[] { DefectStatus.Submitted, DefectStatus.Assigned, DefectStatus.Processing, DefectStatus.Verifying };
        var openCount = allDefects.Count(d => openStatuses.Contains(d.Status));

        return Ok(ApiResponse<object>.Ok(new
        {
            total,
            openCount,
            thisWeekCount,
            avgResolutionHours = Math.Round(avgResolutionHours, 1),
            statusCounts,
            severityCounts,
        }));
    }

    /// <summary>
    /// 趋势统计（按天/周/月）
    /// </summary>
    [HttpGet("stats/trend")]
    public async Task<IActionResult> GetStatsTrend(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] DateTime? from,
        [FromQuery] DateTime? to,
        [FromQuery] string period = "day",
        CancellationToken ct = default)
    {
        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>();
        filters.Add(filterBuilder.Eq(x => x.IsDeleted, false));

        var effectiveFrom = from ?? DateTime.UtcNow.AddDays(-30);
        var effectiveTo = to ?? DateTime.UtcNow;

        filters.Add(filterBuilder.Gte(x => x.CreatedAt, effectiveFrom));
        filters.Add(filterBuilder.Lte(x => x.CreatedAt, effectiveTo));

        if (!string.IsNullOrWhiteSpace(projectId))
            filters.Add(filterBuilder.Eq(x => x.ProjectId, projectId));
        if (!string.IsNullOrWhiteSpace(teamId))
            filters.Add(filterBuilder.Eq(x => x.TeamId, teamId));

        var baseFilter = filterBuilder.And(filters);
        var allDefects = await _db.DefectReports.Find(baseFilter).ToListAsync(ct);

        // 按周期分组
        Func<DateTime, string> groupKey = period switch
        {
            "week" => d => $"{d.Year}-W{System.Globalization.ISOWeek.GetWeekOfYear(d):D2}",
            "month" => d => d.ToString("yyyy-MM"),
            _ => d => d.ToString("yyyy-MM-dd"),
        };

        var created = allDefects
            .GroupBy(d => groupKey(d.CreatedAt))
            .ToDictionary(g => g.Key, g => g.Count());

        var closed = allDefects
            .Where(d => d.ClosedAt.HasValue || d.ResolvedAt.HasValue)
            .GroupBy(d => groupKey(d.ClosedAt ?? d.ResolvedAt!.Value))
            .ToDictionary(g => g.Key, g => g.Count());

        return Ok(ApiResponse<object>.Ok(new { created, closed, period }));
    }

    /// <summary>
    /// 按人统计
    /// </summary>
    [HttpGet("stats/by-user")]
    public async Task<IActionResult> GetStatsByUser(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] DateTime? from,
        [FromQuery] DateTime? to,
        CancellationToken ct = default)
    {
        var filterBuilder = Builders<DefectReport>.Filter;
        var filters = new List<FilterDefinition<DefectReport>>();
        filters.Add(filterBuilder.Eq(x => x.IsDeleted, false));

        if (!string.IsNullOrWhiteSpace(projectId))
            filters.Add(filterBuilder.Eq(x => x.ProjectId, projectId));
        if (!string.IsNullOrWhiteSpace(teamId))
            filters.Add(filterBuilder.Eq(x => x.TeamId, teamId));
        if (from.HasValue)
            filters.Add(filterBuilder.Gte(x => x.CreatedAt, from.Value));
        if (to.HasValue)
            filters.Add(filterBuilder.Lte(x => x.CreatedAt, to.Value));

        var baseFilter = filterBuilder.And(filters);
        var allDefects = await _db.DefectReports.Find(baseFilter).ToListAsync(ct);

        // 按指派人统计
        var byAssignee = allDefects
            .Where(d => !string.IsNullOrEmpty(d.AssigneeId))
            .GroupBy(d => new { d.AssigneeId, d.AssigneeName })
            .Select(g =>
            {
                var resolved = g.Where(d => d.ResolvedAt.HasValue && d.SubmittedAt.HasValue).ToList();
                return new
                {
                    userId = g.Key.AssigneeId,
                    userName = g.Key.AssigneeName ?? "未知",
                    assignedCount = g.Count(),
                    resolvedCount = g.Count(d => d.Status == DefectStatus.Resolved || d.Status == DefectStatus.Closed || d.Status == DefectStatus.Verifying),
                    avgResolutionHours = resolved.Count > 0
                        ? Math.Round(resolved.Average(d => (d.ResolvedAt!.Value - d.SubmittedAt!.Value).TotalHours), 1)
                        : 0,
                };
            })
            .OrderByDescending(x => x.resolvedCount)
            .Take(20)
            .ToList();

        // 按报告人统计
        var byReporter = allDefects
            .GroupBy(d => new { d.ReporterId, d.ReporterName })
            .Select(g => new
            {
                userId = g.Key.ReporterId,
                userName = g.Key.ReporterName ?? "未知",
                submittedCount = g.Count(),
            })
            .OrderByDescending(x => x.submittedCount)
            .Take(20)
            .ToList();

        return Ok(ApiResponse<object>.Ok(new { byAssignee, byReporter }));
    }

    #endregion

    #region 项目管理

    /// <summary>
    /// 列出项目
    /// </summary>
    [HttpGet("projects")]
    public async Task<IActionResult> ListProjects([FromQuery] string? keyword, CancellationToken ct)
    {
        var filter = Builders<DefectProject>.Filter.Eq(x => x.IsArchived, false);

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var regex = new MongoDB.Bson.BsonRegularExpression(keyword, "i");
            filter &= Builders<DefectProject>.Filter.Or(
                Builders<DefectProject>.Filter.Regex(x => x.Name, regex),
                Builders<DefectProject>.Filter.Regex(x => x.Key, regex)
            );
        }

        var items = await _db.DefectProjects
            .Find(filter)
            .SortByDescending(x => x.CreatedAt)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 创建项目
    /// </summary>
    [HttpPost("projects")]
    public async Task<IActionResult> CreateProject([FromBody] CreateProjectRequest request, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理项目"));

        if (string.IsNullOrWhiteSpace(request.Name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "项目名称不能为空"));
        if (string.IsNullOrWhiteSpace(request.Key))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "项目标识不能为空"));

        // 检查 key 唯一性
        var existing = await _db.DefectProjects.Find(x => x.Key == request.Key.Trim()).FirstOrDefaultAsync(ct);
        if (existing != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "项目标识已存在"));

        var userId = GetUserId();
        var user = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        var userName = user?.DisplayName ?? user?.Username ?? GetUsername() ?? "未知用户";

        var project = new DefectProject
        {
            Name = request.Name.Trim(),
            Key = request.Key.Trim(),
            Description = request.Description?.Trim(),
            OwnerUserId = userId,
            OwnerName = userName,
            DefaultTemplateId = request.DefaultTemplateId,
        };

        await _db.DefectProjects.InsertOneAsync(project, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Project created: {ProjectKey} by {UserId}", AppKey, project.Key, userId);

        return Ok(ApiResponse<object>.Ok(new { project }));
    }

    /// <summary>
    /// 更新项目
    /// </summary>
    [HttpPut("projects/{id}")]
    public async Task<IActionResult> UpdateProject(string id, [FromBody] UpdateProjectRequest request, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理项目"));

        var project = await _db.DefectProjects.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (project == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "项目不存在"));

        if (!string.IsNullOrWhiteSpace(request.Name))
            project.Name = request.Name.Trim();
        if (!string.IsNullOrWhiteSpace(request.Description))
            project.Description = request.Description.Trim();
        if (request.DefaultTemplateId != null)
            project.DefaultTemplateId = request.DefaultTemplateId;
        if (!string.IsNullOrWhiteSpace(request.OwnerUserId))
        {
            var owner = await _db.Users.Find(x => x.UserId == request.OwnerUserId).FirstOrDefaultAsync(ct);
            if (owner != null)
            {
                project.OwnerUserId = owner.UserId;
                project.OwnerName = owner.DisplayName ?? owner.Username;
            }
        }

        project.UpdatedAt = DateTime.UtcNow;

        await _db.DefectProjects.ReplaceOneAsync(x => x.Id == id, project, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { project }));
    }

    /// <summary>
    /// 归档项目
    /// </summary>
    [HttpDelete("projects/{id}")]
    public async Task<IActionResult> ArchiveProject(string id, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理项目"));

        var project = await _db.DefectProjects.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (project == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "项目不存在"));

        project.IsArchived = true;
        project.UpdatedAt = DateTime.UtcNow;

        await _db.DefectProjects.ReplaceOneAsync(x => x.Id == id, project, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { archived = true }));
    }

    #endregion

    #region 团队查询

    /// <summary>
    /// 列出团队（复用 report_teams）
    /// </summary>
    [HttpGet("teams")]
    public async Task<IActionResult> ListTeams(CancellationToken ct)
    {
        var items = await _db.ReportTeams
            .Find(FilterDefinition<ReportTeam>.Empty)
            .SortByDescending(x => x.CreatedAt)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items = items.Select(t => new { t.Id, t.Name, t.LeaderUserId, t.LeaderName, t.Description }) }));
    }

    #endregion

    #region Webhook 配置

    /// <summary>
    /// 列出 Webhook 配置
    /// </summary>
    [HttpGet("webhooks")]
    public async Task<IActionResult> ListWebhooks(CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理 Webhook"));

        var items = await _db.DefectWebhookConfigs
            .Find(FilterDefinition<DefectWebhookConfig>.Empty)
            .SortByDescending(x => x.CreatedAt)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 创建 Webhook 配置
    /// </summary>
    [HttpPost("webhooks")]
    public async Task<IActionResult> CreateWebhook([FromBody] CreateWebhookRequest request, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理 Webhook"));

        if (string.IsNullOrWhiteSpace(request.WebhookUrl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "Webhook URL 不能为空"));

        var config = new DefectWebhookConfig
        {
            TeamId = request.TeamId,
            ProjectId = request.ProjectId,
            Channel = request.Channel ?? WebhookChannel.WeCom,
            WebhookUrl = request.WebhookUrl.Trim(),
            TriggerEvents = request.TriggerEvents ?? new List<string> { DefectEventType.Submitted, DefectEventType.Assigned, DefectEventType.Resolved },
            IsEnabled = request.IsEnabled ?? true,
        };

        await _db.DefectWebhookConfigs.InsertOneAsync(config, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { webhook = config }));
    }

    /// <summary>
    /// 更新 Webhook 配置
    /// </summary>
    [HttpPut("webhooks/{id}")]
    public async Task<IActionResult> UpdateWebhook(string id, [FromBody] UpdateWebhookRequest request, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理 Webhook"));

        var config = await _db.DefectWebhookConfigs.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (config == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Webhook 配置不存在"));

        if (request.WebhookUrl != null) config.WebhookUrl = request.WebhookUrl.Trim();
        if (request.Channel != null) config.Channel = request.Channel;
        if (request.TriggerEvents != null) config.TriggerEvents = request.TriggerEvents;
        if (request.IsEnabled.HasValue) config.IsEnabled = request.IsEnabled.Value;
        if (request.TeamId != null) config.TeamId = string.IsNullOrEmpty(request.TeamId) ? null : request.TeamId;
        if (request.ProjectId != null) config.ProjectId = string.IsNullOrEmpty(request.ProjectId) ? null : request.ProjectId;
        config.UpdatedAt = DateTime.UtcNow;

        await _db.DefectWebhookConfigs.ReplaceOneAsync(x => x.Id == id, config, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { webhook = config }));
    }

    /// <summary>
    /// 删除 Webhook 配置
    /// </summary>
    [HttpDelete("webhooks/{id}")]
    public async Task<IActionResult> DeleteWebhook(string id, CancellationToken ct)
    {
        if (!HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限管理 Webhook"));

        var result = await _db.DefectWebhookConfigs.DeleteOneAsync(x => x.Id == id, ct);
        if (result.DeletedCount == 0)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Webhook 配置不存在"));

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    #endregion

    #region 分享管理

    /// <summary>
    /// 创建缺陷分享链接
    /// </summary>
    [HttpPost("shares")]
    public async Task<IActionResult> CreateShare([FromBody] CreateDefectShareRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var userName = GetUsername();

        // 验证 scope
        if (request.ShareScope is not (DefectShareScopeType.Single or DefectShareScopeType.Project or DefectShareScopeType.Selected))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "无效的分享范围"));

        var shareLink = new DefectShareLink
        {
            ShareScope = request.ShareScope,
            Title = request.Title?.Trim(),
            CreatedBy = userId,
            CreatedByName = userName,
            ExpiresAt = DateTime.UtcNow.AddDays(Math.Clamp(request.ExpiresInDays, 1, 30)),
        };

        if (request.ShareScope == DefectShareScopeType.Project)
        {
            if (string.IsNullOrWhiteSpace(request.ProjectId))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "按项目分享时必须指定项目"));

            var project = await _db.DefectProjects.Find(x => x.Id == request.ProjectId).FirstOrDefaultAsync(ct);
            if (project == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "项目不存在"));

            shareLink.ProjectId = project.Id;
            shareLink.ProjectName = project.Name;
            if (string.IsNullOrWhiteSpace(shareLink.Title))
                shareLink.Title = $"项目「{project.Name}」的缺陷分享";
        }
        else
        {
            if (request.DefectIds == null || request.DefectIds.Count == 0)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "必须指定缺陷 ID"));

            if (request.ShareScope == DefectShareScopeType.Single && request.DefectIds.Count != 1)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "单个缺陷分享只能指定一个缺陷"));

            // 验证所有缺陷存在且用户有权限
            var defects = await _db.DefectReports
                .Find(x => request.DefectIds.Contains(x.Id) && !x.IsDeleted)
                .ToListAsync(ct);

            if (defects.Count != request.DefectIds.Count)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "部分缺陷不存在"));

            var isAdmin = HasManagePermission();
            if (!isAdmin && defects.Any(d => d.ReporterId != userId && d.AssigneeId != userId))
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限分享部分缺陷"));

            shareLink.DefectIds = request.DefectIds;
            if (string.IsNullOrWhiteSpace(shareLink.Title) && defects.Count == 1)
                shareLink.Title = $"缺陷「{defects[0].Title}」的分享";
        }

        await _db.DefectShareLinks.InsertOneAsync(shareLink, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Share link created: {Token} scope={Scope} by {UserId}",
            AppKey, shareLink.Token, shareLink.ShareScope, userId);

        var shareUrl = $"/api/defect-agent/share/view/{shareLink.Token}";
        return Ok(ApiResponse<object>.Ok(new
        {
            shareLink,
            shareUrl,
            agentLaunch = BuildAgentLaunchPayload(shareLink, shareUrl)
        }));
    }

    /// <summary>
    /// 列出我的分享链接
    /// </summary>
    [HttpGet("shares")]
    public async Task<IActionResult> ListShares(CancellationToken ct)
    {
        var userId = GetUserId();

        var shares = await _db.DefectShareLinks
            .Find(x => x.CreatedBy == userId && !x.IsRevoked)
            .SortByDescending(x => x.CreatedAt)
            .Limit(100)
            .ToListAsync(ct);

        // 附带每个分享的报告数量
        var shareIds = shares.Select(s => s.Id).ToList();
        var reportCounts = new Dictionary<string, long>();
        if (shareIds.Count > 0)
        {
            var reports = await _db.DefectFixReports
                .Find(x => shareIds.Contains(x.ShareLinkId))
                .ToListAsync(ct);
            foreach (var group in reports.GroupBy(r => r.ShareLinkId))
                reportCounts[group.Key] = group.Count();
        }

        var items = shares.Select(s => new
        {
            s.Id, s.Token, s.ShareScope, s.DefectIds, s.ProjectId, s.ProjectName,
            s.Title, s.ViewCount, s.LastViewedAt, s.CreatedAt, s.ExpiresAt, s.IsRevoked,
            IsExpired = s.ExpiresAt < DateTime.UtcNow,
            ReportCount = reportCounts.GetValueOrDefault(s.Id, 0),
            s.AiScoreStatus,
            AiScoreCount = s.AiScores?.Count ?? 0,
        });

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 撤销分享链接
    /// </summary>
    [HttpDelete("shares/{shareId}")]
    public async Task<IActionResult> RevokeShare(string shareId, CancellationToken ct)
    {
        var userId = GetUserId();

        var share = await _db.DefectShareLinks.Find(x => x.Id == shareId).FirstOrDefaultAsync(ct);
        if (share == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在"));

        if (share.CreatedBy != userId && !HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有创建者可以撤销"));

        await _db.DefectShareLinks.UpdateOneAsync(
            x => x.Id == shareId,
            Builders<DefectShareLink>.Update.Set(x => x.IsRevoked, true),
            cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { revoked = true }));
    }

    /// <summary>
    /// 查看分享链接的修复报告列表
    /// </summary>
    [HttpGet("shares/{shareId}/reports")]
    public async Task<IActionResult> ListFixReports(string shareId, CancellationToken ct)
    {
        var userId = GetUserId();

        var share = await _db.DefectShareLinks.Find(x => x.Id == shareId).FirstOrDefaultAsync(ct);
        if (share == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在"));

        if (share.CreatedBy != userId && !HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有创建者可以查看报告"));

        var reports = await _db.DefectFixReports
            .Find(x => x.ShareLinkId == shareId)
            .SortByDescending(x => x.CreatedAt)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items = reports }));
    }

    /// <summary>
    /// 接受修复报告中的某条分析
    /// </summary>
    [HttpPost("shares/reports/{reportId}/items/{defectId}/accept")]
    public async Task<IActionResult> AcceptFixItem(string reportId, string defectId,
        [FromBody] ReviewDefectFixItemRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var userName = GetUsername();

        var report = await _db.DefectFixReports.Find(x => x.Id == reportId).FirstOrDefaultAsync(ct);
        if (report == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "报告不存在"));

        // 验证权限：仅分享创建者或管理员
        var share = await _db.DefectShareLinks.Find(x => x.Id == report.ShareLinkId).FirstOrDefaultAsync(ct);
        if (share == null || (share.CreatedBy != userId && !HasManagePermission()))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限操作"));

        var item = report.Items.FirstOrDefault(i => i.DefectId == defectId);
        if (item == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "报告中无此缺陷"));

        // 更新 item 状态
        item.AcceptStatus = DefectFixAcceptStatus.Accepted;
        item.ReviewedBy = userId;
        item.ReviewedByName = userName;
        item.ReviewedAt = DateTime.UtcNow;
        item.ReviewNote = request.ReviewNote?.Trim();

        // 重算报告总状态
        report.Status = ComputeReportStatus(report.Items);

        await _db.DefectFixReports.ReplaceOneAsync(x => x.Id == reportId, report, cancellationToken: ct);

        // 可选：标记缺陷为已解决
        DefectReport? defect = null;
        if (request.MarkResolved)
        {
            defect = await _db.DefectReports.Find(x => x.Id == defectId).FirstOrDefaultAsync(ct);
            if (defect != null && defect.Status is not (DefectStatus.Closed or DefectStatus.Resolved))
            {
                var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
                defect.Status = DefectStatus.Resolved;
                defect.Resolution = item.FixSuggestion;
                defect.ResolvedById = userId;
                defect.ResolvedByName = userName;
                defect.ResolvedAt = DateTime.UtcNow;
                defect.UpdatedAt = DateTime.UtcNow;
                var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
                    Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
                    .Set(x => x.Resolution, defect.Resolution)
                    .Set(x => x.ResolvedById, defect.ResolvedById)
                    .Set(x => x.ResolvedByName, defect.ResolvedByName)
                    .Set(x => x.ResolvedAt, defect.ResolvedAt)
                    .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
                if (persisted == null)
                    return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
                defect = persisted;

                _ = _webhookService.NotifyAsync(defect, DefectEventType.Resolved);

                // 为原始报告人生成一条定向小贴士：让用户下次登录能感知「我提的缺陷被修了」
                await CreateDefectFixTipAsync(defect, item, ct);
            }
        }

        return Ok(ApiResponse<object>.Ok(new { item, defect }));
    }

    /// <summary>
    /// 缺陷被验收通过后，为原始报告人生成一条定向 DailyTip（置顶显示于首页副标题轮播及右上角抽屉）。
    /// 幂等：同一个 defect 只生成一次，避免多条 fix report item 重复推送。
    /// </summary>
    private async Task CreateDefectFixTipAsync(DefectReport defect, DefectFixReportItem item, CancellationToken ct)
    {
        // 报告人和解决人是同一人（例如管理员自测）时不推送
        if (string.IsNullOrWhiteSpace(defect.ReporterId) || defect.ReporterId == defect.ResolvedById)
            return;

        // 幂等：同一 defect 已有 tip 则跳过
        var existing = await _db.DailyTips
            .Find(x => x.SourceType == "defect-fix" && x.SourceId == defect.Id)
            .FirstOrDefaultAsync(ct);
        if (existing != null) return;

        var defectNo = string.IsNullOrWhiteSpace(defect.DefectNo) ? "你反馈的缺陷" : defect.DefectNo;
        var title = $"你反馈的「{(string.IsNullOrWhiteSpace(defect.Title) ? defectNo : defect.Title)}」已修复";
        var body = string.IsNullOrWhiteSpace(item.FixSuggestion)
            ? "感谢你的反馈！我们已经完成修复，欢迎点开看看。"
            : $"**修复说明**\n\n{item.FixSuggestion}";

        var now = DateTime.UtcNow;
        var tip = new DailyTip
        {
            Kind = "card",
            Title = title,
            Body = body,
            ActionUrl = $"/defect-agent?id={defect.Id}",
            CtaText = "去看看",
            TargetUserId = defect.ReporterId,
            SourceType = "defect-fix",
            SourceId = defect.Id,
            DisplayOrder = -100, // 定向推送默认置顶
            IsActive = true,
            StartAt = now,
            EndAt = now.AddDays(7), // 一周后自动过期，避免首页堆积
            CreatedBy = "system:defect-fix",
            CreatedAt = now,
            UpdatedAt = now
        };
        await _db.DailyTips.InsertOneAsync(tip, cancellationToken: ct);
    }

    /// <summary>
    /// 拒绝修复报告中的某条分析
    /// </summary>
    [HttpPost("shares/reports/{reportId}/items/{defectId}/reject")]
    public async Task<IActionResult> RejectFixItem(string reportId, string defectId,
        [FromBody] ReviewDefectFixItemRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var userName = GetUsername();

        var report = await _db.DefectFixReports.Find(x => x.Id == reportId).FirstOrDefaultAsync(ct);
        if (report == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "报告不存在"));

        var share = await _db.DefectShareLinks.Find(x => x.Id == report.ShareLinkId).FirstOrDefaultAsync(ct);
        if (share == null || (share.CreatedBy != userId && !HasManagePermission()))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限操作"));

        var item = report.Items.FirstOrDefault(i => i.DefectId == defectId);
        if (item == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "报告中无此缺陷"));

        item.AcceptStatus = DefectFixAcceptStatus.Rejected;
        item.ReviewedBy = userId;
        item.ReviewedByName = userName;
        item.ReviewedAt = DateTime.UtcNow;
        item.ReviewNote = request.ReviewNote?.Trim();

        report.Status = ComputeReportStatus(report.Items);

        await _db.DefectFixReports.ReplaceOneAsync(x => x.Id == reportId, report, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { item }));
    }

    /// <summary>
    /// [开放平台] 外部 Agent 读取缺陷列表
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("share/view/{token}")]
    public async Task<IActionResult> ViewShare(string token)
    {
        var startedAt = DateTime.UtcNow;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var appId = User.FindFirst("appId")?.Value ?? "unknown";
        var appName = User.FindFirst("appName")?.Value;
        var boundUserId = User.FindFirst("boundUserId")?.Value;

        var share = await _db.DefectShareLinks
            .Find(x => x.Token == token && !x.IsRevoked)
            .FirstOrDefaultAsync(CancellationToken.None);

        if (share == null)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "GET", 404, "DOCUMENT_NOT_FOUND", boundUserId);
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在或已撤销"));
        }

        if (share.ExpiresAt < DateTime.UtcNow)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "GET", 410, "SHARE_EXPIRED", boundUserId);
            return StatusCode(410, ApiResponse<object>.Fail(ErrorCodes.SHARE_EXPIRED, "分享链接已过期"));
        }

        // 更新访问计数
        await _db.DefectShareLinks.UpdateOneAsync(
            x => x.Id == share.Id,
            Builders<DefectShareLink>.Update
                .Inc(x => x.ViewCount, 1)
                .Set(x => x.LastViewedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);

        // 查询缺陷
        List<DefectReport> defects;
        if (share.ShareScope == DefectShareScopeType.Project)
        {
            defects = await _db.DefectReports
                .Find(x => x.ProjectId == share.ProjectId && !x.IsDeleted)
                .SortByDescending(x => x.CreatedAt)
                .Limit(200)
                .ToListAsync(CancellationToken.None);
        }
        else
        {
            defects = await _db.DefectReports
                .Find(x => share.DefectIds.Contains(x.Id) && !x.IsDeleted)
                .ToListAsync(CancellationToken.None);
        }

        // 查询同一报告人的历史缺陷
        var reporterIds = defects.Select(d => d.ReporterId).Where(r => r != null).Distinct().ToList();
        var sharedDefectIds = new HashSet<string>(defects.Select(d => d.Id));

        var historicalDefects = reporterIds.Count > 0
            ? await _db.DefectReports
                .Find(x => reporterIds.Contains(x.ReporterId) && !sharedDefectIds.Contains(x.Id) && !x.IsDeleted)
                .SortByDescending(x => x.CreatedAt)
                .Limit(50)
                .ToListAsync(CancellationToken.None)
            : new List<DefectReport>();

        var histByReporter = historicalDefects
            .GroupBy(d => d.ReporterId)
            .ToDictionary(g => g.Key, g => g.Take(10).ToList());

        // 查询每个缺陷的消息（评论/对话历史）
        var defectIds = defects.Select(d => d.Id).ToList();
        var allMessages = await _db.DefectMessages
            .Find(x => defectIds.Contains(x.DefectId))
            .SortBy(x => x.Seq)
            .ToListAsync(CancellationToken.None);
        var msgByDefect = allMessages
            .GroupBy(m => m.DefectId)
            .ToDictionary(g => g.Key, g => g.ToList());

        // 构建外部 Agent 友好的响应（按重要性排序：截图 > 日志 > 描述）
        var defectItems = defects.Select(d =>
        {
            // 附件分类：截图、日志、普通文件
            var screenshots = d.Attachments?
                .Where(a => a.Type == DefectAttachmentType.Screenshot || (a.MimeType?.StartsWith("image/") ?? false))
                .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description,
                    hint = a.Description != null
                        ? "已有 AI 图片分析描述，请结合描述和图片链接理解问题"
                        : "此截图暂无 AI 描述，如有视觉能力请查看图片 URL" })
                .ToList() ?? new();
            var logs = d.Attachments?
                .Where(a => a.Type == DefectAttachmentType.LogRequest || a.Type == DefectAttachmentType.LogError)
                .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description,
                    hint = "请下载并分析此日志文件，日志包含精确的错误信息" })
                .ToList() ?? new();
            var otherFiles = d.Attachments?
                .Where(a => a.Type == DefectAttachmentType.File && !(a.MimeType?.StartsWith("image/") ?? false))
                .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description, hint = (string?)null })
                .ToList() ?? new();

            // 消息历史
            var messages = msgByDefect.GetValueOrDefault(d.Id)?
                .Select(m => new { m.Role, m.UserName, m.Content, m.Source, m.AgentName, m.CreatedAt })
                .ToList();

            return new
            {
                d.Id, d.DefectNo, d.Title, d.RawContent, d.StructuredData,
                d.Status, d.Severity, d.Priority,
                d.ReporterName, d.ProjectName, d.TeamName,
                // 按重要性分组的附件
                screenshots,
                logs,
                otherFiles,
                // 消息历史（用于了解上下文）
                messages,
                d.CreatedAt, d.UpdatedAt,
                HistoricalDefectsFromReporter = histByReporter.GetValueOrDefault(d.ReporterId)?
                    .Select(h => new { h.Id, h.DefectNo, h.Title, h.RawContent, h.Status, h.Severity, h.CreatedAt })
                    ?? Enumerable.Empty<object>(),
            };
        });

        await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "GET", 200, null, boundUserId);

        var baseUrl = ResolveBaseUrl();

        return Ok(ApiResponse<object>.Ok(new
        {
            // 基本信息
            shareInfo = new { share.Title, share.ShareScope, share.ExpiresAt, share.CreatedByName },
            defects = defectItems,

            // AI 评分（如果有）
            aiScores = share.AiScores,
            aiScoreStatus = share.AiScoreStatus,

            // 精简 Agent 启动包：规则在技能内维护，分享只提供 domain/auth/scope/skill。
            agentLaunch = BuildAgentLaunchPayload(share, $"/api/defect-agent/share/view/{token}"),

            // LLM Agent 操作指引（兼容旧客户端；新客户端优先读取 agentLaunch）
            agentInstructions = new
            {
                description = "请优先使用 agentLaunch 中指定的 ai-defect-resolve 技能。以下端点仅作向后兼容。",
                importantNotes = new[]
                {
                    "【截图最重要】每个缺陷的 screenshots 数组包含截图 URL 和 AI 图片分析描述(description 字段)，description 是 AI Vision 对截图的解析结果，请仔细阅读。图片 URL 也可以直接访问查看",
                    "【日志很重要】logs 数组包含请求日志和错误日志的 URL，请下载并分析日志中的精确错误信息和调用堆栈",
                    "【描述辅助参考】rawContent 和 structuredData 是用户文字描述，结合截图描述和日志一起理解问题全貌",
                    "【消息历史】messages 数组包含该缺陷的对话历史，可能包含补充说明、之前的讨论或其他 AI 的评论",
                    "【分析优先级】截图描述 > 日志 > 对话历史 > 文字描述。请按此优先级分析缺陷",
                },
                endpoints = new
                {
                    postComment = new
                    {
                        method = "POST",
                        url = $"{baseUrl}/api/defect-agent/share/view/{token}/comments",
                        description = "在缺陷对话中发表评论（修复计划、进度、验收方式等），评论会自动标记为 AI 来源",
                        bodySchema = new
                        {
                            agentName = "你的名称",
                            items = new[]
                            {
                                new
                                {
                                    defectId = "缺陷ID",
                                    content = "评论内容（支持 Markdown）",
                                }
                            },
                        },
                    },
                    submitFixReport = new
                    {
                        method = "POST",
                        url = $"{baseUrl}/api/defect-agent/share/view/{token}/report",
                        description = "提交缺陷分析报告（根因分析和修复建议）",
                        bodySchema = new
                        {
                            agentName = "你的名称",
                            items = new[]
                            {
                                new
                                {
                                    defectId = "缺陷ID（从 defects 列表获取）",
                                    confidenceScore = "可信度 0-100",
                                    analysis = "根因分析",
                                    fixSuggestion = "修复建议",
                                }
                            },
                        },
                    },
                    updateFixStatus = new
                    {
                        method = "POST",
                        url = $"{baseUrl}/api/defect-agent/share/view/{token}/fix-status",
                        description = "修复完成后标记缺陷为已解决（自动标记为 AI 解决），会通知缺陷提交者",
                        bodySchema = new
                        {
                            items = new[]
                            {
                                new
                                {
                                    defectId = "缺陷ID",
                                    agentName = "你的名称",
                                    resolution = "修复说明（必须包含验收方式）",
                                }
                            },
                        },
                    },
                },
                workflow = "必须按此顺序：1) 查看截图和日志（最重要） → 2) 列出修复清单（有争议的先和人确认） → 3) 发评论说明计划 → 4) 执行修复 → 5) 发评论说明验收方式 → 6) 标记完成",
            },
        }));
    }

    private object BuildAgentLaunchPayload(DefectShareLink share, string shareUrl)
    {
        var baseUrl = ResolveBaseUrl();
        var defectCount = share.ShareScope == DefectShareScopeType.Project
            ? (int?)null
            : share.DefectIds.Count;

        return new
        {
            version = "1.0",
            domain = baseUrl,
            auth = new
            {
                type = "api-key",
                header = "Authorization",
                scheme = "Bearer",
                env = "PRD_AGENT_API_KEY",
                fallbackHeader = "X-AI-Access-Key",
                obtainUrl = $"{baseUrl}/mcp-console",
                requiredScope = AgentShareScope,
                note = "复用同实例 MAP MCP 的缺陷分享授权，仅处理链接内的缺陷。未授权时前往智能体接入台。"
            },
            scope = new
            {
                shareToken = share.Token,
                shareUrl,
                type = share.ShareScope,
                defectIds = share.ShareScope == DefectShareScopeType.Project ? null : share.DefectIds,
                projectId = share.ProjectId,
                projectName = share.ProjectName,
                defectCount,
                expiresAt = share.ExpiresAt,
            },
            skill = new
            {
                name = DefectResolveSkillName,
                minVersion = DefectResolveSkillMinVersion,
                priority = new[] { "repo-builtin", "user-installed", "official-download", "hosted-marketplace" },
                downloadUrl = $"{baseUrl}/api/official-skills/{DefectResolveSkillName}/download",
                rule = "读取同实例 /api/official-skills/map-agent/SKILL.md，优先使用已连接的 MAP MCP，保留本地修改。"
            },
            prompt = $"read {baseUrl}/api/official-skills/{DefectResolveSkillName}/SKILL.md\n仅处理此分享范围内的缺陷 {shareUrl}"
        };
    }

    private object BuildAutomationAgentLaunchPayload(string? projectId, string? teamId, string? status)
    {
        var baseUrl = ResolveBaseUrl();
        var nextUrl = "/api/defect-agent/agent/next";
        var query = new List<string>();
        if (!string.IsNullOrWhiteSpace(projectId)) query.Add($"projectId={Uri.EscapeDataString(projectId.Trim())}");
        if (!string.IsNullOrWhiteSpace(teamId)) query.Add($"teamId={Uri.EscapeDataString(teamId.Trim())}");
        if (!string.IsNullOrWhiteSpace(status)) query.Add($"status={Uri.EscapeDataString(status.Trim())}");
        if (query.Count > 0) nextUrl += "?" + string.Join("&", query);

        return new
        {
            version = "1.2",
            mode = "daily-next",
            domain = baseUrl,
            auth = new
            {
                type = "agent-api-key",
                header = "Authorization",
                scheme = "Bearer",
                env = "PRD_AGENT_API_KEY",
                requiredScope = AgentFixScope,
                suggestedKeyName = "缺陷处理 Agent 授权",
                note = "复用当前 MAP MCP 的缺陷管理授权。没有授权时请在智能体接入台接入客户端。"
            },
            scope = new
            {
                type = "daily-next",
                nextUrl,
                workflowStartNextUrl = "/api/defect-agent/agent/workflow/start-next",
                projectId,
                teamId,
                status,
                batchPolicy = "一次只处理一个缺陷；提交并调用 workflow/complete 后再拉取下一条。"
            },
            endpoints = new
            {
                next = nextUrl,
                postComment = "/api/defect-agent/agent/defects/{defectId}/comments",
                submitCommitInfo = "/api/defect-agent/agent/defects/{defectId}/commit-info",
                updateFixStatus = "/api/defect-agent/agent/defects/{defectId}/fix-status",
                workflowStartNext = "/api/defect-agent/agent/workflow/start-next",
                workflowComplete = "/api/defect-agent/agent/workflow/complete",
                workflowBlock = "/api/defect-agent/agent/workflow/block",
            },
            skill = new
            {
                name = DefectResolveSkillName,
                minVersion = DefectResolveSkillMinVersion,
                priority = new[] { "repo-builtin", "user-installed", "official-download", "hosted-marketplace" },
                downloadUrl = $"{baseUrl}/api/official-skills/{DefectResolveSkillName}/download",
                rule = "读取同实例 /api/official-skills/map-agent/SKILL.md，优先使用已连接的 MAP MCP，保留本地修改。"
            },
            prompt = BuildMcpDailyPlan(baseUrl, projectId, teamId, status ?? "submitted,assigned,processing")
        };
    }

    private async Task<object> BuildSourceConnectorPayloadAsync(string? projectId, string? teamId, string? status, CancellationToken ct)
    {
        var keyId = User.FindFirst("agentApiKeyId")?.Value;
        AgentApiKey? currentKey = null;
        if (!string.IsNullOrWhiteSpace(keyId))
        {
            currentKey = await _db.AgentApiKeys.Find(x => x.Id == keyId).FirstOrDefaultAsync(ct);
            if (currentKey != null) currentKey.Scopes = User.FindAll("scope").Select(c => c.Value).ToList();
        }

        return new
        {
            type = DefectSourceConnectorType.MapDefectAgent,
            domain = ResolveBaseUrl(),
            auth = new
            {
                requiredScope = AgentFixScope,
                suggestedKeyName = SuggestedAutomationKeyName,
                currentKey = currentKey == null
                    ? null
                    : new
                    {
                        currentKey.Id,
                        currentKey.Name,
                        currentKey.ExpiresAt,
                        canReuse = CanReuseAutomationKey(currentKey, DateTime.UtcNow),
                    },
                consoleUrl = $"{Request.ResolveExternalBaseUrl()}/mcp-console",
                skillUrl = $"{Request.ResolveExternalBaseUrl()}/api/official-skills/{DefectResolveSkillName}/SKILL.md",
                note = "使用当前已连接的 MAP MCP，不要重复签发密钥。缺少授权时请前往智能体接入台。"
            },
            run = new
            {
                startEndpoint = "/api/defect-agent/agent/runs",
                getEndpoint = "/api/defect-agent/agent/runs/{runId}",
                failEndpoint = "/api/defect-agent/agent/runs/{runId}/fail",
            },
            endpoints = new
            {
                next = "/api/defect-agent/agent/next?runId={runId}",
                diagnostics = "/api/defect-agent/agent/defects/{defectId}/diagnostics",
                postComment = "/api/defect-agent/agent/defects/{defectId}/comments",
                submitCommitInfo = "/api/defect-agent/agent/defects/{defectId}/commit-info",
                updateFixStatus = "/api/defect-agent/agent/defects/{defectId}/fix-status",
                publishedPending = "/api/defect-agent/agent/published-pending",
                submitValidationReport = "/api/defect-agent/agent/resolution-traces/{traceId}/validation-report",
            },
            workflow = new
            {
                version = "defect-agent-workflow.v1",
                startNext = "/api/defect-agent/agent/workflow/start-next",
                complete = "/api/defect-agent/agent/workflow/complete",
                block = "/api/defect-agent/agent/workflow/block",
                rule = "固定编排由 workflow 端点负责。智能体只负责理解缺陷、评论计划、修复代码、提交 commit 和填写 complete/block 入参。"
            },
            acceptance = new
            {
                skill = "create-visual-test-to-kb",
                reportMode = "cds",
                folderName = DefectAcceptanceStoreName,
                storeName = DefectAcceptanceStoreName,
                note = "正式缺陷系统只负责拉取、评论、回写 commit/PR/validation-report 和通知；修复验证与视觉验收在测试或预览环境执行。验收技能归档时复制 acceptance.config.json 到临时目录，设置 report.mode=cds、report.cdsFolder=“缺陷修复验收报告”，归档并验证 CDS 线上报告。storeName 仅为旧客户端兼容字段；不得改存 MAP 知识库。"
            },
            policy = BuildAutomationPolicyPayload(),
            agentLaunch = BuildAutomationAgentLaunchPayload(projectId, teamId, status),
        };
    }

    /// <summary>
    /// [自动化] 缺陷自动化控制台数据。用于缺陷页面一键查看长期授权、运行历史和每日任务配置。
    /// </summary>
    [Authorize]
    [HttpGet("agent/automation-console")]
    public async Task<IActionResult> GetAutomationConsole(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] string? status,
        CancellationToken ct)
    {
        if (User.HasClaim("authType", "agent-apikey")) return Forbid();
        var userId = GetUserId();
        var now = DateTime.UtcNow;
        var statusFilter = string.IsNullOrWhiteSpace(status)
            ? $"{DefectStatus.Submitted},{DefectStatus.Assigned},{DefectStatus.Processing}"
            : status.Trim();

        var keyFilter = Builders<AgentApiKey>.Filter.Eq(x => x.OwnerUserId, userId)
                        & (Builders<AgentApiKey>.Filter.Eq(x => x.ScopeMode, AgentApiKeyScopeMode.Auto)
                           | Builders<AgentApiKey>.Filter.AnyEq(x => x.Scopes, AgentFixScope));
        var keys = await _db.AgentApiKeys
            .Find(keyFilter)
            .SortByDescending(x => x.CreatedAt)
            .Limit(20)
            .ToListAsync(ct);

        var permissions = await HttpContext.RequestServices.GetRequiredService<IAdminPermissionService>()
            .GetEffectivePermissionsAsync(userId, User.FindFirst("isRoot")?.Value == "1", ct);
        foreach (var key in keys)
            key.Scopes = McpCapabilityCatalog.EffectiveScopesForKey(key, permissions, now).ToList();

        var runFilter = Builders<DefectAutomationRun>.Filter.Eq(x => x.CreatedBy, userId);
        var recentRuns = await _db.DefectAutomationRuns
            .Find(runFilter)
            .SortByDescending(x => x.CreatedAt)
            .Limit(20)
            .ToListAsync(ct);
        var allRuns = await _db.DefectAutomationRuns
            .Find(runFilter)
            .Project(x => new DefectAutomationRun
            {
                Id = x.Id,
                Status = x.Status,
                TotalFetched = x.TotalFetched,
                TotalFixed = x.TotalFixed,
                TotalFailed = x.TotalFailed,
                CreatedAt = x.CreatedAt,
                UpdatedAt = x.UpdatedAt,
            })
            .ToListAsync(ct);

        var statuses = statusFilter.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var defectFilter = Builders<DefectReport>.Filter.Eq(x => x.IsDeleted, false)
                           & Builders<DefectReport>.Filter.In(x => x.Status, statuses)
                           & Builders<DefectReport>.Filter.Or(
                               Builders<DefectReport>.Filter.Eq(x => x.AssigneeId, userId),
                               Builders<DefectReport>.Filter.Eq(x => x.AssigneeId, null),
                               Builders<DefectReport>.Filter.Eq(x => x.AssigneeId, string.Empty));
        if (!string.IsNullOrWhiteSpace(projectId))
            defectFilter &= Builders<DefectReport>.Filter.Eq(x => x.ProjectId, projectId.Trim());
        if (!string.IsNullOrWhiteSpace(teamId))
            defectFilter &= Builders<DefectReport>.Filter.Eq(x => x.TeamId, teamId.Trim());
        var pendingDefectCount = await _db.DefectReports.CountDocumentsAsync(defectFilter, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            domain = ResolveBaseUrl(),
            suggestedKeyName = SuggestedAutomationKeyName,
            requiredScope = AgentFixScope,
            statusFilter,
            projectId,
            teamId,
            authorizations = keys.Select(k => BuildAutomationAuthorizationDto(k, now)).ToList(),
            activeAuthorization = keys.FirstOrDefault(k => CanReuseAutomationKey(k, now)) is { } active
                ? BuildAutomationAuthorizationDto(active, now)
                : null,
            copyTemplate = BuildAutomationCopyTemplate(null, projectId, teamId, statusFilter),
            connector = await BuildSourceConnectorPayloadAsync(projectId, teamId, statusFilter, ct),
            stats = new
            {
                totalRuns = allRuns.Count,
                runningRuns = allRuns.Count(x => x.Status == DefectAutomationRunStatus.Running),
                completedRuns = allRuns.Count(x => x.Status == DefectAutomationRunStatus.Completed),
                totalFetched = allRuns.Sum(x => x.TotalFetched),
                totalFixed = allRuns.Sum(x => x.TotalFixed),
                totalFailed = allRuns.Sum(x => x.TotalFailed),
                pendingDefectCount,
                lastRunAt = allRuns.OrderByDescending(x => x.CreatedAt).FirstOrDefault()?.CreatedAt,
            },
            recentRuns = recentRuns.Select(BuildAutomationRunDto).ToList(),
            dailyPlan = BuildMcpDailyPlan(Request.ResolveExternalBaseUrl(), projectId, teamId, statusFilter),
        }));
    }

    /// <summary>
    /// [自动化] 确保当前登录用户有长期缺陷处理 Agent 授权。已有可用 Key 时复用；没有时新建并仅本次返回明文 K。
    /// </summary>
    [Authorize(AuthenticationSchemes = "Bearer")]
    [HttpPost("agent/authorization/ensure")]
    public async Task<IActionResult> EnsureAutomationAuthorization([FromBody] EnsureDefectAutomationAuthorizationRequest request, CancellationToken ct)
    {
        if (User.HasClaim("authType", "agent-apikey")) return Forbid();
        Response.Headers.CacheControl = "no-store";
        request ??= new EnsureDefectAutomationAuthorizationRequest();
        var userId = GetUserId();
        var ttlDays = request.TtlDays is > 0 and <= 1095 ? request.TtlDays.Value : 0;
        var now = DateTime.UtcNow;

        var existing = await _db.AgentApiKeys
            .Find(x => x.OwnerUserId == userId
                       && x.Name == SuggestedAutomationKeyName
                       && x.IsActive
                       && x.RevokedAt == null
                       && x.Scopes.Contains(AgentFixScope)
                       && (x.ExpiresAt == null || x.ExpiresAt > now))
            .SortByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(ct);

        if (existing != null && !request.ForceNew)
        {
            return Ok(ApiResponse<object>.Ok(new
            {
                created = false,
                item = BuildAutomationAuthorizationDto(existing, now),
                apiKey = (string?)null,
                warning = "已存在可复用的缺陷处理 Agent 授权。后端不保存明文 K；如果本地没有保存明文，请设置 forceNew=true 重新签发。",
                connector = await BuildSourceConnectorPayloadAsync(request.ProjectId, request.TeamId, request.Status, ct),
            }));
        }

        var (key, plaintext) = await _agentApiKeyService.CreateAsync(
            userId,
            SuggestedAutomationKeyName,
            "缺陷自动化日常任务长期授权",
            new[] { AgentFixScope },
            ttlDays,
            ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            created = true,
            item = BuildAutomationAuthorizationDto(key, now),
            apiKey = plaintext,
            copyTemplate = BuildAutomationCopyTemplate(plaintext, request.ProjectId, request.TeamId, request.Status),
            dailyPlan = BuildAutomationDailyPlanText(ResolveBaseUrl(), plaintext, request.ProjectId, request.TeamId, request.Status),
            warning = "这是 Key 唯一一次明文显示，已按缺陷自动化日常任务生成长期授权；请保存到定时任务的 K 配置中。",
            connector = await BuildSourceConnectorPayloadAsync(request.ProjectId, request.TeamId, request.Status, ct),
        }));
    }

    /// <summary>
    /// [自动化] 缺陷来源连接器元信息。定时任务用 domain + K 调用这里确认协议和授权。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("agent/connector")]
    public async Task<IActionResult> GetAutomationConnector(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] string? status,
        CancellationToken ct)
    {
        return Ok(ApiResponse<object>.Ok(await BuildSourceConnectorPayloadAsync(projectId, teamId, status, ct)));
    }

    /// <summary>
    /// [自动化工作流] 创建或复用运行记录，并领取下一条缺陷。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/workflow/start-next")]
    public async Task<IActionResult> StartNextAutomationWorkflow(
        [FromBody] StartDefectAutomationWorkflowRequest request,
        CancellationToken ct)
    {
        request ??= new StartDefectAutomationWorkflowRequest();
        var userId = GetUserId();
        var hasManagePermission = HasManagePermission();
        var isAiAccessRequest = IsAiAccessRequest();
        DefectAutomationRun? run;

        if (!string.IsNullOrWhiteSpace(request.RunId))
        {
            run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
            if (run == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
            if (!CanAutomationAccessRun(run, userId, hasManagePermission, isAiAccessRequest))
                return AutomationForbidden("无权访问该自动化运行记录");
            if (!CanAutomationRunContinue(run))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "运行记录已结束或失败，请创建新的运行记录"));
        }
        else
        {
            run = await CreateAutomationRunAsync(
                new StartDefectAutomationRunRequest
                {
                    TriggerType = request.TriggerType,
                    ProjectId = request.ProjectId,
                    TeamId = request.TeamId,
                    Status = request.Status,
                },
                userId,
                ct);
        }

        var result = await ClaimNextAutomationDefectAsync(
            run.ProjectId,
            run.TeamId,
            run.StatusFilter,
            request.DefectId,
            run,
            userId,
            hasManagePermission,
            isAiAccessRequest,
            ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            protocol = BuildAutomationWorkflowProtocolPayload(),
            run = BuildAutomationRunDto(run),
            defect = result.DefectPayload,
            result.HasNext,
            result.Endpoints,
            agentTask = result.HasNext
                ? BuildAutomationAgentTaskPayload(result.Defect, run)
                : null,
            nextAction = result.HasNext
                ? "comment-plan-and-fix"
                : "done",
        }));
    }

    /// <summary>
    /// [自动化] 创建一次可恢复的缺陷自动化运行记录。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/runs")]
    public async Task<IActionResult> StartAutomationRun([FromBody] StartDefectAutomationRunRequest request, CancellationToken ct)
    {
        request ??= new StartDefectAutomationRunRequest();
        var userId = GetUserId();
        var run = await CreateAutomationRunAsync(request, userId, ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            run,
            connector = await BuildSourceConnectorPayloadAsync(run.ProjectId, run.TeamId, run.StatusFilter, ct),
        }));
    }

    /// <summary>
    /// [自动化] 查看运行记录，用于定时任务恢复和排查。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("agent/runs/{runId}")]
    public async Task<IActionResult> GetAutomationRun(string runId, CancellationToken ct)
    {
        var run = await _db.DefectAutomationRuns.Find(x => x.Id == runId).FirstOrDefaultAsync(ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
        if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权访问该自动化运行记录");
        return Ok(ApiResponse<object>.Ok(new { run }));
    }

    /// <summary>
    /// [自动化] 记录当前缺陷处理失败原因。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/runs/{runId}/fail")]
    public async Task<IActionResult> FailAutomationRunItem(string runId, [FromBody] FailDefectAutomationRunItemRequest request, CancellationToken ct)
    {
        request ??= new FailDefectAutomationRunItemRequest();
        var run = await _db.DefectAutomationRuns.Find(x => x.Id == runId).FirstOrDefaultAsync(ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
        if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权修改该自动化运行记录");

        var defectId = string.IsNullOrWhiteSpace(request.DefectId)
            ? run.CurrentDefectId
            : request.DefectId.Trim();
        if (string.IsNullOrWhiteSpace(defectId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "defectId 不能为空"));

        var defect = await FindDefectByIdOrNoAsync(defectId, ct);
        if (defect != null && !CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");
        MarkRunItemFailed(run, defect, defectId, request.FailureReason, request.FailurePhase);
        await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { run }));
    }

    /// <summary>
    /// [自动化] 获取已正式发布但尚未通知提交人的缺陷修复记录。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("agent/published-pending")]
    public async Task<IActionResult> GetPublishedPendingDefectResolutions([FromQuery] int limit = 20, CancellationToken ct = default)
    {
        var take = Math.Clamp(limit, 1, 100);
        var filter = Builders<DefectResolutionTrace>.Filter.Eq(x => x.PublishStatus, DefectResolutionPublishStatus.Published)
                     & Builders<DefectResolutionTrace>.Filter.Eq(x => x.NotifyStatus, DefectResolutionNotifyStatus.Pending);
        var agentKeyId = ResolveAutomationAgentIdentifier(
            User.FindFirst("agentApiKeyId")?.Value,
            User.FindFirst("appId")?.Value);
        if (!HasManagePermission() && !IsAiAccessRequest())
        {
            if (string.IsNullOrWhiteSpace(agentKeyId))
            {
                return Ok(ApiResponse<object>.Ok(new { items = Array.Empty<object>() }));
            }
            filter &= Builders<DefectResolutionTrace>.Filter.Eq(x => x.AgentIdentifier, agentKeyId);
        }

        var traces = await _db.DefectResolutionTraces
            .Find(filter)
            .SortBy(x => x.PublishedAt)
            .Limit(take)
            .ToListAsync(ct);

        var defectIds = traces.Select(x => x.DefectId).Distinct().ToList();
        var defects = await _db.DefectReports
            .Find(x => defectIds.Contains(x.Id))
            .ToListAsync(ct);
        var defectMap = defects.ToDictionary(x => x.Id);

        return Ok(ApiResponse<object>.Ok(new
        {
            items = traces.Select(t =>
            {
                defectMap.TryGetValue(t.DefectId, out var defect);
                return new
                {
                    trace = t,
                    acceptance = new
                    {
                        skill = "create-visual-test-to-kb",
                        reportMode = "cds",
                        folderName = DefectAcceptanceStoreName,
                        storeName = DefectAcceptanceStoreName,
                        reportType = "修复",
                        target = $"{t.DefectNo ?? t.DefectId} {t.DefectTitle}".Trim(),
                        commitSha = t.CommitSha,
                        previewUrl = t.PreviewUrl,
                    },
                    defect = defect == null
                        ? null
                        : new
                        {
                            defect.Id,
                            defect.DefectNo,
                            defect.Title,
                            defect.ReporterId,
                            defect.ReporterName,
                            defect.ProjectName,
                            defect.TeamName,
                        }
                };
            })
        }));
    }

    /// <summary>
    /// [自动化] 回写正式发布后的视觉验收报告，并通知缺陷提交人。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/resolution-traces/{traceId}/validation-report")]
    public async Task<IActionResult> SubmitPublishedValidationReport(
        string traceId,
        [FromBody] SubmitPublishedValidationReportRequest request,
        CancellationToken ct)
    {
        request ??= new SubmitPublishedValidationReportRequest();
        var trace = await _db.DefectResolutionTraces.Find(x => x.Id == traceId).FirstOrDefaultAsync(ct);
        if (trace == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷修复追踪记录不存在"));
        var agentKeyId = ResolveAutomationAgentIdentifier(
            User.FindFirst("agentApiKeyId")?.Value,
            User.FindFirst("appId")?.Value);
        if (!CanAutomationAccessTrace(trace, agentKeyId, HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权回写该修复记录的验收报告");
        if (trace.PublishStatus != DefectResolutionPublishStatus.Published)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只有已正式发布的修复记录才能发送验收通知"));

        var defect = await _db.DefectReports.Find(x => x.Id == trace.DefectId).FirstOrDefaultAsync(ct);
        if (defect == null || string.IsNullOrWhiteSpace(defect.ReporterId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "缺陷提交人不存在，无法通知"));

        var now = DateTime.UtcNow;
        var verdict = NormalizeValidationVerdict(request.Verdict);
        var messageValidationError = ValidateValidationReportMessage(verdict, request.Message);
        if (messageValidationError != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, messageValidationError));
        var validationStatus = verdict switch
        {
            "fail" => DefectResolutionValidationStatus.Failed,
            "invalid" => DefectResolutionValidationStatus.Invalid,
            _ => DefectResolutionValidationStatus.Passed,
        };
        var knowledgeBaseName = string.IsNullOrWhiteSpace(request.KnowledgeBaseName)
            ? DefectAcceptanceStoreName
            : request.KnowledgeBaseName.Trim();
        var visualReportUrl = string.IsNullOrWhiteSpace(request.VisualReportUrl) ? trace.VisualReportUrl : request.VisualReportUrl.Trim();
        var knowledgeBaseUrl = string.IsNullOrWhiteSpace(request.KnowledgeBaseUrl) ? trace.KnowledgeBaseUrl : request.KnowledgeBaseUrl.Trim();
        if (string.IsNullOrWhiteSpace(knowledgeBaseUrl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "知识库验收报告地址不能为空"));

        var actionUrl = knowledgeBaseUrl;
        var message = string.IsNullOrWhiteSpace(request.Message)
            ? BuildValidationNotificationMessage(defect, verdict)
            : request.Message.Trim();

        var notificationKey = $"defect-published-validation:{trace.Id}:{defect.ReporterId}";
        var notification = await _db.AdminNotifications
            .Find(x => x.Key == notificationKey)
            .FirstOrDefaultAsync(ct);
        var notificationCreated = false;
        if (notification == null)
        {
            notification = new AdminNotification
            {
                Key = notificationKey,
                TargetUserId = defect.ReporterId,
                Title = verdict switch
                {
                    "fail" => "你的问题需要继续改进",
                    "invalid" => "你的问题已完成核验",
                    _ => "你的问题已修复",
                },
                Message = message,
                Level = verdict == "fail" ? "warning" : "success",
                ActionLabel = "查看验收报告",
                ActionUrl = actionUrl,
                ActionKind = actionUrl.StartsWith("/", StringComparison.Ordinal) ? "navigate" : "external",
                Source = "defect-agent",
                Attachments = BuildNotificationAttachments(defect),
                ExpiresAt = DateTime.UtcNow.AddDays(14),
            };
            await _db.AdminNotifications.InsertOneAsync(notification, cancellationToken: ct);
            _adminPushDispatchSignal.NotifyPending();
            notificationCreated = true;
        }

        var update = Builders<DefectResolutionTrace>.Update
            .Set(x => x.VisualReportId, string.IsNullOrWhiteSpace(request.VisualReportId) ? trace.VisualReportId : request.VisualReportId.Trim())
            .Set(x => x.VisualReportUrl, visualReportUrl)
            .Set(x => x.ValidationStatus, validationStatus)
            .Set(x => x.ValidationVerdict, verdict)
            .Set(x => x.ValidationAt, now)
            .Set(x => x.KnowledgeBaseName, knowledgeBaseName)
            .Set(x => x.KnowledgeBaseDocId, string.IsNullOrWhiteSpace(request.KnowledgeBaseDocId) ? trace.KnowledgeBaseDocId : request.KnowledgeBaseDocId.Trim())
            .Set(x => x.KnowledgeBaseUrl, knowledgeBaseUrl)
            .Set(x => x.FixStatus, verdict == "fail" ? DefectResolutionFixStatus.ValidationFailed : DefectResolutionFixStatus.Published)
            .Set(x => x.NotifiedUserId, defect.ReporterId)
            .Set(x => x.NotifiedAt, now)
            .Set(x => x.NotifyStatus, DefectResolutionNotifyStatus.Sent)
            .Set(x => x.UpdatedAt, now);
        await _db.DefectResolutionTraces.UpdateOneAsync(x => x.Id == trace.Id, update, cancellationToken: ct);

        var commentContent = BuildValidationEvidenceComment(
            trace,
            request,
            knowledgeBaseName,
            knowledgeBaseUrl,
            visualReportUrl,
            verdict);
        var comment = await InsertAutomationCommentAsync(
            defect,
            request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value ?? trace.AgentName ?? "AI Agent",
            commentContent,
            ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            success = true,
            traceId = trace.Id,
            verdict,
            knowledgeBaseName,
            notifiedUserId = defect.ReporterId,
            notificationCreated,
            notificationId = notification.Id,
            messageId = comment.Id,
        }));
    }

    private object BuildAgentDefectPayload(DefectReport d, Dictionary<string, List<DefectMessage>> msgByDefect)
    {
        var screenshots = d.Attachments?
            .Where(a => a.Type == DefectAttachmentType.Screenshot || (a.MimeType?.StartsWith("image/") ?? false))
            .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description,
                hint = a.Description != null
                    ? "已有 AI 图片分析描述，请结合描述和图片链接理解问题"
                    : "此截图暂无 AI 描述，如有视觉能力请查看图片 URL" })
            .ToList() ?? new();
        var logs = d.Attachments?
            .Where(a => a.Type == DefectAttachmentType.LogRequest || a.Type == DefectAttachmentType.LogError)
            .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description,
                hint = "请下载并分析此日志文件，日志包含精确的错误信息" })
            .ToList() ?? new();
        var otherFiles = d.Attachments?
            .Where(a => a.Type == DefectAttachmentType.File && !(a.MimeType?.StartsWith("image/") ?? false))
            .Select(a => new { a.FileName, a.Url, a.MimeType, a.Type, a.Description, hint = (string?)null })
            .ToList() ?? new();
        var messages = msgByDefect.GetValueOrDefault(d.Id)?
            .Select(m => new { m.Role, m.UserName, m.Content, m.Source, m.AgentName, m.CreatedAt })
            .ToList();

        return new
        {
            d.Id, d.DefectNo, d.Title, d.RawContent, d.StructuredData,
            d.Status, d.Severity, d.Priority, d.Grade,
            d.ReporterName, d.AssigneeName, d.ProjectId, d.ProjectName, d.TeamId, d.TeamName,
            screenshots,
            logs,
            otherFiles,
            messages,
            d.CreatedAt, d.UpdatedAt,
        };
    }

    /// <summary>
    /// [自动化] 获取缺陷日志中已捕获的生图任务终态。权限始终限制在当前缺陷和报告人。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("agent/defects/{defectId}/diagnostics")]
    public async Task<IActionResult> GetAutomationDiagnostics(string defectId, CancellationToken ct)
    {
        var defect = await FindDefectByIdOrNoAsync(defectId, ct);
        if (defect == null || defect.IsDeleted)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        if (!CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权访问该缺陷的诊断信息");

        var runIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var attachment in defect.Attachments.Where(x => x.IsSystemGenerated && x.Type == DefectAttachmentType.LogRequest).Take(3))
        {
            var key = DefectImageRunDiagnostics.AttachmentKey(attachment);
            if (key == null) continue;
            // 用内部资产存储按固定前缀取对象；绝不访问附件 URL 的主机。
            var bytes = await _assetStorage.TryDownloadBytesAsync(key, ct);
            if (bytes == null || bytes.Length > 1024 * 1024) continue;
            foreach (var id in DefectImageRunDiagnostics.ExtractRunIds(Encoding.UTF8.GetString(bytes))) runIds.Add(id);
        }
        var capturedIds = runIds.Take(20).ToList();
        var runs = capturedIds.Count == 0 ? new List<ImageGenRun>() : await _db.ImageGenRuns
            .Find(x => capturedIds.Contains(x.Id) && x.OwnerAdminId == defect.ReporterId)
            .ToListAsync(ct);
        runs = runs.Where(x => DefectImageRunDiagnostics.CanExpose(x, defect, capturedIds)).ToList();
        var accessibleIds = runs.Select(x => x.Id).ToList();
        var images = accessibleIds.Count == 0 ? new List<ImageGenRunItem>() : await _db.ImageGenRunItems
            .Find(x => accessibleIds.Contains(x.RunId) && x.OwnerAdminId == defect.ReporterId)
            .Limit(400).ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            defectId = defect.Id,
            evidenceStatus = capturedIds.Count == 0 ? "missing" : runs.Count == capturedIds.Count ? "complete" : "partial",
            note = "HTTP/SSE 200 只表示入口可达；业务结论以关联任务和图片终态为准。未包含提示词、图片、凭据或其他用户任务。",
            runs = runs.Select(run => new
            {
                run.Id, run.AppKey, run.Status, run.ModelId, run.Size, run.ErrorCode,
                // Worker 已将图片失败转换为用户可读错误，不返回原始上游响应。
                errorMessage = string.IsNullOrWhiteSpace(run.ErrorMessage) ? null : PrdAgent.Api.Services.Mcp.McpArtifactExtractor.UserFacing(run.ErrorMessage),
                run.Done, run.Failed,
                items = images.Where(x => x.RunId == run.Id).Select(x => new
                {
                    x.ItemIndex, x.ImageIndex, x.Status, x.RequestedSize, x.EffectiveSize,
                    x.ErrorCode,
                    errorMessage = string.IsNullOrWhiteSpace(x.ErrorMessage) ? null : PrdAgent.Api.Services.Mcp.McpArtifactExtractor.UserFacing(x.ErrorMessage),
                    requestId = $"{run.Id}-{x.ItemIndex}-{x.ImageIndex}",
                }),
            }),
        }));
    }

    /// <summary>
    /// [自动化] 获取下一条待处理缺陷。定时任务每次只拿一条，处理完再拉下一条。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpGet("agent/next")]
    public async Task<IActionResult> GetNextAutomationDefect(
        [FromQuery] string? projectId,
        [FromQuery] string? teamId,
        [FromQuery] string? status,
        [FromQuery] string? runId,
        CancellationToken ct)
    {
        var userId = GetUserId();
        DefectAutomationRun? run = null;
        var hasManagePermission = HasManagePermission();
        var isAiAccessRequest = IsAiAccessRequest();
        if (!string.IsNullOrWhiteSpace(runId))
        {
            run = await _db.DefectAutomationRuns.Find(x => x.Id == runId.Trim()).FirstOrDefaultAsync(ct);
            if (run == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
            if (!CanAutomationAccessRun(run, userId, hasManagePermission, isAiAccessRequest))
                return AutomationForbidden("无权访问该自动化运行记录");
            projectId ??= run.ProjectId;
            teamId ??= run.TeamId;
            status ??= run.StatusFilter;
        }

        var result = await ClaimNextAutomationDefectAsync(
            projectId,
            teamId,
            status,
            null,
            run,
            userId,
            hasManagePermission,
            isAiAccessRequest,
            ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            defect = result.DefectPayload,
            hasNext = result.HasNext,
            run = result.Run,
            agentLaunch = BuildAutomationAgentLaunchPayload(projectId, teamId, status),
            endpoints = result.Endpoints,
        }));
    }

    /// <summary>
    /// [自动化工作流] 提交修复结果：一次性回写 commit、标记修复，并返回下一步指令。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/workflow/complete")]
    public async Task<IActionResult> CompleteAutomationWorkflow(
        [FromBody] CompleteDefectAutomationWorkflowRequest request,
        CancellationToken ct)
    {
        request ??= new CompleteDefectAutomationWorkflowRequest();
        if (string.IsNullOrWhiteSpace(request.RunId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "runId 不能为空"));
        if (string.IsNullOrWhiteSpace(request.DefectId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "defectId 不能为空"));

        var defect = await FindDefectByIdOrNoAsync(request.DefectId, ct);
        if (defect == null || defect.IsDeleted)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        if (!CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");

        var run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
        if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权修改该自动化运行记录");
        if (!CanAutomationRunContinue(run))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "运行记录已结束或失败，不能提交完成结果"));
        if (!IsAutomationRunClaimedDefect(run, defect.Id))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "只能完成当前运行记录已领取且未终止的缺陷"));

        var commitRequest = new SubmitAutomationCommitInfoRequest
        {
            RunId = request.RunId,
            CommitSha = request.CommitSha,
            ShortSha = request.ShortSha,
            CommitMessage = request.CommitMessage,
            CommitUrl = request.CommitUrl,
            Repository = request.Repository,
            Branch = request.Branch,
            PullRequestNumber = request.PullRequestNumber,
            PullRequestUrl = request.PullRequestUrl,
            PreviewUrl = request.PreviewUrl,
            VisualReportUrl = request.VisualReportUrl,
            Resolution = request.Resolution,
            AgentName = request.AgentName,
        };

        var commitResult = await ApplyAutomationCommitInfoAsync(defect, commitRequest, ct, run);
        if (commitResult.Error != null)
            return commitResult.Error;

        var fixResult = await ApplyAutomationFixStatusAsync(
            defect,
            new AutomationFixStatusRequest
            {
                RunId = request.RunId,
                Resolution = request.Resolution,
                AgentName = request.AgentName,
            },
            ct,
            run);
        if (fixResult.Error != null)
            return fixResult.Error;

        var completionComment = BuildCompletionEvidenceComment(request, commitResult.ShortSha);
        if (!string.IsNullOrWhiteSpace(request.CompletionComment))
            completionComment = $"{request.CompletionComment.Trim()}\n\n{completionComment}";
        var message = await InsertAutomationCommentAsync(
            defect,
            request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value ?? "AI Agent",
            completionComment,
            ct);
        var messageId = message.Id;

        return Ok(ApiResponse<object>.Ok(new
        {
            success = true,
            protocol = BuildAutomationWorkflowProtocolPayload(),
            defectId = defect.Id,
            commitSha = commitResult.CommitSha,
            shortSha = commitResult.ShortSha,
            messageId,
            run = fixResult.Run == null ? null : BuildAutomationRunDto(fixResult.Run),
            next = new
            {
                method = "POST",
                url = "/api/defect-agent/agent/workflow/start-next",
                body = new { runId = fixResult.Run?.Id ?? request.RunId },
            },
            acceptance = new
            {
                updateCenterRelation = "commit-id",
                publishState = "waiting_publish",
                visualAcceptance = "run-after-production-publish",
                requiredEvidence = new[] { "commit", "validation-report" },
                pullRequest = "subject-to-repository-rules-and-user-authorization",
            },
        }));
    }

    /// <summary>
    /// [自动化工作流] 阻塞当前缺陷：记录失败/重量级原因，可选写评论，并默认停止本轮运行。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/workflow/block")]
    public async Task<IActionResult> BlockAutomationWorkflow(
        [FromBody] BlockDefectAutomationWorkflowRequest request,
        CancellationToken ct)
    {
        request ??= new BlockDefectAutomationWorkflowRequest();
        if (string.IsNullOrWhiteSpace(request.RunId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "runId 不能为空"));

        var run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
        if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权修改该自动化运行记录");

        var defectId = string.IsNullOrWhiteSpace(request.DefectId)
            ? run.CurrentDefectId
            : request.DefectId.Trim();
        if (string.IsNullOrWhiteSpace(defectId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "defectId 不能为空"));

        var defect = await FindDefectByIdOrNoAsync(defectId, ct);
        if (defect != null && !CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");

        string? messageId = null;
        if (defect != null && !string.IsNullOrWhiteSpace(request.Comment))
        {
            var message = await InsertAutomationCommentAsync(
                defect,
                request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value ?? "AI Agent",
                request.Comment,
                ct);
            messageId = message.Id;
        }

        if (defect != null)
        {
            var stateSnapshot = DefectSubmissionPersistence.StateSnapshot(defect);
            defect.Status = DefectStatus.Awaiting;
            defect.VerifyFailReason = request.FailureReason?.Trim();
            defect.ReporterUnread = true;
            defect.UpdatedAt = DateTime.UtcNow;
            var persisted = await DefectSubmissionPersistence.UpdateStateAsync(_db.DefectReports, stateSnapshot,
                Builders<DefectReport>.Update.Set(x => x.Status, defect.Status)
                .Set(x => x.VerifyFailReason, defect.VerifyFailReason)
                .Set(x => x.ReporterUnread, defect.ReporterUnread)
                .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
            if (persisted == null)
                return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
            defect = persisted;
        }

        MarkRunItemFailed(run, defect, defect?.Id ?? defectId, request.FailureReason, request.FailurePhase);
        if (request.StopRun)
        {
            run.Status = DefectAutomationRunStatus.Failed;
            run.CompletedAt ??= DateTime.UtcNow;
            run.UpdatedAt = DateTime.UtcNow;
        }
        await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            success = true,
            protocol = BuildAutomationWorkflowProtocolPayload(),
            run = BuildAutomationRunDto(run),
            messageId,
            nextAction = request.StopRun ? "wait-human" : "start-next",
        }));
    }

    /// <summary>
    /// [自动化] 给单条缺陷发表评论。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/defects/{id}/comments")]
    public async Task<IActionResult> PostAutomationComment(string id, [FromBody] AutomationCommentRequest request, CancellationToken ct)
    {
        request ??= new AutomationCommentRequest();
        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null || defect.IsDeleted)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        if (!CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");
        if (string.IsNullOrWhiteSpace(request.Content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "评论内容不能为空"));

        DefectAutomationRun? run = null;
        if (!string.IsNullOrWhiteSpace(request.RunId))
        {
            run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
            if (run == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在"));
            if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
                return AutomationForbidden("无权修改该自动化运行记录");
        }

        var agentName = request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value ?? "AI Agent";
        var message = await InsertAutomationCommentAsync(defect, agentName, request.Content, ct);

        if (run != null)
        {
            MarkRunItemCommented(run, defect);
            await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);
        }

        return Ok(ApiResponse<object>.Ok(new { success = true, messageId = message.Id }));
    }

    /// <summary>
    /// [自动化] 回写修复提交信息。更新中心通过该 trace 自动关联缺陷。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/defects/{id}/commit-info")]
    public async Task<IActionResult> SubmitAutomationCommitInfo(string id, [FromBody] SubmitAutomationCommitInfoRequest request, CancellationToken ct)
    {
        request ??= new SubmitAutomationCommitInfoRequest();
        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null || defect.IsDeleted)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        if (!CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");

        var result = await ApplyAutomationCommitInfoAsync(defect, request, ct);
        if (result.Error != null)
            return result.Error;

        return Ok(ApiResponse<object>.Ok(new
        {
            success = true,
            defectId = defect.Id,
            commitSha = result.CommitSha,
            shortSha = result.ShortSha,
            structuredKey = CommitInfoStructuredKey,
        }));
    }

    /// <summary>
    /// [自动化] 标记缺陷已修复。正式发布后的用户通知由发布验收链路触发。
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("agent/defects/{id}/fix-status")]
    public async Task<IActionResult> UpdateAutomationFixStatus(string id, [FromBody] AutomationFixStatusRequest request, CancellationToken ct)
    {
        request ??= new AutomationFixStatusRequest();
        var defect = await FindDefectByIdOrNoAsync(id, ct);
        if (defect == null || defect.IsDeleted)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));
        if (!CanAutomationAccessDefect(defect, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
            return AutomationForbidden("无权处理该缺陷");

        var result = await ApplyAutomationFixStatusAsync(defect, request, ct);
        if (result.Error != null)
            return result.Error;

        return Ok(ApiResponse<object>.Ok(new { success = true, defectId = defect.Id, status = DefectStatus.Resolved }));
    }

    /// <summary>
    /// [开放平台] 外部 Agent 提交修复报告
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("share/view/{token}/report")]
    public async Task<IActionResult> SubmitFixReport(string token, [FromBody] SubmitDefectFixReportRequest request)
    {
        var startedAt = DateTime.UtcNow;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var appId = User.FindFirst("appId")?.Value ?? "unknown";
        var appName = User.FindFirst("appName")?.Value;
        var boundUserId = User.FindFirst("boundUserId")?.Value;

        var share = await _db.DefectShareLinks
            .Find(x => x.Token == token && !x.IsRevoked)
            .FirstOrDefaultAsync(CancellationToken.None);

        if (share == null)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 404, "DOCUMENT_NOT_FOUND", boundUserId);
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在或已撤销"));
        }

        if (share.ExpiresAt < DateTime.UtcNow)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 410, "SHARE_EXPIRED", boundUserId);
            return StatusCode(410, ApiResponse<object>.Fail(ErrorCodes.SHARE_EXPIRED, "分享链接已过期"));
        }

        if (request.Items == null || request.Items.Count == 0)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 400, "INVALID_FORMAT", boundUserId);
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "报告条目不能为空"));
        }

        // 获取分享范围内的有效缺陷 ID
        HashSet<string> validDefectIds;
        if (share.ShareScope == DefectShareScopeType.Project)
        {
            var projectDefects = await _db.DefectReports
                .Find(x => x.ProjectId == share.ProjectId && !x.IsDeleted)
                .Project(x => x.Id)
                .ToListAsync(CancellationToken.None);
            validDefectIds = new HashSet<string>(projectDefects);
        }
        else
        {
            validDefectIds = new HashSet<string>(share.DefectIds);
        }

        // 验证所有条目的缺陷 ID 在范围内
        var invalidIds = request.Items.Where(i => !validDefectIds.Contains(i.DefectId)).Select(i => i.DefectId).ToList();
        if (invalidIds.Count > 0)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 400, "INVALID_FORMAT", boundUserId);
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"以下缺陷 ID 不在分享范围内: {string.Join(", ", invalidIds)}"));
        }

        // 查询缺陷信息用于冗余
        var defectIds = request.Items.Select(i => i.DefectId).ToList();
        var defects = await _db.DefectReports
            .Find(x => defectIds.Contains(x.Id))
            .ToListAsync(CancellationToken.None);
        var defectMap = defects.ToDictionary(d => d.Id);

        var report = new DefectFixReport
        {
            ShareLinkId = share.Id,
            ShareToken = share.Token,
            AgentName = request.AgentName?.Trim() ?? appName,
            AgentIdentifier = appId,
            IpAddress = HttpContext.Connection.RemoteIpAddress?.ToString(),
            UserAgent = Request.Headers.UserAgent.ToString(),
            Items = request.Items.Select(i => new DefectFixReportItem
            {
                DefectId = i.DefectId,
                DefectNo = defectMap.GetValueOrDefault(i.DefectId)?.DefectNo,
                DefectTitle = defectMap.GetValueOrDefault(i.DefectId)?.Title,
                ConfidenceScore = Math.Clamp(i.ConfidenceScore, 0, 100),
                Analysis = i.Analysis?.Trim(),
                FixSuggestion = i.FixSuggestion?.Trim(),
                CommitSha = NormalizeCommitSha(i.CommitSha),
                ShortSha = ResolveShortSha(i.CommitSha, i.ShortSha),
                CommitMessage = i.CommitMessage?.Trim(),
                CommitUrl = i.CommitUrl?.Trim(),
                Repository = i.Repository?.Trim(),
                Branch = i.Branch?.Trim(),
                PullRequestNumber = i.PullRequestNumber,
                PullRequestUrl = i.PullRequestUrl?.Trim(),
                PreviewUrl = i.PreviewUrl?.Trim(),
                VisualReportUrl = i.VisualReportUrl?.Trim(),
            }).ToList(),
        };

        await _db.DefectFixReports.InsertOneAsync(report, cancellationToken: CancellationToken.None);
        await UpsertResolutionTracesAsync(report, share, CancellationToken.None);

        // 创建通知
        var notification = new AdminNotification
        {
            Key = $"defect-fix-report:{report.Id}",
            TargetUserId = share.CreatedBy,
            Title = "收到缺陷分析报告",
            Message = $"外部 Agent「{report.AgentName ?? "未知"}」提交了 {report.Items.Count} 个缺陷的分析报告",
            Level = "info",
            ActionLabel = "查看报告",
            ActionUrl = $"/defect-agent?shareId={share.Id}",
            ActionKind = "navigate",
            Source = "defect-agent",
            ExpiresAt = DateTime.UtcNow.AddDays(7),
        };
        await _db.AdminNotifications.InsertOneAsync(notification, cancellationToken: CancellationToken.None);
        _adminPushDispatchSignal.NotifyPending();

        _logger.LogInformation("[{AppKey}] Fix report submitted: {ReportId} for share {Token}, {Count} items, appId={AppId}",
            AppKey, report.Id, token, report.Items.Count, appId);

        await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 200, null, boundUserId);

        return Ok(ApiResponse<object>.Ok(new { reportId = report.Id, itemCount = report.Items.Count }));
    }

    private async Task UpsertResolutionTracesAsync(DefectFixReport report, DefectShareLink share, CancellationToken ct)
    {
        foreach (var item in report.Items)
        {
            var commitSha = NormalizeCommitSha(item.CommitSha);
            if (string.IsNullOrWhiteSpace(commitSha))
                continue;

            var now = DateTime.UtcNow;
            var filter = Builders<DefectResolutionTrace>.Filter.And(
                Builders<DefectResolutionTrace>.Filter.Eq(x => x.DefectId, item.DefectId),
                Builders<DefectResolutionTrace>.Filter.Eq(x => x.CommitSha, commitSha));
            var update = Builders<DefectResolutionTrace>.Update
                .SetOnInsert(x => x.Id, Guid.NewGuid().ToString("N"))
                .SetOnInsert(x => x.CreatedAt, now)
                .Set(x => x.DefectId, item.DefectId)
                .Set(x => x.DefectNo, item.DefectNo)
                .Set(x => x.DefectTitle, item.DefectTitle)
                .Set(x => x.FixReportId, report.Id)
                .Set(x => x.ShareLinkId, share.Id)
                .Set(x => x.ShareToken, share.Token)
                .Set(x => x.AgentName, report.AgentName)
                .Set(x => x.AgentIdentifier, report.AgentIdentifier)
                .Set(x => x.Repository, item.Repository)
                .Set(x => x.Branch, item.Branch)
                .Set(x => x.PullRequestNumber, item.PullRequestNumber)
                .Set(x => x.PullRequestUrl, item.PullRequestUrl)
                .Set(x => x.CommitSha, commitSha)
                .Set(x => x.ShortSha, ResolveShortSha(commitSha, item.ShortSha))
                .Set(x => x.CommitMessage, item.CommitMessage)
                .Set(x => x.CommitUrl, item.CommitUrl)
                .Set(x => x.PreviewUrl, item.PreviewUrl)
                .Set(x => x.VisualReportUrl, item.VisualReportUrl)
                .Set(x => x.RiskLevel, DefectResolutionRiskLevel.Light)
                .Set(x => x.FixStatus, string.IsNullOrWhiteSpace(item.VisualReportUrl)
                    ? DefectResolutionFixStatus.Fixed
                    : DefectResolutionFixStatus.PreviewVerified)
                .Set(x => x.PublishStatus, DefectResolutionPublishStatus.Unknown)
                .Set(x => x.UpdatedAt, now);

            await _db.DefectResolutionTraces.UpdateOneAsync(
                filter,
                update,
                new UpdateOptions { IsUpsert = true },
                ct);
        }
    }

    private async Task<DefectAutomationRun> CreateAutomationRunAsync(
        StartDefectAutomationRunRequest request,
        string userId,
        CancellationToken ct)
    {
        var keyId = User.FindFirst("agentApiKeyId")?.Value;
        AgentApiKey? currentKey = null;
        if (!string.IsNullOrWhiteSpace(keyId))
            currentKey = await _db.AgentApiKeys.Find(x => x.Id == keyId).FirstOrDefaultAsync(ct);

        var now = DateTime.UtcNow;
        var run = new DefectAutomationRun
        {
            ConnectorType = DefectSourceConnectorType.MapDefectAgent,
            Domain = ResolveBaseUrl(),
            AgentApiKeyId = currentKey?.Id ?? keyId,
            AgentApiKeyName = currentKey?.Name ?? User.FindFirst("appName")?.Value,
            RequiredScope = AgentFixScope,
            TriggerType = string.IsNullOrWhiteSpace(request.TriggerType)
                ? DefectAutomationTriggerType.Manual
                : request.TriggerType.Trim(),
            ProjectId = request.ProjectId?.Trim(),
            TeamId = request.TeamId?.Trim(),
            StatusFilter = request.Status?.Trim(),
            Status = DefectAutomationRunStatus.Running,
            CreatedBy = userId,
            CreatedByName = GetUsername() ?? User.FindFirst("appName")?.Value,
            StartedAt = now,
            CreatedAt = now,
            UpdatedAt = now,
        };

        await _db.DefectAutomationRuns.InsertOneAsync(run, cancellationToken: ct);
        return run;
    }

    private async Task<AutomationNextDefectResult> ClaimNextAutomationDefectAsync(
        string? projectId,
        string? teamId,
        string? status,
        string? defectId,
        DefectAutomationRun? run,
        string userId,
        bool hasManagePermission,
        bool isAiAccessRequest,
        CancellationToken ct)
    {
        var statuses = string.IsNullOrWhiteSpace(status)
            ? new[] { DefectStatus.Submitted, DefectStatus.Assigned, DefectStatus.Processing }
            : status.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        var builder = Builders<DefectReport>.Filter;
        var filter = builder.Eq(x => x.IsDeleted, false) & builder.In(x => x.Status, statuses);
        var excludedDefectIds = BuildRunExcludedDefectIds(run);
        if (excludedDefectIds.Count > 0)
            filter &= builder.Nin(x => x.Id, excludedDefectIds);
        if (!string.IsNullOrWhiteSpace(projectId))
            filter &= builder.Eq(x => x.ProjectId, projectId.Trim());
        if (!string.IsNullOrWhiteSpace(teamId))
            filter &= builder.Eq(x => x.TeamId, teamId.Trim());
        if (!string.IsNullOrWhiteSpace(defectId))
        {
            var target = defectId.Trim();
            filter &= builder.Or(
                builder.Eq(x => x.Id, target),
                builder.Eq(x => x.DefectNo, target));
        }
        if (!hasManagePermission && !isAiAccessRequest)
        {
            filter &= builder.Or(
                builder.Eq(x => x.AssigneeId, userId),
                builder.Eq(x => x.AssigneeId, null),
                builder.Eq(x => x.AssigneeId, string.Empty));
        }

        var defect = await _db.DefectReports
            .Find(filter)
            .SortBy(x => x.CreatedAt)
            .FirstOrDefaultAsync(ct);

        if (defect == null)
        {
            if (run != null)
            {
                MarkRunCompletedIfNoNext(run);
                await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);
            }

            return new AutomationNextDefectResult
            {
                HasNext = false,
                Run = run,
                Defect = null,
                DefectPayload = null,
                Endpoints = BuildAutomationWorkflowEndpoints(null),
            };
        }

        if (run != null)
        {
            MarkRunItemFetched(run, defect);
            await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);
        }

        var messages = await _db.DefectMessages
            .Find(x => x.DefectId == defect.Id)
            .SortBy(x => x.Seq)
            .ToListAsync(ct);
        var msgByDefect = messages
            .GroupBy(m => m.DefectId)
            .ToDictionary(g => g.Key, g => g.ToList());

        return new AutomationNextDefectResult
        {
            HasNext = true,
            Run = run,
            Defect = defect,
            DefectPayload = BuildAgentDefectPayload(defect, msgByDefect),
            Endpoints = BuildAutomationWorkflowEndpoints(defect),
        };
    }

    private static object BuildAutomationWorkflowEndpoints(DefectReport? defect)
        => new
        {
            workflowStartNext = "/api/defect-agent/agent/workflow/start-next",
            workflowComplete = "/api/defect-agent/agent/workflow/complete",
            workflowBlock = "/api/defect-agent/agent/workflow/block",
            comments = defect == null ? null : $"/api/defect-agent/agent/defects/{defect.Id}/comments",
            commitInfo = defect == null ? null : $"/api/defect-agent/agent/defects/{defect.Id}/commit-info",
            fixStatus = defect == null ? null : $"/api/defect-agent/agent/defects/{defect.Id}/fix-status",
        };

    private static object BuildAutomationWorkflowProtocolPayload()
        => new
        {
            version = "defect-agent-workflow.v1",
            purpose = "把运行记录、领取缺陷、完成回写、阻塞记录这些机械编排下沉到后端工作流端点",
            endpoints = new
            {
                startNext = "/api/defect-agent/agent/workflow/start-next",
                complete = "/api/defect-agent/agent/workflow/complete",
                block = "/api/defect-agent/agent/workflow/block",
            },
            agentResponsibilities = new[]
            {
                "理解缺陷和上下文",
                "评论修复计划",
                "判断是否轻量修复",
                "修改代码并完成自测",
                "按仓库规则和用户授权提交中文 commit 与 PR",
                "把 PR、commit 和验收信息填入 complete 或把阻塞原因填入 block",
            },
            serverResponsibilities = new[]
            {
                "创建和维护 run",
                "一次只领取一个缺陷",
                "记录失败和阻塞",
                "统一回写 PR 和 commit 信息",
                "写入 defect_resolution_traces",
                "把缺陷标记为已修复",
                "在完成和正式验收阶段写入证据评论",
            },
        };

    private static object? BuildAutomationAgentTaskPayload(DefectReport? defect, DefectAutomationRun run)
    {
        if (defect == null)
            return null;

        return new
        {
            runId = run.Id,
            defectId = defect.Id,
            defectNo = defect.DefectNo,
            title = defect.Title,
            phase = "agent-analysis-and-fix",
            diagnostics = new
            {
                method = "GET",
                url = $"/api/defect-agent/agent/defects/{defect.Id}/diagnostics",
                requiredScope = AgentFixScope,
                rule = "先读取关联任务终态；SSE 200 不算成功。接口只提供本缺陷关联的报告人任务，不要求扩大业务应用权限。",
            },
            lightweightCriteria = BuildAutomationLightweightCriteria(),
            completeWith = new
            {
                method = "POST",
                url = "/api/defect-agent/agent/workflow/complete",
                required = new[]
                {
                    "runId",
                    "defectId",
                    "commitSha",
                    "commitMessage",
                    "branch",
                    "resolution",
                },
            },
            blockWith = new
            {
                method = "POST",
                url = "/api/defect-agent/agent/workflow/block",
                required = new[]
                {
                    "runId",
                    "defectId",
                    "failureReason",
                    "failurePhase",
                },
            },
        };
    }

    private async Task<DefectMessage> InsertAutomationCommentAsync(
        DefectReport defect,
        string agentName,
        string content,
        CancellationToken ct)
    {
        var maxSeq = await _db.DefectMessages
            .Find(x => x.DefectId == defect.Id)
            .SortByDescending(x => x.Seq)
            .Project(x => x.Seq)
            .FirstOrDefaultAsync(ct);

        var message = new DefectMessage
        {
            Id = Guid.NewGuid().ToString("N"),
            DefectId = defect.Id,
            Seq = maxSeq + 1,
            Role = DefectMessageRole.User,
            UserName = agentName,
            Content = content.Trim(),
            Source = DefectMessageSource.Ai,
            AgentName = agentName,
            CreatedAt = DateTime.UtcNow
        };
        await _db.DefectMessages.InsertOneAsync(message, cancellationToken: ct);
        await _db.DefectReports.UpdateOneAsync(
            x => x.Id == defect.Id,
            Builders<DefectReport>.Update
                .Set(x => x.ReporterUnread, true)
                .Set(x => x.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);
        return message;
    }

    private async Task<AutomationCommitApplyResult> ApplyAutomationCommitInfoAsync(
        DefectReport defect,
        SubmitAutomationCommitInfoRequest request,
        CancellationToken ct,
        DefectAutomationRun? prevalidatedRun = null)
    {
        var commitSha = NormalizeCommitSha(request.CommitSha);
        if (string.IsNullOrWhiteSpace(commitSha))
        {
            return new AutomationCommitApplyResult
            {
                Error = BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "commitSha 不能为空")),
            };
        }

        DefectAutomationRun? run = prevalidatedRun;
        if (!string.IsNullOrWhiteSpace(request.RunId))
        {
            if (run == null)
            {
                run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
                if (run == null)
                {
                    return new AutomationCommitApplyResult
                    {
                        Error = NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在")),
                    };
                }
                if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
                {
                    return new AutomationCommitApplyResult
                    {
                        Error = AutomationForbidden("无权修改该自动化运行记录"),
                    };
                }
            }
        }

        var now = DateTime.UtcNow;
        var structured = MergeAutomationCommitStructuredData(defect.StructuredData, request);
        await _db.DefectReports.UpdateOneAsync(
            x => x.Id == defect.Id,
            Builders<DefectReport>.Update
                .Set(x => x.StructuredData, structured)
                .Inc(x => x.EditRevision, 1)
                .Set(x => x.Resolution, string.IsNullOrWhiteSpace(request.Resolution) ? defect.Resolution : request.Resolution.Trim())
                .Set(x => x.UpdatedAt, now),
            cancellationToken: ct);

        await UpsertResolutionTraceAsync(
            defect,
            new AutomationCommitTraceInput
            {
                AgentName = request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value,
                AgentIdentifier = ResolveAutomationAgentIdentifier(
                    User.FindFirst("agentApiKeyId")?.Value,
                    User.FindFirst("appId")?.Value),
                Repository = request.Repository?.Trim(),
                Branch = request.Branch?.Trim(),
                PullRequestNumber = request.PullRequestNumber,
                PullRequestUrl = request.PullRequestUrl?.Trim(),
                CommitSha = commitSha,
                ShortSha = ResolveShortSha(commitSha, request.ShortSha),
                CommitMessage = request.CommitMessage?.Trim(),
                CommitUrl = request.CommitUrl?.Trim(),
                PreviewUrl = request.PreviewUrl?.Trim(),
                VisualReportUrl = request.VisualReportUrl?.Trim(),
            },
            ct);

        if (run != null)
        {
            MarkRunItemCommitWritten(run, defect, request, commitSha);
            await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);
        }

        return new AutomationCommitApplyResult
        {
            Run = run,
            CommitSha = commitSha,
            ShortSha = ResolveShortSha(commitSha, request.ShortSha),
        };
    }

    private async Task<AutomationFixApplyResult> ApplyAutomationFixStatusAsync(
        DefectReport defect,
        AutomationFixStatusRequest request,
        CancellationToken ct,
        DefectAutomationRun? prevalidatedRun = null)
    {
        DefectAutomationRun? run = prevalidatedRun;
        if (!string.IsNullOrWhiteSpace(request.RunId))
        {
            if (run == null)
            {
                run = await _db.DefectAutomationRuns.Find(x => x.Id == request.RunId.Trim()).FirstOrDefaultAsync(ct);
                if (run == null)
                {
                    return new AutomationFixApplyResult
                    {
                        Error = NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "运行记录不存在")),
                    };
                }
                if (!CanAutomationAccessRun(run, GetUserId(), HasManagePermission(), IsAiAccessRequest()))
                {
                    return new AutomationFixApplyResult
                    {
                        Error = AutomationForbidden("无权修改该自动化运行记录"),
                    };
                }
            }
        }

        var resolvedByAgent = request.AgentName?.Trim() ?? User.FindFirst("appName")?.Value ?? "AI Agent";
        var resolution = request.Resolution?.Trim() ?? "AI Agent 自动修复，等待发布验收";
        var update = Builders<DefectReport>.Update
            .Set(x => x.Status, DefectStatus.Resolved)
            .Inc(x => x.EditRevision, 1)
            .Set(x => x.Resolution, resolution)
            .Set(x => x.ResolvedAt, DateTime.UtcNow)
            .Set(x => x.IsAiResolved, true)
            .Set(x => x.ResolvedByAgentName, resolvedByAgent)
            .Set(x => x.ResolvedByName, resolvedByAgent)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);

        await _db.DefectReports.UpdateOneAsync(x => x.Id == defect.Id, update, cancellationToken: ct);

        defect.Status = DefectStatus.Resolved;
        defect.Resolution = resolution;
        _ = _webhookService.NotifyAsync(defect, DefectEventType.Resolved);

        if (run != null)
        {
            MarkRunItemFixed(run, defect);
            await _db.DefectAutomationRuns.ReplaceOneAsync(x => x.Id == run.Id, run, cancellationToken: ct);
        }

        return new AutomationFixApplyResult { Run = run };
    }

    private sealed class AutomationNextDefectResult
    {
        public bool HasNext { get; set; }
        public DefectAutomationRun? Run { get; set; }
        public DefectReport? Defect { get; set; }
        public object? DefectPayload { get; set; }
        public object? Endpoints { get; set; }
    }

    private sealed class AutomationCommitApplyResult
    {
        public IActionResult? Error { get; set; }
        public DefectAutomationRun? Run { get; set; }
        public string? CommitSha { get; set; }
        public string? ShortSha { get; set; }
    }

    private sealed class AutomationFixApplyResult
    {
        public IActionResult? Error { get; set; }
        public DefectAutomationRun? Run { get; set; }
    }

    private static DefectAutomationRunItem EnsureRunItem(DefectAutomationRun run, DefectReport? defect, string defectId)
    {
        var item = run.Items.FirstOrDefault(x => x.DefectId == defectId);
        if (item != null)
            return item;

        item = new DefectAutomationRunItem
        {
            DefectId = defectId,
            DefectNo = defect?.DefectNo,
            DefectTitle = defect?.Title,
            Status = DefectAutomationRunItemStatus.Fetched,
            StartedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow,
        };
        run.Items.Add(item);
        return item;
    }

    private static object BuildAutomationKeyDto(AgentApiKey key)
        => new
        {
            key.Id,
            key.Name,
            key.Description,
            key.KeyPrefix,
            key.Scopes,
            key.IsActive,
            key.CreatedAt,
            key.ExpiresAt,
            key.LastUsedAt,
            key.TotalRequests,
        };

    private static object BuildAutomationAuthorizationDto(AgentApiKey key, DateTime now)
        => new
        {
            key.Id,
            key.Name,
            key.Description,
            key.KeyPrefix,
            key.Scopes,
            key.IsActive,
            key.CreatedAt,
            key.ExpiresAt,
            neverExpires = key.ExpiresAt == null,
            key.LastUsedAt,
            key.TotalRequests,
            key.RevokedAt,
            canUse = CanReuseAutomationKey(key, now),
            status = key.RevokedAt.HasValue || !key.IsActive
                ? "revoked"
                : key.ExpiresAt.HasValue && key.ExpiresAt <= now
                    ? "expired"
                    : CanReuseAutomationKey(key, now)
                        ? "active"
                        : "invalid",
        };

    private static object BuildAutomationRunDto(DefectAutomationRun run)
        => new
        {
            run.Id,
            run.Domain,
            run.AgentApiKeyId,
            run.AgentApiKeyName,
            run.RequiredScope,
            run.TriggerType,
            run.ProjectId,
            run.TeamId,
            run.StatusFilter,
            run.Status,
            run.CurrentDefectId,
            run.CurrentDefectNo,
            run.CurrentDefectTitle,
            run.TotalFetched,
            run.TotalFixed,
            run.TotalFailed,
            run.LastFailureReason,
            run.LastFailurePhase,
            run.StartedAt,
            run.CompletedAt,
            run.CreatedAt,
            run.UpdatedAt,
            items = run.Items
                .OrderByDescending(x => x.UpdatedAt)
                .Take(10)
                .Select(x => new
                {
                    x.DefectId,
                    x.DefectNo,
                    x.DefectTitle,
                    x.Status,
                    x.Attempts,
                    x.CommitSha,
                    x.ShortSha,
                    x.CommitMessage,
                    x.Branch,
                    x.PreviewUrl,
                    x.VisualReportUrl,
                    x.FailureReason,
                    x.FailurePhase,
                    x.StartedAt,
                    x.CompletedAt,
                    x.UpdatedAt,
                })
                .ToList(),
        };

    internal static string BuildMcpDailyPlan(string domain, string? projectId, string? teamId, string status)
    {
        var filters = System.Text.Json.JsonSerializer.Serialize(new { projectId, teamId, status });
        return $"read {domain.TrimEnd('/')}/api/official-skills/{DefectResolveSkillName}/SKILL.md\n用已连接的 MAP MCP 执行每日缺陷修复，范围 {filters}";
    }

    private object BuildAutomationCopyTemplate(string? plaintextKey, string? projectId, string? teamId, string? status)
    {
        var domain = ResolveBaseUrl();
        var statusFilter = string.IsNullOrWhiteSpace(status)
            ? $"{DefectStatus.Submitted},{DefectStatus.Assigned},{DefectStatus.Processing}"
            : status.Trim();
        if (string.IsNullOrWhiteSpace(plaintextKey))
        {
            var plan = BuildMcpDailyPlan(Request.ResolveExternalBaseUrl(), projectId, teamId, statusFilter);
            return new { domain, requiredScope = AgentFixScope, projectId, teamId, status = statusFilter,
                skill = DefectResolveSkillName, command = plan, dailyPlan = plan };
        }
        return new
        {
            domain,
            key = plaintextKey,
            requiredScope = AgentFixScope,
            suggestedKeyName = SuggestedAutomationKeyName,
            expires = "never",
            projectId,
            teamId,
            status = statusFilter,
            skill = "ai-defect-resolve",
            command = $"/ai-defect-resolve domain={domain} K={plaintextKey} status={statusFilter}",
            dailyPlan = BuildAutomationDailyPlanText(domain, plaintextKey, projectId, teamId, statusFilter),
        };
    }

    internal static string BuildAutomationDailyPlanText(string domain, string key, string? projectId, string? teamId, string? status)
    {
        var statusFilter = string.IsNullOrWhiteSpace(status)
            ? $"{DefectStatus.Submitted},{DefectStatus.Assigned},{DefectStatus.Processing}"
            : status.Trim();
        var lines = new List<string>
        {
            "每日缺陷自动修复计划（Codex 自动化任务提示词）",
            "",
            "请使用项目内置 ai-defect-resolve 技能执行缺陷自动修复闭环。",
            "",
            "连接配置：",
            $"domain: {domain}",
            $"K: {key}",
            $"scope: {AgentFixScope}",
            $"status: {statusFilter}",
        };
        if (!string.IsNullOrWhiteSpace(projectId)) lines.Add($"projectId: {projectId.Trim()}");
        if (!string.IsNullOrWhiteSpace(teamId)) lines.Add($"teamId: {teamId.Trim()}");
        lines.Add("");
        lines.Add("执行边界：");
        lines.Add("- 正式缺陷系统 domain 负责拉取真实缺陷、评论、回写 commit/PR/validation-report 和通知；测试或预览环境只负责修复验证与视觉验收。");
        lines.Add("- 不要从测试环境领取正式缺陷，也不要把测试环境数据库中的演练缺陷当成正式闭环结果。");
        lines.Add("- 不要把 PR 已创建当成完成；只有 workflow/complete 写回 commit 后，单缺陷修复阶段才算结束。");
        lines.Add("- 不要把正式发布前的缺陷通知给提交人；只有 published-pending 返回 trace、验收报告归档并回写 validation-report 后，才能发送通知。");
        lines.Add("- 发布后验收必须拆成两轴：functionalVerdict 只判断用户可见功能，evidenceStatus 只判断更新中心 commit 行、关联弹窗、报告和截图是否齐全。");
        lines.Add("- 禁止因更新中心只显示最近一周、目标 commit 越窗、预览下线、弹窗或截图取证失败，把已经通过的功能验收降为 fail；这些情况应标记 evidenceStatus=partial/blocked 并记录兜底证据。");
        lines.Add("- validation-report 映射：功能通过且证据完整用 pass；功能通过但证据不完整用 conditional，消息以“功能验收通过；闭环证据不完整”开头；只有功能仍失败、出现回归或缺少关键功能验证时才用 fail 和“需要继续改进”。");
        lines.Add("- 知识库归档 reportVerdict 只允许 pass、conditional、fail；功能核验为 invalid 时先用 reportVerdict=conditional 归档并在正文证明缺陷陈述不成立，归档成功后正式 validation-report.verdict 再用 invalid。");
        lines.Add("- conditional 回调必须填写 message，分别说明功能结论、闭环证据状态以及限制或缺口；缺少 message 时后端会拒绝通知。");
        lines.Add("- 不要把 K 写入 commit、报告、截图、Slack 或缺陷评论；每日输出只能写 keyId/keyName，不写明文 K。");
        lines.Add("");
        lines.Add("启动前自检：");
        lines.Add("1. 如果仓库存在 scripts/defect-automation-probe.mjs，先运行 `DEFECT_AGENT_DOMAIN=<domain> DEFECT_AGENT_KEY=<K> node scripts/defect-automation-probe.mjs --safe`。");
        lines.Add("2. 自检必须证明 connector 返回 200、requiredScope 为 defect-agent:use、workflow.version 为 defect-agent-workflow.v1。");
        lines.Add("3. 如果自检失败，只输出失败原因并停止，不要领取缺陷。");
        lines.Add("");
        lines.Add("执行顺序：");
        lines.Add("1. 调用 GET /api/defect-agent/agent/connector 校验 domain 与 K。");
        lines.Add("2. 调用 POST /api/defect-agent/agent/workflow/start-next 创建或复用运行记录，并领取一条缺陷。");
        lines.Add("3. 智能体只负责理解缺陷、评论计划、判断轻量、改代码、验证并提交中文 commit。");
        lines.Add("4. 轻量修复完成后调用 POST /api/defect-agent/agent/workflow/complete，一次性回写 commit、写入 defect_resolution_traces、标记缺陷已修复。");
        lines.Add("5. 重量级、无法自测、涉及破坏性变更或需要产品确认时，评论阻塞原因，调用 POST /api/defect-agent/agent/workflow/block，并停止当前运行。");
        lines.Add("6. complete 返回下一次 start-next 入参；继续调用 start-next 领取下一条或结束。");
        lines.Add("7. 正式发布后从正式缺陷系统调用 published-pending；在测试或预览环境跑 create-visual-test-to-kb 验证，再把报告归档到“缺陷修复验收报告”，回写正式缺陷系统 validation-report 并通知提交人。");
        lines.Add("");
        lines.Add("无缺陷时：");
        lines.Add("- start-next 返回 hasNext=false 时，本轮正常结束，不创建 PR，不制造测试缺陷。");
        lines.Add("- published-pending 为空时，只报告“无正式发布后待验收通知项”。");
        lines.Add("");
        lines.Add("每日更新要求：列出正式缺陷系统 runId、处理缺陷、处理结果、修复 commit、PR、测试/预览验收地址、正式发布待验收项、验收报告链接、已通知用户和阻塞项。");
        return string.Join("\n", lines);
    }

    internal static bool CanReuseAutomationKey(AgentApiKey? key, DateTime now)
    {
        if (key == null || !key.IsActive || key.RevokedAt.HasValue)
            return false;
        if (!key.Scopes.Contains(AgentFixScope, StringComparer.OrdinalIgnoreCase))
            return false;
        return key.ExpiresAt == null || key.ExpiresAt > now;
    }

    private static ObjectResult AutomationForbidden(string message)
        => new(ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, message))
        {
            StatusCode = StatusCodes.Status403Forbidden,
        };

    internal static bool CanAutomationAccessRun(
        DefectAutomationRun? run,
        string userId,
        bool hasManagePermission,
        bool isAiAccessRequest)
    {
        if (run == null)
            return false;
        if (hasManagePermission || isAiAccessRequest)
            return true;
        return !string.IsNullOrWhiteSpace(userId)
               && string.Equals(run.CreatedBy, userId, StringComparison.Ordinal);
    }

    internal static bool CanAutomationAccessDefect(
        DefectReport? defect,
        string userId,
        bool hasManagePermission,
        bool isAiAccessRequest)
    {
        if (defect == null || defect.IsDeleted)
            return false;
        if (hasManagePermission || isAiAccessRequest)
            return true;
        return !string.IsNullOrWhiteSpace(userId)
               && (string.Equals(defect.AssigneeId, userId, StringComparison.Ordinal)
                   || string.IsNullOrWhiteSpace(defect.AssigneeId));
    }

    internal static bool CanAutomationAccessTrace(
        DefectResolutionTrace? trace,
        string? agentKeyId,
        bool hasManagePermission,
        bool isAiAccessRequest)
    {
        if (trace == null)
            return false;
        if (hasManagePermission || isAiAccessRequest)
            return true;
        return !string.IsNullOrWhiteSpace(agentKeyId)
               && string.Equals(trace.AgentIdentifier, agentKeyId, StringComparison.Ordinal);
    }

    internal static bool CanAutomationRunContinue(DefectAutomationRun? run)
        => run != null && string.Equals(run.Status, DefectAutomationRunStatus.Running, StringComparison.Ordinal);

    internal static bool IsAutomationRunClaimedDefect(DefectAutomationRun? run, string? defectId)
    {
        if (run == null || string.IsNullOrWhiteSpace(defectId))
            return false;
        if (!CanAutomationRunContinue(run))
            return false;
        if (string.Equals(run.CurrentDefectId, defectId, StringComparison.Ordinal))
            return true;

        return run.Items.Any(x =>
            string.Equals(x.DefectId, defectId, StringComparison.Ordinal)
            && x.Status is DefectAutomationRunItemStatus.Fetched
                or DefectAutomationRunItemStatus.Commented
                or DefectAutomationRunItemStatus.CommitWritten);
    }

    private static object BuildAutomationPolicyPayload()
        => new
        {
            batch = new
            {
                mode = "single-defect",
                fetchNextAfter = "workflow-complete",
                skipTerminalItemsInSameRun = true,
                heavyDefectDefaultAction = "fail-current-and-stop-for-human",
            },
            lightweight = new
            {
                maxDiffLines = AutomationMaxDiffLines,
                maxMinutesPerDefect = AutomationMaxMinutesPerDefect,
                requiredCriteria = BuildAutomationLightweightCriteria(),
                forbiddenScopes = new[]
                {
                    "破坏性删除",
                    "数据库迁移",
                    "权限模型重写",
                    "跨服务协议改造",
                    "无法自测的用户关键路径",
                },
            },
            callback = new
            {
                commitInfoRequired = true,
                commitShaPreferred = "full-sha",
                shortShaAccepted = true,
                updateCenterRelation = "defect_resolution_traces",
            },
            publishAcceptance = new
            {
                runOnlyAfterPublish = true,
                pendingEndpoint = "/api/defect-agent/agent/published-pending",
                reportEndpoint = "/api/defect-agent/agent/resolution-traces/{traceId}/validation-report",
                reportMode = "cds",
                folderName = DefectAcceptanceStoreName,
                storeName = DefectAcceptanceStoreName,
                notifyReporterAfterValidation = true,
            },
        };

    internal static IReadOnlyList<string> BuildAutomationLightweightCriteria()
        =>
        [
            $"预计改动不超过 {AutomationMaxDiffLines} 行",
            $"单个缺陷预计 {AutomationMaxMinutesPerDefect} 分钟内能定位并完成主要修复",
            "根因清晰，行为可验证",
            "不涉及破坏性删除、数据库迁移、权限模型重写、跨服务协议改造",
            "能跑通本地测试、集成测试、CDS 预览或浏览器验收中的至少一条",
        ];

    internal static IReadOnlyCollection<string> BuildRunExcludedDefectIds(DefectAutomationRun? run)
    {
        if (run == null || run.Items.Count == 0)
            return Array.Empty<string>();

        return run.Items
            .Where(x => x.Status is DefectAutomationRunItemStatus.Fixed or DefectAutomationRunItemStatus.Failed)
            .Select(x => x.DefectId)
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Distinct(StringComparer.Ordinal)
            .ToList();
    }

    private static void RecomputeRunCounters(DefectAutomationRun run)
    {
        run.TotalFetched = run.Items.Count;
        run.TotalFixed = run.Items.Count(x => x.Status == DefectAutomationRunItemStatus.Fixed);
        run.TotalFailed = run.Items.Count(x => x.Status == DefectAutomationRunItemStatus.Failed);
        run.UpdatedAt = DateTime.UtcNow;
    }

    private static void MarkRunItemFetched(DefectAutomationRun run, DefectReport defect)
    {
        var item = EnsureRunItem(run, defect, defect.Id);
        item.DefectNo = defect.DefectNo;
        item.DefectTitle = defect.Title;
        item.Status = DefectAutomationRunItemStatus.Fetched;
        item.UpdatedAt = DateTime.UtcNow;
        item.CompletedAt = null;
        run.Status = DefectAutomationRunStatus.Running;
        run.CurrentDefectId = defect.Id;
        run.CurrentDefectNo = defect.DefectNo;
        run.CurrentDefectTitle = defect.Title;
        run.LastFailureReason = null;
        run.LastFailurePhase = null;
        RecomputeRunCounters(run);
    }

    private static void MarkRunItemCommented(DefectAutomationRun run, DefectReport defect)
    {
        var item = EnsureRunItem(run, defect, defect.Id);
        item.Status = DefectAutomationRunItemStatus.Commented;
        item.UpdatedAt = DateTime.UtcNow;
        run.Status = DefectAutomationRunStatus.Running;
        run.CurrentDefectId = defect.Id;
        run.CurrentDefectNo = defect.DefectNo;
        run.CurrentDefectTitle = defect.Title;
        RecomputeRunCounters(run);
    }

    private static void MarkRunItemCommitWritten(
        DefectAutomationRun run,
        DefectReport defect,
        SubmitAutomationCommitInfoRequest request,
        string commitSha)
    {
        var item = EnsureRunItem(run, defect, defect.Id);
        item.Status = DefectAutomationRunItemStatus.CommitWritten;
        item.CommitSha = commitSha;
        item.ShortSha = ResolveShortSha(commitSha, request.ShortSha);
        item.CommitMessage = request.CommitMessage?.Trim();
        item.Branch = request.Branch?.Trim();
        item.PullRequestNumber = request.PullRequestNumber;
        item.PullRequestUrl = request.PullRequestUrl?.Trim();
        item.PreviewUrl = request.PreviewUrl?.Trim();
        item.VisualReportUrl = request.VisualReportUrl?.Trim();
        item.UpdatedAt = DateTime.UtcNow;
        run.Status = DefectAutomationRunStatus.Running;
        run.CurrentDefectId = defect.Id;
        run.CurrentDefectNo = defect.DefectNo;
        run.CurrentDefectTitle = defect.Title;
        RecomputeRunCounters(run);
    }

    private static void MarkRunItemFixed(DefectAutomationRun run, DefectReport defect)
    {
        var item = EnsureRunItem(run, defect, defect.Id);
        item.Status = DefectAutomationRunItemStatus.Fixed;
        item.CompletedAt = DateTime.UtcNow;
        item.UpdatedAt = DateTime.UtcNow;
        run.Status = DefectAutomationRunStatus.Running;
        run.CurrentDefectId = null;
        run.CurrentDefectNo = null;
        run.CurrentDefectTitle = null;
        RecomputeRunCounters(run);
    }

    private static void MarkRunItemFailed(
        DefectAutomationRun run,
        DefectReport? defect,
        string defectId,
        string? failureReason,
        string? failurePhase)
    {
        var item = EnsureRunItem(run, defect, defect?.Id ?? defectId);
        item.Status = DefectAutomationRunItemStatus.Failed;
        item.FailureReason = string.IsNullOrWhiteSpace(failureReason) ? "自动化处理失败" : failureReason.Trim();
        item.FailurePhase = string.IsNullOrWhiteSpace(failurePhase) ? null : failurePhase.Trim();
        item.CompletedAt = DateTime.UtcNow;
        item.UpdatedAt = DateTime.UtcNow;
        run.Status = DefectAutomationRunStatus.Running;
        run.CurrentDefectId = null;
        run.CurrentDefectNo = null;
        run.CurrentDefectTitle = null;
        run.LastFailureReason = item.FailureReason;
        run.LastFailurePhase = item.FailurePhase;
        RecomputeRunCounters(run);
    }

    private static void MarkRunCompletedIfNoNext(DefectAutomationRun run)
    {
        run.Status = DefectAutomationRunStatus.Completed;
        run.CurrentDefectId = null;
        run.CurrentDefectNo = null;
        run.CurrentDefectTitle = null;
        run.CompletedAt ??= DateTime.UtcNow;
        RecomputeRunCounters(run);
    }

    internal static string NormalizeValidationVerdict(string? verdict)
    {
        var value = verdict?.Trim().ToLowerInvariant();
        return value is "pass" or "conditional" or "fail" or "invalid" ? value : "pass";
    }

    internal static string? ValidateValidationReportMessage(string verdict, string? message)
    {
        if (verdict == "conditional" && string.IsNullOrWhiteSpace(message))
            return "conditional 验收必须填写 message，分别说明功能结论、闭环证据状态以及限制或缺口";
        return null;
    }

    internal static string BuildValidationNotificationMessage(DefectReport defect, string verdict)
    {
        var title = defect.Title ?? defect.DefectNo;
        return verdict switch
        {
            "fail" => $"你的问题「{title}」已发布到正式环境，但功能验收未通过，需要继续改进。",
            "conditional" => $"你的问题「{title}」已修复并发布，验收报告包含功能限制或待补闭环证据。",
            "invalid" => $"你的问题「{title}」已完成发布后核验，验收报告显示该问题陈述不成立。",
            _ => $"你的问题「{title}」已修复并发布，验收报告已生成。",
        };
    }

    internal static Dictionary<string, string> MergeAutomationCommitStructuredData(
        Dictionary<string, string>? current,
        SubmitAutomationCommitInfoRequest request)
    {
        var result = current == null
            ? new Dictionary<string, string>()
            : new Dictionary<string, string>(current);
        var commitSha = NormalizeCommitSha(request.CommitSha);
        if (!string.IsNullOrWhiteSpace(commitSha))
        {
            result[CommitInfoStructuredKey] = commitSha;
            result["修复提交"] = commitSha;
        }

        void SetIfPresent(string key, string? value)
        {
            var normalized = value?.Trim();
            if (!string.IsNullOrWhiteSpace(normalized))
                result[key] = normalized;
        }

        SetIfPresent("修复提交短ID", ResolveShortSha(commitSha, request.ShortSha));
        SetIfPresent("修复提交说明", request.CommitMessage);
        SetIfPresent("修复提交地址", request.CommitUrl);
        SetIfPresent("修复仓库", request.Repository);
        SetIfPresent("修复分支", request.Branch);
        SetIfPresent("修复PR编号", request.PullRequestNumber?.ToString());
        SetIfPresent("修复PR地址", request.PullRequestUrl);
        SetIfPresent("预览地址", request.PreviewUrl);
        SetIfPresent("视觉验收报告", request.VisualReportUrl);
        return result;
    }

    private async Task UpsertResolutionTraceAsync(
        DefectReport defect,
        AutomationCommitTraceInput input,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(input.CommitSha))
            return;

        var now = DateTime.UtcNow;
        var filter = Builders<DefectResolutionTrace>.Filter.And(
            Builders<DefectResolutionTrace>.Filter.Eq(x => x.DefectId, defect.Id),
            Builders<DefectResolutionTrace>.Filter.Eq(x => x.CommitSha, input.CommitSha));
        var update = Builders<DefectResolutionTrace>.Update
            .SetOnInsert(x => x.Id, Guid.NewGuid().ToString("N"))
            .SetOnInsert(x => x.CreatedAt, now)
            .Set(x => x.DefectId, defect.Id)
            .Set(x => x.DefectNo, defect.DefectNo)
            .Set(x => x.DefectTitle, defect.Title)
            .Set(x => x.AgentName, input.AgentName)
            .Set(x => x.AgentIdentifier, input.AgentIdentifier)
            .Set(x => x.Repository, input.Repository)
            .Set(x => x.Branch, input.Branch)
            .Set(x => x.PullRequestNumber, input.PullRequestNumber)
            .Set(x => x.PullRequestUrl, input.PullRequestUrl)
            .Set(x => x.CommitSha, input.CommitSha)
            .Set(x => x.ShortSha, input.ShortSha)
            .Set(x => x.CommitMessage, input.CommitMessage)
            .Set(x => x.CommitUrl, input.CommitUrl)
            .Set(x => x.PreviewUrl, input.PreviewUrl)
            .Set(x => x.VisualReportUrl, input.VisualReportUrl)
            .Set(x => x.RiskLevel, DefectResolutionRiskLevel.Light)
            .Set(x => x.FixStatus, string.IsNullOrWhiteSpace(input.VisualReportUrl)
                ? DefectResolutionFixStatus.Fixed
                : DefectResolutionFixStatus.PreviewVerified)
            .Set(x => x.PublishStatus, DefectResolutionPublishStatus.Unknown)
            .Set(x => x.UpdatedAt, now);

        await _db.DefectResolutionTraces.UpdateOneAsync(
            filter,
            update,
            new UpdateOptions { IsUpsert = true },
            ct);
    }

    private static string? NormalizeCommitSha(string? commitSha)
    {
        var value = commitSha?.Trim();
        return string.IsNullOrWhiteSpace(value) ? null : value.ToLowerInvariant();
    }

    private static string? ResolveShortSha(string? commitSha, string? shortSha)
    {
        var explicitShort = shortSha?.Trim();
        if (!string.IsNullOrWhiteSpace(explicitShort))
            return explicitShort;
        var normalized = NormalizeCommitSha(commitSha);
        return string.IsNullOrWhiteSpace(normalized)
            ? null
            : normalized[..Math.Min(7, normalized.Length)];
    }

    internal static string BuildCompletionEvidenceComment(CompleteDefectAutomationWorkflowRequest request, string? shortSha)
    {
        var shaLabel = string.IsNullOrWhiteSpace(shortSha)
            ? NormalizeCommitSha(request.CommitSha) ?? request.CommitSha.Trim()
            : shortSha.Trim();
        var commitLabel = string.IsNullOrWhiteSpace(request.CommitMessage)
            ? shaLabel
            : $"{shaLabel} {request.CommitMessage.Trim()}";
        var lines = new List<string>
        {
            "自动化修复已提交，正式环境发布后完成验收。",
            "",
            "证据链：",
            string.IsNullOrWhiteSpace(request.CommitUrl)
                ? $"- 提交：{commitLabel}"
                : $"- 提交：[{commitLabel}]({request.CommitUrl.Trim()})",
        };

        if (request.PullRequestNumber.HasValue || !string.IsNullOrWhiteSpace(request.PullRequestUrl))
        {
            var prLabel = request.PullRequestNumber.HasValue ? $"PR #{request.PullRequestNumber.Value}" : "PR";
            lines.Add(string.IsNullOrWhiteSpace(request.PullRequestUrl)
                ? $"- PR：{prLabel}"
                : $"- PR：[{prLabel}]({request.PullRequestUrl.Trim()})");
        }
        else
        {
            lines.Add("- PR：本次未提供；按仓库规则和用户授权决定是否创建");
        }

        if (!string.IsNullOrWhiteSpace(request.PreviewUrl))
            lines.Add($"- 验收地址：[{request.PreviewUrl.Trim()}]({request.PreviewUrl.Trim()})");

        if (!string.IsNullOrWhiteSpace(request.VisualReportUrl))
            lines.Add($"- 验收报告：[{request.VisualReportUrl.Trim()}]({request.VisualReportUrl.Trim()})");
        else
            lines.Add("- 验收报告：正式环境发布后生成并回写");

        lines.Add("- 发布状态：未正式发布，需要真人审核发布后进入正式验收");
        return string.Join("\n", lines);
    }

    internal static string BuildValidationEvidenceComment(
        DefectResolutionTrace trace,
        SubmitPublishedValidationReportRequest request,
        string knowledgeBaseName,
        string knowledgeBaseUrl,
        string? visualReportUrl,
        string verdict)
    {
        var verdictLabel = verdict switch
        {
            "fail" => "验收未通过，需要继续改进",
            "invalid" => "验收报告证明该缺陷陈述不成立",
            "conditional" => "有条件通过，请查看功能限制或闭环证据缺口",
            _ => "验收通过",
        };
        var commitLabel = string.IsNullOrWhiteSpace(trace.CommitMessage)
            ? trace.ShortSha
            : $"{trace.ShortSha} {trace.CommitMessage}";
        var lines = new List<string>
        {
            $"发布后验收结论：{verdictLabel}。",
            "",
            "验收证据：",
            $"- 知识库：[{knowledgeBaseName}]({knowledgeBaseUrl})",
        };

        if (!string.IsNullOrWhiteSpace(visualReportUrl))
            lines.Add($"- 验收报告：[{visualReportUrl.Trim()}]({visualReportUrl.Trim()})");

        lines.Add(string.IsNullOrWhiteSpace(trace.CommitUrl)
            ? $"- 提交：{commitLabel}"
            : $"- 提交：[{commitLabel}]({trace.CommitUrl})");

        if (trace.PullRequestNumber.HasValue || !string.IsNullOrWhiteSpace(trace.PullRequestUrl))
        {
            var prLabel = trace.PullRequestNumber.HasValue ? $"PR #{trace.PullRequestNumber.Value}" : "PR";
            lines.Add(string.IsNullOrWhiteSpace(trace.PullRequestUrl)
                ? $"- PR：{prLabel}"
                : $"- PR：[{prLabel}]({trace.PullRequestUrl})");
        }

        if (!string.IsNullOrWhiteSpace(request.Message))
            lines.Add($"\n回复说明：{request.Message.Trim()}");

        return string.Join("\n", lines);
    }

    private static string ComputeReportStatus(List<DefectFixReportItem> items)
    {
        if (items.All(i => i.AcceptStatus != DefectFixAcceptStatus.Pending))
            return DefectFixReportStatus.Completed;
        if (items.Any(i => i.AcceptStatus != DefectFixAcceptStatus.Pending))
            return DefectFixReportStatus.Partial;
        return DefectFixReportStatus.Pending;
    }

    /// <summary>
    /// 记录开放平台请求日志（分享端点专用）
    /// </summary>
    private async Task LogOpenPlatformRequestAsync(
        string appId, DateTime startedAt, long durationMs,
        string method, int statusCode, string? errorCode, string? userId)
    {
        try
        {
            var path = Request.Path.Value ?? "";
            var query = Request.QueryString.HasValue ? Request.QueryString.Value : null;
            var log = new OpenPlatformRequestLog
            {
                AppId = appId,
                RequestId = System.Diagnostics.Activity.Current?.Id ?? Guid.NewGuid().ToString("N")[..8],
                StartedAt = startedAt,
                EndedAt = DateTime.UtcNow,
                DurationMs = durationMs,
                Method = method,
                Path = path,
                Query = query,
                AbsoluteUrl = $"{Request.ResolveServerUrl(_config)}{path}{query ?? ""}",
                RequestBodyRedacted = "[redacted]",
                StatusCode = statusCode,
                ErrorCode = errorCode,
                UserId = userId,
                ClientIp = HttpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown",
                UserAgent = Request.Headers.UserAgent.ToString(),
                ClientType = Request.Headers["X-Client"].ToString() is { Length: > 0 } ct ? ct : "agent",
                ClientId = Request.Headers["X-Client-Id"].ToString() is { Length: > 0 } ci ? ci : null,
            };
            await _openPlatformService.LogRequestAsync(log);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to log open platform request for appId={AppId}", appId);
        }
    }

    /// <summary>
    /// 一键分享所有缺陷（批量分享，评分通过 SSE stream 获取）
    /// </summary>
    [HttpPost("shares/batch")]
    public async Task<IActionResult> CreateBatchShareWithScoring([FromBody] CreateBatchShareRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var userName = GetUsername();

        // 查询缺陷
        List<DefectReport> defects;
        string title;

        // 只分享打开的缺陷（排除已关闭和已驳回）
        var closedStatuses = new[] { DefectStatus.Closed, DefectStatus.Rejected };

        if (request.DefectIds is { Count: > 0 })
        {
            // 前端传入了具体的缺陷 ID 列表（与列表页当前可见内容一致）
            var isAdmin = HasManagePermission();
            var idFilter = Builders<DefectReport>.Filter.In(x => x.Id, request.DefectIds);
            var accessFilter = isAdmin
                ? Builders<DefectReport>.Filter.Where(x => !x.IsDeleted)
                : Builders<DefectReport>.Filter.Where(x => !x.IsDeleted && (x.ReporterId == userId || x.AssigneeId == userId));

            defects = await _db.DefectReports
                .Find(idFilter & accessFilter)
                .SortByDescending(x => x.CreatedAt)
                .ToListAsync(ct);

            title = request.Title?.Trim() ?? $"全部打开的缺陷分享（AI 评分）";
        }
        else if (!string.IsNullOrWhiteSpace(request.ProjectId))
        {
            var project = await _db.DefectProjects.Find(x => x.Id == request.ProjectId).FirstOrDefaultAsync(ct);
            if (project == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "项目不存在"));

            defects = await _db.DefectReports
                .Find(x => x.ProjectId == request.ProjectId && !x.IsDeleted && !closedStatuses.Contains(x.Status))
                .SortByDescending(x => x.CreatedAt)
                .Limit(200)
                .ToListAsync(ct);

            title = $"项目「{project.Name}」打开的缺陷分享（AI 评分）";
        }
        else if (!string.IsNullOrWhiteSpace(request.FolderId))
        {
            defects = await _db.DefectReports
                .Find(x => x.FolderId == request.FolderId && !x.IsDeleted && !closedStatuses.Contains(x.Status))
                .SortByDescending(x => x.CreatedAt)
                .Limit(200)
                .ToListAsync(ct);

            title = request.Title?.Trim() ?? "打开的缺陷批量分享（AI 评分）";
        }
        else
        {
            // 分享当前用户能看到的所有缺陷
            var isAdmin = HasManagePermission();
            var statusFilter = Builders<DefectReport>.Filter.Nin(x => x.Status, closedStatuses);
            var baseFilter = isAdmin
                ? Builders<DefectReport>.Filter.Where(x => !x.IsDeleted)
                : Builders<DefectReport>.Filter.Where(x => !x.IsDeleted && (x.ReporterId == userId || x.AssigneeId == userId));
            var filter = baseFilter & statusFilter;

            defects = await _db.DefectReports
                .Find(filter)
                .SortByDescending(x => x.CreatedAt)
                .Limit(200)
                .ToListAsync(ct);

            title = request.Title?.Trim() ?? "全部打开的缺陷分享（AI 评分）";
        }

        if (defects.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "没有可分享的缺陷"));

        // 创建分享链接（评分状态为 pending，由 SSE stream 端点触发评分）
        var shareLink = new DefectShareLink
        {
            ShareScope = DefectShareScopeType.Selected,
            DefectIds = defects.Select(d => d.Id).ToList(),
            ProjectId = request.ProjectId,
            Title = title,
            CreatedBy = userId,
            CreatedByName = userName,
            ExpiresAt = DateTime.UtcNow.AddDays(Math.Clamp(request.ExpiresInDays, 1, 30)),
            AiScoreStatus = AiScoreStatusType.None,
        };

        await _db.DefectShareLinks.InsertOneAsync(shareLink, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Batch share created: {Token} with {Count} defects",
            AppKey, shareLink.Token, defects.Count);

        var shareUrl = $"/api/defect-agent/share/view/{shareLink.Token}";
        return Ok(ApiResponse<object>.Ok(new { shareLink, shareUrl }));
    }

    /// <summary>
    /// 获取分享的 AI 评分结果（非流式，已完成时用）
    /// </summary>
    [HttpGet("shares/{shareId}/scores")]
    public async Task<IActionResult> GetShareScores(string shareId, CancellationToken ct)
    {
        var userId = GetUserId();

        var share = await _db.DefectShareLinks.Find(x => x.Id == shareId).FirstOrDefaultAsync(ct);
        if (share == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在"));

        if (share.CreatedBy != userId && !HasManagePermission())
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限查看"));

        return Ok(ApiResponse<object>.Ok(new
        {
            share.AiScoreStatus,
            scores = share.AiScores ?? new List<DefectAiScoreItem>(),
        }));
    }

    /// <summary>
    /// AI 评分 SSE 流 — 实时推送评分过程和结果
    /// </summary>
    [HttpGet("shares/{shareId}/scores/stream")]
    [Produces("text/event-stream")]
    public async Task StreamScores(string shareId, CancellationToken cancellationToken)
    {
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.Connection = "keep-alive";

        var userId = GetUserId();

        var share = await _db.DefectShareLinks.Find(x => x.Id == shareId).FirstOrDefaultAsync(CancellationToken.None);
        if (share == null)
        {
            await WriteSseEventAsync("error", new { message = "分享链接不存在" });
            return;
        }

        if (share.CreatedBy != userId && !HasManagePermission())
        {
            await WriteSseEventAsync("error", new { message = "无权限" });
            return;
        }

        // 如果已完成，直接返回结果
        if (share.AiScoreStatus == AiScoreStatusType.Completed && share.AiScores != null)
        {
            await WriteSseEventAsync("phase", new { phase = "completed", message = "评分已完成" });
            foreach (var score in share.AiScores)
                await WriteSseEventAsync("score", score);
            await WriteSseEventAsync("done", new { total = share.AiScores.Count });
            return;
        }

        // 标记为评分中
        var taskIdentity = await HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>()
            .AdmitAuthenticatedPaidBranchAsync(HttpContext, CancellationToken.None);
        using var task = TaskExecutionContext.Enter(taskIdentity with { RunId = shareId });
        await _db.DefectShareLinks.UpdateOneAsync(
            x => x.Id == shareId,
            Builders<DefectShareLink>.Update
                .Set(x => x.AiScoreStatus, AiScoreStatusType.Scoring)
                .Set(x => x.AiScoreStartedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);

        // 查询缺陷
        var defects = await _db.DefectReports
            .Find(x => share.DefectIds.Contains(x.Id) && !x.IsDeleted)
            .ToListAsync(CancellationToken.None);

        await WriteSseEventAsync("phase", new { phase = "preparing", message = $"准备评分 {defects.Count} 个缺陷…" });

        // 构建评分 prompt
        var defectSummaries = defects.Select((d, i) => new
        {
            index = i + 1,
            id = d.Id,
            defectNo = d.DefectNo,
            title = d.Title,
            content = d.RawContent?.Length > 500 ? d.RawContent[..500] : d.RawContent,
            severity = d.Severity,
            priority = d.Priority,
            status = d.Status,
            hasAttachments = d.Attachments?.Count > 0,
        });

        var systemPrompt = """
            你是缺陷评分专家。请对以下缺陷列表进行评分，每个缺陷需要从四个维度打分（1-10分）：
            1. severityScore（严重程度）：缺陷对系统功能的影响程度
            2. difficultyScore（修复难度）：预估修复所需工作量和技术复杂度
            3. impactScore（影响范围）：受影响的用户数量和业务流程范围
            4. overallScore（综合优先级）：综合以上因素的修复优先级

            请严格返回 JSON 数组格式，每个元素包含：id, severityScore, difficultyScore, impactScore, overallScore, reason
            不要返回任何其他文字，只返回 JSON 数组。
            """;

        var userMessage = JsonSerializer.Serialize(defectSummaries, new JsonSerializerOptions { WriteIndented = true });

        var gatewayRequest = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.DefectAgent.Scoring.Chat,
            ModelType = ModelTypes.Chat,
            Stream = true,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "system", ["content"] = systemPrompt },
                    new JsonObject { ["role"] = "user", ["content"] = userMessage }
                },
                ["temperature"] = 0.3,
                ["max_tokens"] = 4000,
            },
        };

        await WriteSseEventAsync("phase", new { phase = "scoring", message = "AI 正在分析缺陷…" });

        var fullContent = new StringBuilder();
        var defectMap = defects.ToDictionary(d => d.Id);
        var emittedScores = new List<DefectAiScoreItem>();
        var lastFlushLen = 0;

        try
        {
            await foreach (var chunk in _gateway.StreamAsync(gatewayRequest, CancellationToken.None))
            {
                if (cancellationToken.IsCancellationRequested)
                    break; // 客户端断开，但继续处理（服务器权威）

                if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
                {
                    fullContent.Append(chunk.Content);

                    // 推送打字效果
                    try
                    {
                        await WriteSseEventAsync("typing", new { text = chunk.Content });
                    }
                    catch (ObjectDisposedException) { /* 客户端断开 */ }
                    catch (OperationCanceledException) { /* 客户端断开 */ }

                    // 尝试增量解析已完成的 JSON 对象
                    var currentContent = fullContent.ToString();
                    if (currentContent.Length - lastFlushLen > 50)
                    {
                        var newScores = TryParseIncrementalScores(currentContent, defectMap, emittedScores);
                        if (newScores.Count > 0)
                        {
                            foreach (var score in newScores)
                            {
                                emittedScores.Add(score);
                                try
                                {
                                    await WriteSseEventAsync("score", score);
                                }
                                catch (ObjectDisposedException) { }
                                catch (OperationCanceledException) { }
                            }
                            lastFlushLen = currentContent.Length;
                        }
                    }
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    _logger.LogWarning("AI scoring stream error for share {ShareId}: {Error}", shareId, chunk.Content);
                    try { await WriteSseEventAsync("error", new { message = "AI 评分出错", detail = chunk.Content }); }
                    catch { /* ignore */ }
                    await _db.DefectShareLinks.UpdateOneAsync(
                        x => x.Id == shareId,
                        Builders<DefectShareLink>.Update.Set(x => x.AiScoreStatus, AiScoreStatusType.Failed),
                        cancellationToken: CancellationToken.None);
                    return;
                }
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogError(ex, "AI scoring stream exception for share {ShareId}", shareId);
            try { await WriteSseEventAsync("error", new { message = "AI 评分失败", detail = ex.Message }); }
            catch { /* ignore */ }
            await _db.DefectShareLinks.UpdateOneAsync(
                x => x.Id == shareId,
                Builders<DefectShareLink>.Update.Set(x => x.AiScoreStatus, AiScoreStatusType.Failed),
                cancellationToken: CancellationToken.None);
            return;
        }

        // 最终解析：确保所有结果都被解析
        var finalContent = fullContent.ToString().Trim();
        if (finalContent.StartsWith("```"))
        {
            var firstNewLine = finalContent.IndexOf('\n');
            var lastBacktick = finalContent.LastIndexOf("```");
            if (firstNewLine > 0 && lastBacktick > firstNewLine)
                finalContent = finalContent[(firstNewLine + 1)..lastBacktick].Trim();
        }

        try
        {
            var emittedIds = new HashSet<string>(emittedScores.Select(s => s.DefectId));
            using var doc = JsonDocument.Parse(finalContent);
            foreach (var item in doc.RootElement.EnumerateArray())
            {
                var id = item.GetProperty("id").GetString() ?? "";
                if (!defectMap.TryGetValue(id, out var defect)) continue;
                if (emittedIds.Contains(id)) continue;

                var score = new DefectAiScoreItem
                {
                    DefectId = id,
                    DefectNo = defect.DefectNo,
                    DefectTitle = defect.Title,
                    SeverityScore = item.TryGetProperty("severityScore", out var ss) ? ss.GetInt32() : 0,
                    DifficultyScore = item.TryGetProperty("difficultyScore", out var ds) ? ds.GetInt32() : 0,
                    ImpactScore = item.TryGetProperty("impactScore", out var isc) ? isc.GetInt32() : 0,
                    OverallScore = item.TryGetProperty("overallScore", out var os) ? os.GetInt32() : 0,
                    Reason = item.TryGetProperty("reason", out var r) ? r.GetString() : null,
                };
                emittedScores.Add(score);
                try { await WriteSseEventAsync("score", score); }
                catch { /* ignore */ }
            }
        }
        catch (JsonException ex)
        {
            _logger.LogWarning(ex, "Failed to parse final AI scoring response for share {ShareId}", shareId);
        }

        // 按综合评分排序并保存
        var allScores = emittedScores.OrderByDescending(s => s.OverallScore).ToList();

        await _db.DefectShareLinks.UpdateOneAsync(
            x => x.Id == shareId,
            Builders<DefectShareLink>.Update
                .Set(x => x.AiScores, allScores)
                .Set(x => x.AiScoreStatus, AiScoreStatusType.Completed),
            cancellationToken: CancellationToken.None);

        try
        {
            await WriteSseEventAsync("phase", new { phase = "completed", message = "评分完成" });
            await WriteSseEventAsync("done", new { total = allScores.Count });
        }
        catch { /* 客户端可能已断开 */ }

        _logger.LogInformation("[{AppKey}] AI scoring completed via SSE for share {ShareId}, {Count} defects scored",
            AppKey, shareId, allScores.Count);
    }

    /// <summary>
    /// 写入 SSE 事件
    /// </summary>
    private async Task WriteSseEventAsync(string eventType, object data)
    {
        var json = JsonSerializer.Serialize(data, new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        });
        await Response.WriteAsync($"event: {eventType}\ndata: {json}\n\n");
        await Response.Body.FlushAsync();
    }

    /// <summary>
    /// 增量解析流式 JSON 中已完成的评分对象
    /// </summary>
    private static List<DefectAiScoreItem> TryParseIncrementalScores(
        string content, Dictionary<string, DefectReport> defectMap, List<DefectAiScoreItem> alreadyEmitted)
    {
        var results = new List<DefectAiScoreItem>();
        var emittedIds = new HashSet<string>(alreadyEmitted.Select(s => s.DefectId));

        // 寻找已完成的 JSON 对象（以 } 结束，后跟 , 或 ]）
        var cleaned = content.Trim();
        if (cleaned.StartsWith("```"))
        {
            var nl = cleaned.IndexOf('\n');
            if (nl > 0) cleaned = cleaned[(nl + 1)..];
        }
        if (cleaned.StartsWith('[')) cleaned = cleaned[1..];

        // 逐个提取 {...} 块
        var depth = 0;
        var objStart = -1;
        for (var i = 0; i < cleaned.Length; i++)
        {
            if (cleaned[i] == '{') { if (depth == 0) objStart = i; depth++; }
            else if (cleaned[i] == '}') { depth--; if (depth == 0 && objStart >= 0)
            {
                var objStr = cleaned[objStart..(i + 1)];
                objStart = -1;
                try
                {
                    using var doc = JsonDocument.Parse(objStr);
                    var item = doc.RootElement;
                    var id = item.TryGetProperty("id", out var idProp) ? idProp.GetString() ?? "" : "";
                    if (!string.IsNullOrEmpty(id) && !emittedIds.Contains(id) && defectMap.TryGetValue(id, out var defect))
                    {
                        results.Add(new DefectAiScoreItem
                        {
                            DefectId = id,
                            DefectNo = defect.DefectNo,
                            DefectTitle = defect.Title,
                            SeverityScore = item.TryGetProperty("severityScore", out var ss) ? ss.GetInt32() : 0,
                            DifficultyScore = item.TryGetProperty("difficultyScore", out var ds) ? ds.GetInt32() : 0,
                            ImpactScore = item.TryGetProperty("impactScore", out var isc) ? isc.GetInt32() : 0,
                            OverallScore = item.TryGetProperty("overallScore", out var os) ? os.GetInt32() : 0,
                            Reason = item.TryGetProperty("reason", out var r) ? r.GetString() : null,
                        });
                        emittedIds.Add(id);
                    }
                }
                catch { /* 不完整的 JSON，跳过 */ }
            }}
        }

        return results;
    }

    /// <summary>
    /// [开放平台] 外部 AI Agent 标记缺陷修复状态
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("share/view/{token}/fix-status")]
    public async Task<IActionResult> UpdateFixStatus(string token, [FromBody] UpdateDefectFixStatusRequest request)
    {
        var startedAt = DateTime.UtcNow;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var appId = User.FindFirst("appId")?.Value ?? "unknown";
        var appName = User.FindFirst("appName")?.Value;
        var boundUserId = User.FindFirst("boundUserId")?.Value;

        var share = await _db.DefectShareLinks
            .Find(x => x.Token == token && !x.IsRevoked)
            .FirstOrDefaultAsync(CancellationToken.None);

        if (share == null)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 404, "DOCUMENT_NOT_FOUND", boundUserId);
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在或已撤销"));
        }

        if (share.ExpiresAt < DateTime.UtcNow)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 410, "SHARE_EXPIRED", boundUserId);
            return StatusCode(410, ApiResponse<object>.Fail(ErrorCodes.SHARE_EXPIRED, "分享链接已过期"));
        }

        if (request.Items == null || request.Items.Count == 0)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 400, "INVALID_FORMAT", boundUserId);
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "修复状态条目不能为空"));
        }

        // 验证缺陷在分享范围内
        HashSet<string> validDefectIds;
        if (share.ShareScope == DefectShareScopeType.Project)
        {
            var projectDefects = await _db.DefectReports
                .Find(x => x.ProjectId == share.ProjectId && !x.IsDeleted)
                .Project(x => x.Id)
                .ToListAsync(CancellationToken.None);
            validDefectIds = new HashSet<string>(projectDefects);
        }
        else
        {
            validDefectIds = new HashSet<string>(share.DefectIds);
        }

        var results = new List<object>();

        foreach (var item in request.Items)
        {
            if (!validDefectIds.Contains(item.DefectId))
            {
                results.Add(new { item.DefectId, success = false, error = "缺陷不在分享范围内" });
                continue;
            }

            var defect = await _db.DefectReports.Find(x => x.Id == item.DefectId).FirstOrDefaultAsync(CancellationToken.None);
            if (defect == null)
            {
                results.Add(new { item.DefectId, success = false, error = "缺陷不存在" });
                continue;
            }

            // 更新缺陷状态
            var resolvedByAgent = item.AgentName?.Trim() ?? appName ?? "AI Agent";
            var update = Builders<DefectReport>.Update
                .Set(x => x.Status, DefectStatus.Resolved)
                .Inc(x => x.EditRevision, 1)
                .Set(x => x.Resolution, item.Resolution?.Trim() ?? "AI Agent 自动修复")
                .Set(x => x.ResolvedAt, DateTime.UtcNow)
                .Set(x => x.IsAiResolved, true)
                .Set(x => x.ResolvedByAgentName, resolvedByAgent)
                .Set(x => x.ResolvedByName, resolvedByAgent)
                .Set(x => x.UpdatedAt, DateTime.UtcNow);

            await _db.DefectReports.UpdateOneAsync(
                x => x.Id == item.DefectId,
                update,
                cancellationToken: CancellationToken.None);

            // 通知缺陷报告人
            var notification = new AdminNotification
            {
                Key = $"defect-ai-fixed:{item.DefectId}:{appId}",
                TargetUserId = defect.ReporterId,
                Title = "缺陷已由 AI 修复",
                Message = $"缺陷「{defect.Title}」已由外部 AI Agent「{resolvedByAgent}」标记为已修复：{item.Resolution?.Trim() ?? "AI Agent 自动修复"}",
                Level = "success",
                ActionLabel = "查看缺陷",
                ActionUrl = $"/defect-agent?defectId={item.DefectId}",
                ActionKind = "navigate",
                Source = "defect-agent",
                Attachments = BuildNotificationAttachments(defect),
                ExpiresAt = DateTime.UtcNow.AddDays(7),
            };
            await _db.AdminNotifications.InsertOneAsync(notification, cancellationToken: CancellationToken.None);
            _adminPushDispatchSignal.NotifyPending();

            // Webhook 通知
            defect.Status = DefectStatus.Resolved;
            defect.Resolution = item.Resolution?.Trim() ?? "AI Agent 自动修复";
            _ = _webhookService.NotifyAsync(defect, DefectEventType.Resolved);

            results.Add(new { item.DefectId, success = true });
        }

        _logger.LogInformation("[{AppKey}] Fix status updated via token {Token}, {Count} items, appId={AppId}",
            AppKey, token, request.Items.Count, appId);

        await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 200, null, boundUserId);

        return Ok(ApiResponse<object>.Ok(new { results }));
    }

    // ScoreDefectsAsync 已被 SSE 流式端点 StreamScores 替代

    /// <summary>
    /// [开放平台] 外部 AI Agent 发表评论（在缺陷对话中留言）
    /// </summary>
    [Authorize(AuthenticationSchemes = "ApiKey,AiAccessKey")]
    [HttpPost("share/view/{token}/comments")]
    public async Task<IActionResult> AiComment(string token, [FromBody] AiCommentRequest request)
    {
        var startedAt = DateTime.UtcNow;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var appId = User.FindFirst("appId")?.Value ?? "unknown";
        var boundUserId = User.FindFirst("boundUserId")?.Value;

        var share = await _db.DefectShareLinks
            .Find(x => x.Token == token && !x.IsRevoked)
            .FirstOrDefaultAsync(CancellationToken.None);

        if (share == null)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 404, "DOCUMENT_NOT_FOUND", boundUserId);
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "分享链接不存在或已撤销"));
        }

        if (share.ExpiresAt < DateTime.UtcNow)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 410, "SHARE_EXPIRED", boundUserId);
            return StatusCode(410, ApiResponse<object>.Fail(ErrorCodes.SHARE_EXPIRED, "分享链接已过期"));
        }

        if (request.Items == null || request.Items.Count == 0)
        {
            await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 400, "INVALID_FORMAT", boundUserId);
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "评论条目不能为空"));
        }

        // 验证缺陷在分享范围内
        HashSet<string> validDefectIds;
        if (share.ShareScope == DefectShareScopeType.Project)
        {
            var projectDefects = await _db.DefectReports
                .Find(x => x.ProjectId == share.ProjectId && !x.IsDeleted)
                .Project(x => x.Id)
                .ToListAsync(CancellationToken.None);
            validDefectIds = new HashSet<string>(projectDefects);
        }
        else
        {
            validDefectIds = new HashSet<string>(share.DefectIds);
        }

        var agentName = request.AgentName?.Trim() ?? "AI Agent";
        var results = new List<object>();

        foreach (var item in request.Items)
        {
            if (string.IsNullOrWhiteSpace(item.Content))
            {
                results.Add(new { item.DefectId, success = false, error = "评论内容不能为空" });
                continue;
            }

            if (!validDefectIds.Contains(item.DefectId))
            {
                results.Add(new { item.DefectId, success = false, error = "缺陷不在分享范围内" });
                continue;
            }

            var defect = await _db.DefectReports.Find(x => x.Id == item.DefectId).FirstOrDefaultAsync(CancellationToken.None);
            if (defect == null)
            {
                results.Add(new { item.DefectId, success = false, error = "缺陷不存在" });
                continue;
            }

            // 获取当前最大 seq
            var maxSeq = await _db.DefectMessages
                .Find(x => x.DefectId == item.DefectId)
                .SortByDescending(x => x.Seq)
                .Project(x => x.Seq)
                .FirstOrDefaultAsync(CancellationToken.None);

            var message = new DefectMessage
            {
                Id = Guid.NewGuid().ToString("N"),
                DefectId = item.DefectId,
                Seq = maxSeq + 1,
                Role = DefectMessageRole.User,
                UserName = agentName,
                Content = item.Content.Trim(),
                Source = DefectMessageSource.Ai,
                AgentName = agentName,
                CreatedAt = DateTime.UtcNow
            };

            await _db.DefectMessages.InsertOneAsync(message, cancellationToken: CancellationToken.None);

            // 标记报告人未读
            await _db.DefectReports.UpdateOneAsync(
                x => x.Id == item.DefectId,
                Builders<DefectReport>.Update
                    .Set(x => x.ReporterUnread, true)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);

            results.Add(new { item.DefectId, success = true, messageId = message.Id });
        }

        _logger.LogInformation("[{AppKey}] AI comment via token {Token}, agent={Agent}, {Count} items, appId={AppId}",
            AppKey, token, agentName, request.Items.Count, appId);

        await LogOpenPlatformRequestAsync(appId, startedAt, sw.ElapsedMilliseconds, "POST", 200, null, boundUserId);

        return Ok(ApiResponse<object>.Ok(new { results }));
    }

    #endregion

    #region 辅助方法

    private async Task<string> GenerateDefectNo(CancellationToken ct)
    {
        var year = DateTime.UtcNow.Year;
        var prefix = $"DEF-{year}-";

        // 查找当年最大编号
        var latestDefect = await _db.DefectReports
            .Find(x => x.DefectNo.StartsWith(prefix))
            .SortByDescending(x => x.DefectNo)
            .FirstOrDefaultAsync(ct);

        var nextNumber = 1;
        if (latestDefect != null && latestDefect.DefectNo.StartsWith(prefix))
        {
            var numberPart = latestDefect.DefectNo.Substring(prefix.Length);
            if (int.TryParse(numberPart, out var lastNumber))
            {
                nextNumber = lastNumber + 1;
            }
        }

        return $"{prefix}{nextNumber:D4}";
    }

    private static List<DefectTemplateField> CreateDefaultFields()
    {
        return new List<DefectTemplateField>
        {
            new() { Key = "title", Label = "问题标题", Type = "text", Required = true, AiPrompt = "请提供一个简短的问题标题" },
            new() { Key = "description", Label = "问题描述", Type = "text", Required = true, AiPrompt = "请详细描述您遇到的问题" },
            new() { Key = "steps", Label = "复现步骤", Type = "text", Required = true, AiPrompt = "请提供复现问题的具体步骤" },
            new() { Key = "expected", Label = "预期结果", Type = "text", Required = true, AiPrompt = "您期望的正确结果是什么？" },
            new() { Key = "actual", Label = "实际结果", Type = "text", Required = true, AiPrompt = "实际发生的结果是什么？" },
            new()
            {
                Key = "severity", Label = "严重程度", Type = "select", Required = true,
                Options = new List<string> { "blocker", "critical", "major", "minor", "trivial", "suggestion" },
                AiPrompt = "请选择问题的严重程度"
            }
        };
    }

    private static DefectTemplate CreateBuiltInTemplate()
    {
        return new DefectTemplate
        {
            Id = "built-in-default",
            Name = "默认模板",
            Description = "系统内置的默认缺陷提交模板",
            ExampleContent = @"登录页面输入正确密码后提示「账号或密码错误」

问题描述：
在登录页面输入已注册的账号和正确密码，点击登录后页面提示「账号或密码错误」，无法正常登录系统。

复现步骤：
1. 打开登录页面 https://app.example.com/login
2. 输入账号：testuser@example.com
3. 输入密码：（已确认密码正确，在其他设备可以登录）
4. 点击「登录」按钮

期望结果：
成功登录并跳转到首页

实际结果：
页面弹出红色提示「账号或密码错误」，停留在登录页面

环境信息：
- 浏览器：Chrome 120.0.6099.130
- 操作系统：macOS 14.2
- 网络：公司内网

补充说明：
- 同一账号在 Safari 浏览器可以正常登录
- 清除 Chrome 缓存后问题依然存在
- 控制台显示 POST /api/auth/login 返回 401",
            RequiredFields = CreateDefaultFields(),
            AiSystemPrompt = @"你是一个缺陷报告审核助手。用户会用自然语言描述遇到的问题。

你的任务：
1. 从用户描述中提取结构化信息
2. 检查是否包含必填字段：标题、描述、复现步骤、预期结果、实际结果、严重程度
3. 如果信息不完整，用友好的语气询问缺失的内容
4. 如果信息完整，确认并总结

注意：
- 保持友好、简洁的语气
- 一次只询问 2-3 个问题，不要一次问太多
- 如果用户提供了截图，参考截图内容",
            IsDefault = true,
            CreatedBy = "system",
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
    }

    /// <summary>
    /// 自动采集用户 API 日志作为缺陷附件
    /// </summary>
    private async Task CollectUserApiLogsAsync(DefectReport defect, string userId, string? clientId, CancellationToken ct)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(clientId))
            {
                _logger.LogDebug("[{AppKey}] Skip API logs: clientId missing for user {UserId}", AppKey, userId);
                return;
            }

            // 1. 查询用户最近 10 分钟内的请求日志（最多 20 条）
            var tenMinutesAgo = DateTime.UtcNow.AddMinutes(-10);
            var recentLogs = await _db.ApiRequestLogs
                .Find(x => x.UserId == userId && x.ClientId == clientId && x.StartedAt >= tenMinutesAgo)
                .SortByDescending(x => x.StartedAt)
                .Limit(20)
                .Project<ApiRequestLog>(ApiLogQueries.ReplayProjection())
                .ToListAsync(ct);

            if (!recentLogs.Any())
            {
                _logger.LogDebug("[{AppKey}] No API logs found for user {UserId} in last 10 minutes", AppKey, userId);
                return;
            }

            // 2. 过滤错误日志 (statusCode >= 400)
            var errorLogs = recentLogs.Where(x => x.StatusCode >= 400).ToList();

            // 3. 格式化并上传请求日志
            // domain: defect-agent (与 appKey 一致), type: log
            const string textUtf8Mime = "text/plain; charset=utf-8";
            var requestLogContent = FormatApiLogs(recentLogs, "请求日志");
            var requestLogBytes = Encoding.UTF8.GetBytes(requestLogContent);
            var requestLogAsset = await _assetStorage.SaveAsync(requestLogBytes, textUtf8Mime, ct, "defect-agent", "log");

            defect.Attachments.Add(new DefectAttachment
            {
                FileName = $"近{recentLogs.Count}条请求日志.txt",
                FileSize = requestLogBytes.Length,
                MimeType = textUtf8Mime,
                Type = DefectAttachmentType.LogRequest,
                IsSystemGenerated = true,
                Url = requestLogAsset.Url,
                UploadedAt = DateTime.UtcNow
            });

            _logger.LogInformation("[{AppKey}] Collected {Count} request logs for defect {DefectNo}",
                AppKey, recentLogs.Count, defect.DefectNo);

            // 4. 如果有错误日志，单独上传
            if (errorLogs.Any())
            {
                var errorLogContent = FormatApiLogs(errorLogs, "错误日志");
                var errorLogBytes = Encoding.UTF8.GetBytes(errorLogContent);
                var errorLogAsset = await _assetStorage.SaveAsync(errorLogBytes, textUtf8Mime, ct, "defect-agent", "log");

                defect.Attachments.Add(new DefectAttachment
                {
                    FileName = $"错误日志({errorLogs.Count}条).txt",
                    FileSize = errorLogBytes.Length,
                    MimeType = textUtf8Mime,
                    Type = DefectAttachmentType.LogError,
                    IsSystemGenerated = true,
                    Url = errorLogAsset.Url,
                    UploadedAt = DateTime.UtcNow
                });

                _logger.LogInformation("[{AppKey}] Collected {Count} error logs for defect {DefectNo}",
                    AppKey, errorLogs.Count, defect.DefectNo);
            }
        }
        catch (Exception ex)
        {
            // 日志采集失败不影响缺陷提交
            _logger.LogWarning(ex, "[{AppKey}] Failed to collect API logs for defect {DefectId}", AppKey, defect.Id);
        }
    }

    /// <summary>
    /// 格式化 API 日志为可读文本
    /// </summary>
    private static string FormatApiLogs(List<ApiRequestLog> logs, string title)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"# {title} (共 {logs.Count} 条)");
        sb.AppendLine($"# 生成时间: {DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC");
        sb.AppendLine();

        foreach (var log in logs)
        {
            sb.AppendLine($"=== [{log.StartedAt:yyyy-MM-dd HH:mm:ss}] {log.Method} {log.Path} | HTTP {log.StatusCode} | {log.DurationMs ?? 0}ms ===");

            if (!string.IsNullOrEmpty(log.Query))
            {
                sb.AppendLine($"Query: {log.Query}");
            }

            var curl = ApiLogReplay.Curl(log);
            if (!string.IsNullOrEmpty(curl))
            {
                sb.AppendLine($"Curl: {curl}");
            }

            if (!string.IsNullOrEmpty(log.RequestBody))
            {
                var bodyPreview = log.RequestBody.Length > 500
                    ? log.RequestBody[..500] + "... (truncated)"
                    : log.RequestBody;
                sb.AppendLine($"Request Body: {bodyPreview}");
            }

            if (!string.IsNullOrEmpty(log.ApiSummary))
            {
                sb.AppendLine($"Response: {log.ApiSummary}");
            }

            if (!string.IsNullOrEmpty(log.ErrorCode))
            {
                sb.AppendLine($"Error Code: {log.ErrorCode}");
            }

            sb.AppendLine();
        }

        return sb.ToString();
    }

    #endregion

    #region 用户查询

    /// <summary>
    /// 获取用户列表（用于选择提交对象）
    /// 返回富用户信息（头像/角色/活跃时间/已解决缺陷数），按「已解决缺陷数」降序排序，
    /// 使「最积极解决缺陷的人」排在最前面，便于提交者优先选择。
    /// </summary>
    [HttpGet("users")]
    public async Task<IActionResult> GetUsers(CancellationToken ct)
    {
        // 1. 拉取所有活跃人类用户
        var rawUsers = await _db.Users
            .Find(x => x.Status == UserStatus.Active && x.UserType == UserType.Human)
            .ToListAsync(ct);

        // 2. 聚合每个用户「已解决 + 已验收 + 已关闭」的缺陷数（ResolvedById 作为解决归属）
        var resolvedStatuses = new[] { DefectStatus.Resolved, DefectStatus.Verifying, DefectStatus.Closed };
        var resolvedFilter = Builders<DefectReport>.Filter.And(
            Builders<DefectReport>.Filter.Eq(d => d.IsDeleted, false),
            Builders<DefectReport>.Filter.Ne(d => d.ResolvedById, null),
            Builders<DefectReport>.Filter.In(d => d.Status, resolvedStatuses));
        var resolvedAgg = await _db.DefectReports
            .Aggregate()
            .Match(resolvedFilter)
            .Group(x => x.ResolvedById, g => new { UserId = g.Key!, Count = g.Count() })
            .ToListAsync(ct);
        var resolvedMap = resolvedAgg
            .Where(x => !string.IsNullOrEmpty(x.UserId))
            .ToDictionary(x => x.UserId!, x => x.Count);

        // 3. 映射为 AdminUser 兼容形状 + resolvedDefectCount，并按该字段降序
        var items = rawUsers
            .Select(u => new
            {
                userId = u.UserId,
                username = u.Username,
                displayName = string.IsNullOrWhiteSpace(u.DisplayName) ? u.Username : u.DisplayName,
                role = u.Role.ToString(),
                status = u.Status.ToString(),
                userType = u.UserType.ToString(),
                botKind = u.BotKind?.ToString(),
                avatarFileName = u.AvatarFileName,
                createdAt = u.CreatedAt,
                lastLoginAt = u.LastLoginAt,
                lastActiveAt = u.LastActiveAt,
                resolvedDefectCount = resolvedMap.TryGetValue(u.UserId, out var c) ? c : 0,
            })
            .OrderByDescending(u => u.resolvedDefectCount)
            .ThenByDescending(u => u.lastActiveAt ?? u.lastLoginAt ?? u.createdAt)
            .ToList();

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    #endregion

    #region AI 辅助

    /// <summary>
    /// AI 润色/填充缺陷描述
    /// </summary>
    [HttpPost("defects/polish")]
    public async Task<IActionResult> PolishDefect([FromBody] PolishDefectRequest request, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request.Content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "内容不能为空"));

        var startedAt = System.Diagnostics.Stopwatch.StartNew();
        var requestId = HttpContext.TraceIdentifier;
        try
        {
            // 获取模板信息（如果有）
            DefectTemplate? template = null;
            if (!string.IsNullOrWhiteSpace(request.TemplateId))
            {
                template = await _db.DefectTemplates.Find(x => x.Id == request.TemplateId).FirstOrDefaultAsync(ct);
            }

            // 构建系统提示词
            var systemPrompt = new StringBuilder();
            systemPrompt.AppendLine("你是一个专业的缺陷描述优化助手。请帮助用户润色和完善缺陷描述。");
            systemPrompt.AppendLine();
            systemPrompt.AppendLine("要求：");
            systemPrompt.AppendLine("1. 保持原意不变，但使描述更加清晰、专业");
            systemPrompt.AppendLine("2. 如果描述不完整，补充必要的信息（如复现步骤、期望结果、实际结果）");
            systemPrompt.AppendLine("3. 使用简洁明了的语言");
            systemPrompt.AppendLine("4. 直接输出润色后的内容，不要添加额外的解释或标记");
            systemPrompt.AppendLine("5. 必须使用换行符分隔不同的段落和章节（如缺陷描述、复现步骤、期望结果、实际结果之间要有空行），保持良好的文本结构和可读性");
            systemPrompt.AppendLine("6. 第一行必须是可直接作为缺陷列表标题的纯文本问题标题，不能只输出“缺陷标题：”“问题标题：”“图1”“截图”等模板占位或附件编号；标题后空一行再写正文");
            systemPrompt.AppendLine("7. 如果用户已有标题，只保留标题内容本身，不要保留 Markdown 加粗、编号、HTML 标签或字段名前缀");

            if (template != null)
            {
                systemPrompt.AppendLine();
                systemPrompt.AppendLine($"参考模板: {template.Name}");
                if (!string.IsNullOrWhiteSpace(template.Description))
                    systemPrompt.AppendLine($"模板说明: {template.Description}");
                if (!string.IsNullOrWhiteSpace(template.ExampleContent))
                {
                    systemPrompt.AppendLine();
                    systemPrompt.AppendLine("以下是一个高质量缺陷报告的示范，请参考它的结构、详细程度和表达方式来润色用户的内容：");
                    systemPrompt.AppendLine("--- 示范开始 ---");
                    systemPrompt.AppendLine(template.ExampleContent);
                    systemPrompt.AppendLine("--- 示范结束 ---");
                    systemPrompt.AppendLine();
                    systemPrompt.AppendLine("请按照示范的结构和详细程度来组织用户的缺陷描述，补充缺失的部分（如复现步骤、环境信息等），但保持用户原始内容的核心含义不变。");
                }
                if (template.RequiredFields?.Count > 0)
                {
                    systemPrompt.AppendLine("必填字段:");
                    foreach (var field in template.RequiredFields)
                    {
                        systemPrompt.AppendLine($"- {field.Label}");
                    }
                }
                if (!string.IsNullOrWhiteSpace(template.AiSystemPrompt))
                {
                    systemPrompt.AppendLine();
                    systemPrompt.AppendLine("模板特定指令:");
                    systemPrompt.AppendLine(template.AiSystemPrompt);
                }
            }

            // 获取 LLM 客户端（使用注册的 AppCallerCode）
            using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
                RequestId: requestId,
                GroupId: null, SessionId: null,
                UserId: GetUserId(),
                ViewRole: null, DocumentChars: null, DocumentHash: null,
                SystemPromptRedacted: null,
                RequestType: "chat",
                AppCallerCode: AppCallerRegistry.DefectAgent.Polish.Chat,
                ModelResolutionType: null));
            var client = _gateway.CreateClient(AppCallerRegistry.DefectAgent.Polish.Chat, "chat");

            // 构建用户消息（包含截图分析描述）
            var userContent = new StringBuilder();
            userContent.AppendLine("请润色以下缺陷描述：");
            userContent.AppendLine();
            userContent.AppendLine(request.Content);

            if (request.ImageDescriptions?.Count > 0)
            {
                userContent.AppendLine();
                userContent.AppendLine("用户还附带了截图，以下是截图的 AI 分析描述：");
                for (var i = 0; i < request.ImageDescriptions.Count; i++)
                {
                    userContent.AppendLine($"{i + 1}. {request.ImageDescriptions[i]}");
                }
                userContent.AppendLine();
                userContent.AppendLine("请结合文字描述和截图分析，输出完整的缺陷报告。");
            }

            // 调用 LLM
            var messages = new List<LLMMessage>
            {
                new() { Role = "user", Content = userContent.ToString() }
            };

            var resultBuilder = new StringBuilder();
            await foreach (var chunk in client.StreamGenerateAsync(systemPrompt.ToString(), messages, ct))
            {
                if (chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
                {
                    resultBuilder.Append(chunk.Content);
                }
                else if (chunk.Type == "error")
                {
                    throw GatewayRouteFailureException.FromChunk(chunk, "AI 润色失败");
                }
            }

            var polishedContent = resultBuilder.ToString().Trim();
            if (string.IsNullOrWhiteSpace(polishedContent))
                return StatusCode(502, ApiResponse<object>.Fail(ErrorCodes.LLM_ERROR,
                    "AI 润色未生成内容，请保留原文继续提交，或稍后重试。",
                    requestId: requestId, source: "defect-polish", elapsedMs: startedAt.ElapsedMilliseconds));
            _logger.LogInformation("[{AppKey}] Defect polished successfully", AppKey);

            return Ok(ApiResponse<object>.Ok(new { content = polishedContent }));
        }
        catch (GatewayRouteFailureException ex)
        {
            _logger.LogWarning(ex, "[{AppKey}] AI polish route failed: Code={Code}, RequestId={RequestId}",
                AppKey, ex.FailureCode, requestId);
            return StatusCode(503, ApiResponse<object>.Fail(ex.FailureCode ?? ErrorCodes.LLM_ERROR,
                GatewayRouteFailure.UserMessage(ex.FailureCode),
                requestId: requestId, source: "defect-polish", elapsedMs: startedAt.ElapsedMilliseconds));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[{AppKey}] Failed to polish defect: RequestId={RequestId}", AppKey, requestId);
            return StatusCode(500, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "AI 润色未完成，请保留原文继续提交，或稍后重试。",
                requestId: requestId, source: "defect-polish", elapsedMs: startedAt.ElapsedMilliseconds));
        }
    }

    /// <summary>
    /// AI 润色缺陷描述 — SSE 流式版 (与 useAiPreviewStream + AiPreviewModal 配套)
    ///
    /// 协议: phase / model / thinking / typing / done / error (见 AiStreamingHelpers)
    /// 旧 /defects/polish 端点保留 6 个月做向后兼容, 之后下线。
    /// </summary>
    [HttpPost("defects/polish/stream")]
    [Produces("text/event-stream")]
    public async Task PolishDefectStream([FromBody] PolishDefectRequest request)
    {
        using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
            RequestId: HttpContext.TraceIdentifier,
            GroupId: null, SessionId: null,
            UserId: GetUserId(),
            ViewRole: null, DocumentChars: null, DocumentHash: null,
            SystemPromptRedacted: null,
            RequestType: "chat",
            AppCallerCode: AppCallerRegistry.DefectAgent.Polish.Stream,
            ModelResolutionType: null));

        await PrdAgent.Api.Services.Streaming.AiStreamingHelpers.WriteSseStreamAsync(
            Response,
            label: "AI 润色",
            streamFactory: holder => _polishService.StreamPolishAsync(
                request?.Content ?? string.Empty,
                request?.TemplateId,
                request?.ImageDescriptions,
                holder,
                HttpContext.RequestAborted),
            logger: _logger);
    }

    /// <summary>
    /// VLM 分析截图中的缺陷内容
    /// </summary>
    [HttpPost("images/analyze")]
    public async Task<IActionResult> AnalyzeImage([FromBody] AnalyzeImageRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Base64))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "图片数据不能为空"));

        // 先检查模型池是否可用，给出明确的配置提示
        var resolution = await _gateway.ResolveModelAsync(
            AppCallerRegistry.DefectAgent.AnalyzeImage.Vision, "vision");
        if (resolution is { Success: false })
        {
            _logger.LogWarning("[{AppKey}] VLM 模型池未配置: {Error}", AppKey, resolution.ErrorMessage);
            return StatusCode(503, ApiResponse<object>.Fail("MODEL_NOT_CONFIGURED",
                "截图分析功能需要配置 vision 模型池，请在管理后台「模型组管理」中绑定 defect-agent.analyze-image::vision"));
        }

        try
        {
            var systemPrompt = @"你是一个专业的缺陷截图分析助手。请仔细观察这张截图，提取以下信息：
1. 截图中被标记、圈出、箭头指向的问题区域
2. 界面上可见的错误信息或异常状态
3. 用户用红框、箭头、文字等标注的重点内容
4. 任何与缺陷相关的上下文信息（页面名称、操作步骤等）

请用简洁准确的语言描述截图中展示的缺陷内容（2-5句话）。直接输出描述，不要添加前缀或解释。";

            using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
                RequestId: Guid.NewGuid().ToString("N"),
                GroupId: null, SessionId: null,
                UserId: GetUserId(),
                ViewRole: null, DocumentChars: null, DocumentHash: null,
                SystemPromptRedacted: null,
                RequestType: "vision",
                AppCallerCode: AppCallerRegistry.DefectAgent.AnalyzeImage.Vision,
                ModelResolutionType: null));
            var client = _gateway.CreateClient(AppCallerRegistry.DefectAgent.AnalyzeImage.Vision, "vision");

            var messages = new List<LLMMessage>
            {
                new()
                {
                    Role = "user",
                    Content = "请分析这张截图中的缺陷内容。",
                    Attachments = new List<LLMAttachment>
                    {
                        new()
                        {
                            Type = "image",
                            Base64Data = request.Base64,
                            MimeType = request.MimeType,
                        }
                    }
                }
            };

            // 服务器权威性设计：VLM 调用使用 CancellationToken.None
            // 客户端断开不应中断正在进行的模型推理
            var resultBuilder = new StringBuilder();
            await foreach (var chunk in client.StreamGenerateAsync(systemPrompt, messages, CancellationToken.None))
            {
                if (chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
                {
                    resultBuilder.Append(chunk.Content);
                }
                else if (chunk.Type == "error")
                {
                    _logger.LogWarning("[{AppKey}] Image analyze error: {Error}", AppKey, chunk.ErrorMessage);
                    return StatusCode(500, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, chunk.ErrorMessage ?? "图片分析失败"));
                }
            }

            var description = resultBuilder.ToString().Trim();
            _logger.LogInformation("[{AppKey}] Image analyzed successfully", AppKey);

            return Ok(ApiResponse<object>.Ok(new { description }));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[{AppKey}] Failed to analyze image", AppKey);
            return StatusCode(500, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "图片分析失败，请稍后重试"));
        }
    }

    #endregion

    #region 文件夹管理

    /// <summary>
    /// 获取文件夹列表
    /// </summary>
    [HttpGet("folders")]
    public async Task<IActionResult> ListFolders(CancellationToken ct)
    {
        // 所有用户共享同一空间的文件夹
        var items = await _db.DefectFolders
            .Find(x => x.SpaceId == null || x.SpaceId == "default")
            .SortByDescending(x => x.SortOrder)
            .ThenBy(x => x.Name)
            .ToListAsync(ct);

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 创建文件夹
    /// </summary>
    [HttpPost("folders")]
    public async Task<IActionResult> CreateFolder([FromBody] CreateFolderRequest request, CancellationToken ct)
    {
        var userId = GetUserId();

        if (string.IsNullOrWhiteSpace(request.Name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹名称不能为空"));

        // 检查同名文件夹
        var exists = await _db.DefectFolders.Find(x =>
            (x.SpaceId == null || x.SpaceId == "default") &&
            x.Name == request.Name.Trim()
        ).AnyAsync(ct);

        if (exists)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.DUPLICATE, "已存在同名文件夹"));

        var folder = new DefectFolder
        {
            Id = Guid.NewGuid().ToString("N"),
            Name = request.Name.Trim(),
            Description = request.Description?.Trim(),
            Color = request.Color,
            Icon = request.Icon,
            SortOrder = request.SortOrder,
            SpaceId = "default",
            CreatedBy = userId,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        await _db.DefectFolders.InsertOneAsync(folder, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Folder created: {FolderName} by {UserId}", AppKey, folder.Name, userId);

        return Ok(ApiResponse<object>.Ok(new { folder }));
    }

    /// <summary>
    /// 更新文件夹
    /// </summary>
    [HttpPut("folders/{id}")]
    public async Task<IActionResult> UpdateFolder(string id, [FromBody] UpdateFolderRequest request, CancellationToken ct)
    {
        var folder = await _db.DefectFolders.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (folder == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "文件夹不存在"));

        // 检查同名文件夹（排除自身）
        if (!string.IsNullOrWhiteSpace(request.Name) && request.Name.Trim() != folder.Name)
        {
            var exists = await _db.DefectFolders.Find(x =>
                x.Id != id &&
                (x.SpaceId == null || x.SpaceId == "default") &&
                x.Name == request.Name.Trim()
            ).AnyAsync(ct);

            if (exists)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.DUPLICATE, "已存在同名文件夹"));
        }

        if (!string.IsNullOrWhiteSpace(request.Name))
            folder.Name = request.Name.Trim();
        if (request.Description != null)
            folder.Description = request.Description.Trim();
        if (request.Color != null)
            folder.Color = request.Color;
        if (request.Icon != null)
            folder.Icon = request.Icon;
        if (request.SortOrder.HasValue)
            folder.SortOrder = request.SortOrder.Value;

        folder.UpdatedAt = DateTime.UtcNow;

        await _db.DefectFolders.ReplaceOneAsync(x => x.Id == id, folder, cancellationToken: ct);

        return Ok(ApiResponse<object>.Ok(new { folder }));
    }

    /// <summary>
    /// 删除文件夹
    /// </summary>
    [HttpDelete("folders/{id}")]
    public async Task<IActionResult> DeleteFolder(string id, CancellationToken ct)
    {
        var folder = await _db.DefectFolders.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (folder == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "文件夹不存在"));

        // 将文件夹内的缺陷移到根目录
        var update = Builders<DefectReport>.Update
            .Set(x => x.FolderId, (string?)null)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);
        await _db.DefectReports.UpdateManyAsync(x => x.FolderId == id, update, cancellationToken: ct);

        // 删除文件夹
        await _db.DefectFolders.DeleteOneAsync(x => x.Id == id, ct);

        _logger.LogInformation("[{AppKey}] Folder deleted: {FolderId}", AppKey, id);

        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>
    /// 移动缺陷到文件夹
    /// </summary>
    [HttpPost("defects/{id}/move")]
    public async Task<IActionResult> MoveDefectToFolder(string id, [FromBody] MoveDefectRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        var defect = await _db.DefectReports.Find(x => x.Id == id).FirstOrDefaultAsync(ct);
        if (defect == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "缺陷不存在"));

        // 权限检查
        if (!isAdmin && defect.ReporterId != userId && defect.AssigneeId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限移动此缺陷"));

        // 验证目标文件夹存在（如果指定了文件夹）
        if (!string.IsNullOrEmpty(request.FolderId))
        {
            var folderExists = await _db.DefectFolders.Find(x => x.Id == request.FolderId).AnyAsync(ct);
            if (!folderExists)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "目标文件夹不存在"));
        }

        defect.FolderId = string.IsNullOrEmpty(request.FolderId) ? null : request.FolderId;
        defect.UpdatedAt = DateTime.UtcNow;

        var persisted = await DefectSubmissionPersistence.UpdateFieldsAsync(_db.DefectReports, defect.Id,
            Builders<DefectReport>.Update.Set(x => x.FolderId, defect.FolderId)
            .Set(x => x.UpdatedAt, defect.UpdatedAt), ct);
        if (persisted == null)
            return Conflict(ApiResponse<object>.Fail("DEFECT_EDIT_CONFLICT", "缺陷状态或内容已改变，请重新加载后重试"));
        defect = persisted;

        _logger.LogInformation("[{AppKey}] Defect {DefectNo} moved to folder {FolderId}", AppKey, defect.DefectNo, request.FolderId ?? "root");

        return Ok(ApiResponse<object>.Ok(new { defect }));
    }

    /// <summary>
    /// 批量移动缺陷到文件夹
    /// </summary>
    [HttpPost("defects/batch-move")]
    public async Task<IActionResult> BatchMoveDefects([FromBody] BatchMoveDefectsRequest request, CancellationToken ct)
    {
        var userId = GetUserId();
        var isAdmin = HasManagePermission();

        if (request.DefectIds == null || request.DefectIds.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择要移动的缺陷"));

        // 验证目标文件夹存在（如果指定了文件夹）
        if (!string.IsNullOrEmpty(request.FolderId))
        {
            var folderExists = await _db.DefectFolders.Find(x => x.Id == request.FolderId).AnyAsync(ct);
            if (!folderExists)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "目标文件夹不存在"));
        }

        var filterBuilder = Builders<DefectReport>.Filter;
        var filter = filterBuilder.In(x => x.Id, request.DefectIds);

        // 非管理员只能移动自己的缺陷
        if (!isAdmin)
        {
            filter = filterBuilder.And(filter, filterBuilder.Or(
                filterBuilder.Eq(x => x.ReporterId, userId),
                filterBuilder.Eq(x => x.AssigneeId, userId)
            ));
        }

        var update = Builders<DefectReport>.Update
            .Set(x => x.FolderId, string.IsNullOrEmpty(request.FolderId) ? null : request.FolderId)
            .Set(x => x.UpdatedAt, DateTime.UtcNow);

        var result = await _db.DefectReports.UpdateManyAsync(filter, update, cancellationToken: ct);

        _logger.LogInformation("[{AppKey}] Batch moved {Count} defects to folder {FolderId}",
            AppKey, result.ModifiedCount, request.FolderId ?? "root");

        return Ok(ApiResponse<object>.Ok(new { movedCount = result.ModifiedCount }));
    }

    #endregion
}

#region Request DTOs

public class CreateTemplateRequest
{
    public string Name { get; set; } = string.Empty;
    public string? Description { get; set; }
    public string? ExampleContent { get; set; }
    public List<DefectTemplateField>? RequiredFields { get; set; }
    public string? AiSystemPrompt { get; set; }
    public bool IsDefault { get; set; }
}

public class UpdateTemplateRequest
{
    public string? Name { get; set; }
    public string? Description { get; set; }
    public string? ExampleContent { get; set; }
    public List<DefectTemplateField>? RequiredFields { get; set; }
    public string? AiSystemPrompt { get; set; }
    public bool? IsDefault { get; set; }
}

public class CreateDefectRequest
{
    public string? ClientRequestId { get; set; }
    public string? TemplateId { get; set; }
    public string? Title { get; set; }
    public string? Content { get; set; }
    public string? AssigneeUserId { get; set; }
    public string? Severity { get; set; }
    public string? Priority { get; set; }
    public string? ProjectId { get; set; }
    public string? TeamId { get; set; }
}

public class UpdateDefectRequest
{
    public string? TemplateId { get; set; }
    public string? AssigneeUserId { get; set; }
    public string? Severity { get; set; }
    public string? Priority { get; set; }
    public string? ProjectId { get; set; }
    public string? TeamId { get; set; }
    public string? Title { get; set; }
    public string? Content { get; set; }
    public Dictionary<string, string>? StructuredData { get; set; }
    public string? ChangeNote { get; set; }
}

public class PolishDefectRequest
{
    public string Content { get; set; } = string.Empty;
    public string? TemplateId { get; set; }
    /// <summary>VLM 预解析的截图描述列表</summary>
    public List<string>? ImageDescriptions { get; set; }
}

public class AnalyzeImageRequest
{
    public string Base64 { get; set; } = string.Empty;
    public string MimeType { get; set; } = "image/png";
}

public class AssignDefectRequest
{
    public string AssigneeId { get; set; } = string.Empty;
}

public class ResolveDefectRequest
{
    public string? Resolution { get; set; }
    public string? AgentName { get; set; }
}

public class RejectDefectRequest
{
    public string Reason { get; set; } = string.Empty;
}

public class UpdateSeverityRequest
{
    public string Severity { get; set; } = string.Empty;
}

public class DefectSendMessageRequest
{
    public string Content { get; set; } = string.Empty;
    public List<string>? AttachmentIds { get; set; }
    public string? AgentName { get; set; }
}

public class CreateFolderRequest
{
    public string Name { get; set; } = string.Empty;
    public string? Description { get; set; }
    public string? Color { get; set; }
    public string? Icon { get; set; }
    public int SortOrder { get; set; } = 0;
}

public class UpdateFolderRequest
{
    public string? Name { get; set; }
    public string? Description { get; set; }
    public string? Color { get; set; }
    public string? Icon { get; set; }
    public int? SortOrder { get; set; }
}

public class MoveDefectRequest
{
    /// <summary>目标文件夹 ID（null 或空字符串表示移到根目录）</summary>
    public string? FolderId { get; set; }
}

public class BatchMoveDefectsRequest
{
    public List<string> DefectIds { get; set; } = new();
    /// <summary>目标文件夹 ID（null 或空字符串表示移到根目录）</summary>
    public string? FolderId { get; set; }
}

public class VerifyFailRequest
{
    public string? Reason { get; set; }
}

public class CreateProjectRequest
{
    public string Name { get; set; } = string.Empty;
    public string Key { get; set; } = string.Empty;
    public string? Description { get; set; }
    public string? DefaultTemplateId { get; set; }
}

public class UpdateProjectRequest
{
    public string? Name { get; set; }
    public string? Description { get; set; }
    public string? DefaultTemplateId { get; set; }
    public string? OwnerUserId { get; set; }
}

public class CreateWebhookRequest
{
    public string? TeamId { get; set; }
    public string? ProjectId { get; set; }
    public string? Channel { get; set; }
    public string WebhookUrl { get; set; } = string.Empty;
    public List<string>? TriggerEvents { get; set; }
    public bool? IsEnabled { get; set; }
}

public class UpdateWebhookRequest
{
    public string? TeamId { get; set; }
    public string? ProjectId { get; set; }
    public string? Channel { get; set; }
    public string? WebhookUrl { get; set; }
    public List<string>? TriggerEvents { get; set; }
    public bool? IsEnabled { get; set; }
}

public class CreateDefectShareRequest
{
    public string ShareScope { get; set; } = DefectShareScopeType.Single;
    public List<string>? DefectIds { get; set; }
    public string? ProjectId { get; set; }
    public string? Title { get; set; }
    public int ExpiresInDays { get; set; } = 3;
}

public class SubmitDefectFixReportRequest
{
    public string? AgentName { get; set; }
    public List<DefectFixReportItemRequest> Items { get; set; } = new();
}

public class DefectFixReportItemRequest
{
    public string DefectId { get; set; } = string.Empty;
    public int ConfidenceScore { get; set; }
    public string? Analysis { get; set; }
    public string? FixSuggestion { get; set; }
    public string? CommitSha { get; set; }
    public string? ShortSha { get; set; }
    public string? CommitMessage { get; set; }
    public string? CommitUrl { get; set; }
    public string? Repository { get; set; }
    public string? Branch { get; set; }
    public int? PullRequestNumber { get; set; }
    public string? PullRequestUrl { get; set; }
    public string? PreviewUrl { get; set; }
    public string? VisualReportUrl { get; set; }
}

public class ReviewDefectFixItemRequest
{
    public string? ReviewNote { get; set; }
    public bool MarkResolved { get; set; }
}

public class CreateBatchShareRequest
{
    public string? ProjectId { get; set; }
    public string? FolderId { get; set; }
    public string? Title { get; set; }
    public int ExpiresInDays { get; set; } = 7;
    /// <summary>前端传入当前可见的缺陷 ID 列表，确保分享内容与列表一致</summary>
    public List<string>? DefectIds { get; set; }
}

public class UpdateDefectFixStatusRequest
{
    public List<DefectFixStatusItem> Items { get; set; } = new();
}

public class DefectFixStatusItem
{
    public string DefectId { get; set; } = string.Empty;
    public string? Resolution { get; set; }
    /// <summary>AI Agent 名称（用于标记 IsAiResolved）</summary>
    public string? AgentName { get; set; }
}

public class AutomationCommentRequest
{
    public string? RunId { get; set; }
    public string? AgentName { get; set; }
    public string Content { get; set; } = string.Empty;
}

public class SubmitAutomationCommitInfoRequest
{
    public string? RunId { get; set; }
    public string CommitSha { get; set; } = string.Empty;
    public string? ShortSha { get; set; }
    public string? CommitMessage { get; set; }
    public string? CommitUrl { get; set; }
    public string? Repository { get; set; }
    public string? Branch { get; set; }
    public int? PullRequestNumber { get; set; }
    public string? PullRequestUrl { get; set; }
    public string? PreviewUrl { get; set; }
    public string? VisualReportUrl { get; set; }
    public string? Resolution { get; set; }
    public string? AgentName { get; set; }
}

public class AutomationFixStatusRequest
{
    public string? RunId { get; set; }
    public string? Resolution { get; set; }
    public string? AgentName { get; set; }
}

public class StartDefectAutomationRunRequest
{
    public string? TriggerType { get; set; }
    public string? ProjectId { get; set; }
    public string? TeamId { get; set; }
    public string? Status { get; set; }
}

public class EnsureDefectAutomationAuthorizationRequest
{
    public bool ForceNew { get; set; }
    public int? TtlDays { get; set; }
    public string? ProjectId { get; set; }
    public string? TeamId { get; set; }
    public string? Status { get; set; }
}

public class StartDefectAutomationWorkflowRequest
{
    public string? RunId { get; set; }
    public string? DefectId { get; set; }
    public string? TriggerType { get; set; }
    public string? ProjectId { get; set; }
    public string? TeamId { get; set; }
    public string? Status { get; set; }
}

public class CompleteDefectAutomationWorkflowRequest
{
    public string? RunId { get; set; }
    public string DefectId { get; set; } = string.Empty;
    public string CommitSha { get; set; } = string.Empty;
    public string? ShortSha { get; set; }
    public string? CommitMessage { get; set; }
    public string? CommitUrl { get; set; }
    public string? Repository { get; set; }
    public string? Branch { get; set; }
    public int? PullRequestNumber { get; set; }
    public string? PullRequestUrl { get; set; }
    public string? PreviewUrl { get; set; }
    public string? VisualReportUrl { get; set; }
    public string? Resolution { get; set; }
    public string? AgentName { get; set; }
    public string? CompletionComment { get; set; }
}

public class BlockDefectAutomationWorkflowRequest
{
    public string RunId { get; set; } = string.Empty;
    public string? DefectId { get; set; }
    public string? FailureReason { get; set; }
    public string? FailurePhase { get; set; }
    public string? Comment { get; set; }
    public string? AgentName { get; set; }
    public bool StopRun { get; set; } = true;
}

public class FailDefectAutomationRunItemRequest
{
    public string? DefectId { get; set; }
    public string? FailureReason { get; set; }
    public string? FailurePhase { get; set; }
}

public class SubmitPublishedValidationReportRequest
{
    public string? VisualReportId { get; set; }
    public string? VisualReportUrl { get; set; }
    public string? KnowledgeBaseName { get; set; }
    public string? KnowledgeBaseDocId { get; set; }
    public string? KnowledgeBaseUrl { get; set; }
    public string? Verdict { get; set; }
    public string? Message { get; set; }
    public string? AgentName { get; set; }
}

public class AutomationCommitTraceInput
{
    public string? AgentName { get; set; }
    public string? AgentIdentifier { get; set; }
    public string? Repository { get; set; }
    public string? Branch { get; set; }
    public int? PullRequestNumber { get; set; }
    public string? PullRequestUrl { get; set; }
    public string? CommitSha { get; set; }
    public string? ShortSha { get; set; }
    public string? CommitMessage { get; set; }
    public string? CommitUrl { get; set; }
    public string? PreviewUrl { get; set; }
    public string? VisualReportUrl { get; set; }
}

public class AiCommentRequest
{
    /// <summary>AI Agent 名称（展示在消息中）</summary>
    public string? AgentName { get; set; }
    public List<AiCommentItem> Items { get; set; } = new();
}

public class AiCommentItem
{
    public string DefectId { get; set; } = string.Empty;
    /// <summary>评论内容（支持 Markdown）</summary>
    public string Content { get; set; } = string.Empty;
}

#endregion
