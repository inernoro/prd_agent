using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>网页托管入口 HTML 的微调、草稿、发布与回退。</summary>
[ApiController]
[Route("api/web-pages/{siteId}/edits")]
[Authorize]
[AdminController("web-pages", AdminPermissionCatalog.WebPagesRead, WritePermission = AdminPermissionCatalog.WebPagesWrite)]
public sealed partial class HostedSiteEditsController : ControllerBase
{
    private static readonly TimeSpan RunTtl = TimeSpan.FromHours(24);
    private readonly IHostedSiteService _sites;
    private readonly IHostedSiteRevisionService _revisions;
    private readonly IRunEventStore _events;
    private readonly IRunQueue _queue;
    private readonly MongoDbContext _db;
    private readonly ILogger<HostedSiteEditsController> _logger;
    private readonly IDesignArtifactProviderCatalog _providers;
    private readonly IDesignKnowledgeSnapshotResolver _knowledgeSnapshots;
    private readonly IWebPageDesignArtifactLifecycleAdapter _publicLifecycle;
    private readonly IDesignArtifactCancellationCoordinator _cancellation;
    private readonly IConfiguration _configuration;
    private readonly IDesignGenerationSettingsService? _generationSettings;
    private readonly IHostedSitePrivateSourceGate? _privateSources;
    private readonly IModelResolver? _modelResolver;

    public HostedSiteEditsController(
        IHostedSiteService sites,
        IHostedSiteRevisionService revisions,
        IRunEventStore events,
        IRunQueue queue,
        MongoDbContext db,
        ILogger<HostedSiteEditsController> logger,
        IDesignArtifactProviderCatalog providers,
        IDesignKnowledgeSnapshotResolver knowledgeSnapshots,
        IWebPageDesignArtifactLifecycleAdapter publicLifecycle,
        IDesignArtifactCancellationCoordinator cancellation,
        IConfiguration configuration,
        IDesignGenerationSettingsService? generationSettings = null,
        IHostedSitePrivateSourceGate? privateSources = null,
        IModelResolver? modelResolver = null)
    {
        _sites = sites;
        _revisions = revisions;
        _events = events;
        _queue = queue;
        _db = db;
        _logger = logger;
        _providers = providers;
        _knowledgeSnapshots = knowledgeSnapshots;
        _publicLifecycle = publicLifecycle;
        _cancellation = cancellation;
        _configuration = configuration;
        _generationSettings = generationSettings;
        // 生产由 Program.cs 注册（HostedSitePrivateSourceGateTests 的接线守卫盯着）；只有不涉及发布的单测构造才为 null。
        _privateSources = privateSources;
        _modelResolver = modelResolver;
    }

    [HttpGet("runtime-capabilities")]
    public async Task<IActionResult> RuntimeCapabilities()
    {
        var runtimes = (await _providers.ListAsync(this.GetRequiredUserId(), CancellationToken.None))
            .Where(item => item.ArtifactTypes.Contains(DesignArtifactTypes.WebPage, StringComparer.Ordinal)
                           && item.Operations.Contains(DesignArtifactOperations.Edit, StringComparer.Ordinal))
            .ToList();
        return Ok(ApiResponse<object>.Ok(new
        {
            defaultRuntime = WebPageDesignRuntimePolicy.RequiredRuntime,
            runtimes = runtimes.Select(ToPublicCapability).ToList(),
        }));
    }

    [HttpPost("runs")]
    public async Task<IActionResult> CreateRun(string siteId, [FromBody] CreateHostedSiteEditRunRequest request)
    {
        var userId = this.GetRequiredUserId();
        var protectedOverrides = DesignArtifactRequestAuthorityGuard.FindProtectedOverrides(
            request.AdditionalProperties?.Keys);
        if (protectedOverrides.Count > 0)
        {
            _logger.LogWarning(
                "Rejected hosted-site edit runtime authority override. userId={UserId} siteId={SiteId} fields={Fields}",
                userId,
                siteId,
                string.Join(',', protectedOverrides));
            return BadRequest(ApiResponse<object>.Fail(
                DesignArtifactRequestAuthorityGuard.ErrorCode,
                "运行时模型、网关地址和审计归属由 MAP 统一配置，请移除覆盖字段后重试"));
        }
        var instruction = (request.Instruction ?? string.Empty).Trim();
        if (instruction.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请描述想修改什么"));
        if (instruction.Length > 4000)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "修改要求不能超过 4000 个字符"));

        var knowledgeReferences = request.KnowledgeReferences ?? new List<HostedSiteKnowledgeReference>();
        if (knowledgeReferences.Count > 3)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "首版一次最多引用 3 篇知识"));
        var runtimeDecision = WebPageDesignRuntimePolicy.ResolveForNewRun(request.Runtime);
        var runtime = runtimeDecision.Runtime;
        if (runtimeDecision.ClientOverrideIgnored)
        {
            _logger.LogWarning(
                "网页修改任务忽略了旧客户端提交的执行器选择，统一使用 OpenDesign。userId={UserId} siteId={SiteId} operation={Operation}",
                userId,
                siteId,
                DesignArtifactOperations.Edit);
        }
        List<DesignUploadedSource> uploadedSources;
        List<DesignReferenceImage> referenceImages;
        DesignArtifactDesignDirection? designDirection = null;
        try
        {
            uploadedSources = await DesignRunInputAttachments.ResolveSourcesAsync(
                _db, userId, request.AttachmentIds, CancellationToken.None);
            referenceImages = await DesignRunInputAttachments.ResolveImagesAsync(
                _db, userId, request.ScreenshotAttachmentIds, CancellationToken.None);
        }
        catch (DesignRunInputException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        var capability = await _providers.FindAsync(userId, runtime, CancellationToken.None);
        if (capability == null)
            return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY", "设计服务未配置，请联系管理员检查部署状态"));
        if (!capability.ArtifactTypes.Contains(DesignArtifactTypes.WebPage, StringComparer.Ordinal)
            || !capability.Operations.Contains(DesignArtifactOperations.Edit, StringComparer.Ordinal))
            return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY", "设计服务暂不支持修改网页"));
        if (!capability.Enabled)
            return Conflict(ApiResponse<object>.Fail(
                "RUNTIME_NOT_READY",
                capability.Reason ?? "设计服务尚未部署并通过健康检查，请稍后重试"));

        HostedSiteEditableEntry editable;
        try
        {
            editable = await _sites.GetEditableEntryHtmlAsync(siteId, userId, CancellationToken.None);
            // 新修改任务固定走 OpenDesign 整站工作区，不再套用直连执行器的单 HTML、无脚本限制。
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }

        IReadOnlyList<DesignKnowledgeSnapshot> snapshots;
        DesignKnowledgeOriginalSnapshot? originals = null;
        try
        {
            var identities = knowledgeReferences.Select(reference => new DesignKnowledgeReferenceIdentity(
                    reference.EntryId ?? string.Empty,
                    reference.StoreId ?? string.Empty,
                    reference.ContentHash)).ToList();
            var workspace = await _knowledgeSnapshots.ResolveWorkspaceForRunAsync(userId, identities, CancellationToken.None);
            snapshots = workspace.KnowledgeReferences;
            originals = workspace.Originals;
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return ex.Code == ErrorCodes.NOT_FOUND
                ? NotFound(ApiResponse<object>.Fail(ex.Code, ex.Message))
                : ex.Code == DesignKnowledgeSnapshotResolver.ContentChangedCode
                    ? Conflict(ApiResponse<object>.Fail(ex.Code, ex.Message))
                    : BadRequest(ApiResponse<object>.Fail(ex.Code, ex.Message));
        }

        var inheritedContext = await FindOwnedFrozenContextAsync(editable, userId);
        if (inheritedContext == null && _generationSettings != null)
        {
            try
            {
                designDirection = await _generationSettings.FreezeAsync(null, CancellationToken.None);
            }
            catch (DesignGenerationSettingsException ex)
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
            }
        }

        var runId = Guid.NewGuid().ToString("N");
        var createdAt = DateTime.UtcNow;
        DesignArtifactLlmRequestPolicy requestPolicy;
        try
        {
            requestPolicy = await DesignArtifactModelSelection.CaptureForWebPageAsync(_configuration,
                _modelResolver, request.ModelOptionId, DesignArtifactOperations.Edit, CancellationToken.None);
        }
        catch (DesignArtifactModelUnavailableException ex)
        {
            return Conflict(ApiResponse<object>.Fail(DesignArtifactModelUnavailableException.Code, ex.Message));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail("DESIGN_MODEL_POLICY_INVALID", ex.Message));
        }
        var run = new DesignArtifactRun
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Id = runId,
            DeploymentSlug = DeploymentScope.Current,
            UserId = userId,
            Status = RunStatuses.Queued,
            ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Edit,
            SourceSurface = DesignArtifactSourceSurfaces.WebHosting,
            Runtime = runtime,
            LlmRequestPolicy = requestPolicy,
            RuntimeConnectionId = capability.ConnectionId,
            Instruction = instruction,
            Title = string.IsNullOrWhiteSpace(editable.Site.Title)
                ? "网页修改"
                : editable.Site.Title.Trim(),
            TargetSiteId = siteId,
            KnowledgeReferences = snapshots.ToList(),
            KnowledgeOriginals = originals,
            UploadedSources = uploadedSources.Count > 0 ? uploadedSources : null,
            ReferenceImages = referenceImages.Count > 0 ? referenceImages : null,
            DesignDirection = designDirection,
            InputAuthority = snapshots.Count > 0 || uploadedSources.Count > 0
                ? DesignArtifactInputAuthorities.MixedUserAndServerKnowledge
                : DesignArtifactInputAuthorities.UserSupplied,
            UserSuppliedContentHash = System.Convert.ToHexString(
                SHA256.HashData(Encoding.UTF8.GetBytes(instruction))).ToLowerInvariant(),
            Progress = 2,
            PhaseCode = DesignArtifactPhaseCodes.Queued,
            Phase = "修改任务已进入队列",
            FirstVisibleFeedbackAt = createdAt,
            LastProgressAt = createdAt,
            CreatedAt = createdAt,
            UpdatedAt = createdAt,
        };
        if (inheritedContext is { } inherited)
        {
            DesignArtifactBriefFactory.TryInheritFrozenContext(
                run,
                inherited.Run,
                inherited.ContextSource,
                inherited.RevisionId);
        }
        else
        {
            DesignArtifactBriefFactory.MarkLegacyEditFallback(run, editable.Site.PublishedRevisionId);
            DesignArtifactBriefFactory.Freeze(run, editable.Html);
        }
        if (runtime is DesignArtifactRuntimes.OpenDesign or DesignArtifactRuntimes.Codex)
        {
            try
            {
                var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, editable.Html);
                DesignArtifactWorkspaceContract.ValidateInputPackageSize(
                    package,
                    DesignArtifactWorkspaceBroker.MaxInputBytes);
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
            }
        }
        WebPageDesignArtifactLifecycleAdapter.InitializeNewRun(run, capability, editable.Html);
        await _db.DesignArtifactRuns.InsertOneAsync(run, cancellationToken: CancellationToken.None);
        var input = JsonSerializer.Serialize(new { SiteId = siteId });
        var meta = new RunMeta
        {
            TaskPermitId = run.TaskPermitId,
            RunId = runId,
            Kind = RunKinds.DesignArtifact,
            Status = RunStatuses.Queued,
            CreatedByUserId = userId,
            CreatedAt = DateTime.UtcNow,
            InputJson = input,
        };
        try
        {
            await _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await _events.AppendEventAsync(
                RunKinds.DesignArtifact,
                runId,
                "phase",
                new { phaseCode = run.PhaseCode, progress = 2, message = "修改任务已进入队列" },
                RunTtl,
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "网页修改任务 Redis 兼容投影暂不可用 runId={RunId}", runId);
        }
        try
        {
            await _queue.EnqueueAsync(RunKinds.DesignArtifact, runId, CancellationToken.None);
        }
        catch (Exception ex)
        {
            // Mongo queued 记录是权威入队意图，恢复器会重试；客户端仍拿到唯一 runId，避免未知副作用后重建任务。
            _logger.LogWarning(ex, "网页修改任务即时入队失败，等待 Mongo 恢复器重试 runId={RunId}", runId);
        }
        return Accepted(ApiResponse<object>.Ok(new { runId, status = meta.Status, runtime }));
    }

    private async Task<FrozenDesignContext?> FindOwnedFrozenContextAsync(
        HostedSiteEditableEntry editable,
        string userId)
    {
        // 这个入口编辑的是当前线上站点，不接受任意 draft id。若站点已有精确发布指针，先沿当前版本取来源。
        var revisionId = editable.Site.PublishedRevisionId?.Trim();
        if (!string.IsNullOrWhiteSpace(revisionId))
        {
            var currentRevision = await FindOwnedRevisionContextAsync(
                editable.Site.Id,
                revisionId,
                userId);
            if (currentRevision != null) return currentRevision;
        }

        // 新生成站点在用户发布版本或创建分享链接之前，PublishedRevisionId 合法为空；生成 Worker 已把
        // design-agent + runId 写进站点来源，这才是该状态下不可歧义的权威关联。team-copy 等其他来源
        // 明确不沿原站继承，避免跨站点或跨用户拿上下文。
        var sourceRunId = string.Equals(editable.Site.SourceType, "design-agent", StringComparison.Ordinal)
            ? editable.Site.SourceRef?.Trim()
            : null;
        if (!string.IsNullOrWhiteSpace(sourceRunId))
        {
            var source = await FindOwnedSourceRunAsync(
                sourceRunId,
                editable.Site.Id,
                userId,
                requiredRevisionId: null,
                requireGenerateOperation: true);
            if (source != null)
            {
                var sourceRevisionId = source.ArtifactRevisionId ?? source.ProducedArtifactRevisionId;
                return new FrozenDesignContext(
                    source,
                    DesignArtifactContextSources.InheritedSiteSourceRun,
                    sourceRevisionId);
            }
        }

        // 兼容生成链已经写入 baseline、但旧站点来源字段不完整的记录。baseline id 由站点和
        // ContentVersion 确定，不查询“最近一次 run”，因此不会在并发任务之间猜错来源。
        var baselineId = $"baseline_{editable.Site.Id}_{editable.ContentVersion.Ticks}";
        var baselineContext = await FindOwnedRevisionContextAsync(
            editable.Site.Id,
            baselineId,
            userId,
            HostedSiteRevisionSources.Baseline);
        return baselineContext;
    }

    private async Task<FrozenDesignContext?> FindOwnedRevisionContextAsync(
        string siteId,
        string revisionId,
        string userId,
        string? requiredSource = null)
    {
        var revisionFilter = Builders<HostedSiteRevision>.Filter.Eq(item => item.Id, revisionId)
                             & Builders<HostedSiteRevision>.Filter.Eq(item => item.SiteId, siteId)
                             & Builders<HostedSiteRevision>.Filter.Eq(item => item.Status, HostedSiteRevisionStatuses.Published)
                             & Builders<HostedSiteRevision>.Filter.Eq(item => item.CreatedByUserId, userId);
        if (!string.IsNullOrWhiteSpace(requiredSource))
            revisionFilter &= Builders<HostedSiteRevision>.Filter.Eq(item => item.Source, requiredSource);

        var revision = await _db.HostedSiteRevisions.Find(revisionFilter)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (revision == null || string.IsNullOrWhiteSpace(revision.SourceRunId)) return null;

        var source = await FindOwnedSourceRunAsync(
            revision.SourceRunId.Trim(),
            siteId,
            userId,
            revisionId,
            requireGenerateOperation: false);
        return source == null
            ? null
            : new FrozenDesignContext(
                source,
                DesignArtifactContextSources.InheritedSiteRevision,
                revisionId);
    }

    private async Task<DesignArtifactRun?> FindOwnedSourceRunAsync(
        string runId,
        string siteId,
        string userId,
        string? requiredRevisionId,
        bool requireGenerateOperation)
    {
        var filter = Builders<DesignArtifactRun>.Filter.Eq(item => item.DeploymentSlug, DeploymentScope.Current)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.Id, runId)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.UserId, userId)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.Status, RunStatuses.Done)
                     & Builders<DesignArtifactRun>.Filter.Eq(item => item.ArtifactType, DesignArtifactTypes.WebPage)
                     & (Builders<DesignArtifactRun>.Filter.Eq(item => item.ArtifactSiteId, siteId)
                        | Builders<DesignArtifactRun>.Filter.Eq(item => item.ProducedArtifactSiteId, siteId));
        if (requireGenerateOperation)
            filter &= Builders<DesignArtifactRun>.Filter.Eq(item => item.Operation, DesignArtifactOperations.Generate);
        if (!string.IsNullOrWhiteSpace(requiredRevisionId))
        {
            filter &= Builders<DesignArtifactRun>.Filter.Or(
                Builders<DesignArtifactRun>.Filter.Eq(item => item.ArtifactRevisionId, requiredRevisionId),
                Builders<DesignArtifactRun>.Filter.Eq(item => item.ProducedArtifactRevisionId, requiredRevisionId));
        }

        var source = await _db.DesignArtifactRuns.Find(filter)
            .FirstOrDefaultAsync(CancellationToken.None);
        if (source?.DesignBrief == null || source.BrandPackage == null) return null;
        return source;
    }

    private sealed record FrozenDesignContext(
        DesignArtifactRun Run,
        string ContextSource,
        string? RevisionId);

    internal static string ValidateEditInputCompatibility(HostedSiteEditableEntry editable)
    {
        var isMarkdownWrapper = string.Equals(
            editable.Site.WrappedAssetType,
            "markdown",
            StringComparison.OrdinalIgnoreCase);
        if (!HostedSiteContentShapeRules.IsSelfContainedHtml(editable.Site) && !isMarkdownWrapper)
        {
            throw new InvalidOperationException(
                "当前站点包含 ZIP 或多文件资源；快速修改只支持单个声明式、自包含 HTML。多文件或带脚本的网页请改用「精细设计（OpenDesign）」修改");
        }

        var normalized = DesignArtifactWorkspaceContract.NormalizeCurrentHtmlForRemoteEditing(editable.Html);
        try
        {
            _ = HostedSiteRevisionRules.HardenGeneratedHtml(normalized);
            return normalized;
        }
        catch (InvalidOperationException ex)
        {
            throw new InvalidOperationException(
                $"快速修改仅支持声明式、自包含 HTML；这个页面含脚本、外链或嵌入能力，请改用「精细设计（OpenDesign）」修改。{ex.Message}");
        }
    }

    [HttpGet("runs/{runId}")]
    public async Task<IActionResult> GetRun(string siteId, string runId)
    {
        var run = await FindOwnedEditRunHistoryAsync(siteId, runId, this.GetRequiredUserId());
        return run == null
            ? NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "修改任务不存在"))
            : Ok(ApiResponse<object>.Ok(ToRunDto(run)));
    }

    [HttpPost("runs/{runId}/cancel")]
    public async Task<IActionResult> CancelRun(string siteId, string runId)
    {
        var userId = this.GetRequiredUserId();
        var current = await FindOwnedEditableRunAsync(siteId, runId, userId);
        if (current == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "修改任务不存在"));

        DesignArtifactCancellationResult? cancellation;
        try
        {
            cancellation = await _cancellation.RequestAsync(current.Id, current.UserId, CancellationToken.None);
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
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "修改任务不存在"));
        var updated = cancellation.Run;
        await ProjectCancellationBestEffortAsync(updated);
        return Ok(ApiResponse<object>.Ok(new
        {
            runId = updated.Id,
            updated.Status,
            cancelRequested = updated.CancelRequestedAt.HasValue,
            cancellation.Changed,
        }));
    }

    [HttpGet("runs/{runId}/stream")]
    [Produces("text/event-stream")]
    public async Task StreamRun(string siteId, string runId, [FromQuery] long afterSeq = 0, CancellationToken ct = default)
    {
        Response.ContentType = "text/event-stream; charset=utf-8";
        Response.Headers.CacheControl = "no-cache, no-transform";
        Response.Headers["X-Accel-Buffering"] = "no";

        var userId = this.GetRequiredUserId();
        var initial = await FindOwnedEditRunHistoryAsync(siteId, runId, userId);
        if (initial == null)
        {
            await WriteEventAsync(null, "error", JsonSerializer.Serialize(new
            {
                code = ErrorCodes.NOT_FOUND,
                message = "修改任务不存在",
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
                _logger.LogWarning(ex, "记录网页修改事件流重连失败 runId={RunId}", runId);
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
                        batch = await _events.GetEventsAsync(RunKinds.DesignArtifact, runId, cursor, 100, ct);
                    }
                    catch (Exception ex)
                    {
                        redisProjectionAvailable = false;
                        _logger.LogWarning(ex, "网页修改任务 Redis 事件流不可用，切换 Mongo 权威状态 runId={RunId}", runId);
                    }
                }
                var terminalEventEmitted = false;
                foreach (var item in batch)
                {
                    await WriteEventAsync(item.Seq, item.EventName, item.PayloadJson, ct);
                    cursor = item.Seq;
                    // 终态一出就停：同一批里排在「已取消」之后的迟到输出不再转发（Codex P2），
                    // 否则前端报了「已停止」又被重新填回预览。与生成流同一条规则。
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

                var snapshot = await FindOwnedEditRunHistoryAsync(siteId, runId, userId);
                if (snapshot == null) return;
                // 与下面的 model 事件同一条理由，也与生成流那一侧逐字相同：这里**不能**加
                // !redisProjectionAvailable。worker 的写入侧是独立失效的（它的 RunProjection
                // 捕到写失败就停写），写侧挂了、读侧好着时这个标志恒为 true，阶段与进度会被
                // 一路抑制到终态——用户盯着一个几分钟不动的进度，而库里一直在推进。
                // 上一轮只把这个条件从 model 那一段拿掉，这一段原样留着，正是同一判据的两份
                // 拷贝各自漂移（形状 3）。重复推一条 phase 对前端是幂等的（它是赋值不是追加）。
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
                // Redis 投影坏掉时模型事件会整条丢掉，而值就在库里，补一条，让「读不到模型」
                // 不至于长得跟「这次没有模型」一模一样。
                //
                // 这里**不能**加 !redisProjectionAvailable：那个标志只在「本 Controller 读
                // Redis 失败」时才翻，而 worker 的写入侧是独立失效的（它自己的 RunProjection
                // 捕到写失败就停写）。写侧挂了、读侧好着，标志恒为 true，模型事件就被永久
                // 抑制——坏的那条路又一次产出了和正常结果分不开的结果（形状 10）。
                // 生成流那一侧本来就没有这个条件；重复推一条 model 对前端是幂等的。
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
                    var revisionId = snapshot.ArtifactRevisionId ?? snapshot.ProducedArtifactRevisionId;
                    if (!string.IsNullOrWhiteSpace(revisionId))
                    {
                        await WriteEventAsync(null, "done", JsonSerializer.Serialize(new
                        {
                            revisionId,
                            siteId = snapshot.ArtifactSiteId ?? snapshot.ProducedArtifactSiteId ?? siteId,
                            status = HostedSiteRevisionStatuses.Draft,
                        }), ct);
                    }
                    return;
                }
                if (snapshot.Status == RunStatuses.Cancelled)
                {
                    await WriteEventAsync(null, "cancelled", JsonSerializer.Serialize(new
                    {
                        code = "DESIGN_ARTIFACT_CANCELLED",
                        message = "设计任务已取消，未生成或发布新版本",
                    }), ct);
                    return;
                }
                if (snapshot.Status == RunStatuses.Error)
                {
                    await WriteEventAsync(
                        null,
                        "error",
                        JsonSerializer.Serialize(BuildRunFailurePayload(snapshot, "页面修改未完成，请重新发起")),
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

    private Task<DesignArtifactRun?> FindOwnedEditRunHistoryAsync(string siteId, string runId, string userId) =>
        _db.FindDesignArtifactRunHistoryAsync(x => x.Id == runId
                                                  && x.UserId == userId
                                                  && x.TargetSiteId == siteId
                                                  && x.Operation == DesignArtifactOperations.Edit
                                                  && x.ArtifactType == DesignArtifactTypes.WebPage
                                                  && x.SourceSurface == DesignArtifactSourceSurfaces.WebHosting,
            CancellationToken.None);

    // 与查询（GetRun 读历史、不按作用域）同一口径：任务存在就不许回「不存在」。分支重新部署后
    // 它可能还登记在上一版 revision 名下，接管或说明原因交给取消协调器按作用域判（#135）。
    private async Task<DesignArtifactRun?> FindOwnedEditableRunAsync(string siteId, string runId, string userId) =>
        await _db.DesignArtifactRuns.Find(x => x.Id == runId
                                         && x.UserId == userId
                                         && x.TargetSiteId == siteId
                                         && x.Operation == DesignArtifactOperations.Edit
                                         && x.ArtifactType == DesignArtifactTypes.WebPage
                                         && x.SourceSurface == DesignArtifactSourceSurfaces.WebHosting)
            .FirstOrDefaultAsync(CancellationToken.None);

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
            _logger.LogWarning(ex, "网页修改取消状态 Redis 投影暂不可用 runId={RunId}", run.Id);
        }
    }

    [HttpGet("revisions")]
    public async Task<IActionResult> ListRevisions(string siteId)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var current = await _sites.GetRevisionEntryHtmlAsync(siteId, userId, CancellationToken.None);
            await _revisions.EnsureCurrentSnapshotAsync(
                siteId,
                userId,
                current,
                CancellationToken.None);
            var items = await _revisions.ListAsync(siteId, userId, CancellationToken.None);
            var publishedOrder = await _db.HostedSiteRevisions.Find(x => x.SiteId == siteId
                    && x.Status == HostedSiteRevisionStatuses.Published && x.PublishedContentVersion != null)
                .Project(x => new { x.Id, x.PublishedContentVersion }).SortBy(x => x.PublishedContentVersion).ThenBy(x => x.Id)
                .ToListAsync(CancellationToken.None);
            var numbers = publishedOrder.Select((item, index) => (item.Id, Number: (long)index + 1)).ToDictionary(item => item.Id, item => item.Number);
            var runIds = items.Select(item => item.SourceRunId).OfType<string>().Distinct().ToArray();
            var inputProjection = Builders<DesignArtifactRun>.Projection
                .Include(x => x.Id)
                .Include(x => x.Instruction)
                .Include(x => x.BrowserQuality)
                .Include(x => x.DesignDirection!.ReferenceSiteId)
                .Include($"{nameof(DesignArtifactRun.UploadedSources)}.{nameof(DesignUploadedSource.AttachmentId)}")
                .Include($"{nameof(DesignArtifactRun.UploadedSources)}.{nameof(DesignUploadedSource.FileName)}")
                .Include($"{nameof(DesignArtifactRun.UploadedSources)}.{nameof(DesignUploadedSource.Content)}")
                .Include($"{nameof(DesignArtifactRun.ReferenceImages)}.{nameof(DesignReferenceImage.AttachmentId)}")
                .Include($"{nameof(DesignArtifactRun.ReferenceImages)}.{nameof(DesignReferenceImage.FileName)}")
                .Include($"{nameof(DesignArtifactRun.ReferenceImages)}.{nameof(DesignReferenceImage.Size)}")
                .Include($"{nameof(DesignArtifactRun.KnowledgeReferences)}.{nameof(DesignKnowledgeSnapshot.Title)}")
                .Include($"{nameof(DesignArtifactRun.DesignDirection)}.{nameof(DesignArtifactDesignDirection.ReferenceSiteTitle)}");
            var sourceRuns = runIds.Length == 0
                ? new Dictionary<string, DesignArtifactRun>()
                : (await _db.DesignArtifactRuns
                    .Find(x => runIds.Contains(x.Id) && x.UserId == userId)
                    .Project<DesignArtifactRun>(inputProjection)
                    .ToListAsync(CancellationToken.None)).ToDictionary(x => x.Id);
            return Ok(ApiResponse<object>.Ok(items.Select(x => ToDto(
                x, current.ContentVersion, numbers.GetValueOrDefault(x.Id),
                x.SourceRunId == null ? null : sourceRuns.GetValueOrDefault(x.SourceRunId))).ToList()));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        }
        catch (InvalidOperationException)
        {
            return BadRequest(ApiResponse<object>.Fail(
                ErrorCodes.HOSTED_SITE_HISTORY_UNAVAILABLE,
                "版本记录暂时不可用，请检查网页文件后重试"));
        }
    }

    [HttpGet("revisions/{revisionId}/preview")]
    public async Task<IActionResult> PreviewRevision(string siteId, string revisionId)
    {
        try
        {
            var userId = this.GetRequiredUserId();
            var item = await _revisions.GetAsync(siteId, revisionId, userId, CancellationToken.None);
            if (item == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本不存在"));
            // 与版本列表同一口径判「是不是线上这一版」。之前这里传 null，刚生成的唯一版本
            // 在预览区被标成「历史线上版本」，对话里却写着「正在看」当前版。
            var site = await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
            return Ok(ApiResponse<object>.Ok(new { revision = ToDto(item, site?.ContentVersion), html = item.Html }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>
    /// 发布这版草稿前核查：它连同内容血缘引用了哪些私有资料、站点此刻是否已经对外可见。
    /// requiresConfirmation 只在「已对外可见且有私有引用」时为 true——没分享过的站点发布只影响作者自己。
    /// </summary>
    [HttpGet("revisions/{revisionId}/private-sources")]
    public async Task<IActionResult> InspectRevisionPrivateSources(string siteId, string revisionId)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var revision = await _revisions.GetAsync(siteId, revisionId, userId, CancellationToken.None);
            var site = await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
            if (revision == null || site == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
            if (_privateSources == null)
                return Ok(ApiResponse<object>.Ok(HostedSitePrivateSourceResponses.ToDto(
                    HostedSitePrivateSourceReport.Empty, requiresConfirmation: false, exposed: false)));
            var exposed = await _privateSources.IsExternallyExposedAsync(site, CancellationToken.None);
            var report = await _privateSources.InspectRevisionAsync(site, revision, CancellationToken.None);
            var pending = revision.Status != HostedSiteRevisionStatuses.Published;
            return Ok(ApiResponse<object>.Ok(HostedSitePrivateSourceResponses.ToDto(
                report,
                requiresConfirmation: pending && exposed && report.HasPrivateSources,
                exposed)));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
        }
    }

    [HttpPost("revisions/{revisionId}/publish")]
    public async Task<IActionResult> PublishRevision(
        string siteId,
        string revisionId,
        [FromBody] PublishHostedSiteRevisionRequest? request = null)
    {
        if (_privateSources != null)
        {
            var userId = this.GetRequiredUserId();
            HostedSiteRevision? revision;
            try
            {
                revision = await _revisions.GetAsync(siteId, revisionId, userId, CancellationToken.None);
            }
            catch (KeyNotFoundException)
            {
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
            }
            var site = revision == null
                ? null
                : await _sites.GetByIdAsync(siteId, userId, CancellationToken.None);
            // 版本或站点读不到时交给发布服务按原有口径报错，这里不另起一套判定。
            if (revision != null && site != null)
            {
                var decision = await _privateSources.EnforceForRevisionPublishAsync(
                    site,
                    revision,
                    userId,
                    request?.ConfirmedPrivateSourceFingerprint,
                    CancellationToken.None);
                if (!decision.Allowed)
                    return Conflict(ApiResponse<object>.Fail(decision.ErrorCode, decision.Message));
            }
        }
        return await MutateRevisionAsync(siteId, revisionId, idempotencyKey: null);
    }

    [HttpPost("revisions/{revisionId}/rollback")]
    public async Task<IActionResult> RollbackRevision(
        string siteId,
        string revisionId,
        [FromHeader(Name = "Idempotency-Key")] string? idempotencyKey)
    {
        if (string.IsNullOrWhiteSpace(idempotencyKey))
            return BadRequest(ApiResponse<object>.Fail("IDEMPOTENCY_KEY_REQUIRED", "回退请求缺少 Idempotency-Key"));
        var normalized = idempotencyKey.Trim();
        if (normalized.Length is < 8 or > 128
            || normalized.Any(character => character < 0x21 || character > 0x7e))
            return BadRequest(ApiResponse<object>.Fail("IDEMPOTENCY_KEY_INVALID", "Idempotency-Key 格式不正确"));
        return await MutateRevisionAsync(siteId, revisionId, normalized);
    }

    [HttpPost("revisions/{revisionId}/reject")]
    public async Task<IActionResult> RejectRevision(
        string siteId,
        string revisionId,
        [FromBody] RejectHostedSiteRevisionRequest? request)
    {
        string? reason;
        try
        {
            reason = HostedSiteRevisionRules.NormalizeRejectionReason(request?.Reason);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }

        try
        {
            var result = await _revisions.RejectAsync(
                siteId,
                revisionId,
                this.GetRequiredUserId(),
                reason,
                CancellationToken.None);
            if (!result.Changed)
                PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
            return Ok(ApiResponse<object>.Ok(new
            {
                revision = ToDto(result.Revision, null),
                result.Changed,
            }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail("REVISION_CONFLICT", ex.Message));
        }
    }

    /// <summary>作者给这一轮修改打分。只记分，不改版本状态；能看这一版的人才能评</summary>
    [HttpPut("revisions/{revisionId}/rating")]
    public async Task<IActionResult> RateRevision(string siteId, string revisionId, [FromBody] RateHostedSiteRevisionRequest? request)
    {
        if (request?.Rating is not (>= 1 and <= 5))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择 1 到 5 分。"));
        try
        {
            var revision = await _revisions.GetAsync(siteId, revisionId, this.GetRequiredUserId(), CancellationToken.None);
            if (revision == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "这一版已经不在了，刷新后再评。"));
            await _db.HostedSiteRevisions.UpdateOneAsync(x => x.Id == revision.Id && x.SiteId == siteId,
                Builders<HostedSiteRevision>.Update.Set(x => x.Rating, request.Rating).Set(x => x.RatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);
            return Ok(ApiResponse<object>.Ok(new { rating = request.Rating }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
        }
        catch (UnauthorizedAccessException)
        {
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有能修改这个网页的人可以评价"));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail("REVISION_CONFLICT", ex.Message));
        }
    }

    private async Task<IActionResult> MutateRevisionAsync(
        string siteId,
        string revisionId,
        string? idempotencyKey)
    {
        try
        {
            var result = idempotencyKey != null
                ? await _revisions.RollbackAsync(
                    siteId,
                    revisionId,
                    this.GetRequiredUserId(),
                    idempotencyKey,
                    CancellationToken.None)
                : await _revisions.PublishAsync(
                    siteId,
                    revisionId,
                    this.GetRequiredUserId(),
                    CancellationToken.None);
            if (idempotencyKey == null
                && string.Equals(
                    result.Revision.Runtime,
                    DesignArtifactRuntimes.OpenDesign,
                    StringComparison.Ordinal)
                && !string.IsNullOrWhiteSpace(result.Revision.SourceRunId))
            {
                try
                {
                    await _publicLifecycle.BindPublishedAsync(
                        result.Revision.SourceRunId,
                        result.Revision.SiteId,
                        result.Revision.Id,
                        CancellationToken.None);
                }
                catch (Exception ex)
                {
                    // 发布本身已经成功，公共审计绑定由恢复器继续补记，不能把成功响应伪装成失败。
                    _logger.LogWarning(
                        ex,
                        "OpenDesign 草稿发布后公共生命周期绑定待恢复 runId={RunId} revisionId={RevisionId}",
                        result.Revision.SourceRunId,
                        result.Revision.Id);
                }
            }
            if (!result.Changed)
                PrdAgent.Api.Filters.ActivityLogActionFilter.Suppress(HttpContext);
            return Ok(ApiResponse<object>.Ok(new
            {
                revision = ToDto(result.Revision, result.Site.ContentVersion),
                site = result.Site,
                result.Changed,
            }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "版本或站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail("REVISION_CONFLICT", ex.Message));
        }
    }

    private static object ToDto(HostedSiteRevision item, DateTime? currentContentVersion, long versionNumber = 0, DesignArtifactRun? sourceRun = null) => new
    {
        contentVersionKey = item.PublishedContentVersion.HasValue ? HostedSiteCommentRules.VersionKey(item.PublishedContentVersion.Value) : null,
        versionLabel = versionNumber > 0 ? "V" + versionNumber : null,
        item.Id,
        item.SiteId,
        item.Status,
        item.Source,
        isCurrent = currentContentVersion.HasValue && item.PublishedContentVersion == currentContentVersion,
        item.CreatedByUserId,
        item.TextChange,
        item.ParentRevisionId,
        item.RollbackTargetRevisionId,
        item.SourceRunId,
        item.Instruction,
        item.Runtime,
        item.KnowledgeEntryIds,
        item.BasedOnContentVersion,
        item.PublishedContentVersion,
        item.CreatedAt,
        item.PublishedAt,
        item.RejectedAt,
        item.RejectedByUserId,
        item.RejectionReason,
        item.Rating,
        sourceInputs = sourceRun == null ? null : ToSourceInputs(sourceRun),
    };

    private static object ToSourceInputs(DesignArtifactRun run) => new
    {
        instruction = PrdAgent.Api.Services.Emergence.EmergenceHandoff.Visible(run.Instruction),
        referenceStyleCheck = run.BrowserQuality?.ReferenceStyleCheck
            ?? (run.DesignDirection?.ReferenceSiteId == null ? null : "unavailable"),
        attachments = (run.UploadedSources ?? []).Select(file =>
        {
            var (text, cut) = file.Preview();
            return new { file.AttachmentId, file.FileName, Size = (long?)null, TextPreview = text, PreviewTruncated = cut };
        }).Concat((run.ReferenceImages ?? []).Select(image => new
        {
            image.AttachmentId, image.FileName, Size = (long?)image.Size, TextPreview = (string?)null, PreviewTruncated = false,
        })),
        chips = run.KnowledgeReferences.Select(item => $"知识库 · {item.Title}").Concat(
            run.DesignDirection?.ReferenceSiteTitle is { Length: > 0 } title ? [$"风格参考 · {title}"] : Array.Empty<string>()),
    };

    private static object ToRunDto(DesignArtifactRun run) => new
    {
        runId = run.Id,
        run.Status,
        run.ArtifactType,
        run.Operation,
        run.SourceSurface,
        run.Runtime,
        run.Title,
        run.Progress,
        run.PhaseCode,
        run.Phase,
        run.FirstVisibleFeedbackAt,
        run.FirstPreviewAt,
        previewHtml = run.Status == RunStatuses.Error ? run.LatestPreviewHtml : null,
        previewRevision = run.Status == RunStatuses.Error ? run.LatestPreviewRevision : null,
        run.LastProgressAt,
        run.MaxStaticGapSeconds,
        run.StreamReconnectCount,
        run.LastStreamReconnectAt,
        run.BrowserQuality,
        artifactSiteId = run.ArtifactSiteId ?? run.ProducedArtifactSiteId,
        artifactRevisionId = run.ArtifactRevisionId ?? run.ProducedArtifactRevisionId,
        run.LinkedRunId,
        // 刷新之后徽章要还原，所以恢复读回也必须带上执行模型
        // （.claude/rules/ai-model-visibility.md：值一律来自后端）。
        run.ResolvedModel,
        run.ResolvedPlatform,
        run.Error,
        runtimeFailure = run.RuntimeFailure == null ? null : new
        {
            run.RuntimeFailure.Code,
            run.RuntimeFailure.IssueCodes,
            run.RuntimeFailure.RepairAttempts,
            run.RuntimeFailure.RepairBudgetExhausted,
            run.RuntimeFailure.BrowserQualityEvidence,
        },
        cancelRequested = run.CancelRequestedAt.HasValue,
        run.CancelRequestedAt,
        run.CancelledAt,
        run.CreatedAt,
        run.CompletedAt,
        styleId = run.DesignDirection?.StyleId,
        styleName = run.DesignDirection?.StyleName,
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
        uploadedSources = run.UploadedSources?.Select(item => { var (text, cut) = item.Preview(); return new { item.AttachmentId, item.FileName, item.ContentHash, textPreview = text, previewTruncated = cut }; }),
        referenceImages = run.ReferenceImages?.Select(item => new { item.AttachmentId, item.FileName, item.MimeType, item.Size }),
        knowledgeReferences = run.KnowledgeReferences.Select(item => new
        {
            item.EntryId,
            item.StoreId,
            item.StoreName,
            item.Title,
            item.ContentHash,
        }),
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

public sealed class CreateHostedSiteEditRunRequest
{
    public string? Instruction { get; set; }
    public string? Runtime { get; set; }
    public string? ModelOptionId { get; set; }
    public List<HostedSiteKnowledgeReference>? KnowledgeReferences { get; set; }

    /// <summary>截图（附件编号，最多 3 张，仅 OpenDesign）：放进工作区 reference/ 作视觉参考。</summary>
    public List<string>? ScreenshotAttachmentIds { get; set; }

    /// <summary>补充资料（附件编号，最多 5 个）：作为事实来源。</summary>
    public List<string>? AttachmentIds { get; set; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; set; }
}

/// <summary>发布草稿的可选请求体；老前端不带请求体照样能发布没有私有引用的站点。</summary>
public sealed class PublishHostedSiteRevisionRequest
{
    /// <summary>站点已对外可见且这版引用了私有资料时必填：作者确认过的私有引用指纹。</summary>
    public string? ConfirmedPrivateSourceFingerprint { get; set; }
}

public sealed class HostedSiteKnowledgeReference
{
    public string? EntryId { get; set; }
    public string? StoreId { get; set; }
    public string? ContentHash { get; set; }
}

public sealed class RateHostedSiteRevisionRequest
{
    public int? Rating { get; set; }
}

public sealed class RejectHostedSiteRevisionRequest
{
    public string? Reason { get; set; }
}
