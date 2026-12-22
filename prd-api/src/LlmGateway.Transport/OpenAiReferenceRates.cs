using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>
/// https://developers.openai.com/api/docs/pricing · Standard，美元 / 百万 token。
/// 仅在查阅消费时补估，不能用这张表替换账单、配置、预算闸或已经冻结的价格快照。
/// </summary>
internal static class OpenAiReferenceRates
{
    public const string AsOf = "2026-12-22";

    private sealed record Rate(string[] Models, decimal Input, decimal Cached, decimal Output,
        decimal Write = 0, decimal Extended = 0, string? Media = null, decimal Text = 0,
        bool HasLegacySnapshot = false);

    private static readonly Rate[] Rates =
    [
        new(["gpt-6.3-astra", "openai/gpt-6.3-astra"], 8, .4m, 40, 10, 20),
        new(["gpt-6.1-sol", "gpt-6.2-sol"], 2, .1m, 10, 2.5m, 5),
        new(["gpt-5.6-sol"], 5, .5m, 30, 6.25m, 12.5m, HasLegacySnapshot: true),
        new(["gpt-4o-mini-transcribe", "gpt-4o-mini-transcribe-2025-03-20"], 3, 0, 5, Media: "audio", Text: 1.25m),
        new(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"], 8, 2, 30, Media: "image", Text: 5)
    ];

    public static BsonDocument Lookup() => new("$switch", new BsonDocument
    {
        { "branches", new BsonArray(Rates.Select(r => new BsonDocument
            {
                { "case", new BsonDocument("$in", new BsonArray { "$Model", new BsonArray(r.Models) }) },
                { "then", new BsonDocument
                    {
                        { "input", r.Input }, { "cached", r.Cached }, { "output", r.Output },
                        { "write", r.Write }, { "extended", r.Extended }, { "media", (BsonValue?)r.Media ?? BsonNull.Value },
                        { "text", r.Text }, { "legacy", r.HasLegacySnapshot }
                    }
                }
            }))
        },
        { "default", BsonNull.Value }
    });

    // 已核实的旧人工价只按整组匹配。其他协商价、零价或上游结算保留原值。
    public static BsonDocument NeedsBreakdown() => BsonDocument.Parse("""
        { "$and": [
            { "$ne": ["$$rate.media", null] }, { "$eq": ["$PriceSource", "admin"] },
            { "$eq": [{ "$convert": { "input": "$InputPricePerMillion", "to": "decimal", "onError": null } }, "$$rate.input"] },
            { "$eq": [{ "$convert": { "input": "$OutputPricePerMillion", "to": "decimal", "onError": null } }, "$$rate.output"] }
        ] }
        """);

    public static BsonDocument SupersededSnapshot() => BsonDocument.Parse("""
        { "$and": [
            "$$rate.legacy", { "$eq": ["$PriceSource", "admin"] },
            { "$eq": [{ "$convert": { "input": "$InputPricePerMillion", "to": "decimal", "onError": null } }, 4] },
            { "$eq": [{ "$convert": { "input": "$CachedInputPricePerMillion", "to": "decimal", "onError": null } }, NumberDecimal("0.4")] },
            { "$eq": [{ "$convert": { "input": "$CacheWritePricePerMillion", "to": "decimal", "onError": null } }, 5] },
            { "$eq": [{ "$convert": { "input": "$OutputPricePerMillion", "to": "decimal", "onError": null } }, 20] }
        ] }
        """);
}
