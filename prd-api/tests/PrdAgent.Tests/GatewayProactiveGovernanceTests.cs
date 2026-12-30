using MongoDB.Bson;
using PrdAgent.LlmGw.ProactiveGovernance;
using Xunit;

namespace PrdAgent.Tests;

public class GatewayProactiveGovernanceTests
{
    [Fact]
    public void Classify_LeaseInvalid403_IsNormalProtectionAndNotAnomaly()
    {
        var diag = FailureDiagnosisPolicy.Classify("gateway-auth", 403, "TASK_EXECUTION_LEASE_INVALID");
        Assert.Equal("lease_cancelled", diag.Code);
        Assert.Equal("正常保护", diag.OwnerLabel);
        Assert.False(diag.CountsAsAnomaly);
        Assert.False(diag.IsBusinessInputError);
    }

    [Fact]
    public void Classify_ModelNotFound404_IsOurConfigWithReplaceAction()
    {
        var diag = FailureDiagnosisPolicy.Classify("openai", 404, "The model `gpt-4.1-preview` does not exist");
        Assert.Equal("model_not_found", diag.Code);
        Assert.Equal("我方配置", diag.OwnerLabel);
        Assert.Equal("/logical-models", diag.ActionTo);
        Assert.True(diag.CountsAsAnomaly);
        Assert.False(diag.IsBusinessInputError);
    }

    [Fact]
    public void Classify_InvalidApiKey401_PointsToPlatforms()
    {
        var diag = FailureDiagnosisPolicy.Classify("openai", 401, "Incorrect API key provided");
        Assert.Equal("invalid_api_key", diag.Code);
        Assert.Equal("我方配置", diag.OwnerLabel);
        Assert.Equal("/platforms", diag.ActionTo);
        Assert.True(diag.CountsAsAnomaly);
    }

    [Fact]
    public void Classify_QuotaExhausted_PointsToPlatforms()
    {
        var diag = FailureDiagnosisPolicy.Classify("openai", 429, "You exceeded your current quota, insufficient_quota");
        Assert.Equal("quota_exhausted", diag.Code);
        Assert.Equal("我方配置", diag.OwnerLabel);
        Assert.Equal("/platforms", diag.ActionTo);
    }

    [Fact]
    public void Classify_UpstreamRateLimit429_ReflectsFallback()
    {
        var diag = FailureDiagnosisPolicy.Classify("openai", 429, "Rate limit reached for RPM", isFallback: true);
        Assert.Equal("upstream_rate_limit", diag.Code);
        Assert.Contains("已切备用", diag.ShortLabel);
        Assert.Equal("上游限流", diag.OwnerLabel);
        Assert.True(diag.CountsAsAnomaly);
    }

    [Fact]
    public void Classify_ContextTooLong400_IsBusinessInputError()
    {
        var diag = FailureDiagnosisPolicy.Classify("openai", 400, "maximum context length is 128000 tokens");
        Assert.Equal("context_too_long", diag.Code);
        Assert.Equal("输入太长", diag.OwnerLabel);
        Assert.True(diag.IsBusinessInputError);
    }

    [Fact]
    public void Classify_CallerUnregistered404_OnGatewayAuth()
    {
        var diag = FailureDiagnosisPolicy.Classify("gateway-auth", 404, "APP_CALLER_NOT_FOUND");
        Assert.Equal("caller_unregistered", diag.Code);
        Assert.Equal("我方配置", diag.OwnerLabel);
        Assert.Equal("/app-callers", diag.ActionTo);
    }

    [Fact]
    public void AggregateAnomalies_FiltersLease403AndSingleBlips_TriggersRealCluster()
    {
        var now = new DateTime(2026, 12, 26, 12, 0, 0, DateTimeKind.Utc);
        var samples = new List<AnomalySample>();

        // 10 benign lease cancellations -> must NEVER trigger anomaly radar
        for (var i = 0; i < 10; i++)
        {
            samples.Add(new AnomalySample(now.AddMinutes(-2), "quick-create", "快速创作", true, "gateway-auth", 403, "TASK_EXECUTION_LEASE_INVALID", false));
        }

        // 2 transient 502 blips out of 20 calls -> below minFailures=5
        for (var i = 0; i < 18; i++)
            samples.Add(new AnomalySample(now.AddMinutes(-3), "chat", "通用对话", false, "openai", 200, null, false));
        samples.Add(new AnomalySample(now.AddMinutes(-2), "chat", "通用对话", true, "openai", 502, "Bad Gateway", false));
        samples.Add(new AnomalySample(now.AddMinutes(-1), "chat", "通用对话", true, "openai", 502, "Bad Gateway", false));

        // 6 context-too-long 400 errors -> excluded when includeBusinessInput=false
        for (var i = 0; i < 6; i++)
            samples.Add(new AnomalySample(now.AddMinutes(-2), "doc-sum", "知识库总结", true, "openai", 400, "maximum context length exceeded", false));

        // 6 real upstream 429 errors out of 20 calls (30%) -> MUST trigger
        for (var i = 0; i < 14; i++)
            samples.Add(new AnomalySample(now.AddMinutes(-4), "defect.polish", "缺陷描述润色", false, "openai", 200, null, false));
        for (var i = 0; i < 6; i++)
            samples.Add(new AnomalySample(now.AddMinutes(-1), "defect.polish", "缺陷描述润色", true, "openai", 429, "Rate limit reached", true));

        var defaultClusters = FailureDiagnosisPolicy.AggregateAnomalies(samples, now);
        Assert.Single(defaultClusters);
        Assert.Equal("defect.polish", defaultClusters[0].CallerCode);
        Assert.Equal("upstream_rate_limit", defaultClusters[0].CauseCode);
        Assert.Equal(6, defaultClusters[0].FailureCount);
        Assert.Equal(30.0, defaultClusters[0].FailureRatePercent);
        Assert.Contains("已自动切到备用线路", defaultClusters[0].Headline);
        Assert.Contains("appCallerCode=defect.polish", defaultClusters[0].LogsHref);

        var withInput = FailureDiagnosisPolicy.AggregateAnomalies(samples, now, includeBusinessInput: true);
        Assert.Equal(2, withInput.Count);
        Assert.Equal("defect.polish", withInput[0].CallerCode);
        Assert.Equal("doc-sum", withInput[1].CallerCode);
    }

    [Theory]
    [InlineData("gpt-6.3-astra", 8.00, 40.00)]
    [InlineData("openai/gpt-6.3-astra", 8.00, 40.00)]
    [InlineData("gpt-4.1-mini", 0.40, 1.60)]
    [InlineData("openai/gpt-4.1-mini-2025-04-14", 0.40, 1.60)]
    [InlineData("gpt-4o-mini-tts", 0.60, 12.00)]
    [InlineData("gpt-4o-mini", 0.15, 0.60)]
    [InlineData("text-embedding-3-large", 0.13, 0.00)]
    [InlineData("claude-sonnet-4-20250514", 3.00, 15.00)]
    [InlineData("gemini-2.5-pro", 1.25, 10.00)]
    [InlineData("deepseek/deepseek-v4.1-flash-1017", 0.30, 1.20)]
    [InlineData("doubao-seed-2-0-lite-260215", 0.085, 0.50)]
    [InlineData("doubao-seed-2-0-pro", 0.45, 2.25)]
    [InlineData("doubao-tts-3.0", 0.80, 1.60)]
    public void ReferencePricingCatalog_MatchesKnownModelsAndStripsPrefix(string model, decimal expectedIn, decimal expectedOut)
    {
        var match = ReferencePricingCatalog.TryMatch(model);
        Assert.NotNull(match);
        Assert.Equal(expectedIn, match!.InputPricePerMillion);
        Assert.Equal(expectedOut, match.OutputPricePerMillion);
    }

    [Fact]
    public void ReferencePricingCatalog_ReturnsNullForUnknownModel()
    {
        Assert.Null(ReferencePricingCatalog.TryMatch("custom-private-model-xyz"));
    }

    [Fact]
    public void Classify_DoesNotMisclassifyBenignParameterFragmentsAsRateLimitContextOr5xx()
    {
        var maxTokensParam = FailureDiagnosisPolicy.Classify("openai", 400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
        Assert.Equal("bad_request_400", maxTokensParam.Code);

        var numeric502 = FailureDiagnosisPolicy.Classify("openai", 400, "Invalid request id 50219 in custom_rpm field");
        Assert.Equal("bad_request_400", numeric502.Code);
    }

    [Fact]
    public void StreamingAnomalyWindow_HandlesLargeHighTrafficSampleWithoutTruncation()
    {
        var now = new DateTime(2026, 12, 26, 20, 0, 0, DateTimeKind.Utc);
        var acc = new FailureDiagnosisPolicy.StreamingAnomalyWindow(now, windowMinutes: 10, minFailures: 5, minFailureRatePercent: 15);
        for (var i = 0; i < 9000; i++)
        {
            acc.Add(new AnomalySample(now.AddMinutes(-5), "healthy-chat", "正常对话", false, "openai", 200, null, false));
        }
        // 8 failures AFTER the first 9,000 rows must still be captured cleanly
        for (var i = 0; i < 8; i++)
        {
            acc.Add(new AnomalySample(now.AddMinutes(-1), "video-dub", "视频配音", true, "openai", 404, "The model does not exist", false));
        }
        var clusters = acc.Build();
        Assert.Single(clusters);
        Assert.Equal("video-dub", clusters[0].CallerCode);
        Assert.Equal(8, clusters[0].FailureCount);
    }

    [Fact]
    public void PocketSlotEligibility_ExcludesDisabledInvalidAndUnrefilledExhaustedSlots()
    {
        var now = new DateTime(2026, 12, 28, 6, 0, 0, DateTimeKind.Utc);
        var groupWithInactiveBackups = new BsonDocument
        {
            { "ActivePocketSlot", 1 },
            {
                "Pockets", new BsonArray
                {
                    new BsonDocument { { "Slot", 1 }, { "ApiKeyEncrypted", "enc-1" }, { "State", "ready" } },
                    new BsonDocument { { "Slot", 2 }, { "ApiKeyEncrypted", "enc-2" }, { "State", "disabled" } },
                    new BsonDocument { { "Slot", 3 }, { "ApiKeyEncrypted", "enc-3" }, { "State", "exhausted" }, { "NextRefillAt", now.AddHours(2) } },
                }
            }
        };

        Assert.Equal(1, ProactiveGovernanceEndpoints.CountConfiguredPocketSlots(groupWithInactiveBackups, now));
        var (primary1, backup1) = ProactiveGovernanceEndpoints.SelectPrimaryAndBackupPocketSlots(groupWithInactiveBackups, now);
        Assert.Equal(1, primary1?["Slot"].AsInt32);
        Assert.Null(backup1);

        var groupWithRefilledAndInvalid = new BsonDocument
        {
            { "ActivePocketSlot", 1 },
            {
                "Pockets", new BsonArray
                {
                    new BsonDocument { { "Slot", 1 }, { "ApiKeyEncrypted", "enc-1" }, { "State", "ready" } },
                    new BsonDocument { { "Slot", 2 }, { "ApiKeyEncrypted", "enc-2" }, { "State", "invalid" } },
                    new BsonDocument { { "Slot", 3 }, { "ApiKeyEncrypted", "enc-3" }, { "State", "exhausted" }, { "NextRefillAt", now.AddMinutes(-5) } },
                }
            }
        };

        Assert.Equal(2, ProactiveGovernanceEndpoints.CountConfiguredPocketSlots(groupWithRefilledAndInvalid, now));
        var (primary2, backup2) = ProactiveGovernanceEndpoints.SelectPrimaryAndBackupPocketSlots(groupWithRefilledAndInvalid, now);
        Assert.Equal(1, primary2?["Slot"].AsInt32);
        Assert.Equal(3, backup2?["Slot"].AsInt32);
    }
}
