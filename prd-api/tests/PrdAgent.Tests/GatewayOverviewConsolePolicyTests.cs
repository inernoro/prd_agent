using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using PrdAgent.LlmGw.Overview;
using Xunit;

namespace PrdAgent.Tests;

public sealed class GatewayOverviewConsolePolicyTests
{
    [Fact]
    public void SelectTopTodos_OrdersErrBeforeWarnAndTruncatesToThree()
    {
        var candidates = new[]
        {
            new OverviewTodoCandidate("warn", CategoryOrder: 4, ImpactScore: 2, "旧共享密钥仍在使用", "2 个调用方未迁移", "25 分钟前", "/service-keys"),
            new OverviewTodoCandidate("warn", CategoryOrder: 3, ImpactScore: 64, "64 个启用型号未定价", "78% 的调用费用无法估算", "持续", "/models?status=unpriced"),
            new OverviewTodoCandidate("err", CategoryOrder: 2, ImpactScore: 30, "近期调用失败激增", "30 次调用失败", "刚刚", "/logs?status=failed"),
            new OverviewTodoCandidate("err", CategoryOrder: 1, ImpactScore: 10, "OpenRouter 拒绝请求", "403 被上游拒绝", "10 分钟前", "/platforms?open=replace-openrouter"),
            new OverviewTodoCandidate("warn", CategoryOrder: 2, ImpactScore: 5, "上游近期触发限流", "5 次 429 限流", "5 分钟前", "/logs?status=failed"),
        };

        var result = OverviewConsolePolicy.SelectTopTodos(candidates, maxItems: 3);

        Assert.Equal(3, result.Count);
        Assert.Equal("err", result[0].Tone);
        Assert.Equal("OpenRouter 拒绝请求", result[0].Title);
        Assert.Equal("err", result[1].Tone);
        Assert.Equal("近期调用失败激增", result[1].Title);
        Assert.Equal("warn", result[2].Tone);
        Assert.Equal("上游近期触发限流", result[2].Title);
    }

    [Fact]
    public void BuildDistribution_AggregatesTopThreePlusOtherNAndSumsTo100()
    {
        var raw = new (string Key, string Label, long Count)[]
        {
            ("map-emergence", "map-emergence", 410),
            ("map-defect-agent", "map-defect-agent", 220),
            ("deepaudit", "deepaudit", 140),
            ("map-quick-creation", "map-quick-creation", 90),
            ("report-sync", "report-sync", 60),
            ("weekly-digest", "weekly-digest", 50),
            ("doc-index", "doc-index", 30),
        };

        var dist = OverviewConsolePolicy.BuildDistribution(raw, "个调用方", topCount: 3);

        Assert.Equal(4, dist.Count);
        Assert.Equal("map-emergence", dist[0].Name);
        Assert.Equal("map-defect-agent", dist[1].Name);
        Assert.Equal("deepaudit", dist[2].Name);
        Assert.Equal("其他 4 个调用方", dist[3].Name);
        Assert.Equal(41, dist[0].Pct);
        Assert.Equal(22, dist[1].Pct);
        Assert.Equal(14, dist[2].Pct);
        Assert.Equal(23, dist[3].Pct);
        Assert.Equal(100, dist.Sum(x => x.Pct));
    }

    [Fact]
    public void BuildDistribution_WithThreeEqualGroups_DoesNotAddOtherAndStillSumsTo100()
    {
        var raw = new (string Key, string Label, long Count)[]
        {
            ("m-a", "gpt-5.6-sol", 1),
            ("m-b", "gpt-5.1", 1),
            ("m-c", "claude-sonnet-5", 1),
        };

        var dist = OverviewConsolePolicy.BuildDistribution(raw, "个型号", topCount: 3);

        Assert.Equal(3, dist.Count);
        Assert.DoesNotContain(dist, x => x.Name.StartsWith("其他", StringComparison.Ordinal));
        Assert.Equal(100, dist.Sum(x => x.Pct));
    }

    [Fact]
    public void ComputeKpis_ProducesExpectedPeriodOverPeriodDeltasAndTones()
    {
        var series = new double[] { 10, 12, 14, 16, 15, 18, 20, 19, 22, 24, 23, 25 };

        var req = OverviewConsolePolicy.ComputeRequestKpi(1082, 1000, "较前一日", series);
        Assert.Equal("1,082", req.Value);
        Assert.Equal("较前一日 +8.2%", req.Delta);
        Assert.Null(req.Tone);

        var succDrop = OverviewConsolePolicy.ComputeSuccessRateKpi(1000, 987, 1000, 993, "较前一日", series);
        Assert.Equal("98.7", succDrop.Value);
        Assert.Equal("%", succDrop.Unit);
        Assert.Equal("较前一日 -0.6%", succDrop.Delta);
        Assert.Equal("err", succDrop.Tone);

        var p95Fast = OverviewConsolePolicy.ComputeP95Kpi(4210, 4510, "较前一日", series);
        Assert.Equal("4.21", p95Fast.Value);
        Assert.Equal("s", p95Fast.Unit);
        Assert.Equal("较前一日 -0.3 s", p95Fast.Delta);
        Assert.Null(p95Fast.Tone);

        var tokCached = OverviewConsolePolicy.ComputeTokenKpi(25_000_000, 20_000_000, 243.4m, "较前一日", series);
        Assert.Equal("25.0", tokCached.Value);
        Assert.Equal("M", tokCached.Unit);
        Assert.Equal("缓存节省 $243", tokCached.Delta);

        var costPartial = OverviewConsolePolicy.ComputeCostKpi(1000, 220, 62.94m, 200, 50m, "较前一日", series);
        Assert.Equal("$62.94", costPartial.Value);
        Assert.Equal("仅 22% 调用可计价", costPartial.Delta);
        Assert.Equal("warn", costPartial.Tone);

        var costUnpricedAll = OverviewConsolePolicy.ComputeCostKpi(50, 0, 0m, 0, 0m, "较前一日", series);
        Assert.Equal("未知", costUnpricedAll.Value);
        Assert.Equal("warn", costUnpricedAll.Tone);
    }

    [Fact]
    public void MaskIdentity_NeverLeaksEmailOrPhoneNumber()
    {
        var maskedEmail = OverviewConsolePolicy.MaskIdentity("Alice.Chen@miduo.org");
        var maskedEmailSame = OverviewConsolePolicy.MaskIdentity("  alice.chen@miduo.org ");
        var maskedPhone = OverviewConsolePolicy.MaskIdentity("+86-13812345678");

        Assert.NotNull(maskedEmail);
        Assert.Equal(maskedEmail, maskedEmailSame);
        Assert.StartsWith("u-", maskedEmail, StringComparison.Ordinal);
        Assert.DoesNotContain("@", maskedEmail, StringComparison.Ordinal);
        Assert.DoesNotContain("miduo", maskedEmail, StringComparison.OrdinalIgnoreCase);

        Assert.NotNull(maskedPhone);
        Assert.StartsWith("u-", maskedPhone, StringComparison.Ordinal);
        Assert.DoesNotContain("1381234", maskedPhone, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true, null, true)]
    [InlineData(false, "key-verification", true)]
    [InlineData(false, "model-test", true)]
    [InlineData(null, "KEY-VERIFICATION", true)]
    [InlineData(false, null, false)]
    [InlineData(null, "business", false)]
    public void IsExcludedTestOrProbeTraffic_FiltersProbesAndTestPurposes(
        bool? isHealthProbe,
        string? requestPurpose,
        bool expectedExcluded)
    {
        Assert.Equal(expectedExcluded, OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(isHealthProbe, requestPurpose));
    }

    [Fact]
    public void EvaluateProvidersAndTodos_ReportsFullUnhealthyCountBeforeTop8Truncation()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ApiKeyCrypto:Secret"] = "unit-test-crypto-secret-key-32bytes!",
            })
            .Build();

        var platforms = Enumerable.Range(1, 10)
            .Select(i => new BsonDocument
            {
                { "_id", $"p-{i}" },
                { "Name", $"Provider-{i:00}" },
                { "Enabled", true },
                // 无 ApiKeyEncrypted -> missing -> !upstreamOk
            })
            .ToList();

        var (upstreams, totalUnhealthyCount, _, _) = OverviewConsoleEndpoints.EvaluateProvidersAndTodos(
            platforms,
            new Dictionary<string, OverviewConsoleEndpoints.PlatformWindowStats>(),
            config,
            DateTime.UtcNow);

        Assert.Equal(8, upstreams.Count);
        Assert.Equal(10, totalUnhealthyCount);
    }
}
