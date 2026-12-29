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

    // 仅为消费聚合提供临时视图，未知费用决不能等价为免费。
    public static BsonDocument ForUsdSummary() => Summary(usdOnly: true);
    public static BsonDocument ForCurrencySummary() => Summary(usdOnly: false);

    private static BsonDocument Summary(bool usdOnly)
    {
        var stage = BsonDocument.Parse("""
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
        // 日志和概览按币种分组，原美元用量榜仍只聚合美元，禁止把人民币写入美元字段。
        if (!usdOnly)
        {
            var set = stage["$set"].AsBsonDocument;
            var hasCny = BsonDocument.Parse("""{ "$ne": [{ "$ifNull": ["$DisplaySpend.cny", null] }, null] }""");
            set["EstimatedCost"] = If(hasCny, "$DisplaySpend.cny", set["EstimatedCost"]);
            set["EstimatedCostCurrency"] = If(hasCny, "CNY", set["EstimatedCostCurrency"]);
            set["CostStatus"] = If(hasCny, "priced", set["CostStatus"]);
        }
        return stage;
    }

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

    private static BsonDocument Currency(string field, string code) => BsonDocument.Parse("""
        { "$eq": [ { "$toUpper": { "$trim": { "input": { "$convert": {
          "input": "$FIELD", "to": "string", "onError": "", "onNull": "" } } } } }, "CODE" ] }
        """.Replace("FIELD", field, StringComparison.Ordinal).Replace("CODE", code, StringComparison.Ordinal));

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
                If(Currency("ProviderCostCurrency", "USD"), Result("reported", "上游回报金额", "$$actual"),
                    If(Currency("ProviderCostCurrency", "CNY"), Result("reported", "上游回报金额，人民币单列").Add("cny", "$$actual"),
                        missingCurrency))),
            Case(new BsonDocument("$and", new BsonArray
            {
                Currency("EstimatedCostCurrency", "CNY"), new BsonDocument("$eq", new BsonArray { "$CostStatus", "priced" }),
                new BsonDocument("$ne", new BsonArray { Money("EstimatedCost"), BsonNull.Value })
            }), Result("snapshot", "按请求时单价估算，人民币单列").Add("cny", Money("EstimatedCost"))),
            Case(BsonDocument.Parse("""{"$and":[{"$ne":["$$snapshot",null]},{"$not":["$$obsolete"]},{"$not":["$$breakdown"]}]}"""), snapshot),
            Case(BsonDocument.Parse("""
                { "$and": [
                    { "$eq":["$RequestType","tts"] }, { "$eq":["$Status","succeeded"] },
                    { "$eq":["$ExchangeTransformerType","doubao-tts"] }, { "$eq":["$PriceCurrency","CNY"] },
                    { "$eq":[{ "$ifNull":["$EstimatedCost",null] },null] },
                    { "$eq":[{ "$ifNull":["$PricePerCall",null] },null] },
                    { "$not":[{ "$in":["$CostStatus",["stale_currency","unpriced"]] }] }
                ] }
                """), SpeechPrice()),
            Case(BsonDocument.Parse("""{"$and":[{"$or":["$$eligible","$$proxy"]},"$$hasUsage"]}"""), ReferencePrice()),
            Case(BsonDocument.Parse("""{"$eq":["$CostStatus","stale_currency"]}"""), missingCurrency),
            Case(BsonDocument.Parse("""
                { "$and": [{ "$eq":["$RequestType","tts"] }, { "$eq":["$Status","succeeded"] }, { "$not":["$$hasUsage"] }] }
                """), SpeechPending()),
            Case(BsonDocument.Parse("""
                { "$and": [{ "$eq":["$RequestType","asr"] }, { "$eq":["$Status","succeeded"] }, { "$not":["$$hasUsage"] }] }
                """), Result("speech_pending", "语音识别缺少可核对的计费时长或对应单价，未计入消费")),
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
            { "estimateIsUsd", Currency("EstimatedCostCurrency", "USD") }
        }, Let(new()
        {
            { "eligible", official }, { "proxy", proxyBaseline }, { "snapshot", snapshotAmount }, { "hasUsage", hasUsage }
        }, Let(new()
        {
            { "breakdown", new BsonDocument("$and", new BsonArray { "$$eligible", "$$hasUsage", OpenAiReferenceRates.NeedsBreakdown() }) },
            { "obsolete", new BsonDocument("$and", new BsonArray { "$$eligible", "$$hasUsage", OpenAiReferenceRates.SupersededSnapshot() }) }
        }, Choose(branches, missingPrice))));
    }

    private static BsonDocument SpeechPending() =>
        Result("speech_pending", "语音合成缺少可核对的计费字数或对应单价，未计入消费");

    // 仅旧凭证缺少资源快照时保留当时的认定条件。不能在重试时取前一次资源，
    // 也不能把已检查但无法确认的资源（空串）、并发版或复刻音色当成字符版。
    private static BsonDocument SpeechBillingResource() => Let(new()
    {
        { "last", BsonDocument.Parse("""
            { "$cond": [ { "$isArray": "$ProviderAttempts" }, { "$arrayElemAt": ["$ProviderAttempts", -1] }, null ] }
            """) }
    }, BsonDocument.Parse("""
        { "$ifNull": ["$$last.SpeechBillingResourceId", { "$switch": { "branches": [
            { "case": { "$and": [
                { "$eq": ["$Model", "doubao-tts-1.0"] },
                { "$regexMatch": { "input": { "$convert": { "input": "$Provider", "to": "string", "onError": "", "onNull": "" } },
                    "regex": "字符版" } }
            ] }, "then": "seed-tts-1.0" },
            { "case": { "$eq": ["$Model", "seed-tts-2.0"] }, "then": "seed-tts-2.0" },
            { "case": { "$eq": ["$Model", "doubao-seed-tts-3.0"] }, "then": "volc.seedtts3.default" }
        ], "default": null } }] }
        """));

    // https://docs.volcengine.com/docs/doubao-voice/billing-instructions
    // 按末次计费资源和厂商回执 text_words 估算。请求体长度不能替代回执。
    private static BsonDocument SpeechPrice() => Let(new() { { "resource", SpeechBillingResource() } }, Let(new()
    {
        { "characterRate", BsonDocument.Parse("""
            { "$switch": { "branches": [
                { "case": { "$eq": ["$$resource", "seed-tts-1.0"] }, "then": 5 },
                { "case": { "$eq": ["$$resource", "seed-tts-2.0"] }, "then": 3 },
                { "case": { "$eq": ["$$resource", "volc.seedtts3.default"] }, "then": NumberDecimal("1.5") }
            ], "default": null } }
            """) },
        { "officialHost", BsonDocument.Parse("""
            { "$regexMatch": { "input": { "$convert": { "input": "$ApiBase", "to": "string", "onError": "", "onNull": "" } },
                "regex": { "$cond": [{ "$eq": ["$$resource", "volc.seedtts3.default"] },
                    "^https://voice\\.cn-beijing\\.volces\\.com(:443)?(/|$)",
                    "^https://openspeech\\.bytedance\\.com(:443)?(/|$)"] }, "options":"i" } }
            """) },
        { "receipt", BsonDocument.Parse("""
            { "$regexFind": {
                "input": { "$cond": [{ "$eq": [{ "$type": "$AnswerText" }, "string"] }, "$AnswerText", ""] },
                "regex": "\"usage\"\\s*:\\s*\\{\\s*\"text_words\"\\s*:\\s*([1-9][0-9]{0,8})\\s*\\}"
            } }
            """) }
    }, If(BsonDocument.Parse("""{"$and":["$$officialHost",{"$ne":["$$receipt",null]},{"$ne":["$$characterRate",null]}]}"""),
        Let(new() { { "words", BsonDocument.Parse("""{"$toDecimal":{"$arrayElemAt":["$$receipt.captures",0]}}""") } },
            BsonDocument.Parse("""
                {
                    "source":"speech_reference", "usd":null,
                    "reason":{ "$concat": ["按豆包回执 ", { "$toString": "$$words" }, " 字符、每万字符 ",
                        { "$toString": "$$characterRate" }, " 元估算，未扣除资源包或折扣"] },
                    "cny":{ "$divide": [{ "$multiply": ["$$words", "$$characterRate"] }, 10000] }
                }
                """)),
        SpeechPending())));

    // 旧非流式回执只提取用量数字。流式正文不是计价证据，服务档位仅读结构化字段。
    private static BsonDocument Capture(string field)
    {
        var match = new BsonDocument("$regexFind", new BsonDocument
        {
            { "input", "$$answer" }, { "regex", "\"" + field + @"""\s*:\s*(\d{1,10})" }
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
        var safeText = BsonDocument.Parse("""
            { "$cond": [{ "$and": [{ "$ne": ["$IsStreaming", true] },
                { "$eq": [{ "$type": "$AnswerText" }, "string"] }] }, "$AnswerText", ""] }
            """);
        return Let(new() { { "answer", safeText } },
            Let(new()
            {
                { "tier", new BsonDocument("$ifNull", new BsonArray { "$ServiceTier", BsonNull.Value }) },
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
