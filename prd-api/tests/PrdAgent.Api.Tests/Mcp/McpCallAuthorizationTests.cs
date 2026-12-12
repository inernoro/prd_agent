using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;
namespace PrdAgent.Api.Tests.Mcp;
public class McpCallAuthorizationTests
{
    private static readonly DateTime Now = new(2026, 11, 3, 0, 0, 0, DateTimeKind.Utc);
    private static AgentApiKey Key() => new() { Id = "key", OwnerUserId = "owner", ScopeMode = AgentApiKeyScopeMode.Manual, Scopes = new() { "document-store:read" } };
    private static McpCallLog Log() => new() { KeyId = "key", OwnerUserId = "owner", Status = "denied", ToolName = "map_tasks_mine", RequestedScope = "active-tasks:use", ScopeDenied = true };
    [Fact]
    public void 仅返回当前缺失且本人有权授予的最小工具权限()
    {
        McpCallAuthorization.RequiredScope(Log(), Key(), new[] { "access", "active-tasks.use" }, Now).ShouldBe("active-tasks:use");
        McpCallAuthorization.RequiredScope(Log(), Key(), Array.Empty<string>(), Now).ShouldBeNull();
        var key = Key(); key.Scopes.Add("active-tasks:use");
        McpCallAuthorization.RequiredScope(Log(), key, new[] { "access", "active-tasks.use" }, Now).ShouldBeNull();
    }
    [Fact]
    public void 不恢复撤销凭证或改变自动授权也不跨所有者()
    {
        foreach (var mode in new[] { "revoked", "disabled", "auto", "owner", "expired" })
        {
            var key = Key();
            if (mode == "revoked") key.RevokedAt = Now;
            if (mode == "disabled") key.IsActive = false;
            if (mode == "auto") key.ScopeMode = AgentApiKeyScopeMode.Auto;
            if (mode == "owner") key.OwnerUserId = "other";
            if (mode == "expired") { key.ExpiresAt = Now.AddDays(-100); key.GracePeriodDays = 0; }
            McpCallAuthorization.RequiredScope(Log(), key, new[] { "access", "active-tasks.use" }, Now).ShouldBeNull();
        }
    }
    [Fact]
    public void 区分权限拦截与额度拦截并兼容旧日志()
    {
        var permissions = new[] { "access", "active-tasks.use" };
        var log = Log();
        log.ScopeDenied = false;
        log.ErrorMessage = "今天的写入额度已用完。";
        McpCallAuthorization.RequestedScope(log).ShouldBe("active-tasks:use");
        McpCallAuthorization.RequiredScope(log, Key(), permissions, Now).ShouldBeNull();

        log.RequestedScope = null;
        McpCallAuthorization.RequiredScope(log, Key(), permissions, Now).ShouldBeNull();
        log.ErrorMessage = "权限不足：此工具需要 scope active-tasks:use，当前密钥未授权。";
        McpCallAuthorization.RequiredScope(log, Key(), permissions, Now).ShouldBe("active-tasks:use");
    }

    [Fact]
    public void 批量断开的候选范围覆盖过期和从未使用且排除仍可使用的历史凭证()
    {
        var key = Key();
        var used = new HashSet<string>();
        McpConsoleController.CleanupReason(key, Now, used).ShouldBe("unused");

        used.Add(key.Id);
        McpConsoleController.CleanupReason(key, Now, used).ShouldBeNull();
        key.TotalRequests = 1;
        used.Clear();
        McpConsoleController.CleanupReason(key, Now, used).ShouldBeNull();

        key.ExpiresAt = Now.AddDays(-key.GracePeriodDays);
        McpConsoleController.CleanupReason(key, Now, used).ShouldBeNull();
        McpConsoleController.CleanupReason(key, Now.AddMilliseconds(1), used).ShouldBe("expired");
        key.RevokedAt = Now;
        McpConsoleController.CleanupReason(key, Now.AddMilliseconds(1), used).ShouldBeNull();
    }
}
