using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.LLM;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Costs;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class GatewaySpendTests
{
    [Fact]
    public void Calendar_UsesLocalMidnightAndMondayAcrossYearBoundary()
    {
        var before = GatewaySpendWindow.At(new DateTime(2026, 12, 31, 15, 59, 59, DateTimeKind.Utc));
        var after = GatewaySpendWindow.At(before.AsOfUtc.AddSeconds(1));
        Assert.Equal("2026-12-31", before.Day);
        Assert.Equal("2027-01-01", after.Day);
        Assert.Equal(after.AsOfUtc, after.MonthUtc);
        Assert.Equal(after.WeekUtc, after.FromUtc);
        Assert.Equal(new DateTime(2026, 12, 27, 16, 0, 0, DateTimeKind.Utc), after.WeekUtc);
        var nextMonday = GatewaySpendWindow.At(after.DayUtc.AddDays(3));
        Assert.Equal(nextMonday.DayUtc, nextMonday.WeekUtc);
        Assert.Equal(after.DayUtc, nextMonday.FromUtc);
    }

    [Fact]
    public void Periods_DoNotAddTogetherOrTurnUnknownSpendIntoZero()
    {
        var w = GatewaySpendWindow.At(new DateTime(2026, 12, 22, 11, 0, 0, DateTimeKind.Utc));
        BsonDocument Row(string day, decimal amount, int priced) => new()
        {
            { "_id", day }, { "usd", amount }, { "requests", 3 }, { "priced", priced },
            { "reported", 0 }, { "reference", priced }, { "noUsage", 1 }
        };
        var days = new[] { Row("2026-11-30", 500, 1), Row("2026-12-01", 100, 1),
            Row("2026-12-21", 200, 1), Row("2026-12-22", 0, 0), Row("2026-12-23", 25, 2) };
        var today = w.Sum(days, w.DayUtc);
        Assert.Null(today.Usd);
        Assert.Equal(1, today.NoUsage);
        Assert.Equal(2, today.Unpriced);
        Assert.Equal(200m, w.Sum(days, w.WeekUtc).Usd);
        Assert.Equal(300m, w.Sum(days, w.MonthUtc).Usd);
        Assert.Equal(0m, w.Sum([], w.DayUtc).Usd);
        Assert.Equal(0m, w.Sum([Row(w.Day, 0, 1)], w.DayUtc).Usd);
    }

    [Fact]
    public void PersonalAlert_UsesUnroundedAmountAndOneIdPerTenantRecipientAndLocalDay()
    {
        var day = new GatewaySpendTotal("2026-12-21", 100.000001m, 4, 2, 1, 1, 1, 1);
        var first = LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 100m, day);
        Assert.NotNull(first);
        Assert.Equal("me", first.TargetUserId);
        Assert.Equal("personal", AdminNotificationSourceCatalog.ResolveSection(first.Source, first.Section, first.TargetUserId));
        Assert.Contains("100.000001", first.Message);
        Assert.Contains("待计价", first.Message);
        Assert.Equal("llm-gateway", first.ActionKind);
        Assert.Equal(first.Id, LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 90m, day with { Usd = 200 })!.Id);
        Assert.NotEqual(first.Id, GatewayDailySpendAlert.ReceiptId("a", "me", "2026-12-22"));
        Assert.NotEqual(first.Id, GatewayDailySpendAlert.ReceiptId("b", "me", day.From));
        Assert.NotEqual(first.Id, GatewayDailySpendAlert.ReceiptId("a", "other", day.From));
        Assert.Null(LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "", 100m, day));
        Assert.Null(LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 100m, day with { Usd = 100m }));
        Assert.Null(LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 100m, day with { Usd = null }));
        Assert.False(GatewayDailySpendAlert.Exceeded(false, 100, 120));
    }

    [Fact]
    public void DifferentCurrencies_StayVisibleButCannotTriggerDollarThresholdTogether()
    {
        var w = GatewaySpendWindow.At(DateTime.UnixEpoch.AddSeconds(1));
        var row = new BsonDocument
        {
            { "_id", w.Day }, { "usd", 95m }, { "requests", 4 }, { "priced", 3 },
            { "reported", 1 }, { "reference", 2 }, { "noUsage", 1 },
            { "cny", 125.5m }, { "cnyPriced", 2 }, { "cnyReported", 1 }
        };
        var day = w.Sum([row], w.DayUtc);
        Assert.Equal(95m, day.Usd);
        Assert.Equal(125.5m, day.Cny);
        Assert.Equal(1, day.UsdPriced);
        Assert.Equal(0, day.UsdReported);
        Assert.Equal(0, day.Unpriced);
        Assert.Null(LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 100m, day));
        var note = LlmGatewayIncidentWatchdog.BuildDailySpendNotification("a", "me", 90m, day);
        Assert.NotNull(note);
        Assert.Contains("1 条美元计价", note.Message);
        Assert.Contains("人民币另计", note.Message);
        var cnyOnly = w.Sum([row.Set("priced", 2).Set("usd", 0)], w.DayUtc);
        Assert.Null(cnyOnly.Usd);
        Assert.Equal(125.5m, cnyOnly.Cny);
        Assert.False(GatewayDailySpendAlert.Exceeded(true, .01m, cnyOnly.Usd));
        Assert.NotNull(GatewaySpend.Expression()["$let"]);
        Assert.True(GatewaySpend.ForCurrencySummary()["$set"].AsBsonDocument.Contains("EstimatedCostCurrency"));
        Assert.NotNull(GatewaySpendWindow.DayGroup()["cny"]);
    }

    [Theory]
    [InlineData("0", false)]
    [InlineData("-1", false)]
    [InlineData("0.015", false)]
    [InlineData("1000000000", false)]
    [InlineData("0.01", true)]
    [InlineData("100.00", true)]
    public void DynamicLimit_OnlyAcceptsPositiveCents(string raw, bool allowed) =>
        Assert.Equal(allowed, GatewayDailySpendAlert.ValidThreshold(decimal.Parse(raw, System.Globalization.CultureInfo.InvariantCulture)));

    [Fact]
    public void PreviewAlertSettings_CannotBeReadByDeliveryOrOtherBranches()
    {
        Assert.Equal(GatewayDailySpendAlert.DeliveryScope, GatewayDailySpendAlert.SettingsScope(null, null));
        Assert.Null(GatewayDailySpendAlert.SettingsScope("p", null));
        var a = GatewayDailySpendAlert.SettingsScope("p", "https://one.invalid/");
        var b = GatewayDailySpendAlert.SettingsScope("p", "https://two.invalid/");
        Assert.NotNull(a);
        Assert.NotNull(b);
        Assert.NotEqual(a, b);
        var id = GatewayDailySpendAlert.SubscriptionId("tenant", "user", a);
        Assert.NotEqual(id, GatewayDailySpendAlert.SubscriptionId("tenant", "user"));
        Assert.NotEqual(id, GatewayDailySpendAlert.SubscriptionId("tenant", "user", b));
    }

    [Fact]
    public void OnlyVerifiedInternalMapAdministratorsMaySubscribeThemselves()
    {
        var actor = new TenantAccessContext("a", "内部", true, "member", "user", "membership", 1, "admin", [], "map-id");
        var identity = new ClaimsIdentity(new[] { new Claim("identity_provider", "map") }, "test");
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(identity) };
        Assert.True(SpendQueries.CanSubscribe(http, actor, "a"));
        Assert.False(SpendQueries.CanSubscribe(http, actor, "b"));
        Assert.False(SpendQueries.CanSubscribe(http, actor with { IsInternalTenant = false }, "a"));
        Assert.False(SpendQueries.CanSubscribe(http, actor with { Role = "billing" }, "a"));
        Assert.False(SpendQueries.CanSubscribe(http, actor with { ExternalUserId = null }, "a"));
        Assert.False(SpendQueries.CanSubscribe(new DefaultHttpContext(), actor, "a"));
        identity.AddClaim(new Claim(GwJwt.PreviewSessionClaim, "preview"));
        Assert.False(SpendQueries.CanSubscribe(http, actor, "a"));
    }

    [Fact]
    public void ServiceTier_UsesOnlyTheProviderEnvelope_NotGeneratedAnswers()
    {
        Assert.Equal("priority", LlmCostEvidence.ReadServiceTier("""{"service_tier":"PRIORITY","usage":{}}"""));
        Assert.Equal("default", LlmCostEvidence.ReadServiceTier("""{"service_tier":"default","extra":{"service_tier":"flex"}}"""));
        Assert.Null(LlmCostEvidence.ReadServiceTier("""{"choices":[{"delta":{"content":"{\"service_tier\":\"priority\"}"}}]}"""));
        Assert.Null(LlmCostEvidence.ReadServiceTier("""{"message":{"service_tier":"flex"}}"""));
        Assert.Null(LlmCostEvidence.ReadServiceTier("""{"service_tier":"""));
        Assert.Equal("unknown", LlmCostEvidence.ReadServiceTier("""{"service_tier":"custom-tier"}"""));
        Assert.DoesNotContain("service_tier", GatewaySpend.Expression().ToJson());
    }

    // 用 Mongo 自身执行表达式。只读常量，不依赖业务库里的任何数据。
    [Fact]
    [Trait("Category", "Integration")]
    public async Task Amounts_MatchTheCalendar_AndCountOnlyBusinessRequests()
    {
        var connection = Environment.GetEnvironmentVariable("LLMGW_TRACE_TEST_MONGO")
            ?? throw new InvalidOperationException("显式指定隔离 Mongo：LLMGW_TRACE_TEST_MONGO");
        var db = new MongoClient(connection).GetDatabase("gateway_spend_checks");
        BsonDocument Sample(string id, int input = 100000) => new()
        {
            { "_id", id }, { "StartedAt", DateTime.UnixEpoch }, { "Model", "gpt-6.3-astra" },
            { "ApiBase", "https://api.openai.com/v1/" }, { "InputTokens", input }, { "OutputTokens", 10000 }
        };
        var examples = new BsonArray
        {
            Sample("cached").Add("CacheReadInputTokens", 50000).Add("IsStreaming", true)
                .Add("AnswerText", """{"service_tier":"priority"}"""),
            Sample("long", 300000),
            Sample("write").Add("CacheCreationInputTokens", 10000).Add("AnswerText", """{"ttl_12h_tokens":10000}"""),
            Sample("channel").Set("ApiBase", "https://proxy.invalid").Add("TokenUsageSource", "response_body")
                .Add("ProviderAttempts", new BsonArray { new BsonDocument("ReachedProvider", true) }),
            Sample("free").Add("ProviderReportedCost", 0).Add("ProviderCostCurrency", " usd "),
            Sample("agreement").Add("EstimatedCostCurrency", "USD").Add("EstimatedCostUsd", "0.57"),
            Sample("currency").Add("ProviderReportedCost", 99).Add("ProviderCostCurrency", "CNY"),
            Sample("missing", 0).Set("OutputTokens", 0),
            Sample("tier").Add("ServiceTier", "priority").Add("AnswerText", """{"service_tier":"default"}"""),
            new BsonDocument
            {
                { "_id", "speech" }, { "StartedAt", DateTime.UnixEpoch }, { "Model", "doubao-tts-1.0" },
                { "ApiBase", "https://openspeech.bytedance.com" }, { "PriceCurrency", "CNY" }, { "Status", "succeeded" },
                { "RequestType", "tts" }, { "Provider", "语音合成 1.0 字符版" }, { "ExchangeTransformerType", "doubao-tts" },
                { "AnswerText", """{"usage":{"text_words":123}}""" }
            },
            new BsonDocument
            {
                { "_id", "unreported-speech" }, { "StartedAt", DateTime.UnixEpoch }, { "Model", "doubao-seed-tts-3.0" },
                { "ApiBase", "https://voice.cn-beijing.volces.com" }, { "PriceCurrency", "CNY" }, { "Status", "succeeded" },
                { "RequestType", "tts" }, { "ExchangeTransformerType", "doubao-tts" }, { "CostStatus", "no_usage" },
                { "RequestBodyChars", 402 }, { "AnswerText", """{"success":true}""" }
            },
            Sample("probe").Add("IsHealthProbe", true),
            Sample("poll").Add("Operation", "poll")
        };
        var pipeline = new BsonArray
        {
            new BsonDocument("$documents", examples),
            new BsonDocument("$match", GatewaySpendWindow.BusinessRequests()), GatewaySpend.WithSpend(),
            new BsonDocument("$facet", new BsonDocument
            {
                { "days", new BsonArray { new BsonDocument("$group", GatewaySpendWindow.DayGroup()) } },
                { "summary", new BsonArray { GatewaySpend.ForCurrencySummary() } }
            })
        };
        var reply = await db.RunCommandAsync<BsonDocument>(new BsonDocument
        {
            { "aggregate", 1 }, { "pipeline", pipeline }, { "cursor", new BsonDocument() }
        });
        var result = reply["cursor"]["firstBatch"][0];
        var rows = result["summary"].AsBsonArray.Select(x => x.AsBsonDocument).ToDictionary(x => x["_id"].AsString);
        Assert.Equal(11, rows.Count);
        Assert.Equal(.82m, RequestSpend.Read(rows["cached"])!.Usd);
        Assert.Equal(5.4m, RequestSpend.Read(rows["long"])!.Usd);
        Assert.Equal(1.32m, RequestSpend.Read(rows["write"])!.Usd);
        Assert.Equal("channel_reference", RequestSpend.Read(rows["channel"])!.Source);
        Assert.Equal(0m, RequestSpend.Read(rows["free"])!.Usd);
        Assert.Equal(.57m, RequestSpend.Read(rows["agreement"])!.Usd);
        Assert.Null(RequestSpend.Read(rows["currency"])!.Usd);
        Assert.Equal(99m, RequestSpend.Read(rows["currency"])!.Cny);
        Assert.Equal(.0615m, RequestSpend.Read(rows["speech"])!.Cny);
        Assert.Equal("CNY", rows["speech"]["EstimatedCostCurrency"].AsString);
        Assert.True(rows["speech"]["EstimatedCostUsd"].IsBsonNull);
        Assert.Equal("speech_pending", RequestSpend.Read(rows["unreported-speech"])!.Source);
        Assert.Null(RequestSpend.Read(rows["unreported-speech"])!.Cny);
        Assert.Equal("unpriced", rows["unreported-speech"]["CostStatus"].AsString);
        Assert.Null(RequestSpend.Read(rows["tier"])!.Usd);
        Assert.Equal("tier", RequestSpend.Read(rows["tier"])!.Source);
        var window = GatewaySpendWindow.At(DateTime.UnixEpoch.AddSeconds(1));
        var day = window.Sum(result["days"].AsBsonArray.Select(x => x.AsBsonDocument), window.DayUtc);
        Assert.Equal(9.31m, day.Usd);
        Assert.Equal(8, day.Priced);
        Assert.Equal(99.0615m, day.Cny);
        Assert.Equal(6, day.UsdPriced);
        Assert.Equal(1, day.NoUsage);
        Assert.Equal(2, day.Unpriced);
        Assert.Equal(day.Usd, rows.Values.Sum(x => x["EstimatedCostUsd"].IsBsonNull ? 0m : x["EstimatedCostUsd"].ToDecimal()));
    }

    [Fact]
    public void ExactReceiptAndReferenceRemainDistinctFromOriginalEvidence()
    {
        var doc = new BsonDocument { { "CostStatus", "stale_currency" }, { "EstimatedCost", 123m } };
        Assert.Null(RequestSpend.Read(doc));
        doc[GatewaySpend.Field] = new BsonDocument { { "usd", 0m }, { "source", "reported" }, { "reason", "上游金额" } };
        Assert.Equal(0m, RequestSpend.Read(doc)!.Usd);
        Assert.Null(RequestSpend.Read(doc)!.ReferenceDate);
        doc[GatewaySpend.Field]["source"] = "reference";
        Assert.Equal(GatewaySpend.RateDate, RequestSpend.Read(doc)!.ReferenceDate);
        Assert.Equal("stale_currency", doc["CostStatus"].AsString);
        Assert.Equal(123m, doc["EstimatedCost"].ToDecimal());
    }

    [Fact]
    public void VendorReferenceAndSpeechRates_CoverDoubaoOpenAiSpeechAndAsrWithoutMixingCurrencies()
    {
        var json = GatewaySpend.Expression().ToJson();
        Assert.DoesNotContain("service_tier", json);
        Assert.Contains("doubao-seed-2-0-lite", json);
        Assert.Contains("doubao-seed-2-0-(?:pro|code)", json);
        Assert.Contains("doubao-1-5-vision-pro", json);
        Assert.Contains("gpt-4o-mini-tts", json);
        Assert.Contains("doubao-asr-stream", json);
        Assert.Contains("audio_duration_ms", json);
        Assert.Contains("input_chars", json);
        Assert.Contains("usage_ambiguous", json);
        Assert.Contains("stale_currency", json);
        // 复审回归护栏：CNY 部分快照必须核对单价完整性、VendorReference 保留 ServiceTier 校验与缓存写入归属校验、Claude 使用 1.25x 缓存写入费率
        Assert.Contains("OutputPricePerMillion", json);
        Assert.Contains("CacheWritePricePerMillion", json);
        Assert.Contains("writeFlagMissing", json);
        Assert.Contains("writeRate", json);
        Assert.Contains("18.75", json);
        Assert.Contains("3.75", json);
        // OpenAI TTS 无 token 时才走 OpenAiSpeechPrice，不拦截携带 token 用量的 MP3/其他模型
        var speechBranchIdx = json.IndexOf("OpenAI PCM", StringComparison.Ordinal);
        Assert.True(speechBranchIdx > 0);
        // VendorReferencePrice 必须检查 $ServiceTier（至少出现 2 次：ReferencePrice + VendorReferencePrice）
        var tierCount = System.Text.RegularExpressions.Regex.Matches(json, @"\$ServiceTier").Count;
        Assert.True(tierCount >= 2, $"Expected >=2 $ServiceTier checks, found {tierCount}");
        // Anthropic 主机回退只能在 Protocol 为空时触发，不得覆盖显式 openai 协议
        Assert.Contains("\"proto\"", json);
        Assert.Contains("""{ "$eq" : ["$$proto", ""] }""", json);
    }
}
