using System.Text.Json;
using MongoDB.Bson;
using PrdAgent.LlmGw.Audits;
using PrdAgent.LlmGw.Governance;
using PrdAgent.LlmGw.Mcp;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Pricing;
using Xunit;

namespace PrdAgent.Tests;

public sealed class GatewayW4McpGovAuditTests
{
    private static BsonDocument MakeAudit(
        string id,
        string tenantId,
        string action,
        bool success,
        DateTime createdAt,
        string? actor = "admin",
        string? reason = null,
        BsonDocument? changes = null)
        => new()
        {
            { "_id", id },
            { "TenantId", tenantId },
            { "Action", action },
            { "TargetType", "llmgw_service_key" },
            { "TargetId", $"tgt-{id}" },
            { "ActorUsername", actor ?? "system" },
            { "Success", success },
            { "Reason", reason is null ? BsonNull.Value : reason },
            { "Changes", changes ?? new BsonDocument() },
            { "CreatedAt", createdAt },
        };

    [Fact]
    public void AuditHashChain_ValidChainPasses_IncludingCanonicalKeyOrder()
    {
        var t0 = new DateTime(2026, 12, 1, 10, 0, 0, 123, DateTimeKind.Utc);
        var d1 = MakeAudit("a1", "t1", "service_key.create", true, t0, changes: new BsonDocument { { "b", 2 }, { "a", 1 } });
        AuditHashChain.StampDocument(d1, 1, AuditHashChain.GenesisHash);

        // 模拟 MongoDB BSON 往返后字段顺序变化
        d1["Changes"] = new BsonDocument { { "a", 1 }, { "b", 2 } };

        var d2 = MakeAudit("a2", "t1", "pricing.auto_apply", true, t0.AddSeconds(5), changes: new BsonDocument { { "updatedCount", 12 } });
        AuditHashChain.StampDocument(d2, 2, d1[AuditHashChain.FieldEntryHash].AsString);

        var legacy = MakeAudit("old0", "t1", "platform.update", true, t0.AddDays(-1));
        var pending = MakeAudit("p1", "t1", "membership.update", false, t0.AddSeconds(10));
        pending["State"] = "pending";

        var result = AuditHashChain.VerifyChain([legacy, d2, d1, pending], expectedTenantId: "t1");

        Assert.True(result.Verified);
        Assert.Equal(2, result.CheckedCount);
        Assert.Equal(1, result.LegacyUnchainedCount);
        Assert.Equal(1, result.PendingCount);
        Assert.Equal(2, result.LatestSequence);
        Assert.Equal(d2[AuditHashChain.FieldEntryHash].AsString, result.LatestHash);
        Assert.Empty(result.TamperedIds);
    }

    [Fact]
    public void AuditHashChain_DetectsSuccessMutation_PayloadMutation_AndDeletedRowGap()
    {
        var t0 = new DateTime(2026, 12, 1, 10, 0, 0, 0, DateTimeKind.Utc);
        var d1 = MakeAudit("a1", "t1", "service_key.create", true, t0, changes: new BsonDocument { { "rpm", 60 } });
        AuditHashChain.StampDocument(d1, 1, AuditHashChain.GenesisHash);

        var d2 = MakeAudit("a2", "t1", "service_key.revoke", true, t0.AddSeconds(2), changes: new BsonDocument { { "keyId", "k1" } });
        AuditHashChain.StampDocument(d2, 2, d1[AuditHashChain.FieldEntryHash].AsString);

        var d3 = MakeAudit("a3", "t1", "team.budget.update", true, t0.AddSeconds(4), changes: new BsonDocument { { "budget", 100 } });
        AuditHashChain.StampDocument(d3, 3, d2[AuditHashChain.FieldEntryHash].AsString);

        // 篡改 Success 标志
        d1["Success"] = false;
        var resSuccessTamper = AuditHashChain.VerifyChain([d1, d2, d3], expectedTenantId: "t1");
        Assert.False(resSuccessTamper.Verified);
        Assert.Contains("a1", resSuccessTamper.TamperedIds);

        // 恢复 d1，改为篡改 Changes 载荷
        d1["Success"] = true;
        d3["Changes"] = new BsonDocument { { "budget", 999999 } };
        var resPayloadTamper = AuditHashChain.VerifyChain([d1, d2, d3], expectedTenantId: "t1");
        Assert.False(resPayloadTamper.Verified);
        Assert.Contains("a3", resPayloadTamper.TamperedIds);

        // 恢复 d3，改为删除中间记录 d2
        d3["Changes"] = new BsonDocument { { "budget", 100 } };
        var resGap = AuditHashChain.VerifyChain([d1, d3], expectedTenantId: "t1");
        Assert.False(resGap.Verified);
        Assert.Contains("a3", resGap.TamperedIds);
        Assert.Contains(resGap.TamperedDetails, x => x.Id == "a3" && x.Reason.Contains("断裂"));
    }

    [Fact]
    public void McpConfirmationToken_EnforcesActorToolArgsExpiryAndSingleUse()
    {
        var svc = new McpConfirmationTokenService("unit-test-secret-0123456789abcdef");
        var now = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc);
        var args1 = JsonSerializer.Deserialize<JsonElement>("""{"keyId":"k-1","reason":"rotate"}""");
        var argsSameReordered = JsonSerializer.Deserialize<JsonElement>("""{"reason":"rotate","keyId":"k-1"}""");
        var argsTampered = JsonSerializer.Deserialize<JsonElement>("""{"keyId":"k-2","reason":"rotate"}""");

        var (token, expiresAt) = svc.Issue("t1|u1|jwt", "gw_revoke_service_key", args1, now);
        Assert.True(expiresAt > now);

        // 错误用户拒绝
        Assert.False(svc.ValidateAndConsume(token, "t1|u2|jwt", "gw_revoke_service_key", args1, now).Valid);
        // 错误工具拒绝
        Assert.False(svc.ValidateAndConsume(token, "t1|u1|jwt", "gw_update_platform_limits", args1, now).Valid);
        // 篡改参数拒绝
        Assert.False(svc.ValidateAndConsume(token, "t1|u1|jwt", "gw_revoke_service_key", argsTampered, now).Valid);
        // 过期拒绝
        Assert.False(svc.ValidateAndConsume(token, "t1|u1|jwt", "gw_revoke_service_key", args1, now.AddMinutes(6)).Valid);

        // 等价 JSON 键序可通过一次
        var first = svc.ValidateAndConsume(token, "t1|u1|jwt", "gw_revoke_service_key", argsSameReordered, now.AddMinutes(1));
        Assert.True(first.Valid);

        // 同一令牌二次重放必须拒绝
        var replay = svc.ValidateAndConsume(token, "t1|u1|jwt", "gw_revoke_service_key", args1, now.AddMinutes(1));
        Assert.False(replay.Valid);
        Assert.Contains("重放", replay.Reason);
    }

    [Fact]
    public void McpToolRegistry_IsolatesRolesAndServiceKeys()
    {
        Assert.True(McpToolRegistry.AllTools.Count >= 16);
        Assert.Contains(McpToolRegistry.AllTools, t => t.RiskLevel == "high_risk" && t.Name == "gw_revoke_service_key");
        Assert.Contains(McpToolRegistry.AllTools, t => t.RiskLevel == "high_risk" && t.Name == "gw_update_platform_limits");
        Assert.Contains(McpToolRegistry.AllTools, t => t.RiskLevel == "high_risk" && t.Name == "gw_switch_default_model");
        Assert.Contains(McpToolRegistry.AllTools, t => t.RiskLevel == "high_risk" && t.Name == "gw_delete_or_unbind_entity");

        var owner = new McpCallerIdentity("t1", "u1", "owner", LlmGwTenantRoles.Owner, [], false, null, []);
        var dev = new McpCallerIdentity("t1", "u2", "dev", LlmGwTenantRoles.Developer, ["team-a"], false, null, []);
        var teamKey = new McpCallerIdentity("t1", "u2", "key:gwk_ab", LlmGwTenantRoles.Developer, ["team-a"], true, "sk1", ["mcp"]);

        var ownerTools = McpToolRegistry.FilterForCaller(owner).Select(t => t.Name).ToHashSet(StringComparer.Ordinal);
        var devTools = McpToolRegistry.FilterForCaller(dev).Select(t => t.Name).ToHashSet(StringComparer.Ordinal);
        var keyTools = McpToolRegistry.FilterForCaller(teamKey).Select(t => t.Name).ToHashSet(StringComparer.Ordinal);

        Assert.Contains("gw_update_platform_limits", ownerTools);
        Assert.Contains("gw_verify_audit_chain", ownerTools);
        Assert.DoesNotContain("gw_update_platform_limits", devTools);
        Assert.DoesNotContain("gw_verify_audit_chain", devTools);
        Assert.Contains("gw_create_service_key", devTools);
        Assert.DoesNotContain("gw_revoke_service_key", keyTools);
        Assert.DoesNotContain("gw_delete_or_unbind_entity", keyTools);
        Assert.Contains("gw_get_team_governance", keyTools);
    }

    [Fact]
    public void AutoPricingMatcher_HandlesExactAliasesSnapshotsCurrenciesAndOpenRouter()
    {
        var (orRaw, orAlias) = AutoPricingMatcher.ParseOpenRouterCatalogJson("""
            {
              "data": [
                { "id": "openai/gpt-4o", "pricing": { "prompt": "0.0000025", "completion": "0.00001" } },
                { "id": "custom/invalid-neg", "pricing": { "prompt": "-1", "completion": "-1" } }
              ]
            }
            """);

        Assert.True(orRaw.ContainsKey("openai/gpt-4o"));
        Assert.False(orRaw.ContainsKey("custom/invalid-neg"));

        var openRouterMatch = AutoPricingMatcher.Match("openai/gpt-4o", orRaw, orAlias);
        Assert.NotNull(openRouterMatch);
        Assert.Equal("openrouter_public_catalog", openRouterMatch!.Source);
        Assert.Equal(2.5m, openRouterMatch.InputPricePerMillion);
        Assert.Equal(10m, openRouterMatch.OutputPricePerMillion);
        Assert.Equal("USD", openRouterMatch.Currency);

        var snapshotMatch = AutoPricingMatcher.Match("gpt-5.4-nano-2026-03-17");
        Assert.NotNull(snapshotMatch);
        Assert.Equal("gpt-5.4-nano", snapshotMatch!.MatchedKey);
        Assert.Equal("alias", snapshotMatch.MatchKind);
        Assert.Equal("USD", snapshotMatch.Currency);

        var doubaoMatch = AutoPricingMatcher.Match("doubao-seed-2-0-pro-250415");
        Assert.NotNull(doubaoMatch);
        Assert.Equal("doubao-seed-2.0-pro", doubaoMatch!.MatchedKey);
        Assert.Equal("CNY", doubaoMatch.Currency);

        // 边界防护：避免 gpt-5 误匹配未知型号 gpt-50
        Assert.Null(AutoPricingMatcher.Match("gpt-50-experimental"));
        Assert.Null(AutoPricingMatcher.Match("totally-unknown-vendor-model-x"));
    }

    [Fact]
    public void KeyRiskFlags_ClassifiesWildcardMcpBudgetExpiryAndUnused()
    {
        var now = new DateTime(2026, 12, 10, 0, 0, 0, DateTimeKind.Utc);
        var flags = SplitGovernanceEndpoints.ComputeKeyRiskFlags(
            enabled: true,
            scopes: ["*", "mcp"],
            appCallerCodes: ["*"],
            expiresAtUtc: now.AddDays(5),
            lastUsedAtUtc: now.AddDays(-45),
            costUsd30d: 150m,
            monthlyBudgetUsd: 100m,
            nowUtc: now);

        Assert.Contains("wildcard_scope", flags);
        Assert.Contains("key_mcp_enabled", flags);
        Assert.Contains("over_budget", flags);
        Assert.Contains("expiring_soon", flags);
        Assert.Contains("unused_30d", flags);
    }
}
