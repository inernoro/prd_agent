using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>以发起时间归属北京时间自然日。周从周一开始，可以跨月、跨年。</summary>
public sealed record GatewaySpendWindow(DateTime AsOfUtc, DateTime DayUtc, DateTime WeekUtc, DateTime MonthUtc)
{
    public DateTime FromUtc => WeekUtc < MonthUtc ? WeekUtc : MonthUtc;
    public string Day => DayKey(DayUtc);

    public static GatewaySpendWindow At(DateTime utc)
    {
        if (utc.Kind != DateTimeKind.Utc) throw new ArgumentException("UTC required", nameof(utc));
        var day = utc.AddHours(8).Date;
        return new(utc, day.AddHours(-8), day.AddDays(-(((int)day.DayOfWeek + 6) % 7)).AddHours(-8),
            day.AddDays(1 - day.Day).AddHours(-8));
    }

    public static string DayKey(DateTime utc) =>
        utc.AddHours(8).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

    // 不累加探针、任务状态轮询、下载和旧的 SDK 汇总行。单次请求有多少次尝试并不改变计数。
    public static BsonDocument BusinessRequests() => BsonDocument.Parse("""
        {
            "IsHealthProbe": { "$ne": true },
            "$nor": [{ "Provider": "anthropic-sdk", "RequestType": "agent", "Path": "/v1/messages",
                       "GatewayTransport": "http", "IngressProtocol": { "$in": [null,""] } }],
            "$or": [
                { "Operation": { "$in": ["invoke","submit"] } },
                { "Operation": null, "$or": [
                    { "RequestType": { "$ne": "video-gen" } },
                    { "HttpMethod": { "$nin": ["GET","DELETE"] } }
                ] }
            ]
        }
        """);

    public static BsonDocument DayGroup() => BsonDocument.Parse("""
        {
            "_id": { "$dateToString": { "format": "%Y-%m-%d", "date": "$StartedAt", "timezone": "+08:00" } },
            "usd": { "$sum": "$DisplaySpend.usd" },
            "cny": { "$sum": "$DisplaySpend.cny" },
            "cnyPriced": { "$sum": { "$cond": [{ "$ne": [{ "$ifNull":["$DisplaySpend.cny",null] }, null] }, 1, 0] } },
            "cnyReported": { "$sum": { "$cond": [{ "$and": [
                { "$ne": [{ "$ifNull":["$DisplaySpend.cny",null] }, null] }, { "$eq": ["$DisplaySpend.source", "reported"] }
            ] }, 1, 0] } },
            "reported": { "$sum": { "$cond": [{ "$eq": ["$DisplaySpend.source", "reported"] }, 1, 0] } },
            "priced": { "$sum": { "$cond": [{ "$ne": [{ "$ifNull":["$DisplaySpend.usd","$DisplaySpend.cny",null] }, null] }, 1, 0] } },
            "reference": { "$sum": { "$cond": [{ "$in": ["$DisplaySpend.source", ["reference", "reference_upper", "channel_reference", "speech_reference"]] }, 1, 0] } },
            "noUsage": { "$sum": { "$cond": [{ "$eq": ["$DisplaySpend.source", "no_usage"] }, 1, 0] } },
            "requests": { "$sum": 1 }
        }
        """);

    public GatewaySpendTotal Sum(IEnumerable<BsonDocument> days, DateTime fromUtc, DateTime? untilUtc = null)
    {
        var start = DayKey(fromUtc);
        var end = DayKey(untilUtc ?? AsOfUtc);
        decimal total = 0, cny = 0;
        long cnyPriced = 0, cnyReported = 0;
        long requests = 0, priced = 0, reported = 0, reference = 0, noUsage = 0;
        foreach (var row in days)
        {
            var date = row["_id"].AsString;
            if (string.CompareOrdinal(date, start) < 0 || string.CompareOrdinal(date, end) > 0) continue;
            total += row["usd"].ToDecimal();
            cny += row.GetValue("cny", 0).ToDecimal();
            cnyPriced += row.GetValue("cnyPriced", 0).ToInt64();
            cnyReported += row.GetValue("cnyReported", 0).ToInt64();
            requests += row["requests"].ToInt64();
            priced += row["priced"].ToInt64();
            reported += row["reported"].ToInt64();
            reference += row["reference"].ToInt64();
            noUsage += row["noUsage"].ToInt64();
        }
        return new(start, requests == 0 || priced > cnyPriced ? total : null, requests, priced, reported,
            reference, noUsage, requests - priced - noUsage, cnyPriced > 0 ? cny : null, cnyPriced, cnyReported);
    }
}

public sealed record GatewaySpendTotal(string From, decimal? Usd, long Requests, long Priced,
    long Reported, long Reference, long NoUsage, long Unpriced,
    decimal? Cny = null, long CnyPriced = 0, long CnyReported = 0)
{
    public long UsdPriced => Priced - CnyPriced;
    public long UsdReported => Reported - CnyReported;
}

public static class GatewayDailySpendAlert
{
    public const string Collection = "llmgw_daily_spend_alerts";
    public const decimal DefaultUsd = 100m;
    public const string DeliveryScope = "map";

    // 各 CDS 分支共用网关库。配置也要隔离，预览只能预演，不能被正式的派送进程捡走。
    public static string? SettingsScope(string? projectId, string? previewUrl) =>
        string.IsNullOrWhiteSpace(projectId) ? DeliveryScope :
        MapPreviewGrant.Scope(projectId, previewUrl) is { } scope ? "preview|" + scope : null;

    public static bool ValidThreshold(decimal threshold) =>
        threshold is >= 0.01m and <= 999999999.99m && decimal.Round(threshold, 2) == threshold;

    public static bool Exceeded(bool enabled, decimal threshold, decimal? amount) =>
        enabled && ValidThreshold(threshold) && amount > threshold;

    // 标识仅取租户、本人和自然日。更改阈值、重复登录、并行副本或重新部署均不重复发送。
    public static string SubscriptionId(string tenant, string user, string scope = DeliveryScope) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            $"{scope.Length}:{scope}{tenant.Length}:{tenant}{user}"))).ToLowerInvariant();

    public static string ReceiptId(string tenant, string user, string day) =>
        $"llmgw-spend-{SubscriptionId(tenant, user)}-{day}";
}
