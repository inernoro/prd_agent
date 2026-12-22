using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>
/// 一份只读投影供请求、任务、汇总和 MAP 消费提醒使用。金额只在数据库内计算，
/// 不修改原始凭证，不将原文、凭据、上游地址带出账务查询。
/// </summary>
public static class GatewaySpend
{
    public const string Field = "DisplaySpend";
    public const string RateDate = OpenAiReferenceRates.AsOf;

    public static BsonDocument WithSpend() => new("$set", new BsonDocument(Field, Expression()));

    // 仅为消费聚合提供临时视图。原币金额仍在原请求详情中，未知费用决不能等价为免费。
    public static BsonDocument ForUsdSummary() => BsonDocument.Parse("""
        { "$set": {
            "EstimatedCostUsd": "$DisplaySpend.usd",
            "EstimatedCost": "$DisplaySpend.usd",
            "EstimatedCostCurrency": { "$cond": [{ "$ne": ["$DisplaySpend.usd", null] }, "USD", null] },
            "CostStatus": { "$switch": { "branches": [
                { "case": { "$ne": ["$DisplaySpend.usd", null] }, "then": "priced" },
                { "case": { "$eq": ["$DisplaySpend.source", "no_usage"] }, "then": "no_usage" },
                { "case": { "$eq": ["$DisplaySpend.source", "currency"] }, "then": "stale_currency" }
            ], "default": "unpriced" } },
            "CostUnpricedReason": "$DisplaySpend.reason",
            "InputPricePerMillion": { "$ifNull": ["$DisplaySpend.inputRate", "$InputPricePerMillion"] },
            "EstimatedCacheReadCost": { "$ifNull": ["$DisplaySpend.cacheCost", "$EstimatedCacheReadCost"] }
        } }
        """);

    private static BsonDocument Let(BsonDocument variables, BsonValue value) =>
        new("$let", new BsonDocument { { "vars", variables }, { "in", value } });

    private static BsonDocument Money(string field) => new("$convert", new BsonDocument
    {
        { "input", "$" + field }, { "to", "decimal" }, { "onError", BsonNull.Value }, { "onNull", BsonNull.Value }
    });

    private static BsonDocument Tokens(string field) => new("$convert", new BsonDocument
    {
        { "input", "$" + field }, { "to", "long" }, { "onError", -1 }, { "onNull", 0 }
    });

    private static BsonDocument Case(BsonValue condition, BsonValue result) =>
        new() { { "case", condition }, { "then", result } };

    private static BsonDocument Result(string source, string reason, BsonValue? usd = null) =>
        new() { { "usd", usd ?? BsonNull.Value }, { "source", source }, { "reason", reason } };

    private static BsonDocument Choose(BsonArray branches, BsonValue fallback) =>
        new("$switch", new BsonDocument { { "branches", branches }, { "default", fallback } });

    private static BsonDocument If(BsonValue test, BsonValue yes, BsonValue no) =>
        new("$cond", new BsonArray { test, yes, no });

    private static BsonDocument Usd(string field) => BsonDocument.Parse("""
        { "$eq": [ { "$toUpper": { "$trim": { "input": { "$convert": {
          "input": "$FIELD", "to": "string", "onError": "", "onNull": "" } } } } }, "USD" ] }
        """.Replace("FIELD", field, StringComparison.Ordinal));

    private static readonly BsonDocument SpendExpression = BuildExpression();
    public static BsonDocument Expression() => SpendExpression;

    private static BsonDocument BuildExpression()
    {
        var missingCurrency = Result("currency", "金额缺少美元依据，原币单列");
        var missingPrice = Result("unpriced", "缺少适用的美元单价");
        var snapshot = Result("snapshot", "按请求时的单价估算", "$$snapshot");
        var official = BsonDocument.Parse("""
            { "$and": [
                { "$ne": ["$$rate", null] },
                { "$eq": [{ "$ifNull": ["$PricePerCall", null] }, null] },
                { "$regexMatch": { "input": { "$convert": { "input": "$ApiBase", "to": "string", "onError": "", "onNull": "" } },
                    "regex": "^https://api\\.openai\\.com(:443)?(/|$)", "options": "i" } }
            ] }
            """);
        // 老转接记录仅在有明确的上游回执、精确模型名、无原币金额且用量口径可验证时
        // 给出同型号的公开参考价。渠道加价或折扣未知，不能替换已有渠道价格。
        var proxyBaseline = BsonDocument.Parse("""
            { "$and": [
                { "$ne": ["$$rate", null] }, { "$eq": ["$$rate.media", null] },
                { "$eq": ["$TokenUsageSource", "response_body"] },
                { "$eq": [{ "$ifNull": ["$PricePerCall", null] }, null] },
                { "$eq": [{ "$ifNull": ["$EstimatedCost", null] }, null] },
                { "$in": [true, { "$cond": [{ "$isArray": "$ProviderAttempts" }, "$ProviderAttempts.ReachedProvider", []] }] },
                { "$or": [
                    { "$and": [{ "$eq": ["$$cached", 0] }, { "$eq": ["$$write", 0] }] },
                    { "$and": [{ "$eq": ["$Protocol", "openai"] },
                        { "$or": [{ "$eq": ["$$write", 0] }, { "$ne": [{ "$ifNull": ["$CacheCreationCountedInsideInput", null] }, null] }] }] }
                ] }
            ] }
            """);
        var snapshotAmount = If(BsonDocument.Parse("""
            { "$and": [
                { "$not": [{ "$in": ["$CostStatus", ["stale_currency", "unpriced", "no_usage"]] }] },
                { "$or": [{ "$and": [{ "$eq": ["$CostStatus", "priced"] }, { "$eq": [{ "$ifNull": ["$EstimatedCostCurrency", "" ] }, "" ] }] }, "$$estimateIsUsd"] }
            ] }
            """), new BsonDocument("$ifNull", new BsonArray
            {
                Money("EstimatedCostUsd"), If("$$estimateIsUsd", Money("EstimatedCost"), BsonNull.Value)
            }), BsonNull.Value);
        var hasUsage = BsonDocument.Parse("""
            { "$or": [{ "$gt": ["$$input", 0] }, { "$gt": ["$$output", 0] },
                { "$gt": ["$$cached", 0] }, { "$gt": ["$$write", 0] }] }
            """);
        var branches = new BsonArray
        {
            Case(BsonDocument.Parse("""{"$ne":["$$actual",null]}"""),
                If(Usd("ProviderCostCurrency"), Result("reported", "上游回报金额", "$$actual"), missingCurrency)),
            Case(BsonDocument.Parse("""{"$and":[{"$ne":["$$snapshot",null]},{"$not":["$$obsolete"]},{"$not":["$$breakdown"]}]}"""), snapshot),
            Case(BsonDocument.Parse("""{"$and":[{"$or":["$$eligible","$$proxy"]},"$$hasUsage"]}"""), ReferencePrice()),
            Case(BsonDocument.Parse("""{"$eq":["$CostStatus","stale_currency"]}"""), missingCurrency),
            Case(BsonDocument.Parse("""
                { "$and": [{ "$not": ["$$hasUsage"] }, { "$lte": [{ "$ifNull": ["$ImageSuccessCount", 0] }, 0] },
                    { "$ne": ["$CostStatus", "unpriced"] }] }
                """), Result("no_usage", "未获得可计费用量"))
        };
        return Let(new()
        {
            { "rate", OpenAiReferenceRates.Lookup() }, { "actual", Money("ProviderReportedCost") },
            { "input", Tokens("InputTokens") }, { "cached", Tokens("CacheReadInputTokens") },
            { "write", Tokens("CacheCreationInputTokens") }, { "output", Tokens("OutputTokens") },
            { "estimateIsUsd", Usd("EstimatedCostCurrency") }
        }, Let(new()
        {
            { "eligible", official }, { "proxy", proxyBaseline }, { "snapshot", snapshotAmount }, { "hasUsage", hasUsage }
        }, Let(new()
        {
            { "breakdown", new BsonDocument("$and", new BsonArray { "$$eligible", "$$hasUsage", OpenAiReferenceRates.NeedsBreakdown() }) },
            { "obsolete", new BsonDocument("$and", new BsonArray { "$$eligible", "$$hasUsage", OpenAiReferenceRates.SupersededSnapshot() }) }
        }, Choose(branches, missingPrice))));
    }

    // 旧响应中的明细只提取指定的数字/档位，绝不返回回答文本。非标准服务档不套用标准价。
    private static BsonDocument Capture(string field, string pattern = @"(\d{1,10})")
    {
        var match = new BsonDocument("$regexFind", new BsonDocument
        {
            { "input", "$$answer" }, { "regex", "\"" + field + @"""\s*:\s*" + pattern }
        });
        return Let(new() { { "m", match } },
            BsonDocument.Parse("""{"$ifNull":[{"$arrayElemAt":["$$m.captures",0]},null]}"""));
    }

    private static BsonDocument Detail(string field, int? fallback = null) =>
        new("$convert", new BsonDocument
        {
            { "input", Capture(field) }, { "to", "long" }, { "onError", -1 },
            { "onNull", fallback is null ? BsonNull.Value : new BsonInt32(fallback.Value) }
        });

    private static BsonDocument ReferencePrice()
    {
        var invalid = Result("usage_conflict", "缓存或分项用量与总数不一致，未计入");
        var tier = Capture("service_tier", "\"([a-zA-Z0-9_-]+)\"");
        var safeText = BsonDocument.Parse("""
            { "$cond": [{ "$eq": [{ "$type": "$AnswerText" }, "string"] }, "$AnswerText", ""] }
            """);
        return Let(new() { { "answer", safeText } },
            Let(new()
            {
                { "tier", new BsonDocument("$ifNull", new BsonArray { "$ServiceTier", tier }) },
                { "extended", If(BsonDocument.Parse("""{"$gt":["$$write",0]}"""), Detail("ttl_12h_tokens", 0), 0) },
                { "ordinary", BsonDocument.Parse("""
                    { "$subtract": [{ "$subtract": ["$$input", "$$cached"] },
                        { "$cond": [{ "$eq": ["$CacheCreationCountedInsideInput", false] }, 0, "$$write"] }] }
                    """) }
            }, Choose(new BsonArray
            {
                Case(BsonDocument.Parse("""{"$not":[{"$in":["$$tier",[null,"auto","default","standard"]]}]}"""),
                    Result("tier", "当前服务档位缺少对应价格")),
                Case(BsonDocument.Parse("""
                    { "$or": [{ "$lt": ["$$input", 0] }, { "$lt": ["$$ordinary", 0] },
                        { "$lt": ["$$cached", 0] }, { "$lt": ["$$output", 0] }, { "$lt": ["$$write", 0] },
                        { "$lt": ["$$extended", 0] }, { "$gt": ["$$extended", "$$write"] }] }
                    """), invalid),
                Case(BsonDocument.Parse("""{"$ne":["$$rate.media",null]}"""), MediaPrice(invalid))
            }, TextPrice())));
    }

    private static BsonDocument TextPrice() => Let(new()
    {
        { "inFactor", BsonDocument.Parse("""{"$cond":[{"$gt":["$$input",272000]},2,1]}""") },
        { "outFactor", BsonDocument.Parse("""{"$cond":[{"$gt":["$$input",272000]},NumberDecimal("1.5"),1]}""") }
    }, BsonDocument.Parse("""
        {
            "source": { "$cond": ["$$eligible", "reference", "channel_reference"] },
            "reason": { "$cond": ["$$eligible", { "$cond": ["$$obsolete", "旧快照按公开价重估", "按公开价估算"] },
                "按同名模型公开价估算，未计渠道加价或折扣"] },
            "inputRate": { "$multiply": ["$$rate.input", "$$inFactor"] },
            "cacheCost": { "$divide": [{ "$multiply": ["$$cached", "$$rate.cached", "$$inFactor"] }, 1000000] },
            "usd": { "$divide": [{ "$add": [
                { "$multiply": ["$$inFactor", { "$add": [
                    { "$multiply": ["$$ordinary", "$$rate.input"] },
                    { "$multiply": ["$$cached", "$$rate.cached"] },
                    { "$multiply": [{ "$subtract": ["$$write", "$$extended"] }, "$$rate.write"] },
                    { "$multiply": ["$$extended", "$$rate.extended"] }
                ] }] },
                { "$multiply": ["$$output", "$$rate.output", "$$outFactor"] }
            ] }, 1000000] }
        }
        """));

    private static BsonDocument MediaPrice(BsonDocument invalid) => Let(new()
    {
        { "text", Detail("text_tokens") },
        { "media", If(BsonDocument.Parse("""{"$eq":["$$rate.media","audio"]}"""), Detail("audio_tokens"), Detail("image_tokens")) }
    }, Choose(new BsonArray
    {
        Case(BsonDocument.Parse("""
            { "$or": [{ "$ne": ["$$write", 0] }, { "$and": [
                { "$or": [{ "$ne": ["$$media", null] }, { "$ne": ["$$text", null] }] },
                { "$ne": [{ "$add": ["$$text", "$$media"] }, "$$input"] }
            ] }] }
            """), invalid),
        Case(BsonDocument.Parse("""{"$or":[{"$eq":["$$media",null]},{"$gt":["$$cached",0]}]}"""), BsonDocument.Parse("""
            { "source":"reference_upper", "reason":"缺少输入分类，按较高单价估算",
              "usd": { "$divide": [{ "$add": [
                { "$multiply": ["$$ordinary", "$$rate.input"] },
                { "$multiply": ["$$cached", { "$cond": [{ "$gt": ["$$rate.cached", 0] }, "$$rate.cached", "$$rate.input"] }] },
                { "$multiply": ["$$output", "$$rate.output"] }
              ] }, 1000000] } }
            """))
    }, BsonDocument.Parse("""
        { "source":"reference", "reason":"按公开价分项估算", "usd": { "$divide": [{ "$add": [
            { "$multiply": ["$$text", "$$rate.text"] }, { "$multiply": ["$$media", "$$rate.input"] },
            { "$multiply": ["$$output", "$$rate.output"] }
        ] }, 1000000] } }
        """)));
}
