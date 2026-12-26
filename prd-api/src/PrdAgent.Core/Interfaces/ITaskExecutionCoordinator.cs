using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Security;

namespace PrdAgent.Core.Interfaces;

/// <summary>平台付费任务的业务身份、执行代次与撤销裁决。业务不得以本地状态代替此授权。</summary>
public interface ITaskExecutionCoordinator
{
    Task<TaskExecutionAdmission> RegisterAsync(GatewayTaskPermitRecord permit, bool inline, CancellationToken ct);
    Task<TaskExecutionLease> AcquireAsync(string permitId, string? runId, CancellationToken ct);
    Task<bool> RenewAsync(TaskExecutionLeaseProof proof, CancellationToken ct);
    Task<bool> ValidateAsync(TaskExecutionLeaseProof proof, bool beforeDispatch, CancellationToken ct);
    Task<bool> ValidateHashAsync(string permitId, string? runId, string ownerHash, long fence,
        bool beforeDispatch, CancellationToken ct, string? businessRunId = null);
    Task<bool> CompleteAsync(TaskExecutionLeaseProof proof, CancellationToken ct);
    Task BindVideoReceiptAsync(string permitId, string runId, VideoReceiptTarget target, string tenantId, CancellationToken ct)
        => Task.FromException(new TaskExecutionAdmissionException("TASK_VIDEO_RECEIPT_UNSUPPORTED", "当前执行器不支持受限核账。"));
    Task<TaskExecutionLease> AcquireVideoReceiptAsync(string permitId, string runId, CancellationToken ct)
        => Task.FromException<TaskExecutionLease>(new TaskExecutionAdmissionException("TASK_VIDEO_RECEIPT_UNSUPPORTED", "当前执行器不支持受限核账。"));
    Task<bool> ValidateVideoReceiptAsync(TaskExecutionLeaseProof proof, VideoReceiptTarget target, bool beforeDispatch, CancellationToken ct)
        => Task.FromResult(false);
    Task<bool> RenewVideoReceiptAsync(TaskExecutionLeaseProof proof, VideoReceiptTarget target, CancellationToken ct)
        => Task.FromResult(false);
    Task<bool> ReleaseVideoReceiptAsync(TaskExecutionLeaseProof proof, VideoReceiptTarget target, CancellationToken ct)
        => Task.FromResult(false);
    Task RevokeVideoReceiptAsync(string permitId, string runId, CancellationToken ct) => RevokeAsync(permitId, runId, ct);
    Task<bool> TryReleaseForRetryAsync(TaskExecutionLeaseProof proof, CancellationToken ct);
    Task RevokeAsync(string permitId, string? runId, CancellationToken ct);
    Task ChangeActorAuthorizationAsync(string tenantId, string actorId, bool enabled, CancellationToken ct);
    Task ChangeCredentialAuthorizationAsync(string tenantId, string credentialId, bool enabled, CancellationToken ct);
    Task RevokeCredentialAsync(string tenantId, string credentialId, CancellationToken ct);
    Task<(long Actor, long Credential)> ReadAuthorizationVersionsAsync(
        string tenantId, string actorId, string credentialId, CancellationToken ct);
    Task SaveAcceptedResponseAsync(string permitId, int status, string contentType, string? body, CancellationToken ct);
}

public sealed record TaskExecutionAdmission(GatewayTaskPermitRecord Permit, bool Replayed, TaskExecutionLease? Lease);

public sealed record TaskExecutionAttempt(TaskExecutionLease? Lease, bool ShouldSkip) : IAsyncDisposable
{
    public static async Task<TaskExecutionAttempt> AcquireAsync(ITaskExecutionCoordinator? coordinator,
        string? permitId, string runId)
    {
        // 无平台服务的测试装配不制造权限；生产统一出口仍强制拒绝没有租约的身份。
        if (coordinator is null || string.IsNullOrWhiteSpace(permitId)) return new(null, false);
        try { return new(await coordinator.AcquireAsync(permitId, runId, CancellationToken.None), false); }
        catch (TaskExecutionAdmissionException e) when (e.Code == "TASK_EXECUTION_UNAVAILABLE" && e.StatusCode == 409)
        { return new(null, true); }
    }
    public ValueTask DisposeAsync() => Lease?.DisposeAsync() ?? ValueTask.CompletedTask;
}

/// <summary>租约由后台独立续期，HTTP 被动断开不取消。失效后永久停止续期，不能复活旧代次。</summary>
public sealed class TaskExecutionLease : IAsyncDisposable
{
    private static readonly TimeSpan DefaultRenewInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan DefaultTransientRetryInterval = TimeSpan.FromSeconds(2);
    // TaskExecutionCoordinator.LeaseMilliseconds = 45_000；预留 5 秒安全余量，超过 40 秒未确认续期则按失锁停机。
    private static readonly TimeSpan DefaultMaxUnrenewedWindow = TimeSpan.FromSeconds(40);

    private readonly ITaskExecutionCoordinator _coordinator;
    private readonly CancellationTokenSource _stop = new();
    private readonly CancellationTokenSource _lost = new();
    private readonly Task _renewal;
    private readonly bool _borrowed;
    private readonly VideoReceiptTarget? _videoReceipt;
    private readonly TimeSpan _renewInterval;
    private readonly TimeSpan _transientRetryInterval;
    private readonly TimeSpan _maxUnrenewedWindow;
    private readonly long _initialConfirmedTicks;
    private int _disposed;
    private int _awaitRecovery;

    public TaskExecutionLeaseProof Proof { get; }
    public TaskExecutionIdentity Identity => new(Proof.PermitId, Proof.RunId, Proof, _videoReceipt);
    public CancellationToken LostToken => _lost.Token;
    public bool IsLost => _lost.IsCancellationRequested;

    public TaskExecutionLease(
        ITaskExecutionCoordinator coordinator,
        TaskExecutionLeaseProof proof,
        bool borrowed = false,
        VideoReceiptTarget? videoReceipt = null,
        TimeSpan? renewInterval = null,
        TimeSpan? transientRetryInterval = null,
        TimeSpan? maxUnrenewedWindow = null,
        long? initialConfirmedTicks = null)
    {
        _coordinator = coordinator;
        Proof = proof;
        _borrowed = borrowed;
        _videoReceipt = videoReceipt;
        _renewInterval = renewInterval is { TotalMilliseconds: > 0 } ri ? ri : DefaultRenewInterval;
        _transientRetryInterval = transientRetryInterval is { TotalMilliseconds: > 0 } tri ? tri : DefaultTransientRetryInterval;
        _maxUnrenewedWindow = maxUnrenewedWindow is { TotalMilliseconds: > 0 } mw ? mw : DefaultMaxUnrenewedWindow;
        _initialConfirmedTicks = initialConfirmedTicks ?? Environment.TickCount64;
        _renewal = borrowed ? Task.CompletedTask : RenewAsync();
    }

    private async Task RenewAsync()
    {
        var lastConfirmedTicks = _initialConfirmedTicks;
        var initialElapsed = TimeSpan.FromMilliseconds(Math.Max(0, Environment.TickCount64 - lastConfirmedTicks));
        if (initialElapsed >= _maxUnrenewedWindow)
        {
            _lost.Cancel();
            return;
        }
        var initialRemaining = _maxUnrenewedWindow - initialElapsed;
        var desiredInitialDelay = _renewInterval - initialElapsed;
        var nextDelay = desiredInitialDelay <= TimeSpan.Zero || desiredInitialDelay >= initialRemaining
            ? TimeSpan.Zero
            : desiredInitialDelay;
        try
        {
            while (!_stop.IsCancellationRequested)
            {
                await Task.Delay(nextDelay, _stop.Token);
                var remainingBeforeCall = _maxUnrenewedWindow - TimeSpan.FromMilliseconds(Environment.TickCount64 - lastConfirmedTicks);
                if (remainingBeforeCall <= TimeSpan.Zero)
                {
                    _lost.Cancel();
                    return;
                }

                bool renewed;
                // Mongo 端以服务端处理时刻的 $$NOW + 45s 刷新租约；取调用发起前时刻作为下界锚点，
                // 即使本次续期响应在网络回程延迟数秒，后续 40s 安全窗口也严格早于持久租约到期时刻。
                var callStartedTicks = Environment.TickCount64;
                using var callCts = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
                callCts.CancelAfter(remainingBeforeCall);
                try
                {
                    var renewTask = _videoReceipt is null
                        ? _coordinator.RenewAsync(Proof, callCts.Token)
                        : _coordinator.RenewVideoReceiptAsync(Proof, _videoReceipt, callCts.Token);
                    renewed = await renewTask.WaitAsync(remainingBeforeCall, _stop.Token);
                }
                catch (OperationCanceledException) when (_stop.IsCancellationRequested)
                {
                    return;
                }
                catch (TaskExecutionAdmissionException ex) when (ex.StatusCode is >= 400 and < 500)
                {
                    if (_stop.IsCancellationRequested)
                    {
                        return;
                    }
                    // 4xx（如账号或触发凭据被停用 TASK_TRIGGER_REVOKED）属于确定性撤销，立即终止续期
                    _lost.Cancel();
                    return;
                }
                catch (Exception)
                {
                    if (_stop.IsCancellationRequested)
                    {
                        return;
                    }
                    // 瞬时数据库抖动或网络超时（如 503 TASK_EXECUTION_UNAVAILABLE）：在剩余有效租约窗口内快速重试；
                    // 若当次调用本身已耗尽剩余窗口（callCts 超时或 WaitAsync 超时），立即触发 LostToken 失败关闭，绝不越过持久租约 TTL。
                    var elapsed = TimeSpan.FromMilliseconds(Environment.TickCount64 - lastConfirmedTicks);
                    if (callCts.IsCancellationRequested || elapsed >= _maxUnrenewedWindow)
                    {
                        _lost.Cancel();
                        return;
                    }
                    var remaining = _maxUnrenewedWindow - elapsed;
                    nextDelay = remaining < _transientRetryInterval ? remaining : _transientRetryInterval;
                    continue;
                }

                if (!renewed)
                {
                    _lost.Cancel();
                    return;
                }

                lastConfirmedTicks = callStartedTicks;
                var callElapsed = TimeSpan.FromMilliseconds(Environment.TickCount64 - lastConfirmedTicks);
                var remainingFromCallStart = _maxUnrenewedWindow - callElapsed;
                if (remainingFromCallStart <= TimeSpan.Zero)
                {
                    _lost.Cancel();
                    return;
                }
                var desiredDelay = _renewInterval - callElapsed;
                nextDelay = desiredDelay <= TimeSpan.Zero || desiredDelay >= remainingFromCallStart
                    ? TimeSpan.Zero
                    : desiredDelay;
            }
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested) { }
        catch { _lost.Cancel(); }
    }

    /// <summary>仅独占租约可以交还明确未发送的任务；代次与发送计数由持久协调器原子核验。</summary>
    public Task<bool> TryReleaseForRetryAsync(CancellationToken ct = default)
        => _borrowed || _videoReceipt is not null || Volatile.Read(ref _disposed) != 0
            ? Task.FromResult(false)
            : _coordinator.TryReleaseForRetryAsync(Proof, ct);

    /// <summary>限业务已持久化回队的任务。归还不确定时留给持久协调器按到期、代次和派发记录恢复。</summary>
    public async Task<bool> TryReleaseParkedAsync(CancellationToken ct = default)
    {
        try { return await TryReleaseForRetryAsync(ct); }
        catch
        {
            Volatile.Write(ref _awaitRecovery, 1);
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _stop.Cancel();
        try { await _renewal; }
        catch (OperationCanceledException) { }
        if (!_borrowed && _videoReceipt is null && Volatile.Read(ref _awaitRecovery) == 0)
        {
            try
            {
                if (!await _coordinator.CompleteAsync(Proof, CancellationToken.None)) _lost.Cancel();
            }
            catch { _lost.Cancel(); }
        }
        if (_videoReceipt is not null)
        {
            try { await _coordinator.ReleaseVideoReceiptAsync(Proof, _videoReceipt, CancellationToken.None); }
            catch { _lost.Cancel(); }
        }
        _stop.Dispose();
        // 异步子操作可能仍观察 LostToken；不释放其源，失效状态必须保持可观察。
    }
}
