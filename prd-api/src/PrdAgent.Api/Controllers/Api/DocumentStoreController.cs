using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Net.WebSockets;
using Amazon.S3;
using COSXML.CosException;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Middleware;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.GitHub;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Api.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using DocStoreServices = PrdAgent.Infrastructure.Services.DocumentStore;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 文档空间 — 文档存储与知识管理基础设施
/// </summary>
[ApiController]
[Route("api/document-store")]
[Authorize]
[AdminController("document-store", AdminPermissionCatalog.DocumentStoreRead,
    WritePermission = AdminPermissionCatalog.DocumentStoreWrite)]
public partial class DocumentStoreController : ControllerBase
{
    /// <summary>AgentApiKey scope：读文档空间（满足 admin 权限 document-store.read，见 AdminPermissionMiddleware.HasScopeGrant）</summary>
    public const string ScopeRead = "document-store:read";
    /// <summary>AgentApiKey scope：写文档空间（替代 AI 超级密钥，最小权限归档验收报告）</summary>
    public const string ScopeWrite = "document-store:write";

    /// <summary>
    /// 对 GitHub 同步子文档手动触发同步时的专属错误码。
    /// 前端 userReadableError 按码取文案，因此这个码必须和前端登记的一致。
    /// </summary>
    public const string GithubChildEntrySyncErrorCode = "GITHUB_CHILD_ENTRY_SYNC";

    private readonly MongoDbContext _db;
    private readonly IAssetStorage _assetStorage;
    private readonly IFileContentExtractor _fileContentExtractor;
    private readonly IDocumentService _documentService;
    private readonly IRunEventStore _runEventStore;
    private readonly ISafeOutboundUrlValidator _urlValidator;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ITeamService _teams;
    private readonly ITeamActivityService _teamActivity;
    private readonly DocStoreServices.MentionService _mentions;
    private readonly DocStoreServices.DocumentVersionService _versions;
    private readonly IShortLinkService _shortLinks;
    private readonly IHostedSiteService _hostedSites;
    private readonly ILlmGateway _gateway;
    private readonly ILLMRequestContextAccessor _llmRequestContext;
    private readonly DocumentStoreAssetNormalizer _assetNormalizer;
    private readonly DocumentStoreLiveTranscriptionRelay _liveTranscriptionRelay;
    private readonly DocumentAssetCleanupService _documentAssetCleanup;
    private readonly GitHubUserConnectionService _githubConnections;
    private readonly ILogger<DocumentStoreController> _logger;

    /// <summary>20 MB per file</summary>
    private const long MaxUploadBytes = 20 * 1024 * 1024;
    /// <summary>录音实时上传的单个传输分片上限；前端默认切为 512 KB。</summary>
    private const long MaxRecordingChunkBytes = 1024 * 1024;
    // 单次对象存储请求最长可达 120 秒且会重试三次。过期阈值必须覆盖完整副作用
    // 周期；同时由 30 秒心跳续租，避免慢存储期间第二个 /complete 抢占并发覆写。
    private static readonly TimeSpan RecordingCompletionStaleLease = TimeSpan.FromMinutes(15);
    private static readonly TimeSpan RecordingCompletionLeaseHeartbeatInterval = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan RecordingOrphanChunkGrace = TimeSpan.FromDays(2);
    private static readonly TimeSpan RecordingCleanupStaleLease = TimeSpan.FromMinutes(10);
    private const int RecordingOrphanChunkScanLimit = 500;
    private const int RecordingExpiredCleanupBatchSize = 500;

    private sealed record StoredUploadAsset(StoredAsset Asset, string? StorageKey);

    private static string? TryGetLocalAssetStorageKey(string? url)
    {
        var value = (url ?? string.Empty).Trim();
        const string prefix = "/local-assets/";
        if (!value.StartsWith(prefix, StringComparison.Ordinal)) return null;

        var encodedKey = value[prefix.Length..];
        var suffixIndex = encodedKey.IndexOfAny(['?', '#']);
        if (suffixIndex >= 0) encodedKey = encodedKey[..suffixIndex];
        try
        {
            var segments = encodedKey
                .Split('/', StringSplitOptions.RemoveEmptyEntries)
                .Select(Uri.UnescapeDataString)
                .ToArray();
            if (segments.Length == 0 || segments.Any(segment => segment is "." or "..")) return null;
            return string.Join('/', segments);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>访问去重窗口（分钟）：同一访客在此窗口内重复打开/刷新同一文档只算一次访问</summary>
    private const int ViewDedupWindowMinutes = 30;

    private static readonly System.Text.Json.JsonSerializerOptions AgentRunJsonOptions = new()
    {
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
    };

    public DocumentStoreController(
        MongoDbContext db,
        IAssetStorage assetStorage,
        IFileContentExtractor fileContentExtractor,
        IDocumentService documentService,
        IRunEventStore runEventStore,
        ISafeOutboundUrlValidator urlValidator,
        IHttpClientFactory httpClientFactory,
        ITeamService teams,
        ITeamActivityService teamActivity,
        DocStoreServices.MentionService mentions,
        DocStoreServices.DocumentVersionService versions,
        IAdminPermissionService adminPermissions,
        IShortLinkService shortLinks,
        IHostedSiteService hostedSites,
        ILlmGateway gateway,
        ILLMRequestContextAccessor llmRequestContext,
        IConfiguration config,
        DocumentStoreAssetNormalizer assetNormalizer,
        DocumentStoreLiveTranscriptionRelay liveTranscriptionRelay,
        DocumentAssetCleanupService documentAssetCleanup,
        EntryContentWriteService entryContentWriter,
        GitHubUserConnectionService githubConnections,
        ILogger<DocumentStoreController> logger,
        KnowledgeIndexRefreshQueue? knowledgeIndexRefresh = null,
        DocumentStoreAssetProtocolService? assetProtocol = null,
        IDataProtectionProvider? dataProtectionProvider = null)
    {
        _db = db;
        _assetStorage = assetStorage;
        _fileContentExtractor = fileContentExtractor;
        _documentService = documentService;
        _runEventStore = runEventStore;
        _urlValidator = urlValidator;
        _httpClientFactory = httpClientFactory;
        _teams = teams;
        _teamActivity = teamActivity;
        _mentions = mentions;
        _versions = versions;
        _adminPermissions = adminPermissions;
        _shortLinks = shortLinks;
        _hostedSites = hostedSites;
        _gateway = gateway;
        _llmRequestContext = llmRequestContext;
        _config = config;
        _assetNormalizer = assetNormalizer;
        _liveTranscriptionRelay = liveTranscriptionRelay;
        _documentAssetCleanup = documentAssetCleanup;
        _entryContentWriter = entryContentWriter;
        _githubConnections = githubConnections;
        _logger = logger;
        _knowledgeIndexRefresh = knowledgeIndexRefresh ?? new KnowledgeIndexRefreshQueue(db, config);
        _assetProtocol = assetProtocol;
        _dataProtectionProvider = dataProtectionProvider;
    }

    private readonly EntryContentWriteService _entryContentWriter;
    private readonly KnowledgeIndexRefreshQueue _knowledgeIndexRefresh;
    private readonly DocumentStoreAssetProtocolService? _assetProtocol;
    private readonly IDataProtectionProvider? _dataProtectionProvider;

    private readonly IConfiguration _config;

    private readonly IAdminPermissionService _adminPermissions;

    /// <summary>本次请求的有效管理权限缓存（见 GetEffectivePermissionsAsync）</summary>
    private List<string>? _effectivePerms;

    private string GetUserId() => this.GetRequiredUserId();

    /// <summary>有效管理权限：优先读 AdminPermissionMiddleware 注入的 claims；
    /// stores/entries 业务路由已从该中间件豁免（豁免路由不注入 claims），此时回查权限服务。</summary>
    private async Task<List<string>> GetEffectivePermissionsAsync()
    {
        if (_effectivePerms != null) return _effectivePerms;
        var fromClaims = User.FindAll("permissions").Select(c => c.Value).ToList();
        if (fromClaims.Count > 0) return _effectivePerms = fromClaims;
        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var perms = await _adminPermissions.GetEffectivePermissionsAsync(GetUserId(), isRoot);
        return _effectivePerms = perms.ToList();
    }

    private async Task<User?> FindUserByAnyIdAsync(string userId)
    {
        return await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
    }

    // ── 团队作用域辅助 ──

    private static bool IsTeamShared(DocumentStore s, List<string> myTeamIds)
        => s.SharedTeamIds != null && s.SharedTeamIds.Any(myTeamIds.Contains);

    /// <summary>可写：拥有者 或 团队成员（决策 10 全员可编辑；不含 public）；项目库走项目成员判定</summary>
    private async Task<bool> CanWriteStoreAsync(DocumentStore s, string userId, List<string> myTeamIds)
        => s.OwnerId == userId || IsTeamShared(s, myTeamIds) || await IsPmProjectMemberAsync(s, userId, write: true)
           || await IsProductKnowledgeMemberAsync(s, userId)
           || await IsShituKnowledgeWritableAsync(s);

    /// <summary>可读：拥有者 或 公开 或 团队成员；项目库走项目成员判定（含观察者/干系人）；产品库走产品成员判定</summary>
    private async Task<bool> CanReadStoreAsync(DocumentStore s, string userId, List<string> myTeamIds)
        => s.OwnerId == userId || s.IsPublic || IsTeamShared(s, myTeamIds) || await IsPmProjectMemberAsync(s, userId, write: false)
           || await IsProductKnowledgeMemberAsync(s, userId)
           || await IsShituKnowledgeReadableAsync(s);

    private async Task<bool> IsShituKnowledgeReadableAsync(DocumentStore s)
    {
        if (string.IsNullOrEmpty(s.ShituCategoryRef)) return false;
        var permissions = await GetEffectivePermissionsAsync();
        return permissions.Contains(AdminPermissionCatalog.Super)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentUse)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentManage);
    }

    private async Task<bool> IsShituKnowledgeWritableAsync(DocumentStore s)
    {
        if (string.IsNullOrEmpty(s.ShituCategoryRef)) return false;
        var permissions = await GetEffectivePermissionsAsync();
        return permissions.Contains(AdminPermissionCatalog.Super)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentManage);
    }

    /// <summary>
    /// 产品知识库访问判定：仅当 store.ProductKnowledgeRef 非空时生效（格式 product:{id} / version:{id}）。
    /// 产品 owner、成员、全局产品管理权限（Super/ProductAgentAdmin/ProductAgentManage）均可读写
    /// （与 product-agent 的 FindAccessibleProductAsync 访问语义完全对齐）。
    /// </summary>
    private async Task<bool> IsProductKnowledgeMemberAsync(DocumentStore s, string userId)
    {
        if (Equals(HttpContext.Items[AdminPermissionMiddleware.ProductKnowledgeCollaborationKey], s.Id))
            return true;
        if (string.IsNullOrEmpty(s.ProductKnowledgeRef)) return false;
        // 与 ProductAgentController.CanManage() 对齐：全局产品管理权限可读写所有产品知识库。
        // 否则管理员能通过 find-or-create 拿到 storeId，却在本控制器被拒（"文档空间不存在"）。
        var permissions = await GetEffectivePermissionsAsync();
        if (permissions.Contains(AdminPermissionCatalog.Super)
            || permissions.Contains(AdminPermissionCatalog.ProductAgentAdmin)
            || permissions.Contains(AdminPermissionCatalog.ProductAgentManage))
            return true;
        var parts = s.ProductKnowledgeRef.Split(':', 2);
        if (parts.Length != 2) return false;
        string? productId = parts[0] switch
        {
            "product" => parts[1],
            "version" => (await _db.ProductVersions.Find(x => x.Id == parts[1] && !x.IsDeleted).FirstOrDefaultAsync())?.ProductId,
            _ => null,
        };
        if (string.IsNullOrEmpty(productId)) return false;
        var p = await _db.Products.Find(x => x.Id == productId && !x.IsDeleted).FirstOrDefaultAsync();
        if (p == null) return false;
        return p.OwnerId == userId || p.MemberIds.Contains(userId);
    }

    /// <summary>
    /// 项目知识库访问判定：仅当 store.PmProjectId 非空时生效。
    /// write=true → owner/leader/成员；write=false（读）→ 额外放行观察者与干系人。
    /// </summary>
    private async Task<bool> IsPmProjectMemberAsync(DocumentStore s, string userId, bool write)
    {
        if (string.IsNullOrEmpty(s.PmProjectId)) return false;
        var p = await _db.PmProjects.Find(x => x.Id == s.PmProjectId && !x.IsDeleted).FirstOrDefaultAsync();
        if (p == null) return false;
        if (p.OwnerId == userId || p.LeaderId == userId || p.MemberIds.Contains(userId)) return true;
        if (write) return false;
        return p.ObserverIds.Contains(userId) || (p.Stakeholders?.Any(st => st.UserId == userId) ?? false);
    }

    /// <summary>
    /// 判定本次写入是否"机器归档"（带 kind=acceptance-report 标记）。
    /// 机器归档对模板硬卡（缺项 422），人工手写软提醒（标记不合规但放行）。
    /// </summary>
    private static bool IsMachineTemplatedWrite(IReadOnlyDictionary<string, string>? metadata)
        => metadata != null && metadata.TryGetValue("kind", out var kind)
           && string.Equals(kind, "acceptance-report", StringComparison.OrdinalIgnoreCase);

    /// <summary>构造模板校验失败的 422 响应（缺失项清单写入 message）</summary>
    private IActionResult TemplateValidationError(KbTemplate template, IReadOnlyList<string> problems)
        => StatusCode(422, ApiResponse<object>.Fail(
            ErrorCodes.TEMPLATE_VALIDATION_FAILED,
            $"不符合知识库模板「{template.Label}」要求：{string.Join("；", problems)}"));

    /// <summary>加载并校验可写空间。无权返回错误 IActionResult，调用方据此短路</summary>
    private async Task<(DocumentStore? store, IActionResult? error)> LoadWritableStoreAsync(string storeId, string userId)
    {
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return (null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanWriteStoreAsync(store, userId, myTeamIds))
            return (null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        return (store, null);
    }

    /// <summary>加载并校验可读空间。无权时统一返回不存在，避免暴露空间存在性。</summary>
    private async Task<(DocumentStore? store, IActionResult? error)> LoadReadableStoreAsync(
        string storeId,
        string userId)
    {
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return (null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return (null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        return (store, null);
    }

    private async Task<(string userId, string userName, string? avatarFileName)> GetActorWithAvatarAsync()
    {
        var userId = GetUserId();
        var user = await FindUserByAnyIdAsync(userId);
        var userName = user != null && !string.IsNullOrWhiteSpace(user.DisplayName)
            ? user.DisplayName
            : (user?.Username ?? "未知用户");
        return (userId, userName, user?.AvatarFileName);
    }

    /// <summary>把动作记到 store 所分享的所有团队（store.SharedTeamIds 为空则 no-op）</summary>
    private async Task LogStoreActivityAsync(DocumentStore store, string userId, string action, string targetType, string? targetId, string? targetTitle)
    {
        if (store.SharedTeamIds == null || store.SharedTeamIds.Count == 0) return;
        await _teamActivity.LogForTeamsAsync(store.SharedTeamIds, TeamAppKey.DocumentStore, userId, action, targetType, targetId, targetTitle);
    }

    /// <summary>加载条目 + 其所属空间并校验可写（拥有者或团队成员）。无权返回错误 IActionResult</summary>
    private async Task<(DocumentEntry? entry, DocumentStore? store, IActionResult? error)> LoadWritableEntryAsync(string entryId, string userId)
    {
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));
        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanWriteStoreAsync(store, userId, myTeamIds))
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));
        return (entry, store, null);
    }

    /// <summary>加载可读条目；未发布写作草稿仅对知识库可写成员可见。</summary>
    private async Task<(DocumentEntry? entry, DocumentStore? store, IActionResult? error)> LoadReadableEntryAsync(string entryId, string userId)
    {
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));
        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在")));
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));
        if (entry.Writing != null && entry.Writing.Published == null && !await CanWriteStoreAsync(store, userId, myTeamIds))
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));
        return (entry, store, null);
    }

    /// <summary>
    /// 推断上传文件的 MIME。浏览器对 m4a/mp4/某些 wav 经常报 application/octet-stream，
    /// 必须按扩展名兜底，否则 LocalAssetStorage 会把音频强存为 .png。
    /// </summary>
    private static string InferMime(string? contentType, string? fileName)
    {
        var mime = contentType?.ToLowerInvariant() ?? "application/octet-stream";
        if ((mime == "application/octet-stream" || string.IsNullOrWhiteSpace(mime)) && !string.IsNullOrWhiteSpace(fileName))
        {
            var ext = Path.GetExtension(fileName).ToLowerInvariant();
            mime = ext switch
            {
                ".md" or ".mdc" => "text/markdown",
                ".txt" => "text/plain",
                ".pdf" => "application/pdf",
                ".doc" => "application/msword",
                ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                ".ppt" => "application/vnd.ms-powerpoint",
                ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                ".xls" => "application/vnd.ms-excel",
                ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".json" => "application/json",
                ".yaml" or ".yml" => "text/yaml",
                ".csv" => "text/csv",
                ".xml" => "application/xml",
                ".html" or ".htm" => "text/html",
                ".mp3" => "audio/mpeg",
                ".m4a" => "audio/mp4",
                ".wav" => "audio/wav",
                ".aac" => "audio/aac",
                ".ogg" or ".oga" => "audio/ogg",
                ".flac" => "audio/flac",
                ".weba" => "audio/webm",
                ".mp4" => "video/mp4",
                ".webm" => "video/webm",
                ".mov" => "video/quicktime",
                ".mkv" => "video/x-matroska",
                ".avi" => "video/x-msvideo",
                ".png" => "image/png",
                ".jpg" or ".jpeg" => "image/jpeg",
                ".gif" => "image/gif",
                ".webp" => "image/webp",
                ".svg" => "image/svg+xml",
                _ => mime,
            };
        }
        return mime;
    }

    private async Task<(string userId, string userName)> GetActorInfoAsync()
    {
        var userId = GetUserId();
        var user = await FindUserByAnyIdAsync(userId);
        var userName = user != null && !string.IsNullOrWhiteSpace(user.DisplayName)
            ? user.DisplayName
            : (user?.Username ?? "未知用户");
        return (userId, userName);
    }

    // ─────────────────────────────────────────────
    // 文档空间 CRUD
    // ─────────────────────────────────────────────

    /// <summary>创建文档空间</summary>
    [HttpPost("stores")]
    public async Task<IActionResult> CreateStore([FromBody] CreateDocumentStoreRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "空间名称不能为空"));

        var userId = GetUserId();

        var store = new DocumentStore
        {
            Name = request.Name.Trim(),
            Description = request.Description?.Trim(),
            OwnerId = userId,
            AppKey = request.AppKey?.Trim(),
            Tags = request.Tags ?? new List<string>(),
            IsPublic = request.IsPublic,
            TemplateKey = string.IsNullOrWhiteSpace(request.TemplateKey) ? null : request.TemplateKey.Trim()
        };

        await _db.DocumentStores.InsertOneAsync(store);

        _logger.LogInformation("[document-store] Store created: {StoreId} '{Name}' by {UserId}",
            store.Id, store.Name, userId);

        return Ok(ApiResponse<DocumentStore>.Ok(store));
    }

    /// <summary>
    /// 获取当前用户的快捷记录知识库；不存在时原子创建。
    /// 使用按用户确定的 _id，而不是按名称查找，用户重命名后仍会回到同一个库，
    /// 并发双击或多设备同时触发也不会创建重复知识库。
    /// </summary>
    [HttpPost("stores/quick-capture")]
    public async Task<IActionResult> GetOrCreateQuickCaptureStore(CancellationToken cancellationToken)
    {
        var userId = GetUserId();
        var storeId = QuickCaptureStorePolicy.BuildStoreId(userId);
        var now = DateTime.UtcNow;

        var update = Builders<DocumentStore>.Update
            .SetOnInsert(s => s.Name, QuickCaptureStorePolicy.Name)
            .SetOnInsert(s => s.Description, QuickCaptureStorePolicy.Description)
            .SetOnInsert(s => s.OwnerId, userId)
            .SetOnInsert(s => s.Tags, new List<string> { QuickCaptureStorePolicy.Tag })
            .SetOnInsert(s => s.IsPublic, false)
            .SetOnInsert(s => s.CreatedAt, now)
            .SetOnInsert(s => s.UpdatedAt, now);

        var store = await _db.DocumentStores.FindOneAndUpdateAsync<DocumentStore>(
            s => s.Id == storeId,
            update,
            new FindOneAndUpdateOptions<DocumentStore, DocumentStore>
            {
                IsUpsert = true,
                ReturnDocument = ReturnDocument.After,
            },
            cancellationToken);

        if (!string.Equals(store.OwnerId, userId, StringComparison.Ordinal))
        {
            _logger.LogError(
                "[document-store] Quick capture store identity collision: {StoreId}, requested by {UserId}, owned by {OwnerId}",
                storeId,
                userId,
                store.OwnerId);
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "快捷知识库身份冲突，请联系管理员"));
        }

        return Ok(ApiResponse<DocumentStore>.Ok(store));
    }

    /// <summary>获取文档空间列表。scope=team + teamId 时返回该团队共享的空间，默认返回我的</summary>
    [HttpGet("stores")]
    public async Task<IActionResult> ListStores(
        [FromQuery] int page = 1, [FromQuery] int pageSize = 20,
        [FromQuery] string? scope = null, [FromQuery] string? teamId = null)
    {
        var userId = GetUserId();
        pageSize = Math.Clamp(pageSize, 1, 100);
        page = Math.Max(1, page);

        FilterDefinition<DocumentStore> filter;
        if (string.Equals(scope, "team", StringComparison.OrdinalIgnoreCase))
        {
            var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
            if (!string.IsNullOrWhiteSpace(teamId))
            {
                if (!myTeamIds.Contains(teamId))
                    return Ok(ApiResponse<object>.Ok(new { items = new List<DocumentStore>(), total = 0, page, pageSize }));
                filter = Builders<DocumentStore>.Filter.AnyEq(s => s.SharedTeamIds, teamId);
            }
            else
            {
                // 团队空间聚合视图：不传 teamId = 我加入的所有团队的共享空间
                if (myTeamIds.Count == 0)
                    return Ok(ApiResponse<object>.Ok(new { items = new List<DocumentStore>(), total = 0, page, pageSize }));
                filter = Builders<DocumentStore>.Filter.AnyIn(s => s.SharedTeamIds, myTeamIds);
            }
        }
        else
        {
            // 我的知识库：排除项目库 / 产品库 / 识途库（专用 Agent 内嵌 tab 访问）
            filter = Builders<DocumentStore>.Filter.And(
                Builders<DocumentStore>.Filter.Eq(s => s.OwnerId, userId),
                Builders<DocumentStore>.Filter.Eq(s => s.PmProjectId, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ProductKnowledgeRef, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ShituCategoryRef, (string?)null));
        }

        var total = await _db.DocumentStores.CountDocumentsAsync(filter);
        var items = await _db.DocumentStores.Find(filter)
            .SortByDescending(s => s.UpdatedAt)
            .Skip((page - 1) * pageSize)
            .Limit(pageSize)
            .ToListAsync();

        return Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize }));
    }

    /// <summary>获取文档空间详情</summary>
    [HttpGet("stores/{storeId}")]
    public async Task<IActionResult> GetStore(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        // 每用户「最近打开」台账（首页继续上次）
        await RecentOpenTracker.TouchAsync(_db, userId, "document-store", store.Id);

        return Ok(ApiResponse<DocumentStore>.Ok(store));
    }

    /// <summary>更新文档空间信息</summary>
    [HttpPut("stores/{storeId}")]
    public async Task<IActionResult> UpdateStore(string storeId, [FromBody] UpdateDocumentStoreRequest request)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        var updates = new List<UpdateDefinition<DocumentStore>>();

        if (request.Name != null)
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.Name, request.Name.Trim()));
        if (request.Description != null)
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.Description, request.Description.Trim()));
        if (request.Tags != null)
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.Tags, request.Tags));
        if (request.IsPublic.HasValue)
        {
            if (Equals(HttpContext.Items[AdminPermissionMiddleware.ProductKnowledgeCollaborationKey], store!.Id)
                && store.OwnerId != userId
                && !User.HasClaim("permissions", AdminPermissionCatalog.Super)
                && !User.HasClaim("permissions", ProductPermissionRules.MapAdmin))
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "仅空间所有者或 MAP 管理员可更改公开状态。"));
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.IsPublic, request.IsPublic.Value));
        }
        if (request.TemplateKey != null)
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.TemplateKey,
                string.IsNullOrWhiteSpace(request.TemplateKey) ? null : request.TemplateKey.Trim()));
        if (request.TagColors != null)
        {
            // 仅接受白名单调色板 key，其他值丢弃
            var allowed = new HashSet<string> { "red", "orange", "yellow", "green", "teal", "blue", "purple", "gray" };
            var sanitized = request.TagColors
                .Where(kv => !string.IsNullOrWhiteSpace(kv.Key) && allowed.Contains(kv.Value))
                .ToDictionary(kv => kv.Key.Trim(), kv => kv.Value);
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.TagColors, sanitized));
        }
        if (request.Categories != null)
        {
            // 去空、去重、保序
            var cats = request.Categories
                .Select(c => (c ?? "").Trim())
                .Where(c => c.Length > 0)
                .Distinct()
                .ToList();
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.Categories, cats));
        }
        if (request.DefaultSortMode != null)
        {
            // 排序偏好服务端持久化（换设备/重登录/刷新都保持）。空串=清除回模板默认。
            var allowedSorts = new HashSet<string>
            {
                "default", "created-desc", "created-asc", "updated-desc", "updated-asc", "title-asc",
            };
            var sort = request.DefaultSortMode.Trim();
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.DefaultSortMode,
                allowedSorts.Contains(sort) ? sort : null));
        }

        updates.Add(Builders<DocumentStore>.Update.Set(s => s.UpdatedAt, DateTime.UtcNow));

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update.Combine(updates));

        var updated = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        return Ok(ApiResponse<DocumentStore>.Ok(updated!));
    }

    /// <summary>设置/清除主文档</summary>
    [HttpPut("stores/{storeId}/primary-entry")]
    public async Task<IActionResult> SetPrimaryEntry(string storeId, [FromBody] SetPrimaryEntryRequest request)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        // 如果设置主文档，校验条目存在且属于该空间
        if (!string.IsNullOrEmpty(request.EntryId))
        {
            var entry = await _db.DocumentEntries.Find(
                e => e.Id == request.EntryId && e.StoreId == storeId).FirstOrDefaultAsync();
            if (entry == null)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在或不属于此空间"));
        }

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Set(s => s.PrimaryEntryId, string.IsNullOrEmpty(request.EntryId) ? null : request.EntryId)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Primary entry set: store={StoreId} entry={EntryId} by {UserId}",
            storeId, request.EntryId ?? "(cleared)", userId);

        return Ok(ApiResponse<object>.Ok(new { primaryEntryId = request.EntryId }));
    }

    /// <summary>知识库移入回收站，保留正文、附件与关联历史，30 天内由创建者恢复。
    /// 仅 owner 可删——团队成员能写条目不等于能隐藏整个知识库。</summary>
    [HttpDelete("stores/{storeId}")]
    public async Task<IActionResult> DeleteStore(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStoresIncludingTrash.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));
        if (store.OwnerId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有创建者可以删除文档空间"));

        return await MoveStoreToTrashAsync(store, userId);
    }

    /// <summary>向空间添加文档条目</summary>
    [HttpPost("stores/{storeId}/entries")]
    public async Task<IActionResult> AddEntry(string storeId, [FromBody] AddDocumentEntryRequest request)
    {
        var (userId, userName, avatarFileName) = await GetActorWithAvatarAsync();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        if (string.IsNullOrWhiteSpace(request.Title))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文档标题不能为空"));

        // 模板校验：store 命中模板时校验必填 metadata。
        // 机器归档（kind=acceptance-report）缺项硬卡 422；人工手写软提醒（标记 templateCompliant=false 放行）。
        var metadata = request.Metadata ?? new Dictionary<string, string>();
        var template = AcceptanceTemplateRegistry.FindByKey(store!.TemplateKey);
        if (template != null)
        {
            var problems = AcceptanceTemplateRegistry.ValidateMetadata(template, metadata);
            if (problems.Count > 0)
            {
                if (IsMachineTemplatedWrite(metadata))
                    return TemplateValidationError(template, problems);
                metadata["templateCompliant"] = "false";
            }
        }

        var entry = new DocumentEntry
        {
            StoreId = storeId,
            ParentId = string.IsNullOrEmpty(request.ParentId) ? null : request.ParentId,
            DocumentId = request.DocumentId,
            AttachmentId = request.AttachmentId,
            Title = request.Title.Trim(),
            Summary = request.Summary?.Trim(),
            SourceType = DocumentSourceType.All.Contains(request.SourceType ?? "")
                ? request.SourceType!
                : DocumentSourceType.Upload,
            ContentType = request.ContentType ?? string.Empty,
            FileSize = request.FileSize,
            Tags = request.Tags ?? new List<string>(),
            Category = string.IsNullOrWhiteSpace(request.Category) ? null : request.Category.Trim(),
            Metadata = metadata,
            CreatedBy = userId,
            CreatedByName = userName,
            CreatedByAvatarFileName = avatarFileName,
            UpdatedBy = userId,
            UpdatedByName = userName,
            // 新建文档立即带 NEW 徽标（前端按 24h 内判定），24h 后自动消失
            LastChangedAt = DateTime.UtcNow,
        };

        await _db.DocumentEntries.InsertOneAsync(entry);

        // 更新空间文档计数
        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Inc(s => s.DocumentCount, 1)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Entry added: {EntryId} to store {StoreId} by {UserId}",
            entry.Id, storeId, userId);

        await LogStoreActivityAsync(store!, userId, TeamActivityAction.EntryCreated, "entry", entry.Id, entry.Title);

        return Ok(ApiResponse<DocumentEntry>.Ok(entry));
    }

    /// <summary>创建文件夹</summary>
    [HttpPost("stores/{storeId}/folders")]
    public async Task<IActionResult> CreateFolder(string storeId, [FromBody] CreateDocStoreFolderRequest request)
    {
        var (userId, userName, avatarFileName) = await GetActorWithAvatarAsync();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        if (string.IsNullOrWhiteSpace(request.Name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹名称不能为空"));

        // 校验父文件夹存在且是文件夹
        if (!string.IsNullOrEmpty(request.ParentId))
        {
            var parent = await _db.DocumentEntries.Find(
                e => e.Id == request.ParentId && e.StoreId == storeId && e.IsFolder).FirstOrDefaultAsync();
            if (parent == null)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "父文件夹不存在"));
        }

        var folder = new DocumentEntry
        {
            StoreId = storeId,
            ParentId = string.IsNullOrEmpty(request.ParentId) ? null : request.ParentId,
            IsFolder = true,
            Title = request.Name.Trim(),
            SourceType = DocumentSourceType.Upload,
            ContentType = "application/x-folder",
            CreatedBy = userId,
            CreatedByName = userName,
            CreatedByAvatarFileName = avatarFileName,
            UpdatedBy = userId,
            UpdatedByName = userName,
        };

        await _db.DocumentEntries.InsertOneAsync(folder);

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Inc(s => s.DocumentCount, 1)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Folder created: {FolderId} '{Name}' in store {StoreId}",
            folder.Id, request.Name, storeId);

        return Ok(ApiResponse<DocumentEntry>.Ok(folder));
    }

    /// <summary>获取空间内的文档条目列表（支持 parentId 层级 + 分类/标签/关联版本过滤）</summary>
    [HttpGet("stores/{storeId}/entries")]
    public async Task<IActionResult> ListEntries(
        string storeId,
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 200,
        [FromQuery] string? sourceType = null,
        [FromQuery] string? keyword = null,
        [FromQuery] string? parentId = null,
        [FromQuery] bool all = false,
        [FromQuery] bool searchContent = false,
        [FromQuery] string? category = null,
        [FromQuery] string? tag = null,
        [FromQuery] string? versionId = null,
        [FromQuery] bool excludeFolders = false,
        [FromQuery] bool navigation = false,
        [FromQuery] string? cursor = null)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var canWrite = await CanWriteStoreAsync(store, userId, myTeamIds);
        pageSize = Math.Clamp(pageSize, 1, navigation ? 2000 : 500);
        page = Math.Max(1, page);

        DocumentEntryCursor? position = null;
        if (navigation)
        {
            if (!string.IsNullOrEmpty(cursor) && !DocumentEntryCursor.TryDecode(cursor, storeId, out position))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分页位置已失效，请重新加载"));
            position ??= new DocumentEntryCursor(storeId, DateTime.UtcNow, "");
        }

        var filterBuilder = Builders<DocumentEntry>.Filter;
        var filter = filterBuilder.Eq(e => e.StoreId, storeId);
        if (!canWrite)
            filter &= filterBuilder.Where(e => e.Writing == null || e.Writing.Published != null);

        // 按层级过滤：all=true 返回全部，否则按 parentId 过滤
        if (!all && string.IsNullOrWhiteSpace(keyword))
        {
            if (string.IsNullOrEmpty(parentId))
            {
                // 根级：ParentId == null 或 ParentId 字段不存在（兼容旧数据）
                filter &= filterBuilder.Or(
                    filterBuilder.Eq(e => e.ParentId, null),
                    filterBuilder.Exists(e => e.ParentId, false));
            }
            else
                filter &= filterBuilder.Eq(e => e.ParentId, parentId);
        }

        if (!string.IsNullOrWhiteSpace(sourceType))
            filter &= filterBuilder.Eq(e => e.SourceType, sourceType);

        // 分类过滤："__none__" 表示未分类（Category 为空）
        if (!string.IsNullOrWhiteSpace(category))
        {
            filter &= category == "__none__"
                ? filterBuilder.Or(
                    filterBuilder.Eq(e => e.Category, null),
                    filterBuilder.Eq(e => e.Category, string.Empty),
                    filterBuilder.Exists(e => e.Category, false))
                : filterBuilder.Eq(e => e.Category, category);
        }

        if (!string.IsNullOrWhiteSpace(tag))
            filter &= filterBuilder.AnyEq(e => e.Tags, tag);

        if (!string.IsNullOrWhiteSpace(versionId))
            filter &= filterBuilder.AnyEq(e => e.VersionIds, versionId);

        // 知识列表视图只看文档，不混文件夹（文件夹治理走独立 tab）
        if (excludeFolders)
            filter &= filterBuilder.Eq(e => e.IsFolder, false);

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            // 关键词按字面量处理：转义正则元字符，避免 [draft] / v1.0 / foo( 等
            // 被当作正则误匹配或非法正则导致请求失败（行为对齐原本地 includes）。
            var kw = System.Text.RegularExpressions.Regex.Escape(keyword.Trim());
            var searchFilters = new List<FilterDefinition<DocumentEntry>>
            {
                filterBuilder.Regex(e => e.Title, new MongoDB.Bson.BsonRegularExpression(kw, "i")),
                filterBuilder.Regex(e => e.Summary, new MongoDB.Bson.BsonRegularExpression(kw, "i")),
            };

            // 正文与阅读接口同源；旧 ContentIndex 只有前 2000 字且可能过期，不作为正文事实源。
            if (searchContent)
            {
                var contentMatches = await DocumentEntryContentSearch.FindAsync(_db,
                    filter & !filterBuilder.Or(searchFilters), kw, HttpContext.RequestAborted);
                searchFilters.Add(filterBuilder.In(e => e.Id, contentMatches));
            }

            filter &= filterBuilder.Or(searchFilters);
        }

        // 导航采用不可变 ID 游标；同毫秒创建、插入与删除不会移动已读页面的边界。
        var total = await _db.DocumentEntries.CountDocumentsAsync(filter, cancellationToken: HttpContext.RequestAborted);
        List<DocumentEntry> items;
        string? nextCursor = null;
        // 大库首屏只需一批可见行，后续仍按调用方批量补齐；小库一页返回完整目录。
        if (position != null && string.IsNullOrEmpty(position.AfterId)
            && string.IsNullOrWhiteSpace(keyword) && total > 500)
            pageSize = Math.Min(pageSize, 100);
        if (position != null)
        {
            items = await _db.DocumentEntries.Find(filter & position.Filter())
                .SortBy(e => e.Id)
                .Project<DocumentEntry>(Builders<DocumentEntry>.Projection.Exclude(e => e.ContentIndex))
                .Limit(pageSize + 1).ToListAsync(HttpContext.RequestAborted);
            if (items.Count > pageSize)
            {
                items.RemoveAt(items.Count - 1);
                nextCursor = (position with { AfterId = items[^1].Id }).Encode();
            }
        }
        else
        {
            items = await _db.DocumentEntries.Find(filter)
                .SortByDescending(e => e.IsFolder)
                .ThenByDescending(e => e.CreatedAt)
                .ThenBy(e => e.Id)
                .Skip((page - 1) * pageSize).Limit(pageSize).ToListAsync(HttpContext.RequestAborted);
        }

        // 标黄用：本批文档里哪些存在「单篇」有效分享（未撤销 + 未过期）
        // 过期判定放内存做，规避可空 DateTime 进 Mongo 表达式树
        var now = DateTime.UtcNow;
        var pageEntryIds = items.Where(e => !e.IsFolder).Select(e => e.Id).ToHashSet();
        var storeShareLinks = await _db.DocumentStoreShareLinks
            .Find(l => l.StoreId == storeId && !l.IsRevoked && pageEntryIds.Contains(l.EntryId!))
            .ToListAsync(HttpContext.RequestAborted);
        var sharedEntryIds = storeShareLinks
            .Where(l => !string.IsNullOrEmpty(l.EntryId) && (l.ExpiresAt == null || l.ExpiresAt > now) && pageEntryIds.Contains(l.EntryId!))
            .Select(l => l.EntryId!)
            .Distinct()
            .ToList();

        return Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize, sharedEntryIds, canWrite, nextCursor }));
    }

    /// <summary>
    /// Phase 2：获取知识库的目录（文件夹）列表，供「另存到指定目录」选择器 + 智能体感知目录结构用。
    /// 只返回文件夹（轻量投影 id/title/parentId），前端据 parentId 自行拼成树。
    /// </summary>
    [HttpGet("stores/{storeId}/folders")]
    public async Task<IActionResult> ListFolders(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var folders = await _db.DocumentEntries
            .Find(e => e.StoreId == storeId && e.IsFolder)
            .Project(e => new { e.Id, e.Title, e.ParentId })
            .ToListAsync();

        return Ok(ApiResponse<object>.Ok(new { folders }));
    }

    /// <summary>
    /// 跨知识库的「最近」文档流：把刚新增/刚改过的内容平铺成一条时间线。
    /// 用户诉求原话是「我总是找不到我刚刚新增的内容」——按库分组的卡片列表答不了这个问题，
    /// 因为新内容藏在某一张卡片的第二层里，得先想起来它当时存进了哪个库。
    ///
    /// 作用域与「我的空间 + 团队空间」两个 tab 的并集一致，不多给也不少给：
    /// 自己拥有的普通库（排除项目/产品/识途三类专用库，与 ListStoresWithPreview 的 mine 口径同源）
    /// ∪ 我所在团队被共享进来的库。没有任何可见库时直接返回空，不落到全表扫描。
    /// </summary>
    [HttpGet("entries/recent")]
    public async Task<IActionResult> ListRecentEntries([FromQuery] int limit = 50)
    {
        var userId = GetUserId();
        limit = Math.Clamp(limit, 1, 200);

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        // 没有团队时不拼一条恒假分支：驱动对常量谓词的翻译没有保证，
        // 少一个分支比多一个「看着对但可能翻译不出去」的分支安全。
        var visibleStoreBranches = new List<FilterDefinition<DocumentStore>>
        {
            Builders<DocumentStore>.Filter.And(
                Builders<DocumentStore>.Filter.Eq(s => s.OwnerId, userId),
                Builders<DocumentStore>.Filter.Eq(s => s.PmProjectId, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ProductKnowledgeRef, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ShituCategoryRef, (string?)null)),
        };
        if (myTeamIds.Count > 0)
            visibleStoreBranches.Add(Builders<DocumentStore>.Filter.AnyIn(s => s.SharedTeamIds, myTeamIds));
        var visibleStoreFilter = Builders<DocumentStore>.Filter.Or(visibleStoreBranches);

        var visibleStores = await _db.DocumentStores.Find(visibleStoreFilter)
            .Project(s => new { s.Id, s.Name })
            .ToListAsync();
        if (visibleStores.Count == 0)
            return Ok(ApiResponse<object>.Ok(new { items = new List<object>() }));

        var storeNameById = visibleStores
            .GroupBy(s => s.Id)
            .ToDictionary(g => g.Key, g => g.First().Name);
        var visibleStoreIds = storeNameById.Keys.ToList();

        // 文件夹本身不是「内容」，GitHub 目录订阅节点同理（与卡片预览口径一致）。
        var entries = await _db.DocumentEntries
            .Find(Builders<DocumentEntry>.Filter.And(
                Builders<DocumentEntry>.Filter.In(e => e.StoreId, visibleStoreIds),
                Builders<DocumentEntry>.Filter.Eq(e => e.IsFolder, false),
                Builders<DocumentEntry>.Filter.Ne(e => e.SourceType, DocumentSourceType.GithubDirectory)))
            .SortByDescending(e => e.UpdatedAt)
            .Limit(limit)
            .ToListAsync();

        var items = entries.Select(e => new
        {
            id = e.Id,
            storeId = e.StoreId,
            storeName = storeNameById.GetValueOrDefault(e.StoreId, string.Empty),
            title = e.Title,
            contentType = e.ContentType,
            tags = e.Tags ?? new List<string>(),
            createdAt = e.CreatedAt,
            updatedAt = e.UpdatedAt,
            // 「新增」和「改过」要分开说：用户找的通常是前者，前端据此打不同的标。
            // 判据放服务端，避免前端各算一遍再漂移（frontend-architecture.md 单一数据源）。
            isNew = (e.UpdatedAt - e.CreatedAt) < TimeSpan.FromMinutes(1),
            createdByName = e.CreatedByName,
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>获取文档条目详情</summary>
    [HttpGet("entries/{entryId}")]
    public async Task<IActionResult> GetEntry(string entryId)
    {
        var userId = GetUserId();
        var (entry, _, error) = await LoadReadableEntryAsync(entryId, userId);
        if (error != null) return error;

        return Ok(ApiResponse<DocumentEntry>.Ok(entry!));
    }

    /// <summary>更新文档条目信息</summary>
    [HttpPut("entries/{entryId}")]
    public async Task<IActionResult> UpdateEntry(string entryId, [FromBody] UpdateDocumentEntryRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var (entry, store, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;

        if (entry!.Writing != null && (request.Title != null || request.Summary != null || request.ContentType != null))
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在作者工作区编辑并审核发布"));

        var updates = new List<UpdateDefinition<DocumentEntry>>();

        if (request.Title != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.Title, request.Title.Trim()));
        if (request.Summary != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.Summary, request.Summary.Trim()));
        if (request.Tags != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.Tags, request.Tags));
        if (request.Category != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.Category,
                string.IsNullOrWhiteSpace(request.Category) ? null : request.Category.Trim()));
        if (request.Metadata != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.Metadata, request.Metadata));
        if (request.VersionIds != null)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.VersionIds, request.VersionIds));
        if (!string.IsNullOrWhiteSpace(request.ContentType))
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.ContentType, request.ContentType));
        if (request.SortOrder.HasValue)
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.SortOrder, request.SortOrder.Value));

        // 纯排序写入（拖拽自定义顺序）不 bump UpdatedAt/UpdatedBy，也不记团队动态：
        // 排序是目录元数据而非内容更新——否则一次拖拽重编号会把整批文档顶到
        // 「最近更新」最前并点亮 NEW 徽标，还会刷屏团队动态。
        var isPureSortUpdate = request.SortOrder.HasValue
            && request.Title == null && request.Summary == null && request.Tags == null
            && request.Category == null && request.Metadata == null && request.VersionIds == null
            && string.IsNullOrWhiteSpace(request.ContentType);
        if (!isPureSortUpdate)
        {
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.UpdatedAt, DateTime.UtcNow));
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.UpdatedBy, userId));
            updates.Add(Builders<DocumentEntry>.Update.Set(e => e.UpdatedByName, userName));
        }

        await _db.DocumentEntries.UpdateOneAsync(
            e => e.Id == entryId,
            Builders<DocumentEntry>.Update.Combine(updates));

        var updated = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (!isPureSortUpdate)
            await LogStoreActivityAsync(store!, userId, TeamActivityAction.EntryUpdated, "entry", entryId, updated?.Title);
        return Ok(ApiResponse<DocumentEntry>.Ok(updated!));
    }

    /// <summary>条目移入回收站；文件夹及其正常子项同批回收，保留原目录、正文、附件和历史。</summary>
    [HttpDelete("entries/{entryId}")]
    public async Task<IActionResult> DeleteEntry(string entryId)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntriesIncludingTrash.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));
        var (store, error) = await LoadWritableStoreAsync(entry.StoreId, userId);
        if (error != null) return error;
        return await MoveEntryToTrashAsync(entry, store!, userId);
    }

    /// <summary>移动文档条目到其他文件夹</summary>
    [HttpPut("entries/{entryId}/move")]
    public async Task<IActionResult> MoveEntry(string entryId, [FromBody] MoveEntryRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var (entry, store, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // 验证目标文件夹存在
        if (!string.IsNullOrEmpty(request.ParentId))
        {
            var folder = await _db.DocumentEntries.Find(
                e => e.Id == request.ParentId && e.StoreId == entry.StoreId && e.IsFolder).FirstOrDefaultAsync();
            if (folder == null)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "目标文件夹不存在"));
        }

        await _db.DocumentEntries.UpdateOneAsync(
            e => e.Id == entryId,
            Builders<DocumentEntry>.Update
                .Set(e => e.ParentId, string.IsNullOrEmpty(request.ParentId) ? null : request.ParentId)
                .Set(e => e.UpdatedBy, userId)
                .Set(e => e.UpdatedByName, userName)
                .Set(e => e.UpdatedAt, DateTime.UtcNow));

        return Ok(ApiResponse<object>.Ok(new { moved = true }));
    }

    /// <summary>更新文档内容（在线编辑）</summary>
    [HttpPut("entries/{entryId}/content")]
    public async Task<IActionResult> UpdateEntryContent(string entryId, [FromBody] UpdateEntryContentRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var (entry, store, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null || store is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        if (request.ExpectedUpdatedAt is { } expected && entry.UpdatedAt != expected)
            return Conflict(ApiResponse<object>.Fail("DOCUMENT_CONTENT_CONFLICT", "文档已有新版本，未覆盖其他修改。请刷新后重新选取。"));
        if (entry.Writing != null) return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在作者工作区编辑并审核发布"));
        if (entry.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持编辑"));

        var normalized = await _assetNormalizer.NormalizeAsync(
            request.Content ?? string.Empty,
            request.Assets?.Select(a => new DocumentStoreInlineAsset(
                a.Name,
                a.Caption,
                a.Mime,
                a.Base64,
                a.FileName,
                a.ExtensionHint)),
            new DocumentStoreAssetNormalizationOptions(request.AssetDomain),
            HttpContext.RequestAborted);
        var content = normalized.Content;

        // 模板校验：store 命中模板时校验正文必备 section。
        // 机器归档（entry.metadata.kind=acceptance-report）缺 section 硬卡 422；人工手写软提醒放行。
        var contentTemplate = AcceptanceTemplateRegistry.FindByKey(store.TemplateKey);
        bool? contentCompliant = null;
        if (contentTemplate != null)
        {
            var sectionProblems = AcceptanceTemplateRegistry.ValidateContentSections(contentTemplate, content);
            if (sectionProblems.Count > 0 && IsMachineTemplatedWrite(entry.Metadata))
                return TemplateValidationError(contentTemplate, sectionProblems);
            // 合规 = 正文 section 齐 且 必填 metadata 齐。否则会把 AddEntry 标的 false 误覆盖成 true。
            var metaProblems = AcceptanceTemplateRegistry.ValidateMetadata(contentTemplate, entry.Metadata);
            contentCompliant = sectionProblems.Count == 0 && metaProblems.Count == 0;
        }

        TaskExecutionIdentity? indexRefreshIdentity = null;
        if (await _knowledgeIndexRefresh.ShouldRefreshAsync(entry, store, userId))
            indexRefreshIdentity = await HttpContext.RequestServices
                .GetRequiredService<PrdAgent.Api.Services.BackgroundTasks.TaskAdmissionService>()
                .AdmitAuthenticatedPaidBranchAsync(HttpContext, CancellationToken.None);

        // 核心写入（ParsedPrd 内容寻址 + 摘要索引 + 重锚评论 + 重算双链 + 双版本快照）
        // 抽取到 EntryContentWriteService，与版本恢复 / 自动补链批处理共用同一条路径。
        var writeResult = await _entryContentWriter.WriteAsync(
            entry, store, content, userId, userName,
            DocumentVersionSource.Edit, contentTypeOverride: request.ContentType,
            expectedUpdatedAt: request.ExpectedUpdatedAt, textRange: request.TextRange);

        if (writeResult.Conflicted)
            return Conflict(ApiResponse<object>.Fail("DOCUMENT_TRASH_CONFLICT", "内容已被删除或发生变化，请刷新后重试"));

        KnowledgeIndexRefreshStatus? knowledgeIndex = null;
        if (indexRefreshIdentity is not null)
        {
            using var refreshScope = TaskExecutionContext.Enter(indexRefreshIdentity);
            try
            {
                knowledgeIndex = await _knowledgeIndexRefresh.EnqueueAsync(entry, writeResult.DocumentId,
                    writeResult.UpdatedAt, userId, indexRefreshIdentity.PermitId);
            }
            catch (Exception refreshError)
            {
                _logger.LogError(refreshError, "Knowledge index refresh queue failed entry={EntryId}", entryId);
                knowledgeIndex = new KnowledgeIndexRefreshStatus("failed", null, writeResult.UpdatedAt,
                    KnowledgeIndexRefreshQueue.TargetSeconds, null, false, "KB_INDEX_QUEUE_FAILED",
                    "索引任务入队未确认，请核对状态后明确重新索引",
                    "正文已保存，索引刷新入队未确认；旧内容已排除", false);
            }
        }

        // 模板库的人工写入：持久化合规标记，前端可据此提示「缺 需求一一对应表」
        if (contentCompliant.HasValue)
        {
            await _db.DocumentEntries.UpdateOneAsync(
                e => e.Id == entryId,
                Builders<DocumentEntry>.Update.Set("Metadata.templateCompliant", contentCompliant.Value ? "true" : "false"));
        }

        await LogStoreActivityAsync(store, userId, TeamActivityAction.EntryUpdated, "entry", entryId, entry.Title);

        return Ok(ApiResponse<object>.Ok(new
        {
            updated = true,
            updatedAt = writeResult.UpdatedAt,
            knowledgeIndex,
            updatedBy = userId,
            updatedByName = userName,
            inlineCommentsRebound = writeResult.Rebound,
            inlineCommentsOrphaned = writeResult.Orphaned,
            mentionsWritten = writeResult.MentionsWritten,
        }));
    }

    /// <summary>当前正文索引状态；仅回读，不创建任务、许可或模型调用。</summary>
    [HttpGet("entries/{entryId}/knowledge-index")]
    public async Task<IActionResult> GetKnowledgeIndexStatus(string entryId)
    {
        var userId = GetUserId();
        var (entry, _, error) = await LoadReadableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));
        return Ok(ApiResponse<KnowledgeIndexRefreshStatus>.Ok(await _knowledgeIndexRefresh.GetStatusAsync(entry, userId)));
    }

    // ───────────────────────── 知识库版本控制 ─────────────────────────

    /// <summary>列出某条文档的历史版本（按版本号倒序，不含正文）。</summary>
    [HttpGet("entries/{entryId}/versions")]
    public async Task<IActionResult> ListEntryVersions(string entryId, [FromQuery] int page = 1, [FromQuery] int pageSize = 30)
    {
        var userId = GetUserId();
        // 版本历史属编辑能力：要求写权限，否则公开库的只读访客也能拉到历史版本（含作者已删除的旧正文）—— Codex P1
        var (entry, _, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var (items, total) = await _versions.ListAsync(entryId, page, pageSize);
        return Ok(ApiResponse<object>.Ok(new
        {
            items = items.Select(v => new
            {
                id = v.Id,
                versionNumber = v.VersionNumber,
                charCount = v.CharCount,
                sizeBytes = v.SizeBytes,
                source = v.Source,
                v.TextChange,
                restoredFromVersionId = v.RestoredFromVersionId,
                createdBy = v.CreatedBy,
                createdByName = v.CreatedByName,
                createdAt = v.CreatedAt,
            }),
            total,
            page,
            pageSize,
        }));
    }

    /// <summary>取某个历史版本的完整正文（用于预览 / diff）。</summary>
    [HttpGet("entries/{entryId}/versions/{versionId}")]
    public async Task<IActionResult> GetEntryVersion(string entryId, string versionId)
    {
        var userId = GetUserId();
        // 返回完整历史正文：必须写权限，避免公开库只读访客取回作者已删除的旧内容 —— Codex P1
        var (entry, _, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var version = await _versions.GetAsync(versionId);
        if (version == null || version.EntryId != entryId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本不存在"));

        return Ok(ApiResponse<object>.Ok(new
        {
            id = version.Id,
            versionNumber = version.VersionNumber,
            content = version.Content,
            charCount = version.CharCount,
            sizeBytes = version.SizeBytes,
            source = version.Source,
            version.TextChange,
            restoredFromVersionId = version.RestoredFromVersionId,
            createdBy = version.CreatedBy,
            createdByName = version.CreatedByName,
            createdAt = version.CreatedAt,
        }));
    }

    /// <summary>
    /// 恢复某个历史版本：把该版本正文写回当前正文。
    /// 恢复前会先把「当前正文」快照保留（去重，外部同步覆盖过的内容也能找回），
    /// 再写入目标版本内容并记一条 source=restore 的新版本。<b>全程只写文本，不删除任何图片资产。</b>
    /// </summary>
    [HttpPost("entries/{entryId}/versions/{versionId}/restore")]
    public async Task<IActionResult> RestoreEntryVersion(string entryId, string versionId)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var (entry, store, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null || store is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));
        if (entry.Writing != null) return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在作者工作区编辑并审核发布"));
        if (entry.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持版本恢复"));

        var version = await _versions.GetAsync(versionId);
        if (version == null || version.EntryId != entryId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本不存在"));

        var updatedAt = await ApplyContentToEntryAsync(
            entry, store, version.Content, userId, userName, DocumentVersionSource.Restore, versionId);
        await LogStoreActivityAsync(store, userId, TeamActivityAction.EntryUpdated, "entry", entryId, entry.Title);

        if (updatedAt == null)
            return Conflict(ApiResponse<object>.Fail("DOCUMENT_TRASH_CONFLICT", "内容已被删除或发生变化，请刷新后重试"));

        return Ok(ApiResponse<object>.Ok(new
        {
            restored = true,
            fromVersionNumber = version.VersionNumber,
            updatedAt,
        }));
    }

    /// <summary>
    /// 把一段正文写入条目（解析存 ParsedPrd + 更新摘要/索引 + 重锚评论 + 重算双链 + 版本快照）。
    /// 供版本恢复复用；核心写入路径抽取在 EntryContentWriteService，与 UpdateEntryContent 保持一致。
    /// </summary>
    private async Task<DateTime?> ApplyContentToEntryAsync(
        DocumentEntry entry, DocumentStore store, string content,
        string userId, string? userName, string source, string? restoredFromVersionId)
    {
        var normalized = await _assetNormalizer.NormalizeAsync(
            content ?? string.Empty,
            null,
            null,
            HttpContext.RequestAborted);
        content = normalized.Content;
        var result = await _entryContentWriter.WriteAsync(
            entry, store, content, userId, userName, source, restoredFromVersionId);
        return result.Conflicted ? null : result.UpdatedAt;
    }

    /// <summary>
    /// 知识库大小统计：聚合正文字节、附件字节、图片附件字节/数量、历史版本占用，
    /// 供前端在库卡片/详情展示「这个知识库有多大」。
    /// </summary>
    [HttpGet("stores/{storeId}/size")]
    public async Task<IActionResult> GetStoreSize(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var entries = await _db.DocumentEntries
            .Find(e => e.StoreId == storeId)
            .Project(e => new { e.IsFolder, e.SourceType, e.DocumentId, e.AttachmentId })
            .ToListAsync(HttpContext.RequestAborted);

        int docCount = 0, folderCount = 0;
        long documentBytes = 0, attachmentBytes = 0, imageBytes = 0;
        int imageCount = 0;

        // 收集文本文档 id 与附件 id，批量查后聚合，避免 N 次单查
        var documentIds = entries.Where(e => !e.IsFolder && !string.IsNullOrEmpty(e.DocumentId))
            .Select(e => e.DocumentId!).Distinct().ToList();
        var attachmentIds = entries.Where(e => !string.IsNullOrEmpty(e.AttachmentId))
            .Select(e => e.AttachmentId!).Distinct().ToList();

        foreach (var e in entries)
        {
            if (e.IsFolder || e.SourceType == DocumentSourceType.GithubDirectory) folderCount++;
            else docCount++;
        }

        if (documentIds.Count > 0)
        {
            // 在 Mongo 内计算 UTF-8 字节数，不为一个徽章把全库正文搬进 API 进程。
            var total = await _db.Documents.Aggregate()
                .Match(d => documentIds.Contains(d.Id))
                .Group<MongoDB.Bson.BsonDocument>(new MongoDB.Bson.BsonDocument {
                    { "_id", MongoDB.Bson.BsonNull.Value },
                    { "bytes", new MongoDB.Bson.BsonDocument("$sum", new MongoDB.Bson.BsonDocument("$strLenBytes",
                        new MongoDB.Bson.BsonDocument("$ifNull", new MongoDB.Bson.BsonArray { "$RawContent", "" }))) }
                }).FirstOrDefaultAsync(HttpContext.RequestAborted);
            documentBytes = total == null ? 0 : total["bytes"].ToInt64();
        }

        if (attachmentIds.Count > 0)
        {
            var atts = await _db.Attachments
                .Find(a => attachmentIds.Contains(a.AttachmentId))
                .Project(a => new { a.Size, a.Type, a.MimeType })
                .ToListAsync(HttpContext.RequestAborted);
            foreach (var a in atts)
            {
                attachmentBytes += a.Size;
                // 知识库上传/替换的附件 Type 统一记为 Document（即便是图片），故按 MIME 判定图片，
                // 否则上传到知识库的图片永远统计为 0 图 —— Codex P2
                var isImage = a.Type == AttachmentType.Image
                    || (!string.IsNullOrEmpty(a.MimeType) && a.MimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase));
                if (isImage)
                {
                    imageBytes += a.Size;
                    imageCount++;
                }
            }
        }

        var (versionBytes, versionCount) = await _versions.StoreVersionStatsAsync(storeId);

        var totalBytes = documentBytes + attachmentBytes;
        return Ok(ApiResponse<object>.Ok(new
        {
            storeId,
            entryCount = docCount,
            folderCount,
            documentBytes,
            attachmentBytes,
            imageBytes,
            imageCount,
            versionBytes,
            versionCount,
            // totalBytes 为「当前内容」体量（正文 + 附件，图片含在附件里），不含历史版本占用
            totalBytes,
        }));
    }

    /// <summary>
    /// 文档正文更新后重新锚定划词评论（实现已抽取到 EntryContentWriteService，此处委托保持既有调用点不变）。
    /// </summary>
    private Task<(int rebound, int orphaned)> RebindInlineCommentsAsync(string entryId, string newContent)
        => _entryContentWriter.RebindInlineCommentsAsync(entryId, newContent);

    /// <summary>设置文件夹内的主文档</summary>
    [HttpPut("entries/{folderId}/primary-child")]
    public async Task<IActionResult> SetFolderPrimaryChild(string folderId, [FromBody] SetPrimaryEntryRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var folder = await _db.DocumentEntries.Find(e => e.Id == folderId && e.IsFolder).FirstOrDefaultAsync();
        if (folder == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文件夹不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == folder.StoreId).FirstOrDefaultAsync();
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文件夹不存在"));

        if (!string.IsNullOrEmpty(request.EntryId))
        {
            var child = await _db.DocumentEntries.Find(
                e => e.Id == request.EntryId && e.ParentId == folderId).FirstOrDefaultAsync();
            if (child == null)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在或不在此文件夹内"));
        }

        var metadata = folder.Metadata ?? new Dictionary<string, string>();
        if (string.IsNullOrEmpty(request.EntryId))
            metadata.Remove("primaryChildId");
        else
            metadata["primaryChildId"] = request.EntryId;

        await _db.DocumentEntries.UpdateOneAsync(
            e => e.Id == folderId,
            Builders<DocumentEntry>.Update
                .Set(e => e.Metadata, metadata)
                .Set(e => e.UpdatedBy, userId)
                .Set(e => e.UpdatedByName, userName)
                .Set(e => e.UpdatedAt, DateTime.UtcNow));

        return Ok(ApiResponse<object>.Ok(new { primaryChildId = request.EntryId }));
    }

    /// <summary>为空间内的文档回填内容索引（ContentIndex），供内容搜索使用</summary>
    [HttpPost("stores/{storeId}/rebuild-content-index")]
    public async Task<IActionResult> RebuildContentIndex(string storeId)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        // 查找没有 ContentIndex 的条目
        var entries = await _db.DocumentEntries.Find(
            Builders<DocumentEntry>.Filter.And(
                Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, storeId),
                Builders<DocumentEntry>.Filter.Eq(e => e.IsFolder, false),
                Builders<DocumentEntry>.Filter.Or(
                    Builders<DocumentEntry>.Filter.Eq(e => e.ContentIndex, null),
                    Builders<DocumentEntry>.Filter.Exists(e => e.ContentIndex, false))))
            .ToListAsync();

        var updated = 0;
        foreach (var entry in entries)
        {
            string? text = null;

            // 优先从 ParsedPrd 获取
            if (!string.IsNullOrEmpty(entry.DocumentId))
            {
                var doc = await _documentService.GetByIdAsync(entry.DocumentId);
                if (doc != null) text = doc.RawContent;
            }

            // 兜底从 Attachment.ExtractedText 获取
            if (string.IsNullOrEmpty(text) && !string.IsNullOrEmpty(entry.AttachmentId))
            {
                var att = await _db.Attachments
                    .Find(a => a.AttachmentId == entry.AttachmentId)
                    .FirstOrDefaultAsync();
                if (att != null) text = att.ExtractedText;
            }

            if (!string.IsNullOrEmpty(text))
            {
                var contentIndex = text.Length > 2000 ? text[..2000] : text;
                await _db.DocumentEntries.UpdateOneAsync(
                    e => e.Id == entry.Id,
                    Builders<DocumentEntry>.Update.Set(e => e.ContentIndex, contentIndex));
                updated++;
            }
        }

        return Ok(ApiResponse<object>.Ok(new { total = entries.Count, updated }));
    }

    // ─────────────────────────────────────────────
    // 文件上传（真实存盘）
    // ─────────────────────────────────────────────

    /// <summary>
    /// 单独上传一张图片到知识库资产存储（不创建条目），返回稳定可访问 URL，
    /// 供报告/文档正文（Markdown 的 ![](url) 或 HTML 的 &lt;img src&gt;）直接引用。
    /// 走统一的 IAssetStorage（由 ASSETS_PROVIDER 决定：local 占位 / cloudflareR2 / tencentCos），
    /// SHA256 内容去重。解决"上传 HTML 报告时内嵌图片存不住、又没有单独传图入口"的问题。
    /// </summary>
    [HttpPost("stores/{storeId}/images")]
    [RequestSizeLimit(MaxUploadBytes + 64 * 1024)]
    public async Task<IActionResult> UploadImage(string storeId, [FromForm] IFormFile file, CancellationToken ct = default)
    {
        var (userId, _, _) = await GetActorWithAvatarAsync();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择要上传的图片"));
        if (file.Length > MaxUploadBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"图片大小不能超过 {MaxUploadBytes / 1024 / 1024}MB"));

        var mime = InferMime(file.ContentType, file.FileName);
        if (!mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持上传图片文件"));

        byte[] bytes;
        await using (var ms = new MemoryStream())
        {
            await file.CopyToAsync(ms, ct);
            bytes = ms.ToArray();
        }

        // 存到独立 cds/ 目录（现有桶内隔离，无需为验收报告/测试单独建桶）。
        var stored = await _assetStorage.SaveAsync(
            bytes, mime, ct,
            domain: AppDomainPaths.DomainCds,
            type: AppDomainPaths.TypeImg,
            fileName: file.FileName);

        return Ok(ApiResponse<object>.Ok(new
        {
            url = stored.Url,
            sha256 = stored.Sha256,
            mime = stored.Mime,
            sizeBytes = stored.SizeBytes,
        }));
    }

    /// <summary>
    /// 上传文件到文档空间（multipart/form-data）。
    /// 文件存储到 IAssetStorage，文本内容提取后存到 ParsedPrd，
    /// 创建 DocumentEntry 关联 AttachmentId + DocumentId。
    /// </summary>
    [HttpPost("stores/{storeId}/upload")]
    [RequestSizeLimit(MaxUploadBytes + 64 * 1024)]
    public async Task<IActionResult> UploadFile(string storeId, [FromForm] IFormFile file, [FromForm] string? parentId = null, CancellationToken ct = default)
    {
        var (userId, userName, avatarFileName) = await GetActorWithAvatarAsync();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择要上传的文件"));

        if (file.Length > MaxUploadBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"文件大小不能超过 {MaxUploadBytes / 1024 / 1024}MB"));

        // MIME 推断（浏览器对 m4a/mp4 等常报 octet-stream，按扩展名兜底）
        var mime = InferMime(file.ContentType, file.FileName);

        // 读取文件字节
        byte[] bytes;
        await using (var ms = new MemoryStream())
        {
            await file.CopyToAsync(ms, ct);
            bytes = ms.ToArray();
        }

        if (!FileContentExtractor.IsStructurallyValid(bytes, mime))
        {
            return BadRequest(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT,
                "文件无法解析，请确认文件未损坏并重新选择"));
        }

        // 可解析格式也可能是合法的纯图片 PDF 或无文本 Office 文件。
        // 正文为空时仍按附件保存，不能把“没有可提取文本”误判为文件损坏。
        var stored = await CreateUploadedDocumentEntryAsync(
            store, userId, userName, avatarFileName, file.FileName, mime, bytes, parentId, ct);

        return Ok(ApiResponse<object>.Ok(new
        {
            entry = stored.Entry,
            attachmentId = stored.Attachment.AttachmentId,
            documentId = stored.DocumentId,
            fileUrl = stored.FileUrl,
        }));
    }

    /// <summary>
    /// 建立录音实时上传会话。客户端可以在 MediaRecorder 持续录音时顺序发送小分片，
    /// 即使手机页面随后被系统回收，已确认的分片仍保留在服务端。
    /// </summary>
    [HttpPost("stores/{storeId}/recording-uploads")]
    public async Task<IActionResult> StartRecordingUpload(
        string storeId,
        [FromBody] StartRecordingUploadRequest request)
    {
        var userId = GetUserId();
        var expiredBefore = DateTime.UtcNow;
        var cleanupClaim = await ClaimExpiredRecordingUploadsAsync(
            _db.DocumentRecordingUploadSessions,
            expiredBefore,
            CancellationToken.None);
        var expiredSessions = cleanupClaim.Sessions;
        var expiredSessionIds = expiredSessions.Select(s => s.Id).ToArray();
        await CleanupExpiredRecordingUploadsAsync(
            expiredSessionIds,
            ids => _db.DocumentRecordingUploadChunks.DeleteManyAsync(
                c => ids.Contains(c.SessionId),
                CancellationToken.None),
            ids => _db.DocumentRecordingUploadSessions.DeleteManyAsync(
                s => ids.Contains(s.Id)
                     && s.CleanupLeaseId == cleanupClaim.LeaseId
                     && s.Status == DocumentRecordingUploadStatus.Cancelled
                     && !s.DeferredTranscriptionRunPending
                     && s.ExpiresAt <= expiredBefore,
                CancellationToken.None));
        foreach (var expiredStoreGroup in expiredSessions.GroupBy(s => s.StoreId, StringComparer.Ordinal))
        {
            foreach (var entryIdBatch in expiredStoreGroup
                         .SelectMany(s => RecordingRecoveryEntryIds(s.Id))
                         .Chunk(500))
            {
                await ReleaseRecordingCountTokensAsync(
                    _db.DocumentStores,
                    expiredStoreGroup.Key,
                    entryIdBatch,
                    DateTime.UtcNow,
                    CancellationToken.None);
            }
        }
        // append/cancel 可在“读到 uploading”后交错：cancel 删除父会话，append 随后才插入分片。
        // 这类分片没有父记录，不能依赖 expired session 查询；按年龄有界扫描并独立回收。
        var orphanCandidateGroups = await _db.DocumentRecordingUploadChunks
            .Aggregate()
            .Match(c => c.CreatedAt <= expiredBefore.Subtract(RecordingOrphanChunkGrace))
            .Group(c => c.SessionId, group => new { SessionId = group.Key })
            .Limit(RecordingOrphanChunkScanLimit)
            .ToListAsync(CancellationToken.None);
        if (orphanCandidateGroups.Count > 0)
        {
            var candidateIds = orphanCandidateGroups.Select(group => group.SessionId).ToArray();
            var existingSessionIds = await _db.DocumentRecordingUploadSessions
                .Find(s => candidateIds.Contains(s.Id))
                .Project(s => s.Id)
                .ToListAsync(CancellationToken.None);
            var orphanSessionIds = FindOrphanedRecordingSessionIds(candidateIds, existingSessionIds);
            if (orphanSessionIds.Count > 0)
            {
                await _db.DocumentRecordingUploadChunks.DeleteManyAsync(
                    c => orphanSessionIds.Contains(c.SessionId),
                    CancellationToken.None);
            }
        }
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, CancellationToken.None);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        var fileName = Path.GetFileName(request.FileName?.Trim());
        if (string.IsNullOrWhiteSpace(fileName) || fileName.Length > 240)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音文件名无效"));

        var mime = InferMime(request.MimeType?.Trim() ?? "", fileName);
        if (!mime.StartsWith("audio/", StringComparison.OrdinalIgnoreCase))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音实时上传仅支持音频"));

        var session = new DocumentRecordingUploadSession
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            StoreId = storeId,
            UserId = userId,
            OwnerInstanceId = InstanceIdentity.Get(_config),
            FileName = fileName,
            MimeType = mime,
        };
        await _db.DocumentRecordingUploadSessions.InsertOneAsync(session, cancellationToken: CancellationToken.None);

        return Ok(ApiResponse<object>.Ok(new
        {
            sessionId = session.Id,
            nextChunkIndex = session.NextChunkIndex,
            uploadedBytes = session.UploadedBytes,
            expiresAt = session.ExpiresAt,
        }));
    }

    /// <summary>查询录音上传偏移，供网络恢复后继续从 nextChunkIndex 发送。</summary>
    [HttpGet("recording-uploads/{sessionId}")]
    public async Task<IActionResult> GetRecordingUpload(string sessionId)
    {
        var userId = GetUserId();
        var session = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync();
        if (session == null)
        {
            // 完成会话属于临时协调数据，过期清理后正式条目仍是恢复 SSOT。完成响应丢失时，
            // 保险箱可凭确定性 entry ID 找回原条目，禁止把完整本地音频再次上传成重复文档。
            var recoveredEntry = await FindRecoveredRecordingEntryAsync(
                _db.DocumentEntries,
                sessionId,
                userId,
                CancellationToken.None);
            if (recoveredEntry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "录音上传会话不存在"));
            var (readableEntry, _, accessError) = await LoadReadableEntryAsync(
                recoveredEntry.Id,
                userId);
            if (accessError != null)
                return accessError;
            recoveredEntry = readableEntry!;

            var recoveredMetadata = recoveredEntry.Metadata ?? new Dictionary<string, string>();
            return Ok(ApiResponse<object>.Ok(new
            {
                sessionId,
                status = DocumentRecordingUploadStatus.Completed,
                nextChunkIndex = 0,
                uploadedBytes = recoveredEntry.FileSize,
                entryId = recoveredEntry.Id,
                archiveStatus = DocumentRecordingArchiveStatus.Completed,
                archiveAttempts = 0,
                archiveError = (string?)null,
                liveTranscriptStatus = recoveredMetadata.ContainsKey("liveTranscript")
                    ? DocumentLiveTranscriptStatus.Completed
                    : DocumentLiveTranscriptStatus.Degraded,
                liveTranscript = recoveredMetadata.GetValueOrDefault("liveTranscript"),
                expiresAt = DateTime.MaxValue,
            }));
        }

        var (_, storeAccessError) = await LoadReadableStoreAsync(session.StoreId, userId);
        if (storeAccessError != null)
            return storeAccessError;

        return Ok(ApiResponse<object>.Ok(new
        {
            sessionId = session.Id,
            status = session.Status,
            nextChunkIndex = session.NextChunkIndex,
            uploadedBytes = session.UploadedBytes,
            entryId = session.EntryId,
            archiveStatus = session.ArchiveStatus,
            archiveAttempts = session.ArchiveAttempts,
            archiveError = session.ArchiveError,
            liveTranscriptStatus = session.LiveTranscriptStatus,
            liveTranscript = session.LiveTranscript,
            expiresAt = session.ExpiresAt,
        }));
    }

    /// <summary>
    /// 录音期间实时转写。JWT 通过 Sec-WebSocket-Protocol 携带，避免查询字符串进入访问日志。
    /// 会话和用户严格绑定；浏览器断开只会让实时展示降级，不影响 MediaRecorder 分片持久化。
    /// </summary>
    [HttpGet("recording-uploads/{sessionId}/live-transcription")]
    public async Task LiveTranscription(string sessionId)
    {
        if (!HttpContext.WebSockets.IsWebSocketRequest)
        {
            Response.StatusCode = StatusCodes.Status426UpgradeRequired;
            return;
        }

        var userId = GetUserId();
        var session = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (session == null)
        {
            Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }
        var (writableStore, _) = await LoadWritableStoreAsync(session.StoreId, userId);
        if (writableStore == null)
        {
            Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }
        if (session.Status != DocumentRecordingUploadStatus.Uploading
            || session.ExpiresAt <= DateTime.UtcNow)
        {
            Response.StatusCode = StatusCodes.Status410Gone;
            return;
        }

        var requestedProtocols = Request.Headers.SecWebSocketProtocol.ToString()
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (!requestedProtocols.Contains(
                LiveAsrWebSocketAuth.ApplicationProtocol,
                StringComparer.Ordinal))
        {
            Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        using var browser = await HttpContext.WebSockets.AcceptWebSocketAsync(
            LiveAsrWebSocketAuth.ApplicationProtocol);
        await _db.DocumentRecordingUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId && s.UserId == userId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.LiveTranscriptStatus, DocumentLiveTranscriptStatus.Active)
                .Set(s => s.LiveTranscriptUpdatedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);

        var result = await _liveTranscriptionRelay.RelayAsync(browser, userId, sessionId);
        // 重连后的流只包含断线后的音频。它可以继续给用户实时反馈，但不能被当作
        // 整场录音的完整原文；持久化为 degraded，完成链路会自动用完整音频校准。
        var resumed = string.Equals(Request.Query["resumed"], "true", StringComparison.OrdinalIgnoreCase);
        var status = result.Completed && !resumed
            ? DocumentLiveTranscriptStatus.Completed
            : DocumentLiveTranscriptStatus.Degraded;
        await _db.DocumentRecordingUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId && s.UserId == userId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.LiveTranscriptStatus, status)
                .Set(s => s.LiveTranscript, result.Transcript)
                .Set(s => s.LiveTranscriptProvider, result.Provider)
                .Set(s => s.LiveTranscriptModel, result.Model)
                .Set(s => s.LiveTranscriptError, resumed && result.Completed
                    ? "实时转写发生过重连，结束后将使用完整录音校准"
                    : result.Error)
                .Set(s => s.LiveTranscriptUpdatedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);
        if (result.Completed && !string.IsNullOrWhiteSpace(result.Transcript))
        {
            // 完成接口可能与实时中继同时收尾。若条目已经完成，由中继补写晚到原文；
            // 若条目仍在 completing，完成接口会在提交终态后重读同一会话并补写。
            var completedSession = await _db.DocumentRecordingUploadSessions
                .Find(s => s.Id == sessionId && s.UserId == userId)
                .FirstOrDefaultAsync(CancellationToken.None);
            if (completedSession?.Status == DocumentRecordingUploadStatus.Completed
                && !string.IsNullOrWhiteSpace(completedSession.EntryId))
            {
                var completedEntry = await _db.DocumentEntries
                    .Find(e => e.Id == completedSession.EntryId)
                    .FirstOrDefaultAsync(CancellationToken.None);
                if (completedEntry != null)
                {
                    await PersistCompletedLiveTranscriptAsync(
                        _db.DocumentEntries,
                        completedEntry,
                        completedSession,
                        CancellationToken.None);
                }
            }
        }
    }

    /// <summary>用户主动唤醒卡住的录音云端归档；不会重复创建条目。</summary>
    [HttpPost("entries/{entryId}/recording-archive/retry")]
    public async Task<IActionResult> RetryRecordingArchive(string entryId)
    {
        var userId = GetUserId();
        var (entry, _, error) = await LoadWritableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "录音条目不存在"));

        var now = DateTime.UtcNow;
        var result = await QueueRecordingArchiveRetryAsync(
            _db.DocumentRecordingUploadSessions,
            entryId,
            userId,
            InstanceIdentity.Get(_config),
            now,
            CancellationToken.None);
        if (result.MatchedCount == 0)
        {
            var completed = entry.Metadata?.GetValueOrDefault("audioArchiveStatus")
                == DocumentRecordingArchiveStatus.Completed;
            return completed
                ? Ok(ApiResponse<object>.Ok(new { queued = false, completed = true }))
                : Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "当前录音不在可重试状态"));
        }

        return Ok(ApiResponse<object>.Ok(new { queued = true, completed = false }));
    }

    internal static async Task<UpdateResult> QueueRecordingArchiveRetryAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        string entryId,
        string userId,
        string instanceId,
        DateTime now,
        CancellationToken cancellationToken)
    {
        var recoverableStatus = Builders<DocumentRecordingUploadSession>.Filter.In(
            session => session.ArchiveStatus,
            [DocumentRecordingArchiveStatus.Pending, DocumentRecordingArchiveStatus.Archiving]);
        return await sessions.UpdateOneAsync(
            Builders<DocumentRecordingUploadSession>.Filter.And(
                Builders<DocumentRecordingUploadSession>.Filter.Eq(session => session.EntryId, entryId),
                Builders<DocumentRecordingUploadSession>.Filter.Eq(session => session.UserId, userId),
                recoverableStatus),
            Builders<DocumentRecordingUploadSession>.Update
                .Set(session => session.OwnerInstanceId, instanceId)
                .Set(session => session.ArchiveStatus, DocumentRecordingArchiveStatus.Pending)
                .Unset(session => session.ArchiveLeaseId)
                .Set(session => session.ArchiveNextAttemptAt, now)
                .Set(session => session.ArchiveError, null)
                .Set(session => session.UpdatedAt, now),
            cancellationToken: cancellationToken);
    }

    /// <summary>按顺序接收一个录音二进制分片。重复发送已确认的 index 会幂等返回。</summary>
    [HttpPost("recording-uploads/{sessionId}/chunks/{index:int}")]
    [RequestSizeLimit(MaxRecordingChunkBytes)]
    public async Task<IActionResult> AppendRecordingUploadChunk(string sessionId, int index)
    {
        if (index < 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分片编号不能为负数"));

        var userId = GetUserId();
        var session = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync();
        if (session == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "录音上传会话不存在"));
        var (_, storeAccessError) = await LoadWritableStoreAsync(session.StoreId, userId);
        if (storeAccessError != null)
            return storeAccessError;
        if (session.Status != DocumentRecordingUploadStatus.Uploading || session.ExpiresAt <= DateTime.UtcNow)
            return StatusCode(StatusCodes.Status410Gone,
                ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音上传会话已结束或过期"));
        if (index > session.NextChunkIndex)
            return Conflict(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT, $"分片顺序不连续，应从 {session.NextChunkIndex} 继续"));

        await using var ms = new MemoryStream();
        await Request.Body.CopyToAsync(ms, CancellationToken.None);
        var bytes = ms.ToArray();
        if (bytes.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音分片不能为空"));
        if (bytes.LongLength > MaxRecordingChunkBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音分片不能超过 1 MB"));

        if (index < session.NextChunkIndex)
        {
            // 旧偏移重传也必须验证请求体。只按 index 返回成功会把不同音频误报成
            // 已保护；历史版本还可能留下同 index 多文档，因此所有副本都要一致。
            var confirmedChunks = await _db.DocumentRecordingUploadChunks
                .Find(c => c.SessionId == sessionId && c.Index == index)
                .ToListAsync(CancellationToken.None);
            if (!RecordingChunkRetryMatches(confirmedChunks, bytes))
            {
                return Conflict(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    confirmedChunks.Count == 0
                        ? "已确认分片缺失，请重新开始录音上传"
                        : "相同分片编号的内容不一致，请查询偏移后重试"));
            }
            return Ok(ApiResponse<object>.Ok(new
            {
                accepted = true,
                duplicate = true,
                nextChunkIndex = session.NextChunkIndex,
                uploadedBytes = session.UploadedBytes,
            }));
        }
        if (session.UploadedBytes + bytes.LongLength > MaxUploadBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音总大小不能超过 20 MB"));

        DocumentRecordingUploadChunk existing;
        bool inserted;
        bool payloadMatches;
        try
        {
            (existing, inserted, payloadMatches) = await EnsureRecordingChunkAsync(
                _db.DocumentRecordingUploadChunks,
                sessionId,
                index,
                bytes,
                CancellationToken.None);
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        if (!payloadMatches)
            return Conflict(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT,
                "相同分片编号的内容不一致，请查询偏移后重试"));

        var nextBytes = session.UploadedBytes + existing.SizeBytes;
        var update = await _db.DocumentRecordingUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId
                 && s.UserId == userId
                 && s.Status == DocumentRecordingUploadStatus.Uploading
                 && s.NextChunkIndex == index,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.NextChunkIndex, index + 1)
                .Set(s => s.UploadedBytes, nextBytes)
                .Set(s => s.UpdatedAt, DateTime.UtcNow)
                .Set(s => s.ExpiresAt, DateTime.UtcNow.AddDays(1)),
            cancellationToken: CancellationToken.None);
        if (update.ModifiedCount == 0)
        {
            var latest = await _db.DocumentRecordingUploadSessions.Find(s => s.Id == sessionId).FirstOrDefaultAsync();
            if (latest?.NextChunkIndex != index + 1)
            {
                // 会话可能在 append 插入分片后被并发 cancel/complete。该分片从未计入会话，
                // 立即补偿删除；即使进程在这里退出，上面的独立孤儿扫描也会最终回收。
                if (inserted)
                {
                    await _db.DocumentRecordingUploadChunks.DeleteOneAsync(
                        c => c.Id == existing.Id,
                        CancellationToken.None);
                }
                return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分片状态发生变化，请查询偏移后重试"));
            }
            session = latest;
        }
        else
        {
            session.NextChunkIndex = index + 1;
            session.UploadedBytes = nextBytes;
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            accepted = true,
            duplicate = !inserted || update.ModifiedCount == 0,
            nextChunkIndex = session.NextChunkIndex,
            uploadedBytes = session.UploadedBytes,
        }));
    }

    internal static string RecordingChunkId(string sessionId, int index)
        => $"recording-chunk-{sessionId}-{index}";

    internal static async Task<(DocumentRecordingUploadChunk Chunk, bool Inserted, bool PayloadMatches)>
        EnsureRecordingChunkAsync(
            IMongoCollection<DocumentRecordingUploadChunk> chunks,
            string sessionId,
            int index,
            byte[] bytes,
            CancellationToken cancellationToken)
    {
        var candidate = new DocumentRecordingUploadChunk
        {
            // 并发重试必须争用同一个 Mongo _id。只靠“先查再插”无法阻止两个请求
            // 同时通过不存在检查，并留下相同 index 的两份分片。
            Id = RecordingChunkId(sessionId, index),
            SessionId = sessionId,
            Index = index,
            Data = bytes,
            SizeBytes = bytes.LongLength,
        };
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var existing = await chunks
                .Find(c => c.SessionId == sessionId && c.Index == index)
                .FirstOrDefaultAsync(cancellationToken);
            if (existing != null)
                return (existing, false, RecordingChunkPayloadMatches(existing, bytes));

            try
            {
                await chunks.InsertOneAsync(candidate, cancellationToken: cancellationToken);
                return (candidate, true, true);
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // 另一个同 index 请求已原子胜出。它也可能因会话并发取消而立即
                // 补偿删除；回读不到时重试一次，避免把这种合法竞态抛成 500。
                existing = await chunks
                    .Find(c => c.Id == candidate.Id)
                    .FirstOrDefaultAsync(cancellationToken);
                if (existing != null)
                    return (existing, false, RecordingChunkPayloadMatches(existing, bytes));
            }
        }

        throw new InvalidOperationException("录音分片并发状态无法收敛，请查询偏移后重试");
    }

    private static bool RecordingChunkPayloadMatches(
        DocumentRecordingUploadChunk chunk,
        byte[] bytes)
        => chunk.SizeBytes == bytes.LongLength && chunk.Data.AsSpan().SequenceEqual(bytes);

    internal static bool RecordingChunkRetryMatches(
        IReadOnlyList<DocumentRecordingUploadChunk> chunks,
        byte[] bytes)
        => chunks.Count > 0 && chunks.All(chunk => RecordingChunkPayloadMatches(chunk, bytes));

    /// <summary>拼接已确认分片，创建正式音频条目；重复完成请求返回同一 entry。</summary>
    [HttpPost("recording-uploads/{sessionId}/complete")]
    public async Task<IActionResult> CompleteRecordingUpload(string sessionId)
    {
        var userId = GetUserId();
        var session = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync();
        if (session == null)
        {
            var recoveredEntry = await FindRecoveredRecordingEntryAsync(
                _db.DocumentEntries,
                sessionId,
                userId,
                CancellationToken.None);
            if (recoveredEntry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "录音上传会话不存在"));
            var (writableEntry, _, accessError) = await LoadWritableEntryAsync(
                recoveredEntry.Id,
                userId);
            if (accessError != null)
                return accessError;
            recoveredEntry = writableEntry!;

            await ReleaseRecordingCountTokensAsync(
                _db.DocumentStores,
                recoveredEntry.StoreId,
                [recoveredEntry.Id],
                DateTime.UtcNow,
                CancellationToken.None);
            return Ok(ApiResponse<object>.Ok(new
            {
                entry = recoveredEntry,
                sessionId,
                reused = true,
                archivePending = false,
                audioProtected = false,
                deferredTranscriptionRunId = (string?)null,
            }));
        }

        var (store, storeAccessError) = await LoadWritableStoreAsync(session.StoreId, userId);
        if (storeAccessError != null)
            return storeAccessError;
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (session.Status == DocumentRecordingUploadStatus.Completed && !string.IsNullOrWhiteSpace(session.EntryId))
        {
            var completedEntry = await _db.DocumentEntries.Find(e => e.Id == session.EntryId).FirstOrDefaultAsync();
            if (completedEntry != null)
            {
                await ReleaseRecordingCountTokensAsync(
                    _db.DocumentStores,
                    session.StoreId,
                    [session.EntryId],
                    DateTime.UtcNow,
                    CancellationToken.None);
                var archivePending = session.ArchiveStatus is DocumentRecordingArchiveStatus.Pending
                    or DocumentRecordingArchiveStatus.Archiving;
                if (archivePending && string.IsNullOrWhiteSpace(session.OwnerInstanceId))
                {
                    await AdoptUnownedRecordingArchiveAsync(
                        _db.DocumentRecordingUploadSessions,
                        sessionId,
                        userId,
                        InstanceIdentity.Get(_config),
                        CancellationToken.None);
                }
                var deferredRun = archivePending
                    ? await EnsurePendingRecordingTranscriptionRunAsync(session, completedEntry)
                    : await EnsureCompletedRecordingTranscriptionRunAsync(session, completedEntry);
                return Ok(ApiResponse<object>.Ok(new
                {
                    entry = completedEntry,
                    sessionId,
                    reused = true,
                    archivePending,
                    audioProtected = archivePending,
                    deferredTranscriptionRunId = deferredRun?.Id,
                }));
            }
        }
        if (!CanEnterRecordingCompletion(session.Status))
            return StatusCode(StatusCodes.Status410Gone,
                ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音上传会话已结束"));

        // 先原子认领，再读取认领后的会话快照和分片。Append 只允许修改 Uploading，
        // 因而认领之后不会再有“会话计数已前进、分片快照仍是旧值”的截尾窗口。
        // 只有一个并发 /complete 能成功；过期 Completing 可由同一幂等流程重新认领。
        // 进程若在副作用中途退出，超过租约的 Completing 可被同一个幂等流程重新认领；
        // 否则会话会永久卡住，分片和已创建的 pending entry 都无人接管。
        var completionLeaseId = Guid.NewGuid().ToString("N");
        var claimed = await ClaimRecordingCompletionAsync(
            _db.DocumentRecordingUploadSessions,
            sessionId,
            userId,
            completionLeaseId,
            DateTime.UtcNow,
            CancellationToken.None);
        if (claimed == null)
        {
            // 没抢到：说明并发的另一个请求已经在完成或已完成。回读最新状态决定响应，
            // 绝不重复创建条目。
            var fresh = await _db.DocumentRecordingUploadSessions
                .Find(s => s.Id == sessionId && s.UserId == userId)
                .FirstOrDefaultAsync();
            if (fresh != null
                && fresh.Status == DocumentRecordingUploadStatus.Completed
                && !string.IsNullOrWhiteSpace(fresh.EntryId))
            {
                var reusedEntry = await _db.DocumentEntries.Find(e => e.Id == fresh.EntryId).FirstOrDefaultAsync();
                if (reusedEntry != null)
                {
                    await ReleaseRecordingCountTokensAsync(
                        _db.DocumentStores,
                        fresh.StoreId,
                        [fresh.EntryId],
                        DateTime.UtcNow,
                        CancellationToken.None);
                    var archivePending = fresh.ArchiveStatus is DocumentRecordingArchiveStatus.Pending
                        or DocumentRecordingArchiveStatus.Archiving;
                    if (archivePending && string.IsNullOrWhiteSpace(fresh.OwnerInstanceId))
                    {
                        await AdoptUnownedRecordingArchiveAsync(
                            _db.DocumentRecordingUploadSessions,
                            sessionId,
                            userId,
                            InstanceIdentity.Get(_config),
                            CancellationToken.None);
                    }
                    var deferredRun = archivePending
                        ? await EnsurePendingRecordingTranscriptionRunAsync(fresh, reusedEntry)
                        : await EnsureCompletedRecordingTranscriptionRunAsync(fresh, reusedEntry);
                    return Ok(ApiResponse<object>.Ok(new
                    {
                        entry = reusedEntry,
                        sessionId,
                        reused = true,
                        archivePending,
                        audioProtected = archivePending,
                        deferredTranscriptionRunId = deferredRun?.Id,
                    }));
                }
            }
            if (fresh != null && fresh.Status == DocumentRecordingUploadStatus.Completing)
                return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音正在完成，请稍候"));
            return StatusCode(StatusCodes.Status410Gone,
                ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音上传会话已结束"));
        }

        await using var completionLeaseHeartbeat = new RecordingCompletionLeaseHeartbeat(
            _db.DocumentRecordingUploadSessions,
            sessionId,
            userId,
            completionLeaseId,
            _logger);

        var chunks = await _db.DocumentRecordingUploadChunks
            .Find(c => c.SessionId == sessionId)
            .SortBy(c => c.Index)
            .ToListAsync();
        byte[] audioBytes;
        try
        {
            // 与后台归档共用同一套完整性校验。旧版本并发 append 可能留下内容相同的
            // 重复 index；它们应被收敛恢复，内容冲突的重复项则必须拒绝。
            audioBytes = DocumentRecordingArchiveWorker.AssembleChunks(
                chunks,
                claimed.NextChunkIndex,
                claimed.UploadedBytes);
        }
        catch (InvalidOperationException ex)
        {
            await ReleaseRecordingCompletionClaimAsync(
                _db.DocumentRecordingUploadSessions,
                sessionId,
                userId,
                completionLeaseId,
                CancellationToken.None);
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        if (audioBytes.LongLength > MaxUploadBytes)
        {
            await ReleaseRecordingCompletionClaimAsync(
                _db.DocumentRecordingUploadSessions,
                sessionId,
                userId,
                completionLeaseId,
                CancellationToken.None);
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "录音总大小超过限制"));
        }

        var (actorId, actorName, avatarFileName) = await GetActorWithAvatarAsync();
        var recoveryEntryIds = RecordingRecoveryEntryIds(sessionId);
        var interruptedEntries = await _db.DocumentEntries
            .Find(Builders<DocumentEntry>.Filter.And(
                Builders<DocumentEntry>.Filter.In(e => e.Id, recoveryEntryIds),
                Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, store.Id)))
            .ToListAsync(CancellationToken.None);
        var interruptedCompletedEntry = interruptedEntries.FirstOrDefault(
            e => e.Id == recoveryEntryIds[0]);
        var recoveredAttachmentId = CompletedRecordingAttachmentId(sessionId);
        var interruptedAttachment = await _db.Attachments
            .Find(a => a.AttachmentId == recoveredAttachmentId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (interruptedAttachment != null && !string.IsNullOrWhiteSpace(interruptedAttachment.Url))
        {
            // 确定性附件可能由已失效的旧请求写入。任何重建、记账或终态提交前
            // 都必须重新续租；续租失败时只允许当前租约持有者继续产生副作用。
            if (!await RefreshRecordingCompletionLeaseAsync(
                    _db.DocumentRecordingUploadSessions,
                    sessionId,
                    userId,
                    completionLeaseId,
                    DateTime.UtcNow,
                    CancellationToken.None))
            {
                return Conflict(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    "录音完成租约已更新，请稍候查询结果"));
            }
            if (interruptedCompletedEntry == null)
            {
                // 附件写入发生在条目 upsert 之前。若进程恰好在两者之间退出，直接复用
                // 确定性附件里的存储 URL 重建条目，不能再次访问对象存储或转 pending。
                var rebuilt = await CreateUploadedDocumentEntryAsync(
                    store,
                    actorId,
                    actorName,
                    avatarFileName,
                    claimed.FileName,
                    claimed.MimeType,
                    audioBytes,
                    parentId: null,
                    CancellationToken.None,
                    storedAsset: new StoredUploadAsset(
                        new StoredAsset(
                            string.Empty,
                            interruptedAttachment.Url,
                            interruptedAttachment.Size,
                            interruptedAttachment.MimeType),
                        interruptedAttachment.StorageKey),
                    recordingSessionId: sessionId);
                interruptedCompletedEntry = rebuilt.Entry;
            }

            // 进程可能在确定性 entry upsert 后、原子记账前退出。恢复分支
            // 不会再调用 CreateUploadedDocumentEntryAsync，因此必须在会话进入终态
            // 并回收过渡令牌之前幂等补记，避免条目数永久少一。
            await EnsureRecordingEntryCountedAsync(
                _db.DocumentStores,
                store.Id,
                interruptedCompletedEntry.Id,
                DateTime.UtcNow,
                CancellationToken.None);

            // 存储成功路径使用确定性 entry/attachment ID。若进程在任一落库步骤后退出，
            // 必须先恢复这条已完成记录，再考虑对象存储；否则重试时恰逢存储故障会
            // 另外创建 pending entry，形成两条可见记录和错误计数。
            if (!await FinalizeCompletedRecordingAsync(
                store,
                claimed,
                sessionId,
                userId,
                interruptedCompletedEntry,
                interruptedAttachment.Url,
                completionLeaseId))
            {
                return Conflict(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    "录音完成租约已更新，请稍候查询结果"));
            }
            return Ok(ApiResponse<object>.Ok(new
            {
                entry = interruptedCompletedEntry,
                attachmentId = interruptedAttachment.AttachmentId,
                documentId = interruptedCompletedEntry.DocumentId,
                fileUrl = interruptedAttachment.Url,
                sessionId,
                reused = true,
                deferredTranscriptionRunId =
                    DocumentRecordingArchiveWorker.RequiresDeferredTranscription(
                        interruptedCompletedEntry)
                        ? DocumentRecordingArchiveWorker.DeferredTranscriptionRunId(sessionId)
                        : null,
            }));
        }

        var interruptedPendingEntry = interruptedEntries.FirstOrDefault(
            e => e.Id == recoveryEntryIds[1]);
        if (interruptedPendingEntry != null)
        {
            // 上一次进程可能已写入 pending entry 或修正文档计数，却尚未来得及更新会话。
            // 固定 entry ID + upsert 让恢复重复执行无副作用，并直接续接后台归档。
            var recoveredEntry = await CreatePendingRecordingEntryAsync(
                store,
                actorId,
                actorName,
                avatarFileName,
                claimed,
                sessionId,
                completionLeaseId,
                claimed.CompletionLeaseVersion);
            if (!await MarkRecordingArchivePendingAsync(
                    sessionId,
                    userId,
                    store.Id,
                    recoveredEntry.Id,
                    completionLeaseId,
                    DocumentRecordingArchiveWorker.RequiresDeferredTranscription(
                        recoveredEntry)))
            {
                await CompensateStalePendingRecordingEntryAsync(
                    _db.DocumentEntries,
                    _db.DocumentStores,
                    store.Id,
                    recoveredEntry.Id,
                    completionLeaseId,
                    DateTime.UtcNow,
                    CancellationToken.None);
                return Conflict(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    "录音完成租约已更新，请稍候查询结果"));
            }
            await EnsurePendingRecordingTranscriptionRunAsync(claimed, recoveredEntry);
            return Ok(ApiResponse<object>.Ok(new
            {
                entry = recoveredEntry,
                attachmentId = (string?)null,
                documentId = (string?)null,
                fileUrl = (string?)null,
                sessionId,
                reused = true,
                archivePending = true,
                audioProtected = true,
                deferredTranscriptionRunId =
                    DocumentRecordingArchiveWorker.DeferredTranscriptionRunIdForClient(
                        archivePending: true,
                        recoveredEntry,
                        sessionId),
            }));
        }
        StoredUploadAsset recordingAsset;
        try
        {
            // 降级判定只包住对象存储调用。附件、条目、计数或活动日志在存储成功后
            // 即使抛出相同类型的超时，也不能被误判成存储故障再创建 pending 条目。
            recordingAsset = await SaveUploadedAssetAsync(
                claimed.FileName,
                claimed.MimeType,
                audioBytes,
                CancellationToken.None,
                assetSaveAttempts: 3);
        }
        catch (Exception ex) when (IsAssetStorageFailure(ex))
        {
            // 对象存储持续异常时，先在 Mongo 建立可见条目并保留全部分片，
            // 后台归档 Worker 按退避策略继续写 R2/COS。用户不会因为云存储单点
            // 故障丢录音，也不会被迫停在“失败后重试”的循环里。
            var pendingEntry = await CreatePendingRecordingEntryAsync(
                store,
                actorId,
                actorName,
                avatarFileName,
                claimed,
                sessionId,
                completionLeaseId,
                claimed.CompletionLeaseVersion);
            if (!await MarkRecordingArchivePendingAsync(
                    sessionId,
                    userId,
                    store.Id,
                    pendingEntry.Id,
                    completionLeaseId,
                    DocumentRecordingArchiveWorker.RequiresDeferredTranscription(
                        pendingEntry)))
            {
                await CompensateStalePendingRecordingEntryAsync(
                    _db.DocumentEntries,
                    _db.DocumentStores,
                    store.Id,
                    pendingEntry.Id,
                    completionLeaseId,
                    DateTime.UtcNow,
                    CancellationToken.None);
                return Conflict(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    "录音完成租约已更新，请稍候查询结果"));
            }
            await EnsurePendingRecordingTranscriptionRunAsync(claimed, pendingEntry);
            _logger.LogError(
                ex,
                "[document-store] 录音对象存储暂时不可用，已转入 Mongo 临时恢复队列；正式文件仍以对象存储为准 session={SessionId} entry={EntryId}",
                sessionId,
                pendingEntry.Id);
            return Ok(ApiResponse<object>.Ok(new
            {
                entry = pendingEntry,
                attachmentId = (string?)null,
                documentId = (string?)null,
                fileUrl = (string?)null,
                sessionId,
                reused = false,
                archivePending = true,
                audioProtected = true,
                deferredTranscriptionRunId =
                    DocumentRecordingArchiveWorker.DeferredTranscriptionRunIdForClient(
                        archivePending: true,
                        pendingEntry,
                        sessionId),
            }));
        }
        // 对象存储可能长时间阻塞，期间旧租约可能被新请求接管。存储成功本身不代表
        // 仍拥有数据库提交权；先用 CAS 续租，再创建确定性附件、条目和计数。
        if (!await RefreshRecordingCompletionLeaseAsync(
                _db.DocumentRecordingUploadSessions,
                sessionId,
                userId,
                completionLeaseId,
                DateTime.UtcNow,
                CancellationToken.None))
        {
            return Conflict(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT,
                "录音完成租约已更新，请稍候查询结果"));
        }
        var stored = await CreateUploadedDocumentEntryAsync(
            store, actorId, actorName, avatarFileName,
            claimed.FileName, claimed.MimeType, audioBytes, parentId: null,
            CancellationToken.None,
            storedAsset: recordingAsset,
            recordingSessionId: sessionId);
        if (!await FinalizeCompletedRecordingAsync(
            store,
            claimed,
            sessionId,
            userId,
            stored.Entry,
            stored.FileUrl,
            completionLeaseId))
        {
            return Conflict(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT,
                "录音完成租约已更新，请稍候查询结果"));
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            entry = stored.Entry,
            attachmentId = stored.Attachment.AttachmentId,
            documentId = stored.DocumentId,
            fileUrl = stored.FileUrl,
            sessionId,
            reused = false,
            deferredTranscriptionRunId =
                DocumentRecordingArchiveWorker.RequiresDeferredTranscription(stored.Entry)
                    ? DocumentRecordingArchiveWorker.DeferredTranscriptionRunId(sessionId)
                    : null,
        }));
    }

    private async Task<bool> FinalizeCompletedRecordingAsync(
        DocumentStore store,
        DocumentRecordingUploadSession session,
        string sessionId,
        string userId,
        DocumentEntry entry,
        string fileUrl,
        string completionLeaseId)
    {
        // 在会话翻转为 completed 之前先把“必须用完整音频校准”的意图写进条目。
        // 这样进程即使在终态 CAS 与 run 插入之间退出，completed 幂等重试仍能从
        // 条目恢复固定 run，而不会把 degraded 的临时预览误当成最终转录。
        var preFinalizeSession = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId
                       && s.UserId == userId
                       && s.Status == DocumentRecordingUploadStatus.Completing
                       && s.CompletionLeaseId == completionLeaseId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (preFinalizeSession == null)
            return false;

        await PersistCompletedLiveTranscriptAsync(
            _db.DocumentEntries,
            entry,
            preFinalizeSession,
            CancellationToken.None);
        var preFinalizeEntry = await _db.DocumentEntries
            .Find(candidate => candidate.Id == entry.Id && candidate.StoreId == store.Id)
            .FirstOrDefaultAsync(CancellationToken.None);
        var requiresDeferredTranscription = preFinalizeEntry == null
            || DocumentRecordingArchiveWorker.RequiresDeferredTranscription(preFinalizeEntry);
        if (requiresDeferredTranscription)
        {
            var intentPersisted = await DocumentRecordingArchiveWorker
                .PersistDeferredTranscriptionIntentAsync(
                    _db.DocumentEntries,
                    entry,
                    sessionId,
                    entryRequiresDeferredTranscription: true,
                    CancellationToken.None);
            if (!intentPersisted)
                return false;
        }

        // 先提交租约 CAS，再删除另一种确定性条目。旧请求若已失去租约，绝不能
        // 在 CAS 失败前删除新持有者已经提交的 pending 结果。
        var completed = await _db.DocumentRecordingUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId
                 && s.UserId == userId
                 && s.Status == DocumentRecordingUploadStatus.Completing
                 && s.CompletionLeaseId == completionLeaseId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.Status, DocumentRecordingUploadStatus.Completed)
                .Set(s => s.TaskPermitId, TaskExecutionContext.Current == null ? null : TaskExecutionContext.Current.PermitId)
                .Set(s => s.EntryId, entry.Id)
                .Set(
                    s => s.DeferredTranscriptionRunPending,
                    requiresDeferredTranscription)
                .Set(s => s.ArchiveStatus, DocumentRecordingArchiveStatus.Completed)
                .Set(s => s.ArchiveUrl, fileUrl)
                .Set(s => s.ArchiveError, null)
                .Unset(s => s.CompletionLeaseId)
                .Set(s => s.UpdatedAt, DateTime.UtcNow)
                .Set(
                    s => s.ExpiresAt,
                    requiresDeferredTranscription
                        ? DocumentRecordingArchiveWorker.PendingOutboxExpiresAt(DateTime.UtcNow)
                        : DocumentRecordingArchiveWorker.CompletedSessionExpiresAt(DateTime.UtcNow)),
            cancellationToken: CancellationToken.None);
        if (completed.ModifiedCount == 0)
        {
            await CompensateStaleCompletedRecordingEntryAsync(
                _db.DocumentRecordingUploadSessions,
                _db.DocumentEntries,
                _db.Attachments,
                _db.DocumentStores,
                store.Id,
                sessionId,
                userId,
                entry.Id,
                CancellationToken.None);
            return false;
        }

        // 该方法同时服务首次完成与崩溃恢复。完成条目在创建时已通过确定性令牌记账；
        // 这里只对实际删除的旧 pending 条目做原子减量，避免重复形态同时占用计数。
        if (entry.Id == CompletedRecordingEntryId(sessionId))
        {
            // 终态 CAS 已确认本请求获胜，此时才能清掉同会话的降级重复项。
            var pendingDeleted = await _db.DocumentEntries.DeleteOneAsync(
                e => e.Id == PendingRecordingEntryId(sessionId) && e.StoreId == store.Id,
                cancellationToken: CancellationToken.None);
            await ApplyDocumentCountDeletionAsync(
                _db.DocumentStores,
                store.Id,
                checked((int)pendingDeleted.DeletedCount),
                DateTime.UtcNow,
                CancellationToken.None,
                [PendingRecordingEntryId(sessionId)]);
        }

        // 终态提交后重读，覆盖对象存储工作期间写入 session 的实时原文。若原文在
        // 本次重读之后才到达，中继端会看到 completed + EntryId 并执行同一幂等补写。
        var finalizedSession = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (finalizedSession != null)
        {
            await PersistCompletedLiveTranscriptAsync(
                _db.DocumentEntries,
                entry,
                finalizedSession,
                CancellationToken.None);

            // PersistCompletedLiveTranscriptAsync 直接更新 Mongo，不会回写当前 entry 实例。
            // 必须重读后再判断，否则完整实时原文也会被旧对象误判为需要批量校准。
            var finalizedEntry = await _db.DocumentEntries
                .Find(candidate => candidate.Id == entry.Id && candidate.StoreId == store.Id)
                .FirstOrDefaultAsync(CancellationToken.None);

            // 对象存储成功不等于实时原文成功。原生流式供应商不可用时，浏览器会收到
            // degraded 并承诺使用完整音频自动校准；该承诺必须由服务端终态兜底，不能
            // 依赖前端随后打开抽屉再发起转录，否则页面关闭会留下只有局部预览的录音。
            await DocumentRecordingArchiveWorker.EnsureAndAcknowledgeDeferredTranscriptionRunAsync(
                _db.DocumentRecordingUploadSessions,
                _db.DocumentStoreAgentRuns,
                finalizedSession,
                entry.Id,
                InstanceIdentity.Get(_config),
                finalizedEntry == null
                    || DocumentRecordingArchiveWorker.RequiresDeferredTranscription(finalizedEntry),
                CancellationToken.None);
        }

        await ReleaseRecordingCountTokensAsync(
            _db.DocumentStores,
            store.Id,
            [entry.Id],
            DateTime.UtcNow,
            CancellationToken.None);

        await _db.DocumentRecordingUploadChunks.DeleteManyAsync(
            c => c.SessionId == sessionId,
            cancellationToken: CancellationToken.None);
        return true;
    }

    internal static async Task CompensateStaleCompletedRecordingEntryAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        IMongoCollection<DocumentEntry> entries,
        IMongoCollection<Attachment> attachments,
        IMongoCollection<DocumentStore> stores,
        string storeId,
        string sessionId,
        string userId,
        string completedEntryId,
        CancellationToken cancellationToken)
    {
        if (completedEntryId != CompletedRecordingEntryId(sessionId))
            return;

        var winner = await sessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync(cancellationToken);
        // 只有另一个租约已经稳定提交 pending 终态时，才能确认 completed 形态属于
        // 失效请求。新租约仍在 completing 时保留确定性副作用，供获胜请求复用。
        if (winner?.Status != DocumentRecordingUploadStatus.Completed
            || winner.EntryId != PendingRecordingEntryId(sessionId))
        {
            return;
        }

        var deleted = await entries.DeleteOneAsync(
            e => e.Id == completedEntryId && e.StoreId == storeId,
            cancellationToken: cancellationToken);
        await attachments.DeleteOneAsync(
            a => a.AttachmentId == CompletedRecordingAttachmentId(sessionId),
            cancellationToken);
        if (deleted.DeletedCount > 0)
        {
            // 完成条目可能在“entry 已 upsert、计数尚未提交”的崩溃点失租。
            // 只有 store 仍持有该条目的记账令牌时才减量，不能误减其他正常条目。
            var counted = Builders<DocumentStore>.Filter.And(
                Builders<DocumentStore>.Filter.Eq(s => s.Id, storeId),
                Builders<DocumentStore>.Filter.Eq(
                    RecordingCountedEntryIdsField,
                    completedEntryId));
            await stores.UpdateOneAsync(
                counted,
                Builders<DocumentStore>.Update
                    .Inc(s => s.DocumentCount, -1)
                    .Pull(RecordingCountedEntryIdsField, completedEntryId)
                    .Set(s => s.UpdatedAt, DateTime.UtcNow),
                cancellationToken: cancellationToken);
            await stores.UpdateOneAsync(
                s => s.Id == storeId,
                Builders<DocumentStore>.Update.Max(s => s.DocumentCount, 0),
                cancellationToken: cancellationToken);
        }
    }

    internal static async Task<bool> PersistCompletedLiveTranscriptAsync(
        IMongoCollection<DocumentEntry> entries,
        DocumentEntry entry,
        DocumentRecordingUploadSession session,
        CancellationToken cancellationToken)
    {
        if (session.LiveTranscriptStatus != DocumentLiveTranscriptStatus.Completed
            || string.IsNullOrWhiteSpace(session.LiveTranscript))
        {
            return false;
        }

        var transcript = session.LiveTranscript.Trim();
        var metadata = entry.Metadata != null
            ? new Dictionary<string, string>(entry.Metadata)
            : new Dictionary<string, string>();
        metadata["liveTranscript"] = transcript;
        metadata["liveTranscriptStatus"] = DocumentLiveTranscriptStatus.Completed;
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptProvider))
            metadata["liveTranscriptProvider"] = session.LiveTranscriptProvider;
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptModel))
            metadata["liveTranscriptModel"] = session.LiveTranscriptModel;

        var summary = transcript.Length > 200 ? transcript[..200] : transcript;
        var contentIndex = transcript.Length > 2000 ? transcript[..2000] : transcript;
        var now = DateTime.UtcNow;
        entry.Metadata = metadata;
        if (entry.DocumentId == null)
        {
            entry.Summary = summary;
            entry.ContentIndex = contentIndex;
        }
        entry.LastChangedAt = now;
        var updates = new List<UpdateDefinition<DocumentEntry>>
        {
            Builders<DocumentEntry>.Update.Set(
                e => e.Metadata["liveTranscript"],
                transcript),
            Builders<DocumentEntry>.Update.Set(
                e => e.Metadata["liveTranscriptStatus"],
                DocumentLiveTranscriptStatus.Completed),
            Builders<DocumentEntry>.Update.Set(e => e.LastChangedAt, now),
        };
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptProvider))
        {
            updates.Add(Builders<DocumentEntry>.Update.Set(
                e => e.Metadata["liveTranscriptProvider"],
                session.LiveTranscriptProvider));
        }
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptModel))
        {
            updates.Add(Builders<DocumentEntry>.Update.Set(
                e => e.Metadata["liveTranscriptModel"],
                session.LiveTranscriptModel));
        }

        // 实时原文 metadata 始终保留用于诊断，但它只是预览。完整音频 ASR 已通过
        // SaveContentAsync 写入 DocumentId 时，后到的中继或幂等 /complete 不能把
        // Summary/ContentIndex 降级回局部实时文本。第二个条件更新以数据库当前
        // DocumentId 为空作为原子闸门，覆盖“读旧快照后批量转录刚完成”的竞态。
        var metadataPersisted = await entries.UpdateOneAsync(
            e => e.Id == entry.Id,
            Builders<DocumentEntry>.Update.Combine(updates),
            cancellationToken: cancellationToken);
        var previewPersisted = await entries.UpdateOneAsync(
            e => e.Id == entry.Id && e.DocumentId == null,
            Builders<DocumentEntry>.Update
                .Set(e => e.Summary, summary)
                .Set(e => e.ContentIndex, contentIndex),
            cancellationToken: cancellationToken);
        return metadataPersisted.ModifiedCount == 1 || previewPersisted.ModifiedCount == 1;
    }

    /// <summary>用户主动放弃录音时清理服务端临时分片。</summary>
    [HttpDelete("recording-uploads/{sessionId}")]
    public async Task<IActionResult> CancelRecordingUpload(string sessionId)
    {
        var userId = GetUserId();
        var session = await _db.DocumentRecordingUploadSessions
            .Find(s => s.Id == sessionId && s.UserId == userId)
            .FirstOrDefaultAsync();
        if (session == null)
            return Ok(ApiResponse<object>.Ok(new { deleted = false }));
        // Completed 与 Completing（正在创建条目）都不可取消：否则并发 cancel 会把
        // 正在完成的会话连同分片删掉，或让“已完成”被误删。
        if (session.Status == DocumentRecordingUploadStatus.Completed
            || session.Status == DocumentRecordingUploadStatus.Completing)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "已完成的录音不能取消上传"));

        await _db.DocumentRecordingUploadChunks.DeleteManyAsync(
            c => c.SessionId == sessionId,
            cancellationToken: CancellationToken.None);
        await _db.DocumentRecordingUploadSessions.DeleteOneAsync(
            s => s.Id == sessionId && s.UserId == userId,
            cancellationToken: CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    private async Task<DocumentEntry> CreatePendingRecordingEntryAsync(
        DocumentStore store,
        string userId,
        string? userName,
        string? avatarFileName,
        DocumentRecordingUploadSession session,
        string sessionId,
        string completionLeaseId,
        long completionLeaseVersion)
    {
        var transcript = session.LiveTranscriptStatus == DocumentLiveTranscriptStatus.Completed
            ? session.LiveTranscript?.Trim()
            : null;
        var metadata = new Dictionary<string, string>
        {
            ["audioArchiveStatus"] = DocumentRecordingArchiveStatus.Pending,
            ["recordingUploadSessionId"] = sessionId,
            [PendingRecordingCompletionLeaseMetadataKey] = completionLeaseId,
            [PendingRecordingCompletionLeaseVersionMetadataKey] =
                FormatRecordingCompletionLeaseVersion(completionLeaseVersion),
        };
        if (!string.IsNullOrWhiteSpace(transcript))
        {
            metadata["liveTranscript"] = transcript;
            metadata["liveTranscriptStatus"] = DocumentLiveTranscriptStatus.Completed;
        }
        else
        {
            // 响应会把固定 run ID 交给前端轮询，因此该意图必须先持久化。实时原文可能
            // 在 pending entry 创建后才到达，不能让归档 Worker 因看到晚到原文而吞掉任务。
            metadata[DocumentRecordingArchiveWorker.DeferredTranscriptionRequiredMetadataKey] = "true";
            metadata[DocumentRecordingArchiveWorker.DeferredTranscriptionRunIdMetadataKey] =
                DocumentRecordingArchiveWorker.DeferredTranscriptionRunId(sessionId);
        }
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptProvider))
            metadata["liveTranscriptProvider"] = session.LiveTranscriptProvider;
        if (!string.IsNullOrWhiteSpace(session.LiveTranscriptModel))
            metadata["liveTranscriptModel"] = session.LiveTranscriptModel;

        var entry = new DocumentEntry
        {
            Id = PendingRecordingEntryId(sessionId),
            StoreId = store.Id,
            Title = session.FileName,
            Summary = transcript?.Length > 200 ? transcript[..200] : transcript,
            SourceType = DocumentSourceType.Upload,
            ContentType = session.MimeType,
            FileSize = session.UploadedBytes,
            CreatedBy = userId,
            CreatedByName = userName,
            CreatedByAvatarFileName = avatarFileName,
            UpdatedBy = userId,
            UpdatedByName = userName,
            ContentIndex = transcript?.Length > 2000 ? transcript[..2000] : transcript,
            LastChangedAt = DateTime.UtcNow,
            Metadata = metadata,
        };
        var (persistedEntry, inserted, leaseOwned) = await UpsertPendingRecordingEntryForLeaseAsync(
            _db.DocumentEntries,
            entry,
            completionLeaseId,
            completionLeaseVersion,
            CancellationToken.None);
        // 记账令牌和增量写在同一个 store 文档内。entry upsert 后进程退出时，重试会继续
        // 记账；记账后进程退出时，同一 entry ID 的重试不会再次增加计数。
        if (leaseOwned)
        {
            await EnsureRecordingEntryCountedAsync(
                _db.DocumentStores,
                store.Id,
                persistedEntry.Id,
                DateTime.UtcNow,
                CancellationToken.None);
            if (inserted)
            {
                await LogStoreActivityAsync(
                    store,
                    userId,
                    TeamActivityAction.EntryCreated,
                    "entry",
                    persistedEntry.Id,
                    persistedEntry.Title);
            }
        }
        return persistedEntry;
    }

    internal const string PendingRecordingCompletionLeaseMetadataKey = "recordingCompletionLeaseId";
    internal const string PendingRecordingCompletionLeaseVersionMetadataKey =
        "recordingCompletionLeaseVersion";

    internal static string FormatRecordingCompletionLeaseVersion(long version)
        => version.ToString("D20", CultureInfo.InvariantCulture);

    internal static async Task<(DocumentEntry Entry, bool Inserted, bool LeaseOwned)>
        UpsertPendingRecordingEntryForLeaseAsync(
            IMongoCollection<DocumentEntry> entries,
            DocumentEntry entry,
            string completionLeaseId,
            long completionLeaseVersion,
            CancellationToken cancellationToken)
    {
        var formattedVersion = FormatRecordingCompletionLeaseVersion(completionLeaseVersion);
        var leaseIdPath = $"Metadata.{PendingRecordingCompletionLeaseMetadataKey}";
        var leaseVersionPath = $"Metadata.{PendingRecordingCompletionLeaseVersionMetadataKey}";
        var sameOrOlderLease = Builders<DocumentEntry>.Filter.Or(
            Builders<DocumentEntry>.Filter.Eq(leaseIdPath, completionLeaseId),
            Builders<DocumentEntry>.Filter.Exists(leaseIdPath, false),
            Builders<DocumentEntry>.Filter.Lt(leaseVersionPath, formattedVersion));
        var replaceable = Builders<DocumentEntry>.Filter.And(
            Builders<DocumentEntry>.Filter.Eq(e => e.Id, entry.Id),
            sameOrOlderLease);

        // 先尝试条件替换，再尝试首次插入。不能使用带复合过滤器的 upsert：当较新的
        // lease 已经占用同一确定性 _id 时，它会以 duplicate key 失败。显式拆开后，
        // 旧请求只会读到新所有者的条目，永远不能把它覆盖回旧版本。
        for (var attempt = 0; attempt < 3; attempt++)
        {
            var replaced = await entries.ReplaceOneAsync(
                replaceable,
                entry,
                new ReplaceOptions { IsUpsert = false },
                cancellationToken);
            if (replaced.MatchedCount == 1)
                return (entry, false, true);

            try
            {
                await entries.InsertOneAsync(entry, cancellationToken: cancellationToken);
                return (entry, true, true);
            }
            catch (MongoWriteException ex)
                when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // 另一租约在 replace 与 insert 之间占用了确定性 ID。重新进入条件
                // replace：当前请求较新时接管，较旧时持续被栅栏拒绝。
            }
        }

        var winner = await entries
            .Find(e => e.Id == entry.Id)
            .FirstOrDefaultAsync(cancellationToken);
        return winner != null
            ? (winner, false, winner.Metadata.TryGetValue(
                PendingRecordingCompletionLeaseMetadataKey,
                out var winnerLeaseId) && winnerLeaseId == completionLeaseId)
            : throw new InvalidOperationException("录音 pending 条目租约竞争未能收敛");
    }

    internal static async Task<bool> CompensateStalePendingRecordingEntryAsync(
        IMongoCollection<DocumentEntry> entries,
        IMongoCollection<DocumentStore> stores,
        string storeId,
        string entryId,
        string completionLeaseId,
        DateTime now,
        CancellationToken cancellationToken)
    {
        // 只删除仍带旧租约令牌的 pending 形态。新请求若已经接管，会先用自己的
        // lease ID 重写确定性条目；旧请求的补偿过滤器因此不会误删新所有者的结果。
        var staleLease = Builders<DocumentEntry>.Filter.And(
            Builders<DocumentEntry>.Filter.Eq(e => e.Id, entryId),
            Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, storeId),
            Builders<DocumentEntry>.Filter.Eq(
                $"Metadata.{PendingRecordingCompletionLeaseMetadataKey}",
                completionLeaseId));
        var deleted = await entries.DeleteOneAsync(staleLease, cancellationToken);
        if (deleted.DeletedCount == 0)
            return false;

        await ApplyDocumentCountDeletionAsync(
            stores,
            storeId,
            checked((int)deleted.DeletedCount),
            now,
            cancellationToken,
            [entryId]);
        return true;
    }

    private async Task<bool> MarkRecordingArchivePendingAsync(
        string sessionId,
        string userId,
        string storeId,
        string entryId,
        string completionLeaseId,
        bool requiresDeferredTranscription)
    {
        var pending = await _db.DocumentRecordingUploadSessions.UpdateOneAsync(
            s => s.Id == sessionId
                 && s.UserId == userId
                 && s.Status == DocumentRecordingUploadStatus.Completing
                 && s.CompletionLeaseId == completionLeaseId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.Status, DocumentRecordingUploadStatus.Completed)
                .Set(s => s.TaskPermitId, TaskExecutionContext.Current == null ? null : TaskExecutionContext.Current.PermitId)
                .Set(s => s.EntryId, entryId)
                .Set(
                    s => s.DeferredTranscriptionRunPending,
                    requiresDeferredTranscription)
                .Set(s => s.OwnerInstanceId, InstanceIdentity.Get(_config))
                .Set(s => s.ArchiveStatus, DocumentRecordingArchiveStatus.Pending)
                .Unset(s => s.ArchiveLeaseId)
                .Unset(s => s.CompletionLeaseId)
                .Set(s => s.ArchiveAttempts, 3)
                .Set(s => s.ArchiveNextAttemptAt, DateTime.UtcNow.AddMinutes(1))
                .Set(s => s.ArchiveError, "对象存储暂时不可用，已进入后台归档队列")
                .Set(s => s.UpdatedAt, DateTime.UtcNow)
                .Set(s => s.ExpiresAt, DateTime.UtcNow.AddYears(10)),
            cancellationToken: CancellationToken.None);
        if (pending.ModifiedCount == 0)
            return false;

        await ReleaseRecordingCountTokensAsync(
            _db.DocumentStores,
            storeId,
            [entryId],
            DateTime.UtcNow,
            CancellationToken.None);
        return true;
    }

    private async Task<DocumentStoreAgentRun?> EnsurePendingRecordingTranscriptionRunAsync(
        DocumentRecordingUploadSession session,
        DocumentEntry entry)
    {
        return await DocumentRecordingArchiveWorker.EnsureAndAcknowledgeDeferredTranscriptionRunAsync(
            _db.DocumentRecordingUploadSessions,
            _db.DocumentStoreAgentRuns,
            session,
            entry.Id,
            InstanceIdentity.Get(_config),
            DocumentRecordingArchiveWorker.RequiresDeferredTranscription(entry),
            CancellationToken.None);
    }

    private async Task<DocumentStoreAgentRun?> EnsureCompletedRecordingTranscriptionRunAsync(
        DocumentRecordingUploadSession session,
        DocumentEntry entry)
    {
        // completed 是可重入终态。首次请求若在终态 CAS 后、run 插入前中断，
        // 后续自动重试必须在这里补写晚到原文并重建同一个确定性转录任务。
        await PersistCompletedLiveTranscriptAsync(
            _db.DocumentEntries,
            entry,
            session,
            CancellationToken.None);
        var latestEntry = await _db.DocumentEntries
            .Find(candidate => candidate.Id == entry.Id && candidate.StoreId == entry.StoreId)
            .FirstOrDefaultAsync(CancellationToken.None);
        return await DocumentRecordingArchiveWorker.EnsureAndAcknowledgeDeferredTranscriptionRunAsync(
            _db.DocumentRecordingUploadSessions,
            _db.DocumentStoreAgentRuns,
            session,
            entry.Id,
            InstanceIdentity.Get(_config),
            latestEntry == null
                || DocumentRecordingArchiveWorker.RequiresDeferredTranscription(latestEntry),
            CancellationToken.None);
    }

    internal static string PendingRecordingEntryId(string sessionId)
        => $"recording-pending-{sessionId}";

    internal static string CompletedRecordingEntryId(string sessionId)
        => $"recording-completed-{sessionId}";

    internal static async Task<DocumentEntry?> FindRecoveredRecordingEntryAsync(
        IMongoCollection<DocumentEntry> entries,
        string sessionId,
        string userId,
        CancellationToken cancellationToken)
    {
        var recoveryIds = RecordingRecoveryEntryIds(sessionId);
        var recoveredEntries = await entries.Find(entry =>
                recoveryIds.Contains(entry.Id) && entry.CreatedBy == userId)
            .ToListAsync(cancellationToken);
        return recoveryIds
            .Select(recoveryId => recoveredEntries.FirstOrDefault(entry => entry.Id == recoveryId))
            .FirstOrDefault(entry => entry != null);
    }

    internal static string CompletedRecordingAttachmentId(string sessionId)
        => $"recording-attachment-{sessionId}";

    internal static IReadOnlyList<string> RecordingRecoveryEntryIds(string sessionId)
        => [CompletedRecordingEntryId(sessionId), PendingRecordingEntryId(sessionId)];

    internal static bool IsDeterministicRecordingEntryId(string entryId)
        => entryId.StartsWith("recording-completed-", StringComparison.Ordinal)
            || entryId.StartsWith("recording-pending-", StringComparison.Ordinal);

    internal static bool CanEnterRecordingCompletion(string status)
        => status is DocumentRecordingUploadStatus.Uploading
            or DocumentRecordingUploadStatus.Completing;

    internal const string RecordingCountedEntryIdsField = "RecordingCountedEntryIds";

    internal static async Task<bool> EnsureRecordingEntryCountedAsync(
        IMongoCollection<DocumentStore> stores,
        string storeId,
        string entryId,
        DateTime now,
        CancellationToken cancellationToken)
    {
        // 令牌与计数位于同一个 store 文档：过滤、$inc 与 $addToSet 是一次原子更新。
        // 它既能恢复 entry 已 upsert 但尚未记账的崩溃，也能阻止记账后响应丢失造成重复增加。
        var filter = Builders<DocumentStore>.Filter.And(
            Builders<DocumentStore>.Filter.Eq(s => s.Id, storeId),
            Builders<DocumentStore>.Filter.Ne(RecordingCountedEntryIdsField, entryId));
        var result = await stores.UpdateOneAsync(
            filter,
            Builders<DocumentStore>.Update
                .Inc(s => s.DocumentCount, 1)
                .AddToSet(RecordingCountedEntryIdsField, entryId)
                .Set(s => s.UpdatedAt, now),
            cancellationToken: cancellationToken);
        return result.ModifiedCount == 1;
    }

    internal static async Task ReleaseRecordingCountTokensAsync(
        IMongoCollection<DocumentStore> stores,
        string storeId,
        IReadOnlyCollection<string> entryIds,
        DateTime now,
        CancellationToken cancellationToken)
    {
        if (entryIds.Count == 0)
            return;

        // 令牌只覆盖“条目已 upsert、会话尚未进入 Completed”的崩溃窗口。
        // 终态后重试直接复用 session.EntryId，不会再次进入记账路径，因此立即移除令牌，
        // 让主知识库文档的数组规模受同时完成中的录音数约束，而不是随历史录音数增长。
        await stores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .PullAll(RecordingCountedEntryIdsField, entryIds)
                .Set(s => s.UpdatedAt, now),
            cancellationToken: cancellationToken);
    }

    internal sealed record EntryDeletionReceipt(string StoreId, string[] Counted, string[] Ordinary, long NormalDeleted, long ManagedDeleted)
    {
        public long DeletedCount => NormalDeleted + ManagedDeleted;
    }

    internal static async Task<EntryDeletionReceipt> BeginEntryDeletionAsync(MongoDbContext db, string storeId,
        IReadOnlyCollection<string> entryIds)
    {
        var counted = await ShortVideoMaterialProcessor.ReadCountedEntryIdsAsync(db.DocumentStores, storeId, entryIds);
        var ordinary = entryIds.Where(id => !counted.Contains(id)).ToArray();
        long normalDeleted = ordinary.Length == 0 ? 0
            : (await db.DocumentEntries.DeleteManyAsync(x => ordinary.Contains(x.Id), CancellationToken.None)).DeletedCount;
        long managedDeleted = 0;
        foreach (var id in counted)
            managedDeleted += (await db.DocumentEntries.DeleteOneAsync(x => x.Id == id && x.StoreId == storeId, CancellationToken.None)).DeletedCount;
        return new(storeId, counted.ToArray(), ordinary, normalDeleted, managedDeleted);
    }

    internal static async Task CompleteEntryDeletionCountsAsync(MongoDbContext db, EntryDeletionReceipt receipt, DateTime now)
    {
        await ApplyDocumentCountDeletionAsync(db.DocumentStores, receipt.StoreId, checked((int)receipt.NormalDeleted), now,
            CancellationToken.None, receipt.Ordinary.Where(IsDeterministicRecordingEntryId).ToArray());
        if (!await ShortVideoMaterialProcessor.ReleaseCountedEntriesAsync(db.DocumentStores, receipt.StoreId, receipt.Counted))
            throw new InvalidOperationException("条目计数尚未核对完成，请稍后查看文档空间");
    }

    internal static async Task ApplyDocumentCountDeletionAsync(
        IMongoCollection<DocumentStore> stores,
        string storeId,
        int deletedCount,
        DateTime now,
        CancellationToken cancellationToken,
        IReadOnlyCollection<string>? countedRecordingEntryIds = null)
    {
        if (deletedCount <= 0)
            return;

        // 删除只提交自身的实际减量，与普通新增及录音记账的 $inc 可交换。第二个
        // 原子 $max 仅修正历史异常导致的负数，不会覆盖任何并发写入的正计数。
        var decrement = Builders<DocumentStore>.Update
            .Inc(s => s.DocumentCount, -deletedCount)
            .Set(s => s.UpdatedAt, now);
        if (countedRecordingEntryIds is { Count: > 0 })
        {
            decrement = Builders<DocumentStore>.Update.Combine(
                decrement,
                Builders<DocumentStore>.Update.PullAll(
                    RecordingCountedEntryIdsField,
                    countedRecordingEntryIds));
        }
        await stores.UpdateOneAsync(
            s => s.Id == storeId,
            decrement,
            cancellationToken: cancellationToken);
        await stores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update.Max(s => s.DocumentCount, 0),
            cancellationToken: cancellationToken);
    }

    internal static async Task<DocumentRecordingUploadSession?> ClaimRecordingCompletionAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        string sessionId,
        string userId,
        string completionLeaseId,
        DateTime now,
        CancellationToken cancellationToken)
    {
        var claimableStatus = Builders<DocumentRecordingUploadSession>.Filter.Or(
            Builders<DocumentRecordingUploadSession>.Filter.Eq(
                s => s.Status,
                DocumentRecordingUploadStatus.Uploading),
            Builders<DocumentRecordingUploadSession>.Filter.And(
                Builders<DocumentRecordingUploadSession>.Filter.Eq(
                    s => s.Status,
                    DocumentRecordingUploadStatus.Completing),
                Builders<DocumentRecordingUploadSession>.Filter.Lte(
                    s => s.UpdatedAt,
                    now.Subtract(RecordingCompletionStaleLease))));
        return await sessions.FindOneAndUpdateAsync(
            Builders<DocumentRecordingUploadSession>.Filter.And(
                Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.Id, sessionId),
                Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.UserId, userId),
                claimableStatus),
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.Status, DocumentRecordingUploadStatus.Completing)
                .Set(s => s.CompletionLeaseId, completionLeaseId)
                .Inc(s => s.CompletionLeaseVersion, 1)
                .Set(s => s.UpdatedAt, now),
            new FindOneAndUpdateOptions<DocumentRecordingUploadSession>
            {
                ReturnDocument = ReturnDocument.After,
            },
            cancellationToken);
    }

    internal static async Task<bool> ReleaseRecordingCompletionClaimAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        string sessionId,
        string userId,
        string completionLeaseId,
        CancellationToken cancellationToken)
    {
        var released = await sessions.UpdateOneAsync(
            s => s.Id == sessionId
                 && s.UserId == userId
                 && s.Status == DocumentRecordingUploadStatus.Completing
                 && s.CompletionLeaseId == completionLeaseId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.Status, DocumentRecordingUploadStatus.Uploading)
                .Unset(s => s.CompletionLeaseId)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: cancellationToken);
        return released.ModifiedCount == 1;
    }

    internal static async Task<bool> AdoptUnownedRecordingArchiveAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        string sessionId,
        string userId,
        string instanceId,
        CancellationToken cancellationToken)
    {
        var archivePending = Builders<DocumentRecordingUploadSession>.Filter.In(
            s => s.ArchiveStatus,
            [DocumentRecordingArchiveStatus.Pending, DocumentRecordingArchiveStatus.Archiving]);
        var unowned = Builders<DocumentRecordingUploadSession>.Filter.Or(
            Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.OwnerInstanceId, null),
            Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.OwnerInstanceId, ""));
        var adopted = await sessions.UpdateOneAsync(
            Builders<DocumentRecordingUploadSession>.Filter.And(
                Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.Id, sessionId),
                Builders<DocumentRecordingUploadSession>.Filter.Eq(s => s.UserId, userId),
                archivePending,
                unowned),
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.OwnerInstanceId, instanceId)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: cancellationToken);
        return adopted.ModifiedCount == 1;
    }

    internal static async Task CleanupExpiredRecordingUploadsAsync(
        IReadOnlyCollection<string> expiredSessionIds,
        Func<IReadOnlyCollection<string>, Task> deleteChunks,
        Func<IReadOnlyCollection<string>, Task> deleteSessions)
    {
        if (expiredSessionIds.Count == 0)
            return;

        // 分片必须先删。若删除分片失败，会话仍保留，下次清理还能重新定位这些分片；
        // 反过来先删会话，一旦进程中断，分片将失去可恢复的 session 索引。
        await deleteChunks(expiredSessionIds);
        await deleteSessions(expiredSessionIds);
    }

    internal static async Task<(string LeaseId, IReadOnlyList<DocumentRecordingUploadSession> Sessions)>
        ClaimExpiredRecordingUploadsAsync(
            IMongoCollection<DocumentRecordingUploadSession> sessions,
            DateTime now,
            CancellationToken cancellationToken,
            int limit = RecordingExpiredCleanupBatchSize)
    {
        var staleBefore = now - RecordingCleanupStaleLease;
        var claimableStatus = Builders<DocumentRecordingUploadSession>.Filter.Or(
            Builders<DocumentRecordingUploadSession>.Filter.Eq(
                session => session.Status,
                DocumentRecordingUploadStatus.Uploading),
            Builders<DocumentRecordingUploadSession>.Filter.And(
                Builders<DocumentRecordingUploadSession>.Filter.Eq(
                    session => session.Status,
                    DocumentRecordingUploadStatus.Cancelled),
                Builders<DocumentRecordingUploadSession>.Filter.Ne(
                    session => session.CleanupLeaseId,
                    null),
                Builders<DocumentRecordingUploadSession>.Filter.Lte(
                    session => session.UpdatedAt,
                    staleBefore)));
        var eligible = Builders<DocumentRecordingUploadSession>.Filter.And(
            claimableStatus,
            Builders<DocumentRecordingUploadSession>.Filter.Ne(
                session => session.DeferredTranscriptionRunPending,
                true),
            Builders<DocumentRecordingUploadSession>.Filter.Lte(
                session => session.ExpiresAt,
                now));
        var candidateIds = await sessions
            .Find(eligible)
            .SortBy(session => session.ExpiresAt)
            .Limit(Math.Clamp(limit, 1, RecordingExpiredCleanupBatchSize))
            .Project(session => session.Id)
            .ToListAsync(cancellationToken);
        if (candidateIds.Count == 0)
            return (string.Empty, Array.Empty<DocumentRecordingUploadSession>());

        var leaseId = Guid.NewGuid().ToString("N");
        var claimedAt = DateTime.UtcNow;
        var claimFilter = Builders<DocumentRecordingUploadSession>.Filter.And(
            eligible,
            Builders<DocumentRecordingUploadSession>.Filter.In(
                session => session.Id,
                candidateIds));
        await sessions.UpdateManyAsync(
            claimFilter,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(session => session.Status, DocumentRecordingUploadStatus.Cancelled)
                .Set(session => session.CleanupLeaseId, leaseId)
                .Set(session => session.UpdatedAt, claimedAt),
            cancellationToken: cancellationToken);
        var claimed = await sessions
            .Find(session => candidateIds.Contains(session.Id)
                             && session.CleanupLeaseId == leaseId
                             && session.Status == DocumentRecordingUploadStatus.Cancelled
                             && !session.DeferredTranscriptionRunPending
                             && session.ExpiresAt <= now)
            .ToListAsync(cancellationToken);
        return (leaseId, claimed);
    }

    internal static IReadOnlyCollection<string> FindOrphanedRecordingSessionIds(
        IEnumerable<string> chunkSessionIds,
        IEnumerable<string> existingSessionIds)
    {
        var existing = existingSessionIds.ToHashSet(StringComparer.Ordinal);
        return chunkSessionIds
            .Where(id => !string.IsNullOrWhiteSpace(id) && !existing.Contains(id))
            .Distinct(StringComparer.Ordinal)
            .ToArray();
    }

    internal static async Task<bool> RefreshRecordingCompletionLeaseAsync(
        IMongoCollection<DocumentRecordingUploadSession> sessions,
        string sessionId,
        string userId,
        string completionLeaseId,
        DateTime now,
        CancellationToken cancellationToken)
    {
        var refreshed = await sessions.UpdateOneAsync(
            s => s.Id == sessionId
                 && s.UserId == userId
                 && s.Status == DocumentRecordingUploadStatus.Completing
                 && s.CompletionLeaseId == completionLeaseId,
            Builders<DocumentRecordingUploadSession>.Update
                .Set(s => s.UpdatedAt, now),
            cancellationToken: cancellationToken);
        return refreshed.ModifiedCount == 1;
    }

    private sealed class RecordingCompletionLeaseHeartbeat : IAsyncDisposable
    {
        private readonly CancellationTokenSource _stop = new();
        private readonly Task _run;

        public RecordingCompletionLeaseHeartbeat(
            IMongoCollection<DocumentRecordingUploadSession> sessions,
            string sessionId,
            string userId,
            string completionLeaseId,
            ILogger logger)
        {
            _run = RunAsync(
                sessions,
                sessionId,
                userId,
                completionLeaseId,
                logger,
                _stop.Token);
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();
            try
            {
                await _run;
            }
            catch (OperationCanceledException) when (_stop.IsCancellationRequested)
            {
                // 正常结束请求时中断下一次心跳等待。
            }
            _stop.Dispose();
        }

        private static async Task RunAsync(
            IMongoCollection<DocumentRecordingUploadSession> sessions,
            string sessionId,
            string userId,
            string completionLeaseId,
            ILogger logger,
            CancellationToken cancellationToken)
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                await Task.Delay(RecordingCompletionLeaseHeartbeatInterval, cancellationToken);
                try
                {
                    if (!await RefreshRecordingCompletionLeaseAsync(
                            sessions,
                            sessionId,
                            userId,
                            completionLeaseId,
                            DateTime.UtcNow,
                            cancellationToken))
                    {
                        return;
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception ex)
                {
                    // 15 分钟过期阈值覆盖短暂续租失败；保留循环继续自愈。
                    logger.LogWarning(
                        ex,
                        "[document-store] 录音完成租约续期失败 session={SessionId} lease={LeaseId}",
                        sessionId,
                        completionLeaseId);
                }
            }
        }
    }

    private async Task<(DocumentEntry Entry, Attachment Attachment, string? DocumentId, string FileUrl)>
        CreateUploadedDocumentEntryAsync(
            DocumentStore store,
            string userId,
            string? userName,
            string? avatarFileName,
            string fileName,
            string mime,
            byte[] bytes,
            string? parentId,
            CancellationToken cancellationToken,
            int assetSaveAttempts = 1,
            StoredUploadAsset? storedAsset = null,
            string? recordingSessionId = null)
    {
        var storedUpload = storedAsset ?? await SaveUploadedAssetAsync(
            fileName,
            mime,
            bytes,
            cancellationToken,
            assetSaveAttempts);
        var stored = storedUpload.Asset;

        string? extractedText = null;
        if (_fileContentExtractor.IsSupported(mime))
            extractedText = _fileContentExtractor.Extract(bytes, mime, fileName);
        else if (mime.StartsWith("text/") || mime == "application/json" || mime == "application/xml")
            extractedText = System.Text.Encoding.UTF8.GetString(bytes);

        var attachment = new Attachment
        {
            AttachmentId = recordingSessionId == null
                ? Guid.NewGuid().ToString()
                : CompletedRecordingAttachmentId(recordingSessionId),
            UploaderId = userId,
            FileName = fileName,
            MimeType = mime,
            Size = bytes.LongLength,
            Url = stored.Url,
            // `_it/` 那条受控路径自己带 key（它还牵着回收账），其余走存储回填的真实 key。
            StorageKey = storedUpload.StorageKey ?? storedUpload.Asset.Key,
            Sha256 = stored.Sha256?.ToLowerInvariant(),
            Type = AttachmentType.Document,
            UploadedAt = DateTime.UtcNow,
            ExtractedText = extractedText?.Length > 50000 ? extractedText[..50000] : extractedText,
        };
        if (recordingSessionId == null)
        {
            await _db.Attachments.InsertOneAsync(attachment, cancellationToken: cancellationToken);
        }
        else
        {
            await _db.Attachments.ReplaceOneAsync(
                a => a.AttachmentId == attachment.AttachmentId,
                attachment,
                new ReplaceOptions { IsUpsert = true },
                cancellationToken);
        }

        string? documentId = null;
        if (!string.IsNullOrWhiteSpace(extractedText))
        {
            var parsed = await _documentService.ParseAsync(extractedText);
            parsed.Title = Path.GetFileNameWithoutExtension(fileName);
            await _documentService.SaveAsync(parsed);
            documentId = parsed.Id;
        }

        var summary = extractedText?.Length > 200 ? extractedText[..200] : extractedText;
        var contentIndex = extractedText?.Length > 2000 ? extractedText[..2000] : extractedText;
        var entry = new DocumentEntry
        {
            Id = recordingSessionId == null
                ? Guid.NewGuid().ToString("N")
                : CompletedRecordingEntryId(recordingSessionId),
            StoreId = store.Id,
            ParentId = string.IsNullOrEmpty(parentId) ? null : parentId,
            AttachmentId = attachment.AttachmentId,
            DocumentId = documentId,
            Title = fileName,
            Summary = summary?.Trim(),
            SourceType = DocumentSourceType.Upload,
            ContentType = mime,
            FileSize = bytes.LongLength,
            CreatedBy = userId,
            CreatedByName = userName,
            CreatedByAvatarFileName = avatarFileName,
            UpdatedBy = userId,
            UpdatedByName = userName,
            ContentIndex = contentIndex?.Trim(),
            LastChangedAt = DateTime.UtcNow,
        };
        var entryCreated = true;
        if (recordingSessionId == null)
        {
            await _db.DocumentEntries.InsertOneAsync(entry, cancellationToken: cancellationToken);
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == store.Id,
                Builders<DocumentStore>.Update
                    .Inc(s => s.DocumentCount, 1)
                    .Set(s => s.UpdatedAt, DateTime.UtcNow),
                cancellationToken: cancellationToken);
        }
        else
        {
            var upsert = await _db.DocumentEntries.ReplaceOneAsync(
                e => e.Id == entry.Id,
                entry,
                new ReplaceOptions { IsUpsert = true },
                cancellationToken);
            entryCreated = upsert.UpsertedId != null;

            // 录音完成跨越附件、条目、计数、会话四个写入。确定性记账令牌让恢复可以
            // 无条件重试：第一次成功增加一次，之后均为无副作用命中。
            await EnsureRecordingEntryCountedAsync(
                _db.DocumentStores,
                store.Id,
                entry.Id,
                DateTime.UtcNow,
                cancellationToken);
        }

        _logger.LogInformation(
            "[document-store] File uploaded: {EntryId} '{FileName}' ({Size}B) to store {StoreId} by {UserId}",
            entry.Id, fileName, bytes.LongLength, store.Id, userId);
        if (entryCreated)
            await LogStoreActivityAsync(store, userId, TeamActivityAction.EntryCreated, "entry", entry.Id, entry.Title);

        try
        {
            await _documentAssetCleanup.MarkUploadCommittedAsync(
                storedUpload.StorageKey,
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            // 条目已经建立有效引用；后台会据此识别上传已提交并移除待回滚任务。
            _logger.LogWarning(ex, "[document-store] 上传提交后清理意图撤销延迟 entry={EntryId}", entry.Id);
        }

        return (entry, attachment, documentId, stored.Url);
    }

    private async Task<StoredUploadAsset> SaveUploadedAssetAsync(
        string fileName,
        string mime,
        byte[] bytes,
        CancellationToken cancellationToken,
        int assetSaveAttempts)
    {
        // 传原始文件名，让存储优先沿用扩展名；浏览器上报的 m4a MIME 并不可靠。
        var attempts = Math.Clamp(assetSaveAttempts, 1, 3);
        for (var attempt = 1; attempt <= attempts; attempt++)
        {
            try
            {
                if (FederatedConsoleSessionPolicy.IsSynthetic(User))
                {
                    var extension = Regex.IsMatch(Path.GetExtension(fileName), @"^\.[a-zA-Z0-9]{1,10}$")
                        ? Path.GetExtension(fileName).ToLowerInvariant()
                        : ".bin";
                    var key = $"_it/stable-smoke-document/{Guid.NewGuid():N}{extension}";
                    await _documentAssetCleanup.TrackPendingUploadAsync(key, cancellationToken);
                    await _assetStorage.UploadToKeyAsync(key, bytes, mime, cancellationToken);
                    var sha256 = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                    return new StoredUploadAsset(
                        new StoredAsset(sha256, _assetStorage.BuildUrlForKey(key), bytes.LongLength, mime, key),
                        key);
                }

                return new StoredUploadAsset(
                    await _assetStorage.SaveAsync(
                        bytes, mime, cancellationToken,
                        domain: "prd-agent", type: "doc", fileName: fileName),
                    null);
            }
            catch (Exception ex) when (attempt < attempts && IsAssetStorageFailure(ex))
            {
                _logger.LogWarning(
                    ex,
                    "[document-store] 录音资产写入失败，准备第 {NextAttempt}/{TotalAttempts} 次尝试",
                    attempt + 1,
                    attempts);
                await Task.Delay(TimeSpan.FromMilliseconds(250 * attempt), cancellationToken);
            }
        }
        throw new InvalidOperationException("资产存储重试未返回结果");
    }

    private static bool IsAssetStorageFailure(Exception ex)
        => ex is AmazonS3Exception
            or CosServerException
            or CosClientException
            or HttpRequestException
            or TimeoutException;

    /// <summary>
    /// 替换已有条目的文件内容（原地替换）。保留条目 Id / 父文件夹 / 标签 /
    /// 主文档 / 置顶状态，仅更新正文、附件与标题，避免"删除再上传"丢失这些关联。
    /// </summary>
    [HttpPost("entries/{entryId}/replace")]
    [RequestSizeLimit(MaxUploadBytes + 64 * 1024)]
    public async Task<IActionResult> ReplaceEntryFile(string entryId, [FromForm] IFormFile file, CancellationToken ct = default)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync(ct);
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));
        if (entry.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹无法替换文件"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync(ct);
        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId, ct);
        if (store == null || !await CanWriteStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        if (entry.Writing != null) return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在作者工作区编辑并审核发布"));

        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择要替换的文件"));
        if (file.Length > MaxUploadBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"文件大小不能超过 {MaxUploadBytes / 1024 / 1024}MB"));

        // 覆盖前先捕获旧的 Attachment / ParsedPrd 引用，待替换成功后清理，
        // 否则每次替换都把上一版正文 + Attachment 记录变成永久孤儿（删条目时只按新 id 清理，清不到历史版本）
        var oldAttachmentId = entry.AttachmentId;
        var oldDocumentId = entry.DocumentId;
        var oldAttachment = string.IsNullOrWhiteSpace(oldAttachmentId)
            ? null
            : await _db.Attachments.Find(a => a.AttachmentId == oldAttachmentId).FirstOrDefaultAsync(ct);

        var mime = InferMime(file.ContentType, file.FileName);

        byte[] bytes;
        await using (var ms = new MemoryStream())
        {
            await file.CopyToAsync(ms, ct);
            bytes = ms.ToArray();
        }

        var storedUpload = await SaveUploadedAssetAsync(file.FileName, mime, bytes, ct, assetSaveAttempts: 1);
        var stored = storedUpload.Asset;

        string? extractedText = null;
        if (_fileContentExtractor.IsSupported(mime))
            extractedText = _fileContentExtractor.Extract(bytes, mime, file.FileName);
        else if (mime.StartsWith("text/") || mime == "application/json" || mime == "application/xml")
            extractedText = System.Text.Encoding.UTF8.GetString(bytes);

        var attachment = new Attachment
        {
            UploaderId = userId,
            FileName = file.FileName,
            MimeType = mime,
            Size = file.Length,
            Url = stored.Url,
            // `_it/` 那条受控路径自己带 key（它还牵着回收账），其余走存储回填的真实 key。
            StorageKey = storedUpload.StorageKey ?? storedUpload.Asset.Key,
            Sha256 = stored.Sha256?.ToLowerInvariant(),
            Type = AttachmentType.Document,
            UploadedAt = DateTime.UtcNow,
            ExtractedText = extractedText?.Length > 50000 ? extractedText[..50000] : extractedText,
        };
        await _db.Attachments.InsertOneAsync(attachment, cancellationToken: ct);

        string? documentId = null;
        if (!string.IsNullOrWhiteSpace(extractedText))
        {
            var parsed = await _documentService.ParseAsync(extractedText);
            parsed.Title = Path.GetFileNameWithoutExtension(file.FileName);
            await _documentService.SaveAsync(parsed);
            documentId = parsed.Id;
        }

        var summary = extractedText?.Length > 200 ? extractedText[..200] : extractedText;
        var contentIndex = extractedText?.Length > 2000 ? extractedText[..2000] : extractedText;

        var replacement = await _db.DocumentEntries.UpdateOneAsync(
            DocumentEntryWriteGuard.ForCurrentLifecycle(entry),
            Builders<DocumentEntry>.Update
                .Set(e => e.AttachmentId, attachment.AttachmentId)
                .Set(e => e.DocumentId, documentId)
                .Set(e => e.Title, file.FileName ?? entry.Title)
                .Set(e => e.Summary, summary?.Trim())
                .Set(e => e.ContentType, mime)
                .Set(e => e.FileSize, file.Length)
                .Set(e => e.ContentIndex, contentIndex?.Trim())
                .Set(e => e.UpdatedBy, userId)
                .Set(e => e.UpdatedByName, userName)
                .Set(e => e.UpdatedAt, DateTime.UtcNow)
                .Set(e => e.LastChangedAt, DateTime.UtcNow),
            cancellationToken: ct);

        // 没有提交替换时，不能重绑评论或清理旧引用：它们仍属于回收站/恢复后的内容。
        if (replacement.MatchedCount == 0)
            return Conflict(ApiResponse<object>.Fail(
                "DOCUMENT_TRASH_CONFLICT", "内容已被删除或恢复，请刷新后重新选择文件"));

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == entry.StoreId,
            Builders<DocumentStore>.Update.Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

        // 正文已变，重新绑定/失效该条目下的划词评论
        if (!string.IsNullOrWhiteSpace(extractedText))
        {
            await RebindInlineCommentsAsync(entryId, extractedText);
        }
        else
        {
            // 新文件无可提取正文（图片/音频/扫描 PDF 等）：原有划词评论的锚点已无正文可定位，
            // 把非全文评论批量置为 Orphaned；全文评论（无锚点）保持 Active 不动。
            // 同 RebindInlineCommentsAsync：用 Ne(IsWholeDocument, true) 而非 !c.IsWholeDocument，
            // 否则缺该字段的历史评论会被静默排除（漏置 Orphaned）。
            var orphanFilter = Builders<DocumentInlineComment>.Filter.And(
                Builders<DocumentInlineComment>.Filter.Eq(c => c.EntryId, entryId),
                Builders<DocumentInlineComment>.Filter.Eq(c => c.Status, DocumentInlineCommentStatus.Active),
                Builders<DocumentInlineComment>.Filter.Ne(c => c.IsWholeDocument, true));
            await _db.DocumentInlineComments.UpdateManyAsync(
                orphanFilter,
                Builders<DocumentInlineComment>.Update
                    .Set(x => x.Status, DocumentInlineCommentStatus.Orphaned)
                    .Set(x => x.UpdatedAt, DateTime.UtcNow));
        }

        // 替换主流程已成功，旧 Attachment / ParsedPrd 尽力而为清理（与 DeleteEntry 一致：只删 DB 记录，
        // 不动存储 blob —— blob 按 sha 去重为多条目共享，删除路径同样不调 _assetStorage）。
        // 清理失败不影响替换结果：CT.None 保证不被客户端断开打断，try/catch + 警告日志兜底。
        if (!string.IsNullOrEmpty(oldDocumentId) && oldDocumentId != documentId)
        {
            try
            {
                // ParsedPrd.Id 由内容哈希派生：解析正文相同的多个条目会共享同一个 DocumentId。
                // 删除前先做引用计数守卫——仍有其它条目指向它则跳过，避免误删共享正文/预览。
                var stillReferenced = await _db.DocumentEntriesIncludingTrash
                    .Find(e => e.DocumentId == oldDocumentId && e.Id != entryId)
                    .AnyAsync(CancellationToken.None);
                if (!stillReferenced)
                {
                    await _db.Documents.DeleteOneAsync(d => d.Id == oldDocumentId, CancellationToken.None);
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[document-store] Replace cleanup: 删除旧 ParsedPrd 失败 docId={DocId} entry={EntryId}", oldDocumentId, entryId);
            }
        }
        // Attachment 为条目独占：上传与替换每次都新建独立 Attachment（默认 Guid Id，
        // grep `AttachmentId =` 仅 request 传入 / 新建赋值，无复用共享场景），故直接删旧记录。
        if (!string.IsNullOrEmpty(oldAttachmentId) && oldAttachmentId != attachment.AttachmentId)
        {
            try
            {
                if (oldAttachment != null)
                {
                    await _documentAssetCleanup.TrackPendingAsync(
                        new[] { oldAttachment },
                        CancellationToken.None);
                }
                if (!await _db.DocumentEntriesIncludingTrash.Find(e => e.AttachmentId == oldAttachmentId).AnyAsync(CancellationToken.None))
                    await _db.Attachments.DeleteOneAsync(a => a.AttachmentId == oldAttachmentId, CancellationToken.None);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[document-store] Replace cleanup: 删除旧 Attachment 失败 attId={AttId} entry={EntryId}", oldAttachmentId, entryId);
            }
        }

        _logger.LogInformation("[document-store] Entry replaced: {EntryId} -> '{FileName}' ({Size}B) by {UserId}",
            entryId, file.FileName, file.Length, userId);

        var updated = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync(ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            entry = updated,
            attachmentId = attachment.AttachmentId,
            documentId,
            fileUrl = stored.Url,
        }));
    }

    // ─────────────────────────────────────────────
    // 文档内容读取
    // ─────────────────────────────────────────────

    /// <summary>获取文档条目的文本内容（从 ParsedPrd 或 Attachment.ExtractedText）</summary>
    [HttpGet("entries/{entryId}/content")]
    public async Task<IActionResult> GetEntryContent(string entryId)
    {
        var userId = GetUserId();
        var (entry, _, error) = await LoadReadableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // 优先从 ParsedPrd 读取完整内容
        string? content = null;
        string? title = null;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var doc = await _documentService.GetByIdAsync(entry.DocumentId);
            if (doc != null)
            {
                content = doc.RawContent;
                title = doc.Title;
            }
        }

        // 兜底：从 Attachment.ExtractedText 读取
        if (string.IsNullOrEmpty(content) && !string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments
                .Find(a => a.AttachmentId == entry.AttachmentId)
                .FirstOrDefaultAsync();
            if (att != null)
            {
                content = att.ExtractedText;
                title = att.FileName;
            }
        }

        // 文件下载 URL
        string? fileUrl = null;
        if (!string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments
                .Find(a => a.AttachmentId == entry.AttachmentId)
                .FirstOrDefaultAsync();
            fileUrl = att?.Url;
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            entryId = entry.Id,
            title = entry.Writing?.Published?.Title ?? title ?? entry.Title,
            updatedAt = entry.UpdatedAt,
            content,
            contentType = entry.ContentType,
            fileUrl,
            hasContent = !string.IsNullOrEmpty(content),
        }));
    }

    /// <summary>下载条目原始附件（顺序流式传输 + 范围请求支持 + 防嗅探与脚本沙箱头）。</summary>
    [HttpGet("entries/{entryId}/download")]
    public async Task<IActionResult> DownloadEntryAttachment(string entryId, CancellationToken ct)
    {
        var userId = GetUserId();
        var (entry, _, error) = await LoadReadableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null || string.IsNullOrWhiteSpace(entry.AttachmentId))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "该文档没有可下载的原始文件"));

        if (_assetProtocol != null)
        {
            var outcome = await _assetProtocol.OpenEntryDownloadStreamAsync(entry, ct);
            if (!outcome.Success || outcome.Stream == null)
            {
                return StatusCode(outcome.HttpStatus,
                    ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.NOT_FOUND, outcome.ErrorMessage ?? "原始文件不可用"));
            }

            DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(Response);
            return File(outcome.Stream, outcome.MimeType, outcome.SafeFileName, enableRangeProcessing: true);
        }

        // 单元测试直接 new 控制器且未注入 _assetProtocol 时的兼容路径（同样优先走顺序读取流 + 安全头）
        var attachment = await _db.Attachments
            .Find(item => item.AttachmentId == entry.AttachmentId)
            .FirstOrDefaultAsync(ct);
        if (attachment == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "该文档没有可下载的原始文件"));

        var safeName = DocumentStoreAssetProtocolService.SanitizeFileName(attachment.FileName);
        if (string.IsNullOrWhiteSpace(safeName)) safeName = "document.bin";
        var rawMime = string.IsNullOrWhiteSpace(attachment.MimeType) ? "application/octet-stream" : attachment.MimeType;
        var respMime = DocumentStoreAssetProtocolService.IsActiveScriptMime(rawMime) ? "application/octet-stream" : rawMime;
        var key = !string.IsNullOrWhiteSpace(attachment.StorageKey)
            ? attachment.StorageKey
            : TryGetLocalAssetStorageKey(attachment.Url);

        if (!string.IsNullOrWhiteSpace(key))
        {
            var handle = await _assetStorage.TryOpenReadByKeyAsync(key, ct);
            if (handle != null)
            {
                DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(Response);
                return File(handle.Content, respMime, safeName, enableRangeProcessing: true);
            }
            if (attachment.Size <= DocumentStoreAssetProtocolService.MaxLegacyByteFallbackBytes)
            {
                var fallback = await _assetStorage.TryDownloadBytesAsync(key, ct);
                if (fallback is { Length: > 0 })
                {
                    DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(Response);
                    return File(fallback, respMime, safeName);
                }
            }
        }

        return NotFound(ApiResponse<object>.Fail("ASSET_NOT_FOUND", "原始文件已不可用，请重新上传该文件后再下载"));
    }

    /// <summary>把知识库条目一键生成海报/教程/文案 HTML，并发布到网页托管。</summary>
    [HttpPost("entries/{entryId}/creative-publish")]
    public async Task<IActionResult> CreativePublishEntry(string entryId, [FromBody] CreativePublishEntryRequest? request)
    {
        request ??= new CreativePublishEntryRequest();
        var userId = GetUserId();
        var (entry, store, error) = await LoadReadableEntryAsync(entryId, userId);
        if (error != null) return error;
        if (entry is null || store is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));
        if (entry.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不能生成托管页面"));

        var kind = NormalizeCreativePublishKind(request.Kind);
        if (kind == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "创作类型仅支持 poster、tutorial、copy-html、page"));

        var source = await ResolveEntryTextAsync(entry);
        if (string.IsNullOrWhiteSpace(source.Content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "该知识暂未提取到可生成的文本内容"));

        var title = source.Title ?? entry.Title;
        var requestId = Guid.NewGuid().ToString("N");
        var userPrompt = BuildCreativePublishPrompt(kind, title, store.Name, source.Content, request.Instruction);
        using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
            RequestId: requestId,
            GroupId: null,
            SessionId: null,
            UserId: userId,
            ViewRole: null,
            DocumentChars: source.Content.Length,
            DocumentHash: null,
            SystemPromptRedacted: "[DocumentStore-CreativePublish]",
            RequestType: "chat",
            AppCallerCode: AppCallerRegistry.DocumentStoreAgent.CreativePublish.HtmlGenerate));

        var gatewayRequest = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.DocumentStoreAgent.CreativePublish.HtmlGenerate,
            ModelType = ModelTypes.Chat,
            Stream = true,
            IncludeThinking = true,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "system", ["content"] = CreativePublishSystemPrompt },
                    new JsonObject { ["role"] = "user", ["content"] = userPrompt },
                },
                ["temperature"] = 0.55,
                ["max_tokens"] = 12000,
            },
            Context = new GatewayRequestContext
            {
                UserId = userId,
                QuestionText = $"[creative-publish:{kind}] {title[..Math.Min(title.Length, 120)]}",
            },
        };

        var fullText = new System.Text.StringBuilder();
        await foreach (var chunk in _gateway.StreamAsync(gatewayRequest, CancellationToken.None))
        {
            if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
            {
                fullText.Append(chunk.Content);
                continue;
            }

            if (chunk.Type == GatewayChunkType.Error)
            {
                var message = chunk.Error ?? chunk.Content ?? "页面生成失败";
                return StatusCode(502, ApiResponse<object>.Fail("LLM_GATEWAY_ERROR", message));
            }
        }

        var html = NormalizeCreativeHtml(fullText.ToString(), title, kind);
        if (string.IsNullOrWhiteSpace(html))
            return StatusCode(502, ApiResponse<object>.Fail("LLM_EMPTY_RESPONSE", "页面生成结果为空"));

        var kindLabel = CreativePublishKindLabel(kind);
        var site = await _hostedSites.CreateFromContentAsync(
            userId,
            html,
            $"{title} - {kindLabel}",
            $"由知识库「{store.Name}」条目「{title}」一键生成",
            "document-store-creative",
            entry.Id,
            new List<string> { "知识库", kindLabel, store.Name },
            "知识库创作发布",
            CancellationToken.None);

        return Ok(ApiResponse<object>.Ok(new
        {
            siteId = site.Id,
            siteUrl = site.SiteUrl,
            title = site.Title,
            kind,
            kindLabel,
            htmlLength = html.Length,
        }));
    }

    // ─────────────────────────────────────────────
    // 跨环境同步：导出 / 导入（design.acceptance.kb.md §5.C）
    // ─────────────────────────────────────────────

    /// <summary>
    /// 导出整库为 bundle JSON（测试↔正式环境同步用）。
    /// 文本类条目导出正文 markdown；二进制附件本期只标 skipped，不打包文件体。
    /// </summary>
    [HttpGet("stores/{storeId}/export")]
    public async Task<IActionResult> ExportStore(string storeId)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        var entries = await _db.DocumentEntries.Find(e => e.StoreId == storeId).ToListAsync();
        var exported = new List<object>();
        var skippedBinary = 0;

        foreach (var e in entries)
        {
            string? content = null;
            if (!e.IsFolder && !string.IsNullOrEmpty(e.DocumentId))
            {
                var doc = await _documentService.GetByIdAsync(e.DocumentId);
                content = doc?.RawContent;
            }
            var binaryOnly = !e.IsFolder && string.IsNullOrEmpty(content) && !string.IsNullOrEmpty(e.AttachmentId);
            if (binaryOnly) skippedBinary++;

            exported.Add(new
            {
                exportId = e.Id,
                parentExportId = e.ParentId,
                isFolder = e.IsFolder,
                title = e.Title,
                summary = e.Summary,
                sourceType = e.SourceType,
                contentType = e.ContentType,
                fileSize = e.FileSize,
                tags = e.Tags,
                metadata = e.Metadata,
                content,
                binarySkipped = binaryOnly,
            });
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            version = 1,
            store = new
            {
                store!.Name,
                store.Description,
                store.Tags,
                store.IsPublic,
                store.TemplateKey,
                store.CoverImageUrl,
                store.TagColors,
            },
            entries = exported,
            stats = new { total = entries.Count, binarySkipped = skippedBinary },
        }));
    }

    /// <summary>
    /// 导入 bundle（跨环境同步用）。按库名 find-or-create（owner=调用方），
    /// 按 metadata.reportId 幂等去重（已存在跳过），保留文件夹层级。
    /// 导入的是已验收报告，不再过模板校验。
    /// </summary>
    [HttpPost("stores/import")]
    public async Task<IActionResult> ImportStore([FromBody] ImportStoreBundle bundle)
    {
        var (userId, userName, avatarFileName) = await GetActorWithAvatarAsync();
        if (bundle == null || bundle.Store == null || string.IsNullOrWhiteSpace(bundle.Store.Name) || bundle.Entries == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "bundle 格式不正确"));

        var meta = bundle.Store;
        var entries = bundle.Entries;
        var store = await _db.DocumentStores
            .Find(s => s.OwnerId == userId && s.Name == meta.Name).FirstOrDefaultAsync();
        if (store == null)
        {
            // 仅接受白名单 8 色调色板 key，其他丢弃
            var allowedColors = new HashSet<string> { "red", "orange", "yellow", "green", "teal", "blue", "purple", "gray" };
            var importedColors = meta.TagColors == null
                ? new Dictionary<string, string>()
                : meta.TagColors
                    .Where(kv => !string.IsNullOrWhiteSpace(kv.Key) && allowedColors.Contains(kv.Value))
                    .ToDictionary(kv => kv.Key.Trim(), kv => kv.Value);
            store = new DocumentStore
            {
                Name = meta.Name.Trim(),
                Description = meta.Description,
                OwnerId = userId,
                Tags = meta.Tags ?? new List<string>(),
                IsPublic = meta.IsPublic,
                TemplateKey = string.IsNullOrWhiteSpace(meta.TemplateKey) ? null : meta.TemplateKey.Trim(),
                CoverImageUrl = meta.CoverImageUrl,
                TagColors = importedColors,
            };
            await _db.DocumentStores.InsertOneAsync(store);
        }
        else if (!string.IsNullOrWhiteSpace(meta.TemplateKey) && store.TemplateKey != meta.TemplateKey.Trim())
        {
            // 复用已存在的同名库：补 bundle 带来的 templateKey，否则目标库 templateKey 为 null，
            // 排序/校验不生效（与归档脚本复用库补 templateKey 同理）。
            var tk = meta.TemplateKey.Trim();
            await _db.DocumentStores.UpdateOneAsync(s => s.Id == store.Id,
                Builders<DocumentStore>.Update.Set(s => s.TemplateKey, tk).Set(s => s.UpdatedAt, DateTime.UtcNow));
            store.TemplateKey = tk;
        }

        // 同名库复用时也合并 bundle 的 TagColors（白名单 sanitize，merge 优先 bundle 值）。
        // 不 merge 的话跨环境同步会丢失自定义颜色。
        if (meta.TagColors != null && meta.TagColors.Count > 0)
        {
            var allowedColors = new HashSet<string> { "red", "orange", "yellow", "green", "teal", "blue", "purple", "gray" };
            var merged = store.TagColors ?? new Dictionary<string, string>();
            var dirty = false;
            foreach (var kv in meta.TagColors)
            {
                if (string.IsNullOrWhiteSpace(kv.Key) || !allowedColors.Contains(kv.Value)) continue;
                var k = kv.Key.Trim();
                if (!merged.TryGetValue(k, out var cur) || cur != kv.Value) { merged[k] = kv.Value; dirty = true; }
            }
            if (dirty)
            {
                await _db.DocumentStores.UpdateOneAsync(s => s.Id == store.Id,
                    Builders<DocumentStore>.Update.Set(s => s.TagColors, merged).Set(s => s.UpdatedAt, DateTime.UtcNow));
                store.TagColors = merged;
            }
        }

        var existing = await _db.DocumentEntries.Find(e => e.StoreId == store.Id).ToListAsync();
        var existingReportIds = new HashSet<string>(existing
            .Where(e => e.Metadata != null && e.Metadata.ContainsKey("reportId"))
            .Select(e => e.Metadata["reportId"]));
        // 已存在文件夹按 (parentId, title) 索引，重复导入时复用而非重建（保证幂等）
        var existingFolders = existing.Where(e => e.IsFolder)
            .GroupBy(e => (e.ParentId ?? "", e.Title))
            .ToDictionary(g => g.Key, g => g.First().Id);

        var idMap = new Dictionary<string, string>(); // exportId -> 新 entryId
        int created = 0, skipped = 0, failed = 0;

        // 文件夹先建（按层级 parent-first，多趟扫描直到无进展）
        var pendingFolders = entries.Where(e => e.IsFolder).ToList();
        var guard = 0;
        while (pendingFolders.Count > 0 && guard++ < 1000)
        {
            var progressed = false;
            foreach (var f in pendingFolders.ToList())
            {
                string? newParent = null;
                if (!string.IsNullOrEmpty(f.ParentExportId) && !idMap.TryGetValue(f.ParentExportId, out newParent))
                    continue; // 父文件夹还没建，下一趟再来

                // 幂等：同 (parent, title) 已存在则复用，不重复建
                var folderKey = (newParent ?? "", f.Title);
                if (existingFolders.TryGetValue(folderKey, out var reuseId))
                {
                    idMap[f.ExportId] = reuseId;
                    skipped++;
                    pendingFolders.Remove(f);
                    progressed = true;
                    continue;
                }

                var folder = new DocumentEntry
                {
                    StoreId = store.Id,
                    ParentId = newParent,
                    IsFolder = true,
                    Title = f.Title,
                    SourceType = DocumentSourceType.Upload,
                    ContentType = "application/x-folder",
                    Tags = f.Tags ?? new List<string>(),
                    Metadata = f.Metadata ?? new Dictionary<string, string>(),
                    CreatedBy = userId,
                    CreatedByName = userName,
                    CreatedByAvatarFileName = avatarFileName,
                    UpdatedBy = userId,
                    UpdatedByName = userName,
                };
                await _db.DocumentEntries.InsertOneAsync(folder);
                idMap[f.ExportId] = folder.Id;
                existingFolders[folderKey] = folder.Id; // 同次导入内也复用
                created++;
                pendingFolders.Remove(f);
                progressed = true;
            }
            if (!progressed) break; // 剩下的是孤儿父引用，停止
        }

        // 文件类条目
        foreach (var fe in entries.Where(e => !e.IsFolder))
        {
            try
            {
                // 跳过无正文的非文件夹条目：本期同步只搬文本正文，无正文（含二进制 skipped、
                // 或纯标题空壳）建出来也是空壳，且无 reportId 时重复同步会重复插入，一律跳过。
                if (string.IsNullOrEmpty(fe.Content)) { skipped++; continue; }

                var reportId = fe.Metadata != null && fe.Metadata.TryGetValue("reportId", out var rid) ? rid : null;
                if (!string.IsNullOrEmpty(reportId) && existingReportIds.Contains(reportId)) { skipped++; continue; }

                string? parentId = null;
                if (!string.IsNullOrEmpty(fe.ParentExportId)) idMap.TryGetValue(fe.ParentExportId, out parentId);

                var entry = new DocumentEntry
                {
                    StoreId = store.Id,
                    ParentId = parentId,
                    IsFolder = false,
                    Title = fe.Title,
                    Summary = fe.Summary,
                    SourceType = DocumentSourceType.Import,
                    ContentType = string.IsNullOrEmpty(fe.ContentType) ? "text/markdown" : fe.ContentType,
                    FileSize = fe.FileSize,
                    Tags = fe.Tags ?? new List<string>(),
                    Metadata = fe.Metadata ?? new Dictionary<string, string>(),
                    CreatedBy = userId,
                    CreatedByName = userName,
                    CreatedByAvatarFileName = avatarFileName,
                    UpdatedBy = userId,
                    UpdatedByName = userName,
                    LastChangedAt = DateTime.UtcNow,
                };

                if (!string.IsNullOrEmpty(fe.Content))
                {
                    var parsed = await _documentService.ParseAsync(fe.Content);
                    parsed.Title = fe.Title;
                    await _documentService.SaveAsync(parsed);
                    entry.DocumentId = parsed.Id;
                    entry.ContentIndex = fe.Content.Length > 2000 ? fe.Content[..2000] : fe.Content;
                }

                await _db.DocumentEntries.InsertOneAsync(entry);
                if (!string.IsNullOrEmpty(reportId)) existingReportIds.Add(reportId);
                created++;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[document-store] import entry failed: {Title}", fe.Title);
                failed++;
            }
        }

        var count = await _db.DocumentEntries.CountDocumentsAsync(e => e.StoreId == store.Id);
        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == store.Id,
            Builders<DocumentStore>.Update
                .Set(s => s.DocumentCount, (int)count)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Imported into store {StoreId}: +{Created} ~{Skipped} skipped, {Failed} failed",
            store.Id, created, skipped, failed);

        return Ok(ApiResponse<object>.Ok(new { storeId = store.Id, created, skipped, failed }));
    }

    // ─────────────────────────────────────────────
    // 订阅源管理
    // ─────────────────────────────────────────────

    /// <summary>添加订阅源（定期从 URL 拉取内容更新文档）</summary>
    [HttpPost("stores/{storeId}/subscribe")]
    public async Task<IActionResult> AddSubscription(string storeId, [FromBody] AddSubscriptionRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (string.IsNullOrWhiteSpace(request.SourceUrl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "源地址不能为空"));

        if (string.IsNullOrWhiteSpace(request.Title))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "标题不能为空"));

        try
        {
            await _urlValidator.EnsureSafeHttpUrlAsync(request.SourceUrl, "文档订阅源", HttpContext.RequestAborted);
        }
        catch (Exception ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }

        var interval = Math.Clamp(request.SyncIntervalMinutes ?? 60, 5, 1440); // 5分钟 ~ 24小时

        var entry = new DocumentEntry
        {
            StoreId = storeId,
            Title = request.Title.Trim(),
            Summary = request.Description?.Trim(),
            SourceType = DocumentSourceType.Subscription,
            SourceUrl = request.SourceUrl.Trim(),
            SyncIntervalMinutes = interval,
            SyncStatus = DocumentSyncStatus.Idle,
            ContentType = "text/html",
            Tags = request.Tags ?? new List<string>(),
            CreatedBy = userId,
            UpdatedBy = userId,
            UpdatedByName = userName,
        };

        await _db.DocumentEntries.InsertOneAsync(entry);

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Inc(s => s.DocumentCount, 1)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Subscription added: {EntryId} '{Url}' every {Interval}min to store {StoreId}",
            entry.Id, request.SourceUrl, interval, storeId);

        return Ok(ApiResponse<DocumentEntry>.Ok(entry));
    }

    /// <summary>添加 GitHub 目录订阅（自动同步 GitHub 仓库目录下所有 .md 文件）</summary>
    [HttpPost("stores/{storeId}/subscribe-github")]
    public async Task<IActionResult> AddGitHubSubscription(string storeId, [FromBody] AddGitHubSubscriptionRequest request)
    {
        var (userId, userName) = await GetActorInfoAsync();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (string.IsNullOrWhiteSpace(request.GithubUrl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "GitHub 地址不能为空"));

        // 解析 GitHub URL
        string owner, repo, path, branch;
        try
        {
            (owner, repo, path, branch) = GitHubDirectorySyncService.ParseGitHubUrl(request.GithubUrl.Trim());
        }
        catch (Exception ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"GitHub 地址格式无效: {ex.Message}"));
        }

        // 去重：检查是否已有相同仓库+路径+分支的订阅
        var existingFilter = Builders<DocumentEntry>.Filter.And(
            Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, storeId),
            Builders<DocumentEntry>.Filter.Eq(e => e.SourceType, DocumentSourceType.GithubDirectory));
        var existingEntries = await _db.DocumentEntries.Find(existingFilter).ToListAsync();
        var duplicate = existingEntries.FirstOrDefault(e => IsSameGitHubDirectory(e, owner, repo, path, branch));
        if (duplicate != null)
            return BadRequest(ApiResponse<object>.Fail("ALREADY_EXISTS", $"该目录已订阅 (ID: {duplicate.Id})"));

        var interval = 1440; // GitHub 目录固定为每日同步一次，首次添加后立即同步

        var title = request.Title?.Trim();
        if (string.IsNullOrEmpty(title))
            title = string.IsNullOrEmpty(path) ? $"{owner}/{repo}" : $"{owner}/{repo}/{path}";

        // 手贴 URL 这条路径不要求先连 GitHub（历史行为：公开仓匿名可读），
        // 但只要用户已经连过，就把连接盖在条目上，私有仓和 5000/h 限额同样受益。
        //
        // 盖之前先问一句连接现在还认不认：用户在 GitHub 那边撤销授权后记录仍在，
        // 盖上去会让本来匿名就能同步的公开仓变成每天必然 401 —— 把能用的路径改坏了。
        // 问不出结论（网络抖动）时仍然盖，保住私有仓那一侧（判据见 GitHubSyncCredentialPolicy）。
        var existingConnection = await _githubConnections.GetConnectionAsync(userId, CancellationToken.None);
        var usability = existingConnection == null
            ? GitHubSyncCredentialPolicy.ConnectionUsability.Revoked
            : MapUsability(await _githubConnections.ProbeConnectionAsync(userId, CancellationToken.None));
        var stampConnection = GitHubSyncCredentialPolicy.ShouldStampConnection(existingConnection != null, usability);
        if (existingConnection != null && !stampConnection)
        {
            _logger.LogInformation(
                "[document-store] GitHub subscription for {Owner}/{Repo} not stamped: stored connection is revoked; falling back to anonymous sync",
                owner, repo);
        }

        var entry = BuildGitHubDirectoryEntry(
            storeId, owner, repo, path, branch, title,
            request.IncludeGlob, request.Tags, userId, userName,
            connectionUserId: stampConnection ? userId : null,
            sourceUrl: request.GithubUrl.Trim(),
            syncIntervalMinutes: interval);

        await _db.DocumentEntries.InsertOneAsync(entry);

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Inc(s => s.DocumentCount, 1)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation(
            "[document-store] GitHub subscription added: {EntryId} {Owner}/{Repo}/{Path}@{Branch} to store {StoreId}",
            entry.Id, owner, repo, path, branch, storeId);

        return Ok(ApiResponse<DocumentEntry>.Ok(entry));
    }

    /// <summary>
    /// 批量添加 GitHub 目录订阅（登录 GitHub → 勾目录 → 一次开启同步）。
    ///
    /// 与单条 subscribe-github 的差别只有两点：一次收多个目录、且**要求已连接 GitHub**
    /// （连接的 userId 会盖在每个条目上，同步 worker 据此带 token 请求，私有仓才拉得到）。
    /// 已订阅过的目录不报错，走 skipped 返回，让"再勾一次"是幂等的。
    /// </summary>
    [HttpPost("stores/{storeId}/subscribe-github/batch")]
    public async Task<IActionResult> AddGitHubSubscriptionBatch(
        string storeId,
        [FromBody] AddGitHubBatchSubscriptionRequest request,
        CancellationToken ct)
    {
        var (userId, userName) = await GetActorInfoAsync();
        // 与单条 subscribe-github、以及手动触发同步（TriggerSync）一致，只认空间所有者。
        // 放宽到「团队可写」会造出一批建得起来、却同步不了也删不掉的订阅：
        // 那两条路径都按 OwnerId 判，团队成员建完立刻撞墙。
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync(ct);
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (request == null || string.IsNullOrWhiteSpace(request.Owner) || string.IsNullOrWhiteSpace(request.Repo))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "owner / repo 不能为空"));

        var owner = request.Owner.Trim();
        var repo = request.Repo.Trim();
        if (!PrUrlParser.IsSafeOwnerRepo(owner, repo))
            return BadRequest(ApiResponse<object>.Fail(GitHubErrorCodes.PR_URL_INVALID, "owner/repo 含非法字符"));

        var directories = request.Directories ?? new List<GitHubDirectorySelection>();
        if (directories.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "至少要勾选一个目录"));
        if (directories.Count > MaxGitHubBatchDirectories)
            return BadRequest(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_FORMAT, $"一次最多订阅 {MaxGitHubBatchDirectories} 个目录，请分批开启"));

        // 必须已连接：批量入口就是「GitHub 登录后勾目录」这条路径，
        // 没有连接就没有 token，私有仓会在首次同步时静默 404。
        var connection = await _githubConnections.GetConnectionAsync(userId, ct);
        if (connection == null)
            return StatusCode(412, ApiResponse<object>.Fail(
                GitHubErrorCodes.GITHUB_NOT_CONNECTED, "尚未连接 GitHub 账号，请先授权"));

        var branch = string.IsNullOrWhiteSpace(request.Branch) ? "main" : request.Branch.Trim();
        var interval = Math.Clamp(request.SyncIntervalMinutes ?? 1440, 60, 1440);

        var existing = await _db.DocumentEntries.Find(Builders<DocumentEntry>.Filter.And(
                Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, storeId),
                Builders<DocumentEntry>.Filter.Eq(e => e.SourceType, DocumentSourceType.GithubDirectory)))
            .ToListAsync(ct);

        var created = new List<DocumentEntry>();
        var skipped = new List<object>();
        var seen = new HashSet<string>(StringComparer.Ordinal);

        // 写入阶段用服务端自己的令牌：浏览器关掉 / 跳走会取消 ct，
        // 那会在「已经建了几条」和「回写空间计数」之间断开，留下一批条目和一个偏小的 DocumentCount，
        // 而且重试只会跳过已建的那些、计数再也补不回来（server-authority：客户端断开不取消服务端任务）。
        var writeCt = CancellationToken.None;

        // 计数回写放 finally：中途某条插入失败时，前面已经落库的那些条目必须被算进去。
        // 漏算就再也补不回来——重试会把它们判成「已订阅」跳过，只有新插入的才计数。
        try
        {
            foreach (var selection in directories)
            {
                var path = (selection?.Path ?? string.Empty).Trim().Trim('/');

                // 同一次请求里勾重了：只建一次
                if (!seen.Add(path))
                {
                    skipped.Add(new { path, reason = "duplicate_in_request" });
                    continue;
                }

                var duplicate = existing.FirstOrDefault(e => IsSameGitHubDirectory(e, owner, repo, path, branch));
                if (duplicate != null)
                {
                    skipped.Add(new { path, reason = "already_subscribed", entryId = duplicate.Id });
                    continue;
                }

                var title = string.IsNullOrWhiteSpace(selection?.Title)
                    ? (path.Length == 0 ? $"{owner}/{repo}" : $"{owner}/{repo}/{path}")
                    : selection!.Title!.Trim();

                var entry = BuildGitHubDirectoryEntry(
                    storeId, owner, repo, path, branch, title,
                    request.IncludeGlob, request.Tags, userId, userName,
                    connectionUserId: userId,
                    sourceUrl: BuildGitHubDirectoryUrl(owner, repo, branch, path),
                    syncIntervalMinutes: interval);

                await _db.DocumentEntries.InsertOneAsync(entry, cancellationToken: writeCt);
                created.Add(entry);
            }
        }
        finally
        {
            if (created.Count > 0)
            {
                await _db.DocumentStores.UpdateOneAsync(
                    s => s.Id == storeId,
                    Builders<DocumentStore>.Update
                        .Inc(s => s.DocumentCount, created.Count)
                        .Set(s => s.UpdatedAt, DateTime.UtcNow),
                    cancellationToken: writeCt);
            }
        }

        _logger.LogInformation(
            "[document-store] GitHub batch subscription: store={StoreId} {Owner}/{Repo}@{Branch} created={Created} skipped={Skipped} login={Login}",
            storeId, owner, repo, branch, created.Count, skipped.Count, connection.GitHubLogin);

        return Ok(ApiResponse<object>.Ok(new
        {
            created = created.Select(e => new
            {
                e.Id,
                e.Title,
                path = e.Metadata.GetValueOrDefault("github_path"),
                e.SyncStatus,
            }),
            createdCount = created.Count,
            skipped,
            connectedLogin = connection.GitHubLogin,
            owner,
            repo,
            branch,
        }));
    }

    /// <summary>一次批量订阅最多允许勾多少个目录（防止一次把整仓上千目录全塞进来）。</summary>
    private const int MaxGitHubBatchDirectories = 50;

    /// <summary>
    /// GitHub 目录订阅父条目的唯一构造口径 —— 单条和批量共用，
    /// 避免两处各写一份 metadata 后漂移（predicate-and-wiring-discipline 形状 3）。
    /// </summary>
    private static DocumentEntry BuildGitHubDirectoryEntry(
        string storeId,
        string owner,
        string repo,
        string path,
        string branch,
        string title,
        string? includeGlob,
        List<string>? tags,
        string userId,
        string userName,
        string? connectionUserId,
        string sourceUrl,
        int syncIntervalMinutes)
    {
        var entry = new DocumentEntry
        {
            StoreId = storeId,
            Title = title,
            Summary = $"GitHub 目录同步: {owner}/{repo}/{path}@{branch}",
            SourceType = DocumentSourceType.GithubDirectory,
            SourceUrl = sourceUrl,
            SyncIntervalMinutes = syncIntervalMinutes,
            SyncStatus = DocumentSyncStatus.Syncing, // 立即触发首次同步
            ContentType = "application/x-github-directory",
            CreatedBy = userId,
            UpdatedBy = userId,
            UpdatedByName = userName,
            Metadata = new Dictionary<string, string>
            {
                ["github_owner"] = owner,
                ["github_repo"] = repo,
                ["github_path"] = path,
                ["github_branch"] = branch,
            },
            Tags = tags ?? new List<string>(),
        };

        if (!string.IsNullOrWhiteSpace(includeGlob))
        {
            entry.Metadata["github_include_glob"] = includeGlob.Trim();
        }

        // 同步 worker 据此解出该用户的 token：私有仓能拉、限额从匿名 60/h 提到 5000/h。
        if (!string.IsNullOrWhiteSpace(connectionUserId))
        {
            entry.Metadata["github_connection_user_id"] = connectionUserId!;
        }

        return entry;
    }

    /// <summary>拼出目录在 GitHub 上的可点击地址（也当条目的 SourceUrl）。</summary>
    /// <summary>连接服务的三态翻成判据层的三态（两边各自独立演化，不共用枚举类型）。</summary>
    private static GitHubSyncCredentialPolicy.ConnectionUsability MapUsability(
        GitHubUserConnectionService.GitHubConnectionUsability probed)
        => probed switch
        {
            GitHubUserConnectionService.GitHubConnectionUsability.Usable
                => GitHubSyncCredentialPolicy.ConnectionUsability.Usable,
            GitHubUserConnectionService.GitHubConnectionUsability.Revoked
                => GitHubSyncCredentialPolicy.ConnectionUsability.Revoked,
            _ => GitHubSyncCredentialPolicy.ConnectionUsability.Unknown,
        };

    /// <summary>
    /// 这个条目订阅的是不是同一个 GitHub 目录（唯一判定，手贴与批量两条路共用）。
    ///
    /// owner / repo **大小写不敏感**：GitHub 的用户名与仓库名不区分大小写，而手贴地址保留用户
    /// 敲进去的大小写、仓库接口返回的是规范大小写——两条路各建一份，就会出现两个指向同一目录的
    /// 订阅，接着把同一批文档导入两遍。
    /// path / branch 保持区分大小写：Git 的路径与分支名本来就区分。
    /// </summary>
    private static bool IsSameGitHubDirectory(
        DocumentEntry entry, string owner, string repo, string path, string branch)
        => string.Equals(entry.Metadata.GetValueOrDefault("github_owner"), owner, StringComparison.OrdinalIgnoreCase)
        && string.Equals(entry.Metadata.GetValueOrDefault("github_repo"), repo, StringComparison.OrdinalIgnoreCase)
        && entry.Metadata.GetValueOrDefault("github_path") == path
        && entry.Metadata.GetValueOrDefault("github_branch") == branch;

    /// <summary>
    /// 父条目对外展示的 GitHub 地址。逐段转义：目录名里合法的 # 会把后半段变成 URL 片段、
    /// ? 会开始查询串，而订阅抽屉直接拿这个值当链接——不转义就是点进去落到别的目录。
    /// </summary>
    private static string BuildGitHubDirectoryUrl(string owner, string repo, string branch, string path)
    {
        var baseUrl = $"https://github.com/{Uri.EscapeDataString(owner)}/{Uri.EscapeDataString(repo)}"
                    + $"/tree/{Uri.EscapeDataString(branch)}";
        if (path.Length == 0) return baseUrl;
        var safePath = Uri.EscapeDataString(path).Replace("%2F", "/", StringComparison.Ordinal);
        return $"{baseUrl}/{safePath}";
    }

    /// <summary>置顶/取消置顶文档条目（支持多个置顶）</summary>
    [HttpPut("stores/{storeId}/pinned-entries")]
    public async Task<IActionResult> TogglePinnedEntry(string storeId, [FromBody] TogglePinRequest request)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;
        if (store is null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        if (string.IsNullOrEmpty(request.EntryId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "条目 ID 不能为空"));

        var entry = await _db.DocumentEntries.Find(
            e => e.Id == request.EntryId && e.StoreId == storeId).FirstOrDefaultAsync();
        if (entry == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在或不属于此空间"));

        var pinnedIds = store.PinnedEntryIds ?? new List<string>();
        if (request.Pin)
        {
            if (!pinnedIds.Contains(request.EntryId))
                pinnedIds.Add(request.EntryId);
        }
        else
        {
            pinnedIds.Remove(request.EntryId);
        }

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Set(s => s.PinnedEntryIds, pinnedIds)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        _logger.LogInformation("[document-store] Entry {Action}: store={StoreId} entry={EntryId} by {UserId}",
            request.Pin ? "pinned" : "unpinned", storeId, request.EntryId, userId);

        return Ok(ApiResponse<object>.Ok(new { pinnedEntryIds = pinnedIds }));
    }

    /// <summary>获取文档空间列表（含最近文档预览，用于卡片展示）。scope=team + teamId 时返回团队共享空间</summary>
    [HttpGet("stores/with-preview")]
    public async Task<IActionResult> ListStoresWithPreview(
        [FromQuery] int page = 1, [FromQuery] int pageSize = 20,
        [FromQuery] string? scope = null, [FromQuery] string? teamId = null)
    {
        var userId = GetUserId();
        // 上限提到 500：前端工具栏(搜索/标签/排序)在客户端做，需要拿全量。
        // 真正用户突破 500 时再切到服务端 search/sort。
        pageSize = Math.Clamp(pageSize, 1, 500);
        page = Math.Max(1, page);

        var isTeamScope = string.Equals(scope, "team", StringComparison.OrdinalIgnoreCase);
        FilterDefinition<DocumentStore> filter;
        if (isTeamScope)
        {
            var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
            if (!string.IsNullOrWhiteSpace(teamId))
            {
                if (!myTeamIds.Contains(teamId!))
                    return Ok(ApiResponse<object>.Ok(new { items = new List<object>(), total = 0, page, pageSize }));
                filter = Builders<DocumentStore>.Filter.AnyEq(s => s.SharedTeamIds, teamId);
            }
            else
            {
                // 团队空间聚合视图：不传 teamId = 我加入的所有团队的共享空间
                if (myTeamIds.Count == 0)
                    return Ok(ApiResponse<object>.Ok(new { items = new List<object>(), total = 0, page, pageSize }));
                filter = Builders<DocumentStore>.Filter.AnyIn(s => s.SharedTeamIds, myTeamIds);
            }
        }
        else
        {
            // 我的知识库：排除项目库 / 产品库 / 识途库（专用 Agent 内嵌 tab 访问）
            filter = Builders<DocumentStore>.Filter.And(
                Builders<DocumentStore>.Filter.Eq(s => s.OwnerId, userId),
                Builders<DocumentStore>.Filter.Eq(s => s.PmProjectId, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ProductKnowledgeRef, (string?)null),
                Builders<DocumentStore>.Filter.Eq(s => s.ShituCategoryRef, (string?)null));
        }
        var total = await _db.DocumentStores.CountDocumentsAsync(filter);
        var stores = await _db.DocumentStores.Find(filter)
            .SortByDescending(s => s.UpdatedAt)
            .Skip((page - 1) * pageSize)
            .Limit(pageSize)
            .ToListAsync();

        // 批量获取每个空间的最近 3 个文档（用于卡片预览）
        var storeIds = stores.Select(s => s.Id).ToList();
        var entriesByStore = await LoadRecentEntriesByStoreAsync(storeIds);

        // 标黄用：哪些库存在「整库级」有效分享（未撤销 + 未过期 + EntryId 为空）
        // 过期/为空判定放内存做，避免可空 DateTime 进 Mongo 表达式树的边界问题
        var now = DateTime.UtcNow;
        var activeStoreLinks = await _db.DocumentStoreShareLinks
            .Find(l => storeIds.Contains(l.StoreId) && !l.IsRevoked)
            .ToListAsync();
        var sharedStoreIds = activeStoreLinks
            .Where(l => string.IsNullOrEmpty(l.EntryId) && (l.ExpiresAt == null || l.ExpiresAt > now))
            .Select(l => l.StoreId)
            .ToHashSet();

        // 团队作用域：批量取创建者头像/昵称，供卡片顶部成员归属展示
        Dictionary<string, User> ownerMap = new();
        if (isTeamScope)
        {
            var ownerIds = stores.Select(s => s.OwnerId).Where(o => !string.IsNullOrWhiteSpace(o)).Distinct().ToList();
            if (ownerIds.Count > 0)
            {
                var owners = await _db.Users.Find(u => ownerIds.Contains(u.UserId)).ToListAsync();
                ownerMap = owners.ToDictionary(u => u.UserId, u => u);
            }
        }

        var items = stores.Select(s =>
        {
            ownerMap.TryGetValue(s.OwnerId, out var owner);
            return new
            {
                s.Id,
                s.Name,
                s.Description,
                s.OwnerId,
                ownerName = owner != null
                    ? (!string.IsNullOrWhiteSpace(owner.DisplayName) ? owner.DisplayName : owner.Username)
                    : null,
                ownerAvatarFileName = owner?.AvatarFileName,
                s.AppKey,
                s.Tags,
                s.IsPublic,
                s.SharedTeamIds,
                s.PrimaryEntryId,
                s.PinnedEntryIds,
                s.DocumentCount,
                s.LikeCount,
                s.ViewCount,
                s.FavoriteCount,
                s.PeerSyncStatus,
                s.PeerSyncDirection,
                s.PeerSyncNodeId,
                s.PeerSyncNodeName,
                s.PeerSyncNodeBaseUrl,
                s.PeerSyncLastAt,
                s.PeerSyncLastResult,
                s.PeerSyncAutoEnabled,
                s.PeerSyncIntervalMinutes,
                s.PeerSyncAutoMode,
                s.CreatedAt,
                s.UpdatedAt,
                hasActiveShare = sharedStoreIds.Contains(s.Id),
                recentEntries = entriesByStore.GetValueOrDefault(s.Id, new()),
            };
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize }));
    }

    /// <summary>设置知识库分享到的团队（仅 owner 可调）</summary>
    [HttpPatch("stores/{storeId}/teams")]
    public async Task<IActionResult> SetStoreTeams(string storeId, [FromBody] SetStoreTeamsRequest request)
    {
        var userId = GetUserId();
        // 分享出去是所有权动作，仅 owner 可设
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在或无权限"));

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        var sanitized = (request.TeamIds ?? new List<string>()).Where(t => myTeamIds.Contains(t)).Distinct().ToList();
        var added = sanitized.Except(store.SharedTeamIds ?? new List<string>()).ToList();

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update
                .Set(s => s.SharedTeamIds, sanitized)
                .Set(s => s.UpdatedAt, DateTime.UtcNow));

        if (added.Count > 0)
            await _teamActivity.LogForTeamsAsync(added, TeamAppKey.DocumentStore, userId,
                TeamActivityAction.StoreShared, "store", store.Id, store.Name);

        store.SharedTeamIds = sanitized;
        return Ok(ApiResponse<DocumentStore>.Ok(store));
    }

    /// <summary>手动触发同步</summary>
    [HttpPost("entries/{entryId}/sync")]
    public async Task<IActionResult> TriggerSync(string entryId)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        if (string.IsNullOrEmpty(entry.SourceUrl) && entry.SourceType != DocumentSourceType.GithubDirectory)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "该文档不是订阅源"));

        // GitHub 目录同步产出的子文件由父目录条目统一拉（见 DocumentSyncSchedule.IsGithubChildEntry）。
        // 这里不拦的话，标了「同步中」却永远没人认领，用户看到的是一个卡死的转圈。
        //
        // 用专属错误码而不是通用的 INVALID_FORMAT：前端对通用校验码只放行少数几种句式，
        // 这句「该去点哪里」的引导会被兜底文案吃掉，用户只看到「操作未完成，请检查输入后重试」。
        if (DocumentSyncSchedule.IsGithubChildEntry(entry))
            return BadRequest(ApiResponse<object>.Fail(
                GithubChildEntrySyncErrorCode,
                "该文档由所属的 GitHub 目录订阅统一同步，请对该目录条目触发同步"));

        // 暂停状态下不允许手动触发
        if (entry.IsPaused)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "订阅已暂停，请先恢复"));

        // 标记为同步中（BackgroundService 会拾取）
        await _db.DocumentEntries.UpdateOneAsync(
            e => e.Id == entryId,
            Builders<DocumentEntry>.Update
                .Set(e => e.SyncStatus, DocumentSyncStatus.Syncing)
                .Set(e => e.UpdatedAt, DateTime.UtcNow));

        return Ok(ApiResponse<object>.Ok(new { triggered = true }));
    }

    /// <summary>获取订阅条目的最近同步日志（只包含 change/error 事件，无变化的同步不在此列表中）</summary>
    [HttpGet("entries/{entryId}/sync-logs")]
    public async Task<IActionResult> ListSyncLogs(string entryId, [FromQuery] int limit = 20)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        limit = Math.Clamp(limit, 1, 100);

        var logs = await _db.DocumentSyncLogs
            .Find(l => l.EntryId == entryId)
            .SortByDescending(l => l.SyncedAt)
            .Limit(limit)
            .ToListAsync();

        var nextSyncAt = DocumentSyncSchedule.GetNextSyncAt(entry);

        return Ok(ApiResponse<object>.Ok(new
        {
            entry = new
            {
                id = entry.Id,
                title = entry.Title,
                sourceType = entry.SourceType,
                sourceUrl = entry.SourceUrl,
                syncIntervalMinutes = entry.SyncIntervalMinutes,
                syncStatus = entry.SyncStatus,
                syncError = entry.SyncError,
                lastSyncAt = entry.LastSyncAt,
                lastChangedAt = entry.LastChangedAt,
                isPaused = entry.IsPaused,
                contentHash = entry.ContentHash,
                metadata = entry.Metadata,
                nextSyncAt,
            },
            logs = logs.Select(l => new
            {
                id = l.Id,
                syncedAt = l.SyncedAt,
                kind = l.Kind,
                changeSummary = l.ChangeSummary,
                fileChanges = l.FileChanges,
                previousLength = l.PreviousLength,
                currentLength = l.CurrentLength,
                errorMessage = l.ErrorMessage,
                durationMs = l.DurationMs,
            }).ToList(),
        }));
    }

    /// <summary>更新订阅条目的可变状态（暂停/恢复 + 调整同步间隔）</summary>
    [HttpPatch("entries/{entryId}/subscription")]
    public async Task<IActionResult> UpdateSubscription(string entryId, [FromBody] UpdateSubscriptionRequest request)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        if (string.IsNullOrEmpty(entry.SourceUrl) && entry.SourceType != DocumentSourceType.GithubDirectory)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "该文档不是订阅源"));

        var update = Builders<DocumentEntry>.Update.Set(e => e.UpdatedAt, DateTime.UtcNow);
        var changed = false;

        if (request.IsPaused.HasValue)
        {
            update = update.Set(e => e.IsPaused, request.IsPaused.Value);
            changed = true;
        }

        if (request.SyncIntervalMinutes.HasValue)
        {
            var clamped = entry.SourceType == DocumentSourceType.GithubDirectory
                ? 1440
                : Math.Clamp(request.SyncIntervalMinutes.Value, 5, 1440);
            update = update.Set(e => e.SyncIntervalMinutes, clamped);
            changed = true;
        }

        if (!changed)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "未提供任何可更新字段"));

        await _db.DocumentEntries.UpdateOneAsync(e => e.Id == entryId, update);

        var refreshed = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        return Ok(ApiResponse<DocumentEntry>.Ok(refreshed!));
    }

    // ─────────────────────────────────────────────
    // 知识库 Agent：字幕生成 + 文档再加工
    // ─────────────────────────────────────────────

    /// <summary>列出文档再加工的可用模板</summary>
    [HttpGet("reprocess-templates")]
    public IActionResult ListReprocessTemplates()
    {
        var items = ReprocessTemplateRegistry.Templates.Select(t => new
        {
            key = t.Key,
            label = t.Label,
            description = t.Description,
        }).ToList();
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    // ─────────────────────────────────────────────
    // 知识库 Agent：划词局部改写（选区级 AI 编辑）
    // ─────────────────────────────────────────────

    /// <summary>列出划词改写的内置动作（后端 SSOT，前端只渲染）</summary>
    [HttpGet("selection-rewrite/actions")]
    public IActionResult ListSelectionRewriteActions()
    {
        var items = SelectionRewriteActionRegistry.Actions.Select(a => new
        {
            key = a.Key,
            label = a.Label,
            description = a.Description,
        }).ToList();
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 划词局部改写（SSE 直流）。对用户划选的片段按动作/自定义指令做 AI 改写，
    /// 服务端从原文中定位选区并截取上下文窗口一起喂给 LLM，输出可直接替换选区的 Markdown 片段。
    /// 改写结果不在服务端落库——前端预览 diff、用户确认后走既有 PUT entries/{id}/content 写回
    /// （写回会自动触发行内评论重锚定 + 双链账本重算）。
    /// </summary>
    [HttpPost("entries/{entryId}/selection-rewrite")]
    [Produces("text/event-stream")]
    public async Task SelectionRewrite(string entryId, [FromBody] SelectionRewriteRequest request)
    {
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.Connection = "keep-alive";

        async Task EmitAsync(string eventName, object payload)
        {
            try
            {
                await WriteSseEventAsync(null, eventName,
                    System.Text.Json.JsonSerializer.Serialize(payload, AgentRunJsonOptions), CancellationToken.None);
            }
            catch (OperationCanceledException) { /* 客户端断开，跳过写入 */ }
            catch (ObjectDisposedException) { /* 连接已关闭 */ }
        }

        var selectedText = (request.SelectedText ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(selectedText))
        {
            await EmitAsync("error", new { code = ErrorCodes.INVALID_FORMAT, message = "selectedText 不能为空" });
            return;
        }
        if (selectedText.Length > 12000)
        {
            await EmitAsync("error", new { code = ErrorCodes.INVALID_FORMAT, message = "选区过长（上限 12000 字符），请缩小选区" });
            return;
        }

        // 指令解析：内置动作 or custom 自定义指令（后端 SSOT，拒绝未知 key）
        string instruction;
        var actionKey = (request.ActionKey ?? string.Empty).Trim();
        if (actionKey == "custom")
        {
            instruction = (request.Instruction ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(instruction))
            {
                await EmitAsync("error", new { code = ErrorCodes.INVALID_FORMAT, message = "自定义改写需要填写指令" });
                return;
            }
            if (instruction.Length > 2000) instruction = instruction[..2000];
        }
        else
        {
            var action = SelectionRewriteActionRegistry.FindByKey(actionKey);
            if (action == null)
            {
                await EmitAsync("error", new { code = ErrorCodes.INVALID_FORMAT, message = $"未知改写动作: {actionKey}" });
                return;
            }
            instruction = action.Instruction;
        }

        // 改写会被写回正文 → 按可写权限校验（同 UpdateEntryContent 口径）
        var userId = GetUserId();
        var (entry, _, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null || entry == null)
        {
            await EmitAsync("error", new { code = ErrorCodes.NOT_FOUND, message = "文档条目不存在或无编辑权限" });
            return;
        }
        if (entry.IsFolder)
        {
            await EmitAsync("error", new { code = ErrorCodes.INVALID_FORMAT, message = "文件夹不支持划词改写" });
            return;
        }

        // 服务端读取原文，定位选区并截取上下文窗口（不信任客户端截的 50 字短上下文）
        var (docTitle, content) = await LoadEntryMarkdownAsync(entry);
        var contextBefore = request.ContextBefore ?? string.Empty;
        var contextAfter = request.ContextAfter ?? string.Empty;
        if (!string.IsNullOrEmpty(content))
        {
            var (start, end) = LocateSelectionInContent(
                content, selectedText, contextBefore, request.StartOffset,
                request.OccurrenceIndex, request.OccurrenceTotal);
            if (start >= 0)
            {
                const int window = 1200;
                contextBefore = content[Math.Max(0, start - window)..start];
                contextAfter = content[end..Math.Min(content.Length, end + window)];
            }
        }

        var systemPrompt =
            "你是知识库 Markdown 文档的局部改写引擎。用户在文档中划选了一个片段，你只负责改写这个片段。\n" +
            "硬性要求：\n" +
            "1. 只输出改写后的片段本身——不要任何解释、前后缀，不要用代码围栏包裹，不要重复选区前后文\n" +
            "2. 输出必须是能直接替换原片段的合法 Markdown，与上下文的格式（标题层级、列表符号、表格结构）、术语、语气保持一致\n" +
            "3. 除非指令明确要求，不得改变事实、数字、链接与代码\n" +
            "4. 选区若以完整段落/列表项/标题开头结尾，输出保持同样的块级结构";

        var userPrompt =
            $"文档标题：{docTitle}\n\n" +
            (string.IsNullOrWhiteSpace(contextBefore) ? "" : $"【选区前文（仅供参考，不要输出）】\n{contextBefore}\n\n") +
            $"【选中片段（待改写）】\n{selectedText}\n\n" +
            (string.IsNullOrWhiteSpace(contextAfter) ? "" : $"【选区后文（仅供参考，不要输出）】\n{contextAfter}\n\n") +
            $"【改写指令】\n{instruction}";

        var gatewayRequest = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Selection.Rewrite,
            ModelType = ModelTypes.Chat,
            Stream = true,
            IncludeThinking = true,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "system", ["content"] = systemPrompt },
                    new JsonObject { ["role"] = "user", ["content"] = userPrompt },
                },
                ["temperature"] = 0.4,
                ["max_tokens"] = 6000,
            },
            Context = new GatewayRequestContext
            {
                UserId = userId,
                QuestionText = $"[selection-rewrite:{(actionKey == "custom" ? "custom" : actionKey)}] {selectedText[..Math.Min(120, selectedText.Length)]}",
            },
        };

        _logger.LogInformation(
            "[doc-store-selection] rewrite start: entry={EntryId} action={Action} selLen={Len}",
            entryId, actionKey, selectedText.Length);

        try
        {
            GatewayTokenUsage? tokenUsage = null;
            // 服务器权威：LLM 调用用 CancellationToken.None，客户端断开不中断生成（server-authority.md）
            await foreach (var chunk in _gateway.StreamAsync(gatewayRequest, CancellationToken.None))
            {
                if (chunk.Type == GatewayChunkType.Start)
                {
                    // ai-model-visibility：start 事件携带实际调度到的模型，前端顶部展示
                    await EmitAsync("start", new
                    {
                        model = chunk.Resolution?.ActualModel,
                        platform = chunk.Resolution?.ActualPlatformName,
                    });
                }
                else if (chunk.Type == GatewayChunkType.Thinking && !string.IsNullOrEmpty(chunk.Content))
                {
                    await EmitAsync("thinking", new { content = chunk.Content });
                }
                else if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
                {
                    await EmitAsync("text", new { content = chunk.Content });
                }
                else if (chunk.Type == GatewayChunkType.Done)
                {
                    tokenUsage = chunk.TokenUsage;
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    await EmitAsync("error", new { message = chunk.Error ?? "LLM 调用失败" });
                    return;
                }
            }

            await EmitAsync("done", new
            {
                promptTokens = tokenUsage?.InputTokens,
                completionTokens = tokenUsage?.OutputTokens,
                totalTokens = tokenUsage?.TotalTokens,
            });
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[doc-store-selection] rewrite failed: entry={EntryId}", entryId);
            await EmitAsync("error", new { message = "服务处理异常，请稍后重试" });
        }
    }

    /// <summary>读取条目的 Markdown 正文（同 GetEntryContent 口径：ParsedPrd 优先，Attachment.ExtractedText 兜底）</summary>
    private async Task<(string title, string? content)> LoadEntryMarkdownAsync(DocumentEntry entry)
    {
        string? content = null;
        string? title = null;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var doc = await _documentService.GetByIdAsync(entry.DocumentId);
            if (doc != null)
            {
                content = doc.RawContent;
                title = doc.Title;
            }
        }
        if (string.IsNullOrEmpty(content) && !string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments.Find(a => a.AttachmentId == entry.AttachmentId).FirstOrDefaultAsync();
            if (att != null)
            {
                content = att.ExtractedText;
                title ??= att.FileName;
            }
        }
        return (title ?? entry.Title, content);
    }

    /// <summary>
    /// 在原文中定位选区（仅用于截上下文窗口，不落库，定位失败可容忍）。
    /// 唯一出现 → 直接命中；多处出现 → 优先用前端从真实 DOM Range 数出的出现序号
    /// （offset/contextBefore 都源自 useContentSelection 的"首处 indexOf"，多处场景会指错位置，
    /// Bugbot High 2026-06-12），序号不可用时退回 offset 验证 → contextBefore 消歧 → 首处。
    /// </summary>
    internal static (int start, int end) LocateSelectionInContent(
        string content, string selectedText, string contextBefore, int startOffsetHint,
        int occurrenceIndex = -1, int occurrenceTotal = -1)
    {
        if (string.IsNullOrEmpty(content) || string.IsNullOrEmpty(selectedText)) return (-1, -1);

        // 非重叠收集全部出现位置（封顶 100，防超长重复文本拖慢）
        var occurrences = new List<int>();
        var idx = content.IndexOf(selectedText, StringComparison.Ordinal);
        while (idx >= 0 && occurrences.Count < 100)
        {
            occurrences.Add(idx);
            idx = content.IndexOf(selectedText, idx + selectedText.Length, StringComparison.Ordinal);
        }
        if (occurrences.Count == 0) return (-1, -1);
        if (occurrences.Count == 1) return (occurrences[0], occurrences[0] + selectedText.Length);

        // 多处出现：DOM 序号优先（要求 DOM 总数与正文总数一致，防 DOM 里混入同文副本）
        if (occurrenceIndex >= 0 && occurrenceIndex < occurrences.Count
            && (occurrenceTotal < 0 || occurrenceTotal == occurrences.Count))
        {
            var s = occurrences[occurrenceIndex];
            return (s, s + selectedText.Length);
        }

        if (startOffsetHint >= 0
            && startOffsetHint + selectedText.Length <= content.Length
            && string.CompareOrdinal(content, startOffsetHint, selectedText, 0, selectedText.Length) == 0)
        {
            return (startOffsetHint, startOffsetHint + selectedText.Length);
        }

        // contextBefore 尾部片段消歧（最后兜底，仅影响上下文窗口质量）
        var ctx = (contextBefore ?? string.Empty).TrimEnd();
        if (ctx.Length > 0)
        {
            var probe = ctx.Length > 30 ? ctx[^30..] : ctx;
            var anchor = content.IndexOf(probe + selectedText, StringComparison.Ordinal);
            if (anchor >= 0)
            {
                var start = anchor + probe.Length;
                return (start, start + selectedText.Length);
            }
        }
        return (occurrences[0], occurrences[0] + selectedText.Length);
    }

    /// <summary>
    /// 列出当前用户可调用的「再加工·智能体」：系统内置 + 自己创建的个人智能体。
    /// 不包含其他用户的 personal 智能体。
    /// </summary>
    [HttpGet("reprocess-agents")]
    public async Task<IActionResult> ListReprocessAgents()
    {
        var userId = GetUserId();
        var filter = Builders<ReprocessAgent>.Filter.Or(
            Builders<ReprocessAgent>.Filter.Eq(a => a.Visibility, ReprocessAgentVisibility.System),
            Builders<ReprocessAgent>.Filter.And(
                Builders<ReprocessAgent>.Filter.Eq(a => a.Visibility, ReprocessAgentVisibility.Personal),
                Builders<ReprocessAgent>.Filter.Eq(a => a.OwnerUserId, userId)));

        var list = await _db.ReprocessAgents.Find(filter)
            .Sort(Builders<ReprocessAgent>.Sort
                .Ascending(a => a.Visibility) // system 在前（"personal" 字典序在 "system" 前，反转: 见下）
                .Ascending(a => a.SortOrder)
                .Ascending(a => a.CreatedAt))
            .ToListAsync();

        // 手动稳定排序：system 在前，再按 SortOrder / CreatedAt
        var items = list
            .OrderBy(a => a.Visibility == ReprocessAgentVisibility.System ? 0 : 1)
            .ThenBy(a => a.SortOrder)
            .ThenBy(a => a.CreatedAt)
            .Select(a => new
            {
                id = a.Id,
                key = a.Key,
                label = a.Label,
                description = a.Description,
                systemPrompt = a.SystemPrompt,
                visibility = a.Visibility,
                isOwn = a.OwnerUserId == userId,
                createdAt = a.CreatedAt,
            }).ToList();

        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>创建一个个人再加工智能体（Visibility=personal）</summary>
    [HttpPost("reprocess-agents")]
    public async Task<IActionResult> CreateReprocessAgent([FromBody] CreateReprocessAgentRequest request)
    {
        var label = (request.Label ?? "").Trim();
        var systemPrompt = (request.SystemPrompt ?? "").Trim();
        var description = (request.Description ?? "").Trim();
        if (string.IsNullOrEmpty(label))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "label 不能为空"));
        if (string.IsNullOrEmpty(systemPrompt))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "systemPrompt 不能为空"));
        if (label.Length > 30)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "label 不超过 30 字"));
        if (description.Length > 200)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "description 不超过 200 字"));
        if (systemPrompt.Length > 8000)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "systemPrompt 不超过 8000 字"));

        var userId = GetUserId();
        // 个人智能体 Key 自动加用户前缀避免与 system 冲突
        var rawSlug = SlugifyLabel(label);
        var key = $"u-{userId[..Math.Min(6, userId.Length)]}-{rawSlug}-{Guid.NewGuid().ToString("N")[..6]}";

        var agent = new ReprocessAgent
        {
            Key = key,
            Label = label,
            Description = description,
            SystemPrompt = systemPrompt,
            Visibility = ReprocessAgentVisibility.Personal,
            OwnerUserId = userId,
            SortOrder = 100,
            CreatedAt = DateTime.UtcNow,
        };
        await _db.ReprocessAgents.InsertOneAsync(agent);

        return Ok(ApiResponse<object>.Ok(new
        {
            id = agent.Id,
            key = agent.Key,
            label = agent.Label,
            description = agent.Description,
            systemPrompt = agent.SystemPrompt,
            visibility = agent.Visibility,
            isOwn = true,
            createdAt = agent.CreatedAt,
        }));
    }

    /// <summary>删除一个自己的个人再加工智能体（system 不允许删）</summary>
    [HttpDelete("reprocess-agents/{id}")]
    public async Task<IActionResult> DeleteReprocessAgent(string id)
    {
        var userId = GetUserId();
        var agent = await _db.ReprocessAgents.Find(a => a.Id == id).FirstOrDefaultAsync();
        if (agent == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "智能体不存在"));
        if (agent.Visibility != ReprocessAgentVisibility.Personal || agent.OwnerUserId != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只能删除自己创建的智能体"));

        await _db.ReprocessAgents.DeleteOneAsync(a => a.Id == id);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    private static string SlugifyLabel(string label)
    {
        var sb = new System.Text.StringBuilder();
        foreach (var ch in label.ToLowerInvariant())
        {
            if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) sb.Append(ch);
            else if (sb.Length > 0 && sb[^1] != '-') sb.Append('-');
        }
        var s = sb.ToString().Trim('-');
        if (string.IsNullOrEmpty(s)) s = "agent";
        if (s.Length > 20) s = s[..20];
        return s;
    }

    /// <summary>发起字幕生成任务（音视频 → ASR，图片 → Vision）</summary>
    [HttpPost("entries/{entryId}/generate-subtitle")]
    public async Task<IActionResult> GenerateSubtitle(string entryId)
    {
        // team writable：与 UploadFile 的 CanWriteStoreAsync 对称——能上传音视频的协作者
        // 也能发起字幕/转录（产物是新 entry，本质是写操作），否则非 Owner 上传完即 404（Codex P2）
        var (entry, store, err) = await LoadWritableEntryAsync(entryId, GetUserId());
        if (err != null) return err;
        if (entry!.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持生成字幕"));

        var ct = (entry.ContentType ?? "").ToLowerInvariant();
        if (!ct.StartsWith("audio/") && !ct.StartsWith("video/") && !ct.StartsWith("image/"))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持音频 / 视频 / 图片生成字幕"));

        return await QueueMediaAgentRunAsync(entry, store!, DocumentStoreAgentRunKind.Subtitle);
    }

    /// <summary>
    /// 发起录音转录任务。默认只执行 ASR 并保存原文；只有显式指定 styleKey 时才继续整理。
    /// 录音、原文和可选整理结果原地保存在同一文档。
    /// </summary>
    [HttpPost("entries/{entryId}/transcribe")]
    public async Task<IActionResult> TranscribeEntry(string entryId, [FromBody] TranscribeStyleRequest? request = null)
    {
        // team writable：能上传录音的协作者必须能转录，否则 FAB「录音转笔记」流程
        // 在共享库里上传成功后立刻 404（Codex P2）
        var (entry, store, err) = await LoadWritableEntryAsync(entryId, GetUserId());
        if (err != null) return err;
        if (entry!.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持转录"));

        var ct = (entry.ContentType ?? "").ToLowerInvariant();
        if (!ct.StartsWith("audio/") && !ct.StartsWith("video/"))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "仅支持音频 / 视频文件转录"));

        var styleErr = ValidateTranscribeStyle(request);
        if (styleErr != null) return styleErr;

        return await QueueMediaAgentRunAsync(entry, store!, DocumentStoreAgentRunKind.Transcribe, request);
    }

    /// <summary>录音转笔记可用的「整理方式」列表（SSOT：TranscribeStyleRegistry，前端禁止硬编码）。</summary>
    [HttpGet("transcribe-styles")]
    public IActionResult ListTranscribeStyles()
    {
        var items = TranscribeStyleRegistry.All
            .Select(s => new
            {
                key = s.Key,
                label = s.Label,
                description = s.Description,
                contextInput = s.ContextInput,
            })
            .ToList();
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 保存用户修订后的转录原文。只替换同页「转录全文」小节并保留录音附件、摘要与版本历史。
    /// </summary>
    [HttpPut("agent-runs/{runId}/transcript")]
    public async Task<IActionResult> UpdateTranscribeTranscript(
        string runId,
        [FromBody] UpdateTranscribeTranscriptRequest request,
        [FromServices] ContentReprocessApplyService applyService)
    {
        var transcript = request.TranscriptText?.Trim();
        if (string.IsNullOrWhiteSpace(transcript))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "转录原文不能为空"));
        if (transcript.Length > 100_000)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "转录原文不能超过 100000 字"));

        var run = await _db.DocumentStoreAgentRuns
            .Find(r => r.Id == runId && r.Kind == DocumentStoreAgentRunKind.Transcribe)
            .FirstOrDefaultAsync();
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "转录任务不存在"));
        if (run.Status != DocumentStoreRunStatus.Done || string.IsNullOrWhiteSpace(run.OutputEntryId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "转录尚未完成，无法编辑原文"));

        var userId = GetUserId();
        var (entry, _, err) = await LoadWritableEntryAsync(run.OutputEntryId, userId);
        if (err != null) return err;

        var current = await applyService.LoadContentAsync(entry!);
        var updated = TranscribeNoteText.ReplaceTranscriptSection(current, transcript);
        await applyService.SaveContentAsync(
            entry!, updated, userId, _db,
            preserveFileIdentity: !string.IsNullOrWhiteSpace(entry!.AttachmentId));
        await _db.DocumentStoreAgentRuns.UpdateOneAsync(
            r => r.Id == run.Id,
            Builders<DocumentStoreAgentRun>.Update.Set(r => r.TranscriptText, transcript));

        return Ok(ApiResponse<object>.Ok(new { updated = true, transcriptText = transcript }));
    }

    /// <summary>
    /// 换个整理方式：对已完成的转录 run 按新风格重生成摘要（免重跑 ASR），
    /// 原地更新原转录笔记的「摘要」小节（走版本快照，可从历史撤销）。返回新的 runId 供 SSE 订阅。
    /// </summary>
    [HttpPost("agent-runs/{runId}/restyle")]
    public async Task<IActionResult> RestyleTranscribeRun(string runId, [FromBody] TranscribeStyleRequest request)
    {
        var userId = GetUserId();
        // 不按 run 归属人过滤：团队库里原转录可能是别人发起的，协作者的整理权限
        // 以「对产物笔记可写」为准（下方 LoadWritableEntryAsync 校验），而非历史 run 的所有权（Codex P2）
        var prior = await _db.DocumentStoreAgentRuns
            .Find(r => r.Id == runId && r.Kind == DocumentStoreAgentRunKind.Transcribe)
            .FirstOrDefaultAsync();
        if (prior == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "转录任务不存在"));
        if (prior.Status != DocumentStoreRunStatus.Done || string.IsNullOrEmpty(prior.OutputEntryId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "转录尚未完成，无法重新整理"));

        var styleErr = ValidateTranscribeStyle(request, requireStyle: true);
        if (styleErr != null) return styleErr;

        // 笔记 entry 的写权限（协作者也可整理，与转录发起对称）
        var (noteEntry, _, err) = await LoadWritableEntryAsync(prior.OutputEntryId, userId);
        if (err != null) return err;

        // restyle 与完整转录会写同一篇录音笔记。排队时先取得同一输出锁并分配
        // 新代次，使较早启动但较晚返回的任务无法覆盖用户刚得到的新原文。
        await using var outputLease = await DocumentStoreRunOutputLease.AcquireAsync(
            _db,
            noteEntry!.Id,
            DocumentStoreAgentRunKind.Transcribe,
            CancellationToken.None);
        var run = new DocumentStoreAgentRun
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Kind = DocumentStoreAgentRunKind.Transcribe,
            SourceEntryId = prior.SourceEntryId,
            StoreId = prior.StoreId,
            UserId = userId,
            OwnerInstanceId = InstanceIdentity.Get(_config), // 定向消费：只让本实例 Worker 处理
            Status = DocumentStoreRunStatus.Queued,
            Phase = "排队中",
            RestyleOfRunId = prior.Id,
            TemplateKey = request.StyleKey?.Trim().ToLowerInvariant(),
            CustomPrompt = string.IsNullOrWhiteSpace(request.CustomPrompt) ? null : request.CustomPrompt.Trim(),
            StyleContext = string.IsNullOrWhiteSpace(request.StyleContext) ? null : request.StyleContext.Trim(),
        };
        var generationEntry = await DocumentStoreRunGenerationPublisher.PublishAsync(
            _db,
            noteEntry!.Id,
            run,
            outputLease,
            CancellationToken.None);
        if (generationEntry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "转录笔记不存在"));

        _logger.LogInformation(
            "[doc-store-agent] transcribe restyle queued: {RunId} prior={PriorId} style={Style}",
            run.Id, prior.Id, run.TemplateKey ?? "general");
        return Ok(ApiResponse<object>.Ok(new { runId = run.Id, status = run.Status, reused = false }));
    }

    /// <summary>整理方式参数校验：styleKey 必须在注册表内；custom 必须带 customPrompt。</summary>
    private IActionResult? ValidateTranscribeStyle(TranscribeStyleRequest? request, bool requireStyle = false)
    {
        if (request == null || string.IsNullOrWhiteSpace(request.StyleKey))
            return requireStyle
                ? BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "styleKey 不能为空"))
                : null;
        var style = TranscribeStyleRegistry.Find(request.StyleKey);
        if (style == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"未知整理方式: {request.StyleKey}"));
        if (style.Key == TranscribeStyleRegistry.CustomKey && string.IsNullOrWhiteSpace(request.CustomPrompt))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "自定义整理方式需要提供 customPrompt"));
        return null;
    }

    /// <summary>
    /// 字幕生成 / 录音转录共用的排队逻辑（去重 + 定向消费认领 + 新建）。
    /// style 仅对 transcribe 生效：写到新建 run 的 TemplateKey/CustomPrompt/StyleContext。
    /// </summary>
    private async Task<IActionResult> QueueMediaAgentRunAsync(
        DocumentEntry entry, DocumentStore store, string kind, TranscribeStyleRequest? style = null)
    {
        var entryId = entry.Id;
        var userId = GetUserId();
        // 与 Worker 最终发布正文共用跨实例互斥锁。失联任务回收、新任务创建和旧任务
        // 最后写回不能并发，否则旧 Worker 可能在重试已经创建后覆盖新结果。
        await using var outputLease = await DocumentStoreRunOutputLease.AcquireAsync(
            _db,
            entryId,
            kind,
            CancellationToken.None);
        // entry 在取得跨实例输出锁前加载，等待锁期间可能已被另一任务推进代次。
        // 转录去重必须以锁内重读的代次为准，否则会复用一个注定 superseded 的旧 run。
        if (kind == DocumentStoreAgentRunKind.Transcribe)
        {
            var refreshedEntry = await ReloadMediaGenerationEntryAsync(
                _db.DocumentEntries,
                entry,
                kind,
                CancellationToken.None);
            if (refreshedEntry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "条目不存在"));
            entry = refreshedEntry;
        }
        // 去重：同一 entry 已有 queued 或 running 的同 kind run → 直接返回。
        // 定向消费：只复用【本实例】的在途 run。共享 Mongo 下复用别的分支/主干拥有的 run，
        // 本实例 Worker 会因 owner 不匹配而忽略它 → 返回的 runId 没人处理、永卡。
        // 按 UserId 过滤：GetAgentRun / StreamAgentRun 都要求 run.UserId == 调用者，
        // 团队库里复用别人创建的 run 会让调用者立刻 404 丢失状态/SSE（Codex P2）。
        var selfInstanceId = InstanceIdentity.Get(_config);
        var compatibleOwnerIds = InstanceIdentity.GetCompatibleOwnerIds(_config);

        // 归一化本次请求的整理方式：仅当在途 run 的风格与本次完全一致才复用，否则新建。
        // 否则「后台跑默认转录时点会议纪要快捷键」会复用默认 run，笔记出错风格（Codex P2）。
        // 字幕任务无风格（三者皆 null），既有字幕 run 也是 null → 相等，去重不受影响。
        var reqTemplateKey = style?.StyleKey?.Trim().ToLowerInvariant();
        var reqCustomPrompt = string.IsNullOrWhiteSpace(style?.CustomPrompt) ? null : style!.CustomPrompt!.Trim();
        var reqStyleContext = string.IsNullOrWhiteSpace(style?.StyleContext) ? null : style!.StyleContext!.Trim();
        var styleMatch = Builders<DocumentStoreAgentRun>.Filter.And(
            Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.TemplateKey, reqTemplateKey),
            Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.CustomPrompt, reqCustomPrompt),
            Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.StyleContext, reqStyleContext));
        var generationMatch = BuildReusableMediaRunGenerationFilter(
            kind,
            entryId,
            entry.AgentOutputGeneration);

        // 转录任务由 Worker 每 15 秒续一次 HeartbeatAt。用户重试时先原子终结超过一小时
        // 没有心跳的同用户在途任务，否则下面的去重会把旧 runId 原样返回，界面永远只能
        // “重试同一个坏任务”。旧文档没有 HeartbeatAt 时回退 StartedAt / CreatedAt。
        if (kind == DocumentStoreAgentRunKind.Transcribe)
        {
            var stalledEndedAt = DateTime.UtcNow;
            var stalledCount = await StalledTranscriptionRunRecovery.ReapAsync(
                _db.DocumentStoreAgentRuns,
                entryId,
                userId,
                reqTemplateKey,
                reqCustomPrompt,
                reqStyleContext,
                compatibleOwnerIds,
                stalledEndedAt,
                CancellationToken.None);
            if (stalledCount > 0)
            {
                _logger.LogWarning(
                    "[doc-store-agent] Reaped {Count} stalled transcription run(s) before retry entry={EntryId}",
                    stalledCount,
                    entryId);
            }
        }

        // (1) 优先「原子认领」一个历史无主（OwnerInstanceId 空）的 queued run：把归属一次性钉给
        // 本实例。用 FindOneAndUpdate 杜绝 TOCTOU——若先 Find 再 UpdateOne，期间别的实例
        // 可能抢走它（owner/status 已变），UpdateOne ModifiedCount=0 却仍被当作复用返回，
        // 调用方就拿到一个其实跑在别处的 run（Codex P2）。认领成功才返回。
        var claimed = await _db.DocumentStoreAgentRuns.FindOneAndUpdateAsync(
            Builders<DocumentStoreAgentRun>.Filter.And(
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.SourceEntryId, entryId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Kind, kind),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.UserId, userId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Status, DocumentStoreRunStatus.Queued),
                // restyle run 是「换个整理方式」专用任务，不能被普通转录请求认领/复用
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.RestyleOfRunId, null),
                styleMatch,
                generationMatch,
                Builders<DocumentStoreAgentRun>.Filter.Or(
                    Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.OwnerInstanceId, (string?)null),
                    Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.OwnerInstanceId, ""))),
            Builders<DocumentStoreAgentRun>.Update.Set(r => r.OwnerInstanceId, selfInstanceId),
            new FindOneAndUpdateOptions<DocumentStoreAgentRun> { ReturnDocument = ReturnDocument.After },
            cancellationToken: CancellationToken.None);
        if (claimed != null)
            return Ok(ApiResponse<object>.Ok(new { runId = claimed.Id, status = claimed.Status, reused = true }));

        // (2) 复用本实例已有的在途 run（queued/running，owner==self）——确属本实例，安全返回。
        // 历史无主的 running 不复用（可能正被别的分支以旧代码处理，复用会让调用方观测到不一致），
        // 落到下面新建一条归属本实例的 run。
        var selfRun = await _db.DocumentStoreAgentRuns.Find(
            Builders<DocumentStoreAgentRun>.Filter.And(
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.SourceEntryId, entryId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Kind, kind),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.UserId, userId),
                Builders<DocumentStoreAgentRun>.Filter.In(r => r.Status, new[] { DocumentStoreRunStatus.Queued, DocumentStoreRunStatus.Running }),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.RestyleOfRunId, null),
                styleMatch,
                generationMatch,
                Builders<DocumentStoreAgentRun>.Filter.In(r => r.OwnerInstanceId, compatibleOwnerIds))
        ).FirstOrDefaultAsync();
        if (selfRun != null)
            return Ok(ApiResponse<object>.Ok(new { runId = selfRun.Id, status = selfRun.Status, reused = true }));

        // 走到这里说明本实例没有可复用/可认领的在途 run。注意：若该条目已有【别的部署实例】
        // 拥有的在途 run，这里【有意】不复用、而是新建一条归属本实例的 run —— 这是定向消费的
        // 刻意取舍（用户 2026-06-18 确认「各自处理」）：宁可两个部署各转一次（共享 Mongo 下
        // 偶发重复，真实部署处理端基本单实例，重复罕见），也不让本实例的用户卡等一个可能跑旧
        // 代码/已下线实例的 run（那正是定向消费要根治的「被别人消费」原 bug 的反向版本）。
        var run = new DocumentStoreAgentRun
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Kind = kind,
            SourceEntryId = entryId,
            StoreId = store.Id,
            UserId = userId,
            OwnerInstanceId = InstanceIdentity.Get(_config), // 定向消费：只让本实例 Worker 处理
            Status = DocumentStoreRunStatus.Queued,
            Phase = "排队中",
            OutputGeneration = entry.AgentOutputGeneration,
            TemplateKey = reqTemplateKey,
            CustomPrompt = reqCustomPrompt,
            StyleContext = reqStyleContext,
        };
        if (kind == DocumentStoreAgentRunKind.Transcribe)
        {
            var generationEntry = await DocumentStoreRunGenerationPublisher.PublishAsync(
                _db,
                entryId,
                run,
                outputLease,
                CancellationToken.None);
            if (generationEntry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "条目不存在"));
        }
        else
        {
            await _db.DocumentStoreAgentRuns.InsertOneAsync(run);
        }

        _logger.LogInformation("[doc-store-agent] {Kind} run queued: {RunId} entry={EntryId}", kind, run.Id, entryId);
        return Ok(ApiResponse<object>.Ok(new { runId = run.Id, status = run.Status, reused = false }));
    }

    internal static FilterDefinition<DocumentStoreAgentRun> BuildReusableMediaRunGenerationFilter(
        string kind,
        string generationEntryId,
        long currentOutputGeneration)
    {
        var filter = Builders<DocumentStoreAgentRun>.Filter;
        if (kind != DocumentStoreAgentRunKind.Transcribe)
            return filter.Empty;

        return filter.And(
            filter.Eq(run => run.OutputGeneration, currentOutputGeneration),
            filter.Or(
                filter.Eq(run => run.GenerationEntryId, generationEntryId),
                filter.And(
                    filter.Or(
                        filter.Eq(run => run.GenerationEntryId, string.Empty),
                        filter.Eq(run => run.GenerationEntryId, null!),
                        filter.Exists(run => run.GenerationEntryId, false)),
                    filter.Eq(run => run.SourceEntryId, generationEntryId))));
    }

    internal static async Task<DocumentEntry?> ReloadMediaGenerationEntryAsync(
        IMongoCollection<DocumentEntry> entries,
        DocumentEntry entry,
        string kind,
        CancellationToken cancellationToken)
        => kind == DocumentStoreAgentRunKind.Transcribe
            ? await entries.Find(candidate => candidate.Id == entry.Id)
                .FirstOrDefaultAsync(cancellationToken)
            : entry;

    /// <summary>发起文档再加工任务（保留旧接口，等价于一次性发送首条 chat 消息）</summary>
    [HttpPost("entries/{entryId}/reprocess")]
    public async Task<IActionResult> Reprocess(string entryId, [FromBody] ReprocessRequest request)
    {
        var templateKey = (request.TemplateKey ?? "").Trim();
        if (string.IsNullOrEmpty(templateKey))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "templateKey 不能为空"));

        var content = (request.CustomPrompt ?? "").Trim();
        if (templateKey == "custom" && string.IsNullOrEmpty(content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "自定义模板需要提供 customPrompt"));

        // 模板模式下若用户没填补充指令，给一句默认的 user 消息
        if (string.IsNullOrEmpty(content))
            content = "请按所选模板处理这篇文档。";

        // 与 SendReprocessChat 同一校验：templateKey 必须存在于内置模板或可见智能体里，否则 400
        // 否则 typo / 旧 key 会静默走 generic prompt（Codex P2）
        var keyError = await ValidateReprocessTemplateKeyAsync(templateKey);
        if (keyError != null) return keyError;

        return await SendReprocessChatInternal(entryId, runId: null, content: content, templateKey: templateKey);
    }

    /// <summary>发送一条再加工对话消息（首次会自动建 Run；后续追加到同一 Run）</summary>
    [HttpPost("entries/{entryId}/reprocess/chat")]
    public async Task<IActionResult> SendReprocessChat(string entryId, [FromBody] ReprocessChatRequest request)
    {
        var content = (request.Content ?? "").Trim();
        if (string.IsNullOrEmpty(content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "content 不能为空"));

        var templateKey = string.IsNullOrWhiteSpace(request.TemplateKey) ? null : request.TemplateKey!.Trim();
        var keyError = await ValidateReprocessTemplateKeyAsync(templateKey);
        if (keyError != null) return keyError;

        return await SendReprocessChatInternal(entryId, request.RunId, content, templateKey);
    }

    /// <summary>校验 templateKey：内置模板 / custom / 当前用户可访问的智能体 → 通过；否则 400</summary>
    private async Task<IActionResult?> ValidateReprocessTemplateKeyAsync(string? templateKey)
    {
        if (templateKey == null || templateKey == "custom") return null;
        if (ReprocessTemplateRegistry.FindByKey(templateKey) != null) return null;

        var userId = GetUserId();
        var agentExists = await _db.ReprocessAgents.Find(a =>
            a.Key == templateKey
            && (a.Visibility == ReprocessAgentVisibility.System
                || (a.Visibility == ReprocessAgentVisibility.Personal && a.OwnerUserId == userId)))
            .AnyAsync();
        if (agentExists) return null;

        return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"未知模板/智能体: {templateKey}"));
    }

    private async Task<IActionResult> SendReprocessChatInternal(
        string entryId, string? runId, string content, string? templateKey)
    {
        // 同 apply-content / active-run / agent-runs apply：team writable。否则团队成员能写回
        // AI 输出却起不来对话 worker，反而 404（Bugbot 十三轮 Medium）
        var userId = GetUserId();
        var (entry, store, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        if (entry!.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持再加工"));

        DocumentStoreAgentRun? run = null;
        if (!string.IsNullOrEmpty(runId))
        {
            run = await _db.DocumentStoreAgentRuns
                .Find(r => r.Id == runId && r.UserId == userId && r.SourceEntryId == entryId
                    && r.Kind == DocumentStoreAgentRunKind.Reprocess)
                .FirstOrDefaultAsync();
            if (run == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "Run 不存在"));
            if (run.Status == DocumentStoreRunStatus.Running || run.Status == DocumentStoreRunStatus.Queued)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "上一轮还未结束，请稍候"));
        }

        // 防御：BSON 里 older run 可能没有 Messages 字段 → 反序列化后是 null。
        // run.Messages 的 default initializer 只在新建对象时跑，从 DB 读出来的 null 不会被填（Bugbot #1 四轮 High）
        if (run != null && run.Messages == null) run.Messages = new List<ReprocessChatMessage>();
        var nextSeq = run?.Messages.Count ?? 0;
        var userMsg = new ReprocessChatMessage
        {
            Seq = nextSeq,
            Role = "user",
            Content = content,
            TemplateKey = templateKey,
            CreatedAt = DateTime.UtcNow,
        };

        if (run == null)
        {
            run = new DocumentStoreAgentRun
            {
                TaskPermitId = TaskExecutionContext.Current?.PermitId,
                Kind = DocumentStoreAgentRunKind.Reprocess,
                SourceEntryId = entryId,
                StoreId = store!.Id,
                UserId = userId,
                OwnerInstanceId = InstanceIdentity.Get(_config), // 定向消费：只让本实例 Worker 处理
                TemplateKey = templateKey,
                CustomPrompt = templateKey == "custom" ? content : null,
                Status = DocumentStoreRunStatus.Queued,
                Phase = "排队中",
                Messages = new List<ReprocessChatMessage> { userMsg },
            };
            await _db.DocumentStoreAgentRuns.InsertOneAsync(run);
        }
        else
        {
            // 已 Done 的 Run：追加 user 消息 + 重置 status=queued 让 worker 再 pick 一次
            // 加 status 终态作为 filter 条件做原子 CAS：两个客户端同时基于同一份"已 Done"
            // 快照发追问时，第二个的 UpdateOne 会因为 run.Status 已被第一个改成 Queued 而
            // ModifiedCount=0，从而拒绝它。否则两条 user 消息都会被 Push 进去但只 queue 一
            // 次，processor 只处理最后一条 → 前一条永远没回复（Codex P2 八轮）
            var prevSeq = run.Messages.Count;
            var terminalStates = new[]
            {
                DocumentStoreRunStatus.Done,
                DocumentStoreRunStatus.Failed,
                DocumentStoreRunStatus.Cancelled,
            };
            // 先把 legacy BSON 里 null/missing 的 Messages 归一为 [] —— 否则下面 CAS 的
            // r.Messages.Count == 0 永远不匹配，旧 Run 续 chat 会被 409 拒绝（Codex P2 十一轮）
            if (prevSeq == 0)
            {
                await _db.DocumentStoreAgentRuns.UpdateOneAsync(
                    Builders<DocumentStoreAgentRun>.Filter.And(
                        Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Id, run.Id),
                        Builders<DocumentStoreAgentRun>.Filter.Not(
                            Builders<DocumentStoreAgentRun>.Filter.Type(r => r.Messages, MongoDB.Bson.BsonType.Array))),
                    Builders<DocumentStoreAgentRun>.Update.Set(r => r.Messages, new List<ReprocessChatMessage>()),
                    cancellationToken: CancellationToken.None);
            }
            var updateResult = await _db.DocumentStoreAgentRuns.UpdateOneAsync(
                r => r.Id == run.Id
                    && terminalStates.Contains(r.Status)
                    && r.Messages.Count == prevSeq,
                Builders<DocumentStoreAgentRun>.Update
                    .Push(r => r.Messages, userMsg)
                    .Set(r => r.TaskPermitId, TaskExecutionContext.Current == null ? null : TaskExecutionContext.Current.PermitId)
                    .Set(r => r.Status, DocumentStoreRunStatus.Queued)
                    // 重新排队时把归属改成当前实例：这条 Done 的 run 可能由 main 或别的分支创建，
                    // 共享 Mongo 下若不改主，本实例（定向消费）会因 owner 不匹配而忽略它，
                    // 任务只能被原 owner（可能跑旧代码或已下线）处理或永远卡在 queued（Codex P2）。
                    .Set(r => r.OwnerInstanceId, InstanceIdentity.Get(_config))
                    .Set(r => r.Phase, "排队中")
                    .Set(r => r.Progress, 0)
                    .Set(r => r.GeneratedText, null)
                    .Set(r => r.EndedAt, (DateTime?)null)
                    .Set(r => r.ErrorMessage, null)
                    .Set(r => r.FailureCode, null),
                cancellationToken: CancellationToken.None);
            if (updateResult.ModifiedCount == 0)
            {
                return Conflict(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                    "上一轮还未结束或已被其他客户端接力，请稍候再试"));
            }
            // 同步内存里的 run.Status，否则下面 return 时仍然返回旧的 "done"，
            // 客户端会误以为任务已经完成（Bugbot #1 三轮 Medium）
            run.Status = DocumentStoreRunStatus.Queued;
            run.TaskPermitId = TaskExecutionContext.Current?.PermitId;
        }

        // 给 SSE 端推一条 userMessage 事件方便前端镜像（不影响处理流程）
        try
        {
            await _runEventStore.AppendEventAsync(
                DocumentStoreRunKinds.Reprocess, run.Id, "userMessage",
                new { messageSeq = userMsg.Seq, content = userMsg.Content, templateKey = userMsg.TemplateKey },
                ct: CancellationToken.None);
        }
        catch { /* ignore */ }

        _logger.LogInformation(
            "[doc-store-agent] Reprocess chat queued: run={RunId} entry={EntryId} seq={Seq}",
            run.Id, entryId, userMsg.Seq);
        return Ok(ApiResponse<object>.Ok(new { runId = run.Id, status = run.Status, messageSeq = userMsg.Seq }));
    }

    /// <summary>获取某文档的活跃再加工会话（按用户 + entry 取最近一条 Run，含完整 messages，用于打开抽屉恢复对话）</summary>
    [HttpGet("entries/{entryId}/reprocess/active-run")]
    public async Task<IActionResult> GetActiveReprocessRun(string entryId)
    {
        // 同 apply-content：team writable。owner-only 会让协作成员看不到自己跑过的会话历史
        // —— UI 里能写 AI 输出回去，却查不到自己的 chat run（Bugbot 九轮 Medium）
        var userId = GetUserId();
        var (_, _, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        var run = await _db.DocumentStoreAgentRuns
            .Find(r => r.SourceEntryId == entryId
                       && r.UserId == userId
                       && r.Kind == DocumentStoreAgentRunKind.Reprocess)
            .SortByDescending(r => r.CreatedAt)
            .FirstOrDefaultAsync();
        return Ok(ApiResponse<DocumentStoreAgentRun?>.Ok(run));
    }

    // ────────────────────────────────────────────────────────────────────
    // 智能体抽屉 direct-chat 对话持久化（关浏览器标签页/换设备都不丢）。
    // 按 (userId, entryId) 唯一一条、覆盖式 upsert —— 不走 Run，规避"旧 run 污染新会话"老 bug。
    // 详见 DocumentStoreConversation.cs 设计说明。
    // ────────────────────────────────────────────────────────────────────

    /// <summary>读取某文档的智能体对话（含 messages / 暂存图 / 选中智能体），用于重开抽屉恢复。</summary>
    [HttpGet("entries/{entryId}/reprocess/conversation")]
    public async Task<IActionResult> GetReprocessConversation(string entryId)
    {
        // team writable 同 active-run：协作成员也能看到自己在该条目下的对话历史
        var userId = GetUserId();
        var (_, _, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        var convo = await _db.DocumentStoreConversations
            .Find(c => c.SourceEntryId == entryId && c.UserId == userId)
            .FirstOrDefaultAsync();
        return Ok(ApiResponse<DocumentStoreConversation?>.Ok(convo));
    }

    /// <summary>覆盖式保存某文档的智能体对话（前端去抖调用）。messages / pendingImages 为前端拥有形状的 JSON blob。</summary>
    [HttpPut("entries/{entryId}/reprocess/conversation")]
    public async Task<IActionResult> SaveReprocessConversation(string entryId, [FromBody] SaveConversationRequest request)
    {
        var userId = GetUserId();
        var (entry, store, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        if (entry!.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持对话持久化"));

        var messagesJson = string.IsNullOrWhiteSpace(request.MessagesJson) ? "[]" : request.MessagesJson!;
        var pendingJson = string.IsNullOrWhiteSpace(request.PendingImagesJson) ? "[]" : request.PendingImagesJson!;
        // 体积护栏：避免客户端塞超大 blob 撑爆集合
        if (messagesJson.Length > 256 * 1024)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "对话内容过大，无法保存"));
        if (pendingJson.Length > 64 * 1024)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "暂存图片过多，无法保存"));

        var now = DateTime.UtcNow;
        // 原子 upsert（替代 find-then-insert/update）：单次 UpdateOne(IsUpsert) 把"查 + 插/改"合并为
        // 一个操作，消除两标签页并发各自 read-miss 后各插一行的窗口（Codex P2）。彻底去重还需
        // (UserId, SourceEntryId) 唯一索引（本仓库禁运行时建索引，见 doc/guide.platform.mongodb-indexes.md，由 DBA 建）。
        var filter = Builders<DocumentStoreConversation>.Filter.And(
            Builders<DocumentStoreConversation>.Filter.Eq(c => c.SourceEntryId, entryId),
            Builders<DocumentStoreConversation>.Filter.Eq(c => c.UserId, userId));
        var update = Builders<DocumentStoreConversation>.Update
            .Set(c => c.MessagesJson, messagesJson)
            .Set(c => c.PendingImagesJson, pendingJson)
            .Set(c => c.ActiveRefJson, request.ActiveRefJson)
            .Set(c => c.StoreId, store!.Id)
            .Set(c => c.UpdatedAt, now)
            // _id 与 CreatedAt 仅首次插入写；UserId/SourceEntryId 由 filter 等值自动落到新文档（不可再 SetOnInsert，否则路径冲突）。
            .SetOnInsert(c => c.Id, Guid.NewGuid().ToString("N"))
            .SetOnInsert(c => c.CreatedAt, now);
        await _db.DocumentStoreConversations.UpdateOneAsync(
            filter, update, new UpdateOptions { IsUpsert = true }, CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(new { ok = true }));
    }

    /// <summary>清空某文档的智能体对话（"开启全新对话"）。</summary>
    [HttpDelete("entries/{entryId}/reprocess/conversation")]
    public async Task<IActionResult> ClearReprocessConversation(string entryId)
    {
        var userId = GetUserId();
        var (_, _, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        await _db.DocumentStoreConversations.DeleteManyAsync(
            c => c.SourceEntryId == entryId && c.UserId == userId,
            cancellationToken: CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(new { ok = true }));
    }

    /// <summary>
    /// 写回任意一段内容到文档（replace / append / new），不依赖 reprocess Run。
    /// 用于：抽屉直接通过 /ai-toolbox/direct-chat 拿到的回复内容，前端把字符串塞进来就能落库。
    /// </summary>
    [HttpPost("entries/{entryId}/reprocess/apply-content")]
    public async Task<IActionResult> ApplyContent(
        string entryId,
        [FromBody] ApplyContentRequest request,
        [FromServices] ContentReprocessApplyService applyService)
    {
        // 团队协作场景：team 成员能通过 UpdateEntryContent 编辑分享给团队的条目，
        // 这里写回 AI 输出也是"修改内容"，得用同款 Writable 鉴权，否则非 owner 永远 404（Codex P2）
        var userId = GetUserId();
        var (entry, store, err) = await LoadWritableEntryAsync(entryId, userId);
        if (err != null) return err;
        if (entry!.IsFolder)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文件夹不支持写入"));

        var mode = (request.Mode ?? "").Trim().ToLowerInvariant();
        if (mode != "replace" && mode != "append" && mode != "new")
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "mode 必须是 replace/append/new"));
        var content = (request.Content ?? "").Trim();
        if (string.IsNullOrEmpty(content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "content 不能为空"));

        // 模板合规校验：store 命中模板时和 UpdateEntryContent 同款 —— 缺 section 且是
        // machine-templated（如 acceptance-report）就硬卡 422，避免 AI 写回把验收报告搞残
        // （Codex P2 四轮）。replace/append 在原 entry 上跑校验；new 创建新 entry 走 generated_kind=reprocess
        // 不算 machine-templated，软提醒即可。
        var template = AcceptanceTemplateRegistry.FindByKey(store?.TemplateKey);
        if (template != null && (mode == "replace" || mode == "append"))
        {
            // 对 replace 直接验 content；对 append 验 existing+content 的合并结果
            var bodyToValidate = mode == "replace" ? content : await ComputeAppendedBodyAsync(entry, content);
            var problems = AcceptanceTemplateRegistry.ValidateContentSections(template, bodyToValidate);
            if (problems.Count > 0 && IsMachineTemplatedWrite(entry.Metadata))
                return TemplateValidationError(template, problems);
        }

        // Phase 2：mode=new 可指定目标目录。校验 parentId 是同库的文件夹，避免把新文档塞到别人库 / 非文件夹下。
        string? targetParentId = null;
        if (mode == "new" && !string.IsNullOrWhiteSpace(request.ParentId))
        {
            var parent = await _db.DocumentEntries
                .Find(e => e.Id == request.ParentId && e.StoreId == entry.StoreId)
                .FirstOrDefaultAsync();
            if (parent == null)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "目标目录不存在或不属于当前知识库"));
            if (!parent.IsFolder)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "目标必须是文件夹"));
            targetParentId = parent.Id;
        }

        // 复用 ApplyService 内部逻辑：构造一个临时 Run+Message 喂给它，避免重复实现写盘细节
        var tmpRun = new DocumentStoreAgentRun
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Id = Guid.NewGuid().ToString("N"),
            Kind = DocumentStoreAgentRunKind.Reprocess,
            SourceEntryId = entryId,
            StoreId = entry.StoreId,
            UserId = userId,
            Status = DocumentStoreRunStatus.Done,
            Messages = new List<ReprocessChatMessage>
            {
                new() { Seq = 0, Role = "assistant", Content = content, CreatedAt = DateTime.UtcNow },
            },
        };
        try
        {
            var result = await applyService.ApplyAsync(tmpRun, entry, messageSeq: 0, mode, request.Title, _db, targetParentId);

            // 替换 / 追加修改了原 entry 的正文 —— 必须按 UpdateEntryContent 同款逻辑
            // 重绑划词评论的 offset，否则旧评论高亮会指向新文本的错误位置（Codex P2 #2）。
            // mode=new 是创建新 entry，源 entry 内容没动，无需重绑。
            // 必须用 ApplyService 返回的 FinalBody 而不是再去 DB 读 —— 这时候 DB 已经是
            // 后置状态，对 append 模式重读再拼会把 aiContent 多 append 一次，造成偏移
            // （Codex P2 #3 反馈）。
            int? rebound = null;
            int? orphaned = null;
            if ((mode == "replace" || mode == "append") && !string.IsNullOrEmpty(result.UpdatedEntryId))
            {
                try
                {
                    var stats = await RebindInlineCommentsAsync(result.UpdatedEntryId, result.FinalBody);
                    rebound = stats.rebound;
                    orphaned = stats.orphaned;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "[doc-store-agent] apply-content rebind inline comments failed (non-fatal) entry={EntryId}", result.UpdatedEntryId);
                }
            }

            return Ok(ApiResponse<object>.Ok(new
            {
                mode = result.Mode,
                outputEntryId = result.OutputEntryId,
                updatedEntryId = result.UpdatedEntryId,
                reboundComments = rebound,
                orphanedComments = orphaned,
            }));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>读源 entry 既有正文 + AI 输出拼成 append 后的最终 body。供模板校验用，不写盘。</summary>
    private async Task<string> ComputeAppendedBodyAsync(DocumentEntry entry, string aiContent)
    {
        var existing = string.Empty;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var doc = await _documentService.GetByIdAsync(entry.DocumentId);
            existing = doc?.RawContent ?? string.Empty;
        }
        if (string.IsNullOrEmpty(existing))
            existing = entry.ContentIndex ?? string.Empty;
        return string.IsNullOrEmpty(existing) ? aiContent : existing.TrimEnd() + "\n\n" + aiContent;
    }

    /// <summary>把对话中某条 assistant 消息写回文档（replace / append / new）</summary>
    [HttpPost("agent-runs/{runId}/apply")]
    public async Task<IActionResult> ApplyReprocess(
        string runId,
        [FromBody] ReprocessApplyRequest request,
        [FromServices] ContentReprocessApplyService applyService)
    {
        var userId = GetUserId();
        var run = await _db.DocumentStoreAgentRuns
            .Find(r => r.Id == runId && r.UserId == userId && r.Kind == DocumentStoreAgentRunKind.Reprocess)
            .FirstOrDefaultAsync();
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "Run 不存在"));

        // 同 apply-content：team writable，让协作成员也能用 AI 写回（Bugbot #4 三轮 Medium）
        var (entry, store, err) = await LoadWritableEntryAsync(run.SourceEntryId, userId);
        if (err != null) return err;

        var mode = (request.Mode ?? "").Trim().ToLowerInvariant();
        if (mode != "replace" && mode != "append" && mode != "new")
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "mode 必须是 replace/append/new"));

        // 同 apply-content：模板合规校验（Codex P2 四轮）
        var runApplyTemplate = AcceptanceTemplateRegistry.FindByKey(store?.TemplateKey);
        if (runApplyTemplate != null && (mode == "replace" || mode == "append"))
        {
            run.Messages ??= new List<ReprocessChatMessage>();
            if (request.MessageSeq >= 0 && request.MessageSeq < run.Messages.Count)
            {
                var msg = run.Messages[request.MessageSeq];
                var aiContent = (msg.Content ?? "").Trim();
                if (msg.Role == "assistant" && !string.IsNullOrEmpty(aiContent))
                {
                    var bodyToValidate = mode == "replace" ? aiContent : await ComputeAppendedBodyAsync(entry!, aiContent);
                    var problems = AcceptanceTemplateRegistry.ValidateContentSections(runApplyTemplate, bodyToValidate);
                    if (problems.Count > 0 && IsMachineTemplatedWrite(entry!.Metadata))
                        return TemplateValidationError(runApplyTemplate, problems);
                }
            }
        }

        try
        {
            var result = await applyService.ApplyAsync(run, entry!, request.MessageSeq, mode, request.Title, _db);

            // 若是新建 entry，把 outputEntryId 记到 run 里，方便后续展示
            if (result.Mode == "new" && !string.IsNullOrEmpty(result.OutputEntryId))
            {
                await _db.DocumentStoreAgentRuns.UpdateOneAsync(
                    r => r.Id == run.Id,
                    Builders<DocumentStoreAgentRun>.Update.Set(r => r.OutputEntryId, result.OutputEntryId),
                    cancellationToken: CancellationToken.None);
            }

            // 与 apply-content 同款重绑划词评论 offset（Codex P2）
            int? rebound = null;
            int? orphaned = null;
            if ((result.Mode == "replace" || result.Mode == "append") && !string.IsNullOrEmpty(result.UpdatedEntryId))
            {
                try
                {
                    var stats = await RebindInlineCommentsAsync(result.UpdatedEntryId, result.FinalBody);
                    rebound = stats.rebound;
                    orphaned = stats.orphaned;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "[doc-store-agent] agent-runs apply rebind inline comments failed (non-fatal) entry={EntryId}", result.UpdatedEntryId);
                }
            }

            return Ok(ApiResponse<object>.Ok(new
            {
                mode = result.Mode,
                outputEntryId = result.OutputEntryId,
                updatedEntryId = result.UpdatedEntryId,
                reboundComments = rebound,
                orphanedComments = orphaned,
            }));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>
    /// 发起知识库自动补链任务（标题精确匹配 → 首处出现改写为 [[标题]]，写回正文）。
    /// 库级任务：SourceEntryId 存空串。进度经 GET agent-runs/{runId}/stream 订阅。
    /// </summary>
    [HttpPost("stores/{storeId}/auto-link")]
    public async Task<IActionResult> StartAutoLink(string storeId)
    {
        var userId = GetUserId();
        var (store, error) = await LoadWritableStoreAsync(storeId, userId);
        if (error != null) return error;

        // 去重/认领三段式与 GenerateSubtitle 相同（定向消费，见 InstanceIdentity）。
        // 复用/认领都限定「当前用户自己的 run」：GetAgentRun/StreamAgentRun 按 UserId 鉴权，
        // 团队库另一成员若复用到别人的 runId 会立刻 404 无法跟进度（Codex P2）；
        // 任务幂等，两个成员同时发起各跑一遍无害（第二遍 linksAdded=0）。
        var selfInstanceId = InstanceIdentity.Get(_config);
        var compatibleOwnerIds = InstanceIdentity.GetCompatibleOwnerIds(_config);

        // (1) 原子认领历史无主的 queued run（仅认领自己发起的）
        var claimed = await _db.DocumentStoreAgentRuns.FindOneAndUpdateAsync(
            Builders<DocumentStoreAgentRun>.Filter.And(
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.StoreId, storeId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Kind, DocumentStoreAgentRunKind.AutoLink),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.UserId, userId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Status, DocumentStoreRunStatus.Queued),
                Builders<DocumentStoreAgentRun>.Filter.Or(
                    Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.OwnerInstanceId, (string?)null),
                    Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.OwnerInstanceId, ""))),
            Builders<DocumentStoreAgentRun>.Update.Set(r => r.OwnerInstanceId, selfInstanceId),
            new FindOneAndUpdateOptions<DocumentStoreAgentRun> { ReturnDocument = ReturnDocument.After },
            cancellationToken: CancellationToken.None);
        if (claimed != null)
            return Ok(ApiResponse<object>.Ok(new { runId = claimed.Id, status = claimed.Status, reused = true }));

        // (2) 复用本实例已有的在途 run（queued/running，owner==self 且发起者==当前用户）
        var selfRun = await _db.DocumentStoreAgentRuns.Find(
            Builders<DocumentStoreAgentRun>.Filter.And(
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.StoreId, storeId),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Kind, DocumentStoreAgentRunKind.AutoLink),
                Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.UserId, userId),
                Builders<DocumentStoreAgentRun>.Filter.In(r => r.Status, new[] { DocumentStoreRunStatus.Queued, DocumentStoreRunStatus.Running }),
                Builders<DocumentStoreAgentRun>.Filter.In(r => r.OwnerInstanceId, compatibleOwnerIds))
        ).FirstOrDefaultAsync();
        if (selfRun != null)
            return Ok(ApiResponse<object>.Ok(new { runId = selfRun.Id, status = selfRun.Status, reused = true }));

        // (3) 新建归属本实例的 run
        var run = new DocumentStoreAgentRun
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Kind = DocumentStoreAgentRunKind.AutoLink,
            SourceEntryId = string.Empty, // 库级任务
            StoreId = store!.Id,
            UserId = userId,
            OwnerInstanceId = selfInstanceId,
            Status = DocumentStoreRunStatus.Queued,
            Phase = "排队中",
        };
        await _db.DocumentStoreAgentRuns.InsertOneAsync(run);

        _logger.LogInformation("[doc-store-agent] AutoLink run queued: {RunId} store={StoreId}", run.Id, storeId);
        return Ok(ApiResponse<object>.Ok(new { runId = run.Id, status = run.Status, reused = false }));
    }

    /// <summary>获取 Run 当前状态（用于 Drawer 打开时判断）</summary>
    [HttpGet("agent-runs/{runId}")]
    public async Task<IActionResult> GetAgentRun(string runId)
    {
        var userId = GetUserId();
        var run = await _db.DocumentStoreAgentRuns.Find(r => r.Id == runId && r.UserId == userId).FirstOrDefaultAsync();
        if (run?.Kind == WritingDocumentPolicy.RunKind) run = null;
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "Run 不存在"));
        return Ok(ApiResponse<DocumentStoreAgentRun>.Ok(run));
    }

    /// <summary>获取某个 entry 的最近一次 agent run（某 kind，用于打开按钮时判断是否已生成过）</summary>
    [HttpGet("entries/{entryId}/agent-runs/latest")]
    public async Task<IActionResult> GetLatestAgentRun(
        string entryId,
        [FromQuery] string kind,
        [FromQuery] string? status = null,
        [FromQuery] bool requireOutput = false,
        [FromQuery] bool ownUserOnly = false)
    {
        // writable 而非 owner-only：团队库协作者能转录/编辑笔记，也必须能查最近 run
        // 来发起「换个整理方式」（Codex P2：restyle 协作者被 404）
        var (_, _, err) = await LoadWritableEntryAsync(entryId, GetUserId());
        if (err != null) return err;
        if (string.IsNullOrEmpty(kind))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "kind 不能为空"));

        // status/requireOutput 过滤：restyle 失败的 run 与原转录同 SourceEntryId+kind，
        // 只按 CreatedAt 取最新会拿到失败 run，导致明明有完成的笔记却再也打不开
        // 整理面板（Codex P2）。查「最近一条完成且有产物」的 run 用 status=done&requireOutput=true。
        var filters = new List<FilterDefinition<DocumentStoreAgentRun>>
        {
            Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.SourceEntryId, entryId),
            Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Kind, kind),
        };
        if (!string.IsNullOrWhiteSpace(status))
            filters.Add(Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.Status, status.Trim().ToLowerInvariant()));
        if (ownUserOnly)
            filters.Add(Builders<DocumentStoreAgentRun>.Filter.Eq(r => r.UserId, GetUserId()));
        if (requireOutput)
        {
            filters.Add(Builders<DocumentStoreAgentRun>.Filter.And(
                Builders<DocumentStoreAgentRun>.Filter.Ne(r => r.OutputEntryId, null),
                Builders<DocumentStoreAgentRun>.Filter.Ne(r => r.OutputEntryId, "")));
        }

        var run = await _db.DocumentStoreAgentRuns
            .Find(Builders<DocumentStoreAgentRun>.Filter.And(filters))
            .SortByDescending(r => r.CreatedAt)
            .FirstOrDefaultAsync();
        return Ok(ApiResponse<DocumentStoreAgentRun?>.Ok(run));
    }

    /// <summary>SSE 订阅 Run 事件流（支持 afterSeq 断线续传）</summary>
    [HttpGet("agent-runs/{runId}/stream")]
    [Produces("text/event-stream")]
    public async Task StreamAgentRun(string runId, [FromQuery] long? afterSeq, CancellationToken cancellationToken)
    {
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.Connection = "keep-alive";

        var userId = GetUserId();
        var run = await _db.DocumentStoreAgentRuns.Find(r => r.Id == runId && r.UserId == userId).FirstOrDefaultAsync(cancellationToken);
        if (run?.Kind == WritingDocumentPolicy.RunKind) run = null;
        if (run == null)
        {
            await WriteSseEventAsync(null, "error", System.Text.Json.JsonSerializer.Serialize(
                new { code = ErrorCodes.NOT_FOUND, message = "Run 不存在" }, AgentRunJsonOptions), cancellationToken);
            return;
        }

        var kindKey = DocumentStoreAgentWorker.KindForEvents(run.Kind);

        long lastSeq = afterSeq ?? 0;
        var lastKeepAliveAt = DateTime.UtcNow;

        while (!cancellationToken.IsCancellationRequested)
        {
            IReadOnlyList<RunEventRecord> events;
            try
            {
                events = await _runEventStore.GetEventsAsync(kindKey, runId, lastSeq, 100, cancellationToken);
            }
            catch (OperationCanceledException) { break; }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[doc-store-agent] SSE GetEvents failed");
                events = Array.Empty<RunEventRecord>();
            }

            if (events.Count > 0)
            {
                foreach (var ev in events)
                {
                    try
                    {
                        await WriteSseEventAsync(ev.Seq.ToString(), ev.EventName, ev.PayloadJson, cancellationToken);
                    }
                    catch (OperationCanceledException) { return; }
                    catch (ObjectDisposedException) { return; }
                    lastSeq = ev.Seq;
                }
                lastKeepAliveAt = DateTime.UtcNow;
            }
            else
            {
                if ((DateTime.UtcNow - lastKeepAliveAt).TotalSeconds >= 10)
                {
                    try
                    {
                        await Response.WriteAsync(": keepalive\n\n", cancellationToken);
                        await Response.Body.FlushAsync(cancellationToken);
                    }
                    catch (OperationCanceledException) { return; }
                    catch (ObjectDisposedException) { return; }
                    lastKeepAliveAt = DateTime.UtcNow;
                }

                // run 已结束且事件已追完 → 关闭 SSE
                var refreshed = await _db.DocumentStoreAgentRuns.Find(r => r.Id == runId).FirstOrDefaultAsync(cancellationToken);
                if (refreshed == null) break;
                if (refreshed.Status is DocumentStoreRunStatus.Done or DocumentStoreRunStatus.Failed or DocumentStoreRunStatus.Cancelled)
                {
                    // 再跑一次 GetEvents，追最后一批
                    var tail = await _runEventStore.GetEventsAsync(kindKey, runId, lastSeq, 100, cancellationToken);
                    foreach (var ev in tail)
                    {
                        try { await WriteSseEventAsync(ev.Seq.ToString(), ev.EventName, ev.PayloadJson, cancellationToken); }
                        catch { /* ignore */ }
                        lastSeq = ev.Seq;
                    }
                    break;
                }

                try { await Task.Delay(500, cancellationToken); }
                catch (OperationCanceledException) { return; }
            }
        }
    }

    // ── 知识库 Agent 内部辅助 ──

    private async Task<(DocumentEntry? entry, DocumentStore? store, IActionResult? err)>
        LoadOwnedEntryAsync(string entryId)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在")));

        return (entry, store, null);
    }

    private async Task WriteSseEventAsync(string? id, string eventName, string dataJson, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(id))
            await Response.WriteAsync($"id: {id}\n", ct);
        await Response.WriteAsync($"event: {eventName}\n", ct);
        await Response.WriteAsync($"data: {dataJson}\n\n", ct);
        await Response.Body.FlushAsync(ct);
    }

    // ─────────────────────────────────────────────
    // 公开知识库 / 点赞 / 收藏 / 分享
    // ─────────────────────────────────────────────

    /// <summary>获取所有公开知识库列表（IsPublic=true，匿名可访问）</summary>
    [HttpGet("public/stores")]
    [AllowAnonymous]
    public async Task<IActionResult> ListPublicStores([FromQuery] int page = 1, [FromQuery] int pageSize = 24, [FromQuery] string? sort = "hot")
    {
        pageSize = Math.Clamp(pageSize, 1, 100);
        page = Math.Max(1, page);

        var filter = Builders<DocumentStore>.Filter.Eq(s => s.IsPublic, true);
        var total = await _db.DocumentStores.CountDocumentsAsync(filter);

        SortDefinition<DocumentStore> sortDef = sort switch
        {
            "new" => Builders<DocumentStore>.Sort.Descending(s => s.CreatedAt),
            "popular" => Builders<DocumentStore>.Sort.Descending(s => s.LikeCount),
            "viewed" => Builders<DocumentStore>.Sort.Descending(s => s.ViewCount),
            _ => Builders<DocumentStore>.Sort
                .Descending(s => s.LikeCount)
                .Descending(s => s.ViewCount), // hot
        };

        var stores = await _db.DocumentStores.Find(filter)
            .Sort(sortDef)
            .Skip((page - 1) * pageSize)
            .Limit(pageSize)
            .ToListAsync();

        // 获取所有店主信息（一次性加载，避免 N+1）
        var ownerIds = stores.Select(s => s.OwnerId).Distinct().ToList();
        var owners = await _db.Users.Find(u => ownerIds.Contains(u.UserId)).ToListAsync();
        var ownerMap = owners.ToDictionary(u => u.UserId, u => new { u.DisplayName, u.AvatarFileName });

        var items = stores.Select(s => new
        {
            s.Id,
            s.Name,
            s.Description,
            s.Tags,
            s.DocumentCount,
            s.LikeCount,
            s.ViewCount,
            s.FavoriteCount,
            s.CoverImageUrl,
            s.CreatedAt,
            s.UpdatedAt,
            ownerName = ownerMap.GetValueOrDefault(s.OwnerId)?.DisplayName ?? "未知用户",
            ownerAvatar = ownerMap.GetValueOrDefault(s.OwnerId)?.AvatarFileName,
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new { items, total, page, pageSize }));
    }

    /// <summary>获取公开知识库详情（匿名可访问，自动 +1 ViewCount）</summary>
    [HttpGet("public/stores/{storeId}")]
    [AllowAnonymous]
    public async Task<IActionResult> GetPublicStore(string storeId)
    {
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.IsPublic).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在或未公开"));

        // 异步累加查看数（不阻塞响应）
        _ = _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update.Inc(s => s.ViewCount, 1),
            cancellationToken: CancellationToken.None);

        var owner = await _db.Users.Find(u => u.UserId == store.OwnerId).FirstOrDefaultAsync();

        // 当前登录用户（如已登录，匿名访问时为空）
        var userId = User?.FindFirst("sub")?.Value
            ?? User?.FindFirst("userId")?.Value;
        var likedByMe = false;
        var favoritedByMe = false;
        if (!string.IsNullOrEmpty(userId))
        {
            likedByMe = await _db.DocumentStoreLikes.Find(l => l.StoreId == storeId && l.UserId == userId).AnyAsync();
            favoritedByMe = await _db.DocumentStoreFavorites.Find(f => f.StoreId == storeId && f.UserId == userId).AnyAsync();
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            store.Id,
            store.Name,
            store.Description,
            store.Tags,
            store.PrimaryEntryId,
            store.PinnedEntryIds,
            store.DocumentCount,
            store.LikeCount,
            store.ViewCount,
            store.FavoriteCount,
            store.CoverImageUrl,
            store.CreatedAt,
            store.UpdatedAt,
            ownerName = owner?.DisplayName ?? "未知用户",
            ownerAvatar = owner?.AvatarFileName,
            likedByMe,
            favoritedByMe,
        }));
    }

    /// <summary>获取公开知识库的文档列表（匿名可访问）</summary>
    [HttpGet("public/stores/{storeId}/entries")]
    [AllowAnonymous]
    public async Task<IActionResult> ListPublicStoreEntries(string storeId,
        [FromQuery] int pageSize = 500, [FromQuery] string? cursor = null,
        [FromQuery] string? keyword = null, [FromQuery] bool searchContent = false)
    {
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.IsPublic).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在或未公开"));

        var page = await DocumentEntryNavigation.ReadAsync(_db, storeId,
            Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, storeId)
                & Builders<DocumentEntry>.Filter.Where(e => e.Writing == null || e.Writing.Published != null), pageSize, cursor,
            keyword, searchContent, HttpContext.RequestAborted);
        return page == null
            ? BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分页位置已失效，请重新加载"))
            : Ok(ApiResponse<object>.Ok(page));
    }

    /// <summary>获取公开知识库内单个文档的内容（匿名可访问）</summary>
    [HttpGet("public/entries/{entryId}/content")]
    [AllowAnonymous]
    public async Task<IActionResult> GetPublicEntryContent(string entryId)
    {
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null || (entry.Writing != null && entry.Writing.Published == null))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId && s.IsPublic).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档不存在或所在知识库未公开"));

        return Ok(ApiResponse<object>.Ok(await BuildEntryContentPayloadAsync(entry)));
    }

    /// <summary>点赞知识库</summary>
    [HttpPost("stores/{storeId}/like")]
    public async Task<IActionResult> LikeStore(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        // 幂等：已点赞则跳过
        var existing = await _db.DocumentStoreLikes
            .Find(l => l.StoreId == storeId && l.UserId == userId).FirstOrDefaultAsync();
        if (existing != null)
            return Ok(ApiResponse<object>.Ok(new { liked = true, likeCount = store.LikeCount }));

        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        var like = new DocumentStoreLike
        {
            StoreId = storeId,
            UserId = userId,
            UserName = user?.DisplayName ?? "未知用户",
            AvatarFileName = user?.AvatarFileName,
        };
        await _db.DocumentStoreLikes.InsertOneAsync(like);

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update.Inc(s => s.LikeCount, 1));

        return Ok(ApiResponse<object>.Ok(new { liked = true, likeCount = store.LikeCount + 1 }));
    }

    /// <summary>取消点赞</summary>
    [HttpDelete("stores/{storeId}/like")]
    public async Task<IActionResult> UnlikeStore(string storeId)
    {
        var userId = GetUserId();
        var del = await _db.DocumentStoreLikes.DeleteOneAsync(l => l.StoreId == storeId && l.UserId == userId);
        if (del.DeletedCount > 0)
        {
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == storeId,
                Builders<DocumentStore>.Update.Inc(s => s.LikeCount, -1));
        }

        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        return Ok(ApiResponse<object>.Ok(new { liked = false, likeCount = store?.LikeCount ?? 0 }));
    }

    /// <summary>收藏知识库</summary>
    [HttpPost("stores/{storeId}/favorite")]
    public async Task<IActionResult> FavoriteStore(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        var existing = await _db.DocumentStoreFavorites
            .Find(f => f.StoreId == storeId && f.UserId == userId).FirstOrDefaultAsync();
        if (existing != null)
            return Ok(ApiResponse<object>.Ok(new { favorited = true, favoriteCount = store.FavoriteCount }));

        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        var fav = new DocumentStoreFavorite
        {
            StoreId = storeId,
            UserId = userId,
            UserName = user?.DisplayName ?? "未知用户",
            AvatarFileName = user?.AvatarFileName,
        };
        await _db.DocumentStoreFavorites.InsertOneAsync(fav);

        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == storeId,
            Builders<DocumentStore>.Update.Inc(s => s.FavoriteCount, 1));

        return Ok(ApiResponse<object>.Ok(new { favorited = true, favoriteCount = store.FavoriteCount + 1 }));
    }

    /// <summary>取消收藏</summary>
    [HttpDelete("stores/{storeId}/favorite")]
    public async Task<IActionResult> UnfavoriteStore(string storeId)
    {
        var userId = GetUserId();
        var del = await _db.DocumentStoreFavorites.DeleteOneAsync(f => f.StoreId == storeId && f.UserId == userId);
        if (del.DeletedCount > 0)
        {
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == storeId,
                Builders<DocumentStore>.Update.Inc(s => s.FavoriteCount, -1));
        }

        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        return Ok(ApiResponse<object>.Ok(new { favorited = false, favoriteCount = store?.FavoriteCount ?? 0 }));
    }

    /// <summary>列出我收藏的知识库（含最近文档预览 + 店主信息，用于卡片展示）</summary>
    [HttpGet("favorites/mine")]
    public async Task<IActionResult> ListMyFavorites()
    {
        var userId = GetUserId();
        var favs = await _db.DocumentStoreFavorites
            .Find(f => f.UserId == userId)
            .SortByDescending(f => f.CreatedAt)
            .ToListAsync();

        // Distinct: 旧 like/favorite 集合无 (UserId, StoreId) 唯一索引，并发请求或重复点击可能产生重复记录；
        // 不去重会让卡片列表出现重复，并使下游按 storeId 建字典时抛 ArgumentException。
        var storeIds = favs.Select(f => f.StoreId).Distinct().ToList();
        var items = await BuildInteractionStoreCardsAsync(storeIds, userId);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>列出我点赞的知识库（含最近文档预览 + 店主信息，用于卡片展示）</summary>
    [HttpGet("likes/mine")]
    public async Task<IActionResult> ListMyLikes()
    {
        var userId = GetUserId();
        var likes = await _db.DocumentStoreLikes
            .Find(l => l.UserId == userId)
            .SortByDescending(l => l.CreatedAt)
            .ToListAsync();

        var storeIds = likes.Select(l => l.StoreId).Distinct().ToList();
        var items = await BuildInteractionStoreCardsAsync(storeIds, userId);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    /// <summary>
    /// 批量获取每个 store 的最近 N 个文档预览。
    /// 必须按 store 维度独立查询：单次全局 sort+limit 会导致活跃度低的 store 被活跃度高的 store 抢占额度，渲染出 "知识库暂无内容" 但 documentCount 非 0 的不一致。
    /// </summary>
    private async Task<Dictionary<string, List<object>>> LoadRecentEntriesByStoreAsync(IReadOnlyList<string> storeIds, int perStore = 3)
    {
        if (storeIds.Count == 0) return new Dictionary<string, List<object>>();

        // 去重：下游 ToDictionary 不能容忍重复 key；调用方理论上已 Distinct，这里再兜一层防回归。
        var distinctIds = storeIds.Distinct().ToList();
        var tasks = distinctIds.Select(async sid =>
        {
            var entries = await _db.DocumentEntries
                .Find(Builders<DocumentEntry>.Filter.And(
                    Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, sid),
                    Builders<DocumentEntry>.Filter.Eq(e => e.IsFolder, false),
                    Builders<DocumentEntry>.Filter.Ne(e => e.SourceType, DocumentSourceType.GithubDirectory)))
                .SortByDescending(e => e.UpdatedAt)
                .Limit(perStore)
                .ToListAsync();
            var list = entries.Select(e => (object)new
            {
                id = e.Id,
                title = e.Title,
                updatedAt = e.UpdatedAt,
                contentType = e.ContentType,
                tags = e.Tags ?? new List<string>(),
            }).ToList();
            return (sid, list);
        }).ToList();

        var results = await Task.WhenAll(tasks);
        return results.ToDictionary(r => r.sid, r => r.list);
    }

    /// <summary>
    /// 为我的收藏/点赞列表构造卡片数据：按传入 storeId 顺序保留 + 附加最近 3 个文档 + 店主信息。
    /// 不存在的 store（已被删除）会被静默跳过。
    /// </summary>
    private async Task<List<object>> BuildInteractionStoreCardsAsync(List<string> storeIds, string currentUserId)
    {
        if (storeIds.Count == 0) return new List<object>();

        var stores = await _db.DocumentStores.Find(s => storeIds.Contains(s.Id)).ToListAsync();
        var storeMap = stores.ToDictionary(s => s.Id, s => s);

        // 最近 3 个文档预览（每个空间）
        var entriesByStore = await LoadRecentEntriesByStoreAsync(storeIds);

        // 店主信息
        var ownerIds = stores.Select(s => s.OwnerId).Distinct().ToList();
        var owners = await _db.Users.Find(u => ownerIds.Contains(u.UserId)).ToListAsync();
        var ownerMap = owners.ToDictionary(u => u.UserId, u => new { u.DisplayName, u.AvatarFileName });

        // 保留 storeIds 传入顺序（即互动时间顺序）
        var result = new List<object>();
        foreach (var id in storeIds)
        {
            if (!storeMap.TryGetValue(id, out var s)) continue;
            result.Add(new
            {
                s.Id,
                s.Name,
                s.Description,
                s.OwnerId,
                s.AppKey,
                s.Tags,
                s.IsPublic,
                s.PrimaryEntryId,
                s.PinnedEntryIds,
                s.DocumentCount,
                s.LikeCount,
                s.ViewCount,
                s.FavoriteCount,
                s.CoverImageUrl,
                s.CreatedAt,
                s.UpdatedAt,
                ownerName = ownerMap.GetValueOrDefault(s.OwnerId)?.DisplayName ?? "未知用户",
                ownerAvatar = ownerMap.GetValueOrDefault(s.OwnerId)?.AvatarFileName,
                isOwner = s.OwnerId == currentUserId,
                recentEntries = entriesByStore.GetValueOrDefault(s.Id, new()),
            });
        }
        return result;
    }

    /// <summary>创建分享链接</summary>
    [HttpPost("stores/{storeId}/share-links")]
    public async Task<IActionResult> CreateShareLink(string storeId, [FromBody] CreateShareLinkRequest request)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        if (!DocumentStoreShareAccessLevels.IsValid(request.AccessLevel))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "accessLevel 仅支持 public、authenticated 或 team"));

        if (!string.IsNullOrWhiteSpace(request.AccessCode) && request.AccessCode.Trim().Length is < 4 or > 32)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "提取码长度须在 4–32 个字符之间"));

        var normalizedAccessLevel = DocumentStoreShareAccessLevels.Normalize(request.AccessLevel);
        var allowDownload = request.AllowDownload ?? true;

        // 单篇文档分享：校验 entry 属于本知识库，快照标题
        string? entryId = null;
        string? entryTitle = null;
        if (!string.IsNullOrWhiteSpace(request.EntryId))
        {
            var entry = await _db.DocumentEntries.Find(e => e.Id == request.EntryId && e.StoreId == storeId).FirstOrDefaultAsync();
            if (entry == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "要分享的文档不存在或不属于该知识库"));
            if (entry.IsFolder)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "目录不支持单独分享"));
            entryId = entry.Id;
            entryTitle = entry.Title;
        }

        var nowUtc = DateTime.UtcNow;
        var expiresAt = request.ExpiresInDays > 0 ? nowUtc.AddDays(request.ExpiresInDays) : (DateTime?)null;
        var title = request.Title?.Trim();
        var description = request.Description?.Trim();
        var fb = Builders<DocumentStoreShareLink>.Filter;
        var reuseFilter =
            fb.Eq(l => l.StoreId, storeId) &
            fb.Eq(l => l.CreatedBy, userId) &
            fb.Eq(l => l.IsRevoked, false) &
            (entryId == null ? fb.Eq(l => l.EntryId, null) : fb.Eq(l => l.EntryId, entryId)) &
            (fb.Eq(l => l.ExpiresAt, null) | fb.Gt(l => l.ExpiresAt, nowUtc));
        var reusable = await _db.DocumentStoreShareLinks
            .Find(reuseFilter)
            .SortByDescending(l => l.CreatedAt)
            .FirstOrDefaultAsync();

        if (reusable != null)
        {
            if (request.ClearAccessCode)
            {
                reusable.SetAccessCode(null);
            }
            else if (!string.IsNullOrWhiteSpace(request.AccessCode))
            {
                reusable.SetAccessCode(request.AccessCode);
            }

            var updates = new List<UpdateDefinition<DocumentStoreShareLink>>
            {
                Builders<DocumentStoreShareLink>.Update.Set(l => l.StoreName, store.Name),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.EntryTitle, entryTitle),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.Title, title),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.Description, description),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.ExpiresAt, expiresAt),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.AccessLevel, normalizedAccessLevel),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.AllowDownload, allowDownload),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.AccessCodeHash, reusable.AccessCodeHash),
                Builders<DocumentStoreShareLink>.Update.Set(l => l.AccessCodeSalt, reusable.AccessCodeSalt),
            };
            await _db.DocumentStoreShareLinks.UpdateOneAsync(
                l => l.Id == reusable.Id,
                Builders<DocumentStoreShareLink>.Update.Combine(updates),
                cancellationToken: CancellationToken.None);
            reusable.StoreName = store.Name;
            reusable.EntryTitle = entryTitle;
            reusable.Title = title;
            reusable.Description = description;
            reusable.ExpiresAt = expiresAt;
            reusable.AccessLevel = normalizedAccessLevel;
            reusable.AllowDownload = allowDownload;
            // 复用旧分享时，只有本次显式要数字短链才补分配（AllocateAsync 幂等，不会重复占号）
            if (request.AllocateShortLink && reusable.ShortSeq <= 0)
                await TryAllocateDocumentStoreShortSeqAsync(reusable);
            return Ok(ApiResponse<DocumentStoreShareLink>.Ok(reusable));
        }

        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        var link = new DocumentStoreShareLink
        {
            StoreId = storeId,
            StoreName = store.Name,
            EntryId = entryId,
            EntryTitle = entryTitle,
            Title = request.Title?.Trim(),
            Description = request.Description?.Trim(),
            AccessLevel = normalizedAccessLevel,
            AllowDownload = allowDownload,
            CreatedBy = userId,
            CreatedByName = user?.DisplayName,
            ExpiresAt = expiresAt,
        };
        if (!string.IsNullOrWhiteSpace(request.AccessCode))
            link.SetAccessCode(request.AccessCode);

        await _db.DocumentStoreShareLinks.InsertOneAsync(link, cancellationToken: CancellationToken.None);
        // 数字短链 /s/{seq} 按需懒分配（与网页托管 2026-06-11 同口径）：默认 ShortSeq=0，
        // 对外只给不可枚举的 /s/lib/{token}。无条件分配会让 short_links 集合被每条分享污染，
        // 且把「全局自增、可从 1 枚举」的地址当成常态发出去（见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md「分享链接安全」）。
        if (request.AllocateShortLink)
            await TryAllocateDocumentStoreShortSeqAsync(link);

        // 返回完整 DocumentStoreShareLink，保持前端 DocumentStoreShareLink 类型契约不变。
        // 统一短链只登记 token，不区分阅读/星球/双链图；不同展示方式是同一公开页的 view 参数。
        return Ok(ApiResponse<DocumentStoreShareLink>.Ok(link));
    }

    /// <summary>为已有分享按需生成数字短链 /s/{seq}（用户在面板里主动点「生成数字短链」）</summary>
    [HttpPost("share-links/{linkId}/short-link")]
    public async Task<IActionResult> EnsureShareLinkShortSeq(string linkId)
    {
        var userId = GetUserId();
        var link = await _db.DocumentStoreShareLinks.Find(l => l.Id == linkId).FirstOrDefaultAsync();
        if (link == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在"));
        if (link.CreatedBy != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权修改此分享"));
        if (link.IsRevoked)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "已撤销的分享不能生成短链"));

        await TryAllocateDocumentStoreShortSeqAsync(link);
        if (link.ShortSeq <= 0)
            return StatusCode(500, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "生成数字短链失败，请稍后重试"));

        return Ok(ApiResponse<object>.Ok(new { shortSeq = link.ShortSeq }));
    }

    private async Task TryAllocateDocumentStoreShortSeqAsync(DocumentStoreShareLink link)
    {
        if (link.ShortSeq > 0) return;
        try
        {
            var seq = await _shortLinks.AllocateAsync(
                ShortLinkTargetTypes.DocumentStore,
                link.Token,
                CancellationToken.None);
            await _db.DocumentStoreShareLinks.UpdateOneAsync(
                l => l.Id == link.Id,
                Builders<DocumentStoreShareLink>.Update.Set(l => l.ShortSeq, seq),
                cancellationToken: CancellationToken.None);
            link.ShortSeq = seq;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "为知识库分享 {ShareId} 分配统一短链失败，将仅提供 /s/lib/{Token}", link.Id, link.Token);
        }
    }

    /// <summary>列出某知识库的所有分享链接</summary>
    [HttpGet("stores/{storeId}/share-links")]
    public async Task<IActionResult> ListShareLinks(string storeId)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        var links = await _db.DocumentStoreShareLinks
            .Find(l => l.StoreId == storeId)
            .SortByDescending(l => l.CreatedAt)
            .ToListAsync();

        return Ok(ApiResponse<object>.Ok(new { items = links }));
    }

    /// <summary>撤销分享链接</summary>
    [HttpDelete("share-links/{linkId}")]
    public async Task<IActionResult> RevokeShareLink(string linkId)
    {
        var userId = GetUserId();
        var link = await _db.DocumentStoreShareLinks.Find(l => l.Id == linkId).FirstOrDefaultAsync();
        if (link == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在"));

        if (link.CreatedBy != userId)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权撤销此分享"));

        await _db.DocumentStoreShareLinks.UpdateOneAsync(
            l => l.Id == linkId,
            Builders<DocumentStoreShareLink>.Update.Set(l => l.IsRevoked, true));

        return Ok(ApiResponse<object>.Ok(new { revoked = true }));
    }

    /// <summary>通过 token 访问分享链接（统一经过访问门槛与提取码准入校验）</summary>
    [HttpGet("public/share/{token}")]
    [AllowAnonymous]
    public async Task<IActionResult> AccessShareLink(string token)
    {
        var (link, store, gateError) = await EvaluateShareAccessGateAsync(token);
        if (gateError != null) return gateError;

        // 异步累加查看数（仅在通过准入校验后才累加）
        _ = _db.DocumentStoreShareLinks.UpdateOneAsync(
            l => l.Id == link!.Id,
            Builders<DocumentStoreShareLink>.Update
                .Inc(l => l.ViewCount, 1)
                .Set(l => l.LastViewedAt, DateTime.UtcNow),
            cancellationToken: CancellationToken.None);

        return Ok(ApiResponse<object>.Ok(new
        {
            link!.Token,
            link.Title,
            link.Description,
            link.CreatedByName,
            accessLevel = DocumentStoreShareAccessLevels.Normalize(link.AccessLevel),
            allowDownload = link.AllowDownload,
            hasAccessCode = link.HasAccessCode,
            // 单篇文档分享时非 null，前端据此只展示该篇而非整库
            entryId = link.EntryId,
            entryTitle = link.EntryTitle,
            store = new
            {
                store!.Id,
                store.Name,
                store.Description,
                store.PrimaryEntryId,
                store.PinnedEntryIds,
                store.DocumentCount,
                store.LikeCount,
                store.ViewCount,
            },
        }));
    }

    /// <summary>列出分享链接对应知识库的文档（统一准入门禁；单篇分享只返回该篇）</summary>
    [HttpGet("public/share/{token}/entries")]
    [AllowAnonymous]
    public async Task<IActionResult> ListShareEntries(string token,
        [FromQuery] int pageSize = 500, [FromQuery] string? cursor = null,
        [FromQuery] string? keyword = null, [FromQuery] bool searchContent = false)
    {
        var (link, _, gateError) = await EvaluateShareAccessGateAsync(token);
        if (gateError != null || link == null)
            return gateError ?? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销"));

        var scope = Builders<DocumentEntry>.Filter.Eq(e => e.StoreId, link.StoreId);
        scope &= Builders<DocumentEntry>.Filter.Where(e => e.Writing == null || e.Writing.Published != null);
        if (!string.IsNullOrEmpty(link.EntryId)) scope &= Builders<DocumentEntry>.Filter.Eq(e => e.Id, link.EntryId);
        var page = await DocumentEntryNavigation.ReadAsync(_db, link.StoreId, scope,
            pageSize, cursor, keyword, searchContent, HttpContext.RequestAborted);
        return page == null
            ? BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分页位置已失效，请重新加载"))
            : Ok(ApiResponse<object>.Ok(page));
    }

    /// <summary>读取分享链接内某篇文档的正文（统一准入门禁 + allowDownload=false 时屏蔽原件地址）</summary>
    [HttpGet("public/share/{token}/entries/{entryId}/content")]
    [AllowAnonymous]
    public async Task<IActionResult> GetShareEntryContent(string token, string entryId)
    {
        var (link, _, gateError) = await EvaluateShareAccessGateAsync(token);
        if (gateError != null || link == null)
            return gateError ?? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销"));

        // 单篇分享只能读那一篇；整库分享必须是该库内的条目
        if (!string.IsNullOrEmpty(link.EntryId) && entryId != link.EntryId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "该文档不在分享范围内"));

        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId && e.StoreId == link.StoreId).FirstOrDefaultAsync();
        if (entry == null || (entry.Writing != null && entry.Writing.Published == null))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档不存在"));

        string? controlledDownloadUrl = null;
        if (link.AllowDownload && !string.IsNullOrEmpty(entry.AttachmentId))
        {
            var baseUrl = Request.ResolveAbsoluteUrl(
                $"/api/document-store/public/share/{Uri.EscapeDataString(link.Token)}/entries/{Uri.EscapeDataString(entry.Id)}/download");
            // 签发短时单条下载票据，令受限分享（登录/团队/提取码）下的浏览器原生 <img>/<video>/<iframe>/<a> 无需在 URL 暴露 JWT 或提取码即可加载附件
            var protector = _dataProtectionProvider ?? HttpContext?.RequestServices?.GetService<IDataProtectionProvider>();
            if (protector != null)
            {
                string? viewerId = null;
                try { viewerId = this.GetRequiredUserId(); } catch { }
                var ticket = IssueShareDownloadTicket(protector, link, entry.Id, viewerId);
                controlledDownloadUrl = $"{baseUrl}?dlTicket={Uri.EscapeDataString(ticket)}";
            }
            else
            {
                controlledDownloadUrl = baseUrl;
            }
        }
        return Ok(ApiResponse<object>.Ok(await BuildEntryContentPayloadAsync(entry, overrideFileUrl: controlledDownloadUrl, forceOverrideFileUrl: true)));
    }

    /// <summary>通过分享链接受控流式下载原始附件（实时复核分享有效、访问门槛、提取码及 allowDownload 开关）</summary>
    [HttpGet("public/share/{token}/entries/{entryId}/download")]
    [AllowAnonymous]
    public async Task<IActionResult> DownloadShareEntryAttachment(string token, string entryId, CancellationToken ct)
    {
        var dlTicket = Request?.Query["dlTicket"].FirstOrDefault();
        DocumentStoreShareLink? link;
        IActionResult? gateError;
        if (!string.IsNullOrWhiteSpace(dlTicket))
        {
            (link, _, gateError) = await EvaluateShareDownloadTicketAsync(token, entryId, dlTicket);
        }
        else
        {
            (link, _, gateError) = await EvaluateShareAccessGateAsync(token);
        }
        if (gateError != null || link == null)
            return gateError ?? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销"));

        if (!link.AllowDownload)
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("SHARE_DOWNLOAD_DISABLED", "分享创建者已关闭原始文件下载，仅允许在线阅读"));

        if (!string.IsNullOrEmpty(link.EntryId) && entryId != link.EntryId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "该文档不在分享范围内"));

        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId && e.StoreId == link.StoreId).FirstOrDefaultAsync(ct);
        if (entry == null || entry.IsFolder || (entry.Writing != null && entry.Writing.Published == null))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档不存在"));

        if (_assetProtocol != null)
        {
            var outcome = await _assetProtocol.OpenEntryDownloadStreamAsync(entry, ct);
            if (!outcome.Success || outcome.Stream == null)
                return StatusCode(outcome.HttpStatus,
                    ApiResponse<object>.Fail(outcome.ErrorCode ?? ErrorCodes.NOT_FOUND, outcome.ErrorMessage ?? "原始文件不可用"));

            DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(Response);
            return File(outcome.Stream, outcome.MimeType, outcome.SafeFileName, enableRangeProcessing: true);
        }

        return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "知识库下载服务未就绪"));
    }

    /// <summary>读取分享范围内的整库图谱（统一准入门禁；单篇分享不暴露整库结构）</summary>
    [HttpGet("public/share/{token}/graph")]
    [AllowAnonymous]
    public async Task<IActionResult> GetShareGraph(string token)
    {
        var (link, store, gateError) = await EvaluateShareAccessGateAsync(token);
        if (gateError != null || link == null || store == null)
            return gateError ?? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销"));
        if (!string.IsNullOrEmpty(link.EntryId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "单篇文档分享不支持整库图谱"));

        var entries = await _db.DocumentEntries
            .Find(e => e.StoreId == link.StoreId && !e.IsFolder)
            .ToListAsync();
        var entryIds = entries.Select(e => e.Id).ToHashSet();
        var mentions = (await _mentions.GetStoreGraphAsync(link.StoreId))
            .Where(m => entryIds.Contains(m.FromId) && entryIds.Contains(m.ToId))
            .ToList();

        var nodes = entries.Select(e => new
        {
            id = e.Id,
            title = e.Title,
            summary = e.Summary,
            tags = e.Tags,
            category = e.Category,
            updatedAt = e.UpdatedAt,
            createdAt = e.CreatedAt,
        });

        var edges = mentions.Select(m => new
        {
            id = m.Id,
            from = m.FromId,
            to = m.ToId,
            anchorText = m.AnchorText,
            isAutoDetected = m.IsAutoDetected,
        });

        return Ok(ApiResponse<object>.Ok(new
        {
            storeId = link.StoreId,
            storeName = store.Name,
            nodes,
            edges,
            stats = new
            {
                nodeCount = entries.Count,
                edgeCount = mentions.Count,
            },
        }));
    }

    /// <summary>
    /// 分享链接唯一准入校验源（SSOT）：
    /// 覆盖元数据、目录、正文、图谱、行内评论与附件下载全部 6 个入口，避免任何一处遗漏门槛或提取码校验。
    /// </summary>
    private async Task<(DocumentStoreShareLink? Link, DocumentStore? Store, IActionResult? Error)> EvaluateShareAccessGateAsync(string token)
    {
        var link = await _db.DocumentStoreShareLinks.Find(l => l.Token == token).FirstOrDefaultAsync();
        if (link == null || link.IsRevoked)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在或已撤销")));

        if (link.ExpiresAt.HasValue && link.ExpiresAt.Value < DateTime.UtcNow)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接已过期")));

        var store = await _db.DocumentStores.Find(s => s.Id == link.StoreId).FirstOrDefaultAsync();
        if (store == null || store.Trash != null)
            return (null, null, NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "关联知识库已删除")));

        string? viewerUserId = null;
        try { viewerUserId = this.GetRequiredUserId(); } catch { }

        var level = DocumentStoreShareAccessLevels.Normalize(link.AccessLevel);
        if (level == DocumentStoreShareAccessLevels.Authenticated)
        {
            if (string.IsNullOrWhiteSpace(viewerUserId))
            {
                return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                    ApiResponse<object>.Fail("SHARE_LOGIN_REQUIRED", "该分享仅限登录用户访问，请先登录账号")));
            }
        }
        else if (level == DocumentStoreShareAccessLevels.Team)
        {
            if (string.IsNullOrWhiteSpace(viewerUserId))
            {
                return (null, null, StatusCode(StatusCodes.Status401Unauthorized,
                    ApiResponse<object>.Fail("SHARE_LOGIN_REQUIRED", "该分享仅限团队成员访问，请先登录账号")));
            }

            if (store.OwnerId != viewerUserId)
            {
                var viewerTeams = await _teams.GetMyTeamIdsAsync(viewerUserId);
                var inTeam = store.SharedTeamIds != null && store.SharedTeamIds.Any(viewerTeams.Contains);
                if (!inTeam)
                {
                    return (null, null, StatusCode(StatusCodes.Status403Forbidden,
                        ApiResponse<object>.Fail("SHARE_TEAM_RESTRICTED", "该分享仅限知识库所属团队成员访问，当前账号不在授权团队中")));
                }
            }
        }

        if (link.HasAccessCode)
        {
            var providedCode = Request?.Headers["X-Share-Access-Code"].FirstOrDefault();
            if (string.IsNullOrWhiteSpace(providedCode))
                providedCode = Request?.Query["code"].FirstOrDefault();

            if (!link.VerifyAccessCode(providedCode))
            {
                var msg = string.IsNullOrWhiteSpace(providedCode)
                    ? "该分享受提取码保护，请输入提取码后查看"
                    : "提取码错误，请核对后重试";
                return (null, null, StatusCode(StatusCodes.Status403Forbidden,
                    ApiResponse<object>.Fail("SHARE_CODE_REQUIRED", msg)));
            }
        }

        return (link, store, null);
    }

    /// <summary>构造单篇文档正文 payload（公开库 / 分享 token 两条路径共用）</summary>
    private const string CreativePublishSystemPrompt =
        "你是资深移动网页视觉设计师和内容编辑。请只输出完整可运行的 HTML 文档，不要输出 Markdown 代码围栏或解释。"
        + "页面必须包含 doctype、html、head、meta viewport、style、body。"
        + "禁止使用 emoji。不要依赖外部 JS 框架。CSS 写在 style 内，移动端优先，桌面端自适应。"
        + "视觉要精致、信息密度清晰、标题层级明确、按钮和标签有可读状态。";

    private static string? NormalizeCreativePublishKind(string? kind)
    {
        var value = (kind ?? "poster").Trim().ToLowerInvariant();
        return value switch
        {
            "poster" or "tutorial" or "copy-html" or "page" => value,
            _ => null,
        };
    }

    private static string CreativePublishKindLabel(string kind) => kind switch
    {
        "poster" => "海报",
        "tutorial" => "教程",
        "copy-html" => "文案 HTML",
        _ => "网页",
    };

    private static string BuildCreativePublishPrompt(
        string kind,
        string title,
        string storeName,
        string content,
        string? instruction)
    {
        var typeInstruction = kind switch
        {
            "poster" => "生成一页适合手机分享的竖版海报 HTML：强标题、三到五个核心卖点、关键数据、行动按钮，首屏必须完整好看。",
            "tutorial" => "生成教程型 HTML：按步骤组织，包含前置条件、步骤、检查点、常见问题，移动端阅读舒适。",
            "copy-html" => "生成文案型 HTML：提炼目标受众、价值主张、痛点、方案、案例和行动号召，适合直接发布为营销文案页。",
            _ => "生成通用网页 HTML：结构化呈现知识内容，适合发布和分享。",
        };
        var trimmed = content.Trim();
        if (trimmed.Length > 18000) trimmed = trimmed[..18000];

        return
            $"知识库：{storeName}\n"
            + $"知识标题：{title}\n"
            + $"创作类型：{kind}（{CreativePublishKindLabel(kind)}）\n"
            + $"类型要求：{typeInstruction}\n"
            + (string.IsNullOrWhiteSpace(instruction) ? string.Empty : $"用户补充要求：{instruction.Trim()}\n")
            + "\n请基于以下知识内容生成完整 HTML。不要编造与原文冲突的事实；可以重组表达、提炼标题、补足版式文案。\n\n"
            + trimmed;
    }

    private static string NormalizeCreativeHtml(string raw, string title, string kind)
    {
        var html = (raw ?? string.Empty).Trim();
        html = Regex.Replace(html, "^```(?:html)?\\s*", string.Empty, RegexOptions.IgnoreCase);
        html = Regex.Replace(html, "\\s*```$", string.Empty).Trim();

        var docMatch = Regex.Match(html, "<!doctype[\\s\\S]*</html>", RegexOptions.IgnoreCase);
        if (docMatch.Success) return docMatch.Value.Trim();

        var htmlMatch = Regex.Match(html, "<html[\\s\\S]*</html>", RegexOptions.IgnoreCase);
        if (htmlMatch.Success)
        {
            var document = htmlMatch.Value.Trim();
            return document.StartsWith("<!doctype", StringComparison.OrdinalIgnoreCase)
                ? document
                : "<!DOCTYPE html>\n" + document;
        }

        var body = html.Length == 0
            ? $"<main><h1>{System.Net.WebUtility.HtmlEncode(title)}</h1><p>页面生成失败，请返回知识库重新生成。</p></main>"
            : html;
        return $$"""
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{System.Net.WebUtility.HtmlEncode(title)}} - {{CreativePublishKindLabel(kind)}}</title>
  <style>
    :root { color-scheme: light; font-family: Inter, "PingFang SC", "Microsoft YaHei", sans-serif; }
    body { margin: 0; background: #f7f8fb; color: #111827; }
    main { max-width: 880px; margin: 0 auto; padding: 32px 20px 48px; }
    h1 { font-size: clamp(28px, 7vw, 52px); line-height: 1.06; margin: 0 0 20px; }
    p, li { font-size: 16px; line-height: 1.8; }
    section, article { background: #fff; border: 1px solid #e5e7eb; border-radius: 20px; padding: 22px; box-shadow: 0 18px 45px rgba(15, 23, 42, .08); }
  </style>
</head>
<body>
  <main>
    {{body}}
  </main>
</body>
</html>
""";
    }

    private async Task<(string? Title, string? Content)> ResolveEntryTextAsync(DocumentEntry entry)
    {
        string? content = null;
        string? title = null;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var doc = await _documentService.GetByIdAsync(entry.DocumentId);
            if (doc != null) { content = doc.RawContent; title = doc.Title; }
        }
        if (string.IsNullOrWhiteSpace(content) && !string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments.Find(a => a.AttachmentId == entry.AttachmentId).FirstOrDefaultAsync();
            if (att != null) { content = att.ExtractedText; title ??= att.FileName; }
        }
        return (title ?? entry.Title, content);
    }

    private async Task<object> BuildEntryContentPayloadAsync(
        DocumentEntry entry,
        string? overrideFileUrl = null,
        bool forceOverrideFileUrl = false)
    {
        string? content = null;
        string? title = null;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var doc = await _documentService.GetByIdAsync(entry.DocumentId);
            if (doc != null) { content = doc.RawContent; title = doc.Title; }
        }
        if (string.IsNullOrEmpty(content) && !string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments.Find(a => a.AttachmentId == entry.AttachmentId).FirstOrDefaultAsync();
            if (att != null) { content = att.ExtractedText; title ??= att.FileName; }
        }

        string? fileUrl = null;
        if (forceOverrideFileUrl)
        {
            fileUrl = overrideFileUrl;
        }
        else if (!string.IsNullOrEmpty(entry.AttachmentId))
        {
            var att = await _db.Attachments.Find(a => a.AttachmentId == entry.AttachmentId).FirstOrDefaultAsync();
            fileUrl = att?.Url;
        }

        return new
        {
            entryId = entry.Id,
            title = entry.Writing?.Published?.Title ?? title ?? entry.Title,
            content,
            contentType = entry.ContentType,
            fileUrl,
            hasContent = !string.IsNullOrEmpty(content),
        };
    }

    // ─────────────────────────────────────────────
    // 批次 C：浏览事件埋点 + 访客统计
    // ─────────────────────────────────────────────

    /// <summary>记录一次浏览事件（进入文档时调用，返回 viewEventId 供前端补时长）</summary>
    [HttpPost("entries/{entryId}/view")]
    [AllowAnonymous]
    public async Task<IActionResult> LogEntryView(string entryId, [FromBody] LogViewRequest? request)
    {
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));

        // 私有知识库只允许 owner 浏览统计
        var isOwner = false;
        string? viewerId = null;
        var viewerName = "匿名访客";
        string? viewerAvatar = null;
        try
        {
            viewerId = this.GetRequiredUserId();
            isOwner = store.OwnerId == viewerId;
            var userDoc = await FindUserByAnyIdAsync(viewerId);
            if (userDoc != null)
            {
                viewerName = !string.IsNullOrWhiteSpace(userDoc.DisplayName) ? userDoc.DisplayName : userDoc.Username;
                viewerAvatar = userDoc.AvatarFileName;
            }
        }
        catch
        {
            // 匿名访问
        }

        if (!store.IsPublic && !isOwner)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var ua = Request.Headers.UserAgent.ToString();
        if (ua.Length > 200) ua = ua[..200];
        var referer = Request.Headers.Referer.ToString();
        if (referer.Length > 500) referer = referer[..500];

        // 行业通行的访问去重：同一访客（登录用户按 userId，匿名按 session token / UA 指纹）
        // 在去重窗口内重复打开/刷新同一篇文档，不计入"总访问量"，
        // 只复用上一条事件并刷新最后访问时间——避免总访问量虚高。
        var anonToken = viewerId == null ? request?.AnonSessionToken : null;
        var dedupWindow = TimeSpan.FromMinutes(ViewDedupWindowMinutes);
        var dedupSince = DateTime.UtcNow - dedupWindow;

        // 去重窗口基于"滚动的最后活动时间"：命中路径会刷新 LastSeenAt，
        // 下次判定应以 LastSeenAt 为准，而非原始 EnteredAt（否则长会话第 N 次
        // 刷新会因原始 EnteredAt 已超窗而误判为新访问，导致 ViewCount 虚增）。
        // 旧行可能没有 LastSeenAt，回退到 EnteredAt。
        var vf = Builders<DocumentStoreViewEvent>.Filter;
        var withinWindow = vf.Or(
            vf.Gte(e => e.LastSeenAt, dedupSince),
            vf.And(
                vf.Eq(e => e.LastSeenAt, (DateTime?)null),
                vf.Gte(e => e.EnteredAt, dedupSince)));

        DocumentStoreViewEvent? recent = null;
        if (!string.IsNullOrEmpty(viewerId))
        {
            recent = await _db.DocumentStoreViewEvents
                .Find(vf.And(
                    vf.Eq(e => e.StoreId, entry.StoreId),
                    vf.Eq(e => e.EntryId, entryId),
                    vf.Eq(e => e.ViewerUserId, viewerId),
                    withinWindow))
                .SortByDescending(e => e.EnteredAt)
                .FirstOrDefaultAsync();
        }
        else if (!string.IsNullOrEmpty(anonToken))
        {
            recent = await _db.DocumentStoreViewEvents
                .Find(vf.And(
                    vf.Eq(e => e.StoreId, entry.StoreId),
                    vf.Eq(e => e.EntryId, entryId),
                    vf.Eq(e => e.ViewerUserId, (string?)null),
                    vf.Eq(e => e.AnonSessionToken, anonToken),
                    withinWindow))
                .SortByDescending(e => e.EnteredAt)
                .FirstOrDefaultAsync();
        }

        if (recent != null)
        {
            // 命中去重窗口：不新建事件、不递增 ViewCount，
            // 仅刷新最后访问时间（停留时长由 leave 端点累加，不在此清零）。
            await _db.DocumentStoreViewEvents.UpdateOneAsync(
                e => e.Id == recent.Id,
                Builders<DocumentStoreViewEvent>.Update
                    .Set(e => e.LastSeenAt, DateTime.UtcNow)
                    .Inc(e => e.RevisitCount, 1));
            return Ok(ApiResponse<object>.Ok(new { viewEventId = recent.Id, deduped = true }));
        }

        var evt = new DocumentStoreViewEvent
        {
            StoreId = entry.StoreId,
            EntryId = entryId,
            ViewerUserId = viewerId,
            ViewerName = viewerName,
            ViewerAvatar = viewerAvatar,
            AnonSessionToken = anonToken,
            UserAgent = string.IsNullOrEmpty(ua) ? null : ua,
            Referer = string.IsNullOrEmpty(referer) ? null : referer,
            LastSeenAt = DateTime.UtcNow,
            // 初始化为数值 0，使 leave 端点的 $inc 累加可安全作用（避免对 null 执行 $inc 报错）
            DurationMs = 0,
        };
        await _db.DocumentStoreViewEvents.InsertOneAsync(evt);

        // 递增 store 的冗余计数（仅去重后的首次访问）
        await _db.DocumentStores.UpdateOneAsync(
            s => s.Id == entry.StoreId,
            Builders<DocumentStore>.Update.Inc(s => s.ViewCount, 1));

        return Ok(ApiResponse<object>.Ok(new { viewEventId = evt.Id, deduped = false }));
    }

    /// <summary>补写浏览时长（用户离开或切换文档时调用，由 sendBeacon 发起，永远不失败）</summary>
    [HttpPost("view-events/{viewEventId}/leave")]
    [AllowAnonymous]
    public async Task<IActionResult> LeaveEntryView(string viewEventId, [FromBody] LeaveViewRequest? request)
    {
        var durationMs = request?.DurationMs ?? 0;
        if (durationMs < 0) durationMs = 0;
        if (durationMs > 24 * 60 * 60 * 1000) durationMs = 24 * 60 * 60 * 1000; // clamp 到 24 小时

        // 累加而非覆盖：去重窗口内同一访客重开同一文档会复用同一 viewEvent，
        // 每个子访问各自 flush 一次本段时长，必须累计，否则后一次会覆盖前一次。
        // useViewTracking.flushIfAny 在每次 flush 后清空 viewEventId，
        // 同一子访问不会重复 leave，故累加不会重复计时。
        //
        // 用聚合管道更新（$set + $add + $ifNull）而非 .Inc：本 PR 虽给新建事件
        // 初始化 DurationMs=0，但历史 view event 文档可能 DurationMs=null，
        // MongoDB $inc 作用于 null 字段会报错；leave 经 sendBeacon 调用、错误被静默吞，
        // 丢时长无声无息。$ifNull 把 null 视作 0 后再 $add，旧 null 行也能正确累加。
        // 字段名为 C# 属性名原样 PascalCase（本仓库无 camelCase ConventionPack，
        // DocumentStoreViewEvent 无自定义 BsonClassMap），故为 "$DurationMs"/"LeftAt"。
        var leaveSetStage = new BsonDocument("$set", new BsonDocument
        {
            { "LeftAt", DateTime.UtcNow },
            { "DurationMs", new BsonDocument("$add", new BsonArray
                {
                    new BsonDocument("$ifNull", new BsonArray { "$DurationMs", 0 }),
                    durationMs,
                }) },
        });
        var leaveUpdate = Builders<DocumentStoreViewEvent>.Update.Pipeline(
            new BsonDocument[] { leaveSetStage });
        await _db.DocumentStoreViewEvents.UpdateOneAsync(
            e => e.Id == viewEventId,
            leaveUpdate);

        return Ok(ApiResponse<object>.Ok(new { }));
    }

    /// <summary>获取知识库的访客列表（仅 owner 可访问）</summary>
    [HttpGet("stores/{storeId}/view-events")]
    public async Task<IActionResult> ListStoreViewEvents(
        string storeId,
        [FromQuery] int limit = 50)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));
        return Ok(ApiResponse<object>.Ok(await BuildViewEventsPayloadAsync(new List<string> { storeId }, limit)));
    }

    /// <summary>账号级访客列表：聚合我名下所有知识库的最近访问（仅 owner）</summary>
    [HttpGet("stores/view-events-all")]
    public async Task<IActionResult> ListAllStoresViewEvents([FromQuery] int limit = 50)
    {
        var userId = GetUserId();
        var storeIds = await _db.DocumentStores.Find(s => s.OwnerId == userId && s.PmProjectId == null).Project(s => s.Id).ToListAsync();
        return Ok(ApiResponse<object>.Ok(await BuildViewEventsPayloadAsync(storeIds, limit)));
    }

    /// <summary>访客列表 payload 构造：stats 聚合 + 最近事件 + entry 标题。storeIds 决定范围，为空时返回空结构。</summary>
    private async Task<object> BuildViewEventsPayloadAsync(List<string> storeIds, int limit)
    {
        limit = Math.Clamp(limit, 1, 200);

        var matchFilter = Builders<DocumentStoreViewEvent>.Filter.In(e => e.StoreId, storeIds);
        var events = await _db.DocumentStoreViewEvents
            .Find(matchFilter)
            .SortByDescending(e => e.EnteredAt)
            .Limit(limit)
            .ToListAsync();

        // 聚合统计：总访问量、独立访客数、总停留时长。基于全量事件用聚合管道在服务端算，
        // 不把全量事件文档拉回应用层（访问量大时内存/延迟不可控）。
        // BSON 元素名为 C# 属性名原样 PascalCase（StoreId/ViewerUserId/AnonSessionToken/DurationMs），仅 Id → _id。
        var statsPipeline = new[]
        {
            new BsonDocument("$match", new BsonDocument("StoreId", new BsonDocument("$in", new BsonArray(storeIds)))),
            new BsonDocument("$project", new BsonDocument
            {
                { "visitor", new BsonDocument("$ifNull", new BsonArray
                    {
                        "$ViewerUserId",
                        new BsonDocument("$ifNull", new BsonArray { "$AnonSessionToken", "$_id" })
                    })
                },
                { "DurationMs", 1 },
            }),
            new BsonDocument("$facet", new BsonDocument
            {
                { "totals", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument
                        {
                            { "_id", BsonNull.Value },
                            { "count", new BsonDocument("$sum", 1) },
                            { "duration", new BsonDocument("$sum",
                                new BsonDocument("$ifNull", new BsonArray { "$DurationMs", 0 })) },
                        })
                    }
                },
                { "uniques", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument("_id", "$visitor")),
                        new BsonDocument("$count", "count"),
                    }
                },
            }),
        };

        var statsResult = await _db.DocumentStoreViewEvents
            .Aggregate<BsonDocument>(statsPipeline)
            .FirstOrDefaultAsync();

        long totalViews = 0;
        int uniqueVisitorIds = 0;
        long totalDurationMs = 0;
        if (statsResult != null)
        {
            if (statsResult.TryGetValue("totals", out var totalsVal)
                && totalsVal is BsonArray totalsArr && totalsArr.Count > 0
                && totalsArr[0] is BsonDocument totalsDoc)
            {
                if (totalsDoc.TryGetValue("count", out var c) && !c.IsBsonNull)
                    totalViews = c.ToInt64();
                if (totalsDoc.TryGetValue("duration", out var d) && !d.IsBsonNull)
                    totalDurationMs = d.ToInt64();
            }
            if (statsResult.TryGetValue("uniques", out var uniquesVal)
                && uniquesVal is BsonArray uniquesArr && uniquesArr.Count > 0
                && uniquesArr[0] is BsonDocument uniquesDoc
                && uniquesDoc.TryGetValue("count", out var u) && !u.IsBsonNull)
            {
                uniqueVisitorIds = u.ToInt32();
            }
        }

        // 补 entry 标题供前端展示
        var entryIds = events.Where(e => e.EntryId != null).Select(e => e.EntryId!).Distinct().ToList();
        var entries = await _db.DocumentEntries
            .Find(e => entryIds.Contains(e.Id))
            .ToListAsync();
        var entryTitles = entries.ToDictionary(e => e.Id, e => e.Title);

        return new
        {
            stats = new
            {
                totalViews,
                uniqueVisitors = uniqueVisitorIds,
                totalDurationMs,
            },
            events = events.Select(e => new
            {
                e.Id,
                e.EntryId,
                e.StoreId,
                entryTitle = e.EntryId != null && entryTitles.ContainsKey(e.EntryId) ? entryTitles[e.EntryId] : null,
                e.ViewerUserId,
                e.ViewerName,
                e.ViewerAvatar,
                e.EnteredAt,
                e.LeftAt,
                e.DurationMs,
                e.LastSeenAt,
                e.RevisitCount,
                e.UserAgent,
                e.Referer,
            }),
        };
    }

    /// <summary>知识库访客聚合报表（仅 owner）：趋势 / 时段分布 / 文档排行 / 停留分布 / KPI。</summary>
    [HttpGet("stores/{storeId}/analytics")]
    public async Task<IActionResult> GetStoreAnalytics(
        string storeId,
        [FromQuery] int days = 30,
        [FromQuery] string? tz = null)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId && s.OwnerId == userId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在"));
        return Ok(ApiResponse<object>.Ok(await BuildAnalyticsPayloadAsync(new List<string> { storeId }, days, tz)));
    }

    /// <summary>账号级访客聚合报表（我名下所有知识库聚合，仅 owner）：与单库报表同结构。</summary>
    [HttpGet("stores/analytics-all")]
    public async Task<IActionResult> GetAllStoresAnalytics(
        [FromQuery] int days = 30,
        [FromQuery] string? tz = null)
    {
        var userId = GetUserId();
        var storeIds = await _db.DocumentStores.Find(s => s.OwnerId == userId && s.PmProjectId == null).Project(s => s.Id).ToListAsync();
        return Ok(ApiResponse<object>.Ok(await BuildAnalyticsPayloadAsync(storeIds, days, tz)));
    }

    /// <summary>访客聚合报表 payload 构造：storeIds 决定范围（单库或账号全量），为空时返回零填充结构。</summary>
    private async Task<object> BuildAnalyticsPayloadAsync(List<string> storeIds, int days, string? tz)
    {
        days = Math.Clamp(days, 1, 365);
        // tz 仅接受 "+08:00" / "-05:30" 形式的 UTC 偏移，非法则按 UTC 聚合（日界/小时按 UTC 划分）。
        var tzValid = !string.IsNullOrEmpty(tz) && System.Text.RegularExpressions.Regex.IsMatch(tz, @"^[+-]\d{2}:\d{2}$");
        var tzInfo = TimeSpan.Zero;
        if (tzValid)
        {
            var tzs = tz!;
            var sign = tzs[0] == '-' ? -1 : 1;
            tzInfo = new TimeSpan(sign * int.Parse(tzs.Substring(1, 2)), sign * int.Parse(tzs.Substring(4, 2)), 0);
        }
        var localToday = (DateTime.UtcNow + tzInfo).Date;
        // 匹配下界对齐 trend 首日的本地零点：trend 渲染 [localToday-(days-1) .. localToday] 共 days 个本地日；
        // 若用 UtcNow.AddDays(-days) 会多纳入一个不在 trend 里的部分日，导致 KPI/排行 之和 > 趋势之和（Codex P2）。
        var since = localToday.AddDays(-(days - 1)) - tzInfo;

        // 日期/小时分桶带时区参数，保证日界与用户本地时区一致
        BsonDocument DayExpr() => tzValid
            ? new BsonDocument("$dateToString", new BsonDocument { { "format", "%Y-%m-%d" }, { "date", "$EnteredAt" }, { "timezone", tz! } })
            : new BsonDocument("$dateToString", new BsonDocument { { "format", "%Y-%m-%d" }, { "date", "$EnteredAt" } });
        BsonDocument HourExpr() => tzValid
            ? new BsonDocument("$hour", new BsonDocument { { "date", "$EnteredAt" }, { "timezone", tz! } })
            : new BsonDocument("$hour", "$EnteredAt");

        BsonDocument Cond(BsonValue test, int t, int f) => new("$cond", new BsonArray { test, t, f });

        var pipeline = new[]
        {
            new BsonDocument("$match", new BsonDocument
            {
                { "StoreId", new BsonDocument("$in", new BsonArray(storeIds)) },
                { "EnteredAt", new BsonDocument("$gte", since) },
            }),
            // 统一预处理：访客键 + 停留毫秒（null→0）
            new BsonDocument("$project", new BsonDocument
            {
                { "visitor", new BsonDocument("$ifNull", new BsonArray
                    { "$ViewerUserId", new BsonDocument("$ifNull", new BsonArray { "$AnonSessionToken", "$_id" }) }) },
                { "D", new BsonDocument("$ifNull", new BsonArray { "$DurationMs", 0 }) },
                { "EnteredAt", 1 },
                { "EntryId", 1 },
                { "StoreId", 1 },
            }),
            new BsonDocument("$facet", new BsonDocument
            {
                // 总计 + 停留分桶（停留仅统计已测得 D>0 的事件）
                { "totals", new BsonArray { new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", BsonNull.Value },
                        { "count", new BsonDocument("$sum", 1) },
                        { "duration", new BsonDocument("$sum", "$D") },
                        { "measured", new BsonDocument("$sum", Cond(new BsonDocument("$gt", new BsonArray { "$D", 0 }), 1, 0)) },
                        { "bLt5", new BsonDocument("$sum", Cond(new BsonDocument("$and", new BsonArray
                            { new BsonDocument("$gt", new BsonArray { "$D", 0 }), new BsonDocument("$lt", new BsonArray { "$D", 5000 }) }), 1, 0)) },
                        { "b5_30", new BsonDocument("$sum", Cond(new BsonDocument("$and", new BsonArray
                            { new BsonDocument("$gte", new BsonArray { "$D", 5000 }), new BsonDocument("$lt", new BsonArray { "$D", 30000 }) }), 1, 0)) },
                        { "b30_2m", new BsonDocument("$sum", Cond(new BsonDocument("$and", new BsonArray
                            { new BsonDocument("$gte", new BsonArray { "$D", 30000 }), new BsonDocument("$lt", new BsonArray { "$D", 120000 }) }), 1, 0)) },
                        { "bGt2m", new BsonDocument("$sum", Cond(new BsonDocument("$gte", new BsonArray { "$D", 120000 }), 1, 0)) },
                    }) } },
                // 独立访客 + 回访访客（同一访客出现 >1 次）
                { "visitors", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument { { "_id", "$visitor" }, { "c", new BsonDocument("$sum", 1) } }),
                        new BsonDocument("$group", new BsonDocument
                        {
                            { "_id", BsonNull.Value },
                            { "unique", new BsonDocument("$sum", 1) },
                            { "returning", new BsonDocument("$sum", Cond(new BsonDocument("$gt", new BsonArray { "$c", 1 }), 1, 0)) },
                        }),
                    } },
                // 按天趋势
                { "trend", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument { { "_id", DayExpr() }, { "v", new BsonDocument("$sum", 1) } }),
                    } },
                // 24 小时分布
                { "hourly", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument { { "_id", HourExpr() }, { "v", new BsonDocument("$sum", 1) } }),
                    } },
                // 文档排行 Top 8（带 storeId 供前端点击跳转）
                { "topEntries", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument
                        {
                            { "_id", "$EntryId" },
                            { "v", new BsonDocument("$sum", 1) },
                            { "d", new BsonDocument("$sum", "$D") },
                            { "storeId", new BsonDocument("$first", "$StoreId") },
                        }),
                        new BsonDocument("$sort", new BsonDocument("v", -1)),
                        new BsonDocument("$limit", 8),
                    } },
                // 知识库排行 Top 8（账号级聚合下才有多个库；单库场景前端隐藏）
                { "topStores", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument
                            { { "_id", "$StoreId" }, { "v", new BsonDocument("$sum", 1) }, { "d", new BsonDocument("$sum", "$D") } }),
                        new BsonDocument("$sort", new BsonDocument("v", -1)),
                        new BsonDocument("$limit", 8),
                    } },
                // 标签统计 Top 12：按文档聚合访问量 → lookup 文档标签 → 展开 → 按标签汇总
                { "tagStats", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument { { "_id", "$EntryId" }, { "v", new BsonDocument("$sum", 1) } }),
                        new BsonDocument("$lookup", new BsonDocument
                        {
                            { "from", "document_entries" },
                            { "localField", "_id" },
                            { "foreignField", "_id" },
                            { "as", "e" },
                        }),
                        new BsonDocument("$unwind", "$e"),
                        new BsonDocument("$unwind", "$e.Tags"),
                        new BsonDocument("$group", new BsonDocument { { "_id", "$e.Tags" }, { "v", new BsonDocument("$sum", "$v") } }),
                        new BsonDocument("$sort", new BsonDocument("v", -1)),
                        new BsonDocument("$limit", 12),
                    } },
            }),
        };

        var facet = await _db.DocumentStoreViewEvents.Aggregate<BsonDocument>(pipeline).FirstOrDefaultAsync();

        long totalViews = 0, totalDurationMs = 0, measured = 0, bLt5 = 0, b5_30 = 0, b30_2m = 0, bGt2m = 0;
        int unique = 0, returning = 0;
        var trendMap = new Dictionary<string, long>();
        var hourlyMap = new Dictionary<int, long>();
        var topRaw = new List<(string? entryId, long v, long d, string? storeId)>();
        var topStoresRaw = new List<(string? storeId, long v, long d)>();
        var tagStats = new List<object>();

        if (facet != null)
        {
            BsonDocument? First(string key) =>
                facet.TryGetValue(key, out var v) && v is BsonArray a && a.Count > 0 && a[0] is BsonDocument d ? d : null;

            var t = First("totals");
            if (t != null)
            {
                totalViews = t.GetValue("count", 0).ToInt64();
                totalDurationMs = t.GetValue("duration", 0).ToInt64();
                measured = t.GetValue("measured", 0).ToInt64();
                bLt5 = t.GetValue("bLt5", 0).ToInt64();
                b5_30 = t.GetValue("b5_30", 0).ToInt64();
                b30_2m = t.GetValue("b30_2m", 0).ToInt64();
                bGt2m = t.GetValue("bGt2m", 0).ToInt64();
            }
            var vis = First("visitors");
            if (vis != null)
            {
                unique = vis.GetValue("unique", 0).ToInt32();
                returning = vis.GetValue("returning", 0).ToInt32();
            }
            if (facet.TryGetValue("trend", out var tv) && tv is BsonArray ta)
                foreach (var d in ta.OfType<BsonDocument>())
                    if (!d["_id"].IsBsonNull) trendMap[d["_id"].AsString] = d.GetValue("v", 0).ToInt64();
            if (facet.TryGetValue("hourly", out var hv) && hv is BsonArray ha)
                foreach (var d in ha.OfType<BsonDocument>())
                    if (!d["_id"].IsBsonNull) hourlyMap[d["_id"].ToInt32()] = d.GetValue("v", 0).ToInt64();
            if (facet.TryGetValue("topEntries", out var ev) && ev is BsonArray ea)
                foreach (var d in ea.OfType<BsonDocument>())
                    topRaw.Add((d["_id"].IsBsonNull ? null : d["_id"].AsString, d.GetValue("v", 0).ToInt64(), d.GetValue("d", 0).ToInt64(),
                        d.TryGetValue("storeId", out var sid) && !sid.IsBsonNull ? sid.AsString : null));
            if (facet.TryGetValue("topStores", out var sv) && sv is BsonArray sa)
                foreach (var d in sa.OfType<BsonDocument>())
                    topStoresRaw.Add((d["_id"].IsBsonNull ? null : d["_id"].AsString, d.GetValue("v", 0).ToInt64(), d.GetValue("d", 0).ToInt64()));
            if (facet.TryGetValue("tagStats", out var gv) && gv is BsonArray ga)
                foreach (var d in ga.OfType<BsonDocument>())
                    if (!d["_id"].IsBsonNull)
                        tagStats.Add(new { tag = d["_id"].AsString, views = d.GetValue("v", 0).ToInt64() });
        }

        // 趋势补零：按本地时区生成连续日期序列（缺失天 = 0），避免折线断裂。
        // tzInfo / localToday 已在方法开头计算（与 since 同源，保证匹配范围与趋势桶对齐）。
        var trend = new List<object>();
        for (var i = days - 1; i >= 0; i--)
        {
            var day = localToday.AddDays(-i).ToString("yyyy-MM-dd");
            trend.Add(new { date = day, views = trendMap.TryGetValue(day, out var c) ? c : 0 });
        }

        // 24 小时补零
        var hourly = new List<object>();
        for (var h = 0; h < 24; h++)
            hourly.Add(new { hour = h, views = hourlyMap.TryGetValue(h, out var c) ? c : 0 });

        // 文档标题补充（带 storeId 供点击跳转）
        var entryIds = topRaw.Where(x => x.entryId != null).Select(x => x.entryId!).Distinct().ToList();
        var entryDocs = await _db.DocumentEntries.Find(e => entryIds.Contains(e.Id)).ToListAsync();
        var titles = entryDocs.ToDictionary(e => e.Id, e => e.Title);
        var topEntries = topRaw.Select(x => new
        {
            entryId = x.entryId,
            storeId = x.storeId,
            title = x.entryId != null && titles.TryGetValue(x.entryId, out var ti) ? ti : null,
            views = x.v,
            totalDurationMs = x.d,
        }).ToList();

        // 知识库名称补充（topStores 点击跳转用）
        var topStoreIds = topStoresRaw.Where(x => x.storeId != null).Select(x => x.storeId!).Distinct().ToList();
        var storeDocs = await _db.DocumentStores.Find(s => topStoreIds.Contains(s.Id)).ToListAsync();
        var storeNames = storeDocs.ToDictionary(s => s.Id, s => s.Name);
        var topStores = topStoresRaw.Select(x => new
        {
            storeId = x.storeId,
            storeName = x.storeId != null && storeNames.TryGetValue(x.storeId, out var sn) ? sn : null,
            views = x.v,
            totalDurationMs = x.d,
        }).ToList();

        var avgDurationMs = measured > 0 ? (double)totalDurationMs / measured : 0;
        var returningRate = unique > 0 ? (double)returning / unique : 0;
        var bounceRate = measured > 0 ? (double)bLt5 / measured : 0;

        return new
        {
            rangeDays = days,
            kpi = new
            {
                totalViews,
                uniqueVisitors = unique,
                totalDurationMs,
                avgDurationMs,
                returningRate,
                bounceRate,
            },
            trend,
            hourly,
            topEntries,
            topStores,
            tagStats,
            dwellBuckets = new { lt5s = bLt5, s5_30 = b5_30, s30_2m = b30_2m, gt2m = bGt2m, measured },
        };
    }

    /// <summary>账号级访客总计（我名下所有知识库聚合）：总访问 / 独立访客 / 总停留。</summary>
    [HttpGet("stores/analytics-summary")]
    public async Task<IActionResult> GetStoresAnalyticsSummary()
    {
        var userId = GetUserId();
        // 与「我的空间」列表口径一致：排除项目库（PmProjectId 非空），避免总计纳入该 tab 看不到的库
        var storeIds = await _db.DocumentStores
            .Find(s => s.OwnerId == userId && s.PmProjectId == null)
            .Project(s => s.Id)
            .ToListAsync();

        if (storeIds.Count == 0)
            return Ok(ApiResponse<object>.Ok(new { totalViews = 0L, uniqueVisitors = 0, totalDurationMs = 0L }));

        var pipeline = new[]
        {
            new BsonDocument("$match", new BsonDocument("StoreId", new BsonDocument("$in", new BsonArray(storeIds)))),
            new BsonDocument("$project", new BsonDocument
            {
                { "visitor", new BsonDocument("$ifNull", new BsonArray
                    { "$ViewerUserId", new BsonDocument("$ifNull", new BsonArray { "$AnonSessionToken", "$_id" }) }) },
                { "D", new BsonDocument("$ifNull", new BsonArray { "$DurationMs", 0 }) },
            }),
            new BsonDocument("$facet", new BsonDocument
            {
                { "totals", new BsonArray { new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", BsonNull.Value },
                        { "count", new BsonDocument("$sum", 1) },
                        { "duration", new BsonDocument("$sum", "$D") },
                    }) } },
                { "visitors", new BsonArray
                    {
                        new BsonDocument("$group", new BsonDocument("_id", "$visitor")),
                        new BsonDocument("$count", "c"),
                    } },
            }),
        };

        var facet = await _db.DocumentStoreViewEvents.Aggregate<BsonDocument>(pipeline).FirstOrDefaultAsync();

        long totalViews = 0, totalDurationMs = 0;
        int uniqueVisitors = 0;
        if (facet != null)
        {
            if (facet.TryGetValue("totals", out var tv) && tv is BsonArray ta && ta.Count > 0 && ta[0] is BsonDocument td)
            {
                totalViews = td.GetValue("count", 0).ToInt64();
                totalDurationMs = td.GetValue("duration", 0).ToInt64();
            }
            if (facet.TryGetValue("visitors", out var vv) && vv is BsonArray va && va.Count > 0 && va[0] is BsonDocument vd)
                uniqueVisitors = vd.GetValue("c", 0).ToInt32();
        }

        return Ok(ApiResponse<object>.Ok(new { totalViews, uniqueVisitors, totalDurationMs }));
    }

    /// <summary>创建划词评论</summary>
    [HttpPost("entries/{entryId}/inline-comments")]
    public async Task<IActionResult> CreateInlineComment(string entryId, [FromBody] CreateInlineCommentRequest request)
    {
        var userId = GetUserId();
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // 评论写权限收紧（PR #685 Cursor Bugbot / Codex High-Severity 反馈）：
        // 之前放宽到"私有库 + 有任何非撤销分享链 → 任何登录用户可写"是错误的，
        // 因为没有验证调用方是否真的通过分享 token 访问，知道 entryId 就能越权评论。
        // 现在只允许：owner 自己；公开库（IsPublic=true）的登录用户。
        // 私有库即便有分享链，第三方也不能评论 —— 评论是创作者间的协作，不是访客功能。
        var allowed = store.OwnerId == userId || store.IsPublic;
        if (!allowed)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // B4：允许"不选中也能评论"——SelectedText 为空时视为对整篇文档的通用评论（无锚点）
        var isWholeDocComment = string.IsNullOrWhiteSpace(request.SelectedText);
        if (string.IsNullOrWhiteSpace(request.Content))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "评论内容不能为空"));
        // 仅有锚点评论才强制要求正文（需要正文定位）；全文评论无锚点，允许 DocumentId 为空
        // （图片/音频/扫描 PDF/被无文本文件替换过的条目 DocumentId 为空，仍应能做全文评论）
        if (!isWholeDocComment && string.IsNullOrEmpty(entry.DocumentId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "该条目尚未关联正文"));

        var userDoc = await FindUserByAnyIdAsync(userId);
        var authorName = userDoc != null && !string.IsNullOrWhiteSpace(userDoc.DisplayName)
            ? userDoc.DisplayName
            : (userDoc?.Username ?? "未知用户");

        // 读取当前正文计算 hash；全文评论且无正文时跳过，ContentHash 留 null
        string? contentHash = null;
        if (!string.IsNullOrEmpty(entry.DocumentId))
        {
            var parsed = await _db.Documents.Find(d => d.Id == entry.DocumentId).FirstOrDefaultAsync();
            contentHash = parsed != null ? ComputeSha256(parsed.RawContent ?? "") : null;
        }

        var comment = new DocumentInlineComment
        {
            StoreId = entry.StoreId,
            EntryId = entryId,
            // 全文评论可能无正文，DocumentId 沿用模型非空约定存 string.Empty
            DocumentId = entry.DocumentId ?? string.Empty,
            ContentHash = contentHash,
            // 无选区时 SelectedText 留空，标记为全文评论，不参与 rebind / 正文高亮
            SelectedText = isWholeDocComment ? string.Empty : request.SelectedText,
            ContextBefore = isWholeDocComment ? string.Empty : (request.ContextBefore ?? string.Empty),
            ContextAfter = isWholeDocComment ? string.Empty : (request.ContextAfter ?? string.Empty),
            StartOffset = isWholeDocComment ? 0 : request.StartOffset,
            EndOffset = isWholeDocComment ? 0 : request.EndOffset,
            IsWholeDocument = isWholeDocComment,
            Content = request.Content.Trim(),
            AuthorUserId = userId,
            AuthorDisplayName = authorName,
            AuthorAvatar = userDoc?.AvatarFileName,
        };
        await _db.DocumentInlineComments.InsertOneAsync(comment);
        return Ok(ApiResponse<DocumentInlineComment>.Ok(comment));
    }

    /// <summary>列出文档的划词评论（owner / 公开库 / 持有效分享 token 的访客可读）</summary>
    [HttpGet("entries/{entryId}/inline-comments")]
    [AllowAnonymous]
    public async Task<IActionResult> ListInlineComments(string entryId, [FromQuery] string? shareToken = null)
    {
        var entry = await _db.DocumentEntries.Find(e => e.Id == entryId).FirstOrDefaultAsync();
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        var store = await _db.DocumentStores.Find(s => s.Id == entry.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // 评论读权限（PR #685 Codex P1 二次反馈后收紧到 valid share context）：
        // - owner：可读 + 可写
        // - 公开库（IsPublic=true）：登录可读写、匿名只读
        // - 私有库：仅当调用方带【有效的分享 token】（属于本 store + 未撤销 + 未过期）才可读
        //   评论气泡。不再用"存在任意分享链"放行——那会让任何知 entryId 的登录用户、
        //   甚至凭过期/无关的分享，枚举读取私有库评论。写权限始终只给 owner + 公开库。
        // - 私有库无 token / token 无效：仅 owner
        string? currentUser = null;
        try { currentUser = this.GetRequiredUserId(); } catch { }
        var isOwner = currentUser != null && store.OwnerId == currentUser;

        // 校验分享 token 是否真的授权访问本 store + 本 entry（scope 到具体 share context）
        // EntryId == null = 整库分享，能读库内任意 entry 的评论；
        // EntryId == entryId = 单篇分享，只能读本篇；
        // EntryId != entryId = 单篇分享但访问别篇 → 拒绝（PR #685 Codex P1：单文档 token 不能越权读整库评论）。
        var hasValidShareContext = false;
        if (!string.IsNullOrWhiteSpace(shareToken))
        {
            // 与分享阅读走同一个唯一准入函数（包含未撤销、未过期、访问门槛与提取码校验）
            var (shareLink, _, shareErr) = await EvaluateShareAccessGateAsync(shareToken);
            hasValidShareContext = shareErr == null
                && shareLink != null
                && shareLink.StoreId == store.Id
                && (shareLink.EntryId == null || shareLink.EntryId == entryId);
        }

        var canRead = isOwner || store.IsPublic || hasValidShareContext;
        if (!canRead)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档条目不存在"));

        // 写权限只给 owner 和公开库登录用户；分享访客仅可读评论气泡，不能写入。
        var canCreate = isOwner || (currentUser != null && store.IsPublic);

        var comments = await _db.DocumentInlineComments
            .Find(c => c.EntryId == entryId)
            .SortBy(c => c.CreatedAt)
            .ToListAsync();

        // isOwner + viewerUserId 供前端按「作者或库主」逐条判定删除权限：
        // 公开库里 canCreate 对任意登录用户为 true，但删除只允许作者/库主，前端不能拿 canCreate 当 canDelete（Codex P2）
        return Ok(ApiResponse<object>.Ok(new { items = comments, canCreate, isOwner, viewerUserId = currentUser }));
    }

    /// <summary>删除划词评论</summary>
    [HttpDelete("inline-comments/{commentId}")]
    public async Task<IActionResult> DeleteInlineComment(string commentId)
    {
        var userId = GetUserId();
        var comment = await _db.DocumentInlineComments.Find(c => c.Id == commentId).FirstOrDefaultAsync();
        if (comment == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "评论不存在"));

        // 仅作者或 store owner 可删
        var store = await _db.DocumentStores.Find(s => s.Id == comment.StoreId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "评论不存在"));

        if (comment.AuthorUserId != userId && store.OwnerId != userId)
            return StatusCode(403, ApiResponse<object>.Fail("FORBIDDEN", "无权删除此评论"));

        await _db.DocumentInlineComments.DeleteOneAsync(c => c.Id == commentId);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>
    /// 读取知识库最近的划词/全文评论（按时间倒序聚合整库），供验收智能体回读用户在验收文档上的批注。
    /// 鉴权走类级 [Authorize] + [AdminController(document-store.read)]；AgentApiKey 持
    /// document-store:read（或 write，write ⊇ read）即可调用。仅返回调用方可读的库
    /// （owner / 公开 / 团队 / 项目 / 产品成员）的评论，避免越权枚举。
    /// </summary>
    /// <param name="storeId">知识库 ID</param>
    /// <param name="since">仅返回此 ISO-8601 时间之后创建的评论（可选，用于增量轮询）</param>
    /// <param name="limit">返回上限（1-200，默认 50）</param>
    [HttpGet("stores/{storeId}/recent-comments")]
    public async Task<IActionResult> ListRecentStoreComments(string storeId, [FromQuery] string? since = null, [FromQuery] int limit = 50)
    {
        var userId = GetUserId();
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync();
        if (store == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        var myTeamIds = await _teams.GetMyTeamIdsAsync(userId);
        if (!await CanReadStoreAsync(store, userId, myTeamIds))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "知识库不存在"));

        limit = Math.Clamp(limit, 1, 200);

        // 先限定正常条目再分页，不能让保留的评论泄露回收正文，也不能挤占有效结果。
        var activeEntryIds = await _db.DocumentEntries.Find(e => e.StoreId == storeId).Project(e => e.Id).ToListAsync();
        var filter = Builders<DocumentInlineComment>.Filter.Eq(c => c.StoreId, storeId)
            & Builders<DocumentInlineComment>.Filter.In(c => c.EntryId, activeEntryIds);
        if (!string.IsNullOrWhiteSpace(since)
            && DateTime.TryParse(since, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.RoundtripKind, out var sinceUtc))
        {
            filter = Builders<DocumentInlineComment>.Filter.And(
                filter,
                Builders<DocumentInlineComment>.Filter.Gt(c => c.CreatedAt, sinceUtc.ToUniversalTime()));
        }

        var comments = await _db.DocumentInlineComments
            .Find(filter)
            .SortByDescending(c => c.CreatedAt)
            .Limit(limit)
            .ToListAsync();

        // 一次性查出涉及的 entry 标题，避免 N+1
        var entryIds = comments.Select(c => c.EntryId).Distinct().ToList();
        var entries = entryIds.Count == 0
            ? new List<DocumentEntry>()
            : await _db.DocumentEntries.Find(e => entryIds.Contains(e.Id)).ToListAsync();
        var titleMap = entries.ToDictionary(e => e.Id, e => e.Title);

        var items = comments.Where(c => titleMap.ContainsKey(c.EntryId)).Select(c => new
        {
            id = c.Id,
            entryId = c.EntryId,
            entryTitle = titleMap.TryGetValue(c.EntryId, out var t) ? t : null,
            isWholeDocument = c.IsWholeDocument,
            // 锚点原文（被批注的那段文字）；全文评论为空
            selectedText = c.SelectedText,
            content = c.Content,
            authorUserId = c.AuthorUserId,
            authorDisplayName = c.AuthorDisplayName,
            // 头像文件名快照：与 per-entry inline-comments 返回的完整实体对齐，
            // 让 read_comments.py 等 store 级轮询也能拿到头像（Bugbot Medium）
            authorAvatar = c.AuthorAvatar,
            status = c.Status,
            createdAt = c.CreatedAt,
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new
        {
            storeId,
            storeName = store.Name,
            count = items.Count,
            items,
        }));
    }

    private static string ComputeSha256(string content)
        => EntryContentWriteService.ComputeSha256(content);
}

// ─────────────────────────────────────────────
// Request DTOs
// ─────────────────────────────────────────────

public class CreateDocumentStoreRequest
{
    public string Name { get; set; } = string.Empty;
    public string? Description { get; set; }
    public string? AppKey { get; set; }
    public List<string>? Tags { get; set; }
    public bool IsPublic { get; set; }
    /// <summary>知识库模板键（如 acceptance-report-v2）。非空时写入条目按模板校验。</summary>
    public string? TemplateKey { get; set; }
}

public class UpdateDocumentStoreRequest
{
    public string? Name { get; set; }
    public string? Description { get; set; }
    public List<string>? Tags { get; set; }
    public bool? IsPublic { get; set; }
    /// <summary>知识库模板键（传空字符串可清除约束）。</summary>
    public string? TemplateKey { get; set; }
    /// <summary>用户自定义 tag 颜色映射（null=不变；空字典=清空）</summary>
    public Dictionary<string, string>? TagColors { get; set; }
    /// <summary>可管理的分类清单（null=不变；空列表=清空）</summary>
    public List<string>? Categories { get; set; }
    /// <summary>文档默认排序方式（null=不变；服务端持久化，详见 DocumentStore.DefaultSortMode）</summary>
    public string? DefaultSortMode { get; set; }
}

public class SetStoreTeamsRequest
{
    /// <summary>知识库要分享到的团队 ID 列表（空表示取消所有团队分享）</summary>
    public List<string>? TeamIds { get; set; }
}

public class AddDocumentEntryRequest
{
    public string? ParentId { get; set; }
    public string? DocumentId { get; set; }
    public string? AttachmentId { get; set; }
    public string Title { get; set; } = string.Empty;
    public string? Summary { get; set; }
    public string? SourceType { get; set; }
    public string? ContentType { get; set; }
    public long FileSize { get; set; }
    public List<string>? Tags { get; set; }
    public string? Category { get; set; }
    public Dictionary<string, string>? Metadata { get; set; }
}

public class CreateDocStoreFolderRequest
{
    public string Name { get; set; } = string.Empty;
    public string? ParentId { get; set; }
}

// ── 跨环境同步 bundle（design.acceptance.kb.md §5.C）──

public class ImportStoreBundle
{
    public int Version { get; set; }
    public ImportStoreMeta? Store { get; set; }
    public List<ImportEntry>? Entries { get; set; }
}

public class ImportStoreMeta
{
    public string Name { get; set; } = string.Empty;
    public string? Description { get; set; }
    public List<string>? Tags { get; set; }
    public bool IsPublic { get; set; }
    public string? TemplateKey { get; set; }
    public string? CoverImageUrl { get; set; }
    public Dictionary<string, string>? TagColors { get; set; }
}

public class ImportEntry
{
    /// <summary>源环境的 entry id（仅用于重建文件夹层级映射，不直接复用）</summary>
    public string ExportId { get; set; } = string.Empty;
    public string? ParentExportId { get; set; }
    public bool IsFolder { get; set; }
    public string Title { get; set; } = string.Empty;
    public string? Summary { get; set; }
    public string? SourceType { get; set; }
    public string? ContentType { get; set; }
    public long FileSize { get; set; }
    public List<string>? Tags { get; set; }
    public Dictionary<string, string>? Metadata { get; set; }
    public string? Content { get; set; }
    public bool BinarySkipped { get; set; }
}

public class UpdateDocumentEntryRequest
{
    public string? Title { get; set; }
    public string? Summary { get; set; }
    public List<string>? Tags { get; set; }
    /// <summary>分类（传空字符串=清除分类；null=不变）</summary>
    public string? Category { get; set; }
    public Dictionary<string, string>? Metadata { get; set; }
    /// <summary>关联的产品版本 ID 列表（产品知识库专用；传空数组=清空关联；null=不变）</summary>
    public List<string>? VersionIds { get; set; }
    /// <summary>内容 MIME 类型（格式纠错：text/markdown ↔ text/html；null=不变）</summary>
    public string? ContentType { get; set; }
    /// <summary>目录手动排序值（拖拽排序写入；null=不变）</summary>
    public double? SortOrder { get; set; }
}

public class AddSubscriptionRequest
{
    public string Title { get; set; } = string.Empty;
    public string? Description { get; set; }
    public string SourceUrl { get; set; } = string.Empty;
    public int? SyncIntervalMinutes { get; set; }
    public List<string>? Tags { get; set; }
}

public class AddGitHubSubscriptionRequest
{
    public string GithubUrl { get; set; } = string.Empty;
    public string? Title { get; set; }
    public int? SyncIntervalMinutes { get; set; }
    public List<string>? Tags { get; set; }
    public string? IncludeGlob { get; set; }
}

public class AddGitHubBatchSubscriptionRequest
{
    public string Owner { get; set; } = string.Empty;
    public string Repo { get; set; } = string.Empty;
    public string? Branch { get; set; }
    public List<GitHubDirectorySelection>? Directories { get; set; }
    public string? IncludeGlob { get; set; }
    public List<string>? Tags { get; set; }
    public int? SyncIntervalMinutes { get; set; }
}

public class GitHubDirectorySelection
{
    /// <summary>仓库内目录路径；空串表示仓库根目录。</summary>
    public string Path { get; set; } = string.Empty;
    public string? Title { get; set; }
}

public class UpdateSubscriptionRequest
{
    /// <summary>是否暂停订阅（null 表示不修改）</summary>
    public bool? IsPaused { get; set; }

    /// <summary>新的同步间隔（分钟，null 表示不修改）</summary>
    public int? SyncIntervalMinutes { get; set; }
}

public class TranscribeStyleRequest
{
    /// <summary>整理方式 key（general/meeting/interview/todo/custom，SSOT：TranscribeStyleRegistry）</summary>
    public string? StyleKey { get; set; }

    /// <summary>补充背景（可选，如"参会人：张三、李四"），仅帮助理解，不参与编造</summary>
    public string? StyleContext { get; set; }

    /// <summary>自定义整理要求（styleKey == custom 时必填）</summary>
    public string? CustomPrompt { get; set; }
}

public class StartRecordingUploadRequest
{
    /// <summary>录音文件名，必须包含可识别的音频扩展名</summary>
    public string FileName { get; set; } = string.Empty;

    /// <summary>浏览器录音 MIME，服务端会结合文件扩展名兜底推断</summary>
    public string MimeType { get; set; } = "audio/webm";
}

public class UpdateTranscribeTranscriptRequest
{
    /// <summary>用户校对后的完整转录原文</summary>
    public string TranscriptText { get; set; } = string.Empty;
}

public class ReprocessRequest
{
    /// <summary>模板 key（summary / minutes / blog / notes / custom）</summary>
    public string TemplateKey { get; set; } = string.Empty;

    /// <summary>自定义提示词（templateKey == custom 时必填）</summary>
    public string? CustomPrompt { get; set; }
}

public class ReprocessChatRequest
{
    /// <summary>已有 Run id；空表示新建会话</summary>
    public string? RunId { get; set; }

    /// <summary>user 消息内容（非空）</summary>
    public string Content { get; set; } = string.Empty;

    /// <summary>若由模板 chip 触发，记录所选模板 key（仅首条消息生效，决定 system prompt）</summary>
    public string? TemplateKey { get; set; }
}

public class SelectionRewriteRequest
{
    /// <summary>用户划选的原文片段（非空，≤12000 字符）</summary>
    public string SelectedText { get; set; } = string.Empty;

    /// <summary>选区前文（前端 useContentSelection 截取的短上下文，服务端定位成功后会换成更宽的窗口）</summary>
    public string? ContextBefore { get; set; }

    /// <summary>选区后文（同上）</summary>
    public string? ContextAfter { get; set; }

    /// <summary>选区起点在正文中的字符偏移提示（-1 表示前端未能精确定位）</summary>
    public int StartOffset { get; set; } = -1;

    /// <summary>选区终点偏移提示</summary>
    public int EndOffset { get; set; } = -1;

    /// <summary>DOM 选区前同文出现次数（0-based 序号）。同文多处出现时 offset/context 恒指向第一处，只有它能指认用户真正选的是第几处；-1 表示未知</summary>
    public int OccurrenceIndex { get; set; } = -1;

    /// <summary>DOM 全文同文出现总数（与正文统计交叉校验用）；-1 表示未知</summary>
    public int OccurrenceTotal { get; set; } = -1;

    /// <summary>改写动作 key（polish/concise/expand/formal/fix 或 custom）</summary>
    public string ActionKey { get; set; } = string.Empty;

    /// <summary>actionKey=custom 时的自定义改写指令</summary>
    public string? Instruction { get; set; }
}

/// <summary>覆盖式保存智能体抽屉对话。三个字段都是前端拥有形状的 JSON，后端不解析。</summary>
public class SaveConversationRequest
{
    /// <summary>sanitized ChatMessage[] 的 JSON 字符串</summary>
    public string? MessagesJson { get; set; }

    /// <summary>mini 面板「已生成未插入」图片数组的 JSON 字符串</summary>
    public string? PendingImagesJson { get; set; }

    /// <summary>当前选中智能体引用的 JSON 字符串（可空）</summary>
    public string? ActiveRefJson { get; set; }
}

public class ReprocessApplyRequest
{
    /// <summary>要写回的 assistant 消息序号</summary>
    public int MessageSeq { get; set; }

    /// <summary>replace / append / new</summary>
    public string Mode { get; set; } = string.Empty;

    /// <summary>mode=new 时的标题（可选，默认 "{源标题}-AI 再加工.md"）</summary>
    public string? Title { get; set; }
}

public class ApplyContentRequest
{
    /// <summary>replace / append / new</summary>
    public string Mode { get; set; } = string.Empty;

    /// <summary>要写回的正文（必填）</summary>
    public string Content { get; set; } = string.Empty;

    /// <summary>mode=new 时的标题（可选）</summary>
    public string? Title { get; set; }

    /// <summary>mode=new 时的目标目录（可选）。为空则落在源文档同目录。必须是同库的文件夹条目。</summary>
    public string? ParentId { get; set; }
}

public class CreateReprocessAgentRequest
{
    /// <summary>智能体展示名（必填，≤30 字）</summary>
    public string Label { get; set; } = string.Empty;

    /// <summary>简短描述（可选，≤200 字）</summary>
    public string? Description { get; set; }

    /// <summary>system prompt（必填，≤8000 字）</summary>
    public string SystemPrompt { get; set; } = string.Empty;
}

public class SetPrimaryEntryRequest
{
    /// <summary>文档条目 ID，null 或空表示清除主文档</summary>
    public string? EntryId { get; set; }
}

public class TogglePinRequest
{
    /// <summary>文档条目 ID</summary>
    public string EntryId { get; set; } = string.Empty;

    /// <summary>true=置顶, false=取消置顶</summary>
    public bool Pin { get; set; }
}

public class MoveEntryRequest
{
    /// <summary>目标文件夹 ID，null 或空表示移到根级</summary>
    public string? ParentId { get; set; }
}

public class UpdateEntryContentRequest
{
    public DocumentChangeRange? TextRange { get; set; }
    public DateTime? ExpectedUpdatedAt { get; set; }
    /// <summary>文档内容（Markdown / 纯文本 / 富文本 HTML）</summary>
    public string Content { get; set; } = string.Empty;
    /// <summary>可选：同时更新条目的 contentType（如富文本编辑后置为 text/html）；null=不变</summary>
    public string? ContentType { get; set; }
    /// <summary>一次性知识库传输资产：正文可用 {{IMG:name}} 引用；后端上传并重写为正式图链</summary>
    public List<DocumentStoreInlineAssetRequest>? Assets { get; set; }
    /// <summary>可选资产域；不传由知识库统一归到 assets/img</summary>
    public string? AssetDomain { get; set; }
}

public class CreativePublishEntryRequest
{
    /// <summary>poster / tutorial / copy-html / page</summary>
    public string? Kind { get; set; } = "poster";

    /// <summary>用户额外创意要求。</summary>
    public string? Instruction { get; set; }
}

public class DocumentStoreInlineAssetRequest
{
    public string Name { get; set; } = string.Empty;
    public string? Caption { get; set; }
    public string? Mime { get; set; }
    public string? Base64 { get; set; }
    public string? FileName { get; set; }
    public string? ExtensionHint { get; set; }
}

public class CreateShareLinkRequest
{
    /// <summary>分享标题（可选，自定义对外展示名）</summary>
    public string? Title { get; set; }

    /// <summary>分享描述（可选）</summary>
    public string? Description { get; set; }

    /// <summary>过期天数（0 表示永不过期）</summary>
    public int ExpiresInDays { get; set; }

    /// <summary>单篇文档分享：DocumentEntry.Id；不传 = 分享整个知识库</summary>
    public string? EntryId { get; set; }

    /// <summary>访问门槛：public（默认）/ authenticated（仅登录可见）/ team（仅所属共享团队可见）</summary>
    public string? AccessLevel { get; set; }

    /// <summary>可选提取码（4–32 字符；服务端仅存盐值哈希，绝不明文落库）</summary>
    public string? AccessCode { get; set; }

    /// <summary>复用更新既有分享链时是否清除原有提取码</summary>
    public bool ClearAccessCode { get; set; }

    /// <summary>是否允许访客下载原始文件（缺省 true）</summary>
    public bool? AllowDownload { get; set; }

    /// <summary>
    /// 是否同时分配数字短链 /s/{seq}。默认 false —— 数字短链全局自增、可被从 1 逐个枚举，
    /// 只有用户主动要才给（与网页托管 2026-06-11 的按需懒分配同口径）。
    /// 对外访问用不可枚举的 /s/lib/{token} 长链即可，不依赖 short_links。
    /// </summary>
    public bool AllocateShortLink { get; set; }
}

public class LogViewRequest
{
    /// <summary>匿名访客 session token（匿名访问时由前端生成存 sessionStorage）</summary>
    public string? AnonSessionToken { get; set; }
}

public class LeaveViewRequest
{
    /// <summary>停留时长（毫秒，前端用 Date.now() 差值计算）</summary>
    public long DurationMs { get; set; }
}

public class CreateInlineCommentRequest
{
    /// <summary>被选中的原文片段</summary>
    public string SelectedText { get; set; } = string.Empty;

    /// <summary>选中片段前的上下文（约 50 字符）</summary>
    public string? ContextBefore { get; set; }

    /// <summary>选中片段后的上下文（约 50 字符）</summary>
    public string? ContextAfter { get; set; }

    /// <summary>起始字符偏移量</summary>
    public int StartOffset { get; set; }

    /// <summary>结束字符偏移量</summary>
    public int EndOffset { get; set; }

    /// <summary>评论内容</summary>
    public string Content { get; set; } = string.Empty;
}
