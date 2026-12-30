using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>知识驱动设计任务的统一入口。首版开放网页生成，HTML PPT 通过既有专用链路关联。</summary>
[ApiController]
[Route("api/design-artifacts")]
[Authorize]
[AdminController("web-pages", AdminPermissionCatalog.WebPagesRead, WritePermission = AdminPermissionCatalog.WebPagesWrite)]
public sealed partial class DesignArtifactsController : ControllerBase
{
    private static readonly TimeSpan RunTtl = TimeSpan.FromHours(24);
    private const int MaxInlineInstructionChars = 4000;
    private static readonly HashSet<string> ExportableRuntimeFailureCodes = new(StringComparer.Ordinal)
    {
        "design_output_invalid",
        "design_output_missing",
        "design_output_quality_rejected",
        "design_browser_quality_rejected",
        "design_output_too_large",
        "open_design_contract_mismatch",
        "open_design_execution_failed",
        "open_design_not_ready",
        "open_design_run_failed",
        OpenDesignFailureMessage.NoRouteCode,
        OpenDesignFailureMessage.GatewayResponseCode,
        OpenDesignFailureMessage.ResourceCode,
        "open_design_run_cancelled",
        "workspace_restart_unverified",
        "workspace_restart_identity_changed",
        "cds_session_lost",
        "agent_session_interrupted_by_cds_restart",
        "open_design_run_timeout",
        "workspace_commit_invalid_response",
        "workspace_container_start_failed",
        "workspace_egress_unavailable",
        "workspace_output_validation_failed",
        "workspace_package_hash_mismatch",
        "workspace_package_invalid",
        "workspace_runtime_unavailable",
        "workspace_session_not_found",
        "workspace_transfer_invalid",
    };
    /// <summary>
    /// 公开生成流放行的事件名。worker 产出的事件必须出现在这里才会推给前端，漏一个就是
    /// 「事件发了、前端永远收不到」的静默断链——`model` 就这么漏过一次（Codex P1，2026-09-15）。
    /// 守卫：DesignArtifactStreamEventContractTests 扫 worker 真正 append 的事件名逐一比对。
    /// </summary>
    internal static readonly HashSet<string> PublicGenerationStreamEvents = new(StringComparer.Ordinal)
    {
        "phase",
        "model",
        "thinking",
        "delta",
        "preview",
        "done",
        "error",
        "cancelled",
    };
    private readonly MongoDbContext _db;
    private readonly IRunEventStore _events;
    private readonly IRunQueue _queue;
    private readonly IDesignArtifactProviderCatalog _providers;
    private readonly IDesignKnowledgeSnapshotResolver _knowledgeSnapshots;
    private readonly IDesignArtifactCancellationCoordinator _cancellation;
    private readonly LlmGatewayDataContext _gatewayDb;
    private readonly IConfiguration _configuration;
    private readonly IHostedSiteService _sites;
    private readonly ILogger<DesignArtifactsController>? _logger;
    private readonly IDesignGenerationSettingsService? _generationSettings;
    private readonly IPersonalStyleDerivationService? _styleDerivation;
    private readonly IModelResolver? _modelResolver;
    private readonly EmergenceWorkService? _emergenceWorks;

    public DesignArtifactsController(
        MongoDbContext db,
        IRunEventStore events,
        IRunQueue queue,
        IDesignArtifactProviderCatalog providers,
        IDesignKnowledgeSnapshotResolver knowledgeSnapshots,
        LlmGatewayDataContext gatewayDb,
        IDesignArtifactCancellationCoordinator cancellation,
        IConfiguration configuration,
        IHostedSiteService sites,
        ILogger<DesignArtifactsController>? logger = null,
        IDesignGenerationSettingsService? generationSettings = null,
        IPersonalStyleDerivationService? styleDerivation = null,
        IModelResolver? modelResolver = null,
        EmergenceWorkService? emergenceWorks = null)
    {
        _db = db;
        _events = events;
        _queue = queue;
        _providers = providers;
        _knowledgeSnapshots = knowledgeSnapshots;
        _gatewayDb = gatewayDb;
        _cancellation = cancellation;
        _configuration = configuration;
        _sites = sites;
        _logger = logger;
        _generationSettings = generationSettings;
        _styleDerivation = styleDerivation;
        _modelResolver = modelResolver;
        _emergenceWorks = emergenceWorks;
    }

    [HttpGet("model-options")]
    public async Task<IActionResult> ModelOptions([FromQuery] string operation, CancellationToken ct)
    {
        if (operation is not (DesignArtifactOperations.Generate or DesignArtifactOperations.Edit))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "任务类型只能是 generate 或 edit"));
        var items = _modelResolver is null
            ? []
            : await DesignArtifactModelSelection.ListWebPageModelsAsync(_modelResolver, operation, ct);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    [HttpGet("runtime-capabilities")]
    public async Task<IActionResult> RuntimeCapabilities()
    {
        var runtimes = (await _providers.ListAsync(this.GetRequiredUserId(), HttpContext?.RequestAborted ?? CancellationToken.None))
            .Where(item => item.ArtifactTypes.Contains(DesignArtifactTypes.WebPage, StringComparer.Ordinal))
            .ToList();
        return Ok(ApiResponse<object>.Ok(new
        {
            defaultRuntime = WebPageDesignRuntimePolicy.RequiredRuntime,
            codeFilmEnabled = CodeFilmEnabled(),
            runtimes = runtimes.Select(ToPublicCapability).ToList(),
        }));
    }

    [HttpGet("information-delivery/templates")]
    public IActionResult InformationDeliveryTemplateCatalog() =>
        Ok(ApiResponse<object>.Ok(new { templates = InformationDeliveryTemplates.All }));

    [HttpGet("information-delivery/requests/{requestId:guid}")]
    public async Task<IActionResult> FindInformationDeliveryRequest(Guid requestId, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var run = await FindDeliveryRequestAsync(userId, requestId, ct);
        return Ok(ApiResponse<object?>.Ok(run == null ? null : new { runId = run.Id }));
    }

    /// <summary>
    /// 在创建设计任务前读取知识来源的当前权威哈希。响应不返回正文；创建 Run 时仍会二次读取并校验。
    /// </summary>
    /// <summary>
    /// 本部署最近 30 天网页生成的真实耗时（按执行器 × 产物类型分组的 P50 / P95），
    /// 以及首次预览、最长静止间隔、恢复、二十四小时内发布、分享和浏览器质量聚合。
    /// 口径见 <see cref="DesignArtifactTimingStats"/>。
    /// 只返回聚合数字，不含任何任务正文或用户标识。前端据此给出「预计约 X 分钟」，
    /// 样本不足 estimateMinSamples 时前端退回经验值并明说数据在积累。
    /// </summary>
    [HttpGet("timing-stats")]
    public async Task<IActionResult> TimingStats(CancellationToken ct)
    {
        var result = await DesignArtifactTimingStats.QueryAsync(_db, DateTime.UtcNow, ct);
        return Ok(ApiResponse<object>.Ok(result));
    }

    [HttpPost("knowledge-references/resolve")]
    public async Task<IActionResult> ResolveKnowledgeReferences(
        [FromBody] ResolveDesignKnowledgeReferencesRequest request)
    {
        IReadOnlyList<DesignKnowledgeSnapshot> snapshots;
        try
        {
            snapshots = await _knowledgeSnapshots.ResolveAsync(
                this.GetRequiredUserId(),
                (request.KnowledgeReferences ?? new List<DesignKnowledgeReferenceRequest>())
                    .Select(reference => new DesignKnowledgeReferenceIdentity(
                        reference.EntryId ?? string.Empty,
                        reference.StoreId ?? string.Empty))
                    .ToList(),
                CancellationToken.None);
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return ex.Code == ErrorCodes.NOT_FOUND
                ? NotFound(ApiResponse<object>.Fail(ex.Code, ex.Message))
                : BadRequest(ApiResponse<object>.Fail(ex.Code, ex.Message));
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            items = snapshots.Select(snapshot => new
            {
                snapshot.EntryId,
                snapshot.StoreId,
                snapshot.StoreName,
                snapshot.Title,
                snapshot.ContentHash,
            }),
        }));
    }

    private async Task<IActionResult?> DeliveryOriginErrorAsync(string? storeId, string userId, CancellationToken ct)
    {
        if (!AdminPermissionMiddleware.HasVerifiedPermission(HttpContext, AdminPermissionCatalog.DocumentStoreWrite))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "需要知识库写权限才能继续信息传递任务"));
        if (string.IsNullOrWhiteSpace(storeId) || storeId.Length > 128 || storeId != storeId.Trim())
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请从有写权限的知识库进入信息传递"));
        var store = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
        if (store == null || !await _knowledgeSnapshots.CanWriteDeliveryStoreAsync(userId, store, ct))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "文档空间不存在或当前账号无权写入"));
        if (store.IsPublic)
            return Conflict(ApiResponse<object>.Fail("DELIVERY_PUBLIC_STORE", "请在非公开知识库中创建和归档成品"));
        return null;
    }

    [HttpPost("runs")]
    public Task<IActionResult> CreateRun([FromBody] CreateDesignArtifactRunRequest request) =>
        CreateRunCoreAsync(request);

    private async Task<IActionResult> CreateRunCoreAsync(
        CreateDesignArtifactRunRequest request, QuickCreationInput? quickCreation = null,
        List<DesignReferenceImage>? quickImages = null, DesignArtifactDesignDirection? quickDirection = null,
        string? retryOfRunId = null, DesignArtifactRun? resumeFilm = null, int? retryFilmScene = null,
        List<QuickCreationRunNote>? quickCreationNotes = null, string? emergenceWorkId = null)
    {
        var userId = this.GetRequiredUserId();
        var taskPermitId = TaskExecutionContext.Current?.PermitId;
        if (quickCreation != null && string.IsNullOrWhiteSpace(taskPermitId))
            throw new TaskExecutionAdmissionException("TASK_EXECUTION_NOT_ADMITTED",
                "任务未能取得执行许可，稿件仍保留，请重新提交。");
        var protectedOverrides = DesignArtifactRequestAuthorityGuard.FindProtectedOverrides(
            request.AdditionalProperties?.Keys);
        if (protectedOverrides.Count > 0)
        {
            _logger?.LogWarning(
                "Rejected design-artifact runtime authority override. userId={UserId} fields={Fields}",
                userId,
                string.Join(',', protectedOverrides));
            return BadRequest(ApiResponse<object>.Fail(
                DesignArtifactRequestAuthorityGuard.ErrorCode,
                "运行时模型、网关地址和审计归属由 MAP 统一配置，请移除覆盖字段后重试"));
        }
        var isCodeFilm = request.ArtifactType == DesignArtifactTypes.CodeFilm;
        var authorFocus = isCodeFilm ? request.Instruction ?? string.Empty : (request.Instruction ?? string.Empty).Trim();
        var isDelivery = request.DeliveryTemplateId != null || request.DeliveryTemplateVersion != null
            || request.DeliveryRequestId != null || request.DeliveryMediaFormats != null || request.DeliveryOriginStoreId != null;
        if (isDelivery && (quickCreation != null || isCodeFilm || !string.IsNullOrWhiteSpace(request.EmergenceWorkId)
            || !string.IsNullOrWhiteSpace(request.ReferenceSiteId)))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请从信息传递入口独立选择模板和资料"));
        if (isDelivery && request.AttachmentIds is not { Count: > 0 } && request.KnowledgeReferences is not { Count: > 0 })
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请先上传资料或引用知识库文档"));
        var deliveryTemplate = isDelivery
            ? InformationDeliveryTemplates.Find(request.DeliveryTemplateId, request.DeliveryTemplateVersion)
            : null;
        if (isDelivery && deliveryTemplate == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "模板版本已变更，请重新选择平台模板"));
        if (isDelivery && await DeliveryOriginErrorAsync(request.DeliveryOriginStoreId, userId, HttpContext.RequestAborted) is { } denied)
            return denied;
        var deliveryFormats = request.DeliveryMediaFormats?.Distinct().Order().ToList();
        if (deliveryFormats?.Any(format => format is not ("audio" or "video")) == true)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "不支持所选的讲解格式"));
        if (string.IsNullOrWhiteSpace(authorFocus) && deliveryTemplate == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请用两句话说明网页用途和期望效果"));
        if (authorFocus.Length > MaxInlineInstructionChars)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "设计要求不能超过 4000 个字符"));
        if (isDelivery && !string.IsNullOrWhiteSpace(request.DestinationTeamId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请在成品就绪后选择交付范围"));
        var deliveryRequestId = Guid.Empty;
        if (isDelivery && (!Guid.TryParseExact(request.DeliveryRequestId, "D", out deliveryRequestId)
                           || deliveryRequestId == Guid.Empty))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "缺少有效的任务请求编号"));
        var instruction = deliveryTemplate?.BuildInstructions(authorFocus) ?? authorFocus;
        if (isCodeFilm && quickCreation == null && (!LegacyCodeFilmEnabled() || request.AttachmentIds?.Count != 1
                || !string.IsNullOrWhiteSpace(request.DestinationTeamId)
                || !string.IsNullOrWhiteSpace(request.ReferenceSiteId)
                || !string.IsNullOrWhiteSpace(request.StyleId)
                || !string.IsNullOrWhiteSpace(request.DesignSystemId)
                || request.KnowledgeReferences is { Count: > 0 }))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                "请在 CDS 影片隔离分支提交一份 Markdown 原文"));
        if (!isCodeFilm && !string.Equals(request.ArtifactType, DesignArtifactTypes.WebPage, StringComparison.OrdinalIgnoreCase))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "当前统一入口只支持生成网页，HTML PPT 请从对应工作台生成"));

        // 目标空间在这一刻就定下来：用户还在场，权限不通过可以当场告诉他。等到建站时才校验，
        // 用户多半已经走了，剩下的只有「静默落回个人空间」这一种结局。
        var destinationTeamId = TrimOptional(request.DestinationTeamId, 64);
        if (destinationTeamId != null
            && !await _sites.CanPublishIntoTeamAsync(userId, destinationTeamId, CancellationToken.None))
        {
            return StatusCode(403, ApiResponse<object>.Fail(
                ErrorCodes.PERMISSION_DENIED, "你在该团队是只读或非成员角色，无法把生成的网页放进这个空间"));
        }

        EmergenceWork? emergenceWork = null;
        DesignUploadedSource? emergenceSource = null;
        if (!isCodeFilm && quickCreation == null && TrimOptional(request.EmergenceWorkId, 64) is { } webWorkId)
        {
            if (_emergenceWorks == null) return Conflict(ApiResponse<object>.Fail("EMERGENCE_UNAVAILABLE", "暂时接不住从涌现带来的内容，请稍后再试"));
            try { (emergenceWork, emergenceSource) = await _emergenceWorks.PrepareAsync(webWorkId, userId, EmergenceWorkKind.Web); }
            catch (EmergenceWorkException ex) { return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message)); }
            // 同一条方向的网页只有一张：已经在做或做好了，就回到那一次
            if (await _emergenceWorks.CurrentRunAsync(emergenceWork.Id) is { } current
                && await _db.DesignArtifactRuns.Find(x => x.Id == current.Id && x.UserId == userId).FirstOrDefaultAsync(CancellationToken.None) is { } existing)
            {
                var siteId = existing.ArtifactSiteId ?? existing.ProducedArtifactSiteId;
                if (existing.Status != RunStatuses.Done || siteId != null
                    && await _db.HostedSites.CountDocumentsAsync(x => x.Id == siteId, cancellationToken: CancellationToken.None) > 0)
                    return Accepted(ApiResponse<object>.Ok(ToDto(existing)));
            }
            instruction = EmergenceHandoff.Instruction(emergenceWork, instruction);
        }

        var deliveryId = isDelivery ? DeliveryRunId(userId, deliveryRequestId) : null;
        var deliveryFingerprint = isDelivery
            ? DeliveryHash(new
            {
                request.DeliveryTemplateId, request.DeliveryTemplateVersion, authorFocus, request.Title, request.DeliveryOriginStoreId, request.ModelOptionId,
                request.StyleId, request.DesignSystemId,
                MediaFormats = deliveryFormats,
                References = request.KnowledgeReferences ?? new List<DesignKnowledgeReferenceRequest>(),
                Attachments = request.AttachmentIds ?? new List<string>(),
            })
            : null;
        if (isDelivery)
        {
            var existing = await FindDeliveryRequestAsync(userId, deliveryRequestId, HttpContext.RequestAborted);
            if (existing != null) return ReplayedDelivery(existing, userId, deliveryFingerprint);
        }

        var runtimeDecision = WebPageDesignRuntimePolicy.ResolveForNewRun(request.Runtime);
        var runtime = runtimeDecision.Runtime;
        if (runtimeDecision.ClientOverrideIgnored)
        {
            _logger?.LogWarning(
                "网页生成任务忽略了旧客户端提交的执行器选择，统一使用 OpenDesign。userId={UserId} operation={Operation}",
                userId,
                DesignArtifactOperations.Generate);
        }
        // A refresh during admission must stop the old delivery request. After insert, the
        // durable run and its queue hand-off remain independent of the browser connection.
        var admission = isDelivery ? HttpContext.RequestAborted : CancellationToken.None;
        var capability = await _providers.FindAsync(userId, runtime, admission);
        if (capability == null)
            return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY", "设计服务未配置，请联系管理员检查部署状态"));
        if (!capability.ArtifactTypes.Contains(DesignArtifactTypes.WebPage, StringComparer.Ordinal)
            || !capability.Operations.Contains(DesignArtifactOperations.Generate, StringComparer.Ordinal))
            return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY", "设计服务暂不支持生成网页"));
        if (!capability.Enabled)
            return Conflict(ApiResponse<object>.Fail(
                "RUNTIME_NOT_READY",
                capability.Reason ?? "设计服务尚未部署并通过健康检查，请稍后重试"));

        var references = request.KnowledgeReferences ?? new List<DesignKnowledgeReferenceRequest>();
        List<DesignUploadedSource> uploadedSources;
        DesignArtifactDesignDirection? designDirection = quickDirection;
        try
        {
            uploadedSources = await DesignRunInputAttachments.ResolveSourcesAsync(
                _db, userId, request.AttachmentIds, admission, quickCreation: quickCreation != null);
            if (isCodeFilm && quickCreation == null)
            {
                if (uploadedSources.Count != 1
                    || !Path.GetExtension(uploadedSources[0].FileName).Equals(".md", StringComparison.OrdinalIgnoreCase))
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请上传一份 Markdown 原文"));
            }
            else if (!string.IsNullOrWhiteSpace(request.ReferenceSiteId))
            {
                if (!string.IsNullOrWhiteSpace(request.StyleId) || !string.IsNullOrWhiteSpace(request.DesignSystemId))
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "参考网页和其他风格只能选一种"));
                if (_styleDerivation == null || _generationSettings == null)
                    return Conflict(ApiResponse<object>.Fail("REFERENCE_STYLE_UNAVAILABLE", "暂时无法读取网页样式，请稍后重试或选择另一种风格"));
                var draft = await _styleDerivation.DeriveAsync(userId, request.ReferenceSiteId, null, CancellationToken.None);
                if (draft.ReferenceVisualHtml == null)
                    return Conflict(ApiResponse<object>.Fail("REFERENCE_STYLE_UNAVAILABLE", "这张网页暂时无法量取首屏样式，请换一张参考网页"));
                designDirection = await _generationSettings.FreezeReferenceSiteAsync(draft, CancellationToken.None);
            }
            else if (!string.IsNullOrWhiteSpace(request.StyleId) && !string.IsNullOrWhiteSpace(request.DesignSystemId))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "风格只能选一种，请重新选择"));
            else if (_generationSettings != null && quickCreation == null)
                designDirection = await _generationSettings.FreezeForRunAsync(
                    userId, request.StyleId, request.DesignSystemId, CancellationToken.None);
        }
        catch (DesignRunInputException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        catch (DesignGenerationSettingsException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        catch (PersonalDesignStyleException ex)
        {
            // 提取异常可能包含存储诊断。只向用户返回恢复动作。
            _logger?.LogInformation("Reference style could not be derived: {Code}", ex.Code);
            return BadRequest(ApiResponse<object>.Fail("REFERENCE_SITE_STYLE_UNAVAILABLE", "无法提取这张网页的样式，请选择另一张你创建的 HTML 网页"));
        }
        if (emergenceSource != null) uploadedSources.Insert(0, emergenceSource);
        if (references.Count == 0 && uploadedSources.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请至少选择一篇知识或上传一个文件作为网页内容来源"));
        if (references.Count > 3)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "首版一次最多引用 3 篇知识"));
        IReadOnlyList<DesignKnowledgeSnapshot> snapshots;
        DesignKnowledgeOriginalSnapshot? originals = null;
        try
        {
            var identities = references.Select(reference => new DesignKnowledgeReferenceIdentity(
                    reference.EntryId ?? string.Empty,
                    reference.StoreId ?? string.Empty,
                    reference.ContentHash)).ToList();
            if (identities.Count == 0) snapshots = Array.Empty<DesignKnowledgeSnapshot>();
            else
            {
                var workspace = await _knowledgeSnapshots.ResolveWorkspaceForRunAsync(userId, identities, admission);
                snapshots = workspace.KnowledgeReferences;
                originals = workspace.Originals;
            }
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return KnowledgeReferenceFailure(ex);
        }

        // A session rebuilds its outstanding questions from the frozen documents
        // and the latest author decisions on each turn. Do not persist a stale list.
        var deliverySessions = isDelivery && OpenDesignTransportResolver.Resolve(_configuration).Transport == OpenDesignTransport.CdsSession;
        if (deliveryTemplate != null && !deliverySessions)
            instruction += InformationDeliveryBoundaries.Instruction(new DesignArtifactRun
            {
                DeliveryTemplateId = deliveryTemplate.Id, KnowledgeReferences = snapshots.ToList(), UploadedSources = uploadedSources,
            });
        var sourceSurface = quickCreation != null ? DesignArtifactSourceSurfaces.QuickCreation
            : isDelivery || string.Equals(request.SourceSurface, DesignArtifactSourceSurfaces.KnowledgeBase, StringComparison.OrdinalIgnoreCase)
            ? DesignArtifactSourceSurfaces.KnowledgeBase
            : DesignArtifactSourceSurfaces.WebHosting;
        // 从方向来的：编号由「第几次做」算出来，两个页面同时点开始也只会建一次
        var runId = emergenceWork == null ? deliveryId ?? Guid.NewGuid().ToString("N")
            : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"emergence-web:{emergenceWork.Id}:"
                + await _db.DesignArtifactRuns.CountDocumentsAsync(x => x.EmergenceWorkId == emergenceWork.Id, cancellationToken: CancellationToken.None))))
                .ToLowerInvariant()[..32];
        var createdAt = DateTime.UtcNow;
        DesignArtifactLlmRequestPolicy requestPolicy;
        try
        {
            // 兼容管理员旧对照入口，记录实际运行的高推理档，不再请求退役型号。
            if (quickCreation?.FilmComparison == "legacy-high") quickCreation.FilmComparison = "native-high";
            var filmComparison = quickCreation?.FilmComparison;
            var configuredModel = quickCreation == null ? null : QuickCreationModel();
            requestPolicy = PolicyForNewAttempt(resumeFilm?.LlmRequestPolicy, quickCreation: quickCreation != null)
                ?? await DesignArtifactModelSelection.CaptureForWebPageAsync(_configuration,
                _modelResolver, request.ModelOptionId, DesignArtifactOperations.Generate, admission,
                configuredDefault: configuredModel, quickCreation: quickCreation != null);
            var filmReasoningEffort = filmComparison switch
            {
                "native-high" => "high",
                not null => null,
                _ => _configuration["DesignRuntime:OpenDesign:CodeFilmReasoningEffort"],
            };
            if (isCodeFilm && resumeFilm?.LlmRequestPolicy == null && filmReasoningEffort is { Length: > 0 } effort)
            {
                if (effort is not ("low" or "medium" or "high"))
                    throw new InvalidOperationException("代码视频推理档位须为 low、medium 或 high");
                requestPolicy.ReasoningMode = "effort";
                requestPolicy.ReasoningEffort = effort;
            }
        }
        catch (DesignArtifactModelUnavailableException ex)
        {
            return Conflict(ApiResponse<object>.Fail(DesignArtifactModelUnavailableException.Code,
                quickCreation == null ? ex.Message
                    : "快速创作的模型暂不可用，任务尚未开始。请联系管理员核对模型线路和权限，恢复后可用原稿重试。"));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail("DESIGN_MODEL_POLICY_INVALID", ex.Message));
        }
        var run = new DesignArtifactRun
        {
            TaskPermitId = taskPermitId,
            Id = runId,
            DeploymentSlug = DeploymentScope.Current,
            UserId = userId,
            Status = RunStatuses.Queued,
            ArtifactType = isCodeFilm ? DesignArtifactTypes.CodeFilm : DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate,
            SourceSurface = sourceSurface,
            DeliveryTemplateId = deliveryTemplate?.Id,
            DeliveryTemplateVersion = deliveryTemplate?.Version,
            DeliverySessionContainers = deliverySessions,
            DeliveryOriginStoreId = isDelivery ? TrimOptional(request.DeliveryOriginStoreId, 128) : null,
            DeliveryRequestFingerprint = deliveryFingerprint,
            DeliveryRequestScope = isDelivery ? DeploymentScope.CurrentDurable : null,
            DeliveryMediaFormats = deliveryFormats,
            DeliveryInteractiveLesson = deliverySessions && deliveryTemplate?.Id == "team-tutorial",
            DeliveryPracticeFocus = deliverySessions && deliveryTemplate?.Id == "team-tutorial",
            DestinationTeamId = destinationTeamId,
            Runtime = runtime,
            LlmRequestPolicy = requestPolicy,
            RuntimeConnectionId = capability.ConnectionId,
            Instruction = instruction,
            EmergenceWorkId = emergenceWork?.Id ?? emergenceWorkId,
            Title = TrimOptional(emergenceWork?.Title ?? request.Title, 200)
                    ?? (snapshots.Count > 0 ? snapshots[0].Title : Path.GetFileNameWithoutExtension(uploadedSources[0].FileName)),
            KnowledgeReferences = snapshots.ToList(),
            KnowledgeOriginals = originals,
            UploadedSources = uploadedSources.Count > 0 ? uploadedSources : null,
            ReferenceImages = quickImages,
            QuickCreation = quickCreation,
            QuickCreationNotes = quickCreationNotes ?? [],
            RetryOfRunId = retryOfRunId,
            ResumeFilmFromRunId = resumeFilm?.Id,
            RetryFilmSceneIndex = retryFilmScene,
            CodeFilmRuntimeSlot = resumeFilm?.CodeFilmRuntimeSlot,
            DesignDirection = designDirection,
            InputAuthority = snapshots.Count > 0 || uploadedSources.Count > 0
                ? DesignArtifactInputAuthorities.MixedUserAndServerKnowledge
                : DesignArtifactInputAuthorities.UserSupplied,
            UserSuppliedContentHash = System.Convert.ToHexString(
                SHA256.HashData(Encoding.UTF8.GetBytes(instruction))).ToLowerInvariant(),
            Progress = 2,
            PhaseCode = DesignArtifactPhaseCodes.Queued,
            Phase = isCodeFilm ? "影片生成任务已进入队列" : "网页生成任务已进入队列",
            FirstVisibleFeedbackAt = createdAt,
            LastProgressAt = createdAt,
            CreatedAt = createdAt,
            UpdatedAt = createdAt,
        };
        if (!isCodeFilm)
        {
            DesignArtifactBriefFactory.Freeze(run, currentHtml: null);
            WebPageDesignArtifactLifecycleAdapter.InitializeNewRun(run, capability, currentHtml: null);
        }
        // MongoDB 的 16 MiB 上限也适用于后续写入。按实际序列化体积检查，
        // 预留后续写入的预览、阶段状态和结果元数据，避免生成成功却无法保存。
        const long maxInitialRunBytes = 14L * 1024 * 1024;
        if ((quickCreation != null || isDelivery) && run.ToBson().LongLength > maxInitialRunBytes)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
                "这次稿件打包后超出任务存储容量，请减少文件体积后再提交"));
        admission.ThrowIfCancellationRequested();
        try { await _db.DesignArtifactRuns.InsertOneAsync(run, cancellationToken: CancellationToken.None); }
        catch (MongoWriteException ex) when (emergenceWork != null && ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        { return Accepted(ApiResponse<object>.Ok(ToDto(await _db.DesignArtifactRuns.Find(x => x.Id == runId).SingleAsync(CancellationToken.None)))); }
        catch (MongoWriteException ex) when (isDelivery && ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            var existing = await FindDeliveryRequestAsync(userId, deliveryRequestId, CancellationToken.None);
            if (existing == null) throw;
            return ReplayedDelivery(existing, userId, deliveryFingerprint);
        }

        var meta = new RunMeta
        {
            TaskPermitId = run.TaskPermitId,
            RunId = runId,
            Kind = RunKinds.DesignArtifact,
            Status = RunStatuses.Queued,
            CreatedByUserId = userId,
            CreatedAt = DateTime.UtcNow,
            InputJson = JsonSerializer.Serialize(new { sourceSurface }),
        };
        try
        {
            await _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await _events.AppendEventAsync(
                RunKinds.DesignArtifact,
                runId,
                "phase",
                new { phaseCode = run.PhaseCode, progress = 2, message = run.Phase },
                RunTtl,
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "设计任务 Redis 兼容投影暂不可用 runId={RunId}", runId);
        }
        try
        {
            await _queue.EnqueueAsync(OpenDesignTransportResolver.QueueForRun(run, OpenDesignTransportResolver.CodeFilmSlots(_configuration),
                OpenDesignTransportResolver.DeliveryReplicas(_configuration).Count > 0), runId, CancellationToken.None);
        }
        catch (Exception ex)
        {
            // Mongo queued 记录是权威入队意图，恢复器会重试；客户端仍拿到唯一 runId，避免未知副作用后重建任务。
            _logger?.LogWarning(ex, "设计任务即时入队失败，等待 Mongo 恢复器重试 runId={RunId}", runId);
        }
        return Accepted(ApiResponse<object>.Ok(quickCreation == null ? ToDto(run) : await ToQuickRunAsync(run, CancellationToken.None)));
    }

    private static string DeliveryHash<T>(T input) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(input))).ToLowerInvariant();

    // An HTTP receipt belongs to the author and branch. Worker claims still use
    // the exact revision recorded in DeploymentSlug when the run was admitted.
    internal static string DeliveryRunId(string userId, Guid requestId) =>
        ScopedDeliveryRunId(DeploymentScope.CurrentDurable, userId, requestId);

    private static string ScopedDeliveryRunId(string? scope, string userId, Guid requestId) =>
        DeliveryHash(new { Scope = scope, User = userId, Request = requestId })[..32];

    private async Task<DesignArtifactRun?> FindDeliveryRequestAsync(string userId, Guid requestId, CancellationToken ct)
    {
        var id = DeliveryRunId(userId, requestId);
        var branch = DeploymentScope.CurrentDurable;
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == id && item.UserId == userId && item.DeliveryTemplateId != null, ct);
        if (run != null)
            return IsWebGenerationRetryScope(run.DeploymentSlug, DeploymentScope.Current, branch) ? run : null;
        if (branch == null) return null;

        // Older submissions stored only a revision-derived id, not the request GUID.
        // Recompute it for this author's revisions without loading their files or
        // transferring ownership of any old task to the new worker.
        var prefix = branch + "::revision::";
        var scopes = await _db.DesignArtifactRuns.Aggregate()
            .Match(item => item.UserId == userId && item.DeliveryTemplateId != null && item.DeliveryRequestScope != branch
                && item.DeploymentSlug != null && item.DeploymentSlug.StartsWith(prefix))
            .Group(item => item.DeliveryRequestScope ?? item.DeploymentSlug, group => new { Scope = group.Key })
            .ToListAsync(ct);
        var keys = scopes.Where(row => row.Scope?.StartsWith(prefix, StringComparison.Ordinal) == true)
            .Select(row => ScopedDeliveryRunId(row.Scope, userId, requestId)).ToArray();
        if (keys.Length == 0) return null;
        var legacy = await _db.DesignArtifactRuns.Find(item => item.UserId == userId && item.DeliveryTemplateId != null
            && keys.Contains(item.Id) && item.DeploymentSlug != null && item.DeploymentSlug.StartsWith(prefix)).FirstOrDefaultAsync(ct);
        return legacy != null && legacy.Id == ScopedDeliveryRunId(legacy.DeliveryRequestScope ?? legacy.DeploymentSlug, userId, requestId)
            ? legacy : null;
    }

    private IActionResult ReplayedDelivery(DesignArtifactRun existing, string userId, string? fingerprint) =>
        IsWebGenerationRetryScope(existing.DeploymentSlug, DeploymentScope.Current, DeploymentScope.CurrentDurable)
            && existing.UserId == userId
            && existing.DeliveryTemplateId != null && existing.DeliveryRequestFingerprint == fingerprint
            ? Accepted(ApiResponse<object>.Ok(ToDto(existing)))
            : Conflict(ApiResponse<object>.Fail("DELIVERY_REQUEST_CONFLICT", "这次请求的资料或模板已变更，请重新开始任务"));

    [HttpGet("runs")]
    public async Task<IActionResult> ListOpenDesignRuns([FromQuery] string? runId, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var scope = DeploymentScope.CurrentDurable;
        var filters = Builders<DesignArtifactRun>.Filter;
        var deployment = filters.Eq(run => run.DeploymentSlug, scope);
        if (scope != null)
            deployment |= filters.Regex(run => run.DeploymentSlug, "^" + System.Text.RegularExpressions.Regex.Escape(scope + "::revision::"));

        var ownerScope = deployment & filters.Eq(run => run.UserId, userId)
            & filters.Eq(run => run.Runtime, DesignArtifactRuntimes.OpenDesign);
        var runs = await _db.DesignArtifactRuns.Find(ownerScope)
            .SortByDescending(run => run.CreatedAt).ThenByDescending(run => run.Id)
            .Limit(40).Project(OpenDesignRunProjection).ToListAsync(ct);
        var selected = runs.FirstOrDefault(run => run.RunId == runId);
        if (selected == null && !string.IsNullOrWhiteSpace(runId) && runId.Length <= 128)
            selected = await _db.DesignArtifactRuns.Find(ownerScope & filters.Eq(run => run.Id, runId))
                .Project(OpenDesignRunProjection).FirstOrDefaultAsync(ct);
        return Ok(ApiResponse<object>.Ok(new { items = runs, selected }));
    }

    private static readonly System.Linq.Expressions.Expression<Func<DesignArtifactRun, OpenDesignRunOverview>> OpenDesignRunProjection =
        run => new OpenDesignRunOverview(
            run.Id, run.Title, run.Operation, run.SourceSurface, run.Status, run.Phase, run.PhaseCode,
            run.CreatedAt, run.LastProgressAt, run.FirstPreviewAt, run.CompletedAt,
            run.ResolvedModel, run.ResolvedPlatform, run.ProducedArtifactSiteId, run.DeliveryOriginStoreId,
            run.DeliveryArchive == null || run.DeliveryArchive.ArtifactId == null || run.DeliveryArchive.ArtifactId == ""
                ? null : run.DeliveryArchive.StoreId,
            run.RuntimeFailure == null ? run.LifecycleFailureCode : run.RuntimeFailure.Code,
            run.DeliveryTemplateId != null, run.WorkspaceRef == null ? null : run.WorkspaceRef.WorkspaceId,
            run.DeploymentSlug, run.DeliveryRuntimeSessionId, run.DeliveryRuntimeExecutions, run.DeliveryWaitingSince,
            run.Status == RunStatuses.Error ? run.Error : null,
            run.DeliveryCheckpoint == null ? null : run.DeliveryCheckpoint.PackageSha256,
            run.DeliveryWorkspaceRestart == null ? null : run.DeliveryWorkspaceRestart.At);

    private sealed record OpenDesignRunOverview(
        string RunId, string? Title, string Operation, string SourceSurface, string Status, string Phase, string PhaseCode,
        DateTime CreatedAt, DateTime? LastProgressAt, DateTime? FirstPreviewAt, DateTime? CompletedAt,
        string? ResolvedModel, string? ResolvedPlatform, string? ProducedArtifactSiteId, string? DeliveryOriginStoreId,
        string? DeliveryStoreId, string? FailureCode, bool HasDeliveryWorkspace, string? WorkspaceId, string? DeploymentScope,
        string? DeliveryRuntimeSessionId, List<InformationDeliveryRuntimeExecution>? DeliveryRuntimeExecutions,
        DateTime? DeliveryWaitingSince, string? Error, string? DeliveryCheckpointHash, DateTime? DeliveryWorkspaceRestartedAt);

    /// <summary>
    /// 从服务端发现当前用户的活动或可重开任务。客户端显式请求时，也可返回最近一条
    /// 可重试的网页生成失败 Run，或带最后预览的结构化失败 Run。浏览器存储只作加速，
    /// 换标签页、设备或禁用 sessionStorage 也能找回同一条 Run。
    /// </summary>
    [HttpGet("runs/active")]
    public async Task<IActionResult> GetActiveRun(
        [FromQuery] string? operation = null,
        [FromQuery] string? targetSiteId = null,
        [FromQuery] bool includeLatestFailed = false)
    {
        var userId = this.GetRequiredUserId();
        var normalizedOperation = operation?.Trim().ToLowerInvariant();
        if (normalizedOperation is not (null or DesignArtifactOperations.Generate or DesignArtifactOperations.Edit))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "任务类型只能是 generate 或 edit"));
        var normalizedSiteId = TrimOptional(targetSiteId, 128);
        if (normalizedOperation == DesignArtifactOperations.Edit && normalizedSiteId == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "查找修改任务时必须提供站点编号"));

        var filter = Builders<DesignArtifactRun>.Filter.Eq(item => item.UserId, userId)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.ArtifactType, DesignArtifactTypes.WebPage)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.Runtime, DesignArtifactRuntimes.OpenDesign)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.DeliveryTemplateId, null)
                     & Builders<DesignArtifactRun>.Filter.Ne(item => item.SourceSurface, DesignArtifactSourceSurfaces.Workflow);
        if (normalizedOperation != null)
            filter &= Builders<DesignArtifactRun>.Filter.Eq(item => item.Operation, normalizedOperation);
        if (normalizedSiteId != null)
            filter &= Builders<DesignArtifactRun>.Filter.Eq(item => item.TargetSiteId, normalizedSiteId);
        var currentScope = DeploymentScope.Current;
        var currentFilter = Builders<DesignArtifactRun>.Filter.Eq(item => item.DeploymentSlug, currentScope);
        var candidates = await _db.DesignArtifactRuns.Find(filter & currentFilter)
            .SortByDescending(item => item.CreatedAt)
            .Limit(20)
            .ToListAsync(CancellationToken.None);
        var run = candidates.FirstOrDefault(item => item.Status is RunStatuses.Queued or RunStatuses.Running or RunStatuses.Committing);
        if (run == null && candidates.FirstOrDefault() is { } latest && IsRestartableInterrupted(latest))
            run = latest;
        if (run == null && includeLatestFailed)
        {
            var latestFailed = candidates.FirstOrDefault();
            // 旧版本的终态失败可读，活动任务的发现和认领仍按当前提交隔离。
            if (normalizedOperation == DesignArtifactOperations.Generate && DeploymentScope.CurrentDurable is { } durableScope)
                latestFailed = await _db.DesignArtifactRuns.Find(filter & DesignArtifactTimingStats.ScopeFilter(durableScope))
                    .SortByDescending(item => item.CreatedAt)
                    .FirstOrDefaultAsync(CancellationToken.None);
            if (latestFailed != null && (IsRestartableWebGenerationFailure(latestFailed) || IsViewableFailedRun(latestFailed)))
                run = latestFailed;
        }
        return Ok(ApiResponse<object?>.Ok(run == null ? null : ToDto(run)));
    }

    /// <summary>
    /// 终态失败不能冒充活动任务；仅在客户端明确请求时，允许找回最近一条带真实预览和
    /// 结构化失败事实的 Run，用于展示最后成果与诚实的恢复动作。
    /// </summary>
    internal static bool IsViewableFailedRun(DesignArtifactRun run) =>
        run.Status == RunStatuses.Error
        && run.RuntimeFailure != null
        && !string.IsNullOrWhiteSpace(run.RuntimeFailure.Code)
        && !string.IsNullOrWhiteSpace(run.LatestPreviewHtml)
        && run.LatestPreviewRevision.HasValue;

    /// <summary>
    /// 使用失败任务或作者尚未归档的成品创建独立版本。幂等键决定新 runId，
    /// 重复点击只返回同一条新任务；原 Run 的中断原因保持不变。
    /// </summary>
    [HttpPost("runs/{runId}/restart")]
    public async Task<IActionResult> RestartRun(
        string runId,
        [FromBody] RestartDesignArtifactRunRequest request)
    {
        var userId = this.GetRequiredUserId();
        var source = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == userId,
            CancellationToken.None);
        if (source == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));
        var isDelivery = source.DeliveryTemplateId != null;
        if (isDelivery && await DeliveryOriginErrorAsync(source.DeliveryOriginStoreId, userId, HttpContext.RequestAborted) is { } denied)
            return denied;
        if (source.SourceSurface == DesignArtifactSourceSurfaces.Workflow)
            return Conflict(ApiResponse<object>.Fail("WORKFLOW_RESTART_REQUIRES_NODE",
                "请回到原工作流，重新运行对应节点；原输入和报告仍然保留"));
        var isWebGeneration = source.ArtifactType == DesignArtifactTypes.WebPage
            && source.Operation == DesignArtifactOperations.Generate;
        var isInterruptedRestart = IsRestartableInterrupted(source)
            && (!isWebGeneration || IsWebGenerationRetryScope(source.DeploymentSlug, DeploymentScope.Current, DeploymentScope.CurrentDurable));
        var review = request.Correction != null || request.ResultHash != null;
        var note = request.Correction?.Trim() ?? string.Empty;
        var canRestart = review
            ? isDelivery && isWebGeneration && source.Runtime == DesignArtifactRuntimes.OpenDesign
                && source.SourceSurface == DesignArtifactSourceSurfaces.KnowledgeBase
                && IsWebGenerationRetryScope(source.DeploymentSlug, DeploymentScope.Current, DeploymentScope.CurrentDurable)
                && DeliveryReview.CanRevise(source, request.ResultHash, note)
            : isInterruptedRestart || IsRestartableWebGenerationFailure(source);
        var existingReviewOnly = review && isDelivery && source.DeliveryArchive != null
            && source.Status == RunStatuses.Done && source.WorkspaceResultSha256 == request.ResultHash
            && !string.IsNullOrEmpty(request.ResultHash) && note.Length is > 0 and <= 1000
            && IsWebGenerationRetryScope(source.DeploymentSlug, DeploymentScope.Current, DeploymentScope.CurrentDurable);
        if (!existingReviewOnly && (!canRestart || (isDelivery && source.DeliveryArchive != null)))
            return Conflict(ApiResponse<object>.Fail(
                "DESIGN_ARTIFACT_NOT_RESTARTABLE",
                "这条任务无法用原资料重试，请回到工作台重新发起"));
        var key = request.IdempotencyKey?.Trim() ?? string.Empty;
        if (key.Length is < 8 or > 128 || key.Any(char.IsControl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "重开请求缺少有效的幂等键"));
        var keyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        var deterministicId = Convert.ToHexString(SHA256.HashData(
                Encoding.UTF8.GetBytes($"{source.Id}:{keyHash}")))
            .ToLowerInvariant()[..32];
        var existing = await _db.DesignArtifactRuns.Find(item => item.Id == deterministicId).FirstOrDefaultAsync(CancellationToken.None);
        if (existing != null)
        {
            if (existing.UserId != userId || existing.RestartedFromRunId != source.Id
                || existing.RestartIdempotencyKeyHash != keyHash
                || (review && !DeliveryReview.Matches(source, existing, deterministicId, note)))
                return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_RESTART_CONFLICT", "重开请求冲突，请刷新后重试"));
            return Accepted(ApiResponse<object>.Ok(ToDto(existing)));
        }

        if (existingReviewOnly)
            return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_NOT_RESTARTABLE", "确认版已经归档，无法继续修订"));

        if (isDelivery)
        {
            try
            {
                if (source.KnowledgeOriginals?.References.Any(item => item.File != null) == true)
                    await _knowledgeSnapshots.ReadWorkspaceOriginalsAsync(userId, source.KnowledgeReferences,
                        source.KnowledgeOriginals, CancellationToken.None);
                else if (source.KnowledgeReferences.Count > 0)
                    await _knowledgeSnapshots.ResolveForRunAsync(userId, source.KnowledgeReferences.Select(item =>
                        new DesignKnowledgeReferenceIdentity(item.EntryId, item.StoreId ?? string.Empty, item.ContentHash)).ToList(), CancellationToken.None);
                if (source.UploadedSources?.Count > 0)
                    await DesignRunInputAttachments.ResolveSourcesAsync(_db, userId,
                        source.UploadedSources.Select(item => item.AttachmentId).ToList(), CancellationToken.None);
            }
            catch (DesignKnowledgeSnapshotException ex) { return KnowledgeReferenceFailure(ex); }
            catch (DesignRunInputException ex)
            {
                return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_RESTART_INPUT_MISSING", ex.Message));
            }
        }

        var capability = await _providers.FindAsync(userId, DesignArtifactRuntimes.OpenDesign, CancellationToken.None);
        if (capability == null || !capability.Enabled
            || !capability.ArtifactTypes.Contains(source.ArtifactType, StringComparer.Ordinal)
            || !capability.Operations.Contains(source.Operation, StringComparer.Ordinal))
            return Conflict(ApiResponse<object>.Fail(
                "RUNTIME_NOT_READY",
                capability?.Reason ?? "设计服务尚未恢复，冻结输入已保留，请稍后再重开"));

        if (isWebGeneration)
        {
            if (source.DestinationTeamId is { } teamId
                && !await _sites.CanPublishIntoTeamAsync(userId, teamId, CancellationToken.None))
                return StatusCode(403, ApiResponse<object>.Fail(
                    ErrorCodes.PERMISSION_DENIED, "你已无法在原团队空间保存网页，请选择其他有权限的空间重新生成"));
            try
            {
                // 校验当前访问权限和资料版本，实际重试仍使用原任务已冻结的内容。
                if (source.KnowledgeReferences.Count > 0)
                    await _knowledgeSnapshots.ResolveForRunAsync(userId, source.KnowledgeReferences.Select(reference =>
                        new DesignKnowledgeReferenceIdentity(reference.EntryId, reference.StoreId ?? string.Empty, reference.ContentHash))
                        .ToList(), CancellationToken.None);
            }
            catch (DesignKnowledgeSnapshotException ex)
            {
                return KnowledgeReferenceFailure(ex);
            }
        }

        string? currentHtml = null;
        if (source.Operation == DesignArtifactOperations.Edit)
        {
            if (string.IsNullOrWhiteSpace(source.TargetSiteId))
                return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_RESTART_INPUT_MISSING", "原修改任务缺少目标站点，无法重开"));
            try
            {
                currentHtml = (await _sites.GetEditableEntryHtmlAsync(
                    source.TargetSiteId,
                    userId,
                    CancellationToken.None)).Html;
            }
            catch (Exception ex) when (ex is KeyNotFoundException or InvalidOperationException)
            {
                return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_RESTART_INPUT_MISSING", "原页面已不可用，无法按冻结要求重开"));
            }
            var currentHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
                    DesignArtifactWorkspaceContract.NormalizeCurrentHtmlForRemoteEditing(currentHtml))))
                .ToLowerInvariant();
            if (string.IsNullOrWhiteSpace(source.VersionBoundary?.BaseContentHash)
                || !string.Equals(source.VersionBoundary.BaseContentHash, currentHash, StringComparison.Ordinal))
                return Conflict(ApiResponse<object>.Fail(
                    "DESIGN_ARTIFACT_RESTART_INPUT_CHANGED",
                    "原页面已发生变化，不能冒充上次冻结输入重开；请从当前页面重新发起修改"));
        }

        var now = DateTime.UtcNow;
        DesignArtifactRun restarted;
        try
        {
            restarted = CloneForRestart(source, capability, deterministicId, keyHash, now);
            if (review) DeliveryReview.Append(source, restarted, deterministicId, note, now);
            if (isDelivery)
            {
                restarted.DeliverySessionContainers = OpenDesignTransportResolver.Resolve(_configuration).Transport == OpenDesignTransport.CdsSession;
                restarted.DeliveryInteractiveLesson = restarted.DeliverySessionContainers && restarted.DeliveryTemplateId == "team-tutorial";
                restarted.DeliveryPracticeFocus = restarted.DeliveryInteractiveLesson;
            }
        }
        catch (DesignArtifactModelUnavailableException ex)
        {
            return Conflict(ApiResponse<object>.Fail(DesignArtifactModelUnavailableException.Code, ex.Message));
        }
        WebPageDesignArtifactLifecycleAdapter.InitializeNewRun(restarted, capability, currentHtml);
        try
        {
            await _db.DesignArtifactRuns.InsertOneAsync(restarted, cancellationToken: CancellationToken.None);
        }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            existing = await _db.DesignArtifactRuns.Find(item => item.Id == deterministicId).FirstOrDefaultAsync(CancellationToken.None);
            if (existing == null || existing.UserId != userId || existing.RestartedFromRunId != source.Id
                || existing.RestartIdempotencyKeyHash != keyHash
                || (review && !DeliveryReview.Matches(source, existing, deterministicId, note)))
                return Conflict(ApiResponse<object>.Fail("DESIGN_ARTIFACT_RESTART_CONFLICT", "重开请求冲突，请刷新后重试"));
            return Accepted(ApiResponse<object>.Ok(ToDto(existing)));
        }

        var meta = new RunMeta
        {
            TaskPermitId = restarted.TaskPermitId,
            RunId = restarted.Id,
            Kind = RunKinds.DesignArtifact,
            Status = RunStatuses.Queued,
            CreatedByUserId = userId,
            CreatedAt = restarted.CreatedAt,
            InputJson = JsonSerializer.Serialize(new { restartedFromRunId = source.Id }),
        };
        try
        {
            await _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await _events.AppendEventAsync(
                RunKinds.DesignArtifact,
                restarted.Id,
                "phase",
                new { phaseCode = restarted.PhaseCode, progress = restarted.Progress, message = restarted.Phase },
                RunTtl,
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "重开设计任务的 Redis 投影暂不可用 runId={RunId}", restarted.Id);
        }
        try
        {
            await _queue.EnqueueAsync(OpenDesignTransportResolver.QueueForRun(restarted, OpenDesignTransportResolver.CodeFilmSlots(_configuration),
                OpenDesignTransportResolver.DeliveryReplicas(_configuration).Count > 0), restarted.Id, CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "重开设计任务即时入队失败，等待 Mongo 恢复器 runId={RunId}", restarted.Id);
        }
        return Accepted(ApiResponse<object>.Ok(ToDto(restarted)));
    }

    [HttpGet("runs/{runId}")]
    public async Task<IActionResult> GetRun(string runId)
    {
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            x => x.Id == runId && x.UserId == this.GetRequiredUserId(), CancellationToken.None);
        if (run == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));
        // 老任务只保留了通用错误码。只用本任务最后一个工作区的末次原生错误补充显示，不回写历史。
        var ct = HttpContext.RequestAborted;
        var busy = false;
        if (run.Status == RunStatuses.Error && run.DeliverySessionContainers && run.DeliveryTemplateId != null
            && run.Runtime == DesignArtifactRuntimes.OpenDesign && run.PhaseCode == DesignArtifactPhaseCodes.CollectingArtifact
            && run.LifecycleFailureCode == WebPageDesignArtifactLifecycleAdapter.ExecutionFailureCode
            && run.RuntimeFailure?.Code == WebPageDesignArtifactLifecycleAdapter.ExecutionFailureCode
            && !string.IsNullOrWhiteSpace(run.DeliveryRuntimeSessionId)
            && run.DeliveryRuntimeExecutions?.LastOrDefault() is { } execution
            && !string.IsNullOrWhiteSpace(execution.CdsSessionId))
        {
            var lastError = await _db.InfraAgentEvents
                .Find(e => e.SessionId == run.DeliveryRuntimeSessionId && e.TraceId == run.Id && e.Type == InfraAgentEventTypes.Error)
                .SortByDescending(e => e.Seq).FirstOrDefaultAsync(ct);
            busy = lastError?.CdsSeq > 0 && lastError.CdsSourceSessionId == execution.CdsSessionId
                && RuntimeEventFailureCode(lastError.PayloadJson) == OpenDesignFailureMessage.WorkspaceBusyCode;
        }
        return Ok(ApiResponse<object>.Ok(ToDetailDto(run, await LastDesignProviderCodeAsync(run, ct), busy)));
    }

    private static bool LegacyCodeFilmEnabled() =>
        DeploymentScope.Current != null
        && Environment.GetEnvironmentVariable("VITE_GIT_BRANCH") == "codex/opendesign-sketchnote-film";

    private bool CodeFilmEnabled() => LegacyCodeFilmEnabled() || QuickCreationEnabled();

    [HttpGet("code-films")]
    public async Task<IActionResult> ListCodeFilms(CancellationToken ct)
    {
        if (!CodeFilmEnabled() || DeploymentScope.CurrentDurable is not { } branchScope) return NotFound();
        var runs = await _db.DesignArtifactRuns.Find(CodeFilmOwnerFilter(this.GetRequiredUserId(), branchScope))
            .SortByDescending(run => run.CreatedAt)
            .Limit(20)
            .ToListAsync(ct);
        return Ok(ApiResponse<object>.Ok(new { items = runs.Select(ToDto).ToList() }));
    }

    private static FilterDefinition<DesignArtifactRun> CodeFilmOwnerFilter(string userId, string? branchScope)
    {
        if (branchScope == null)
            return Builders<DesignArtifactRun>.Filter.Where(run => run.UserId == userId
                && run.ArtifactType == DesignArtifactTypes.CodeFilm && run.DeploymentSlug == null);
        var revisionPrefix = branchScope + "::revision::";
        return Builders<DesignArtifactRun>.Filter.Where(run => run.UserId == userId
            && run.ArtifactType == DesignArtifactTypes.CodeFilm
            && (run.DeploymentSlug == branchScope
                || (run.DeploymentSlug != null && run.DeploymentSlug.StartsWith(revisionPrefix))));
    }

    [HttpGet("runs/{runId}/film.mp4")]
    public async Task<IActionResult> GetCodeFilm(
        string runId,
        [FromServices] IDesignArtifactWorkspaceBroker workspace,
        [FromServices] OpenDesignServiceArtifactExecutor recovery,
        CancellationToken ct, [FromQuery] bool preview = false)
    {
        if (!CodeFilmEnabled()) return NotFound();
        var branchScope = DeploymentScope.CurrentDurable;
        var run = await _db.DesignArtifactRuns.Find(CodeFilmOwnerFilter(this.GetRequiredUserId(), branchScope)
                & Builders<DesignArtifactRun>.Filter.Eq(item => item.Id, runId))
            .FirstOrDefaultAsync(ct);
        if (run == null && QuickCreationEnabled()) run = await FindSharedQuickRunAsync(runId, ct);
        if (run?.ArtifactType != DesignArtifactTypes.CodeFilm || run.Status == RunStatuses.Cancelled) return NotFound();
        if (preview && run.QuickCreationMedia?.HasSubtitleFreePreview != true) return NotFound();
        try
        {
            var bytes = await ReadCodeFilmAsync(run, workspace, recovery, ct, preview);
            if (bytes == null) return NotFound();
            Response.Headers.CacheControl = "private, no-store";
            return File(bytes, "video/mp4", enableRangeProcessing: true);
        }
        catch (Exception error) when (IsCodeFilmReadFailure(error, ct))
        {
            _logger?.LogWarning(error, "影片取回失败 runId={RunId}", runId);
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "影片暂时无法取回，请稍后再次打开这条任务"));
        }
    }

    [HttpPost("runs/{runId}/save-film")]
    public async Task<IActionResult> SaveCodeFilm(
        string runId,
        [FromServices] IDesignArtifactWorkspaceBroker workspace,
        [FromServices] OpenDesignServiceArtifactExecutor recovery,
        CancellationToken ct)
    {
        if (!CodeFilmEnabled()) return NotFound();
        var branchScope = DeploymentScope.CurrentDurable;
        var userId = this.GetRequiredUserId();
        var run = await _db.DesignArtifactRuns.Find(CodeFilmOwnerFilter(userId, branchScope)
                & Builders<DesignArtifactRun>.Filter.Eq(item => item.Id, runId))
            .FirstOrDefaultAsync(ct);
        if (run == null || run.Status == RunStatuses.Cancelled) return NotFound();

        var sourceRef = $"code-film:{run.Id}";
        try
        {
            await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, sourceRef, ct);
            var existing = await _db.HostedSites.Find(site => site.OwnerUserId == userId && site.SourceRef == sourceRef)
                .FirstOrDefaultAsync(ct);
            if (existing != null) return Ok(ApiResponse<object>.Ok(new { siteId = existing.Id }));

            var bytes = await ReadCodeFilmAsync(run, workspace, recovery, ct);
            if (bytes == null)
                return Conflict(ApiResponse<object>.Fail("FILM_NOT_AVAILABLE", "这条任务还没有可保存的成片，请查看任务状态"));

            var title = string.IsNullOrWhiteSpace(run.Title) ? "视觉笔记" : run.Title;
            var zip = WebPagesController.BuildWrapperZip("film.mp4", bytes, ".mp4", title);
            // 客户端断线时允许这次保存收尾，重试会返回同一个站点。
            var site = await _sites.CreateFromZipAsync(userId, zip, title, null, null, [QuickCreationHostingWorker.VideoTag], "video",
                CancellationToken.None, sourceRef: sourceRef);
            return Ok(ApiResponse<object>.Ok(new { siteId = site.Id }));
        }
        catch (Exception error) when (IsCodeFilmReadFailure(error, ct) || error is TimeoutException or InvalidOperationException)
        {
            _logger?.LogWarning(error, "影片保存失败 runId={RunId}", runId);
            return StatusCode(503, ApiResponse<object>.Fail(ErrorCodes.INTERNAL_ERROR, "暂时无法保存影片，请稍后在同一任务重试"));
        }
    }

    private static bool IsCodeFilmReadFailure(Exception error, CancellationToken ct) =>
        error is HttpRequestException or InvalidDataException
        || (error is OperationCanceledException && !ct.IsCancellationRequested);

    private static async Task<byte[]?> ReadCodeFilmAsync(DesignArtifactRun run, IDesignArtifactWorkspaceBroker workspace,
        OpenDesignServiceArtifactExecutor recovery, CancellationToken ct, bool preview = false)
    {
        if (string.IsNullOrWhiteSpace(run.WorkspaceResultAssetKey))
            return preview ? null : await recovery.ReadRetainedFilmAsync(run.Id, ct, run.CodeFilmRuntimeSlot);
        var package = await workspace.ReadCommittedCodeFilmAsync(run, ct);
        var master = package.Files.SingleOrDefault(file => file.Path == "film.mp4");
        if (master == null) return null;
        if (!preview) return Convert.FromBase64String(master.ContentBase64);
        var alternate = package.Files.SingleOrDefault(file => file.Path == "film-preview.mp4");
        return alternate == null || string.Equals(alternate.Sha256, master.Sha256, StringComparison.OrdinalIgnoreCase)
            ? null : Convert.FromBase64String(alternate.ContentBase64);
    }

    [HttpGet("information-delivery/runs/{runId}/files")]
    public async Task<IActionResult> ReadDeliveryFiles(
        string runId, [FromQuery] string? path, [FromServices] IDesignArtifactWorkspaceBroker broker, CancellationToken ct,
        [FromQuery] bool checkpoint = false)
    {
        var actor = this.GetRequiredUserId();
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == actor && item.DeliveryTemplateId != null, ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "信息传递任务不存在"));

        try
        {
            await CheckDeliverySourcesAsync(run, actor, ct);
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return KnowledgeReferenceFailure(ex);
        }
        catch (DesignRunInputException)
        {
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "本任务的原上传文件已不可读取"));
        }
        Response.Headers.CacheControl = "no-store";
        if (run.DeliveryCheckpoint != null && (checkpoint
            || (run.Status != RunStatuses.Done && (run.Status != RunStatuses.Running || run.LatestPreviewHtml == null))))
        {
            var draft = await broker.ReadDeliveryCheckpointAsync(run);
            var checkpointFiles = draft.Files.Where(IsDeliveryReadableFile).ToList();
            var checkpointFile = checkpointFiles.SingleOrDefault(file => file.Path == path);
            return Ok(ApiResponse<object>.Ok(new
            {
                files = checkpointFiles.Select(file => new { file.Path, file.MediaType, draft = true }),
                content = DeliveryCourseContract.ReadableText(checkpointFile, run.DeliveryInteractiveLesson),
                checkpointHash = run.DeliveryCheckpoint.PackageSha256,
            }));
        }
        if (run.Status != RunStatuses.Done)
        {
            var drafts = run.DeliveryPreviewFiles ?? new List<InformationDeliveryPreviewFile>();
            var draftFiles = drafts.Select(file => new { path = file.Path, mediaType = "text/plain", draft = true }).ToList();
            if (run.LatestPreviewHtml != null) draftFiles.Insert(0, new { path = "index.html", mediaType = "text/html", draft = true });
            return Ok(ApiResponse<object>.Ok(new
            {
                files = draftFiles,
                content = path == "index.html" ? run.LatestPreviewHtml :
                    DeliveryCourseContract.ReadableText(path, drafts.SingleOrDefault(file => file.Path == path)?.Content, run.DeliveryInteractiveLesson),
            }));
        }

        var result = await broker.ReadDeliveryResultAsync(run);
        var files = result.Files.Where(IsDeliveryReadableFile).ToList();
        var selected = path == null ? null : files.SingleOrDefault(file => file.Path == path);
        return Ok(ApiResponse<object>.Ok(new
        {
            files = files.Select(file => new { file.Path, file.MediaType, draft = false }),
            content = DeliveryCourseContract.ReadableText(selected, run.DeliveryInteractiveLesson),
        }));
    }

    private static bool IsDeliveryReadableFile(DesignWorkspaceFile file) =>
        file.Path is "index.html" or InformationDeliveryTemplates.CoursePath;

    private async Task CheckDeliverySourcesAsync(DesignArtifactRun run, string actor, CancellationToken ct)
    {
        if (run.KnowledgeReferences.Count != 0)
            await _knowledgeSnapshots.ResolveAsync(actor, run.KnowledgeReferences.Select(source =>
                new DesignKnowledgeReferenceIdentity(source.EntryId, source.StoreId ?? string.Empty, null)).ToArray(), ct);
        if (run.UploadedSources?.Count > 0)
            await DesignRunInputAttachments.ResolveSourcesAsync(_db, actor,
                run.UploadedSources.Select(source => source.AttachmentId).ToList(), ct);
    }

    [HttpGet("information-delivery/runs/{runId}/sources")]
    public async Task<IActionResult> ReadDeliverySources(string runId, CancellationToken ct)
    {
        var actor = this.GetRequiredUserId();
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == actor && item.DeliveryTemplateId != null, ct);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "信息传递任务不存在"));
        try
        {
            await CheckDeliverySourcesAsync(run, actor, ct);
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return KnowledgeReferenceFailure(ex);
        }
        catch (DesignRunInputException)
        {
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "本任务的原上传文件已不可读取"));
        }
        Response.Headers.CacheControl = "no-store";
        return Ok(ApiResponse<object>.Ok(new
        {
            sources = run.KnowledgeReferences.Select(source => new { kind = "knowledge", source.Title, source.Content, source.ContentHash })
                .Concat((run.UploadedSources ?? new List<DesignUploadedSource>()).Select(source =>
                    new { kind = "upload", Title = source.FileName, source.Content, source.ContentHash })),
        }));
    }

    [HttpPost("information-delivery/runs/{runId}/corrections")]
    public async Task<IActionResult> AddDeliveryCorrection(
        string runId, [FromBody] InformationDeliveryCorrectionRequest request, CancellationToken ct)
    {
        var text = (request.Text ?? string.Empty).Trim();
        if (text.Length is 0 or > 1000 || request.Revision is < 0 or int.MaxValue
            || !Guid.TryParseExact(request.Id, "D", out var id) || id == Guid.Empty)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "纠正内容、编号或版本无效"));
        var user = this.GetRequiredUserId();
        var filters = Builders<DesignArtifactRun>.Filter;
        var scope = filters.Where(item => item.Id == runId && item.UserId == user && item.DeliveryTemplateId != null)
            & (filters.Eq(item => item.DeploymentSlug, DeploymentScope.Current) | HostedSiteEditRunWorker.ParkedDeliveryInThisBranch());
        var current = await _db.DesignArtifactRuns.Find(scope).SingleOrDefaultAsync(ct);
        if (current == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "信息传递任务不存在"));
        if (await DeliveryOriginErrorAsync(current.DeliveryOriginStoreId, user, ct) is { } denied) return denied;
        try { await CheckDeliverySourcesAsync(current, user, ct); }
        catch (DesignKnowledgeSnapshotException ex) { return KnowledgeReferenceFailure(ex); }
        catch (DesignRunInputException)
        {
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "本任务的原上传文件已不可读取"));
        }
        var existing = current.DeliveryCorrections?.SingleOrDefault(item => item.Id == id.ToString("D"));
        if (existing != null)
            return existing.Text == text ? Ok(ApiResponse<object>.Ok(ToDto(current)))
                : Conflict(ApiResponse<object>.Fail("DELIVERY_CORRECTION_CONFLICT", "该消息编号已用于另一条纠正"));
        if (current.DeliveryCorrectionsClosedAt != null || current.Status is not (RunStatuses.Queued or RunStatuses.Running))
            return Conflict(ApiResponse<object>.Fail("DELIVERY_CORRECTION_CLOSED", "这轮已停止接收纠正，请查看当前结果"));
        if (current.DeliveryCorrectionRevision != request.Revision)
            return Conflict(ApiResponse<object>.Fail("DELIVERY_CORRECTION_CONFLICT", "已收到其他纠正，请核对后重试"));
        // Eight outstanding messages per batch. A verified checkpoint releases capacity without losing the audit trail.
        if (current.DeliveryCorrectionRevision - current.DeliveryAppliedRevision >= 8)
            return Conflict(ApiResponse<object>.Fail("DELIVERY_CORRECTION_PENDING", "已有 8 条纠正等待应用，草稿更新后可以继续补答"));

        var correction = new InformationDeliveryCorrection(id.ToString("D"), request.Revision + 1, text, DateTime.UtcNow);
        var revision = filters.Eq(item => item.DeliveryCorrectionRevision, request.Revision);
        if (request.Revision == 0) revision |= filters.Exists(item => item.DeliveryCorrectionRevision, false);
        var active = scope & revision & filters.Eq(item => item.DeploymentSlug, current.DeploymentSlug)
            & filters.In(item => item.Status, new[] { RunStatuses.Queued, RunStatuses.Running })
            & filters.Eq(item => item.DeliveryCorrectionsClosedAt, null)
            & filters.Eq(item => item.CancelRequestedAt, null);
        var update = Builders<DesignArtifactRun>.Update.Set(item => item.DeliveryCorrectionRevision, correction.Revision)
            .Push(item => item.DeliveryCorrections, correction);
        var resumesWorkspace = current.DeliveryWaitingSince != null;
        if (current.DeliverySessionContainers)
        {
            // A reply must not consume the waiting checkpoint if its original workspace is unavailable.
            // Keep duplicate replies idempotent and allow in-flight messages during a catalogue outage.
            if (resumesWorkspace)
            {
                var runtime = await _providers.FindAsync(user, DesignArtifactRuntimes.OpenDesign, ct);
                if (runtime is not { Enabled: true, Healthy: true }
                    || string.IsNullOrWhiteSpace(current.RuntimeConnectionId)
                    || !string.Equals(runtime.ConnectionId, current.RuntimeConnectionId, StringComparison.Ordinal)
                    || !runtime.ArtifactTypes.Contains(DesignArtifactTypes.WebPage, StringComparer.Ordinal)
                    || !runtime.Operations.Contains(DesignArtifactOperations.Generate, StringComparer.Ordinal))
                    return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY",
                        "原工作区暂时无法续跑，草稿仍在等待补答。本次补答尚未发送，请保留输入，稍后重试。"));
            }
            var admission = HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>();
            var execution = await admission.AdmitAuthenticatedPaidBranchAsync(HttpContext, ct);
            active &= filters.Eq(item => item.Status, current.Status)
                & filters.Eq(item => item.DeliveryWaitingSince, current.DeliveryWaitingSince);
            if (resumesWorkspace)
            {
                active &= filters.Eq(item => item.LeaseOwnerId, null) & filters.Ne(item => item.DeliveryCheckpoint, null);
                update = Builders<DesignArtifactRun>.Update.Combine(update,
                        HostedSiteEditRunWorker.MoveToDeployment(current, DeploymentScope.Current))
                    .Set(item => item.TaskPermitId, execution.PermitId)
                    .Set(item => item.DeliveryWaitingSince, null)
                    .Set(item => item.PhaseCode, DesignArtifactPhaseCodes.Queued)
                    .Set(item => item.Phase, "作者裁定已保存，等待空闲工作区")
                    .Set(item => item.UpdatedAt, DateTime.UtcNow);
            }
            else if (current.Status == RunStatuses.Queued && current.LeaseOwnerId == null
                && current.WorkspaceInputAssetKey == null && current.WorkspaceResultAssetKey == null)
            {
                // 未认领时所有补答会进入同一个输入包。认领后或已有待复核结果时才留给下一轮。
                active &= filters.Eq(item => item.LeaseOwnerId, null) & filters.Eq(item => item.WorkspaceInputAssetKey, null)
                    & filters.Eq(item => item.WorkspaceResultAssetKey, null);
                update = update.Set(item => item.TaskPermitId, execution.PermitId)
                    .Set(item => item.DeliveryNextPermitId, null);
            }
            else
            {
                update = update.Set(item => item.DeliveryNextPermitId, execution.PermitId);
            }
        }
        var updated = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(active, update,
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, ct);
        if (updated != null)
        {
            if (resumesWorkspace)
            {
                try { await _queue.EnqueueAsync(RunKinds.DesignArtifact, runId, CancellationToken.None); }
                catch (Exception ex) { _logger?.LogWarning(ex, "已保存作者裁定，等待队列恢复 run={RunId}", runId); }
            }
            return Ok(ApiResponse<object>.Ok(ToDto(updated)));
        }
        var latest = await _db.DesignArtifactRuns.Find(scope).SingleOrDefaultAsync(ct);
        if (latest?.DeliveryCorrections?.Any(item => item.Id == correction.Id && item.Text == text) == true)
            return Ok(ApiResponse<object>.Ok(ToDto(latest)));
        return Conflict(ApiResponse<object>.Fail("DELIVERY_CORRECTION_CONFLICT", "任务已变化，请刷新后重试"));
    }

    [HttpPost("runs/{runId}/cancel")]
    public async Task<IActionResult> CancelRun(string runId)
    {
        var userId = this.GetRequiredUserId();
        // 与查询接口同一口径：只要这条任务存在就不许回「不存在」。分支重新部署后任务可能还登记在
        // 上一版 revision 名下，是接管、还是说清楚为什么不能停，交给取消协调器按作用域判（#135）。
        var generationRun = await _db.DesignArtifactRuns
            .Find(run => run.Id == runId
                         && run.UserId == userId
                         && (run.ArtifactType == DesignArtifactTypes.WebPage
                             || run.ArtifactType == DesignArtifactTypes.CodeFilm)
                         && (run.Operation == DesignArtifactOperations.Generate
                             || run.Operation == DesignArtifactOperations.Edit))
            .FirstOrDefaultAsync(CancellationToken.None);
        if (generationRun == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));

        DesignArtifactCancellationResult? cancellation;
        try
        {
            cancellation = await _cancellation.RequestAsync(runId, userId, CancellationToken.None);
        }
        catch (DesignArtifactLifecycleException ex)
            when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
        {
            return Conflict(ApiResponse<object>.Fail(
                "DESIGN_ARTIFACT_CANCEL_CONFLICT",
                "任务已经进入保存或终态，不能再取消；请刷新任务状态确认结果"));
        }
        catch (DesignArtifactCancellationConflictException)
        {
            return Conflict(ApiResponse<object>.Fail(
                "DESIGN_ARTIFACT_CANCEL_CONFLICT",
                "任务已经进入保存或终态，不能再取消；请刷新任务状态确认结果"));
        }
        catch (DesignArtifactCancellationUnavailableException ex)
        {
            return Conflict(ApiResponse<object>.Fail(ex.Code, ex.Message));
        }

        if (cancellation == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));
        await ProjectCancellationBestEffortAsync(cancellation.Run);
        return Ok(ApiResponse<object>.Ok(new
        {
            runId = cancellation.Run.Id,
            cancellation.Run.Status,
            cancelRequested = cancellation.Run.CancelRequestedAt.HasValue,
            cancellation.Changed,
        }));
    }

    /// <summary>
    /// 读取跨 adapter 的公共生命周期合同。响应只含逻辑引用、版本边界和文件元数据，
    /// 不返回指令、知识正文、事件 payload、对象存储 key 或模型配置。
    /// </summary>
    [HttpGet("runs/{runId}/contract")]
    public async Task<IActionResult> GetContract(string runId)
    {
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == this.GetRequiredUserId(), CancellationToken.None);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));

        var contractVersion = run.ContractVersion ?? DesignArtifactContractVersions.Legacy;
        if (contractVersion is not (DesignArtifactContractVersions.Legacy or DesignArtifactContractVersions.Current))
            return Conflict(ApiResponse<object>.Fail(
                DesignArtifactLifecycleErrorCodes.UnsupportedVersion,
                "不支持该设计任务合同版本"));
        var isCurrentContract = contractVersion == DesignArtifactContractVersions.Current;
        object? manifest = isCurrentContract && run.Manifest != null
            ? new
            {
                run.Manifest.SchemaVersion,
                run.Manifest.ArtifactType,
                run.Manifest.EntryFile,
                run.Manifest.SecurityProfile,
                files = run.Manifest.Files.Select(file => new
                {
                    file.Path,
                    file.ByteLength,
                    file.Sha256,
                    file.MediaType,
                }),
            }
            : null;

        return Ok(ApiResponse<object>.Ok(new
        {
            runId = run.Id,
            contractVersion,
            lifecycleVersion = isCurrentContract ? run.LifecycleVersion : 0,
            run.Status,
            run.ArtifactType,
            run.Operation,
            workspace = isCurrentContract && run.WorkspaceRef != null
                ? new
                {
                    run.WorkspaceRef.WorkspaceId,
                    run.WorkspaceRef.Kind,
                    run.WorkspaceRef.BaseRevision,
                    run.WorkspaceRef.Adapter,
                }
                : null,
            versionBoundary = isCurrentContract && run.VersionBoundary != null
                ? new
                {
                    run.VersionBoundary.BaseArtifactId,
                    run.VersionBoundary.BaseVersion,
                    run.VersionBoundary.BaseContentHash,
                    run.VersionBoundary.EntryContentHash,
                    run.VersionBoundary.CanonicalManifestHash,
                    run.VersionBoundary.PackageHash,
                    run.VersionBoundary.OutputContentHash,
                }
                : null,
            capability = isCurrentContract ? run.Capability : null,
            manifest,
            manifestPresent = isCurrentContract && manifest != null,
            manifestValidated = isCurrentContract && run.ManifestValidation != null,
            artifactReady = isCurrentContract
                            && run.Status == RunStatuses.Done
                            && run.Operation != DesignArtifactOperations.Plan
                            && manifest != null
                            && run.ManifestValidation != null,
            planReceipt = isCurrentContract && run.Operation == DesignArtifactOperations.Plan
                ? run.PlanReceipt
                : null,
            run.ParentPlanRunId,
            run.ParentPlanContentHash,
            run.ArtifactSiteId,
            run.ArtifactRevisionId,
            producedArtifactSiteId = isCurrentContract ? run.ProducedArtifactSiteId : null,
            producedArtifactRevisionId = isCurrentContract ? run.ProducedArtifactRevisionId : null,
            failureCode = isCurrentContract ? run.LifecycleFailureCode : null,
            runtimeFailure = isCurrentContract ? ToRuntimeFailureDto(run.RuntimeFailure) : null,
            run.CreatedAt,
            run.UpdatedAt,
            run.CompletedAt,
        }));
    }

    /// <summary>读取公共事件信封元数据；内部 payload 不通过该 API 导出。</summary>
    [HttpGet("runs/{runId}/contract/events")]
    public async Task<IActionResult> GetContractEvents(
        string runId,
        [FromQuery] long afterSeq = 0,
        [FromQuery] int limit = 100)
    {
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == this.GetRequiredUserId(), CancellationToken.None);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));
        if (run.ContractVersion != DesignArtifactContractVersions.Current)
            return Conflict(ApiResponse<object>.Fail(
                DesignArtifactLifecycleErrorCodes.UnsupportedVersion,
                "公共事件接口只支持 v2 合同"));

        var safeAfter = Math.Max(0, afterSeq);
        var records = run.LifecycleEvents
            .Where(item => item.Sequence > safeAfter)
            .OrderBy(item => item.Sequence)
            .Take(Math.Clamp(limit, 1, 100))
            .ToList();
        return Ok(ApiResponse<object>.Ok(new
        {
            items = records.Select(ToPublicContractEvent),
            nextSeq = records.LastOrDefault()?.Sequence ?? safeAfter,
            retentionPolicy = "lifecycle",
            truncated = false,
            firstAvailableSeq = run.LifecycleEvents.OrderBy(item => item.Sequence).FirstOrDefault()?.Sequence,
            lastAvailableSeq = run.LifecycleEventSequence,
        }));
    }

    /// <summary>
    /// 导出一条只含稳定关联标识与脱敏状态的 E4 审计证据。
    /// 任何原始错误、Provider 地址、请求正文和凭证均不得进入此响应。
    /// </summary>
    [HttpGet("runs/{runId}/evidence")]
    public async Task<IActionResult> GetEvidence(string runId)
    {
        var userId = this.GetRequiredUserId();
        var run = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == userId, CancellationToken.None);
        if (run == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "设计任务不存在"));

        var session = await _db.InfraAgentSessions
            .Find(item => item.TraceId == run.Id && item.UserId == userId)
            .SortByDescending(item => item.CreatedAt)
            .FirstOrDefaultAsync(CancellationToken.None);
        var revision = string.IsNullOrWhiteSpace(run.ArtifactRevisionId)
            ? null
            : await _db.HostedSiteRevisions
                .Find(item => item.Id == run.ArtifactRevisionId
                              && item.CreatedByUserId == userId
                              && (run.ArtifactSiteId == null || item.SiteId == run.ArtifactSiteId))
                .FirstOrDefaultAsync(CancellationToken.None);
        var relatedRollback = revision == null
            ? null
            : await _db.HostedSiteRevisions
                .Find(item => item.CreatedByUserId == userId
                              && item.SiteId == revision.SiteId
                              && item.Source == HostedSiteRevisionSources.Rollback
                              && item.RollbackTargetRevisionId == revision.Id)
                .SortByDescending(item => item.CreatedAt)
                .FirstOrDefaultAsync(CancellationToken.None);

        var llmgwAudits = await _gatewayDb.LlmRequestLogs
            .Find(item => item.RunId == run.Id
                          && item.UserId == userId
                          && item.SourceSystem == "map")
            .SortBy(item => item.StartedAt)
            .Project(item => new DesignArtifactLlmAuditEvidence(
                item.Id,
                item.RequestId,
                item.Status,
                item.StatusCode,
                item.AppCallerCode,
                item.SourceSystem,
                item.LogicalModelPublicId,
                item.StartedAt,
                item.EndedAt))
            .ToListAsync(CancellationToken.None);

        var runtimeFailure = session == null
            ? null
            : await FindSafeRuntimeFailureAsync(session.Id);
        var commitState = !string.IsNullOrWhiteSpace(run.WorkspaceResultAssetKey)
            ? "committed"
            : !string.IsNullOrWhiteSpace(run.WorkspacePendingResultAssetKey)
                ? run.WorkspacePendingResultWriteState ?? "pending"
                : "none";

        var evidence = new DesignArtifactE4Evidence(
            "map-design-artifact-evidence-v1",
            run.Id,
            session?.Id,
            session?.CdsSessionId,
            run.WorkspaceManifestSha256,
            run.ArtifactRevisionId,
            llmgwAudits.LastOrDefault()?.AuditId,
            new DesignArtifactAuthorityEvidence(
                "map",
                NormalizePublicBaseUrl(session?.ModelBaseUrl),
                session?.Model,
                llmgwAudits.Select(item => item.AppCallerCode)
                    .Where(item => !string.IsNullOrWhiteSpace(item))
                    .Distinct(StringComparer.Ordinal)
                    .ToArray()!),
            new DesignArtifactCommitEvidence(
                commitState,
                run.WorkspaceResultSha256,
                run.WorkspacePendingResultAttemptId,
                run.WorkspaceRejectedResultCleanupError != null),
            new DesignArtifactVersionEvidence(
                revision?.Id,
                revision?.Status,
                revision?.Source,
                revision?.ParentRevisionId,
                revision?.LastPublishFailureCode,
                revision?.LastPublishFailedAt,
                revision?.PublishedAt,
                relatedRollback == null
                    ? null
                    : new DesignArtifactRollbackEvidence(
                        relatedRollback.Id,
                        relatedRollback.Status,
                        relatedRollback.ParentRevisionId,
                        relatedRollback.RollbackTargetRevisionId,
                        relatedRollback.LastPublishFailureCode,
                        relatedRollback.LastPublishFailedAt,
                        relatedRollback.PublishedAt)),
            new DesignArtifactRuntimeFailureEvidence(runtimeFailure, run.Status == RunStatuses.Error),
            llmgwAudits,
            run.CreatedAt,
            DateTime.UtcNow);
        return Ok(ApiResponse<DesignArtifactE4Evidence>.Ok(evidence));
    }

    private async Task<string?> FindSafeRuntimeFailureAsync(string sessionId)
    {
        var events = await _db.InfraAgentEvents
            .Find(item => item.SessionId == sessionId && item.Type == InfraAgentEventTypes.Error)
            .SortByDescending(item => item.Seq)
            .Limit(20)
            .ToListAsync(CancellationToken.None);
        return events.Select(item => RuntimeEventFailureCode(item.PayloadJson)).FirstOrDefault(code => code != null);
    }

    internal static string? RuntimeEventFailureCode(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try
        {
            using var payload = JsonDocument.Parse(json);
            var root = payload.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("code", out var raw)
                || raw.ValueKind != JsonValueKind.String) return null;
            var code = raw.GetString();
            var diagnostic = root.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.String
                ? message.GetString() : null;
            if (OpenDesignFailureMessage.IsWorkspaceBusy(code, diagnostic))
                return OpenDesignFailureMessage.WorkspaceBusyCode;
            code = OpenDesignFailureMessage.GatewayCode(code, diagnostic) ?? code?.Trim().ToLowerInvariant();
            return IsSafeFailureCode(code) ? code : null;
        }
        catch (JsonException) { return null; }
    }

    private static bool IsSafeFailureCode(string? value)
        => value != null && ExportableRuntimeFailureCodes.Contains(value);

    private static string? NormalizePublicBaseUrl(string? value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || uri == null
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
            || !string.IsNullOrEmpty(uri.UserInfo))
            return null;
        return uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
    }

    [HttpGet("runs/{runId}/stream")]
    [Produces("text/event-stream")]
    public async Task StreamRun(string runId, [FromQuery] long afterSeq = 0, CancellationToken ct = default)
    {
        Response.ContentType = "text/event-stream; charset=utf-8";
        Response.Headers.CacheControl = "no-cache, no-transform";
        Response.Headers["X-Accel-Buffering"] = "no";

        var userId = this.GetRequiredUserId();
        var initial = await _db.FindDesignArtifactRunHistoryAsync(
            item => item.Id == runId && item.UserId == userId, CancellationToken.None);
        if (initial == null)
        {
            await WriteEventAsync(null, "error", JsonSerializer.Serialize(new
            {
                code = ErrorCodes.NOT_FOUND,
                message = "设计任务不存在",
            }), ct);
            return;
        }
        if (afterSeq > 0)
        {
            try
            {
                var reconnectedAt = DateTime.UtcNow;
                await _db.DesignArtifactRuns.UpdateOneAsync(
                    item => item.Id == initial.Id
                            && item.UserId == userId
                            && item.DeploymentSlug == initial.DeploymentSlug,
                    Builders<DesignArtifactRun>.Update
                        .Inc(item => item.StreamReconnectCount, 1)
                        .Set(item => item.LastStreamReconnectAt, reconnectedAt),
                    cancellationToken: CancellationToken.None);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "记录网页生成事件流重连失败 runId={RunId}", runId);
            }
        }
        var cursor = Math.Max(0, afterSeq);
        var idleRounds = 0;
        var redisProjectionAvailable = true;
        var lastMongoProgress = -1;
        string? lastMongoPhase = null;
        string? lastMongoModel = null;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                IReadOnlyList<RunEventRecord> batch = Array.Empty<RunEventRecord>();
                if (redisProjectionAvailable)
                {
                    try
                    {
                        batch = await _events.GetEventsAsync(
                            RunKinds.DesignArtifact,
                            runId,
                            cursor,
                            100,
                            ct);
                    }
                    catch (Exception ex)
                    {
                        redisProjectionAvailable = false;
                        _logger?.LogWarning(
                            ex,
                            "网页生成任务 Redis 事件流不可用，切换 Mongo 权威状态 runId={RunId}",
                            runId);
                    }
                }
                var terminalEventEmitted = false;
                foreach (var item in batch)
                {
                    cursor = item.Seq;
                    if (!PublicGenerationStreamEvents.Contains(item.EventName)) continue;
                    await WriteEventAsync(item.Seq, item.EventName, item.PayloadJson, ct);
                    // 终态一出就停：同一批里迟到的输出不再转发，与修改流同一条规则。
                    if (item.EventName is "done" or "error" or "cancelled")
                    {
                        terminalEventEmitted = true;
                        break;
                    }
                }
                if (terminalEventEmitted) return;
                if (batch.Count > 0)
                {
                    idleRounds = 0;
                    continue;
                }

                var snapshot = await _db.FindDesignArtifactRunHistoryAsync(
                    item => item.Id == runId && item.UserId == userId, CancellationToken.None);
                if (snapshot == null) return;
                if (snapshot.Progress != lastMongoProgress
                    || !string.Equals(snapshot.Phase, lastMongoPhase, StringComparison.Ordinal))
                {
                    await WriteEventAsync(null, "phase", JsonSerializer.Serialize(new
                    {
                        phaseCode = snapshot.PhaseCode,
                        progress = snapshot.Progress,
                        message = snapshot.Phase,
                    }), ct);
                    lastMongoProgress = snapshot.Progress;
                    lastMongoPhase = snapshot.Phase;
                }
                // Redis 那条投影挂了的时候，模型事件也跟着没了——而模型已经落在库里。
                // 不在这里补一条，用户看到的就是「这次没有模型」，而不是「这次读不到模型」
                // （静默降级：坏的那条路产出的结果和正常结果分不开）。
                if (!string.IsNullOrWhiteSpace(snapshot.ResolvedModel)
                    && !string.Equals(snapshot.ResolvedModel, lastMongoModel, StringComparison.Ordinal))
                {
                    await WriteEventAsync(null, "model", JsonSerializer.Serialize(new
                    {
                        model = snapshot.ResolvedModel,
                        platform = snapshot.ResolvedPlatform,
                    }), ct);
                    lastMongoModel = snapshot.ResolvedModel;
                }
                if (snapshot.Status == RunStatuses.Done)
                {
                    var siteId = snapshot.ArtifactSiteId ?? snapshot.ProducedArtifactSiteId;
                    var revisionId = snapshot.ArtifactRevisionId ?? snapshot.ProducedArtifactRevisionId;
                    if (snapshot.DeliveryTemplateId != null && !string.IsNullOrWhiteSpace(snapshot.WorkspaceResultAssetKey)
                        && snapshot.DeliveryCorrectionsClosedAt != null)
                    {
                        await WriteEventAsync(null, "done", JsonSerializer.Serialize(new
                        {
                            runId, deliveryDraft = true,
                        }), ct);
                    }
                    else if (!string.IsNullOrWhiteSpace(siteId))
                    {
                        // destinationApplyError 必须跟着走：正常路径的 done 带着它，
                        // 前端据此提醒「页面留在了个人空间」。兜底这条漏掉它，
                        // 就是把一次「站建好了但没归到目标团队」报成完全成功——
                        // 降级路径产出的结果与正常结果分不开，正是这份代码上面那段注释在防的事。
                        await WriteEventAsync(null, "done", JsonSerializer.Serialize(new
                        {
                            siteId,
                            revisionId,
                            status = HostedSiteRevisionStatuses.Draft,
                            destinationApplyError = snapshot.DestinationApplyError,
                        }), ct);
                    }
                    else
                    {
                        await WriteEventAsync(null, "error", JsonSerializer.Serialize(new
                        {
                            code = "DESIGN_ARTIFACT_RESULT_MISSING",
                            message = "网页任务已结束，但未找到可打开的产物，请重新生成",
                        }), ct);
                    }
                    return;
                }
                if (snapshot.Status is RunStatuses.Error or RunStatuses.Cancelled)
                {
                    object payload = snapshot.Status == RunStatuses.Cancelled
                        ? new { code = "DESIGN_ARTIFACT_CANCELLED", message = "网页生成已取消，未保存或发布新页面" }
                        : BuildRunFailurePayload(snapshot, "网页生成未完成，请重新发起");
                    await WriteEventAsync(
                        null,
                        snapshot.Status == RunStatuses.Cancelled ? "cancelled" : "error",
                        JsonSerializer.Serialize(payload),
                        ct);
                    return;
                }

                idleRounds++;
                if (idleRounds % 20 == 0)
                {
                    await Response.WriteAsync(": keepalive\n\n", ct);
                    await Response.Body.FlushAsync(ct);
                }
                await Task.Delay(500, ct);
            }
        }
        catch (OperationCanceledException)
        {
            // 浏览器断开只结束观察，不取消后台任务。
        }
        catch (ObjectDisposedException)
        {
            // 响应已关闭，后台任务仍继续。
        }
    }

    private static object ToDto(DesignArtifactRun run) => ToDetailDto(run, null);

    private static object ToDetailDto(DesignArtifactRun run, string? providerFailureCode, bool workspaceBusy = false) => new
    {
        runId = run.Id,
        run.Status,
        run.ArtifactType,
        run.Operation,
        run.SourceSurface,
        run.DeliveryTemplateId,
        run.DeliveryTemplateVersion,
        deliveryPendingBoundaries = run.DeliveryTemplateId != null && run.DeliveryCorrectionsClosedAt == null
            ? InformationDeliveryBoundaries.Pending(run) : null,
        run.DeliveryCorrectionRevision,
        run.DeliveryAppliedRevision,
        run.DeliveryCorrectionsClosedAt,
        run.DeliveryWaitingSince,
        run.DeliveryRuntimeSessionId,
        deliveryWorkspaceRestartedAt = run.DeliveryWorkspaceRestart?.At,
        run.DeliveryCorrections,
        run.DeliveryArchive,
        run.DeliveryMediaFormats,
        run.DeliveryMediaFiles,
        deliveryResultHash = run.DeliveryTemplateId == null || run.Status != RunStatuses.Done ? null : run.WorkspaceResultSha256,
        run.Runtime,
        instruction = EmergenceHandoff.Visible(run.Instruction),
        // 实际执行的模型与平台：刷新或恢复未完成任务时，面板靠它显示「{模型} · {平台}」，
        // 而不是只显示运行时名字（ai-model-visibility §4）。
        run.ResolvedModel,
        run.ResolvedPlatform,
        run.LlmRequestPolicy,
        llmRequestPolicyState = run.LlmRequestPolicy == null ? "legacy-unfrozen" : "frozen",
        styleId = run.DesignDirection?.StyleId,
        styleName = run.DesignDirection?.StyleName,
        designSystemId = run.DesignDirection?.DesignSystemId,
        referenceSiteId = run.DesignDirection?.ReferenceSiteId,
        referenceSiteTitle = run.DesignDirection?.ReferenceSiteTitle,
        promptFingerprint = run.DesignDirection?.PromptFingerprint,
        reviewMode = run.DesignDirection?.ReviewMode,
        designBrief = run.DesignBrief == null ? null : new
        {
            run.DesignBrief.SchemaVersion,
            run.DesignBrief.Version,
            run.DesignBrief.Fingerprint,
            run.DesignBrief.BrandKitRef,
            run.DesignBrief.BrandKitVersion,
        },
        brandPackage = run.BrandPackage == null ? null : new
        {
            run.BrandPackage.SchemaVersion,
            run.BrandPackage.Version,
            run.BrandPackage.Ref,
            run.BrandPackage.Source,
            run.BrandPackage.DesignSystemId,
            run.BrandPackage.Fingerprint,
        },
        designContextProvenance = run.DesignContextProvenance == null ? null : new
        {
            run.DesignContextProvenance.SchemaVersion,
            run.DesignContextProvenance.Version,
            run.DesignContextProvenance.Source,
            run.DesignContextProvenance.SourceRunId,
            run.DesignContextProvenance.SourceRevisionId,
            run.DesignContextProvenance.ParentDesignBriefFingerprint,
            run.DesignContextProvenance.ParentBrandPackageFingerprint,
        },
        uploadedSources = run.UploadedSources?.Select(x => { var (text, cut) = x.Preview(); return new { x.AttachmentId, x.FileName, x.ContentHash, textPreview = text, previewTruncated = cut }; }),
        run.Title,
        run.Progress,
        run.PhaseCode,
        run.Phase,
        run.FirstVisibleFeedbackAt,
        run.FirstPreviewAt,
        // 大页面不能跟着 1.5 秒一次的运行中轮询反复传输；只有终态失败恢复最后成果时才返回。
        previewHtml = run.Status == RunStatuses.Error && run.DeliveryTemplateId == null ? run.LatestPreviewHtml : null,
        // 作者页按版本回读受权限保护的文件，SSE 暂时断开也能发现已经保存的预览。
        previewRevision = run.DeliveryTemplateId != null || run.Status == RunStatuses.Error ? run.LatestPreviewRevision : null,
        run.LastProgressAt,
        run.MaxStaticGapSeconds,
        run.StreamReconnectCount,
        run.LastStreamReconnectAt,
        run.BrowserQuality,
        run.ArtifactSiteId,
        run.ArtifactRevisionId,
        run.ProducedArtifactSiteId,
        run.ProducedArtifactRevisionId,
        // 目标空间与它应用失败的原因。前端据此提示「已生成，但归属团队失败」——
        // 建站成功、归属失败是一种部分成功，不许它长得跟完全成功一样。
        run.DestinationTeamId,
        run.DestinationApplyError,
        run.LinkedRunId,
        run.RestartedFromRunId,
        error = workspaceBusy ? OpenDesignFailureMessage.WorkspaceBusyMessage : DescribeQuickCreationFailure(providerFailureCode) ?? run.Error,
        failureCode = workspaceBusy ? OpenDesignFailureMessage.WorkspaceBusyCode : providerFailureCode ?? run.LifecycleFailureCode,
        retryInstruction = IsRestartableWebGenerationFailure(run) ? EmergenceHandoff.Visible(run.Instruction) : null,
        run.EmergenceWorkId,
        runtimeFailure = ToRuntimeFailureDto(run.RuntimeFailure, workspaceBusy),
        cancelRequested = run.CancelRequestedAt.HasValue,
        run.CancelRequestedAt,
        run.CancelledAt,
        run.RuntimeModelCallCount,
        run.WorkspaceInputSha256,
        run.WorkspaceBaseRevision,
        run.WorkspaceResultSha256,
        knowledgeReferences = run.KnowledgeReferences.Select(x => new
        {
            x.EntryId,
            x.StoreId,
            x.StoreName,
            x.Title,
            x.ContentHash,
        }),
        run.CreatedAt,
        run.UpdatedAt,
        run.CompletedAt,
    };

    private static bool IsRestartableInterrupted(DesignArtifactRun run) =>
        run.Runtime == DesignArtifactRuntimes.OpenDesign
        && run.Status == RunStatuses.Error
        && (run.PhaseCode == DesignArtifactPhaseCodes.Interrupted
            || run.LifecycleFailureCode == WebPageDesignArtifactLifecycleAdapter.InterruptedFailureCode
            || string.Equals(run.Error, HostedSiteEditRunWorker.RestartInterruptedMessage, StringComparison.Ordinal));

    internal static bool IsWebGenerationRetryScope(string? sourceScope, string? currentScope, string? durableScope) =>
        sourceScope == currentScope
        || durableScope != null && (sourceScope == durableScope
            || sourceScope?.StartsWith(durableScope + "::revision::", StringComparison.Ordinal) == true);

    internal static bool IsRestartableWebGenerationFailure(DesignArtifactRun run) =>
        IsWebGenerationRetryScope(run.DeploymentSlug, DeploymentScope.Current, DeploymentScope.CurrentDurable)
        && run.Runtime == DesignArtifactRuntimes.OpenDesign
        && run.ArtifactType == DesignArtifactTypes.WebPage
        && run.Operation == DesignArtifactOperations.Generate
        && run.SourceSurface is DesignArtifactSourceSurfaces.WebHosting or DesignArtifactSourceSurfaces.KnowledgeBase
        && run.Status == RunStatuses.Error
        && !string.IsNullOrWhiteSpace(run.Instruction)
        && (run.KnowledgeReferences.Count > 0 || run.UploadedSources is { Count: > 0 })
        && string.IsNullOrWhiteSpace(run.TargetSiteId)
        && string.IsNullOrWhiteSpace(run.ProducedArtifactSiteId)
        && string.IsNullOrWhiteSpace(run.ProducedArtifactRevisionId)
        && string.IsNullOrWhiteSpace(run.ArtifactSiteId)
        && string.IsNullOrWhiteSpace(run.ArtifactRevisionId);

    private static DesignArtifactRun CloneForRestart(
        DesignArtifactRun source,
        DesignArtifactProviderCapability capability,
        string runId,
        string keyHash,
        DateTime now) => new()
    {
        TaskPermitId = TaskExecutionContext.Current?.PermitId,
        Id = runId,
        DeploymentSlug = DeploymentScope.Current,
        UserId = source.UserId,
        Status = RunStatuses.Queued,
        ArtifactType = source.ArtifactType,
        Operation = source.Operation,
        SourceSurface = source.SourceSurface,
        Runtime = DesignArtifactRuntimes.OpenDesign,
        DestinationTeamId = source.DestinationTeamId,
        RuntimeConnectionId = capability.ConnectionId,
        Instruction = source.Instruction,
        InputAuthority = source.InputAuthority,
        UserSuppliedContentHash = source.UserSuppliedContentHash,
        Title = source.Title,
        TargetSiteId = source.TargetSiteId,
        LinkedRunId = source.Id,
        EmergenceWorkId = source.EmergenceWorkId,
        RestartedFromRunId = source.Id,
        RestartIdempotencyKeyHash = keyHash,
        LlmRequestPolicy = PolicyForNewAttempt(source.LlmRequestPolicy, quickCreation: source.QuickCreation != null),
        KnowledgeReferences = source.KnowledgeReferences,
        KnowledgeOriginals = source.KnowledgeOriginals,
        DesignDirection = source.DesignDirection,
        DesignBrief = source.DesignBrief,
        BrandPackage = source.BrandPackage,
        DesignContextProvenance = source.DesignContextProvenance,
        UploadedSources = source.UploadedSources,
        DeliveryTemplateId = source.DeliveryTemplateId,
        DeliveryTemplateVersion = source.DeliveryTemplateVersion,
        DeliveryOriginStoreId = source.DeliveryOriginStoreId,
        DeliveryMediaFormats = source.DeliveryMediaFormats,
        DeliveryCorrections = source.DeliveryCorrections,
        DeliveryCorrectionRevision = source.DeliveryCorrectionRevision,
        ReferenceImages = source.ReferenceImages,
        Progress = 2,
        PhaseCode = DesignArtifactPhaseCodes.Queued,
        Phase = source.Operation == DesignArtifactOperations.Edit
            ? "已用上次冻结的要求重新创建修改任务"
            : "已用上次冻结的资料与要求重新创建生成任务",
        FirstVisibleFeedbackAt = now,
        LastProgressAt = now,
        CreatedAt = now,
        UpdatedAt = now,
    };

    private async Task ProjectCancellationBestEffortAsync(DesignArtifactRun run)
    {
        try
        {
            var meta = await _events.GetRunAsync(RunKinds.DesignArtifact, run.Id, CancellationToken.None)
                       ?? new RunMeta
                       {
                           TaskPermitId = run.TaskPermitId,
                           RunId = run.Id,
                           Kind = RunKinds.DesignArtifact,
                           CreatedByUserId = run.UserId,
                           CreatedAt = run.CreatedAt,
                       };
            meta.Status = run.Status;
            if (run.Status == RunStatuses.Cancelled)
                meta.EndedAt = run.CancelledAt ?? run.CompletedAt ?? DateTime.UtcNow;
            await _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await _events.AppendEventAsync(
                RunKinds.DesignArtifact,
                run.Id,
                run.Status == RunStatuses.Cancelled ? "cancelled" : "phase",
                run.Status == RunStatuses.Cancelled
                    ? new { code = "DESIGN_ARTIFACT_CANCELLED", message = "设计任务已取消，未生成或发布新版本" }
                    : new { progress = run.Progress, message = "正在停止设计任务" },
                RunTtl,
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "设计任务取消的 Redis 投影暂不可用 runId={RunId}", run.Id);
        }
    }

    private static DesignArtifactPublicEvent ToPublicContractEvent(DesignArtifactEventEnvelope record) => new(
        record.RunId,
        record.ArtifactType,
        record.Sequence,
        record.Type,
        record.Phase,
        record.PhaseCode,
        record.Progress,
        record.OccurredAt,
        record.Authoritative,
        record.RuntimeFailure);

    private static object? ToRuntimeFailureDto(DesignArtifactRuntimeFailure? failure, bool workspaceBusy = false) => failure == null
        ? null
        : new
        {
            Code = workspaceBusy ? OpenDesignFailureMessage.WorkspaceBusyCode : failure.Code,
            failure.IssueCodes,
            failure.RepairAttempts,
            failure.RepairBudgetExhausted,
            failure.BrowserQualityEvidence,
        };

    private static object BuildRunFailurePayload(DesignArtifactRun run, string fallbackMessage) => new
    {
        code = run.RuntimeFailure?.Code
               ?? run.LifecycleFailureCode
               ?? WebPageDesignArtifactLifecycleAdapter.ExecutionFailureCode,
        message = string.IsNullOrWhiteSpace(run.Error) ? fallbackMessage : run.Error,
        details = run.RuntimeFailure == null ? null : new
        {
            issueCodes = run.RuntimeFailure.IssueCodes,
            run.RuntimeFailure.RepairAttempts,
            run.RuntimeFailure.RepairBudgetExhausted,
            browserQualityEvidence = run.RuntimeFailure.BrowserQualityEvidence,
        },
    };

    private static string? TrimOptional(string? value, int maxLength)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        return trimmed.Length <= maxLength ? trimmed : trimmed[..maxLength];
    }

    private IActionResult KnowledgeReferenceFailure(DesignKnowledgeSnapshotException ex) =>
        ex.Code == ErrorCodes.NOT_FOUND
            ? NotFound(ApiResponse<object>.Fail(ex.Code, ex.Message))
            : ex.Code == DesignKnowledgeSnapshotResolver.ContentChangedCode
                ? Conflict(ApiResponse<object>.Fail(ex.Code, ex.Message))
                : BadRequest(ApiResponse<object>.Fail(ex.Code, ex.Message));

    private static object ToPublicCapability(DesignArtifactProviderCapability item) => new
    {
        item.Id,
        item.Label,
        item.AdapterKind,
        item.ExecutionOwner,
        item.IsolationMode,
        item.ArtifactTypes,
        item.Operations,
        item.SourceSurfaces,
        item.Configured,
        item.Healthy,
        item.Enabled,
        item.Reason,
        item.ReasonCode,
    };

    private async Task WriteEventAsync(long? id, string eventName, string json, CancellationToken ct)
    {
        if (id.HasValue) await Response.WriteAsync($"id: {id.Value}\n", ct);
        await Response.WriteAsync($"event: {eventName}\n", ct);
        foreach (var line in json.Replace("\r", string.Empty).Split('\n'))
            await Response.WriteAsync($"data: {line}\n", ct);
        await Response.WriteAsync("\n", ct);
        await Response.Body.FlushAsync(ct);
    }
}

public sealed class RestartDesignArtifactRunRequest
{
    public string? ResultHash { get; set; }
    public string? Correction { get; set; }
    public string? IdempotencyKey { get; set; }
}

public sealed class CreateDesignArtifactRunRequest
{
    public string? ArtifactType { get; set; }
    public string? SourceSurface { get; set; }
    public string? Runtime { get; set; }
    public string? ModelOptionId { get; set; }
    public string? Instruction { get; set; }
    public string? Title { get; set; }
    public string? DeliveryTemplateId { get; set; }
    public string? DeliveryTemplateVersion { get; set; }
    public string? DeliveryRequestId { get; set; }
    public string? DeliveryOriginStoreId { get; set; }
    public List<string>? DeliveryMediaFormats { get; set; }

    /// <summary>
    /// 目标团队空间。在请求这一刻冻结，由服务端建站时应用——不要再依赖浏览器的完成回调，
    /// 那条路在用户关掉页面时就断了，站点会静默留在个人空间。
    /// </summary>
    public string? DestinationTeamId { get; set; }

    public List<DesignKnowledgeReferenceRequest>? KnowledgeReferences { get; set; }

    /// <summary>
    /// 风格预设编号；为空取网页生成设置里的默认风格。「我的风格」写作 <c>personal:&lt;id&gt;</c>，
    /// 服务端按编号 + 当前用户取出风格正文，别人的编号与不存在一样被拒。
    /// </summary>
    public string? StyleId { get; set; }

    /// <summary>
    /// 直接选用 OpenDesign 目录里的一套设计系统（风格画廊「更多风格」）；与 StyleId 二选一。
    /// 按服务端快照核对，不在目录里的编号拒绝。
    /// </summary>
    public string? DesignSystemId { get; set; }

    public string? ReferenceSiteId { get; set; }

    /// <summary>从涌现的一条方向带来的内容。有它就不用再选资料：材料和交代都由服务端按它取</summary>
    public string? EmergenceWorkId { get; set; }

    /// <summary>直接上传的文件（附件编号，最多 5 个）；与知识库引用至少有一种。</summary>
    public List<string>? AttachmentIds { get; set; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; set; }
}

public sealed record InformationDeliveryCorrectionRequest(string? Id, int Revision, string? Text);

public sealed class DesignKnowledgeReferenceRequest
{
    public string? EntryId { get; set; }
    public string? StoreId { get; set; }
    public string? ContentHash { get; set; }
}

public sealed class ResolveDesignKnowledgeReferencesRequest
{
    public List<DesignKnowledgeReferenceRequest>? KnowledgeReferences { get; set; }
}

public sealed record DesignArtifactE4Evidence(
    string SchemaVersion,
    string RunId,
    string? SessionId,
    string? WorkspaceId,
    string? ManifestSha256,
    string? VersionId,
    string? LlmgwAuditId,
    DesignArtifactAuthorityEvidence Authority,
    DesignArtifactCommitEvidence ManifestCommit,
    DesignArtifactVersionEvidence Version,
    DesignArtifactRuntimeFailureEvidence RuntimeFailure,
    IReadOnlyList<DesignArtifactLlmAuditEvidence> LlmgwAudits,
    DateTime CreatedAt,
    DateTime ExportedAt);

public sealed record DesignArtifactAuthorityEvidence(
    string Owner,
    string? BaseUrl,
    string? Model,
    IReadOnlyList<string> AppCallerCodes);

public sealed record DesignArtifactCommitEvidence(
    string State,
    string? ResultSha256,
    string? PendingAttemptId,
    bool CleanupFailed);

public sealed record DesignArtifactVersionEvidence(
    string? VersionId,
    string? Status,
    string? Source,
    string? ParentVersionId,
    string? PublishFailureCode,
    DateTime? PublishFailedAt,
    DateTime? PublishedAt,
    DesignArtifactRollbackEvidence? LatestRollback);

public sealed record DesignArtifactRollbackEvidence(
    string VersionId,
    string Status,
    string? ParentVersionId,
    string? TargetVersionId,
    string? PublishFailureCode,
    DateTime? PublishFailedAt,
    DateTime? PublishedAt);

public sealed record DesignArtifactRuntimeFailureEvidence(string? Code, bool RunFailed);

public sealed record DesignArtifactLlmAuditEvidence(
    string AuditId,
    string RequestId,
    string Status,
    int? StatusCode,
    string? AppCallerCode,
    string? SourceSystem,
    string? LogicalModel,
    DateTime StartedAt,
    DateTime? EndedAt);

public sealed record DesignArtifactPublicEvent(
    string RunId,
    string ArtifactType,
    long Sequence,
    string Type,
    string? Phase,
    string? PhaseCode,
    int? Progress,
    DateTime OccurredAt,
    bool Authoritative,
    DesignArtifactRuntimeFailure? RuntimeFailure);
