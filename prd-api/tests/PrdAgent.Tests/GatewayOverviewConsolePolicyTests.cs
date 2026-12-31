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

    [Fact]
    public void HistogramPercentile95_MatchesExactPercentileWithinBucketResolution()
    {
        var raw = new long[] { 120, 250, 340, 410, 500, 620, 780, 910, 1200, 4210 };
        var exact = OverviewConsolePolicy.Percentile95(raw);
        var hist = raw
            .GroupBy(OverviewConsolePolicy.BucketDurationMs)
            .Select(g => (g.Key, (long)g.Count()));
        var fromHist = OverviewConsolePolicy.ComputePercentile95FromHistogram(hist);

        Assert.Equal(4210L, exact);
        Assert.Equal(4210L, fromHist);
        Assert.Equal(12_000L, OverviewConsolePolicy.BucketDurationMs(12_040));
        Assert.Equal(65_000L, OverviewConsolePolicy.BucketDurationMs(65_200));
        Assert.Equal(320_000L, OverviewConsolePolicy.BucketDurationMs(320_900));
        Assert.Null(OverviewConsolePolicy.ComputePercentile95FromHistogram([]));
    }

    [Fact]
    public void BuildOverviewCacheKey_StrictlyIsolatesTenantRolePermissionTeamAndRange()
    {
        var kBase = OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", isInternalTenant: true, "admin", canReadRecentRequests: true,
            teamIds: ["team-b", "team-a"], userId: "u1", externalUserId: "m1", range: "24h", isTenantWideRole: true);

        var kSameTeamOrder = OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", isInternalTenant: false, "viewer", canReadRecentRequests: true,
            teamIds: ["team-a", "team-b"], userId: "u1", externalUserId: "m1", range: "24h", isTenantWideRole: false);
        var kReversedTeamOrder = OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", isInternalTenant: false, "viewer", canReadRecentRequests: true,
            teamIds: ["team-b", "team-a"], userId: "u1", externalUserId: "m1", range: "24h", isTenantWideRole: false);
        Assert.Equal(kSameTeamOrder, kReversedTeamOrder);

        Assert.NotEqual(kBase, OverviewConsolePolicy.BuildOverviewCacheKey(
            "t2", true, "admin", true, ["team-b", "team-a"], "u1", "m1", "24h", true));
        Assert.NotEqual(kBase, OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", true, "billing", false, ["team-b", "team-a"], "u1", "m1", "24h", true));
        Assert.NotEqual(kBase, OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", true, "admin", true, ["team-b", "team-a"], "u1", "m1", "7d", true));
        Assert.NotEqual(kSameTeamOrder, OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", false, "viewer", true, ["team-c"], "u1", "m1", "24h", false));
        Assert.NotEqual(kSameTeamOrder, OverviewConsolePolicy.BuildOverviewCacheKey(
            "t1", false, "viewer", true, ["team-a", "team-b"], "u2", "m1", "24h", false));
    }

    [Fact]
    public async Task OverviewConsoleCache_CoalescesConcurrentMisses_ServesHitAndStaleWhileRevalidate_AndEvictsErrors()
    {
        var now = new DateTime(2027, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var cache = new OverviewConsoleCache(
            freshTtl: TimeSpan.FromSeconds(25),
            staleTtl: TimeSpan.FromSeconds(60),
            computeTimeout: TimeSpan.FromSeconds(5),
            utcNow: () => now);

        OverviewConsoleResponseDto MakeDto(string tenantName) => new(
            Range: "24h",
            TenantName: tenantName,
            From: "2026-12-31T00:00:00.000Z",
            To: "2027-01-01T00:00:00.000Z",
            AxisLabels: ["00:00", "06:00", "12:00", "18:00", "现在"],
            CanReadRecentRequests: true,
            Kpis: [],
            Traffic: [],
            Todos: [],
            Recent: [],
            Distribution: new OverviewDistributionDto([], [], [], []),
            Trust: new OverviewTrustDto(0, 0, 0),
            Health: new OverviewHealthDto("网关运行正常", true, 1, "dev", []));

        var calls = 0;
        var gate = new TaskCompletionSource();
        var t1 = cache.GetOrComputeAsync("k1", async _ =>
        {
            Interlocked.Increment(ref calls);
            await gate.Task;
            return MakeDto("v1");
        }, CancellationToken.None);
        var t2 = cache.GetOrComputeAsync("k1", async _ =>
        {
            Interlocked.Increment(ref calls);
            await gate.Task;
            return MakeDto("v1-dup");
        }, CancellationToken.None);

        gate.SetResult();
        var results = await Task.WhenAll(t1, t2);
        Assert.Equal(1, calls);
        Assert.All(results, r =>
        {
            Assert.Equal("MISS", r.Status);
            Assert.Equal("v1", r.Data.TenantName);
        });

        now = now.AddSeconds(10);
        var hit = await cache.GetOrComputeAsync("k1", _ =>
        {
            Interlocked.Increment(ref calls);
            return Task.FromResult(MakeDto("v2"));
        }, CancellationToken.None);
        Assert.Equal("HIT", hit.Status);
        Assert.Equal("v1", hit.Data.TenantName);
        Assert.Equal(1, calls);

        now = now.AddSeconds(20); // 30s > 25s fresh, <= 60s stale
        var refreshDone = new TaskCompletionSource();
        var stale = await cache.GetOrComputeAsync("k1", _ =>
        {
            Interlocked.Increment(ref calls);
            refreshDone.SetResult();
            return Task.FromResult(MakeDto("v2"));
        }, CancellationToken.None);
        Assert.Equal("STALE", stale.Status);
        Assert.Equal("v1", stale.Data.TenantName);
        await refreshDone.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await Task.Delay(50);

        var afterRefresh = await cache.GetOrComputeAsync("k1", _ => Task.FromResult(MakeDto("v3")), CancellationToken.None);
        Assert.Equal("HIT", afterRefresh.Status);
        Assert.Equal("v2", afterRefresh.Data.TenantName);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            cache.GetOrComputeAsync("err-key", _ => throw new InvalidOperationException("boom"), CancellationToken.None));
        var recovered = await cache.GetOrComputeAsync("err-key", _ => Task.FromResult(MakeDto("recovered")), CancellationToken.None);
        Assert.Equal("MISS", recovered.Status);
        Assert.Equal("recovered", recovered.Data.TenantName);
    }

    [Fact]
    public void Pipelines_UseStrictWhitelistProjectionsAndFacetReduction()
    {
        OverviewConsolePolicy.TryParseRange("30d", out var spec);
        var fromUtc = new DateTime(2026, 12, 1, 0, 0, 0, DateTimeKind.Utc);
        var toUtc = new DateTime(2026, 12, 31, 0, 0, 0, DateTimeKind.Utc);
        var filter = MongoDB.Driver.Builders<BsonDocument>.Filter.Eq("TenantId", "t1");

        var cur = OverviewConsoleEndpoints.BuildCurrentWindowPipeline(filter, spec, fromUtc, toUtc);
        var prev = OverviewConsoleEndpoints.BuildPrevWindowPipeline(filter, fromUtc, toUtc);
        var bucket = OverviewConsoleEndpoints.BuildBucketDetailPipeline(filter);

        Assert.Contains(cur, s => s.Contains("$facet"));
        Assert.Contains(prev, s => s.Contains("$facet"));
        Assert.Contains(bucket, s => s.Contains("$facet"));

        var preJson = OverviewConsoleEndpoints.OverviewPreProjectStage.ToJson();
        Assert.DoesNotContain("RequestBody", preJson);
        Assert.DoesNotContain("ResponseBody", preJson);
        Assert.DoesNotContain("ThinkingText", preJson);
        Assert.DoesNotContain("Messages", preJson);
        Assert.Contains("ProviderAttempts.ReachedProvider", preJson);
        Assert.Contains("ProviderAttempts.SpeechBillingResourceId", preJson);

        var summaryWhiteJson = PrdAgent.LlmGw.Mongo.LogTaskQuery.SummaryWhitelistPreProjectStage.ToJson();
        Assert.DoesNotContain("RequestBody", summaryWhiteJson);
        Assert.DoesNotContain("ResponseBody", summaryWhiteJson);
        Assert.Contains("DurationMs", summaryWhiteJson);
        Assert.Contains("GatewayTransport", summaryWhiteJson);

        var structJson = PrdAgent.LlmGw.Mongo.LogTaskQuery.TaskStructurePreProjectStage.ToJson();
        Assert.DoesNotContain("AnswerText", structJson);
        Assert.DoesNotContain("ProviderAttempts", structJson);
        Assert.DoesNotContain("EstimatedCost", structJson);
    }

    [Fact]
    public void ParseCurrentAndPrevWindowResults_ProduceExpectedKpisBucketsAndDistribution()
    {
        OverviewConsolePolicy.TryParseRange("24h", out var spec);
        var fromUtc = new DateTime(2026, 12, 31, 0, 0, 0, DateTimeKind.Utc);
        var toUtc = new DateTime(2027, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        var curFacet = BsonDocument.Parse("""
            {
              "totals": [{ "total": 10, "succeeded": 9, "tokens": 25000, "cacheSavings": NumberDecimal("1.25"), "pricedCount": 8, "usd": NumberDecimal("2.50"), "unpricedCount": 1, "unreconciledCount": 10 }],
              "spark": [{ "_id": 0, "total": 4, "succeeded": 4, "tokens": 10000, "usd": NumberDecimal("1.00") }, { "_id": 15, "total": 6, "succeeded": 5, "tokens": 15000, "usd": NumberDecimal("1.50") }],
              "sparkUsers": [{ "_id": 0, "count": 2 }, { "_id": 15, "count": 3 }],
              "sparkDur": [{ "_id": { "b": 0, "d": 400 }, "n": 4 }, { "_id": { "b": 15, "d": 1200 }, "n": 6 }],
              "traffic": [{ "_id": 0, "ok": 4, "err": 0 }, { "_id": 23, "ok": 5, "err": 1 }],
              "callers": [{ "_id": "app-a", "label": "app-a", "count": 7 }, { "_id": "app-b", "label": "app-b", "count": 3 }],
              "models": [{ "_id": "gpt-5", "label": "gpt-5", "count": 10 }],
              "identities": [{ "_id": "alice@example.com", "count": 6 }, { "_id": "bob@example.com", "count": 4 }],
              "keys": [{ "_id": { "id": "k1", "pfx": "sk-1" }, "count": 8 }, { "_id": { "id": "", "pfx": "" }, "count": 2 }],
              "platforms": [{ "_id": "p1", "totalCalls": 10, "failedCalls": 1, "rateLimitedCalls": 0, "latestFailedAt": ISODate("2026-12-31T23:50:00Z") }],
              "platformFailedCallers": [{ "_id": { "p": "p1", "c": "app-b" }, "label": "app-b", "count": 1 }],
              "platformRateLimitedNames": []
            }
            """);

        var prevFacet = BsonDocument.Parse("""
            {
              "totals": [{ "total": 8, "succeeded": 8, "tokens": 20000, "pricedCount": 8, "usd": NumberDecimal("2.00") }],
              "identities": [{ "n": 2 }],
              "durations": [{ "_id": 1000, "n": 8 }]
            }
            """);

        var cur = OverviewConsoleEndpoints.ParseCurrentWindowResult(
            curFacet, spec, fromUtc, toUtc, new Dictionary<string, string> { ["k1"] = "生产主密钥" });
        var prev = OverviewConsoleEndpoints.ParsePrevWindowResult(prevFacet);

        var kpis = cur.BuildKpis(prev, spec);
        Assert.Equal("10", kpis.Single(k => k.Key == "req").Value);
        Assert.Equal("较前一日 +25.0%", kpis.Single(k => k.Key == "req").Delta);
        Assert.Equal("90.0", kpis.Single(k => k.Key == "succ").Value);
        Assert.Equal("1.20", kpis.Single(k => k.Key == "p95").Value);
        Assert.Equal("s", kpis.Single(k => k.Key == "p95").Unit);
        Assert.Equal("缓存节省 $1.25", kpis.Single(k => k.Key == "tok").Delta);
        Assert.Equal("$2.50", kpis.Single(k => k.Key == "cost").Value);

        var buckets = cur.BuildTrafficBuckets(spec, fromUtc, toUtc);
        Assert.Equal(24, buckets.Count);
        Assert.Equal(4, buckets[0].Ok);
        Assert.Equal(1, buckets[23].Err);
        Assert.False(string.IsNullOrWhiteSpace(buckets[0].FromIso));
        Assert.False(string.IsNullOrWhiteSpace(buckets[0].ToIso));
        Assert.True(DateTimeOffset.Parse(buckets[0].ToIso) > DateTimeOffset.Parse(buckets[0].FromIso));

        var dist = cur.BuildDistribution();
        Assert.Equal(100, dist.Caller.Sum(x => x.Pct));
        Assert.Equal(100, dist.Identity.Sum(x => x.Pct));
        Assert.DoesNotContain(dist.Identity, x => x.Name.Contains('@'));
        Assert.Equal("生产主密钥", dist.Key[0].Name);
    }

    [Fact]
    public void ParseBucketDetailResult_KeepsCurrenciesSeparateAndFormatsFailureReasons()
    {
        var fromUtc = new DateTime(2026, 12, 31, 16, 0, 0, DateTimeKind.Utc);
        var toUtc = new DateTime(2026, 12, 31, 17, 0, 0, DateTimeKind.Utc);
        var facet = BsonDocument.Parse("""
            {
              "totals": [{ "total": 12, "succeeded": 9, "failed": 2, "usd": NumberDecimal("1.45"), "usdPriced": 7, "cny": NumberDecimal("3.20"), "cnyPriced": 2 }],
              "callers": [{ "_id": "app-x", "label": "app-x", "requests": 8, "failed": 2, "usd": NumberDecimal("1.20"), "usdPriced": 6, "cny": NumberDecimal("0"), "cnyPriced": 0 }],
              "models": [{ "_id": "doubao-pro", "label": "doubao-pro", "requests": 2, "failed": 0, "usd": NumberDecimal("0"), "usdPriced": 0, "cny": NumberDecimal("3.20"), "cnyPriced": 2 }],
              "failures": [{ "_id": 429, "count": 2 }]
            }
            """);

        var detail = OverviewConsoleEndpoints.ParseBucketDetailResult(facet, fromUtc, toUtc);
        Assert.Equal(12, detail.TotalRequests);
        Assert.Equal(9, detail.SucceededRequests);
        Assert.Equal(2, detail.FailedRequests);
        Assert.Equal(1, detail.OtherRequests);
        Assert.Collection(detail.Costs,
            c => { Assert.Equal("USD", c.Currency); Assert.Equal(1.45m, c.Amount); Assert.Equal(7, c.PricedRequests); },
            c => { Assert.Equal("CNY", c.Currency); Assert.Equal(3.20m, c.Amount); Assert.Equal(2, c.PricedRequests); });
        Assert.Equal("app-x", detail.TopCallers[0].Label);
        Assert.Equal(1.20m, detail.TopCallers[0].CostUsd);
        Assert.Null(detail.TopCallers[0].CostCny);
        Assert.Null(detail.TopModels[0].CostUsd);
        Assert.Equal(3.20m, detail.TopModels[0].CostCny);
        Assert.Equal("429 触发限流", detail.FailureReasons[0].Label);
    }
}
