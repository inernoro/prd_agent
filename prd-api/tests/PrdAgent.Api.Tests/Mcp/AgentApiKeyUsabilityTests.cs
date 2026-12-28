using System;
using System.Collections.Generic;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

/// <summary>
/// 「这把钥匙还能不能用」的唯一判据。鉴权、接入台面板、密钥列表状态标签三处都读它 ——
/// 各判各的会让面板把一把每个请求都被拒的钥匙显示成「已连接、能力已授权」。
/// </summary>
public class AgentApiKeyUsabilityTests
{
    private static readonly DateTime Now = new(2026, 9, 3, 12, 0, 0, DateTimeKind.Utc);

    private static AgentApiKey Key(bool active = true, DateTime? expiresAt = null, DateTime? revokedAt = null, int grace = 7)
        => new() { IsActive = active, ExpiresAt = expiresAt, RevokedAt = revokedAt, GracePeriodDays = grace };

    [Fact]
    public void 没有过期时间的活跃钥匙_可用()
    {
        AgentApiKey.IsUsableAt(Key(), Now, out var inGrace).ShouldBeTrue();
        inGrace.ShouldBeFalse();
    }

    [Fact]
    public void 停用或撤销的钥匙_不可用()
    {
        AgentApiKey.IsUsableAt(Key(active: false), Now, out _).ShouldBeFalse();
        AgentApiKey.IsUsableAt(Key(revokedAt: Now.AddDays(-1)), Now, out _).ShouldBeFalse();
    }

    [Fact]
    public void 刚过期但还在宽限期内_可用且标记宽限()
    {
        AgentApiKey.IsUsableAt(Key(expiresAt: Now.AddDays(-2), grace: 7), Now, out var inGrace).ShouldBeTrue();
        inGrace.ShouldBeTrue();
    }

    [Fact]
    public void 过了宽限期_不可用_哪怕_IsActive_还是_true()
    {
        // 这条是本判据存在的理由：过期的钥匙 IsActive 仍是 true，
        // 面板照着 IsActive 判就会说「已连接」，而鉴权那边每个请求都在拒。
        var key = Key(active: true, expiresAt: Now.AddDays(-30), grace: 7);

        AgentApiKey.IsUsableAt(key, Now, out _).ShouldBeFalse();
        key.IsActive.ShouldBeTrue(customMessage: "IsActive 仍为 true —— 正是不能拿它当可用性判据的原因");
    }

    [Fact]
    public void 宽限期为零时_一过期就不可用()
    {
        AgentApiKey.IsUsableAt(Key(expiresAt: Now.AddMinutes(-1), grace: 0), Now, out _).ShouldBeFalse();
    }

    [Fact]
    public void 待配对超时且未使用_不可用且标记自动销毁()
    {
        var pendingExpired = new AgentApiKey
        {
            IsActive = true,
            ExpiresAt = Now.AddDays(365),
            PendingPairExpiresAt = Now.AddMinutes(-1),
            LastUsedAt = null,
            TotalRequests = 0,
        };
        pendingExpired.IsPendingPairExpiredAt(Now).ShouldBeTrue();
        AgentApiKey.IsUsableAt(pendingExpired, Now, out _).ShouldBeFalse();

        // 配对窗口内仍可用
        var pendingActive = new AgentApiKey
        {
            IsActive = true,
            ExpiresAt = Now.AddDays(365),
            PendingPairExpiresAt = Now.AddHours(47),
            LastUsedAt = null,
            TotalRequests = 0,
        };
        pendingActive.IsPendingPairExpiredAt(Now).ShouldBeFalse();
        AgentApiKey.IsUsableAt(pendingActive, Now, out _).ShouldBeTrue();

        // 已使用过的条目即使保留了旧时间戳也不判为待销毁
        var usedKey = new AgentApiKey
        {
            IsActive = true,
            ExpiresAt = Now.AddDays(365),
            PendingPairExpiresAt = Now.AddMinutes(-10),
            LastUsedAt = Now.AddMinutes(-20),
            TotalRequests = 1,
        };
        usedKey.IsPendingPairExpiredAt(Now).ShouldBeFalse();
        AgentApiKey.IsUsableAt(usedKey, Now, out _).ShouldBeTrue();
        // 已停用或已吊销的条目即使用户选择保留记录，也不能被判为待配对超时自动销毁
        var revokedPending = new AgentApiKey
        {
            IsActive = false,
            RevokedAt = Now.AddHours(-2),
            ExpiresAt = Now.AddDays(365),
            PendingPairExpiresAt = Now.AddMinutes(-10),
            LastUsedAt = null,
            TotalRequests = 0,
        };
        revokedPending.IsPendingPairExpiredAt(Now).ShouldBeFalse();
    }

    [Fact]
    public void 清理未使用条目传入确认列表时_仅交集删除不误删新建条目()
    {
        var unusedConfirmed = new AgentApiKey { Id = "u1", IsActive = true, LastUsedAt = null, TotalRequests = 0, PendingPairExpiresAt = Now.AddHours(47) };
        var pairedUnused = new AgentApiKey { Id = "paired-1", IsActive = true, LastUsedAt = null, TotalRequests = 0, PendingPairExpiresAt = null };
        var disabledUnused = new AgentApiKey { Id = "disabled-1", IsActive = false, RevokedAt = null, LastUsedAt = null, TotalRequests = 0 };
        var unusedNewlyCreated = new AgentApiKey { Id = "u-new", IsActive = true, LastUsedAt = null, TotalRequests = 0 };
        var activeUsed = new AgentApiKey { Id = "used-1", IsActive = true, LastUsedAt = Now.AddMinutes(-5), TotalRequests = 2 };
        var all = new[] { unusedConfirmed, pairedUnused, disabledUnused, unusedNewlyCreated, activeUsed };
        var usedHistory = new HashSet<string>(StringComparer.Ordinal);

        // 未吊销但已停用的未使用条目不得归为「一键清理未使用」候选
        McpConsoleController.CleanupReason(disabledUnused, Now, usedHistory).ShouldBeNull();

        // 传入前端确认清单 ["u1", "used-1", "disabled-1"] + unusedOnly=true：仅删 u1
        var selected = McpConsoleController.SelectUnusedDeletionIds(all, Now, usedHistory, new[] { "u1", "used-1", "disabled-1" });
        selected.ShouldBe(new[] { "u1" });

        // pendingOnly=true：只允许删除尚未完成配对的条目，绝不误删已配对（PendingPairExpiresAt=null）的客户端
        var pendingOnlySelected = McpConsoleController.SelectUnusedDeletionIds(all, Now, usedHistory, new[] { "u1", "paired-1" }, pendingOnly: true);
        pendingOnlySelected.ShouldBe(new[] { "u1" });

        // 显式传入空列表时不得全删
        McpConsoleController.SelectUnusedDeletionIds(all, Now, usedHistory, Array.Empty<string>()).ShouldBeEmpty();

        // 兼容未传 KeyIds 的直接清理调用：清理全部未使用条目
        McpConsoleController.SelectUnusedDeletionIds(all, Now, usedHistory, null).ShouldBe(new[] { "u1", "paired-1", "u-new" });
    }
}
