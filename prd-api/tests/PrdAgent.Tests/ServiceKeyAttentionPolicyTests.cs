using PrdAgent.LlmGw.Organization;
using Xunit;

namespace PrdAgent.Tests;

public sealed class ServiceKeyAttentionPolicyTests
{
    private static readonly DateTime Now = new(2026, 12, 20, 10, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void RevokedKey_TakesPrecedenceOverExpirationAndLegacy()
    {
        var result = ServiceKeyAttentionPolicy.Evaluate(
            enabled: false,
            expiresAtUtc: Now.AddDays(-5),
            lastUsedAtUtc: Now.AddDays(-120),
            createdAtUtc: Now.AddDays(-200),
            rotationState: "revoked",
            rotatedByKeyId: null,
            sourceSystem: "legacy",
            clientCode: null,
            nowUtc: Now,
            isLegacyShared: true);

        Assert.Equal(ServiceKeyAttentionPolicy.StateRevoked, result.State);
        Assert.NotNull(result.Reason);
        Assert.Contains("已撤销", result.Reason);
    }

    [Fact]
    public void ExpiredKey_IsReportedEvenAtExactBoundary()
    {
        var exact = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: Now,
            lastUsedAtUtc: Now.AddMinutes(-10),
            createdAtUtc: Now.AddDays(-30),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "report-service",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateExpired, exact.State);
        Assert.NotNull(exact.Reason);
        Assert.Contains("已过期", exact.Reason);
    }

    [Theory]
    [InlineData("legacy", "some-client", "active", null, false)]
    [InlineData("external", "", "active", null, false)]
    [InlineData("external", "历史未标注", "active", null, false)]
    [InlineData("map", "map-runtime", "active", null, true)]
    [InlineData("external", "report-service", "client-switched", "next-key-id", false)]
    public void LegacyOrPendingRevocation_ReturnsLegacyStateWithReadableReason(
        string sourceSystem,
        string clientCode,
        string rotationState,
        string? rotatedByKeyId,
        bool isLegacyShared)
    {
        var result = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: Now.AddDays(5),
            lastUsedAtUtc: Now.AddDays(-120),
            createdAtUtc: Now.AddDays(-180),
            rotationState: rotationState,
            rotatedByKeyId: rotatedByKeyId,
            sourceSystem: sourceSystem,
            clientCode: clientCode,
            nowUtc: Now,
            isLegacyShared: isLegacyShared);

        Assert.Equal(ServiceKeyAttentionPolicy.StateLegacy, result.State);
        Assert.False(string.IsNullOrWhiteSpace(result.Reason));
    }

    [Fact]
    public void ExpiringWithin14Days_ReturnsSoonStateWithRemainingDays()
    {
        var fourDays = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: Now.AddDays(4),
            lastUsedAtUtc: Now.AddDays(-100),
            createdAtUtc: Now.AddDays(-150),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "deepaudit",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateSoon, fourDays.State);
        Assert.NotNull(fourDays.Reason);
        Assert.Contains("4 天", fourDays.Reason);

        var boundary14Days = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: Now.AddDays(14),
            lastUsedAtUtc: Now.AddDays(-1),
            createdAtUtc: Now.AddDays(-30),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "deepaudit",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateSoon, boundary14Days.State);

        var fifteenDays = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: Now.AddDays(15),
            lastUsedAtUtc: Now.AddDays(-1),
            createdAtUtc: Now.AddDays(-30),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "deepaudit",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateOk, fifteenDays.State);
        Assert.Null(fifteenDays.Reason);
    }

    [Fact]
    public void UnusedFor90Days_ReturnsIdleState_WhileFreshUnusedKeyIsOk()
    {
        var idleAfterUse = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: null,
            lastUsedAtUtc: Now.AddDays(-90),
            createdAtUtc: Now.AddDays(-120),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "map",
            clientCode: "opendesign-mvp",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateIdle, idleAfterUse.State);
        Assert.NotNull(idleAfterUse.Reason);
        Assert.Contains("90 天", idleAfterUse.Reason);

        var neverUsed95Days = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: null,
            lastUsedAtUtc: null,
            createdAtUtc: Now.AddDays(-95),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "dormant-app",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateIdle, neverUsed95Days.State);
        Assert.NotNull(neverUsed95Days.Reason);

        var freshNeverUsed = ServiceKeyAttentionPolicy.Evaluate(
            enabled: true,
            expiresAtUtc: null,
            lastUsedAtUtc: null,
            createdAtUtc: Now.AddDays(-7),
            rotationState: "active",
            rotatedByKeyId: null,
            sourceSystem: "external",
            clientCode: "new-app",
            nowUtc: Now);

        Assert.Equal(ServiceKeyAttentionPolicy.StateOk, freshNeverUsed.State);
        Assert.Null(freshNeverUsed.Reason);
    }
}
