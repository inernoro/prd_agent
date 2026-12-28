using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Security;
using Xunit;

namespace PrdAgent.Tests;

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class TaskExecutionLeaseTimingCollection
{
    public const string Name = "TaskExecutionLeaseTiming";
}

[Collection(TaskExecutionLeaseTimingCollection.Name)]
public class TaskExecutionLeaseRenewalTests
{
    private static readonly TaskExecutionLeaseProof SampleProof = new("permit-1", "run-1", "owner-token-1", 1);
    private static readonly TimeSpan ObservationTimeout = TimeSpan.FromSeconds(15);

    [Fact]
    public async Task TransientExceptionDuringRenewal_RetriesWithinWindowAndKeepsLeaseAlive()
    {
        var callCount = 0;
        var thirdRenewReached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(proof =>
        {
            Assert.Equal(SampleProof, proof);
            var current = Interlocked.Increment(ref callCount);
            if (current == 1)
                throw new TaskExecutionAdmissionException("TASK_EXECUTION_UNAVAILABLE", "Mongo transient blip", 503);
            if (current == 2)
                throw new TimeoutException("Transient socket timeout");
            thirdRenewReached.TrySetResult();
            return Task.FromResult(true);
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(30),
            transientRetryInterval: TimeSpan.FromMilliseconds(15),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(800));

        await thirdRenewReached.Task.WaitAsync(ObservationTimeout);
        Assert.False(lease.IsLost);
        Assert.False(lease.LostToken.IsCancellationRequested);
        Assert.True(Volatile.Read(ref callCount) >= 3);
    }

    [Fact]
    public async Task Deterministic4xxRevocation_CancelsLostTokenImmediatelyWithoutRetry()
    {
        var callCount = 0;
        var lostObserved = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(_ =>
        {
            Interlocked.Increment(ref callCount);
            throw new TaskExecutionAdmissionException("TASK_TRIGGER_REVOKED", "任务触发身份或凭据已失效", 403);
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(25),
            transientRetryInterval: TimeSpan.FromMilliseconds(15),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(800));

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult());
        await lostObserved.Task.WaitAsync(ObservationTimeout);

        await Task.Delay(60);
        Assert.True(lease.IsLost);
        Assert.Equal(1, Volatile.Read(ref callCount));
    }

    [Fact]
    public async Task CoordinatorReturnsFalse_CancelsLostTokenImmediately()
    {
        var callCount = 0;
        var lostObserved = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(_ =>
        {
            Interlocked.Increment(ref callCount);
            return Task.FromResult(false);
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(25),
            transientRetryInterval: TimeSpan.FromMilliseconds(15),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(800));

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult());
        await lostObserved.Task.WaitAsync(ObservationTimeout);

        Assert.True(lease.IsLost);
        Assert.Equal(1, Volatile.Read(ref callCount));
    }

    [Fact]
    public async Task ContinuousTransientFailuresExceedingMaxWindow_FailsClosed()
    {
        var callCount = 0;
        var lostObserved = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(_ =>
        {
            Interlocked.Increment(ref callCount);
            throw new TimeoutException("Persistent storage outage");
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(25),
            transientRetryInterval: TimeSpan.FromMilliseconds(20),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(320));

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult());
        await lostObserved.Task.WaitAsync(ObservationTimeout);

        Assert.True(lease.IsLost);
        Assert.True(Volatile.Read(ref callCount) >= 2);
    }

    [Fact]
    public async Task HungRenewalCallIgnoringCancellationToken_CancelsLostTokenAtMaxWindow()
    {
        var neverCompletes = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var lostObserved = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(_ => neverCompletes.Task);

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(25),
            transientRetryInterval: TimeSpan.FromMilliseconds(15),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(180));

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult());
        await lostObserved.Task.WaitAsync(ObservationTimeout);

        Assert.True(lease.IsLost);
    }

    [Fact]
    public async Task DisposeWhileInFlightRenewalThrowsWrappedException_DoesNotMarkLeaseLost()
    {
        var enteredRenewal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(async (_, ct) =>
        {
            enteredRenewal.TrySetResult();
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
                return true;
            }
            catch (OperationCanceledException)
            {
                // 模拟存储层将取消包装为 503 异常抛出
                throw new TaskExecutionAdmissionException("TASK_EXECUTION_UNAVAILABLE", "aborted during shutdown", 503);
            }
        });

        var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(20),
            transientRetryInterval: TimeSpan.FromMilliseconds(15),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(900));

        await enteredRenewal.Task.WaitAsync(ObservationTimeout);
        await lease.DisposeAsync();

        Assert.False(lease.IsLost);
    }

    [Fact]
    public async Task SlowSuccessfulRenewalFollowedByOutage_AnchorsSafetyWindowToRenewalStartNotReturn()
    {
        var callCount = 0;
        long call1ReturnedTicks = 0;
        var lostObserved = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(async (_, ct) =>
        {
            var current = Interlocked.Increment(ref callCount);
            if (current == 1)
            {
                // 模拟服务端早已完成续期但响应在回程延迟 300ms 才到达客户端
                await Task.Delay(300, ct);
                Volatile.Write(ref call1ReturnedTicks, Environment.TickCount64);
                return true;
            }
            throw new TimeoutException("Outage immediately after slow renewal return");
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(30),
            transientRetryInterval: TimeSpan.FromMilliseconds(20),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(520));

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult(Environment.TickCount64));
        var lostAtTicks = await lostObserved.Task.WaitAsync(ObservationTimeout);
        var returnedAt = Volatile.Read(ref call1ReturnedTicks);

        Assert.True(returnedAt > 0);
        // 从第 1 次续期发起起算窗口共 520ms，回程已消耗 300ms，返回后剩余安全窗口仅约 220ms（远小于从返回重算的 520ms）
        var elapsedAfterSlowReturnMs = lostAtTicks - returnedAt;
        Assert.True(
            elapsedAfterSlowReturnMs < 440,
            $"Expected LostToken to fire within remaining window from call start (< 440ms after slow return), actual={elapsedAfterSlowReturnMs}ms");
    }

    [Fact]
    public async Task SlowSuccessfulRenewalWhenStoreRemainsHealthy_ImmediatelyRenewsWithoutFalseLeaseLoss()
    {
        var callCount = 0;
        var thirdRenewReached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator(async (_, ct) =>
        {
            var current = Interlocked.Increment(ref callCount);
            if (current == 1)
            {
                // 第 1 次续期耗时 180ms（超过一个 120ms 常规间隔但仍在剩余窗口内），存储已恢复健康
                await Task.Delay(180, ct);
                return true;
            }
            if (current >= 3)
            {
                thirdRenewReached.TrySetResult();
            }
            return true;
        });

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(120),
            transientRetryInterval: TimeSpan.FromMilliseconds(20),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(600));

        await thirdRenewReached.Task.WaitAsync(ObservationTimeout);
        Assert.False(lease.IsLost);
        Assert.True(Volatile.Read(ref callCount) >= 3);
    }

    [Fact]
    public async Task SlowInitialAcquisitionFollowedByOutage_AnchorsFirstSafetyWindowToAcquireStart()
    {
        var callCount = 0;
        var lostObserved = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator((_, _) =>
        {
            Interlocked.Increment(ref callCount);
            throw new TimeoutException("Outage after slow FindOneAndUpdateAsync return");
        });

        var constructedTicks = Environment.TickCount64;
        // 模拟持久层在 300ms 前已评估 $$NOW 并授予租约，但响应延迟到此刻才返回并构造 TaskExecutionLease
        var acquireStartedTicks = constructedTicks - 300;

        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(120),
            transientRetryInterval: TimeSpan.FromMilliseconds(20),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(520),
            initialConfirmedTicks: acquireStartedTicks);

        using var reg = lease.LostToken.Register(() => lostObserved.TrySetResult(Environment.TickCount64));
        var lostAtTicks = await lostObserved.Task.WaitAsync(ObservationTimeout);

        // 首次安全窗口以获取发起时刻为锚点：剩余窗口约 220ms，构造后应在远早于 520ms 处触发 LostToken
        var elapsedSinceConstructMs = lostAtTicks - constructedTicks;
        Assert.True(
            elapsedSinceConstructMs < 440,
            $"Expected LostToken within remaining initial window (< 440ms after delayed construct), actual={elapsedSinceConstructMs}ms");
        Assert.True(Volatile.Read(ref callCount) >= 1);
    }

    [Fact]
    public async Task SlowInitialAcquisitionWhenStoreHealthy_RenewsImmediatelyWithoutWaitingFullInterval()
    {
        var firstRenewTicks = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = new StubTaskExecutionCoordinator((_, _) =>
        {
            firstRenewTicks.TrySetResult(Environment.TickCount64);
            return Task.FromResult(true);
        });

        var constructedTicks = Environment.TickCount64;
        // 获取耗时 400ms 已超过常规续期间隔 350ms，但仍在 900ms 安全窗口内：构造后应立即发起首次续期
        await using var lease = new TaskExecutionLease(
            coordinator,
            SampleProof,
            renewInterval: TimeSpan.FromMilliseconds(350),
            transientRetryInterval: TimeSpan.FromMilliseconds(20),
            maxUnrenewedWindow: TimeSpan.FromMilliseconds(900),
            initialConfirmedTicks: constructedTicks - 400);

        var renewedAt = await firstRenewTicks.Task.WaitAsync(ObservationTimeout);
        Assert.False(lease.IsLost);
        Assert.True(
            renewedAt - constructedTicks < 260,
            $"Expected immediate renewal after slow acquisition (< 260ms), actual={renewedAt - constructedTicks}ms");
    }

    private sealed class StubTaskExecutionCoordinator(Func<TaskExecutionLeaseProof, CancellationToken, Task<bool>> onRenew) : ITaskExecutionCoordinator
    {
        public StubTaskExecutionCoordinator(Func<TaskExecutionLeaseProof, Task<bool>> simpleOnRenew)
            : this((proof, _) => simpleOnRenew(proof)) { }

        public Task<bool> RenewAsync(TaskExecutionLeaseProof proof, CancellationToken ct) => onRenew(proof, ct);
        public Task<bool> CompleteAsync(TaskExecutionLeaseProof proof, CancellationToken ct) => Task.FromResult(true);
        public Task<TaskExecutionAdmission> RegisterAsync(GatewayTaskPermitRecord permit, bool inline, CancellationToken ct) => throw new NotSupportedException();
        public Task<TaskExecutionLease> AcquireAsync(string permitId, string? runId, CancellationToken ct) => throw new NotSupportedException();
        public Task<bool> ValidateAsync(TaskExecutionLeaseProof proof, bool beforeDispatch, CancellationToken ct) => throw new NotSupportedException();
        public Task<bool> ValidateHashAsync(string permitId, string? runId, string ownerHash, long fence, bool beforeDispatch, CancellationToken ct, string? businessRunId = null) => throw new NotSupportedException();
        public Task<bool> TryReleaseForRetryAsync(TaskExecutionLeaseProof proof, CancellationToken ct) => Task.FromResult(false);
        public Task RevokeAsync(string permitId, string? runId, CancellationToken ct) => Task.CompletedTask;
        public Task ChangeActorAuthorizationAsync(string tenantId, string actorId, bool enabled, CancellationToken ct) => Task.CompletedTask;
        public Task ChangeCredentialAuthorizationAsync(string tenantId, string credentialId, bool enabled, CancellationToken ct) => Task.CompletedTask;
        public Task RevokeCredentialAsync(string tenantId, string credentialId, CancellationToken ct) => Task.CompletedTask;
        public Task<(long Actor, long Credential)> ReadAuthorizationVersionsAsync(string tenantId, string actorId, string credentialId, CancellationToken ct) => Task.FromResult((0L, 0L));
        public Task SaveAcceptedResponseAsync(string permitId, int status, string contentType, string? body, CancellationToken ct) => Task.CompletedTask;
    }
}
