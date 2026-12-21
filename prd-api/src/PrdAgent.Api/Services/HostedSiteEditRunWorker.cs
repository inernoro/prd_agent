using PrdAgent.Core.Security;
using System.Text;
using System.Text.Json;
using System.Runtime.CompilerServices;
using MongoDB.Driver;
using PrdAgent.Api.Filters;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

/// <summary>
/// 统一设计产物后台执行器。首版执行网页生成与网页微调；HTTP 只创建任务，
/// 生成、产物落库与终态写入均在服务器端闭环。
/// </summary>
public sealed class HostedSiteEditRunWorker : BackgroundService
{
    private readonly PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? _taskExecutions;
    private static readonly TimeSpan RunTtl = TimeSpan.FromHours(24);
    internal static readonly TimeSpan LeaseDuration = TimeSpan.FromMinutes(2);
    internal static readonly TimeSpan RecoveryInterval = TimeSpan.FromSeconds(15);
    internal static readonly TimeSpan QueueRecoveryDelay = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan CodeFilmSlotProbeInterval = TimeSpan.FromSeconds(10);
    private const int MaxModelInputChars = 240_000;

    /// <summary>同一 revision 的执行进程退出后（进程重启）给用户的原因。</summary>
    internal const string RestartInterruptedMessage = "生成服务中途失去连接，请重新发起";

    /// <summary>
    /// 分支推了新 commit、CDS 重新部署后，上一版进程留下的任务已无人执行时给用户的原因。
    /// 外因在前（external-cause-first）：用户要知道的是「分支重新部署了」，不是「租约过期」。
    /// </summary>
    internal const string RedeployInterruptedMessage = "分支重新部署，正在进行的生成被中断，请重新发起";

    /// <summary>
    /// 上一版 revision 的租约到期后再多等这么久才接管，给时钟偏差与最后一次续租留余量。
    /// 最坏收敛时间 = 租约（2 分钟）+ 本余量 + 一个恢复周期（15 秒），约 2 分 45 秒。
    /// </summary>
    internal static readonly TimeSpan RetiredRevisionAdoptionGrace = TimeSpan.FromSeconds(30);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IRunQueue _queue;
    private readonly IRunEventStore _events;
    private readonly ILogger<HostedSiteEditRunWorker> _logger;
    private readonly IReadOnlyList<Uri> _codeFilmSlots;
    private readonly int _codeFilmMinimumSlots;
    private readonly IReadOnlyList<Uri> _deliveryReplicas;
    private readonly Uri? _deliveryPrimary;
    private readonly int _parallelism;
    private readonly string _instanceId = $"{Environment.MachineName}:{Guid.NewGuid():N}";

    public HostedSiteEditRunWorker(
        IServiceScopeFactory scopeFactory,
        IRunQueue queue,
        IRunEventStore events,
        ILogger<HostedSiteEditRunWorker> logger,
        PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? taskExecutions = null,
        IConfiguration? configuration = null)
    {
        _taskExecutions = taskExecutions;
        _scopeFactory = scopeFactory;
        _queue = queue;
        _events = events;
        _logger = logger;
        _codeFilmSlots = configuration == null ? [] : OpenDesignTransportResolver.CodeFilmSlots(configuration);
        _codeFilmMinimumSlots = OpenDesignTransportResolver.CodeFilmMinimumSlots(configuration);
        _parallelism = configuration == null ? 1 : ResolveParallelism(configuration);
        _deliveryReplicas = configuration == null ? [] : OpenDesignTransportResolver.DeliveryReplicas(configuration);
        _deliveryPrimary = _deliveryReplicas.Count == 0 ? null : OpenDesignTransportResolver.Resolve(configuration!).BaseUrl;
    }

    internal static int ResolveParallelism(IConfiguration configuration)
    {
        if (OpenDesignTransportResolver.Resolve(configuration).Transport != OpenDesignTransport.CdsSession)
            return 1;
        return Math.Clamp(configuration.GetValue<int?>("DesignRuntime:OpenDesign:SessionConcurrency") ?? 1, 1, 8);
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var recovery = ReconcileLoopAsync(stoppingToken);
        var workers = Enumerable.Range(0, _parallelism).Select(index =>
            ConsumeQueueAsync(RunKinds.DesignArtifact, null, stoppingToken,
                secondaryKind: _codeFilmSlots.Count == 0 && index == 0 ? RunKinds.CodeFilm : null,
                shareDelivery: _deliveryPrimary != null))
            .Concat(_deliveryReplicas.Select(replica => ConsumeQueueAsync(
                RunKinds.InformationDelivery, null, stoppingToken, slotReady: false, deliveryReplica: replica)));
        return Task.WhenAll(_codeFilmSlots.Count == 0
            ? workers.Append(recovery)
            : workers.Append(recovery).Append(ConsumeCodeFilmQueueAsync(stoppingToken)));
    }

    private async Task ConsumeCodeFilmQueueAsync(CancellationToken stoppingToken)
    {
        var startupPlan = await Task.WhenAll(_codeFilmSlots.Select(async slot =>
            (Slot: slot, Ready: await ProbeServiceSlotAsync(slot, stoppingToken))));
        var readyCount = startupPlan.Count(slot => slot.Ready);
        _logger.Log(readyCount < _codeFilmMinimumSlots ? LogLevel.Warning : LogLevel.Information,
            "代码视频启动槽位规划 configured={Configured} ready={Ready} targetMinimum={TargetMinimum}",
            startupPlan.Length, readyCount, _codeFilmMinimumSlots);

        await Task.WhenAll(startupPlan.Select(slot =>
            ConsumeQueueAsync(RunKinds.CodeFilm, slot.Slot, stoppingToken, slot.Ready)));
    }

    private async Task<bool> ProbeServiceSlotAsync(Uri slot, CancellationToken ct)
    {
        using var scope = _scopeFactory.CreateScope();
        var executor = scope.ServiceProvider.GetRequiredService<OpenDesignServiceArtifactExecutor>();
        return await executor.ProbeServiceSlotAsync(slot, ct);
    }

    private async Task ReconcileLoopAsync(CancellationToken stoppingToken)
    {
        var queueWatch = new QuickCreationQueueWatch();
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await ReconcileAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "设计产物 Run 恢复扫描失败");
            }
            try
            {
                using var scope = _scopeFactory.CreateScope();
                await queueWatch.CheckAsync(scope.ServiceProvider, _codeFilmSlots, DateTime.UtcNow, _logger, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                _logger.LogError(ex, "快速创作排队检查失败");
            }
            await Task.Delay(RecoveryInterval, stoppingToken);
        }
    }

    private async Task ConsumeQueueAsync(
        string kind, Uri? codeFilmSlot, CancellationToken stoppingToken,
        bool slotReady = true, string? secondaryKind = null, Uri? deliveryReplica = null, bool shareDelivery = false)
    {
        var serviceSlot = codeFilmSlot ?? deliveryReplica;
        var nextProbeAt = deliveryReplica == null ? DateTime.UtcNow + CodeFilmSlotProbeInterval : DateTime.MinValue;
        var slotQueue = codeFilmSlot == null ? null : RunKinds.CodeFilmSlotQueue(codeFilmSlot.AbsoluteUri);
        var preferSecondary = false;
        // 主服务在原有队列与信息传递之间轮转，副本只取信息传递。没有配置副本时沿用原队列。
        var preferDelivery = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            string? runId = null;
            try
            {
                if (serviceSlot != null)
                {
                    if (DateTime.UtcNow >= nextProbeAt)
                    {
                        var firstProbe = nextProbeAt == DateTime.MinValue;
                        var ready = await ProbeServiceSlotAsync(serviceSlot, stoppingToken);
                        nextProbeAt = DateTime.UtcNow + CodeFilmSlotProbeInterval;
                        if (firstProbe || slotReady != ready)
                            _logger.Log(ready ? LogLevel.Information : LogLevel.Warning,
                                "OpenDesign 执行槽状态变化 kind={Kind} slot={Slot} ready={Ready}", kind, serviceSlot, ready);
                        slotReady = ready;
                    }
                    if (!slotReady)
                    {
                        await Task.Delay(CodeFilmSlotProbeInterval, stoppingToken);
                        continue;
                    }
                }

                if (shareDelivery && preferDelivery)
                    runId = await _queue.DequeueAsync(RunKinds.InformationDelivery, TimeSpan.Zero, stoppingToken);
                if (runId == null && secondaryKind != null)
                {
                    var first = preferSecondary ? secondaryKind : kind;
                    var second = preferSecondary ? kind : secondaryKind;
                    preferSecondary = !preferSecondary;
                    runId = await _queue.DequeueAsync(first, TimeSpan.Zero, stoppingToken)
                        ?? await _queue.DequeueAsync(second, TimeSpan.Zero, stoppingToken);
                }
                else if (runId == null)
                {
                    if (slotQueue != null)
                        runId = await _queue.DequeueAsync(slotQueue, TimeSpan.Zero, stoppingToken);
                    runId ??= await _queue.DequeueAsync(kind, shareDelivery ? TimeSpan.Zero : TimeSpan.FromSeconds(1), stoppingToken);
                }
                if (shareDelivery)
                {
                    if (runId == null && !preferDelivery)
                        runId = await _queue.DequeueAsync(RunKinds.InformationDelivery, TimeSpan.Zero, stoppingToken);
                    preferDelivery = !preferDelivery;
                }
                if (string.IsNullOrWhiteSpace(runId))
                {
                    await Task.Delay(250, stoppingToken);
                    continue;
                }
                await ProcessAsync(runId, CancellationToken.None, codeFilmSlot, deliveryReplica);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "设计产物队列读取或恢复失败");
            }
        }
    }

    internal async Task ProcessAsync(string runId, CancellationToken ct, Uri? codeFilmSlot = null, Uri? deliveryReplica = null)
    {
        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
        var publicLifecycle = scope.ServiceProvider.GetRequiredService<IWebPageDesignArtifactLifecycleAdapter>();
        var lifecycle = scope.ServiceProvider.GetRequiredService<IDesignArtifactLifecycleService>();
        if (deliveryReplica != null)
        {
            if (!_deliveryReplicas.Contains(deliveryReplica)) throw new InvalidOperationException("未配置的信息传递副本");
            var queued = await db.DesignArtifactRuns.Find(item => item.Id == runId
                && item.DeploymentSlug == DeploymentScope.Current && item.Status == RunStatuses.Queued
                && item.DeliveryWaitingSince == null && item.LeaseOwnerId == null && item.CancelRequestedAt == null)
                .FirstOrDefaultAsync(ct);
            if (queued == null) return;
            var target = OpenDesignTransportResolver.QueueForRun(queued, _codeFilmSlots, true);
            if (target != RunKinds.InformationDelivery)
            {
                await _queue.EnqueueAsync(target, runId, ct);
                return;
            }
        }
        if (codeFilmSlot != null)
        {
            // 旧队列消息可能在新版本上线前已写入。认领前转交，避免扣住另一个槽。
            var boundSlot = await db.DesignArtifactRuns.Find(item => item.Id == runId
                    && item.DeploymentSlug == DeploymentScope.Current && item.Status == RunStatuses.Queued)
                .Project(item => item.CodeFilmRuntimeSlot).FirstOrDefaultAsync(ct);
            if (boundSlot != null && boundSlot != codeFilmSlot.AbsoluteUri
                && _codeFilmSlots.Any(slot => slot.AbsoluteUri == boundSlot))
            {
                await _queue.EnqueueAsync(RunKinds.CodeFilmSlotQueue(boundSlot), runId, ct);
                return;
            }
        }
        var leaseOwner = $"{_instanceId}:{Guid.NewGuid():N}";
        var run = await TryClaimWithLifecycleAsync(
            db,
            lifecycle,
            runId,
            leaseOwner,
            DateTime.UtcNow,
            LeaseDuration,
            ct);
        if (run == null) return;
        if (run.QuickCreation != null)
        {
            var startedAt = DateTime.UtcNow;
            var started = await db.DesignArtifactRuns.UpdateOneAsync(
                item => item.Id == runId && item.DeploymentSlug == DeploymentScope.Current
                    && item.Status == RunStatuses.Running && item.LeaseOwnerId == leaseOwner,
                Builders<DesignArtifactRun>.Update.Set(item => item.ExecutionStartedAt, startedAt),
                cancellationToken: ct);
            if (started.ModifiedCount != 1) return;
            run.ExecutionStartedAt = startedAt;
        }
        // 暂停请求会撤销模型执行许可。等执行器和心跳都退出原许可作用域后，
        // 由任务调度方核对本次租约和用户的停止请求，只确认停止，不再提交生成结果。
        bool acknowledgeStop;
        try
        {
            // 重启替换不离开原付费执行许可。已提交的轮次只验收原结果，不重新申请执行权。
            await using var attempt = run.DeliverySessionContainers && run.WorkspaceResultAssetKey != null
                ? new TaskExecutionAttempt(null, false)
                : await TaskExecutionAttempt.AcquireAsync(_taskExecutions, run.TaskPermitId, run.Id);
            if (attempt.ShouldSkip) return;
            while (true)
            {
                try
                {
                    acknowledgeStop = await ExecuteClaimedAsync(scope, db, publicLifecycle, run, leaseOwner,
                        codeFilmSlot, deliveryReplica, attempt, ct);
                    break;
                }
                catch (OutlineRepairReady repair)
                {
                    // 旧工作区已停止，心跳和取消监听也已退出。沿用同一执行许可，不重新入队。
                    run = repair.Next;
                    leaseOwner = run.LeaseOwnerId!;
                    ct.ThrowIfCancellationRequested();
                    if (await HandOffNewerAnswerAsync(db, run, leaseOwner)) return;
                }
                catch (DeliveryWorkspaceInterruptedException interrupted)
                {
                    ct.ThrowIfCancellationRequested();
                    var nextOwner = $"{_instanceId}:{Guid.NewGuid():N}";
                    var resumed = await CanContinueDeliveryAsync(run, attempt.Lease, ct)
                        ? await TryRotateInterruptedDeliveryAsync(db, run, interrupted.SessionId, interrupted.Deadline,
                            nextOwner, DateTime.UtcNow, interrupted.CdsProjectId)
                        : null;
                    if (resumed != null)
                    {
                        leaseOwner = nextOwner;
                        run = resumed;
                        _logger.LogWarning("CDS 重启，收到原会话停止回执，同一任务核对一次恢复条件 run={RunId} oldSession={SessionId}",
                            run.Id, interrupted.SessionId);
                        continue;
                    }

                    // 已经赢得提交权的回传优先。写入途中不换租约、不判失败，由原有结果对账接续。
                    var current = await db.DesignArtifactRuns.Find(item => item.Id == runId
                        && item.DeploymentSlug == DeploymentScope.Current && item.LeaseOwnerId == leaseOwner
                        && item.Status == RunStatuses.Running && item.DeliveryRuntimeSessionId == interrupted.SessionId)
                        .FirstOrDefaultAsync(ct);
                    if (current?.LeaseExpiresAt == null || current.LeaseExpiresAt <= DateTime.UtcNow) return;
                    acknowledgeStop = current.CancelRequestedAt != null;
                    if (acknowledgeStop) break;
                    if (current.WorkspaceResultAssetKey != null)
                    {
                        run = current;
                        continue;
                    }
                    if (current.WorkspacePendingResultAssetKey != null || current.WorkspacePendingResultAttemptId != null) return;
                    await MarkErrorAsync(runId, interrupted.Message, leaseOwner,
                        new OpenDesignRemoteDiagnosticException("agent_session_interrupted_by_cds_restart", interrupted.Message));
                    break;
                }
            }
        }
        catch (TaskExecutionAdmissionException ex) when (ex.Code == "TASK_EXECUTION_LEASE_INVALID")
        {
            // 用户暂停恰好与阶段更新并发时，前一次写入也可能先被拒绝。
            if (!await HasRequestedCancellationAsync(db, runId, leaseOwner)) throw;
            acknowledgeStop = true;
        }
        if (acknowledgeStop)
            await MarkCancelledAsync(runId, "设计任务已取消，未生成或发布新版本", leaseOwner);
    }

    private async Task<bool> CanContinueDeliveryAsync(DesignArtifactRun run, TaskExecutionLease? lease, CancellationToken ct) =>
        run.DeliveryWorkspaceRestart == null && run.DeliveryOutlineRepair == null
        && _taskExecutions != null && lease is { IsLost: false }
        && lease.Proof.RunId == run.Id && lease.Proof.PermitId == run.TaskPermitId
        && await _taskExecutions.ValidateAsync(lease.Proof, beforeDispatch: false, ct);

    internal static async Task<DesignArtifactRun?> TryRotateInterruptedDeliveryAsync(MongoDbContext db,
        DesignArtifactRun run, string sessionId, DateTime deadline, string nextOwner, DateTime now, string cdsProjectId)
    {
        if (!run.DeliverySessionContainers || run.DeliveryTemplateId == null || run.DeliveryWorkspaceRestart != null
            || run.DeliveryOutlineRepair != null || run.Runtime != DesignArtifactRuntimes.OpenDesign || run.DeploymentSlug != DeploymentScope.Current
            || string.IsNullOrWhiteSpace(run.TaskPermitId) || string.IsNullOrWhiteSpace(run.RuntimeConnectionId)
            || string.IsNullOrWhiteSpace(cdsProjectId) || string.IsNullOrWhiteSpace(sessionId) || run.DeliveryRuntimeSessionId != sessionId
            || string.IsNullOrWhiteSpace(nextOwner) || nextOwner == run.LeaseOwnerId || string.IsNullOrWhiteSpace(run.LeaseOwnerId)
            || deadline <= now || run.WorkspaceInputAssetKey == null || run.WorkspaceInputSha256 == null
            || run.WorkspaceBaseRevision == null) return null;
        // 旧工作区的下载、模型、预览与结果票据都绑定 LeaseOwnerId。该写入和旧结果的预占互斥。
        var f = Builders<DesignArtifactRun>.Filter;
        var turn = f.Eq(item => item.DeliveryTurnRevision, run.DeliveryTurnRevision);
        if (run.DeliveryTurnRevision == 0) turn |= f.Exists(item => item.DeliveryTurnRevision, false);
        var filter = DesignArtifactWorkspaceBroker.BuildActiveWorkspaceFilter(run.Id, run.LeaseOwnerId, now)
            & turn & f.Where(item => item.DeploymentSlug == DeploymentScope.Current && item.UserId == run.UserId
                && item.DeliverySessionContainers && item.DeliveryTemplateId == run.DeliveryTemplateId
                && item.Runtime == run.Runtime && item.RuntimeConnectionId == run.RuntimeConnectionId
                && item.TaskPermitId == run.TaskPermitId && item.DeliveryRuntimeSessionId == sessionId
                && item.DeliveryWorkspaceRestart == null && item.DeliveryOutlineRepair == null && item.DeliveryWaitingSince == null
                && item.CancelRequestedAt == null && item.DeliveryArchive == null && item.DeliveryCorrectionsClosedAt == null
                && item.WorkspaceInputAssetKey == run.WorkspaceInputAssetKey && item.WorkspaceInputSha256 == run.WorkspaceInputSha256
                && item.WorkspaceBaseRevision == run.WorkspaceBaseRevision && item.WorkspaceResultAssetKey == null
                && item.WorkspacePendingResultAssetKey == null && item.WorkspacePendingResultAttemptId == null
                && item.WorkspacePendingResultWriteState == null && item.WorkspaceRejectedResultAssetKey == null);
        return await db.DesignArtifactRuns.FindOneAndUpdateAsync(filter, Builders<DesignArtifactRun>.Update
            .Set(item => item.LeaseOwnerId, nextOwner).Set(item => item.LeaseExpiresAt, now + LeaseDuration)
            .Min(item => item.RuntimeTicketExpiresAt, (DateTime?)deadline)
            .Set(item => item.DeliveryWorkspaceRestart, new InformationDeliveryWorkspaceRestart(
                sessionId, run.DeliveryTurnRevision, now, deadline, cdsProjectId))
            .Max(item => item.UpdatedAt, now),
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, CancellationToken.None);
    }

    private sealed class OutlineRepairReady(DesignArtifactRun next) : Exception
    {
        public DesignArtifactRun Next { get; } = next;
    }

    // 仅同一付费轮次内修正一次。已确认停止、结果和原许可三者缺一都不能再发起模型调用。
    internal static async Task<DesignArtifactRun?> TryStageOutlineRepairAsync(MongoDbContext db,
        DesignArtifactRun current, DeliveryWorkspaceCompletion completed, string owner, DateTime now, string? practiceHash = null)
    {
        if (!current.DeliverySessionContainers || current.DeliveryTemplateId == null
            || current.Runtime != DesignArtifactRuntimes.OpenDesign || current.DeploymentSlug != DeploymentScope.Current
            || current.DeliveryWorkspaceRestart != null || current.DeliveryOutlineRepair != null
            || current.DeliveryTurnRevision != current.DeliveryCorrectionRevision
            || string.IsNullOrWhiteSpace(current.TaskPermitId) || string.IsNullOrWhiteSpace(current.RuntimeConnectionId)
            || string.IsNullOrWhiteSpace(current.LeaseOwnerId) || string.IsNullOrWhiteSpace(owner) || current.LeaseOwnerId == owner
            || string.IsNullOrWhiteSpace(completed.SessionId) || string.IsNullOrWhiteSpace(completed.CdsProjectId)
            || current.DeliveryRuntimeSessionId != completed.SessionId || current.RuntimeTicketExpiresAt is not { } expires
            || current.WorkspaceResultAssetKey == null || current.WorkspaceResultSha256 == null
            || current.WorkspaceInputAssetKey == null || current.WorkspaceInputSha256 == null || current.WorkspaceBaseRevision == null)
            return null;

        var deadline = completed.Deadline < expires ? completed.Deadline : expires;
        if (deadline <= now.AddSeconds(15)) return null;
        var f = Builders<DesignArtifactRun>.Filter;
        var version = current.DeliveryTurnRevision;
        var revision = f.Eq(r => r.DeliveryCorrectionRevision, version);
        var turn = f.Eq(r => r.DeliveryTurnRevision, version);
        if (version == 0)
        {
            revision |= f.Exists(r => r.DeliveryCorrectionRevision, false);
            turn |= f.Exists(r => r.DeliveryTurnRevision, false);
        }
        // 原回复和已提交草稿不改写。作者补答先到时 CAS 失败，由常规续答逻辑按新的许可处理。
        var where = DesignArtifactWorkspaceBroker.BuildActiveWorkspaceFilter(current.Id, current.LeaseOwnerId, now)
            & revision & turn & f.Where(r => r.DeploymentSlug == DeploymentScope.Current && r.UserId == current.UserId
                && r.DeliverySessionContainers && r.DeliveryTemplateId == current.DeliveryTemplateId
                && r.Runtime == current.Runtime && r.RuntimeConnectionId == current.RuntimeConnectionId
                && r.DeliveryRuntimeSessionId == completed.SessionId && r.TaskPermitId == current.TaskPermitId
                && r.DeliveryWorkspaceRestart == null && r.DeliveryOutlineRepair == null && r.DeliveryNextPermitId == null
                && r.DeliveryWaitingSince == null && r.DeliveryArchive == null && r.DeliveryCorrectionsClosedAt == null
                && r.WorkspaceInputAssetKey == current.WorkspaceInputAssetKey && r.WorkspaceInputSha256 == current.WorkspaceInputSha256
                && r.WorkspaceBaseRevision == current.WorkspaceBaseRevision && r.RuntimeTicketExpiresAt == current.RuntimeTicketExpiresAt
                && r.WorkspaceResultAssetKey == current.WorkspaceResultAssetKey && r.WorkspaceResultSha256 == current.WorkspaceResultSha256
                && r.WorkspacePendingResultAssetKey == null && r.WorkspacePendingResultAttemptId == null
                && r.WorkspacePendingResultWriteState == null && r.WorkspaceRejectedResultAssetKey == null);
        var saved = new InformationDeliveryCheckpoint(current.WorkspaceResultAssetKey, current.WorkspaceResultSha256,
            current.WorkspaceBaseRevision, current.WorkspaceInputSha256, version, current.DeploymentSlug, now);
        var changes = Builders<DesignArtifactRun>.Update
            .Set(r => r.DeliveryCheckpoint, saved).Set(r => r.DeliveryAppliedRevision, version)
            .Set(r => r.DeliveryOutlineRepair, new InformationDeliveryOutlineRepair(completed.SessionId, version, now, deadline, completed.CdsProjectId)
                { PracticeHash = practiceHash })
            .Set(r => r.LeaseOwnerId, owner).Set(r => r.LeaseExpiresAt, now + LeaseDuration)
            .Set(r => r.RuntimeTicketExpiresAt, deadline)
            .Set(r => r.WorkspaceInputAssetKey, null).Set(r => r.WorkspaceInputSha256, null)
            .Set(r => r.WorkspaceResultAssetKey, null).Set(r => r.WorkspaceResultSha256, null)
            .Set(r => r.WorkspaceBaseRevision, null).Set(r => r.WorkspaceManifestSha256, null)
            .Set(r => r.DeliveryRuntimeSessionId, null).Set(r => r.DeliverySavedResultRecoveryAttemptedAt, null)
            .Set(r => r.LatestPreviewHtml, null).Set(r => r.DeliveryPreviewFiles, null).Max(r => r.UpdatedAt, now);
        return await db.DesignArtifactRuns.FindOneAndUpdateAsync(where, changes,
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, CancellationToken.None);
    }

    private async Task<bool> ExecuteClaimedAsync(
        IServiceScope scope, MongoDbContext db, IWebPageDesignArtifactLifecycleAdapter publicLifecycle,
        DesignArtifactRun run, string leaseOwner, Uri? codeFilmSlot, Uri? deliveryReplica,
        TaskExecutionAttempt taskExecutionAttempt, CancellationToken ct)
    {
        var runId = run.Id;
        if (_deliveryPrimary != null && OpenDesignTransportResolver.IsServiceDelivery(run)
            && run.DeliveryServiceSlot == null && run.WorkspaceResultAssetKey == null)
        {
            var slot = (deliveryReplica ?? _deliveryPrimary).AbsoluteUri;
            var now = DateTime.UtcNow;
            var assigned = await db.DesignArtifactRuns.UpdateOneAsync(
                item => item.Id == runId && item.DeploymentSlug == DeploymentScope.Current
                    && item.Status == RunStatuses.Running && item.LeaseOwnerId == leaseOwner
                    && item.LeaseExpiresAt > now && item.DeliveryServiceSlot == null,
                Builders<DesignArtifactRun>.Update.Set(item => item.DeliveryServiceSlot, slot),
                cancellationToken: ct);
            if (assigned.ModifiedCount != 1) return false;
            run.DeliveryServiceSlot = slot;
            _logger.LogInformation("信息传递分配独立工作区 run={RunId} slot={Slot}", runId, slot);
        }
        if (run.ArtifactType == DesignArtifactTypes.CodeFilm && codeFilmSlot != null
            && run.CodeFilmRuntimeSlot == null && run.ResumeFilmFromRunId == null)
        {
            var slot = codeFilmSlot.AbsoluteUri;
            var now = DateTime.UtcNow;
            var assigned = await db.DesignArtifactRuns.UpdateOneAsync(
                item => item.Id == runId && item.DeploymentSlug == DeploymentScope.Current
                    && item.Status == RunStatuses.Running && item.LeaseOwnerId == leaseOwner
                    && item.LeaseExpiresAt > now && item.CodeFilmRuntimeSlot == null,
                Builders<DesignArtifactRun>.Update.Set(item => item.CodeFilmRuntimeSlot, slot),
                cancellationToken: ct);
            if (assigned.ModifiedCount != 1) return false;
            run.CodeFilmRuntimeSlot = slot;
        }
        using var taskExecutionScope = TaskExecutionContext.Enter(taskExecutionAttempt.Lease?.Identity
            ?? TaskExecutionContext.ForRun(run.TaskPermitId, run.Id));

        var projection = new RunProjection(_logger, runId);
        var meta = new RunMeta
        {
            TaskPermitId = run.TaskPermitId,
            RunId = runId,
            Kind = RunKinds.DesignArtifact,
            CreatedByUserId = run.UserId,
            CreatedAt = run.CreatedAt,
        };
        if (string.IsNullOrWhiteSpace(run.UserId) || string.IsNullOrWhiteSpace(run.Instruction))
        {
            await MarkErrorAsync(runId, "设计任务参数不完整", leaseOwner);
            return false;
        }

        meta.Status = RunStatuses.Running;
        meta.StartedAt ??= DateTime.UtcNow;

        var sites = scope.ServiceProvider.GetRequiredService<IHostedSiteService>();
        var revisions = scope.ServiceProvider.GetRequiredService<IHostedSiteRevisionService>();
        var activityRecorder = scope.ServiceProvider.GetRequiredService<IActivityActionRecorder>();
        var knowledgeSnapshots = scope.ServiceProvider.GetRequiredService<IDesignKnowledgeSnapshotResolver>();
        var executor = run.DeliverySessionContainers
            ? scope.ServiceProvider.GetRequiredService<OpenDesignRemoteArtifactExecutor>()
            : scope.ServiceProvider.GetServices<IDesignArtifactExecutor>()
                .FirstOrDefault(x => x.Runtime == run.Runtime && x.Supports(run.ArtifactType, run.Operation));

        using var executionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var initialLeaseDeadline = run.LeaseExpiresAt ?? DateTime.UtcNow;
        var heartbeatTask = MaintainHeartbeatAsync(db, run.Id, leaseOwner, initialLeaseDeadline, executionCts);
        var cancellationWatchTask = WatchForCancellationAsync(db, run.Id, leaseOwner, executionCts);
        try
        {
            executionCts.Token.ThrowIfCancellationRequested();
            await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
            var restarting = run.DeliveryWorkspaceRestart is { } restart
                && run.WorkspaceInputAssetKey != null && run.WorkspaceResultAssetKey == null
                && restart.TurnRevision == run.DeliveryTurnRevision;
            var revising = run.DeliveryOutlineRepair?.TurnRevision == run.DeliveryCorrectionRevision
                && run.WorkspaceInputAssetKey == null && run.WorkspaceResultAssetKey == null;
            await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection, 8,
                revising ? "章节与作者要求不符，已保留草稿，正在核对原资料" :
                restarting ? "CDS 重启，正在核对本轮原始资料和执行权限" :
                run.Operation == DesignArtifactOperations.Edit ? "正在读取当前页面" : "正在整理知识与页面目标",
                DesignArtifactPhaseCodes.ReadingSources);
            if (executor == null)
                throw new InvalidOperationException("所选设计执行器尚未部署或不支持当前任务，请先使用 MAP 模型");

            // 在直连、运行时代理与 MAP 执行器分流前处理旧许可。只有持有该任务租约的执行者才能替换调用方。
            if (run.QuickCreation != null && run.Operation == DesignArtifactOperations.Generate
                && TaskExecutionContext.Current?.Lease is { } currentLease)
                await DesignArtifactGatewayGrantService.UpgradeQueuedCallerAsync(
                    scope.ServiceProvider.GetRequiredService<LlmGatewayDataContext>().Database,
                    scope.ServiceProvider.GetRequiredService<IConfiguration>(), run, currentLease, executionCts.Token);

            HostedSiteEditableEntry? editable = null;
            HostedSiteRevision? parent = null;
            if (run.Operation == DesignArtifactOperations.Edit)
            {
                if (string.IsNullOrWhiteSpace(run.TargetSiteId))
                    throw new InvalidOperationException("页面修改任务缺少目标站点");
                editable = await sites.GetEditableEntryHtmlAsync(run.TargetSiteId, run.UserId, CancellationToken.None);
                if (!await RenewLeaseAsync(
                        db,
                        run.Id,
                        leaseOwner,
                        DateTime.UtcNow,
                        LeaseDuration,
                        CancellationToken.None))
                    throw new DesignArtifactRunLeaseLostException(run.Id);
                parent = await revisions.EnsureCurrentSnapshotAsync(
                    run.TargetSiteId,
                    run.UserId,
                    editable,
                    executionCts.Token);
                executionCts.Token.ThrowIfCancellationRequested();
            }

            var knowledgeChars = run.KnowledgeReferences.Sum(x => x.Content.Length);
            var executorInputHtml = NormalizeExecutorInput(run, editable?.Html);
            if ((executorInputHtml?.Length ?? 0) + knowledgeChars > MaxModelInputChars)
                throw new InvalidOperationException("页面与知识正文过长，首版最多支持约 24 万字符，请减少引用或精简内容");

            await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection, 18,
                revising ? "正在按原要求修正章节，最多修正一次，无需重新提交" :
                restarting ? "正在核对原工作区能否恢复，无需重复提交" :
                run.Operation == DesignArtifactOperations.Edit ? "正在理解页面结构与修改要求" : "正在规划页面结构与视觉层级",
                DesignArtifactPhaseCodes.ReadingSources);
            executionCts.Token.ThrowIfCancellationRequested();

            var output = new StringBuilder();
            var sawFirstText = false;
            DeliveryWorkspaceCompletion? completion = null;
            IReadOnlyList<DesignWorkspaceFile>? verifiedFiles = null;
            // 统一 dispatch 门必须紧贴 ExecuteAsync；OpenDesign 的 workspace Prepare/上传和
            // MapGateway 的 LLM 调用都发生在 ExecuteAsync 内，因此撤权失败时两条路径均为 0 次外发。
            await foreach (var chunk in ExecuteWithKnowledgeDispatchGuardAsync(
                               knowledgeSnapshots,
                               executor,
                               run,
                               executorInputHtml,
                               executionCts.Token))
            {
                executionCts.Token.ThrowIfCancellationRequested();
                if (chunk.VerifiedFiles != null)
                {
                    if (verifiedFiles != null)
                        throw new InvalidOperationException("设计执行器重复提交了产物文件包，请重新生成");
                    completion = chunk.Completion;
                    verifiedFiles = chunk.VerifiedFiles;
                }
                // 实际模型只在流的开头出现一次：立刻推给前端并落到 run 上，
                // 刷新或恢复时面板同样显示得出来（ai-model-visibility §3「流式实时」+ §4「存库字段」）。
                if (chunk.Type == "model" && chunk.ResolvedModel != null)
                {
                    run.ResolvedModel = chunk.ResolvedModel.Model;
                    run.ResolvedPlatform = chunk.ResolvedModel.Platform;
                    // 只改内存里的 run 不会落库——这个 worker 全程用 Update.Set 逐字段写，
                    // 漏了这一步，刷新或恢复时面板拿到的 resolvedModel 永远是 null
                    //（真验收时就是这么发现的：DTO 字段在、值是空）。
                    // 和相邻的 phase / 产物写入同一道租约闸：这个 worker 可能在模型流刚起步时
                    // 就丢了租约，恢复 worker 已经接管，而缓冲里的 model 分片才姗姗到达。
                    // 不设闸的话，掉队的 worker 会把新 worker 的模型覆盖掉，再推一条骗人的事件。
                    if (!await PersistResolvedModelAsync(
                            db,
                            runId,
                            leaseOwner,
                            run.ResolvedModel,
                            run.ResolvedPlatform,
                            DateTime.UtcNow,
                            CancellationToken.None))
                    {
                        throw new DesignArtifactRunLeaseLostException(runId);
                    }
                    await projection.WriteAsync(() => _events.AppendEventAsync(
                        RunKinds.DesignArtifact,
                        runId,
                        "model",
                        new { model = chunk.ResolvedModel.Model, platform = chunk.ResolvedModel.Platform },
                        RunTtl,
                        CancellationToken.None));
                    continue;
                }

                // OpenDesign 的阶段事件：进度只增不减（生命周期服务拒收倒退），
                // 计数发生在选路和发往上游之前，重试和未选到线路的请求也在内。
                if (chunk.Type == "phase" && chunk.Progress.HasValue && !string.IsNullOrWhiteSpace(chunk.Content))
                {
                    var calls = await ReadRuntimeModelCallCountAsync(db, runId, CancellationToken.None);
                    var phaseText = WithModelRequests(chunk.Content, calls);
                    await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection,
                        Math.Max(run.Progress, chunk.Progress.Value), phaseText,
                        chunk.PhaseCode ?? DesignArtifactPhaseCodes.ComposingPage);
                    continue;
                }

                // OpenDesign 只允许有限阶段码和整页 preview 进入用户流；模型原文与隐式推理
                // 即使未来执行器误产出，也只能留在运行时内部，不能由 MAP 二次透传。
                // Done 分片也沿用 delta 类型，但它同时带着已经过工作区合同校验的完整文件包：
                // 这份入口 HTML 必须留在服务端供 HardenExecutorOutput 校验和持久化，仍然不得作为
                // 用户可见 delta 发到 SSE。不能只按 Type 丢弃，否则会留下文件包却把入口正文清空。
                if (ConsumePrivateOpenDesignChunk(run, chunk, output))
                    continue;

                if (chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
                {
                    output.Append(chunk.Content);
                    if (!sawFirstText)
                    {
                        sawFirstText = true;
                        await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection,
                            Math.Max(run.Progress, 36), "页面已经开始生成",
                            DesignArtifactPhaseCodes.ComposingPage);
                    }
                    await projection.WriteAsync(() => _events.AppendEventAsync(
                        RunKinds.DesignArtifact,
                        runId,
                        "delta",
                        new { text = chunk.Content },
                        RunTtl,
                        CancellationToken.None));
                    continue;
                }

                if (chunk.Type == "thinking" && !string.IsNullOrEmpty(chunk.Content))
                {
                    await projection.WriteAsync(() => _events.AppendEventAsync(
                        RunKinds.DesignArtifact,
                        runId,
                        "thinking",
                        new { text = chunk.Content },
                        RunTtl,
                        CancellationToken.None));
                    continue;
                }
            }

            executionCts.Token.ThrowIfCancellationRequested();
            if (run.ArtifactType == DesignArtifactTypes.CodeFilm)
            {
                var browserFilm = run.QuickCreation?.BrowserFilm == true;
                var film = verifiedFiles?.SingleOrDefault(file => file.Path == (browserFilm ? "film-bundle.json" : "film.mp4"))
                    ?? throw new InvalidOperationException("生成后没有收到可播放的影片",
                        new OpenDesignRemoteDiagnosticException("design_output_missing", "Expected film output is missing"));
                var filmMetadata = run.QuickCreation == null ? null : DesignArtifactWorkspaceContract.ParseQuickCreationMedia(
                    verifiedFiles?.SingleOrDefault(file => file.Path == "film.json")
                    ?? throw new InvalidOperationException("没有取得成片的音轨验证结果"));
                if (browserFilm && filmMetadata != null) filmMetadata.BundleBytes = film.Size;
                QuickCreationNarrationMix? mix = null;
                string? narrationError = null;
                if (browserFilm && run.QuickCreation?.Narration is { } voice)
                {
                    await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection,
                        Math.Max(run.Progress, 96), "正在合成配音并对齐字幕", DesignArtifactPhaseCodes.ComposingPage);
                    try
                    {
                        var narration = scope.ServiceProvider.GetRequiredService<QuickCreationNarrationService>();
                        mix = await narration.CreateMixAsync(run, Convert.FromBase64String(film.ContentBase64), voice, executionCts.Token);
                    }
                    catch (Exception error) when (!executionCts.IsCancellationRequested)
                    {
                        _logger.LogWarning("快速创作配音未替换 run={RunId} code={Code}", run.Id,
                            (error as SpeechException)?.Code ?? error.GetType().Name);
                        narrationError = error is SpeechException speechError ? speechError.Message
                            : "所选豆包配音暂未生成成功，当前播放的是原配音。";
                    }
                }
                if (!await CompleteRunAsync(db, run.Id, leaseOwner, null, null,
                        run.QuickCreation?.Trial == true ? "试看待确认" : "影片已生成", DateTime.UtcNow, CancellationToken.None,
                        codeFilm: true, filmMetadata: filmMetadata, narrationMix: mix, narrationError: narrationError,
                        hostingStatus: run.QuickCreation is { BrowserFilm: true, Trial: false } ? QuickCreationHostingWorker.Pending : null))
                    throw new DesignArtifactRunLeaseLostException(run.Id);

                meta.Status = RunStatuses.Done;
                meta.EndedAt = DateTime.UtcNow;
                await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
                await projection.WriteAsync(() => _events.AppendEventAsync(RunKinds.DesignArtifact, run.Id, "done",
                    new { mediaType = film.MediaType, sha256 = film.Sha256, size = film.Size,
                        filmUrl = browserFilm ? $"/api/quick-creation/runs/{run.Id}/film-bundle" : $"/api/design-artifacts/runs/{run.Id}/film.mp4" }, RunTtl, CancellationToken.None));
                return false;
            }

            if (run.DeliverySessionContainers)
            {
                if (verifiedFiles == null)
                    throw new InvalidOperationException("CDS 未提交可校验的课程文件");
                if (!await FinishDeliveryTurnAsync(db, run,
                        new ParsedDesignWorkspaceResult(output.ToString(), verifiedFiles), publicLifecycle, projection, meta,
                        completion, taskExecutionAttempt.Lease, executionCts.Token))
                    return false;
            }
            if (run.DeliveryTemplateId != null && !await db.DesignArtifactRuns.Find(item => item.Id == run.Id
                    && item.LeaseOwnerId == leaseOwner && item.DeliveryCorrectionsClosedAt != null
                    && item.DeliveryAppliedRevision == item.DeliveryCorrectionRevision
                    && item.CancelRequestedAt == null).AnyAsync(executionCts.Token))
                throw new InvalidOperationException("作者纠正尚未全部处理，交付草稿未就绪");
            var html = HardenExecutorOutput(output.ToString(), verifiedFiles);
            var browserQuality = ParseBrowserQualitySummary(
                verifiedFiles,
                requireHardPass: false);
            if (browserQuality != null)
            {
                run.BrowserQuality = browserQuality;
                if (!await PersistBrowserQualityAsync(
                        db,
                        run.Id,
                        leaseOwner,
                        browserQuality,
                        DateTime.UtcNow,
                        CancellationToken.None))
                    throw new DesignArtifactRunLeaseLostException(run.Id);
            }
            await UpdatePhaseAsync(db, run, leaseOwner, publicLifecycle, projection, 88,
                run.Operation == DesignArtifactOperations.Edit || run.DeliveryTemplateId != null
                    ? "正在校验并保存草稿" : "正在校验并保存托管网页",
                DesignArtifactPhaseCodes.SavingResult);
            executionCts.Token.ThrowIfCancellationRequested();

            if (run.ContractVersion == DesignArtifactContractVersions.Current)
            {
                if (verifiedFiles == null)
                    throw new InvalidOperationException("OpenDesign 没有提交受信产物文件包，请重新生成");
                if (run.Operation != DesignArtifactOperations.Edit)
                {
                    verifiedFiles = PrepareWorkspaceFilesForHosting(
                        sites,
                        verifiedFiles,
                        html,
                        preserveVerifiedWebPackage: run.ArtifactType == DesignArtifactTypes.WebPage);
                    html = Encoding.UTF8.GetString(Convert.FromBase64String(
                        verifiedFiles.Single(file => file.Path == "index.html").ContentBase64));
                }
                await publicLifecycle.CommitManifestAsync(
                    run.Id,
                    verifiedFiles,
                    new DesignArtifactLifecycleLeaseAuthority(leaseOwner),
                    CancellationToken.None);
            }

            if (run.DeliveryTemplateId != null)
            {
                await publicLifecycle.CompleteAsync(
                    run.Id, new DesignArtifactLifecycleLeaseAuthority(leaseOwner), CancellationToken.None);
                meta.Status = RunStatuses.Done;
                meta.EndedAt = DateTime.UtcNow;
                await projection.WriteAsync(() => _events.SetRunAsync(
                    RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
                await projection.WriteAsync(() => _events.AppendEventAsync(
                    RunKinds.DesignArtifact, run.Id, "done",
                    new { runId = run.Id, deliveryDraft = true }, RunTtl, CancellationToken.None));
                return false;
            }

            executionCts.Token.ThrowIfCancellationRequested();
            var persisted = await PersistArtifactWithLeaseAsync(
                db,
                run,
                leaseOwner,
                html,
                parent,
                editable,
                sites,
                revisions,
                DateTime.UtcNow,
                LeaseDuration,
                executionCts.Token,
                verifiedFiles,
                _logger);
            run.ArtifactSiteId = persisted.SiteId;
            run.ArtifactRevisionId = persisted.RevisionId;
            if (run.ContractVersion == DesignArtifactContractVersions.Current
                && !await RecordProducedArtifactAsync(
                    db,
                    run.Id,
                    leaseOwner,
                    persisted.SiteId,
                    persisted.RevisionId,
                    CancellationToken.None))
            {
                throw new DesignArtifactRunLeaseLostException(run.Id);
            }
            object donePayload = run.Operation == DesignArtifactOperations.Edit
                ? new { revisionId = persisted.RevisionId, siteId = persisted.SiteId, status = persisted.RevisionStatus }
                : new
                {
                    siteId = persisted.SiteId,
                    siteUrl = persisted.SiteUrl,
                    title = persisted.Title,
                    revisionId = persisted.RevisionId,
                    // 建站成功、归属失败是一种部分成功，终态事件必须带着它，
                    // 否则浏览器还在的那条路会把它读成完全成功。
                    destinationApplyError = run.DestinationApplyError,
                };

            run.Status = RunStatuses.Done;
            run.Progress = 100;
            run.PhaseCode = DesignArtifactPhaseCodes.Completed;
            run.Phase = run.Operation == DesignArtifactOperations.Edit ? "草稿已生成" : "网页已生成并保存";
            run.CompletedAt = DateTime.UtcNow;
            run.UpdatedAt = DateTime.UtcNow;
            if (run.ContractVersion == DesignArtifactContractVersions.Current)
            {
                try
                {
                    await publicLifecycle.CompleteAsync(
                        run.Id,
                        new DesignArtifactLifecycleLeaseAuthority(leaseOwner),
                        CancellationToken.None);
                    if (run.Operation == DesignArtifactOperations.Generate)
                    {
                        await publicLifecycle.BindPublishedAsync(
                            run.Id,
                            persisted.SiteId,
                            persisted.RevisionId,
                            CancellationToken.None);
                    }
                }
                catch (Exception ex)
                {
                    // 产物已形成且有 SourceRunId/ProducedArtifact 围栏，不能把瞬时账本失败改写为失败并删除。
                    // 保留 committing/done，恢复器会继续 complete 或 published 绑定。
                    _logger.LogWarning(ex, "OpenDesign 网页公共生命周期待恢复 runId={RunId}", run.Id);
                    throw new DesignArtifactRunLeaseLostException(run.Id);
                }
            }
            else if (!await CompleteRunOrCompensateArtifactAsync(
                         db,
                         run,
                         leaseOwner,
                         persisted,
                         sites,
                         revisions,
                         run.Phase,
                         run.CompletedAt.Value,
                         CancellationToken.None))
            {
                throw new DesignArtifactRunLeaseLostException(run.Id);
            }

            if (run.Operation == DesignArtifactOperations.Generate)
            {
                try
                {
                    await RecordGeneratedSitePublicationAsync(
                        db,
                        activityRecorder,
                        run,
                        CancellationToken.None);
                }
                catch (Exception ex)
                {
                    // 审计是可恢复投影，不得把已完成的站点生成反写成失败。
                    _logger.LogWarning(ex, "生成站点发布动态写入失败，等待恢复补记 runId={RunId}", run.Id);
                }
            }

            meta.Status = RunStatuses.Done;
            meta.EndedAt = DateTime.UtcNow;
            await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
            await projection.WriteAsync(() => _events.AppendEventAsync(
                RunKinds.DesignArtifact,
                runId,
                "done",
                donePayload,
                RunTtl,
                CancellationToken.None));
        }
        catch (DesignArtifactRunLeaseLostException)
        {
            executionCts.Cancel();
            if (await HasRequestedCancellationAsync(db, runId, leaseOwner))
                return true;
            if (await HandOffNewerAnswerAsync(db, run, leaseOwner)) return false;
            _logger.LogWarning("设计产物 Run 已失去执行租约 runId={RunId}", runId);
        }
        catch (KeyNotFoundException)
        {
            await MarkErrorAsync(runId, "站点不存在或你没有修改权限", leaseOwner);
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            await MarkErrorAsync(runId, ex.Message, leaseOwner);
        }
        catch (DesignRunInputException ex)
        {
            await MarkErrorAsync(runId, ex.Message, leaseOwner);
        }
        catch (Exception ex) when (ex is DeliveryWorkspaceInterruptedException or OutlineRepairReady)
        {
            // finally 会先停旧的心跳和取消监听，外层才可轮换租约。
            throw;
        }
        catch (DesignArtifactExecutionCancelledException)
        {
            if (await HasRequestedCancellationAsync(db, runId, leaseOwner))
                return true;
            await MarkErrorAsync(runId, "远程设计会话提前停止，请重新发起任务", leaseOwner);
        }
        catch (TaskExecutionAdmissionException ex) when (ex.Code == "TASK_EXECUTION_LEASE_INVALID")
        {
            throw;
        }
        catch (InvalidOperationException ex)
        {
            // 用户读到的是 ex.Message（人话）；OpenDesign 远端回传的原始诊断挂在 InnerException 上
            //（OpenDesignFailureMessage.Failure），用户文案承诺「原文已记入服务端日志」。
            // 所以这里必须带着异常对象记一条，否则内层原文随异常一起丢掉，那句承诺是空的（PR #1611 Codex 评审）。
            _logger.LogError(
                ex,
                "用户 {UserId} 发起的设计任务（{Operation}，执行器 {Runtime}）在生成阶段失败，已按人话写入任务记录；远端原始诊断见异常链 runId={RunId} userMessage={UserMessage}",
                run.UserId,
                run.Operation,
                run.Runtime,
                runId,
                ex.Message);
            await MarkErrorAsync(
                runId,
                ex.Message,
                leaseOwner,
                ex.InnerException as OpenDesignRemoteDiagnosticException);
        }
        catch (OperationCanceledException) when (executionCts.IsCancellationRequested)
        {
            if (await HasRequestedCancellationAsync(db, runId, leaseOwner))
                return true;
            _logger.LogWarning("设计产物 Run 已失去执行租约 runId={RunId}", runId);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "设计产物 Run 执行失败 runId={RunId}", runId);
            await MarkErrorAsync(runId, "设计任务执行失败，请稍后重试", leaseOwner);
        }
        finally
        {
            executionCts.Cancel();
            try { await heartbeatTask; }
            catch (OperationCanceledException) { }
            try { await cancellationWatchTask; }
            catch (OperationCanceledException) { }
        }
        return false;
    }

    private async Task<bool> FinishDeliveryTurnAsync(MongoDbContext db, DesignArtifactRun run,
        ParsedDesignWorkspaceResult result, IWebPageDesignArtifactLifecycleAdapter lifecycle, RunProjection projection,
        RunMeta meta, DeliveryWorkspaceCompletion? completion, TaskExecutionLease? executionLease, CancellationToken ct)
    {
        var pending = InformationDeliveryTemplates.ValidateSessionCourse(result,
            DesignArtifactWorkspaceBroker.DeliverySessionCorrectionIds(run),
            InformationDeliveryBoundaries.Pending(run, run.DeliveryTurnRevision).Count != 0);
        var filters = Builders<DesignArtifactRun>.Filter;
        var changes = Builders<DesignArtifactRun>.Update;
        for (var attempt = 0; attempt < 9; attempt++)
        {
            var now = DateTime.UtcNow;
            var active = filters.Where(item => item.Id == run.Id && item.DeploymentSlug == DeploymentScope.Current
                && item.Status == RunStatuses.Running && item.LeaseOwnerId == run.LeaseOwnerId
                && item.LeaseExpiresAt > now && item.CancelRequestedAt == null && item.WorkspaceResultAssetKey != null);
            var current = await db.DesignArtifactRuns.Find(active).SingleOrDefaultAsync(ct)
                ?? throw new DesignArtifactRunLeaseLostException(run.Id);
            var wasClosed = current.DeliveryCorrectionsClosedAt.HasValue;
            if (wasClosed && (pending || current.DeliveryAppliedRevision != current.DeliveryTurnRevision
                || current.DeliveryTurnRevision != current.DeliveryCorrectionRevision))
                throw new InvalidOperationException("已确认的作者裁定与恢复的课程版本不一致");
            var revision = filters.Eq(item => item.DeliveryCorrectionRevision, current.DeliveryCorrectionRevision);
            if (current.DeliveryCorrectionRevision == 0) revision |= filters.Exists(item => item.DeliveryCorrectionRevision, false);
            var hasNewCorrection = current.DeliveryCorrectionRevision > current.DeliveryTurnRevision;
            if (!pending && !hasNewCorrection)
            {
                // Keep in-flight drafts for the next turn. Only an actual final can close corrections.
                if (InformationDeliveryTemplates.EditorialProblem(result, current) is { } problem)
                {
                    // 不能从重启读回的成品、未回收的会话或已失效的许可推断出新的付款授权。
                    if (!wasClosed && completion != null && current.TaskPermitId == run.TaskPermitId
                        && current.DeliveryNextPermitId == null && completion.Deadline > now.AddSeconds(15)
                        && InformationDeliveryTemplates.OutlineProblem(result, current) != null
                        && await CanContinueDeliveryAsync(current, executionLease, ct))
                    {
                        ct.ThrowIfCancellationRequested();
                        var next = await TryStageOutlineRepairAsync(db, current, completion,
                            $"{_instanceId}:{Guid.NewGuid():N}", DateTime.UtcNow,
                            InformationDeliveryTemplates.RetainPracticeForRepair(result, current));
                        if (next != null) throw new OutlineRepairReady(next);
                        // 新回复、取消或租约变更与提交并发时，重新读取当前轮次。
                        if (attempt == 0) continue;
                    }
                    throw new InvalidOperationException(problem);
                }
                // A prior process can have closed replies but stopped before publishing the result.
                if (wasClosed) return true;
                var closed = await db.DesignArtifactRuns.UpdateOneAsync(active & revision, changes
                    .Set(item => item.DeliveryCorrectionsClosedAt, now)
                    .Set(item => item.DeliveryCorrectionRevision, current.DeliveryTurnRevision)
                    .Set(item => item.DeliveryAppliedRevision, current.DeliveryTurnRevision), cancellationToken: ct);
                if (closed.MatchedCount != 0) return true;
                continue;
            }

            if (hasNewCorrection && string.IsNullOrWhiteSpace(current.DeliveryNextPermitId))
                throw new InvalidOperationException("作者裁定已保存，但本轮没有有效的续跑执行许可");
            if (current.WorkspaceResultSha256 == null || current.WorkspaceBaseRevision == null || current.WorkspaceInputSha256 == null)
                throw new InvalidOperationException("CDS 草稿缺少原文或文件校验记录");
            var checkpoint = new InformationDeliveryCheckpoint(current.WorkspaceResultAssetKey!, current.WorkspaceResultSha256,
                current.WorkspaceBaseRevision, current.WorkspaceInputSha256, current.DeliveryTurnRevision, current.DeploymentSlug, now);
            var phase = hasNewCorrection ? "作者裁定已保存，等待空闲工作区" : "已保存工作区草稿并释放执行位，等待作者补答";
            var phaseCode = hasNewCorrection ? DesignArtifactPhaseCodes.Queued : DesignArtifactPhaseCodes.WaitingForAuthor;
            await UpdatePhaseAsync(db, run, run.LeaseOwnerId!, lifecycle, projection, run.Progress, phase, phaseCode);
            var write = await db.DesignArtifactRuns.UpdateOneAsync(active & revision, changes
                .Set(item => item.DeliveryCheckpoint, checkpoint)
                .Set(item => item.DeliveryWaitingSince, hasNewCorrection ? null : now)
                .Set(item => item.DeliveryAppliedRevision, current.DeliveryTurnRevision)
                .Set(item => item.DeliveryNextPermitId, null)
                .Set(item => item.TaskPermitId, current.DeliveryNextPermitId ?? current.TaskPermitId)
                .Set(item => item.Status, RunStatuses.Queued)
                .Set(item => item.LeaseOwnerId, null)
                .Set(item => item.LeaseExpiresAt, null)
                .Set(item => item.RuntimeTicketExpiresAt, null)
                .Set(item => item.WorkspaceInputAssetKey, null)
                .Set(item => item.WorkspaceResultAssetKey, null)
                .Set(item => item.WorkspaceResultSha256, null)
                .Set(item => item.WorkspaceManifestSha256, null)
                .Set(item => item.DeliverySavedResultRecoveryAttemptedAt, null)
                .Set(item => item.LatestPreviewHtml, null)
                .Set(item => item.DeliveryPreviewFiles, null)
                .Set(item => item.UpdatedAt, now), cancellationToken: ct);
            if (write.MatchedCount == 0) continue;
            meta.Status = RunStatuses.Queued;
            meta.TaskPermitId = current.DeliveryNextPermitId ?? current.TaskPermitId;
            await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
            if (hasNewCorrection) await _queue.EnqueueAsync(RunKinds.DesignArtifact, run.Id, CancellationToken.None);
            return false;
        }
        throw new DesignArtifactRunLeaseLostException(run.Id);
    }

    internal static string BuildQualityEvidence(DesignArtifactRun run, HostedSiteEditableEntry? editable) =>
        string.Join(
            "\n",
            new[]
            {
                // Client-authored title/instruction are generation requests, not evidence
                // that can substantiate measured or sensitive claims.
                string.Join("\n", run.KnowledgeReferences.Select(item => $"{item.Title}\n{EvidenceOf(item.Content)}")),
                // 直接上传的文档同样是用户交来的事实来源，页面引用其中的数字必须能在证据里找到。
                string.Join("\n", (run.UploadedSources ?? new List<DesignUploadedSource>())
                    .Select(item => $"{item.FileName}\n{EvidenceOf(item.Content)}")),
                editable == null ? string.Empty : HostedSiteRevisionRules.ExtractVisibleText(editable.Html),
            }.Where(value => !string.IsNullOrWhiteSpace(value)));

    /// <summary>
    /// 知识与上传文件可能本身就是 HTML（日报、导出的网页）：「主干落地 &lt;b&gt;31&lt;/b&gt; 次」里数字和量词
    /// 被标签隔开，拿原文比对，页面上的「31 次」就成了「来源里没有的数字」而被拒收。
    /// 原文照留（Markdown 里的尖括号不能被当标签剥掉），再补一份可见文字，两者任一能支撑即可。
    /// </summary>
    internal static string EvidenceOf(string? content)
    {
        if (string.IsNullOrEmpty(content)) return string.Empty;
        if (!LooksLikeMarkup(content)) return content;
        return content + "\n" + HostedSiteRevisionRules.ExtractVisibleText(content);
    }

    private static bool LooksLikeMarkup(string content) =>
        System.Text.RegularExpressions.Regex.IsMatch(
            content,
            @"</?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?>",
            System.Text.RegularExpressions.RegexOptions.CultureInvariant,
            TimeSpan.FromSeconds(1));

    internal static async Task RevalidateKnowledgeForDispatchAsync(
        IDesignKnowledgeSnapshotResolver resolver,
        string userId,
        IReadOnlyList<DesignKnowledgeSnapshot> frozenSnapshots,
        CancellationToken ct)
    {
        if (frozenSnapshots.Count == 0) return;
        await resolver.ResolveForRunAsync(
            userId,
            frozenSnapshots.Select(item => new DesignKnowledgeReferenceIdentity(
                item.EntryId,
                item.StoreId ?? string.Empty,
                item.ContentHash)).ToList(),
            ct);
    }

    internal static async IAsyncEnumerable<DesignArtifactExecutorChunk> ExecuteWithKnowledgeDispatchGuardAsync(
        IDesignKnowledgeSnapshotResolver resolver,
        IDesignArtifactExecutor executor,
        DesignArtifactRun run,
        string? currentHtml,
        [EnumeratorCancellation] CancellationToken ct)
    {
        await RevalidateKnowledgeForDispatchAsync(
            resolver,
            run.UserId,
            run.KnowledgeReferences,
            CancellationToken.None);
        await foreach (var chunk in executor.ExecuteAsync(run, currentHtml, ct))
            yield return chunk;
    }

    internal static string WithModelRequests(string phase, int requests) =>
        requests > 0 ? $"{phase} · 模型请求 {requests} 次（含重试）" : phase;

    private static async Task<int> ReadRuntimeModelCallCountAsync(
        MongoDbContext db,
        string runId,
        CancellationToken ct)
    {
        var count = await db.DesignArtifactRuns
            .Find(item => item.Id == runId)
            .Project(item => item.RuntimeModelCallCount)
            .FirstOrDefaultAsync(ct);
        return Math.Max(0, count);
    }

    private async Task UpdatePhaseAsync(
        MongoDbContext db,
        DesignArtifactRun run,
        string leaseOwner,
        IWebPageDesignArtifactLifecycleAdapter publicLifecycle,
        RunProjection projection,
        int progress,
        string message,
        string phaseCode)
    {
        // 补答接续和已提交结果恢复都沿用原任务的进度；新一轮仍可更新当前阶段和说明。
        if (run.DeliverySessionContainers
            || !string.IsNullOrWhiteSpace(run.WorkspaceResultAssetKey))
            progress = Math.Max(run.Progress, progress);
        var now = DateTime.UtcNow;
        run.Progress = progress;
        run.PhaseCode = phaseCode;
        run.Phase = message;
        run.Status = RunStatuses.Running;
        run.FirstVisibleFeedbackAt ??= now;
        run.LastProgressAt = now;
        run.UpdatedAt = now;
        if (run.ContractVersion == DesignArtifactContractVersions.Current)
        {
            await publicLifecycle.AppendPhaseAsync(
                run.Id,
                new DesignArtifactLifecycleLeaseAuthority(leaseOwner),
                progress,
                message,
                CancellationToken.None,
                phaseCode);
        }
        else if (!await PersistPhaseAsync(
                     db,
                     run.Id,
                     leaseOwner,
                     progress,
                     message,
                     run.UpdatedAt,
                     CancellationToken.None,
                     phaseCode))
        {
            throw new DesignArtifactRunLeaseLostException(run.Id);
        }
        await projection.WriteAsync(() => _events.AppendEventAsync(
            RunKinds.DesignArtifact,
            run.Id,
            "phase",
            new { phaseCode, progress, message },
            RunTtl,
            CancellationToken.None));
    }

    private Task MarkErrorAsync(
        string runId,
        string message,
        string leaseOwner,
        OpenDesignRemoteDiagnosticException? remoteDiagnostic = null)
        => MarkTerminalAsync(
            runId,
            message,
            leaseOwner,
            RunStatuses.Error,
            "error",
            "DESIGN_ARTIFACT_FAILED",
            remoteDiagnostic);

    private async Task MarkCancelledAsync(string runId, string message, string leaseOwner)
    {
        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
        var current = await db.DesignArtifactRuns.Find(item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == runId))
            .FirstOrDefaultAsync(CancellationToken.None);
        if (current == null || current.Status == RunStatuses.Cancelled) return;
        if (current.Status != RunStatuses.Running
            || current.LeaseOwnerId != leaseOwner
            || !current.CancelRequestedAt.HasValue
            || current.CancelRequestedByUserId != current.UserId
            || current.ProducedArtifactSiteId != null
            || current.ProducedArtifactRevisionId != null)
            return;

        // 记录取消意图时已撤销付费租约。此处只结算同一任务的取消状态，由业务租约和原取消意图校验。
        using var cancellationScope = TaskExecutionContext.Enter(null);
        DesignArtifactRun? cancelled = null;
        if (current.ContractVersion == DesignArtifactContractVersions.Current)
        {
            var lifecycle = scope.ServiceProvider.GetRequiredService<IDesignArtifactLifecycleService>();
            try
            {
                cancelled = await lifecycle.CancelAsync(
                    new CancelDesignArtifactSessionRequest(
                        current.Id,
                        current.UserId,
                        new DesignArtifactLifecycleExpectation(
                            current.LifecycleVersion,
                            current.WorkspaceRef?.BaseRevision,
                            current.VersionBoundary?.BaseContentHash,
                            leaseOwner)),
                    CancellationToken.None);
            }
            catch (DesignArtifactLifecycleException ex)
                when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
            {
                return;
            }
        }
        else
        {
            var cancelledAt = DateTime.UtcNow;
            cancelled = await db.DesignArtifactRuns.FindOneAndUpdateAsync<DesignArtifactRun, DesignArtifactRun>(
                item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == runId
                        && item.Status == RunStatuses.Running
                        && item.LeaseOwnerId == leaseOwner
                        && item.CancelRequestedAt == current.CancelRequestedAt
                        && item.CancelRequestedByUserId == current.UserId
                        && item.UserId == current.UserId
                        && item.ProducedArtifactSiteId == null
                        && item.ProducedArtifactRevisionId == null),
                Builders<DesignArtifactRun>.Update
                    .Set(item => item.Status, RunStatuses.Cancelled)
                    .Set(item => item.Error, null)
                    .Set(item => item.PhaseCode, DesignArtifactPhaseCodes.Cancelled)
                    .Set(item => item.Phase, message)
                    .Set(item => item.CancelledAt, cancelledAt)
                    .Set(item => item.CompletedAt, cancelledAt)
                    .Set(item => item.UpdatedAt, cancelledAt)
                    .Set(item => item.LeaseExpiresAt, null),
                new FindOneAndUpdateOptions<DesignArtifactRun, DesignArtifactRun>
                {
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None);
        }
        if (cancelled == null) return;

        var projection = new RunProjection(_logger, runId);
        var meta = new RunMeta
        {
            TaskPermitId = cancelled.TaskPermitId, RunId = runId, Kind = RunKinds.DesignArtifact,
            CreatedByUserId = cancelled.UserId, CreatedAt = cancelled.CreatedAt,
        };
        meta.Status = RunStatuses.Cancelled;
        meta.EndedAt = cancelled.CancelledAt ?? DateTime.UtcNow;
        meta.ErrorCode = null;
        meta.ErrorMessage = null;
        await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
        await projection.WriteAsync(() => _events.AppendEventAsync(
            RunKinds.DesignArtifact,
            runId,
            "cancelled",
            new { code = "DESIGN_ARTIFACT_CANCELLED", message },
            RunTtl,
            CancellationToken.None));
    }

    private async Task MarkTerminalAsync(
        string runId,
        string message,
        string leaseOwner,
        string status,
        string eventName,
        string? errorCode,
        OpenDesignRemoteDiagnosticException? remoteDiagnostic = null)
    {
        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
        var current = await db.DesignArtifactRuns.Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId))
            .FirstOrDefaultAsync(CancellationToken.None);
        if (status == RunStatuses.Error && current != null && await HandOffNewerAnswerAsync(db, current, leaseOwner)) return;
        var usesPublicLifecycle = current?.ContractVersion == DesignArtifactContractVersions.Current
                                  && current.Runtime == DesignArtifactRuntimes.OpenDesign;
        if (usesPublicLifecycle)
        {
            var publicLifecycle = scope.ServiceProvider.GetRequiredService<IWebPageDesignArtifactLifecycleAdapter>();
            var runtimeFailure = remoteDiagnostic?.ToRuntimeFailure();
            var stableCode = errorCode == null
                ? "open_design_run_cancelled"
                : WebPageDesignArtifactLifecycleAdapter.NormalizeFailureCode(runtimeFailure?.Code);
            if (runtimeFailure == null)
            {
                await publicLifecycle.FailAsync(
                    runId,
                    stableCode,
                    new DesignArtifactLifecycleLeaseAuthority(leaseOwner),
                    CancellationToken.None);
            }
            else
            {
                await publicLifecycle.FailWithDetailsAsync(
                    runId,
                    stableCode,
                    runtimeFailure,
                    new DesignArtifactLifecycleLeaseAuthority(leaseOwner),
                    CancellationToken.None);
            }
            status = RunStatuses.Error;
            eventName = "error";
            errorCode = stableCode;
        }
        var update = Builders<DesignArtifactRun>.Update
            .Set(x => x.Status, status)
            .Set(x => x.Error, errorCode == null ? null : message)
            .Set(x => x.Phase, message)
            .Set(x => x.UpdatedAt, DateTime.UtcNow)
            .Set(x => x.CompletedAt, DateTime.UtcNow)
            .Set(x => x.LeaseExpiresAt, null);
        if (current?.ArtifactType == DesignArtifactTypes.CodeFilm && remoteDiagnostic?.ToRuntimeFailure() is { } filmFailure)
            update = update.Set(x => x.RuntimeFailure, filmFailure);
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (usesPublicLifecycle
                     ? x.Status == RunStatuses.Error
                     : x.Status == RunStatuses.Running || x.Status == RunStatuses.Committing)
                 && x.LeaseOwnerId == leaseOwner),
            update,
            cancellationToken: CancellationToken.None);
        if (write.ModifiedCount == 0) return;

        var projection = new RunProjection(_logger, runId);
        var meta = new RunMeta
        {
            TaskPermitId = current!.TaskPermitId, RunId = runId, Kind = RunKinds.DesignArtifact,
            CreatedByUserId = current.UserId, CreatedAt = current.CreatedAt,
        };
        meta.Status = status;
        meta.EndedAt = DateTime.UtcNow;
        meta.ErrorCode = errorCode;
        meta.ErrorMessage = errorCode == null ? null : message;
        await projection.WriteAsync(() => _events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None));
        await projection.WriteAsync(() => _events.AppendEventAsync(
            RunKinds.DesignArtifact,
            runId,
            eventName,
            BuildTerminalProjection(errorCode, message, remoteDiagnostic?.ToRuntimeFailure()),
            RunTtl,
            CancellationToken.None));
    }

    private static object BuildTerminalProjection(
        string? errorCode,
        string message,
        DesignArtifactRuntimeFailure? runtimeFailure)
    {
        if (runtimeFailure == null)
            return new { code = errorCode, message };
        return new
        {
            code = errorCode,
            message,
            details = new
            {
                issueCodes = runtimeFailure.IssueCodes,
                runtimeFailure.RepairAttempts,
                runtimeFailure.RepairBudgetExhausted,
            },
        };
    }

    // Redis 只投影当前执行的界面事件。一次失败后停止本次执行的投影，
    // 避免每个 token 重试拖慢模型；Mongo 阶段、产物和终态仍走原有权威写入。
    private sealed class RunProjection(ILogger logger, string runId)
    {
        private bool _unavailable;

        public async Task WriteAsync(Func<Task> write)
        {
            if (_unavailable) return;
            try
            {
                await write();
            }
            catch (Exception ex)
            {
                _unavailable = true;
                logger.LogWarning(ex, "设计任务实时投影不可用，继续执行并由 Mongo 恢复进度 runId={RunId}", runId);
            }
        }
    }

    private async Task MaintainHeartbeatAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        DateTime initialLeaseDeadline,
        CancellationTokenSource executionCts)
    {
        await RunLeaseHeartbeatLoopAsync(
            (now, cancellationToken) => RenewLeaseAsync(
                db,
                runId,
                leaseOwner,
                now,
                LeaseDuration,
                cancellationToken),
            initialLeaseDeadline,
            LeaseDuration,
            LeaseDuration / 3,
            () => DateTime.UtcNow,
            executionCts,
            ex => _logger.LogWarning(ex, "设计产物 Run 心跳写入失败 runId={RunId}", runId));
    }

    internal static async Task WatchForCancellationAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        CancellationTokenSource executionCts)
    {
        while (!executionCts.IsCancellationRequested)
        {
            var current = await db.DesignArtifactRuns.Find(item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == runId))
                .Project(item => new
                {
                    item.Status,
                    item.LeaseOwnerId,
                    item.CancelRequestedAt,
                })
                .FirstOrDefaultAsync(CancellationToken.None);
            if (current == null
                || current.Status is not (RunStatuses.Running or RunStatuses.Committing)
                || !string.Equals(current.LeaseOwnerId, leaseOwner, StringComparison.Ordinal))
            {
                executionCts.Cancel();
                return;
            }
            if (current.Status == RunStatuses.Running && current.CancelRequestedAt.HasValue)
            {
                executionCts.Cancel();
                return;
            }
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(250), executionCts.Token);
            }
            catch (OperationCanceledException) when (executionCts.IsCancellationRequested)
            {
                return;
            }
        }
    }

    internal static async Task<bool> HasRequestedCancellationAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner)
    {
        return await db.DesignArtifactRuns.Find(item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == runId
                                                        && item.Status == RunStatuses.Running
                                                        && item.LeaseOwnerId == leaseOwner
                                                        && item.CancelRequestedAt != null
                                                        && item.ProducedArtifactSiteId == null
                                                        && item.ProducedArtifactRevisionId == null))
            .AnyAsync(CancellationToken.None);
    }

    internal static async Task RunLeaseHeartbeatLoopAsync(
        Func<DateTime, CancellationToken, Task<bool>> renew,
        DateTime initialLeaseDeadline,
        TimeSpan leaseDuration,
        TimeSpan heartbeatInterval,
        Func<DateTime> utcNow,
        CancellationTokenSource executionCts,
        Action<Exception>? onRenewError = null)
    {
        var confirmedDeadline = initialLeaseDeadline;
        while (!executionCts.IsCancellationRequested)
        {
            var remaining = confirmedDeadline - utcNow();
            if (remaining <= TimeSpan.Zero)
            {
                executionCts.Cancel();
                return;
            }

            var delay = remaining < heartbeatInterval ? remaining : heartbeatInterval;
            try
            {
                await Task.Delay(delay, executionCts.Token);
                var now = utcNow();
                var renewBudget = confirmedDeadline - now;
                if (renewBudget <= TimeSpan.Zero)
                {
                    executionCts.Cancel();
                    return;
                }
                using var renewCts = CancellationTokenSource.CreateLinkedTokenSource(executionCts.Token);
                renewCts.CancelAfter(renewBudget);
                if (!await renew(now, renewCts.Token))
                {
                    executionCts.Cancel();
                    return;
                }
                confirmedDeadline = now + leaseDuration;
            }
            catch (OperationCanceledException) when (executionCts.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                onRenewError?.Invoke(ex);
                if (utcNow() >= confirmedDeadline)
                {
                    executionCts.Cancel();
                    return;
                }
            }
        }
    }

    private async Task ReconcileAsync(CancellationToken ct)
    {
        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
        var publicLifecycle = scope.ServiceProvider.GetRequiredService<IWebPageDesignArtifactLifecycleAdapter>();
        await RecoverSavedDeliveryTurnsAsync(db, _queue, DateTime.UtcNow, stoppingToken: ct);
        await publicLifecycle.RecoverPendingAsync(100, CancellationToken.None);
        await RecoverInterruptedRunsAsync(
            db,
            _queue,
            _events,
            DateTime.UtcNow,
            ct,
            scope.ServiceProvider.GetRequiredService<IHostedSiteService>(),
            scope.ServiceProvider.GetRequiredService<IHostedSiteRevisionService>(),
            scope.ServiceProvider.GetRequiredService<IAssetStorage>(),
            scope.ServiceProvider.GetRequiredService<IActivityActionRecorder>(),
            publicLifecycle,
            scope.ServiceProvider.GetRequiredService<IDesignArtifactLifecycleService>(),
            _logger,
            _codeFilmSlots,
            _deliveryPrimary != null);
    }

    private Task<bool> HandOffNewerAnswerAsync(MongoDbContext db, DesignArtifactRun run, string owner)
    {
        if (run.DeliveryOutlineRepair == null || run.WorkspaceInputAssetKey != null)
            return Task.FromResult(false);
        var now = DateTime.UtcNow;
        var active = Builders<DesignArtifactRun>.Filter.Where(r => r.Id == run.Id && r.Status == RunStatuses.Running
            && r.DeploymentSlug == DeploymentScope.Current && r.LeaseOwnerId == owner && r.LeaseExpiresAt > now);
        return QueueNewerOutlineAnswerAsync(db, _queue, active, now, CancellationToken.None);
    }

    // 只接续已经另获许可的作者答复。仅限旧工作区已停止、草稿已验证、新输入尚未提交的间隔。
    internal static async Task<bool> QueueNewerOutlineAnswerAsync(MongoDbContext db, IRunQueue queue,
        FilterDefinition<DesignArtifactRun> owner, DateTime now, CancellationToken ct)
    {
        var f = Builders<DesignArtifactRun>.Filter;
        var eligible = owner & f.Where(row => row.DeliverySessionContainers && row.DeliveryTemplateId != null
            && row.Runtime == DesignArtifactRuntimes.OpenDesign && row.ProducedArtifactSiteId == null
            && row.ProducedArtifactRevisionId == null && row.CleanupLeaseOwnerId == null
            && row.DeliveryOutlineRepair != null && row.DeliveryCheckpoint != null && row.DeliveryNextPermitId != null
            && row.DeliveryArchive == null && row.DeliveryWaitingSince == null && row.DeliveryCorrectionsClosedAt == null
            && row.DeliveryRuntimeSessionId == null && row.CancelRequestedAt == null && row.CleanupStartedAt == null
            && row.WorkspaceInputAssetKey == null && row.WorkspaceResultAssetKey == null && row.WorkspacePendingResultAssetKey == null);
        var queued = false;
        foreach (var row in await db.DesignArtifactRuns.Find(eligible).Limit(16).ToListAsync(ct))
        {
            var turn = row.DeliveryTurnRevision;
            if (row.DeliveryOutlineRepair!.TurnRevision != turn || row.DeliveryCheckpoint!.AppliedRevision != turn
                || row.DeliveryCorrectionRevision <= turn || string.IsNullOrWhiteSpace(row.DeliveryNextPermitId)
                || row.DeliveryCorrections?.LastOrDefault()?.Revision != row.DeliveryCorrectionRevision) continue;
            var fence = f.Where(r => r.Id == row.Id && r.Status == row.Status && r.DeploymentSlug == row.DeploymentSlug
                && r.LeaseOwnerId == row.LeaseOwnerId && r.TaskPermitId == row.TaskPermitId
                && r.DeliveryOutlineRepair!.SessionId == row.DeliveryOutlineRepair.SessionId
                && r.DeliveryCheckpoint!.PackageSha256 == row.DeliveryCheckpoint.PackageSha256
                && r.DeliveryNextPermitId == row.DeliveryNextPermitId && r.DeliveryCorrectionRevision == row.DeliveryCorrectionRevision);
            var next = MoveToDeployment(row, DeploymentScope.Current).Set(r => r.Status, RunStatuses.Queued)
                .Set(r => r.CompletedAt, null).Set(r => r.Error, null)
                .Set(r => r.RuntimeFailure, null).Set(r => r.LifecycleFailureCode, null)
                .Set(r => r.PhaseCode, DesignArtifactPhaseCodes.Queued).Set(r => r.Phase, "作者裁定已保存，等待空闲工作区")
                .Set(r => r.TaskPermitId, row.DeliveryNextPermitId)
                .Set(r => r.DeliveryNextPermitId, null).Set(r => r.LeaseOwnerId, null).Set(r => r.LeaseExpiresAt, null)
                .Set(r => r.RuntimeTicketExpiresAt, null).Set(r => r.UpdatedAt, now);
            if ((await db.DesignArtifactRuns.UpdateOneAsync(eligible & fence, next, cancellationToken: ct)).MatchedCount == 0) continue;
            await queue.EnqueueAsync(RunKinds.DesignArtifact, row.Id, CancellationToken.None);
            queued = true;
        }
        return queued;
    }

    internal static async Task RecoverSavedDeliveryTurnsAsync(MongoDbContext db, IRunQueue queue,
        DateTime now, CancellationToken stoppingToken)
    {
        var filters = Builders<DesignArtifactRun>.Filter;
        var current = DeploymentScope.Current;
        var scope = filters.Eq(item => item.DeploymentSlug, current);
        var failed = filters.Where(item => item.Status == RunStatuses.Error && item.CompletedAt != null
            && item.DeliverySavedResultRecoveryAttemptedAt == null
            && (item.LeaseExpiresAt == null || item.LeaseExpiresAt <= now));
        if (DeploymentScope.CurrentDurable is { } stable && stable != current)
        {
            var older = filters.Regex(item => item.DeploymentSlug, "^" + System.Text.RegularExpressions.Regex.Escape(stable + "::revision::"));
            var retirementCutoff = now - RetiredRevisionAdoptionGrace;
            scope |= older & (filters.Lt(item => item.LeaseExpiresAt, retirementCutoff)
                | (failed & filters.Lt(item => item.CompletedAt, (DateTime?)retirementCutoff)));
        }
        var interrupted = filters.Where(item => item.Status == RunStatuses.Running
            && item.LeaseExpiresAt != null && item.LeaseExpiresAt <= now);
        await QueueNewerOutlineAnswerAsync(db, queue, scope & (interrupted | failed), now, stoppingToken);
        var recoverable = scope & (interrupted | failed) & filters.Where(item => item.DeliverySessionContainers
            && item.CancelRequestedAt == null && item.DeliveryArchive == null && item.DeliveryRuntimeSessionId != null
            && item.CleanupStartedAt == null && item.CleanupLeaseOwnerId == null
            && item.WorkspaceResultAssetKey != null && item.WorkspaceResultSha256 != null && item.WorkspaceBaseRevision != null
            && item.ProducedArtifactSiteId == null && item.ProducedArtifactRevisionId == null);
        var candidates = await db.DesignArtifactRuns.Find(recoverable).Limit(16).ToListAsync(stoppingToken);
        foreach (var candidate in candidates)
        {
            var fence = filters.Where(item => item.Id == candidate.Id && item.Status == candidate.Status
                && item.DeploymentSlug == candidate.DeploymentSlug && item.LifecycleVersion == candidate.LifecycleVersion
                && item.LeaseOwnerId == candidate.LeaseOwnerId && item.LeaseExpiresAt == candidate.LeaseExpiresAt
                && item.WorkspaceResultAssetKey == candidate.WorkspaceResultAssetKey
                && item.WorkspaceResultSha256 == candidate.WorkspaceResultSha256);
            var recovery = MoveToDeployment(candidate, current)
                .Set(item => item.Status, RunStatuses.Queued)
                .Set(item => item.PhaseCode, DesignArtifactPhaseCodes.Queued)
                .Set(item => item.Phase, "已保留修订文件，等待确认工作区停止与保存结果")
                .Set(item => item.LeaseOwnerId, null)
                .Set(item => item.LeaseExpiresAt, null)
                .Set(item => item.RuntimeTicketExpiresAt, null)
                .Set(item => item.CompletedAt, null)
                .Set(item => item.Error, null)
                .Set(item => item.RuntimeFailure, null)
                .Set(item => item.LifecycleFailureCode, null)
                .Set(item => item.RecoveryEnqueuedAt, now)
                .Set(item => item.UpdatedAt, now);
            // 已失败的提交结果只自动重验一次。文件损坏或来源被撤权时，由常规失败路径如实结束。
            if (candidate.Status == RunStatuses.Error)
                recovery = recovery.Set(item => item.DeliverySavedResultRecoveryAttemptedAt, now);
            var write = await db.DesignArtifactRuns.UpdateOneAsync(recoverable & fence, recovery, cancellationToken: stoppingToken);
            if (write.MatchedCount != 0) await queue.EnqueueAsync(RunKinds.DesignArtifact, candidate.Id, CancellationToken.None);
        }
    }

    // The claim fence follows the worker. A pending HTTP receipt must still
    // resolve against the scope in which its request id was first accepted.
    internal static UpdateDefinition<DesignArtifactRun> MoveToDeployment(DesignArtifactRun run, string? scope)
    {
        var move = Builders<DesignArtifactRun>.Update.Set(item => item.DeploymentSlug, scope);
        if (run.DeliveryTemplateId != null && run.DeliveryRequestScope == null && run.DeploymentSlug != null)
            move = move.Set(item => item.DeliveryRequestScope, run.DeploymentSlug);
        return move;
    }

    internal static FilterDefinition<DesignArtifactRun> ParkedDeliveryInThisBranch()
    {
        var filters = Builders<DesignArtifactRun>.Filter;
        var stableScope = DeploymentScope.CurrentDurable;
        if (stableScope == null) return filters.Where(item => false);
        return filters.Regex(item => item.DeploymentSlug, "^" + System.Text.RegularExpressions.Regex.Escape(stableScope + "::revision::"))
            & filters.Where(item => item.DeliverySessionContainers && item.Status == RunStatuses.Queued
                && item.DeliveryWaitingSince != null && item.DeliveryCheckpoint != null && item.LeaseOwnerId == null);
    }

    internal static async Task<PersistedDesignArtifact> PersistArtifactWithLeaseAsync(
        MongoDbContext db,
        DesignArtifactRun run,
        string leaseOwner,
        string html,
        HostedSiteRevision? parent,
        HostedSiteEditableEntry? editable,
        IHostedSiteService sites,
        IHostedSiteRevisionService revisions,
        DateTime now,
        TimeSpan leaseDuration,
        CancellationToken ct,
        IReadOnlyList<DesignWorkspaceFile>? verifiedFiles = null,
        ILogger? logger = null,
        bool persistEditAsNewSite = false)
    {
        if (!await BeginCommitAsync(db, run.Id, leaseOwner, now, leaseDuration, CancellationToken.None))
            throw new DesignArtifactRunLeaseLostException(run.Id);
        var hostedFiles = verifiedFiles == null
            ? null
            : run.Operation == DesignArtifactOperations.Edit && !persistEditAsNewSite
                ? BuildVerifiedHostedSiteFiles(verifiedFiles, html)
                : PrepareVerifiedHostedSiteFiles(
                    sites, verifiedFiles, html,
                    preserveVerifiedWebPackage: run.ArtifactType == DesignArtifactTypes.WebPage);

        if (run.Operation == DesignArtifactOperations.Edit && !persistEditAsNewSite)
        {
            if (string.IsNullOrWhiteSpace(run.TargetSiteId) || parent == null || editable == null)
                throw new InvalidOperationException("页面修改任务缺少待保存的版本上下文");
            HostedSiteRevision? draft = null;
            try
            {
                draft = verifiedFiles == null
                    ? await revisions.CreateDraftAsync(
                        run.TargetSiteId,
                        run.UserId,
                        html,
                        run.Instruction,
                        run.Runtime,
                        run.Id,
                        parent.Id,
                        run.KnowledgeReferences.Select(x => x.EntryId).ToList(),
                        editable.ContentVersion,
                        ct)
                    : await revisions.CreateVerifiedDraftAsync(
                        run.TargetSiteId,
                        run.UserId,
                        html,
                        hostedFiles!,
                        run.Instruction,
                        run.Runtime,
                        run.Id,
                        parent.Id,
                        run.KnowledgeReferences.Select(x => x.EntryId).ToList(),
                        editable.ContentVersion,
                        ct);
                if (!await RenewLeaseAsync(
                        db,
                        run.Id,
                        leaseOwner,
                        DateTime.UtcNow,
                        leaseDuration,
                        CancellationToken.None))
                    throw new DesignArtifactRunLeaseLostException(run.Id);
                return new PersistedDesignArtifact(run.TargetSiteId, draft.Id, draft.Status, null, null);
            }
            catch
            {
                try
                {
                    await revisions.CompensateUnpublishedDraftAsync(
                        run.TargetSiteId,
                        run.Id,
                        run.UserId,
                        draft?.Id,
                        CancellationToken.None);
                }
                catch (Exception cleanupEx)
                {
                    await MarkCleanupPendingAsync(db, run.Id, cleanupEx, DateTime.UtcNow);
                }
                throw;
            }
        }

        HostedSite? site = null;
        try
        {
            if (verifiedFiles != null)
            {
                site = await sites.CreateFromVerifiedFilesAsync(
                    run.UserId,
                    hostedFiles!,
                    run.Title,
                    "由知识驱动设计生成",
                    "design-agent",
                    run.Id,
                    new List<string> { "知识生成" },
                    null,
                    leaseOwner,
                    ct);
            }
            else
            {
                site = await sites.CreateFromContentAsync(
                    run.UserId,
                    html,
                    run.Title,
                    "由知识驱动设计生成",
                    "design-agent",
                    run.Id,
                    new List<string> { "知识生成" },
                    null,
                    ct);
            }
            if (!await RenewLeaseAsync(
                    db,
                    run.Id,
                    leaseOwner,
                    DateTime.UtcNow,
                    leaseDuration,
                    CancellationToken.None))
                throw new DesignArtifactRunLeaseLostException(run.Id);

            var current = await sites.GetEditableEntryHtmlAsync(site.Id, run.UserId, ct);
            var baseline = verifiedFiles == null
                ? await revisions.EnsureGeneratedSnapshotAsync(
                    site.Id,
                    run.UserId,
                    current,
                    run.Runtime,
                    run.Id,
                    run.KnowledgeReferences.Select(item => item.EntryId).ToList(),
                    ct)
                : await revisions.EnsureGeneratedVerifiedSnapshotAsync(
                    site.Id,
                    run.UserId,
                    current,
                    hostedFiles!,
                    run.Runtime,
                    run.Id,
                    run.KnowledgeReferences.Select(item => item.EntryId).ToList(),
                    ct);
            if (!await RenewLeaseAsync(
                    db,
                    run.Id,
                    leaseOwner,
                    DateTime.UtcNow,
                    leaseDuration,
                    CancellationToken.None))
                throw new DesignArtifactRunLeaseLostException(run.Id);

            // 目标空间是发起时冻结在 run 上的意图，在这里应用——浏览器可能早就不在了。
            // 建站已经成功，所以归属失败不让整轮失败，但也不静默：原因记到 run 上，
            // 前端拿到就按「已生成，但归属团队失败」提示，与浏览器还在时的行为一致。
            //
            // **排在所有还会失败的步骤之后**：补偿只认「私有、未发布、未分享」的站点
            // （CompensateGeneratedSiteCoreAsync 的围栏含 SharedTeamIds 为空），一旦先盖上
            // 团队再撞上续租或版本快照失败，补偿就一个候选都找不到、随即清掉清理计划——
            // 任务报失败，而站点和它的对象仍然挂在用户选的团队里，没有任何东西会来收拾
            //（Codex P2，2026-09-15）。归属成功之后没有别的会失败的动作，围栏因此不会被提前破坏；
            // 归属失败时站点仍是未分享状态，补偿照旧认得它。
            if (!string.IsNullOrWhiteSpace(run.DestinationTeamId) && site != null)
            {
                // 记到 run 上的这句话会原样进浏览器的提示框，所以只能是稳定的用户文案：
                // 异常的 Message 里可能带库名、主机、驱动状态，那些只该进服务端日志。
                string? destinationError = null;
                try
                {
                    var moved = await sites.SetSharedTeamsAsync(
                        site.Id, run.UserId, new List<string> { run.DestinationTeamId! }, ct);
                    if (moved == null)
                    {
                        logger?.LogWarning(
                            "生成任务归属团队时站点不可写 runId={RunId} siteId={SiteId} teamId={TeamId}",
                            run.Id, site.Id, run.DestinationTeamId);
                        destinationError = DestinationAssignmentFailure.SiteUnavailable;
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    // 被取消不是归属失败：接管者可能正在重跑这一轮，把它记成失败就是替别人下结论。
                    throw;
                }
                catch (Exception destinationEx)
                {
                    logger?.LogWarning(
                        destinationEx,
                        "生成任务归属团队失败 runId={RunId} siteId={SiteId} teamId={TeamId}",
                        run.Id, site.Id, run.DestinationTeamId);
                    destinationError = DestinationAssignmentFailure.Describe(destinationEx);
                }
                if (destinationError != null)
                {
                    // 与 model / phase 同一道租约闸：只按 run id 写的话，丢了租约的 worker 会把
                    // 接管者已经跑成功的那一轮改写成「归属失败」——写不中就是租约没了，停手。
                    if (!await PersistDestinationApplyErrorAsync(
                            db, run.Id, leaseOwner, destinationError, DateTime.UtcNow, CancellationToken.None))
                        throw new DesignArtifactRunLeaseLostException(run.Id);
                    // 内存里的 run 也要记上：终态事件就是从它构造的，只写库的话浏览器还在时反而看不到。
                    run.DestinationApplyError = destinationError;
                }
            }
            return new PersistedDesignArtifact(site.Id, baseline.Id, baseline.Status, site.SiteUrl, site.Title);
        }
        catch
        {
            try
            {
                if (run.ContractVersion == DesignArtifactContractVersions.Current)
                    await sites.CompensateGeneratedSiteWithLeaseAsync(site?.Id, run.Id, run.UserId, leaseOwner, CancellationToken.None);
                else
                    await sites.CompensateGeneratedSiteAsync(site?.Id, run.Id, run.UserId, CancellationToken.None);
            }
            catch (Exception cleanupEx)
            {
                await MarkCleanupPendingAsync(db, run.Id, cleanupEx, DateTime.UtcNow);
            }
            throw;
        }
    }

    internal static IReadOnlyList<HostedSiteVerifiedFile> BuildVerifiedHostedSiteFiles(
        IReadOnlyList<DesignWorkspaceFile> files,
        string hardenedHtml)
    {
        var hostedFiles = files.Select(file =>
        {
            byte[] content;
            try
            {
                content = Convert.FromBase64String(file.ContentBase64);
            }
            catch (FormatException)
            {
                throw new InvalidOperationException("设计产物文件损坏，请重新生成");
            }
            return new HostedSiteVerifiedFile(file.Path, content, file.Sha256, file.MediaType);
        }).ToArray();
        var entry = hostedFiles.SingleOrDefault(file => file.Path == "index.html")
                    ?? throw new InvalidOperationException("设计产物入口缺失，请重新生成");
        if (!string.Equals(
                System.Text.Encoding.UTF8.GetString(entry.Content),
                hardenedHtml,
                StringComparison.Ordinal))
            throw new InvalidOperationException("设计产物入口与最终安全版本不一致，请重新生成");
        return hostedFiles;
    }

    internal static IReadOnlyList<HostedSiteVerifiedFile> PrepareVerifiedHostedSiteFiles(
        IHostedSiteService sites,
        IReadOnlyList<DesignWorkspaceFile> files,
        string hardenedHtml,
        bool preserveVerifiedWebPackage = false)
    {
        var verified = BuildVerifiedHostedSiteFiles(files, hardenedHtml).ToArray();
        // 普通网页已由执行器完成安全物化并通过 Broker 验真，和修改草稿一样保留整包字节。
        // 再套旧上传 HTML 的改写会使 index 与包内 manifest 失配。
        if (preserveVerifiedWebPackage) return verified;
        var entryIndex = Array.FindIndex(verified, file => file.Path == "index.html");
        var prepared = sites.PrepareHtmlForHosting(verified[entryIndex].Content, "index.html");
        verified[entryIndex] = new HostedSiteVerifiedFile(
            "index.html",
            prepared,
            Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(prepared)).ToLowerInvariant(),
            "text/html");
        return verified;
    }

    internal static IReadOnlyList<DesignWorkspaceFile> PrepareWorkspaceFilesForHosting(
        IHostedSiteService sites,
        IReadOnlyList<DesignWorkspaceFile> files,
        string hardenedHtml,
        bool preserveVerifiedWebPackage = false)
    {
        var prepared = PrepareVerifiedHostedSiteFiles(sites, files, hardenedHtml, preserveVerifiedWebPackage)
            .Select(file => new DesignWorkspaceFile(
                file.Path,
                Convert.ToBase64String(file.Content),
                file.Sha256,
                file.Content.LongLength,
                file.MimeType))
            .ToArray();
        return prepared;
    }

    internal static string HardenExecutorOutput(
        string rawHtml,
        IReadOnlyList<DesignWorkspaceFile>? verifiedFiles)
    {
        var normalized = NormalizeTrustedSystemCspEnvelope(rawHtml);
        if (verifiedFiles != null && !string.Equals(normalized, rawHtml, StringComparison.Ordinal))
        {
            try
            {
                var legacyStrictHtml = HostedSiteRevisionRules.HardenGeneratedHtml(normalized);
                if (string.Equals(legacyStrictHtml, rawHtml, StringComparison.Ordinal))
                {
                    _ = BuildVerifiedHostedSiteFiles(verifiedFiles, rawHtml);
                    return rawHtml;
                }
            }
            catch (InvalidOperationException)
            {
                // 交互式受信包可能包含脚本；继续按包内资源策略核对。
            }
        }
        var hardened = verifiedFiles == null
            ? HostedSiteRevisionRules.HardenGeneratedHtml(normalized)
            : HostedSiteRevisionRules.HardenVerifiedPackageHtml(
                normalized,
                verifiedFiles.Select(file => file.Path).ToArray());
        if (verifiedFiles != null) _ = BuildVerifiedHostedSiteFiles(verifiedFiles, hardened);
        return hardened;
    }

    internal static DesignArtifactBrowserQualitySummary? ParseBrowserQualitySummary(
        IReadOnlyList<DesignWorkspaceFile>? verifiedFiles,
        bool requireHardPass = false)
    {
        const string evidencePath = "assets/visual-quality-report.json";
        var file = verifiedFiles?.SingleOrDefault(item => item.Path == evidencePath);
        if (file == null) return null;
        if (file.Size <= 0 || file.Size > 256 * 1024)
            throw new InvalidOperationException("浏览器质量证据大小不合法，请重新生成");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(file.ContentBase64); }
        catch (FormatException) { throw new InvalidOperationException("浏览器质量证据损坏，请重新生成"); }
        try
        {
            using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 32 });
            var root = document.RootElement;
            var ruleVersion = root.GetProperty("ruleVersion").GetString();
            var heuristicVersion = root.GetProperty("heuristicVersion").GetString();
            var finalHardPassed = root.GetProperty("finalHardPassed").GetBoolean();
            if (root.ValueKind != JsonValueKind.Object
                || root.GetProperty("schemaVersion").GetString() != "map-browser-quality-evidence-v1"
                || ruleVersion != "browser-hard-gate-v1"
                || heuristicVersion != "browser-aesthetic-heuristic-v1"
                || (requireHardPass && !finalHardPassed))
                throw new InvalidOperationException("浏览器质量证据合同不一致，请重新生成");
            if (ContainsForbiddenBrowserEvidence(root))
                throw new InvalidOperationException("浏览器质量证据包含不应持久化的模型或页面正文，请重新生成");
            var attempts = root.GetProperty("attempts");
            if (attempts.ValueKind != JsonValueKind.Array || attempts.GetArrayLength() is < 1 or > 3)
                throw new InvalidOperationException("浏览器质量证据轮次不合法，请重新生成");
            var repairAttempts = root.GetProperty("repairAttempts").GetInt32();
            var finalScore = root.GetProperty("finalScore").GetDouble();
            var firstPassPassed = root.GetProperty("firstPassPassed").GetBoolean();
            var repairSucceeded = root.GetProperty("repairSucceeded").GetBoolean();
            if (repairAttempts is < 0 or > 2
                || repairAttempts != attempts.GetArrayLength() - 1
                || (requireHardPass && firstPassPassed != (repairAttempts == 0))
                || repairSucceeded != (!firstPassPassed && finalHardPassed)
                || !double.IsFinite(finalScore)
                || finalScore is < 0 or > 100)
                throw new InvalidOperationException("浏览器质量证据指标不合法，请重新生成");
            var filesByPath = verifiedFiles!.ToDictionary(item => item.Path, StringComparer.Ordinal);
            var expectedViewports = new[] { "desktop", "mobile" };
            foreach (var attempt in attempts.EnumerateArray())
            {
                var viewportEntries = attempt.GetProperty("viewports").EnumerateArray().ToArray();
                var attemptViewports = viewportEntries
                    .Select(viewport => viewport.GetProperty("viewport").GetString())
                    .ToArray();
                if (!attemptViewports
                         .OfType<string>()
                         .Distinct(StringComparer.Ordinal)
                         .OrderBy(viewport => viewport, StringComparer.Ordinal)
                         .SequenceEqual(expectedViewports, StringComparer.Ordinal))
                {
                    throw new InvalidOperationException("浏览器质量证据缺少桌面或移动视口，请重新生成");
                }
                var refs = attempt.GetProperty("evidenceRefs").EnumerateArray()
                    .Select(item => item.GetString())
                    .ToArray();
                if (refs.Length != viewportEntries.Length || refs.Any(reference => reference is null))
                    throw new InvalidOperationException("浏览器质量证据截图引用不完整，请重新生成");
                foreach (var reference in refs.Select(reference => reference!))
                {
                    if (!reference.StartsWith("assets/quality/", StringComparison.Ordinal)
                        || !filesByPath.TryGetValue(reference, out var screenshot)
                        || screenshot.Size <= 0
                        || !string.Equals(screenshot.MediaType, "image/png", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("浏览器质量证据截图引用无效，请重新生成");
                }
            }
            string? referenceStyleCheck = null;
            if (root.TryGetProperty("referenceStyleChecked", out var referenceChecked)
                && referenceChecked.ValueKind == JsonValueKind.True)
            {
                var lastAttempt = attempts[attempts.GetArrayLength() - 1];
                if (lastAttempt.GetProperty("viewports").GetArrayLength() != 4)
                    throw new InvalidOperationException("参考风格检查缺少完整的视口或配色方案证据");
                referenceStyleCheck = lastAttempt.GetProperty("issueCodes").EnumerateArray().Any(
                    issue => issue.GetString() == "reference_style_mismatch") ? "mismatch" : "matched";
            }
            return new DesignArtifactBrowserQualitySummary
            {
                SchemaVersion = "map-browser-quality-evidence-v1",
                RuleVersion = ruleVersion,
                HeuristicVersion = heuristicVersion,
                FirstPassPassed = firstPassPassed,
                RepairAttempts = repairAttempts,
                RepairSucceeded = repairSucceeded,
                FinalHardPassed = finalHardPassed,
                FinalScore = finalScore,
                Viewports = expectedViewports.ToList(),
                ReferenceStyleCheck = referenceStyleCheck,
                EvidenceRef = evidencePath,
            };
        }
        catch (KeyNotFoundException) { throw new InvalidOperationException("浏览器质量证据缺少必填字段，请重新生成"); }
        catch (JsonException) { throw new InvalidOperationException("浏览器质量证据不是有效 JSON，请重新生成"); }
        catch (InvalidOperationException error) when (!error.Message.StartsWith("浏览器质量证据", StringComparison.Ordinal))
        {
            throw new InvalidOperationException("浏览器质量证据字段类型不合法，请重新生成");
        }
    }

    private static bool ContainsForbiddenBrowserEvidence(JsonElement element)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in element.EnumerateObject())
            {
                if (property.Name.Equals("html", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("rawHtml", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("raw_html", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("thinking", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("reasoning", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("chainOfThought", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("text_delta", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("textDelta", StringComparison.OrdinalIgnoreCase)
                    || property.Name.Equals("prompt", StringComparison.OrdinalIgnoreCase)) return true;
                if (ContainsForbiddenBrowserEvidence(property.Value)) return true;
            }
        }
        else if (element.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in element.EnumerateArray())
                if (ContainsForbiddenBrowserEvidence(item)) return true;
        }
        return false;
    }

    internal static bool ConsumePrivateOpenDesignChunk(
        DesignArtifactRun run,
        DesignArtifactExecutorChunk chunk,
        StringBuilder output)
    {
        if (run.Runtime != DesignArtifactRuntimes.OpenDesign
            || chunk.Type is not ("delta" or "thinking"))
            return false;

        if (chunk.Type == "delta" && chunk.VerifiedFiles is { Count: > 0 })
            output.Append(chunk.Content);

        return true;
    }

    internal static string? NormalizeExecutorInput(DesignArtifactRun run, string? currentHtml)
    {
        if (string.IsNullOrEmpty(currentHtml)
            || run.Operation != DesignArtifactOperations.Edit
            || run.Runtime != DesignArtifactRuntimes.MapGateway)
        {
            return currentHtml;
        }

        return NormalizeTrustedSystemCspEnvelope(currentHtml);
    }

    internal static string NormalizeTrustedSystemCspEnvelope(string html)
    {
        var stripped = HostedSiteRevisionRules.StripSingleTrustedSystemCspEnvelope(html);
        if (string.Equals(stripped, html, StringComparison.Ordinal)) return html;

        // 输入与输出共用此边界，避免相邻的重复系统包装被两个阶段各剥离一次。
        var strippedAgain = HostedSiteRevisionRules.StripSingleTrustedSystemCspEnvelope(stripped);
        return string.Equals(strippedAgain, stripped, StringComparison.Ordinal) ? stripped : html;
    }

    internal static async Task<bool> CompleteRunOrCompensateArtifactAsync(
        MongoDbContext db,
        DesignArtifactRun run,
        string leaseOwner,
        PersistedDesignArtifact artifact,
        IHostedSiteService sites,
        IHostedSiteRevisionService revisions,
        string phase,
        DateTime completedAt,
        CancellationToken ct)
    {
        if (run.DeploymentSlug != DeploymentScope.Current) return false;
        var completed = await CompleteRunAsync(
            db,
            run.Id,
            leaseOwner,
            artifact.SiteId,
            artifact.RevisionId,
            phase,
            completedAt,
            ct);
        if (completed) return true;

        try
        {
            if (run.Operation == DesignArtifactOperations.Edit)
            {
                await revisions.CompensateUnpublishedDraftAsync(
                    artifact.SiteId,
                    run.Id,
                    run.UserId,
                    artifact.RevisionId,
                    CancellationToken.None);
                await ClearCleanupPendingAsync(db, run.Id, completedAt);
            }
            else
            {
                await sites.CompensateGeneratedSiteAsync(
                    artifact.SiteId,
                    run.Id,
                    run.UserId,
                    CancellationToken.None);
            }
        }
        catch (Exception cleanupEx)
        {
            await MarkCleanupPendingAsync(db, run.Id, cleanupEx, completedAt);
        }

        return false;
    }

    internal static async Task MarkCleanupPendingAsync(
        MongoDbContext db,
        string runId,
        Exception error,
        DateTime attemptedAt)
    {
        var message = error.Message.Length <= 500 ? error.Message : error.Message[..500];
        await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (x.Status == RunStatuses.Committing || x.Status == RunStatuses.Error)),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.CleanupPending, true)
                .Set(x => x.CleanupAttemptedAt, attemptedAt)
                .Set(x => x.CleanupLastError, message),
            cancellationToken: CancellationToken.None);
    }

    private static Task ClearCleanupPendingAsync(MongoDbContext db, string runId, DateTime attemptedAt) =>
        db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId && x.Status == RunStatuses.Error && x.CleanupPending),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.CleanupPending, false)
                .Set(x => x.CleanupAttemptedAt, attemptedAt)
                .Set(x => x.CleanupArtifactSiteId, null)
                .Set(x => x.CleanupPublishAttemptId, null)
                .Set(x => x.CleanupAssetKeys, new List<string>())
                .Set(x => x.CleanupSiteRecordDeleted, false)
                .Set(x => x.CleanupLastError, null),
            cancellationToken: CancellationToken.None);

    internal static async Task<bool> BeginCommitAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        DateTime now,
        TimeSpan leaseDuration,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (x.Status == RunStatuses.Running
                     || x.ContractVersion == DesignArtifactContractVersions.Current
                     && x.Status == RunStatuses.Committing)
                 && x.CancelRequestedAt == null
                 && x.CleanupLeaseOwnerId == null
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > now),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.Status, RunStatuses.Committing)
                .Set(x => x.HeartbeatAt, now)
                .Set(x => x.LeaseExpiresAt, now + leaseDuration)
                .Set(x => x.UpdatedAt, now),
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    internal static async Task<DesignArtifactRun?> TryClaimAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        DateTime now,
        TimeSpan leaseDuration,
        CancellationToken ct)
    {
        var fb = Builders<DesignArtifactRun>.Filter;
        var filter = fb.Eq(x => x.Id, runId)
                     & fb.Eq(x => x.Status, RunStatuses.Queued)
                     & fb.Eq(x => x.CleanupLeaseOwnerId, null)
                     & fb.Eq(x => x.CancelRequestedAt, null);
        return await db.DesignArtifactRuns.FindOneAndUpdateAsync(
            Builders<DesignArtifactRun>.Filter.Eq(item => item.DeploymentSlug, DeploymentScope.Current) & (filter),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.Status, RunStatuses.Running)
                .Set(x => x.LeaseOwnerId, leaseOwner)
                .Set(x => x.LeaseExpiresAt, now + leaseDuration)
                .Set(x => x.HeartbeatAt, now)
                .Set(x => x.UpdatedAt, now),
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After },
            ct);
    }

    internal static async Task<DesignArtifactRun?> TryClaimWithLifecycleAsync(
        MongoDbContext db,
        IDesignArtifactLifecycleService lifecycle,
        string runId,
        string leaseOwner,
        DateTime now,
        TimeSpan leaseDuration,
        CancellationToken ct)
    {
        var candidate = await db.DesignArtifactRuns.Find(run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == runId))
            .FirstOrDefaultAsync(ct);
        if (candidate?.ContractVersion != DesignArtifactContractVersions.Current)
            return await TryClaimAsync(db, runId, leaseOwner, now, leaseDuration, ct);
        if (candidate.Status != RunStatuses.Queued || candidate.DeliveryWaitingSince != null) return null;
        try
        {
            return await lifecycle.StartAsync(
                new StartDesignArtifactSessionRequest(
                    candidate.Id,
                    candidate.UserId,
                    new DesignArtifactLifecycleExpectation(
                        candidate.LifecycleVersion,
                        candidate.WorkspaceRef?.BaseRevision,
                        candidate.VersionBoundary?.BaseContentHash),
                    leaseOwner,
                    now + leaseDuration),
                CancellationToken.None);
        }
        catch (DesignArtifactLifecycleException ex)
            when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
        {
            return null;
        }
    }

    internal static async Task<bool> RenewLeaseAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        DateTime now,
        TimeSpan leaseDuration,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (x.Status == RunStatuses.Running || x.Status == RunStatuses.Committing)
                 && x.CleanupLeaseOwnerId == null
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > now),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.HeartbeatAt, now)
                .Set(x => x.LeaseExpiresAt, now + leaseDuration)
                .Set(x => x.UpdatedAt, now),
            cancellationToken: ct);
        // Mongo 以毫秒存储时间；同毫秒续租可能不改变字节，但匹配仍证明租约有效。
        return write.MatchedCount == 1;
    }

    /// <summary>
    /// 落库实际执行模型。判据与 <see cref="PersistPhaseAsync"/> 完全一致（同一条租约闸），
    /// 未命中即代表租约已不在本 worker 手上，调用方据此停手，不要再往流里写东西。
    /// </summary>
    internal static async Task<bool> PersistResolvedModelAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        string? resolvedModel,
        string? resolvedPlatform,
        DateTime updatedAt,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && x.Status == RunStatuses.Running
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > updatedAt),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.ResolvedModel, resolvedModel)
                .Set(x => x.ResolvedPlatform, resolvedPlatform)
                .Max(x => x.UpdatedAt, updatedAt),
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    /// <summary>
    /// 归属失败写回 run，闸的判据与 <see cref="RenewLeaseAsync"/> 对齐而不是与
    /// <see cref="PersistResolvedModelAsync"/> 对齐：模型那条跑在流式阶段（Running），
    /// 这条跑在 BeginCommit 之后（Committing），照抄前者会让每一次归属失败都误判成租约丢失。
    /// 判「匹配」而不是「改动」：同值重写在 Mongo 里可能一个字节都不变，但匹配已证明租约有效。
    /// </summary>
    internal static async Task<bool> PersistDestinationApplyErrorAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        string destinationApplyError,
        DateTime updatedAt,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (x.Status == RunStatuses.Running || x.Status == RunStatuses.Committing)
                 && x.CleanupLeaseOwnerId == null
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > updatedAt),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.DestinationApplyError, destinationApplyError)
                .Max(x => x.UpdatedAt, updatedAt),
            cancellationToken: ct);
        return write.MatchedCount == 1;
    }

    internal static async Task<bool> PersistPhaseAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        int progress,
        string phase,
        DateTime updatedAt,
        CancellationToken ct,
        string? phaseCode = null)
    {
        var update = Builders<DesignArtifactRun>.Update
            .Set(x => x.Progress, progress)
            .Set(x => x.Phase, phase)
            .Set(x => x.LastProgressAt, updatedAt)
            .Max(x => x.UpdatedAt, updatedAt);
        if (!string.IsNullOrWhiteSpace(phaseCode))
            update = update.Set(x => x.PhaseCode, phaseCode);
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && x.Status == RunStatuses.Running
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > updatedAt),
            update,
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    internal static async Task<bool> PersistBrowserQualityAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        DesignArtifactBrowserQualitySummary summary,
        DateTime updatedAt,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == runId
                   && run.Status == RunStatuses.Running
                   && run.LeaseOwnerId == leaseOwner
                   && run.LeaseExpiresAt > updatedAt),
            Builders<DesignArtifactRun>.Update
                .Set(run => run.BrowserQuality, summary)
                .Max(run => run.UpdatedAt, updatedAt),
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    internal static async Task<bool> CompleteRunAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        string? artifactSiteId,
        string? artifactRevisionId,
        string phase,
        DateTime completedAt,
        CancellationToken ct,
        bool codeFilm = false,
        QuickCreationMedia? filmMetadata = null,
        QuickCreationNarrationMix? narrationMix = null,
        string? narrationError = null,
        string? hostingStatus = null)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == runId
                 && (codeFilm
                     ? x.ArtifactType == DesignArtifactTypes.CodeFilm && x.Status == RunStatuses.Running
                       && x.CancelRequestedAt == null && x.WorkspaceResultAssetKey != null
                     : x.Status == RunStatuses.Committing)
                 && x.CleanupLeaseOwnerId == null
                 && x.LeaseOwnerId == leaseOwner
                 && x.LeaseExpiresAt > completedAt),
            Builders<DesignArtifactRun>.Update
                .Set(x => x.Status, RunStatuses.Done)
                .Set(x => x.PhaseCode, DesignArtifactPhaseCodes.Completed)
                .Set(x => x.Progress, 100)
                .Set(x => x.Phase, phase)
                .Set(x => x.ArtifactSiteId, artifactSiteId)
                .Set(x => x.ArtifactRevisionId, artifactRevisionId)
                .Set(x => x.QuickCreationMedia, filmMetadata)
                .Set(x => x.QuickCreationNarrationMix, narrationMix)
                .Set(x => x.QuickCreationNarrationError, narrationError)
                .Set(x => x.QuickCreationHostingStatus, hostingStatus)
                .Set(x => x.QuickCreationVideoHomeAt,
                    hostingStatus == QuickCreationHostingWorker.Pending ? completedAt : (DateTime?)null)
                .Set(x => x.CleanupPending, false)
                .Set(x => x.CleanupArtifactSiteId, null)
                .Set(x => x.CleanupPublishAttemptId, null)
                .Set(x => x.CleanupAssetKeys, new List<string>())
                .Set(x => x.CleanupSiteRecordDeleted, false)
                .Set(x => x.CleanupLastError, null)
                .Set(x => x.CompletedAt, completedAt)
                .Max(x => x.UpdatedAt, completedAt),
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    internal static async Task<bool> RecordProducedArtifactAsync(
        MongoDbContext db,
        string runId,
        string leaseOwner,
        string siteId,
        string revisionId,
        CancellationToken ct)
    {
        var write = await db.DesignArtifactRuns.UpdateOneAsync(
            run => run.DeploymentSlug == DeploymentScope.Current && (run.Id == runId
                   && run.ContractVersion == DesignArtifactContractVersions.Current
                   && run.Status == RunStatuses.Committing
                   && run.CleanupLeaseOwnerId == null
                   && run.LeaseOwnerId == leaseOwner
                   && run.LeaseExpiresAt > DateTime.UtcNow),
            Builders<DesignArtifactRun>.Update
                .Set(run => run.ProducedArtifactSiteId, siteId)
                .Set(run => run.ProducedArtifactRevisionId, revisionId)
                .Set(run => run.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);
        return write.ModifiedCount == 1;
    }

    internal static async Task RecoverInterruptedRunsAsync(
        MongoDbContext db,
        IRunQueue queue,
        IRunEventStore events,
        DateTime now,
        CancellationToken ct,
        IHostedSiteService? sites = null,
        IHostedSiteRevisionService? revisions = null,
        IAssetStorage? workspaceStorage = null,
        IActivityActionRecorder? activityRecorder = null,
        IWebPageDesignArtifactLifecycleAdapter? publicLifecycle = null,
        IDesignArtifactLifecycleService? lifecycle = null,
        ILogger? logger = null,
        IReadOnlyList<Uri>? codeFilmSlots = null,
        bool separateDelivery = false)
    {
        codeFilmSlots ??= [];
        // 恢复以精确 revision 为主。唯一的跨 revision 动作是下面的「接管上一版的孤儿任务」：
        // 同项目同分支、上一版 revision 的 Running 任务，租约早已到期且结果未落定时，
        // 逐条 CAS 改写到本 revision，再走与同 revision 重启完全相同的终结路径。
        // 兄弟分支、别的项目与生产的任务一律不碰（cross-project-isolation 通道 8）；
        // 排队中的旧任务与「结果已落定未交付」的旧任务也不在此接管范围。
        if (workspaceStorage != null)
            await RecoverRejectedWorkspaceResultsAsync(db, workspaceStorage, now, ct);

        // 上一轮已经终结但清理失败的任务先重试；本轮新发现的任务只尝试一次，避免故障时紧密重试。
        var pendingCleanup = await db.DesignArtifactRuns
            .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.Status == RunStatuses.Error && x.CleanupPending))
            .Limit(100)
            .ToListAsync(ct);
        foreach (var candidate in pendingCleanup)
            await TryCompensateRecoveredRunAsync(db, candidate, sites, revisions, now);

        // 补偿认领后进程退出时任务仍是 Committing。先接管过期清理意图，
        // 再重新读取任务恢复可信结果，不能只清空 owner 后允许重新发布。
        if (sites != null)
        {
            var interruptedCleanup = await db.DesignArtifactRuns
                .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.Status == RunStatuses.Committing
                           && x.Operation == DesignArtifactOperations.Generate
                           && x.CleanupPending
                           && (x.CleanupStartedAt != null || x.CleanupLeaseOwnerId != null)
                           && x.LeaseOwnerId != null
                           && x.LeaseExpiresAt != null && x.LeaseExpiresAt <= now
                           && (x.CleanupLeaseExpiresAt == null || x.CleanupLeaseExpiresAt <= now)
                           && x.ProducedArtifactSiteId == null && x.ProducedArtifactRevisionId == null))
                .Limit(100)
                .ToListAsync(ct);
            foreach (var candidate in interruptedCleanup)
            {
                try
                {
                    await sites.RecoverGeneratedSiteCleanupAsync(
                        candidate.Id, candidate.UserId, candidate.LeaseOwnerId!, CancellationToken.None);
                }
                catch
                {
                    // 持久清理意图仍在；本轮不重新发布，下一轮继续接管。
                }
            }
        }

        // 接管只改写作用域并在任务上记下原因；终结交给下面同一条恢复路径，
        // 本轮批量满了没轮到的，下一轮照样按记下的原因终结。
        await AdoptRetiredRevisionRunsAsync(db, now, ct, logger);

        var staleRunning = await db.DesignArtifactRuns
            .Find(x => x.DeploymentSlug == DeploymentScope.Current && ((x.Status == RunStatuses.Running || x.Status == RunStatuses.Committing)
                       && ((x.LeaseExpiresAt != null && x.LeaseExpiresAt <= now)
                           || (x.LeaseExpiresAt == null && x.UpdatedAt <= now - LeaseDuration))))
            .Limit(100)
            .ToListAsync(ct);
        foreach (var candidate in staleRunning)
        {
            if (candidate.CleanupStartedAt != null || candidate.CleanupLeaseOwnerId != null)
                continue;

            if (candidate.CancelRequestedAt.HasValue)
            {
                if (await FinalizeRecoveredCancellationAsync(db, events, candidate, lifecycle, now))
                    continue;
            }

            if (lifecycle != null
                && candidate.ContractVersion == DesignArtifactContractVersions.Current
                && candidate.Runtime == DesignArtifactRuntimes.OpenDesign
                && !string.IsNullOrWhiteSpace(candidate.WorkspaceResultAssetKey)
                && string.IsNullOrWhiteSpace(candidate.ProducedArtifactSiteId)
                && string.IsNullOrWhiteSpace(candidate.ProducedArtifactRevisionId)
                && !string.IsNullOrWhiteSpace(candidate.LeaseOwnerId)
                && candidate.LeaseExpiresAt.HasValue)
            {
                try
                {
                    var resumed = await lifecycle.ResumeResultReadyAsync(
                        new ResumeResultReadyDesignArtifactSessionRequest(
                            candidate.Id,
                            candidate.UserId,
                            new DesignArtifactLifecycleExpectation(
                                candidate.LifecycleVersion,
                                candidate.WorkspaceRef?.BaseRevision,
                                candidate.VersionBoundary?.BaseContentHash,
                                candidate.LeaseOwnerId,
                                candidate.LeaseExpiresAt,
                                Recovery: true)),
                        CancellationToken.None);
                    try
                    {
                        await queue.EnqueueAsync(OpenDesignTransportResolver.QueueForRun(resumed, codeFilmSlots, separateDelivery), resumed.Id, CancellationToken.None);
                    }
                    catch
                    {
                        // Mongo queued 状态是权威恢复意图；下一轮 queue recovery 会继续补投。
                    }
                    try
                    {
                        await events.AppendEventAsync(
                            RunKinds.DesignArtifact,
                            resumed.Id,
                            "phase",
                            new { progress = resumed.Progress, message = resumed.Phase },
                            RunTtl,
                            CancellationToken.None);
                    }
                    catch
                    {
                        // Redis 仅为兼容投影。
                    }
                    continue;
                }
                catch (DesignArtifactLifecycleException ex)
                    when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
                {
                    // 另一个恢复器或原 Worker 已推进，不能把新状态反写为中断失败。
                    continue;
                }
            }

            var interruptedMessage = candidate.RetiredRevisionAdoptedAt.HasValue
                ? RedeployInterruptedMessage
                : RestartInterruptedMessage;
            var usesPublicLifecycle = publicLifecycle != null
                                      && candidate.ContractVersion == DesignArtifactContractVersions.Current
                                      && candidate.Runtime == DesignArtifactRuntimes.OpenDesign
                                      && !string.IsNullOrWhiteSpace(candidate.LeaseOwnerId)
                                      && candidate.LeaseExpiresAt.HasValue;
            if (usesPublicLifecycle)
            {
                try
                {
                    await publicLifecycle!.FailAsync(
                        candidate.Id,
                        WebPageDesignArtifactLifecycleAdapter.InterruptedFailureCode,
                        new DesignArtifactLifecycleLeaseAuthority(
                            candidate.LeaseOwnerId!,
                            candidate.LeaseExpiresAt,
                            Recovery: true),
                        CancellationToken.None);
                }
                catch (DesignArtifactLifecycleException ex)
                    when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
                {
                    continue;
                }
            }
            var write = await db.DesignArtifactRuns.UpdateOneAsync(
                x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == candidate.Id
                     && x.Status == (usesPublicLifecycle ? RunStatuses.Error : candidate.Status)
                     && x.LeaseOwnerId == candidate.LeaseOwnerId
                     && x.LeaseExpiresAt == candidate.LeaseExpiresAt),
                Builders<DesignArtifactRun>.Update
                    .Set(x => x.Status, RunStatuses.Error)
                    .Set(x => x.Error, interruptedMessage)
                    .Set(x => x.PhaseCode, DesignArtifactPhaseCodes.Interrupted)
                    .Set(x => x.Phase, interruptedMessage)
                    .Set(x => x.LastProgressAt, now)
                    .Set(x => x.UpdatedAt, now)
                    .Set(x => x.CompletedAt, now)
                    .Set(x => x.LeaseExpiresAt, null)
                    .Set(x => x.CleanupPending, candidate.Status == RunStatuses.Committing)
                    .Set(x => x.CleanupLastError, candidate.Status == RunStatuses.Committing
                        ? "等待清理未完成的设计产物"
                        : null),
                cancellationToken: CancellationToken.None);
            if (write.ModifiedCount == 0) continue;

            if (candidate.Status == RunStatuses.Committing)
                await TryCompensateRecoveredRunAsync(db, candidate, sites, revisions, now);

            var meta = await events.GetRunAsync(RunKinds.DesignArtifact, candidate.Id, CancellationToken.None)
                       ?? new RunMeta
                       {
                           TaskPermitId = candidate.TaskPermitId,
                           RunId = candidate.Id,
                           Kind = RunKinds.DesignArtifact,
                           CreatedByUserId = candidate.UserId,
                           CreatedAt = candidate.CreatedAt,
                       };
            meta.Status = RunStatuses.Error;
            meta.EndedAt = now;
            meta.ErrorCode = "DESIGN_ARTIFACT_INTERRUPTED";
            meta.ErrorMessage = interruptedMessage;
            await events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await events.AppendEventAsync(
                RunKinds.DesignArtifact,
                candidate.Id,
                "error",
                new { code = "DESIGN_ARTIFACT_INTERRUPTED", message = interruptedMessage },
                RunTtl,
                CancellationToken.None);
        }

        // 快捷创作和信息传递的排队意图跨同一预览分支的部署继续存活。仅迁移尚未领走的任务，
        // 已领走的仍受原版本租约保护。入队断线则由下一轮当前版本扫描收敛。
        if (DeploymentScope.CurrentDurable is { } durableScope && DeploymentScope.Current is { } currentScope)
        {
            var f = Builders<DesignArtifactRun>.Filter;
            var earlier = DesignArtifactTimingStats.ScopeFilter(durableScope)
                & f.Where(row => row.DeploymentSlug != currentScope
                    && (row.QuickCreation != null || (row.DeliveryTemplateId != null && row.DeliveryWaitingSince == null
                        && row.TaskPermitId != null && row.TaskPermitId != ""))
                    && row.Status == RunStatuses.Queued && row.LeaseOwnerId == null && row.CancelRequestedAt == null);
            var queued = await db.DesignArtifactRuns.Find(earlier).SortBy(row => row.CreatedAt).Limit(50).ToListAsync(ct);
            foreach (var candidate in queued)
            {
                var write = await db.DesignArtifactRuns.UpdateOneAsync(earlier & f.Eq(row => row.Id, candidate.Id)
                    & f.Eq(row => row.DeploymentSlug, candidate.DeploymentSlug),
                    MoveToDeployment(candidate, currentScope)
                        .Set(row => row.RecoveryEnqueuedAt, now), cancellationToken: ct);
                if (write.ModifiedCount == 1)
                    await queue.EnqueueAsync(OpenDesignTransportResolver.QueueForRun(candidate, codeFilmSlots, separateDelivery), candidate.Id, CancellationToken.None);
            }
        }

        var queueCandidates = await db.DesignArtifactRuns
            .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.Status == RunStatuses.Queued
                       && x.LeaseOwnerId == null && x.CancelRequestedAt == null
                       && x.DeliveryWaitingSince == null
                       && x.UpdatedAt <= now - QueueRecoveryDelay
                       && (x.RecoveryEnqueuedAt == null || x.RecoveryEnqueuedAt <= now - RecoveryInterval)))
            .SortBy(x => x.RecoveryEnqueuedAt).ThenBy(x => x.CreatedAt).ThenBy(x => x.Id)
            .Limit(100)
            .ToListAsync(ct);
        foreach (var candidate in queueCandidates)
        {
            var write = await db.DesignArtifactRuns.UpdateOneAsync(
                x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == candidate.Id
                     && x.Status == RunStatuses.Queued
                     && x.LeaseOwnerId == null && x.CancelRequestedAt == null
                     && x.DeliveryWaitingSince == null
                     && x.RecoveryEnqueuedAt == candidate.RecoveryEnqueuedAt),
                Builders<DesignArtifactRun>.Update.Set(x => x.RecoveryEnqueuedAt, now),
                cancellationToken: CancellationToken.None);
            if (write.ModifiedCount == 1)
                await queue.EnqueueAsync(OpenDesignTransportResolver.QueueForRun(candidate, codeFilmSlots, separateDelivery), candidate.Id, CancellationToken.None);
        }

        if (activityRecorder != null)
            await RecoverGeneratedSitePublicationActivitiesAsync(db, activityRecorder, ct);
    }

    /// <summary>
    /// 「上一版 revision 留下、已无人执行」的设计任务判据。唯一定义处：恢复器批量接管、
    /// 停止接口单条接管都走这里，不许在别处再抄一份。
    ///
    /// 为什么只能按租约判，而且按租约判是成立的：CDS 分支预览的 DeploymentSlug 带 commit
    /// revision，推一个新 commit 之后新进程的所有读写都按新 slug 过滤，上一版留下的 Running
    /// 任务既没人续租、也没人终结，查询（不按作用域）一直看到 Running，停止（按作用域）却
    /// 找不到它。设计任务与头像任务不同，它有可续期的执行租约：旧 worker 的心跳循环在
    /// 自己确认的租约到期那一刻就会取消执行（<see cref="RunLeaseHeartbeatLoopAsync"/>），
    /// 所以「租约到期 + 余量」本身就证明原执行方已经放手。接管时把 DeploymentSlug 改写成
    /// 本 revision，旧 worker 任何一次迟到的写入都按旧 slug 过滤、全部落空，这就是围栏。
    ///
    /// 不接管的：
    /// - 别的项目、别的分支、生产（正则只匹配本项目本分支的 revision 变体）；
    /// - 排队中的任务、正在提交（Committing）的任务；
    /// - 结果已经落定或正在落定的任务（工作区结果包、待写结果、已产出站点/版本、补偿清理中）——
    ///   这一类「结果已落定却没交付」由 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.open-design.md 另行登记，保持原样。
    ///
    /// <paramref name="now"/> 为 null 时去掉时间条件，只判「是不是本分支上一版的、结果未落定的
    /// 运行中任务」，停止接口用它区分「稍等就会自动结束」与「当前版本无法处理」。
    /// </summary>
    internal static FilterDefinition<DesignArtifactRun>? BuildRetiredRevisionRunFilter(
        string? currentScope,
        string? durableScope,
        DateTime? now)
    {
        if (string.IsNullOrWhiteSpace(currentScope) || string.IsNullOrWhiteSpace(durableScope))
            return null;
        var f = Builders<DesignArtifactRun>.Filter;
        var sameBranchAnyRevision = new MongoDB.Bson.BsonRegularExpression(
            $"^{System.Text.RegularExpressions.Regex.Escape(durableScope)}(?:::revision::.+)?$");
        var filter = f.Regex(x => x.DeploymentSlug, sameBranchAnyRevision)
                     & f.Ne(x => x.DeploymentSlug, currentScope)
                     & f.Eq(x => x.ArtifactType, DesignArtifactTypes.WebPage)
                     & f.Eq(x => x.Status, RunStatuses.Running)
                     & f.Eq(x => x.WorkspaceResultAssetKey, null)
                     & f.Eq(x => x.WorkspacePendingResultAssetKey, null)
                     & f.Eq(x => x.ProducedArtifactSiteId, null)
                     & f.Eq(x => x.ProducedArtifactRevisionId, null)
                     & f.Eq(x => x.ArtifactSiteId, null)
                     & f.Eq(x => x.ArtifactRevisionId, null)
                     & f.Ne(x => x.CleanupPending, true)
                     & f.Eq(x => x.CleanupStartedAt, null)
                     & f.Eq(x => x.CleanupLeaseOwnerId, null)
                     & f.Eq(x => x.RetiredRevisionSkippedAt, null);
        if (now == null) return filter;
        var releasedBefore = now.Value - RetiredRevisionAdoptionGrace;
        return filter & f.Or(
            f.And(f.Ne(x => x.LeaseExpiresAt, null), f.Lte(x => x.LeaseExpiresAt, releasedBefore)),
            f.And(f.Eq(x => x.LeaseExpiresAt, null), f.Lte(x => x.UpdatedAt, releasedBefore - LeaseDuration)));
    }

    /// <summary>
    /// 把一条「上一版 revision 留下、已无人执行」的任务改写到本 revision，返回改写后的文档；
    /// 不满足判据、已被别人接管或结果已写成托管版本时返回 null。单条 CAS，不批量改写。
    /// </summary>
    internal static async Task<DesignArtifactRun?> TryAdoptRetiredRevisionRunAsync(
        MongoDbContext db,
        DesignArtifactRun candidate,
        DateTime now,
        CancellationToken ct)
    {
        var currentScope = DeploymentScope.Current;
        var filter = BuildRetiredRevisionRunFilter(currentScope, DeploymentScope.CurrentDurable, now);
        if (filter == null) return null;
        if (await HasLandedRevisionAsync(db, candidate.Id, ct)) return null;
        var f = Builders<DesignArtifactRun>.Filter;
        var update = MoveToDeployment(candidate, currentScope)
            .Set(x => x.RetiredRevisionAdoptedAt, now);
        // 没有租约的旧任务（判据里 LeaseExpiresAt 为空的那一支）接管时补一份「已到期」的租约：
        // 执行方已确认不在，而停止收敛、恢复终结、公共生命周期都以租约为围栏，缺了它就只能干等下一轮。
        if (string.IsNullOrWhiteSpace(candidate.LeaseOwnerId))
            update = update.Set(x => x.LeaseOwnerId, $"retired-revision-adoption:{Guid.NewGuid():N}");
        if (!candidate.LeaseExpiresAt.HasValue)
            update = update.Set(x => x.LeaseExpiresAt, now);
        return await db.DesignArtifactRuns.FindOneAndUpdateAsync(
            filter
            & f.Eq(x => x.Id, candidate.Id)
            & f.Eq(x => x.DeploymentSlug, candidate.DeploymentSlug)
            & f.Eq(x => x.LeaseOwnerId, candidate.LeaseOwnerId)
            & f.Eq(x => x.LeaseExpiresAt, candidate.LeaseExpiresAt),
            update,
            new FindOneAndUpdateOptions<DesignArtifactRun, DesignArtifactRun>
            {
                ReturnDocument = ReturnDocument.After,
            },
            ct);
    }

    /// <summary>
    /// 这条任务是不是「本分支上一版留下、结果未落定的运行中任务」（不看租约是否已到期）。
    /// 停止接口用它区分「稍等会自动结束」与「当前版本处理不了」，与接管共用同一份判据。
    /// </summary>
    internal static async Task<bool> IsRetiredRevisionRunAsync(MongoDbContext db, string runId, CancellationToken ct)
    {
        var filter = BuildRetiredRevisionRunFilter(DeploymentScope.Current, DeploymentScope.CurrentDurable, now: null);
        return filter != null
               && await db.DesignArtifactRuns
                   .Find(filter & Builders<DesignArtifactRun>.Filter.Eq(x => x.Id, runId))
                   .AnyAsync(ct)
               && !await HasLandedRevisionAsync(db, runId, ct);
    }

    /// <summary>结果已写成托管版本（按来源任务反查）同样算「已落定」，不许把它判成失败。</summary>
    private static Task<bool> HasLandedRevisionAsync(MongoDbContext db, string runId, CancellationToken ct) =>
        db.HostedSiteRevisions.Find(revision => revision.SourceRunId == runId).AnyAsync(ct);

    private static async Task AdoptRetiredRevisionRunsAsync(
        MongoDbContext db,
        DateTime now,
        CancellationToken ct,
        ILogger? logger)
    {
        var filter = BuildRetiredRevisionRunFilter(DeploymentScope.Current, DeploymentScope.CurrentDurable, now);
        if (filter == null) return;
        var candidates = await db.DesignArtifactRuns.Find(filter).Limit(100).ToListAsync(ct);
        foreach (var candidate in candidates)
        {
            // 结果已写成托管版本的旧任务不接管，并在它身上记一笔，之后判据不再选中它。
            // 不记的话这类行一多就会每轮占满批次、被逐条拒绝，排在后面的真孤儿永远轮不到；
            // 记在任务上而不是先全量读出来再排除，是为了让每轮的读取量始终有上限。
            if (await HasLandedRevisionAsync(db, candidate.Id, ct))
            {
                await db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.Id == candidate.Id && x.DeploymentSlug == candidate.DeploymentSlug,
                    Builders<DesignArtifactRun>.Update.Set(x => x.RetiredRevisionSkippedAt, now),
                    cancellationToken: ct);
                continue;
            }
            var run = await TryAdoptRetiredRevisionRunAsync(db, candidate, now, ct);
            if (run == null) continue;
            logger?.LogWarning(
                "分支重新部署后，上一版服务留下的设计任务已无人执行，本版本接管并终结（已请求停止的记为取消，其余记为失败，用户需重新发起）；runId={RunId} 上一版作用域={RetiredScope} 本版作用域={CurrentScope} 上一版租约到期={LeaseExpiresAt:o}",
                run.Id,
                candidate.DeploymentSlug,
                run.DeploymentSlug,
                candidate.LeaseExpiresAt);
        }
    }

    internal static async Task<bool> FinalizeRecoveredCancellationAsync(
        MongoDbContext db,
        IRunEventStore events,
        DesignArtifactRun candidate,
        IDesignArtifactLifecycleService? lifecycle,
        DateTime cancelledAt)
    {
        DesignArtifactRun? cancelled;
        if (candidate.ContractVersion == DesignArtifactContractVersions.Current)
        {
            if (lifecycle == null
                || string.IsNullOrWhiteSpace(candidate.LeaseOwnerId)
                || !candidate.LeaseExpiresAt.HasValue)
                return false;
            try
            {
                cancelled = await lifecycle.CancelAsync(
                    new CancelDesignArtifactSessionRequest(
                        candidate.Id,
                        candidate.UserId,
                        new DesignArtifactLifecycleExpectation(
                            candidate.LifecycleVersion,
                            candidate.WorkspaceRef?.BaseRevision,
                            candidate.VersionBoundary?.BaseContentHash,
                            candidate.LeaseOwnerId,
                            candidate.LeaseExpiresAt,
                            Recovery: true)),
                    CancellationToken.None);
            }
            catch (DesignArtifactLifecycleException ex)
                when (ex.Code == DesignArtifactLifecycleErrorCodes.Conflict)
            {
                return true;
            }
        }
        else
        {
            cancelled = await db.DesignArtifactRuns.FindOneAndUpdateAsync<DesignArtifactRun, DesignArtifactRun>(
                item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == candidate.Id
                        && item.Status == RunStatuses.Running
                        && item.LeaseOwnerId == candidate.LeaseOwnerId
                        && item.LeaseExpiresAt == candidate.LeaseExpiresAt
                        && item.CancelRequestedAt == candidate.CancelRequestedAt
                        && item.ProducedArtifactSiteId == null
                        && item.ProducedArtifactRevisionId == null),
                Builders<DesignArtifactRun>.Update
                    .Set(item => item.Status, RunStatuses.Cancelled)
                    .Set(item => item.PhaseCode, DesignArtifactPhaseCodes.Cancelled)
                    .Set(item => item.Phase, "设计任务已取消")
                    .Set(item => item.Error, null)
                    .Set(item => item.CancelledAt, cancelledAt)
                    .Set(item => item.CompletedAt, cancelledAt)
                    .Set(item => item.UpdatedAt, cancelledAt)
                    .Set(item => item.LeaseExpiresAt, null),
                new FindOneAndUpdateOptions<DesignArtifactRun, DesignArtifactRun>
                {
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None);
            if (cancelled == null) return true;
        }

        try
        {
            var meta = await events.GetRunAsync(RunKinds.DesignArtifact, candidate.Id, CancellationToken.None)
                       ?? new RunMeta
                       {
                           TaskPermitId = candidate.TaskPermitId,
                           RunId = candidate.Id,
                           Kind = RunKinds.DesignArtifact,
                           CreatedByUserId = candidate.UserId,
                           CreatedAt = candidate.CreatedAt,
                       };
            meta.Status = RunStatuses.Cancelled;
            meta.EndedAt = cancelled.CancelledAt ?? cancelledAt;
            meta.ErrorCode = null;
            meta.ErrorMessage = null;
            await events.SetRunAsync(RunKinds.DesignArtifact, meta, RunTtl, ct: CancellationToken.None);
            await events.AppendEventAsync(
                RunKinds.DesignArtifact,
                candidate.Id,
                "cancelled",
                new { code = "DESIGN_ARTIFACT_CANCELLED", message = "设计任务已取消，未生成或发布新版本" },
                RunTtl,
                CancellationToken.None);
        }
        catch
        {
            // Mongo 终态是权威事实；Redis 投影由查询/SSE 回退补偿。
        }
        return true;
    }

    internal static async Task<bool> RecordGeneratedSitePublicationAsync(
        MongoDbContext db,
        IActivityActionRecorder activityRecorder,
        DesignArtifactRun run,
        CancellationToken ct)
    {
        if (run.Status != RunStatuses.Done
            || run.ArtifactType != DesignArtifactTypes.WebPage
            || run.Operation != DesignArtifactOperations.Generate
            || string.IsNullOrWhiteSpace(run.ArtifactSiteId)
            || !run.CompletedAt.HasValue)
            return false;

        var authoritativeRun = await db.DesignArtifactRuns.Find(item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == run.Id
                && item.Status == RunStatuses.Done
                && item.ArtifactType == DesignArtifactTypes.WebPage
                && item.Operation == DesignArtifactOperations.Generate
                && item.ArtifactSiteId != null
                && item.CompletedAt != null
                && item.PublishedActivityProjectionCompletedAt == null))
            .FirstOrDefaultAsync(ct);
        if (authoritativeRun == null) return false;

        var site = await db.HostedSites.Find(item =>
                item.Id == authoritativeRun.ArtifactSiteId
                && item.OwnerUserId == authoritativeRun.UserId
                && item.SourceType == "design-agent"
                && item.SourceRef == authoritativeRun.Id)
            .FirstOrDefaultAsync(ct);
        if (site == null)
        {
            var skippedAt = DateTime.UtcNow;
            await db.DesignArtifactRuns.UpdateOneAsync(
                item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == authoritativeRun.Id
                        && item.Status == RunStatuses.Done
                        && item.ArtifactType == DesignArtifactTypes.WebPage
                        && item.Operation == DesignArtifactOperations.Generate
                        && item.ArtifactSiteId == authoritativeRun.ArtifactSiteId
                        && item.CompletedAt == authoritativeRun.CompletedAt
                        && item.PublishedActivityProjectionCompletedAt == null),
                Builders<DesignArtifactRun>.Update
                    .Set(item => item.PublishedActivityProjectionCompletedAt, skippedAt)
                    .Set(item => item.PublishedActivityProjectionOutcome, "skipped")
                    .Set(item => item.PublishedActivityProjectionCode, "site_missing_or_mismatch"),
                cancellationToken: CancellationToken.None);
            run.PublishedActivityProjectionCompletedAt = skippedAt;
            run.PublishedActivityProjectionOutcome = "skipped";
            run.PublishedActivityProjectionCode = "site_missing_or_mismatch";
            return false;
        }

        var inserted = await activityRecorder.RecordDomainAsync(
            ActivityActionRegistry.GeneratedSitePublished,
            authoritativeRun.UserId,
            site.Id,
            site.Title,
            BuildGeneratedSitePublicationDeduplicationKey(authoritativeRun.Id),
            authoritativeRun.CompletedAt!.Value,
            ct);
        var recordedAt = DateTime.UtcNow;
        await db.DesignArtifactRuns.UpdateOneAsync(
            item => item.DeploymentSlug == DeploymentScope.Current && (item.Id == authoritativeRun.Id
                    && item.Status == RunStatuses.Done
                    && item.ArtifactType == DesignArtifactTypes.WebPage
                    && item.Operation == DesignArtifactOperations.Generate
                    && item.ArtifactSiteId == site.Id
                    && item.CompletedAt == authoritativeRun.CompletedAt
                    && item.PublishedActivityProjectionCompletedAt == null),
            Builders<DesignArtifactRun>.Update
                .Set(item => item.PublishedActivityRecordedAt, recordedAt)
                .Set(item => item.PublishedActivityProjectionCompletedAt, recordedAt)
                .Set(item => item.PublishedActivityProjectionOutcome, "recorded")
                .Set(item => item.PublishedActivityProjectionCode, null),
            cancellationToken: CancellationToken.None);
        run.PublishedActivityRecordedAt = recordedAt;
        run.PublishedActivityProjectionCompletedAt = recordedAt;
        run.PublishedActivityProjectionOutcome = "recorded";
        run.PublishedActivityProjectionCode = null;
        return inserted;
    }

    internal static async Task<int> RecoverGeneratedSitePublicationActivitiesAsync(
        MongoDbContext db,
        IActivityActionRecorder activityRecorder,
        CancellationToken ct)
    {
        var filter = Builders<DesignArtifactRun>.Filter.Eq(run => run.Status, RunStatuses.Done)
                     & Builders<DesignArtifactRun>.Filter.Eq(run => run.ArtifactType, DesignArtifactTypes.WebPage)
                     & Builders<DesignArtifactRun>.Filter.Eq(run => run.Operation, DesignArtifactOperations.Generate)
                     & Builders<DesignArtifactRun>.Filter.Type(
                         run => run.ArtifactSiteId,
                         MongoDB.Bson.BsonType.String)
                     & Builders<DesignArtifactRun>.Filter.Type(
                         run => run.CompletedAt,
                         MongoDB.Bson.BsonType.DateTime);
        var inserted = 0;
        const int batchSize = 100;
        const int maxBatches = 10;
        var attemptedIds = new List<string>();
        Exception? firstRetryableError = null;
        for (var batch = 0; batch < maxBatches; batch++)
        {
            var pageFilter = filter & Builders<DesignArtifactRun>.Filter.Eq(
                run => run.PublishedActivityProjectionCompletedAt,
                null);
            if (attemptedIds.Count > 0)
                pageFilter &= Builders<DesignArtifactRun>.Filter.Nin(run => run.Id, attemptedIds);
            var candidates = await db.DesignArtifactRuns
                .Find(Builders<DesignArtifactRun>.Filter.Eq(item => item.DeploymentSlug, DeploymentScope.Current) & (pageFilter))
                .SortByDescending(run => run.CompletedAt)
                .Limit(batchSize)
                .ToListAsync(ct);
            if (candidates.Count == 0) break;
            foreach (var candidate in candidates)
            {
                attemptedIds.Add(candidate.Id);
                try
                {
                    if (await RecordGeneratedSitePublicationAsync(
                            db,
                            activityRecorder,
                            candidate,
                            CancellationToken.None))
                        inserted++;
                }
                catch (Exception ex)
                {
                    firstRetryableError ??= ex;
                }
            }
            if (candidates.Count < batchSize) break;
        }
        if (firstRetryableError != null)
            throw new InvalidOperationException("生成站点发布动态仍有待重试项", firstRetryableError);
        return inserted;
    }

    internal static string BuildGeneratedSitePublicationDeduplicationKey(string runId) =>
        $"design-artifact:{runId}:site-published";

    internal static async Task<int> RecoverRejectedWorkspaceResultsAsync(
        MongoDbContext db,
        IAssetStorage storage,
        DateTime attemptedAt,
        CancellationToken ct,
        string? processEpoch = null)
    {
        var pendingWrites = await db.DesignArtifactRuns
            .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.WorkspaceResultAssetKey == null
                       && x.WorkspacePendingResultAssetKey != null
                       && x.WorkspacePendingResultAssetKey != string.Empty
                       && x.WorkspacePendingResultAttemptId != null
                       && x.WorkspacePendingResultAttemptId != string.Empty))
            .Limit(100)
            .ToListAsync(ct);
        var recovered = 0;
        foreach (var candidate in pendingWrites)
        {
            if (await DesignArtifactWorkspaceBroker.RecoverPendingWorkspaceResultAsync(
                    db,
                    storage,
                    candidate,
                    attemptedAt,
                    ct,
                    processEpoch: processEpoch))
                recovered++;
        }

        // 兼容修复前已经落库的晚到结果清理线索。
        var candidates = await db.DesignArtifactRuns
            .Find(x => x.DeploymentSlug == DeploymentScope.Current && (x.WorkspaceResultAssetKey == null
                       && x.WorkspaceRejectedResultAssetKey != null
                       && x.WorkspaceRejectedResultAssetKey != string.Empty))
            .Limit(100)
            .ToListAsync(ct);
        foreach (var candidate in candidates)
        {
            var key = candidate.WorkspaceRejectedResultAssetKey!;
            try
            {
                await storage.DeleteByKeyAsync(key, CancellationToken.None);
                var write = await db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == candidate.Id
                         && x.WorkspaceResultAssetKey == null
                         && x.WorkspaceRejectedResultAssetKey == key),
                    Builders<DesignArtifactRun>.Update
                        .Set(x => x.WorkspaceResultSha256, null)
                        .Set(x => x.WorkspaceRejectedResultAssetKey, null)
                        .Set(x => x.WorkspaceRejectedResultCleanupAttemptedAt, null)
                        .Set(x => x.WorkspaceRejectedResultCleanupError, null)
                        .Set(x => x.UpdatedAt, attemptedAt),
                    cancellationToken: CancellationToken.None);
                if (write.ModifiedCount == 1) recovered++;
            }
            catch (Exception ex)
            {
                var message = string.IsNullOrWhiteSpace(ex.Message) ? ex.GetType().Name : ex.Message;
                if (message.Length > 500) message = message[..500];
                await db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == candidate.Id
                         && x.WorkspaceResultAssetKey == null
                         && x.WorkspaceRejectedResultAssetKey == key),
                    Builders<DesignArtifactRun>.Update
                        .Set(x => x.WorkspaceRejectedResultCleanupAttemptedAt, attemptedAt)
                        .Set(x => x.WorkspaceRejectedResultCleanupError, message)
                        .Set(x => x.UpdatedAt, attemptedAt),
                    cancellationToken: CancellationToken.None);
            }
        }
        return recovered;
    }

    internal static async Task TryCompensateRecoveredRunAsync(
        MongoDbContext db,
        DesignArtifactRun run,
        IHostedSiteService? sites,
        IHostedSiteRevisionService? revisions,
        DateTime attemptedAt)
    {
        if (run.DeploymentSlug != DeploymentScope.Current) return;
        try
        {
            if (run.Operation == DesignArtifactOperations.Edit)
            {
                if (revisions == null || string.IsNullOrWhiteSpace(run.TargetSiteId))
                    throw new InvalidOperationException("页面草稿补偿服务或目标站点不可用");
                await revisions.CompensateUnpublishedDraftAsync(
                    run.TargetSiteId,
                    run.Id,
                    run.UserId,
                    run.ArtifactRevisionId,
                    CancellationToken.None);
                await db.DesignArtifactRuns.UpdateOneAsync(
                    x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == run.Id && x.Status == RunStatuses.Error && x.CleanupPending),
                    Builders<DesignArtifactRun>.Update
                        .Set(x => x.CleanupPending, false)
                        .Set(x => x.CleanupAttemptedAt, attemptedAt)
                        .Set(x => x.CleanupArtifactSiteId, null)
                        .Set(x => x.CleanupPublishAttemptId, null)
                        .Set(x => x.CleanupAssetKeys, new List<string>())
                        .Set(x => x.CleanupSiteRecordDeleted, false)
                        .Set(x => x.CleanupLastError, null),
                    cancellationToken: CancellationToken.None);
            }
            else
            {
                if (sites == null)
                    throw new InvalidOperationException("生成站点补偿服务不可用");
                await sites.CompensateGeneratedSiteAsync(
                    run.ArtifactSiteId,
                    run.Id,
                    run.UserId,
                    CancellationToken.None);
            }
        }
        catch (Exception ex)
        {
            var message = ex.Message.Length <= 500 ? ex.Message : ex.Message[..500];
            await db.DesignArtifactRuns.UpdateOneAsync(
                x => x.DeploymentSlug == DeploymentScope.Current && (x.Id == run.Id && x.Status == RunStatuses.Error && x.CleanupPending),
                Builders<DesignArtifactRun>.Update
                    .Set(x => x.CleanupAttemptedAt, attemptedAt)
                    .Set(x => x.CleanupLastError, message),
                cancellationToken: CancellationToken.None);
        }
    }

}

internal sealed record PersistedDesignArtifact(
    string SiteId,
    string RevisionId,
    string RevisionStatus,
    string? SiteUrl,
    string? Title);

internal sealed class DesignArtifactRunLeaseLostException(string runId)
    : InvalidOperationException($"Design artifact run lease lost: {runId}");
