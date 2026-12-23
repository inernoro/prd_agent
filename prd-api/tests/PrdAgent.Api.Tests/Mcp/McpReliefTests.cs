using System.Security.Claims;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

public class McpReliefTests
{
    private static readonly DateTime Now = new(2026, 12, 22, 23, 55, 0, DateTimeKind.Utc);
    private static readonly ClaimsPrincipal Owner = new(new ClaimsIdentity(new[]
    {
        new Claim(ClaimTypes.Name, "小李"), new Claim(ClaimTypes.NameIdentifier, "u")
    }, "Bearer"));

    private static AgentApiKey Key() => new() { Id = "key", OwnerUserId = "u" };

    [Theory]
    [InlineData("write", 200, 500)]
    [InlineData("image", 50, 100)]
    [InlineData("rate", 60, 120)]
    public void 只在当前环境指定维度临时生效且无需定时任务(string kind, int before, int after)
    {
        var key = Key();
        var state = McpReliefPolicy.Limit(key, kind, Now);
        state.Current.ShouldBe(before);
        state.Next.ShouldBe(after);
        var stamp = McpReliefPolicy.Plan(key, kind, false, Now, Owner, "log");
        key.McpRelief = McpReliefPolicy.Append(key, Now, stamp);
        var deadline = kind == "rate" ? Now.AddMinutes(15) : Now.Date.AddDays(1);
        stamp.ExpiresAt.ShouldBe(deadline);
        stamp.ActorName.ShouldBe("小李");
        stamp.ActorUserId.ShouldBe("u");
        stamp.SourceLogId.ShouldBe("log");
        McpReliefPolicy.Limit(key, kind, deadline.AddMilliseconds(-1)).Current.ShouldBe(after);
        McpReliefPolicy.Limit(key, kind, deadline).Current.ShouldBe(before);
        McpReliefPolicy.Limit(Key(), kind, Now).Current.ShouldBe(before);
        stamp.DeploymentSlug = "different-preview";
        McpReliefPolicy.Limit(key, kind, Now).Current.ShouldBe(before);
    }

    [Fact]
    public void 连续放行与提前恢复保留记录且基础额度不变()
    {
        var key = Key();
        foreach (var target in new[] { 500, 1000, 2000, 200 })
        {
            var stamp = McpReliefPolicy.Plan(key, "write", target == 200, Now, Owner, null);
            key.McpRelief = McpReliefPolicy.Append(key, Now, stamp);
            var state = McpReliefPolicy.Limit(key, "write", Now);
            state.Current.ShouldBe(target);
            if (target == 2000) state.Next.ShouldBeNull();
            McpReliefPolicy.Limit(key, "image", Now).Current.ShouldBe(50);
            key.McpDailyWriteQuota.ShouldBeNull();
        }
        key.McpRelief!.History.Count.ShouldBe(4);
        key.McpRelief.Active.ShouldBeEmpty();
    }

    [Theory]
    [InlineData("今天的写入额度用完了（已用 200/200 次，按 UTC 自然日计）。", "write", 200)]
    [InlineData("今天的生图额度用完了（已用 49/50 张，按 UTC 自然日计）。", "image", 50)]
    [InlineData("调用太频繁：这把密钥每分钟最多 60 次工具调用，请等一分钟再试。", "rate", 60)]
    [InlineData("权限不足", null, null)]
    [InlineData("参数错误，今天的写入额度用完了（已用 200/200 次，按 UTC 自然日计）。", null, null)]
    public void 旧日志仅识别原闸门的固定消息(string message, string? expected, int? amount)
    {
        var log = new McpCallLog { ErrorMessage = message, IsWrite = true, ImageCount = expected == "image" ? 3 : 0 };
        McpReliefPolicy.Denial(log).Kind.ShouldBeNull();
        log.Status = "denied";
        var (kind, limit) = McpReliefPolicy.Denial(log);
        kind.ShouldBe(expected);
        limit.ShouldBe(amount);
    }

    [Fact]
    public void 原子更新匹配旧版本且保留未设置字段的存量密钥()
    {
        var key = Key();
        var render = new RenderArgs<AgentApiKey>(BsonSerializer.LookupSerializer<AgentApiKey>(), BsonSerializer.SerializerRegistry);
        var old = McpConsoleController.UnchangedKey(key).Render(render).ToString();
        old.ShouldContain("McpRelief.Revision", Case.Insensitive);
        var stamp = McpReliefPolicy.Plan(key, "write", false, Now, Owner, null);
        key.McpRelief = McpReliefPolicy.Append(key, Now, stamp);
        var saved = BsonSerializer.Deserialize<AgentApiKey>(key.ToBson());
        var filter = McpConsoleController.UnchangedKey(saved).Render(render).ToString();
        filter.ShouldContain(key.McpRelief.Revision);
        old.ShouldNotContain(key.McpRelief.Revision);
        McpReliefPolicy.Limit(saved, "write", Now).Current.ShouldBe(500);
        saved.McpDailyWriteQuota = 220;
        McpReliefPolicy.Limit(saved, "write", Now).Current.ShouldBe(220);
    }

    [Fact]
    public void 滚动历史不会截掉生效的额度且跨日自动恢复()
    {
        var key = Key();
        var stamp = McpReliefPolicy.Plan(key, "image", false, Now, Owner, null);
        key.McpRelief = McpReliefPolicy.Append(key, Now, stamp);
        for (var i = 0; i < 101; i++)
            key.McpRelief = McpReliefPolicy.Append(key, Now, McpReliefPolicy.Stamp(key, Owner, Now, "authorize", "permission"));
        key.McpRelief.History.Count.ShouldBe(100);
        McpReliefPolicy.Limit(key, "image", Now).Current.ShouldBe(100);
        McpReliefPolicy.Limit(key, "image", Now.Date.AddDays(1)).Current.ShouldBe(50);
    }

    [Fact]
    public void 仅允许用户登录态操作本人可用密钥()
    {
        var key = Key();
        McpReliefPolicy.CanManage(key, Owner, "u", Now).ShouldBeTrue();
        McpReliefPolicy.CanManage(key, Owner, "other", Now).ShouldBeFalse();
        foreach (var type in new[] { "agent-apikey", "ai-access-key" })
        {
            var agent = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("authType", type) }, "ApiKey"));
            McpReliefPolicy.CanManage(key, agent, "u", Now).ShouldBeFalse();
        }
        key.RevokedAt = Now;
        McpReliefPolicy.CanManage(key, Owner, "u", Now).ShouldBeFalse();
        key.RevokedAt = null;
        key.ExpiresAt = Now.AddDays(-20);
        McpReliefPolicy.CanManage(key, Owner, "u", Now).ShouldBeFalse();
    }
}
