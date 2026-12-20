using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests;

public class DesignArtifactProviderCatalogTests
{
    [Fact]
    public async Task CatalogAcceptsAdditionalProviderWithoutChangingController()
    {
        using var cache = NewCache();
        var catalog = new DesignArtifactProviderCatalog(
            [new BuiltInDesignArtifactProviderDefinitionSource(), new ClosedDesignDefinitionSource()],
            [new StubExecutor("map-gateway"), new StubExecutor("closed-design")],
            [],
            cache);

        var capability = await catalog.FindAsync("user-1", "closed-design");

        Assert.NotNull(capability);
        Assert.True(capability.Enabled);
        Assert.Equal(DesignArtifactAdapterKinds.InProcess, capability.AdapterKind);
        Assert.Contains(DesignArtifactOperations.Edit, capability.Operations);
    }

    [Fact]
    public async Task RemoteProviderUsesCdsRuntimeFactAndKeepsPlannedRuntimeDisabled()
    {
        using var cache = NewCache();
        var catalog = new DesignArtifactProviderCatalog(
            [new BuiltInDesignArtifactProviderDefinitionSource()],
            [new StubExecutor("map-gateway"), new StubExecutor(DesignArtifactRuntimes.OpenDesign)],
            [new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                new DesignArtifactProviderProbeResult(
                    Configured: false,
                    Healthy: false,
                    Enabled: false,
                    Reason: "OpenDesign daemon 与会话级容器分配器尚未部署"))],
            cache);

        var capability = await catalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.False(capability.Configured);
        Assert.False(capability.Healthy);
        Assert.False(capability.Enabled);
        Assert.Equal(DesignArtifactExecutionOwners.CdsRemoteAgent, capability.ExecutionOwner);
        Assert.Equal(DesignArtifactIsolationModes.SessionContainer, capability.IsolationMode);
        Assert.Contains("会话级容器", capability.Reason);
    }

    [Fact]
    public async Task RemoteProviderBecomesEnabledOnlyWhenCdsReportsSelectableContract()
    {
        using var cache = NewCache();
        var catalog = new DesignArtifactProviderCatalog(
            [new BuiltInDesignArtifactProviderDefinitionSource()],
            [new StubExecutor("map-gateway"), new StubExecutor(DesignArtifactRuntimes.OpenDesign)],
            [new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                new DesignArtifactProviderProbeResult(
                    Configured: true,
                    Healthy: true,
                    Enabled: true,
                    Reason: null))],
            cache);

        var capability = await catalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.True(capability.Configured);
        Assert.True(capability.Healthy);
        Assert.True(capability.Enabled);
        Assert.Null(capability.Reason);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RemoteProviderUsesRecentPositiveFactAcrossCatalogScopesWhenProbeFails(bool timesOut)
    {
        using var cache = NewCache();
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                EnabledProbeResult()));
        var first = await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        Exception failure = timesOut
            ? new OperationCanceledException("probe timed out")
            : new InvalidOperationException("probe transport failed");
        var nextCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                _ => Task.FromException<DesignArtifactProviderProbeResult>(failure)));

        var fallback = await nextCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(first);
        Assert.True(first.Enabled);
        Assert.NotNull(fallback);
        Assert.True(fallback.Enabled);
        Assert.True(fallback.Configured);
        Assert.True(fallback.Healthy);
    }

    [Fact]
    public async Task RemoteProviderValidDisabledFactInvalidatesRecentPositiveSnapshot()
    {
        using var cache = NewCache();
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(DesignArtifactRuntimes.OpenDesign, EnabledProbeResult()));
        await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        var disabledCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                new DesignArtifactProviderProbeResult(
                    Configured: true,
                    Healthy: false,
                    Enabled: false,
                    Reason: "CDS 正在维护")));

        var disabled = await disabledCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        var failingCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                _ => Task.FromException<DesignArtifactProviderProbeResult>(new InvalidOperationException("probe failed"))));
        var afterFailure = await failingCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(disabled);
        Assert.False(disabled.Enabled);
        Assert.Equal("CDS 正在维护", disabled.Reason);
        Assert.NotNull(afterFailure);
        Assert.False(afterFailure.Enabled);
        Assert.Contains("暂时无法读取", afterFailure.Reason);
    }

    [Fact]
    public async Task RemoteProviderDoesNotUseExpiredPositiveSnapshot()
    {
        using var cache = NewCache();
        var cacheDuration = TimeSpan.FromMilliseconds(20);
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(DesignArtifactRuntimes.OpenDesign, EnabledProbeResult()),
            cacheDuration);
        await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        await Task.Delay(80);
        var failingCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                _ => Task.FromException<DesignArtifactProviderProbeResult>(new InvalidOperationException("probe failed"))),
            cacheDuration);

        var capability = await failingCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.False(capability.Enabled);
        Assert.Contains("暂时无法读取", capability.Reason);
    }

    [Fact]
    public async Task RemoteProviderDoesNotSharePositiveSnapshotAcrossUsers()
    {
        using var cache = NewCache();
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(DesignArtifactRuntimes.OpenDesign, EnabledProbeResult()));
        await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        var failingCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                _ => Task.FromException<DesignArtifactProviderProbeResult>(new InvalidOperationException("probe failed"))));

        var capability = await failingCatalog.FindAsync("user-2", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.False(capability.Enabled);
        Assert.Contains("暂时无法读取", capability.Reason);
    }

    [Fact]
    public async Task RemoteProviderDoesNotMaskCallerCancellationWithPositiveSnapshot()
    {
        using var cache = NewCache();
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(DesignArtifactRuntimes.OpenDesign, EnabledProbeResult()));
        await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        var cancelledCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                ct => Task.FromCanceled<DesignArtifactProviderProbeResult>(ct)));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            cancelledCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign, cancellation.Token));
    }

    [Fact]
    public async Task ConnectionScopedProviderFactIsNeverReusedWithoutCurrentConnectionProof()
    {
        using var cache = NewCache();
        var firstCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                EnabledProbeResult() with { ConnectionId = "connection-a" }));
        var first = await firstCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        Assert.True(first!.Enabled);
        Assert.Equal("connection-a", first.ConnectionId);

        var failingCatalog = BuildOpenDesignCatalog(
            cache,
            new StubProbe(
                DesignArtifactRuntimes.OpenDesign,
                _ => Task.FromException<DesignArtifactProviderProbeResult>(new InvalidOperationException("probe failed"))));
        var afterFailure = await failingCatalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.False(afterFailure!.Enabled);
        Assert.Null(afterFailure.ConnectionId);
    }

    [Fact]
    public void InternalConnectionIdIsNotSerializedToCapabilityClients()
    {
        var capability = new DesignArtifactProviderCapability(
            DesignArtifactRuntimes.OpenDesign,
            "OpenDesign",
            DesignArtifactAdapterKinds.RemoteAgent,
            DesignArtifactExecutionOwners.CdsRemoteAgent,
            DesignArtifactIsolationModes.SessionContainer,
            [DesignArtifactTypes.WebPage],
            [DesignArtifactOperations.Generate],
            [DesignArtifactSourceSurfaces.WebHosting],
            Configured: true,
            Healthy: true,
            Enabled: true,
            Reason: null,
            ConnectionId: "internal-connection-id");

        var json = JsonSerializer.Serialize(capability);

        Assert.DoesNotContain("internal-connection-id", json, StringComparison.Ordinal);
        Assert.DoesNotContain("ConnectionId", json, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OpenDesignProbeFailsClosedForDuplicateConnectionsToSameTarget()
    {
        var first = BuildConnection(id: "connection-1");
        var duplicate = BuildConnection(id: "connection-2");
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([first, duplicate]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.False(result.Enabled);
        Assert.Null(result.ConnectionId);
        Assert.Contains("多个可用的 CDS 连接", result.Reason);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task OpenDesignProbeRequiresCdsSessionContainerResourceEnforcement()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.ListRuntimeProvidersAsync(
                "user-1",
                connection.Id,
                It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([BuildOpenDesignRuntime(resourcePolicyEnforcedPerSession: false)]);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.True(result.Configured);
        Assert.True(result.Healthy);
        Assert.False(result.Enabled);
        Assert.Contains("按会话强制", result.Reason);
    }

    [Fact]
    public async Task OpenDesignProbeEnablesOnlyMatchingCdsDesignArtifactContract()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.ListRuntimeProvidersAsync(
                "user-1",
                connection.Id,
                It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([BuildOpenDesignRuntime(resourcePolicyEnforcedPerSession: true)]);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.True(result.Configured);
        Assert.True(result.Healthy);
        Assert.True(result.Enabled);
        Assert.Null(result.Reason);
    }

    [Fact]
    public async Task OpenDesignProbeWaitsForCdsCapabilityVerification()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.SetupSequence(service => service.ListRuntimeProvidersAsync(
                "user-1",
                connection.Id,
                It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([BuildPendingOpenDesignRuntime()])
            .ReturnsAsync([BuildOpenDesignRuntime(resourcePolicyEnforcedPerSession: true)]);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.True(result.Enabled);
        sessions.Verify(service => service.ListRuntimeProvidersAsync(
            "user-1",
            connection.Id,
            It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Exactly(2));
    }

    private const string WorkspaceProbeError =
        "Docker capability probe failed; dedicated Agent workspace containers remain disabled";

    [Fact]
    public async Task OnlyRecheckingTheSameConnectionCanRecoverAFailedWorkspaceVerification()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var unavailable = BuildPendingOpenDesignRuntime() with { VerificationPending = false, Reason = WorkspaceProbeError };
        sessions.SetupSequence(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([unavailable])
            .ReturnsAsync([unavailable])
            .ReturnsAsync([BuildPendingOpenDesignRuntime()])
            .ReturnsAsync([BuildOpenDesignRuntime(true)]);
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        var result = await executor.ProbeAsync("user-1", CancellationToken.None);
        Assert.True(result.Enabled);
        Assert.Equal(connection.Id, result.ConnectionId);
        Assert.True(elapsed.Elapsed >= TimeSpan.FromSeconds(5));
        Assert.Equal(new[] { 1, 2, 3, 4 }, sessions.Invocations.Select(i => (int)i.Arguments[3]));
        sessions.Verify(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Exactly(4));
        sessions.VerifyNoOtherCalls();
        connections.Verify(s => s.ListAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData("unknown")]
    [InlineData("policy")]
    [InlineData("protocol")]
    [InlineData("disabled")]
    public async Task NeverRecheckRejectedWorkspacesOrExposeRawDiagnostics(string type)
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var problem = BuildPendingOpenDesignRuntime() with { VerificationPending = false, Reason = WorkspaceProbeError };
        var denied = type switch
        {
            "policy" => problem with { Configured = true, Healthy = true },
            "protocol" => problem with { RuntimeProtocol = "unsupported" },
            "disabled" => problem with { ProductEligible = false },
            _ => problem with { Reason = "Docker unavailable at internal-host.invalid" },
        };
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        sessions.SetupSequence(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([denied]).ReturnsAsync([BuildOpenDesignRuntime(true)]);
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var result = await executor.ProbeAsync("user-1", CancellationToken.None);
        Assert.False(result.Enabled);
        Assert.DoesNotContain("Docker", result.Reason);
        Assert.DoesNotContain("internal-host", result.Reason);
        sessions.Verify(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Once);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task CancelWhileWaitingForVerificationNeverStartsWorkOrChangesConnection()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([BuildPendingOpenDesignRuntime() with { VerificationPending = false, Reason = WorkspaceProbeError }]);
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        using var cancellation = new CancellationTokenSource();
        var probe = executor.ProbeAsync("user-1", cancellation.Token);
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => probe);
        sessions.Verify(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Once);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task OpenDesignProbeKeepsVerificationTimeAfterOneInterruptedRead()
    {
        // 真实更新期间第 4 次目录读取超时，工作区在第 25 秒恢复。只允许复查同一连接。
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var attempts = new List<int>();
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .Returns(async (string _, string _, CancellationToken token, int attempt) =>
            {
                attempts.Add(attempt);
                if (attempt == 4) await Task.Delay(Timeout.InfiniteTimeSpan, token);
                return new List<InfraAgentRuntimeProviderView> {
                    clock.Elapsed < TimeSpan.FromSeconds(25) ? BuildPendingOpenDesignRuntime() : BuildOpenDesignRuntime(true)
                };
            });
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict).Object, BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(35));

        var result = await executor.ProbeAsync("user-1", limit.Token);

        Assert.True(result.Enabled);
        Assert.Equal(connection.Id, result.ConnectionId);
        Assert.True(attempts.Count > 4);
        Assert.Equal(Enumerable.Range(1, attempts.Count), attempts);
        sessions.Verify(s => s.ListRuntimeProvidersAsync("user-1", connection.Id,
            It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Exactly(attempts.Count));
        sessions.VerifyNoOtherCalls();
        connections.Verify(s => s.ListAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OpenDesignInterruptedReadCannotOverrideCancellationOrRetryASecondTimeout(bool cancelCaller)
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        using var caller = new CancellationTokenSource();
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .Returns(async (string _, string _, CancellationToken token, int attempt) =>
            {
                if (attempt > 2) throw new InvalidOperationException("Unexpected third read");
                if (attempt == 2 && cancelCaller) caller.Cancel();
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
                return new List<InfraAgentRuntimeProviderView> { BuildOpenDesignRuntime(true) };
            });
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict).Object, BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => executor.ProbeAsync("user-1", caller.Token));

        Assert.Equal(new[] { 1, 2 }, sessions.Invocations.Select(i => (int)i.Arguments[3]));
        connections.Verify(s => s.ListAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task OpenDesignProbeRechecksTheSameTargetAfterASlowVerificationRead()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var reads = 0;
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .Returns(async (string _, string _, CancellationToken token, int _) =>
            {
                var attempt = ++reads;
                if (attempt == 1) return new List<InfraAgentRuntimeProviderView> { BuildPendingOpenDesignRuntime() };
                if (attempt == 2) await Task.Delay(Timeout.InfiniteTimeSpan, token);
                return new List<InfraAgentRuntimeProviderView> { BuildOpenDesignRuntime(true) };
            });
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        var result = await executor.ProbeAsync("user-1", limit.Token);

        Assert.True(result.Enabled);
        Assert.Equal(connection.Id, result.ConnectionId);
        Assert.Equal(3, reads);
        connections.Verify(s => s.ListAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task OpenDesignConnectionSelectionHasABudgetAndRequiresALiveAuthorization()
    {
        var revoked = BuildConnection() with
        {
            Status = "revoked", LastProbeOk = true, LongTokenExpiresAt = DateTime.UtcNow.AddHours(2)
        };
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>()))
            .Returns((CancellationToken token) =>
            {
                Assert.True(token.CanBeCanceled);
                return Task.FromResult(new List<InfraConnectionPublicView> { revoked });
            });
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);
        Assert.False(result.Enabled);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task OpenDesignProbeDoesNotRetryAnExplicitCallerCancellation()
    {
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        using var stop = new CancellationTokenSource();
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .Returns((string _, string _, CancellationToken token, int _) =>
            {
                stop.Cancel();
                return Task.FromCanceled<List<InfraAgentRuntimeProviderView>>(token);
            });
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => executor.ProbeAsync("user-1", stop.Token));
        sessions.Verify(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Once);
    }

    [Fact]
    public async Task OpenDesignProbeFailsClosedForMultipleTargetsUntilConnectionIsConfigured()
    {
        var first = BuildConnection();
        var second = BuildConnection(
            id: "connection-2",
            partnerId: "cds-2",
            baseUrl: "https://cds-2.test",
            projectId: "project-2");
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([first, second]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.False(result.Enabled);
        Assert.Null(result.ConnectionId);
        Assert.Contains("多个可用的 CDS", result.Reason);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task OpenDesignProbeUsesConfiguredConnectionAndReturnsItsFrozenIdentity()
    {
        var first = BuildConnection();
        var second = BuildConnection(
            id: "connection-2",
            partnerId: "cds-2",
            baseUrl: "https://cds-2.test",
            projectId: "project-2");
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([first, second]);
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.ListRuntimeProvidersAsync(
                "user-1",
                second.Id,
                It.IsAny<CancellationToken>(), It.IsAny<int>()))
            .ReturnsAsync([BuildOpenDesignRuntime(resourcePolicyEnforcedPerSession: true)]);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(),
            BuildConfiguration(second.Id),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        Assert.True(result.Enabled);
        Assert.Equal(second.Id, result.ConnectionId);
        sessions.Verify(service => service.ListRuntimeProvidersAsync(
            "user-1",
            second.Id,
            It.IsAny<CancellationToken>(), It.IsAny<int>()), Times.Once);
    }

    [Theory]
    [InlineData("busy", true, 1)]
    [InlineData("temporary", true, 2)]
    [InlineData("late", true, 1)]
    [InlineData("denied", false, 1)]
    [InlineData("unconfirmed", false, 1)]
    [InlineData("other", false, 1)]
    [InlineData("otherOwner", false, 1)]
    [InlineData("missing", false, 1)]
    public async Task DeliveryReleaseRequiresConfirmedStopOfTheOwnedSessionBeforeReturningSavedFiles(
        string scenario, bool successful, int expectedStops)
    {
        var connections = new Mock<IInfraConnectionService>(MockBehavior.Strict);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var workspace = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        var session = BuildSession();
        var run = new DesignArtifactRun
        {
            Id = session.TraceId, UserId = session.UserId, ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate, Runtime = DesignArtifactRuntimes.OpenDesign,
            RuntimeConnectionId = session.ConnectionId, DeliverySessionContainers = true,
            DeliveryRuntimeSessionId = session.Id, WorkspaceResultAssetKey = "private/results/run-1.json",
            Instruction = "读取已提交的教程",
        };
        workspace.Setup(w => w.ReadResultAsync(run.Id, CancellationToken.None))
            .ReturnsAsync(new ParsedDesignWorkspaceResult("confirmed", []));
        var stopped = session with { Status = InfraAgentSessionStatuses.Stopped };
        var stopping = session with { Status = InfraAgentSessionStatuses.Stopping };
        var count = 0;
        sessions.Setup(s => s.StopAsync(run.UserId, session.Id, CancellationToken.None))
            .Returns(() =>
            {
                count++;
                if (scenario == "denied" || ((scenario == "temporary" || scenario == "late") && count == 1))
                    throw new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed,
                        "cds stop", 502, scenario == "denied" ? 403 : 503);
                return Task.FromResult<InfraAgentSessionView?>(scenario switch
                {
                    "missing" => null,
                    "busy" or "unconfirmed" => stopping,
                    "other" => stopped with { Id = "different" },
                    "otherOwner" => stopped with { UserId = "different" },
                    _ => stopped,
                });
            });
        sessions.Setup(s => s.GetAsync(run.UserId, session.Id, CancellationToken.None))
            .ReturnsAsync(scenario switch
            {
                "busy" or "late" => stopped,
                "temporary" => session with { Status = InfraAgentSessionStatuses.Failed },
                _ => stopping,
            });
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            workspace.Object, BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var chunks = new List<DesignArtifactExecutorChunk>();
        async Task Recover()
        {
            await foreach (var chunk in executor.ExecuteAsync(run, null, CancellationToken.None)) chunks.Add(chunk);
        }
        if (successful)
        {
            await Recover();
            Assert.Equal("confirmed", Assert.Single(chunks).Content);
        }
        else
        {
            var error = await Assert.ThrowsAsync<InvalidOperationException>(Recover);
            Assert.Contains("尚未确认工作区停止", error.Message);
            Assert.Empty(chunks);
        }
        Assert.Equal(expectedStops, count);
        workspace.Verify(w => w.ReadResultAsync(run.Id, CancellationToken.None), Times.Once);
        connections.VerifyNoOtherCalls();
    }
    [Fact]
    public async Task OpenDesignExecutorReusesCommittedWorkspaceResultWithoutStartingAnotherSession()
    {
        var connections = new Mock<IInfraConnectionService>(MockBehavior.Strict);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var workspaceBroker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        var verifiedResultFiles = new[]
        {
            new DesignWorkspaceFile(
                "index.html",
                Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("<!doctype html>recovered")),
                "verified-sha",
                25,
                "text/html; charset=utf-8"),
        };
        workspaceBroker.Setup(service => service.ReadResultAsync("run-result-ready", CancellationToken.None))
            .ReturnsAsync(new ParsedDesignWorkspaceResult("<!doctype html>recovered", verifiedResultFiles));
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            workspaceBroker.Object,
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var run = new DesignArtifactRun
        {
            Id = "run-result-ready",
            UserId = "user-1",
            ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate,
            Runtime = DesignArtifactRuntimes.OpenDesign,
            RuntimeConnectionId = "connection-no-longer-required",
            WorkspaceResultAssetKey = "private/results/run-result-ready.json",
            Instruction = "生成页面",
        };
        var chunks = new List<DesignArtifactExecutorChunk>();

        await foreach (var chunk in executor.ExecuteAsync(run, currentHtml: null, CancellationToken.None))
            chunks.Add(chunk);

        var recovered = Assert.Single(chunks);
        Assert.Equal("delta", recovered.Type);
        Assert.Equal("<!doctype html>recovered", recovered.Content);
        Assert.Same(verifiedResultFiles, recovered.VerifiedFiles);
        workspaceBroker.Verify(service => service.ReadResultAsync("run-result-ready", CancellationToken.None), Times.Once);
        workspaceBroker.VerifyNoOtherCalls();
        connections.VerifyNoOtherCalls();
        sessions.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(0, 1, false)]
    [InlineData(0, 1, true)]
    [InlineData(403, 1, false)]
    [InlineData(422, 1, false)]
    [InlineData(503, 2, false)]
    [InlineData(200, 1, false)]
    [InlineData(200, 1, false, true)]
    [InlineData(403, 1, false, true)]
    [InlineData(503, 2, false, true)]
    [Trait("Category", "Integration")]
    public async Task DeliveryExecutorCapturesTheReadyCdsSessionBeforeSendingTheModelRequest(
        int stopError, int expectedStops, bool missingAck, bool workspaceLost = false)
    {
        await using var mongo = await RunMongoFixture.CreateAsync("delivery_runtime_image");
        var connection = BuildConnection();
        var session = BuildSession() with { Id = "map-new", CdsSessionId = "cds-new", Status = InfraAgentSessionStatuses.Idle };
        const string user = "user-1";
        var oldExecution = new InformationDeliveryRuntimeExecution("cds-old", "sha256:" + new string('a', 64), "project::old");
        var newExecution = new InformationDeliveryRuntimeExecution(session.CdsSessionId!, "sha256:" + new string('b', 64), DeploymentScope.Current);
        var run = new DesignArtifactRun
        {
            Id = "delivery-run", UserId = user, Runtime = DesignArtifactRuntimes.OpenDesign,
            Operation = DesignArtifactOperations.Generate, ArtifactType = DesignArtifactTypes.WebPage,
            RuntimeConnectionId = connection.Id, Status = RunStatuses.Running,
            DeploymentSlug = DeploymentScope.Current, DeliverySessionContainers = true,
            LeaseOwnerId = "active-lease", LeaseExpiresAt = DateTime.UtcNow.AddMinutes(2),
            DeliveryRuntimeExecutions = [oldExecution],
        };
        await mongo.Db.DesignArtifactRuns.InsertOneAsync(run);
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var broker = new Mock<IDesignArtifactWorkspaceBroker>();
        broker.Setup(service => service.PrepareAsync(run, null, CancellationToken.None)).ReturnsAsync(
            new PreparedDesignArtifactWorkspace("https://map.test/input", "input-sha", "https://map.test/result", "transfer",
                "grant", "https://map.test/llm/v1", "model-token", "model", "base", 4096, 8192, ["index.html"]));
        broker.Setup(service => service.ReadResultAsync(run.Id, CancellationToken.None))
            .ReturnsAsync(new ParsedDesignWorkspaceResult("<!doctype html>", []));
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.CreateAsync(user, It.IsAny<CreateInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(session with { TraceId = run.Id, Status = InfraAgentSessionStatuses.Creating });
        sessions.Setup(service => service.StartAsync(user, session.Id, It.IsAny<StartInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(session);
        var modelSent = false;
        string Payload(string digest) => JsonSerializer.Serialize(new { reason = "container_starting", image = "registry.test/opendesign@" + digest });
        sessions.Setup(service => service.ListEventsAsync(user, session.Id, 0, It.IsAny<int>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(() =>
            {
                Assert.False(modelSent);
                return
                [
                    new("old-launch", session.Id, 1, run.Id, InfraAgentEventTypes.Status, Payload(oldExecution.ImageDigest), DateTime.UtcNow, oldExecution.CdsSessionId),
                    new("new-launch", session.Id, 2, run.Id, InfraAgentEventTypes.Status, Payload(newExecution.ImageDigest), DateTime.UtcNow, newExecution.CdsSessionId),
                ];
            });
        sessions.Setup(service => service.SendMessageAsync(user, session.Id, It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()))
            .Returns(async () =>
            {
                var stored = await mongo.Db.DesignArtifactRuns.Find(item => item.Id == run.Id).SingleAsync();
                Assert.Equal(new[] { oldExecution, newExecution }, stored.DeliveryRuntimeExecutions);
                modelSent = true;
                if (missingAck)
                    throw new InfraAgentDispatchPendingException(session.Id, session.CdsSessionId!, "original-message");
                return session;
            });
        sessions.Setup(service => service.ListPersistedEventsAsync(user, session.Id, 0, It.IsAny<int>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(() =>
            {
                sessions.Verify(service => service.StopAsync(user, session.Id, It.IsAny<CancellationToken>()), Times.Never);
                if (workspaceLost)
                    return [new InfraAgentEventView("lost", session.Id, 3, run.Id, InfraAgentEventTypes.Error,
                        """{"clientMessageId":"original-message","code":"cds_session_lost"}""", DateTime.UtcNow, session.CdsSessionId, 3)];
                return [new InfraAgentEventView("done", session.Id, 3, run.Id, InfraAgentEventTypes.Done,
                    """{"clientMessageId":"original-message"}""", DateTime.UtcNow, session.CdsSessionId, 3)];
            });
        sessions.Setup(service => service.GetAsync(user, session.Id, CancellationToken.None))
            .ReturnsAsync(session with { Status = InfraAgentSessionStatuses.Failed });
        var stop = sessions.Setup(service => service.StopAsync(user, session.Id, CancellationToken.None));
        if (stopError == 0)
            stop.ReturnsAsync(session with { Status = InfraAgentSessionStatuses.Stopped });
        else if (stopError == 200)
            stop.ThrowsAsync(new InfraAgentSessionException(InfraAgentSessionErrorCodes.WorkspaceCleanupUnconfirmed,
                "unconfirmed cleanup", 502));
        else
            stop.ThrowsAsync(new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed,
                "cds stop", 502, stopError));
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object, broker.Object,
            BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance, mongo.Db);

        var chunks = new List<DesignArtifactExecutorChunk>();
        async Task Execute()
        {
            await foreach (var chunk in executor.ExecuteAsync(run, null, CancellationToken.None)) chunks.Add(chunk);
        }
        if (stopError == 0)
        {
            await Execute();
            Assert.Equal("delta", Assert.Single(chunks, chunk => chunk.Type != "phase").Type);
            Assert.Equal(missingAck, chunks.Any(chunk => chunk.Type == "phase" && chunk.Content.Contains("确认")
                && chunk.Progress.HasValue && chunk.PhaseCode == DesignArtifactPhaseCodes.StartingDesign));
        }
        else
        {
            var error = await Assert.ThrowsAsync<InvalidOperationException>(Execute);
            Assert.Contains(workspaceLost ? "尚未确认原工作区停止" : "尚未确认工作区停止", error.Message);
            Assert.Empty(chunks);
        }
        Assert.True(modelSent);
        sessions.Verify(service => service.StopAsync(user, session.Id, CancellationToken.None), Times.Exactly(expectedStops));
        sessions.Verify(service => service.SendMessageAsync(user, session.Id, It.IsAny<SendInfraAgentMessageRequest>(),
            It.IsAny<CancellationToken>()), Times.Once);
        sessions.Verify(service => service.ListEventsAsync(user, session.Id, 0, It.IsAny<int>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(0, false)]
    [InlineData(2, false)]
    [InlineData(0, true)]
    public async Task OpenDesignExecutorSendsVersionedTaskPackageAndStreamsCdsEvents(int pendingStarts, bool missingAck)
    {
        var connection = BuildConnection();
        var remoteSession = BuildSession();
        var connections = new Mock<IInfraConnectionService>();
        var newerDifferentTarget = BuildConnection(
            id: "connection-2",
            partnerId: "cds-2",
            baseUrl: "https://cds-2.test",
            projectId: "project-2",
            updatedAt: DateTime.UtcNow.AddMinutes(1));
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection, newerDifferentTarget]);
        CreateInfraAgentSessionRequest? createRequest = null;
        StartInfraAgentSessionRequest? startRequest = null;
        string? sentEnvelope = null;
        var workspaceBroker = new Mock<IDesignArtifactWorkspaceBroker>();
        workspaceBroker.Setup(service => service.PrepareAsync(
                It.IsAny<DesignArtifactRun>(),
                It.IsAny<string?>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PreparedDesignArtifactWorkspace(
                "https://map.test/input",
                "input-sha",
                "https://map.test/result",
                "transfer-token",
                "grant-id",
                "https://map.test/llm/v1",
                "model-token",
                "map-managed",
                "base-revision",
                1_048_576,
                6_291_456,
                ["index.html", "manifest.json", "assets/**"]));
        var verifiedResultFiles = new[]
        {
            new DesignWorkspaceFile("index.html", "", "verified-sha", 15, "text/html; charset=utf-8"),
            new DesignWorkspaceFile("manifest.json", "", "manifest-sha", 10, "application/json; charset=utf-8"),
        };
        workspaceBroker.Setup(service => service.ReadResultAsync("run-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ParsedDesignWorkspaceResult("<!doctype html>", verifiedResultFiles));
        var sessions = new Mock<IInfraAgentSessionService>();
        var startCalls = 0;
        sessions.Setup(service => service.CreateAsync(
                "user-1",
                It.IsAny<CreateInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .Callback<string, CreateInfraAgentSessionRequest, CancellationToken>((_, request, _) => createRequest = request)
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.StartAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<StartInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .Returns<string, string, StartInfraAgentSessionRequest, CancellationToken>((_, _, request, _) =>
            {
                startRequest = request;
                startCalls++;
                if (startCalls <= pendingStarts)
                {
                    sessions.Verify(service => service.StopAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
                    sessions.Verify(service => service.SendMessageAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()), Times.Never);
                    throw new InfraAgentSessionException(InfraAgentSessionErrorCodes.SessionCreationPending, "创建中", 503);
                }
                return Task.FromResult<InfraAgentSessionView?>(remoteSession);
            });
        sessions.Setup(service => service.SendMessageAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<SendInfraAgentMessageRequest>(),
                It.IsAny<CancellationToken>()))
            .Callback<string, string, SendInfraAgentMessageRequest, CancellationToken>((_, _, request, _) => sentEnvelope = request.Content)
            .ReturnsAsync(() => missingAck
                ? throw new InfraAgentDispatchPendingException(remoteSession.Id, remoteSession.CdsSessionId!, "message-1")
                : remoteSession);
        sessions.Setup(service => service.ListPersistedEventsAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<long>(),
                It.IsAny<int>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new InfraAgentEventView("event-1", remoteSession.Id, 1, "trace-1", InfraAgentEventTypes.Thinking, "{\"text\":\"正在布局\"}", DateTime.UtcNow),
                new InfraAgentEventView("event-2", remoteSession.Id, 2, "trace-1", InfraAgentEventTypes.TextDelta, "{\"text\":\"正在生成页面文件\"}", DateTime.UtcNow),
                new InfraAgentEventView("event-3", remoteSession.Id, 3, "trace-1", InfraAgentEventTypes.Done, "{\"artifactRef\":\"map://design-artifact/run-1/result\",\"clientMessageId\":\"message-1\"}", DateTime.UtcNow, remoteSession.CdsSessionId),
            ]);
        sessions.Setup(service => service.ScheduleStopAsync(
                "user-1",
                remoteSession.Id,
                remoteSession.CdsSessionId!,
                "message-1",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        if (missingAck)
        {
            // A stale completion sharing only one identifier must not release the workspace.
            sessions.Setup(service => service.ListPersistedEventsAsync(
                    "user-1", remoteSession.Id, 0, It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync([
                    new InfraAgentEventView("old-session", remoteSession.Id, 1, "trace-1", InfraAgentEventTypes.Done,
                        """{"clientMessageId":"message-1"}""", DateTime.UtcNow, "previous-generation"),
                    new InfraAgentEventView("old-message", remoteSession.Id, 2, "trace-1", InfraAgentEventTypes.Done,
                        """{"clientMessageId":"message-0"}""", DateTime.UtcNow, remoteSession.CdsSessionId),
                    new InfraAgentEventView("no-message", remoteSession.Id, 3, "trace-1", InfraAgentEventTypes.Done,
                        "{}", DateTime.UtcNow, remoteSession.CdsSessionId, 3),
                    new InfraAgentEventView("local-loss", remoteSession.Id, 4, "trace-1", InfraAgentEventTypes.Error,
                        """{"code":"cds_session_lost","clientMessageId":"message-1"}""", DateTime.UtcNow, remoteSession.CdsSessionId),
                ]);
            sessions.Setup(service => service.ListPersistedEventsAsync(
                    "user-1", remoteSession.Id, 4, It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync(() =>
                {
                    sessions.Verify(service => service.StopAsync(It.IsAny<string>(), It.IsAny<string>(),
                        It.IsAny<CancellationToken>()), Times.Never);
                    workspaceBroker.Verify(service => service.ReadResultAsync(It.IsAny<string>(),
                        It.IsAny<CancellationToken>()), Times.Never);
                    return [new InfraAgentEventView("ack", remoteSession.Id, 5, "trace-1", InfraAgentEventTypes.Done,
                        """{"clientMessageId":"message-1"}""", DateTime.UtcNow, remoteSession.CdsSessionId, 4)];
                });
        }
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            workspaceBroker.Object,
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var run = new DesignArtifactRun
        {
            Id = "run-1",
            UserId = "user-1",
            ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate,
            SourceSurface = DesignArtifactSourceSurfaces.KnowledgeBase,
            Runtime = DesignArtifactRuntimes.OpenDesign,
            RuntimeConnectionId = connection.Id,
            Instruction = "做一个产品介绍页",
            Title = "产品介绍页",
            KnowledgeReferences =
            [
                new DesignKnowledgeSnapshot
                {
                    EntryId = "entry-1",
                    Title = "产品资料",
                    Content = "核心价值是降低配置成本",
                    ContentHash = "hash-1",
                },
            ],
        };
        var chunks = new List<DesignArtifactExecutorChunk>();

        await foreach (var chunk in executor.ExecuteAsync(run, currentHtml: null, CancellationToken.None))
            chunks.Add(chunk);

        Assert.NotNull(createRequest);
        Assert.Equal(pendingStarts + 1, startCalls);
        if (missingAck)
        {
            // HostedSiteEditRunWorker projects only phases that include progress.
            var waiting = Assert.Single(chunks, chunk => chunk.Type == "phase" && chunk.Content.Contains("确认"));
            Assert.Equal(DesignArtifactPhaseCodes.StartingDesign, waiting.PhaseCode);
            Assert.NotNull(waiting.Progress);
            Assert.Contains("请勿重复提交", waiting.Content);
        }
        sessions.Verify(service => service.CreateAsync("user-1", It.IsAny<CreateInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()), Times.Once);
        sessions.Verify(service => service.SendMessageAsync("user-1", remoteSession.Id, It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()), Times.Once);
        Assert.Equal(connection.Id, createRequest.ConnectionId);
        Assert.Equal(InfraAgentRuntimes.OpenDesign, createRequest.Runtime);
        Assert.Equal(InfraAgentWorkloadKinds.DesignArtifact, createRequest.WorkloadKind);
        Assert.Equal(InfraAgentIsolationModes.SessionContainer, createRequest.IsolationMode);
        Assert.Equal(InfraAgentToolPolicies.DenyAll, createRequest.ToolPolicy);
        Assert.NotNull(startRequest?.ManagedLaunch);
        Assert.Equal("https://map.test/llm/v1", startRequest.ManagedLaunch.ModelBaseUrl);
        Assert.Equal("https://map.test/input", startRequest.ManagedLaunch.WorkspaceTransfer.InputPackageUrl);
        Assert.Equal("transfer-token", startRequest.ManagedLaunch.WorkspaceTransfer.TransferToken);
        Assert.NotNull(sentEnvelope);
        using var envelope = JsonDocument.Parse(sentEnvelope);
        Assert.Equal("map-design-artifact-command-v2", envelope.RootElement.GetProperty("schemaVersion").GetString());
        Assert.Equal("cds-design-artifact-events-v1", envelope.RootElement.GetProperty("runtimeProtocol").GetString());
        Assert.Equal(
            ["schemaVersion", "runtimeProtocol", "runId", "workspaceTask", "command"],
            envelope.RootElement.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal("run-1", envelope.RootElement.GetProperty("runId").GetString());
        Assert.Equal("/workspace/brief/task.json", envelope.RootElement.GetProperty("workspaceTask").GetString());
        Assert.Contains("/workspace/index.html exists", envelope.RootElement.GetProperty("command").GetString());
        Assert.False(envelope.RootElement.TryGetProperty("knowledgeReferences", out _));
        Assert.False(envelope.RootElement.TryGetProperty("workspace", out _));
        Assert.False(envelope.RootElement.TryGetProperty("responseContract", out _));
        Assert.False(envelope.RootElement.TryGetProperty("systemInstruction", out _));
        Assert.False(envelope.RootElement.TryGetProperty("task", out _));
        Assert.DoesNotContain("做一个产品介绍页", sentEnvelope);
        Assert.DoesNotContain("产品介绍页", sentEnvelope);
        Assert.DoesNotContain("entry-1", sentEnvelope);
        Assert.DoesNotContain("hash-1", sentEnvelope);
        Assert.DoesNotContain("核心价值是降低配置成本", sentEnvelope);
        var result = Assert.Single(chunks, chunk => chunk.Type != "phase");
        Assert.Equal("delta", result.Type);
        Assert.Equal("<!doctype html>", result.Content);
        Assert.Same(verifiedResultFiles, result.VerifiedFiles);
        Assert.DoesNotContain(chunks, chunk => chunk.Type == "thinking");
        Assert.DoesNotContain(chunks, chunk => chunk.Content is "正在布局" or "正在生成页面文件");
        sessions.Verify(service => service.ScheduleStopAsync(
            "user-1",
            remoteSession.Id,
            remoteSession.CdsSessionId!,
            "message-1",
            CancellationToken.None), Times.Once);
        sessions.Verify(service => service.StopAsync(
            It.IsAny<string>(),
            It.IsAny<string>(),
            It.IsAny<CancellationToken>()), Times.Never);
    }

    [Theory]
    [InlineData("absent")]
    [InlineData("same")]
    [InlineData("next-page")]
    [InlineData("stale")]
    [InlineData("other-message")]
    public async Task OpenDesignExecutorStopsWhenCdsSessionFailsBeforeErrorEventIsPersisted(string terminal)
    {
        var connection = BuildConnection();
        var remoteSession = BuildSession();
        var failedSession = remoteSession with
        {
            Status = InfraAgentSessionStatuses.Failed,
            LastError = "remote diagnostic details",
        };
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection]);
        var workspaceBroker = new Mock<IDesignArtifactWorkspaceBroker>();
        workspaceBroker.Setup(service => service.PrepareAsync(
                It.IsAny<DesignArtifactRun>(),
                It.IsAny<string?>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PreparedDesignArtifactWorkspace(
                "https://map.test/input",
                "input-sha",
                "https://map.test/result",
                "transfer-token",
                "grant-id",
                "https://map.test/llm/v1",
                "model-token",
                "map-managed",
                "base-revision",
                1_048_576,
                6_291_456,
                ["index.html", "manifest.json", "assets/**"]));
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.CreateAsync(
                "user-1",
                It.IsAny<CreateInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.StartAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<StartInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.SendMessageAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<SendInfraAgentMessageRequest>(),
                It.IsAny<CancellationToken>()))
            .Returns(() => terminal == "other-message"
                ? Task.FromException<InfraAgentSessionView?>(new InfraAgentDispatchPendingException(
                    remoteSession.Id, remoteSession.CdsSessionId!, "expected-message"))
                : Task.FromResult<InfraAgentSessionView?>(remoteSession));
        var polls = 0;
        sessions.Setup(service => service.ListPersistedEventsAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<long>(),
                It.IsAny<int>(),
                It.IsAny<CancellationToken>()))
            .Returns((string user, string id, long after, int take, CancellationToken _) =>
            {
                if (++polls == 1)
                {
                    Assert.Equal(0, after);
                    return Task.FromResult(Enumerable.Range(1, terminal == "next-page" ? take : 0)
                        .Select(i => new InfraAgentEventView($"prior-{i}", id, i, "run-1", InfraAgentEventTypes.Log,
                            "{}", DateTime.UtcNow, remoteSession.CdsSessionId, i)).ToList());
                }
                Assert.Equal(2, polls);
                Assert.Equal(terminal == "next-page" ? take : 0, after);
                return Task.FromResult<List<InfraAgentEventView>>(terminal == "absent" ? [] :
                    [new InfraAgentEventView("later", id, after + 1, "run-1", InfraAgentEventTypes.Error,
                        """{"code":"workspace_commit_failed","message":"delivery_receipt_mismatch","clientMessageId":"other"}""",
                        DateTime.UtcNow, terminal == "stale" ? "previous-session" : remoteSession.CdsSessionId, after + 1)]);
            });
        sessions.Setup(service => service.GetAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(failedSession);
        sessions.Setup(service => service.StopAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(failedSession);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            workspaceBroker.Object,
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var run = new DesignArtifactRun
        {
            Id = "run-1",
            UserId = "user-1",
            ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate,
            Runtime = DesignArtifactRuntimes.OpenDesign,
            RuntimeConnectionId = connection.Id,
            Instruction = "生成页面",
            Title = "页面",
        };

        var error = await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            await foreach (var _ in executor.ExecuteAsync(run, currentHtml: null, CancellationToken.None))
            {
            }
        });

        if (terminal is "same" or "next-page")
        {
            var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException).ToRuntimeFailure();
            Assert.Equal("delivery_receipt_mismatch", Assert.Single(diagnostic!.IssueCodes));
            Assert.Contains("补答", error.Message);
        }
        else
        {
            // 没有可信的错误事件时保留原诊断，用户看处理建议，不指向已销毁的会话。
            Assert.DoesNotContain("remote diagnostic details", error.Message);
            Assert.Contains("remote diagnostic details", error.InnerException?.Message);
            Assert.Contains(OpenDesignFailureMessage.UnmappedReason, error.Message);
            Assert.DoesNotContain("会话日志", error.Message);
            Assert.Contains("下一步：", error.Message);
        }
        sessions.Verify(service => service.SendMessageAsync("user-1", remoteSession.Id,
            It.IsAny<SendInfraAgentMessageRequest>(), It.IsAny<CancellationToken>()), Times.Once);
        sessions.Verify(service => service.GetAsync(
            "user-1",
            remoteSession.Id,
            It.IsAny<CancellationToken>()), Times.Once);
        sessions.Verify(service => service.StopAsync(
            "user-1",
            remoteSession.Id,
            CancellationToken.None), Times.Once);
    }

    /// <summary>
    /// 这条用例本来在保的是「finally 的重试确实生效」：登记第一次瞬时失败、第二次成功，
    /// 两次登记、不落到直接停止。那三条断言原样保留。
    ///
    /// 改掉的是它顺带断言的「不交付产物」——那不是被保护的性质，是抛出顺序的附带后果，
    /// 而且在这个场景里**清理明明重试成功了**，产物却还是被丢掉：模型已经跑完、钱已经花了，
    /// 用户拿到的是一次失败的 run（Codex P1，2026-09-16）。记账是我们这侧的账，
    /// 它不该有权处决一件已经完成的产物。
    /// </summary>
    [Fact]
    public async Task OpenDesignExecutorStillDeliversArtifactWhenCleanupLedgerWriteFailsOnce()
    {
        var connection = BuildConnection();
        var remoteSession = BuildSession();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(service => service.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync([connection]);
        var workspaceBroker = new Mock<IDesignArtifactWorkspaceBroker>();
        workspaceBroker.Setup(service => service.PrepareAsync(
                It.IsAny<DesignArtifactRun>(),
                It.IsAny<string?>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PreparedDesignArtifactWorkspace(
                "https://map.test/input",
                "input-sha",
                "https://map.test/result",
                "transfer-token",
                "grant-id",
                "https://map.test/llm/v1",
                "model-token",
                "map-managed",
                "base-revision",
                1_048_576,
                6_291_456,
                ["index.html", "manifest.json", "assets/**"]));
        workspaceBroker.Setup(service => service.ReadResultAsync("run-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ParsedDesignWorkspaceResult("<!doctype html>", []));
        var sessions = new Mock<IInfraAgentSessionService>();
        sessions.Setup(service => service.CreateAsync(
                "user-1",
                It.IsAny<CreateInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.StartAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<StartInfraAgentSessionRequest>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.SendMessageAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<SendInfraAgentMessageRequest>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(remoteSession);
        sessions.Setup(service => service.ListPersistedEventsAsync(
                "user-1",
                remoteSession.Id,
                It.IsAny<long>(),
                It.IsAny<int>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new InfraAgentEventView(
                    "event-done",
                    remoteSession.Id,
                    1,
                    "trace-1",
                    InfraAgentEventTypes.Done,
                    "{\"artifactRef\":\"map://design-artifact/run-1/result\",\"clientMessageId\":\"message-1\"}",
                    DateTime.UtcNow,
                    remoteSession.CdsSessionId),
            ]);
        sessions.SetupSequence(service => service.ScheduleStopAsync(
                "user-1",
                remoteSession.Id,
                remoteSession.CdsSessionId!,
                "message-1",
                CancellationToken.None))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.CdsRequestFailed,
                "transient cleanup failure",
                StatusCodes.Status502BadGateway))
            .ReturnsAsync(remoteSession);
        var executor = new OpenDesignRemoteArtifactExecutor(
            connections.Object,
            sessions.Object,
            workspaceBroker.Object,
            BuildConfiguration(),
            NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var run = new DesignArtifactRun
        {
            Id = "run-1",
            UserId = "user-1",
            ArtifactType = DesignArtifactTypes.WebPage,
            Operation = DesignArtifactOperations.Generate,
            Runtime = DesignArtifactRuntimes.OpenDesign,
            RuntimeConnectionId = connection.Id,
            Instruction = "生成页面",
            Title = "页面",
        };
        var chunks = new List<DesignArtifactExecutorChunk>();
        await foreach (var chunk in executor.ExecuteAsync(run, currentHtml: null, CancellationToken.None))
        {
            chunks.Add(chunk);
        }

        // 产物必须交付：第一次登记瞬时失败不该把它带走
        Assert.Contains(chunks, chunk => chunk.Type == "delta");
        // 下面三条是这条用例原本就在保的：登记重试生效，两次登记，不落到直接停止
        sessions.Verify(service => service.ScheduleStopAsync(
            "user-1",
            remoteSession.Id,
            remoteSession.CdsSessionId!,
            "message-1",
            CancellationToken.None), Times.Exactly(2));
        sessions.Verify(service => service.StopAsync(
            It.IsAny<string>(),
            It.IsAny<string>(),
            It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task StartupObservationWaitsForCreatingViewButDoesNotRetryDefiniteFailure()
    {
        var session = BuildSession();
        var count = 0;
        var ready = await OpenDesignRemoteArtifactExecutor.WaitForSessionReadyAsync(_ =>
            Task.FromResult<InfraAgentSessionView?>(++count == 1
                ? session with { Status = InfraAgentSessionStatuses.Creating, CdsSessionId = null }
                : session), DateTime.UtcNow.AddSeconds(2), CancellationToken.None, TimeSpan.Zero);
        Assert.Equal(2, count);
        Assert.Same(session, ready);
        count = 0;
        var error = await Assert.ThrowsAsync<InfraAgentSessionException>(() =>
            OpenDesignRemoteArtifactExecutor.WaitForSessionReadyAsync(_ =>
            {
                count++;
                throw new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed, "确定失败", 503);
            }, DateTime.UtcNow.AddSeconds(2), CancellationToken.None, TimeSpan.Zero));
        Assert.Equal(1, count);
        Assert.Equal(InfraAgentSessionErrorCodes.CdsRequestFailed, error.ErrorCode);
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Stopped)]
    [InlineData(InfraAgentSessionStatuses.Stopping)]
    public async Task StartupObservationHonorsStoppedState(string status)
    {
        await Assert.ThrowsAsync<DesignArtifactExecutionCancelledException>(() =>
            OpenDesignRemoteArtifactExecutor.WaitForSessionReadyAsync(_ => Task.FromResult<InfraAgentSessionView?>(
                BuildSession() with { Status = status }), DateTime.UtcNow.AddSeconds(2), CancellationToken.None));
    }

    [Fact]
    public async Task StartupObservationKeepsExistingDeadlineAndCallerCancellation()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.WaitForSessionReadyAsync(async token =>
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
                return BuildSession();
            }, DateTime.UtcNow.AddMilliseconds(100), CancellationToken.None));
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        var calls = 0;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            OpenDesignRemoteArtifactExecutor.WaitForSessionReadyAsync(_ =>
            {
                calls++;
                return Task.FromResult<InfraAgentSessionView?>(BuildSession());
            }, DateTime.UtcNow.AddSeconds(2), cancellation.Token));
        Assert.Equal(0, calls);
    }

    [Fact]
    public async Task StartupRetriesWithFreshSessionWhenNodeWasVerifying()
    {
        // 2026-09-23 预览环境实测：上一个设计会话结束后 CDS 节点做能力自检，新会话被拒，
        // 用户只看到「设计任务执行失败」。自检结束后换新会话就能起来。
        var first = BuildSession() with { Id = "session-a" };
        var second = BuildSession() with { Id = "session-b" };
        var started = new List<string>();
        var discarded = new List<string>();
        var replaced = new List<string>();
        var providerReads = 0;
        var ready = await OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
            first,
            (candidate, _) =>
            {
                started.Add(candidate.Id);
                if (candidate.Id == "session-a")
                    throw new InfraAgentSessionException(
                        InfraAgentSessionErrorCodes.CdsRequestFailed,
                        "OpenDesign capability verification is running on this CDS node",
                        502);
                return Task.FromResult(candidate);
            },
            _ => Task.FromResult<InfraAgentRuntimeProviderView?>(
                BuildProvider(verificationPending: ++providerReads == 1)),
            _ => Task.FromResult(second),
            failed => { discarded.Add(failed.Id); return Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }); },
            replacement => replaced.Add(replacement.Id),
            DateTime.UtcNow.AddSeconds(5),
            CancellationToken.None,
            pollDelay: TimeSpan.Zero);

        Assert.Same(second, ready);
        Assert.Equal(["session-a", "session-b"], started);
        Assert.Equal(["session-a"], discarded);
        Assert.Equal(["session-b"], replaced);
        Assert.Equal(2, providerReads);
    }

    [Theory]
    [InlineData(null, null)]
    [InlineData("session-a", "stopping")]
    [InlineData("session-a", "running")]
    [InlineData("other-session", "stopped")]
    public async Task NoReplacementWithoutConfirmedStopOfSameSession(string? id, string? status)
    {
        var creates = 0;
        var first = BuildSession() with { Id = "session-a" };
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                first,
                (_, _) => throw new InfraAgentSessionException(
                    InfraAgentSessionErrorCodes.CdsRequestFailed, "temporarily unavailable", 502),
                _ => Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider()),
                _ => { creates++; return Task.FromResult(BuildSession()); },
                _ => Task.FromResult<InfraAgentSessionView?>(id == null ? null : first with { Id = id, Status = status! }),
                _ => { },
                DateTime.UtcNow.AddSeconds(5),
                CancellationToken.None,
                pollDelay: TimeSpan.Zero));
        Assert.Equal(0, creates);
        Assert.Contains("停止", error.Message);
    }

    [Fact]
    public async Task StartupDoesNotRetryWhenRuntimeIsReallyUnavailable()
    {
        var creates = 0;
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                BuildSession(),
                (_, _) => throw new InfraAgentSessionException(
                    InfraAgentSessionErrorCodes.CdsRequestFailed, "docker unavailable", 502),
                _ => Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider(healthy: false)),
                _ => { creates++; return Task.FromResult(BuildSession()); },
                failed => Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }),
                _ => { },
                DateTime.UtcNow.AddSeconds(5),
                CancellationToken.None,
                pollDelay: TimeSpan.Zero));
        Assert.Equal(0, creates);
        Assert.Contains("远端会话没能进入可用状态", error.Message);
        // 远端原文不进用户文案，挂在异常链里进日志（PR #1533 评审 4081291421）。
        Assert.DoesNotContain("docker unavailable", error.Message);
        Assert.Contains("docker unavailable", error.InnerException?.Message);
    }

    [Fact]
    public async Task StartupRetryIsBoundedAndDoesNotDiagnoseVerificationWhenProviderIsReady()
    {
        var starts = 0;
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                BuildSession(),
                (_, _) =>
                {
                    starts++;
                    throw new InfraAgentSessionException(
                        InfraAgentSessionErrorCodes.CdsRequestFailed, "verification is running", 502);
                },
                _ => Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider()),
                _ => Task.FromResult(BuildSession()),
                failed => Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }),
                _ => { },
                DateTime.UtcNow.AddSeconds(5),
                CancellationToken.None,
                maxAttempts: 3,
                pollDelay: TimeSpan.Zero));
        Assert.Equal(3, starts);
        Assert.Contains("工作区仍未能启动", error.Message);
        Assert.DoesNotContain("自检", error.Message);
        Assert.DoesNotContain("verification is running", error.Message);
    }

    [Fact]
    public async Task StartupRetryOnlyReportsPendingVerificationWhenConfirmedByCatalog()
    {
        var creates = 0;
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                BuildSession(),
                (_, _) => throw new InfraAgentSessionException(
                    InfraAgentSessionErrorCodes.CdsRequestFailed, "upstream unavailable", 503),
                _ => Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider(verificationPending: true)),
                _ => { creates++; return Task.FromResult(BuildSession()); },
                failed => Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }),
                _ => { },
                DateTime.UtcNow.AddSeconds(-1),
                CancellationToken.None,
                pollDelay: TimeSpan.Zero));
        Assert.Equal(0, creates);
        Assert.Contains("自检", error.Message);
        Assert.DoesNotContain("刚结束", error.Message);
        Assert.DoesNotContain("已自动换新会话", error.Message);
        Assert.DoesNotContain("自检卡住", error.Message);
    }

    [Fact]
    public async Task StartupRetryPassesThroughNonCdsFailures()
    {
        var reads = 0;
        await Assert.ThrowsAsync<DesignArtifactExecutionCancelledException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                BuildSession(),
                (_, _) => throw new DesignArtifactExecutionCancelledException("stopped"),
                _ => { reads++; return Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider()); },
                _ => Task.FromResult(BuildSession()),
                failed => Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }),
                _ => { },
                DateTime.UtcNow.AddSeconds(5),
                CancellationToken.None,
                pollDelay: TimeSpan.Zero));
        Assert.Equal(0, reads);
    }

    [Fact]
    public async Task StartupNeverRetriesOrMislabelsAWorkspaceOriginRejection()
    {
        var reads = 0;
        var creates = 0;
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            OpenDesignRemoteArtifactExecutor.StartWithTransientRuntimeRetryAsync(
                BuildSession(),
                (_, _) => throw new InfraAgentSessionException(
                    InfraAgentSessionErrorCodes.CdsRequestFailed, "workspace transfer URLs must use the authenticated MAP connection origin",
                    502, 422, "workspace_transfer_origin_mismatch"),
                _ => { reads++; return Task.FromResult<InfraAgentRuntimeProviderView?>(BuildProvider()); },
                _ => { creates++; return Task.FromResult(BuildSession()); },
                failed => Task.FromResult<InfraAgentSessionView?>(failed with { Status = InfraAgentSessionStatuses.Stopped }),
                _ => { },
                DateTime.UtcNow.AddSeconds(5), CancellationToken.None));
        Assert.Equal(0, reads);
        Assert.Equal(0, creates);
        Assert.Contains("预览入口与 CDS 授权来源不一致", error.Message);
        Assert.DoesNotContain("正在做能力自检", error.Message);
    }

    private static InfraAgentRuntimeProviderView BuildProvider(
        bool verificationPending = false,
        bool healthy = true) => new(
        InfraAgentRuntimes.OpenDesign,
        "OpenDesign",
        "cds-managed",
        "cds",
        "available",
        true,
        [InfraAgentWorkloadKinds.DesignArtifact],
        [InfraAgentIsolationModes.SessionContainer],
        InfraAgentIsolationModes.SessionContainer,
        "cds-design-artifact-events-v1",
        Configured: true,
        Healthy: healthy,
        Selectable: healthy,
        IsolationOwnedBy: "cds",
        ResourcePolicyEnforcedPerSession: true,
        Reason: null,
        VerificationPending: verificationPending);

    internal static InfraConnectionPublicView BuildConnection(
        string id = "connection-1",
        string partnerId = "cds-1",
        string baseUrl = "https://cds.test",
        string projectId = "project-1",
        DateTime? updatedAt = null) => new(
        id,
        "cds",
        "CDS",
        partnerId,
        baseUrl,
        projectId,
        "/api/discovery",
        ["instance:read", "shared-service:deploy"],
        "active",
        DateTime.UtcNow.AddDays(-1),
        updatedAt ?? DateTime.UtcNow,
        DateTime.UtcNow,
        true,
        null,
        DateTime.UtcNow.AddYears(1));

    private static IConfiguration BuildConfiguration(string? connectionId = null)
    {
        var values = new Dictionary<string, string?>();
        if (!string.IsNullOrWhiteSpace(connectionId))
            values["DesignArtifactRuntime:CdsConnectionId"] = connectionId;
        return new ConfigurationBuilder().AddInMemoryCollection(values).Build();
    }

    /// <summary>
    /// 「这条路由在对面不存在」与「连不上」要分开说：前者要升级 CDS，后者要修连接。
    /// 压成同一句「请检查系统连接」，就是把人支去修一条健康的连接，而真正的版本/路由不匹配
    /// 反而看不见（Codex P2，2026-09-15）。判据取抛出点带出来的真实状态码，不匹配异常文案。
    /// </summary>
    [Fact]
    public async Task MissingRuntimeRouteIsReportedAsAVersionMismatchNotABrokenConnection()
    {
        using var cache = NewCache();
        var catalog = BuildOpenDesignCatalog(cache, new StubProbe(
            DesignArtifactRuntimes.OpenDesign,
            _ => throw new InfraAgentSessionException(
                "cds_request_failed",
                "CDS 请求失败：HTTP 404 CDS 远端请求失败",
                StatusCodes.Status502BadGateway,
                StatusCodes.Status404NotFound)));

        var capability = await catalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.False(capability!.Enabled);
        Assert.Contains("升级", capability.Reason);
        Assert.DoesNotContain("请检查系统连接", capability.Reason);
    }

    [Fact]
    public async Task TransportFailureStillTellsTheUserToCheckTheConnection()
    {
        using var cache = NewCache();
        var catalog = BuildOpenDesignCatalog(cache, new StubProbe(
            DesignArtifactRuntimes.OpenDesign,
            _ => throw new HttpRequestException("connection refused")));

        var capability = await catalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);

        Assert.NotNull(capability);
        Assert.False(capability!.Enabled);
        Assert.Contains("请检查系统连接", capability.Reason);
    }

    [Fact]
    public void UpstreamStatusOtherThanNotFoundKeepsTheConnectionWording()
    {
        // 502 / 503 这类确实是「打不通对面」，不该被说成版本不匹配。
        var reason = DesignArtifactProviderCatalog.DescribeProbeFailure(
            new InfraAgentSessionException(
                "cds_request_failed",
                "CDS 请求失败：HTTP 503 CDS 远端请求失败",
                StatusCodes.Status502BadGateway,
                StatusCodes.Status503ServiceUnavailable));

        Assert.Contains("请检查系统连接", reason);
    }

    private static MemoryCache NewCache() => new(new MemoryCacheOptions());

    private static DesignArtifactProviderCatalog BuildOpenDesignCatalog(
        IMemoryCache cache,
        IDesignArtifactProviderProbe probe,
        TimeSpan? positiveCapabilityCacheDuration = null) => new(
            [new BuiltInDesignArtifactProviderDefinitionSource()],
            [new StubExecutor("map-gateway"), new StubExecutor(DesignArtifactRuntimes.OpenDesign)],
            [probe],
            cache,
            positiveCapabilityCacheDuration ?? TimeSpan.FromSeconds(60));

    private static DesignArtifactProviderProbeResult EnabledProbeResult() => new(
        Configured: true,
        Healthy: true,
        Enabled: true,
        Reason: null);

    [Theory]
    [InlineData("Agent workspace startup recovery failed: 任务执行繁忙，请稍后重试。")]
    [InlineData("Agent workspace startup recovery is still running")]
    public async Task BusyStartupInvalidatesReadySnapshotAndExplainsTheHold(string message)
    {
        using var cache = NewCache();
        var catalog = BuildOpenDesignCatalog(cache, new StubProbe(DesignArtifactRuntimes.OpenDesign, EnabledProbeResult()));
        Assert.True((await catalog.FindAsync("user-1", DesignArtifactRuntimes.OpenDesign))!.Enabled);
        var connection = BuildConnection();
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(s => s.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync([connection]);
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        sessions.Setup(s => s.ListRuntimeProvidersAsync("user-1", connection.Id, It.IsAny<CancellationToken>(), 1))
            .ReturnsAsync([BuildPendingOpenDesignRuntime() with { VerificationPending = false, Reason = message }]);
        var executor = new OpenDesignRemoteArtifactExecutor(connections.Object, sessions.Object,
            Mock.Of<IDesignArtifactWorkspaceBroker>(), BuildConfiguration(), NullLogger<OpenDesignRemoteArtifactExecutor>.Instance);
        var result = await BuildOpenDesignCatalog(cache, executor).FindAsync("user-1", DesignArtifactRuntimes.OpenDesign);
        Assert.NotNull(result);
        Assert.False(result.Enabled);
        Assert.Equal("workspace_startup_busy", result.ReasonCode);
        Assert.Contains("工作区清理", result.Reason);
        Assert.DoesNotContain(message, result.Reason);
        sessions.VerifyAll();
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public void DeliveryRestartMustBindTheSameUserProjectRunAndStoppedSession()
    {
        var started = BuildSession() with
        {
            WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact,
            IsolationMode = InfraAgentIsolationModes.SessionContainer
        };
        var run = new DesignArtifactRun
        {
            Id = started.TraceId, UserId = started.UserId, DeliveryTemplateId = "team-tutorial",
            DeliverySessionContainers = true, DeliveryRuntimeSessionId = started.Id, RuntimeConnectionId = started.ConnectionId
        };
        var stopped = started with { Status = InfraAgentSessionStatuses.Stopped, RequiresCdsRestartVerification = true };
        bool CanUse(InfraAgentSessionView view) => OpenDesignRemoteArtifactExecutor.CanVerifyInterruptedDelivery(run, started, view);
        Assert.True(CanUse(stopped));
        foreach (var changed in new[]
        {
            stopped with { RequiresCdsRestartVerification = false }, stopped with { Status = InfraAgentSessionStatuses.Stopping },
            stopped with { Id = "different" }, stopped with { CdsSessionId = "different" },
            stopped with { TraceId = "another" }, stopped with { CdsProjectId = "other" },
            stopped with { UserId = "other" }, stopped with { ConnectionId = "other" },
            stopped with { WorkloadKind = InfraAgentWorkloadKinds.General },
            stopped with { IsolationMode = InfraAgentIsolationModes.SharedRuntime }
        }) Assert.False(CanUse(changed));
        run.DeliverySessionContainers = false;
        Assert.False(CanUse(stopped));
    }

    internal static InfraAgentSessionView BuildSession() => new(
        Id: "session-1",
        UserId: "user-1",
        ConnectionId: "connection-1",
        Partner: "cds",
        CdsProjectId: "project-1",
        CdsSessionId: "cds-session-1",
        CdsWorkerId: "worker-1",
        CdsContainerName: "container-1",
        TraceId: "run-1",
        Runtime: InfraAgentRuntimes.OpenDesign,
        RuntimeAdapter: "design-daemon",
        CurrentRuntimeRunId: null,
        Model: null,
        WorkspaceRoot: null,
        GitRepository: null,
        GitRef: null,
        ResourceCpuCores: 2,
        ResourceMemoryMb: 4096,
        TimeoutSeconds: 900,
        NetworkPolicy: "restricted",
        AutoCleanupMinutes: 30,
        ToolPolicy: InfraAgentToolPolicies.DenyAll,
        HookProfileId: null,
        Title: "OpenDesign 网页生成",
        Status: InfraAgentSessionStatuses.Running,
        IsArchived: false,
        ManualTakeoverEnabled: false,
        ManualTakeoverAt: null,
        ManualTakeoverReason: null,
        LastError: null,
        CreatedAt: DateTime.UtcNow,
        UpdatedAt: DateTime.UtcNow,
        StartedAt: DateTime.UtcNow,
        StoppedAt: null,
        RuntimeProfileId: null,
        ModelBaseUrl: null,
        WorkloadKind: InfraAgentWorkloadKinds.DesignArtifact,
        IsolationMode: InfraAgentIsolationModes.SessionContainer);

    internal static InfraAgentRuntimeProviderView BuildOpenDesignRuntime(
        bool resourcePolicyEnforcedPerSession) => new(
        DesignArtifactRuntimes.OpenDesign,
        "OpenDesign",
        "design-daemon",
        "cds-remote-agent",
        "available",
        true,
        [InfraAgentWorkloadKinds.DesignArtifact],
        [InfraAgentIsolationModes.SessionContainer],
        InfraAgentIsolationModes.SessionContainer,
        "cds-design-artifact-events-v1",
        true,
        true,
        true,
        "cds-remote-agent",
        resourcePolicyEnforcedPerSession,
        null) { VerifiedProjectId = "project-1" };

    private static InfraAgentRuntimeProviderView BuildPendingOpenDesignRuntime() => new(
        DesignArtifactRuntimes.OpenDesign,
        "OpenDesign",
        "design-daemon",
        "cds-remote-agent",
        "available",
        true,
        [InfraAgentWorkloadKinds.DesignArtifact],
        [InfraAgentIsolationModes.SessionContainer],
        InfraAgentIsolationModes.SessionContainer,
        "cds-design-artifact-events-v1",
        false,
        false,
        false,
        "cds-remote-agent",
        false,
        "OpenDesign capability verification is running on this CDS node",
        VerificationPending: true);

    private sealed class ClosedDesignDefinitionSource : IDesignArtifactProviderDefinitionSource
    {
        public IEnumerable<DesignArtifactProviderDefinition> GetDefinitions()
        {
            yield return new DesignArtifactProviderDefinition(
                "closed-design",
                "ClosedDesign",
                DesignArtifactAdapterKinds.InProcess,
                DesignArtifactExecutionOwners.Map,
                DesignArtifactIsolationModes.Process,
                [DesignArtifactTypes.WebPage],
                [DesignArtifactOperations.Generate, DesignArtifactOperations.Edit],
                [DesignArtifactSourceSurfaces.WebHosting]);
        }
    }

    private sealed class StubExecutor(string runtime) : IDesignArtifactExecutor
    {
        public string Runtime { get; } = runtime;

        public bool Supports(string artifactType, string operation) => true;

        public async IAsyncEnumerable<DesignArtifactExecutorChunk> ExecuteAsync(
            DesignArtifactRun run,
            string? currentHtml,
            [EnumeratorCancellation] CancellationToken ct)
        {
            await Task.CompletedTask;
            yield break;
        }
    }

    private sealed class StubProbe : IDesignArtifactProviderProbe
    {
        private readonly Func<CancellationToken, Task<DesignArtifactProviderProbeResult>> _probe;

        public StubProbe(string runtime, DesignArtifactProviderProbeResult result)
            : this(runtime, _ => Task.FromResult(result))
        {
        }

        public StubProbe(
            string runtime,
            Func<CancellationToken, Task<DesignArtifactProviderProbeResult>> probe)
        {
            Runtime = runtime;
            _probe = probe;
        }

        public string Runtime { get; }

        public Task<DesignArtifactProviderProbeResult> ProbeAsync(string userId, CancellationToken ct) =>
            _probe(ct);
    }
}
